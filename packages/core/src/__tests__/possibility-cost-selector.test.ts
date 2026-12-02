import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionHandle, PiSessionOptions } from "../agent/pi-runtime.ts";
import { parseSubmission } from "../agent/parse-submission.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { SCHEMA_VERSION } from "../db/schema.ts";
import { exportProjectBundle, importProjectBundle } from "../export/project-archive.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  COST_PROFILE_WEIGHTS,
  computeChecklistCostBreakdown,
  parsePossibilityCostProfile,
} from "../graph/possibility-cost.ts";
import { newId, now } from "../ids.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { buildPlanPrompt, parsePlan, type Plan, type Planner } from "../orchestrator/planner.ts";
import { rankOpenPossibilitiesByCost } from "../orchestrator/possibility-selector.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import {
  measureTaskCostUsage,
  resolvePossibilitySelectionMode,
  resolveTaskCostBudgetUsd,
  resolveTaskTokenBudgetM,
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
import type { AgentRunRecord, PossibilityCostProfile } from "../types.ts";

let sessionQueue: Array<(options: PiSessionOptions, setText: (text: string) => void) => Promise<void>> =
  [];

vi.mock("../agent/pi-runtime.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent/pi-runtime.ts")>();
  return {
    ...actual,
    createSubagentSession: async (options: PiSessionOptions): Promise<AgentSessionHandle> => {
      const driver = sessionQueue.shift();
      const abortController = new AbortController();
      let lastText = "";
      return {
        session: {
          messages: [],
          subscribe: () => () => undefined,
          prompt: async () => {
            if (driver) {
              await driver(options, (text) => {
                lastText = text;
              });
            }
          },
        } as unknown as AgentSessionHandle["session"],
        lastText: () => lastText,
        abort: async () => {
          abortController.abort();
        },
        dispose: () => undefined,
      };
    },
    runAbortablePrompt: async (handle: AgentSessionHandle) => {
      await handle.session.prompt("");
      return handle.lastText() ?? "";
    },
    runPrompt: async (handle: AgentSessionHandle) => {
      await handle.session.prompt("");
      return handle.lastText() ?? "";
    },
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  sessionQueue = [];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createEnv() {
  const wsDir = mkdtempSync(join(tmpdir(), "suisei-cost-sel-"));
  tempDirs.push(wsDir);
  const db = new Database(":memory:");
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  const checkers = new CheckerRegistry();
  const checker = new CheckerService(graph, repos, checkers);
  const workspaces = new WorkspaceManager(wsDir);
  const orchestrator = new Orchestrator({
    graph,
    repos,
    checker,
    workspaces,
    factDedupEnabled: false,
  });
  return { db, repos, graph, checker, workspaces, orchestrator };
}

function makeUsageRun(input: {
  id?: string;
  taskId: string;
  possibilityId?: string | null;
  status?: AgentRunRecord["status"];
  factIds?: string[];
  cost?: number;
  totalTokens?: number;
  round?: number;
}): AgentRunRecord {
  const ts = now();
  return {
    id: input.id ?? newId("agent"),
    taskId: input.taskId,
    kind: "subagent",
    parentAgentId: null,
    possibilityId: input.possibilityId ?? null,
    round: input.round ?? 1,
    model: "test/model",
    status: input.status ?? "completed",
    startedAt: ts,
    finishedAt: ts,
    factIds: input.factIds ?? [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messages: [],
    tokenUsage: {
      total: {
        input: input.totalTokens ?? 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cached: 0,
        reasoning: 0,
        totalTokens: input.totalTokens ?? 0,
        cost: input.cost ?? 0,
        calls: 1,
      },
      byModel: [],
    },
  };
}

describe("possibility cost checklist parsing & weighted scoring", () => {
  it("parses full 11-field snake_case and camelCase cost_profile in parsePlan and parseSubmission", () => {
    const planJson = JSON.stringify({
      declare: [
        {
          description: "Verify direct read endpoint",
          from: ["fact_1"],
          path: "file/read",
          cost_profile: {
            expected_cost: "easy",
            scope: "single_target",
            need_bruteforce: false,
            need_heavy_analysis: false,
            estimated_turns: "few",
            preconditions_met: true,
            requires_state_mutation: false,
            requires_external_dependency: false,
            reproducibility: "high",
            direct_signal_strength: "strong",
            goal_proximity: "direct_goal",
          },
        },
      ],
      dispatch: ["@new:0"],
      reasoning: "targeted verification",
    });

    const parsedPlan = parsePlan(planJson);
    expect(parsedPlan).toBeDefined();
    expect(parsedPlan!.declare[0]!.costProfile).toEqual({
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
    });

    const subJson = JSON.stringify({
      facts: [],
      possibilities: [
        {
          from: ["fact_1"],
          description: "Run dictionary spray",
          path: "cred/brute",
          costProfile: {
            expectedCost: "medium",
            scope: "broad",
            needBruteforce: "true",
            preconditionsMet: false,
          },
        },
      ],
    });
    const parsedSub = parseSubmission(subJson);
    expect(parsedSub.possibilities[0]!.costProfile).toEqual({
      expectedCost: "middle",
      scope: "broad_scan",
      needBruteforce: true,
      preconditionsMet: false,
    });
    expect(parsePossibilityCostProfile("not-json")).toBeUndefined();
  });

  it("assigns strictly lower checklist cost to cheap direct targets than heavy brute-force scans", () => {
    const cheap: PossibilityCostProfile = {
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
    };
    const heavy: PossibilityCostProfile = {
      expectedCost: "hard",
      scope: "broad_scan",
      needBruteforce: true,
      needHeavyAnalysis: true,
      estimatedTurns: "many",
      preconditionsMet: false,
      requiresStateMutation: true,
      requiresExternalDependency: true,
      reproducibility: "low",
      directSignalStrength: "weak",
      goalProximity: "discovery",
    };

    const cheapB = computeChecklistCostBreakdown(cheap);
    const heavyB = computeChecklistCostBreakdown(heavy);

    expect(cheapB.checklistG).toBe(
      COST_PROFILE_WEIGHTS.expectedCost.easy + COST_PROFILE_WEIGHTS.reproducibility.high,
    );
    expect(cheapB.checklistHAdjustment).toBe(
      COST_PROFILE_WEIGHTS.directSignalStrengthH.strong +
        COST_PROFILE_WEIGHTS.goalProximityH.direct_goal,
    );
    expect(heavyB.checklistG).toBeGreaterThan(cheapB.checklistG + 20);
    expect(heavyB.checklistHAdjustment).toBe(0);
  });

  it("persists costProfile in SQLite v17 and preserves settings & profiles through archive export/import", () => {
    const { db, repos, graph } = createEnv();
    const versionRow = db.get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'schema_version'",
    );
    expect(Number(versionRow?.value)).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(17);

    const project = graph.createProject("Cost Test", {
      settings: {
        taskCostBudgetUsd: 1.5,
        taskTokenBudgetM: 0.75,
        possibilitySelectionMode: "programmatic_cost",
      },
    });
    const task = graph.createTask({ projectId: project.id, title: "t-1", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const profile: PossibilityCostProfile = {
      expectedCost: "easy",
      scope: "single_target",
      needBruteforce: false,
      preconditionsMet: true,
      directSignalStrength: "strong",
      goalProximity: "direct_goal",
    };
    const poss = graph.declarePossibility({
      taskId: task.id,
      description: "Check exposed debug endpoint",
      from: [origin.id],
      path: "vuln/debug",
      costProfile: profile,
    });

    const reloaded = repos.possibilities.get(poss.id);
    expect(reloaded?.costProfile).toEqual(profile);

    const bundle = exportProjectBundle({ repos, projectId: project.id });
    const importedEnv = createEnv();
    const res = importProjectBundle({
      graph: importedEnv.graph,
      repos: importedEnv.repos,
      bundle,
      conflictStrategy: "rename",
    });
    const impProj = importedEnv.graph.getProject(res.project.id)!;
    expect(impProj.settings.taskCostBudgetUsd).toBe(1.5);
    expect(impProj.settings.taskTokenBudgetM).toBe(0.75);
    expect(impProj.settings.possibilitySelectionMode).toBe("programmatic_cost");
    const impTasks = importedEnv.graph.listTasks(res.project.id);
    const impPoss = importedEnv.graph.listPossibilities(impTasks[0]!.id)[0];
    expect(impPoss?.costProfile).toEqual(profile);
  });

  it("layers cost settings and mode switching across global and project configuration", () => {
    const { repos, graph } = createEnv();
    expect(DEFAULT_RUNTIME_SETTINGS.possibilitySelectionMode).toBe("llm");
    expect(DEFAULT_RUNTIME_SETTINGS.taskCostBudgetUsd).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.taskTokenBudgetM).toBe(0);
    expect(CONCURRENCY_SETTING_KEYS).toContain("taskCostBudgetUsd");
    expect(CONCURRENCY_SETTING_KEYS).toContain("taskTokenBudgetM");
    expect(CONCURRENCY_SETTING_KEYS).toContain("possibilitySelectionMode");

    const saved = saveRuntimeSettings(repos.settings, {
      taskCostBudgetUsd: 2.5,
      taskTokenBudgetM: 1.2,
      possibilitySelectionMode: "programmatic_cost",
    });
    expect(loadRuntimeSettings(repos.settings).possibilitySelectionMode).toBe("programmatic_cost");
    expect(() => saveRuntimeSettings(repos.settings, { taskCostBudgetUsd: -0.1 })).toThrow(
      /taskCostBudgetUsd/,
    );
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        possibilitySelectionMode: "invalid" as unknown as "llm",
      }),
    ).toThrow(/possibilitySelectionMode/);

    const exported = exportConcurrencyConfig(saved);
    expect(exported.concurrency.taskCostBudgetUsd).toBe(2.5);
    expect(exported.concurrency.taskTokenBudgetM).toBe(1.2);
    expect(exported.concurrency.possibilitySelectionMode).toBe("programmatic_cost");
    const importedPatch = parseConcurrencyConfigImport({
      concurrency: { possibilitySelectionMode: "llm", taskCostBudgetUsd: 5 },
    });
    expect(importedPatch.possibilitySelectionMode).toBe("llm");

    expect(resolveTaskCostBudgetUsd(saved, { taskCostBudgetUsd: null })).toBe(2.5);
    expect(resolveTaskCostBudgetUsd(saved, { taskCostBudgetUsd: 0 })).toBe(0);
    expect(resolveTaskTokenBudgetM(saved, { taskTokenBudgetM: 0.4 })).toBe(0.4);
    expect(resolvePossibilitySelectionMode(saved, { possibilitySelectionMode: null })).toBe(
      "programmatic_cost",
    );
    expect(resolvePossibilitySelectionMode(saved, { possibilitySelectionMode: "llm" })).toBe("llm");

    const p = graph.createProject("Layer Clear", {
      settings: {
        possibilitySelectionMode: "llm",
        taskCostBudgetUsd: 1.0,
      },
    });
    const cleared = graph.updateProject(p.id, {
      settings: { possibilitySelectionMode: null, taskCostBudgetUsd: null },
    });
    expect(cleared.settings.possibilitySelectionMode).toBeUndefined();
    expect(cleared.settings.taskCostBudgetUsd).toBeUndefined();
  });
});

describe("Weighted A* ranking, retry penalty, and saturation unfreeze", () => {
  it("applies quadratic retry penalty & saturates repeated negative (asset, family), then unfreezes on new positive Fact", () => {
    const { repos, graph } = createEnv();
    const project = graph.createProject("AStar Sat");
    const task = graph.createTask({ projectId: project.id, title: "sat", origin: "http://web-a" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const asset = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "url",
      name: "http://web-a",
      meta: {},
      state: "alive",
    });
    const reconFact = graph.addFact({
      taskId: task.id,
      content: "Web portal identified on /login",
      path: "recon/web",
      assetId: asset.id,
      origin: "agent",
    })!;

    // Simulate 3 concluded attempts on `(asset, auth)` that produced only `negative/auth`.
    for (let i = 1; i <= 3; i++) {
      const pOld = graph.declarePossibility({
        taskId: task.id,
        description: `Auth brute attempt #${i}`,
        from: [reconFact.id],
        path: "auth/login",
      });
      const negFact = graph.addFact({
        taskId: task.id,
        content: `Auth brute #${i} returned 401`,
        path: "negative/auth",
        assetId: asset.id,
        origin: "agent",
      })!;
      repos.possibilities.claim(pOld.id, `ag_old_${i}`, now());
      repos.possibilities.conclude(pOld.id, { factId: negFact.id }, now());
    }

    // Even if LLM optimistically calls another `auth/login` candidate "easy", saturation freezes it!
    const retryAuth = graph.declarePossibility({
      taskId: task.id,
      description: "Retry login with tweaked header",
      from: [reconFact.id],
      path: "auth/login",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        preconditionsMet: true,
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });
    // Orthogonal untried `file` family gets prioritized cleanly ahead of saturated `auth`.
    const freshFile = graph.declarePossibility({
      taskId: task.id,
      description: "Inspect static backup & upload paths",
      from: [origin.id],
      path: "file/upload",
      costProfile: {
        expectedCost: "middle",
        scope: "single_target",
        preconditionsMet: true,
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });

    const beforeUnfreeze = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });
    expect(beforeUnfreeze.orderedIds[0]).toBe(freshFile.id);
    const satRow = beforeUnfreeze.ranked.find((r) => r.possibilityId === retryAuth.id)!;
    expect(satRow.failureCount).toBe(3);
    expect(satRow.saturated).toBe(true);
    expect(satRow.unfrozenByNewFact).toBe(false);
    expect(satRow.gRetry).toBe(2 * 3 * 3);

    // Now a brand-new positive Fact arrives AFTER the last failure; a new `auth` candidate citing it unfreezes!
    const leakedCred = graph.addFact({
      taskId: task.id,
      content: "Discovered backup config credential user:sup3rs3cr3t",
      path: "cred/backup",
      assetId: asset.id,
      origin: "agent",
    })!;
    const unfrozenAuth = graph.declarePossibility({
      taskId: task.id,
      description: "Login with leaked credential",
      from: [leakedCred.id],
      path: "auth/login",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        preconditionsMet: true,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      },
    });

    const afterUnfreeze = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });
    const unfrozenRow = afterUnfreeze.ranked.find((r) => r.possibilityId === unfrozenAuth.id)!;
    expect(unfrozenRow.saturated).toBe(false);
    expect(unfrozenRow.unfrozenByNewFact).toBe(true);
    // Still carries quadratic retry penalty vs freshFile, or ranks ahead of still-frozen `retryAuth`:
    expect(afterUnfreeze.orderedIds.indexOf(unfrozenAuth.id)).toBeLessThan(
      afterUnfreeze.orderedIds.indexOf(retryAuth.id),
    );
  });
});

describe("TaskRunner mode switch (llm vs programmatic_cost) and Task Cost/Token budget", () => {
  it("preserves exact LLM dispatch in 'llm' mode while selecting min-cost and retaining open pool in 'programmatic_cost' mode", async () => {
    const runModeTest = async (mode: "llm" | "programmatic_cost") => {
      const env = createEnv();
      const project = env.graph.createProject(`Mode ${mode}`, {
        settings: { possibilitySelectionMode: mode },
      });
      const task = env.graph.createTask({
        projectId: project.id,
        title: `t-${mode}`,
        origin: "http://target",
        goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
      });
      const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      const dispatchedOrder: string[] = [];
      let roundNum = 0;

      const planner: Planner = {
        plan: async (input): Promise<Plan> => {
          roundNum += 1;
          expect(input.possibilitySelectionMode).toBe(mode);
          if (roundNum === 1) {
            return {
              declare: [
                {
                  description: "Heavy blind brute-force wordlist scan",
                  from: [origin.id],
                  path: "brute/dirs",
                  costProfile: {
                    expectedCost: "hard",
                    scope: "broad_scan",
                    needBruteforce: true,
                    estimatedTurns: "many",
                    preconditionsMet: false,
                    reproducibility: "low",
                    directSignalStrength: "weak",
                    goalProximity: "discovery",
                  },
                },
                {
                  description: "Targeted single-endpoint CVE check",
                  from: [origin.id],
                  path: "vuln/direct",
                  costProfile: {
                    expectedCost: "easy",
                    scope: "single_target",
                    needBruteforce: false,
                    estimatedTurns: "few",
                    preconditionsMet: true,
                    reproducibility: "high",
                    directSignalStrength: "strong",
                    goalProximity: "direct_goal",
                  },
                },
              ],
              // Planner intentionally asks to dispatch `@new:0` (the expensive one) first:
              dispatch: ["@new:0"],
              reasoning: "LLM picked brute first",
            };
          }
          if (roundNum === 2) {
            return {
              declare: [
                {
                  description: "Inspect configuration metadata endpoint",
                  from: [origin.id],
                  path: "recon/config",
                  costProfile: {
                    expectedCost: "middle",
                    scope: "single_target",
                    needBruteforce: false,
                    estimatedTurns: "moderate",
                    preconditionsMet: true,
                    directSignalStrength: "medium",
                    goalProximity: "pivot",
                  },
                },
              ],
              dispatch: ["@new:0"],
              reasoning: "round 2 recon",
            };
          }
          return { declare: [], dispatch: [], reasoning: "drain open pool in round 3" };
        },
      };

      const dispatchSpy = vi
        .spyOn(env.orchestrator, "dispatch")
        .mockImplementation(async ({ possibility }) => {
          dispatchedOrder.push(possibility.path);
          const f = env.graph.addFact({
            taskId: task.id,
            content: `Checked ${possibility.path}`,
            path: possibility.path === "vuln/direct" ? "vuln/confirmed" : `res/${possibility.path}`,
            origin: "agent",
          })!;
          env.repos.possibilities.claim(possibility.id, "mock_ag", now());
          env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
          return {
            agentKey: "mock_ag",
            possibilityId: possibility.id,
            committed: [f],
            newPossibilities: [],
            claimedGoalIds: [],
          };
        });

      const runner = new TaskRunner({
        graph: env.graph,
        repos: env.repos,
        checker: env.checker,
        orchestrator: env.orchestrator,
        planner,
        maxRounds: 3,
        maxDispatchPerRound: 1,
        resolvePossibilitySelectionMode: () => mode,
      });

      await runner.run(task.id);
      dispatchSpy.mockRestore();
      return { dispatchedOrder, possibilities: env.graph.listPossibilities(task.id) };
    };

    const llmRes = await runModeTest("llm");
    // In `llm` mode: Round 1 dispatches `brute/dirs`; Round 2 supersedes unclaimed `vuln/direct` and runs `recon/config`.
    expect(llmRes.dispatchedOrder).toEqual(["brute/dirs", "recon/config"]);
    expect(llmRes.possibilities.find((p) => p.path === "vuln/direct")?.supersededAt).not.toBeNull();

    const astarRes = await runModeTest("programmatic_cost");
    // In `programmatic_cost` mode: Round 1 overrides to `vuln/direct` first, keeps `brute/dirs` unsuperseded,
    // Round 2 runs `recon/config` (middle) ahead of `brute/dirs`, and Round 3 drains remaining `brute/dirs`.
    expect(astarRes.dispatchedOrder).toEqual(["vuln/direct", "recon/config", "brute/dirs"]);
    expect(astarRes.possibilities.find((p) => p.path === "brute/dirs")?.supersededAt).toBeNull();
  });

  it("stops Task cleanly with costBudgetExhausted when cumulative USD cost or token budget is exceeded", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Cost Cap", {
      settings: {
        taskCostBudgetUsd: 0.5,
        taskTokenBudgetM: 0.2,
      },
    });
    const task = env.graph.createTask({
      projectId: project.id,
      title: "cap-1",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    let plannerCalls = 0;
    const planner: Planner = {
      plan: async (): Promise<Plan> => {
        plannerCalls += 1;
        return {
          declare: [{ description: `Step ${plannerCalls}`, from: [origin.id], path: `recon/${plannerCalls}` }],
          dispatch: ["@new:0"],
          reasoning: "keep going",
        };
      },
    };

    vi.spyOn(env.orchestrator, "dispatch").mockImplementation(async ({ possibility }) => {
      // Simulate expensive run crossing the $0.50 cap on round 1.
      env.repos.agentRuns.create(
        makeUsageRun({
          taskId: task.id,
          possibilityId: possibility.id,
          cost: 0.65,
          totalTokens: 50_000,
        }),
      );
      const f = env.graph.addFact({
        taskId: task.id,
        content: `Output ${possibility.path}`,
        path: possibility.path,
        origin: "agent",
      })!;
      env.repos.possibilities.claim(possibility.id, "ag_cost", now());
      env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
      return {
        agentKey: "ag_cost",
        possibilityId: possibility.id,
        committed: [f],
        newPossibilities: [],
        claimedGoalIds: [],
      };
    });

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxRounds: 5,
      maxDispatchPerRound: 1,
      resolveCostBudgetUsd: () => 0.5,
      resolveTokenBudgetM: () => 1.0,
    });

    const summary = await runner.run(task.id);
    expect(summary.costBudgetExhausted).toBe(true);
    expect(summary.costBudgetReason).toContain("USD $0.6500 / $0.5000");
    expect(summary.timeBudgetExhausted).toBeUndefined();
    expect(summary.maxRoundsExhausted).toBeUndefined();
    expect(plannerCalls).toBe(1);

    // Also test token-only fallback cap when reported cost is $0.
    const taskTok = env.graph.createTask({
      projectId: project.id,
      title: "cap-tok",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    env.repos.agentRuns.create(
      makeUsageRun({
        taskId: taskTok.id,
        cost: 0,
        totalTokens: 250_000,
      }),
    );
    expect(measureTaskCostUsage(env.repos, taskTok.id).totalTokensM).toBeCloseTo(0.25, 5);
    const tokSummary = await runner.run(taskTok.id, {
      costBudgetUsd: 0,
      tokenBudgetM: 0.2,
    });
    expect(tokSummary.costBudgetExhausted).toBe(true);
    expect(tokSummary.costBudgetReason).toContain("Token 0.250M / 0.200M");
    expect(tokSummary.rounds).toBe(0);
  });

  it("buildPlanPrompt stays domain-agnostic and clarifies mode-specific instructions", () => {
    const llmPrompt = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "c1",
      goals: [],
      facts: [],
      possibilities: [],
      possibilitySelectionMode: "llm",
    });
    expect(llmPrompt).toContain("按优先级选 <=3 个立即派发");
    expect(llmPrompt).toContain("cost_profile");

    const astarPrompt = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "c1",
      goals: [],
      facts: [],
      possibilities: [],
      possibilitySelectionMode: "programmatic_cost",
    });
    expect(astarPrompt).toContain("程序化 A* 最小 Cost 调度");
    expect(astarPrompt).toContain("expected_cost");
    expect(astarPrompt).toContain("need_bruteforce");
  });
});
