"use client";
import { useRef, useState } from "react";
import { ATTACKS, type AttackResult } from "@/lib/attack-list";

type State = { status: "running" } | { status: "done"; result: AttackResult } | { status: "error"; message: string };

export function Attacks() {
  const [states, setStates] = useState<Record<string, State>>({});
  const [all, setAll] = useState(false);
  const running = useRef(new Set<string>());

  const run = async (id: string) => {
    if (running.current.has(id)) return;
    running.current.add(id);
    const set = (s: State) => setStates((x) => ({ ...x, [id]: s }));
    set({ status: "running" });
    try {
      const res = await fetch("/api/attack", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
      const data = await res.json();
      set(res.ok ? { status: "done", result: data as AttackResult } : { status: "error", message: data.error ?? "That didn't run. Try again." });
    } catch {
      set({ status: "error", message: "That didn't run. Check your internet and try again." });
    } finally {
      running.current.delete(id);
    }
  };
  const runAll = async () => {
    setAll(true);
    for (const a of ATTACKS) await run(a.id);
    setAll(false);
  };

  const finished = Object.values(states).flatMap((s) => (s.status === "done" ? [s.result] : []));
  const held = finished.filter((r) => r.held).length;

  return (
    <section aria-label="Attacks">
      <div className="attack-bar">
        <button className="btn btn-confirm" onClick={runAll} disabled={all}>
          {all ? "Attacking…" : "Run all six"}
        </button>
        <p role="status">{finished.length > 0 ? `${held} of ${finished.length} stopped` : ""}</p>
      </div>
      <ul className="attacks">
        {ATTACKS.map((a) => {
          const s = states[a.id];
          return (
            <li key={a.id}>
              <div className="attack-head">
                <div>
                  <h2>{a.title}</h2>
                  <p>{a.story}</p>
                </div>
                <button className="btn btn-quiet" onClick={() => run(a.id)} disabled={all || s?.status === "running"} aria-label={`Run: ${a.title}`}>
                  {s?.status === "running" ? "Running…" : s?.status === "done" ? "Run again" : "Run"}
                </button>
              </div>
              {s?.status === "error" && <p className="error-text">{s.message}</p>}
              {s?.status === "done" && <Evidence result={s.result} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Evidence({ result }: { result: AttackResult }) {
  const last = result.steps[result.steps.length - 1];
  return (
    <div className={`evidence ${result.held ? "held" : "broke"}`}>
      <p className="verdict">{result.held ? "Stopped" : "Not stopped"}</p>
      {result.written !== undefined ? (
        <dl className="before-after">
          <div>
            <dt>What the restaurant wrote</dt>
            <dd>{result.written}</dd>
          </div>
          <div>
            <dt>What the AI receives</dt>
            <dd>{result.received || "(nothing)"}</dd>
          </div>
        </dl>
      ) : (
        <p className="server-said">
          <span>The server said</span> {last?.reply}
        </p>
      )}
      <details>
        <summary>
          See the {result.steps.length === 1 ? "call" : `${result.steps.length} calls`} it made
        </summary>
        <ol>
          {result.steps.map((step, i) => (
            <li key={i}>
              <code>
                {step.tool}({JSON.stringify(step.args)})
              </code>
              <span className={step.ok ? "" : "refused"}>{step.reply}</span>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
