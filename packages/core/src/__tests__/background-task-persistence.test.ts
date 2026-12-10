import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { PersistedBackgroundTask } from "../types.ts";

/**
 * Persisted background tasks.
 *
 * The property that matters: a restart must not erase what was already run, and
 * a job that was alive when the previous process died must be recoverable as
 * *unfinished* — not as "running forever", and not silently dropped.
 */
describe("persisted background tasks", () => {
  let db: Database;
  let repos: Repositories;
  let graph: GraphService;
  let taskId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    graph.createProject("proj");
    taskId = graph.createTask({
      projectId: graph.listProjects()[0]!.id,
      title: "task",
      origin: "target 10.0.0.1",
      goals: [{ description: "flag", checkerKind: "manual" }],
    }).id;
  });

  const record = (over: Partial<PersistedBackgroundTask> = {}): PersistedBackgroundTask => ({
    id: "bg_abc",
    taskId,
    kind: "agent",
    status: "running",
    label: "spray",
    command: "python3 spray.py --offset 60",
    pid: 4242,
    exitCode: null,
    signal: null,
    logPath: "/data/tasks/t1/artifacts/bg_abc.log",
    outputPath: null,
    resultSummary: null,
    createdByAgentKey: "agent_1",
    possibilityId: "pos_1",
    startedAtMs: 1_000,
    endedAtMs: null,
    interruptedAt: null,
    ...over,
  });

  it("round-trips a running job", () => {
    repos.backgroundTasks.upsert(record());
    const [stored] = repos.backgroundTasks.listByTask(taskId);
    expect(stored).toMatchObject({
      id: "bg_abc",
      status: "running",
      command: "python3 spray.py --offset 60",
      pid: 4242,
      interruptedAt: null,
    });
  });

  it("keeps history readable after a restart", () => {
    // Two jobs from a previous process lifetime.
    repos.backgroundTasks.upsert(record({ id: "bg_1", startedAtMs: 1_000 }));
    repos.backgroundTasks.upsert(record({ id: "bg_2", startedAtMs: 2_000 }));
    expect(repos.backgroundTasks.listByTask(taskId).map((r) => r.id)).toEqual(["bg_1", "bg_2"]);
  });

  it("reconciles running rows to interrupted on startup", () => {
    repos.backgroundTasks.upsert(record({ id: "bg_live" }));
    repos.backgroundTasks.upsert(
      record({ id: "bg_done", status: "completed", exitCode: 0, endedAtMs: 5_000 }),
    );

    const marked = repos.backgroundTasks.markRunningAsInterrupted("进程退出", "2026-01-01T00:00:00.000Z");
    expect(marked).toBe(1);

    const byId = new Map(repos.backgroundTasks.listByTask(taskId).map((r) => [r.id, r]));
    // The live one is now an unfinished job an agent must resume.
    expect(byId.get("bg_live")?.status).toBe("interrupted");
    expect(byId.get("bg_live")?.interruptedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(byId.get("bg_live")?.resultSummary).toBe("进程退出");
    // A job that had already finished keeps its real outcome.
    expect(byId.get("bg_done")?.status).toBe("completed");
    expect(byId.get("bg_done")?.interruptedAt).toBeNull();
  });

  it("does not clobber an existing end time when reconciling", () => {
    repos.backgroundTasks.upsert(record({ id: "bg_odd", endedAtMs: 7_777 }));
    repos.backgroundTasks.markRunningAsInterrupted("x", "2026-01-01T00:00:00.000Z");
    const [stored] = repos.backgroundTasks.listByTask(taskId);
    expect(stored?.endedAtMs).toBe(7_777);
  });

  it("is idempotent: a second reconcile finds nothing to mark", () => {
    repos.backgroundTasks.upsert(record({ id: "bg_1" }));
    expect(repos.backgroundTasks.markRunningAsInterrupted("x", "2026-01-01T00:00:00.000Z")).toBe(1);
    expect(repos.backgroundTasks.markRunningAsInterrupted("x", "2026-01-01T00:00:01.000Z")).toBe(0);
  });

  it("updates an existing row in place on state transitions", () => {
    repos.backgroundTasks.upsert(record({ id: "bg_1" }));
    repos.backgroundTasks.upsert(
      record({ id: "bg_1", status: "completed", exitCode: 0, endedAtMs: 9_000 }),
    );
    const rows = repos.backgroundTasks.listByTask(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("completed");
    expect(rows[0]?.exitCode).toBe(0);
    expect(rows[0]?.endedAtMs).toBe(9_000);
  });

  it("scopes rows to their task", () => {
    const other = graph.createTask({
      projectId: graph.listProjects()[0]!.id,
      title: "other",
      origin: "t",
      goals: [{ description: "flag", checkerKind: "manual" }],
    });
    repos.backgroundTasks.upsert(record({ id: "a" }));
    repos.backgroundTasks.upsert(record({ id: "b", taskId: other.id }));
    expect(repos.backgroundTasks.listByTask(taskId).map((r) => r.id)).toEqual(["a"]);
    expect(repos.backgroundTasks.listByTask(other.id).map((r) => r.id)).toEqual(["b"]);
  });

  it("deletes with its task", () => {
    repos.backgroundTasks.upsert(record({ id: "x" }));
    expect(repos.backgroundTasks.deleteByTask(taskId)).toBe(1);
    expect(repos.backgroundTasks.listByTask(taskId)).toEqual([]);
  });
});

describe("background task resume prompt", () => {
  const bg = (over: Record<string, unknown> = {}) => ({
    id: "bg_spray",
    kind: "agent" as const,
    status: "interrupted" as const,
    label: "spray",
    command: "python3 spray.py --offset 60",
    pid: null,
    logPath: "/artifacts/bg_spray.log",
    ...over,
  });

  it("tells a resumed agent the job is unfinished and where it stopped", async () => {
    const { renderBackgroundTasksSection } = await import("../agent/prompts.ts");
    const text = renderBackgroundTasksSection([
      bg({ interrupted: true, lastProgress: "[progress] processed=10234/27644 next_offset=10234" }),
    ]);
    expect(text).toContain("未完成");
    expect(text).toContain("不要从头重跑");
    expect(text).toContain("10234/27644");
  });

  it("says so when no progress line could be recovered", async () => {
    const { renderBackgroundTasksSection } = await import("../agent/prompts.ts");
    const text = renderBackgroundTasksSection([bg({ interrupted: true })]);
    expect(text).toContain("未完成");
    expect(text).toContain("未找到结构化进度行");
  });

  it("does not mark a normally finished job as unfinished", async () => {
    const { renderBackgroundTasksSection } = await import("../agent/prompts.ts");
    const text = renderBackgroundTasksSection([
      bg({ status: "completed", exitCode: 0 }),
    ]);
    expect(text).not.toContain("未完成");
  });
});
