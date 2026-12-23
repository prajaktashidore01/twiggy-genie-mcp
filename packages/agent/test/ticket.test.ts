// The final ticket check: the ticket must be what the user just asked for.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn, ticketNotes, type AgentEvent } from "../src/agent";
import { dishWordsIn, exactQuantityIn, peopleIn, ticketProblem, wronglyDenied } from "../src/ticket";
import { scriptedModel, type ScriptedCall } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });
const seenDishes = ["Chilli Paneer (Regular)", "Rasmalai (Large)", "Masala Dosa", "Dabeli (Large)", "Veg Hakka Noodles"];
const check = (userText: string, items: [number, string][], replyText = "Shall I place it?") =>
  ticketProblem({ userText, items: items.map(([quantity, name]) => ({ quantity, name })), seenDishes, replyText });

describe("reading the request", () => {
  it("people and exact quantities, not minutes, prices or ranges", () => {
    for (const [t, n] of [["Movie night for 4 people", 4], ["dinner for two", 2], ["snacks for 6 friends", 6], ["do logon ke liye", 2], ["for 30 minutes", null], ["ready for 20 min", null], ["for ₹300", null], ["something for me", null], ["order for 1", null]] as const) assert.equal(peopleIn(t), n, t);
    for (const [t, n] of [["make it two", 2], ["make that 3", 3], ["2 kar do", 2], ["do plate kar do", 2], ["order kar do", null], ["make it spicy", null], ["make it 20 minutes", null]] as const) assert.equal(exactQuantityIn(t), n, t);
  });
  it("dish words, with typos and corrected spellings", () => {
    assert.deepEqual(dishWordsIn("rasmlai", seenDishes), ["rasmalai"]);
    assert.deepEqual(dishWordsIn("panner please", seenDishes, [{ you_typed: "panner", searched_for: "paneer" }]), ["paneer"]);
    assert.deepEqual(dishWordsIn("a large veg combo", seenDishes), []);
  });
});

describe("ticketProblem", () => {
  it("catches the wrong dish, a dish asked to be removed, and too little food", () => {
    assert.match(check("rasmlai", [[1, "Chilli Paneer (Regular)"]])!.tell, /for 1 × Chilli Paneer \(Regular\), not the rasmalai/);
    assert.match(check("remove the dosa", [[1, "Masala Dosa"], [1, "Rasmalai (Large)"]])!.tell, /still has the dosa/);
    assert.match(check("Movie night for 4 people", [[1, "Dabeli (Large)"]])!.tell, /1 item for 4 people/);
    assert.match(check("make it two", [[1, "Masala Dosa"]])!.tell, /asked for 2/);
  });
  it("leaves right tickets, honest substitutes and rejected dishes alone", () => {
    assert.equal(check("rasmlai", [[1, "Rasmalai (Large)"]]), null);
    assert.equal(check("rasmalai", [[1, "Masala Dosa"]], "There's no rasmalai nearby, so I picked Masala Dosa."), null);
    assert.equal(check("not paneer, something else", [[1, "Masala Dosa"]]), null);
    assert.equal(check("cheaper options than Chilli Paneer", [[1, "Dabeli (Large)"]]), null);
    assert.equal(check("dosa and noodles", [[1, "Masala Dosa"]]), null, "two restaurants: one order at a time");
    assert.equal(check("Movie night for 4 people", [[2, "Dabeli (Large)"], [2, "Masala Dosa"]]), null);
    assert.equal(check("something spicy", [[1, "Chilli Paneer (Regular)"]]), null);
  });
});

describe("a dish that is sold here is never called unavailable", () => {
  const here = ["Prawn Curry", "Masala Dosa", "Fish Fry"];
  it("spots the false denial, and leaves true ones alone", () => {
    assert.equal(wronglyDenied("prawn curry", "Sorry, we don’t have **Prawn Curry** in Mumbai. Try Fish Fry.", here), "Prawn Curry");
    assert.equal(wronglyDenied("prawn curry", "Prawn Curry isn’t available right now.", here), "Prawn Curry");
    assert.equal(wronglyDenied("pizza", "Sorry, we don't have pizza.", here), null);
    assert.equal(wronglyDenied("prawn curry under 200", "There's no prawn curry under ₹200.", here), null, "true: a limit");
    assert.equal(wronglyDenied("masala dosa", "Masala Dosa, ₹184. No onion. Shall I place it?", here), null);
    assert.equal(wronglyDenied("not prawn curry", "OK, no prawn curry.", here), null);
  });
  it("in a turn: Genie searches and answers again", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [], userText: "paneer tikka", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => events.push(e),
      model: scriptedModel([() => ({ text: "Sorry, we don't have Paneer Tikka." }), () => ({ calls: [call("search_restaurants", { query: "Paneer Tikka" })] }), () => ({ text: "Sorry, Paneer Tikka is available." })]),
    });
    assert.ok(events.some((e) => e.type === "check" && /on the menu/.test(e.reason ?? "")));
    assert.equal(turn.reply, "Sorry, Paneer Tikka is available.");
  });
});

describe("an order that wasn't placed is never announced", () => {
  const note = (reply: string, ...ok: string[]) => ticketNotes({ history: [], toolCalls: ok.map((name) => ({ name, args: {}, ok: true, data: {} })) }, reply, "ok").join();
  it("corrects the claim, and leaves true ones and questions alone", () => {
    for (const t of ["Placing your order now…", "Your order is placed! 🎉", "I've placed your order.", "Aapka order place ho gaya hai!"]) assert.match(note(t), /nothing has been ordered yet/, t);
    assert.equal(note("Your order is placed!", "place_order"), "");
    assert.equal(note("Your order was placed 5 min ago.", "track_order"), "");
    assert.equal(note("Total ₹184. Shall I place it?"), "");
  });
});

describe("the check in a turn", () => {
  const start = async (budget = 5000) => ({ token: await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget }), mcpUrl: `${h.url}/mcp` });

  it("a forgotten quantity gets one correction pass, and the ticket ends up right", async () => {
    const { token, mcpUrl } = await start();
    const events: AgentEvent[] = [];
    const turn = await runTurn({
      history: [], userText: "paneer tikka for 4", token, mcpUrl, onEvent: (e) => events.push(e),
      model: scriptedModel([
        () => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Shall I place it?" }),
        () => ({ calls: [call("add_to_cart", { dish_id: "D001", quantity: 4, mode: "set" })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Let me fix that. 4 × Paneer Tikka, ₹1,040. Shall I place it?" }),
      ]),
    });
    assert.ok(events.some((e) => e.type === "check" && /ticket/.test(e.reason ?? "")));
    assert.ok(!turn.reply.includes("Please check"));
    const last = events.filter((e) => e.type === "preview").at(-1)!;
    assert.equal((last as unknown as { preview: { total: number } }).preview.total, 1040);
  });

  it("if Genie can't fix it, the user is told", async () => {
    const { token, mcpUrl } = await start();
    const same = [() => ({ calls: [call("preview_order")] }), () => ({ text: "Shall I place it?" })];
    const turn = await runTurn({ history: [], userText: "paneer tikka for 4", token, mcpUrl, model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), ...same, ...same]) });
    assert.match(turn.reply, /Please check: This ticket has 1 item for 4 people/);
  });

  it("says when a cart was cleared, a limit was passed, and a total was misquoted", async () => {
    const { token, mcpUrl } = await start();
    const [here, there] = (await h.call("GET", "/api/restaurants?limit=20", token)).body.results;
    await h.call("POST", "/api/cart/items", token, { dish_id: here.matching_dishes[0].dish_id });
    const wanted = there.matching_dishes[0];
    const turn = await runTurn({
      history: [], userText: "surprise me, under ₹100", token, mcpUrl,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: wanted.dish_id, replace_cart: true })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Shall I place it?" })]),
    });
    assert.ok(turn.reply.includes(`I cleared 1 x ${here.matching_dishes[0].name}`));
    assert.match(turn.reply, /over the ₹100 limit you gave/);
  });
});
