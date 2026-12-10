import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBreakthroughFact, recordAgentFact } from "../agent/fact-tool.ts";
import { parseSubmission } from "../agent/parse-submission.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { Database } from "../db/database.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { GraphService } from "../graph/graph-service.ts";
import { resolveBreakthroughBonusSubagents } from "../orchestrator/dynamic-budget.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { buildPlanPrompt, type Plan, type Planner, type PlanInput } from "../orchestrator/planner.ts";
import { rankOpenPossibilitiesByCost } from "../orchestrator/possibility-selector.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";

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

describe("Breakthrough Fact cost discount and difficulty-scaled one-time Subagent bonus", () => {
  it("persists milestone flag in schema v19 and guards negative/unverified paths in isBreakthroughFact", async () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
    expect(MIGRATIONS.length).toBe(SCHEMA_VERSION);

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("Milestone Persist");
    const task = graph.createTask({ projectId: project.id, title: "m-1", origin: "http://t" });

    const outOk = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_1",
      content: "Admin session verified via /admin/users",
      path: "auth/admin-session",
      milestone: true,
      resolveAsset: (ref) =>
        graph.createAsset({
          projectId: project.id,
          taskId: task.id,
          kind: "host",
          name: ref,
          meta: {},
          state: "alive",
        }),
    });
    expect(outOk.ok).toBe(true);
    if (outOk.ok) {
      const reloaded = repos.facts.get(outOk.fact.id)!;
      expect(reloaded.milestone).toBe(true);
      expect(isBreakthroughFact(reloaded)).toBe(true);
    }

    const outNeg = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_1",
      content: "Admin session unreachable",
      path: "negative/auth/admin",
      milestone: true,
      resolveAsset: () =>
        graph.createAsset({
          projectId: project.id,
          taskId: task.id,
          kind: "host",
          name: "t",
          meta: {},
          state: "alive",
        }),
    });
    expect(outNeg.ok).toBe(true);
    if (outNeg.ok) {
      expect(outNeg.fact.milestone).toBeUndefined();
      expect(isBreakthroughFact(outNeg.fact)).toBe(false);
    }

    // Bare vuln/* or cred/* without milestone: true is NOT treated as a breakthrough
    const bareVuln = graph.addFact({
      taskId: task.id,
      path: "vuln/cve-note",
      content: "Possible CVE description from lookup",
      origin: "agent",
    })!;
    expect(isBreakthroughFact(bareVuln)).toBe(false);

    const acceptedVal = graph.addFact({
      taskId: task.id,
      path: "validation/flag-1",
      content: "平台接受提交的 flag: flag{123}",
      origin: "external",
    })!;
    expect(isBreakthroughFact(acceptedVal)).toBe(true);

    const rejectedVal = graph.addFact({
      taskId: task.id,
      path: "validation/flag-2",
      content: "平台拒绝提交的 flag: flag{bad}",
      origin: "external",
    })!;
    expect(isBreakthroughFact(rejectedVal)).toBe(false);

    const parsed = parseSubmission(
      JSON.stringify({
        facts: [{ content: "RCE verified", path: "exploit/rce", milestone: true }],
        possibilities: [],
      }),
    );
    expect(parsed?.facts[0]?.milestone).toBe(true);
  });

  it("scales breakthrough bonus Subagent quota by difficulty with minimum 2", () => {
    expect(resolveBreakthroughBonusSubagents({ meta: { difficulty: "easy" } }).bonusSubagents).toBe(
      2,
    );
    expect(resolveBreakthroughBonusSubagents({ meta: undefined }).bonusSubagents).toBe(2);
    expect(resolveBreakthroughBonusSubagents({ meta: { difficulty: "medium" } }).bonusSubagents).toBe(
      3,
    );
    expect(resolveBreakthroughBonusSubagents({ meta: { difficulty: "hard" } }).bonusSubagents).toBe(
      4,
    );
    expect(
      resolveBreakthroughBonusSubagents({ meta: { difficulty: "expert" } }).bonusSubagents,
    ).toBe(4);
    expect(resolveBreakthroughBonusSubagents({ causalTier: "high" }).bonusSubagents).toBe(4);
  });

  it("resets pre-breakthrough sunk cost and lowers A* cost across direct and descendant breakthrough branches", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("AStar Breakthrough");
    const task = graph.createTask({ projectId: project.id, title: "bt", origin: "http://target" });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    // Heavy pre-breakthrough exploration branch (spent 5M tokens to discover pivot)
    const heavyEdge = graph.declarePossibility({
      taskId: task.id,
      description: "Deep costly recon leading to breakthrough",
      from: [origin.id],
      path: "recon/deep",
    });
    const breakthroughFact = graph.addFact({
      taskId: task.id,
      path: "auth/admin-session",
      content: "Verified admin session obtained",
      origin: "agent",
      milestone: true,
    })!;
    graph.concludePossibility({ possibilityId: heavyEdge.id, factId: breakthroughFact.id });

    // Light ordinary recon branch (cheap cost, no breakthrough)
    const lightReconFact = graph.addFact({
      taskId: task.id,
      path: "recon/light",
      content: "Static footer text",
      origin: "agent",
    })!;

    // 1-hop child inheriting from BOTH breakthroughFact AND lightReconFact
    const directFollowup = graph.declarePossibility({
      taskId: task.id,
      description: "Exploit authenticated admin endpoint",
      from: [breakthroughFact.id, lightReconFact.id],
      path: "surface/admin/export",
      costProfile: {
        expectedCost: "middle",
        scope: "single_target",
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });

    // 2-hop grandchild inheriting via intermediate Fact from breakthroughFact
    const midEdge = graph.declarePossibility({
      taskId: task.id,
      description: "Inspect internal admin menu",
      from: [breakthroughFact.id],
      path: "surface/admin/menu",
    });
    const midFact = graph.addFact({
      taskId: task.id,
      path: "surface/admin/endpoints",
      content: "Found /admin/archive handler",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: midEdge.id, factId: midFact.id });

    const grandchildFollowup = graph.declarePossibility({
      taskId: task.id,
      description: "Exploit /admin/archive discovered after breakthrough",
      from: [midFact.id],
      path: "surface/admin/archive",
      costProfile: {
        expectedCost: "middle",
        scope: "single_target",
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });

    const unrelatedBranch = graph.declarePossibility({
      taskId: task.id,
      description: "Probe unrelated unauthenticated page",
      from: [lightReconFact.id],
      path: "surface/public/footer",
      costProfile: {
        expectedCost: "middle",
        scope: "single_target",
        directSignalStrength: "medium",
        goalProximity: "pivot",
      },
    });

    const heavyRun = {
      id: "agent_heavy",
      possibilityId: heavyEdge.id,
      kind: "subagent" as const,
      status: "completed" as const,
      factIds: [breakthroughFact.id],
      tokenUsage: {
        total: {
          input: 4_900_000,
          output: 100_000,
          cacheRead: 0,
          cacheWrite: 0,
          cached: 0,
          reasoning: 0,
          totalTokens: 5_000_000,
          cost: 2.5,
          calls: 20,
        },
        byModel: [],
      },
    };

    const ranked = rankOpenPossibilitiesByCost({
      possibilities: graph.listPossibilities(task.id),
      facts: [origin, breakthroughFact, lightReconFact, midFact],
      agentRuns: [heavyRun],
      category: "web",
    });

    expect(ranked.readyOrderedIds).toEqual([
      directFollowup.id,
      grandchildFollowup.id,
      unrelatedBranch.id,
    ]);
    const bDirect = ranked.ranked.find((r) => r.possibilityId === directFollowup.id)!;
    const bGrand = ranked.ranked.find((r) => r.possibilityId === grandchildFollowup.id)!;
    const bUnrel = ranked.ranked.find((r) => r.possibilityId === unrelatedBranch.id)!;
    expect(bDirect.inheritsBreakthrough).toBe(true);
    expect(bGrand.inheritsBreakthrough).toBe(true);
    expect(bUnrel.inheritsBreakthrough).toBe(false);
    // Pre-breakthrough $2.50 / 5M token cost was zeroed at the breakthrough anchor
    expect(bDirect.gAncestors).toBe(0);
    expect(bDirect.totalScore).toBeLessThan(bGrand.totalScore);
    expect(bGrand.totalScore).toBeLessThan(bUnrel.totalScore);
  });

  it("renders breakthrough focus directive in buildPlanPrompt", () => {
    const prompt = buildPlanPrompt({
      taskId: "t1",
      taskTitle: "bt-plan",
      goals: [],
      facts: [],
      possibilities: [],
      breakthroughFocus: {
        minCount: 2,
        targetCount: 4,
        facts: [
          {
            id: "abcd1234deadbeef",
            taskId: "t1",
            path: "exploit/rce",
            content: "Verified command execution",
            assetId: null,
            origin: "agent",
            discoveredBy: "agent_1",
            createdAt: "2026-12-06T00:00:00.000Z",
            milestone: true,
            seq: 5,
          },
        ],
      },
    });
    expect(prompt).toContain("重大突破奖励配额");
    expect(prompt).toContain("2~4");
    expect(prompt).toContain("abcd1234");
  });

  it("grants one-time difficulty bonus in TaskRunner and prioritizes breakthrough-derived possibilities", async () => {
    const wsDir = makeTmp("suisei-bt-runner-");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const workspaces = new WorkspaceManager(wsDir);

    const project = graph.createProject("Breakthrough Bonus Runner");
    const task = graph.createTask({
      projectId: project.id,
      title: "hard-bt",
      origin: "http://target",
      meta: { difficulty: "hard" },
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const helperFact = graph.addFact({
      taskId: task.id,
      path: "recon/routes",
      content: "Route /admin discovered",
      origin: "agent",
    })!;

    const orchestrator = new Orchestrator({
      graph,
      repos,
      checker,
      workspaces,
      log: () => undefined,
    });

    const dispatchedPaths: string[] = [];
    let breakthroughFactId = "";
    orchestrator.dispatch = (async ({ possibility }) => {
      dispatchedPaths.push(possibility.path);
      if (possibility.path === "surface/entry") {
        const f = graph.addFact({
          taskId: task.id,
          path: "auth/admin",
          content: "Verified admin session cookie",
          origin: "agent",
          milestone: true,
        })!;
        breakthroughFactId = f.id;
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
      if (possibility.path === "exploit/from-bt-1") {
        // A second milestone Fact must NOT grant a second bonus
        const f2 = graph.addFact({
          taskId: task.id,
          path: "exploit/second-pivot",
          content: "Second milestone should not re-grant bonus",
          origin: "agent",
          milestone: true,
        })!;
        graph.concludePossibility({ possibilityId: possibility.id, factId: f2.id });
        return {
          agentKey: "a_bt1",
          possibilityId: possibility.id,
          committed: [f2],
          rejected: [],
          newPossibilities: [],
          claimedGoalIds: [],
          timedOut: false,
        };
      }
      return {
        agentKey: `a_${dispatchedPaths.length}`,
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
                description: "Initial entry probe",
                from: [origin.id],
                path: "surface/entry",
              },
            ],
            dispatch: ["@new:0"],
            reasoning: "initial probe",
          };
        }
        if (planRound === 2) {
          // Intentionally put unrelated branch first in planner `dispatch` to verify
          // breakthrough-derived directions get moved to the front.
          return {
            declare: [
              {
                description: "Unrelated probe",
                from: [origin.id],
                path: "surface/unrelated",
              },
              {
                description: "Deep exploit 1 combining breakthrough and routes",
                from: [breakthroughFactId, helperFact.id],
                path: "exploit/from-bt-1",
              },
              {
                description: "Deep exploit 2 inheriting breakthrough",
                from: [breakthroughFactId],
                path: "exploit/from-bt-2",
              },
            ],
            dispatch: ["@new:0", "@new:1", "@new:2"],
            reasoning: "derive post-breakthrough follow-ups",
          };
        }
        return { declare: [], dispatch: [], reasoning: "done" };
      },
    };

    const progressMaxSeen: number[] = [];
    const runner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      planner: mockPlanner,
      maxSubagents: 1,
      maxDispatchPerRound: 1,
      dynamicSubagentBudget: false,
      watchdogIntervalMs: 0,
      onProgress: (p) => progressMaxSeen.push(p.maxSubagents),
      log: () => undefined,
    });

    const summary = await runner.run(task.id);
    // Base 1 + hard breakthrough bonus (+4) = 5 total Subagents, granted ONLY ONCE.
    expect(summary.maxSubagents).toBe(5);
    expect(progressMaxSeen).toContain(1);
    expect(progressMaxSeen).toContain(5);
    expect(plannerInputs[1]?.breakthroughFocus?.facts.map((f) => f.id)).toEqual([
      breakthroughFactId,
    ]);
    // Both breakthrough-derived follow-ups dispatch BEFORE the unrelated direction.
    expect(dispatchedPaths.slice(0, 3)).toEqual([
      "surface/entry",
      "exploit/from-bt-1",
      "exploit/from-bt-2",
    ]);

    // Resuming the same Task later must NOT re-grant bonus or inject breakthroughFocus
    // for historical breakthroughs already recorded in TaskMeta.
    const resumedInputs: PlanInput[] = [];
    const resumedRunner = new TaskRunner({
      graph,
      repos,
      checker,
      orchestrator,
      planner: {
        plan: async (input): Promise<Plan> => {
          resumedInputs.push(input);
          return { declare: [], dispatch: [], reasoning: "resume noop" };
        },
      },
      maxSubagents: 1,
      maxDispatchPerRound: 1,
      dynamicSubagentBudget: false,
      watchdogIntervalMs: 0,
      log: () => undefined,
    });
    const resumedSummary = await resumedRunner.run(task.id);
    expect(resumedSummary.maxSubagents).toBe(1);
    expect(resumedInputs[0]?.breakthroughFocus).toBeUndefined();
  });
});
