import { Database } from "./db/database.ts";
import { acquireRuntimeLock, type RuntimeLockHandle } from "./db/runtime-lock.ts";
import { createSqliteRepositories } from "./repositories/sqlite/index.ts";
import { summarizeAgentRun } from "./repositories/sqlite/mappers.ts";
import type { Repositories } from "./repositories/interfaces.ts";
import { createLlmFactDeduplicator } from "./graph/fact-dedup.ts";
import { GraphService } from "./graph/graph-service.ts";
import { CheckerService } from "./checker/checker-service.ts";
import { CheckerRegistry } from "./checker/types.ts";
import { LlmJudgeChecker, type LlmJudgeOptions } from "./checker/llm-judge.ts";
import { Orchestrator } from "./orchestrator/orchestrator.ts";
import {
  classifyRemoteTask,
  isRunnableTaskStatus,
  type RemoteContainerReconcileOptions,
  TaskScheduler,
} from "./orchestrator/scheduler.ts";
import { TaskRunner, type RunSummary } from "./orchestrator/task-runner.ts";
import { LlmPlanner } from "./orchestrator/planner.ts";
import { LlmFactSummarizer } from "./orchestrator/fact-summarizer.ts";
import { SupervisorRuntime } from "./orchestrator/supervisor-runtime.ts";
import { WorkspaceManager } from "./orchestrator/workspace.ts";
import { LlmSupervisor } from "./supervisor/llm-supervisor.ts";
import { DockerSandboxManager, type SandboxBackend } from "./agent/docker-sandbox.ts";
import { detectRepoRoot } from "./agent/sandbox-tools.ts";
import { resolveRoleThinkingLevel } from "./agent/thinking-policy.ts";
import { ApiServer } from "./api/server.ts";
import { ModelService } from "./models/model-service.ts";
import {
  closeTaskContainerIfActive,
  prepareTaskContainer,
  resolveProjectPlatform,
} from "./plugins/sync.ts";
import {
  maybeAutoFetchTaskHint,
  resolveAutoHintThresholds,
  resolveHardCostBudgetUsd,
  resolveHardTimeBudgetMinutes,
  resolveHardTokenBudgetM,
  resolvePossibilitySelectionMode,
  resolveSoftCostBudgetUsd,
  resolveSoftTimeBudgetMinutes,
  resolveSoftTokenBudgetM,
} from "./plugins/auto-hint.ts";
import {
  createTaskTargetHealthChecker,
  type ProbeTargetEndpointsFn,
} from "./plugins/target-circuit-breaker.ts";
import {
  createPluginRegistry,
  registerIntelPlugin,
  registerPlatformProvider as registerProviderInRegistry,
  type PlatformProvider,
  type PluginRegistry,
} from "./plugins/types.ts";
import { createVollectionPlugin, VollectionService } from "./plugins/vollection.ts";
import { createNekozukiPlugin, NekozukiService } from "./plugins/nekozuki.ts";
import { exportProjectBundle, importProjectBundle } from "./export/project-archive.ts";
import {
  ReportAgent,
  shouldAutoGenerateReport,
  type ReportPromptRunner,
} from "./reporting/index.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "./settings.ts";
import {
  exportConfigSectionSnapshot,
  exportGlobalConfigDotenv,
  exportGlobalConfigSnapshot,
  importConfigSectionPayload,
  importGlobalConfigPayload,
  type ConfigSectionId,
  type DotenvConfigExport,
  type GlobalConfigExport,
  type GlobalConfigImportResult,
} from "./global-config.ts";
import { newId, now } from "./ids.ts";
import type {
  AgentRunRecord,
  ExportProjectOptions,
  ImportProjectOptions,
  ImportProjectResult,
  NekozukiLookupMode,
  ProjectExportBundle,
  RuntimeSettings,
  SchedulerState,
  Task,
  TaskReport,
  TaskRunInfo,
  TaskStatus,
  TaskRunPhase,
  ThinkingLevel,
  VollectionLookupMode,
} from "./types.ts";

/**
 * Suisei — the application facade.
 *
 * Wires the pieces together: database, repositories, graph service, checker
 * service, orchestrator, task runner, and the HTTP API.
 *
 * The dependency order is deliberate:
 *
 *   repositories → GraphService → CheckerService → Orchestrator → TaskRunner
 *
 * The GraphService is the single writer; the Orchestrator is the only caller
 * that mutates the graph, and it does so exclusively through GraphService.
 */

/**
 * Decide whether a finished Task run must keep its remote challenge container.
 *
 * The container is the only *stateful* resource in a run: releasing it makes the
 * platform hand back a different instance on the next dispatch, bumping the
 * container epoch, archiving `progress.log` and resetting the Planner to round 1.
 * Any path that will *resume* the same work must therefore retain it:
 *
 * - graceful shutdown (`pauseAllTasks`) — resumed after the process restarts
 * - time-budget / max-rounds exhaustion — requeued to the queue tail
 * - LLM cooldown deferral — requeued to the queue tail
 *
 * A retained container only gives up its slot when another remote Task is
 * already waiting for one, so a stalled Task can never starve the queue.
 */
export function shouldRetainRemoteContainer(input: {
  shuttingDown: boolean;
  manualControl: boolean;
  deferred: boolean;
  softBudgetExhausted?: boolean;
  timeBudgetExhausted?: boolean;
  maxSubagentsExhausted?: boolean;
  maxRoundsExhausted?: boolean;
  finalStatus: TaskStatus | undefined;
  hasWaitingRemoteTask: boolean;
}): boolean {
  const { finalStatus } = input;
  const terminal =
    finalStatus === "completed" || finalStatus === "finished" || finalStatus === "stopped";
  if (terminal) return false;
  if (input.shuttingDown) return true;
  if (input.manualControl) return false;
  const resuming =
    input.deferred ||
    Boolean(input.softBudgetExhausted) ||
    Boolean(input.timeBudgetExhausted) ||
    Boolean(input.maxSubagentsExhausted) ||
    Boolean(input.maxRoundsExhausted);
  if (!resuming) return false;
  return !input.hasWaitingRemoteTask;
}

/** Task statuses whose remote container must never keep burning a platform slot. */
const RECONCILABLE_TERMINAL_STATUSES = new Set<TaskStatus>(["finished", "completed", "stopped"]);

export interface SuiseiOptions {
  /** Database file path, or ":memory:" for a throwaway instance. */
  databasePath: string;
  /** Root directory for Task workspaces. */
  dataRoot: string;
  /** Model used by exploring Subagents. */
  agentModel?: string;
  /** Provider name, used for the provider-level concurrency limit. */
  provider?: string;
  /** Model used by the planner. */
  plannerModel?: string;
  /** Model used by the supervisor LLM fallback. Defaults to plannerModel when unset. */
  supervisorModel?: string;
  /** Model used by LLM judges. Should differ from the exploring model. */
  judgeModel?: string;
  /** Optional dedicated vision model used by the `inspect_image` tool. */
  visionModel?: string;
  /** Serve the built web app from this directory. */
  webRoot?: string;
  /**
   * Recover stale `running` tasks, agent runs, and scheduler queue entries on
   * startup. Defaults to `true` when the DB runtime lock can be acquired; CLI
   * `serve` sets `false` so recovery only runs after binding its HTTP port.
   */
  recoverStale?: boolean;
  /**
   * Seal off hints for every Task in this process.
   *
   * Used when the point of the run is to measure what the agent can do
   * unaided. See `OrchestratorOptions.hintsDisabled`.
   */
  hintsDisabled?: boolean;
  /**
   * Timeout budget (ms) for the post-timeout/interruption Fact summarization.
   *
   * This window has to outlast the provider retry budget, or the salvage call
   * gets aborted by its own retries and every finding a Subagent gathered in
   * its 15-minute run is thrown away. Defaults to `Orchestrator`'s 60s, which
   * only covers the stock 3-retry/2s backoff; a run configured with a longer
   * retry policy must widen this too.
   */
  summaryTimeoutMs?: number;
  /**
   * Dynamically adjust per-round Subagent concurrency (`1..maxDispatchPerRound`)
   * based on live causal complexity and efficiency signals. Defaults to `true`.
   */
  dynamicSubagentBudget?: boolean;
  /** Enable the bundled `pi-web-access` Pi extension on exploring Subagents (default: `true`). */
  webAccessEnabled?: boolean;
  /** Optional override for the `web-search.json` file path managed via WebUI/API. */
  webAccessConfigPath?: string;
  /** Enable the Vollection vulnerability/PoC plugin (default: `true`). */
  vollectionEnabled?: boolean;
  /** Default Vollection HTTP API base URL (e.g. `http://100.73.174.74:8090`). */
  vollectionBaseUrl?: string;
  /** Default Vollection lookup mode (`"auto" | "online" | "offline"`). */
  vollectionMode?: VollectionLookupMode;
  /** Enable the Nekozuki CTF tricks plugin (default: `true`). */
  nekozukiEnabled?: boolean;
  /** Default Nekozuki HTTP API base URL (e.g. `http://100.73.174.74:8000`). */
  nekozukiBaseUrl?: string;
  /** Default Nekozuki lookup mode (`"auto" | "online" | "offline"`). */
  nekozukiMode?: NekozukiLookupMode;
  /** Execution sandbox backend (`"local"` = bwrap/landlock, `"docker"` = per-Task Docker container, `"host"` = explicit unconfined host runner). */
  sandboxBackend?: SandboxBackend;
  /** Explicit activation flag required before `"host"` unconfined execution can be used (`SUISEI_ALLOW_HOST_SANDBOX=true`). */
  allowHostSandbox?: boolean;
  /** Docker image for per-Task sandboxes (default `"suisei-sandbox:latest"`). */
  sandboxDockerImage?: string;
  /** Optional Docker `--network` attached to per-Task sandbox containers. */
  sandboxDockerNetwork?: string;
  /** Docker `--memory` limit per Task container (default `"2g"`). */
  sandboxDockerMemory?: string;
  /** Docker `--cpus` limit per Task container (default `2`). */
  sandboxDockerCpus?: number;
  /** Docker `--pids-limit` cap per Task container (default `256`). */
  sandboxDockerPidsLimit?: number;
  /** Optional OSV advisory API endpoint for package fallback lookups (set `null` to disable). */
  osvApiUrl?: string | null;
  /** Optional custom runner for ReportAgent (primarily for tests). */
  reportRunner?: ReportPromptRunner;
  /** Optional target endpoint TCP probe override (primarily for tests). */
  probeTargetEndpoints?: ProbeTargetEndpointsFn;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export class Suisei {
  readonly db: Database;
  readonly repos: Repositories;
  readonly graph: GraphService;
  readonly checkerRegistry = new CheckerRegistry();
  readonly checker: CheckerService;
  readonly dockerSandbox: DockerSandboxManager;
  readonly orchestrator: Orchestrator;
  readonly supervisor: SupervisorRuntime;
  readonly taskRunner: TaskRunner;
  readonly workspaces: WorkspaceManager;
  readonly plugins: PluginRegistry = createPluginRegistry();
  readonly vollection: VollectionService;
  readonly nekozuki: NekozukiService;
  readonly models: ModelService;
  readonly scheduler: TaskScheduler;
  readonly reportAgent: ReportAgent;
  private readonly planner: LlmPlanner;
  private readonly factSummarizer: LlmFactSummarizer;
  private readonly llmSupervisor: LlmSupervisor;
  private readonly api: ApiServer | undefined;
  private readonly runningTasks = new Map<string, Promise<RunSummary>>();
  private readonly runControllers = new Map<string, AbortController>();
  private readonly activeRuns = new Map<string, TaskRunInfo>();
  private readonly manualControlTasks = new Set<string>();
  private readonly activeManualRuns = new Map<string, Promise<void>>();
  private readonly terminalCloseStates = new Map<
    string,
    { promise: Promise<boolean>; force: boolean }
  >();
  private readonly autoHintInFlight = new Set<string>();
  private readonly autoHintEmptyTasks = new Set<string>();

  private readonly options: SuiseiOptions;
  private readonly allowHostSandbox: boolean;
  private readonly initialSettings: Partial<RuntimeSettings>;
  private runtimeSettings: RuntimeSettings;
  private runtimeLock: RuntimeLockHandle | null = null;
  private staleRecovered = false;
  private shuttingDown = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: SuiseiOptions) {
    this.options = options;
    const rawHostAllow = process.env["SUISEI_ALLOW_HOST_SANDBOX"]?.trim().toLowerCase();
    this.allowHostSandbox =
      options.allowHostSandbox ??
      (rawHostAllow === "true" || rawHostAllow === "1" || rawHostAllow === "yes");
    this.db = new Database(options.databasePath);
    this.repos = createSqliteRepositories(this.db);
    // Any background task the previous process left "running" cannot actually be
    // alive: its sandbox is gone. Reconcile before anything reads the list, or a
    // resumed agent would wait on a job that no longer exists.
    try {
      const interrupted = this.repos.backgroundTasks.markRunningAsInterrupted(
        "所属进程已退出，任务在运行中被中断",
        now(),
      );
      if (interrupted > 0) {
        console.warn(`[suisei] ${interrupted} 个后台任务在上次进程退出时被中断，已标记为 interrupted`);
      }
    } catch (error) {
      console.warn("[suisei] 后台任务中断标记失败（不影响启动）:", error);
    }
    this.workspaces = new WorkspaceManager(options.dataRoot);

    this.initialSettings = {
      ...(options.agentModel ? { agentModel: options.agentModel } : {}),
      ...(options.plannerModel ? { plannerModel: options.plannerModel } : {}),
      ...(options.supervisorModel ? { supervisorModel: options.supervisorModel } : {}),
      ...(options.judgeModel ? { judgeModel: options.judgeModel } : {}),
      ...(options.visionModel ? { visionModel: options.visionModel } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.webAccessEnabled !== undefined
        ? { webAccessEnabled: options.webAccessEnabled }
        : {}),
      ...(options.dynamicSubagentBudget !== undefined
        ? { dynamicSubagentBudget: options.dynamicSubagentBudget }
        : {}),
      ...(options.vollectionEnabled !== undefined
        ? { vollectionEnabled: options.vollectionEnabled }
        : {}),
      ...(options.vollectionBaseUrl !== undefined
        ? { vollectionBaseUrl: options.vollectionBaseUrl }
        : {}),
      ...(options.vollectionMode !== undefined ? { vollectionMode: options.vollectionMode } : {}),
      ...(options.nekozukiEnabled !== undefined
        ? { nekozukiEnabled: options.nekozukiEnabled }
        : {}),
      ...(options.nekozukiBaseUrl !== undefined
        ? { nekozukiBaseUrl: options.nekozukiBaseUrl }
        : {}),
      ...(options.nekozukiMode !== undefined ? { nekozukiMode: options.nekozukiMode } : {}),
      ...(options.sandboxBackend !== undefined ? { sandboxBackend: options.sandboxBackend } : {}),
      ...(options.sandboxDockerImage !== undefined
        ? { sandboxDockerImage: options.sandboxDockerImage }
        : {}),
      ...(options.sandboxDockerNetwork !== undefined
        ? { sandboxDockerNetwork: options.sandboxDockerNetwork }
        : {}),
      ...(options.sandboxDockerMemory !== undefined
        ? { sandboxDockerMemory: options.sandboxDockerMemory }
        : {}),
      ...(options.sandboxDockerCpus !== undefined
        ? { sandboxDockerCpus: options.sandboxDockerCpus }
        : {}),
      ...(options.sandboxDockerPidsLimit !== undefined
        ? { sandboxDockerPidsLimit: options.sandboxDockerPidsLimit }
        : {}),
    };
    this.runtimeSettings = loadRuntimeSettings(this.repos.settings, this.initialSettings, {
      allowHostSandbox: this.allowHostSandbox,
    });
    this.dockerSandbox = new DockerSandboxManager(() => ({
      ...(this.runtimeSettings.sandboxDockerImage
        ? { image: this.runtimeSettings.sandboxDockerImage }
        : {}),
      ...(this.runtimeSettings.sandboxDockerNetwork
        ? { network: this.runtimeSettings.sandboxDockerNetwork }
        : {}),
      ...(this.runtimeSettings.sandboxDockerMemory
        ? { memory: this.runtimeSettings.sandboxDockerMemory }
        : {}),
      ...(this.runtimeSettings.sandboxDockerCpus !== undefined
        ? { cpus: this.runtimeSettings.sandboxDockerCpus }
        : {}),
      ...(this.runtimeSettings.sandboxDockerPidsLimit !== undefined
        ? { pidsLimit: this.runtimeSettings.sandboxDockerPidsLimit }
        : {}),
    }));
    // The credential file lives under the data root, so `SUISEI_HOME`
    // relocates the provider API keys together with everything else.
    this.models = new ModelService({
      settings: this.repos.settings,
      dataRoot: options.dataRoot,
    });

    const emitLog = (level: "info" | "warn" | "error", message: string): void => {
      if (options.log) {
        options.log(level, message);
      } else {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      }
      this.api?.emit({ type: "log", level, message });
    };

    const osvApiUrl =
      options.osvApiUrl !== undefined
        ? options.osvApiUrl
        : (process.env.SUISEI_OSV_API_URL ?? "https://api.osv.dev/v1/query");
    this.vollection = new VollectionService({
      dataRoot: options.dataRoot,
      getConfig: () => ({
        baseUrl: this.runtimeSettings.vollectionBaseUrl ?? "",
        mode: this.runtimeSettings.vollectionMode ?? "auto",
        enabled: this.runtimeSettings.vollectionEnabled ?? true,
      }),
      ...(osvApiUrl ? { osvApiUrl } : {}),
      log: emitLog,
    });
    registerIntelPlugin(this.plugins, createVollectionPlugin(this.vollection));
    if (this.vollection.isEffectiveActive()) {
      this.vollection.ensureSkillFile();
    }
    this.nekozuki = new NekozukiService({
      dataRoot: options.dataRoot,
      getConfig: () => ({
        baseUrl: this.runtimeSettings.nekozukiBaseUrl ?? "",
        mode: this.runtimeSettings.nekozukiMode ?? "auto",
        enabled: this.runtimeSettings.nekozukiEnabled ?? true,
      }),
      log: emitLog,
    });
    registerIntelPlugin(this.plugins, createNekozukiPlugin(this.nekozuki));
    if (this.nekozuki.isEffectiveActive()) {
      this.nekozuki.ensureSkillFile();
    }

    // The API server subscribes to the graph's events itself, so the SSE
    // stream works no matter how the GraphService was constructed.
    this.graph = new GraphService(this.repos);
    this.graph.setFactDeduplicator(
      createLlmFactDeduplicator({
        isEnabled: () => this.runtimeSettings.factDedupEnabled,
        resolveModel: (taskId) => {
          const task = this.graph.getTask(taskId);
          const project = task ? this.graph.getProject(task.projectId) : undefined;
          return (
            project?.settings.supervisorModel ||
            this.runtimeSettings.supervisorModel ||
            project?.settings.plannerModel ||
            this.runtimeSettings.plannerModel ||
            project?.settings.agentModel ||
            this.runtimeSettings.agentModel ||
            undefined
          );
        },
        runPrompt: async ({ model, prompt }) => {
          const res = await this.models.completePromptText({
            ...(model ? { model } : {}),
            prompt,
            maxTokens: 1024,
            reasoningMaxTokens: 4096,
            timeoutMs: 30_000,
          });
          return res.text;
        },
        log: emitLog,
      }),
    );
    const emitAgentUpdate = (run: AgentRunRecord): void => {
      this.api?.emit({ type: "agent_updated", agent: summarizeAgentRun(run) });
    };
    this.reportAgent = new ReportAgent({
      repos: this.repos,
      resolveModel: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return (
          project?.settings.plannerModel ||
          this.runtimeSettings.plannerModel ||
          project?.settings.agentModel ||
          this.runtimeSettings.agentModel ||
          undefined
        );
      },
      runPrompt:
        options.reportRunner ??
        ((input) =>
          this.models.completePromptText({
            ...(input.model ? { model: input.model } : {}),
            prompt: input.prompt,
            ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
            ...(input.reasoningMaxTokens !== undefined
              ? { reasoningMaxTokens: input.reasoningMaxTokens }
              : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          })),
      onEvent: (event) => this.api?.emit(event),
      onAgentUpdate: emitAgentUpdate,
      log: (level, message, context) => {
        emitLog(level, message);
        if (context?.taskId || context?.projectId) {
          this.api?.emit({
            type: "log",
            level,
            message,
            ...(context.taskId ? { taskId: context.taskId } : {}),
            ...(context.projectId ? { projectId: context.projectId } : {}),
          });
        }
      },
    });
    this.checker = new CheckerService(this.graph, this.repos, this.checkerRegistry);

    // Register a default LLM judge so `checkerKind = "llm"` works out of the box
    // and honors runtime + project-level judge model overrides.
    this.checkerRegistry.registerJudge(
      this.createJudge("default", {
        resolveModel: (task) => {
          const project = this.graph.getProject(task.projectId);
          return project?.settings.judgeModel || this.runtimeSettings.judgeModel || undefined;
        },
        resolveThinkingLevel: () =>
          resolveRoleThinkingLevel(
            (this.runtimeSettings.thinkingLevel || undefined) as ThinkingLevel | undefined,
            "judge",
          ),
      }),
    );

    const detectedRepoRoot = detectRepoRoot();
    this.orchestrator = new Orchestrator({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      workspaces: this.workspaces,
      databasePath: options.databasePath,
      ...(detectedRepoRoot ? { repoRoot: detectedRepoRoot } : {}),
      // Platform capabilities reach agents as tools, never as shell commands.
      plugins: this.plugins,
      concurrency: {
        maxConcurrentSubagents: this.runtimeSettings.maxConcurrentSubagents,
        maxConcurrentPerTask: this.runtimeSettings.maxConcurrentPerTask,
        maxConcurrentPerProvider: this.runtimeSettings.maxConcurrentPerProvider,
      },
      timeoutMs: this.runtimeSettings.timeoutMs,
      ...(this.runtimeSettings.agentModel ? { agentModel: this.runtimeSettings.agentModel } : {}),
      ...(this.runtimeSettings.thinkingLevel
        ? { thinkingLevel: this.runtimeSettings.thinkingLevel }
        : {}),
      ...(this.runtimeSettings.provider ? { provider: this.runtimeSettings.provider } : {}),
      ...(this.options.hintsDisabled ? { hintsDisabled: true } : {}),
      ...(this.options.summaryTimeoutMs !== undefined
        ? { summaryTimeoutMs: this.options.summaryTimeoutMs }
        : {}),
      webAccessEnabled: this.runtimeSettings.webAccessEnabled ?? true,
      getModelRuntime: () => this.models.getRuntime(),
      resolveVisionModel: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return project?.settings.visionModel || this.runtimeSettings.visionModel || undefined;
      },
      completeVisionPrompt: (input) => this.models.completeVisionPrompt(input),
      onAgentUpdate: emitAgentUpdate,
      dockerSandbox: this.dockerSandbox,
      getSandboxBackend: () => this.runtimeSettings.sandboxBackend ?? "local",
      getCallbackHosts: () => this.runtimeSettings.callbackHosts ?? "",
      allowHostSandbox: this.allowHostSandbox,
      onAllGoalsPassed: (taskId) => {
        const runInfo = this.activeRuns.get(taskId);
        if (runInfo) {
          runInfo.lastMessage = "全部 Goal 已达成，正在停止剩余 Subagent 并回收容器资源";
          this.api?.emit({ type: "task_run", taskId, running: true, runInfo: { ...runInfo } });
        }
        void this.closeTaskContainer(taskId, { force: false });
      },
      log: emitLog,
      onTaskLog: (taskId, level, message) => {
        emitLog(level, message);
        const task = this.graph.getTask(taskId);
        this.api?.emit({
          type: "log",
          level,
          taskId,
          ...(task ? { projectId: task.projectId } : {}),
          message,
        });
      },
    });

    const plannerThinking = resolveRoleThinkingLevel(
      (this.runtimeSettings.thinkingLevel || undefined) as ThinkingLevel | undefined,
      "planner",
    );
    this.planner = new LlmPlanner({
      ...(this.runtimeSettings.plannerModel ? { model: this.runtimeSettings.plannerModel } : {}),
      ...(plannerThinking ? { thinkingLevel: plannerThinking } : {}),
      maxDispatch: this.runtimeSettings.maxDispatchPerRound,
      getModelRuntime: () => this.models.getRuntime(),
      repos: this.repos,
      onAgentUpdate: emitAgentUpdate,
      // The planner runs inside the runtime: it sees the Task workspace,
      // not the repository the CLI was started from.
      resolveCwd: (taskId) => this.workspaces.workspace(taskId),
    });

    this.factSummarizer = new LlmFactSummarizer({
      ...(this.runtimeSettings.plannerModel ? { model: this.runtimeSettings.plannerModel } : {}),
      isEnabled: () => this.runtimeSettings.factSummaryEnabled ?? true,
      getModelRuntime: () => this.models.getRuntime(),
      repos: this.repos,
      onAgentUpdate: emitAgentUpdate,
      resolveCwd: (taskId) => this.workspaces.workspace(taskId),
    });

    this.llmSupervisor = new LlmSupervisor({
      resolveModel: (task) => {
        const project = this.graph.getProject(task.projectId);
        return (
          project?.settings.supervisorModel ||
          this.runtimeSettings.supervisorModel ||
          project?.settings.plannerModel ||
          this.runtimeSettings.plannerModel ||
          undefined
        );
      },
      resolveThinkingLevel: () =>
        resolveRoleThinkingLevel(
          (this.runtimeSettings.thinkingLevel || undefined) as ThinkingLevel | undefined,
          "supervisor",
        ),
      getModelRuntime: () => this.models.getRuntime(),
      repos: this.repos,
      onAgentUpdate: emitAgentUpdate,
      resolveCwd: (taskId) => this.workspaces.workspace(taskId),
    });

    this.supervisor = new SupervisorRuntime({
      graph: this.graph,
      orchestrator: this.orchestrator,
      repos: this.repos,
      workspaces: this.workspaces,
      llmSupervisor: this.llmSupervisor,
      onAgentUpdate: emitAgentUpdate,
      log: emitLog,
    });

    this.taskRunner = new TaskRunner({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      orchestrator: this.orchestrator,
      planner: this.planner,
      factSummarizer: this.factSummarizer,
      supervisor: this.supervisor,
      maybeAutoFetchHint: (ctx) =>
        maybeAutoFetchTaskHint({
          graph: this.graph,
          repos: this.repos,
          plugins: this.plugins,
          taskId: ctx.taskId,
          currentRound: ctx.round,
          currentRunStartedAtMs: ctx.runStartedAtMs,
          sessionPlannerIds: ctx.sessionPlannerIds,
          hintsDisabled: Boolean(this.options.hintsDisabled),
          runtimeSettings: this.getRuntimeSettings(),
          inFlightTasks: this.autoHintInFlight,
          emptyHintTasks: this.autoHintEmptyTasks,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          log: (level, message) => {
            const task = this.graph.getTask(ctx.taskId);
            if (options.log) {
              options.log(level, message);
            } else {
              const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
              console.error(`${prefix} ${message}`);
            }
            this.api?.emit({
              type: "log",
              level,
              taskId: ctx.taskId,
              ...(task ? { projectId: task.projectId } : {}),
              message,
            });
          },
        }),
      workspaces: this.workspaces,
      checkTargetHealth: createTaskTargetHealthChecker({
        graph: this.graph,
        repos: this.repos,
        plugins: this.plugins,
        workspaces: this.workspaces,
        shouldSkipHealthCheck: (taskId) =>
          this.shuttingDown ||
          this.orchestrator.areTaskGoalsCovered(taskId) ||
          this.terminalCloseStates.has(taskId),
        onContainerRestarted: (taskId) => {
          this.terminalCloseStates.delete(taskId);
        },
        ...(options.probeTargetEndpoints ? { probeEndpoints: options.probeTargetEndpoints } : {}),
        log: emitLog,
      }),
      resolveSoftTimeBudgetMinutes: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveSoftTimeBudgetMinutes(this.getRuntimeSettings(), project?.settings);
      },
      resolveHardTimeBudgetMinutes: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveHardTimeBudgetMinutes(this.getRuntimeSettings(), project?.settings);
      },
      resolveSoftCostBudgetUsd: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveSoftCostBudgetUsd(this.getRuntimeSettings(), project?.settings);
      },
      resolveHardCostBudgetUsd: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveHardCostBudgetUsd(this.getRuntimeSettings(), project?.settings);
      },
      resolveSoftTokenBudgetM: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveSoftTokenBudgetM(this.getRuntimeSettings(), project?.settings);
      },
      resolveHardTokenBudgetM: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveHardTokenBudgetM(this.getRuntimeSettings(), project?.settings);
      },
      canTriggerSoftBudget: (taskId) => this.scheduler.shouldRotateOnSoftBudget(taskId),
      resolvePossibilitySelectionMode: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolvePossibilitySelectionMode(this.getRuntimeSettings(), project?.settings);
      },
      possibilitySelectionMode: this.runtimeSettings.possibilitySelectionMode ?? "llm",
      plannerIntervalSubagents: this.runtimeSettings.plannerIntervalSubagents ?? 0,
      resolveAutoHintAfterMinutes: (taskId) => {
        const task = this.graph.getTask(taskId);
        const project = task ? this.graph.getProject(task.projectId) : undefined;
        return resolveAutoHintThresholds(this.getRuntimeSettings(), project?.settings).afterMinutes;
      },
      maxSubagents: this.runtimeSettings.maxSubagents,
      maxConcurrentPerTask: this.runtimeSettings.maxConcurrentPerTask,
      maxDispatchPerRound: this.runtimeSettings.maxDispatchPerRound,
      dynamicSubagentBudget: this.runtimeSettings.dynamicSubagentBudget ?? true,
      getRuntimeSettings: () => this.getRuntimeSettings(),
      onAgentUpdate: emitAgentUpdate,
      log: emitLog,
    });

    this.scheduler = new TaskScheduler({
      graph: this.graph,
      repos: this.repos,
      getSettings: () => this.getRuntimeSettings(),
      getPlatformProvider: (kind) => this.plugins.providers.get(kind),
      isTaskRunning: (taskId) => this.isTaskRunning(taskId),
      listRunningTaskIds: () => Array.from(this.runningTasks.keys()),
      prepareTask: async (taskId, requiresRemote, signal) => {
        if (!requiresRemote || this.shuttingDown || signal?.aborted) return;
        const task = this.graph.getTask(taskId);
        if (!task) return;
        const prep = await prepareTaskContainer(
          this.graph,
          this.repos,
          task,
          this.plugins,
          this.workspaces,
        );
        if (signal?.aborted || !this.graph.getTask(taskId)) {
          return;
        }
        if (prep.started) {
          this.api?.emit({
            type: "log",
            level: "info",
            taskId,
            projectId: task.projectId,
            message:
              prep.addresses.length > 0
                ? `自动调度已启动靶场容器，入口地址: ${prep.addresses.join(", ")}`
                : "自动调度已请求启动靶场容器",
          });
        }
      },
      onFailedRemotePrepare: async (taskId) => {
        await this.closeTaskContainer(taskId, { force: false });
      },
      onDisposedLaunch: async (taskId) => {
        await this.closeTaskContainer(taskId, { force: false });
      },
      reconcileRemoteContainers: (options) => this.reconcileRemoteContainers(options),
      startTask: (taskId) => this.startTaskRun(taskId),
      onQueuePressureChanged: () => this.taskRunner.recheckBudgets(),
      onStateChange: (state) => {
        this.api?.emit({ type: "scheduler_updated", state });
      },
      onLog: (level, message, context) => {
        if (options.log) {
          options.log(level, message);
        } else {
          const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
          console.error(`${prefix} ${message}`);
        }
        this.api?.emit({
          type: "log",
          level,
          message,
          ...(context?.taskId ? { taskId: context.taskId } : {}),
          ...(context?.projectId ? { projectId: context.projectId } : {}),
        });
      },
    });
    this.graph.onEvent((event) => {
      if (event.type === "task_status" && event.taskId && event.status) {
        if (event.status === "stopped") {
          const controller = this.runControllers.get(event.taskId);
          if (controller && !controller.signal.aborted) {
            controller.abort("task_stopped");
          }
          this.orchestrator.stopTaskAgents(event.taskId, "task_stopped");
          this.orchestrator.stopTaskBackgroundProcesses(event.taskId);
          this.terminalCloseStates.delete(event.taskId);
          // A stopped task is not running, so its container must go back to
          // the platform. The platform allows only a few containers at once,
          // so a leaked one blocks every other task.
          void this.closeTaskContainer(event.taskId, { force: false });
        } else if (event.status === "completed" || event.status === "finished") {
          if (!this.manualControlTasks.has(event.taskId)) {
            this.orchestrator.stopTaskAgents(event.taskId, "goal_satisfied");
            this.orchestrator.stopTaskBackgroundProcesses(event.taskId);
            void this.closeTaskContainer(event.taskId, {
              force: event.status === "finished",
            });
          }
        } else {
          this.terminalCloseStates.delete(event.taskId);
        }
        this.scheduler.onTaskStatusChanged(event.taskId, event.status);
      }
    });

    this.api = new ApiServer({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      checkerRegistry: this.checkerRegistry,
      plugins: this.plugins,
      vollection: this.vollection,
      nekozuki: this.nekozuki,
      workspaces: this.workspaces,
      models: this.models,
      runtime: {
        getSettings: () => this.getRuntimeSettings(),
        updateSettings: (patch) => this.updateRuntimeSettings(patch),
        getEnvironment: () => ({
          databasePath: this.options.databasePath,
          dataRoot: this.options.dataRoot,
          webRoot: this.options.webRoot ?? "",
        }),
        getConcurrencyStats: () => this.orchestrator.concurrency.stats(),
        startTaskRun: (taskId, runOptions) => this.startTaskRun(taskId, runOptions),
        startManualAgent: (taskId, input) => this.startManualAgent(taskId, input),
        stopManualAgent: (taskId, agentId) => this.stopManualAgent(taskId, agentId),
        isTaskRunning: (taskId) => this.isTaskRunning(taskId),
        getTaskRunInfo: (taskId) => this.getTaskRunInfo(taskId),
        listBackgroundTasks: (taskId) => this.orchestrator.listBackgroundTasks(taskId),
        getBackgroundTaskLogs: (taskId, bgId, tailLines) =>
          this.orchestrator.getBackgroundTaskLogs(taskId, bgId, tailLines),
        stopBackgroundTask: (taskId, bgId) => this.orchestrator.stopBackgroundTask(taskId, bgId),
        listActiveRuns: () => this.listActiveRuns(),
        getSchedulerState: (projectId) => this.scheduler.getState(projectId),
        enqueueSchedulerTasks: (taskIds, opts) => this.scheduler.enqueue(taskIds, opts),
        removeSchedulerTasks: (taskIds) => this.scheduler.remove(taskIds),
        reorderSchedulerQueue: (orderedTaskIds, projectId) =>
          this.scheduler.reorder(orderedTaskIds, projectId),
        clearSchedulerQueue: (projectId) => this.scheduler.clear(projectId),
        wakeRestingSchedulerTasks: (projectId) => this.scheduler.wakeRestingTasks(projectId),
        notifySchedulerConfigChanged: () => this.scheduler.notifyConfigChanged(),
        closeTaskContainer: (taskId, opts) => this.closeTaskContainer(taskId, opts),
        notifyContainerReleased: (taskId, released) =>
          this.scheduler.notifyContainerReleased(taskId, released),
        onAssetChanged: (asset) => this.orchestrator.scheduleAssetEnrich(asset),
        getBroadcastStats: (taskId) => this.orchestrator.getBroadcastStats(taskId),
        stopProjectTasks: (projectId) => this.stopAllProjectTasks(projectId),
        deleteProject: (projectId) => this.deleteProject(projectId),
        reconcileRemoteContainers: (options) => this.reconcileRemoteContainers(options),
        generateTaskReport: (taskId, opts) => this.triggerTaskReport(taskId, opts),
        getDockerSandboxAvailable: async () => (await this.dockerSandbox.probeAvailable()).available,
        isHostSandboxAllowed: () => this.allowHostSandbox,
      },
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.webAccessConfigPath ? { webAccessConfigPath: options.webAccessConfigPath } : {}),
      ...(options.log ? { log: options.log } : {}),
    });

    if (options.recoverStale !== false) {
      this.recoverStaleState();
    }
  }

  /** Return the effective runtime settings. */
  getRuntimeSettings(): RuntimeSettings {
    return { ...this.runtimeSettings };
  }

  /** Persist runtime settings in SQLite and apply them immediately. */
  updateRuntimeSettings(patch: Partial<RuntimeSettings>): RuntimeSettings {
    const updated = saveRuntimeSettings(this.repos.settings, patch, this.initialSettings, {
      allowHostSandbox: this.allowHostSandbox,
    });
    this.runtimeSettings = updated;

    this.orchestrator.updateOptions({
      agentModel: updated.agentModel || undefined,
      provider: updated.provider || undefined,
      thinkingLevel: (updated.thinkingLevel || undefined) as ThinkingLevel | undefined,
      timeoutMs: updated.timeoutMs,
      webAccessEnabled: updated.webAccessEnabled ?? true,
      concurrency: {
        maxConcurrentSubagents: updated.maxConcurrentSubagents,
        maxConcurrentPerTask: updated.maxConcurrentPerTask,
        maxConcurrentPerProvider: updated.maxConcurrentPerProvider,
      },
    });
    this.planner.updateOptions({
      model: updated.plannerModel || undefined,
      thinkingLevel: resolveRoleThinkingLevel(
        (updated.thinkingLevel || undefined) as ThinkingLevel | undefined,
        "planner",
      ),
      maxDispatch: updated.maxDispatchPerRound,
    });
    this.factSummarizer.updateOptions({
      model: updated.plannerModel || undefined,
    });
    this.llmSupervisor.updateOptions({
      model: updated.supervisorModel || undefined,
      thinkingLevel: resolveRoleThinkingLevel(
        (updated.thinkingLevel || undefined) as ThinkingLevel | undefined,
        "supervisor",
      ),
    });
    this.taskRunner.updateOptions({
      maxSubagents: updated.maxSubagents,
      maxConcurrentPerTask: updated.maxConcurrentPerTask,
      maxDispatchPerRound: updated.maxDispatchPerRound,
      dynamicSubagentBudget: updated.dynamicSubagentBudget ?? true,
      possibilitySelectionMode: updated.possibilitySelectionMode ?? "llm",
      plannerIntervalSubagents: updated.plannerIntervalSubagents ?? 0,
    });
    this.scheduler.notifyConfigChanged();
    if (this.vollection.isEffectiveActive()) {
      this.vollection.ensureSkillFile();
    }
    if (this.nekozuki.isEffectiveActive()) {
      this.nekozuki.ensureSkillFile();
    }

    return { ...updated };
  }

  /** Export a unified snapshot of all global settings (models, concurrency, runtime, webAccess). */
  async exportGlobalConfig(options?: { includeSecrets?: boolean }): Promise<GlobalConfigExport> {
    return exportGlobalConfigSnapshot({
      runtime: this.getRuntimeSettings(),
      models: this.models,
      ...(this.options.webAccessConfigPath
        ? { webAccessConfigPath: this.options.webAccessConfigPath }
        : {}),
      ...(options?.includeSecrets !== undefined ? { includeSecrets: options.includeSecrets } : {}),
    });
  }

  /** Export a single settings category (`models`, `budget`, `scheduler`, `web-access`, `vollection`, `nekozuki`). */
  async exportConfigSection(
    section: ConfigSectionId,
    options?: { includeSecrets?: boolean; compact?: boolean },
  ): Promise<Record<string, unknown>> {
    return exportConfigSectionSnapshot({
      section,
      runtime: this.getRuntimeSettings(),
      models: this.models,
      ...(this.options.webAccessConfigPath
        ? { webAccessConfigPath: this.options.webAccessConfigPath }
        : {}),
      ...(options?.includeSecrets !== undefined ? { includeSecrets: options.includeSecrets } : {}),
      ...(options?.compact !== undefined ? { compact: options.compact } : {}),
    });
  }

  /** Export split `.env` variables across the 6 global settings sections. */
  async exportConfigDotenv(options?: {
    sections?: readonly ConfigSectionId[];
    includeSecrets?: boolean;
    compact?: boolean;
  }): Promise<DotenvConfigExport> {
    return exportGlobalConfigDotenv({
      runtime: this.getRuntimeSettings(),
      models: this.models,
      ...(this.options.webAccessConfigPath
        ? { webAccessConfigPath: this.options.webAccessConfigPath }
        : {}),
      ...(options?.sections ? { sections: options.sections } : {}),
      ...(options?.includeSecrets !== undefined ? { includeSecrets: options.includeSecrets } : {}),
      ...(options?.compact !== undefined ? { compact: options.compact } : {}),
    });
  }

  /**
   * Import a unified global configuration bundle (`suisei-config/v1`),
   * a `.env` block (`SUISEI_*_CONFIG`), or standalone model/concurrency config payload.
   */
  async importGlobalConfig(payload: unknown): Promise<GlobalConfigImportResult> {
    return importGlobalConfigPayload({
      payload,
      models: this.models,
      currentRuntime: () => this.getRuntimeSettings(),
      applyRuntimePatch: (patch) => this.updateRuntimeSettings(patch),
      ...(this.options.webAccessConfigPath
        ? { webAccessConfigPath: this.options.webAccessConfigPath }
        : {}),
    });
  }

  /** Import a single settings section from JSON, Base64, `gz:...`, or `.env` input. */
  async importConfigSection(
    section: ConfigSectionId,
    payload: unknown,
  ): Promise<GlobalConfigImportResult> {
    return importConfigSectionPayload({
      section,
      payload,
      models: this.models,
      currentRuntime: () => this.getRuntimeSettings(),
      applyRuntimePatch: (patch) => this.updateRuntimeSettings(patch),
      ...(this.options.webAccessConfigPath
        ? { webAccessConfigPath: this.options.webAccessConfigPath }
        : {}),
    });
  }

  /** Whether a background `taskRunner.run()` is active for `taskId`. */
  isTaskRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId);
  }

  /** Return live execution metadata for an actively running task, if any. */
  getTaskRunInfo(taskId: string): TaskRunInfo | undefined {
    const info = this.activeRuns.get(taskId);
    return info ? { ...info } : undefined;
  }

  /** List live execution metadata for all currently running tasks. */
  listActiveRuns(): TaskRunInfo[] {
    return Array.from(this.activeRuns.values(), (info) => ({ ...info }));
  }

  /** Trigger a background run of `taskRunner.run(taskId)`. */
  startTaskRun(
    taskId: string,
    runOptions?: { maxSubagents?: number; maxRounds?: number; manualControl?: boolean },
  ): void {
    if (this.shuttingDown) {
      throw new Error("程序正在停止，无法启动新任务");
    }
    const task = this.graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    if (this.runningTasks.has(taskId)) {
      throw new Error(`task ${taskId} is already running`);
    }
    if (task.status === "stopped") {
      throw new Error("任务已停止，请先恢复为可运行状态");
    }
    const manualControl = Boolean(runOptions?.manualControl);
    if ((task.status === "completed" || task.status === "finished") && !manualControl) {
      throw new Error(
        task.status === "finished" ? "任务已通过 checker 校验完成" : "任务全部 Goal 已完成",
      );
    }

    const restoreTerminalStatus: "completed" | "finished" | undefined =
      manualControl && (task.status === "completed" || task.status === "finished")
        ? task.status
        : undefined;

    if (manualControl) {
      this.manualControlTasks.add(taskId);
      this.orchestrator.setTaskManualControl(taskId, true);
    }

    const maxSubagents =
      runOptions?.maxSubagents ?? runOptions?.maxRounds ?? this.runtimeSettings.maxSubagents;
    const initialRunInfo: TaskRunInfo = {
      taskId,
      startedAt: now(),
      round: 0,
      maxRounds: maxSubagents,
      subagentsDispatched: 0,
      activeSubagents: 0,
      maxSubagents,
      phase: "initializing",
      lastMessage: restoreTerminalStatus ? "人工接管模式初始化运行环境" : "正在初始化运行环境",
      ...(manualControl ? { manualControl: true } : {}),
    };
    this.terminalCloseStates.delete(taskId);
    this.activeRuns.set(taskId, initialRunInfo);
    const queuedEntry = this.repos.schedulerQueue.get(taskId);
    if (queuedEntry?.status === "queued") {
      this.repos.schedulerQueue.markDispatched(taskId, now());
    }
    if (task.status !== "running") {
      this.graph.setTaskStatus(taskId, "running");
    }

    this.api?.emit({ type: "task_run", taskId, running: true, runInfo: { ...initialRunInfo } });
    this.api?.emit({
      type: "log",
      level: "info",
      taskId,
      projectId: task.projectId,
      message: manualControl
        ? `以人工接管模式启动任务 ${task.title} (${taskId})`
        : `开始运行任务 ${task.title} (${taskId})`,
    });

    const updateRunInfo = (patch: Partial<TaskRunInfo>): void => {
      const current = this.activeRuns.get(taskId);
      if (!current) return;
      const updated: TaskRunInfo = { ...current, ...patch };
      this.activeRuns.set(taskId, updated);
      this.api?.emit({ type: "task_run", taskId, running: true, runInfo: { ...updated } });
    };

    const runController = new AbortController();
    this.runControllers.set(taskId, runController);
    let deferredReason: string | undefined;
    let deferredErrorKind: "retry_exhausted" | "quota_exhausted" | undefined;
    let maxSubagentsExhausted = false;
    let softBudgetExhausted = false;
    let softBudgetKind: "time" | "cost" | undefined;
    let softBudgetReason: string | undefined;
    let hardBudgetExhausted = false;
    let hardBudgetKind: "time" | "cost" | undefined;
    let hardBudgetReason: string | undefined;
    let hadProgress = false;

    const runPromise = (async (): Promise<RunSummary> => {
      if (
        manualControl &&
        classifyRemoteTask(task, this.graph, (kind) => this.plugins.providers.get(kind))
      ) {
        updateRunInfo({ lastMessage: "正在检查/恢复远程靶场容器" });
        const prep = await prepareTaskContainer(
          this.graph,
          this.repos,
          task,
          this.plugins,
          this.workspaces,
        );
        if (prep.started) {
          this.api?.emit({
            type: "log",
            level: "info",
            taskId,
            projectId: task.projectId,
            message:
              prep.addresses.length > 0
                ? `人工启动已恢复靶场容器，入口地址: ${prep.addresses.join(", ")}`
                : "人工启动已请求恢复靶场容器",
          });
        }
      }
      if (restoreTerminalStatus) {
        updateRunInfo({
          phase: "initializing",
          lastMessage: "人工接管中（不启动 Planner 循环），等待手动操作或停止",
        });
        await new Promise<void>((resolve) => {
          if (runController.signal.aborted) {
            resolve();
            return;
          }
          runController.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          taskId,
          rounds: 0,
          subagentsDispatched: 0,
          maxSubagents,
          completed: false,
          factsAdded: 0,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      }
      const explicitMaxSubagents = runOptions?.maxSubagents ?? runOptions?.maxRounds;
      return await this.taskRunner.run(taskId, {
        ...(explicitMaxSubagents !== undefined ? { maxSubagents: explicitMaxSubagents } : {}),
        ...(manualControl ? { manualControl: true } : {}),
        signal: runController.signal,
        onRound: (round) => {
          updateRunInfo({ round });
        },
        onPhase: (phase: TaskRunPhase, round: number, detail?: string) => {
          updateRunInfo({ phase, round, ...(detail ? { lastMessage: detail } : {}) });
        },
        onProgress: (progress) => {
          updateRunInfo({
            round: progress.round,
            maxRounds: progress.maxSubagents,
            subagentsDispatched: progress.subagentsDispatched,
            activeSubagents: progress.activeSubagents,
            maxSubagents: progress.maxSubagents,
            ...(progress.budget ? { budget: progress.budget } : {}),
          });
        },
      });
    })()
      .then(async (summary) => {
        if (
          summary.subagentsDispatched > 1 ||
          summary.rounds > 1 ||
          summary.factsAdded > 0 ||
          summary.possibilitiesDeclared > 0
        ) {
          hadProgress = true;
        }
        if (summary.deferredReason) {
          deferredReason = summary.deferredReason;
          deferredErrorKind = summary.deferredErrorKind;
        }
        if (summary.hardBudgetExhausted || summary.costBudgetExhausted) {
          hardBudgetExhausted = true;
          hardBudgetKind = summary.hardBudgetKind ?? (summary.costBudgetExhausted ? "cost" : undefined);
          hardBudgetReason = summary.hardBudgetReason ?? summary.costBudgetReason;
        } else if (summary.softBudgetExhausted || summary.timeBudgetExhausted) {
          softBudgetExhausted = true;
          softBudgetKind = summary.softBudgetKind ?? (summary.timeBudgetExhausted ? "time" : undefined);
          softBudgetReason = summary.softBudgetReason;
        }
        if (summary.maxSubagentsExhausted || summary.maxRoundsExhausted) {
          maxSubagentsExhausted = true;
        }
        const progressLabel = `${summary.subagentsDispatched}/${summary.maxSubagents} Subagent (${summary.rounds} 次规划)`;
        this.api?.emit({
          type: "log",
          level: hardBudgetExhausted || softBudgetExhausted ? "warn" : "info",
          taskId,
          projectId: task.projectId,
          message: restoreTerminalStatus
            ? `任务人工接管会话已结束`
            : hardBudgetExhausted
              ? `任务已达到硬${hardBudgetKind === "time" ? "时间" : "费用/Token "}预算上限${hardBudgetReason ? ` (${hardBudgetReason})` : ""}，强制停止并设为 stopped: ${progressLabel}, 新增 ${summary.factsAdded} 条事实, ${summary.possibilitiesDeclared} 条方向`
              : softBudgetExhausted
                ? `任务已达到软${softBudgetKind === "cost" ? "费用/Token " : "时间"}预算${softBudgetReason ? ` (${softBudgetReason})` : ""}，结束当前执行并转为 active 移至调度队列末尾继续: ${progressLabel}, 新增 ${summary.factsAdded} 条事实, ${summary.possibilitiesDeclared} 条方向`
                : `任务运行结束: ${progressLabel}, 新增 ${summary.factsAdded} 条事实, ${summary.possibilitiesDeclared} 条方向`,
        });
        const latest = this.graph.getTask(taskId);
        if (latest && (latest.status === "completed" || latest.status === "finished")) {
          updateRunInfo({ lastMessage: "正在释放远程容器资源" });
          await this.closeTaskContainer(taskId, {
            force: latest.status === "finished",
          });
        }
        return summary;
      })
      .catch((error) => {
        this.api?.emit({
          type: "log",
          level: "error",
          taskId,
          projectId: task.projectId,
          message: `任务运行失败: ${error instanceof Error ? error.message : String(error)}`,
        });
        return {
          taskId,
          rounds: 0,
          subagentsDispatched: 0,
          maxSubagents,
          completed: false,
          factsAdded: 0,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      })
      .finally(() => {
        if (manualControl) {
          this.manualControlTasks.delete(taskId);
          this.orchestrator.setTaskManualControl(taskId, false);
        }
        this.runControllers.delete(taskId);
        this.runningTasks.delete(taskId);
        this.activeRuns.delete(taskId);
        let restoredTerminal = false;
        const current = this.graph.getTask(taskId);
        if (current) {
          if (restoreTerminalStatus) {
            if (current.status === "running") {
              this.graph.setTaskStatus(taskId, restoreTerminalStatus);
              restoredTerminal = true;
            }
          } else if (
            hardBudgetExhausted &&
            current.status !== "completed" &&
            current.status !== "finished"
          ) {
            if (current.status !== "stopped") {
              this.graph.setTaskStatus(taskId, "stopped");
            }
          } else if (current.status === "running") {
            this.graph.setTaskStatus(taskId, "active");
          }
        }
        const finalStatus = this.graph.getTask(taskId)?.status;
        if (finalStatus !== "completed" && finalStatus !== "finished") {
          this.terminalCloseStates.delete(taskId);
        }
        const shouldDefer =
          Boolean(deferredReason) &&
          !this.shuttingDown &&
          !manualControl &&
          !softBudgetExhausted &&
          !hardBudgetExhausted;
        const pausedForShutdown =
          this.shuttingDown &&
          finalStatus !== "completed" &&
          finalStatus !== "finished" &&
          finalStatus !== "stopped";
        const keepContainerAlive =
          !hardBudgetExhausted &&
          shouldRetainRemoteContainer({
            shuttingDown: this.shuttingDown,
            manualControl,
            deferred: shouldDefer,
            softBudgetExhausted,
            timeBudgetExhausted: softBudgetExhausted,
            maxSubagentsExhausted,
            maxRoundsExhausted: maxSubagentsExhausted,
            finalStatus,
            hasWaitingRemoteTask: this.scheduler.hasWaitingRemoteTask(taskId),
          });
        const requeuedForResume = keepContainerAlive && !pausedForShutdown;
        // The run is over, so the task is no longer running — release the
        // container unless it only deferred for LLM cooldown and no other
        // queued remote task is waiting for a slot.
        if (finalStatus !== "completed" && finalStatus !== "finished") {
          if (keepContainerAlive) {
            this.api?.emit({
              type: "log",
              level: "info",
              taskId,
              ...(current ? { projectId: current.projectId } : {}),
              message: pausedForShutdown
                ? `程序停止中，保留任务 "${current?.title ?? taskId}" 的靶机容器以便重启后在同一实例续跑`
                : requeuedForResume
                  ? `任务 "${current?.title ?? taskId}" 将重排续跑，保留当前靶机容器以避免新实例导致重头探索`
                  : `任务 "${current?.title ?? taskId}" 因 LLM 临时受限延后重排且当前无其他等待的远程任务，保留当前容器以便冷却后复用`,
            });
          } else {
            void this.closeTaskContainer(taskId, { force: false });
          }
        } else if (restoredTerminal) {
          void this.closeTaskContainer(taskId, { force: finalStatus === "finished" });
        }
        this.api?.emit({ type: "task_run", taskId, running: false });
        this.scheduler.onTaskRunFinished(
          taskId,
          this.shuttingDown
            ? { preserveOnShutdown: true }
            : manualControl || hardBudgetExhausted
              ? {}
              : softBudgetExhausted
                ? {
                    requeueOnSoftBudget: true,
                    ...(softBudgetKind ? { softBudgetKind } : {}),
                  }
                : shouldDefer
                  ? {
                      deferToBack: true,
                      llmQuotaExhausted: deferredErrorKind === "quota_exhausted",
                      hadProgress,
                      reason: deferredReason,
                    }
                  : maxSubagentsExhausted
                    ? { requeueOnMaxSubagents: true }
                    : {},
        );
        // Trigger ReportAgent asynchronously AFTER container release, running slot
        // cleanup, and scheduler pump so the next queued task is never blocked.
        if (!this.shuttingDown && !restoreTerminalStatus && finalStatus === "finished" && current) {
          const project = this.graph.getProject(current.projectId);
          if (shouldAutoGenerateReport(current, project)) {
            void this.triggerTaskReport(taskId, { reason: "auto_on_finished" }).catch(() => {
              // Error already persisted in task_reports and emitted to logs/SSE.
            });
          }
        }
      });

    this.runningTasks.set(taskId, runPromise);
    this.api?.emit({ type: "scheduler_updated", state: this.scheduler.getState() });
  }

  /**
   * Launch an ad-hoc user-prompted manual Agent (`kind: "manual"`) inside a Task.
   * Works independently of the main Planner loop even when the Task is `finished`.
   */
  startManualAgent(
    taskId: string,
    input: {
      prompt: string;
      model?: string;
      thinkingLevel?: ThinkingLevel;
      includeContext?: boolean;
    },
  ): { agentId: string; taskId: string } {
    if (this.shuttingDown) {
      throw new Error("程序正在停止，无法启动人工 Agent");
    }
    const task = this.graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("prompt 不能为空");
    }

    const agentId = newId("manual");
    this.api?.emit({
      type: "log",
      level: "info",
      taskId,
      projectId: task.projectId,
      message: `启动人工 Agent (${agentId}): ${prompt.length > 80 ? `${prompt.slice(0, 77)}...` : prompt}`,
    });

    const runPromise = this.orchestrator
      .runManualAgent({
        taskId,
        agentKey: agentId,
        prompt,
        ...(input.model?.trim() ? { model: input.model.trim() } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.includeContext !== undefined ? { includeContext: input.includeContext } : {}),
      })
      .then((res) => {
        this.api?.emit({
          type: "log",
          level: res.status === "completed" ? "info" : "warn",
          taskId,
          projectId: task.projectId,
          message: `人工 Agent (${agentId}) 运行结束 (${res.status})，写入 ${res.committed.length} 条事实`,
        });
      })
      .catch((error) => {
        this.api?.emit({
          type: "log",
          level: "error",
          taskId,
          projectId: task.projectId,
          message: `人工 Agent (${agentId}) 运行失败: ${error instanceof Error ? error.message : String(error)}`,
        });
      })
      .finally(() => {
        this.activeManualRuns.delete(agentId);
      });

    this.activeManualRuns.set(agentId, runPromise);
    return { agentId, taskId };
  }

  /** Abort an active manual Agent launched under `taskId`. */
  stopManualAgent(taskId: string, agentId: string): boolean {
    const run = this.repos.agentRuns.get(agentId);
    if (!run || run.taskId !== taskId || run.kind !== "manual") {
      return false;
    }
    return this.orchestrator.stopManualAgent(agentId, "task_stopped");
  }

  /** Trigger ReportAgent for a Task regardless of status (either awaited or background). */
  async triggerTaskReport(
    taskId: string,
    options?: { templateOverride?: string; reason?: "auto_on_finished" | "manual"; wait?: boolean },
  ): Promise<TaskReport> {
    const promise = this.reportAgent.generateTaskReport({
      taskId,
      ...(options?.templateOverride ? { templateOverride: options.templateOverride } : {}),
      reason: options?.reason ?? "manual",
    });
    if (options?.wait === false) {
      void promise.catch(() => {});
      const current = this.repos.taskReports.get(taskId);
      if (current) return current;
    }
    return promise;
  }

  /**
   * Register a PlatformProvider and wire a project-aware programmatic checker
   * so projects configured via the UI or API work without restarting.
   */
  registerPlatformProvider(provider: PlatformProvider): void {
    registerProviderInRegistry(this.plugins, provider);
    if (!provider.checkerName) return;

    const checkerName = provider.checkerName;
    this.checkerRegistry.register({
      name: checkerName,
      verify: async (ctx) => {
        const project = this.graph.getProject(ctx.task.projectId);
        const cfg = project?.settings.platform;
        if (cfg && cfg.kind === provider.kind && cfg.baseUrl && cfg.token) {
          const plugin = provider.createPlugin({
            baseUrl: cfg.baseUrl,
            token: cfg.token,
            ...(cfg.teamId ? { teamId: cfg.teamId } : {}),
          });
          return plugin.asChecker().verify(ctx);
        }

        const fallback = this.plugins.checkers.get(checkerName);
        if (fallback) {
          return fallback.verify(ctx);
        }

        return {
          passed: false,
          reason: `当前项目未配置平台插件 "${provider.label}" 的 URL/Token 凭据，请在项目设置中补充。`,
        };
      },
    });
  }

  /**
   * Create an LLM judge that runs inside the Task workspace.
   *
   * The judge is created by whoever registers it, but it must not see the
   * repository the CLI was started from — only the Task's own workspace.
   * This factory wires that up so callers cannot forget it.
   */
  createJudge(
    name: string,
    options: Omit<LlmJudgeOptions, "name" | "resolveCwd"> = {},
  ): LlmJudgeChecker {
    return new LlmJudgeChecker({
      getModelRuntime: () => this.models.getRuntime(),
      repos: this.repos,
      onAgentUpdate: (run) => {
        this.api?.emit({ type: "agent_updated", agent: summarizeAgentRun(run) });
      },
      ...options,
      name,
      resolveCwd: (taskId) => this.workspaces.workspace(taskId),
    });
  }

  /**
   * Acquire the DB runtime lock (if not already held by another live Suisei
   * instance) and recover stale `running` tasks, agent runs, and scheduler queue
   * entries left over from a prior crash.
   */
  recoverStaleState(): boolean {
    if (this.staleRecovered) return false;
    this.runtimeLock ??= acquireRuntimeLock(this.options.databasePath);
    if (!this.runtimeLock) {
      this.options.log?.(
        "warn",
        "检测到另一个正在运行的 Suisei 实例，已跳过残留 running 状态清理以避免误伤在线任务",
      );
      return false;
    }
    this.staleRecovered = true;

    for (const staleTask of this.graph.listTasks()) {
      if (staleTask.status === "running") {
        this.graph.setTaskStatus(staleTask.id, "active");
      }
      if (
        staleTask.status === "running" ||
        staleTask.status === "active" ||
        staleTask.status === "pending"
      ) {
        for (const possibility of this.graph.listPossibilities(staleTask.id)) {
          if (possibility.owner && !possibility.toFactId && !possibility.toGoalId) {
            this.graph.releasePossibility(possibility.id);
          }
        }
      }
    }
    for (const staleRun of this.repos.agentRuns.listAll()) {
      if (staleRun.status === "running") {
        this.repos.agentRuns.update(staleRun.id, {
          status: "failed",
          finishedAt: now(),
          error: "进程异常中断",
        });
      }
    }
    for (const project of this.graph.listProjects()) {
      for (const report of this.repos.taskReports.listByProject(project.id)) {
        if (report.status === "generating") {
          this.repos.taskReports.upsert({
            ...report,
            status: "failed",
            error: "进程异常中断",
            updatedAt: now(),
          });
        }
      }
    }
    this.scheduler.recoverStaleEntries();
    return true;
  }

  /** Synchronously release the file runtime lock if owned by this instance. */
  releaseRuntimeLock(): void {
    this.runtimeLock?.release();
    this.runtimeLock = null;
  }

  /** Export a project's full dataset (graph, assets, tasks, runs, progress logs). */
  exportProject(projectId: string, options?: ExportProjectOptions): ProjectExportBundle {
    return exportProjectBundle({
      projectId,
      repos: this.repos,
      workspaces: this.workspaces,
      options,
    });
  }

  /** Import a project archive bundle into this Suisei database and workspaces. */
  importProject(
    bundle: ProjectExportBundle | Buffer | string | unknown,
    options?: ImportProjectOptions,
  ): ImportProjectResult {
    return importProjectBundle({
      bundle,
      graph: this.graph,
      repos: this.repos,
      workspaces: this.workspaces,
      options,
      isTaskRunning: (taskId) => this.isTaskRunning(taskId),
      onProjectReplaced: () => {
        this.api?.emit({ type: "scheduler_updated", state: this.scheduler.getState() });
      },
    });
  }

  /** Start the HTTP API. */
  async serve(port?: number, host?: string): Promise<{ port: number }> {
    const bound = await this.api!.listen({
      ...(port !== undefined ? { port } : {}),
      ...(host !== undefined ? { host } : {}),
    });
    // Defer stale cleanup until the HTTP socket is bound so a colliding startup
    // that fails with EADDRINUSE never resets live runs in the shared DB.
    this.recoverStaleState();
    this.scheduler.pump();
    return bound;
  }

  /**
   * Close a task's remote container (coalescing concurrent/duplicate calls per
   * completion or finished transition).
   *
   * When `options.force` is true (task marked `finished`), unconditionally
   * invokes the platform plugin's `closeContainer` unless a soft close for this
   * completion already succeeded in closing it.
   */
  async closeTaskContainer(taskId: string, options?: { force?: boolean }): Promise<boolean> {
    const requestedForce = Boolean(options?.force);
    const existing = this.terminalCloseStates.get(taskId);
    if (existing) {
      if (!requestedForce || existing.force) {
        return existing.promise;
      }
      let tracked!: Promise<boolean>;
      tracked = existing.promise
        .catch(() => false)
        // A prior soft close does not satisfy a force close: if another path
        // (e.g. target recovery) started a new instance afterwards, `force: true`
        // must still issue an unconditional platform close.
        .then(() => this.executeCloseTaskContainer(taskId, { force: true }))
        .then((closed) => {
          this.pruneTerminalCloseState(taskId, tracked, closed);
          return closed;
        });
      this.terminalCloseStates.set(taskId, { promise: tracked, force: true });
      return tracked;
    }

    let tracked!: Promise<boolean>;
    tracked = this.executeCloseTaskContainer(taskId, options).then((closed) => {
      this.pruneTerminalCloseState(taskId, tracked, closed);
      return closed;
    });
    this.terminalCloseStates.set(taskId, { promise: tracked, force: requestedForce });
    return tracked;
  }

  private pruneTerminalCloseState(
    taskId: string,
    tracked: Promise<boolean>,
    closed: boolean,
  ): void {
    if (this.terminalCloseStates.get(taskId)?.promise !== tracked) return;
    const current = this.graph.getTask(taskId);
    const keepCached =
      this.isTaskRunning(taskId) ||
      this.activeRuns.has(taskId) ||
      (closed && (current?.status === "completed" || current?.status === "finished"));
    if (!keepCached) {
      this.terminalCloseStates.delete(taskId);
    }
  }

  private async executeCloseTaskContainer(
    taskId: string,
    options?: { force?: boolean },
  ): Promise<boolean> {
    const latest = this.graph.getTask(taskId);
    if (!latest) return false;
    const isRemote = classifyRemoteTask(latest, this.graph, (kind) =>
      this.plugins.providers.get(kind),
    );
    if (isRemote) {
      this.scheduler.markContainerClosing(taskId, latest.projectId);
    }
    let releaseFailed = false;
    try {
      const closed = await closeTaskContainerIfActive(this.graph, latest, this.plugins, options);
      if (closed) {
        this.api?.emit({
          type: "log",
          level: "info",
          taskId,
          projectId: latest.projectId,
          message:
            latest.status === "finished"
              ? `任务 "${latest.title}" 已标记为 finished，已强制关闭远程环境并释放并发槽位`
              : latest.status === "completed"
                ? `任务 "${latest.title}" 已达成 Goal，已关闭远程容器并释放并发槽位`
                : `任务 "${latest.title}" 准备异常，已清理残留远程容器并释放并发槽位`,
        });
      }
      return closed;
    } catch (closeErr) {
      releaseFailed = true;
      this.api?.emit({
        type: "log",
        level: "warn",
        taskId,
        projectId: latest.projectId,
        message: `关闭任务 "${latest.title}" 远程容器时出错: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      });
      return false;
    } finally {
      if (isRemote) {
        this.scheduler.notifyContainerReleased(taskId, !releaseFailed);
      }
    }
  }

  /**
   * Close challenge instances the platform still holds open for Tasks that are
   * already terminal locally (`finished`/`completed`/`stopped`).
   *
   * This is the safety net for the deadlock where a close call failed with a
   * platform 504 and the Task nevertheless reached a terminal status: the
   * platform keeps reporting `max active challenge instances reached` while the
   * local scheduler sees nothing running, so no queued remote Task can start.
   *
   * Returns how many instances were actually released.
   */
  async reconcileRemoteContainers(
    options?: RemoteContainerReconcileOptions,
  ): Promise<number> {
    const reclaimQueued = new Set(options?.reclaimQueuedTaskIds ?? []);
    let closedCount = 0;
    const projects = this.graph.listProjects();
    for (const project of projects) {
      const resolved = resolveProjectPlatform(project, this.plugins);
      const plugin = resolved?.plugin;
      if (!resolved?.provider.supportsContainer || !plugin?.listChallengeStatuses) continue;
      const hasCandidateTask = this.graph.listTasks(project.id).some(
        (task) =>
          Boolean(task.externalId) &&
          (RECONCILABLE_TERMINAL_STATUSES.has(task.status) ||
            this.isReclaimableQueuedTask(task.id, reclaimQueued)) &&
          !this.isTaskRunning(task.id) &&
          !this.activeRuns.has(task.id),
      );
      if (!hasCandidateTask) continue;

      let statuses: Awaited<ReturnType<NonNullable<typeof plugin.listChallengeStatuses>>>;
      try {
        statuses = await plugin.listChallengeStatuses();
      } catch {
        // Token expired / platform unreachable for this project: skip it.
        continue;
      }

      for (const status of statuses) {
        const containerStatus = (status.containerStatus ?? "").trim().toLowerCase();
        if (containerStatus === "stopped" || containerStatus === "none") continue;
        const hasAddresses = (status.addresses?.length ?? 0) > 0;
        if (!hasAddresses && containerStatus !== "available") continue;

        const task = this.findProjectTask(project.id, status.externalId);
        if (!task) continue;
        const isTerminal = RECONCILABLE_TERMINAL_STATUSES.has(task.status);
        const isIdleReservation = this.isReclaimableQueuedTask(task.id, reclaimQueued);
        if (!isTerminal && !isIdleReservation) continue;
        if (this.isTaskRunning(task.id) || this.activeRuns.has(task.id)) continue;

        try {
          const closed = await closeTaskContainerIfActive(this.graph, task, this.plugins, {
            force: true,
          });
          if (closed) {
            closedCount += 1;
            this.api?.emit({
              type: "log",
              level: "info",
              taskId: task.id,
              projectId: project.id,
              message: isTerminal
                ? `任务 "${task.title}" 本地已终结但平台实例仍在运行，已回收并释放并发槽位`
                : `任务 "${task.title}" 仍在排队待发，其占用的平台实例为空闲预留，已回收以释放并发槽位`,
            });
          }
        } catch {
          // Best effort: a later reconciliation pass will retry.
        }
      }
    }
    return closedCount;
  }

  /**
   * Whether a queued Task's platform container may be released as an idle
   * reservation.
   *
   * The scheduler only nominates Tasks while the platform is saturated and
   * other remote Tasks are waiting, but the runtime re-checks the Task state
   * itself: a Task that started running (or is mid-`prepareTask`) is using its
   * container and must keep it.
   */
  private isReclaimableQueuedTask(
    taskId: string,
    reclaimQueued: ReadonlySet<string>,
  ): boolean {
    if (!reclaimQueued.has(taskId)) return false;
    if (this.isTaskRunning(taskId) || this.activeRuns.has(taskId)) return false;
    if (this.scheduler?.isPreparingTask(taskId)) return false;
    const task = this.graph.getTask(taskId);
    // Only a Task that is queued for work may have its reservation released.
    // A Task still marked "running" is using its container.
    if (!task || !isRunnableTaskStatus(task.status)) return false;
    return true;
  }

  private findProjectTask(projectId: string, externalId: string): Task | undefined {
    const tasks = this.graph.listTasks(projectId);
    return tasks.find((t) => t.externalId === externalId);
  }

  /**
   * Pause global auto-scheduling (preserving queue order) and stop every running
   * task in `projectId`, aborting in-flight runs/agents and reclaiming containers.
   */
  stopAllProjectTasks(projectId: string): {
    projectId: string;
    stoppedTaskIds: string[];
    stoppedCount: number;
    autoScheduleEnabled: false;
    state: SchedulerState;
  } {
    const project = this.graph.getProject(projectId);
    if (!project) {
      throw new Error(`project ${projectId} does not exist`);
    }

    // Pause auto-scheduling before stopping tasks so status/run-finish callbacks
    // cannot pump queued tasks into execution during teardown.
    this.updateRuntimeSettings({ autoScheduleEnabled: false });

    const preparingIds = new Set(this.scheduler.abortPreparingForProject(projectId, "task_stopped"));
    const runningTasks = this.graph
      .listTasks(projectId)
      .filter(
        (task) =>
          task.status === "running" ||
          this.isTaskRunning(task.id) ||
          preparingIds.has(task.id),
      );
    const stoppedTaskIds: string[] = [];
    for (const task of runningTasks) {
      if (task.status !== "stopped") {
        this.graph.setTaskStatus(task.id, "stopped");
      } else {
        const controller = this.runControllers.get(task.id);
        if (controller && !controller.signal.aborted) {
          controller.abort("task_stopped");
        }
        this.orchestrator.stopTaskAgents(task.id, "task_stopped");
        void this.closeTaskContainer(task.id, { force: false });
      }
      stoppedTaskIds.push(task.id);
    }

    this.api?.emit({
      type: "log",
      level: "info",
      projectId,
      message: `已停止项目 "${project.title}" 的 ${stoppedTaskIds.length} 个运行中任务，并暂停自动调度`,
    });

    return {
      projectId,
      stoppedTaskIds,
      stoppedCount: stoppedTaskIds.length,
      autoScheduleEnabled: false,
      state: this.scheduler.getState(projectId),
    };
  }

  /**
   * Stop and drain any running/preparing tasks, agents, and containers under
   * `projectId` before deleting the project row from SQLite so orphaned
   * background agents cannot linger or hit FOREIGN KEY errors.
   */
  async deleteProject(projectId: string, timeoutMs = 5_000): Promise<boolean> {
    const project = this.graph.getProject(projectId);
    if (!project) return false;

    const tasks = this.graph.listTasks(projectId);
    const queuedBefore = this.repos.schedulerQueue.listByProject(projectId).length;
    this.scheduler.clear(projectId);

    const activePromises: Array<Promise<unknown>> = [
      this.scheduler.waitForProjectIdle(projectId, timeoutMs),
    ];
    for (const task of tasks) {
      const wasActive =
        task.status === "running" ||
        this.isTaskRunning(task.id) ||
        this.scheduler.isPreparingTask(task.id);
      if (task.status === "running") {
        this.graph.setTaskStatus(task.id, "stopped");
      } else {
        const controller = this.runControllers.get(task.id);
        if (controller && !controller.signal.aborted) {
          controller.abort("task_stopped");
        }
        this.orchestrator.stopTaskAgents(task.id, "task_stopped");
      }
      if (wasActive) {
        activePromises.push(this.closeTaskContainer(task.id, { force: false }).catch(() => false));
      }
      const runPromise = this.runningTasks.get(task.id);
      if (runPromise) {
        activePromises.push(runPromise.catch(() => undefined));
      }
    }

    if (activePromises.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(activePromises),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    const deleted = this.graph.deleteProject(projectId);
    if (deleted && queuedBefore > 0) {
      this.api?.emit({ type: "scheduler_updated", state: this.scheduler.getState() });
    }
    return deleted;
  }

  /**
   * Gracefully pause all running tasks, stop in-flight Planner/Supervisor/Subagent
   * sessions, freeze the scheduler, and wait for container reclamation (bounded
   * by `timeoutMs`, default 15s) before shutting down.
   */
  async pauseAllTasks(options?: {
    timeoutMs?: number;
  }): Promise<{ pausedTasks: number; stoppedAgents: number }> {
    this.shuttingDown = true;
    this.scheduler.dispose();

    const pausedTaskIds = Array.from(this.runningTasks.keys());
    for (const controller of this.runControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort("task_paused");
      }
    }
    const runnerStopped = this.taskRunner.stopAll("task_paused");
    const stoppedAgents = this.orchestrator.stopAllAgents("task_paused");

    if (pausedTaskIds.length > 0 || runnerStopped > 0 || stoppedAgents > 0) {
      const msg = `程序停止，正在暂停 ${Math.max(pausedTaskIds.length, runnerStopped)} 个运行中任务并终止 ${stoppedAgents} 个 Subagent`;
      this.options.log?.("info", msg);
      this.api?.emit({ type: "log", level: "info", message: msg });
    }

    const timeoutMs = Math.max(0, options?.timeoutMs ?? 15_000);
    const drain = async (): Promise<void> => {
      await this.scheduler.waitForIdle();
      if (this.runningTasks.size > 0) {
        await Promise.allSettled(Array.from(this.runningTasks.values()));
      }
      if (this.activeManualRuns.size > 0) {
        await Promise.allSettled(Array.from(this.activeManualRuns.values()));
      }
      await this.taskRunner.waitForAll();
      if (this.terminalCloseStates.size > 0) {
        await Promise.allSettled(Array.from(this.terminalCloseStates.values(), (s) => s.promise));
      }
    };

    const drainPromise = drain();
    if (timeoutMs === 0) {
      await drainPromise;
    } else {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          drainPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              this.options.log?.("warn", `等待任务暂停与容器回收超时 (${timeoutMs}ms)，继续关闭`);
              resolve();
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    return {
      pausedTasks: Math.max(pausedTaskIds.length, runnerStopped),
      stoppedAgents,
    };
  }

  /** Stop all running tasks cleanly, close HTTP API & SQLite, and release the lock. */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      try {
        this.vollection.cancelActiveDownload();
        this.nekozuki.cancelActiveDownload();
        await this.pauseAllTasks();
        await this.dockerSandbox.cleanupAll().catch(() => {});
        await Promise.all([
          this.vollection.waitForActiveDownload().catch(() => {}),
          this.nekozuki.waitForActiveDownload().catch(() => {}),
        ]);
        try {
          await this.api?.close();
        } catch {
          // The server may never have been started; closing a stopped
          // server is not an error worth surfacing.
        }
        this.db.close();
      } finally {
        this.releaseRuntimeLock();
      }
    })();
    return this.closePromise;
  }
}
