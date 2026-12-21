// The per-user /mcp rate limit. Its own file, so this process starts with a tiny limit
// (node --test runs each test file in a separate process).
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";

process.env.MCP_RATE_LIMIT_PER_MINUTE = "3";
const { startHarness } = await import("./helpers.js");
let h: Awaited<ReturnType<typeof startHarness>>;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const list = (token: string) =>
  fetch(`${h.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("MCP rate limit", () => {
  it("limits each user separately", async () => {
    const a = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const b = await h.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await list(a)).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    assert.equal((await list(b)).status, 200, "another user isn't affected");
  });
});
