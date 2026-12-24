// The language model behind Genie, built on the Vercel AI SDK providers.
//
// Gemini uses @ai-sdk/google (which also handles Gemini 3 thought signatures), Groq uses
// @ai-sdk/groq, and anything else OpenAI-compatible (OpenRouter, ...) uses
// @ai-sdk/openai-compatible. So the model is a setting, not a code change.
//
// On top of the providers sits one small resilience layer, because free tiers are busy:
// retry a 503/429 (honouring the wait the provider asks for), move to the fallback models,
// then to a backup provider. A used-up daily quota skips straight to the next model.
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { simulateStreamingMiddleware, wrapLanguageModel } from "ai";
import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4StreamPart,
  type SharedV4ProviderOptions,
} from "@ai-sdk/provider";

export type ProviderKind = "google" | "groq" | "openai-compatible";

export interface ModelConfig {
  provider: ProviderKind;
  baseUrl: string;
  apiKey: string;
  /** e.g. gemini-3.8-flash or openai/gpt-oss-120b */
  model: string;
  /** Tried in order when the main model is busy (503/429/5xx) or out of quota for the day. */
  fallbackModels?: string[];
  temperature?: number;
  /** Retries per model before moving to the next one. */
  retries?: number;
  /** Base wait between retries, doubled each time. Tests set it to 0. */
  retryDelayMs?: number;
  /** Gemini 3 and gpt-oss "think" first: "low" keeps each step fast. */
  reasoningEffort?: "low" | "medium" | "high";
  /** Give up on one request (then retry or fall back) when the provider hasn't answered by then. */
  timeoutMs?: number;
  /** Cap on output tokens per call (Groq's free tier refuses calls that could exceed its limit). */
  maxTokens?: number;
  /** Stop trying this provider's models after this long and move to `backup`. */
  budgetMs?: number;
  /** A second provider (e.g. Groq) used when every model above is busy or too slow. */
  backup?: ModelConfig;
  /**
   * Ask for whole answers instead of a stream (the agent still sees a stream). For providers
   * whose streams end oddly, and for evals, which don't need tokens as they arrive.
   */
  noStreaming?: boolean;
}

/** Optional hooks: the eval script uses them to pace requests and count tokens per model. */
export interface ModelHooks {
  beforeCall?(options: LanguageModelV4CallOptions): Promise<void> | void;
  onUsage?(model: string, inputTokens: number, outputTokens: number): void;
}

/** "Try again later or elsewhere", as opposed to "this request is wrong". */
export class BusyError extends Error {}

/** A per-day quota is used up: retrying today is pointless, another model may still work. */
export class DailyLimitError extends BusyError {}

/** "try again in 1h2m3.5s" (Groq) / "Please retry in 37.5s" (Gemini) -> seconds. */
export function parseWait(text: string): number {
  const match = /(?:try again|retry) in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i.exec(text);
  if (!match || !match[1]) return NaN;
  const [, h, m, sec] = /(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/.exec(match[1]) ?? [];
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(sec ?? 0);
}

/** 52000.47 -> "14h 27m"; 95 -> "2m". */
export function humanWait(seconds: number): string {
  const total = Math.ceil(seconds / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${Math.max(1, m)}m`;
}

const GEMINI_HOST = "generativelanguage.googleapis.com";

function providerKind(baseUrl: string, explicit?: string): ProviderKind {
  if (explicit === "google" || explicit === "groq" || explicit === "openai-compatible") return explicit;
  if (baseUrl.includes(GEMINI_HOST)) return "google";
  if (baseUrl.includes("groq.com")) return "groq";
  return "openai-compatible";
}

const list = (value: string | undefined, fallback = "") =>
  (value ?? fallback)
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

/** Reads LLM_* (and LLM_BACKUP_*) settings: the same variables as before the AI SDK. */
export function modelConfigFromEnv(env: Record<string, string | undefined> = process.env): ModelConfig {
  const apiKey = env.LLM_API_KEY ?? env.GEMINI_API_KEY ?? "";
  if (!apiKey) throw new Error("Set LLM_API_KEY (your Gemini or Groq key).");
  const baseUrl = (env.LLM_BASE_URL ?? `https://${GEMINI_HOST}/v1beta/openai`).replace(/\/$/, "");
  const provider = providerKind(baseUrl, env.LLM_PROVIDER);
  return {
    provider,
    baseUrl,
    apiKey,
    model: env.LLM_MODEL ?? "gemini-3.8-flash",
    fallbackModels: list(env.LLM_FALLBACK_MODELS, provider === "google" ? "gemini-3.7-flash,gemini-3.5-flash" : ""),
    temperature: env.LLM_TEMPERATURE ? Number(env.LLM_TEMPERATURE) : 0.2,
    reasoningEffort: ((env.LLM_REASONING_EFFORT ?? (provider === "google" ? "low" : "")) || undefined) as ModelConfig["reasoningEffort"],
    // Fits Vercel's 60 s limit: about 25 s on the main provider, then about 20 s on the backup.
    timeoutMs: env.LLM_TIMEOUT_MS ? Number(env.LLM_TIMEOUT_MS) : 15000,
    retries: env.LLM_RETRIES ? Number(env.LLM_RETRIES) : 1,
    budgetMs: env.LLM_BUDGET_MS ? Number(env.LLM_BUDGET_MS) : 25000,
    maxTokens: env.LLM_MAX_TOKENS ? Number(env.LLM_MAX_TOKENS) : 800,
    noStreaming: env.LLM_NO_STREAMING === "1",
    backup: backupChainFromEnv(env),
  };
}

/**
 * Optional backup providers, tried in order when the one before is busy, slow or out of quota:
 * LLM_BACKUP_* (e.g. Gemini), then LLM_BACKUP2_* (e.g. Cerebras), then LLM_BACKUP3_*. Each needs
 * _API_KEY and _MODEL; _BASE_URL, _FALLBACK_MODELS, _REASONING_EFFORT and _NO_STREAMING=1 are optional.
 */
function backupChainFromEnv(env: Record<string, string | undefined>): ModelConfig | undefined {
  return [backupFromEnv(env, "LLM_BACKUP_", 20000), backupFromEnv(env, "LLM_BACKUP2_", 15000), backupFromEnv(env, "LLM_BACKUP3_", 15000)]
    .filter((b): b is ModelConfig => Boolean(b))
    .reduceRight<ModelConfig | undefined>((next, b) => ({ ...b, backup: next }), undefined);
}

function backupFromEnv(env: Record<string, string | undefined>, prefix: string, budgetMs: number): ModelConfig | undefined {
  const apiKey = env[`${prefix}API_KEY`];
  const model = env[`${prefix}MODEL`];
  if (!apiKey || !model) return undefined;
  const baseUrl = (env[`${prefix}BASE_URL`] ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
  return {
    provider: providerKind(baseUrl, env[`${prefix}PROVIDER`]),
    baseUrl,
    apiKey,
    model,
    fallbackModels: list(env[`${prefix}FALLBACK_MODELS`]),
    temperature: env.LLM_TEMPERATURE ? Number(env.LLM_TEMPERATURE) : 0.2,
    reasoningEffort: (env[`${prefix}REASONING_EFFORT`] || undefined) as ModelConfig["reasoningEffort"],
    timeoutMs: 15000,
    retries: 1,
    budgetMs,
    maxTokens: env.LLM_MAX_TOKENS ? Number(env.LLM_MAX_TOKENS) : 800,
    noStreaming: env[`${prefix}NO_STREAMING`] === "1",
  };
}

/** One AI SDK model for a provider config. */
export function providerModel(config: ModelConfig, modelId: string): LanguageModelV4 {
  switch (config.provider) {
    case "google":
      // The native Gemini API; an OpenAI-compatibility URL from older settings is ignored.
      return createGoogleGenerativeAI({
        apiKey: config.apiKey,
        ...(config.baseUrl.includes(GEMINI_HOST) ? {} : { baseURL: config.baseUrl }),
      })(modelId);
    case "groq":
      return createGroq({ apiKey: config.apiKey, baseURL: config.baseUrl })(modelId);
    default:
      return createOpenAICompatible({ name: "llm", baseURL: config.baseUrl, apiKey: config.apiKey, includeUsage: true })(modelId);
  }
}

/** Per-provider settings: Gemini's thinking level, Groq's reasoning effort. */
export function providerOptionsFor(config: ModelConfig): SharedV4ProviderOptions {
  if (!config.reasoningEffort) return {};
  switch (config.provider) {
    case "google":
      return { google: { thinkingConfig: { thinkingLevel: config.reasoningEffort } } };
    case "groq":
      return { groq: { reasoningEffort: config.reasoningEffort } };
    default:
      return { llm: { reasoningEffort: config.reasoningEffort } };
  }
}

/**
 * Groq (and other OpenAI-style APIs) check tool calls against the schema on their side, and
 * models often send null for an optional filter ("max_price": null), which fails that check.
 * So for those providers, optional properties also accept null; the tool code drops nulls.
 */
export function allowNullForOptional(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  const s = schema as { type?: unknown; properties?: Record<string, Record<string, unknown>>; required?: string[] };
  if (s.type !== "object" || !s.properties) return schema;
  const required = new Set(s.required ?? []);
  const properties = Object.fromEntries(
    Object.entries(s.properties).map(([key, prop]) => {
      if (required.has(key) || typeof prop.type !== "string") return [key, prop];
      const enumValues = Array.isArray(prop.enum) ? { enum: [...prop.enum, null] } : {};
      return [key, { ...prop, ...enumValues, type: [prop.type, "null"] }];
    }),
  );
  return { ...s, properties };
}

/**
 * The history as this provider can read it. A turn may start on one provider and go on with
 * another, and each leaves private fields on its own messages: Gemini signs its tool calls, and
 * Cerebras refuses a request that contains such a signature. So other providers' fields are
 * dropped. OpenAI-compatible hosts also reject the model's earlier reasoning, which Genie
 * doesn't need again.
 */
export function promptFor(config: ModelConfig, prompt: LanguageModelV4CallOptions["prompt"]): LanguageModelV4CallOptions["prompt"] {
  if (config.provider === "google") return prompt;
  const clean = <T extends object>(x: T): T => {
    const google = (x as { providerOptions?: Record<string, unknown> }).providerOptions?.google;
    if (google === undefined) return x;
    const { google: _dropped, ...rest } = (x as { providerOptions: Record<string, unknown> }).providerOptions;
    return { ...x, providerOptions: rest };
  };
  return prompt.map((message) => {
    if (typeof message.content === "string") return clean(message);
    const content = (message.content as { type: string }[]).filter((part) => config.provider !== "openai-compatible" || message.role !== "assistant" || part.type !== "reasoning").map(clean);
    return { ...clean(message), content } as typeof message;
  });
}

function toolsFor(config: ModelConfig, tools: LanguageModelV4CallOptions["tools"]) {
  if (config.provider === "google" || !tools) return tools;
  return tools.map((t) => (t.type === "function" ? { ...t, inputSchema: allowNullForOptional(t.inputSchema) as typeof t.inputSchema } : t));
}

// Overloaded or rate-limited: worth waiting and retrying, or trying another model.
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
// Groq: "tokens per day (TPD)". Gemini: quota ids like "GenerateRequestsPerDayPerProjectPerModel".
// Gemini's per-minute limit uses the same "exceeded your current quota" wording, so that
// phrase alone is not a daily limit: it is a short wait.
const DAILY = /per ?day|\bRPD\b|\bTPD\b/i;
/** Waits, but ends at once when the turn is stopped (Stop button, deadline). */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// When a provider doesn't say how long its per-minute limit lasts. Cerebras' free plan allows 5
// requests a minute, so a slot frees up about every 12 seconds.
const PER_MINUTE_WAIT_MS = 12500;
/** How long one request may wait, in all, for a per-minute limit to clear once every model is out. */
const MAX_LIMIT_WAIT_MS = 35000;

interface Candidate {
  id: string;
  config: ModelConfig;
  model: LanguageModelV4;
}

function candidatesFor(config: ModelConfig, make: typeof providerModel): Candidate[] {
  const ids = [config.model, ...(config.fallbackModels ?? [])].filter((id, i, all) => all.indexOf(id) === i);
  return ids.map((id) => {
    const model = make(config, id);
    return { id, config, model: config.noStreaming ? wrapLanguageModel({ model, middleware: simulateStreamingMiddleware() }) : model };
  });
}

/**
 * `overloaded`: the model itself is swamped (503 "high demand", no answer in time, dropped
 * connection). Another model usually answers at once, so after one retry we move on.
 */
type Failure = { kind: "busy" | "daily" | "fatal" | "unusable" | "account"; message: string; waitSeconds?: number; overloaded?: boolean; /** Over a per-minute limit: it clears by itself within a minute. */ perMinute?: boolean };

/** Provider account ids (e.g. Groq's org_...) don't belong in chats, logs or eval reports. */
export function redact(text: string): string {
  return text.replace(/\borg_[A-Za-z0-9]{6,}\b/g, "org_…").replace(/\b(sk|gsk|csk|AIza)[-_A-Za-z0-9]{10,}\b/g, "[key hidden]");
}

function classify(error: unknown, model: string, timedOut: boolean, timeoutMs: number): Failure {
  const failure = classifyRaw(error, model, timedOut, timeoutMs);
  return { ...failure, message: redact(failure.message) };
}

function classifyRaw(error: unknown, model: string, timedOut: boolean, timeoutMs: number): Failure {
  if (timedOut) return { kind: "busy", message: `${model} didn't answer within ${Math.round(timeoutMs / 1000)}s`, overloaded: true };
  if (APICallError.isInstance(error)) {
    const status = error.statusCode ?? 0;
    const detail = `${error.responseBody ?? ""} ${error.message}`;
    if (status === 429 && DAILY.test(detail)) {
      const wait = parseWait(detail);
      return { kind: "daily", message: `${model} reached its daily limit${Number.isFinite(wait) && wait > 0 ? `, resets in about ${humanWait(wait)}` : ""}` };
    }
    const message = `LLM request failed (${status || "network"}) for ${model}: ${(error.responseBody ?? error.message).slice(0, 300)}`;
    // The model wrote a malformed tool call (Groq checks them): a fresh attempt usually works.
    if (status === 400 && /tool call validation failed|tool_use_failed|failed_generation/i.test(detail)) {
      return { kind: "busy", message: `${model} wrote a malformed tool call`, waitSeconds: 0 };
    }
    if (RETRYABLE.has(status) || (!status && error.isRetryable)) {
      const header = Number(error.responseHeaders?.["retry-after"]);
      const overloaded = status === 503 || status === 529 || /high demand|overloaded|UNAVAILABLE/i.test(detail);
      return { kind: "busy", message, waitSeconds: header || parseWait(detail), overloaded, perMinute: status === 429 };
    }
    // Another provider can still answer these. "account": a bad or expired key, or no credit left,
    // so every model of this provider fails. "unusable": this model is gone or the request is
    // too big for it (Groq's free tier has a small limit per request).
    // 400: this provider doesn't accept the request's shape; its other models wouldn't either.
    if (status === 400 || status === 401 || status === 402 || status === 403) return { kind: "account", message };
    if (status === 404 || status === 413) return { kind: "unusable", message };
    return { kind: "fatal", message };
  }
  const text = errorText(error);
  // A malformed tool call reported inside the stream (Groq sends it as a stream error): retry.
  if (/tool call validation failed|tool_use_failed|failed_generation|parse tool call arguments/i.test(text)) {
    return { kind: "busy", message: `${model} wrote a malformed tool call`, waitSeconds: 0 };
  }
  // fetch failures (DNS, reset connections) are worth another try
  if (/fetch failed|ECONNRESET|ETIMEDOUT|socket|network/i.test(text)) return { kind: "busy", message: `network error: ${text}`, overloaded: true };
  return { kind: "fatal", message: text };
}

/** A readable message from an Error, or from the plain objects providers put in stream error parts. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const e = error as { message?: unknown; error?: { message?: unknown; code?: unknown } };
    const inner = e.error ?? e;
    return [inner.message, (inner as { code?: unknown }).code, JSON.stringify(error)].filter(Boolean).join(" ");
  }
  return String(error);
}

/**
 * Reads a model's stream until its first part the user could see (text, a finished tool call,
 * the end). An error before that point is thrown, so it's retried like an up-front failure:
 * nothing has been shown and no tool has run. After it, parts flow through as they come.
 */
async function openStream(result: Awaited<ReturnType<LanguageModelV4["doStream"]>>) {
  const reader = result.stream.getReader();
  const held: LanguageModelV4StreamPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.type === "error") {
      reader.cancel().catch(() => {});
      throw value.error instanceof Error ? value.error : Object.assign(new Error(errorText(value.error)), { cause: value.error });
    }
    held.push(value);
    if (value.type === "text-delta" || value.type === "tool-call" || value.type === "finish") break;
  }
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const part of held) controller.enqueue(part);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { ...result, stream };
}

/**
 * Wraps a provider config (and its backup) as one AI SDK language model with retries,
 * fallbacks and a backup provider. The agent only ever sees a single model.
 */
export function createModel(config: ModelConfig, hooks: ModelHooks = {}, make: typeof providerModel = providerModel): LanguageModelV4 {
  // The main provider, then each backup in turn (config.backup, then its backup).
  const groups: Candidate[][] = [];
  for (let c: ModelConfig | undefined = config; c; c = c.backup) groups.push(candidatesFor(c, make));

  async function start<T>(options: LanguageModelV4CallOptions, call: (model: LanguageModelV4, o: LanguageModelV4CallOptions) => PromiseLike<T>) {
    /** One request to one model. */
    const request = async (candidate: Candidate): Promise<{ result: T } | { failure: Failure; error: unknown }> => {
      await hooks.beforeCall?.(options);
      const timeoutMs = candidate.config.timeoutMs ?? 20000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, controller.signal]) : controller.signal;
      try {
        const result = await call(candidate.model, {
          ...options,
          abortSignal: signal,
          maxOutputTokens: options.maxOutputTokens ?? candidate.config.maxTokens,
          temperature: options.temperature ?? candidate.config.temperature,
          providerOptions: { ...providerOptionsFor(candidate.config), ...options.providerOptions },
          prompt: promptFor(candidate.config, options.prompt),
          tools: toolsFor(candidate.config, options.tools),
        });
        return { result };
      } catch (error) {
        if (options.abortSignal?.aborted) throw error;
        return { failure: classify(error, candidate.id, controller.signal.aborted, timeoutMs), error };
      } finally {
        clearTimeout(timer);
      }
    };
    /** Models that are only over a per-minute limit, and when each can answer again. */
    const limited = new Map<Candidate, { readyAt: number; message: string }>();
    const noteLimit = (candidate: Candidate, failure: Failure) => {
      const asked = failure.waitSeconds;
      const ms = asked !== undefined && Number.isFinite(asked) && asked > 0 ? asked * 1000 : PER_MINUTE_WAIT_MS;
      limited.set(candidate, { readyAt: Date.now() + ms, message: failure.message });
    };

    // With a single model (the evals), there is nowhere else to go: it keeps all its own retries.
    const alone = groups.flat().length === 1;
    let lastError = "";
    let tried = 0;
    let daily = 0;
    for (const [g, group] of groups.entries()) {
      const groupConfig = group[0].config;
      const started = Date.now();
      if (g > 0) console.warn(`[llm] ${lastError}. Switching to the backup provider (${groupConfig.model}).`);
      models: for (const [c, candidate] of group.entries()) {
        tried++;
        const hasNext = c < group.length - 1 || g < groups.length - 1;
        const retries = candidate.config.retries ?? 1;
        const baseDelay = candidate.config.retryDelayMs ?? 1000;
        for (let attempt = 0; attempt <= retries; attempt++) {
          if (groupConfig.budgetMs && Date.now() - started > groupConfig.budgetMs) {
            lastError = `${lastError || "LLM busy"} (gave up after ${Math.round((Date.now() - started) / 1000)}s)`;
            break models;
          }
          const answer = await request(candidate);
          if ("result" in answer) return { result: answer.result, model: candidate.id };
          const { failure, error } = answer;
          lastError = failure.message;
          const otherProvider = g < groups.length - 1;
          const elsewhere = failure.kind === "account" ? otherProvider : failure.kind === "unusable" && hasNext;
          if (elsewhere) {
            console.warn(`[llm] ${failure.message.slice(0, 160)}, trying the next ${failure.kind === "account" ? "provider" : "model"}`);
            if (failure.kind === "account") break models;
            continue models;
          }
          if (failure.kind !== "busy" && failure.kind !== "daily") throw new Error(failure.message, { cause: error });
          if (failure.kind === "daily") {
            daily++;
            console.warn(`[llm] ${failure.message}, trying the next model`);
            continue models;
          }
          if (failure.overloaded && attempt >= 1 && hasNext) {
            console.warn(`[llm] ${failure.message.slice(0, 160)}, still overloaded: trying the next model`);
            continue models;
          }
          const maxWait = groupConfig.budgetMs && groupConfig.budgetMs > 60000 ? 60 : 20;
          const asked = failure.waitSeconds;
          const knowsWait = asked !== undefined && Number.isFinite(asked) && asked > 0;
          // Over a per-minute limit, and the wait is long or unknown: a quick retry must fail, so ask
          // another model now, and come back below if none of them can answer.
          if (failure.perMinute && !alone && !(knowsWait && asked <= maxWait)) {
            noteLimit(candidate, failure);
            console.warn(`[llm] ${failure.message.slice(0, 160)}, needs ${knowsWait ? `${Math.round(asked)}s` : "a pause"}: trying the next model`);
            continue models;
          }
          if (failure.perMinute && attempt === retries) noteLimit(candidate, failure);
          const wait = asked === 0 ? 0 : knowsWait && asked <= maxWait ? asked * 1000 : Math.max(baseDelay * 2 ** attempt, failure.perMinute ? PER_MINUTE_WAIT_MS : 0);
          console.warn(`[llm] ${failure.message.slice(0, 160)}, ${attempt < retries ? `retrying in ${Math.round(wait / 1000)}s` : "trying the next model"}`);
          if (attempt < retries) await sleep(candidate.config.retryDelayMs === 0 ? 0 : wait, options.abortSignal);
        }
      }
    }
    // Every model failed, but some only need a pause: wait for the one that is free first. The
    // turn's own deadline (abortSignal) still applies.
    const giveUpAt = Date.now() + MAX_LIMIT_WAIT_MS;
    for (let round = 0; round < 3 && limited.size; round++) {
      const [candidate, { readyAt, message }] = [...limited].sort((a, b) => a[1].readyAt - b[1].readyAt)[0];
      // The useful reason: "wait a minute", not another provider's "come back tomorrow".
      lastError = message;
      if (readyAt > giveUpAt) break;
      const wait = Math.max(0, readyAt - Date.now()) + 300;
      console.warn(`[llm] every model is out for now: waiting ${Math.round(wait / 1000)}s for ${candidate.id}`);
      await sleep(candidate.config.retryDelayMs === 0 ? 0 : wait, options.abortSignal);
      const answer = await request(candidate);
      if ("result" in answer) return { result: answer.result, model: candidate.id };
      if (answer.failure.perMinute) noteLimit(candidate, answer.failure);
      else limited.delete(candidate);
    }
    if (tried > 0 && daily === tried) throw new DailyLimitError(lastError);
    throw new BusyError(lastError || "LLM request failed");
  }

  return {
    specificationVersion: "v4",
    provider: `twiggy.${config.provider}`,
    modelId: config.model,
    supportedUrls: {},
    async doGenerate(options) {
      const { result, model } = await start(options, (m, o) => m.doGenerate(o));
      hooks.onUsage?.(model, result.usage.inputTokens.total ?? 0, result.usage.outputTokens.total ?? 0);
      return result;
    },
    async doStream(options) {
      const { result, model } = await start(options, async (m, o) => openStream(await m.doStream(o)));
      if (!hooks.onUsage) return result;
      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            if (part.type === "finish") hooks.onUsage!(model, part.usage.inputTokens.total ?? 0, part.usage.outputTokens.total ?? 0);
            controller.enqueue(part);
          },
        }),
      );
      return { ...result, stream };
    },
  };
}

/** Adds the hooks (pacing, token counting) to any AI SDK model, e.g. a test model. */
export function instrumentModel(model: LanguageModelV4, hooks: ModelHooks): LanguageModelV4 {
  const tap = (stream: ReadableStream<LanguageModelV4StreamPart>) =>
    stream.pipeThrough(
      new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
        transform(part, controller) {
          if (part.type === "finish") hooks.onUsage?.(model.modelId, part.usage.inputTokens.total ?? 0, part.usage.outputTokens.total ?? 0);
          controller.enqueue(part);
        },
      }),
    );
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    async doGenerate(options) {
      await hooks.beforeCall?.(options);
      const result = await model.doGenerate(options);
      hooks.onUsage?.(model.modelId, result.usage.inputTokens.total ?? 0, result.usage.outputTokens.total ?? 0);
      return result;
    },
    async doStream(options) {
      await hooks.beforeCall?.(options);
      const result = await model.doStream(options);
      return { ...result, stream: tap(result.stream) };
    },
  };
}

/** Several hook sets as one (called in order). */
export function combineHooks(...all: ModelHooks[]): ModelHooks {
  return {
    async beforeCall(options) {
      for (const h of all) await h.beforeCall?.(options);
    },
    onUsage(model, input, output) {
      for (const h of all) h.onUsage?.(model, input, output);
    },
  };
}
