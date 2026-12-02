import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  countOpenPossibilities,
  isOpenPossibility,
  listOpenPossibilities,
} from "../graph/open-possibilities.ts";
import { applyChainRules } from "../orchestrator/chain-rules.ts";
import { commitCandidates } from "../orchestrator/commit-candidates.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { buildPlanPrompt, type Plan, type Planner } from "../orchestrator/planner.ts";
import { SupervisorRuntime } from "../orchestrator/supervisor-runtime.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import type { Fact, Possibility } from "../types.ts";

interface MockPromptCtx {
  aborted: Promise<void>;
  isAborted: () => boolean;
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
          ext.__ctx ?? { aborted: new Promise(() => {}), isAborted: () => false },
        )
      : "{}";
    ext.__setText?.(out);
    return out;
  });

  return {
    createSubagentSession: vi.fn(async (options: { customTools?: ToolDefinition[] }) => {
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
      (handle as AgentSessionHandle & { __tools?: ToolDefinition[] }).__tools =
        options.customTools ?? [];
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
    }),
    runPrompt: runPromptFn,
    isAbortError: (error: unknown) =>
      Boolean(
        error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError",
      ),
    runAbortablePrompt: vi.fn(async (handle: AgentSessionHandle, prompt: string) =>
      runPromptFn(handle, prompt),
    ),
    extractAssistantText: (msg: { blocks?: Array<{ type?: string; text?: string }> }) =>
      msg.blocks?.find((b) => b.type === "text")?.text ?? "",
    isEmptyOrTruncatedResponse: () => false,
    isContextOverflowError: () => false,
    resolvePiWebAccessExtensionPath: () => undefined,
  };
});

function makePossibility(overrides: Partial<Possibility> = {}): Possibility {
  return {
    id: overrides.id ?? "pos_1",
    taskId: "t1",
    description: "test direction",
    creator: "main-agent",
    owner: null,
    claimedAt: null,
    lastSeenAt: null,
    toFactId: null,
    toGoalId: null,
    path: "recon/test",
    createdAt: "2026-01-01T00:00:00.000Z",
    concludedAt: null,
    supersededAt: null,
    seq: 1,
    ...overrides,
  };
}

describe("open-possibilities helpers and unbounded explore-and-mark-done lifecycle", () => {
  afterEach(() => {
    runPromptHook = undefined;
  });

  it("counts open possibilities accurately across unclaimed, claimed, concluded, and superseded states", () => {
    const openUnclaimed = makePossibility({ id: "p_open_1" });
    const openClaimed = makePossibility({ id: "p_open_2", owner: "agent-1" });
    const concludedByFact = makePossibility({
      id: "p_fact_done",
      toFactId: "f1",
      concludedAt: "2026-01-01T00:01:00.000Z",
    });
    const concludedByGoal = makePossibility({
      id: "p_goal_done",
      toGoalId: "g1",
      concludedAt: "2026-01-01T00:02:00.000Z",
    });
    const superseded = makePossibility({
      id: "p_superseded",
      supersededAt: "2026-01-01T00:03:00.000Z",
    });

    expect(isOpenPossibility(openUnclaimed)).toBe(true);
    expect(isOpenPossibility(openClaimed)).toBe(true);
    expect(isOpenPossibility(concludedByFact)).toBe(false);
    expect(isOpenPossibility(concludedByGoal)).toBe(false);
    expect(isOpenPossibility(superseded)).toBe(false);

    const list = [openUnclaimed, openClaimed, concludedByFact, concludedByGoal, superseded];
    expect(countOpenPossibilities(list)).toBe(2);
    expect(listOpenPossibilities(list).map((p) => p.id)).toEqual(["p_open_1", "p_open_2"]);
  });

  it("renders open possibilities in Planner and Discovery prompts without cap restrictions", () => {
    const threeOpen = [
      makePossibility({ id: "pos_aaaa1111", path: "recon/a", description: "方向 A" }),
      makePossibility({ id: "pos_bbbb2222", path: "recon/b", description: "方向 B", owner: "ag1" }),
      makePossibility({ id: "pos_cccc3333", path: "recon/c", description: "方向 C" }),
    ];

    const planPrompt = buildPlanPrompt(
      {
        taskId: "t1",
        taskTitle: "Web Test",
        goals: [],
        facts: [],
        possibilities: threeOpen,
      },
      80,
    );
    expect(planPrompt).toContain("## 当前探索方向 (Possibility: 3)");
    expect(planPrompt).not.toContain("禁止新增");

    const subPrompt = buildDiscoveryPrompt({
      possibility: threeOpen[0]!,
      taskId: "t1",
      context: {
        scope: [],
        delta: [],
        pruned: { kept: [], dropped: 0, ancestorsTruncated: false },
        seenFactIds: [],
      },
      goals: [],
      assets: [],
      workspace: "/tmp/ws",
    });
    expect(subPrompt).toContain("mark done");
    expect(subPrompt).not.toContain("探索配额限制");
    expect(subPrompt).not.toContain("系统限制单任务同时最多保留");
  });

  it("allows commitCandidates to declare new possibilities even when 3+ open exist and triggers onFactsCommitted", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("CommitUnbounded");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "start",
      goals: [],
    });
    const origin = graph.listFacts(task.id)[0]!;

    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "dir 1",
      from: [origin.id],
      path: "recon/1",
    });
    const p2 = graph.declarePossibility({
      taskId: task.id,
      description: "dir 2",
      from: [origin.id],
      path: "recon/2",
    });
    graph.declarePossibility({
      taskId: task.id,
      description: "dir 3",
      from: [origin.id],
      path: "recon/3",
    });
    expect(graph.countOpenPossibilities(task.id)).toBe(3);

    const committed = await commitCandidates({
      graph,
      repos,
      taskId: task.id,
      agentKey: "agent-1",
      text: JSON.stringify({
        facts: [{ content: "found /api/debug", path: "recon/api" }],
        possibilities: [{ from: [origin.id], description: "allowed #4", path: "recon/4" }],
      }),
      resolveAsset: (ref) => graph.createAsset({ projectId: project.id, kind: "host", name: ref }),
    });
    expect(committed.written).toHaveLength(1);
    expect(committed.possibilities).toHaveLength(1);
    expect(committed.rejections).toEqual([]);
    expect(graph.countOpenPossibilities(task.id)).toBe(4);

    const withHook = await commitCandidates({
      graph,
      repos,
      taskId: task.id,
      agentKey: "agent-1",
      text: JSON.stringify({
        facts: [{ content: "found admin cred admin:123", path: "cred/admin" }],
        possibilities: [
          { from: [committed.written[0]!.id], description: "allowed #5", path: "exploit/5" },
          { from: [committed.written[0]!.id], description: "allowed #6", path: "exploit/6" },
        ],
      }),
      resolveAsset: (ref) => graph.createAsset({ projectId: project.id, kind: "host", name: ref }),
      onFactsCommitted: (written) => {
        if (written.length > 0) {
          graph.concludePossibility({
            possibilityId: p1.id,
            factIds: written.map((f) => f.id),
          });
        }
      },
    });
    expect(withHook.possibilities).toHaveLength(2);
    expect(withHook.rejections).toEqual([]);
    expect(graph.countOpenPossibilities(task.id)).toBe(5);
    expect(graph.getPossibility(p1.id)?.toFactId).toBe(withHook.written[0]?.id);
    expect(graph.getPossibility(p2.id)?.toFactId).toBeNull();
  });

  it("allows applyChainRules to derive directions beyond 3 open possibilities", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("ChainUnbounded");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "start",
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const origin = graph.listFacts(task.id)[0]!;
    const addFact = (content: string, path: string): Fact =>
      graph.addFact({ taskId: task.id, content, path, origin: "agent" })!;

    graph.declarePossibility({
      taskId: task.id,
      description: "open A",
      from: [origin.id],
      path: "o/a",
    });
    graph.declarePossibility({
      taskId: task.id,
      description: "open B",
      from: [origin.id],
      path: "o/b",
    });
    graph.declarePossibility({
      taskId: task.id,
      description: "open C",
      from: [origin.id],
      path: "o/c",
    });
    expect(graph.countOpenPossibilities(task.id)).toBe(3);

    const credFact = addFact("爆破得到弱口令 admin:ofbiz", "recon/cred");
    const execFact = addFact("发现命令执行 RCE，id 返回 uid=0", "recon/rce");
    const derived = applyChainRules({
      graph,
      repos,
      taskId: task.id,
      facts: [credFact, execFact],
      maxPerBatch: 3,
    });
    expect(derived).toHaveLength(2);
    expect(graph.countOpenPossibilities(task.id)).toBe(5);
  });

  it("allows new declarations alongside existing open possibilities in TaskRunner and marks explored ones done", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-open-unbounded-"));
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
        concurrency: { total: 4 },
        log: () => undefined,
      });

      const project = graph.createProject("OpenUnboundedIntegration");
      const task = graph.createTask({
        projectId: project.id,
        title: "unbounded-task",
        origin: "ctf challenge",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id)[0]!;

      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "探测 /login 认证接口",
        from: [origin.id],
        path: "recon/login",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "检查 /upload 上传功能",
        from: [origin.id],
        path: "vuln/upload",
      });
      const p3 = graph.declarePossibility({
        taskId: task.id,
        description: "审计静态 JS 中的隐藏路由",
        from: [origin.id],
        path: "recon/js",
      });

      let roundSeen = 0;
      const planner: Planner = {
        async plan(input): Promise<Plan> {
          roundSeen += 1;
          if (roundSeen === 1) {
            expect(input.possibilities).toHaveLength(3);
            return {
              declare: [
                { description: "新增第 4 个方向 A", from: [origin.id], path: "vuln/extra-a" },
                { description: "探测 /login 认证接口", from: [origin.id], path: "recon/login" },
                { description: "审计静态 JS 中的隐藏路由", from: [origin.id], path: "recon/js" },
              ],
              dispatch: ["@new:0", p1.id, p3.id],
              reasoning: "保留需要的方向并补充新方向",
            };
          }
          return {
            declare: [{ description: "Round 2 新方向", from: [origin.id], path: "exploit/round2" }],
            dispatch: ["@new:0"],
            reasoning: "继续下一轮",
          };
        },
      };

      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("探测 /login 认证接口")) {
          return JSON.stringify({
            facts: [{ content: "/login 存在登录口但需验证码", path: "recon/login" }],
            possibilities: [],
          });
        }
        if (prompt.includes("审计静态 JS 中的隐藏路由")) {
          return [
            "已完整检查全部 bundle.js 路由，未发现隐藏敏感接口。",
            "```json",
            JSON.stringify({ facts: [], possibilities: [] }),
            "```",
          ].join("\n");
        }
        if (prompt.includes("Round 2 新方向")) {
          return JSON.stringify({
            facts: [{ content: "Round 2 完成新方向验证", path: "exploit/round2" }],
            possibilities: [],
          });
        }
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor: new SupervisorRuntime({ graph, orchestrator, repos, workspaces }),
        maxSubagents: 4,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
        log: () => undefined,
      });

      await runner.run(task.id);

      const allPoss = graph.listPossibilities(task.id);
      const extraA = allPoss.find((p) => p.path === "vuln/extra-a");
      expect(extraA).toBeDefined();
      expect(extraA?.toFactId).toBeTruthy();

      // p2 was omitted from round-1 declare/dispatch, so it was superseded as replaced.
      expect(graph.getPossibility(p2.id)?.supersededAt).toBeTruthy();

      // p1 and p3 were kept and explored -> marked done.
      for (const id of [p1.id, p3.id]) {
        const stored = graph.getPossibility(id)!;
        expect(stored.supersededAt).toBeNull();
        expect(stored.toFactId).toBeTruthy();
        expect(stored.concludedAt).toBeTruthy();
      }

      const p3Conclusion = graph.getFact(graph.getPossibility(p3.id)!.toFactId!);
      expect(p3Conclusion?.content).toContain("未发现隐藏敏感接口");

      const r2Poss = allPoss.find((p) => p.path === "exploit/round2");
      expect(r2Poss).toBeDefined();
      expect(r2Poss?.toFactId).toBeTruthy();
      expect(graph.countOpenPossibilities(task.id)).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
