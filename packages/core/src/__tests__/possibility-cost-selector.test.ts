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
    expect(impProj.settings.hardCostBudgetUsd).toBe(1.5);
    expect(impProj.settings.hardTokenBudgetM).toBe(0.75);
    expect(impProj.settings.possibilitySelectionMode).toBe("programmatic_cost");
    const impTasks = importedEnv.graph.listTasks(res.project.id);
    const impPoss = importedEnv.graph.listPossibilities(impTasks[0]!.id)[0];
    expect(impPoss?.costProfile).toEqual(profile);
  });

  it("layers cost settings and mode switching across global and project configuration", () => {
    const { repos, graph } = createEnv();
    expect(DEFAULT_RUNTIME_SETTINGS.possibilitySelectionMode).toBe("llm");
    expect(DEFAULT_RUNTIME_SETTINGS.softCostBudgetUsd).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.hardCostBudgetUsd).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.softTokenBudgetM).toBe(0);
    expect(DEFAULT_RUNTIME_SETTINGS.hardTokenBudgetM).toBe(0);
    expect(CONCURRENCY_SETTING_KEYS).toContain("softCostBudgetUsd");
    expect(CONCURRENCY_SETTING_KEYS).toContain("hardCostBudgetUsd");
    expect(CONCURRENCY_SETTING_KEYS).toContain("softTokenBudgetM");
    expect(CONCURRENCY_SETTING_KEYS).toContain("hardTokenBudgetM");
    expect(CONCURRENCY_SETTING_KEYS).toContain("possibilitySelectionMode");

    const saved = saveRuntimeSettings(repos.settings, {
      softCostBudgetUsd: 1.0,
      hardCostBudgetUsd: 2.5,
      softTokenBudgetM: 0.5,
      hardTokenBudgetM: 1.2,
      possibilitySelectionMode: "programmatic_cost",
    });
    expect(loadRuntimeSettings(repos.settings).possibilitySelectionMode).toBe("programmatic_cost");
    expect(() => saveRuntimeSettings(repos.settings, { hardCostBudgetUsd: -0.1 })).toThrow(
      /hardCostBudgetUsd/,
    );
    expect(() =>
      saveRuntimeSettings(repos.settings, {
        possibilitySelectionMode: "invalid" as unknown as "llm",
      }),
    ).toThrow(/possibilitySelectionMode/);

    const exported = exportConcurrencyConfig(saved);
    expect(exported.concurrency.softCostBudgetUsd).toBe(1.0);
    expect(exported.concurrency.hardCostBudgetUsd).toBe(2.5);
    expect(exported.concurrency.softTokenBudgetM).toBe(0.5);
    expect(exported.concurrency.hardTokenBudgetM).toBe(1.2);
    expect(exported.concurrency.possibilitySelectionMode).toBe("programmatic_cost");
    const importedPatch = parseConcurrencyConfigImport({
      concurrency: { possibilitySelectionMode: "llm", hardCostBudgetUsd: 5 },
    });
    expect(importedPatch.possibilitySelectionMode).toBe("llm");

    expect(resolveTaskCostBudgetUsd(saved, { hardCostBudgetUsd: null })).toBe(2.5);
    expect(resolveTaskCostBudgetUsd(saved, { hardCostBudgetUsd: 0 })).toBe(0);
    expect(resolveTaskTokenBudgetM(saved, { hardTokenBudgetM: 0.4 })).toBe(0.4);
    expect(resolvePossibilitySelectionMode(saved, { possibilitySelectionMode: null })).toBe(
      "programmatic_cost",
    );
    expect(resolvePossibilitySelectionMode(saved, { possibilitySelectionMode: "llm" })).toBe("llm");

    const p = graph.createProject("Layer Clear", {
      settings: {
        possibilitySelectionMode: "llm",
        hardCostBudgetUsd: 1.0,
      },
    });
    const cleared = graph.updateProject(p.id, {
      settings: { possibilitySelectionMode: null, hardCostBudgetUsd: null },
    });
    expect(cleared.settings.possibilitySelectionMode).toBeUndefined();
    expect(cleared.settings.hardCostBudgetUsd).toBeUndefined();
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

  it("strictly defers preconditionsMet=false behind all ready candidates regardless of direct signal strength", () => {
    const { graph } = createEnv();
    const project = graph.createProject("Precond Gate");
    const task = graph.createTask({ projectId: project.id, title: "gate", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const unreadyGoal = graph.declarePossibility({
      taskId: task.id,
      description: "Read admin flag after compromise",
      from: [origin.id],
      path: "post/admin-flag",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        estimatedTurns: "few",
        preconditionsMet: false,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      },
    });
    const heavyRecon = graph.declarePossibility({
      taskId: task.id,
      description: "Audit plugin source routes",
      from: [origin.id],
      path: "recon/source-audit",
      costProfile: {
        expectedCost: "middle",
        scope: "multi_step",
        needHeavyAnalysis: true,
        estimatedTurns: "moderate",
        preconditionsMet: true,
        directSignalStrength: "weak",
        goalProximity: "discovery",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });

    expect(ranked.orderedIds).toEqual([heavyRecon.id, unreadyGoal.id]);
    expect(ranked.readyOrderedIds).toEqual([heavyRecon.id]);
    expect(ranked.ranked.find((r) => r.possibilityId === unreadyGoal.id)?.preconditionsUnmet).toBe(
      true,
    );
  });

  it("treats harvest/ fallbacks as direct_goal, separates strong heuristics without 0-clamping, and scales ancestor tokens across 1M-4M range", () => {
    const { repos, graph } = createEnv();
    const project = graph.createProject("Cost Calibration");
    const task = graph.createTask({ projectId: project.id, title: "cal", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    // Two ancestor branches: light (1.0M tokens) vs heavy (4.5M tokens) when USD cost is 0.
    const pLightAnc = graph.declarePossibility({
      taskId: task.id,
      description: "Light recon branch",
      from: [origin.id],
      path: "recon/light",
    });
    const fLight = graph.addFact({
      taskId: task.id,
      content: "Captured direct command primitive",
      path: "exploit/rce",
      origin: "agent",
    })!;
    repos.possibilities.claim(pLightAnc.id, "ag_light", now());
    repos.possibilities.conclude(pLightAnc.id, { factId: fLight.id }, now());
    repos.agentRuns.create({
      id: "ag_light",
      taskId: task.id,
      kind: "subagent",
      possibilityId: pLightAnc.id,
      status: "completed",
      startedAt: now(),
      tokenUsage: {
        total: {
          input: 900_000,
          output: 100_000,
          cacheRead: 0,
          cacheWrite: 0,
          cached: 0,
          reasoning: 0,
          totalTokens: 1_000_000,
          cost: 0,
          calls: 1,
        },
        byModel: [],
      },
    });

    const pHeavyAnc = graph.declarePossibility({
      taskId: task.id,
      description: "Heavy multi-turn branch",
      from: [origin.id],
      path: "recon/heavy",
    });
    const fHeavy = graph.addFact({
      taskId: task.id,
      content: "Discovered secondary SSRF surface",
      path: "vuln/ssrf",
      origin: "agent",
    })!;
    repos.possibilities.claim(pHeavyAnc.id, "ag_heavy", now());
    repos.possibilities.conclude(pHeavyAnc.id, { factId: fHeavy.id }, now());
    repos.agentRuns.create({
      id: "ag_heavy",
      taskId: task.id,
      kind: "subagent",
      possibilityId: pHeavyAnc.id,
      status: "completed",
      startedAt: now(),
      tokenUsage: {
        total: {
          input: 4_000_000,
          output: 500_000,
          cacheRead: 0,
          cacheWrite: 0,
          cached: 0,
          reasoning: 0,
          totalTokens: 4_500_000,
          cost: 0,
          calls: 1,
        },
        byModel: [],
      },
    });

    // harvest/exec without costProfile uses fallback; must classify as easy/few/direct_goal and outrank heavy SSRF.
    const harvestPos = graph.declarePossibility({
      taskId: task.id,
      description: "Harvest flag via command primitive",
      from: [fLight.id],
      path: "harvest/exec",
    });
    const heavyPivot = graph.declarePossibility({
      taskId: task.id,
      description: "Exploit SSRF pivot",
      from: [fHeavy.id],
      path: "lateral/ssrf",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needBruteforce: false,
        estimatedTurns: "few",
        preconditionsMet: true,
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });
    const strongDirect = graph.declarePossibility({
      taskId: task.id,
      description: "Audit source exploit directly",
      from: [fLight.id],
      path: "exploit/direct",
      costProfile: {
        expectedCost: "easy",
        scope: "single_target",
        needHeavyAnalysis: true,
        estimatedTurns: "few",
        preconditionsMet: true,
        reproducibility: "high",
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
      agentRuns: repos.agentRuns.listByTask(task.id),
    });

    const harvestRow = ranked.ranked.find((r) => r.possibilityId === harvestPos.id)!;
    const heavyRow = ranked.ranked.find((r) => r.possibilityId === heavyPivot.id)!;
    const strongRow = ranked.ranked.find((r) => r.possibilityId === strongDirect.id)!;

    expect(harvestRow.normalizedProfile.expectedCost).toBe("easy");
    expect(harvestRow.normalizedProfile.goalProximity).toBe("direct_goal");
    expect(strongRow.h).toBeGreaterThan(0);
    expect(strongRow.h).toBeLessThan(heavyRow.h);
    expect(harvestRow.gAncestors).toBeLessThan(heavyRow.gAncestors);
    expect(ranked.orderedIds.indexOf(harvestPos.id)).toBeLessThan(
      ranked.orderedIds.indexOf(heavyPivot.id),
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

  it("defers preconditionsMet=false out of same-round concurrent slots and unlocks when re-declared ready", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Gate Unlock", {
      settings: { possibilitySelectionMode: "programmatic_cost" },
    });
    const task = env.graph.createTask({
      projectId: project.id,
      title: "t-gate",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const dispatchedByRound: Array<{ round: number; path: string }> = [];
    let roundNum = 0;

    const planner: Planner = {
      plan: async (): Promise<Plan> => {
        roundNum += 1;
        if (roundNum === 1) {
          return {
            declare: [
              {
                description: "Enumerate target application endpoints",
                from: [origin.id],
                path: "recon/endpoints",
                costProfile: {
                  expectedCost: "easy",
                  scope: "single_target",
                  preconditionsMet: true,
                  directSignalStrength: "medium",
                  goalProximity: "pivot",
                },
              },
              {
                description: "Read admin flag after admin session",
                from: [origin.id],
                path: "post/admin-flag",
                costProfile: {
                  expectedCost: "easy",
                  scope: "single_target",
                  preconditionsMet: false,
                  reproducibility: "high",
                  directSignalStrength: "strong",
                  goalProximity: "direct_goal",
                },
              },
            ],
            dispatch: [],
            reasoning: "recon first, defer post/admin-flag via preconditions_met=false",
          };
        }
        return {
          declare: [
            {
              description: "Read admin flag after admin session",
              from: [origin.id],
              path: "post/admin-flag",
              costProfile: {
                expectedCost: "easy",
                scope: "single_target",
                preconditionsMet: true,
                reproducibility: "high",
                directSignalStrength: "strong",
                goalProximity: "direct_goal",
              },
            },
          ],
          dispatch: [],
          reasoning: "preconditions now satisfied",
        };
      },
    };

    vi.spyOn(env.orchestrator, "dispatch").mockImplementation(async ({ possibility, round }) => {
      dispatchedByRound.push({ round, path: possibility.path });
      const f = env.graph.addFact({
        taskId: task.id,
        content: `Result ${possibility.path}`,
        path: possibility.path === "post/admin-flag" ? "goal/flag" : "cred/admin",
        origin: "agent",
      })!;
      env.repos.possibilities.claim(possibility.id, `ag_r${round}`, now());
      env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
      return {
        agentKey: `ag_r${round}`,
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
      maxRounds: 2,
      maxDispatchPerRound: 3,
      resolvePossibilitySelectionMode: () => "programmatic_cost",
    });

    await runner.run(task.id);
    // Even with maxDispatchPerRound=3, Round 1 dispatches ONLY `recon/endpoints` and keeps `post/admin-flag` deferred.
    expect(dispatchedByRound).toEqual([
      { round: 1, path: "recon/endpoints" },
      { round: 2, path: "post/admin-flag" },
    ]);
    const unlockedPoss = env.graph.listPossibilities(task.id).find((p) => p.path === "post/admin-flag");
    expect(unlockedPoss?.costProfile?.preconditionsMet).toBe(true);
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

  it("folds background task duration into task cost budget and A* ancestor sunk cost", () => {
    const env = createEnv();
    const project = env.graph.createProject("BG Cost");
    const task = env.graph.createTask({ projectId: project.id, title: "bg-cost", origin: "http://target" });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const recon = env.graph.declarePossibility({
      taskId: task.id,
      description: "Run initial scan",
      from: [origin.id],
      path: "recon/fuzz",
    });
    const f1 = env.graph.addFact({
      taskId: task.id,
      content: "Discovered /admin",
      path: "recon/endpoint",
      origin: "agent",
    })!;
    env.repos.possibilities.claim(recon.id, "ag_1", now());
    env.repos.possibilities.conclude(recon.id, { factId: f1.id }, now());

    const nextStep = env.graph.declarePossibility({
      taskId: task.id,
      description: "Probe /admin",
      from: [f1.id],
      path: "vuln/admin",
    });

    const bgRecords = [
      {
        id: "bg_fuzz_1",
        kind: "agent" as const,
        possibilityId: recon.id,
        createdByAgentKey: "ag_1",
        startedAtMs: 1_000,
        endedAtMs: 121_000, // 120s fuzz job = +$0.012 USD & +180,000 equiv tokens
      },
    ];

    const usage = measureTaskCostUsage(env.repos, task.id, { backgroundTasks: bgRecords });
    expect(usage.backgroundTaskCount).toBe(1);
    expect(usage.backgroundTaskDurationMs).toBe(120_000);
    expect(usage.backgroundTaskEquivalentTokens).toBe(180_000);
    expect(usage.totalTokens).toBe(180_000);
    expect(usage.totalCostUsd).toBeCloseTo(0.012, 6);

    const withoutBg = rankOpenPossibilitiesByCost({
      possibilities: env.graph.listPossibilities(task.id),
      facts: env.graph.listFacts(task.id),
      goals: env.graph.listGoals(task.id),
    });
    const withBg = rankOpenPossibilitiesByCost({
      possibilities: env.graph.listPossibilities(task.id),
      facts: env.graph.listFacts(task.id),
      goals: env.graph.listGoals(task.id),
      backgroundTasks: bgRecords,
    });
    const rowNoBg = withoutBg.ranked.find((r) => r.possibilityId === nextStep.id)!;
    const rowWithBg = withBg.ranked.find((r) => r.possibilityId === nextStep.id)!;
    expect(rowWithBg.ancestorBackgroundDurationMs).toBe(120_000);
    expect(rowWithBg.gAncestors).toBeGreaterThan(rowNoBg.gAncestors);
  });

  it("runs startup asset/CVE scan non-blocking and exposes it in Planner backgroundTasks", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Startup Task Async");
    const task = env.graph.createTask({
      projectId: project.id,
      title: "startup-async",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });

    let plannerStartedAt = 0;
    let startupFinishedAt = 0;
    let plannerSawBgTasks: unknown[] | undefined;

    const syncSpy = vi.spyOn(env.orchestrator, "syncAssetIntel").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 120));
      startupFinishedAt = Date.now();
      return 2;
    });

    const planner: Planner = {
      plan: async (input): Promise<Plan> => {
        plannerStartedAt = Date.now();
        plannerSawBgTasks = input.backgroundTasks;
        return { declare: [], dispatch: [], reasoning: "done" };
      },
    };

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxRounds: 1,
      maxDispatchPerRound: 1,
    });

    await runner.run(task.id);
    // Planner must start BEFORE the 120ms startup asset/CVE scan finishes!
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(plannerStartedAt).toBeGreaterThan(0);
    expect(startupFinishedAt === 0 || plannerStartedAt < startupFinishedAt).toBe(true);
    expect(plannerSawBgTasks?.length).toBeGreaterThanOrEqual(1);
    expect((plannerSawBgTasks?.[0] as { kind?: string; label?: string })?.kind).toBe("startup");
  });

  it("steers all active agents on startup task completion, but only the creator agent on agent task completion", () => {
    const env = createEnv();
    const project = env.graph.createProject("BG Notify Scope");
    const task = env.graph.createTask({ projectId: project.id, title: "notify", origin: "http://t" });

    const steers: Record<string, string[]> = { ag_1: [], ag_2: [] };
    const activeMap = new Map<
      string,
      {
        agentKey: string;
        controller: AbortController;
        steer: (text: string) => Promise<void>;
      }
    >([
      [
        "ag_1",
        {
          agentKey: "ag_1",
          controller: new AbortController(),
          steer: async (text) => {
            steers["ag_1"]!.push(text);
          },
        },
      ],
      [
        "ag_2",
        {
          agentKey: "ag_2",
          controller: new AbortController(),
          steer: async (text) => {
            steers["ag_2"]!.push(text);
          },
        },
      ],
    ]);
    const internal = env.orchestrator as unknown as {
      activeByTask: Map<string, typeof activeMap>;
      notifyBackgroundTaskCompleted: (
        taskId: string,
        summary: {
          id: string;
          taskId: string;
          kind: "startup" | "agent";
          status: "completed";
          label?: string;
          command: string;
          pid: number | null;
          alive: boolean;
          exitCode: number | null;
          signal: string | null;
          logPath: string;
          startedAtMs: number;
          endedAtMs: number;
          durationMs: number;
          costUsd: number;
          equivalentTokens: number;
          createdByAgentKey?: string;
        },
      ) => void;
    };
    internal.activeByTask.set(task.id, activeMap);

    internal.notifyBackgroundTaskCompleted(task.id, {
      id: "startup_1",
      taskId: task.id,
      kind: "startup",
      status: "completed",
      label: "asset-intel-scan",
      command: "startup",
      pid: null,
      alive: false,
      exitCode: 0,
      signal: null,
      logPath: "/tmp/startup_1.log",
      startedAtMs: 0,
      endedAtMs: 1000,
      durationMs: 1000,
      costUsd: 0.0001,
      equivalentTokens: 1500,
    });
    expect(steers["ag_1"]).toHaveLength(1);
    expect(steers["ag_2"]).toHaveLength(1);

    internal.notifyBackgroundTaskCompleted(task.id, {
      id: "bg_fuzz_1",
      taskId: task.id,
      kind: "agent",
      status: "completed",
      label: "ffuf-api",
      command: "ffuf",
      pid: 123,
      alive: false,
      exitCode: 0,
      signal: null,
      logPath: "/tmp/bg_fuzz_1.log",
      startedAtMs: 0,
      endedAtMs: 5000,
      durationMs: 5000,
      costUsd: 0.0005,
      equivalentTokens: 7500,
      createdByAgentKey: "ag_1",
    });
    expect(steers["ag_1"]).toHaveLength(2);
    expect(steers["ag_2"]).toHaveLength(1);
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

    const withInFlightPrompt = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "c1",
      goals: [],
      facts: [],
      possibilities: [
        {
          id: "pos_running_1",
          taskId: "t1",
          description: "ongoing probe",
          creator: "main-agent",
          owner: "ag_running",
          claimedAt: new Date().toISOString(),
          lastSeenAt: null,
          toFactId: null,
          toGoalId: null,
          path: "recon/api",
          createdAt: new Date().toISOString(),
          concludedAt: null,
          supersededAt: null,
          seq: 1,
        },
      ],
    });
    expect(withInFlightPrompt).toContain("当前并行探索中方向");
    expect(withInFlightPrompt).toContain("pos_runn");
  });

  it("dispatches replacement subagent immediately when one finishes without waiting for slow siblings and stops at maxSubagents", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Sliding Window");
    const task = env.graph.createTask({
      projectId: project.id,
      title: "sliding-window",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const pSlow = env.graph.declarePossibility({
      taskId: task.id,
      description: "Slow deep scan",
      from: [origin.id],
      path: "recon/slow",
    });
    const pFast = env.graph.declarePossibility({
      taskId: task.id,
      description: "Fast check",
      from: [origin.id],
      path: "recon/fast",
    });

    const events: string[] = [];
    let plannerCalls = 0;
    const planner: Planner = {
      plan: async (input): Promise<Plan> => {
        plannerCalls += 1;
        if (plannerCalls === 1) {
          return {
            declare: [],
            dispatch: [pFast.id, pSlow.id],
            reasoning: "initial batch",
          };
        }
        return {
          declare: [
            {
              description: `Follow-up ${plannerCalls}`,
              from: [origin.id],
              path: `exploit/step-${plannerCalls}`,
            },
          ],
          dispatch: ["@new:0"],
          reasoning: "replenish freed slot immediately",
        };
      },
    };

    env.orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string; path: string } }) => {
      events.push(`start:${possibility.path}`);
      env.repos.possibilities.claim(possibility.id, `ag_${possibility.path}`, now());
      if (possibility.path === "recon/slow") {
        await new Promise((r) => setTimeout(r, 150));
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
      const f = env.graph.addFact({
        taskId: task.id,
        content: `done ${possibility.path}`,
        path: possibility.path,
        origin: "agent",
      })!;
      env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
      events.push(`end:${possibility.path}`);
      return {
        agentKey: `ag_${possibility.path}`,
        possibilityId: possibility.id,
        committed: [f],
        newPossibilities: [],
        claimedGoalIds: [],
      };
    }) as typeof env.orchestrator.dispatch;

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxSubagents: 3,
      maxDispatchPerRound: 2,
      watchdogIntervalMs: 0,
    });

    const summary = await runner.run(task.id);
    expect(summary.subagentsDispatched).toBe(3);
    expect(summary.maxSubagents).toBe(3);
    expect(summary.maxSubagentsExhausted).toBe(true);
    expect(events).toContain("start:exploit/step-2");
    // Step 2 started right after recon/fast finished and strictly BEFORE recon/slow finished!
    expect(events.indexOf("end:recon/fast")).toBeLessThan(events.indexOf("start:exploit/step-2"));
    expect(events.indexOf("start:exploit/step-2")).toBeLessThan(events.indexOf("end:recon/slow"));
  });

  it("waits for running in-flight subagent when temporary planner yields zero candidates instead of stopping prematurely", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Wait On Empty");
    const task = env.graph.createTask({
      projectId: project.id,
      title: "wait-on-empty-replenish",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const pFast = env.graph.declarePossibility({
      taskId: task.id,
      description: "Fast scout",
      from: [origin.id],
      path: "recon/fast",
    });
    const pSlow = env.graph.declarePossibility({
      taskId: task.id,
      description: "Slow deep scout",
      from: [origin.id],
      path: "recon/slow",
    });

    let plannerCalls = 0;
    const planner: Planner = {
      plan: async (input): Promise<Plan> => {
        plannerCalls += 1;
        if (plannerCalls === 1) {
          return { declare: [], dispatch: [pFast.id, pSlow.id], reasoning: "start both" };
        }
        if (input.facts.some((f) => f.path === "exploit/done")) {
          return { declare: [], dispatch: [], reasoning: "finished" };
        }
        const unlocked = input.facts.find((f) => f.path === "recon/unlocked");
        if (!unlocked) {
          // Called immediately when recon/fast finishes while recon/slow is still in-flight!
          return { declare: [], dispatch: [], reasoning: "wait for slow scout" };
        }
        return {
          declare: [{ description: "Second step", from: [unlocked.id], path: "exploit/second" }],
          dispatch: ["@new:0"],
          reasoning: "proceed with unlocked fact",
        };
      },
    };

    const dispatched: string[] = [];
    env.orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string; path: string } }) => {
      dispatched.push(possibility.path);
      env.repos.possibilities.claim(possibility.id, `ag_${possibility.path}`, now());
      await new Promise((r) => setTimeout(r, possibility.path === "recon/slow" ? 80 : 10));
      const f = env.graph.addFact({
        taskId: task.id,
        content: possibility.path === "recon/slow" ? "unlocked secret" : possibility.path === "exploit/second" ? "exploit done" : "fast nothing",
        path: possibility.path === "recon/slow" ? "recon/unlocked" : possibility.path === "exploit/second" ? "exploit/done" : "recon/fast",
        origin: "agent",
      })!;
      env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
      return {
        agentKey: `ag_${possibility.path}`,
        possibilityId: possibility.id,
        committed: [f],
        newPossibilities: [],
        claimedGoalIds: [],
      };
    }) as typeof env.orchestrator.dispatch;

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxSubagents: 5,
      maxDispatchPerRound: 2,
      watchdogIntervalMs: 0,
    });

    const summary = await runner.run(task.id);
    expect(dispatched).toEqual(["recon/fast", "recon/slow", "exploit/second"]);
    expect(plannerCalls).toBeGreaterThanOrEqual(3);
    expect(summary.subagentsDispatched).toBe(3);
    expect(summary.factsAdded).toBe(3);
  });

  it("skips Planner in programmatic_cost mode when ready high-value candidates exist (including DiscoverAgent outputs) and wakes Planner on uncited breakthroughs or pool exhaustion", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Conditional Planner", {
      settings: { possibilitySelectionMode: "programmatic_cost" },
    });
    const task = env.graph.createTask({
      projectId: project.id,
      title: "conditional-planner",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    let plannerCalls = 0;
    const dispatched: string[] = [];

    const planner: Planner = {
      plan: async (): Promise<Plan> => {
        plannerCalls += 1;
        if (plannerCalls === 1) {
          return {
            declare: [
              {
                description: "Inspect primary API surface routes",
                from: [origin.id],
                path: "recon/api",
                costProfile: {
                  expectedCost: "easy",
                  scope: "single_target",
                  preconditionsMet: true,
                  directSignalStrength: "strong",
                  goalProximity: "pivot",
                },
              },
              {
                description: "Inspect static backup manifest",
                from: [origin.id],
                path: "recon/backup",
                costProfile: {
                  expectedCost: "easy",
                  scope: "single_target",
                  preconditionsMet: true,
                  directSignalStrength: "medium",
                  goalProximity: "discovery",
                },
              },
            ],
            dispatch: [],
            reasoning: "seed initial pool",
          };
        }
        // Second Planner wake happens ONLY after `cred/admin` breakthrough arrives uncited!
        const facts = env.graph.listFacts(task.id);
        const credFact = facts.find((f) => f.path === "cred/admin");
        if (credFact && plannerCalls === 2) {
          return {
            declare: [
              {
                description: "Login with discovered admin credential to read flag",
                from: [credFact.id],
                path: "exploit/admin-login",
                costProfile: {
                  expectedCost: "easy",
                  scope: "single_target",
                  preconditionsMet: true,
                  directSignalStrength: "strong",
                  goalProximity: "direct_goal",
                },
              },
            ],
            dispatch: [],
            reasoning: "exploit newly discovered uncited cred/admin",
          };
        }
        return { declare: [], dispatch: [], reasoning: "no more directions" };
      },
    };

    env.orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string; path: string } }) => {
      dispatched.push(possibility.path);
      env.repos.possibilities.claim(possibility.id, `ag_${possibility.path}`, now());
      const f = env.graph.addFact({
        taskId: task.id,
        content: `result ${possibility.path}`,
        // `recon/sub-pivot` (emitted by DiscoverAgent below) produces an uncited `cred/admin` breakthrough!
        path: possibility.path === "recon/sub-pivot" ? "cred/admin" : `res/${possibility.path}`,
        origin: "agent",
      })!;
      env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());

      const newPossibilities = [];
      if (possibility.path === "recon/api") {
        // DiscoverAgent spawns a high-value pivot follow-up itself (`preconditionsMet: true`).
        const spawned = env.graph.declarePossibility({
          taskId: task.id,
          description: "Probe discovered /internal/token endpoint directly",
          from: [f.id],
          path: "recon/sub-pivot",
          creator: `ag_${possibility.path}`,
          costProfile: {
            expectedCost: "easy",
            scope: "single_target",
            preconditionsMet: true,
            directSignalStrength: "strong",
            goalProximity: "pivot",
          },
        });
        newPossibilities.push(spawned);
      }

      return {
        agentKey: `ag_${possibility.path}`,
        possibilityId: possibility.id,
        committed: [f],
        newPossibilities,
        claimedGoalIds: [],
      };
    }) as typeof env.orchestrator.dispatch;

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxSubagents: 6,
      maxDispatchPerRound: 1,
      watchdogIntervalMs: 0,
      resolvePossibilitySelectionMode: () => "programmatic_cost",
    });

    const summary = await runner.run(task.id);
    // Cycle 1: Planner runs (#1) -> picks `recon/api` (`sub-pivot` spawned by DiscoverAgent!).
    // Cycle 2: `recon/sub-pivot` & `recon/backup` are ready in pool -> SKIPS Planner, picks `recon/sub-pivot`!
    // Cycle 3: `recon/sub-pivot` produced uncited `cred/admin` -> WAKES Planner (#2), which declares `exploit/admin-login`!
    // Cycle 4: `recon/backup` still ready in pool -> SKIPS Planner again!
    // Cycle 5: pool empty -> WAKES Planner (#3) which returns [] and terminates!
    expect(dispatched).toEqual([
      "recon/api",
      "recon/sub-pivot",
      "exploit/admin-login",
      "recon/backup",
    ]);
    expect(plannerCalls).toBe(3);
    expect(summary.subagentsDispatched).toBe(4);
  });

  it("isolates repeated failures by normalized sub-path so untried sibling possibilities stay unsaturated", () => {
    const { repos, graph } = createEnv();
    const project = graph.createProject("Subpath Failure Isolation");
    const task = graph.createTask({ projectId: project.id, title: "iso", origin: "http://web-a" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    for (let i = 1; i <= 3; i++) {
      const pOld = graph.declarePossibility({
        taskId: task.id,
        description: `Weak pass brute #${i}`,
        from: [origin.id],
        path: "auth/weak-pass",
      });
      const negFact = graph.addFact({
        taskId: task.id,
        content: `Weak pass #${i} failed`,
        path: "negative/auth/weak-pass",
        origin: "agent",
      })!;
      repos.possibilities.claim(pOld.id, `ag_wp_${i}`, now());
      repos.possibilities.conclude(pOld.id, { factId: negFact.id }, now());
    }

    const sameSubpath = graph.declarePossibility({
      taskId: task.id,
      description: "Retry weak password list",
      from: [origin.id],
      path: "auth/weak-pass",
    });
    const siblingAuth = graph.declarePossibility({
      taskId: task.id,
      description: "Test JWT alg=none signature bypass",
      from: [origin.id],
      path: "auth/jwt-none",
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });

    const sameRow = ranked.ranked.find((r) => r.possibilityId === sameSubpath.id)!;
    const siblingRow = ranked.ranked.find((r) => r.possibilityId === siblingAuth.id)!;
    expect(sameRow.failureCount).toBe(3);
    expect(sameRow.saturated).toBe(true);
    expect(siblingRow.failureCount).toBe(0);
    expect(siblingRow.saturated).toBe(false);
    expect(ranked.readyOrderedIds[0]).toBe(siblingAuth.id);
  });

  it("maintains fixed sliding window in programmatic_cost, backfills freed slots without Planner, and wakes Planner every N settled subagents", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Sliding Window Cadence", {
      settings: { possibilitySelectionMode: "programmatic_cost" },
    });
    const task = env.graph.createTask({
      projectId: project.id,
      title: "window-cadence",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    let plannerCalls = 0;
    const plannerReceivedMaxDispatch: number[] = [];
    const plannerSawDispatchedCount: number[] = [];
    let dispatchedCount = 0;
    let inFlightCount = 0;
    let maxObservedInFlight = 0;
    const dispatchedPaths: string[] = [];

    const planner: Planner = {
      plan: async (input): Promise<Plan> => {
        plannerCalls += 1;
        plannerReceivedMaxDispatch.push(input.maxDispatch ?? 0);
        plannerSawDispatchedCount.push(dispatchedCount);
        if (plannerCalls === 1) {
          return {
            declare: [
              {
                description: "Probe surface 1 (empty fast)",
                from: [origin.id],
                path: "surface/s1",
                costProfile: { expectedCost: "easy", preconditionsMet: true, directSignalStrength: "strong", goalProximity: "pivot" },
              },
              {
                description: "Probe surface 2 (slow empty)",
                from: [origin.id],
                path: "surface/s2",
                costProfile: { expectedCost: "easy", preconditionsMet: true, directSignalStrength: "strong", goalProximity: "pivot" },
              },
              {
                description: "Probe surface 3 (backfill 1)",
                from: [origin.id],
                path: "file/f1",
                costProfile: { expectedCost: "easy", preconditionsMet: true, directSignalStrength: "medium", goalProximity: "pivot" },
              },
              {
                description: "Probe surface 4 (backfill 2)",
                from: [origin.id],
                path: "inject/i1",
                costProfile: { expectedCost: "middle", preconditionsMet: true, directSignalStrength: "medium", goalProximity: "pivot" },
              },
            ],
            dispatch: [],
            reasoning: "seed 4 possibilities for window=2",
          };
        }
        if (plannerCalls === 2) {
          return {
            declare: [
              {
                description: "Follow-up exploit after 3 settled subagents",
                from: [origin.id],
                path: "exploit/e1",
                costProfile: { expectedCost: "easy", preconditionsMet: true, directSignalStrength: "strong", goalProximity: "direct_goal" },
              },
            ],
            dispatch: [],
            reasoning: "periodic planner wake after 3 settled",
          };
        }
        return { declare: [], dispatch: [], reasoning: "done" };
      },
    };

    env.orchestrator.dispatch = (async ({ possibility }: { possibility: { id: string; path: string } }) => {
      dispatchedCount += 1;
      inFlightCount += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlightCount);
      dispatchedPaths.push(possibility.path);
      env.repos.possibilities.claim(possibility.id, `ag_${possibility.path}`, now());
      try {
        // Make `s1` finish first, `f1` second, `s2` third, `i1` slow so window keeps rolling!
        const delayMs =
          possibility.path === "surface/s1"
            ? 15
            : possibility.path === "file/f1"
              ? 25
              : possibility.path === "surface/s2"
                ? 45
                : possibility.path === "inject/i1"
                  ? 140
                  : 15;
        await new Promise((r) => setTimeout(r, delayMs));
        // Conclude non-exploit runs with negative facts (zero positive breakthrough) to prove
        // dynamicSubagentBudget does NOT shrink programmatic_cost window down to 1!
        const factPath =
          possibility.path === "exploit/e1"
            ? `res/${possibility.path}`
            : `negative/${possibility.path}`;
        const f = env.graph.addFact({
          taskId: task.id,
          content: `done ${possibility.path}`,
          path: factPath,
          origin: "agent",
        })!;
        env.repos.possibilities.conclude(possibility.id, { factId: f.id }, now());
        return {
          agentKey: `ag_${possibility.path}`,
          possibilityId: possibility.id,
          committed: [f],
          newPossibilities: [],
          claimedGoalIds: [],
        };
      } finally {
        inFlightCount -= 1;
      }
    }) as typeof env.orchestrator.dispatch;

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxSubagents: 10,
      maxDispatchPerRound: 4,
      maxConcurrentPerTask: 2,
      dynamicSubagentBudget: true,
      plannerIntervalSubagents: 3,
      watchdogIntervalMs: 0,
      resolvePossibilitySelectionMode: () => "programmatic_cost",
    });

    const summary = await runner.run(task.id);
    // Window cap is min(maxDispatchPerRound=4, maxConcurrentPerTask=2) = 2 despite dynamicSubagentBudget=true.
    expect(maxObservedInFlight).toBe(2);
    // Planner #1 seeds 4 candidates ordered by A* score: file/f1 < surface/s1 < surface/s2 < inject/i1.
    // Round 1 starts [file/f1, surface/s1]; Round 2 (s1 settled, settled=1/3) fast-backfills surface/s2;
    // Round 3 (f1 settled, settled=2/3) fast-backfills inject/i1; Round 4 (s2 settled, settled=3/3)
    // wakes Planner #2 which declares exploit/e1 while inject/i1 is still in-flight!
    expect(dispatchedPaths).toEqual([
      "file/f1",
      "surface/s1",
      "surface/s2",
      "inject/i1",
      "exploit/e1",
    ]);
    expect(plannerCalls).toBeGreaterThanOrEqual(3);
    expect(plannerReceivedMaxDispatch.slice(0, 2)).toEqual([2, 2]);
    // Second Planner call happened right after 4 dispatches and 3 settled (before inject/i1 finished)!
    expect(plannerSawDispatchedCount[1]).toBe(4);
    expect(summary.subagentsDispatched).toBe(5);
  });

  it("persists plannerIntervalSubagents in runtime settings and concurrency config export", () => {
    const { repos } = createEnv();
    expect(loadRuntimeSettings(repos.settings).plannerIntervalSubagents).toBe(0);
    const saved = saveRuntimeSettings(repos.settings, { plannerIntervalSubagents: 6 });
    expect(saved.plannerIntervalSubagents).toBe(6);
    expect(loadRuntimeSettings(repos.settings).plannerIntervalSubagents).toBe(6);
  });

  it("defers shared root/service-restarting state mutations behind isolated non-destructive candidates", () => {
    const { graph } = createEnv();
    const project = graph.createProject("Disruption Gate");
    const task = graph.createTask({ projectId: project.id, title: "disrupt", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const destructiveRoot = graph.declarePossibility({
      taskId: task.id,
      description: "最后关头方案：修改根 context docBase 后 stop 并 restart 应用自身上下文",
      from: [origin.id],
      path: "exploit/root-context-restart",
      costProfile: {
        expectedCost: "easy",
        requiresStateMutation: true,
        preconditionsMet: true,
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      },
    });
    const isolatedContext = graph.declarePossibility({
      taskId: task.id,
      description: "新建独立子 Context 映射静态资源目录读取文件（非破坏性）",
      from: [origin.id],
      path: "exploit/isolated-context-read",
      costProfile: {
        expectedCost: "easy",
        requiresStateMutation: true,
        preconditionsMet: true,
        directSignalStrength: "strong",
        goalProximity: "direct_goal",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
    });
    expect(ranked.orderedIds).toEqual([isolatedContext.id, destructiveRoot.id]);
  });

  it("isolates failure saturation to 3-segment mechanism paths and ignores budget/pause/API non-technical stops", () => {
    const { graph, repos } = createEnv();
    const project = graph.createProject("Mechanism Scope Isolation");
    const task = graph.createTask({ projectId: project.id, title: "scope", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const now = () => "2026-12-07T00:00:00.000Z";

    // 3 failed runs on mechanism A (`exploit/service/mech-a`)
    for (let i = 0; i < 3; i += 1) {
      const pFail = graph.declarePossibility({
        taskId: task.id,
        description: `Try mechanism A attempt ${i}`,
        from: [origin.id],
        path: "exploit/service/mech-a",
      });
      const agentId = `ag_fail_a_${i}`;
      repos.possibilities.claim(pFail.id, agentId, now());
      repos.agentRuns.create({
        id: agentId,
        taskId: task.id,
        kind: "subagent",
        possibilityId: pFail.id,
        status: "failed",
        error: "timeout",
        startedAt: now(),
      });
    }

    // 1 non-technical stop on mechanism B (`exploit/service/mech-b`) must NOT count as technical failure
    const pBudgetStop = graph.declarePossibility({
      taskId: task.id,
      description: "Mechanism B truncated by task time budget",
      from: [origin.id],
      path: "exploit/service/mech-b",
    });
    repos.possibilities.claim(pBudgetStop.id, "ag_budget_b", now());
    repos.agentRuns.create({
      id: "ag_budget_b",
      taskId: task.id,
      kind: "subagent",
      possibilityId: pBudgetStop.id,
      status: "failed",
      error: "task_time_budget_exhausted",
      startedAt: now(),
    });

    const openMechA = graph.declarePossibility({
      taskId: task.id,
      description: "Another attempt on mechanism A",
      from: [origin.id],
      path: "exploit/service/mech-a",
    });
    const openMechB = graph.declarePossibility({
      taskId: task.id,
      description: "Fresh mechanism B candidate",
      from: [origin.id],
      path: "exploit/service/mech-b",
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
      agentRuns: repos.agentRuns.listByTask(task.id),
    });

    const rowA = ranked.ranked.find((r) => r.possibilityId === openMechA.id)!;
    const rowB = ranked.ranked.find((r) => r.possibilityId === openMechB.id)!;
    expect(rowA.failureCount).toBe(3);
    expect(rowA.saturated).toBe(true);
    expect(rowB.failureCount).toBe(0);
    expect(rowB.saturated).toBe(false);
    expect(ranked.readyOrderedIds).toContain(openMechB.id);
    expect(ranked.readyOrderedIds).not.toContain(openMechA.id);
  });

  it("wakes Planner from fast programmatic pool when newly landed negative/* fact invalidates a shared non-origin premise", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Negative Premise Wake", {
      settings: { possibilitySelectionMode: "programmatic_cost" },
    });
    const task = env.graph.createTask({
      projectId: project.id,
      title: "neg wake",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const origin = env.graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    let pivotFactId = "";
    let plannerCalls = 0;
    const dispatchedPaths: string[] = [];

    const planner: Planner = {
      async plan(input): Promise<Plan> {
        plannerCalls += 1;
        if (plannerCalls === 1) {
          const pivot = env.graph.addFact({
            taskId: task.id,
            content: "Exposed service endpoint /svc",
            path: "surface/svc",
            origin: "agent",
          })!;
          pivotFactId = pivot.id;
          return {
            declare: [
              {
                description: "Probe /svc outbound callback mechanism",
                from: [pivot.id],
                path: "exploit/svc/probe",
                costProfile: {
                  expectedCost: "easy",
                  preconditionsMet: true,
                  directSignalStrength: "strong",
                  goalProximity: "pivot",
                },
              },
              {
                description: "Stale sibling depending on outbound callback from /svc",
                from: [pivot.id],
                path: "exploit/svc/sibling",
                costProfile: {
                  expectedCost: "easy",
                  preconditionsMet: true,
                  directSignalStrength: "medium",
                  goalProximity: "pivot",
                },
              },
            ],
            dispatch: ["@new:0"],
            reasoning: "initial batch",
          };
        }
        // Second Planner wakeup triggered by negative/* invalidating shared premise: supersede stale sibling and switch
        const staleSibling = input.possibilities.find((p) => p.path === "exploit/svc/sibling");
        if (staleSibling && staleSibling.supersededAt === null) {
          env.graph.supersedePossibility(staleSibling.id, "negative premise invalidates sibling");
        }
        return {
          declare: [
            {
              description: "Use local non-callback path",
              from: [pivotFactId || origin.id],
              path: "harvest/local",
              costProfile: {
                expectedCost: "easy",
                preconditionsMet: true,
                directSignalStrength: "strong",
                goalProximity: "direct_goal",
              },
            },
          ],
          dispatch: ["@new:0"],
          reasoning: "adapted after negative/* fact",
        };
      },
    };

    const dispatchSpy = vi
      .spyOn(env.orchestrator, "dispatch")
      .mockImplementation(async ({ possibility }) => {
        dispatchedPaths.push(possibility.path);
        env.repos.possibilities.claim(possibility.id, "ag_neg_wake", now());
        if (possibility.path === "exploit/svc/probe") {
          const neg = env.graph.addFact({
            taskId: task.id,
            content: "Outbound callback from /svc blocked by sandbox NAT",
            path: "negative/exploit/svc/callback",
            origin: "agent",
            basedOn: [pivotFactId],
          })!;
          env.repos.possibilities.conclude(possibility.id, { factId: neg.id }, now());
          return {
            agentKey: "ag_neg_wake",
            possibilityId: possibility.id,
            committed: [neg],
            newPossibilities: [],
            claimedGoalIds: [],
          };
        }
        const goal = env.graph.listGoals(task.id)[0]!;
        const fWin = env.graph.addFact({
          taskId: task.id,
          content: "flag{woke_planner_on_negative}",
          path: "harvest/flag",
          origin: "agent",
        })!;
        env.repos.possibilities.conclude(possibility.id, { factId: fWin.id }, now());
        env.repos.goals.markSatisfied(goal.id, fWin.id);
        return {
          agentKey: "ag_neg_wake",
          possibilityId: possibility.id,
          committed: [fWin],
          newPossibilities: [],
          claimedGoalIds: [goal.id],
        };
      });

    const runner = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner,
      maxSubagents: 5,
      maxDispatchPerRound: 1,
      maxConcurrentPerTask: 1,
      watchdogIntervalMs: 0,
      resolvePossibilitySelectionMode: () => "programmatic_cost",
    });

    try {
      await runner.run(task.id);
    } finally {
      dispatchSpy.mockRestore();
    }
    expect(plannerCalls).toBeGreaterThanOrEqual(2);
    expect(dispatchedPaths).toEqual(["exploit/svc/probe", "harvest/local"]);
    expect(dispatchedPaths).not.toContain("exploit/svc/sibling");
  });

  it("penalizes repeated fruitless shallow probes off the same non-root Fact and ages waiting direct_goal lines out of starvation", async () => {
    const env = createEnv();
    const project = env.graph.createProject("Anti-Starvation Fanout");
    const task = env.graph.createTask({
      projectId: project.id,
      title: "fanout-aging",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });

    // Non-root gate Fact (not __origin__/recon/*).
    const gateFact = env.graph.addFact({
      taskId: task.id,
      content: "Service endpoint requires step verification token before checkout",
      path: "surface/web/gate",
      origin: "agent",
    })!;

    // Genuine direct_goal multi-step execution chain declared early.
    const pDirectChain = env.graph.declarePossibility({
      taskId: task.id,
      description: "Solve prerequisite verification step and execute full checkout flow",
      from: [gateFact.id],
      path: "exploit/gate/direct-solve",
      costProfile: {
        expectedCost: "hard",
        scope: "multi_step",
        needBruteforce: false,
        needHeavyAnalysis: true,
        estimatedTurns: "many",
        preconditionsMet: true,
        requiresStateMutation: true,
        requiresExternalDependency: false,
        reproducibility: "medium",
        directSignalStrength: "medium",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });

    // Simulate 3 concluded shallow bfs probes under different subpaths off the same gateFact
    // that produced no strong positive progress.
    for (let i = 1; i <= 3; i += 1) {
      const pProbe = env.graph.declarePossibility({
        taskId: task.id,
        description: `Probe shortcut variant ${i}`,
        from: [gateFact.id],
        path: `surface/web/bypass-variant-${i}`,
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
          goalProximity: "pivot",
          searchMode: "bfs",
        },
      });
      const probeFact = env.graph.addFact({
        taskId: task.id,
        content: `Variant ${i} still enforces gate`,
        path: `surface/web/gate-check-${i}`,
        origin: "agent",
      })!;
      env.repos.possibilities.claim(pProbe.id, `ag_probe_${i}`, now());
      env.repos.possibilities.conclude(pProbe.id, { factId: probeFact.id }, now());
    }

    // Planner coins yet another renamed easy bypass probe off gateFact.
    const pNewBypass = env.graph.declarePossibility({
      taskId: task.id,
      description: "Another newly named shallow bypass probe off gate",
      from: [gateFact.id],
      path: "surface/web/brand-new-bypass-name",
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
        goalProximity: "pivot",
        searchMode: "bfs",
      },
    });

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: env.graph.listPossibilities(task.id),
      facts: env.graph.listFacts(task.id),
      goals: env.graph.listGoals(task.id),
    });

    // Waiting direct_goal chain must outrank the 4th renamed shallow probe thanks to
    // sibling fruitless fanout penalty + wait-age credit.
    expect(ranked.readyOrderedIds[0]).toBe(pDirectChain.id);
    const directScore = ranked.ranked.find((r) => r.possibilityId === pDirectChain.id)!;
    const bypassScore = ranked.ranked.find((r) => r.possibilityId === pNewBypass.id)!;
    expect(directScore.totalScore).toBeLessThan(bypassScore.totalScore);

    // Also verify TaskRunner's focusedReadyIds does not drop waiting totalScore > 12 direct_goal
    // lines even when Planner declares a fresh easy probe in the same round.
    const task2 = env.graph.createTask({
      projectId: project.id,
      title: "focused-ready-preserves-direct-goal",
      origin: "http://target",
      goals: [{ description: "Find flag", checkerKind: "manual", criteria: "flag" }],
    });
    const gate2 = env.graph.addFact({
      taskId: task2.id,
      content: "Gate requires sequential handling",
      path: "surface/api/gate",
      origin: "agent",
    })!;
    const pWaitingDirect = env.graph.declarePossibility({
      taskId: task2.id,
      description: "Full direct_goal execution chain",
      from: [gate2.id],
      path: "exploit/gate/full-chain",
      costProfile: {
        expectedCost: "hard",
        scope: "multi_step",
        needBruteforce: false,
        needHeavyAnalysis: true,
        estimatedTurns: "many",
        preconditionsMet: true,
        requiresStateMutation: true,
        requiresExternalDependency: false,
        reproducibility: "medium",
        directSignalStrength: "medium",
        goalProximity: "direct_goal",
        searchMode: "dfs",
      },
    });
    // Record 4 ended shallow probes off gate2 so pWaitingDirect ages + bypass gets fanout penalty.
    for (let i = 1; i <= 4; i += 1) {
      const pOld = env.graph.declarePossibility({
        taskId: task2.id,
        description: `Old probe ${i}`,
        from: [gate2.id],
        path: `surface/api/old-bypass-${i}`,
      });
      const fOld = env.graph.addFact({
        taskId: task2.id,
        content: `No shortcut ${i}`,
        path: `negative/surface/api/old-bypass-${i}`,
        origin: "agent",
      })!;
      env.repos.possibilities.claim(pOld.id, `ag_old_${i}`, now());
      env.repos.possibilities.conclude(pOld.id, { factId: fOld.id }, now());
    }

    const dispatched: string[] = [];
    const planner2: Planner = {
      async plan(): Promise<Plan> {
        return {
          declare: [
            {
              description: "Fresh easy bypass attempt",
              from: [gate2.id.slice(0, 8)],
              path: "surface/api/fresh-bypass",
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
                goalProximity: "pivot",
                searchMode: "bfs",
              },
            },
          ],
          dispatch: [],
          reasoning: "test focus preservation",
        };
      },
    };

    const dispatchSpy = vi
      .spyOn(env.orchestrator, "dispatch")
      .mockImplementation(async ({ possibility }) => {
        dispatched.push(possibility.id);
        const goal = env.graph.listGoals(task2.id)[0]!;
        const fWin = env.graph.addFact({
          taskId: task2.id,
          content: "flag{solved_via_direct_goal}",
          path: "harvest/flag",
          origin: "agent",
        })!;
        env.repos.possibilities.conclude(possibility.id, { factId: fWin.id }, now());
        env.repos.goals.markSatisfied(goal.id, fWin.id);
        return {
          agentKey: "ag_direct_win",
          possibilityId: possibility.id,
          committed: [fWin],
          newPossibilities: [],
          claimedGoalIds: [goal.id],
        };
      });

    const runner2 = new TaskRunner({
      graph: env.graph,
      repos: env.repos,
      checker: env.checker,
      orchestrator: env.orchestrator,
      planner: planner2,
      maxSubagents: 3,
      maxDispatchPerRound: 1,
      maxConcurrentPerTask: 1,
      watchdogIntervalMs: 0,
      resolvePossibilitySelectionMode: () => "programmatic_cost",
    });

    try {
      await runner2.run(task2.id);
    } finally {
      dispatchSpy.mockRestore();
    }
    expect(dispatched[0]).toBe(pWaitingDirect.id);
  });
});
