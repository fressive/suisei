import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { computeFactId } from "../ids.ts";

/**
 * Fact reference resolution.
 *
 * An agent's new direction usually cites the facts it discovered *in the same
 * turn*. Those facts are not in the graph yet when the direction is
 * validated — so the reference has to be resolvable before the write, not
 * only after it.
 *
 * Three forms are accepted:
 *
 *  1. the full id
 *  2. an id prefix (what the prompt shows)
 *  3. a phrase of the fact's content (the fallback, when the agent cannot
 *     compute an id it has not been given)
 */
describe("fact reference resolution", () => {
  let db: Database;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    graph = new GraphService(createSqliteRepositories(db));
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [],
    });
    return task;
  };

  it("resolves a full id", () => {
    const task = setup();
    const fact = graph.addFact({ taskId: task.id, content: "host-A 开放 22", path: "a" })!;
    const { resolved, unresolved } = graph.resolveFactReferences(task.id, [fact.id]);
    expect(resolved).toEqual([fact.id]);
    expect(unresolved).toEqual([]);
  });

  it("resolves an id prefix", () => {
    const task = setup();
    const fact = graph.addFact({ taskId: task.id, content: "host-A 开放 22", path: "a" })!;
    const { resolved } = graph.resolveFactReferences(task.id, [fact.id.slice(0, 8)]);
    expect(resolved).toEqual([fact.id]);
  });

  it("resolves a phrase of the content", () => {
    const task = setup();
    const fact = graph.addFact({
      taskId: task.id,
      content: "host-A 开放 22 端口",
      path: "a",
    })!;
    const { resolved } = graph.resolveFactReferences(task.id, ["开放 22 端口"]);
    expect(resolved).toEqual([fact.id]);
  });

  it("reports an unresolvable reference instead of dropping it silently", () => {
    const task = setup();
    const { resolved, unresolved } = graph.resolveFactReferences(task.id, ["不存在的事实"]);
    expect(resolved).toEqual([]);
    expect(unresolved).toEqual(["不存在的事实"]);
  });

  it("does not guess when a content phrase matches several facts", () => {
    const task = setup();
    graph.addFact({ taskId: task.id, content: "host-A 开放 22 端口", path: "a" });
    graph.addFact({ taskId: task.id, content: "host-B 开放 22 端口", path: "b" });
    const { resolved, unresolved } = graph.resolveFactReferences(task.id, ["开放 22 端口"]);
    expect(resolved).toEqual([]);
    expect(unresolved).toHaveLength(1);
  });

  it("lets an agent derive the id of a fact it has not written yet", () => {
    // The id is a pure function of the task id and the content, so an agent
    // can compute it before the fact is written — which is what lets it
    // cite its own new findings.
    const task = setup();
    const content = "WAF 可用反斜杠拆词绕过";
    const derived = graph.factId(task.id, content);
    expect(derived).toBe(computeFactId(task.id, content));

    // It resolves as soon as the fact is written.
    graph.addFact({ taskId: task.id, content, path: "exploit" });
    const { resolved } = graph.resolveFactReferences(task.id, [derived]);
    expect(resolved).toEqual([derived]);
  });

  it("resolves a fact the agent wrote in this same turn", () => {
    // The regression: the direction is validated after the facts land, so a
    // reference to a brand-new fact resolves.
    const task = setup();
    const content = "后端直接执行 shell_exec";
    const derived = graph.factId(task.id, content);
    graph.addFact({ taskId: task.id, content, path: "vuln" });

    const { resolved, unresolved } = graph.resolveFactReferences(task.id, [derived]);
    expect(unresolved).toEqual([]);
    expect(resolved).toEqual([derived]);
  });
});
