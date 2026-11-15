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
  createSqliteRepositories,
  loadRuntimeSettings,
  saveRuntimeSettings,
  sortQueuedEntries,
  type PlatformContainerPlugin,
  type PlatformProvider,
  type Task,
} from "../index.ts";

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
        { id: t4.id, status: "queued" },
      ]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
