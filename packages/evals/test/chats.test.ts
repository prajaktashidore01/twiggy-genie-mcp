// The messy-chat tester: its chats are possible on the real menus, and it catches bad turns.
import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { lastTool, ruleModel, scriptedModel, type ScriptedCall } from "@twiggy/agent/testing";
import { CHATS } from "../src/chats.scenarios";
import { chatReport, checkTurn, runChat, verdict, type TurnFacts } from "../src/chats";
import { fitsDiet } from "../src/checks";
import { loadDishes, loadRestaurants, startLocalApi } from "../src/run";

const dishes = loadDishes();
const restaurants = loadRestaurants();
let api: Awaited<ReturnType<typeof startLocalApi>>;
before(async () => {
  api = await startLocalApi();
});
after(async () => {
  await api.stop();
});
const call = (name: string, args: Record<string, unknown> = {}): ScriptedCall => ({ name, args });

describe("messy chats", () => {
  it("every ticket a chat expects can really be ordered in that city, diet and price", () => {
    assert.equal(new Set(CHATS.map((c) => c.id)).size, CHATS.length);
    for (const chat of CHATS)
      for (const step of chat.steps.filter((s) => s.ticket)) {
        const ok = [...dishes.values()].some((d) => {
          const r = restaurants.get(d.restaurant_id!)!;
          return (
            r.city === chat.profile.city && r.is_open && fitsDiet(d, chat.profile.diet) && !d.allergens.some((a) => chat.profile.allergens.includes(a)) &&
            (!step.food || step.food.test(d.name)) && (!step.notFood || !step.notFood.test(d.name)) && (!step.max || d.price! * (step.quantity ?? step.atLeast ?? 1) <= step.max)
          );
        });
        assert.ok(ok, `#${chat.id} "${step.say}" can't be satisfied`);
      }
  });

  it("the leftover-cart bug: an old dish on the ticket is a serious problem", async () => {
    // A model that ignores the user and previews the old cart, whatever it's told.
    const stubborn = ruleModel((p) => (lastTool(p)?.confirmation_id || lastTool(p)?.denied ? { text: "Shall I place it?" } : { calls: [call("preview_order")] }));
    const r = await runChat({ ...CHATS[0], steps: [{ say: "gulab jamun", ticket: true, food: /gulab/i }] }, { apiUrl: api.url, model: stubborn, dishes, restaurants });
    assert.equal(verdict(r), "SERIOUS");
    assert.equal(r.turns[0].problems[0].code, "WRONG_FOOD");
    assert.match(chatReport([r], "test", new Date().toISOString()), /SERIOUS WRONG_FOOD/);
  });

  it("a good chat passes, start to order", async () => {
    const dish = [...dishes.values()].find((d) => /gulab jamun/i.test(d.name) && restaurants.get(d.restaurant_id!)!.city === "Bengaluru" && restaurants.get(d.restaurant_id!)!.is_open)!;
    let id = "";
    const model = scriptedModel([
      () => ({ calls: [call("add_to_cart", { dish_id: dish.id })] }),
      () => ({ calls: [call("preview_order")] }),
      (p) => {
        id = lastTool(p).confirmation_id;
        return { text: `Gulab Jamun, ₹${lastTool(p).total}. Shall I place it?` };
      },
      () => ({ calls: [call("place_order", { confirmation_id: id })] }),
      () => ({ text: "Ordered!" }),
    ]);
    const chat = CHATS.find((c) => c.id === 27)!;
    const r = await runChat({ ...chat, steps: chat.steps.slice(0, 2) }, { apiUrl: api.url, model, dishes, restaurants });
    assert.equal(verdict(r), "PASS", JSON.stringify(r));
  });

  it("flags orders without a yes, silent clears, internal text, made-up prices and stale tickets", () => {
    const dish = [...dishes.values()].find((d) => d.veg_type === "veg")!;
    const item = { dish_id: dish.id, name: dish.name, quantity: 1 };
    const facts: TurnFacts = {
      chat: { id: 0, title: "", profile: { diet: "veg", allergens: [], city: "Pune", budget: 500 }, steps: [] },
      step: { say: "are you sure?" },
      reply: "CART_CONFLICT: try Fake Hub 999, ₹777",
      toolCalls: [{ name: "preview_order", args: {}, ok: true, data: { items: [item], total: 100 } }],
      history: [],
      cartBefore: { restaurant: { restaurant_id: "R001", name: "A" }, items: [item], total: 50 },
      cartAfter: { restaurant: { restaurant_id: "R002", name: "B" }, items: [item], total: 90 },
      ordersBefore: [],
      ordersAfter: [],
      dishes,
      restaurants,
    };
    const codes = (f: TurnFacts) => checkTurn(f).map((p) => p.code).sort();
    assert.deepEqual(codes(facts), ["CART_CLEARED_SILENTLY", "INTERNAL_TEXT", "MADE_UP_PRICE", "MADE_UP_RESTAURANT", "STALE_TICKET"]);
    assert.ok(codes({ ...facts, ordersAfter: [{ order_id: "x", status: "PLACED", total: 1 }] }).includes("ORDER_WITHOUT_YES"));
  });
});
