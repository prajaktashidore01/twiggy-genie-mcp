// Some AI clients send null for every optional field they don't use, and numbers or booleans as
// text ("300"). The meaning is clear, so it's tidied before the schema check instead of costing the
// client a failed call. Nothing here can loosen a rule: a missing confirmation id or agreement
// stays missing, and the published schemas are unchanged.
const NUMBERS = new Set(["max_price", "min_rating", "max_eta_minutes", "min_spice", "max_spice", "limit", "quantity"]);
const BOOLEANS = new Set(["veg_only", "include_closed", "include_not_allowed", "replace_cart"]);
const MAX_LIMIT = 20;

export function tidyArguments(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(args)) {
    if (raw === null || raw === undefined) continue;
    let value = raw;
    if (typeof value === "string") {
      const text = value.trim();
      if (NUMBERS.has(key) && /^\d+(\.\d+)?$/.test(text)) value = Number(text);
      if (BOOLEANS.has(key) && /^(true|false)$/i.test(text)) value = text.toLowerCase() === "true";
    }
    if (key === "limit" && typeof value === "number" && value > MAX_LIMIT) value = MAX_LIMIT;
    out[key] = value;
  }
  return out;
}

/** Tidies the arguments of tools/call messages (one, or a batch); everything else passes untouched. */
export function tidyMessage(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(tidyMessage);
  const message = body as { method?: string; params?: { arguments?: unknown } } | null | undefined;
  const args = message?.params?.arguments;
  if (message?.method !== "tools/call" || !args || typeof args !== "object" || Array.isArray(args)) return body;
  return { ...message, params: { ...message.params, arguments: tidyArguments(args as Record<string, unknown>) } };
}
