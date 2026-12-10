import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { createContainerTool } from "../plugins/container-tool.ts";
import { createPluginRegistry, type PlatformProvider } from "../plugins/types.ts";
import {
  createTaskTargetHealthChecker,
  extractActiveContainerEndpoints,
  probeTcpEndpoint,
  TARGET_CIRCUIT_BREAKER_FACT_PATH,
} from "../plugins/target-circuit-breaker.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { TaskScheduler } from "../orchestrator/scheduler.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import type { Planner } from "../orchestrator/planner.ts";
import { DEFAULT_RUNTIME_SETTINGS } from "../settings.ts";
import type { Fact } from "../types.ts";

function setupGraph(requiresContainer = true) {
  const db = new Database(":memory:");
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  const project = graph.createProject("cb-proj", {
    settings: {
      platform: { kind: "tsec-benchmark", baseUrl: "https://tsec.test", token: "tok" },
    },
  });
  const task = graph.createTask({
    projectId: project.id,
    title: "bctf2026-08",
    origin: "Test web target",
    externalId: "bctf2026-08",
    meta: { requiresContainer },
    goals: [{ description: "get flag", checkerKind: "manual" }],
  });
  return { db, repos, graph, project, task };
}

describe("target circuit breaker (靶机熔断)", () => {
  it("trips immediately via container tool when startContainer throws PlatformRunFinishedError", async () => {
    const { db, graph, task } = setupGraph(true);
    try {
      const asset = graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "host",
        name: "10.0.177.2:80",
        state: "alive",
        meta: { unique_code: "bctf2026-08", container_status: "available" },
      });
      const providers = new Map<string, PlatformProvider>([
        [
          "tsec-benchmark",
          {
            kind: "tsec-benchmark",
            label: "TSec",
            supportsContainer: true,
            createPlugin: () => ({
              kind: "tsec-benchmark",
              fetchTasks: async () => [],
              startContainer: async () => {
                throw new Error("HTTP 400: task task_202611el4o4ytuie already finished");
              },
              submitFlag: async () => ({ accepted: false, message: "" }),
            }),
          },
        ],
      ]);

      const onPlatformRunFinished = vi.fn();
      const tool = createContainerTool({
        graph,
        providers,
        taskId: task.id,
        resolveConfig: () => ({
          kind: "tsec-benchmark",
          config: { baseUrl: "https://tsec.test", token: "tok" },
        }),
        resolveExternalId: () => task.externalId ?? undefined,
        onPlatformRunFinished,
      });

      const res = await tool.execute("tc_1", { action: "start" }, undefined as never, undefined as never);
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain("熔断");
      expect(graph.getAsset(asset.id)?.meta["container_status"]).toBe("stopped");
      expect(onPlatformRunFinished).toHaveBeenCalledWith(
        task.id,
        expect.stringContaining("already finished"),
      );
    } finally {
      db.close();
    }
  });

  it("recovers a stopped container up to maxAutoRestarts, then trips when exhausted or platform finished", async () => {
    const { db, repos, graph, task } = setupGraph(true);
    try {
      let statusCall = 0;
      let startCall = 0;
      const plugins = createPluginRegistry();
      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        supportsContainer: true,
        createPlugin: () => ({
          kind: "tsec-benchmark",
          fetchTasks: async () => [],
          getChallengeStatus: async () => {
            statusCall += 1;
            if (statusCall >= 3) {
              throw new Error("task run finished remotely");
            }
            return {
              externalId: task.externalId!,
              containerStatus: "stopped",
              addresses: [],
            };
          },
          startContainer: async () => {
            startCall += 1;
            return { externalId: task.externalId!, addresses: [`10.0.177.${startCall}:80`] };
          },
          submitFlag: async () => ({ accepted: false, message: "" }),
        }),
      });

      const check = createTaskTargetHealthChecker({
        graph,
        repos,
        plugins,
        maxAutoRestarts: 2,
      });

      const r1 = await check({
        taskId: task.id,
        round: 2,
        previousRoundFactCount: 0,
        previousRoundEffectiveRuns: 0,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });
      expect(r1).toEqual({ healthy: true, recovered: true });
      expect(startCall).toBe(1);

      const r2 = await check({
        taskId: task.id,
        round: 3,
        previousRoundFactCount: 0,
        previousRoundEffectiveRuns: 0,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });
      expect(r2).toEqual({ healthy: true, recovered: true });
      expect(startCall).toBe(2);

      const r3 = await check({
        taskId: task.id,
        round: 4,
        previousRoundFactCount: 0,
        previousRoundEffectiveRuns: 0,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });
      expect(r3.healthy).toBe(false);
      expect(r3.tripped).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("stopped");
      expect(
        graph.listFacts(task.id).some((f) => f.path === TARGET_CIRCUIT_BREAKER_FACT_PATH),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("trips after consecutive unreachable rounds when outage signals appear and endpoints fail TCP probe", async () => {
    const { db, repos, graph, task } = setupGraph(true);
    try {
      const asset = graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "host",
        name: "10.0.177.2:80",
        state: "alive",
        meta: { unique_code: "bctf2026-08", container_status: "available" },
      });

      const plugins = createPluginRegistry();
      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        supportsContainer: true,
        createPlugin: () => ({
          kind: "tsec-benchmark",
          fetchTasks: async () => [],
          getChallengeStatus: async () => ({
            externalId: task.externalId!,
            containerStatus: "available",
            addresses: ["10.0.177.2:80"],
          }),
          submitFlag: async () => ({ accepted: false, message: "" }),
        }),
      });

      let reachable = false;
      const check = createTaskTargetHealthChecker({
        graph,
        repos,
        plugins,
        maxUnreachableRounds: 2,
        probeEndpoints: async (endpoints) =>
          endpoints.map((endpoint) => ({
            endpoint,
            reachable,
            ...(reachable ? {} : { error: "timeout" }),
          })),
      });

      const outageFact = graph.addFact({
        taskId: task.id,
        content: "10.0.177.2:80 ping 100% 丢包，connection timed out 完全失联",
        path: "recon/network-outage",
        origin: "subagent",
      });

      // Round 2: first unreachable check warns but allows 1 retry round.
      const res2 = await check({
        taskId: task.id,
        round: 2,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 1,
        recentFacts: [outageFact],
        recentRuns: [],
      });
      expect(res2.healthy).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("active");

      // Round 3: still unreachable -> trips circuit breaker and stops task.
      const res3 = await check({
        taskId: task.id,
        round: 3,
        previousRoundFactCount: 0,
        previousRoundEffectiveRuns: 0,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });
      expect(res3.healthy).toBe(false);
      expect(res3.tripped).toBe(true);
      expect(graph.getTask(task.id)?.status).toBe("stopped");
      expect(graph.getAsset(asset.id)?.meta["container_status"]).toBe("stopped");
    } finally {
      db.close();
    }
  });

  it("does not trigger TCP probing or trip when rounds show normal progress without outage signals", async () => {
    const { db, repos, graph, task } = setupGraph(true);
    try {
      graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "host",
        name: "10.0.177.2:80",
        state: "alive",
        meta: { unique_code: "bctf2026-08", container_status: "available" },
      });

      const probeSpy = vi.fn(async () => []);
      const check = createTaskTargetHealthChecker({
        graph,
        repos,
        probeEndpoints: probeSpy,
      });

      const normalFact = graph.addFact({
        taskId: task.id,
        content: "429 rate-limit encountered during /admin enum; backing off",
        path: "recon/waf",
        origin: "subagent",
      });

      const res = await check({
        taskId: task.id,
        round: 2,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [normalFact],
        recentRuns: [],
      });
      expect(res).toEqual({ healthy: true });
      expect(probeSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("probes real local TCP server cleanly and parses container endpoints", async () => {
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    try {
      const addr = srv.address() as { port: number };
      const { db, graph, task } = setupGraph(true);
      try {
        graph.createAsset({
          projectId: task.projectId,
          taskId: task.id,
          kind: "host",
          name: `127.0.0.1:${addr.port}`,
          state: "alive",
          meta: { container_status: "available" },
        });
        const endpoints = extractActiveContainerEndpoints(task, graph.listTaskAssets(task.id));
        expect(endpoints).toHaveLength(1);
        const okProbe = await probeTcpEndpoint(endpoints[0]!, 1000);
        expect(okProbe.reachable).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("stops TaskRunner before planning Round 2 when checkTargetHealth trips", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "suisei-cb-runner-"));
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(new CheckerRegistry());
      const workspaces = new WorkspaceManager(tmp);
      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
      });

      const project = graph.createProject("p");
      const task = graph.createTask({
        projectId: project.id,
        title: "t-cb",
        origin: "origin",
        meta: { requiresContainer: true },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id)[0]!;
      let planCalls = 0;
      const planner: Planner = {
        plan: async () => {
          planCalls += 1;
          return {
            declare: [{ from: [origin.id], description: "try probe", path: "recon/probe" }],
            dispatch: ["new:0"],
            reasoning: "round",
          };
        },
      };

      // Dispatch will short-circuit when no model exists or we stub dispatch cleanly:
      vi.spyOn(orchestrator, "dispatch").mockImplementation(async ({ possibility }) => ({
        agentKey: "a1",
        possibilityId: possibility.id,
        committed: [],
        rejected: [],
        newPossibilities: [],
        claimedGoalIds: [],
        timedOut: false,
        hadNetworkOutage: true,
      }));

      const checkTargetHealth = vi.fn(async () => {
        graph.setTaskStatus(task.id, "stopped");
        return { healthy: false, tripped: true, reason: "platform finished" };
      });

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner,
        workspaces,
        maxRounds: 5,
        watchdogIntervalMs: 0,
        checkTargetHealth,
      });

      const summary = await runner.run(task.id);
      expect(planCalls).toBe(1);
      expect(checkTargetHealth).toHaveBeenCalledTimes(1);
      expect(summary.rounds).toBe(2);
      expect(graph.getTask(task.id)?.status).toBe("stopped");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("marks task stopped and removes from queue when scheduler prepareTask fails with PlatformRunFinishedError", async () => {
    const { db, repos, graph, task } = setupGraph(true);
    try {
      const scheduler = new TaskScheduler({
        graph,
        repos,
        getSettings: () => ({ ...DEFAULT_RUNTIME_SETTINGS, autoScheduleEnabled: true }),
        isTaskRunning: () => false,
        listRunningTaskIds: () => [],
        prepareTask: async () => {
          throw new Error("task task_xxx already finished");
        },
        startTask: () => undefined,
      });
      scheduler.enqueue([task.id]);

      scheduler.pump();
      await new Promise((r) => setTimeout(r, 30));

      expect(graph.getTask(task.id)?.status).toBe("stopped");
      expect(repos.schedulerQueue.get(task.id)).toBeUndefined();
      expect(
        graph.listFacts(task.id).some((f) => f.path === TARGET_CIRCUIT_BREAKER_FACT_PATH),
      ).toBe(true);
      scheduler.dispose();
    } finally {
      db.close();
    }
  });

  it("skips auto-recovery when shouldSkipHealthCheck reports goals already satisfied during status check", async () => {
    const { db, repos, graph, task } = setupGraph(true);
    try {
      graph.createAsset({
        projectId: task.projectId,
        taskId: task.id,
        kind: "host",
        name: "10.0.177.2:80",
        state: "alive",
        meta: { unique_code: "bctf2026-08", container_status: "available" },
      });

      const startContainer = vi.fn(async () => ({
        addresses: ["10.0.177.9:80"],
        status: "available",
      }));
      let skip = false;
      const plugins = createPluginRegistry();
      plugins.providers.set("tsec-benchmark", {
        kind: "tsec-benchmark",
        label: "TSec",
        supportsContainer: true,
        createPlugin: () => ({
          kind: "tsec-benchmark",
          fetchTasks: async () => [],
          getChallengeStatus: async () => {
            // Simulate onAllGoalsPassed closing the container mid-check.
            skip = true;
            return {
              externalId: task.externalId!,
              containerStatus: "stopped",
              addresses: [],
            };
          },
          startContainer,
          closeContainer: async () => ({ closed: true }),
          submitFlag: async () => ({ accepted: false, message: "" }),
        }),
      });

      const check = createTaskTargetHealthChecker({
        graph,
        repos,
        plugins,
        shouldSkipHealthCheck: () => skip,
      });

      const result = await check({
        taskId: task.id,
        round: 2,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });

      expect(result).toEqual({ healthy: true });
      expect(startContainer).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("trips target_unreachable when HTTP GET / persists in 502/503 bad-gateway despite open TCP port", async () => {
    const { db, repos, graph } = setupGraph(true);
    try {
      const project = graph.createProject("HTTP 502 Breaker");
      const task = graph.createTask({
        projectId: project.id,
        title: "bctf-502",
        origin: "http://10.0.175.122:80",
        externalId: "bctf-502",
        meta: {
          requiresContainer: true,
          containerRecreateCount: 2,
        },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      graph.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.175.122:80",
        state: "alive",
        meta: { unique_code: "bctf-502", container_status: "available" },
      });

      const plugins = createPluginRegistry();
      let httpStatus = 502;
      const check = createTaskTargetHealthChecker({
        graph,
        repos,
        plugins,
        maxBadGatewayRounds: 2,
        probeEndpoints: async (endpoints) => endpoints.map((endpoint) => ({ endpoint, reachable: true })),
        probeHttpEndpoints: async (endpoints) =>
          endpoints.map((endpoint) => ({
            endpoint,
            badGateway: httpStatus === 502 || httpStatus === 503,
            status: httpStatus,
          })),
        log: () => undefined,
      });

      const outageFact: Fact = {
        id: "f_502",
        taskId: task.id,
        path: "infra/atlas/backend-dead",
        content: "GET / 与 /health 均持续返回 nginx 502（upstream connect refused）",
        assetId: null,
        origin: "agent",
        discoveredBy: "a1",
        createdAt: new Date().toISOString(),
        seq: 1,
      };

      // Round 1: first confirmed 502 keeps running (streak 1/2)
      const first = await check({
        taskId: task.id,
        round: 1,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [outageFact],
        recentRuns: [],
      });
      expect(first).toEqual({ healthy: true });

      // Transient recovery clears bad-gateway streak
      httpStatus = 200;
      const recovered = await check({
        taskId: task.id,
        round: 2,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [],
        recentRuns: [],
      });
      expect(recovered).toEqual({ healthy: true });

      // Persistent 502 across 2 rounds after recreate >= 2 trips breaker cleanly
      httpStatus = 502;
      const s1 = await check({
        taskId: task.id,
        round: 3,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [outageFact],
        recentRuns: [],
      });
      expect(s1).toEqual({ healthy: true });

      const s2 = await check({
        taskId: task.id,
        round: 4,
        previousRoundFactCount: 1,
        previousRoundEffectiveRuns: 1,
        previousRoundTimeoutRuns: 0,
        previousRoundNetworkOutages: 0,
        recentFacts: [outageFact],
        recentRuns: [],
      });
      expect(s2.tripped).toBe(true);
      expect(s2.reason).toContain("HTTP 502");
      expect(graph.getTask(task.id)?.status).toBe("stopped");
    } finally {
      db.close();
    }
  });
});
