/**
 * SQLite schema (spec §3.1).
 *
 * Written as plain SQL and applied by a lightweight migration runner — no ORM,
 * because implicit ORM behaviour fights the append-only semantics.
 *
 * Additive changes go at the bottom of MIGRATIONS as a new numbered entry.
 * Never edit an applied migration in place.
 */

export const SCHEMA_VERSION = 22;

export const MIGRATIONS: string[] = [
  // --- v1: initial schema -------------------------------------------------
  `
CREATE TABLE projects (
    id            TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    created_at    TEXT NOT NULL
);

CREATE TABLE tasks (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active',
    created_at    TEXT NOT NULL
);
CREATE INDEX idx_tasks_project ON tasks(project_id);

CREATE TABLE goals (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,
    checker_kind  TEXT NOT NULL,
    checker_name  TEXT,
    criteria      TEXT NOT NULL DEFAULT '',
    satisfied     INTEGER NOT NULL DEFAULT 0,
    satisfied_at  TEXT,
    satisfied_by_fact_id TEXT,
    created_at    TEXT NOT NULL
);
CREATE INDEX idx_goals_task ON goals(task_id);

CREATE TABLE assets (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL,
    name          TEXT NOT NULL,
    meta          TEXT NOT NULL DEFAULT '{}',
    state         TEXT NOT NULL DEFAULT 'unknown'
);
CREATE INDEX idx_assets_project ON assets(project_id);

CREATE TABLE facts (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    content       TEXT NOT NULL,
    path          TEXT NOT NULL,
    asset_id      TEXT REFERENCES assets(id),
    origin        TEXT NOT NULL,
    discovered_by TEXT,
    created_at    TEXT NOT NULL,
    -- Insertion sequence. Timestamps have millisecond resolution, so two
    -- Facts written in the same tick are unordered by created_at; this
    -- column gives a total order the context delta relies on.
    seq           INTEGER NOT NULL
);
CREATE INDEX idx_facts_task ON facts(task_id);
CREATE INDEX idx_facts_task_path ON facts(task_id, path);
CREATE INDEX idx_facts_asset ON facts(asset_id);

CREATE TABLE possibilities (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,
    creator       TEXT NOT NULL,
    owner         TEXT,
    claimed_at    TEXT,
    last_seen_at  TEXT,
    to_fact_id    TEXT REFERENCES facts(id),
    to_goal_id    TEXT REFERENCES goals(id),
    path          TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL,
    concluded_at  TEXT,
    -- Insertion sequence, for total ordering against Facts.
    seq           INTEGER NOT NULL
);
CREATE INDEX idx_possibilities_task ON possibilities(task_id);
CREATE INDEX idx_possibilities_owner ON possibilities(owner);

CREATE TABLE possibility_sources (
    possibility_id TEXT NOT NULL REFERENCES possibilities(id) ON DELETE CASCADE,
    task_id        TEXT NOT NULL,
    fact_id        TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    PRIMARY KEY (possibility_id, fact_id)
);
CREATE INDEX idx_ps_fact ON possibility_sources(fact_id);

CREATE TABLE branches (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    head_fact_id  TEXT REFERENCES facts(id),
    state         TEXT NOT NULL DEFAULT 'active',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX idx_branches_task ON branches(task_id);

CREATE TABLE refs (
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    branch_id     TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (task_id, name)
);

CREATE TABLE reflog (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id       TEXT NOT NULL,
    ref_name      TEXT NOT NULL,
    from_branch   TEXT,
    to_branch     TEXT NOT NULL,
    reason        TEXT,
    at            TEXT NOT NULL
);
CREATE INDEX idx_reflog_task ON reflog(task_id);

-- Per-Subagent seen-Fact sets. The incremental context mechanism (spec §5.2)
-- diffs against this table, never against a Fact count heuristic.
CREATE TABLE agent_seen_facts (
    agent_key     TEXT NOT NULL,
    fact_id       TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    seen_at       TEXT NOT NULL,
    PRIMARY KEY (agent_key, fact_id)
);
`,
  // --- v2: project metadata/settings & runtime settings --------------------
  `
ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';

CREATE TABLE app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
`,
  // --- v3: task external id ------------------------------------------------
  // A Task may correspond to a challenge on a remote platform. The platform's
  // identifier (e.g. a CTF's unique_code) is needed to submit answers and to
  // drive the platform's own lifecycle, and it has to survive restarts — so
  // it belongs on the Task rather than in plugin-side state.
  `
ALTER TABLE tasks ADD COLUMN external_id TEXT;

CREATE UNIQUE INDEX idx_tasks_external_id ON tasks(external_id) WHERE external_id IS NOT NULL;
`,
  // --- v4: persisted agent execution lineage & conversation transcripts ----
  `
CREATE TABLE agent_runs (
    id                      TEXT PRIMARY KEY,
    task_id                 TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind                    TEXT NOT NULL,
    parent_agent_id         TEXT,
    possibility_id          TEXT,
    possibility_description TEXT,
    possibility_path        TEXT,
    derived_from_creator    TEXT,
    round                   INTEGER,
    model                   TEXT,
    status                  TEXT NOT NULL DEFAULT 'running',
    started_at              TEXT NOT NULL,
    finished_at             TEXT,
    error                   TEXT,
    fact_ids                TEXT NOT NULL DEFAULT '[]',
    spawned_possibility_ids TEXT NOT NULL DEFAULT '[]',
    claimed_goal_ids        TEXT NOT NULL DEFAULT '[]',
    messages                TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_agent_runs_task ON agent_runs(task_id);
CREATE INDEX idx_agent_runs_parent ON agent_runs(parent_agent_id);
`,
  // --- v5: extensible task metadata & persistent scheduler queue -----------
  `
ALTER TABLE tasks ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';

CREATE TABLE scheduler_queue (
    task_id       TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position      INTEGER NOT NULL,
    status        TEXT NOT NULL DEFAULT 'queued',
    added_at      TEXT NOT NULL,
    dispatched_at TEXT
);
CREATE INDEX idx_scheduler_queue_pos ON scheduler_queue(position);
CREATE INDEX idx_scheduler_queue_project ON scheduler_queue(project_id);
`,
  // --- v6: cached per-run token usage breakdown -------------------------
  `
ALTER TABLE agent_runs ADD COLUMN token_usage TEXT;
`,
  // --- v7: multi-target possibility conclusions ---------------------------
  // A single Possibility exploration commonly discovers multiple Facts in one
  // turn. Recording every produced Fact in `possibility_targets` (mirroring
  // `possibility_sources`) preserves causal edges for all findings rather
  // than orphaning indices [1..N-1] behind a single `to_fact_id`.
  `
CREATE TABLE possibility_targets (
    possibility_id TEXT NOT NULL REFERENCES possibilities(id) ON DELETE CASCADE,
    task_id        TEXT NOT NULL,
    fact_id        TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    PRIMARY KEY (possibility_id, fact_id)
);
CREATE INDEX idx_pt_fact ON possibility_targets(fact_id);

INSERT OR IGNORE INTO possibility_targets (possibility_id, task_id, fact_id)
SELECT id, task_id, to_fact_id
FROM possibilities
WHERE to_fact_id IS NOT NULL;
`,
  // --- v8: normalize legacy completed task statuses to finished -----------
  `
UPDATE tasks
SET status = 'finished'
WHERE status = 'completed';
`,
  // --- v9: deduplicate existing assets and enforce uniqueness ------------
  // Keep one canonical row per (project_id, kind, TRIM(name)), preferring
  // the row referenced by the most Facts (tie-broken by earliest rowid),
  // remap any Facts pointing to duplicates, then add a UNIQUE index so
  // concurrent or repeated callers can never create duplicate targets.
  `
CREATE TEMP TABLE _asset_dedup AS
SELECT
  a.id AS old_id,
  (
    SELECT a2.id
    FROM assets a2
    WHERE a2.project_id = a.project_id
      AND a2.kind = a.kind
      AND TRIM(a2.name) = TRIM(a.name)
    ORDER BY (SELECT COUNT(*) FROM facts f WHERE f.asset_id = a2.id) DESC, a2.rowid ASC
    LIMIT 1
  ) AS keep_id
FROM assets a;

UPDATE facts
SET asset_id = (SELECT d.keep_id FROM _asset_dedup d WHERE d.old_id = facts.asset_id)
WHERE asset_id IN (SELECT old_id FROM _asset_dedup WHERE old_id != keep_id);

DELETE FROM assets
WHERE id IN (SELECT old_id FROM _asset_dedup WHERE old_id != keep_id);

DROP TABLE _asset_dedup;

UPDATE assets
SET name = TRIM(name)
WHERE name != TRIM(name);

CREATE UNIQUE INDEX idx_assets_unique_target ON assets(project_id, kind, name);
`,
  // --- v10: scope container/task assets cleanly to their owning Task -------
  // Single-task container targets belong only to that Task (`task_id`) so
  // reused container IPs across tasks do not cross-contaminate prompts,
  // graphs, or Project-level assets.
  `
ALTER TABLE assets ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;
CREATE INDEX idx_assets_task ON assets(task_id);

DROP INDEX IF EXISTS idx_assets_unique_target;

UPDATE assets
SET task_id = (
  SELECT t.id
  FROM tasks t
  WHERE t.project_id = assets.project_id
    AND t.external_id = json_extract(assets.meta, '$.unique_code')
  LIMIT 1
)
WHERE task_id IS NULL
  AND json_valid(meta)
  AND json_extract(meta, '$.unique_code') IS NOT NULL;

UPDATE assets
SET task_id = (
  SELECT f.task_id
  FROM facts f
  WHERE f.asset_id = assets.id
  GROUP BY f.task_id
  ORDER BY COUNT(*) DESC, MIN(f.seq) ASC
  LIMIT 1
)
WHERE task_id IS NULL
  AND json_valid(meta)
  AND json_extract(meta, '$.container_status') IS NOT NULL
  AND EXISTS (SELECT 1 FROM facts f WHERE f.asset_id = assets.id);

CREATE UNIQUE INDEX idx_assets_unique_project
  ON assets(project_id, kind, name)
  WHERE task_id IS NULL;

CREATE UNIQUE INDEX idx_assets_unique_task
  ON assets(task_id, kind, name)
  WHERE task_id IS NOT NULL;
`,
  // --- v11: scope task external_id uniqueness to project_id -----------------
  // Multiple Projects connected to the same platform (e.g. repeated benchmark
  // runs) legitimately create separate Tasks with the same external_id. Keep
  // external_id unique per Project rather than globally across the database.
  `
DROP INDEX IF EXISTS idx_tasks_external_id;

CREATE UNIQUE INDEX idx_tasks_external_id
  ON tasks(project_id, external_id)
  WHERE external_id IS NOT NULL;
`,
  // --- v12: mark Possibilities the planner replaced ------------------------
  // The planner declares Possibilities faster than the explorers consume them,
  // so every Task accumulated a backlog of directions that were never
  // dispatched (316 on one measured run). `superseded_at` records that a
  // direction was dropped from the candidate pool because the planner declared
  // something else instead. It is deliberately NOT `concluded_at`: a superseded
  // Possibility has no conclusion, and reusing that column would corrupt the
  // causal-depth and wasted-possibility metrics.
  `
ALTER TABLE possibilities ADD COLUMN superseded_at TEXT;
`,
  // --- v13: per-task generated Markdown reports ----------------------------
  `
CREATE TABLE task_reports (
    task_id        TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status         TEXT NOT NULL DEFAULT 'generating',
    markdown       TEXT NOT NULL DEFAULT '',
    model          TEXT,
    agent_run_id   TEXT,
    error          TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
);
CREATE INDEX idx_task_reports_project ON task_reports(project_id);
`,
  // --- v14: possibility edge task indexes & cached agent summary counts ----
  `
CREATE INDEX IF NOT EXISTS idx_ps_task ON possibility_sources(task_id);
CREATE INDEX IF NOT EXISTS idx_pt_task ON possibility_targets(task_id);

ALTER TABLE agent_runs ADD COLUMN summary_counts TEXT;
ALTER TABLE agent_runs ADD COLUMN msg_rev INTEGER NOT NULL DEFAULT 0;
`,
  // --- v15: edge operations & logical fact retractions --------------------
  `
ALTER TABLE possibilities ADD COLUMN operations_json TEXT;

CREATE TABLE IF NOT EXISTS fact_retractions (
    fact_id                      TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    task_id                      TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    retracted_by_possibility_id  TEXT REFERENCES possibilities(id) ON DELETE SET NULL,
    reason                       TEXT NOT NULL,
    container_epoch              INTEGER,
    created_at                   TEXT NOT NULL,
    PRIMARY KEY (task_id, fact_id)
);
CREATE INDEX IF NOT EXISTS idx_fact_retractions_task ON fact_retractions(task_id);
`,
  // --- v16: explicit dynamic lifecycle & epoch tagging on Facts ------------
  `
ALTER TABLE facts ADD COLUMN dynamic INTEGER NOT NULL DEFAULT 0;
ALTER TABLE facts ADD COLUMN container_epoch INTEGER;
`,
  // --- v17: structured LLM cost_profile checklist on Possibilities ----------
  `
ALTER TABLE possibilities ADD COLUMN cost_profile_json TEXT;
`,
  // --- v18: split task budgets into explicit soft & hard thresholds ---------
  `
INSERT OR IGNORE INTO app_settings (key, value, updated_at)
SELECT 'runtime.softTimeBudgetMinutes', value, updated_at
FROM app_settings
WHERE key = 'runtime.taskTimeBudgetMinutes';

DELETE FROM app_settings WHERE key = 'runtime.taskTimeBudgetMinutes';

INSERT OR IGNORE INTO app_settings (key, value, updated_at)
SELECT 'runtime.hardCostBudgetUsd', value, updated_at
FROM app_settings
WHERE key = 'runtime.taskCostBudgetUsd';

DELETE FROM app_settings WHERE key = 'runtime.taskCostBudgetUsd';

INSERT OR IGNORE INTO app_settings (key, value, updated_at)
SELECT 'runtime.hardTokenBudgetM', value, updated_at
FROM app_settings
WHERE key = 'runtime.taskTokenBudgetM';

DELETE FROM app_settings WHERE key = 'runtime.taskTokenBudgetM';

UPDATE projects
SET settings = json_remove(
  CASE
    WHEN json_type(settings, '$.taskTimeBudgetMinutes') IN ('integer', 'real')
      AND json_type(settings, '$.softTimeBudgetMinutes') IS NULL
    THEN json_set(settings, '$.softTimeBudgetMinutes', json_extract(settings, '$.taskTimeBudgetMinutes'))
    ELSE settings
  END,
  '$.taskTimeBudgetMinutes'
)
WHERE json_valid(settings)
  AND json_type(settings, '$.taskTimeBudgetMinutes') IS NOT NULL;

UPDATE projects
SET settings = json_remove(
  CASE
    WHEN json_type(settings, '$.taskCostBudgetUsd') IN ('integer', 'real')
      AND json_type(settings, '$.hardCostBudgetUsd') IS NULL
    THEN json_set(settings, '$.hardCostBudgetUsd', json_extract(settings, '$.taskCostBudgetUsd'))
    ELSE settings
  END,
  '$.taskCostBudgetUsd'
)
WHERE json_valid(settings)
  AND json_type(settings, '$.taskCostBudgetUsd') IS NOT NULL;

UPDATE projects
SET settings = json_remove(
  CASE
    WHEN json_type(settings, '$.taskTokenBudgetM') IN ('integer', 'real')
      AND json_type(settings, '$.hardTokenBudgetM') IS NULL
    THEN json_set(settings, '$.hardTokenBudgetM', json_extract(settings, '$.taskTokenBudgetM'))
    ELSE settings
  END,
  '$.taskTokenBudgetM'
)
WHERE json_valid(settings)
  AND json_type(settings, '$.taskTokenBudgetM') IS NOT NULL;
`,
  // --- v19: explicit milestone breakthrough tagging on Facts ----------------
  `
ALTER TABLE facts ADD COLUMN milestone INTEGER NOT NULL DEFAULT 0;
`,
  // --- v20: reversible dormant freezing on Possibilities --------------------
  `
ALTER TABLE possibilities ADD COLUMN dormant_at TEXT;
ALTER TABLE possibilities ADD COLUMN dormant_by_fact_id TEXT;
ALTER TABLE possibilities ADD COLUMN dormant_reason TEXT;
`,
  // --- v21: budget timeline events ------------------------------------------
  //
  // Budget grants and cutoffs used to exist only as log lines, so the timeline
  // could not explain why a run kept going past its soft budget or why it was
  // cut off. Recording them makes "how much time is left" and "why was more
  // time granted" answerable after the fact instead of only in a live log.
  `
CREATE TABLE task_budget_events (
    id                 TEXT PRIMARY KEY,
    task_id            TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind               TEXT NOT NULL,
    granted_ms         INTEGER NOT NULL DEFAULT 0,
    remaining_soft_ms  INTEGER,
    remaining_hard_ms  INTEGER,
    reason             TEXT NOT NULL DEFAULT '',
    agent_key          TEXT,
    created_at         TEXT NOT NULL
);
CREATE INDEX idx_task_budget_events_task ON task_budget_events(task_id, created_at);
`,
  // --- v22: persisted background tasks ---------------------------------------
  //
  // Background task state lived only in per-process Maps, so a restart erased
  // both the task list and its cost contribution: the scheduler then under-counted
  // historical spend and could re-dispatch a direction whose background job had
  // already been burned. Rows survive a restart so the UI can show the previous
  // run's jobs and an agent can be told which ones to resume.
  `
CREATE TABLE background_tasks (
    id                  TEXT PRIMARY KEY,
    task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind                TEXT NOT NULL,
    status              TEXT NOT NULL,
    label               TEXT,
    command             TEXT NOT NULL DEFAULT '',
    pid                 INTEGER,
    exit_code           INTEGER,
    signal              TEXT,
    log_path            TEXT NOT NULL DEFAULT '',
    output_path         TEXT,
    result_summary      TEXT,
    created_by_agent_key TEXT,
    possibility_id      TEXT,
    started_at_ms       INTEGER NOT NULL,
    ended_at_ms         INTEGER,
    interrupted_at      TEXT
);
CREATE INDEX idx_background_tasks_task ON background_tasks(task_id, started_at_ms);
`,
];
