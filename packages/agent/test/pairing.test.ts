// The add-on button's message goes through the same rules as anything else the user types.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn, type AgentEvent } from "../src/agent";
import { isExplicitYes } from "../src/gate";
import { scriptedModel } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

describe("goes well with this", () => {
  it("tapping it is never a yes", () => {
    assert.equal(isExplicitYes("Add 1 x Veg Hakka Noodles (Large) from Dragon Hub 67 to this order"), false);
  });
  it("the preview event carries the limit said in the chat, so the add-on respects it", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const run = async (userText: string) => {
      const events: AgentEvent[] = [];
      await runTurn({
        history: [], userText, token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
        model: scriptedModel([() => ({ calls: [{ name: "add_to_cart", args: { dish_id: "D001", mode: "set" } }] }), () => ({ calls: [{ name: "preview_order", args: {} }] }), () => ({ text: "Shall I place it?" })]),
      });
      return (events.find((e) => e.type === "preview") as { limit?: number }).limit;
    };
    assert.equal(await run("paneer tikka under 300"), 300);
    assert.equal(await run("paneer tikka"), undefined);
  });
});
