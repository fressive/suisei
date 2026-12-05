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
  config?: Partial<AStarSelectorConfig>;
}

export interface RankedPossibilitiesResult {
  /** Ordered open Possibility IDs sorted by readiness tier then ascending `f(p)` (ready -> unmet preconditions -> saturated). */
  orderedIds: string[];
  /** Subset of `orderedIds` that are neither saturated nor marked `preconditionsMet === false`. */
  readyOrderedIds: string[];
  /** Detailed breakdown aligned with `orderedIds`. */
  ranked: PossibilityScoreBreakdown[];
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

function resolvePossibilityAssetKey(
  possibility: Pick<PossibilityWithSources, "sources" | "description">,
  factsById: ReadonlyMap<string, Fact>,
): string {
  // Prefer the most recent active source Fact's explicit `assetId`.
  let fallbackHost: string | null = null;
  const sortedSources = [...possibility.sources].sort((a, b) => {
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

function buildFailureHistory(input: {
  possibilities: readonly PossibilityWithSources[];
  factsById: ReadonlyMap<string, Fact>;
  retractedFactIds?: ReadonlySet<string>;
  runsByPossibilityId: ReadonlyMap<string, SelectorAgentRunLike[]>;
  category?: string;
}): Map<string, FailureHistoryEntry> {
  const history = new Map<string, FailureHistoryEntry>();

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

    // A concluding attempt is fruitless if it sealed no Goal and either wrote
    // zero active non-retracted Facts or only wrote negative/blocked/infra boundaries.
    const producedPositive =
      p.toGoalId !== null ||
      activeProducedFacts.some((fact) => !isNegativeOrBlockedPath(fact.path));
    if (producedPositive) continue;

    // Infra/edge blocks don't prove the target surface itself failed, unless no
    // positive progress occurred; skip pure `blocked/edge` / `infra/` stops so
    // transient gateway glitches don't permanently saturate target families.
    const pureInfraOrEdge =
      activeProducedFacts.length > 0 &&
      activeProducedFacts.every(
        (fact) =>
          fact.path.startsWith("blocked/") ||
          fact.path.startsWith("infra/"),
      );
    if (pureInfraOrEdge) continue;

    const assetKey = resolvePossibilityAssetKey(p, input.factsById);
    const familyId = resolveSurfaceFamilyId(p.path || "general", input.category);
    const key = `${assetKey}\0${familyId}`;
    const maxProducedSeq = activeProducedFacts.reduce((max, f) => Math.max(max, f.seq), p.seq);
    const current = history.get(key) ?? { failureCount: 0, lastFailureSeq: 0 };
    history.set(key, {
      failureCount: current.failureCount + 1,
      lastFailureSeq: Math.max(current.lastFailureSeq, maxProducedSeq),
    });
  }

  return history;
}

function traceAncestorCost(input: {
  possibility: PossibilityWithSources;
  factProducer: ReadonlyMap<string, PossibilityWithSources>;
  runsByPossibilityId: ReadonlyMap<string, SelectorAgentRunLike[]>;
  backgroundTasks?: readonly BackgroundTaskCostRecord[];
}): { depth: number; costUsd: number; totalTokens: number; backgroundDurationMs: number } {
  const visitedPossibilities = new Set<string>([input.possibility.id]);
  const ancestorPossibilityIds = new Set<string>();
  const ancestorAgentKeys = new Set<string>();
  const queue: Array<{ sources: readonly string[]; depth: number }> = [
    { sources: input.possibility.sources, depth: 0 },
  ];
  let maxDepth = 0;
  let totalCostUsd = 0;
  let totalTokens = 0;

  while (queue.length > 0) {
    const item = queue.shift()!;
    for (const factId of item.sources) {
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

  return {
    depth: maxDepth,
    costUsd: totalCostUsd,
    totalTokens,
    backgroundDurationMs: bgCost.durationMs,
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

  const failureHistory = buildFailureHistory({
    possibilities: input.possibilities,
    factsById,
    retractedFactIds: input.retractedFactIds,
    runsByPossibilityId,
    category: input.category,
  });

  const openCandidates = input.possibilities.filter((p) => isOpenPossibility(p));
  const scored: Array<{ breakdown: PossibilityScoreBreakdown; seq: number }> = [];

  for (const candidate of openCandidates) {
    const assetKey = resolvePossibilityAssetKey(candidate, factsById);
    const familyId = resolveSurfaceFamilyId(candidate.path || "general", input.category);
    const historyKey = `${assetKey}\0${familyId}`;
    const hist = failureHistory.get(historyKey) ?? { failureCount: 0, lastFailureSeq: 0 };

    const checklist = computeChecklistCostBreakdown(candidate.costProfile, {
      path: candidate.path,
      description: candidate.description,
    });

    const ancestor = traceAncestorCost({
      possibility: candidate,
      factProducer,
      runsByPossibilityId,
      ...(input.backgroundTasks ? { backgroundTasks: input.backgroundTasks } : {}),
    });
    const rawUsdOrTokenCost =
      ancestor.costUsd > 0
        ? ancestor.costUsd * cfg.ancestorUsdWeight
        : (ancestor.totalTokens / 100_000) * cfg.ancestorTokens100kWeight;
    const gAncestors =
      ancestor.depth * cfg.ancestorDepthWeight +
      Math.min(cfg.maxAncestorCostPenalty, rawUsdOrTokenCost);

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

    const g = checklist.checklistG + gAncestors + gRetry + gSaturation;
    const h = Math.max(0, cfg.baseHeuristic + checklist.checklistHAdjustment + hGraph);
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

  return {
    orderedIds: scored.map((entry) => entry.breakdown.possibilityId),
    readyOrderedIds: scored
      .filter((entry) => !entry.breakdown.saturated && !entry.breakdown.preconditionsUnmet)
      .map((entry) => entry.breakdown.possibilityId),
    ranked: scored.map((entry) => entry.breakdown),
  };
}
