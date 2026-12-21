// Full turns against the real API + MCP server (in-memory database, sample data),
// with a scripted fake model in place of Gemini. Checks the loop, the events the web
// app relies on, and that a misbehaving model still can't order without a yes.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn, type AgentEvent } from "../src/agent";
import { openAiCompatible, type ChatMessage, type Llm, type LlmResult, type ToolCall } from "../src/llm";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

type Step = (messages: ChatMessage[]) => Partial<LlmResult>;

/** A fake model that plays a fixed script, one step per call. */
function scripted(steps: Step[]): Llm & { calls: number } {
  const llm = {
    calls: 0,
    async complete(messages: ChatMessage[], _tools: unknown, onText?: (d: string) => void): Promise<LlmResult> {
      const step = steps[llm.calls++];
      assert.ok(step, `the model was called more times (${llm.calls}) than scripted`);
      const out = step(messages);
      if (out.content) onText?.(out.content);
      return { content: out.content ?? "", toolCalls: out.toolCalls ?? [], usage: { promptTokens: 100, completionTokens: 20 } };
    },
  };
  return llm;
}

let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id: `call_${++n}`,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const lastTool = (messages: ChatMessage[]) => JSON.parse((messages.filter((m) => m.role === "tool").at(-1) as { content: string }).content);

async function orders(token: string) {
  return (await h.call("GET", "/api/orders", token)).body.orders as unknown[];
}

describe("runTurn", () => {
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
      llm: scripted([
        () => ({ toolCalls: [call("search_restaurants", { min_spice: 3, max_price: 300 })] }),
        (m) => {
          const dish = lastTool(m).results[0].dishes[0];
          return { toolCalls: [call("add_to_cart", { dish_id: dish.dish_id, quantity: 1 })] };
        },
        () => ({ toolCalls: [call("preview_order")] }),
        (m) => ({ content: `Total ₹${lastTool(m).total}. Shall I place it?` }),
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
      llm: scripted([
        (m) => {
          const preview = m.filter((x) => x.role === "tool").map((x) => JSON.parse((x as { content: string }).content)).find((d) => d.confirmation_id);
          return { toolCalls: [call("place_order", { confirmation_id: preview.confirmation_id })] };
        },
        () => ({ content: "Ordered! It's on the way." }),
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
    const previews = (m: ChatMessage[]) =>
      m.filter((x) => x.role === "tool").map((x) => JSON.parse((x as { content: string }).content)).filter((d) => d.confirmation_id);

    const t1 = await runTurn({
      history: [], userText: "paneer tikka please", token, mcpUrl,
      llm: scripted([
        () => ({ toolCalls: [call("add_to_cart", { dish_id: "D001", quantity: 1 })] }),
        () => ({ toolCalls: [call("preview_order")] }),
        (m) => ({ content: `Paneer Tikka, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    const t2 = await runTurn({
      history: t1.history, userText: "make it two", token, mcpUrl,
      llm: scripted([
        () => ({ toolCalls: [call("add_to_cart", { dish_id: "D001", quantity: 2, mode: "set" })] }),
        () => ({ toolCalls: [call("preview_order")] }),
        (m) => ({ content: `2 × Paneer Tikka, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    assert.match(t2.reply, /2 × Paneer Tikka, ₹520/);

    const t3 = await runTurn({
      history: t2.history, userText: "swap the paneer for something less spicy", token, mcpUrl,
      llm: scripted([
        () => ({ toolCalls: [call("add_to_cart", { dish_id: "D001", quantity: 0, mode: "set" }), call("add_to_cart", { dish_id: "D005", quantity: 1 })] }),
        () => ({ toolCalls: [call("preview_order")] }),
        (m) => ({ content: `Butter Chicken, ₹${lastTool(m).total}. Shall I place it?` }),
      ]),
    });
    assert.match(t3.reply, /Butter Chicken, ₹340/);

    const [, stale, latest] = previews(t3.history);
    const t4 = await runTurn({
      history: t3.history, userText: "yes", token, mcpUrl,
      llm: scripted([
        // A confused model reuses the "make it two" preview: refused, with a reason it can act on.
        () => ({ toolCalls: [call("place_order", { confirmation_id: stale.confirmation_id })] }),
        (m) => {
          assert.equal(lastTool(m).error.code, "WRONG_CONFIRMATION_ID");
          return { toolCalls: [call("place_order", { confirmation_id: latest.confirmation_id })] };
        },
        () => ({ content: "Ordered!" }),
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
      llm: scripted([
        () => ({ toolCalls: [call("add_to_cart", { dish_id: "D001" })] }),
        // preview and place in the same turn: exactly what must not happen
        () => ({ toolCalls: [call("preview_order")] }),
        (m) => ({ toolCalls: [call("place_order", { confirmation_id: lastTool(m).confirmation_id })] }),
        () => ({ content: "Here's your order summary. Shall I place it?" }),
      ]),
    });
    const blocked = turn.toolCalls.find((t) => t.name === "place_order");
    assert.equal(blocked?.blocked, "NEEDS_USER_YES");
    assert.ok(events.some((e) => e.type === "gate"));
    assert.equal((await orders(token)).length, 0);
  });

  it("the server still refuses an allergen even if the model asks for it", async () => {
    const token = await h.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const turn = await runTurn({
      history: [],
      userText: "add kung pao vegetables",
      token,
      mcpUrl: `${h.url}/mcp`,
      llm: scripted([
        () => ({ toolCalls: [call("add_to_cart", { dish_id: "D002" })] }),
        (m) => ({ content: `Sorry: ${lastTool(m).error.message}` }),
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
      llm: scripted([
        (m) => {
          system = (m[0] as { content: string }).content;
          return { content: "Hello!" };
        },
      ]),
    });
    assert.match(system, /Diet: jain/);
    assert.match(system, /Allergies: gluten/);
    assert.match(system, /City: Pune/);
  });
});

describe("openAiCompatible stream parsing", () => {
  it("collects text and tool calls split across chunks, with or without an index", async () => {
    const chunks = [
      { choices: [{ delta: { content: "Look" } }] },
      { choices: [{ delta: { content: "ing..." } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "a1", type: "function", function: { name: "search_", arguments: '{"min_' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "restaurants", arguments: 'spice":3}' } }] } }] },
      // Gemini-style: a whole second call without an index
      { choices: [{ delta: { tool_calls: [{ id: "b2", type: "function", function: { name: "view_cart", arguments: "{}" } }] } }] },
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } },
    ];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        assert.equal(parsed.model, "test-model");
        assert.equal(req.headers.authorization, "Bearer k");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      let streamed = "";
      const out = await openAiCompatible({ baseUrl: base, apiKey: "k", model: "test-model" }).complete([{ role: "user", content: "hi" }], [], (d) => (streamed += d));
      assert.equal(out.content, "Looking...");
      assert.equal(streamed, "Looking...");
      assert.deepEqual(out.toolCalls.map((c) => [c.id, c.function.name, c.function.arguments]), [
        ["a1", "search_restaurants", '{"min_spice":3}'],
        ["b2", "view_cart", "{}"],
      ]);
      assert.deepEqual(out.usage, { promptTokens: 50, completionTokens: 7 });
    } finally {
      server.close();
    }
  });
});

describe("busy models", () => {
  async function fakeProvider(reply: (model: string, n: number) => number) {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { model } = JSON.parse(body);
        seen.push(model);
        const status = reply(model, seen.length);
        if (status !== 200) {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: status, message: "This model is currently experiencing high demand." } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `hi from ${model}` } }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
  }

  it("retries a 503, then moves to the fallback model", async () => {
    const p = await fakeProvider((model) => (model === "main" ? 503 : 200));
    try {
      const llm = openAiCompatible({ baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 1, retryDelayMs: 0 });
      const out = await llm.complete([{ role: "user", content: "hi" }], []);
      assert.equal(out.content, "hi from backup");
      assert.deepEqual(p.seen, ["main", "main", "backup"]);
    } finally {
      p.close();
    }
  });

  it("recovers when the main model frees up on a retry", async () => {
    const p = await fakeProvider((_model, n) => (n === 1 ? 503 : 200));
    try {
      const llm = openAiCompatible({ baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 2, retryDelayMs: 0 });
      assert.equal((await llm.complete([{ role: "user", content: "hi" }], [])).content, "hi from main");
      assert.deepEqual(p.seen, ["main", "main"]);
    } finally {
      p.close();
    }
  });

  it("doesn't retry a real error like a bad key", async () => {
    const p = await fakeProvider(() => 400);
    try {
      const llm = openAiCompatible({ baseUrl: p.base, apiKey: "k", model: "main", fallbackModels: ["backup"], retries: 2, retryDelayMs: 0 });
      await assert.rejects(llm.complete([{ role: "user", content: "hi" }], []), /\(400\) for main/);
      assert.deepEqual(p.seen, ["main"]);
    } finally {
      p.close();
    }
  });
});

describe("Gemini thought signatures", () => {
  it("keeps the signature from the stream and sends it back on the next request", async () => {
    const bodies: any[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        bodies.push(parsed);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (bodies.length === 1) {
          // Gemini style: no index, signature inside extra_content.google
          const chunk = { choices: [{ delta: { role: "assistant", tool_calls: [{ id: "g1", type: "function", function: { name: "view_cart", arguments: "{}" }, extra_content: { google: { thought_signature: "SIG-123" } } }] } }] };
          res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        } else {
          // Like Gemini: refuse a follow-up whose tool call lost its signature
          const sent = parsed.messages.find((m: any) => m.role === "assistant")?.tool_calls?.[0]?.extra_content?.google?.thought_signature;
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: sent === "SIG-123" ? "ok" : "missing signature" } }] })}\n\ndata: [DONE]\n\n`);
        }
      });
    });
    server.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const llm = openAiCompatible({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "k", model: "gemini-test", geminiSignatures: true });
      const first = await llm.complete([{ role: "user", content: "cart?" }], []);
      assert.equal(first.model, "gemini-test");
      assert.deepEqual(first.toolCalls[0].extra_content, { google: { thought_signature: "SIG-123" } });
      const second = await llm.complete(
        [
          { role: "user", content: "cart?" },
          { role: "assistant", content: null, tool_calls: first.toolCalls, model: first.model },
          { role: "tool", tool_call_id: "g1", content: "{}" },
        ],
        [],
      );
      assert.equal(second.content, "ok");
      assert.equal(bodies[1].messages[1].model, undefined, "our bookkeeping field isn't sent");
    } finally {
      server.close();
    }
  });

  it("uses Google's skip value when the signature is missing or from another model", async () => {
    const { messagesFor, SKIP_SIGNATURE } = await import("../src/llm");
    const call = (sig?: string): ToolCall => ({
      id: "x",
      type: "function",
      function: { name: "view_cart", arguments: "{}" },
      ...(sig ? { extra_content: { google: { thought_signature: sig } } } : {}),
    });
    const sigOf = (m: ChatMessage) => (m as any).tool_calls[0].extra_content?.google?.thought_signature;
    const history: ChatMessage[] = [{ role: "assistant", content: null, tool_calls: [call("REAL")], model: "gemini-a" }];
    assert.equal(sigOf(messagesFor(history, "gemini-a", true)[0]), "REAL");
    assert.equal(sigOf(messagesFor(history, "gemini-b", true)[0]), SKIP_SIGNATURE, "fallback model can't use another model's signature");
    assert.equal(sigOf(messagesFor([{ role: "assistant", content: null, tool_calls: [call()] }], "gemini-a", true)[0]), SKIP_SIGNATURE);
    assert.equal(sigOf(messagesFor([{ role: "assistant", content: null, tool_calls: [call()] }], "llama", false)[0]), undefined, "other providers untouched");
  });
});

describe("backup provider", () => {
  it("switches to the backup provider when every main model is busy", async () => {
    const hits: string[] = [];
    const make = (name: string, status: number) =>
      createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body);
          hits.push(`${name}:${parsed.model}`);
          // the backup must not receive Gemini-only fields
          if (name === "groq") assert.ok(!JSON.stringify(parsed.messages).includes("extra_content"));
          if (status !== 200) {
            res.writeHead(status);
            res.end(JSON.stringify({ error: { message: "high demand" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `answered by ${parsed.model}` } }] })}\n\ndata: [DONE]\n\n`);
        });
      });
    const gemini = make("gemini", 503);
    const groq = make("groq", 200);
    gemini.listen(0);
    groq.listen(0);
    await Promise.all([new Promise((r) => gemini.once("listening", r)), new Promise((r) => groq.once("listening", r))]);
    const url = (s: typeof gemini) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      const llm = openAiCompatible({
        baseUrl: url(gemini),
        apiKey: "g",
        model: "gemini-main",
        fallbackModels: ["gemini-backup"],
        retries: 0,
        retryDelayMs: 0,
        geminiSignatures: true,
        backup: { baseUrl: url(groq), apiKey: "q", model: "llama-big", retries: 0, retryDelayMs: 0 },
      });
      const history: ChatMessage[] = [
        { role: "user", content: "cart?" },
        { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "view_cart", arguments: "{}" }, extra_content: { google: { thought_signature: "S" } } }], model: "gemini-main" },
        { role: "tool", tool_call_id: "a", content: "{}" },
      ];
      const out = await llm.complete(history, []);
      assert.equal(out.content, "answered by llama-big");
      assert.equal(out.model, "llama-big");
      assert.deepEqual(hits, ["gemini:gemini-main", "gemini:gemini-backup", "groq:llama-big"]);
    } finally {
      gemini.close();
      groq.close();
    }
  });

  it("reads the backup provider from the environment", async () => {
    const { llmFromEnv } = await import("../src/llm");
    const config = llmFromEnv({ LLM_API_KEY: "k", LLM_BACKUP_API_KEY: "q", LLM_BACKUP_MODEL: "llama-big" });
    assert.equal(config.backup?.baseUrl, "https://api.groq.com/openai/v1");
    assert.equal(config.backup?.model, "llama-big");
    assert.equal(config.backup?.geminiSignatures, false);
    assert.equal(llmFromEnv({ LLM_API_KEY: "k" }).backup, undefined);
  });
});
