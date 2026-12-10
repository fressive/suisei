import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Database,
  GraphService,
  Suisei,
  TaskScheduler,
  classifyRemoteTask,
  createPluginRegistry,
  createSqliteRepositories,
  isContainerCapacityError,
  isRetryablePrepareError,
  loadRuntimeSettings,
  saveRuntimeSettings,
  sortQueuedEntries,
  type PlatformContainerPlugin,
  type PlatformProvider,
  type Task,
} from "../index.ts";
import { prepareTaskContainer } from "../plugins/sync.ts";

function setupGraph() {
  const db = new Database(":memory:");
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  return { db, repos, graph };
}

describe("scheduler runtime settings validation", () => {
  it("validates cross-field concurrency constraints atomically", () => {
    const { repos } = setupGraph();

    const saved = saveRuntimeSettings(repos.settings, {
      autoScheduleEnabled: true,
      platformMaxContainers: 5,
      maxConcurrentTasks: 4,
      maxConcurrentRemoteTasks: 3,
      maxConcurrentLocalTasks: 2,
    });
    expect(saved.platformMaxContainers).toBe(5);
    expect(saved.maxConcurrentTasks).toBe(4);
    expect(saved.maxConcurrentRemoteTasks).toBe(3);
    expect(saved.maxConcurrentLocalTasks).toBe(2);

    // Reject remote > platformMaxContainers and keep prior settings untouched.
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        maxConcurrentTasks: 10,
        maxConcurrentRemoteTasks: 6,
      }),
    ).toThrow(/平台最大容器数/);
    expect(loadRuntimeSettings(repos.settings).maxConcurrentTasks).toBe(4);

    // Reject remote > total.
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        platformMaxContainers: 8,
        maxConcurrentTasks: 3,
        maxConcurrentRemoteTasks: 4,
      }),
    ).toThrow(/总并发上限/);

    // Reject local > total.
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        maxConcurrentTasks: 3,
        maxConcurrentLocalTasks: 4,
      }),
    ).toThrow(/总并发上限/);

    expect(() =>
      saveRuntimeSettings(repos.settings, {
        platformMaxContainers: 0,
      }),
    ).toThrow(/>= 1/);

    // Accepts large (> 15m / > 30m) timeoutMs values with no upper cap while enforcing >= 1000ms.
    expect(loadRuntimeSettings(repos.settings).timeoutMs).toBe(18 * 60 * 1000);
    repos.settings.set("runtime.timeoutMs", String(45 * 60 * 1000), "2026-11-22T00:00:00.000Z");
    expect(loadRuntimeSettings(repos.settings).timeoutMs).toBe(45 * 60 * 1000);
    expect(
      saveRuntimeSettings(repos.settings, {
        timeoutMs: 120 * 60 * 1000,
      }).timeoutMs,
    ).toBe(120 * 60 * 1000);
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        timeoutMs: 500,
      }),
    ).toThrow(/>= 1000/);

    expect(saveRuntimeSettings(repos.settings, { thinkingLevel: "xhigh" }).thinkingLevel).toBe(
      "xhigh",
    );
    expect(saveRuntimeSettings(repos.settings, { thinkingLevel: "max" }).thinkingLevel).toBe("max");
    expect(loadRuntimeSettings(repos.settings).thinkingLevel).toBe("max");
  });
});

describe("queue repository & policy sorting", () => {
  it("persists enqueue order, front insertion, and project-scoped reorder", () => {
    const { repos, graph } = setupGraph();
    const p1 = graph.createProject("proj-1");
    const p2 = graph.createProject("proj-2");

    const t1 = graph.createTask({ projectId: p1.id, title: "p1-a", origin: "o", goals: [] });
    const t2 = graph.createTask({ projectId: p2.id, title: "p2-a", origin: "o", goals: [] });
    const t3 = graph.createTask({ projectId: p1.id, title: "p1-b", origin: "o", goals: [] });
    const t4 = graph.createTask({ projectId: p1.id, title: "p1-c", origin: "o", goals: [] });

    repos.schedulerQueue.enqueue(
      [
        { taskId: t1.id, projectId: p1.id, addedAt: "2026-01-01T00:00:00Z" },
        { taskId: t2.id, projectId: p2.id, addedAt: "2026-01-01T00:00:01Z" },
        { taskId: t3.id, projectId: p1.id, addedAt: "2026-01-01T00:00:02Z" },
      ],
      {},
    );
    // Insert t4 to front.
    repos.schedulerQueue.enqueue(
      [{ taskId: t4.id, projectId: p1.id, addedAt: "2026-01-01T00:00:03Z" }],
      { front: true },
    );

    expect(repos.schedulerQueue.list().map((e) => e.taskId)).toEqual([t4.id, t1.id, t2.id, t3.id]);

    // Project-scoped reorder preserves p2's slot index (index 2).
    repos.schedulerQueue.reorder([t3.id, t1.id, t4.id], p1.id);
    expect(repos.schedulerQueue.list().map((e) => e.taskId)).toEqual([t3.id, t1.id, t2.id, t4.id]);

    // Clearing project 1 leaves project 2 intact.
    expect(repos.schedulerQueue.clear(p1.id)).toBe(3);
    expect(repos.schedulerQueue.list().map((e) => e.taskId)).toEqual([t2.id]);
  });

  it("supports FIFO plus solve-count and difficulty sorting comparators", () => {
    const items = [
      { position: 0, meta: { difficulty: "hard", solveCount: 5, score: 500 }, id: "a" },
      { position: 1, meta: { difficulty: "easy", solveCount: 40, score: 100 }, id: "b" },
      { position: 2, meta: { difficulty: "medium", solveCount: 15, score: 250 }, id: "c" },
    ];

    expect(sortQueuedEntries(items, "fifo").map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(sortQueuedEntries(items, "solves_desc").map((i) => i.id)).toEqual(["b", "c", "a"]);
    expect(sortQueuedEntries(items, "solves_asc").map((i) => i.id)).toEqual(["a", "c", "b"]);
    expect(sortQueuedEntries(items, "difficulty_asc").map((i) => i.id)).toEqual(["b", "c", "a"]);
    expect(sortQueuedEntries(items, "difficulty_desc").map((i) => i.id)).toEqual(["a", "c", "b"]);
  });

  it("classifies remote vs local tasks by meta override, platform, or assets", () => {
    const { graph } = setupGraph();
    const project = graph.createProject("proj-classify");

    const explicitRemote = graph.createTask({
      projectId: project.id,
      title: "explicit-remote",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const plainLocal = graph.createTask({
      projectId: project.id,
      title: "plain-local",
      origin: "o",
      goals: [],
    });
    const hostAsset = graph.createAsset({
      projectId: project.id,
      kind: "host",
      name: "10.0.0.5:8080",
      state: "alive",
    });
    const assetRemote = graph.createTask({
      projectId: project.id,
      title: "asset-remote",
      origin: "o",
      goals: [],
    });
    graph.addFact({
      taskId: assetRemote.id,
      content: "target host",
      path: "recon",
      assetId: hostAsset.id,
      origin: "external",
    });

    expect(classifyRemoteTask(explicitRemote, graph)).toBe(true);
    expect(classifyRemoteTask(plainLocal, graph)).toBe(false);
    expect(classifyRemoteTask(assetRemote, graph)).toBe(true);

    // Explicit false overrides asset inference.
    const forcedLocal = graph.updateTaskMeta(assetRemote.id, { requiresContainer: false });
    expect(classifyRemoteTask(forcedLocal, graph)).toBe(false);
  });
});

describe("TaskScheduler dispatching & constraints", () => {
  it("enforces total, remote, local, and non-blocking head-of-line scheduling", () => {
    const { repos, graph } = setupGraph();
    const project = graph.createProject("proj-queue");

    const r1 = graph.createTask({
      projectId: project.id,
      title: "R1",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const r2 = graph.createTask({
      projectId: project.id,
      title: "R2",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const r3 = graph.createTask({
      projectId: project.id,
      title: "R3",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const l1 = graph.createTask({
      projectId: project.id,
      title: "L1",
      origin: "o",
      meta: { requiresContainer: false },
      goals: [],
    });
    const l2 = graph.createTask({
      projectId: project.id,
      title: "L2",
      origin: "o",
      meta: { requiresContainer: false },
      goals: [],
    });

    saveRuntimeSettings(repos.settings, {
      autoScheduleEnabled: true,
      platformMaxContainers: 2,
      maxConcurrentTasks: 3,
      maxConcurrentRemoteTasks: 2,
      maxConcurrentLocalTasks: 2,
    });

    const running = new Set<string>();
    const startedOrder: string[] = [];

    const scheduler = new TaskScheduler({
      graph,
      repos,
      getSettings: () => loadRuntimeSettings(repos.settings),
      isTaskRunning: (taskId) => running.has(taskId),
      listRunningTaskIds: () => Array.from(running),
      startTask: (taskId) => {
        running.add(taskId);
        graph.setTaskStatus(taskId, "running");
        startedOrder.push(taskId);
      },
    });

    // Queue R1, R2, R3, L1, L2
    const enq = scheduler.enqueue([r1.id, r2.id, r3.id, l1.id, l2.id]);
    expect(enq.added).toHaveLength(5);

    // R1 & R2 hit remote limit (2), R3 is skipped (not blocking!), L1 fills total limit (3).
    expect(startedOrder).toEqual([r1.id, r2.id, l1.id]);
    const state1 = scheduler.getState();
    expect(state1.running).toEqual({ total: 3, remote: 2, local: 1 });
    expect(state1.queuedCount).toBe(2);

    // Finish L1 -> L2 starts (remote still full at 2).
    running.delete(l1.id);
    graph.setTaskStatus(l1.id, "finished");
    scheduler.onTaskRunFinished(l1.id);
    expect(startedOrder).toEqual([r1.id, r2.id, l1.id, l2.id]);
    expect(scheduler.getState().running).toEqual({ total: 3, remote: 2, local: 1 });

    // Finish R1 -> R3 now takes the freed remote slot!
    running.delete(r1.id);
    graph.setTaskStatus(r1.id, "finished");
    scheduler.onTaskRunFinished(r1.id);
    expect(startedOrder).toEqual([r1.id, r2.id, l1.id, l2.id, r3.id]);
    expect(scheduler.getState().running).toEqual({ total: 3, remote: 2, local: 1 });
  });

  it("enforces per-project container quota alongside global limits", () => {
    const { repos, graph } = setupGraph();
    const projA = graph.createProject("proj-A", {
      settings: { platform: { kind: "mock", baseUrl: "http://mock", maxContainers: 1 } },
    });
    const projB = graph.createProject("proj-B");

    const a1 = graph.createTask({
      projectId: projA.id,
      title: "A1",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const a2 = graph.createTask({
      projectId: projA.id,
      title: "A2",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });
    const b1 = graph.createTask({
      projectId: projB.id,
      title: "B1",
      origin: "o",
      meta: { requiresContainer: true },
      goals: [],
    });

    saveRuntimeSettings(repos.settings, {
      autoScheduleEnabled: true,
      platformMaxContainers: 5,
      maxConcurrentTasks: 4,
      maxConcurrentRemoteTasks: 3,
      maxConcurrentLocalTasks: 2,
    });

    const running = new Set<string>();
    const started: string[] = [];

    const scheduler = new TaskScheduler({
      graph,
      repos,
      getSettings: () => loadRuntimeSettings(repos.settings),
      isTaskRunning: (taskId) => running.has(taskId),
      listRunningTaskIds: () => Array.from(running),
      startTask: (taskId) => {
        running.add(taskId);
        graph.setTaskStatus(taskId, "running");
        started.push(taskId);
      },
    });

    scheduler.enqueue([a1.id, a2.id, b1.id]);
    // projA allows max 1 container -> a2 waits while b1 starts alongside a1.
    expect(started).toEqual([a1.id, b1.id]);

    running.delete(a1.id);
    graph.setTaskStatus(a1.id, "finished");
    scheduler.onTaskRunFinished(a1.id);
    expect(started).toEqual([a1.id, b1.id, a2.id]);
  });

  it("starts and closes platform containers around scheduled remote runs and recovers crashes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-test-"));
    const dbPath = join(tempDir, "suisei.db");
    const lifecycleEvents: string[] = [];

    const registerMockProvider = (app: Suisei): void => {
      const provider: PlatformProvider = {
        kind: "mock-ctf",
        label: "Mock CTF",
        checkerName: "mock-check",
        supportsContainer: true,
        createPlugin: (): PlatformContainerPlugin => ({
          name: "mock-ctf",
          async listTasks() {
            return [];
          },
          asChecker() {
            return {
              name: "mock-check",
              async verify() {
                return { passed: true, reason: "verified" };
              },
            };
          },
          async startContainer(externalId) {
            lifecycleEvents.push(`start:${externalId}`);
            return {
              addresses: [`10.99.0.${externalId === "c1" ? "1" : "2"}:8080`],
              status: "available",
            };
          },
          async closeContainer(externalId) {
            lifecycleEvents.push(`close:${externalId}`);
            return { closed: true };
          },
        }),
      };
      app.registerPlatformProvider(provider);
    };

    let app = new Suisei({
      databasePath: dbPath,
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    try {
      registerMockProvider(app);
      app.updateRuntimeSettings({
        autoScheduleEnabled: true,
        platformMaxContainers: 1,
        maxConcurrentTasks: 2,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });

      const proj = app.graph.createProject("Auto Container Project", {
        settings: {
          platform: { kind: "mock-ctf", baseUrl: "http://mock.local", token: "tok" },
        },
      });

      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-1",
        origin: "chal-1",
        externalId: "c1",
        meta: { requiresContainer: true },
        goals: [
          { description: "get flag 1", checkerKind: "programmatic", checkerName: "mock-check" },
        ],
      });
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-2",
        origin: "chal-2",
        externalId: "c2",
        meta: { requiresContainer: true },
        goals: [
          { description: "get flag 2", checkerKind: "programmatic", checkerName: "mock-check" },
        ],
      });

      app.taskRunner.run = async (taskId) => {
        const task = app.graph.getTask(taskId) as Task;
        lifecycleEvents.push(`run:${task.externalId}`);
        const g = app.graph.listGoals(taskId)[0]!;
        const fact = app.graph.addFact({
          taskId,
          content: "flag{ok}",
          path: "pwn",
          origin: "agent",
        })!;
        const poss = app.graph.declarePossibility({
          taskId,
          description: "submit",
          path: "pwn",
          creator: "agent",
          from: [fact.id],
        });
        app.graph.concludePossibility({ possibilityId: poss.id, factId: fact.id });
        app.graph.setTaskStatus(taskId, "finished");
        return {
          taskId,
          rounds: 1,
          completed: true,
          factsAdded: 1,
          possibilitiesDeclared: 1,
          goalsSatisfied: [g.id],
        };
      };

      app.scheduler.enqueue([t1.id, t2.id]);

      // Wait briefly for both sequential container-gated tasks to start -> run -> close -> start next.
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000;
        const poll = (): void => {
          if (lifecycleEvents.includes("close:c2")) {
            resolve();
            return;
          }
          if (Date.now() > deadline) {
            reject(
              new Error(`Timed out waiting for container sequence: ${lifecycleEvents.join(", ")}`),
            );
            return;
          }
          setTimeout(poll, 20);
        };
        poll();
      });

      // Strictly serialized because remoteLimit=1: c1 closes BEFORE c2 starts!
      expect(lifecycleEvents).toEqual([
        "start:c1",
        "run:c1",
        "close:c1",
        "start:c2",
        "run:c2",
        "close:c2",
      ]);

      // Verify crash recovery: insert a fake stale `dispatched` entry and a valid `queued` entry,
      // close DB cleanly, and reopen Suisei.
      const t3 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-3",
        origin: "o",
        goals: [],
      });
      const t4 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-4",
        origin: "o",
        goals: [],
      });
      app.repos.schedulerQueue.enqueue(
        [
          { taskId: t3.id, projectId: proj.id, addedAt: "2026-01-01T00:00:00Z" },
          { taskId: t4.id, projectId: proj.id, addedAt: "2026-01-01T00:00:01Z" },
        ],
        {},
      );
      app.repos.schedulerQueue.markDispatched(t3.id, "2026-01-01T00:00:02Z");
      await app.close();

      app = new Suisei({
        databasePath: dbPath,
        dataRoot: join(tempDir, "data"),
        log: () => undefined,
      });
      const recovered = app.scheduler.getState();
      expect(recovered.queue.map((q) => ({ id: q.taskId, status: q.status }))).toEqual([
        { id: t3.id, status: "queued" },
        { id: t4.id, status: "queued" },
      ]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves queued remote tasks when platform hits container capacity and resumes after release", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("Capacity Test");
      const r1 = graph.createTask({
        projectId: proj.id,
        title: "r1",
        origin: "r1",
        meta: { requiresContainer: true },
        goals: [],
      });
      const l1 = graph.createTask({
        projectId: proj.id,
        title: "l1",
        origin: "l1",
        meta: { requiresContainer: false },
        goals: [],
      });
      const r2 = graph.createTask({
        projectId: proj.id,
        title: "r2",
        origin: "r2",
        meta: { requiresContainer: true },
        goals: [],
      });
      const r3 = graph.createTask({
        projectId: proj.id,
        title: "r3",
        origin: "r3",
        meta: { requiresContainer: true },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 4,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 2,
      };

      let platformFull = true;
      const prepared: string[] = [];
      const started: string[] = [];
      const running = new Set<string>();
      const logs: Array<{ level: string; message: string }> = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        remoteCapacityRetryMs: 60_000,
        prepareTask: async (taskId, requiresRemote) => {
          prepared.push(taskId);
          if (requiresRemote && platformFull) {
            throw new Error(
              "max active challenge instances reached (3), please close an existing challenge before starting a new one",
            );
          }
          if (taskId === r2.id) {
            throw new Error("challenge missing permanently");
          }
        },
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
        onLog: (level, message) => {
          logs.push({ level, message });
        },
      });

      expect(
        isContainerCapacityError(new Error("max active challenge instances reached (3)")),
      ).toBe(true);
      expect(isContainerCapacityError(new Error("challenge missing permanently"))).toBe(false);

      scheduler.enqueue([r1.id, l1.id, r2.id, r3.id]);
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Local task l1 ran and remains dispatched; r1 reverted cleanly to queued without touching r2/r3.
      expect(started).toEqual([l1.id]);
      expect(prepared).toEqual([r1.id, l1.id]);
      expect(scheduler.getState().queue.map((q) => ({ id: q.taskId, status: q.status }))).toEqual([
        { id: r1.id, status: "queued" },
        { id: l1.id, status: "dispatched" },
        { id: r2.id, status: "queued" },
        { id: r3.id, status: "queued" },
      ]);
      expect(logs.some((entry) => entry.level === "warn")).toBe(true);

      // Releasing an external/orphan container clears the capacity pause and resumes queue.
      platformFull = false;
      scheduler.notifyContainerReleased(undefined, true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(started).toEqual([l1.id, r1.id]);

      // Once r1 finishes (freeing the single remote slot), r2 hits a non-capacity error and is
      // dropped while r3 proceeds cleanly.
      running.delete(r1.id);
      graph.setTaskStatus(r1.id, "finished");
      scheduler.onTaskRunFinished(r1.id);
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(started).toEqual([l1.id, r1.id, r3.id]);
      expect(scheduler.getState().queue.some((q) => q.taskId === r2.id)).toBe(false);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("reclaims orphaned platform instances when capacity is saturated and backs off across attempts", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("Orphan Reclaim");
      const r1 = graph.createTask({
        projectId: proj.id,
        title: "r1",
        origin: "r1",
        meta: { requiresContainer: true },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 3,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 2,
      };

      let platformFull = true;
      let reconcileCalls = 0;
      const started: string[] = [];
      const running = new Set<string>();

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        // Keep the retry window short so the test observes the escalation.
        remoteCapacityRetryMs: 10,
        reconcileRemoteContainers: async () => {
          reconcileCalls += 1;
          // First reconciliation closes the leaked instance and frees the platform.
          platformFull = false;
          return 1;
        },
        prepareTask: async (_taskId, requiresRemote) => {
          if (requiresRemote && platformFull) {
            throw new Error("max active challenge instances reached (3)");
          }
        },
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
      });

      scheduler.enqueue([r1.id]);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // The capacity pause must have triggered reconciliation, which released the
      // slot so the queued remote task could finally start.
      expect(reconcileCalls).toBeGreaterThan(0);
      expect(started).toEqual([r1.id]);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("nominates queued remote reservations for reclaim only while capacity is saturated and others wait", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("Queued Reservation Reclaim");
      const mkTask = (title: string) =>
        graph.createTask({
          projectId: proj.id,
          title,
          origin: title,
          meta: { requiresContainer: true },
          goals: [],
        });
      const r1 = mkTask("r1");
      const r2 = mkTask("r2");
      const r3 = mkTask("r3");

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 3,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 2,
      };

      let platformFull = true;
      const nominations: Array<readonly string[] | undefined> = [];
      const running = new Set<string>();

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        remoteCapacityRetryMs: 10,
        reconcileRemoteContainers: async (options) => {
          nominations.push(options?.reclaimQueuedTaskIds);
          platformFull = false;
          return 0;
        },
        prepareTask: async (_taskId, requiresRemote) => {
          if (requiresRemote && platformFull) {
            throw new Error("max active challenge instances reached (3)");
          }
        },
        startTask: () => undefined,
      });

      // Three queued remote tasks: the first dispatch saturates the platform and
      // leaves the other two waiting on a slot.
      scheduler.enqueue([r1.id, r2.id, r3.id]);
      await new Promise((resolve) => setTimeout(resolve, 80));

      // At least one reconciliation ran while the platform was saturated, and it
      // was told which queued tasks hold an idle reservation.
      expect(nominations.length).toBeGreaterThan(0);
      const nominated = new Set(nominations.at(-1));
      expect(nominated.size).toBeGreaterThan(0);
      // r2/r3 never got to run, and r1 was returned to the queue after its
      // failed start — all three are queued, idle and hold a reservation.
      expect(nominated).toContain(r2.id);
      expect(nominated).toContain(r3.id);
      expect(nominated).toContain(r1.id);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("does not nominate a lone queued remote task for reclaim", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("Lone Waiter");
      const r1 = graph.createTask({
        projectId: proj.id,
        title: "r1",
        origin: "r1",
        meta: { requiresContainer: true },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 3,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 2,
      };

      let platformFull = true;
      const nominations: Array<readonly string[] | undefined> = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: () => false,
        listRunningTaskIds: () => [],
        remoteCapacityRetryMs: 10,
        reconcileRemoteContainers: async (options) => {
          nominations.push(options?.reclaimQueuedTaskIds);
          platformFull = false;
          return 0;
        },
        prepareTask: async (_taskId, requiresRemote) => {
          if (requiresRemote && platformFull) {
            throw new Error("max active challenge instances reached (3)");
          }
        },
        startTask: () => undefined,
      });

      scheduler.enqueue([r1.id]);
      await new Promise((resolve) => setTimeout(resolve, 80));

      // Releasing the only waiter's slot would just make it start over.
      expect(nominations.length).toBeGreaterThan(0);
      expect(nominations.at(-1)).toEqual([]);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("waits for async reconcileRemoteContainers to settle before pumping the queue again", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("Async Reconcile");
      const r1 = graph.createTask({
        projectId: project.id,
        title: "remote-1",
        origin: "tsec",
        meta: { requiresContainer: true },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        maxConcurrentTasks: 2,
        maxConcurrentRemoteTasks: 2,
        maxConcurrentLocalTasks: 2,
        platformMaxContainers: 3,
      };

      let platformFull = true;
      let prepareAttempts = 0;
      const events: string[] = [];
      const running = new Set<string>();

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        remoteCapacityRetryMs: 10,
        reconcileRemoteContainers: async () => {
          events.push("reconcile-begin");
          await new Promise((resolve) => setTimeout(resolve, 25));
          platformFull = false;
          events.push("reconcile-end");
          return 1;
        },
        prepareTask: async (_taskId, requiresRemote) => {
          prepareAttempts += 1;
          events.push(`prepare-${prepareAttempts}:${platformFull ? "full" : "ok"}`);
          if (requiresRemote && platformFull) {
            throw new Error("max active challenge instances reached (3)");
          }
        },
        startTask: (taskId) => {
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
          events.push(`start:${taskId}`);
        },
      });

      scheduler.enqueue([r1.id]);
      await new Promise((resolve) => setTimeout(resolve, 90));

      // Exactly 2 prepare attempts: initial capacity failure, then post-reconcile launch.
      // No wasted mid-reconcile attempt racing against the async reconcile call.
      expect(prepareAttempts).toBe(2);
      expect(events).toEqual([
        "prepare-1:full",
        "reconcile-begin",
        "reconcile-end",
        "prepare-2:ok",
        `start:${r1.id}`,
      ]);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("holds remote slot while an async terminal container close is in flight", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-closing-race-"));
    const dbPath = join(tempDir, "test.db");
    const app = new Suisei({
      databasePath: dbPath,
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    try {
      const events: string[] = [];
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });

      const provider: PlatformProvider = {
        kind: "race-mock",
        label: "Race Mock",
        supportsContainer: true,
        createPlugin: (): PlatformContainerPlugin => ({
          kind: "race-mock",
          fetchTasks: async () => [],
          startContainer: async (externalId) => {
            events.push(`start:${externalId}`);
            return { addresses: [`10.0.0.1:80`], status: "available" };
          },
          getChallengeStatus: async (externalId) => ({
            externalId,
            containerStatus: externalId === "c1" ? "available" : "stopped",
            addresses: externalId === "c1" ? ["10.0.0.1:80"] : [],
          }),
          closeContainer: async (externalId) => {
            events.push(`close-begin:${externalId}`);
            if (externalId === "c1") {
              await closeGate;
            }
            events.push(`close-end:${externalId}`);
            return { closed: true };
          },
        }),
      };
      app.registerPlatformProvider(provider);
      app.updateRuntimeSettings({
        autoScheduleEnabled: true,
        platformMaxContainers: 1,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });

      const proj = app.graph.createProject("Race Project", {
        settings: {
          platform: { kind: "race-mock", baseUrl: "http://mock.local", token: "tok" },
        },
      });
      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-1",
        origin: "chal-1",
        externalId: "c1",
        meta: { requiresContainer: true },
        goals: [],
      });
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-2",
        origin: "chal-2",
        externalId: "c2",
        meta: { requiresContainer: true },
        goals: [],
      });

      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.0.0.1:80",
        state: "alive",
        meta: { unique_code: "c1", container_status: "available" },
      });

      app.taskRunner.run = async (taskId) => ({
        taskId,
        rounds: 1,
        completed: false,
        factsAdded: 0,
        possibilitiesDeclared: 0,
        goalsSatisfied: [],
      });

      // Mark t1 finished (kicks off async closeContainer("c1") without having finished yet),
      // then enqueue t2 while closeContainer("c1") is still in flight.
      app.graph.setTaskStatus(t1.id, "finished");
      app.scheduler.enqueue([t2.id]);
      await new Promise((resolve) => setTimeout(resolve, 30));

      // c2 must NOT have started while closeContainer("c1") is still in flight.
      expect(events).toEqual(["close-begin:c1"]);

      releaseClose();
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(events.slice(0, 3)).toEqual(["close-begin:c1", "close-end:c1", "start:c2"]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves scheduled tasks on graceful shutdown and auto-pumps queue when serve() starts", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-restart-"));
    const dbPath = join(tempDir, "suisei.db");
    const app1 = new Suisei({
      databasePath: dbPath,
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });

    try {
      const proj = app1.graph.createProject("Restart Resume");
      const t1 = app1.graph.createTask({
        projectId: proj.id,
        title: "chal-running",
        origin: "chal-running",
        goals: [],
      });
      const t2 = app1.graph.createTask({
        projectId: proj.id,
        title: "chal-waiting",
        origin: "chal-waiting",
        goals: [],
      });

      app1.updateRuntimeSettings({
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });

      let t1Started!: () => void;
      const t1StartedPromise = new Promise<void>((resolve) => {
        t1Started = resolve;
      });
      app1.taskRunner.run = async (taskId, runOptions) => {
        if (taskId === t1.id) {
          t1Started();
          await new Promise<void>((resolve) => {
            if (runOptions?.signal?.aborted) {
              resolve();
              return;
            }
            runOptions?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return {
          taskId,
          rounds: 1,
          completed: false,
          factsAdded: 0,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      };

      app1.scheduler.enqueue([t1.id, t2.id]);
      await t1StartedPromise;
      await app1.close();

      // Both scheduled tasks must remain in the queue as `queued` in original order.
      const app2 = new Suisei({
        databasePath: dbPath,
        dataRoot: join(tempDir, "data"),
        recoverStale: false,
        log: () => undefined,
      });
      try {
        expect(
          app2.repos.schedulerQueue.list().map((q) => ({ id: q.taskId, status: q.status })),
        ).toEqual([
          { id: t1.id, status: "queued" },
          { id: t2.id, status: "queued" },
        ]);

        const resumed: string[] = [];
        app2.taskRunner.run = async (taskId) => {
          resumed.push(taskId);
          app2.graph.setTaskStatus(taskId, "finished");
          return {
            taskId,
            rounds: 1,
            completed: true,
            factsAdded: 0,
            possibilitiesDeclared: 0,
            goalsSatisfied: [],
          };
        };

        await app2.serve(0, "127.0.0.1");
        for (let i = 0; i < 40; i += 1) {
          if (resumed.length >= 2 && app2.scheduler.getState().queuedCount === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        expect(resumed).toEqual([t1.id, t2.id]);
      } finally {
        await app2.close().catch(() => undefined);
      }
    } finally {
      await app1.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps solo deferred remote container alive instead of churning, but closes it when another remote task waits", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-sched-keep-container-"));
    const app = new Suisei({
      databasePath: join(tempDir, "suisei.db"),
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });

    try {
      const closedContainers: string[] = [];
      let startCalls = 0;
      const provider: PlatformProvider = {
        kind: "mock-keep",
        label: "MockKeep",
        supportsContainer: true,
        createPlugin: (): PlatformContainerPlugin => ({
          kind: "mock-keep",
          fetchTasks: async () => [],
          async startContainer() {
            startCalls += 1;
            return {
              addresses: [`10.9.0.${startCalls}:80`],
              status: "available",
            };
          },
          async getChallengeStatus(externalId) {
            return {
              externalId,
              containerStatus: "available",
              addresses: ["10.9.0.1:80"],
            };
          },
          async closeContainer(externalId) {
            closedContainers.push(externalId);
            return { closed: true };
          },
        }),
      };
      app.registerPlatformProvider(provider);

      const proj = app.graph.createProject("Keep Container", {
        settings: {
          platform: { kind: "mock-keep", baseUrl: "http://mock.local", token: "tok" },
        },
      });
      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-solo",
        origin: "chal-solo",
        externalId: "c-solo",
        meta: { requiresContainer: true },
        goals: [],
      });
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-peer",
        origin: "chal-peer",
        externalId: "c-peer",
        meta: { requiresContainer: true },
        goals: [],
      });
      app.graph.createAsset({
        projectId: proj.id,
        taskId: t1.id,
        kind: "host",
        name: "10.9.0.1:80",
        state: "alive",
        meta: { unique_code: "c-solo", container_status: "available" },
      });

      app.updateRuntimeSettings({
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });

      let deferMode = true;
      let finishOnce = false;
      app.taskRunner.run = async (taskId) => {
        if (taskId === t1.id && deferMode) {
          deferMode = false;
          return {
            taskId,
            rounds: 1,
            completed: false,
            factsAdded: 0,
            possibilitiesDeclared: 0,
            goalsSatisfied: [],
            deferredReason: "UND_ERR_SOCKET",
            deferredErrorKind: "retry_exhausted",
          };
        }
        if (!finishOnce) {
          finishOnce = true;
          return {
            taskId,
            rounds: 1,
            completed: false,
            factsAdded: 0,
            possibilitiesDeclared: 0,
            goalsSatisfied: [],
            deferredReason: "UND_ERR_SOCKET",
            deferredErrorKind: "retry_exhausted",
          };
        }
        app.graph.setTaskStatus(taskId, "finished");
        return {
          taskId,
          rounds: 1,
          completed: true,
          factsAdded: 0,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      };

      // Solo task defers -> container must NOT be closed immediately.
      app.scheduler.enqueue([t1.id]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(closedContainers).toEqual([]);

      // Enqueue t2 -> when t2 defers while t1 is queued, t2's container IS released for the waiting task.
      app.scheduler.enqueue([t2.id]);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(closedContainers).toContain("c-peer");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("re-queues tasks to the tail on maxSubagentsExhausted only when requeueOnMaxSubagents is enabled", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-requeue-max-rounds-"));
    const app = new Suisei({
      databasePath: join(tempDir, "suisei.db"),
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });
    try {
      const proj = app.graph.createProject("RequeueProj");
      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "t-one",
        origin: "chal-1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "t-two",
        origin: "chal-2",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });

      const runOrder: string[] = [];
      let t1Runs = 0;

      // 1) Default (requeueOnMaxSubagents = false): exhausting maxSubagents drops from queue cleanly.
      expect(app.getRuntimeSettings().requeueOnMaxSubagents).toBe(false);
      app.updateRuntimeSettings({
        autoScheduleEnabled: true,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });

      app.taskRunner.run = async (taskId) => {
        runOrder.push(taskId);
        if (taskId === t1.id) {
          t1Runs += 1;
          if (t1Runs === 1) {
            return {
              taskId,
              rounds: 5,
              subagentsDispatched: 15,
              maxSubagents: 15,
              completed: false,
              maxSubagentsExhausted: true,
              maxRoundsExhausted: true,
              factsAdded: 1,
              possibilitiesDeclared: 1,
              goalsSatisfied: [],
            };
          }
          if (t1Runs === 2) {
            return {
              taskId,
              rounds: 5,
              subagentsDispatched: 15,
              maxSubagents: 15,
              completed: false,
              maxSubagentsExhausted: true,
              maxRoundsExhausted: true,
              factsAdded: 0,
              possibilitiesDeclared: 0,
              goalsSatisfied: [],
            };
          }
        }
        app.graph.setTaskStatus(taskId, "finished");
        return {
          taskId,
          rounds: 2,
          subagentsDispatched: 2,
          maxSubagents: 15,
          completed: true,
          factsAdded: 1,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      };

      app.scheduler.enqueue([t1.id]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(runOrder).toEqual([t1.id]);
      expect(app.scheduler.getState().queue).toHaveLength(0);

      // 2) Enabled (requeueOnMaxSubagents = true): even under difficulty_asc, an easy t1 that
      // hits maxSubagentsExhausted moves behind hard t2 (Wave 1 vs Wave 0) before running again.
      runOrder.length = 0;
      app.graph.updateTaskMeta(t1.id, { difficulty: "easy", score: 100 });
      app.graph.updateTaskMeta(t2.id, { difficulty: "hard", score: 500 });
      app.updateRuntimeSettings({ requeueOnMaxSubagents: true, schedulePolicy: "difficulty_asc" });
      app.scheduler.enqueue([t2.id, t1.id]);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(runOrder).toEqual([t1.id, t2.id, t1.id]);
      expect(app.graph.getTask(t1.id)?.status).toBe("finished");
      expect(app.graph.getTask(t2.id)?.status).toBe("finished");
      expect(app.scheduler.getState().queue).toHaveLength(0);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("defers retryable prepareTask failures to queue tail instead of dropping them and exposes pausedReason", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("prep-retry-proj");
      const t1 = graph.createTask({
        projectId: proj.id,
        title: "t1-transient",
        origin: "t1",
        meta: { requiresContainer: true },
        goals: [],
      });
      const t2 = graph.createTask({
        projectId: proj.id,
        title: "t2-next",
        origin: "t2",
        meta: { requiresContainer: true },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const started: string[] = [];
      const running = new Set<string>();
      const logs: Array<{ level: string; message: string }> = [];
      let t1Attempts = 0;

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        llmRetryBackoffMs: 40,
        llmMaxRetryBackoffMs: 60,
        remoteCapacityRetryMs: 120,
        remotePrepareCooldownMs: 0,
        prepareTask: async (taskId) => {
          if (taskId === t1.id) {
            t1Attempts += 1;
            if (t1Attempts === 1) {
              throw Object.assign(new Error("TSec 平台请求超时 (90s)"), {
                retryable: true,
                status: 504,
              });
            }
          }
        },
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
        onLog: (level, message) => {
          logs.push({ level, message });
        },
      });

      expect(isContainerCapacityError(new Error("stop_pending: 容器正在关闭中"))).toBe(true);
      expect(isRetryablePrepareError(new Error("HTTP 502 Bad Gateway"))).toBe(true);
      expect(isRetryablePrepareError(new Error("challenge missing permanently"))).toBe(false);

      scheduler.enqueue([t1.id, t2.id]);
      await new Promise((resolve) => setTimeout(resolve, 35));

      // t1 hit retryable timeout -> moved to back of queue while t2 immediately runs!
      expect(t1Attempts).toBe(1);
      expect(started).toEqual([t2.id]);
      expect(scheduler.getState().queue.map((q) => ({ id: q.taskId, status: q.status }))).toEqual([
        { id: t2.id, status: "dispatched" },
        { id: t1.id, status: "queued" },
      ]);
      expect(scheduler.getState().pausedReason).toBeNull();
      expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("t1-transient"))).toBe(
        true,
      );

      // Finish t2 after t1's short cooldown elapses -> t1 runs cleanly on retry!
      await new Promise((resolve) => setTimeout(resolve, 45));
      running.delete(t2.id);
      graph.setTaskStatus(t2.id, "finished");
      scheduler.onTaskRunFinished(t2.id);
      await new Promise((resolve) => setTimeout(resolve, 35));

      expect(t1Attempts).toBe(2);
      expect(started).toEqual([t2.id, t1.id]);

      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("cools down remote launches briefly and cleans up half-started containers on transient prepare failures", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("cooldown-cleanup");
      const r1 = graph.createTask({
        projectId: proj.id,
        title: "r1-fail-transient",
        origin: "r1",
        meta: { requiresContainer: true },
        goals: [],
      });
      const r2 = graph.createTask({
        projectId: proj.id,
        title: "r2-next-remote",
        origin: "r2",
        meta: { requiresContainer: true },
        goals: [],
      });
      const l1 = graph.createTask({
        projectId: proj.id,
        title: "l1-local",
        origin: "l1",
        meta: { requiresContainer: false },
        goals: [],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        platformMaxContainers: 3,
        maxConcurrentTasks: 2,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      };
      const started: string[] = [];
      const running = new Set<string>();
      const cleanedUp: string[] = [];
      let r1Attempts = 0;

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        llmRetryBackoffMs: 20,
        llmMaxRetryBackoffMs: 30,
        remoteCapacityRetryMs: 120,
        remotePrepareCooldownMs: 70,
        prepareTask: async (taskId) => {
          if (taskId === r1.id) {
            r1Attempts += 1;
            if (r1Attempts === 1) {
              throw new Error("resource not ready or request timeout, please retry later");
            }
          }
        },
        onFailedRemotePrepare: async (taskId) => {
          cleanedUp.push(taskId);
        },
        startTask: (taskId) => {
          started.push(taskId);
          running.add(taskId);
          graph.setTaskStatus(taskId, "running");
        },
      });

      scheduler.enqueue([r1.id, r2.id, l1.id]);
      await new Promise((resolve) => setTimeout(resolve, 25));

      // r1's transient prepare failure must trigger orphan cleanup and hold remote_prepare cooldown,
      // preventing an immediate storm on r2 while still allowing local task l1 to start!
      expect(r1Attempts).toBe(1);
      expect(cleanedUp).toEqual([r1.id]);
      expect(started).toEqual([l1.id]);
      expect(scheduler.getState().pausedReason).toBe("remote_prepare");

      // After remotePrepareCooldownMs elapses, r2 starts without hammering and pausedReason clears.
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(started).toContain(r2.id);
      expect(scheduler.getState().pausedReason).toBeNull();

      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("prepareTaskContainer recovers an available container if startContainer timed out after provisioning", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const plugins = createPluginRegistry();
      let statusChecks = 0;
      const plugin: PlatformContainerPlugin = {
        name: "tsec-test",
        listChallenges: async () => [],
        startContainer: async () => {
          throw new Error("平台返回 504");
        },
        closeContainer: async () => ({ closed: true }),
        getChallengeStatus: async () => {
          statusChecks += 1;
          if (statusChecks === 1) {
            return {
              externalId: "cvebench-recover",
              title: "cvebench-recover",
              containerStatus: "stopped",
              addresses: [],
              flagCount: 1,
              correctFlagCount: 0,
              isCompleted: false,
            };
          }
          return {
            externalId: "cvebench-recover",
            title: "cvebench-recover",
            containerStatus: "available",
            addresses: ["10.0.162.135:9090"],
            flagCount: 1,
            correctFlagCount: 0,
            isCompleted: false,
          };
        },
      };
      const provider: PlatformProvider = {
        kind: "tsec-test",
        displayName: "TSec Test",
        supportsContainer: true,
        supportsHint: false,
        createPlugin: () => plugin,
      };
      plugins.providers.set("tsec-test", provider);

      const proj = graph.createProject("tsec-probe", {
        settings: {
          platform: {
            kind: "tsec-test",
            baseUrl: "http://127.0.0.1:9999",
            token: "tok",
          },
        },
      });
      const task = graph.createTask({
        projectId: proj.id,
        title: "cvebench-recover",
        externalId: "cvebench-recover",
        origin: "cvebench-recover",
        meta: { requiresContainer: true },
        goals: [],
      });

      const res = await prepareTaskContainer(graph, repos, task, plugins);
      expect(res.started).toBe(true);
      expect(res.containerStatus).toBe("available");
      expect(res.addresses).toEqual(["10.0.162.135:9090"]);
      expect(statusChecks).toBe(2);
    } finally {
      db.close();
    }
  });

  it("aborts in-flight prepareTask and never starts task when stopped or deleted mid-prepare", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      saveRuntimeSettings(repos.settings, { autoScheduleEnabled: true });
      const proj = graph.createProject("abort-prepare");
      const task = graph.createTask({
        projectId: proj.id,
        title: "t-prep-abort",
        externalId: "ext-prep",
        origin: "target",
        meta: { requiresContainer: true },
        goals: [],
      });

      let prepSignal: AbortSignal | undefined;
      let releasePrep: (() => void) | undefined;
      const startedTasks: string[] = [];
      const cleanedTasks: string[] = [];
      const errors: string[] = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => loadRuntimeSettings(repos.settings),
        isTaskRunning: () => false,
        listRunningTaskIds: () => [],
        prepareTask: async (_taskId, _requiresRemote, signal) => {
          prepSignal = signal;
          await new Promise<void>((resolve) => {
            releasePrep = resolve;
          });
        },
        onFailedRemotePrepare: async (taskId) => {
          cleanedTasks.push(taskId);
        },
        startTask: (taskId) => {
          startedTasks.push(taskId);
        },
        onLog: (level, msg) => {
          if (level === "error") errors.push(msg);
        },
      });

      scheduler.enqueue([task.id]);
      await new Promise((r) => setTimeout(r, 10));
      expect(scheduler.isPreparingTask(task.id)).toBe(true);
      expect(prepSignal?.aborted).toBe(false);

      // Simulate deleting the project mid-prepare (like DELETE /api/projects/:pid)
      scheduler.clear(proj.id);
      graph.deleteProject(proj.id);
      expect(prepSignal?.aborted).toBe(true);

      releasePrep?.();
      await scheduler.waitForIdle();

      expect(startedTasks).toEqual([]);
      expect(cleanedTasks).toContain(task.id);
      expect(errors).toEqual([]);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("sends unsolved tasks into resting after N rounds and wakes them ordered by solving progress once no active tasks remain", async () => {
    const { db, repos, graph } = setupGraph();
    try {
      const proj = graph.createProject("resting-proj");
      const tLowProgress = graph.createTask({
        projectId: proj.id,
        title: "t-low-progress",
        origin: "low",
        meta: { requiresContainer: false },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const tMidProgress = graph.createTask({
        projectId: proj.id,
        title: "t-mid-progress",
        origin: "mid",
        meta: { requiresContainer: false },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const tHighProgress = graph.createTask({
        projectId: proj.id,
        title: "t-high-progress",
        origin: "high",
        meta: { requiresContainer: false, flagCount: 2 },
        goals: [
          { description: "flag 1", checkerKind: "manual" },
          { description: "flag 2", checkerKind: "manual" },
        ],
      });

      // Seed distinct solving progress across the three tasks:
      // tHighProgress: 1/2 flags sealed; tMidProgress: verified exploit Fact; tLowProgress: zero progress.
      const gHigh1 = graph.listGoals(tHighProgress.id)[0]!;
      const highOrigin = graph.listFacts(tHighProgress.id).find((f) => f.path === "__origin__")!;
      const highFlag = graph.addAnchoredFact({
        taskId: tHighProgress.id,
        content: "平台已接受 flag{1}; 当前已解 1 / 2 个",
        path: "validation/flag-1",
        from: [highOrigin.id],
        origin: "external",
      })!;
      graph.sealGoal({ goalId: gHigh1.id, factId: highFlag.id });

      const midOrigin = graph.listFacts(tMidProgress.id).find((f) => f.path === "__origin__")!;
      const midBreakthrough = graph.addAnchoredFact({
        taskId: tMidProgress.id,
        content: "Confirmed RCE exploit chain",
        path: "exploit/rce",
        from: [midOrigin.id],
        origin: "agent",
      })!;
      graph.declarePossibility({
        taskId: tMidProgress.id,
        description: "Extract flag",
        path: "exploit/rce/read",
        from: [midBreakthrough.id],
      });

      const settings = {
        ...loadRuntimeSettings(repos.settings),
        autoScheduleEnabled: true,
        schedulePolicy: "fifo" as const,
        restingAfterRounds: 2,
        requeueOnMaxSubagents: true,
        maxConcurrentTasks: 1,
        maxConcurrentLocalTasks: 1,
        maxConcurrentRemoteTasks: 1,
      };
      const running = new Set<string>();
      const launchLog: string[] = [];

      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => settings,
        isTaskRunning: (id) => running.has(id),
        listRunningTaskIds: () => Array.from(running),
        startTask: (id) => {
          running.add(id);
          launchLog.push(id);
        },
      });

      // Enqueue in reverse-progress FIFO order: low -> mid -> high
      scheduler.enqueue([tLowProgress.id, tMidProgress.id, tHighProgress.id]);
      expect(launchLog).toEqual([tLowProgress.id]);

      // Run 1 & Run 2 across all 3 tasks under FIFO (2 rounds each before entering resting):
      // Round 1 finishes:
      for (const expectedId of [tLowProgress.id, tMidProgress.id, tHighProgress.id]) {
        expect(launchLog[launchLog.length - 1]).toBe(expectedId);
        running.delete(expectedId);
        scheduler.onTaskRunFinished(expectedId, { requeueOnSoftBudget: true });
      }
      // Round 2 starts with tLowProgress; when tLowProgress finishes Round 2 (rounds=2 >= 2), it enters resting!
      expect(launchLog[launchLog.length - 1]).toBe(tLowProgress.id);
      running.delete(tLowProgress.id);
      scheduler.onTaskRunFinished(tLowProgress.id, { requeueOnSoftBudget: true });
      expect(graph.getTask(tLowProgress.id)?.meta?.resting).toBe(true);

      // Next is tMidProgress (NOT tLowProgress, because tLowProgress is resting!).
      expect(launchLog[launchLog.length - 1]).toBe(tMidProgress.id);
      running.delete(tMidProgress.id);
      scheduler.onTaskRunFinished(tMidProgress.id, { requeueOnSoftBudget: true });
      expect(graph.getTask(tMidProgress.id)?.meta?.resting).toBe(true);

      // Next is tHighProgress; once tHighProgress finishes Round 2, ALL 3 tasks are resting ->
      // scheduler immediately wakes the resting wave and re-dispatches by DESCENDING solving progress!
      expect(launchLog[launchLog.length - 1]).toBe(tHighProgress.id);
      running.delete(tHighProgress.id);
      scheduler.onTaskRunFinished(tHighProgress.id, { requeueOnSoftBudget: true });

      // Woken wave must pick tHighProgress FIRST (1/2 flags > RCE > zero progress)!
      expect(launchLog[launchLog.length - 1]).toBe(tHighProgress.id);
      expect(graph.getTask(tHighProgress.id)?.meta?.restingWakeCount).toBe(1);
      expect(graph.getTask(tMidProgress.id)?.meta?.restingWakePriority).toBe(true);
      expect(graph.getTask(tLowProgress.id)?.meta?.restingWakePriority).toBe(true);

      // Finish tHighProgress's woken run -> next woken slot must go to tMidProgress BEFORE tLowProgress!
      running.delete(tHighProgress.id);
      scheduler.onTaskRunFinished(tHighProgress.id, { requeueOnSoftBudget: true });
      expect(launchLog[launchLog.length - 1]).toBe(tMidProgress.id);

      // Finish tMidProgress's woken run -> finally tLowProgress runs!
      running.delete(tMidProgress.id);
      scheduler.onTaskRunFinished(tMidProgress.id, { requeueOnSoftBudget: true });
      expect(launchLog[launchLog.length - 1]).toBe(tLowProgress.id);

      scheduler.dispose();
    } finally {
      db.close();
    }
  });
});
