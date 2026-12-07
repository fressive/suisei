import { isBreakthroughFact } from "../agent/fact-tool.ts";
import { isOpenPossibility } from "../graph/open-possibilities.ts";
import { isAcceptedValidationFact } from "../metrics/causal-difficulty.ts";
import type { AgentRunRecord, Fact, Goal, PossibilityWithSources } from "../types.ts";
import {
  resolveFailureScopeKey,
  resolvePossibilityAssetKey,
} from "./possibility-selector.ts";

export interface BreakthroughLineage {
  activeBreakthroughIds: Set<string>;
  activeBreakthroughFacts: Fact[];
  ancestorFactIds: Set<string>;
  descendantFactIds: Set<string>;
  helperFactIds: Set<string>;
  keptFactIds: Set<string>;
  inheritingPossibilityIds: Set<string>;
  factInheritsBreakthrough: (factId: string) => boolean;
}

export interface ComputeBreakthroughLineageInput {
  possibilities: readonly PossibilityWithSources[];
  facts: readonly Fact[];
  exhaustedBreakthroughIds?: ReadonlySet<string>;
  retractedFactIds?: ReadonlySet<string>;
}

/**
 * Build the active (non-exhausted) breakthrough Fact lineage across the task graph:
 * active breakthrough nodes, their upstream ancestors, downstream derived Facts,
 * direct auxiliary helper `sources`, and inheriting Possibilities.
 */
export function computeBreakthroughLineage(
  input: ComputeBreakthroughLineageInput,
): BreakthroughLineage {
  const retracted = input.retractedFactIds;
  const exhausted = input.exhaustedBreakthroughIds;
  const factsById = new Map<string, Fact>(input.facts.map((f) => [f.id, f]));

  const activeBreakthroughFacts: Fact[] = [];
  const activeBreakthroughIds = new Set<string>();
  for (const fact of input.facts) {
    if (retracted?.has(fact.id)) continue;
    if (exhausted?.has(fact.id)) continue;
    if (isBreakthroughFact(fact)) {
      activeBreakthroughFacts.push(fact);
      activeBreakthroughIds.add(fact.id);
    }
  }

  if (activeBreakthroughIds.size === 0) {
    return {
      activeBreakthroughIds,
      activeBreakthroughFacts,
      ancestorFactIds: new Set(),
      descendantFactIds: new Set(),
      helperFactIds: new Set(),
      keptFactIds: new Set(),
      inheritingPossibilityIds: new Set(),
      factInheritsBreakthrough: () => false,
    };
  }

  const factProducer = new Map<string, PossibilityWithSources>();
  for (const p of input.possibilities) {
    if (p.toFactId && !factProducer.has(p.toFactId)) {
      factProducer.set(p.toFactId, p);
    }
    for (const tid of p.targets ?? []) {
      if (!factProducer.has(tid)) factProducer.set(tid, p);
    }
  }

  const ancestorFactIds = new Set<string>(activeBreakthroughIds);
  const ancQueue = [...activeBreakthroughIds];
  for (let head = 0; head < ancQueue.length; head += 1) {
    const fid = ancQueue[head]!;
    const producer = factProducer.get(fid);
    if (!producer) continue;
    for (const sid of producer.sources) {
      if (!ancestorFactIds.has(sid) && factsById.has(sid)) {
        ancestorFactIds.add(sid);
        ancQueue.push(sid);
      }
    }
  }

  const memoInherit = new Map<string, boolean>();
  const visiting = new Set<string>();
  const factInheritsBreakthrough = (factId: string): boolean => {
    if (activeBreakthroughIds.has(factId)) return true;
    const cached = memoInherit.get(factId);
    if (cached !== undefined) return cached;
    if (visiting.has(factId)) return false;
    const producer = factProducer.get(factId);
    if (!producer) {
      memoInherit.set(factId, false);
      return false;
    }
    visiting.add(factId);
    const inherits = producer.sources.some((sid) => factInheritsBreakthrough(sid));
    visiting.delete(factId);
    memoInherit.set(factId, inherits);
    return inherits;
  };

  const inheritingPossibilityIds = new Set<string>();
  const descendantFactIds = new Set<string>();
  const helperFactIds = new Set<string>();

  for (const p of input.possibilities) {
    if (!p.sources.some((sid) => factInheritsBreakthrough(sid))) continue;
    inheritingPossibilityIds.add(p.id);
    for (const sid of p.sources) {
      if (factsById.has(sid)) helperFactIds.add(sid);
    }
    if (p.toFactId && factsById.has(p.toFactId)) {
      descendantFactIds.add(p.toFactId);
    }
    for (const tid of p.targets ?? []) {
      if (factsById.has(tid)) descendantFactIds.add(tid);
    }
  }
  for (const fact of input.facts) {
    if (!retracted?.has(fact.id) && factInheritsBreakthrough(fact.id)) {
      descendantFactIds.add(fact.id);
    }
  }

  const keptFactIds = new Set<string>([
    ...ancestorFactIds,
    ...descendantFactIds,
    ...helperFactIds,
  ]);

  return {
    activeBreakthroughIds,
    activeBreakthroughFacts,
    ancestorFactIds,
    descendantFactIds,
    helperFactIds,
    keptFactIds,
    inheritingPossibilityIds,
    factInheritsBreakthrough,
  };
}

const STICKY_IMMUNE_PREFIXES = [
  "__",
  "challenge/",
  "recon/",
  "asset/",
  "hint/",
  "intel/",
  "cred/",
  "infra/",
  "negative/",
  "blocked/",
  "validation/",
] as const;

/**
 * Facts that must stay visible to Planner even when irrelevant side branches are
 * frozen: global task metadata, credentials, infra/WAF constraints, negative bounds,
 * breakthroughs, and anything in the breakthrough lineage closure.
 */
export function isStickyImmuneFact(
  fact: Pick<Fact, "id" | "path" | "milestone" | "content">,
  lineage?: Pick<BreakthroughLineage, "keptFactIds">,
): boolean {
  const low = fact.path.trim().toLowerCase();
  if (STICKY_IMMUNE_PREFIXES.some((prefix) => low.startsWith(prefix))) {
    return true;
  }
  if (isBreakthroughFact(fact)) return true;
  return Boolean(lineage?.keptFactIds.has(fact.id));
}

/**
 * Trim dead/frozen side-branch intermediate Facts from Planner visibility while
 * retaining sticky facts (credentials, negative boundaries, infra constraints,
 * assets, and breakthrough lineage).
 */
export function filterPlannerFactsWithPruning(input: {
  facts: readonly Fact[];
  lineage: BreakthroughLineage;
  hasFrozenBranches: boolean;
}): { visibleFacts: Fact[]; omittedCount: number } {
  if (!input.hasFrozenBranches || input.lineage.activeBreakthroughIds.size === 0) {
    return { visibleFacts: [...input.facts], omittedCount: 0 };
  }
  const visibleFacts: Fact[] = [];
  let omittedCount = 0;
  for (const fact of input.facts) {
    if (isStickyImmuneFact(fact, input.lineage)) {
      visibleFacts.push(fact);
    } else {
      omittedCount += 1;
    }
  }
  if (visibleFacts.length === 0) {
    return { visibleFacts: [...input.facts], omittedCount: 0 };
  }
  return { visibleFacts, omittedCount };
}

export function resolveFrozenScopeKey(
  possibility: Pick<PossibilityWithSources, "path" | "sources" | "description">,
  factsById: ReadonlyMap<string, Fact>,
  category?: string,
): string {
  const assetKey = resolvePossibilityAssetKey(possibility, factsById);
  const scopeKey = resolveFailureScopeKey(possibility.path || "general", category);
  return `${assetKey}\0${scopeKey}`;
}

export interface FreezeEligibilityResult {
  lineage: BreakthroughLineage;
  eligibleOpen: PossibilityWithSources[];
  eligibleActive: PossibilityWithSources[];
  protectedIds: Set<string>;
  recentPositiveActiveIds: Set<string>;
  breakthroughAssetKeys: Set<string>;
}

/**
 * Determine which non-breakthrough Open and Active Possibilities can safely be
 * evaluated for freezing/wind-down without endangering incomplete multi-flag goals,
 * unexplored distinct assets, or active recent-fact producers.
 */
export function evaluateFreezeEligibility(input: {
  possibilities: readonly PossibilityWithSources[];
  facts: readonly Fact[];
  goals: readonly Goal[];
  exhaustedBreakthroughIds?: ReadonlySet<string>;
  retractedFactIds?: ReadonlySet<string>;
  expectedFlagCount?: number;
  acceptedFlagCount?: number;
  lastFactByOwnerMs?: ReadonlyMap<string, number>;
  recentFactGraceMs?: number;
  nowMs?: number;
}): FreezeEligibilityResult {
  const lineage = computeBreakthroughLineage({
    possibilities: input.possibilities,
    facts: input.facts,
    ...(input.exhaustedBreakthroughIds
      ? { exhaustedBreakthroughIds: input.exhaustedBreakthroughIds }
      : {}),
    ...(input.retractedFactIds ? { retractedFactIds: input.retractedFactIds } : {}),
  });

  if (lineage.activeBreakthroughIds.size === 0) {
    return {
      lineage,
      eligibleOpen: [],
      eligibleActive: [],
      protectedIds: new Set(),
      recentPositiveActiveIds: new Set(),
      breakthroughAssetKeys: new Set(),
    };
  }

  const factsById = new Map<string, Fact>(input.facts.map((f) => [f.id, f]));
  const totalFlags = Math.max(input.goals.length, input.expectedFlagCount ?? 0);
  const acceptedFlags =
    input.acceptedFlagCount ??
    Math.max(
      input.goals.filter((g) => g.satisfied).length,
      input.facts.filter((f) => isAcceptedValidationFact(f)).length,
    );
  const isIncompleteMultiFlag = totalFlags > 1 && acceptedFlags < totalFlags;

  const breakthroughAssetKeys = new Set<string>();
  for (const bf of lineage.activeBreakthroughFacts) {
    const key = bf.assetId?.trim() || resolvePossibilityAssetKey({ sources: [bf.id], description: bf.content }, factsById);
    breakthroughAssetKeys.add(key);
  }

  // An asset counts as initially surveyed once it has at least one non-reserved surface/recon/exploit fact.
  const surveyedAssetKeys = new Set<string>();
  for (const fact of input.facts) {
    if (input.retractedFactIds?.has(fact.id)) continue;
    const low = fact.path.trim().toLowerCase();
    if (low.startsWith("__") || low.startsWith("challenge/") || low.startsWith("asset/")) continue;
    const key =
      fact.assetId?.trim() ||
      resolvePossibilityAssetKey({ sources: [fact.id], description: fact.content }, factsById);
    surveyedAssetKeys.add(key);
  }

  const protectedIds = new Set<string>();
  const recentPositiveActiveIds = new Set<string>();
  const eligibleOpen: PossibilityWithSources[] = [];
  const eligibleActive: PossibilityWithSources[] = [];

  const nowMs = input.nowMs ?? Date.now();
  const recentGraceMs = input.recentFactGraceMs ?? 90_000;

  for (const p of input.possibilities) {
    if (p.toFactId || p.toGoalId || p.supersededAt || p.dormantAt) continue;

    if (lineage.inheritingPossibilityIds.has(p.id)) {
      protectedIds.add(p.id);
      continue;
    }

    const candAssetKey = resolvePossibilityAssetKey(p, factsById);
    const sameAssetAsBreakthrough =
      breakthroughAssetKeys.has(candAssetKey) ||
      (candAssetKey === "task" && breakthroughAssetKeys.size <= 1);
    const distinctUnsurveyedAsset =
      candAssetKey !== "task" &&
      !sameAssetAsBreakthrough &&
      (!surveyedAssetKeys.has(candAssetKey) || isIncompleteMultiFlag);

    if (distinctUnsurveyedAsset) {
      protectedIds.add(p.id);
      continue;
    }

    if (
      isIncompleteMultiFlag &&
      candAssetKey !== "task" &&
      !sameAssetAsBreakthrough
    ) {
      protectedIds.add(p.id);
      continue;
    }

    if (p.owner) {
      const lastFactMs = input.lastFactByOwnerMs?.get(p.owner);
      if (lastFactMs !== undefined && nowMs - lastFactMs <= recentGraceMs) {
        recentPositiveActiveIds.add(p.id);
      }
      eligibleActive.push(p);
    } else if (isOpenPossibility(p)) {
      eligibleOpen.push(p);
    }
  }

  return {
    lineage,
    eligibleOpen,
    eligibleActive,
    protectedIds,
    recentPositiveActiveIds,
    breakthroughAssetKeys,
  };
}

/**
 * Guard new Planner declarations against re-spawning frozen branches unless they
 * inherit from an active breakthrough Fact or pivot onto an independent asset.
 */
export function shouldFreezeDeclarationByScopes(input: {
  path: string;
  description: string;
  resolvedSources: readonly string[];
  factsById: ReadonlyMap<string, Fact>;
  lineage: BreakthroughLineage;
  frozenScopes: ReadonlyMap<string, string>;
  dormantByScopeKeys?: ReadonlySet<string>;
  category?: string;
}): { freeze: boolean; byFactId: string | null; reason: string | null } {
  if (input.lineage.activeBreakthroughIds.size === 0) {
    return { freeze: false, byFactId: null, reason: null };
  }
  if (input.resolvedSources.some((sid) => input.lineage.factInheritsBreakthrough(sid))) {
    return { freeze: false, byFactId: null, reason: null };
  }

  const scopeKey = resolveFrozenScopeKey(
    { path: input.path, sources: [...input.resolvedSources], description: input.description },
    input.factsById,
    input.category,
  );
  const directByFact = input.frozenScopes.get(scopeKey);
  if (directByFact) {
    return {
      freeze: true,
      byFactId: directByFact,
      reason: `命中已冻结范围 (${scopeKey.replace("\0", ":")})，等待当前突破主链推进`,
    };
  }
  if (input.dormantByScopeKeys?.has(scopeKey)) {
    const primaryBt = input.lineage.activeBreakthroughFacts[0]?.id ?? null;
    return {
      freeze: true,
      byFactId: primaryBt,
      reason: `与休眠分支同域 (${scopeKey.replace("\0", ":")})，暂缓派发`,
    };
  }
  return { freeze: false, byFactId: null, reason: null };
}

export interface BreakthroughUnfreezeEvaluation {
  shouldUnfreeze: boolean;
  reason: string;
  thawIds: string[];
  exhaustBreakthroughIds: string[];
}

/**
 * Evaluate whether frozen (`dormant`) backup branches must be thawed back into
 * the active pool because all breakthrough follow-up lines exhausted or stalled
 * without satisfying the open Goals.
 */
export function evaluateBreakthroughUnfreeze(input: {
  possibilities: readonly PossibilityWithSources[];
  facts: readonly Fact[];
  goals: readonly Goal[];
  runs?: readonly Pick<AgentRunRecord, "possibilityId" | "status" | "factIds">[];
  exhaustedBreakthroughIds?: ReadonlySet<string>;
  retractedFactIds?: ReadonlySet<string>;
  consecutiveStalledBtRounds: number;
  stallRoundThreshold?: number;
}): BreakthroughUnfreezeEvaluation {
  const dormant = input.possibilities.filter(
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
  );
  if (dormant.length === 0) {
    return { shouldUnfreeze: false, reason: "", thawIds: [], exhaustBreakthroughIds: [] };
  }
  const hasUnsatisfiedGoal = input.goals.some((g) => !g.satisfied);
  if (!hasUnsatisfiedGoal) {
    return { shouldUnfreeze: false, reason: "", thawIds: [], exhaustBreakthroughIds: [] };
  }

  const lineage = computeBreakthroughLineage({
    possibilities: input.possibilities,
    facts: input.facts,
    ...(input.exhaustedBreakthroughIds
      ? { exhaustedBreakthroughIds: input.exhaustedBreakthroughIds }
      : {}),
    ...(input.retractedFactIds ? { retractedFactIds: input.retractedFactIds } : {}),
  });

  if (lineage.activeBreakthroughIds.size === 0) {
    // Breakthrough was retracted or already marked exhausted: immediately restore dormant branches.
    return {
      shouldUnfreeze: true,
      reason: "当前已无有效活跃突破链，恢复已冻结备用分支继续探索",
      thawIds: orderDormantForThaw(dormant, input.facts, new Set()),
      exhaustBreakthroughIds: [],
    };
  }

  const liveBt = input.possibilities.filter(
    (p) =>
      !p.toFactId &&
      !p.toGoalId &&
      !p.supersededAt &&
      !p.dormantAt &&
      lineage.inheritingPossibilityIds.has(p.id),
  );
  const stallThreshold = Math.max(1, input.stallRoundThreshold ?? 2);

  let reason = "";
  if (liveBt.length === 0) {
    reason = "突破 Fact 衍生出的全部方向已收敛/结束且 Goal 尚未满足，自动解冻备用路径";
  } else if (input.consecutiveStalledBtRounds >= stallThreshold) {
    reason = `突破主链连续 ${input.consecutiveStalledBtRounds} 轮无新增正向深度突破，自动解冻备用路径防卡死`;
  }

  if (!reason) {
    return { shouldUnfreeze: false, reason: "", thawIds: [], exhaustBreakthroughIds: [] };
  }

  const factsById = new Map<string, Fact>(input.facts.map((f) => [f.id, f]));
  const btAssetKeys = new Set<string>(
    lineage.activeBreakthroughFacts.map(
      (bf) =>
        bf.assetId?.trim() ||
        resolvePossibilityAssetKey({ sources: [bf.id], description: bf.content }, factsById),
    ),
  );

  return {
    shouldUnfreeze: true,
    reason,
    thawIds: orderDormantForThaw(dormant, input.facts, btAssetKeys),
    exhaustBreakthroughIds: [...lineage.activeBreakthroughIds],
  };
}

function orderDormantForThaw(
  dormant: readonly PossibilityWithSources[],
  facts: readonly Fact[],
  breakthroughAssetKeys: ReadonlySet<string>,
): string[] {
  const factsById = new Map<string, Fact>(facts.map((f) => [f.id, f]));
  const score = (p: PossibilityWithSources): number => {
    const assetKey = resolvePossibilityAssetKey(p, factsById);
    const crossAsset =
      assetKey !== "task" && breakthroughAssetKeys.size > 0 && !breakthroughAssetKeys.has(assetKey);
    if (crossAsset) return 0;
    const low = p.path.trim().toLowerCase();
    if (/^(cred|exploit|vuln|auth|source)/.test(low)) return 1;
    if (low.startsWith("surface/")) return 2;
    return 3;
  };

  return [...dormant]
    .sort((a, b) => score(a) - score(b) || a.seq - b.seq)
    .map((p) => p.id);
}
