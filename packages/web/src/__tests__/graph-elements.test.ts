import { describe, expect, it } from "vitest";
import { getAssetDetails, type Fact, type Possibility, type TaskGraph } from "../api.ts";
import { buildAssetElements, buildPossibilityElements } from "../components/GraphView.tsx";
import { applyEvent } from "../state.ts";

function makeFact(id: string, path = "recon"): Fact {
  return {
    id,
    taskId: "t1",
    content: `fact ${id}`,
    path,
    assetId: null,
    origin: "agent",
    discoveredBy: "agent-1",
    createdAt: "2026-01-01T00:00:00Z",
    seq: 1,
  };
}

function makePossibility(partial: Partial<Possibility> & { id: string }): Possibility {
  return {
    taskId: "t1",
    description: "explore endpoint",
    creator: "planner",
    owner: null,
    claimedAt: null,
    lastSeenAt: null,
    toFactId: null,
    toGoalId: null,
    path: "recon",
    createdAt: "2026-01-01T00:00:00Z",
    concludedAt: null,
    seq: 1,
    ...partial,
  };
}

describe("buildPossibilityElements", () => {
  it("renders single-target concluded possibilities as direct labeled edges without a hub node", () => {
    const nodeIds = new Set(["fact:f0", "fact:f1"]);
    const p = makePossibility({
      id: "p1",
      description: "inspect single result",
      toFactId: "f1",
      targets: ["f1"],
      sources: ["f0"],
      concludedAt: "2026-01-01T00:01:00Z",
    });

    const result = buildPossibilityElements({
      possibilities: [p],
      nodeIds,
      showUnclaimed: true,
    });

    expect(result.nodes).toHaveLength(0);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0]?.data).toMatchObject({
      source: "fact:f0",
      target: "fact:f1",
      label: "inspect single result",
    });
  });

  it("renders multi-target concluded possibilities with a compact concluded diamond hub and solid connector edges", () => {
    const nodeIds = new Set(["fact:f0", "fact:f1", "fact:f2", "fact:f3"]);
    const p = makePossibility({
      id: "p-multi",
      description: "enumerate web routes",
      toFactId: "f1",
      targets: ["f1", "f2", "f3"],
      sources: ["f0"],
      concludedAt: "2026-01-01T00:01:00Z",
    });

    const result = buildPossibilityElements({
      possibilities: [p],
      nodeIds,
      showUnclaimed: true,
    });

    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.data).toMatchObject({
      id: "pos:p-multi",
      kind: "possibility",
      concluded: true,
      detail: "已收敛 · 3 条结果",
    });
    expect(result.edges).toHaveLength(4);
    expect(result.edges.every((e) => e.data.concluded === true && e.data.label === "")).toBe(true);
    expect(result.edges.map((e) => `${e.data.source}->${e.data.target}`)).toEqual([
      "fact:f0->pos:p-multi",
      "pos:p-multi->fact:f1",
      "pos:p-multi->fact:f2",
      "pos:p-multi->fact:f3",
    ]);
  });

  it("keeps multi-target sibling Facts grouped under the concluded hub even if hidden source facts are filtered out", () => {
    // fact:__origin__ omitted when showReserved is false, yet f1 & f2 remain grouped.
    const nodeIds = new Set(["fact:f1", "fact:f2"]);
    const p = makePossibility({
      id: "p-hidden-src",
      toFactId: "f1",
      targets: ["f1", "f2"],
      sources: ["__origin__"],
      concludedAt: "2026-01-01T00:01:00Z",
    });

    const result = buildPossibilityElements({
      possibilities: [p],
      nodeIds,
      showUnclaimed: true,
    });

    expect(result.nodes.map((n) => n.data.id)).toEqual(["pos:p-hidden-src"]);
    expect(result.edges.map((e) => `${e.data.source}->${e.data.target}`)).toEqual([
      "pos:p-hidden-src->fact:f1",
      "pos:p-hidden-src->fact:f2",
    ]);
  });

  it("preserves targets in state applyEvent when possibility_concluded arrives", () => {
    const empty: TaskGraph = {
      facts: [makeFact("f0"), makeFact("f1"), makeFact("f2")],
      possibilities: [makePossibility({ id: "p1", sources: ["f0"] })],
      goals: [],
      assets: [],
      branches: [],
      refs: [],
    };

    const next = applyEvent(empty, {
      type: "possibility_concluded",
      possibility: makePossibility({
        id: "p1",
        toFactId: "f1",
        targets: ["f1", "f2"],
        concludedAt: "2026-01-01T00:01:00Z",
      }),
      fact: makeFact("f1"),
      targets: ["f1", "f2"],
    });

    const updated = next?.possibilities.find((item) => item.id === "p1");
    expect(updated?.sources).toEqual(["f0"]);
    expect(updated?.targets).toEqual(["f1", "f2"]);
  });

  it("links live tool-recorded Facts to active claimed Possibility and syncs owner on agent_updated", () => {
    const initial: TaskGraph = {
      facts: [makeFact("f0"), makeFact("f_live")],
      possibilities: [makePossibility({ id: "p_live", sources: ["f0"], owner: null })],
      goals: [],
      assets: [],
      branches: [],
      refs: [],
    };

    const runningGraph = applyEvent(initial, {
      type: "agent_updated",
      agent: {
        id: "agent-1",
        taskId: "t1",
        kind: "subagent",
        parentAgentId: null,
        possibilityId: "p_live",
        round: 1,
        model: null,
        status: "running",
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: null,
        factIds: ["f_live"],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messageCount: 1,
        thinkingCount: 0,
        toolCallCount: 1,
        totalTokens: 0,
        durationMs: null,
      },
    });
    expect(runningGraph?.possibilities[0]?.owner).toBe("agent-1");

    const elements = buildPossibilityElements({
      possibilities: runningGraph!.possibilities,
      facts: runningGraph!.facts,
      nodeIds: new Set(["fact:f0", "fact:f_live"]),
      showUnclaimed: true,
    });
    expect(elements.edges.map((e) => `${e.data.source}->${e.data.target}`)).toEqual([
      "fact:f0->pos:p_live",
      "pos:p_live->fact:f_live",
    ]);

    const failedGraph = applyEvent(runningGraph, {
      type: "agent_updated",
      agent: {
        id: "agent-1",
        taskId: "t1",
        kind: "subagent",
        parentAgentId: null,
        possibilityId: "p_live",
        round: 1,
        model: null,
        status: "failed",
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: "2026-01-01T00:01:00Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messageCount: 1,
        thinkingCount: 0,
        toolCallCount: 1,
        totalTokens: 0,
        durationMs: 1000,
      },
    });
    expect(failedGraph?.possibilities[0]?.owner).toBeNull();
  });

  it("extracts asset details and includes banner in graph asset nodes", () => {
    const details = getAssetDetails({
      meta: {
        product: "nginx",
        version: "1.24.0",
        banner: "Welcome to nginx!",
      },
    });
    expect(details).toEqual({
      product: "nginx",
      version: "1.24.0",
      banner: "Welcome to nginx!",
      label: "nginx 1.24.0",
    });

    const nodes = buildAssetElements([
      {
        id: "asset_1",
        projectId: "proj_1",
        kind: "url",
        name: "http://10.0.0.5:8080",
        state: "alive",
        meta: {
          product: "nginx",
          version: "1.24.0",
          banner: "Welcome to nginx!",
        },
      },
      {
        id: "asset_2",
        projectId: "proj_1",
        kind: "service",
        name: "10.0.0.5:22",
        state: "alive",
        meta: {
          banner: "SSH-2.0-OpenSSH_8.9p1",
        },
      },
    ]);

    expect(nodes[0]?.data.detail).toBe("url / alive / nginx 1.24.0 / Welcome to nginx!");
    expect(nodes[1]?.data.detail).toBe("service / alive / SSH-2.0-OpenSSH_8.9p1");
  });

  it("retains cross-path bridging possibilities under pathFilter and recovers from empty targets[] on possibility_concluded", () => {
    const nodeIds = new Set(["fact:7ad866d8", "fact:b3f311f4"]);
    const crossPathHub = makePossibility({
      id: "pos_d0a7",
      path: "recon/web",
      description: "Web 指纹与攻击面映射",
      sources: ["f454ddd8"],
      targets: ["dc8ef01e", "7ad866d8", "b3f311f4"],
      toFactId: "dc8ef01e",
      concludedAt: "2026-01-01T00:01:00Z",
    });
    const unrelatedPos = makePossibility({
      id: "pos_other",
      path: "auth/web",
      description: "其他分支",
      sources: ["f454ddd8"],
      targets: ["other_fact"],
      toFactId: "other_fact",
      concludedAt: "2026-01-01T00:01:00Z",
    });

    const filtered = buildPossibilityElements({
      possibilities: [crossPathHub, unrelatedPos],
      nodeIds,
      pathFilter: "vuln/lfi",
      showUnclaimed: true,
    });
    expect(filtered.nodes.map((n) => n.data.id)).toEqual(["pos:pos_d0a7"]);
    expect(filtered.edges.map((e) => `${e.data.source}->${e.data.target}`)).toEqual([
      "pos:pos_d0a7->fact:7ad866d8",
      "pos:pos_d0a7->fact:b3f311f4",
    ]);

    const initialWithEmptyTargets: TaskGraph = {
      facts: [makeFact("f0"), makeFact("f1")],
      possibilities: [makePossibility({ id: "p1", sources: ["f0"], targets: [] })],
      goals: [],
      assets: [],
      branches: [],
      refs: [],
    };
    const concluded = applyEvent(initialWithEmptyTargets, {
      type: "possibility_concluded",
      possibility: makePossibility({
        id: "p1",
        toFactId: "f1",
        concludedAt: "2026-01-01T00:01:00Z",
      }),
      fact: makeFact("f1"),
    });
    expect(concluded?.possibilities[0]?.targets).toEqual(["f1"]);
  });
});
