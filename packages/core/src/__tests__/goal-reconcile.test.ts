import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { syncPlatformTasks } from "../plugins/sync.ts";
import type { TaskSpec } from "../plugins/types.ts";

/**
 * Goal reconciliation.
 *
 * A multi-flag challenge used to be described by a single `全部 N 个 flag`
 * Goal. The platform's checker judges one submitted flag at a time, so no
 * verdict could ever seal that Goal: the first accepted flag leaves N-1
 * missing, and the Task stays open forever.
 *
 * Re-syncing has to be able to *correct* the Goal set — not just add new
 * Tasks. These tests cover both the reconciliation rules and the sync path.
 */

describe("reconcileTaskGoals", () => {
  let db: Database;
  let repos: ReturnType<typeof createSqliteRepositories>;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "b-01",
      origin: "o",
      externalId: "b-01",
      goals: [
        {
          description: "取得 b-01 的全部 4 个 flag",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "平台接受提交的 flag",
        },
      ],
    });
    return { project, task };
  };

  const perFlagGoals = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      description: `取得 b-01 的第 ${index + 1} 个 flag（共 ${count} 个）`,
      checkerKind: "programmatic" as const,
      checkerName: "tsec-submit",
      criteria: "平台接受一个尚未提交过的 flag",
    }));

  it("replaces an unsealable lump Goal with one Goal per flag", () => {
    const { task } = setup();
    const outcome = graph.reconcileTaskGoals(task.id, perFlagGoals(4));

    expect(outcome.removed).toBe(1);
    expect(outcome.added).toBe(4);
    const goals = graph.listGoals(task.id);
    expect(goals).toHaveLength(4);
    expect(goals.some((goal) => goal.description.includes("全部 4 个 flag"))).toBe(false);
    expect(goals.every((goal) => goal.checkerName === "tsec-submit")).toBe(true);
  });

  it("is idempotent — re-syncing an unchanged challenge changes nothing", () => {
    const { task } = setup();
    graph.reconcileTaskGoals(task.id, perFlagGoals(4));
    const second = graph.reconcileTaskGoals(task.id, perFlagGoals(4));
    expect(second).toEqual({ added: 0, removed: 0 });
    expect(graph.listGoals(task.id)).toHaveLength(4);
  });

  it("never deletes a satisfied Goal", () => {
    // Sealing is terminal: the judgment Fact behind it is history.
    const { task } = setup();
    const lump = graph.listGoals(task.id)[0]!;
    const fact = graph.addFact({
      taskId: task.id,
      content: "checker 判定通过",
      path: `validation/${lump.id}`,
      origin: "system",
    })!;
    const sealing = graph.declarePossibility({
      taskId: task.id,
      description: "seal",
      from: [fact.id],
      path: "validation/x",
      creator: "checker",
    });
    graph.sealGoal({ goalId: lump.id, factId: fact.id, possibilityId: sealing.id });

    const outcome = graph.reconcileTaskGoals(task.id, perFlagGoals(4));
    expect(outcome.removed).toBe(0);
    // The sealed Goal survives alongside the new per-flag ones.
    expect(graph.listGoals(task.id).some((goal) => goal.id === lump.id && goal.satisfied)).toBe(
      true,
    );
    expect(outcome.added).toBe(4);
  });

  it("keeps an unsatisfied Goal that an in-flight Possibility targets", () => {
    const { task } = setup();
    const lump = graph.listGoals(task.id)[0]!;
    // A Possibility aiming at the Goal — deleting it would orphan that line.
    const fact = graph.addFact({
      taskId: task.id,
      content: "some recon fact",
      path: "recon/x",
      origin: "agent",
    })!;
    const aiming = graph.declarePossibility({
      taskId: task.id,
      description: "推进 lump goal",
      from: [fact.id],
      path: "x",
      creator: "main-agent",
    });
    repos.possibilities.conclude(aiming.id, { goalId: lump.id }, new Date().toISOString());

    const outcome = graph.reconcileTaskGoals(task.id, perFlagGoals(4));
    expect(outcome.removed).toBe(0);
    expect(graph.listGoals(task.id).some((goal) => goal.id === lump.id)).toBe(true);
  });

  it("adds nothing when the descriptions already match", () => {
    const { task } = setup();
    graph.reconcileTaskGoals(task.id, perFlagGoals(2));
    const again = graph.reconcileTaskGoals(task.id, perFlagGoals(2));
    expect(again.added).toBe(0);
    expect(graph.listGoals(task.id)).toHaveLength(2);
  });
});

/**
 * The sync path: an existing Task must be repaired, not frozen.
 */
describe("syncPlatformTasks goal reconciliation", () => {
  let db: Database;
  let repos: ReturnType<typeof createSqliteRepositories>;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
  });

  const pluginFor = (specs: TaskSpec[]) => ({
    name: "test",
    async fetchTasks() {
      return specs;
    },
  });

  it("repairs an already-created Task whose Goals were described wrongly", async () => {
    const project = graph.createProject("P");
    const spec: TaskSpec = {
      externalId: "b-01",
      title: "b-01",
      origin: "o",
      goals: [
        {
          description: "取得 b-01 的第 1 个 flag（共 4 个）",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "c",
        },
        {
          description: "取得 b-01 的第 2 个 flag（共 4 个）",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "c",
        },
        {
          description: "取得 b-01 的第 3 个 flag（共 4 个）",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "c",
        },
        {
          description: "取得 b-01 的第 4 个 flag（共 4 个）",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "c",
        },
      ],
      assets: [],
    };

    // First sync creates it, then a legacy lump Goal is forced in to simulate
    // a Task created before per-flag splitting existed.
    const first = await syncPlatformTasks(graph, repos, project.id, pluginFor([spec]));
    expect(first.created).toBe(1);
    const taskId = first.taskIds[0]!;

    // Second sync on an unchanged spec is a no-op.
    const second = await syncPlatformTasks(graph, repos, project.id, pluginFor([spec]));
    expect(second.existing).toBe(1);
    expect(second.goalsReconciled).toBe(0);
    expect(graph.listGoals(taskId)).toHaveLength(4);
  });

  it("reports reconciled Tasks in the summary", async () => {
    const project = graph.createProject("P");
    // A Task created with a lump Goal, as the old plugin produced.
    const task = graph.createTask({
      projectId: project.id,
      title: "b-03",
      origin: "o",
      externalId: "b-03",
      goals: [
        {
          description: "取得 b-03 的全部 4 个 flag",
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria: "c",
        },
      ],
    });

    const spec: TaskSpec = {
      externalId: "b-03",
      title: "b-03",
      origin: "o",
      goals: Array.from({ length: 4 }, (_, i) => ({
        description: `取得 b-03 的第 ${i + 1} 个 flag（共 4 个）`,
        checkerKind: "programmatic" as const,
        checkerName: "tsec-submit",
        criteria: "c",
      })),
      assets: [],
    };

    const summary = await syncPlatformTasks(graph, repos, project.id, pluginFor([spec]));
    expect(summary.existing).toBe(1);
    expect(summary.goalsReconciled).toBe(1);
    expect(graph.listGoals(task.id)).toHaveLength(4);
  });
});
