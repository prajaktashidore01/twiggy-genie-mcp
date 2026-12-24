// Bugs found in the last full code review (25 Dec), each with the message that showed it.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn, ticketNotes, type AgentEvent } from "../src/agent";
import { asksToCancel, isExplicitYes, statedLimit } from "../src/gate";
import { scriptedModel } from "../src/testing";

const limit = (text: string) => statedLimit([{ role: "user", content: text }]);

describe("asking to see something first is not a yes", () => {
  it("questions about the total, and 'let me look', don't order", () => {
    for (const t of ["can you confirm the total", "can i confirm the amount", "confirm the price please", "ok let me look", "yes i want to look", "ok i can look", "haan bill bhejo", "ok total"])
      assert.equal(isExplicitYes(t), false, t);
  });
  it("real yeses still count", () => {
    for (const t of ["yes looks good", "looks perfect", "yes, it all looks really good", "can you place the order please", "ok can you do it please", "Yes, I confirm the amount.", "yes, confirm the amount", "ok the total is fine", "confirm the order", "haan bhej do"])
      assert.equal(isExplicitYes(t), true, t);
  });
});

describe("talking about cancelling doesn't cancel an order", () => {
  it("questions and cart changes are not cancel requests", () => {
    for (const t of ["how do i cancel", "what is your cancel policy", "can i cancel later?", "cancel the paneer and add dosa"]) assert.equal(asksToCancel(t), false, t);
  });
  it("real requests still are", () => {
    for (const t of ["cancel", "cancel karo", "please cancel my order", "can you cancel it", "cancel my order and add a dosa instead"]) assert.equal(asksToCancel(t), true, t);
  });
});

describe("price limits in more of the ways people write them", () => {
  it("reads them", () => {
    const cases: [string, number | null][] = [
      ["biryani 300 max", 300], ["dosa 300 rs max", 300], ["paneer, 300 or less", 300], ["biryani ₹300 budget", 300], ["500 ka budget hai", 500],
      ["my budget: 300", 300], ["dosa, not over 300", 300], ["between 200 and 300", 300], ["party food under 1.5k", 1500], ["under 2k", 2000],
      ["dosa under 500 calories", null], ["rice under 250 grams", null], ["between 20 and 30 minutes", null], ["biryani under 40 minutes, max 300", 300],
    ];
    for (const [text, expected] of cases) assert.equal(limit(text), expected, text);
  });
});

describe("the ticket's delivery note", () => {
  it("is added to the reply when Genie leaves it out", () => {
    const ticket = { total: 280, budget: 500, items: [], delivery_note: "Cafe is in Bengaluru, another city from yours (Pune), so delivery would take about 36 hours." };
    const result = { history: [], toolCalls: [{ name: "preview_order", args: {}, ok: true, data: ticket }] };
    assert.match(ticketNotes(result, "That's ₹280. Shall I place it?", "yes")[0], /another city/);
    assert.deepEqual(ticketNotes(result, "It's in another city, ₹280. Still place it?", "yes"), []);
  });
});

describe("the 'order' event", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  it("tracking an order that was just placed isn't reported as a new order", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const [restaurant] = (await h.call("GET", "/api/restaurants", token)).body.results;
    await h.call("POST", "/api/cart/items", token, { dish_id: restaurant.matching_dishes[0].dish_id });
    const preview = (await h.call("POST", "/api/orders/preview", token)).body;
    assert.equal((await h.call("POST", "/api/orders", token, { confirmation_id: preview.confirmation_id })).body.status, "PLACED");
    const events: AgentEvent[] = [];
    await runTurn({
      history: [], userText: "where is my order", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
      model: scriptedModel([() => ({ calls: [{ name: "track_order", args: {} }] }), () => ({ text: "It's on its way." })]),
    });
    const order = events.find((e) => e.type === "order");
    assert.ok(order && order.type === "order");
    assert.equal(order.placed, false);
  });
});
