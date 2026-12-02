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
  resolveTaskTimeBudgetMinutes,
} from "../plugins/auto-hint.ts";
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

  it("persists, validates, exports/imports, and layers taskTimeBudgetMinutes across global and project settings", () => {
    const { repos, graph } = setupDbHarness();

    expect(DEFAULT_RUNTIME_SETTINGS.taskTimeBudgetMinutes).toBe(0);
    expect(CONCURRENCY_SETTING_KEYS).toContain("taskTimeBudgetMinutes");

    const saved = saveRuntimeSettings(repos.settings, { taskTimeBudgetMinutes: 12.5 });
    expect(saved.taskTimeBudgetMinutes).toBe(12.5);
    expect(loadRuntimeSettings(repos.settings).taskTimeBudgetMinutes).toBe(12.5);
    expect(() => saveRuntimeSettings(repos.settings, { taskTimeBudgetMinutes: -1 })).toThrow(
      /taskTimeBudgetMinutes/,
    );

    const exported = exportConcurrencyConfig(saved);
    expect(exported.concurrency.taskTimeBudgetMinutes).toBe(12.5);
    const importedPatch = parseConcurrencyConfigImport({ concurrency: { taskTimeBudgetMinutes: 4.5 } });
    expect(importedPatch.taskTimeBudgetMinutes).toBe(4.5);

    expect(resolveTaskTimeBudgetMinutes(saved, undefined)).toBe(12.5);
    expect(resolveTaskTimeBudgetMinutes(saved, { taskTimeBudgetMinutes: null })).toBe(12.5);
    expect(resolveTaskTimeBudgetMinutes(saved, { taskTimeBudgetMinutes: 0 })).toBe(0);
    expect(resolveTaskTimeBudgetMinutes(saved, { taskTimeBudgetMinutes: 3.5 })).toBe(3.5);

    const project = graph.createProject("proj-budget", {
      settings: { taskTimeBudgetMinutes: 8 },
    });
    expect(project.settings.taskTimeBudgetMinutes).toBe(8);
    const cleared = graph.updateProject(project.id, {
      settings: { taskTimeBudgetMinutes: null },
    });
    expect(cleared.settings.taskTimeBudgetMinutes).toBeUndefined();

    const bundle = exportProjectBundle({ repos, projectId: project.id });
    bundle.project.settings = { taskTimeBudgetMinutes: 15 };
    const imported = importProjectBundle({ bundle, graph, repos });
    expect(graph.getProject(imported.project.id)?.settings.taskTimeBudgetMinutes).toBe(15);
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
    expect(subagentRun?.error).toContain("任务已达到总时间预算");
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
});
