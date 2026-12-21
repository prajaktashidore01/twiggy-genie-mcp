// Test helpers: a scripted AI SDK model that plays one step per call, so the agent loop,
// the gate and the evals can be tested against the real API without a real LLM.
import type { LanguageModelV4, LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";

export interface ScriptedCall {
  name: string;
  args?: Record<string, unknown>;
  id?: string;
}

export interface ScriptedStep {
  text?: string;
  calls?: ScriptedCall[];
  /** Usage reported for this step (defaults: 100 in, 20 out). */
  usage?: { input: number; output: number };
}

export type Step = (prompt: LanguageModelV4Prompt) => ScriptedStep;

let counter = 0;

export function streamParts(step: ScriptedStep): LanguageModelV4StreamPart[] {
  const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
  if (step.text) {
    const id = `t${++counter}`;
    parts.push({ type: "text-start", id }, { type: "text-delta", id, delta: step.text }, { type: "text-end", id });
  }
  for (const call of step.calls ?? []) {
    parts.push({ type: "tool-call", toolCallId: call.id ?? `call_${++counter}`, toolName: call.name, input: JSON.stringify(call.args ?? {}) });
  }
  const reason = step.calls?.length ? "tool-calls" : "stop";
  const usage = step.usage ?? { input: 100, output: 20 };
  parts.push({
    type: "finish",
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: usage.input, noCache: usage.input, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: usage.output, text: usage.output, reasoning: 0 },
    },
  });
  return parts;
}

/** A model that plays `steps` in order, one per model call. `calls` counts the calls made. */
export function scriptedModel(steps: Step[], modelId = "scripted"): LanguageModelV4 & { calls: number; prompts: LanguageModelV4Prompt[] } {
  const prompts: LanguageModelV4Prompt[] = [];
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (options) => {
      const step = steps[prompts.length];
      prompts.push(options.prompt);
      if (!step) throw new Error(`the model was called more times (${prompts.length}) than scripted`);
      return { stream: convertArrayToReadableStream(streamParts(step(options.prompt))) };
    },
  });
  return Object.assign(model, {
    prompts,
    get calls() {
      return prompts.length;
    },
  });
}

/** All tool outputs in a prompt, oldest first, as plain values. */
export function toolOutputs(prompt: LanguageModelV4Prompt): { name: string; value: any }[] {
  const out: { name: string; value: any }[] = [];
  for (const m of prompt) {
    if (m.role !== "tool") continue;
    for (const part of m.content) {
      if (part.type !== "tool-result") continue;
      const o = part.output as { type: string; value?: unknown; reason?: string };
      const value =
        o.type === "json" ? o.value : o.type === "text" ? tryJson(o.value as string) : o.type === "execution-denied" ? { denied: o.reason } : o;
      out.push({ name: part.toolName, value });
    }
  }
  return out;
}

/** The latest tool output in a prompt. */
export const lastTool = (prompt: LanguageModelV4Prompt) => toolOutputs(prompt).at(-1)?.value;

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A model that decides each step from the prompt (a rule-based stand-in for an LLM). */
export function ruleModel(decide: (prompt: LanguageModelV4Prompt) => ScriptedStep, modelId = "fake-model"): LanguageModelV4 {
  return new MockLanguageModelV4({
    modelId,
    doStream: async (options) => ({ stream: convertArrayToReadableStream(streamParts(decide(options.prompt))) }),
  });
}

/** A model whose every call fails with `message` (e.g. a provider rate limit). */
export function failingModel(message: string): LanguageModelV4 {
  return new MockLanguageModelV4({
    doStream: async () => {
      throw new Error(message);
    },
  });
}

/** The text of a prompt message (user or assistant). */
export function promptText(message: LanguageModelV4Prompt[number] | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content as { type: string; text?: string }[])
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join(" ");
}
