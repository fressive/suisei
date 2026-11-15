import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { createSubmitResultTool } from "../checker/submit-result-tool.ts";

/**
 * The `submit_result` tool (spec §4.3c).
 *
 * The Subagent-facing path to the checker. Two properties are load-bearing:
 *
 *  1. **The tool writes nothing.** The main agent is the single writer to
 *     the Fact graph (spec §2). A Subagent that could seal its own Goal
 *     would make the completion state unfalsifiable.
 *  2. **A result is judged once.** A CTF submission or a re-test is not
 *     free, and a platform may rate-limit repeated submits.
 */
describe("submit_result tool", () => {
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

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [{ description: "拿到 flag", checkerKind: "programmatic", checkerName: "v" }],
    });
    return { task, goal: graph.listGoals(task.id)[0]! };
  };

  it("returns the verdict without writing to the graph", async () => {
    const { task, goal } = setup();
    let calls = 0;
    registry.register({
      name: "v",
      async verify() {
        calls++;
        return { passed: true, reason: "平台接受" };
      },
    });

    const tool = createSubmitResultTool({ checker, goals: [goal] });
    const before = graph.listFacts(task.id).length;

    const result = await tool.execute(
      "call-1",
      { goal_id: goal.id, result: "flag{abc}" },
      undefined,
      undefined,
      undefined as never,
    );

    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("通过");
    expect(text).toContain("平台接受");
    expect(calls).toBe(1);

    // Nothing was written: the tool is not a writer.
    expect(graph.listFacts(task.id).length).toBe(before);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
  });

  it("judges the same result only once", async () => {
    const { goal } = setup();
    let calls = 0;
    registry.register({
      name: "v",
      async verify() {
        calls++;
        return { passed: false, reason: "不对" };
      },
    });

    const tool = createSubmitResultTool({ checker, goals: [goal] });
    await tool.execute(
      "call-1",
      { goal_id: goal.id, result: "flag{abc}" },
      undefined,
      undefined,
      undefined as never,
    );
    await tool.execute(
      "call-2",
      { goal_id: goal.id, result: "flag{abc}" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(calls).toBe(1);
  });

  it("judges a different result separately", async () => {
    const { goal } = setup();
    let calls = 0;
    registry.register({
      name: "v",
      async verify() {
        calls++;
        return { passed: false, reason: "不对" };
      },
    });

    const tool = createSubmitResultTool({ checker, goals: [goal] });
    await tool.execute(
      "call-1",
      { goal_id: goal.id, result: "flag{abc}" },
      undefined,
      undefined,
      undefined as never,
    );
    await tool.execute(
      "call-2",
      { goal_id: goal.id, result: "flag{xyz}" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(calls).toBe(2);
  });

  it("rejects an unknown goal id", async () => {
    const { goal } = setup();
    const tool = createSubmitResultTool({ checker, goals: [goal] });
    const result = await tool.execute(
      "call-1",
      { goal_id: "nope", result: "flag{abc}" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("找不到 goal");
  });

  it("rejects an empty result", async () => {
    const { goal } = setup();
    const tool = createSubmitResultTool({ checker, goals: [goal] });
    const result = await tool.execute(
      "call-1",
      { goal_id: goal.id, result: "   " },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
  });

  it("reports the verdict through the callback so the agent can collect it", async () => {
    const { goal } = setup();
    registry.register({
      name: "v",
      async verify() {
        return { passed: true, reason: "ok" };
      },
    });

    const collected: Array<{ goalId: string; result: string; passed: boolean }> = [];
    const tool = createSubmitResultTool({
      checker,
      goals: [goal],
      onVerdict: (verdict) => {
        collected.push(verdict);
      },
    });

    await tool.execute(
      "call-1",
      { goal_id: goal.id, result: "RCE on host-A" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(collected).toHaveLength(1);
    expect(collected[0]?.goalId).toBe(goal.id);
    expect(collected[0]?.result).toBe("RCE on host-A");
    expect(collected[0]?.passed).toBe(true);
  });

  it("instructs the agent to stop exploring when all goals are covered and rejects when aborted", async () => {
    const { goal } = setup();
    let judgeCalls = 0;
    registry.register({
      name: "v",
      async verify() {
        judgeCalls++;
        return { passed: true, reason: "flag 正确" };
      },
    });

    const controller = new AbortController();
    const tool = createSubmitResultTool({
      checker,
      goals: [goal],
      signal: controller.signal,
      shouldStopAfterPass: (goalId) => goalId === goal.id,
    });

    const res = await tool.execute(
      "call-stop",
      { goal_id: goal.id, result: "flag{done}" },
      undefined,
      undefined,
      undefined as never,
    );
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain("通过");
    expect(text).toContain("立即停止继续探测");
    expect(judgeCalls).toBe(1);

    controller.abort("goal_satisfied");
    const abortedRes = await tool.execute(
      "call-after-abort",
      { goal_id: goal.id, result: "flag{other}" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(abortedRes.isError).toBe(true);
    expect(judgeCalls).toBe(1);
  });
});

describe("commitVerdict", () => {
  it("records a verdict obtained elsewhere without re-running the checker", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    const checker = new CheckerService(graph, repos, registry);

    let calls = 0;
    registry.register({
      name: "v",
      async verify() {
        calls++;
        return { passed: true, reason: "ok" };
      },
    });

    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [{ description: "g", checkerKind: "programmatic", checkerName: "v" }],
    });
    const goal = graph.listGoals(task.id)[0]!;

    // The main agent commits a verdict the tool already obtained.
    const outcome = await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: true,
      reason: "平台接受",
    });

    expect(outcome.passed).toBe(true);
    // The checker did NOT run again.
    expect(calls).toBe(0);
    // The judgment is a Fact, and the Goal is sealed.
    const judgment = graph.listFacts(task.id).find((fact) => fact.path === `validation/${goal.id}`);
    expect(judgment?.content).toContain("平台接受");
    expect(graph.getGoal(goal.id)?.satisfied).toBe(true);
    db.close();
  });

  it("records a failed verdict without sealing", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    const checker = new CheckerService(graph, repos, registry);

    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [{ description: "g", checkerKind: "programmatic", checkerName: "v" }],
    });
    const goal = graph.listGoals(task.id)[0]!;

    const outcome = await checker.commitVerdict({
      taskId: task.id,
      goalId: goal.id,
      passed: false,
      reason: "flag 错误",
    });

    expect(outcome.passed).toBe(false);
    expect(graph.getGoal(goal.id)?.satisfied).toBe(false);
    // The failure is recorded — it rules out the direction.
    const judgment = graph.listFacts(task.id).find((fact) => fact.path === `validation/${goal.id}`);
    expect(judgment?.content).toContain("flag 错误");
    db.close();
  });
});
