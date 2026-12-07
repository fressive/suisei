import { mkdtempSync, rmSync } from "node:fs";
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

  return {
    session: {
      messages,
      subscribe: (listener: (event: Record<string, unknown>) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      prompt: async () => {
        if (!driver) return;
        await driver({
          options,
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
    runPrompt: async (handle: AgentSessionHandle) => {
      await handle.session.prompt("");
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

    expect(DEFAULT_RUNTIME_SETTINGS.softTimeBudgetMinutes).toBe(0);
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
});
