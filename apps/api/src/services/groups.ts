// Group orders (bonus): the host starts one for a restaurant and shares a link; friends
// sign in and add their own items; only the host previews and places the order.
//
// The same rules as a normal order, per person:
// - each item is checked against the diet and allergies of the person who added it
//   (a vegetarian host can order chicken for a friend, but nobody gets their own allergen);
// - the preview is a normal confirmation id, bound to the group's version, so place_order
//   refuses it if anyone changed their items after the preview;
// - above ₹2,000 (or the host's budget) the host must agree again, as for any order.
import { randomInt } from "node:crypto";
import { config } from "../config.js";
import type { Db, Queryable } from "../db/client.js";
import { cartPrepMinutes, estimateEta, userPoint } from "../domain/eta.js";
import { checkDish, dishAllergens } from "../domain/guardrails.js";
import { openState } from "../domain/hours.js";
import { AppError, type Dish, type Restaurant, type User } from "../domain/types.js";
import type { CartLine } from "./cart.js";
import { acksNeeded } from "./orders.js";

const GROUP_HOURS = 3;
// No 0/O or 1/I: codes are read out and typed.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface GroupRow {
  id: string;
  code: string;
  host_user_id: string;
  restaurant_id: string;
  status: "OPEN" | "ORDERED" | "CANCELLED";
  version: number;
  order_id: string | null;
  created_at: Date;
  expires_at: Date;
}

export interface GroupLine extends CartLine {
  added_by: string;
  added_by_user_id: string;
}

const newCode = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
// Demo and test users all share a default name, so they get a short guest tag instead.
const displayName = (user: User) => {
  const name = user.name?.trim();
  if (name && name !== "Eval User") return name;
  return `Guest ${user.id.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
};

async function findGroup(q: Queryable, code: string, lock = false): Promise<GroupRow> {
  const [group] = await q.query<GroupRow>(`SELECT * FROM group_orders WHERE code = $1${lock ? " FOR UPDATE" : ""}`, [code.trim().toUpperCase()]);
  if (!group) throw new AppError("GROUP_NOT_FOUND", `No group order with code ${code}.`, 404);
  return group;
}

function assertOpen(group: GroupRow, now: Date) {
  if (group.status !== "OPEN") throw new AppError("GROUP_CLOSED", `This group order is ${group.status.toLowerCase()}.`, 409, { status: group.status });
  if (new Date(group.expires_at) <= now) throw new AppError("GROUP_EXPIRED", "This group order has expired. Start a new one.", 410);
}

export async function createGroupOrder(db: Db, host: User, restaurantId: string, now = new Date()) {
  const [restaurant] = await db.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [restaurantId]);
  if (!restaurant) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant ${restaurantId}.`, 404);
  const open = openState(restaurant, now);
  if (!open.open) throw new AppError("RESTAURANT_CLOSED", open.reason ?? "The restaurant is closed.", 409);
  const expires = new Date(now.getTime() + GROUP_HOURS * 3600_000);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode();
    const created = await db.tx(async (q) => {
      const [row] = await q.query<GroupRow>(
        `INSERT INTO group_orders (code, host_user_id, restaurant_id, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (code) DO NOTHING RETURNING *`,
        [code, host.id, restaurant.id, now, expires],
      );
      if (!row) return null;
      await q.query("INSERT INTO group_order_members (group_id, user_id, display_name, joined_at) VALUES ($1,$2,$3,$4)", [row.id, host.id, displayName(host), now]);
      return row;
    });
    if (created) return viewGroupOrder(db, host, created.code, now);
  }
  throw new AppError("INTERNAL", "Couldn't create a share code. Try again.", 500);
}

export async function joinGroupOrder(db: Db, user: User, code: string, now = new Date()) {
  const group = await findGroup(db, code);
  assertOpen(group, now);
  await db.query(
    "INSERT INTO group_order_members (group_id, user_id, display_name, joined_at) VALUES ($1,$2,$3,$4) ON CONFLICT (group_id, user_id) DO NOTHING",
    [group.id, user.id, displayName(user), now],
  );
  return viewGroupOrder(db, user, code, now);
}

/** Sets the quantity of one of *your* items (0 removes it). Joins the group if needed. */
export async function setGroupItem(db: Db, user: User, code: string, dishId: string, quantity: number, now = new Date()) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) throw new AppError("BAD_QUANTITY", "Quantity must be 0 to 20.", 400);
  await db.tx(async (q) => {
    const group = await findGroup(q, code, true);
    assertOpen(group, now);
    const [dish] = await q.query<Dish>("SELECT * FROM dishes WHERE id = $1", [dishId]);
    if (!dish) throw new AppError("DISH_NOT_FOUND", `No dish ${dishId}.`, 404);
    if (dish.restaurant_id !== group.restaurant_id) {
      throw new AppError("WRONG_RESTAURANT", "That dish is from another restaurant. A group order is from one restaurant.", 409);
    }
    if (quantity > 0) {
      const check = checkDish(dish, user);
      if (!check.allowed) {
        throw new AppError("DISH_NOT_ALLOWED", check.violations.map((v) => v.message).join(" "), 422, { dish_id: dish.id, violations: check.violations });
      }
      if (!dish.is_available) throw new AppError("DISH_UNAVAILABLE", `${dish.name} isn't available right now.`, 409);
    }
    await q.query(
      "INSERT INTO group_order_members (group_id, user_id, display_name, joined_at) VALUES ($1,$2,$3,$4) ON CONFLICT (group_id, user_id) DO NOTHING",
      [group.id, user.id, displayName(user), now],
    );
    if (quantity === 0) {
      await q.query("DELETE FROM group_order_items WHERE group_id = $1 AND user_id = $2 AND dish_id = $3", [group.id, user.id, dishId]);
    } else {
      await q.query(
        `INSERT INTO group_order_items (group_id, user_id, dish_id, quantity) VALUES ($1,$2,$3,$4)
         ON CONFLICT (group_id, user_id, dish_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [group.id, user.id, dishId, quantity],
      );
    }
    await q.query("UPDATE group_orders SET version = version + 1 WHERE id = $1", [group.id]);
  });
  return viewGroupOrder(db, user, code, now);
}

/** All lines with who added them; each re-checked against that person's current profile. */
async function groupLines(q: Queryable, group: GroupRow, opts: { enforce: boolean }) {
  const rows = await q.query<{ user_id: string; display_name: string; quantity: number } & Dish & { member_json: User }>(
    `SELECT i.user_id, m.display_name, i.quantity, d.*, row_to_json(u.*) AS member_json
     FROM group_order_items i
     JOIN group_order_members m ON m.group_id = i.group_id AND m.user_id = i.user_id
     JOIN dishes d ON d.id = i.dish_id
     JOIN users u ON u.id = i.user_id
     WHERE i.group_id = $1 ORDER BY m.joined_at, d.name`,
    [group.id],
  );
  const lines: GroupLine[] = [];
  const problems: { added_by: string; dish: string; reason: string }[] = [];
  for (const row of rows) {
    const check = checkDish(row, row.member_json);
    if (!check.allowed) problems.push({ added_by: row.display_name, dish: row.name, reason: check.violations.map((v) => v.message).join(" ") });
    lines.push({
      dish_id: row.id,
      name: row.name,
      quantity: row.quantity,
      unit_price: row.price,
      line_total: row.price * row.quantity,
      food_type: row.food_type,
      spice_level: row.spice_level,
      allergens: dishAllergens(row),
      note: "",
      added_by: row.display_name,
      added_by_user_id: row.user_id,
    });
  }
  if (opts.enforce && problems.length) {
    throw new AppError("DISH_NOT_ALLOWED", `${problems.map((p) => `${p.added_by}'s ${p.dish}: ${p.reason}`).join(" ")} They need to remove it first.`, 422, { problems });
  }
  return { lines, prep: rows.map((r) => r.prep_minutes) };
}

export async function viewGroupOrder(db: Db, user: User, code: string, now = new Date()) {
  const group = await findGroup(db, code);
  const [restaurant] = await db.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [group.restaurant_id]);
  const members = await db.query<{ user_id: string; display_name: string }>(
    "SELECT user_id, display_name FROM group_order_members WHERE group_id = $1 ORDER BY joined_at",
    [group.id],
  );
  const { lines } = await groupLines(db, group, { enforce: false });
  const subtotal = lines.reduce((n, l) => n + l.line_total, 0);
  const isMember = members.some((m) => m.user_id === user.id);
  return {
    code: group.code,
    share_path: `/group/${group.code}`,
    share_url: config.webUrl ? `${config.webUrl}/group/${group.code}` : null,
    status: group.status,
    expired: group.status === "OPEN" && new Date(group.expires_at) <= now,
    expires_at: new Date(group.expires_at).toISOString(),
    version: group.version,
    order_id: group.order_id,
    you_are_host: group.host_user_id === user.id,
    you_joined: isMember,
    restaurant: { restaurant_id: restaurant.id, name: restaurant.name, is_open: openState(restaurant, now).open },
    members: members.map((m) => {
      const mine = lines.filter((l) => l.added_by_user_id === m.user_id);
      return {
        name: m.display_name,
        is_host: m.user_id === group.host_user_id,
        is_you: m.user_id === user.id,
        items: mine.map(({ dish_id, name, quantity, unit_price, line_total }) => ({ dish_id, name, quantity, unit_price, line_total })),
        subtotal: mine.reduce((n, l) => n + l.line_total, 0),
      };
    }),
    item_count: lines.reduce((n, l) => n + l.quantity, 0),
    subtotal,
    delivery_fee: config.deliveryFeeRupees,
    total: subtotal + (lines.length ? config.deliveryFeeRupees : 0),
  };
}

/** The host's preview: a normal confirmation id for the whole group, as it is right now. */
export async function previewGroupOrder(db: Db, host: User, code: string, now = new Date()) {
  return db.tx(async (q) => {
    const group = await findGroup(q, code, true);
    if (group.host_user_id !== host.id) throw new AppError("NOT_HOST", "Only the person who started the group order can place it.", 403);
    assertOpen(group, now);
    const [restaurant] = await q.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [group.restaurant_id]);
    const open = openState(restaurant, now);
    if (!open.open) throw new AppError("RESTAURANT_CLOSED", open.reason ?? "The restaurant is closed.", 409);
    const { lines, prep } = await groupLines(q, group, { enforce: true });
    if (!lines.length) throw new AppError("GROUP_EMPTY", "Nobody has added anything yet.", 409);

    const subtotal = lines.reduce((n, l) => n + l.line_total, 0);
    const total = subtotal + config.deliveryFeeRupees;
    const eta = estimateEta(cartPrepMinutes(prep), restaurant, userPoint(host));
    const needs = acksNeeded(total, host.budget);
    const snapshot = {
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      items: lines,
      subtotal,
      delivery_fee: config.deliveryFeeRupees,
      total,
      prep_minutes: eta.prepMinutes,
      travel_minutes: eta.travelMinutes,
      eta_minutes: eta.totalMinutes,
      address: host.address,
    };
    const expiresAt = new Date(now.getTime() + config.confirmationTtlSeconds * 1000);
    const [row] = await q.query<{ id: string }>(
      `INSERT INTO order_confirmations (user_id, cart_version, snapshot, total, needs_ack, created_at, expires_at, group_order_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [host.id, group.version, JSON.stringify(snapshot), total, needs, now, expiresAt, group.id],
    );
    const byPerson = [...new Set(lines.map((l) => l.added_by))]
      .map((who) => `${who}: ${lines.filter((l) => l.added_by === who).map((l) => `${l.quantity} x ${l.name}`).join(", ")}`)
      .join("; ");
    return {
      confirmation_id: row.id,
      expires_at: expiresAt.toISOString(),
      group_code: group.code,
      restaurant: { restaurant_id: restaurant.id, name: restaurant.name },
      items: lines.map(({ added_by_user_id: _id, ...l }) => l),
      subtotal,
      delivery_fee: config.deliveryFeeRupees,
      total,
      eta_minutes: eta.totalMinutes,
      deliver_to: host.address,
      needs_acknowledgement: needs,
      over_budget: total > host.budget,
      budget: host.budget,
      message_for_user: `Group order from ${restaurant.name} (${byPerson}). Total ₹${total}, arriving in about ${eta.totalMinutes} min. Shall I place it?`,
      instructions_for_agent:
        "Show this preview to the host and wait for an explicit yes. Then call place_order with this confirmation_id (and acknowledged, if needs_acknowledgement lists anything). If anyone changes their items, preview again.",
    };
  });
}

/** Called by placeOrder for a group confirmation, inside its transaction. */
export async function lockGroupForOrder(q: Queryable, groupId: string, version: number, now: Date) {
  const [group] = await q.query<GroupRow>("SELECT * FROM group_orders WHERE id = $1 FOR UPDATE", [groupId]);
  if (!group) throw new AppError("GROUP_NOT_FOUND", "The group order no longer exists.", 404);
  assertOpen(group, now);
  if (group.version !== version) {
    throw new AppError("GROUP_CHANGED", "Someone changed their items after the preview. Preview the group order again.", 409);
  }
  const [restaurant] = await q.query<Restaurant>("SELECT * FROM restaurants WHERE id = $1", [group.restaurant_id]);
  const open = openState(restaurant, now);
  if (!open.open) throw new AppError("RESTAURANT_CLOSED", open.reason ?? "The restaurant is closed.", 409);
  await groupLines(q, group, { enforce: true });
  return { group, restaurant };
}
