import { isBreakthroughFact } from "../agent/fact-tool.ts";
import {
  computeBackgroundTaskCost,
  type BackgroundTaskCostRecord,
} from "../agent/background-process.ts";
import { summarizeMessagesTokenUsage } from "../agent/usage.ts";
import { isOpenPossibility } from "../graph/open-possibilities.ts";
import {
  computeChecklistCostBreakdown,
  resolvePossibilitySearchMode,
  type ChecklistCostBreakdown,
} from "../graph/possibility-cost.ts";
import type {
  AgentRunRecord,
  Fact,
  Goal,
  PossibilityCostProfile,
  PossibilitySearchMode,
  PossibilityWithSources,
} from "../types.ts";
import { computeCoverage, resolveSurfaceFamilyId } from "./coverage.ts";
import { isUnassessedAttempt } from "./rate-limit.ts";

/**
 * Programmatic Weighted A* Possibility selector (`f(p) = g(p) + omega * h(p)`).
 *
 * Combines:
 *  - Deterministic weighted score of LLM `cost_profile` checklist attributes (`gChecklist`, `hChecklist`);
 *  - Historical DAG sunk cost & depth (`gAncestors`);
 *  - Quadratic retry penalty `gamma * k^2` and `(asset, family)` saturation / unfreeze gate (`gRetry`, `gSaturation`);
 *  - Graph-derived heuristic proximity (`hGraph`: strong positive source Facts, untried orthogonal families, post-recon phases).
 *
 * Strictly domain-agnostic (`AGENTS.md`): zero challenge- or tech-stack-specific rules.
 */

export interface AStarSelectorConfig {
  /** Weighted A* inflation factor for `h(p)` (`f = g + omega * h`). */
  omega: number;
  /** Baseline heuristic distance before positive reductions. */
  baseHeuristic: number;
  /** Quadratic multiplier `gamma` in `gamma * k^2` retry penalty. */
  retryGamma: number;
  /** Consecutive fruitless `(asset, family)` attempts before marking `SATURATED`. */
  saturationThreshold: number;
  /** Penalty applied to `SATURATED` `(asset, family)` lines lacking newer positive facts. */
  saturationPenalty: number;
  /**
   * Task-level ratio of assessed ended attempts that produced no positive Fact,
   * above which only goal-directed or evidence-backed lines stay dispatchable.
   *
   * `(asset, family)` saturation alone cannot stop breadth drift: a planner can
   * always mint a fresh third path segment, which resets that family's failure
   * count to zero. The task-level ratio is immune to renaming because it counts
   * outcomes, not path names. Set to `> 1` to disable.
   */
  fruitlessRatioThreshold: number;
  /** Minimum assessed ended attempts before the ratio gate may engage. */
  fruitlessRatioMinSamples: number;
  /** Weight per DAG ancestor hop along `p.sources`. */
  ancestorDepthWeight: number;
  /** Weight per USD spent in ancestor `agent_runs` along `p.sources`. */
  ancestorUsdWeight: number;
  /** Weight per 100k tokens spent in ancestor `agent_runs` (used when USD cost is 0/unreported). */
  ancestorTokens100kWeight: number;
  /** Upper bound on historical ancestor sunk-cost penalty so expensive recon can still feed cheap exploits. */
  maxAncestorCostPenalty: number;
}

export const DEFAULT_ASTAR_CONFIG: AStarSelectorConfig = {
  omega: 1.5,
  baseHeuristic: 10.0,
  retryGamma: 2.0,
  saturationThreshold: 3,
  saturationPenalty: 30.0,
  fruitlessRatioThreshold: 0.4,
  fruitlessRatioMinSamples: 8,
  ancestorDepthWeight: 0.8,
  ancestorUsdWeight: 4.0,
  ancestorTokens100kWeight: 0.2,
  maxAncestorCostPenalty: 8.0,
};

export interface PossibilityScoreBreakdown {
  possibilityId: string;
  path: string;
  description: string;
  assetKey: string;
  familyId: string;
  searchMode: PossibilitySearchMode;
  inheritsBreakthrough: boolean;
  /** Total Weighted A* score `f(p) = g(p) + omega * h(p)` (lower = better). */
  totalScore: number;
  g: number;
  h: number;
  omega: number;
  gChecklist: number;
  gAncestors: number;
  gRetry: number;
  gSaturation: number;
  hChecklist: number;
  hGraph: number;
  failureCount: number;
  preconditionsUnmet: boolean;
  saturated: boolean;
  unfrozenByNewFact: boolean;
  /**
   * Whether any source Fact is a strong positive (`vuln/`, `cred/`, `exploit/`,
   * `privesc/`, …). Read off the graph, unlike `directSignalStrength`, which is
   * the planner's own rating of a direction it has not tried yet.
   */
  hasStrongPositiveSource: boolean;
  ancestorDepth: number;
  ancestorCostUsd: number;
  ancestorTokens: number;
  ancestorBackgroundDurationMs: number;
  checklist: ChecklistCostBreakdown;
  normalizedProfile: Required<PossibilityCostProfile>;
}

export type SelectorAgentRunLike = Pick<
  AgentRunRecord,
  "id" | "possibilityId" | "kind" | "status" | "factIds" | "tokenUsage" | "model"
> & {
  error?: string | null;
  messages?: AgentRunRecord["messages"];
};

export interface RankOpenPossibilitiesInput {
  possibilities: readonly PossibilityWithSources[];
  facts: readonly Fact[];
  goals?: readonly Goal[];
  retractedFactIds?: ReadonlySet<string>;
  agentRuns?: readonly SelectorAgentRunLike[];
  backgroundTasks?: readonly BackgroundTaskCostRecord[];
  category?: string;
  expectedFlagCount?: number;
  /** Remaining task/epoch time budget (ms) for horizon-aware cost bias near deadline. */
  remainingTimeBudgetMs?: number;
  config?: Partial<AStarSelectorConfig>;
}

export interface RankedPossibilitiesResult {
  /** Ordered open Possibility IDs sorted by readiness tier then ascending `f(p)` (ready -> unmet preconditions -> saturated). */
  orderedIds: string[];
  /** Subset of `orderedIds` that are neither saturated nor marked `preconditionsMet === false`. */
  readyOrderedIds: string[];
  /** Detailed breakdown aligned with `orderedIds`. */
  ranked: PossibilityScoreBreakdown[];
  /** Task-level share of assessed ended attempts that yielded no positive Fact. */
  fruitlessRatio: number;
  /** Whether the fruitless-ratio gate narrowed `readyOrderedIds` this round. */
  fruitlessGateActive: boolean;
}

interface FailureHistoryEntry {
  failureCount: number;
  lastFailureSeq: number;
}

const STRONG_POSITIVE_FACT_PREFIXES = [
  "vuln/",
  "exploit/",
  "cred/",
  "auth/",
  "privesc/",
  "lateral/",
  "flag/",
  "intel/vollection/",
  "intel/nuclei-cve/",
];

const IPV4_HOST_RE = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/;

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isNegativeOrBlockedPath(path: string): boolean {
  const normalized = path.trim().toLowerCase();
  return (
    normalized.startsWith("negative/") ||
    normalized.startsWith("blocked/") ||
    normalized.startsWith("infra/") ||
    normalized === "negative"
  );
}

function isPositiveSourceFact(
  fact: Fact,
  retractedFactIds?: ReadonlySet<string>,
): boolean {
  if (retractedFactIds?.has(fact.id)) return false;
  if (fact.path === "__origin__" || fact.path === "__goal__") return false;
  return !isNegativeOrBlockedPath(fact.path);
}

export function resolvePossibilityAssetKey(
  possibility: Pick<PossibilityWithSources, "sources" | "description">,
  factsById: ReadonlyMap<string, Fact>,
): string {
  // Prefer the most recent active source Fact's explicit `assetId`.
  let fallbackHost: string | null = null;
  // Tolerate a caller that has not hydrated `sources` yet: dispatch paths pass
  // a partially-built Possibility, and throwing here would fail the whole
  // dispatch over a best-effort asset hint.
  const sortedSources = [...(possibility.sources ?? [])].sort((a, b) => {
    const seqA = factsById.get(a)?.seq ?? 0;
    const seqB = factsById.get(b)?.seq ?? 0;
    return seqB - seqA;
  });
  for (const sourceId of sortedSources) {
    const fact = factsById.get(sourceId);
    if (!fact) continue;
    if (fact.assetId) return fact.assetId;
    if (!fallbackHost) {
      const match = IPV4_HOST_RE.exec(fact.content);
      if (match?.[1]) fallbackHost = match[1];
    }
  }
  const descHost = IPV4_HOST_RE.exec(possibility.description)?.[1];
  return descHost ?? fallbackHost ?? "task";
}

function resolveRunUsage(run: SelectorAgentRunLike): { costUsd: number; totalTokens: number } {
  const summary = run.tokenUsage ?? summarizeMessagesTokenUsage(run.messages ?? [], run.model);
  return {
    costUsd: Number.isFinite(summary.total.cost) ? summary.total.cost : 0,
    totalTokens: Number.isFinite(summary.total.totalTokens) ? summary.total.totalTokens : 0,
  };
}

/**
 * Detect whether a run ended due to task scheduling, budget cutoffs, operator pause,
 * LLM provider outage, or target circuit-breaker rather than a technical failure
 * of the target mechanism itself.
 */
function isNonTechnicalStopError(error?: string | null): boolean {
  if (!error) return false;
  return /(?:任务已停止|程序停止|任务已暂停|软时间预算|硬时间预算|软费用|硬费用|Token 预算|task_time_budget|task_hard_time_budget|task_soft_cost_budget|task_cost_budget|task_stopped|task_paused|靶机熔断|target_unavailable|platform_finished|LLM API|LLM 配额|LLM 鉴权)/i.test(
    error,
  );
}

/**
 * Resolve a failure-tracking scope key for a Possibility path.
 * Preserves up to 3 normalized path segments (`<phase>/<component>/<mechanism>`) when
 * present so repeated failures on one specific mechanism saturate that mechanism without
 * blocking untried sibling mechanisms under the same component or protocol family;
 * falls back to 2 segments or `resolveSurfaceFamilyId` for shallower paths.
 */
export function resolveFailureScopeKey(path: string, category?: string): string {
  const normalized = path.trim().toLowerCase().replace(/^negative\//, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length >= 3) {
    return `${segments[0]}/${segments[1]}/${segments[2]}`;
  }
  if (segments.length === 2) {
    return `${segments[0]}/${segments[1]}`;
  }
  return resolveSurfaceFamilyId(path || "general", category);
}

const ROOT_OR_ENTRY_FACT_PREFIXES = ["challenge/", "recon/", "asset/"];

function isRootOrEntryFactPath(path: string): boolean {
  const normalized = path.trim().toLowerCase();
  return (
    normalized === "__origin__" ||
    normalized === "__goal__" ||
    ROOT_OR_ENTRY_FACT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

interface SourceFanoutHistoryEntry {
  count: number;
  maxSeq: number;
}

function buildEndedPossibilityHistory(input: {
  possibilities: readonly PossibilityWithSources[];
  factsById: ReadonlyMap<string, Fact>;
  retractedFactIds?: ReadonlySet<string>;
  runsByPossibilityId: ReadonlyMap<string, SelectorAgentRunLike[]>;
  category?: string;
}): {
  failureHistory: Map<string, FailureHistoryEntry>;
  fruitlessShallowBySource: Map<string, SourceFanoutHistoryEntry>;
  assessedEnded: number;
  fruitlessEnded: number;
} {
  const failureHistory = new Map<string, FailureHistoryEntry>();
  const fruitlessShallowBySource = new Map<string, SourceFanoutHistoryEntry>();
  let assessedEnded = 0;
  let fruitlessEnded = 0;

  for (const p of input.possibilities) {
    if (p.supersededAt !== null) continue;
    const runs = input.runsByPossibilityId.get(p.id) ?? [];
    const hasEndedRun = p.concludedAt !== null || runs.some((r) => r.status !== "running");
    if (!hasEndedRun) continue;

    // Collect produced non-retracted Facts from graph targets and run records.
    const producedIds = new Set<string>(p.targets ?? []);
    if (p.toFactId) producedIds.add(p.toFactId);
    for (const run of runs) {
      for (const fid of run.factIds) producedIds.add(fid);
    }

    const activeProducedFacts: Fact[] = [];
    for (const fid of producedIds) {
      if (input.retractedFactIds?.has(fid)) continue;
      const fact = input.factsById.get(fid);
      if (fact) activeProducedFacts.push(fact);
    }

    // Infra/edge blocks don't prove the target surface itself failed, unless no
    // positive progress occurred; skip pure `blocked/edge` / `infra/` stops so
    // transient gateway glitches don't permanently saturate target families.
    //
    // The same reasoning covers limiter-swallowed batches: an attempt whose
    // Facts state that every response was `429` established no technical
    // boundary, so counting it would saturate a family that was never tested.
    const pureInfraOrEdge =
      activeProducedFacts.length > 0 &&
      activeProducedFacts.every(
        (fact) =>
          fact.path.startsWith("blocked/") ||
          fact.path.startsWith("infra/"),
      );
    if (pureInfraOrEdge) continue;
    if (isUnassessedAttempt(activeProducedFacts)) continue;

    // Skip runs aborted by task-wide budget cutoffs, operator pause, LLM outage, or
    // target circuit-breaker when no technical negative boundary was proven.
    if (
      activeProducedFacts.length === 0 &&
      runs.length > 0 &&
      runs.every((r) => isNonTechnicalStopError(r.error))
    ) {
      continue;
    }

    const maxProducedSeq = activeProducedFacts.reduce((max, f) => Math.max(max, f.seq), p.seq);

    // Track shallow/exploratory attempts from non-root anchor Facts that ended without
    // sealing a Goal or yielding a breakthrough / strong-positive Fact so repeatedly
    // renaming probes off the same gate cannot bypass saturation indefinitely.
    const pSearchMode = resolvePossibilitySearchMode(
      { path: p.path, description: p.description, costProfile: p.costProfile },
      input.category,
    );
    const producedStrongAdvance =
      p.toGoalId !== null ||
      activeProducedFacts.some((fact) => {
        if (isBreakthroughFact(fact)) return true;
        const lower = fact.path.trim().toLowerCase();
        return STRONG_POSITIVE_FACT_PREFIXES.some((prefix) => lower.startsWith(prefix));
      });
    if (!producedStrongAdvance && (pSearchMode === "bfs" || p.costProfile?.goalProximity !== "direct_goal")) {
      for (const sid of p.sources) {
        if (input.retractedFactIds?.has(sid)) continue;
        const sf = input.factsById.get(sid);
        if (!sf || isNegativeOrBlockedPath(sf.path) || isRootOrEntryFactPath(sf.path)) continue;
        const prev = fruitlessShallowBySource.get(sid) ?? { count: 0, maxSeq: 0 };
        fruitlessShallowBySource.set(sid, {
          count: prev.count + 1,
          maxSeq: Math.max(prev.maxSeq, maxProducedSeq),
        });
      }
    }

    // A concluding attempt is fruitless if it sealed no Goal and either wrote
    // zero active non-retracted Facts or only wrote negative/blocked/infra boundaries.
    assessedEnded++;
    const producedPositive =
      p.toGoalId !== null ||
      activeProducedFacts.some((fact) => !isNegativeOrBlockedPath(fact.path));
    if (producedPositive) continue;
    fruitlessEnded++;

    const assetKey = resolvePossibilityAssetKey(p, input.factsById);
    const scopeKey = resolveFailureScopeKey(p.path || "general", input.category);
    const key = `${assetKey}\0${scopeKey}`;
    const current = failureHistory.get(key) ?? { failureCount: 0, lastFailureSeq: 0 };
    failureHistory.set(key, {
      failureCount: current.failureCount + 1,
      lastFailureSeq: Math.max(current.lastFailureSeq, maxProducedSeq),
    });
  }

  return { failureHistory, fruitlessShallowBySource, assessedEnded, fruitlessEnded };
}

interface AncestorCostSummary {
  depth: number;
  costUsd: number;
  totalTokens: number;
  backgroundDurationMs: number;
  inheritsBreakthrough: boolean;
  minBreakthroughHops: number;
  maxBreakthroughSeq: number;
  postBreakthroughDepth: number;
  postBreakthroughCostUsd: number;
  postBreakthroughTokens: number;
}

function traceAncestorCost(input: {
  possibility: PossibilityWithSources;
  factProducer: ReadonlyMap<string, PossibilityWithSources>;
  factsById: ReadonlyMap<string, Fact>;
  retractedFactIds?: ReadonlySet<string>;
  runsByPossibilityId: ReadonlyMap<string, SelectorAgentRunLike[]>;
  backgroundTasks?: readonly BackgroundTaskCostRecord[];
}): AncestorCostSummary {
  const visitedPossibilities = new Set<string>([input.possibility.id]);
  const ancestorPossibilityIds = new Set<string>();
  const ancestorAgentKeys = new Set<string>();
  const queue: Array<{ sources: readonly string[]; depth: number }> = [
    { sources: input.possibility.sources, depth: 0 },
  ];
  let maxDepth = 0;
  let totalCostUsd = 0;
  let totalTokens = 0;
  let inheritsBreakthrough = false;
  let minBreakthroughHops = Infinity;
  let maxBreakthroughSeq = 0;

  while (queue.length > 0) {
    const item = queue.shift()!;
    const hop = item.depth + 1;
    for (const factId of item.sources) {
      const fact = input.factsById.get(factId);
      if (fact && !input.retractedFactIds?.has(factId) && isBreakthroughFact(fact)) {
        inheritsBreakthrough = true;
        if (hop < minBreakthroughHops) minBreakthroughHops = hop;
        if (fact.seq > maxBreakthroughSeq) maxBreakthroughSeq = fact.seq;
      }
      const producer = input.factProducer.get(factId);
      if (!producer || visitedPossibilities.has(producer.id)) continue;
      visitedPossibilities.add(producer.id);
      ancestorPossibilityIds.add(producer.id);
      const nextDepth = item.depth + 1;
      if (nextDepth > maxDepth) maxDepth = nextDepth;

      for (const run of input.runsByPossibilityId.get(producer.id) ?? []) {
        ancestorAgentKeys.add(run.id);
        const usage = resolveRunUsage(run);
        totalCostUsd += usage.costUsd;
        totalTokens += usage.totalTokens;
      }

      if (producer.sources.length > 0) {
        queue.push({ sources: producer.sources, depth: nextDepth });
      }
    }
  }

  const matchedBg = (input.backgroundTasks ?? []).filter(
    (bg) =>
      (bg.possibilityId && ancestorPossibilityIds.has(bg.possibilityId)) ||
      (bg.createdByAgentKey && ancestorAgentKeys.has(bg.createdByAgentKey)),
  );
  const bgCost = computeBackgroundTaskCost(matchedBg);
  totalCostUsd += bgCost.costUsd;
  totalTokens += bgCost.equivalentTokens;

  // When inheriting from a breakthrough Fact, anchor ancestor sunk cost at the
  // breakthrough node so pre-breakthrough exploration costs never penalize
  // post-breakthrough follow-up chains.
  let postBreakthroughDepth = maxDepth;
  let postBreakthroughCostUsd = totalCostUsd;
  let postBreakthroughTokens = totalTokens;
  if (inheritsBreakthrough) {
    if (minBreakthroughHops <= 1) {
      postBreakthroughDepth = 0;
      postBreakthroughCostUsd = 0;
      postBreakthroughTokens = 0;
    } else {
      const memoInherit = new Map<string, boolean>();
      const factOrAncestorsBreakthrough = (factId: string, seen: Set<string>): boolean => {
        const cached = memoInherit.get(factId);
        if (cached !== undefined) return cached;
        if (seen.has(factId)) return false;
        const fact = input.factsById.get(factId);
        if (fact && !input.retractedFactIds?.has(factId) && isBreakthroughFact(fact)) {
          memoInherit.set(factId, true);
          return true;
        }
        const producer = input.factProducer.get(factId);
        if (!producer) {
          memoInherit.set(factId, false);
          return false;
        }
        seen.add(factId);
        const res = producer.sources.some((sid) => factOrAncestorsBreakthrough(sid, seen));
        memoInherit.set(factId, res);
        return res;
      };

      const postVisited = new Set<string>([input.possibility.id]);
      const postPosIds = new Set<string>();
      const postAgentKeys = new Set<string>();
      const postQueue: Array<{ sources: readonly string[]; depth: number }> = [
        { sources: input.possibility.sources, depth: 0 },
      ];
      postBreakthroughDepth = 0;
      postBreakthroughCostUsd = 0;
      postBreakthroughTokens = 0;
      while (postQueue.length > 0) {
        const item = postQueue.shift()!;
        for (const factId of item.sources) {
          const fact = input.factsById.get(factId);
          if (fact && !input.retractedFactIds?.has(factId) && isBreakthroughFact(fact)) {
            continue;
          }
          if (!factOrAncestorsBreakthrough(factId, new Set())) {
            continue;
          }
          const producer = input.factProducer.get(factId);
          if (!producer || postVisited.has(producer.id)) continue;
          postVisited.add(producer.id);
          postPosIds.add(producer.id);
          const nextDepth = item.depth + 1;
          if (nextDepth > postBreakthroughDepth) postBreakthroughDepth = nextDepth;
          for (const run of input.runsByPossibilityId.get(producer.id) ?? []) {
            postAgentKeys.add(run.id);
            const usage = resolveRunUsage(run);
            postBreakthroughCostUsd += usage.costUsd;
            postBreakthroughTokens += usage.totalTokens;
          }
          if (producer.sources.length > 0) {
            postQueue.push({ sources: producer.sources, depth: nextDepth });
          }
        }
      }
      const postBg = computeBackgroundTaskCost(
        (input.backgroundTasks ?? []).filter(
          (bg) =>
            (bg.possibilityId && postPosIds.has(bg.possibilityId)) ||
            (bg.createdByAgentKey && postAgentKeys.has(bg.createdByAgentKey)),
        ),
      );
      postBreakthroughCostUsd += postBg.costUsd;
      postBreakthroughTokens += postBg.equivalentTokens;
    }
  }

  return {
    depth: maxDepth,
    costUsd: totalCostUsd,
    totalTokens,
    backgroundDurationMs: bgCost.durationMs,
    inheritsBreakthrough,
    minBreakthroughHops: Number.isFinite(minBreakthroughHops) ? minBreakthroughHops : 0,
    maxBreakthroughSeq,
    postBreakthroughDepth,
    postBreakthroughCostUsd,
    postBreakthroughTokens,
  };
}

/**
 * Compute full Weighted A* score & breakdown for one candidate `PossibilityWithSources`.
 */
export function scorePossibilityForAStar(input: {
  possibility: PossibilityWithSources;
  allPossibilities: readonly PossibilityWithSources[];
  facts: readonly Fact[];
  goals?: readonly Goal[];
  retractedFactIds?: ReadonlySet<string>;
  agentRuns?: readonly SelectorAgentRunLike[];
  backgroundTasks?: readonly BackgroundTaskCostRecord[];
  category?: string;
  expectedFlagCount?: number;
  /** Remaining task/epoch time budget (ms) for horizon-aware cost bias near deadline. */
  remainingTimeBudgetMs?: number;
  config?: Partial<AStarSelectorConfig>;
}): PossibilityScoreBreakdown {
  const ranked = rankOpenPossibilitiesByCost({
    possibilities: input.allPossibilities.some((p) => p.id === input.possibility.id)
      ? input.allPossibilities
      : [...input.allPossibilities, input.possibility],
    facts: input.facts,
    goals: input.goals,
    retractedFactIds: input.retractedFactIds,
    agentRuns: input.agentRuns,
    ...(input.backgroundTasks ? { backgroundTasks: input.backgroundTasks } : {}),
    category: input.category,
    expectedFlagCount: input.expectedFlagCount,
    config: input.config,
  });
  const hit = ranked.ranked.find((r) => r.possibilityId === input.possibility.id);
  if (!hit) {
    throw new Error(`Possibility ${input.possibility.id} is not open and cannot be scored`);
  }
  return hit;
}

/**
 * Rank all currently open (unclaimed, unconcluded, unsuperseded) Possibilities
 * in ascending Weighted A* `f(p) = g(p) + omega * h(p)` order.
 */
export function rankOpenPossibilitiesByCost(
  input: RankOpenPossibilitiesInput,
): RankedPossibilitiesResult {
  const cfg: AStarSelectorConfig = { ...DEFAULT_ASTAR_CONFIG, ...input.config };
  const activeFacts = input.facts.filter((f) => !input.retractedFactIds?.has(f.id));
  const factsById = new Map<string, Fact>(input.facts.map((f) => [f.id, f]));

  const runsByPossibilityId = new Map<string, SelectorAgentRunLike[]>();
  for (const run of input.agentRuns ?? []) {
    if (!run.possibilityId) continue;
    const list = runsByPossibilityId.get(run.possibilityId) ?? [];
    list.push(run);
    runsByPossibilityId.set(run.possibilityId, list);
  }

  // Index Fact ID -> concluding Possibility ID to walk causality backward.
  const factProducer = new Map<string, PossibilityWithSources>();
  for (const p of input.possibilities) {
    if (p.toFactId && !factProducer.has(p.toFactId)) {
      factProducer.set(p.toFactId, p);
    }
    for (const targetId of p.targets ?? []) {
      if (!factProducer.has(targetId)) {
        factProducer.set(targetId, p);
      }
    }
  }

  const coverage = computeCoverage({
    facts: activeFacts,
    possibilities: input.possibilities,
    goals: input.goals,
    category: input.category,
    expectedFlagCount: input.expectedFlagCount,
  });
  const untriedFamilies = new Set<string>(coverage.untried.map((f) => f.id));

  let latestHintSeq = 0;
  let latestHintCreatedAtMs = 0;
  const activeNegativeTargets: Array<{ innerPath: string; seq: number }> = [];
  for (const fact of activeFacts) {
    const lowPath = fact.path.trim().toLowerCase();
    if (lowPath.startsWith("hint/") && fact.seq > latestHintSeq) {
      latestHintSeq = fact.seq;
      const parsedTs = Date.parse(fact.createdAt);
      if (Number.isFinite(parsedTs)) latestHintCreatedAtMs = parsedTs;
    } else if (lowPath.startsWith("negative/")) {
      const innerPath = lowPath.slice("negative/".length).replace(/^\/+|\/+$/g, "");
      if (innerPath.split("/").filter(Boolean).length >= 2) {
        activeNegativeTargets.push({ innerPath, seq: fact.seq });
      }
    }
  }

  const taskMaxBreakthroughSeq = activeFacts.reduce(
    (max, f) => (isBreakthroughFact(f) ? Math.max(max, f.seq) : max),
    0,
  );
  const dispatchedOrEndedSeqs: number[] = [];
  for (const p of input.possibilities) {
    if (p.supersededAt !== null) continue;
    if (p.owner !== null || p.concludedAt !== null) {
      dispatchedOrEndedSeqs.push(p.seq);
    }
  }

  const { failureHistory, fruitlessShallowBySource, assessedEnded, fruitlessEnded } =
    buildEndedPossibilityHistory({
      possibilities: input.possibilities,
      factsById,
      retractedFactIds: input.retractedFactIds,
      runsByPossibilityId,
      category: input.category,
    });

  const fruitlessRatio = assessedEnded > 0 ? fruitlessEnded / assessedEnded : 0;
  const fruitlessGateActive =
    assessedEnded >= cfg.fruitlessRatioMinSamples && fruitlessRatio >= cfg.fruitlessRatioThreshold;

  const openCandidates = input.possibilities.filter((p) => isOpenPossibility(p));
  const scored: Array<{ breakdown: PossibilityScoreBreakdown; seq: number }> = [];

  for (const candidate of openCandidates) {
    const assetKey = resolvePossibilityAssetKey(candidate, factsById);
    const familyId = resolveSurfaceFamilyId(candidate.path || "general", input.category);
    const scopeKey = resolveFailureScopeKey(candidate.path || "general", input.category);
    const historyKey = `${assetKey}\0${scopeKey}`;
    const hist = failureHistory.get(historyKey) ?? { failureCount: 0, lastFailureSeq: 0 };

    const checklist = computeChecklistCostBreakdown(candidate.costProfile, {
      path: candidate.path,
      description: candidate.description,
    });

    const ancestor = traceAncestorCost({
      possibility: candidate,
      factProducer,
      factsById,
      retractedFactIds: input.retractedFactIds,
      runsByPossibilityId,
      ...(input.backgroundTasks ? { backgroundTasks: input.backgroundTasks } : {}),
    });
    const effectiveDepth = ancestor.inheritsBreakthrough
      ? ancestor.postBreakthroughDepth
      : ancestor.depth;
    const effectiveCostUsd = ancestor.inheritsBreakthrough
      ? ancestor.postBreakthroughCostUsd
      : ancestor.costUsd;
    const effectiveTotalTokens = ancestor.inheritsBreakthrough
      ? ancestor.postBreakthroughTokens
      : ancestor.totalTokens;
    const rawUsdOrTokenCost =
      effectiveCostUsd > 0
        ? effectiveCostUsd * cfg.ancestorUsdWeight
        : (effectiveTotalTokens / 100_000) * cfg.ancestorTokens100kWeight;
    const gAncestors =
      effectiveDepth * cfg.ancestorDepthWeight +
      Math.min(cfg.maxAncestorCostPenalty, rawUsdOrTokenCost);

    const candPathNorm = candidate.path.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
    let subPathNegativePenalty = 0;
    for (const neg of activeNegativeTargets) {
      if (
        candPathNorm === neg.innerPath ||
        candPathNorm.startsWith(`${neg.innerPath}/`)
      ) {
        const hasNewerSource = candidate.sources.some((sid) => {
          const sf = factsById.get(sid);
          return sf !== undefined && sf.seq > neg.seq && isPositiveSourceFact(sf, input.retractedFactIds);
        });
        if (!hasNewerSource && ancestor.maxBreakthroughSeq <= neg.seq) {
          subPathNegativePenalty += 6;
        }
      }
    }

    const k = hist.failureCount;
    const gRetry = cfg.retryGamma * k * k;

    // Unfreeze rule (Turn 4/5): a saturated `(asset, family)` stays frozen unless
    // the candidate cites a fresh positive active Fact created after `lastFailureSeq`.
    const hasPostFailurePositiveClue =
      k >= cfg.saturationThreshold &&
      candidate.sources.some((sourceId) => {
        const fact = factsById.get(sourceId);
        return (
          fact !== undefined &&
          fact.seq > hist.lastFailureSeq &&
          isPositiveSourceFact(fact, input.retractedFactIds)
        );
      });

    const saturated = k >= cfg.saturationThreshold && !hasPostFailurePositiveClue;
    const unfrozenByNewFact = k >= cfg.saturationThreshold && hasPostFailurePositiveClue;
    const gSaturation = saturated ? cfg.saturationPenalty : 0;
    const preconditionsUnmet = !checklist.normalizedProfile.preconditionsMet;

    // Graph-based heuristic reductions on top of checklist signal/goal proximity.
    let hGraph = 0;
    const sourceFacts = candidate.sources
      .map((id) => factsById.get(id))
      .filter((f): f is Fact => f !== undefined && isPositiveSourceFact(f, input.retractedFactIds));
    const hasStrongPositiveFact = sourceFacts.some((fact) => {
      const p = fact.path.trim().toLowerCase();
      return STRONG_POSITIVE_FACT_PREFIXES.some((prefix) => p.startsWith(prefix));
    });
    if (hasStrongPositiveFact) {
      hGraph -= 1.8;
    } else if (sourceFacts.length > 0) {
      hGraph -= 0.6;
    }
    if (ancestor.inheritsBreakthrough) {
      const hops = ancestor.minBreakthroughHops;
      hGraph -= hops <= 1 ? 3.2 : hops === 2 ? 2.4 : 1.6;
    }

    if (untriedFamilies.has(familyId)) {
      hGraph -= 1.2;
    }

    const candPath = candidate.path.trim().toLowerCase();
    const searchMode = resolvePossibilitySearchMode(
      {
        path: candidate.path,
        description: candidate.description,
        costProfile: checklist.normalizedProfile,
      },
      input.category,
    );
    if (
      candPath.startsWith("exploit/") ||
      candPath.startsWith("privesc/") ||
      candPath.startsWith("goal/") ||
      candPath.startsWith("harvest/") ||
      candPath.startsWith("vuln/")
    ) {
      hGraph -= 0.8;
    } else if (searchMode === "bfs" && candPath.startsWith("surface/") && k === 0) {
      hGraph -= 0.6;
    }

    let preHintStalePenalty = 0;
    if (latestHintSeq > 0) {
      const candCreatedAtMs = Date.parse(candidate.createdAt);
      const createdBeforeHint =
        Number.isFinite(candCreatedAtMs) &&
        latestHintCreatedAtMs > 0 &&
        candCreatedAtMs < latestHintCreatedAtMs;
      const citesPostHintFact = candidate.sources.some((sid) => {
        const sf = factsById.get(sid);
        return sf !== undefined && sf.seq >= latestHintSeq;
      });
      if (createdBeforeHint && !citesPostHintFact && candidate.creator !== "main-agent") {
        preHintStalePenalty = 6;
      }
    }

    const isSubagentSpeculativeBrute =
      checklist.normalizedProfile.needBruteforce &&
      candidate.creator !== "main-agent" &&
      candidate.creator !== "operator" &&
      !hasStrongPositiveFact &&
      !ancestor.inheritsBreakthrough &&
      ancestor.depth < 2;
    const subagentBrutePenalty = isSubagentSpeculativeBrute ? 4.5 : 0;

    // Defer high-risk state mutations that modify or restart the shared primary
    // service context behind safer read-only or isolated-context candidates.
    const isSharedServiceDisruption =
      checklist.normalizedProfile.requiresStateMutation &&
      /(?:\b(?:stop|restart|shutdown|kill|overwrite|replace|swap)\b.*\b(?:root|main|primary|shared|context|docbase|service)\b|根\s*(?:context|上下文).*(?:重启|stop|改写|替换)|最后关头|高风险.*(?:重启|修改))/i.test(
        `${candidate.path}\n${candidate.description}`,
      );
    const sharedDisruptionPenalty = isSharedServiceDisruption ? 6.0 : 0;

    let horizonAdjustment = 0;
    if (
      input.remainingTimeBudgetMs !== undefined &&
      Number.isFinite(input.remainingTimeBudgetMs) &&
      input.remainingTimeBudgetMs > 0 &&
      input.remainingTimeBudgetMs <= 10 * 60_000
    ) {
      if (checklist.normalizedProfile.scope === "broad_scan") horizonAdjustment += 6;
      if (checklist.normalizedProfile.needBruteforce) horizonAdjustment += 8;
      if (checklist.normalizedProfile.goalProximity === "discovery") horizonAdjustment += 4;
      if (checklist.normalizedProfile.estimatedTurns === "many") horizonAdjustment += 4;
      if (
        searchMode === "dfs" &&
        (checklist.normalizedProfile.goalProximity === "direct_goal" ||
          checklist.normalizedProfile.directSignalStrength === "strong")
      ) {
        horizonAdjustment -= 2.5;
      }
    }

    let sourceFanoutPenalty = 0;
    const isShallowCandidate =
      searchMode === "bfs" ||
      (checklist.normalizedProfile.goalProximity !== "direct_goal" &&
        checklist.normalizedProfile.directSignalStrength !== "strong");
    if (isShallowCandidate) {
      let maxFruitlessSiblings = 0;
      for (const sid of candidate.sources) {
        const entry = fruitlessShallowBySource.get(sid);
        if (!entry || entry.count < 2) continue;
        const hasNewerPositiveSource = candidate.sources.some((otherSid) => {
          const sf = factsById.get(otherSid);
          return sf !== undefined && sf.seq > entry.maxSeq && isPositiveSourceFact(sf, input.retractedFactIds);
        });
        if (!hasNewerPositiveSource && ancestor.maxBreakthroughSeq <= entry.maxSeq) {
          if (entry.count > maxFruitlessSiblings) {
            maxFruitlessSiblings = entry.count;
          }
        }
      }
      if (maxFruitlessSiblings >= 2) {
        sourceFanoutPenalty = Math.min(16.0, 4.5 * (maxFruitlessSiblings - 1));
      }
    }

    let waitAgeCredit = 0;
    const isWeakBrute =
      checklist.normalizedProfile.needBruteforce &&
      checklist.normalizedProfile.directSignalStrength === "weak";
    const stalePreBreakthrough =
      taskMaxBreakthroughSeq > 0 &&
      candidate.seq < taskMaxBreakthroughSeq &&
      !ancestor.inheritsBreakthrough;
    if (!saturated && !preconditionsUnmet && !isWeakBrute && !stalePreBreakthrough) {
      let laterDispatchedCount = 0;
      for (const seq of dispatchedOrEndedSeqs) {
        if (seq > candidate.seq) laterDispatchedCount += 1;
      }
      if (laterDispatchedCount >= 2) {
        const isHighIntentLine =
          checklist.normalizedProfile.goalProximity === "direct_goal" ||
          checklist.normalizedProfile.directSignalStrength === "strong" ||
          searchMode === "dfs";
        waitAgeCredit = isHighIntentLine
          ? Math.min(9.0, laterDispatchedCount * 1.5)
          : Math.min(3.0, laterDispatchedCount * 0.75);
      }
    }

    const g = Math.max(
      0,
      checklist.checklistG +
        gAncestors +
        gRetry +
        gSaturation +
        subPathNegativePenalty +
        sourceFanoutPenalty +
        preHintStalePenalty +
        subagentBrutePenalty +
        sharedDisruptionPenalty +
        Math.max(0, horizonAdjustment) -
        waitAgeCredit,
    );
    const h = Math.max(0, cfg.baseHeuristic + checklist.checklistHAdjustment + hGraph + Math.min(0, horizonAdjustment));
    const totalScore = g + cfg.omega * h;

    scored.push({
      seq: candidate.seq,
      breakdown: {
        possibilityId: candidate.id,
        path: candidate.path,
        description: candidate.description,
        assetKey,
        familyId,
        searchMode,
        inheritsBreakthrough: ancestor.inheritsBreakthrough,
        totalScore: roundScore(totalScore),
        g: roundScore(g),
        h: roundScore(h),
        omega: cfg.omega,
        gChecklist: roundScore(checklist.checklistG),
        gAncestors: roundScore(gAncestors),
        gRetry: roundScore(gRetry),
        gSaturation: roundScore(gSaturation),
        hChecklist: roundScore(checklist.checklistHAdjustment),
        hGraph: roundScore(hGraph),
        failureCount: k,
        preconditionsUnmet,
        saturated,
        unfrozenByNewFact,
        hasStrongPositiveSource: hasStrongPositiveFact,
        ancestorDepth: ancestor.depth,
        ancestorCostUsd: roundScore(ancestor.costUsd),
        ancestorTokens: ancestor.totalTokens,
        ancestorBackgroundDurationMs: ancestor.backgroundDurationMs,
        checklist,
        normalizedProfile: checklist.normalizedProfile,
      },
    });
  }

  scored.sort((a, b) => {
    if (a.breakdown.saturated !== b.breakdown.saturated) {
      return a.breakdown.saturated ? 1 : -1;
    }
    if (a.breakdown.preconditionsUnmet !== b.breakdown.preconditionsUnmet) {
      return a.breakdown.preconditionsUnmet ? 1 : -1;
    }
    if (Math.abs(a.breakdown.totalScore - b.breakdown.totalScore) > 1e-9) {
      return a.breakdown.totalScore - b.breakdown.totalScore;
    }
    return a.seq - b.seq;
  });

  // Fruitless-ratio gate: once most assessed attempts on this task have ended
  // without any positive Fact, further breadth lines are almost certainly
  // renaming the same disproven surface. Keep only lines that can still change
  // the outcome.
  //
  // `searchMode` is deliberately NOT a criterion. `resolvePossibilitySearchMode`
  // falls through to `"dfs"` for anything it cannot classify, and `BFS_PATH_RE`
  // only matches single-segment `surface/<x>`. So `surface/auth/login-injection`
  // — the exact shape renaming produces — infers as `dfs` and would sail
  // through. `goalProximity` is derived from the path's first segment and does
  // not have that hole.
  //
  // `pivot` lines are admitted only when the graph already holds a strong
  // positive Fact behind them. Blocking them outright would cut the `vuln/` →
  // `exploit/` conversion off at the knees, because an exploit line consumes
  // what a pivot line produces.
  //
  // The admission test reads the graph rather than `directSignalStrength`: that
  // rating is the planner's own opinion about a direction it has not tried, and
  // the whole point of this gate is that such opinions have stopped predicting
  // outcomes. "A `vuln/` Fact exists upstream" is checkable.
  //
  // Never starve the scheduler: if the gate would leave nothing dispatchable,
  // fall back to the ungated ready set so a task can always keep moving.
  const passesFruitlessGate = (entry: { breakdown: PossibilityScoreBreakdown }): boolean => {
    if (!fruitlessGateActive) return true;
    const b = entry.breakdown;
    return (
      b.normalizedProfile.goalProximity === "direct_goal" ||
      b.hasStrongPositiveSource ||
      b.inheritsBreakthrough ||
      b.unfrozenByNewFact
    );
  };

  const readyEntries = scored.filter(
    (entry) => !entry.breakdown.saturated && !entry.breakdown.preconditionsUnmet,
  );
  const gatedEntries = readyEntries.filter(passesFruitlessGate);
  const effectiveReady = gatedEntries.length > 0 ? gatedEntries : readyEntries;

  return {
    orderedIds: scored.map((entry) => entry.breakdown.possibilityId),
    readyOrderedIds: effectiveReady.map((entry) => entry.breakdown.possibilityId),
    ranked: scored.map((entry) => entry.breakdown),
    fruitlessRatio: roundScore(fruitlessRatio),
    fruitlessGateActive: fruitlessGateActive && gatedEntries.length > 0,
  };
}
