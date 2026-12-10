import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import {
  buildPlanPrompt,
  type Plan,
  type PlanInput,
  type Planner,
} from "../orchestrator/planner.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { markContainerAssetsStopped, recordContainerAddresses } from "../plugins/sync.ts";
import { createPluginRegistry } from "../plugins/types.ts";
import type { AgentSessionHandle } from "../agent/pi-runtime.ts";

interface MockHookContext {
  cwd?: string;
  systemPrompt?: string;
  supportsImages?: boolean;
  sandbox?: {
    onBashActivity?: (event: {
      phase: "start" | "output" | "heartbeat" | "end";
      command: string;
    }) => void;
  };
  emitTranscriptTick: () => void;
  aborted: Promise<void>;
}

let sessionHook:
  | ((customTools: ToolDefinition[], prompt: string, ctx: MockHookContext) => Promise<string>)
  | undefined;

vi.mock("../agent/pi-runtime.ts", () => {
  return {
    createSubagentSession: vi.fn(
      async (options: {
        cwd?: string;
        systemPrompt?: string;
        customTools?: ToolDefinition[];
        supportsImages?: boolean;
        sandbox?: MockHookContext["sandbox"];
      }) => {
        const listeners = new Set<(event: unknown) => void>();
        let abortedResolve: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          abortedResolve = resolve;
        });
        let text = "";
        const handle: AgentSessionHandle & {
          __options?: typeof options;
          __aborted?: Promise<void>;
          __listeners?: Set<(event: unknown) => void>;
          __setText?: (value: string) => void;
        } = {
          session: {
            messages: [],
            subscribe: (fn: (event: unknown) => void) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            prompt: async () => {},
            dispose: () => {},
            abort: async () => {
              abortedResolve?.();
            },
            getLastAssistantText: () => text,
          } as unknown as AgentSessionHandle["session"],
          supportsImages: options.supportsImages,
          lastText: () => text,
          abort: async () => {
            abortedResolve?.();
          },
          dispose: () => {},
        };
        handle.__options = options;
        handle.__aborted = aborted;
        handle.__listeners = listeners;
        handle.__setText = (value: string) => {
          text = value;
        };
        return handle;
      },
    ),
    runPrompt: vi.fn(async (handle: AgentSessionHandle, prompt: string) => {
      const ext = handle as AgentSessionHandle & {
        __options?: {
          cwd?: string;
          systemPrompt?: string;
          customTools?: ToolDefinition[];
          supportsImages?: boolean;
          sandbox?: MockHookContext["sandbox"];
        };
        __aborted?: Promise<void>;
        __listeners?: Set<(event: unknown) => void>;
        __setText?: (value: string) => void;
      };
      const ctx: MockHookContext = {
        cwd: ext.__options?.cwd,
        systemPrompt: ext.__options?.systemPrompt,
        supportsImages: ext.supportsImages,
        sandbox: ext.__options?.sandbox,
        aborted: ext.__aborted ?? new Promise(() => {}),
        emitTranscriptTick: () => {
          for (const listener of ext.__listeners ?? []) {
            listener({ type: "tool_execution_end" });
          }
        },
      };
      const out = sessionHook
        ? await sessionHook(ext.__options?.customTools ?? [], prompt, ctx)
        : "{}";
      ext.__setText?.(out);
      return out;
    }),
    isAbortError: () => false,
    runAbortablePrompt: vi.fn(async () => "{}"),
  };
});

describe("agent guardrails & lifecycle isolation", () => {
  it("retires old container addresses, detects same-IP restarts, and rotates progress.log", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-epoch-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const workspaces = new WorkspaceManager(tempDir);

      const project = graph.createProject("Epoch Project");
      const task = graph.createTask({
        projectId: project.id,
        title: "b-03",
        origin: "ctf",
        externalId: "b-03",
      });

      const first = recordContainerAddresses(graph, repos, task, ["10.0.165.0:80"], {
        workspaces,
        recordResetFact: true,
      });
      expect(first.restarted).toBe(false);
      expect(graph.getTask(task.id)?.meta?.containerEpoch).toBe(1);

      const log = new ProgressLog(workspaces.taskRoot(task.id));
      log.append({ phase: "recon/internal", goal: "found 172.19.0.3 OA service" });

      const originFact = graph.addAnchoredFact({
        taskId: task.id,
        content: "entry site",
        path: "__origin__",
        origin: "system",
      })!;
      const staleIpPossibility = graph.declarePossibility({
        taskId: task.id,
        description: "测试 172.19.0.3:8080 面板或 /tmp/relay7.pl 中继",
        path: "lateral/panel",
        from: [originFact.id],
      });
      const durablePossibility = graph.declarePossibility({
        taskId: task.id,
        description: "检查入口站点的文件包含或后台上传点",
        path: "vuln/web",
        from: [originFact.id],
      });

      // Restart after close even with the exact same IP increments epoch and archives progress.log.
      markContainerAssetsStopped(graph, task);
      const sameIpRestart = recordContainerAddresses(graph, repos, task, ["10.0.165.0:80"], {
        workspaces,
        recordResetFact: true,
      });
      expect(sameIpRestart.restarted).toBe(true);
      expect(sameIpRestart.containerEpoch).toBe(2);
      expect(repos.possibilities.get(staleIpPossibility.id)?.supersededAt).toBeTruthy();
      expect(repos.possibilities.get(durablePossibility.id)?.supersededAt).toBeNull();
      expect(sameIpRestart.archivedProgressPath).toBeTruthy();
      expect(existsSync(sameIpRestart.archivedProgressPath!)).toBe(true);
      expect(readFileSync(sameIpRestart.archivedProgressPath!, "utf8")).toContain("172.19.0.3");
      expect(log.read()).toContain("container-reset (epoch 2)");

      // Switching to a different IP retires the old active asset cleanly.
      const switched = recordContainerAddresses(
        graph,
        repos,
        graph.getTask(task.id)!,
        ["10.0.165.2:80"],
        { workspaces, recordResetFact: true },
      );
      expect(switched.restarted).toBe(true);
      expect(switched.containerEpoch).toBe(3);

      const assets = graph.listTaskAssets(task.id);
      const oldAsset = assets.find((a) => a.name === "10.0.165.0:80");
      const newAsset = assets.find((a) => a.name === "10.0.165.2:80");
      expect(oldAsset?.meta["container_status"]).toBe("stopped");
      expect(oldAsset?.state).toBe("unknown");
      expect(newAsset?.meta["container_status"]).toBe("available");
      expect(newAsset?.state).toBe("alive");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("isolates subagent cwd, blocks sibling /24 facts, converges platform tools, and protects shared container close", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-guard-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checkerRegistry = new CheckerRegistry();
      const submittedToChecker: string[] = [];

      checkerRegistry.register({
        name: "tsec-submit",
        async verify(ctx) {
          submittedToChecker.push(ctx.result);
          return {
            passed: ctx.result === "flag{two}",
            accepted: ctx.result === "flag{one}",
            reason: `checked ${ctx.result}`,
          };
        },
      });
      const checker = new CheckerService(graph, repos, checkerRegistry);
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
          submit: async () => ({ submitted: true, correct: false }),
          closeContainer: async () => {
            closedCount += 1;
            return { closed: true };
          },
          asChecker: () => checkerRegistry.get("tsec-submit")!,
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

      const project = graph.createProject("Guard Project", {
        settings: {
          platform: { kind: "tsec-benchmark", baseUrl: "https://tsec.test", token: "tok" },
        },
      });
      const task = graph.createTask({
        projectId: project.id,
        title: "b-02",
        origin: "ctf",
        externalId: "b-02",
        goals: [
          {
            description: "拿全部 flag",
            checkerKind: "programmatic",
            checkerName: "tsec-submit",
            criteria: "platform accepts flags",
          },
        ],
      });
      recordContainerAddresses(graph, repos, task, ["10.0.165.1:80"]);

      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "agent 1 explore",
        from: [origin.id],
        path: "recon/web",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "agent 2 explore",
        from: [origin.id],
        path: "recon/api",
      });

      const seenCwds = new Map<string, string>();
      const seenTools = new Map<string, string[]>();
      const seenSystemPrompts = new Map<string, string>();
      let releaseBarrier!: () => void;
      const bothEntered = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      let entered = 0;

      sessionHook = async (tools, prompt, ctx) => {
        const key = prompt.includes("agent 1 explore") ? "agent-1" : "agent-2";
        seenCwds.set(key, ctx.cwd ?? "");
        seenTools.set(
          key,
          tools.map((t) => t.name),
        );
        seenSystemPrompts.set(key, ctx.systemPrompt ?? "");

        entered += 1;
        if (entered === 2) {
          releaseBarrier();
        }
        await bothEntered;

        if (key === "agent-1") {
          const closeTool = tools.find((t) => t.name === "container")!;
          const closeRes = await closeTool.execute(
            "close-attempt",
            { action: "close" },
            undefined,
            undefined,
            undefined as never,
          );
          expect(closeRes.isError).toBe(true);

          const factTool = tools.find((t) => t.name === "record_fact")!;
          // Sibling container /24 IP must be rejected.
          const siblingRes = await factTool.execute(
            "sib-1",
            {
              content: "10.0.165.2:80 运行 PyDash 服务",
              path: "recon/lateral",
              asset: "10.0.165.2:80",
            },
            undefined,
            undefined,
            undefined as never,
          );
          expect(siblingRes.isError).toBe(true);

          // Own entrypoint & internal 172.x Docker network must be allowed.
          const ownRes = await factTool.execute(
            "own-1",
            {
              content: "10.0.165.1:80 存在后台接口",
              path: "recon/web",
              asset: "10.0.165.1:80",
            },
            undefined,
            undefined,
            undefined as never,
          );
          expect(ownRes.isError).toBeFalsy();

          const internalRes = await factTool.execute(
            "int-1",
            {
              content: "容器内部发现 172.19.0.3:6379 Redis 服务",
              path: "recon/internal",
              asset: "172.19.0.3:6379",
            },
            undefined,
            undefined,
            undefined as never,
          );
          expect(internalRes.isError).toBeFalsy();
          // Emit plain non-flag batch: judgeOpenGoals must NOT submit recon sentences to tsec-submit!
          return JSON.stringify({ facts: [], possibilities: [] });
        }

        // Batch fallback must also enforce cross-container guard.
        return JSON.stringify({
          facts: [
            {
              content: "误扫兄弟容器 10.0.165.0:80 发现服务",
              path: "recon/net",
              asset: "10.0.165.0:80",
            },
          ],
          possibilities: [],
        });
      };

      const [r1, r2] = await Promise.all([
        orchestrator.dispatch({
          taskId: task.id,
          possibility: { ...p1, sources: [origin.id] },
          agentKey: "agent-1",
        }),
        orchestrator.dispatch({
          taskId: task.id,
          possibility: { ...p2, sources: [origin.id] },
          agentKey: "agent-2",
        }),
      ]);

      expect(closedCount).toBe(0);
      expect(seenCwds.get("agent-1")).not.toBe(seenCwds.get("agent-2"));
      expect(seenCwds.get("agent-1")?.startsWith(workspaces.workspace(task.id))).toBe(true);
      expect(seenSystemPrompts.get("agent-1")).toContain("10.0.165.1:80");
      expect(seenTools.get("agent-1")).toContain("submit_result");
      expect(seenTools.get("agent-1")).not.toContain("submit_flag");
      expect(r1.committed.map((f) => f.content)).toEqual([
        "10.0.165.1:80 存在后台接口",
        "容器内部发现 172.19.0.3:6379 Redis 服务",
      ]);
      expect(r2.committed).toHaveLength(0);
      expect(r2.rejected[0]?.reason).toContain("10.0.165.0");
      expect(submittedToChecker).toEqual([]);
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("ignores transcript noise in lastSeenAt and skips already-accepted flags in fallback checking", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-hb-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checkerRegistry = new CheckerRegistry();
      const verified: string[] = [];

      checkerRegistry.register({
        name: "tsec-submit",
        async verify(ctx) {
          verified.push(ctx.result);
          return { passed: ctx.result === "flag{new}", reason: "ok" };
        },
      });
      const checker = new CheckerService(graph, repos, checkerRegistry);
      const workspaces = new WorkspaceManager(tempDir);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        log: () => undefined,
      });

      const project = graph.createProject("Heartbeat & Planner Project");
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
        externalId: "b-01",
        goals: [
          {
            description: "拿 flag",
            checkerKind: "programmatic",
            checkerName: "tsec-submit",
            criteria: "accept",
          },
        ],
      });
      const goal = graph.listGoals(task.id)[0]!;
      graph.addFact({
        taskId: task.id,
        content: `checker 确认 goal ${goal.id} 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 flag: flag{old}`,
        path: `validation/${goal.id}`,
        origin: "system",
        discoveredBy: "checker",
      });

      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pos = graph.declarePossibility({
        taskId: task.id,
        description: "check heartbeat and flag skip",
        from: [origin.id],
        path: "exploit/web",
      });

      let seenBeforeTranscript: string | null | undefined;
      let seenAfterTranscript: string | null | undefined;
      let seenAfterFact: string | null | undefined;

      sessionHook = async (tools, _prompt, ctx) => {
        seenBeforeTranscript = graph.getPossibility(pos.id)?.lastSeenAt;
        ctx.emitTranscriptTick();
        seenAfterTranscript = graph.getPossibility(pos.id)?.lastSeenAt;

        await new Promise((r) => setTimeout(r, 10));
        const factTool = tools.find((t) => t.name === "record_fact")!;
        await factTool.execute(
          "f-1",
          { content: "旧接口出现 flag{old} 以及新凭据 flag{new}", path: "exploit/web" },
          undefined,
          undefined,
          undefined as never,
        );
        seenAfterFact = graph.getPossibility(pos.id)?.lastSeenAt;
        return "{}";
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...pos, sources: [origin.id] },
        agentKey: "agent-hb",
      });

      expect(seenBeforeTranscript).toBeTruthy();
      expect(seenAfterTranscript).toBe(seenBeforeTranscript);
      expect(seenAfterFact).toBeTruthy();
      expect(seenAfterFact).not.toBe(seenAfterTranscript);
      expect(verified).toEqual(["flag{new}"]);
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("injects the on-demand tool routing table into Orchestrator subagent systemPrompt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tools-sys-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const toolsDir = join(tempDir, "suisei-tools");
      mkdirSync(toolsDir, { recursive: true });
      const { writeFileSync } = await import("node:fs");
      writeFileSync(
        join(toolsDir, "web-enum.txt"),
        "MOCK_TOOLS_LIST\n  ffuf --help\n  tesseract --psm 7",
        "utf8",
      );

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        toolsDir,
        log: () => undefined,
      });
      const project = graph.createProject("Tools Routing");
      const task = graph.createTask({
        projectId: project.id,
        title: "t-tools",
        origin: "ctf",
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pos = graph.declarePossibility({
        taskId: task.id,
        description: "verify tools routing table in system prompt",
        from: [origin.id],
        path: "recon/tools",
      });

      let capturedSystemPrompt = "";
      sessionHook = async (_tools, _prompt, ctx) => {
        capturedSystemPrompt = ctx.systemPrompt ?? "";
        return "{}";
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...pos, sources: [origin.id] },
        agentKey: "agent-tools",
      });

      // The prompt carries the ROUTE to the file ...
      expect(capturedSystemPrompt).toContain("可用环境与工具参考");
      expect(capturedSystemPrompt).toContain(join(toolsDir, "web-enum.txt"));
      // ... and NOT the file's command details: that is the whole point of
      // splitting the reference into per-domain files.
      expect(capturedSystemPrompt).not.toContain("MOCK_TOOLS_LIST");
      expect(capturedSystemPrompt).not.toContain("tesseract --psm 7");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("still injects a legacy single-file tool reference when toolsFile is set", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tools-sys-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const customToolsPath = join(tempDir, "tools.txt");
      const marker = "MOCK_TOOLS_LIST\n  ffuf --help\n  tesseract --psm 7";
      const { writeFileSync } = await import("node:fs");
      writeFileSync(customToolsPath, marker, "utf8");

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        toolsFile: customToolsPath,
        log: () => undefined,
      });
      const project = graph.createProject("Tools Injection");
      const task = graph.createTask({
        projectId: project.id,
        title: "t-tools",
        origin: "ctf",
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pos = graph.declarePossibility({
        taskId: task.id,
        description: "verify tools reference in system prompt",
        from: [origin.id],
        path: "recon/tools",
      });

      let capturedSystemPrompt = "";
      sessionHook = async (_tools, _prompt, ctx) => {
        capturedSystemPrompt = ctx.systemPrompt ?? "";
        return "{}";
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...pos, sources: [origin.id] },
        agentKey: "agent-tools",
      });

      expect(capturedSystemPrompt).toContain("MOCK_TOOLS_LIST");
      expect(capturedSystemPrompt).toContain("tesseract --psm 7");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("feeds Task assets, container epoch, accepted flags, and progressTail into Planner", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-planner-ctx-"));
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
        log: () => undefined,
      });

      const project = graph.createProject("Planner Context");
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
        externalId: "b-01",
        goals: [{ description: "get 2 flags", checkerKind: "manual" }],
      });
      recordContainerAddresses(graph, repos, task, ["10.0.165.0:80"], { workspaces });
      const asset = graph.listTaskAssets(task.id)[0]!;
      graph.updateAsset(asset.id, { product: "nginx", version: "1.24.0" });
      markContainerAssetsStopped(graph, task);
      recordContainerAddresses(graph, repos, task, ["10.0.165.2:80"], { workspaces });

      const goal = graph.listGoals(task.id)[0]!;
      graph.addFact({
        taskId: task.id,
        content: `checker 确认 goal ${goal.id} 部分成果已提交（Goal 尚未全部满足）：平台接受提交的 flag: flag{part1}`,
        path: `validation/${goal.id}`,
        origin: "system",
      });
      new ProgressLog(workspaces.taskRoot(task.id)).append({
        phase: "recon/old",
        goal: "check /admin",
        excluded: ["/xmlrpc 返回 404"],
      });

      let capturedPrompt = "";
      const planner: Planner = {
        async plan(input: PlanInput): Promise<Plan> {
          capturedPrompt = buildPlanPrompt(input, 80);
          return { declare: [], dispatch: [], reasoning: "done" };
        },
      };

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        workspaces,
        maxRounds: 1,
      });
      await runner.run(task.id);

      expect(capturedPrompt).toContain("## 已知资产与指纹");
      expect(capturedPrompt).toContain("第 2 个容器实例");
      expect(capturedPrompt).toContain("10.0.165.2:80");
      expect(capturedPrompt).toContain("10.0.165.0:80");
      expect(capturedPrompt).toContain("[已停用旧容器]");
      expect(capturedPrompt).toContain("[nginx 1.24.0]");
      expect(capturedPrompt).toContain("flag{part1}");
      expect(capturedPrompt).toContain("/xmlrpc 返回 404");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("injects active intel plugin summaries into Planner prompt via Orchestrator and TaskRunner", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-planner-intel-"));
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
        plugins: {
          intel: new Map([
            [
              "vollection",
              {
                name: "vollection",
                label: "Vollection",
                description: "CVE + PoC search",
                isActive: () => true,
                getPromptSummary: () =>
                  "- **首选漏洞与 PoC 知识库（`vollection` 插件 · 在线 API）**：先用 `vollection` 查 PoC。",
              },
            ],
          ]),
        },
        log: () => undefined,
      });

      const project = graph.createProject("Planner Intel");
      const task = graph.createTask({
        projectId: project.id,
        title: "c-09",
        origin: "ctf",
        externalId: "c-09",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      recordContainerAddresses(graph, repos, task, ["10.0.0.5:8443"], { workspaces });
      const asset = graph.listTaskAssets(task.id)[0]!;
      graph.updateAsset(asset.id, { product: "Apache OFBiz", version: "18.12" });

      let capturedPrompt = "";
      const planner: Planner = {
        async plan(input: PlanInput): Promise<Plan> {
          capturedPrompt = buildPlanPrompt(input, 80);
          return { declare: [], dispatch: [], reasoning: "done" };
        },
      };

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        workspaces,
        maxRounds: 1,
      });
      await runner.run(task.id);

      expect(capturedPrompt).toContain("## 可用知识库插件与资产漏洞联动");
      expect(capturedPrompt).toContain("`vollection` 插件");
      expect(capturedPrompt).toContain("asset_update");
      expect(capturedPrompt).toContain("vuln/known-cve");
      expect(capturedPrompt).toContain("[Apache OFBiz 18.12]");
      expect(capturedPrompt).not.toContain("禁止在无明显提示下规划爆破方向");
      expect(capturedPrompt).not.toContain("过滤宿主网桥网关噪音");
      expect(capturedPrompt).not.toContain("反代版本防错配");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("tracks active bash execution hints and refreshes lastSeenAt only on bash heartbeat (not transcript noise)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-bash-hb-"));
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
        log: () => undefined,
      });

      const project = graph.createProject("Bash Heartbeat");
      const task = graph.createTask({
        projectId: project.id,
        title: "b-01",
        origin: "ctf",
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pos = graph.declarePossibility({
        taskId: task.id,
        description: "verify active bash heartbeat",
        from: [origin.id],
        path: "exploit/ssh",
      });

      let seenAfterStart: string | null | undefined;
      let hintDuringRun: string | undefined;
      let seenAfterHeartbeat: string | null | undefined;
      let hintAfterEnd: string | undefined;

      sessionHook = async (_tools, _prompt, ctx) => {
        const sandbox = ctx.sandbox;
        expect(sandbox?.onBashActivity).toBeTypeOf("function");

        ctx.emitTranscriptTick();
        const beforeStart = graph.getPossibility(pos.id)?.lastSeenAt;

        sandbox!.onBashActivity!({ phase: "start", command: "python3 /tmp/spray.py --users all" });
        seenAfterStart = graph.getPossibility(pos.id)?.lastSeenAt;
        hintDuringRun = orchestrator.getActiveExecutionHint(task.id, pos.id);
        expect(seenAfterStart).toBe(beforeStart);

        await new Promise((r) => setTimeout(r, 15));
        sandbox!.onBashActivity!({
          phase: "heartbeat",
          command: "python3 /tmp/spray.py --users all",
        });
        seenAfterHeartbeat = graph.getPossibility(pos.id)?.lastSeenAt;
        expect(seenAfterHeartbeat).toBeTruthy();
        expect(seenAfterHeartbeat).not.toBe(beforeStart);

        sandbox!.onBashActivity!({ phase: "end", command: "python3 /tmp/spray.py --users all" });
        hintAfterEnd = orchestrator.getActiveExecutionHint(task.id, pos.id);
        return "{}";
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...pos, sources: [origin.id] },
        agentKey: "agent-bash-hb",
      });

      expect(hintDuringRun).toContain('bash("python3 /tmp/spray.py --users all"');
      expect(hintAfterEnd).toBeUndefined();
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("demotes alive state on markContainerAssetsStopped and enforces recreate budget/ineffective guard", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-recreate-guard-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);
      const plugins = createPluginRegistry();
      let startCalls = 0;
      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "Test",
        supportsContainer: true,
        createPlugin: () => ({
          kind: "tsec-benchmark",
          fetchTasks: async () => [],
          startContainer: async () => {
            startCalls += 1;
            return { status: "available", addresses: [`10.0.0.${startCalls}:80`] };
          },
          closeContainer: async () => ({ closed: true }),
          submitFlag: async () => ({ accepted: false, message: "" }),
        }),
      });

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        log: () => undefined,
      });

      const project = graph.createProject("Recreate Guard", {
        settings: { platform: { kind: "tsec-benchmark", baseUrl: "http://p", token: "t" } },
      });
      const task = graph.createTask({
        projectId: project.id,
        title: "chal-r",
        origin: "ctf",
        externalId: "chal-r",
      });
      const asset = graph.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.1:80",
        state: "alive",
        meta: { unique_code: "chal-r", container_status: "available" },
      });

      const stoppedCount = markContainerAssetsStopped(graph, task);
      expect(stoppedCount).toBe(1);
      expect(graph.getAsset(asset.id)?.state).toBe("unknown");
      expect(graph.getAsset(asset.id)?.meta["container_status"]).toBe("stopped");

      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const pos = graph.declarePossibility({
        taskId: task.id,
        description: "test recreate guards",
        from: [origin.id],
        path: "infra/test",
      });

      // Simulate 2 prior recreates followed only by negative/infra outage facts (no progress)
      const negFact = graph.addFact({
        taskId: task.id,
        path: "negative/infra/recreate-route-exhausted",
        content: "still 502 after recreate",
        origin: "agent",
      })!;
      graph.updateTaskMeta(task.id, {
        containerRecreateCount: 2,
        lastRecreateFactSeq: negFact.seq - 1,
      });

      let ineffectiveResult: { isError?: boolean; content: Array<{ text?: string }> } | undefined;
      let capResult: { isError?: boolean; content: Array<{ text?: string }> } | undefined;
      sessionHook = async (tools) => {
        const cTool = tools.find((t) => t.name === "container")!;
        ineffectiveResult = (await cTool.execute(
          "rec1",
          { action: "recreate" },
          undefined,
          undefined,
          undefined as never,
        )) as typeof ineffectiveResult;
        graph.updateTaskMeta(task.id, { containerRecreateCount: 3 });
        capResult = (await cTool.execute(
          "rec2",
          { action: "recreate" },
          undefined,
          undefined,
          undefined as never,
        )) as typeof capResult;
        return "{}";
      };

      await orchestrator.dispatch({
        taskId: task.id,
        possibility: { ...pos, sources: [origin.id] },
        agentKey: "agent-recreate-guard",
      });

      expect(startCalls).toBe(0);
      expect(ineffectiveResult?.isError).toBe(true);
      expect(ineffectiveResult?.content[0]?.text).toContain("连续 2 次 recreate 后仍未恢复");
      expect(capResult?.isError).toBe(true);
      expect(capResult?.content[0]?.text).toContain("已达上限 (3/3)");
    } finally {
      sessionHook = undefined;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
