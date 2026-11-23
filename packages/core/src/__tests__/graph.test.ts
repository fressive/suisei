import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService, resolveReferences } from "../graph/graph-service.ts";
import { recordAgentFact } from "../agent/fact-tool.ts";
import { extractHttpTitle, normalizeAssetBanner } from "../graph/asset-meta.ts";
import { syncPlatformTasks } from "../plugins/sync.ts";

/**
 * Graph invariants (spec §3.3).
 *
 * These are enforced by the data layer, not by convention. A test failing
 * here means the graph can now hold a state it should never hold — facts
 * that mutate, Goals sealed twice, dangling hyperedges.
 */
describe("graph invariants", () => {
  let db: Database;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    graph = new GraphService(createSqliteRepositories(db));
  });

  const makeTask = () => {
    const project = graph.createProject("Test Project");
    return graph.createTask({
      projectId: project.id,
      title: "Test Task",
      origin: "target 10.0.0.1",
      goals: [
        { description: "拿到 flag", checkerKind: "manual" },
        { description: "拿到 root", checkerKind: "manual" },
      ],
    });
  };

  it("writes an origin Fact and one Fact per Goal at Task creation", () => {
    const task = makeTask();
    const facts = graph.listFacts(task.id);
    const originFacts = facts.filter((f) => f.path === "__origin__");
    const goalFacts = facts.filter((f) => f.path === "__goal__");
    expect(originFacts).toHaveLength(1);
    expect(goalFacts).toHaveLength(2);
    // Each Goal gets its own Fact, so the ids differ.
    expect(new Set(goalFacts.map((f) => f.id)).size).toBe(2);
  });

  it("dedups identical Fact content within a Task", () => {
    const task = makeTask();
    const first = graph.addFact({
      taskId: task.id,
      content: "host-A 开放 22 端口",
      path: "recon/host-a",
    });
    const second = graph.addFact({
      taskId: task.id,
      content: "host-A 开放 22 端口",
      path: "recon/host-a",
    });
    expect(first).toBeDefined();
    // The second write is the same Fact, not a new one.
    expect(second).toBeUndefined();
    const matching = graph.listFacts(task.id).filter((f) => f.content === "host-A 开放 22 端口");
    expect(matching).toHaveLength(1);
  });

  it("keeps identical content in different Tasks as separate Facts", () => {
    const project = graph.createProject("P");
    const a = graph.createTask({
      projectId: project.id,
      title: "A",
      origin: "o",
      goals: [],
    });
    const b = graph.createTask({
      projectId: project.id,
      title: "B",
      origin: "o",
      goals: [],
    });
    graph.addFact({ taskId: a.id, content: "same", path: "x" });
    graph.addFact({ taskId: b.id, content: "same", path: "x" });
    expect(a.id).not.toBe(b.id);
    const factA = graph.listFacts(a.id).find((f) => f.content === "same");
    const factB = graph.listFacts(b.id).find((f) => f.content === "same");
    expect(factA).toBeDefined();
    expect(factB).toBeDefined();
    expect(factA?.id).not.toBe(factB?.id);
  });

  it("requires at least one source Fact for a Possibility", () => {
    const task = makeTask();
    expect(() =>
      graph.declarePossibility({
        taskId: task.id,
        description: "空方向",
        from: [],
      }),
    ).toThrow(/at least one source/i);
  });

  it("refuses a Possibility whose source Fact does not exist", () => {
    const task = makeTask();
    expect(() =>
      graph.declarePossibility({
        taskId: task.id,
        description: "悬空方向",
        from: ["nonexistent"],
      }),
    ).toThrow(/does not exist/i);
  });

  it("resolves a Fact referenced by its short prefix", () => {
    // Prompts show an 8-character prefix; agents and the planner quote
    // that prefix back, so it has to resolve.
    const task = makeTask();
    const fact = graph.addFact({
      taskId: task.id,
      content: "host-A 开放 22 端口",
      path: "recon/host-a",
    })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "基于前缀的方向",
      from: [fact.id.slice(0, 8)],
    });
    const stored = graph.listPossibilities(task.id).find((p) => p.id === possibility.id);
    expect(stored?.sources).toEqual([fact.id]);
  });

  it("rejects an ambiguous Fact prefix rather than guessing", () => {
    const task = makeTask();
    const a = graph.addFact({ taskId: task.id, content: "aaa-one", path: "x" })!;

    // Real SHA-256 prefixes almost never collide, so an ambiguity cannot
    // be produced by chance here. Test the resolution rule directly with
    // synthetic ids that share a prefix.
    const known = ["abc123def", "abc123xyz", "zzz999"];
    expect(() => resolveReferences(known, ["abc123"])).toThrow(/ambiguous/i);
    // A prefix that matches nothing at all.
    expect(() => resolveReferences(known, ["qqq"])).toThrow(/does not exist/i);
    // An exact id and a unique prefix both resolve.
    expect(resolveReferences(known, ["abc123def"])).toEqual(["abc123def"]);
    expect(resolveReferences(known, ["abc123d"])).toEqual(["abc123def"]);
    expect(resolveReferences(known, ["zzz999"])).toEqual(["zzz999"]);

    // And the graph resolves a real short prefix.
    expect(graph.resolveFactIds(task.id, [a.id.slice(0, 8)])).toEqual([a.id]);
  });

  it("supports a hyperedge: one Possibility from many Facts", () => {
    const task = makeTask();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const f2 = graph.addFact({ taskId: task.id, content: "f2", path: "b" })!;
    const f3 = graph.addFact({ taskId: task.id, content: "f3", path: "c" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "combine",
      from: [f1.id, f2.id, f3.id],
    });
    const stored = graph.listPossibilities(task.id).find((p) => p.id === possibility.id);
    expect(stored?.sources).toHaveLength(3);
    expect(new Set(stored?.sources)).toEqual(new Set([f1.id, f2.id, f3.id]));
  });

  it("makes a concluded Possibility terminal", () => {
    const task = makeTask();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });
    const f2 = graph.addFact({ taskId: task.id, content: "f2", path: "b" })!;
    graph.concludePossibility({ possibilityId: possibility.id, factId: f2.id });

    // Concluding again must fail — conclusion is terminal.
    const f3 = graph.addFact({ taskId: task.id, content: "f3", path: "c" })!;
    expect(() =>
      graph.concludePossibility({ possibilityId: possibility.id, factId: f3.id }),
    ).toThrow(/already concluded/i);
  });

  it("refuses to conclude with a Fact that does not exist yet", () => {
    const task = makeTask();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });
    expect(() =>
      graph.concludePossibility({
        possibilityId: possibility.id,
        factId: "ghost",
      }),
    ).toThrow(/does not exist yet/i);
  });

  it("lets only one agent claim a Possibility", () => {
    const task = makeTask();
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "d",
      from: [f1.id],
    });
    expect(graph.claimPossibility(possibility.id, "agent-a")).toBe(true);
    // A second claim loses the race.
    expect(graph.claimPossibility(possibility.id, "agent-b")).toBe(false);
    expect(graph.getPossibility(possibility.id)?.owner).toBe("agent-a");
  });

  it("records ref movements in the reflog", () => {
    const task = makeTask();
    const branchA = graph.createBranch({ taskId: task.id, name: "line-a" });
    const branchB = graph.createBranch({ taskId: task.id, name: "line-b" });
    graph.moveRef({
      taskId: task.id,
      name: "frontier",
      branchId: branchA.id,
      reason: "初始",
    });
    graph.moveRef({
      taskId: task.id,
      name: "frontier",
      branchId: branchB.id,
      reason: "改推 host-B",
    });
    const reflog = graph.listReflog(task.id);
    expect(reflog).toHaveLength(2);
    expect(reflog[0]?.fromBranch).toBeNull();
    expect(reflog[1]?.fromBranch).toBe(branchA.id);
    expect(reflog[1]?.toBranch).toBe(branchB.id);
    expect(reflog[1]?.reason).toBe("改推 host-B");
    expect(graph.getRef(task.id, "frontier")?.branchId).toBe(branchB.id);
  });

  it("seals a Goal at most once", () => {
    const task = makeTask();
    const goals = graph.listGoals(task.id);
    const goal = goals[0]!;
    const fact = graph.addFact({
      taskId: task.id,
      content: "判定: 已拿到 flag",
      path: `validation/${goal.id}`,
    })!;
    graph.sealGoal({ goalId: goal.id, factId: fact.id });
    expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
    // Sealing again must fail.
    expect(() => graph.sealGoal({ goalId: goal.id, factId: fact.id })).toThrow(
      /already satisfied/i,
    );
  });

  it("completes a Task only when every Goal is satisfied", () => {
    const task = makeTask();
    const goals = graph.listGoals(task.id);
    expect(graph.getTask(task.id)?.status).toBe("active");

    const fact = graph.addFact({
      taskId: task.id,
      content: "判定: 已拿到 flag",
      path: `validation/${goals[0]!.id}`,
    })!;
    graph.sealGoal({ goalId: goals[0]!.id, factId: fact.id });

    // One of two Goals done: still active.
    expect(graph.getTask(task.id)?.status).toBe("active");

    const fact2 = graph.addFact({
      taskId: task.id,
      content: "判定: 已拿到 root",
      path: `validation/${goals[1]!.id}`,
    })!;
    graph.sealGoal({ goalId: goals[1]!.id, factId: fact2.id });

    expect(graph.getTask(task.id)?.status).toBe("finished");
  });

  it("keeps a Goal's sealing Possibility separate from its Fact", () => {
    const task = makeTask();
    const goals = graph.listGoals(task.id);
    const f1 = graph.addFact({ taskId: task.id, content: "f1", path: "a" })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "封口方向",
      from: [f1.id],
    });
    const sealingFact = graph.addFact({
      taskId: task.id,
      content: "判定: 达成",
      path: `validation/${goals[0]!.id}`,
    })!;
    graph.sealGoal({
      goalId: goals[0]!.id,
      factId: sealingFact.id,
      possibilityId: possibility.id,
    });
    const concluded = graph.getPossibility(possibility.id);
    expect(concluded?.toGoalId).toBe(goals[0]!.id);
    expect(concluded?.toFactId).toBeNull();
    expect(concluded?.concludedAt).toBeTruthy();
  });

  it("supports pending initial status and running -> finished transitions", () => {
    const project = graph.createProject("Lifecycle Project");
    const task = graph.createTask({
      projectId: project.id,
      title: "Queued task",
      origin: "queue",
      status: "pending",
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    expect(task.status).toBe("pending");

    graph.setTaskStatus(task.id, "running");
    expect(graph.getTask(task.id)?.status).toBe("running");

    const goal = graph.listGoals(task.id)[0]!;
    const fact = graph.addFact({
      taskId: task.id,
      content: "done",
      path: `validation/${goal.id}`,
    })!;
    graph.sealGoal({ goalId: goal.id, factId: fact.id });
    expect(graph.getTask(task.id)?.status).toBe("finished");
  });

  it("persists multiple target Facts on concludePossibility and preserves toFactId compatibility", () => {
    const task = makeTask();
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const p = graph.declarePossibility({
      taskId: task.id,
      description: "inspect endpoints",
      from: [origin.id],
      path: "recon",
    });

    const f1 = graph.addFact({ taskId: task.id, content: "endpoint /a", path: "recon" })!;
    const f2 = graph.addFact({ taskId: task.id, content: "endpoint /b", path: "recon" })!;
    const f3 = graph.addFact({ taskId: task.id, content: "endpoint /c", path: "recon" })!;

    const concluded = graph.concludePossibility({
      possibilityId: p.id,
      factIds: [f1.id, f2.id, f3.id, f2.id],
    });
    expect(concluded.toFactId).toBe(f1.id);

    const listed = graph.getGraph(task.id).possibilities.find((item) => item.id === p.id);
    expect(listed?.toFactId).toBe(f1.id);
    expect(listed?.targets).toEqual([f1.id, f2.id, f3.id]);
    expect(listed?.sources).toEqual([origin.id]);
  });

  it("anchors external Facts via addAnchoredFact without duplicating edges", () => {
    const task = makeTask();
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const f1 = graph.addAnchoredFact({
      taskId: task.id,
      content: "synced challenge meta",
      path: "challenge/1",
      origin: "external",
      edgeDescription: "同步平台题目信息",
      edgeCreator: "sync",
    })!;
    // Re-adding the same Fact should not create a second duplicate possibility.
    const f1Again = graph.addAnchoredFact({
      taskId: task.id,
      content: "synced challenge meta",
      path: "challenge/1",
      origin: "external",
      edgeDescription: "同步平台题目信息",
      edgeCreator: "sync",
    });
    expect(f1Again).toBeUndefined();

    const f2 = graph.addAnchoredFact({
      taskId: task.id,
      content: "derived external note",
      path: "recon/1",
      origin: "external",
      from: [f1.id],
      edgeDescription: "补充关联信息",
      edgeCreator: "operator",
    })!;

    const possibilities = graph.getGraph(task.id).possibilities;
    expect(
      possibilities.filter((p) => p.targets?.includes(f1.id) || p.toFactId === f1.id),
    ).toHaveLength(1);
    expect(
      possibilities.find((p) => p.targets?.includes(f1.id) || p.toFactId === f1.id)?.sources,
    ).toEqual([origin.id]);
    expect(
      possibilities.find((p) => p.targets?.includes(f2.id) || p.toFactId === f2.id)?.sources,
    ).toEqual([f1.id]);
  });

  it("scopes task external_id uniqueness per project and serializes concurrent project syncs", async () => {
    const p1 = graph.createProject("TSec v1 1116");
    const p2 = graph.createProject("TSec v1 1117");

    // Two distinct Projects can both hold Tasks bound to the same platform externalId.
    const t1 = graph.createTask({
      projectId: p1.id,
      title: "a-01",
      origin: "challenge a-01",
      externalId: "a-01",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const t2 = graph.createTask({
      projectId: p2.id,
      title: "a-01",
      origin: "challenge a-01",
      externalId: "a-01",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    expect(t1.externalId).toBe("a-01");
    expect(t2.externalId).toBe("a-01");
    expect(t1.id).not.toBe(t2.id);

    // Within the SAME Project, duplicate external_id is still rejected cleanly.
    expect(() =>
      graph.createTask({
        projectId: p1.id,
        title: "a-01-dup",
        origin: "dup",
        externalId: "a-01",
        goals: [{ description: "flag", checkerKind: "manual" }],
      }),
    ).toThrow(/UNIQUE constraint failed/);

    // Whitespace-only externalId normalizes to null and does not collide.
    const blankA = graph.createTask({
      projectId: p1.id,
      title: "manual-1",
      origin: "m1",
      externalId: "   ",
      goals: [],
    });
    const blankB = graph.createTask({
      projectId: p1.id,
      title: "manual-2",
      origin: "m2",
      externalId: "",
      goals: [],
    });
    expect(blankA.externalId).toBeNull();
    expect(blankB.externalId).toBeNull();

    // Concurrent syncPlatformTasks on the same new Project serialize cleanly without racing.
    const p3 = graph.createProject("TSec v1 Concurrent");
    const repos = createSqliteRepositories(db);
    const plugin = {
      name: "tsec-mock",
      fetchTasks: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return [
          {
            externalId: "a-01",
            title: "a-01",
            origin: "challenge a-01",
            goals: [{ description: "flag", checkerKind: "manual" as const }],
            assets: [],
          },
        ];
      },
    };
    const [syncA, syncB] = await Promise.all([
      syncPlatformTasks(graph, repos, p3.id, plugin),
      syncPlatformTasks(graph, repos, p3.id, plugin),
    ]);
    expect(syncA.created + syncB.created).toBe(1);
    expect(graph.listTasks(p3.id)).toHaveLength(1);
  });

  it("upgrades legacy v10 global idx_tasks_external_id databases to per-project v11", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-mig-v11-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (let i = 0; i < 10; i++) {
        legacy.exec(MIGRATIONS[i]!);
      }
      legacy.prepare("INSERT INTO _meta (key, value) VALUES ('schema_version', '10')").run();
      legacy
        .prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
        .run("prj_old", "Old", "2026-11-16T00:00:00Z");
      legacy
        .prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
        .run("prj_new", "New", "2026-11-17T00:00:00Z");
      legacy
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at, external_id, meta) VALUES (?, ?, ?, 'active', ?, ?, '{}')",
        )
        .run("task_1", "prj_old", "b-01", "2026-11-16T00:00:00Z", "b-01");
      // Confirm legacy v10 index blocks inserting same external_id in prj_new.
      expect(() =>
        legacy
          .prepare(
            "INSERT INTO tasks (id, project_id, title, status, created_at, external_id, meta) VALUES (?, ?, ?, 'active', ?, ?, '{}')",
          )
          .run("task_fail", "prj_new", "b-01", "2026-11-17T00:00:00Z", "b-01"),
      ).toThrow(/UNIQUE constraint failed: tasks\.external_id/);
      legacy.close();

      // Opening with Database applies v11 migration automatically.
      const upgradedDb = new Database(dbPath);
      try {
        const versionRow = upgradedDb.get<{ value: string }>(
          "SELECT value FROM _meta WHERE key = 'schema_version'",
        );
        expect(Number(versionRow?.value)).toBe(SCHEMA_VERSION);

        const upgradedGraph = new GraphService(createSqliteRepositories(upgradedDb));
        const tNew = upgradedGraph.createTask({
          projectId: "prj_new",
          title: "b-01",
          origin: "challenge b-01",
          externalId: "b-01",
          goals: [],
        });
        expect(tNew.externalId).toBe("b-01");
      } finally {
        upgradedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes and persists asset banner metadata including HTTP <title> extraction", () => {
    expect(extractHttpTitle("<html><head><title>\n  Admin &amp; Ops\n</title></head></html>")).toBe(
      "Admin & Ops",
    );
    expect(extractHttpTitle("SSH-2.0-OpenSSH_8.9p1")).toBeUndefined();
    expect(normalizeAssetBanner("<title>ComfyUI &#x27;Web&#x27;</title>")).toBe("ComfyUI 'Web'");
    expect(normalizeAssetBanner("  220-FTP Ready\r\n  220 Welcome  ")).toBe(
      "220-FTP Ready 220 Welcome",
    );

    const project = graph.createProject("Banner Project");
    const httpAsset = graph.createAsset({
      projectId: project.id,
      kind: "url",
      name: "http://10.0.0.5:8080",
      product: "nginx",
      version: "1.24.0",
      banner: "<html><head><title>  Welcome to nginx! &amp; Demo  </title></head></html>",
    });
    expect(httpAsset.meta).toEqual({
      product: "nginx",
      version: "1.24.0",
      banner: "Welcome to nginx! & Demo",
    });

    // Clearing banner with null or empty string removes it without touching product/version.
    const cleared = graph.updateAsset(httpAsset.id, { banner: null });
    expect(cleared.meta).toEqual({ product: "nginx", version: "1.24.0" });

    const withTcpBanner = graph.updateAsset(httpAsset.id, {
      meta: { ...cleared.meta, banner: "SSH-2.0-OpenSSH_8.9p1\n" },
    });
    expect(withTcpBanner.meta.banner).toBe("SSH-2.0-OpenSSH_8.9p1");
  });

  it("links progressive facts via basedOn causal-link edges without duplicating edges", async () => {
    const task = makeTask();
    const resolveAsset = (name: string) =>
      graph.createAsset({ projectId: task.projectId, taskId: task.id, kind: "host", name });

    const first = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_1",
      content: "LFI 确认：/services.php?lang= 存在包含",
      path: "vuln/lfi",
      resolveAsset,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_1",
      content: "LFI 已可利用：....// 读取 /etc/passwd",
      path: "vuln/lfi",
      basedOn: [first.fact.id.slice(0, 8)],
      resolveAsset,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const third = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_2",
      content: "通过 LFI 读取 /challenge/flag1.txt",
      path: "exploit/lfi",
      basedOn: [second.fact.id.slice(0, 8)],
      resolveAsset,
    });
    expect(third.ok).toBe(true);
    if (!third.ok) return;

    // Duplicate causal link from the same prerequisite is ignored.
    expect(
      graph.linkFactsCausal({
        taskId: task.id,
        from: [second.fact.id],
        toFactId: third.fact.id,
        path: "exploit/lfi",
      }),
    ).toBeUndefined();

    const fullGraph = graph.getGraph(task.id);
    const causalEdges = fullGraph.possibilities.filter((p) => p.creator === "causal-link");
    expect(causalEdges).toHaveLength(2);
    expect(causalEdges[0]?.sources).toEqual([first.fact.id]);
    expect(causalEdges[0]?.targets).toEqual([second.fact.id]);
    expect(causalEdges[1]?.sources).toEqual([second.fact.id]);
    expect(causalEdges[1]?.targets).toEqual([third.fact.id]);
  });

  it("lists newly created projects first (newest at top)", () => {
    const older = graph.createProject("Older Project");
    const newer = graph.createProject("Newer Project");

    const projects = graph.listProjects();
    expect(projects.map((p) => p.id)).toEqual([newer.id, older.id]);
  });
});
