/**
 * API client and shared types.
 *
 * Mirrors the shapes in `packages/core/src/types.ts` (spec §8.2).
 */

export interface Project {
  id: string;
  title: string;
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

export type CheckerKind = "programmatic" | "llm" | "manual";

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

export interface TaskGraph {
  facts: Fact[];
  possibilities: Possibility[];
  assets: Asset[];
  branches: Branch[];
  refs: Ref[];
  goals: Goal[];
}

export type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility }
  | { type: "possibility_concluded"; possibility: Possibility; fact: Fact }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "task_status"; status: TaskStatus }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };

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
  projects: () => request<Project[]>("/api/projects"),

  tasks: (projectId?: string) =>
    request<Task[]>(projectId ? `/api/projects/${projectId}/tasks` : "/api/tasks"),

  task: (taskId: string) =>
    request<{ task: Task; goals: Goal[]; assets: Asset[] }>(`/api/tasks/${taskId}`),

  graph: (taskId: string) => request<TaskGraph>(`/api/tasks/${taskId}/graph`),

  checkGoal: (taskId: string, goalId: string, candidate?: string) =>
    request<{ passed: boolean; reason: string }>(`/api/tasks/${taskId}/goals/${goalId}/check`, {
      method: "POST",
      body: JSON.stringify({ candidate: candidate ?? null }),
    }),

  setTaskStatus: (taskId: string, status: TaskStatus) =>
    request<Task>(`/api/tasks/${taskId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  /**
   * Subscribe to the graph event stream.
   *
   * Events are incremental — the client applies them locally rather than
   * refetching the whole graph.
   */
  subscribe(taskId: string, onEvent: (event: GraphEvent) => void): () => void {
    const source = new EventSource(`/api/tasks/${taskId}/events`);
    source.onmessage = (message) => {
      try {
        onEvent(JSON.parse(message.data) as GraphEvent);
      } catch {
        // A malformed frame should not kill the stream.
      }
    };
    source.onerror = () => {
      // EventSource reconnects on its own.
    };
    return () => source.close();
  },
};
