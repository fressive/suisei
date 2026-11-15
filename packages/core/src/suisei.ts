import { Database } from "./db/database.ts";
import { createSqliteRepositories } from "./repositories/sqlite/index.ts";
import type { Repositories } from "./repositories/interfaces.ts";
import { GraphService } from "./graph/graph-service.ts";
import { CheckerService } from "./checker/checker-service.ts";
import { CheckerRegistry } from "./checker/types.ts";
import { LlmJudgeChecker, type LlmJudgeOptions } from "./checker/llm-judge.ts";
import { Orchestrator } from "./orchestrator/orchestrator.ts";
import { TaskRunner } from "./orchestrator/task-runner.ts";
import { LlmPlanner } from "./orchestrator/planner.ts";
import { WorkspaceManager } from "./orchestrator/workspace.ts";
import { ApiServer } from "./api/server.ts";
import { createPluginRegistry, type PluginRegistry } from "./plugins/types.ts";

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
  private readonly api: ApiServer | undefined;

  private readonly options: SuiseiOptions;

  constructor(options: SuiseiOptions) {
    this.options = options;
    this.db = new Database(options.databasePath);
    this.repos = createSqliteRepositories(this.db);
    this.workspaces = new WorkspaceManager(options.dataRoot);

    // The API server subscribes to the graph's events itself, so the SSE
    // stream works no matter how the GraphService was constructed.
    this.graph = new GraphService(this.repos);
    this.checker = new CheckerService(this.graph, this.repos, this.checkerRegistry);
    this.orchestrator = new Orchestrator({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      workspaces: this.workspaces,
      ...(options.agentModel ? { agentModel: options.agentModel } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
    this.taskRunner = new TaskRunner({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      orchestrator: this.orchestrator,
      planner: new LlmPlanner({
        ...(options.plannerModel ? { model: options.plannerModel } : {}),
        // The planner runs inside the runtime: it sees the Task workspace,
        // not the repository the CLI was started from.
        resolveCwd: (taskId) => this.workspaces.workspace(taskId),
      }),
      ...(options.log ? { log: options.log } : {}),
    });

    this.api = new ApiServer({
      graph: this.graph,
      repos: this.repos,
      checker: this.checker,
      ...(options.webRoot ? { webRoot: options.webRoot } : {}),
      ...(options.log ? { log: options.log } : {}),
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
