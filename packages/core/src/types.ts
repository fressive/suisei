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

/**
 * A Task is one problem instance: a CTF challenge or an asset line.
 * - `pending`: created / queued, waiting for first run
 * - `active`: ready / paused between runs
 * - `running`: actively executing in TaskRunner
 * - `stopped`: manually halted; will not run until resumed
 * - `completed`: all Goals satisfied
 * - `finished`: all Goals verified and passed through Checker
 */
export type TaskStatus = "pending" | "active" | "running" | "stopped" | "completed" | "finished";

export type AgentKind =
  | "planner"
  | "subagent"
  | "judge"
  | "supervisor"
  | "summarizer"
  | "reporter"
  | "manual"
  | "recover";
export type AgentRunStatus = "running" | "completed" | "failed" | "timeout";

export type AgentMessageBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "image"; mimeType: string; data?: string };

export interface AgentTranscriptMessage {
  role: "system" | "user" | "assistant" | "toolResult";
  timestamp: number;
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    totalTokens: number;
    cost?: number;
  };
  blocks: AgentMessageBlock[];
}

export interface TokenUsageCounters {
  /** Uncached input tokens. */
  input: number;
  /** Output completion tokens (including reasoning when reported). */
  output: number;
  /** Cached input tokens read (cache hit). */
  cacheRead: number;
  /** Cached input tokens written / created. */
  cacheWrite: number;
  /** Combined cached tokens (`cacheRead + cacheWrite`). */
  cached: number;
  /** Reasoning / thinking tokens subset of output, when reported. */
  reasoning: number;
  /** Total tokens (`input + output + cacheRead + cacheWrite`). */
  totalTokens: number;
  /** Total cost in USD when reported/estimated. */
  cost: number;
  /** Count of LLM response turns reporting usage. */
  calls: number;
}

export interface ModelTokenUsage extends TokenUsageCounters {
  /** Canonical model reference, e.g. `"openai/gpt-5"` or `"unknown"`. */
  model: string;
  provider?: string;
  modelId?: string;
}

export interface TokenUsageSummary {
  total: TokenUsageCounters;
  byModel: ModelTokenUsage[];
}

export interface AgentRunSummary {
  id: string;
  taskId: string;
  kind: AgentKind;
  parentAgentId: string | null;
  possibilityId: string | null;
  possibilityDescription?: string | null;
  possibilityPath?: string | null;
  derivedFromCreator?: string | null;
  round: number | null;
  model: string | null;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error?: string | null;
  factIds: string[];
  spawnedPossibilityIds: string[];
  claimedGoalIds: string[];
  messageCount: number;
  thinkingCount: number;
  toolCallCount: number;
  totalTokens: number;
  tokenUsage: TokenUsageSummary;
  durationMs: number | null;
}

export interface AgentRunRecord {
  id: string;
  taskId: string;
  kind: AgentKind;
  parentAgentId: string | null;
  possibilityId: string | null;
  possibilityDescription?: string | null;
  possibilityPath?: string | null;
  derivedFromCreator?: string | null;
  round: number | null;
  model: string | null;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error?: string | null;
  factIds: string[];
  spawnedPossibilityIds: string[];
  claimedGoalIds: string[];
  messages: AgentTranscriptMessage[];
  /** Cumulative token usage across all turns of this run (including turns trimmed from `messages`). */
  tokenUsage?: TokenUsageSummary;
}

export type FactSourceToolKind =
  | "record_fact"
  | "submit_result"
  | "submit_flag"
  | "container"
  | "agent_summary";

/** Provenance link from a discovered Fact back to the producing Agent run and tool call. */
export interface FactSourceLink {
  factId: string;
  agentId: string;
  agentKind: AgentKind;
  round: number | null;
  status: AgentRunStatus;
  toolCallId: string | null;
  toolName: string | null;
  messageIndex: number | null;
  blockIndex: number | null;
  sourceKind: FactSourceToolKind;
}

export type TaskRunPhase = "initializing" | "planning" | "supervising" | "dispatching" | "checking";

export interface TaskRunInfo {
  taskId: string;
  startedAt: string;
  round: number;
  /** @deprecated Legacy mirror of `maxSubagents`. */
  maxRounds: number;
  /** Total Subagents dispatched so far in this run. */
  subagentsDispatched?: number;
  /** Currently active in-flight Subagents for this run. */
  activeSubagents?: number;
  /** Maximum total Subagents allowed for this run. */
  maxSubagents?: number;
  phase: TaskRunPhase;
  lastMessage?: string;
  /** True when the run was manually started by the operator (e.g. after `finished`). */
  manualControl?: boolean;
  /**
   * Live budget state, refreshed on every progress tick.
   *
   * `null` means the budget is not enforced for this Task, which is different
   * from `0` ("exhausted"). Keeping them distinct stops a run with no configured
   * time budget from rendering as though it were out of time.
   *
   * Soft budget is per-round and renews while the run keeps producing progress;
   * hard budget is cumulative across the Task's whole life and never renews.
   */
  budget?: TaskRunBudget;
}

/**
 * A background task as persisted across process restarts.
 *
 * The in-memory manager is authoritative while the process lives; these rows
 * exist so a restart does not erase what was already run. A row with
 * `interruptedAt` set was still alive when the previous process died, which is
 * the signal that tells a resuming agent the job did not finish.
 */
export interface PersistedBackgroundTask {
  id: string;
  taskId: string;
  kind: string;
  status: string;
  label: string | null;
  command: string;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
  outputPath: string | null;
  resultSummary: string | null;
  createdByAgentKey: string | null;
  possibilityId: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
  /** Set when the owning process ended while this task was still running. */
  interruptedAt: string | null;
}

/** Live time-budget snapshot for a running Task. */
export interface TaskRunBudget {
  /** Soft budget granted for this round, in ms, or `null` when unenforced. */
  softBudgetMs: number | null;
  /** Soft budget still available right now, or `null` when unenforced. */
  remainingSoftMs: number | null;
  /** Hard ceiling for the Task's cumulative runtime, or `null` when unenforced. */
  hardBudgetMs: number | null;
  /** Hard budget still available right now, or `null` when unenforced. */
  remainingHardMs: number | null;
  /** Cumulative active runtime already consumed, in ms. */
  elapsedMs: number;
}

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
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";

/** Platform plugin binding saved inside Project settings. */
export interface ProjectPlatformConfig {
  /** Registered provider id, e.g. "tsec-benchmark" | "ctf-platform". */
  kind: string;
  baseUrl: string;
  /** Stored in SQLite; stripped from API responses (replaced by `hasToken`). */
  token?: string;
  /** Redacted indicator returned by HTTP API responses. */
  hasToken?: boolean;
  teamId?: string;
  /** Optional per-project container concurrency quota imposed by the platform. */
  maxContainers?: number;
  lastSyncedAt?: string;
}

/** Scheduling strategy used by TaskScheduler when selecting next queued tasks. */
export type SchedulePolicy =
  | "fifo"
  | "solves_desc"
  | "solves_asc"
  | "difficulty_asc"
  | "difficulty_desc"
  | "adaptive_cost";

/** Extensible per-Task scheduling and challenge metadata. */
export interface TaskMeta {
  /** Explicit override indicating whether running this Task needs a remote environment/container. */
  requiresContainer?: boolean;
  /** Difficulty label (e.g. easy / medium / hard) for future difficulty-based scheduling. */
  difficulty?: string;
  /** Numeric level/tier from platform challenges. */
  level?: number;
  /** Point value / max score from platform challenges. */
  score?: number;
  /** Solve count from platform challenges for future solve-count scheduling. */
  solveCount?: number;
  /** Challenge category (web / binary / pentest / misc / ...). */
  category?: string;
  /**
   * How many flags the challenge holds.
   *
   * Recorded so a re-sync can tell whether the Task's Goal set is still
   * right: a multi-flag challenge needs one Goal per flag, and a Task
   * created before that rule existed has to be repaired rather than left
   * with an unsealable lump Goal.
   */
  flagCount?: number;
  /** Incremented whenever the task's remote container restarts or changes entrypoint. */
  containerEpoch?: number;
  /** Entry addresses assigned during the active/most recent container epoch. */
  lastContainerAddresses?: string[];
  /** ISO timestamp of the latest container restart/reset. */
  containerRestartedAt?: string;
  /** Completed scheduling rounds/slices for round-fair queueing & progressive soft time budgets. */
  scheduleRound?: number;
  /** ISO timestamp resetting the active soft time-budget window after soft-budget rotation. */
  timeBudgetResetAt?: string;
  /** ISO timestamp resetting the soft cost/token-budget window after soft-budget rotation. */
  costBudgetResetAt?: string;
  /** Cumulative USD cost snapshot at the latest soft-budget reset. */
  softCostBaselineUsd?: number;
  /** Cumulative token snapshot at the latest soft-budget reset. */
  softTokenBaseline?: number;
  /** Total number of Subagent-initiated `container(action="recreate")` calls across runs. */
  containerRecreateCount?: number;
  /** Highest Fact seq recorded when the most recent `recreate` completed. */
  lastRecreateFactSeq?: number;
  /** Persisted IDs of breakthrough Facts whose one-time bonus was already handled in prior runs. */
  breakthroughBonusFactIds?: string[];
  /** Persisted IDs of breakthrough Facts already adjudicated by supervisor/unfreeze tracking. */
  adjudicatedBreakthroughFactIds?: string[];
  /** Persisted IDs of breakthrough Facts exhausted in prior runs. */
  exhaustedBreakthroughFactIds?: string[];
  /** ISO timestamp recorded once a platform hint was fetched for this Task. */
  platformHintFetchedAt?: string;
  /** ISO timestamp recorded once an automatic/agent platform hint check ran (even if empty). */
  platformHintAttemptedAt?: string;
  /** Whether this Task is currently in the resting ("小黑屋") pool after repeated unsolved dispatches. */
  resting?: boolean;
  /** ISO timestamp when this Task entered resting. */
  restingEnteredAt?: string;
  /** `scheduleRound` snapshot at the latest resting wake-up, so the next resting cycle counts rounds from there. */
  restingAnchorRound?: number;
  /** Number of times this Task has been woken up from resting when the active queue drained. */
  restingWakeCount?: number;
  /** True while this Task is in an active post-resting progress-sorted wake wave. */
  restingWakePriority?: boolean;
  /** Optional per-task override controlling automatic ReportAgent generation
   * when this Task reaches `finished` (`undefined` inherits Project's `autoReportEnabled`).
   */
  generateReport?: boolean;
}

export type QueueEntryStatus = "queued" | "dispatched";

export interface TaskQueueEntry {
  taskId: string;
  projectId: string;
  position: number;
  status: QueueEntryStatus;
  requiresRemote: boolean;
  addedAt: string;
  dispatchedAt: string | null;
}

export interface SchedulerState {
  enabled: boolean;
  policy: SchedulePolicy;
  pausedReason?: "remote_capacity" | "remote_prepare" | "llm_quota" | "disabled" | null;
  llmQuotaPausedUntil?: string | null;
  preparingTaskIds?: string[];
  closingRemoteTaskIds?: string[];
  limits: {
    platformMaxContainers: number;
    total: number;
    remote: number;
    local: number;
  };
  running: {
    total: number;
    remote: number;
    local: number;
  };
  queuedCount: number;
  queue: Array<
    TaskQueueEntry & {
      taskTitle: string;
      taskStatus: TaskStatus;
      resting?: boolean;
      progressScore?: number;
      meta?: TaskMeta;
    }
  >;
}

/** Project-level defaults and scope settings. */
export interface ProjectSettings {
  agentModel?: string;
  agentModelLow?: string;
  agentModelMedium?: string;
  agentModelHigh?: string;
  plannerModel?: string;
  judgeModel?: string;
  supervisorModel?: string;
  visionModel?: string;
  defaultCheckerKind?: CheckerKind;
  defaultCheckerName?: string;
  defaultCriteria?: string;
  scope?: string;
  /** Automatically run ReportAgent after a Task in this Project reaches `finished`. */
  autoReportEnabled?: boolean;
  /** Custom Markdown report template for Tasks in this Project (uses built-in default when omitted/empty). */
  reportTemplate?: string;
  /** Project override: soft task-level active execution time budget in minutes (`null`/`undefined` inherits global, `0` disables). */
  softTimeBudgetMinutes?: number | null;
  /** Project override: hard task-level cumulative active execution time cap in minutes (`null`/`undefined` inherits global, `0` disables). */
  hardTimeBudgetMinutes?: number | null;
  /** Project override: soft task-level USD cost budget (`null`/`undefined` inherits global, `0` disables). */
  softCostBudgetUsd?: number | null;
  /** Project override: hard task-level cumulative USD cost limit (`null`/`undefined` inherits global, `0` disables). */
  hardCostBudgetUsd?: number | null;
  /** Project override: soft task-level token budget in millions (`M`) (`null`/`undefined` inherits global, `0` disables). */
  softTokenBudgetM?: number | null;
  /** Project override: hard task-level cumulative token limit in millions (`M`) (`null`/`undefined` inherits global, `0` disables). */
  hardTokenBudgetM?: number | null;
  /** @deprecated Legacy alias for `softTimeBudgetMinutes`. */
  taskTimeBudgetMinutes?: number | null;
  /** @deprecated Legacy alias for `hardCostBudgetUsd`. */
  taskCostBudgetUsd?: number | null;
  /** @deprecated Legacy alias for `hardTokenBudgetM`. */
  taskTokenBudgetM?: number | null;
  /** Project override: how open Possibilities are selected for dispatch (`"llm"` or `"programmatic_cost"`; `null`/`undefined` inherits global). */
  possibilitySelectionMode?: PossibilitySelectionMode | null;
  /** Project override: auto-fetch platform hint after active minutes exceed this (`null`/`undefined` inherits global, `0` disables). */
  autoHintAfterMinutes?: number | null;
  /** Project override: auto-fetch platform hint after task rounds exceed this (`null`/`undefined` inherits global, `0` disables). */
  autoHintAfterRounds?: number | null;
  /** Project override: auto-fetch platform hint after total tokens (in millions, M) exceed this (`null`/`undefined` inherits global, `0` disables). */
  autoHintAfterTokensM?: number | null;
  platform?: ProjectPlatformConfig;
}

export type TaskReportStatus = "generating" | "ready" | "failed";

/** Persisted Markdown penetration-test / writeup report distilled for a finished Task. */
export interface TaskReport {
  taskId: string;
  projectId: string;
  status: TaskReportStatus;
  markdown: string;
  model: string | null;
  agentRunId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Why a Task's time budget changed.
 *
 * - `soft_mercy_renew`: the soft budget was extended because the run produced
 *   new positive Facts or sealed a Goal.
 * - `soft_budget_exhausted`: the soft budget ran out and no progress justified
 *   another extension.
 * - `hard_budget_exhausted`: the hard ceiling was reached.
 * - `agent_lease_renew`: one Subagent's progress lease was extended because it
 *   kept making forward progress.
 * - `agent_mercy_grant`: a Subagent hit its base timeout but was still doing
 *   active work, so it got a one-shot grace window to finish and record.
 * - `agent_lease_expired`: a Subagent's lease ran out without forward velocity.
 */
export type TaskBudgetEventKind =
  | "soft_mercy_renew"
  | "soft_budget_exhausted"
  | "hard_budget_exhausted"
  | "agent_lease_renew"
  | "agent_mercy_grant"
  | "agent_lease_expired";

/**
 * One budget grant or cutoff on a Task's timeline.
 *
 * `remainingSoftMs` / `remainingHardMs` are captured at the moment of the
 * event, so the timeline can show how much budget was left when a decision was
 * made rather than recomputing it from clocks that have since moved.
 */
export interface TaskBudgetEvent {
  id: string;
  taskId: string;
  kind: TaskBudgetEventKind;
  /** Extra time granted by this event, in ms. `0` for cutoffs. */
  grantedMs: number;
  /** Soft budget still available after this event, or `null` when unenforced. */
  remainingSoftMs: number | null;
  /** Hard budget still available after this event, or `null` when unenforced. */
  remainingHardMs: number | null;
  /** Human-readable justification, e.g. "+2 Facts, +1 Goal". */
  reason: string;
  /** The Subagent this event belongs to, when it is agent-scoped. */
  agentKey: string | null;
  createdAt: string;
}

/** Runtime mode for the Vollection vulnerability/PoC knowledge plugin. */
export type VollectionLookupMode = "auto" | "online" | "offline";

/** Runtime mode for the Nekozuki CTF tricks knowledge plugin. */
export type NekozukiLookupMode = "auto" | "online" | "offline";

/** Strategy used to pick open Possibilities for Subagent dispatch each round. */
export type PossibilitySelectionMode = "llm" | "programmatic_cost";

export type PossibilityExpectedCost = "easy" | "middle" | "hard";
export type PossibilityScope = "single_target" | "multi_step" | "broad_scan";
export type PossibilityEstimatedTurns = "few" | "moderate" | "many";
export type PossibilityReproducibility = "high" | "medium" | "low";
export type PossibilitySignalStrength = "strong" | "medium" | "weak";
export type PossibilityGoalProximity = "direct_goal" | "pivot" | "discovery";
export type PossibilitySearchMode = "bfs" | "dfs";

/**
 * Structured, domain-agnostic cost & readiness checklist emitted by the LLM
 * (Planner / Subagent / Summarizer) when proposing a Possibility, then scored
 * deterministically by the A* programmatic selector.
 */
export interface PossibilityCostProfile {
  expectedCost?: PossibilityExpectedCost;
  scope?: PossibilityScope;
  needBruteforce?: boolean;
  needHeavyAnalysis?: boolean;
  estimatedTurns?: PossibilityEstimatedTurns;
  preconditionsMet?: boolean;
  requiresStateMutation?: boolean;
  requiresExternalDependency?: boolean;
  reproducibility?: PossibilityReproducibility;
  directSignalStrength?: PossibilitySignalStrength;
  goalProximity?: PossibilityGoalProximity;
  searchMode?: PossibilitySearchMode;
}

/** Global runtime and execution settings, editable via API/WebUI. */
export interface RuntimeSettings {
  agentModel: string;
  /** Optional low-tier Subagent model for simple (`low` actual difficulty) Tasks. */
  agentModelLow?: string;
  /** Optional medium-tier Subagent model for moderate (`medium` actual difficulty) Tasks. */
  agentModelMedium?: string;
  /** Optional high-tier Subagent model for hard (`high` actual difficulty) or escalated Tasks. */
  agentModelHigh?: string;
  plannerModel: string;
  judgeModel: string;
  supervisorModel: string;
  visionModel: string;
  provider: string;
  thinkingLevel: ThinkingLevel | "";
  maxConcurrentSubagents: number;
  maxConcurrentPerTask: number;
  maxConcurrentPerProvider: number;
  timeoutMs: number;
  /** Maximum total Subagents dispatched per Task run. */
  maxSubagents: number;
  /** @deprecated Legacy alias for `maxSubagents` (accepted on patch/import). */
  maxRounds?: number;
  maxDispatchPerRound: number;
  /** Automatically dispatch queued Tasks within concurrency limits. */
  autoScheduleEnabled: boolean;
  /** Global task-level soft active execution time budget in minutes (`0` disables / unlimited). */
  softTimeBudgetMinutes?: number;
  /** Global task-level hard cumulative active execution time cap in minutes (`0` disables / unlimited). */
  hardTimeBudgetMinutes?: number;
  /** Global task-level soft USD cost budget (`0` disables / unlimited). */
  softCostBudgetUsd?: number;
  /** Global task-level hard cumulative USD cost cap (`0` disables / unlimited). */
  hardCostBudgetUsd?: number;
  /** Global task-level soft token budget in millions (`M`, `0` disables / unlimited). */
  softTokenBudgetM?: number;
  /** Global task-level hard cumulative token cap in millions (`M`, `0` disables / unlimited). */
  hardTokenBudgetM?: number;
  /** @deprecated Legacy alias for `softTimeBudgetMinutes` (accepted on patch/import). */
  taskTimeBudgetMinutes?: number;
  /** @deprecated Legacy alias for `hardCostBudgetUsd` (accepted on patch/import). */
  taskCostBudgetUsd?: number;
  /** @deprecated Legacy alias for `hardTokenBudgetM` (accepted on patch/import). */
  taskTokenBudgetM?: number;
  /** Possibility selection policy: `"llm"` (default, uses `plan.dispatch`) or `"programmatic_cost"` (A* minimum-cost). */
  possibilitySelectionMode?: PossibilitySelectionMode;
  /**
   * In `programmatic_cost` mode, wake Planner to generate fresh possibilities after this many
   * settled Subagents since the last Planner call (`0` = automatic `2 × windowSize`).
   */
  plannerIntervalSubagents?: number;
  /** Re-queue an unfinished Task to the tail of the scheduler queue when it exhausts `maxSubagents`. */
  requeueOnMaxSubagents?: boolean;
  /** @deprecated Legacy alias for `requeueOnMaxSubagents` (accepted on patch/import). */
  requeueOnMaxRounds?: boolean;
  /** Enable pure-LLM semantic deduplication for non-reserved Facts. */
  factDedupEnabled: boolean;
  /** Enable LLM Fact summarization before Planner turns (`true` by default). */
  factSummaryEnabled?: boolean;
  /** Enable the bundled `pi-web-access` Pi extension (`web_search`, `fetch_content`, etc.) on DiscoverAgents. */
  webAccessEnabled?: boolean;
  /** Enable runtime causal-complexity-driven dynamic Subagent concurrency allocation. */
  dynamicSubagentBudget?: boolean;
  /** Enable the Vollection vulnerability/PoC knowledge plugin (`true` by default). */
  vollectionEnabled?: boolean;
  /** Base URL for the Vollection vulnerability/PoC service (e.g. `http://100.73.174.74:8090`). */
  vollectionBaseUrl?: string;
  /** Lookup mode for the Vollection plugin (`auto` | `online` | `offline`). */
  vollectionMode?: VollectionLookupMode;
  /** Enable the Nekozuki CTF tricks knowledge plugin (`true` by default). */
  nekozukiEnabled?: boolean;
  /** Base URL for the Nekozuki CTF tricks service (e.g. `http://100.73.174.74:8000`). */
  nekozukiBaseUrl?: string;
  /** Lookup mode for the Nekozuki plugin (`auto` | `online` | `offline`). */
  nekozukiMode?: NekozukiLookupMode;
  /** Task selection policy for queued Tasks ("fifo" initially; extensible for solves/difficulty). */
  schedulePolicy: SchedulePolicy;
  /** Enter the resting ("小黑屋") pool after this many unsolved scheduled rounds (`0` disables). */
  restingAfterRounds?: number;
  /** Maximum simultaneous containers permitted by the platform environment. */
  platformMaxContainers: number;
  /** Hard ceiling on total Tasks scheduled concurrently across remote and local queues. */
  maxConcurrentTasks: number;
  /** Maximum concurrent Tasks requiring a remote environment (must be <= platformMaxContainers and <= maxConcurrentTasks). */
  maxConcurrentRemoteTasks: number;
  /** Maximum concurrent Tasks without a remote environment (customizable, must be <= maxConcurrentTasks). */
  maxConcurrentLocalTasks: number;
  /** Auto-fetch platform hint once active task duration reaches this many minutes (`0` disables). */
  autoHintAfterMinutes: number;
  /** Auto-fetch platform hint once task rounds exceed this count (`0` disables). */
  autoHintAfterRounds: number;
  /** Auto-fetch platform hint once cumulative task tokens reach this many millions (`M`, `0` disables). */
  autoHintAfterTokensM: number;
  /** Execution sandbox backend (`"local"` = bwrap/landlock, `"docker"` = one isolated Docker container per Task, `"host"` = explicit unconfined host runner). */
  sandboxBackend?: "local" | "docker" | "host";
  /** Container image used when `sandboxBackend === "docker"` (default `"suisei-sandbox:latest"`). */
  sandboxDockerImage?: string;
  /** Optional Docker `--network` attached to per-Task sandbox containers. */
  sandboxDockerNetwork?: string;
  /**
   * Comma/space separated candidate callback IPv4s advertised to agents (target-reachable addresses).
   * Empty means auto-detect: host-netns VPN/LAN addresses are enumerated and ordered best-first,
   * preferring an address inside the target's own /24. Set this when the reachable address is not
   * discoverable from the host (custom routing, NAT, jump host) or to pin it per environment.
   */
  callbackHosts?: string;
  /** Docker `--memory` limit per Task container (default `"2g"`). */
  sandboxDockerMemory?: string;
  /** Docker `--cpus` limit per Task container (default `2`). */
  sandboxDockerCpus?: number;
  /** Docker `--pids-limit` cap per Task container (default `256`). */
  sandboxDockerPidsLimit?: number;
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
  /** Latest ISO activity timestamp across facts, possibilities, goals, reflog, and agent runs. */
  lastActivityAt?: string;
  /**
   * The Task's identifier on the platform it came from, e.g. a CTF's
   * `unique_code`.
   *
   * It is what lets a plugin submit an answer or drive the platform's own
   * lifecycle (start a container, close it) for this Task. Null for Tasks
   * created directly in Suisei.
   */
  externalId: string | null;
  /** Optional extensible metadata (container requirement, difficulty, score, solveCount). */
  meta?: TaskMeta;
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

/** Structured component detected inside an Asset's stack (proxy, framework, DB, runtime, etc.). */
export interface AssetComponent {
  /** Component software/framework/service name (e.g. "nginx", "PostgreSQL", "Next.js"). */
  name: string;
  /** Optional version string when observed (e.g. "1.24.0", "16.2"). */
  version?: string;
  /** Role in the asset stack (e.g. "reverse-proxy", "web-framework", "database", "runtime"). */
  role?: string;
}

/** Structured fingerprint and lifecycle metadata stored on an Asset. */
export interface AssetMeta extends Record<string, unknown> {
  /** Identified product/software/service name (e.g. "nginx", "Apache httpd", "OpenSSH"). */
  product?: string;
  /** Identified version string (e.g. "1.24.0", "2.4.54", "8.9p1"). */
  version?: string;
  /** Identified service banner, or page `<title>` for HTTP/HTTPS services. */
  banner?: string;
  /** Multi-layer stack components associated with this asset (proxy, framework, backend DB, etc.). */
  components?: AssetComponent[];
  /** Platform external task identifier associated with container hosts. */
  unique_code?: string;
  /** Latest platform container lifecycle status. */
  container_status?: string;
}

export interface Asset {
  id: string;
  projectId: string;
  /** Non-null when the asset belongs exclusively to a single Task (e.g. challenge container). */
  taskId: string | null;
  kind: AssetKind;
  name: string;
  /** JSON-encoded object. Stored as TEXT, not JSONB (spec §1.2). */
  meta: AssetMeta;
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
   * True when this Fact represents volatile container-runtime state (cookies,
   * tokens, registered accounts, runtime writes) that must be rebuilt on reset.
   * Static facts (`cred/*`, leaks, vulns) omit this / stay `false`.
   */
  dynamic?: boolean;
  /**
   * True when this Fact records a practically verified major breakthrough
   * (e.g., privileged session/secret, verified execution/R/W primitive, internal pivot)
   * eligible for downstream A* cost discount and one-time Subagent bonus quota.
   */
  milestone?: boolean;
  /** Container epoch active when this Fact was recorded. */
  containerEpoch?: number;
  /**
   * Insertion sequence — a monotonic counter within the database.
   *
   * Timestamps have millisecond resolution, so two Facts written in the same
   * tick are unordered by `createdAt`. The sequence gives a total order,
   * which the context delta relies on ("discovered after X").
   */
  seq: number;
}

export type EdgeOperationSideEffect =
  | "read_only"
  | "state_setup"
  | "reversible_write"
  | "destructive";

/**
 * Compact structured record of a concrete command/action executed to reach
 * a child Fact along a `Possibility` edge.
 */
export interface EdgeOperation {
  seq: number;
  tool: string;
  /** Asset-parameterized command or action invocation (never full stdout). */
  command: string;
  sideEffect: EdgeOperationSideEffect;
  /** True when re-running this operation restores runtime state on a fresh target/epoch. */
  replayable: boolean;
  /** Lightweight hint of volatile runtime outputs captured (e.g. "cookie", "token", "nonce"). */
  extracts?: string[];
  exitCode?: number;
  containerEpoch?: number;
  capturedAt?: string;
}

/**
 * Logical retraction record for a Fact invalidated after a polluted or
 * negative-state exploration edge (Facts remain physically append-only).
 */
export interface FactRetraction {
  factId: string;
  taskId: string;
  retractedByPossibilityId: string | null;
  reason: string;
  containerEpoch: number | null;
  createdAt: string;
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
  /**
   * Set when the planner replaced this direction with a different one.
   *
   * A superseded Possibility was never explored and produced nothing — it is
   * not a conclusion. It is excluded from the dispatch candidate pool so the
   * open set reflects the planner's current intent instead of accumulating
   * every direction ever thought of.
   */
  supersededAt: string | null;
  /**
   * Set when a Possibility is temporarily parked (soft-frozen) while the runner
   * focuses on a Breakthrough Fact's derivation chain. Unlike `supersededAt`, a
   * dormant Possibility may be thawed back into the open pool if the primary
   * breakthrough chain exhausts or stalls.
   */
  dormantAt?: string | null;
  dormantByFactId?: string | null;
  dormantReason?: string | null;
  /** Insertion sequence — total order against Facts. */
  seq: number;
  /** Structured forward operations executed along this edge to produce its target Fact(s). */
  operations?: EdgeOperation[];
  /** Optional structured cost & readiness checklist used by the A* Possibility selector. */
  costProfile?: PossibilityCostProfile;
}

/** A Possibility plus its supporting and produced Facts (the hyperedge). */
export interface PossibilityWithSources extends Possibility {
  sources: string[];
  /** All Fact ids produced when concluded (includes `toFactId` plus siblings). */
  targets?: string[];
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
  /**
   * Budget grants and cutoffs, oldest first. Optional so callers holding a
   * graph from an older API or a partial fixture keep type-checking.
   */
  budgetEvents?: TaskBudgetEvent[];
}

// ---------------------------------------------------------------------------
// Graph events (spec §8.3)
// ---------------------------------------------------------------------------

export type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility & { sources?: string[] } }
  | {
      type: "possibility_concluded";
      possibility: Possibility & { sources?: string[]; targets?: string[] };
      fact: Fact;
      facts?: Fact[];
    }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_added"; goal: Goal }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "asset_updated"; asset: Asset }
  | { type: "task_status"; status: TaskStatus; taskId?: string }
  | { type: "task_run"; taskId: string; running: boolean; runInfo?: TaskRunInfo }
  | { type: "agent_updated"; agent: AgentRunSummary }
  | { type: "task_report_updated"; taskId: string; projectId: string; report: TaskReport }
  | { type: "scheduler_updated"; state: SchedulerState }
  | {
      type: "log";
      level: "info" | "warn" | "error";
      message: string;
      taskId?: string;
      projectId?: string;
    };

export type GraphEventListener = (event: GraphEvent) => void;

// ---------------------------------------------------------------------------
// Project Export / Import
// ---------------------------------------------------------------------------

export type ProjectExportFormat = "suisei-project-export";
export type ProjectExportVersion = 1;
export type ImportConflictStrategy = "copy" | "clone" | "replace" | "fail";

export interface ExportedSeenFact {
  agentKey: string;
  factId: string;
  seenAt: string;
}

export interface ExportedPossibility extends Possibility {
  sourceFactIds: string[];
  targetFactIds: string[];
}

export interface ExportedTaskData {
  task: Task;
  goals: Goal[];
  facts: Fact[];
  possibilities: ExportedPossibility[];
  branches: Branch[];
  refs: Ref[];
  reflog: Array<Omit<ReflogEntry, "id"> & { id?: number }>;
  agentRuns: AgentRunRecord[];
  seenFacts: ExportedSeenFact[];
  progressLog?: string;
}

export interface ProjectExportBundle {
  format: ProjectExportFormat;
  version: ProjectExportVersion;
  schemaVersion: number;
  exportedAt: string;
  options: {
    includeAgentRuns: boolean;
    includeSecrets: boolean;
    includeProgressLogs: boolean;
  };
  project: Project;
  assets: Asset[];
  tasks: ExportedTaskData[];
}

export interface ExportProjectOptions {
  /** Include `agent_runs` transcripts & `agent_seen_facts` (default: `true`). */
  includeAgentRuns?: boolean;
  /** Include sensitive `settings.platform.token` values (default: `false`). */
  includeSecrets?: boolean;
  /** Include per-task `progress.log` contents (default: `true`). */
  includeProgressLogs?: boolean;
}

export interface ImportProjectOptions {
  /**
   * How to handle existing ID/externalId collisions in the target DB:
   * - `"copy"` (default): preserve IDs if no collisions exist, otherwise remap
   *   all IDs into an independent imported copy.
   * - `"clone"`: always allocate fresh IDs as a separate copy.
   * - `"replace"`: overwrite an existing project with the same id (if idle).
   * - `"fail"`: reject with a conflict error on any collision.
   */
  onConflict?: ImportConflictStrategy;
  /** Optional title override for the imported project. */
  title?: string;
  /** Whether to import `agentRuns` & `seenFacts` if present (default: `true`). */
  includeAgentRuns?: boolean;
  /** Whether to retain `settings.platform.token` if present in bundle (default: `true`). */
  includeSecrets?: boolean;
  /** Whether to restore `progress.log` files if present (default: `true`). */
  includeProgressLogs?: boolean;
}

export interface ImportProjectResult {
  project: Project;
  remappedIds: boolean;
  replacedExisting: boolean;
  counts: {
    assets: number;
    tasks: number;
    goals: number;
    facts: number;
    possibilities: number;
    branches: number;
    refs: number;
    reflog: number;
    agentRuns: number;
    seenFacts: number;
    progressLogs: number;
  };
  warnings: string[];
}
