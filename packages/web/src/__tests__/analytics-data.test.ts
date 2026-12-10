import { describe, expect, it } from "vitest";
import type { Project, ProjectMetrics, TaskMetrics } from "../api.ts";
import {
  buildCrossProjectTaskMatrix,
  buildLineSegments,
  buildProjectAnalyticsPoints,
  buildSingleTaskBarItems,
  buildTaskScheduleTimeline,
  computeYAxisTicks,
  extractProjectMetricValue,
  stepFocusedTaskMatchKey,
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

    const points = buildProjectAnalyticsPoints([p1, p2], metricsById);
    const barItems = buildSingleTaskBarItems(allRows[0]!, points, "totalTokens");
    expect(barItems).toHaveLength(2);
    expect(barItems[0]!.value).toBe(300_000);
    expect(barItems[0]!.taskId).toBe("p1-b");
    expect(barItems[1]!.value).toBeNull();
    expect(barItems[1]!.taskId).toBeNull();

    expect(stepFocusedTaskMatchKey(allRows, allRows[0]!.matchKey, -1)).toBe(allRows[0]!.matchKey);
    expect(stepFocusedTaskMatchKey(allRows, allRows[0]!.matchKey, 1)).toBe(allRows[1]!.matchKey);
    expect(stepFocusedTaskMatchKey(allRows, allRows[1]!.matchKey, 1)).toBe(allRows[1]!.matchKey);
    expect(stepFocusedTaskMatchKey([], null, 1)).toBeNull();

    // Verify pairwise meanDiff sorting distinguishes broad multi-project shift from a single outlier
    const p3 = makeProject("p3", "R3", "2026-11-03T00:00:00Z");
    const p4 = makeProject("p4", "R4", "2026-11-04T00:00:00Z");
    const mkRow = (pid: string, tid: string, title: string, tok: number) =>
      makeTaskMetrics({ taskId: tid, projectId: pid, title, externalId: title, totalTokens: tok });
    const mMap = new Map<string, ProjectMetrics>([
      ["p1", makeProjectMetrics(p1, [mkRow("p1", "a1", "Single Spike", 100_000), mkRow("p1", "b1", "Broad Shift", 100_000)])],
      ["p2", makeProjectMetrics(p2, [mkRow("p2", "a2", "Single Spike", 100_000), mkRow("p2", "b2", "Broad Shift", 100_000)])],
      ["p3", makeProjectMetrics(p3, [mkRow("p3", "a3", "Single Spike", 100_000), mkRow("p3", "b3", "Broad Shift", 400_000)])],
      ["p4", makeProjectMetrics(p4, [mkRow("p4", "a4", "Single Spike", 400_000), mkRow("p4", "b4", "Broad Shift", 400_000)])],
    ]);
    const sortedByMeanDiff = buildCrossProjectTaskMatrix([p1, p2, p3, p4], mMap, {
      metricKey: "totalTokens",
      sortBy: "meanDiff",
    });
    expect(sortedByMeanDiff[0]!.title).toBe("Broad Shift");
    expect(sortedByMeanDiff[0]!.spread).toBe(300_000);
    expect(sortedByMeanDiff[0]!.meanDiff).toBe(200_000);
    expect(sortedByMeanDiff[1]!.title).toBe("Single Spike");
    expect(sortedByMeanDiff[1]!.spread).toBe(300_000);
    expect(sortedByMeanDiff[1]!.meanDiff).toBe(150_000);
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

  it("builds task scheduling sequence timeline sorted by firstRunAt and preserves #orderIndex across sorts", () => {
    const tLate = {
      ...makeTaskMetrics({ taskId: "t2", projectId: "p1", title: "Task Late", wallClockMs: 300_000 }),
      firstRunAt: "2026-12-08T01:15:00.000Z",
      lastRunAt: "2026-12-08T01:20:00.000Z",
      scheduleWindows: [
        {
          startedAt: "2026-12-08T01:15:00.000Z",
          endedAt: "2026-12-08T01:20:00.000Z",
          running: false,
          runCount: 2,
          subagentCount: 1,
          tokens: 1000,
          outcome: "solved" as const,
        },
      ],
    };
    const tEarlyRotated = {
      ...makeTaskMetrics({ taskId: "t1", projectId: "p1", title: "Task Early", wallClockMs: 900_000, solved: false }),
      firstRunAt: "2026-12-08T01:00:00.000Z",
      lastRunAt: "2026-12-08T01:30:00.000Z",
      scheduleWindows: [
        {
          startedAt: "2026-12-08T01:00:00.000Z",
          endedAt: "2026-12-08T01:10:00.000Z",
          running: false,
          runCount: 3,
          subagentCount: 2,
          tokens: 2000,
          outcome: "timeout" as const,
        },
        {
          startedAt: "2026-12-08T01:22:00.000Z",
          endedAt: "2026-12-08T01:30:00.000Z",
          running: true,
          runCount: 2,
          subagentCount: 1,
          tokens: 1500,
          outcome: "running" as const,
        },
      ],
    };
    const tUnscheduled = {
      ...makeTaskMetrics({ taskId: "t3", projectId: "p1", title: "Task Pending", wallClockMs: 0, solved: false }),
      firstRunAt: null,
      lastRunAt: null,
      scheduleWindows: [],
    };

    const byFirstRun = buildTaskScheduleTimeline([tLate, tUnscheduled, tEarlyRotated]);
    expect(byFirstRun.scheduledCount).toBe(2);
    expect(byFirstRun.unscheduledCount).toBe(1);
    expect(byFirstRun.rows.map((r) => [r.orderIndex, r.task.taskId])).toEqual([
      [1, "t1"],
      [2, "t2"],
    ]);
    expect(byFirstRun.minStartMs).toBe(Date.parse("2026-12-08T01:00:00.000Z"));
    expect(byFirstRun.maxEndMs).toBe(Date.parse("2026-12-08T01:30:00.000Z"));
    expect(byFirstRun.ticks.length).toBe(6);

    const byTitleWithPending = buildTaskScheduleTimeline([tLate, tUnscheduled, tEarlyRotated], {
      sortBy: "title",
      includeUnscheduled: true,
    });
    expect(byTitleWithPending.rows.map((r) => [r.orderIndex, r.task.taskId])).toEqual([
      [1, "t1"],
      [2, "t2"],
      [null, "t3"],
    ]);
  });
});
