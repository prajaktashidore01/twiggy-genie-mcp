// The one failed intent in the final eval run (#34, "a dessert under 150" in Hyderabad): nothing
// fits there, and Genie said so. Asked to "choose the best option that fits everything I said", it
// then searched again without the limit and showed a ₹272 ticket.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { startHarness, type Harness } from "../../../apps/api/test/helpers";
import { runTurn } from "../src/agent";
import { searchLimit, statedLimit } from "../src/gate";
import { scriptedModel, toolOutputs, type ScriptedCall } from "../src/testing";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });
type Found = { note?: string; results?: { dishes?: { price: number }[] }[] };
const prices = (d: Found) => (d.results ?? []).flatMap((r) => (r.dishes ?? []).map((x) => x.price));

/** The model searches with `args`; returns what it was shown. */
async function search(userTexts: string[], args: Record<string, unknown>): Promise<Found> {
  const token = await h.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
  let seen: Found = {};
  await runTurn({
    history: userTexts.slice(0, -1).flatMap((t) => [{ role: "user" as const, content: t }, { role: "assistant" as const, content: "Which one would you like?" }]),
    userText: userTexts.at(-1)!, token, mcpUrl: `${h.url}/mcp`,
    model: scriptedModel([
      () => ({ calls: [call("search_restaurants", args)] }),
      (m) => {
        seen = toolOutputs(m).at(-1)?.value as Found;
        return { text: "Which one would you like?" };
      },
    ]),
  });
  return seen;
}

describe("a price limit the user set stays on every search", () => {
  it("even when the model drops it or raises it in a later turn", async () => {
    const chat = ["paneer under 300", "You choose the best option that fits everything I said."];
    for (const args of [{ max_price: null }, {}, { max_price: 900 }]) {
      const found = prices(await search(chat, args));
      assert.ok(found.length > 0);
      assert.ok(found.every((p) => p <= 300), found.join(", "));
    }
    assert.ok(prices(await search(chat, { max_price: 270 })).every((p) => p <= 270), "a lower limit is left alone");
  });

  it("when nothing fits, the search stays empty and the model is told the truth about it", async () => {
    // The first version of this fix was silent: the model asked for ₹500, got ₹150's empty result,
    // and told the user "there's no vegetarian dish under ₹500".
    for (const args of [{ max_price: 500 }, {}]) {
      const result = await search(["something under 20", "you choose"], args);
      assert.deepEqual(prices(result), [], "nothing dearer to put on a ticket");
      assert.match(result.note ?? "", /searched up to ₹20, within the limit the user set, and found nothing/);
      assert.match(result.note ?? "", /cheapest dish they can have with these filters is .+, ₹\d+/);
      assert.doesNotMatch(result.note ?? "", /₹500/);
    }
  });

  it("the cheapest match is a real one, and a dish nobody sells is said to be missing", async () => {
    const real = await search(["paneer under 20"], { query: "paneer", max_price: 20 });
    const all = prices(await search(["paneer"], { query: "paneer", sort_by: "price" }));
    assert.match(real.note ?? "", new RegExp(`cheapest match for "paneer" at any price is .+, ₹${Math.min(...all)}\\.`));
    assert.match((await search(["sushi under 20"], { query: "sushi", max_price: 20 })).note ?? "", /"sushi" isn't on any menu here/);
  });

  it("when dishes do fit, a changed limit is mentioned", async () => {
    assert.match((await search(["paneer under 300", "you choose"], { max_price: 900 })).note ?? "", /Only dishes up to ₹300 were searched/);
  });

  it("a yes to 'raise the limit?' lifts it, a yes to anything else doesn't", () => {
    const after = (offer: string, answer: string) => searchLimit([{ role: "user", content: "a dessert under 150" }, { role: "assistant", content: offer }, { role: "user", content: answer }]);
    for (const offer of ["Nothing fits. Would you like to raise the price limit a bit?", "None here. Would you like to try a dessert with a higher price limit?", "Can you adjust the limit? Is a budget that's a bit higher ok?"]) assert.equal(after(offer, "yes"), null, offer);
    assert.equal(after("Gulab Jamun, ₹140. Shall I place it?", "yes"), 150);
    assert.equal(after("Would you like to raise the price limit a bit?", "You choose the best option that fits everything I said."), 150);
  });

  it("without a limit nothing changes, and the user can take one back", async () => {
    assert.ok(prices(await search(["paneer"], {})).length > 0);
    const said = (...texts: string[]) => statedLimit(texts.map((content) => ({ role: "user" as const, content })));
    assert.equal(said("paneer under 300", "you choose"), 300);
    assert.equal(said("paneer under 300", "ok, up to 500 then"), 500);
    for (const t of ["price doesn't matter", "forget the limit", "koi bhi price chalega", "ignore my budget limit", "ok raise the limit", "I can pay a bit more", "thoda zyada chalega"]) assert.equal(said("paneer under 300", t), null, t);
  });
});
