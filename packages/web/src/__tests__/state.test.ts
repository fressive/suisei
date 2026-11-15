import { describe, expect, it } from "vitest";
import type { TaskGraph } from "../api.ts";
import { applyEvent } from "../state.ts";

function emptyGraph(): TaskGraph {
  return {
    facts: [],
    possibilities: [],
    assets: [],
    branches: [],
    refs: [],
    goals: [],
  };
}

describe("applyEvent", () => {
  it("returns null when graph snapshot is not loaded", () => {
    const res = applyEvent(null, {
      type: "fact_added",
      fact: {
        id: "f1",
        taskId: "t1",
        content: "hello",
        path: "recon",
        assetId: null,
        origin: "agent",
        discoveredBy: null,
        createdAt: "2026-01-01T00:00:00Z",
        seq: 1,
      },
    });
    expect(res).toBeNull();
  });

  it("appends new facts and deduplicates repeated fact_added events", () => {
    const fact = {
      id: "f1",
      taskId: "t1",
      content: "port 22 open",
      path: "recon/net",
      assetId: null,
      origin: "agent" as const,
      discoveredBy: "agent-1",
      createdAt: "2026-01-01T00:00:00Z",
      seq: 1,
    };

    const g1 = applyEvent(emptyGraph(), { type: "fact_added", fact });
    expect(g1?.facts).toHaveLength(1);

    const g2 = applyEvent(g1, { type: "fact_added", fact });
    expect(g2).toBe(g1);
    expect(g2?.facts).toHaveLength(1);
  });

  it("tracks possibilities and preserves sources when possibility_concluded arrives", () => {
    const initial = applyEvent(emptyGraph(), {
      type: "possibility_added",
      possibility: {
        id: "p1",
        taskId: "t1",
        description: "check ssh",
        creator: "planner",
        owner: null,
        claimedAt: null,
        lastSeenAt: null,
        toFactId: null,
        toGoalId: null,
        path: "recon/net",
        createdAt: "2026-01-01T00:00:00Z",
        concludedAt: null,
        seq: 1,
        sources: ["f1"],
      },
    });
    expect(initial?.possibilities).toHaveLength(1);

    const concluded = applyEvent(initial, {
      type: "possibility_concluded",
      possibility: {
        id: "p1",
        taskId: "t1",
        description: "check ssh",
        creator: "planner",
        owner: "agent-1",
        claimedAt: "2026-01-01T00:00:05Z",
        lastSeenAt: "2026-01-01T00:00:10Z",
        toFactId: "f2",
        toGoalId: null,
        path: "recon/net",
        createdAt: "2026-01-01T00:00:00Z",
        concludedAt: "2026-01-01T00:00:10Z",
        seq: 1,
      },
      fact: {
        id: "f2",
        taskId: "t1",
        content: "ssh confirmed",
        path: "recon/net",
        assetId: null,
        origin: "agent",
        discoveredBy: "agent-1",
        createdAt: "2026-01-01T00:00:10Z",
        seq: 2,
      },
    });

    expect(concluded?.possibilities).toHaveLength(1);
    expect(concluded?.possibilities[0]?.toFactId).toBe("f2");
    expect(concluded?.possibilities[0]?.sources).toEqual(["f1"]);
  });

  it("handles goal_added, goal_satisfied, asset_updated, and ref_moved", () => {
    let graph: TaskGraph | null = emptyGraph();

    graph = applyEvent(graph, {
      type: "goal_added",
      goal: {
        id: "g1",
        taskId: "t1",
        description: "reach admin",
        checkerKind: "manual",
        checkerName: null,
        criteria: "login page bypassed",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    });
    expect(graph?.goals).toHaveLength(1);

    graph = applyEvent(graph, {
      type: "goal_satisfied",
      goal: {
        id: "g1",
        taskId: "t1",
        description: "reach admin",
        checkerKind: "manual",
        checkerName: null,
        criteria: "login page bypassed",
        satisfied: true,
        satisfiedAt: "2026-01-01T00:05:00Z",
        satisfiedByFactId: "f9",
        createdAt: "2026-01-01T00:00:00Z",
      },
      fact: {
        id: "f9",
        taskId: "t1",
        content: "admin cookie captured",
        path: "__goal__",
        assetId: null,
        origin: "system",
        discoveredBy: null,
        createdAt: "2026-01-01T00:05:00Z",
        seq: 9,
      },
    });
    expect(graph?.goals[0]?.satisfied).toBe(true);
    expect(graph?.goals[0]?.satisfiedByFactId).toBe("f9");

    graph = applyEvent(graph, {
      type: "asset_updated",
      asset: {
        id: "a1",
        projectId: "proj1",
        kind: "host",
        name: "10.0.0.5",
        meta: {},
        state: "alive",
      },
    });
    graph = applyEvent(graph, {
      type: "asset_updated",
      asset: {
        id: "a1",
        projectId: "proj1",
        kind: "host",
        name: "10.0.0.5",
        meta: {},
        state: "compromised",
      },
    });
    expect(graph?.assets).toHaveLength(1);
    expect(graph?.assets[0]?.state).toBe("compromised");

    graph = applyEvent(graph, {
      type: "ref_moved",
      ref: { taskId: "t1", name: "explore", branchId: "b1", updatedAt: "2026-01-01T00:00:00Z" },
      reason: "init",
    });
    graph = applyEvent(graph, {
      type: "ref_moved",
      ref: { taskId: "t1", name: "explore", branchId: "b2", updatedAt: "2026-01-01T00:01:00Z" },
      reason: "pivot",
    });
    expect(graph?.refs).toHaveLength(1);
    expect(graph?.refs[0]?.branchId).toBe("b2");
  });
});
