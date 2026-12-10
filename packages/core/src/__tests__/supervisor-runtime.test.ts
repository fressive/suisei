import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { LlmApiError } from "../agent/llm-errors.ts";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { Plan, PlanInput, Planner } from "../orchestrator/planner.ts";
import { SupervisorRuntime } from "../orchestrator/supervisor-runtime.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { LlmSupervisor } from "../supervisor/llm-supervisor.ts";
import { decide } from "../supervisor/supervisor.ts";
import { Suisei } from "../suisei.ts";
import type { PlatformProvider } from "../plugins/types.ts";
import type { AgentRunRecord, TaskRunPhase } from "../types.ts";

interface MockPromptCtx {
  aborted: Promise<void>;
  isAborted: () => boolean;
}

let runPromptHook:
  | ((
      customTools: ToolDefinition[],
      prompt: string,
      ctx: MockPromptCtx,
      options: { tools?: string[]; model?: string },
      session: { messages: unknown[] },
    ) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
  const runPromptFn = vi.fn(async (handle: AgentSessionHandle, prompt: string) => {
    const ext = handle as AgentSessionHandle & {
      __tools?: ToolDefinition[];
      __options?: { tools?: string[]; model?: string };
      __setText?: (t: string) => void;
      __ctx?: MockPromptCtx;
    };
    const out = runPromptHook
      ? await runPromptHook(
          ext.__tools ?? [],
          prompt,
          ext.__ctx ?? { aborted: new Promise(() => {}), isAborted: () => false },
          ext.__options ?? {},
          handle.session as unknown as { messages: unknown[] },
        )
      : "{}";
    ext.__setText?.(out);
    return out;
  });

  return {
    createSubagentSession: vi.fn(
      async (options: { customTools?: ToolDefinition[]; tools?: string[]; model?: string }) => {
        const customTools = options.customTools ?? [];
        let text = "";
        let abortedFlag = false;
        let resolveAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });

        const handle: AgentSessionHandle = {
          session: {
            messages: [],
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
            __options?: { tools?: string[]; model?: string };
            __setText?: (t: string) => void;
            __ctx?: MockPromptCtx;
          }
        ).__tools = customTools;
        (
          handle as AgentSessionHandle & {
            __options?: { tools?: string[]; model?: string };
          }
        ).__options = {
          ...(options.tools ? { tools: options.tools } : {}),
          ...(options.model ? { model: options.model } : {}),
        };
        (handle as AgentSessionHandle & { __setText?: (t: string) => void }).__setText = (
          t: string,
        ) => {
          text = t;
        };
        (handle as AgentSessionHandle & { __ctx?: MockPromptCtx }).__ctx = {
          aborted,
          isAborted: () => abortedFlag,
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

function setupEnv(tempDir: string) {
  const db = new Database(":memory:");
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  const checker = new CheckerService(graph, repos, new CheckerRegistry());
  const workspaces = new WorkspaceManager(tempDir);
  const updates: AgentRunRecord[] = [];
  const logs: Array<{ level: string; message: string }> = [];

  const project = graph.createProject("Supervisor Test");
  const task = graph.createTask({
    projectId: project.id,
    title: "Inspect Overlap & Stall",
    origin: "目标主机 host-A 开放多个服务",
    goals: [{ description: "拿到 flag", checkerKind: "manual" }],
  });

  const orchestrator = new Orchestrator({
    graph,
    repos,
    checker,
    workspaces,
    onAgentUpdate: (run) => updates.push(run),
    log: (level, message) => logs.push({ level, message }),
  });

  return { db, repos, graph, checker, workspaces, updates, logs, task, orchestrator };
}

describe("SupervisorRuntime & TaskRunner integration", () => {
  afterEach(() => {
    runPromptHook = undefined;
  });

  it("persists visible supervisor agent_runs per round and deduplicates overlapping dispatch picks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-round-"));
    try {
      const { repos, graph, checker, workspaces, updates, logs, task, orchestrator } =
        setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;
      const phases: TaskRunPhase[] = [];

      // Create 3 open possibilities: two share identical path `recon/web` (duplicate),
      // one has distinct `cred/ssh`.
      const pWeb1 = graph.declarePossibility({
        taskId: task.id,
        description: "探测 Web 登录口",
        from: [originFact.id],
        path: "recon/web",
      });
      const pWeb2 = graph.declarePossibility({
        taskId: task.id,
        description: "扫描 Web 目录",
        from: [originFact.id],
        path: "recon/web",
      });
      const pSsh = graph.declarePossibility({
        taskId: task.id,
        description: "尝试 SSH 默认凭据",
        from: [originFact.id],
        path: "cred/ssh",
      });

      const planner: Planner = {
        async plan(): Promise<Plan> {
          return {
            declare: [],
            dispatch: [pWeb1.id, pWeb2.id, pSsh.id],
            reasoning: "测试派发去重",
          };
        },
      };

      runPromptHook = async () =>
        JSON.stringify({
          facts: [],
          possibilities: [],
        });

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor,
        maxSubagents: 2,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
        onPhase: (phase) => phases.push(phase),
        onAgentUpdate: (run) => updates.push(run),
        log: (level, message) => logs.push({ level, message }),
      });

      await runner.run(task.id);

      const runs = repos.agentRuns.listByTask(task.id);
      const supRuns = runs.filter((r) => r.kind === "supervisor");
      const subRuns = runs.filter((r) => r.kind === "subagent");

      expect(supRuns).toHaveLength(1);
      expect(supRuns[0]?.status).toBe("completed");
      expect(supRuns[0]?.round).toBe(1);
      expect(supRuns[0]?.messages.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(supRuns[0]?.messages)).toContain("去重跳过");

      // Only 1 recon/web + 1 cred/ssh should be dispatched; duplicate pWeb2 is dropped.
      expect(subRuns).toHaveLength(2);
      expect(subRuns.map((r) => r.possibilityId)).toContain(pWeb1.id);
      expect(subRuns.map((r) => r.possibilityId)).toContain(pSsh.id);
      expect(subRuns.map((r) => r.possibilityId)).not.toContain(pWeb2.id);

      expect(phases).toContain("supervising");
      expect(updates.some((u) => u.kind === "supervisor")).toBe(true);
      expect(logs.some((l) => l.message.includes("Supervisor 第 1 轮巡检"))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reclaims stalled subagents via watchdog while keeping heartbeating agents alive", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-watchdog-"));
    try {
      const { repos, graph, checker, workspaces, task, orchestrator } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;

      const pAlive = graph.declarePossibility({
        taskId: task.id,
        description: "持续记录进度的 Web 探索",
        from: [originFact.id],
        path: "recon/web",
      });
      const pStalled = graph.declarePossibility({
        taskId: task.id,
        description: "卡死的 SSH 爆破",
        from: [originFact.id],
        path: "cred/ssh",
      });

      const planner: Planner = {
        async plan(): Promise<Plan> {
          return {
            declare: [],
            dispatch: [pAlive.id, pStalled.id],
            reasoning: "同时跑一个活跃线和一个卡死线",
          };
        },
      };

      runPromptHook = async (tools, prompt, ctx) => {
        if (prompt.includes("持续记录进度的 Web 探索")) {
          for (let i = 0; i < 4; i++) {
            graph.touchPossibility(pAlive.id);
            await new Promise((r) => setTimeout(r, 20));
            graph.touchPossibility(pAlive.id);
          }
          return JSON.stringify({
            facts: [{ content: "发现 /admin 接口", path: "recon/web" }],
            possibilities: [],
          });
        }

        // Simulate a hung Subagent that stops sending heartbeats until aborted by watchdog.
        await ctx.aborted;
        return "{}";
      };

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        stallThresholdMs: 45,
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor,
        maxSubagents: 2,
        maxDispatchPerRound: 2,
        watchdogIntervalMs: 20,
      });

      const summary = await runner.run(task.id);
      expect(summary.factsAdded).toBe(1);

      const runs = repos.agentRuns.listByTask(task.id);
      const aliveRun = runs.find((r) => r.possibilityId === pAlive.id);
      const stalledRun = runs.find((r) => r.possibilityId === pStalled.id);
      const supRuns = runs.filter((r) => r.kind === "supervisor");

      expect(aliveRun?.status).toBe("completed");
      expect(stalledRun?.status).toBe("failed");
      expect(stalledRun?.error).toContain("停滞");
      expect(graph.getPossibility(pStalled.id)?.owner).toBeNull();
      // 1 round-level supervisor run + at least 1 watchdog intervention run.
      expect(supRuns.length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("wakes Pi supervisor-agent on gray-zone overlap, aborts duplicate, and feeds planner next round", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-llm-"));
    try {
      const { repos, graph, checker, workspaces, task, orchestrator } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;

      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "分析 8080 端口 Web 后台",
        from: [originFact.id],
        path: "recon/web",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "排查 HTTP 管理面板",
        from: [originFact.id],
        path: "recon/http",
      });

      const receivedInputs: PlanInput[] = [];
      let roundCounter = 0;
      const planner: Planner = {
        async plan(input): Promise<Plan> {
          receivedInputs.push(input);
          roundCounter += 1;
          if (roundCounter === 1) {
            return {
              declare: [],
              dispatch: [p1.id, p2.id],
              reasoning: "第 1 轮派发两条相近 Web 线",
            };
          }
          return { declare: [], dispatch: [], reasoning: "收到 supervisor 反馈后收手" };
        },
      };

      runPromptHook = async (tools, prompt, ctx, options) => {
        // Pi supervisor-agent session uses `tools: []` and supervisor prompt header.
        if (prompt.includes("你是 Suisei 的 supervisor-agent")) {
          expect(options.tools).toEqual([]);
          expect(options.model).toBe("openai/gpt-5-mini");
          return JSON.stringify({
            terminate: [p2.id],
            stalled: [],
            unaddressedGoals: [],
            replan: true,
            reasoning: "两条线都在查同一套 HTTP 管理后台，保留第一条",
          });
        }

        if (prompt.includes("分析 8080 端口 Web 后台")) {
          const factTool = tools.find((t) => t.name === "record_fact");
          await factTool?.execute(
            "tc_fact",
            { content: "8080 返回后台登录页", path: "recon/web" },
            new AbortController().signal,
            () => {},
            {} as never,
          );
          await new Promise((r) => setTimeout(r, 90));
          return JSON.stringify({
            facts: [{ content: "8080 返回后台登录页", path: "recon/web" }],
            possibilities: [],
          });
        }

        // p2 waits until aborted by Pi supervisor-agent.
        await ctx.aborted;
        return "{}";
      };

      const llmSupervisor = new LlmSupervisor({
        model: "openai/gpt-5-mini",
        repos,
        resolveCwd: (tid) => workspaces.workspace(tid),
      });

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        llmSupervisor,
        checkActiveDuplicates: true,
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor,
        maxSubagents: 4,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 25,
      });

      await runner.run(task.id);

      const runs = repos.agentRuns.listByTask(task.id);
      const p2Run = runs.find((r) => r.possibilityId === p2.id);
      const llmSupRuns = runs.filter(
        (r) => r.kind === "supervisor" && r.model === "openai/gpt-5-mini",
      );

      expect(p2Run?.status).toBe("failed");
      expect(p2Run?.error).toContain("重复");
      expect(llmSupRuns.length).toBeGreaterThanOrEqual(1);

      // Replenishment planner received supervisor feedback immediately after watchdog aborted p2.
      expect(receivedInputs.length).toBeGreaterThanOrEqual(2);
      expect(receivedInputs[1]?.supervisorFeedback?.terminate).toContain(p2.id);
      expect(receivedInputs[1]?.supervisorFeedback?.replan).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("pauses all running tasks cleanly on shutdown without leaving crash errors or launching queued tasks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-graceful-stop-"));
    const dbPath = join(tempDir, "suisei.db");

    const closedExternalIds: string[] = [];
    const provider: PlatformProvider = {
      kind: "mock-stop-platform",
      label: "Mock Stop Platform",
      checkerName: "mock-stop-submit",
      supportsContainer: true,
      supportsHint: false,
      createPlugin: () => ({
        name: "mock-stop-platform",
        fetchTasks: async () => [],
        submit: async () => ({ submitted: false, correct: false }),
        getChallengeStatus: async (externalId) => ({
          externalId,
          containerStatus: "available",
          addresses: ["10.99.0.1:8080"],
          flagCount: 1,
          correctFlagCount: 0,
          isCompleted: false,
        }),
        closeContainer: async (externalId) => {
          closedExternalIds.push(externalId);
          return { closed: true };
        },
        asChecker: () => ({
          name: "mock-stop-submit",
          verify: async () => ({ passed: false, reason: "nope" }),
        }),
      }),
    };

    const app = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      log: () => undefined,
    });
    app.registerPlatformProvider(provider);

    try {
      const proj = app.graph.createProject("GracefulStop", {
        settings: {
          platform: {
            kind: "mock-stop-platform",
            baseUrl: "https://platform.test",
            token: "tok",
          },
        },
      });
      const runningTask = app.graph.createTask({
        projectId: proj.id,
        title: "Running Chal",
        origin: "chal-running",
        externalId: "ext_run_1",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });
      app.graph.createAsset({
        projectId: proj.id,
        kind: "container",
        name: "ext_run_1",
        state: "running",
        meta: { container_status: "available", addresses: ["10.99.0.1:8080"] },
      });

      const queuedTask = app.graph.createTask({
        projectId: proj.id,
        title: "Queued Chal",
        origin: "chal-queued",
        status: "pending",
        goals: [{ description: "Find flag 2", checkerKind: "manual" }],
      });

      const originFact = app.graph.listFacts(runningTask.id)[0]!;
      const pRun = app.graph.declarePossibility({
        taskId: runningTask.id,
        description: "Probe telnet service",
        from: [originFact.id],
        path: "recon/telnet",
        creator: "main-agent",
      });

      let subagentStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        subagentStarted = resolve;
      });
      let promptCalls = 0;

      runPromptHook = async (_tools, _prompt, ctx, options) => {
        promptCalls += 1;
        // Planner session (tools: []) proposes dispatching pRun, then in-flight Subagent hangs until aborted.
        if (options.tools && options.tools.length === 0) {
          return JSON.stringify({
            declare: [],
            dispatch: [pRun.id],
            reasoning: "dispatch pRun",
          });
        }
        subagentStarted();
        await ctx.aborted;
        return "";
      };

      // Queue another task while shutting down limit is tested; scheduler must not launch it on stop.
      app.updateRuntimeSettings({
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
        autoScheduleEnabled: true,
      });
      app.startTaskRun(runningTask.id);
      app.scheduler.enqueue([queuedTask.id]);

      await startedPromise;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(app.isTaskRunning(runningTask.id)).toBe(true);
      expect(app.isTaskRunning(queuedTask.id)).toBe(false);

      // Closing Suisei pauses all active tasks, settles agents, and freezes the scheduler.
      // The remote challenge instance is deliberately RETAINED: a graceful pause is a
      // resumable checkpoint, and releasing the container would hand back a different
      // instance on restart (epoch bump + progress.log archive + round reset), forcing
      // the Task to re-explore everything it had already proved.
      await app.close();

      expect(promptCalls).toBe(2); // Planner + 1 Subagent only; no summary LLM session & queued task not started.
      expect(closedExternalIds).not.toContain("ext_run_1");

      // Reopen on the same DB: nothing was left running so crash recovery does not trigger `进程异常中断`.
      const reopened = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        log: () => undefined,
      });
      try {
        expect(reopened.graph.getTask(runningTask.id)?.status).toBe("active");
        expect(reopened.graph.getTask(queuedTask.id)?.status).toBe("pending");
        const updatedPoss = reopened.graph.getPossibility(pRun.id);
        expect(updatedPoss?.owner).toBeNull();

        const subagentRun = reopened.repos.agentRuns
          .listByTask(runningTask.id)
          .find((r) => r.kind === "subagent");
        expect(subagentRun?.status).toBe("failed");
        expect(subagentRun?.error).toBe("程序停止，任务已暂停");
        expect(subagentRun?.error).not.toBe("进程异常中断");
        expect(reopened.repos.schedulerQueue.get(queuedTask.id)?.status).toBe("queued");
      } finally {
        await reopened.close();
      }
    } finally {
      await app.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("defers task to queue tail when Planner or Subagent exhausts 3 LLM retries and dispatches next task", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-llm-defer-e2e-"));
    const dbPath = join(tempDir, "test.db");
    const closedExternalIds: string[] = [];
    const app = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      dynamicSubagentBudget: false,
      log: () => undefined,
    });

    try {
      const provider: PlatformProvider = {
        kind: "mock-defer",
        label: "Mock Defer",
        supportsContainer: true,
        createPlugin: () => ({
          kind: "mock-defer",
          fetchTasks: async () => [],
          startContainer: async (externalId) => ({
            externalId,
            addresses: ["127.0.0.1:8080"],
            status: "running",
          }),
          closeContainer: async (externalId) => {
            closedExternalIds.push(externalId);
          },
          submitFlag: async () => ({ accepted: true, message: "ok" }),
        }),
      };
      app.registerPlatformProvider(provider);

      const proj = app.graph.createProject("llm-defer-proj", {
        settings: {
          platform: { kind: "mock-defer", baseUrl: "http://mock", token: "tok" },
        },
      });
      const task1 = app.graph.createTask({
        projectId: proj.id,
        title: "task-1-planner-fail",
        origin: "task-1",
        externalId: "ext_defer_1",
        meta: { requiresContainer: true },
        goals: [{ description: "Find flag 1", checkerKind: "llm" }],
      });
      const task2 = app.graph.createTask({
        projectId: proj.id,
        title: "task-2-subagent-fail",
        origin: "task-2",
        externalId: "ext_defer_2",
        meta: { requiresContainer: true },
        goals: [{ description: "Find flag 2", checkerKind: "llm" }],
      });
      const task3 = app.graph.createTask({
        projectId: proj.id,
        title: "task-3-succeeds",
        origin: "task-3",
        externalId: "ext_defer_3",
        meta: { requiresContainer: true },
        goals: [{ description: "Find flag 3", checkerKind: "llm" }],
      });

      const task2Origin = app.graph.listFacts(task2.id)[0]!;
      const task2P1 = app.graph.declarePossibility({
        taskId: task2.id,
        description: "Branch A on task 2",
        from: [task2Origin.id],
        path: "web/a",
        creator: "main-agent",
      });
      const task2P2 = app.graph.declarePossibility({
        taskId: task2.id,
        description: "Branch B on task 2",
        from: [task2Origin.id],
        path: "api/b",
        creator: "main-agent",
      });

      let siblingStarted!: () => void;
      const siblingStartedPromise = new Promise<void>((resolve) => {
        siblingStarted = resolve;
      });
      let task3Started!: () => void;
      const task3StartedPromise = new Promise<void>((resolve) => {
        task3Started = resolve;
      });
      let subagent2BranchACalls = 0;
      let task3PromptCount = 0;

      runPromptHook = async (_tools, prompt, ctx, options) => {
        // Planner calls have `tools: []`.
        if (options.tools && options.tools.length === 0) {
          if (prompt.includes("task-1-planner-fail")) {
            throw new LlmApiError("429 Too Many Requests", {
              retryExhausted: true,
              retryAttempts: 3,
            });
          }
          if (prompt.includes("task-2-subagent-fail")) {
            return JSON.stringify({
              declare: [],
              dispatch: [task2P1.id, task2P2.id],
              reasoning: "dispatch both branches",
            });
          }
          if (prompt.includes("task-3-succeeds")) {
            task3PromptCount += 1;
            task3Started();
            await ctx.aborted;
            return JSON.stringify({ declare: [], dispatch: [], reasoning: "" });
          }
        }

        // Subagents for task-2: branch A exhausts 3 LLM retries; branch B runs concurrently and must be aborted.
        if (prompt.includes("Branch A on task 2")) {
          subagent2BranchACalls += 1;
          await siblingStartedPromise;
          throw new LlmApiError("500 Internal Server Error", {
            retryExhausted: true,
            retryAttempts: 3,
          });
        }
        if (prompt.includes("Branch B on task 2")) {
          siblingStarted();
          await ctx.aborted;
          return "";
        }
        return "{}";
      };

      app.updateRuntimeSettings({
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
        autoScheduleEnabled: true,
      });
      app.scheduler.enqueue([task1.id, task2.id, task3.id]);

      await task3StartedPromise;
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Both task1 (Planner failure) and task2 (Subagent failure) were deferred behind task3!
      expect(subagent2BranchACalls).toBe(1);
      expect(task3PromptCount).toBe(1);
      expect(closedExternalIds).toContain("ext_defer_1");
      expect(closedExternalIds).toContain("ext_defer_2");

      expect(app.graph.getTask(task1.id)?.status).toBe("active");
      expect(app.graph.getTask(task2.id)?.status).toBe("active");
      expect(app.graph.getPossibility(task2P1.id)?.owner).toBeNull();
      expect(app.graph.getPossibility(task2P2.id)?.owner).toBeNull();

      const task1PlannerRun = app.repos.agentRuns
        .listByTask(task1.id)
        .find((r) => r.kind === "planner");
      expect(task1PlannerRun?.status).toBe("failed");
      expect(task1PlannerRun?.error).toContain("429 Too Many Requests");

      const task2SubagentRuns = app.repos.agentRuns
        .listByTask(task2.id)
        .filter((r) => r.kind === "subagent");
      expect(task2SubagentRuns.length).toBe(2);
      expect(task2SubagentRuns.every((r) => r.status === "failed")).toBe(true);

      const queueOrder = app.repos.schedulerQueue.list();
      expect(queueOrder.map((e) => ({ id: e.taskId, status: e.status }))).toEqual([
        { id: task3.id, status: "dispatched" },
        { id: task1.id, status: "queued" },
        { id: task2.id, status: "queued" },
      ]);

      // Verify 401 auth errors retry up to 3 times then requeue to back without stopping the task.
      const task4 = app.graph.createTask({
        projectId: proj.id,
        title: "task-4-auth-fail",
        origin: "task-4",
        externalId: "ext_defer_4",
        meta: { requiresContainer: true },
        goals: [{ description: "Find flag 4", checkerKind: "llm" }],
      });
      await app.close();

      // Re-open with a fresh Suisei instance where task4 hits 401 errors 3 times.
      const app2 = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        log: () => undefined,
      });
      app2.registerPlatformProvider(provider);
      try {
        let task4Attempts = 0;
        runPromptHook = async (_tools, prompt) => {
          if (prompt.includes("task-4-auth-fail")) {
            task4Attempts += 1;
            throw new LlmApiError("401 Unauthorized", { retryExhausted: false, retryAttempts: 0 });
          }
          return JSON.stringify({ declare: [], dispatch: [], reasoning: "" });
        };
        app2.repos.schedulerQueue.clear();
        app2.updateRuntimeSettings({
          maxConcurrentTasks: 1,
          maxConcurrentRemoteTasks: 1,
          maxConcurrentLocalTasks: 1,
          autoScheduleEnabled: true,
        });
        app2.scheduler.enqueue([task4.id]);
        for (let i = 0; i < 40; i += 1) {
          if (task4Attempts >= 3 && !app2.isTaskRunning(task4.id)) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(task4Attempts).toBe(3);
        expect(app2.graph.getTask(task4.id)?.status).toBe("active");
        expect(app2.repos.schedulerQueue.get(task4.id)?.status).toBe("queued");
      } finally {
        await app2.close().catch(() => undefined);
      }
    } finally {
      await app.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("repairs non-JSON planner output (e.g. DSML tool tags) in-session and retries failed planner round", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-planner-repair-"));
    const dbPath = join(tempDir, "test.db");
    const app = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      log: () => undefined,
    });

    try {
      const proj = app.graph.createProject("PlannerRepair");
      const task = app.graph.createTask({
        projectId: proj.id,
        title: "dsml-repair-task",
        origin: "target http://10.0.0.1",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });

      let callCount = 0;
      const prompts: string[] = [];
      runPromptHook = async (_tools, prompt) => {
        callCount += 1;
        prompts.push(prompt);
        // Session 1 attempt 1 & 2 both emit bogus DSML -> planner run fails;
        // Session 2 (fresh round retry) emits DSML first, then repairs to valid JSON.
        if (callCount <= 3) {
          return '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">ls</｜｜DSML｜｜ invoke>';
        }
        if (callCount === 4) {
          return JSON.stringify({
            declare: [],
            dispatch: [],
            reasoning: "repaired JSON after prompt nudge",
          });
        }
        return JSON.stringify({ declare: [], dispatch: [], reasoning: "" });
      };

      const summary = await app.taskRunner.run(task.id, { maxRounds: 3 });

      expect(summary.rounds).toBe(2);
      expect(callCount).toBe(4);
      expect(prompts[1]).toContain("没有输出有效 JSON");

      const plannerRuns = app.repos.agentRuns
        .listByTask(task.id)
        .filter((r) => r.kind === "planner");
      expect(plannerRuns.map((r) => ({ status: r.status, error: r.error }))).toEqual([
        { status: "failed", error: "Planner 输出未包含有效 JSON" },
        { status: "completed", error: null },
      ]);
    } finally {
      await app.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("aborts TaskRunner immediately on quota_exhausted / auth_error (even with open possibilities) and pauses Suisei scheduler until config changes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-quota-auth-"));
    try {
      const env = setupEnv(tempDir);
      const originFact = env.graph.listFacts(env.task.id)[0]!;
      const pOpen = env.graph.declarePossibility({
        taskId: env.task.id,
        description: "已存在尚未认领的 open 方向",
        from: [originFact.id],
        path: "recon/open",
      });

      let quotaPlannerCalls = 0;
      let quotaSubagentCalls = 0;
      const quotaPlanner: Planner = {
        async plan(): Promise<Plan> {
          quotaPlannerCalls += 1;
          throw new LlmApiError("MiniMax API Error: 已达到 Token Plan 用量上限 (2056)", {
            retryExhausted: false,
            retryAttempts: 0,
          });
        },
      };
      runPromptHook = async () => {
        quotaSubagentCalls += 1;
        return "{}";
      };

      const quotaRunner = new TaskRunner({
        graph: env.graph,
        repos: env.repos,
        checker: env.checker,
        orchestrator: env.orchestrator,
        planner: quotaPlanner,
        supervisor: new SupervisorRuntime({
          graph: env.graph,
          orchestrator: env.orchestrator,
          repos: env.repos,
          workspaces: env.workspaces,
        }),
        maxRounds: 5,
        maxDispatchPerRound: 2,
        watchdogIntervalMs: 0,
      });

      const quotaSummary = await quotaRunner.run(env.task.id);
      expect(quotaSummary.rounds).toBe(1);
      expect(quotaSummary.deferredReason).toContain("2056");
      expect(quotaSummary.deferredErrorKind).toBe("quota_exhausted");
      expect(quotaPlannerCalls).toBe(3);
      expect(quotaSubagentCalls).toBe(0);
      expect(env.graph.getPossibility(pOpen.id)?.owner).toBeNull();

      // Now verify auth_error retries up to 3 LLM errors across rounds/dispatches then defers without stopping.
      let authPlannerCalls = 0;
      let authSubagentCalls = 0;
      const authPlanner: Planner = {
        async plan(): Promise<Plan> {
          authPlannerCalls += 1;
          return { declare: [], dispatch: [pOpen.id], reasoning: "try open line" };
        },
      };
      runPromptHook = async () => {
        authSubagentCalls += 1;
        throw new LlmApiError("401 Unauthorized: invalid_api_key", {
          retryExhausted: false,
          retryAttempts: 0,
        });
      };

      const authRunner = new TaskRunner({
        graph: env.graph,
        repos: env.repos,
        checker: env.checker,
        orchestrator: env.orchestrator,
        planner: authPlanner,
        supervisor: new SupervisorRuntime({
          graph: env.graph,
          orchestrator: env.orchestrator,
          repos: env.repos,
          workspaces: env.workspaces,
        }),
        maxRounds: 5,
        maxDispatchPerRound: 2,
        watchdogIntervalMs: 0,
      });

      const authSummary = await authRunner.run(env.task.id);
      expect(authSummary.rounds).toBe(3);
      expect(authSummary.deferredReason).toContain("401 Unauthorized");
      expect(authSummary.deferredErrorKind).toBe("retry_exhausted");
      expect(authPlannerCalls).toBe(3);
      expect(authSubagentCalls).toBe(3);

      // End-to-end Suisei scheduler pause on quota_exhausted + recovery after notifyConfigChanged().
      const dbPath = join(tempDir, "suisei-quota.db");
      const app = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        log: () => undefined,
      });
      try {
        const proj = app.graph.createProject("QuotaPause");
        const task1 = app.graph.createTask({
          projectId: proj.id,
          title: "task-quota-pause-1",
          origin: "origin-1",
          goals: [{ description: "flag 1", checkerKind: "llm" }],
        });
        const task2 = app.graph.createTask({
          projectId: proj.id,
          title: "task-quota-resume-2",
          origin: "origin-2",
          goals: [{ description: "flag 2", checkerKind: "manual" }],
        });

        let failQuota = true;
        let task1Calls = 0;
        let task2Calls = 0;
        runPromptHook = async (_tools, prompt) => {
          if (prompt.includes("task-quota-pause-1")) {
            task1Calls += 1;
            if (failQuota) {
              throw new LlmApiError("MiniMax API Error: 已达到 Token Plan 用量上限 (2056)", {
                retryExhausted: false,
                retryAttempts: 0,
              });
            }
          }
          if (prompt.includes("task-quota-resume-2")) {
            task2Calls += 1;
          }
          return JSON.stringify({ declare: [], dispatch: [], reasoning: "done" });
        };

        app.updateRuntimeSettings({
          maxConcurrentTasks: 1,
          maxConcurrentRemoteTasks: 1,
          maxConcurrentLocalTasks: 1,
          autoScheduleEnabled: true,
        });
        app.scheduler.enqueue([task1.id, task2.id]);

        for (let i = 0; i < 40; i += 1) {
          if (task1Calls >= 3 && !app.isTaskRunning(task1.id)) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await new Promise((resolve) => setTimeout(resolve, 60));

        // task1 retried 3 times, returned to queue bottom behind task2, and scheduler paused globally so task2 has not run yet!
        expect(task1Calls).toBe(3);
        expect(task2Calls).toBe(0);
        expect(
          app.repos.schedulerQueue.list().map((e) => ({ id: e.taskId, status: e.status })),
        ).toEqual([
          { id: task2.id, status: "queued" },
          { id: task1.id, status: "queued" },
        ]);

        // Clearing quota pause via notifyConfigChanged lets queued tasks run immediately.
        failQuota = false;
        app.scheduler.notifyConfigChanged();
        for (let i = 0; i < 50; i += 1) {
          if (task2Calls > 0 && !app.isTaskRunning(task2.id)) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(task2Calls).toBeGreaterThanOrEqual(1);
      } finally {
        await app.close().catch(() => undefined);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("defers after 3 generic LLM API errors (kind='other') or 3 exhausted transient errors without stopping the task", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-llm-other-defer-"));
    try {
      const env = setupEnv(tempDir);
      const originFact = env.graph.listFacts(env.task.id)[0]!;
      const p1 = env.graph.declarePossibility({
        taskId: env.task.id,
        description: "Test line for generic LLM error deferral",
        from: [originFact.id],
        path: "recon/other",
      });

      let plannerCalls = 0;
      const planner: Planner = {
        async plan(): Promise<Plan> {
          plannerCalls += 1;
          return { declare: [], dispatch: [p1.id], reasoning: "dispatch p1" };
        },
      };

      let subagentCalls = 0;
      runPromptHook = async () => {
        subagentCalls += 1;
        throw new LlmApiError("400 invalid_request_error: bad payload", {
          retryExhausted: false,
          retryAttempts: 0,
        });
      };

      const runner = new TaskRunner({
        graph: env.graph,
        repos: env.repos,
        checker: env.checker,
        orchestrator: env.orchestrator,
        planner,
        supervisor: new SupervisorRuntime({
          graph: env.graph,
          orchestrator: env.orchestrator,
          repos: env.repos,
          workspaces: env.workspaces,
        }),
        maxRounds: 5,
        maxDispatchPerRound: 1,
        watchdogIntervalMs: 0,
      });

      const summary = await runner.run(env.task.id);
      expect(plannerCalls).toBe(3);
      expect(subagentCalls).toBe(3);
      expect(summary.deferredReason).toContain("400 invalid_request_error");
      expect(summary.deferredErrorKind).toBe("retry_exhausted");
      expect(env.graph.getTask(env.task.id)?.status).toBe("active");
      expect(env.graph.getPossibility(p1.id)?.owner).toBeNull();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves planner @new:<index> dispatch references and skips backfilling excluded open lines", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-plan-new-idx-"));
    try {
      const { repos, graph, checker, workspaces, task, orchestrator } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;

      const planner: Planner = {
        async plan(): Promise<Plan> {
          return {
            declare: [
              { description: "探索路径 A", from: [originFact.id], path: "recon/a" },
              { description: "探索路径 B", from: [originFact.id], path: "recon/b" },
              { description: "暂时保留的路径 C", from: [originFact.id], path: "recon/c" },
            ],
            dispatch: ["@new:1", "@new:0"],
            reasoning: "只并行 B 与 A，暂不派发 C",
          };
        },
      };

      const dispatchedPaths: string[] = [];
      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("探索路径 B")) dispatchedPaths.push("recon/b");
        else if (prompt.includes("探索路径 A")) dispatchedPaths.push("recon/a");
        else if (prompt.includes("暂时保留的路径 C")) dispatchedPaths.push("recon/c");
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor: new SupervisorRuntime({
          graph,
          orchestrator,
          repos,
          workspaces,
        }),
        maxSubagents: 2,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
      });

      await runner.run(task.id);

      expect(dispatchedPaths).toEqual(["recon/b", "recon/a"]);
      const pC = graph.listPossibilities(task.id).find((p) => p.path === "recon/c");
      expect(pC).toBeDefined();
      expect(pC?.owner).toBeNull();
      const subRuns = repos.agentRuns.listByTask(task.id).filter((r) => r.kind === "subagent");
      expect(subRuns.map((r) => r.possibilityPath)).toEqual(["recon/b", "recon/a"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("retries LLM supervisor once with repair prompt when initial response lacks valid JSON", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-llm-sup-repair-"));
    try {
      const { repos, graph, workspaces, task } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "主 Web SQL 注入探测",
        from: [originFact.id],
        path: "vuln/sqli",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "重复 Web SQL 注入探测",
        from: [originFact.id],
        path: "vuln/sqli-dup",
      });
      graph.claimPossibility(p1.id, "agent-1");
      graph.claimPossibility(p2.id, "agent-2");

      const allPoss = graph.getGraph(task.id).possibilities;
      const prompts: string[] = [];
      runPromptHook = async (_tools, prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) {
          return "我认为第二条探索线和第一条存在语义重复，请终止第二条。";
        }
        return JSON.stringify({
          terminate: [p2.id],
          stalled: [],
          unaddressedGoals: [],
          replan: false,
          reasoning: "repaired supervisor JSON output",
        });
      };

      const llmSupervisor = new LlmSupervisor({
        model: "openai/gpt-5-mini",
        repos,
        resolveCwd: (tid) => workspaces.workspace(tid),
      });

      const verdict = await llmSupervisor.review({
        taskId: task.id,
        taskTitle: task.title,
        goals: graph.listGoals(task.id),
        active: allPoss,
        openPossibilities: [],
        facts: [originFact],
        ruleDecision: {
          terminate: [],
          stalled: [],
          replan: false,
          unaddressedGoals: [],
          reasoning: "gray zone",
        },
        round: 1,
      });

      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("没有输出有效 JSON");
      expect(verdict.terminate).toEqual([p2.id]);
      expect(verdict.reasoning).toBe("repaired supervisor JSON output");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("releases orphaned claimed possibilities across interrupted active tasks in Suisei.recoverStaleState()", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-recover-orphans-"));
    const dbPath = join(tempDir, "suisei.db");
    try {
      const db = new Database(dbPath);
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("RecoverOrphans");
      const task = graph.createTask({
        projectId: project.id,
        title: "orphan-task",
        origin: "ctf",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      graph.setTaskStatus(task.id, "active");
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pOrphan = graph.declarePossibility({
        taskId: task.id,
        description: "crashed subagent claim",
        from: [origin.id],
        path: "recon/orphan",
      });
      const pConcluded = graph.declarePossibility({
        taskId: task.id,
        description: "already concluded claim",
        from: [origin.id],
        path: "recon/done",
      });
      const fDone = graph.addFact({
        taskId: task.id,
        content: "verified port 80",
        path: "recon/done",
        origin: "agent",
      })!;
      graph.claimPossibility(pOrphan.id, "dead-subagent-1");
      graph.claimPossibility(pConcluded.id, "done-subagent-2");
      graph.concludePossibility({ possibilityId: pConcluded.id, factId: fDone.id });
      db.close();

      const app = new Suisei({
        databasePath: dbPath,
        dataRoot: tempDir,
        log: () => undefined,
      });
      try {
        expect(app.graph.getPossibility(pOrphan.id)?.owner).toBeNull();
        expect(app.graph.getPossibility(pConcluded.id)?.owner).toBe("done-subagent-2");
      } finally {
        await app.close().catch(() => undefined);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("dispatches lexically disjoint lines under same prefix/category and resumes subagents truncated on stopReason=length", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-disjoint-length-"));
    try {
      const { repos, graph, checker, workspaces, task, orchestrator, logs } = setupEnv(tempDir);
      const binFact = graph.addFact({
        taskId: task.id,
        content: "downloaded validator binary sha256=78233ae8",
        path: "recon/validator",
        origin: "agent",
      })!;

      const pInit = graph.declarePossibility({
        taskId: task.id,
        description:
          "审计进入 main 前的初始化与内存改写链：检查 .init_array/.preinit_array、入口 PLT 与 mprotect/mmap",
        from: [binFact.id],
        path: "recon/binary-vm",
      });
      const pSibling = graph.declarePossibility({
        taskId: task.id,
        description:
          "转向还原出题生成器：对比同系列兄弟题 A3-06 的 Go 版二进制以反推加密约定与包装格式",
        from: [binFact.id],
        path: "recon/binary-vm",
      });
      const pHttp = graph.declarePossibility({
        taskId: task.id,
        description:
          "对 Python BaseHTTP 服务进行差分路由探索：测试查询参数、Host 变体、路径穿越与 traceback 泄露",
        from: [binFact.id],
        path: "recon/host-a",
      });

      const planner: Planner = {
        async plan(): Promise<Plan> {
          return {
            declare: [],
            dispatch: [pInit.id, pSibling.id, pHttp.id],
            reasoning: "三个独立正交假设",
          };
        },
      };

      const callCounts = new Map<string, number>();
      runPromptHook = async (_tools, prompt, _ctx, _opts, session) => {
        const tagged = session as { messages: unknown[]; __isSibling?: boolean };
        if (prompt.includes("## 你的任务\n\n转向还原出题生成器") || tagged.__isSibling) {
          tagged.__isSibling = true;
          const seen = (callCounts.get("sibling") ?? 0) + 1;
          callCounts.set("sibling", seen);
          if (seen === 1) {
            // Simulate MiniMax/LLM hitting output token limit inside `thinking` block on first turn.
            session.messages.push({
              role: "assistant",
              stopReason: "length",
              blocks: [{ type: "thinking", thinking: "long reasoning truncated..." }],
            });
            return "";
          }
          expect(prompt).toContain("stopReason=length");
          // Continuation turn rescues verified conclusion instead of finishing empty.
          session.messages.push({
            role: "assistant",
            stopReason: "stop",
            blocks: [{ type: "text", text: "ok" }],
          });
          return JSON.stringify({
            facts: [{ content: "从 A3-06 恢复出 rotl+add 算法", path: "exploit/vm-credential" }],
            possibilities: [],
          });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        log: (level, message) => logs.push({ level, message }),
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor,
        maxSubagents: 3,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
        log: (level, message) => logs.push({ level, message }),
      });

      const summary = await runner.run(task.id);
      const subRuns = repos.agentRuns.listByTask(task.id).filter((r) => r.kind === "subagent");

      // All 3 orthogonal possibilities must be dispatched rather than falsely dropped.
      expect(subRuns).toHaveLength(3);
      expect(subRuns.map((r) => r.possibilityId)).toEqual(
        expect.arrayContaining([pInit.id, pSibling.id, pHttp.id]),
      );

      // Length-truncated subagent was resumed and committed its recovered fact.
      expect(callCounts.get("sibling")).toBe(2);
      expect(summary.factsAdded).toBe(1);
      expect(logs.some((l) => l.message.includes("stopReason=length"))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("replaces unclaimed directions the planner did not re-declare, keeping dispatched ones", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-replace-"));
    try {
      const { repos, graph, checker, workspaces, logs, task, orchestrator } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;

      // Two directions from an earlier round: one still wanted, one abandoned.
      const pWanted = graph.declarePossibility({
        taskId: task.id,
        description: "仍然想做的方向",
        from: [originFact.id],
        path: "cred/ssh",
      });
      const pAbandoned = graph.declarePossibility({
        taskId: task.id,
        description: "已经放弃的方向",
        from: [originFact.id],
        path: "recon/old",
      });

      // The planner re-declares only the direction it still wants, and dispatches it.
      const planner: Planner = {
        async plan(): Promise<Plan> {
          return {
            declare: [
              {
                description: "仍然想做的方向",
                from: [originFact.id],
                path: "cred/ssh",
              },
            ],
            dispatch: [],
            reasoning: "只保留还想做的方向",
          };
        },
      };

      runPromptHook = async () => JSON.stringify({ facts: [], possibilities: [] });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor: new SupervisorRuntime({
          graph,
          orchestrator,
          repos,
          workspaces,
          log: (level, message) => logs.push({ level, message }),
        }),
        maxSubagents: 2,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
        log: (level, message) => logs.push({ level, message }),
      });

      await runner.run(task.id);

      // The abandoned direction leaves the candidate pool before dispatch.
      expect(repos.possibilities.get(pAbandoned.id)?.supersededAt).toBeTruthy();
      // The one the planner re-declared was not superseded and was explored to completion (marked done).
      const storedWanted = repos.possibilities.get(pWanted.id);
      expect(storedWanted?.supersededAt).toBeNull();
      expect(storedWanted?.toFactId).toBeTruthy();
      expect(storedWanted?.concludedAt).toBeTruthy();
      const subRuns = repos.agentRuns.listByTask(task.id).filter((r) => r.kind === "subagent");
      expect(subRuns.map((r) => r.possibilityId)).toEqual([pWanted.id]);
      expect(logs.some((l) => l.message.includes("替换"))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("escalates single-line exploration to LLM supervisor when no new Fact is committed within noFactReviewAfterMs despite fresh heartbeats", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-nofact-"));
    try {
      const { repos, graph, workspaces, task, orchestrator } = setupEnv(tempDir);
      const origin = graph.listFacts(task.id)[0]!;
      const pSingle = graph.declarePossibility({
        taskId: task.id,
        description: "Single line downloading large package sources",
        from: [origin.id],
        path: "recon/product",
      });
      graph.claimPossibility(pSingle.id, "agent_nofact_loop");

      const seenPrompts: string[] = [];
      let llmReviewCount = 0;
      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("你是 Suisei 的 supervisor-agent")) {
          llmReviewCount += 1;
          seenPrompts.push(prompt);
          return JSON.stringify({
            terminate: [],
            keep: [pSingle.id],
            stalled: llmReviewCount >= 2 ? [pSingle.id] : [],
            replan: llmReviewCount >= 2,
            unaddressedGoals: [],
            reasoning: "长期无新 Fact 产出，回收重规划",
          });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };
      const llmSup = new LlmSupervisor({ repos });

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        llmSupervisor: llmSup,
        stallThresholdMs: 10 * 60 * 1000,
        progressReviewAfterMs: 60_000,
        noFactReviewAfterMs: 300_000,
        log: () => undefined,
      });

      const claimedAt = Date.parse(graph.getPossibility(pSingle.id)!.claimedAt!);
      // Fresh lastSeenAt (heartbeat 5s ago), but 6 minutes without any Fact triggers LLM review.
      graph.touchPossibility(pSingle.id);
      const first = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 1,
        nowMs: claimedAt + 360_000,
      });
      expect(first.escalatedToLlm).toBe(true);
      expect(seenPrompts[0]).toContain("noNewFactFor=360s");
      expect(first.decision.stalled).toEqual([]);

      // Another bucket (~2 min later) still without Fact triggers second LLM review and recycles.
      const second = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 1,
        nowMs: claimedAt + 480_000,
      });
      expect(second.escalatedToLlm).toBe(true);
      expect(second.decision.stalled).toEqual([pSingle.id]);
      expect(second.decision.replan).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supersedes a possibility when supervisor_stalled fires after a prior failed/timeout run", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-repeat-stall-"));
    try {
      const { repos, graph, workspaces, task, orchestrator } = setupEnv(tempDir);
      const originFact = graph.listFacts(task.id)[0]!;
      const pRepeat = graph.declarePossibility({
        taskId: task.id,
        description: "反复停滞的已知漏洞验证",
        from: [originFact.id],
        path: "vuln/known-cve",
      });

      // Record a prior failed run for this possibility.
      repos.agentRuns.create({
        id: "agent-prior-fail",
        taskId: task.id,
        kind: "subagent",
        possibilityId: pRepeat.id,
        status: "failed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
        error: "被 Supervisor 回收：探索长时间停滞",
      });

      expect(graph.claimPossibility(pRepeat.id, "agent-second-try")).toBe(true);
      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        stallThresholdMs: 45,
        log: () => undefined,
      });

      const claimedAt = Date.parse(graph.getPossibility(pRepeat.id)!.claimedAt!);
      const inspection = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 2,
        nowMs: claimedAt + 1_000,
      });

      expect(inspection.decision.stalled).toEqual([pRepeat.id]);
      const updated = graph.getPossibility(pRepeat.id)!;
      expect(updated.owner).toBeNull();
      expect(updated.supersededAt).toBeTruthy();
      expect(graph.listOpenPossibilities(task.id).some((p) => p.id === pRepeat.id)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks false Watchdog LLM terminate on non-overlapping/recently-productive lines and steers active tools before stall recycle", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-guardrails-"));
    try {
      const { repos, graph, workspaces, task, orchestrator } = setupEnv(tempDir);
      const origin = graph.listFacts(task.id)[0]!;

      // Two disjoint directions sharing only `web/` prefix and `origin` -> must NOT trigger gray-zone overlap.
      const pDisjointA = graph.declarePossibility({
        taskId: task.id,
        description: "Enumerate WordPress REST API plugins readme and asset manifests cleanly",
        from: [origin.id],
        path: "web/wp-enum",
      });
      const pDisjointB = graph.declarePossibility({
        taskId: task.id,
        description: "Test TSecBench HTTP flag bridge upload JSON schema contract boundaries",
        from: [origin.id],
        path: "web/bridge-probe",
      });

      graph.claimPossibility(pDisjointA.id, "agent_a");
      graph.claimPossibility(pDisjointB.id, "agent_b");

      // Simulate agent_a just committed a recent Fact and both agents are actively running tools.
      const freshFact = graph.addFact({
        taskId: task.id,
        content: "Identified plugin FooBar 1.2.3 via readme",
        path: "web/wp-enum",
        origin: "agent",
        discoveredBy: "agent_a",
        from: [origin.id],
        possibilityId: pDisjointA.id,
      })!;
      expect(freshFact.id).toBeTruthy();

      const steeredMessages: string[] = [];
      (
        orchestrator as unknown as {
          getActiveExecutionStats: () => { isActive: boolean; toolCalls: number; committedFacts: number };
          steerPossibilityAgent: (_tid: string, _pid: string, msg: string) => boolean;
        }
      ).getActiveExecutionStats = () => ({ isActive: true, toolCalls: 14, committedFacts: 0 });
      (
        orchestrator as unknown as {
          steerPossibilityAgent: (_tid: string, _pid: string, msg: string) => boolean;
        }
      ).steerPossibilityAgent = (_tid, _pid, msg) => {
        steeredMessages.push(msg);
        return true;
      };

      const decideRes = decide(
        {
          taskId: task.id,
          active: graph
            .listPossibilities(task.id)
            .filter((p) => p.owner && !p.toFactId && !p.toGoalId),
          facts: graph.listFacts(task.id),
          goals: graph.listGoals(task.id),
          nowMs: Date.now(),
        },
        0.5,
      );
      expect(decideRes.ambiguousPairs ?? []).toHaveLength(0);

      // Even if an aggressive LLM Watchdog suggests terminating pDisjointB and stalling pDisjointA:
      let reviewCall = 0;
      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("你是 Suisei 的 supervisor-agent")) {
          reviewCall += 1;
          return JSON.stringify({
            terminate: [pDisjointB.id],
            stalled: [pDisjointA.id],
            replan: true,
            unaddressedGoals: [],
            reasoning: "aggressive llm kill attempt",
          });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        llmSupervisor: new LlmSupervisor({ repos }),
        stallThresholdMs: 10 * 60 * 1000,
        progressReviewAfterMs: 60_000,
        noFactReviewAfterMs: 300_000,
        log: () => undefined,
      });

      const factTs = Date.parse(freshFact.createdAt);
      // 1) At +6m (> noFactReviewAfterMs 5m): non-paired terminate MUST be blocked, AND active tool
      // agent_a must receive a steer warning instead of being killed immediately on first tick.
      const firstWatchdog = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 1,
        nowMs: factTs + 360_000,
      });
      expect(reviewCall).toBe(1);
      expect(firstWatchdog.decision.terminate).toEqual([]);
      expect(firstWatchdog.decision.stalled).toEqual([]);
      expect(steeredMessages).toHaveLength(1);
      expect(graph.getPossibility(pDisjointA.id)?.owner).toBe("agent_a");
      expect(graph.getPossibility(pDisjointB.id)?.owner).toBe("agent_b");

      // 2) After warning + another bucket (+8m) with still zero new Facts: stall recycle is allowed.
      const secondWatchdog = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 1,
        nowMs: factTs + 480_000,
      });
      expect(reviewCall).toBe(2);
      expect(secondWatchdog.decision.terminate).toEqual([]);
      expect(secondWatchdog.decision.stalled).toEqual([pDisjointA.id]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips active duplicate overlap checks and LLM supervisor wakeups by default while preserving pre-dispatch dedup", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sup-no-active-dup-"));
    try {
      const { repos, graph, workspaces, task, orchestrator } = setupEnv(tempDir);
      const origin = graph.listFacts(task.id)[0]!;

      // Two close gray-zone directions that would overlap under structuralOverlap (>= 0.5 / ambiguousPairs).
      const pActiveA = graph.declarePossibility({
        taskId: task.id,
        description: "探测目标 Web 8080 端口后台登录入口与表单认证逻辑",
        from: [origin.id],
        path: "recon/web",
      });
      const pActiveB = graph.declarePossibility({
        taskId: task.id,
        description: "测试目标 HTTP 8080 端口后台管理面板与登录页面",
        from: [origin.id],
        path: "recon/http",
      });

      graph.claimPossibility(pActiveA.id, "agent_active_a");
      graph.claimPossibility(pActiveB.id, "agent_active_b");

      let llmCalls = 0;
      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("你是 Suisei 的 supervisor-agent")) {
          llmCalls += 1;
          return JSON.stringify({
            terminate: [pActiveB.id],
            stalled: [],
            replan: false,
            unaddressedGoals: [],
            reasoning: "should never be called for active overlap by default",
          });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      // Default checkActiveDuplicates (= false): must skip active overlap and not wake LLM supervisor.
      const supervisor = new SupervisorRuntime({
        graph,
        orchestrator,
        repos,
        workspaces,
        llmSupervisor: new LlmSupervisor({ repos }),
        stallThresholdMs: 10 * 60 * 1000,
        log: () => undefined,
      });

      const inspectRes = await supervisor.inspect(task.id, {
        trigger: "watchdog",
        round: 1,
        nowMs: Date.now() + 10_000,
      });
      expect(llmCalls).toBe(0);
      expect(inspectRes.escalatedToLlm).toBe(false);
      expect(inspectRes.decision.ambiguousPairs ?? []).toEqual([]);
      expect(inspectRes.decision.terminate).toEqual([]);
      expect(graph.getPossibility(pActiveA.id)?.owner).toBe("agent_active_a");
      expect(graph.getPossibility(pActiveB.id)?.owner).toBe("agent_active_b");
      expect(graph.getPossibility(pActiveB.id)?.supersededAt).toBeNull();

      // Pre-dispatch deterministic dedup (selectDistinctForDispatch) must still filter duplicates vs active lines.
      const pCandidateDup = graph.declarePossibility({
        taskId: task.id,
        description: "探测目标 Web 8080 端口后台登录入口与表单认证机制",
        from: [origin.id],
        path: "recon/web",
      });
      const pCandidateFresh = graph.declarePossibility({
        taskId: task.id,
        description: "Inspect PostgreSQL database port 5432 weak credentials",
        from: [origin.id],
        path: "service/postgres",
      });

      const roundRes = await supervisor.inspect(task.id, {
        trigger: "round",
        round: 1,
        preferredDispatch: [pCandidateDup.id, pCandidateFresh.id],
        maxDispatch: 2,
        nowMs: Date.now() + 20_000,
      });
      expect(llmCalls).toBe(0);
      expect(roundRes.escalatedToLlm).toBe(false);
      expect(roundRes.decision.terminate).toEqual([]);
      expect(roundRes.droppedDuplicates.map((d) => d.id)).toEqual([pCandidateDup.id]);
      expect(roundRes.candidates.map((p) => p.id)).toEqual([pCandidateFresh.id]);

      // Deep exploitation lines targeting the same asset/endpoint are staggered (deferred, not dropped)
      // while another deep exploit targeting a different service dispatches concurrently.
      const pgAsset = graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "url",
        name: "http://10.0.177.241:5050",
      });
      const pgAuthFact = graph.addFact({
        taskId: task.id,
        content: "admin session obtained on 10.0.177.241:5050",
        path: "exploit/auth/session",
        assetId: pgAsset.id,
        origin: "agent",
      })!;
      const pPgLine1 = graph.declarePossibility({
        taskId: task.id,
        description: "利用 pgAdmin Postgres server 创建流程尝试 RCE",
        from: [pgAuthFact.id],
        path: "exploit/pgadmin/10.0.177.241:5050/server-create",
      });
      const pPgLine2 = graph.declarePossibility({
        taskId: task.id,
        description: "深挖 pgAdmin 导入导出与文件管理 RCE 面",
        from: [pgAuthFact.id],
        path: "exploit/rce/10.0.177.241/pgadmin",
      });
      const pNexusLine = graph.declarePossibility({
        taskId: task.id,
        description: "验证 10.0.177.240:8081 目录穿越读取敏感文件",
        from: [origin.id],
        path: "exploit/lfi/10.0.177.240:8081",
      });

      const staggerRes = await supervisor.inspect(task.id, {
        trigger: "round",
        round: 2,
        preferredDispatch: [pPgLine1.id, pPgLine2.id, pNexusLine.id],
        maxDispatch: 3,
        nowMs: Date.now() + 30_000,
      });
      // Even with a free 3rd slot (filled by unrelated open pCandidateFresh), pPgLine2 is deferred rather than colliding on 10.0.177.241.
      expect(staggerRes.candidates.map((p) => p.id)).toEqual([
        pPgLine1.id,
        pNexusLine.id,
        pCandidateFresh.id,
      ]);
      expect(staggerRes.droppedDuplicates.some((d) => d.id === pPgLine2.id)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
