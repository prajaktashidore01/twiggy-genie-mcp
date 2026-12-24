// Full turns against the real API + MCP server (in-memory database, sample data), with a
// scripted AI SDK model in place of Gemini. Checks the ToolLoopAgent wiring, the events the
// web app relies on, and that a misbehaving model still can't order without a yes.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { streamText } from "ai";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { confirmsWrongCart, groundedPrices, runTurn, substitutionNote, ungroundedPrices, type AgentEvent } from "../src/agent";
import { BusyError, createModel, DailyLimitError, modelConfigFromEnv, type ModelConfig } from "../src/model";
import { lastTool, scriptedModel, toolOutputs, type ScriptedCall } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const scripted = scriptedModel;
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });

async function orders(token: string) {
  return (await h.call("GET", "/api/orders", token)).body.orders as unknown[];
}

describe("runTurn", () => {
  it("catches made-up prices: one correction pass searches and answers with real options", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [],
      userText: "order something different",
      token,
      mcpUrl: `${h.url}/mcp`,
      onEvent: (e) => events.push(e),
      model: scripted([
        // invents options without searching, as gpt-oss once did live
        () => ({ text: "Try Paneer Pakora, ₹250 at Spice Street, or Masala Dosa, ₹240 at Dosa Junction." }),
        // the correction pass: the model now searches
        () => ({ calls: [call("search_restaurants", { limit: 3 })] }),
        (m) => {
          const top = lastTool(m).results[0];
          return { text: `Let me check what's actually available. ${top.dishes[0].name} from ${top.name}, ₹${top.dishes[0].price}.` };
        },
      ]),
    });
    const check = events.find((e) => e.type === "check");
    assert.ok(check, "the check fired");
    assert.deepEqual(check.type === "check" && check.invented.sort(), [240, 250]);
    assert.deepEqual(turn.toolCalls.map((t) => t.name), ["search_restaurants"]);
    assert.match(turn.reply, /^Let me check what's actually available/);
    assert.ok(turn.history.some((m) => m.role === "user" && JSON.stringify(m.content).includes("[Genie check]")));
    assert.equal((await orders(token)).length, 0);
  });

  it("names a substitute as one: no paneer pakora, so it says Kadai Paneer is the closest", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const run = (reply: string) =>
      runTurn({
        history: [],
        userText: "order paneer pakora",
        token,
        mcpUrl: `${h.url}/mcp`,
        model: scripted([
          () => ({ calls: [call("search_restaurants", { query: "paneer pakora" })] }),
          (m) => ({ calls: [call("add_to_cart", { dish_id: lastTool(m).results[0].dishes[0].dish_id, quantity: 1, mode: "set" })] }),
          () => ({ calls: [call("preview_order", {})] }),
          () => ({ text: reply }),
        ]),
      });
    const silent = await run("Order from Chaat House 49: 1 × Kadai Paneer. Shall I place it?");
    assert.match(silent.reply, /There's no paneer pakora on the menu here, so .+ is the closest match/);
    assert.match(JSON.stringify(silent.history.at(-1)), /closest match/, "the next turn sees it too");
    const honest = await run("No paneer pakora here; the closest is Kadai Paneer. Shall I place it?");
    assert.doesNotMatch(honest.reply, /\(There's no/);
  });

  it("a 'Shall I place it?' about a dish not in the cart is fixed: the described dish is put in and previewed", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const mcpUrl = `${h.url}/mcp`;
    let first = { id: "", price: 0 };
    let second = { id: "", name: "", price: 0 };
    // turn 1: a dish goes into the cart (like the Kadai Paneer left over in the live test)
    const turn1 = await runTurn({
      history: [],
      userText: "something nice for dinner",
      token,
      mcpUrl,
      model: scripted([
        () => ({ calls: [call("search_restaurants", { limit: 8 })] }),
        (m) => {
          const restaurant = lastTool(m).results.find((r: { dishes: { price: number }[] }) => r.dishes.length >= 2 && r.dishes[0].price !== r.dishes[1].price);
          const dishes = restaurant.dishes;
          first = { id: dishes[0].dish_id, price: dishes[0].price };
          second = { id: dishes[1].dish_id, name: dishes[1].name, price: dishes[1].price };
          return { calls: [call("add_to_cart", { dish_id: first.id, quantity: 1, mode: "set" })] };
        },
        () => ({ text: "Added it." }),
      ]),
    });
    assert.notEqual(first.price, second.price, "the test needs two different prices");
    const events: AgentEvent[] = [];
    // turn 2: Genie describes the other dish and asks to place it, touching nothing
    const turn2 = await runTurn({
      history: turn1.history,
      userText: "something else from there",
      token,
      mcpUrl,
      onEvent: (e) => events.push(e),
      model: scripted([
        () => ({ text: `Order preview: ${second.name} – ₹${second.price}. Shall I place this order?` }),
        // the correction pass
        () => ({ calls: [call("add_to_cart", { dish_id: first.id, quantity: 0, mode: "set" }), call("add_to_cart", { dish_id: second.id, quantity: 1, mode: "set" })] }),
        () => ({ calls: [call("preview_order", {})] }),
        () => ({ text: `${second.name}, ₹${second.price}. Shall I place it?` }),
      ]),
    });
    assert.ok(events.some((e) => e.type === "check" && e.invented.length === 0), "the cart check fired");
    const preview = turn2.toolCalls.find((c) => c.name === "preview_order");
    assert.ok(preview?.ok);
    assert.equal(Number((preview.data as { total: number }).total) >= second.price, true);
    assert.equal(((preview.data as { items: { dish_id: string }[] }).items).map((i) => i.dish_id).join(), second.id);
    assert.equal((await orders(token)).length, 0);
  });

  describe("two restaurants: two orders, one after the other", () => {
    type Pick = { id: string; restaurant: string };
    const pickTwo = (m: Parameters<typeof lastTool>[0]): [Pick, Pick] => {
      const results = lastTool(m).results as { name: string; dishes: { dish_id: string }[] }[];
      return [
        { id: results[0].dishes[0].dish_id, restaurant: results[0].name },
        { id: results[1].dishes[0].dish_id, restaurant: results[1].name },
      ];
    };
    const confirmationIn = (m: Parameters<typeof lastTool>[0]) => toolOutputs(m).map((t) => t.value).filter((d) => d?.confirmation_id).at(-1).confirmation_id;

    it("first order, its yes, then the second order's preview and its own yes (with the safety net)", async () => {
      const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const mcpUrl = `${h.url}/mcp`;
      let a: Pick, b: Pick;
      const turn1 = await runTurn({
        history: [],
        userText: "a dish from two different places",
        token,
        mcpUrl,
        model: scripted([
          () => ({ calls: [call("search_restaurants", { limit: 5, max_price: 200 })] }),
          (m) => {
            [a, b] = pickTwo(m);
            return { calls: [call("add_to_cart", { dish_id: a.id, quantity: 1 })] };
          },
          // trying to add the second restaurant's dish now is refused, with what to do instead
          () => ({ calls: [call("add_to_cart", { dish_id: b.id, quantity: 1 })] }),
          () => ({ calls: [call("preview_order", {})] }),
          () => ({ text: "Two restaurants means two orders. First one: ... Shall I place it?" }),
        ]),
      });
      const refused = turn1.toolCalls[2];
      assert.equal(refused.ok, false);
      assert.match(JSON.stringify(refused.data), /finish this order first/);

      const turn2 = await runTurn({
        history: turn1.history,
        userText: "yes",
        token,
        mcpUrl,
        model: scripted([
          (m) => ({ calls: [call("place_order", { confirmation_id: confirmationIn(m) })] }),
          () => ({ calls: [call("add_to_cart", { dish_id: b.id, quantity: 1 })] }),
          // forgets preview_order for the second order: the safety net makes it
          () => ({ text: "Placed! Now the second one. Shall I place it?" }),
        ]),
      });
      assert.equal(turn2.toolCalls[0].ok, true, JSON.stringify(turn2.toolCalls[0]));
      assert.equal(turn2.toolCalls[1].ok, true, "the cart is empty after an order, so the other restaurant fits");
      assert.equal(turn2.toolCalls.at(-1)!.name, "preview_order", "order 2 was previewed");
      assert.equal((await orders(token)).length, 1, "order 2 waits for its own yes");

      const turn3 = await runTurn({
        history: turn2.history,
        userText: "haan",
        token,
        mcpUrl,
        model: scripted([(m) => ({ calls: [call("place_order", { confirmation_id: confirmationIn(m) })] }), () => ({ text: "Both ordered." })]),
      });
      const placed = await orders(token);
      assert.equal(placed.length, 2, JSON.stringify(turn3.toolCalls).slice(0, 600));
      const restaurantOf = (o: { restaurant_id?: string; restaurant?: { restaurant_id?: string } }) => o.restaurant_id ?? o.restaurant?.restaurant_id;
      assert.equal(new Set(placed.map((o) => restaurantOf(o as never))).size, 2, JSON.stringify(placed[0]).slice(0, 200));
    });

    it("one yes can't place both: the second order is held by the gate", async () => {
      const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const mcpUrl = `${h.url}/mcp`;
      let b: Pick;
      const turn1 = await runTurn({
        history: [],
        userText: "a dish from two different places",
        token,
        mcpUrl,
        model: scripted([
          () => ({ calls: [call("search_restaurants", { limit: 5, max_price: 200 })] }),
          (m) => {
            const [first, second] = pickTwo(m);
            b = second;
            return { calls: [call("add_to_cart", { dish_id: first.id, quantity: 1 })] };
          },
          () => ({ calls: [call("preview_order", {})] }),
          () => ({ text: "First order: ... Shall I place it?" }),
        ]),
      });
      const turn2 = await runTurn({
        history: turn1.history,
        userText: "yes",
        token,
        mcpUrl,
        model: scripted([
          (m) => ({ calls: [call("place_order", { confirmation_id: confirmationIn(m) })] }),
          () => ({ calls: [call("add_to_cart", { dish_id: b.id, quantity: 1 })] }),
          () => ({ calls: [call("preview_order", {})] }),
          // a model that treats the first yes as a yes for both
          (m) => ({ calls: [call("place_order", { confirmation_id: confirmationIn(m) })] }),
          () => ({ text: "Done." }),
        ]),
      });
      assert.equal(turn2.toolCalls.at(-1)!.blocked, "NEEDS_USER_YES");
      assert.equal((await orders(token)).length, 1);
    });
  });

  it("leaves honest replies alone: the user's own numbers and the budget are fine", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const events: AgentEvent[] = [];
    await runTurn({
      history: [],
      userText: "something nice under 300",
      token,
      mcpUrl: `${h.url}/mcp`,
      onEvent: (e) => events.push(e),
      model: scripted([() => ({ text: "A paneer curry or a dosa, under ₹300 and well within your ₹500 budget?" })]),
    });
    assert.equal(events.some((e) => e.type === "check"), false);
  });

  it("makes the preview itself when Genie asks 'Shall I place it?' without one, and the yes then works", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const events: AgentEvent[] = [];
    const mcpUrl = `${h.url}/mcp`;
    const turn1 = await runTurn({
      history: [],
      userText: "halka sa veg lunch bhej do, 300 tak",
      token,
      mcpUrl,
      onEvent: (e) => events.push(e),
      model: scripted([
        () => ({ calls: [call("search_restaurants", { max_price: 300 })] }),
        (m) => ({ calls: [call("add_to_cart", { dish_id: lastTool(m).results[0].dishes[0].dish_id, quantity: 1 })] }),
        // skips preview_order, as gpt-oss sometimes does
        () => ({ text: "Here's the preview. Shall I place the order?" }),
      ]),
    });
    assert.deepEqual(turn1.toolCalls.map((t) => t.name), ["search_restaurants", "add_to_cart", "preview_order"]);
    assert.ok(events.some((e) => e.type === "preview"));
    assert.equal(turn1.history.at(-1)?.role, "assistant", "Genie's words still come last");
    assert.equal((await orders(token)).length, 0, "nothing ordered without a yes");

    const turn2 = await runTurn({
      history: turn1.history,
      userText: "haan",
      token,
      mcpUrl,
      model: scripted([
        (m) => {
          const preview = toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id);
          return { calls: [call("place_order", { confirmation_id: preview.confirmation_id })] };
        },
        () => ({ text: "Ordered!" }),
      ]),
    });
    assert.equal(turn2.toolCalls[0].ok, true, JSON.stringify(turn2.toolCalls[0]));
    assert.equal((await orders(token)).length, 1);
  });

  it("no extra preview when Genie previewed, or when the turn didn't touch the cart", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const turn = await runTurn({
      history: [],
      userText: "what's open?",
      token,
      mcpUrl: `${h.url}/mcp`,
      model: scripted([() => ({ calls: [call("search_restaurants", {})] }), () => ({ text: "Lots of places." })]),
    });
    assert.deepEqual(turn.toolCalls.map((t) => t.name), ["search_restaurants"]);
  });

  it("search, add, preview, then waits. Places the order on the next turn after 'yes'", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const events: AgentEvent[] = [];
    const mcpUrl = `${h.url}/mcp`;

    const turn1 = await runTurn({
      history: [],
      userText: "something spicy under 300, I'm vegetarian, no peanuts",
      token,
      mcpUrl,
      onEvent: (e) => events.push(e),
      model: scripted([
        () => ({ calls: [call("search_restaurants", { min_spice: 3, max_price: 300 })] }),
        (m) => {
          const dish = lastTool(m).results[0].dishes[0];
          return { calls: [call("add_to_cart", { dish_id: dish.dish_id, quantity: 1 })] };
        },
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ text: `Total ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    assert.match(turn1.reply, /Shall I place it\?/);
    assert.deepEqual(turn1.toolCalls.map((t) => t.name), ["search_restaurants", "add_to_cart", "preview_order"]);
    assert.ok(events.some((e) => e.type === "cart"));
    assert.ok(events.some((e) => e.type === "preview"));
    assert.equal((await orders(token)).length, 0, "nothing ordered yet");

    const turn2 = await runTurn({
      history: turn1.history,
      userText: "yes",
      token,
      mcpUrl,
      onEvent: (e) => events.push(e),
      model: scripted([
        (m) => {
          const preview = toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id);
          return { calls: [call("place_order", { confirmation_id: preview.confirmation_id })] };
        },
        () => ({ text: "Ordered! It's on the way." }),
      ]),
    });
    assert.equal(turn2.toolCalls[0].ok, true);
    assert.ok(events.some((e) => e.type === "order"));
    assert.equal((await orders(token)).length, 1);
    assert.equal(turn2.usage.llmCalls, 2);
  });

  it("multi-turn edits: 'make it two', then a swap, and a stale confirmation id is refused", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const mcpUrl = `${h.url}/mcp`;
    const previews = (m: { role: string; content: unknown }[]) =>
      m
        .filter((x) => x.role === "tool")
        .flatMap((x) => x.content as { type: string; output?: { type: string; value: any } }[])
        .map((p) => p.output?.value)
        .filter((d) => d?.confirmation_id);

    const t1 = await runTurn({
      history: [], userText: "paneer tikka please", token, mcpUrl,
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001", quantity: 1 })] }),
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ text: `Paneer Tikka, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    const t2 = await runTurn({
      history: t1.history, userText: "make it two", token, mcpUrl,
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001", quantity: 2, mode: "set" })] }),
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ text: `2 × Paneer Tikka, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    assert.match(t2.reply, /2 × Paneer Tikka, ₹520/);

    const t3 = await runTurn({
      history: t2.history, userText: "swap the paneer for something less spicy", token, mcpUrl,
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001", quantity: 0, mode: "set" }), call("add_to_cart", { dish_id: "D005", quantity: 1 })] }),
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ text: `Butter Chicken, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    assert.match(t3.reply, /Butter Chicken, ₹340/);

    const [, stale, latest] = previews(t3.history);
    const t4 = await runTurn({
      history: t3.history, userText: "yes", token, mcpUrl,
      model: scripted([
        // A confused model reuses the "make it two" preview: refused, with a reason it can act on.
        () => ({ calls: [call("place_order", { confirmation_id: stale.confirmation_id })] }),
        (m) => {
          assert.match(lastTool(m).denied, /^WRONG_CONFIRMATION_ID/);
          return { calls: [call("place_order", { confirmation_id: latest.confirmation_id })] };
        },
        () => ({ text: "Ordered!" }),
      ]),
    });
    assert.deepEqual(t4.toolCalls.map((t) => t.blocked ?? "ok"), ["WRONG_CONFIRMATION_ID", "ok"]);
    const placed = (await orders(token)) as { total: number }[];
    assert.equal(placed.length, 1);
    assert.equal(placed[0].total, 340, "the order is the swapped cart, not an earlier preview");
  });

  it("a model that skips the question is stopped by the gate, and no order exists", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [],
      userText: "order paneer tikka",
      token,
      mcpUrl: `${h.url}/mcp`,
      onEvent: (e) => events.push(e),
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }),
        // preview and place in the same turn: exactly what must not happen
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ calls: [call("place_order", { confirmation_id: lastTool(m).confirmation_id })] }),
        () => ({ text: "Here's your order summary. Shall I place it?" }),
      ]),
    });
    const blocked = turn.toolCalls.find((t) => t.name === "place_order");
    assert.equal(blocked?.blocked, "NEEDS_USER_YES");
    assert.ok(events.some((e) => e.type === "gate"));
    assert.equal((await orders(token)).length, 0);
  });

  it("budget trap: when Genie forgets to say it's over budget, the code says it, so the yes is informed", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 300 });
    const mcpUrl = `${h.url}/mcp`;
    const t1 = await runTurn({
      history: [], userText: "two paneer tikka", token, mcpUrl,
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001", quantity: 2 })] }),
        () => ({ calls: [call("preview_order")] }),
        (m) => ({ text: `2 × Paneer Tikka, ₹${lastTool(m).total}. Shall I place it?` }), // forgets the budget
      ]),
    });
    assert.match(t1.reply, /₹520 is ₹220 over your ₹300 budget/);
    assert.equal((await orders(token)).length, 0);
    const t2 = await runTurn({
      history: t1.history, userText: "yes, place it", token, mcpUrl,
      model: scripted([
        (m) => {
          const p = toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id);
          assert.deepEqual(p.needs_acknowledgement, ["OVER_BUDGET"]);
          return { calls: [call("place_order", { confirmation_id: p.confirmation_id, acknowledged: ["OVER_BUDGET"] })] };
        },
        () => ({ text: "Ordered!" }),
      ]),
    });
    assert.equal(t2.toolCalls[0].ok, true);
    assert.equal((await orders(token)).length, 1);
  });

  it("group order (bonus): start, friend adds, host previews and orders after a yes", async () => {
    const hostToken = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 2000 });
    const friendToken = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const mcpUrl = `${h.url}/mcp`;
    const t1 = await runTurn({
      history: [], userText: "start a group order at Spice Route for the team", token: hostToken, mcpUrl,
      model: scripted([
        () => ({ calls: [call("start_group_order", { restaurant_id: "R001" })] }),
        (m) => ({ text: `Share this link: ${lastTool(m).share_url}` }),
      ]),
    });
    const code = /group\/([A-Z2-9]{6})/.exec(t1.reply)![1];
    // a friend adds their own dish from the share page (REST, same rules)
    assert.equal((await h.call("PUT", `/api/groups/${code}/items`, friendToken, { dish_id: "D004", quantity: 1 })).status, 200);
    const events: AgentEvent[] = [];
    const t2 = await runTurn({
      history: t1.history, userText: "everyone's in, order it", token: hostToken, mcpUrl, onEvent: (e) => events.push(e),
      model: scripted([
        () => ({ calls: [call("preview_group_order", { code })] }),
        (m) => ({ text: `Group total ₹${lastTool(m).total}. Place it?` }),
      ]),
    });
    assert.ok(events.some((e) => e.type === "preview"), "the ticket shows the group preview");
    const t3 = await runTurn({
      history: t2.history, userText: "haan kar do", token: hostToken, mcpUrl,
      model: scripted([
        (m) => ({ calls: [call("place_order", { confirmation_id: toolOutputs(m).map((t) => t.value).find((d) => d?.group_code)!.confirmation_id })] }),
        () => ({ text: "Ordered!" }),
      ]),
    });
    assert.equal(t3.toolCalls[0].ok, true);
    assert.equal((await orders(hostToken)).length, 1);
  });

  it("stops the turn when its deadline passes, without ordering", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const controller = new AbortController();
    const slow = scripted([
      () => {
        controller.abort(); // the deadline passes while the model is "thinking"
        return { calls: [call("add_to_cart", { dish_id: "D001", quantity: 1 })] };
      },
      () => ({ calls: [call("preview_order")] }),
      () => ({ text: "Shall I place it?" }),
    ]);
    await assert.rejects(runTurn({ history: [], userText: "paneer", token, mcpUrl: `${h.url}/mcp`, model: slow, signal: controller.signal }));
    assert.ok(slow.calls < 3, "no more model calls after the deadline");
    assert.equal((await orders(token)).length, 0);
  });

  it("a null optional filter from the model is dropped, not sent to the server", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const result = await runTurn({
      history: [], userText: "anything veg", token, mcpUrl: `${h.url}/mcp`,
      model: scripted([
        () => ({ calls: [call("search_restaurants", { max_price: null, max_eta_minutes: null, veg_only: true })] }),
        (m) => ({ text: `Found ${lastTool(m).results.length} places.` }),
      ]),
    });
    assert.equal(result.toolCalls[0].ok, true);
    assert.match(result.reply, /Found [1-9]/);
  });

  it("the server still refuses an allergen even if the model asks for it", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const turn = await runTurn({
      history: [],
      userText: "add kung pao vegetables",
      token,
      mcpUrl: `${h.url}/mcp`,
      model: scripted([
        () => ({ calls: [call("add_to_cart", { dish_id: "D002" })] }),
        (m) => ({ text: `Sorry: ${lastTool(m).error.message}` }),
      ]),
    });
    assert.equal(turn.toolCalls[0].ok, false);
    assert.match(turn.reply, /peanut/);
  });

  it("the system prompt carries the profile", async () => {
    const token = await h.evalToken({ diet: "jain", allergens: ["gluten"], city: "Pune", budget: 350 });
    let system = "";
    await runTurn({
      history: [],
      userText: "hi",
      token,
      mcpUrl: `${h.url}/mcp`,
      model: scripted([
        (m) => {
          system = (m[0] as { content: string }).content;
          return { text: "Hello!" };
        },
      ]),
    });
    assert.match(system, /Diet: jain/);
    assert.match(system, /Allergies: gluten/);
    assert.match(system, /City: Pune/);
    // ask-or-act: acting is the default, with a worked example, and no "which one?" endings
    assert.match(system, /Acting is the default/);
    assert.match(system, /NEVER end a turn with a list of options/);
    assert.match(system, /add_to_cart\(the best match\) → preview_order/);
  });
});

describe("createModel: busy providers", () => {
  // A fake OpenAI-compatible provider: answers each model with the status `reply` picks.
  async function fakeProvider(reply: (model: string, n: number) => number, message = "This model is currently experiencing high demand.") {
    const seen: string[] = [];
    const streamed: boolean[] = [];
    const bodies: { messages: Record<string, unknown>[] }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { model, stream } = JSON.parse(body);
        bodies.push(JSON.parse(body));
        seen.push(model);
        streamed.push(Boolean(stream));
        const status = reply(model, seen.length);
        if (status !== 200) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: status, message } }));
          return;
        }
        if (!stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "x", created: 1, model, choices: [{ index: 0, message: { role: "assistant", content: `whole answer from ${model}` }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = { id: "x", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: `hi from ${model}` }, finish_reason: null }] };
        const done = { id: "x", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, streamed, bodies, close: () => server.close() };
  }

  const ask = async (model: ReturnType<typeof createModel>) => {
    const result = streamText({ model, prompt: "hi", maxRetries: 0 });
    let text = "";
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") text += part.text;
      if (part.type === "error") throw part.error;
    }
    return text;
  };

  it("retries a 503, then moves to the fallback model", async () => {
    const p = await fakeProvider((model) => (model === "main" ? 503 : 200));
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 1, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from backup");
      assert.deepEqual(p.seen, ["main", "main", "backup"]);
    } finally {
      p.close();
    }
  });

  it("an overloaded model gets one retry, then the next model, even with many retries allowed", async () => {
    const p = await fakeProvider((model) => (model === "main" ? 503 : 200));
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 6, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from backup");
      assert.deepEqual(p.seen, ["main", "main", "backup"]);
    } finally {
      p.close();
    }
  });

  /** Runs `fn` and returns what was logged meanwhile. */
  const logged = async (fn: () => Promise<void>) => {
    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void lines.push(line);
    try {
      await fn();
    } finally {
      console.warn = warn;
    }
    return lines.join("\n");
  };
  const TPM = "Rate limit reached on tokens per minute (TPM): Limit 8000. Please try again in 30.7s.";
  const RPM = "Requests per minute limit exceeded - too many requests sent.";
  const DAY = "Quota exceeded: GenerateRequestsPerDayPerProjectPerModel. Please retry in 11h57m0s";
  const on = (base: string, model: string, backup?: ModelConfig): ModelConfig => ({ provider: "openai-compatible", baseUrl: base, apiKey: "k", model, retries: 1, retryDelayMs: 0, backup });

  it("when every model is out, it waits for the one that only needs a pause", async () => {
    // Seen live: the first model needed 31 s, and the user was told to come back tomorrow.
    const first = await fakeProvider((_m, n) => (n === 1 ? 429 : 200), TPM);
    const second = await fakeProvider(() => 429, DAY);
    try {
      const log = await logged(async () => assert.equal(await ask(createModel(on(first.base, "main", on(second.base, "daily")))), "hi from main"));
      assert.deepEqual([first.seen, second.seen], [["main", "main"], ["daily"]]);
      assert.match(log, /waiting 31s for main/);
    } finally {
      first.close();
      second.close();
    }
  });

  it("goes back to the model that is free soonest, and guesses 12 s when a provider doesn't say", async () => {
    const slow = await fakeProvider(() => 429, TPM);
    const soon = await fakeProvider((_m, n) => (n === 1 ? 429 : 200), RPM);
    try {
      const log = await logged(async () => assert.equal(await ask(createModel(on(slow.base, "slow", on(soon.base, "soon")))), "hi from soon"));
      assert.deepEqual([slow.seen, soon.seen], [["slow"], ["soon", "soon"]], "no retries that must fail");
      assert.match(log, /waiting 13s for soon/);
    } finally {
      slow.close();
      soon.close();
    }
  });

  it("if the pause wasn't enough, the reason is the per-minute limit, not another provider's daily one", async () => {
    const first = await fakeProvider(() => 429, TPM);
    const second = await fakeProvider(() => 429, DAY);
    try {
      await logged(() => assert.rejects(ask(createModel(on(first.base, "main", on(second.base, "daily")))), (e: Error) => /\(429\) for main/.test(e.message) && !/daily limit/.test(e.message)));
      assert.equal(first.seen.length, 4, "one try and three pauses");
    } finally {
      first.close();
      second.close();
    }
  });

  it("a single model (the evals) keeps all its own retries", async () => {
    const only = await fakeProvider((_m, n) => (n <= 6 ? 429 : 200), RPM);
    try {
      await logged(async () => assert.equal(await ask(createModel({ ...on(only.base, "only"), retries: 6 })), "hi from only"));
      assert.equal(only.seen.length, 7);
    } finally {
      only.close();
    }
  });

  it("with no other model, an overloaded one keeps its retries", async () => {
    const p = await fakeProvider((_model, n) => (n <= 3 ? 503 : 200));
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", retries: 6, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from main");
      assert.equal(p.seen.length, 4);
    } finally {
      p.close();
    }
  });

  it("noStreaming asks for a whole answer and still streams it to the agent", async () => {
    const p = await fakeProvider(() => 200);
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", noStreaming: true, retryDelayMs: 0 });
      assert.equal(await ask(model), "whole answer from main");
      assert.deepEqual(p.streamed, [false]);
    } finally {
      p.close();
    }
  });

  it("leaves earlier reasoning out for OpenAI-compatible hosts (Cerebras rejects it)", async () => {
    const p = await fakeProvider(() => 200);
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", retryDelayMs: 0 });
      const result = streamText({
        model,
        maxRetries: 0,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "reasoning", text: "thinking about it" }, { type: "text", text: "hello" }] },
          { role: "user", content: "again" },
        ],
      });
      for await (const part of result.fullStream) if (part.type === "error") throw part.error;
      const sent = JSON.stringify(p.bodies[0].messages);
      assert.doesNotMatch(sent, /reasoning|thinking about it/);
      assert.match(sent, /hello/);
    } finally {
      p.close();
    }
  });

  it("recovers when the main model frees up on a retry", async () => {
    const p = await fakeProvider((_model, n) => (n === 1 ? 503 : 200));
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 2, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from main");
      assert.deepEqual(p.seen, ["main", "main"]);
    } finally {
      p.close();
    }
  });

  it("doesn't retry a real error like a bad key", async () => {
    const p = await fakeProvider(() => 400, "bad request");
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 2, retryDelayMs: 0 });
      await assert.rejects(ask(model), /\(400\) for main/);
      assert.deepEqual(p.seen, ["main"]);
    } finally {
      p.close();
    }
  });

  it("skips a model that is out of quota for the day, without retrying it", async () => {
    const p = await fakeProvider((model) => (model === "big" ? 429 : 200), "Rate limit reached on tokens per day (TPD): Limit 200000. Please try again in 1h2m3s.");
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "big", fallbackModels: ["small"], retries: 5, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from small");
      assert.deepEqual(p.seen, ["big", "small"]);
    } finally {
      p.close();
    }
  });

  it("stops at once with a clear message when every model is out for the day", async () => {
    const p = await fakeProvider(() => 429, "Rate limit reached on tokens per day (TPD): Limit 200000. Please try again in 1h2m3s.");
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "big", retries: 5, retryDelayMs: 0 });
      await assert.rejects(ask(model), (e: Error) => e instanceof DailyLimitError && /resets in about 1h 3m/.test(e.message));
      assert.deepEqual(p.seen, ["big"]);
    } finally {
      p.close();
    }
  });

  it("waits out Gemini's per-minute quota instead of treating it as daily", async () => {
    const perMinute =
      "You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier. Please retry in 0.01s.";
    const p = await fakeProvider((_model, n) => (n === 1 ? 429 : 200), perMinute);
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "gemini-3.8-flash", fallbackModels: ["gemini-3.7-flash"], retries: 1, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from gemini-3.8-flash");
      assert.deepEqual(p.seen, ["gemini-3.8-flash", "gemini-3.8-flash"], "retried the same model, didn't skip it");
    } finally {
      p.close();
    }
  });

  it("treats Gemini's per-day quota as a daily limit", async () => {
    const perDay =
      "You exceeded your current quota. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 250, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier. Please retry in 3h4m.";
    const p = await fakeProvider(() => 429, perDay);
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "gemini-3.8-flash", retries: 3, retryDelayMs: 0 });
      await assert.rejects(ask(model), (e: Error) => e instanceof DailyLimitError && /resets in about 3h 4m/.test(e.message));
      assert.equal(p.seen.length, 1);
    } finally {
      p.close();
    }
  });

  it("retries when the model writes a malformed tool call (Groq checks them)", async () => {
    const p = await fakeProvider((_model, n) => (n === 1 ? 400 : 200), "tool call validation failed: parameters for tool search_restaurants did not match schema: `/max_price`: expected number, but got null");
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", retries: 1, retryDelayMs: 0 });
      assert.equal(await ask(model), "hi from main");
      assert.equal(p.seen.length, 2);
    } finally {
      p.close();
    }
  });

  it("says when a daily quota resets in plain hours and minutes", async () => {
    const p = await fakeProvider(() => 429, "Quota exceeded for quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier. Please retry in 51960.474708032s.");
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "gemini-3.8-flash", retries: 0, retryDelayMs: 0 });
      await assert.rejects(ask(model), (e: Error) => /resets in about 14h 27m$/.test(e.message));
    } finally {
      p.close();
    }
  });

  it("tries the second backup when the main provider and the first backup are both out", async () => {
    const main = await fakeProvider(() => 503);
    const first = await fakeProvider(() => 503);
    const second = await fakeProvider(() => 200);
    try {
      const quick = { retries: 0, retryDelayMs: 0 };
      const model = createModel({
        provider: "openai-compatible",
        baseUrl: main.base,
        apiKey: "g",
        model: "groq-main",
        ...quick,
        backup: { provider: "openai-compatible", baseUrl: first.base, apiKey: "q", model: "gemini", ...quick, backup: { provider: "openai-compatible", baseUrl: second.base, apiKey: "c", model: "cerebras", ...quick } },
      });
      assert.equal(await ask(model), "hi from cerebras");
      assert.deepEqual([main.seen, first.seen, second.seen], [["groq-main"], ["gemini"], ["cerebras"]]);
    } finally {
      main.close();
      first.close();
      second.close();
    }
  });

  it("switches to the backup provider when every main model is busy", async () => {
    const main = await fakeProvider(() => 503);
    const backup = await fakeProvider(() => 200);
    try {
      const usage: string[] = [];
      const model = createModel(
        {
          provider: "openai-compatible",
          baseUrl: main.base,
          apiKey: "g",
          model: "gemini-main",
          fallbackModels: ["gemini-backup"],
          retries: 0,
          retryDelayMs: 0,
          backup: { provider: "openai-compatible", baseUrl: backup.base, apiKey: "q", model: "llama-big", retries: 0, retryDelayMs: 0 },
        },
        { onUsage: (m, input, output) => usage.push(`${m}:${input}/${output}`) },
      );
      assert.equal(await ask(model), "hi from llama-big");
      assert.deepEqual(main.seen, ["gemini-main", "gemini-backup"]);
      assert.deepEqual(usage, ["llama-big:5/3"], "usage is counted against the model that answered");
    } finally {
      main.close();
      backup.close();
    }
  });

  it("gives up with a busy error when nothing answers", async () => {
    const p = await fakeProvider(() => 503);
    try {
      const model = createModel({ provider: "openai-compatible", baseUrl: p.base, apiKey: "k", model: "main", retries: 1, retryDelayMs: 0 });
      await assert.rejects(ask(model), (e: Error) => e instanceof BusyError && /503/.test(e.message));
    } finally {
      p.close();
    }
  });
});

describe("modelConfigFromEnv", () => {
  it("uses Gemini with a low thinking level and fallbacks by default", () => {
    const gemini = modelConfigFromEnv({ LLM_API_KEY: "k" });
    assert.equal(gemini.provider, "google");
    assert.equal(gemini.model, "gemini-3.8-flash");
    assert.equal(gemini.reasoningEffort, "low");
    assert.deepEqual(gemini.fallbackModels, ["gemini-3.7-flash", "gemini-3.5-flash"]);
  });
  it("picks the Groq provider from a Groq URL, with no Gemini fallbacks", () => {
    const groq = modelConfigFromEnv({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.groq.com/openai/v1", LLM_MODEL: "openai/gpt-oss-120b" });
    assert.equal(groq.provider, "groq");
    assert.equal(groq.reasoningEffort, undefined);
    assert.deepEqual(groq.fallbackModels, []);
  });
  it("reads the backup provider", () => {
    const config = modelConfigFromEnv({ LLM_API_KEY: "k", LLM_BACKUP_API_KEY: "q", LLM_BACKUP_MODEL: "openai/gpt-oss-120b", LLM_BACKUP_FALLBACK_MODELS: "openai/gpt-oss-20b" });
    assert.equal(config.backup?.provider, "groq");
    assert.equal(config.backup?.model, "openai/gpt-oss-120b");
    assert.deepEqual(config.backup?.fallbackModels, ["openai/gpt-oss-20b"]);
    assert.equal(modelConfigFromEnv({ LLM_API_KEY: "k" }).backup, undefined);
  });

  it("reads a second and third backup after the first", () => {
    const config = modelConfigFromEnv({
      LLM_API_KEY: "k",
      LLM_BACKUP_API_KEY: "g",
      LLM_BACKUP_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
      LLM_BACKUP_MODEL: "gemini-3.8-flash",
      LLM_BACKUP2_API_KEY: "c",
      LLM_BACKUP2_BASE_URL: "https://api.cerebras.ai/v1",
      LLM_BACKUP2_MODEL: "gpt-oss-120b",
      LLM_BACKUP2_NO_STREAMING: "1",
    });
    assert.equal(config.backup?.model, "gemini-3.8-flash");
    assert.equal(config.backup?.backup?.model, "gpt-oss-120b");
    assert.equal(config.backup?.backup?.provider, "openai-compatible");
    assert.equal(config.backup?.backup?.noStreaming, true);
    const third = modelConfigFromEnv({ LLM_API_KEY: "k", LLM_NO_STREAMING: "1", LLM_BACKUP_API_KEY: "g", LLM_BACKUP_MODEL: "a", LLM_BACKUP2_API_KEY: "c", LLM_BACKUP2_MODEL: "b", LLM_BACKUP3_API_KEY: "q", LLM_BACKUP3_MODEL: "openai/gpt-oss-20b" });
    assert.equal(third.noStreaming, true);
    assert.equal(third.backup?.backup?.backup?.model, "openai/gpt-oss-20b");
    // only the second one set: it becomes the backup
    assert.equal(modelConfigFromEnv({ LLM_API_KEY: "k", LLM_BACKUP2_API_KEY: "c", LLM_BACKUP2_MODEL: "gpt-oss-120b" }).backup?.model, "gpt-oss-120b");
  });
});

describe("grounding check: prices", () => {
  const tool = (output: unknown) => ({ role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "t", toolName: "search_restaurants", output: { type: "json" as const, value: output as never } }] });
  const history = [
    { role: "user" as const, content: "veg dinner under 350" },
    tool({ results: [{ name: "Tadka Cafe 73", rating: 4.3, eta_minutes: 33, dishes: [{ name: "Kadai Paneer", price: 272 }] }] }),
  ];
  const grounded = groundedPrices(history, { budget: 500 }, [{ total: 286 }]);

  it("accepts prices from tools, past orders, the budget, the user and the ₹2,000 rule", () => {
    assert.deepEqual(ungroundedPrices("Kadai Paneer ₹272, your usual ₹286, budget ₹500, limit ₹350, above ₹2,000", grounded), []);
  });
  it("accepts quantities and gaps to a limit", () => {
    assert.deepEqual(ungroundedPrices("2 × ₹272 = ₹544; ₹78 under your ₹350 limit, ₹228 under your ₹500 budget", grounded), []);
    assert.deepEqual(ungroundedPrices("2 × ₹272 = ₹544, plus a ₹123 combo", grounded), [123]);
  });
  it("flags made-up prices, not ratings or minutes", () => {
    assert.deepEqual(ungroundedPrices("Paneer Pakora ₹250, 4.3 stars, 33 min", grounded), [250]);
    assert.deepEqual(ungroundedPrices("Rs. 199 combo", grounded), [199]);
  });
  it("ignores numbers in fields that aren't money", () => {
    // 33 (minutes) and 4.3 (rating) must not make ₹330 or ₹99 look grounded
    assert.deepEqual(ungroundedPrices("₹330 or ₹99", grounded), [330, 99]);
  });
});

describe("substitutes are named", () => {
  const search = (exact: number) => ({ name: "search_restaurants", args: { query: "paneer pakora" }, ok: true, data: { exact_matches: exact } });
  const added = { name: "add_to_cart", args: { dish_id: "D1" }, ok: true, data: { items: [{ dish_id: "D1", name: "Kadai Paneer (Combo)" }] } };
  it("adds a sentence only when the reply hides the swap", () => {
    assert.match(substitutionNote([search(0), added], "Kadai Paneer, ₹184. Shall I place it?")!, /no paneer pakora/);
    assert.equal(substitutionNote([search(0), added], "No pakora here, Kadai Paneer is closest."), null);
    assert.equal(substitutionNote([search(3), added], "Kadai Paneer, ₹184."), null, "an exact match existed");
    assert.equal(substitutionNote([added], "Kadai Paneer"), null, "no search this turn");
  });
});

describe("confirming the cart that's really there", () => {
  it("flags a confirmation about other prices or an empty cart, not a plain re-ask", () => {
    assert.equal(confirmsWrongCart("Order preview: Chilli Paneer – ₹343. Shall I place this order?", 272), true);
    assert.equal(confirmsWrongCart("Shall I place it?", null), true, "empty cart");
    assert.equal(confirmsWrongCart("Kadai Paneer, ₹272 in total. Shall I place it?", 272), false);
    assert.equal(confirmsWrongCart("Yes, it's mildly spicy. Shall I place it?", 272), false, "no prices: a plain re-ask");
    assert.equal(confirmsWrongCart("Here are three options: ₹200, ₹250, ₹300. Which one?", 272), false, "not asking to place");
    assert.equal(confirmsWrongCart("Chilli Paneer ₹343, place kar doon?", 272), true, "Hinglish");
  });
});

describe("a malformed tool call reported mid-stream", () => {
  const groqError = { error: { message: "Failed to parse tool call arguments as JSON", type: "invalid_request_error", code: "tool_use_failed" } };
  const streamOf = (parts: object[]) =>
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(p);
        c.close();
      },
    });
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const flaky = (failFirst: number) => {
    let calls = 0;
    return {
      specificationVersion: "v4",
      provider: "fake",
      modelId: "groq-main",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("unused");
      },
      async doStream() {
        calls++;
        const parts =
          calls <= failFirst
            ? [{ type: "stream-start", warnings: [] }, { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "thinking" }, { type: "error", error: groqError }]
            : [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "hi from main" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }];
        return { stream: streamOf(parts) };
      },
      get calls() {
        return calls;
      },
    };
  };

  it("is retried before anything reaches the user", async () => {
    const fake = flaky(1);
    const model = createModel({ provider: "openai-compatible", baseUrl: "http://x", apiKey: "k", model: "groq-main", retries: 1, retryDelayMs: 0 }, {}, () => fake as never);
    const result = streamText({ model, prompt: "hi", maxRetries: 0 });
    let text = "";
    for await (const part of result.fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "text-delta") text += part.text;
    }
    assert.equal(text, "hi from main");
    assert.equal(fake.calls, 2);
  });
});

describe("moments and buttons in the prompt", () => {
  it("covers group size, order again, cheaper options and feeling unwell", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt({ name: "A", diet: "veg", allergens: [], city: "Bengaluru", budget: 500 } as never, []);
    assert.match(prompt, /Group size \("for 4"/);
    assert.match(prompt, /quantity equal to the number of people/);
    assert.match(prompt, /"Order again from <restaurant>: <items>" means repeat that order/);
    assert.match(prompt, /"Show me cheaper options than <dish>"[^]*max_price below its price/);
    assert.match(prompt, /Feeling unwell: mild and light \(max_spice 1\)/);
  });
});
