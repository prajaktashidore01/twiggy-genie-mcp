// A turn can start on one provider and continue on another. Runs the real provider libraries
// against a fake host that, like Cerebras, rejects fields it doesn't know.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createModel, promptFor, type ModelConfig } from "../src/model";

type Prompt = Parameters<typeof promptFor>[1];
/** What the history looks like after Gemini made a tool call. */
const afterGemini: Prompt = [
  { role: "user", content: [{ type: "text", text: "snacks for 4" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Let me look.", providerOptions: { google: { thoughtSignature: "SIG" } } },
      { type: "tool-call", toolCallId: "1", toolName: "view_cart", input: {}, providerOptions: { google: { thoughtSignature: "SIG" } } },
    ],
    providerOptions: { google: { note: "x" } },
  },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "view_cart", output: { type: "json", value: { total: 0 } } }] },
];

async function strictHost(reject: (body: string) => boolean) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      const bad = reject(body);
      res.writeHead(bad ? 400 : 200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          bad
            ? { message: "messages.1.assistant.tool_calls.0.extra_content: property is unsupported", type: "invalid_request_error" }
            : { id: "1", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => server.close() };
}
const config = (provider: ModelConfig["provider"], baseUrl: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({ provider, baseUrl, apiKey: "k", model: "m", retries: 0, retryDelayMs: 0, ...extra }) as ModelConfig;

describe("switching provider in the middle of a turn", () => {
  for (const provider of ["openai-compatible", "groq"] as const) {
    it(`Gemini's private fields never reach ${provider}`, async () => {
      const host = await strictHost((b) => /extra_content|SIG/.test(b));
      try {
        const r = await createModel(config(provider, host.url)).doGenerate({ prompt: afterGemini });
        assert.equal(r.content.find((c) => c.type === "text")?.text, "ok");
        assert.match(host.bodies[0], /view_cart/, "the tool call itself is still there");
      } finally {
        host.close();
      }
    });
  }
  it("Gemini still gets its own signature back", () => {
    assert.match(JSON.stringify(promptFor(config("google", "https://x"), afterGemini)), /SIG/);
  });
  it("a request one provider refuses (400) is tried on the next provider", async () => {
    const strict = await strictHost(() => true);
    const good = await strictHost(() => false);
    try {
      const r = await createModel(config("openai-compatible", strict.url, { fallbackModels: ["m2"], backup: config("openai-compatible", good.url) })).doGenerate({ prompt: afterGemini });
      assert.equal(r.content.find((c) => c.type === "text")?.text, "ok");
      assert.equal(strict.bodies.length, 1, "another model of the same provider would refuse it too");
    } finally {
      strict.close();
      good.close();
    }
  });
});
