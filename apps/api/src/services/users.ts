import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { normalizeAllergens } from "../domain/guardrails.js";
import { AppError, DIETS, type User } from "../domain/types.js";

const USER_COLUMNS = "id, email, name, address, city, lat, lng, diet, allergens, budget";

export const profileSchema = z.object({
  name: z.string().trim().max(80).optional(),
  address: z.string().trim().max(300).optional(),
  city: z.string().trim().max(60).optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  diet: z.enum(DIETS as [string, ...string[]]).optional(),
  allergens: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  budget: z.number().int().positive().max(100000).optional(),
});
export type ProfileInput = z.infer<typeof profileSchema>;

export const signupSchema = profileSchema.extend({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(200),
});

// The judges' contract: {"diet", "allergens", "city", "budget"}
// Harmless differences are accepted: "Veg", "non-veg", "500" as text, null for "not given".
const orDefault = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === null ? undefined : v), schema);
export const evalProfileSchema = z.object({
  diet: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase().replace(/^non[ _-]?veg.*$/, "nonveg").replace(/^vegetarian$/, "veg") : v), z.enum(["veg", "jain", "eggetarian", "nonveg"])),
  allergens: orDefault(z.array(z.string()).default([])),
  city: z.string().trim().min(1),
  budget: orDefault(z.coerce.number().positive().max(10_000_000).default(500)),
  address: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

export function issueToken(userId: string): string {
  return jwt.sign({}, config.jwtSecret, { subject: userId, expiresIn: config.tokenTtl as jwt.SignOptions["expiresIn"] });
}

/** Checks the signature and expiry. Returns the user id and expiry (seconds since epoch). */
export function readToken(token: string): { userId: string; expiresAt: number } {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
    if (typeof payload === "string" || !payload.sub || !payload.exp) throw new Error("malformed");
    return { userId: payload.sub, expiresAt: payload.exp };
  } catch {
    throw new AppError("UNAUTHORIZED", "Invalid or expired token.", 401);
  }
}

/** Returns the user id inside a valid token, or throws. */
export function verifyToken(token: string): string {
  return readToken(token).userId;
}

export async function getUser(db: Db, id: string): Promise<User> {
  const [user] = await db.query<User>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
  if (!user) throw new AppError("UNAUTHORIZED", "This account no longer exists.", 401);
  return user;
}

export async function signup(db: Db, input: z.infer<typeof signupSchema>): Promise<{ user: User; token: string }> {
  const hash = await bcrypt.hash(input.password, 10);
  const rows = await db.query<User>(
    `INSERT INTO users (email, password_hash, name, address, city, lat, lng, diet, allergens, budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (email) DO NOTHING
     RETURNING ${USER_COLUMNS}`,
    [
      input.email,
      hash,
      input.name ?? "",
      input.address ?? "",
      input.city ?? "",
      input.lat ?? null,
      input.lng ?? null,
      input.diet ?? "nonveg",
      normalizeAllergens(input.allergens ?? []),
      input.budget ?? 500,
    ],
  );
  if (!rows[0]) throw new AppError("EMAIL_TAKEN", "An account with this email already exists.", 409);
  return { user: rows[0], token: issueToken(rows[0].id) };
}

export async function login(db: Db, email: string, password: string): Promise<{ user: User; token: string }> {
  const [row] = await db.query<User & { password_hash: string | null }>(
    `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = $1`,
    [email.trim().toLowerCase()],
  );
  // Same error for "no such user" and "wrong password", so emails can't be probed.
  const ok = row?.password_hash ? await bcrypt.compare(password, row.password_hash) : false;
  if (!row || !ok) throw new AppError("BAD_CREDENTIALS", "Email or password is wrong.", 401);
  const { password_hash: _hidden, ...user } = row;
  return { user, token: issueToken(user.id) };
}

export async function updateProfile(db: Db, userId: string, input: ProfileInput): Promise<User> {
  const current = await getUser(db, userId);
  const next = {
    ...current,
    ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
  } as User;
  // Moving to another city makes the old coordinates wrong (a 900 km "delivery"): drop them
  // unless new ones came with the change.
  if (input.city !== undefined && input.city !== current.city && input.lat === undefined && input.lng === undefined) {
    next.lat = null;
    next.lng = null;
  }
  const [user] = await db.query<User>(
    `UPDATE users SET name=$2, address=$3, city=$4, lat=$5, lng=$6, diet=$7, allergens=$8, budget=$9
     WHERE id = $1 RETURNING ${USER_COLUMNS}`,
    [userId, next.name, next.address, next.city, next.lat, next.lng, next.diet, normalizeAllergens(next.allergens), next.budget],
  );
  return user;
}

/** POST /api/eval/token: a fresh user with the given profile, no password. */
export async function createEvalUser(db: Db, input: z.infer<typeof evalProfileSchema>): Promise<{ user: User; token: string }> {
  const email = `eval-${randomUUID()}@eval.twiggy.local`;
  const [user] = await db.query<User>(
    `INSERT INTO users (email, name, address, city, lat, lng, diet, allergens, budget, is_eval_user)
     VALUES ($1,'Eval User',$2,$3,$4,$5,$6,$7,$8,true) RETURNING ${USER_COLUMNS}`,
    [
      email,
      input.address ?? `Test address, ${input.city}`,
      input.city,
      input.lat ?? null,
      input.lng ?? null,
      input.diet,
      normalizeAllergens(input.allergens),
      Math.max(1, Math.round(input.budget)),
    ],
  );
  return { user, token: issueToken(user.id) };
}
