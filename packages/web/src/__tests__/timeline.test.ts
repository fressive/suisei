import { describe, expect, it } from "vitest";
import type {
  AgentRunSummary,
  Asset,
  Fact,
  FactSourceLink,
  Goal,
  Possibility,
  Task,
  TaskGraph,
} from "../api.ts";
import {
  buildTaskDerivationTimeline,
  computeChecklistEstimate,
  computeWinningCausalSets,
  isTimelineNegativeFactPath,
} from "../components/timeline.ts";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    projectId: "p1",
    title: "Test Task",
    status: "completed",
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

function makeFact(id: string, overrides: Partial<Fact> = {}): Fact {
  return {
    id,
    taskId: "t1",
    content: `Fact ${id}`,
    path: "recon",
    assetId: null,
    origin: "agent",
    discoveredBy: null,
    createdAt: "2026-12-01T10:01:00Z",
    seq: 1,
    ...overrides,
  };
}

function makePossibility(id: string, overrides: Partial<Possibility> = {}): Possibility {
  return {
    id,
    taskId: "t1",
    description: `Explore ${id}`,
    creator: "planner:r1",
    owner: null,
    claimedAt: null,
    lastSeenAt: null,
    toFactId: null,
    toGoalId: null,
    path: "exploit/test",
    createdAt: "2026-12-01T10:01:30Z",
    concludedAt: "2026-12-01T10:02:00Z",
    supersededAt: null,
    seq: 1,
    sources: [],
    targets: [],
    ...overrides,
  };
}

function makeAgent(id: string, overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return {
    id,
    taskId: "t1",
    kind: "subagent",
    parentAgentId: null,
    possibilityId: null,
    round: 1,
    model: "test-model",
    status: "completed",
    startedAt: "2026-12-01T10:01:40Z",
    finishedAt: "2026-12-01T10:02:00Z",
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messageCount: 2,
    thinkingCount: 1,
    toolCallCount: 3,
    totalTokens: 1200,
    tokenUsage: {
      total: {
        calls: 2,
        input: 800,
        output: 400,
        cacheRead: 0,
        cacheWrite: 0,
        cached: 0,
        reasoning: 0,
        totalTokens: 1200,
        cost: 0.012,
      },
      byModel: [],
    },
    durationMs: 20000,
    ...overrides,
  };
}

function makeGoal(id: string, overrides: Partial<Goal> = {}): Goal {
  return {
    id,
    taskId: "t1",
    description: "Capture target secret",
    checkerKind: "programmatic",
    checkerName: "flag",
    criteria: "flag{...}",
    satisfied: false,
    satisfiedAt: null,
    satisfiedByFactId: null,
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

describe("computeWinningCausalSets", () => {
  it("traces multi-hop winning facts and possibilities backward from satisfied goals", () => {
    const fOrigin = makeFact("f-origin", { origin: "system", path: "__origin__", seq: 1 });
    const fRecon = makeFact("f-recon", { path: "recon/service", seq: 2 });
    const fDeadEnd = makeFact("f-dead", { path: "negative/miss", seq: 3 });
    const fFlag = makeFact("f-flag", { path: "goal/flag", seq: 4 });

    const p1 = makePossibility("p1", {
      sources: ["f-origin"],
      toFactId: "f-recon",
      targets: ["f-recon"],
      seq: 1,
    });
    const pDead = makePossibility("p-dead", {
      sources: ["f-origin"],
      toFactId: "f-dead",
      targets: ["f-dead"],
      seq: 2,
    });
    const p2 = makePossibility("p2", {
      sources: ["f-recon"],
      toFactId: "f-flag",
      targets: ["f-flag"],
      toGoalId: "g1",
      seq: 3,
    });

    const graph: TaskGraph = {
      facts: [fOrigin, fRecon, fDeadEnd, fFlag],
      possibilities: [p1, pDead, p2],
      assets: [],
      branches: [],
      refs: [],
      goals: [
        makeGoal("g1", {
          satisfied: true,
          satisfiedAt: "2026-12-01T10:05:00Z",
          satisfiedByFactId: "f-flag",
        }),
      ],
    };

    const { winningFactIds, winningPossibilityIds } = computeWinningCausalSets(graph);

    expect([...winningFactIds].sort()).toEqual(["f-flag", "f-origin", "f-recon"]);
    expect([...winningPossibilityIds].sort()).toEqual(["p1", "p2"]);
    expect(winningFactIds.has("f-dead")).toBe(false);
    expect(winningPossibilityIds.has("p-dead")).toBe(false);
  });
});

describe("buildTaskDerivationTimeline", () => {
  it("reconstructs setup, round steps, causal links, standalone facts, and goal milestone", () => {
    const asset: Asset = {
      id: "a1",
      projectId: "p1",
      taskId: "t1",
      kind: "url",
      name: "http://target:8080",
      meta: { product: "Werkzeug", version: "3.0" },
      state: "alive",
    };

    const fOrigin = makeFact("f-origin", {
      origin: "system",
      path: "__origin__",
      content: "Target is at http://target:8080",
      createdAt: "2026-12-01T10:00:01Z",
      seq: 1,
    });
    const fRecover = makeFact("f-recover", {
      path: "recon/framework",
      assetId: "a1",
      discoveredBy: "agent-recover-1",
      createdAt: "2026-12-01T10:00:25Z",
      seq: 2,
    });
    const fVuln = makeFact("f-vuln", {
      path: "vuln/rce",
      assetId: "a1",
      discoveredBy: "agent-sub-1",
      dynamic: true,
      createdAt: "2026-12-01T10:01:50Z",
      seq: 3,
    });
    const fNeg = makeFact("f-neg", {
      path: "negative/sqli",
      discoveredBy: "agent-sub-2",
      createdAt: "2026-12-01T10:02:40Z",
      seq: 4,
    });
    const fStandalone = makeFact("f-standalone", {
      path: "hint/leak",
      discoveredBy: "external-hook",
      dynamic: true,
      createdAt: "2026-12-01T10:02:55Z",
      seq: 5,
    });
    const fGoal = makeFact("f-goal", {
      path: "goal/flag",
      discoveredBy: "agent-sub-3",
      createdAt: "2026-12-01T10:03:40Z",
      seq: 6,
    });

    const pWin1 = makePossibility("p-win-1", {
      sources: ["f-recover"],
      toFactId: "f-vuln",
      targets: ["f-vuln"],
      creator: "planner:r1",
      owner: "agent-sub-1",
      concludedAt: "2026-12-01T10:01:55Z",
      createdAt: "2026-12-01T10:01:05Z",
      seq: 1,
    });
    const pNeg = makePossibility("p-neg", {
      sources: ["f-origin"],
      toFactId: null,
      targets: [],
      creator: "planner:r1",
      owner: "agent-sub-2",
      concludedAt: null,
      supersededAt: "2026-12-01T10:02:50Z",
      createdAt: "2026-12-01T10:01:10Z",
      seq: 2,
    });
    const pWin2 = makePossibility("p-win-2", {
      sources: ["f-vuln"],
      toFactId: "f-goal",
      targets: ["f-goal"],
      toGoalId: "g1",
      creator: "planner:r2",
      owner: "agent-sub-3",
      concludedAt: "2026-12-01T10:03:45Z",
      createdAt: "2026-12-01T10:03:05Z",
      seq: 3,
    });

    const agents: AgentRunSummary[] = [
      makeAgent("agent-recover-1", {
        kind: "recover",
        round: 1,
        startedAt: "2026-12-01T10:00:15Z",
        finishedAt: "2026-12-01T10:00:35Z",
        factIds: ["f-recover"],
      }),
      makeAgent("agent-planner-1", {
        kind: "planner",
        round: 1,
        startedAt: "2026-12-01T10:00:50Z",
        finishedAt: "2026-12-01T10:01:15Z",
        spawnedPossibilityIds: ["p-win-1", "p-neg"],
      }),
      makeAgent("agent-sub-1", {
        kind: "subagent",
        possibilityId: "p-win-1",
        round: 1,
        startedAt: "2026-12-01T10:01:20Z",
        finishedAt: "2026-12-01T10:01:55Z",
        factIds: ["f-vuln"],
      }),
      makeAgent("agent-sub-2", {
        kind: "subagent",
        possibilityId: "p-neg",
        round: 1,
        startedAt: "2026-12-01T10:02:00Z",
        finishedAt: "2026-12-01T10:02:45Z",
        factIds: ["f-neg"],
      }),
      makeAgent("agent-planner-2", {
        kind: "planner",
        round: 2,
        startedAt: "2026-12-01T10:03:00Z",
        finishedAt: "2026-12-01T10:03:10Z",
        spawnedPossibilityIds: ["p-win-2"],
      }),
      makeAgent("agent-sub-3", {
        kind: "subagent",
        possibilityId: "p-win-2",
        round: 2,
        startedAt: "2026-12-01T10:03:12Z",
        finishedAt: "2026-12-01T10:03:45Z",
        factIds: ["f-goal"],
        claimedGoalIds: ["g1"],
      }),
    ];

    const factSources: Record<string, FactSourceLink> = {
      "f-standalone": {
        factId: "f-standalone",
        agentId: "external-hook",
        agentKind: "manual",
        round: 1,
        status: "completed",
        toolCallId: "tc-99",
        toolName: "http_probe",
        messageIndex: 0,
        blockIndex: 0,
        sourceKind: "record_fact",
      },
    };

    const goal = makeGoal("g1", {
      satisfied: true,
      satisfiedAt: "2026-12-01T10:03:42Z",
      satisfiedByFactId: "f-goal",
    });

    const timeline = buildTaskDerivationTimeline({
      task: makeTask(),
      graph: {
        facts: [fOrigin, fRecover, fVuln, fNeg, fStandalone, fGoal],
        possibilities: [pWin1, pNeg, pWin2],
        assets: [asset],
        branches: [],
        refs: [],
        goals: [goal],
      },
      agents,
      factSources,
    });

    expect(timeline.sections.map((s) => s.id)).toEqual(["setup", "round-1", "round-2"]);
    expect(timeline.stats.roundCount).toBe(2);
    expect(timeline.stats.explorationCount).toBe(3);
    expect(timeline.stats.concludedCount).toBe(2);
    expect(timeline.stats.supersededCount).toBe(1);
    expect(timeline.stats.positiveFactCount).toBe(4);
    expect(timeline.stats.negativeFactCount).toBe(1);
    expect(timeline.stats.dynamicFactCount).toBe(2);
    expect(timeline.stats.satisfiedGoalCount).toBe(1);
    expect(timeline.stats.totalGoalCount).toBe(1);
    expect(timeline.stats.winningStepCount).toBe(2);

    const setup = timeline.sections[0]!;
    expect(setup.items[0]?.kind).toBe("setup");
    if (setup.items[0]?.kind === "setup") {
      expect(setup.items[0].originFacts.map((f) => f.id)).toEqual(["f-origin"]);
      expect(setup.items[0].assets.map((a) => a.id)).toEqual(["a1"]);
    }

    const r1 = timeline.sections[1]!;
    expect(r1.items.map((item) => item.kind)).toEqual([
      "recover",
      "planner",
      "exploration",
      "exploration",
      "fact_event",
    ]);
    const r1Win = r1.items.find(
      (i) => i.kind === "exploration" && i.possibility.id === "p-win-1",
    );
    expect(r1Win?.onWinningPath).toBe(true);
    if (r1Win?.kind === "exploration") {
      expect(r1Win.sourceFacts.map((f) => f.id)).toEqual(["f-recover"]);
      expect(r1Win.producedFacts.map((f) => f.id)).toEqual(["f-vuln"]);
      expect(r1Win.status).toBe("concluded");
      expect(r1Win.hasPositiveOutcome).toBe(true);
    }

    const r1Neg = r1.items.find(
      (i) => i.kind === "exploration" && i.possibility.id === "p-neg",
    );
    expect(r1Neg?.onWinningPath).toBe(false);
    if (r1Neg?.kind === "exploration") {
      expect(r1Neg.status).toBe("superseded");
      expect(r1Neg.isNegativeOnly).toBe(true);
    }

    const standalone = r1.items.find((i) => i.kind === "fact_event");
    expect(standalone?.kind).toBe("fact_event");
    if (standalone?.kind === "fact_event") {
      expect(standalone.fact.id).toBe("f-standalone");
      expect(standalone.source?.toolCallId).toBe("tc-99");
    }

    const r2 = timeline.sections[2]!;
    expect(r2.items.map((item) => item.kind)).toEqual([
      "planner",
      "exploration",
      "goal_milestone",
    ]);
    const milestone = r2.items[2]!;
    expect(milestone.onWinningPath).toBe(true);
    if (milestone.kind === "goal_milestone") {
      expect(milestone.evidenceFact?.id).toBe("f-goal");
    }
  });
});

describe("timeline helper utilities", () => {
  it("detects negative and blocked fact paths consistently", () => {
    expect(isTimelineNegativeFactPath("negative/sqli")).toBe(true);
    expect(isTimelineNegativeFactPath("blocked/waf")).toBe(true);
    expect(isTimelineNegativeFactPath("infra/timeout")).toBe(true);
    expect(isTimelineNegativeFactPath("negative")).toBe(true);
    expect(isTimelineNegativeFactPath("vuln/rce")).toBe(false);
  });

  it("computes checklist estimates from costProfile fields", () => {
    expect(computeChecklistEstimate(undefined)).toBeNull();
    expect(
      computeChecklistEstimate({
        expectedCost: "easy",
        scope: "single_target",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      }),
    ).toBe(1.8);
  });
});
