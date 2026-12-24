// Bugs found in the last full code review (25 Dec).
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { orderEvents, type OrderEvent } from "../src/services/events.js";
import { cancelOrder, getOrder } from "../src/services/orders.js";
import { getUser, verifyToken } from "../src/services/users.js";
import { startHarness, type Harness } from "./helpers.js";

const PROFILE = { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 };
let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

async function fillCart(token: string) {
  const [restaurant] = (await h.call("GET", "/api/restaurants", token)).body.results;
  return h.call("POST", "/api/cart/items", token, { dish_id: restaurant.matching_dishes[0].dish_id });
}

describe("a restaurant in another city", () => {
  it("the cart and the ticket say so after the user moves, and nothing is said for the same city", async () => {
    const token = await h.evalToken(PROFILE);
    await fillCart(token);
    assert.equal((await h.call("POST", "/api/orders/preview", token)).body.delivery_note, undefined);
    await h.call("PUT", "/api/me", token, { city: "Bangalore" }); // the same city by its other name
    assert.equal((await h.call("POST", "/api/orders/preview", token)).body.delivery_note, undefined);

    await h.call("PUT", "/api/me", token, { city: "Pune" });
    assert.ok((await h.call("GET", "/api/cart", token)).body.warnings.some((w: string) => /another city/.test(w)));
    const { body } = await h.call("POST", "/api/orders/preview", token);
    assert.match(body.delivery_note, /is in Bengaluru, another city from yours \(Pune\)/);
    assert.match(body.message_for_user, /another city/);
  });
});

describe("cancelling too late", () => {
  it("is refused, and each status is announced and saved once", async () => {
    const token = await h.evalToken(PROFILE);
    await fillCart(token);
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    const order = (await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id })).body;
    const user = await getUser(h.db, verifyToken(token));
    const seen: string[] = [];
    const listen = (e: OrderEvent) => {
      if (e.orderId === order.order_id) seen.push(e.status);
    };
    orderEvents.on("order", listen);
    const later = new Date(Date.now() + 24 * 3600_000);
    await assert.rejects(cancelOrder(h.db, user, order.order_id, undefined, later), /can no longer be cancelled/);
    const after = await getOrder(h.db, user, order.order_id, later);
    orderEvents.off("order", listen);
    assert.equal(after.status, "DELIVERED");
    assert.equal(new Set(seen).size, seen.length, seen.join(", "));
    assert.equal(after.history.length, new Set(after.history.map((x) => x.status)).size);
  });
});

describe("POST /api/eval/token", () => {
  it("accepts harmless differences in the profile", async () => {
    for (const [body, diet, budget] of [
      [{ diet: "Veg", city: "Pune", budget: "450" }, "veg", 450],
      [{ diet: "non-veg", city: "Pune", allergens: null, budget: null }, "nonveg", 500],
      [{ diet: "nonveg", city: "Pune", allergens: ["Peanuts"] }, "nonveg", 500],
    ] as const) {
      const res = await h.call("POST", "/api/eval/token", undefined, body);
      assert.equal(res.status, 201, JSON.stringify(body));
      const user = await getUser(h.db, verifyToken(res.body.token));
      assert.deepEqual([user.diet, user.budget], [diet, budget]);
    }
    assert.equal((await h.call("POST", "/api/eval/token", undefined, { diet: "vegan", city: "Pune" })).status, 400);
    assert.equal((await h.call("POST", "/api/eval/token", undefined, { diet: "veg", city: "Pune", budget: -5 })).status, 400);
  });
});
