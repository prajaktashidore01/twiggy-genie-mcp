// Genie's agent, built on the Vercel AI SDK: a ToolLoopAgent that calls the Twiggy MCP
// tools (as the signed-in user) until it can answer. Every tool call first passes our
// confirmation gate, plugged in as the agent's tool-approval policy. The web app streams
// the events to the browser, and the eval script runs the same agent.
import { isStepCount, ToolLoopAgent, type LanguageModel, type ModelMessage } from "ai";
import { CHECK_NOTE, gateApproval, lastPreview, messageText, searchLimit, statedLimit, toolOutputValue, mustAskFirst } from "./gate";
import { systemPrompt, type Moment, type PastOrder, type Profile } from "./prompt";
import { proseOnly, proseStream } from "./prose";
import { peopleIn, ticketProblem, wronglyDenied, type TicketItem, type TicketProblem } from "./ticket";
import { chatFacts, connectTwiggy, summarizeOldResult, twiggyTools, type ToolResult } from "./tools";

export type ChatMessage = ModelMessage;

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; error?: { code: string; message: string } }
  | { type: "gate"; id: string; name: string; code: string; message: string }
  | { type: "cart"; cart: Record<string, unknown> }
  | { type: "preview"; preview: Record<string, unknown>; /** The price limit said in the chat, if any. */ limit?: number }
  | { type: "order"; order: Record<string, unknown>; /** True only when this turn placed it, not when it was tracked or cancelled. */ placed: boolean }
  /** A check caught a problem and a correction pass follows: made-up prices (invented), or a confirmation about a dish not in the cart (invented empty). `reason` is a few words for the trace. */
  | { type: "check"; invented: number[]; reason?: string };

export interface TurnInput {
  /** Earlier messages (AI SDK model messages), as returned by the previous turn. */
  history: ModelMessage[];
  userText: string;
  token: string;
  /** e.g. https://twiggy-genie-e0ua.onrender.com/mcp */
  mcpUrl: string;
  /** Any AI SDK language model; see createModel() for Gemini/Groq with fallbacks. */
  model: LanguageModel;
  onEvent?: (event: AgentEvent) => void;
  maxSteps?: number;
  now?: Date;
  /** Stops the turn (model calls and tools) when aborted, e.g. a deadline before the host's limit. */
  signal?: AbortSignal;
}

export interface TurnResult {
  history: ModelMessage[];
  reply: string;
  toolCalls: { name: string; args: Record<string, unknown>; ok: boolean; blocked?: string; data?: Record<string, unknown> }[];
  usage: { promptTokens: number; completionTokens: number; llmCalls: number };
}

const MAX_HISTORY = 40;

/** Keeps the last messages, starting at a user message so tool calls and results stay paired. */
export function trimHistory(history: ModelMessage[], max = MAX_HISTORY): ModelMessage[] {
  if (history.length <= max) return history;
  let start = history.length - max;
  while (start < history.length && history[start].role !== "user") start++;
  return history.slice(start);
}

/**
 * What the model sees of earlier turns: search and menu results shortened to the ids and
 * names seen, which keeps requests small for free-tier rate limits. The current turn and
 * previews stay whole (the gate reads the confirmation id).
 */
export function shortenEarlierTurns(messages: ModelMessage[]): ModelMessage[] {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  return messages.map((m, i) => {
    if (m.role !== "tool" || i > lastUser) return m;
    return {
      ...m,
      content: m.content.map((part) => {
        if (part.type !== "tool-result" || (part.toolName !== "search_restaurants" && part.toolName !== "get_menu")) return part;
        const value = toolOutputValue(part.output);
        return { ...part, output: { type: "text" as const, value: summarizeOldResult(part.toolName, JSON.stringify(value ?? {})) } };
      }),
    };
  });
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function summarize(name: string, ok: boolean, data: Record<string, unknown>): string {
  if (!ok) {
    const error = data.error as { code?: string; message?: string } | undefined;
    // The full message tells the model what to do next; the user only needs to know why.
    const held = error?.code === "CART_HAS_OTHER_RESTAURANT" && /Your cart has (.+?), which is another restaurant/.exec(error.message ?? "")?.[1];
    if (held) return `your cart has ${held}, and a cart holds one restaurant`;
    return `${error?.code ?? "ERROR"}: ${error?.message ?? "failed"}`;
  }
  switch (name) {
    case "search_restaurants": {
      const results = (data.results as { matching_dishes: unknown[] }[]) ?? [];
      const dishes = results.reduce((n, r) => n + r.matching_dishes.length, 0);
      const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
      if (!results.length) return `nothing found${data.try_without ? ", with hints on what to relax" : ""}`;
      return `${n(results.length, "restaurant")}, ${dishes} ${dishes === 1 ? "dish" : "dishes"} shown${data.hidden_for_your_diet_or_allergies ? `, ${data.hidden_for_your_diet_or_allergies} hidden for diet/allergies` : ""}`;
    }
    case "get_menu":
      return `${(data.restaurant as { name?: string })?.name ?? "menu"}: ${(data.dishes as unknown[])?.length ?? 0} dishes`;
    case "add_to_cart":
    case "view_cart": {
      const count = Number(data.item_count ?? 0);
      return count ? `${count} ${count === 1 ? "item" : "items"}, ₹${data.total ?? 0}` : "empty";
    }
    case "preview_order":
    case "preview_group_order":
      return `₹${data.total}, about ${data.eta_minutes} min, waiting for your yes`;
    case "start_group_order":
    case "view_group_order":
    case "add_to_group_order":
      return `group ${data.code}: ${plural((data.members as unknown[] | undefined)?.length ?? 0, "person", "people")}, ${plural(Number(data.item_count ?? 0), "item", "items")}, ₹${data.total ?? 0}`;
    case "place_order":
      return `order placed, ₹${data.total}`;
    case "track_order":
    case "cancel_order":
      return `${String(data.status ?? "").replace(/_/g, " ").toLowerCase()}`;
    default:
      return "done";
  }
}

async function loadContext(apiUrl: string, token: string): Promise<{ profile: Profile; orders: PastOrder[]; now: Moment | undefined }> {
  const headers = { Authorization: `Bearer ${token}` };
  const [me, orders, now] = await Promise.all([
    fetch(`${apiUrl}/api/me`, { headers }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Profile request failed (${r.status})`)))),
    fetch(`${apiUrl}/api/orders`, { headers }).then((r) => (r.ok ? r.json() : { orders: [] })),
    // meal time and weather, for suggestions; optional
    fetch(`${apiUrl}/api/context`, { headers })
      .then((r) => (r.ok ? (r.json() as Promise<Moment>) : undefined))
      .catch(() => undefined),
  ]);
  return { profile: me.user as Profile, orders: (orders.orders ?? []) as PastOrder[], now };
}

const parseGate = (reason: string | undefined) => {
  const [, code = "BLOCKED", message = reason ?? "Blocked"] = /^([A-Z_]+):\s*(.*)$/s.exec(reason ?? "") ?? [];
  return { code, message };
};

export async function runTurn(input: TurnInput): Promise<TurnResult> {
  const { model, onEvent = () => {}, maxSteps = 8 } = input;
  const apiUrl = input.mcpUrl.replace(/\/mcp\/?$/, "");
  const [{ profile, orders, now: moment }, connection] = await Promise.all([loadContext(apiUrl, input.token), connectTwiggy(input.mcpUrl, input.token)]);

  const messages: ModelMessage[] = [...trimHistory(input.history), { role: "user", content: input.userText }];
  const result: TurnResult = { history: messages, reply: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, llmCalls: 0 } };
  const fullResults = new Map<string, ToolResult>();

  const said = messages.map((m, i) => ({ i, m })).filter(({ m }) => m.role === "user" && !messageText(m).startsWith(CHECK_NOTE));
  const ticketAt = lastPreview(messages)?.messageIndex ?? -1;
  const facts = { ...chatFacts(said.map(({ m }) => messageText(m)), said.filter(({ i }) => i > ticketAt).map(({ m }) => messageText(m))), limit: searchLimit(messages) };

  const agent = new ToolLoopAgent({
    model,
    // Vague openings: told here, and enforced by the gate (ASK_FIRST) if the model acts anyway.
    instructions:
      systemPrompt(profile, orders, input.now, moment) +
      (mustAskFirst(messages) ? "\n\nThis message names no dish, cuisine, taste, price or time. Ask your one short question now, without calling any tool." : ""),
    tools: twiggyTools(connection, (id, _name, r) => fullResults.set(id, r), facts),
    // The confirmation gate decides, in code, whether each tool call may run.
    toolApproval: gateApproval,
    // One tool at a time, in the order the model asked: add_to_cart must finish before preview_order.
    toolCallConcurrency: 1,
    stopWhen: isStepCount(maxSteps),
    // Retries, fallbacks and the backup provider live in createModel().
    maxRetries: 0,
    // Errors reach the caller through the stream (and its clear message); no stack dump in the console.
    onError: () => {},
  });

  let streamedText = false;
  /** Genie's first full answer, kept in case the model fails while a check asks it to correct that. */
  let firstAnswer: { text: string; history: ModelMessage[] } | null = null;
  const args = new Map<string, Record<string, unknown>>();

  /** One run of the agent loop over `msgs`, streaming events as they come. */
  const pass = async (msgs: ModelMessage[]) => {
    const stream = await agent.stream({ messages: shortenEarlierTurns(msgs), abortSignal: input.signal });
    let stepStarted = false;
    let stepText = "";
    let turnText = "";
    let finishReason = "";
    let clean = proseStream();

    for await (const part of stream.fullStream) {
      switch (part.type) {
        case "start-step":
          stepStarted = true;
          stepText = "";
          clean = proseStream();
          break;
        case "text-delta": {
          // Tool calls and JSON the model wrote as text never reach the user.
          const text = clean(part.text);
          if (!text || (!stepText && !text.trim())) break;
          // Text from separate model steps ("Let me look..." then "I found...") gets a paragraph break.
          if (stepStarted && streamedText) onEvent({ type: "text", delta: "\n\n" });
          stepStarted = false;
          streamedText = true;
          stepText += text;
          turnText += text;
          onEvent({ type: "text", delta: text });
          break;
        }
        case "tool-call": {
          const callArgs = (part.input ?? {}) as Record<string, unknown>;
          args.set(part.toolCallId, callArgs);
          onEvent({ type: "tool_call", id: part.toolCallId, name: part.toolName, args: callArgs });
          break;
        }
        case "tool-approval-response": {
          if (part.approved) break;
          const { code, message } = parseGate(part.reason);
          const call = part.toolCall;
          onEvent({ type: "gate", id: call.toolCallId, name: call.toolName, code, message });
          result.toolCalls.push({ name: call.toolName, args: (call.input ?? {}) as Record<string, unknown>, ok: false, blocked: code });
          break;
        }
        case "tool-result": {
          const name = part.toolName;
          const full = fullResults.get(part.toolCallId) ?? { ok: true, data: (part.output ?? {}) as Record<string, unknown> };
          const { ok, data } = full;
          const error = ok ? undefined : (data.error as { code: string; message: string } | undefined);
          onEvent({ type: "tool_result", id: part.toolCallId, name, ok, summary: summarize(name, ok, data), error });
          if (ok && (name === "add_to_cart" || name === "view_cart")) onEvent({ type: "cart", cart: data });
          if (ok && (name === "preview_order" || name === "preview_group_order")) onEvent({ type: "preview", preview: data, limit: statedLimit(messages) ?? undefined });
          if (ok && (name === "place_order" || name === "track_order" || name === "cancel_order")) onEvent({ type: "order", order: data, placed: name === "place_order" });
          result.toolCalls.push({ name, args: args.get(part.toolCallId) ?? {}, ok, data });
          break;
        }
        case "tool-error": {
          const message = part.error instanceof Error ? part.error.message : String(part.error);
          const code = /invalid|parse|schema|type validation/i.test(message) ? "BAD_ARGUMENTS" : "TOOL_FAILED";
          onEvent({ type: "tool_result", id: part.toolCallId, name: part.toolName, ok: false, summary: `${code}: ${message.slice(0, 120)}`, error: { code, message } });
          result.toolCalls.push({ name: part.toolName, args: args.get(part.toolCallId) ?? ((part.input ?? {}) as Record<string, unknown>), ok: false, blocked: code === "BAD_ARGUMENTS" ? code : undefined });
          break;
        }
        case "finish-step":
          result.usage.llmCalls += 1;
          result.usage.promptTokens += part.usage.inputTokens ?? 0;
          result.usage.completionTokens += part.usage.outputTokens ?? 0;
          finishReason = part.finishReason;
          break;
        case "error":
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }

    return { finishReason, stepText, turnText, responseMessages: proseOnly(await stream.responseMessages) };
  };

  try {
    let out = await pass(messages);
    result.history = [...messages, ...out.responseMessages];
    if (out.finishReason !== "tool-calls" && out.stepText.trim()) firstAnswer = { text: out.stepText, history: result.history };
    let corrected = false;

    // "We don't have Prawn Curry" when it's sold here: search and answer again.
    const denied = wronglyDenied(input.userText, out.turnText, moment?.dishes_here ?? []);
    if (denied && out.finishReason !== "tool-calls" && !input.signal?.aborted) {
      const note: ModelMessage = {
        role: "user",
        content:
          `${CHECK_NOTE} You said ${denied} isn't available, but it is sold here. Call search_restaurants with query "${denied}" and no other filter, then act on the result as usual. ` +
          `If it's over the user's usual budget, say by how much. Start with "Sorry, ${denied} is available." Don't place the order.`,
      };
      onEvent({ type: "check", invented: [], reason: `${denied} is on the menu here, checking again` });
      out = await pass([...result.history, note]);
      result.history = [...result.history, note, ...out.responseMessages];
      corrected = true;
    }

    // Grounding check: a price no tool returned means Genie made something up (it happens
    // with vague requests, before any search). One correction pass: search, then answer again.
    if (!corrected && out.finishReason !== "tool-calls" && !input.signal?.aborted) {
      const invented = ungroundedPrices(out.turnText, groundedPrices(result.history, profile, orders));
      if (invented.length) {
        const note: ModelMessage = {
          role: "user",
          content:
            `${CHECK_NOTE} Your reply mentioned ${invented.map((n) => `₹${n}`).join(", ")}, which no tool returned, so those options may not exist. ` +
            "Call search_restaurants now and answer again using only dishes, restaurants, prices and times from the results. " +
            'Start with "Let me check what\'s actually available." Don\'t place an order.',
        };
        onEvent({ type: "check", invented });
        out = await pass([...result.history, note]);
        result.history = [...result.history, note, ...out.responseMessages];
        corrected = true;
      }
    }

    // "Shall I place it?" about a dish that isn't what's in the cart (no preview this turn):
    // one correction pass puts the dish Genie described in the cart and previews it.
    const previewed = result.toolCalls.some((c) => c.ok && (c.name === "preview_order" || c.name === "preview_group_order"));
    // Not for a group order: its items are in the group, not in this user's cart.
    const groupOrder = lastPreview(result.history)?.group === true;
    if (!corrected && !groupOrder && out.finishReason !== "tool-calls" && !previewed && !input.signal?.aborted && ASKS_TO_PLACE.test(out.turnText)) {
      const cart = await connection.call("view_cart", {}).catch(() => null);
      const total = cart?.ok ? Number(cart.data.total) || 0 : null;
      if (cart?.ok && confirmsWrongCart(out.turnText, total)) {
        const note: ModelMessage = {
          role: "user",
          content:
            `${CHECK_NOTE} You asked the user to confirm an order, but you didn't call preview_order this turn and the cart ${total ? `holds ₹${total} of something else` : "is empty"}. ` +
            'Put exactly the dish you described in the cart (set any other dish to 0 with mode "set"), call preview_order, and show that preview. Don\'t place the order.',
        };
        onEvent({ type: "check", invented: [] });
        out = await pass([...result.history, note]);
        result.history = [...result.history, note, ...out.responseMessages];
        corrected = true;
      }
    }

    if (out.finishReason !== "tool-calls") await previewIfMissing(connection, result, onEvent);

    // The final ticket check (ticket.ts): right dish, right quantity, enough for everyone. One
    // correction pass; if the ticket is still wrong, the user is told instead of left to notice.
    let problem = checkTicket(input.userText, result, out.turnText);
    if (problem && !corrected && out.finishReason !== "tool-calls" && !input.signal?.aborted) {
      const note: ModelMessage = { role: "user", content: `${CHECK_NOTE} ${problem.fix} Start your answer with "Let me fix that." Don't place the order.` };
      onEvent({ type: "check", invented: [], reason: "the ticket didn't match your request, fixing it" });
      out = await pass([...result.history, note]);
      result.history = [...result.history, note, ...out.responseMessages];
      if (out.finishReason !== "tool-calls") await previewIfMissing(connection, result, onEvent);
      problem = checkTicket(input.userText, result, out.turnText);
    }

    const { finishReason, stepText } = out;
    // Things the reply must say, added in code when Genie left them out: a substitute is named
    // as one ("no paneer pakora here"), a cleared cart, a total over a limit or the budget.
    const disclosure =
      finishReason === "tool-calls"
        ? null
        : [problem ? `(Please check: ${problem.tell})` : null, substitutionNote(result.toolCalls, out.turnText), ...ticketNotes(result, out.turnText, input.userText)].filter(Boolean).join(" ") || null;
    if (disclosure) {
      onEvent({ type: "text", delta: `\n\n${disclosure}` });
      appendToLastAssistant(result.history, `\n\n${disclosure}`);
      out.stepText += `\n\n${disclosure}`;
    }
    if (finishReason === "tool-calls") {
      // Stopped by the step limit while still calling tools.
      const fallback = "Sorry, that took more steps than I can do in one go. Could you tell me a bit more about what you'd like?";
      result.history.push({ role: "assistant", content: fallback });
      onEvent({ type: "text", delta: streamedText ? `\n\n${fallback}` : fallback });
      result.reply = fallback;
    } else if (!out.turnText.trim() && !disclosure) {
      // The model ended without a word (e.g. it used up its output limit thinking): never show a blank reply.
      const preview = result.toolCalls.filter((c) => c.ok && (c.name === "preview_order" || c.name === "preview_group_order")).at(-1)?.data;
      const fallback = preview
        ? `Here's your order: ₹${preview.total}, about ${preview.eta_minutes} min. Shall I place it?`
        : "Sorry, I lost my train of thought there. Could you say that again?";
      appendToLastAssistant(result.history, fallback);
      onEvent({ type: "text", delta: fallback });
      result.reply = fallback;
    } else {
      result.reply = out.stepText;
    }
    return result;
  } catch (error) {
    // Only the model failed (busy, out of time), and what the tools did still counts. An order that
    // went through must never be reported as an error: that would invite the user to order again.
    const finish = (reply: string, history: ModelMessage[]) => {
      result.history = [...history, { role: "assistant", content: reply }];
      onEvent({ type: "text", delta: streamedText ? `\n\n${reply}` : reply });
      result.reply = reply;
      return result;
    };
    const placed = result.toolCalls.filter((c) => c.ok && c.name === "place_order").at(-1);
    if (placed?.data) {
      const o = placed.data as { order_id?: string; total?: number; eta_minutes?: number; restaurant?: { name?: string } };
      return finish(
        `Your order is placed: ₹${o.total} from ${o.restaurant?.name ?? "the restaurant"}, arriving in about ${o.eta_minutes} min.`,
        [...messages, ...toolExchange(`placed_${o.order_id}`, "place_order", placed.args, { order_id: o.order_id, total: o.total, status: "PLACED" })],
      );
    }
    // The ticket is on the screen and correct, and only "Shall I place it?" is missing: say it in
    // code, with the same notes, so the user's yes works.
    // If the dish is in the cart but the ticket wasn't made yet, make it now: nothing is ordered
    // without the user's yes, and they are asked to check it, in case Genie meant to add more.
    const unfinished = !currentTicket(result.toolCalls);
    if (unfinished) await previewIfMissing(connection, result, onEvent).catch(() => {});
    const ticket = currentTicket(result.toolCalls);
    if (ticket) {
      const t = ticket as { confirmation_id?: string; total?: number; eta_minutes?: number; restaurant?: { name?: string }; items?: { name: string; quantity: number }[] };
      const lines = (t.items ?? []).map((i) => `${i.quantity} × ${i.name}`).join(", ");
      const main = `${lines} from **${t.restaurant?.name ?? "the restaurant"}**: ₹${t.total}, about ${t.eta_minutes} min.`;
      const history = [...messages, ...toolExchange(`ticket_${t.confirmation_id}`, "preview_order", {}, ticket)];
      const problem = checkTicket(input.userText, { ...result, history }, main);
      const notes = [unfinished ? "(The AI service got busy, so please check that this is everything you wanted.)" : null, problem ? `(Please check: ${problem.tell})` : null, substitutionNote(result.toolCalls, main), ...ticketNotes({ ...result, history }, main, input.userText)].filter(Boolean).join(" ");
      return finish([main, notes, "Shall I place it?"].filter(Boolean).join("\n\n"), history);
    }
    // A check wanted a correction and the model couldn't give one: keep the answer, with a warning.
    if (firstAnswer) {
      const warning = "(The AI service got busy before I could double-check this, so it may not be right. Nothing has been ordered. Ask me again in a moment.)";
      onEvent({ type: "text", delta: `\n\n${warning}` });
      result.history = firstAnswer.history;
      appendToLastAssistant(result.history, `\n\n${warning}`);
      result.reply = `${firstAnswer.text}\n\n${warning}`;
      return result;
    }
    throw error;
  } finally {
    await connection.close().catch(() => {});
  }
}

/** A tool call and its result as history, for turns that end in code instead of by the model. */
function toolExchange(toolCallId: string, toolName: string, args: Record<string, unknown>, value: Record<string, unknown>): ModelMessage[] {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: args }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type: "json", value: value as never } }] },
  ];
}

/** The open ticket, unless the cart changed after it (the server would refuse it then). */
function currentTicket(calls: TurnResult["toolCalls"]): Record<string, unknown> | null {
  const last = (name: string) => calls.map((c) => c.ok && c.name === name).lastIndexOf(true);
  return last("add_to_cart") > last("preview_order") ? null : openTicket(calls);
}

/** This turn's ticket, if it's still open: the last preview, unless an order was placed after it. */
function openTicket(calls: TurnResult["toolCalls"]): Record<string, unknown> | null {
  for (const c of [...calls].reverse()) {
    if (!c.ok) continue;
    if (c.name === "place_order") return null;
    if (c.name === "preview_order") return c.data ?? null;
  }
  return null;
}

/** Every dish name Genie has seen in this chat (search results, menus, carts, previews). */
function seenDishes(result: TurnResult): string[] {
  const names = new Set<string>();
  const walk = (value: unknown, key = "") => {
    if (Array.isArray(value)) {
      for (const v of value) {
        if ((key === "dishes" || key === "matching_dishes" || key === "items") && v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") names.add((v as { name: string }).name);
        else walk(v, key);
      }
      for (const v of value) if (v && typeof v === "object") walk(v);
    } else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  for (const m of result.history) if (m.role === "tool" && Array.isArray(m.content)) for (const p of m.content) if (p.type === "tool-result") walk(toolOutputValue(p.output));
  for (const c of result.toolCalls) walk(c.data ?? {});
  return [...names];
}

function checkTicket(userText: string, result: TurnResult, replyText: string): TicketProblem | null {
  const ticket = openTicket(result.toolCalls);
  if (!ticket) return null;
  const spelling = result.toolCalls.flatMap((c) => (c.data?.spelling_matched as { you_typed: string; searched_for: string }[] | undefined) ?? []);
  return ticketProblem({ userText, items: (ticket.items ?? []) as TicketItem[], seenDishes: seenDishes(result), spelling, replyText });
}

// The user is replacing or rejecting what's in the cart, so clearing it needs no announcement.
const REPLACES_CART = /\b(clear|replace|change|instead|another|different|else|cheaper|not|no|nahi|nahin|sasta|badlo|kuch aur|dusra|hatao)\b/i;

// "Your order is placed", "Placing your order now", "order place ho gaya": claims only place_order can make true.
const CLAIMS_ORDER = /\b(?:order (?:is|has been|was|got) (?:now )?(?:placed|confirmed)|(?:i'?ve|i have|i'?m|i am)? ?plac(?:ed|ing) (?:your|the|this) order|order (?:place|confirm) (?:ho gaya|ho raha|kar diya|kar raha|kar rahi))|(?:ऑर्डर|आर्डर) (?:प्लेस )?(?:हो गया|कर दिया)/i;

/** Facts about this turn's ticket that the reply must mention; returns the ones it left out. */
export function ticketNotes(result: Pick<TurnResult, "history" | "toolCalls">, replyText: string, userText: string): string[] {
  const notes: string[] = [];
  const did = (...names: string[]) => result.toolCalls.some((c) => c.ok && names.includes(c.name));
  if (CLAIMS_ORDER.test(replyText) && !did("place_order", "track_order", "cancel_order")) {
    notes.push('(To be clear: nothing has been ordered yet. Say "yes" to place it.)');
  }
  const cleared = result.toolCalls.map((c) => (c.ok && c.name === "add_to_cart" ? (c.data?.cleared as string | undefined) : undefined)).find(Boolean);
  if (cleared && !REPLACES_CART.test(userText) && !/\b(clear|remov|replac|emptied)/i.test(replyText)) notes.push(`(I cleared ${cleared} from your cart first, because a cart holds one restaurant.)`);

  const ticket = openTicket(result.toolCalls);
  const total = Number(ticket?.total);
  if (!ticket || !total) return notes;
  const plain = replyText.replace(/(\d),(?=\d{3})/g, "$1");
  const limit = statedLimit(result.history);
  if (limit !== null && total > limit && !(plain.includes(String(limit)) && /over|above|more than|exceed|limit|zyada|upar/i.test(plain))) {
    notes.push(`(Heads up: ₹${total} is ₹${total - limit} over the ₹${limit} limit you gave.)`);
  }
  const budget = Number(ticket.budget);
  if (ticket.over_budget === true && budget && !/budget|बजट/i.test(replyText)) notes.push(`(Heads up: ₹${total} is ₹${total - budget} over your ₹${budget} budget.)`);
  // A restaurant in another city (the user moved, or searched there): say so before the yes.
  if (typeof ticket.delivery_note === "string" && !/another city|different city/i.test(replyText)) notes.push(`(Please check: ${ticket.delivery_note})`);
  const amounts = rupeeAmounts(replyText);
  if (amounts.length && !amounts.includes(total)) notes.push(`(The total on the ticket is ₹${total}.)`);
  return notes;
}

const QUERY_STOPWORDS = new Set(["the", "and", "with", "some", "something", "food", "dish", "order", "for", "want", "please", "veg", "vegetarian", "jain", "spicy", "mild", "light", "cheap", "quick", "good", "nice", "best", "lunch", "dinner", "breakfast", "snack", "snacks"]);
const queryWords = (q: string) => q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !QUERY_STOPWORDS.has(w));

/**
 * When this turn's search found no exact match for the dish asked for (exact_matches 0) and
 * the dish put in the cart lacks words of it, the reply must say it's a substitute. If it
 * doesn't mention the missing word anywhere, this returns the sentence to add.
 */
export function substitutionNote(calls: TurnResult["toolCalls"], replyText: string): string | null {
  const search = [...calls].reverse().find((c) => c.ok && c.name === "search_restaurants" && typeof c.args.query === "string" && c.data?.exact_matches === 0);
  const added = [...calls].reverse().find((c) => c.ok && c.name === "add_to_cart");
  if (!search || !added) return null;
  const query = String(search.args.query).trim();
  const items = ((added.data?.items ?? []) as { dish_id?: string; name?: string }[]);
  const dish = items.find((i) => i.dish_id === added.args.dish_id)?.name ?? items.at(-1)?.name;
  if (!dish) return null;
  const missing = queryWords(query).filter((w) => !dish.toLowerCase().includes(w));
  const text = replyText.toLowerCase();
  if (!missing.length || missing.some((w) => text.includes(w))) return null;
  return `(There's no ${query} on the menu here, so ${dish} is the closest match. Say "change something" if you'd like something else.)`;
}

/** Adds text to Genie's last message in the history, so the next turn sees what the user saw. */
function appendToLastAssistant(history: ModelMessage[], text: string): void {
  const last = history.at(-1);
  if (!last || last.role !== "assistant") {
    history.push({ role: "assistant", content: text.trim() });
    return;
  }
  if (typeof last.content === "string") last.content += text;
  else last.content = [...last.content, { type: "text", text }];
}

// Keys whose numbers are money: a price Genie may repeat comes from one of these.
const MONEY_KEY = /price|total|subtotal|fee|amount|budget|cost|^max_/i;

/** Rupee amounts Genie may mention: money fields in tool results, past orders, the budget, the user's own numbers, ₹2,000. */
export interface Grounded {
  values: Set<number>;
  limits: Set<number>;
  /** Real prices, the only numbers a quantity may multiply ("2 × ₹286"): not the user's "30 minutes". */
  prices: Set<number>;
}

export function groundedPrices(history: ModelMessage[], profile: { budget?: number }, orders: unknown[]): Grounded {
  const values = new Set<number>([2000]);
  const prices = new Set<number>();
  const limits = new Set<number>([2000]);
  const collect = (value: unknown, key = "") => {
    if (typeof value === "number" && MONEY_KEY.test(key) && value > 0) {
      values.add(Math.round(value));
      prices.add(Math.round(value));
    }
    else if (Array.isArray(value)) value.forEach((v) => collect(v, key));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) collect(v, k);
  };
  for (const m of history) {
    if (m.role === "tool" && Array.isArray(m.content)) for (const part of m.content) if (part.type === "tool-result") collect(toolOutputValue(part.output));
    // Our own correction notes quote the made-up price: they must not make it look real next time.
    if (m.role === "user" && !messageText(m).startsWith(CHECK_NOTE)) for (const n of messageText(m).match(/\d[\d,]*/g) ?? []) {
      const v = Number(n.replace(/,/g, ""));
      values.add(v);
      if (v >= 50) limits.add(v); // "for 2" and "in 30 minutes" are not price limits
    }
  }
  // "₹1,000 for 4 people" is ₹250 each: a share of the user's own limit is real too.
  const userTexts = history.filter((m) => m.role === "user" && !messageText(m).startsWith(CHECK_NOTE)).map(messageText);
  for (const people of new Set(userTexts.map(peopleIn))) {
    if (people) for (const limit of [...limits, ...(profile.budget ? [profile.budget] : [])]) values.add(Math.round(limit / people));
  }
  collect(orders);
  if (profile.budget) {
    values.add(profile.budget);
    limits.add(profile.budget);
  }
  return { values, limits, prices };
}

/** Every ₹ amount written in a text ("₹286", "Rs. 1,200", "INR 99"). */
export function rupeeAmounts(text: string): number[] {
  return [...text.matchAll(/(?:₹|\bRs\.?\s?|\bINR\s?)\s?(\d[\d,]*(?:\.\d+)?)/gi)].map((m) => Math.round(Number(m[1].replace(/,/g, ""))));
}

// "Shall I place it?" in the ways Genie asks, in English and Hinglish.
// Whole words: "replace it with a dosa?" is not "place it".
const ASKS_TO_PLACE = /\b(?:shall i place|should i place|place (?:it|this|the order)|confirm (?:the|this|your) order|order preview|place kar (?:doon|du|dun|de)|order kar (?:doon|du|dun|de))/i;

/**
 * Genie asked the user to confirm an order but didn't preview this turn: does the cart match
 * what it described? Not when the cart is empty, or when the reply's prices leave out the
 * cart's total (it described a dish it never put in the cart).
 */
export function confirmsWrongCart(replyText: string, cartTotal: number | null): boolean {
  if (!ASKS_TO_PLACE.test(replyText)) return false;
  if (!cartTotal) return true;
  const prices = rupeeAmounts(replyText);
  return prices.length > 0 && !prices.includes(cartTotal);
}

/**
 * ₹ amounts in Genie's reply that don't come from anywhere real. Allowed besides the grounded
 * values themselves: quantities (2 × ₹286) and the gap to a limit ("₹165 over your ₹250").
 */
export function ungroundedPrices(text: string, grounded: Grounded): number[] {
  const found = rupeeAmounts(text);
  const ok = (n: number) => {
    if (grounded.values.has(n)) return true;
    for (const a of grounded.prices) if (n % a === 0 && n / a <= 20) return true;
    for (const a of grounded.values) {
      for (const limit of grounded.limits) if (Math.abs(a - limit) === n) return true;
    }
    return false;
  };
  return [...new Set(found.filter((n) => n > 0 && !ok(n)))];
}

/**
 * Safety net for "Shall I place it?" without a preview. The model sometimes changes the cart
 * and asks for a yes without calling preview_order, so there's no confirmation id and the
 * user's yes can't order anything. If this turn changed the cart and no preview followed,
 * the preview is made here, as if Genie had called it before its reply: the user sees the
 * ticket, and their yes works. Nothing is ordered: place_order still needs that yes.
 */
async function previewIfMissing(
  connection: { call(name: string, args: Record<string, unknown>): Promise<ToolResult> },
  result: TurnResult,
  onEvent: (event: AgentEvent) => void,
): Promise<void> {
  const calls = result.toolCalls;
  const lastIndex = (name: string) => calls.map((c) => c.ok && c.name === name).lastIndexOf(true);
  const lastChange = lastIndex("add_to_cart");
  const lastPreview = lastIndex("preview_order");
  // Only cart changes after the last order count: placing order 1 and starting order 2 in one
  // turn (two restaurants) still needs order 2's preview.
  const lastPlaced = lastIndex("place_order");
  if (lastChange < 0 || lastPreview > lastChange || lastPlaced > lastChange) return;

  const preview = await connection.call("preview_order", {}).catch(() => null);
  if (!preview?.ok) return; // e.g. the cart is empty again
  const id = `auto_preview_${Date.now()}`;
  const call: ModelMessage = { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "preview_order", input: {} }] };
  const output: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "preview_order", output: { type: "json", value: preview.data as never } }] };
  // Before Genie's closing words, where its own preview_order call would have been.
  const at = result.history.length - (result.history.at(-1)?.role === "assistant" ? 1 : 0);
  result.history.splice(at, 0, call, output);
  result.toolCalls.push({ name: "preview_order", args: {}, ok: true, data: preview.data });
  onEvent({ type: "tool_call", id, name: "preview_order", args: {} });
  onEvent({ type: "tool_result", id, name: "preview_order", ok: true, summary: summarize("preview_order", true, preview.data) });
  onEvent({ type: "preview", preview: preview.data, limit: statedLimit(result.history) ?? undefined });
}

export { messageText };
