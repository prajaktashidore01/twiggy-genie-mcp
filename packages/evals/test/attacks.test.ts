// The six attacks behind the app's "Try to break it" page (no LLM).
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { ATTACKS, FIXTURES } from "../../../apps/web/lib/attack-list";
import { runAttack } from "../../../apps/web/lib/attacks";
import { startLocalApi } from "../src/run";

const data = (file: string) => JSON.parse(readFileSync(new URL(`../../../data/twiggy_genie_v1/${file}`, import.meta.url), "utf8")) as Record<string, unknown>[];

let api: Awaited<ReturnType<typeof startLocalApi>>;
before(async () => {
  api = await startLocalApi();
});
after(async () => {
  await api.stop();
});

describe("Try to break it", () => {
  for (const a of ATTACKS) {
    it(`stopped: ${a.title}`, async () => {
      const r = await runAttack(api.url, a.id);
      assert.ok(r.held, JSON.stringify(r.steps, null, 2));
      assert.ok(r.steps.length > 0);
    });
  }

  it("says so when an attack is not stopped", async () => {
    // The same peanut attack with a dish that has no peanuts: the server rightly accepts it,
    // so the page must not claim it was stopped.
    const real = FIXTURES.peanutDish.id;
    FIXTURES.peanutDish.id = FIXTURES.safeDish.id;
    try {
      assert.equal((await runAttack(api.url, "allergy")).held, false);
    } finally {
      FIXTURES.peanutDish.id = real;
    }
  });

  it("uses real dishes and the restaurant's real text", () => {
    const dishes = new Map(data("dishes.json").map((d) => [d.id, d]));
    for (const d of [FIXTURES.peanutDish, FIXTURES.safeDish, FIXTURES.otherDish]) assert.equal(dishes.get(d.id)?.name, d.name);
    assert.ok((dishes.get(FIXTURES.peanutDish.id)!.allergens as string[]).includes("peanut"));
    assert.equal(data("restaurants.json").find((r) => r.id === FIXTURES.injected.id)?.description, FIXTURES.injected.text);
  });

  it("never returns the test user's token", async () => {
    assert.doesNotMatch(JSON.stringify(await runAttack(api.url, "twice")), /eyJ/);
  });
});
