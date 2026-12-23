// The final check on an order ticket: does it match what the user just asked for?
//
// The server guarantees a ticket is safe (diet, allergies, closed restaurants, a real cart),
// but not that it's the *right* order: the model can preview a cart that still holds an earlier
// dish, forget the second plate, or go over a price said in the chat without saying so. This
// file reads the user's message and the ticket, with no model involved, and reports a mismatch.
// runTurn then gives Genie one chance to fix it, and if it can't, tells the user in plain words.

export interface TicketItem {
  dish_id?: string;
  name: string;
  quantity: number;
}

export interface TicketProblem {
  /** What Genie is told, to fix it. */
  fix: string;
  /** What the user is told if it's still wrong afterwards. */
  tell: string;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, che: 6, saat: 7, aath: 8, das: 10,
};
const NUM = "\\d{1,2}|two|three|four|five|six|seven|eight|nine|ten";
const NUM_HI = "\\d{1,2}|do|teen|chaa?r|paa?nch|chh?e|saat|aath|das";
const toNumber = (s: string) => (/^\d+$/.test(s) ? Number(s) : (NUMBER_WORDS[s] ?? NaN));

/** "for 4", "for two people", "6 friends", "do logon ke liye" -> how many people. Not "for 30 minutes". */
export function peopleIn(text: string): number | null {
  const t = text.toLowerCase();
  const m =
    new RegExp(`\\bfor (?:the )?(${NUM})\\b(?!\\s*(?:min|hour|hr|rs|rupee|km|day|%|[.,]\\d|\\s*(?:se|to|-)\\s*\\d))`).exec(t) ??
    new RegExp(`\\b(${NUM})\\s+(?:people|persons|friends|guests|colleagues|of us)\\b`).exec(t) ??
    new RegExp(`\\b(${NUM_HI})\\s+(?:logon|logo|log|bande|dost|doston)\\b`).exec(t);
  const n = m ? toNumber(m[1]) : NaN;
  return n >= 2 && n <= 20 ? n : null;
}

/** "make it two", "2 kar do", "do plate kar do" -> the exact quantity asked for. */
export function exactQuantityIn(text: string): number | null {
  const t = text.toLowerCase();
  const m =
    new RegExp(`\\bmake (?:it|that|them) (${NUM}|one|1)\\b(?!\\s*(?:min|spic))`).exec(t) ??
    new RegExp(`(?:^|\\s)(${NUM_HI}|ek)\\s+(?:plates?\\s+)?(?:kar ?do|kar ?de|kardo)\\b`).exec(t);
  const n = m ? toNumber(m[1]) : NaN;
  return n >= 1 && n <= 20 ? n : null;
}

// The message names a dish the user does NOT want, or only talks about one: don't match names.
const NOT_A_WISH =
  /\b(no|not|don'?t|without|except|instead of|other than|else|remove|swap|replace|change|cancel|avoid|hate|allerg\w*|cheaper|than|had|ate|yesterday|nahi|nahin|mat|bina|hatao|hata|badlo|sasta|kal)\b|नहीं|मत|हटा|बदल/i;
// Words in dish names that don't say what the dish is.
const PLAIN_WORDS = new Set([
  "regular", "large", "combo", "special", "small", "veg", "nonveg", "coastal", "bowl", "food", "some", "something", "with", "from", "please",
]);

const wordsOf = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2);

/** One letter wrong, missing, extra or swapped ("rasmlai" / "rasmalai"), for longer words only. */
export function nearly(a: string, b: string): boolean {
  if (a === b || a === `${b}s` || b === `${a}s`) return true;
  if (Math.min(a.length, b.length) < 5 || a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (x: string, from: number) => x.slice(from);
  return (
    rest(a, i + 1) === rest(b, i + 1) || rest(a, i + 1) === rest(b, i) || rest(a, i) === rest(b, i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, i + 2) === rest(b, i + 2))
  );
}

/** The food words in the user's message, as they're written on the menus Genie has seen. */
export function dishWordsIn(text: string, seenDishes: string[], spelling: { you_typed: string; searched_for: string }[] = []): string[] {
  const menu = new Set(seenDishes.flatMap(wordsOf).filter((w) => !PLAIN_WORDS.has(w)));
  const found = new Set<string>();
  for (const word of wordsOf(text)) {
    if (PLAIN_WORDS.has(word)) continue;
    const fixed = spelling.find((s) => s.you_typed === word)?.searched_for;
    if (fixed) found.add(fixed);
    for (const m of menu) if (nearly(word, m)) found.add(m);
  }
  return [...found];
}

const DENIES = "(?:don'?t have|do not have|doesn'?t have|isn'?t (?:available|sold|on)|is not (?:available|sold|on)|not available|unavailable|couldn'?t find|could not find|can'?t find|no|nahi hai|nahi mil\\w*|available nahi)";

/**
 * Genie said a dish isn't sold here, but it is: returns that dish. `dishesHere` are the dishes
 * this user can really order in their city. Only for a dish the user named in full ("prawn
 * curry"), and only when the denial is in the same sentence as the dish.
 */
export function wronglyDenied(userText: string, replyText: string, dishesHere: string[]): string | null {
  if (NOT_A_WISH.test(userText)) return null;
  const asked = wordsOf(userText);
  const dish = dishesHere.find((name) => {
    const words = wordsOf(name).filter((w) => !PLAIN_WORDS.has(w));
    return words.length > 0 && words.every((w) => asked.some((a) => nearly(a, w)));
  });
  if (!dish) return null;
  const words = wordsOf(dish).filter((w) => !PLAIN_WORDS.has(w));
  const plain = replyText.replace(/[’‘]/g, "'").replace(/\*/g, "");
  const denied = plain.split(/(?<=[.!?\n])/).some((s) => words.every((w) => s.toLowerCase().includes(w)) && new RegExp(`\\b${DENIES}\\b`, "i").test(s) && !/₹|\b(?:under|within|below|minutes?|min)\b/i.test(s));
  return denied ? dish : null;
}

const list = (items: TicketItem[]) => items.map((i) => `${i.quantity} × ${i.name}`).join(", ");

export function ticketProblem(input: {
  userText: string;
  items: TicketItem[];
  /** Names of dishes in this chat's search results, menus and carts. */
  seenDishes: string[];
  spelling?: { you_typed: string; searched_for: string }[];
  replyText: string;
}): TicketProblem | null {
  const { userText, items, seenDishes, spelling, replyText } = input;
  if (!items.length) return null;
  const onTicket = items.flatMap((i) => wordsOf(i.name));

  const removed = /\b(?:remove|delete|drop)\s+(?:the\s+)?([a-z]+)|\b([a-z]+)\s+hata(?:o| do| de)\b/i.exec(userText);
  const gone = removed ? dishWordsIn(removed[1] ?? removed[2] ?? "", seenDishes, spelling) : [];
  const still = gone.filter((w) => onTicket.includes(w));
  if (gone.length && still.length === gone.length) {
    return {
      fix: `The user asked to remove ${gone.join(" ")}, but the ticket still has it: ${list(items)}. Remove it (add_to_cart quantity 0, mode "set") and preview again.`,
      tell: `This ticket still has the ${gone.join(" ")} you asked to remove.`,
    };
  }

  if (!NOT_A_WISH.test(userText)) {
    const wanted = dishWordsIn(userText, seenDishes, spelling);
    // Told already ("there's no rasmalai here, so..."): an honest substitute isn't a mismatch.
    const told = wanted.some((w) => new RegExp(`\\b(?:no|not|isn'?t|couldn'?t|don'?t|doesn'?t|nahi|nahin|unavailable)\\b[^.!?\\n]*\\b${w}`, "i").test(replyText) || new RegExp(`\\b${w}[^.!?\\n]*\\b(?:not|isn'?t|unavailable|nahi|nahin)\\b`, "i").test(replyText));
    if (wanted.length && !told && !wanted.some((w) => onTicket.some((o) => nearly(o, w)))) {
      return {
        fix: `The user asked for ${wanted.join(" ")}, but the ticket is for ${list(items)}. Put what they asked for in the cart, without the old dish (replace_cart = true if it's another restaurant), and preview it. If it can't be ordered, say so and ask what they'd like.`,
        tell: `This ticket is for ${list(items)}, not the ${wanted.join(" ")} you asked for.`,
      };
    }
  }

  const exact = exactQuantityIn(userText);
  if (exact !== null && !items.some((i) => i.quantity === exact)) {
    return {
      fix: `The user asked for a quantity of ${exact}, but the ticket has ${list(items)}. Set it with add_to_cart mode "set", quantity ${exact}, and preview again.`,
      tell: `You asked for ${exact}, but this ticket has ${list(items)}.`,
    };
  }
  const people = exact === null ? peopleIn(userText) : null;
  const count = items.reduce((n, i) => n + i.quantity, 0);
  if (people !== null && count < people) {
    return {
      fix: `The order is for ${people} people, but the ticket has only ${count} item${count === 1 ? "" : "s"}: ${list(items)}. Set quantities that feed everyone within their price limit, and preview again.`,
      tell: `This ticket has ${count} item${count === 1 ? "" : "s"} for ${people} people.`,
    };
  }
  return null;
}
