import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Suisei,
  closeTaskContainerIfActive,
  prepareTaskContainer,
  shouldRetainRemoteContainer,
  type PlatformProvider,
} from "../index.ts";

/**
 * Regression coverage for the remote-container deadlock observed in production:
 * a platform 504 during close left the challenge instance running while the
 * Task was already terminal locally, permanently burning one of the 3 active
 * container slots and stalling every queued remote Task.
 */
describe("remote container release: close retry & orphan reconciliation", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeApp(): { app: Suisei; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "suisei-reclaim-"));
    tempDirs.push(dir);
    const app = new Suisei({
      databasePath: join(dir, "test.db"),
      dataRoot: dir,
      log: () => undefined,
    });
    return { app, dir };
  }

  function makeProvider(handlers: {
    closeContainer: (externalId: string) => Promise<{ closed: boolean }>;
    listChallengeStatuses?: (() => Promise<
      Array<{ externalId: string; containerStatus?: string; addresses?: string[] }>
    >) | undefined;
    getChallengeStatus?: (externalId: string) => Promise<{
      externalId: string;
      containerStatus?: string;
      addresses?: string[];
    }>;
    startContainer?: (
      externalId: string,
    ) => Promise<{ addresses: string[]; status?: string }>;
  }): PlatformProvider {
    return {
      kind: "reclaim-mock",
      label: "Reclaim Mock",
      supportsContainer: true,
      checkerName: "reclaim-mock-checker",
      createPlugin: () =>
        ({
          name: "reclaim-mock",
          fetchTasks: async () => [],
          discoverAssets: async () => ({ assets: [], facts: [] }),
          createPlugin: undefined,
          closeContainer: handlers.closeContainer,
          ...(handlers.listChallengeStatuses
            ? { listChallengeStatuses: handlers.listChallengeStatuses }
            : {}),
          ...(handlers.getChallengeStatus
            ? { getChallengeStatus: handlers.getChallengeStatus }
            : {}),
          ...(handlers.startContainer ? { startContainer: handlers.startContainer } : {}),
          asChecker: () => ({
            name: "reclaim-mock-checker",
            verify: async () => ({ passed: false, reason: "n/a" }),
          }),
        }) as never,
    } as unknown as PlatformProvider;
  }

  it("retries the platform close on transient 504 instead of silently leaking the slot", async () => {
    const { app } = makeApp();
    let attempts = 0;
    app.registerPlatformProvider(
      makeProvider({
        closeContainer: async () => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("平台返回 504"), { status: 504 });
          }
          return { closed: true };
        },
      }),
    );

    const project = app.graph.createProject("Retry", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const task = app.graph.createTask({
      projectId: project.id,
      title: "cvebench-x",
      origin: "cvebench-x",
      externalId: "cvebench-x",
      meta: { requiresContainer: true },
      goals: [],
    });
    app.graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.0.1:9090",
      meta: { container_status: "available", unique_code: "cvebench-x" },
    });

    const closed = await closeTaskContainerIfActive(
      app.graph,
      app.graph.getTask(task.id)!,
      (app as unknown as { plugins: never }).plugins,
      { force: true },
    );

    expect(attempts).toBe(3);
    expect(closed).toBe(true);
    const asset = app.graph.listTaskAssets(task.id)[0]!;
    expect(asset.meta["container_status"]).toBe("stopped");
    expect(asset.meta["container_close_pending"]).toBeUndefined();
  });

  it("flags the asset for later reclamation when every close attempt fails", async () => {
    const { app } = makeApp();
    app.registerPlatformProvider(
      makeProvider({
        closeContainer: async () => {
          throw Object.assign(new Error("平台返回 504"), { status: 504 });
        },
      }),
    );

    const project = app.graph.createProject("GiveUp", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const task = app.graph.createTask({
      projectId: project.id,
      title: "cvebench-y",
      origin: "cvebench-y",
      externalId: "cvebench-y",
      meta: { requiresContainer: true },
      goals: [],
    });
    app.graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.0.2:9090",
      meta: { container_status: "available", unique_code: "cvebench-y" },
    });

    const closed = await closeTaskContainerIfActive(
      app.graph,
      app.graph.getTask(task.id)!,
      (app as unknown as { plugins: never }).plugins,
      { force: true },
    );

    expect(closed).toBe(false);
    const asset = app.graph.listTaskAssets(task.id)[0]!;
    // Not falsely marked stopped — the platform still holds the instance.
    expect(asset.meta["container_status"]).toBe("available");
    expect(asset.meta["container_close_pending"]).toBe(true);
  }, 30_000);

  it("retains the container for every resumable path but never after terminal states", () => {
    const base = {
      shuttingDown: false,
      manualControl: false,
      deferred: false,
      timeBudgetExhausted: false,
      maxRoundsExhausted: false,
      finalStatus: "active" as const,
      hasWaitingRemoteTask: false,
    };

    // Resume paths keep the instance so the planner does not restart at round 1.
    expect(shouldRetainRemoteContainer({ ...base, shuttingDown: true })).toBe(true);
    expect(shouldRetainRemoteContainer({ ...base, timeBudgetExhausted: true })).toBe(true);
    expect(shouldRetainRemoteContainer({ ...base, maxRoundsExhausted: true })).toBe(true);
    expect(shouldRetainRemoteContainer({ ...base, deferred: true })).toBe(true);

    // Never hog the scarce remote slot a queued remote Task is waiting for.
    expect(
      shouldRetainRemoteContainer({ ...base, timeBudgetExhausted: true, hasWaitingRemoteTask: true }),
    ).toBe(false);

    // Nothing to resume, so release.
    expect(shouldRetainRemoteContainer(base)).toBe(false);
    expect(shouldRetainRemoteContainer({ ...base, manualControl: true, deferred: true })).toBe(false);

    // Terminal tasks always release, even mid-shutdown.
    for (const finalStatus of ["completed", "finished", "stopped"] as const) {
      expect(
        shouldRetainRemoteContainer({
          ...base,
          finalStatus,
          shuttingDown: true,
          timeBudgetExhausted: true,
        }),
      ).toBe(false);
    }
  });

  it("reuses the same instance on resume instead of bumping the epoch and re-exploring", async () => {
    const { app } = makeApp();
    let started = 0;
    app.registerPlatformProvider(
      makeProvider({
        // The platform kept the instance alive across the graceful pause.
        getChallengeStatus: async (externalId) => ({
          externalId,
          containerStatus: "available",
          addresses: ["10.0.0.9:9090"],
        }),
        startContainer: async () => {
          started += 1;
          return { addresses: ["10.0.0.9:9090"], status: "available" };
        },
        closeContainer: async () => ({ closed: true }),
      } as never),
    );

    const project = app.graph.createProject("Resume", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const task = app.graph.createTask({
      projectId: project.id,
      title: "resume-1",
      origin: "resume-1",
      externalId: "resume-1",
      meta: { requiresContainer: true },
      goals: [],
    });
    app.graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.0.9:9090",
      meta: { container_status: "available", unique_code: "resume-1" },
    });

    const prepared = await prepareTaskContainer(
      app.graph,
      (app as unknown as { repos: never }).repos,
      app.graph.getTask(task.id)!,
      (app as unknown as { plugins: never }).plugins,
    );

    // Same live instance is re-attached: no new container, no epoch bump.
    expect(prepared.started).toBe(false);
    expect(prepared.addresses).toEqual(["10.0.0.9:9090"]);
    expect(started).toBe(0);
    expect(app.graph.getTask(task.id)?.meta?.containerEpoch ?? 1).toBe(1);
  });

  it("reconciles platform instances still open for locally terminal tasks", async () => {
    const { app } = makeApp();
    const closedIds: string[] = [];
    app.registerPlatformProvider(
      makeProvider({
        closeContainer: async (externalId) => {
          closedIds.push(externalId);
          return { closed: true };
        },
        listChallengeStatuses: async () => [
          { externalId: "done-1", containerStatus: "available", addresses: ["10.0.0.3:9090"] },
          { externalId: "running-1", containerStatus: "available", addresses: ["10.0.0.4:9090"] },
          { externalId: "done-2", containerStatus: "stopped", addresses: [] },
        ],
      }),
    );

    const project = app.graph.createProject("Reconcile", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const makeTask = (title: string, status: "finished" | "active") => {
      const task = app.graph.createTask({
        projectId: project.id,
        title,
        origin: title,
        externalId: title,
        meta: { requiresContainer: true },
        goals: [],
      });
      app.graph.setTaskStatus(task.id, status);
      return task;
    };
    makeTask("done-1", "finished");
    makeTask("running-1", "active");

    const released = await app.reconcileRemoteContainers();

    // Only the terminal task's instance is reclaimed; the active one is untouched.
    expect(released).toBe(1);
    expect(closedIds).toEqual(["done-1"]);
  });

  it("releases a queued task's idle platform reservation when the caller nominates it", async () => {
    const { app } = makeApp();
    const closedIds: string[] = [];
    app.registerPlatformProvider(
      makeProvider({
        closeContainer: async (externalId) => {
          closedIds.push(externalId);
          return { closed: true };
        },
        listChallengeStatuses: async () => [
          { externalId: "queued-1", containerStatus: "available", addresses: ["10.0.0.7:9090"] },
          { externalId: "waiting-2", containerStatus: "available", addresses: ["10.0.0.8:9090"] },
        ],
      }),
    );

    const project = app.graph.createProject("QueuedReservation", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const makeTask = (title: string) =>
      app.graph.createTask({
        projectId: project.id,
        title,
        origin: title,
        externalId: title,
        meta: { requiresContainer: true },
        goals: [],
      });
    const queued = makeTask("queued-1");
    const waiting = makeTask("waiting-2");
    app.graph.setTaskStatus(queued.id, "active");
    app.graph.setTaskStatus(waiting.id, "active");

    // Only the nominated task is released; the other queued task keeps its slot.
    const released = await app.reconcileRemoteContainers({
      reclaimQueuedTaskIds: [queued.id],
    });

    expect(released).toBe(1);
    expect(closedIds).toEqual(["queued-1"]);
  });

  it("never releases a nominated task that is running or preparing", async () => {
    const { app } = makeApp();
    const closedIds: string[] = [];
    app.registerPlatformProvider(
      makeProvider({
        closeContainer: async (externalId) => {
          closedIds.push(externalId);
          return { closed: true };
        },
        listChallengeStatuses: async () => [
          { externalId: "busy-1", containerStatus: "available", addresses: ["10.0.0.9:9090"] },
        ],
      }),
    );

    const project = app.graph.createProject("BusyReservation", {
      settings: {
        platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
      },
    });
    const busy = app.graph.createTask({
      projectId: project.id,
      title: "busy-1",
      origin: "busy-1",
      externalId: "busy-1",
      meta: { requiresContainer: true },
      goals: [],
    });
    app.graph.setTaskStatus(busy.id, "running");

    const released = await app.reconcileRemoteContainers({
      reclaimQueuedTaskIds: [busy.id],
    });

    expect(released).toBe(0);
    expect(closedIds).toEqual([]);
  });

  it("issues an unconditional close when upgrading force:false to force:true even after a prior soft close", async () => {
    const { app } = makeApp();
    try {
      let closeCalls = 0;
      let containerAlive = true;
      app.registerPlatformProvider(
        makeProvider({
          closeContainer: async () => {
            closeCalls += 1;
            containerAlive = false;
            return { closed: true };
          },
          getChallengeStatus: async (externalId) => ({
            externalId,
            containerStatus: containerAlive ? "available" : "stopped",
            addresses: containerAlive ? ["10.0.0.5:80"] : [],
          }),
        }),
      );

      const project = app.graph.createProject("ForceUpgrade", {
        settings: {
          platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
        },
      });
      const task = app.graph.createTask({
        projectId: project.id,
        title: "chal-upgrade",
        origin: "chal-upgrade",
        externalId: "chal-upgrade",
        meta: { requiresContainer: true },
        goals: [],
      });

      // Soft close closes the initial container.
      await expect(app.closeTaskContainer(task.id, { force: false })).resolves.toBe(true);
      expect(closeCalls).toBe(1);

      // Suppose something restarted an epoch-2 container before task became finished.
      containerAlive = true;
      app.graph.setTaskStatus(task.id, "finished");

      // An explicit force:true close must NOT short-circuit on the cached soft close.
      await expect(app.closeTaskContainer(task.id, { force: true })).resolves.toBe(true);
      expect(closeCalls).toBe(2);
    } finally {
      await app.close();
    }
  });

  it("wires Suisei's TaskScheduler to reconcileRemoteContainers on capacity pause", async () => {
    const { app } = makeApp();
    try {
      let leakedAlive = true;
      const closedIds: string[] = [];
      const startedIds: string[] = [];
      app.registerPlatformProvider(
        makeProvider({
          closeContainer: async (externalId) => {
            closedIds.push(externalId);
            if (externalId === "leaked-done") {
              leakedAlive = false;
            }
            return { closed: true };
          },
          startContainer: async (externalId) => {
            if (leakedAlive) {
              throw new Error("max active challenge instances reached (3)");
            }
            startedIds.push(externalId);
            return { addresses: ["10.0.0.8:80"], status: "available" };
          },
          listChallengeStatuses: async () => [
            {
              externalId: "leaked-done",
              containerStatus: leakedAlive ? "available" : "stopped",
              addresses: leakedAlive ? ["10.0.0.7:80"] : [],
            },
          ],
          getChallengeStatus: async (externalId) => ({
            externalId,
            containerStatus: externalId === "leaked-done" && leakedAlive ? "available" : "stopped",
            addresses: externalId === "leaked-done" && leakedAlive ? ["10.0.0.7:80"] : [],
          }),
        }),
      );
      app.updateRuntimeSettings({
        autoScheduleEnabled: true,
        platformMaxContainers: 1,
        maxConcurrentTasks: 1,
        maxConcurrentRemoteTasks: 1,
        maxConcurrentLocalTasks: 1,
      });
      // Speed up capacity retry in this integration test.
      (app.scheduler as unknown as { options: { remoteCapacityRetryMs?: number } }).options.remoteCapacityRetryMs =
        15;

      const project = app.graph.createProject("SchedulerReconcile", {
        settings: {
          platform: { kind: "reclaim-mock", baseUrl: "https://bench.example.com", token: "tok" },
        },
      });
      const leaked = app.graph.createTask({
        projectId: project.id,
        title: "leaked-done",
        origin: "leaked-done",
        externalId: "leaked-done",
        meta: { requiresContainer: true },
        goals: [],
      });
      app.graph.setTaskStatus(leaked.id, "finished");

      const queued = app.graph.createTask({
        projectId: project.id,
        title: "next-queued",
        origin: "next-queued",
        externalId: "next-queued",
        meta: { requiresContainer: true },
        goals: [],
      });

      app.taskRunner.run = async (taskId) => ({
        taskId,
        rounds: 1,
        completed: false,
        factsAdded: 0,
        possibilitiesDeclared: 0,
        goalsSatisfied: [],
      });

      app.scheduler.enqueue([queued.id]);
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(closedIds).toContain("leaked-done");
      expect(startedIds).toEqual(["next-queued"]);
    } finally {
      await app.close();
    }
  });
});
