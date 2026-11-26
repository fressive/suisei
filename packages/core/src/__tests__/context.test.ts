import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { assembleContext, computeDelta, pruneFacts } from "../context/context.ts";
import type { Repositories } from "../repositories/interfaces.ts";

/**
 * Context mechanism (spec §5).
 *
 * The load-bearing property is the delta: it must be a true set difference
 * against what the agent has seen, computed from the graph. Cairn's
 * count-based heuristic produces both false positives and false negatives.
 */
describe("context mechanism", () => {
  let db: Database;
  let repos: Repositories;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "origin",
      goals: [{ description: "g", checkerKind: "manual" }],
    });
    return task;
  };

  it("computes a delta as the set difference against seen Facts", () => {
    const task = setup();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const f2 = graph.addFact({ taskId: task.id, content: "f2", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });

    // The agent has seen f1 but not f2. f1 is causally relevant to the
    // Possibility, so it is in the delta until the agent has seen it.
    const delta = computeDelta(repos, possibility, []);
    expect(delta.map((f) => f.id)).toContain(f1.id);

    // Once seen, it drops out of the delta.
    const afterSeen = computeDelta(repos, possibility, [f1.id]);
    expect(afterSeen.map((f) => f.id)).not.toContain(f1.id);
    expect(afterSeen.map((f) => f.id)).not.toContain(f2.id);
  });

  it("includes Facts discovered after the Possibility was declared", () => {
    const task = setup();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });

    // A parallel exploration line produces a new Fact while this agent
    // is working. The agent has not seen it, so it is delta.
    const late = graph.addFact({
      taskId: task.id,
      content: "parallel line result",
      path: "other",
    })!;
    const delta = computeDelta(repos, possibility, []);
    expect(delta.map((f) => f.id)).toContain(late.id);
  });

  it("does not repeat a Fact in the delta once it has been seen", () => {
    const task = setup();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });
    const first = computeDelta(repos, possibility, []);
    expect(first.map((f) => f.id)).toContain(f1.id);

    // After seeing everything, the delta is empty.
    const second = computeDelta(repos, possibility, [f1.id]);
    expect(second).toHaveLength(0);
  });

  it("walks causal ancestors backwards through the graph", () => {
    const task = setup();
    const root = graph.addFact({ taskId: task.id, content: "root", path: "a" })!;
    const middle = graph.addFact({ taskId: task.id, content: "middle", path: "a" })!;
    const leaf = graph.addFact({ taskId: task.id, content: "leaf", path: "a" })!;

    // root -> middle -> leaf, as a causal chain.
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "p1",
      from: [root.id],
    });
    graph.concludePossibility({ possibilityId: p1.id, factId: middle.id });
    const p2 = graph.declarePossibility({
      taskId: task.id,
      description: "p2",
      from: [middle.id],
    });
    graph.concludePossibility({ possibilityId: p2.id, factId: leaf.id });

    const target = graph.declarePossibility({
      taskId: task.id,
      description: "target",
      from: [leaf.id],
    });

    const context = assembleContext({
      repos,
      taskId: task.id,
      possibility: target,
      agentKey: "agent-1",
    });
    const ids = context.scope.map((f) => f.id);
    expect(ids).toContain(leaf.id);
    expect(ids).toContain(middle.id);
    expect(ids).toContain(root.id);
  });

  it("always keeps the Possibility's direct sources, even over budget", () => {
    const task = setup();
    const direct = graph.addFact({ taskId: task.id, content: "direct", path: "a" })!;
    // Many other Facts in the same path.
    for (let i = 0; i < 20; i++) {
      graph.addFact({ taskId: task.id, content: `noise-${i}`, path: "a" });
    }
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [direct.id],
    });
    const context = assembleContext({
      repos,
      taskId: task.id,
      possibility,
      agentKey: "agent-1",
      budget: { maxScopeFacts: 3 },
    });
    expect(context.scope.map((f) => f.id)).toContain(direct.id);
    expect(context.scope.length).toBeLessThanOrEqual(3);
  });

  it("drops path-irrelevant Facts before cutting relevant ones", () => {
    const facts = [
      {
        id: "1",
        taskId: "t",
        content: "direct",
        path: "a",
        assetId: null,
        origin: "agent" as const,
        discoveredBy: null,
        createdAt: "",
        seq: 1,
      },
      {
        id: "2",
        taskId: "t",
        content: "ancestor",
        path: "a",
        assetId: null,
        origin: "agent" as const,
        discoveredBy: null,
        createdAt: "",
        seq: 1,
      },
      {
        id: "3",
        taskId: "t",
        content: "other",
        path: "z",
        assetId: null,
        origin: "agent" as const,
        discoveredBy: null,
        createdAt: "",
        seq: 1,
      },
    ];
    const pruned = pruneFacts(
      facts,
      {
        maxFacts: 2,
        maxAncestorsPerPath: 1,
        maxChars: 10000,
      },
      { directIds: ["1"] },
    );
    expect(pruned.kept.map((f) => f.id)).toContain("1");
    expect(pruned.kept.map((f) => f.id)).not.toContain("3");
  });

  it("extracts cross-branch Context Seeds across non-negative task Facts and Assets", () => {
    const task = setup();
    graph.createAsset({
      projectId: task.projectId,
      taskId: task.id,
      kind: "host",
      name: "api-gateway:8080",
      state: "alive",
      product: "FastAPI",
    });
    const f1 = graph.addFact({
      taskId: task.id,
      content:
        "从环境读取到 BILLING_TOKEN 与 internal-store 地址，用户 alice:x:1001:1001:；x86_64-pc-linux-musl dot-segments python-requests little-endian server-status chal2026-08",
      path: "recon/env",
    })!;
    graph.addFact({
      taskId: task.id,
      content: "平台提示可连向内网 target-db:5432 与 auth-svc",
      path: "hint/task",
    });
    graph.addFact({
      taskId: task.id,
      content: "忽略负向测试 fake-noise-slug与 IGNORED_TOKEN",
      path: "negative/recon/noise",
    });
    const direct = graph.addFact({
      taskId: task.id,
      content: "下游只看这个直接来源",
      path: "harvest/read",
    })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "继续收割",
      from: [direct.id],
      path: "harvest/read",
    });

    const ctx = assembleContext({
      repos,
      taskId: task.id,
      possibility,
      agentKey: "agent-seeds",
    });

    // Even though f1 is outside `harvest/read` scope and already past possibility seq,
    // its entity seeds remain preserved in `contextSeeds`.
    expect(ctx.contextSeeds).toBeDefined();
    expect(ctx.contextSeeds?.products).toContain("FastAPI");
    expect(ctx.contextSeeds?.envPrefixes).toContain("billing");
    expect(ctx.contextSeeds?.envPrefixes).not.toContain("ignored");
    expect(ctx.contextSeeds?.serviceNames).toContain("api-gateway");
    expect(ctx.contextSeeds?.serviceNames).toContain("internal-store");
    expect(ctx.contextSeeds?.serviceNames).toContain("target-db");
    expect(ctx.contextSeeds?.serviceNames).toContain("auth-svc");
    expect(ctx.contextSeeds?.serviceNames).not.toContain("fake-noise-slug");
    expect(ctx.contextSeeds?.serviceNames).not.toContain("pc-linux-musl");
    expect(ctx.contextSeeds?.serviceNames).not.toContain("little-endian");
    expect(ctx.contextSeeds?.serviceNames).not.toContain("python-requests");
    expect(ctx.contextSeeds?.serviceNames).not.toContain("chal2026-08");
    expect(ctx.contextSeeds?.usernames).toContain("alice");
  });
});
