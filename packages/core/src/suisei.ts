import { Database } from "./db/database.ts";
import { createSqliteRepositories } from "./repositories/sqlite/index.ts";
import { summarizeAgentRun } from "./repositories/sqlite/mappers.ts";
import type { Repositories } from "./repositories/interfaces.ts";
import { GraphService } from "./graph/graph-service.ts";
import { CheckerService } from "./checker/checker-service.ts";
import { CheckerRegistry } from "./checker/types.ts";
import { LlmJudgeChecker, type LlmJudgeOptions } from "./checker/llm-judge.ts";
import { Orchestrator } from "./orchestrator/orchestrator.ts";
import { TaskScheduler } from "./orchestrator/scheduler.ts";
import { TaskRunner, type RunSummary } from "./orchestrator/task-runner.ts";
import { LlmPlanner } from "./orchestrator/planner.ts";
import { WorkspaceManager } from "./orchestrator/workspace.ts";
import { ApiServer } from "./api/server.ts";
import { ModelService } from "./models/model-service.ts";
import { closeTaskContainerIfActive, prepareTaskContainer } from "./plugins/sync.ts";
import {
  createPluginRegistry,
  registerPlatformProvider as registerProviderInRegistry,
  type PlatformProvider,
  type PluginRegistry,
} from "./plugins/types.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "./settings.ts";
import { now } from "./ids.ts";
import type {
  AgentRunRecord,
  RuntimeSettings,
  TaskRunInfo,
  TaskRunPhase,
  ThinkingLevel,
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
  /** Model used by LLM judges. Should differ from the exploring model. */
  judgeModel?: string;
  /** Serve the built web app from this directory. */
  webRoot?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export class Suisei {
  readonly db: Database;
  readonly repos: Repositories;
  readonly graph: GraphService;
  readonly checkerRegistry = new CheckerRegistry();
  readonly checker: CheckerService;
  readonly orchestrator: Orchestrator;
  readonly taskRunner: TaskRunner;
  readonly workspaces: WorkspaceManager;
  readonly plugins: PluginRegistry = createPluginRegistry();
  readonly models: ModelService;
  readonly scheduler: TaskScheduler;
  private readonly planner: LlmPlanner;
  private readonly api: ApiServer | undefined;
  private readonly runningTasks = new Map<string, Promise<RunSummary>>();
  private readonly activeRuns = new Map<string, TaskRunInfo>();
  private readonly finishedClosePromises = new Map<string, Promise<boolean>>();

  private readonly options: SuiseiOptions;
  private readonly initialSettings: Partial<RuntimeSettings>;
  private runtimeSettings: RuntimeSettings;

  constructor(options: SuiseiOptions) {
    this.options = options;
    this.db = new Database(options.databasePath);
    this.repos = createSqliteRepositories(this.db);
    this.workspaces = new WorkspaceManager(options.dataRoot);

    this.initialSettings = {
      ...(options.agentModel ? { agentModel: options.agentModel } : {}),
      ...(options.plannerModel ? { plannerModel: options.plannerModel } : {}),
      ...(options.judgeModel ? { judgeModel: options.judgeModel } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
    };
    this.runtimeSettings = loadRuntimeSettings(this.repos.settings, this.initialSettings);
    this.models = new ModelService({ settings: this.repos.settings });

    const emitLog = (level: "info" | "warn" | "error", message: string): void => {
      if (options.log) {
        options.log(level, message);
      } else {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      }
      this.api?.emit({ type: "log", level, message });
    };

    // The API server subscribes to the graph's events itself, so the SSE
    // stream works no matter how the GraphService was constructed.
    this.graph = new GraphService(this.repos);
    // Recover tasks and agent runs that remained in `running` state after an unclean shutdown.
    for (const staleTask of this.graph.listTasks()) {
      if (staleTask.status === "running") {
        this.graph.setTaskStatus(staleTask.id, "active");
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
    const emitAgentUpdate = (run: AgentRunRecord): void => {
      this.api?.emit({ type: "agent_updated", agent: summarizeAgentRun(run) });
    };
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
          (this.runtimeSettings.thinkingLevel || undefined) as ThinkingLevel | undefined,
      }),
    );

    this.orchestrator = new Orchestrator({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      workspaces: this.workspaces,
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
      getModelRuntime: () => this.models.getRuntime(),
      onAgentUpdate: emitAgentUpdate,
      log: emitLog,
    });

    this.planner = new LlmPlanner({
      ...(this.runtimeSettings.plannerModel ? { model: this.runtimeSettings.plannerModel } : {}),
      ...(this.runtimeSettings.thinkingLevel
        ? { thinkingLevel: this.runtimeSettings.thinkingLevel }
        : {}),
      getModelRuntime: () => this.models.getRuntime(),
      repos: this.repos,
      onAgentUpdate: emitAgentUpdate,
      // The planner runs inside the runtime: it sees the Task workspace,
      // not the repository the CLI was started from.
      resolveCwd: (taskId) => this.workspaces.workspace(taskId),
    });

    this.taskRunner = new TaskRunner({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      orchestrator: this.orchestrator,
      planner: this.planner,
      maxRounds: this.runtimeSettings.maxRounds,
      maxDispatchPerRound: this.runtimeSettings.maxDispatchPerRound,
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
      prepareTask: async (taskId, requiresRemote) => {
        if (!requiresRemote) return;
        const task = this.graph.getTask(taskId);
        if (!task) return;
        const prep = await prepareTaskContainer(this.graph, this.repos, task, this.plugins);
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
      startTask: (taskId) => this.startTaskRun(taskId),
      onStateChange: (state) => {
        this.api?.emit({ type: "scheduler_updated", state });
      },
      onLog: (level, message, context) => {
        this.api?.emit({
          type: "log",
          level,
          message,
          ...(context?.taskId ? { taskId: context.taskId } : {}),
          ...(context?.projectId ? { projectId: context.projectId } : {}),
        });
      },
    });
    this.scheduler.recoverStaleEntries();
    this.graph.onEvent((event) => {
      if (event.type === "task_status" && event.taskId && event.status) {
        this.scheduler.onTaskStatusChanged(event.taskId, event.status);
        if (event.status === "finished") {
          void this.closeTaskContainer(event.taskId, { force: true });
        } else {
          this.finishedClosePromises.delete(event.taskId);
        }
      }
    });

    this.api = new ApiServer({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      checkerRegistry: this.checkerRegistry,
      plugins: this.plugins,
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
        isTaskRunning: (taskId) => this.isTaskRunning(taskId),
        getTaskRunInfo: (taskId) => this.getTaskRunInfo(taskId),
        listActiveRuns: () => this.listActiveRuns(),
        getSchedulerState: (projectId) => this.scheduler.getState(projectId),
        enqueueSchedulerTasks: (taskIds, opts) => this.scheduler.enqueue(taskIds, opts),
        removeSchedulerTasks: (taskIds) => this.scheduler.remove(taskIds),
        reorderSchedulerQueue: (orderedTaskIds, projectId) =>
          this.scheduler.reorder(orderedTaskIds, projectId),
        clearSchedulerQueue: (projectId) => this.scheduler.clear(projectId),
        notifySchedulerConfigChanged: () => this.scheduler.notifyConfigChanged(),
        closeTaskContainer: (taskId, opts) => this.closeTaskContainer(taskId, opts),
      },
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
  }

  /** Return the effective runtime settings. */
  getRuntimeSettings(): RuntimeSettings {
    return { ...this.runtimeSettings };
  }

  /** Persist runtime settings in SQLite and apply them immediately. */
  updateRuntimeSettings(patch: Partial<RuntimeSettings>): RuntimeSettings {
    const updated = saveRuntimeSettings(this.repos.settings, patch, this.initialSettings);
    this.runtimeSettings = updated;

    this.orchestrator.updateOptions({
      agentModel: updated.agentModel || undefined,
      provider: updated.provider || undefined,
      thinkingLevel: (updated.thinkingLevel || undefined) as ThinkingLevel | undefined,
      timeoutMs: updated.timeoutMs,
      concurrency: {
        maxConcurrentSubagents: updated.maxConcurrentSubagents,
        maxConcurrentPerTask: updated.maxConcurrentPerTask,
        maxConcurrentPerProvider: updated.maxConcurrentPerProvider,
      },
    });
    this.planner.updateOptions({
      model: updated.plannerModel || undefined,
      thinkingLevel: (updated.thinkingLevel || undefined) as ThinkingLevel | undefined,
    });
    this.taskRunner.updateOptions({
      maxRounds: updated.maxRounds,
      maxDispatchPerRound: updated.maxDispatchPerRound,
    });
    this.scheduler.notifyConfigChanged();

    return { ...updated };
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
  startTaskRun(taskId: string, runOptions?: { maxRounds?: number }): void {
    const task = this.graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    if (this.runningTasks.has(taskId)) {
      throw new Error(`task ${taskId} is already running`);
    }
    if (task.status === "stopped") {
      throw new Error("任务已停止，请先恢复为可运行状态");
    }
    if (task.status === "completed" || task.status === "finished") {
      throw new Error(
        task.status === "finished" ? "任务已通过 checker 校验完成" : "任务全部 Goal 已完成",
      );
    }

    const maxRounds = runOptions?.maxRounds ?? this.runtimeSettings.maxRounds;
    const initialRunInfo: TaskRunInfo = {
      taskId,
      startedAt: now(),
      round: 0,
      maxRounds,
      phase: "initializing",
      lastMessage: "正在初始化运行环境",
    };
    this.finishedClosePromises.delete(taskId);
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
      message: `开始运行任务 ${task.title} (${taskId})`,
    });

    const updateRunInfo = (patch: Partial<TaskRunInfo>): void => {
      const current = this.activeRuns.get(taskId);
      if (!current) return;
      const updated: TaskRunInfo = { ...current, ...patch };
      this.activeRuns.set(taskId, updated);
      this.api?.emit({ type: "task_run", taskId, running: true, runInfo: { ...updated } });
    };

    const runPromise = this.taskRunner
      .run(taskId, {
        ...(runOptions?.maxRounds !== undefined ? { maxRounds: runOptions.maxRounds } : {}),
        onRound: (round) => {
          updateRunInfo({ round });
        },
        onPhase: (phase: TaskRunPhase, round: number, detail?: string) => {
          updateRunInfo({ phase, round, ...(detail ? { lastMessage: detail } : {}) });
        },
      })
      .then(async (summary) => {
        this.api?.emit({
          type: "log",
          level: "info",
          taskId,
          projectId: task.projectId,
          message: `任务运行结束: ${summary.rounds} 轮, 新增 ${summary.factsAdded} 条事实, ${summary.possibilitiesDeclared} 条方向`,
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
          completed: false,
          factsAdded: 0,
          possibilitiesDeclared: 0,
          goalsSatisfied: [],
        };
      })
      .finally(() => {
        this.runningTasks.delete(taskId);
        this.activeRuns.delete(taskId);
        this.finishedClosePromises.delete(taskId);
        const current = this.graph.getTask(taskId);
        if (current && current.status === "running") {
          this.graph.setTaskStatus(taskId, "active");
        }
        this.api?.emit({ type: "task_run", taskId, running: false });
        this.scheduler.onTaskRunFinished(taskId);
      });

    this.runningTasks.set(taskId, runPromise);
    this.api?.emit({ type: "scheduler_updated", state: this.scheduler.getState() });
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

  /** Start the HTTP API. */
  async serve(port?: number, host?: string): Promise<{ port: number }> {
    return this.api!.listen({
      ...(port !== undefined ? { port } : {}),
      ...(host !== undefined ? { host } : {}),
    });
  }

  /**
   * Close a task's remote container (coalescing concurrent calls per finished run).
   *
   * When `options.force` is true (task marked `finished`), unconditionally
   * invokes the platform plugin's `closeContainer` even without pre-checking status.
   */
  async closeTaskContainer(taskId: string, options?: { force?: boolean }): Promise<boolean> {
    if (options?.force) {
      const existing = this.finishedClosePromises.get(taskId);
      if (existing) return existing;
    }

    const promise = (async (): Promise<boolean> => {
      const latest = this.graph.getTask(taskId);
      if (!latest) return false;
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
                : `任务 "${latest.title}" 已完成，已关闭远程容器并释放并发槽位`,
          });
        }
        return closed;
      } catch (closeErr) {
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
      }
    })().finally(() => {
      const stillRunning = this.isTaskRunning(taskId) || this.activeRuns.has(taskId);
      if (!stillRunning && this.finishedClosePromises.get(taskId) === promise) {
        this.finishedClosePromises.delete(taskId);
      }
    });

    if (options?.force) {
      this.finishedClosePromises.set(taskId, promise);
    }
    return promise;
  }

  /** Stop the HTTP API and close the database. */
  async close(): Promise<void> {
    if (this.finishedClosePromises.size > 0) {
      await Promise.allSettled(this.finishedClosePromises.values());
    }
    try {
      await this.api?.close();
    } catch {
      // The server may never have been started; closing a stopped
      // server is not an error worth surfacing.
    }
    this.db.close();
  }
}
