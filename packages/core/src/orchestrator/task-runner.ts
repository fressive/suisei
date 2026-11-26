import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { newId, now } from "../ids.ts";
import type { AgentRunRecord, Fact, PossibilityWithSources, TaskRunPhase } from "../types.ts";
import type {
  TargetHealthCheckInput,
  TargetHealthCheckResult,
} from "../plugins/target-circuit-breaker.ts";
import {
  descriptionSimilarity,
  findHistoricalDuplicate,
  originFactIds,
  shouldSkipDuplicateAtDispatch,
  type SupervisorDecision,
} from "../supervisor/supervisor.ts";
import {
  isLlmAuthError,
  isLlmDeferrableError,
  isLlmQuotaExhaustedError,
} from "../agent/llm-errors.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { computeCausalDifficulty } from "../metrics/causal-difficulty.ts";
import { buildTaskMetrics } from "../metrics/project-metrics.ts";
import { isConvergenceFailureReason } from "../metrics/task-metrics.ts";
import { isBinaryCategory } from "./category.ts";
import { computeCoverage, renderCoverageSection } from "./coverage.ts";
import { resolveRoundSubagentBudget } from "./dynamic-budget.ts";
import { inferExpectedFlagCount } from "./flag-candidates.ts";
import type { FactSummarizer, FactSummaryResult } from "./fact-summarizer.ts";
import { Orchestrator } from "./orchestrator.ts";
import { LlmPlanner, resolvePlanDispatchIds, type Planner } from "./planner.ts";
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
  /** Task workspaces, used to surface recent `progress.log` context into the Planner. */
  workspaces?: WorkspaceManager;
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
      Pick<TaskRunnerOptions, "maxRounds" | "maxDispatchPerRound" | "dynamicSubagentBudget">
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

    const promise = this.executeRun(taskId, controller.signal, runOptions);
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
    runOptions?: TaskRunCallbacks,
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
    // Multi-flag penetration tasks need room beyond the default 10 rounds unless
    // the caller pinned a smaller explicit test ceiling.
    const manualControl = Boolean(runOptions?.manualControl);
    const maxRounds =
      runOptions?.maxRounds === undefined && expectedFlags > 1 && baseMaxRounds >= 10
        ? Math.max(baseMaxRounds, Math.min(20, expectedFlags * 4))
        : baseMaxRounds;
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
    let rounds = 0;
    let factsAdded = 0;
    let possibilitiesDeclared = 0;
    const goalsSatisfied: string[] = [];
    let lastSupervisorDecision: SupervisorDecision | undefined;
    let deferredReason: string | undefined;
    let deferredErrorKind: "retry_exhausted" | "quota_exhausted" | undefined;
    let fatalLlmError = false;
    let stoppedOnNoCandidates = false;
    let consecutivePlannerErrors = 0;
    let prevRoundRuns = 0;
    let prevRoundEffectiveRuns = 0;
    let prevRoundTimeoutRuns = 0;
    let prevRoundNetworkOutages = 0;
    let prevRoundFactCount = 0;
    let prevRoundStartFactSeq = 0;
    let lastFactSummary: FactSummaryResult | undefined;

    while (rounds < maxRounds) {
      if (signal.aborted) {
        this.log("info", `task ${taskId} 已暂停`);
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
      if (this.options.maybeAutoFetchHint) {
        await this.options
          .maybeAutoFetchHint({
            taskId,
            round: rounds,
            runStartedAtMs,
            sessionPlannerIds,
            signal,
          })
          .catch((err) => {
            this.log(
              "warn",
              `auto-hint check failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
      const state = orchestrator.readTaskState(taskId);
      const roundStartFactSeq = state.facts.reduce((max, f) => Math.max(max, f.seq), 0);

      // --- 2. Plan ----------------------------------------------------------
      emitPhase("planning", rounds, `规划第 ${rounds} 轮探索`);
      const project = graph.getProject(task.projectId);
      const plannerAgentId = newId("planner");
      sessionPlannerIds.add(plannerAgentId);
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
      const intelHints =
        typeof (orchestrator as { activeIntelHints?: (category?: string) => string[] })
          .activeIntelHints === "function"
          ? orchestrator.activeIntelHints(taskCategory)
          : [];
      const coverageSection = renderCoverageSection(
        computeCoverage({
          facts: state.facts,
          possibilities: state.possibilities,
          goals: state.goals,
          ...(taskCategory ? { category: taskCategory } : {}),
          expectedFlagCount: inferExpectedFlagCount(state.goals, state.facts, task.meta?.flagCount),
        }),
      ).join("\n");
      try {
        if (this.options.factSummarizer) {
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
            if (isLlmDeferrableError(sumErr) || isLlmAuthError(sumErr)) {
              throw sumErr;
            }
            this.log(
              "warn",
              `fact summarizer failed (falling back to raw facts): ${
                sumErr instanceof Error ? sumErr.message : String(sumErr)
              }`,
            );
          }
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
          ...(coverageSection ? { coverageSection } : {}),
          ...(intelHints.length > 0 ? { intelHints } : {}),
          ...(task.meta?.containerEpoch !== undefined
            ? { containerEpoch: task.meta.containerEpoch }
            : {}),
          ...(progressTail.trim().length > 0 ? { progressTail } : {}),
          ...(lastFactSummary ? { factSummary: lastFactSummary } : {}),
          round: rounds,
          maxDispatch,
          agentId: plannerAgentId,
          signal,
          ...(manualControl ? { manualControl: true } : {}),
          ...(lastSupervisorDecision ? { supervisorFeedback: lastSupervisorDecision } : {}),
          ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
        });
        consecutivePlannerErrors = 0;
        if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
      } catch (error) {
        if (isLlmDeferrableError(error) && !signal.aborted) {
          deferredReason = error instanceof Error ? error.message : String(error);
          deferredErrorKind = isLlmQuotaExhaustedError(error)
            ? "quota_exhausted"
            : "retry_exhausted";
          const label =
            deferredErrorKind === "quota_exhausted"
              ? "Planner 触发 LLM 配额/用量上限，中止本轮并将任务移至调度队列末尾"
              : "Planner LLM API 连续重试失败，中止本轮并将任务移至调度队列末尾";
          this.log("error", `task ${taskId}: ${label}: ${deferredReason}`);
          break;
        }
        if (isLlmAuthError(error) && !signal.aborted) {
          const msg = error instanceof Error ? error.message : String(error);
          this.log(
            "error",
            `task ${taskId}: Planner 遭遇 LLM 鉴权/权限错误，立即中止任务运行: ${msg}`,
          );
          fatalLlmError = true;
          break;
        }
        plannerFailedThisRound = true;
        consecutivePlannerErrors += 1;
        this.log("error", `planner failed: ${String(error)}`);
      }

      if (
        this.isHalted(taskId, signal, manualControl) ||
        (!manualControl && orchestrator.openGoals(taskId).length === 0)
      ) {
        if (!manualControl && orchestrator.openGoals(taskId).length === 0) {
          graph.syncTaskCompletion(taskId);
        } else if (signal.aborted) {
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

      const preferredDispatch = resolvePlanDispatchIds(plan, declareIndexToId);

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
        respectPreferredDispatch: plan.dispatch.length > 0,
        maxDispatch: roundMaxDispatch,
        signal,
      });
      lastSupervisorDecision = inspection.decision;

      if (this.isHalted(taskId, signal, manualControl)) {
        if (signal.aborted) {
          this.log("info", `task ${taskId} 已暂停`);
        }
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
      const watchdogMs = this.options.watchdogIntervalMs ?? 20_000;
      let watchdogTimer: NodeJS.Timeout | undefined;
      let watchdogInFlight = false;
      let autoHintInFlight = false;
      const stopWatchdog = (): void => {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = undefined;
        }
      };
      signal.addEventListener("abort", stopWatchdog, { once: true });
      if (watchdogMs > 0 && Number.isFinite(watchdogMs) && !signal.aborted) {
        watchdogTimer = setInterval(() => {
          if (this.options.maybeAutoFetchHint && !autoHintInFlight && !this.isHalted(taskId, signal)) {
            autoHintInFlight = true;
            void this.options
              .maybeAutoFetchHint({
                taskId,
                round: rounds,
                runStartedAtMs,
                sessionPlannerIds,
                signal,
              })
              .catch((err) => {
                this.log(
                  "warn",
                  `auto-hint watchdog failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              })
              .finally(() => {
                autoHintInFlight = false;
              });
          }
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
                if (res.llmErrorKind === "auth_error" && !signal.aborted && !fatalLlmError) {
                  fatalLlmError = true;
                  stopWatchdog();
                  this.log(
                    "error",
                    `task ${taskId}: Subagent ${res.agentKey} 触发 LLM 鉴权失败，立即中止任务运行: ${
                      res.error ?? "auth error"
                    }`,
                  );
                  orchestrator.stopTaskAgents(taskId, "llm_auth_error");
                } else if (
                  (res.llmRetryExhausted || res.llmErrorKind === "quota_exhausted") &&
                  !signal.aborted &&
                  !deferredReason &&
                  !fatalLlmError
                ) {
                  deferredReason = res.error ?? "Subagent LLM API 连续重试失败";
                  deferredErrorKind =
                    res.llmErrorKind === "quota_exhausted" ? "quota_exhausted" : "retry_exhausted";
                  stopWatchdog();
                  const label =
                    deferredErrorKind === "quota_exhausted"
                      ? "触发 LLM 配额/用量上限"
                      : "LLM API 连续重试失败";
                  this.log(
                    "error",
                    `task ${taskId}: Subagent ${res.agentKey} ${label}，中止同任务其余 Subagent 并将任务移至调度队列末尾: ${deferredReason}`,
                  );
                  orchestrator.stopTaskAgents(
                    taskId,
                    deferredErrorKind === "quota_exhausted"
                      ? "llm_quota_exhausted"
                      : "llm_retry_exhausted",
                  );
                }
                return res;
              }),
          ),
        );
      } finally {
        signal.removeEventListener("abort", stopWatchdog);
        stopWatchdog();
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
        } else if (signal.aborted) {
          this.log("info", `task ${taskId} 已暂停`);
        } else {
          this.log("info", `task ${taskId} 已停止`);
        }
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
          fatalLlmError = false;
          this.log("info", `task ${taskId} 全部 Goal 已满足`);
          break;
        }
      }

      if (deferredReason || fatalLlmError) {
        break;
      }
    }

    const finalTask = this.options.graph.getTask(taskId);
    const completed = finalTask?.status === "completed" || finalTask?.status === "finished";
    const maxRoundsExhausted =
      !completed &&
      !manualControl &&
      !signal.aborted &&
      !fatalLlmError &&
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
      ...(maxRoundsExhausted ? { maxRoundsExhausted: true } : {}),
      ...(!completed && !signal.aborted && !fatalLlmError && deferredReason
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
