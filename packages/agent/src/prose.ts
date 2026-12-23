// Models sometimes write a tool call as text: `{"to":"functions.preview_order","json":{}}`, or an
// invented result. Genie never needs a "{" in a reply, so anything in braces is left out: of the
// stream the user sees, and of the history, where the model would copy its own mistake.
import type { ModelMessage } from "ai";

/** Returns a filter for text deltas: drops everything inside { }, across deltas. */
export function proseStream(): (delta: string) => string {
  let depth = 0;
  return (delta) => {
    let out = "";
    for (const ch of delta) {
      if (ch === "{") depth++;
      else if (ch === "}") depth = Math.max(0, depth - 1);
      else if (depth === 0) out += ch;
    }
    return out;
  };
}

export function proseOnly<T extends ModelMessage>(messages: T[]): T[] {
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    if (typeof m.content === "string") return { ...m, content: proseStream()(m.content) };
    return { ...m, content: m.content.map((p) => (p.type === "text" ? { ...p, text: proseStream()(p.text) } : p)) };
  });
}
