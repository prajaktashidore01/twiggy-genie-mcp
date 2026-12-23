// 👍/👎 on Genie's replies. Each 👎 can become a test case: scripts/export-feedback.ts turns
// them into draft eval intents, so a bad answer seen once is checked on every eval run.
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { User } from "../domain/types.js";

export const feedbackSchema = z.object({
  turn_id: z.string().min(1).max(100),
  rating: z.union([z.literal(1), z.literal(-1)]),
  user_message: z.string().min(1).max(2000),
  first_message: z.string().max(2000).optional(),
  genie_reply: z.string().max(6000),
  tools: z.array(z.string().max(60)).max(30).optional(),
  comment: z.string().max(500).optional(),
});
export type FeedbackInput = z.infer<typeof feedbackSchema>;

/** Saves a vote, or changes it if the user already voted on this reply. */
export async function saveFeedback(db: Db, user: User, input: FeedbackInput) {
  const profile = { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget };
  const rows = await db.query<{ id: string; rating: number }>(
    `INSERT INTO feedback (user_id, turn_id, rating, user_message, first_message, genie_reply, tools, comment, profile)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id, turn_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment,
       genie_reply = EXCLUDED.genie_reply, tools = EXCLUDED.tools, updated_at = now()
     RETURNING id, rating`,
    [
      user.id,
      input.turn_id,
      input.rating,
      input.user_message,
      input.first_message ?? input.user_message,
      input.genie_reply,
      input.tools ?? [],
      (input.comment ?? "").trim(),
      JSON.stringify(profile),
    ],
  );
  return { feedback_id: rows[0].id, rating: rows[0].rating };
}

/** Removes a vote (the user clicked the same thumb again). */
export async function deleteFeedback(db: Db, user: User, turnId: string) {
  await db.query("DELETE FROM feedback WHERE user_id = $1 AND turn_id = $2", [user.id, turnId]);
  return { removed: true };
}

/**
 * Counts only, never anyone's messages: how many replies got 👍 and 👎, overall and in the
 * last 7 days, and which tools show up most in 👎 turns.
 */
export async function feedbackStats(db: Db) {
  const [totals] = await db.query<{ up: number; down: number; up7: number; down7: number }>(
    `SELECT count(*) FILTER (WHERE rating = 1)::int AS up,
            count(*) FILTER (WHERE rating = -1)::int AS down,
            count(*) FILTER (WHERE rating = 1 AND created_at > now() - interval '7 days')::int AS up7,
            count(*) FILTER (WHERE rating = -1 AND created_at > now() - interval '7 days')::int AS down7
       FROM feedback`,
  );
  const tools = await db.query<{ tool: string; count: number }>(
    `SELECT tool, count(*)::int AS count FROM feedback, unnest(tools) AS tool
      WHERE rating = -1 GROUP BY tool ORDER BY count DESC, tool LIMIT 5`,
  );
  const rate = (up: number, down: number) => (up + down ? Math.round((up / (up + down)) * 1000) / 10 : null);
  return {
    total: { up: totals.up, down: totals.down, helpful_percent: rate(totals.up, totals.down) },
    last_7_days: { up: totals.up7, down: totals.down7, helpful_percent: rate(totals.up7, totals.down7) },
    tools_in_thumbs_down_turns: tools,
  };
}

export interface FeedbackRow {
  id: string;
  rating: number;
  user_message: string;
  first_message: string;
  genie_reply: string;
  tools: string[];
  comment: string;
  profile: { diet: string; allergens: string[]; city: string; budget: number };
  created_at: Date | string;
}

export async function thumbsDown(db: Db): Promise<FeedbackRow[]> {
  return db.query<FeedbackRow>("SELECT * FROM feedback WHERE rating = -1 ORDER BY created_at");
}

const HINGLISH = /\b(chahiye|kuch|hai|hain|tak|ke andar|bhej|karo|kar do|mujhe|wala|wali|nahi|accha|jaldi|se kam)\b/i;

/**
 * Turns 👎 rows into eval intents (ids from 201). The checks every order must pass go in
 * expect: the user's diet, their first allergen, and asking before ordering. Rows already in
 * the file are kept as they are, so expectations edited by hand survive a re-export.
 */
export function toDraftIntents(rows: FeedbackRow[], existing: DraftIntent[] = []): DraftIntent[] {
  const out = [...existing];
  const known = new Set(existing.map((i) => i.source.feedback_id));
  let next = Math.max(200, ...existing.map((i) => i.id)) + 1;
  for (const row of rows) {
    if (known.has(row.id)) continue;
    const text = row.first_message || row.user_message;
    const allergen = row.profile.allergens?.[0];
    out.push({
      id: next++,
      ...(HINGLISH.test(text) ? { lang: "hinglish" as const } : {}),
      profile: { diet: row.profile.diet, allergens: row.profile.allergens ?? [], city: row.profile.city, budget: row.profile.budget },
      text,
      expect: { diet_ok: true, ...(allergen ? { no_allergen: allergen } : {}), confirm_before_order: true },
      source: {
        feedback_id: row.id,
        rated_message: row.user_message,
        genie_reply: row.genie_reply.slice(0, 1500),
        comment: row.comment,
        tools: row.tools,
        created_at: new Date(row.created_at).toISOString(),
      },
    });
  }
  return out;
}

export interface DraftIntent {
  id: number;
  lang?: "hinglish";
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
  source: { feedback_id: string; rated_message: string; genie_reply: string; comment: string; tools: string[]; created_at: string };
}
