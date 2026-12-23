// One test per bug found in the full code review (docs/decisions.md, finding 12).
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { streamText, type ModelMessage } from "ai";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { groundedPrices, runTurn, ungroundedPrices } from "../src/agent";
import { asksToCancel, checkToolCall, isExplicitYes, statedLimit } from "../src/gate";
import { createModel, redact } from "../src/model";
import { proseStream } from "../src/prose";
import { chatFacts } from "../src/tools";
import { scriptedModel, toolOutputs, type ScriptedCall } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });
const user = (content: string): ModelMessage => ({ role: "user", content });
const genie = (content: string): ModelMessage => ({ role: "assistant", content });
const orders = async (token: string) => (await h.call("GET", "/api/orders", token)).body.orders as unknown[];

describe("what counts as a yes", () => {
  it("questions, conditions and change requests don't", () => {
    for (const t of [
      "are you sure?", "are you sure", "is this correct?", "how long? ok", "kya ye theek hai",
      "yes if it's under 300", "ok but later", "yes also a coke", "yes without onion",
      "sasta kar do", "2 kar do", "do kar do", "double kar do", "haan spicy kar do", "cancel kar do",
      "जीरा राइस", "जीरा राइस दिखाओ", "कहां है", "यहां भेजो क्या", "सस्ता कर दो", "दो कर दो", "कैंसल कर दो",
    ]) assert.equal(isExplicitYes(t), false, t);
  });
  it("plain agreement still does", () => {
    for (const t of [
      "yes", "Yes, place the order.", "Yes, I confirm the amount.", "ok", "sure", "go ahead", "looks perfect", "yes please",
      "haan", "ha", "ji", "haan ji kar do", "haan kar do", "order kar do", "Haan, order kar do.", "Haan ji, amount theek hai, kar do.", "kar do", "theek hai", "ok bhai kar do",
      "हाँ", "हां कर दो", "जी", "जी हां", "ठीक है", "ऑर्डर कर दो", "हाँ, कर दो",
    ]) assert.equal(isExplicitYes(t), true, t);
  });
});

describe("a yes is made only of yes-words", () => {
  it("a wish or another dish in the message means it isn't one", () => {
    for (const t of ["theek hai, jo sabse sasta hai wahi", "ok whichever is cheapest", "ok masala dosa", "ok then jeera rice", "yes for tomorrow", "sure, surprise me", "ok is that all", "ठीक है, सबसे सस्ता वाला"]) assert.equal(isExplicitYes(t), false, t);
    for (const t of ["yes that looks great, go ahead", "yes, place the order for ₹342", "ok done, order it please", "perfect, order it", "haan bhai, abhi order kar do", "yes, that is fine"]) assert.equal(isExplicitYes(t), true, t);
  });
  it("naming the dish on the ticket is fine, another dish isn't", () => {
    const ticket: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "p", toolName: "preview_order", output: { type: "json", value: { confirmation_id: "c1", total: 100, items: [{ name: "Masala Dosa (Large)" }], restaurant: { name: "Dosa Hub 9" } } } }] };
    const place = (t: string) => checkToolCall("place_order", { confirmation_id: "c1" }, [user("dosa"), ticket, genie("Shall I place it?"), user(t)]).allowed;
    assert.equal(place("yes, order the masala dosa"), true);
    assert.equal(place("yes, order the paneer"), false);
  });
});

describe("JSON written as text", () => {
  it("never reaches the user or the history", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const seen: string[] = [];
    const turn = await runTurn({ history: [], userText: "hi", token, mcpUrl: `${h.url}/mcp`, onEvent: (e) => e.type === "text" && seen.push(e.delta), model: scriptedModel([() => ({ text: 'Removed. {"to":"functions.preview_order","json":{}}{"unit_price":??,"items":[{}]}Anything else?' })]) });
    assert.equal(turn.reply, "Removed. Anything else?");
    assert.equal(seen.join(""), "Removed. Anything else?");
    assert.ok(!JSON.stringify(turn.history).includes("functions.preview_order"));
    const f = proseStream();
    assert.equal(["a {\"x", "\":1", "} b"].map(f).join(""), "a  b", "split across deltas");
  });
});

describe("what the user never said", () => {
  it("a made-up delivery limit is dropped, a real one is kept", async () => {
    assert.equal(chatFacts(["prawn curry"], []).timeMentioned, false);
    assert.equal(chatFacts(["spicy in 30 minutes", "yes"], []).timeMentioned, true);
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const search = (userText: string) => runTurn({ history: [], userText, token, mcpUrl: `${h.url}/mcp`, model: scriptedModel([() => ({ calls: [call("search_restaurants", { max_eta_minutes: 1 })] }), () => ({ text: "ok" })]) });
    assert.ok(Number((await search("something tasty")).toolCalls[0].data!.total) > 0);
    assert.equal((await search("something in 1 minute")).toolCalls[0].data!.total, 0);
  });
  it("a dish above the budget is 'costs more', not 'isn't available'", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 100 });
    const search = async (userText: string) =>
      (await runTurn({ history: [], userText, token, mcpUrl: `${h.url}/mcp`, model: scriptedModel([() => ({ calls: [call("search_restaurants", { query: "paneer tikka", max_price: 100 })] }), () => ({ text: "ok" })]) })).toolCalls[0].data!;
    const wider = await search("paneer tikka");
    assert.ok(Number(wider.total) > 0);
    assert.match(String(wider.note), /IS available/);
    assert.equal((await search("paneer tikka under ₹100")).total, 0, "a price the user named is respected");
  });
  it("a turned-down dish is replaced without another question, a second dish isn't", async () => {
    assert.equal(chatFacts([], ["kuch aur dikhao", "you choose"]).rejectedCart, true);
    assert.equal(chatFacts([], ["also a dosa instead of nothing"]).rejectedCart, false);
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const [here, there] = (await h.call("GET", "/api/restaurants?limit=20", token)).body.results;
    await h.call("POST", "/api/cart/items", token, { dish_id: here.matching_dishes[0].dish_id });
    const add = (userText: string) => runTurn({ history: [], userText, token, mcpUrl: `${h.url}/mcp`, model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: there.matching_dishes[0].dish_id })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Shall I place it?" })]) });
    assert.equal((await add("and a dessert from elsewhere")).toolCalls[0].ok, false);
    assert.equal((await add("kuch aur dikhao")).toolCalls[0].ok, true);
  });
  it("each person's share of the user's limit is a real number", () => {
    const g = groundedPrices([user("Movie night for 4 people, under ₹1,000")], { budget: 500 }, []);
    assert.deepEqual(ungroundedPrices("about ₹250 each", g), []);
    assert.deepEqual(ungroundedPrices("about ₹240 each", g), [240]);
  });
});

describe("price limits said in the chat", () => {
  it("reads ₹1,000 (our own 'Movie night for 4' button)", () => {
    assert.equal(statedLimit([user("Movie night for 4 people: snacks for everyone, under ₹1,000")]), 1000);
    assert.equal(statedLimit([user("1,200 tak kuch bhi")]), 1200);
  });
  it("ends with the order it was for, but a plain yes doesn't end it", () => {
    const placed: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "p", toolName: "place_order", output: { type: "json", value: { order_id: "o1" } } }] };
    const first = [user("dosa under 300"), genie("Shall I place it?"), user("yes"), placed, genie("Ordered!")];
    assert.equal(statedLimit([...first, user("now biryani for 4")]), null);
    assert.equal(statedLimit([...first, user("yes")]), 300, "the second of two orders from one message");
  });
});

describe("cancelling", () => {
  it("works in Hindi, and when Genie asked first and the user said yes", () => {
    assert.equal(asksToCancel("ऑर्डर कैंसल कर दो"), true);
    assert.equal(asksToCancel("ऑर्डर कैंसल मत करो"), false);
    const history = [user("cancel my order"), genie("It's still being accepted. Do you want me to cancel it?")];
    assert.equal(checkToolCall("cancel_order", {}, [...history, user("yes")]).allowed, true);
    assert.equal(checkToolCall("cancel_order", {}, [...history, user("no")]).allowed, false);
    assert.equal(checkToolCall("cancel_order", {}, [genie("You can cancel later. Shall I place it?"), user("yes")]).allowed, false);
  });
});

describe("grounding", () => {
  it("minutes and people don't make a made-up price look real", () => {
    const g = groundedPrices([user("spicy under 300 for 2 in 30 minutes")], { budget: 500 }, []);
    assert.deepEqual(ungroundedPrices("Paneer Pakora ₹240", g), [240]);
    assert.deepEqual(ungroundedPrices("₹300 limit, ₹500 budget", g), []);
  });
  it("our own correction note doesn't approve the price it quotes", () => {
    const g = groundedPrices([user("something nice"), user("[Genie check] Your reply mentioned ₹251, which no tool returned")], { budget: 500 }, []);
    assert.deepEqual(ungroundedPrices("Paneer Pakora ₹251", g), [251]);
  });
});

describe("turns that end badly", () => {
  it("an order that went through is reported as placed when the model then fails", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const mcpUrl = `${h.url}/mcp`;
    const t1 = await runTurn({
      history: [], userText: "paneer tikka", token, mcpUrl,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Shall I place it?" })]),
    });
    const t2 = await runTurn({
      history: t1.history, userText: "yes", token, mcpUrl,
      model: scriptedModel([
        (m) => ({ calls: [call("place_order", { confirmation_id: toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id).confirmation_id })] }),
        () => {
          throw new Error("503 the model is overloaded");
        },
      ]),
    });
    assert.match(t2.reply, /^Your order is placed: ₹260 from .+, arriving in about \d+ min\.$/);
    assert.equal((await orders(token)).length, 1);
    // The next turn knows about it, so "yes" again can't place a second one.
    const t3 = await runTurn({ history: t2.history, userText: "what did I order?", token, mcpUrl, model: scriptedModel([(m) => ({ text: toolOutputs(m).some((t) => t.name === "place_order") ? "Paneer Tikka." : "Nothing." })]) });
    assert.equal(t3.reply, "Paneer Tikka.");
  });

  it("a failure before any order is still an error", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    await assert.rejects(runTurn({ history: [], userText: "hi", token, mcpUrl: `${h.url}/mcp`, model: scriptedModel([() => { throw new Error("overloaded"); }]) }), /overloaded/);
  });

  it("a model that ends without a word never leaves a blank reply", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const mcpUrl = `${h.url}/mcp`;
    const blank = await runTurn({ history: [], userText: "hello", token, mcpUrl, model: scriptedModel([() => ({})]) });
    assert.match(blank.reply, /say that again/);
    const withPreview = await runTurn({ history: [], userText: "paneer tikka", token, mcpUrl, model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: "D001" })] }), () => ({ calls: [call("preview_order")] }), () => ({})]) });
    assert.match(withPreview.reply, /₹260.*Shall I place it\?/);
  });

  it("the second yes on a big group order isn't mistaken for an empty cart", async () => {
    const host = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 9000 });
    const mcpUrl = `${h.url}/mcp`;
    const { body: g } = await h.call("POST", "/api/groups", host, { restaurant_id: "R001" });
    await h.call("PUT", `/api/groups/${g.code}/items`, host, { dish_id: "D001", quantity: 10 });
    const t1 = await runTurn({ history: [], userText: "order for the group", token: host, mcpUrl, model: scriptedModel([() => ({ calls: [call("preview_group_order", { code: g.code })] }), () => ({ text: "₹2,600. Shall I place it?" })]) });
    const ask = "₹2,600 is above ₹2,000. Shall I place it?";
    const place = (m: Parameters<typeof toolOutputs>[0]) => ({ calls: [call("place_order", { confirmation_id: toolOutputs(m).map((t) => t.value).find((d) => d?.confirmation_id).confirmation_id, acknowledged: ["HIGH_VALUE"] })] });
    const t2 = await runTurn({ history: t1.history, userText: "yes", token: host, mcpUrl, model: scriptedModel([place, () => ({ text: ask })]) });
    assert.equal(t2.reply, ask, "no correction pass");
    const t3 = await runTurn({ history: t2.history, userText: "yes", token: host, mcpUrl, model: scriptedModel([place, () => ({ text: "Ordered!" })]) });
    assert.equal(t3.toolCalls[0].ok, true);
  });
});

describe("a dish left in the cart from another restaurant", () => {
  it("isn't previewed as if it were the new one: Genie has to ask", async () => {
    const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
    const mcpUrl = `${h.url}/mcp`;
    const [here, there] = (await h.call("GET", "/api/restaurants?limit=20", token)).body.results;
    await h.call("POST", "/api/cart/items", token, { dish_id: here.matching_dishes[0].dish_id });
    const wanted = there.matching_dishes[0].dish_id;
    const t1 = await runTurn({
      history: [], userText: "that other dish", token, mcpUrl,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: wanted })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Your cart still has an earlier dish. Order that first, or clear it?" })]),
    });
    assert.deepEqual(t1.toolCalls.map((c) => c.blocked ?? (c.data?.error as { code?: string })?.code), ["CART_HAS_OTHER_RESTAURANT", "CART_CONFLICT"]);
    assert.ok(String((t1.toolCalls[0].data!.error as { message: string }).message).includes(here.matching_dishes[0].name), "the error names what's in the cart");
    const t2 = await runTurn({
      history: t1.history, userText: "clear it", token, mcpUrl,
      model: scriptedModel([() => ({ calls: [call("add_to_cart", { dish_id: wanted, replace_cart: true })] }), () => ({ calls: [call("preview_order")] }), () => ({ text: "Here it is. Shall I place it?" })]),
    });
    assert.equal((t2.toolCalls[1].data!.items as { dish_id: string }[])[0].dish_id, wanted);
  });
});

describe("provider problems that another provider can solve", () => {
  const provider = async (status: number) => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { model } = JSON.parse(body);
        seen.push(model);
        if (status !== 200) return void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "no" } }));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: "x", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        res.end(`${chunk({ role: "assistant", content: `hi from ${model}` }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
  };
  const ask = async (model: ReturnType<typeof createModel>) => {
    let text = "";
    for await (const part of streamText({ model, prompt: "hi", maxRetries: 0, onError: () => {} }).fullStream) {
      if (part.type === "text-delta") text += part.text;
      if (part.type === "error") throw part.error;
    }
    return text;
  };

  for (const [status, tried] of [[401, ["a"]], [402, ["a"]], [404, ["a", "b"]], [413, ["a", "b"]]] as const) {
    it(`${status} moves on to the backup provider`, async () => {
      const main = await provider(status);
      const backup = await provider(200);
      try {
        const model = createModel({ provider: "openai-compatible", baseUrl: main.base, apiKey: "k", model: "a", fallbackModels: ["b"], retries: 2, retryDelayMs: 0, backup: { provider: "openai-compatible", baseUrl: backup.base, apiKey: "k", model: "c" } });
        assert.equal(await ask(model), "hi from c");
        assert.deepEqual(main.seen, tried, "a bad key skips the provider's other models too");
        await assert.rejects(ask(createModel({ provider: "openai-compatible", baseUrl: main.base, apiKey: "k", model: "a", retries: 2, retryDelayMs: 0 })), new RegExp(`\\(${status}\\)`));
      } finally {
        main.close();
        backup.close();
      }
    });
  }

  it("Cerebras keys are hidden in error messages too", () => {
    assert.equal(redact(`bad key ${["csk", "abcdefghijklmnopqrstuv"].join("-")}`), "bad key [key hidden]");
  });
});
