import type {
  Asset,
  AssetKind,
  AssetState,
  Branch,
  Fact,
  FactOrigin,
  Goal,
  CheckerKind,
  Possibility,
  Project,
  ProjectSettings,
  Ref,
  ReflogEntry,
  Task,
  TaskStatus,
} from "../../types.ts";

/**
 * Row <-> domain mapping. SQLite columns are snake_case; the domain is
 * camelCase. Keeping the conversion in one place means the schema can change
 * without rippling into the graph service.
 */

type Row = Record<string, unknown>;

/**
 * Read a column as a string.
 *
 * SQLite returns TEXT columns as strings, but the row type is
 * `Record<string, unknown>`; an explicit conversion keeps that honest
 * without relying on `String()`'s fallback formatting.
 */
const str = (row: Row, key: string): string => {
  const value = row[key];
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? "";
};

const strOrNull = (row: Row, key: string): string | null =>
  row[key] === null || row[key] === undefined ? null : str(row, key);
const bool = (row: Row, key: string): boolean => Number(row[key]) === 1;

/** Assets store `meta` as a JSON string, not JSONB (spec §1.2). */
export function parseMeta(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function stringifyMeta(meta: Record<string, unknown>): string {
  return JSON.stringify(meta ?? {});
}

export function toProject(row: Row): Project {
  return {
    id: str(row, "id"),
    title: str(row, "title"),
    description: str(row, "description"),
    settings: parseMeta(row["settings"]) as ProjectSettings,
    createdAt: str(row, "created_at"),
  };
}

export function toTask(row: Row): Task {
  return {
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    title: str(row, "title"),
    status: str(row, "status") as TaskStatus,
    createdAt: str(row, "created_at"),
    externalId: strOrNull(row, "external_id"),
  };
}

export function toGoal(row: Row): Goal {
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    description: str(row, "description"),
    checkerKind: str(row, "checker_kind") as CheckerKind,
    checkerName: strOrNull(row, "checker_name"),
    criteria: str(row, "criteria"),
    satisfied: bool(row, "satisfied"),
    satisfiedAt: strOrNull(row, "satisfied_at"),
    satisfiedByFactId: strOrNull(row, "satisfied_by_fact_id"),
    createdAt: str(row, "created_at"),
  };
}

export function toAsset(row: Row): Asset {
  return {
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    kind: str(row, "kind") as AssetKind,
    name: str(row, "name"),
    meta: parseMeta(row["meta"]),
    state: str(row, "state") as AssetState,
  };
}

export function toFact(row: Row): Fact {
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    content: str(row, "content"),
    path: str(row, "path"),
    assetId: strOrNull(row, "asset_id"),
    origin: str(row, "origin") as FactOrigin,
    discoveredBy: strOrNull(row, "discovered_by"),
    createdAt: str(row, "created_at"),
    seq: Number(row["seq"] ?? 0),
  };
}

export function toPossibility(row: Row): Possibility {
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    description: str(row, "description"),
    creator: str(row, "creator"),
    owner: strOrNull(row, "owner"),
    claimedAt: strOrNull(row, "claimed_at"),
    lastSeenAt: strOrNull(row, "last_seen_at"),
    toFactId: strOrNull(row, "to_fact_id"),
    toGoalId: strOrNull(row, "to_goal_id"),
    path: str(row, "path"),
    createdAt: str(row, "created_at"),
    concludedAt: strOrNull(row, "concluded_at"),
    seq: Number(row["seq"] ?? 0),
  };
}

export function toBranch(row: Row): Branch {
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    name: str(row, "name"),
    headFactId: strOrNull(row, "head_fact_id"),
    state: str(row, "state") as Branch["state"],
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}

export function toRef(row: Row): Ref {
  return {
    taskId: str(row, "task_id"),
    name: str(row, "name"),
    branchId: str(row, "branch_id"),
    updatedAt: str(row, "updated_at"),
  };
}

export function toReflogEntry(row: Row): ReflogEntry {
  return {
    id: Number(row["id"]),
    taskId: str(row, "task_id"),
    refName: str(row, "ref_name"),
    fromBranch: strOrNull(row, "from_branch"),
    toBranch: str(row, "to_branch"),
    reason: strOrNull(row, "reason"),
    at: str(row, "at"),
  };
}
