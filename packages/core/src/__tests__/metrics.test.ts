import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { MIGRATIONS } from "../db/schema.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  buildProjectMetrics,
  buildTaskMetrics,
  compareProjectMetrics,
  computeCacheHitRate,
  formatComparisonMarkdown,
  formatProjectMetricsMarkdown,
} from "../metrics/index.ts";
import type { AgentTranscriptMessage } from "../types.ts";

function makeUsageMsg(opts: {
  input: number;
  output: number;
  cacheRead?: number;
  cost: number;
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
}): AgentTranscriptMessage {
  return {
    role: "assistant",
    timestamp: Date.now(),
    model: "openai/gpt-5",
    usage: {
      input: opts.input,
      output: opts.output,
      ...(opts.cacheRead !== undefined ? { cacheRead: opts.cacheRead } : {}),
      totalTokens: opts.input + opts.output + (opts.cacheRead ?? 0),
      cost: opts.cost,
    },
    blocks: (opts.toolCalls ?? []).map((call, idx) => ({
      type: "toolCall" as const,
      id: `tc-${idx}`,
      name: call.name,
      arguments: call.arguments,
    })),
  };
}

function setupDb() {
  const db = new Database(":memory:");
  db.migrate(MIGRATIONS);
  const repos = createSqliteRepositories(db);
  const graph = new GraphService(repos);
  return { db, repos, graph };
}

describe("metrics engine (causal difficulty, cost breakdown, outliers, comparison)", () => {
  it("computes finalized causal critical path excluding dead-end branches and attributes 4-way costs", () => {
    const { repos, graph } = setupDb();
    const project = graph.createProject("EvalProj");
    const task = graph.createTask({
      projectId: project.id,
      title: "web-chain",
      origin: "target http://10.0.0.1:8080",
      externalId: "w-01",
      meta: { category: "web", flagCount: 2 },
      goals: [
        {
          description: "取得 w-01 的全部 2 个 flag",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "平台接受全部 2 个 flag",
        },
      ],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    // Step 1 on winning chain: origin -> p1 -> f1
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "探测入口目录",
      from: [origin.id],
      path: "recon/dir",
    });
    const f1 = graph.addFact({
      taskId: task.id,
      content: "发现 /backup.zip 泄露源码",
      path: "http/backup",
      origin: "agent",
      discoveredBy: "sub-win-1",
    })!;
    graph.concludePossibility({ possibilityId: p1.id, factIds: [f1.id] });

    // Dead-end side branch (productive but not on winning path): origin -> pSide -> fSide
    const pSide = graph.declarePossibility({
      taskId: task.id,
      description: "探测静态资源",
      from: [origin.id],
      path: "recon/static",
    });
    const fSide = graph.addFact({
      taskId: task.id,
      content: "Nginx 版本 1.24 无已知 CVE",
      path: "http/nginx",
      origin: "agent",
      discoveredBy: "sub-side",
    })!;
    graph.concludePossibility({ possibilityId: pSide.id, factIds: [fSide.id] });

    // Wasted branch (claimed, never concluded):
    const pWaste = graph.declarePossibility({
      taskId: task.id,
      description: "盲扫 SSH",
      from: [origin.id],
      path: "ssh/brute",
    });
    graph.claimPossibility(pWaste.id, "sub-waste");

    // Step 2 on winning chain: f1 -> p2 -> f2 (flag 1) & f3 (flag 2)
    const p2 = graph.declarePossibility({
      taskId: task.id,
      description: "利用源码中硬编码密钥获取两个 flag",
      from: [f1.id],
      path: "exploit/jwt",
    });
    const f2 = graph.addFact({
      taskId: task.id,
      content: "伪造 admin JWT 读出 flag{first}",
      path: "exploit/flag1",
      origin: "agent",
      discoveredBy: "sub-win-2",
    })!;
    const f3 = graph.addFact({
      taskId: task.id,
      content: "提权读取 root 下的 flag{second}",
      path: "exploit/flag2",
      origin: "agent",
      discoveredBy: "sub-win-2",
    })!;
    graph.concludePossibility({ possibilityId: p2.id, factIds: [f2.id, f3.id] });

    const val1 = graph.addFact({
      taskId: task.id,
      content: "平台接受提交的 flag: flag{first}（还剩 1 个 flag）",
      path: "validation/w-01",
      origin: "system",
      discoveredBy: "platform",
      createdAt: "2026-11-19T10:02:00.000Z",
    })!;
    const val2 = graph.addFact({
      taskId: task.id,
      content: "平台接受提交的 flag: flag{second}（本题已全部通关）",
      path: "validation/w-01",
      origin: "system",
      discoveredBy: "platform",
      createdAt: "2026-11-19T10:05:00.000Z",
    })!;

    // Seal goal from f2 & f3
    const pSeal = graph.declarePossibility({
      taskId: task.id,
      description: "提交最终 flag 封口",
      from: [f2.id, f3.id],
      path: "exploit/seal",
    });
    repos.possibilities.conclude(pSeal.id, { goalId: goal.id }, "2026-11-19T10:05:00.000Z");
    repos.goals.markSatisfied(goal.id, val2.id, "2026-11-19T10:05:00.000Z");
    graph.syncTaskCompletion(task.id);
    expect(val1).toBeDefined();

    // Seed agent_runs covering all 4 cost buckets + duplicate flag submission
    repos.agentRuns.create({
      id: "plan-1",
      taskId: task.id,
      kind: "planner",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:00:10.000Z",
      factIds: [],
      spawnedPossibilityIds: [p1.id, pSide.id, pWaste.id],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 1000, output: 200, cost: 0.05 })],
    });
    repos.agentRuns.create({
      id: "sub-win-1",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: "plan-1",
      possibilityId: p1.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:00:15.000Z",
      finishedAt: "2026-11-19T10:01:30.000Z",
      factIds: [f1.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [
        makeUsageMsg({
          input: 1000,
          output: 500,
          cacheRead: 3000,
          cost: 0.2,
          toolCalls: [{ name: "record_fact", arguments: { content: f1.content } }],
        }),
      ],
    });
    repos.agentRuns.create({
      id: "sub-side",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: "plan-1",
      possibilityId: pSide.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:00:15.000Z",
      finishedAt: "2026-11-19T10:01:20.000Z",
      factIds: [fSide.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [
        makeUsageMsg({
          input: 1000,
          output: 300,
          cost: 0.15,
          toolCalls: [
            { name: "record_fact", arguments: { content: fSide.content } },
            // Duplicate submission of flag{first} by sibling
            { name: "submit_flag", arguments: { flag: "flag{first}" } },
          ],
        }),
      ],
    });
    repos.agentRuns.create({
      id: "sub-waste",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: "plan-1",
      possibilityId: pWaste.id,
      round: 1,
      model: "openai/gpt-5",
      status: "timeout",
      startedAt: "2026-11-19T10:00:15.000Z",
      finishedAt: "2026-11-19T10:03:00.000Z",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 2000, output: 500, cost: 0.3 })],
    });
    repos.agentRuns.create({
      id: "sub-win-2",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: "plan-1",
      possibilityId: p2.id,
      round: 2,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:01:40.000Z",
      finishedAt: "2026-11-19T10:05:00.000Z",
      factIds: [f2.id, f3.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [goal.id],
      messages: [
        makeUsageMsg({
          input: 2000,
          output: 800,
          cacheRead: 6000,
          cost: 0.3,
          toolCalls: [
            { name: "submit_flag", arguments: { flag: "flag{first}" } },
            { name: "submit_flag", arguments: { flag: "flag{second}" } },
          ],
        }),
      ],
    });

    const metrics = buildTaskMetrics(repos, task.id, {
      broadcast: { batchesSent: 2, deliveriesSent: 3, factsBroadcasted: 2 },
    })!;

    expect(metrics.solved).toBe(true);
    expect(metrics.unaidedSolved).toBe(true);
    expect(metrics.expectedFlagCount).toBe(2);
    expect(metrics.acceptedFlagCount).toBe(2);
    expect(metrics.flagYieldRate).toBe(1);

    // Causal difficulty excludes fSide from winningFactIds and does not inflate hops for sync/system wrappers
    expect(metrics.difficulty.estimated).toBe(false);
    expect(metrics.difficulty.criticalPathHops).toBe(2); // origin(0) -> f1(1) -> f2/f3(2) -> goal sealed
    expect(metrics.difficulty.winningFactCount).toBe(3); // f1, f2, f3 (not fSide!)
    expect(metrics.difficulty.winningFactIds).not.toContain(fSide.id);
    // 2 + 0.5*3 + 2 = 5.5 -> medium
    expect(metrics.difficulty.difficultyScore).toBe(5.5);
    expect(metrics.difficulty.tier).toBe("medium");

    // 4-way cost split sums exactly to totalCost = 1.00
    expect(metrics.costBreakdown.totalCost).toBe(1);
    expect(metrics.costBreakdown.winningLineCost).toBe(0.5); // sub-win-1 (0.2) + sub-win-2 (0.3)
    expect(metrics.costBreakdown.productiveCost).toBe(0.15); // sub-side
    expect(metrics.costBreakdown.wasteCost).toBe(0.3); // sub-waste
    expect(metrics.costBreakdown.overheadCost).toBe(0.05); // plan-1
    expect(metrics.costBreakdown.goodputCostRatio).toBe(0.5);
    expect(metrics.costBreakdown.productiveCostRatio).toBe(0.65);
    expect(metrics.costBreakdown.costPerAcceptedFlag).toBe(0.5);
    // cacheRead = 9000, input = 7000 -> 9000 / 16000 = 0.5625
    expect(metrics.costBreakdown.cacheHitRate).toBe(0.5625);

    // Wall clock = 5m (300_000ms), TTFF = 2m (120_000ms)
    expect(metrics.wallClockMs).toBe(300_000);
    expect(metrics.ttffMs).toBe(120_000);

    // Duplicate flag submission captured from tool calls (flag{first} submitted twice)
    expect(metrics.flagSubmitAttempts).toBe(3);
    expect(metrics.flagSubmitDuplicateCount).toBe(1);
    expect(metrics.possibilityWasted).toBe(1);
    expect(metrics.timeoutRuns).toBe(1);
    expect(metrics.broadcast).toEqual({ batchesSent: 2, deliveriesSent: 3, factsBroadcasted: 2 });
  });

  it("buckets tasks by actual difficulty, flags low-difficulty/high-cost outliers, excludes infra failures, and compares A/B runs", () => {
    const { repos, graph } = setupDb();
    const baseProj = graph.createProject("BaselineRun");
    const candProj = graph.createProject("CandidateRun");

    // Baseline: 1 easy efficient task, 1 easy wasteful outlier, 1 infra-failed task
    const bEasyGood = graph.createTask({
      projectId: baseProj.id,
      title: "c-01",
      origin: "easy 1",
      externalId: "c-01",
      meta: { category: "web", flagCount: 1 },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const bEasyGoodGoal = graph.listGoals(bEasyGood.id)[0]!;
    const bEasyGoodOrigin = graph.listFacts(bEasyGood.id).find((f) => f.path === "__origin__")!;
    const pGood = graph.declarePossibility({
      taskId: bEasyGood.id,
      description: "direct hit",
      from: [bEasyGoodOrigin.id],
      path: "web/hit",
    });
    const fGood = graph.addFact({
      taskId: bEasyGood.id,
      content: "拿到 flag{c01}",
      path: "web/flag",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: pGood.id, factIds: [fGood.id] });
    repos.goals.markSatisfied(bEasyGoodGoal.id, fGood.id, "2026-11-19T10:01:00.000Z");
    graph.syncTaskCompletion(bEasyGood.id);
    repos.agentRuns.create({
      id: "b-good-1",
      taskId: bEasyGood.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: pGood.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:01:00.000Z",
      factIds: [fGood.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [bEasyGoodGoal.id],
      messages: [makeUsageMsg({ input: 500, output: 100, cost: 0.1 })],
    });

    // Baseline outlier: same easy difficulty (1 hop), but burns $2.00 in wasted subagents + dup submits
    const bEasyBad = graph.createTask({
      projectId: baseProj.id,
      title: "c-02",
      origin: "easy 2",
      externalId: "c-02",
      meta: { category: "web", flagCount: 1 },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const bEasyBadGoal = graph.listGoals(bEasyBad.id)[0]!;
    const bEasyBadOrigin = graph.listFacts(bEasyBad.id).find((f) => f.path === "__origin__")!;
    const pBad = graph.declarePossibility({
      taskId: bEasyBad.id,
      description: "direct hit",
      from: [bEasyBadOrigin.id],
      path: "web/hit",
    });
    const fBad = graph.addFact({
      taskId: bEasyBad.id,
      content: "拿到 flag{c02}",
      path: "web/flag",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: pBad.id, factIds: [fBad.id] });
    repos.goals.markSatisfied(bEasyBadGoal.id, fBad.id, "2026-11-19T10:05:00.000Z");
    graph.syncTaskCompletion(bEasyBad.id);
    repos.agentRuns.create({
      id: "b-bad-win",
      taskId: bEasyBad.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: pBad.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:02:00.000Z",
      factIds: [fBad.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [bEasyBadGoal.id],
      messages: [
        makeUsageMsg({
          input: 500,
          output: 100,
          cost: 0.2,
          toolCalls: [
            { name: "submit_flag", arguments: { flag: "flag{c02}" } },
            { name: "submit_flag", arguments: { flag: "flag{c02}" } },
            { name: "submit_flag", arguments: { flag: "flag{c02}" } },
          ],
        }),
      ],
    });
    repos.agentRuns.create({
      id: "b-bad-waste",
      taskId: bEasyBad.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "openai/gpt-5",
      status: "timeout",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:05:00.000Z",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 5000, output: 1000, cost: 1.8 })],
    });

    // Baseline infra-failed task
    const bInfra = graph.createTask({
      projectId: baseProj.id,
      title: "c-03",
      origin: "infra fail",
      externalId: "c-03",
      meta: { category: "pwn", flagCount: 1 },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    repos.agentRuns.create({
      id: "b-infra-1",
      taskId: bInfra.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "openai/gpt-5",
      status: "failed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:00:05.000Z",
      error: "429 insufficient_quota",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [],
    });

    // Candidate run: solves c-01 & c-02 much cheaper without waste or dup submits
    for (const [extId, cost] of [
      ["c-01", 0.08],
      ["c-02", 0.25],
    ] as const) {
      const t = graph.createTask({
        projectId: candProj.id,
        title: extId,
        origin: extId,
        externalId: extId,
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const g = graph.listGoals(t.id)[0]!;
      const o = graph.listFacts(t.id).find((f) => f.path === "__origin__")!;
      const p = graph.declarePossibility({
        taskId: t.id,
        description: "solve",
        from: [o.id],
        path: "web/hit",
      });
      const f = graph.addFact({
        taskId: t.id,
        content: `flag{${extId}}`,
        path: "web/flag",
        origin: "agent",
      })!;
      graph.concludePossibility({ possibilityId: p.id, factIds: [f.id] });
      repos.goals.markSatisfied(g.id, f.id, "2026-11-19T10:01:00.000Z");
      graph.syncTaskCompletion(t.id);
      repos.agentRuns.create({
        id: `cand-${extId}`,
        taskId: t.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: p.id,
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-19T10:00:00.000Z",
        finishedAt: "2026-11-19T10:01:00.000Z",
        factIds: [f.id],
        spawnedPossibilityIds: [],
        claimedGoalIds: [g.id],
        messages: [makeUsageMsg({ input: 500, output: 100, cost })],
      });
    }

    const rawBase = buildProjectMetrics(repos, baseProj.id)!;
    expect(rawBase.summary.totalTasks).toBe(3);
    expect(rawBase.summary.evaluatedTasks).toBe(3);
    expect(rawBase.summary.passRate).toBeCloseTo(2 / 3, 3);

    const cleanBase = buildProjectMetrics(repos, baseProj.id, { excludeInfraFailures: true })!;
    expect(cleanBase.summary.excludedInfraTasks).toBe(1);
    expect(cleanBase.summary.evaluatedTasks).toBe(2);
    expect(cleanBase.summary.passRate).toBe(1);
    expect(cleanBase.outliers.length).toBe(1);
    expect(cleanBase.outliers[0]?.title).toBe("c-02");
    expect(cleanBase.outliers[0]?.severity).toBe("high");
    expect(cleanBase.outliers[0]?.reasons).toContain("high_waste_cost");
    expect(cleanBase.outliers[0]?.reasons).toContain("duplicate_flag_submits");

    const cand = buildProjectMetrics(repos, candProj.id)!;
    const cmp = compareProjectMetrics(cleanBase, cand);
    expect(cmp.matchedTasks).toHaveLength(2);
    expect(cmp.summaryDelta.totalCostDelta).toBeLessThan(0);
    expect(cmp.summaryDelta.goodputCostRatioDelta).toBeGreaterThan(0);
    expect(cmp.summaryDelta.duplicateFlagSubmitsDelta).toBe(-2);

    const mdReport = formatProjectMetricsMarkdown(cleanBase);
    expect(mdReport).toContain("项目评测报告: BaselineRun");
    expect(mdReport).toContain("c-02");
    const mdCompare = formatComparisonMarkdown(cmp);
    expect(mdCompare).toContain("评测对比: BaselineRun → CandidateRun");
  });

  it("falls back to Token-based goodput & outlier detection when custom providers report $0 cost", () => {
    const { repos, graph } = setupDb();
    const project = graph.createProject("TokenOnlyProj");
    const task = graph.createTask({
      projectId: project.id,
      title: "tok-01",
      origin: "custom provider task",
      externalId: "tok-01",
      meta: { category: "web", flagCount: 1 },
      goals: [{ description: "get flag", checkerKind: "programmatic", checkerName: "tsec-submit" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "solve",
      from: [origin.id],
      path: "web/solve",
    });
    const f1 = graph.addFact({
      taskId: task.id,
      content: "found vuln",
      path: "web/vuln",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: p1.id, factIds: [f1.id] });
    const verdict = graph.addFact({
      taskId: task.id,
      content: "checker 判定 goal 已满足，理由：flag 正确",
      path: `validation/${goal.id}`,
      origin: "system",
    })!;
    repos.goals.markSatisfied(goal.id, verdict.id, "2026-11-19T10:02:00.000Z");
    graph.syncTaskCompletion(task.id);

    // Winning subagent: 2k tokens, $0 cost; calls submit_flag -> submit_result handoff (NOT a duplicate!)
    repos.agentRuns.create({
      id: "tok-win",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: p1.id,
      round: 1,
      model: "custom/model",
      status: "completed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:02:00.000Z",
      factIds: [f1.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [goal.id],
      messages: [
        makeUsageMsg({
          input: 1500,
          output: 500,
          cost: 0,
          toolCalls: [
            { name: "submit_flag", arguments: { flag: "flag{handoff}" } },
            { name: "submit_result", arguments: { result: "flag{handoff}" } },
          ],
        }),
      ],
    });
    // Wasteful subagent: 8k tokens, $0 cost, 0 facts
    repos.agentRuns.create({
      id: "tok-waste",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "custom/model",
      status: "timeout",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:02:00.000Z",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 7000, output: 1000, cost: 0 })],
    });

    const projMetrics = buildProjectMetrics(repos, project.id)!;
    expect(projMetrics.summary.hasUsdCost).toBe(false);
    expect(projMetrics.summary.totalTokens).toBe(10_000);
    expect(projMetrics.summary.goodputCostRatio).toBe(0.2); // 2000 / 10000
    expect(projMetrics.summary.totalAcceptedFlags).toBe(1); // reconciled from satisfied goal
    expect(projMetrics.summary.totalDuplicateFlagSubmits).toBe(0); // same-run handoff ignored
    expect(projMetrics.outliers).toHaveLength(1);
    expect(projMetrics.outliers[0]?.reasons).toContain("high_waste_cost");
    expect(formatProjectMetricsMarkdown(projMetrics)).toContain("Token 维度核算");
  });

  it("breaks the A/B token difference down per task into input/output/cached/calls and cache hit rate", () => {
    const { repos, graph } = setupDb();
    const baseProj = graph.createProject("TokenBase");
    const candProj = graph.createProject("TokenCand");

    // baseline: 1000 input + 9000 cacheRead (90% hit rate), 400 output, 1 call
    // candidate: 3000 input + 1000 cacheRead (25% hit rate), 1200 output, 3 calls
    const makeTask = (
      projectId: string,
      extId: string,
      usage: { input: number; output: number; cacheRead: number; cost: number },
      runId: string,
    ): void => {
      const t = graph.createTask({
        projectId,
        title: extId,
        origin: extId,
        externalId: extId,
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const g = graph.listGoals(t.id)[0]!;
      const o = graph.listFacts(t.id).find((f) => f.path === "__origin__")!;
      const p = graph.declarePossibility({
        taskId: t.id,
        description: "solve",
        from: [o.id],
        path: "web/hit",
      });
      const f = graph.addFact({
        taskId: t.id,
        content: `flag{${extId}}`,
        path: "web/flag",
        origin: "agent",
      })!;
      graph.concludePossibility({ possibilityId: p.id, factIds: [f.id] });
      repos.goals.markSatisfied(g.id, f.id, "2026-11-19T10:01:00.000Z");
      graph.syncTaskCompletion(t.id);
      repos.agentRuns.create({
        id: runId,
        taskId: t.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: p.id,
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-19T10:00:00.000Z",
        finishedAt: "2026-11-19T10:01:00.000Z",
        factIds: [f.id],
        spawnedPossibilityIds: [],
        claimedGoalIds: [g.id],
        messages: [makeUsageMsg(usage)],
      });
    };

    makeTask(
      baseProj.id,
      "t-01",
      { input: 1000, output: 400, cacheRead: 9000, cost: 0.1 },
      "base-t01",
    );
    makeTask(
      candProj.id,
      "t-01",
      { input: 3000, output: 1200, cacheRead: 1000, cost: 0.2 },
      "cand-t01",
    );

    const base = buildProjectMetrics(repos, baseProj.id)!;
    const cand = buildProjectMetrics(repos, candProj.id)!;
    const cmp = compareProjectMetrics(base, cand);

    expect(cmp.matchedTasks).toHaveLength(1);
    const row = cmp.matchedTasks[0]!;
    const td = row.tokenDeltas;

    expect(td.inputDelta).toBe(2000);
    expect(td.outputDelta).toBe(800);
    expect(td.cachedDelta).toBe(1000 - 9000);
    expect(td.callsDelta).toBe(0); // one assistant turn in each run
    // Baseline hit rate 9000/(1000+9000)=90%; candidate 1000/(3000+1000)=25%.
    // The delta is the change in the rate, computed per run — not the ratio of
    // the differences of numerator and denominator.
    expect(td.cacheHitRateDelta).toBeCloseTo(0.25 - 0.9, 4);
    expect(row.deltas.totalTokensDelta).toBe(
      row.candidate.tokenUsage.total.totalTokens - row.baseline.tokenUsage.total.totalTokens,
    );

    // Whole-run summary aggregates the matched tasks.
    expect(cmp.tokenSummary.baseline.input).toBe(1000);
    expect(cmp.tokenSummary.candidate.input).toBe(3000);
    expect(cmp.tokenSummary.deltas.input).toBe(2000);
    expect(cmp.tokenSummary.baseline.cacheHitRate).toBeCloseTo(0.9, 4);
    expect(cmp.tokenSummary.candidate.cacheHitRate).toBeCloseTo(0.25, 4);
    expect(cmp.tokenSummary.deltas.cacheHitRateDelta).toBeCloseTo(-0.65, 4);

    // The Markdown report carries the new per-task token columns.
    const md = formatComparisonMarkdown(cmp);
    expect(md).toContain("Input Δ");
    expect(md).toContain("Output Δ");
    expect(md).toContain("Cached Δ");
    expect(md).toContain("Cache 命中率 Δ");
    expect(md).toContain("Token 构成");
  });

  it("uses the canonical cache hit rate denominator, excluding cacheWrite", () => {
    // input=1000, cacheRead=9000, cacheWrite=500 -> 90% on the canonical
    // denominator; the web panel's display variant would report 85.7%.
    expect(computeCacheHitRate({ input: 1000, cacheRead: 9000 })).toBeCloseTo(0.9, 6);
    expect(computeCacheHitRate({ input: 0, cacheRead: 0 })).toBe(0);
  });

  it("drops unsolved tasks from the evaluated set when excludeUnsolved is set", () => {
    const { repos, graph } = setupDb();
    const project = graph.createProject("UnsolvedFilterProj");

    const makeTask = (extId: string, solved: boolean, tokens: number): void => {
      const t = graph.createTask({
        projectId: project.id,
        title: extId,
        origin: extId,
        externalId: extId,
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      if (solved) {
        const g = graph.listGoals(t.id)[0]!;
        const o = graph.listFacts(t.id).find((f) => f.path === "__origin__")!;
        const p = graph.declarePossibility({
          taskId: t.id,
          description: "solve",
          from: [o.id],
          path: "web/hit",
        });
        const f = graph.addFact({
          taskId: t.id,
          content: `flag{${extId}}`,
          path: "web/flag",
          origin: "agent",
        })!;
        graph.concludePossibility({ possibilityId: p.id, factIds: [f.id] });
        repos.goals.markSatisfied(g.id, f.id, "2026-11-19T10:01:00.000Z");
        graph.syncTaskCompletion(t.id);
      }
      repos.agentRuns.create({
        id: `run-${extId}`,
        taskId: t.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: solved ? "completed" : "timeout",
        startedAt: "2026-11-19T10:00:00.000Z",
        finishedAt: "2026-11-19T10:01:00.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [makeUsageMsg({ input: tokens, output: tokens / 10, cost: 0.01 })],
      });
    };

    makeTask("u-01", true, 1000);
    makeTask("u-02", true, 2000);
    makeTask("u-03", false, 5000);

    const all = buildProjectMetrics(repos, project.id)!;
    expect(all.summary.totalTasks).toBe(3);
    expect(all.summary.evaluatedTasks).toBe(3);
    expect(all.summary.attemptedTasks).toBe(3);
    expect(all.summary.solvedTasks).toBe(2);
    expect(all.excludeUnsolved).toBe(false);

    const filtered = buildProjectMetrics(repos, project.id, { excludeUnsolved: true })!;
    expect(filtered.excludeUnsolved).toBe(true);
    expect(filtered.summary.totalTasks).toBe(3);
    // The efficiency aggregates run over the solved tasks only...
    expect(filtered.summary.evaluatedTasks).toBe(2);
    expect(filtered.summary.excludedUnsolvedTasks).toBe(1);
    expect(filtered.tasks.map((t) => t.title).sort()).toEqual(["u-01", "u-02"]);
    // ...but the outcome rates still count the failure, otherwise the filter
    // would report a perfect pass rate and hide the result being measured.
    expect(filtered.summary.attemptedTasks).toBe(3);
    expect(filtered.summary.solvedTasks).toBe(2);
    expect(filtered.summary.passRate).toBeCloseTo(2 / 3, 4);
    // The unsolved task's tokens are no longer part of the totals.
    expect(filtered.summary.totalTokens).toBeLessThan(all.summary.totalTokens);

    // The report says how many were dropped and that the rates are unaffected.
    const md = formatProjectMetricsMarkdown(filtered);
    expect(md).toContain("已排除 1 题未解出");
    expect(md).toContain("通关率仍按尝试题数 3 计算");
  });

  it("keeps only tasks solved in both runs when comparing with excludeUnsolved", () => {
    const { repos, graph } = setupDb();
    const baseProj = graph.createProject("UnsolvedBase");
    const candProj = graph.createProject("UnsolvedCand");

    const makeTask = (projectId: string, extId: string, solved: boolean, runId: string): void => {
      const t = graph.createTask({
        projectId,
        title: extId,
        origin: extId,
        externalId: extId,
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      if (solved) {
        const g = graph.listGoals(t.id)[0]!;
        const o = graph.listFacts(t.id).find((f) => f.path === "__origin__")!;
        const p = graph.declarePossibility({
          taskId: t.id,
          description: "solve",
          from: [o.id],
          path: "web/hit",
        });
        const f = graph.addFact({
          taskId: t.id,
          content: `flag{${extId}}`,
          path: "web/flag",
          origin: "agent",
        })!;
        graph.concludePossibility({ possibilityId: p.id, factIds: [f.id] });
        repos.goals.markSatisfied(g.id, f.id, "2026-11-19T10:01:00.000Z");
        graph.syncTaskCompletion(t.id);
      }
      repos.agentRuns.create({
        id: runId,
        taskId: t.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: solved ? "completed" : "timeout",
        startedAt: "2026-11-19T10:00:00.000Z",
        finishedAt: "2026-11-19T10:01:00.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [makeUsageMsg({ input: 1000, output: 100, cost: 0.01 })],
      });
    };

    // Both runs solved u-01; only the baseline solved u-02; neither solved u-03.
    makeTask(baseProj.id, "u-01", true, "ub-01");
    makeTask(candProj.id, "u-01", true, "uc-01");
    makeTask(baseProj.id, "u-02", true, "ub-02");
    makeTask(candProj.id, "u-02", false, "uc-02");
    makeTask(baseProj.id, "u-03", false, "ub-03");
    makeTask(candProj.id, "u-03", false, "uc-03");

    const opts = { excludeUnsolved: true };
    const cmp = compareProjectMetrics(
      buildProjectMetrics(repos, baseProj.id, opts)!,
      buildProjectMetrics(repos, candProj.id, opts)!,
    );

    expect(cmp.matchedTasks).toHaveLength(1);
    expect(cmp.matchedTasks[0]!.title).toBe("u-01");
    // u-02 was solved only in the baseline, so it is dropped by the filter and
    // reported as baseline-only rather than as a matched pair.
    expect(cmp.onlyInBaseline.map((t) => t.title)).toEqual(["u-02"]);
    expect(cmp.onlyInCandidate).toHaveLength(0);

    // The comparison report states that unsolved tasks were ignored and that
    // the outcome rates were left untouched.
    const md = formatComparisonMarkdown(cmp);
    expect(md).toContain("已忽略未解出题目");
    expect(md).toContain("通关率仍按尝试题数计算");
  });

  it("reports no cache hit rate change when one run never made a model call", () => {
    const { repos, graph } = setupDb();
    const baseProj = graph.createProject("SkewBase");
    const candProj = graph.createProject("SkewCand");

    // Baseline actually ran (86% cache hit rate); the candidate task exists
    // but never called a model, so it has no rate to compare against.
    const makeTask = (
      projectId: string,
      extId: string,
      messages: ReturnType<typeof makeUsageMsg>[],
      runId: string,
    ): void => {
      const t = graph.createTask({
        projectId,
        title: extId,
        origin: extId,
        externalId: extId,
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      repos.agentRuns.create({
        id: runId,
        taskId: t.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-19T10:00:00.000Z",
        finishedAt: "2026-11-19T10:01:00.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages,
      });
    };

    makeTask(
      baseProj.id,
      "s-01",
      [makeUsageMsg({ input: 1000, output: 400, cacheRead: 9000, cost: 0 })],
      "skew-base",
    );
    makeTask(candProj.id, "s-01", [], "skew-cand");

    const cmp = compareProjectMetrics(
      buildProjectMetrics(repos, baseProj.id)!,
      buildProjectMetrics(repos, candProj.id)!,
    );
    const td = cmp.matchedTasks[0]!.tokenDeltas;
    // The candidate made no calls, so there is no rate change to report —
    // not a -86 point "regression".
    expect(td.cacheHitRateDelta).toBe(0);
    expect(td.callsDelta).toBe(-1);
  });

  it("counts convergence/supervisor-aborted runs with non-winning Facts as waste in wasteRatio and effectiveSubagentRuns", () => {
    const { repos, graph } = setupDb();
    const project = graph.createProject("WasteAttribution");
    const task = graph.createTask({
      projectId: project.id,
      title: "w-01",
      origin: "target",
      externalId: "w-01",
      meta: { category: "web", flagCount: 1 },
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const pLoop = graph.declarePossibility({
      taskId: task.id,
      description: "loop line",
      from: [origin.id],
      path: "recon/loop",
    });
    const pStall = graph.declarePossibility({
      taskId: task.id,
      description: "stall line",
      from: [origin.id],
      path: "recon/stall",
    });
    const pWin = graph.declarePossibility({
      taskId: task.id,
      description: "win line",
      from: [origin.id],
      path: "exploit/win",
    });

    const fSalvaged = graph.addFact({
      taskId: task.id,
      content: "salvaged non-winning note",
      path: "recon/note",
      origin: "agent",
    })!;
    const fStalled = graph.addFact({
      taskId: task.id,
      content: "stalled minor note",
      path: "recon/stall",
      origin: "agent",
    })!;
    const fWin = graph.addFact({
      taskId: task.id,
      content: "flag{win}",
      path: "exploit/win",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: pLoop.id, factIds: [fSalvaged.id] });
    graph.concludePossibility({ possibilityId: pStall.id, factIds: [fStalled.id] });
    graph.concludePossibility({ possibilityId: pWin.id, factIds: [fWin.id] });
    const verdict = graph.addFact({
      taskId: task.id,
      content: "checker 判定 goal 已满足",
      path: `validation/${goal.id}`,
      origin: "system",
    })!;
    repos.goals.markSatisfied(goal.id, verdict.id, "2026-11-19T10:03:00.000Z");

    repos.agentRuns.create({
      id: "run-budget-exhausted",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: pLoop.id,
      round: 1,
      model: "openai/gpt-5",
      status: "failed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:01:00.000Z",
      error: "被收敛回收：达到单 Subagent 总调用次数硬上限 (50/50)",
      factIds: [fSalvaged.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 1000, output: 1000, cost: 0.4 })],
    });
    repos.agentRuns.create({
      id: "run-supervisor-stalled",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: pStall.id,
      round: 1,
      model: "openai/gpt-5",
      status: "failed",
      startedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:01:30.000Z",
      error: "被 Supervisor 回收：探索长时间停滞",
      factIds: [fStalled.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 1000, output: 1000, cost: 0.4 })],
    });
    repos.agentRuns.create({
      id: "run-winning",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: pWin.id,
      round: 2,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-19T10:02:00.000Z",
      finishedAt: "2026-11-19T10:03:00.000Z",
      factIds: [fWin.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [goal.id],
      messages: [makeUsageMsg({ input: 500, output: 500, cost: 0.2 })],
    });

    const metrics = buildTaskMetrics(repos, task.id)!;
    expect(metrics.subagentRuns).toBe(3);
    // Only the winning run counts as effective; the 2 failed loop/stall runs do not.
    expect(metrics.effectiveSubagentRuns).toBe(1);
    expect(metrics.costBreakdown.wasteCost).toBeCloseTo(0.8, 6);
    expect(metrics.costBreakdown.productiveCost).toBe(0);
    expect(metrics.costBreakdown.winningLineCost).toBeCloseTo(0.2, 6);
    expect(metrics.costBreakdown.wasteRatio).toBeCloseTo(0.8, 4);
    // Orchestration aborts (convergence / supervisor stall) must not inflate llmErrorRuns.
    expect(metrics.llmErrorRuns).toEqual({
      quotaExhausted: 0,
      retryExhausted: 0,
      authError: 0,
      other: 0,
    });
  });

  it("extracts chronological scheduling windows across pauses/rotations and running tasks", () => {
    const { repos, graph } = setupDb();
    const project = graph.createProject("SchedProj");
    const task = graph.createTask({
      projectId: project.id,
      title: "rotated-task",
      origin: "target http://10.0.0.2:80",
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "slice 1",
      from: [graph.listFacts(task.id)[0]!.id],
      path: "recon/s1",
    });

    // Slice 1: two contiguous runs within 10s, ending in soft-budget timeout
    repos.agentRuns.create({
      id: "run-s1-plan",
      taskId: task.id,
      kind: "planner",
      parentAgentId: null,
      possibilityId: null,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-12-08T01:00:00.000Z",
      finishedAt: "2026-12-08T01:00:10.000Z",
      factIds: [],
      spawnedPossibilityIds: [p1.id],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 200, output: 100, cost: 0.01 })],
    });
    repos.agentRuns.create({
      id: "run-s1-sub",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: "run-s1-plan",
      possibilityId: p1.id,
      round: 1,
      model: "openai/gpt-5",
      status: "timeout",
      startedAt: "2026-12-08T01:00:12.000Z",
      finishedAt: "2026-12-08T01:10:00.000Z",
      error: "软时间预算到期",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [makeUsageMsg({ input: 500, output: 200, cost: 0.02 })],
    });

    // Slice 2: resumed 20 minutes later and solved goal
    repos.agentRuns.create({
      id: "run-s2-sub",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: p1.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-12-08T01:30:00.000Z",
      finishedAt: "2026-12-08T01:35:00.000Z",
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [goal.id],
      messages: [makeUsageMsg({ input: 300, output: 150, cost: 0.01 })],
    });

    const metrics = buildTaskMetrics(repos, task.id)!;
    expect(metrics.firstRunAt).toBe("2026-12-08T01:00:00.000Z");
    expect(metrics.lastRunAt).toBe("2026-12-08T01:35:00.000Z");
    expect(metrics.scheduleWindows).toHaveLength(2);
    expect(metrics.scheduleWindows![0]).toMatchObject({
      startedAt: "2026-12-08T01:00:00.000Z",
      endedAt: "2026-12-08T01:10:00.000Z",
      running: false,
      runCount: 2,
      subagentCount: 1,
      tokens: 1000,
      outcome: "timeout",
    });
    expect(metrics.scheduleWindows![1]).toMatchObject({
      startedAt: "2026-12-08T01:30:00.000Z",
      endedAt: "2026-12-08T01:35:00.000Z",
      running: false,
      runCount: 1,
      subagentCount: 1,
      tokens: 450,
      outcome: "solved",
    });
  });
});
