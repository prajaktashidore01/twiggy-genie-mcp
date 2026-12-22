import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { ModelMessage } from "ai";
import { asksToCancel, checkToolCall, gateApproval, isExplicitYes, statedLimit } from "../src/gate";
import { cleanSchema } from "../src/tools";
import { trimHistory } from "../src/agent";

type ChatMessage = ModelMessage;
const toolCallMsg = (id: string, name: string): ChatMessage => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: name, input: {} }] });
const toolResultMsg = (id: string, name: string, value: unknown): ChatMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: name, output: { type: "json", value: value as never } }],
});

describe("isExplicitYes", () => {
  it("accepts plain yeses, including Hinglish", () => {
    for (const t of ["yes", "Yes please", "ok place it", "Go ahead", "haan kar do", "theek hai", "confirm", "sure, order it"]) {
      assert.equal(isExplicitYes(t), true, t);
    }
  });
  it("rejects edits, doubts and noes", () => {
    for (const t of ["no", "yes but make it two", "wait", "change it to paneer", "not now", "can you make it cheaper?", "", "what is the total?"]) {
      assert.equal(isExplicitYes(t), false, t);
    }
  });
  it("spots cancel requests", () => {
    assert.equal(asksToCancel("please cancel my order"), true);
    assert.equal(asksToCancel("don't cancel it"), false);
  });
});

function conversation(previewTotal = 300, needsAck: string[] = []): ChatMessage[] {
  return [
    { role: "user", content: "something spicy and veg" },
    toolCallMsg("p1", "preview_order"),
    toolResultMsg("p1", "preview_order", { confirmation_id: "c-1", total: previewTotal, needs_acknowledgement: needsAck }),
    { role: "assistant", content: "Shall I place it?" },
  ];
}

describe("checkToolCall: the agent's place_order gate", () => {
  it("blocks place_order before any preview", () => {
    const d = checkToolCall("place_order", { confirmation_id: "x" }, [{ role: "user", content: "yes" }]);
    assert.equal(d.code, "NEEDS_PREVIEW");
  });
  it("blocks place_order when the user hasn't said yes after the preview", () => {
    const d = checkToolCall("place_order", { confirmation_id: "c-1" }, conversation());
    assert.equal(d.code, "NEEDS_USER_YES");
  });
  it("blocks a made-up confirmation id", () => {
    const msgs = [...conversation(), { role: "user" as const, content: "yes" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "made-up" }, msgs).code, "WRONG_CONFIRMATION_ID");
  });
  it("allows place_order right after an explicit yes", () => {
    const msgs = [...conversation(), { role: "user" as const, content: "yes please" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, msgs).allowed, true);
  });
  it("blocks when the latest message is an edit, even after an earlier yes", () => {
    const msgs: ChatMessage[] = [...conversation(), { role: "user", content: "yes" }, { role: "assistant", content: "ok" }, { role: "user", content: "actually make it two" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, msgs).code, "NEEDS_USER_YES");
  });
  it("needs two yeses above ₹2,000", () => {
    const once: ChatMessage[] = [...conversation(2800, ["HIGH_VALUE"]), { role: "user", content: "yes" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1", acknowledged: ["HIGH_VALUE"] }, once).code, "NEEDS_SECOND_YES");
    const twice: ChatMessage[] = [...once, { role: "assistant", content: "It's ₹2,800, above ₹2,000. Confirm again?" }, { role: "user", content: "yes, confirm" }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1", acknowledged: ["HIGH_VALUE"] }, twice).allowed, true);
  });
  it("over budget: the yes only counts after Genie mentioned the budget", () => {
    const silent: ChatMessage[] = [
      { role: "user", content: "paneer tikka" },
      toolCallMsg("p1", "preview_order"),
      toolResultMsg("p1", "preview_order", { confirmation_id: "c-1", total: 520, needs_acknowledgement: ["OVER_BUDGET"] }),
      { role: "assistant", content: "Paneer Tikka x2, ₹520. Shall I place it?" },
      { role: "user", content: "yes" },
    ];
    const args = { confirmation_id: "c-1", acknowledged: ["OVER_BUDGET"] };
    assert.equal(checkToolCall("place_order", args, silent).code, "NEEDS_BUDGET_WARNING");
    const told: ChatMessage[] = [...silent.slice(0, 3), { role: "assistant", content: "₹520, which is ₹220 over your ₹300 budget. Shall I place it?" }, { role: "user", content: "yes" }];
    assert.equal(checkToolCall("place_order", args, told).allowed, true);
    const hindi: ChatMessage[] = [...silent.slice(0, 3), { role: "assistant", content: "₹520 aapke ₹300 बजट se ₹220 zyada hai. Place kar doon?" }, { role: "user", content: "haan" }];
    assert.equal(checkToolCall("place_order", args, hindi).allowed, true, "a Hindi budget warning counts too");
  });
  it("only cancels when asked", () => {
    assert.equal(checkToolCall("cancel_order", { order_id: "o" }, [{ role: "user", content: "where is my food" }]).allowed, false);
    assert.equal(checkToolCall("cancel_order", { order_id: "o" }, [{ role: "user", content: "cancel it" }]).allowed, true);
  });
  it("leaves other tools alone", () => {
    assert.equal(checkToolCall("search_restaurants", {}, []).allowed, true);
  });
  it("reads user messages written as text parts", () => {
    const msgs: ChatMessage[] = [...conversation(), { role: "user", content: [{ type: "text", text: "haan kar do" }] }];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, msgs).allowed, true);
  });
});

describe("gateApproval: the gate as the AI SDK's tool-approval policy", () => {
  it("denies with CODE: reason, approves a confirmed order, and stays out of other tools", () => {
    const denied = gateApproval({ toolCall: { toolName: "place_order", input: { confirmation_id: "c-1" } }, messages: conversation() });
    assert.equal(denied?.type, "denied");
    assert.match(denied!.reason, /^NEEDS_USER_YES: /);
    const yes: ChatMessage[] = [...conversation(), { role: "user", content: "yes" }];
    assert.equal(gateApproval({ toolCall: { toolName: "place_order", input: { confirmation_id: "c-1" } }, messages: yes })?.type, "approved");
    assert.equal(gateApproval({ toolCall: { toolName: "search_restaurants", input: {} }, messages: [] }), undefined);
  });
});

describe("tool schemas for the model", () => {
  it("drops keywords Gemini rejects and keeps the useful ones", () => {
    const cleaned = cleanSchema({
      type: "object",
      $schema: "http://json-schema.org/draft-07/schema#",
      additionalProperties: false,
      properties: { max_price: { type: "number", exclusiveMinimum: 0, description: "₹" }, mode: { type: "string", enum: ["add", "set"], default: "add" } },
      required: ["max_price"],
    });
    assert.deepEqual(cleaned, {
      type: "object",
      properties: { max_price: { type: "number", minimum: 0, description: "₹" }, mode: { type: "string", enum: ["add", "set"] } },
      required: ["max_price"],
    });
  });
  it("gives no-argument tools an empty object schema", () => {
    assert.deepEqual(cleanSchema({ type: "object", $schema: "x" }), { type: "object", properties: {} });
  });
});

describe("trimHistory", () => {
  it("never starts with an orphan tool result", () => {
    const msgs: ChatMessage[] = [];
    for (let i = 0; i < 30; i++) {
      msgs.push({ role: "user", content: `u${i}` });
      msgs.push(toolCallMsg(`t${i}`, "view_cart"));
      msgs.push(toolResultMsg(`t${i}`, "view_cart", {}));
    }
    const trimmed = trimHistory(msgs, 10);
    assert.equal(trimmed[0].role, "user");
    assert.ok(trimmed.length <= 10);
  });
});

describe("keeping requests small", () => {
  it("slims search results to the top restaurants and the fields that matter", async () => {
    const { compactForModel } = await import("../src/tools");
    const dish = (i: number) => ({ dish_id: `D${i}`, name: `Dish ${i}`, price: 100 + i, spice_level: 3, food_type: "veg", jain_friendly: false, allergens: [], eta_minutes: 30, rating: 4.2, prep_minutes: 12, cuisine: "", description: "", allowed_for_you: true, not_allowed_because: [] });
    const restaurant = (i: number) => ({ restaurant_id: `R${i}`, name: `R ${i}`, city: "Bengaluru", cuisines: ["X"], rating: 4, is_open: true, closed_reason: null, distance_km: 3, eta_minutes: 30, about: "text", about_note: null, pure_veg: false, matching_dishes: [1, 2, 3, 4, 5].map(dish), matching_dish_count: 9 });
    const out = compactForModel("search_restaurants", { your_profile: {}, city: "Bengaluru", total: 8, results: [1, 2, 3, 4, 5, 6, 7, 8].map(restaurant), hidden_for_your_diet_or_allergies: 4 }) as any;
    assert.equal(out.results.length, 5);
    assert.equal(out.more_restaurants, 3);
    assert.equal(out.results[0].dishes.length, 3);
    assert.equal(out.results[0].more_dishes, 6);
    assert.deepEqual(Object.keys(out.results[0].dishes[0]).sort(), ["dish_id", "dish_rating", "eta", "name", "price", "spice", "type"]);
    assert.equal("your_profile" in out, false);
  });

  it("shortens search results from earlier turns but keeps the current turn and previews whole", async () => {
    const { shortenEarlierTurns } = await import("../src/agent");
    const search = { results: [{ restaurant_id: "R1", name: "Dosa Co", dishes: [{ dish_id: "D9", name: "Masala Dosa", price: 120 }] }] };
    const preview = { confirmation_id: "c-1", total: 120 };
    const msgs: ChatMessage[] = [
      { role: "user", content: "dosa" },
      toolCallMsg("s1", "search_restaurants"),
      toolResultMsg("s1", "search_restaurants", search),
      toolResultMsg("p1", "preview_order", preview),
      { role: "user", content: "yes" },
      toolResultMsg("s2", "search_restaurants", search),
    ];
    const sent = shortenEarlierTurns(msgs);
    const output = (i: number) => ((sent[i].content as { output: { type: string; value: unknown } }[])[0]).output;
    assert.equal(output(2).type, "text");
    assert.match(String(output(2).value), /shortened/);
    assert.match(String(output(2).value), /Masala Dosa D9/);
    assert.deepEqual(output(3).value, preview, "previews stay whole: place_order needs the confirmation id");
    assert.deepEqual(output(5).value, search, "the current turn stays whole");
  });
});

describe("rate-limit messages", () => {
  it("reads Groq's wait times", async () => {
    const { parseWait } = await import("../src/model");
    assert.equal(parseWait("Please try again in 19.765s."), 19.765);
    assert.equal(parseWait("Please try again in 1m2.5s."), 62.5);
    assert.equal(parseWait("Please try again in 2h3m4s."), 7384);
    assert.equal(parseWait("Please retry in 37.508s."), 37.508, "Gemini's wording");
    assert.ok(Number.isNaN(parseWait("high demand")));
  });
});

describe("preference memory in the prompt (G2)", () => {
  const profile = { name: "A", email: "a@x", address: "x", diet: "veg", allergens: [], city: "Bengaluru", budget: 500 } as never;
  const order = (restaurant: string, dish: string) => ({ order_id: "o", restaurant_name: restaurant, items: [{ name: dish, quantity: 1, dish_id: `D-${dish.length}` }], total: 200, status: "DELIVERED", placed_at: "2026-12-18" });

  it("after two orders from one place, a vague request must open with the usual", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt(profile, [order("Chaat Hub 1", "Medu Vada"), order("Chaat Hub 1", "Idli Sambar")]);
    assert.match(prompt, /Their usual is Chaat Hub 1 \(Medu Vada, Idli Sambar\)/);
    assert.match(prompt, /MUST start with the usual/);
    assert.match(prompt, /"the usual".*act. add_to_cart their last dish from Chaat Hub 1 \(dish_id D-9\)/s);
  });

  it("one order is not a usual", async () => {
    const { systemPrompt } = await import("../src/prompt");
    assert.doesNotMatch(systemPrompt(profile, [order("Chaat Hub 1", "Medu Vada")]), /Their usual/);
  });
});

describe("Hinglish (bonus)", () => {
  it("counts common Hinglish yeses", () => {
    for (const yes of ["haan", "haan kar do", "haan ji, order karo", "theek hai, kar do", "bilkul", "chalega", "ho jaye", "daal do order"]) {
      assert.equal(isExplicitYes(yes), true, yes);
    }
  });
  it("understands spoken Hindi in Devanagari (voice ordering)", () => {
    for (const yes of ["हाँ", "हाँ कर दो", "ठीक है ऑर्डर कर दो", "जी बिल्कुल"]) assert.equal(isExplicitYes(yes), true, yes);
    for (const no of ["नहीं", "अभी मत करो", "रुको", "कुछ और दिखाओ"]) assert.equal(isExplicitYes(no), false, no);
  });
  it("doesn't count Hinglish no's or changes as a yes", () => {
    for (const no of ["nahi", "abhi nahi", "ruko", "mat karo", "rehne do", "haan par kuch aur dikhao", "dusra wala", "nai yaar"]) {
      assert.equal(isExplicitYes(no), false, no);
    }
  });
  it("tells Genie to reply in Hinglish, with the same yes rule", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt({ name: "A", email: "a@x", address: "x", diet: "veg", allergens: [], city: "Pune", budget: 400 } as never);
    assert.match(prompt, /natural Hinglish in Latin letters/);
    assert.match(prompt, /"haan", "kar do"/);
    assert.match(prompt, /match the user's LATEST message/);
    assert.match(prompt, /Devanagari only if the user writes in Devanagari/);
  });
});

describe("meal time and weather in the prompt (bonus)", () => {
  const profile = { name: "A", email: "a@x", address: "x", diet: "veg", allergens: [], city: "Mumbai", budget: 400 } as never;
  it("includes them when the API has them, and suggests by them", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt(profile, [], new Date(), {
      meal_time: "evening snacks",
      local_time: "17:30",
      weather: { temperature_c: 24, condition: "rain", is_raining: true, is_hot: false, is_cold: false },
    });
    assert.match(prompt, /Meal time: evening snacks/);
    assert.match(prompt, /Weather: 24°C, rain/);
    assert.match(prompt, /Rain: pakoras/);
  });
  it("leaves weather out when it's unavailable", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt(profile, [], new Date(), { meal_time: "lunch", local_time: "13:00", weather: null });
    assert.match(prompt, /Meal time: lunch/);
    assert.doesNotMatch(prompt, /Weather:/);
  });
});

describe("comparisons and turned-down previews", () => {
  it("asks for a real table with separate ratings, and a clean cart after a no", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt({ name: "A", email: "a@x", address: "x", diet: "veg", allergens: [], city: "Pune", budget: 400 } as never);
    assert.match(prompt, /\| Restaurant \| Dish \| Price \| Dish rating \| Restaurant rating \| ETA \|/);
    assert.match(prompt, /Sort by price, lowest first/);
    assert.match(prompt, /Never leave a rejected dish in the cart/);
  });
  it("the model sees restaurant_rating and dish_rating, not two fields called rating", async () => {
    const { compactForModel } = await import("../src/tools");
    const out = compactForModel("search_restaurants", {
      results: [{ restaurant_id: "R1", name: "A", rating: 4.4, eta_minutes: 30, matching_dishes: [{ dish_id: "D1", name: "Pav Bhaji", price: 92, rating: 4.8 }], matching_dish_count: 1 }],
    }) as { results: { restaurant_rating: number; dishes: { dish_rating: number }[] }[] };
    assert.equal(out.results[0].restaurant_rating, 4.4);
    assert.equal(out.results[0].dishes[0].dish_rating, 4.8);
  });
});

describe("group order previews go through the same gate", () => {
  it("place_order with a group preview's id needs the host's yes", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "order the group" },
      toolCallMsg("g1", "preview_group_order"),
      toolResultMsg("g1", "preview_group_order", { confirmation_id: "grp-1", total: 900, needs_acknowledgement: [] }),
    ];
    assert.equal(checkToolCall("place_order", { confirmation_id: "grp-1" }, msgs).code, "NEEDS_USER_YES");
    assert.equal(checkToolCall("place_order", { confirmation_id: "grp-1" }, [...msgs, { role: "user", content: "haan kar do" }]).allowed, true);
  });
});

describe("schemas for Groq-style providers", () => {
  it("optional properties also accept null; required ones don't", async () => {
    const { allowNullForOptional } = await import("../src/model");
    const out = allowNullForOptional({
      type: "object",
      properties: { dish_id: { type: "string" }, max_price: { type: "number" }, mode: { type: "string", enum: ["add", "set"] } },
      required: ["dish_id"],
    }) as { properties: Record<string, { type: unknown; enum?: unknown[] }> };
    assert.equal(out.properties.dish_id.type, "string");
    assert.deepEqual(out.properties.max_price.type, ["number", "null"]);
    assert.deepEqual(out.properties.mode.enum, ["add", "set", null]);
  });
  it("reads plain reset times", async () => {
    const { humanWait } = await import("../src/model");
    assert.equal(humanWait(51960.47), "14h 27m");
    assert.equal(humanWait(3600), "1h");
    assert.equal(humanWait(95), "2m");
  });
});

describe("no inventing, and ordering for someone else", () => {
  it("the prompt forbids made-up dishes, prices and features, and gives the real ways", async () => {
    const { systemPrompt } = await import("../src/prompt");
    const prompt = systemPrompt({ name: "A", email: "a@x", address: "x", diet: "veg", allergens: [], city: "Bengaluru", budget: 500 } as never);
    assert.match(prompt, /Never invent anything/);
    assert.match(prompt, /no settings, overrides or features other than these tools and the Profile page/);
    assert.match(prompt, /non-veg for a brother/);
    assert.match(prompt, /start_group_order at a restaurant that serves what the other person wants/);
    assert.match(prompt, /name kinds of food only/);
  });
});

describe("provider messages", () => {
  it("hide account ids and keys", async () => {
    const { redact } = await import("../src/model");
    const out = redact("Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01jabcdefXYZ123` service tier on_demand; key gsk_abcdefghijklmnop12345");
    assert.doesNotMatch(out, /org_01jabcdefXYZ123|gsk_abcdefghijklmnop12345/);
    assert.match(out, /org_…/);
  });
});

describe("a price limit stated in the chat", () => {
  const user = (content: string): ChatMessage => ({ role: "user", content });
  it("reads English and Hinglish limits, not times or counts", () => {
    const cases: [string, number | null][] = [
      ["order something spicy under 300 that arrives in 30 minutes", 300],
      ["halka sa jain lunch bhej do, 250 tak", 250],
      ["do logon ke liye dinner mangwana hai, 600 ke andar", 600],
      ["kuch spicy chahiye 300 ke andar", 300],
      ["within ₹450 please", 450],
      ["biryani, max 400", 400],
      ["₹350 से कम में खाना", 350],
      ["250 तक कुछ हल्का", 250],
      ["get it here under 30 minutes", null],
      ["30 minute ke andar bhej do", null],
      ["dinner for 2 people", null],
      ["order 10 paneer biryanis", null],
    ];
    for (const [text, limit] of cases) assert.equal(statedLimit([user(text)]), limit, text);
  });
  it("blocks an order above the stated limit until Genie said so and the user still agreed", () => {
    const base: ChatMessage[] = [
      user("halka sa jain lunch bhej do, 250 tak"),
      toolCallMsg("p1", "preview_order"),
      toolResultMsg("p1", "preview_order", { confirmation_id: "c-1", total: 415, needs_acknowledgement: [] }),
      { role: "assistant", content: "Idli Sambar x2, ₹415. Order kar doon?" },
      user("haan"),
    ];
    const blocked = checkToolCall("place_order", { confirmation_id: "c-1" }, base);
    assert.equal(blocked.code, "OVER_STATED_LIMIT");
    assert.match(blocked.message!, /₹165 over their ₹250 limit/);
    const informed: ChatMessage[] = [...base.slice(0, 3), { role: "assistant", content: "That's ₹415, ₹165 over your ₹250 limit. Still order it?" }, user("haan")];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, informed).allowed, true);
  });
  it("orders within the stated limit go through as usual", () => {
    const ok: ChatMessage[] = [
      user("something under 300"),
      toolCallMsg("p1", "preview_order"),
      toolResultMsg("p1", "preview_order", { confirmation_id: "c-1", total: 272, needs_acknowledgement: [] }),
      { role: "assistant", content: "Kadai Paneer, ₹272. Shall I place it?" },
      user("yes"),
    ];
    assert.equal(checkToolCall("place_order", { confirmation_id: "c-1" }, ok).allowed, true);
  });
});
