import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { DockerSandboxManager } from "../agent/docker-sandbox.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { computeFactId } from "../ids.ts";
import { computeDelta, computeScope } from "../context/context.ts";
import {
  markContainerAssetsStopped,
  recordContainerAddresses,
  syncPlatformTasks,
} from "../plugins/sync.ts";
import { createPluginRegistry, type InputPlugin } from "../plugins/types.ts";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";

interface MockPromptCtx {
  aborted: Promise<void>;
  isAborted: () => boolean;
  messages: unknown[];
  sessionTools: string[] | undefined;
  emitEvent?: (event: unknown) => void;
  steeredMessages?: string[];
  model?: string;
  thinkingLevel?: string;
}

let runPromptHook:
  | ((customTools: ToolDefinition[], prompt: string, ctx: MockPromptCtx) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
  const runPromptFn = vi.fn(async (handle: AgentSessionHandle, prompt: string) => {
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
  });

  return {
    createSubagentSession: vi.fn(
      async (options: {
        customTools?: ToolDefinition[];
        tools?: string[];
        model?: string;
        thinkingLevel?: string;
        sandbox?: { docker?: unknown; isolationLayer?: string; allowHostSandbox?: boolean };
      }) => {
        const customTools = options.customTools ?? [];
        const sessionMessages: unknown[] = [];
        const listeners = new Set<(event: unknown) => void>();
        const steeredMessages: string[] = [];
        let text = "";
        let abortedFlag = false;
        let resolveAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        const handle: AgentSessionHandle = {
          session: {
            messages: sessionMessages,
            subscribe: (fn: (event: unknown) => void) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            steer: async (msg: string) => {
              steeredMessages.push(msg);
            },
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
          emitEvent: (event: unknown) => {
            for (const listener of listeners) {
              listener(event);
            }
          },
          steeredMessages,
          model: options.model,
          thinkingLevel: options.thinkingLevel,
        };
        return handle;
      },
    ),
    runPrompt: runPromptFn,
    isAbortError: (error: unknown) =>
      Boolean(
        error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError",
      ),
    runAbortablePrompt: vi.fn(
      async (handle: AgentSessionHandle, prompt: string, signal?: AbortSignal) => {
        if (signal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        const onAbort = (): void => {
          void handle.abort();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const res = await runPromptFn(handle, prompt);
          if (signal?.aborted) {
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
          }
          return res;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      },
    ),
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
        forceStopFactGraceMs: 25,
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

  it("disables post-interruption summarizeInterruptedRun while preserving pre-stop grace facts and empty release", async () => {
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

      const project = graph.createProject("Timeout Summary Disabled");
      const task = graph.createTask({
        projectId: project.id,
        title: "Interrupted Recon",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      // Ensure manual/* facts are pinned into Subagent scope prompt.
      const manualBoundary = graph.addFact({
        taskId: task.id,
        content: "目标容器不允许访问外网",
        path: "manual/external",
        origin: "external",
        discoveredBy: "operator",
      })!;

      // 1) Timeout with intermediate tool outputs does NOT spawn a secondary summary LLM session.
      const pTimeout = graph.declarePossibility({
        taskId: task.id,
        description: "深度扫描目标端口",
        from: [origin.id],
        path: "recon/web",
      });

      const observedPrompts: string[] = [];
      const observedTools: Array<string[] | undefined> = [];

      runPromptHook = async (customTools, prompt, ctx) => {
        observedPrompts.push(prompt);
        observedTools.push(ctx.sessionTools);
        expect(prompt).toContain(manualBoundary.content);

        if (ctx.sessionTools === undefined) {
          expect(customTools.find((tool) => tool.name === "record_progress")).toBeUndefined();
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

        throw new Error("unexpected secondary summary session");
      };

      const resTimeout = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pTimeout,
        agentKey: "agent-timeout-rich",
      });

      expect(resTimeout.timedOut).toBe(true);
      expect(resTimeout.committed).toHaveLength(0);
      expect(observedTools).toEqual([undefined]);
      expect(observedPrompts).toHaveLength(1);
      expect(graph.getPossibility(pTimeout.id)?.owner).toBeNull();
      expect(graph.getPossibility(pTimeout.id)?.toFactId).toBeNull();
      expect(repos.agentRuns.get("agent-timeout-rich")?.status).toBe("timeout");

      // 2) Supervisor interruption (supervisor_stalled) commits facts written cleanly during pre-stop grace
      // without launching a secondary summarizeInterruptedRun session.
      const longOrchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 30_000,
        summaryTimeoutMs: 1_000,
        forceStopFactGraceMs: 80,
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
      const stalledFactId = computeFactId(task.id, stalledFactContent);
      let stalledCallCount = 0;

      runPromptHook = async (tools, _prompt, ctx) => {
        stalledCallCount += 1;
        if (ctx.sessionTools !== undefined) {
          throw new Error("unexpected secondary summary session");
        }
        notifyStalledReady();
        // Wait briefly for supervisor force-stop steer, then flush record_fact cleanly within grace window.
        await new Promise((r) => setTimeout(r, 25));
        const factTool = tools.find((t) => t.name === "record_fact")!;
        await factTool.execute(
          "ft-stalled",
          { content: stalledFactContent, path: "recon/api" },
          undefined,
          undefined,
          undefined as never,
        );
        return JSON.stringify({ facts: [], possibilities: [] });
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
      expect(stalledCallCount).toBe(1);
      expect(resStalled.error).toContain("停滞");
      expect(resStalled.committed.map((f) => f.content)).toEqual([stalledFactContent]);
      const stalledRun = repos.agentRuns.get("agent-stalled-rich");
      expect(stalledRun?.status).toBe("failed");
      expect(stalledRun?.factIds).toEqual([stalledFactId]);
      expect(graph.getPossibility(pStalled.id)?.toFactId).toBe(stalledFactId);

      // 3) Empty timeout releases cleanly on first attempt and concludes via concludeOnEmpty on repeat interruption.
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
      expect(orchestrator.concurrency.stats().global).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("createAsset is idempotent by (projectId, kind, name), recordContainerAddresses stays unique, and markContainerAssetsStopped stops assets without container_status", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("Asset Dedup Test");
    const task = graph.createTask({
      projectId: project.id,
      title: "c-01",
      origin: "ctf",
      externalId: "c-01",
    });

    const a1 = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.0.9:8080",
      state: "alive",
      meta: { unique_code: "c-01" },
    });
    // Repeated createAsset calls (including trailing whitespace or unknown state) reuse the same row.
    const a2 = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: " 10.0.0.9:8080 ",
      state: "unknown",
      meta: { extra: "kept" },
    });
    expect(a2.id).toBe(a1.id);
    expect(a2.taskId).toBe(task.id);
    expect(a2.state).toBe("alive");
    expect(a2.meta).toEqual({ unique_code: "c-01", extra: "kept" });

    const a3 = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.0.9:9090",
      state: "alive",
      meta: { unique_code: "c-01" },
    });

    const recorded = recordContainerAddresses(graph, repos, task, [
      "10.0.0.9:8080",
      "10.0.0.9:8080",
    ]);
    expect(recorded.assetsAdded).toBe(0);
    expect(recorded.factsAdded).toBe(1);
    expect(graph.listAssets(project.id)).toHaveLength(0);
    expect(graph.listTaskAssets(task.id)).toHaveLength(2);
    expect(graph.getAsset(a1.id)?.meta["container_status"]).toBe("available");

    const stopped = markContainerAssetsStopped(graph, task);
    expect(stopped).toBe(2);
    expect(graph.getAsset(a1.id)?.meta["container_status"]).toBe("stopped");
    expect(graph.getAsset(a3.id)?.meta["container_status"]).toBe("stopped");
  });

  it("migrates v8 databases to v10 by deduplicating assets, scoping container assets to owning tasks, and enforcing unique indexes", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-mig-v10-"));
    try {
      const dbPath = join(tempDir, "v8.db");
      const raw = new DatabaseSync(dbPath);
      raw.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (const sql of MIGRATIONS.slice(0, 8)) {
        raw.exec(sql);
      }
      raw.prepare("INSERT INTO _meta (key, value) VALUES ('schema_version', '8')").run();
      raw
        .prepare("INSERT INTO projects (id, title, created_at) VALUES ('p1', 'Proj', '2026-01-01')")
        .run();
      raw
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at, external_id) VALUES ('t1', 'p1', 'Task 1', 'active', '2026-01-01', 'b-01')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at, external_id) VALUES ('t2', 'p1', 'Task 2', 'active', '2026-01-01', 'a-01')",
        )
        .run();
      // Duplicate container assets: `asset_unreferenced` appeared first, while `asset_referenced` has Facts pointing to it,
      // and `asset_whitespace` has surrounding spaces.
      raw
        .prepare(
          "INSERT INTO assets (id, project_id, kind, name, meta, state) VALUES ('asset_unreferenced', 'p1', 'host', '10.0.165.0:80', '{}', 'alive')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO assets (id, project_id, kind, name, meta, state) VALUES ('asset_referenced', 'p1', 'host', '10.0.165.0:80', '{\"unique_code\":\"b-01\",\"container_status\":\"stopped\"}', 'alive')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO assets (id, project_id, kind, name, meta, state) VALUES ('asset_whitespace', 'p1', 'host', ' 10.0.165.0:80 ', '{}', 'alive')",
        )
        .run();
      // Shared project asset without unique_code/container_status
      raw
        .prepare(
          "INSERT INTO assets (id, project_id, kind, name, meta, state) VALUES ('asset_trimmed', 'p1', 'url', ' http://example.com ', '{}', 'alive')",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO facts (id, task_id, content, path, asset_id, origin, created_at, seq) VALUES ('f1', 't1', 'fact 1', 'recon', 'asset_referenced', 'external', '2026-01-01', 1)",
        )
        .run();
      raw
        .prepare(
          "INSERT INTO facts (id, task_id, content, path, asset_id, origin, created_at, seq) VALUES ('f2', 't1', 'fact 2', 'recon', 'asset_whitespace', 'agent', '2026-01-01', 2)",
        )
        .run();
      raw.close();

      const upgraded = new Database(dbPath);
      const repos = createSqliteRepositories(upgraded);
      const graph = new GraphService(repos);

      // Project assets contain only shared `asset_trimmed`; `asset_referenced` was scoped to `t1`.
      const projectAssets = graph.listAssets("p1");
      expect(projectAssets).toHaveLength(1);
      expect(projectAssets[0]?.id).toBe("asset_trimmed");
      expect(projectAssets[0]?.name).toBe("http://example.com");
      expect(projectAssets[0]?.taskId).toBeNull();

      const t1Assets = graph.listTaskAssets("t1");
      expect(t1Assets.map((a) => a.id)).toEqual(["asset_referenced", "asset_trimmed"]);
      expect(graph.getAsset("asset_referenced")?.taskId).toBe("t1");

      // Sibling task t2 sees shared project asset, NOT t1's container asset!
      const t2Assets = graph.listTaskAssets("t2");
      expect(t2Assets.map((a) => a.id)).toEqual(["asset_trimmed"]);

      // t2 can register its own reused IP 10.0.165.0:80 without colliding with t1.
      const t2Host = graph.createAsset({
        projectId: "p1",
        taskId: "t2",
        kind: "host",
        name: "10.0.165.0:80",
        state: "alive",
        product: "nginx",
        version: "1.24.0",
      });
      expect(t2Host.id).not.toBe("asset_referenced");
      expect(t2Host.taskId).toBe("t2");
      expect(graph.listTaskAssets("t1").some((a) => a.id === t2Host.id)).toBe(false);

      // Both facts now point cleanly to the surviving canonical asset
      expect(graph.getFact("f1")?.assetId).toBe("asset_referenced");
      expect(graph.getFact("f2")?.assetId).toBe("asset_referenced");

      // Unique indexes block duplicate inserts within the same task or within project scope
      expect(() =>
        repos.assets.create({
          id: "asset_dup_attempt",
          projectId: "p1",
          taskId: "t1",
          kind: "host",
          name: "10.0.165.0:80",
          meta: {},
          state: "alive",
        }),
      ).toThrow();
      expect(() =>
        repos.assets.create({
          id: "asset_dup_proj",
          projectId: "p1",
          taskId: null,
          kind: "url",
          name: "http://example.com",
          meta: {},
          state: "alive",
        }),
      ).toThrow();

      upgraded.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("orchestrator container tool sets container_status without duplicating assets and marks stopped on close", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-container-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const plugins = createPluginRegistry();

      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        checkerName: "tsec-submit",
        supportsContainer: true,
        supportsHint: false,
        createPlugin: () => ({
          name: "tsec",
          fetchTasks: async () => [],
          submit: async () => ({ submitted: true, correct: false }),
          startContainer: async (externalId) => ({
            externalId,
            addresses: ["10.88.0.5:8000"],
          }),
          closeContainer: async (externalId) => ({
            externalId,
            closed: true,
          }),
          asChecker: () => ({
            name: "tsec-submit",
            verify: async () => ({ passed: false, reason: "" }),
          }),
        }),
      });

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        timeoutMs: 10_000,
        log: () => undefined,
      });

      const project = graph.createProject("Container Tool Project", {
        settings: {
          platform: {
            kind: "tsec-benchmark",
            baseUrl: "https://tsec.test",
            token: "tok",
          },
        },
      });
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
        externalId: "b-01",
      });
      const siblingTask = graph.createTask({
        projectId: project.id,
        title: "a-13",
        origin: "ctf",
        externalId: "a-13",
      });
      const originFact = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pStart = graph.declarePossibility({
        taskId: task.id,
        description: "start and close container",
        from: [originFact.id],
        path: "recon/container",
      });

      let statusAfterStart: unknown;
      let assetCountAfterStart = -1;
      let projectAssetCountAfterStart = -1;
      let siblingAssetCountDuringStart = -1;
      runPromptHook = async (tools) => {
        const containerTool = tools.find((tool) => tool.name === "container")!;
        await containerTool.execute(
          "c1",
          { action: "start" },
          undefined,
          undefined,
          undefined as never,
        );
        await containerTool.execute(
          "c2",
          { action: "start" },
          undefined,
          undefined,
          undefined as never,
        );
        const taskAssetsNow = graph.listTaskAssets(task.id);
        assetCountAfterStart = taskAssetsNow.length;
        statusAfterStart = taskAssetsNow[0]?.meta["container_status"];
        projectAssetCountAfterStart = graph.listAssets(project.id).length;
        siblingAssetCountDuringStart = graph.listTaskAssets(siblingTask.id).length;

        await containerTool.execute(
          "c3",
          { action: "close" },
          undefined,
          undefined,
          undefined as never,
        );
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: pStart,
        agentKey: "agent-container-1",
      });

      expect(assetCountAfterStart).toBe(1);
      expect(statusAfterStart).toBe("available");
      expect(projectAssetCountAfterStart).toBe(0);
      expect(siblingAssetCountDuringStart).toBe(0);

      const finalProjectAssets = graph.listAssets(project.id);
      expect(finalProjectAssets).toHaveLength(0);
      const finalTaskAssets = graph.listTaskAssets(task.id);
      expect(finalTaskAssets).toHaveLength(1);
      expect(finalTaskAssets[0]?.taskId).toBe(task.id);
      expect(finalTaskAssets[0]?.meta).toEqual({
        unique_code: "b-01",
        container_status: "stopped",
      });

      // Sibling task receiving the same reused container IP gets an isolated asset and
      // its product/version updates never bleed back into `task`.
      const siblingOrigin = graph.listFacts(siblingTask.id).find((f) => f.path === "__origin__")!;
      const pSibling = graph.declarePossibility({
        taskId: siblingTask.id,
        description: "start reused ip container and fingerprint",
        from: [siblingOrigin.id],
        path: "recon/container",
      });
      runPromptHook = async (tools) => {
        const containerTool = tools.find((tool) => tool.name === "container")!;
        const factTool = tools.find((tool) => tool.name === "record_fact")!;
        await containerTool.execute(
          "s1",
          { action: "start" },
          undefined,
          undefined,
          undefined as never,
        );
        await factTool.execute(
          "s2",
          {
            content: "目标运行 nginx 1.24.0",
            path: "recon/http",
            asset: "10.88.0.5:8000",
            product: "nginx",
            version: "1.24.0",
            banner: "<title>Target Portal</title>",
          },
          undefined,
          undefined,
          undefined as never,
        );
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      await orchestrator.dispatch({
        taskId: siblingTask.id,
        possibility: pSibling,
        agentKey: "agent-container-2",
      });

      expect(graph.listAssets(project.id)).toHaveLength(0);
      const siblingAssets = graph.listTaskAssets(siblingTask.id);
      expect(siblingAssets).toHaveLength(1);
      expect(siblingAssets[0]?.id).not.toBe(finalTaskAssets[0]?.id);
      expect(siblingAssets[0]?.taskId).toBe(siblingTask.id);
      expect(siblingAssets[0]?.meta).toMatchObject({
        unique_code: "a-13",
        container_status: "available",
        product: "nginx",
        version: "1.24.0",
        banner: "Target Portal",
      });
      expect(graph.getAsset(finalTaskAssets[0]!.id)?.meta).toEqual({
        unique_code: "b-01",
        container_status: "stopped",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps siblings running on partial accepted verdicts, preserves pendingJudgments on timeout, and finishes only on final passed verdict", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-partial-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "multi-flag-check",
        async verify(ctx) {
          if (ctx.result === "flag{1}") {
            return {
              passed: false,
              accepted: true,
              reason: "flag 1 正确，累计 1/2，还剩 1 个 flag",
            };
          }
          if (ctx.result === "flag{2}") {
            return {
              passed: true,
              reason: "全部 2 个 flag 已完成",
            };
          }
          return { passed: false, reason: "wrong" };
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

      const project = graph.createProject("Multi-flag Test");
      const task = graph.createTask({
        projectId: project.id,
        title: "Two Flag Challenge",
        origin: "ctf",
        goals: [
          {
            description: "取得全部 2 个 flag",
            checkerKind: "programmatic",
            checkerName: "multi-flag-check",
          },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const originFact = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      const pFirst = graph.declarePossibility({
        taskId: task.id,
        description: "first flag path",
        from: [originFact.id],
        path: "web/p1",
      });
      const pSibling = graph.declarePossibility({
        taskId: task.id,
        description: "second flag path",
        from: [originFact.id],
        path: "web/p2",
      });

      let partialToolReply = "";
      let finalToolReply = "";
      let siblingWasAbortedAfterPartial = true;
      let goalSatisfiedAfterPartial = true;
      let taskStatusAfterPartial = "";
      let releaseSiblingEntered!: () => void;
      const siblingEntered = new Promise<void>((resolve) => {
        releaseSiblingEntered = resolve;
      });
      let releaseFirstCommitted!: () => void;
      const firstCommitted = new Promise<void>((resolve) => {
        releaseFirstCommitted = resolve;
      });

      runPromptHook = async (tools, prompt, ctx) => {
        const submit = tools.find((tool) => tool.name === "submit_result")!;
        if (prompt.includes("first flag path")) {
          await siblingEntered;
          const res = await submit.execute(
            "call-p1",
            { goal_id: goal.id, result: "flag{1}" },
            undefined,
            undefined,
            undefined as never,
          );
          partialToolReply = (res.content[0] as { text: string }).text;
          return JSON.stringify({
            facts: [{ content: "Exploit 1 succeeded: flag{1}", path: "web/p1" }],
            possibilities: [],
          });
        }
        releaseSiblingEntered();
        await firstCommitted;
        siblingWasAbortedAfterPartial = ctx.isAborted();
        goalSatisfiedAfterPartial = graph.getGoal(goal.id)?.satisfied ?? true;
        taskStatusAfterPartial = graph.getTask(task.id)?.status ?? "";
        const res = await submit.execute(
          "call-p2",
          { goal_id: goal.id, result: "flag{2}" },
          undefined,
          undefined,
          undefined as never,
        );
        finalToolReply = (res.content[0] as { text: string }).text;
        return JSON.stringify({
          facts: [{ content: "Exploit 2 succeeded: flag{2}", path: "web/p2" }],
          possibilities: [],
        });
      };

      const d1 = orchestrator
        .dispatch({
          taskId: task.id,
          possibility: pFirst,
          agentKey: "agent-p1",
        })
        .finally(() => {
          releaseFirstCommitted();
        });
      const d2 = orchestrator.dispatch({
        taskId: task.id,
        possibility: pSibling,
        agentKey: "agent-p2",
      });

      const [r1, r2] = await Promise.all([d1, d2]);

      expect(partialToolReply).toContain("部分成果已接受");
      expect(partialToolReply).toContain("不要停止");
      expect(siblingWasAbortedAfterPartial).toBe(false);
      expect(goalSatisfiedAfterPartial).toBe(false);
      expect(taskStatusAfterPartial).not.toBe("finished");
      expect(r1.claimedGoalIds).toEqual([]);

      expect(finalToolReply).toContain("立即停止继续探测");
      expect(reclaimedTaskIds).toEqual([task.id]);
      expect(r2.claimedGoalIds).toEqual([goal.id]);
      expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("finished");

      // Interrupted / timed-out subagent must still persist accepted partial pendingJudgments.
      const timeoutOrchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        concurrency: {
          maxConcurrentSubagents: 2,
          maxConcurrentPerTask: 2,
          maxConcurrentPerProvider: 2,
        },
        timeoutMs: 40,
        goalWrapUpGraceMs: 20,
        log: () => undefined,
      });

      const taskTimeout = graph.createTask({
        projectId: project.id,
        title: "Timeout Partial Challenge",
        origin: "ctf",
        goals: [
          {
            description: "取得全部 2 个 flag（超时测试）",
            checkerKind: "programmatic",
            checkerName: "multi-flag-check",
          },
        ],
      });
      const goalTimeout = graph.listGoals(taskTimeout.id)[0]!;
      const originTimeout = graph.listFacts(taskTimeout.id).find((f) => f.path === "__origin__")!;
      const pTimeout = graph.declarePossibility({
        taskId: taskTimeout.id,
        description: "timeout partial path",
        from: [originTimeout.id],
        path: "web/timeout-partial",
      });

      runPromptHook = async (tools, _prompt, ctx) => {
        const submit = tools.find((tool) => tool.name === "submit_result")!;
        await submit.execute(
          "call-timeout-partial",
          { goal_id: goalTimeout.id, result: "flag{1}" },
          undefined,
          undefined,
          undefined as never,
        );
        await ctx.aborted;
        return "{}";
      };

      const rTimeout = await timeoutOrchestrator.dispatch({
        taskId: taskTimeout.id,
        possibility: pTimeout,
        agentKey: "agent-timeout-partial",
      });

      expect(rTimeout.timedOut).toBe(true);
      expect(graph.getGoal(goalTimeout.id)?.satisfied).toBe(false);
      expect(graph.getTask(taskTimeout.id)?.status).not.toBe("finished");
      const timeoutJudgment = graph
        .listFacts(taskTimeout.id)
        .find((fact) => fact.path === `validation/${goalTimeout.id}`);
      expect(timeoutJudgment).toBeDefined();
      expect(timeoutJudgment?.content).toContain("部分成果已提交");
      expect(timeoutJudgment?.content).toContain("累计 1/2");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("writes Facts one-by-one via record_fact during Subagent execution, updates agent_runs live, and concludes from returned ids", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-live-facts-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const liveEvents: Array<{ type: string; id?: string }> = [];
      const graph = new GraphService(repos, (ev) => {
        if (ev.type === "fact_added") {
          liveEvents.push({ type: ev.type, id: ev.fact.id });
        }
      });
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const agentUpdates: Array<{ status: string; factCount: number }> = [];
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        onAgentUpdate: (run) => {
          agentUpdates.push({ status: run.status, factCount: run.factIds.length });
        },
        log: () => undefined,
      });

      const project = graph.createProject("Live Facts Project");
      const task = graph.createTask({
        projectId: project.id,
        title: "Live Fact Streaming",
        origin: "http://target:8080",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pExplore = graph.declarePossibility({
        taskId: task.id,
        description: "探测服务并逐步记录 Fact",
        from: [origin.id],
        path: "recon/http",
      });
      const pWithSources = graph
        .listPossibilities(task.id)
        .find((item) => item.id === pExplore.id)!;

      liveEvents.length = 0;
      const midRunObservations: Array<{
        step: number;
        factCountInDb: number;
        sseEventsSoFar: number;
        runFactIdsSoFar: string[];
        shortId: string;
      }> = [];

      runPromptHook = async (tools) => {
        const factTool = tools.find((tool) => tool.name === "record_fact")!;
        expect(factTool).toBeDefined();

        const res1 = await factTool.execute(
          "fact-call-1",
          {
            content: "目标 8080 端口运行 FastAPI 服务",
            path: "recon/http",
            asset: "10.0.0.10:8080",
          },
          undefined,
          undefined,
          undefined as never,
        );
        const short1 = (res1.details as { shortId: string }).shortId;
        midRunObservations.push({
          step: 1,
          factCountInDb: graph.listFacts(task.id).filter((f) => f.origin === "agent").length,
          sseEventsSoFar: liveEvents.length,
          runFactIdsSoFar: [...(repos.agentRuns.get("agent-live-1")?.factIds ?? [])],
          shortId: short1,
        });

        const res2 = await factTool.execute(
          "fact-call-2",
          {
            content: "接口 /api/item 参数存在 UNION SQL 注入",
            path: "vuln/sqli",
          },
          undefined,
          undefined,
          undefined as never,
        );
        const short2 = (res2.details as { shortId: string }).shortId;
        midRunObservations.push({
          step: 2,
          factCountInDb: graph.listFacts(task.id).filter((f) => f.origin === "agent").length,
          sseEventsSoFar: liveEvents.length,
          runFactIdsSoFar: [...(repos.agentRuns.get("agent-live-1")?.factIds ?? [])],
          shortId: short2,
        });

        // Final reply declares follow-up possibility using the live returned shortId (no "facts" batch).
        return JSON.stringify({
          possibilities: [
            {
              from: [short2],
              description: "利用 /api/item UNION 注入读取数据库 flag",
              path: "exploit/sqli",
            },
          ],
        });
      };

      const dispatchRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pWithSources,
        agentKey: "agent-live-1",
      });

      // Verify each Fact landed immediately BEFORE dispatch completed.
      expect(midRunObservations).toHaveLength(2);
      expect(midRunObservations[0]?.factCountInDb).toBe(1);
      expect(midRunObservations[0]?.sseEventsSoFar).toBe(1);
      expect(midRunObservations[0]?.runFactIdsSoFar).toHaveLength(1);
      expect(midRunObservations[1]?.factCountInDb).toBe(2);
      expect(midRunObservations[1]?.sseEventsSoFar).toBe(2);
      expect(midRunObservations[1]?.runFactIdsSoFar).toHaveLength(2);
      expect(
        agentUpdates.some((u) => u.status === "running" && u.factCount === 1) &&
          agentUpdates.some((u) => u.status === "running" && u.factCount === 2),
      ).toBe(true);

      // Final graph state concludes pExplore with both live Facts and spawns follow-up.
      expect(dispatchRes.committed).toHaveLength(2);
      expect(dispatchRes.rejected).toEqual([]);
      expect(dispatchRes.newPossibilities).toHaveLength(1);
      const spawnedPos = graph
        .listPossibilities(task.id)
        .find((item) => item.id === dispatchRes.newPossibilities[0]!.id);
      expect(spawnedPos?.sources ?? []).toEqual([dispatchRes.committed[1]!.id]);

      const storedExplore = graph.getGraph(task.id).possibilities.find((p) => p.id === pExplore.id);
      expect(storedExplore?.targets).toEqual(dispatchRes.committed.map((f) => f.id));
      const connected = connectedFactIds(graph.getGraph(task.id));
      for (const fact of nonReservedFacts(graph.getGraph(task.id).facts)) {
        expect(connected.has(fact.id)).toBe(true);
      }

      const finalRun = repos.agentRuns.get("agent-live-1");
      expect(finalRun?.status).toBe("completed");
      expect(finalRun?.factIds).toEqual(dispatchRes.committed.map((f) => f.id));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves live record_fact Facts across timeout without running post-interruption summarization", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-live-timeout-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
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

      const project = graph.createProject("Live Timeout Project");
      const task = graph.createTask({
        projectId: project.id,
        title: "Timeout with live facts",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      // Case 1: Live record_fact before timeout with trailing tool output skips summary session and keeps live fact.
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "live fact without summary",
        from: [origin.id],
        path: "recon/metrics",
      });
      let p1CallCount = 0;
      runPromptHook = async (tools, _prompt, ctx) => {
        p1CallCount += 1;
        if (ctx.sessionTools !== undefined) {
          throw new Error("unexpected secondary summary session");
        }
        const factTool = tools.find((t) => t.name === "record_fact")!;
        await factTool.execute(
          "ft-1",
          { content: "发现 /metrics 未鉴权接口", path: "recon/metrics" },
          undefined,
          undefined,
          undefined as never,
        );
        ctx.messages.push(
          { role: "user", timestamp: 1, content: [{ type: "text", text: "explore" }] },
          {
            role: "toolResult",
            timestamp: 2,
            toolName: "bash",
            content: [{ type: "text", text: "admin_email=root@example.com" }],
          },
        );
        await ctx.aborted;
        return "";
      };

      const res1 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p1,
        agentKey: "agent-to-mixed",
      });
      expect(p1CallCount).toBe(1);
      expect(res1.timedOut).toBe(true);
      expect(res1.committed.map((f) => f.content)).toEqual(["发现 /metrics 未鉴权接口"]);
      expect(repos.agentRuns.get("agent-to-mixed")?.factIds).toEqual(
        res1.committed.map((f) => f.id),
      );
      expect(graph.getGraph(task.id).possibilities.find((p) => p.id === p1.id)?.targets).toEqual(
        res1.committed.map((f) => f.id),
      );

      // Case 2: Live record_fact before timeout still concludes p2 cleanly.
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "live fact timeout",
        from: [origin.id],
        path: "recon/env",
      });
      let p2CallCount = 0;
      runPromptHook = async (tools, _prompt, ctx) => {
        p2CallCount += 1;
        if (ctx.sessionTools !== undefined) {
          throw new Error("unexpected secondary summary session");
        }
        const factTool = tools.find((t) => t.name === "record_fact")!;
        await factTool.execute(
          "ft-2",
          { content: "发现 /.env 配置文件泄露", path: "recon/env" },
          undefined,
          undefined,
          undefined as never,
        );
        await ctx.aborted;
        return "";
      };

      const res2 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p2,
        agentKey: "agent-to-live-only",
      });
      expect(p2CallCount).toBe(1);
      expect(res2.timedOut).toBe(true);
      expect(res2.committed.map((f) => f.content)).toEqual(["发现 /.env 配置文件泄露"]);
      expect(graph.getPossibility(p2.id)?.toFactId).toBe(res2.committed[0]!.id);
      expect(repos.agentRuns.get("agent-to-live-only")?.factIds).toEqual([res2.committed[0]!.id]);
      const connected = connectedFactIds(graph.getGraph(task.id));
      for (const fact of nonReservedFacts(graph.getGraph(task.id).facts)) {
        expect(connected.has(fact.id)).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("short-circuits redundant container close calls after all task goals are satisfied", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-short-close-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "tsec-submit",
        async verify({ candidate }) {
          return candidate === "flag{ok}"
            ? { passed: true, reason: "flag ok" }
            : { passed: false, reason: "bad flag" };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);
      const plugins = createPluginRegistry();
      const closeCalls: string[] = [];

      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        checkerName: "tsec-submit",
        supportsContainer: true,
        supportsHint: false,
        createPlugin: () => ({
          name: "tsec",
          fetchTasks: async () => [],
          submit: async () => ({ submitted: true, correct: true }),
          startContainer: async (externalId) => ({
            externalId,
            addresses: ["10.88.0.5:8000"],
          }),
          closeContainer: async (externalId) => {
            closeCalls.push(externalId);
            return { closed: true };
          },
          asChecker: () => ({
            name: "tsec-submit",
            verify: async ({ candidate }) =>
              candidate === "flag{ok}"
                ? { passed: true, reason: "ok" }
                : { passed: false, reason: "nope" },
          }),
        }),
      });

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        timeoutMs: 10_000,
        log: () => undefined,
      });

      const project = graph.createProject("ShortCircuitClose", {
        settings: {
          platform: { kind: "tsec-benchmark", baseUrl: "https://tsec.test", token: "tok" },
        },
      });
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
        externalId: "b-01",
        goals: [
          { description: "拿到 flag", checkerKind: "programmatic", checkerName: "tsec-submit" },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p =
        graph.listPossibilities(task.id)[0] ??
        graph.declarePossibility({
          taskId: task.id,
          description: "提交 flag 后尝试关闭容器",
          from: [origin.id],
          path: "exploit/submit",
        });

      let closeResultDetails: Record<string, unknown> | undefined;
      runPromptHook = async (tools) => {
        const submitTool = tools.find((t) => t.name === "submit_result")!;
        await (
          submitTool.execute as unknown as (
            id: string,
            args: { goal_id: string; result: string; detail?: string },
          ) => Promise<unknown>
        )("call-submit", {
          goal_id: goal.id,
          result: "flag{ok}",
          detail: "found flag",
        });

        const containerTool = tools.find((t) => t.name === "container")!;
        const closeRes = await (
          containerTool.execute as unknown as (
            id: string,
            args: { action: string },
          ) => Promise<{ details?: Record<string, unknown> }>
        )("call-close", { action: "close" });
        closeResultDetails = closeRes.details;

        return JSON.stringify({ facts: [], possibilities: [] });
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...p, sources: [origin.id], targets: [] },
        agentKey: "agent-short-close",
      });

      expect(closeCalls).toEqual([]);
      expect(closeResultDetails?.closed).toBe(true);
      expect(closeResultDetails?.shortCircuited).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("steers once only after half of agent timeout elapses (without tool-count trigger) and never spawns summary extraction", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-steer-summary-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        agentModel: "main/reasoning-model",
        summaryModel: "fast/summary-mini",
        timeoutMs: 1_000,
        summaryTimeoutMs: 1_000,
        log: () => undefined,
      });

      const project = graph.createProject("SteerAndSummary");
      const task = graph.createTask({
        projectId: project.id,
        title: "Steer & Summary Thinking",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "run 25 tool calls early then hit half timeout",
        from: [origin.id],
        path: "recon/steer",
      });

      let steeredEarlyBeforeHalf = -1;
      let steeredCountAfterHalf = 0;
      let steeredCountAfterMoreTools = 0;
      let summarySessionCtx: MockPromptCtx | undefined;

      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          for (let i = 0; i < 25; i += 1) {
            ctx.emitEvent?.({ type: "tool_execution_end" });
          }
          // Before agentTimeoutMs / 2 (500ms), high initial tool count must NOT trigger steer.
          steeredEarlyBeforeHalf = ctx.steeredMessages?.length ?? 0;

          // Wait past agentTimeoutMs / 2 (500ms); timer fires half-time reminder without needing tool calls.
          await new Promise((r) => setTimeout(r, 560));
          steeredCountAfterHalf = ctx.steeredMessages?.length ?? 0;
          for (let i = 0; i < 5; i += 1) {
            ctx.emitEvent?.({ type: "tool_execution_end" });
          }
          steeredCountAfterMoreTools = ctx.steeredMessages?.length ?? 0;
          expect(ctx.steeredMessages?.[0]).toContain("record_fact");
          ctx.messages.push({
            role: "toolResult",
            timestamp: 1,
            toolName: "bash",
            content: [{ type: "text", text: "port 8080 open" }],
          });
          await ctx.aborted;
          return "";
        }
        summarySessionCtx = ctx;
        return JSON.stringify({
          facts: [{ content: "8080 端口开放", path: "recon/steer" }],
          possibilities: [],
        });
      };

      const res = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p1,
        agentKey: "agent-steer-summary",
      });

      expect(res.timedOut).toBe(true);
      expect(steeredEarlyBeforeHalf).toBe(0);
      expect(steeredCountAfterHalf).toBe(1);
      expect(steeredCountAfterMoreTools).toBe(1);
      expect(summarySessionCtx).toBeUndefined();

      // Also verify half-time steer does NOT fire once record_fact has already committed a Fact,
      // and default orchestrator does not fire tool-count loop reminder.
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "record_fact early avoids steer",
        from: [origin.id],
        path: "recon/early-fact",
      });
      let earlySteeredCount = -1;
      let spinSteeredCount = -1;
      runPromptHook = async (tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          const factTool = tools.find((t) => t.name === "record_fact")!;
          await factTool.execute(
            "ft-early",
            { content: "已记录有效端点 /login", path: "recon/early-fact" },
            undefined,
            undefined,
            undefined as never,
          );
          for (let i = 0; i < 30; i += 1) {
            ctx.emitEvent?.({ type: "tool_execution_end" });
          }
          earlySteeredCount = ctx.steeredMessages?.length ?? -1;
          await new Promise((r) => setTimeout(r, 560));
          spinSteeredCount = ctx.steeredMessages?.length ?? -1;
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: p2,
        agentKey: "agent-early-fact",
      });
      expect(earlySteeredCount).toBe(0);
      expect(spinSteeredCount).toBe(0);

      // Explicit maxToolCallsWithoutFact opt-in still emits loop reminder at >= 20 calls without Fact.
      const spinOrchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        maxToolCallsWithoutFact: 30,
        timeoutMs: 1_000,
        log: () => undefined,
      });
      const p3 = graph.declarePossibility({
        taskId: task.id,
        description: "explicit maxToolCallsWithoutFact emits loop steer",
        from: [origin.id],
        path: "recon/explicit-nofact",
      });
      let explicitSpinMessages: string[] = [];
      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          for (let i = 0; i < 24; i += 1) {
            ctx.emitEvent?.({ type: "tool_execution_end" });
          }
          explicitSpinMessages = [...(ctx.steeredMessages ?? [])];
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      await spinOrchestrator.dispatch({
        taskId: task.id,
        possibility: p3,
        agentKey: "agent-explicit-spin",
      });
      expect(explicitSpinMessages).toHaveLength(1);
      expect(explicitSpinMessages[0]).toContain("收敛提醒");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("never seals a single lumped multi-flag Goal early on partial flags and completes only on final flag", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-lump-flag-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const acceptedSet = new Set<string>();
      const validFlags = ["flag{p1}", "flag{p2}", "flag{p3}", "flag{p4}"];
      const registry = new CheckerRegistry();
      registry.register({
        name: "tsec-submit",
        async verify({ candidate }) {
          const val = (candidate ?? "").trim();
          if (!validFlags.includes(val)) {
            return { passed: false, reason: "flag 错误" };
          }
          acceptedSet.add(val);
          const remaining = validFlags.length - acceptedSet.size;
          if (remaining > 0) {
            return {
              passed: false,
              accepted: true,
              reason: `flag 正确，获得 300 分，累计 ${acceptedSet.size * 300} 分，还剩 ${remaining} 个 flag`,
              factContent: `平台接受提交的 flag: ${val}`,
            };
          }
          return {
            passed: true,
            reason: `flag 正确，获得 300 分，累计 1200 分，本题已全部通关`,
            factContent: `平台接受提交的 flag: ${val}`,
          };
        },
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);
      const plugins = createPluginRegistry();
      let closedCount = 0;

      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        checkerName: "tsec-submit",
        supportsContainer: true,
        createPlugin: () => ({
          name: "tsec",
          fetchTasks: async () => [],
          submit: async () => ({ submitted: true, correct: true }),
          closeContainer: async () => {
            closedCount += 1;
            return { closed: true };
          },
          asChecker: () => registry.get("tsec-submit")!,
        }),
      });

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        timeoutMs: 10_000,
        log: () => undefined,
      });

      const project = graph.createProject("LumpGoal", {
        settings: {
          platform: { kind: "tsec-benchmark", baseUrl: "https://tsec.test", token: "tok" },
        },
      });
      // Simulate a 4-flag lumped Goal (even without meta.flagCount, Goal/Fact text states 4 flags).
      const task = graph.createTask({
        projectId: project.id,
        title: "b-03",
        origin: "ctf b-03",
        externalId: "b-03",
        goals: [
          {
            description: "取得 b-03 的全部 4 个 flag",
            checkerKind: "programmatic",
            checkerName: "tsec-submit",
            criteria: "平台接受全部 4 个 flag",
          },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      // Round 1: Subagent finds & submits 2 of 4 flags via submit_result and finishes normally.
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "获取前 2 个 flag",
        from: [origin.id],
        path: "exploit/r1",
      });
      runPromptHook = async (tools) => {
        const submitTool = tools.find((t) => t.name === "submit_result")!;
        const submit = submitTool.execute as unknown as (
          id: string,
          args: { goal_id: string; result: string },
        ) => Promise<unknown>;
        await submit("c-1", { goal_id: goal.id, result: "flag{p1}" });
        await submit("c-2", { goal_id: goal.id, result: "flag{p2}" });
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const res1 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...p1, sources: [origin.id], targets: [] },
        agentKey: "agent-r1",
      });
      expect(res1.claimedGoalIds).toEqual([]);
      expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
      expect(graph.getTask(task.id)?.status).toBe("active");
      expect(closedCount).toBe(0);
      expect(graph.listFacts(task.id).some((f) => f.discoveredBy === "platform-reconcile")).toBe(
        false,
      );

      // Round 2: Subagent submits remaining flags #3 and #4 -> 4/4 completes & seals Goal cleanly.
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "获取剩余 2 个 flag",
        from: [origin.id],
        path: "exploit/r2",
      });
      runPromptHook = async (tools) => {
        const submitTool = tools.find((t) => t.name === "submit_result")!;
        const submit = submitTool.execute as unknown as (
          id: string,
          args: { goal_id: string; result: string },
        ) => Promise<unknown>;
        await submit("c-3", { goal_id: goal.id, result: "flag{p3}" });
        await submit("c-4", { goal_id: goal.id, result: "flag{p4}" });
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const res2 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...p2, sources: [origin.id], targets: [] },
        agentKey: "agent-r2",
      });
      expect(res2.claimedGoalIds).toEqual([goal.id]);
      expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("finished");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("broadcasts record_fact, submit_flag, and container Facts to active sibling DiscoverAgents in the same Task only", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-broadcast-"));
    try {
      const db = new Database(":memory:");
      db.migrate(MIGRATIONS);
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      let containerSeq = 0;
      const plugins = createPluginRegistry();
      plugins.providers.set("ctf-test", {
        kind: "ctf-test",
        label: "CTF Test",
        supportsContainer: true,
        createPlugin: () => ({
          name: "ctf-test",
          fetchTasks: async () => [],
          startContainer: async () => {
            containerSeq += 1;
            return { addresses: [`10.0.0.${containerSeq}:8080`] };
          },
          submit: async (_task, flag) => ({
            submitted: true,
            correct: flag === "flag{real}",
            completed: false,
            message: flag === "flag{real}" ? "已接受，还剩 1 个 flag" : "错误 flag",
          }),
        }),
      });

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        concurrency: { total: 4 },
        timeoutMs: 10_000,
        factBroadcastDebounceMs: 0,
        log: () => undefined,
      });

      const project = graph.createProject("BroadcastProj", {
        settings: {
          platform: { kind: "ctf-test", baseUrl: "https://ctf.test", token: "tok" },
        },
      });
      const task1 = graph.createTask({
        projectId: project.id,
        title: "chal-1",
        origin: "ctf chal-1",
        externalId: "chal-1",
        goals: [{ description: "get flags", checkerKind: "manual" }],
      });
      const task2 = graph.createTask({
        projectId: project.id,
        title: "chal-2",
        origin: "ctf chal-2",
        externalId: "chal-2",
        goals: [{ description: "get flags", checkerKind: "manual" }],
      });

      const origin1 = graph.listFacts(task1.id).find((f) => f.path === "__origin__")!;
      const origin2 = graph.listFacts(task2.id).find((f) => f.path === "__origin__")!;
      const pA = graph.declarePossibility({
        taskId: task1.id,
        description: "agent-a web recon",
        from: [origin1.id],
        path: "recon/a",
      });
      const pB = graph.declarePossibility({
        taskId: task1.id,
        description: "agent-b api fuzz",
        from: [origin1.id],
        path: "recon/b",
      });
      const pOther = graph.declarePossibility({
        taskId: task2.id,
        description: "other task recon",
        from: [origin2.id],
        path: "recon/other",
      });

      let releaseSiblings!: () => void;
      const siblingsGate = new Promise<void>((resolve) => {
        releaseSiblings = resolve;
      });
      let notifySiblingsReady!: () => void;
      let readyCount = 0;
      const siblingsReady = new Promise<void>((resolve) => {
        notifySiblingsReady = () => {
          readyCount += 1;
          if (readyCount >= 2) resolve();
        };
      });

      const steeredByAgent = new Map<string, string[]>();

      runPromptHook = async (tools, prompt, ctx) => {
        if (prompt.includes("agent-a web recon")) {
          steeredByAgent.set("agent-a", ctx.steeredMessages ?? []);
          await siblingsReady;

          const recordFact = tools.find((t) => t.name === "record_fact")!.execute as unknown as (
            id: string,
            args: { content: string; path: string },
          ) => Promise<unknown>;
          await recordFact("rf-1", {
            content: "发现 /admin/debug 接口泄露 JWT 密钥",
            path: "http/admin-debug",
          });

          const submitFlag = tools.find((t) => t.name === "submit_flag")!.execute as unknown as (
            id: string,
            args: { flag: string },
          ) => Promise<unknown>;
          await submitFlag("sf-1", { flag: "flag{real}" });

          const containerTool = tools.find((t) => t.name === "container")!.execute as unknown as (
            id: string,
            args: { action: "start" },
          ) => Promise<unknown>;
          await containerTool("ct-1", { action: "start" });

          const sent = orchestrator.broadcastToTaskAgents(
            task1.id,
            "[人工广播] 请优先验证 /admin",
            {
              excludeAgentKey: "agent-a",
            },
          );
          expect(sent).toBe(1);

          await new Promise((r) => setTimeout(r, 30));
          releaseSiblings();
          return JSON.stringify({ facts: [], possibilities: [] });
        }

        if (prompt.includes("agent-b api fuzz")) {
          steeredByAgent.set("agent-b", ctx.steeredMessages ?? []);
          notifySiblingsReady();
          await siblingsGate;
          return JSON.stringify({ facts: [], possibilities: [] });
        }

        steeredByAgent.set("agent-other", ctx.steeredMessages ?? []);
        notifySiblingsReady();
        await siblingsGate;
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      await Promise.all([
        orchestrator.dispatch({
          taskId: task1.id,
          possibility: { ...pA, sources: [origin1.id], targets: [] },
          agentKey: "agent-a",
        }),
        orchestrator.dispatch({
          taskId: task1.id,
          possibility: { ...pB, sources: [origin1.id], targets: [] },
          agentKey: "agent-b",
        }),
        orchestrator.dispatch({
          taskId: task2.id,
          possibility: { ...pOther, sources: [origin2.id], targets: [] },
          agentKey: "agent-other",
        }),
      ]);

      const aMessages = steeredByAgent.get("agent-a") ?? [];
      const bMessages = steeredByAgent.get("agent-b") ?? [];
      const otherMessages = steeredByAgent.get("agent-other") ?? [];

      expect(aMessages).toEqual([]);
      expect(otherMessages).toEqual([]);

      const joinedB = bMessages.join("\n");
      expect(joinedB).toContain("[广播通知]");
      expect(joinedB).toContain("发现 /admin/debug 接口泄露 JWT 密钥");
      expect(joinedB).toContain("平台接受提交的 flag: flag{real}");
      expect(joinedB).toContain("靶场容器已就绪，入口地址 10.0.0.1:8080");
      expect(joinedB).toContain("[人工广播] 请优先验证 /admin");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("adapts subagent thinkingLevel per round and triggers convergence abort on unproductive tool loops", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-think-conv-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        thinkingLevel: "high",
        maxToolCallsWithoutFact: 5,
        timeoutMs: 10_000,
        summaryTimeoutMs: 1_000,
        forceStopFactGraceMs: 25,
        log: () => undefined,
      });

      const project = graph.createProject("RoundThinking");
      const task = graph.createTask({
        projectId: project.id,
        title: "Round thinking & convergence",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "Round 1 probe",
        from: [origin.id],
        path: "recon/r1",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "Round 2 probe",
        from: [origin.id],
        path: "recon/r2",
      });

      const observedSubagentThinking: Array<{ round: number; thinking?: string }> = [];
      let summarySessionCalled = false;
      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools === undefined) {
          if (observedSubagentThinking.length === 0) {
            observedSubagentThinking.push({ round: 1, thinking: ctx.thinkingLevel });
            for (let i = 0; i < 5; i += 1) {
              ctx.emitEvent?.({ type: "tool_execution_end" });
            }
            ctx.messages.push({
              role: "toolResult",
              timestamp: 1,
              toolName: "bash",
              content: [{ type: "text", text: "still looping" }],
            });
            await ctx.aborted;
            return "";
          }
          observedSubagentThinking.push({ round: 2, thinking: ctx.thinkingLevel });
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        summarySessionCalled = true;
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const res1 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p1,
        round: 1,
        agentKey: "agent-r1-loop",
      });
      const res2 = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p2,
        round: 2,
        agentKey: "agent-r2-full",
      });

      expect(observedSubagentThinking).toEqual([
        { round: 1, thinking: "high" },
        { round: 2, thinking: "high" },
      ]);
      expect(summarySessionCalled).toBe(false);
      expect(res1.stopReason).toBe("turn_budget_exhausted");
      expect(res1.error).toContain("连续多步未产出新 Fact");
      expect(res1.committed).toEqual([]);
      expect(graph.getPossibility(p1.id)?.concludedAt).not.toBeNull();
      expect(repos.agentRuns.get("agent-r1-loop")?.status).toBe("failed");
      expect(res2.error).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces maxTotalToolCalls and maxTotalTokens hard caps even when intermittent Facts reset the no-fact streak", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-hard-caps-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        maxToolCallsWithoutFact: 3,
        maxTotalToolCalls: 4,
        maxTotalTokens: 100_000,
        timeoutMs: 45 * 60 * 1000, // Uncapped single-agent timeout
        summaryTimeoutMs: 1_000,
        forceStopFactGraceMs: 25,
        log: () => undefined,
      });

      const project = graph.createProject("HardCaps");
      const task = graph.createTask({
        projectId: project.id,
        title: "Hard cap task",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pToolCap = graph.declarePossibility({
        taskId: task.id,
        description: "Intermittent fact probe",
        from: [origin.id],
        path: "recon/tool-cap",
      });
      const pTokenCap = graph.declarePossibility({
        taskId: task.id,
        description: "Heavy token probe",
        from: [origin.id],
        path: "recon/token-cap",
      });

      // Case 1: Intermittent Fact keeps resetting toolCallsSinceLastFact (2 + 2 < 3 each streak),
      // yet total tool calls reaches maxTotalToolCalls (4) and triggers turn_budget_exhausted.
      let observedBudgetMinutes = "";
      runPromptHook = async (tools, prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        observedBudgetMinutes = prompt;
        if (prompt.includes("Intermittent fact probe")) {
          const recordFact = tools.find((t) => t.name === "record_fact")!;
          ctx.emitEvent?.({ type: "tool_execution_end" });
          ctx.emitEvent?.({ type: "tool_execution_end" });
          await recordFact.execute(
            "call_fact_1",
            { content: "intermittent finding", path: "recon/mid" },
            new AbortController().signal,
          );
          ctx.emitEvent?.({ type: "tool_execution_end" });
          ctx.emitEvent?.({ type: "tool_execution_end" });
          await ctx.aborted;
          return "";
        }

        // Case 2: Cumulative token usage hits maxTotalTokens (100_000) on message_end.
        ctx.messages.push({
          role: "assistant",
          timestamp: 1,
          usage: { input: 60_000, output: 5_000, cacheRead: 40_000, totalTokens: 105_000 },
          content: [{ type: "text", text: "heavy context" }],
        });
        ctx.emitEvent?.({ type: "message_end" });
        await ctx.aborted;
        return "";
      };

      const resToolCap = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pToolCap,
        round: 1,
        agentKey: "agent-tool-cap",
      });
      expect(observedBudgetMinutes).toContain("本轮限 45m");
      expect(resToolCap.stopReason).toBe("turn_budget_exhausted");
      expect(resToolCap.error).toContain("总调用次数硬上限");
      expect(repos.agentRuns.get("agent-tool-cap")?.status).toBe("failed");

      const resTokenCap = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pTokenCap,
        round: 1,
        agentKey: "agent-token-cap",
      });
      expect(resTokenCap.stopReason).toBe("turn_budget_exhausted");
      expect(resTokenCap.error).toContain("总 Token 硬上限");
      expect(repos.agentRuns.get("agent-token-cap")?.status).toBe("failed");

      // Case 3: Default orchestrator does NOT impose tool-call count caps even after 120 calls.
      const defaultOrchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 10_000,
        summaryTimeoutMs: 1_000,
        log: () => undefined,
      });
      const pDefaultCap = graph.declarePossibility({
        taskId: task.id,
        description: "High initial tool call count allowed by default",
        from: [origin.id],
        path: "recon/default-nocap",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        for (let i = 0; i < 120; i += 1) {
          ctx.emitEvent?.({ type: "tool_execution_end" });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      const resDefaultCap = await defaultOrchestrator.dispatch({
        taskId: task.id,
        possibility: pDefaultCap,
        round: 1,
        agentKey: "agent-default-nocap",
      });
      expect(resDefaultCap.stopReason).toBeUndefined();
      expect(resDefaultCap.error).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("commits and broadcasts partial accepted submit_result verdicts immediately to sibling agents without duplicate writes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-partial-broadcast-"));
    try {
      const db = new Database(":memory:");
      db.migrate(MIGRATIONS);
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const registry = new CheckerRegistry();
      registry.register({
        name: "multi-flag",
        verify: async (ctx) => ({
          passed: false,
          accepted: true,
          reason: `第 1 个 flag 正确，还剩 3 个 flag`,
          factContent: `平台接受提交的 第 1 个 flag: ${ctx.result}（来源: ${ctx.detail ?? "unknown"}）`,
        }),
      });
      const checker = new CheckerService(graph, repos, registry);
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        factBroadcastDebounceMs: 0,
        concurrency: { total: 4 },
        timeoutMs: 10_000,
        log: () => undefined,
      });

      const project = graph.createProject("PartialBroadcast");
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
        goals: [
          {
            description: "取得全部 4 个 flag",
            checkerKind: "programmatic",
            checkerName: "multi-flag",
          },
        ],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const goal = graph.listGoals(task.id)[0]!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "agent 1",
        from: [origin.id],
        path: "recon/1",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "agent 2",
        from: [origin.id],
        path: "recon/2",
      });

      let steeredSibling: string[] = [];
      let notifySiblingReady!: () => void;
      const siblingReady = new Promise<void>((resolve) => {
        notifySiblingReady = resolve;
      });
      let releaseSibling!: () => void;
      const siblingWait = new Promise<void>((resolve) => {
        releaseSibling = resolve;
      });

      runPromptHook = async (tools, prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        if (prompt.includes("agent 2")) {
          steeredSibling = ctx.steeredMessages ?? [];
          notifySiblingReady();
          await siblingWait;
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        try {
          await siblingReady;
          const submitResult = tools.find((t) => t.name === "submit_result")!;
          await submitResult.execute(
            "call_submit_1",
            {
              goal_id: goal.id,
              result: "flag{first-one}",
              detail: "Web /challenge/flag1.txt",
            },
            new AbortController().signal,
          );
          await new Promise((r) => setTimeout(r, 40));
          expect(steeredSibling.some((m) => m.includes("flag{first-one}"))).toBe(true);
          expect(steeredSibling.some((m) => m.includes("Web /challenge/flag1.txt"))).toBe(true);
          return JSON.stringify({ facts: [], possibilities: [] });
        } finally {
          releaseSibling();
        }
      };

      await Promise.all([
        orchestrator.dispatch({ taskId: task.id, possibility: p1, round: 1, agentKey: "ag-1" }),
        orchestrator.dispatch({ taskId: task.id, possibility: p2, round: 1, agentKey: "ag-2" }),
      ]);

      const validationFacts = graph
        .listFacts(task.id)
        .filter((f) => f.path.startsWith("validation/"));
      // Committed once immediately, not duplicated at commitPendingJudgments.
      expect(validationFacts).toHaveLength(1);
      expect(validationFacts[0]?.content).toContain("第 1 个 flag: flag{first-one}");
      expect(validationFacts[0]?.content).toContain("（来源: Web /challenge/flag1.txt）");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("recalls negative/<path> in computeScope, steers early on repeated tool errors, and emits phase-handoff hint on mid-budget breakthrough", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-long-task-opt-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        maxTotalToolCalls: 10,
        timeoutMs: 10_000,
        log: () => undefined,
      });

      const project = graph.createProject("LongTaskOpt");
      const task = graph.createTask({
        projectId: project.id,
        title: "Long task optimization check",
        origin: "ctf",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const negFact = graph.addFact({
        taskId: task.id,
        content: "已完成 /login 接口 top-100 弱口令爆破，全部返回 403",
        path: "negative/vuln/web",
        origin: "system",
        discoveredBy: "prev-agent",
      })!;

      const pWeb = graph.declarePossibility({
        taskId: task.id,
        description: "继续探测 Web 认证绕过",
        from: [origin.id],
        path: "vuln/web",
      });

      // 1. computeScope recalls `negative/vuln/web` for a Possibility with path `vuln/web`.
      const scope = computeScope(repos, task.id, pWeb);
      expect(scope.pathRelated.map((f) => f.id)).toContain(negFact.id);

      let observedPrompt = "";
      let steeredAfter3Errors = 0;
      let handoffRecordText = "";

      runPromptHook = async (tools, prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        observedPrompt = prompt;
        // 2. Emit 3 consecutive tool error events -> early circuit-breaker steer fires at step 3.
        for (let i = 0; i < 3; i += 1) {
          ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: true });
        }
        steeredAfter3Errors = ctx.steeredMessages?.length ?? 0;

        // Advance to >= 50% of maxTotalToolCalls (5/10), then record a positive breakthrough Fact.
        ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: false });
        ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: false });
        const recordFact = tools.find((t) => t.name === "record_fact")!;
        const factRes = await recordFact.execute(
          "call_breakthrough",
          {
            content: "通过 SQLi 拿到后台管理员凭据 admin:Sup3rS3cret!",
            path: "cred/admin",
          },
          new AbortController().signal,
        );
        handoffRecordText = (factRes.content[0] as { text: string }).text;
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: pWeb,
        round: 1,
        agentKey: "agent-long-opt",
      });

      expect(observedPrompt).toContain("## 已排除方向与负结论边界");
      expect(observedPrompt).toContain("已完成 /login 接口 top-100 弱口令爆破");
      expect(steeredAfter3Errors).toBe(1);
      expect(handoffRecordText).toContain("[阶段交棒建议]");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps vuln/known-cve tool budget at 32, steers repeated PoC script runs, and concludes negative-churning turn_budget_exhausted lines", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-cve-stoploss-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        maxTotalToolCalls: 32,
        maxToolCallsWithoutFact: 12,
        timeoutMs: 10_000,
        summaryTimeoutMs: 1_000,
        forceStopFactGraceMs: 25,
        log: () => undefined,
      });

      const project = graph.createProject("CveStoploss");
      const task = graph.createTask({
        projectId: project.id,
        title: "OFBiz Known CVE",
        origin: "web",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      // 1. `vuln/known-cve` uses tighter default cap (32 instead of 64) even with intermittent negative facts.
      const pKnownCve = graph.declarePossibility({
        taskId: task.id,
        description: "排查 Apache OFBiz 已知 CVE",
        from: [origin.id],
        path: "vuln/known-cve",
      });
      let repeatedScriptSteerCount = 0;
      runPromptHook = async (tools, prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        if (prompt.includes("排查 Apache OFBiz 已知 CVE")) {
          const recordFact = tools.find((t) => t.name === "record_fact")!;
          // 4 executions of the same PoC script with different arguments trigger repeated-failure steer.
          for (let i = 1; i <= 4; i += 1) {
            ctx.emitEvent?.({
              type: "tool_execution_end",
              toolName: "bash",
              isError: false,
              args: { command: `python3 vollection/CVE-2024-38856/poc.py --try ${i}` },
            });
          }
          repeatedScriptSteerCount = ctx.steeredMessages?.length ?? 0;

          // Record 2 intermittent negative facts (< 4) so toolCallsSinceLastFact resets (< 12)
          // while hitting the 32 total tool calls cap for `vuln/known-cve`.
          for (let i = 4; i < 32; i += 1) {
            if (i === 11 || i === 22) {
              await recordFact.execute(
                `call_neg_${i}`,
                {
                  content: `CVE-2024-${10000 + i} 实测补丁已应用，无法利用`,
                  path: "vuln/known-cve",
                },
                new AbortController().signal,
              );
            }
            ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: false });
          }
          await ctx.aborted;
          return "";
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const resKnownCve = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pKnownCve,
        round: 1,
        agentKey: "agent-known-cve-cap",
      });
      expect(repeatedScriptSteerCount).toBeGreaterThanOrEqual(1);
      expect(resKnownCve.stopReason).toBe("turn_budget_exhausted");
      expect(resKnownCve.error).toContain("(32/32)");
      expect(graph.getPossibility(pKnownCve.id)?.toFactId).toBeTruthy();

      // 1b. Churning >= 4 consecutive negative facts without any positive breakthrough triggers early convergence.
      const pNegChurn = graph.declarePossibility({
        taskId: task.id,
        description: "连续无效测试多个已知 CVE",
        from: [origin.id],
        path: "vuln/known-cve",
      });
      runPromptHook = async (tools, prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        if (prompt.includes("连续无效测试多个已知 CVE")) {
          const recordFact = tools.find((t) => t.name === "record_fact")!;
          for (let i = 0; i < 16; i += 1) {
            if (i > 0 && i % 3 === 0) {
              await recordFact.execute(
                `call_churn_${i}`,
                {
                  content: `CVE-2024-${20000 + i} 特征不存在，无法利用`,
                  path: "vuln/known-cve",
                },
                new AbortController().signal,
              );
            }
            ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: false });
          }
          await ctx.aborted;
          return "";
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      const resNegChurn = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pNegChurn,
        round: 1,
        agentKey: "agent-neg-churn",
      });
      expect(resNegChurn.stopReason).toBe("turn_budget_exhausted");
      expect(resNegChurn.error).toContain("连续多次负结论且无正向突破");

      // 2. Empty `turn_budget_exhausted` with actionable history concludes as negative instead of bouncing back to `open`.
      const pNoRelease = graph.declarePossibility({
        taskId: task.id,
        description: "死磕无法利用的 CVE-2024-00001",
        from: [origin.id],
        path: "vuln/cve-2024-00001",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        ctx.messages.push({
          role: "toolResult",
          timestamp: 10,
          toolName: "bash",
          content: [{ type: "text", text: "HTTP 404 Not Found" }],
        });
        for (let i = 0; i < 12; i += 1) {
          ctx.emitEvent?.({ type: "tool_execution_end", toolName: "bash", isError: false });
        }
        await ctx.aborted;
        return "";
      };

      const resNoRelease = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pNoRelease,
        round: 1,
        agentKey: "agent-no-release",
      });
      expect(resNoRelease.stopReason).toBe("turn_budget_exhausted");
      const concluded = graph.getPossibility(pNoRelease.id)!;
      expect(concluded.concludedAt).toBeTruthy();
      expect(concluded.toFactId).toBeTruthy();
      expect(graph.getFact(concluded.toFactId!)?.path).toBe("negative/vuln/cve-2024-00001");
      expect(graph.listOpenPossibilities(task.id).some((p) => p.id === pNoRelease.id)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("steers an active Subagent to call record_fact before forcibly stopping it on budget/supervisor stop", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-force-stop-fact-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 30_000,
        forceStopFactGraceMs: 500,
        summaryTimeoutMs: 1_000,
        log: () => undefined,
      });

      const project = graph.createProject("GracefulForceStop");
      const task = graph.createTask({
        projectId: project.id,
        title: "Graceful stop fact flush",
        origin: "web",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "深度枚举后台管理入口",
        from: [origin.id],
        path: "recon/admin",
      });

      let notifyReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        notifyReady = resolve;
      });
      let summaryInvoked = false;
      let steeredNotices: string[] = [];
      let bgToolBlockedAfterNotice = false;

      runPromptHook = async (tools, _prompt, ctx) => {
        if (ctx.sessionTools !== undefined) {
          summaryInvoked = true;
          return JSON.stringify({ facts: [], possibilities: [] });
        }
        notifyReady();
        // Poll briefly for the force-stop steer notification before calling record_fact.
        for (let i = 0; i < 40; i += 1) {
          if ((ctx.steeredMessages?.length ?? 0) > 0 || ctx.isAborted()) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        steeredNotices = [...(ctx.steeredMessages ?? [])];

        // During the grace window, new exploration tools (shouldStopExploring) are refused while record_fact succeeds.
        const bgTool = tools.find((t) => t.name === "background_process")!;
        const bgRes = await bgTool.execute(
          "call_bg_blocked",
          { action: "start", command: "echo hi" },
          new AbortController().signal,
        );
        bgToolBlockedAfterNotice = bgRes.isError === true;

        const recordFact = tools.find((t) => t.name === "record_fact")!;
        const factRes = await recordFact.execute(
          "call_grace_fact",
          {
            content: "发现 /admin-backup/export 接口返回 200（暂存配置摘要）",
            path: "recon/admin",
          },
          new AbortController().signal,
        );
        expect(factRes.isError).toBeFalsy();
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const dispatchPromise = orchestrator.dispatch({
        taskId: task.id,
        possibility: p1,
        agentKey: "agent-grace-fact",
      });
      await ready;
      expect(orchestrator.stopTaskAgents(task.id, "task_time_budget_exhausted")).toBe(1);

      const res = await dispatchPromise;
      expect(steeredNotices.some((msg) => msg.includes("record_fact"))).toBe(true);
      expect(bgToolBlockedAfterNotice).toBe(true);
      expect(summaryInvoked).toBe(false);
      expect(res.stopReason).toBe("task_time_budget_exhausted");
      expect(res.committed.map((f) => f.content)).toContain(
        "发现 /admin-backup/export 接口返回 200（暂存配置摘要）",
      );
      expect(graph.getPossibility(p1.id)?.toFactId).toBe(res.committed[0]!.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to local sandbox isolation when sandboxBackend='docker' but Docker daemon is unreachable", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-docker-fallback-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const dockerCalls: string[][] = [];
      const dockerSandbox = new DockerSandboxManager({}, async (_bin, args) => {
        dockerCalls.push(args);
        throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
      });
      const warnLogs: string[] = [];

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        concurrency: { maxConcurrentSubagents: 1, maxConcurrentPerTask: 1 },
        dockerSandbox,
        getSandboxBackend: () => "docker",
        onTaskLog: (_taskId, level, message) => {
          if (level === "warn") warnLogs.push(message);
        },
        log: () => undefined,
      });

      const project = graph.createProject("DockerFallback");
      const task = graph.createTask({
        projectId: project.id,
        title: "Fallback Test",
        origin: "http://10.0.0.1:8080",
        goals: [{ description: "Find flag", checkerKind: "llm" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe target",
        from: [origin.id],
        path: "recon/http",
      });

      let bgResult: unknown;
      runPromptHook = async (tools) => {
        try {
          const bgTool = tools.find((t) => t.name === "background_process");
          if (!bgTool) {
            bgResult = { error: "missing background_process", names: tools.map((t) => t.name) };
          } else {
            bgResult = await bgTool.execute(
              "call_local_fallback",
              { action: "start", command: "ls", label: "fallback-check" },
              new AbortController().signal,
            );
          }
        } catch (err) {
          bgResult = { thrown: err instanceof Error ? err.message : String(err) };
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const dispatchRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: p1,
        agentKey: "agent-docker-fallback",
      });

      const { createSubagentSession } = await import("../agent/pi-runtime.ts");
      const lastCall = vi.mocked(createSubagentSession).mock.calls.at(-1)?.[0] as
        | { sandbox?: { docker?: unknown } }
        | undefined;
      expect(dispatchRes.error).toBeUndefined();
      expect(lastCall?.sandbox?.docker).toBeUndefined();
      expect((bgResult as { isError?: boolean } | undefined)?.isError).toBeFalsy();
      expect(bgResult).toMatchObject({ details: { ok: true } });
      expect(dockerCalls).toHaveLength(1);
      expect(dockerCalls[0]).toContain("info");
      expect(dockerCalls.some((args) => args[0] === "run")).toBe(false);
      expect(warnLogs.some((msg) => msg.includes("自动回退至本地沙盒隔离"))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces explicit allowHostSandbox before passing isolationLayer='host' in Orchestrator", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-host-optin-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      let allowHost = false;
      const warnLogs: string[] = [];
      const infoLogs: string[] = [];
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        concurrency: { maxConcurrentSubagents: 1, maxConcurrentPerTask: 1 },
        getSandboxBackend: () => "host",
        allowHostSandbox: false,
        onTaskLog: (_taskId, level, message) => {
          if (level === "warn") warnLogs.push(message);
          if (level === "info") infoLogs.push(message);
        },
        log: () => undefined,
      });

      const project = graph.createProject("HostGate");
      const task = graph.createTask({
        projectId: project.id,
        title: "Host Gate Test",
        origin: "http://10.0.0.1:8080",
        goals: [{ description: "Find flag", checkerKind: "llm" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe 1",
        from: [origin.id],
        path: "recon/p1",
      });

      runPromptHook = async () => JSON.stringify({ facts: [], possibilities: [] });
      await orchestrator.dispatch({ taskId: task.id, possibility: p1, agentKey: "a1" });

      const { createSubagentSession } = await import("../agent/pi-runtime.ts");
      const blockedCall = vi.mocked(createSubagentSession).mock.calls.at(-1)?.[0] as
        | { sandbox?: { isolationLayer?: string; allowHostSandbox?: boolean } }
        | undefined;
      expect(blockedCall?.sandbox?.isolationLayer).not.toBe("host");
      expect(blockedCall?.sandbox?.allowHostSandbox).toBeUndefined();
      expect(warnLogs.some((m) => m.includes("未显式激活 allowHostSandbox"))).toBe(true);

      allowHost = true;
      const hostOrch = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        concurrency: { maxConcurrentSubagents: 1, maxConcurrentPerTask: 1 },
        getSandboxBackend: () => "host",
        allowHostSandbox: allowHost,
        onTaskLog: (_taskId, level, message) => {
          if (level === "info") infoLogs.push(message);
        },
        log: () => undefined,
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "Probe 2",
        from: [origin.id],
        path: "recon/p2",
      });
      let bgPipeOk = false;
      runPromptHook = async (tools) => {
        const bgTool = tools.find((t) => t.name === "background_process")!;
        const out = await bgTool.execute(
          "call_host_pipe",
          { action: "start", command: "echo host-ok | cat", label: "host-pipe" },
          new AbortController().signal,
        );
        bgPipeOk = !out.isError;
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      await hostOrch.dispatch({ taskId: task.id, possibility: p2, agentKey: "a2" });

      const allowedCall = vi.mocked(createSubagentSession).mock.calls.at(-1)?.[0] as
        | { sandbox?: { isolationLayer?: string; allowHostSandbox?: boolean } }
        | undefined;
      expect(allowedCall?.sandbox?.isolationLayer).toBe("host");
      expect(allowedCall?.sandbox?.allowHostSandbox).toBe(true);
      expect(bgPipeOk).toBe(true);
      expect(infoLogs.some((m) => m.includes("Host 放开直跑模式"))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("grants per-Subagent mercy timeout once when active work is in progress, while timing out idle agents immediately", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-mercy-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 1_100,
        mercyTimeoutMs: 700,
        log: () => undefined,
      });

      const project = graph.createProject("Mercy");
      const task = graph.createTask({
        projectId: project.id,
        title: "Mercy Task",
        origin: "http://target.local",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pActive = graph.declarePossibility({
        taskId: task.id,
        description: "Active exploit wrapping up past base timeout",
        from: [origin.id],
        path: "exploit/active",
      });
      const pIdle = graph.declarePossibility({
        taskId: task.id,
        description: "Idle stuck probe with zero activity",
        from: [origin.id],
        path: "recon/idle",
      });

      // 1) Active agent writes a Fact early, runs past 1100ms base timeout, and completes cleanly inside 700ms mercy.
      let steeredSnapshot: string[] = [];
      runPromptHook = async (tools, _prompt, ctx) => {
        const recordFact = tools.find((t) => t.name === "record_fact")!;
        await recordFact.execute(
          "call_mercy_fact",
          { content: "Confirmed endpoint vulnerable", path: "vuln/confirmed" },
          new AbortController().signal,
        );
        await new Promise((resolve) => setTimeout(resolve, 1_350));
        steeredSnapshot = [...(ctx.steeredMessages ?? [])];
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      const activeRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pActive,
        agentKey: "agent-mercy-active",
      });
      expect(activeRes.error).toBeUndefined();
      expect(activeRes.timedOut).toBe(false);
      expect(activeRes.stopReason).toBeUndefined();
      expect(activeRes.committed.length).toBe(1);
      expect(steeredSnapshot.some((m) => m.includes("Mercy Timeout"))).toBe(true);
      expect(repos.agentRuns.get("agent-mercy-active")?.status).toBe("completed");

      // 2) Idle agent with zero facts/tool activity does NOT receive mercy and times out at ~1100ms.
      runPromptHook = async (_tools, _prompt, ctx) => {
        await ctx.aborted;
        return "";
      };
      const idleRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pIdle,
        agentKey: "agent-mercy-idle",
      });
      expect(idleRes.timedOut).toBe(true);
      expect(idleRes.stopReason).toBe("timeout");
      expect(repos.agentRuns.get("agent-mercy-idle")?.status).toBe("timeout");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("renews progress lease repeatedly on forward velocity, denies renewal on repeated command spin, and spawns continuation on interrupted positive progress", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-lease-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const logs: string[] = [];
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 1_050,
        leaseWindowMs: 450,
        mercyTimeoutMs: 0,
        forceStopFactGraceMs: 25,
        log: (_level, msg) => logs.push(msg),
      });

      const project = graph.createProject("Lease");
      const task = graph.createTask({
        projectId: project.id,
        title: "Progress Lease Task",
        origin: "http://target.local",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      // 1) Multi-round lease renewal: commits Fact #1 in base window, then commits Fact #2 during renewal #1, finishing cleanly in renewal #2.
      const pLong = graph.declarePossibility({
        taskId: task.id,
        description: "Multi-stage long exploitation path",
        from: [origin.id],
        path: "exploit/long-chain",
      });
      runPromptHook = async (tools) => {
        const recordFact = tools.find((t) => t.name === "record_fact")!;
        await new Promise((resolve) => setTimeout(resolve, 400));
        await recordFact.execute(
          "call_lease_f1",
          { content: "Stage 1 pivot found", path: "surface/pivot" },
          new AbortController().signal,
        );
        await new Promise((resolve) => setTimeout(resolve, 850)); // t~1250ms (inside renewal #1 [1050..1500])
        await recordFact.execute(
          "call_lease_f2",
          { content: "Stage 2 primitive verified", path: "exploit/prim" },
          new AbortController().signal,
        );
        await new Promise((resolve) => setTimeout(resolve, 450)); // t~1700ms (inside renewal #2 [1500..1950])
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      const longRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pLong,
        agentKey: "agent-lease-long",
      });
      expect(longRes.timedOut).toBe(false);
      expect(longRes.committed).toHaveLength(2);
      expect(logs.some((m) => m.includes("进展租约续期 #1"))).toBe(true);
      expect(logs.some((m) => m.includes("进展租约续期 #2"))).toBe(true);
      expect(repos.agentRuns.get("agent-lease-long")?.status).toBe("completed");

      // 2) Repeat-error spin does NOT renew lease even if tool calls keep arriving.
      const pSpin = graph.declarePossibility({
        taskId: task.id,
        description: "Spinning command path",
        from: [origin.id],
        path: "exploit/spin",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        for (let i = 0; i < 3; i += 1) {
          ctx.emitEvent?.({
            type: "tool_execution_end",
            toolCallId: `spin_${i}`,
            toolName: "bash",
            isError: true,
            args: { command: "curl http://target/bad" },
            result: { isError: true, content: [{ type: "text", text: "Connection refused" }] },
          });
        }
        await ctx.aborted;
        return "";
      };
      const spinRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pSpin,
        agentKey: "agent-lease-spin",
      });
      expect(spinRes.timedOut).toBe(true);
      expect(spinRes.stopReason).toBe("timeout");

      // 3) Interrupted positive progress (task_paused) preserves pInterrupt -> fact AND spawns open continuation Possibility.
      const pInterrupt = graph.declarePossibility({
        taskId: task.id,
        description: "Deep reverse path interrupted by pause",
        from: [origin.id],
        path: "reverse/deep-vm",
      });
      let readyResolve!: () => void;
      const ready = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      runPromptHook = async (tools, _prompt, ctx) => {
        const recordFact = tools.find((t) => t.name === "record_fact")!;
        await recordFact.execute(
          "call_pause_f1",
          { content: "Extracted VM opcode table at 0x4020", path: "reverse/opcodes" },
          new AbortController().signal,
        );
        readyResolve();
        await ctx.aborted;
        return "";
      };
      const pausePromise = orchestrator.dispatch({
        taskId: task.id,
        possibility: pInterrupt,
        agentKey: "agent-pause-cont",
      });
      await ready;
      orchestrator.stopTaskAgents(task.id, "task_paused");
      const pauseRes = await pausePromise;
      expect(pauseRes.stopReason).toBe("task_paused");
      expect(pauseRes.committed).toHaveLength(1);
      expect(graph.getPossibility(pInterrupt.id)?.toFactId).toBe(pauseRes.committed[0]!.id);
      expect(pauseRes.newPossibilities).toHaveLength(1);
      const cont = graph.listPossibilities(task.id).find((p) => p.id === pauseRes.newPossibilities[0]!.id)!;
      expect(cont.description).toContain("[断点续接#1]");
      expect(cont.toFactId).toBeNull();
      expect(cont.owner).toBeNull();
      expect(cont.sources).toContain(origin.id);
      expect(cont.sources).toContain(pauseRes.committed[0]!.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("denies 2nd lease renewal for distinct bash ops without positive Facts and caps renewals at maxLeaseRenewals", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-orch-lease-cap-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const logs: string[] = [];
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        timeoutMs: 800,
        leaseWindowMs: 350,
        mercyTimeoutMs: 0,
        forceStopFactGraceMs: 25,
        log: (_level, msg) => logs.push(msg),
      });

      const project = graph.createProject("LeaseCap");
      const task = graph.createTask({
        projectId: project.id,
        title: "Progress Lease Cap Task",
        origin: "http://target.local",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      const pBashOnly = graph.declarePossibility({
        taskId: task.id,
        description: "Distinct bash ops without positive facts",
        from: [origin.id],
        path: "surface/bash-only",
      });
      runPromptHook = async (_tools, _prompt, ctx) => {
        ctx.emitEvent?.({
          type: "tool_execution_end",
          toolCallId: "bo_1",
          toolName: "bash",
          isError: false,
          args: { command: "curl http://target/probe1" },
          result: { isError: false, content: [{ type: "text", text: "404" }] },
        });
        await new Promise((resolve) => setTimeout(resolve, 900)); // inside renewal #1 [800..1150]
        ctx.emitEvent?.({
          type: "tool_execution_end",
          toolCallId: "bo_2",
          toolName: "bash",
          isError: false,
          args: { command: "curl http://target/probe2" },
          result: { isError: false, content: [{ type: "text", text: "404" }] },
        });
        await ctx.aborted;
        return "";
      };
      const bashOnlyRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pBashOnly,
        agentKey: "agent-lease-bash-only",
      });
      expect(bashOnlyRes.timedOut).toBe(true);
      expect(logs.some((m) => m.includes("agent-lease-bash-only: 进展租约续期 #1"))).toBe(true);
      expect(logs.some((m) => m.includes("agent-lease-bash-only: 进展租约续期 #2"))).toBe(false);

      const pCapped = graph.declarePossibility({
        taskId: task.id,
        description: "Continuous positive facts hit maxLeaseRenewals=2 cap",
        from: [origin.id],
        path: "exploit/capped-lease",
      });
      logs.length = 0;
      runPromptHook = async (tools, _prompt, ctx) => {
        const recordFact = tools.find((t) => t.name === "record_fact")!;
        await new Promise((resolve) => setTimeout(resolve, 250));
        await recordFact.execute(
          "cap_f1",
          { content: "Positive discovery step 1", path: "surface/cap1" },
          new AbortController().signal,
        );
        await new Promise((resolve) => setTimeout(resolve, 650)); // inside renewal #1 [800..1150]
        await recordFact.execute(
          "cap_f2",
          { content: "Positive discovery step 2", path: "surface/cap2" },
          new AbortController().signal,
        );
        await new Promise((resolve) => setTimeout(resolve, 350)); // inside renewal #2 [1150..1500]
        await recordFact.execute(
          "cap_f3",
          { content: "Positive discovery step 3", path: "surface/cap3" },
          new AbortController().signal,
        );
        await ctx.aborted;
        return "";
      };
      const cappedRes = await orchestrator.dispatch({
        taskId: task.id,
        possibility: pCapped,
        agentKey: "agent-lease-capped",
      });
      expect(cappedRes.timedOut).toBe(true);
      expect(logs.some((m) => m.includes("agent-lease-capped: 进展租约续期 #1"))).toBe(true);
      expect(logs.some((m) => m.includes("agent-lease-capped: 进展租约续期 #2"))).toBe(true);
      expect(logs.some((m) => m.includes("agent-lease-capped: 进展租约续期 #3"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
