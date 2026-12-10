import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry, type GoalChecker } from "../checker/types.ts";
import { parseJudgeOutput } from "../checker/llm-judge.ts";

/**
 * Checker behaviour (spec §6).
 *
 * The rule that distinguishes Suisei from Cairn: **the checker's verdict is
 * authoritative, and a failed verdict is recorded as a Fact.** A failed
 * judgment rules out a direction — it must never be silently dropped, or the
 * same dead end gets explored twice.
 */
describe("checker service", () => {
  let db: Database;
  let graph: GraphService;
  let registry: CheckerRegistry;
  let checker: CheckerService;

  beforeEach(() => {
    db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    registry = new CheckerRegistry();
    checker = new CheckerService(graph, repos, registry);
  });

  const setupTask = (checkerKind: "programmatic" | "manual" = "programmatic") => {
    const project = graph.createProject("P");
    return graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "origin",
      goals: [{ description: "拿到 flag", checkerKind, checkerName: "ctf-submit" }],
    });
  };

  it("records a passing judgment as a Fact and seals the Goal", async () => {
    const task = setupTask();
    const goal = graph.listGoals(task.id)[0]!;

    const validator: GoalChecker = {
      name: "ctf-submit",
      async verify() {
        return { passed: true, reason: "平台返回正确" };
      },
    };
    registry.register(validator);

    const outcome = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{abc}",
    });

    expect(outcome.passed).toBe(true);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
    expect(graph.getTask(task.id)?.status).toBe("finished");
    // The judgment reason is recorded as a Fact.
    const facts = graph.listFacts(task.id);
    const judgment = facts.find((f) => f.path === `validation/${goal.id}`);
    expect(judgment).toBeDefined();
    expect(judgment?.content).toContain("平台返回正确");
  });

  it("records a FAILED judgment as a Fact and does not seal the Goal", async () => {
    const task = setupTask();
    const goal = graph.listGoals(task.id)[0]!;

    const validator: GoalChecker = {
      name: "ctf-submit",
      async verify() {
        return { passed: false, reason: "flag 错误" };
      },
    };
    registry.register(validator);

    const outcome = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{wrong}",
    });

    expect(outcome.passed).toBe(false);
    // The Goal stays open.
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
    expect(graph.getTask(task.id)?.status).toBe("active");
    // But the failure IS recorded — it rules out the direction.
    const facts = graph.listFacts(task.id);
    const judgment = facts.find((f) => f.path === `validation/${goal.id}`);
    expect(judgment).toBeDefined();
    expect(judgment?.content).toContain("flag 错误");
  });

  it("passes the result and the Fact list to the checker", async () => {
    const task = setupTask();
    const goal = graph.listGoals(task.id)[0]!;
    graph.addFact({ taskId: task.id, content: "证据内容", path: "recon" });

    let seenResult: string | null | undefined;
    let seenCandidate: string | null | undefined;
    let seenFactCount = 0;
    const validator: GoalChecker = {
      name: "ctf-submit",
      async verify(ctx) {
        seenResult = ctx.result;
        seenCandidate = ctx.candidate;
        seenFactCount = ctx.facts.length;
        return { passed: false, reason: "nope" };
      },
    };
    registry.register(validator);

    await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{xyz}",
    });
    expect(seenResult).toBe("flag{xyz}");
    // `candidate` stays as an alias for callers that think in terms of
    // "submitting an answer".
    expect(seenCandidate).toBe("flag{xyz}");
    expect(seenFactCount).toBeGreaterThan(0);
  });

  it("degrades to a recorded failure when the checker is unavailable", async () => {
    const task = setupTask("programmatic");
    const goal = graph.listGoals(task.id)[0]!;
    // No validator registered.
    const outcome = await checker.check({ taskId: task.id, goalId: goal.id });
    expect(outcome.passed).toBe(false);
    expect(outcome.reason).toMatch(/未找到 checker/);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
    // The degradation itself is recorded.
    expect(graph.listFacts(task.id).some((f) => f.path === `validation/${goal.id}`)).toBe(true);
  });

  it("never auto-satisfies a manual Goal", async () => {
    const task = setupTask("manual");
    const goal = graph.listGoals(task.id)[0]!;
    const outcome = await checker.check({ taskId: task.id, goalId: goal.id });
    expect(outcome.passed).toBe(false);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
  });

  it("writes the judgment Fact before sealing the Possibility", async () => {
    const task = setupTask();
    const goal = graph.listGoals(task.id)[0]!;
    const source = graph.addFact({
      taskId: task.id,
      content: "前置事实",
      path: "recon",
    })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "封口方向",
      from: [source.id],
    });

    const validator: GoalChecker = {
      name: "ctf-submit",
      async verify() {
        return { passed: true, reason: "ok" };
      },
    };
    registry.register(validator);

    await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{ok}",
      possibilityId: possibility.id,
    });

    // The Possibility points at the Goal, and the sealing Fact exists.
    const concluded = graph.getPossibility(possibility.id);
    expect(concluded?.toGoalId).toBe(goal.id);
    expect(graph.getGoal(goal.id)?.satisfiedByFactId).toBeTruthy();
    expect(graph.getFact(graph.getGoal(goal.id)?.satisfiedByFactId ?? "")).toBeDefined();
  });

  it("declares a sealing edge when the Possibility already concluded", async () => {
    // Conclusion is terminal, so a Possibility that already points at a
    // Fact cannot also carry the Goal edge. A dedicated sealing
    // Possibility is declared instead — the Goal is still sealed by
    // exactly one Possibility.
    const task = setupTask();
    const goal = graph.listGoals(task.id)[0]!;
    const source = graph.addFact({
      taskId: task.id,
      content: "前置事实",
      path: "recon",
    })!;
    const possibility = graph.declarePossibility({
      taskId: task.id,
      description: "已结案的方向",
      from: [source.id],
    });
    const produced = graph.addFact({
      taskId: task.id,
      content: "探索产出的事实",
      path: "recon",
    })!;
    graph.concludePossibility({
      possibilityId: possibility.id,
      factId: produced.id,
    });

    const validator: GoalChecker = {
      name: "ctf-submit",
      async verify() {
        return { passed: true, reason: "ok" };
      },
    };
    registry.register(validator);

    const outcome = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{ok}",
      possibilityId: possibility.id,
    });

    expect(outcome.passed).toBe(true);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
    // The original Possibility keeps its Fact edge.
    expect(graph.getPossibility(possibility.id)?.toFactId).toBe(produced.id);
    // A separate sealing Possibility was declared.
    expect(outcome.sealingPossibilityId).toBeTruthy();
    expect(outcome.sealingPossibilityId).not.toBe(possibility.id);
    expect(graph.getPossibility(outcome.sealingPossibilityId!)?.toGoalId).toBe(goal.id);
  });

  it("transitions to finished when all non-manual goals pass checker and reverts if a goal is added", async () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "Multi-goal",
      origin: "origin",
      goals: [
        { description: "g1", checkerKind: "programmatic", checkerName: "ctf-submit" },
        { description: "g2", checkerKind: "llm", criteria: "evidence exists" },
      ],
    });
    const [g1, g2] = graph.listGoals(task.id);
    registry.register({
      name: "ctf-submit",
      async verify() {
        return { passed: true, reason: "flag ok" };
      },
    });

    await checker.check({ taskId: task.id, goalId: g1!.id, result: "flag{1}" });
    expect(graph.getTask(task.id)?.status).toBe("active");

    await checker.commitVerdict({
      taskId: task.id,
      goalId: g2!.id,
      passed: true,
      reason: "llm judge approved",
      checkedBy: "llm-judge",
    });
    expect(graph.getTask(task.id)?.status).toBe("finished");

    // Adding a new open Goal must reopen the task to active.
    graph.addGoal({ taskId: task.id, description: "g3", checkerKind: "manual" });
    expect(graph.getTask(task.id)?.status).toBe("active");
  });

  it("marks status finished for operator manual verdict", async () => {
    const task = setupTask("manual");
    const goal = graph.listGoals(task.id)[0]!;

    await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: true,
      reason: "operator approved manually",
      checkedBy: "operator",
    });
    expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
    expect(graph.getTask(task.id)?.status).toBe("finished");
  });

  it("links passing and failing judgment Facts to supporting evidence Facts", async () => {
    const task = setupTask("programmatic");
    const goal = graph.listGoals(task.id)[0]!;
    const evidence = graph.addFact({
      taskId: task.id,
      content: "leaked config contains candidate flag",
      path: "exploit/sqli",
    })!;

    let verdictToReturn = { passed: false, reason: "wrong flag" };
    registry.register({
      name: "ctf-submit",
      async verify() {
        return verdictToReturn;
      },
    });

    const failed = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{wrong}",
      evidenceFactIds: [evidence.id],
    });
    expect(failed.passed).toBe(false);
    const failEdges = graph
      .getGraph(task.id)
      .possibilities.filter(
        (p) => p.toFactId === failed.fact.id || p.targets?.includes(failed.fact.id),
      );
    expect(failEdges).toHaveLength(1);
    expect(failEdges[0]?.sources).toEqual([evidence.id]);

    const partialCommit = await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: false,
      accepted: true,
      reason: "获得 270 分，还剩 5 个 flag",
      factContent: "flag 已提交（累计 1/6）：还剩 5 个 flag",
    });
    expect(partialCommit.passed).toBe(false);
    expect(partialCommit.accepted).toBe(true);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
    expect(partialCommit.fact.content).toContain("部分成果已提交");
    expect(partialCommit.fact.content).toContain("累计 1/6");

    verdictToReturn = { passed: false, accepted: true, reason: "flag 1 正确，还剩 5 个 flag" };
    const partialCheck = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{part-1}",
      evidenceFactIds: [evidence.id],
    });
    expect(partialCheck.passed).toBe(false);
    expect(partialCheck.accepted).toBe(true);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
    expect(partialCheck.fact.content).toContain("部分成果已提交");
    const partialEdges = graph
      .getGraph(task.id)
      .possibilities.filter(
        (p) => p.toFactId === partialCheck.fact.id || p.targets?.includes(partialCheck.fact.id),
      );
    expect(
      partialEdges.some(
        (p) => p.sources?.includes(evidence.id) && p.description.includes("阶段验证"),
      ),
    ).toBe(true);

    verdictToReturn = { passed: true, reason: "correct flag" };
    const passed = await checker.check({
      taskId: task.id,
      goalId: goal.id,
      result: "flag{real}",
      evidenceFactIds: [evidence.id],
    });
    expect(passed.passed).toBe(true);
    const passEdges = graph
      .getGraph(task.id)
      .possibilities.filter(
        (p) => p.toFactId === passed.fact.id || p.targets?.includes(passed.fact.id),
      );
    expect(passEdges.some((p) => p.sources?.includes(evidence.id))).toBe(true);
  });

  it("reuses existing accepted validation Fact without creating duplicates or re-calling verify on duplicate flag", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    let verifyCalls = 0;
    registry.register({
      name: "tsec-submit",
      async verify(ctx) {
        verifyCalls += 1;
        return {
          passed: false,
          accepted: true,
          reason: `第 ${verifyCalls} 次：获得 450 分`,
          factContent: `平台接受提交的 flag: ${ctx.result}`,
        };
      },
    });
    const checker = new CheckerService(graph, repos, registry);
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [{ description: "get 3 flags", checkerKind: "programmatic", checkerName: "tsec-submit" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const first = await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: false,
      accepted: true,
      reason: "第 2 个 flag 正确，获得 450 分，累计 900 分，还剩 1 个 flag",
      factContent: "平台接受提交的 第 2 个 flag: flag{same-dup-1}（来源: container /tmp/flag.txt）",
      evidenceFactIds: [origin.id],
      checkedBy: "agent_1",
    });
    expect(first.reusedExisting).toBeUndefined();

    // Even if a sibling agent receives a different idempotency message for the same flag,
    // commitVerdict reuses the first validation Fact and does not create a second edge.
    const secondCommit = await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: false,
      accepted: true,
      reason: "该 flag 已提交过，幂等保护触发，当前已解 2/3",
      factContent: "平台接受提交的 flag: flag{same-dup-1}（来源: sibling path）",
      evidenceFactIds: [origin.id],
      checkedBy: "agent_2",
    });
    expect(secondCommit.reusedExisting).toBe(true);
    expect(secondCommit.fact.id).toBe(first.fact.id);
    expect(
      graph.listFacts(task.id).filter((f) => f.path === `validation/${goal.id}`),
    ).toHaveLength(1);
    expect(
      graph
        .getGraph(task.id)
        .possibilities.filter((p) => p.toFactId === first.fact.id && p.creator === "checker"),
    ).toHaveLength(1);

    // checker.judge() short-circuits before calling verify() when the flag is already accepted.
    const judgedDup = await checker.judge({
      goalId: goal.id,
      result: "flag{same-dup-1}",
    });
    expect(judgedDup.accepted).toBe(true);
    expect(judgedDup.passed).toBe(false);
    expect(judgedDup.reason).toContain("无需重复提交");
    expect(verifyCalls).toBe(0);
    db.close();
  });
});

describe("judge output parsing", () => {
  it("parses a JSON verdict", () => {
    const output = parseJudgeOutput('{"passed":true,"reason":"证据充分"}');
    expect(output?.passed).toBe(true);
    expect(output?.reason).toBe("证据充分");
  });

  it("parses a verdict wrapped in prose", () => {
    const output = parseJudgeOutput(
      'After review:\n```json\n{"passed":false,"reason":"证据不足"}\n```\nDone.',
    );
    expect(output?.passed).toBe(false);
    expect(output?.reason).toBe("证据不足");
  });

  it("rejects a verdict with no reason", () => {
    // A judgment without a reason is not auditable, so it is not accepted.
    expect(parseJudgeOutput('{"passed":true}')).toBeUndefined();
  });

  it("falls back to a PASS/FAIL line", () => {
    const output = parseJudgeOutput("PASS: shell 已取得");
    expect(output?.passed).toBe(true);
    expect(output?.reason).toBe("shell 已取得");
  });
});
