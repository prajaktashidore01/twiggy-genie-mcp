// preview_order -> place_order -> track_order / cancel_order.
//
// Why the confirmation id lives in code (a walkthrough question):
// the model can claim "the user said yes" whether or not they did. So place_order does not
// take items or totals at all. It only takes a confirmation id that preview_order issued
// for this user, for this exact cart version, less than CONFIRMATION_TTL_SECONDS ago, and
// that has never been used. The server, not the model, decides whether an order may exist.
import { config } from "../config.js";
import type { Db, Queryable } from "../db/client.js";
import { cartPrepMinutes, deliveryNote, estimateEta, userPoint } from "../domain/eta.js";
import { checkDish, normalizeAllergens } from "../domain/guardrails.js";
import { openState } from "../domain/hours.js";
import { CANCELLABLE, simulatedMinutes, statusAfter, stepsBetween, timeline } from "../domain/lifecycle.js";
import { AppError, type Dish, type OrderStatus, type Restaurant, type User } from "../domain/types.js";
import { ensureCart, viewCart, type CartLine } from "./cart.js";
import { orderEvents } from "./events.js";
import { lockGroupForOrder } from "./groups.js";

// Things the user must explicitly agree to before place_order works (enforced here, for every
// MCP client): totals above ₹2,000 (M5, a second yes) and totals above the user's own budget
// (budget traps: the agent must say so and get the user's agreement).
export type Ack = "HIGH_VALUE" | "OVER_BUDGET";

interface Snapshot {
  restaurant_id: string;
  restaurant_name: string;
  items: CartLine[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  prep_minutes: number;
  travel_minutes: number;
  eta_minutes: number;
  address: string;
}

/** Checks everything that must be true before an order can exist. Throws the first problem. */
async function assertOrderable(q: Queryable, user: User, now: Date) {
  const cart = await viewCart(q, user, now);
  if (!cart.restaurant || !cart.items.length) throw new AppError("CART_EMPTY", "The cart is empty.", 409);

  const [restaurant] = await q.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [cart.restaurant.restaurant_id]);
  const open = openState(restaurant, now);
  if (!open.open) throw new AppError("RESTAURANT_CLOSED", open.reason ?? "The restaurant is closed.", 409);

  const dishes = await q.query<Dish>("SELECT * FROM dishes WHERE id = ANY($1::text[])", [cart.items.map((i) => i.dish_id)]);
  for (const dish of dishes) {
    const check = checkDish(dish, user);
    if (!check.allowed) {
      throw new AppError("DISH_NOT_ALLOWED", `${check.violations.map((v) => v.message).join(" ")} Remove it from the cart first.`, 422, {
        dish_id: dish.id,
        violations: check.violations,
      });
    }
  }
  return { cart, restaurant, dishes };
}

const DIET_LABEL: Record<string, string | undefined> = { veg: "Vegetarian", jain: "Jain-friendly", eggetarian: "Eggetarian-friendly" };

/**
 * "Why this order": the checks it passed, in words for the order ticket. Every dish was
 * checked against the diet and allergies just now (assertOrderable), and again at place_order.
 */
export function orderChecks(user: Pick<User, "diet" | "allergens" | "budget">, rating: number | null, total: number): string[] {
  const checks: string[] = [];
  const diet = DIET_LABEL[user.diet];
  if (diet) checks.push(diet);
  for (const allergen of normalizeAllergens(user.allergens ?? [])) checks.push(`No ${allergen.replace(/_/g, " ")}`);
  if (total <= user.budget) checks.push(`Within your ₹${user.budget} budget`);
  if (rating) checks.push(`Restaurant rated ${rating}`);
  return checks;
}

export function acksNeeded(total: number, budget: number): Ack[] {
  const needs: Ack[] = [];
  if (total > config.highValueRupees) needs.push("HIGH_VALUE");
  if (total > budget && config.budgetAckRequired) needs.push("OVER_BUDGET");
  return needs;
}

export async function previewOrder(db: Db, user: User, now = new Date()) {
  return db.tx(async (q) => {
    const { cart, restaurant, dishes } = await assertOrderable(q, user, now);
    const eta = estimateEta(cartPrepMinutes(dishes.map((d) => d.prep_minutes)), restaurant, userPoint(user));
    const snapshot: Snapshot = {
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      items: cart.items,
      subtotal: cart.subtotal,
      delivery_fee: cart.delivery_fee,
      total: cart.total,
      prep_minutes: eta.prepMinutes,
      travel_minutes: eta.travelMinutes,
      eta_minutes: eta.totalMinutes,
      address: user.address,
    };
    const needs = acksNeeded(cart.total, user.budget);
    const overBudget = cart.total > user.budget;
    const expiresAt = new Date(now.getTime() + config.confirmationTtlSeconds * 1000);
    const [row] = await q.query<{ id: string }>(
      `INSERT INTO order_confirmations (user_id, cart_version, snapshot, total, needs_ack, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [user.id, cart.version, JSON.stringify(snapshot), cart.total, needs, now, expiresAt],
    );
    const lines = cart.items.map((i) => `${i.quantity} x ${i.name} (₹${i.line_total})`).join(", ");
    const budgetNote = overBudget ? ` Note: this is ₹${cart.total - user.budget} above your budget of ₹${user.budget}.` : "";
    const cityNote = deliveryNote(restaurant, user, eta.totalMinutes);
    const extra = [
      needs.includes("HIGH_VALUE")
        ? ` This order is above ₹${config.highValueRupees}, so it needs a second, explicit yes. Pass acknowledged with "HIGH_VALUE" only after the user agrees to the amount again.`
        : "",
      overBudget
        ? ` It is above the user's ₹${user.budget} budget: tell them before asking, and pass acknowledged with "OVER_BUDGET" only after they agree.`
        : "",
    ].join("");
    return {
      confirmation_id: row.id,
      expires_at: expiresAt.toISOString(),
      restaurant: { restaurant_id: restaurant.id, name: restaurant.name },
      items: cart.items,
      subtotal: cart.subtotal,
      delivery_fee: cart.delivery_fee,
      total: cart.total,
      eta_minutes: eta.totalMinutes,
      deliver_to: user.address,
      needs_acknowledgement: needs,
      over_budget: overBudget,
      budget: user.budget,
      ...(cityNote ? { delivery_note: cityNote } : {}),
      checks: orderChecks(user, restaurant.rating, cart.total),
      message_for_user: `Order from ${restaurant.name}: ${lines}. Total ₹${cart.total}, arriving in about ${eta.totalMinutes} min.${budgetNote}${cityNote ? ` Note: ${cityNote}` : ""} Shall I place it?${extra}`,
      instructions_for_agent:
        "Show this preview to the user and wait for an explicit yes. Only then call place_order with this confirmation_id. If the cart changes, call preview_order again.",
    };
  });
}

export async function placeOrder(db: Db, user: User, confirmationId: string, acknowledged: string[] = [], now = new Date()) {
  if (!/^[0-9a-f-]{36}$/i.test(confirmationId)) {
    throw new AppError("INVALID_CONFIRMATION", "That is not a confirmation id from preview_order. Call preview_order first.", 400);
  }
  const order = await db.tx(async (q) => {
    // FOR UPDATE locks this confirmation row, so two place_order calls racing with the
    // same id can't both pass the "not used yet" check.
    const [confirmation] = await q.query<{
      id: string;
      cart_version: number;
      snapshot: Snapshot;
      needs_ack: Ack[];
      expires_at: Date;
      used_at: Date | null;
      group_order_id: string | null;
    }>("SELECT * FROM order_confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE", [confirmationId, user.id]);

    if (!confirmation) throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation id. Call preview_order first.", 404);
    if (confirmation.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation id was already used to place an order.", 409);
    if (new Date(confirmation.expires_at) <= now) {
      throw new AppError("CONFIRMATION_EXPIRED", "This preview has expired. Call preview_order again and re-confirm with the user.", 410);
    }
    const missing = confirmation.needs_ack.filter((a) => !acknowledged.includes(a));
    if (missing.length) {
      throw new AppError("ACK_REQUIRED", `The user must explicitly agree to: ${missing.join(", ")}. Ask them, then pass acknowledged.`, 428, {
        missing,
      });
    }

    // A group order's preview is tied to the group's items; a normal one to the user's cart.
    const group = confirmation.group_order_id ? await lockGroupForOrder(q, confirmation.group_order_id, confirmation.cart_version, now) : null;
    let restaurant: Restaurant;
    if (group) {
      restaurant = group.restaurant;
    } else {
      // Lock the cart too. The lock above only covers this confirmation id: two previews of the
      // same cart have two ids, and without this lock both could be placed at the same moment
      // (a double order). It also makes a dish added right now wait, instead of being lost.
      await ensureCart(q, user.id);
      const checked = await assertOrderable(q, user, now);
      if (checked.cart.version !== confirmation.cart_version) {
        throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and show the new preview.", 409);
      }
      restaurant = checked.restaurant;
    }

    const s = confirmation.snapshot;
    const [created] = await q.query<{ id: string }>(
      `INSERT INTO orders (user_id, restaurant_id, confirmation_id, items, subtotal, delivery_fee, total, address, status,
                           prep_minutes, travel_minutes, eta_minutes, placed_at, status_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PLACED',$9,$10,$11,$12,$12) RETURNING id`,
      [user.id, restaurant.id, confirmation.id, JSON.stringify(s.items), s.subtotal, s.delivery_fee, s.total, s.address, s.prep_minutes, s.travel_minutes, s.eta_minutes, now],
    );
    await q.query("UPDATE order_confirmations SET used_at = $2 WHERE id = $1", [confirmation.id, now]);
    await q.query("INSERT INTO order_events (order_id, status, at) VALUES ($1, 'PLACED', $2)", [created.id, now]);
    if (group) {
      await q.query("UPDATE group_orders SET status = 'ORDERED', order_id = $2 WHERE id = $1", [group.group.id, created.id]);
    } else {
      await q.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
      await q.query("UPDATE carts SET restaurant_id = NULL, version = version + 1, updated_at = now() WHERE user_id = $1", [user.id]);
    }
    return created.id;
  });
  activeOrders.maybe = true;
  const placed = await getOrder(db, user, order, now);
  orderEvents.emit("order", { userId: user.id, orderId: order, status: "PLACED" });
  return placed;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  items: CartLine[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  address: string;
  status: OrderStatus;
  prep_minutes: number;
  travel_minutes: number;
  eta_minutes: number;
  placed_at: Date;
  status_at: Date;
  cancelled_reason: string | null;
  restaurant_name?: string;
}

/** Moves an order forward to where the simulated clock says it should be. */
export async function advanceOrder(db: Queryable, order: OrderRow, now = new Date()): Promise<OrderRow> {
  if (order.status === "CANCELLED" || order.status === "DELIVERED") return order;
  const elapsed = simulatedMinutes(new Date(order.placed_at), now, config.simSpeed, config.cancelGraceSeconds);
  const target = statusAfter(elapsed, order.prep_minutes, order.travel_minutes);
  const steps = stepsBetween(order.status, target);
  if (!steps.length) return order;
  // Only move forward from the status we read, so a cancel in between wins.
  const [updated] = await db.query<OrderRow>(
    "UPDATE orders SET status = $3, status_at = $4 WHERE id = $1 AND status = $2 RETURNING *",
    [order.id, order.status, target, now],
  );
  if (!updated) return order;
  for (const status of steps) {
    await db.query("INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)", [order.id, status, now]);
    orderEvents.emit("order", { userId: order.user_id, orderId: order.id, status });
  }
  return { ...updated, restaurant_name: order.restaurant_name };
}

function publicOrder(order: OrderRow, events: { status: string; at: Date }[], now: Date) {
  const elapsed = simulatedMinutes(new Date(order.placed_at), now, config.simSpeed, config.cancelGraceSeconds);
  const remaining = order.status === "DELIVERED" || order.status === "CANCELLED" ? 0 : Math.max(0, Math.ceil(order.eta_minutes - elapsed));
  return {
    order_id: order.id,
    restaurant: { restaurant_id: order.restaurant_id, name: order.restaurant_name ?? "" },
    status: order.status,
    items: order.items,
    total: order.total,
    deliver_to: order.address,
    placed_at: new Date(order.placed_at).toISOString(),
    eta_minutes: order.eta_minutes,
    minutes_remaining: remaining,
    can_cancel: CANCELLABLE.includes(order.status),
    cancelled_reason: order.cancelled_reason,
    history: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
    planned_steps: timeline(order.prep_minutes, order.travel_minutes).map((t) => ({ status: t.status, at_minute: t.at })),
  };
}

async function loadOrder(db: Queryable, user: User, orderId: string): Promise<OrderRow> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId}.`, 404);
  // Scoped by user_id: one user can never see or cancel another user's order.
  const [order] = await db.query<OrderRow>(
    `SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1 AND o.user_id = $2`,
    [orderId, user.id],
  );
  if (!order) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId}.`, 404);
  return order;
}

export async function getOrder(db: Db, user: User, orderId: string, now = new Date()) {
  const order = await advanceOrder(db, await loadOrder(db, user, orderId), now);
  const events = await db.query<{ status: string; at: Date }>("SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY id", [order.id]);
  return publicOrder(order, events, now);
}

/** Without an id, track_order shows the user's most recent order. */
export async function latestOrderId(db: Db, user: User): Promise<string> {
  const [row] = await db.query<{ id: string }>("SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1", [user.id]);
  if (!row) throw new AppError("ORDER_NOT_FOUND", "You have no orders yet.", 404);
  return row.id;
}

export async function listOrders(db: Db, user: User, limit = 10) {
  return db.query<{ order_id: string; restaurant_id: string; restaurant_name: string; status: string; total: number; items: CartLine[]; placed_at: Date }>(
    `SELECT o.id AS order_id, o.restaurant_id, r.name AS restaurant_name, o.status, o.total, o.items, o.placed_at
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = $1 ORDER BY o.placed_at DESC LIMIT $2`,
    [user.id, limit],
  );
}

export async function cancelOrder(db: Db, user: User, orderId: string, reason = "Cancelled by the user", now = new Date()) {
  // Too late to cancel is returned, not thrown, inside the transaction: throwing would undo the
  // status step advanceOrder just recorded and announced, and it would be announced twice.
  const tooLate = await db.tx(async (q) => {
    const order = await advanceOrder(q, await loadOrder(q, user, orderId), now);
    if (!CANCELLABLE.includes(order.status)) return order.status;
    const [updated] = await q.query(
      "UPDATE orders SET status = 'CANCELLED', status_at = $3, cancelled_reason = $4 WHERE id = $1 AND status = $2 RETURNING id",
      [order.id, order.status, now, reason.slice(0, 200)],
    );
    if (!updated) throw new AppError("CANNOT_CANCEL", "The order changed while cancelling. Track it and try again.", 409);
    await q.query("INSERT INTO order_events (order_id, status, at) VALUES ($1, 'CANCELLED', $2)", [order.id, now]);
    return null;
  });
  if (tooLate) {
    throw new AppError("CANNOT_CANCEL", `The order is ${tooLate.replace(/_/g, " ").toLowerCase()} and can no longer be cancelled.`, 409, { status: tooLate });
  }
  orderEvents.emit("order", { userId: user.id, orderId, status: "CANCELLED" });
  return getOrder(db, user, orderId, now);
}

// Whether an order may still be moving. With none, the ticker doesn't touch the database, so a
// serverless Postgres (Neon) can sleep instead of being woken every 2 seconds all day.
const activeOrders = { maybe: true };

/** Background ticker: advances every active order so status pushes (SSE) happen on time. */
export function startSimulator(db: Db): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running || !activeOrders.maybe) return;
    running = true;
    activeOrders.maybe = false; // an order placed while this tick runs sets it back to true
    try {
      const active = await db.query<OrderRow>("SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') LIMIT 500");
      if (active.length) activeOrders.maybe = true;
      for (const order of active) await advanceOrder(db, order);
    } catch (error) {
      activeOrders.maybe = true; // try again on the next tick
      console.error("simulator tick failed", error);
    } finally {
      running = false;
    }
  }, config.simTickMs);
  timer.unref();
  return () => clearInterval(timer);
}
