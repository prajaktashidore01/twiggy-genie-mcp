// "Goes well with this": one add-on for the order on the ticket. Chosen by code from the real
// menu, never by the model, so it can't be invented. It is only ever a suggestion: the user taps
// it, gets a new ticket and has to say yes again.
//
// Rules: same restaurant (a cart holds one), allowed by the user's diet and allergies, in stock,
// not already in the cart, costs at most half as much again as the order, and the new total stays within
// the user's budget and any price limit they said in the chat. No drinks: no menu here sells any.
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { checkDish } from "../domain/guardrails.js";
import type { Dish, User } from "../domain/types.js";
import { viewCart } from "./cart.js";

// What goes with what, written for the menus we have: each restaurant sells one kind of food
// (desserts only at dessert places), so most pairs are within a cuisine. First match wins.
// Biryani and thali are complete meals: no suggestion is better than a silly one.
const PAIRS: { with: RegExp; add: RegExp; reason: string }[] = [
  { with: /chilli paneer|manchurian|kung pao/i, add: /noodles|fried rice/i, reason: "to have with the gravy" },
  { with: /noodles|fried rice/i, add: /chilli paneer|manchurian|kung pao/i, reason: "a gravy to go with it" },
  { with: /paneer butter|kadai paneer|dal makhani|butter chicken|rogan josh|chettinad/i, add: /jeera rice|lemon rice/i, reason: "to have with the curry" },
  { with: /jeera rice|aloo paratha/i, add: /dal makhani|paneer butter|kadai paneer|butter chicken|rogan josh/i, reason: "a curry to go with it" },
  { with: /dosa|upma|lemon rice|idli/i, add: /medu vada/i, reason: "a crisp side" },
  { with: /medu vada/i, add: /idli/i, reason: "a classic pair" },
  { with: /pav bhaji|vada pav|dabeli|kathi roll/i, add: /pani puri|bhel puri/i, reason: "something light on the side" },
  { with: /pani puri|bhel puri/i, add: /vada pav|dabeli|pav bhaji/i, reason: "something filling with it" },
  { with: /khichdi|chicken bowl/i, add: /sprouts chaat|salad/i, reason: "something fresh on the side" },
  { with: /sprouts chaat|salad/i, add: /khichdi/i, reason: "something warm with it" },
  { with: /crab masala|prawn curry/i, add: /fish fry/i, reason: "a crisp side" },
];

export interface Pairing {
  dish_id: string;
  name: string;
  price: number;
  /** What the ticket would come to. */
  new_total: number;
  reason: string;
}

/** The kinds of dish that would complete this order, best first; none if the cart already has one. */
export function complements(cartNames: string[]): { match: RegExp; reason: string }[] {
  return PAIRS.filter((p) => cartNames.some((n) => p.with.test(n)) && !cartNames.some((n) => p.add.test(n))).map((p) => ({ match: p.add, reason: p.reason }));
}

export async function pairingForCart(db: Db, user: User, maxTotal?: number, now = new Date()): Promise<{ cart_total: number; pairing: Pairing | null }> {
  const cart = await viewCart(db, user, now);
  const none = { cart_total: cart.total, pairing: null };
  if (!cart.restaurant?.is_open || !cart.items.length) return none;

  // Below the second-yes amount too: an add-on shouldn't make ordering harder.
  const cap = Math.min(user.budget, maxTotal ?? Infinity, cart.total > config.highValueRupees ? Infinity : config.highValueRupees);
  const room = Math.min(cap - cart.total, Math.round(cart.total * 1.5));
  if (room <= 0) return none;

  const base = (name: string) => name.replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
  const inCart = new Set(cart.items.map((i) => base(i.name)));
  const menu = await db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id = $1 AND price <= $2", [cart.restaurant.restaurant_id, room]);
  const possible = menu.filter((d) => checkDish(d, user).allowed && !inCart.has(base(d.name)));

  for (const want of complements(cart.items.map((i) => i.name))) {
    const [best] = possible.filter((d) => want.match.test(d.name)).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.price - b.price || a.id.localeCompare(b.id));
    if (best) return { cart_total: cart.total, pairing: { dish_id: best.id, name: best.name, price: best.price, new_total: cart.total + best.price, reason: want.reason } };
  }
  return none;
}
