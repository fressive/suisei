import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";

/**
 * Possibility replacement (the queue-imbalance fix).
 *
 * The planner declares directions faster than the explorers consume them, so
 * the open set grew every round and left a backlog that was never dispatched.
 * The planner's declaration is now its *current* intent: a direction that was
 * neither claimed, nor re-declared, nor picked for dispatch leaves the pool.
 *
 * These tests pin the semantics that make that safe.
 */
describe("possibility supersede", () => {
  const setup = () => {
    const db = new Database(":memory:");
    db.migrate(MIGRATIONS);
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      externalId: "e-01",
      goals: [],
    });
    const fact = graph.listFacts(task.id)[0]!;
    const declare = (description: string, path: string) =>
      graph.declarePossibility({
        taskId: task.id,
        description,
        from: [fact.id],
        path,
      });
    return { db, repos, graph, task, fact, declare };
  };

  it("has a schema version for the superseded column", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
    expect(MIGRATIONS.length).toBe(SCHEMA_VERSION);
  });

  it("supersedes only the unclaimed directions that were not kept", () => {
    const { repos, task, declare } = setup();
    const kept = declare("still wanted", "a");
    const dropped = declare("no longer wanted", "b");

    const superseded = repos.possibilities.supersedeUnclaimed(task.id, [kept.id], "T1");

    expect(superseded).toEqual([dropped.id]);
    expect(repos.possibilities.get(kept.id)?.supersededAt).toBeNull();
    expect(repos.possibilities.get(dropped.id)?.supersededAt).toBe("T1");
  });

  it("leaves a direction that is being explored alone", () => {
    const { repos, task, declare } = setup();
    const explored = declare("in flight", "a");
    repos.possibilities.claim(explored.id, "agent-1", "T0");

    const superseded = repos.possibilities.supersedeUnclaimed(task.id, [], "T1");

    // A line an explorer is working on must not be withdrawn because the
    // planner changed its mind.
    expect(superseded).toEqual([]);
    expect(repos.possibilities.get(explored.id)?.supersededAt).toBeNull();
  });

  it("leaves a concluded direction alone", () => {
    const { repos, graph, task, declare } = setup();
    const done = declare("already produced a fact", "a");
    const produced = graph.addFact({
      taskId: task.id,
      content: "result",
      path: "r",
      origin: "agent",
    })!;
    repos.possibilities.conclude(done.id, { factId: produced.id }, "T0");

    const superseded = repos.possibilities.supersedeUnclaimed(task.id, [], "T1");

    // A concluded Possibility has an outcome; it is not a candidate to drop.
    expect(superseded).toEqual([]);
    expect(repos.possibilities.get(done.id)?.supersededAt).toBeNull();
  });

  it("hides superseded directions from the unclaimed candidate pool", () => {
    const { repos, task, declare } = setup();
    const kept = declare("wanted", "a");
    declare("replaced", "b");

    repos.possibilities.supersedeUnclaimed(task.id, [kept.id], "T1");

    expect(repos.possibilities.listUnclaimed(task.id).map((p) => p.id)).toEqual([kept.id]);
  });

  it("is idempotent — a second call supersedes nothing new", () => {
    const { repos, task, declare } = setup();
    declare("replaced", "b");

    expect(repos.possibilities.supersedeUnclaimed(task.id, [], "T1")).toHaveLength(1);
    expect(repos.possibilities.supersedeUnclaimed(task.id, [], "T2")).toHaveLength(0);
  });

  it("keeps the superseded row in the graph for provenance", () => {
    const { repos, task, declare } = setup();
    const dropped = declare("replaced", "b");
    repos.possibilities.supersedeUnclaimed(task.id, [], "T1");

    // The row stays: the Fact graph is append-only, and superseding is not a
    // conclusion. Only the dispatch candidate pool excludes it.
    const all = repos.possibilities.listByTask(task.id);
    expect(all.map((p) => p.id)).toContain(dropped.id);
    expect(all.find((p) => p.id === dropped.id)?.concludedAt).toBeNull();
  });
});

describe("planner prompt", () => {
  const baseInput = {
    taskId: "t1",
    taskTitle: "T",
    goals: [],
    facts: [],
    possibilities: [],
  };

  it("tells the planner that its declaration replaces unclaimed older directions", () => {
    const prompt = buildPlanPrompt(baseInput);
    // Without this the planner has no way to know a direction it does not
    // re-declare will be dropped, and would treat `declare` as a to-do list.
    expect(prompt).toContain("代表当前意图");
    expect(prompt).toContain("替换");
  });

  it("does not list superseded directions as open", () => {
    const prompt = buildPlanPrompt({
      ...baseInput,
      possibilities: [
        {
          id: "pos_open_1",
          taskId: "t1",
          description: "still open",
          creator: "main-agent",
          owner: null,
          claimedAt: null,
          lastSeenAt: null,
          toFactId: null,
          toGoalId: null,
          path: "a",
          createdAt: "2026-01-01T00:00:00.000Z",
          concludedAt: null,
          supersededAt: null,
          seq: 1,
        },
        {
          id: "pos_gone_1",
          taskId: "t1",
          description: "already replaced",
          creator: "main-agent",
          owner: null,
          claimedAt: null,
          lastSeenAt: null,
          toFactId: null,
          toGoalId: null,
          path: "b",
          createdAt: "2026-01-01T00:00:00.000Z",
          concludedAt: null,
          supersededAt: "2026-01-02T00:00:00.000Z",
          seq: 2,
        },
      ],
    });
    expect(prompt).toContain("still open");
    expect(prompt).not.toContain("already replaced");
  });
});
