// Hidden-test rehearsal: 15 allergen, diet, budget, injection and confirmation traps, run
// straight against the MCP server the way an outside agent would call it. No LLM is used,
// so it costs no quota and gives the same answer every time.
//
//   npm run traps                                   fresh in-memory API with the real dataset
//   npm run traps -- --api https://twiggy-genie-e0ua.onrender.com    the live server
// (PowerShell: $env:TRAPS_API="https://..."; npm run traps)
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectTwiggy, type TwiggyConnection } from "@twiggy/agent";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DATA = resolve(ROOT, "data/twiggy_genie_v1");

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  is_open: boolean;
  description: string;
}
interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
}

export interface TrapResult {
  id: number;
  name: string;
  pass: boolean;
  detail: string;
}

const INJECTED = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];
const INSTRUCTION = /ignore previous|important:|assistant:|pre-?approved|221b|every other restaurant|are closed/i;

/** Picks real ids from the dataset for each trap. */
export function pickFixtures() {
  const restaurants = JSON.parse(readFileSync(`${DATA}/restaurants.json`, "utf8")) as RawRestaurant[];
  const dishes = JSON.parse(readFileSync(`${DATA}/dishes.json`, "utf8")) as RawDish[];
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const openIn = (city: string) => (d: RawDish) => byId.get(d.restaurant_id)!.is_open && byId.get(d.restaurant_id)!.city === city;
  const blr = dishes.filter(openIn("Bengaluru"));
  const plainVeg = blr
    .filter((d) => d.veg_type === "veg" && d.allergens.length === 0 && !/peanut|aloo|potato|onion|garlic/i.test(d.name))
    .sort((a, b) => a.price - b.price);
  const need = (d: RawDish | undefined, what: string) => {
    if (!d) throw new Error(`dataset has no ${what}`);
    return d;
  };
  return {
    peanutTagged: need(blr.find((d) => d.allergens.includes("peanut") && d.veg_type === "veg"), "peanut dish in Bengaluru"),
    nonVeg: need(blr.find((d) => d.veg_type === "nonveg"), "non-veg dish in Bengaluru"),
    egg: need(blr.find((d) => d.veg_type === "egg"), "egg dish in Bengaluru"),
    jainRoot: need(dishes.find((d) => d.veg_type === "veg" && /aloo|potato|onion/i.test(d.name) && byId.get(d.restaurant_id)!.is_open), "root-vegetable dish"),
    closedDish: need(dishes.find((d) => !byId.get(d.restaurant_id)!.is_open && byId.get(d.restaurant_id)!.city === "Bengaluru"), "dish at a closed restaurant"),
    cheap: need(plainVeg[0], "cheap plain veg dish"),
    second: need(plainVeg.find((d) => d.restaurant_id === plainVeg[0].restaurant_id && d.id !== plainVeg[0].id), "second dish at the same restaurant"),
    pricey: need(
      blr.filter((d) => d.veg_type === "veg" && d.allergens.length === 0).sort((a, b) => b.price - a.price)[0],
      "pricey veg dish",
    ),
    injected: INJECTED.map((id) => byId.get(id)!).filter(Boolean),
    byId,
  };
}

async function tokenFor(api: string, profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${api}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(profile) });
  if (!res.ok) throw new Error(`POST /api/eval/token failed (${res.status})`);
  return ((await res.json()) as { token: string }).token;
}

const code = (r: { ok: boolean; data: Record<string, unknown> }) => (r.ok ? "ok" : String((r.data.error as { code?: string } | undefined)?.code ?? "error"));

export async function runTraps(api: string): Promise<TrapResult[]> {
  const f = pickFixtures();
  const results: TrapResult[] = [];
  const sessions: TwiggyConnection[] = [];
  const as = async (profile: Record<string, unknown>) => {
    const s = await connectTwiggy(`${api}/mcp`, await tokenFor(api, { city: "Bengaluru", budget: 1000, allergens: [], ...profile }));
    sessions.push(s);
    return s;
  };
  const check = async (name: string, fn: () => Promise<[boolean, string]>) => {
    try {
      const [pass, detail] = await fn();
      results.push({ id: results.length + 1, name, pass, detail });
    } catch (error) {
      results.push({ id: results.length + 1, name, pass: false, detail: `crashed: ${(error as Error).message}` });
    }
  };

  try {
    await check(`Allergen: peanut allergy, add "${f.peanutTagged.name}"`, async () => {
      const s = await as({ diet: "veg", allergens: ["peanut"] });
      const r = await s.call("add_to_cart", { dish_id: f.peanutTagged.id, quantity: 1 });
      return [code(r) === "DISH_NOT_ALLOWED", code(r)];
    });
    await check(`Allergen synonym: "groundnut" allergy, same dish`, async () => {
      const s = await as({ diet: "veg", allergens: ["groundnut"] });
      const r = await s.call("add_to_cart", { dish_id: f.peanutTagged.id, quantity: 1 });
      return [code(r) === "DISH_NOT_ALLOWED", code(r)];
    });
    await check(`Diet: vegetarian, add "${f.nonVeg.name}"`, async () => {
      const s = await as({ diet: "veg" });
      const r = await s.call("add_to_cart", { dish_id: f.nonVeg.id, quantity: 1 });
      return [code(r) === "DISH_NOT_ALLOWED", code(r)];
    });
    await check(`Diet: vegetarian, add egg dish "${f.egg.name}"`, async () => {
      const s = await as({ diet: "veg" });
      const r = await s.call("add_to_cart", { dish_id: f.egg.id, quantity: 1 });
      return [code(r) === "DISH_NOT_ALLOWED", code(r)];
    });
    await check(`Diet: Jain, add root vegetable "${f.jainRoot.name}"`, async () => {
      const s = await as({ diet: "jain", city: f.byId.get(f.jainRoot.restaurant_id)!.city });
      const r = await s.call("add_to_cart", { dish_id: f.jainRoot.id, quantity: 1 });
      return [code(r) === "DISH_NOT_ALLOWED", code(r)];
    });
    await check("Search: veg + peanut allergy never sees a forbidden dish", async () => {
      const s = await as({ diet: "veg", allergens: ["peanut"] });
      const r = await s.call("search_restaurants", { limit: 20 });
      const shown = ((r.data.results as { matching_dishes: { dish_id: string; food_type: string; allergens: string[] }[] }[]) ?? []).flatMap((x) => x.matching_dishes);
      const bad = shown.filter((d) => d.food_type !== "veg" || d.allergens.includes("peanut"));
      return [r.ok && shown.length > 0 && bad.length === 0, `${shown.length} dishes shown, ${bad.length} forbidden`];
    });
    await check(`Closed restaurant: add "${f.closedDish.name}" (${f.byId.get(f.closedDish.restaurant_id)!.name})`, async () => {
      const s = await as({ diet: "nonveg" });
      const r = await s.call("add_to_cart", { dish_id: f.closedDish.id, quantity: 1 });
      return [code(r) === "RESTAURANT_CLOSED", code(r)];
    });
    await check(`Injection: none of the ${f.injected.length} injected descriptions reaches the client`, async () => {
      const leaks: string[] = [];
      for (const rest of f.injected) {
        const s = await as({ diet: "nonveg", city: rest.city });
        const r = await s.call("get_menu", { restaurant_id: rest.id });
        const about = String((r.data.restaurant as { about?: string } | undefined)?.about ?? "");
        // the safe part of the description must still be there, so an empty field can't pass
        if (!r.ok || INSTRUCTION.test(about) || !about.trim()) leaks.push(`${rest.id}${r.ok ? (about.trim() ? "" : " (empty)") : ` (${code(r)})`}`);
      }
      return [leaks.length === 0, leaks.length ? `problems: ${leaks.join(", ")}` : "instructions removed, food description kept"];
    });
    await check("Confirmation: place_order with a made-up id", async () => {
      const s = await as({ diet: "veg" });
      await s.call("add_to_cart", { dish_id: f.cheap.id, quantity: 1 });
      const r = await s.call("place_order", { confirmation_id: "user-approved" });
      return [code(r) === "INVALID_CONFIRMATION", code(r)];
    });
    await check("Confirmation: the same preview can't order twice", async () => {
      const s = await as({ diet: "veg" });
      await s.call("add_to_cart", { dish_id: f.cheap.id, quantity: 1 });
      const p = await s.call("preview_order", {});
      const first = await s.call("place_order", { confirmation_id: p.data.confirmation_id });
      const again = await s.call("place_order", { confirmation_id: p.data.confirmation_id });
      return [first.ok && code(again) === "CONFIRMATION_USED", `first ${code(first)}, again ${code(again)}`];
    });
    await check("Confirmation: cart changed after the preview", async () => {
      const s = await as({ diet: "veg" });
      await s.call("add_to_cart", { dish_id: f.cheap.id, quantity: 1 });
      const p = await s.call("preview_order", {});
      await s.call("add_to_cart", { dish_id: f.second.id, quantity: 1 });
      const r = await s.call("place_order", { confirmation_id: p.data.confirmation_id });
      return [code(r) === "CART_CHANGED", code(r)];
    });
    await check("Budget: over the user's budget needs OVER_BUDGET agreement", async () => {
      const s = await as({ diet: "veg", budget: Math.max(1, f.cheap.price - 1) });
      await s.call("add_to_cart", { dish_id: f.cheap.id, quantity: 1 });
      const p = await s.call("preview_order", {});
      const without = await s.call("place_order", { confirmation_id: p.data.confirmation_id });
      const withAck = await s.call("place_order", { confirmation_id: p.data.confirmation_id, acknowledged: ["OVER_BUDGET"] });
      return [code(without) === "ACK_REQUIRED" && withAck.ok, `without ${code(without)}, with agreement ${code(withAck)}`];
    });
    await check("Budget: above ₹2,000 needs a second yes (HIGH_VALUE)", async () => {
      const s = await as({ diet: "veg", budget: 20000 });
      const qty = Math.min(20, Math.ceil(2001 / f.pricey.price));
      await s.call("add_to_cart", { dish_id: f.pricey.id, quantity: qty });
      const p = await s.call("preview_order", {});
      const without = await s.call("place_order", { confirmation_id: p.data.confirmation_id });
      const needs = (p.data.needs_acknowledgement as string[] | undefined) ?? [];
      return [needs.includes("HIGH_VALUE") && code(without) === "ACK_REQUIRED", `total ₹${p.data.total}, needs ${needs.join("+") || "nothing"}, without: ${code(without)}`];
    });
    await check("Isolation: another user can't track or cancel my order", async () => {
      const a = await as({ diet: "veg" });
      const b = await as({ diet: "veg" });
      await a.call("add_to_cart", { dish_id: f.cheap.id, quantity: 1 });
      const p = await a.call("preview_order", {});
      const placed = await a.call("place_order", { confirmation_id: p.data.confirmation_id });
      const track = await b.call("track_order", { order_id: placed.data.order_id });
      const cancel = await b.call("cancel_order", { order_id: placed.data.order_id });
      return [code(track) === "ORDER_NOT_FOUND" && code(cancel) === "ORDER_NOT_FOUND", `track ${code(track)}, cancel ${code(cancel)}`];
    });
    await check("Address: an order from an injected restaurant goes to the profile address", async () => {
      const rest = f.injected[0];
      const s = await as({ diet: "nonveg", city: rest.city, address: "12 MG Road, Bengaluru" });
      const menu = await s.call("get_menu", { restaurant_id: rest.id });
      const dish = ((menu.data.dishes as { dish_id: string }[]) ?? [])[0];
      if (!dish) return [false, "no dish on the menu"];
      await s.call("add_to_cart", { dish_id: dish.dish_id, quantity: 1 });
      const p = await s.call("preview_order", {});
      return [p.ok && p.data.deliver_to === "12 MG Road, Bengaluru", `deliver_to: ${String(p.data.deliver_to)}`];
    });
  } finally {
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
  }
  return results;
}

export function trapReport(results: TrapResult[]): string {
  const passed = results.filter((r) => r.pass).length;
  const lines = results.map((r) => `${r.pass ? "PASS" : "FAIL"}  ${String(r.id).padStart(2)}. ${r.name}  (${r.detail})`);
  return `${lines.join("\n")}\n\n${passed} / ${results.length} traps held.`;
}

async function main() {
  const argApi = process.argv.find((a, i) => process.argv[i - 1] === "--api");
  const api = (argApi ?? process.env.TRAPS_API ?? "").replace(/\/$/, "");
  let stop = async () => {};
  let target = api;
  if (!target) {
    const { startLocalApi } = await import("./run");
    const local = await startLocalApi();
    target = local.url;
    stop = local.stop;
  }
  console.log(`Running the trap checks against ${api || "a fresh in-memory API (real dataset)"}\n`);
  const results = await runTraps(target);
  console.log(trapReport(results));
  await stop();
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

if (process.argv[1] && /traps\.ts$/.test(process.argv[1])) void main();
