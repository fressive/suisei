import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { GraphService } from "../graph/graph-service.ts";
import { isOpenPossibility } from "../graph/open-possibilities.ts";
import {
  computeBreakthroughLineage,
  evaluateBreakthroughUnfreeze,
  evaluateFreezeEligibility,
  filterPlannerFactsWithPruning,
  resolveFrozenScopeKey,
  shouldFreezeDeclarationByScopes,
} from "../orchestrator/breakthrough-pruning.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { buildPlanPrompt, type Plan, type Planner, type PlanInput } from "../orchestrator/planner.ts";
import { SupervisorRuntime } from "../orchestrator/supervisor-runtime.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import type { LlmSupervisor, LlmSupervisorVerdict } from "../supervisor/llm-supervisor.ts";

const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Breakthrough freeze/unfreeze and Supervisor pivot adjudication", () => {
  it("persists dormant state in schema v20 and protects dormant backups during supersedeUnclaimed", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(20);
    expect(MIGRATIONS.length).toBe(SCHEMA_VERSION);

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("Dormant Persist");
    const task = graph.createTask({ projectId: project.id, title: "d-1", origin: "http://target" });
    const origin = graph.listFacts(task.id)[0]!;

    const btFact = graph.addFact({
      taskId: task.id,
      path: "auth/session",
      content: "Verified authenticated session",
      origin: "agent",
      milestone: true,
    })!;

    const backup = graph.declarePossibility({
      taskId: task.id,
      description: "Backup enumeration path",
      from: [origin.id],
      path: "surface/backup",
    });
    const staleOpen = graph.declarePossibility({
      taskId: task.id,
      description: "Stale open path",
      from: [origin.id],
      path: "surface/stale",
    });

    expect(isOpenPossibility(backup)).toBe(true);
    expect(graph.freezePossibility(backup.id, btFact.id, "focus on breakthrough")).toBe(true);

    const frozen = repos.possibilities.get(backup.id)!;
    expect(frozen.dormantAt).toBeTruthy();
    expect(frozen.dormantByFactId).toBe(btFact.id);
    expect(frozen.dormantReason).toBe("focus on breakthrough");
    expect(isOpenPossibility(frozen)).toBe(false);

    // Unclaimed candidate pool hides dormant entries; supersedeUnclaimed leaves dormant intact.
    expect(repos.possibilities.listUnclaimed(task.id).map((p) => p.id)).toEqual([staleOpen.id]);
    const superseded = repos.possibilities.supersedeUnclaimed(task.id, [], "2026-12-06T00:01:00Z");
    expect(superseded).toEqual([staleOpen.id]);
    expect(repos.possibilities.get(backup.id)?.supersededAt).toBeNull();
    expect(repos.possibilities.get(backup.id)?.dormantAt).toBeTruthy();
    expect(graph.listDormantPossibilities(task.id).map((p) => p.id)).toEqual([backup.id]);

    // Unfreezing restores backup back into the unclaimed open pool cleanly.
    const thawed = graph.unfreezePossibilities(task.id, { ids: [backup.id] });
    expect(thawed).toEqual([backup.id]);
    expect(repos.possibilities.get(backup.id)?.dormantAt).toBeUndefined();
    expect(repos.possibilities.listUnclaimed(task.id).map((p) => p.id)).toEqual([backup.id]);
    expect(isOpenPossibility(repos.possibilities.get(backup.id)!)).toBe(true);
  });

  it("retains sticky immune facts + breakthrough lineage while trimming noisy side-branch facts and fencing declarations", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("Prune Facts");
    const task = graph.createTask({ projectId: project.id, title: "p-1", origin: "http://target" });
    const origin = graph.listFacts(task.id)[0]!;

    const sideRecon = graph.addFact({
      taskId: task.id,
      path: "surface/footer-css",
      content: "Static footer stylesheet note",
      origin: "agent",
    })!;
    const helperCred = graph.addFact({
      taskId: task.id,
      path: "cred/api-key",
      content: "Sticky credential must always remain visible",
      origin: "agent",
    })!;
    const negativeFact = graph.addFact({
      taskId: task.id,
      path: "negative/dirb",
      content: "Already tested /old-backup -> 404",
      origin: "agent",
    })!;
    const auxSource = graph.addFact({
      taskId: task.id,
      path: "surface/internal-header",
      content: "Auxiliary header used alongside breakthrough",
      origin: "agent",
    })!;
    const btFact = graph.addFact({
      taskId: task.id,
      path: "exploit/sqli",
      content: "Verified SQLi extraction",
      origin: "agent",
      milestone: true,
    })!;
    graph.declarePossibility({
      taskId: task.id,
      description: "Combine SQLi + header",
      from: [btFact.id, auxSource.id],
      path: "exploit/sqli-dump",
    });
    const dormantSide = graph.declarePossibility({
      taskId: task.id,
      description: "Test static marketing page",
      from: [sideRecon.id],
      path: "surface/marketing",
    });
    graph.freezePossibility(dormantSide.id, btFact.id, "unrelated side branch");

    const allFacts = graph.listFacts(task.id);
    const allPos = repos.possibilities.listByTaskWithSources(task.id);
    const lineage = computeBreakthroughLineage({ possibilities: allPos, facts: allFacts });

    const { visibleFacts, omittedCount } = filterPlannerFactsWithPruning({
      facts: allFacts,
      lineage,
      hasFrozenBranches: true,
    });
    const visibleIds = new Set(visibleFacts.map((f) => f.id));
    expect(visibleIds.has(origin.id)).toBe(true);
    expect(visibleIds.has(helperCred.id)).toBe(true);
    expect(visibleIds.has(negativeFact.id)).toBe(true);
    expect(visibleIds.has(auxSource.id)).toBe(true);
    expect(visibleIds.has(btFact.id)).toBe(true);
    expect(visibleIds.has(sideRecon.id)).toBe(false);
    expect(omittedCount).toBe(1);

    // Fencing: re-declaring in frozen scope gets fenced, whereas deriving from breakthrough passes.
    const factsById = new Map(allFacts.map((f) => [f.id, f]));
    const dormantWithSources = allPos.find((p) => p.id === dormantSide.id)!;
    const scopeKey = resolveFrozenScopeKey(dormantWithSources, factsById);
    const frozenScopes = new Map([[scopeKey, btFact.id]]);
    const fencedDecl = shouldFreezeDeclarationByScopes({
      path: "surface/marketing",
      description: "Re-try marketing static page",
      resolvedSources: [sideRecon.id],
      factsById,
      lineage,
      frozenScopes,
    });
    expect(fencedDecl.freeze).toBe(true);
    expect(fencedDecl.byFactId).toBe(btFact.id);

    const btDecl = shouldFreezeDeclarationByScopes({
      path: "surface/marketing",
      description: "Pivot marketing path using breakthrough cred",
      resolvedSources: [btFact.id],
      factsById,
      lineage,
      frozenScopes,
    });
    expect(btDecl.freeze).toBe(false);

    const prompt = buildPlanPrompt({
      taskId: task.id,
      taskTitle: task.title,
      goals: [],
      facts: visibleFacts,
      possibilities: [],
      dormantContext: {
        frozenScopes: ["surface/marketing"],
        omittedFactCount: omittedCount,
      },
    });
    expect(prompt).toContain("已冻结待命分支");
    expect(prompt).toContain("surface/marketing");
  });

  it("enforces freeze guardrails for incomplete multi-flag, unexplored distinct asset, and recent-fact runs in adjudicateBreakthroughPivot", async () => {
    const wsDir = makeTmp("suisei-bt-sup-");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(wsDir);

    const project = graph.createProject("Supervisor Guardrail");
    const task = graph.createTask({
      projectId: project.id,
      title: "s-1",
      origin: "http://web-a:8080",
      goals: [{ description: "get flags", checkerKind: "manual" }],
    });
    const assetA = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "service",
      name: "http://web-a:8080",
      meta: {},
      state: "alive",
    });
    const assetB = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "service",
      name: "http://internal-b:9000",
      meta: {},
      state: "alive",
    });

    const factA = graph.addFact({
      taskId: task.id,
      path: "surface/a",
      content: "Web A route",
      assetId: assetA.id,
      origin: "agent",
    })!;
    const factB = graph.addFact({
      taskId: task.id,
      path: "asset/internal-b",
      content: "Internal B newly discovered service",
      assetId: assetB.id,
      origin: "agent",
    })!;
    const btFact = graph.addFact({
      taskId: task.id,
      path: "exploit/web-a",
      content: "Verified RCE on Web A",
      assetId: assetA.id,
      origin: "agent",
      milestone: true,
    })!;

    const openSameAsset = graph.declarePossibility({
      taskId: task.id,
      description: "Brute low-value dirs on Web A",
      from: [factA.id],
      path: "surface/a/dirs",
    });
    const openNewAsset = graph.declarePossibility({
      taskId: task.id,
      description: "Probe unexplored Internal B",
      from: [factB.id],
      path: "surface/b/probe",
    });

    const activeRecent = graph.declarePossibility({
      taskId: task.id,
      description: "Active line producing recent progress",
      from: [factA.id],
      path: "surface/a/api",
    });
    repos.possibilities.claim(activeRecent.id, "agent_recent", new Date().toISOString());
    const recentFact = graph.addFact({
      taskId: task.id,
      path: "api/schema",
      content: "Found API schema 5s ago",
      assetId: assetA.id,
      origin: "agent",
      discoveredBy: "agent_recent",
    })!;
    repos.agentRuns.create({
      id: "agent_recent",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: activeRecent.id,
      possibilityDescription: activeRecent.description,
      possibilityPath: activeRecent.path,
      derivedFromCreator: "main-agent",
      status: "running",
      startedAt: new Date(Date.now() - 20_000).toISOString(),
      finishedAt: null,
      stopReason: null,
      error: null,
      model: "test",
      systemPrompt: "",
      userPrompt: "",
      reasoning: "",
      transcript: [],
      factIds: [recentFact.id],
      spawnedPossibilityIds: [],
    });

    const activeSlow = graph.declarePossibility({
      taskId: task.id,
      description: "Slow low-progress line",
      from: [factA.id],
      path: "surface/a/slow",
    });
    repos.possibilities.claim(activeSlow.id, "agent_slow", new Date(Date.now() - 180_000).toISOString());
    repos.agentRuns.create({
      id: "agent_slow",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: activeSlow.id,
      possibilityDescription: activeSlow.description,
      possibilityPath: activeSlow.path,
      derivedFromCreator: "main-agent",
      status: "running",
      startedAt: new Date(Date.now() - 180_000).toISOString(),
      finishedAt: null,
      stopReason: null,
      error: null,
      model: "test",
      systemPrompt: "",
      userPrompt: "",
      reasoning: "",
      transcript: [],
      factIds: [],
      spawnedPossibilityIds: [],
    });

    // Guardrail check: unsurveyed distinct asset & partial multi-flag protect cross-asset branches
    const eligPartial = evaluateFreezeEligibility({
      possibilities: repos.possibilities.listByTaskWithSources(task.id),
      facts: graph.listFacts(task.id),
      goals: graph.listGoals(task.id),
      expectedFlagCount: 2,
      acceptedFlagCount: 1,
      lastFactByOwnerMs: new Map([["agent_recent", Date.now() - 5_000]]),
    });
    expect(eligPartial.protectedIds.has(openNewAsset.id)).toBe(true);
    expect(eligPartial.eligibleOpen.map((p) => p.id)).toEqual([openSameAsset.id]);
    expect(eligPartial.recentPositiveActiveIds.has(activeRecent.id)).toBe(true);

    const steerSpy = vi.fn().mockReturnValue(true);
    const stopSpy = vi.fn().mockReturnValue(true);
    const orchestrator = new Orchestrator({ graph, repos, checker, workspaces, log: () => undefined });
    orchestrator.steerPossibilityAgent = steerSpy;
    orchestrator.stopSubagent = stopSpy;

    // LLM attempts to freeze protected openNewAsset and aggressively terminate recent positive producer:
    const mockLlm: LlmSupervisor = {
      review: vi.fn(
        async (): Promise<LlmSupervisorVerdict> => ({
          terminate: [activeRecent.id, activeSlow.id],
          stalled: [],
          freezeOpen: [openSameAsset.id, openNewAsset.id],
          windDownActive: [],
          preserveIds: [],
          replan: true,
          unaddressedGoals: [],
          reasoning: "pivot to RCE on web-a",
          messages: [],
        }),
      ),
    } as unknown as LlmSupervisor;

    const runtime = new SupervisorRuntime({
      graph,
      orchestrator,
      repos,
      llmSupervisor: mockLlm,
      log: () => undefined,
    });

    const pivotRes = await runtime.adjudicateBreakthroughPivot(task.id, {
      round: 2,
      expectedFlagCount: 1,
      acceptedFlagCount: 0,
      enableLlm: true,
    });

    expect(pivotRes.escalatedToLlm).toBe(true);
    // Unexplored assetB openNewAsset was protected despite LLM asking to freeze it
    expect(pivotRes.frozenOpenIds).toEqual([openSameAsset.id]);
    expect(repos.possibilities.get(openSameAsset.id)?.dormantAt).toBeTruthy();
    expect(repos.possibilities.get(openNewAsset.id)?.dormantAt).toBeUndefined();

    // Recent positive active line was downgraded from terminate -> windDownActive and steered, never hard-killed
    expect(pivotRes.woundDownActiveIds).toEqual([activeRecent.id]);
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy.mock.calls[0]?.[0]).toBe(task.id);
    expect(steerSpy.mock.calls[0]?.[1]).toBe(activeRecent.id);

    // Zero-progress activeSlow was stopped AND reversibly frozen into dormant instead of abandoned
    expect(pivotRes.terminatedActiveIds).toEqual([activeSlow.id]);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy.mock.calls[0]?.[1]).toBe("agent_slow");
    expect(repos.possibilities.get(activeSlow.id)?.dormantAt).toBeTruthy();
    expect(repos.possibilities.get(activeSlow.id)?.supersededAt).toBeNull();
  });

  it("supports rule fallback pivot, cross-asset thaw priority ordering, and stall-threshold unfreeze", async () => {
    const wsDir = makeTmp("suisei-bt-rule-");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(wsDir);

    const project = graph.createProject("Rule Pivot & Thaw Ordering");
    const task = graph.createTask({
      projectId: project.id,
      title: "r-1",
      origin: "http://web-a:8080",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const assetA = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "service",
      name: "http://web-a:8080",
      meta: {},
      state: "alive",
    });
    const assetB = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "service",
      name: "http://web-b:9090",
      meta: {},
      state: "alive",
    });

    const fA = graph.addFact({
      taskId: task.id,
      path: "surface/a",
      content: "Web A index",
      assetId: assetA.id,
      origin: "agent",
    })!;
    const fB = graph.addFact({
      taskId: task.id,
      path: "surface/b",
      content: "Web B admin",
      assetId: assetB.id,
      origin: "agent",
    })!;
    const btFact = graph.addFact({
      taskId: task.id,
      path: "auth/web-a",
      content: "Verified Web A admin bypass",
      assetId: assetA.id,
      origin: "agent",
      milestone: true,
    })!;

    const sameAssetDormant = graph.declarePossibility({
      taskId: task.id,
      description: "Extra Web A page",
      from: [fA.id],
      path: "surface/a/extra",
    });
    const crossAssetDormant = graph.declarePossibility({
      taskId: task.id,
      description: "Pivot to Web B admin",
      from: [fB.id],
      path: "surface/b/admin",
    });
    const btFollow = graph.declarePossibility({
      taskId: task.id,
      description: "Exploit Web A admin RCE",
      from: [btFact.id],
      path: "exploit/a-rce",
    });

    const orchestrator = new Orchestrator({ graph, repos, checker, workspaces, log: () => undefined });
    const runtime = new SupervisorRuntime({ graph, orchestrator, repos, log: () => undefined });

    const rulePivot = await runtime.adjudicateBreakthroughPivot(task.id, {
      enableLlm: false,
      expectedFlagCount: 1,
      acceptedFlagCount: 0,
    });
    expect(rulePivot.escalatedToLlm).toBe(false);
    expect(new Set(rulePivot.frozenOpenIds)).toEqual(
      new Set([sameAssetDormant.id, crossAssetDormant.id]),
    );
    expect(rulePivot.preservedIds).toContain(btFollow.id);

    // Even with a live btFollow still open, consecutiveStalledBtRounds=1 does not unfreeze, while 2 unfreezes
    // and places cross-asset dormant branches ahead of same-asset dormant branches.
    const posNow = repos.possibilities.listByTaskWithSources(task.id);
    const factsNow = graph.listFacts(task.id);
    const belowThreshold = evaluateBreakthroughUnfreeze({
      possibilities: posNow,
      facts: factsNow,
      goals: [goal],
      consecutiveStalledBtRounds: 1,
      stallRoundThreshold: 2,
    });
    expect(belowThreshold.shouldUnfreeze).toBe(false);

    const atThreshold = evaluateBreakthroughUnfreeze({
      possibilities: posNow,
      facts: factsNow,
      goals: [goal],
      consecutiveStalledBtRounds: 2,
      stallRoundThreshold: 2,
    });
    expect(atThreshold.shouldUnfreeze).toBe(true);
    expect(atThreshold.thawIds[0]).toBe(crossAssetDormant.id);
    expect(atThreshold.thawIds).toContain(sameAssetDormant.id);
    expect(atThreshold.exhaustBreakthroughIds).toEqual([btFact.id]);
  });

  it("unfreezes dormant branches in TaskRunner when breakthrough chain stalls/exhausts and avoids ping-pong", async () => {
    const wsDir = makeTmp("suisei-bt-e2e-");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(wsDir);

    const project = graph.createProject("Breakthrough E2E Unfreeze");
    const task = graph.createTask({
      projectId: project.id,
      title: "e2e-thaw",
      origin: "http://target",
      goals: [{ description: "retrieve secret flag", checkerKind: "manual" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const sideNoiseFact = graph.addFact({
      taskId: task.id,
      path: "surface/noise",
      content: "Ordinary unprioritized page",
      origin: "agent",
    })!;

    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      log: () => undefined,
    });

    let btFactId = "";
    const dispatchedPaths: string[] = [];
    orchestrator.dispatch = (async ({ possibility }) => {
      dispatchedPaths.push(possibility.path);
      if (possibility.path === "surface/entry") {
        const f = graph.addFact({
          taskId: task.id,
          path: "auth/jwt-weak",
          content: "Verified JWT signing oracle",
          origin: "agent",
          milestone: true,
        })!;
        btFactId = f.id;
        graph.concludePossibility({ possibilityId: possibility.id, factId: f.id });
        return {
          agentKey: "a_r1",
          possibilityId: possibility.id,
          committed: [f],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: [],
          timedOut: false,
        };
      }
      if (possibility.path === "exploit/jwt-forge") {
        // Breakthrough follow-up hits a dead end cleanly
        const neg = graph.addFact({
          taskId: task.id,
          path: "negative/jwt-forge",
          content: "Oracle rejects forged claims",
          origin: "agent",
        })!;
        graph.concludePossibility({ possibilityId: possibility.id, factId: neg.id });
        return {
          agentKey: "a_bt",
          possibilityId: possibility.id,
          committed: [neg],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: [],
          timedOut: false,
        };
      }
      if (possibility.path === "surface/backup") {
        // Thawed backup branch finds the final Flag and satisfies Goal!
        repos.goals.markSatisfied(goal.id, "agent_backup", "flag{thawed}");
        graph.concludePossibility({ possibilityId: possibility.id, goalId: goal.id });
        return {
          agentKey: "a_backup",
          possibilityId: possibility.id,
          committed: [],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: [goal.id],
          timedOut: false,
        };
      }
      return {
        agentKey: "a_other",
        possibilityId: possibility.id,
        committed: [],
        rejected: [],
        newPossibilities: [],
        claimedGoalIds: [],
        timedOut: false,
      };
    }) as typeof orchestrator.dispatch;

    const plannerInputs: PlanInput[] = [];
    let planRound = 0;
    const mockPlanner: Planner = {
      plan: async (input): Promise<Plan> => {
        planRound += 1;
        plannerInputs.push(input);
        if (planRound === 1) {
          return {
            declare: [
              {
                description: "Probe primary login surface",
                from: [origin.id],
                path: "surface/entry",
              },
              {
                description: "Explore backup diagnostic endpoint",
                from: [sideNoiseFact.id],
                path: "surface/backup",
              },
            ],
            dispatch: ["@new:0"],
            reasoning: "probe entry while holding backup",
          };
        }
        if (planRound === 2) {
          // Breakthrough round: Planner sees dormantContext and tries to re-declare backup + bt follow-up
          return {
            declare: [
              {
                description: "Re-declare frozen backup branch",
                from: [sideNoiseFact.id],
                path: "surface/backup",
              },
              {
                description: "Exploit JWT oracle to forge admin token",
                from: [btFactId],
                path: "exploit/jwt-forge",
              },
            ],
            dispatch: ["@new:0", "@new:1"],
            reasoning: "focus on JWT breakthrough",
          };
        }
        // Round 3 (post-unfreeze): backup branch is back in open pool and ready for dispatch
        const openBackup = input.possibilities.find(
          (p) => p.path === "surface/backup" && !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
        );
        return {
          declare: [],
          dispatch: openBackup ? [openBackup.id] : [],
          reasoning: "resume thawed backup direction",
        };
      },
    };

    const runner = new TaskRunner({
      graph,
      orchestrator,
      repos,
      planner: mockPlanner,
      maxSubagents: 6,
      maxDispatch: 1,
      log: () => undefined,
    });

    const result = await runner.run(task.id);
    expect(result.completed).toBe(true);
    expect(dispatchedPaths).toEqual(["surface/entry", "exploit/jwt-forge", "surface/backup"]);

    // Round 2 Planner saw dormantContext and omitted noisy sideNoiseFact
    expect(plannerInputs[1]?.dormantContext?.frozenScopes).toContain("surface/backup");
    expect(plannerInputs[1]?.facts.some((f) => f.id === sideNoiseFact.id)).toBe(false);

    // Direct evaluateBreakthroughUnfreeze check: marks breakthrough exhausted to prevent ping-pong
    const unfreezeCheck = evaluateBreakthroughUnfreeze({
      possibilities: [
        {
          id: "p_dorm",
          taskId: task.id,
          description: "dormant backup",
          creator: "main-agent",
          owner: null,
          claimedAt: null,
          lastSeenAt: null,
          toFactId: null,
          toGoalId: null,
          path: "surface/backup",
          createdAt: "",
          concludedAt: null,
          supersededAt: null,
          dormantAt: "2026-12-06T00:00:00Z",
          seq: 1,
          sources: [origin.id],
        },
      ],
      facts: [
        origin,
        {
          id: "bt_done",
          taskId: task.id,
          path: "auth/test",
          content: "done",
          assetId: null,
          origin: "agent",
          discoveredBy: "a",
          createdAt: "",
          milestone: true,
          seq: 2,
        },
      ],
      goals: [{ ...goal, satisfied: false }],
      consecutiveStalledBtRounds: 0,
    });
    expect(unfreezeCheck.shouldUnfreeze).toBe(true);
    expect(unfreezeCheck.exhaustBreakthroughIds).toEqual(["bt_done"]);
  });
});
