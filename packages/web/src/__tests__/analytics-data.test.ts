import { describe, expect, it } from "vitest";
import type { Project, ProjectMetrics, TaskMetrics } from "../api.ts";
import {
  buildCrossProjectTaskMatrix,
  buildLineSegments,
  buildProjectAnalyticsPoints,
  computeYAxisTicks,
  extractProjectMetricValue,
  taskMatchKey,
} from "../components/analyticsData.ts";

function makeProject(id: string, title: string, createdAt: string): Project {
  return {
    id,
    title,
    description: "",
    settings: {},
    createdAt,
  };
}

function makeTaskMetrics(overrides: {
  taskId: string;
  projectId: string;
  title: string;
  externalId?: string | null;
  category?: string;
  solved?: boolean;
  totalTokens?: number;
  winningLineTokens?: number;
  productiveTokens?: number;
  wasteTokens?: number;
  overheadTokens?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  wallClockMs?: number;
  ttffMs?: number | null;
  subagentRuns?: number;
  effectiveSubagentRuns?: number;
  timeoutRuns?: number;
  difficultyScore?: number;
  tier?: "low" | "medium" | "high";
}): TaskMetrics {
  const totalTokens = overrides.totalTokens ?? 100_000;
  const winningLineTokens = overrides.winningLineTokens ?? 30_000;
  const productiveTokens = overrides.productiveTokens ?? 20_000;
  const wasteTokens = overrides.wasteTokens ?? 25_000;
  const overheadTokens =
    overrides.overheadTokens ??
    Math.max(0, totalTokens - winningLineTokens - productiveTokens - wasteTokens);
  const input = overrides.input ?? 40_000;
  const output = overrides.output ?? 10_000;
  const cacheRead = overrides.cacheRead ?? 50_000;
  const cacheDenom = input + cacheRead;
  const cacheHitRate = cacheDenom > 0 ? cacheRead / cacheDenom : 0;
  const difficultyScore = overrides.difficultyScore ?? 2;
  const solved = overrides.solved ?? true;

  return {
    taskId: overrides.taskId,
    projectId: overrides.projectId,
    title: overrides.title,
    externalId: overrides.externalId ?? null,
    category: overrides.category ?? "web",
    status: solved ? "completed" : "finished",
    solved,
    usedHint: false,
    unaidedSolved: solved,
    totalGoals: 1,
    satisfiedGoals: solved ? 1 : 0,
    goalCompletionRate: solved ? 1 : 0,
    expectedFlagCount: 1,
    acceptedFlagCount: solved ? 1 : 0,
    flagYieldRate: solved ? 1 : 0,
    difficulty: {
      estimated: false,
      criticalPathHops: 2,
      currentMaxCausalDepth: 2,
      winningFactCount: 2,
      winningFactIds: [],
      winningPossibilityIds: [],
      expectedFlagCount: 1,
      acceptedFlagCount: solved ? 1 : 0,
      independentOpenBranches: 0,
      difficultyScore,
      tier: overrides.tier ?? "medium",
    },
    tokenUsage: {
      total: {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        cached: cacheRead,
        reasoning: 0,
        totalTokens,
        cost: 0,
        calls: 5,
      },
      byModel: [],
    },
    costBreakdown: {
      hasUsdCost: false,
      totalCost: 0,
      totalTokens,
      winningLineCost: 0,
      winningLineTokens,
      productiveCost: 0,
      productiveTokens,
      wasteCost: 0,
      wasteTokens,
      overheadCost: 0,
      overheadTokens,
      goodputCostRatio: totalTokens > 0 ? winningLineTokens / totalTokens : 0,
      productiveCostRatio: totalTokens > 0 ? (winningLineTokens + productiveTokens) / totalTokens : 0,
      wasteRatio: totalTokens > 0 ? wasteTokens / totalTokens : 0,
      overheadRatio: totalTokens > 0 ? overheadTokens / totalTokens : 0,
      costPerHop: 0,
      costPerAcceptedFlag: null,
      costPerDifficultyUnit: 0,
      tokensPerHop: totalTokens / 2,
      tokensPerAcceptedFlag: solved ? totalTokens : null,
      tokensPerDifficultyUnit: totalTokens / Math.max(1, difficultyScore),
      cacheHitRate,
    },
    wallClockMs: overrides.wallClockMs ?? 60_000,
    ttffMs: overrides.ttffMs !== undefined ? overrides.ttffMs : solved ? 45_000 : null,
    rounds: 3,
    subagentRuns: overrides.subagentRuns ?? 4,
    effectiveSubagentRuns: overrides.effectiveSubagentRuns ?? 2,
    effectiveSubagentRate: 0.5,
    liveFactCount: 3,
    salvagedFactCount: 0,
    flagSubmitAttempts: solved ? 1 : 0,
    flagSubmitAccepted: solved ? 1 : 0,
    flagSubmitRejected: 0,
    flagSubmitDuplicateCount: 0,
    flagSubmitPrecision: solved ? 1 : null,
    possibilityTotal: 3,
    possibilityWasted: 1,
    possibilityWasteRate: 1 / 3,
    containerRestarts: 0,
    timeoutRuns: overrides.timeoutRuns ?? 0,
    llmErrorRuns: { quotaExhausted: 0, retryExhausted: 0, authError: 0, other: 0 },
    infraAffected: false,
  };
}

function makeProjectMetrics(project: Project, tasks: TaskMetrics[]): ProjectMetrics {
  return {
    projectId: project.id,
    projectTitle: project.title,
    generatedAt: project.createdAt,
    excludeInfraFailures: false,
    excludeUnsolved: false,
    summary: {
      hasUsdCost: false,
      totalTasks: tasks.length,
      evaluatedTasks: tasks.length,
      attemptedTasks: tasks.length,
      excludedInfraTasks: 0,
      excludedUnsolvedTasks: 0,
      solvedTasks: tasks.filter((t) => t.solved).length,
      unaidedSolvedTasks: tasks.filter((t) => t.unaidedSolved).length,
      passRate: tasks.length > 0 ? tasks.filter((t) => t.solved).length / tasks.length : 0,
      unaidedPassRate: 0,
      totalExpectedFlags: tasks.length,
      totalAcceptedFlags: tasks.filter((t) => t.solved).length,
      flagYieldRate: 1,
      totalCost: 0,
      totalTokens: tasks.reduce((s, t) => s + t.costBreakdown.totalTokens, 0),
      winningLineCost: 0,
      winningLineTokens: tasks.reduce((s, t) => s + t.costBreakdown.winningLineTokens, 0),
      productiveCost: 0,
      productiveTokens: tasks.reduce((s, t) => s + t.costBreakdown.productiveTokens, 0),
      wasteCost: 0,
      wasteTokens: tasks.reduce((s, t) => s + t.costBreakdown.wasteTokens, 0),
      overheadCost: 0,
      overheadTokens: tasks.reduce((s, t) => s + t.costBreakdown.overheadTokens, 0),
      goodputCostRatio: 0,
      productiveCostRatio: 0,
      cacheHitRate: 0,
      medianCostPerSolvedTask: null,
      medianTokensPerSolvedTask: null,
      avgCostPerDifficultyUnit: 0,
      avgTokensPerDifficultyUnit: 0,
      avgWallClockMs: 0,
      avgTtffMs: null,
      totalDuplicateFlagSubmits: 0,
      totalSubagentRuns: 0,
      effectiveSubagentRate: 0,
    },
    byDifficultyTier: [],
    byCategory: [],
    outliers: [],
    tasks,
  };
}

describe("analyticsData helpers", () => {
  it("aggregates project analytics points and respects category/tier filters and aggregate scopes", () => {
    const p1 = makeProject("p1", "Run Alpha", "2026-11-01T00:00:00Z");
    const p2 = makeProject("p2", "Run Beta", "2026-11-02T00:00:00Z");

    const m1 = makeProjectMetrics(p1, [
      makeTaskMetrics({
        taskId: "t1",
        projectId: "p1",
        title: "Task SQLi",
        externalId: "chal-1",
        category: "web",
        totalTokens: 120_000,
        winningLineTokens: 60_000,
        wasteTokens: 30_000,
        input: 20_000,
        cacheRead: 80_000,
        wallClockMs: 40_000,
        ttffMs: 25_000,
        subagentRuns: 4,
        tier: "medium",
      }),
      makeTaskMetrics({
        taskId: "t2",
        projectId: "p1",
        title: "Task BOF",
        externalId: "chal-2",
        category: "pwn",
        totalTokens: 80_000,
        winningLineTokens: 20_000,
        wasteTokens: 10_000,
        input: 30_000,
        cacheRead: 50_000,
        wallClockMs: 100_000,
        ttffMs: null,
        solved: false,
        subagentRuns: 6,
        tier: "high",
      }),
    ]);

    const m2 = makeProjectMetrics(p2, [
      makeTaskMetrics({
        taskId: "t3",
        projectId: "p2",
        title: "Task SQLi",
        externalId: "chal-1",
        category: "web",
        totalTokens: 60_000,
        winningLineTokens: 30_000,
        wasteTokens: 5_000,
        input: 10_000,
        cacheRead: 50_000,
        wallClockMs: 20_000,
        ttffMs: 15_000,
        subagentRuns: 2,
        tier: "medium",
      }),
    ]);

    const metricsById = new Map<string, ProjectMetrics>([
      ["p1", m1],
      ["p2", m2],
    ]);

    const allPoints = buildProjectAnalyticsPoints([p1, p2], metricsById);
    expect(allPoints).toHaveLength(2);
    expect(allPoints[0]!.totalTokens).toBe(200_000);
    expect(allPoints[0]!.avgWallClockMs).toBe(70_000);
    expect(allPoints[0]!.avgTtffMs).toBe(25_000);
    expect(allPoints[0]!.cacheHitRate).toBeCloseTo(130_000 / 180_000, 6);
    expect(allPoints[0]!.goodputCostRatio).toBeCloseTo(80_000 / 200_000, 6);

    expect(extractProjectMetricValue(allPoints[0]!, "totalTokens", "total")).toBe(200_000);
    expect(extractProjectMetricValue(allPoints[0]!, "totalTokens", "avgPerTask")).toBe(100_000);
    expect(extractProjectMetricValue(allPoints[0]!, "subagentRuns", "avgPerTask")).toBe(5);
    expect(extractProjectMetricValue(allPoints[1]!, "wallClockMs", "total")).toBe(20_000);

    const webOnly = buildProjectAnalyticsPoints([p1, p2], metricsById, { category: "web" });
    expect(webOnly[0]!.taskCount).toBe(1);
    expect(webOnly[0]!.totalTokens).toBe(120_000);
    expect(webOnly[1]!.totalTokens).toBe(60_000);
  });

  it("matches tasks across projects, flags solve regressions, and filters onlyShared", () => {
    const p1 = makeProject("p1", "Baseline", "2026-11-01T00:00:00Z");
    const p2 = makeProject("p2", "Candidate", "2026-11-02T00:00:00Z");

    const m1 = makeProjectMetrics(p1, [
      makeTaskMetrics({
        taskId: "p1-a",
        projectId: "p1",
        title: "Auth Bypass",
        externalId: "CHAL-A",
        totalTokens: 90_000,
        solved: true,
      }),
      makeTaskMetrics({
        taskId: "p1-b",
        projectId: "p1",
        title: "Legacy Only",
        externalId: null,
        totalTokens: 300_000,
        solved: true,
      }),
    ]);

    const m2 = makeProjectMetrics(p2, [
      makeTaskMetrics({
        taskId: "p2-a",
        projectId: "p2",
        title: "Auth Bypass v2",
        externalId: "chal-a",
        totalTokens: 210_000,
        solved: false,
      }),
    ]);

    const metricsById = new Map<string, ProjectMetrics>([
      ["p1", m1],
      ["p2", m2],
    ]);

    const sharedRows = buildCrossProjectTaskMatrix([p1, p2], metricsById, {
      metricKey: "totalTokens",
      onlyShared: true,
      sortBy: "variance",
    });

    expect(sharedRows).toHaveLength(1);
    expect(sharedRows[0]!.matchKey).toBe("ext:chal-a");
    expect(sharedRows[0]!.spread).toBe(120_000);
    expect(sharedRows[0]!.solvedRegressed).toBe(true);
    expect(sharedRows[0]!.byProject["p1"]!.taskId).toBe("p1-a");
    expect(sharedRows[0]!.byProject["p2"]!.taskId).toBe("p2-a");

    const allRows = buildCrossProjectTaskMatrix([p1, p2], metricsById, {
      metricKey: "totalTokens",
      onlyShared: false,
      sortBy: "peak",
    });
    expect(allRows).toHaveLength(2);
    expect(allRows[0]!.title).toBe("Legacy Only");
    expect(taskMatchKey({ externalId: "  ", title: " Some Task " })).toBe("title:some task");
  });

  it("splits line chart segments across null gaps and computes readable Y-axis bounds", () => {
    const segments = buildLineSegments(
      [100, 200, null, 150, null, null, 300],
      (i) => i * 10,
      (v) => v,
    );
    expect(segments).toHaveLength(3);
    expect(segments[0]!.map((p) => p.value)).toEqual([100, 200]);
    expect(segments[1]!.map((p) => p.value)).toEqual([150]);
    expect(segments[2]!.map((p) => p.value)).toEqual([300]);

    const y = computeYAxisTicks([
      { id: "s1", label: "s1", color: "#38bdf8", values: [125_000, null, 180_000] },
    ]);
    expect(y.max).toBe(200_000);
    expect(y.ticks).toEqual([0, 50_000, 100_000, 150_000, 200_000]);

    const emptyY = computeYAxisTicks([
      { id: "empty", label: "empty", color: "#38bdf8", values: [null, null] },
    ]);
    expect(emptyY.max).toBe(1);
    expect(emptyY.ticks).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });
});
