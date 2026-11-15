/**
 * Suisei core domain types.
 *
 * Naming: TypeScript side uses camelCase; SQLite columns use snake_case.
 * The mapping lives in `repositories/sqlite/mappers.ts`.
 *
 * See `docs/spec.md` §3 for the authoritative schema and invariants.
 */

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/** A Task is one problem instance: a CTF challenge or an asset line. */
export type TaskStatus = "active" | "stopped" | "completed";

/** How a Goal's completion is judged. */
export type CheckerKind = "programmatic" | "llm" | "manual";

/** Provenance of a Fact. */
export type FactOrigin = "agent" | "external" | "system";

/** What kind of thing an Asset is. */
export type AssetKind = "host" | "domain" | "url" | "service" | "credential";

/** Lifecycle state of an Asset, so agents can weigh effort vs. payoff. */
export type AssetState = "unknown" | "alive" | "suspicious" | "compromised";

/** State of an exploration branch. */
export type BranchState = "active" | "abandoned" | "done";

/** Thinking level passed to Pi sessions. */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

/** Project-level defaults and scope settings. */
export interface ProjectSettings {
  agentModel?: string;
  plannerModel?: string;
  judgeModel?: string;
  defaultCheckerKind?: CheckerKind;
  defaultCheckerName?: string;
  defaultCriteria?: string;
  scope?: string;
}

/** Global runtime and execution settings, editable via API/WebUI. */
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

/**
 * Reserved `Fact.path` values.
 *
 * Origin and Goal facts are written when the Task is created and are never
 * produced by a Possibility. They carry no source edge.
 */
export const RESERVED_PATHS = {
  origin: "__origin__",
  goal: "__goal__",
} as const;

/** Path prefix used for checker judgment records. */
export const validationPath = (goalId: string): string => `validation/${goalId}`;

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export interface Project {
  id: string;
  title: string;
  description: string;
  settings: ProjectSettings;
  createdAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
  /**
   * The Task's identifier on the platform it came from, e.g. a CTF's
   * `unique_code`.
   *
   * It is what lets a plugin submit an answer or drive the platform's own
   * lifecycle (start a container, close it) for this Task. Null for Tasks
   * created directly in Suisei.
   */
  externalId: string | null;
}

export interface Goal {
  id: string;
  taskId: string;
  /** Human-readable description of what must be achieved. */
  description: string;
  checkerKind: CheckerKind;
  /** Programmatic: registered validator name. LLM: judge config name. */
  checkerName: string | null;
  /** Explicit judgment criteria. Required for LLM judges (spec §6.2). */
  criteria: string;
  satisfied: boolean;
  satisfiedAt: string | null;
  /** The Fact recording the judgment that sealed this Goal. */
  satisfiedByFactId: string | null;
  createdAt: string;
}

export interface Asset {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  /** JSON-encoded object. Stored as TEXT, not JSONB (spec §1.2). */
  meta: Record<string, unknown>;
  state: AssetState;
}

export interface Fact {
  id: string;
  taskId: string;
  content: string;
  /** Namespace label, chosen explicitly by the discoverer. Never derived. */
  path: string;
  assetId: string | null;
  origin: FactOrigin;
  discoveredBy: string | null;
  createdAt: string;
  /**
   * Insertion sequence — a monotonic counter within the database.
   *
   * Timestamps have millisecond resolution, so two Facts written in the same
   * tick are unordered by `createdAt`. The sequence gives a total order,
   * which the context delta relies on ("discovered after X").
   */
  seq: number;
}

export interface Possibility {
  id: string;
  taskId: string;
  description: string;
  creator: string;
  /** null = unclaimed, waiting for a Subagent. */
  owner: string | null;
  claimedAt: string | null;
  /** Keep-alive timestamp, used by the supervisor's stall detection. */
  lastSeenAt: string | null;
  /** Set when concluded: the Fact this Possibility produced. */
  toFactId: string | null;
  /** Set when this Possibility seals a Goal (at most one per Goal). */
  toGoalId: string | null;
  /** Namespace label for this exploration direction. */
  path: string;
  createdAt: string;
  concludedAt: string | null;
  /** Insertion sequence — total order against Facts. */
  seq: number;
}

/** A Possibility plus its supporting Facts (the hyperedge). */
export interface PossibilityWithSources extends Possibility {
  sources: string[];
}

export interface Branch {
  id: string;
  taskId: string;
  name: string;
  /** Current frontier Fact of this exploration line. */
  headFactId: string | null;
  state: BranchState;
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

// ---------------------------------------------------------------------------
// Graph snapshot (spec §8.2)
// ---------------------------------------------------------------------------

export interface TaskGraph {
  facts: Fact[];
  possibilities: PossibilityWithSources[];
  assets: Asset[];
  branches: Branch[];
  refs: Ref[];
  goals: Goal[];
}

// ---------------------------------------------------------------------------
// Graph events (spec §8.3)
// ---------------------------------------------------------------------------

export type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility & { sources?: string[] } }
  | { type: "possibility_concluded"; possibility: Possibility & { sources?: string[] }; fact: Fact }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_added"; goal: Goal }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "asset_updated"; asset: Asset }
  | { type: "task_status"; status: TaskStatus; taskId?: string }
  | { type: "task_run"; taskId: string; running: boolean }
  | { type: "log"; level: "info" | "warn" | "error"; message: string; taskId?: string };

export type GraphEventListener = (event: GraphEvent) => void;
