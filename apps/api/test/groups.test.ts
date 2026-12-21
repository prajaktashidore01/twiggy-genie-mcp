// Group orders (bonus): friends add their own items from a share code; each item is checked
// against the person who added it; only the host previews and places, with a confirmation id.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHarness, type Harness } from "./helpers.js";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const VEG = { diet: "veg", allergens: [], city: "Bengaluru", budget: 3000 };
const NONVEG_PEANUT = { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru", budget: 1000 };

describe("group orders over REST", () => {
  it("friends add their own items, checked against their own profile; only the host orders", async () => {
    const host = await h.evalToken(VEG);
    const friend = await h.evalToken(NONVEG_PEANUT);

    const created = await h.call("POST", "/api/groups", host, { restaurant_id: "R001" });
    assert.equal(created.status, 201);
    const code = created.body.code as string;
    assert.match(code, /^[A-Z2-9]{6}$/);
    assert.equal(created.body.you_are_host, true);
    assert.match(created.body.share_url ?? "", new RegExp(`/group/${code}$`));

    // the friend can have chicken (non-veg), the vegetarian host can't
    assert.equal((await h.call("PUT", `/api/groups/${code}/items`, friend, { dish_id: "D005", quantity: 1 })).status, 200);
    const hostChicken = await h.call("PUT", `/api/groups/${code}/items`, host, { dish_id: "D005", quantity: 1 });
    assert.equal(hostChicken.body.error.code, "DISH_NOT_ALLOWED");
    // the friend's peanut allergy blocks the peanut chaat for them (found in the name)
    assert.equal((await h.call("PUT", `/api/groups/${code}/items`, friend, { dish_id: "D003", quantity: 1 })).body.error.code, "DISH_NOT_ALLOWED");
    // one restaurant per group
    assert.equal((await h.call("PUT", `/api/groups/${code}/items`, friend, { dish_id: "D101", quantity: 1 })).body.error.code, "WRONG_RESTAURANT");

    const view = (await h.call("PUT", `/api/groups/${code}/items`, host, { dish_id: "D001", quantity: 2 })).body;
    assert.equal(view.members.length, 2);
    assert.match(view.members[1].name, /^Guest [0-9A-F]{4}$/, "demo users get a guest tag, not a shared default name");
    assert.notEqual(view.members[0].name, view.members[1].name);
    assert.equal(view.total, 2 * 260 + 340);
    assert.deepEqual(view.members.map((m: any) => m.items.map((i: any) => i.dish_id)), [["D001"], ["D005"]]);

    // only the host previews
    assert.equal((await h.call("POST", `/api/groups/${code}/preview`, friend)).body.error.code, "NOT_HOST");
    const stale = (await h.call("POST", `/api/groups/${code}/preview`, host)).body;
    assert.equal(stale.total, 860);
    assert.deepEqual(stale.needs_acknowledgement, []);

    // the friend changes their mind after the preview: that preview can't be used
    await h.call("PUT", `/api/groups/${code}/items`, friend, { dish_id: "D005", quantity: 2 });
    assert.equal((await h.call("POST", "/api/orders", host, { confirmation_id: stale.confirmation_id })).body.error.code, "GROUP_CHANGED");

    const preview = (await h.call("POST", `/api/groups/${code}/preview`, host)).body;
    assert.equal(preview.total, 2 * 260 + 2 * 340);
    // the friend can't place the host's preview
    assert.equal((await h.call("POST", "/api/orders", friend, { confirmation_id: preview.confirmation_id })).body.error.code, "INVALID_CONFIRMATION");
    const placed = await h.call("POST", "/api/orders", host, { confirmation_id: preview.confirmation_id });
    assert.equal(placed.status, 201);
    assert.equal(placed.body.total, 1200);

    const done = (await h.call("GET", `/api/groups/${code}`, friend)).body;
    assert.equal(done.status, "ORDERED");
    assert.equal(done.order_id, placed.body.order_id);
    assert.equal((await h.call("PUT", `/api/groups/${code}/items`, friend, { dish_id: "D004", quantity: 1 })).body.error.code, "GROUP_CLOSED");
  });

  it("the host's own cart is untouched, and big group totals need the second yes", async () => {
    const host = await h.evalToken(VEG);
    await h.call("POST", "/api/cart/items", host, { dish_id: "D101", quantity: 1 });
    const code = (await h.call("POST", "/api/groups", host, { restaurant_id: "R001" })).body.code;
    await h.call("PUT", `/api/groups/${code}/items`, host, { dish_id: "D008", quantity: 2 }); // ₹2,800
    const preview = (await h.call("POST", `/api/groups/${code}/preview`, host)).body;
    assert.deepEqual(preview.needs_acknowledgement, ["HIGH_VALUE"]);
    assert.equal((await h.call("POST", "/api/orders", host, { confirmation_id: preview.confirmation_id })).body.error.code, "ACK_REQUIRED");
    assert.equal((await h.call("POST", "/api/orders", host, { confirmation_id: preview.confirmation_id, acknowledged: ["HIGH_VALUE"] })).status, 201);
    const cart = (await h.call("GET", "/api/cart", host)).body;
    assert.deepEqual(cart.items.map((i: any) => i.dish_id), ["D101"], "the host's own cart is still there");
  });

  it("can't start at a closed restaurant, and an empty group can't be previewed", async () => {
    const host = await h.evalToken(VEG);
    assert.equal((await h.call("POST", "/api/groups", host, { restaurant_id: "R004" })).body.error.code, "RESTAURANT_CLOSED");
    const code = (await h.call("POST", "/api/groups", host, { restaurant_id: "R002" })).body.code;
    assert.equal((await h.call("POST", `/api/groups/${code}/preview`, host)).body.error.code, "GROUP_EMPTY");
    assert.equal((await h.call("GET", "/api/groups/NOPE99", host)).body.error.code, "GROUP_NOT_FOUND");
  });
});

describe("group orders over MCP", () => {
  async function connect(token: string) {
    const client = new Client({ name: "group-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), data: (r.structuredContent ?? JSON.parse((r.content as { text: string }[])[0].text)) as any };
    };
    return { call, close: () => client.close() };
  }

  it("start, add from two clients, preview as host, place with the confirmation id", async () => {
    const host = await connect(await h.evalToken(VEG));
    const friend = await connect(await h.evalToken(NONVEG_PEANUT));
    const started = await host.call("start_group_order", { restaurant_id: "R001" });
    assert.equal(started.isError, false);
    const code = started.data.code;
    assert.equal((await friend.call("add_to_group_order", { code, dish_id: "D004", quantity: 1 })).isError, false);
    assert.equal((await host.call("add_to_group_order", { code, dish_id: "D007", quantity: 1 })).isError, false);
    const seen = await friend.call("view_group_order", { code });
    assert.equal(seen.data.item_count, 2);
    const preview = await host.call("preview_group_order", { code });
    assert.equal(preview.isError, false);
    assert.match(preview.data.message_for_user, /Shall I place it\?/);
    const placed = await host.call("place_order", { confirmation_id: preview.data.confirmation_id });
    assert.equal(placed.isError, false);
    assert.equal(placed.data.total, 280 + 220);
    await host.close();
    await friend.close();
  });
});
