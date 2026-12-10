import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { SCHEMA_VERSION } from "../db/schema.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { TaskBudgetEvent } from "../types.ts";

/**
 * Budget timeline events.
 *
 * The property that matters: a budget grant or cutoff is recoverable after the
 * fact, with the remaining budget and the justification attached to the moment
 * it was decided. Previously these existed only as log lines, so a finished run
 * could not explain why it ran past its soft budget.
 */
describe("task budget events", () => {
  let db: Database;
  let repos: Repositories;
  let graph: GraphService;
  let primaryTaskId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    graph.createProject("proj");
    primaryTaskId = graph.createTask({
      projectId: graph.listProjects()[0]!.id,
      title: "task",
      origin: "target 10.0.0.1",
      goals: [{ description: "拿到 flag", checkerKind: "manual" }],
    }).id;
  });

  const taskId = (): string => primaryTaskId;

  const event = (over: Partial<TaskBudgetEvent> = {}): TaskBudgetEvent => ({
    id: "b1",
    taskId: taskId(),
    kind: "soft_mercy_renew",
    grantedMs: 90_000,
    remainingSoftMs: 0,
    remainingHardMs: 3_600_000,
    reason: "宽限期内检测到新进展",
    agentKey: null,
    createdAt: "2026-01-01T00:01:00.000Z",
    ...over,
  });

  it("creates the table and starts empty", () => {
    // Assert the table exists rather than pinning SCHEMA_VERSION, which every
    // later migration would have to come back and edit.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(21);
    expect(repos.taskBudgetEvents.listByTask(taskId())).toEqual([]);
  });

  it("round-trips a grant with its remaining budget and reason", () => {
    repos.taskBudgetEvents.insert(event());
    const [stored] = repos.taskBudgetEvents.listByTask(taskId());
    expect(stored).toMatchObject({
      id: "b1",
      taskId: taskId(),
      kind: "soft_mercy_renew",
      grantedMs: 90_000,
      remainingSoftMs: 0,
      remainingHardMs: 3_600_000,
      reason: "宽限期内检测到新进展",
      agentKey: null,
    });
  });

  it("keeps null remaining budgets distinct from zero", () => {
    // A budget that is not enforced must not read as "exhausted".
    repos.taskBudgetEvents.insert(
      event({ id: "b2", kind: "agent_lease_renew", remainingSoftMs: null, remainingHardMs: null }),
    );
    const [stored] = repos.taskBudgetEvents.listByTask(taskId());
    expect(stored?.remainingSoftMs).toBeNull();
    expect(stored?.remainingHardMs).toBeNull();
  });

  it("returns events oldest first so the timeline reads chronologically", () => {
    repos.taskBudgetEvents.insert(event({ id: "late", createdAt: "2026-01-01T00:09:00.000Z" }));
    repos.taskBudgetEvents.insert(event({ id: "early", createdAt: "2026-01-01T00:02:00.000Z" }));
    repos.taskBudgetEvents.insert(event({ id: "mid", createdAt: "2026-01-01T00:05:00.000Z" }));
    expect(repos.taskBudgetEvents.listByTask(taskId()).map((e) => e.id)).toEqual([
      "early",
      "mid",
      "late",
    ]);
  });

  it("scopes events to their task", () => {
    const other = graph.createTask({
      projectId: graph.listProjects()[0]!.id,
      title: "other",
      origin: "target 10.0.0.2",
      goals: [{ description: "拿到 flag", checkerKind: "manual" }],
    });
    repos.taskBudgetEvents.insert(event({ id: "a" }));
    repos.taskBudgetEvents.insert(event({ id: "b", taskId: other.id }));
    expect(repos.taskBudgetEvents.listByTask(taskId()).map((e) => e.id)).toEqual(["a"]);
    expect(repos.taskBudgetEvents.listByTask(other.id).map((e) => e.id)).toEqual(["b"]);
  });

  it("records agent-scoped events with their agent key", () => {
    repos.taskBudgetEvents.insert(
      event({ id: "b3", kind: "agent_lease_renew", agentKey: "agent_abc" }),
    );
    expect(repos.taskBudgetEvents.listByTask(taskId())[0]?.agentKey).toBe("agent_abc");
  });

  it("deletes events with their task", () => {
    repos.taskBudgetEvents.insert(event({ id: "x" }));
    expect(repos.taskBudgetEvents.deleteByTask(taskId())).toBe(1);
    expect(repos.taskBudgetEvents.listByTask(taskId())).toEqual([]);
  });
});
