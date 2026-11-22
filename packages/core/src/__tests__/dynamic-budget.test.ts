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
import { resolveRoundSubagentBudget } from "../orchestrator/dynamic-budget.ts";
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
  it("starts conservatively with 1 on simple Round 1 tasks and 2 on prior multi-flag/pentest tasks", () => {
    const simple = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(simple.maxDispatch).toBe(1);

    const multiFlag = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 4 }),
    });
    expect(multiFlag.maxDispatch).toBe(2);

    const pentest = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "pentest",
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(pentest.maxDispatch).toBe(2);

    const hardSingleEntry = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      taskDifficulty: "hard",
      taskScore: 500,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(hardSingleEntry.maxDispatch).toBe(1);

    const mediumScored = resolveRoundSubagentBudget({
      round: 1,
      baseMaxDispatch: 4,
      taskCategory: "web",
      taskDifficulty: "medium",
      taskScore: 300,
      initialServiceAssetsCount: 1,
      taskMetrics: makeBaseMetrics({ expectedFlagCount: 1 }),
    });
    expect(mediumScored.maxDispatch).toBe(1);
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
        maxRounds: 2,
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
});
