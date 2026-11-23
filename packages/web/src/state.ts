import type {
  AgentRunSummary,
  Fact,
  FactSourceLink,
  FactSourceToolKind,
  GraphEvent,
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

export interface UiPreferences {
  layout: GraphLayoutName;
  pathDirection: PathLayoutDirection;
  autoRefreshSec: AutoRefreshInterval;
  autoFit: boolean;
  showAssets: boolean;
  showReserved: boolean;
  showUnclaimed: boolean;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  layout: "cose",
  pathDirection: "tb",
  autoRefreshSec: 5,
  autoFit: true,
  showAssets: true,
  showReserved: true,
  showUnclaimed: true,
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
  const next = tasks.map((task) => {
    if (task.id !== taskId || task.status === status) return task;
    changed = true;
    return { ...task, status };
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
