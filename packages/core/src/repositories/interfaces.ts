import type {
  AgentRunRecord,
  AgentRunSummary,
  Asset,
  AssetKind,
  AssetState,
  Branch,
  CheckerKind,
  EdgeOperation,
  Fact,
  FactRetraction,
  Goal,
  Possibility,
  PossibilityCostProfile,
  PossibilityWithSources,
  Project,
  ProjectSettings,
  QueueEntryStatus,
  Ref,
  ReflogEntry,
  Task,
  PersistedBackgroundTask,
  TaskBudgetEvent,
  TaskMeta,
  TaskReport,
  TaskStatus,
  TokenUsageSummary,
} from "../types.ts";

/**
 * Repository interfaces (spec §1.2).
 *
 * All storage access goes through these. SQLite is the only implementation
 * today; a second backend can be added later without touching the graph
 * service or the orchestrator.
 */

// ---------------------------------------------------------------------------
// Projects / Tasks
// ---------------------------------------------------------------------------

export interface ProjectRepository {
  create(project: Project): void;
  get(id: string): Project | undefined;
  list(): Project[];
  update(
    id: string,
    patch: { title?: string; description?: string; settings?: ProjectSettings },
  ): void;
  delete(id: string): boolean;
}

export interface TaskRepository {
  create(task: Task): void;
  get(id: string): Task | undefined;
  listByProject(projectId: string): Task[];
  list(): Task[];
  updateStatus(id: string, status: TaskStatus): void;
  updateMeta(id: string, meta: TaskMeta): void;
  delete(id: string): boolean;
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

export interface GoalRepository {
  create(goal: Goal): void;
  get(id: string): Goal | undefined;
  listByTask(taskId: string): Goal[];
  update(
    id: string,
    patch: { checkerKind?: CheckerKind; checkerName?: string | null; criteria?: string },
  ): void;
  /** Mark a Goal satisfied. Does not write the sealing Fact — see GraphService. */
  markSatisfied(id: string, factId: string, at: string): void;
  /**
   * Remove an unsatisfied Goal.
   *
   * Only for correcting a Goal that was described wrongly on an earlier sync
   * (see `GraphService.reconcileTaskGoals`). A satisfied Goal must never be
   * deleted — sealing is terminal and the judgment Fact behind it is history.
   * Returns false when the id does not exist.
   */
  delete(id: string): boolean;
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

export interface AssetRepository {
  create(asset: Asset): void;
  get(id: string): Asset | undefined;
  /** Shared Project-level assets only (`task_id IS NULL`). */
  listByProject(projectId: string): Asset[];
  /** All assets under a Project, including Task-scoped container assets. */
  listAllByProject(projectId: string): Asset[];
  /** Assets belonging exclusively to a single Task (`task_id = taskId`). */
  listByTask(taskId: string): Asset[];
  /** Assets visible inside a Task: its own Task-scoped assets plus Project-shared assets. */
  listForTask(projectId: string, taskId: string): Asset[];
  updateState(id: string, state: AssetState): void;
  updateMeta(id: string, meta: Record<string, unknown>): void;
  findByName(
    projectId: string,
    kind: AssetKind,
    name: string,
    taskId?: string | null,
  ): Asset | undefined;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

export interface FactRepository {
  /** Insert a Fact. Returns false when the id already exists (dedup). */
  insert(fact: Fact): boolean;
  get(id: string): Fact | undefined;
  getMany(ids: string[]): Fact[];
  listByTask(taskId: string): Fact[];
  listByTaskAndPath(taskId: string, pathPrefix: string): Fact[];
  listByAsset(assetId: string): Fact[];
  /** The insertion sequence of a Fact, for total ordering. */
  getSeq(id: string): number | undefined;
  /** All Fact sequence numbers, used to seed the counter on startup. */
  listAllSeq(): number[];
  /** Mark Facts as logically retracted (without deleting append-only fact rows). */
  retract(entries: FactRetraction[]): number;
  /** Ids of Facts logically retracted in a Task. */
  listRetractedIds(taskId: string): string[];
  /** Full logical retraction metadata rows for a Task. */
  listRetractions(taskId: string): FactRetraction[];
  /** Restore previously retracted Facts back to active visibility. */
  unretract(taskId: string, factIds: string[]): number;
}

// ---------------------------------------------------------------------------
// Possibilities
// ---------------------------------------------------------------------------

export interface PossibilityRepository {
  insert(possibility: Possibility): void;
  get(id: string): Possibility | undefined;
  listByTask(taskId: string): Possibility[];
  /** Possibilities with their source Fact ids attached. */
  listByTaskWithSources(taskId: string): PossibilityWithSources[];
  listUnclaimed(taskId: string): Possibility[];
  /**
   * Drop the Possibilities the planner replaced.
   *
   * After each planning round, every direction that is neither claimed by an
   * explorer nor re-declared this round is superseded — it stays in the graph
   * for provenance, but leaves the dispatch candidate pool so the open set
   * tracks the planner's current intent instead of growing every round.
   *
   * Returns the ids that were superseded.
   */
  supersedeUnclaimed(taskId: string, keepIds: readonly string[], at: string): string[];
  /** Claim a Possibility. Returns false if another owner got there first. */
  claim(id: string, owner: string, at: string): boolean;
  /** Release a claim (timeout, crash, abort). */
  release(id: string): void;
  /** Mark a single unconcluded Possibility as superseded (retired from open pool) and release any claim. */
  supersede(id: string, at: string): boolean;
  /** Soft-freeze an unconcluded Possibility into the dormant pool while preserving its identity and edges. */
  freeze?(id: string, at: string, byFactId: string | null, reason: string | null): boolean;
  /** Thaw dormant Possibilities back into the active open pool, returning thawed Possibility ids. */
  unfreeze?(
    taskId: string,
    options?: { ids?: readonly string[]; byFactId?: string },
  ): string[];
  /** List currently dormant (frozen, unconcluded, unsuperseded) Possibilities for a Task. */
  listDormant?(taskId: string): Possibility[];
  /** Keep-alive for stall detection. */
  touch(id: string, at: string): void;
  /**
   * Conclude a Possibility. `factId`/`factIds` and `goalId` are mutually exclusive.
   * Fails if already concluded — conclusion is terminal (spec §3.3).
   */
  conclude(
    id: string,
    to: { factId: string; factIds?: string[] } | { factIds: string[] } | { goalId: string },
    at: string,
    operations?: EdgeOperation[],
  ): void;
  /** Attach or merge compact forward operations executed along a Possibility edge. */
  setOperations(id: string, operations: EdgeOperation[]): void;
  /** Update the structured `cost_profile` on an unclaimed, unconcluded open Possibility. */
  setCostProfile?(id: string, costProfile: PossibilityCostProfile): void;
  addSources(possibilityId: string, factIds: string[], taskId: string): void;
  addTargets(possibilityId: string, factIds: string[], taskId: string): void;
  listSources(possibilityId: string): string[];
  /** Target Fact ids produced by concluding this Possibility. */
  listTargets(possibilityId: string): string[];
  /** Facts that support any Possibility — used for causal backtracking. */
  listFactsSupporting(possibilityId: string): string[];
  /** Possibilities produced by a given Fact (reverse causal edges). */
  listConcluding(factId: string): Possibility[];
  /** The insertion sequence of a Possibility, for total ordering. */
  getSeq(id: string): number | undefined;
}

// ---------------------------------------------------------------------------
// Branches / Refs / Reflog
// ---------------------------------------------------------------------------

export interface BranchRepository {
  insert(branch: Branch): void;
  get(id: string): Branch | undefined;
  listByTask(taskId: string): Branch[];
  updateHead(id: string, headFactId: string | null, at: string): void;
  updateState(id: string, state: Branch["state"], at: string): void;
}

export interface RefRepository {
  get(taskId: string, name: string): Ref | undefined;
  listByTask(taskId: string): Ref[];
  set(taskId: string, name: string, branchId: string, at: string): void;
  appendReflog(entry: Omit<ReflogEntry, "id">): void;
  listReflog(taskId: string): ReflogEntry[];
}

// ---------------------------------------------------------------------------
// Seen-Fact bookkeeping (context delta, spec §5.2)
// ---------------------------------------------------------------------------

export interface SeenFactRepository {
  markSeen(agentKey: string, factIds: string[], at: string): void;
  listSeen(agentKey: string): string[];
  listByTask(taskId: string): Array<{ agentKey: string; factId: string; seenAt: string }>;
  clear(agentKey: string): void;
}

// ---------------------------------------------------------------------------
// Application settings
// ---------------------------------------------------------------------------

export interface SettingsRepository {
  get(key: string): string | undefined;
  getAll(): Record<string, string>;
  set(key: string, value: string, at: string): void;
  delete(key: string): void;
}

// ---------------------------------------------------------------------------
// Agent execution runs & transcripts
// ---------------------------------------------------------------------------

export interface AgentRunRepository {
  create(run: AgentRunRecord): void;
  update(
    id: string,
    patch: Partial<Omit<AgentRunRecord, "id" | "taskId" | "kind" | "startedAt">>,
  ): void;
  get(id: string): AgentRunRecord | undefined;
  listByTask(taskId: string): AgentRunRecord[];
  listAll(): AgentRunRecord[];
  summarizeTokenUsageByTask(taskId: string): TokenUsageSummary;
  summarizeTokenUsageByProject(projectId: string): Map<string, TokenUsageSummary>;
  getSummary?(id: string): AgentRunSummary | undefined;
  listSummariesByTask?(taskId: string): AgentRunSummary[];
  listChildSummaries?(parentAgentId: string): AgentRunSummary[];
  getTaskSignature?(taskId: string): string;
}

export interface StoredQueueEntry {
  taskId: string;
  projectId: string;
  position: number;
  status: QueueEntryStatus;
  addedAt: string;
  dispatchedAt: string | null;
}

export interface SchedulerQueueRepository {
  list(): StoredQueueEntry[];
  listByProject(projectId: string): StoredQueueEntry[];
  get(taskId: string): StoredQueueEntry | undefined;
  enqueue(
    items: Array<{ taskId: string; projectId: string; addedAt: string }>,
    options?: { front?: boolean },
  ): StoredQueueEntry[];
  /** Move an existing entry (or append a new one) to the tail as `queued`. */
  requeueToBack(item: { taskId: string; projectId: string; addedAt: string }): StoredQueueEntry;
  remove(taskIds: string[]): number;
  clear(projectId?: string): number;
  reorder(orderedTaskIds: string[], projectId?: string): StoredQueueEntry[];
  markDispatched(taskId: string, dispatchedAt: string): void;
  markQueued(taskId: string): void;
}

export interface TaskBudgetEventRepository {
  insert(event: TaskBudgetEvent): void;
  listByTask(taskId: string): TaskBudgetEvent[];
  deleteByTask(taskId: string): number;
}

export interface BackgroundTaskRepository {
  /** Insert or replace one row. Called on start and on every state transition. */
  upsert(record: PersistedBackgroundTask): void;
  listByTask(taskId: string): PersistedBackgroundTask[];
  /**
   * Mark every still-running row of a Task as interrupted.
   *
   * Called on startup: any row the previous process left "running" cannot
   * actually be alive, and silently leaving it as running would make a resumed
   * agent wait on a job that no longer exists.
   */
  markRunningAsInterrupted(reason: string, at: string): number;
  deleteByTask(taskId: string): number;
}

export interface TaskReportRepository {
  get(taskId: string): TaskReport | undefined;
  listByProject(projectId: string): TaskReport[];
  upsert(report: TaskReport): void;
  delete(taskId: string): boolean;
}

// ---------------------------------------------------------------------------
// Aggregated repository set
// ---------------------------------------------------------------------------

export interface Repositories {
  projects: ProjectRepository;
  tasks: TaskRepository;
  goals: GoalRepository;
  assets: AssetRepository;
  facts: FactRepository;
  possibilities: PossibilityRepository;
  branches: BranchRepository;
  refs: RefRepository;
  seen: SeenFactRepository;
  settings: SettingsRepository;
  agentRuns: AgentRunRepository;
  schedulerQueue: SchedulerQueueRepository;
  taskReports: TaskReportRepository;
  taskBudgetEvents: TaskBudgetEventRepository;
  backgroundTasks: BackgroundTaskRepository;
  /** Run multiple repository mutations inside a single atomic transaction when supported. */
  transaction?: <T>(fn: () => T) => T;
}

/** Options accepted when creating a Goal. */
export interface CreateGoalInput {
  id: string;
  taskId: string;
  description: string;
  checkerKind: CheckerKind;
  checkerName?: string | null;
  criteria?: string;
  createdAt: string;
}
