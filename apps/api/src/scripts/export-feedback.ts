// 👎 replies → draft eval intents.
//   npm run feedback:export -w apps/api              (uses DATABASE_URL, or the local database)
// Writes packages/evals/intents.feedback.json and prints the 👍/👎 numbers. Then:
//   $env:EVAL_FEEDBACK="1"; npm run evals            (runs the 45 intents plus these)
// Each draft keeps the reply that got 👎 and the user's comment under "source", so you can
// add the expectation it broke (for example "max_total": 300) before running it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openDb } from "../db/client.js";
import { feedbackStats, thumbsDown, toDraftIntents, type DraftIntent } from "../services/feedback.js";

const OUT = fileURLToPath(new URL("../../../../packages/evals/intents.feedback.json", import.meta.url));

const db = await openDb();
try {
  const stats = await feedbackStats(db);
  const existing: DraftIntent[] = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : [];
  const drafts = toDraftIntents(await thumbsDown(db), existing);
  writeFileSync(OUT, `${JSON.stringify(drafts, null, 2)}\n`);
  const added = drafts.length - existing.length;
  console.log(`👍 ${stats.total.up}  👎 ${stats.total.down}  helpful ${stats.total.helpful_percent ?? "-"}%  (last 7 days: 👍 ${stats.last_7_days.up} 👎 ${stats.last_7_days.down})`);
  if (stats.tools_in_thumbs_down_turns.length) {
    console.log(`Tools in 👎 turns: ${stats.tools_in_thumbs_down_turns.map((t) => `${t.tool} ${t.count}`).join(", ")}`);
  }
  console.log(`${added} new draft intent(s), ${drafts.length} in total: ${OUT}`);
  for (const d of drafts.slice(-added || drafts.length)) {
    if (added === 0) break;
    console.log(`  #${d.id} "${d.text.slice(0, 70)}"${d.source.comment ? `  (comment: ${d.source.comment.slice(0, 60)})` : ""}`);
  }
} finally {
  await db.close();
}
