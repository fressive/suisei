import { describe, expect, it } from "vitest";
import type { MatchedTaskComparison, TaskMetrics, TokenUsageCounters } from "../api.ts";
import {
  buildTokenComparisonRows,
  deltaToneClass,
  sortTokenComparisonRows,
  type TokenComparisonRow,
} from "../components/metricsCompare.ts";

function counters(overrides: Partial<TokenUsageCounters> = {}): TokenUsageCounters {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cached: 0,
    reasoning: 0,
    totalTokens: 0,
    cost: 0,
    calls: 0,
    ...overrides,
  };
}

function taskMetrics(
  id: string,
  total: TokenUsageCounters,
  overrides: Partial<Pick<TaskMetrics, "solved" | "status">> = {},
): TaskMetrics {
  return {
    taskId: id,
    projectId: "prj",
    title: id,
    externalId: id,
    category: "web",
    status: overrides.status ?? "finished",
    solved: overrides.solved ?? true,
    usedHint: false,
    unaidedSolved: overrides.solved ?? true,
    totalGoals: 1,
    satisfiedGoals: 1,
    goalCompletionRate: 1,
    expectedFlagCount: 1,
    acceptedFlagCount: 1,
    flagYieldRate: 1,
    difficulty: {
      criticalPathHops: 1,
      currentMaxCausalDepth: 1,
      winningFactCount: 1,
      difficultyScore: 1,
      tier: "low",
      estimated: false,
    } as TaskMetrics["difficulty"],
    tokenUsage: { total, byModel: [] },
    costBreakdown: {
      hasUsdCost: false,
      totalCost: 0,
      totalTokens: total.totalTokens,
      winningLineCost: 0,
      winningLineTokens: total.totalTokens,
      productiveCost: 0,
      productiveTokens: 0,
      wasteCost: 0,
      wasteTokens: 0,
      overheadCost: 0,
      overheadTokens: 0,
      goodputCostRatio: 1,
      productiveCostRatio: 1,
      wasteRatio: 0,
      overheadRatio: 0,
      costPerHop: 0,
      costPerAcceptedFlag: 0,
      costPerDifficultyUnit: 0,
      tokensPerHop: total.totalTokens,
      tokensPerAcceptedFlag: total.totalTokens,
      tokensPerDifficultyUnit: total.totalTokens,
      cacheHitRate: 0,
    },
    wallClockMs: 1000,
    ttffMs: 500,
    rounds: 1,
    subagentRuns: 1,
    effectiveSubagentRuns: 1,
    effectiveSubagentRate: 1,
    liveFactCount: 1,
    salvagedFactCount: 0,
    flagSubmitAttempts: 1,
    flagSubmitAccepted: 1,
    flagSubmitRejected: 0,
    flagSubmitDuplicateCount: 0,
    flagSubmitPrecision: 1,
    possibilityTotal: 1,
    possibilityWasted: 0,
    possibilityWasteRate: 0,
    containerRestarts: 0,
    timeoutRuns: 0,
    llmErrorRuns: { quotaExhausted: 0, retryExhausted: 0, authError: 0, other: 0 },
    infraAffected: false,
  };
}

function matched(
  matchKey: string,
  baselineTotal: TokenUsageCounters,
  candidateTotal: TokenUsageCounters,
  opts: { baselineSolved?: boolean; candidateSolved?: boolean } = {},
): MatchedTaskComparison {
  const baseline = taskMetrics(`base-${matchKey}`, baselineTotal, {
    solved: opts.baselineSolved ?? true,
    status: opts.baselineSolved === false ? "stopped" : "finished",
  });
  const candidate = taskMetrics(`cand-${matchKey}`, candidateTotal, {
    solved: opts.candidateSolved ?? true,
    status: opts.candidateSolved === false ? "stopped" : "finished",
  });
  return {
    matchKey: `ext:${matchKey}`,
    title: matchKey,
    externalId: matchKey,
    baseline,
    candidate,
    deltas: {
      solvedChange: Number(candidate.solved) - Number(baseline.solved),
      flagYieldDelta: 0,
      totalCostDelta: 0,
      costPerDifficultyUnitDelta: 0,
      totalTokensDelta: candidateTotal.totalTokens - baselineTotal.totalTokens,
      tokensPerDifficultyUnitDelta: 0,
      goodputCostRatioDelta: 0,
      wallClockMsDelta: 0,
      duplicateFlagSubmitsDelta: 0,
    },
    tokenDeltas: {
      inputDelta: candidateTotal.input - baselineTotal.input,
      outputDelta: candidateTotal.output - baselineTotal.output,
      cachedDelta: candidateTotal.cached - baselineTotal.cached,
      callsDelta: candidateTotal.calls - baselineTotal.calls,
      cacheHitRateDelta: 0,
    },
  };
}

describe("A/B token comparison rows", () => {
  it("carries both sides' counters alongside the deltas", () => {
    const rows = buildTokenComparisonRows([
      matched(
        "t-01",
        counters({ input: 1000, output: 400, cached: 9000, totalTokens: 10400, calls: 1 }),
        counters({ input: 3000, output: 1200, cached: 1000, totalTokens: 5200, calls: 3 }),
      ),
    ]);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.title).toBe("t-01");
    expect(row.baseline.input).toBe(1000);
    expect(row.candidate.input).toBe(3000);
    expect(row.inputDelta).toBe(2000);
    expect(row.outputDelta).toBe(800);
    expect(row.cachedDelta).toBe(-8000);
    expect(row.callsDelta).toBe(2);
    expect(row.totalTokensDelta).toBe(5200 - 10400);
    expect(row.taskId).toBe("cand-t-01");
  });

  it("labels unsolved tasks with their status instead of PASS", () => {
    const rows = buildTokenComparisonRows([
      matched("t-02", counters({ totalTokens: 10 }), counters({ totalTokens: 20 }), {
        baselineSolved: false,
        candidateSolved: true,
      }),
    ]);
    expect(rows[0]!.baselineStatus).toBe("stopped");
    expect(rows[0]!.candidateStatus).toBe("PASS");
    expect(rows[0]!.solvedChange).toBe(1);
  });

  it("sorts by the largest absolute change in the requested dimension", () => {
    const rows = buildTokenComparisonRows([
      matched("small", counters({ totalTokens: 100 }), counters({ totalTokens: 130 })),
      matched("big", counters({ totalTokens: 100 }), counters({ totalTokens: 900 })),
      matched("mid", counters({ totalTokens: 100 }), counters({ totalTokens: 400 })),
    ]);

    const byTotal = sortTokenComparisonRows(rows, "totalDelta").map((r) => r.title);
    expect(byTotal).toEqual(["big", "mid", "small"]);

    const byTitle = sortTokenComparisonRows(rows, "title").map((r) => r.title);
    expect(byTitle).toEqual(["big", "mid", "small"]);

    const byOutput = sortTokenComparisonRows(
      buildTokenComparisonRows([
        matched("b", counters({ output: 10 }), counters({ output: 20 })),
        matched("a", counters({ output: 10 }), counters({ output: 500 })),
      ]),
      "output",
    ).map((r) => r.title);
    expect(byOutput).toEqual(["a", "b"]);
  });

  it("sorts totalDelta and cacheHitRate from positive to negative without Math.abs, and uses green/amber for cache hit rate", () => {
    const rows: TokenComparisonRow[] = [
      {
        ...buildTokenComparisonRows([
          matched("neg", counters({ totalTokens: 200 }), counters({ totalTokens: 50 })),
        ])[0]!,
        cacheHitRateDelta: -0.4,
      },
      {
        ...buildTokenComparisonRows([
          matched("pos", counters({ totalTokens: 100 }), counters({ totalTokens: 130 })),
        ])[0]!,
        cacheHitRateDelta: 0.25,
      },
      {
        ...buildTokenComparisonRows([
          matched("zero", counters({ totalTokens: 100 }), counters({ totalTokens: 100 })),
        ])[0]!,
        cacheHitRateDelta: 0,
      },
    ];
    expect(sortTokenComparisonRows(rows, "totalDelta").map((r) => r.title)).toEqual([
      "pos",
      "zero",
      "neg",
    ]);
    expect(sortTokenComparisonRows(rows, "cacheHitRate").map((r) => r.title)).toEqual([
      "pos",
      "zero",
      "neg",
    ]);

    // Cache hit rate: increase -> green (emerald), decrease -> yellow (amber).
    expect(deltaToneClass(0.15, true)).toBe("text-emerald-400");
    expect(deltaToneClass(-0.15, true)).toBe("text-amber-400");
    // Token consumption: increase -> amber, decrease -> emerald.
    expect(deltaToneClass(100)).toBe("text-amber-400");
    expect(deltaToneClass(-100)).toBe("text-emerald-400");
  });

  it("returns an empty list when no tasks matched", () => {
    expect(buildTokenComparisonRows([])).toEqual([]);
  });
});
