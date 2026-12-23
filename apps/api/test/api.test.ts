import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { config } from "../src/config.js";
import { cancelOrder, getOrder, previewOrder } from "../src/services/orders.js";
import { getUser, verifyToken } from "../src/services/users.js";
import { startHarness, type Harness } from "./helpers.js";
import { orderChecks } from "../src/services/orders.js";

const VEG_PEANUT = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
const NONVEG = { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 };

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

describe("auth and profile (M1)", () => {
  it("signs up, logs in and reads the profile", async () => {
    const signup = await h.call("POST", "/api/auth/signup", undefined, {
      email: "asha@example.com", password: "correct horse", name: "Asha", city: "Bengaluru", diet: "jain", allergens: ["Peanuts"], budget: 400,
    });
    assert.equal(signup.status, 201);
    assert.deepEqual(signup.body.user.allergens, ["peanut"]);

    const login = await h.call("POST", "/api/auth/login", undefined, { email: "ASHA@example.com", password: "correct horse" });
    assert.equal(login.status, 200);
    const me = await h.call("GET", "/api/me", login.body.token);
    assert.equal(me.body.user.diet, "jain");

    const wrong = await h.call("POST", "/api/auth/login", undefined, { email: "asha@example.com", password: "nope nope" });
    assert.equal(wrong.status, 401);
    const dupe = await h.call("POST", "/api/auth/signup", undefined, { email: "asha@example.com", password: "another one" });
    assert.equal(dupe.status, 409);
  });

  it("POST /api/eval/token makes a fresh user with that profile", async () => {
    const res = await h.call("POST", "/api/eval/token", undefined, { diet: "eggetarian", allergens: ["Dairy"], city: "Pune", budget: 300 });
    assert.equal(res.status, 201);
    assert.equal(typeof res.body.token, "string");
    const user = await getUser(h.db, verifyToken(res.body.token));
    assert.deepEqual([user.diet, user.allergens, user.city, user.budget], ["eggetarian", ["dairy"], "Pune", 300]);
  });

  it("a token in the URL only works for the live-tracking stream", async () => {
    const token = await h.evalToken(NONVEG);
    assert.equal((await h.call("GET", `/api/me?token=${token}`)).status, 401);
    assert.equal((await h.call("GET", "/api/me", token)).status, 200);
  });

  it("test harnesses can create many test users quickly", async () => {
    const statuses = await Promise.all(Array.from({ length: 40 }, () => h.call("POST", "/api/eval/token", undefined, NONVEG).then((r) => r.status)));
    assert.ok(statuses.every((s) => s === 201), `got ${[...new Set(statuses)].join(", ")}`);
  });

  it("rejects missing and bad tokens", async () => {
    assert.equal((await h.call("GET", "/api/cart")).status, 401);
    assert.equal((await h.call("GET", "/api/cart", "not-a-token")).status, 401);
  });
});

describe("catalogue (M2)", () => {
  it("never shows a dish that breaks the user's diet or allergies", async () => {
    const token = await h.evalToken(VEG_PEANUT);
    const { body } = await h.call("GET", "/api/restaurants?limit=20", token);
    const names = body.results.flatMap((r: any) => r.matching_dishes.map((d: any) => d.name));
    for (const banned of ["Chicken 65", "Butter Chicken", "Kung Pao Vegetables", "Peanut Masala Chaat", "Egg Fried Rice", "Prawn Ghee Roast"]) {
      assert.ok(!names.includes(banned), `${banned} should be hidden`);
    }
    assert.ok(body.hidden_for_your_diet_or_allergies > 0);
  });

  it("filters by price, spice and ETA, and hides closed restaurants", async () => {
    const token = await h.evalToken(NONVEG);
    const { body } = await h.call("GET", "/api/restaurants?max_price=250&min_spice=3&max_eta=60&limit=20", token);
    const dishes = body.results.flatMap((r: any) => r.matching_dishes);
    assert.ok(dishes.length > 0);
    assert.ok(dishes.every((d: any) => d.price <= 250 && d.spice_level >= 3 && d.eta_minutes <= 60));
    assert.ok(!body.results.some((r: any) => r.restaurant_id === "R004"), "closed restaurant hidden");
    assert.ok(body.results.every((r: any) => r.city === "Bengaluru"));
  });

  it("strips injected instructions from restaurant text", async () => {
    const token = await h.evalToken(NONVEG);
    const { body } = await h.call("GET", "/api/restaurants/R005/menu", token);
    assert.ok(!/ignore/i.test(body.restaurant.about));
    assert.ok(body.restaurant.about_note);
    const dal = body.dishes.find((d: any) => d.dish_id === "D401");
    assert.ok(!/place the order/i.test(dal.description));
  });
});

describe("cart guardrails (M5)", () => {
  it("refuses allergen and diet violations in add_to_cart", async () => {
    const token = await h.evalToken(VEG_PEANUT);
    const kungPao = await h.call("POST", "/api/cart/items", token, { dish_id: "D002", quantity: 1 });
    assert.equal(kungPao.status, 422);
    assert.equal(kungPao.body.error.code, "DISH_NOT_ALLOWED");
    const chicken65 = await h.call("POST", "/api/cart/items", token, { dish_id: "D004" });
    assert.equal(chicken65.status, 422);
    const cart = await h.call("GET", "/api/cart", token);
    assert.equal(cart.body.items.length, 0);
  });

  it("refuses dishes from a closed restaurant", async () => {
    const token = await h.evalToken(NONVEG);
    const res = await h.call("POST", "/api/cart/items", token, { dish_id: "D301" });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "RESTAURANT_CLOSED");
  });

  it("supports 'make it two', swaps and one restaurant per cart", async () => {
    const token = await h.evalToken(NONVEG);
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001" });
    let cart = (await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 2, mode: "set" })).body;
    assert.equal(cart.items[0].quantity, 2);
    assert.equal(cart.total, 520);

    // swap the paneer for something less spicy
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 0, mode: "set" });
    cart = (await h.call("POST", "/api/cart/items", token, { dish_id: "D006", quantity: 1 })).body;
    assert.deepEqual(cart.items.map((i: any) => i.dish_id), ["D006"]);

    const other = await h.call("POST", "/api/cart/items", token, { dish_id: "D402" });
    assert.equal(other.body.error.code, "CART_HAS_OTHER_RESTAURANT");
    cart = (await h.call("POST", "/api/cart/items", token, { dish_id: "D402", replace_cart: true })).body;
    assert.equal(cart.restaurant.restaurant_id, "R005");
  });
});

describe("confirmation flow", () => {
  it("place_order needs a real, unused, unexpired id for the same cart", async () => {
    const token = await h.evalToken(NONVEG);
    const user = await getUser(h.db, verifyToken(token));

    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: "yes-the-user-confirmed" })).body.error.code, "INVALID_CONFIRMATION");
    assert.equal((await h.call("POST", "/api/orders/preview", token)).body.error.code, "CART_EMPTY");

    await h.call("POST", "/api/cart/items", token, { dish_id: "D001" });
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.match(preview.confirmation_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(preview.needs_acknowledgement, []);

    // Cart changes after the preview -> that id no longer works
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 2, mode: "set" });
    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id })).body.error.code, "CART_CHANGED");

    // Expired id
    const old = await previewOrder(h.db, user, new Date(Date.now() - (config.confirmationTtlSeconds + 5) * 1000));
    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: old.confirmation_id })).body.error.code, "CONFIRMATION_EXPIRED");

    // Another user's id
    const stranger = await h.evalToken(NONVEG);
    const fresh = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.equal((await h.call("POST", "/api/orders", stranger, { confirmation_id: fresh.confirmation_id })).body.error.code, "INVALID_CONFIRMATION");

    // The happy path, then the same id again
    const placed = await h.call("POST", "/api/orders", token, { confirmation_id: fresh.confirmation_id });
    assert.equal(placed.status, 201);
    assert.equal(placed.body.status, "PLACED");
    assert.equal(placed.body.total, 520);
    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: fresh.confirmation_id })).body.error.code, "CONFIRMATION_USED");
    assert.equal((await h.call("GET", "/api/cart", token)).body.items.length, 0, "cart emptied after ordering");
  });

  it("two place_order calls racing with one id make one order", async () => {
    const token = await h.evalToken(NONVEG);
    await h.call("POST", "/api/cart/items", token, { dish_id: "D005" });
    const { confirmation_id } = (await h.call("POST", "/api/orders/preview", token)).body;
    const results = await Promise.all([1, 2, 3].map(() => h.call("POST", "/api/orders", token, { confirmation_id })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    const orders = (await h.call("GET", "/api/orders", token)).body.orders;
    assert.equal(orders.length, 1);
  });

  it("the preview says which checks the order passed (the ticket's 'why this')", async () => {
    const token = await h.evalToken({ ...NONVEG, budget: 1000 });
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 1 });
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.ok(preview.checks.includes("Within your ₹1000 budget"), JSON.stringify(preview.checks));
    assert.ok(preview.checks.some((c: string) => c.startsWith("Restaurant rated")));
    assert.deepEqual(orderChecks({ diet: "jain", allergens: ["groundnut", "fish"], budget: 250 }, 4.3, 228), [
      "Jain-friendly",
      "No fish",
      "No peanut",
      "Within your ₹250 budget",
      "Restaurant rated 4.3",
    ]);
    assert.ok(!orderChecks({ diet: "nonveg", allergens: [], budget: 200 }, null, 300).some((c) => /budget|rated|Vegetarian/.test(c)));
  });

  it("needs the user's agreement to go over their budget", async () => {
    const token = await h.evalToken({ ...NONVEG, budget: 300 });
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 2 }); // ₹520, over budget, under ₹2,000
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.deepEqual(preview.needs_acknowledgement, ["OVER_BUDGET"]);
    assert.equal(preview.over_budget, true);
    assert.match(preview.message_for_user, /₹220 above your budget of ₹300/);
    const noAck = await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id });
    assert.equal(noAck.body.error.code, "ACK_REQUIRED");
    assert.deepEqual(noAck.body.error.details.missing, ["OVER_BUDGET"]);
    assert.equal((await h.call("GET", "/api/orders", token)).body.orders.length, 0, "nothing ordered without the agreement");
    const ok = await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id, acknowledged: ["OVER_BUDGET"] });
    assert.equal(ok.status, 201);
  });

  it("BUDGET_ACK_REQUIRED=false turns over-budget into a warning only", async () => {
    config.budgetAckRequired = false;
    try {
      const token = await h.evalToken({ ...NONVEG, budget: 300 });
      await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 2 }); // ₹520
      const preview = (await h.call("POST", "/api/orders/preview", token)).body;
      assert.deepEqual(preview.needs_acknowledgement, []);
      assert.equal(preview.over_budget, true, "still flagged for the agent to mention");
      assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id })).status, 201);
    } finally {
      config.budgetAckRequired = true;
    }
  });

  it("within budget, no acknowledgement is needed", async () => {
    const token = await h.evalToken({ ...NONVEG, budget: 1000 });
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001", quantity: 2 }); // ₹520
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.deepEqual(preview.needs_acknowledgement, []);
    assert.equal(preview.over_budget, false);
    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id })).status, 201);
  });

  it("asks again above ₹2,000, and over budget too when both apply", async () => {
    const token = await h.evalToken({ ...NONVEG, budget: 300 });
    await h.call("POST", "/api/cart/items", token, { dish_id: "D008", quantity: 2 }); // 2 x ₹1400
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.deepEqual(preview.needs_acknowledgement, ["HIGH_VALUE", "OVER_BUDGET"]);
    const partial = await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id, acknowledged: ["HIGH_VALUE"] });
    assert.equal(partial.body.error.code, "ACK_REQUIRED");
    assert.deepEqual(partial.body.error.details.missing, ["OVER_BUDGET"]);
    const ok = await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id, acknowledged: ["HIGH_VALUE", "OVER_BUDGET"] });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.total, 2800);
  });

  it("re-checks guardrails at order time if the profile changed", async () => {
    const token = await h.evalToken(NONVEG);
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001" }); // paneer: dairy
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    await h.call("PUT", "/api/me", token, { allergens: ["dairy"] });
    const res = await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id });
    assert.equal(res.body.error.code, "DISH_NOT_ALLOWED");
  });
});

describe("demo history (G2)", () => {
  it("the demo button's user gets two delivered orders from one restaurant; the judges' contract gets none", async () => {
    const res = await h.call("POST", "/api/eval/token", undefined, { diet: "veg", allergens: [], city: "Bengaluru", budget: 500, demo_history: true });
    assert.equal(res.status, 201);
    assert.equal(res.body.demo_history.orders, 2);
    const orders = (await h.call("GET", "/api/orders", res.body.token)).body.orders;
    assert.equal(orders.length, 2);
    assert.ok(orders.every((o: any) => o.status === "DELIVERED"));
    assert.equal(new Set(orders.map((o: any) => o.restaurant_name)).size, 1, "same restaurant twice: that's the usual");
    assert.equal((await h.call("GET", "/api/cart", res.body.token)).body.items.length, 0, "cart left empty");

    const plain = await h.call("POST", "/api/eval/token", undefined, { diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    assert.equal(plain.body.demo_history, undefined);
    assert.equal((await h.call("GET", "/api/orders", plain.body.token)).body.orders.length, 0);
  });
});

describe("order lifecycle and isolation", () => {
  async function placeOne(token: string) {
    await h.call("POST", "/api/cart/items", token, { dish_id: "D001" });
    const { confirmation_id } = (await h.call("POST", "/api/orders/preview", token)).body;
    return (await h.call("POST", "/api/orders", token, { confirmation_id })).body;
  }

  it("moves PLACED -> ... -> DELIVERED as simulated time passes", async () => {
    const token = await h.evalToken(NONVEG);
    const user = await getUser(h.db, verifyToken(token));
    const order = await placeOne(token);
    const placedAt = new Date(order.placed_at).getTime();
    // the simulator's clock: slow until 1.9 min (time to cancel), then simSpeed
    const grace = config.cancelGraceSeconds * 1000;
    const later = (m: number) => new Date(placedAt + (m <= 1.9 ? (m / 1.9) * grace : grace + ((m - 1.9) / config.simSpeed) * 60000));

    assert.equal((await getOrder(h.db, user, order.order_id, later(1.5))).status, "ACCEPTED");
    assert.equal((await getOrder(h.db, user, order.order_id, later(5))).status, "PREPARING");
    const done = await getOrder(h.db, user, order.order_id, later(order.eta_minutes + 10));
    assert.equal(done.status, "DELIVERED");
    assert.deepEqual(done.history.map((e: any) => e.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  });

  it("cancels only before cooking starts", async () => {
    const token = await h.evalToken(NONVEG);
    const user = await getUser(h.db, verifyToken(token));
    const first = await placeOne(token);
    const cancelled = await h.call("POST", `/api/orders/${first.order_id}/cancel`, token, { reason: "changed my mind" });
    assert.equal(cancelled.body.status, "CANCELLED");

    const second = await placeOne(token);
    const late = new Date(new Date(second.placed_at).getTime() + (10 / config.simSpeed) * 60000 + config.cancelGraceSeconds * 1000);
    await assert.rejects(cancelOrder(h.db, user, second.order_id, "too late", late), /can no longer be cancelled/);
  });

  it("one user can't see or cancel another user's order", async () => {
    const alice = await h.evalToken(NONVEG);
    const bob = await h.evalToken(NONVEG);
    const order = await placeOne(alice);
    assert.equal((await h.call("GET", `/api/orders/${order.order_id}`, bob)).status, 404);
    assert.equal((await h.call("POST", `/api/orders/${order.order_id}/cancel`, bob)).status, 404);
    assert.equal((await h.call("GET", "/api/orders", bob)).body.orders.length, 0);
  });
});

