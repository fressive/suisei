import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { ConcurrencyLimiter } from "../orchestrator/concurrency.ts";
import {
  resolveInitialDynamicMaxRounds,
  resolveRequeuedMaxRounds,
  resolveRoundSubagentBudget,
} from "../orchestrator/dynamic-budget.ts";
import { DEFAULT_RUNTIME_SETTINGS, loadRuntimeSettings } from "../settings.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import type { Planner } from "../orchestrator/planner.ts";
import type { SupervisorRuntime } from "../orchestrator/supervisor-runtime.ts";
import type { TaskMetrics } from "../metrics/task-metrics.ts";

function makeBaseMetrics(overrides?: {
  expectedFlagCount?: number;
  acceptedFlagCount?: number;
  subagentRuns?: number;
  effectiveSubagentRate?: number;
  containerRestarts?: number;
  branches?: number;
  depth?: number;
  tier?: "low" | "medium" | "high";
  totalCost?: number;
  wasteCost?: number;
  productiveCostRatio?: number;
}): Pick<
  TaskMetrics,
  | "expectedFlagCount"
  | "acceptedFlagCount"
  | "effectiveSubagentRate"
  | "subagentRuns"
  | "containerRestarts"
  | "difficulty"
  | "costBreakdown"
> {
  return {
    expectedFlagCount: overrides?.expectedFlagCount ?? 1,
    acceptedFlagCount: overrides?.acceptedFlagCount ?? 0,
    subagentRuns: overrides?.subagentRuns ?? 1,
    effectiveSubagentRate: overrides?.effectiveSubagentRate ?? 1,
    containerRestarts: overrides?.containerRestarts ?? 0,
    difficulty: {
      estimated: true,
      criticalPathHops: 0,
      currentMaxCausalDepth: overrides?.depth ?? 1,
      winningFactCount: 0,
      winningFactIds: [],
      winningPossibilityIds: [],
      expectedFlagCount: overrides?.expectedFlagCount ?? 1,
      acceptedFlagCount: overrides?.acceptedFlagCount ?? 0,
      independentOpenBranches: overrides?.branches ?? 1,
      difficultyScore: overrides?.tier === "high" ? 9 : overrides?.tier === "medium" ? 5 : 2,
      tier: overrides?.tier ?? "low",
    },
    costBreakdown: {
      hasUsdCost: (overrides?.totalCost ?? 0.2) > 0,
      totalCost: overrides?.totalCost ?? 0.2,
      totalTokens: 1000,
      winningLineCost: 0,
      winningLineTokens: 0,
      productiveCost: (overrides?.totalCost ?? 0.2) - (overrides?.wasteCost ?? 0),
      productiveTokens: 1000,
      wasteCost: overrides?.wasteCost ?? 0,
      wasteTokens: 0,
      overheadCost: 0,
      overheadTokens: 0,
      goodputCostRatio: 0,
      productiveCostRatio: overrides?.productiveCostRatio ?? 1,
      wasteRatio:
        (overrides?.totalCost ?? 0.2) > 0
          ? (overrides?.wasteCost ?? 0) / (overrides?.totalCost ?? 0.2)
          : 0,
      overheadRatio: 0,
      costPerHop: 0.2,
      costPerAcceptedFlag: null,
      costPerDifficultyUnit: 0.1,
      tokensPerHop: 1000,
      tokensPerAcceptedFlag: null,
      tokensPerDifficultyUnit: 500,
      cacheHitRate: 0,
    },
  };
}

describe("dynamic subagent budget & per-task concurrency override", () => {
  it("fans out parallel BFS scouts on Round 1 for non-binary tasks while keeping single-flag binary tasks at 1", () => {
    const simpleWeb = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(simpleWeb.maxDispatch).toBe(3);

    const multiFlag = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 4 }),
    });
    expect(multiFlag.maxDispatch).toBe(3);

    const twoFlagSingleEntry = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 3,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 2 }),
    });
    expect(twoFlagSingleEntry.maxDispatch).toBe(2);

    const pentest = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "pentest",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(pentest.maxDispatch).toBe(3);

    const binarySingle = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "binary",
      taskDifficulty: "hard",
      taskScore: 500,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(binarySingle.maxDispatch).toBe(1);

    const mediumWeb = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      taskDifficulty: "medium",
      taskScore: 300,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(mediumWeb.maxDispatch).toBe(3);
  });

  it("scales up on independent open branches and shrinks on zero-yield stalls, waste, convergence, or restarts", () => {
    const scaleUp = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        expectedFlagCount: 4,
        acceptedFlagCount: 1,
        branches: 3,
        depth: 2,
        tier: "medium",
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
      openPossibilityCount: 4,
    });
    expect(scaleUp.maxDispatch).toBe(3);

    // Zero yield previous round -> shrink to 1
    const zeroYield = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 3, expectedFlagCount: 3 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 0,
    });
    expect(zeroYield.maxDispatch).toBe(1);

    // Excessive waste cost -> shrink to 1
    const highWaste = resolveRoundSubagentBudget({
      round: 3,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        branches: 3,
        subagentRuns: 4,
        totalCost: 2.0,
        wasteCost: 1.4,
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 1,
    });
    expect(highWaste.maxDispatch).toBe(1);

    // Single container restart caps concurrency at 2; >= 2 restarts forces 1
    const oneRestart = resolveRoundSubagentBudget({
      round: 2,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 4, tier: "high", containerRestarts: 1 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
    });
    expect(oneRestart.maxDispatch).toBe(2);

    const twoRestarts = resolveRoundSubagentBudget({
      round: 3,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({ branches: 4, tier: "high", containerRestarts: 2 }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 2,
    });
    expect(twoRestarts.maxDispatch).toBe(1);

    // Single-point convergence on final flag -> shrink to 1
    const converged = resolveRoundSubagentBudget({
      round: 4,
      baseMaxDispatch: 4,
      taskMetrics: makeBaseMetrics({
        expectedFlagCount: 4,
        acceptedFlagCount: 3,
        branches: 1,
      }),
      previousRoundRuns: 2,
      previousRoundEffectiveRuns: 1,
      openPossibilityCount: 1,
    });
    expect(converged.maxDispatch).toBe(1);
  });

  it("enforces taskLimitOverride in ConcurrencyLimiter without exceeding global per-task cap", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 6,
      maxConcurrentPerTask: 3,
      maxConcurrentPerProvider: 6,
    });

    // Dynamic override restricts task-1 to 1 concurrent slot
    expect(limiter.tryAcquire("task-1", "openai", 1)).toBe(true);
    expect(limiter.canAcquire("task-1", "openai", 1)).toBe(false);
    // Raising override to 2 allows a 2nd slot
    expect(limiter.tryAcquire("task-1", "openai", 2)).toBe(true);
    // Requesting override > global maxConcurrentPerTask (3) is clamped to 3
    expect(limiter.tryAcquire("task-1", "openai", 10)).toBe(true);
    expect(limiter.canAcquire("task-1", "openai", 10)).toBe(false);

    limiter.release("task-1", "openai");
    limiter.release("task-1", "openai");
    limiter.release("task-1", "openai");
  });

  it("does not count turn_budget_exhausted or supervisor_stalled runs without Goal/critical-path progress toward prevRoundEffectiveRuns", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-dyn-budget-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const workspaces = new WorkspaceManager(tempDir);

      const project = graph.createProject("DynBudgetEffectiveRuns");
      const task = graph.createTask({
        projectId: project.id,
        title: "hard-multi-branch",
        origin: "ctf",
        meta: { difficulty: "hard", flagCount: 2 },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const p1 = graph.declarePossibility({
        taskId: task.id,
        description: "branch 1",
        from: [origin.id],
        path: "recon/b1",
      });
      const p2 = graph.declarePossibility({
        taskId: task.id,
        description: "branch 2",
        from: [origin.id],
        path: "inject/b2",
      });
      const p3 = graph.declarePossibility({
        taskId: task.id,
        description: "branch 3",
        from: [origin.id],
        path: "file/b3",
      });

      const fSalvaged = graph.addFact({
        taskId: task.id,
        content: "minor negative finding",
        path: "recon/b1",
        origin: "agent",
      })!;

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        log: () => undefined,
      });
      orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string } }) => {
        if (possibility.id === p1.id) {
          return {
            agentKey: "a1",
            possibilityId: p1.id,
            committed: [fSalvaged],
            rejected: [],
            newPossibilities: [],
            claimedGoalIds: [],
            timedOut: false,
            stopReason: "turn_budget_exhausted" as const,
            error: "被收敛回收：达到单 Subagent 总调用次数硬上限 (50/50)",
          };
        }
        return {
          agentKey: "a2",
          possibilityId: possibility.id,
          committed: [fSalvaged],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: [],
          timedOut: false,
          stopReason: "supervisor_stalled" as const,
          error: "被 Supervisor 回收：探索长时间停滞",
        };
      }) as typeof orchestrator.dispatch;

      let roundCall = 0;
      const observedMaxDispatch: number[] = [];
      const mockPlanner: Planner = {
        plan: async () => ({
          declare: [],
          dispatch: [],
          reasoning: "use existing branches",
        }),
      };

      const mockSupervisor = {
        inspect: async (_taskId: string, opts: { maxDispatch?: number }) => {
          roundCall += 1;
          if (opts.maxDispatch !== undefined) {
            observedMaxDispatch.push(opts.maxDispatch);
          }
          if (roundCall === 1) {
            return {
              decision: {
                terminate: [],
                stalled: [],
                replan: false,
                unaddressedGoals: [],
                reasoning: "r1",
              },
              candidates: [p1, p2],
            };
          }
          return {
            decision: {
              terminate: [],
              stalled: [],
              replan: false,
              unaddressedGoals: [],
              reasoning: "r2",
            },
            candidates: [p3],
          };
        },
      } as unknown as SupervisorRuntime;

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner: mockPlanner,
        supervisor: mockSupervisor,
        maxSubagents: 3,
        maxDispatchPerRound: 3,
        dynamicSubagentBudget: true,
        watchdogIntervalMs: 0,
        log: () => undefined,
      });

      await runner.run(task.id);
      // Round 1 had difficulty=hard -> budget 2; both failed via convergence/stall despite
      // salvaged facts, so Round 2 sees prevRoundEffectiveRuns=0 and shrinks back to 1.
      expect(observedMaxDispatch).toEqual([2, 1]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enables dynamicSubagentBudget by default in runtime settings", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    expect(DEFAULT_RUNTIME_SETTINGS.dynamicSubagentBudget).toBe(true);
    expect(loadRuntimeSettings(repos.settings).dynamicSubagentBudget).toBe(true);
  });

  it("scales initial maxRounds by prior difficulty while keeping minimum >= 50% of ceiling", () => {
    for (const baseMaxRounds of [6, 8, 10, 12, 15, 20]) {
      const trivial = resolveInitialDynamicMaxRounds({
        baseMaxRounds,
        expectedFlags: 1,
        meta: { difficulty: "trivial" },
      });
      const easy = resolveInitialDynamicMaxRounds({
        baseMaxRounds,
        expectedFlags: 1,
        meta: { difficulty: "easy" },
      });
      const medium = resolveInitialDynamicMaxRounds({
        baseMaxRounds,
        expectedFlags: 1,
        meta: { difficulty: "medium" },
      });
      const hard = resolveInitialDynamicMaxRounds({
        baseMaxRounds,
        expectedFlags: 1,
        meta: { difficulty: "hard" },
      });
      const expert = resolveInitialDynamicMaxRounds({
        baseMaxRounds,
        expectedFlags: 1,
        meta: { difficulty: "expert" },
      });

      expect(trivial.enabled).toBe(true);
      expect(trivial.minRounds).toBeGreaterThanOrEqual(Math.ceil(trivial.ceiling * 0.5));
      expect(trivial.initialMaxRounds).toBeGreaterThanOrEqual(trivial.ceiling * 0.5);
      expect(trivial.initialMaxRounds).toBeLessThanOrEqual(easy.initialMaxRounds);
      expect(easy.initialMaxRounds).toBeLessThanOrEqual(medium.initialMaxRounds);
      expect(medium.initialMaxRounds).toBeLessThanOrEqual(hard.initialMaxRounds);
      expect(hard.initialMaxRounds).toBeLessThanOrEqual(expert.initialMaxRounds);
      expect(expert.initialMaxRounds).toBe(expert.ceiling);
    }

    const sample10 = resolveInitialDynamicMaxRounds({
      baseMaxRounds: 10,
      expectedFlags: 1,
      meta: { difficulty: "简单" },
    });
    expect(sample10).toMatchObject({
      initialMaxRounds: 9,
      minRounds: 8,
      hardRounds: 13,
      ceiling: 16,
    });

    // Respects explicit caller override or small (<6) unit-test bounds
    const pinned = resolveInitialDynamicMaxRounds({
      baseMaxRounds: 10,
      explicitMaxRounds: 4,
      expectedFlags: 1,
      meta: { difficulty: "expert" },
    });
    expect(pinned.enabled).toBe(false);
    expect(pinned.initialMaxRounds).toBe(4);
  });

  it("defers maxRounds expansion until a subsequent re-queued run and ignores dead zero-finding tasks", () => {
    const plan = resolveInitialDynamicMaxRounds({
      baseMaxRounds: 10,
      expectedFlags: 1,
      meta: { difficulty: "easy" },
    });
    expect(plan.initialMaxRounds).toBe(9);

    // First run never escalates even if high complexity is passed
    const firstRun = resolveRequeuedMaxRounds({
      plan,
      hasPriorRun: false,
      priorAgentFactCount: 3,
      priorCausal: {
        tier: "high",
        difficultyScore: 9,
        currentMaxCausalDepth: 4,
        independentOpenBranches: 3,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
    });
    expect(firstRun.escalated).toBe(false);
    expect(firstRun.maxRounds).toBe(9);

    // Subsequent re-queued run with medium+deep prior findings escalates to hardRounds (13)
    const medDeep = resolveRequeuedMaxRounds({
      plan,
      hasPriorRun: true,
      priorAgentFactCount: 2,
      priorCausal: {
        tier: "medium",
        difficultyScore: 5,
        currentMaxCausalDepth: 3,
        independentOpenBranches: 1,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
    });
    expect(medDeep.escalated).toBe(true);
    expect(medDeep.maxRounds).toBe(13);

    // Subsequent re-queued run with high prior complexity escalates to ceiling (16)
    const highEsc = resolveRequeuedMaxRounds({
      plan,
      hasPriorRun: true,
      priorAgentFactCount: 5,
      priorCausal: {
        tier: "high",
        difficultyScore: 9,
        currentMaxCausalDepth: 4,
        independentOpenBranches: 3,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
    });
    expect(highEsc.escalated).toBe(true);
    expect(highEsc.maxRounds).toBe(16);

    // Subsequent run with zero prior agent findings stays at initialMaxRounds (9)
    const stalled = resolveRequeuedMaxRounds({
      plan,
      hasPriorRun: true,
      priorAgentFactCount: 0,
      priorCausal: {
        tier: "low",
        difficultyScore: 1,
        currentMaxCausalDepth: 0,
        independentOpenBranches: 0,
        expectedFlagCount: 1,
        acceptedFlagCount: 0,
      },
    });
    expect(stalled.escalated).toBe(false);
    expect(stalled.maxRounds).toBe(9);
  });

  it("TaskRunner stops easy Run 1 at initial cap without blocking queue, then expands maxRounds on Run 2", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-dynamic-rounds-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const workspaces = new WorkspaceManager(tempDir);
      const registry = new CheckerRegistry();
      registry.register({
        name: "never",
        check: async () => ({ satisfied: false, detail: "not yet" }),
      });
      const checker = new CheckerService(graph, repos, registry);

      const project = graph.createProject("underestimated");
      const task = graph.createTask({
        projectId: project.id,
        title: "pig-eats-tiger",
        origin: "entry target",
        meta: { difficulty: "easy", level: 1 },
        goals: [
          {
            description: "capture flag",
            checkerKind: "programmatic",
            checkerName: "never",
          },
        ],
      });
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
      const g1 = graph.listGoals(task.id)[0]!;

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        log: () => undefined,
      });

      let roundIdx = 0;
      let lastFact = origin;
      let pendingPoss = graph.declarePossibility({
        taskId: task.id,
        description: "step 1",
        from: [origin.id],
        path: "recon/s1",
      });

      orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string } }) => {
        roundIdx += 1;
        const fact = graph.addFact({
          taskId: task.id,
          content: `hop ${roundIdx} confirmed finding`,
          path: `vuln/hop-${roundIdx}`,
          origin: "agent",
          from: [lastFact.id],
          possibilityId: possibility.id,
        })!;
        lastFact = fact;
        if (roundIdx < 7) {
          pendingPoss = graph.declarePossibility({
            taskId: task.id,
            description: `step ${roundIdx + 1}`,
            from: [lastFact.id],
            path: `exploit/s${roundIdx + 1}`,
          });
        } else if (roundIdx === 7) {
          repos.goals.markSatisfied(g1.id, fact.id, new Date().toISOString());
        }
        return {
          agentKey: `a${roundIdx}`,
          possibilityId: possibility.id,
          committed: [fact],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: roundIdx === 7 ? [g1.id] : [],
          timedOut: false,
        };
      }) as typeof orchestrator.dispatch;

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        planner: {
          plan: async () => ({ declare: [], dispatch: [], reasoning: "continue" }),
        },
        supervisor: {
          inspect: async () => ({
            decision: {
              terminate: [],
              stalled: [],
              replan: false,
              unaddressedGoals: [],
              reasoning: "dispatch",
            },
            candidates: [pendingPoss],
          }),
        } as unknown as SupervisorRuntime,
        maxRounds: 6,
        maxDispatchPerRound: 1,
        dynamicSubagentBudget: false,
        watchdogIntervalMs: 0,
        log: () => undefined,
      });

      // Run 1: base=6 -> ceiling=10, min=5, easy initial=5. Even though causal depth grows every
      // round, Run 1 MUST NOT expand mid-run so downstream tasks are not blocked.
      const run1 = await runner.run(task.id);
      expect(run1.completed).toBe(false);
      expect(run1.maxRoundsExhausted).toBe(true);
      expect(run1.rounds).toBe(5);

      // Run 2 (re-queued turn): sees accumulated high causal complexity from Run 1,
      // expands maxRounds up to ceiling (10) at startup, and completes on round 2 (step 7)!
      const run2 = await runner.run(task.id);
      expect(run2.completed).toBe(true);
      expect(run2.rounds).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
