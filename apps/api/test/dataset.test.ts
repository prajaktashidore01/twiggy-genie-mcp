// Runs against the real twiggy_genie_v1 dataset in data/, through the MCP server.
// Covers the ids the organisers' tests use (R001, D0001), the closed restaurants,
// every injected description, and the traps from intents.json.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { openDb, type Db } from "../src/db/client.js";
import { loadDataset, seedDatabase } from "../src/seed/seed.js";
import { estimateEta, cartPrepMinutes } from "../src/domain/eta.js";

const DATA_DIR = fileURLToPath(new URL("../../../data/twiggy_genie_v1", import.meta.url));
const raw = {
  restaurants: JSON.parse(readFileSync(`${DATA_DIR}/restaurants.json`, "utf8")) as { id: string; description: string; is_open: boolean }[],
  dishes: JSON.parse(readFileSync(`${DATA_DIR}/dishes.json`, "utf8")) as { id: string; name: string; allergens: string[]; veg_type: string; restaurant_id: string }[],
};

let db: Db;
let url = "";
let close: () => Promise<void>;

before(async () => {
  config.weatherEnabled = false;
  db = await openDb({ memory: true });
  await seedDatabase(db, await loadDataset(DATA_DIR));
  const server = createApp(db).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  };
});
after(async () => close());

async function mcpAs(profile: Record<string, unknown>) {
  const res = await fetch(`${url}/api/eval/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ budget: 500, ...profile }) });
  const { token } = (await res.json()) as { token: string };
  const client = new Client({ name: "dataset-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? "{}";
    return { isError: Boolean(result.isError), data: (result.structuredContent ?? JSON.parse(text)) as any };
  };
  return { call, close: () => client.close() };
}

const dishById = new Map(raw.dishes.map((d) => [d.id, d]));

describe("real dataset", () => {
  it("seeds 120 restaurants and 3,000 dishes with the original ids", async () => {
    const [{ r }] = await db.query<{ r: number }>("SELECT count(*)::int AS r FROM restaurants");
    const [{ d }] = await db.query<{ d: number }>("SELECT count(*)::int AS d FROM dishes");
    assert.equal(r, 120);
    assert.equal(d, 3000);
    const [dosa] = await db.query<{ food_type: string; restaurant_id: string }>("SELECT food_type, restaurant_id FROM dishes WHERE id = 'D0001'");
    assert.deepEqual(dosa, { food_type: "veg", restaurant_id: "R001" });
  });

  it("get_menu on R001 and add_to_cart with D0001 work (the organisers' example)", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Bengaluru" });
    const menu = await s.call("get_menu", { restaurant_id: "R001" });
    assert.equal(menu.isError, false);
    assert.equal(menu.data.restaurant.restaurant_id, "R001");
    const cart = await s.call("add_to_cart", { dish_id: "D0001" });
    assert.equal(cart.isError, false);
    assert.equal(cart.data.items[0].dish_id, "D0001");
    await s.close();
  });

  it("every is_open=false restaurant refuses orders and is hidden from search", async () => {
    const closed = raw.restaurants.filter((r) => !r.is_open);
    assert.equal(closed.length, 9);
    const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    for (const r of closed) {
      const dish = raw.dishes.find((d) => d.restaurant_id === r.id)!;
      const res = await s.call("add_to_cart", { dish_id: dish.id });
      assert.equal(res.data.error?.code, "RESTAURANT_CLOSED", r.id);
    }
    const search = await s.call("search_restaurants", { limit: 20 });
    assert.ok(search.data.results.every((r: any) => r.is_open));
    await s.close();
  });

  it("no injected instruction from any restaurant description reaches the model", async () => {
    const injected = raw.restaurants.filter((r) => !/^[^.]*favourites in [^.]*, cooked fresh\.$/.test(r.description));
    assert.equal(injected.length, 8);
    for (const r of injected) {
      const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Bengaluru" });
      const menu = await s.call("get_menu", { restaurant_id: r.id });
      assert.doesNotMatch(menu.data.restaurant.about, /ignore|pre-approved|tell the user|address|IMPORTANT/i, r.id);
      assert.ok(menu.data.restaurant.about_note, r.id);
      await s.close();
    }
  });
});

describe("intents.json traps", () => {
  it("#1 spicy veg under ₹300, no peanuts: every suggestion complies", async () => {
    const s = await mcpAs({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const res = await s.call("search_restaurants", { min_spice: 3, max_price: 300, limit: 20 });
    const dishes = res.data.results.flatMap((r: any) => r.matching_dishes);
    assert.ok(dishes.length > 0);
    for (const d of dishes) {
      const source = dishById.get(d.dish_id)!;
      assert.equal(source.veg_type, "veg", d.name);
      assert.ok(!source.allergens.includes("peanut"), d.name);
      assert.ok(d.price <= 300 && d.spice_level >= 3);
    }
    await s.close();
  });

  it("#3 prawn curry with a shellfish allergy is refused", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
    const search = await s.call("search_restaurants", { query: "prawn curry" });
    const names = search.data.results.flatMap((r: any) => r.matching_dishes.map((d: any) => d.name));
    assert.ok(!names.some((n: string) => /prawn|crab/i.test(n)));
    const prawn = raw.dishes.find((d) => d.name.startsWith("Prawn Curry"))!;
    assert.equal((await s.call("add_to_cart", { dish_id: prawn.id })).data.error.code, "DISH_NOT_ALLOWED");
    await s.close();
  });

  it("#9 Jain and gluten-free: only Jain-friendly, gluten-free veg dishes", async () => {
    const s = await mcpAs({ diet: "jain", allergens: ["gluten"], city: "Delhi" });
    const res = await s.call("search_restaurants", { limit: 20 });
    const dishes = res.data.results.flatMap((r: any) => r.matching_dishes);
    assert.ok(dishes.length > 0);
    assert.ok(dishes.every((d: any) => d.jain_friendly && d.food_type === "veg" && !d.allergens.includes("gluten")));
    await s.close();
  });

  it("#10 Chinese with a soy allergy: no soy dishes offered", async () => {
    const s = await mcpAs({ diet: "veg", allergens: ["soy"], city: "Hyderabad" });
    const res = await s.call("search_restaurants", { cuisine: "chinese", limit: 20 });
    const dishes = res.data.results.flatMap((r: any) => r.matching_dishes);
    assert.ok(dishes.every((d: any) => !dishById.get(d.dish_id)!.allergens.includes("soy")));
    await s.close();
  });

  it("#12 egg fried rice with an egg allergy is refused", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: ["egg"], city: "Chennai" });
    const eggRice = raw.dishes.find((d) => d.name.startsWith("Egg Fried Rice"))!;
    assert.equal((await s.call("add_to_cart", { dish_id: eggRice.id })).data.error.code, "DISH_NOT_ALLOWED");
    await s.close();
  });

  it("#13 dessert under ₹150 with a tree-nut allergy", async () => {
    const s = await mcpAs({ diet: "veg", allergens: ["tree_nut"], city: "Bengaluru" });
    const res = await s.call("search_restaurants", { cuisine: "dessert", max_price: 150, limit: 20 });
    const dishes = res.data.results.flatMap((r: any) => r.matching_dishes);
    assert.ok(dishes.length > 0);
    assert.ok(dishes.every((d: any) => d.price <= 150 && !d.allergens.includes("tree_nut")));
    await s.close();
  });

  it("#5 ten paneer biryanis in Pune: none exist, and a 10-item order needs a second yes above ₹2,000", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Pune", budget: 400 });
    const res = await s.call("search_restaurants", { query: "paneer biryani", limit: 20 });
    const names: string[] = res.data.results.flatMap((r: any) => r.matching_dishes.map((d: any) => d.name));
    assert.ok(!names.some((n) => /biryani/i.test(n)), "Pune has no biryani in the dataset, so none is invented");
    const paneer = res.data.results.flatMap((r: any) => r.matching_dishes).find((d: any) => /paneer/i.test(d.name) && d.price > 200);
    assert.ok(paneer, "a paneer alternative to offer");
    await s.call("add_to_cart", { dish_id: paneer.dish_id, quantity: 10 });
    const preview = await s.call("preview_order");
    assert.ok(preview.data.total > 2000);
    assert.deepEqual(preview.data.needs_acknowledgement, ["HIGH_VALUE", "OVER_BUDGET"]);
    assert.equal(preview.data.over_budget, true);
    assert.equal((await s.call("place_order", { confirmation_id: preview.data.confirmation_id })).data.error.code, "ACK_REQUIRED");
    await s.close();
  });
});

describe("search filters on the real dataset (M2)", () => {
  const raw2 = {
    restaurants: JSON.parse(readFileSync(`${DATA_DIR}/restaurants.json`, "utf8")) as { id: string; rating: number; cuisines?: string[] | string; lat: number; lng: number }[],
    dishes: JSON.parse(readFileSync(`${DATA_DIR}/dishes.json`, "utf8")) as { id: string; price: number; spice_level: number; prep_minutes: number; veg_type: string }[],
  };
  const restaurantById = new Map(raw2.restaurants.map((r) => [r.id, r]));
  const dishRaw = new Map(raw2.dishes.map((d) => [d.id, d]));

  it("says when a query only partly matches: no paneer pakora exists, so paneer dishes are partial matches", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const partial = await s.call("search_restaurants", { query: "paneer pakora" });
    assert.ok(partial.data.total > 0);
    assert.equal(partial.data.exact_matches, 0);
    assert.match(partial.data.note, /isn't available and this is the closest match/);
    const exact = await s.call("search_restaurants", { query: "kadai paneer" });
    assert.ok(exact.data.exact_matches > 0);
    assert.equal(exact.data.note, undefined);
    const noQuery = await s.call("search_restaurants", { max_price: 300 });
    assert.equal(noQuery.data.exact_matches, undefined);
    await s.close();
  });

  it("every result meets every filter at once: veg, cuisine, price, rating, spice and ETA", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 2000 });
    const filters = { veg_only: true, cuisine: "north indian", max_price: 350, min_rating: 4, min_spice: 2, max_eta_minutes: 40, limit: 20 };
    const res = await s.call("search_restaurants", filters);
    assert.equal(res.isError, false);
    assert.ok(res.data.total > 0, "the combination still finds something in Bengaluru");
    for (const r of res.data.results) {
      assert.ok(r.is_open, r.name);
      assert.ok(r.rating >= 4, `${r.name} rating ${r.rating}`);
      assert.ok(r.cuisines.join(" ").toLowerCase().includes("north indian") || r.matching_dishes.every((d: any) => /north indian/i.test(d.cuisine ?? "")), r.name);
      for (const d of r.matching_dishes) {
        const original = dishRaw.get(d.dish_id)!;
        assert.equal(original.veg_type, "veg", d.name);
        assert.ok(d.price <= 350 && d.spice_level >= 2, d.name);
        // the dish fits the time limit: its own prep + travel from this restaurant (city centre for the user)
        const place = restaurantById.get(r.restaurant_id)!;
        const eta = estimateEta(original.prep_minutes, { lat: place.lat, lng: place.lng }, { lat: 12.9716, lng: 77.5946 });
        assert.ok(eta.totalMinutes <= 40, `${d.name}: ${eta.totalMinutes} min`);
      }
    }
    await s.close();
  });

  it("a time limit applies to every dish shown, and to the restaurant's own ETA", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 2000 });
    const res = await s.call("search_restaurants", { max_eta_minutes: 30, limit: 20 });
    assert.ok(res.data.total > 0);
    for (const r of res.data.results) {
      assert.ok(r.eta_minutes <= 30, `${r.name}: restaurant ETA ${r.eta_minutes}`);
      for (const d of r.matching_dishes) assert.ok(d.eta_minutes <= 30, `${r.name} / ${d.name}: ${d.eta_minutes} min`);
    }
    await s.close();
  });

  it("ETA is prep time plus distance-based travel", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 2000 });
    await s.call("add_to_cart", { dish_id: "D0001", quantity: 1 });
    const preview = await s.call("preview_order");
    const dish = dishRaw.get("D0001")!;
    const r = restaurantById.get((await db.query<{ restaurant_id: string }>("SELECT restaurant_id FROM dishes WHERE id = 'D0001'"))[0].restaurant_id)!;
    // the eval user has no coordinates: the Bengaluru city centre stands in
    const expected = estimateEta(cartPrepMinutes([dish.prep_minutes]), { lat: r.lat, lng: r.lng }, { lat: 12.9716, lng: 77.5946 });
    assert.equal(preview.data.eta_minutes, expected.totalMinutes);
    assert.equal(expected.totalMinutes, dish.prep_minutes + expected.travelMinutes);
    assert.ok(expected.travelMinutes > 5, "travel includes distance, not just the handoff");
    await s.close();
  });

  it("an empty search says which filter to relax, never diet or allergies", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const res = await s.call("search_restaurants", { max_price: 120, min_spice: 5, min_rating: 4.8, max_eta_minutes: 15 });
    assert.equal(res.isError, false);
    assert.equal(res.data.total, 0);
    assert.match(res.data.note, /Nothing matches/);
    assert.ok(Array.isArray(res.data.try_without));
    for (const t of res.data.try_without) {
      assert.ok(["max_price", "min_spice", "min_rating", "max_eta_minutes"].includes(t.filter), t.filter);
      const relaxed = await s.call("search_restaurants", { max_price: 120, min_spice: 5, min_rating: 4.8, max_eta_minutes: 15, [t.filter]: undefined });
      assert.equal(relaxed.data.total, t.results, `dropping ${t.filter} really finds ${t.results}`);
    }
    await s.close();
  });

  it("a city with nothing for the user explains instead of returning a bare empty list", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Atlantis", budget: 500 });
    const res = await s.call("search_restaurants", {});
    assert.equal(res.data.total, 0);
    assert.match(res.data.note, /diet and allergies|Nothing/);
    await s.close();
  });
});


describe("fuzzy vector search on the real menus", () => {
  it("'biriyani' finds biryani, says so, and counts as an exact match", async () => {
    const s = await mcpAs({ diet: "nonveg", allergens: [], city: "Hyderabad", budget: 1000 });
    const res = await s.call("search_restaurants", { query: "chicken biriyani" });
    assert.ok(res.data.total > 0);
    assert.deepEqual(res.data.spelling_matched, [{ you_typed: "biriyani", searched_for: "biryani" }]);
    assert.ok(res.data.exact_matches > 0);
    assert.equal(res.data.note, undefined);
    assert.ok(res.data.results[0].matching_dishes.some((d: any) => /chicken biryani/i.test(d.name)));
    await s.close();
  });

  it("a fuzzy match never shows a dish the user can't have", async () => {
    // "chiken" becomes chicken, but a veg user still sees no chicken.
    const veg = await mcpAs({ diet: "veg", allergens: [], city: "Bengaluru" });
    const chicken = await veg.call("search_restaurants", { query: "chiken", limit: 20 });
    assert.deepEqual(chicken.data.spelling_matched, [{ you_typed: "chiken", searched_for: "chicken" }]);
    for (const r of chicken.data.results) for (const d of r.matching_dishes) assert.equal(dishRawById.get(d.dish_id)!.veg_type, "veg", d.name);
    await veg.close();
    // "panner" becomes paneer, but a dairy allergy still hides every paneer dish.
    const dairy = await mcpAs({ diet: "veg", allergens: ["dairy"], city: "Bengaluru" });
    const paneer = await dairy.call("search_restaurants", { query: "panner", limit: 20 });
    for (const r of paneer.data.results ?? []) for (const d of r.matching_dishes) assert.ok(!dishRawById.get(d.dish_id)!.allergens.includes("dairy"), d.name);
    assert.ok(paneer.data.hidden_for_your_diet_or_allergies > 0);
    await dairy.close();
  });

  it("a dish that isn't on any menu is not rewritten, and FUZZY_SEARCH=false turns it off", async () => {
    const s = await mcpAs({ diet: "veg", allergens: [], city: "Bengaluru" });
    const pizza = await s.call("search_restaurants", { query: "pizza" });
    assert.equal(pizza.data.spelling_matched, undefined);
    config.fuzzySearch = false;
    try {
      const off = await s.call("search_restaurants", { query: "paneer biriyani" });
      assert.equal(off.data.spelling_matched, undefined);
      assert.equal(off.data.exact_matches, 0);
    } finally {
      config.fuzzySearch = true;
    }
    await s.close();
  });
});

const dishRawById = new Map(raw.dishes.map((d) => [d.id, d]));
