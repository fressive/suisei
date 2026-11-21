import { describe, expect, it } from "vitest";
import { ConcurrencyLimiter } from "../orchestrator/concurrency.ts";
import { resolveRoundSubagentBudget } from "../orchestrator/dynamic-budget.ts";
import type { TaskMetrics } from "../metrics/task-metrics.ts";

function makeBaseMetrics(overrides?: {
  expectedFlagCount?: number;
  acceptedFlagCount?: number;
  subagentRuns?: number;
  effectiveSubagentRate?: number;
  containerRestarts?: number;
  branches?: number;
  depth?: number;
  tier?: "low" | "medium" | "high";
  totalCost?: number;
  wasteCost?: number;
  productiveCostRatio?: number;
}): Pick<
  TaskMetrics,
  | "expectedFlagCount"
  | "acceptedFlagCount"
  | "effectiveSubagentRate"
  | "subagentRuns"
  | "containerRestarts"
  | "difficulty"
  | "costBreakdown"
> {
  return {
    expectedFlagCount: overrides?.expectedFlagCount ?? 1,
    acceptedFlagCount: overrides?.acceptedFlagCount ?? 0,
    subagentRuns: overrides?.subagentRuns ?? 1,
    effectiveSubagentRate: overrides?.effectiveSubagentRate ?? 1,
    containerRestarts: overrides?.containerRestarts ?? 0,
    difficulty: {
      estimated: true,
      criticalPathHops: 0,
      currentMaxCausalDepth: overrides?.depth ?? 1,
      winningFactCount: 0,
      winningFactIds: [],
      winningPossibilityIds: [],
      expectedFlagCount: overrides?.expectedFlagCount ?? 1,
      acceptedFlagCount: overrides?.acceptedFlagCount ?? 0,
      independentOpenBranches: overrides?.branches ?? 1,
      difficultyScore: overrides?.tier === "high" ? 9 : overrides?.tier === "medium" ? 5 : 2,
      tier: overrides?.tier ?? "low",
    },
    costBreakdown: {
      hasUsdCost: (overrides?.totalCost ?? 0.2) > 0,
      totalCost: overrides?.totalCost ?? 0.2,
      totalTokens: 1000,
      winningLineCost: 0,
      winningLineTokens: 0,
      productiveCost: (overrides?.totalCost ?? 0.2) - (overrides?.wasteCost ?? 0),
      productiveTokens: 1000,
      wasteCost: overrides?.wasteCost ?? 0,
      wasteTokens: 0,
      overheadCost: 0,
      overheadTokens: 0,
      goodputCostRatio: 0,
      productiveCostRatio: overrides?.productiveCostRatio ?? 1,
      wasteRatio:
        (overrides?.totalCost ?? 0.2) > 0
          ? (overrides?.wasteCost ?? 0) / (overrides?.totalCost ?? 0.2)
          : 0,
      overheadRatio: 0,
      costPerHop: 0.2,
      costPerAcceptedFlag: null,
      costPerDifficultyUnit: 0.1,
      tokensPerHop: 1000,
      tokensPerAcceptedFlag: null,
      tokensPerDifficultyUnit: 500,
      cacheHitRate: 0,
    },
  };
}

describe("dynamic subagent budget & per-task concurrency override", () => {
  it("starts conservatively with 1 on simple Round 1 tasks and 2 on prior multi-flag/pentest tasks", () => {
    const simple = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(simple.maxDispatch).toBe(1);

    const multiFlag = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 4 }),
    });
    expect(multiFlag.maxDispatch).toBe(2);

    const pentest = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "pentest",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(pentest.maxDispatch).toBe(2);

    const hardSingleEntry = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      taskDifficulty: "hard",
      taskScore: 500,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(hardSingleEntry.maxDispatch).toBe(2);

    const mediumScored = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      taskDifficulty: "medium",
      taskScore: 300,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(mediumScored.maxDispatch).toBe(2);
  });

  it("scales up on independent open branches and shrinks on zero-yield stalls, waste, convergence, or restarts", () => {
    const scaleUp = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        expectedFlagCount: 4,
        acceptedFlagCount: 1,
        branches: 3,
        depth: 2,
        tier: "medium",
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
      openPossibilityCount: 4,
    });
    expect(scaleUp.maxDispatch).toBe(3);

    // Zero yield previous round -> shrink to 1
    const zeroYield = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 3, expectedFlagCount: 3 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 0,
    });
    expect(zeroYield.maxDispatch).toBe(1);

    // Excessive waste cost -> shrink to 1
    const highWaste = resolveRoundSubagentBudget({
      round: 3,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        branches: 3,
        subagentRuns: 4,
        totalCost: 2.0,
        wasteCost: 1.4,
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 1,
    });
    expect(highWaste.maxDispatch).toBe(1);

    // Single container restart caps concurrency at 2; >= 2 restarts forces 1
    const oneRestart = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 4, tier: "high", containerRestarts: 1 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
    });
    expect(oneRestart.maxDispatch).toBe(2);

    const twoRestarts = resolveRoundSubagentBudget({
      round: 3,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 4, tier: "high", containerRestarts: 2 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
    });
    expect(twoRestarts.maxDispatch).toBe(1);

    // Single-point convergence on final flag -> shrink to 1
    const converged = resolveRoundSubagentBudget({
      round: 4,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        expectedFlagCount: 4,
        acceptedFlagCount: 3,
        branches: 1,
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 1,
      openPossibilityCount: 1,
    });
    expect(converged.maxDispatch).toBe(1);
  });

  it("enforces taskLimitOverride in ConcurrencyLimiter without exceeding global per-task cap", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 6,
      maxConcurrentPerTask: 3,
      maxConcurrentPerProvider: 6,
    });

    // Dynamic override restricts task-1 to 1 concurrent slot
    expect(limiter.tryAcquire("task-1", "openai", 1)).toBe(true);
    expect(limiter.canAcquire("task-1", "openai", 1)).toBe(false);
    // Raising override to 2 allows a 2nd slot
    expect(limiter.tryAcquire("task-1", "openai", 2)).toBe(true);
    // Requesting override > global maxConcurrentPerTask (3) is clamped to 3
    expect(limiter.tryAcquire("task-1", "openai", 10)).toBe(true);
    expect(limiter.canAcquire("task-1", "openai", 10)).toBe(false);

    limiter.release("task-1", "openai");
    limiter.release("task-1", "openai");
    limiter.release("task-1", "openai");
  });
});
