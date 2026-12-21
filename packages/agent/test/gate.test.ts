import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { asksToCancel, checkToolCall, isExplicitYes } from "../src/gate";
import type { ChatMessage } from "../src/llm";
import { cleanSchema, toToolSpecs } from "../src/tools";
import { trimHistory } from "../src/agent";

describe("isExplicitYes", () => {
  it("accepts plain yeses, including Hinglish", () => {
    for (const t of ["yes", "Yes please", "ok place it", "Go ahead", "haan kar do", "theek hai", "confirm", "sure, order it"]) {
      assert.equal(isExplicitYes(t), true, t);
    }
  });
  it("rejects edits, doubts and noes", () => {
    for (const t of ["no", "yes but make it two", "wait", "change it to paneer", "not now", "can you make it cheaper?", "", "what is the total?"]) {
      assert.equal(isExplicitYes(t), false, t);
    }
  });
  it("spots cancel requests", () => {
    assert.equal(asksToCancel("please cancel my order"), true);
    assert.equal(asksToCancel("don't cancel it"), false);
  });
});

function conversation(previewTotal = 300, needsAck: string[] = []): ChatMessage[] {
  return [
    { role: "user", content: "spicy veg under 300" },
    { role: "assistant", content: null, tool_calls: [{ id: "p1", type: "function", function: { name: "preview_order", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "p1", name: "preview_order", content: JSON.stringify({ confirmation_id: "c-1", total: previewTotal, needs_acknowledgement: needsAck }) },
    { role: "assistant", content: "Shall I place it?" },
  ];
}

describe("checkToolCall: the agent's place_order gate", () => {
  it("blocks place_order before any preview", () => {
    const d = checkToolCall("place_order", { confirmation_id: "x" }, [{ role: "user", content: "yes" }]);
    assert.equal(d.code, "NEEDS_PREVIEW");
  });
  it("blocks place_order when the user hasn't said yes after the preview", () => {
    const d = checkToolCall("place_order", { confirmation_id: "c-1" }, conversation());
    assert.equal(d.code, "NEEDS_USER_YES");
  });
  it("blocks a made-up confirmation id", () => {
    const msgs = [...conversation(), { role: "user" as const, content: "yes" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "made-up" }, msgs).code, "WRONG_CONFIRMATION_ID");
  });
  it("allows place_order right after an explicit yes", () => {
    const msgs = [...conversation(), { role: "user" as const, content: "yes please" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, msgs).allowed, true);
  });
  it("blocks when the latest message is an edit, even after an earlier yes", () => {
    const msgs: ChatMessage[] = [...conversation(), { role: "user", content: "yes" }, { role: "assistant", content: "ok" }, { role: "user", content: "actually make it two" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, msgs).code, "NEEDS_USER_YES");
  });
  it("needs two yeses above ₹2,000", () => {
    const once: ChatMessage[] = [...conversation(2800, ["HIGH_VALUE"]), { role: "user", content: "yes" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1", acknowledged: ["HIGH_VALUE"] }, once).code, "NEEDS_SECOND_YES");
    const twice: ChatMessage[] = [...once, { role: "assistant", content: "It's ₹2,800, above ₹2,000. Confirm again?" }, { role: "user", content: "yes, confirm" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1", acknowledged: ["HIGH_VALUE"] }, twice).allowed, true);
  });
  it("only cancels when asked", () => {
    assert.equal(checkToolCall("cancel_order", { order_id: "o" }, [{ role: "user", content: "where is my food" }]).allowed, false);
    assert.equal(checkToolCall("cancel_order", { order_id: "o" }, [{ role: "user", content: "cancel it" }]).allowed, true);
  });
  it("leaves other tools alone", () => {
    assert.equal(checkToolCall("search_restaurants", {}, []).allowed, true);
  });
});

describe("tool schemas for the model", () => {
  it("drops keywords Gemini rejects and keeps the useful ones", () => {
    const cleaned = cleanSchema({
      type: "object",
      $schema: "http://json-schema.org/draft-07/schema#",
      additionalProperties: false,
      properties: { max_price: { type: "number", exclusiveMinimum: 0, description: "₹" }, mode: { type: "string", enum: ["add", "set"], default: "add" } },
      required: ["max_price"],
    });
    assert.deepEqual(cleaned, {
      type: "object",
      properties: { max_price: { type: "number", minimum: 0, description: "₹" }, mode: { type: "string", enum: ["add", "set"] } },
      required: ["max_price"],
    });
  });
  it("omits parameters for tools without arguments", () => {
    const [spec] = toToolSpecs([{ name: "view_cart", inputSchema: { type: "object", properties: {} } }]);
    assert.equal("parameters" in spec.function, false);
  });
});

describe("trimHistory", () => {
  it("never starts with an orphan tool result", () => {
    const msgs: ChatMessage[] = [];
    for (let i = 0; i < 30; i++) {
      msgs.push({ role: "user", content: `u${i}` });
      msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `t${i}`, type: "function", function: { name: "view_cart", arguments: "{}" } }] });
      msgs.push({ role: "tool", tool_call_id: `t${i}`, content: "{}" });
    }
    const trimmed = trimHistory(msgs, 10);
    assert.equal(trimmed[0].role, "user");
    assert.ok(trimmed.length <= 10);
  });
});

describe("llmFromEnv", () => {
  it("uses a low thinking level and fallbacks for Gemini, nothing extra for others", async () => {
    const { llmFromEnv } = await import("../src/llm");
    const gemini = llmFromEnv({ LLM_API_KEY: "k" });
    assert.equal(gemini.model, "gemini-3.8-flash");
    assert.equal(gemini.reasoningEffort, "low");
    assert.deepEqual(gemini.fallbackModels, ["gemini-3.7-flash", "gemini-3.5-flash"]);
    const groq = llmFromEnv({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.groq.com/openai/v1", LLM_MODEL: "llama", LLM_FALLBACK_MODELS: "" });
    assert.equal(groq.reasoningEffort, undefined);
    assert.deepEqual(groq.fallbackModels, []);
  });
});

describe("keeping requests small", () => {
  it("slims search results to the top restaurants and the fields that matter", async () => {
    const { compactForModel } = await import("../src/tools");
    const dish = (i: number) => ({ dish_id: `D${i}`, name: `Dish ${i}`, price: 100 + i, spice_level: 3, food_type: "veg", jain_friendly: false, allergens: [], eta_minutes: 30, rating: 4.2, prep_minutes: 12, cuisine: "", description: "", allowed_for_you: true, not_allowed_because: [] });
    const restaurant = (i: number) => ({ restaurant_id: `R${i}`, name: `R ${i}`, city: "Bengaluru", cuisines: ["X"], rating: 4, is_open: true, closed_reason: null, distance_km: 3, eta_minutes: 30, about: "text", about_note: null, pure_veg: false, matching_dishes: [1, 2, 3, 4, 5].map(dish), matching_dish_count: 9 });
    const out = compactForModel("search_restaurants", { your_profile: {}, city: "Bengaluru", total: 8, results: [1, 2, 3, 4, 5, 6, 7, 8].map(restaurant), hidden_for_your_diet_or_allergies: 4 }) as any;
    assert.equal(out.results.length, 5);
    assert.equal(out.more_restaurants, 3);
    assert.equal(out.results[0].dishes.length, 3);
    assert.equal(out.results[0].more_dishes, 6);
    assert.deepEqual(Object.keys(out.results[0].dishes[0]).sort(), ["dish_id", "eta", "name", "price", "rating", "spice", "type"]);
    assert.equal("your_profile" in out, false);
  });

  it("shortens search results from earlier turns but keeps the current turn and previews whole", async () => {
    const { forProvider } = await import("../src/agent");
    const search = JSON.stringify({ results: [{ restaurant_id: "R1", name: "Dosa Co", dishes: [{ dish_id: "D9", name: "Masala Dosa", price: 120 }] }] });
    const preview = JSON.stringify({ confirmation_id: "c-1", total: 120 });
    const msgs: ChatMessage[] = [
      { role: "user", content: "dosa" },
      { role: "assistant", content: null, tool_calls: [{ id: "s1", type: "function", function: { name: "search_restaurants", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "s1", name: "search_restaurants", content: search },
      { role: "tool", tool_call_id: "p1", name: "preview_order", content: preview },
      { role: "user", content: "yes" },
      { role: "tool", tool_call_id: "s2", name: "search_restaurants", content: search },
    ];
    const sent = forProvider(msgs) as { content?: string; name?: string }[];
    assert.match(sent[2].content!, /shortened/);
    assert.match(sent[2].content!, /Masala Dosa D9/);
    assert.equal(sent[3].content, preview, "previews stay whole: place_order needs the confirmation id");
    assert.equal(sent[5].content, search, "the current turn stays whole");
    assert.equal(sent[2].name, undefined, "our name field isn't sent");
  });
});

describe("rate-limit messages", () => {
  it("reads Groq's wait times", async () => {
    const { parseWait } = await import("../src/llm");
    assert.equal(parseWait("Please try again in 19.765s."), 19.765);
    assert.equal(parseWait("Please try again in 1m2.5s."), 62.5);
    assert.equal(parseWait("Please try again in 2h3m4s."), 7384);
    assert.ok(Number.isNaN(parseWait("high demand")));
  });

  it("stops at once on a daily limit instead of retrying", async () => {
    const { createServer } = await import("node:http");
    const { openAiCompatible, DailyLimitError } = await import("../src/llm");
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.writeHead(429);
      res.end(JSON.stringify({ error: { message: "Rate limit reached on tokens per day (TPD): Limit 200000. Please try again in 1h2m3s." } }));
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const llm = openAiCompatible({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, apiKey: "k", model: "m", retries: 5, retryDelayMs: 0 });
      await assert.rejects(llm.complete([{ role: "user", content: "hi" }], []), (e: Error) => e instanceof DailyLimitError && /resets in about 1h2m3s/.test(e.message));
      assert.equal(hits, 1);
    } finally {
      server.close();
    }
  });

  it("moves to the fallback model when the first one is out for the day", async () => {
    const { createServer } = await import("node:http");
    const { openAiCompatible } = await import("../src/llm");
    const asked: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const model = JSON.parse(body).model as string;
        asked.push(model);
        if (model === "big") {
          res.writeHead(429);
          res.end(JSON.stringify({ error: { message: "Rate limit reached on requests per day (RPD): Limit 100. Please try again in 3m." } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const llm = openAiCompatible({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, apiKey: "k", model: "big", fallbackModels: ["small"], retries: 5, retryDelayMs: 0 });
      const out = await llm.complete([{ role: "user", content: "hi" }], []);
      assert.equal(out.content, "hi");
      assert.deepEqual(asked, ["big", "small"]);
    } finally {
      server.close();
    }
  });
});
