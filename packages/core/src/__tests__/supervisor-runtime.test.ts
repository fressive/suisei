import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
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
    ) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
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
    runPrompt: vi.fn(async (handle: AgentSessionHandle, prompt: string) => {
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
          )
        : "{}";
      ext.__setText?.(out);
      return out;
    }),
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
        maxRounds: 1,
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
          const progressTool = tools.find((t) => t.name === "record_progress");
          for (let i = 0; i < 4; i++) {
            await new Promise((r) => setTimeout(r, 25));
            if (progressTool) {
              await progressTool.execute(
                `tc_${i}`,
                { phase: "recon/web", goal: `step ${i}` },
                new AbortController().signal,
                () => {},
                {} as never,
              );
            }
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
        maxRounds: 1,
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
          const progressTool = tools.find((t) => t.name === "record_progress");
          await progressTool?.execute(
            "tc_prog",
            { phase: "recon/web", goal: "探测 8080" },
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
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor,
        maxRounds: 2,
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

      // Round 2 planner received supervisor feedback from round 1 watchdog.
      expect(receivedInputs).toHaveLength(2);
      expect(receivedInputs[1]?.supervisorFeedback?.terminate).toContain(p2.id);
      expect(receivedInputs[1]?.supervisorFeedback?.replan).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
