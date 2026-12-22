// List prices in USD per 1M tokens [input, output], used to estimate cost. Free-tier use isn't
// billed, so the report says "at list price". Override with EVAL_PRICES, e.g.
//   EVAL_PRICES='{"gemini-3.8-flash":[0.3,2.5]}'
// Sources (checked 21 Dec 2026):
//   openai/gpt-oss-120b on Groq: $0.33 in / $0.71 out from 1 Dec 2026 (Groq pricing page via PricingSaaS)
//   gpt-oss-120b on Cerebras: $0.35 in / $0.75 out (Cerebras pricing, Oct 2026)
//   qwen/qwen3.8-27b on Groq (preview): $0.80 in / $4.00 out (Groq docs, Oct 2026)
export const LIST_PRICES: Record<string, [number, number]> = {
  "openai/gpt-oss-120b": [0.33, 0.71],
  "gpt-oss-120b": [0.35, 0.75],
  "qwen/qwen3.8-27b": [0.8, 4.0],
};

export function priceTable(env: Record<string, string | undefined> = process.env): Record<string, [number, number]> {
  if (!env.EVAL_PRICES) return LIST_PRICES;
  return { ...LIST_PRICES, ...(JSON.parse(env.EVAL_PRICES) as Record<string, [number, number]>) };
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  calls: number;
}

/** Cost in USD, or null when a model used has no known price. */
export function estimateCost(usage: Map<string, ModelUsage>, prices = priceTable()): { usd: number | null; unpriced: string[] } {
  let usd = 0;
  const unpriced: string[] = [];
  for (const [model, u] of usage) {
    const price = prices[model];
    if (!price) {
      unpriced.push(model);
      continue;
    }
    usd += (u.promptTokens / 1e6) * price[0] + (u.completionTokens / 1e6) * price[1];
  }
  return { usd: unpriced.length && usd === 0 ? null : usd, unpriced };
}
