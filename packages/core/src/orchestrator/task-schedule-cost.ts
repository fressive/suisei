import { isBreakthroughFact } from "../agent/fact-tool.ts";
import {
  computeCausalDifficulty,
  isAcceptedValidationFact,
} from "../metrics/causal-difficulty.ts";
import { computeTaskMetrics } from "../metrics/task-metrics.ts";
import type {
  AgentRunRecord,
  Fact,
  Goal,
  PossibilityWithSources,
  Task,
} from "../types.ts";
import { inferTaskCategory } from "./category.ts";
import { parseDifficultyLabelRank } from "./dynamic-budget.ts";
import { rankOpenPossibilitiesByCost } from "./possibility-selector.ts";

export type TaskScheduleTier = "harvest" | "progressing" | "cold" | "stalled";

export interface TaskScheduleCostEstimate {
  taskId: string;
  tier: TaskScheduleTier;
  /** Composite priority score (lower = schedule sooner). */
  score: number;
  /** Solving progress score (higher = further along toward solving). */
  progressScore: number;
  hasPriorExecution: boolean;
  hasVerifiedCapability: boolean;
  stalled: boolean;
  acceptedFlagCount: number;
  expectedFlagCount: number;
  subagentRuns: number;
  currentMaxCausalDepth: number;
  bestOpenScore: number | null;
  components: {
    decayedPrior: number;
    frontierWork: number;
    empiricalStallPenalty: number;
    sunkRequeuePenalty: number;
    infraPenalty: number;
    momentumBonus: number;
    waitAgeBonus: number;
  };
}

export interface EstimateTaskScheduleCostInput {
  task: Task;
  goals: readonly Goal[];
  facts: readonly Fact[];
  possibilities: readonly PossibilityWithSources[];
  runs: readonly AgentRunRecord[];
  retractedFactIds?: ReadonlySet<string>;
  requeueCount?: number;
  /** Enqueue / last-requeue timestamp (ms) used for anti-starvation aging. */
  queuedAtMs?: number;
  nowMs?: number;
}

const VERIFIED_CAPABILITY_PREFIX_RE =
  /^(?:cred|exploit|vuln|privesc|lateral|harvest)\//i;
const SURFACE_SINK_SEGMENT_RE = /^surface\/[^/]+\/[^/]+/i;
const PRIOR_COST_BY_RANK = [8, 13, 18, 24, 30] as const;

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveStaticPriorCost(task: Task, expectedFlags: number): number {
  const rank =
    parseDifficultyLabelRank(task.meta?.difficulty) ??
    (typeof task.meta?.level === "number" && Number.isFinite(task.meta.level)
      ? Math.max(0, Math.min(4, Math.round(task.meta.level)))
      : 2);
  let base = PRIOR_COST_BY_RANK[rank] ?? 18;
  if (typeof task.meta?.solveCount === "number" && task.meta.solveCount > 0) {
    base -= Math.min(4, Math.log10(task.meta.solveCount + 1) * 1.6);
  }
  // Amortize multi-flag static difficulty per expected reward so multi-flag tasks are
  // not artificially buried before round 1 even runs.
  if (expectedFlags > 1) {
    base = base / (1 + 0.35 * (expectedFlags - 1));
  }
  return Math.max(4, base);
}

function isPositiveAgentFact(
  fact: Fact,
  retractedFactIds?: ReadonlySet<string>,
): boolean {
  if (retractedFactIds?.has(fact.id)) return false;
  if (fact.path.startsWith("__")) return false;
  if (
    fact.path.startsWith("negative/") ||
    fact.path.startsWith("blocked/") ||
    fact.path.startsWith("infra/")
  ) {
    return false;
  }
  if (fact.path.startsWith("validation/")) {
    return isAcceptedValidationFact(fact);
  }
  return fact.origin === "agent";
}

function isVerifiedCapabilityFact(fact: Fact): boolean {
  if (isAcceptedValidationFact(fact)) return true;
  return (
    VERIFIED_CAPABILITY_PREFIX_RE.test(fact.path) ||
    SURFACE_SINK_SEGMENT_RE.test(fact.path)
  );
}

/**
 * Estimate dynamic scheduling priority cost across queued Tasks.
 *
 * Balances:
 *  - Cold-start prior cost amortized per expected flag;
 *  - Verified capability & non-saturated Open frontier distance (filtering speculative decoys);
 *  - Universal empirical stall / waste penalty across ALL difficulty labels;
 *  - Partial-flag / high-momentum priority boost vs sunk-epoch requeue decay & anti-starvation aging.
 */
export function estimateTaskScheduleCost(
  input: EstimateTaskScheduleCostInput,
): TaskScheduleCostEstimate {
  const { task, goals, facts, possibilities, runs, retractedFactIds } = input;
  const category = inferTaskCategory({ meta: task.meta, facts });
  const causal = computeCausalDifficulty({ task, goals, facts, possibilities });
  const metrics = computeTaskMetrics({
    task,
    goals,
    facts,
    possibilities,
    runs,
  });
  const ranked = rankOpenPossibilitiesByCost({
    possibilities,
    facts,
    goals,
    ...(retractedFactIds ? { retractedFactIds } : {}),
    agentRuns: runs,
    category,
    expectedFlagCount: causal.expectedFlagCount,
  });

  const activePositiveAgentFacts = facts.filter((f) =>
    isPositiveAgentFact(f, retractedFactIds),
  );
  const verifiedFactIds = new Set(
    activePositiveAgentFacts
      .filter((f) => isVerifiedCapabilityFact(f))
      .map((f) => f.id),
  );
  const hasVerifiedCapability =
    causal.acceptedFlagCount > 0 || verifiedFactIds.size > 0;

  const hasPriorExecution =
    runs.some((r) => r.kind === "subagent") || activePositiveAgentFacts.length > 0;
  const priorCost = resolveStaticPriorCost(task, causal.expectedFlagCount);

  const nowMs = input.nowMs ?? Date.now();
  const waitMinutes =
    input.queuedAtMs !== undefined && Number.isFinite(input.queuedAtMs)
      ? Math.max(0, (nowMs - input.queuedAtMs) / 60_000)
      : 0;
  const waitAgeBonus = Math.min(10, waitMinutes * 0.25);
  const requeueCount = Math.max(0, input.requeueCount ?? 0);

  if (!hasPriorExecution) {
    const score = roundScore(priorCost - waitAgeBonus);
    return {
      taskId: task.id,
      tier: "cold",
      score,
      progressScore: 0,
      hasPriorExecution: false,
      hasVerifiedCapability: false,
      stalled: false,
      acceptedFlagCount: causal.acceptedFlagCount,
      expectedFlagCount: causal.expectedFlagCount,
      subagentRuns: 0,
      currentMaxCausalDepth: 0,
      bestOpenScore: null,
      components: {
        decayedPrior: roundScore(priorCost),
        frontierWork: 0,
        empiricalStallPenalty: 0,
        sunkRequeuePenalty: 0,
        infraPenalty: 0,
        momentumBonus: 0,
        waitAgeBonus: roundScore(waitAgeBonus),
      },
    };
  }

  const priorDecay = Math.exp(-metrics.subagentRuns / 3.5);
  const decayedPrior = priorCost * priorDecay;

  const readyOpen = ranked.ranked.filter(
    (entry) => !entry.saturated && !entry.preconditionsUnmet,
  );
  const bestReady = readyOpen[0];
  const bestAny = ranked.ranked[0];
  const allSaturatedOrUnmet =
    ranked.ranked.length > 0 && ranked.readyOrderedIds.length === 0;

  const possibilityById = new Map(possibilities.map((p) => [p.id, p]));
  const bestReadyPoss = bestReady
    ? possibilityById.get(bestReady.possibilityId)
    : undefined;
  const bestReadyHasVerifiedSource = Boolean(
    bestReadyPoss?.sources.some((fid) => verifiedFactIds.has(fid)),
  );
  const bestReadyVerifiedNearGoal = Boolean(
    bestReady &&
      bestReady.failureCount === 0 &&
      (causal.acceptedFlagCount > 0 ||
        bestReadyHasVerifiedSource ||
        (bestReady.normalizedProfile.goalProximity === "direct_goal" &&
          bestReady.normalizedProfile.directSignalStrength === "strong" &&
          bestReady.ancestorDepth >= 2)),
  );

  let frontierWork: number;
  if (
    causal.acceptedFlagCount > 0 &&
    causal.acceptedFlagCount < causal.expectedFlagCount
  ) {
    frontierWork = 4;
  } else if (bestReady && bestReadyVerifiedNearGoal) {
    frontierWork = Math.min(18, Math.max(4, bestReady.totalScore * 0.75));
  } else if (bestReady) {
    frontierWork = Math.min(24, Math.max(12, 12 + bestReady.totalScore * 0.45));
  } else {
    frontierWork = 26;
  }

  const lowYield =
    metrics.subagentRuns >= 2 &&
    !hasVerifiedCapability &&
    (metrics.effectiveSubagentRate < 0.4 ||
      metrics.costBreakdown.wasteRatio >= 0.55);
  const repeatedTimeouts =
    metrics.timeoutRuns >= 2 &&
    causal.currentMaxCausalDepth <= 1 &&
    !hasVerifiedCapability;
  const zeroYieldRuns =
    metrics.subagentRuns >= 3 && activePositiveAgentFacts.length === 0;
  const repeatedRequeueNoBreak = requeueCount >= 2 && !hasVerifiedCapability;

  const stalled =
    lowYield ||
    repeatedTimeouts ||
    allSaturatedOrUnmet ||
    zeroYieldRuns ||
    repeatedRequeueNoBreak;

  let empiricalStallPenalty = 0;
  if (stalled) {
    empiricalStallPenalty =
      16 +
      metrics.costBreakdown.wasteRatio * 12 +
      Math.min(12, metrics.timeoutRuns * 4) +
      (allSaturatedOrUnmet ? 12 : 0);
  }

  const partialFlagHarvest =
    causal.acceptedFlagCount > 0 &&
    causal.acceptedFlagCount < causal.expectedFlagCount;

  // Repeated epoch requeues without solving decay priority so even a deceptive
  // "near-goal" decoy branch cannot monopolize queue slots across many epochs.
  // Active multi-flag harvest tasks only pay a light anti-monopoly decay so
  // remaining high-yield flags are harvested ahead of zero-yield stalled lines.
  let sunkRequeuePenalty = partialFlagHarvest
    ? requeueCount * 2
    : requeueCount * 7;
  if (stalled) {
    sunkRequeuePenalty += Math.min(12, requeueCount * 3);
  }
  if (bestReady && bestReady.failureCount > 0 && !bestReadyVerifiedNearGoal) {
    sunkRequeuePenalty += 6;
  }

  let momentumBonus = 0;
  if (partialFlagHarvest) {
    momentumBonus = 18;
  } else if (!stalled && hasVerifiedCapability && bestReadyVerifiedNearGoal) {
    momentumBonus = 10;
  } else if (
    !stalled &&
    causal.currentMaxCausalDepth >= 2 &&
    metrics.effectiveSubagentRate >= 0.45
  ) {
    momentumBonus = 6;
  }

  const infraPenalty = metrics.infraAffected
    ? hasVerifiedCapability
      ? 4
      : 12
    : 0;

  const tier: TaskScheduleTier =
    partialFlagHarvest ||
    (!stalled && hasVerifiedCapability && bestReadyVerifiedNearGoal && requeueCount <= 1)
      ? "harvest"
      : stalled
        ? "stalled"
        : "progressing";

  const totalScore =
    decayedPrior +
    frontierWork +
    empiricalStallPenalty +
    sunkRequeuePenalty +
    infraPenalty -
    momentumBonus -
    waitAgeBonus;

  const flagRatio =
    causal.expectedFlagCount > 0
      ? Math.min(1, causal.acceptedFlagCount / causal.expectedFlagCount)
      : 0;
  const breakthroughCount = activePositiveAgentFacts.filter((f) =>
    isBreakthroughFact(f),
  ).length;
  const progressScore = roundScore(
    flagRatio * 10_000 +
      causal.acceptedFlagCount * 500 +
      (hasVerifiedCapability ? 2_000 : 0) +
      Math.min(8, breakthroughCount) * 250 +
      Math.min(10, verifiedFactIds.size) * 100 +
      causal.currentMaxCausalDepth * 150 +
      causal.criticalPathHops * 100 +
      metrics.effectiveSubagentRate * 100 +
      Math.min(10, activePositiveAgentFacts.length) * 15 -
      metrics.costBreakdown.wasteRatio * 50,
  );

  return {
    taskId: task.id,
    tier,
    score: roundScore(totalScore),
    progressScore,
    hasPriorExecution: true,
    hasVerifiedCapability,
    stalled,
    acceptedFlagCount: causal.acceptedFlagCount,
    expectedFlagCount: causal.expectedFlagCount,
    subagentRuns: metrics.subagentRuns,
    currentMaxCausalDepth: causal.currentMaxCausalDepth,
    bestOpenScore: bestAny ? bestAny.totalScore : null,
    components: {
      decayedPrior: roundScore(decayedPrior),
      frontierWork: roundScore(frontierWork),
      empiricalStallPenalty: roundScore(empiricalStallPenalty),
      sunkRequeuePenalty: roundScore(sunkRequeuePenalty),
      infraPenalty: roundScore(infraPenalty),
      momentumBonus: roundScore(momentumBonus),
      waitAgeBonus: roundScore(waitAgeBonus),
    },
  };
}
