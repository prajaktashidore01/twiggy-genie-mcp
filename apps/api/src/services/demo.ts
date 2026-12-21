// Demo history (G2): gives a fresh demo user two delivered orders from one restaurant, so
// Genie's preference memory ("Your usual from X?") can be seen right away. Uses the normal
// services with past times, so the orders pass every rule a real order does.
import type { Db } from "../db/client.js";
import type { User } from "../domain/types.js";
import { addToCart, clearCart } from "./cart.js";
import { searchRestaurants } from "./catalog.js";
import { getOrder, placeOrder, previewOrder } from "./orders.js";

const DAY = 24 * 60 * 60 * 1000;
// A "usual" is a meal, not a dessert or a drink: the dataset has no categories, so this
// goes by name, and by spice (sweets are 0).
const SIDE = /jamun|rasmalai|halwa|kheer|kulfi|ice cream|brownie|cake|pastry|custard|pudding|chikki|sweet|mithai|sundae|dessert|lassi|juice|shake|coffee|chai|tea\b|soda|water|mojito|lime|falooda|payasam|ladoo|barfi|jalebi|rasgulla/i;

export async function addDemoHistory(db: Db, user: User, now = new Date()): Promise<{ restaurant: string; orders: number }> {
  // A well-rated open restaurant in the user's city with dishes that fit them and their budget.
  const found = await searchRestaurants(db, user, { maxPrice: user.budget, limit: 20 }, now);
  const meals = (r: (typeof found.results)[number]) => r.matching_dishes.filter((d) => !SIDE.test(d.name) && (d.spice_level ?? 0) >= 1);
  const pick = found.results.find((r) => r.is_open && meals(r).length > 0) ?? found.results.find((r) => r.is_open && r.matching_dishes.length > 0);
  if (!pick) return { restaurant: "", orders: 0 };
  const dishes = meals(pick).length ? meals(pick) : pick.matching_dishes;

  let placed = 0;
  for (const [i, daysAgo] of [8, 3].entries()) {
    const when = new Date(now.getTime() - daysAgo * DAY);
    const dish = dishes[i % dishes.length];
    await addToCart(db, user, { dishId: dish.dish_id, quantity: 1, mode: "set", replaceCart: true }, when);
    const preview = await previewOrder(db, user, when);
    // The user "agreed" to whatever the preview asked for, as they would have at the time.
    const order = await placeOrder(db, user, preview.confirmation_id, preview.needs_acknowledgement, when);
    // Bring it up to now: placed days ago, so it's long delivered.
    await getOrder(db, user, String(order.order_id), now);
    placed++;
  }
  await clearCart(db, user);
  return { restaurant: pick.name, orders: placed };
}
