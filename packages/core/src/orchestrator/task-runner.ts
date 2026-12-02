import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { newId, now } from "../ids.ts";
import type {
  AgentRunRecord,
  Fact,
  PossibilitySelectionMode,
  PossibilityWithSources,
  TaskRunPhase,
} from "../types.ts";
import type {
  TargetHealthCheckInput,
  TargetHealthCheckResult,
} from "../plugins/target-circuit-breaker.ts";
import {
  hasFetchedPlatformHint,
  measureTaskActiveElapsedMs,
  measureTaskCostUsage,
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
import { ProgressLog } from "../agent/progress-log.ts";
import { computeCausalDifficulty } from "../metrics/causal-difficulty.ts";
import { buildTaskMetrics } from "../metrics/project-metrics.ts";
import { isConvergenceFailureReason } from "../metrics/task-metrics.ts";
import { isBinaryCategory } from "./category.ts";
import {
  resolveInitialDynamicMaxRounds,
  resolveRequeuedMaxRounds,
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
import { LlmPlanner, resolvePlanDispatchIds, type Planner } from "./planner.ts";
import { rankOpenPossibilitiesByCost } from "./possibility-selector.ts";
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
  /** Resolve the active execution time budget in minutes for a Task (`0` = unlimited). */
  resolveTimeBudgetMinutes?: (taskId: string) => number;
  /** Resolve cumulative USD cost budget for a Task (`0` = unlimited). */
  resolveCostBudgetUsd?: (taskId: string) => number;
  /** Resolve cumulative million-token (`M`) budget for a Task (`0` = unlimited). */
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
  /** Maximum number of rounds. */
  maxRounds?: number;
  /** Maximum concurrent dispatches per round. */
  maxDispatchPerRound?: number;
  /**
   * Dynamically scale per-round Subagent concurrency (`1..maxDispatchPerRound`)
   * using live complexity & efficiency metrics. Defaults to `false` (fixed budget).
   */
  dynamicSubagentBudget?: boolean;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
  onAgentUpdate?: (run: AgentRunRecord) => void;
}

export interface TaskRunCallbacks {
  maxRounds?: number;
  /** Optional override for this run's active time budget in minutes (`0` = unlimited). */
  timeBudgetMinutes?: number;
  /** Optional override for this run's cumulative USD cost budget (`0` = unlimited). */
  costBudgetUsd?: number;
  /** Optional override for this run's cumulative million-token budget (`0` = unlimited). */
  tokenBudgetM?: number;
  /** Optional override for this run's Possibility selection mode (`"llm"` or `"programmatic_cost"`). */
  possibilitySelectionMode?: PossibilitySelectionMode;
  /** Allow running even when the Task is already `finished` / `completed` (manual user control). */
  manualControl?: boolean;
  signal?: AbortSignal;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
}

export interface RunSummary {
  taskId: string;
  rounds: number;
  completed: boolean;
  factsAdded: number;
  possibilitiesDeclared: number;
  goalsSatisfied: string[];
  /** Set when aborted/ended early due to exhausted consecutive LLM API retries or quota. */
  deferredReason?: string;
  /** Distinguishes provider quota exhaustion from generic transient retries. */
  deferredErrorKind?: "retry_exhausted" | "quota_exhausted";
  /** True when the run stopped specifically because it reached the `maxRounds` ceiling with open goals. */
  maxRoundsExhausted?: boolean;
  /** True when the run terminated because the Task reached its cumulative active time budget. */
  timeBudgetExhausted?: boolean;
  /** True when the run terminated because the Task reached its USD cost or token budget. */
  costBudgetExhausted?: boolean;
  /** Human-readable explanation when `costBudgetExhausted` is true. */
  costBudgetReason?: string;
}

export class TaskRunner {
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private options: TaskRunnerOptions;
  private readonly activeControllers = new Map<string, Set<AbortController>>();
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
        | "maxRounds"
        | "maxDispatchPerRound"
        | "dynamicSubagentBudget"
        | "possibilitySelectionMode"
        | "resolveTimeBudgetMinutes"
        | "resolveCostBudgetUsd"
        | "resolveTokenBudgetM"
        | "resolvePossibilitySelectionMode"
        | "resolveAutoHintAfterMinutes"
      >
    >,
  ): void {
    this.options = { ...this.options, ...patch };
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
    const baseMaxRounds = runOptions?.maxRounds ?? this.options.maxRounds ?? 10;
    const initialTask = graph.getTask(taskId);
    const expectedFlags = initialTask
      ? inferExpectedFlagCount(
          graph.listGoals(taskId),
          graph.listFacts(taskId),
          initialTask.meta?.flagCount,
        )
      : 1;
    // Multi-flag and difficulty-aware round scaling: keep Run 1 strictly at
    // `initialMaxRounds` (`>= 50% of ceiling`) so slow/underestimated easy tasks
    // release slots cleanly; escalate only when re-queued for a subsequent run.
    const manualControl = Boolean(runOptions?.manualControl);
    const maxRoundsPlan = resolveInitialDynamicMaxRounds({
      baseMaxRounds,
      explicitMaxRounds: runOptions?.maxRounds,
      expectedFlags: expectedFlags ?? 1,
      meta: initialTask?.meta,
    });
    let maxRounds = maxRoundsPlan.initialMaxRounds;
    if (maxRoundsPlan.enabled && initialTask) {
      const priorFacts = graph.listFacts(taskId);
      const priorPossibilities = graph.listPossibilities(taskId);
      const priorAgentRuns = this.options.repos.agentRuns.listByTask(taskId);
      const priorAgentFacts = priorFacts.filter(
        (f) => f.path !== "__origin__" && f.origin === "agent",
      );
      const hasPriorRun =
        priorAgentRuns.length > 0 || priorAgentFacts.length > 0 || priorPossibilities.length > 0;
      if (hasPriorRun) {
        const priorCausal = computeCausalDifficulty({
          task: initialTask,
          goals: graph.listGoals(taskId),
          facts: priorFacts,
          possibilities: priorPossibilities,
        });
        const requeuedDecision = resolveRequeuedMaxRounds({
          plan: maxRoundsPlan,
          hasPriorRun: true,
          priorAgentFactCount: priorAgentFacts.length,
          priorCausal,
        });
        if (requeuedDecision.escalated) {
          maxRounds = requeuedDecision.maxRounds;
          if (requeuedDecision.reason) {
            this.log("info", `task ${taskId} ${requeuedDecision.reason}`);
          }
        } else if (maxRounds !== baseMaxRounds) {
          this.log("info", `task ${taskId} ${maxRoundsPlan.reason}`);
        }
      } else if (maxRounds !== baseMaxRounds) {
        this.log("info", `task ${taskId} ${maxRoundsPlan.reason}`);
      }
    }
    const maxDispatch = this.options.maxDispatchPerRound ?? 3;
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
    let factsAdded = 0;
    let possibilitiesDeclared = 0;
    const goalsSatisfied: string[] = [];
    let lastSupervisorDecision: SupervisorDecision | undefined;
    let deferredReason: string | undefined;
    let deferredErrorKind: "retry_exhausted" | "quota_exhausted" | undefined;
    const MAX_CONSECUTIVE_LLM_ERRORS = 3;
    let consecutiveLlmErrors = 0;
    const recordLlmError = (input: {
      kind?: LlmErrorKind;
      retryExhausted?: boolean;
    }): {
      reachedThreshold: boolean;
      deferKind: "retry_exhausted" | "quota_exhausted";
    } => {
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
    let consecutivePlannerErrors = 0;
    let prevRoundRuns = 0;
    let prevRoundEffectiveRuns = 0;
    let prevRoundTimeoutRuns = 0;
    let prevRoundNetworkOutages = 0;
    let prevRoundFactCount = 0;
    let prevRoundStartFactSeq = 0;
    let lastFactSummary: FactSummaryResult | undefined;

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

    const enforceTimeBudget = !manualControl || runOptions?.timeBudgetMinutes !== undefined;
    let timeBudgetExhausted = false;
    let timeBudgetTimer: NodeJS.Timeout | undefined;
    const stopTimeBudgetTimer = (): void => {
      if (timeBudgetTimer) {
        clearTimeout(timeBudgetTimer);
        timeBudgetTimer = undefined;
      }
    };
    const resolveBudgetMs = (): number => {
      if (!enforceTimeBudget) return 0;
      const raw =
        runOptions?.timeBudgetMinutes ?? this.options.resolveTimeBudgetMinutes?.(taskId) ?? 0;
      return typeof raw === "number" && Number.isFinite(raw) && raw > 0
        ? Math.round(raw * 60_000)
        : 0;
    };
    const syncTimeBudget = (): boolean => {
      if (timeBudgetExhausted) return true;
      if (!enforceTimeBudget || signal.aborted) {
        stopTimeBudgetTimer();
        return false;
      }
      const budgetMs = resolveBudgetMs();
      if (budgetMs <= 0) {
        stopTimeBudgetTimer();
        return false;
      }
      const currentTaskForBudget = graph.getTask(taskId);
      const resetAtMsRaw = currentTaskForBudget?.meta?.timeBudgetResetAt
        ? Date.parse(currentTaskForBudget.meta.timeBudgetResetAt)
        : Number.NaN;
      const budgetSinceMs = Number.isFinite(resetAtMsRaw) ? resetAtMsRaw : undefined;
      const elapsedMs = measureTaskActiveElapsedMs(this.options.repos, taskId, {
        currentRunStartedAtMs: runStartedAtMs,
        ...(budgetSinceMs !== undefined ? { sinceMs: budgetSinceMs } : {}),
      });
      const remainingMs = budgetMs - elapsedMs;
      if (remainingMs <= 0) {
        const current = graph.getTask(taskId);
        if (
          !current ||
          current.status === "completed" ||
          current.status === "finished" ||
          (!manualControl && orchestrator.openGoals(taskId).length === 0)
        ) {
          stopTimeBudgetTimer();
          return false;
        }
        timeBudgetExhausted = true;
        stopTimeBudgetTimer();
        stopHintWatchdog();
        this.log(
          "warn",
          `task ${taskId} 已达到任务时间预算 (${(elapsedMs / 60_000).toFixed(2)}/${(budgetMs / 60_000).toFixed(2)} 分钟)，结束本轮占用并准备移至队尾`,
        );
        orchestrator.stopTaskAgents(taskId, "task_time_budget_exhausted");
        runController.abort("task_time_budget_exhausted");
        return true;
      }
      stopTimeBudgetTimer();
      timeBudgetTimer = setTimeout(() => {
        syncTimeBudget();
      }, Math.min(remainingMs, 0x7fffffff));
      return false;
    };

    const enforceCostBudget =
      !manualControl ||
      runOptions?.costBudgetUsd !== undefined ||
      runOptions?.tokenBudgetM !== undefined;
    let costBudgetExhausted = false;
    let costBudgetReason: string | undefined;
    const resolveCostLimits = (): { costUsd: number; tokenM: number } => {
      if (!enforceCostBudget) return { costUsd: 0, tokenM: 0 };
      const rawUsd = runOptions?.costBudgetUsd ?? this.options.resolveCostBudgetUsd?.(taskId) ?? 0;
      const rawTokenM = runOptions?.tokenBudgetM ?? this.options.resolveTokenBudgetM?.(taskId) ?? 0;
      return {
        costUsd: typeof rawUsd === "number" && Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0,
        tokenM:
          typeof rawTokenM === "number" && Number.isFinite(rawTokenM) && rawTokenM > 0
            ? rawTokenM
            : 0,
      };
    };
    const syncCostBudget = (): boolean => {
      if (costBudgetExhausted) return true;
      if (!enforceCostBudget || signal.aborted) return false;
      const limits = resolveCostLimits();
      if (limits.costUsd <= 0 && limits.tokenM <= 0) return false;
      const usage = measureTaskCostUsage(this.options.repos, taskId);
      const hitUsd = limits.costUsd > 0 && usage.totalCostUsd >= limits.costUsd;
      const hitToken = limits.tokenM > 0 && usage.totalTokensM >= limits.tokenM;
      if (!hitUsd && !hitToken) return false;
      const current = graph.getTask(taskId);
      if (
        !current ||
        current.status === "completed" ||
        current.status === "finished" ||
        (!manualControl && orchestrator.openGoals(taskId).length === 0)
      ) {
        return false;
      }
      costBudgetExhausted = true;
      const reasons: string[] = [];
      if (hitUsd) {
        reasons.push(`USD $${usage.totalCostUsd.toFixed(4)} / $${limits.costUsd.toFixed(4)}`);
      }
      if (hitToken) {
        reasons.push(`Token ${usage.totalTokensM.toFixed(3)}M / ${limits.tokenM.toFixed(3)}M`);
      }
      costBudgetReason = reasons.join(", ");
      stopTimeBudgetTimer();
      stopHintWatchdog();
      this.log(
        "warn",
        `task ${taskId} 已达到任务 Cost 预算上限 (${costBudgetReason})，安全中止并停止后续调度`,
      );
      orchestrator.stopTaskAgents(taskId, "task_cost_budget_exhausted");
      runController.abort("task_cost_budget_exhausted");
      return true;
    };

    const syncAutoHintDeadline = (): void => {
      stopAutoHintDeadlineTimer();
      if (!this.options.maybeAutoFetchHint || !this.options.resolveAutoHintAfterMinutes) return;
      if (this.isHalted(taskId, signal, manualControl)) return;
      if (hasFetchedPlatformHint(graph.listFacts(taskId))) return;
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

    try {
    syncTimeBudget();
    syncCostBudget();
    syncAutoHintDeadline();
    while (rounds < maxRounds) {
      if (syncTimeBudget() || syncCostBudget()) {
        break;
      }
      if (signal.aborted) {
        if (!timeBudgetExhausted && !costBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        }
        break;
      }
      rounds++;
      this.options.onRound?.(rounds);
      runOptions?.onRound?.(rounds);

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

      // --- 1. Read the graph ------------------------------------------------
      const openGoals = orchestrator.openGoals(taskId);
      if (openGoals.length === 0 && !manualControl) {
        graph.syncTaskCompletion(taskId);
        break;
      }
      if (rounds >= 2 && this.options.checkTargetHealth) {
        try {
          const allFacts = graph.listFacts(taskId);
          const recentFacts: Fact[] = allFacts.filter((f) => f.seq > prevRoundStartFactSeq);
          const recentRuns = this.options.repos.agentRuns
            .listByTask(taskId)
            .filter((r) => r.kind === "subagent" && r.round === rounds - 1);
          const health = await this.options.checkTargetHealth({
            taskId,
            round: rounds,
            previousRoundFactCount: prevRoundFactCount,
            previousRoundEffectiveRuns: prevRoundEffectiveRuns,
            previousRoundTimeoutRuns: prevRoundTimeoutRuns,
            previousRoundNetworkOutages: prevRoundNetworkOutages,
            recentFacts,
            recentRuns,
            signal,
          });
          if (!health.healthy && health.tripped) {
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
      const roundStartFactSeq = state.facts.reduce((max, f) => Math.max(max, f.seq), 0);

      // --- 2. Plan ----------------------------------------------------------
      emitPhase("planning", rounds, `规划第 ${rounds} 轮探索`);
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
      let plannerSucceeded = false;
      const taskCategory =
        typeof (orchestrator as { resolveTaskCategory?: (id: string) => string | undefined })
          .resolveTaskCategory === "function"
          ? orchestrator.resolveTaskCategory(taskId)
          : undefined;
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
      const intelHints =
        typeof (orchestrator as { activeIntelHints?: (category?: string) => string[] })
          .activeIntelHints === "function"
          ? orchestrator.activeIntelHints(taskCategory)
          : [];
      const selectionMode: PossibilitySelectionMode =
        runOptions?.possibilitySelectionMode ??
        this.options.resolvePossibilitySelectionMode?.(taskId) ??
        this.options.possibilitySelectionMode ??
        "llm";
      while (!timeBudgetExhausted && !costBudgetExhausted && !this.isHalted(taskId, signal, manualControl)) {
        plannerAgentId = newId("planner");
        sessionPlannerIds.add(plannerAgentId);
        try {
          if (this.options.factSummarizer) {
            emitPhase("planning", rounds, `压缩第 ${rounds} 轮事实摘要`);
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
              emitPhase("planning", rounds, `规划第 ${rounds} 轮探索`);
            }
          }
          // Re-check auto-hint right before planning (or wait for an in-flight
          // watchdog check) and refresh `state` so the Planner receives any hint
          // fetched during summarization or target health checks.
          if (this.options.factSummarizer || activeAutoHintPromise) {
            await triggerAutoHintCheck(rounds, "check");
            state = orchestrator.readTaskState(taskId);
          }
          const assets = orchestrator.readTaskAssets(taskId);
          const progressTail = this.options.workspaces
            ? new ProgressLog(this.options.workspaces.taskRoot(taskId)).read()
            : "";
          plan = await activePlanner.plan({
            taskId,
            taskTitle: task.title,
            goals: state.goals,
            facts: state.facts,
            possibilities: state.possibilities,
            assets,
            ...(taskCategory ? { category: taskCategory } : {}),
            ...(intelHints.length > 0 ? { intelHints } : {}),
            ...(task.meta?.containerEpoch !== undefined
              ? { containerEpoch: task.meta.containerEpoch }
              : {}),
            ...(progressTail.trim().length > 0 ? { progressTail } : {}),
            ...(lastFactSummary ? { factSummary: lastFactSummary } : {}),
            round: rounds,
            maxDispatch,
            possibilitySelectionMode: selectionMode,
            agentId: plannerAgentId,
            signal,
            ...(manualControl ? { manualControl: true } : {}),
            ...(lastSupervisorDecision ? { supervisorFeedback: lastSupervisorDecision } : {}),
            ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
          });
          consecutivePlannerErrors = 0;
          plannerSucceeded = true;
          if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
          break;
        } catch (error) {
          if (timeBudgetExhausted || costBudgetExhausted || this.isHalted(taskId, signal, manualControl)) {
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

      if (deferredReason || timeBudgetExhausted || costBudgetExhausted) {
        break;
      }

      if (
        this.isHalted(taskId, signal, manualControl) ||
        (!manualControl && orchestrator.openGoals(taskId).length === 0)
      ) {
        if (!manualControl && orchestrator.openGoals(taskId).length === 0) {
          graph.syncTaskCompletion(taskId);
        } else if (signal.aborted && !timeBudgetExhausted && !costBudgetExhausted) {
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
      const allTaskPossibilities = this.options.repos.possibilities.listByTaskWithSources(taskId);
      const liveOrOpen = allTaskPossibilities.filter(
        (p) => !p.toFactId && !p.toGoalId && !p.supersededAt,
      );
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

      let preferredDispatch: string[];
      let respectPreferredDispatch: boolean;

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
        const ranked = rankOpenPossibilitiesByCost({
          possibilities: taskPossibilitiesNow,
          facts: taskFactsNow,
          goals: taskGoalsNow,
          retractedFactIds: retractedSet,
          agentRuns: runsForSelector,
          ...(taskCategory ? { category: taskCategory } : {}),
          ...(expectedFlags !== undefined ? { expectedFlagCount: expectedFlags } : {}),
        });
        preferredDispatch = ranked.orderedIds;
        respectPreferredDispatch = ranked.orderedIds.length > 0;
        if (ranked.ranked.length > 0) {
          const preview = ranked.ranked
            .slice(0, 4)
            .map(
              (r) =>
                `${r.possibilityId.slice(0, 8)}(${r.path || "general"}:f=${r.totalScore.toFixed(1)},g=${r.g.toFixed(1)},h=${r.h.toFixed(1)},k=${r.failureCount}${r.saturated ? ",SAT" : ""})`,
            )
            .join(" < ");
          this.log(
            "info",
            `task ${taskId} 第 ${rounds} 轮 A* 最小 Cost 排序 (Open=${ranked.ranked.length}): ${preview}`,
          );
        }
      } else {
        preferredDispatch = resolvePlanDispatchIds(plan, declareIndexToId);
        respectPreferredDispatch = plan.dispatch.length > 0;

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

      // Optional dynamic per-round Subagent concurrency based on live complexity/efficiency.
      let roundMaxDispatch = maxDispatch;
      if (this.options.dynamicSubagentBudget) {
        const liveMetrics = buildTaskMetrics(this.options.repos, taskId);
        if (liveMetrics) {
          const openPossibilities = this.options.repos.possibilities.listUnclaimed(taskId);
          const taskAssets = this.options.repos.assets.listForTask(task.projectId, taskId);
          const budget = resolveRoundSubagentBudget({
            round: rounds,
            baseMaxDispatch: maxDispatch,
            taskCategory: liveMetrics.category,
            ...(task.meta?.difficulty ? { taskDifficulty: task.meta.difficulty } : {}),
            ...(task.meta?.score !== undefined ? { taskScore: task.meta.score } : {}),
            initialServiceAssetsCount: taskAssets.filter(
              (a) => a.kind === "host" || a.kind === "service" || a.kind === "url",
            ).length,
            taskMetrics: liveMetrics,
            previousRoundRuns: prevRoundRuns,
            previousRoundEffectiveRuns: prevRoundEffectiveRuns,
            openPossibilityCount: openPossibilities.length,
          });
          roundMaxDispatch = budget.maxDispatch;
          this.log(
            "info",
            `task ${taskId} 第 ${rounds} 轮动态并发配额: ${roundMaxDispatch}/${maxDispatch}（${budget.reason}）`,
          );
        }
      }

      // --- 3. Supervise, deduplicate, and pick what to dispatch --------------
      emitPhase("supervising", rounds, `Supervisor 巡检第 ${rounds} 轮探索线`);
      const inspection = await supervisor.inspect(taskId, {
        trigger: "round",
        round: rounds,
        parentAgentId: plannerAgentId,
        preferredDispatch,
        respectPreferredDispatch,
        maxDispatch: roundMaxDispatch,
        signal,
      });
      lastSupervisorDecision = inspection.decision;

      if (syncTimeBudget() || syncCostBudget() || this.isHalted(taskId, signal, manualControl)) {
        if (signal.aborted && !timeBudgetExhausted && !costBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        }
        break;
      }

      // Catch thresholds crossed during Planning or Supervision before Subagent
      // dispatch (or before breaking cleanly when no candidates remain).
      await triggerAutoHintCheck(rounds, "check");
      if (syncTimeBudget() || syncCostBudget()) {
        break;
      }

      const candidates = inspection.candidates;
      if (candidates.length === 0) {
        if (plannerFailedThisRound && consecutivePlannerErrors < 2 && rounds < maxRounds) {
          this.log(
            "warn",
            `task ${taskId}: 第 ${rounds} 轮 Planner 输出异常且暂无可执行方向，下一轮重试`,
          );
          continue;
        }
        stoppedOnNoCandidates = true;
        this.log("warn", `task ${taskId}: 没有可派发的探索方向`);
        break;
      }

      // --- 4. Dispatch concurrently + live Supervisor watchdog --------------
      emitPhase("dispatching", rounds, `并发派发 ${candidates.length} 个探索方向`);
      let watchdogTimer: NodeJS.Timeout | undefined;
      let watchdogInFlight = false;
      const stopWatchdog = (): void => {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = undefined;
        }
      };
      signal.addEventListener("abort", stopWatchdog, { once: true });
      if (watchdogMs > 0 && Number.isFinite(watchdogMs) && !signal.aborted) {
        watchdogTimer = setInterval(() => {
          if (watchdogInFlight || this.isHalted(taskId, signal)) return;
          watchdogInFlight = true;
          void supervisor
            .inspect(taskId, {
              trigger: "watchdog",
              round: rounds,
              parentAgentId: plannerAgentId,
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

      let results: Awaited<ReturnType<Orchestrator["dispatch"]>>[];
      let roundHadSubagentLlmError = false;
      try {
        results = await Promise.all(
          candidates.map((possibility) =>
            orchestrator
              .dispatch({
                taskId,
                possibility,
                round: rounds,
                plannerAgentId,
                ...(this.options.dynamicSubagentBudget
                  ? { taskLimitOverride: roundMaxDispatch }
                  : {}),
                ...(project?.settings.agentModel
                  ? { agentModel: project.settings.agentModel }
                  : {}),
              })
              .then((res) => {
                if (res.llmErrorKind) {
                  roundHadSubagentLlmError = true;
                }
                if (res.llmErrorKind && !signal.aborted && !deferredReason) {
                  const { reachedThreshold, deferKind } = recordLlmError({
                    kind: res.llmErrorKind,
                    retryExhausted: Boolean(res.llmRetryExhausted),
                  });
                  if (reachedThreshold) {
                    deferredReason = res.error ?? "Subagent LLM API 连续错误 3 次";
                    deferredErrorKind = deferKind;
                    stopWatchdog();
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
                return res;
              }),
          ),
        );
      } finally {
        signal.removeEventListener("abort", stopWatchdog);
        stopWatchdog();
      }
      if (!roundHadSubagentLlmError && (results.length > 0 || plannerSucceeded)) {
        consecutiveLlmErrors = 0;
      }
      const liveDifficulty =
        results.length > 0
          ? computeCausalDifficulty({
              task,
              goals: graph.listGoals(taskId),
              facts: graph.listFacts(taskId),
              possibilities: graph.listPossibilities(taskId),
            })
          : undefined;
      const winningFactSet = new Set(liveDifficulty?.winningFactIds ?? []);
      const winningPossibilitySet = new Set(liveDifficulty?.winningPossibilityIds ?? []);

      prevRoundRuns = results.length;
      prevRoundEffectiveRuns = 0;
      prevRoundTimeoutRuns = 0;
      prevRoundNetworkOutages = 0;
      prevRoundFactCount = 0;
      prevRoundStartFactSeq = roundStartFactSeq;
      for (const result of results) {
        factsAdded += result.committed.length;
        prevRoundFactCount += result.committed.length;
        possibilitiesDeclared += result.newPossibilities.length;
        if (result.timedOut || result.stopReason === "timeout") {
          prevRoundTimeoutRuns += 1;
        }
        if (result.hadNetworkOutage) {
          prevRoundNetworkOutages += 1;
        }
        const isConvergenceFailure = isConvergenceFailureReason(result.stopReason, result.error);
        const advancedGoalOrCriticalPath =
          result.claimedGoalIds.length > 0 ||
          winningPossibilitySet.has(result.possibilityId) ||
          result.committed.some((f) => winningFactSet.has(f.id));
        if (advancedGoalOrCriticalPath || (!isConvergenceFailure && result.committed.length > 0)) {
          prevRoundEffectiveRuns += 1;
        }
      }

      const collectSatisfiedGoals = (): void => {
        for (const goal of graph.listGoals(taskId)) {
          if (goal.satisfied && !goalsSatisfied.includes(goal.id)) {
            goalsSatisfied.push(goal.id);
          }
        }
      };

      if (this.isHalted(taskId, signal, manualControl)) {
        collectSatisfiedGoals();
        const current = graph.getTask(taskId);
        if (!manualControl && (current?.status === "completed" || current?.status === "finished")) {
          this.log("info", `task ${taskId} 全部 Goal 已满足`);
        } else if (signal.aborted && !timeBudgetExhausted && !costBudgetExhausted) {
          this.log("info", `task ${taskId} 已暂停`);
        } else if (!timeBudgetExhausted && !costBudgetExhausted) {
          this.log("info", `task ${taskId} 已停止`);
        }
        break;
      }

      if (syncTimeBudget() || syncCostBudget()) {
        break;
      }

      // --- 5. Check completion ------------------------------------------------
      emitPhase("checking", rounds, "检验 Goal 完成条件");
      collectSatisfiedGoals();
      if (!manualControl) {
        graph.syncTaskCompletion(taskId);

        const updated = graph.getTask(taskId);
        if (updated?.status === "completed" || updated?.status === "finished") {
          deferredReason = undefined;
          deferredErrorKind = undefined;
          this.log("info", `task ${taskId} 全部 Goal 已满足`);
          break;
        }
      }

      if (deferredReason) {
        break;
      }
    }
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
      signal.removeEventListener("abort", onSessionAbort);
      stopHintWatchdog();
      stopTimeBudgetTimer();
      if (activeAutoHintPromise) {
        await activeAutoHintPromise;
      }
    }

    const finalTask = this.options.graph.getTask(taskId);
    const completed = finalTask?.status === "completed" || finalTask?.status === "finished";
    const endedByTimeBudget = timeBudgetExhausted && !completed;
    const endedByCostBudget = costBudgetExhausted && !completed;
    if (endedByTimeBudget && finalTask && !manualControl) {
      this.options.graph.updateTaskMeta(taskId, { timeBudgetResetAt: now() });
    }
    const maxRoundsExhausted =
      !completed &&
      !endedByTimeBudget &&
      !endedByCostBudget &&
      !manualControl &&
      !signal.aborted &&
      !deferredReason &&
      !stoppedOnNoCandidates &&
      !this.isHalted(taskId, signal, manualControl) &&
      rounds >= maxRounds;
    (
      orchestrator as { stopTaskBackgroundProcesses?: (id: string) => number }
    ).stopTaskBackgroundProcesses?.(taskId);
    return {
      taskId,
      rounds,
      completed,
      factsAdded,
      possibilitiesDeclared,
      goalsSatisfied,
      ...(endedByTimeBudget ? { timeBudgetExhausted: true } : {}),
      ...(endedByCostBudget
        ? {
            costBudgetExhausted: true,
            ...(costBudgetReason ? { costBudgetReason } : {}),
          }
        : {}),
      ...(maxRoundsExhausted ? { maxRoundsExhausted: true } : {}),
      ...(!completed && !endedByTimeBudget && !endedByCostBudget && !signal.aborted && deferredReason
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
