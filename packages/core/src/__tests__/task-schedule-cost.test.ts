import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { resolveDynamicTaskTimeBudgetMinutes } from "../orchestrator/dynamic-budget.ts";
import { rankOpenPossibilitiesByCost } from "../orchestrator/possibility-selector.ts";
import { TaskScheduler } from "../orchestrator/scheduler.ts";
import { estimateTaskScheduleCost } from "../orchestrator/task-schedule-cost.ts";
import { recordContainerAddresses } from "../plugins/sync.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { DEFAULT_RUNTIME_SETTINGS } from "../settings.ts";
import type { AgentRunRecord } from "../types.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function createTestEnv() {
  const dir = mkdtempSync(join(tmpdir(), "suisei-sched-cost-"));
  const db = new Database(join(dir, "test.db"));
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  const project = graph.createProject("bench-proj");
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { repos, graph, project };
}

function originId(graph: GraphService, taskId: string): string {
  const f = graph.listFacts(taskId).find((item) => item.path === "__origin__");
  if (!f) throw new Error(`missing __origin__ fact for ${taskId}`);
  return f.id;
}

function makeSubagentRun(input: {
  id: string;
  taskId: string;
  possibilityId: string;
  status?: AgentRunRecord["status"];
  factIds?: string[];
  minutes?: number;
  error?: string;
}): AgentRunRecord {
  const start = Date.now() - (input.minutes ?? 3) * 60_000;
  return {
    id: input.id,
    taskId: input.taskId,
    kind: "subagent",
    parentAgentId: null,
    possibilityId: input.possibilityId,
    possibilityDescription: "probe",
    possibilityPath: "surface/api",
    derivedFromCreator: "main-agent",
    round: 1,
    model: "mock/model",
    status: input.status ?? "completed",
    startedAt: new Date(start).toISOString(),
    finishedAt: new Date(start + (input.minutes ?? 3) * 60_000).toISOString(),
    error: input.error ?? null,
    factIds: input.factIds ?? [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messages: [],
    tokenUsage: {
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 1200,
      cost: 0.01,
    },
  };
}

describe("adaptive task schedule cost & multi-flag budget scaling", () => {
  it("demotes stalled false-easy and stalled medium tasks behind progressing hard and partial-flag harvest tasks", () => {
    const { repos, graph, project } = createTestEnv();

    // 1. Stalled "easy" task: 4 runs, repeated timeouts, 0 verified facts
    const falseEasy = graph.createTask({
      projectId: project.id,
      title: "false-easy",
      origin: "easy.local",
      meta: { difficulty: "easy", level: 0 },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    for (let i = 0; i < 4; i += 1) {
      const p = graph.declarePossibility({
        taskId: falseEasy.id,
        description: `Probe dead route ${i}`,
        path: "surface/route",
        from: [originId(graph, falseEasy.id)],
      });
      repos.agentRuns.create(
        makeSubagentRun({
          id: `fe_run_${i}`,
          taskId: falseEasy.id,
          possibilityId: p.id,
          status: i < 2 ? "timeout" : "completed",
          factIds: [],
          minutes: 5,
        }),
      );
    }

    // 2. Stalled "medium" task: high waste & no verified capability
    const stalledMed = graph.createTask({
      projectId: project.id,
      title: "stalled-medium",
      origin: "med.local",
      meta: { difficulty: "medium", level: 2 },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    for (let i = 0; i < 3; i += 1) {
      const p = graph.declarePossibility({
        taskId: stalledMed.id,
        description: `Try surface ${i}`,
        path: "surface/auth",
        from: [originId(graph, stalledMed.id)],
      });
      const neg = graph.addAnchoredFact({
        taskId: stalledMed.id,
        content: `negative result on auth path ${i}`,
        path: `negative/surface/auth-${i}`,
        from: [originId(graph, stalledMed.id)],
        origin: "agent",
      })!;
      repos.agentRuns.create(
        makeSubagentRun({
          id: `sm_run_${i}`,
          taskId: stalledMed.id,
          possibilityId: p.id,
          status: "completed",
          factIds: [neg.id],
          minutes: 4,
        }),
      );
    }

    // 3. Progressing "hard" task: verified cred/ + clean ready exploit/ branch
    const progressingHard = graph.createTask({
      projectId: project.id,
      title: "progressing-hard",
      origin: "hard.local",
      meta: { difficulty: "hard", level: 3 },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const pRecon = graph.declarePossibility({
      taskId: progressingHard.id,
      description: "Read app config",
      path: "surface/config",
      from: [originId(graph, progressingHard.id)],
    });
    const credFact = graph.addAnchoredFact({
      taskId: progressingHard.id,
      content: "DB credentials recovered",
      path: "cred/vault-db",
      from: [originId(graph, progressingHard.id)],
      origin: "agent",
    })!;
    repos.agentRuns.create(
      makeSubagentRun({
        id: "ph_run_1",
        taskId: progressingHard.id,
        possibilityId: pRecon.id,
        factIds: [credFact.id],
        minutes: 4,
      }),
    );
    graph.declarePossibility({
      taskId: progressingHard.id,
      description: "Query vault-db for flag",
      path: "exploit/vault-db/read-flag",
      from: [credFact.id],
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        needHeavyAnalysis: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });

    // 4. Multi-flag harvesting task: 1/2 flags accepted already
    const multiFlagHarvest = graph.createTask({
      projectId: project.id,
      title: "multi-flag-harvest",
      origin: "multi.local",
      meta: { difficulty: "hard", level: 3, flagCount: 2 },
      goals: [{ description: "get 2 flags", checkerKind: "programmatic" }],
    });
    const f1 = graph.addAnchoredFact({
      taskId: multiFlagHarvest.id,
      content: "平台已接受 flag{one}; 当前已解 1 / 2 个",
      path: "validation/flag-1",
      from: [originId(graph, multiFlagHarvest.id)],
      origin: "external",
    })!;
    graph.declarePossibility({
      taskId: multiFlagHarvest.id,
      description: "Pivot to second flag",
      path: "lateral/second-flag",
      from: [f1.id],
    });

    const estFalseEasy = estimateTaskScheduleCost({
      task: falseEasy,
      goals: graph.listGoals(falseEasy.id),
      facts: graph.listFacts(falseEasy.id),
      possibilities: graph.listPossibilities(falseEasy.id),
      runs: repos.agentRuns.listByTask(falseEasy.id),
      requeueCount: 1,
    });
    const estStalledMed = estimateTaskScheduleCost({
      task: stalledMed,
      goals: graph.listGoals(stalledMed.id),
      facts: graph.listFacts(stalledMed.id),
      possibilities: graph.listPossibilities(stalledMed.id),
      runs: repos.agentRuns.listByTask(stalledMed.id),
      requeueCount: 1,
    });
    const estProgHard = estimateTaskScheduleCost({
      task: progressingHard,
      goals: graph.listGoals(progressingHard.id),
      facts: graph.listFacts(progressingHard.id),
      possibilities: graph.listPossibilities(progressingHard.id),
      runs: repos.agentRuns.listByTask(progressingHard.id),
      requeueCount: 1,
    });
    const estMultiHarvest = estimateTaskScheduleCost({
      task: multiFlagHarvest,
      goals: graph.listGoals(multiFlagHarvest.id),
      facts: graph.listFacts(multiFlagHarvest.id),
      possibilities: graph.listPossibilities(multiFlagHarvest.id),
      runs: repos.agentRuns.listByTask(multiFlagHarvest.id),
      requeueCount: 1,
    });

    expect(estFalseEasy.tier).toBe("stalled");
    expect(estStalledMed.tier).toBe("stalled");
    expect(estProgHard.tier).toBe("harvest");
    expect(estMultiHarvest.tier).toBe("harvest");

    expect(estMultiHarvest.score).toBeLessThan(estFalseEasy.score);
    expect(estProgHard.score).toBeLessThan(estFalseEasy.score);
    expect(estProgHard.score).toBeLessThan(estStalledMed.score);
  });

  it("discounts deceptive open exploit branches when parent family already failed or task requeued repeatedly", () => {
    const { repos, graph, project } = createTestEnv();

    const decoyTask = graph.createTask({
      projectId: project.id,
      title: "decoy-near-goal",
      origin: "decoy.local",
      meta: { difficulty: "easy" },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const pFail = graph.declarePossibility({
      taskId: decoyTask.id,
      description: "First decoy exploit attempt",
      path: "exploit/admin/jwt-forge",
      from: [originId(graph, decoyTask.id)],
    });
    const negFact = graph.addAnchoredFact({
      taskId: decoyTask.id,
      content: "JWT forge rejected 401",
      path: "negative/exploit/admin",
      from: [originId(graph, decoyTask.id)],
      origin: "agent",
    })!;
    repos.agentRuns.create(
      makeSubagentRun({
        id: "decoy_run_1",
        taskId: decoyTask.id,
        possibilityId: pFail.id,
        factIds: [negFact.id],
        minutes: 8,
      }),
    );
    // Re-declared speculative exploit branch on the same failing (asset, family)
    graph.declarePossibility({
      taskId: decoyTask.id,
      description: "Retry JWT forge with another kid",
      path: "exploit/admin/jwt-kid",
      from: [originId(graph, decoyTask.id)],
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        needHeavyAnalysis: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });

    const freshTask = graph.createTask({
      projectId: project.id,
      title: "fresh-medium",
      origin: "fresh.local",
      meta: { difficulty: "medium" },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });

    const decoyCost = estimateTaskScheduleCost({
      task: decoyTask,
      goals: graph.listGoals(decoyTask.id),
      facts: graph.listFacts(decoyTask.id),
      possibilities: graph.listPossibilities(decoyTask.id),
      runs: repos.agentRuns.listByTask(decoyTask.id),
      requeueCount: 2,
    });
    const freshCost = estimateTaskScheduleCost({
      task: freshTask,
      goals: graph.listGoals(freshTask.id),
      facts: graph.listFacts(freshTask.id),
      possibilities: graph.listPossibilities(freshTask.id),
      runs: repos.agentRuns.listByTask(freshTask.id),
      requeueCount: 0,
    });

    expect(decoyCost.stalled).toBe(true);
    expect(freshCost.score).toBeLessThan(decoyCost.score);
  });

  it("wires adaptive_cost policy into TaskScheduler.pump() to launch high-yield tasks before stalled ones", async () => {
    const { repos, graph, project } = createTestEnv();

    const tStalled = graph.createTask({
      projectId: project.id,
      title: "stalled-easy",
      origin: "s.local",
      meta: { difficulty: "easy", requiresContainer: false },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    for (let i = 0; i < 3; i += 1) {
      const p = graph.declarePossibility({
        taskId: tStalled.id,
        description: `Dead path ${i}`,
        path: "surface/none",
        from: [originId(graph, tStalled.id)],
      });
      repos.agentRuns.create(
        makeSubagentRun({
          id: `st_${i}`,
          taskId: tStalled.id,
          possibilityId: p.id,
          status: "timeout",
          factIds: [],
          minutes: 6,
        }),
      );
    }

    const tReady = graph.createTask({
      projectId: project.id,
      title: "almost-done-hard",
      origin: "r.local",
      meta: { difficulty: "hard", requiresContainer: false },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const vulnFact = graph.addAnchoredFact({
      taskId: tReady.id,
      content: "Confirmed SQLi file read",
      path: "vuln/sqli-read",
      from: [originId(graph, tReady.id)],
      origin: "agent",
    })!;
    graph.declarePossibility({
      taskId: tReady.id,
      description: "Read /flag via SQLi",
      path: "exploit/sqli/read-flag",
      from: [vulnFact.id],
    });

    const launched: string[] = [];
    const running = new Set<string>();
    const scheduler = new TaskScheduler({
      graph,
      repos,
      getSettings: () => ({
        ...DEFAULT_RUNTIME_SETTINGS,
        autoScheduleEnabled: true,
        schedulePolicy: "adaptive_cost",
        maxConcurrentTasks: 1,
        maxConcurrentLocalTasks: 1,
        maxConcurrentRemoteTasks: 1,
      }),
      isTaskRunning: (id) => running.has(id),
      listRunningTaskIds: () => Array.from(running),
      startTask: (id) => {
        running.add(id);
        launched.push(id);
      },
    });
    cleanups.push(() => scheduler.dispose());

    // Enqueue stalled easy FIRST, almost-done hard SECOND
    scheduler.enqueue([tStalled.id, tReady.id]);
    await new Promise((r) => setTimeout(r, 20));

    expect(launched).toEqual([tReady.id]);
  });

  it("scales time budget for multi-flag and progressing tasks without inflating stalled tasks", () => {
    const base = 25;

    const twoFlag = resolveDynamicTaskTimeBudgetMinutes({
      baseMinutes: base,
      expectedFlags: 2,
      hasPriorRun: false,
    });
    expect(twoFlag.scaled).toBe(true);
    expect(twoFlag.minutes).toBe(37.5);

    const partialFlagRerun = resolveDynamicTaskTimeBudgetMinutes({
      baseMinutes: base,
      expectedFlags: 2,
      hasPriorRun: true,
      priorCausal: {
        tier: "medium",
        currentMaxCausalDepth: 3,
        independentOpenBranches: 1,
        expectedFlagCount: 2,
        acceptedFlagCount: 1,
      },
      priorWasteRatio: 0.2,
      priorAgentFactCount: 4,
    });
    expect(partialFlagRerun.scaled).toBe(true);
    expect(partialFlagRerun.minutes).toBeGreaterThan(twoFlag.minutes);

    const stalledEasy = resolveDynamicTaskTimeBudgetMinutes({
      baseMinutes: base,
      expectedFlags: 1,
      hasPriorRun: true,
      priorCausal: {
        tier: "low",
        currentMaxCausalDepth: 1,
        independentOpenBranches: 1,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
      priorWasteRatio: 0.85,
      priorAgentFactCount: 0,
    });
    expect(stalledEasy.scaled).toBe(false);
    expect(stalledEasy.minutes).toBe(base);

    const tinyTest = resolveDynamicTaskTimeBudgetMinutes({
      baseMinutes: 0.002,
      expectedFlags: 1,
      hasPriorRun: true,
      priorCausal: {
        tier: "high",
        currentMaxCausalDepth: 5,
        independentOpenBranches: 2,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
    });
    expect(tinyTest.scaled).toBe(false);
    expect(tinyTest.minutes).toBe(0.002);
  });

  it("penalizes broad scans near epoch time budget deadline in possibility ranking and retires stale control-plane nodes on restart", () => {
    const { repos, graph, project } = createTestEnv();
    const task = graph.createTask({
      projectId: project.id,
      title: "horizon-test",
      origin: "10.0.0.1:80",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });

    const taskOriginId = originId(graph, task.id);
    const broad = graph.declarePossibility({
      taskId: task.id,
      description: "Bruteforce 10000 filenames",
      path: "surface/files/fuzz",
      from: [taskOriginId],
      costProfile: {
        expectedCost: "middle",
        scope: "broad_scan",
        needBruteforce: true,
        needHeavyAnalysis: false,
        estimatedTurns: "many",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "medium",
        directSignalStrength: "medium",
        goalProximity: "discovery",
        searchMode: "bfs",
      },
    });
    const exploit = graph.declarePossibility({
      taskId: task.id,
      description: "Use recovered credential to read flag",
      path: "exploit/db/read-flag",
      from: [taskOriginId],
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        needHeavyAnalysis: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });

    const rankedTight = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
      remainingTimeBudgetMs: 4 * 60_000,
    });
    expect(rankedTight.readyOrderedIds[0]).toBe(exploit.id);
    const broadEntry = rankedTight.ranked.find((r) => r.possibilityId === broad.id)!;
    expect(broadEntry.g).toBeGreaterThan(20);

    // Also declare a stale control-plane restart possibility and simulate container restart
    const restartPoss = graph.declarePossibility({
      taskId: task.id,
      description: "Restart platform container",
      path: "lateral/platform-control-plane/instance-restart",
      from: [taskOriginId],
    });
    recordContainerAddresses(graph, repos, task, ["10.0.0.1:80"], {
      recordResetFact: false,
    });
    const syncRes = recordContainerAddresses(graph, repos, task, ["10.0.0.2:80"], {
      recordResetFact: false,
    });
    expect(syncRes.restarted).toBe(true);
    const updatedRestartPoss = repos.possibilities.get(restartPoss.id)!;
    expect(updatedRestartPoss.supersededAt).not.toBeNull();
  });

  it("ranks fresh post-hint DFS lines above stale pre-hint branches, subagent speculative bruteforce, and specific negative subpath matches", () => {
    const { repos, graph, project } = createTestEnv();
    const task = graph.createTask({
      projectId: project.id,
      title: "hint-and-negative-gate",
      origin: "10.0.177.2:80",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const origId = originId(graph, task.id);

    // Pre-hint subagent speculative bruteforce branch claiming high signal
    const staleSpeculative = graph.declarePossibility({
      taskId: task.id,
      description: "Bruteforce host port forwarding ports",
      path: "surface/api/run/model-endpoint/host-portforward",
      from: [origId],
      creator: "agent_old",
      createdAt: "2026-12-06T06:15:00.000Z",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: true,
        needHeavyAnalysis: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "discovery",
        searchMode: "bfs",
      },
    });

    // Partially productive run recorded a specific negative subpath fact
    const negInjection = graph.addAnchoredFact({
      taskId: task.id,
      content: "POST /api/run params injection rejected/blocked",
      path: "negative/surface/api/run/injection",
      from: [origId],
      origin: "agent",
    })!;
    const blockedRetry = graph.declarePossibility({
      taskId: task.id,
      description: "Retry injection on /api/run",
      path: "surface/api/run/injection/param-test",
      from: [origId],
      creator: "agent_old",
      createdAt: "2026-12-06T06:25:00.000Z",
    });

    // Platform hint arrives AFTER the stale speculative branch
    const hintFact = graph.addAnchoredFact({
      taskId: task.id,
      content: "Platform hint: tar archive preserves symlinks for Read traversal",
      path: "hint/task-1",
      from: [origId],
      origin: "external",
      createdAt: "2026-12-06T06:30:00.000Z",
    })!;
    const freshHintBranch = graph.declarePossibility({
      taskId: task.id,
      description: "Leverage tar symlink semantics per platform hint",
      path: "surface/api/run/tar-symlink",
      from: [hintFact.id],
      creator: "main-agent",
      createdAt: "2026-12-06T06:34:00.000Z",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        needHeavyAnalysis: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        requiresStateMutation: false,
        requiresExternalDependency: false,
        reproducibility: "high",
        directSignalStrength: "medium",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });

    expect(negInjection).toBeDefined();
    expect(ranked.readyOrderedIds[0]).toBe(freshHintBranch.id);
    const staleEntry = ranked.ranked.find((r) => r.possibilityId === staleSpeculative.id)!;
    const blockedEntry = ranked.ranked.find((r) => r.possibilityId === blockedRetry.id)!;
    const freshEntry = ranked.ranked.find((r) => r.possibilityId === freshHintBranch.id)!;
    expect(freshEntry.totalScore).toBeLessThan(staleEntry.totalScore);
    expect(freshEntry.totalScore).toBeLessThan(blockedEntry.totalScore);
  });
});
