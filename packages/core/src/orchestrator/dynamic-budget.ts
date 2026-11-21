import type { DifficultyTier } from "../metrics/causal-difficulty.ts";
import type { TaskMetrics } from "../metrics/task-metrics.ts";

export interface DynamicSubagentBudgetInput {
  round: number;
  baseMaxDispatch: number;
  minDispatch?: number;
  taskCategory?: string;
  taskDifficulty?: string;
  taskScore?: number;
  initialServiceAssetsCount?: number;
  taskMetrics: Pick<
    TaskMetrics,
    | "expectedFlagCount"
    | "acceptedFlagCount"
    | "effectiveSubagentRate"
    | "subagentRuns"
    | "containerRestarts"
    | "difficulty"
    | "costBreakdown"
  >;
  /** Subagent runs completed in the immediately preceding round. */
  previousRoundRuns?: number;
  /** Subagent runs from the immediately preceding round that produced Facts or claimed Goals. */
  previousRoundEffectiveRuns?: number;
  /** Unclaimed open Possibilities currently available for dispatch. */
  openPossibilityCount?: number;
}

export interface DynamicSubagentBudgetDecision {
  maxDispatch: number;
  reason: string;
  signals: {
    round: number;
    baseMaxDispatch: number;
    remainingFlags: number;
    independentOpenBranches: number;
    previousRoundEffectiveRate: number | null;
    productiveCostRatio: number;
    containerRestarts: number;
    difficultyTier: DifficultyTier;
  };
}

/**
 * Dynamically size the per-round Subagent dispatch cap from runtime complexity
 * and efficiency signals:
 *
 * - Round 1 starts lean (`1` by default; `2` for prior multi-flag / multi-asset /
 *   multi-stage pentest tasks) so simple challenges do not burn parallel slots.
 * - Round >= 2 scales up when independent branches open up and prior runs are
 *   productive, and scales back down to `1` on single-point convergence, zero-yield
 *   stalls, excessive waste cost, or repeated container restarts.
 */
export function resolveRoundSubagentBudget(
  input: DynamicSubagentBudgetInput,
): DynamicSubagentBudgetDecision {
  const hardMax = Math.max(1, Math.floor(input.baseMaxDispatch));
  const hardMin = Math.min(hardMax, Math.max(1, Math.floor(input.minDispatch ?? 1)));
  const { taskMetrics, round } = input;
  const remainingFlags = Math.max(0, taskMetrics.expectedFlagCount - taskMetrics.acceptedFlagCount);
  const branches = taskMetrics.difficulty.independentOpenBranches;
  const prevRuns = input.previousRoundRuns ?? 0;
  const prevEffective = input.previousRoundEffectiveRuns ?? 0;
  const prevRate = prevRuns > 0 ? Math.round((prevEffective / prevRuns) * 10_000) / 10_000 : null;

  const signals: DynamicSubagentBudgetDecision["signals"] = {
    round,
    baseMaxDispatch: hardMax,
    remainingFlags,
    independentOpenBranches: branches,
    previousRoundEffectiveRate: prevRate,
    productiveCostRatio: taskMetrics.costBreakdown.productiveCostRatio,
    containerRestarts: taskMetrics.containerRestarts,
    difficultyTier: taskMetrics.difficulty.tier,
  };

  const clamp = (value: number, ceiling = hardMax): number =>
    Math.max(hardMin, Math.min(ceiling, Math.floor(value)));

  // Round 1: conservative baseline unless strong prior complexity signals exist.
  if (round <= 1) {
    const normalizedDiff = (input.taskDifficulty ?? "").trim().toLowerCase();
    const hasPriorComplexity =
      taskMetrics.expectedFlagCount > 1 ||
      (input.initialServiceAssetsCount ?? 0) >= 2 ||
      input.taskCategory === "pentest" ||
      normalizedDiff === "hard" ||
      (input.taskScore !== undefined && input.taskScore >= 300);
    if (hasPriorComplexity && hardMax >= 2) {
      return {
        maxDispatch: clamp(2),
        reason: "第 1 轮先验高难度/多目标任务，起步并发设为 2",
        signals,
      };
    }
    return {
      maxDispatch: hardMin,
      reason: "第 1 轮保守单线探路，避免简单题并发空跑",
      signals,
    };
  }

  // Round >= 2: shrink immediately when the previous round yielded zero Facts/Goals.
  if (prevRate !== null && prevRate === 0) {
    return {
      maxDispatch: hardMin,
      reason: "上轮并发零有效产出，缩容至单线收敛重规划",
      signals,
    };
  }

  // Guard against excessive cumulative waste budget (USD cost when reported, else Tokens).
  const hasBudget =
    taskMetrics.costBreakdown.totalCost > 0 || taskMetrics.costBreakdown.totalTokens > 0;
  const wasteRatio = taskMetrics.costBreakdown.wasteRatio;
  if (hasBudget && wasteRatio >= 0.55 && taskMetrics.subagentRuns >= 2) {
    return {
      maxDispatch: hardMin,
      reason: `累计空跑成本占比过高 (${(wasteRatio * 100).toFixed(0)}%)，缩容至单线止损`,
      signals,
    };
  }

  // Stateful target guard: repeated container restarts throttle concurrency.
  let effectiveCeiling = hardMax;
  if (taskMetrics.containerRestarts >= 2) {
    return {
      maxDispatch: hardMin,
      reason: `靶场已重启 ${taskMetrics.containerRestarts} 次，降为单线避免并发干扰容器状态`,
      signals,
    };
  }
  if (taskMetrics.containerRestarts === 1) {
    effectiveCeiling = Math.min(hardMax, 2);
  }

  // Single-point convergence / final-flag wrap-up.
  const openCount = input.openPossibilityCount;
  if (branches <= 1 && (remainingFlags <= 1 || (openCount !== undefined && openCount <= 1))) {
    return {
      maxDispatch: hardMin,
      reason: "当前探索面已收敛至单点或收尾阶段，缩容为单线推进",
      signals,
    };
  }

  // Scale up proportional to independent branches & remaining multi-flag surface.
  let desired = Math.max(1, branches);
  if (remainingFlags >= 2 && taskMetrics.difficulty.currentMaxCausalDepth >= 1) {
    desired = Math.max(desired, Math.min(remainingFlags, 3));
  }
  if (taskMetrics.difficulty.tier === "high" && branches >= 2) {
    desired = Math.max(desired, effectiveCeiling);
  }

  const maxDispatch = clamp(desired, effectiveCeiling);
  const restartNote = taskMetrics.containerRestarts === 1 ? "（容器曾重启，封顶 2）" : "";
  return {
    maxDispatch,
    reason: `运行时分叉 ${branches} 条独立路径、剩余 ${remainingFlags} 个 flag，动态分配 ${maxDispatch} 个 Subagent${restartNote}`,
    signals,
  };
}
