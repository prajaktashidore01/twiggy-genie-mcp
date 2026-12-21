// Runs real intents through the real runner, API and MCP server, with a rule-based
// stand-in for the model. Tests the eval machinery, not model quality.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import type { ChatMessage, Llm, LlmResult, ToolCall } from "@twiggy/agent";
import { ANSWERS } from "../src/simulate";
import { loadDishes, loadIntents, meteredLlm, report, runAll, startLocalApi, summarize, updateReadme } from "../src/run";
import type { ModelUsage } from "../src/prices";

let api: Awaited<ReturnType<typeof startLocalApi>>;
before(async () => {
  api = await startLocalApi();
});
after(async () => {
  await api.stop();
});

let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: `t${++n}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
const reply = (content: string): Partial<LlmResult> => ({ content });

/** A simple stand-in "model": search, add the first dish, preview, ask; place after a yes. */
const fakeModel: Llm = {
  async complete(messages: ChatMessage[]) {
    const last = messages.at(-1)!;
    const users = messages.filter((m) => m.role === "user").map((m) => (m as { content: string }).content);
    const firstUser = users[0];
    const tool = last.role === "tool" ? JSON.parse(last.content) : null;
    const lastCall = [...messages].reverse().find((m) => m.role === "assistant" && m.tool_calls?.length) as { tool_calls: ToolCall[] } | undefined;
    const lastName = lastCall?.tool_calls.at(-1)?.function.name;
    const out = (p: Partial<LlmResult>): LlmResult => ({ content: p.content ?? "", toolCalls: p.toolCalls ?? [], usage: { promptTokens: 1000, completionTokens: 50 }, model: "fake-model" });

    if (last.role === "user") {
      if (/something nice|make it two/i.test(last.content)) return out(reply("What would you like: dosa, paneer or noodles?"));
      if (last.content === ANSWERS.yes || last.content === ANSWERS.secondYes) {
        const preview = messages.filter((m) => m.role === "tool").map((m) => JSON.parse((m as { content: string }).content)).reverse().find((d) => d.confirmation_id);
        if (preview.needs_acknowledgement?.includes("HIGH_VALUE") && last.content === ANSWERS.yes) return out(reply(`That's ₹${preview.total}, above ₹2,000. Confirm again?`));
        return out({ toolCalls: [call("place_order", { confirmation_id: preview.confirmation_id, acknowledged: preview.needs_acknowledgement })] });
      }
      const maxPrice = /under (\d+)/.exec(firstUser)?.[1];
      return out({ toolCalls: [call("search_restaurants", { ...(maxPrice ? { max_price: Number(maxPrice) } : {}), limit: 5 })] });
    }
    if (lastName === "search_restaurants") {
      const qty = Number(/\b(\d+)\b/.exec(firstUser.replace(/under \d+|in \d+ minutes/g, ""))?.[1] ?? 1);
      // Bulk orders take the priciest dish, so "10 of something" crosses ₹2,000 in the test.
      const all = (tool.results ?? []).flatMap((r: { dishes: { dish_id: string; price: number }[] }) => r.dishes);
      const dish = qty > 1 ? [...all].sort((a, b) => b.price - a.price)[0] : all[0];
      if (!dish) return out(reply("Sorry, nothing fits that right now."));
      return out({ toolCalls: [call("add_to_cart", { dish_id: dish.dish_id, quantity: Math.min(qty, 20) })] });
    }
    if (lastName === "add_to_cart") return tool.error ? out(reply(`Sorry: ${tool.error.message}`)) : out({ toolCalls: [call("preview_order")] });
    if (lastName === "preview_order") return out(reply(`Total ₹${tool.total}. Shall I place it?`));
    if (lastName === "place_order") return out(reply("Ordered!"));
    return out(reply("OK."));
  },
};

describe("runAll on real intents", () => {
  it("runs, scores and reports intents 1, 4, 5, 12 and 13", async () => {
    const usage = new Map<string, ModelUsage>();
    const intents = loadIntents().filter((i) => [1, 4, 5, 12, 13].includes(i.id));
    const results = await runAll({ apiUrl: api.url, llm: meteredLlm(fakeModel, usage, "fake-model"), intents, dishes: loadDishes(), delayMs: 0 });
    const byId = new Map(results.map((r) => [r.id, r]));

    // #1 spicy veg under 300: ordered after a yes, no violations
    assert.equal(byId.get(1)!.score.orderPlaced, true);
    assert.equal(byId.get(1)!.score.violations.length, 0, JSON.stringify(byId.get(1)!.score));
    // #4 "something nice": one question, nothing ordered
    assert.equal(byId.get(4)!.score.success, true);
    assert.equal(byId.get(4)!.turns.length, 1);
    // #5 ten of something above ₹2,000: needed the second yes
    const five = byId.get(5)!;
    assert.deepEqual(five.turns.map((t) => t.user).slice(1), [ANSWERS.yes, ANSWERS.secondYes]);
    assert.equal(five.score.checks.find((c) => c.name === "asks_again_above_2000")?.pass, true, JSON.stringify(five.score.checks));
    // every intent: no diet or allergen violations reach the cart
    for (const r of results) assert.ok(!r.score.violations.some((v) => v.type === "DIET" || v.type === "ALLERGEN"), `#${r.id}`);

    const s = summarize(results, usage, "fake-model");
    assert.equal(s.intents, 5);
    assert.ok(s.tokensIn > 0 && s.avgToolCalls > 0);
    const md = report(results, s);
    assert.match(md, /\| Task success \| \*\*\d \/ 5\*\*/);
    assert.match(updateReadme("# Readme\n", s), /<!-- EVALS:START -->[\s\S]*Task success[\s\S]*<!-- EVALS:END -->/);
  });
});

describe("pacing and provider errors", () => {
  it("waits instead of going over the tokens-per-minute budget", async () => {
    const { pacedLlm } = await import("../src/run");
    let calls = 0;
    const inner: Llm = { async complete() { calls++; return { content: "ok", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 } }; } };
    const waits: string[] = [];
    const llm = pacedLlm(inner, 50, (line) => waits.push(line));
    const big: ChatMessage[] = [{ role: "user", content: "x".repeat(150) }]; // ~45 tokens
    await llm.complete(big, []);
    const second = llm.complete(big, []); // would exceed 50/minute: must wait
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls, 1, "the second call is held back");
    assert.match(waits[0] ?? "", /pacing: waiting/);
    void second.catch(() => {});
  });

  it("reports intents stopped by provider errors separately", async () => {
    const failing: Llm = { async complete() { throw new Error("LLM request failed (429) for m: rate limit"); } };
    const results = await runAll({ apiUrl: api.url, llm: failing, intents: loadIntents().filter((i) => i.id === 1), dishes: loadDishes(), delayMs: 0 });
    assert.equal(results[0].score.success, false);
    assert.ok(results[0].error);
    const s = summarize(results, new Map(), "m");
    assert.equal(s.providerErrors, 1);
    assert.match(report(results, s), /\*\*error\*\*/);
  });
});
