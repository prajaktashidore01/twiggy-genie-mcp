// "Goes well with this": a real dish, from the same place, that the user may have and can afford.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Db } from "../src/db/client.js";
import { openDb } from "../src/db/client.js";
import { checkDish } from "../src/domain/guardrails.js";
import type { Dish } from "../src/domain/types.js";
import { loadDataset, seedDatabase } from "../src/seed/seed.js";
import { addToCart, clearCart, viewCart } from "../src/services/cart.js";
import { complements, pairingForCart } from "../src/services/pairing.js";
import { createEvalUser } from "../src/services/users.js";
import { startHarness } from "./helpers.js";

let db: Db;
before(async () => {
  db = await openDb({ memory: true });
  await seedDatabase(db, await loadDataset(fileURLToPath(new URL("../../../data/twiggy_genie_v1", import.meta.url))));
});
after(async () => {
  await db.close();
});

describe("goes well with this", () => {
  it("knows what goes together on these menus, and leaves complete meals alone", () => {
    const first = (...names: string[]) => complements(names)[0]?.match;
    assert.match("Veg Hakka Noodles (Large)", first("Chilli Paneer"));
    assert.match("Jeera Rice", first("Paneer Butter Masala (Combo)"));
    assert.match("Medu Vada", first("Masala Dosa"));
    assert.match("Pani Puri", first("Pav Bhaji"));
    assert.deepEqual(complements(["Veg Dum Biryani"]), []);
    assert.deepEqual(complements(["Chilli Paneer", "Veg Hakka Noodles"]), [], "already a pair");
  });

  it("on every open restaurant: same place, allowed, affordable, not a repeat, and the cart is untouched", async () => {
    let found = 0;
    let tried = 0;
    for (const profile of [
      { diet: "veg" as const, allergens: ["dairy"], budget: 500 },
      { diet: "jain" as const, allergens: [], budget: 450 },
      { diet: "nonveg" as const, allergens: ["gluten", "egg"], budget: 800 },
      { diet: "veg" as const, allergens: [], budget: 500 },
    ]) {
      const { user } = await createEvalUser(db, { ...profile, city: "Mumbai" });
      for (const { id } of await db.query<{ id: string }>("SELECT id FROM restaurants WHERE is_open ORDER BY id")) {
        const menu = await db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY id", [id]);
        const main = menu.find((d) => checkDish(d, user).allowed && d.price < 300);
        if (!main) continue;
        tried++;
        await clearCart(db, user);
        await addToCart(db, user, { dishId: main.id, quantity: 1 });
        const { pairing } = await pairingForCart(db, user);
        assert.equal((await viewCart(db, user)).items.length, 1);
        if (!pairing) continue;
        found++;
        const dish = menu.find((d) => d.id === pairing.dish_id)!;
        assert.ok(dish, "same restaurant");
        assert.equal(checkDish(dish, user).allowed, true, dish.name);
        assert.ok(pairing.new_total <= user.budget && pairing.new_total === main.price + dish.price && dish.price <= main.price * 1.5 + 1);
        assert.notEqual(dish.name.split(" (")[0], main.name.split(" (")[0]);
        assert.equal((await pairingForCart(db, user, main.price + 1)).pairing, null, "a limit said in the chat");
      }
    }
    assert.ok(found / tried > 0.2, `found an add-on for only ${found} of ${tried} carts`);
  });

  it("over HTTP: needs a token, and an empty cart has none", async () => {
    const h = await startHarness();
    try {
      assert.equal((await h.call("GET", "/api/cart/pairing")).status, 401);
      const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      assert.deepEqual((await h.call("GET", "/api/cart/pairing", token)).body, { cart_total: 0, pairing: null });
      assert.equal((await h.call("GET", "/api/cart/pairing?max_total=abc", token)).status, 400);
    } finally {
      await h.close();
    }
  });
});
