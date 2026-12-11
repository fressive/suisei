import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { isPositiveExplorationFact, type TaskStopReason } from "./orchestrator.ts";
import { newId, now } from "../ids.ts";
import type {
  AgentRunRecord,
  Fact,
  PossibilitySelectionMode,
  PossibilityWithSources,
  RuntimeSettings,
  TaskBudgetEventKind,
  TaskRunBudget,
  TaskRunPhase,
} from "../types.ts";
import type {
  TargetHealthCheckInput,
  TargetHealthCheckResult,
} from "../plugins/target-circuit-breaker.ts";
import {
  buildTaskSoftBudgetResetMeta,
  hasAttemptedPlatformHint,
  hasFetchedPlatformHint,
  measureTaskActiveElapsedMs,
  measureTaskCostUsage,
  measureTaskSoftCostUsage,
} from "../plugins/auto-hint.ts";
import {
  descriptionSimilarity,
  findHistoricalDuplicate,
  originFactIds,
  shouldSkipDuplicateAtDispatch,
  type SupervisorDecision,
} from "../supervisor/supervisor.ts";
import {
  isLlmApiError,
  isLlmAuthError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
  type LlmErrorKind,
} from "../agent/llm-errors.ts";
import { isTransientProviderError } from "./transient-errors.ts";
import type { BackgroundProcessSummary, BackgroundTaskCostRecord } from "../agent/background-process.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { computeCausalDifficulty, isAcceptedValidationFact } from "../metrics/causal-difficulty.ts";
import { buildTaskMetrics } from "../metrics/project-metrics.ts";
import { isConvergenceFailureReason } from "../metrics/task-metrics.ts";
import { resolvePossibilitySearchMode } from "../graph/possibility-cost.ts";
import { isBinaryCategory } from "./category.ts";
import { isBreakthroughFact } from "../agent/fact-tool.ts";
import {
  computeBreakthroughLineage,
  evaluateBreakthroughUnfreeze,
  filterPlannerFactsWithPruning,
  resolveFrozenScopeKey,
  shouldFreezeDeclarationByScopes,
} from "./breakthrough-pruning.ts";
import {
  resolveBreakthroughBonusSubagents,
  resolveDynamicTaskTimeBudgetMinutes,
  resolveInitialDynamicMaxSubagents,
  resolveRequeuedMaxSubagents,
  resolveRoundSubagentBudget,
} from "./dynamic-budget.ts";
import { inferExpectedFlagCount } from "./flag-candidates.ts";
import {
  collectRecoveryPlan,
  finalizeRecoveryEpoch,
  type RecoverAgentTaskResult,
  type RecoveryPlan,
} from "./edge-replay.ts";
import type { FactSummarizer, FactSummaryResult } from "./fact-summarizer.ts";
import { Orchestrator } from "./orchestrator.ts";
import {
  assessActualTaskDifficulty,
  resolveModelForDifficulty,
} from "./model-routing.ts";
import { LlmPlanner, resolvePlanDispatchIds, type Planner } from "./planner.ts";
import { rankOpenPossibilitiesByCost } from "./possibility-selector.ts";
import { compileRetryHandoffDigest } from "./retry-handoff.ts";
import { SupervisorRuntime } from "./supervisor-runtime.ts";
import type { WorkspaceManager } from "./workspace.ts";

/**
 * TaskRunner — drives the main agent loop for one Task (spec §4.1).
 *
 * Each round:
 *   1. read the graph
 *   2. plan (declare new Possibilities, pick what to dispatch)
 *   3. dispatch Subagents concurrently, bounded by the concurrency limits
 *   4. let the checker seal satisfied Goals
 *   5. stop when all Goals are satisfied, or the Task is stopped, or the
 *      round budget is exhausted
 */

export interface AutoHintCheckContext {
  taskId: string;
  round: number;
  runStartedAtMs: number;
  sessionPlannerIds: ReadonlySet<string>;
  signal?: AbortSignal;
}

export interface TaskRunnerOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  orchestrator: Orchestrator;
  planner?: Planner;
  /** Optional per-round Fact summarizer used to keep Planner prompts compact. */
  factSummarizer?: FactSummarizer;
  /** Runs the supervisor between rounds and as an in-round watchdog. */
  supervisor?: SupervisorRuntime;
  /** Optional callback evaluated per round and on watchdog ticks to auto-fetch platform hints when thresholds trigger. */
  maybeAutoFetchHint?: (ctx: AutoHintCheckContext) => Promise<unknown>;
  /** Optional target/container health check & circuit breaker evaluated before planning round >= 2. */
  checkTargetHealth?: (ctx: TargetHealthCheckInput) => Promise<TargetHealthCheckResult>;
  /** Resolve the soft active execution time budget in minutes for a Task (`0` = unlimited). */
  resolveSoftTimeBudgetMinutes?: (taskId: string) => number;
  /** Resolve the hard cumulative active execution time cap in minutes for a Task (`0` = unlimited). */
  resolveHardTimeBudgetMinutes?: (taskId: string) => number;
  /** Resolve soft USD cost budget for a Task (`0` = unlimited). */
  resolveSoftCostBudgetUsd?: (taskId: string) => number;
  /** Resolve hard cumulative USD cost cap for a Task (`0` = unlimited). */
  resolveHardCostBudgetUsd?: (taskId: string) => number;
  /** Resolve soft million-token (`M`) budget for a Task (`0` = unlimited). */
  resolveSoftTokenBudgetM?: (taskId: string) => number;
  /** Resolve hard cumulative million-token (`M`) cap for a Task (`0` = unlimited). */
  resolveHardTokenBudgetM?: (taskId: string) => number;
  /** Whether a Task exceeding its soft budget should rotate (true when queued+running > maxConcurrentTasks). */
  /** Can trigger soft budget rotation. */
  canTriggerSoftBudget?: (taskId: string) => boolean;
  /**
   * Optional mercy window (ms) granted to already in-flight Subagents when a task-level
   * soft time/cost budget expires: new dispatches halt while active Subagents get a bounded
   * grace period to finish & submit results before rotating (`default: 90_000`; `0` disables).
   */
  softBudgetMercyMs?: number;
  /** Maximum task-level soft-budget mercy renewals while positive progress arrives (`default: 2`; `<= 0` = unlimited). */
  softBudgetMercyMaxRenewals?: number;
  /**
   * Window (ms) in which sleeping Subagents may reach their next turn boundary before being
   * force-reclaimed. Their Pi sessions persist either way; this only decides whether the current
   * tool call is allowed to finish cleanly (`default: 90_000`; `0` = reclaim immediately).
   */
  softBudgetSleepGraceMs?: number;
  /** @deprecated Legacy alias for `resolveSoftTimeBudgetMinutes`. */
  resolveTimeBudgetMinutes?: (taskId: string) => number;
  /** @deprecated Legacy alias for `resolveHardCostBudgetUsd`. */
  resolveCostBudgetUsd?: (taskId: string) => number;
  /** @deprecated Legacy alias for `resolveHardTokenBudgetM`. */
  resolveTokenBudgetM?: (taskId: string) => number;
  /** Resolve open Possibility selection policy (`"llm"` or `"programmatic_cost"`) for a Task. */
  resolvePossibilitySelectionMode?: (taskId: string) => PossibilitySelectionMode;
  /** Default Possibility selection policy when resolver is omitted. */
  possibilitySelectionMode?: PossibilitySelectionMode;
  /** Resolve the active minutes threshold for automatic hint fetching (`0` = disabled). */
  resolveAutoHintAfterMinutes?: (taskId: string) => number;
  /** Task workspaces, used to surface recent `progress.log` context into the Planner. */
  workspaces?: WorkspaceManager;
  /** Optional custom `RecoverAgent` runner used when restarting container epochs. */
  recoverAgent?: (input: {
    taskId: string;
    plan: RecoveryPlan;
    round?: number;
    signal?: AbortSignal;
  }) => Promise<RecoverAgentTaskResult>;
  /** Interval (ms) for periodic supervisor watchdog checks while Subagents run. Set `<= 0` to disable. */
  watchdogIntervalMs?: number;
  /** Maximum total Subagents dispatched per Task run. */
  maxSubagents?: number;
  /** @deprecated Legacy alias for `maxSubagents`. */
  maxRounds?: number;
  /** Maximum concurrent in-flight Subagents per Task (sliding window concurrency cap). */
  maxDispatchPerRound?: number;
  /** Maximum concurrent in-flight Subagents configured for a single Task (`maxConcurrentPerTask`). */
  maxConcurrentPerTask?: number;
  /**
   * In `programmatic_cost` mode, wake Planner after this many settled Subagents since
   * the previous Planner call (`0` = automatic `2 × windowSize`).
   */
  plannerIntervalSubagents?: number;
  /**
   * Dynamically scale per-task Subagent concurrency (`1..maxDispatchPerRound`)
   * using live complexity & efficiency metrics. Defaults to `false` (fixed budget).
   */
  dynamicSubagentBudget?: boolean;
  /** Optional runtime settings reader used for tiered agent model routing by actual difficulty. */
  getRuntimeSettings?: () => Pick<
    RuntimeSettings,
    "agentModel" | "agentModelLow" | "agentModelMedium" | "agentModelHigh"
  >;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
  onProgress?: (progress: {
    round: number;
    subagentsDispatched: number;
    activeSubagents: number;
    maxSubagents: number;
    /** Live budget snapshot; omitted before the run starts enforcing budgets. */
    budget?: TaskRunBudget;
  }) => void;
  onAgentUpdate?: (run: AgentRunRecord) => void;
}

export interface TaskRunCallbacks {
  /** Maximum total Subagents dispatched in this run. */
  maxSubagents?: number;
  /** @deprecated Legacy alias for `maxSubagents`. */
  maxRounds?: number;
  /** Optional override for this run's soft active time budget in minutes (`0` = unlimited). */
  softTimeBudgetMinutes?: number;
  /** Optional override for this run's hard cumulative active time budget in minutes (`0` = unlimited). */
  hardTimeBudgetMinutes?: number;
  /** Optional override for this run's soft USD cost budget (`0` = unlimited). */
  softCostBudgetUsd?: number;
  /** Optional override for this run's hard cumulative USD cost budget (`0` = unlimited). */
  hardCostBudgetUsd?: number;
  /** Optional override for this run's soft million-token budget (`0` = unlimited). */
  softTokenBudgetM?: number;
  /** Optional override for this run's hard cumulative million-token budget (`0` = unlimited). */
  hardTokenBudgetM?: number;
  /** @deprecated Legacy alias for `softTimeBudgetMinutes`. */
  timeBudgetMinutes?: number;
  /** @deprecated Legacy alias for `hardCostBudgetUsd`. */
  costBudgetUsd?: number;
  /** @deprecated Legacy alias for `hardTokenBudgetM`. */
  tokenBudgetM?: number;
  /** Optional override for this run's Possibility selection mode (`"llm"` or `"programmatic_cost"`). */
  possibilitySelectionMode?: PossibilitySelectionMode;
  /**
   * Optional override for settled Subagents between Planner calls in `programmatic_cost`
   * mode (`0` = automatic `2 × windowSize`).
   */
  plannerIntervalSubagents?: number;
  /** Allow running even when the Task is already `finished` / `completed` (manual user control). */
  manualControl?: boolean;
  signal?: AbortSignal;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
  onProgress?: (progress: {
    round: number;
    subagentsDispatched: number;
    activeSubagents: number;
    maxSubagents: number;
    /** Live budget snapshot; omitted before the run starts enforcing budgets. */
    budget?: TaskRunBudget;
  }) => void;
}

export type TaskRunExitReason =
  | "completed"
  | "soft_time_budget"
  | "soft_cost_budget"
  | "hard_time_budget"
  | "hard_cost_budget"
  | "max_subagents"
  | "no_candidates"
  | "target_circuit_breaker"
  | "llm_deferred"
  | "stopped"
  | "aborted";

export interface RunSummary {
  taskId: string;
  /** Number of planning cycles executed. */
  rounds: number;
  /** Total Subagents dispatched during this run. */
  subagentsDispatched: number;
  /** Effective total Subagent limit for this run. */
  maxSubagents: number;
  completed: boolean;
  /** Explicit terminal classification explaining why this execution slice finished. */
  exitReason?: TaskRunExitReason;
  factsAdded: number;
  possibilitiesDeclared: number;
  goalsSatisfied: string[];
  /** Set when aborted/ended early due to exhausted consecutive LLM API retries or quota. */
  deferredReason?: string;
  /** Distinguishes provider quota exhaustion from generic transient retries. */
  deferredErrorKind?: "retry_exhausted" | "quota_exhausted";
  /** True when the run stopped specifically because it reached the `maxSubagents` ceiling with open goals. */
  maxSubagentsExhausted?: boolean;
  /** @deprecated Legacy mirror of `maxSubagentsExhausted`. */
  maxRoundsExhausted?: boolean;
  /** True when the run terminated because a soft budget was exceeded and rotated to queue. */
  softBudgetExhausted?: boolean;
  /** Which soft budget dimension triggered rotation (`"time"` or `"cost"`). */
  softBudgetKind?: "time" | "cost";
  /** Human-readable explanation when `softBudgetExhausted` is true. */
  softBudgetReason?: string;
  /** True when the run terminated because a hard cumulative budget cap was exceeded (`STOPPED`). */
  hardBudgetExhausted?: boolean;
  /** Which hard budget dimension triggered termination (`"time"` or `"cost"`). */
  hardBudgetKind?: "time" | "cost";
  /** Human-readable explanation when `hardBudgetExhausted` is true. */
  hardBudgetReason?: string;
  /** True when the run terminated because the Task reached its soft active time budget. */
  timeBudgetExhausted?: boolean;
  /** True when the run terminated because the Task reached its hard USD cost or token budget. */
  costBudgetExhausted?: boolean;
  /** Human-readable explanation when `costBudgetExhausted` is true. */
  costBudgetReason?: string;
}

export class TaskRunner {
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private options: TaskRunnerOptions;
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly activeBudgetChecks = new Map<string, Set<() => void>>();
  private readonly activePromises = new Set<Promise<RunSummary>>();

  constructor(options: TaskRunnerOptions) {
    this.options = { ...options };
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  updateOptions(
    patch: Partial<
      Pick<
        TaskRunnerOptions,
        | "maxSubagents"
        | "maxRounds"
        | "maxDispatchPerRound"
        | "maxConcurrentPerTask"
        | "plannerIntervalSubagents"
        | "dynamicSubagentBudget"
        | "possibilitySelectionMode"
        | "resolveSoftTimeBudgetMinutes"
        | "resolveHardTimeBudgetMinutes"
        | "resolveSoftCostBudgetUsd"
        | "resolveHardCostBudgetUsd"
        | "resolveSoftTokenBudgetM"
        | "resolveHardTokenBudgetM"
        | "canTriggerSoftBudget"
        | "resolveTimeBudgetMinutes"
        | "resolveCostBudgetUsd"
        | "resolveTokenBudgetM"
        | "resolvePossibilitySelectionMode"
        | "resolveAutoHintAfterMinutes"
        | "getRuntimeSettings"
      >
    >,
  ): void {
    this.options = { ...this.options, ...patch };
  }

  /**
   * Re-evaluate active budget thresholds immediately (for example when new tasks
   * enter the scheduler queue and push total queued+running tasks above `maxConcurrentTasks`).
   */
  recheckBudgets(taskId?: string): void {
    if (taskId) {
      const checks = this.activeBudgetChecks.get(taskId);
      if (!checks) return;
      for (const fn of Array.from(checks)) {
        fn();
      }
      return;
    }
    for (const checks of Array.from(this.activeBudgetChecks.values())) {
      for (const fn of Array.from(checks)) {
        fn();
      }
    }
  }

  /**
   * Signal every active `TaskRunner.run()` loop and its in-flight Subagents to
   * pause cleanly. Returns the number of run loops signalled.
   */
  stopAll(reason: "task_paused" | "task_stopped" = "task_paused"): number {
    let count = 0;
    for (const [taskId, controllers] of this.activeControllers) {
      for (const controller of controllers) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
          count += 1;
        }
      }
      this.options.orchestrator.stopTaskAgents(taskId, reason);
    }
    return count;
  }

  /** Wait for all currently tracked `run()` promises to settle. */
  async waitForAll(): Promise<void> {
    if (this.activePromises.size === 0) return;
    await Promise.allSettled(Array.from(this.activePromises));
  }

  async run(taskId: string, runOptions?: TaskRunCallbacks): Promise<RunSummary> {
    const controller = new AbortController();
    const externalSignal = runOptions?.signal;
    const onExternalAbort = (): void => {
      const reason = externalSignal?.reason === "task_stopped" ? "task_stopped" : "task_paused";
      controller.abort(reason);
      this.options.orchestrator.stopTaskAgents(taskId, reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason ?? "task_paused");
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let taskSet = this.activeControllers.get(taskId);
    if (!taskSet) {
      taskSet = new Set();
      this.activeControllers.set(taskId, taskSet);
    }
    taskSet.add(controller);

    const promise = this.executeRun(taskId, controller.signal, runOptions, controller);
    this.activePromises.add(promise);
    try {
      return await promise;
    } finally {
      this.activePromises.delete(promise);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      taskSet.delete(controller);
      if (taskSet.size === 0) {
        this.activeControllers.delete(taskId);
      }
    }
  }

  private async executeRun(
    taskId: string,
    signal: AbortSignal,
    runOptions: TaskRunCallbacks | undefined,
    runController: AbortController,
  ): Promise<RunSummary> {
    const { graph, orchestrator, planner } = this.options;
    const explicitLimit = runOptions?.maxSubagents ?? runOptions?.maxRounds;
    const baseMaxSubagents =
      explicitLimit ?? this.options.maxSubagents ?? this.options.maxRounds ?? 15;
    const initialTask = graph.getTask(taskId);
    const expectedFlags = initialTask
      ? inferExpectedFlagCount(
          graph.listGoals(taskId),
          graph.listFacts(taskId),
          initialTask.meta?.flagCount,
        )
      : 1;
    // Multi-flag and difficulty-aware total Subagent scaling: keep Run 1 strictly at
    // `initialMaxSubagents` (`>= 50% of ceiling`) so slow/underestimated easy tasks
    // release slots cleanly; escalate only when re-queued for a subsequent run.
    const manualControl = Boolean(runOptions?.manualControl);
    const maxSubagentsPlan = resolveInitialDynamicMaxSubagents({
      baseMaxSubagents,
      explicitMaxSubagents: explicitLimit,
      expectedFlags: expectedFlags ?? 1,
      meta: initialTask?.meta,
    });
    let maxSubagents = maxSubagentsPlan.initialMaxSubagents;
    let startupHasPriorRun = false;
    let startupPriorAgentFactCount = 0;
    let startupPriorCausal: ReturnType<typeof computeCausalDifficulty> | undefined;
    let startupPriorWasteRatio = 0;
    if (initialTask) {
      const priorFacts = graph.listFacts(taskId);
      const priorPossibilities = graph.listPossibilities(taskId);
      const priorAgentRuns = this.options.repos.agentRuns.listByTask(taskId);
      const priorAgentFacts = priorFacts.filter(
        (f) => f.path !== "__origin__" && f.origin === "agent",
      );
      startupHasPriorRun =
        priorAgentRuns.length > 0 || priorAgentFacts.length > 0 || priorPossibilities.length > 0;
      startupPriorAgentFactCount = priorAgentFacts.length;
      if (startupHasPriorRun) {
        startupPriorCausal = computeCausalDifficulty({
          task: initialTask,
          goals: graph.listGoals(taskId),
          facts: priorFacts,
          possibilities: priorPossibilities,
        });
        const priorMetrics = buildTaskMetrics(this.options.repos, taskId);
        startupPriorWasteRatio = priorMetrics?.costBreakdown.wasteRatio ?? 0;
      }
    }
    if (maxSubagentsPlan.enabled && initialTask) {
      if (startupHasPriorRun && startupPriorCausal) {
        const requeuedDecision = resolveRequeuedMaxSubagents({
          plan: maxSubagentsPlan,
          hasPriorRun: true,
          priorAgentFactCount: startupPriorAgentFactCount,
          priorCausal: startupPriorCausal,
        });
        if (requeuedDecision.escalated) {
          maxSubagents = requeuedDecision.maxSubagents;
          if (requeuedDecision.reason) {
            this.log("info", `task ${taskId} ${requeuedDecision.reason}`);
          }
        } else if (maxSubagents !== baseMaxSubagents) {
          this.log("info", `task ${taskId} ${maxSubagentsPlan.reason}`);
        }
      } else if (maxSubagents !== baseMaxSubagents) {
        this.log("info", `task ${taskId} ${maxSubagentsPlan.reason}`);
      }
    }
    const maxDispatch = this.options.maxDispatchPerRound ?? 3;
    const configuredWindowCap =
      this.options.maxConcurrentPerTask !== undefined &&
      Number.isFinite(this.options.maxConcurrentPerTask)
        ? Math.min(maxDispatch, Math.max(1, Math.floor(this.options.maxConcurrentPerTask)))
        : maxDispatch;
    const resolveSelectionMode = (): PossibilitySelectionMode =>
      runOptions?.possibilitySelectionMode ??
      this.options.resolvePossibilitySelectionMode?.(taskId) ??
      this.options.possibilitySelectionMode ??
      "llm";
    const emitPhase = (phase: TaskRunPhase, round: number, detail?: string): void => {
      this.options.onPhase?.(phase, round, detail);
      runOptions?.onPhase?.(phase, round, detail);
    };

    const supervisor =
      this.options.supervisor ??
      new SupervisorRuntime({
        graph,
        orchestrator,
        repos: this.options.repos,
        ...(this.options.onAgentUpdate ? { onAgentUpdate: this.options.onAgentUpdate } : {}),
        ...(this.options.log ? { log: this.options.log } : {}),
      });

    const runStartedAtMs = Date.now();
    const sessionPlannerIds = new Set<string>();
    const watchdogMs = this.options.watchdogIntervalMs ?? 20_000;
    let rounds = 0;
    let dispatchedSubagents = 0;
    let factsAdded = 0;
    let positiveFactsAdded = 0;
    let currentRunNewGoalsCount = 0;
    let currentRunBreakthroughsCount = 0;
    let lastHighValueProgressAtMs = 0;
    let lastPositiveFactAtMs = 0;
    const initiallySatisfiedGoalIds = new Set(
      graph
        .listGoals(taskId)
        .filter((g) => g.satisfied)
        .map((g) => g.id),
    );
    let possibilitiesDeclared = 0;
    const goalsSatisfied: string[] = [];
    let breakthroughBonusGranted = false;
    let breakthroughBonusCount = 0;
    const grantedBreakthroughFactIds = new Set<string>(
      initialTask?.meta?.breakthroughBonusFactIds ?? [],
    );
    let activeBreakthroughFocusFacts: Fact[] = [];
    const adjudicatedBreakthroughIds = new Set<string>(
      initialTask?.meta?.adjudicatedBreakthroughFactIds ?? [],
    );
    const exhaustedBreakthroughIds = new Set<string>(
      initialTask?.meta?.exhaustedBreakthroughFactIds ?? [],
    );
    const persistBreakthroughMeta = (): void => {
      if (!graph.getTask(taskId)) return;
      graph.updateTaskMeta(taskId, {
        breakthroughBonusFactIds: Array.from(grantedBreakthroughFactIds),
        adjudicatedBreakthroughFactIds: Array.from(adjudicatedBreakthroughIds),
        exhaustedBreakthroughFactIds: Array.from(exhaustedBreakthroughIds),
      });
    };
    const frozenScopes = new Map<string, string>();
    let plannerHasSeenCurrentBreakthrough = false;
    let consecutiveStalledBtRounds = 0;
    let lastBtPositiveMaxSeq = 0;
    let btSettledSinceProgress = 0;
    let lastBtStallCheckedRound = 0;
    let lastSupervisorDecision: SupervisorDecision | undefined;
    let hasPlannedOnce = false;
    let settledSinceLastPlanner = 0;
    let forcePlannerNextCycle = false;
    let lastPlannerFactSeq = 0;
    let recoveredContainerThisCycle = false;
    let deferredReason: string | undefined;
    let deferredErrorKind: "retry_exhausted" | "quota_exhausted" | undefined;
    const MAX_CONSECUTIVE_LLM_ERRORS = 3;
    let consecutiveLlmErrors = 0;
    let lastLlmErrorSource: "planner" | "subagent" | null = null;
    const recordLlmError = (input: {
      source: "planner" | "subagent";
      kind?: LlmErrorKind;
      retryExhausted?: boolean;
    }): {
      reachedThreshold: boolean;
      deferKind: "retry_exhausted" | "quota_exhausted";
    } => {
      lastLlmErrorSource = input.source;
      if (input.retryExhausted) {
        consecutiveLlmErrors = MAX_CONSECUTIVE_LLM_ERRORS;
      } else {
        consecutiveLlmErrors += 1;
      }
      return {
        reachedThreshold: consecutiveLlmErrors >= MAX_CONSECUTIVE_LLM_ERRORS,
        deferKind: input.kind === "quota_exhausted" ? "quota_exhausted" : "retry_exhausted",
      };
    };
    let stoppedOnNoCandidates = false;
    let noCandidatesRecoveryAttempted = false;
    let circuitBreakerTripped = false;
    let stopNewDispatches = false;
    let consecutivePlannerErrors = 0;
    let windowSettledRuns = 0;
    let windowEffectiveRuns = 0;
    let healthSettledRuns = 0;
    let healthEffectiveRuns = 0;
    let healthTimeoutRuns = 0;
    let healthNetworkOutages = 0;
    let healthFactCount = 0;
    let healthWindowStartFactSeq = 0;
    const settledRoundsForHealth = new Set<number>();
    let lastFactSummary: FactSummaryResult | undefined;
    let lastPlannerAgentId: string | undefined;
    let lastLoggedRoutedModelKey: string | undefined;
    let startupTaskLaunched = false;

    interface InFlightDispatch {
      id: string;
      possibilityId: string;
      round: number;
      settled: boolean;
      result?: Awaited<ReturnType<Orchestrator["dispatch"]>>;
      error?: unknown;
      donePromise: Promise<void>;
    }
    const inFlight = new Map<string, InFlightDispatch>();
    const settledQueue: InFlightDispatch[] = [];
    let notifySettled: (() => void) | null = null;

    /**
     * Snapshot the live time budget for the UI.
     *
     * Soft budget is what remains of this round's grant; hard budget is what
     * remains of the Task's cumulative ceiling. Both resolve to `null` when
     * unenforced so "no budget configured" never renders as "exhausted".
     */
    const snapshotBudget = (): TaskRunBudget => {
      const softMs = resolveSoftTimeBudgetMs();
      const hardMs = resolveHardTimeBudgetMs();
      const elapsedMs =
        hardMs > 0
          ? measureTaskActiveElapsedMs(this.options.repos, taskId, {
              currentRunStartedAtMs: runStartedAtMs,
              backgroundTasks: listBgCostRecords(),
            })
          : 0;
      const hardRemainingMs = hardMs > 0 ? Math.max(0, hardMs - elapsedMs) : null;
      let softRemainingMs: number | null = null;
      if (softMs > 0) {
        // A mercy renewal pushes the soft deadline past the original grant; the
        // deadline is the source of truth while the grace window is open.
        softRemainingMs =
          softBudgetMercyDeadlineMs > 0
            ? Math.max(0, softBudgetMercyDeadlineMs - Date.now())
            : Math.max(0, softMs - elapsedMs);
      }
      return {
        softBudgetMs: softMs > 0 ? softMs : null,
        remainingSoftMs: softBudgetExhausted ? 0 : softRemainingMs,
        hardBudgetMs: hardMs > 0 ? hardMs : null,
        remainingHardMs: hardBudgetExhausted ? 0 : hardRemainingMs,
        elapsedMs,
      };
    };

    const emitProgress = (): void => {
      const progress = {
        round: rounds,
        subagentsDispatched: dispatchedSubagents,
        activeSubagents: inFlight.size,
        maxSubagents,
        budget: snapshotBudget(),
      };
      this.options.onProgress?.(progress);
      runOptions?.onProgress?.(progress);
    };

    // `emitProgress` fires on dispatch and settlement, so a long-running
    // Subagent would freeze the countdown between ticks. A cheap heartbeat keeps
    // the displayed remaining budget moving while work is in flight.
    let budgetHeartbeatTimer: NodeJS.Timeout | undefined;
    const startBudgetHeartbeat = (): void => {
      if (budgetHeartbeatTimer) return;
      budgetHeartbeatTimer = setInterval(() => {
        if (inFlight.size === 0 || softBudgetExhausted || hardBudgetExhausted) return;
        emitProgress();
      }, 10_000);
      budgetHeartbeatTimer.unref?.();
    };
    const stopBudgetHeartbeat = (): void => {
      if (!budgetHeartbeatTimer) return;
      clearInterval(budgetHeartbeatTimer);
      budgetHeartbeatTimer = undefined;
    };

    // Track auto-hint checks across the entire `executeRun` session (planning,
    // summarizing, supervising, and dispatching) instead of only during dispatch,
    // serializing concurrent ticks and boundary checks through one promise.
    let activeAutoHintPromise: Promise<void> | null = null;
    const triggerAutoHintCheck = async (
      round: number,
      source: "check" | "watchdog",
    ): Promise<void> => {
      if (!this.options.maybeAutoFetchHint || this.isHalted(taskId, signal, manualControl)) {
        return;
      }
      if (activeAutoHintPromise) {
        await activeAutoHintPromise;
        return;
      }
      const checkPromise = this.options
        .maybeAutoFetchHint({
          taskId,
          round,
          runStartedAtMs,
          sessionPlannerIds,
          signal,
        })
        .then(() => undefined)
        .catch((err) => {
          const label = source === "watchdog" ? "auto-hint watchdog failed" : "auto-hint check failed";
          this.log(
            "warn",
            `${label}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          if (activeAutoHintPromise === checkPromise) {
            activeAutoHintPromise = null;
          }
        });
      activeAutoHintPromise = checkPromise;
      await checkPromise;
    };

    let hintWatchdogTimer: NodeJS.Timeout | undefined;
    let autoHintDeadlineTimer: NodeJS.Timeout | undefined;
    const stopAutoHintDeadlineTimer = (): void => {
      if (autoHintDeadlineTimer) {
        clearTimeout(autoHintDeadlineTimer);
        autoHintDeadlineTimer = undefined;
      }
    };
    const stopHintWatchdog = (): void => {
      if (hintWatchdogTimer) {
        clearInterval(hintWatchdogTimer);
        hintWatchdogTimer = undefined;
      }
      stopAutoHintDeadlineTimer();
    };

    const listBgCostRecords = (): BackgroundTaskCostRecord[] => {
      const fn = (
        orchestrator as {
          listBackgroundTasksForCost?: (id: string) => BackgroundTaskCostRecord[];
        }
      ).listBackgroundTasksForCost;
      return typeof fn === "function" ? fn.call(orchestrator, taskId) : [];
    };
    const listBgPromptTasks = (): BackgroundProcessSummary[] => {
      const fn = (
        orchestrator as {
          listBackgroundTasks?: (id: string) => BackgroundProcessSummary[];
        }
      ).listBackgroundTasks;
      return typeof fn === "function"
        ? fn
            .call(orchestrator, taskId)
            .filter((proc) => proc.alive || proc.status === "completed" || proc.status === "failed")
            .slice(0, 10)
        : [];
    };

    const enforceSoftTimeBudget =
      !manualControl ||
      runOptions?.softTimeBudgetMinutes !== undefined ||
      runOptions?.timeBudgetMinutes !== undefined;
    const enforceHardTimeBudget = !manualControl || runOptions?.hardTimeBudgetMinutes !== undefined;
    const enforceTimeBudget = enforceSoftTimeBudget || enforceHardTimeBudget;

    const enforceSoftCostBudget =
      !manualControl ||
      runOptions?.softCostBudgetUsd !== undefined ||
      runOptions?.softTokenBudgetM !== undefined;
    const enforceHardCostBudget =
      !manualControl ||
      runOptions?.hardCostBudgetUsd !== undefined ||
      runOptions?.hardTokenBudgetM !== undefined ||
      runOptions?.costBudgetUsd !== undefined ||
      runOptions?.tokenBudgetM !== undefined;
    const enforceCostBudget = enforceSoftCostBudget || enforceHardCostBudget;

    let softBudgetExhausted = false;
    let softBudgetKind: "time" | "cost" | undefined;
    let softBudgetReason: string | undefined;
    let hardBudgetExhausted = false;
    let hardBudgetKind: "time" | "cost" | undefined;
    let hardBudgetReason: string | undefined;

    const DEFAULT_SOFT_BUDGET_MERCY_MS = 90_000;
    const DEFAULT_SOFT_BUDGET_MERCY_MAX_RENEWALS = 2;
    let softBudgetMercyActive = false;
    let softBudgetMercyTriggered = false;
    let softBudgetMercyDeadlineMs = 0;
    let softBudgetMercyKind: "time" | "cost" | undefined;
    let softBudgetMercyReason: string | undefined;
    let softBudgetMercyTimer: NodeJS.Timeout | undefined;

    let timeBudgetTimer: NodeJS.Timeout | undefined;
    let cachedBaseSoftBudgetRaw: number | undefined;
    let cachedScaledSoftBudgetMs = 0;
    let graceExtensionApplied = false;
    let graceExtraMs = 0;
    let loggedSoftTimeSuppressed = false;
    let loggedSoftCostSuppressed = false;

    const canTriggerSoft = (): boolean =>
      this.options.canTriggerSoftBudget ? this.options.canTriggerSoftBudget(taskId) : true;

    const isTaskTerminalOrSatisfied = (): boolean => {
      const current = graph.getTask(taskId);
      return (
        !current ||
        current.status === "completed" ||
        current.status === "finished" ||
        (!manualControl && orchestrator.openGoals(taskId).length === 0)
      );
    };

    const stopTimeBudgetTimer = (): void => {
      if (timeBudgetTimer) {
        clearTimeout(timeBudgetTimer);
        timeBudgetTimer = undefined;
      }
    };
    const clearSoftBudgetMercyTimer = (): void => {
      if (softBudgetMercyTimer) {
        clearTimeout(softBudgetMercyTimer);
        softBudgetMercyTimer = undefined;
      }
    };
    const resolveSoftTimeBudgetMs = (): number => {
      if (!enforceSoftTimeBudget) return 0;
      const explicitSoft = runOptions?.softTimeBudgetMinutes ?? runOptions?.timeBudgetMinutes;
      const raw =
        explicitSoft ??
        this.options.resolveSoftTimeBudgetMinutes?.(taskId) ??
        this.options.resolveTimeBudgetMinutes?.(taskId) ??
        0;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        cachedBaseSoftBudgetRaw = 0;
        cachedScaledSoftBudgetMs = 0;
        return 0;
      }
      if (cachedBaseSoftBudgetRaw !== raw) {
        cachedBaseSoftBudgetRaw = raw;
        if (explicitSoft !== undefined) {
          cachedScaledSoftBudgetMs = Math.round(raw * 60_000);
        } else {
          const scheduleRound = Math.max(
            0,
            Math.floor(graph.getTask(taskId)?.meta?.scheduleRound ?? 0),
          );
          const budgetPlan = resolveDynamicTaskTimeBudgetMinutes({
            baseMinutes: raw,
            expectedFlags: expectedFlags ?? 1,
            scheduleRound,
            hasPriorRun: startupHasPriorRun,
            ...(startupPriorCausal ? { priorCausal: startupPriorCausal } : {}),
            priorWasteRatio: startupPriorWasteRatio,
            priorAgentFactCount: startupPriorAgentFactCount,
          });
          cachedScaledSoftBudgetMs = Math.round(budgetPlan.minutes * 60_000);
          if (budgetPlan.scaled && budgetPlan.reason) {
            this.log("info", `task ${taskId}: ${budgetPlan.reason}`);
          }
        }
      }
      return cachedScaledSoftBudgetMs + graceExtraMs;
    };
    const resolveHardTimeBudgetMs = (): number => {
      if (!enforceHardTimeBudget) return 0;
      const raw =
        runOptions?.hardTimeBudgetMinutes ?? this.options.resolveHardTimeBudgetMinutes?.(taskId) ?? 0;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        return 0;
      }
      return Math.round(raw * 60_000);
    };
    const computeRemainingBudgetMs = (): number | undefined => {
      // Only hard cumulative budgets impose a strict per-Subagent ceiling; soft rotation
      // clocks must never truncate healthy Subagents mid-dispatch (they govern dispatch
      // admission & velocity-checked Mercy drain instead).
      const hardBudgetMs = resolveHardTimeBudgetMs();
      if (hardBudgetMs <= 0) return undefined;
      const cumulativeElapsedMs = measureTaskActiveElapsedMs(this.options.repos, taskId, {
        currentRunStartedAtMs: runStartedAtMs,
        backgroundTasks: listBgCostRecords(),
      });
      return Math.max(1_000, hardBudgetMs - cumulativeElapsedMs);
    };
      const hardRemainingTimeMs = (): number | undefined => {
        const hardMs = resolveHardTimeBudgetMs();
        if (hardMs <= 0) return undefined;
        const elapsed = measureTaskActiveElapsedMs(this.options.repos, taskId, {
          currentRunStartedAtMs: runStartedAtMs,
          backgroundTasks: listBgCostRecords(),
        });
        return hardMs - elapsed;
      };
      /**
       * Record a task-level budget grant or cutoff on the timeline.
       *
       * Budget decisions previously existed only as log lines, so a finished
       * run could not answer "how much time was left when this was decided" or
       * "what justified the extension". Never throws: this is audit data and
       * must not disturb the budget enforcement that produced it.
       */
      const recordBudgetEvent = (input: {
        kind: TaskBudgetEventKind;
        grantedMs: number;
        remainingSoftMs: number | null;
        remainingHardMs: number | null;
        reason: string;
      }): void => {
        try {
          const round = (v: number | null): number | null =>
            v === null || !Number.isFinite(v) ? null : Math.round(v);
          this.options.repos.taskBudgetEvents.insert({
            id: newId("budget"),
            taskId,
            kind: input.kind,
            grantedMs: Math.max(0, Math.round(input.grantedMs)),
            remainingSoftMs: round(input.remainingSoftMs),
            remainingHardMs: round(input.remainingHardMs),
            reason: input.reason,
            agentKey: null,
            createdAt: now(),
          });
        } catch {
          /* audit data only */
        }
      };
      const finalizeSoftBudgetStop = (kind: "time" | "cost", reasonText: string): void => {
        softBudgetExhausted = true;
        softBudgetKind = kind;
        softBudgetReason = reasonText;
        softBudgetMercyActive = false;
        clearSoftBudgetMercyTimer();
        stopTimeBudgetTimer();
        stopHintWatchdog();
        const stopReason: TaskStopReason =
          kind === "cost" ? "task_soft_cost_budget_exhausted" : "task_time_budget_exhausted";
        this.log(
          "warn",
          kind === "cost"
            ? `task ${taskId} 已达到任务软 Cost/Token 预算 (${reasonText})，结束本轮占用并转为 active 移至队尾`
            : `task ${taskId} 已达到任务时间预算（软预算: ${reasonText}），结束本轮占用并转为 active 移至队尾`,
        );
        recordBudgetEvent({
          kind: "soft_budget_exhausted",
          grantedMs: 0,
          remainingSoftMs: 0,
          remainingHardMs: hardRemainingTimeMs() ?? null,
          reason: `软${kind === "cost" ? "费用/Token" : "时间"}预算耗尽：${reasonText}；Mercy 宽限期内未再产生新进展，不再续期`,
        });
        // Sleep the in-flight Subagents instead of aborting them: each one finishes its current
        // tool call, persists its Pi session, and is resumed verbatim when this Task is dispatched
        // again. Aborting here discarded minutes of work and forced the branch to restart from zero.
        const sleeping = orchestrator.sleepTaskAgents?.(taskId, reasonText);
        if (sleeping && sleeping.notified > 0) {
          this.log(
            "info",
            `task ${taskId}: ${sleeping.notified} 个在途 Subagent 将在当前工具调用完成后休眠，会话保留供下次调度续接`,
          );
        }
        // Give sleeping agents a bounded window to reach their next turn boundary. Agents that do
        // not comply in time are still reclaimed so the slot is not held forever.
        const sleepGraceMs = Math.max(0, Math.floor(this.options.softBudgetSleepGraceMs ?? 90_000));
        if (sleeping && sleeping.notified > 0 && sleepGraceMs > 0) {
          const sleepTimer = setTimeout(() => {
            orchestrator.stopTaskAgents(taskId, stopReason);
            runController.abort(stopReason);
          }, sleepGraceMs);
          sleepTimer.unref?.();
          return;
        }
        orchestrator.stopTaskAgents(taskId, stopReason);
        runController.abort(stopReason);
      };
      const triggerSoftBudgetWithMercy = (
        kind: "time" | "cost",
        reasonText: string,
        hardRemainingMs?: number,
      ): boolean => {
        if (softBudgetExhausted || hardBudgetExhausted || signal.aborted) return true;
        if (softBudgetMercyActive) {
          if (Date.now() >= softBudgetMercyDeadlineMs) {
            finalizeSoftBudgetStop(softBudgetMercyKind ?? kind, softBudgetMercyReason ?? reasonText);
            return true;
          }
          return false;
        }
        if (!softBudgetMercyTriggered && inFlight.size > 0) {
          const configuredMercy = this.options.softBudgetMercyMs;
          let requestedMercyMs = 0;
          if (configuredMercy !== undefined) {
            requestedMercyMs = Math.max(0, Math.floor(configuredMercy));
          } else if (kind === "time") {
            if (cachedScaledSoftBudgetMs >= 5_000) {
              requestedMercyMs = Math.min(
                DEFAULT_SOFT_BUDGET_MERCY_MS,
                Math.max(20_000, Math.round(cachedScaledSoftBudgetMs * 0.25)),
              );
            } else if (orchestrator.hasActiveSubagentActivity?.(taskId)) {
              requestedMercyMs = 30_000;
            }
          } else {
            requestedMercyMs = Math.min(DEFAULT_SOFT_BUDGET_MERCY_MS, 60_000);
          }
          const hardRem = hardRemainingMs ?? hardRemainingTimeMs();
          if (hardRem !== undefined && Number.isFinite(hardRem)) {
            requestedMercyMs = Math.min(requestedMercyMs, Math.max(0, Math.floor(hardRem - 500)));
          }
          if (requestedMercyMs > 0) {
            softBudgetMercyTriggered = true;
            softBudgetMercyActive = true;
            softBudgetMercyKind = kind;
            softBudgetMercyReason = reasonText;
            softBudgetMercyDeadlineMs = Date.now() + requestedMercyMs;
            stopNewDispatches = true;
            stopHintWatchdog();
            const mercySec = Math.max(1, Math.round(requestedMercyMs / 1000));
            const mercyReason: TaskStopReason =
              kind === "cost" ? "task_soft_cost_budget_exhausted" : "task_time_budget_exhausted";
            this.log(
              "info",
              `task ${taskId} 已达到软${kind === "cost" ? "费用/Token " : "时间"}预算 (${reasonText})，停止新派发并为在途 ${inFlight.size} 个 Subagent 开启 ${mercySec}s Mercy Timeout 宽限`,
            );
            orchestrator.notifyTaskAgentsMercy?.(taskId, mercyReason, requestedMercyMs);
            clearSoftBudgetMercyTimer();
            const countPositiveFacts = (): number =>
              graph.listFacts(taskId).filter((f) => isPositiveExplorationFact(f)).length;
            let mercyFactsSnapshot = countPositiveFacts();
            let mercyGoalsSnapshot = goalsSatisfied.length;
            let mercyRenewals = 0;
            const configuredMaxMercyRenewals = this.options.softBudgetMercyMaxRenewals;
            const maxMercyRenewals =
              configuredMaxMercyRenewals === undefined
                ? DEFAULT_SOFT_BUDGET_MERCY_MAX_RENEWALS
                : configuredMaxMercyRenewals > 0 && Number.isFinite(configuredMaxMercyRenewals)
                  ? Math.floor(configuredMaxMercyRenewals)
                  : 0;
            const armSoftMercyTimer = (waitMs: number): void => {
              softBudgetMercyTimer = setTimeout(() => {
                softBudgetMercyTimer = undefined;
                if (softBudgetExhausted || hardBudgetExhausted || signal.aborted) return;
                if (inFlight.size === 0 || isTaskTerminalOrSatisfied()) return;
                const curFactsCount = countPositiveFacts();
                const deltaFacts = Math.max(0, curFactsCount - mercyFactsSnapshot);
                const deltaGoals = Math.max(0, goalsSatisfied.length - mercyGoalsSnapshot);
                const hardRemNow = hardRemainingTimeMs();
                const hardAllowsRenewal =
                  hardRemNow === undefined || (Number.isFinite(hardRemNow) && hardRemNow > 1_000);
                const renewalCapAllows = maxMercyRenewals === 0 || mercyRenewals < maxMercyRenewals;
                if ((deltaFacts > 0 || deltaGoals > 0) && hardAllowsRenewal && renewalCapAllows) {
                  let renewMs = requestedMercyMs;
                  if (hardRemNow !== undefined && Number.isFinite(hardRemNow)) {
                    renewMs = Math.min(renewMs, Math.max(0, Math.floor(hardRemNow - 500)));
                  }
                  if (renewMs > 0) {
                    mercyRenewals += 1;
                    mercyFactsSnapshot = curFactsCount;
                    mercyGoalsSnapshot = goalsSatisfied.length;
                    softBudgetMercyDeadlineMs = Date.now() + renewMs;
                    const renewSec = Math.max(1, Math.round(renewMs / 1000));
                    this.log(
                      "info",
                      `task ${taskId} 软预算 Mercy 租约检测到新进展 (+${deltaFacts} Facts, +${deltaGoals} Goals)，自动续期 #${mercyRenewals} (+${renewSec}s)`,
                    );
                    recordBudgetEvent({
                      kind: "soft_mercy_renew",
                      grantedMs: renewMs,
                      remainingSoftMs: 0,
                      remainingHardMs: hardRemNow ?? null,
                      reason: `软预算已用尽，但宽限期内检测到新进展（+${deltaFacts} 条正向 Fact，+${deltaGoals} 个 Goal 封口），第 ${mercyRenewals} 次续期`,
                    });
                    armSoftMercyTimer(renewMs);
                    return;
                  }
                }
                const waitSec = Math.max(1, Math.round(waitMs / 1000));
                this.log(
                  "warn",
                  `task ${taskId} 软预算 Mercy Timeout (${waitSec}s) 到期且无新增进展，强制回收仍在途的 ${inFlight.size} 个 Subagent`,
                );
                finalizeSoftBudgetStop(kind, reasonText);
              }, waitMs);
              softBudgetMercyTimer.unref?.();
            };
            armSoftMercyTimer(requestedMercyMs);
            const waiter = notifySettled;
            notifySettled = null;
            waiter?.();
            return false;
          }
        }
        finalizeSoftBudgetStop(kind, reasonText);
        return true;
      };
      const syncTimeBudget = (): boolean => {
      if (softBudgetExhausted || hardBudgetExhausted) return true;
      if (!enforceTimeBudget || signal.aborted) {
        stopTimeBudgetTimer();
        return false;
      }

      const hardBudgetMs = resolveHardTimeBudgetMs();
      const softBudgetMs = resolveSoftTimeBudgetMs();
      if (hardBudgetMs <= 0 && softBudgetMs <= 0) {
        stopTimeBudgetTimer();
        return false;
      }

      const bg = listBgCostRecords();
      let nextHardRemainingMs: number | undefined;
      if (hardBudgetMs > 0) {
        const cumulativeElapsedMs = measureTaskActiveElapsedMs(this.options.repos, taskId, {
          currentRunStartedAtMs: runStartedAtMs,
          backgroundTasks: bg,
        });
        const hardRemainingMs = hardBudgetMs - cumulativeElapsedMs;
        if (hardRemainingMs <= 0) {
          if (isTaskTerminalOrSatisfied()) {
            stopTimeBudgetTimer();
            return false;
          }
          hardBudgetExhausted = true;
          hardBudgetKind = "time";
          hardBudgetReason = `时间 ${(cumulativeElapsedMs / 60_000).toFixed(2)}m / ${(hardBudgetMs / 60_000).toFixed(2)}m`;
          softBudgetMercyActive = false;
          clearSoftBudgetMercyTimer();
          stopTimeBudgetTimer();
          stopHintWatchdog();
          this.log(
            "warn",
            `task ${taskId} 已达到任务时间预算（硬时间预算: ${(cumulativeElapsedMs / 60_000).toFixed(2)}/${(hardBudgetMs / 60_000).toFixed(2)} 分钟），强制中止并停止任务`,
          );
          recordBudgetEvent({
            kind: "hard_budget_exhausted",
            grantedMs: 0,
            remainingSoftMs: 0,
            remainingHardMs: 0,
            reason: `硬时间预算耗尽：已用 ${(cumulativeElapsedMs / 60_000).toFixed(2)}m / 上限 ${(hardBudgetMs / 60_000).toFixed(2)}m，不可续期`,
          });
          orchestrator.stopTaskAgents(taskId, "task_hard_time_budget_exhausted");
          runController.abort("task_hard_time_budget_exhausted");
          return true;
        }
        nextHardRemainingMs = hardRemainingMs;
      }

      let nextSoftRemainingMs: number | undefined;
      if (softBudgetMs > 0 && !softBudgetMercyActive) {
        const currentTaskForBudget = graph.getTask(taskId);
        const resetAtMsRaw = currentTaskForBudget?.meta?.timeBudgetResetAt
          ? Date.parse(currentTaskForBudget.meta.timeBudgetResetAt)
          : Number.NaN;
        const budgetSinceMs = Number.isFinite(resetAtMsRaw) ? resetAtMsRaw : undefined;
        const softElapsedMs = measureTaskActiveElapsedMs(this.options.repos, taskId, {
          currentRunStartedAtMs: runStartedAtMs,
          backgroundTasks: bg,
          ...(budgetSinceMs !== undefined ? { sinceMs: budgetSinceMs } : {}),
        });
        let softRemainingMs = softBudgetMs - softElapsedMs;
        if (softRemainingMs <= 0) {
          if (isTaskTerminalOrSatisfied()) {
            stopTimeBudgetTimer();
            return false;
          }
          if (canTriggerSoft()) {
            const current = currentTaskForBudget!;
            // Grant a single bounded (+0.5x, capped at 10m) momentum grace extension
            // ONLY when THIS run achieved recent high-value progress (new Goal sealed,
            // breakthrough Fact, or recent non-stalled deep chain expansion), never on
            // stale prior-round partial flags with zero progress in the current slice.
            if (cachedScaledSoftBudgetMs >= 60_000 && !graceExtensionApplied && !manualControl) {
              for (const g of graph.listGoals(taskId)) {
                if (
                  g.satisfied &&
                  !initiallySatisfiedGoalIds.has(g.id) &&
                  !goalsSatisfied.includes(g.id)
                ) {
                  currentRunNewGoalsCount += 1;
                  lastHighValueProgressAtMs = Date.now();
                  goalsSatisfied.push(g.id);
                }
              }
              const allFactsNow = graph.listFacts(taskId);
              const allPossNow = graph.listPossibilities(taskId);
              const causalNow = computeCausalDifficulty({
                task: current,
                goals: graph.listGoals(taskId),
                facts: allFactsNow,
                possibilities: allPossNow,
              });
              const liveMetricsNow = buildTaskMetrics(this.options.repos, taskId);
              const wasteRatioNow = liveMetricsNow?.costBreakdown.wasteRatio ?? 0;
              const recentProgressWindowMs = Math.min(
                10 * 60_000,
                Math.max(60_000, Math.round(cachedScaledSoftBudgetMs * 0.65)),
              );
              const nowCheckMs = Date.now();
              const hasRecentHighValue =
                lastHighValueProgressAtMs > 0 &&
                nowCheckMs - lastHighValueProgressAtMs <= recentProgressWindowMs;
              const hasRecentPositive =
                lastPositiveFactAtMs > 0 &&
                nowCheckMs - lastPositiveFactAtMs <= recentProgressWindowMs;
              const partialFlagProgress =
                (currentRunNewGoalsCount > 0 || (hasRecentHighValue && currentRunBreakthroughsCount > 0)) &&
                causalNow.acceptedFlagCount > 0 &&
                causalNow.acceptedFlagCount < causalNow.expectedFlagCount;
              const deepProgress =
                (hasRecentHighValue || hasRecentPositive) &&
                causalNow.currentMaxCausalDepth >= 3 &&
                positiveFactsAdded > 0 &&
                wasteRatioNow < 0.55;
              if (partialFlagProgress || deepProgress) {
                graceExtensionApplied = true;
                // High-progress one-time bounded extension (+0.5x of slice budget, max 10m, non-stacking).
                graceExtraMs = Math.min(
                  10 * 60_000,
                  Math.max(60_000, Math.round(cachedScaledSoftBudgetMs * 0.5)),
                );
                const graceMin = (graceExtraMs / 60_000).toFixed(1);
                this.log(
                  "info",
                  `task ${taskId}: 检测到本轮近期高价值进展/在途 DFS，触发一次性软时间顺延 +${graceMin} 分钟（0.5×，封顶 10 分钟，不叠加）`,
                );
                softRemainingMs += graceExtraMs;
              }
            }
            if (softRemainingMs <= 0) {
              const reasonText = `${(softElapsedMs / 60_000).toFixed(2)}m / ${(softBudgetMs / 60_000).toFixed(2)}m`;
              if (triggerSoftBudgetWithMercy("time", `时间 ${reasonText}`, nextHardRemainingMs)) {
                return true;
              }
            }
          } else if (!loggedSoftTimeSuppressed) {
            loggedSoftTimeSuppressed = true;
            this.log(
              "info",
              `task ${taskId} 已达到软时间预算 (${(softElapsedMs / 60_000).toFixed(2)}/${(softBudgetMs / 60_000).toFixed(2)} 分钟)，但当前排队与运行任务数 <= 最大并行任务数，暂不重排继续执行`,
            );
          }
        }
        if (softRemainingMs > 0) {
          nextSoftRemainingMs = softRemainingMs;
        }
      }

      const nextWakeMs = Math.min(
        nextHardRemainingMs ?? Number.POSITIVE_INFINITY,
        nextSoftRemainingMs ?? Number.POSITIVE_INFINITY,
      );
      stopTimeBudgetTimer();
      if (Number.isFinite(nextWakeMs) && nextWakeMs > 0) {
        timeBudgetTimer = setTimeout(() => {
          syncTimeBudget();
        }, Math.min(nextWakeMs, 0x7fffffff));
      }
      return false;
    };

    const resolveHardCostLimits = (): { costUsd: number; tokenM: number } => {
      if (!enforceHardCostBudget) return { costUsd: 0, tokenM: 0 };
      const rawUsd =
        runOptions?.hardCostBudgetUsd ??
        runOptions?.costBudgetUsd ??
        this.options.resolveHardCostBudgetUsd?.(taskId) ??
        this.options.resolveCostBudgetUsd?.(taskId) ??
        0;
      const rawTokenM =
        runOptions?.hardTokenBudgetM ??
        runOptions?.tokenBudgetM ??
        this.options.resolveHardTokenBudgetM?.(taskId) ??
        this.options.resolveTokenBudgetM?.(taskId) ??
        0;
      return {
        costUsd: typeof rawUsd === "number" && Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0,
        tokenM:
          typeof rawTokenM === "number" && Number.isFinite(rawTokenM) && rawTokenM > 0
            ? rawTokenM
            : 0,
      };
    };
    const resolveSoftCostLimits = (): { costUsd: number; tokenM: number } => {
      if (!enforceSoftCostBudget) return { costUsd: 0, tokenM: 0 };
      const rawUsd =
        runOptions?.softCostBudgetUsd ?? this.options.resolveSoftCostBudgetUsd?.(taskId) ?? 0;
      const rawTokenM =
        runOptions?.softTokenBudgetM ?? this.options.resolveSoftTokenBudgetM?.(taskId) ?? 0;
      return {
        costUsd: typeof rawUsd === "number" && Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0,
        tokenM:
          typeof rawTokenM === "number" && Number.isFinite(rawTokenM) && rawTokenM > 0
            ? rawTokenM
            : 0,
      };
    };
    const syncCostBudget = (): boolean => {
      if (softBudgetExhausted || hardBudgetExhausted) return true;
      if (!enforceCostBudget || signal.aborted) return false;
      const hardLimits = resolveHardCostLimits();
      const softLimits = resolveSoftCostLimits();
      if (
        hardLimits.costUsd <= 0 &&
        hardLimits.tokenM <= 0 &&
        softLimits.costUsd <= 0 &&
        softLimits.tokenM <= 0
      ) {
        return false;
      }

      const bg = listBgCostRecords();
      const currentTaskForCost = graph.getTask(taskId);
      const softUsage = measureTaskSoftCostUsage(
        this.options.repos,
        taskId,
        currentTaskForCost?.meta,
        { backgroundTasks: bg },
      );
      const usage = softUsage.cumulative;

      // Hard cost/token caps always take precedence over soft rotation and stop the task.
      const hitHardUsd = hardLimits.costUsd > 0 && usage.totalCostUsd >= hardLimits.costUsd;
      const hitHardToken = hardLimits.tokenM > 0 && usage.totalTokensM >= hardLimits.tokenM;
      if (hitHardUsd || hitHardToken) {
        if (isTaskTerminalOrSatisfied()) {
          return false;
        }
        hardBudgetExhausted = true;
        hardBudgetKind = "cost";
        const reasons: string[] = [];
        if (hitHardUsd) {
          reasons.push(`USD $${usage.totalCostUsd.toFixed(4)} / $${hardLimits.costUsd.toFixed(4)}`);
        }
        if (hitHardToken) {
          reasons.push(`Token ${usage.totalTokensM.toFixed(3)}M / ${hardLimits.tokenM.toFixed(3)}M`);
        }
        hardBudgetReason = reasons.join(", ");
        softBudgetMercyActive = false;
        clearSoftBudgetMercyTimer();
        stopTimeBudgetTimer();
        stopHintWatchdog();
        this.log(
          "warn",
          `task ${taskId} 已达到任务硬 Cost/Token 预算上限 (${hardBudgetReason})，安全中止并停止任务`,
        );
        orchestrator.stopTaskAgents(taskId, "task_cost_budget_exhausted");
        runController.abort("task_cost_budget_exhausted");
        return true;
      }

      // Soft cost/token limits rotate to ACTIVE + requeue when queue pressure exceeds maxConcurrentTasks.
      const hitSoftUsd = softLimits.costUsd > 0 && softUsage.softCostUsd >= softLimits.costUsd;
      const hitSoftToken = softLimits.tokenM > 0 && softUsage.softTokensM >= softLimits.tokenM;
      if (hitSoftUsd || hitSoftToken) {
        if (isTaskTerminalOrSatisfied()) {
          return false;
        }
        const reasons: string[] = [];
        if (hitSoftUsd) {
          reasons.push(`USD $${softUsage.softCostUsd.toFixed(4)} / $${softLimits.costUsd.toFixed(4)}`);
        }
        if (hitSoftToken) {
          reasons.push(`Token ${softUsage.softTokensM.toFixed(3)}M / ${softLimits.tokenM.toFixed(3)}M`);
        }
        const reasonStr = reasons.join(", ");
        if (canTriggerSoft()) {
          if (triggerSoftBudgetWithMercy("cost", reasonStr)) {
            return true;
          }
          return false;
        }
        if (!loggedSoftCostSuppressed) {
          loggedSoftCostSuppressed = true;
          this.log(
            "info",
            `task ${taskId} 已达到软 Cost/Token 预算 (${reasonStr})，但当前排队与运行任务数 <= 最大并行任务数，暂不重排继续执行`,
          );
        }
      }

      return false;
    };

    const syncAutoHintDeadline = (): void => {
      stopAutoHintDeadlineTimer();
      if (!this.options.maybeAutoFetchHint || !this.options.resolveAutoHintAfterMinutes) return;
      if (this.isHalted(taskId, signal, manualControl)) return;
      if (hasAttemptedPlatformHint(graph.listFacts(taskId), graph.getTask(taskId)?.meta)) return;
      const afterMinutes = this.options.resolveAutoHintAfterMinutes(taskId);
      if (typeof afterMinutes !== "number" || !Number.isFinite(afterMinutes) || afterMinutes <= 0) {
        return;
      }
      const thresholdMs = Math.round(afterMinutes * 60_000);
      const elapsedMs = measureTaskActiveElapsedMs(this.options.repos, taskId, {
        currentRunStartedAtMs: runStartedAtMs,
      });
      const remainingMs = Math.max(0, thresholdMs - elapsedMs);
      autoHintDeadlineTimer = setTimeout(() => {
        autoHintDeadlineTimer = undefined;
        if (this.isHalted(taskId, signal, manualControl)) return;
        void triggerAutoHintCheck(Math.max(1, rounds), "watchdog");
      }, Math.min(remainingMs, 0x7fffffff));
    };

    const onSessionAbort = (): void => {
      stopHintWatchdog();
      stopTimeBudgetTimer();
      clearSoftBudgetMercyTimer();
    };
    signal.addEventListener("abort", onSessionAbort, { once: true });
    if (
      (this.options.maybeAutoFetchHint || enforceTimeBudget || enforceCostBudget) &&
      watchdogMs > 0 &&
      Number.isFinite(watchdogMs) &&
      !signal.aborted
    ) {
      hintWatchdogTimer = setInterval(() => {
        if (syncTimeBudget() || syncCostBudget()) {
          return;
        }
        syncAutoHintDeadline();
        if (
          this.options.maybeAutoFetchHint &&
          rounds > 0 &&
          !activeAutoHintPromise &&
          !this.isHalted(taskId, signal, manualControl)
        ) {
          void triggerAutoHintCheck(rounds, "watchdog");
        }
      }, watchdogMs);
    }

    let watchdogTimer: NodeJS.Timeout | undefined;
    let watchdogInFlight = false;
    const stopWatchdog = (): void => {
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = undefined;
      }
    };

    const recheckBudget = (): void => {
      if (signal.aborted) return;
      if (syncTimeBudget()) return;
      syncCostBudget();
    };
    let budgetCheckSet = this.activeBudgetChecks.get(taskId);
    if (!budgetCheckSet) {
      budgetCheckSet = new Set();
      this.activeBudgetChecks.set(taskId, budgetCheckSet);
    }
    budgetCheckSet.add(recheckBudget);

    try {
    syncTimeBudget();
    syncCostBudget();
    syncAutoHintDeadline();
    emitProgress();
    startBudgetHeartbeat();

    const collectSatisfiedGoals = (): void => {
      for (const goal of graph.listGoals(taskId)) {
        if (goal.satisfied) {
          if (!initiallySatisfiedGoalIds.has(goal.id) && !goalsSatisfied.includes(goal.id)) {
            currentRunNewGoalsCount += 1;
            lastHighValueProgressAtMs = Date.now();
          }
          if (!goalsSatisfied.includes(goal.id)) {
            goalsSatisfied.push(goal.id);
          }
        }
      }
    };

    const processSettledDispatch = (
      entry: InFlightDispatch,
      checkCompletion: boolean,
    ): void => {
      inFlight.delete(entry.id);
      settledSinceLastPlanner += 1;
      if (entry.error !== undefined) {
        const msg = entry.error instanceof Error ? entry.error.message : String(entry.error);
        if (!signal.aborted) {
          this.log("warn", `task ${taskId}: Subagent 异常退出: ${msg}`);
        }
        emitProgress();
        return;
      }
      const res = entry.result;
      if (!res) {
        emitProgress();
        return;
      }

      if (!res.llmErrorKind && !stopNewDispatches && !deferredReason) {
        consecutiveLlmErrors = 0;
        lastLlmErrorSource = null;
      }

      const taskSnapshot = graph.getTask(taskId);
      const liveDifficulty = taskSnapshot
        ? computeCausalDifficulty({
            task: taskSnapshot,
            goals: graph.listGoals(taskId),
            facts: graph.listFacts(taskId),
            possibilities: graph.listPossibilities(taskId),
          })
        : undefined;
      const winningFactSet = new Set(liveDifficulty?.winningFactIds ?? []);
      const winningPossibilitySet = new Set(liveDifficulty?.winningPossibilityIds ?? []);

      const positiveCommitted = res.committed.filter((f) => isPositiveExplorationFact(f));
      factsAdded += res.committed.length;
      positiveFactsAdded += positiveCommitted.length;
      if (positiveCommitted.length > 0) {
        lastPositiveFactAtMs = Date.now();
      }
      if (
        res.claimedGoalIds.length > 0 ||
        res.committed.some((f) => isBreakthroughFact(f) || isAcceptedValidationFact(f))
      ) {
        lastHighValueProgressAtMs = Date.now();
      }
      possibilitiesDeclared += res.newPossibilities.length;
      btSettledSinceProgress += 1;
      if (frozenScopes.size > 0 && res.newPossibilities.length > 0) {
        try {
          const allPosNow = this.options.repos.possibilities.listByTaskWithSources(taskId);
          const allFactsNow = graph.listFacts(taskId);
          const factsByIdNow = new Map(allFactsNow.map((f) => [f.id, f]));
          const retractedNow = new Set(this.options.repos.facts.listRetractedIds(taskId));
          const lineageNow = computeBreakthroughLineage({
            possibilities: allPosNow,
            facts: allFactsNow,
            exhaustedBreakthroughIds,
            retractedFactIds: retractedNow,
          });
          const dormantScopeKeys = new Set(
            allPosNow
              .filter((p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt))
              .map((p) => resolveFrozenScopeKey(p, factsByIdNow, taskSnapshot?.meta?.category)),
          );
          const posByIdNow = new Map(allPosNow.map((p) => [p.id, p]));
          for (const createdP of res.newPossibilities) {
            if (
              createdP.owner ||
              createdP.toFactId ||
              createdP.toGoalId ||
              createdP.supersededAt ||
              createdP.dormantAt
            ) {
              continue;
            }
            const withSources = posByIdNow.get(createdP.id);
            const sources = withSources?.sources ?? [];
            const fence = shouldFreezeDeclarationByScopes({
              path: createdP.path,
              description: createdP.description,
              resolvedSources: sources,
              factsById: factsByIdNow,
              lineage: lineageNow,
              frozenScopes,
              dormantByScopeKeys: dormantScopeKeys,
              ...(taskSnapshot?.meta?.category ? { category: taskSnapshot.meta.category } : {}),
            });
            if (fence.freeze) {
              graph.freezePossibility(
                createdP.id,
                fence.byFactId,
                fence.reason ?? "渐进收尾中衍生出已冻结分支",
              );
            }
          }
        } catch {
          // Non-fatal: do not interrupt settle processing on soft freeze fencing errors.
        }
      }
      windowSettledRuns += 1;
      healthSettledRuns += 1;
      healthFactCount += res.committed.length;
      settledRoundsForHealth.add(entry.round);
      if (res.timedOut || res.stopReason === "timeout") {
        healthTimeoutRuns += 1;
      }
      if (res.hadNetworkOutage) {
        healthNetworkOutages += 1;
      }
      const isConvergenceFailure = isConvergenceFailureReason(res.stopReason, res.error);
      const advancedGoalOrCriticalPath =
        res.claimedGoalIds.length > 0 ||
        winningPossibilitySet.has(res.possibilityId) ||
        res.committed.some((f) => winningFactSet.has(f.id));
      if (advancedGoalOrCriticalPath || (!isConvergenceFailure && res.committed.length > 0)) {
        windowEffectiveRuns += 1;
        healthEffectiveRuns += 1;
      }

      emitProgress();

      if (checkCompletion && !this.isHalted(taskId, signal, manualControl)) {
        emitPhase("checking", rounds, "检验 Goal 完成条件");
        collectSatisfiedGoals();
        if (!manualControl) {
          graph.syncTaskCompletion(taskId);
          const updated = graph.getTask(taskId);
          if (updated?.status === "completed" || updated?.status === "finished") {
            deferredReason = undefined;
            deferredErrorKind = undefined;
            stopNewDispatches = true;
            this.log("info", `task ${taskId} 全部 Goal 已满足`);
          }
        }
      }
    };

    const drainSettled = (checkCompletion = true): number => {
      let count = 0;
      while (settledQueue.length > 0) {
        const entry = settledQueue.shift()!;
        processSettledDispatch(entry, checkCompletion);
        count += 1;
      }
      return count;
    };

    const evaluateBreakthroughBonus = (): boolean => {
      if (
        breakthroughBonusGranted ||
        softBudgetExhausted ||
        hardBudgetExhausted ||
        stopNewDispatches ||
        this.isHalted(taskId, signal, manualControl)
      ) {
        return false;
      }
      if (!manualControl && orchestrator.openGoals(taskId).length === 0) {
        return false;
      }
      const activeFacts = graph.listActiveFacts(taskId);
      const breakthroughs = activeFacts.filter(
        (fact) =>
          isBreakthroughFact(fact) &&
          !grantedBreakthroughFactIds.has(fact.id) &&
          !exhaustedBreakthroughIds.has(fact.id),
      );
      if (breakthroughs.length === 0) {
        return false;
      }

      const currentTask = graph.getTask(taskId);
      const causalNow = currentTask
        ? computeCausalDifficulty({
            task: currentTask,
            goals: graph.listGoals(taskId),
            facts: activeFacts,
            possibilities: graph.listPossibilities(taskId),
          })
        : undefined;
      const bonus = resolveBreakthroughBonusSubagents({
        meta: currentTask?.meta ?? initialTask?.meta,
        ...(causalNow ? { causalTier: causalNow.tier } : {}),
      });
      breakthroughBonusGranted = true;
      breakthroughBonusCount = bonus.bonusSubagents;
      maxSubagents += bonus.bonusSubagents;
      currentRunBreakthroughsCount += breakthroughs.length;
      lastHighValueProgressAtMs = Date.now();
      for (const bf of breakthroughs) {
        grantedBreakthroughFactIds.add(bf.id);
      }
      persistBreakthroughMeta();
      activeBreakthroughFocusFacts = breakthroughs.slice(-3);
      this.log(
        "info",
        `task ${taskId} 发现突破 Fact [${activeBreakthroughFocusFacts.map((f) => `${f.id.slice(0, 8)}(${f.path})`).join(", ")}]: ${bonus.reason}，总 Subagent 上限扩展至 ${maxSubagents}`,
      );
      emitProgress();
      return true;
    };

    const resolveBtPositiveMaxSeq = (
      facts: readonly Fact[],
      lineage: ReturnType<typeof computeBreakthroughLineage>,
      retractedIds: ReadonlySet<string>,
    ): number => {
      let maxSeq = 0;
      for (const f of facts) {
        if (retractedIds.has(f.id)) continue;
        if (!lineage.activeBreakthroughIds.has(f.id) && !lineage.descendantFactIds.has(f.id)) {
          continue;
        }
        const lower = f.path.trim().toLowerCase();
        if (lower.startsWith("negative/") || lower.startsWith("blocked/")) continue;
        if (f.seq > maxSeq) maxSeq = f.seq;
      }
      return maxSeq;
    };

    const checkAndUnfreezeBreakthroughs = (
      category?: string,
      forceCheck = false,
    ): boolean => {
      const allPos = this.options.repos.possibilities.listByTaskWithSources(taskId);
      const dormant = allPos.filter(
        (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
      );
      if (dormant.length === 0) return false;

      const allFacts = graph.listFacts(taskId);
      const retractedSet = new Set(this.options.repos.facts.listRetractedIds(taskId));
      const lineage = computeBreakthroughLineage({
        possibilities: allPos,
        facts: allFacts,
        exhaustedBreakthroughIds,
        retractedFactIds: retractedSet,
      });

      // Keep newly discovered active breakthroughs safe until Planner has planned for them at least once.
      if (lineage.activeBreakthroughIds.size > 0 && !plannerHasSeenCurrentBreakthrough && !forceCheck) {
        return false;
      }

      if (lineage.activeBreakthroughIds.size > 0) {
        const currentPosMaxSeq = resolveBtPositiveMaxSeq(allFacts, lineage, retractedSet);
        if (currentPosMaxSeq > lastBtPositiveMaxSeq) {
          lastBtPositiveMaxSeq = currentPosMaxSeq;
          consecutiveStalledBtRounds = 0;
          btSettledSinceProgress = 0;
          lastBtStallCheckedRound = rounds;
        } else if (btSettledSinceProgress > 0 && rounds > lastBtStallCheckedRound) {
          consecutiveStalledBtRounds += 1;
          btSettledSinceProgress = 0;
          lastBtStallCheckedRound = rounds;
        }
      }

      const runs =
        this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
        this.options.repos.agentRuns.listByTask(taskId);
      const evalRes = evaluateBreakthroughUnfreeze({
        possibilities: allPos,
        facts: allFacts,
        goals: graph.listGoals(taskId),
        runs,
        exhaustedBreakthroughIds,
        retractedFactIds: retractedSet,
        consecutiveStalledBtRounds,
      });
      if (!evalRes.shouldUnfreeze || evalRes.thawIds.length === 0) {
        return false;
      }

      const thawed = graph.unfreezePossibilities(taskId, { ids: evalRes.thawIds });
      for (const btId of evalRes.exhaustBreakthroughIds) {
        exhaustedBreakthroughIds.add(btId);
        for (const [scopeKey, byFactId] of frozenScopes.entries()) {
          if (byFactId === btId) frozenScopes.delete(scopeKey);
        }
      }
      if (evalRes.exhaustBreakthroughIds.length > 0) {
        persistBreakthroughMeta();
      }
      if (evalRes.exhaustBreakthroughIds.length === 0) {
        frozenScopes.clear();
      } else {
        const remainingDormant = this.options.repos.possibilities
          .listByTaskWithSources(taskId)
          .filter((p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt));
        const factsMap = new Map(allFacts.map((f) => [f.id, f]));
        const stillDormantScopes = new Set(
          remainingDormant.map((p) => resolveFrozenScopeKey(p, factsMap, category)),
        );
        for (const key of [...frozenScopes.keys()]) {
          if (!stillDormantScopes.has(key) && exhaustedBreakthroughIds.has(frozenScopes.get(key) ?? "")) {
            frozenScopes.delete(key);
          }
        }
      }

      consecutiveStalledBtRounds = 0;
      btSettledSinceProgress = 0;
      lastBtStallCheckedRound = rounds;
      plannerHasSeenCurrentBreakthrough = false;
      forcePlannerNextCycle = true;
      lastSupervisorDecision = {
        terminate: lastSupervisorDecision?.terminate ?? [],
        keep: lastSupervisorDecision?.keep ?? [],
        stalled: lastSupervisorDecision?.stalled ?? [],
        replan: true,
        unaddressedGoals: lastSupervisorDecision?.unaddressedGoals ?? [],
        reasoning: evalRes.reason,
      };
      this.log(
        "info",
        `task ${taskId} 自动解冻 ${thawed.length} 个备用探索分支 (${evalRes.reason})`,
      );
      emitProgress();
      return thawed.length > 0;
    };

    const maybeAdjudicateBreakthroughPivot = async (category?: string): Promise<boolean> => {
      if (
        softBudgetExhausted ||
        hardBudgetExhausted ||
        stopNewDispatches ||
        this.isHalted(taskId, signal, manualControl)
      ) {
        return false;
      }
      if (!manualControl && orchestrator.openGoals(taskId).length === 0) {
        return false;
      }
      const activeFacts = graph.listActiveFacts(taskId);
      const unadjudicatedBreakthroughs = activeFacts.filter(
        (fact) =>
          isBreakthroughFact(fact) &&
          !adjudicatedBreakthroughIds.has(fact.id) &&
          !exhaustedBreakthroughIds.has(fact.id),
      );
      if (unadjudicatedBreakthroughs.length === 0) {
        return false;
      }

      evaluateBreakthroughBonus();
      for (const bf of unadjudicatedBreakthroughs) {
        adjudicatedBreakthroughIds.add(bf.id);
        grantedBreakthroughFactIds.add(bf.id);
      }
      persistBreakthroughMeta();
      if (activeBreakthroughFocusFacts.length === 0) {
        activeBreakthroughFocusFacts = unadjudicatedBreakthroughs.slice(-3);
      }

      const allFacts = graph.listFacts(taskId);
      const retractedSet = new Set(this.options.repos.facts.listRetractedIds(taskId));
      const allPosBefore = this.options.repos.possibilities.listByTaskWithSources(taskId);
      const lineageBefore = computeBreakthroughLineage({
        possibilities: allPosBefore,
        facts: allFacts,
        exhaustedBreakthroughIds,
        retractedFactIds: retractedSet,
      });
      lastBtPositiveMaxSeq = resolveBtPositiveMaxSeq(allFacts, lineageBefore, retractedSet);
      consecutiveStalledBtRounds = 0;
      btSettledSinceProgress = 0;
      lastBtStallCheckedRound = rounds;
      plannerHasSeenCurrentBreakthrough = false;

      const pivotSupervisor = supervisor as {
        adjudicateBreakthroughPivot?: SupervisorRuntime["adjudicateBreakthroughPivot"];
      };
      if (typeof pivotSupervisor.adjudicateBreakthroughPivot !== "function") {
        return false;
      }

      const acceptedFlagCount = allFacts.filter(
        (f) => !retractedSet.has(f.id) && isAcceptedValidationFact(f),
      ).length;
      const pivotRes = await pivotSupervisor.adjudicateBreakthroughPivot(taskId, {
        round: rounds,
        parentAgentId: lastPlannerAgentId ?? null,
        exhaustedBreakthroughIds,
        retractedFactIds: retractedSet,
        ...(expectedFlags !== undefined ? { expectedFlagCount: expectedFlags } : {}),
        acceptedFlagCount,
        signal,
      });

      const allPosAfter = this.options.repos.possibilities.listByTaskWithSources(taskId);
      const factsById = new Map(allFacts.map((f) => [f.id, f]));
      const primaryBtId = unadjudicatedBreakthroughs[unadjudicatedBreakthroughs.length - 1]!.id;
      const woundDownOrTerminatedIds = new Set([
        ...pivotRes.woundDownActiveIds,
        ...pivotRes.terminatedActiveIds,
      ]);
      for (const p of allPosAfter) {
        if (!p.toFactId && !p.toGoalId && !p.supersededAt && (p.dormantAt || woundDownOrTerminatedIds.has(p.id))) {
          const scopeKey = resolveFrozenScopeKey(p, factsById, category);
          if (!frozenScopes.has(scopeKey)) {
            frozenScopes.set(scopeKey, p.dormantByFactId ?? primaryBtId);
          }
        }
      }
      if (
        pivotRes.frozenOpenIds.length > 0 ||
        pivotRes.terminatedActiveIds.length > 0 ||
        pivotRes.woundDownActiveIds.length > 0
      ) {
        forcePlannerNextCycle = true;
        if (pivotRes.decision.replan || pivotRes.decision.reasoning) {
          lastSupervisorDecision = pivotRes.decision;
        }
        emitProgress();
      }
      return (
        pivotRes.frozenOpenIds.length > 0 ||
        pivotRes.terminatedActiveIds.length > 0 ||
        pivotRes.woundDownActiveIds.length > 0
      );
    };

    const waitForOneSettled = async (checkCompletion = true): Promise<void> => {
      if (settledQueue.length === 0 && inFlight.size > 0) {
        await new Promise<void>((resolve) => {
          notifySettled = resolve;
        });
      }
      drainSettled(checkCompletion);
    };

    const settleAllInFlight = async (): Promise<void> => {
      while (inFlight.size > 0 || settledQueue.length > 0) {
        drainSettled(softBudgetMercyActive);
        if (inFlight.size === 0) break;
        await Promise.race(Array.from(inFlight.values(), (item) => item.donePromise));
      }
    };

    const resolveDynamicConcurrencyLimit = (
      nextCycle: number,
      currentTask: NonNullable<ReturnType<typeof graph.getTask>>,
    ): { maxDispatch: number; reason?: string } => {
      if (resolveSelectionMode() === "programmatic_cost") {
        return { maxDispatch: configuredWindowCap };
      }
      if (!this.options.dynamicSubagentBudget) {
        return { maxDispatch: configuredWindowCap };
      }
      const liveMetrics = buildTaskMetrics(this.options.repos, taskId);
      if (!liveMetrics) {
        return { maxDispatch: configuredWindowCap };
      }
      const openPossibilities = this.options.repos.possibilities.listUnclaimed(taskId);
      const taskAssets = this.options.repos.assets.listForTask(currentTask.projectId, taskId);
      const budget = resolveRoundSubagentBudget({
        round: nextCycle,
        baseMaxDispatch: configuredWindowCap,
        taskCategory: liveMetrics.category,
        ...(currentTask.meta?.difficulty ? { taskDifficulty: currentTask.meta.difficulty } : {}),
        ...(currentTask.meta?.score !== undefined ? { taskScore: currentTask.meta.score } : {}),
        initialServiceAssetsCount: taskAssets.filter(
          (a) => a.kind === "host" || a.kind === "service" || a.kind === "url",
        ).length,
        taskMetrics: liveMetrics,
        previousRoundRuns: windowSettledRuns,
        previousRoundEffectiveRuns: windowEffectiveRuns,
        openPossibilityCount: openPossibilities.length,
      });
      return { maxDispatch: budget.maxDispatch, reason: budget.reason };
    };

    signal.addEventListener("abort", stopWatchdog, { once: true });
    if (watchdogMs > 0 && Number.isFinite(watchdogMs) && !signal.aborted) {
      watchdogTimer = setInterval(() => {
        if (inFlight.size === 0 || watchdogInFlight || this.isHalted(taskId, signal)) return;
        watchdogInFlight = true;
        void supervisor
          .inspect(taskId, {
            trigger: "watchdog",
            round: Math.max(1, rounds),
            ...(lastPlannerAgentId ? { parentAgentId: lastPlannerAgentId } : {}),
            signal,
          })
          .then((res) => {
            if (
              res.decision.terminate.length > 0 ||
              res.decision.stalled.length > 0 ||
              res.decision.replan ||
              res.decision.unaddressedGoals.length > 0
            ) {
              lastSupervisorDecision = res.decision;
            }
          })
          .catch((err) => {
            this.log(
              "warn",
              `supervisor watchdog failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .finally(() => {
            watchdogInFlight = false;
          });
      }, watchdogMs);
    }

    let needsWaitForSettledBeforePlan = false;
    while (true) {
      drainSettled();
      evaluateBreakthroughBonus();
      if (syncTimeBudget() || syncCostBudget()) {
        break;
      }
      if (deferredReason || stopNewDispatches) {
        break;
      }
      if (this.isHalted(taskId, signal, manualControl)) {
        collectSatisfiedGoals();
        const current = graph.getTask(taskId);
        if (!manualControl && (current?.status === "completed" || current?.status === "finished")) {
          this.log("info", `task ${taskId} 全部 Goal 已满足`);
        } else if (signal.aborted && !softBudgetExhausted && !hardBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        } else if (!softBudgetExhausted && !hardBudgetExhausted) {
          this.log("info", `task ${taskId} 已停止`);
        }
        break;
      }

      if (dispatchedSubagents >= maxSubagents) {
        if (inFlight.size > 0) {
          await waitForOneSettled();
          continue;
        }
        break;
      }

      if (needsWaitForSettledBeforePlan && inFlight.size > 0) {
        await waitForOneSettled();
        needsWaitForSettledBeforePlan = false;
        continue;
      }
      needsWaitForSettledBeforePlan = false;

      const task = graph.getTask(taskId);
      if (!task) throw new Error(`task ${taskId} does not exist`);
      if (task.status === "stopped") {
        this.log("info", `task ${taskId} 已停止`);
        break;
      }
      if (!manualControl && (task.status === "completed" || task.status === "finished")) {
        this.log("info", `task ${taskId} 已完成`);
        break;
      }
      if (!manualControl && orchestrator.areTaskGoalsCovered(taskId)) {
        if (inFlight.size > 0) {
          await waitForOneSettled();
          continue;
        }
        if (orchestrator.openGoals(taskId).length === 0) {
          graph.syncTaskCompletion(taskId);
          break;
        }
      }

      const nextCycle = rounds + 1;
      const concurrencyDecision = resolveDynamicConcurrencyLimit(nextCycle, task);
      if (inFlight.size >= concurrencyDecision.maxDispatch) {
        await waitForOneSettled();
        continue;
      }

      rounds = nextCycle;
      this.options.onRound?.(rounds);
      runOptions?.onRound?.(rounds);
      emitProgress();
      const roundMaxDispatch = concurrencyDecision.maxDispatch;
      if (this.options.dynamicSubagentBudget && concurrencyDecision.reason) {
        this.log(
          "info",
          `task ${taskId} 第 ${rounds} 次调度动态并发配额: ${roundMaxDispatch}/${maxDispatch}（${concurrencyDecision.reason}）`,
        );
      }
      windowSettledRuns = 0;
      windowEffectiveRuns = 0;

      // --- 1. Read the graph ------------------------------------------------
      const openGoals = orchestrator.openGoals(taskId);
      if (openGoals.length === 0 && !manualControl) {
        graph.syncTaskCompletion(taskId);
        break;
      }
      if (rounds >= 2 && this.options.checkTargetHealth && healthSettledRuns > 0) {
        try {
          const allFacts = graph.listFacts(taskId);
          const recentFacts: Fact[] = allFacts.filter((f) => f.seq > healthWindowStartFactSeq);
          const recentRuns = this.options.repos.agentRuns
            .listByTask(taskId)
            .filter(
              (r) =>
                r.kind === "subagent" &&
                (r.round === rounds - 1 || (r.round !== null && settledRoundsForHealth.has(r.round))),
            );
          const health = await this.options.checkTargetHealth({
            taskId,
            round: rounds,
            previousRoundFactCount: healthFactCount,
            previousRoundEffectiveRuns: healthEffectiveRuns,
            previousRoundTimeoutRuns: healthTimeoutRuns,
            previousRoundNetworkOutages: healthNetworkOutages,
            recentFacts,
            recentRuns,
            signal,
          });
          healthSettledRuns = 0;
          healthEffectiveRuns = 0;
          healthTimeoutRuns = 0;
          healthNetworkOutages = 0;
          healthFactCount = 0;
          healthWindowStartFactSeq = allFacts.reduce((max, f) => Math.max(max, f.seq), 0);
          settledRoundsForHealth.clear();
          if (!health.healthy && health.tripped) {
            circuitBreakerTripped = true;
            this.log(
              "error",
              `task ${taskId} 在第 ${rounds} 轮前触发靶机熔断，终止任务: ${health.reason ?? "target unavailable"}`,
            );
            break;
          }
        } catch (healthErr) {
          this.log(
            "warn",
            `target health check failed: ${healthErr instanceof Error ? healthErr.message : String(healthErr)}`,
          );
        }
      }
      await triggerAutoHintCheck(rounds, "check");
      const currentTaskEpoch = graph.getTask(taskId)?.meta?.containerEpoch;
      if (currentTaskEpoch && currentTaskEpoch > 1 && (this.options.recoverAgent || this.options.workspaces)) {
        try {
          const latestTask = graph.getTask(taskId) ?? task;
          const liveAddresses =
            latestTask.meta?.lastContainerAddresses && latestTask.meta.lastContainerAddresses.length > 0
              ? latestTask.meta.lastContainerAddresses
              : orchestrator
                  .readTaskAssets(taskId)
                  .filter(
                    (a) =>
                      a.kind === "host" &&
                      a.meta?.container_status !== "stopped" &&
                      a.name.trim().length > 0,
                  )
                  .map((a) => a.name);
          const plan = collectRecoveryPlan({
            facts: graph.listFacts(taskId),
            possibilities: graph.listPossibilities(taskId),
            retractedFactIds: new Set(this.options.repos.facts.listRetractedIds(taskId)),
            containerEpoch: currentTaskEpoch,
            liveAddresses,
            ...(this.options.workspaces
              ? {
                  resolveAgentWorkspace: (ownerKey: string) =>
                    this.options.workspaces!.agentWorkspace(taskId, ownerKey),
                }
              : {}),
          });
          if (plan.shouldRecover) {
            emitPhase(
              "dispatching",
              rounds,
              `启动 RecoverAgent 恢复第 ${currentTaskEpoch} 实例现场 (${plan.dynamicFacts.length} 条动态状态)`,
            );
            this.log(
              "info",
              `task ${taskId}: 容器进入第 ${currentTaskEpoch} 实例，启动 RecoverAgent 恢复 ${plan.dynamicFacts.length} 条动态前置状态`,
            );
            const runRecover = this.options.recoverAgent
              ? await this.options.recoverAgent({
                  taskId,
                  plan,
                  round: rounds,
                  ...(signal ? { signal } : {}),
                })
              : await orchestrator.runRecoverAgent({
                  taskId,
                  plan,
                  round: rounds,
                  ...(signal ? { signal } : {}),
                });
            if (!signal?.aborted && runRecover.status !== "skipped") {
              recoveredContainerThisCycle = true;
              const finalized = finalizeRecoveryEpoch({
                graph,
                taskId,
                containerEpoch: currentTaskEpoch,
                containerAddresses: liveAddresses,
                oldDynamicFacts: plan.dynamicFacts,
                recoveredFacts: runRecover.recoveredFacts,
                outcomeStatus: runRecover.status,
                ...(runRecover.error ? { detail: runRecover.error } : {}),
              });
              if (finalized.restoredFact) {
                factsAdded += 1;
                if (isPositiveExplorationFact(finalized.restoredFact)) {
                  positiveFactsAdded += 1;
                }
              }
              this.log(
                runRecover.status === "completed" ? "info" : "warn",
                `task ${taskId}: RecoverAgent (${runRecover.status}) 完成，新建 ${runRecover.recoveredFacts.length} 条状态 Fact，淘汰 ${finalized.retractedFactIds.length} 条旧动态状态`,
              );
            }
          }
        } catch (recoverErr) {
          this.log(
            "warn",
            `recover agent failed: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`,
          );
        }
      }
      let state = orchestrator.readTaskState(taskId);
      if (rounds === 1) {
        healthWindowStartFactSeq = state.facts.reduce((max, f) => Math.max(max, f.seq), 0);
      }
      const priorAgentRuns = !hasPlannedOnce
        ? (this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
          this.options.repos.agentRuns.listByTask(taskId))
        : [];
      const retryHandoffDigest = !hasPlannedOnce
        ? compileRetryHandoffDigest({
            taskId,
            taskTitle: task.title,
            facts: state.facts,
            possibilities: state.possibilities,
            agentRuns: priorAgentRuns,
          })
        : undefined;

      // --- 2. Plan ----------------------------------------------------------
      const project = graph.getProject(task.projectId);
      let plannerAgentId = "";
      const activePlanner =
        planner ??
        new LlmPlanner({
          repos: this.options.repos,
          ...(this.options.onAgentUpdate ? { onAgentUpdate: this.options.onAgentUpdate } : {}),
        });
      let plan: Awaited<ReturnType<Planner["plan"]>> = {
        declare: [],
        dispatch: [],
        reasoning: "",
      };
      let plannerFailedThisRound = false;
      const taskCategory =
        typeof (orchestrator as { resolveTaskCategory?: (id: string) => string | undefined })
          .resolveTaskCategory === "function"
          ? orchestrator.resolveTaskCategory(taskId)
          : undefined;
      if (!startupTaskLaunched) {
        startupTaskLaunched = true;
        const startStartupTaskFn = (
          orchestrator as {
            startStartupAssetIntelTask?: (
              id: string,
              cat?: string,
              sig?: AbortSignal,
            ) => BackgroundProcessSummary;
          }
        ).startStartupAssetIntelTask;
        if (typeof startStartupTaskFn === "function") {
          try {
            const startupTask = startStartupTaskFn.call(
              orchestrator,
              taskId,
              taskCategory,
              signal,
            );
            this.log(
              "info",
              `task ${taskId}: 启动后台 Startup Task [${startupTask.id}] (${startupTask.label ?? "asset-intel-scan"})，不阻塞首轮 Planner`,
            );
            // Allow a tiny micro-grace window (20ms) so fast local intel lookups flush
            // before initial planning while slower network probes continue asynchronously.
            const waitStartupFn = (
              orchestrator as {
                waitBackgroundTaskMs?: (
                  tId: string,
                  bgId: string,
                  ms: number,
                  sig?: AbortSignal,
                ) => Promise<void>;
              }
            ).waitBackgroundTaskMs;
            if (typeof waitStartupFn === "function") {
              await waitStartupFn.call(orchestrator, taskId, startupTask.id, 20, signal);
            } else {
              await Promise.resolve();
            }
            state = orchestrator.readTaskState(taskId);
          } catch {
            // Non-fatal: startup task launch must never block planning.
          }
        } else {
          const syncAssetIntelFn = (
            orchestrator as {
              syncAssetIntel?: (id: string, cat?: string, sig?: AbortSignal) => Promise<number>;
            }
          ).syncAssetIntel;
          if (typeof syncAssetIntelFn === "function") {
            try {
              const intelAdded = await syncAssetIntelFn.call(
                orchestrator,
                taskId,
                taskCategory,
                signal,
              );
              if (intelAdded > 0) {
                state = orchestrator.readTaskState(taskId);
              }
            } catch {
              // Non-fatal: programmatic intel lookup must never block planning.
            }
          }
        }
      }
      const intelHints =
        typeof (orchestrator as { activeIntelHints?: (category?: string) => string[] })
          .activeIntelHints === "function"
          ? orchestrator.activeIntelHints(taskCategory)
          : [];
      const didUnfreezeBeforePlan = checkAndUnfreezeBreakthroughs(taskCategory);
      const didPivotBeforePlan = await maybeAdjudicateBreakthroughPivot(taskCategory);
      if (didUnfreezeBeforePlan || didPivotBeforePlan) {
        state = orchestrator.readTaskState(taskId);
      }
      if (syncTimeBudget() || syncCostBudget() || this.isHalted(taskId, signal, manualControl)) {
        break;
      }
      const selectionMode = resolveSelectionMode();
      const configuredPlannerInterval =
        runOptions?.plannerIntervalSubagents ?? this.options.plannerIntervalSubagents ?? 0;
      const effectivePlannerInterval =
        configuredPlannerInterval > 0
          ? Math.floor(configuredPlannerInterval)
          : Math.max(1, roundMaxDispatch * 2);
      const planMaxDispatch =
        selectionMode === "programmatic_cost"
          ? Math.max(1, Math.min(roundMaxDispatch, maxSubagents - dispatchedSubagents))
          : Math.max(
              1,
              Math.min(roundMaxDispatch - inFlight.size, maxSubagents - dispatchedSubagents),
            );
      const fastAvailableSlots = Math.min(
        Math.max(0, roundMaxDispatch - inFlight.size),
        Math.max(0, maxSubagents - dispatchedSubagents),
      );

      const HIGH_LEVERAGE_WAKE_PREFIXES = [
        "cred/",
        "auth/",
        "privesc/",
        "lateral/",
        "hint/",
        "intel/vollection/",
        "intel/nuclei-cve/",
      ];
      const tryPickFastProgrammaticPool = (): string[] | null => {
        if (
          selectionMode !== "programmatic_cost" ||
          !hasPlannedOnce ||
          forcePlannerNextCycle ||
          settledSinceLastPlanner >= effectivePlannerInterval ||
          activeBreakthroughFocusFacts.length > 0 ||
          recoveredContainerThisCycle ||
          lastSupervisorDecision?.replan ||
          (lastSupervisorDecision?.unaddressedGoals.length ?? 0) > 0 ||
          fastAvailableSlots <= 0
        ) {
          return null;
        }
        const taskPossibilitiesNow = graph.listPossibilities(taskId);
        const taskFactsNow = graph.listFacts(taskId);
        const taskGoalsNow = graph.listGoals(taskId);
        const retractedSet = new Set(this.options.repos.facts.listRetractedIds(taskId));
        const runsForSelector =
          this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
          this.options.repos.agentRuns.listByTask(taskId);
        const remainingTimeBudgetMs = computeRemainingBudgetMs();
        const ranked = rankOpenPossibilitiesByCost({
          possibilities: taskPossibilitiesNow,
          facts: taskFactsNow,
          goals: taskGoalsNow,
          retractedFactIds: retractedSet,
          agentRuns: runsForSelector,
          backgroundTasks: listBgCostRecords(),
          ...(taskCategory ? { category: taskCategory } : {}),
          ...(expectedFlags !== undefined ? { expectedFlagCount: expectedFlags } : {}),
          ...(remainingTimeBudgetMs !== undefined ? { remainingTimeBudgetMs } : {}),
        });
        const highValueReadyIds = ranked.ranked
          .filter((item) => {
            if (item.saturated || item.preconditionsUnmet) return false;
            const profile = item.normalizedProfile;
            if (
              profile.expectedCost === "hard" &&
              profile.needBruteforce &&
              profile.directSignalStrength === "weak"
            ) {
              return false;
            }
            return true;
          })
          .map((item) => item.possibilityId);
        if (highValueReadyIds.length === 0) {
          return null;
        }

        const highValueReadySet = new Set(highValueReadyIds);
        const citedByReadyPool = new Set<string>();
        for (const p of taskPossibilitiesNow) {
          if (!highValueReadySet.has(p.id)) continue;
          for (const sourceId of p.sources) citedByReadyPool.add(sourceId);
        }
        const hasUncitedBreakthrough = taskFactsNow.some((fact) => {
          if (fact.seq <= lastPlannerFactSeq || retractedSet.has(fact.id)) return false;
          const lower = fact.path.trim().toLowerCase();
          if (!HIGH_LEVERAGE_WAKE_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
            return false;
          }
          return !citedByReadyPool.has(fact.id);
        });
        if (hasUncitedBreakthrough) {
          return null;
        }

        // Wake Planner if a newly-landed negative/* boundary shares non-origin premises
        // with a ready open candidate created before it, so FastPool never dispatches
        // stale hypotheses that were invalidated by sibling runs.
        const newNegativeFacts = taskFactsNow.filter(
          (fact) =>
            fact.seq > lastPlannerFactSeq &&
            !retractedSet.has(fact.id) &&
            fact.path.trim().toLowerCase().startsWith("negative/"),
        );
        if (newNegativeFacts.length > 0) {
          const originIgnored = originFactIds(taskFactsNow);
          const negSourceSharedIds = new Set<string>();
          for (const p of taskPossibilitiesNow) {
            const pTargetMatch = newNegativeFacts.some(
              (nf) => p.toFactId === nf.id || p.targets?.includes(nf.id),
            );
            if (!pTargetMatch) continue;
            for (const sid of p.sources) {
              if (!originIgnored.has(sid)) negSourceSharedIds.add(sid);
            }
          }
          const maxNewNegSeq = newNegativeFacts.reduce((m, f) => Math.max(m, f.seq), 0);
          const hasStaleCandidate = taskPossibilitiesNow.some((p) => {
            if (!highValueReadySet.has(p.id)) return false;
            if (p.seq >= maxNewNegSeq) return false;
            return p.sources.some((sid) => negSourceSharedIds.has(sid));
          });
          if (hasStaleCandidate) {
            return null;
          }
        }

        const selectForDispatch = (
          supervisor as {
            selectForDispatch?: (
              possibilities: typeof taskPossibilitiesNow,
              preferred: string[],
              limit: number,
              facts?: typeof taskFactsNow,
            ) => typeof taskPossibilitiesNow;
          }
        ).selectForDispatch;
        if (typeof selectForDispatch === "function") {
          const distinct = selectForDispatch.call(
            supervisor,
            taskPossibilitiesNow,
            highValueReadyIds,
            fastAvailableSlots,
            taskFactsNow,
          );
          const strictDistinctIds = distinct
            .map((p) => p.id)
            .filter((id) => highValueReadySet.has(id));
          return strictDistinctIds.length > 0 ? strictDistinctIds : null;
        }
        return highValueReadyIds.slice(0, fastAvailableSlots);
      };

      const fastPoolIds = tryPickFastProgrammaticPool();
      const usedFastPool = Boolean(fastPoolIds);
      let preferredDispatch: string[] = [];
      let respectPreferredDispatch = false;
      let programmaticFallbackIds: string[] = [];

      if (fastPoolIds) {
        plannerAgentId = lastPlannerAgentId ?? "";
        preferredDispatch = fastPoolIds;
        respectPreferredDispatch = true;
        this.log(
          "info",
          `task ${taskId} 第 ${rounds} 次补位直接复用 A* 开放池候选 (${fastPoolIds.length} 个，已探索 ${settledSinceLastPlanner}/${effectivePlannerInterval}，跳过 Planner)`,
        );
      } else {
      forcePlannerNextCycle = false;
      emitPhase(
        "planning",
        rounds,
        `规划探索方向 (Subagent ${dispatchedSubagents}/${maxSubagents})`,
      );
      while (!softBudgetExhausted && !hardBudgetExhausted && !this.isHalted(taskId, signal, manualControl)) {
        plannerAgentId = newId("planner");
        lastPlannerAgentId = plannerAgentId;
        sessionPlannerIds.add(plannerAgentId);
        try {
          const summarizerEnabled = Boolean(
            this.options.factSummarizer &&
              (typeof this.options.factSummarizer.isEnabled === "function"
                ? this.options.factSummarizer.isEnabled()
                : true),
          );
          if (!summarizerEnabled) {
            // Clear any cached digest when summary compression is disabled mid-task
            // so Planner immediately receives raw Facts instead of stale summary text.
            lastFactSummary = undefined;
          }
          if (summarizerEnabled && this.options.factSummarizer) {
            emitPhase("planning", rounds, `压缩第 ${rounds} 次规划事实摘要`);
            try {
              const summarized = await this.options.factSummarizer.summarize({
                taskId,
                taskTitle: task.title,
                facts: state.facts,
                goals: state.goals,
                round: rounds,
                ...(lastFactSummary ? { previousSummary: lastFactSummary } : {}),
                ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
                signal,
              });
              if (summarized) {
                lastFactSummary = summarized;
              }
            } catch (sumErr) {
              const sumMsg = sumErr instanceof Error ? sumErr.message : String(sumErr);
              if (isLlmApiError(sumErr) || isTransientProviderError(sumMsg)) {
                throw sumErr;
              }
              this.log(
                "warn",
                `fact summarizer failed (falling back to raw facts): ${sumMsg}`,
              );
            } finally {
              emitPhase("planning", rounds, `规划探索方向 (Subagent ${dispatchedSubagents}/${maxSubagents})`);
            }
          }
          // Re-check auto-hint right before planning (or wait for an in-flight
          // watchdog check) and refresh `state` so the Planner receives any hint
          // fetched during summarization or target health checks.
          if (summarizerEnabled || activeAutoHintPromise) {
            await triggerAutoHintCheck(rounds, "check");
            state = orchestrator.readTaskState(taskId);
          }
          const assets = orchestrator.readTaskAssets(taskId);
          const progressTail = this.options.workspaces
            ? new ProgressLog(this.options.workspaces.taskRoot(taskId)).read()
            : "";
          const bgTasksForPlanner = listBgPromptTasks();
          evaluateBreakthroughBonus();
          const breakthroughFocusForRound =
            activeBreakthroughFocusFacts.length > 0
              ? {
                  facts: activeBreakthroughFocusFacts,
                  minCount: Math.min(2, Math.max(2, breakthroughBonusCount)),
                  targetCount: Math.max(2, breakthroughBonusCount),
                }
              : undefined;
          const planPosNow = this.options.repos.possibilities.listByTaskWithSources(taskId);
          const planRetracted = new Set(this.options.repos.facts.listRetractedIds(taskId));
          const planLineage = computeBreakthroughLineage({
            possibilities: planPosNow,
            facts: state.facts,
            exhaustedBreakthroughIds,
            retractedFactIds: planRetracted,
          });
          const planDormantPos = planPosNow.filter(
            (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
          );
          const planFactsById = new Map(state.facts.map((f) => [f.id, f]));
          const hasFrozenInPlan = planDormantPos.length > 0 || frozenScopes.size > 0;
          const prunedPlanFacts = filterPlannerFactsWithPruning({
            facts: state.facts,
            lineage: planLineage,
            hasFrozenBranches: hasFrozenInPlan,
          });
          const frozenScopeLabels = hasFrozenInPlan
            ? Array.from(
                new Set([
                  ...planDormantPos.map(
                    (p) =>
                      p.path.trim() ||
                      resolveFrozenScopeKey(p, planFactsById, taskCategory).replace("\0", ":"),
                  ),
                  ...Array.from(frozenScopes.keys()).map((k) => k.replace("\0", ":")),
                ]),
              ).slice(0, 12)
            : [];
          const dormantContextForPlan = hasFrozenInPlan
            ? {
                frozenScopes: frozenScopeLabels,
                omittedFactCount: prunedPlanFacts.omittedCount,
              }
            : undefined;
          const planRuns =
            this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
            this.options.repos.agentRuns.listByTask(taskId);
          const planBudgetRemainingMs = computeRemainingBudgetMs();
          const planRanked = rankOpenPossibilitiesByCost({
            possibilities: state.possibilities,
            facts: state.facts,
            goals: state.goals,
            retractedFactIds: planRetracted,
            agentRuns: planRuns,
            backgroundTasks: listBgCostRecords(),
            ...(taskCategory ? { category: taskCategory } : {}),
            ...(expectedFlags !== undefined ? { expectedFlagCount: expectedFlags } : {}),
            ...(planBudgetRemainingMs !== undefined
              ? { remainingTimeBudgetMs: planBudgetRemainingMs }
              : {}),
          });
          const openPossibilityAnnotations: Record<string, string> = {};
          for (const item of planRanked.ranked) {
            if (item.saturated) {
              openPossibilityAnnotations[item.possibilityId] =
                `[A*:SAT k=${item.failureCount}，需新突破或换机制路径才能解冻]`;
            } else if (item.preconditionsUnmet) {
              openPossibilityAnnotations[item.possibilityId] =
                "[A*:PRECONDITIONS_UNMET，前置条件尚未满足]";
            } else {
              const planPos = state.possibilities.find((p) => p.id === item.possibilityId);
              const ckpt = planPos
                ? orchestrator.findResumableCheckpointForPossibility?.(taskId, planPos)
                : undefined;
              if (ckpt) {
                openPossibilityAnnotations[item.possibilityId] =
                  `[RESUMABLE_SESSION: 可从软上限/中断会话 ${ckpt.prevAgentKey.slice(0, 8)} 原地续跑，优先直接派发]`;
              }
            }
          }
          plan = await activePlanner.plan({
            taskId,
            taskTitle: task.title,
            goals: state.goals,
            facts: prunedPlanFacts.visibleFacts,
            possibilities: state.possibilities,
            assets,
            ...(taskCategory ? { category: taskCategory } : {}),
            ...(intelHints.length > 0 ? { intelHints } : {}),
            ...(bgTasksForPlanner.length > 0 ? { backgroundTasks: bgTasksForPlanner } : {}),
            ...(task.meta?.containerEpoch !== undefined
              ? { containerEpoch: task.meta.containerEpoch }
              : {}),
            ...(progressTail.trim().length > 0 ? { progressTail } : {}),
            ...(lastFactSummary ? { factSummary: lastFactSummary } : {}),
            ...(retryHandoffDigest ? { retryHandoffDigest } : {}),
            ...(breakthroughFocusForRound ? { breakthroughFocus: breakthroughFocusForRound } : {}),
            ...(dormantContextForPlan ? { dormantContext: dormantContextForPlan } : {}),
            ...(Object.keys(openPossibilityAnnotations).length > 0
              ? { openPossibilityAnnotations }
              : {}),
            round: rounds,
            maxDispatch: planMaxDispatch,
            possibilitySelectionMode: selectionMode,
            agentId: plannerAgentId,
            signal,
            ...(manualControl ? { manualControl: true } : {}),
            ...(lastSupervisorDecision ? { supervisorFeedback: lastSupervisorDecision } : {}),
            ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
          });
          if (planLineage.activeBreakthroughIds.size > 0) {
            plannerHasSeenCurrentBreakthrough = true;
          }
          hasPlannedOnce = true;
          settledSinceLastPlanner = 0;
          lastSupervisorDecision = undefined;
          lastPlannerFactSeq = state.facts.reduce(
            (max, fact) => Math.max(max, fact.seq),
            lastPlannerFactSeq,
          );
          recoveredContainerThisCycle = false;
          consecutivePlannerErrors = 0;
          if (lastLlmErrorSource === "planner") {
            consecutiveLlmErrors = 0;
            lastLlmErrorSource = null;
          }
          if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
          break;
        } catch (error) {
          if (softBudgetExhausted || hardBudgetExhausted || this.isHalted(taskId, signal, manualControl)) {
            break;
          }
          const msg = error instanceof Error ? error.message : String(error);
          if ((isLlmApiError(error) || isTransientProviderError(msg)) && !signal.aborted) {
            const kind: LlmErrorKind = isLlmQuotaExhaustedError(error)
              ? "quota_exhausted"
              : isLlmAuthError(error)
                ? "auth_error"
                : isLlmRetryExhaustedError(error)
                  ? "retry_exhausted"
                  : "other";
            const { reachedThreshold, deferKind } = recordLlmError({
              source: "planner",
              kind,
              retryExhausted: isLlmRetryExhaustedError(error),
            });
            if (reachedThreshold) {
              deferredReason = msg;
              deferredErrorKind = deferKind;
              this.log(
                "error",
                `task ${taskId}: Planner LLM 错误已达 ${consecutiveLlmErrors} 次（${kind}），中止本轮并将任务移至调度队列末尾: ${deferredReason}`,
              );
              break;
            }
            this.log(
              "warn",
              `task ${taskId}: Planner 遭遇 LLM 错误 (${consecutiveLlmErrors}/${MAX_CONSECUTIVE_LLM_ERRORS}, ${kind})，继续重试: ${msg}`,
            );
            continue;
          }
          plannerFailedThisRound = true;
          consecutivePlannerErrors += 1;
          this.log("error", `planner failed: ${String(error)}`);
          break;
        }
      }

      if (deferredReason || softBudgetExhausted || hardBudgetExhausted) {
        break;
      }

      if (
        this.isHalted(taskId, signal, manualControl) ||
        (!manualControl && orchestrator.openGoals(taskId).length === 0)
      ) {
        if (!manualControl && orchestrator.openGoals(taskId).length === 0) {
          graph.syncTaskCompletion(taskId);
        } else if (signal.aborted && !softBudgetExhausted && !hardBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        }
        break;
      }

      // Declare the planned Possibilities.
      //
      // The planner names Facts by the 8-character prefix shown in prompts,
      // and occasionally invents one. `declarePossibility` rejects the whole
      // declaration on a single bad reference — b-01 lost two high-value
      // directions that way (jump-host lateral movement, session upload
      // progress). Resolve references first, drop only the ones that do not
      // resolve, and anchor to the newest Fact when the planner cited nothing
      // usable. A direction with imperfect provenance still beats no
      // direction; the warning keeps the anomaly visible.
      const declaredIds: string[] = [];
      const declareIndexToId: Array<string | undefined> = [];
      const taskFacts = this.options.repos.facts.listByTask(taskId);
      // Directions declared in an earlier round and still open. The planner
      // re-declares a direction it still wants by repeating its description and
      // path; matching on that reuses the original Possibility instead of
      // creating a second one, so the original is not retired as "replaced" and
      // the direction keeps its identity across rounds.
      // Deduplicate planner declarations against both unclaimed open AND active lines.
      const ignoredSourceIds = originFactIds(taskFacts);
      const taskFactsById = new Map(taskFacts.map((f) => [f.id, f]));
      const declRetractedSet = new Set(this.options.repos.facts.listRetractedIds(taskId));
      const allTaskPossibilities = this.options.repos.possibilities.listByTaskWithSources(taskId);
      const liveOrOpen = allTaskPossibilities.filter(
        (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
      );
      const dormantPossibilities = allTaskPossibilities.filter(
        (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
      );
      const declBreakthroughLineage = computeBreakthroughLineage({
        possibilities: allTaskPossibilities,
        facts: taskFacts,
        exhaustedBreakthroughIds,
        retractedFactIds: declRetractedSet,
      });
      const dormantByPath = new Map<string, PossibilityWithSources>();
      const dormantByScopeKeys = new Set<string>();
      for (const dp of dormantPossibilities) {
        const dpKey = dp.path.trim().toLowerCase();
        if (dpKey && !dormantByPath.has(dpKey)) dormantByPath.set(dpKey, dp);
        dormantByScopeKeys.add(resolveFrozenScopeKey(dp, taskFactsById, taskCategory));
      }
      const historicalPossibilities = allTaskPossibilities.filter(
        (p) => Boolean(p.concludedAt || p.toFactId || (p.supersededAt && p.claimedAt)),
      );
      const openOrActiveByPath = new Map<string, PossibilityWithSources>();
      for (const possibility of liveOrOpen) {
        const key = possibility.path.trim().toLowerCase();
        if (key && !openOrActiveByPath.has(key)) openOrActiveByPath.set(key, possibility);
      }

      for (const declaration of plan.declare) {
        const declPathKey = declaration.path.trim().toLowerCase();
        const existingByPath = declPathKey ? openOrActiveByPath.get(declPathKey) : undefined;
        if (existingByPath) {
          if (!existingByPath.owner) {
            if (declaration.costProfile) {
              this.options.repos.possibilities.setCostProfile?.(
                existingByPath.id,
                declaration.costProfile,
              );
              existingByPath.costProfile = declaration.costProfile;
            }
            declaredIds.push(existingByPath.id);
            declareIndexToId.push(existingByPath.id);
          } else {
            declareIndexToId.push(undefined);
          }
          continue;
        }
        try {
          const { resolved, unresolved } = graph.resolveFactReferences(taskId, declaration.from);
          let sources = resolved;
          if (sources.length === 0) {
            const latest = taskFacts[taskFacts.length - 1];
            if (!latest) {
              declareIndexToId.push(undefined);
              this.log(
                "warn",
                `failed to declare "${declaration.description}": task has no Facts to anchor to`,
              );
              continue;
            }
            sources = [latest.id];
            this.log(
              "warn",
              `方向 "${declaration.description}" 的来源 Fact 引用无效 (${unresolved.join(", ")})，已锚定到最新 Fact ${latest.id.slice(0, 8)}`,
            );
          } else if (unresolved.length > 0) {
            this.log(
              "warn",
              `方向 "${declaration.description}" 有 ${unresolved.length} 个来源 Fact 引用无效，已忽略: ${unresolved.join(", ")}`,
            );
          }
          const syntheticDecl = {
            id: "__planner_decl__",
            taskId,
            description: declaration.description,
            creator: "main-agent",
            owner: null,
            claimedAt: null,
            lastSeenAt: null,
            toFactId: null,
            toGoalId: null,
            path: declaration.path,
            createdAt: "",
            concludedAt: null,
            supersededAt: null,
            seq: 0,
            sources,
          };
          const dupMatch = liveOrOpen.find((existing) => {
            if (
              existing.description.trim().toLowerCase() ===
              declaration.description.trim().toLowerCase()
            ) {
              return true;
            }
            const sim = descriptionSimilarity(declaration.description, existing.description);
            if (sim.minSize >= 6 && sim.jaccard >= 0.45) {
              return true;
            }
            if (!declPathKey) {
              return shouldSkipDuplicateAtDispatch(syntheticDecl, existing, 0.5, {
                ignoredSourceIds,
              }).skip;
            }
            return false;
          });
          if (dupMatch) {
            if (!dupMatch.owner) {
              if (declaration.costProfile) {
                this.options.repos.possibilities.setCostProfile?.(
                  dupMatch.id,
                  declaration.costProfile,
                );
                dupMatch.costProfile = declaration.costProfile;
              }
              declaredIds.push(dupMatch.id);
              declareIndexToId.push(dupMatch.id);
            } else {
              declareIndexToId.push(undefined);
            }
            continue;
          }
          const histDup = findHistoricalDuplicate({
            candidate: syntheticDecl,
            historicalPossibilities,
            factsById: taskFactsById,
            ignoredSourceIds,
          });
          if (histDup) {
            declareIndexToId.push(undefined);
            this.log(
              "info",
              `task ${taskId} 跳过重复历史方向 "${declaration.description.slice(0, 60)}": ${histDup.reason}`,
            );
            continue;
          }
          if (declPathKey && dormantByPath.has(declPathKey)) {
            declareIndexToId.push(undefined);
            this.log(
              "info",
              `task ${taskId} 暂缓重复声明已冻结分支 (${declaration.path}): 等待突破主链结果`,
            );
            continue;
          }
          const freezeDecl =
            frozenScopes.size > 0 || dormantByScopeKeys.size > 0
              ? shouldFreezeDeclarationByScopes({
                  path: declaration.path,
                  description: declaration.description,
                  resolvedSources: sources,
                  factsById: taskFactsById,
                  lineage: declBreakthroughLineage,
                  frozenScopes,
                  dormantByScopeKeys,
                  ...(taskCategory ? { category: taskCategory } : {}),
                })
              : { freeze: false, byFactId: null, reason: null };
          if (freezeDecl.freeze) {
            const createdDormant = graph.declarePossibility({
              taskId,
              description: declaration.description,
              from: sources,
              path: declaration.path,
              creator: "main-agent",
              dormantAt: now(),
              dormantByFactId: freezeDecl.byFactId,
              dormantReason: freezeDecl.reason ?? "命中已冻结分支范围",
              ...(declaration.costProfile ? { costProfile: declaration.costProfile } : {}),
            });
            const createdDormantWithSources = { ...createdDormant, sources };
            dormantPossibilities.push(createdDormantWithSources);
            if (declPathKey && !dormantByPath.has(declPathKey)) {
              dormantByPath.set(declPathKey, createdDormantWithSources);
            }
            dormantByScopeKeys.add(
              resolveFrozenScopeKey(createdDormantWithSources, taskFactsById, taskCategory),
            );
            declareIndexToId.push(undefined);
            possibilitiesDeclared++;
            this.log(
              "info",
              `task ${taskId} 将新声明 "${declaration.description.slice(0, 60)}" 暂存为已冻结待命 (${freezeDecl.reason ?? "frozen scope"})`,
            );
            continue;
          }
          const created = graph.declarePossibility({
            taskId,
            description: declaration.description,
            from: sources,
            path: declaration.path,
            creator: "main-agent",
            ...(declaration.costProfile ? { costProfile: declaration.costProfile } : {}),
          });
          const createdWithSources = { ...created, sources };
          if (declPathKey && !openOrActiveByPath.has(declPathKey)) {
            openOrActiveByPath.set(declPathKey, createdWithSources);
          }
          liveOrOpen.push(createdWithSources);
          declaredIds.push(created.id);
          declareIndexToId.push(created.id);
          possibilitiesDeclared++;
        } catch (error) {
          declareIndexToId.push(undefined);
          this.log("warn", `failed to declare "${declaration.description}": ${String(error)}`);
        }
      }

      if (declaredIds.length > 0 && this.options.repos.agentRuns.get(plannerAgentId)) {
        this.options.repos.agentRuns.update(plannerAgentId, {
          spawnedPossibilityIds: declaredIds,
        });
        const updatedPlanner = this.options.repos.agentRuns.get(plannerAgentId);
        if (updatedPlanner) {
          this.options.onAgentUpdate?.(updatedPlanner);
        }
      }

      const isBreakthroughRound = activeBreakthroughFocusFacts.length > 0;
      const breakthroughDerivedIds: string[] = [];
      if (grantedBreakthroughFactIds.size > 0) {
        const factProducerMap = new Map<string, PossibilityWithSources>();
        const byId = new Map<string, PossibilityWithSources>(liveOrOpen.map((p) => [p.id, p]));
        for (const p of allTaskPossibilities) {
          if (!byId.has(p.id)) byId.set(p.id, p);
          if (p.toFactId && !factProducerMap.has(p.toFactId)) factProducerMap.set(p.toFactId, p);
          for (const targetId of p.targets ?? []) {
            if (!factProducerMap.has(targetId)) factProducerMap.set(targetId, p);
          }
        }
        const memoInherit = new Map<string, boolean>();
        const factInheritsBreakthrough = (factId: string, seen: Set<string>): boolean => {
          if (grantedBreakthroughFactIds.has(factId) && !exhaustedBreakthroughIds.has(factId)) {
            return true;
          }
          const cached = memoInherit.get(factId);
          if (cached !== undefined) return cached;
          if (seen.has(factId)) return false;
          const producer = factProducerMap.get(factId);
          if (!producer) {
            memoInherit.set(factId, false);
            return false;
          }
          seen.add(factId);
          const res = producer.sources.some((sid) => factInheritsBreakthrough(sid, seen));
          memoInherit.set(factId, res);
          return res;
        };
        const directOpenIds = [...new Set([...declaredIds, ...liveOrOpen.map((p) => p.id)])];
        for (const candidateId of directOpenIds) {
          const item = byId.get(candidateId);
          if (
            !item ||
            item.owner ||
            item.toFactId ||
            item.toGoalId ||
            item.supersededAt ||
            item.dormantAt
          ) {
            continue;
          }
          if (item.sources.some((sid) => factInheritsBreakthrough(sid, new Set()))) {
            breakthroughDerivedIds.push(candidateId);
          }
        }
      }
      if (isBreakthroughRound) {
        activeBreakthroughFocusFacts = [];
      }

      if (selectionMode === "programmatic_cost") {
        // Keep surviving non-duplicate, non-saturated historical open Possibilities in
        // the global Open List so A* minimum-cost scheduling can compare newly declared
        // edges against earlier deferred alternatives without losing candidates.
        const taskPossibilitiesNow = graph.listPossibilities(taskId);
        const taskFactsNow = graph.listFacts(taskId);
        const taskGoalsNow = graph.listGoals(taskId);
        const retractedSet = new Set(this.options.repos.facts.listRetractedIds(taskId));
        const runsForSelector =
          this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
          this.options.repos.agentRuns.listByTask(taskId);
        const remainingTimeBudgetMs = computeRemainingBudgetMs();
        const ranked = rankOpenPossibilitiesByCost({
          possibilities: taskPossibilitiesNow,
          facts: taskFactsNow,
          goals: taskGoalsNow,
          retractedFactIds: retractedSet,
          agentRuns: runsForSelector,
          backgroundTasks: listBgCostRecords(),
          ...(taskCategory ? { category: taskCategory } : {}),
          ...(expectedFlags !== undefined ? { expectedFlagCount: expectedFlags } : {}),
          ...(remainingTimeBudgetMs !== undefined ? { remainingTimeBudgetMs } : {}),
        });
        const nonSaturatedOrderedIds = ranked.ranked
          .filter((r) => !r.saturated)
          .map((r) => r.possibilityId);
        const unmetCount = ranked.ranked.filter((r) => !r.saturated && r.preconditionsUnmet).length;
        // Gate `preconditions_met === false` behind all ready directions so spare
        // concurrent slots in the same round do not prematurely dispatch unready steps.
        if (ranked.readyOrderedIds.length > 0) {
          const freshDeclaredSet = new Set(declaredIds);
          const focusedReadyIds =
            !fastPoolIds && declaredIds.length > 0
              ? ranked.ranked
                  .filter(
                    (r) =>
                      !r.saturated &&
                      !r.preconditionsUnmet &&
                      (freshDeclaredSet.has(r.possibilityId) ||
                        (!r.normalizedProfile.needBruteforce &&
                          (r.totalScore <= 12 ||
                            r.normalizedProfile.goalProximity === "direct_goal" ||
                            r.normalizedProfile.directSignalStrength !== "weak"))),
                  )
                  .map((r) => r.possibilityId)
              : [];
          preferredDispatch =
            focusedReadyIds.length > 0 ? focusedReadyIds : ranked.readyOrderedIds;
          programmaticFallbackIds =
            nonSaturatedOrderedIds.length > preferredDispatch.length
              ? nonSaturatedOrderedIds
              : ranked.orderedIds.length > preferredDispatch.length
                ? ranked.orderedIds
                : [];
        } else {
          preferredDispatch =
            nonSaturatedOrderedIds.length > 0 ? nonSaturatedOrderedIds : ranked.orderedIds;
          programmaticFallbackIds =
            nonSaturatedOrderedIds.length > 0 && ranked.orderedIds.length > nonSaturatedOrderedIds.length
              ? ranked.orderedIds
              : [];
        }
        respectPreferredDispatch = ranked.orderedIds.length > 0;
        if (ranked.ranked.length > 0) {
          const preview = ranked.ranked
            .slice(0, 4)
            .map(
              (r) =>
                `${r.possibilityId.slice(0, 8)}(${r.path || "general"}:f=${r.totalScore.toFixed(1)},g=${r.g.toFixed(1)},h=${r.h.toFixed(1)},k=${r.failureCount}${r.preconditionsUnmet ? ",UNMET" : ""}${r.saturated ? ",SAT" : ""})`,
            )
            .join(" < ");
          this.log(
            "info",
            `task ${taskId} 第 ${rounds} 轮 A* 最小 Cost 排序 (Open=${ranked.ranked.length}${unmetCount > 0 && ranked.readyOrderedIds.length > 0 ? `, 延迟未就绪=${unmetCount}` : ""}): ${preview}`,
          );
        }
      } else {
        const rawPreferred = resolvePlanDispatchIds(plan, declareIndexToId);
        if (breakthroughDerivedIds.length > 0) {
          const derivedSet = new Set(breakthroughDerivedIds);
          const preferredInRaw = rawPreferred.filter((id) => derivedSet.has(id));
          const otherInRaw = rawPreferred.filter((id) => !derivedSet.has(id));
          const remainingDerived = breakthroughDerivedIds.filter((id) => !rawPreferred.includes(id));
          preferredDispatch = [...preferredInRaw, ...remainingDerived, ...otherInRaw];
        } else {
          preferredDispatch = rawPreferred;
        }
        respectPreferredDispatch = plan.dispatch.length > 0 || (isBreakthroughRound && preferredDispatch.length > 0);

        /*
         * Replace, don't accumulate — before this round's dispatch when the
         * planner supplied a declaration set.
         *
         * The planner's declaration represents its current intent: unclaimed older
         * directions omitted from both `declare` and `dispatch` leave the
         * candidate pool rather than consuming dispatch budget.
         */
        const resolveKeepIds = (): Set<string> => {
          const keep = new Set<string>(declaredIds);
          const unclaimed = this.options.repos.possibilities.listUnclaimed(taskId);
          for (const rawId of preferredDispatch) {
            keep.add(rawId);
            for (const candidate of unclaimed) {
              if (
                candidate.id === rawId ||
                candidate.id.startsWith(rawId) ||
                rawId.startsWith(candidate.id)
              ) {
                keep.add(candidate.id);
              }
            }
          }
          return keep;
        };
        if (plan.declare.length > 0) {
          const supersededIds = this.options.repos.possibilities.supersedeUnclaimed(
            taskId,
            [...resolveKeepIds()],
            now(),
          );
          if (supersededIds.length > 0) {
            this.log(
              "info",
              `task ${taskId} 第 ${rounds} 轮替换 ${supersededIds.length} 个未派发的旧探索方向`,
            );
          }
        }
      }
      }

      // Refresh any subagents that settled while Planner was running so freed slots
      // and newly completed Goals take effect before selecting candidates.
      drainSettled();
      if (deferredReason || stopNewDispatches || syncTimeBudget() || syncCostBudget()) {
        break;
      }

      const availableSlots = Math.min(
        Math.max(0, roundMaxDispatch - inFlight.size),
        Math.max(0, maxSubagents - dispatchedSubagents),
      );
      if (availableSlots <= 0) {
        if (inFlight.size > 0) {
          needsWaitForSettledBeforePlan = true;
          continue;
        }
        break;
      }

      // --- 3. Supervise, deduplicate, and pick what to dispatch --------------
      emitPhase("supervising", rounds, `Supervisor 巡检第 ${rounds} 轮探索线`);
      const inspection = await supervisor.inspect(taskId, {
        trigger: "round",
        round: rounds,
        parentAgentId: plannerAgentId,
        preferredDispatch,
        respectPreferredDispatch,
        maxDispatch: availableSlots,
        signal,
      });
      lastSupervisorDecision = inspection.decision;

      if (
        syncTimeBudget() ||
        syncCostBudget() ||
        stopNewDispatches ||
        this.isHalted(taskId, signal, manualControl)
      ) {
        if (signal.aborted && !softBudgetExhausted && !hardBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        }
        break;
      }

      // Catch thresholds crossed during Planning or Supervision before Subagent
      // dispatch (or before breaking cleanly when no candidates remain).
      await triggerAutoHintCheck(rounds, "check");
      if (syncTimeBudget() || syncCostBudget() || stopNewDispatches) {
        break;
      }

      let candidates = inspection.candidates;
      if (candidates.length === 0 && programmaticFallbackIds.length > 0) {
        const fallbackInspection = await supervisor.inspect(taskId, {
          trigger: "round",
          round: rounds,
          parentAgentId: plannerAgentId,
          preferredDispatch: programmaticFallbackIds,
          respectPreferredDispatch: true,
          maxDispatch: availableSlots,
          signal,
        });
        lastSupervisorDecision = fallbackInspection.decision;
        candidates = fallbackInspection.candidates;
      }
      if (candidates.length === 0) {
        if (usedFastPool) {
          forcePlannerNextCycle = true;
          needsWaitForSettledBeforePlan = false;
          continue;
        }
        if (inFlight.size > 0) {
          needsWaitForSettledBeforePlan = true;
          continue;
        }
        if (
          plannerFailedThisRound &&
          consecutivePlannerErrors < 2 &&
          dispatchedSubagents < maxSubagents
        ) {
          this.log(
            "warn",
            `task ${taskId}: 第 ${rounds} 次规划异常且暂无可执行方向，继续重试`,
          );
          continue;
        }
        if (checkAndUnfreezeBreakthroughs(taskCategory, true)) {
          needsWaitForSettledBeforePlan = false;
          continue;
        }
        if (
          !manualControl &&
          !noCandidatesRecoveryAttempted &&
          !softBudgetExhausted &&
          !hardBudgetExhausted &&
          !signal.aborted
        ) {
          noCandidatesRecoveryAttempted = true;
          const allPosNow = this.options.repos.possibilities.listByTaskWithSources(taskId);
          const dormantNow = allPosNow.filter(
            (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
          );
          if (dormantNow.length > 0) {
            graph.unfreezePossibilities(taskId, { ids: dormantNow.map((p) => p.id) });
          }
          if (dormantNow.length > 0 || (startupHasPriorRun && dispatchedSubagents === 0)) {
            forcePlannerNextCycle = true;
            needsWaitForSettledBeforePlan = false;
            lastSupervisorDecision = {
              terminate: lastSupervisorDecision?.terminate ?? [],
              keep: lastSupervisorDecision?.keep ?? [],
              stalled: lastSupervisorDecision?.stalled ?? [],
              replan: true,
              unaddressedGoals: lastSupervisorDecision?.unaddressedGoals ?? [],
              reasoning:
                "当前无可直接派发方向，已解冻休眠分支并强制重规划：请结合最新 Fact 与 Hint 切换攻击面或入口。",
            };
            this.log(
              "warn",
              `task ${taskId}: 暂无可派发方向（休眠分支 ${dormantNow.length} 条），触发一次强制重规划以防止早退`,
            );
            continue;
          }
        }
        stoppedOnNoCandidates = true;
        this.log("warn", `task ${taskId}: 没有可派发的探索方向`);
        break;
      }

      // --- 4. Dispatch into sliding-window slots (no batch barrier) -----------
      const dispatchBatch = candidates.slice(0, availableSlots);
      const taskForRouting = graph.getTask(taskId) ?? initialTask;
      const runtimeForRouting = this.options.getRuntimeSettings?.();
      let routedAgentModel = project?.settings.agentModel;
      if (taskForRouting && (runtimeForRouting || project?.settings)) {
        const routingRuns =
          this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
          this.options.repos.agentRuns.listByTask(taskId);
        const routingCausal = computeCausalDifficulty({
          task: taskForRouting,
          goals: graph.listGoals(taskId),
          facts: graph.listFacts(taskId),
          possibilities: graph.listPossibilities(taskId),
        });
        const diffAssessment = assessActualTaskDifficulty({
          task: taskForRouting,
          causal: routingCausal,
          priorRuns: routingRuns,
          currentRound: rounds,
          previousRoundEffectiveRuns: windowEffectiveRuns,
          isBreakthroughRound: activeBreakthroughFocusFacts.length > 0,
        });
        const resolvedModel = resolveModelForDifficulty({
          tier: diffAssessment.tier,
          ...(project?.settings ? { project: project.settings } : {}),
          ...(runtimeForRouting ? { runtime: runtimeForRouting } : {}),
        });
        routedAgentModel = resolvedModel.model;
        if (
          resolvedModel.model &&
          (resolvedModel.source === "runtime_tier" ||
            resolvedModel.source === "project_tier" ||
            resolvedModel.source === "fallback_tier")
        ) {
          const routedKey = `${diffAssessment.tier}:${resolvedModel.model}`;
          if (lastLoggedRoutedModelKey !== routedKey) {
            lastLoggedRoutedModelKey = routedKey;
            const reasonText =
              diffAssessment.reasons.length > 0 ? ` (${diffAssessment.reasons.join(", ")})` : "";
            this.log(
              "info",
              `task ${taskId}: 实际难度路由 [${diffAssessment.tier}${diffAssessment.escalated ? "↑" : ""}]${reasonText} → 分发解题模型 ${resolvedModel.model}`,
            );
          }
        }
      }
      emitPhase(
        "dispatching",
        rounds,
        `派发 ${dispatchBatch.length} 个探索方向 (总 ${dispatchedSubagents + dispatchBatch.length}/${maxSubagents}, 在途 ${inFlight.size + dispatchBatch.length})`,
      );
      for (const possibility of dispatchBatch) {
        const dispatchId = newId("disp");
        const roundForDispatch = rounds;
        dispatchedSubagents += 1;
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const entry: InFlightDispatch = {
          id: dispatchId,
          possibilityId: possibility.id,
          round: roundForDispatch,
          settled: false,
          donePromise,
        };
        inFlight.set(dispatchId, entry);
        const dispatchRemainingBudgetMs = computeRemainingBudgetMs();
        void orchestrator
          .dispatch({
            taskId,
            possibility,
            round: roundForDispatch,
            plannerAgentId,
            ...(this.options.dynamicSubagentBudget || roundMaxDispatch < maxDispatch
              ? { taskLimitOverride: roundMaxDispatch }
              : {}),
            ...(dispatchRemainingBudgetMs !== undefined
              ? { maxBudgetMs: dispatchRemainingBudgetMs }
              : {}),
            resolveHardRemainingMs: () => hardRemainingTimeMs(),
            resolveExtraBudgetMs: () => {
              if (hardBudgetExhausted || signal.aborted) return 0;
              if (!softBudgetMercyActive) {
                syncTimeBudget();
                syncCostBudget();
              }
              if (!softBudgetMercyActive || hardBudgetExhausted || signal.aborted) return 0;
              return Math.max(0, softBudgetMercyDeadlineMs - Date.now());
            },
            ...(routedAgentModel ? { agentModel: routedAgentModel } : {}),
          })
          .then(
            (res) => {
              entry.result = res;
              if (res.llmErrorKind && !signal.aborted && !deferredReason) {
                const { reachedThreshold, deferKind } = recordLlmError({
                  source: "subagent",
                  kind: res.llmErrorKind,
                  retryExhausted: Boolean(res.llmRetryExhausted),
                });
                if (reachedThreshold) {
                  deferredReason = res.error ?? "Subagent LLM API 连续错误 3 次";
                  deferredErrorKind = deferKind;
                  stopWatchdog();
                  stopNewDispatches = true;
                  this.log(
                    "error",
                    `task ${taskId}: Subagent ${res.agentKey} LLM 错误已达 ${consecutiveLlmErrors} 次（${res.llmErrorKind}），中止同任务其余 Subagent 并将任务移至调度队列末尾: ${deferredReason}`,
                  );
                  const stopReason =
                    res.llmErrorKind === "quota_exhausted"
                      ? "llm_quota_exhausted"
                      : res.llmErrorKind === "auth_error"
                        ? "llm_auth_error"
                        : res.llmErrorKind === "other"
                          ? "llm_error"
                          : "llm_retry_exhausted";
                  orchestrator.stopTaskAgents(taskId, stopReason);
                } else {
                  this.log(
                    "warn",
                    `task ${taskId}: Subagent ${res.agentKey} 遭遇 LLM 错误 (${consecutiveLlmErrors}/${MAX_CONSECUTIVE_LLM_ERRORS}, ${res.llmErrorKind})，保留任务并继续重试: ${res.error ?? res.llmErrorKind}`,
                  );
                }
              }
            },
            (err) => {
              entry.error = err;
            },
          )
          .finally(() => {
            entry.settled = true;
            settledQueue.push(entry);
            const waiter = notifySettled;
            notifySettled = null;
            waiter?.();
            resolveDone();
          });
      }
      emitProgress();
      needsWaitForSettledBeforePlan =
        inFlight.size >= roundMaxDispatch ||
        (!usedFastPool && inFlight.size > 0 && dispatchBatch.length < availableSlots);
    }

    await settleAllInFlight();
    drainSettled(true);

    if (
      rounds > 0 &&
      !deferredReason &&
      !signal.aborted &&
      !this.isHalted(taskId, signal, manualControl) &&
      (manualControl || orchestrator.openGoals(taskId).length > 0)
    ) {
      await triggerAutoHintCheck(rounds, "check");
    }
    } finally {
      stopBudgetHeartbeat();
      budgetCheckSet.delete(recheckBudget);
      if (budgetCheckSet.size === 0) {
        this.activeBudgetChecks.delete(taskId);
      }
      signal.removeEventListener("abort", stopWatchdog);
      stopWatchdog();
      signal.removeEventListener("abort", onSessionAbort);
      stopHintWatchdog();
      stopTimeBudgetTimer();
      clearSoftBudgetMercyTimer();
      if (activeAutoHintPromise) {
        await activeAutoHintPromise;
      }
    }

    const finalTask = this.options.graph.getTask(taskId);
    const completed = finalTask?.status === "completed" || finalTask?.status === "finished";
    const endedByHardBudget = hardBudgetExhausted && !completed;
    const endedBySoftBudget =
      (softBudgetExhausted || softBudgetMercyActive) && !completed && !endedByHardBudget;
    const resolvedSoftKind = softBudgetKind ?? softBudgetMercyKind;
    const resolvedSoftReason = softBudgetReason ?? softBudgetMercyReason;
    if (endedBySoftBudget && !softBudgetExhausted && softBudgetMercyActive) {
      this.log(
        "warn",
        `task ${taskId} 软预算 Mercy Timeout 内在途 Subagent 已自然收尾，结束本轮占用并转为 active 移至队尾`,
      );
    }
    (
      orchestrator as { stopTaskBackgroundProcesses?: (id: string) => number }
    ).stopTaskBackgroundProcesses?.(taskId);
    if (endedBySoftBudget && finalTask && !manualControl) {
      this.options.graph.updateTaskMeta(
        taskId,
        buildTaskSoftBudgetResetMeta(this.options.repos, taskId, now()),
      );
    }
    const maxSubagentsExhausted =
      !completed &&
      !endedBySoftBudget &&
      !endedByHardBudget &&
      !manualControl &&
      !signal.aborted &&
      !deferredReason &&
      !stoppedOnNoCandidates &&
      !circuitBreakerTripped &&
      !this.isHalted(taskId, signal, manualControl) &&
      dispatchedSubagents >= maxSubagents;
    const exitReason: TaskRunExitReason = completed
      ? "completed"
      : endedByHardBudget
        ? hardBudgetKind === "cost"
          ? "hard_cost_budget"
          : "hard_time_budget"
        : endedBySoftBudget
          ? resolvedSoftKind === "cost"
            ? "soft_cost_budget"
            : "soft_time_budget"
          : circuitBreakerTripped
            ? "target_circuit_breaker"
            : !signal.aborted && deferredReason
              ? "llm_deferred"
              : maxSubagentsExhausted
                ? "max_subagents"
                : stoppedOnNoCandidates
                  ? "no_candidates"
                  : signal.aborted
                    ? "aborted"
                    : finalTask?.status === "stopped"
                      ? "stopped"
                      : "aborted";
    if (!completed) {
      this.log(
        "info",
        `task ${taskId} 本轮结束 (exitReason=${exitReason}, rounds=${rounds}, subagents=${dispatchedSubagents}/${maxSubagents}, newGoals=${currentRunNewGoalsCount}, factsAdded=${factsAdded})`,
      );
    }
    return {
      taskId,
      rounds,
      subagentsDispatched: dispatchedSubagents,
      maxSubagents,
      completed,
      exitReason,
      factsAdded,
      possibilitiesDeclared,
      goalsSatisfied,
      ...(endedBySoftBudget
        ? {
            softBudgetExhausted: true,
            ...(resolvedSoftKind ? { softBudgetKind: resolvedSoftKind } : {}),
            ...(resolvedSoftReason ? { softBudgetReason: resolvedSoftReason } : {}),
            ...(resolvedSoftKind === "time" ? { timeBudgetExhausted: true } : {}),
          }
        : {}),
      ...(endedByHardBudget
        ? {
            hardBudgetExhausted: true,
            ...(hardBudgetKind ? { hardBudgetKind } : {}),
            ...(hardBudgetReason ? { hardBudgetReason } : {}),
            ...(hardBudgetKind === "cost"
              ? {
                  costBudgetExhausted: true,
                  ...(hardBudgetReason ? { costBudgetReason: hardBudgetReason } : {}),
                }
              : {}),
          }
        : {}),
      ...(maxSubagentsExhausted
        ? { maxSubagentsExhausted: true, maxRoundsExhausted: true }
        : {}),
      ...(!completed &&
      !endedBySoftBudget &&
      !endedByHardBudget &&
      !signal.aborted &&
      deferredReason
        ? { deferredReason, ...(deferredErrorKind ? { deferredErrorKind } : {}) }
        : {}),
    };
  }

  private isHalted(taskId: string, signal?: AbortSignal, manualControl = false): boolean {
    if (signal?.aborted) return true;
    const status = this.options.graph.getTask(taskId)?.status;
    if (manualControl) {
      return status === "stopped";
    }
    return status === "stopped" || status === "completed" || status === "finished";
  }
}
