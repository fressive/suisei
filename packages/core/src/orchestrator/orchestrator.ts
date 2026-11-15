import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PluginRegistry } from "../plugins/types.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { assembleContext, type AssembledContext } from "../context/context.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { createSubagentSession, runPrompt, type AgentSessionHandle } from "../agent/pi-runtime.ts";
import {
  buildDiscoveryPrompt,
  buildInterruptedSummaryPrompt,
  hasInterruptedHistory,
  type InterruptedStopReason,
} from "../agent/prompts.ts";
import { parseSubmission } from "../agent/parse-submission.ts";
import { ProgressLog, type ProgressEntry } from "../agent/progress-log.ts";
import { createProgressTool } from "../agent/progress-tool.ts";
import { createSubmitResultTool } from "../checker/submit-result-tool.ts";
import { createContainerTool, createSubmitFlagTool } from "../plugins/container-tool.ts";
import { commitCandidates } from "./commit-candidates.ts";
import {
  mergeAgentTranscripts,
  serializeAgentMessages,
  trackSessionTranscript,
} from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Asset,
  AssetKind,
  Fact,
  Goal,
  Possibility,
  PossibilityWithSources,
  ThinkingLevel,
} from "../types.ts";
import { ConcurrencyLimiter, type ConcurrencyConfig } from "./concurrency.ts";
import { WorkspaceManager } from "./workspace.ts";

/**
 * Orchestrator — the main agent loop (spec §2, §4.1).
 *
 * The main agent is the scheduler *and* the single writer to the Fact graph.
 * Its loop is:
 *
 *   1. read the Task's graph, active exploration lines, and goals
 *   2. decide which line to push, declare a Possibility
 *   3. dispatch a Subagent, building its prompt from scope + delta
 *   4. validate the Subagent's candidate Facts, then commit them
 *   5. judge goals with a checker, seal the ones that pass
 *
 * Subagents never write to the graph. Their candidates are validated here and
 * only land if they pass.
 */

export type TaskStopReason =
  | "goal_satisfied"
  | "task_stopped"
  | "supervisor_terminated"
  | "supervisor_stalled";

interface ActiveSubagent {
  taskId: string;
  agentKey: string;
  controller: AbortController;
  handle?: { abort(): Promise<void> };
  stopReason?: TaskStopReason;
  wrapUpTimer?: NodeJS.Timeout;
  finalizing?: boolean;
  summaryAbort?: () => void;
}

export interface OrchestratorOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  workspaces: WorkspaceManager;
  concurrency?: ConcurrencyConfig;
  /** Model used by exploring Subagents. */
  agentModel?: string;
  /** Thinking level for exploring Subagents. */
  thinkingLevel?: ThinkingLevel;
  /** Provider name used for the provider-level concurrency limit. */
  provider?: string;
  /** Per-Subagent timeout. */
  timeoutMs?: number;
  /** Timeout budget (ms) for post-timeout/interruption Fact summarization. */
  summaryTimeoutMs?: number;
  /**
   * Grace window (ms) given to the winning Subagent to emit its final summary
   * after `submit_result` passes all remaining open Goals before aborting it.
   */
  goalWrapUpGraceMs?: number;
  /** Shared Pi ModelRuntime resolver for custom providers and credentials. */
  getModelRuntime?: () => Promise<ModelRuntime>;
  /**
   * The plugin registry, used to reach platform providers.
   *
   * Platform capabilities are exposed to agents as tools, not as shell
   * commands — the agent asks the plugin directly.
   */
  plugins?: PluginRegistry;
  /** Called when an agent run is created, updated mid-stream, or finished. */
  onAgentUpdate?: (run: AgentRunRecord) => void;
  /** Called immediately when all remaining Goals of a Task pass verification. */
  onAllGoalsPassed?: (taskId: string) => void;
  /** Called for logging. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface DispatchOptions {
  taskId: string;
  possibility: PossibilityWithSources;
  /** Agent identifier. Defaults to a generated one. */
  agentKey?: string;
  /** Optional model override for this dispatch (e.g. from project settings). */
  agentModel?: string;
  /** Optional thinking level override for this dispatch. */
  thinkingLevel?: ThinkingLevel;
  /** TaskRunner round index for lineage/display. */
  round?: number;
  /** Planner run id that triggered this round, used when Possibility creator is `main-agent`. */
  plannerAgentId?: string;
}

export interface DispatchResult {
  agentKey: string;
  possibilityId: string;
  /** Facts that landed in the graph. */
  committed: Fact[];
  /** Facts that were rejected during validation. */
  rejected: Array<{ content: string; reason: string }>;
  /** Possibilities declared by the Subagent. */
  newPossibilities: Possibility[];
  /** Whether the agent believed a Goal was achieved. */
  claimedGoalIds: string[];
  timedOut: boolean;
  error?: string;
}

export class Orchestrator {
  private readonly limiter: ConcurrencyLimiter;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly activeByTask = new Map<string, Map<string, ActiveSubagent>>();
  private readonly passedGoalsByTask = new Map<string, Set<string>>();
  private readonly notifiedAllGoalsPassed = new Set<string>();

  private options: OrchestratorOptions;

  constructor(options: OrchestratorOptions) {
    this.options = { ...options };
    this.limiter = new ConcurrencyLimiter(options.concurrency);
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  get concurrency(): ConcurrencyLimiter {
    return this.limiter;
  }

  /** Update mutable runtime options (models, provider, timeout, concurrency). */
  updateOptions(
    patch: Partial<
      Pick<OrchestratorOptions, "agentModel" | "thinkingLevel" | "provider" | "timeoutMs">
    > & { concurrency?: Partial<ConcurrencyConfig> },
  ): void {
    const { concurrency, ...rest } = patch;
    this.options = { ...this.options, ...rest };
    if (concurrency) {
      this.limiter.updateConfig(concurrency);
    }
  }

  /**
   * Abort all active or queued Subagents running for `taskId`.
   *
   * Returns the number of newly signalled Subagents.
   */
  stopTaskAgents(
    taskId: string,
    reason: TaskStopReason = "task_stopped",
    options?: { excludeAgentKey?: string },
  ): number {
    const active = this.activeByTask.get(taskId);
    if (!active || active.size === 0) return 0;

    let stopped = 0;
    for (const [key, entry] of active) {
      if (options?.excludeAgentKey === key) continue;
      if (entry.finalizing) {
        if (reason === "goal_satisfied") {
          entry.summaryAbort?.();
        }
        continue;
      }
      if (entry.stopReason) continue;
      this.abortSubagent(entry, reason);
      stopped += 1;
    }

    if (stopped > 0) {
      const why = reason === "goal_satisfied" ? "任务已达成 Goal" : "任务已停止";
      this.log("info", `${why}，正在终止 task ${taskId} 的 ${stopped} 个运行/等待中 Subagent`);
    }
    return stopped;
  }

  /**
   * Abort a single active or queued Subagent by its `agentKey`.
   *
   * Used by the Supervisor when a line overlaps another better-informed line
   * or has stalled. Returns `true` if a live Subagent was signalled.
   */
  stopSubagent(
    taskId: string,
    agentKey: string,
    reason: TaskStopReason = "supervisor_terminated",
  ): boolean {
    const entry = this.activeByTask.get(taskId)?.get(agentKey);
    if (!entry || entry.stopReason || entry.finalizing) return false;
    this.abortSubagent(entry, reason);
    return true;
  }

  private registerActiveAgent(taskId: string, agentKey: string): ActiveSubagent {
    const entry: ActiveSubagent = {
      taskId,
      agentKey,
      controller: new AbortController(),
    };
    let taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) {
      taskAgents = new Map();
      this.activeByTask.set(taskId, taskAgents);
    }
    taskAgents.set(agentKey, entry);
    return entry;
  }

  private unregisterActiveAgent(entry: ActiveSubagent): void {
    this.clearWrapUpTimer(entry);
    const taskAgents = this.activeByTask.get(entry.taskId);
    if (!taskAgents) return;
    taskAgents.delete(entry.agentKey);
    if (taskAgents.size === 0) {
      this.activeByTask.delete(entry.taskId);
      this.passedGoalsByTask.delete(entry.taskId);
      this.notifiedAllGoalsPassed.delete(entry.taskId);
    }
  }

  private notifyAllGoalsPassed(taskId: string, excludeAgentKey: string): void {
    this.stopTaskAgents(taskId, "goal_satisfied", { excludeAgentKey });
    if (this.notifiedAllGoalsPassed.has(taskId)) return;
    this.notifiedAllGoalsPassed.add(taskId);
    this.options.onAllGoalsPassed?.(taskId);
  }

  private abortSubagent(entry: ActiveSubagent, reason: TaskStopReason): void {
    this.clearWrapUpTimer(entry);
    entry.stopReason = reason;
    entry.controller.abort(reason);
    if (entry.handle) {
      void entry.handle.abort().catch(() => undefined);
    }
  }

  private clearWrapUpTimer(entry: ActiveSubagent): void {
    if (!entry.wrapUpTimer) return;
    clearTimeout(entry.wrapUpTimer);
    entry.wrapUpTimer = undefined;
  }

  private startWrapUpGraceTimer(entry: ActiveSubagent): void {
    if (entry.wrapUpTimer || entry.stopReason) return;
    const graceMs = Math.max(0, this.options.goalWrapUpGraceMs ?? 10_000);
    entry.wrapUpTimer = setTimeout(() => {
      entry.wrapUpTimer = undefined;
      if (entry.stopReason) return;
      this.log("warn", `agent ${entry.agentKey}: 达成 Goal 后收尾超时，正在终止会话`);
      this.abortSubagent(entry, "goal_satisfied");
    }, graceMs);
  }

  private isTaskHalted(taskId: string): boolean {
    const status = this.options.graph.getTask(taskId)?.status;
    return status === "stopped" || status === "completed" || status === "finished";
  }

  private markGoalPassedInFlight(taskId: string, goalId: string): boolean {
    let passed = this.passedGoalsByTask.get(taskId);
    if (!passed) {
      passed = new Set();
      this.passedGoalsByTask.set(taskId, passed);
    }
    passed.add(goalId);
    return this.areAllTaskGoalsCovered(taskId);
  }

  private areAllTaskGoalsCovered(taskId: string): boolean {
    const goals = this.options.graph.listGoals(taskId);
    if (goals.length === 0) return false;
    const passed = this.passedGoalsByTask.get(taskId);
    return goals.every((goal) => goal.satisfied || passed?.has(goal.id) === true);
  }

  // -------------------------------------------------------------------------
  // Reading the graph
  // -------------------------------------------------------------------------

  /** Everything the main agent needs to decide what to do next. */
  readTaskState(taskId: string) {
    const graph = this.options.graph;
    const task = graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    const goals = graph.listGoals(taskId);
    const facts = graph.listFacts(taskId);
    const possibilities = graph.listPossibilities(taskId);
    const refs = graph.listRefs(taskId);
    const branches = graph.listBranches(taskId);
    return { task, goals, facts, possibilities, refs, branches };
  }

  /** Goals that are still open. */
  openGoals(taskId: string): Goal[] {
    return this.options.graph.listGoals(taskId).filter((goal) => !goal.satisfied);
  }

  /**
   * How an agent can reach its Goals' checkers, and how it can obtain the
   * target it needs.
   *
   * This is what makes a platform-driven workflow usable: on a platform whose
   * target address only exists once a container is started, the agent has to
   * be told which command starts it — otherwise it has no address to attack.
   *
   * The hints are per-Task because the commands are Task-scoped (they need
   * the Task's `externalId`).
   */
  private checkerHints(taskId: string): string | undefined {
    const hints: string[] = [];

    // The `submit_result` tool is the primary path — the checker re-tests
    // the result rather than judging the agent's word for it.
    hints.push("调用 `submit_result` 工具提交结果，checker 会独立复测并返回判定。");

    // Platform access is a tool, never a shell command. An earlier version
    // told the agent to run `suisei tsec start <task-id>`; that binary is not
    // on the agent's PATH, so the command failed and the agent went looking
    // for the CLI — ending up reading the framework's own source and
    // database. The `container` tool replaces it.
    const task = this.options.graph.getTask(taskId);
    if (task?.externalId) {
      hints.push(
        "",
        "本任务来自外部平台。入口地址需要先用工具启动容器才能获得：",
        "- 调用 `container` 工具，action 传 `start`，它会返回入口地址",
        "- 做完调用 `container` 工具，action 传 `close`，释放资源（平台同时最多开 3 个）",
        "",
        "**不要用 shell 去跑平台 CLI** —— 平台能力都以工具形式提供。",
      );
    }

    return hints.join("\n");
  }

  /**
   * The platform tools for a Task, when it is bound to a platform.
   *
   * `container` manages the target's lifecycle; `submit_flag` hands a flag to
   * the platform to judge. Both replace what used to be shell commands.
   */
  private platformTools(taskId: string): ToolDefinition[] {
    const plugins = this.options.plugins;
    if (!plugins) return [];
    const task = this.options.graph.getTask(taskId);
    if (!task?.externalId) return [];

    const project = this.options.graph.getProject(task.projectId);
    const platform = project?.settings.platform;
    if (!platform) return [];

    const resolveConfig = () => ({
      kind: platform.kind,
      config: {
        baseUrl: platform.baseUrl,
        token: platform.token ?? "",
        ...(platform.teamId ? { teamId: platform.teamId } : {}),
      },
    });

    return [
      createContainerTool({
        graph: this.options.graph,
        providers: plugins.providers,
        taskId,
        resolveConfig,
        resolveExternalId: () => task.externalId ?? undefined,
        recordAddresses: (id, addresses) => {
          this.recordContainerAddresses(id, addresses);
        },
      }),
      createSubmitFlagTool({
        graph: this.options.graph,
        providers: plugins.providers,
        taskId,
        resolveConfig,
        resolveExternalId: () => task.externalId ?? undefined,
      }),
    ];
  }

  /**
   * Record the container's addresses as Assets and Facts.
   *
   * The agent needs the address in its next turn's context; a Fact is the
   * only way it gets there.
   */
  private recordContainerAddresses(taskId: string, addresses: string[]): void {
    const task = this.options.graph.getTask(taskId);
    if (!task) return;
    const code = task.externalId ?? "container";
    for (const address of addresses) {
      const asset = this.options.graph.createAsset({
        projectId: task.projectId,
        kind: "host",
        name: address,
        meta: { unique_code: code },
        state: "alive",
      });
      this.options.graph.addFact({
        taskId,
        content: `靶场容器已就绪，入口地址 ${address}`,
        path: `recon/${code}`,
        assetId: asset.id,
        origin: "external",
      });
    }
  }

  // -------------------------------------------------------------------------
  // Dispatching
  // -------------------------------------------------------------------------

  /**
   * Dispatch a Subagent onto a Possibility.
   *
   * The Subagent explores and produces *candidates*; nothing it produces
   * touches the graph until it has been validated here.
   */
  async dispatch(options: DispatchOptions): Promise<DispatchResult> {
    const { graph, repos, workspaces, checker } = this.options;
    const agentKey = options.agentKey ?? newId("agent");
    const possibility = options.possibility;
    const provider = this.options.provider ?? "default";

    const result: DispatchResult = {
      agentKey,
      possibilityId: possibility.id,
      committed: [],
      rejected: [],
      newPossibilities: [],
      claimedGoalIds: [],
      timedOut: false,
    };

    if (this.isTaskHalted(possibility.taskId)) {
      result.error = "task halted";
      return result;
    }

    // Claim the Possibility. Losing the race means another dispatcher won.
    if (!graph.claimPossibility(possibility.id, agentKey)) {
      this.log("warn", `possibility ${possibility.id} was claimed elsewhere`);
      result.error = "already claimed";
      return result;
    }

    const entry = this.registerActiveAgent(possibility.taskId, agentKey);
    const shouldPersistRun = Boolean(repos.tasks.get(possibility.taskId));
    let slotAcquired = false;
    let runPersisted = false;
    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    let context: AssembledContext | undefined;
    let goals: Goal[] = [];
    let assets: Array<{ id: string; name: string; kind: string; state: string }> = [];
    let workspace: string | undefined;
    let model: string | undefined;
    let thinkingLevel: ThinkingLevel | undefined;
    let modelRuntime: ModelRuntime | undefined;
    let runStarted = false;
    let lastText: string | undefined;
    const ownProgressEntries: ProgressEntry[] = [];

    const emitAgentUpdate = (): void => {
      if (!shouldPersistRun) return;
      const latest = repos.agentRuns.get(agentKey);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    try {
      if (this.isTaskHalted(possibility.taskId)) {
        entry.stopReason = this.inferAbortReason(entry);
        graph.releasePossibility(possibility.id);
        if (entry.stopReason === "task_stopped") result.error = "任务已停止";
        return result;
      }

      try {
        await this.limiter.acquire(possibility.taskId, provider, entry.controller.signal);
        slotAcquired = true;
      } catch (error) {
        graph.releasePossibility(possibility.id);
        if (entry.stopReason || entry.controller.signal.aborted) {
          const reason = this.inferAbortReason(entry);
          const errMsg = this.stopReasonError(reason);
          if (errMsg) result.error = errMsg;
          return result;
        }
        throw error;
      }

      if (
        entry.stopReason ||
        entry.controller.signal.aborted ||
        this.isTaskHalted(possibility.taskId)
      ) {
        const reason = this.inferAbortReason(entry);
        graph.releasePossibility(possibility.id);
        const errMsg = this.stopReasonError(reason);
        if (errMsg) result.error = errMsg;
        return result;
      }

      model = options.agentModel || this.options.agentModel;
      thinkingLevel = options.thinkingLevel || this.options.thinkingLevel;
      const creatorAgent =
        possibility.creator &&
        possibility.creator !== "main-agent" &&
        possibility.creator !== "operator"
          ? repos.agentRuns.get(possibility.creator)
          : undefined;
      const plannerAgent = options.plannerAgentId
        ? repos.agentRuns.get(options.plannerAgentId)
        : undefined;
      const parentAgentId = creatorAgent?.id ?? plannerAgent?.id ?? null;

      if (shouldPersistRun) {
        repos.agentRuns.create({
          id: agentKey,
          taskId: possibility.taskId,
          kind: "subagent",
          parentAgentId,
          possibilityId: possibility.id,
          possibilityDescription: possibility.description,
          possibilityPath: possibility.path,
          derivedFromCreator: possibility.creator,
          round: options.round ?? null,
          model: model ?? null,
          status: "running",
          startedAt: now(),
          finishedAt: null,
          error: null,
          factIds: [],
          spawnedPossibilityIds: [],
          claimedGoalIds: [],
          messages: [],
        });
        runPersisted = true;
        emitAgentUpdate();
      }

      workspace = workspaces.ensure(possibility.taskId);
      // The progress log lives at the Task root, beside `workspace/`
      // and `artifacts/` (spec §3.4).
      const progressDir = workspaces.taskRoot(possibility.taskId);
      const progress = new ProgressLog(progressDir);

      // Build the prompt: scope + delta + directive.
      context = assembleContext({
        repos,
        taskId: possibility.taskId,
        possibility,
        agentKey,
      });
      goals = this.openGoals(possibility.taskId);
      assets = this.taskAssets(possibility.taskId);
      const prompt = buildDiscoveryPrompt({
        possibility,
        taskId: possibility.taskId,
        context,
        goals,
        assets,
        workspace,
        progressLogPath: progress.path,
        checkerHints: this.checkerHints(possibility.taskId),
      });

      // Verdicts the Subagent collected through `submit_result`. The tool
      // itself writes nothing; the main agent commits them once the agent
      // has finished and its Facts are in the graph.
      const pendingJudgments: Array<{
        goalId: string;
        result: string;
        detail?: string;
        passed: boolean;
        reason: string;
      }> = [];

      modelRuntime = this.options.getModelRuntime
        ? await this.options.getModelRuntime()
        : undefined;
      handle = await createSubagentSession({
        cwd: workspace,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        customTools: [
          // The progress tool makes the "write progress in real time"
          // requirement mechanical rather than aspirational, and acts as a
          // live heartbeat for the supervisor.
          createProgressTool({
            dir: progressDir,
            agentKey,
            onRecord: (progressEntry) => {
              ownProgressEntries.push(progressEntry);
              if (!entry.stopReason && !entry.controller.signal.aborted) {
                graph.touchPossibility(possibility.id);
              }
            },
          }),
          // The result tool lets the Subagent ask for a verdict mid-run.
          createSubmitResultTool({
            checker,
            goals,
            signal: entry.controller.signal,
            onVerdict: (verdict) => {
              pendingJudgments.push(verdict);
              if (!verdict.passed) return;
              const allPassed = this.markGoalPassedInFlight(possibility.taskId, verdict.goalId);
              if (!allPassed) return;
              this.log(
                "info",
                `agent ${agentKey}: task ${possibility.taskId} 的全部 Goal 已通过验证，正在停止同任务其余 Subagent 并触发资源回收`,
              );
              this.notifyAllGoalsPassed(possibility.taskId, agentKey);
              this.startWrapUpGraceTimer(entry);
            },
            shouldStopAfterPass: () => this.areAllTaskGoalsCovered(possibility.taskId),
          }),
          // Platform capabilities, as tools. The agent must never reach for
          // a shell command to talk to the platform — an earlier version
          // told it to run `suisei tsec start`, which does not exist on the
          // agent's PATH, and the agent went off reading the framework's
          // own source and database to find it.
          ...this.platformTools(possibility.taskId),
        ],
      });
      entry.handle = handle;

      if (
        entry.stopReason ||
        entry.controller.signal.aborted ||
        this.isTaskHalted(possibility.taskId)
      ) {
        return await this.finalizeInterruptedRun({
          reason: this.inferAbortReason(entry),
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      if (shouldPersistRun) {
        untrack = trackSessionTranscript(handle, (messages) => {
          if (!entry.stopReason && !entry.controller.signal.aborted) {
            graph.touchPossibility(possibility.id);
          }
          repos.agentRuns.update(agentKey, { messages });
          emitAgentUpdate();
        });
      } else {
        untrack = handle.session.subscribe((event) => {
          if (
            (event.type === "message_end" ||
              event.type === "tool_execution_end" ||
              event.type === "agent_end") &&
            !entry.stopReason &&
            !entry.controller.signal.aborted
          ) {
            graph.touchPossibility(possibility.id);
          }
        });
      }

      // Run with timeout and cancellation support. On interruption without a
      // passed verdict, summarize verified intermediate findings if any.
      runStarted = true;
      const text = await this.awaitPrompt(
        runPrompt(handle, prompt),
        this.options.timeoutMs ?? 15 * 60 * 1000,
        handle,
        entry,
        result,
      );
      lastText = text;
      this.clearWrapUpTimer(entry);

      const hasPassedVerdict = pendingJudgments.some((v) => v.passed);

      if (result.timedOut && !hasPassedVerdict) {
        return await this.finalizeInterruptedRun({
          reason: "timeout",
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      const stoppedExternally =
        entry.stopReason === "task_stopped" ||
        (!entry.stopReason && graph.getTask(possibility.taskId)?.status === "stopped");
      if (stoppedExternally) {
        return await this.finalizeInterruptedRun({
          reason: "task_stopped",
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      if (
        (entry.stopReason === "goal_satisfied" ||
          entry.stopReason === "supervisor_terminated" ||
          entry.stopReason === "supervisor_stalled") &&
        !hasPassedVerdict
      ) {
        return await this.finalizeInterruptedRun({
          reason: entry.stopReason,
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      // Record what the agent has seen, so the next delta is correct.
      graph.markSeen(agentKey, context.seenFactIds);

      await this.commitCandidates(result, possibility, text);

      // Conclude the dispatched Possibility with *all* Facts it produced
      // BEFORE running/committing checker verdicts. Otherwise, if a verdict
      // passed mid-run, the checker consumes the still-open exploration
      // Possibility as its Goal-sealing edge — leaving every discovered Fact
      // and the judgment Fact without causal edges.
      const stored = graph.getPossibility(possibility.id);
      if (result.committed.length > 0 && stored && !stored.toFactId && !stored.toGoalId) {
        graph.concludePossibility({
          possibilityId: possibility.id,
          factIds: result.committed.map((fact) => fact.id),
        });
      }

      // Commit the verdicts the Subagent collected through `submit_result`.
      // This happens after both the candidate Facts and the exploration
      // conclusions are in the graph, so CheckerService keeps the
      // exploration edge, links evidence -> judgment Fact, and seals the
      // Goal with a dedicated sealing edge.
      const judged = new Set(pendingJudgments.map((v) => v.goalId));
      await this.commitPendingJudgments(result, pendingJudgments, possibility);

      // The fallback: a Subagent that produced a result but never called
      // `submit_result`. Goals already covered by a tool verdict are
      // skipped, so nothing is judged twice; skip if halted or timed out.
      if (!entry.stopReason && !result.timedOut && !this.isTaskHalted(possibility.taskId)) {
        await this.judgeOpenGoals(result, goals, possibility, judged);
      }

      // Cover the fallback `judgeOpenGoals` win path too: if all Goals are now
      // satisfied, stop sibling Subagents and notify resource reclamation hooks.
      if (result.claimedGoalIds.length > 0 && this.areAllTaskGoalsCovered(possibility.taskId)) {
        this.notifyAllGoalsPassed(possibility.taskId, agentKey);
      }

      // A Possibility that produced no Fact is still open — the line was
      // explored but not resolved. Release the claim so another agent
      // can pick it up, and so the next round can retry it.
      const after = graph.getPossibility(possibility.id);
      if (after && !after.toFactId && !after.toGoalId) {
        graph.releasePossibility(possibility.id);
      }

      if (runPersisted) {
        repos.agentRuns.update(agentKey, {
          status: "completed",
          finishedAt: now(),
          error: null,
          factIds: result.committed.map((f) => f.id),
          spawnedPossibilityIds: result.newPossibilities.map((p) => p.id),
          claimedGoalIds: result.claimedGoalIds,
          messages: serializeAgentMessages(handle.session.messages),
        });
        emitAgentUpdate();
      }
      return result;
    } catch (error) {
      if (result.timedOut || entry.stopReason || entry.controller.signal.aborted) {
        return await this.finalizeInterruptedRun({
          reason: result.timedOut ? "timeout" : this.inferAbortReason(entry),
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          ...(handle ? { handle } : {}),
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          lastText: lastText ?? handle?.lastText(),
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }
      result.error = error instanceof Error ? error.message : String(error);
      this.log("error", `agent ${agentKey} failed: ${result.error}`);
      // Release the claim so another agent can pick the line up.
      graph.releasePossibility(possibility.id);
      if (runPersisted) {
        repos.agentRuns.update(agentKey, {
          status: "failed",
          finishedAt: now(),
          error: result.error,
          ...(handle ? { messages: serializeAgentMessages(handle.session.messages) } : {}),
        });
        emitAgentUpdate();
      }
      return result;
    } finally {
      untrack?.();
      this.unregisterActiveAgent(entry);
      handle?.dispose();
      if (slotAcquired) {
        this.limiter.release(possibility.taskId, provider);
      }
    }
  }

  /**
   * Validate and commit the Subagent's candidates.
   *
   * The whole batch is discarded if any entry is invalid — "宁可少一条，
   * 不可脏一条" (spec §4.3).
   */
  /**
   * Commit the verdicts the Subagent collected through `submit_result`.
   *
   * The tool itself wrote nothing — this is where the main agent (the single
   * writer) records the judgment as a Fact and seals the Goal.
   *
   * A verdict that already passed is not re-judged: the checker ran once in
   * the tool, and running it again could re-submit a flag or re-run a
   * re-test. The recorded reason is the checker's, so the audit trail stays
   * truthful.
   */
  private async commitPendingJudgments(
    result: DispatchResult,
    pending: Array<{
      goalId: string;
      result: string;
      detail?: string;
      passed: boolean;
      reason: string;
    }>,
    possibility: Possibility,
  ): Promise<void> {
    const { graph, checker } = this.options;
    const taskId = possibility.taskId;

    for (const verdict of pending) {
      const goal = graph.getGoal(verdict.goalId);
      if (!goal || goal.satisfied) continue;

      // Record the verdict the checker already gave. The checker does not
      // run again — a CTF submission or a re-test is not free, and a
      // platform may rate-limit repeated submits.
      const evidenceFactIds = this.selectEvidenceFactIds(
        result.committed,
        possibility,
        verdict.result,
      );
      const outcome = await checker.commitVerdict({
        taskId,
        goalId: goal.id,
        passed: verdict.passed,
        reason: verdict.reason,
        possibilityId: possibility.id,
        evidenceFactIds,
        checkedBy: result.agentKey,
      });

      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      } else {
        this.log("info", `goal ${goal.id} 判定未通过: ${outcome.reason}`);
      }
    }
  }

  private async commitCandidates(
    result: DispatchResult,
    possibility: Possibility,
    text: string,
  ): Promise<void> {
    const { graph, repos } = this.options;
    const task = graph.getTask(possibility.taskId);
    if (!task) return;

    const committed = await commitCandidates({
      graph,
      repos,
      taskId: possibility.taskId,
      agentKey: result.agentKey,
      text,
      resolveAsset: (reference) => this.resolveAsset(task.projectId, reference),
    });

    result.committed = committed.written;
    result.rejected = committed.rejections;
    for (const id of committed.possibilities) {
      const declared = graph.getPossibility(id);
      if (declared) result.newPossibilities.push(declared);
    }

    if (committed.rejections.length > 0) {
      this.log(
        "warn",
        `agent ${result.agentKey}: 丢弃 ${committed.rejections.length} 条非法候选 (${committed.rejections
          .map((r) => r.reason)
          .join("; ")})`,
      );
    }
  }

  /**
   * The fallback judgment, for a Subagent that produced a result but never
   * called `submit_result`.
   *
   * Only Goals that no tool verdict already covered are judged here — a
   * Goal judged twice could re-submit a flag or re-run a re-test.
   */
  private async judgeOpenGoals(
    result: DispatchResult,
    goals: Goal[],
    possibility: Possibility,
    alreadyJudged: Set<string>,
  ): Promise<void> {
    const { checker } = this.options;
    const taskId = possibility.taskId;

    // The candidate the Subagent produced, if any.
    const candidateAnswer = this.extractCandidate(result.committed);
    if (!candidateAnswer) return;

    for (const goal of goals) {
      if (goal.satisfied) continue;
      if (alreadyJudged.has(goal.id)) continue;
      // A manual Goal has no automated referee — an external marker seals it.
      if (goal.checkerKind === "manual") continue;

      const evidenceFactIds = this.selectEvidenceFactIds(
        result.committed,
        possibility,
        candidateAnswer,
      );
      const outcome = await checker.check({
        taskId,
        goalId: goal.id,
        result: candidateAnswer,
        possibilityId: possibility.id,
        evidenceFactIds,
        checkedBy: result.agentKey,
      });
      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      }
    }
  }

  /**
   * Pick the most specific supporting Fact(s) for a Goal judgment: prefer
   * committed Facts mentioning the submitted result, falling back to all
   * committed Facts or the Possibility's own source Facts.
   */
  private selectEvidenceFactIds(
    committed: Fact[],
    possibility: Possibility,
    submittedResult?: string,
  ): string[] {
    if (committed.length > 0) {
      const needle = submittedResult?.trim().toLowerCase();
      if (needle) {
        const matched = committed
          .filter((fact) => fact.content.toLowerCase().includes(needle))
          .map((fact) => fact.id);
        if (matched.length > 0) return matched;
      }
      return committed.map((fact) => fact.id);
    }
    return this.options.repos.possibilities.listSources(possibility.id);
  }

  /**
   * Pull a candidate answer out of the produced Facts.
   *
   * Flags are conventionally wrapped in `flag{...}`; prefer such a Fact.
   */
  private extractCandidate(facts: Fact[]): string | null {
    for (const fact of facts) {
      const match = /flag\{[^}]+\}/i.exec(fact.content);
      if (match) return match[0];
    }
    return facts.length > 0 ? facts[facts.length - 1]!.content : null;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve an asset reference from an agent's Fact.
   *
   * Agents name assets by id or by name. A name that matches nothing is
   * *registered* rather than rejected: discovering a host is exactly the
   * kind of thing an exploration agent should be able to report, and
   * dropping the Fact because the target was not yet in the table would
   * throw away the finding.
   *
   * The kind is inferred from the name when possible, so `10.0.0.5` becomes
   * a `host` and `example.com` a `domain`.
   */
  private resolveAsset(projectId: string, reference: string): Asset {
    const { graph } = this.options;
    const assets = graph.listAssets(projectId);

    // By id.
    const byId = assets.find((asset) => asset.id === reference);
    if (byId) return byId;

    // By name.
    const byName = assets.find((asset) => asset.name === reference);
    if (byName) return byName;

    // New asset — register it.
    return graph.createAsset({
      projectId,
      kind: inferAssetKind(reference),
      name: reference,
      state: "unknown",
    });
  }

  private taskAssets(taskId: string): Asset[] {
    const task = this.options.graph.getTask(taskId);
    if (!task) return [];
    return this.options.graph.listAssets(task.projectId);
  }

  private inferAbortReason(entry: ActiveSubagent): TaskStopReason {
    if (entry.stopReason) return entry.stopReason;
    return this.options.graph.getTask(entry.taskId)?.status === "stopped"
      ? "task_stopped"
      : "goal_satisfied";
  }

  private stopReasonError(reason: TaskStopReason): string | undefined {
    switch (reason) {
      case "task_stopped":
        return "任务已停止";
      case "supervisor_terminated":
        return "被 Supervisor 终止：探索方向重复";
      case "supervisor_stalled":
        return "被 Supervisor 回收：探索长时间停滞";
      case "goal_satisfied":
        return undefined;
    }
  }

  private async finalizeInterruptedRun(options: {
    reason: "timeout" | TaskStopReason;
    entry: ActiveSubagent;
    possibility: PossibilityWithSources;
    agentKey: string;
    result: DispatchResult;
    shouldPersistRun: boolean;
    handle?: AgentSessionHandle;
    untrack?: () => void;
    runStarted: boolean;
    progressEntries: ProgressEntry[];
    lastText?: string;
    context?: AssembledContext;
    goals: Goal[];
    assets: Array<{ id: string; name: string; kind: string; state: string }>;
    workspace?: string;
    model?: string;
    modelRuntime?: ModelRuntime;
    thinkingLevel?: ThinkingLevel;
    emitAgentUpdate: () => void;
  }): Promise<DispatchResult> {
    const { graph, repos } = this.options;
    options.entry.finalizing = true;
    options.untrack?.();

    const rawMessages = options.handle
      ? serializeAgentMessages(options.handle.session.messages)
      : undefined;
    let messages = rawMessages;

    const shouldSummarize =
      options.reason !== "goal_satisfied" &&
      options.runStarted &&
      options.workspace !== undefined &&
      !this.areAllTaskGoalsCovered(options.possibility.taskId) &&
      hasInterruptedHistory({
        messages: rawMessages ?? [],
        progressEntries: options.progressEntries,
        lastText: options.lastText,
      });

    if (shouldSummarize && options.workspace) {
      const summary = await this.summarizeInterruptedRun({
        reason: options.reason as InterruptedStopReason,
        entry: options.entry,
        possibility: options.possibility,
        taskId: options.possibility.taskId,
        rawMessages: rawMessages ?? [],
        progressEntries: options.progressEntries,
        lastText: options.lastText,
        goals: options.goals,
        assets: options.assets,
        workspace: options.workspace,
        model: options.model,
        modelRuntime: options.modelRuntime,
        thinkingLevel: options.thinkingLevel,
      });
      if (summary.summaryMessages.length > 0) {
        messages = mergeAgentTranscripts(rawMessages ?? [], summary.summaryMessages);
      }
      if (summary.text.trim().length > 0) {
        if (options.context) {
          graph.markSeen(options.agentKey, options.context.seenFactIds);
        }
        await this.commitCandidates(options.result, options.possibility, summary.text);
        const stored = graph.getPossibility(options.possibility.id);
        if (options.result.committed.length > 0 && stored && !stored.toFactId && !stored.toGoalId) {
          graph.concludePossibility({
            possibilityId: options.possibility.id,
            factIds: options.result.committed.map((fact) => fact.id),
          });
          this.log(
            "info",
            `agent ${options.agentKey} 在 ${options.reason} 后总结沉淀 ${options.result.committed.length} 条 Fact${
              options.result.newPossibilities.length > 0
                ? `、${options.result.newPossibilities.length} 个后续方向`
                : ""
            }`,
          );
        }
      }
    }

    const after = graph.getPossibility(options.possibility.id);
    if (after && !after.toFactId && !after.toGoalId) {
      graph.releasePossibility(options.possibility.id);
    }

    const factIds = options.result.committed.map((f) => f.id);
    const spawnedPossibilityIds = options.result.newPossibilities.map((p) => p.id);

    if (options.reason === "timeout") {
      this.log("warn", `agent ${options.agentKey} timed out`);
      if (options.shouldPersistRun) {
        repos.agentRuns.update(options.agentKey, {
          status: "timeout",
          finishedAt: now(),
          error: "timeout",
          factIds,
          spawnedPossibilityIds,
          ...(messages ? { messages } : {}),
        });
        options.emitAgentUpdate();
      }
      return options.result;
    }

    const errMsg = this.stopReasonError(options.reason);
    if (errMsg) {
      options.result.error = errMsg;
      if (options.reason !== "task_stopped") {
        this.log("warn", `agent ${options.agentKey}: ${errMsg}`);
      }
      if (options.shouldPersistRun) {
        repos.agentRuns.update(options.agentKey, {
          status: "failed",
          finishedAt: now(),
          error: errMsg,
          factIds,
          spawnedPossibilityIds,
          ...(messages ? { messages } : {}),
        });
        options.emitAgentUpdate();
      }
      return options.result;
    }

    this.log("info", `agent ${options.agentKey} 因任务达成 Goal 已提前停止`);
    if (options.shouldPersistRun) {
      repos.agentRuns.update(options.agentKey, {
        status: "completed",
        finishedAt: now(),
        error: null,
        factIds,
        spawnedPossibilityIds,
        ...(messages ? { messages } : {}),
      });
      options.emitAgentUpdate();
    }
    return options.result;
  }

  /**
   * Run a bounded, read-only summarization session over an interrupted Subagent's
   * history so verified intermediate discoveries still enter the Fact graph.
   */
  private async summarizeInterruptedRun(options: {
    reason: InterruptedStopReason;
    entry: ActiveSubagent;
    possibility: Possibility;
    taskId: string;
    rawMessages: AgentTranscriptMessage[];
    progressEntries: ProgressEntry[];
    lastText?: string;
    goals: Goal[];
    assets: Array<{ id: string; name: string; kind: string; state: string }>;
    workspace: string;
    model?: string;
    modelRuntime?: ModelRuntime;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ text: string; summaryMessages: AgentTranscriptMessage[] }> {
    const knownFacts = this.options.graph
      .listFacts(options.taskId)
      .filter((fact) => fact.path !== "__goal__");
    const summaryPrompt = buildInterruptedSummaryPrompt({
      possibility: options.possibility,
      taskId: options.taskId,
      stopReason: options.reason,
      knownFacts,
      assets: options.assets,
      goals: options.goals,
      messages: options.rawMessages,
      progressEntries: options.progressEntries,
      lastText: options.lastText,
    });

    if (!options.entry.stopReason) {
      this.options.graph.touchPossibility(options.possibility.id);
    }

    let summaryHandle: AgentSessionHandle | undefined;
    let timer: NodeJS.Timeout | undefined;
    let abortedForGoal = false;
    const summaryTimeoutMs = Math.max(10, this.options.summaryTimeoutMs ?? 60_000);
    const fallbackSubmission = (): string =>
      parseSubmission(options.lastText ?? "")?.facts.length ? (options.lastText ?? "") : "";

    try {
      summaryHandle = await createSubagentSession({
        cwd: options.workspace,
        tools: [],
        ...(options.model ? { model: options.model } : {}),
        ...(options.modelRuntime ? { modelRuntime: options.modelRuntime } : {}),
        ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
      });

      const abortPromise = new Promise<string>((resolve) => {
        options.entry.summaryAbort = () => {
          abortedForGoal = true;
          void summaryHandle
            ?.abort()
            .catch(() => undefined)
            .finally(() => resolve(""));
        };
      });

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void summaryHandle?.abort().catch(() => undefined);
          reject(new Error("summary timeout"));
        }, summaryTimeoutMs);
      });

      const promptPromise = runPrompt(summaryHandle, summaryPrompt);
      promptPromise.catch(() => undefined);

      const text = await Promise.race([promptPromise, abortPromise, timeoutPromise]);
      if (abortedForGoal) {
        return { text: "", summaryMessages: [] };
      }

      const summaryMessages = serializeAgentMessages(summaryHandle.session.messages);
      return {
        text: text.trim().length > 0 ? text : fallbackSubmission(),
        summaryMessages,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.log("warn", `agent ${options.entry.agentKey} 中断总结失败 (${msg})`);
      const summaryMessages = summaryHandle
        ? serializeAgentMessages(summaryHandle.session.messages)
        : [];
      return { text: fallbackSubmission(), summaryMessages };
    } finally {
      options.entry.summaryAbort = undefined;
      if (timer) clearTimeout(timer);
      summaryHandle?.dispose();
    }
  }

  /** Run a prompt with timeout and cooperative abort handling. */
  private async awaitPrompt(
    promise: Promise<string>,
    timeoutMs: number,
    handle: { abort(): Promise<void>; lastText(): string | undefined },
    entry: ActiveSubagent,
    result: DispatchResult,
  ): Promise<string> {
    // Prevent unhandled rejections if the underlying prompt rejects after timeout/abort wins.
    promise.catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        result.timedOut = true;
        reject(new Error("timeout"));
      }, timeoutMs);
    });

    const aborted = new Promise<string>((resolve) => {
      onAbort = () => {
        void handle
          .abort()
          .catch(() => undefined)
          .finally(() => resolve(handle.lastText() ?? ""));
      };
      if (entry.controller.signal.aborted) {
        onAbort();
      } else {
        entry.controller.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    try {
      return await Promise.race([promise, timeout, aborted]);
    } catch (error) {
      if (result.timedOut || entry.stopReason || entry.controller.signal.aborted) {
        await handle.abort().catch(() => undefined);
        return handle.lastText() ?? "";
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) entry.controller.signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Infer an Asset's kind from its name.
 *
 * A heuristic, but a useful one: it lets the UI group assets sensibly
 * without the agent having to declare a kind.
 */
export function inferAssetKind(name: string): AssetKind {
  if (/^https?:\/\//i.test(name)) return "url";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return "host";
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(name)) {
    return "domain";
  }
  if (name.includes(":")) return "service";
  return "host";
}
