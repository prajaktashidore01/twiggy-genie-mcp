// The committed test reports, read when the site is built, so the page always shows the same
// numbers as the repo. A missing or odd file hides that row instead of showing a wrong number.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(join(/* turbopackIgnore: true */ process.cwd(), "../../evals/results", file), "utf8"));
  } catch {
    return null;
  }
};
const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

export interface ResultRow {
  score: string;
  what: string;
  detail: string;
}

export function testResults(): ResultRow[] {
  const rows: ResultRow[] = [];
  const evals = read("latest.json") as { summary?: { ranAt: string; models: string; intents: number; succeeded: number; violations: number } } | null;
  if (evals?.summary) {
    const s = evals.summary;
    rows.push({
      score: `${s.succeeded} of ${s.intents}`,
      what: "orders and questions handled correctly",
      detail: `Whole conversations played against Genie, with ${s.violations || "no"} broken safety ${s.violations === 1 ? "rule" : "rules"}. Run on ${day(s.ranAt)} with ${s.models}.`,
    });
  }
  const chats = read("chats.json") as { ranAt: string; results: { turns: { problems: { level: string }[] }[] }[] } | null;
  if (chats?.results) {
    const levels = chats.results.map((r) => r.turns.flatMap((t) => t.problems.map((p) => p.level)));
    const clean = levels.filter((l) => l.length === 0).length;
    const serious = levels.filter((l) => l.includes("serious")).length;
    rows.push({
      score: `${clean} of ${levels.length}`,
      what: "messy chats with no problem at all",
      detail: `Typos, Hinglish, changes of mind and pressure to break rules. ${serious === 0 ? "None" : serious} had a serious problem. Last run on ${day(chats.ranAt)}.`,
    });
  }
  return rows;
}
