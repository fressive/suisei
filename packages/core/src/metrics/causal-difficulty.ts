import { extractAcceptedFlags, inferExpectedFlagCount } from "../orchestrator/flag-candidates.ts";
import type { Fact, Goal, PossibilityWithSources, Task } from "../types.ts";

export type DifficultyTier = "low" | "medium" | "high";

export interface CausalDifficultyMetrics {
  /** False when every Goal is satisfied and critical path is finalized; true while live or unsolved. */
  estimated: boolean;
  /** Longest agent-discovery causal hop count from root Facts to solved Goals / accepted validation Facts. */
  criticalPathHops: number;
  /** Longest agent-discovery causal hop count among all currently discovered Facts. */
  currentMaxCausalDepth: number;
  /** Distinct agent-discovered Facts in the ancestor closure of solved Goals / accepted flags. */
  winningFactCount: number;
  /** Fact IDs in the winning ancestor closure (for Cost/Token attribution). */
  winningFactIds: string[];
  /** Possibility IDs lying on the winning causal subgraph (for Cost/Token attribution). */
  winningPossibilityIds: string[];
  /** Expected total flags inferred from TaskMeta, Goals, and Facts. */
  expectedFlagCount: number;
  /** Distinct accepted flags observed so far (or satisfied goal count when verdict omits raw token). */
  acceptedFlagCount: number;
  /** Independent unclaimed open branches (distinct path prefixes) — measures live branching factor. */
  independentOpenBranches: number;
  /** Composite intrinsic difficulty score (`hops + 0.5 * closureFacts + expectedFlagCount`). */
  difficultyScore: number;
  /** Bucketed difficulty tier (`low` <= 3, `medium` <= 7, `high` > 7). */
  tier: DifficultyTier;
}

export interface ComputeCausalDifficultyInput {
  task: Pick<Task, "id" | "meta">;
  goals: readonly Goal[];
  facts: readonly Fact[];
  possibilities: readonly PossibilityWithSources[];
}

const ACCEPTED_VALIDATION_RE = /接受|已接收|已满足|部分成果已提交/;
const REJECTED_VALIDATION_RE = /平台拒绝|未满足|flag 错误/;
const PROGRESS_SOLVED_RE = /当前已解\s*(\d+)\s*\/\s*(\d+)/g;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isInternalFact(fact: Fact): boolean {
  return fact.path.startsWith("__");
}

function isValidationFact(fact: Fact): boolean {
  return fact.path.startsWith("validation/");
}

export function isAcceptedValidationFact(fact: Fact): boolean {
  if (!isValidationFact(fact)) return false;
  if (REJECTED_VALIDATION_RE.test(fact.content)) return false;
  return ACCEPTED_VALIDATION_RE.test(fact.content);
}

function branchScopeKey(possibility: PossibilityWithSources): string {
  const normalized = possibility.path.trim().replace(/^\/+|\/+$/g, "");
  if (!normalized) return possibility.id;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

export function classifyDifficultyTier(score: number): DifficultyTier {
  if (score <= 3) return "low";
  if (score <= 7) return "medium";
  return "high";
}

function parseMaxSolvedProgress(facts: readonly Fact[]): number {
  let maxSolved = 0;
  for (const fact of facts) {
    if (!isValidationFact(fact)) continue;
    PROGRESS_SOLVED_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PROGRESS_SOLVED_RE.exec(fact.content)) !== null) {
      const solved = Number(match[1]);
      if (Number.isInteger(solved) && solved > maxSolved) {
        maxSolved = solved;
      }
    }
  }
  return maxSolved;
}

/**
 * Compute intrinsic / runtime Task difficulty from the causal Fact graph.
 *
 * External seed facts (`__origin__`, `challenge/*`, `container/*` synced via
 * `edgeCreator: "sync"`) remain at depth `0`, and `system` validation wrappers
 * inherit their evidence depth rather than adding synthetic hops — so hop count
 * reflects real agent discovery steps, independent of wasted runs or timeouts.
 */
export function computeCausalDifficulty(
  input: ComputeCausalDifficultyInput,
): CausalDifficultyMetrics {
  const { task, goals, facts, possibilities } = input;
  const factById = new Map<string, Fact>();
  for (const fact of facts) {
    factById.set(fact.id, fact);
  }

  // Reverse causal adjacency: produced fact -> possibilities that concluded into it.
  const producersByFactId = new Map<string, PossibilityWithSources[]>();
  const sealingPossibilitiesByGoalId = new Map<string, PossibilityWithSources[]>();

  for (const possibility of possibilities) {
    const producedIds = new Set<string>();
    if (possibility.toFactId) producedIds.add(possibility.toFactId);
    for (const targetId of possibility.targets ?? []) {
      producedIds.add(targetId);
    }
    for (const targetId of producedIds) {
      let list = producersByFactId.get(targetId);
      if (!list) {
        list = [];
        producersByFactId.set(targetId, list);
      }
      list.push(possibility);
    }
    if (possibility.toGoalId) {
      let list = sealingPossibilitiesByGoalId.get(possibility.toGoalId);
      if (!list) {
        list = [];
        sealingPossibilitiesByGoalId.set(possibility.toGoalId, list);
      }
      list.push(possibility);
    }
  }

  // Memoized cycle-safe depth counting only real agent discovery hops.
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  const depthOf = (factId: string): number => {
    const cached = depthMemo.get(factId);
    if (cached !== undefined) return cached;
    if (visiting.has(factId)) return 0;

    const fact = factById.get(factId);
    if (!fact || isInternalFact(fact) || fact.origin === "external") {
      depthMemo.set(factId, 0);
      return 0;
    }

    const stepCost = fact.origin === "agent" ? 1 : 0;
    const producers = producersByFactId.get(factId) ?? [];
    if (producers.length === 0) {
      const base = fact.origin === "agent" ? 1 : 0;
      depthMemo.set(factId, base);
      return base;
    }

    visiting.add(factId);
    let bestParent = 0;
    for (const producer of producers) {
      for (const sourceId of producer.sources) {
        if (sourceId === factId) continue;
        const sourceDepth = depthOf(sourceId);
        if (sourceDepth > bestParent) {
          bestParent = sourceDepth;
        }
      }
    }
    visiting.delete(factId);
    const total = bestParent + stepCost;
    depthMemo.set(factId, total);
    return total;
  };

  // Backtrack winning causal subgraph from satisfied Goals & accepted validation Facts.
  const winningFactIds = new Set<string>();
  const winningPossibilityIds = new Set<string>();
  const queue: string[] = [];
  const visitedFacts = new Set<string>();
  let criticalPathHops = 0;

  const enqueueFact = (factId: string): void => {
    if (visitedFacts.has(factId)) return;
    visitedFacts.add(factId);
    queue.push(factId);
  };

  for (const goal of goals) {
    if (!goal.satisfied) continue;
    if (goal.satisfiedByFactId && factById.has(goal.satisfiedByFactId)) {
      enqueueFact(goal.satisfiedByFactId);
      const d = depthOf(goal.satisfiedByFactId);
      if (d > criticalPathHops) criticalPathHops = d;
    }
    const sealers = sealingPossibilitiesByGoalId.get(goal.id) ?? [];
    for (const sealer of sealers) {
      winningPossibilityIds.add(sealer.id);
      for (const sourceId of sealer.sources) {
        enqueueFact(sourceId);
        const d = depthOf(sourceId);
        if (d > criticalPathHops) criticalPathHops = d;
      }
    }
  }

  for (const fact of facts) {
    if (!isAcceptedValidationFact(fact)) continue;
    enqueueFact(fact.id);
    const d = depthOf(fact.id);
    if (d > criticalPathHops) criticalPathHops = d;
  }

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const fact = factById.get(currentId);
    if (fact && !isInternalFact(fact)) {
      winningFactIds.add(currentId);
    }
    const producers = producersByFactId.get(currentId) ?? [];
    for (const producer of producers) {
      winningPossibilityIds.add(producer.id);
      for (const sourceId of producer.sources) {
        enqueueFact(sourceId);
      }
    }
  }

  // Current live depth across all discovered non-internal Facts.
  let currentMaxCausalDepth = 0;
  let nonInternalAgentFactCount = 0;
  for (const fact of facts) {
    if (isInternalFact(fact)) continue;
    const d = depthOf(fact.id);
    if (d > currentMaxCausalDepth) currentMaxCausalDepth = d;
    if (fact.origin === "agent") {
      nonInternalAgentFactCount += 1;
    }
  }

  // Independent unclaimed open branches for live branching-factor estimation.
  const openBranchKeys = new Set<string>();
  for (const possibility of possibilities) {
    if (possibility.concludedAt || possibility.owner) continue;
    openBranchKeys.add(branchScopeKey(possibility));
  }

  const inferredExpected = inferExpectedFlagCount(goals, facts, task.meta?.flagCount);
  const expectedFlagCount = inferredExpected ?? (goals.length > 0 ? Math.max(1, goals.length) : 0);

  const satisfiedGoalCount = goals.filter((goal) => goal.satisfied).length;
  const allGoalsSatisfied = goals.length > 0 && satisfiedGoalCount === goals.length;
  const estimated = !allGoalsSatisfied;

  // Checker verdicts often omit raw `flag{...}` tokens; reconcile with satisfied Goals & progress text.
  const distinctAcceptedTokens = extractAcceptedFlags(facts).size;
  const parsedProgress = parseMaxSolvedProgress(facts);
  let acceptedFlagCount = Math.max(distinctAcceptedTokens, parsedProgress, satisfiedGoalCount);
  if (allGoalsSatisfied && expectedFlagCount > 0) {
    acceptedFlagCount = Math.max(acceptedFlagCount, expectedFlagCount);
  }
  if (expectedFlagCount > 0) {
    acceptedFlagCount = Math.min(expectedFlagCount, acceptedFlagCount);
  }

  // Count substantive agent discoveries on the winning causal path.
  const substantiveWinningFacts = Array.from(winningFactIds).filter((id) => {
    const fact = factById.get(id);
    return fact !== undefined && fact.origin === "agent";
  });
  const winningFactCount = substantiveWinningFacts.length;

  const effectiveHops = estimated
    ? Math.max(criticalPathHops, currentMaxCausalDepth)
    : Math.max(criticalPathHops, winningFactCount > 0 || allGoalsSatisfied ? 1 : 0);
  const effectiveFactCount = estimated
    ? Math.max(winningFactCount, nonInternalAgentFactCount)
    : winningFactCount;

  const difficultyScore = round2(effectiveHops + 0.5 * effectiveFactCount + expectedFlagCount);
  const tier = classifyDifficultyTier(difficultyScore);

  return {
    estimated,
    criticalPathHops: allGoalsSatisfied ? effectiveHops : criticalPathHops,
    currentMaxCausalDepth,
    winningFactCount,
    winningFactIds: Array.from(winningFactIds),
    winningPossibilityIds: Array.from(winningPossibilityIds),
    expectedFlagCount,
    acceptedFlagCount,
    independentOpenBranches: openBranchKeys.size,
    difficultyScore,
    tier,
  };
}
