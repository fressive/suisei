import type { GraphService } from "../graph/graph-service.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { parseSubmission, type AgentSubmission } from "../agent/parse-submission.ts";
import type { Asset, Fact } from "../types.ts";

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
  /** Resolve an asset reference to an id, registering it if new. */
  resolveAsset: (reference: string) => Asset;
}

export async function commitCandidates(options: CommitOptions): Promise<CommitResult> {
  const { graph, repos, taskId, agentKey } = options;
  const submission = parseSubmission(options.text);
  const result: CommitResult = { written: [], possibilities: [], rejections: [] };
  if (!submission) return result;

  const task = graph.getTask(taskId);
  if (!task) return result;

  // --- Validate the facts ---------------------------------------------------
  const validatedFacts: Array<{
    content: string;
    path: string;
    assetId: string | null;
  }> = [];

  for (const candidate of submission.facts) {
    if (!candidate.content.trim()) {
      result.rejections.push({ content: candidate.content, reason: "内容为空" });
      continue;
    }
    if (!candidate.path.trim()) {
      result.rejections.push({ content: candidate.content, reason: "缺少 path" });
      continue;
    }
    let assetId: string | null = null;
    if (candidate.asset) {
      // An agent that discovers a new host should not have its finding
      // discarded for naming a target nobody registered yet.
      assetId = options.resolveAsset(candidate.asset).id;
    }
    validatedFacts.push({
      content: candidate.content.trim(),
      path: candidate.path.trim(),
      assetId,
    });
  }

  // --- Write the facts ------------------------------------------------------
  for (const candidate of validatedFacts) {
    const fact = graph.addFact({
      taskId,
      content: candidate.content,
      path: candidate.path,
      assetId: candidate.assetId,
      origin: "agent",
      discoveredBy: agentKey,
    });
    // `undefined` means an identical Fact already exists — content
    // addressing deduped it. That is a success, not a failure.
    if (fact) {
      result.written.push(fact);
    } else {
      const existing = repos.facts.listByTask(taskId).find((f) => f.content === candidate.content);
      if (existing) result.written.push(existing);
    }
  }

  // --- Validate the possibilities --------------------------------------------
  // Now that this turn's facts are in the graph, the agent's references to
  // them resolve.
  for (const candidate of submission.possibilities) {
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
    try {
      const declared = graph.declarePossibility({
        taskId,
        description: candidate.description.trim(),
        from,
        path: candidate.path?.trim() ?? "",
        creator: agentKey,
      });
      result.possibilities.push(declared.id);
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
