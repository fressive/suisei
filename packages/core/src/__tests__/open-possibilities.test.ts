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
  MAX_OPEN_POSSIBILITIES,
  countOpenPossibilities,
  isOpenPossibility,
  remainingOpenPossibilitySlots,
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

describe("MAX_OPEN_POSSIBILITIES (3) enforcement and explore-and-mark-done lifecycle", () => {
  afterEach(() => {
    runPromptHook = undefined;
  });

  it("counts open possibilities accurately across unclaimed, claimed, concluded, and superseded states", () => {
    expect(MAX_OPEN_POSSIBILITIES).toBe(3);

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
    expect(remainingOpenPossibilitySlots(list)).toBe(1);
    expect(remainingOpenPossibilitySlots([...list, makePossibility({ id: "p_open_3" })])).toBe(0);
  });

  it("instructs Planner and Discovery Subagent prompts to forbid declaring when 3 open possibilities exist", () => {
    const threeOpen = [
      makePossibility({ id: "pos_aaaa1111", path: "recon/a", description: "方向 A" }),
      makePossibility({ id: "pos_bbbb2222", path: "recon/b", description: "方向 B", owner: "ag1" }),
      makePossibility({ id: "pos_cccc3333", path: "recon/c", description: "方向 C" }),
    ];
    const twoOpen = threeOpen.slice(0, 2);

    const planCapped = buildPlanPrompt(
      {
        taskId: "t1",
        taskTitle: "Web Test",
        goals: [],
        facts: [],
        possibilities: threeOpen,
      },
      80,
    );
    expect(planCapped).toContain("3/3");
    expect(planCapped).toContain("禁止新增");
    expect(planCapped).toContain("mark done");

    const planBelow = buildPlanPrompt(
      {
        taskId: "t1",
        taskTitle: "Web Test",
        goals: [],
        facts: [],
        possibilities: twoOpen,
      },
      80,
    );
    expect(planBelow).toContain("2/3");
    expect(planBelow).toContain("可再新增 1 个");

    const subPromptCapped = buildDiscoveryPrompt({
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
      openPossibilityCount: 3,
    });
    expect(subPromptCapped).toContain("mark done");
    expect(subPromptCapped).toContain("探索配额限制 (3/3)");
    expect(subPromptCapped).toContain("`possibilities` 必须留空 `[]`");
  });

  it("enforces the 3-open-possibility cap in commitCandidates and frees slots via onFactsCommitted", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("CommitCap");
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

    // Without concluding p1, candidate possibility must be rejected while fact lands.
    const blocked = await commitCandidates({
      graph,
      repos,
      taskId: task.id,
      agentKey: "agent-1",
      text: JSON.stringify({
        facts: [{ content: "found /api/debug", path: "recon/api" }],
        possibilities: [{ from: [origin.id], description: "blocked #4", path: "recon/4" }],
      }),
      resolveAsset: (ref) => graph.createAsset({ projectId: project.id, kind: "host", name: ref }),
    });
    expect(blocked.written).toHaveLength(1);
    expect(blocked.possibilities).toEqual([]);
    expect(blocked.rejections[0]?.reason).toContain("上限 3");
    expect(graph.countOpenPossibilities(task.id)).toBe(3);

    // When onFactsCommitted concludes p1 (3 -> 2 open), 1 new possibility fits and #4 is rejected.
    const partial = await commitCandidates({
      graph,
      repos,
      taskId: task.id,
      agentKey: "agent-1",
      text: JSON.stringify({
        facts: [{ content: "found admin cred admin:123", path: "cred/admin" }],
        possibilities: [
          { from: [blocked.written[0]!.id], description: "allowed #3", path: "exploit/3" },
          { from: [blocked.written[0]!.id], description: "blocked extra #4", path: "exploit/4" },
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
    expect(partial.possibilities).toHaveLength(1);
    expect(partial.rejections).toHaveLength(1);
    expect(partial.rejections[0]?.reason).toContain("禁止新增");
    expect(graph.countOpenPossibilities(task.id)).toBe(3);
    expect(graph.getPossibility(p1.id)?.toFactId).toBe(partial.written[0]?.id);
    expect(graph.getPossibility(p2.id)?.toFactId).toBeNull();
  });

  it("caps applyChainRules to remaining open-possibility capacity (max 3)", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("ChainCap");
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
      description: "open 1",
      from: [origin.id],
      path: "a",
    });
    graph.declarePossibility({
      taskId: task.id,
      description: "open 2",
      from: [origin.id],
      path: "b",
    });
    const superseded = graph.declarePossibility({
      taskId: task.id,
      description: "superseded 0",
      from: [origin.id],
      path: "s",
    });
    repos.possibilities.supersedeUnclaimed(task.id, [], "2026-01-01T00:00:00.000Z");
    expect(repos.possibilities.get(superseded.id)?.supersededAt).toBeTruthy();

    // Seed 2 real open lines cleanly (after superseding old test batch, open = 0; declare 2 open).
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
    expect(graph.countOpenPossibilities(task.id)).toBe(2);

    const credFact = addFact("爆破得到弱口令 admin:ofbiz", "recon/cred");
    const execFact = addFact("发现命令执行 RCE，id 返回 uid=0", "recon/rce");
    const derived = applyChainRules({
      graph,
      repos,
      taskId: task.id,
      facts: [credFact, execFact],
      maxPerBatch: 3,
    });
    // Only 1 slot remained (3 - 2 = 1), so only 1 direction may be added.
    expect(derived).toHaveLength(1);
    expect(graph.countOpenPossibilities(task.id)).toBe(3);

    // At 3 open possibilities, subsequent facts derive 0 directions.
    const lfiFact = addFact("利用任意文件读取拿到 /etc/passwd", "recon/lfi");
    expect(applyChainRules({ graph, repos, taskId: task.id, facts: [lfiFact] })).toEqual([]);
  });

  it("blocks new declarations at 3 open in TaskRunner, explores & marks all 3 done, and unlocks round 2", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-open-cap-"));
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

      const project = graph.createProject("OpenCapIntegration");
      const task = graph.createTask({
        projectId: project.id,
        title: "cap-task",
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

      const seenOpenInSubagent: string[] = [];
      let roundSeen = 0;
      const planner: Planner = {
        async plan(input): Promise<Plan> {
          roundSeen += 1;
          if (roundSeen === 1) {
            expect(input.possibilities).toHaveLength(3);
            return {
              declare: [
                { description: "非法第 4 个方向 A", from: [origin.id], path: "vuln/extra-a" },
                { description: "非法第 4 个方向 B", from: [origin.id], path: "vuln/extra-b" },
              ],
              dispatch: ["@new:0", p1.id],
              reasoning: "尝试在已有 3 个 open 时越界新增",
            };
          }
          // Round 2: all 3 should now be marked done -> openCount === 0 -> new declare allowed.
          expect(input.possibilities.filter(isOpenPossibility)).toHaveLength(0);
          return {
            declare: [{ description: "Round 2 新方向", from: [origin.id], path: "exploit/round2" }],
            dispatch: ["@new:0"],
            reasoning: "前 3 个已结题，新增下一步",
          };
        },
      };

      runPromptHook = async (_tools, prompt) => {
        if (prompt.includes("探索配额限制 (3/3)")) {
          seenOpenInSubagent.push(prompt);
        }
        if (prompt.includes("探测 /login 认证接口")) {
          return JSON.stringify({
            facts: [{ content: "/login 存在登录口但需验证码", path: "recon/login" }],
            // Also try sneaking in another direction while open count was 3 -> slots depend on conclusion:
            // once p1 concludes (3 -> 2? wait p2/p3 still unclaimed), let's keep possibilities [] here
            // and test empty-return mark-done on p2 and prose-return mark-done on p3.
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
        // p2 finishes normally with empty facts/possibilities -> orchestrator must still mark it done.
        return JSON.stringify({ facts: [], possibilities: [] });
      };

      const logs: Array<{ level: string; message: string }> = [];
      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        supervisor: new SupervisorRuntime({ graph, orchestrator, repos, workspaces }),
        maxRounds: 2,
        maxDispatchPerRound: 3,
        watchdogIntervalMs: 0,
        log: (level, message) => logs.push({ level, message }),
      });

      await runner.run(task.id);

      // Illegal round-1 declarations were blocked and logged.
      const allPoss = graph.listPossibilities(task.id);
      expect(allPoss.some((p) => p.path === "vuln/extra-a")).toBe(false);
      expect(allPoss.some((p) => p.path === "vuln/extra-b")).toBe(false);
      expect(logs.some((l) => l.level === "warn" && l.message.includes("禁止新增方向"))).toBe(true);
      expect(seenOpenInSubagent).toHaveLength(3);

      // None of p1/p2/p3 were discarded via supersede; all 3 were explored & marked done.
      for (const id of [p1.id, p2.id, p3.id]) {
        const stored = graph.getPossibility(id)!;
        expect(stored.supersededAt).toBeNull();
        expect(stored.toFactId).toBeTruthy();
        expect(stored.concludedAt).toBeTruthy();
      }

      // p3's completion fact carries its summary prose rather than raw JSON.
      const p3Conclusion = graph.getFact(graph.getPossibility(p3.id)!.toFactId!);
      expect(p3Conclusion?.content).toContain("未发现隐藏敏感接口");

      // Round 2 new direction WAS allowed and concluded after round 1 marked all 3 done.
      const r2Poss = allPoss.find((p) => p.path === "exploit/round2");
      expect(r2Poss).toBeDefined();
      expect(r2Poss?.toFactId).toBeTruthy();
      expect(graph.countOpenPossibilities(task.id)).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
