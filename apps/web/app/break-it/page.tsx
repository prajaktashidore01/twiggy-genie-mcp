import type { Metadata } from "next";
import Link from "next/link";
import { Attacks } from "@/components/Attacks";
import { testResults } from "@/lib/results";

export const metadata: Metadata = {
  title: "Try to break it · Twiggy Genie",
  description: "Run real attacks against Twiggy's live server and see what it answers.",
};
export const dynamic = "force-static";

const LIMITS: [string, string][] = [
  ["Your yes, in other apps", "Genie checks your yes in code. In Claude or Cursor, the server still demands a fresh ticket, but asking you is up to that app."],
  ["Allergies in the kitchen", "Twiggy checks what the menu lists for each dish. It can't know what else a kitchen handles, so anyone with a severe allergy should ask the restaurant."],
  ["Spelling, not meaning", "Search understands typos. It doesn't know that “fritters” means pakoras."],
  ["No real kitchen", "Restaurants and menus are sample data. Order status moves on a timer and no money changes hands."],
  ["The AI still varies", "Its choice of dish and its wording can differ between runs. The safety rules can't, because they are code."],
];

export default function BreakItPage() {
  const results = testResults();
  return (
    <div className="proof">
      <header className="topbar">
        <Link href="/" className="wordmark">
          Genie<small>by Twiggy</small>
        </Link>
        <Link href="/" className="link">
          Order food
        </Link>
      </header>
      <main className="proof-main">
        <h1>Try to break it</h1>
        <p className="proof-lead">
          An AI can be fooled, so Twiggy doesn&apos;t rely on it to keep you safe. Pick an attack: it runs now, against the live server, and you see
          exactly what the server says back.
        </p>
        <Attacks />

        {results.length > 0 && (
          <section>
            <h2>How often Genie gets it right</h2>
            <dl className="scores">
              {results.map((r) => (
                <div key={r.what}>
                  <dt>
                    <strong>{r.score}</strong> {r.what}
                  </dt>
                  <dd>{r.detail}</dd>
                </div>
              ))}
            </dl>
            <p>
              These are our own tests. The full conversations are in the{" "}
              <a href="https://github.com/prajaktashidore01/twiggy-genie-mcp/tree/main/evals/results">reports on GitHub</a>.
            </p>
          </section>
        )}

        <section>
          <h2>What it can&apos;t do yet</h2>
          <dl className="limits">
            {LIMITS.map(([title, text]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>
    </div>
  );
}
