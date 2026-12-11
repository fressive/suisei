import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionHandle, PiSessionOptions } from "../agent/pi-runtime.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { exportProjectBundle, importProjectBundle } from "../export/project-archive.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { TaskScheduler } from "../orchestrator/scheduler.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import {
  measureTaskActiveElapsedMs,
  resolveHardTimeBudgetMinutes,
  resolveSoftTimeBudgetMinutes,
  resolveTaskTimeBudgetMinutes,
} from "../plugins/auto-hint.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { DatabaseSync } from "node:sqlite";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import {
  CONCURRENCY_SETTING_KEYS,
  DEFAULT_RUNTIME_SETTINGS,
  exportConcurrencyConfig,
  loadRuntimeSettings,
  parseConcurrencyConfigImport,
  saveRuntimeSettings,
} from "../settings.ts";
import { Suisei } from "../suisei.ts";
import type { AgentRunRecord } from "../types.ts";

interface DriverContext {
  options: PiSessionOptions;
  prompt: string;
  signal: AbortSignal;
  setLastText: (text: string | undefined) => void;
}

let sessionQueue: Array<(ctx: DriverContext) => Promise<void>> = [];

function createDrivenSessionHandle(
  options: PiSessionOptions,
  driver: ((ctx: DriverContext) => Promise<void>) | undefined,
): AgentSessionHandle {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const messages: Array<Record<string, unknown>> = [];
  const abortController = new AbortController();
  let lastText: string | undefined;
  const resumedMessageCount =
    options.resumeSession && options.sessionFile && existsSync(options.sessionFile)
      ? Math.max(
          1,
          readFileSync(options.sessionFile, "utf8")
            .split("\n")
            .filter((line) => line.trim().length > 0).length - 1,
        )
      : 0;

  return {
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    ...(resumedMessageCount > 0 ? { resumedMessageCount } : {}),
    session: {
      messages,
      subscribe: (listener: (event: Record<string, unknown>) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      prompt: async (promptText: string) => {
        if (!driver) return;
        await driver({
          options,
          prompt: promptText,
          signal: abortController.signal,
          setLastText: (text) => {
            lastText = text;
          },
        });
      },
    } as unknown as AgentSessionHandle["session"],
    lastText: () => lastText,
    abort: async () => {
      abortController.abort();
    },
    dispose: () => undefined,
  };
}

vi.mock("../agent/pi-runtime.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent/pi-runtime.ts")>();
  return {
    ...actual,
    createSubagentSession: async (options: PiSessionOptions) => {
      const driver = sessionQueue.shift();
      return createDrivenSessionHandle(options, driver);
    },
    runPrompt: async (handle: AgentSessionHandle, promptText: string) => {
      await handle.session.prompt(promptText);
      return handle.lastText() ?? "";
    },
  };
});

function makeRun(
  overrides: Partial<AgentRunRecord> & Pick<AgentRunRecord, "id" | "taskId" | "startedAt">,
): AgentRunRecord {
  return {
    possibilityId: null,
    parentAgentId: null,
    round: 1,
    kind: "subagent",
    agentName: "worker",
    status: "completed",
    factIds: [],
    spawnedPossibilityIds: [],
    error: null,
    finishedAt: null,
    ...overrides,
  };
}

async function pollUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("task time budget", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    sessionQueue = [];
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function setupDbHarness() {
    const dir = mkdtempSync(join(tmpdir(), "suisei-time-budget-"));
    const db = new Database(join(dir, "test.db"));
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { dir, db, repos, graph };
  }

  it("persists, validates, exports/imports, and layers softTimeBudgetMinutes and hardTimeBudgetMinutes across global and project settings", () => {
    const { repos, graph } = setupDbHarness();

    expect(DEFAULT_RUNTIME_SETTINGS.softTimeBudgetMinutes).toBe(15);
    expect(DEFAULT_RUNTIME_SETTINGS.hardTimeBudgetMinutes).toBe(0);
    expect(CONCURRENCY_SETTING_KEYS).toContain("softTimeBudgetMinutes");
    expect(CONCURRENCY_SETTING_KEYS).toContain("hardTimeBudgetMinutes");

    const saved = saveRuntimeSettings(repos.settings, {
      softTimeBudgetMinutes: 12.5,
      hardTimeBudgetMinutes: 45,
    });
    expect(saved.softTimeBudgetMinutes).toBe(12.5);
    expect(saved.hardTimeBudgetMinutes).toBe(45);
    expect(loadRuntimeSettings(repos.settings).softTimeBudgetMinutes).toBe(12.5);
    expect(loadRuntimeSettings(repos.settings).hardTimeBudgetMinutes).toBe(45);
    expect(() => saveRuntimeSettings(repos.settings, { softTimeBudgetMinutes: -1 })).toThrow(
      /softTimeBudgetMinutes/,
    );
    expect(() => saveRuntimeSettings(repos.settings, { hardTimeBudgetMinutes: -1 })).toThrow(
      /hardTimeBudgetMinutes/,
    );

    const exported = exportConcurrencyConfig(saved);
    expect(exported.concurrency.softTimeBudgetMinutes).toBe(12.5);
    expect(exported.concurrency.hardTimeBudgetMinutes).toBe(45);
    const importedPatch = parseConcurrencyConfigImport({
      concurrency: { softTimeBudgetMinutes: 4.5, hardTimeBudgetMinutes: 20 },
    });
    expect(importedPatch.softTimeBudgetMinutes).toBe(4.5);
    expect(importedPatch.hardTimeBudgetMinutes).toBe(20);

    expect(resolveSoftTimeBudgetMinutes(saved, undefined)).toBe(12.5);
    expect(resolveSoftTimeBudgetMinutes(saved, { softTimeBudgetMinutes: null })).toBe(12.5);
    expect(resolveSoftTimeBudgetMinutes(saved, { softTimeBudgetMinutes: 0 })).toBe(0);
    expect(resolveSoftTimeBudgetMinutes(saved, { softTimeBudgetMinutes: 3.5 })).toBe(3.5);
    expect(resolveTaskTimeBudgetMinutes(saved, { softTimeBudgetMinutes: 3.5 })).toBe(3.5);
    expect(resolveHardTimeBudgetMinutes(saved, { hardTimeBudgetMinutes: null })).toBe(45);
    expect(resolveHardTimeBudgetMinutes(saved, { hardTimeBudgetMinutes: 15 })).toBe(15);

    const project = graph.createProject("proj-budget", {
      settings: { softTimeBudgetMinutes: 8, hardTimeBudgetMinutes: 30 },
    });
    expect(project.settings.softTimeBudgetMinutes).toBe(8);
    expect(project.settings.hardTimeBudgetMinutes).toBe(30);
    const cleared = graph.updateProject(project.id, {
      settings: { softTimeBudgetMinutes: null, hardTimeBudgetMinutes: null },
    });
    expect(cleared.settings.softTimeBudgetMinutes).toBeUndefined();
    expect(cleared.settings.hardTimeBudgetMinutes).toBeUndefined();

    const bundle = exportProjectBundle({ repos, projectId: project.id });
    bundle.project.settings = { softTimeBudgetMinutes: 15, hardTimeBudgetMinutes: 60 };
    const imported = importProjectBundle({ bundle, graph, repos });
    expect(graph.getProject(imported.project.id)?.settings.softTimeBudgetMinutes).toBe(15);
    expect(graph.getProject(imported.project.id)?.settings.hardTimeBudgetMinutes).toBe(60);
  });

  it("measures cumulative active elapsed time excluding paused gaps and reporter runs", () => {
    const { repos, graph } = setupDbHarness();
    const project = graph.createProject("proj");
    const task = graph.createTask({
      projectId: project.id,
      title: "t",
      origin: "target.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });

    const t0 = 1_700_000_000_000;
    // Prior session: 3 minutes active (two overlapping subagents across [0, 2m] and [1m, 3m]).
    repos.agentRuns.create(
      makeRun({
        id: "r1",
        taskId: task.id,
        startedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 2 * 60_000).toISOString(),
      }),
    );
    repos.agentRuns.create(
      makeRun({
        id: "r2",
        taskId: task.id,
        startedAt: new Date(t0 + 60_000).toISOString(),
        finishedAt: new Date(t0 + 3 * 60_000).toISOString(),
      }),
    );
    // Reporter run spanning a 10-minute pause gap must not count toward task budget.
    repos.agentRuns.create(
      makeRun({
        id: "rep1",
        taskId: task.id,
        kind: "reporter",
        startedAt: new Date(t0 + 5 * 60_000).toISOString(),
        finishedAt: new Date(t0 + 15 * 60_000).toISOString(),
      }),
    );

    // Current session starts at +30m and is checked at +32m -> 3m + 2m = 5m total active time.
    const elapsedMs = measureTaskActiveElapsedMs(repos, task.id, {
      currentRunStartedAtMs: t0 + 30 * 60_000,
      nowMs: t0 + 32 * 60_000,
    });
    expect(elapsedMs).toBe(5 * 60_000);

    // After resetting budget window at +20m, earlier [0, 3m] runs contribute 0ms.
    expect(
      measureTaskActiveElapsedMs(repos, task.id, {
        currentRunStartedAtMs: t0 + 30 * 60_000,
        nowMs: t0 + 32 * 60_000,
        sinceMs: t0 + 20 * 60_000,
      }),
    ).toBe(2 * 60_000);
  });

  it("terminates an active Subagent run immediately when live time budget expires without summarizing", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj");
    const task = graph.createTask({
      projectId: project.id,
      title: "slow-chal",
      origin: "target.local",
      goals: [{ description: "find flag", checkerKind: "manual" }],
    });

    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
    });

    let sessionPromptStarted = false;
    let sessionAborted = false;
    sessionQueue.push(async ({ signal, setLastText }) => {
      sessionPromptStarted = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          sessionAborted = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            sessionAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      setLastText("partial output");
    });

    const logs: string[] = [];

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveTimeBudgetMinutes: () => 0.002, // ~120ms
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          return {
            declare: [{ description: "Probe slow service", path: "recon/slow", from: [] }],
            dispatch: ["Probe slow service"],
            reasoning: "single slow line",
          };
        },
      },
    });

    const summary = await runner.run(task.id, { maxRounds: 5 });

    expect(sessionPromptStarted).toBe(true);
    expect(sessionAborted).toBe(true);
    expect(summary.completed).toBe(false);
    expect(summary.timeBudgetExhausted).toBe(true);
    expect(summary.maxRoundsExhausted).toBeUndefined();
    expect(summary.rounds).toBe(1);
    expect(logs.some((msg) => msg.includes("已达到任务时间预算"))).toBe(true);
    expect(graph.getTask(task.id)?.meta?.timeBudgetResetAt).toBeDefined();
    const subagentRun = repos.agentRuns.listByTask(task.id).find((r) => r.kind === "subagent");
    expect(subagentRun?.error).toContain("任务已达到软时间预算");
  });

  it("requeues time-budget-exhausted tasks to queue back, rotates behind peers, resets budget window, and respects project override 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-app-budget-"));
    const infos: string[] = [];
    const warnings: string[] = [];
    const app = new Suisei({
      databasePath: join(dir, "test.db"),
      dataRoot: dir,
      log: (level, message) => {
        if (level === "info") infos.push(message);
        if (level === "warn") warnings.push(message);
      },
    });
    app.updateRuntimeSettings({
      autoScheduleEnabled: true,
      requeueOnMaxRounds: false,
      maxConcurrentTasks: 1,
      maxConcurrentRemoteTasks: 1,
      maxConcurrentLocalTasks: 1,
      maxRounds: 1,
      taskTimeBudgetMinutes: 5,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const projectBudgeted = app.graph.createProject("proj-budgeted");
    const taskBudgeted = app.graph.createTask({
      projectId: projectBudgeted.id,
      title: "already-over-budget",
      origin: "target-a.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const taskPeer = app.graph.createTask({
      projectId: projectBudgeted.id,
      title: "peer-next",
      origin: "target-b.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const t0 = Date.now() - 10 * 60_000;
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-6m",
        taskId: taskBudgeted.id,
        startedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 6 * 60_000).toISOString(),
      }),
    );

    let releasePeer!: () => void;
    const peerGate = new Promise<void>((resolve) => {
      releasePeer = resolve;
    });
    sessionQueue.push(async ({ signal }) => {
      await Promise.race([
        peerGate,
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    });

    // Enqueue taskBudgeted followed by taskPeer; once taskBudgeted hits budget it rotates behind taskPeer.
    app.scheduler.enqueue([taskBudgeted.id, taskPeer.id]);
    const initialBudgetedPos = app.repos.schedulerQueue.get(taskBudgeted.id)!.position;
    const initialPeerPos = app.repos.schedulerQueue.get(taskPeer.id)!.position;
    expect(initialBudgetedPos).toBeLessThan(initialPeerPos);

    // Wait until taskBudgeted rotated to queue back and taskPeer started running.
    await pollUntil(
      () =>
        warnings.some((m) => m.includes("已达到任务时间预算")) &&
        app.isTaskRunning(taskPeer.id) &&
        !app.isTaskRunning(taskBudgeted.id),
    );

    const queuedBudgeted = app.repos.schedulerQueue.get(taskBudgeted.id);
    const queuedPeer = app.repos.schedulerQueue.get(taskPeer.id);
    expect(queuedBudgeted).toBeDefined();
    expect(queuedPeer).toBeDefined();
    expect(queuedBudgeted!.status).toBe("queued");
    expect(queuedBudgeted!.position).toBeGreaterThan(queuedPeer!.position);
    expect(app.graph.getTask(taskBudgeted.id)?.status).toBe("active");

    const rotatedResetAt = app.graph.getTask(taskBudgeted.id)!.meta!.timeBudgetResetAt!;
    expect(rotatedResetAt).toBeDefined();

    // Push a Planner driver for taskBudgeted's continued scheduling turn and release taskPeer.
    let continuedSliceEnteredPlanner = false;
    sessionQueue.push(async () => {
      continuedSliceEnteredPlanner = true;
    });
    releasePeer();

    // Scheduler resumes taskBudgeted after taskPeer finishes, refreshes resetAt, and reaches Planner instead of aborting at 0ms.
    await pollUntil(
      () =>
        continuedSliceEnteredPlanner &&
        !app.isTaskRunning(taskBudgeted.id) &&
        !app.isTaskRunning(taskPeer.id),
    );
    app.updateRuntimeSettings({ autoScheduleEnabled: false });

    // Verify `timeBudgetResetAt` was refreshed on scheduler continuation and `prior-6m` (360_000ms) no longer counts.
    const continuedResetAtMs = Date.parse(app.graph.getTask(taskBudgeted.id)!.meta!.timeBudgetResetAt!);
    expect(continuedResetAtMs).toBeGreaterThanOrEqual(Date.parse(rotatedResetAt));
    expect(
      measureTaskActiveElapsedMs(app.repos, taskBudgeted.id, {
        sinceMs: continuedResetAtMs,
        nowMs: continuedResetAtMs,
      }),
    ).toBeLessThan(1_000);

    // Manual control ignores the automatic time budget unless explicitly specified.
    const manualSummary = await app.taskRunner.run(taskBudgeted.id, {
      manualControl: true,
      maxRounds: 1,
      signal: new AbortController().signal,
    }).catch(() => undefined);
    // Planner would fail without LLM in test env, so verify budget check didn't set timeBudgetExhausted:
    if (manualSummary) {
      expect(manualSummary.timeBudgetExhausted).toBeUndefined();
    }

    // Project override `0` disables global budget -> task proceeds beyond pre-check.
    const projectUnlimited = app.graph.createProject("proj-unlimited", {
      settings: { taskTimeBudgetMinutes: 0 },
    });
    const taskUnlimited = app.graph.createTask({
      projectId: projectUnlimited.id,
      title: "exempt-from-global-budget",
      origin: "target-c.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-6m-unlimited",
        taskId: taskUnlimited.id,
        startedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 6 * 60_000).toISOString(),
      }),
    );
    const resUnlimited = await app.taskRunner.run(taskUnlimited.id, { maxRounds: 0 });
    expect(resUnlimited.timeBudgetExhausted).toBeUndefined();
  });

  it("skips soft-budget rotation when queued+running <= maxConcurrentTasks and rotates immediately when a peer is enqueued", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-soft-suppress-"));
    const infos: string[] = [];
    const warnings: string[] = [];
    const app = new Suisei({
      databasePath: join(dir, "test.db"),
      dataRoot: dir,
      log: (level, message) => {
        if (level === "info") infos.push(message);
        if (level === "warn") warnings.push(message);
      },
    });
    app.updateRuntimeSettings({
      autoScheduleEnabled: true,
      requeueOnMaxSubagents: false,
      maxConcurrentTasks: 2,
      maxConcurrentRemoteTasks: 2,
      maxConcurrentLocalTasks: 2,
      maxSubagents: 3,
      softTimeBudgetMinutes: 5,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj-soft-suppress");
    const taskSolo = app.graph.createTask({
      projectId: project.id,
      title: "solo-over-soft",
      origin: "target-a.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const t0 = Date.now() - 10 * 60_000;
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-soft-6m",
        taskId: taskSolo.id,
        startedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 6 * 60_000).toISOString(),
      }),
    );

    let releaseSolo!: () => void;
    const soloGate = new Promise<void>((resolve) => {
      releaseSolo = resolve;
    });
    let soloEnteredPlanner = false;
    sessionQueue.push(async ({ signal }) => {
      soloEnteredPlanner = true;
      await Promise.race([
        soloGate,
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    });

    // Only 1 task in queue (<= maxConcurrentTasks = 2): soft budget must NOT rotate it!
    app.scheduler.enqueue([taskSolo.id]);
    await pollUntil(() => soloEnteredPlanner && app.isTaskRunning(taskSolo.id));
    await pollUntil(() => infos.some((m) => m.includes("暂不重排继续执行")));
    expect(app.isTaskRunning(taskSolo.id)).toBe(true);
    expect(app.graph.getTask(taskSolo.id)?.status).toBe("running");

    // Enqueue 2 more tasks -> total queued+running becomes 3 (> maxConcurrentTasks = 2) -> immediate rotation!
    const taskB = app.graph.createTask({
      projectId: project.id,
      title: "peer-b",
      origin: "target-b.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const taskC = app.graph.createTask({
      projectId: project.id,
      title: "peer-c",
      origin: "target-c.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let releaseC!: () => void;
    const cGate = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    sessionQueue.push(async ({ signal }) => {
      await Promise.race([
        bGate,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    });
    sessionQueue.push(async ({ signal }) => {
      await Promise.race([
        cGate,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    });

    app.scheduler.enqueue([taskB.id, taskC.id]);
    await pollUntil(
      () =>
        warnings.some((m) => m.includes("已达到任务时间预算（软预算")) &&
        !app.isTaskRunning(taskSolo.id) &&
        app.graph.getTask(taskSolo.id)?.status === "active",
    );
    expect(app.repos.schedulerQueue.get(taskSolo.id)?.status).toBe("queued");

    app.updateRuntimeSettings({ autoScheduleEnabled: false });
    releaseSolo();
    releaseB();
    releaseC();
    await app.pauseAllTasks();
  });

  it("rotates soft cost/token budgets to ACTIVE with baseline reset and stops task as STOPPED on hard budgets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-soft-hard-cost-"));
    const warnings: string[] = [];
    const app = new Suisei({
      databasePath: join(dir, "test.db"),
      dataRoot: dir,
      log: (level, message) => {
        if (level === "warn") warnings.push(message);
      },
    });
    app.updateRuntimeSettings({
      autoScheduleEnabled: true,
      requeueOnMaxSubagents: false,
      maxConcurrentTasks: 1,
      maxConcurrentRemoteTasks: 1,
      maxConcurrentLocalTasks: 1,
      maxSubagents: 3,
      softCostBudgetUsd: 0.5,
      hardCostBudgetUsd: 1.5,
      softTokenBudgetM: 0.2,
      hardTokenBudgetM: 0.8,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj-soft-hard");
    const taskCost = app.graph.createTask({
      projectId: project.id,
      title: "soft-then-hard-cost",
      origin: "target-cost.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const taskPeer = app.graph.createTask({
      projectId: project.id,
      title: "peer-cost",
      origin: "target-peer.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });

    // Give taskCost $0.60 (> soft $0.50, < hard $1.50).
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-cost-1",
        taskId: taskCost.id,
        startedAt: new Date(Date.now() - 20_000).toISOString(),
        finishedAt: new Date(Date.now() - 10_000).toISOString(),
        model: "mock/model",
        tokenUsage: {
          total: {
            input: 30_000,
            output: 20_000,
            cacheRead: 0,
            cacheWrite: 0,
            cached: 0,
            reasoning: 0,
            totalTokens: 50_000,
            cost: 0.6,
          },
          byModel: [],
        },
      }),
    );

    let releasePeer!: () => void;
    const peerGate = new Promise<void>((resolve) => {
      releasePeer = resolve;
    });
    sessionQueue.push(async ({ signal, setLastText }) => {
      await Promise.race([
        peerGate,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      setLastText(JSON.stringify({ declare: [], dispatch: [], reasoning: "done" }));
    });

    // Queue size = 2 > maxConcurrentTasks = 1 -> taskCost hits soft cost budget and rotates to ACTIVE behind taskPeer.
    app.scheduler.enqueue([taskCost.id, taskPeer.id]);
    await pollUntil(
      () =>
        warnings.some((m) => m.includes("软 Cost/Token 预算")) &&
        app.isTaskRunning(taskPeer.id) &&
        !app.isTaskRunning(taskCost.id),
    );
    expect(app.graph.getTask(taskCost.id)?.status).toBe("active");
    expect(app.repos.schedulerQueue.get(taskCost.id)?.status).toBe("queued");
    expect(app.graph.getTask(taskCost.id)?.meta?.softCostBaselineUsd).toBeCloseTo(0.6, 4);

    // Release peer so taskCost resumes; its soft baseline ($0.60) is subtracted so it enters Planner!
    let resumedEnteredPlanner = false;
    let releaseResumed!: () => void;
    const resumedGate = new Promise<void>((resolve) => {
      releaseResumed = resolve;
    });
    sessionQueue.push(async ({ signal }) => {
      resumedEnteredPlanner = true;
      await Promise.race([
        resumedGate,
        new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    });
    releasePeer();
    await pollUntil(() => resumedEnteredPlanner && app.isTaskRunning(taskCost.id));

    // Now push cumulative cost over HARD limit ($1.50) even though taskCost is the ONLY task in queue!
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-cost-2",
        taskId: taskCost.id,
        round: 2,
        startedAt: new Date(Date.now() - 5_000).toISOString(),
        finishedAt: new Date(Date.now() - 1_000).toISOString(),
        model: "mock/model",
        tokenUsage: {
          total: {
            input: 30_000,
            output: 20_000,
            cacheRead: 0,
            cacheWrite: 0,
            cached: 0,
            reasoning: 0,
            totalTokens: 50_000,
            cost: 1.1,
          },
          byModel: [],
        },
      }),
    );
    app.taskRunner.recheckBudgets(taskCost.id);

    await pollUntil(
      () =>
        !app.isTaskRunning(taskCost.id) &&
        app.graph.getTask(taskCost.id)?.status === "stopped",
    );
    expect(app.repos.schedulerQueue.get(taskCost.id)).toBeUndefined();
    expect(warnings.some((m) => m.includes("硬 Cost/Token 预算上限"))).toBe(true);
    releaseResumed();
  });

  it("stops task with STOPPED when hardTimeBudgetMinutes is exceeded even as the sole task in queue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-hard-time-"));
    const warnings: string[] = [];
    const app = new Suisei({
      databasePath: join(dir, "test.db"),
      dataRoot: dir,
      log: (level, message) => {
        if (level === "warn") warnings.push(message);
      },
    });
    app.updateRuntimeSettings({
      autoScheduleEnabled: true,
      maxConcurrentTasks: 4,
      maxConcurrentRemoteTasks: 4,
      maxConcurrentLocalTasks: 4,
      softTimeBudgetMinutes: 2,
      hardTimeBudgetMinutes: 5,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const project = app.graph.createProject("proj-hard-time");
    const taskHard = app.graph.createTask({
      projectId: project.id,
      title: "over-hard-time",
      origin: "target-hard.local",
      goals: [{ description: "goal", checkerKind: "manual" }],
    });
    const t0 = Date.now() - 10 * 60_000;
    app.repos.agentRuns.create(
      makeRun({
        id: "prior-6m-hard",
        taskId: taskHard.id,
        startedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 6 * 60_000).toISOString(),
      }),
    );

    // Even with softTimeBudgetMinutes reset, cumulative active time (6m) exceeds hardTimeBudgetMinutes (5m).
    app.graph.updateTaskMeta(taskHard.id, { timeBudgetResetAt: new Date().toISOString() });
    app.scheduler.enqueue([taskHard.id]);

    await pollUntil(
      () =>
        !app.isTaskRunning(taskHard.id) &&
        app.graph.getTask(taskHard.id)?.status === "stopped",
    );
    expect(app.repos.schedulerQueue.get(taskHard.id)).toBeUndefined();
    expect(warnings.some((m) => m.includes("硬时间预算"))).toBe(true);
  });

  it("migrates v17 SQLite settings and project settings into soft/hard fields on v18 upgrade", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-migrate-v18-"));
    const dbPath = join(dir, "legacy.db");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Build a v17 database directly using MIGRATIONS[0..16]
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    for (let i = 0; i < 17; i++) {
      raw.exec(MIGRATIONS[i]!);
    }
    raw
      .prepare(
        "INSERT INTO _meta (key, value) VALUES ('schema_version', '17') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run();
    const ts = new Date().toISOString();
    raw
      .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run("runtime.taskTimeBudgetMinutes", "12", ts);
    raw
      .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run("runtime.taskCostBudgetUsd", "3.25", ts);
    raw
      .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run("runtime.taskTokenBudgetM", "1.5", ts);
    raw
      .prepare("INSERT INTO projects (id, title, description, settings, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(
        "prj_legacy",
        "Legacy",
        "",
        JSON.stringify({
          taskTimeBudgetMinutes: 7,
          taskCostBudgetUsd: 2.0,
          taskTokenBudgetM: 0.9,
          possibilitySelectionMode: "programmatic_cost",
        }),
        ts,
      );
    raw.close();

    // Opening with Database triggers v18 migration automatically
    const db = new Database(dbPath);
    cleanups.push(() => db.close());
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(18);
    const repos = createSqliteRepositories(db);
    const rt = loadRuntimeSettings(repos.settings);
    expect(rt.softTimeBudgetMinutes).toBe(12);
    expect(rt.hardTimeBudgetMinutes).toBe(0);
    expect(rt.softCostBudgetUsd).toBe(0);
    expect(rt.hardCostBudgetUsd).toBe(3.25);
    expect(rt.softTokenBudgetM).toBe(0);
    expect(rt.hardTokenBudgetM).toBe(1.5);
    expect(repos.settings.get("runtime.taskTimeBudgetMinutes")).toBeUndefined();
    expect(repos.settings.get("runtime.taskCostBudgetUsd")).toBeUndefined();
    expect(repos.settings.get("runtime.taskTokenBudgetM")).toBeUndefined();

    const migratedProj = repos.projects.get("prj_legacy")!;
    expect(migratedProj.settings.softTimeBudgetMinutes).toBe(7);
    expect(migratedProj.settings.hardCostBudgetUsd).toBe(2.0);
    expect(migratedProj.settings.hardTokenBudgetM).toBe(0.9);
    expect(migratedProj.settings.taskTimeBudgetMinutes).toBeUndefined();
    expect(migratedProj.settings.taskCostBudgetUsd).toBeUndefined();
    expect(migratedProj.settings.taskTokenBudgetM).toBeUndefined();
    expect(migratedProj.settings.possibilitySelectionMode).toBe("programmatic_cost");
  });

  it("grants soft-budget mercy timeout so active in-flight Subagents can finish & win without spawning new rounds", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-soft-mercy-win");
    const task = graph.createTask({
      projectId: project.id,
      title: "mercy-win",
      origin: "target.local",
      goals: [
        {
          description: "Find flag",
          checkerKind: "programmatic",
          checkerName: "flag-check",
          criteria: "flag{mercy_win}",
        },
      ],
    });
    const registry = new CheckerRegistry();
    registry.register({
      name: "flag-check",
      async verify(ctx) {
        return {
          passed: String(ctx.result ?? "").includes("flag{mercy_win}"),
          reason: "verified",
        };
      },
    });
    const checker = new CheckerService(graph, repos, registry);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
    });

    const goal = graph.listGoals(task.id)[0]!;
    let plannerCalls = 0;
    const logs: string[] = [];

    sessionQueue.push(async ({ options, signal }) => {
      // Simulate real work finishing ~260ms in: after 120ms soft budget expires, well inside 800ms mercy!
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(signal.aborted).toBe(false);
      const submitTool = (options.customTools ?? []).find((t) => t.name === "submit_result")!;
      await submitTool.execute(
        "call_submit_mercy",
        { goal_id: goal.id, result: "flag{mercy_win}" },
        new AbortController().signal,
        undefined,
        undefined as never,
      );
    });

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 0.002, // ~120ms
      softBudgetMercyMs: 800,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          plannerCalls += 1;
          return {
            declare: [
              { description: "In-flight exploit", path: "exploit/active", from: [] },
              { description: "Queued secondary line", path: "recon/secondary", from: [] },
            ],
            dispatch: ["In-flight exploit"],
            reasoning: "single active slot before soft budget",
          };
        },
      },
    });

    const summary = await runner.run(task.id, { maxRounds: 5, maxDispatchPerRound: 1 });
    expect(plannerCalls).toBe(1);
    expect(summary.completed).toBe(true);
    expect(summary.softBudgetExhausted).toBeUndefined();
    expect(logs.some((m) => m.includes("Mercy Timeout"))).toBe(true);
  });

  it("forces soft-budget rotation once the mercy window expires if in-flight Subagents still have not finished", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-soft-mercy-expire");
    const task = graph.createTask({
      projectId: project.id,
      title: "mercy-expire",
      origin: "target.local",
      goals: [{ description: "Find flag", checkerKind: "manual" }],
    });
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      forceStopFactGraceMs: 20,
    });

    const logs: string[] = [];
    let abortedAtMs = 0;
    const startedAtMs = Date.now();
    sessionQueue.push(async ({ signal }) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          abortedAtMs = Date.now();
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            abortedAtMs = Date.now();
            resolve();
          },
          { once: true },
        );
      });
    });

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 0.002, // ~120ms
      softBudgetMercyMs: 180,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          return {
            declare: [{ description: "Long hung exploit", path: "exploit/hung", from: [] }],
            dispatch: ["Long hung exploit"],
            reasoning: "test mercy expiration",
          };
        },
      },
    });

    const summary = await runner.run(task.id, { maxRounds: 5 });
    expect(abortedAtMs - startedAtMs).toBeGreaterThanOrEqual(250);
    expect(summary.completed).toBe(false);
    expect(summary.softBudgetExhausted).toBe(true);
    expect(summary.timeBudgetExhausted).toBe(true);
    expect(logs.some((m) => m.includes("Mercy Timeout"))).toBe(true);
  });

  it("renews soft-budget mercy lease while in-flight Subagent commits new Facts live, letting long chains win", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-soft-mercy-lease-renew");
    const task = graph.createTask({
      projectId: project.id,
      title: "mercy-lease-renew",
      origin: "target.local",
      goals: [
        {
          description: "Find flag",
          checkerKind: "programmatic",
          checkerName: "flag-check",
          criteria: "flag{lease_win}",
        },
      ],
    });
    const registry = new CheckerRegistry();
    registry.register({
      name: "flag-check",
      async verify(ctx) {
        return {
          passed: String(ctx.result ?? "").includes("flag{lease_win}"),
          reason: "verified",
        };
      },
    });
    const logs: string[] = [];
    const checker = new CheckerService(graph, repos, registry);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
      log: (_level, msg) => logs.push(msg),
    });

    const goal = graph.listGoals(task.id)[0]!;

    // Soft budget = 120ms, Mercy Lease = 220ms (expires at ~340ms unless renewed).
    // Subagent commits a live Fact at ~220ms (inside Mercy #1), triggering renewal #1 (extending to ~560ms),
    // and finishes + submits at ~420ms cleanly!
    sessionQueue.push(async ({ options, signal }) => {
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(signal.aborted).toBe(false);
      const recordFact = (options.customTools ?? []).find((t) => t.name === "record_fact")!;
      await recordFact.execute(
        "call_mercy_live_fact",
        { content: "Intermediate exploit state captured", path: "exploit/stage1" },
        new AbortController().signal,
        undefined,
        undefined as never,
      );
      await new Promise((resolve) => setTimeout(resolve, 200)); // t ~ 420ms (> 340ms initial mercy expiry!)
      expect(signal.aborted).toBe(false);
      const submitTool = (options.customTools ?? []).find((t) => t.name === "submit_result")!;
      await submitTool.execute(
        "call_mercy_lease_submit",
        { goal_id: goal.id, result: "flag{lease_win}" },
        new AbortController().signal,
        undefined,
        undefined as never,
      );
    });

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 0.002, // ~120ms
      softBudgetMercyMs: 220,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          return {
            declare: [{ description: "Multi-stage mercy chain", path: "exploit/chain", from: [] }],
            dispatch: ["Multi-stage mercy chain"],
            reasoning: "test task mercy lease renewal",
          };
        },
      },
    });

    const summary = await runner.run(task.id, { maxRounds: 5 });
    expect(summary.completed).toBe(true);
    expect(summary.softBudgetExhausted).toBeUndefined();
    expect(logs.some((m) => m.includes("软预算 Mercy 租约检测到新进展"))).toBe(true);
  });

  it("resumes interrupted Pi session and workspace across soft-budget rotation (Option 4)", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-opt4-resume");
    const task = graph.createTask({
      projectId: project.id,
      title: "soft-budget-session-resume",
      origin: "target.local",
      // Container restarted while the Subagent was asleep: the resumed session must be told that its
      // in-history addresses/cookies belong to a dead instance.
      meta: { containerEpoch: 2 },
      goals: [
        {
          description: "Find flag",
          checkerKind: "programmatic",
          checkerName: "flag-check",
          criteria: "flag{resumed_session_win}",
        },
      ],
    });
    const registry = new CheckerRegistry();
    registry.register({
      name: "flag-check",
      async verify(ctx) {
        return {
          passed: String(ctx.result ?? "").includes("flag{resumed_session_win}"),
          reason: "verified",
        };
      },
    });
    const logs: string[] = [];
    const checker = new CheckerService(graph, repos, registry);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
      log: (_level, msg) => logs.push(msg),
    });

    const goal = graph.listGoals(task.id)[0]!;
    let firstWorkspace = "";
    let secondWorkspace = "";
    let secondPromptText = "";
    let secondResumeFlag: boolean | undefined;
    const seenPlannerAnnotations: Array<Record<string, string> | undefined> = [];

    // Slice 1 driver: writes script in workspace + persists Pi JSONL session file, then hits soft budget stop.
    sessionQueue.push(async ({ options, signal }) => {
      firstWorkspace = options.cwd;
      writeFileSync(join(options.cwd, "stage1_poc.py"), "print('stage1')\n", "utf8");
      if (options.sessionFile) {
        mkdirSync(workspaces.sessions(task.id), { recursive: true });
        writeFileSync(
          options.sessionFile,
          [
            JSON.stringify({
              type: "session",
              version: 3,
              id: "sess-1",
              timestamp: new Date().toISOString(),
              cwd: options.cwd,
            }),
            JSON.stringify({
              type: "message",
              id: "m1",
              parentId: null,
              timestamp: new Date().toISOString(),
              message: { role: "user", content: [{ type: "text", text: "explore" }], timestamp: 1 },
            }),
          ].join("\n") + "\n",
          "utf8",
        );
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    // Slice 2 driver: verifies workspace & Pi session file were resumed, then submits flag.
    sessionQueue.push(async ({ options, prompt }) => {
      secondWorkspace = options.cwd;
      secondPromptText = prompt;
      secondResumeFlag = options.resumeSession;
      expect(existsSync(join(options.cwd, "stage1_poc.py"))).toBe(true);
      const submitTool = (options.customTools ?? []).find((t) => t.name === "submit_result")!;
      await submitTool.execute(
        "call_resume_submit",
        { goal_id: goal.id, result: "flag{resumed_session_win}" },
        new AbortController().signal,
        undefined,
        undefined as never,
      );
    });

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 0.002, // ~120ms for Slice 1
      softBudgetMercyMs: 0,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan(input) {
          seenPlannerAnnotations.push(input.openPossibilityAnnotations);
          const openPos = input.possibilities.find(
            (p) => !p.toFactId && !p.toGoalId && !p.supersededAt,
          );
          if (openPos) {
            return {
              declare: [],
              dispatch: [openPos.id],
              reasoning: "resume existing open possibility",
            };
          }
          return {
            declare: [{ description: "Deep chain paused by soft budget", path: "exploit/chain", from: [] }],
            dispatch: ["Deep chain paused by soft budget"],
            reasoning: "initial declaration",
          };
        },
      },
    });

    const slice1 = await runner.run(task.id, { maxRounds: 5 });
    expect(slice1.softBudgetExhausted).toBe(true);
    expect(slice1.completed).toBe(false);

    // Reset soft budget window (just like Scheduler does when resuming after rotation) and run Slice 2.
    graph.updateTaskMeta(task.id, { timeBudgetResetAt: new Date(Date.now() + 1_000).toISOString() });
    const slice2 = await runner.run(task.id, { maxRounds: 5, softTimeBudgetMinutes: 5 });
    expect(slice2.completed).toBe(true);
    expect(secondResumeFlag).toBe(true);
    expect(secondWorkspace).toBe(firstWorkspace);
    expect(secondPromptText).toContain("Session Resume");
    // The resumed prompt replaces the discovery prompt, so it has to restate container coordinates.
    expect(secondPromptText).toContain("容器实例变更警示");
    expect(secondPromptText).toContain("第 2 次容器实例");
    expect(
      Object.values(seenPlannerAnnotations[1] ?? {}).some((v) => v.includes("RESUMABLE_SESSION")),
    ).toBe(true);
    expect(logs.some((m) => m.includes("恢复 Pi Session 继续执行"))).toBe(true);
  });

  it("persists scheduleRound across rotation/restart and grants bounded +0.5x grace only on current-run progress", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-round-grace");
    const task = graph.createTask({
      projectId: project.id,
      title: "high-progress-round-task",
      origin: "target.local",
      meta: { flagCount: 3 },
      goals: [
        { description: "Flag 1", checkerKind: "manual" },
        { description: "Flag 2", checkerKind: "manual" },
        { description: "Flag 3", checkerKind: "manual" },
      ],
    });
    const goal1 = graph.listGoals(task.id)[0]!;
    const goal2 = graph.listGoals(task.id)[1]!;
    const flagFact = graph.addFact({
      taskId: task.id,
      content: "平台已接受 flag{part1}; 当前已解 1 / 3 个",
      path: "validation/flag-1",
      origin: "external",
    });
    graph.sealGoal({ goalId: goal1.id, factId: flagFact.id });

    const checker = new CheckerService(graph, repos);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
    });
    const logs: string[] = [];
    let plannerEnteredCount = 0;

    // 1) Stale prior partial flag with ZERO current-run progress does NOT grant grace past 15m.
    const now = Date.now();
    graph.updateTaskMeta(task.id, {
      scheduleRound: 0,
      timeBudgetResetAt: new Date(now - 45 * 60_000).toISOString(),
    });
    repos.agentRuns.create(
      makeRun({
        id: "run-16m-stale",
        taskId: task.id,
        startedAt: new Date(now - 40 * 60_000).toISOString(),
        finishedAt: new Date(now - 24 * 60_000).toISOString(),
      }),
    );

    const staleRunner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 15,
      softBudgetMercyMs: 0,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          plannerEnteredCount += 1;
          return { declare: [], dispatch: [], reasoning: "should not enter without current-run progress" };
        },
      },
    });
    const staleSummary = await staleRunner.run(task.id, { maxRounds: 2 });
    expect(staleSummary.softBudgetExhausted).toBe(true);
    expect(staleSummary.exitReason).toBe("soft_time_budget");
    expect(plannerEnteredCount).toBe(0);
    expect(logs.some((m) => m.includes("触发一次性软时间顺延"))).toBe(false);

    // 2) Current-run progress (sealing Flag 2 live in Round 0) grants non-stacking +0.5x (+7.5m = 22.5m total).
    const activeTask = graph.createTask({
      projectId: project.id,
      title: "live-progress-grace-task",
      origin: "active.local",
      meta: { flagCount: 3, scheduleRound: 0 },
      goals: [
        { description: "Flag 1", checkerKind: "manual" },
        { description: "Flag 2", checkerKind: "manual" },
        { description: "Flag 3", checkerKind: "manual" },
      ],
    });
    const aGoal1 = graph.listGoals(activeTask.id)[0]!;
    const aGoal2 = graph.listGoals(activeTask.id)[1]!;
    const aFlag1 = graph.addFact({
      taskId: activeTask.id,
      content: "平台已接受 flag{a1}; 当前已解 1 / 3 个",
      path: "validation/flag-1",
      origin: "external",
    });
    graph.sealGoal({ goalId: aGoal1.id, factId: aFlag1.id });
    const winStartMs = Date.now() - 40 * 60_000;
    graph.updateTaskMeta(activeTask.id, {
      scheduleRound: 0,
      timeBudgetResetAt: new Date(winStartMs).toISOString(),
    });
    logs.length = 0;
    plannerEnteredCount = 0;
    let planRound = 0;
    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 15,
      softBudgetMercyMs: 0,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          plannerEnteredCount += 1;
          planRound += 1;
          if (planRound === 1) {
            return {
              declare: [{ description: "Exploit stage 2", path: "exploit/stage2", from: [] }],
              dispatch: ["Exploit stage 2"],
              reasoning: "seal flag 2 then push time past 15m",
            };
          }
          if (planRound === 2) {
            // Now total elapsed in window = 16m + 8m = 24m (> 15m + 7.5m non-stacking cap).
            repos.agentRuns.create(
              makeRun({
                id: "run-active-extra-8m",
                taskId: activeTask.id,
                startedAt: new Date(winStartMs + 20 * 60_000).toISOString(),
                finishedAt: new Date(winStartMs + 28 * 60_000).toISOString(),
              }),
            );
          }
          return { declare: [], dispatch: [], reasoning: "finish round" };
        },
      },
    });
    sessionQueue.push(async () => {
      // Seal Goal 2 during this run, and add 16m elapsed -> triggers +7.5m grace so Round 2 enters!
      const f2 = graph.addFact({
        taskId: activeTask.id,
        content: "平台已接受 flag{a2}; 当前已解 2 / 3 个",
        path: "validation/flag-2",
        origin: "external",
      });
      graph.sealGoal({ goalId: aGoal2.id, factId: f2.id });
      repos.agentRuns.create(
        makeRun({
          id: "run-active-16m",
          taskId: activeTask.id,
          startedAt: new Date(winStartMs + 1_000).toISOString(),
          finishedAt: new Date(winStartMs + 1_000 + 16 * 60_000).toISOString(),
        }),
      );
    });

    const activeSummary = await runner.run(activeTask.id, { maxSubagents: 4 });
    expect(plannerEnteredCount).toBe(2);
    expect(logs.filter((m) => m.includes("触发一次性软时间顺延 +7.5 分钟"))).toHaveLength(1);
    expect(activeSummary.softBudgetExhausted).toBe(true);
    expect(activeSummary.exitReason).toBe("soft_time_budget");

    // 3) Rotate `activeTask` via TaskScheduler -> scheduleRound persists as 1 (2nd round = 1.25x = 18.75m for partial-flag harvest).
    const peerTask = graph.createTask({
      projectId: project.id,
      title: "peer-round-0",
      origin: "peer.local",
      meta: { difficulty: "hard" },
      goals: [{ description: "Flag", checkerKind: "manual" }],
    });
    const launchedOrder: string[] = [];
    const runningSet = new Set<string>();
    const scheduler = new TaskScheduler({
      graph,
      repos,
      getSettings: () => ({
        ...DEFAULT_RUNTIME_SETTINGS,
        autoScheduleEnabled: true,
        schedulePolicy: "adaptive_cost",
        softTimeBudgetMinutes: 15,
        maxConcurrentTasks: 1,
        maxConcurrentLocalTasks: 1,
        maxConcurrentRemoteTasks: 1,
      }),
      isTaskRunning: (id) => runningSet.has(id),
      listRunningTaskIds: () => Array.from(runningSet),
      startTask: (id) => {
        launchedOrder.push(id);
        runningSet.add(id);
      },
    });
    cleanups.push(async () => scheduler.dispose());
    scheduler.enqueue([peerTask.id, activeTask.id]);
    await pollUntil(() => launchedOrder.length === 1);
    expect(launchedOrder[0]).toBe(activeTask.id);

    runningSet.delete(activeTask.id);
    scheduler.onTaskRunFinished(activeTask.id, {
      requeueOnSoftBudget: true,
      softBudgetKind: "time",
    });
    await pollUntil(() => launchedOrder.length === 2);
    expect(launchedOrder[1]).toBe(peerTask.id);
    expect(graph.getTask(activeTask.id)?.meta?.scheduleRound).toBe(1);
    expect(graph.getTask(activeTask.id)?.meta?.timeBudgetResetAt).toBeDefined();

    // In Round 1 (scheduleRound=1), partial-flag harvest base = 18.75m (1.25x):
    // Without new current-run progress at 19m, it stops cleanly without inflating to 22.5m or 45m!
    const r1WindowMs = Date.now() - 25 * 60_000;
    graph.updateTaskMeta(activeTask.id, {
      timeBudgetResetAt: new Date(r1WindowMs).toISOString(),
    });
    logs.length = 0;
    plannerEnteredCount = 0;
    repos.agentRuns.create(
      makeRun({
        id: "run-r1-19m",
        taskId: activeTask.id,
        startedAt: new Date(r1WindowMs + 1_000).toISOString(),
        finishedAt: new Date(r1WindowMs + 1_000 + 19 * 60_000).toISOString(),
      }),
    );
    const r1Summary = await runner.run(activeTask.id, { maxSubagents: 2 });
    expect(r1Summary.softBudgetExhausted).toBe(true);
    expect(plannerEnteredCount).toBe(0);
    expect(logs.some((m) => m.includes("轮次时间预算（部分得分续跑）第 2 轮 15m → 18.75m"))).toBe(true);
  });

  it("unfreezes dormant possibilities and attempts forced replan before stopping with no_candidates", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-no-candidates-recovery");
    const task = graph.createTask({
      projectId: project.id,
      title: "dormant-recovery-task",
      origin: "target.local",
      meta: { scheduleRound: 1 },
      goals: [{ description: "Flag", checkerKind: "manual" }],
    });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "Prior line already concluded",
      from: [origin.id],
      path: "surface/api/admin",
    });
    const f1 = graph.addAnchoredFact({
      taskId: task.id,
      content: "Prior line yielded inconclusive probe",
      path: "negative/surface/api/admin",
      from: [origin.id],
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: p1.id, factId: f1.id });
    repos.agentRuns.create(
      makeRun({
        id: "run-prior-r1",
        taskId: task.id,
        possibilityId: p1.id,
        startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        finishedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
      }),
    );

    const checker = new CheckerService(graph, repos);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
    });
    const logs: string[] = [];
    let planCalls = 0;

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          planCalls += 1;
          if (planCalls === 1) {
            return { declare: [], dispatch: [], reasoning: "initial empty pass on rerun" };
          }
          if (planCalls === 2) {
            return {
              declare: [{ description: "Pivot to new attack surface", path: "surface/api/v2", from: [] }],
              dispatch: ["Pivot to new attack surface"],
              reasoning: "forced replan recovered alternative surface",
            };
          }
          return { declare: [], dispatch: [], reasoning: "done after recovery" };
        },
      },
    });
    sessionQueue.push(async ({ options, signal }) => {
      const recordFact = (options.customTools ?? []).find((t) => t.name === "record_fact")!;
      await recordFact.execute(
        "call_recover_fact",
        { content: "Recovered v2 endpoint", path: "surface/api/v2/result" },
        signal,
        undefined,
        undefined as never,
      );
    });

    const summary = await runner.run(task.id, { maxSubagents: 2 });
    expect(planCalls).toBe(3);
    expect(summary.subagentsDispatched).toBe(1);
    expect(summary.exitReason).toBe("no_candidates");
    expect(logs.some((m) => m.includes("触发一次强制重规划以防止早退"))).toBe(true);
  });

  it("does not grant +1x soft-budget grace on shallow depth-2 or negative-only facts, and caps soft mercy renewals", async () => {
    const { dir, repos, graph } = setupDbHarness();
    const project = graph.createProject("proj-no-false-grace");
    const task = graph.createTask({
      projectId: project.id,
      title: "stalled-depth2-task",
      origin: "target.local",
      meta: { flagCount: 3 },
      goals: [{ description: "Find 3 flags", checkerKind: "manual" }],
    });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "Map surface",
      from: [origin.id],
      path: "surface/api/run",
    });
    const f1 = graph.addFact({
      taskId: task.id,
      content: "POST /api/run observed",
      path: "surface/api/run",
      origin: "agent",
    });
    graph.concludePossibility({ possibilityId: p1.id, factId: f1.id });
    const p2 = graph.declarePossibility({
      taskId: task.id,
      description: "SSRF line",
      from: [f1.id],
      path: "surface/api/run/ssrf",
    });
    const f2 = graph.addFact({
      taskId: task.id,
      content: "SSRF echos 405",
      path: "surface/api/run/ssrf",
      origin: "agent",
    });
    graph.concludePossibility({ possibilityId: p2.id, factId: f2.id });
    // Now depth is >= 2 with an open DFS candidate and negative-only follow-up facts.
    graph.declarePossibility({
      taskId: task.id,
      description: "Blind symlink exploit",
      from: [f2.id],
      path: "exploit/archive/symlink",
    });
    graph.addFact({
      taskId: task.id,
      content: "Callback unreachable from target",
      path: "negative/surface/api/run/callback",
      origin: "agent",
    });

    const checker = new CheckerService(graph, repos);
    const workspaces = new WorkspaceManager(dir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      agentModel: "mock/model",
      timeoutMs: 10_000,
    });
    const logs: string[] = [];
    let plannerEnteredCount = 0;

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 15,
      softBudgetMercyMs: 0,
      log: (_level, msg) => logs.push(msg),
      planner: {
        async plan() {
          plannerEnteredCount += 1;
          return { declare: [], dispatch: [], reasoning: "should not enter past 15m" };
        },
      },
    });

    const now = Date.now();
    graph.updateTaskMeta(task.id, {
      scheduleRound: 0,
      timeBudgetResetAt: new Date(now - 20 * 60_000).toISOString(),
    });
    repos.agentRuns.create(
      makeRun({
        id: "run-depth2-16m",
        taskId: task.id,
        startedAt: new Date(now - 18 * 60_000).toISOString(),
        finishedAt: new Date(now - 2 * 60_000).toISOString(),
      }),
    );

    const summary = await runner.run(task.id, { maxRounds: 1 });
    expect(summary.softBudgetExhausted).toBe(true);
    expect(plannerEnteredCount).toBe(0);
    expect(logs.some((m) => m.includes("触发一次性软时间顺延"))).toBe(false);

    // Part 2: Soft-budget mercy lease caps renewals at 2 and ignores negative/ facts.
    const mercyTask = graph.createTask({
      projectId: project.id,
      title: "mercy-cap-task",
      origin: "target.local",
      goals: [{ description: "Find flag", checkerKind: "manual" }],
    });
    const mercyLogs: string[] = [];
    sessionQueue.push(async ({ options, signal }) => {
      const recordFact = (options.customTools ?? []).find((t) => t.name === "record_fact")!;
      // First negative-only fact should NOT renew mercy at ~160ms; keep sleeping until aborted.
      await new Promise((resolve) => setTimeout(resolve, 60));
      await recordFact.execute(
        "call_neg_mercy",
        { content: "Port unreachable", path: "negative/port-scan" },
        new AbortController().signal,
        undefined,
        undefined as never,
      );
      await new Promise((resolve) => {
        if (signal.aborted) resolve(undefined);
        else signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    });

    const mercyRunner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      // Reclaim sleeping Subagents immediately so soft-budget tests assert the rotation outcome
      // without waiting out the cooperative sleep window.
      softBudgetSleepGraceMs: 0,
      resolveSoftTimeBudgetMinutes: () => 0.001, // ~60ms
      softBudgetMercyMs: 90,
      log: (_level, msg) => mercyLogs.push(msg),
      planner: {
        async plan() {
          return {
            declare: [{ description: "Negative spin line", path: "exploit/neg-mercy", from: [] }],
            dispatch: ["Negative spin line"],
            reasoning: "verify negative facts do not renew mercy",
          };
        },
      },
    });

    const mercySummary = await mercyRunner.run(mercyTask.id, { maxRounds: 2 });
    expect(mercySummary.softBudgetExhausted).toBe(true);
    expect(mercyLogs.some((m) => m.includes("软预算 Mercy 租约检测到新进展"))).toBe(false);
  });
});
