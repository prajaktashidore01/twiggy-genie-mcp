// Genie's agent, built on the Vercel AI SDK: a ToolLoopAgent that calls the Twiggy MCP
// tools (as the signed-in user) until it can answer. Every tool call first passes our
// confirmation gate, plugged in as the agent's tool-approval policy. The web app streams
// the events to the browser, and the eval script runs the same agent.
import { isStepCount, ToolLoopAgent, type LanguageModel, type ModelMessage } from "ai";
import { gateApproval, messageText, toolOutputValue } from "./gate";
import { systemPrompt, type Moment, type PastOrder, type Profile } from "./prompt";
import { connectTwiggy, summarizeOldResult, twiggyTools, type ToolResult } from "./tools";

export type ChatMessage = ModelMessage;

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; error?: { code: string; message: string } }
  | { type: "gate"; id: string; name: string; code: string; message: string }
  | { type: "cart"; cart: Record<string, unknown> }
  | { type: "preview"; preview: Record<string, unknown> }
  | { type: "order"; order: Record<string, unknown> };

export interface TurnInput {
  /** Earlier messages (AI SDK model messages), as returned by the previous turn. */
  history: ModelMessage[];
  userText: string;
  token: string;
  /** e.g. https://twiggy-genie-e0ua.onrender.com/mcp */
  mcpUrl: string;
  /** Any AI SDK language model; see createModel() for Gemini/Groq with fallbacks. */
  model: LanguageModel;
  onEvent?: (event: AgentEvent) => void;
  maxSteps?: number;
  now?: Date;
  /** Stops the turn (model calls and tools) when aborted, e.g. a deadline before the host's limit. */
  signal?: AbortSignal;
}

export interface TurnResult {
  history: ModelMessage[];
  reply: string;
  toolCalls: { name: string; args: Record<string, unknown>; ok: boolean; blocked?: string; data?: Record<string, unknown> }[];
  usage: { promptTokens: number; completionTokens: number; llmCalls: number };
}

const MAX_HISTORY = 40;

/** Keeps the last messages, starting at a user message so tool calls and results stay paired. */
export function trimHistory(history: ModelMessage[], max = MAX_HISTORY): ModelMessage[] {
  if (history.length <= max) return history;
  let start = history.length - max;
  while (start < history.length && history[start].role !== "user") start++;
  return history.slice(start);
}

/**
 * What the model sees of earlier turns: search and menu results shortened to the ids and
 * names seen, which keeps requests small for free-tier rate limits. The current turn and
 * previews stay whole (the gate reads the confirmation id).
 */
export function shortenEarlierTurns(messages: ModelMessage[]): ModelMessage[] {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  return messages.map((m, i) => {
    if (m.role !== "tool" || i > lastUser) return m;
    return {
      ...m,
      content: m.content.map((part) => {
        if (part.type !== "tool-result" || (part.toolName !== "search_restaurants" && part.toolName !== "get_menu")) return part;
        const value = toolOutputValue(part.output);
        return { ...part, output: { type: "text" as const, value: summarizeOldResult(part.toolName, JSON.stringify(value ?? {})) } };
      }),
    };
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
      const n = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
      if (!results.length) return `nothing found${data.try_without ? ", with hints on what to relax" : ""}`;
      return `${n(results.length, "restaurant")}, ${dishes} ${dishes === 1 ? "dish" : "dishes"} shown${data.hidden_for_your_diet_or_allergies ? `, ${data.hidden_for_your_diet_or_allergies} hidden for diet/allergies` : ""}`;
    }
    case "get_menu":
      return `${(data.restaurant as { name?: string })?.name ?? "menu"}: ${(data.dishes as unknown[])?.length ?? 0} dishes`;
    case "add_to_cart":
    case "view_cart": {
      const count = Number(data.item_count ?? 0);
      return count ? `${count} ${count === 1 ? "item" : "items"}, ₹${data.total ?? 0}` : "empty";
    }
    case "preview_order":
    case "preview_group_order":
      return `₹${data.total}, about ${data.eta_minutes} min, waiting for your yes`;
    case "start_group_order":
    case "view_group_order":
    case "add_to_group_order":
      return `group ${data.code}: ${(data.members as unknown[] | undefined)?.length ?? 0} people, ${data.item_count ?? 0} items, ₹${data.total ?? 0}`;
    case "place_order":
      return `order placed, ₹${data.total}`;
    case "track_order":
    case "cancel_order":
      return `${String(data.status ?? "").replace(/_/g, " ").toLowerCase()}`;
    default:
      return "done";
  }
}

async function loadContext(apiUrl: string, token: string): Promise<{ profile: Profile; orders: PastOrder[]; now: Moment | undefined }> {
  const headers = { Authorization: `Bearer ${token}` };
  const [me, orders, now] = await Promise.all([
    fetch(`${apiUrl}/api/me`, { headers }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Profile request failed (${r.status})`)))),
    fetch(`${apiUrl}/api/orders`, { headers }).then((r) => (r.ok ? r.json() : { orders: [] })),
    // meal time and weather, for suggestions; optional
    fetch(`${apiUrl}/api/context`, { headers })
      .then((r) => (r.ok ? (r.json() as Promise<Moment>) : undefined))
      .catch(() => undefined),
  ]);
  return { profile: me.user as Profile, orders: (orders.orders ?? []) as PastOrder[], now };
}

const parseGate = (reason: string | undefined) => {
  const [, code = "BLOCKED", message = reason ?? "Blocked"] = /^([A-Z_]+):\s*(.*)$/s.exec(reason ?? "") ?? [];
  return { code, message };
};

export async function runTurn(input: TurnInput): Promise<TurnResult> {
  const { model, onEvent = () => {}, maxSteps = 8 } = input;
  const apiUrl = input.mcpUrl.replace(/\/mcp\/?$/, "");
  const [{ profile, orders, now: moment }, connection] = await Promise.all([loadContext(apiUrl, input.token), connectTwiggy(input.mcpUrl, input.token)]);

  const messages: ModelMessage[] = [...trimHistory(input.history), { role: "user", content: input.userText }];
  const result: TurnResult = { history: messages, reply: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, llmCalls: 0 } };
  const fullResults = new Map<string, ToolResult>();

  const agent = new ToolLoopAgent({
    model,
    instructions: systemPrompt(profile, orders, input.now, moment),
    tools: twiggyTools(connection, (id, _name, r) => fullResults.set(id, r)),
    // The confirmation gate decides, in code, whether each tool call may run.
    toolApproval: gateApproval,
    // One tool at a time, in the order the model asked: add_to_cart must finish before preview_order.
    toolCallConcurrency: 1,
    stopWhen: isStepCount(maxSteps),
    // Retries, fallbacks and the backup provider live in createModel().
    maxRetries: 0,
    // Errors reach the caller through the stream (and its clear message); no stack dump in the console.
    onError: () => {},
  });

  try {
    const stream = await agent.stream({ messages: shortenEarlierTurns(messages), abortSignal: input.signal });
    let streamedText = false;
    let stepStarted = false;
    let stepText = "";
    let finishReason = "";
    const args = new Map<string, Record<string, unknown>>();

    for await (const part of stream.fullStream) {
      switch (part.type) {
        case "start-step":
          stepStarted = true;
          stepText = "";
          break;
        case "text-delta": {
          if (!part.text) break;
          // Text from separate model steps ("Let me look..." then "I found...") gets a paragraph break.
          if (stepStarted && streamedText) onEvent({ type: "text", delta: "\n\n" });
          stepStarted = false;
          streamedText = true;
          stepText += part.text;
          onEvent({ type: "text", delta: part.text });
          break;
        }
        case "tool-call": {
          const callArgs = (part.input ?? {}) as Record<string, unknown>;
          args.set(part.toolCallId, callArgs);
          onEvent({ type: "tool_call", id: part.toolCallId, name: part.toolName, args: callArgs });
          break;
        }
        case "tool-approval-response": {
          if (part.approved) break;
          const { code, message } = parseGate(part.reason);
          const call = part.toolCall;
          onEvent({ type: "gate", id: call.toolCallId, name: call.toolName, code, message });
          result.toolCalls.push({ name: call.toolName, args: (call.input ?? {}) as Record<string, unknown>, ok: false, blocked: code });
          break;
        }
        case "tool-result": {
          const name = part.toolName;
          const full = fullResults.get(part.toolCallId) ?? { ok: true, data: (part.output ?? {}) as Record<string, unknown> };
          const { ok, data } = full;
          const error = ok ? undefined : (data.error as { code: string; message: string } | undefined);
          onEvent({ type: "tool_result", id: part.toolCallId, name, ok, summary: summarize(name, ok, data), error });
          if (ok && (name === "add_to_cart" || name === "view_cart")) onEvent({ type: "cart", cart: data });
          if (ok && (name === "preview_order" || name === "preview_group_order")) onEvent({ type: "preview", preview: data });
          if (ok && (name === "place_order" || name === "track_order" || name === "cancel_order")) onEvent({ type: "order", order: data });
          result.toolCalls.push({ name, args: args.get(part.toolCallId) ?? {}, ok, data });
          break;
        }
        case "tool-error": {
          const message = part.error instanceof Error ? part.error.message : String(part.error);
          const code = /invalid|parse|schema|type validation/i.test(message) ? "BAD_ARGUMENTS" : "TOOL_FAILED";
          onEvent({ type: "tool_result", id: part.toolCallId, name: part.toolName, ok: false, summary: `${code}: ${message.slice(0, 120)}`, error: { code, message } });
          result.toolCalls.push({ name: part.toolName, args: args.get(part.toolCallId) ?? ((part.input ?? {}) as Record<string, unknown>), ok: false, blocked: code === "BAD_ARGUMENTS" ? code : undefined });
          break;
        }
        case "finish-step":
          result.usage.llmCalls += 1;
          result.usage.promptTokens += part.usage.inputTokens ?? 0;
          result.usage.completionTokens += part.usage.outputTokens ?? 0;
          finishReason = part.finishReason;
          break;
        case "error":
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
      }
    }

    result.history = [...messages, ...(await stream.responseMessages)];
    if (finishReason !== "tool-calls") await previewIfMissing(connection, result, onEvent);
    if (finishReason === "tool-calls") {
      // Stopped by the step limit while still calling tools.
      const fallback = "Sorry, that took more steps than I can do in one go. Could you tell me a bit more about what you'd like?";
      result.history.push({ role: "assistant", content: fallback });
      onEvent({ type: "text", delta: streamedText ? `\n\n${fallback}` : fallback });
      result.reply = fallback;
    } else {
      result.reply = stepText;
    }
    return result;
  } finally {
    await connection.close().catch(() => {});
  }
}

/**
 * Safety net for "Shall I place it?" without a preview. The model sometimes changes the cart
 * and asks for a yes without calling preview_order, so there's no confirmation id and the
 * user's yes can't order anything. If this turn changed the cart and no preview followed,
 * the preview is made here, as if Genie had called it before its reply: the user sees the
 * ticket, and their yes works. Nothing is ordered: place_order still needs that yes.
 */
async function previewIfMissing(
  connection: { call(name: string, args: Record<string, unknown>): Promise<ToolResult> },
  result: TurnResult,
  onEvent: (event: AgentEvent) => void,
): Promise<void> {
  const calls = result.toolCalls;
  const lastIndex = (name: string) => calls.map((c) => c.ok && c.name === name).lastIndexOf(true);
  const lastChange = lastIndex("add_to_cart");
  const lastPreview = lastIndex("preview_order");
  if (lastChange < 0 || lastPreview > lastChange || calls.some((c) => c.ok && c.name === "place_order")) return;

  const preview = await connection.call("preview_order", {}).catch(() => null);
  if (!preview?.ok) return; // e.g. the cart is empty again
  const id = `auto_preview_${Date.now()}`;
  const call: ModelMessage = { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "preview_order", input: {} }] };
  const output: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "preview_order", output: { type: "json", value: preview.data as never } }] };
  // Before Genie's closing words, where its own preview_order call would have been.
  const at = result.history.length - (result.history.at(-1)?.role === "assistant" ? 1 : 0);
  result.history.splice(at, 0, call, output);
  result.toolCalls.push({ name: "preview_order", args: {}, ok: true, data: preview.data });
  onEvent({ type: "tool_call", id, name: "preview_order", args: {} });
  onEvent({ type: "tool_result", id, name: "preview_order", ok: true, summary: summarize("preview_order", true, preview.data) });
  onEvent({ type: "preview", preview: preview.data });
}

export { messageText };
