// Full turns against the real API + MCP server (in-memory database, sample data), with a
// scripted AI SDK model in place of Gemini. Checks the ToolLoopAgent wiring, the events the
// web app relies on, and that a misbehaving model still can't order without a yes.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { streamText } from "ai";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn, type AgentEvent } from "../src/agent";
import { BusyError, createModel, DailyLimitError, modelConfigFromEnv } from "../src/model";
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
  });
});

describe("createModel: busy providers", () => {
  // A fake OpenAI-compatible provider: answers each model with the status `reply` picks.
  async function fakeProvider(reply: (model: string, n: number) => number, message = "This model is currently experiencing high demand.") {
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
          res.end(JSON.stringify({ error: { code: status, message } }));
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
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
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
      await assert.rejects(ask(model), (e: Error) => e instanceof DailyLimitError && /resets in about 1h2m3s/.test(e.message));
      assert.deepEqual(p.seen, ["big"]);
    } finally {
      p.close();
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
});
