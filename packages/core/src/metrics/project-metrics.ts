import { now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { DifficultyTier } from "./causal-difficulty.ts";
import {
  computeCacheHitRate,
  computeTaskMetrics,
  type BroadcastStatsSnapshot,
  type TaskMetrics,
  type TaskOutlierReason,
} from "./task-metrics.ts";

export interface MetricsBucketSummary {
  key: string;
  taskCount: number;
  solvedCount: number;
  unaidedSolvedCount: number;
  passRate: number;
  avgDifficultyScore: number;
  totalCost: number;
  avgCost: number;
  avgCostPerDifficultyUnit: number;
  totalTokens: number;
  avgTokensPerDifficultyUnit: number;
  goodputCostRatio: number;
  avgWallClockMs: number;
}

export interface TaskOutlierAlert {
  taskId: string;
  title: string;
  externalId: string | null;
  category: string;
  solved: boolean;
  difficultyScore: number;
  difficultyTier: DifficultyTier;
  totalCost: number;
  costPerDifficultyUnit: number;
  totalTokens: number;
  tokensPerDifficultyUnit: number;
  goodputCostRatio: number;
  wasteCost: number;
  wasteTokens: number;
  severity: "warn" | "high";
  reasons: TaskOutlierReason[];
}

export interface ProjectMetricsSummary {
  hasUsdCost: boolean;
  totalTasks: number;
  /** Tasks the efficiency aggregates are computed over (equals `attemptedTasks` unless unsolved tasks are excluded). */
  evaluatedTasks: number;
  /** Tasks the run actually attempted — the denominator for pass rate and flag coverage. */
  attemptedTasks: number;
  excludedInfraTasks: number;
  /** Tasks dropped from the evaluated set because they were never solved. */
  excludedUnsolvedTasks: number;
  solvedTasks: number;
  unaidedSolvedTasks: number;
  passRate: number;
  unaidedPassRate: number;
  totalExpectedFlags: number;
  totalAcceptedFlags: number;
  flagYieldRate: number;
  totalCost: number;
  totalTokens: number;
  winningLineCost: number;
  winningLineTokens: number;
  productiveCost: number;
  productiveTokens: number;
  wasteCost: number;
  wasteTokens: number;
  overheadCost: number;
  overheadTokens: number;
  goodputCostRatio: number;
  productiveCostRatio: number;
  cacheHitRate: number;
  medianCostPerSolvedTask: number | null;
  medianTokensPerSolvedTask: number | null;
  avgCostPerDifficultyUnit: number;
  avgTokensPerDifficultyUnit: number;
  avgWallClockMs: number;
  avgTtffMs: number | null;
  totalDuplicateFlagSubmits: number;
  totalSubagentRuns: number;
  effectiveSubagentRate: number;
}

export interface ProjectMetrics {
  projectId: string;
  projectTitle: string;
  generatedAt: string;
  excludeInfraFailures: boolean;
  /** Whether unsolved tasks were excluded from the evaluated set. */
  excludeUnsolved: boolean;
  summary: ProjectMetricsSummary;
  byDifficultyTier: MetricsBucketSummary[];
  byCategory: MetricsBucketSummary[];
  outliers: TaskOutlierAlert[];
  tasks: TaskMetrics[];
}

/**
 * Per-task token-usage deltas between two runs.
 *
 * These describe *where* a run's tokens went, not just how many: a large
 * `totalTokensDelta` can mean the agent produced more output, or that it
 * re-read the same context without hitting the prompt cache. The cache hit
 * rate uses the canonical metric denominator (`input + cacheRead`), matching
 * `computeCacheHitRate` in task-metrics.ts.
 */
export interface TokenUsageDeltas {
  /** Uncached input tokens: candidate minus baseline. */
  inputDelta: number;
  /** Output completion tokens: candidate minus baseline. */
  outputDelta: number;
  /** Cached tokens (`cacheRead + cacheWrite`): candidate minus baseline. */
  cachedDelta: number;
  /** LLM response turns reporting usage: candidate minus baseline. */
  callsDelta: number;
  /** Cache hit rate: candidate minus baseline, as a ratio (0..1). */
  cacheHitRateDelta: number;
}

export interface MatchedTaskComparison {
  matchKey: string;
  title: string;
  externalId: string | null;
  baseline: TaskMetrics;
  candidate: TaskMetrics;
  deltas: {
    solvedChange: number;
    flagYieldDelta: number;
    totalCostDelta: number;
    costPerDifficultyUnitDelta: number;
    totalTokensDelta: number;
    tokensPerDifficultyUnitDelta: number;
    goodputCostRatioDelta: number;
    wallClockMsDelta: number;
    duplicateFlagSubmitsDelta: number;
  };
  /** Breakdown of where the token difference came from. */
  tokenDeltas: TokenUsageDeltas;
}

export interface ProjectMetricsComparison {
  baselineProjectId: string;
  baselineTitle: string;
  candidateProjectId: string;
  candidateTitle: string;
  generatedAt: string;
  /** The baseline ProjectMetrics, so consumers can read its filter settings. */
  baseline: ProjectMetrics;
  /** The candidate ProjectMetrics, so consumers can read its filter settings. */
  candidate: ProjectMetrics;
  summaryDelta: {
    passRateDelta: number;
    unaidedPassRateDelta: number;
    flagYieldRateDelta: number;
    totalCostDelta: number;
    totalCostChangePct: number | null;
    totalTokensDelta: number;
    totalTokensChangePct: number | null;
    goodputCostRatioDelta: number;
    avgCostPerDifficultyUnitDelta: number;
    avgTokensPerDifficultyUnitDelta: number;
    duplicateFlagSubmitsDelta: number;
    avgWallClockMsDelta: number;
  };
  /**
   * Whole-run token composition: the baseline and candidate totals side by
   * side, plus their difference. Aggregated over matched Tasks only, so the
   * numbers line up with the per-task table below.
   */
  tokenSummary: {
    baseline: TokenUsageTotals;
    candidate: TokenUsageTotals;
    deltas: Omit<TokenUsageTotals, "cacheHitRate"> & { cacheHitRateDelta: number };
  };
  matchedTasks: MatchedTaskComparison[];
  onlyInBaseline: Array<{ taskId: string; title: string; externalId: string | null }>;
  onlyInCandidate: Array<{ taskId: string; title: string; externalId: string | null }>;
}

/** Aggregate token counters for a set of tasks. */
export interface TokenUsageTotals {
  input: number;
  output: number;
  cached: number;
  totalTokens: number;
  calls: number;
  /** Cache hit rate over the canonical `input + cacheRead` denominator. */
  cacheHitRate: number;
}

export interface BuildProjectMetricsOptions {
  excludeInfraFailures?: boolean;
  /**
   * Drop tasks that were not solved from the evaluated set.
   *
   * In an A/B comparison this keeps only the tasks both runs actually
   * attempted-and-solved, which is what makes the per-task deltas meaningful:
   * a task one run never touched has no comparable token usage.
   */
  excludeUnsolved?: boolean;
  nowIso?: string;
  getBroadcastStats?: (taskId: string) => BroadcastStatsSnapshot | undefined;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

function summarizeBucket(key: string, items: readonly TaskMetrics[]): MetricsBucketSummary {
  const taskCount = items.length;
  const solvedCount = items.filter((item) => item.solved).length;
  const unaidedSolvedCount = items.filter((item) => item.unaidedSolved).length;
  const totalCost = round6(items.reduce((acc, item) => acc + item.costBreakdown.totalCost, 0));
  const winningCost = items.reduce((acc, item) => acc + item.costBreakdown.winningLineCost, 0);
  const totalTokens = items.reduce((acc, item) => acc + item.costBreakdown.totalTokens, 0);
  const winningTokens = items.reduce((acc, item) => acc + item.costBreakdown.winningLineTokens, 0);
  const hasUsd = totalCost > 0;
  const avgDifficultyScore =
    taskCount > 0
      ? round4(items.reduce((acc, item) => acc + item.difficulty.difficultyScore, 0) / taskCount)
      : 0;
  const avgCostPerDifficultyUnit =
    taskCount > 0
      ? round6(
          items.reduce((acc, item) => acc + item.costBreakdown.costPerDifficultyUnit, 0) /
            taskCount,
        )
      : 0;
  const avgTokensPerDifficultyUnit =
    taskCount > 0
      ? Math.round(
          items.reduce((acc, item) => acc + item.costBreakdown.tokensPerDifficultyUnit, 0) /
            taskCount,
        )
      : 0;
  const avgWallClockMs =
    taskCount > 0
      ? Math.round(items.reduce((acc, item) => acc + item.wallClockMs, 0) / taskCount)
      : 0;

  return {
    key,
    taskCount,
    solvedCount,
    unaidedSolvedCount,
    passRate: taskCount > 0 ? round4(solvedCount / taskCount) : 0,
    avgDifficultyScore,
    totalCost,
    avgCost: taskCount > 0 ? round6(totalCost / taskCount) : 0,
    avgCostPerDifficultyUnit,
    totalTokens,
    avgTokensPerDifficultyUnit,
    goodputCostRatio: hasUsd
      ? round4(winningCost / totalCost)
      : totalTokens > 0
        ? round4(winningTokens / totalTokens)
        : 0,
    avgWallClockMs,
  };
}

function detectOutliers(tasks: readonly TaskMetrics[], hasUsdCost: boolean): TaskOutlierAlert[] {
  const budgeted = tasks.filter((t) =>
    hasUsdCost ? t.costBreakdown.totalCost > 0 : t.costBreakdown.totalTokens > 0,
  );
  if (budgeted.length === 0) return [];

  const unitValues = budgeted.map((t) =>
    hasUsdCost ? t.costBreakdown.costPerDifficultyUnit : t.costBreakdown.tokensPerDifficultyUnit,
  );
  const medianUnit = quantile(unitValues, 0.5);
  const p75Unit = quantile(unitValues, 0.75);
  const highUnitThreshold =
    budgeted.length >= 2 ? Math.max(medianUnit * 1.8, p75Unit * 1.25) : Number.POSITIVE_INFINITY;

  const alerts: TaskOutlierAlert[] = [];
  for (const task of budgeted) {
    const wasteRatio = task.costBreakdown.wasteRatio;
    const overheadRatio = task.costBreakdown.overheadRatio;
    const reasons: TaskOutlierReason[] = [];

    if (wasteRatio >= 0.45) reasons.push("high_waste_cost");
    if (task.flagSubmitDuplicateCount >= 2) reasons.push("duplicate_flag_submits");
    if (task.timeoutRuns >= 2) reasons.push("repeated_timeouts");
    if (task.containerRestarts >= 1) reasons.push("container_restarts");
    if (overheadRatio >= 0.35) reasons.push("high_overhead");
    if (task.solved && task.costBreakdown.goodputCostRatio < 0.35) {
      reasons.push("low_goodput");
    }

    const unitValue = hasUsdCost
      ? task.costBreakdown.costPerDifficultyUnit
      : task.costBreakdown.tokensPerDifficultyUnit;
    const isUnitCostOutlier = unitValue > highUnitThreshold;
    const isLowDiffHighWaste =
      task.difficulty.tier === "low" &&
      (wasteRatio >= 0.45 || (task.solved && task.costBreakdown.goodputCostRatio < 0.35));

    if (!isUnitCostOutlier && !isLowDiffHighWaste) continue;

    if (reasons.length === 0) {
      reasons.push("low_goodput");
    }

    const severity: "warn" | "high" =
      (isUnitCostOutlier && task.difficulty.tier === "low") ||
      reasons.length >= 2 ||
      wasteRatio >= 0.65
        ? "high"
        : "warn";

    alerts.push({
      taskId: task.taskId,
      title: task.title,
      externalId: task.externalId,
      category: task.category,
      solved: task.solved,
      difficultyScore: task.difficulty.difficultyScore,
      difficultyTier: task.difficulty.tier,
      totalCost: task.costBreakdown.totalCost,
      costPerDifficultyUnit: task.costBreakdown.costPerDifficultyUnit,
      totalTokens: task.costBreakdown.totalTokens,
      tokensPerDifficultyUnit: task.costBreakdown.tokensPerDifficultyUnit,
      goodputCostRatio: task.costBreakdown.goodputCostRatio,
      wasteCost: task.costBreakdown.wasteCost,
      wasteTokens: task.costBreakdown.wasteTokens,
      severity,
      reasons,
    });
  }

  return alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
    return hasUsdCost
      ? b.costPerDifficultyUnit - a.costPerDifficultyUnit
      : b.tokensPerDifficultyUnit - a.tokensPerDifficultyUnit;
  });
}

/**
 * Compute single-Task metrics directly from repositories.
 */
export function buildTaskMetrics(
  repos: Repositories,
  taskId: string,
  options?: { nowIso?: string; broadcast?: BroadcastStatsSnapshot },
): TaskMetrics | undefined {
  const task = repos.tasks.get(taskId);
  if (!task) return undefined;
  return computeTaskMetrics({
    task,
    goals: repos.goals.listByTask(taskId),
    facts: repos.facts.listByTask(taskId),
    possibilities: repos.possibilities.listByTaskWithSources(taskId),
    runs: repos.agentRuns.listByTask(taskId),
    ...(options?.nowIso ? { nowIso: options.nowIso } : {}),
    ...(options?.broadcast ? { broadcast: options.broadcast } : {}),
  });
}

/**
 * Aggregate cost, efficiency, objective difficulty buckets, and low-difficulty/high-cost
 * outlier alerts across a Project.
 */
export function buildProjectMetrics(
  repos: Repositories,
  projectId: string,
  options?: BuildProjectMetricsOptions,
): ProjectMetrics | undefined {
  const project = repos.projects.get(projectId);
  if (!project) return undefined;

  const generatedAt = options?.nowIso ?? now();
  const excludeInfraFailures = Boolean(options?.excludeInfraFailures);
  const excludeUnsolved = Boolean(options?.excludeUnsolved);
  const rawTasks = repos.tasks.listByProject(projectId);

  const allTaskMetrics: TaskMetrics[] = rawTasks.map((task) => {
    const broadcast = options?.getBroadcastStats?.(task.id);
    return computeTaskMetrics({
      task,
      goals: repos.goals.listByTask(task.id),
      facts: repos.facts.listByTask(task.id),
      possibilities: repos.possibilities.listByTaskWithSources(task.id),
      runs: repos.agentRuns.listByTask(task.id),
      nowIso: generatedAt,
      ...(broadcast ? { broadcast } : {}),
    });
  });

  const afterInfra = excludeInfraFailures
    ? allTaskMetrics.filter((item) => !(item.infraAffected && !item.solved))
    : allTaskMetrics;
  const excludedInfraTasks = allTaskMetrics.length - afterInfra.length;

  /*
   * `attempted` is every task the run actually tried — the denominator for the
   * outcome rates (pass rate, flag coverage). Those must keep counting
   * failures, otherwise excluding unsolved tasks would report a perfect 100%
   * pass rate and hide the very result the reader is looking at.
   *
   * `evaluated` is the set the efficiency aggregates are computed over. With
   * `excludeUnsolved` it drops the tasks that were never solved, so an
   * unsolved task no longer dilutes the average cost / token figures.
   *
   * With the filter off the two sets are identical and every metric behaves
   * exactly as before.
   */
  const attempted = afterInfra;
  const evaluated = excludeUnsolved ? afterInfra.filter((item) => item.solved) : afterInfra;
  const excludedUnsolvedTasks = afterInfra.length - evaluated.length;

  const solvedTasks = attempted.filter((item) => item.solved);
  const unaidedSolvedTasks = attempted.filter((item) => item.unaidedSolved);
  const totalExpectedFlags = attempted.reduce((acc, item) => acc + item.expectedFlagCount, 0);
  const totalAcceptedFlags = attempted.reduce((acc, item) => acc + item.acceptedFlagCount, 0);

  const totalCost = round6(evaluated.reduce((acc, item) => acc + item.costBreakdown.totalCost, 0));
  const totalTokens = evaluated.reduce((acc, item) => acc + item.costBreakdown.totalTokens, 0);
  const hasUsdCost = totalCost > 0;

  const winningLineCost = round6(
    evaluated.reduce((acc, item) => acc + item.costBreakdown.winningLineCost, 0),
  );
  const winningLineTokens = evaluated.reduce(
    (acc, item) => acc + item.costBreakdown.winningLineTokens,
    0,
  );
  const productiveCost = round6(
    evaluated.reduce((acc, item) => acc + item.costBreakdown.productiveCost, 0),
  );
  const productiveTokens = evaluated.reduce(
    (acc, item) => acc + item.costBreakdown.productiveTokens,
    0,
  );
  const wasteCost = round6(evaluated.reduce((acc, item) => acc + item.costBreakdown.wasteCost, 0));
  const wasteTokens = evaluated.reduce((acc, item) => acc + item.costBreakdown.wasteTokens, 0);
  const overheadCost = round6(
    evaluated.reduce((acc, item) => acc + item.costBreakdown.overheadCost, 0),
  );
  const overheadTokens = evaluated.reduce(
    (acc, item) => acc + item.costBreakdown.overheadTokens,
    0,
  );

  const totalInput = evaluated.reduce((acc, item) => acc + item.tokenUsage.total.input, 0);
  const totalCacheRead = evaluated.reduce((acc, item) => acc + item.tokenUsage.total.cacheRead, 0);
  const cacheDenom = totalInput + totalCacheRead;

  const solvedCosts = solvedTasks.map((item) => item.costBreakdown.totalCost);
  const medianCostPerSolvedTask =
    solvedCosts.length > 0 ? round6(quantile(solvedCosts, 0.5)) : null;
  const solvedTokens = solvedTasks.map((item) => item.costBreakdown.totalTokens);
  const medianTokensPerSolvedTask =
    solvedTokens.length > 0 ? Math.round(quantile(solvedTokens, 0.5)) : null;

  const avgCostPerDifficultyUnit =
    evaluated.length > 0
      ? round6(
          evaluated.reduce((acc, item) => acc + item.costBreakdown.costPerDifficultyUnit, 0) /
            evaluated.length,
        )
      : 0;
  const avgTokensPerDifficultyUnit =
    evaluated.length > 0
      ? Math.round(
          evaluated.reduce((acc, item) => acc + item.costBreakdown.tokensPerDifficultyUnit, 0) /
            evaluated.length,
        )
      : 0;

  const avgWallClockMs =
    evaluated.length > 0
      ? Math.round(evaluated.reduce((acc, item) => acc + item.wallClockMs, 0) / evaluated.length)
      : 0;

  const ttffValues = evaluated.map((item) => item.ttffMs).filter((ms): ms is number => ms !== null);
  const avgTtffMs =
    ttffValues.length > 0
      ? Math.round(ttffValues.reduce((acc, ms) => acc + ms, 0) / ttffValues.length)
      : null;

  const totalDuplicateFlagSubmits = evaluated.reduce(
    (acc, item) => acc + item.flagSubmitDuplicateCount,
    0,
  );
  const totalSubagentRuns = evaluated.reduce((acc, item) => acc + item.subagentRuns, 0);
  const totalEffectiveSubagentRuns = evaluated.reduce(
    (acc, item) => acc + item.effectiveSubagentRuns,
    0,
  );

  const budgetDenom = hasUsdCost ? totalCost : totalTokens;
  const winPart = hasUsdCost ? winningLineCost : winningLineTokens;
  const prodPart = hasUsdCost ? productiveCost : productiveTokens;

  const summary: ProjectMetricsSummary = {
    hasUsdCost,
    totalTasks: allTaskMetrics.length,
    evaluatedTasks: evaluated.length,
    /** Tasks the run actually attempted — the denominator for the outcome rates. */
    attemptedTasks: attempted.length,
    excludedInfraTasks,
    excludedUnsolvedTasks,
    solvedTasks: solvedTasks.length,
    unaidedSolvedTasks: unaidedSolvedTasks.length,
    passRate: attempted.length > 0 ? round4(solvedTasks.length / attempted.length) : 0,
    unaidedPassRate:
      attempted.length > 0 ? round4(unaidedSolvedTasks.length / attempted.length) : 0,
    totalExpectedFlags,
    totalAcceptedFlags,
    flagYieldRate:
      totalExpectedFlags > 0
        ? round4(Math.min(1, totalAcceptedFlags / totalExpectedFlags))
        : attempted.length > 0
          ? round4(solvedTasks.length / attempted.length)
          : 0,
    totalCost,
    totalTokens,
    winningLineCost,
    winningLineTokens,
    productiveCost,
    productiveTokens,
    wasteCost,
    wasteTokens,
    overheadCost,
    overheadTokens,
    goodputCostRatio: budgetDenom > 0 ? round4(winPart / budgetDenom) : 0,
    productiveCostRatio: budgetDenom > 0 ? round4((winPart + prodPart) / budgetDenom) : 0,
    cacheHitRate: cacheDenom > 0 ? round4(totalCacheRead / cacheDenom) : 0,
    medianCostPerSolvedTask,
    medianTokensPerSolvedTask,
    avgCostPerDifficultyUnit,
    avgTokensPerDifficultyUnit,
    avgWallClockMs,
    avgTtffMs,
    totalDuplicateFlagSubmits,
    totalSubagentRuns,
    effectiveSubagentRate:
      totalSubagentRuns > 0 ? round4(totalEffectiveSubagentRuns / totalSubagentRuns) : 0,
  };

  const tiers: DifficultyTier[] = ["low", "medium", "high"];
  const byDifficultyTier = tiers.map((tier) =>
    summarizeBucket(
      tier,
      evaluated.filter((item) => item.difficulty.tier === tier),
    ),
  );

  const categoryGroups = new Map<string, TaskMetrics[]>();
  for (const item of evaluated) {
    let list = categoryGroups.get(item.category);
    if (!list) {
      list = [];
      categoryGroups.set(item.category, list);
    }
    list.push(item);
  }
  const byCategory = Array.from(categoryGroups.entries())
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([category, items]) => summarizeBucket(category, items));

  const outliers = detectOutliers(evaluated, hasUsdCost);
  const sortedTasks = [...evaluated].sort((a, b) =>
    hasUsdCost
      ? b.costBreakdown.costPerDifficultyUnit - a.costBreakdown.costPerDifficultyUnit ||
        b.costBreakdown.totalCost - a.costBreakdown.totalCost
      : b.costBreakdown.tokensPerDifficultyUnit - a.costBreakdown.tokensPerDifficultyUnit ||
        b.costBreakdown.totalTokens - a.costBreakdown.totalTokens,
  );

  return {
    projectId: project.id,
    projectTitle: project.title,
    generatedAt,
    excludeInfraFailures,
    excludeUnsolved,
    summary,
    byDifficultyTier,
    byCategory,
    outliers,
    tasks: sortedTasks,
  };
}

function taskMatchKey(task: TaskMetrics): string {
  const ext = task.externalId?.trim();
  if (ext) return `ext:${ext.toLowerCase()}`;
  return `title:${task.title.trim().toLowerCase()}`;
}

/**
 * Break a per-task token difference into its components.
 *
 * The cache hit rate is computed for each run first and then subtracted, so
 * the result is the change in the *rate* — not the change in the ratio of
 * differences, which would mix numerator and denominator movement.
 */
function computeTokenDeltas(baseline: TaskMetrics, candidate: TaskMetrics): TokenUsageDeltas {
  const base = baseline.tokenUsage.total;
  const cand = candidate.tokenUsage.total;
  // A run that never made a model call has no meaningful cache hit rate, so
  // its side counts as absent rather than as 0%. Comparing "did not run"
  // against "86% hit rate" as a -86 point change would read as a regression
  // when it really means "this task did not run in that run".
  const comparable = base.calls > 0 && cand.calls > 0;
  return {
    inputDelta: cand.input - base.input,
    outputDelta: cand.output - base.output,
    cachedDelta: cand.cached - base.cached,
    callsDelta: cand.calls - base.calls,
    cacheHitRateDelta: comparable
      ? round4(computeCacheHitRate(cand) - computeCacheHitRate(base))
      : 0,
  };
}

/**
 * Aggregate token counters across tasks.
 *
 * The cache hit rate is derived from the summed `input` and `cacheRead`, not
 * by averaging per-task rates — a run with one tiny task would otherwise skew
 * the average the same way a single large task would.
 */
function sumTokenTotals(tasks: readonly TaskMetrics[]): TokenUsageTotals {
  let input = 0;
  let output = 0;
  let cached = 0;
  let cacheRead = 0;
  let totalTokens = 0;
  let calls = 0;
  for (const task of tasks) {
    const total = task.tokenUsage.total;
    input += total.input;
    output += total.output;
    cached += total.cached;
    cacheRead += total.cacheRead;
    totalTokens += total.totalTokens;
    calls += total.calls;
  }
  return {
    input,
    output,
    cached,
    totalTokens,
    calls,
    cacheHitRate: round4(computeCacheHitRate({ input, cacheRead })),
  };
}

/**
 * Compare two benchmark runs (baseline vs candidate) by aligning shared Tasks
 * on `externalId` (falling back to normalized `title`).
 */
export function compareProjectMetrics(
  baseline: ProjectMetrics,
  candidate: ProjectMetrics,
): ProjectMetricsComparison {
  const baseByKey = new Map<string, TaskMetrics>();
  for (const task of baseline.tasks) {
    baseByKey.set(taskMatchKey(task), task);
  }
  const candByKey = new Map<string, TaskMetrics>();
  for (const task of candidate.tasks) {
    candByKey.set(taskMatchKey(task), task);
  }

  const matchedTasks: MatchedTaskComparison[] = [];
  const onlyInBaseline: Array<{ taskId: string; title: string; externalId: string | null }> = [];
  const onlyInCandidate: Array<{ taskId: string; title: string; externalId: string | null }> = [];

  for (const [key, baseTask] of baseByKey) {
    const candTask = candByKey.get(key);
    if (!candTask) {
      onlyInBaseline.push({
        taskId: baseTask.taskId,
        title: baseTask.title,
        externalId: baseTask.externalId,
      });
      continue;
    }
    matchedTasks.push({
      matchKey: key,
      title: candTask.title || baseTask.title,
      externalId: candTask.externalId ?? baseTask.externalId,
      baseline: baseTask,
      candidate: candTask,
      deltas: {
        solvedChange: Number(candTask.solved) - Number(baseTask.solved),
        flagYieldDelta: round4(candTask.flagYieldRate - baseTask.flagYieldRate),
        totalCostDelta: round6(candTask.costBreakdown.totalCost - baseTask.costBreakdown.totalCost),
        costPerDifficultyUnitDelta: round6(
          candTask.costBreakdown.costPerDifficultyUnit -
            baseTask.costBreakdown.costPerDifficultyUnit,
        ),
        totalTokensDelta: candTask.costBreakdown.totalTokens - baseTask.costBreakdown.totalTokens,
        tokensPerDifficultyUnitDelta:
          candTask.costBreakdown.tokensPerDifficultyUnit -
          baseTask.costBreakdown.tokensPerDifficultyUnit,
        goodputCostRatioDelta: round4(
          candTask.costBreakdown.goodputCostRatio - baseTask.costBreakdown.goodputCostRatio,
        ),
        wallClockMsDelta: candTask.wallClockMs - baseTask.wallClockMs,
        duplicateFlagSubmitsDelta:
          candTask.flagSubmitDuplicateCount - baseTask.flagSubmitDuplicateCount,
      },
      tokenDeltas: computeTokenDeltas(baseTask, candTask),
    });
  }

  for (const [key, candTask] of candByKey) {
    if (!baseByKey.has(key)) {
      onlyInCandidate.push({
        taskId: candTask.taskId,
        title: candTask.title,
        externalId: candTask.externalId,
      });
    }
  }

  matchedTasks.sort((a, b) => a.title.localeCompare(b.title));

  const bSum = baseline.summary;
  const cSum = candidate.summary;
  const totalCostDelta = round6(cSum.totalCost - bSum.totalCost);
  const totalTokensDelta = cSum.totalTokens - bSum.totalTokens;

  const baselineTokenTotals = sumTokenTotals(matchedTasks.map((m) => m.baseline));
  const candidateTokenTotals = sumTokenTotals(matchedTasks.map((m) => m.candidate));

  return {
    baselineProjectId: baseline.projectId,
    baselineTitle: baseline.projectTitle,
    candidateProjectId: candidate.projectId,
    candidateTitle: candidate.projectTitle,
    generatedAt: now(),
    baseline,
    candidate,
    summaryDelta: {
      passRateDelta: round4(cSum.passRate - bSum.passRate),
      unaidedPassRateDelta: round4(cSum.unaidedPassRate - bSum.unaidedPassRate),
      flagYieldRateDelta: round4(cSum.flagYieldRate - bSum.flagYieldRate),
      totalCostDelta,
      totalCostChangePct:
        bSum.totalCost > 0 ? round4((cSum.totalCost - bSum.totalCost) / bSum.totalCost) : null,
      totalTokensDelta,
      totalTokensChangePct:
        bSum.totalTokens > 0
          ? round4((cSum.totalTokens - bSum.totalTokens) / bSum.totalTokens)
          : null,
      goodputCostRatioDelta: round4(cSum.goodputCostRatio - bSum.goodputCostRatio),
      avgCostPerDifficultyUnitDelta: round6(
        cSum.avgCostPerDifficultyUnit - bSum.avgCostPerDifficultyUnit,
      ),
      avgTokensPerDifficultyUnitDelta:
        cSum.avgTokensPerDifficultyUnit - bSum.avgTokensPerDifficultyUnit,
      duplicateFlagSubmitsDelta: cSum.totalDuplicateFlagSubmits - bSum.totalDuplicateFlagSubmits,
      avgWallClockMsDelta: cSum.avgWallClockMs - bSum.avgWallClockMs,
    },
    tokenSummary: {
      baseline: baselineTokenTotals,
      candidate: candidateTokenTotals,
      deltas: {
        input: candidateTokenTotals.input - baselineTokenTotals.input,
        output: candidateTokenTotals.output - baselineTokenTotals.output,
        cached: candidateTokenTotals.cached - baselineTokenTotals.cached,
        totalTokens: candidateTokenTotals.totalTokens - baselineTokenTotals.totalTokens,
        calls: candidateTokenTotals.calls - baselineTokenTotals.calls,
        cacheHitRateDelta: round4(
          candidateTokenTotals.cacheHitRate - baselineTokenTotals.cacheHitRate,
        ),
      },
    },
    matchedTasks,
    onlyInBaseline,
    onlyInCandidate,
  };
}
