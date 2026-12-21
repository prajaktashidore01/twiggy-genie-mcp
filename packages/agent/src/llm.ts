// A small client for any OpenAI-compatible chat completions API with tool calling.
// Works with Gemini (generativelanguage.googleapis.com/v1beta/openai), Groq and OpenRouter,
// so the model is a setting, not a code change.

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /**
   * Provider extras that must be sent back unchanged. Gemini 3 puts its
   * extra_content.google.thought_signature here and rejects the next request without it.
   */
  extra_content?: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  // model: which model wrote this message (kept by us, not sent to the provider)
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; model?: string }
  | { role: "tool"; tool_call_id: string; name?: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters?: Record<string, unknown> };
}

export interface LlmConfig {
  baseUrl: string; // e.g. https://generativelanguage.googleapis.com/v1beta/openai
  apiKey: string;
  model: string; // e.g. gemini-3.8-flash
  /** Tried in order when the main model is overloaded (503/429/5xx). */
  fallbackModels?: string[];
  temperature?: number;
  /** Retries per model before moving to the next one. */
  retries?: number;
  /** Base wait between retries, doubled each time. Tests set it to 0. */
  retryDelayMs?: number;
  /** Gemini 3 "thinks" before answering. "low" keeps each step fast; leave unset for other providers. */
  reasoningEffort?: "low" | "medium" | "high";
  /** Give up on one request (and try again / fall back) after this long without a first byte. */
  timeoutMs?: number;
  /** Gemini 3 thought signatures: echo them back, and use Google's skip value where none is valid. */
  geminiSignatures?: boolean;
  /** Cap on output tokens per call. Groq's free tier refuses calls that could exceed its per-minute output limit. */
  maxTokens?: number;
  /** Stop trying this provider's models after this long and move to `backup`. */
  budgetMs?: number;
  /** A second provider (e.g. Groq) used when every model here is busy or too slow. */
  backup?: LlmConfig;
}

/** An error that says "try again later or elsewhere" rather than "this request is wrong". */
class BusyError extends Error {}

/** A per-day quota is used up: retrying today is pointless, another provider may still work. */
export class DailyLimitError extends BusyError {}

/** "try again in 1h2m3.5s" / "in 19.7s" -> seconds. */
export function parseWait(text: string): number {
  const match = /try again in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i.exec(text);
  if (!match || !match[1]) return NaN;
  const [, h, m, sec] = /(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/.exec(match[1]) ?? [];
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(sec ?? 0);
}

/** Google's documented value for a tool call whose real thought signature isn't available. */
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

/**
 * Prepares the history for one model: drops our own bookkeeping fields and makes sure every
 * Gemini tool-call turn carries a thought signature that this model will accept. A signature
 * from a different model (after a fallback) or a missing one becomes Google's skip value.
 */
export function messagesFor(messages: ChatMessage[], model: string, geminiSignatures: boolean): ChatMessage[] {
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    const { model: author, ...rest } = m;
    if (!rest.tool_calls?.length) return rest;
    if (!geminiSignatures) {
      // Other providers don't know extra_content and may reject it.
      return { ...rest, tool_calls: rest.tool_calls.map(({ extra_content: _drop, ...call }) => call) };
    }
    const sameModel = author === model;
    const calls = rest.tool_calls.map((call, i) => {
      const signature = (call.extra_content?.google as { thought_signature?: string } | undefined)?.thought_signature;
      // Gemini signs only the first of parallel calls, so only the first needs one.
      if (i > 0 && !signature) return call;
      if (signature && sameModel) return call;
      return { ...call, extra_content: { ...call.extra_content, google: { thought_signature: SKIP_SIGNATURE } } };
    });
    return { ...rest, tool_calls: calls };
  });
}

export interface LlmResult {
  content: string;
  toolCalls: ToolCall[];
  usage: { promptTokens: number; completionTokens: number };
  /** The model that actually answered (the main one or a fallback). */
  model?: string;
}

/** Anything that can answer a chat request. Tests pass a scripted fake. */
export interface Llm {
  complete(messages: ChatMessage[], tools: ToolSpec[], onText?: (delta: string) => void): Promise<LlmResult>;
}

export function llmFromEnv(env: Record<string, string | undefined> = process.env): LlmConfig {
  const apiKey = env.LLM_API_KEY ?? env.GEMINI_API_KEY ?? "";
  if (!apiKey) throw new Error("Set LLM_API_KEY (your Gemini or Groq key).");
  const baseUrl = (env.LLM_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, "");
  const isGemini = baseUrl.includes("generativelanguage.googleapis.com");
  return {
    baseUrl,
    apiKey,
    model: env.LLM_MODEL ?? "gemini-3.8-flash",
    fallbackModels: (env.LLM_FALLBACK_MODELS ?? "gemini-3.7-flash,gemini-3.5-flash")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
    temperature: env.LLM_TEMPERATURE ? Number(env.LLM_TEMPERATURE) : 0.2,
    reasoningEffort: ((env.LLM_REASONING_EFFORT ?? (isGemini ? "low" : "")) || undefined) as LlmConfig["reasoningEffort"],
    timeoutMs: env.LLM_TIMEOUT_MS ? Number(env.LLM_TIMEOUT_MS) : 20000,
    retries: env.LLM_RETRIES ? Number(env.LLM_RETRIES) : 1,
    budgetMs: env.LLM_BUDGET_MS ? Number(env.LLM_BUDGET_MS) : 40000,
    geminiSignatures: isGemini,
    maxTokens: env.LLM_MAX_TOKENS ? Number(env.LLM_MAX_TOKENS) : 800,
    backup: backupFromEnv(env),
  };
}

/** Optional second provider: LLM_BACKUP_BASE_URL, LLM_BACKUP_API_KEY, LLM_BACKUP_MODEL. */
function backupFromEnv(env: Record<string, string | undefined>): LlmConfig | undefined {
  const apiKey = env.LLM_BACKUP_API_KEY;
  const model = env.LLM_BACKUP_MODEL;
  if (!apiKey || !model) return undefined;
  const baseUrl = (env.LLM_BACKUP_BASE_URL ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
  const isGemini = baseUrl.includes("generativelanguage.googleapis.com");
  return {
    baseUrl,
    apiKey,
    model,
    fallbackModels: (env.LLM_BACKUP_FALLBACK_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean),
    temperature: env.LLM_TEMPERATURE ? Number(env.LLM_TEMPERATURE) : 0.2,
    reasoningEffort: (env.LLM_BACKUP_REASONING_EFFORT || undefined) as LlmConfig["reasoningEffort"],
    timeoutMs: 20000,
    retries: 1,
    budgetMs: 40000,
    geminiSignatures: isGemini,
    maxTokens: env.LLM_MAX_TOKENS ? Number(env.LLM_MAX_TOKENS) : 800,
  };
}

// Overloaded or rate-limited: worth waiting and retrying, or trying another model.
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends the request, retrying busy responses (503 "high demand", 429 ...) with a growing
 * wait, then moving to the fallback models. Only a response that has started streaming
 * is used, so a retry never duplicates text the user already saw.
 */
async function startStream(
  config: LlmConfig,
  messages: ChatMessage[],
  payload: Record<string, unknown>,
): Promise<{ response: Response; model: string }> {
  const models = [config.model, ...(config.fallbackModels ?? []).filter((m) => m !== config.model)];
  const retries = config.retries ?? 1;
  const baseDelay = config.retryDelayMs ?? 1000;
  const started = Date.now();
  let lastError = "";
  let dailyLimited = 0;
  for (const model of models) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (config.budgetMs && Date.now() - started > config.budgetMs) {
        throw new BusyError(`${lastError || "LLM busy"} (gave up after ${Math.round((Date.now() - started) / 1000)}s)`);
      }
      let response: Response;
      // Abort if the provider hasn't even started answering in time; then retry or fall back.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 20000);
      try {
        response = await fetch(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
          body: JSON.stringify({
            ...payload,
            model,
            messages: messagesFor(messages, model, config.geminiSignatures ?? false),
            ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
            ...(config.maxTokens ? { max_tokens: config.maxTokens } : {}),
          }),
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        const timedOut = controller.signal.aborted;
        lastError = timedOut ? `${model} didn't answer within ${Math.round((config.timeoutMs ?? 20000) / 1000)}s` : `network error: ${(error as Error).message}`;
        console.warn(`[llm] ${lastError}, ${attempt < retries ? "retrying" : "trying the next model"}`);
        if (attempt < retries) await sleep(baseDelay * 2 ** attempt);
        continue;
      }
      clearTimeout(timer);
      if (response.ok && response.body) return { response, model };
      const detail = await response.text().catch(() => "");
      lastError = `LLM request failed (${response.status}) for ${model}: ${detail.slice(0, 300)}`;
      if (!RETRYABLE.has(response.status)) throw new Error(lastError);
      // Rate limits say how long to wait (Retry-After, in seconds). Short waits are worth it.
      // A daily quota won't clear by retrying: skip straight to the next model (each has its own quota).
      if (response.status === 429 && /per day|\bRPD\b|\bTPD\b|exceeded your current quota/i.test(detail)) {
        const resetIn = /try again in ([\dhms.]+)/i.exec(detail)?.[1];
        lastError = `${model} reached its daily limit${resetIn ? `, resets in about ${resetIn.replace(/\.$/, "")}` : ""}`;
        dailyLimited++;
        console.warn(`[llm] ${lastError}, trying the next model`);
        break;
      }
      // Header first; Groq also writes it in the message ("Please try again in 19.7s" or "1m2.5s").
      const retryAfter = Number(response.headers.get("retry-after")) || parseWait(detail);
      const maxWait = config.budgetMs && config.budgetMs > 60000 ? 60 : 20;
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= maxWait ? retryAfter * 1000 : baseDelay * 2 ** attempt;
      console.warn(
        `[llm] ${model} ${response.status === 429 ? "is rate-limited" : "is busy"} (${response.status}), ${attempt < retries ? `retrying in ${Math.round(wait / 1000)}s` : "trying the next model"}`,
      );
      if (attempt < retries) await sleep(config.retryDelayMs === 0 ? 0 : wait);
    }
  }
  if (dailyLimited === models.length) throw new DailyLimitError(lastError);
  throw new BusyError(lastError || "LLM request failed");
}

/** Main provider first; if it is busy or too slow, the backup provider. */
async function startWithBackup(config: LlmConfig, messages: ChatMessage[], payload: Record<string, unknown>) {
  try {
    return await startStream(config, messages, payload);
  } catch (error) {
    if (!(error instanceof BusyError) || !config.backup) throw error;
    console.warn(`[llm] ${error.message}. Switching to the backup provider (${config.backup.model}).`);
    return startStream(config.backup, messages, payload);
  }
}

/** Streams a completion: text deltas go to onText as they arrive, tool calls are collected. */
export function openAiCompatible(config: LlmConfig): Llm {
  return {
    async complete(messages, tools, onText) {
      const { response, model } = await startWithBackup(config, messages, {
        tools: tools.length ? tools : undefined,
        tool_choice: tools.length ? "auto" : undefined,
        temperature: config.temperature ?? 0.2,
        stream: true,
        stream_options: { include_usage: true },
      });

      let content = "";
      const calls = new Map<number, ToolCall>();
      const usage = { promptTokens: 0, completionTokens: 0 };
      const decoder = new TextDecoder();
      let buffer = "";

      const handle = (line: string) => {
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") return;
        const chunk = JSON.parse(data);
        if (chunk.usage) {
          usage.promptTokens = chunk.usage.prompt_tokens ?? usage.promptTokens;
          usage.completionTokens = chunk.usage.completion_tokens ?? usage.completionTokens;
        }
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) return;
        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          onText?.(delta.content);
        }
        for (const [position, part] of (delta.tool_calls ?? []).entries()) {
          // Some providers send an index, some send each call whole without one.
          const index = typeof part.index === "number" ? part.index : calls.size + position;
          const existing = calls.get(index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
          if (part.id) existing.id = part.id;
          if (part.function?.name) existing.function.name += part.function.name;
          if (part.function?.arguments) existing.function.arguments += part.function.arguments;
          if (part.extra_content) existing.extra_content = { ...existing.extra_content, ...part.extra_content };
          calls.set(index, existing);
        }
      };

      const reader = response.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) handle(line.trim());
      }
      if (buffer.trim()) handle(buffer.trim());

      const toolCalls = [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([i, c]) => ({ ...c, id: c.id || `call_${i}_${Date.now()}` }));
      return { content, toolCalls, usage, model };
    },
  };
}
