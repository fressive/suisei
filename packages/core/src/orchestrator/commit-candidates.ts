import type { GraphService } from "../graph/graph-service.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { recordAgentFact, type AssetResolveDetails } from "../agent/fact-tool.ts";
import { parseSubmission, type AgentSubmission } from "../agent/parse-submission.ts";
import {
  descriptionSimilarity,
  findHistoricalDuplicate,
  originFactIds,
  shouldSkipDuplicateAtDispatch,
} from "../supervisor/supervisor.ts";
import type { Asset, Fact, PossibilityWithSources } from "../types.ts";

/**
 * Committing a Subagent's candidates.
 *
 * Split out of the Orchestrator so the ordering rule can be tested without
 * an LLM in the loop.
 *
 * **The order matters.** The facts are written *before* the possibilities
 * are validated, because an agent's new direction usually cites the facts it
 * discovered in this very turn. Validating first meant those references
 * could not be resolved — the whole direction was dropped, and the agent's
 * reasoning never entered the graph. In the live database this left 170 of
 * 226 facts with no causal edge at all.
 */

export interface CommitRejection {
  content: string;
  reason: string;
}

export interface CommitResult {
  /** Facts that landed in the graph. */
  written: Fact[];
  /** Possibilities declared from the agent's report. */
  possibilities: string[];
  /** Candidates that were rejected, with the reason. */
  rejections: CommitRejection[];
}

export interface CommitOptions {
  graph: GraphService;
  repos: Repositories;
  taskId: string;
  agentKey: string;
  /** The agent's raw reply. */
  text: string;
  /** Resolve an asset reference to an id, registering or enriching it if needed. */
  resolveAsset: (reference: string, details?: AssetResolveDetails) => Asset;
  /** Optional guardrail returning an error message when the target/fact is out of scope. */
  validateFact?: (input: { content: string; path: string; asset?: string | null }) => string | null;
  /**
   * Optional hook invoked right after candidate Facts are written and before
   * candidate Possibilities are evaluated (e.g. to conclude the active
   * Possibility with those Facts so open-possibility capacity reflects the
   * freed slot immediately).
   */
  onFactsCommitted?: (written: Fact[]) => void;
  /** Maximum number of new Possibilities one Subagent turn may declare (default: 2). */
  maxPossibilities?: number;
}

export async function commitCandidates(options: CommitOptions): Promise<CommitResult> {
  const { graph, taskId, agentKey } = options;
  const submission = parseSubmission(options.text);
  const result: CommitResult = { written: [], possibilities: [], rejections: [] };
  if (!submission) return result;

  const task = graph.getTask(taskId);
  if (!task) return result;

  // --- Validate & write the facts ------------------------------------------
  for (const candidate of submission.facts) {
    const outcome = await recordAgentFact({
      graph,
      taskId,
      agentKey,
      content: candidate.content,
      path: candidate.path,
      asset: candidate.asset ?? null,
      ...(candidate.dynamic !== undefined ? { dynamic: candidate.dynamic } : {}),
      ...(candidate.milestone !== undefined ? { milestone: candidate.milestone } : {}),
      product: candidate.product ?? null,
      version: candidate.version ?? null,
      banner: candidate.banner ?? null,
      components: candidate.components ?? null,
      resolveAsset: options.resolveAsset,
      ...(options.validateFact ? { validateFact: options.validateFact } : {}),
    });
    if (!outcome.ok) {
      result.rejections.push({ content: candidate.content, reason: outcome.reason });
      continue;
    }
    if (!result.written.some((existing) => existing.id === outcome.fact.id)) {
      result.written.push(outcome.fact);
    }
  }

  options.onFactsCommitted?.(result.written);

  // --- Validate & deduplicate the possibilities ------------------------------
  // Now that this turn's facts are in the graph, the agent's references to
  // them resolve. Skip directions that replicate an already open/active line.
  const { repos } = options;
  const maxPossibilities = Math.max(0, options.maxPossibilities ?? 2);
  const allFacts = graph.listFacts(taskId);
  const factsById = new Map(allFacts.map((f) => [f.id, f]));
  const ignoredSourceIds = originFactIds(allFacts);
  const allTaskPossibilities = repos.possibilities.listByTaskWithSources(taskId);
  const activeOrOpen: PossibilityWithSources[] = allTaskPossibilities.filter(
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
  );
  const historicalPossibilities: PossibilityWithSources[] = allTaskPossibilities.filter(
    (p) => Boolean(p.concludedAt || p.toFactId || (p.supersededAt && p.claimedAt)),
  );
  // Prioritize directions grounded in Facts committed in this turn so the
  // per-turn cap keeps high-signal follow-ups first.
  const orderedPossibilities = [...submission.possibilities].sort((a, b) => {
    const aHasNew = a.from.some((ref) =>
      result.written.some((f) => f.id === ref || f.id.startsWith(ref)),
    );
    const bHasNew = b.from.some((ref) =>
      result.written.some((f) => f.id === ref || f.id.startsWith(ref)),
    );
    if (aHasNew !== bHasNew) return aHasNew ? -1 : 1;
    return 0;
  });

  for (const candidate of orderedPossibilities) {
    if (result.possibilities.length >= maxPossibilities) {
      break;
    }
    if (!candidate.description.trim()) {
      result.rejections.push({ content: candidate.description, reason: "描述为空" });
      continue;
    }
    const { resolved: from, unresolved } = graph.resolveFactReferences(taskId, candidate.from);
    if (unresolved.length > 0) {
      result.rejections.push({
        content: candidate.description,
        reason: `from 引用了无法解析的事实: ${unresolved.join(", ")}`,
      });
      continue;
    }
    if (from.length === 0) {
      result.rejections.push({
        content: candidate.description,
        reason: "from 未引用任何存在的 fact",
      });
      continue;
    }
    const candPath = candidate.path?.trim() ?? "";
    const candPathKey = candPath.toLowerCase();
    const syntheticCand: PossibilityWithSources = {
      id: "__candidate__",
      taskId,
      description: candidate.description.trim(),
      creator: agentKey,
      owner: null,
      claimedAt: null,
      lastSeenAt: null,
      toFactId: null,
      toGoalId: null,
      path: candPath,
      createdAt: "",
      concludedAt: null,
      supersededAt: null,
      seq: 0,
      sources: from,
    };
    const candDesc = candidate.description.trim();
    const isDuplicate = activeOrOpen.some((existing) => {
      const existingPathKey = existing.path.trim().toLowerCase();
      if (candPathKey && existingPathKey === candPathKey) {
        return true;
      }
      if (existing.description.trim().toLowerCase() === candDesc.toLowerCase()) {
        return true;
      }
      const sim = descriptionSimilarity(candDesc, existing.description);
      if (sim.minSize >= 6 && sim.jaccard >= 0.45) {
        return true;
      }
      if (!candPathKey) {
        return shouldSkipDuplicateAtDispatch(syntheticCand, existing, 0.5, {
          ignoredSourceIds,
        }).skip;
      }
      return false;
    });
    if (isDuplicate) {
      continue;
    }
    const histDup = findHistoricalDuplicate({
      candidate: syntheticCand,
      historicalPossibilities,
      factsById,
      ignoredSourceIds,
    });
    if (histDup) {
      continue;
    }
    try {
      const declared = graph.declarePossibility({
        taskId,
        description: candidate.description.trim(),
        from,
        path: candPath,
        creator: agentKey,
        ...(candidate.costProfile ? { costProfile: candidate.costProfile } : {}),
      });
      result.possibilities.push(declared.id);
      activeOrOpen.push({ ...declared, sources: from });
    } catch (error) {
      result.rejections.push({
        content: candidate.description,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

/** Re-exported so callers can type a parsed submission. */
export type { AgentSubmission };
