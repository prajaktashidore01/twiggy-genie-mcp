// Found live on 25 Dec: the model failed after the ticket was ready, or while a check was asking
// it to correct itself, and the whole turn ended in an error.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { confirmsWrongCart, runTurn, type AgentEvent } from "../src/agent";
import { scriptedModel, toolOutputs, type ScriptedCall } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });
const busy = () => {
  throw new Error("LLM request failed (503) for main: high demand");
};
const veg = (budget = 500) => h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget });

describe("the model fails in the middle of a turn", () => {
  it("after the ticket: the turn still ends with the ticket, and the user's yes orders it", async () => {
    const token = await veg(200);
    const mcpUrl = `${h.url}/mcp`;
    const t1 = await runTurn({
      history: [], userText: "paneer tikka", token, mcpUrl,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), () => ({ calls: [call("preview_order")] }), busy]),
    });
    assert.match(t1.reply, /1 × Paneer Tikka.*₹260/);
    assert.match(t1.reply, /over your ₹200 budget/, "the warning a yes needs is still given");
    assert.match(t1.reply, /Shall I place it\?$/);
    const t2 = await runTurn({
      history: t1.history, userText: "yes", token, mcpUrl,
      model: scriptedModel([
        (m) => ({ calls: [call("place_order", { confirmation_id: toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id).confirmation_id, acknowledged: ["OVER_BUDGET"] })] }),
        () => ({ text: "Placed." }),
      ]),
    });
    assert.ok(t2.toolCalls.some((c) => c.name === "place_order" && c.ok));
  });

  it("before the ticket: code makes it from the cart, says to check it, and never orders", async () => {
    // Seen live: the dish was in the cart, then "the AI model has used up its free quota".
    const token = await veg();
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [], userText: "paneer tikka", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), busy]),
    });
    assert.ok(events.some((e) => e.type === "preview"), "the ticket is on screen");
    assert.match(turn.reply, /₹260.*please check that this is everything you wanted.*Shall I place it\?$/s);
    assert.equal((await h.call("GET", "/api/orders", token)).body.orders.length, 0);
  });

  it("a ticket the cart has moved on from is replaced by a new one", async () => {
    const token = await veg(1000);
    const turn = await runTurn({
      history: [], userText: "paneer tikka", token, mcpUrl: `${h.url}/mcp`,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), () => ({ calls: [call("preview_order")] }), () => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), busy]),
    });
    assert.match(turn.reply, /2 × Paneer Tikka.*₹520/);
  });

  it("with nothing in the cart yet, it's an error", async () => {
    const token = await veg();
    await assert.rejects(runTurn({ history: [], userText: "paneer tikka", token, mcpUrl: `${h.url}/mcp`, model: scriptedModel([() => ({ calls: [call("search_restaurants")] }), busy]) }), /high demand/);
  });

  it("while correcting itself: the first answer stays, with a warning", async () => {
    const token = await veg();
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [], userText: "order something different", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
      model: scriptedModel([() => ({ text: "Try Paneer Pakora, ₹251 at Spice Street." }), busy]),
    });
    assert.ok(events.some((e) => e.type === "check"));
    assert.match(turn.reply, /₹251.*\n\n\(The AI service got busy .* may not be right\. Nothing has been ordered/s);
    assert.equal(turn.history.at(-1)?.role, "assistant");
  });
});

describe("small things seen in the same test", () => {
  it("'replace it' is not 'place it'", () => {
    assert.equal(confirmsWrongCart("Your cart has Masala Dosa. Do you want to replace it with a light lunch under ₹250?", 272), false);
    assert.equal(confirmsWrongCart("Rava Upma is ₹245. Shall I place it?", 272), true);
  });

  it("the trace says why a dish wasn't added in words for the user, not the model", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const places = (await h.call("GET", "/api/restaurants", token)).body.results;
    await h.call("POST", "/api/cart/items", token, { dish_id: places[0].matching_dishes[0].dish_id });
    const events: AgentEvent[] = [];
    await runTurn({
      history: [], userText: "biryani", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: places[1].matching_dishes[0].dish_id })] }), () => ({ text: "Your cart has another dish. Keep it, or switch?" })]),
    });
    const row = events.find((e) => e.type === "tool_result");
    assert.ok(row && row.type === "tool_result");
    assert.match(row.summary, /^your cart has 1 x .+ from .+, and a cart holds one restaurant$/);
  });
});
