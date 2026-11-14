import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry, type GoalChecker } from "../checker/types.ts";

/**
 * Goal sealing is terminal, and the checker must respect that.
 *
 * A re-check of an already-satisfied Goal is a legitimate operation — the
 * API exposes it, and an operator may want to confirm a conclusion. It must
 * report the standing conclusion, not throw.
 */
describe("re-checking a sealed Goal", () => {
  it("reports the standing conclusion instead of throwing", async () => {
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

    let calls = 0;
    const validator: GoalChecker = {
      name: "v",
      async verify() {
        calls++;
        return { passed: true, reason: "ok" };
      },
    };
    registry.register(validator);

    const first = await checker.check({ taskId: task.id, goalId: goal.id });
    expect(first.passed).toBe(true);
    expect(calls).toBe(1);

    // A second check must not throw, and must not re-run the checker.
    const second = await checker.check({ taskId: task.id, goalId: goal.id });
    expect(second.passed).toBe(true);
    expect(calls).toBe(1);
    expect(second.reason).toContain("封口");
    db.close();
  });
});
