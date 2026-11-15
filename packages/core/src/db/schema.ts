/**
 * SQLite schema (spec §3.1).
 *
 * Written as plain SQL and applied by a lightweight migration runner — no ORM,
 * because implicit ORM behaviour fights the append-only semantics.
 *
 * Additive changes go at the bottom of MIGRATIONS as a new numbered entry.
 * Never edit an applied migration in place.
 */

export const SCHEMA_VERSION = 3;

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
];
