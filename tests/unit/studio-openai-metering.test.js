import { describe, it, expect } from "vitest";
import { calculateCostFromTokens, MODEL_PRICING } from "../../open-sse/providers/pricing.js";

describe("OpenAI metered pricing", () => {
  it.each([["default", 1], ["priority", 2], ["fast", 2], ["ultrafast", 6]])
  ("prices %s and counts reasoning only once", (serviceTier, multiplier) => {
    const tokens = { prompt_tokens: 12000, cached_tokens: 4000, cache_creation_input_tokens: 7000,
      cache_creation_12h_tokens: 4000, completion_tokens: 1200, reasoning_tokens: 777 };
    const expected = (1000 * 2 + 4000 * 0.1 + 3000 * 2.5 + 4000 * 5 + 1200 * 10) / 1e6;
    expect(calculateCostFromTokens(tokens, MODEL_PRICING["gpt-6.1-sol"], {
      provider: "openai", model: "gpt-6.1-sol", serviceTier,
    })).toBeCloseTo(expected * multiplier, 12);
  });
  it("applies the long-context threshold to the whole request", () => {
    const cost = n => calculateCostFromTokens({ prompt_tokens: n, completion_tokens: 1000 },
      MODEL_PRICING["gpt-6-astra"], { provider: "openai", model: "gpt-6-astra", serviceTier: "default" });
    expect(cost(272000)).toBeCloseTo((272000 * 10 + 1000 * 50) / 1e6, 12);
    expect(cost(272001)).toBeCloseTo((272001 * 20 + 1000 * 75) / 1e6, 12);
  });
});
