import { resolveTaskFactSources } from "../agent/fact-tool-link.ts";
import { extractAcceptedFlags, extractFlagTokens } from "../orchestrator/flag-candidates.ts";
import { computeCausalDifficulty, isAcceptedValidationFact } from "../metrics/causal-difficulty.ts";
import type {
  AgentRunRecord,
  Asset,
  Fact,
  FactSourceLink,
  Goal,
  PossibilityWithSources,
  Project,
  Task,
} from "../types.ts";

export interface GoalPathStep {
  possibilityId: string;
  description: string;
  path: string;
  sourceFactIds: string[];
  producedFactIds: string[];
  sealsGoalId: string | null;
}

export interface WinningEvidenceSnippet {
  factId: string;
  agentId: string;
  round: number | null;
  toolName: string | null;
  commandOrAction: string;
}

export interface GoalReportSection {
  goal: Goal;
  ancestorFactIds: string[];
  steps: GoalPathStep[];
}

export interface GoalReportContext {
  project?: Project;
  task: Task;
  goals: Goal[];
  originFacts: Fact[];
  winningFacts: Fact[];
  fallbackFacts: Fact[];
  winningSteps: GoalPathStep[];
  fallbackSteps: GoalPathStep[];
  goalSections: GoalReportSection[];
  assets: Asset[];
  acceptedFlags: string[];
  evidenceSnippets: WinningEvidenceSnippet[];
}

function summarizeToolCallAction(run: AgentRunRecord, link: FactSourceLink): string {
  if (link.messageIndex === null || link.blockIndex === null) return "";
  const msg = run.messages[link.messageIndex];
  const block = msg?.blocks[link.blockIndex];
  if (!block || block.type !== "toolCall") return "";

  if (block.name === "bash") {
    const cmd = typeof block.arguments["command"] === "string" ? block.arguments["command"] : "";
    return cmd.trim().slice(0, 320);
  }
  if (block.name === "submit_flag" || block.name === "submit_result") {
    const raw =
      typeof block.arguments["flag"] === "string"
        ? block.arguments["flag"]
        : typeof block.arguments["result"] === "string"
          ? block.arguments["result"]
          : "";
    return `${block.name}(${raw.trim().slice(0, 200)})`;
  }
  return "";
}

function findPrecedingBashCommand(run: AgentRunRecord, beforeMsgIndex: number | null): string {
  const limit =
    beforeMsgIndex !== null
      ? Math.min(beforeMsgIndex, run.messages.length - 1)
      : run.messages.length - 1;
  for (let i = limit; i >= 0; i -= 1) {
    const msg = run.messages[i];
    if (!msg) continue;
    for (let b = msg.blocks.length - 1; b >= 0; b -= 1) {
      const block = msg.blocks[b];
      if (block?.type === "toolCall" && block.name === "bash") {
        const cmd =
          typeof block.arguments["command"] === "string" ? block.arguments["command"] : "";
        if (cmd.trim()) return cmd.trim().slice(0, 320);
      }
    }
  }
  return "";
}

/**
 * Trace the causal DAG backwards from each Goal and accepted validation Fact
 * so ReportAgent builds reports strictly from verified Goal-achieving paths.
 */
export function extractGoalReportContext(input: {
  project?: Project;
  task: Task;
  goals: readonly Goal[];
  facts: readonly Fact[];
  possibilities: readonly PossibilityWithSources[];
  assets: readonly Asset[];
  runs: readonly AgentRunRecord[];
}): GoalReportContext {
  const { project, task, goals, facts, possibilities, assets, runs } = input;
  const factById = new Map<string, Fact>(facts.map((fact) => [fact.id, fact]));

  const producersByFactId = new Map<string, PossibilityWithSources[]>();
  const sealingByGoalId = new Map<string, PossibilityWithSources[]>();
  for (const possibility of possibilities) {
    const targetIds = new Set<string>();
    if (possibility.toFactId) targetIds.add(possibility.toFactId);
    for (const id of possibility.targets ?? []) targetIds.add(id);
    for (const id of targetIds) {
      const list = producersByFactId.get(id) ?? [];
      list.push(possibility);
      producersByFactId.set(id, list);
    }
    if (possibility.toGoalId) {
      const list = sealingByGoalId.get(possibility.toGoalId) ?? [];
      list.push(possibility);
      sealingByGoalId.set(possibility.toGoalId, list);
    }
  }

  const difficulty = computeCausalDifficulty({ task, goals, facts, possibilities });
  const winningFactSet = new Set<string>(difficulty.winningFactIds);
  const winningPossibilitySet = new Set<string>(difficulty.winningPossibilityIds);

  const traceGoal = (goal: Goal): GoalReportSection => {
    const visitedFacts = new Set<string>();
    const visitedPoss = new Set<string>();
    const queue: string[] = [];

    const pushFact = (factId: string): void => {
      if (visitedFacts.has(factId) || !factById.has(factId)) return;
      visitedFacts.add(factId);
      queue.push(factId);
    };

    if (goal.satisfiedByFactId) {
      pushFact(goal.satisfiedByFactId);
    }
    for (const sealer of sealingByGoalId.get(goal.id) ?? []) {
      visitedPoss.add(sealer.id);
      for (const src of sealer.sources ?? []) pushFact(src);
    }
    for (const fact of facts) {
      if (fact.path === `validation/${goal.id}`) {
        pushFact(fact.id);
      }
    }

    while (queue.length > 0) {
      const fid = queue.shift()!;
      for (const producer of producersByFactId.get(fid) ?? []) {
        visitedPoss.add(producer.id);
        for (const src of producer.sources ?? []) pushFact(src);
      }
    }

    const ancestorFacts = Array.from(visitedFacts)
      .map((id) => factById.get(id)!)
      .sort((a, b) => a.seq - b.seq);

    const steps = possibilities
      .filter((p) => visitedPoss.has(p.id))
      .sort((a, b) => a.seq - b.seq)
      .map<GoalPathStep>((p) => ({
        possibilityId: p.id,
        description: p.description,
        path: p.path,
        sourceFactIds: p.sources,
        producedFactIds: Array.from(
          new Set([...(p.toFactId ? [p.toFactId] : []), ...(p.targets ?? [])]),
        ),
        sealsGoalId: p.toGoalId,
      }));

    return {
      goal,
      ancestorFactIds: ancestorFacts.map((f) => f.id),
      steps,
    };
  };

  const goalSections = goals.map(traceGoal);

  const originFacts = facts
    .filter(
      (f) =>
        f.path === "__origin__" ||
        f.path.startsWith("challenge/") ||
        f.path.startsWith("container/"),
    )
    .sort((a, b) => a.seq - b.seq);

  const winningFacts = facts.filter((f) => winningFactSet.has(f.id)).sort((a, b) => a.seq - b.seq);

  const winningSteps = possibilities
    .filter((p) => winningPossibilitySet.has(p.id))
    .sort((a, b) => a.seq - b.seq)
    .map<GoalPathStep>((p) => ({
      possibilityId: p.id,
      description: p.description,
      path: p.path,
      sourceFactIds: p.sources,
      producedFactIds: Array.from(
        new Set([...(p.toFactId ? [p.toFactId] : []), ...(p.targets ?? [])]),
      ),
      sealsGoalId: p.toGoalId,
    }));

  const isTaskFinished = task.status === "finished" || task.status === "completed";
  // Fallback when no Goal causal path exists yet, or when generating an interim
  // report for an unfinished task that has additional non-winning discoveries.
  const fallbackFacts =
    winningFacts.length === 0
      ? facts
          .filter((f) => !f.path.startsWith("__") && !f.path.startsWith("negative/"))
          .sort((a, b) => a.seq - b.seq)
          .slice(-40)
      : !isTaskFinished
        ? facts
            .filter(
              (f) =>
                !winningFactSet.has(f.id) &&
                !f.path.startsWith("__") &&
                !f.path.startsWith("negative/"),
            )
            .sort((a, b) => a.seq - b.seq)
            .slice(-25)
        : [];

  const fallbackFactIdSet = new Set(fallbackFacts.map((f) => f.id));
  const fallbackSteps = possibilities
    .filter((p) => {
      if (winningPossibilitySet.has(p.id)) return false;
      if (p.path.startsWith("negative/")) return false;
      const produced = [
        ...(p.toFactId ? [p.toFactId] : []),
        ...(p.targets ?? []),
      ];
      return produced.some((id) => fallbackFactIdSet.has(id));
    })
    .sort((a, b) => a.seq - b.seq)
    .map<GoalPathStep>((p) => ({
      possibilityId: p.id,
      description: p.description,
      path: p.path,
      sourceFactIds: p.sources,
      producedFactIds: Array.from(
        new Set([...(p.toFactId ? [p.toFactId] : []), ...(p.targets ?? [])]),
      ),
      sealsGoalId: p.toGoalId,
    }));

  const targetFactsForEvidence =
    winningFacts.length > 0 && fallbackFacts.length === 0
      ? winningFacts
      : winningFacts.length > 0
        ? [...winningFacts, ...fallbackFacts]
        : fallbackFacts;
  const linksByFactId = resolveTaskFactSources(targetFactsForEvidence, runs);
  const runById = new Map<string, AgentRunRecord>(runs.map((r) => [r.id, r]));
  const evidenceSnippets: WinningEvidenceSnippet[] = [];

  for (const fact of targetFactsForEvidence) {
    const link = linksByFactId[fact.id];
    if (!link) continue;
    const run = runById.get(link.agentId);
    if (!run) continue;
    const direct = summarizeToolCallAction(run, link);
    const cmd = direct || findPrecedingBashCommand(run, link.messageIndex);
    if (!cmd) continue;
    evidenceSnippets.push({
      factId: fact.id,
      agentId: link.agentId,
      round: link.round,
      toolName: link.toolName,
      commandOrAction: cmd,
    });
  }

  const acceptedFlagSet = new Set<string>(extractAcceptedFlags(facts));
  for (const fact of facts) {
    if (isAcceptedValidationFact(fact)) {
      for (const token of extractFlagTokens(fact.content)) {
        acceptedFlagSet.add(token);
      }
    }
  }
  const acceptedFlags = Array.from(acceptedFlagSet);

  return {
    ...(project ? { project } : {}),
    task: { ...task },
    goals: [...goals],
    originFacts,
    winningFacts,
    fallbackFacts,
    winningSteps,
    fallbackSteps,
    goalSections,
    assets: [...assets],
    acceptedFlags,
    evidenceSnippets,
  };
}
