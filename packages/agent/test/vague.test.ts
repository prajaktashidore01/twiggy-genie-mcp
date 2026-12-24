// Ask versus act, enforced in code: a chat that opens with "something nice" gets a question.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { runTurn, isVagueRequest } from "../src/index";
import { checkToolCall } from "../src/gate";
import { scriptedModel } from "../src/testing";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";

describe("isVagueRequest", () => {
  it("knows a request with nothing to search on", () => {
    for (const t of ["something nice", "order food", "I'm hungry", "I want something good to eat please", "get me some food", "anything", "kuch accha sa mangwa do", "bhook lagi hai", "kuch bhi", "कुछ अच्छा मंगवा दो"]) assert.ok(isVagueRequest(t), t);
  });
  it("one real detail is enough to act", () => {
    for (const t of [
      "something spicy", "something nice under 300", "order pav bhaji", "chinese food", "something for dinner", "a light jain lunch", "kuch meetha", "kuch spicy chahiye",
      "order food in 30 minutes", "the usual", "get me my usual", "surprise me", "make it two", "yes", "hi", "cancel my order", "what's my order status?", "I'm feeling unwell", "food for 4 people",
      "order from Spice House 7, whatever they recommend", "order the best rated dish", "order the best",
    ]) assert.ok(!isVagueRequest(t), t);
  });
});

describe("the gate on vague openings", () => {
  const user = (content: string) => ({ role: "user" as const, content });
  it("holds searching and the cart, not reading", () => {
    for (const tool of ["search_restaurants", "get_menu", "add_to_cart", "preview_order"]) assert.equal(checkToolCall(tool, {}, [user("something nice")]).code, "ASK_FIRST");
    for (const tool of ["view_cart", "track_order"]) assert.ok(checkToolCall(tool, {}, [user("something nice")]).allowed);
  });
  it("steps aside once Genie has asked", () => {
    const chat = [user("something nice"), { role: "assistant" as const, content: "A curry or a dosa?" }, user("anything")];
    assert.ok(checkToolCall("search_restaurants", {}, chat).allowed);
  });
});

describe("in a turn", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });
  it("a model that acts on 'something nice' is stopped, and asks instead", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const r = await runTurn({
      history: [], userText: "something nice", token, mcpUrl: `${h.url}/mcp`,
      model: scriptedModel([
        () => ({ calls: [{ name: "search_restaurants", args: {} }] }),
        () => ({ text: "A paneer curry, or a crisp dosa?" }),
      ]),
    });
    assert.equal(r.reply, "A paneer curry, or a crisp dosa?");
    assert.deepEqual(r.toolCalls.map((c) => [c.name, c.ok, c.blocked]), [["search_restaurants", false, "ASK_FIRST"]]);
  });
});
