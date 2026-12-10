import type { CausalDifficultyMetrics, DifficultyTier } from "../metrics/causal-difficulty.ts";
import type { TaskMetrics } from "../metrics/task-metrics.ts";
import type { TaskMeta } from "../types.ts";

export const TASK_DIFFICULTY_RANK: Record<string, number> = {
  trivial: 0,
  beginner: 1,
  easy: 1,
  简单: 1,
  初级: 1,
  入门: 1,
  normal: 2,
  medium: 2,
  中等: 2,
  中级: 2,
  hard: 3,
  困难: 3,
  高级: 3,
  expert: 4,
  insane: 4,
  extreme: 4,
  地狱: 4,
};

/** Parse a difficulty label (or numeric string) into normalized ordinal rank `0..4`. */
export function parseDifficultyLabelRank(raw: string | undefined): number | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized in TASK_DIFFICULTY_RANK) {
    return TASK_DIFFICULTY_RANK[normalized];
  }
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.min(4, Math.round(numeric)));
}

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

  // Round 1: dispatch multiple parallel BFS scouts up front for non-binary tasks
  // so route/exposure discovery, auth/session checks, and distinct business surfaces
  // explore concurrently; keep binary/reverse/pwn conservative at 1 unless multi-flag.
  if (round <= 1) {
    const cat = input.taskCategory?.trim().toLowerCase();
    const isBinary = cat === "binary" || cat === "reverse" || cat === "pwn";
    const hasPriorComplexity =
      taskMetrics.expectedFlagCount > 1 ||
      (input.initialServiceAssetsCount ?? 0) >= 2 ||
      cat === "pentest";
    if (isBinary) {
      if (hasPriorComplexity && hardMax >= 2) {
        return {
          maxDispatch: clamp(2),
          reason: "第 1 轮二进制多目标/多阶段任务，起步并发设为 2",
          signals,
        };
      }
      return {
        maxDispatch: hardMin,
        reason: "第 1 轮二进制任务单线聚焦分析",
        signals,
      };
    }
    if (hardMax >= 2) {
      const twoFlagFocused =
        taskMetrics.expectedFlagCount === 2 &&
        (input.initialServiceAssetsCount ?? 0) < 2 &&
        cat !== "pentest";
      const initialBfs = twoFlagFocused ? 2 : Math.min(hardMax, 3);
      return {
        maxDispatch: clamp(initialBfs),
        reason: `第 1 轮启动 ${clamp(initialBfs)} 个并行 BFS Scout 覆盖多入口与功能面`,
        signals,
      };
    }
    return {
      maxDispatch: hardMin,
      reason: "第 1 轮受单并发上限限制，单线启动 BFS",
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

export interface DynamicMaxSubagentsPlan {
  enabled: boolean;
  /** Initial total Subagent ceiling derived from static difficulty metadata and expected flags. */
  initialMaxSubagents: number;
  /** Minimum allowable Subagent limit — always >= 50% of `ceiling`. */
  minSubagents: number;
  /** Escalation target when live complexity reaches elevated/hard depth. */
  hardSubagents: number;
  /** Maximum dynamic Subagent ceiling for high/expert or underestimated challenges. */
  ceiling: number;
  /** Normalized static difficulty rank (`0=trivial` .. `4=expert`), or `2` when unset. */
  difficultyRank: number;
  reason: string;
}

export interface DynamicMaxSubagentsInput {
  baseMaxSubagents: number;
  explicitMaxSubagents?: number | undefined;
  expectedFlags: number;
  meta?: Pick<TaskMeta, "difficulty" | "level"> | undefined;
}

const DIFFICULTY_SUBAGENT_MULTIPLIER: readonly number[] = [0.6, 0.85, 1.0, 1.3, 1.6];

function resolveStaticDifficultyRank(meta?: Pick<TaskMeta, "difficulty" | "level">): number {
  const fromLabel = parseDifficultyLabelRank(meta?.difficulty);
  if (fromLabel !== undefined) return fromLabel;
  if (typeof meta?.level === "number" && Number.isFinite(meta.level)) {
    return Math.max(0, Math.min(4, Math.round(meta.level)));
  }
  return 2;
}

/**
 * Compute initial `maxSubagents` and dynamic bounds from static challenge difficulty.
 * Enforces `minSubagents >= ceil(ceiling * 0.5)` so easier labels still receive at
 * least half of the maximum Subagent ceiling and can escalate if runtime signals
 * reveal an underestimated ("扮猪吃老虎") challenge.
 */
export function resolveInitialDynamicMaxSubagents(
  input: DynamicMaxSubagentsInput,
): DynamicMaxSubagentsPlan {
  const base = Math.max(1, Math.floor(input.baseMaxSubagents));
  const flags = Math.max(1, Math.floor(input.expectedFlags || 1));
  const difficultyRank = resolveStaticDifficultyRank(input.meta);

  if (input.explicitMaxSubagents !== undefined) {
    const pinned = Math.max(0, Math.floor(input.explicitMaxSubagents));
    return {
      enabled: false,
      initialMaxSubagents: pinned,
      minSubagents: pinned,
      hardSubagents: pinned,
      ceiling: pinned,
      difficultyRank,
      reason: "使用显式指定的 Subagent 总数上限",
    };
  }

  // Respect tight test/operator ceilings (< 6 subagents) verbatim without scaling.
  if (base < 6) {
    return {
      enabled: false,
      initialMaxSubagents: base,
      minSubagents: base,
      hardSubagents: base,
      ceiling: base,
      difficultyRank,
      reason: "基准 Subagent 上限低于动态调节阈值，保持固定上限",
    };
  }

  const multiFlagFloor = flags > 1 && base >= 10 ? Math.min(30, flags * 4) : 0;
  const ceiling = Math.min(36, Math.max(base, Math.round(base * 1.6), multiFlagFloor));
  const minSubagents = Math.ceil(ceiling * 0.5);
  const hardSubagents = Math.min(ceiling, Math.max(minSubagents, Math.round(base * 1.3), multiFlagFloor));

  const multiplier = DIFFICULTY_SUBAGENT_MULTIPLIER[difficultyRank] ?? 1.0;
  const scaled = Math.round(base * multiplier);
  const initialMaxSubagents = Math.min(ceiling, Math.max(minSubagents, scaled, multiFlagFloor));

  const label = input.meta?.difficulty?.trim() || (input.meta?.level !== undefined ? `level=${input.meta.level}` : "default");
  return {
    enabled: true,
    initialMaxSubagents,
    minSubagents,
    hardSubagents,
    ceiling,
    difficultyRank,
    reason: `按先验难度 (${label}, rank=${difficultyRank}) 设为 ${initialMaxSubagents} 个 Subagent（范围 ${minSubagents}..${ceiling}）`,
  };
}

export interface RequeuedMaxSubagentsInput {
  plan: DynamicMaxSubagentsPlan;
  hasPriorRun: boolean;
  priorAgentFactCount: number;
  priorCausal: Pick<
    CausalDifficultyMetrics,
    | "tier"
    | "difficultyScore"
    | "currentMaxCausalDepth"
    | "independentOpenBranches"
    | "expectedFlagCount"
    | "acceptedFlagCount"
  >;
}

export interface RequeuedMaxSubagentsResult {
  escalated: boolean;
  maxSubagents: number;
  reason?: string;
}

/**
 * Determine the total Subagent limit for a re-queued / subsequent run of a Task.
 *
 * First runs always stay capped at `plan.initialMaxSubagents` so underestimated
 * ("扮猪吃老虎") easy tasks release their slot without starving downstream
 * tasks in the queue. Only when a task returns for a later run ("后一次入队")
 * and prior attempts left real findings or elevated causal complexity does it
 * scale up toward `hardSubagents` / `ceiling`.
 */
export function resolveRequeuedMaxSubagents(
  input: RequeuedMaxSubagentsInput,
): RequeuedMaxSubagentsResult {
  const { plan, hasPriorRun, priorAgentFactCount, priorCausal } = input;
  if (!plan.enabled || !hasPriorRun || plan.initialMaxSubagents >= plan.ceiling) {
    return { escalated: false, maxSubagents: plan.initialMaxSubagents };
  }

  let target = plan.initialMaxSubagents;
  if (priorCausal.tier === "high") {
    target = plan.ceiling;
  } else if (
    priorCausal.tier === "medium" &&
    (priorCausal.currentMaxCausalDepth >= 3 || priorCausal.independentOpenBranches >= 2)
  ) {
    target = Math.max(target, plan.hardSubagents);
  } else if (
    priorCausal.acceptedFlagCount > 0 &&
    priorCausal.acceptedFlagCount < priorCausal.expectedFlagCount
  ) {
    target = Math.max(
      target,
      plan.hardSubagents,
      Math.min(plan.ceiling, priorCausal.expectedFlagCount * 4),
    );
  } else if (priorAgentFactCount > 0) {
    target = Math.max(target, plan.hardSubagents);
  }

  if (target <= plan.initialMaxSubagents) {
    return { escalated: false, maxSubagents: plan.initialMaxSubagents };
  }

  const nextMax = Math.min(plan.ceiling, target);
  return {
    escalated: true,
    maxSubagents: nextMax,
    reason: `后一次入队重跑检测到历史有效进展与复杂度 (tier=${priorCausal.tier}, 深度=${priorCausal.currentMaxCausalDepth}, 分支=${priorCausal.independentOpenBranches}, 历史Fact=${priorAgentFactCount})，动态扩容最大 Subagent 数 ${plan.initialMaxSubagents} → ${nextMax}`,
  };
}

export interface DynamicTaskTimeBudgetInput {
  baseMinutes: number;
  expectedFlags: number;
  /** Zero-based scheduling round completed so far (0 -> 1.0x, 1 -> 1.5x, 2 -> 2.0x, ...). */
  scheduleRound?: number;
  hasPriorRun?: boolean;
  priorCausal?: Pick<
    CausalDifficultyMetrics,
    | "tier"
    | "currentMaxCausalDepth"
    | "independentOpenBranches"
    | "expectedFlagCount"
    | "acceptedFlagCount"
  >;
  priorWasteRatio?: number;
  priorAgentFactCount?: number;
}

export interface DynamicTaskTimeBudgetResult {
  minutes: number;
  scaled: boolean;
  reason?: string;
}

/**
 * Dynamically scale per-run time budget.
 * When `scheduleRound` is supplied:
 * - Round 0 (`scheduleRound === 0`) always uses `1.0x` base budget for fast full-queue sweeps;
 * - Round >= 1 scales conservatively (max `1.5x`) ONLY for partial-flag / high-progress reruns,
 *   keeps moderate zero-win reruns at `1.0x`, and tightens visibly stalled/high-waste reruns (`0.85x`)
 *   so unproductive reruns yield container slots promptly.
 */
export function resolveDynamicTaskTimeBudgetMinutes(
  input: DynamicTaskTimeBudgetInput,
): DynamicTaskTimeBudgetResult {
  const base = input.baseMinutes;
  if (!Number.isFinite(base) || base <= 0) {
    return { minutes: 0, scaled: false };
  }
  if (input.scheduleRound !== undefined) {
    if (base < 1) {
      return { minutes: base, scaled: false };
    }
    const round = Math.max(0, Math.floor(input.scheduleRound));
    if (round === 0) {
      return { minutes: base, scaled: false };
    }

    const flags = Math.max(1, Math.floor(input.expectedFlags || 1));
    const wasteRatio = input.priorWasteRatio ?? 0;
    const pc = input.priorCausal;

    if (input.hasPriorRun && pc) {
      const hasPartialFlags = pc.acceptedFlagCount > 0 && pc.acceptedFlagCount < flags;
      const hasHighProgress =
        pc.tier === "high" || (pc.currentMaxCausalDepth >= 3 && wasteRatio < 0.55);
      const isStalledPrior =
        !hasPartialFlags &&
        !hasHighProgress &&
        (wasteRatio >= 0.55 ||
          (pc.currentMaxCausalDepth <= 1 && (input.priorAgentFactCount ?? 0) === 0));

      if (hasPartialFlags || hasHighProgress) {
        const roundMultiplier = Math.min(1.5, 1 + 0.25 * round);
        const minutes = Math.round(base * roundMultiplier * 100) / 100;
        const kindLabel = hasPartialFlags ? "部分得分续跑" : "高进展深挖";
        return {
          minutes,
          scaled: true,
          reason: `轮次时间预算（${kindLabel}）第 ${round + 1} 轮 ${base}m → ${minutes}m（${roundMultiplier.toFixed(2)}×）`,
        };
      }
      if (isStalledPrior) {
        const multiplier = 0.85;
        const minutes = Math.round(base * multiplier * 100) / 100;
        return {
          minutes,
          scaled: true,
          reason: `轮次时间预算（前期停滞/高空跑）第 ${round + 1} 轮收敛 ${base}m → ${minutes}m（0.85×）`,
        };
      }
      return { minutes: base, scaled: false };
    }

    const roundMultiplier = Math.min(1.5, 1 + 0.25 * round);
    if (roundMultiplier <= 1.0001) {
      return { minutes: base, scaled: false };
    }
    const minutes = Math.round(base * roundMultiplier * 100) / 100;
    return {
      minutes,
      scaled: true,
      reason: `轮次递增时间预算 第 ${round + 1} 轮 ${base}m → ${minutes}m（${roundMultiplier.toFixed(2)}×）`,
    };
  }
  const flags = Math.max(1, Math.floor(input.expectedFlags || 1));
  if (base < 1 && flags === 1) {
    return { minutes: base, scaled: false };
  }

  const multiFlagMultiplier = flags > 1 ? Math.min(2.5, 1 + 0.5 * (flags - 1)) : 1.0;

  let progressMultiplier = 1.0;
  const wasteRatio = input.priorWasteRatio ?? 0;
  if (input.hasPriorRun && input.priorCausal) {
    const pc = input.priorCausal;
    if (pc.acceptedFlagCount > 0 && pc.acceptedFlagCount < flags) {
      progressMultiplier = 1.4;
    } else if (
      pc.tier === "high" ||
      (pc.currentMaxCausalDepth >= 3 && wasteRatio < 0.6)
    ) {
      progressMultiplier = 1.3;
    } else if (
      pc.currentMaxCausalDepth >= 2 &&
      (input.priorAgentFactCount ?? 0) > 0 &&
      wasteRatio < 0.45
    ) {
      progressMultiplier = 1.2;
    }
  }

  const maxMultiplier = Math.max(2.5, multiFlagMultiplier * 1.25);
  const multiplier = Math.min(maxMultiplier, multiFlagMultiplier * progressMultiplier);
  if (multiplier <= 1.0001) {
    return { minutes: base, scaled: false };
  }

  const minutes = Math.round(base * multiplier * 100) / 100;
  const reasons: string[] = [];
  if (multiFlagMultiplier > 1) reasons.push(`多Flag(${flags})×${multiFlagMultiplier.toFixed(2)}`);
  if (progressMultiplier > 1) reasons.push(`有效进展×${progressMultiplier.toFixed(2)}`);
  return {
    minutes,
    scaled: true,
    reason: `动态拉长单轮时间预算 ${base}m → ${minutes}m（${reasons.join(" + ")}）`,
  };
}

/** @deprecated Legacy alias of `DynamicMaxSubagentsPlan`. */
export interface DynamicMaxRoundsPlan {
  enabled: boolean;
  initialMaxRounds: number;
  minRounds: number;
  hardRounds: number;
  ceiling: number;
  difficultyRank: number;
  reason: string;
}

/** @deprecated Legacy alias of `DynamicMaxSubagentsInput`. */
export interface DynamicMaxRoundsInput {
  baseMaxRounds: number;
  explicitMaxRounds?: number | undefined;
  expectedFlags: number;
  meta?: Pick<TaskMeta, "difficulty" | "level"> | undefined;
}

/** @deprecated Legacy wrapper delegating to `resolveInitialDynamicMaxSubagents`. */
export function resolveInitialDynamicMaxRounds(
  input: DynamicMaxRoundsInput,
): DynamicMaxRoundsPlan {
  const plan = resolveInitialDynamicMaxSubagents({
    baseMaxSubagents: input.baseMaxRounds,
    ...(input.explicitMaxRounds !== undefined
      ? { explicitMaxSubagents: Math.max(1, Math.floor(input.explicitMaxRounds)) }
      : {}),
    expectedFlags: input.expectedFlags,
    ...(input.meta !== undefined ? { meta: input.meta } : {}),
  });
  return {
    enabled: plan.enabled,
    initialMaxRounds: plan.initialMaxSubagents,
    minRounds: plan.minSubagents,
    hardRounds: plan.hardSubagents,
    ceiling: plan.ceiling,
    difficultyRank: plan.difficultyRank,
    reason: plan.reason,
  };
}

/** @deprecated Legacy alias of `RequeuedMaxSubagentsInput`. */
export interface RequeuedMaxRoundsInput {
  plan: DynamicMaxRoundsPlan;
  hasPriorRun: boolean;
  priorAgentFactCount: number;
  priorCausal: RequeuedMaxSubagentsInput["priorCausal"];
}

/** @deprecated Legacy alias of `RequeuedMaxSubagentsResult`. */
export interface RequeuedMaxRoundsResult {
  escalated: boolean;
  maxRounds: number;
  reason?: string;
}

/** @deprecated Legacy wrapper delegating to `resolveRequeuedMaxSubagents`. */
export function resolveRequeuedMaxRounds(
  input: RequeuedMaxRoundsInput,
): RequeuedMaxRoundsResult {
  const res = resolveRequeuedMaxSubagents({
    plan: {
      enabled: input.plan.enabled,
      initialMaxSubagents: input.plan.initialMaxRounds,
      minSubagents: input.plan.minRounds,
      hardSubagents: input.plan.hardRounds,
      ceiling: input.plan.ceiling,
      difficultyRank: input.plan.difficultyRank,
      reason: input.plan.reason,
    },
    hasPriorRun: input.hasPriorRun,
    priorAgentFactCount: input.priorAgentFactCount,
    priorCausal: input.priorCausal,
  });
  return {
    escalated: res.escalated,
    maxRounds: res.maxSubagents,
    ...(res.reason ? { reason: res.reason } : {}),
  };
}

export interface BreakthroughBonusInput {
  meta?: Pick<TaskMeta, "difficulty" | "level"> | undefined;
  causalTier?: DifficultyTier;
}

export interface BreakthroughBonusResult {
  bonusSubagents: number;
  difficultyRank: number;
  reason: string;
}

/**
 * Compute one-time Subagent quota reward granted upon a verified breakthrough
 * Fact, scaled by task difficulty with a strict floor of 2.
 */
export function resolveBreakthroughBonusSubagents(
  input: BreakthroughBonusInput,
): BreakthroughBonusResult {
  const explicitLabel = parseDifficultyLabelRank(input.meta?.difficulty);
  const explicitNumeric =
    typeof input.meta?.level === "number" && Number.isFinite(input.meta.level)
      ? Math.max(0, Math.min(4, Math.round(input.meta.level)))
      : undefined;
  const staticRank = resolveStaticDifficultyRank(input.meta);

  let effectiveRank = staticRank;
  if (explicitLabel === undefined && explicitNumeric === undefined) {
    effectiveRank =
      input.causalTier === "high" ? 3 : input.causalTier === "medium" ? 2 : 1;
  } else if (input.causalTier === "high" && effectiveRank < 3) {
    effectiveRank = 3;
  }

  const bonusSubagents =
    effectiveRank >= 3 ? 4 : effectiveRank === 2 ? 3 : 2;
  const label =
    input.meta?.difficulty?.trim() ||
    (explicitNumeric !== undefined ? `level=${explicitNumeric}` : input.causalTier ?? "default");
  return {
    bonusSubagents,
    difficultyRank: effectiveRank,
    reason: `按任务难度 (${label}, rank=${effectiveRank}) 奖励 +${bonusSubagents} 个专项 Subagent 额度`,
  };
}
