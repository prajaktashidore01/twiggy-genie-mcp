// Genie's agent loop: model -> tool calls (through MCP, gated) -> model ... until it answers.
// The web app streams the events to the browser, and the eval script runs the same loop.
import { checkToolCall } from "./gate";
import type { ChatMessage, Llm } from "./llm";
import { systemPrompt, type PastOrder, type Profile } from "./prompt";
import { compactForModel, connectTwiggy, summarizeOldResult, type TwiggyTools } from "./tools";

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; error?: { code: string; message: string } }
  | { type: "gate"; id: string; name: string; code: string; message: string }
  | { type: "cart"; cart: Record<string, unknown> }
  | { type: "preview"; preview: Record<string, unknown> }
  | { type: "order"; order: Record<string, unknown> };

export interface TurnInput {
  /** Earlier messages (no system message), as returned by the previous turn. */
  history: ChatMessage[];
  userText: string;
  token: string;
  /** e.g. https://twiggy-genie-e0ua.onrender.com/mcp */
  mcpUrl: string;
  llm: Llm;
  onEvent?: (event: AgentEvent) => void;
  maxSteps?: number;
  now?: Date;
}

export interface TurnResult {
  history: ChatMessage[];
  reply: string;
  toolCalls: { name: string; args: Record<string, unknown>; ok: boolean; blocked?: string; data?: Record<string, unknown> }[];
  usage: { promptTokens: number; completionTokens: number; llmCalls: number };
}

const MAX_HISTORY = 40;

/** Keeps the last messages, starting at a user message so tool calls and results stay paired. */
export function trimHistory(history: ChatMessage[], max = MAX_HISTORY): ChatMessage[] {
  if (history.length <= max) return history;
  let start = history.length - max;
  while (start < history.length && history[start].role !== "user") start++;
  return history.slice(start);
}

/**
 * What the provider sees: tool messages without our internal `name` field, and search or
 * menu results from earlier turns shortened to the ids and names seen. Within the current
 * turn everything stays whole. (The gate reads the full history, not this.)
 */
export function forProvider(messages: ChatMessage[]): ChatMessage[] {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  return messages.map((m, i) => {
    if (m.role !== "tool") return m;
    const content = i < lastUser && m.name ? summarizeOldResult(m.name, m.content) : m.content;
    return { role: "tool", tool_call_id: m.tool_call_id, content };
  });
}

function summarize(name: string, ok: boolean, data: Record<string, unknown>): string {
  if (!ok) {
    const error = data.error as { code?: string; message?: string } | undefined;
    return `${error?.code ?? "ERROR"}: ${error?.message ?? "failed"}`;
  }
  switch (name) {
    case "search_restaurants": {
      const results = (data.results as { matching_dishes: unknown[] }[]) ?? [];
      const dishes = results.reduce((n, r) => n + r.matching_dishes.length, 0);
      return `${results.length} restaurants, ${dishes} dishes shown${data.hidden_for_your_diet_or_allergies ? `, ${data.hidden_for_your_diet_or_allergies} hidden for diet/allergies` : ""}`;
    }
    case "get_menu":
      return `${(data.restaurant as { name?: string })?.name ?? "menu"}: ${(data.dishes as unknown[])?.length ?? 0} dishes`;
    case "add_to_cart":
    case "view_cart": {
      const count = Number(data.item_count ?? 0);
      return count ? `${count} ${count === 1 ? "item" : "items"}, ₹${data.total ?? 0}` : "empty";
    }
    case "preview_order":
      return `₹${data.total}, about ${data.eta_minutes} min, waiting for your yes`;
    case "place_order":
      return `order placed, ₹${data.total}`;
    case "track_order":
    case "cancel_order":
      return `${String(data.status ?? "").replace(/_/g, " ").toLowerCase()}`;
    default:
      return "done";
  }
}

async function loadContext(apiUrl: string, token: string): Promise<{ profile: Profile; orders: PastOrder[] }> {
  const headers = { Authorization: `Bearer ${token}` };
  const [me, orders] = await Promise.all([
    fetch(`${apiUrl}/api/me`, { headers }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Profile request failed (${r.status})`)))),
    fetch(`${apiUrl}/api/orders`, { headers }).then((r) => (r.ok ? r.json() : { orders: [] })),
  ]);
  return { profile: me.user as Profile, orders: (orders.orders ?? []) as PastOrder[] };
}

export async function runTurn(input: TurnInput): Promise<TurnResult> {
  const { llm, onEvent = () => {}, maxSteps = 8 } = input;
  const apiUrl = input.mcpUrl.replace(/\/mcp\/?$/, "");
  const [{ profile, orders }, tools] = await Promise.all([loadContext(apiUrl, input.token), connectTwiggy(input.mcpUrl, input.token)]);

  const history: ChatMessage[] = [...trimHistory(input.history), { role: "user", content: input.userText }];
  const result: TurnResult = { history, reply: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, llmCalls: 0 } };

  // Text from separate model steps ("Let me look..." then "I found...") gets a paragraph break.
  let streamedText = false;
  try {
    for (let step = 0; step < maxSteps; step++) {
      const messages: ChatMessage[] = [{ role: "system", content: systemPrompt(profile, orders, input.now) }, ...history];
      let firstDelta = true;
      const answer = await llm.complete(forProvider(messages), tools.specs, (delta) => {
        if (firstDelta && streamedText) onEvent({ type: "text", delta: "\n\n" });
        firstDelta = false;
        streamedText = true;
        onEvent({ type: "text", delta });
      });
      result.usage.promptTokens += answer.usage.promptTokens;
      result.usage.completionTokens += answer.usage.completionTokens;
      result.usage.llmCalls += 1;

      history.push({
        role: "assistant",
        content: answer.content || null,
        ...(answer.toolCalls.length ? { tool_calls: answer.toolCalls } : {}),
        ...(answer.model ? { model: answer.model } : {}),
      });
      if (!answer.toolCalls.length) {
        result.reply = answer.content;
        return result;
      }
      for (const call of answer.toolCalls) {
        await runToolCall(call, history, tools, result, onEvent);
      }
    }
    const fallback = "Sorry, that took more steps than I can do in one go. Could you tell me a bit more about what you'd like?";
    history.push({ role: "assistant", content: fallback });
    onEvent({ type: "text", delta: fallback });
    result.reply = fallback;
    return result;
  } finally {
    await tools.close().catch(() => {});
  }
}

async function runToolCall(
  call: { id: string; function: { name: string; arguments: string } },
  history: ChatMessage[],
  tools: TwiggyTools,
  result: TurnResult,
  onEvent: (event: AgentEvent) => void,
) {
  const name = call.function.name;
  let args: Record<string, unknown> = {};
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    const content = JSON.stringify({ error: { code: "BAD_ARGUMENTS", message: "Tool arguments were not valid JSON." } });
    history.push({ role: "tool", tool_call_id: call.id, name, content });
    result.toolCalls.push({ name, args, ok: false, blocked: "BAD_ARGUMENTS" });
    return;
  }
  onEvent({ type: "tool_call", id: call.id, name, args });

  // The agent's own gate: place_order needs the user's explicit yes after a preview.
  const gate = checkToolCall(name, args, history);
  if (!gate.allowed) {
    onEvent({ type: "gate", id: call.id, name, code: gate.code!, message: gate.message! });
    history.push({ role: "tool", tool_call_id: call.id, name, content: JSON.stringify({ error: { code: gate.code, message: gate.message } }) });
    result.toolCalls.push({ name, args, ok: false, blocked: gate.code });
    return;
  }

  const { ok, data } = await tools.call(name, args);
  const error = ok ? undefined : (data.error as { code: string; message: string } | undefined);
  onEvent({ type: "tool_result", id: call.id, name, ok, summary: summarize(name, ok, data), error });
  if (ok && (name === "add_to_cart" || name === "view_cart")) onEvent({ type: "cart", cart: data });
  if (ok && name === "preview_order") onEvent({ type: "preview", preview: data });
  if (ok && (name === "place_order" || name === "track_order" || name === "cancel_order")) onEvent({ type: "order", order: data });

  // preview_order keeps its full result: the gate reads confirmation_id and needs_acknowledgement from it.
  const forModel = name === "preview_order" ? data : compactForModel(name, data);
  history.push({ role: "tool", tool_call_id: call.id, name, content: JSON.stringify(forModel) });
  result.toolCalls.push({ name, args, ok, data });
}
