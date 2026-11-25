import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RUNTIME_SETTINGS,
  Database,
  GraphService,
  Suisei,
  TaskRunner,
  createSqliteRepositories,
  evaluateAutoHintTrigger,
  loadRuntimeSettings,
  maybeAutoFetchTaskHint,
  measureTaskAutoHintUsage,
  resolveAutoHintThresholds,
  saveRuntimeSettings,
  type AgentRunRecord,
  type PlatformProvider,
} from "../index.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createPluginRegistry } from "../plugins/types.ts";

function makeRun(
  overrides: Partial<AgentRunRecord> & Pick<AgentRunRecord, "id" | "taskId" | "kind" | "startedAt">,
): AgentRunRecord {
  return {
    parentAgentId: null,
    possibilityId: null,
    round: 1,
    model: "test/model",
    status: "completed",
    finishedAt: overrides.startedAt,
    error: null,
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messages: [],
    ...overrides,
  };
}

function makeTokens(totalTokens: number) {
  return {
    total: {
      input: totalTokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cached: 0,
      reasoning: 0,
      totalTokens,
      cost: 0,
      calls: 1,
    },
    byModel: [],
  };
}

describe("auto-hint thresholds and triggers", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("persists global auto-hint settings and merges project overrides cleanly", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    cleanups.push(() => db.close());

    expect(DEFAULT_RUNTIME_SETTINGS.autoHintAfterMinutes).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.autoHintAfterRounds).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.autoHintAfterTokensM).toBe(0);

    const saved = saveRuntimeSettings(repos.settings, {
      autoHintAfterMinutes: 12.5,
      autoHintAfterRounds: 3,
      autoHintAfterTokensM: 1.5,
    });
    expect(saved.autoHintAfterMinutes).toBe(12.5);
    expect(saved.autoHintAfterRounds).toBe(3);
    expect(saved.autoHintAfterTokensM).toBe(1.5);
    expect(loadRuntimeSettings(repos.settings)).toMatchObject({
      autoHintAfterMinutes: 12.5,
      autoHintAfterRounds: 3,
      autoHintAfterTokensM: 1.5,
    });

    expect(() => saveRuntimeSettings(repos.settings, { autoHintAfterMinutes: -1 })).toThrow();
    expect(() => saveRuntimeSettings(repos.settings, { autoHintAfterTokensM: -0.1 })).toThrow();

    // Project inherits global when null/undefined, disables on 0, and overrides on > 0
    expect(resolveAutoHintThresholds(saved, undefined)).toEqual({
      afterMinutes: 12.5,
      afterRounds: 3,
      afterTokensM: 1.5,
    });
    expect(
      resolveAutoHintThresholds(saved, {
        autoHintAfterMinutes: 0,
        autoHintAfterRounds: null,
        autoHintAfterTokensM: 2.25,
      }),
    ).toEqual({
      afterMinutes: 0,
      afterRounds: 3,
      afterTokensM: 2.25,
    });
  });

  it("merges overlapping concurrent runs for elapsed minutes, sums tokens in M, and tracks rounds", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    cleanups.push(() => db.close());

    const project = graph.createProject("AutoHint Metrics");
    const task = graph.createTask({
      projectId: project.id,
      title: "challenge-01",
      origin: "solve",
      externalId: "chal_01",
      goals: [],
    });

    // Two concurrent subagents from 00:00 to 00:10 -> merged elapsed = 10 minutes (not 20)
    // Plus a paused gap, then round 2 planner+subagent from 01:00 to 01:05 -> +5 minutes = 15 minutes total.
    repos.agentRuns.create(
      makeRun({
        id: "planner_1",
        taskId: task.id,
        kind: "planner",
        round: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:30.000Z",
        tokenUsage: makeTokens(250_000),
      }),
    );
    repos.agentRuns.create(
      makeRun({
        id: "sub_1",
        taskId: task.id,
        kind: "subagent",
        round: 1,
        startedAt: "2026-01-01T00:00:30.000Z",
        finishedAt: "2026-01-01T00:10:00.000Z",
        tokenUsage: makeTokens(900_000),
      }),
    );
    repos.agentRuns.create(
      makeRun({
        id: "sub_2",
        taskId: task.id,
        kind: "subagent",
        round: 1,
        startedAt: "2026-01-01T00:00:30.000Z",
        finishedAt: "2026-01-01T00:10:00.000Z",
        tokenUsage: makeTokens(850_000),
      }),
    );
    repos.agentRuns.create(
      makeRun({
        id: "planner_2",
        taskId: task.id,
        kind: "planner",
        round: 2,
        startedAt: "2026-01-01T01:00:00.000Z",
        finishedAt: "2026-01-01T01:05:00.000Z",
        tokenUsage: makeTokens(500_000),
      }),
    );
    // Reporter time must not inflate active solving minutes
    repos.agentRuns.create(
      makeRun({
        id: "rep_1",
        taskId: task.id,
        kind: "reporter",
        round: null,
        startedAt: "2026-01-01T02:00:00.000Z",
        finishedAt: "2026-01-01T02:30:00.000Z",
        tokenUsage: makeTokens(0),
      }),
    );

    const metrics = measureTaskAutoHintUsage(repos, task.id, {
      nowMs: Date.parse("2026-01-01T02:30:00.000Z"),
    });
    expect(metrics.elapsedMinutes).toBeCloseTo(15, 5);
    expect(metrics.rounds).toBe(2);
    expect(metrics.totalTokens).toBe(2_500_000);
    expect(metrics.totalTokensM).toBeCloseTo(2.5, 5);

    expect(
      evaluateAutoHintTrigger(metrics, { afterMinutes: 15, afterRounds: 0, afterTokensM: 0 }),
    ).toMatchObject({ shouldFetch: true, reason: "minutes" });

    expect(
      evaluateAutoHintTrigger(metrics, { afterMinutes: 20, afterRounds: 2, afterTokensM: 0 }),
    ).toMatchObject({ shouldFetch: false });

    expect(
      evaluateAutoHintTrigger(
        { ...metrics, rounds: 3 },
        { afterMinutes: 20, afterRounds: 2, afterTokensM: 0 },
      ),
    ).toMatchObject({ shouldFetch: true, reason: "rounds" });

    expect(
      evaluateAutoHintTrigger(metrics, { afterMinutes: 20, afterRounds: 5, afterTokensM: 2.5 }),
    ).toMatchObject({ shouldFetch: true, reason: "tokens" });
  });

  it("auto-fetches hint in TaskRunner when exceeding configured rounds before Planner runs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-autohint-rounds-"));
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const plugins = createPluginRegistry();
    cleanups.push(async () => {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    });

    let hintCalls = 0;
    const provider: PlatformProvider = {
      kind: "tsec-benchmark",
      label: "TSec Benchmark",
      supportsHint: true,
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit() {
          return { submitted: false };
        },
        async getHint() {
          hintCalls += 1;
          return "Try checking /admin/debug";
        },
      }),
    };
    plugins.providers.set(provider.kind, provider);

    const project = graph.createProject("AutoHint Rounds", {
      settings: {
        autoHintAfterRounds: 2,
        platform: { kind: "tsec-benchmark", baseUrl: "https://bench.local", token: "tok" },
      },
    });
    const task = graph.createTask({
      projectId: project.id,
      title: "web-round-hint",
      origin: "find flag",
      externalId: "web_01",
      goals: [
        {
          description: "find flag",
          checkerKind: "manual",
          criteria: "flag found",
        },
      ],
    });

    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(tempDir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      plugins,
    });
    // Stub dispatch so no real LLM call is made
    orchestrator.dispatch = async ({ taskId, possibility }) => {
      const fact = graph.addFact({
        taskId,
        content: `tested ${possibility.path}`,
        path: possibility.path,
        origin: "agent",
      });
      return {
        agentKey: "stub",
        possibilityId: possibility.id,
        committed: fact ? [fact] : [],
        newPossibilities: [],
        claimedGoalIds: [],
      };
    };

    const seenHintPerRound: Array<{ round: number; hasHint: boolean }> = [];
    const sessionPlannerIds = new Set<string>();
    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 0,
      maybeAutoFetchHint: (ctx) =>
        maybeAutoFetchTaskHint({
          graph,
          repos,
          plugins,
          taskId: ctx.taskId,
          currentRound: ctx.round,
          currentRunStartedAtMs: ctx.runStartedAtMs,
          sessionPlannerIds: ctx.sessionPlannerIds,
          runtimeSettings: { autoHintAfterMinutes: 0, autoHintAfterRounds: 0, autoHintAfterTokensM: 0 },
          signal: ctx.signal,
        }),
      planner: {
        async plan(input) {
          sessionPlannerIds.add(input.agentId ?? `p_${input.round}`);
          const hasHint = input.facts.some((f) => f.path.startsWith("hint/"));
          seenHintPerRound.push({ round: input.round ?? 0, hasHint });
          return {
            declare: [
              {
                description: `explore round ${input.round}`,
                from: [input.facts[0]!.id],
                path: `recon/r${input.round}`,
              },
            ],
            dispatch: [],
            reasoning: "step",
          };
        },
      },
    });

    const summary = await runner.run(task.id, { maxRounds: 4 });
    expect(summary.rounds).toBe(4);
    expect(hintCalls).toBe(1);
    // Rounds 1 and 2 run without hint; entering Round 3 (> 2 rounds), auto-hint runs BEFORE Planner!
    expect(seenHintPerRound).toEqual([
      { round: 1, hasHint: false },
      { round: 2, hasHint: false },
      { round: 3, hasHint: true },
      { round: 4, hasHint: true },
    ]);

    const hintFacts = graph.listFacts(task.id).filter((f) => f.path.startsWith("hint/"));
    expect(hintFacts).toHaveLength(1);
    expect(hintFacts[0]!.content).toContain("Try checking /admin/debug");
    expect(hintFacts[0]!.discoveredBy).toBe("auto-hint");
  });

  it("respects hintsDisabled, caches empty hints, and works via Suisei HTTP API settings", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-autohint-api-"));
    let hintCalls = 0;
    let returnEmpty = true;

    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      recoverStale: false,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    });

    app.registerPlatformProvider({
      kind: "tsec-benchmark",
      label: "TSec",
      supportsHint: true,
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit() {
          return { submitted: false };
        },
        async getHint() {
          hintCalls += 1;
          return returnEmpty ? null : "Check cookie signature";
        },
      }),
    });

    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    // Configure global settings via API
    const settingsRes = (await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        autoHintAfterMinutes: 10,
        autoHintAfterRounds: 4,
        autoHintAfterTokensM: 2,
      }),
    }).then((r) => r.json())) as {
      runtime: {
        autoHintAfterMinutes: number;
        autoHintAfterRounds: number;
        autoHintAfterTokensM: number;
      };
    };
    expect(settingsRes.runtime.autoHintAfterMinutes).toBe(10);
    expect(settingsRes.runtime.autoHintAfterRounds).toBe(4);
    expect(settingsRes.runtime.autoHintAfterTokensM).toBe(2);

    // Create project with token threshold override = 0.5M, and clear rounds override via null
    const projRes = (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "API AutoHint Project",
        settings: {
          autoHintAfterTokensM: 0.5,
          autoHintAfterRounds: null,
          platform: { kind: "tsec-benchmark", baseUrl: "https://bench.local", token: "tok" },
        },
      }),
    }).then((r) => r.json())) as {
      id: string;
      settings: { autoHintAfterTokensM?: number; autoHintAfterRounds?: number };
    };
    expect(projRes.settings.autoHintAfterTokensM).toBe(0.5);
    expect(projRes.settings.autoHintAfterRounds).toBeUndefined();

    const taskRes = app.graph.createTask({
      projectId: projRes.id,
      title: "chal-token",
      externalId: "chal_tok",
      origin: "solve",
      goals: [{ description: "solve", checkerKind: "manual", criteria: "ok" }],
    });

    // Record 600k tokens (> 0.5M)
    app.repos.agentRuns.create(
      makeRun({
        id: "run_tok_1",
        taskId: taskRes.id,
        kind: "subagent",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
        tokenUsage: makeTokens(600_000),
      }),
    );

    // Disabled flag must block fetch completely
    const disabledRes = await maybeAutoFetchTaskHint({
      graph: app.graph,
      repos: app.repos,
      plugins: app.plugins,
      taskId: taskRes.id,
      hintsDisabled: true,
      runtimeSettings: app.getRuntimeSettings(),
    });
    expect(disabledRes).toMatchObject({ fetched: false, skipped: "disabled" });
    expect(hintCalls).toBe(0);

    // Empty hint is cached so repeated ticks do not spam platform
    const emptyCache = new Set<string>();
    const firstTry = await maybeAutoFetchTaskHint({
      graph: app.graph,
      repos: app.repos,
      plugins: app.plugins,
      taskId: taskRes.id,
      runtimeSettings: app.getRuntimeSettings(),
      emptyHintTasks: emptyCache,
    });
    expect(firstTry).toMatchObject({ fetched: false, skipped: "empty_hint", reason: "tokens" });
    expect(hintCalls).toBe(1);

    const secondTry = await maybeAutoFetchTaskHint({
      graph: app.graph,
      repos: app.repos,
      plugins: app.plugins,
      taskId: taskRes.id,
      runtimeSettings: app.getRuntimeSettings(),
      emptyHintTasks: emptyCache,
    });
    expect(secondTry).toMatchObject({ fetched: false, skipped: "empty_cached" });
    expect(hintCalls).toBe(1);

    // When hint becomes available and cache resets, manual /platform/hint writes hint/ path
    returnEmpty = false;
    const manualRes = await fetch(`${base}/api/tasks/${taskRes.id}/platform/hint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(manualRes.status).toBe(200);
    expect(app.graph.listFacts(taskRes.id).some((f) => f.path === "hint/chal_tok")).toBe(true);

    // Subsequent auto-hint skips cleanly as already_fetched
    const afterManual = await maybeAutoFetchTaskHint({
      graph: app.graph,
      repos: app.repos,
      plugins: app.plugins,
      taskId: taskRes.id,
      runtimeSettings: app.getRuntimeSettings(),
    });
    expect(afterManual).toMatchObject({ fetched: false, skipped: "already_fetched" });
  });

  it("triggers mid-round auto-hint via watchdog when active elapsed minutes exceed threshold", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-autohint-watchdog-"));
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const plugins = createPluginRegistry();
    cleanups.push(async () => {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    });

    let hintCalls = 0;
    const provider: PlatformProvider = {
      kind: "tsec-benchmark",
      label: "TSec Benchmark",
      supportsHint: true,
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit() {
          return { submitted: false };
        },
        async getHint() {
          hintCalls += 1;
          return "Look at JWT kid header";
        },
      }),
    };
    plugins.providers.set(provider.kind, provider);

    const project = graph.createProject("AutoHint Watchdog", {
      settings: {
        autoHintAfterMinutes: 5,
        platform: { kind: "tsec-benchmark", baseUrl: "https://bench.local", token: "tok" },
      },
    });
    const task = graph.createTask({
      projectId: project.id,
      title: "jwt-chal",
      origin: "find flag",
      externalId: "jwt_01",
      goals: [{ description: "find flag", checkerKind: "manual", criteria: "ok" }],
    });

    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(tempDir);
    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      plugins,
    });

    orchestrator.dispatch = async ({ taskId, possibility }) => {
      // Simulate prior active elapsed time surpassing 5 minutes while subagent is in-flight
      repos.agentRuns.create(
        makeRun({
          id: `run_live_${Date.now()}`,
          taskId,
          kind: "subagent",
          startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
          finishedAt: null,
          status: "running",
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 140));
      return {
        agentKey: "stub",
        possibilityId: possibility.id,
        committed: [],
        newPossibilities: [],
        claimedGoalIds: [],
      };
    };

    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      workspaces,
      watchdogIntervalMs: 30,
      maybeAutoFetchHint: (ctx) =>
        maybeAutoFetchTaskHint({
          graph,
          repos,
          plugins,
          taskId: ctx.taskId,
          currentRound: ctx.round,
          currentRunStartedAtMs: ctx.runStartedAtMs,
          sessionPlannerIds: ctx.sessionPlannerIds,
          runtimeSettings: { autoHintAfterMinutes: 0, autoHintAfterRounds: 0, autoHintAfterTokensM: 0 },
          signal: ctx.signal,
        }),
      planner: {
        async plan(input) {
          return {
            declare: [
              {
                description: "explore jwt",
                from: [input.facts[0]!.id],
                path: "recon/jwt",
              },
            ],
            dispatch: [],
            reasoning: "step",
          };
        },
      },
    });

    await runner.run(task.id, { maxRounds: 1 });
    expect(hintCalls).toBe(1);
    const hintFacts = graph.listFacts(task.id).filter((f) => f.path === "hint/jwt_01");
    expect(hintFacts).toHaveLength(1);
    expect(hintFacts[0]!.content).toContain("Look at JWT kid header");
  });
});
