import type {
  AgentRunSummary,
  Fact,
  FactSourceLink,
  FactSourceToolKind,
  GraphEvent,
  Possibility,
  Task,
  TaskGraph,
  TaskStatus,
} from "./api.ts";

export interface FocusedToolCall {
  agentId: string;
  toolCallId: string | null;
  messageIndex: number | null;
  blockIndex: number | null;
  sourceKind: FactSourceToolKind;
  requestKey: number;
}

/**
 * Resolve a Fact's jump target from server-resolved transcript provenance,
 * falling back to known Agent summaries when a Fact was just added live.
 */
export function resolveFactJumpTarget(
  fact: Pick<Fact, "id" | "path" | "discoveredBy">,
  factSources: Record<string, FactSourceLink>,
  agents: readonly AgentRunSummary[],
): FactSourceLink | null {
  const direct = factSources[fact.id];
  if (direct) return direct;
  if (fact.path === "__origin__" || fact.discoveredBy === "operator") return null;

  const matchedAgent =
    (fact.discoveredBy ? agents.find((a) => a.id === fact.discoveredBy) : undefined) ??
    agents.find((a) => a.factIds.includes(fact.id));

  if (!matchedAgent) return null;
  return {
    factId: fact.id,
    agentId: matchedAgent.id,
    agentKind: matchedAgent.kind,
    round: matchedAgent.round,
    status: matchedAgent.status,
    toolCallId: null,
    toolName: null,
    messageIndex: null,
    blockIndex: null,
    sourceKind: "agent_summary",
  };
}

export type SelectedNode =
  | { kind: "fact"; id: string }
  | { kind: "possibility"; id: string }
  | { kind: "goal"; id: string }
  | { kind: "asset"; id: string }
  | null;

export type GraphLayoutName = "cose" | "breadthfirst" | "concentric";
export type PathLayoutDirection = "tb" | "lr";
export type AutoRefreshInterval = 0 | 5 | 10 | 30;
export type TaskSortField = "default" | "title" | "difficulty" | "score" | "lastActive";
export type TaskSortDirection = "asc" | "desc";

export interface TaskSortConfig {
  field: TaskSortField;
  direction: TaskSortDirection;
}

export interface UiPreferences {
  layout: GraphLayoutName;
  pathDirection: PathLayoutDirection;
  autoRefreshSec: AutoRefreshInterval;
  autoFit: boolean;
  showAssets: boolean;
  showReserved: boolean;
  showUnclaimed: boolean;
  onlyBreakthroughPaths: boolean;
  taskSortField: TaskSortField;
  taskSortDirection: TaskSortDirection;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  layout: "cose",
  pathDirection: "tb",
  autoRefreshSec: 5,
  autoFit: true,
  showAssets: true,
  showReserved: true,
  showUnclaimed: true,
  onlyBreakthroughPaths: false,
  taskSortField: "default",
  taskSortDirection: "asc",
};

const PREFS_STORAGE_KEY = "suisei.ui.preferences.v1";

export function loadUiPreferences(): UiPreferences {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_UI_PREFERENCES;
    }
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_UI_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UiPreferences>;
    const layout =
      parsed.layout === "cose" || parsed.layout === "breadthfirst" || parsed.layout === "concentric"
        ? parsed.layout
        : DEFAULT_UI_PREFERENCES.layout;
    const pathDirection =
      parsed.pathDirection === "tb" || parsed.pathDirection === "lr"
        ? parsed.pathDirection
        : DEFAULT_UI_PREFERENCES.pathDirection;
    const autoRefreshSec =
      parsed.autoRefreshSec === 0 ||
      parsed.autoRefreshSec === 5 ||
      parsed.autoRefreshSec === 10 ||
      parsed.autoRefreshSec === 30
        ? parsed.autoRefreshSec
        : DEFAULT_UI_PREFERENCES.autoRefreshSec;
    return {
      layout,
      pathDirection,
      autoRefreshSec,
      autoFit:
        typeof parsed.autoFit === "boolean" ? parsed.autoFit : DEFAULT_UI_PREFERENCES.autoFit,
      showAssets:
        typeof parsed.showAssets === "boolean"
          ? parsed.showAssets
          : DEFAULT_UI_PREFERENCES.showAssets,
      showReserved:
        typeof parsed.showReserved === "boolean"
          ? parsed.showReserved
          : DEFAULT_UI_PREFERENCES.showReserved,
      showUnclaimed:
        typeof parsed.showUnclaimed === "boolean"
          ? parsed.showUnclaimed
          : DEFAULT_UI_PREFERENCES.showUnclaimed,
      onlyBreakthroughPaths:
        typeof parsed.onlyBreakthroughPaths === "boolean"
          ? parsed.onlyBreakthroughPaths
          : DEFAULT_UI_PREFERENCES.onlyBreakthroughPaths,
      taskSortField:
        parsed.taskSortField === "default" ||
        parsed.taskSortField === "title" ||
        parsed.taskSortField === "difficulty" ||
        parsed.taskSortField === "score" ||
        parsed.taskSortField === "lastActive"
          ? parsed.taskSortField
          : DEFAULT_UI_PREFERENCES.taskSortField,
      taskSortDirection:
        parsed.taskSortDirection === "asc" || parsed.taskSortDirection === "desc"
          ? parsed.taskSortDirection
          : DEFAULT_UI_PREFERENCES.taskSortDirection,
    };
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

export function saveUiPreferences(prefs: UiPreferences): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

/**
 * Apply an incremental graph event to the current snapshot.
 *
 * The server pushes deltas, not full graphs (spec §8.3), so the client
 * updates locally.
 */
export function applyEvent(current: TaskGraph | null, event: GraphEvent): TaskGraph | null {
  if (!current) return current;
  switch (event.type) {
    case "fact_added": {
      if (current.facts.some((fact) => fact.id === event.fact.id)) {
        return current;
      }
      return { ...current, facts: [...current.facts, event.fact] };
    }
    case "possibility_added": {
      if (current.possibilities.some((p) => p.id === event.possibility.id)) {
        return current;
      }
      return {
        ...current,
        possibilities: [...current.possibilities, event.possibility],
      };
    }
    case "possibility_concluded": {
      const exists = current.possibilities.some((p) => p.id === event.possibility.id);
      if (!exists) {
        return {
          ...current,
          possibilities: [...current.possibilities, event.possibility],
        };
      }
      return {
        ...current,
        possibilities: current.possibilities.map((p) => {
          if (p.id !== event.possibility.id) return p;
          const resolvedTargets =
            event.possibility.targets && event.possibility.targets.length > 0
              ? event.possibility.targets
              : event.targets && event.targets.length > 0
                ? event.targets
                : p.targets && p.targets.length > 0
                  ? p.targets
                  : event.possibility.toFactId
                    ? [event.possibility.toFactId]
                    : undefined;
          return {
            ...event.possibility,
            sources: event.possibility.sources ?? p.sources,
            targets: resolvedTargets,
          };
        }),
      };
    }
    case "goal_added": {
      if (current.goals.some((g) => g.id === event.goal.id)) {
        return current;
      }
      return { ...current, goals: [...current.goals, event.goal] };
    }
    case "goal_satisfied": {
      return {
        ...current,
        goals: current.goals.map((goal) => (goal.id === event.goal.id ? event.goal : goal)),
      };
    }
    case "asset_updated": {
      const idx = current.assets.findIndex((a) => a.id === event.asset.id);
      if (idx === -1) {
        return { ...current, assets: [...current.assets, event.asset] };
      }
      const assets = [...current.assets];
      assets[idx] = event.asset;
      return { ...current, assets };
    }
    case "ref_moved": {
      const existing = current.refs.findIndex(
        (ref) => ref.taskId === event.ref.taskId && ref.name === event.ref.name,
      );
      const refs = [...current.refs];
      if (existing === -1) refs.push(event.ref);
      else refs[existing] = event.ref;
      return { ...current, refs };
    }
    case "agent_updated": {
      const targetId = event.agent.possibilityId;
      if (!targetId) return current;
      let changed = false;
      const possibilities = current.possibilities.map((p) => {
        if (p.id !== targetId || p.toFactId || p.toGoalId) return p;
        const nextOwner =
          event.agent.status === "running"
            ? event.agent.id
            : p.owner === event.agent.id
              ? null
              : p.owner;
        if (nextOwner === p.owner) return p;
        changed = true;
        return { ...p, owner: nextOwner };
      });
      return changed ? { ...current, possibilities } : current;
    }
    default:
      return current;
  }
}

export interface TaskListEventResult {
  tasks: Task[];
  /** Task ID that was missing or finished running without a matching status update. */
  unknownTaskId: string | null;
}

function setTaskStatusInList(tasks: Task[], taskId: string, status: TaskStatus): Task[] {
  let changed = false;
  const nowIso = new Date().toISOString();
  const next = tasks.map((task) => {
    if (task.id !== taskId || task.status === status) return task;
    changed = true;
    const prevAt = task.lastActivityAt ?? task.createdAt;
    return {
      ...task,
      status,
      ...(nowIso > prevAt ? { lastActivityAt: nowIso } : {}),
    };
  });
  return changed ? next : tasks;
}

/** Update `lastActivityAt` on a single task when a newer timestamp arrives via SSE. */
export function touchTaskActivityInList(tasks: Task[], taskId: string, at: string): Task[] {
  if (!at) return tasks;
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== taskId) return task;
    const prevAt = task.lastActivityAt ?? task.createdAt;
    if (at <= prevAt) return task;
    changed = true;
    return { ...task, lastActivityAt: at };
  });
  return changed ? next : tasks;
}

/**
 * Apply task lifecycle SSE events (`task_status` / `task_run`) to the sidebar task list.
 *
 * Returns the original array reference when nothing changed so callers can avoid
 * unnecessary re-renders when duplicate events arrive across scoped streams.
 */
export function applyTaskEventToList(tasks: Task[], event: GraphEvent): TaskListEventResult {
  if (event.type === "task_status") {
    if (!event.taskId) return { tasks, unknownTaskId: null };
    const found = tasks.find((task) => task.id === event.taskId);
    if (!found) return { tasks, unknownTaskId: event.taskId };
    return {
      tasks: setTaskStatusInList(tasks, event.taskId, event.status),
      unknownTaskId: null,
    };
  }

  if (event.type === "task_run") {
    const found = tasks.find((task) => task.id === event.taskId);
    if (!found) return { tasks, unknownTaskId: event.taskId };
    if (event.running) {
      return {
        tasks: setTaskStatusInList(tasks, event.taskId, "running"),
        unknownTaskId: null,
      };
    }
    if (found.status === "running") {
      // `task_run: false` without a preceding terminal `task_status` means we should re-fetch.
      return { tasks, unknownTaskId: event.taskId };
    }
  }

  return { tasks, unknownTaskId: null };
}

function sameTaskSnapshot(a: Task, b: Task): boolean {
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.title === b.title &&
    a.status === b.status &&
    a.createdAt === b.createdAt &&
    (a.lastActivityAt ?? null) === (b.lastActivityAt ?? null) &&
    (a.externalId ?? null) === (b.externalId ?? null)
  );
}

/**
 * Reconcile tasks returned by a project overview fetch into the global sidebar task list.
 *
 * Updates modified tasks, drops tasks deleted from `projectId`, and prepends newly
 * discovered tasks while preserving tasks from other projects and existing ordering.
 */
export function mergeProjectTasks(tasks: Task[], projectId: string, projectTasks: Task[]): Task[] {
  const scopedIncoming = projectTasks.filter((task) => task.projectId === projectId);
  const incomingById = new Map(scopedIncoming.map((task) => [task.id, task]));
  const seen = new Set<string>();
  let changed = false;

  const updated: Task[] = [];
  for (const existing of tasks) {
    if (existing.projectId !== projectId) {
      updated.push(existing);
      continue;
    }
    const incoming = incomingById.get(existing.id);
    if (!incoming) {
      changed = true;
      continue;
    }
    seen.add(existing.id);
    if (sameTaskSnapshot(existing, incoming)) {
      updated.push(existing);
    } else {
      changed = true;
      updated.push(incoming);
    }
  }

  const added = scopedIncoming.filter((task) => !seen.has(task.id));
  if (added.length > 0) {
    changed = true;
  }

  if (!changed) return tasks;
  return [...added, ...updated];
}

const SIDEBAR_TASK_STATUS_ORDER: Record<TaskStatus, number> = {
  running: 0,
  pending: 1,
  active: 2,
  stopped: 3,
  finished: 4,
  completed: 4,
};

/**
 * Sort sidebar tasks by lifecycle priority (`running` -> `pending` -> `active` ->
 * `stopped` -> `finished`), preserving relative order within the same priority tier.
 */
export function sortSidebarTasks(tasks: readonly Task[]): Task[] {
  if (tasks.length <= 1) return [...tasks];
  return [...tasks].sort(
    (a, b) =>
      (SIDEBAR_TASK_STATUS_ORDER[a.status] ?? 99) - (SIDEBAR_TASK_STATUS_ORDER[b.status] ?? 99),
  );
}

const DIFFICULTY_RANK_ALIASES: Record<string, number> = {
  warmup: 0.5,
  baby: 0.5,
  checkin: 0.5,
  入门: 0.5,
  签到: 0.5,
  easy: 1,
  beginner: 1,
  simple: 1,
  trivial: 1,
  low: 1,
  简单: 1,
  初级: 1,
  medium: 2,
  normal: 2,
  moderate: 2,
  intermediate: 2,
  mid: 2,
  中等: 2,
  常规: 2,
  中级: 2,
  hard: 3,
  challenging: 3,
  difficult: 3,
  high: 3,
  困难: 3,
  高难: 3,
  高级: 3,
  insane: 4,
  expert: 4,
  extreme: 4,
  master: 4,
  hell: 4,
  very_hard: 4,
  "very hard": 4,
  极难: 4,
  地狱: 4,
};

/**
 * Normalize a task's difficulty string (`easy`/`medium`/`hard`, Chinese tier, or
 * numeric level) into an ordered numeric rank for ascending/descending sorting.
 */
export function parseTaskDifficultyRank(raw?: string | null): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed in DIFFICULTY_RANK_ALIASES) {
    return DIFFICULTY_RANK_ALIASES[trimmed]!;
  }
  const numMatch = trimmed.match(/^(?:level|lv|tier|diff|难度)?\s*[:_-]?\s*(\d+(?:\.\d+)?)$/);
  if (numMatch) {
    const val = Number(numMatch[1]);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

function compareNullableNumbers(
  a: number | null,
  b: number | null,
  direction: TaskSortDirection,
): number | null {
  if (a === null && b === null) return 0;
  // Keep missing values after populated values in both ascending and descending order.
  if (a === null) return 1;
  if (b === null) return -1;
  if (a === b) return 0;
  return direction === "asc" ? a - b : b - a;
}

/**
 * Switch the active task sort field, defaulting `"lastActive"` to descending
 * (most recently active first) when entering it from another sort field.
 */
export function selectTaskSortField(
  current: TaskSortConfig,
  nextField: TaskSortField,
): TaskSortConfig {
  return {
    field: nextField,
    direction:
      nextField === "lastActive" && current.field !== "lastActive" ? "desc" : current.direction,
  };
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Sort project task entries by default order, title, difficulty, score, or last active time
 * in ascending (`asc`) or descending (`desc`) order without mutating `items`.
 */
export function sortTaskItems<T>(
  items: readonly T[],
  toTask: (item: T) => Task,
  sort: TaskSortConfig,
  defaultMode: "preserve" | "sidebar" = "preserve",
  getLastActivityAt?: (item: T) => string | null | undefined,
): T[] {
  if (items.length <= 1) return [...items];

  const dirMul = sort.direction === "asc" ? 1 : -1;
  if (sort.field === "default") {
    if (defaultMode === "sidebar") {
      const base = [...items].sort((a, b) => {
        const ta = toTask(a);
        const tb = toTask(b);
        return (
          (SIDEBAR_TASK_STATUS_ORDER[ta.status] ?? 99) -
          (SIDEBAR_TASK_STATUS_ORDER[tb.status] ?? 99)
        );
      });
      return sort.direction === "desc" ? base.reverse() : base;
    }
    return sort.direction === "desc" ? [...items].reverse() : [...items];
  }

  return [...items].sort((a, b) => {
    const ta = toTask(a);
    const tb = toTask(b);

    if (sort.field === "title") {
      return (
        ta.title.localeCompare(tb.title, undefined, { numeric: true, sensitivity: "base" }) * dirMul
      );
    }

    if (sort.field === "difficulty") {
      const cmp = compareNullableNumbers(
        parseTaskDifficultyRank(ta.meta?.difficulty),
        parseTaskDifficultyRank(tb.meta?.difficulty),
        sort.direction,
      );
      if (cmp !== null && cmp !== 0) return cmp;
      const rawA = ta.meta?.difficulty?.trim() ?? "";
      const rawB = tb.meta?.difficulty?.trim() ?? "";
      if (rawA && !rawB) return -1;
      if (!rawA && rawB) return 1;
      if (rawA !== rawB) {
        return (
          rawA.localeCompare(rawB, undefined, { numeric: true, sensitivity: "base" }) * dirMul
        );
      }
      return ta.title.localeCompare(tb.title, undefined, { numeric: true, sensitivity: "base" });
    }

    if (sort.field === "score") {
      const scoreA =
        typeof ta.meta?.score === "number" && Number.isFinite(ta.meta.score)
          ? ta.meta.score
          : null;
      const scoreB =
        typeof tb.meta?.score === "number" && Number.isFinite(tb.meta.score)
          ? tb.meta.score
          : null;
      const cmp = compareNullableNumbers(scoreA, scoreB, sort.direction);
      if (cmp !== null && cmp !== 0) return cmp;
      return ta.title.localeCompare(tb.title, undefined, { numeric: true, sensitivity: "base" });
    }

    if (sort.field === "lastActive") {
      const tsA = parseTimestampMs(getLastActivityAt?.(a) ?? ta.lastActivityAt ?? ta.createdAt);
      const tsB = parseTimestampMs(getLastActivityAt?.(b) ?? tb.lastActivityAt ?? tb.createdAt);
      const cmp = compareNullableNumbers(tsA, tsB, sort.direction);
      if (cmp !== null && cmp !== 0) return cmp;
      return ta.title.localeCompare(tb.title, undefined, { numeric: true, sensitivity: "base" });
    }

    return 0;
  });
}

export type TaskStatusFilter = "all" | TaskStatus;
export type TaskExecutionFilter = "all" | "remote" | "local";
export type TaskQueueFilter = "all" | "queued" | "unqueued";

export const UNCATEGORIZED_TASK_CATEGORY = "__uncategorized__";

export interface TaskFilterCriteria {
  query?: string;
  status?: TaskStatusFilter;
  category?: string;
  execution?: TaskExecutionFilter;
  queue?: TaskQueueFilter;
}

export interface TaskFilterCandidate {
  task: Task;
  running?: boolean;
  requiresRemote?: boolean;
  queueStatus?: "queued" | "dispatched" | null;
  extraSearchText?: string;
}

/**
 * Collect distinct trimmed task categories from `tasks` plus whether any tasks
 * lack a category, so project task selectors can expose category filters only
 * when useful.
 */
export function collectTaskCategories(tasks: readonly Task[]): {
  categories: string[];
  hasUncategorized: boolean;
} {
  const byLower = new Map<string, string>();
  let hasUncategorized = false;
  for (const task of tasks) {
    const raw = task.meta?.category?.trim();
    if (!raw) {
      hasUncategorized = true;
      continue;
    }
    const key = raw.toLowerCase();
    if (!byLower.has(key)) {
      byLower.set(key, raw);
    }
  }
  const categories = Array.from(byLower.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
  return { categories, hasUncategorized };
}

/**
 * Check whether a task (plus optional overview/queue runtime metadata) satisfies
 * the project task filter criteria.
 */
export function matchesTaskFilter(
  candidate: TaskFilterCandidate,
  criteria: TaskFilterCriteria,
): boolean {
  const { task } = candidate;
  const status = criteria.status ?? "all";
  if (status !== "all") {
    if (status === "running") {
      if (!(candidate.running || task.status === "running")) return false;
    } else if (status === "finished") {
      if (task.status !== "finished" && task.status !== "completed") return false;
    } else if (task.status !== status) {
      return false;
    }
  }

  const category = criteria.category?.trim();
  if (category && category !== "all") {
    const taskCategory = task.meta?.category?.trim() ?? "";
    if (category === UNCATEGORIZED_TASK_CATEGORY) {
      if (taskCategory.length > 0) return false;
    } else if (taskCategory.toLowerCase() !== category.toLowerCase()) {
      return false;
    }
  }

  const execution = criteria.execution ?? "all";
  if (execution !== "all") {
    const isRemote = Boolean(candidate.requiresRemote ?? task.meta?.requiresContainer);
    if (execution === "remote" && !isRemote) return false;
    if (execution === "local" && isRemote) return false;
  }

  const queue = criteria.queue ?? "all";
  if (queue !== "all") {
    const inQueue = candidate.queueStatus === "queued" || candidate.queueStatus === "dispatched";
    if (queue === "queued" && !inQueue) return false;
    if (queue === "unqueued" && inQueue) return false;
  }

  const normalizedQuery = criteria.query?.trim().toLowerCase() ?? "";
  if (normalizedQuery.length > 0) {
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      const haystack = [
        task.title,
        task.id,
        task.externalId ?? "",
        task.meta?.category ?? "",
        task.meta?.difficulty ?? "",
        candidate.extraSearchText ?? "",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Filter a list of task entries using a shared `TaskFilterCriteria`.
 */
export function filterTaskItems<T>(
  items: readonly T[],
  toCandidate: (item: T) => TaskFilterCandidate,
  criteria: TaskFilterCriteria,
): T[] {
  return items.filter((item) => matchesTaskFilter(toCandidate(item), criteria));
}

export interface MultiFactPathSummary {
  targetFacts: Fact[];
  allFacts: Fact[];
  sharedAncestorFacts: Fact[];
  possibilities: Possibility[];
}

/**
 * Summarize the merged causal derivation paths for multiple selected Facts,
 * including shared upstream Facts that branch into 2+ selected targets.
 */
export function summarizeMultiFactPaths(
  graph: TaskGraph,
  selectedFactIds: readonly string[],
): MultiFactPathSummary {
  const factsById = new Map<string, Fact>();
  for (const fact of graph.facts) {
    factsById.set(fact.id, fact);
  }

  const producingByFactId = new Map<string, Possibility[]>();
  for (const p of graph.possibilities) {
    const outIds = new Set<string>();
    if (p.toFactId) outIds.add(p.toFactId);
    for (const tid of p.targets ?? []) {
      outIds.add(tid);
    }
    for (const outId of outIds) {
      const list = producingByFactId.get(outId);
      if (list) list.push(p);
      else producingByFactId.set(outId, [p]);
    }
  }

  const uniqueTargetIds: string[] = [];
  const targetSeen = new Set<string>();
  for (const rawId of selectedFactIds) {
    if (!targetSeen.has(rawId) && factsById.has(rawId)) {
      targetSeen.add(rawId);
      uniqueTargetIds.push(rawId);
    }
  }

  const targetFacts = uniqueTargetIds.map((id) => factsById.get(id)!);
  const allFactIds = new Set<string>();
  const allPossibilityIds = new Set<string>();
  const factReachCount = new Map<string, number>();

  for (const targetId of uniqueTargetIds) {
    const visitedFacts = new Set<string>([targetId]);
    const queue = [targetId];
    for (let head = 0; head < queue.length; head += 1) {
      const curId = queue[head]!;
      allFactIds.add(curId);
      for (const p of producingByFactId.get(curId) ?? []) {
        allPossibilityIds.add(p.id);
        for (const srcId of p.sources ?? []) {
          if (factsById.has(srcId) && !visitedFacts.has(srcId)) {
            visitedFacts.add(srcId);
            queue.push(srcId);
          }
        }
      }
    }
    for (const fid of visitedFacts) {
      factReachCount.set(fid, (factReachCount.get(fid) ?? 0) + 1);
    }
  }

  const bySeq = <T extends { seq: number }>(a: T, b: T): number => a.seq - b.seq;
  const allFacts = [...allFactIds]
    .map((id) => factsById.get(id)!)
    .filter(Boolean)
    .sort(bySeq);
  const sharedAncestorFacts = allFacts.filter((f) => (factReachCount.get(f.id) ?? 0) >= 2);
  const possibilities = graph.possibilities
    .filter((p) => allPossibilityIds.has(p.id))
    .sort(bySeq);

  return {
    targetFacts,
    allFacts,
    sharedAncestorFacts,
    possibilities,
  };
}
