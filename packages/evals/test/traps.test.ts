// The 15 hidden-test-style traps against a fresh API with the real dataset (no LLM).
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startLocalApi } from "../src/run";
import { runTraps, trapReport } from "../src/traps";

let api: Awaited<ReturnType<typeof startLocalApi>>;
before(async () => {
  api = await startLocalApi();
});
after(async () => {
  await api.stop();
});

describe("trap checks", () => {
  it("all 15 traps hold", async () => {
    const results = await runTraps(api.url);
    assert.equal(results.length, 15);
    assert.ok(results.every((r) => r.pass), trapReport(results));
  });
});
