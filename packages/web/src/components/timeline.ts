import type {
  AgentKind,
  AgentRunSummary,
  Asset,
  Fact,
  FactSourceLink,
  Goal,
  Possibility,
  PossibilityCostProfile,
  Task,
  TaskBudgetEvent,
  TaskGraph,
} from "../api.ts";

export type TimelineItemKind =
  | "setup"
  | "recover"
  | "planner"
  | "exploration"
  | "supervisor"
  | "fact_event"
  | "goal_milestone"
  | "budget_event"
  | "agent_misc";

export interface TimelineItemBase {
  id: string;
  kind: TimelineItemKind;
  timestamp: string;
  round: number | null;
  onWinningPath: boolean;
}

export interface TimelineSetupItem extends TimelineItemBase {
  kind: "setup";
  originFacts: Fact[];
  goalFacts: Fact[];
  assets: Asset[];
  goals: Goal[];
}

export interface TimelineRecoverItem extends TimelineItemBase {
  kind: "recover";
  agent: AgentRunSummary;
  facts: Fact[];
}

export interface TimelinePlannerItem extends TimelineItemBase {
  kind: "planner";
  agent: AgentRunSummary;
  declaredPossibilities: Possibility[];
}

export interface TimelineExplorationItem extends TimelineItemBase {
  kind: "exploration";
  possibility: Possibility;
  agent: AgentRunSummary | null;
  sourceFacts: Fact[];
  producedFacts: Fact[];
  sealedGoal: Goal | null;
  status: "running" | "concluded" | "superseded" | "failed" | "timeout" | "open";
  hasPositiveOutcome: boolean;
  isNegativeOnly: boolean;
}

export interface TimelineSupervisorItem extends TimelineItemBase {
  kind: "supervisor";
  agent: AgentRunSummary;
}

export interface TimelineFactEventItem extends TimelineItemBase {
  kind: "fact_event";
  fact: Fact;
  source: FactSourceLink | null;
  asset: Asset | null;
  isNegativeOrBlocked: boolean;
}

export interface TimelineGoalMilestoneItem extends TimelineItemBase {
  kind: "goal_milestone";
  goal: Goal;
  evidenceFact: Fact | null;
}

export interface TimelineMiscAgentItem extends TimelineItemBase {
  kind: "agent_misc";
  agent: AgentRunSummary;
  facts: Fact[];
}

export interface TimelineBudgetEventItem extends TimelineItemBase {
  kind: "budget_event";
  event: TaskBudgetEvent;
  /** `true` when the event granted extra time rather than cutting it off. */
  isGrant: boolean;
}

export type TimelineItem =
  | TimelineSetupItem
  | TimelineRecoverItem
  | TimelinePlannerItem
  | TimelineExplorationItem
  | TimelineSupervisorItem
  | TimelineFactEventItem
  | TimelineGoalMilestoneItem
  | TimelineBudgetEventItem
  | TimelineMiscAgentItem;

export interface TimelineSection {
  id: string;
  label: string;
  round: number | null;
  startedAt: string;
  totalTokens: number;
  totalCostUsd: number;
  totalDurationMs: number;
  items: TimelineItem[];
  hasWinningItem: boolean;
  hasPositiveProgress: boolean;
}

export interface TaskTimelineModel {
  taskId: string;
  sections: TimelineSection[];
  winningFactIds: Set<string>;
  winningPossibilityIds: Set<string>;
  stats: {
    roundCount: number;
    explorationCount: number;
    concludedCount: number;
    runningCount: number;
    supersededCount: number;
    positiveFactCount: number;
    negativeFactCount: number;
    dynamicFactCount: number;
    satisfiedGoalCount: number;
    totalGoalCount: number;
    winningStepCount: number;
  };
}

export function isTimelineNegativeFactPath(path: string): boolean {
  const normalized = path.trim().toLowerCase();
  return (
    normalized.startsWith("negative/") ||
    normalized.startsWith("blocked/") ||
    normalized.startsWith("infra/") ||
    normalized === "negative"
  );
}

export function computeWinningCausalSets(graph: TaskGraph): {
  winningFactIds: Set<string>;
  winningPossibilityIds: Set<string>;
} {
  const winningFactIds = new Set<string>();
  const winningPossibilityIds = new Set<string>();
  const factsById = new Map<string, Fact>(graph.facts.map((f) => [f.id, f]));
  const possById = new Map<string, Possibility>(graph.possibilities.map((p) => [p.id, p]));
  const producerByFactId = new Map<string, Possibility>();

  for (const p of graph.possibilities) {
    if (p.toFactId && !producerByFactId.has(p.toFactId)) {
      producerByFactId.set(p.toFactId, p);
    }
    for (const tid of p.targets ?? []) {
      if (!producerByFactId.has(tid)) {
        producerByFactId.set(tid, p);
      }
    }
  }

  const factQueue: string[] = [];
  const possQueue: string[] = [];

  for (const goal of graph.goals) {
    if (!goal.satisfied) continue;
    if (goal.satisfiedByFactId && factsById.has(goal.satisfiedByFactId)) {
      factQueue.push(goal.satisfiedByFactId);
    }
    for (const p of graph.possibilities) {
      if (p.toGoalId === goal.id) {
        possQueue.push(p.id);
      }
    }
  }

  while (factQueue.length > 0 || possQueue.length > 0) {
    while (factQueue.length > 0) {
      const fid = factQueue.shift()!;
      if (winningFactIds.has(fid)) continue;
      winningFactIds.add(fid);
      const producer = producerByFactId.get(fid);
      if (producer && !winningPossibilityIds.has(producer.id)) {
        possQueue.push(producer.id);
      }
    }
    while (possQueue.length > 0) {
      const pid = possQueue.shift()!;
      if (winningPossibilityIds.has(pid)) continue;
      winningPossibilityIds.add(pid);
      const p = possById.get(pid);
      if (!p) continue;
      for (const sid of p.sources ?? []) {
        if (factsById.has(sid) && !winningFactIds.has(sid)) {
          factQueue.push(sid);
        }
      }
    }
  }

  return { winningFactIds, winningPossibilityIds };
}

function toMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

const ROLE_ORDER: Record<AgentKind, number> = {
  recover: 0,
  planner: 1,
  subagent: 2,
  supervisor: 3,
  summarizer: 4,
  judge: 5,
  manual: 6,
  reporter: 7,
};

function compareRuns(a: AgentRunSummary, b: AgentRunSummary): number {
  const ta = toMs(a.startedAt);
  const tb = toMs(b.startedAt);
  if (ta !== tb) return ta - tb;
  const ra = ROLE_ORDER[a.kind] ?? 9;
  const rb = ROLE_ORDER[b.kind] ?? 9;
  if (ra !== rb) return ra - rb;
  return a.id.localeCompare(b.id);
}

function itemOrderWeight(kind: TimelineItemKind): number {
  switch (kind) {
    case "setup":
      return 0;
    case "recover":
      return 1;
    case "planner":
      return 2;
    case "exploration":
      return 3;
    case "fact_event":
      return 4;
    case "supervisor":
      return 5;
    case "agent_misc":
      return 6;
    case "goal_milestone":
      return 7;
    case "budget_event":
      return 8;
  }
}

/**
 * Reconstruct a chronological, round-grouped derivation timeline from a Task's
 * causal graph (`facts`, `possibilities`, `goals`, `assets`), `agentRuns`, and
 * tool provenance (`factSources`).
 */
export function buildTaskDerivationTimeline(input: {
  task: Task;
  graph: TaskGraph;
  agents: readonly AgentRunSummary[];
  factSources?: Readonly<Record<string, FactSourceLink>>;
}): TaskTimelineModel {
  const { task, graph, agents, factSources = {} } = input;
  const { winningFactIds, winningPossibilityIds } = computeWinningCausalSets(graph);

  const factsById = new Map<string, Fact>(graph.facts.map((f) => [f.id, f]));
  const possById = new Map<string, Possibility>(graph.possibilities.map((p) => [p.id, p]));
  const goalsById = new Map<string, Goal>(graph.goals.map((g) => [g.id, g]));
  const assetsById = new Map<string, Asset>(graph.assets.map((a) => [a.id, a]));

  const sortedRuns = [...agents].sort(compareRuns);
  const runsByRound = new Map<number, AgentRunSummary[]>();
  const unroundedRuns: AgentRunSummary[] = [];

  for (const run of sortedRuns) {
    if (typeof run.round === "number" && Number.isFinite(run.round) && run.round >= 1) {
      const list = runsByRound.get(run.round) ?? [];
      list.push(run);
      runsByRound.set(run.round, list);
    } else {
      unroundedRuns.push(run);
    }
  }

  // Determine canonical time windows per round to bucket standalone facts/possibilities/goals
  // cleanly even when a particular Possibility wasn't claimed or a Fact came from an external plugin.
  const roundNumbers = Array.from(runsByRound.keys()).sort((a, b) => a - b);
  const roundWindows: Array<{ round: number; startMs: number; endMs: number }> = roundNumbers.map(
    (roundNum, idx) => {
      const runs = runsByRound.get(roundNum) ?? [];
      const minStart = runs.reduce(
        (min, r) => Math.min(min, toMs(r.startedAt) || min),
        Number.POSITIVE_INFINITY,
      );
      const nextRoundRuns =
        idx + 1 < roundNumbers.length ? (runsByRound.get(roundNumbers[idx + 1]!) ?? []) : [];
      const nextStart =
        nextRoundRuns.length > 0
          ? nextRoundRuns.reduce(
              (min, r) => Math.min(min, toMs(r.startedAt) || min),
              Number.POSITIVE_INFINITY,
            )
          : Number.POSITIVE_INFINITY;
      return {
        round: roundNum,
        startMs: Number.isFinite(minStart) ? minStart : 0,
        endMs: Number.isFinite(nextStart) ? nextStart : Number.POSITIVE_INFINITY,
      };
    },
  );

  // Map Planner `spawnedPossibilityIds` and Subagent `possibilityId` to exact rounds.
  const possibilityRoundMap = new Map<string, number>();
  for (const run of sortedRuns) {
    if (typeof run.round !== "number" || !Number.isFinite(run.round)) continue;
    if (run.possibilityId && !possibilityRoundMap.has(run.possibilityId)) {
      possibilityRoundMap.set(run.possibilityId, run.round);
    }
    for (const pid of run.spawnedPossibilityIds) {
      if (!possibilityRoundMap.has(pid)) {
        possibilityRoundMap.set(pid, run.round);
      }
    }
  }

  const inferRoundByTimestamp = (iso: string | null | undefined): number | null => {
    if (roundWindows.length === 0) return null;
    const ms = toMs(iso);
    if (!ms) return null;
    for (const win of roundWindows) {
      if (ms >= win.startMs && ms < win.endMs) {
        return win.round;
      }
    }
    if (ms < roundWindows[0]!.startMs) return null;
    return roundWindows[roundWindows.length - 1]!.round;
  };

  // Match each Possibility to its subagent run(s) (most recent active/completed run if multiple).
  const subagentRunByPossibilityId = new Map<string, AgentRunSummary>();
  for (const run of sortedRuns) {
    if (run.kind === "subagent" && run.possibilityId) {
      subagentRunByPossibilityId.set(run.possibilityId, run);
    }
  }

  // Track which Facts and Agents are already embedded inside exploration/recover cards so we don't duplicate them.
  const renderedFactIds = new Set<string>();
  const renderedPossibilityIds = new Set<string>();

  const originFacts = graph.facts
    .filter((f) => f.path === "__origin__" || f.path === "__goal__")
    .sort((a, b) => a.seq - b.seq);
  const setupOriginFacts = originFacts.filter((f) => f.path === "__origin__");
  const setupGoalFacts = originFacts.filter((f) => f.path === "__goal__");
  for (const f of originFacts) {
    renderedFactIds.add(f.id);
  }

  const sectionMap = new Map<string, TimelineSection>();
  const ensureSection = (
    id: string,
    label: string,
    round: number | null,
    startedAt: string,
  ): TimelineSection => {
    const existing = sectionMap.get(id);
    if (existing) {
      if (startedAt && (!existing.startedAt || toMs(startedAt) < toMs(existing.startedAt))) {
        existing.startedAt = startedAt;
      }
      return existing;
    }
    const created: TimelineSection = {
      id,
      label,
      round,
      startedAt,
      totalTokens: 0,
      totalCostUsd: 0,
      totalDurationMs: 0,
      items: [],
      hasWinningItem: false,
      hasPositiveProgress: false,
    };
    sectionMap.set(id, created);
    return created;
  };

  // 1. Setup section
  const taskAssets = graph.assets.filter((a) => {
    if (a.taskId === task.id) return true;
    return graph.facts.some((f) => f.assetId === a.id);
  });
  if (originFacts.length > 0 || taskAssets.length > 0 || graph.goals.length > 0) {
    const setupSection = ensureSection("setup", "初始化与目标设定", 0, task.createdAt);
    setupSection.items.push({
      id: "setup-item",
      kind: "setup",
      timestamp: task.createdAt,
      round: 0,
      onWinningPath:
        originFacts.some((f) => winningFactIds.has(f.id)) ||
        graph.goals.some((g) => g.satisfied),
      originFacts: setupOriginFacts,
      goalFacts: setupGoalFacts,
      assets: taskAssets,
      goals: graph.goals,
    });
  }

  const getSectionForRound = (round: number | null, fallbackIso: string): TimelineSection => {
    if (round !== null && round >= 1) {
      return ensureSection(`round-${round}`, `第 ${round} 轮推导`, round, fallbackIso);
    }
    return ensureSection("extra", "轮次外事件与人工操作", null, fallbackIso);
  };

  // Helper to construct exploration item for a Possibility.
  const buildExplorationItem = (
    possibility: Possibility,
    agent: AgentRunSummary | null,
    round: number | null,
  ): TimelineExplorationItem => {
    const sourceFacts = (possibility.sources ?? [])
      .map((fid) => factsById.get(fid))
      .filter((f): f is Fact => Boolean(f))
      .sort((a, b) => a.seq - b.seq);

    const producedIdSet = new Set<string>(possibility.targets ?? []);
    if (possibility.toFactId) producedIdSet.add(possibility.toFactId);
    for (const fid of agent?.factIds ?? []) {
      producedIdSet.add(fid);
    }
    // Include live uncommitted-edge Facts already persisted by this owner agent while running.
    if (possibility.owner) {
      for (const f of graph.facts) {
        if (f.discoveredBy === possibility.owner && !(possibility.sources ?? []).includes(f.id)) {
          producedIdSet.add(f.id);
        }
      }
    }

    const producedFacts = Array.from(producedIdSet)
      .map((fid) => factsById.get(fid))
      .filter((f): f is Fact => Boolean(f))
      .sort((a, b) => a.seq - b.seq);

    for (const f of producedFacts) {
      renderedFactIds.add(f.id);
    }
    renderedPossibilityIds.add(possibility.id);

    const concluded = Boolean(
      possibility.toFactId || possibility.toGoalId || (possibility.targets?.length ?? 0) > 0,
    );
    const superseded = Boolean(!concluded && possibility.supersededAt);
    const status: TimelineExplorationItem["status"] = concluded
      ? "concluded"
      : superseded
        ? "superseded"
        : agent?.status === "running"
          ? "running"
          : agent?.status === "timeout"
            ? "timeout"
            : agent?.status === "failed"
              ? "failed"
              : possibility.owner
                ? "running"
                : "open";

    const positiveFacts = producedFacts.filter((f) => !isTimelineNegativeFactPath(f.path));
    const hasPositiveOutcome = Boolean(possibility.toGoalId) || positiveFacts.length > 0;
    const isNegativeOnly =
      !hasPositiveOutcome &&
      (producedFacts.length > 0 || status === "superseded" || status === "failed" || status === "timeout");

    const onWinningPath =
      winningPossibilityIds.has(possibility.id) ||
      producedFacts.some((f) => winningFactIds.has(f.id));

    return {
      id: `exp-${possibility.id}`,
      kind: "exploration",
      timestamp: agent?.startedAt ?? possibility.claimedAt ?? possibility.createdAt,
      round,
      onWinningPath,
      possibility,
      agent,
      sourceFacts,
      producedFacts,
      sealedGoal: possibility.toGoalId ? (goalsById.get(possibility.toGoalId) ?? null) : null,
      status,
      hasPositiveOutcome,
      isNegativeOnly,
    };
  };

  // 2. Process all AgentRuns into their sections
  for (const run of sortedRuns) {
    const roundNum =
      typeof run.round === "number" && Number.isFinite(run.round) && run.round >= 1
        ? run.round
        : inferRoundByTimestamp(run.startedAt);
    const section = getSectionForRound(roundNum, run.startedAt);
    const runTokens = run.tokenUsage?.total.totalTokens ?? run.totalTokens ?? 0;
    const runCost = run.tokenUsage?.total.cost ?? 0;
    section.totalTokens += runTokens;
    section.totalCostUsd += runCost;
    if (run.durationMs && run.durationMs > 0) {
      section.totalDurationMs += run.durationMs;
    }

    if (run.kind === "planner") {
      const declaredPossibilities = run.spawnedPossibilityIds
        .map((pid) => possById.get(pid))
        .filter((p): p is Possibility => Boolean(p))
        .sort((a, b) => a.seq - b.seq);
      section.items.push({
        id: `run-${run.id}`,
        kind: "planner",
        timestamp: run.startedAt,
        round: roundNum,
        onWinningPath: declaredPossibilities.some((p) => winningPossibilityIds.has(p.id)),
        agent: run,
        declaredPossibilities,
      });
      continue;
    }

    if (run.kind === "recover") {
      const facts = run.factIds
        .map((fid) => factsById.get(fid))
        .filter((f): f is Fact => Boolean(f))
        .sort((a, b) => a.seq - b.seq);
      for (const f of facts) renderedFactIds.add(f.id);
      section.items.push({
        id: `run-${run.id}`,
        kind: "recover",
        timestamp: run.startedAt,
        round: roundNum,
        onWinningPath: facts.some((f) => winningFactIds.has(f.id)),
        agent: run,
        facts,
      });
      continue;
    }

    if (run.kind === "supervisor") {
      section.items.push({
        id: `run-${run.id}`,
        kind: "supervisor",
        timestamp: run.startedAt,
        round: roundNum,
        onWinningPath: false,
        agent: run,
      });
      continue;
    }

    if (run.kind === "subagent") {
      const possibility = run.possibilityId ? possById.get(run.possibilityId) : undefined;
      if (possibility) {
        if (!renderedPossibilityIds.has(possibility.id)) {
          section.items.push(buildExplorationItem(possibility, run, roundNum));
        } else {
          // Fallback if same Possibility somehow ran twice: show latest run as misc
          const facts = run.factIds
            .map((fid) => factsById.get(fid))
            .filter((f): f is Fact => Boolean(f));
          section.items.push({
            id: `run-${run.id}`,
            kind: "agent_misc",
            timestamp: run.startedAt,
            round: roundNum,
            onWinningPath: facts.some((f) => winningFactIds.has(f.id)),
            agent: run,
            facts,
          });
        }
        continue;
      }
    }

    // Summarizer, Judge, Manual, Reporter, or unlinked Subagent
    const facts = run.factIds
      .map((fid) => factsById.get(fid))
      .filter((f): f is Fact => Boolean(f))
      .sort((a, b) => a.seq - b.seq);
    for (const f of facts) renderedFactIds.add(f.id);
    section.items.push({
      id: `run-${run.id}`,
      kind: "agent_misc",
      timestamp: run.startedAt,
      round: roundNum,
      onWinningPath: facts.some((f) => winningFactIds.has(f.id)),
      agent: run,
      facts,
    });
  }

  // 3. Any open/superseded/unclaimed/mock Possibilities not paired with a Subagent run
  const sortedPossibilities = [...graph.possibilities].sort((a, b) => a.seq - b.seq);
  for (const possibility of sortedPossibilities) {
    if (renderedPossibilityIds.has(possibility.id)) continue;
    const roundNum =
      possibilityRoundMap.get(possibility.id) ?? inferRoundByTimestamp(possibility.createdAt);
    const section = getSectionForRound(roundNum, possibility.createdAt);
    const matchedRun = subagentRunByPossibilityId.get(possibility.id) ?? null;
    section.items.push(buildExplorationItem(possibility, matchedRun, roundNum));
  }

  // 4. Standalone Facts (hints, intel/vollection/*, asset enrich, recover/manual facts without a run)
  const sortedFacts = [...graph.facts].sort((a, b) => a.seq - b.seq);
  for (const fact of sortedFacts) {
    if (renderedFactIds.has(fact.id)) continue;
    const source = factSources[fact.id] ?? null;
    const roundNum =
      source?.round && Number.isFinite(source.round) && source.round >= 1
        ? source.round
        : inferRoundByTimestamp(fact.createdAt);
    const section = getSectionForRound(roundNum, fact.createdAt);
    section.items.push({
      id: `fact-${fact.id}`,
      kind: "fact_event",
      timestamp: fact.createdAt,
      round: roundNum,
      onWinningPath: winningFactIds.has(fact.id),
      fact,
      source,
      asset: fact.assetId ? (assetsById.get(fact.assetId) ?? null) : null,
      isNegativeOrBlocked: isTimelineNegativeFactPath(fact.path),
    });
  }

  // 5. Goal satisfaction milestones
  for (const goal of graph.goals) {
    if (!goal.satisfied) continue;
    const evFact = goal.satisfiedByFactId ? (factsById.get(goal.satisfiedByFactId) ?? null) : null;
    const sealingPoss = graph.possibilities.find((p) => p.toGoalId === goal.id);
    const source = evFact ? factSources[evFact.id] : undefined;
    const roundNum =
      source?.round ??
      (sealingPoss ? possibilityRoundMap.get(sealingPoss.id) ?? null : null) ??
      inferRoundByTimestamp(goal.satisfiedAt ?? evFact?.createdAt);
    const ts = goal.satisfiedAt ?? evFact?.createdAt ?? task.createdAt;
    const section = getSectionForRound(roundNum, ts);
    section.items.push({
      id: `goal-${goal.id}`,
      kind: "goal_milestone",
      timestamp: ts,
      round: roundNum,
      onWinningPath: true,
      goal,
      evidenceFact: evFact,
    });
  }

  // 6. Budget grants and cutoffs.
  //
  // These explain the run's pacing: why a task kept going past its soft budget
  // and how much time was left when it was finally cut off. They are not
  // discoveries, so they carry no winning-path flag and never affect the
  // positive-progress filters.
  for (const event of graph.budgetEvents ?? []) {
    const roundNum = inferRoundByTimestamp(event.createdAt);
    const section = getSectionForRound(roundNum, event.createdAt);
    section.items.push({
      id: `budget-${event.id}`,
      kind: "budget_event",
      timestamp: event.createdAt,
      round: roundNum,
      onWinningPath: false,
      event,
      isGrant: event.grantedMs > 0,
    });
  }

  // Finalize ordering and section-level flags
  const sections = Array.from(sectionMap.values()).sort((a, b) => {
    if (a.id === "setup") return -1;
    if (b.id === "setup") return 1;
    if (a.round !== null && b.round !== null) return a.round - b.round;
    if (a.round !== null) return -1;
    if (b.round !== null) return 1;
    return toMs(a.startedAt) - toMs(b.startedAt);
  });

  for (const sec of sections) {
    sec.items.sort((a, b) => {
      const ta = toMs(a.timestamp);
      const tb = toMs(b.timestamp);
      if (ta !== tb) return ta - tb;
      const wa = itemOrderWeight(a.kind);
      const wb = itemOrderWeight(b.kind);
      if (wa !== wb) return wa - wb;
      return a.id.localeCompare(b.id);
    });
    sec.hasWinningItem = sec.items.some((item) => item.onWinningPath);
    sec.hasPositiveProgress = sec.items.some((item) => {
      if (item.kind === "setup" || item.kind === "goal_milestone") return true;
      if (item.kind === "exploration") return item.hasPositiveOutcome || item.status === "running";
      if (item.kind === "fact_event") return !item.isNegativeOrBlocked;
      if (item.kind === "recover") return item.facts.length > 0;
      if (item.kind === "agent_misc") return item.facts.some((f) => !isTimelineNegativeFactPath(f.path));
      return false;
    });
  }

  // Compute summary stats
  let concludedCount = 0;
  let runningCount = 0;
  let supersededCount = 0;
  for (const p of graph.possibilities) {
    const done = Boolean(p.toFactId || p.toGoalId || (p.targets?.length ?? 0) > 0);
    if (done) concludedCount += 1;
    else if (p.supersededAt) supersededCount += 1;
    else if (p.owner) runningCount += 1;
  }

  let positiveFactCount = 0;
  let negativeFactCount = 0;
  let dynamicFactCount = 0;
  for (const f of graph.facts) {
    if (f.dynamic) dynamicFactCount += 1;
    if (f.path.startsWith("__")) continue;
    if (isTimelineNegativeFactPath(f.path)) negativeFactCount += 1;
    else positiveFactCount += 1;
  }

  return {
    taskId: task.id,
    sections,
    winningFactIds,
    winningPossibilityIds,
    stats: {
      roundCount: roundNumbers.length,
      explorationCount: graph.possibilities.length,
      concludedCount,
      runningCount,
      supersededCount,
      positiveFactCount,
      negativeFactCount,
      dynamicFactCount,
      satisfiedGoalCount: graph.goals.filter((g) => g.satisfied).length,
      totalGoalCount: graph.goals.length,
      winningStepCount: winningPossibilityIds.size,
    },
  };
}

export function getPathToneColor(path: string): string {
  const normalized = path.trim().toLowerCase();
  if (!normalized || normalized.startsWith("__")) return "var(--color-muted)";
  if (isTimelineNegativeFactPath(normalized)) return "var(--color-muted)";
  if (
    normalized.startsWith("vuln/") ||
    normalized.startsWith("exploit/") ||
    normalized.startsWith("privesc/") ||
    normalized.startsWith("rce")
  ) {
    return "var(--color-danger, #ef4444)";
  }
  if (
    normalized.startsWith("cred/") ||
    normalized.startsWith("auth/") ||
    normalized.startsWith("validation/") ||
    normalized.startsWith("harvest/") ||
    normalized.startsWith("goal/")
  ) {
    return "var(--color-ok)";
  }
  if (normalized.startsWith("hint/")) {
    return "var(--color-warn)";
  }
  return "var(--color-accent)";
}

export function computeChecklistEstimate(profile?: PossibilityCostProfile): number | null {
  if (!profile) return null;
  let score = 0;
  let hasAny = false;
  if (profile.expectedCost) {
    hasAny = true;
    score += profile.expectedCost === "easy" ? 1 : profile.expectedCost === "hard" ? 6 : 3;
  }
  if (profile.scope) {
    hasAny = true;
    score += profile.scope === "single_target" ? 0 : profile.scope === "broad_scan" ? 4 : 2;
  }
  if (profile.needBruteforce !== undefined) {
    hasAny = true;
    if (profile.needBruteforce) score += 5;
  }
  if (profile.needHeavyAnalysis !== undefined) {
    hasAny = true;
    if (profile.needHeavyAnalysis) score += 3;
  }
  if (profile.estimatedTurns) {
    hasAny = true;
    score += profile.estimatedTurns === "few" ? 0 : profile.estimatedTurns === "many" ? 3.5 : 1.5;
  }
  if (profile.preconditionsMet !== undefined) {
    hasAny = true;
    if (!profile.preconditionsMet) score += 18;
  }
  if (profile.requiresStateMutation) {
    hasAny = true;
    score += 2;
  }
  if (profile.requiresExternalDependency) {
    hasAny = true;
    score += 2;
  }
  if (profile.reproducibility) {
    hasAny = true;
    score += profile.reproducibility === "high" ? -1 : profile.reproducibility === "low" ? 2 : 0;
  }
  if (profile.directSignalStrength) {
    hasAny = true;
    score -=
      profile.directSignalStrength === "strong" ? 4.5 : profile.directSignalStrength === "medium" ? 1.8 : 0;
  }
  if (profile.goalProximity) {
    hasAny = true;
    score -= profile.goalProximity === "direct_goal" ? 3.75 : profile.goalProximity === "pivot" ? 1.5 : 0;
  }
  return hasAny ? Math.max(0, Math.round((score + 9) * 10) / 10) : null;
}

export function formatTimelineTime(iso: string | null | undefined): string {
  if (!iso) return "--:--:--";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatTimelineDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const min = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${min}m${remSec}s` : `${min}m`;
}
