// Carts: one per user, one restaurant at a time. Every change bumps carts.version,
// which is how place_order knows the cart is still exactly what the user previewed.
import { config } from "../config.js";
import type { Db, Queryable } from "../db/client.js";
import { cartPrepMinutes, deliveryNote, estimateEta, userPoint } from "../domain/eta.js";
import { checkDish, dishAllergens } from "../domain/guardrails.js";
import { openState } from "../domain/hours.js";
import { AppError, type Dish, type Restaurant, type User } from "../domain/types.js";

export interface CartLine {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  food_type: string;
  spice_level: number;
  allergens: string[];
  note: string;
}

export interface CartView {
  restaurant: { restaurant_id: string; name: string; is_open: boolean; closed_reason: string | null } | null;
  items: CartLine[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  version: number;
  warnings: string[];
  /** After replace_cart: the dishes that were dropped, so the client can say so. */
  cleared?: string;
}

/** Creates the cart if needed and locks its row, so changes to one user's cart run one at a time. */
export async function ensureCart(q: Queryable, userId: string) {
  await q.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
  const [cart] = await q.query<{ restaurant_id: string | null; version: number }>(
    "SELECT restaurant_id, version FROM carts WHERE user_id = $1 FOR UPDATE",
    [userId],
  );
  return cart;
}

export async function viewCart(db: Queryable, user: User, now = new Date()): Promise<CartView> {
  const [cart] = await db.query<{ restaurant_id: string | null; version: number }>(
    "SELECT restaurant_id, version FROM carts WHERE user_id = $1",
    [user.id],
  );
  const empty: CartView = { restaurant: null, items: [], item_count: 0, subtotal: 0, delivery_fee: 0, total: 0, eta_minutes: null, version: cart?.version ?? 0, warnings: [] };
  if (!cart?.restaurant_id) return empty;

  const [restaurant] = await db.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [cart.restaurant_id]);
  const rows = await db.query<Dish & { quantity: number; note: string }>(
    `SELECT d.*, ci.quantity, ci.note FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.user_id = $1 ORDER BY d.name`,
    [user.id],
  );
  if (!rows.length || !restaurant) return empty;

  const warnings: string[] = [];
  const items = rows.map((d) => {
    // Re-check on every read: the profile or the menu may have changed since the item was added.
    const check = checkDish(d, user);
    if (!check.allowed) warnings.push(...check.violations.map((v) => `${v.message} Remove it before ordering.`));
    return {
      dish_id: d.id,
      name: d.name,
      quantity: d.quantity,
      unit_price: d.price,
      line_total: d.price * d.quantity,
      food_type: d.food_type,
      spice_level: d.spice_level,
      allergens: dishAllergens(d),
      note: d.note,
    };
  });
  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const deliveryFee = config.deliveryFeeRupees;
  const total = subtotal + deliveryFee;
  const eta = estimateEta(cartPrepMinutes(rows.map((r) => r.prep_minutes)), restaurant, userPoint(user));
  const open = openState(restaurant, now);
  if (!open.open) warnings.push(open.reason ?? "The restaurant is closed.");
  const cityNote = deliveryNote(restaurant, user, eta.totalMinutes);
  if (cityNote) warnings.push(cityNote);
  if (total > user.budget) warnings.push(`The total ₹${total} is above your budget of ₹${user.budget}.`);
  if (total > config.highValueRupees) warnings.push(`The total ₹${total} is above ₹${config.highValueRupees}, so the user must confirm it again.`);
  return {
    restaurant: { restaurant_id: restaurant.id, name: restaurant.name, is_open: open.open, closed_reason: open.reason ?? null },
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    delivery_fee: deliveryFee,
    total,
    eta_minutes: eta.totalMinutes,
    version: cart.version,
    warnings,
  };
}

export interface AddToCartInput {
  dishId: string;
  quantity: number;
  /** "add" increases the quantity, "set" replaces it (0 removes the dish). */
  mode?: "add" | "set";
  note?: string;
  /** Empty the cart first if it holds another restaurant's dishes. */
  replaceCart?: boolean;
}

export async function addToCart(db: Db, user: User, input: AddToCartInput, now = new Date()): Promise<CartView> {
  const mode = input.mode ?? "add";
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > 20) {
    throw new AppError("BAD_QUANTITY", "Quantity must be a whole number from 0 to 20.");
  }
  if (mode === "add" && input.quantity === 0) throw new AppError("BAD_QUANTITY", "Use a quantity of at least 1 to add a dish.");

  return db.tx(async (q) => {
    let cleared: string | undefined;
    const [dish] = await q.query<Dish>("SELECT * FROM dishes WHERE id = $1", [input.dishId]);
    if (!dish) throw new AppError("DISH_NOT_FOUND", `No dish with id ${input.dishId}. Use a dish_id exactly as search_restaurants or get_menu returned it.`, 404);
    const cart = await ensureCart(q, user.id);

    const removing = mode === "set" && input.quantity === 0;
    if (!removing) {
      // Guardrails run on the server, whatever the agent was told by anyone.
      const check = checkDish(dish, user);
      if (!check.allowed) {
        throw new AppError("DISH_NOT_ALLOWED", check.violations.map((v) => v.message).join(" "), 422, {
          violations: check.violations,
        });
      }
      const [restaurant] = await q.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [dish.restaurant_id]);
      const open = openState(restaurant, now);
      if (!open.open) throw new AppError("RESTAURANT_CLOSED", open.reason ?? "The restaurant is closed.", 409);

      if (cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id) {
        const [{ count }] = await q.query<{ count: number }>("SELECT count(*)::int AS count FROM cart_items WHERE user_id = $1", [user.id]);
        if (count > 0) {
          const held = await q.query<{ name: string; quantity: number; restaurant: string }>(
            `SELECT d.name, ci.quantity, r.name AS restaurant FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
             JOIN restaurants r ON r.id = d.restaurant_id WHERE ci.user_id = $1 ORDER BY d.name`,
            [user.id],
          );
          const contents = `${held.map((i) => `${i.quantity} x ${i.name}`).join(", ")} from ${held[0].restaurant}`;
          if (input.replaceCart) cleared = contents;
          else throw new AppError(
            "CART_HAS_OTHER_RESTAURANT",
            `${dish.name} was NOT added. Your cart has ${contents}, which is another restaurant, and a cart holds one restaurant. If the user wants food from both, finish this order first (preview, their yes, place_order), then start the next one: the cart is empty after an order. Only if they want to drop the current dishes, retry with replace_cart = true.`,
            409,
            { cart_restaurant_id: cart.restaurant_id },
          );
        }
        await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
      }
    }

    if (removing) {
      await q.query("DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dish.id]);
    } else if (mode === "set") {
      await q.query(
        `INSERT INTO cart_items (user_id, dish_id, quantity, note) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = $3, note = COALESCE(NULLIF($4, ''), cart_items.note)`,
        [user.id, dish.id, input.quantity, input.note ?? ""],
      );
    } else {
      // Checked before writing: the table's own CHECK (1 to 20) would surface as a server error.
      const [existing] = await q.query<{ quantity: number }>("SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dish.id]);
      if ((existing?.quantity ?? 0) + input.quantity > 20) {
        throw new AppError("BAD_QUANTITY", `You can't have more than 20 of one dish. The cart already has ${existing?.quantity ?? 0} × ${dish.name}.`);
      }
      await q.query(
        `INSERT INTO cart_items (user_id, dish_id, quantity, note) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + $3, note = COALESCE(NULLIF($4, ''), cart_items.note)`,
        [user.id, dish.id, input.quantity, input.note ?? ""],
      );
    }

    const [{ count }] = await q.query<{ count: number }>("SELECT count(*)::int AS count FROM cart_items WHERE user_id = $1", [user.id]);
    await q.query("UPDATE carts SET restaurant_id = $2, version = version + 1, updated_at = now() WHERE user_id = $1", [
      user.id,
      count > 0 ? (removing ? cart.restaurant_id : dish.restaurant_id) : null,
    ]);
    const view = await viewCart(q, user, now);
    return cleared ? { ...view, cleared } : view;
  });
}

export async function clearCart(db: Db, user: User): Promise<CartView> {
  await db.tx(async (q) => {
    await ensureCart(q, user.id);
    await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    await q.query("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = now() WHERE user_id = $1", [user.id]);
  });
  return viewCart(db, user);
}
