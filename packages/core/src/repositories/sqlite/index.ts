import type { Database } from "../../db/database.ts";
import type {
  Asset,
  AssetKind,
  AssetState,
  Branch,
  CheckerKind,
  Fact,
  Goal,
  Possibility,
  PossibilityWithSources,
  Project,
  ProjectSettings,
  Ref,
  ReflogEntry,
  Task,
  TaskStatus,
} from "../../types.ts";
import type {
  AssetRepository,
  BranchRepository,
  FactRepository,
  GoalRepository,
  PossibilityRepository,
  ProjectRepository,
  RefRepository,
  Repositories,
  SeenFactRepository,
  SettingsRepository,
  TaskRepository,
} from "../interfaces.ts";
import {
  stringifyMeta,
  toAsset,
  toBranch,
  toFact,
  toGoal,
  toPossibility,
  toProject,
  toRef,
  toReflogEntry,
  toTask,
} from "./mappers.ts";

/**
 * Delete a task and all rows referencing it in foreign-key order.
 *
 * `facts.asset_id`, `possibilities.to_fact_id`, and `branches.head_fact_id`
 * do not specify `ON DELETE CASCADE`, so deleting children explicitly in
 * dependency order prevents foreign key constraint errors.
 */
function deleteTaskRows(db: Database, taskId: string): number {
  db.run("DELETE FROM reflog WHERE task_id = ?", taskId);
  db.run(
    "DELETE FROM agent_seen_facts WHERE fact_id IN (SELECT id FROM facts WHERE task_id = ?)",
    taskId,
  );
  db.run("DELETE FROM refs WHERE task_id = ?", taskId);
  db.run("DELETE FROM branches WHERE task_id = ?", taskId);
  db.run("DELETE FROM possibility_sources WHERE task_id = ?", taskId);
  db.run("DELETE FROM possibilities WHERE task_id = ?", taskId);
  db.run("DELETE FROM goals WHERE task_id = ?", taskId);
  db.run("DELETE FROM facts WHERE task_id = ?", taskId);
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
    return this.db.all("SELECT * FROM projects ORDER BY created_at ASC").map(toProject);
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
      "INSERT INTO tasks (id, project_id, title, status, created_at, external_id) VALUES (?, ?, ?, ?, ?, ?)",
      task.id,
      task.projectId,
      task.title,
      task.status,
      task.createdAt,
      task.externalId,
    );
  }

  get(id: string): Task | undefined {
    const row = this.db.get("SELECT * FROM tasks WHERE id = ?", id);
    return row ? toTask(row) : undefined;
  }

  listByProject(projectId: string): Task[] {
    return this.db
      .all("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC", projectId)
      .map(toTask);
  }

  list(): Task[] {
    return this.db.all("SELECT * FROM tasks ORDER BY created_at ASC").map(toTask);
  }

  updateStatus(id: string, status: TaskStatus): void {
    this.db.run("UPDATE tasks SET status = ? WHERE id = ?", status, id);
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
      "INSERT INTO assets (id, project_id, kind, name, meta, state) VALUES (?, ?, ?, ?, ?, ?)",
      asset.id,
      asset.projectId,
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
      .all("SELECT * FROM assets WHERE project_id = ? ORDER BY name ASC", projectId)
      .map(toAsset);
  }

  updateState(id: string, state: AssetState): void {
    this.db.run("UPDATE assets SET state = ? WHERE id = ?", state, id);
  }

  updateMeta(id: string, meta: Record<string, unknown>): void {
    this.db.run("UPDATE assets SET meta = ? WHERE id = ?", stringifyMeta(meta), id);
  }

  findByName(projectId: string, kind: AssetKind, name: string): Asset | undefined {
    const row = this.db.get(
      "SELECT * FROM assets WHERE project_id = ? AND kind = ? AND name = ?",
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
      `INSERT INTO facts (id, task_id, content, path, asset_id, origin, discovered_by, created_at, seq)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO NOTHING`,
      fact.id,
      fact.taskId,
      fact.content,
      fact.path,
      fact.assetId,
      fact.origin,
      fact.discoveredBy,
      fact.createdAt,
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
      `INSERT INTO possibilities (id, task_id, description, creator, owner, claimed_at, last_seen_at, to_fact_id, to_goal_id, path, created_at, concluded_at, seq)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      possibility.seq,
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
    return possibilities.map((p) => ({
      ...p,
      sources: this.listSources(p.id),
    }));
  }

  listUnclaimed(taskId: string): Possibility[] {
    return this.db
      .all(
        "SELECT * FROM possibilities WHERE task_id = ? AND owner IS NULL AND to_fact_id IS NULL AND to_goal_id IS NULL ORDER BY created_at ASC",
        taskId,
      )
      .map(toPossibility);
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

  touch(id: string, at: string): void {
    this.db.run("UPDATE possibilities SET last_seen_at = ? WHERE id = ?", at, id);
  }

  /**
   * Conclude a Possibility. Terminal: once `to_fact_id`/`to_goal_id` is set,
   * it can never change (spec §3.3).
   */
  conclude(id: string, to: { factId: string } | { goalId: string }, at: string): void {
    const isFact = "factId" in to;
    const result = this.db.run(
      `UPDATE possibilities
			 SET to_fact_id = ?, to_goal_id = ?, concluded_at = ?
			 WHERE id = ? AND to_fact_id IS NULL AND to_goal_id IS NULL`,
      isFact ? to.factId : null,
      isFact ? null : to.goalId,
      at,
      id,
    );
    if (result === 0) {
      throw new Error(`possibility ${id} is already concluded or does not exist`);
    }
  }

  addSources(possibilityId: string, factIds: string[], taskId: string): void {
    for (const factId of factIds) {
      this.db.run(
        "INSERT INTO possibility_sources (possibility_id, task_id, fact_id) VALUES (?, ?, ?) ON CONFLICT(possibility_id, fact_id) DO NOTHING",
        possibilityId,
        taskId,
        factId,
      );
    }
  }

  listSources(possibilityId: string): string[] {
    return this.db
      .all(
        "SELECT fact_id FROM possibility_sources WHERE possibility_id = ? ORDER BY rowid ASC",
        possibilityId,
      )
      .map((row) => String(row["fact_id"]));
  }

  listFactsSupporting(possibilityId: string): string[] {
    return this.listSources(possibilityId);
  }

  listConcluding(factId: string): Possibility[] {
    return this.db
      .all("SELECT * FROM possibilities WHERE to_fact_id = ?", factId)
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
  };
}
