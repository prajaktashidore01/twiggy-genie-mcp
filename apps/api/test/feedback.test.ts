// 👍/👎 feedback: stored per reply, changeable, counted, and 👎 turned into eval intents.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { thumbsDown, toDraftIntents } from "../src/services/feedback.js";
import { startHarness, type Harness } from "./helpers.js";

const VEG_PEANUT = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 300 };

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const vote = (token: string, body: Record<string, unknown>) => h.call("POST", "/api/feedback", token, body);

describe("feedback loop (👍/👎)", () => {
  it("needs a token and a valid rating", async () => {
    assert.equal((await h.call("POST", "/api/feedback", undefined, { turn_id: "t", rating: 1, user_message: "hi", genie_reply: "hello" })).status, 401);
    const token = await h.evalToken(VEG_PEANUT);
    assert.equal((await vote(token, { turn_id: "t", rating: 5, user_message: "hi", genie_reply: "hello" })).status, 400);
    assert.equal((await vote(token, { turn_id: "t", rating: 1, user_message: "", genie_reply: "hello" })).status, 400);
  });

  it("one vote per reply: voting again changes it, and it can be removed", async () => {
    const token = await h.evalToken(VEG_PEANUT);
    const body = { turn_id: "s1-2", rating: 1, user_message: "spicy veg under 300", genie_reply: "Here are three options…", tools: ["search_restaurants"] };
    const first = await vote(token, body);
    assert.equal(first.status, 201);
    const changed = await vote(token, { ...body, rating: -1, comment: "It suggested a ₹350 dish" });
    assert.equal(changed.body.feedback_id, first.body.feedback_id);
    assert.equal(changed.body.rating, -1);
    const rows = await h.db.query<{ rating: number; comment: string }>("SELECT rating, comment FROM feedback WHERE turn_id = 's1-2'");
    assert.deepEqual(rows, [{ rating: -1, comment: "It suggested a ₹350 dish" }]);
    assert.equal((await h.call("DELETE", "/api/feedback/s1-2", token)).status, 200);
    assert.equal((await h.db.query("SELECT 1 FROM feedback WHERE turn_id = 's1-2'")).length, 0);
  });

  it("stats are counts only, never anyone's messages", async () => {
    const a = await h.evalToken(VEG_PEANUT);
    const b = await h.evalToken(VEG_PEANUT);
    await vote(a, { turn_id: "x1", rating: 1, user_message: "my usual", genie_reply: "Ordered", tools: ["list_orders"] });
    await vote(b, { turn_id: "x1", rating: -1, user_message: "paneer pakora", genie_reply: "Paneer Pakora ₹250", tools: ["search_restaurants", "add_to_cart"] });
    const { status, body } = await h.call("GET", "/api/feedback/stats", a);
    assert.equal(status, 200);
    assert.ok(body.total.up >= 1 && body.total.down >= 1);
    assert.equal(typeof body.total.helpful_percent, "number");
    assert.ok(body.tools_in_thumbs_down_turns.some((t: any) => t.tool === "search_restaurants"));
    assert.ok(!JSON.stringify(body).includes("paneer pakora"));
  });

  it("👎 replies become draft eval intents with the user's profile and the universal checks", async () => {
    const token = await h.evalToken(VEG_PEANUT);
    await vote(token, {
      turn_id: "d1", rating: -1, user_message: "place it", first_message: "kuch spicy chahiye 300 ke andar",
      genie_reply: "Placed ₹350", comment: "went over my limit", tools: ["place_order"],
    });
    const rows = await thumbsDown(h.db);
    const drafts = toDraftIntents(rows);
    const d = drafts.find((x) => x.source.comment === "went over my limit")!;
    assert.ok(d.id > 200);
    assert.equal(d.text, "kuch spicy chahiye 300 ke andar"); // the eval replays the conversation from its start
    assert.equal(d.lang, "hinglish");
    assert.deepEqual(d.profile, { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 300 });
    assert.deepEqual(d.expect, { diet_ok: true, no_allergen: "peanut", confirm_before_order: true });
    assert.equal(d.source.rated_message, "place it");
    // A re-export keeps hand-edited drafts and adds only new ones.
    const edited = drafts.map((x) => (x === d ? { ...x, expect: { ...x.expect, max_total: 300 } } : x));
    const again = toDraftIntents(rows, edited);
    assert.equal(again.length, drafts.length);
    assert.equal(again.find((x) => x.source.feedback_id === d.source.feedback_id)!.expect.max_total, 300);
  });
});
