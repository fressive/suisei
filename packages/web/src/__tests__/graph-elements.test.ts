import { describe, expect, it } from "vitest";
import { getAssetDetails, type Fact, type Possibility, type TaskGraph } from "../api.ts";
import {
  buildAssetElements,
  buildPossibilityElements,
  collectAncestorDerivationPath,
  layoutDerivationPathNodes,
} from "../components/GraphView.tsx";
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

describe("collectAncestorDerivationPath", () => {
  const makeNode = (id: string) => ({
    group: "nodes" as const,
    data: { id, label: id, kind: "fact" as const, path: "recon", detail: "" },
  });
  const makeEdge = (id: string, source: string, target: string) => ({
    group: "edges" as const,
    data: { id, source, target, label: "", path: "recon" },
  });

  it("collects the full upstream derivation path including multi-target hubs and converging branches while excluding siblings and downstream nodes", () => {
    const elements = [
      makeNode("fact:rootA"),
      makeNode("fact:rootB"),
      makeNode("pos:hub1"),
      makeNode("fact:mid"),
      makeNode("fact:sibling"),
      makeNode("fact:target"),
      makeNode("fact:downstream"),
      makeEdge("e1", "fact:rootA", "pos:hub1"),
      makeEdge("e2", "pos:hub1", "fact:mid"),
      makeEdge("e3", "pos:hub1", "fact:sibling"),
      makeEdge("e4", "fact:mid", "fact:target"),
      makeEdge("e5", "fact:rootB", "fact:target"),
      makeEdge("e6", "fact:target", "fact:downstream"),
    ];

    const path = collectAncestorDerivationPath(elements, "fact:target");
    expect([...path.nodeIds].sort()).toEqual([
      "fact:mid",
      "fact:rootA",
      "fact:rootB",
      "fact:target",
      "pos:hub1",
    ]);
    expect([...path.edgeIds].sort()).toEqual(["e1", "e2", "e4", "e5"]);
  });

  it("handles cycles safely and returns empty sets for missing target nodes", () => {
    const elements = [
      makeNode("fact:a"),
      makeNode("fact:b"),
      makeEdge("e_ab", "fact:a", "fact:b"),
      makeEdge("e_ba", "fact:b", "fact:a"),
    ];

    const cyclePath = collectAncestorDerivationPath(elements, "fact:b");
    expect([...cyclePath.nodeIds].sort()).toEqual(["fact:a", "fact:b"]);
    expect([...cyclePath.edgeIds].sort()).toEqual(["e_ab", "e_ba"]);

    const missingPath = collectAncestorDerivationPath(elements, "fact:missing");
    expect(missingPath.nodeIds.size).toBe(0);
    expect(missingPath.edgeIds.size).toBe(0);
  });
});

describe("layoutDerivationPathNodes", () => {
  const makeNode = (id: string, label = id) => ({
    group: "nodes" as const,
    data: { id, label, kind: "fact" as const, path: "recon", detail: "" },
  });
  const makeEdge = (id: string, source: string, target: string) => ({
    group: "edges" as const,
    data: { id, source, target, label: "", path: "recon" },
  });

  it("orders derivation nodes top-to-bottom ('tb') and left-to-right ('lr') without sibling overlap", () => {
    const elements = [
      makeNode("fact:rootA", "发现 Nginx 1.24.0 入口并确认存在静态路径"),
      makeNode("fact:rootB", "额外旁证接口参数支持目录读取"),
      makeNode("pos:hub1", "尝试 LFI 读取配置"),
      makeNode("fact:mid", "读取 config.php 拿到数据库凭据"),
      makeNode("fact:target", "登录后台读取 flag"),
      makeEdge("e1", "fact:rootA", "pos:hub1"),
      makeEdge("e2", "pos:hub1", "fact:mid"),
      makeEdge("e3", "fact:mid", "fact:target"),
      makeEdge("e4", "fact:rootB", "fact:target"),
    ];
    const path = collectAncestorDerivationPath(elements, "fact:target");

    const tb = layoutDerivationPathNodes(elements, path.nodeIds, path.edgeIds, "tb");
    expect(tb.size).toBe(5);
    expect(tb.get("fact:rootA")!.y).toBeLessThan(tb.get("pos:hub1")!.y);
    expect(tb.get("pos:hub1")!.y).toBeLessThan(tb.get("fact:mid")!.y);
    expect(tb.get("fact:mid")!.y).toBeLessThan(tb.get("fact:target")!.y);
    expect(tb.get("fact:rootB")!.y).toBeLessThan(tb.get("fact:target")!.y);
    // Side-branch rootB is tightened right above target alongside fact:mid with horizontal clearance.
    expect(tb.get("fact:rootB")!.y).toBe(tb.get("fact:mid")!.y);
    expect(Math.abs(tb.get("fact:rootB")!.x - tb.get("fact:mid")!.x)).toBeGreaterThanOrEqual(120);

    const lr = layoutDerivationPathNodes(elements, path.nodeIds, path.edgeIds, "lr");
    expect(lr.size).toBe(5);
    expect(lr.get("fact:rootA")!.x).toBeLessThan(lr.get("pos:hub1")!.x);
    expect(lr.get("pos:hub1")!.x).toBeLessThan(lr.get("fact:mid")!.x);
    expect(lr.get("fact:mid")!.x).toBeLessThan(lr.get("fact:target")!.x);
    expect(lr.get("fact:rootB")!.x).toBeLessThan(lr.get("fact:target")!.x);
    expect(lr.get("fact:rootB")!.x).toBe(lr.get("fact:mid")!.x);
    expect(Math.abs(lr.get("fact:rootB")!.y - lr.get("fact:mid")!.y)).toBeGreaterThanOrEqual(60);
  });

  it("handles cycles and single-node paths cleanly", () => {
    const elements = [
      makeNode("fact:a"),
      makeNode("fact:b"),
      makeEdge("e_ab", "fact:a", "fact:b"),
      makeEdge("e_ba", "fact:b", "fact:a"),
    ];
    const cyclePath = collectAncestorDerivationPath(elements, "fact:b");
    const pos = layoutDerivationPathNodes(elements, cyclePath.nodeIds, cyclePath.edgeIds, "tb");
    expect(pos.size).toBe(2);
    expect(pos.get("fact:a")!.y).toBeLessThan(pos.get("fact:b")!.y);

    const single = layoutDerivationPathNodes(elements, new Set(["fact:a"]), new Set(), "lr");
    expect(single.get("fact:a")).toEqual({ x: 0, y: 0 });
  });
});
