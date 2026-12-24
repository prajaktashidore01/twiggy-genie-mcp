// The visible tool-call trace (G1): one plain-language row per tool call, expandable
// to the exact arguments. Calls held by the confirmation gate show in chilli red.

export interface TraceRow {
  id: string;
  name: string;
  args: Record<string, unknown>;
  state: "running" | "ok" | "fail" | "held";
  summary?: string;
}

const VERBS: Record<string, string> = {
  search_restaurants: "Searched restaurants",
  get_menu: "Opened the menu",
  add_to_cart: "Updated the cart",
  view_cart: "Checked the cart",
  preview_order: "Prepared the order preview",
  place_order: "Placed the order",
  track_order: "Checked the order status",
  cancel_order: "Cancelled the order",
  start_group_order: "Started a group order",
  view_group_order: "Checked the group order",
  add_to_group_order: "Updated the group order",
  preview_group_order: "Prepared the group order preview",
  grounding_check: "Checked Genie's answer",
};

// A refused call didn't do what its verb says.
const REFUSED: Record<string, string> = {
  add_to_cart: "Didn't change the cart",
  place_order: "Didn't place the order",
  cancel_order: "Didn't cancel the order",
};

export function Trace({ rows }: { rows: TraceRow[] }) {
  if (!rows.length) return null;
  return (
    <div className="trace" aria-label="Tools Genie used">
      {rows.map((row) => {
        const label =
          row.state === "held"
            ? `Held: ${row.name.replace(/_/g, " ")}`
            : row.state === "running"
              ? `${VERBS[row.name] ?? row.name}…`
              : ((row.state === "fail" ? REFUSED[row.name] : undefined) ?? VERBS[row.name] ?? row.name);
        return (
          <details key={row.id} className={row.state}>
            <summary>
              <span className="dot" aria-hidden="true" />
              <span>
                {label}
                {row.summary ? `: ${row.summary}` : ""}
              </span>
            </summary>
            <pre>
              <span className="tool-name">{row.name}</span> {JSON.stringify(row.args, null, 2)}
            </pre>
          </details>
        );
      })}
    </div>
  );
}
