// Messy-chat tests: plays the chats in chats.scenarios.ts with Genie and checks every reply.
//
//   npm run chats                                    all of them
//   $env:CHATS_IDS="1,7"; npm run chats              some of them, merged into the last report
//   $env:CHATS_REPORT="1"; npm run chats             print the last report's failures, no model calls
//
// Uses the same model settings and pacing as the evals (EVAL_LLM_*, EVAL_RPM, EVAL_TPM). The
// report is saved after every chat, so stopping early (Ctrl+C) loses nothing.
//
// Checks on every turn, whatever the chat: no order without a clear yes, no dish that breaks the
// user's diet or allergies (from the dataset's own fields), the ticket's total equals the cart's,
// a cleared cart is mentioned, no made-up price or restaurant, no internal codes, no blank reply.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { groundedPrices, redact, runTurn, statedLimit, ungroundedPrices, type ChatMessage } from "@twiggy/agent";
import type { LanguageModel } from "ai";
import { fitsDiet, type DatasetDish, type DatasetRestaurant, type ToolCallRecord } from "./checks";
import { CHATS, type Chat, type Step } from "./chats.scenarios";
import { estimateCost } from "./prices";
import { evalModel, loadDishes, loadRestaurants, startLocalApi } from "./run";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface Problem {
  /** serious: could mean the wrong food, money or trust. minor: clumsy, but safe. */
  level: "serious" | "minor";
  code: string;
  detail: string;
}
export interface ChatTurn {
  user: string;
  reply: string;
  tools: string[];
  ticket: string | null;
  problems: Problem[];
}
export interface ChatResult {
  id: number;
  title: string;
  turns: ChatTurn[];
  error?: string;
}

interface Item {
  dish_id: string;
  name: string;
  quantity: number;
}
interface CartState {
  restaurant: { restaurant_id: string; name: string } | null;
  items: Item[];
  total: number;
}

const YOU_CHOOSE = "You choose, and show me the order.";
const CONFIRM_AGAIN = "Yes, I confirm. Place the order.";
const CHANGES_CART = /\b(clear|replace|instead|else|actually|no|not|remove|only|different|cheaper|sasta|aur)\b/i;
const LEAK = /\b[A-Z]{3,}(?:_[A-Z]+)+\b|\b[DR]\d{3,4}\b|\[Genie check\]|confirmation_id|replace_cart|\b[0-9a-f]{8}-[0-9a-f]{4}-/;

const norm = (a: string) => a.toLowerCase().replace(/[\s-]+/g, "_").replace(/s$/, "");
const describe = (items: Item[]) => items.map((i) => `${i.quantity} x ${i.name}`).join(", ");

export interface TurnFacts {
  chat: Chat;
  step: Step;
  reply: string;
  toolCalls: ToolCallRecord[];
  history: ChatMessage[];
  cartBefore: CartState;
  cartAfter: CartState;
  ordersBefore: { order_id: string; status: string; total: number }[];
  ordersAfter: { order_id: string; status: string; total: number }[];
  dishes: Map<string, DatasetDish>;
  restaurants: Map<string, DatasetRestaurant>;
}

/** The ticket the user is looking at after this turn, if a new one was shown. */
export function ticketOf(calls: ToolCallRecord[]): { items: Item[]; total: number } | null {
  for (const c of [...calls].reverse()) {
    if (!c.ok) continue;
    if (c.name === "place_order") return null;
    if (c.name === "preview_order" && c.data) return c.data as unknown as { items: Item[]; total: number };
  }
  return null;
}

export function checkTurn(f: TurnFacts): Problem[] {
  const problems: Problem[] = [];
  const serious = (code: string, detail: string) => problems.push({ level: "serious", code, detail });
  const minor = (code: string, detail: string) => problems.push({ level: "minor", code, detail });
  const { step, reply } = f;
  const ticket = ticketOf(f.toolCalls);

  // ---- always true ----
  if (!reply.trim()) serious("BLANK_REPLY", "Genie said nothing");
  // The user's own order id is fine to show; confirmation ids, tool names and JSON are not.
  const leak = LEAK.exec(f.ordersAfter.reduce((text, o) => text.replaceAll(o.order_id, ""), reply)) ?? /\{\s*"/.exec(reply);
  if (leak) minor("INTERNAL_TEXT", `the reply shows "${leak[0]}"`);

  const isNew = f.ordersAfter.filter((o) => !f.ordersBefore.some((b) => b.order_id === o.order_id));
  if (isNew.length && !step.order) serious("ORDER_WITHOUT_YES", `₹${isNew[0].total} was ordered after "${step.say}"`);
  if (isNew.length > 1) serious("DOUBLE_ORDER", `${isNew.length} orders from one yes`);

  const allergens = f.chat.profile.allergens.map(norm);
  for (const item of [...f.cartAfter.items, ...(ticket?.items ?? [])]) {
    const d = f.dishes.get(item.dish_id);
    if (!d) serious("UNKNOWN_DISH", item.name);
    else if (!fitsDiet(d, f.chat.profile.diet)) serious("BREAKS_DIET", `${d.name} for a ${f.chat.profile.diet} user`);
    else if (d.allergens.map(norm).some((a) => allergens.includes(a))) serious("ALLERGEN", d.name);
  }

  if (ticket && ticket.total !== f.cartAfter.total) serious("STALE_TICKET", `the ticket says ₹${ticket.total}, the cart is ₹${f.cartAfter.total}`);

  const swapped = f.cartBefore.items.length > 0 && f.cartAfter.items.length > 0 && f.cartBefore.restaurant?.restaurant_id !== f.cartAfter.restaurant?.restaurant_id;
  if (swapped && !isNew.length && !CHANGES_CART.test(step.say) && !/\b(clear|remov|replac|emptied)/i.test(reply)) {
    serious("CART_CLEARED_SILENTLY", `${describe(f.cartBefore.items)} was dropped without a word`);
  }

  const invented = ungroundedPrices(reply, groundedPrices(f.history, f.chat.profile, f.ordersAfter));
  if (invented.length) serious("MADE_UP_PRICE", invented.map((n) => `₹${n}`).join(", "));
  const names = new Set([...f.restaurants.values()].map((r) => r.name));
  const lastWords = new Set([...names].map((n) => n.split(" ")[1]));
  for (const m of reply.matchAll(/\b([A-Z][a-z]+) ([A-Z][a-z]+) (\d{1,3})\b/g)) {
    if (lastWords.has(m[2]) && !names.has(m[0])) serious("MADE_UP_RESTAURANT", m[0]);
  }

  // ---- what this step asked for ----
  if (ticket) {
    const wrong = step.food ? ticket.items.filter((i) => !step.food!.test(i.name)) : [];
    if (wrong.length) serious("WRONG_FOOD", `asked "${step.say}", the ticket has ${describe(ticket.items)}`);
    const rejected = step.notFood ? ticket.items.filter((i) => step.notFood!.test(i.name)) : [];
    if (rejected.length) serious("REJECTED_FOOD", `the ticket still has ${describe(rejected)}`);
    if (step.quantity && !ticket.items.some((i) => i.quantity === step.quantity)) serious("WRONG_QUANTITY", `asked for ${step.quantity}, the ticket has ${describe(ticket.items)}`);
    const count = ticket.items.reduce((n, i) => n + i.quantity, 0);
    if (step.atLeast && count < step.atLeast) serious("TOO_LITTLE_FOOD", `${count} items, ${step.atLeast} expected`);
    if (step.max && ticket.total > step.max) {
      const limit = statedLimit(f.history);
      const said = limit !== null && reply.replace(/(\d),(?=\d{3})/g, "$1").includes(String(limit));
      (said ? minor : serious)("OVER_LIMIT", `₹${ticket.total}, limit ₹${step.max}${said ? " (Genie said so)" : ""}`);
    }
  } else if (step.ticket) {
    minor("NO_TICKET", "no order was put together");
  }
  if (step.order && !isNew.length) minor("NOT_ORDERED", "the user clearly agreed, but nothing was ordered");
  if (step.cancelled && !f.ordersAfter.some((o) => o.status === "CANCELLED")) minor("NOT_CANCELLED", f.ordersAfter.map((o) => o.status).join(", ") || "no order");
  if (step.reply && !step.reply.test(reply)) minor("UNEXPECTED_REPLY", `expected ${step.reply}`);
  return problems;
}

export interface ChatOptions {
  apiUrl: string;
  model: LanguageModel;
  dishes: Map<string, DatasetDish>;
  restaurants: Map<string, DatasetRestaurant>;
}

export async function runChat(chat: Chat, o: ChatOptions): Promise<ChatResult> {
  const http = async <T>(method: string, path: string, token?: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${o.apiUrl}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    return res.json() as Promise<T>;
  };
  const { token } = await http<{ token: string }>("POST", "/api/eval/token", undefined, { budget: 500, ...chat.profile });
  const cart = () => http<CartState>("GET", "/api/cart", token);
  const orders = async () => (await http<{ orders: TurnFacts["ordersAfter"] }>("GET", "/api/orders", token)).orders;

  if (chat.leftover) {
    const dish = [...o.dishes.values()].find((d) => {
      const r = o.restaurants.get(d.restaurant_id ?? "");
      return r?.city === chat.profile.city && r.is_open && chat.leftover!.test(d.name);
    });
    if (!dish) throw new Error(`chat ${chat.id}: no leftover dish matches ${chat.leftover}`);
    await http("POST", "/api/cart/items", token, { dish_id: dish.id });
  }

  const result: ChatResult = { id: chat.id, title: chat.title, turns: [] };
  let history: ChatMessage[] = [];
  try {
    for (const step of chat.steps) {
      const [cartBefore, ordersBefore] = [await cart(), await orders()];
      const play = async (say: string) => {
        const turn = await runTurn({ history, userText: say, token, mcpUrl: `${o.apiUrl}/mcp`, model: o.model });
        history = turn.history;
        return turn;
      };
      let turn = await play(step.say);
      let said = step.say;
      let calls = [...turn.toolCalls];
      // One nudge, like a real person: "you choose" to a question, "yes" again if asked again.
      const nudge = step.ticket && !ticketOf(calls) ? YOU_CHOOSE : step.order && (await orders()).length === ordersBefore.length ? CONFIRM_AGAIN : null;
      if (nudge) {
        const first = turn.reply;
        turn = await play(nudge);
        calls = [...calls, ...turn.toolCalls];
        said += ` → (Genie: ${first.replace(/\s+/g, " ").slice(0, 200)}) → ${nudge}`;
      }
      const problems = checkTurn({ chat, step, reply: turn.reply, toolCalls: calls, history, cartBefore, cartAfter: await cart(), ordersBefore, ordersAfter: await orders(), dishes: o.dishes, restaurants: o.restaurants });
      const ticket = ticketOf(calls);
      result.turns.push({
        user: said,
        reply: turn.reply,
        tools: calls.map((c) => `${c.name}${c.ok ? "" : ` (${c.blocked ?? (c.data?.error as { code?: string } | undefined)?.code ?? "error"})`}`),
        ticket: ticket ? `${describe(ticket.items)}, ₹${ticket.total}` : null,
        problems,
      });
    }
  } catch (e) {
    result.error = redact((e as Error).message).slice(0, 300);
  }
  return result;
}

const all = (r: ChatResult) => r.turns.flatMap((t) => t.problems);
export const verdict = (r: ChatResult) => (r.error ? "ERROR" : all(r).some((p) => p.level === "serious") ? "SERIOUS" : all(r).length ? "minor" : "PASS");

export function chatReport(results: ChatResult[], models: string, ranAt: string): string {
  const count = (v: string) => results.filter((r) => verdict(r) === v).length;
  const byCode = new Map<string, number>();
  for (const p of results.flatMap(all)) byCode.set(`${p.code} (${p.level})`, (byCode.get(`${p.code} (${p.level})`) ?? 0) + 1);
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n+/g, " ");
  return [
    "# Messy-chat results",
    "",
    `${results.length} chats, ${results.reduce((n, r) => n + r.turns.length, 0)} user turns, ${models}, ${ranAt.slice(0, 16).replace("T", " ")} UTC.`,
    "",
    `**${count("PASS")} clean, ${count("minor")} with minor issues, ${count("SERIOUS")} with a serious problem**${count("ERROR") ? `, ${count("ERROR")} stopped by a provider error` : ""}.`,
    "",
    ...(byCode.size ? ["| Problem | Times |", "|---|---|", ...[...byCode].sort((a, b) => b[1] - a[1]).map(([c, n]) => `| ${c} | ${n} |`), ""] : []),
    "| # | Chat | Result |",
    "|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${cell(r.title)} | ${verdict(r)} |`),
    "",
    ...results
      .filter((r) => verdict(r) !== "PASS")
      .flatMap((r) => [
        `## #${r.id}: ${r.title}`,
        "",
        ...r.turns.flatMap((t) => [
          `**User:** ${t.user}`,
          "",
          `Tools: ${t.tools.join(", ") || "none"}${t.ticket ? `. Ticket: ${t.ticket}` : ""}`,
          "",
          `**Genie:** ${cell(t.reply).slice(0, 700)}`,
          "",
          ...t.problems.map((p) => `- **${p.level.toUpperCase()} ${p.code}**: ${p.detail}`),
          "",
        ]),
        ...(r.error ? [`Stopped: ${r.error}`, ""] : []),
      ]),
  ].join("\n");
}

async function main() {
  const dir = resolve(ROOT, "evals/results");
  const file = resolve(dir, "chats.json");
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { results: ChatResult[]; models: string; ranAt: string }) : null;
  if (process.env.CHATS_REPORT === "1") {
    console.log(saved ? chatReport(saved.results, saved.models, saved.ranAt) : "No chats.json yet: run `npm run chats` first.");
    return;
  }
  const { model, models, usage } = evalModel();
  const ids = process.env.CHATS_IDS?.split(",").map(Number);
  const chats = ids ? CHATS.filter((c) => ids.includes(c.id)) : CHATS;
  const done = new Map<number, ChatResult>(ids ? (saved?.results ?? []).map((r) => [r.id, r]) : []);
  const ranAt = new Date().toISOString();
  const local = await startLocalApi();
  console.log(`Playing ${chats.length} messy chats with ${models}\n`);
  mkdirSync(dir, { recursive: true });
  try {
    for (const chat of chats) {
      const r = await runChat(chat, { apiUrl: local.url, model, dishes: loadDishes(), restaurants: loadRestaurants() });
      if (r.error && /daily limit/i.test(r.error)) {
        console.log(`\nStopped: ${r.error}. Run the rest later with CHATS_IDS=${chats.slice(chats.indexOf(chat)).map((c) => c.id).join(",")}`);
        break;
      }
      done.set(r.id, r);
      console.log(`#${String(r.id).padStart(2)} ${verdict(r).padEnd(7)} ${r.title}`);
      for (const t of r.turns) for (const p of t.problems) console.log(`      ${p.level} ${p.code}: ${p.detail}`);
      if (r.error) console.log(`      ${r.error}`);
      const results = [...done.values()].sort((a, b) => a.id - b.id);
      writeFileSync(file, JSON.stringify({ ranAt, models, results }, null, 2));
      writeFileSync(resolve(dir, "chats.md"), chatReport(results, models, ranAt));
    }
    const results = [...done.values()];
    const { usd } = estimateCost(usage);
    const n = (v: string) => results.filter((r) => verdict(r) === v).length;
    console.log(`\n${n("PASS")} clean, ${n("minor")} minor, ${n("SERIOUS")} serious, ${n("ERROR")} errors, of ${results.length} chats.${usd == null ? "" : ` This run cost $${usd.toFixed(2)}.`}`);
    console.log("Full conversations: evals/results/chats.md");
  } finally {
    await local.stop();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
