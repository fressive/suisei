import { parseEdgeOperations } from "../../graph/edge-operations.ts";
import { parsePossibilityCostProfile } from "../../graph/possibility-cost.ts";
import { summarizeMessagesTokenUsage } from "../../agent/usage.ts";
import { normalizeLegacyProjectBudgets } from "../../settings.ts";
import type {
  AgentKind,
  AgentRunRecord,
  AgentRunStatus,
  AgentRunSummary,
  AgentTranscriptMessage,
  Asset,
  AssetKind,
  AssetState,
  Branch,
  Fact,
  FactOrigin,
  FactRetraction,
  Goal,
  CheckerKind,
  Possibility,
  Project,
  ProjectSettings,
  QueueEntryStatus,
  Ref,
  ReflogEntry,
  Task,
  TaskMeta,
  TaskReport,
  TaskReportStatus,
  TaskStatus,
  TokenUsageSummary,
} from "../../types.ts";
import type { StoredQueueEntry } from "../interfaces.ts";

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
    settings: normalizeLegacyProjectBudgets(parseMeta(row["settings"]) as ProjectSettings),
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
    meta: parseMeta(row["meta"]) as TaskMeta,
  };
}

export function toQueueEntry(row: Row): StoredQueueEntry {
  return {
    taskId: str(row, "task_id"),
    projectId: str(row, "project_id"),
    position: Number(row["position"] ?? 0),
    status: str(row, "status") as QueueEntryStatus,
    addedAt: str(row, "added_at"),
    dispatchedAt: strOrNull(row, "dispatched_at"),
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
    taskId: strOrNull(row, "task_id"),
    kind: str(row, "kind") as AssetKind,
    name: str(row, "name"),
    meta: parseMeta(row["meta"]),
    state: str(row, "state") as AssetState,
  };
}

export function toFact(row: Row): Fact {
  const isDynamic = Boolean(row["dynamic"]);
  const isMilestone = Boolean(row["milestone"]);
  const epochRaw = row["container_epoch"];
  const containerEpoch = typeof epochRaw === "number" ? epochRaw : undefined;
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    content: str(row, "content"),
    path: str(row, "path"),
    assetId: strOrNull(row, "asset_id"),
    origin: str(row, "origin") as FactOrigin,
    discoveredBy: strOrNull(row, "discovered_by"),
    createdAt: str(row, "created_at"),
    ...(isDynamic ? { dynamic: true } : {}),
    ...(isMilestone ? { milestone: true } : {}),
    ...(containerEpoch !== undefined ? { containerEpoch } : {}),
    seq: Number(row["seq"] ?? 0),
  };
}

export function toPossibility(row: Row): Possibility {
  const operations = parseEdgeOperations(row["operations_json"]);
  const costProfile = parsePossibilityCostProfile(row["cost_profile_json"]);
  const dormantAt = strOrNull(row, "dormant_at");
  const dormantByFactId = strOrNull(row, "dormant_by_fact_id");
  const dormantReason = strOrNull(row, "dormant_reason");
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
    supersededAt: strOrNull(row, "superseded_at"),
    ...(dormantAt ? { dormantAt } : {}),
    ...(dormantByFactId ? { dormantByFactId } : {}),
    ...(dormantReason ? { dormantReason } : {}),
    seq: Number(row["seq"] ?? 0),
    ...(operations ? { operations } : {}),
    ...(costProfile ? { costProfile } : {}),
  };
}

export function toFactRetraction(row: Row): FactRetraction {
  const epochRaw = row["container_epoch"];
  return {
    factId: str(row, "fact_id"),
    taskId: str(row, "task_id"),
    retractedByPossibilityId: strOrNull(row, "retracted_by_possibility_id"),
    reason: str(row, "reason"),
    containerEpoch: typeof epochRaw === "number" ? epochRaw : null,
    createdAt: str(row, "created_at"),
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

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function toAgentRun(row: Row): AgentRunRecord {
  const roundRaw = row["round"];
  return {
    id: str(row, "id"),
    taskId: str(row, "task_id"),
    kind: str(row, "kind") as AgentKind,
    parentAgentId: strOrNull(row, "parent_agent_id"),
    possibilityId: strOrNull(row, "possibility_id"),
    possibilityDescription: strOrNull(row, "possibility_description"),
    possibilityPath: strOrNull(row, "possibility_path"),
    derivedFromCreator: strOrNull(row, "derived_from_creator"),
    round: typeof roundRaw === "number" ? roundRaw : null,
    model: strOrNull(row, "model"),
    status: str(row, "status") as AgentRunStatus,
    startedAt: str(row, "started_at"),
    finishedAt: strOrNull(row, "finished_at"),
    error: strOrNull(row, "error"),
    factIds: parseJsonArray<string>(row["fact_ids"]),
    spawnedPossibilityIds: parseJsonArray<string>(row["spawned_possibility_ids"]),
    claimedGoalIds: parseJsonArray<string>(row["claimed_goal_ids"]),
    messages: parseJsonArray<AgentTranscriptMessage>(row["messages"]),
    ...(typeof row["token_usage"] === "string" && row["token_usage"].length > 0
      ? { tokenUsage: rowTokenUsageSummary(row) }
      : {}),
  };
}

export function rowTokenUsageSummary(row: Row): TokenUsageSummary {
  const raw = row["token_usage"];
  if (typeof raw === "string" && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw) as Partial<TokenUsageSummary>;
      if (parsed && typeof parsed === "object" && parsed.total && Array.isArray(parsed.byModel)) {
        return parsed as TokenUsageSummary;
      }
    } catch {
      // Fall back to recomputing from serialized messages.
    }
  }
  const messages = parseJsonArray<AgentTranscriptMessage>(row["messages"]);
  return summarizeMessagesTokenUsage(messages, strOrNull(row, "model"));
}

export interface AgentMessageCounts {
  messageCount: number;
  thinkingCount: number;
  toolCallCount: number;
}

export function computeMessageCounts(
  messages: readonly AgentTranscriptMessage[],
): AgentMessageCounts {
  let thinkingCount = 0;
  let toolCallCount = 0;
  for (const msg of messages) {
    for (const block of msg.blocks) {
      if (block.type === "thinking") thinkingCount += 1;
      else if (block.type === "toolCall") toolCallCount += 1;
    }
  }
  return { messageCount: messages.length, thinkingCount, toolCallCount };
}

function buildAgentRunSummary(
  run: Omit<AgentRunRecord, "messages">,
  counts: AgentMessageCounts,
  tokenUsage: TokenUsageSummary,
): AgentRunSummary {
  const startMs = Date.parse(run.startedAt);
  const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
  const durationMs =
    !Number.isNaN(startMs) && !Number.isNaN(endMs) ? Math.max(0, endMs - startMs) : null;

  return {
    id: run.id,
    taskId: run.taskId,
    kind: run.kind,
    parentAgentId: run.parentAgentId,
    possibilityId: run.possibilityId,
    ...(run.possibilityDescription !== undefined
      ? { possibilityDescription: run.possibilityDescription }
      : {}),
    ...(run.possibilityPath !== undefined ? { possibilityPath: run.possibilityPath } : {}),
    ...(run.derivedFromCreator !== undefined ? { derivedFromCreator: run.derivedFromCreator } : {}),
    round: run.round,
    model: run.model,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ...(run.error !== undefined ? { error: run.error } : {}),
    factIds: run.factIds,
    spawnedPossibilityIds: run.spawnedPossibilityIds,
    claimedGoalIds: run.claimedGoalIds,
    messageCount: counts.messageCount,
    thinkingCount: counts.thinkingCount,
    toolCallCount: counts.toolCallCount,
    totalTokens: tokenUsage.total.totalTokens,
    tokenUsage,
    durationMs,
  };
}

export function summarizeAgentRun(run: AgentRunRecord): AgentRunSummary {
  const counts = computeMessageCounts(run.messages);
  const tokenUsage = run.tokenUsage ?? summarizeMessagesTokenUsage(run.messages, run.model);
  return buildAgentRunSummary(run, counts, tokenUsage);
}

/**
 * Map a SQLite `agent_runs` row to `AgentRunSummary` without loading or parsing
 * `messages` when `summary_counts` and `token_usage` are already cached.
 */
export function rowAgentRunSummary(row: Row): {
  summary: AgentRunSummary;
  needsCountsBackfill: boolean;
  needsTokenBackfill: boolean;
} {
  let counts: AgentMessageCounts | null = null;
  const rawCounts = row["summary_counts"];
  if (typeof rawCounts === "string" && rawCounts.length > 0) {
    try {
      const parsed = JSON.parse(rawCounts) as Partial<AgentMessageCounts>;
      if (
        parsed &&
        typeof parsed.messageCount === "number" &&
        typeof parsed.thinkingCount === "number" &&
        typeof parsed.toolCallCount === "number"
      ) {
        counts = {
          messageCount: parsed.messageCount,
          thinkingCount: parsed.thinkingCount,
          toolCallCount: parsed.toolCallCount,
        };
      }
    } catch {
      counts = null;
    }
  }

  let tokenUsage: TokenUsageSummary | null = null;
  const rawTokens = row["token_usage"];
  if (typeof rawTokens === "string" && rawTokens.length > 0) {
    try {
      const parsed = JSON.parse(rawTokens) as Partial<TokenUsageSummary>;
      if (parsed && typeof parsed === "object" && parsed.total && Array.isArray(parsed.byModel)) {
        tokenUsage = parsed as TokenUsageSummary;
      }
    } catch {
      tokenUsage = null;
    }
  }

  let parsedMessages: AgentTranscriptMessage[] | null = null;
  const getMessages = (): AgentTranscriptMessage[] => {
    if (!parsedMessages) {
      parsedMessages = parseJsonArray<AgentTranscriptMessage>(row["messages"]);
    }
    return parsedMessages;
  };

  const needsCountsBackfill = counts === null;
  if (!counts) {
    counts = computeMessageCounts(getMessages());
  }

  const model = strOrNull(row, "model");
  const needsTokenBackfill = tokenUsage === null;
  if (!tokenUsage) {
    tokenUsage = summarizeMessagesTokenUsage(getMessages(), model);
  }

  const possibilityDescription = strOrNull(row, "possibility_description");
  const possibilityPath = strOrNull(row, "possibility_path");
  const derivedFromCreator = strOrNull(row, "derived_from_creator");
  const error = strOrNull(row, "error");
  const roundRaw = row["round"];

  const summary = buildAgentRunSummary(
    {
      id: str(row, "id"),
      taskId: str(row, "task_id"),
      kind: str(row, "kind") as AgentRunRecord["kind"],
      parentAgentId: strOrNull(row, "parent_agent_id"),
      possibilityId: strOrNull(row, "possibility_id"),
      ...(possibilityDescription !== null ? { possibilityDescription } : {}),
      ...(possibilityPath !== null ? { possibilityPath } : {}),
      ...(derivedFromCreator !== null ? { derivedFromCreator } : {}),
      round: typeof roundRaw === "number" ? roundRaw : null,
      model,
      status: str(row, "status") as AgentRunStatus,
      startedAt: str(row, "started_at"),
      finishedAt: strOrNull(row, "finished_at"),
      ...(error !== null ? { error } : {}),
      factIds: parseJsonArray<string>(row["fact_ids"]),
      spawnedPossibilityIds: parseJsonArray<string>(row["spawned_possibility_ids"]),
      claimedGoalIds: parseJsonArray<string>(row["claimed_goal_ids"]),
    },
    counts,
    tokenUsage,
  );

  return { summary, needsCountsBackfill, needsTokenBackfill };
}

export function toTaskReport(row: Row): TaskReport {
  return {
    taskId: str(row, "task_id"),
    projectId: str(row, "project_id"),
    status: (str(row, "status") || "generating") as TaskReportStatus,
    markdown: str(row, "markdown"),
    model: strOrNull(row, "model"),
    agentRunId: strOrNull(row, "agent_run_id"),
    error: strOrNull(row, "error"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at"),
  };
}
