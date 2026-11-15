import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Database } from "../db/database.ts";
import { MIGRATIONS } from "../db/schema.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { computeFactId } from "../ids.ts";
import { computeDelta, computeScope } from "../context/context.ts";
import { recordContainerAddresses, syncPlatformTasks } from "../plugins/sync.ts";
import type { InputPlugin } from "../plugins/types.ts";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";

interface MockPromptCtx {
  aborted: Promise<void>;
  isAborted: () => boolean;
  messages: unknown[];
  sessionTools: string[] | undefined;
}

let runPromptHook:
  | ((customTools: ToolDefinition[], prompt: string, ctx: MockPromptCtx) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
  return {
    createSubagentSession: vi.fn(
      async (options: { customTools?: ToolDefinition[]; tools?: string[] }) => {
        const customTools = options.customTools ?? [];
        const sessionMessages: unknown[] = [];
        let text = "";
        let abortedFlag = false;
        let resolveAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        const handle: AgentSessionHandle = {
          session: {
            messages: sessionMessages,
            subscribe: () => () => {},
            prompt: async () => {},
            dispose: () => {},
            abort: async () => {
              abortedFlag = true;
              resolveAbort?.();
            },
            getLastAssistantText: () => text,
          } as unknown as AgentSessionHandle["session"],
          lastText: () => text,
          abort: async () => {
            abortedFlag = true;
            resolveAbort?.();
          },
          dispose: () => {},
        };
        (
          handle as AgentSessionHandle & {
            __tools?: ToolDefinition[];
            __setText?: (t: string) => void;
            __ctx?: MockPromptCtx;
          }
        ).__tools = customTools;
        (handle as AgentSessionHandle & { __setText?: (t: string) => void }).__setText = (
          t: string,
        ) => {
          text = t;
        };
        (handle as AgentSessionHandle & { __ctx?: MockPromptCtx }).__ctx = {
          aborted,
          isAborted: () => abortedFlag,
          messages: sessionMessages,
          sessionTools: options.tools,
        };
        return handle;
      },
    ),
    runPrompt: vi.fn(async (handle: AgentSessionHandle, prompt: string) => {
      const ext = handle as AgentSessionHandle & {
        __tools?: ToolDefinition[];
        __setText?: (t: string) => void;
        __ctx?: MockPromptCtx;
      };
      const out = runPromptHook
        ? await runPromptHook(
            ext.__tools ?? [],
            prompt,
            ext.__ctx ?? {
              aborted: new Promise(() => {}),
              isAborted: () => false,
              messages: [],
              sessionTools: undefined,
            },
          )
        : "{}";
      ext.__setText?.(out);
      return out;
    }),
  };
});

function nonReservedFacts(facts: ReturnType<GraphService["listFacts"]>) {
  return facts.filter((f) => f.path !== "__origin__" && f.path !== "__goal__");
}

function connectedFactIds(graph: ReturnType<GraphService["getGraph"]>) {
  const connected = new Set<string>();
  for (const p of graph.possibilities) {
    for (const s of p.sources ?? []) connected.add(s);
    if (p.toFactId) connected.add(p.toFactId);
    for (const t of p.targets ?? []) connected.add(t);
  }
  return connected;
}

describe("causal graph connectivity & multi-target integration", () => {
  afterEach(() => {
    runPromptHook = undefined;
  });

  it("migrates v6 databases to v7 and backfills possibility_targets from to_fact_id", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-mig-v7-"));
    try {
      const dbPath = join(tempDir, "v6.db");
      const raw = new DatabaseSync(dbPath);
      raw.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (const sql of MIGRATIONS.slice(0, 6)) {
        raw.exec(sql);
      }
      raw.prepare("INSERT INTO _meta (key, value) VALUES ('schema_version', '6')").run();
      raw
        .prepare("INSERT INTO projects (id, title, created_at) VALUES ('p1', 'Proj', '2026-01-01')")
        .run();
      raw
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at) VALUES ('t1', 'p1', 'Task', 'active', '2026-01-01')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at) VALUES ('t_legacy', 'p1', 'Legacy Completed', 'completed', '2026-01-01')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO facts (id, task_id, content, path, origin, created_at, seq) VALUES ('f0', 't1', 'origin', '__origin__', 'external', '2026-01-01', 1)",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO facts (id, task_id, content, path, origin, created_at, seq) VALUES ('f1', 't1', 'found port 80', 'recon', 'agent', '2026-01-01', 2)",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO possibilities (id, task_id, description, creator, to_fact_id, path, created_at, concluded_at, seq) VALUES ('pos1', 't1', 'scan ports', 'planner', 'f1', 'recon', '2026-01-01', '2026-01-01', 1)",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO possibility_sources (possibility_id, fact_id, task_id) VALUES ('pos1', 'f0', 't1')",
        )
        .run();
      raw.close();

      const upgraded = new Database(dbPath);
      const repos = createSqliteRepositories(upgraded);
      const graph = new GraphService(repos);
      const taskGraph = graph.getGraph("t1");
      const pos = taskGraph.possibilities.find((p) => p.id === "pos1");
      expect(pos?.toFactId).toBe("f1");
      expect(pos?.targets).toEqual(["f1"]);
      expect(repos.possibilities.listTargets("pos1")).toEqual(["f1"]);
      expect(repos.possibilities.listConcluding("f1").map((p) => p.id)).toContain("pos1");
      expect(graph.getTask("t_legacy")?.status).toBe("finished");
      upgraded.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("concludes explored Possibility before sealing Goal on multi-fact submit_result success, leaving 0 isolated Facts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-pass-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "ctf-submit",
        async verify({ candidate }) {
          return candidate === "flag{multi_123}"
            ? { passed: true, reason: "flag 校验通过" }
            : { passed: false, reason: "flag 错误" };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        agentModel: "mock/model",
        log: () => {},
      });

      const project = graph.createProject("P");
      const task = graph.createTask({
        projectId: project.id,
        title: "SQLi",
        origin: "http://target",
        goals: [
          { description: "拿到 flag", checkerKind: "programmatic", checkerName: "ctf-submit" },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p = graph.declarePossibility({
        taskId: task.id,
        description: "探测注入并获取 flag",
        from: [origin.id],
        path: "exploit/sqli",
      });
      const pWithSources = graph.listPossibilities(task.id).find((item) => item.id === p.id)!;

      runPromptHook = async (customTools) => {
        const submitTool = customTools.find((t) => t.name === "submit_result")!;
        await (
          submitTool.execute as unknown as (
            id: string,
            args: { goal_id: string; result: string; detail?: string },
          ) => Promise<unknown>
        )("call_1", {
          goal_id: goal.id,
          result: "flag{multi_123}",
          detail: "union select dumped users.flag",
        });

        return JSON.stringify({
          facts: [
            { content: "parameter id is vulnerable to UNION SQLi", path: "exploit/sqli" },
            { content: "users table contains flag column", path: "exploit/sqli" },
            { content: "extracted flag{multi_123}", path: "exploit/sqli" },
          ],
          possibilities: [],
        });
      };

      const res = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pWithSources,
      });

      expect(res.committed).toHaveLength(3);
      expect(res.claimedGoalIds).toEqual([goal.id]);

      const updatedGoal = graph.getGoal(goal.id)!;
      expect(updatedGoal.satisfied).toBe(true);
      expect(updatedGoal.satisfiedByFactId).toBeTruthy();

      const taskGraph = graph.getGraph(task.id);
      const concludedExplore = taskGraph.possibilities.find((item) => item.id === p.id)!;
      expect(concludedExplore.toGoalId).toBeNull();
      expect(concludedExplore.toFactId).toBe(res.committed[0]!.id);
      expect(concludedExplore.targets).toEqual(res.committed.map((f) => f.id));

      // Checker judgment Fact is linked back to committed evidence Facts.
      const judgmentFactId = updatedGoal.satisfiedByFactId!;
      const judgmentEdges = taskGraph.possibilities.filter(
        (item) => item.toFactId === judgmentFactId || item.targets?.includes(judgmentFactId),
      );
      expect(judgmentEdges.length).toBeGreaterThanOrEqual(1);
      expect(judgmentEdges.some((item) => (item.sources?.length ?? 0) > 0)).toBe(true);

      // Every non-reserved Fact (including committed[1], committed[2], and validation judgment) is connected.
      const connected = connectedFactIds(taskGraph);
      for (const fact of nonReservedFacts(taskGraph.facts)) {
        expect(connected.has(fact.id)).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("links failed submit_result judgment Facts back to discovered evidence", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-fail-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "ctf-submit",
        async verify() {
          return { passed: false, reason: "flag 无效" };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        agentModel: "mock/model",
        log: () => {},
      });

      const project = graph.createProject("P");
      const task = graph.createTask({
        projectId: project.id,
        title: "Rev",
        origin: "binary",
        goals: [
          { description: "拿到 flag", checkerKind: "programmatic", checkerName: "ctf-submit" },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p = graph.declarePossibility({
        taskId: task.id,
        description: "尝试逆向字符串提取",
        from: [origin.id],
        path: "rev/strings",
      });
      const pWithSources = graph.listPossibilities(task.id).find((item) => item.id === p.id)!;

      runPromptHook = async (customTools) => {
        const submitTool = customTools.find((t) => t.name === "submit_result")!;
        await (
          submitTool.execute as unknown as (
            id: string,
            args: { goal_id: string; result: string },
          ) => Promise<unknown>
        )("call_fail", {
          goal_id: goal.id,
          result: "flag{fake_decoy}",
        });

        return JSON.stringify({
          facts: [
            { content: "found decoy string flag{fake_decoy}", path: "rev/strings" },
            { content: "real decrypt routine sits at 0x401200", path: "rev/asm" },
          ],
          possibilities: [],
        });
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: pWithSources,
      });

      expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
      const taskGraph = graph.getGraph(task.id);
      const judgmentFact = taskGraph.facts.find((f) => f.path === `validation/${goal.id}`);
      expect(judgmentFact).toBeDefined();

      const incomingToJudgment = repos.possibilities.listConcluding(judgmentFact!.id);
      expect(incomingToJudgment.length).toBeGreaterThanOrEqual(1);
      expect(repos.possibilities.listSources(incomingToJudgment[0]!.id).length).toBeGreaterThan(0);

      const connected = connectedFactIds(taskGraph);
      for (const fact of nonReservedFacts(taskGraph.facts)) {
        expect(connected.has(fact.id)).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("traces computeScope and computeDelta backward through 2nd/3rd targets of a multi-target Possibility", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "seed",
      goals: [{ description: "G", checkerKind: "manual" }],
    });

    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const rootEvidence = graph.addAnchoredFact({
      taskId: task.id,
      content: "open port 8080 discovered",
      path: "recon",
      from: [origin.id],
    })!;

    const multi = graph.declarePossibility({
      taskId: task.id,
      description: "fingerprint web endpoints",
      from: [rootEvidence.id],
      path: "recon/web",
    });
    const f1 = graph.addFact({ taskId: task.id, content: "path /login", path: "recon/web" })!;
    const f2 = graph.addFact({ taskId: task.id, content: "path /upload", path: "recon/web" })!;
    const f3 = graph.addFact({ taskId: task.id, content: "path /debug", path: "recon/web" })!;
    graph.concludePossibility({
      possibilityId: multi.id,
      factIds: [f1.id, f2.id, f3.id],
    });

    const followUp = graph.declarePossibility({
      taskId: task.id,
      description: "inspect debug console",
      from: [f3.id],
      path: "recon/web",
    });

    const scope = computeScope(repos, task.id, followUp);
    const scopeIds = new Set([...scope.direct, ...scope.ancestors].map((f) => f.id));
    expect(scopeIds.has(f3.id)).toBe(true);
    expect(scopeIds.has(rootEvidence.id)).toBe(true);

    const delta = computeDelta(repos, followUp, []);
    expect(delta.map((f) => f.id)).toContain(f3.id);
    expect(delta.map((f) => f.id)).toContain(rootEvidence.id);
  });

  it("anchors synced platform Facts and container addresses without duplicating on re-sync", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("PlatformProj");

    const plugin: InputPlugin = {
      name: "mock-platform",
      async fetchTasks() {
        return [
          {
            externalId: "web-01",
            title: "Web 01",
            origin: "CTF web-01",
            goals: [{ description: "get flag", checkerKind: "manual" }],
            assets: [],
          },
        ];
      },
      async discoverAssets(spec) {
        return {
          assets: [{ kind: "host", name: "10.0.0.8:80", meta: { unique_code: spec.externalId } }],
          facts: [
            {
              content: "题目 web-01：难度 easy，关卡 1，满分 100，共 1 个 flag",
              path: "challenge/web-01",
              origin: "external",
            },
            {
              content: "靶场容器已就绪，入口地址 10.0.0.8:80",
              path: "recon/web-01",
              asset: "10.0.0.8:80",
              origin: "external",
            },
          ],
        };
      },
    };

    const first = await syncPlatformTasks(graph, repos, project.id, plugin);
    expect(first.created).toBe(1);
    expect(first.factsAdded).toBe(2);

    const task = graph.listTasks(project.id)[0]!;
    const recAgain = recordContainerAddresses(graph, repos, task, ["10.0.0.8:80"]);
    expect(recAgain.factsAdded).toBe(0);

    const second = await syncPlatformTasks(graph, repos, project.id, plugin);
    expect(second.created).toBe(0);
    expect(second.factsAdded).toBe(0);

    const recExtra = recordContainerAddresses(graph, repos, task, ["10.0.0.8:8081"]);
    expect(recExtra.factsAdded).toBe(1);

    const taskGraph = graph.getGraph(task.id);
    const connected = connectedFactIds(taskGraph);
    for (const fact of nonReservedFacts(taskGraph.facts)) {
      expect(connected.has(fact.id)).toBe(true);
    }
  });

  it("stops sibling and queued subagents immediately on goal pass and triggers resource reclamation", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-stop-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "flag-check",
        async verify(ctx) {
          return {
            passed: ctx.result === "flag{win}",
            reason: ctx.result === "flag{win}" ? "flag verified" : "wrong",
          };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);

      const reclaimedTaskIds: string[] = [];
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        concurrency: {
          maxConcurrentSubagents: 2,
          maxConcurrentPerTask: 2,
          maxConcurrentPerProvider: 2,
        },
        timeoutMs: 30_000,
        goalWrapUpGraceMs: 5_000,
        onAllGoalsPassed: (tid) => {
          reclaimedTaskIds.push(tid);
        },
        log: () => undefined,
      });

      const project = graph.createProject("Stop Test");
      const task = graph.createTask({
        projectId: project.id,
        title: "Race Challenge",
        origin: "ctf",
        goals: [
          { description: "get flag", checkerKind: "programmatic", checkerName: "flag-check" },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const originFact = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      const pWinner = graph.declarePossibility({
        taskId: task.id,
        description: "winner path",
        from: [originFact.id],
        path: "web/win",
      });
      const pSibling = graph.declarePossibility({
        taskId: task.id,
        description: "slow sibling path",
        from: [originFact.id],
        path: "web/slow",
      });
      const pQueued = graph.declarePossibility({
        taskId: task.id,
        description: "queued waiter path",
        from: [originFact.id],
        path: "web/queued",
      });

      let siblingAborted = false;
      let winnerToolReply = "";
      let releaseSiblingGate!: () => void;
      const siblingEntered = new Promise<void>((resolve) => {
        releaseSiblingGate = resolve;
      });

      runPromptHook = async (tools, prompt, ctx) => {
        if (prompt.includes("slow sibling path")) {
          releaseSiblingGate();
          await ctx.aborted;
          siblingAborted = ctx.isAborted();
          return JSON.stringify({
            facts: [{ content: "stale partial", path: "web/slow" }],
            possibilities: [],
          });
        }
        // Winner waits until sibling is actively inside its session before winning.
        await siblingEntered;
        const submit = tools.find((tool) => tool.name === "submit_result")!;
        const res = await submit.execute(
          "call-win",
          { goal_id: goal.id, result: "flag{win}" },
          undefined,
          undefined,
          undefined as never,
        );
        winnerToolReply = (res.content[0] as { text: string }).text;
        return JSON.stringify({
          facts: [{ content: "Exploit succeeded: flag{win}", path: "web/win" }],
          possibilities: [],
        });
      };

      const d1 = orchestrator.dispatch({
        taskId: task.id,
        possibility: pWinner,
        agentKey: "agent-win",
      });
      const d2 = orchestrator.dispatch({
        taskId: task.id,
        possibility: pSibling,
        agentKey: "agent-sibling",
      });
      await siblingEntered;
      // Third dispatch blocks in ConcurrencyLimiter while d1 and d2 hold the 2 slots.
      const d3 = orchestrator.dispatch({
        taskId: task.id,
        possibility: pQueued,
        agentKey: "agent-queued",
      });

      const [r1, r2, r3] = await Promise.all([d1, d2, d3]);

      expect(winnerToolReply).toContain("立即停止继续探测");
      expect(reclaimedTaskIds).toEqual([task.id]);
      expect(siblingAborted).toBe(true);
      expect(r1.claimedGoalIds).toEqual([goal.id]);
      expect(r1.committed.some((f) => f.content.includes("flag{win}"))).toBe(true);
      expect(r2.timedOut).toBe(false);
      expect(r2.committed).toHaveLength(0);
      expect(r3.timedOut).toBe(false);
      expect(r3.error).toBeUndefined();

      expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("finished");
      expect(graph.getPossibility(pSibling.id)?.owner).toBeNull();
      expect(graph.getPossibility(pSibling.id)?.toFactId).toBeNull();
      expect(graph.getPossibility(pSibling.id)?.toGoalId).toBeNull();
      expect(graph.getPossibility(pQueued.id)?.owner).toBeNull();
      expect(graph.getPossibility(pQueued.id)?.toFactId).toBeNull();

      const siblingRun = repos.agentRuns.get("agent-sibling");
      expect(siblingRun?.status).toBe("completed");
      expect(siblingRun?.error).toBeNull();
      // Queued waiter never spawned an agent session.
      expect(repos.agentRuns.get("agent-queued")).toBeUndefined();
      expect(orchestrator.concurrency.stats().global).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("forces exit via goalWrapUpGraceMs without dropping passed verdicts and handles task_stopped", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-grace-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "flag-check",
        async verify(ctx) {
          return { passed: ctx.result === "flag{grace}", reason: "verified" };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 30_000,
        goalWrapUpGraceMs: 30,
        log: () => undefined,
      });

      const project = graph.createProject("Grace Test");
      const task1 = graph.createTask({
        projectId: project.id,
        title: "Lingering Winner",
        origin: "ctf",
        goals: [
          { description: "get flag", checkerKind: "programmatic", checkerName: "flag-check" },
        ],
      });
      const g1 = graph.listGoals(task1.id)[0]!;
      const o1 = graph.listFacts(task1.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task1.id,
        description: "lingering win",
        from: [o1.id],
        path: "pwn",
      });

      runPromptHook = async (tools) => {
        const submit = tools.find((tool) => tool.name === "submit_result")!;
        await submit.execute(
          "call-grace",
          { goal_id: g1.id, result: "flag{grace}" },
          undefined,
          undefined,
          undefined as never,
        );
        // Simulate an LLM refusing to wrap up on its own.
        return await new Promise<string>(() => {});
      };

      const res1 = await orchestrator.dispatch({
        taskId: task1.id,
        possibility: p1,
        agentKey: "agent-grace",
      });
      expect(res1.timedOut).toBe(false);
      expect(res1.claimedGoalIds).toEqual([g1.id]);
      expect(graph.getGoal(g1.id)?.satisfied).toBe(true);
      expect(repos.agentRuns.get("agent-grace")?.status).toBe("completed");
      expect(orchestrator.concurrency.stats().global).toBe(0);

      // Verify explicit task_stopped aborts running subagents cleanly with failed status.
      const task2 = graph.createTask({
        projectId: project.id,
        title: "Manual Stop",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const o2 = graph.listFacts(task2.id).find((f) => f.path === "__origin__")!;
      const p2 = graph.declarePossibility({
        taskId: task2.id,
        description: "stop target",
        from: [o2.id],
        path: "web",
      });

      let signalReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        signalReady = resolve;
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        signalReady();
        await ctx.aborted;
        return "{}";
      };

      const pendingStop = orchestrator.dispatch({
        taskId: task2.id,
        possibility: p2,
        agentKey: "agent-stopped",
      });
      await ready;
      graph.setTaskStatus(task2.id, "stopped");
      const stoppedCount = orchestrator.stopTaskAgents(task2.id, "task_stopped");
      expect(stoppedCount).toBe(1);

      const res2 = await pendingStop;
      expect(res2.error).toBe("任务已停止");
      expect(graph.getPossibility(p2.id)?.owner).toBeNull();
      expect(graph.getPossibility(p2.id)?.toFactId).toBeNull();
      expect(graph.getPossibility(p2.id)?.toGoalId).toBeNull();
      const stoppedRun = repos.agentRuns.get("agent-stopped");
      expect(stoppedRun?.status).toBe("failed");
      expect(stoppedRun?.error).toBe("任务已停止");
      expect(orchestrator.concurrency.stats().global).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("summarizes verified findings into Facts after timeout and supervisor interruption", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-timeout-summary-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 40,
        summaryTimeoutMs: 1_000,
        log: () => undefined,
      });

      const project = graph.createProject("Timeout Summary");
      const task = graph.createTask({
        projectId: project.id,
        title: "Interrupted Recon",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      // 1) Timeout with verified intermediate tool outputs + progress log -> summarizes into Fact + follow-up Possibility.
      const pTimeout = graph.declarePossibility({
        taskId: task.id,
        description: "深度扫描目标端口",
        from: [origin.id],
        path: "recon/web",
      });

      const discoveredContent = "目标 8080 端口开放且存在 /admin 管理后台";
      const expectedFactId = computeFactId(task.id, discoveredContent);
      const observedPrompts: string[] = [];
      const observedTools: Array<string[] | undefined> = [];

      runPromptHook = async (customTools, prompt, ctx) => {
        observedPrompts.push(prompt);
        observedTools.push(ctx.sessionTools);

        // First call is exploration (has tools); second call is post-timeout summarization (tools: []).
        if (ctx.sessionTools === undefined) {
          const progressTool = customTools.find((tool) => tool.name === "record_progress")!;
          await progressTool.execute(
            "prog-1",
            {
              phase: "recon/web",
              goal: "确认 Web 端口",
              evidence: ["curl -i :8080/admin"],
              next: "检查弱口令",
            },
            undefined,
            undefined,
            undefined as never,
          );
          ctx.messages.push(
            {
              role: "user",
              timestamp: 1,
              content: [{ type: "text", text: prompt }],
            },
            {
              role: "assistant",
              timestamp: 2,
              content: [
                {
                  type: "toolCall",
                  id: "tc-1",
                  name: "bash",
                  arguments: { command: "curl -i http://target:8080/admin" },
                },
              ],
            },
            {
              role: "toolResult",
              timestamp: 3,
              toolCallId: "tc-1",
              toolName: "bash",
              content: [{ type: "text", text: "HTTP/1.1 200 OK\nAdmin Login" }],
            },
          );
          await ctx.aborted;
          return "";
        }

        // Summarization session runs with tools: [] and includes the tool output + progress.
        expect(prompt).toContain("HTTP/1.1 200 OK");
        expect(prompt).toContain("确认 Web 端口");
        ctx.messages.push(
          { role: "user", timestamp: 4, content: [{ type: "text", text: prompt }] },
          {
            role: "assistant",
            timestamp: 5,
            content: [{ type: "text", text: '{"facts":[]}' }],
            usage: { input: 200, output: 60 },
          },
        );
        return JSON.stringify({
          facts: [{ content: discoveredContent, path: "recon/web" }],
          possibilities: [
            {
              from: [expectedFactId.slice(0, 8)],
              description: "测试 /admin 管理后台弱口令与未授权",
              path: "vuln/admin",
            },
          ],
        });
      };

      const resTimeout = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pTimeout,
        agentKey: "agent-timeout-rich",
      });

      expect(resTimeout.timedOut).toBe(true);
      expect(resTimeout.committed).toHaveLength(1);
      expect(resTimeout.committed[0]?.id).toBe(expectedFactId);
      expect(resTimeout.newPossibilities).toHaveLength(1);
      expect(resTimeout.newPossibilities[0]?.description).toBe(
        "测试 /admin 管理后台弱口令与未授权",
      );
      expect(observedTools).toEqual([undefined, []]);
      expect(observedPrompts).toHaveLength(2);

      // Causal edges link pTimeout -> salvaged Fact, leaving zero orphan facts.
      const storedPTimeout = graph.getPossibility(pTimeout.id);
      expect(storedPTimeout?.toFactId).toBe(expectedFactId);
      expect(storedPTimeout?.concludedAt).not.toBeNull();
      expect(storedPTimeout?.owner).toBe("agent-timeout-rich");
      const unclaimedIds = graph.listUnclaimedPossibilities(task.id).map((p) => p.id);
      expect(unclaimedIds).not.toContain(pTimeout.id);
      expect(unclaimedIds).toContain(resTimeout.newPossibilities[0]!.id);
      const connected = connectedFactIds(graph.getGraph(task.id));
      expect(connected.has(expectedFactId)).toBe(true);

      const timeoutRun = repos.agentRuns.get("agent-timeout-rich");
      expect(timeoutRun?.status).toBe("timeout");
      expect(timeoutRun?.error).toBe("timeout");
      expect(timeoutRun?.factIds).toEqual([expectedFactId]);
      expect(timeoutRun?.spawnedPossibilityIds).toEqual([resTimeout.newPossibilities[0]!.id]);
      expect(timeoutRun?.messages.some((m) => m.usage?.output === 60)).toBe(true);

      // Next-round agent sees the salvaged Fact in delta/scope context.
      const followUpPos = resTimeout.newPossibilities[0]!;
      const nextContext = computeDelta({
        repos,
        taskId: task.id,
        possibility: graph.listPossibilities(task.id).find((p) => p.id === followUpPos.id)!,
        agentKey: "agent-next-round",
      });
      expect(nextContext.delta.some((f) => f.id === expectedFactId)).toBe(true);

      // 2) Supervisor interruption (supervisor_stalled) with intermediate evidence also summarizes Facts.
      const longOrchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 30_000,
        summaryTimeoutMs: 1_000,
        log: () => undefined,
      });
      const pStalled = graph.declarePossibility({
        taskId: task.id,
        description: "探测 API 文档",
        from: [origin.id],
        path: "recon/api",
      });
      let notifyStalledReady!: () => void;
      const stalledReady = new Promise<void>((resolve) => {
        notifyStalledReady = resolve;
      });
      const stalledFactContent = "存在未鉴权 /swagger.json 接口文档";

      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          ctx.messages.push(
            { role: "user", timestamp: 10, content: [{ type: "text", text: "explore" }] },
            {
              role: "toolResult",
              timestamp: 11,
              toolCallId: "tc-2",
              toolName: "bash",
              content: [{ type: "text", text: '{"swagger":"2.0","paths":{"/internal/flag":{}}}' }],
            },
          );
          notifyStalledReady();
          await ctx.aborted;
          return "";
        }
        return JSON.stringify({
          facts: [{ content: stalledFactContent, path: "recon/api" }],
          possibilities: [],
        });
      };

      const stalledDispatch = longOrchestrator.dispatch({
        taskId: task.id,
        possibility: pStalled,
        agentKey: "agent-stalled-rich",
      });
      await stalledReady;
      expect(
        longOrchestrator.stopSubagent(task.id, "agent-stalled-rich", "supervisor_stalled"),
      ).toBe(true);
      const resStalled = await stalledDispatch;
      expect(resStalled.error).toContain("停滞");
      expect(resStalled.committed.map((f) => f.content)).toEqual([stalledFactContent]);
      const stalledRun = repos.agentRuns.get("agent-stalled-rich");
      expect(stalledRun?.status).toBe("failed");
      expect(stalledRun?.factIds).toEqual([resStalled.committed[0]!.id]);
      expect(graph.getPossibility(pStalled.id)?.toFactId).toBe(resStalled.committed[0]!.id);

      // 3) Empty timeout (no tool calls, no progress, no trailing output) skips summary LLM call and releases cleanly.
      let callCount = 0;
      const pEmpty = graph.declarePossibility({
        taskId: task.id,
        description: "空转超时测试",
        from: [origin.id],
        path: "recon/empty",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        callCount += 1;
        await ctx.aborted;
        return "";
      };
      const resEmpty = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pEmpty,
        agentKey: "agent-timeout-empty",
      });
      expect(resEmpty.timedOut).toBe(true);
      expect(resEmpty.committed).toHaveLength(0);
      expect(callCount).toBe(1);
      expect(graph.getPossibility(pEmpty.id)?.owner).toBeNull();
      expect(graph.getPossibility(pEmpty.id)?.toFactId).toBeNull();

      // 4) Summary timeout/error falls back safely without crashing dispatch or locking the Possibility.
      const failingSummaryOrch = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 30,
        summaryTimeoutMs: 30,
        log: () => undefined,
      });
      const pSummaryTimeout = graph.declarePossibility({
        taskId: task.id,
        description: "总结自身超时兜底",
        from: [origin.id],
        path: "recon/fallback",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          ctx.messages.push({
            role: "toolResult",
            timestamp: 20,
            toolName: "bash",
            content: [{ type: "text", text: "partial output" }],
          });
          await ctx.aborted;
          return "";
        }
        // Summary session hangs beyond summaryTimeoutMs until aborted.
        await ctx.aborted;
        return "";
      };
      const resFallback = await failingSummaryOrch.dispatch({
        taskId: task.id,
        possibility: pSummaryTimeout,
        agentKey: "agent-summary-timeout",
      });
      expect(resFallback.timedOut).toBe(true);
      expect(resFallback.committed).toHaveLength(0);
      expect(graph.getPossibility(pSummaryTimeout.id)?.owner).toBeNull();
      expect(graph.getPossibility(pSummaryTimeout.id)?.toFactId).toBeNull();
      expect(repos.agentRuns.get("agent-summary-timeout")?.status).toBe("timeout");
      expect(failingSummaryOrch.concurrency.stats().global).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
