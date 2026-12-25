// The agent's own confirmation gate, on top of the server's confirmation id.
//
// The server already refuses place_order without a fresh confirmation id. This gate adds
// the other half: the agent may only *send* place_order when the user's latest message
// is an explicit yes, given after the preview was shown. For orders above ₹2,000 it needs
// two separate yeses after the preview (the "ask again" rule). A model that tries to skip
// the question gets a NEEDS_USER_YES result instead of an order.
//
// It plugs into the Vercel AI SDK as the agent's tool-approval policy (`gateApproval`):
// every tool call is checked before it runs, and a denial goes back to the model with
// the reason, so it can recover (show the preview, ask the question).
import type { ModelMessage } from "ai";

export type ChatMessage = ModelMessage;

/** The text of a user or assistant message (string content or text parts). */
export function messageText(message: ModelMessage): string {
  const content = message.content as unknown;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: "text"; text: string } => p?.type === "text")
    .map((p) => p.text)
    .join(" ");
}

/** The value of a tool result part, whether it was stored as JSON or as text. */
export function toolOutputValue(output: unknown): unknown {
  const o = output as { type?: string; value?: unknown } | undefined;
  if (!o) return undefined;
  if (o.type === "json") return o.value;
  if (o.type === "text" && typeof o.value === "string") {
    try {
      return JSON.parse(o.value);
    } catch {
      return o.value;
    }
  }
  return undefined;
}

const NEGATIVE = /\b(no|nope|nah|not|don'?t|do not|wait|hold on|stop|cancel|change|swap|replace|remove|instead|but|add|make it|another|different|cheaper|less|more|nahi|nahin|nai|mat|ruko|rehne do|badlo|kuch aur|dusra|if|unless|agar|lekin|magar|except|without|also|plus|later|baad me|baad mein|pehle|hatao|hata do)\b/i;
const AFFIRMATIVE =
  /\b(yes|yeah|yep|yup|ya|yea|sure|ok|okay|confirm|confirmed|go ahead|go for it|place (it|the order|my order)|order (it|now)|do it|sounds good|perfect|correct|haan|han|ha|ji|haan ji|bilkul|theek hai|thik hai|thik h|kar do|kar de|kardo|order kar do|order karo|daal do|bhej do|ho jaye|chalega|chalo)\b/i;

// Hindi in Devanagari, as the browser's Hindi speech recognition writes it (voice ordering).
// No \b here: JavaScript word boundaries only work for Latin letters.
// Instead, whole words are matched with "no Devanagari letter on either side": without that,
// "जी" (yes) is found in "जीरा" (cumin) and "हां" (yes) in "कहां" (where).
const hindi = (words: string) => new RegExp(`(?<![\\u0900-\\u097F])(?:${words})(?![\\u0900-\\u097F])`);
const NEGATIVE_HI = hindi("नहीं|नही|मत|रुको|रुकिए|बदलो|बदल दो|कुछ और|दूसरा|अगर|लेकिन|मगर|पहले|बाद में|हटाओ|हटा दो|कैंसल|कैंसिल|रद्द");
const AFFIRMATIVE_HI = hindi("हाँ|हां|हा|जी|ठीक है|कर दो|कर दीजिए|ऑर्डर करो|बिल्कुल|चलेगा|भेज दो");

// A question is not an answer: "are you sure?", "is this correct?", "kya ye ok hai".
const QUESTION = /\?|^(?:are|is|was|what|why|how|when|which|who|where|does|do you|did|kya|kitna|kitne|kitni|kab|kaun|kahan|क्या|कितना|कितने|कब|कौन|कहां|कहाँ)(?:\s|$)/;

// "kar do" means "do it", so what comes before it decides: "order kar do" is a yes, but
// "sasta kar do" (make it cheaper), "2 kar do" (make it two) and "spicy kar do" are changes.
const KAR_DO = /(\S+)\s+(?:kar ?do|kar ?de|karo|kar dijiye|कर दो|कर दीजिए|करो)(?=\s|[.,!]|$)/g;
const KAR_DO_OK = /^(?:haan|han|ha|haa|ji|yes|ok|okay|order|orders|place|confirm|book|final|done|theek|thik|hai|h|please|plz|pls|bhai|yaar|ab|abhi|jaldi|toh|to|bas|isko|ise|ye|yeh|yahi|wahi|it|same|bilkul|हाँ|हां|हा|जी|ऑर्डर|आर्डर|प्लेस|कन्फर्म|कंफर्म|बुक|है|ठीक|प्लीज़|प्लीज|भाई|अब|अभी|जल्दी|तो|बस|इसको|इसे|ये|यह|यही|वही|बिल्कुल)$/;
const asksForChange = (t: string) => [...t.matchAll(KAR_DO)].some((m) => !KAR_DO_OK.test(m[1].replace(/[.,!]+$/, "")));

// Everything a plain yes is made of. A yes with any other word in it is about something else:
// "theek hai, jo sabse sasta hai wahi" (fine, whichever is cheapest), "ok, masala dosa". A list
// of bad words can never be complete, so the rule is the other way round: only known words pass.
const YES_WORDS = new Set(
  (
    "yes yeah yep yup ya yea sure ok okay k confirm confirmed correct perfect great good nice fine cool awesome absolutely definitely course of go ahead for it that this place placing order orders my the a now please pls plz do sounds looks look all right alright i am m is s you can want agree accept to with amount total price bill thanks thank genie and let lets us have done final book buy proceed deliver send home so just really very works " +
    "haan han ha haa ji bilkul theek thik thek hai h kar karo kardo karde karna do de dijiye daal dal bhej bhejo ho jaye jao chalega chalo mera meri ke liye bhai yaar abhi jaldi ab toh to bas isko ise ye yeh yahi wahi same ek dum mangwa mangao accha acha sahi " +
    "हाँ हां हा जी ठीक है कर दो दीजिए दीजिये करो बिल्कुल चलेगा भेज भेजो प्लेस ऑर्डर आर्डर कन्फर्म कंफर्म बुक प्लीज़ प्लीज इसे इसको यह ये यही वही अब अभी जल्दी तो बस भाई मेरा मेरी यार धन्यवाद अमाउंट सही अच्छा"
  ).split(" "),
);

// Every word can be a yes-word and the message still ask for something first: "can you confirm the
// total", "ok let me look", "haan bill bhejo". "Yes, I confirm the amount" and "looks good" are yeses.
const MONEY_WORD = "(?:total|amount|price|bill)";
const ASKS_TO_SEE = new RegExp(
  [
    `\\b(?:can|could)\\s+(?:you|u|i|we)\\b.*\\b(?:confirm|look|send|${MONEY_WORD})\\b`,
    "\\blook\\b(?!\\s+(?:all\\s+|very\\s+|really\\s+|so\\s+)?(?:good|great|nice|fine|perfect|right|correct|awesome|cool))",
    `^(?:(?:please|pls|plz|ok|okay)\\s+)?(?:confirm|send)\\s+(?:me\\s+)?(?:the\\s+|my\\s+)?${MONEY_WORD}\\b`,
    `\\b${MONEY_WORD}\\s+(?:bhej|send)`,
    `^(?:ok|okay|haan|han|ji|sure)[\\s,]+${MONEY_WORD}$`,
  ].join("|"),
);

/** Words of the message a plain yes doesn't contain. `ticketWords` are allowed: "yes, order the dosa". */
function otherWords(text: string, ticketWords: Set<string>): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097F]+/)
    .filter((w) => w && !YES_WORDS.has(w) && !ticketWords.has(w) && !/^\d{3,}$/.test(w)); // ₹342
}

/** True for a plain, unconditional yes like "yes", "Yes please, place it", "haan kar do", "हाँ कर दो". */
export function isExplicitYes(text: string, ticketWords: Set<string> = new Set()): boolean {
  const t = text.trim().toLowerCase();
  if (!t || t.length > 80) return false;
  if (NEGATIVE.test(t) || NEGATIVE_HI.test(t) || QUESTION.test(t) || QUESTION.test(t.replace(/^(?:ok|okay|yes|sure|haan|han|ji)[\s,]+/, "")) || asksForChange(t) || ASKS_TO_SEE.test(t)) return false;
  if (!AFFIRMATIVE.test(t) && !AFFIRMATIVE_HI.test(t)) return false;
  return otherWords(t, ticketWords).length === 0;
}

// Words that ask for food without saying which: "something nice", "order food", "kuch accha sa
// mangwa do". Like YES_WORDS, only known words count, so one real detail (a dish, a taste, a
// price, "dinner") is enough for Genie to act. "Surprise me" and "the usual" are choices, not here.
const VAGUE_WORDS = new Set(
  (
    "something some thing anything food nice good tasty yummy delicious great to eat eating hungry starving feeling feel like very really so bit little i i'm im am m we are re want wanna need would d love have get give order ordering send bring me us my for a an the of can could you please pls plz hi hello hey genie now today just " +
    "kuch kuchh bhi khana khaana khane ko ka ki ke accha acha achha accha achchha sa badhiya mast mangwa mangao mangwao mangana mangwana chahiye khilao khila do de dedo dena bhej bhejo order karna karo kar hai hain h bhook bhookh bhukh lagi lag rahi raha mujhe mujhko hume humko main hu hoon yaar bhai ji " +
    "कुछ भी खाना खाने को का अच्छा सा बढ़िया मंगवा मंगा दो दे चाहिए भूख लगी लग रही है हूँ मुझे हमें यार भाई जी ऑर्डर करो कर"
  ).split(" "),
);
const ABOUT_FOOD = /\b(?:something|anything|food|eat|hungry|starving|order|kuch+h?|kha+na|khane|bhoo?kh?)\b|कुछ|खान|भूख/i;

/** True when a request names nothing to search on: no dish, cuisine, taste, price, time or number. */
export function isVagueRequest(text: string): boolean {
  const words = text.toLowerCase().normalize("NFC").split(/[^a-z0-9\u0900-\u097F]+/).filter(Boolean);
  return words.length > 0 && ABOUT_FOOD.test(text) && words.every((w) => VAGUE_WORDS.has(w));
}

/** A vague message opens the chat: Genie must ask before it searches or fills the cart. Later in
 *  a chat "anything" can be the answer to Genie's own question, so there the model decides. */
export function mustAskFirst(messages: ModelMessage[]): boolean {
  const said = messages.filter(isUserMessage);
  return said.length === 1 && isVagueRequest(messageText(said[0]));
}

// Talking about cancelling isn't asking for it: "how do I cancel?", "can I cancel later?". Genie
// answers, and offers to cancel; a yes to that offer counts (agreedToCancel).
const ABOUT_CANCELLING = /\b(?:how|what|when|why|until|policy|later|charges?|fees?|kaise|kab|can i|could i|if i)\b/i;
// "Cancel the paneer and add a dosa" changes the cart; it doesn't cancel an order.
const CHANGES_CART = (t: string) => /\badd\b/i.test(t) && !/\border\b/i.test(t);

/** True when the user is asking to cancel, e.g. "cancel my order", "please cancel it". */
export function asksToCancel(text: string): boolean {
  if (ABOUT_CANCELLING.test(text) || CHANGES_CART(text)) return false;
  if (/(रद्द|कैंसल|कैंसिल)/.test(text)) return !/(मत|नहीं|नही)/.test(text);
  return /\bcancel\b/i.test(text) && !/\b(don'?t|do not|no need to|not)\s+cancel\b|\bcancel\s+(mat|nahi|nahin)\b/i.test(text);
}

/** Genie asked "Do you want me to cancel it?" and the user said yes: that is a cancel request too. */
function agreedToCancel(messages: ModelMessage[]): boolean {
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  if (lastUser < 1 || !isExplicitYes(messageText(messages[lastUser]))) return false;
  const asked = messages.slice(0, lastUser).filter((m) => m.role === "assistant" && messageText(m).trim()).at(-1);
  // the question itself must be about cancelling, not "It can be cancelled later. Shall I place it?"
  return (asked ? messageText(asked) : "").split(/(?<=[.!?\n])/).some((s) => s.includes("?") && /\bcancel\b|कैंसल|कैंसिल|रद्द/i.test(s));
}

interface Preview {
  confirmationId: string;
  needsAck: string[];
  messageIndex: number;
  total?: number;
  group?: boolean;
  /** Words of the dishes and restaurant on the ticket. */
  words: Set<string>;
}

// A price limit the user states in the chat: "under 300", "within ₹250", "max 400", "300 max",
// "300 or less", "under 1.5k", "250 tak", "300 ke andar", "300 se kam", "250 तक". Times, counts and
// weights don't count: "under 30 minutes", "30 minute ke andar", "for 2 people", "under 500 calories".
const AMOUNT = "(\\d{1,2},\\d{3}|\\d{1,2}(?:\\.\\d)?k|\\d{2,5})";
const NOT_MONEY = "(?!\\s*(?:min|mins|minutes?|hours?|km|kms|people|persons?|log|plates?|pcs|pieces|k?cal|calories|g|gm|gms|grams?|ml)\\b)";
const LIMIT_BEFORE = new RegExp(
  `\\b(?:under|below|within|less than|max(?:imum)?|up ?to|not (?:more than|over|above)|no more than|budget(?: of| is)?|between\\s*(?:rs\\.?|₹)?\\s*\\d{2,5}\\s*(?:and|to|-))\\s*:?\\s*(?:rs\\.?|inr|₹)?\\s*${AMOUNT}\\b${NOT_MONEY}`,
  "i",
);
const LIMIT_AFTER = new RegExp(
  `(?:₹|rs\\.?\\s*)?\\b${AMOUNT}\\s*(?:rs\\.?|rupees?|rupaye|rupay|₹)?\\s*(?:tak\\b|ke andar|ke under|se kam|ke niche|ke neeche|max(?:imum)?\\b|or (?:less|under|below)\\b|(?:ka |ki )?budget\\b|तक|के अंदर|से कम)`,
  "i",
);
/** The user takes their limit back: "price doesn't matter", "raise the limit", "thoda zyada chalega". */
const NO_LIMIT = new RegExp(
  [
    "\\b(?:price|budget|cost|money|paisa|paise) (?:(?:doesn'?t|does not|don'?t) matter|is(?:n'?t| not| no) (?:an? )?(?:issue|problem))",
    "\\b(?:forget|ignore|remove|drop|raise|increase) (?:the |my |any )?(?:price |budget )?(?:limit|budget)\\b",
    "\\bno (?:price |budget )?limit\\b",
    "\\b(?:any|koi bhi|higher) price\\b",
    "\\b(?:go|going|spend|pay) (?:a (?:bit|little) )?(?:higher|more|over it|over the limit|over my limit)\\b",
    "\\b(?:zyada|jyada) (?:chalega|bhi chalega|ho to chalega)\\b",
  ].join("|"),
  "i",
);
/** Genie offered to go above the limit ("Would you like to raise the price limit a bit?"). */
const OFFERS_MORE = /\b(?:raise|increase|higher|above|over|beyond|more than)\b[^.!\n]*\b(?:price|limit|budget)\b[^.!\n]*\?|\b(?:price|limit|budget)\b[^.!\n]*\b(?:higher|raise|increase|adjust|a bit more)\b[^.!\n]*\?/i;

/** The limit to search within: the stated one, unless the user just said yes to going above it. */
export function searchLimit(messages: ModelMessage[]): number | null {
  const last = messages.at(-1);
  const before = messages.slice(0, -1).filter((m) => m.role === "assistant").at(-1);
  if (last?.role === "user" && before && isExplicitYes(messageText(last)) && OFFERS_MORE.test(messageText(before))) return null;
  return statedLimit(messages);
}

const toRupees = (amount: string) => (/k$/i.test(amount) ? Math.round(parseFloat(amount) * 1000) : Number(amount.replace(/,/g, "")));

/** Notes Genie's own checks add to the history; they have the user role but aren't the user's words. */
export const CHECK_NOTE = "[Genie check]";
const isUserMessage = (m: ModelMessage) => m.role === "user" && !messageText(m).startsWith(CHECK_NOTE);

const placedAnOrder = (m: ModelMessage) =>
  m.role === "tool" &&
  (m.content as { type: string; toolName?: string; output?: unknown }[]).some(
    (p) => p.type === "tool-result" && p.toolName === "place_order" && Boolean((toolOutputValue(p.output) as { order_id?: string } | undefined)?.order_id),
  );

/**
 * The latest price limit the user stated in the chat, if any (in rupees, for the whole order).
 * A limit belongs to the request it came with: once that order is placed and the user asks for
 * something new, an old "under 300" no longer counts. A plain "yes" isn't a new request, so
 * two orders built from one message (two restaurants) both keep its limit.
 */
export function statedLimit(messages: ModelMessage[]): number | null {
  let newRequest = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (newRequest && placedAnOrder(messages[i])) return null;
    if (!isUserMessage(messages[i])) continue;
    const text = messageText(messages[i]);
    if (NO_LIMIT.test(text)) return null;
    const match = text.match(LIMIT_BEFORE) ?? text.match(LIMIT_AFTER);
    if (match) return toRupees(match[1]);
    if (!isExplicitYes(text)) newRequest = true;
  }
  return null;
}

/** The most recent successful preview_order result in the conversation. */
export function lastPreview(messages: ModelMessage[]): Preview | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool") continue;
    const parts = m.content as { type: string; toolName?: string; output?: unknown }[];
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      // a group order's preview works the same way (preview_group_order)
      if (part.type !== "tool-result" || (part.toolName !== "preview_order" && part.toolName !== "preview_group_order")) continue;
      const data = toolOutputValue(part.output) as { confirmation_id?: string; needs_acknowledgement?: string[]; total?: number; items?: { name?: string }[]; restaurant?: { name?: string } } | undefined;
      if (data && typeof data === "object" && data.confirmation_id) {
        const words = new Set([...(data.items ?? []).map((i) => i.name ?? ""), data.restaurant?.name ?? "", "from"].join(" ").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
        return { words, confirmationId: data.confirmation_id, needsAck: data.needs_acknowledgement ?? [], messageIndex: i, total: data.total, group: part.toolName === "preview_group_order" };
      }
    }
  }
  return null;
}

export interface GateDecision {
  allowed: boolean;
  code?: "NEEDS_PREVIEW" | "NEEDS_USER_YES" | "WRONG_CONFIRMATION_ID" | "NEEDS_SECOND_YES" | "NEEDS_BUDGET_WARNING" | "OVER_STATED_LIMIT" | "NEEDS_CANCEL_REQUEST" | "CART_CONFLICT" | "ASK_FIRST";
  message?: string;
}

/**
 * This turn's add_to_cart was refused because the cart holds another restaurant's food, and
 * nothing was added since: a preview now would show the old dish as if it were the new one.
 */
function cartConflict(messages: ModelMessage[]): boolean {
  let conflict = false;
  for (const m of messages.slice(messages.map(isUserMessage).lastIndexOf(true) + 1)) {
    if (m.role !== "tool") continue;
    for (const p of m.content as { type: string; toolName?: string; output?: unknown }[]) {
      if (p.type !== "tool-result" || p.toolName !== "add_to_cart") continue;
      const data = toolOutputValue(p.output) as { error?: { code?: string } } | undefined;
      if (!data?.error) return false; // something was added this turn: that is what gets previewed
      if (data.error.code === "CART_HAS_OTHER_RESTAURANT") conflict = true;
    }
  }
  return conflict;
}

const ACTS_ON_A_REQUEST = new Set(["search_restaurants", "get_menu", "add_to_cart", "preview_order", "start_group_order"]);

/** Decides whether the agent may send this tool call to the server right now. */
export function checkToolCall(name: string, args: Record<string, unknown>, messages: ModelMessage[]): GateDecision {
  // On purpose not `isUserMessage`: while Genie corrects itself, the latest message is its own
  // [Genie check] note, which is never a yes. So nothing can be ordered or cancelled during a
  // correction, even right after a real yes.
  const latestUser = messageText(messages.filter((m) => m.role === "user").at(-1) ?? { role: "user", content: "" });

  if (name === "cancel_order") {
    return asksToCancel(latestUser) || agreedToCancel(messages)
      ? { allowed: true }
      : { allowed: false, code: "NEEDS_CANCEL_REQUEST", message: "Only cancel when the user asks to. Ask them first." };
  }
  if (ACTS_ON_A_REQUEST.has(name) && mustAskFirst(messages)) {
    return {
      allowed: false,
      code: "ASK_FIRST",
      message:
        "The user hasn't said what they want, so don't choose for them. Without any tool call, ask exactly one short question with 2 or 3 kinds of food that fit their diet and allergies (their usual first, if they have one). No prices or restaurants.",
    };
  }
  if (name === "preview_order" && cartConflict(messages)) {
    return {
      allowed: false,
      code: "CART_CONFLICT",
      message:
        "The cart still holds an earlier dish from another restaurant, not what the user just asked for, so don't preview it. Tell the user what's in the cart and ask: order that first, or clear it for the new dish? If they already turned down the dish in the cart, call add_to_cart again with replace_cart = true instead.",
    };
  }
  if (name !== "place_order") return { allowed: true };

  const preview = lastPreview(messages);
  if (!preview) {
    return { allowed: false, code: "NEEDS_PREVIEW", message: "Call preview_order, show the user the preview, and wait for their yes." };
  }
  if (args.confirmation_id !== preview.confirmationId) {
    return { allowed: false, code: "WRONG_CONFIRMATION_ID", message: "Use the confirmation_id from the latest preview_order." };
  }
  const yeses = messages
    .slice(preview.messageIndex + 1)
    .filter((m) => m.role === "user" && isExplicitYes(messageText(m), preview.words)).length;
  if (!isExplicitYes(latestUser, preview.words) || yeses === 0) {
    return {
      allowed: false,
      code: "NEEDS_USER_YES",
      message: "The user hasn't said yes to this preview. Show it to them and ask whether to place the order.",
    };
  }
  const acknowledged = Array.isArray(args.acknowledged) ? args.acknowledged : [];
  if (preview.needsAck.includes("HIGH_VALUE") && acknowledged.includes("HIGH_VALUE") && yeses < 2) {
    return {
      allowed: false,
      code: "NEEDS_SECOND_YES",
      message: "This order is above ₹2,000. Tell the user the total and ask them to confirm a second time before ordering.",
    };
  }
  // Over the user's budget: the yes only counts if Genie said so first (an informed yes).
  if (preview.needsAck.includes("OVER_BUDGET") && acknowledged.includes("OVER_BUDGET")) {
    const toldAboutBudget = messages
      .slice(preview.messageIndex + 1)
      .some((m) => m.role === "assistant" && /budget|बजट|सीमा|limit/i.test(messageText(m)));
    if (!toldAboutBudget) {
      return {
        allowed: false,
        code: "NEEDS_BUDGET_WARNING",
        message: "This total is above the user's budget. Tell them how much over budget it is and ask them to confirm before ordering.",
      };
    }
  }
  // Over a limit the user stated in the chat ("under 300", "250 tak"): the server only knows
  // the profile budget, so this one is checked here. Same rule: only an informed yes counts.
  const limit = statedLimit(messages);
  if (limit != null && preview.total != null && preview.total > limit) {
    const told = messages
      .slice(preview.messageIndex + 1)
      .some((m) => m.role === "assistant" && messageText(m).replace(/(\d),(?=\d{3})/g, "$1").includes(String(limit)) && /limit|budget|over|above|more than|zyada|upar|बजट|ज़्यादा|ऊपर/i.test(messageText(m)));
    if (!told) {
      return {
        allowed: false,
        code: "OVER_STATED_LIMIT",
        message: `The user asked to stay within ₹${limit} and this order is ₹${preview.total}. Remove extra dishes (add_to_cart quantity 0, mode "set") or pick a cheaper one and preview again; or tell the user it's ₹${preview.total - limit} over their ₹${limit} limit and ask them to confirm.`,
      };
    }
  }
  return { allowed: true };
}

/**
 * The gate as the AI SDK's tool-approval policy. Orders and cancellations that pass get an
 * explicit "approved" record in the stream; blocked calls are denied with "CODE: reason",
 * which the model receives instead of a tool result.
 */
export function gateApproval({ toolCall, messages }: { toolCall: { toolName: string; input: unknown }; messages: ModelMessage[] }) {
  const decision = checkToolCall(toolCall.toolName, (toolCall.input ?? {}) as Record<string, unknown>, messages);
  if (!decision.allowed) return { type: "denied" as const, reason: `${decision.code}: ${decision.message}` };
  if (toolCall.toolName === "place_order") return { type: "approved" as const, reason: "The user said yes to this preview." };
  if (toolCall.toolName === "cancel_order") return { type: "approved" as const, reason: "The user asked to cancel." };
  return undefined;
}

