/**
 * API client and shared types.
 *
 * Mirrors the shapes in `packages/core/src/types.ts` (spec §8.2).
 */

export type CheckerKind = "programmatic" | "llm" | "manual";
export type ThinkingLevel = "off" | "low" | "medium" | "high";

export interface ProjectSettings {
  agentModel?: string;
  plannerModel?: string;
  judgeModel?: string;
  defaultCheckerKind?: CheckerKind;
  defaultCheckerName?: string;
  defaultCriteria?: string;
  scope?: string;
}

export interface Project {
  id: string;
  title: string;
  description: string;
  settings: ProjectSettings;
  createdAt: string;
}

export type TaskStatus = "active" | "stopped" | "completed";

export interface Task {
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
}

export interface Goal {
  id: string;
  taskId: string;
  description: string;
  checkerKind: CheckerKind;
  checkerName: string | null;
  criteria: string;
  satisfied: boolean;
  satisfiedAt: string | null;
  satisfiedByFactId: string | null;
  createdAt: string;
}

export type AssetKind = "host" | "domain" | "url" | "service" | "credential";
export type AssetState = "unknown" | "alive" | "suspicious" | "compromised";

export interface Asset {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  meta: Record<string, unknown>;
  state: AssetState;
}

export interface Fact {
  id: string;
  taskId: string;
  content: string;
  path: string;
  assetId: string | null;
  origin: "agent" | "external" | "system";
  discoveredBy: string | null;
  createdAt: string;
  seq: number;
}

export interface Possibility {
  id: string;
  taskId: string;
  description: string;
  creator: string;
  owner: string | null;
  claimedAt: string | null;
  lastSeenAt: string | null;
  toFactId: string | null;
  toGoalId: string | null;
  path: string;
  createdAt: string;
  concludedAt: string | null;
  seq: number;
  sources?: string[];
}

export interface Branch {
  id: string;
  taskId: string;
  name: string;
  headFactId: string | null;
  state: "active" | "abandoned" | "done";
  createdAt: string;
  updatedAt: string;
}

export interface Ref {
  taskId: string;
  name: string;
  branchId: string;
  updatedAt: string;
}

export interface ReflogEntry {
  id: number;
  taskId: string;
  refName: string;
  fromBranch: string | null;
  toBranch: string;
  reason: string | null;
  at: string;
}

export interface TaskGraph {
  facts: Fact[];
  possibilities: Possibility[];
  assets: Asset[];
  branches: Branch[];
  refs: Ref[];
  goals: Goal[];
}

export interface RuntimeSettings {
  agentModel: string;
  plannerModel: string;
  judgeModel: string;
  provider: string;
  thinkingLevel: ThinkingLevel | "";
  maxConcurrentSubagents: number;
  maxConcurrentPerTask: number;
  maxConcurrentPerProvider: number;
  timeoutMs: number;
  maxRounds: number;
  maxDispatchPerRound: number;
}

export interface SettingsResponse {
  runtime: RuntimeSettings;
  checkers: {
    programmatic: string[];
    llm: string[];
  };
  plugins: {
    inputs: string[];
    outputs: string[];
  };
  concurrency: {
    global: number;
    perTask: Record<string, number>;
    perProvider: Record<string, number>;
  };
  environment: {
    databasePath?: string;
    dataRoot?: string;
    webRoot?: string;
    listen?: { host: string; port: number };
  };
}

export interface CheckOutcome {
  passed: boolean;
  goal: Goal;
  reason: string;
  fact: Fact;
  sealingPossibilityId?: string;
}

export type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility }
  | { type: "possibility_concluded"; possibility: Possibility; fact: Fact }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_added"; goal: Goal }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "asset_updated"; asset: Asset }
  | { type: "task_status"; status: TaskStatus; taskId?: string }
  | { type: "task_run"; taskId: string; running: boolean }
  | { type: "log"; level: "info" | "warn" | "error"; message: string; taskId?: string };

export type SseStatus = "connecting" | "open" | "error";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...normalizeHeaders(init?.headers),
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

/**
 * Normalize `HeadersInit` to a plain object.
 *
 * `HeadersInit` may be an array of pairs; spreading that into an object
 * would produce index keys instead of header names.
 */
function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers) as Record<string, string>;
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  return headers as Record<string, string>;
}

export const api = {
  // Projects
  projects: () => request<Project[]>("/api/projects"),

  createProject: (input: { title: string; description?: string; settings?: ProjectSettings }) =>
    request<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  project: (projectId: string) =>
    request<{ project: Project; tasks: Task[]; assets: Asset[] }>(`/api/projects/${projectId}`),

  updateProject: (
    projectId: string,
    patch: { title?: string; description?: string; settings?: ProjectSettings },
  ) =>
    request<Project>(`/api/projects/${projectId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteProject: (projectId: string) =>
    request<{ ok: boolean; id: string }>(`/api/projects/${projectId}`, {
      method: "DELETE",
    }),

  // Assets
  assets: (projectId: string) => request<Asset[]>(`/api/projects/${projectId}/assets`),

  createAsset: (
    projectId: string,
    input: { kind: AssetKind; name: string; state?: AssetState; meta?: Record<string, unknown> },
  ) =>
    request<Asset>(`/api/projects/${projectId}/assets`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateAsset: (assetId: string, patch: { state?: AssetState; meta?: Record<string, unknown> }) =>
    request<Asset>(`/api/assets/${assetId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  // Tasks
  tasks: (projectId?: string) =>
    request<Task[]>(projectId ? `/api/projects/${projectId}/tasks` : "/api/tasks"),

  task: (taskId: string) =>
    request<{ task: Task; goals: Goal[]; assets: Asset[]; running?: boolean }>(
      `/api/tasks/${taskId}`,
    ),

  createTask: (input: {
    projectId: string;
    title: string;
    origin?: string;
    goals?: Array<{
      description: string;
      checkerKind?: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    }>;
    assets?: Array<{
      kind: AssetKind;
      name: string;
      state?: AssetState;
    }>;
  }) =>
    request<Task>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  setTaskStatus: (taskId: string, status: TaskStatus) =>
    request<Task>(`/api/tasks/${taskId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  deleteTask: (taskId: string) =>
    request<{ ok: boolean; id: string }>(`/api/tasks/${taskId}`, {
      method: "DELETE",
    }),

  runTask: (taskId: string, maxRounds?: number) =>
    request<{ started: boolean; taskId: string }>(`/api/tasks/${taskId}/run`, {
      method: "POST",
      body: JSON.stringify(maxRounds !== undefined ? { maxRounds } : {}),
    }),

  // Goals & Checker
  addGoal: (
    taskId: string,
    input: {
      description: string;
      checkerKind?: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    },
  ) =>
    request<Goal>(`/api/tasks/${taskId}/goals`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateGoal: (
    taskId: string,
    goalId: string,
    patch: { checkerKind?: CheckerKind; checkerName?: string | null; criteria?: string },
  ) =>
    request<Goal>(`/api/tasks/${taskId}/goals/${goalId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  checkGoal: (taskId: string, goalId: string, input?: { result?: string; detail?: string }) =>
    request<CheckOutcome>(`/api/tasks/${taskId}/goals/${goalId}/check`, {
      method: "POST",
      body: JSON.stringify({
        result: input?.result ?? "",
        ...(input?.detail ? { detail: input.detail } : {}),
      }),
    }),

  submitManualVerdict: (
    taskId: string,
    goalId: string,
    input: { passed: boolean; reason: string },
  ) =>
    request<CheckOutcome>(`/api/tasks/${taskId}/goals/${goalId}/verdict`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Facts & Possibilities
  addFact: (taskId: string, input: { content: string; path: string; assetId?: string | null }) =>
    request<Fact>(`/api/tasks/${taskId}/facts`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  declarePossibility: (
    taskId: string,
    input: { description: string; from: string[]; path?: string },
  ) =>
    request<Possibility>(`/api/tasks/${taskId}/possibilities`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Graph & Trace
  graph: (taskId: string) => request<TaskGraph>(`/api/tasks/${taskId}/graph`),

  reflog: (taskId: string) => request<ReflogEntry[]>(`/api/tasks/${taskId}/reflog`),

  progress: (taskId: string) => request<{ content: string }>(`/api/tasks/${taskId}/progress`),

  // Settings
  settings: () => request<SettingsResponse>("/api/settings"),

  updateSettings: (patch: Partial<RuntimeSettings>) =>
    request<{ runtime: RuntimeSettings }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  /**
   * Subscribe to the graph event stream.
   *
   * Events are incremental — the client applies them locally rather than
   * refetching the whole graph.
   */
  subscribe(
    taskId: string,
    onEvent: (event: GraphEvent) => void,
    onStatus?: (status: SseStatus) => void,
  ): () => void {
    onStatus?.("connecting");
    const source = new EventSource(`/api/tasks/${taskId}/events`);
    source.onopen = () => {
      onStatus?.("open");
    };
    source.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as GraphEvent);
      } catch {
        // A malformed frame should not kill the stream.
      }
    };
    source.onerror = () => {
      onStatus?.("error");
    };
    return () => source.close();
  },
};
