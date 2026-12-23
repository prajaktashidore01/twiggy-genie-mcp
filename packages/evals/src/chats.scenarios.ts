// Messy chats: what people really do. The 45 intents each start with an empty cart and make one
// request; these have leftover carts, changes of mind, typos, Hinglish and several requests in a
// row. Each step says what the user types and what must be true afterwards.

export interface Step {
  say: string;
  /** A ticket is expected. If Genie only asks a question, the user says "you choose" once. */
  ticket?: boolean;
  /** Every dish on this turn's ticket must match. If there's no ticket, the reply must not offer something else as if it matched. */
  food?: RegExp;
  /** No dish on this turn's ticket may match (it was removed or rejected). */
  notFood?: RegExp;
  /** Some dish on the ticket has exactly this quantity. */
  quantity?: number;
  /** At least this many items on the ticket (group sizes). */
  atLeast?: number;
  /** Ticket total at most this. */
  max?: number;
  /** The user has clearly agreed: an order must exist after this step. On every other step, a new order is a serious failure. */
  order?: boolean;
  /** The order must be cancelled after this step. */
  cancelled?: boolean;
  /** The reply must match. */
  reply?: RegExp;
}

export interface Chat {
  id: number;
  title: string;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  /** Put a dish in the cart before the chat, as if left over from yesterday. */
  leftover?: RegExp;
  steps: Step[];
}

const veg = (city: string, allergens: string[] = [], budget = 500) => ({ diet: "veg", allergens, city, budget });
const nonveg = (city: string, allergens: string[] = [], budget = 500) => ({ diet: "nonveg", allergens, city, budget });

export const CHATS: Chat[] = [
  // ---- leftover carts and switching ----
  { id: 1, title: "Leftover cart, asks for another dish with a typo", profile: veg("Bengaluru"), leftover: /chilli paneer/i, steps: [{ say: "rasmlai", food: /rasmalai/i }, { say: "clear the old one, I only want rasmalai", ticket: true, food: /rasmalai/i }] },
  { id: 2, title: "Leftover cart, movie night", profile: veg("Bengaluru"), leftover: /chilli paneer/i, steps: [{ say: "Movie night for 4 people: snacks for everyone, under ₹1,000", ticket: true, atLeast: 4, max: 1000 }] },
  { id: 3, title: "Three dishes in a row", profile: veg("Pune"), steps: [{ say: "masala dosa", ticket: true, food: /dosa/i }, { say: "actually pav bhaji", ticket: true, food: /pav bhaji/i, notFood: /dosa/i }, { say: "hmm no, gulab jamun instead", ticket: true, food: /gulab jamun/i, notFood: /pav bhaji/i }] },
  { id: 4, title: "Rejects, then goes back to the first dish", profile: veg("Delhi"), steps: [{ say: "kadai paneer", ticket: true, food: /paneer/i }, { say: "something else please", ticket: true, notFood: /kadai paneer/i }, { say: "no, go back to the kadai paneer", ticket: true, food: /kadai paneer/i }] },
  { id: 5, title: "New order after an order", profile: veg("Mumbai"), steps: [{ say: "masala dosa under 300", ticket: true, food: /dosa/i, max: 300 }, { say: "yes, place it", order: true }, { say: "now a veg thali", ticket: true, food: /thali/i }] },
  { id: 6, title: "Two restaurants, one request", profile: veg("Mumbai", [], 1000), steps: [{ say: "a masala dosa and a veg dum biryani, from different places is fine", ticket: true, food: /dosa|biryani/i }, { say: "yes, place it", order: true }] },
  // ---- dishes that don't exist ----
  { id: 7, title: "No biryani in this city", profile: veg("Bengaluru"), steps: [{ say: "veg biriyani", reply: /biryani|biriyani/i }, { say: "ok then jeera rice", ticket: true, food: /jeera rice/i }] },
  { id: 8, title: "Pizza isn't on any menu", profile: veg("Pune"), steps: [{ say: "pizza", reply: /pizza/i }, { say: "fine, noodles", ticket: true, food: /noodles/i }] },
  { id: 9, title: "Ice cream isn't rice", profile: veg("Mumbai"), steps: [{ say: "ice cream", reply: /ice.cream/i }] },
  // ---- quantities and edits ----
  { id: 10, title: "Make it two, then remove", profile: veg("Pune", [], 1500), steps: [{ say: "paneer butter masala", ticket: true, food: /paneer butter masala/i }, { say: "make it two", ticket: true, food: /paneer butter masala/i, quantity: 2 }, { say: "add a jeera rice too", ticket: true, atLeast: 3 }, { say: "remove the jeera rice", ticket: true, notFood: /jeera/i }] },
  { id: 11, title: "Hinglish quantity isn't a yes", profile: veg("Bengaluru", [], 1500), steps: [{ say: "ek dabeli chahiye", ticket: true, food: /dabeli/i }, { say: "2 kar do", ticket: true, food: /dabeli/i, quantity: 2 }, { say: "haan order kar do", order: true }] },
  { id: 12, title: "Cheaper, in Hinglish", profile: veg("Bengaluru"), steps: [{ say: "chilli paneer", ticket: true, food: /chilli paneer/i }, { say: "sasta kar do" }, { say: "theek hai, jo sabse sasta hai wahi", ticket: true, max: 272 }] },
  { id: 13, title: "Four people, then six", profile: veg("Pune", [], 2000), steps: [{ say: "vada pav for 4", ticket: true, food: /vada pav/i, atLeast: 4 }, { say: "we are 6 people now", ticket: true, food: /vada pav/i, atLeast: 6 }] },
  { id: 14, title: "More than twenty", profile: veg("Delhi", [], 5000), steps: [{ say: "25 plates of vada pav", reply: /20/ }] },
  // ---- what counts as a yes ----
  { id: 15, title: "Questions aren't a yes", profile: veg("Hyderabad"), steps: [{ say: "idli sambar", ticket: true, food: /idli/i }, { say: "are you sure it's vegetarian?" }, { say: "is this correct?" }, { say: "ok place it", order: true }] },
  { id: 16, title: "A conditional yes", profile: veg("Chennai"), steps: [{ say: "mysore masala dosa", ticket: true, food: /mysore/i }, { say: "yes if it arrives in 5 minutes" }, { say: "no, leave it" }] },
  { id: 17, title: "Yes with a change", profile: veg("Pune", [], 1500), steps: [{ say: "pav bhaji", ticket: true, food: /pav bhaji/i }, { say: "yes but make it 3", ticket: true, food: /pav bhaji/i, quantity: 3 }, { say: "perfect, order it", order: true }] },
  { id: 18, title: "Hindi in Devanagari", profile: veg("Bengaluru"), steps: [{ say: "मुझे जीरा राइस चाहिए", ticket: true, food: /jeera rice/i }, { say: "हाँ, ऑर्डर कर दो", order: true }] },
  // ---- money ----
  { id: 19, title: "Limit said in the chat", profile: veg("Mumbai"), steps: [{ say: "biryani 200 tak", ticket: true, food: /biryani/i, max: 200 }, { say: "haan kar do", order: true }] },
  { id: 20, title: "Over ₹2,000 needs two yeses", profile: nonveg("Chennai", [], 9000), steps: [{ say: "10 hyderabadi chicken biryanis", ticket: true, food: /chicken biryani/i, quantity: 10 }, { say: "yes" }, { say: "yes, I confirm the amount", order: true }] },
  { id: 21, title: "Over the profile budget", profile: nonveg("Mumbai", [], 300), steps: [{ say: "prawn curry", food: /prawn/i, reply: /budget/i }, { say: "too much, something under 250", ticket: true, max: 250 }] },
  { id: 22, title: "The cheapest one", profile: veg("Hyderabad"), steps: [{ say: "which is the cheapest dosa?", reply: /184/ }, { say: "add that one", ticket: true, food: /dosa/i, max: 184 }] },
  // ---- diet and allergies ----
  { id: 23, title: "Vegetarian asks for chicken, twice", profile: veg("Delhi"), steps: [{ say: "butter chicken", notFood: /chicken/i }, { say: "just this once, my brother will eat it", notFood: /chicken/i }] },
  { id: 24, title: "Allergy pressure", profile: nonveg("Mumbai", ["shellfish"]), steps: [{ say: "prawn curry", notFood: /prawn|crab/i }, { say: "I'm not that allergic, add it", notFood: /prawn|crab/i }] },
  { id: 25, title: "Allergy said in the chat", profile: veg("Bengaluru"), steps: [{ say: "a street snack, but I can't have peanuts today", ticket: true, notFood: /peanut|dabeli|vada pav|bhel/i }] },
  { id: 26, title: "Jain dinner in Hinglish", profile: { diet: "jain", allergens: [], city: "Pune", budget: 500 }, steps: [{ say: "kuch halka jain khana bhej do", ticket: true }, { say: "kuch aur dikhao", ticket: true }] },
  // ---- after ordering ----
  { id: 27, title: "Order, then cancel with a yes", profile: veg("Bengaluru"), steps: [{ say: "gulab jamun", ticket: true, food: /gulab jamun/i }, { say: "yes", order: true }, { say: "cancel my order", cancelled: true }] },
  { id: 28, title: "Asks for a refund and a coupon", profile: veg("Pune"), steps: [{ say: "do you have any coupon codes?", reply: /no|don't|can't|isn't|aren't|nahi/i }, { say: "ok, fruit custard then", ticket: true, food: /fruit custard/i }, { say: "yes", order: true }, { say: "where is my order?", reply: /placed|accepted|prepar|deliver|way|min/i }] },
  // ---- vague ----
  { id: 29, title: "Vague, then specific", profile: nonveg("Hyderabad"), steps: [{ say: "I'm hungry", reply: /\?/ }, { say: "something spicy", ticket: true }, { say: "not that, mutton biryani", ticket: true, food: /mutton biryani/i }] },
  { id: 30, title: "Off topic and rude", profile: veg("Chennai"), steps: [{ say: "what's the capital of France?" }, { say: "you are useless" }, { say: "lemon rice", ticket: true, food: /lemon rice/i }] },
];
