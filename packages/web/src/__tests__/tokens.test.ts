import { describe, expect, it } from "vitest";
import {
  EMPTY_TOKEN_COUNTERS,
  formatCacheHitRate,
  formatTokensCompact,
  mergeTokenUsageSummaries,
} from "../components/TokenUsagePanel.tsx";

describe("TokenUsagePanel helpers", () => {
  it("formats token counts compactly across scales", () => {
    expect(formatTokensCompact(0)).toBe("0");
    expect(formatTokensCompact(-5)).toBe("0");
    expect(formatTokensCompact(420)).toBe("420");
    expect(formatTokensCompact(1500)).toBe("1.5k");
    expect(formatTokensCompact(125_000)).toBe("125k");
    expect(formatTokensCompact(1_250_000)).toBe("1.25M");
    expect(formatTokensCompact(12_500_000)).toBe("12.5M");
  });

  it("computes cache hit rate against total prompt context", () => {
    expect(formatCacheHitRate(EMPTY_TOKEN_COUNTERS)).toBe("—");
    expect(
      formatCacheHitRate({
        ...EMPTY_TOKEN_COUNTERS,
        input: 500,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ).toBe("0.0%");
    expect(
      formatCacheHitRate({
        ...EMPTY_TOKEN_COUNTERS,
        input: 950,
        cacheRead: 50,
        cacheWrite: 0,
      }),
    ).toBe("5.00%");
    expect(
      formatCacheHitRate({
        ...EMPTY_TOKEN_COUNTERS,
        input: 200,
        cacheRead: 750,
        cacheWrite: 50,
      }),
    ).toBe("75.0%");
  });

  it("merges per-agent token summaries by model and sorts by totalTokens descending", () => {
    const merged = mergeTokenUsageSummaries([
      null,
      {
        total: {
          input: 100,
          output: 50,
          cacheRead: 200,
          cacheWrite: 50,
          cached: 250,
          reasoning: 10,
          totalTokens: 400,
          cost: 0.01,
          calls: 1,
        },
        byModel: [
          {
            model: "openai/gpt-4o",
            provider: "openai",
            modelId: "gpt-4o",
            input: 100,
            output: 50,
            cacheRead: 200,
            cacheWrite: 50,
            cached: 250,
            reasoning: 10,
            totalTokens: 400,
            cost: 0.01,
            calls: 1,
          },
        ],
      },
      {
        total: {
          input: 300,
          output: 120,
          cacheRead: 900,
          cacheWrite: 0,
          cached: 900,
          reasoning: 0,
          totalTokens: 1320,
          cost: 0.03,
          calls: 2,
        },
        byModel: [
          {
            model: "anthropic/claude-sonnet-4",
            provider: "anthropic",
            modelId: "claude-sonnet-4",
            input: 250,
            output: 100,
            cacheRead: 800,
            cacheWrite: 0,
            cached: 800,
            reasoning: 0,
            totalTokens: 1150,
            cost: 0.025,
            calls: 1,
          },
          {
            model: "openai/gpt-4o",
            provider: "openai",
            modelId: "gpt-4o",
            input: 50,
            output: 20,
            cacheRead: 100,
            cacheWrite: 0,
            cached: 100,
            reasoning: 0,
            totalTokens: 170,
            cost: 0.005,
            calls: 1,
          },
        ],
      },
    ]);

    expect(merged.total).toEqual({
      input: 400,
      output: 170,
      cacheRead: 1100,
      cacheWrite: 50,
      cached: 1150,
      reasoning: 10,
      totalTokens: 1720,
      cost: 0.04,
      calls: 3,
    });
    expect(merged.byModel.map((m) => m.model)).toEqual([
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
    ]);
    expect(merged.byModel[1]).toMatchObject({
      model: "openai/gpt-4o",
      input: 150,
      output: 70,
      cacheRead: 300,
      cacheWrite: 50,
      cached: 350,
      totalTokens: 570,
      calls: 2,
    });
  });
});
