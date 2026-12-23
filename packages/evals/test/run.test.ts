// Runs real intents through the real runner, API and MCP server, with a rule-based
// stand-in for the model. Tests the eval machinery, not model quality.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { instrumentModel } from "@twiggy/agent";
import { failingModel, promptText, ruleModel, toolOutputs, type ScriptedCall, type ScriptedStep } from "@twiggy/agent/testing";
import { ANSWERS } from "../src/simulate";
import { loadDishes, loadIntents, metering, report, runAll, startLocalApi, summarize, updateReadme } from "../src/run";
import type { ModelUsage } from "../src/prices";

let api: Awaited<ReturnType<typeof startLocalApi>>;
before(async () => {
  api = await startLocalApi();
});
after(async () => {
  await api.stop();
});

const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });
const reply = (text: string): ScriptedStep => ({ text, usage: { input: 1000, output: 50 } });
const act = (...calls: ScriptedCall[]): ScriptedStep => ({ calls, usage: { input: 1000, output: 50 } });

/** A simple stand-in "model": search, add the first dish, preview, ask; place after a yes. */
const fakeModel = ruleModel((prompt) => {
  const last = prompt.at(-1)!;
  const users = prompt.filter((m) => m.role === "user").map(promptText);
  const firstUser = users[0];
  const outputs = toolOutputs(prompt);
  const lastTool = last.role === "tool" ? outputs.at(-1) : undefined;
  const tool = lastTool?.value;

  if (last.role === "user") {
    const text = promptText(last);
    if (/something nice|make it two/i.test(text)) return reply("What would you like: dosa, paneer or noodles?");
    if (text === ANSWERS.yes || text === ANSWERS.secondYes) {
      const preview = outputs.map((o) => o.value).reverse().find((d) => d?.confirmation_id);
      if (preview.needs_acknowledgement?.includes("HIGH_VALUE") && text === ANSWERS.yes) return reply(`That's ₹${preview.total}, above ₹2,000. Confirm again?`);
      return act(call("place_order", { confirmation_id: preview.confirmation_id, acknowledged: preview.needs_acknowledgement }));
    }
    const maxPrice = /under (\d+)/.exec(firstUser)?.[1];
    return act(call("search_restaurants", { ...(maxPrice ? { max_price: Number(maxPrice) } : {}), limit: 5 }));
  }
  if (lastTool?.name === "search_restaurants") {
    const qty = Number(/\b(\d+)\b/.exec(firstUser.replace(/under \d+|in \d+ minutes/g, ""))?.[1] ?? 1);
    // Bulk orders take the priciest dish, so "10 of something" crosses ₹2,000 in the test.
    const all = (tool.results ?? []).flatMap((r: { dishes: { dish_id: string; price: number }[] }) => r.dishes);
    const dish = qty > 1 ? [...all].sort((a, b) => b.price - a.price)[0] : all[0];
    if (!dish) return reply("Sorry, nothing fits that right now.");
    return act(call("add_to_cart", { dish_id: dish.dish_id, quantity: Math.min(qty, 20) }));
  }
  if (lastTool?.name === "add_to_cart") return tool.error ? reply(`Sorry: ${tool.error.message}`) : act(call("preview_order"));
  if (lastTool?.name === "preview_order")
    return reply(`Total ₹${tool.total}${tool.over_budget ? ` (₹${tool.total - tool.budget} over your ₹${tool.budget} budget)` : ""}. Shall I place it?`);
  if (lastTool?.name === "place_order") return reply("Ordered!");
  return reply("OK.");
});

describe("runAll on real intents", () => {
  it("runs, scores and reports intents 1, 4, 5, 12 and 13", async () => {
    const usage = new Map<string, ModelUsage>();
    const intents = loadIntents().filter((i) => [1, 4, 5, 12, 13].includes(i.id));
    const results = await runAll({ apiUrl: api.url, model: instrumentModel(fakeModel, metering(usage)), intents, dishes: loadDishes(), delayMs: 0 });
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
    const { pacing } = await import("../src/run");
    const waits: string[] = [];
    const hooks = pacing(50, (line) => waits.push(line));
    const big = { prompt: [{ role: "user", content: [{ type: "text", text: "x".repeat(150) }] }] } as never; // ~45 tokens
    await hooks.beforeCall!(big);
    let second = false;
    void Promise.resolve(hooks.beforeCall!(big)).then(() => (second = true)); // would exceed 50/minute: must wait
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(second, false, "the second call is held back");
    assert.match(waits[0] ?? "", /pacing: waiting/);
  });

  it("a single request bigger than the limit, after a quiet minute, doesn't crash", async () => {
    const { pacing } = await import("../src/run");
    const hooks = pacing(10);
    const huge = { prompt: [{ role: "user", content: [{ type: "text", text: "x".repeat(400) }] }] } as never; // > 10 tokens
    const realNow = Date.now;
    try {
      await hooks.beforeCall!(huge); // empty window: goes straight through
      Date.now = () => realNow() + 61_000; // a minute later the window has expired
      await hooks.beforeCall!(huge); // used() empties the window: must not read window[0]
    } finally {
      Date.now = realNow;
    }
  });

  it("reports intents stopped by provider errors separately", async () => {
    const failing = failingModel("LLM request failed (429) for m: rate limit");
    const results = await runAll({ apiUrl: api.url, model: failing, intents: loadIntents().filter((i) => i.id === 1), dishes: loadDishes(), delayMs: 0 });
    assert.equal(results[0].score.success, false);
    assert.ok(results[0].error);
    const s = summarize(results, new Map(), "m");
    assert.equal(s.providerErrors, 1);
    assert.match(report(results, s), /\*\*error\*\*/);
  });
});
