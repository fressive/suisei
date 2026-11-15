import { Database } from "./db/database.ts";
import { createSqliteRepositories } from "./repositories/sqlite/index.ts";
import type { Repositories } from "./repositories/interfaces.ts";
import { GraphService } from "./graph/graph-service.ts";
import { CheckerService } from "./checker/checker-service.ts";
import { CheckerRegistry } from "./checker/types.ts";
import { LlmJudgeChecker, type LlmJudgeOptions } from "./checker/llm-judge.ts";
import { Orchestrator } from "./orchestrator/orchestrator.ts";
import { TaskRunner, type RunSummary } from "./orchestrator/task-runner.ts";
import { LlmPlanner } from "./orchestrator/planner.ts";
import { WorkspaceManager } from "./orchestrator/workspace.ts";
import { ApiServer } from "./api/server.ts";
import { createPluginRegistry, type PluginRegistry } from "./plugins/types.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "./settings.ts";
import type { RuntimeSettings, ThinkingLevel } from "./types.ts";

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
  private readonly planner: LlmPlanner;
  private readonly api: ApiServer | undefined;
  private readonly runningTasks = new Map<string, Promise<RunSummary>>();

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
      log: emitLog,
    });

    this.planner = new LlmPlanner({
      ...(this.runtimeSettings.plannerModel ? { model: this.runtimeSettings.plannerModel } : {}),
      ...(this.runtimeSettings.thinkingLevel
        ? { thinkingLevel: this.runtimeSettings.thinkingLevel }
        : {}),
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
      log: emitLog,
    });

    this.api = new ApiServer({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      checkerRegistry: this.checkerRegistry,
      plugins: this.plugins,
      workspaces: this.workspaces,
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

    return { ...updated };
  }

  /** Whether a background `taskRunner.run()` is active for `taskId`. */
  isTaskRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId);
  }

  /** Trigger a background run of `taskRunner.run(taskId)`. */
  startTaskRun(taskId: string, runOptions?: { maxRounds?: number }): void {
    const task = this.graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    if (this.runningTasks.has(taskId)) {
      throw new Error(`task ${taskId} is already running`);
    }
    if (task.status === "stopped") {
      throw new Error("任务已停止，请先恢复为 active 状态");
    }

    this.api?.emit({ type: "task_run", taskId, running: true });
    this.api?.emit({
      type: "log",
      level: "info",
      taskId,
      message: `开始运行任务 ${task.title} (${taskId})`,
    });

    const runPromise = this.taskRunner
      .run(taskId, runOptions)
      .then((summary) => {
        this.api?.emit({
          type: "log",
          level: "info",
          taskId,
          message: `任务运行结束: ${summary.rounds} 轮, 新增 ${summary.factsAdded} 条事实, ${summary.possibilitiesDeclared} 条方向`,
        });
        return summary;
      })
      .catch((error) => {
        this.api?.emit({
          type: "log",
          level: "error",
          taskId,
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
        this.api?.emit({ type: "task_run", taskId, running: false });
      });

    this.runningTasks.set(taskId, runPromise);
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

  /** Stop the HTTP API and close the database. */
  async close(): Promise<void> {
    try {
      await this.api?.close();
    } catch {
      // The server may never have been started; closing a stopped
      // server is not an error worth surfacing.
    }
    this.db.close();
  }
}
