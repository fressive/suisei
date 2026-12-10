import { serializeEdgeOperations } from "../../graph/edge-operations.ts";
import { serializePossibilityCostProfile } from "../../graph/possibility-cost.ts";
import { mergeTokenUsageSummaries, summarizeMessagesTokenUsage } from "../../agent/usage.ts";
import type { Database } from "../../db/database.ts";
import type {
  AgentRunRecord,
  AgentRunSummary,
  AgentTranscriptMessage,
  Asset,
  AssetKind,
  AssetState,
  Branch,
  CheckerKind,
  EdgeOperation,
  Fact,
  FactRetraction,
  Goal,
  Possibility,
  PossibilityCostProfile,
  PossibilityWithSources,
  Project,
  ProjectSettings,
  Ref,
  ReflogEntry,
  Task,
  TaskMeta,
  PersistedBackgroundTask,
  TaskBudgetEvent,
  TaskBudgetEventKind,
  TaskReport,
  TaskStatus,
  TokenUsageSummary,
} from "../../types.ts";
import type {
  AgentRunRepository,
  AssetRepository,
  BranchRepository,
  FactRepository,
  GoalRepository,
  PossibilityRepository,
  ProjectRepository,
  RefRepository,
  Repositories,
  SchedulerQueueRepository,
  SeenFactRepository,
  BackgroundTaskRepository,
  TaskBudgetEventRepository,
  TaskReportRepository,
  SettingsRepository,
  StoredQueueEntry,
  TaskRepository,
} from "../interfaces.ts";
import {
  computeMessageCounts,
  rowAgentRunSummary,
  rowTokenUsageSummary,
  stringifyMeta,
  toAgentRun,
  toAsset,
  toBranch,
  toFact,
  toFactRetraction,
  toGoal,
  toPossibility,
  toProject,
  toQueueEntry,
  toRef,
  toReflogEntry,
  toTask,
  toTaskReport,
} from "./mappers.ts";

/**
 * Delete a task and all rows referencing it in foreign-key order.
 *
 * `facts.asset_id`, `possibilities.to_fact_id`, and `branches.head_fact_id`
 * do not specify `ON DELETE CASCADE`, so deleting children explicitly in
 * dependency order prevents foreign key constraint errors.
 */
function deleteTaskRows(db: Database, taskId: string): number {
  db.run("DELETE FROM scheduler_queue WHERE task_id = ?", taskId);
  db.run("DELETE FROM agent_runs WHERE task_id = ?", taskId);
  db.run("DELETE FROM reflog WHERE task_id = ?", taskId);
  db.run("DELETE FROM fact_retractions WHERE task_id = ?", taskId);
  db.run(
    "DELETE FROM agent_seen_facts WHERE fact_id IN (SELECT id FROM facts WHERE task_id = ?)",
    taskId,
  );
  db.run("DELETE FROM refs WHERE task_id = ?", taskId);
  db.run("DELETE FROM branches WHERE task_id = ?", taskId);
  db.run("DELETE FROM possibility_targets WHERE task_id = ?", taskId);
  db.run("DELETE FROM possibility_sources WHERE task_id = ?", taskId);
  db.run("DELETE FROM possibilities WHERE task_id = ?", taskId);
  db.run("DELETE FROM goals WHERE task_id = ?", taskId);
  db.run("DELETE FROM facts WHERE task_id = ?", taskId);
  db.run(
    "UPDATE facts SET asset_id = NULL WHERE asset_id IN (SELECT id FROM assets WHERE task_id = ?)",
    taskId,
  );
  db.run("DELETE FROM assets WHERE task_id = ?", taskId);
  return db.run("DELETE FROM tasks WHERE id = ?", taskId);
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

class SqliteProjectRepository implements ProjectRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  create(project: Project): void {
    this.db.run(
      "INSERT INTO projects (id, title, description, settings, created_at) VALUES (?, ?, ?, ?, ?)",
      project.id,
      project.title,
      project.description,
      stringifyMeta(project.settings as Record<string, unknown>),
      project.createdAt,
    );
  }

  get(id: string): Project | undefined {
    const row = this.db.get("SELECT * FROM projects WHERE id = ?", id);
    return row ? toProject(row) : undefined;
  }

  list(): Project[] {
    return this.db
      .all("SELECT * FROM projects ORDER BY created_at DESC, rowid DESC")
      .map(toProject);
  }

  update(
    id: string,
    patch: { title?: string; description?: string; settings?: ProjectSettings },
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.title !== undefined) {
      sets.push("title = ?");
      params.push(patch.title);
    }
    if (patch.description !== undefined) {
      sets.push("description = ?");
      params.push(patch.description);
    }
    if (patch.settings !== undefined) {
      sets.push("settings = ?");
      params.push(stringifyMeta(patch.settings as Record<string, unknown>));
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.run(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`, ...params);
  }

  delete(id: string): boolean {
    return this.db.transaction(() => {
      const tasks = this.db.all("SELECT id FROM tasks WHERE project_id = ?", id);
      for (const row of tasks) {
        deleteTaskRows(this.db, String(row["id"]));
      }
      this.db.run("DELETE FROM assets WHERE project_id = ?", id);
      return this.db.run("DELETE FROM projects WHERE id = ?", id) > 0;
    });
  }
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

class SqliteTaskRepository implements TaskRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  create(task: Task): void {
    this.db.run(
      "INSERT INTO tasks (id, project_id, title, status, created_at, external_id, meta) VALUES (?, ?, ?, ?, ?, ?, ?)",
      task.id,
      task.projectId,
      task.title,
      task.status,
      task.createdAt,
      task.externalId,
      stringifyMeta((task.meta ?? {}) as Record<string, unknown>),
    );
  }

  get(id: string): Task | undefined {
    const row = this.db.get("SELECT * FROM tasks WHERE id = ?", id);
    if (!row) return undefined;
    return this.attachLastActivity([toTask(row)], "WHERE task_id = ?", [id])[0];
  }

  listByProject(projectId: string): Task[] {
    const tasks = this.db
      .all("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC", projectId)
      .map(toTask);
    return this.attachLastActivity(
      tasks,
      "WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)",
      [projectId],
    );
  }

  list(): Task[] {
    const tasks = this.db.all("SELECT * FROM tasks ORDER BY created_at ASC").map(toTask);
    return this.attachLastActivity(tasks, "", []);
  }

  private attachLastActivity(
    tasks: Task[],
    whereClause: string,
    params: readonly string[],
  ): Task[] {
    if (tasks.length === 0) return tasks;
    const activity = this.loadLastActivityMap(whereClause, params);
    return tasks.map((task) => {
      const latest = activity.get(task.id);
      return {
        ...task,
        lastActivityAt: latest && latest > task.createdAt ? latest : task.createdAt,
      };
    });
  }

  private loadLastActivityMap(whereClause: string, params: readonly string[]): Map<string, string> {
    const sql = `
      SELECT task_id, MAX(ts) AS last_ts
      FROM (
        SELECT task_id, created_at AS ts FROM facts ${whereClause}
        UNION ALL
        SELECT task_id, MAX(created_at, COALESCE(claimed_at, ''), COALESCE(last_seen_at, ''), COALESCE(concluded_at, ''), COALESCE(superseded_at, '')) AS ts FROM possibilities ${whereClause}
        UNION ALL
        SELECT task_id, MAX(created_at, COALESCE(satisfied_at, '')) AS ts FROM goals ${whereClause}
        UNION ALL
        SELECT task_id, at AS ts FROM reflog ${whereClause}
        UNION ALL
        SELECT task_id, MAX(started_at, COALESCE(finished_at, '')) AS ts FROM agent_runs ${whereClause}
      )
      GROUP BY task_id
    `;
    const repeatedParams =
      params.length > 0 ? [...params, ...params, ...params, ...params, ...params] : [];
    const rows = this.db.all<{ task_id: string; last_ts: string | null }>(sql, ...repeatedParams);
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.last_ts) {
        map.set(row.task_id, row.last_ts);
      }
    }
    return map;
  }

  updateStatus(id: string, status: TaskStatus): void {
    this.db.run("UPDATE tasks SET status = ? WHERE id = ?", status, id);
  }

  updateMeta(id: string, meta: TaskMeta): void {
    this.db.run(
      "UPDATE tasks SET meta = ? WHERE id = ?",
      stringifyMeta(meta as Record<string, unknown>),
      id,
    );
  }

  delete(id: string): boolean {
    return this.db.transaction(() => deleteTaskRows(this.db, id) > 0);
  }
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

class SqliteGoalRepository implements GoalRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  create(goal: Goal): void {
    this.db.run(
      `INSERT INTO goals (id, task_id, description, checker_kind, checker_name, criteria, satisfied, satisfied_at, satisfied_by_fact_id, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      goal.id,
      goal.taskId,
      goal.description,
      goal.checkerKind,
      goal.checkerName,
      goal.criteria,
      goal.satisfied ? 1 : 0,
      goal.satisfiedAt,
      goal.satisfiedByFactId,
      goal.createdAt,
    );
  }

  get(id: string): Goal | undefined {
    const row = this.db.get("SELECT * FROM goals WHERE id = ?", id);
    return row ? toGoal(row) : undefined;
  }

  listByTask(taskId: string): Goal[] {
    return this.db
      .all("SELECT * FROM goals WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map(toGoal);
  }

  update(
    id: string,
    patch: { checkerKind?: CheckerKind; checkerName?: string | null; criteria?: string },
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.checkerKind !== undefined) {
      sets.push("checker_kind = ?");
      params.push(patch.checkerKind);
    }
    if (patch.checkerName !== undefined) {
      sets.push("checker_name = ?");
      params.push(patch.checkerName);
    }
    if (patch.criteria !== undefined) {
      sets.push("criteria = ?");
      params.push(patch.criteria);
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.run(`UPDATE goals SET ${sets.join(", ")} WHERE id = ?`, ...params);
  }

  markSatisfied(id: string, factId: string, at: string): void {
    this.db.run(
      "UPDATE goals SET satisfied = 1, satisfied_at = ?, satisfied_by_fact_id = ? WHERE id = ?",
      at,
      factId,
      id,
    );
  }

  delete(id: string): boolean {
    // Never delete a satisfied Goal: sealing is terminal, and the judgment
    // Fact that sealed it would be left pointing at a missing Goal.
    const existing = this.get(id);
    if (!existing || existing.satisfied) return false;
    // A Possibility sealing this Goal would violate the FK; the caller is
    // expected to have checked, but guard here too.
    const sealed = this.db.get("SELECT id FROM possibilities WHERE to_goal_id = ? LIMIT 1", id);
    if (sealed) return false;
    const changes = this.db.run("DELETE FROM goals WHERE id = ? AND satisfied = 0", id);
    return changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

class SqliteAssetRepository implements AssetRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  create(asset: Asset): void {
    this.db.run(
      "INSERT INTO assets (id, project_id, task_id, kind, name, meta, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
      asset.id,
      asset.projectId,
      asset.taskId ?? null,
      asset.kind,
      asset.name,
      stringifyMeta(asset.meta),
      asset.state,
    );
  }

  get(id: string): Asset | undefined {
    const row = this.db.get("SELECT * FROM assets WHERE id = ?", id);
    return row ? toAsset(row) : undefined;
  }

  listByProject(projectId: string): Asset[] {
    return this.db
      .all(
        "SELECT * FROM assets WHERE project_id = ? AND task_id IS NULL ORDER BY name ASC",
        projectId,
      )
      .map(toAsset);
  }

  listAllByProject(projectId: string): Asset[] {
    return this.db
      .all("SELECT * FROM assets WHERE project_id = ? ORDER BY name ASC", projectId)
      .map(toAsset);
  }

  listByTask(taskId: string): Asset[] {
    return this.db
      .all("SELECT * FROM assets WHERE task_id = ? ORDER BY name ASC", taskId)
      .map(toAsset);
  }

  listForTask(projectId: string, taskId: string): Asset[] {
    return this.db
      .all(
        "SELECT * FROM assets WHERE project_id = ? AND (task_id IS NULL OR task_id = ?) ORDER BY CASE WHEN task_id = ? THEN 0 ELSE 1 END, name ASC",
        projectId,
        taskId,
        taskId,
      )
      .map(toAsset);
  }

  updateState(id: string, state: AssetState): void {
    this.db.run("UPDATE assets SET state = ? WHERE id = ?", state, id);
  }

  updateMeta(id: string, meta: Record<string, unknown>): void {
    this.db.run("UPDATE assets SET meta = ? WHERE id = ?", stringifyMeta(meta), id);
  }

  findByName(
    projectId: string,
    kind: AssetKind,
    name: string,
    taskId?: string | null,
  ): Asset | undefined {
    const row =
      typeof taskId === "string" && taskId.length > 0
        ? this.db.get(
            "SELECT * FROM assets WHERE project_id = ? AND task_id = ? AND kind = ? AND name = ?",
            projectId,
            taskId,
            kind,
            name,
          )
        : this.db.get(
            "SELECT * FROM assets WHERE project_id = ? AND task_id IS NULL AND kind = ? AND name = ?",
            projectId,
            kind,
            name,
          );
    return row ? toAsset(row) : undefined;
  }
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

class SqliteFactRepository implements FactRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** Insert. Returns false when the id already exists (content-addressed dedup). */
  insert(fact: Fact): boolean {
    const result = this.db.run(
      `INSERT INTO facts (id, task_id, content, path, asset_id, origin, discovered_by, created_at, dynamic, milestone, container_epoch, seq)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO NOTHING`,
      fact.id,
      fact.taskId,
      fact.content,
      fact.path,
      fact.assetId,
      fact.origin,
      fact.discoveredBy,
      fact.createdAt,
      fact.dynamic ? 1 : 0,
      fact.milestone ? 1 : 0,
      fact.containerEpoch ?? null,
      fact.seq,
    );
    return result > 0;
  }

  get(id: string): Fact | undefined {
    const row = this.db.get("SELECT * FROM facts WHERE id = ?", id);
    return row ? toFact(row) : undefined;
  }

  getMany(ids: string[]): Fact[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    return this.db.all(`SELECT * FROM facts WHERE id IN (${placeholders})`, ...ids).map(toFact);
  }

  listByTask(taskId: string): Fact[] {
    return this.db
      .all("SELECT * FROM facts WHERE task_id = ? ORDER BY seq ASC", taskId)
      .map(toFact);
  }

  listByTaskAndPath(taskId: string, pathPrefix: string): Fact[] {
    return this.db
      .all(
        "SELECT * FROM facts WHERE task_id = ? AND (path = ? OR path LIKE ?) ORDER BY seq ASC",
        taskId,
        pathPrefix,
        `${pathPrefix}/%`,
      )
      .map(toFact);
  }

  listByAsset(assetId: string): Fact[] {
    return this.db
      .all("SELECT * FROM facts WHERE asset_id = ? ORDER BY seq ASC", assetId)
      .map(toFact);
  }

  getSeq(id: string): number | undefined {
    const row = this.db.get("SELECT seq FROM facts WHERE id = ?", id);
    return row ? Number(row["seq"]) : undefined;
  }

  listAllSeq(): number[] {
    return this.db.all("SELECT seq FROM facts").map((row) => Number(row["seq"]));
  }

  retract(entries: FactRetraction[]): number {
    if (entries.length === 0) return 0;
    let changed = 0;
    for (const entry of entries) {
      changed += this.db.run(
        `INSERT INTO fact_retractions (fact_id, task_id, retracted_by_possibility_id, reason, container_epoch, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, fact_id) DO UPDATE SET
           retracted_by_possibility_id = COALESCE(excluded.retracted_by_possibility_id, fact_retractions.retracted_by_possibility_id),
           reason = excluded.reason,
           container_epoch = COALESCE(excluded.container_epoch, fact_retractions.container_epoch),
           created_at = excluded.created_at`,
        entry.factId,
        entry.taskId,
        entry.retractedByPossibilityId,
        entry.reason,
        entry.containerEpoch,
        entry.createdAt,
      );
    }
    return changed;
  }

  listRetractedIds(taskId: string): string[] {
    return this.db
      .all("SELECT fact_id FROM fact_retractions WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map((row) => String(row["fact_id"]));
  }

  listRetractions(taskId: string): FactRetraction[] {
    return this.db
      .all("SELECT * FROM fact_retractions WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map(toFactRetraction);
  }

  unretract(taskId: string, factIds: string[]): number {
    if (factIds.length === 0) return 0;
    const placeholders = factIds.map(() => "?").join(",");
    return this.db.run(
      `DELETE FROM fact_retractions WHERE task_id = ? AND fact_id IN (${placeholders})`,
      taskId,
      ...factIds,
    );
  }
}

// ---------------------------------------------------------------------------
// Possibilities
// ---------------------------------------------------------------------------

class SqlitePossibilityRepository implements PossibilityRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  insert(possibility: Possibility): void {
    this.db.run(
      `INSERT INTO possibilities (id, task_id, description, creator, owner, claimed_at, last_seen_at, to_fact_id, to_goal_id, path, created_at, concluded_at, superseded_at, dormant_at, dormant_by_fact_id, dormant_reason, seq, operations_json, cost_profile_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      possibility.id,
      possibility.taskId,
      possibility.description,
      possibility.creator,
      possibility.owner,
      possibility.claimedAt,
      possibility.lastSeenAt,
      possibility.toFactId,
      possibility.toGoalId,
      possibility.path,
      possibility.createdAt,
      possibility.concludedAt,
      possibility.supersededAt,
      possibility.dormantAt ?? null,
      possibility.dormantByFactId ?? null,
      possibility.dormantReason ?? null,
      possibility.seq,
      serializeEdgeOperations(possibility.operations),
      serializePossibilityCostProfile(possibility.costProfile),
    );
  }

  get(id: string): Possibility | undefined {
    const row = this.db.get("SELECT * FROM possibilities WHERE id = ?", id);
    return row ? toPossibility(row) : undefined;
  }

  listByTask(taskId: string): Possibility[] {
    return this.db
      .all("SELECT * FROM possibilities WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map(toPossibility);
  }

  listByTaskWithSources(taskId: string): PossibilityWithSources[] {
    const possibilities = this.listByTask(taskId);
    if (possibilities.length === 0) return [];

    const sourceRows = this.db.all<Record<string, unknown>>(
      "SELECT possibility_id, fact_id FROM possibility_sources WHERE task_id = ? ORDER BY rowid ASC",
      taskId,
    );
    const sourcesByPos = new Map<string, string[]>();
    for (const row of sourceRows) {
      const posId = String(row["possibility_id"]);
      const factId = String(row["fact_id"]);
      const list = sourcesByPos.get(posId);
      if (list) list.push(factId);
      else sourcesByPos.set(posId, [factId]);
    }

    const targetRows = this.db.all<Record<string, unknown>>(
      "SELECT possibility_id, fact_id FROM possibility_targets WHERE task_id = ? ORDER BY rowid ASC",
      taskId,
    );
    const targetsByPos = new Map<string, string[]>();
    for (const row of targetRows) {
      const posId = String(row["possibility_id"]);
      const factId = String(row["fact_id"]);
      const list = targetsByPos.get(posId);
      if (list) list.push(factId);
      else targetsByPos.set(posId, [factId]);
    }

    return possibilities.map((p) => {
      const targets = targetsByPos.get(p.id);
      return {
        ...p,
        sources: sourcesByPos.get(p.id) ?? [],
        targets: targets && targets.length > 0 ? targets : p.toFactId ? [p.toFactId] : [],
      };
    });
  }

  listUnclaimed(taskId: string): Possibility[] {
    return this.db
      .all(
        "SELECT * FROM possibilities WHERE task_id = ? AND owner IS NULL AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NULL ORDER BY created_at ASC",
        taskId,
      )
      .map(toPossibility);
  }

  /**
   * Drop the Possibilities the planner replaced.
   *
   * The planner declares directions faster than the explorers consume them, so
   * without this the open set grows without bound and most of it is never
   * dispatched. After each planning round, every direction that was neither
   * claimed by an explorer nor re-declared this round is superseded.
   *
   * Only unclaimed, unconcluded directions are touched: a line that is being
   * explored right now must not be withdrawn because the planner changed its
   * mind, and a concluded Possibility has already produced its outcome.
   *
   * Returns the ids that were superseded.
   */
  supersedeUnclaimed(taskId: string, keepIds: readonly string[], at: string): string[] {
    const keep = new Set(keepIds);
    const candidates = this.db
      .all(
        "SELECT id FROM possibilities WHERE task_id = ? AND owner IS NULL AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NULL",
        taskId,
      )
      .map((row) => String(row["id"]))
      .filter((id) => !keep.has(id));
    if (candidates.length === 0) return [];
    // Mark exactly the candidates, not "everything unclaimed": the kept ids
    // were re-declared this round and must stay open.
    for (const id of candidates) {
      this.db.run(
        "UPDATE possibilities SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL",
        at,
        id,
      );
    }
    return candidates;
  }

  /**
   * Claim a Possibility. The conditional UPDATE is the concurrency guard:
   * two dispatchers racing for the same Possibility cannot both win.
   */
  claim(id: string, owner: string, at: string): boolean {
    const result = this.db.run(
      "UPDATE possibilities SET owner = ?, claimed_at = ?, last_seen_at = ? WHERE id = ? AND owner IS NULL",
      owner,
      at,
      at,
      id,
    );
    return result > 0;
  }

  release(id: string): void {
    this.db.run("UPDATE possibilities SET owner = NULL, claimed_at = NULL WHERE id = ?", id);
  }

  supersede(id: string, at: string): boolean {
    const result = this.db.run(
      "UPDATE possibilities SET owner = NULL, superseded_at = ? WHERE id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL",
      at,
      id,
    );
    return result > 0;
  }

  freeze(id: string, at: string, byFactId: string | null, reason: string | null): boolean {
    const result = this.db.run(
      "UPDATE possibilities SET owner = NULL, claimed_at = NULL, dormant_at = ?, dormant_by_fact_id = ?, dormant_reason = ? WHERE id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NULL",
      at,
      byFactId,
      reason,
      id,
    );
    return result > 0;
  }

  unfreeze(
    taskId: string,
    options: { ids?: readonly string[]; byFactId?: string } = {},
  ): string[] {
    let candidates: Array<{ id: string }>;
    if (options.ids && options.ids.length > 0) {
      const idSet = new Set(options.ids);
      candidates = this.db
        .all(
          "SELECT id FROM possibilities WHERE task_id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NOT NULL",
          taskId,
        )
        .map((r) => ({ id: String(r["id"]) }))
        .filter((r) => idSet.has(r.id));
    } else if (options.byFactId) {
      candidates = this.db
        .all(
          "SELECT id FROM possibilities WHERE task_id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NOT NULL AND dormant_by_fact_id = ?",
          taskId,
          options.byFactId,
        )
        .map((r) => ({ id: String(r["id"]) }));
    } else {
      candidates = this.db
        .all(
          "SELECT id FROM possibilities WHERE task_id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NOT NULL",
          taskId,
        )
        .map((r) => ({ id: String(r["id"]) }));
    }
    if (candidates.length === 0) return [];
    const thawed: string[] = [];
    for (const row of candidates) {
      const updated = this.db.run(
        "UPDATE possibilities SET dormant_at = NULL, dormant_by_fact_id = NULL, dormant_reason = NULL WHERE id = ? AND dormant_at IS NOT NULL",
        row.id,
      );
      if (updated > 0) thawed.push(row.id);
    }
    return thawed;
  }

  listDormant(taskId: string): Possibility[] {
    return this.db
      .all(
        "SELECT * FROM possibilities WHERE task_id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL AND dormant_at IS NOT NULL ORDER BY seq ASC",
        taskId,
      )
      .map(toPossibility);
  }

  touch(id: string, at: string): void {
    this.db.run("UPDATE possibilities SET last_seen_at = ? WHERE id = ?", at, id);
  }

  /**
   * Conclude a Possibility. Terminal: once `to_fact_id`/`to_goal_id` is set,
   * it can never change (spec §3.3).
   */
  conclude(
    id: string,
    to: { factId: string; factIds?: string[] } | { factIds: string[] } | { goalId: string },
    at: string,
    operations?: EdgeOperation[],
  ): void {
    const isGoal = "goalId" in to;
    const targetFactIds = isGoal
      ? []
      : Array.from(
          new Set([
            ...("factId" in to && to.factId ? [to.factId] : []),
            ...("factIds" in to && to.factIds ? to.factIds : []),
          ]),
        ).filter(Boolean);

    if (!isGoal && targetFactIds.length === 0) {
      throw new Error(`cannot conclude possibility ${id} without at least one target fact`);
    }

    const existing = this.get(id);
    const serializedOps = operations ? serializeEdgeOperations(operations) : null;
    const result = serializedOps
      ? this.db.run(
          `UPDATE possibilities
			 SET to_fact_id = ?, to_goal_id = ?, concluded_at = ?, operations_json = ?
			 WHERE id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL`,
          isGoal ? null : (targetFactIds[0] ?? null),
          isGoal ? to.goalId : null,
          at,
          serializedOps,
          id,
        )
      : this.db.run(
          `UPDATE possibilities
			 SET to_fact_id = ?, to_goal_id = ?, concluded_at = ?
			 WHERE id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL`,
          isGoal ? null : (targetFactIds[0] ?? null),
          isGoal ? to.goalId : null,
          at,
          id,
        );
    if (result === 0 || !existing) {
      throw new Error(`possibility ${id} is already concluded or does not exist`);
    }

    this.addTargets(id, targetFactIds, existing.taskId);
  }

  setOperations(id: string, operations: EdgeOperation[]): void {
    const serializedOps = serializeEdgeOperations(operations);
    this.db.run("UPDATE possibilities SET operations_json = ? WHERE id = ?", serializedOps, id);
  }

  setCostProfile(id: string, costProfile: PossibilityCostProfile): void {
    const serialized = serializePossibilityCostProfile(costProfile);
    if (!serialized) return;
    this.db.run(
      "UPDATE possibilities SET cost_profile_json = ? WHERE id = ? AND owner IS NULL AND to_fact_id IS NULL AND to_goal_id IS NULL AND superseded_at IS NULL",
      serialized,
      id,
    );
  }

  private addEdgeFacts(
    table: "possibility_sources" | "possibility_targets",
    possibilityId: string,
    factIds: string[],
    taskId: string,
  ): void {
    for (const factId of factIds) {
      this.db.run(
        `INSERT INTO ${table} (possibility_id, task_id, fact_id) VALUES (?, ?, ?) ON CONFLICT(possibility_id, fact_id) DO NOTHING`,
        possibilityId,
        taskId,
        factId,
      );
    }
  }

  addSources(possibilityId: string, factIds: string[], taskId: string): void {
    this.addEdgeFacts("possibility_sources", possibilityId, factIds, taskId);
  }

  addTargets(possibilityId: string, factIds: string[], taskId: string): void {
    this.addEdgeFacts("possibility_targets", possibilityId, factIds, taskId);
  }

  listSources(possibilityId: string): string[] {
    return this.db
      .all(
        "SELECT fact_id FROM possibility_sources WHERE possibility_id = ? ORDER BY rowid ASC",
        possibilityId,
      )
      .map((row) => String(row["fact_id"]));
  }

  listTargets(possibilityId: string): string[] {
    const rows = this.db
      .all(
        "SELECT fact_id FROM possibility_targets WHERE possibility_id = ? ORDER BY rowid ASC",
        possibilityId,
      )
      .map((row) => String(row["fact_id"]));
    if (rows.length > 0) return rows;
    const row = this.db.get("SELECT to_fact_id FROM possibilities WHERE id = ?", possibilityId);
    const toFactId = row?.["to_fact_id"];
    return typeof toFactId === "string" && toFactId ? [toFactId] : [];
  }

  listFactsSupporting(possibilityId: string): string[] {
    return this.listSources(possibilityId);
  }

  listConcluding(factId: string): Possibility[] {
    return this.db
      .all(
        `SELECT DISTINCT p.*
         FROM possibilities p
         LEFT JOIN possibility_targets pt ON pt.possibility_id = p.id
         WHERE p.to_fact_id = ? OR pt.fact_id = ?
         ORDER BY p.seq ASC`,
        factId,
        factId,
      )
      .map(toPossibility);
  }

  getSeq(id: string): number | undefined {
    const row = this.db.get("SELECT seq FROM possibilities WHERE id = ?", id);
    return row ? Number(row["seq"]) : undefined;
  }
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

class SqliteBranchRepository implements BranchRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  insert(branch: Branch): void {
    this.db.run(
      "INSERT INTO branches (id, task_id, name, head_fact_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      branch.id,
      branch.taskId,
      branch.name,
      branch.headFactId,
      branch.state,
      branch.createdAt,
      branch.updatedAt,
    );
  }

  get(id: string): Branch | undefined {
    const row = this.db.get("SELECT * FROM branches WHERE id = ?", id);
    return row ? toBranch(row) : undefined;
  }

  listByTask(taskId: string): Branch[] {
    return this.db
      .all("SELECT * FROM branches WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map(toBranch);
  }

  updateHead(id: string, headFactId: string | null, at: string): void {
    this.db.run(
      "UPDATE branches SET head_fact_id = ?, updated_at = ? WHERE id = ?",
      headFactId,
      at,
      id,
    );
  }

  updateState(id: string, state: Branch["state"], at: string): void {
    this.db.run("UPDATE branches SET state = ?, updated_at = ? WHERE id = ?", state, at, id);
  }
}

// ---------------------------------------------------------------------------
// Refs / Reflog
// ---------------------------------------------------------------------------

class SqliteRefRepository implements RefRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  get(taskId: string, name: string): Ref | undefined {
    const row = this.db.get("SELECT * FROM refs WHERE task_id = ? AND name = ?", taskId, name);
    return row ? toRef(row) : undefined;
  }

  listByTask(taskId: string): Ref[] {
    return this.db.all("SELECT * FROM refs WHERE task_id = ? ORDER BY name ASC", taskId).map(toRef);
  }

  set(taskId: string, name: string, branchId: string, at: string): void {
    this.db.run(
      `INSERT INTO refs (task_id, name, branch_id, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(task_id, name) DO UPDATE SET branch_id = excluded.branch_id, updated_at = excluded.updated_at`,
      taskId,
      name,
      branchId,
      at,
    );
  }

  appendReflog(entry: Omit<ReflogEntry, "id">): void {
    this.db.run(
      "INSERT INTO reflog (task_id, ref_name, from_branch, to_branch, reason, at) VALUES (?, ?, ?, ?, ?, ?)",
      entry.taskId,
      entry.refName,
      entry.fromBranch,
      entry.toBranch,
      entry.reason,
      entry.at,
    );
  }

  listReflog(taskId: string): ReflogEntry[] {
    return this.db
      .all("SELECT * FROM reflog WHERE task_id = ? ORDER BY id ASC", taskId)
      .map(toReflogEntry);
  }
}

// ---------------------------------------------------------------------------
// Seen Facts
// ---------------------------------------------------------------------------

class SqliteSeenFactRepository implements SeenFactRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  markSeen(agentKey: string, factIds: string[], at: string): void {
    for (const factId of factIds) {
      this.db.run(
        "INSERT INTO agent_seen_facts (agent_key, fact_id, seen_at) VALUES (?, ?, ?) ON CONFLICT(agent_key, fact_id) DO NOTHING",
        agentKey,
        factId,
        at,
      );
    }
  }

  listSeen(agentKey: string): string[] {
    return this.db
      .all("SELECT fact_id FROM agent_seen_facts WHERE agent_key = ?", agentKey)
      .map((row) => String(row["fact_id"]));
  }

  listByTask(taskId: string): Array<{ agentKey: string; factId: string; seenAt: string }> {
    return this.db
      .all(
        `SELECT asf.agent_key, asf.fact_id, asf.seen_at
         FROM agent_seen_facts asf
         JOIN facts f ON f.id = asf.fact_id
         WHERE f.task_id = ?
         ORDER BY asf.seen_at ASC, asf.agent_key ASC, asf.fact_id ASC`,
        taskId,
      )
      .map((row) => ({
        agentKey: String(row["agent_key"]),
        factId: String(row["fact_id"]),
        seenAt: String(row["seen_at"]),
      }));
  }

  clear(agentKey: string): void {
    this.db.run("DELETE FROM agent_seen_facts WHERE agent_key = ?", agentKey);
  }
}

// ---------------------------------------------------------------------------
// Application settings
// ---------------------------------------------------------------------------

class SqliteSettingsRepository implements SettingsRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  get(key: string): string | undefined {
    const row = this.db.get("SELECT value FROM app_settings WHERE key = ?", key);
    return row && typeof row["value"] === "string" ? row["value"] : undefined;
  }

  getAll(): Record<string, string> {
    const rows = this.db.all("SELECT key, value FROM app_settings ORDER BY key ASC");
    const result: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row["key"] === "string" && typeof row["value"] === "string") {
        result[row["key"]] = row["value"];
      }
    }
    return result;
  }

  set(key: string, value: string, at: string): void {
    this.db.run(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      at,
    );
  }

  delete(key: string): void {
    this.db.run("DELETE FROM app_settings WHERE key = ?", key);
  }
}

// ---------------------------------------------------------------------------
// Agent execution runs
// ---------------------------------------------------------------------------

class SqliteAgentRunRepository implements AgentRunRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  create(run: AgentRunRecord): void {
    const messages = run.messages ?? [];
    const tokenUsage = run.tokenUsage ?? summarizeMessagesTokenUsage(messages, run.model);
    const summaryCounts = computeMessageCounts(messages);
    this.db.run(
      `INSERT INTO agent_runs (
        id, task_id, kind, parent_agent_id, possibility_id,
        possibility_description, possibility_path, derived_from_creator,
        round, model, status, started_at, finished_at, error,
        fact_ids, spawned_possibility_ids, claimed_goal_ids, messages, token_usage,
        summary_counts, msg_rev
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      run.id,
      run.taskId,
      run.kind,
      run.parentAgentId,
      run.possibilityId,
      run.possibilityDescription ?? null,
      run.possibilityPath ?? null,
      run.derivedFromCreator ?? null,
      run.round,
      run.model,
      run.status,
      run.startedAt,
      run.finishedAt,
      run.error ?? null,
      JSON.stringify(run.factIds ?? []),
      JSON.stringify(run.spawnedPossibilityIds ?? []),
      JSON.stringify(run.claimedGoalIds ?? []),
      JSON.stringify(messages),
      JSON.stringify(tokenUsage),
      JSON.stringify(summaryCounts),
    );
  }

  update(
    id: string,
    patch: Partial<Omit<AgentRunRecord, "id" | "taskId" | "kind" | "startedAt">>,
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.parentAgentId !== undefined) {
      sets.push("parent_agent_id = ?");
      params.push(patch.parentAgentId);
    }
    if (patch.possibilityId !== undefined) {
      sets.push("possibility_id = ?");
      params.push(patch.possibilityId);
    }
    if (patch.possibilityDescription !== undefined) {
      sets.push("possibility_description = ?");
      params.push(patch.possibilityDescription);
    }
    if (patch.possibilityPath !== undefined) {
      sets.push("possibility_path = ?");
      params.push(patch.possibilityPath);
    }
    if (patch.derivedFromCreator !== undefined) {
      sets.push("derived_from_creator = ?");
      params.push(patch.derivedFromCreator);
    }
    if (patch.round !== undefined) {
      sets.push("round = ?");
      params.push(patch.round);
    }
    if (patch.model !== undefined) {
      sets.push("model = ?");
      params.push(patch.model);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      params.push(patch.finishedAt);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error);
    } else if (patch.status === "completed" || patch.status === "running") {
      sets.push("error = NULL");
    }
    if (patch.factIds !== undefined) {
      sets.push("fact_ids = ?");
      params.push(JSON.stringify(patch.factIds));
    }
    if (patch.spawnedPossibilityIds !== undefined) {
      sets.push("spawned_possibility_ids = ?");
      params.push(JSON.stringify(patch.spawnedPossibilityIds));
    }
    if (patch.claimedGoalIds !== undefined) {
      sets.push("claimed_goal_ids = ?");
      params.push(JSON.stringify(patch.claimedGoalIds));
    }
    if (patch.messages !== undefined) {
      sets.push("messages = ?");
      params.push(JSON.stringify(patch.messages));
      sets.push("summary_counts = ?");
      params.push(JSON.stringify(computeMessageCounts(patch.messages)));
      sets.push("msg_rev = msg_rev + 1");
    }
    if (patch.tokenUsage !== undefined) {
      sets.push("token_usage = ?");
      params.push(JSON.stringify(patch.tokenUsage));
    } else if (patch.messages !== undefined || patch.model !== undefined) {
      let messages: AgentTranscriptMessage[] | undefined = patch.messages;
      let model: string | null | undefined = patch.model;
      if (messages === undefined || model === undefined) {
        const existing = this.db.get<Record<string, unknown>>(
          "SELECT model, messages FROM agent_runs WHERE id = ?",
          id,
        );
        if (existing) {
          if (model === undefined) {
            model = typeof existing["model"] === "string" ? existing["model"] : null;
          }
          if (messages === undefined) {
            try {
              const parsed = JSON.parse(String(existing["messages"] ?? "[]"));
              messages = Array.isArray(parsed) ? (parsed as AgentTranscriptMessage[]) : [];
            } catch {
              messages = [];
            }
          }
        }
      }
      const tokenUsage = summarizeMessagesTokenUsage(messages ?? [], model ?? null);
      sets.push("token_usage = ?");
      params.push(JSON.stringify(tokenUsage));
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.run(`UPDATE agent_runs SET ${sets.join(", ")} WHERE id = ?`, ...params);
  }

  get(id: string): AgentRunRecord | undefined {
    const row = this.db.get("SELECT * FROM agent_runs WHERE id = ?", id);
    return row ? toAgentRun(row) : undefined;
  }

  listByTask(taskId: string): AgentRunRecord[] {
    return this.db
      .all("SELECT * FROM agent_runs WHERE task_id = ? ORDER BY started_at ASC", taskId)
      .map(toAgentRun);
  }

  listAll(): AgentRunRecord[] {
    return this.db.all("SELECT * FROM agent_runs ORDER BY started_at ASC").map(toAgentRun);
  }

  private mapAndBackfillSummaries(rows: Record<string, unknown>[]): AgentRunSummary[] {
    if (rows.length === 0) return [];
    const results: AgentRunSummary[] = [];
    const backfills: Array<{
      id: string;
      countsJson: string | null;
      tokenJson: string | null;
    }> = [];

    for (const row of rows) {
      const mapped = rowAgentRunSummary(row);
      results.push(mapped.summary);
      if (mapped.needsCountsBackfill || mapped.needsTokenBackfill) {
        backfills.push({
          id: mapped.summary.id,
          countsJson: mapped.needsCountsBackfill
            ? JSON.stringify({
                messageCount: mapped.summary.messageCount,
                thinkingCount: mapped.summary.thinkingCount,
                toolCallCount: mapped.summary.toolCallCount,
              })
            : null,
          tokenJson: mapped.needsTokenBackfill ? JSON.stringify(mapped.summary.tokenUsage) : null,
        });
      }
    }

    if (backfills.length > 0) {
      this.db.transaction(() => {
        for (const entry of backfills) {
          this.db.run(
            `UPDATE agent_runs
             SET summary_counts = COALESCE(summary_counts, ?),
                 token_usage = COALESCE(token_usage, ?)
             WHERE id = ?`,
            entry.countsJson,
            entry.tokenJson,
            entry.id,
          );
        }
      });
    }

    return results;
  }

  private static readonly SUMMARY_COLUMNS = `
    id, task_id, kind, parent_agent_id, possibility_id,
    possibility_description, possibility_path, derived_from_creator,
    round, model, status, started_at, finished_at, error,
    fact_ids, spawned_possibility_ids, claimed_goal_ids,
    token_usage, summary_counts,
    CASE WHEN summary_counts IS NULL OR token_usage IS NULL THEN messages ELSE NULL END AS messages
  `;

  getSummary(id: string): AgentRunSummary | undefined {
    const row = this.db.get<Record<string, unknown>>(
      `SELECT ${SqliteAgentRunRepository.SUMMARY_COLUMNS} FROM agent_runs WHERE id = ?`,
      id,
    );
    return row ? this.mapAndBackfillSummaries([row])[0] : undefined;
  }

  listSummariesByTask(taskId: string): AgentRunSummary[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT ${SqliteAgentRunRepository.SUMMARY_COLUMNS}
       FROM agent_runs
       WHERE task_id = ?
       ORDER BY started_at ASC`,
      taskId,
    );
    return this.mapAndBackfillSummaries(rows);
  }

  listChildSummaries(parentAgentId: string): AgentRunSummary[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT ${SqliteAgentRunRepository.SUMMARY_COLUMNS}
       FROM agent_runs
       WHERE parent_agent_id = ?
       ORDER BY started_at ASC`,
      parentAgentId,
    );
    return this.mapAndBackfillSummaries(rows);
  }

  getTaskSignature(taskId: string): string {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT id, status, finished_at, fact_ids, msg_rev
       FROM agent_runs
       WHERE task_id = ?
       ORDER BY rowid ASC`,
      taskId,
    );
    if (rows.length === 0) return "0";
    let out = String(rows.length);
    for (const row of rows) {
      out += `|${String(row["id"])}:${String(row["status"])}:${String(row["finished_at"] ?? "")}:${String(row["fact_ids"] ?? "")}:${String(row["msg_rev"] ?? 0)}`;
    }
    return out;
  }

  summarizeTokenUsageByTask(taskId: string): TokenUsageSummary {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT model, token_usage, CASE WHEN token_usage IS NULL THEN messages ELSE NULL END AS messages
       FROM agent_runs
       WHERE task_id = ?`,
      taskId,
    );
    return mergeTokenUsageSummaries(rows.map((row) => rowTokenUsageSummary(row)));
  }

  summarizeTokenUsageByProject(projectId: string): Map<string, TokenUsageSummary> {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT r.task_id, r.model, r.token_usage,
              CASE WHEN r.token_usage IS NULL THEN r.messages ELSE NULL END AS messages
       FROM agent_runs r
       JOIN tasks t ON t.id = r.task_id
       WHERE t.project_id = ?`,
      projectId,
    );
    const grouped = new Map<string, TokenUsageSummary[]>();
    for (const row of rows) {
      const taskId = typeof row["task_id"] === "string" ? row["task_id"] : "";
      if (!taskId) continue;
      const list = grouped.get(taskId);
      const summary = rowTokenUsageSummary(row);
      if (list) list.push(summary);
      else grouped.set(taskId, [summary]);
    }
    const result = new Map<string, TokenUsageSummary>();
    for (const [taskId, list] of grouped.entries()) {
      result.set(taskId, mergeTokenUsageSummaries(list));
    }
    return result;
  }
}

class SqliteSchedulerQueueRepository implements SchedulerQueueRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  list(): StoredQueueEntry[] {
    return this.db
      .all("SELECT * FROM scheduler_queue ORDER BY position ASC, added_at ASC")
      .map(toQueueEntry);
  }

  listByProject(projectId: string): StoredQueueEntry[] {
    return this.db
      .all(
        "SELECT * FROM scheduler_queue WHERE project_id = ? ORDER BY position ASC, added_at ASC",
        projectId,
      )
      .map(toQueueEntry);
  }

  get(taskId: string): StoredQueueEntry | undefined {
    const row = this.db.get("SELECT * FROM scheduler_queue WHERE task_id = ?", taskId);
    return row ? toQueueEntry(row) : undefined;
  }

  private normalizePositions(): void {
    const rows = this.list();
    rows.forEach((entry, index) => {
      if (entry.position !== index) {
        this.db.run(
          "UPDATE scheduler_queue SET position = ? WHERE task_id = ?",
          index,
          entry.taskId,
        );
      }
    });
  }

  enqueue(
    items: Array<{ taskId: string; projectId: string; addedAt: string }>,
    options?: { front?: boolean },
  ): StoredQueueEntry[] {
    if (items.length === 0) return this.list();
    return this.db.transaction(() => {
      const existing = this.list();
      const existingIds = new Set(existing.map((item) => item.taskId));
      const newItems = items.filter((item) => {
        if (existingIds.has(item.taskId)) return false;
        existingIds.add(item.taskId);
        return true;
      });
      if (newItems.length === 0) return existing;

      if (options?.front) {
        const shift = newItems.length;
        for (let i = existing.length - 1; i >= 0; i--) {
          const entry = existing[i]!;
          this.db.run(
            "UPDATE scheduler_queue SET position = ? WHERE task_id = ?",
            entry.position + shift,
            entry.taskId,
          );
        }
        newItems.forEach((item, index) => {
          this.db.run(
            `INSERT INTO scheduler_queue (task_id, project_id, position, status, added_at, dispatched_at)
             VALUES (?, ?, ?, 'queued', ?, NULL)`,
            item.taskId,
            item.projectId,
            index,
            item.addedAt,
          );
        });
      } else {
        let nextPos = existing.length;
        for (const item of newItems) {
          this.db.run(
            `INSERT INTO scheduler_queue (task_id, project_id, position, status, added_at, dispatched_at)
             VALUES (?, ?, ?, 'queued', ?, NULL)`,
            item.taskId,
            item.projectId,
            nextPos++,
            item.addedAt,
          );
        }
      }
      this.normalizePositions();
      return this.list();
    });
  }

  requeueToBack(item: { taskId: string; projectId: string; addedAt: string }): StoredQueueEntry {
    return this.db.transaction(() => {
      const existing = this.list();
      const tailPos = existing.length > 0 ? existing[existing.length - 1]!.position + 1 : 0;
      const current = existing.find((entry) => entry.taskId === item.taskId);
      if (current) {
        this.db.run(
          "UPDATE scheduler_queue SET position = ?, status = 'queued', dispatched_at = NULL WHERE task_id = ?",
          tailPos,
          item.taskId,
        );
      } else {
        this.db.run(
          `INSERT INTO scheduler_queue (task_id, project_id, position, status, added_at, dispatched_at)
           VALUES (?, ?, ?, 'queued', ?, NULL)`,
          item.taskId,
          item.projectId,
          tailPos,
          item.addedAt,
        );
      }
      this.normalizePositions();
      return this.get(item.taskId)!;
    });
  }

  remove(taskIds: string[]): number {
    if (taskIds.length === 0) return 0;
    return this.db.transaction(() => {
      let removed = 0;
      for (const taskId of taskIds) {
        removed += this.db.run("DELETE FROM scheduler_queue WHERE task_id = ?", taskId);
      }
      if (removed > 0) {
        this.normalizePositions();
      }
      return removed;
    });
  }

  clear(projectId?: string): number {
    return this.db.transaction(() => {
      const removed = projectId
        ? this.db.run(
            "DELETE FROM scheduler_queue WHERE project_id = ? AND status = 'queued'",
            projectId,
          )
        : this.db.run("DELETE FROM scheduler_queue WHERE status = 'queued'");
      if (removed > 0) {
        this.normalizePositions();
      }
      return removed;
    });
  }

  reorder(orderedTaskIds: string[], projectId?: string): StoredQueueEntry[] {
    return this.db.transaction(() => {
      const all = this.list();
      if (all.length <= 1) return all;

      let arranged: StoredQueueEntry[];
      if (projectId) {
        const slotIndices: number[] = [];
        const scopedEntries: StoredQueueEntry[] = [];
        all.forEach((entry, idx) => {
          if (entry.projectId === projectId) {
            slotIndices.push(idx);
            scopedEntries.push(entry);
          }
        });
        const scopedById = new Map(scopedEntries.map((e) => [e.taskId, e]));
        const reorderedScoped: StoredQueueEntry[] = [];
        const placed = new Set<string>();
        for (const id of orderedTaskIds) {
          const hit = scopedById.get(id);
          if (hit && !placed.has(id)) {
            placed.add(id);
            reorderedScoped.push(hit);
          }
        }
        for (const entry of scopedEntries) {
          if (!placed.has(entry.taskId)) {
            reorderedScoped.push(entry);
          }
        }
        arranged = [...all];
        slotIndices.forEach((slotIdx, i) => {
          arranged[slotIdx] = reorderedScoped[i]!;
        });
      } else {
        const byId = new Map(all.map((e) => [e.taskId, e]));
        const reordered: StoredQueueEntry[] = [];
        const placed = new Set<string>();
        for (const id of orderedTaskIds) {
          const hit = byId.get(id);
          if (hit && !placed.has(id)) {
            placed.add(id);
            reordered.push(hit);
          }
        }
        for (const entry of all) {
          if (!placed.has(entry.taskId)) {
            reordered.push(entry);
          }
        }
        arranged = reordered;
      }

      arranged.forEach((entry, pos) => {
        this.db.run("UPDATE scheduler_queue SET position = ? WHERE task_id = ?", pos, entry.taskId);
      });
      return this.list();
    });
  }

  markDispatched(taskId: string, dispatchedAt: string): void {
    this.db.run(
      "UPDATE scheduler_queue SET status = 'dispatched', dispatched_at = ? WHERE task_id = ?",
      dispatchedAt,
      taskId,
    );
  }

  markQueued(taskId: string): void {
    this.db.run(
      "UPDATE scheduler_queue SET status = 'queued', dispatched_at = NULL WHERE task_id = ?",
      taskId,
    );
  }
}

class SqliteBackgroundTaskRepository implements BackgroundTaskRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  upsert(record: PersistedBackgroundTask): void {
    this.db.run(
      `INSERT INTO background_tasks (
        id, task_id, kind, status, label, command, pid, exit_code, signal,
        log_path, output_path, result_summary, created_by_agent_key,
        possibility_id, started_at_ms, ended_at_ms, interrupted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        pid = excluded.pid,
        exit_code = excluded.exit_code,
        signal = excluded.signal,
        log_path = excluded.log_path,
        output_path = excluded.output_path,
        result_summary = excluded.result_summary,
        ended_at_ms = excluded.ended_at_ms,
        interrupted_at = excluded.interrupted_at`,
      record.id,
      record.taskId,
      record.kind,
      record.status,
      record.label,
      record.command,
      record.pid,
      record.exitCode,
      record.signal,
      record.logPath,
      record.outputPath,
      record.resultSummary,
      record.createdByAgentKey,
      record.possibilityId,
      record.startedAtMs,
      record.endedAtMs,
      record.interruptedAt,
    );
  }

  listByTask(taskId: string): PersistedBackgroundTask[] {
    return this.db
      .all(
        "SELECT * FROM background_tasks WHERE task_id = ? ORDER BY started_at_ms ASC",
        taskId,
      )
      .map(toPersistedBackgroundTask);
  }

  markRunningAsInterrupted(reason: string, at: string): number {
    return this.db.run(
      `UPDATE background_tasks
         SET status = 'interrupted',
             interrupted_at = ?,
             ended_at_ms = COALESCE(ended_at_ms, CAST(strftime('%s', ?) AS INTEGER) * 1000),
             result_summary = COALESCE(result_summary, ?)
       WHERE status = 'running'`,
      at,
      at,
      reason,
    );
  }

  deleteByTask(taskId: string): number {
    return this.db.run("DELETE FROM background_tasks WHERE task_id = ?", taskId);
  }
}

function toPersistedBackgroundTask(row: Record<string, unknown>): PersistedBackgroundTask {
  const str = (v: unknown): string | null =>
    v === null || v === undefined ? null : String(v);
  const num = (v: unknown): number | null =>
    v === null || v === undefined ? null : Number(v);
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind),
    status: String(row.status),
    label: str(row.label),
    command: String(row.command ?? ""),
    pid: num(row.pid),
    exitCode: num(row.exit_code),
    signal: str(row.signal),
    logPath: String(row.log_path ?? ""),
    outputPath: str(row.output_path),
    resultSummary: str(row.result_summary),
    createdByAgentKey: str(row.created_by_agent_key),
    possibilityId: str(row.possibility_id),
    startedAtMs: Number(row.started_at_ms ?? 0),
    endedAtMs: num(row.ended_at_ms),
    interruptedAt: str(row.interrupted_at),
  };
}

class SqliteTaskBudgetEventRepository implements TaskBudgetEventRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  insert(event: TaskBudgetEvent): void {
    this.db.run(
      `INSERT INTO task_budget_events (
        id, task_id, kind, granted_ms, remaining_soft_ms, remaining_hard_ms,
        reason, agent_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.id,
      event.taskId,
      event.kind,
      event.grantedMs,
      event.remainingSoftMs,
      event.remainingHardMs,
      event.reason,
      event.agentKey,
      event.createdAt,
    );
  }

  listByTask(taskId: string): TaskBudgetEvent[] {
    return this.db
      .all(
        "SELECT * FROM task_budget_events WHERE task_id = ? ORDER BY created_at ASC, rowid ASC",
        taskId,
      )
      .map(toTaskBudgetEvent);
  }

  deleteByTask(taskId: string): number {
    return this.db.run("DELETE FROM task_budget_events WHERE task_id = ?", taskId);
  }
}

function toTaskBudgetEvent(row: Record<string, unknown>): TaskBudgetEvent {
  const num = (v: unknown): number | null =>
    v === null || v === undefined ? null : Number(v);
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind) as TaskBudgetEventKind,
    grantedMs: Number(row.granted_ms ?? 0),
    remainingSoftMs: num(row.remaining_soft_ms),
    remainingHardMs: num(row.remaining_hard_ms),
    reason: String(row.reason ?? ""),
    agentKey: row.agent_key === null || row.agent_key === undefined ? null : String(row.agent_key),
    createdAt: String(row.created_at),
  };
}

class SqliteTaskReportRepository implements TaskReportRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  get(taskId: string): TaskReport | undefined {
    const row = this.db.get("SELECT * FROM task_reports WHERE task_id = ?", taskId);
    return row ? toTaskReport(row) : undefined;
  }

  listByProject(projectId: string): TaskReport[] {
    return this.db
      .all("SELECT * FROM task_reports WHERE project_id = ? ORDER BY updated_at DESC", projectId)
      .map(toTaskReport);
  }

  upsert(report: TaskReport): void {
    this.db.run(
      `INSERT INTO task_reports (
        task_id, project_id, status, markdown, model, agent_run_id, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        project_id = excluded.project_id,
        status = excluded.status,
        markdown = excluded.markdown,
        model = excluded.model,
        agent_run_id = excluded.agent_run_id,
        error = excluded.error,
        updated_at = excluded.updated_at`,
      report.taskId,
      report.projectId,
      report.status,
      report.markdown,
      report.model,
      report.agentRunId,
      report.error,
      report.createdAt,
      report.updatedAt,
    );
  }

  delete(taskId: string): boolean {
    const changes = this.db.run("DELETE FROM task_reports WHERE task_id = ?", taskId);
    return changes > 0;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Build the full repository set backed by one SQLite database. */
export function createSqliteRepositories(db: Database): Repositories {
  return {
    projects: new SqliteProjectRepository(db),
    tasks: new SqliteTaskRepository(db),
    goals: new SqliteGoalRepository(db),
    assets: new SqliteAssetRepository(db),
    facts: new SqliteFactRepository(db),
    possibilities: new SqlitePossibilityRepository(db),
    branches: new SqliteBranchRepository(db),
    refs: new SqliteRefRepository(db),
    seen: new SqliteSeenFactRepository(db),
    settings: new SqliteSettingsRepository(db),
    agentRuns: new SqliteAgentRunRepository(db),
    schedulerQueue: new SqliteSchedulerQueueRepository(db),
    taskReports: new SqliteTaskReportRepository(db),
    taskBudgetEvents: new SqliteTaskBudgetEventRepository(db),
    backgroundTasks: new SqliteBackgroundTaskRepository(db),
    transaction: <T>(fn: () => T) => db.transaction(fn),
  };
}
