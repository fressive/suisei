import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { gzipSync, constants as zlibConstants } from "node:zlib";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { now } from "../ids.ts";
import {
  extractRecordedPlatformHint,
  hasFetchedPlatformHint,
  withTaskHintLock,
} from "../plugins/auto-hint.ts";
import {
  closeTaskContainerIfActive,
  isPlatformRunFinishedError,
  markContainerAssetsStopped,
  recordContainerAddresses,
  resolveProjectPlatform,
  resolveTaskPlatform,
  syncPlatformTasks,
} from "../plugins/sync.ts";
import type {
  PlatformContainerPlugin,
  PlatformProvider,
  PluginRegistry,
} from "../plugins/types.ts";
import { VollectionService } from "../plugins/vollection.ts";
import { NekozukiService } from "../plugins/nekozuki.ts";
import type { WorkspaceManager } from "../orchestrator/workspace.ts";
import {
  TaskScheduler,
  type EnqueueTasksResult,
  type RemoteContainerReconcileOptions,
  type RemoveTasksResult,
} from "../orchestrator/scheduler.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import type { BackgroundProcessSummary } from "../agent/background-process.ts";
import { resolveFactSourceLink, resolveTaskFactSources } from "../agent/fact-tool-link.ts";
import { probeIsolationLayer, supportsBwrap } from "../agent/sandbox-tools.ts";
import { supportsLandlock } from "../agent/landlock/binary.ts";
import { createEmptyTokenUsageSummary, mergeTokenUsageSummaries } from "../agent/usage.ts";
import { ModelService, type CustomProviderInput } from "../models/model-service.ts";
import {
  ProjectImportConflictError,
  ProjectImportValidationError,
  buildProjectExportFilename,
  exportProjectBundle,
  importProjectBundle,
  serializeProjectBundle,
} from "../export/project-archive.ts";
import {
  DEFAULT_REPORT_TEMPLATE,
  ReportAgent,
  buildProjectCombinedMarkdown,
  buildProjectReportsDownloadNames,
  buildProjectReportsZip,
  buildTaskReportDownloadNames,
  shouldAutoGenerateReport,
  type TaskReportExportItem,
} from "../reporting/index.ts";
import {
  encodeConfigBase64,
  encodeConfigCompact,
  exportConcurrencyConfig,
  loadRuntimeSettings,
  normalizeLegacyProjectBudgets,
  parseConcurrencyConfigImport,
  saveRuntimeSettings,
} from "../settings.ts";
import { buildTaskSoftBudgetResetMeta } from "../plugins/auto-hint.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { summarizeAgentRun } from "../repositories/sqlite/mappers.ts";
import {
  buildProjectOverview,
  parseProgressEntries,
  type RuntimeLogEntry,
} from "./project-overview.ts";
import {
  buildProjectMetrics,
  buildTaskMetrics,
  compareProjectMetrics,
  type BroadcastStatsSnapshot,
} from "../metrics/index.ts";
import {
  loadWebAccessConfigView,
  saveWebAccessConfig,
  type WebAccessConfigUpdateInput,
} from "../agent/web-access-config.ts";
import {
  DOTENV_CONFIG_FORMAT,
  exportConfigSectionSnapshot,
  exportGlobalConfigDotenv,
  exportGlobalConfigSnapshot,
  getConfigSectionDescriptor,
  importConfigSectionPayload,
  importGlobalConfigPayload,
  parseConfigSectionId,
  type ConfigSectionId,
} from "../global-config.ts";
import type {
  Asset,
  AssetComponent,
  AssetKind,
  AssetState,
  CheckerKind,
  Fact,
  FactSourceLink,
  GraphEvent,
  ImportConflictStrategy,
  ImportProjectOptions,
  NekozukiLookupMode,
  Possibility,
  Project,
  ProjectSettings,
  RuntimeSettings,
  SchedulerState,
  Task,
  TaskMeta,
  TaskReport,
  TaskRunInfo,
  TaskStatus,
  ThinkingLevel,
  VollectionLookupMode,
} from "../types.ts";

/**
 * HTTP API (spec §8.1).
 *
 * Deliberately dependency-free: `node:http` plus a small router keeps the
 * deployment story at "one executable + one database file".
 *
 * The SSE stream pushes *incremental* graph events, never the whole graph —
 * the frontend updates locally on each event.
 */

export interface ApiRuntimeHooks {
  getSettings: () => RuntimeSettings;
  updateSettings: (patch: Partial<RuntimeSettings>) => RuntimeSettings;
  getEnvironment: () => Record<string, unknown>;
  getConcurrencyStats: () => {
    global: number;
    perTask: Record<string, number>;
    perProvider: Record<string, number>;
  };
  startTaskRun: (
    taskId: string,
    options?: { maxSubagents?: number; maxRounds?: number; manualControl?: boolean },
  ) => void;
  startManualAgent?: (
    taskId: string,
    input: {
      prompt: string;
      model?: string;
      thinkingLevel?: ThinkingLevel;
      includeContext?: boolean;
    },
  ) => { agentId: string; taskId: string };
  stopManualAgent?: (taskId: string, agentId: string) => boolean;
  isTaskRunning: (taskId: string) => boolean;
  getTaskRunInfo?: (taskId: string) => TaskRunInfo | undefined;
  listBackgroundTasks?: (taskId: string) => BackgroundProcessSummary[];
  getBackgroundTaskLogs?: (
    taskId: string,
    bgId: string,
    tailLines?: number,
  ) =>
    | { ok: true; summary: BackgroundProcessSummary; content: string }
    | { ok: false; error: string };
  stopBackgroundTask?: (
    taskId: string,
    bgId: string,
  ) =>
    | { ok: true; summary: BackgroundProcessSummary; wasAlive: boolean }
    | { ok: false; error: string };
  listActiveRuns?: () => TaskRunInfo[];
  getSchedulerState?: (projectId?: string) => SchedulerState;
  enqueueSchedulerTasks?: (taskIds: string[], options?: { front?: boolean }) => EnqueueTasksResult;
  removeSchedulerTasks?: (taskIds: string[]) => RemoveTasksResult;
  reorderSchedulerQueue?: (orderedTaskIds: string[], projectId?: string) => SchedulerState;
  clearSchedulerQueue?: (projectId?: string) => RemoveTasksResult;
  wakeRestingSchedulerTasks?: (projectId?: string) => number;
  notifySchedulerConfigChanged?: () => void;
  closeTaskContainer?: (taskId: string, options?: { force?: boolean }) => Promise<boolean>;
  notifyContainerReleased?: (taskId?: string, released?: boolean) => void;
  /** Close platform challenge instances still held open for terminal Tasks. */
  reconcileRemoteContainers?: (options?: RemoteContainerReconcileOptions) => Promise<number>;
  onAssetChanged?: (asset: Asset) => void;
  getBroadcastStats?: (taskId: string) => BroadcastStatsSnapshot | undefined;
  stopProjectTasks?: (projectId: string) => {
    projectId: string;
    stoppedTaskIds: string[];
    stoppedCount: number;
    autoScheduleEnabled: boolean;
    state: SchedulerState;
  };
  deleteProject?: (projectId: string) => Promise<boolean>;
  generateTaskReport?: (
    taskId: string,
    options?: { templateOverride?: string; reason?: "auto_on_finished" | "manual"; wait?: boolean },
  ) => Promise<TaskReport>;
  getDockerSandboxAvailable?: () => Promise<boolean>;
  isHostSandboxAllowed?: () => boolean;
}

export interface ApiOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  checkerRegistry?: CheckerRegistry;
  plugins?: PluginRegistry;
  vollection?: VollectionService;
  nekozuki?: NekozukiService;
  workspaces?: WorkspaceManager;
  models?: ModelService;
  runtime?: ApiRuntimeHooks;
  /** Static file serving for the built web app. */
  webRoot?: string;
  /** Optional override for the `web-search.json` path edited via `/api/settings/web-access`. */
  webAccessConfigPath?: string;
  port?: number;
  host?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: (ctx: RequestContext) => unknown;
  /**
   * HTTP status for a successful response.
   *
   * A POST that creates something answers 201 Created; everything else
   * answers 200. Without this distinction a client cannot tell "created"
   * from "here is the thing you asked for".
   */
  status: number;
  rawBody?: boolean;
}

interface RequestContext {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  rawBody?: Buffer;
  req: IncomingMessage;
  res: ServerResponse;
}

const MAX_BODY_BYTES = 256 * 1024 * 1024;
const VALID_IMPORT_CONFLICT_STRATEGIES = new Set<ImportConflictStrategy>([
  "copy",
  "clone",
  "replace",
  "fail",
]);

const VALID_CHECKER_KINDS = new Set<CheckerKind>(["programmatic", "llm", "manual"]);
const VALID_ASSET_KINDS = new Set<AssetKind>(["host", "domain", "url", "service", "credential"]);
const VALID_ASSET_STATES = new Set<AssetState>(["unknown", "alive", "suspicious", "compromised"]);
const VALID_MUTABLE_TASK_STATUSES = new Set<TaskStatus>([
  "pending",
  "active",
  "stopped",
  "completed",
  "finished",
]);
const VALID_INITIAL_TASK_STATUSES = new Set<TaskStatus>(["pending", "active", "stopped"]);
const MAX_RECENT_LOGS = 300;

function assertOptionalAssetFingerprintStrings(body: Record<string, unknown> | undefined): void {
  if (!body) return;
  for (const field of ["product", "version", "banner"] as const) {
    const val = body[field];
    if (val !== undefined && val !== null && typeof val !== "string") {
      throw new HttpError(400, `invalid asset ${field}`);
    }
  }
  const components = body["components"];
  if (components !== undefined && components !== null) {
    if (!Array.isArray(components)) {
      throw new HttpError(400, "invalid asset components");
    }
    for (const item of components) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new HttpError(400, "invalid asset component item");
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec["name"] !== "string" || !rec["name"].trim()) {
        throw new HttpError(400, "asset component name must be a non-empty string");
      }
      if (rec["version"] !== undefined && rec["version"] !== null && typeof rec["version"] !== "string") {
        throw new HttpError(400, "invalid asset component version");
      }
      if (rec["role"] !== undefined && rec["role"] !== null && typeof rec["role"] !== "string") {
        throw new HttpError(400, "invalid asset component role");
      }
    }
  }
}

export class ApiServer {
  private readonly server: Server;
  private readonly routes: Route[] = [];
  private readonly listeners = new Set<(event: GraphEvent) => void>();
  private readonly activeStreams = new Set<() => void>();
  private readonly recentLogs: RuntimeLogEntry[] = [];
  private logSeq = 0;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private boundAddress: { host: string; port: number } | null = null;

  private readonly options: ApiOptions;
  private readonly models: ModelService;
  private readonly fallbackScheduler: TaskScheduler | undefined;
  private readonly fallbackReportAgent: ReportAgent | undefined;
  private fallbackVollection: VollectionService | undefined;
  private fallbackNekozuki: NekozukiService | undefined;
  private readonly staticCache = new Map<
    string,
    {
      mtimeMs: number;
      size: number;
      contentType: string;
      etag: string;
      immutable: boolean;
      raw: Buffer;
      gzip: Buffer | null;
    }
  >();
  private readonly factSourcesCache = new Map<
    string,
    { signature: string; sources: Record<string, FactSourceLink> }
  >();

  constructor(options: ApiOptions) {
    this.options = options;
    this.models = options.models ?? new ModelService({ settings: options.repos.settings });
    this.log = options.log ?? (() => undefined);
    if (!options.runtime?.getSchedulerState) {
      this.fallbackScheduler = new TaskScheduler({
        graph: options.graph,
        repos: options.repos,
        getSettings: () =>
          options.runtime
            ? options.runtime.getSettings()
            : loadRuntimeSettings(options.repos.settings),
        getPlatformProvider: (kind) => options.plugins?.providers.get(kind),
        canDispatch: () => Boolean(options.runtime?.startTaskRun),
        isTaskRunning: (taskId) =>
          options.runtime?.isTaskRunning(taskId) ??
          options.graph.getTask(taskId)?.status === "running",
        listRunningTaskIds: () => {
          const active = options.runtime?.listActiveRuns?.();
          if (active) return active.map((item) => item.taskId);
          return options.graph
            .listTasks()
            .filter((t) => t.status === "running")
            .map((t) => t.id);
        },
        startTask: (taskId) => {
          options.runtime?.startTaskRun(taskId);
        },
        onStateChange: (state) => {
          this.emit({ type: "scheduler_updated", state });
        },
      });
    }
    if (!options.runtime?.generateTaskReport) {
      this.fallbackReportAgent = new ReportAgent({
        repos: options.repos,
        resolveModel: (taskId) => {
          const task = options.graph.getTask(taskId);
          const project = task ? options.graph.getProject(task.projectId) : undefined;
          const runtimeSettings = options.runtime
            ? options.runtime.getSettings()
            : loadRuntimeSettings(options.repos.settings);
          return (
            project?.settings.plannerModel ||
            runtimeSettings.plannerModel ||
            project?.settings.agentModel ||
            runtimeSettings.agentModel ||
            undefined
          );
        },
        runPrompt: (input) =>
          this.models.completePromptText({
            ...(input.model ? { model: input.model } : {}),
            prompt: input.prompt,
            ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
            ...(input.reasoningMaxTokens !== undefined
              ? { reasoningMaxTokens: input.reasoningMaxTokens }
              : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          }),
        onEvent: (event) => this.emit(event),
        onAgentUpdate: (run) => this.emit({ type: "agent_updated", agent: summarizeAgentRun(run) }),
      });
    }
    this.registerRoutes();
    // Broadcast every graph event to the SSE clients. Subscribing here —
    // rather than relying on the caller to wire it — keeps the API correct
    // however the GraphService was constructed.
    options.graph.onEvent((event) => {
      this.emit(event as GraphEvent);
    });
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  /** Subscribe to graph events (used by the SSE endpoint). */
  onEvent(listener: (event: GraphEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Broadcast an event to all SSE clients. */
  emit(event: GraphEvent): void {
    if (event.type === "log") {
      const resolvedProjectId =
        event.projectId ??
        (event.taskId ? this.options.graph.getTask(event.taskId)?.projectId : undefined);
      this.recentLogs.push({
        id: `log_${++this.logSeq}`,
        at: now(),
        level: event.level,
        message: event.message,
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      });
      if (this.recentLogs.length > MAX_RECENT_LOGS) {
        this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS);
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log("error", `event listener failed: ${String(error)}`);
      }
    }
  }

  async listen(options: { port?: number; host?: string } = {}): Promise<{ port: number }> {
    const port = options.port ?? this.options.port ?? 4317;
    const host = options.host ?? this.options.host ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, host);
    });
    const address = this.server.address();
    const actual = typeof address === "object" && address ? address.port : port;
    this.boundAddress = { host, port: actual };
    this.log("info", `API listening on http://${host}:${actual}`);
    return { port: actual };
  }

  async close(): Promise<void> {
    this.fallbackScheduler?.dispose();
    this.fallbackVollection?.cancelActiveDownload();
    this.fallbackNekozuki?.cancelActiveDownload();
    for (const closeStream of Array.from(this.activeStreams)) {
      closeStream();
    }
    // Closing a server that never started throws; treat that as a no-op.
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
      // End keep-alive HTTP connections so shutdown does not stall waiting on
      // idle sockets from open browser tabs or fetch clients.
      this.server.closeIdleConnections?.();
      this.server.closeAllConnections?.();
    });
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  private route(
    method: string,
    path: string,
    handler: (ctx: RequestContext) => unknown,
    statusOrOptions: number | { status?: number; rawBody?: boolean } = 200,
  ): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([A-Za-z_]+)/g, (_match, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    const status =
      typeof statusOrOptions === "number" ? statusOrOptions : (statusOrOptions.status ?? 200);
    const rawBody = typeof statusOrOptions === "number" ? false : Boolean(statusOrOptions.rawBody);
    this.routes.push({ method, pattern, keys, handler, status, rawBody });
  }

  private registerRoutes(): void {
    // -----------------------------------------------------------------------
    // Global Events
    // -----------------------------------------------------------------------

    this.route("GET", "/api/events", (ctx) => {
      const projectId = ctx.query.get("projectId")?.trim() || undefined;
      const taskId = ctx.query.get("taskId")?.trim() || undefined;
      const typesRaw = ctx.query.get("types")?.trim();
      const types = typesRaw
        ? new Set(
            typesRaw
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean),
          )
        : undefined;
      this.streamEvents(ctx.res, {
        ...(projectId ? { projectId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(types && types.size > 0 ? { types } : {}),
      });
      return undefined;
    });

    // -----------------------------------------------------------------------
    // Projects
    // -----------------------------------------------------------------------

    this.route("GET", "/api/projects", () =>
      this.options.graph.listProjects().map(sanitizeProject),
    );

    this.route("POST", "/api/projects", (ctx) => {
      const body = ctx.body as {
        title?: string;
        description?: string;
        settings?: ProjectSettings;
      };
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      if (!title) throw new HttpError(400, "title is required");
      const settings =
        body.settings && typeof body.settings === "object"
          ? normalizeProjectSettings(body.settings)
          : undefined;
      const created = this.options.graph.createProject(title, {
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(settings ? { settings } : {}),
      });
      return sanitizeProject(created);
    });

    this.route(
      "POST",
      "/api/projects/import",
      (ctx) => {
        const rawBody = ctx.rawBody;
        if (!rawBody || rawBody.length === 0) {
          throw new HttpError(400, "请上传有效的项目归档文件或 JSON 数据");
        }

        const queryFlag = (key: string): boolean | undefined => {
          const val = ctx.query.get(key);
          if (val === null) return undefined;
          if (val === "1" || val === "true") return true;
          if (val === "0" || val === "false") return false;
          throw new HttpError(400, `${key} 仅支持 1/0 或 true/false`);
        };

        let bundleInput: unknown = rawBody;
        const bodyOptions: Partial<ImportProjectOptions> = {};
        const isGzip = rawBody.length >= 2 && rawBody[0] === 0x1f && rawBody[1] === 0x8b;
        if (!isGzip) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawBody.toString("utf8"));
          } catch {
            throw new HttpError(400, "导入请求体不是有效的 JSON 或 gzip 归档");
          }
          if (
            parsedJson &&
            typeof parsedJson === "object" &&
            !Array.isArray(parsedJson) &&
            "bundle" in parsedJson
          ) {
            const envelope = parsedJson as {
              bundle?: unknown;
              onConflict?: unknown;
              title?: unknown;
              includeAgentRuns?: unknown;
              includeSecrets?: unknown;
              includeProgressLogs?: unknown;
            };
            bundleInput = envelope.bundle;
            if (typeof envelope.onConflict === "string") {
              bodyOptions.onConflict = envelope.onConflict as ImportConflictStrategy;
            }
            if (typeof envelope.title === "string") {
              bodyOptions.title = envelope.title;
            }
            if (typeof envelope.includeAgentRuns === "boolean") {
              bodyOptions.includeAgentRuns = envelope.includeAgentRuns;
            }
            if (typeof envelope.includeSecrets === "boolean") {
              bodyOptions.includeSecrets = envelope.includeSecrets;
            }
            if (typeof envelope.includeProgressLogs === "boolean") {
              bodyOptions.includeProgressLogs = envelope.includeProgressLogs;
            }
          } else {
            bundleInput = parsedJson;
          }
        }

        const queryOnConflict = ctx.query.get("onConflict")?.trim();
        const onConflict = (queryOnConflict ||
          bodyOptions.onConflict ||
          "copy") as ImportConflictStrategy;
        if (!VALID_IMPORT_CONFLICT_STRATEGIES.has(onConflict)) {
          throw new HttpError(
            400,
            `不支持的 onConflict 策略 "${String(onConflict)}"，可选 copy | clone | replace | fail`,
          );
        }

        const queryTitle = ctx.query.get("title");
        const queryIncludeAgentRuns = queryFlag("includeAgentRuns");
        const queryIncludeSecrets = queryFlag("includeSecrets");
        const queryIncludeProgressLogs = queryFlag("includeProgressLogs");

        const options: ImportProjectOptions = {
          onConflict,
          ...(queryTitle !== null
            ? { title: queryTitle }
            : bodyOptions.title !== undefined
              ? { title: bodyOptions.title }
              : {}),
          includeAgentRuns: queryIncludeAgentRuns ?? bodyOptions.includeAgentRuns ?? true,
          includeSecrets: queryIncludeSecrets ?? bodyOptions.includeSecrets ?? true,
          includeProgressLogs: queryIncludeProgressLogs ?? bodyOptions.includeProgressLogs ?? true,
        };

        try {
          const result = importProjectBundle({
            bundle: bundleInput,
            graph: this.options.graph,
            repos: this.options.repos,
            ...(this.options.workspaces ? { workspaces: this.options.workspaces } : {}),
            options,
            isTaskRunning: (taskId) =>
              this.options.runtime?.isTaskRunning(taskId) ??
              this.options.graph.getTask(taskId)?.status === "running",
            onProjectReplaced: () => {
              this.emit({ type: "scheduler_updated", state: this.getSchedulerState() });
            },
          });

          this.emit({
            type: "log",
            level: "info",
            projectId: result.project.id,
            message: `已导入项目 "${result.project.title}"（${result.counts.tasks} 个任务，${result.counts.facts} 条 Fact）`,
          });

          return {
            ...result,
            project: sanitizeProject(result.project),
          };
        } catch (error) {
          if (error instanceof ProjectImportValidationError) {
            throw new HttpError(400, error.message);
          }
          if (error instanceof ProjectImportConflictError) {
            throw new HttpError(409, error.message);
          }
          throw error;
        }
      },
      { rawBody: true },
    );

    this.route("GET", "/api/projects/:pid/export", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");

      const formatParam = (ctx.query.get("format") ?? "json").trim().toLowerCase();
      if (formatParam !== "json" && formatParam !== "gzip") {
        throw new HttpError(400, 'format 仅支持 "json" 或 "gzip"');
      }
      const format = formatParam as "json" | "gzip";

      const includeAgentRuns = ctx.query.get("includeAgentRuns") !== "0";
      const includeSecrets = ctx.query.get("includeSecrets") === "1";
      const includeProgressLogs = ctx.query.get("includeProgressLogs") !== "0";
      const download = format === "gzip" || ctx.query.get("download") === "1";

      const bundle = exportProjectBundle({
        projectId,
        repos: this.options.repos,
        ...(this.options.workspaces ? { workspaces: this.options.workspaces } : {}),
        options: {
          includeAgentRuns,
          includeSecrets,
          includeProgressLogs,
        },
      });
      const payload = serializeProjectBundle(bundle, format);
      const { filename, asciiFallback } = buildProjectExportFilename(
        bundle.project.title,
        format,
        bundle.exportedAt,
      );

      const headers: Record<string, string | number> = {
        "Content-Type": format === "gzip" ? "application/gzip" : "application/json; charset=utf-8",
        "Content-Length": payload.length,
      };
      if (download) {
        headers["Content-Disposition"] =
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
      }
      ctx.res.writeHead(200, headers);
      ctx.res.end(payload);
      return undefined;
    });

    this.route("GET", "/api/reports/default-template", () => ({
      template: DEFAULT_REPORT_TEMPLATE,
    }));

    this.route("GET", "/api/projects/:pid/reports", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");
      const tasks = this.options.graph.listTasks(projectId);
      const reportByTaskId = new Map(
        this.options.repos.taskReports.listByProject(projectId).map((r) => [r.taskId, r]),
      );
      return {
        projectId,
        autoReportEnabled: Boolean(project.settings.autoReportEnabled),
        hasCustomTemplate: Boolean(project.settings.reportTemplate?.trim()),
        defaultTemplate: DEFAULT_REPORT_TEMPLATE,
        reports: tasks.map((task) => ({
          taskId: task.id,
          taskTitle: task.title,
          taskStatus: task.status,
          generateReport:
            typeof task.meta?.generateReport === "boolean" ? task.meta.generateReport : null,
          effectiveAutoReport: shouldAutoGenerateReport(task, project),
          report: reportByTaskId.get(task.id) ?? null,
        })),
      };
    });

    this.route("GET", "/api/projects/:pid/reports/export", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");

      const rawFormat = (ctx.query.get("format") ?? "zip").trim().toLowerCase();
      const format = rawFormat === "md" || rawFormat === "markdown" ? "markdown" : rawFormat;
      if (format !== "zip" && format !== "markdown") {
        throw new HttpError(400, 'format 仅支持 "zip" 或 "markdown"');
      }

      const tasks = this.options.graph.listTasks(projectId);
      const reportByTaskId = new Map(
        this.options.repos.taskReports.listByProject(projectId).map((r) => [r.taskId, r]),
      );
      const items: TaskReportExportItem[] = [];
      for (const task of tasks) {
        const report = reportByTaskId.get(task.id);
        if (report && report.status === "ready" && report.markdown.trim()) {
          items.push({ task, report });
        }
      }
      if (items.length === 0) {
        throw new HttpError(400, "当前项目暂无已生成的报告，请先为任务生成报告");
      }

      const { filename, asciiFallback } = buildProjectReportsDownloadNames(project.title, format);
      const payload =
        format === "zip"
          ? buildProjectReportsZip(items)
          : Buffer.from(buildProjectCombinedMarkdown(project, items), "utf8");

      ctx.res.writeHead(200, {
        "Content-Type":
          format === "zip" ? "application/zip" : "text/markdown; charset=utf-8",
        "Content-Length": payload.length,
        "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      });
      ctx.res.end(payload);
      return undefined;
    });

    this.route("POST", "/api/projects/:pid/stop-all", async (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");

      if (this.options.runtime?.stopProjectTasks) {
        return this.options.runtime.stopProjectTasks(projectId);
      }

      // Pause auto-scheduling first so task status transitions do not pump
      // queued tasks into execution while running tasks are being stopped.
      saveRuntimeSettings(this.options.repos.settings, { autoScheduleEnabled: false });
      this.fallbackScheduler?.notifyConfigChanged();

      const runningTasks = this.options.graph
        .listTasks(projectId)
        .filter(
          (task) =>
            task.status === "running" || Boolean(this.options.runtime?.isTaskRunning(task.id)),
        );
      const stoppedTaskIds: string[] = [];
      for (const task of runningTasks) {
        if (task.status !== "stopped") {
          this.options.graph.setTaskStatus(task.id, "stopped");
        }
        await this.ensureTerminalTaskContainerClosed(task.id);
        this.fallbackScheduler?.onTaskStatusChanged(task.id, "stopped");
        stoppedTaskIds.push(task.id);
      }

      const state = this.getSchedulerState(projectId);
      this.emit({ type: "scheduler_updated", state: this.getSchedulerState() });
      this.emit({
        type: "log",
        level: "info",
        projectId,
        message: `已停止项目 "${project.title}" 的 ${stoppedTaskIds.length} 个运行中任务，并暂停自动调度`,
      });
      return {
        projectId,
        stoppedTaskIds,
        stoppedCount: stoppedTaskIds.length,
        autoScheduleEnabled: false as const,
        state,
      };
    });

    this.route("GET", "/api/projects/:pid", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");
      return {
        project: sanitizeProject(project),
        tasks: this.options.graph.listTasks(projectId),
        assets: this.options.graph.listAssets(projectId),
      };
    });

    this.route("GET", "/api/projects/:pid/overview", async (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");
      const resolved = resolveProjectPlatform(project, this.options.plugins);
      const includeContainers = ctx.query.get("containers") !== "0";
      const overview = await buildProjectOverview({
        project,
        graph: this.options.graph,
        repos: this.options.repos,
        ...(this.options.workspaces ? { workspaces: this.options.workspaces } : {}),
        platformProvider: resolved?.provider ?? null,
        ...(this.options.plugins
          ? { getPlatformProvider: (kind: string) => this.options.plugins?.providers.get(kind) }
          : {}),
        platformPlugin: resolved?.plugin ?? null,
        includeContainers,
        isTaskRunning: (taskId) =>
          this.options.runtime?.isTaskRunning(taskId) ??
          this.options.graph.getTask(taskId)?.status === "running",
        getTaskRunInfo: (taskId) => this.options.runtime?.getTaskRunInfo?.(taskId),
        concurrency: this.options.runtime?.getConcurrencyStats() ?? {
          global: 0,
          perTask: {},
          perProvider: {},
        },
        recentLogs: this.recentLogs,
        nowIso: now(),
      });
      return {
        ...overview,
        project: sanitizeProject(overview.project),
      };
    });

    this.route("GET", "/api/projects/:pid/tokens", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (!this.options.graph.getProject(projectId)) {
        throw new HttpError(404, "project not found");
      }
      const tasks = this.options.graph.listTasks(projectId);
      const byTask = this.options.repos.agentRuns.summarizeTokenUsageByProject(projectId);
      const taskItems = tasks
        .map((task) => ({
          taskId: task.id,
          taskTitle: task.title,
          status: task.status,
          tokenUsage: byTask.get(task.id) ?? createEmptyTokenUsageSummary(),
        }))
        .sort((a, b) => b.tokenUsage.total.totalTokens - a.tokenUsage.total.totalTokens);
      return {
        projectId,
        tokenUsage: mergeTokenUsageSummaries(taskItems.map((item) => item.tokenUsage)),
        tasks: taskItems,
      };
    });

    this.route("GET", "/api/projects/:pid/metrics", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const excludeInfraFailures =
        ctx.query.get("excludeInfra") === "1" || ctx.query.get("excludeInfra") === "true";
      const excludeUnsolved =
        ctx.query.get("excludeUnsolved") === "1" || ctx.query.get("excludeUnsolved") === "true";
      const metrics = buildProjectMetrics(this.options.repos, projectId, {
        excludeInfraFailures,
        excludeUnsolved,
        nowIso: now(),
        ...(this.options.runtime?.getBroadcastStats
          ? { getBroadcastStats: this.options.runtime.getBroadcastStats }
          : {}),
      });
      if (!metrics) throw new HttpError(404, "project not found");
      return metrics;
    });

    this.route("GET", "/api/metrics/compare", (ctx) => {
      const baselineId = ctx.query.get("baseline")?.trim();
      const candidateId = ctx.query.get("candidate")?.trim();
      if (!baselineId || !candidateId) {
        throw new HttpError(400, "baseline and candidate query params are required");
      }
      const excludeInfraFailures =
        ctx.query.get("excludeInfra") === "1" || ctx.query.get("excludeInfra") === "true";
      const excludeUnsolved =
        ctx.query.get("excludeUnsolved") === "1" || ctx.query.get("excludeUnsolved") === "true";
      const opts = {
        excludeInfraFailures,
        excludeUnsolved,
        nowIso: now(),
        ...(this.options.runtime?.getBroadcastStats
          ? { getBroadcastStats: this.options.runtime.getBroadcastStats }
          : {}),
      };
      const baseline = buildProjectMetrics(this.options.repos, baselineId, opts);
      if (!baseline) throw new HttpError(404, `baseline project "${baselineId}" not found`);
      const candidate = buildProjectMetrics(this.options.repos, candidateId, opts);
      if (!candidate) throw new HttpError(404, `candidate project "${candidateId}" not found`);
      return compareProjectMetrics(baseline, candidate);
    });

    this.route("GET", "/api/projects/:pid/events", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (!this.options.graph.getProject(projectId)) {
        throw new HttpError(404, "project not found");
      }
      this.streamEvents(ctx.res, { projectId });
      return undefined;
    });

    this.route("PATCH", "/api/projects/:pid", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (!this.options.graph.getProject(projectId)) {
        throw new HttpError(404, "project not found");
      }
      const body = ctx.body as {
        title?: string;
        description?: string;
        settings?: ProjectSettings;
      };
      try {
        const settings =
          body?.settings !== undefined ? normalizeProjectSettings(body.settings) : undefined;
        const updated = this.options.graph.updateProject(projectId, {
          ...(body?.title !== undefined ? { title: body.title } : {}),
          ...(body?.description !== undefined ? { description: body.description } : {}),
          ...(settings !== undefined ? { settings } : {}),
        });
        return sanitizeProject(updated);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/projects/:pid", async (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (this.options.runtime?.deleteProject) {
        const deleted = await this.options.runtime.deleteProject(projectId);
        if (!deleted) throw new HttpError(404, "project not found");
        return { ok: true, id: projectId };
      }
      const hadQueue = (this.options.repos.schedulerQueue.listByProject(projectId).length ?? 0) > 0;
      this.fallbackScheduler?.clear(projectId);
      const deleted = this.options.graph.deleteProject(projectId);
      if (!deleted) throw new HttpError(404, "project not found");
      if (hadQueue) {
        this.emit({ type: "scheduler_updated", state: this.getSchedulerState() });
      }
      return { ok: true, id: projectId };
    });

    this.route("POST", "/api/projects/:pid/sync", async (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");

      const body = (ctx.body ?? {}) as {
        kind?: string;
        baseUrl?: string;
        token?: string;
        teamId?: string;
        saveConfig?: boolean;
        /** Restrict the sync to matching challenge codes (substring match). */
        only?: string[];
        /** Skip challenges the platform already reports as fully solved. */
        skipCompleted?: boolean;
        /**
         * Fetch each challenge's hint during sync and record it as a Fact.
         * Hints cost points, so this is opt-in. `true` = all challenges;
         * a string array restricts the spend to matching codes.
         */
        includeHints?: boolean | string[];
      };
      const saved = project.settings.platform;
      const kind = (body.kind ?? saved?.kind ?? "").trim();
      if (!kind || kind === "none") {
        throw new HttpError(400, "请先选择平台插件类型");
      }

      const provider = this.options.plugins?.providers.get(kind);
      if (!provider) {
        throw new HttpError(400, `平台插件 "${kind}" 未注册`);
      }

      const sameKind = saved?.kind === kind;
      const baseUrl = (body.baseUrl ?? (sameKind ? saved?.baseUrl : undefined) ?? "").trim();
      const token = (body.token ?? (sameKind ? saved?.token : undefined) ?? "").trim();
      const teamId =
        body.teamId !== undefined
          ? body.teamId.trim() || undefined
          : sameKind
            ? saved?.teamId
            : undefined;

      if (!baseUrl || !token) {
        throw new HttpError(400, "同步平台题目需要填写平台 API 地址 (URL) 和访问 Token");
      }

      const only = Array.isArray(body.only)
        ? body.only.map((item) => String(item).trim()).filter((item) => item.length > 0)
        : [];

      const includeHints: boolean | string[] | undefined = (() => {
        if (body.includeHints === undefined) return undefined;
        if (body.includeHints === true || body.includeHints === false) {
          return body.includeHints ? true : undefined;
        }
        if (Array.isArray(body.includeHints)) {
          const list = body.includeHints
            .map((item) => String(item).trim())
            .filter((item) => item.length > 0);
          return list.length > 0 ? list : undefined;
        }
        return undefined;
      })();

      const plugin = provider.createPlugin({
        baseUrl,
        token,
        ...(teamId ? { teamId } : {}),
        ...(only.length > 0 ? { only } : {}),
        ...(body.skipCompleted !== undefined ? { skipCompleted: Boolean(body.skipCompleted) } : {}),
        ...(includeHints ? { includeHints } : {}),
      });

      const summary = await syncPlatformTasks(
        this.options.graph,
        this.options.repos,
        projectId,
        plugin,
      );
      const updatedProject =
        body.saveConfig === false
          ? project
          : this.options.graph.updateProject(projectId, {
              settings: {
                platform: {
                  kind,
                  baseUrl,
                  token,
                  ...(teamId ? { teamId } : {}),
                  ...(sameKind && saved?.maxContainers !== undefined
                    ? { maxContainers: saved.maxContainers }
                    : {}),
                  lastSyncedAt: now(),
                },
              },
            });

      this.emit({
        type: "log",
        level: "info",
        projectId,
        message: `项目 ${project.title} 从 ${provider.label} 同步了 ${summary.fetched} 个题目（新建 ${summary.created}）`,
      });

      return {
        ...summary,
        project: sanitizeProject(updatedProject),
      };
    });

    // -----------------------------------------------------------------------
    // Assets
    // -----------------------------------------------------------------------

    this.route("GET", "/api/projects/:pid/assets", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (!this.options.graph.getProject(projectId)) {
        throw new HttpError(404, "project not found");
      }
      return this.options.graph.listAssets(projectId);
    });

    this.route("POST", "/api/projects/:pid/assets", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      if (!this.options.graph.getProject(projectId)) {
        throw new HttpError(404, "project not found");
      }
      const body = ctx.body as {
        taskId?: string | null;
        kind?: AssetKind;
        name?: string;
        state?: AssetState;
        meta?: Record<string, unknown>;
        product?: string | null;
        version?: string | null;
        banner?: string | null;
        components?: AssetComponent[] | null;
      };
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!name) throw new HttpError(400, "name is required");
      const kind = body?.kind ?? "host";
      if (!VALID_ASSET_KINDS.has(kind)) {
        throw new HttpError(400, "invalid asset kind");
      }
      const state = body?.state ?? "unknown";
      if (!VALID_ASSET_STATES.has(state)) {
        throw new HttpError(400, "invalid asset state");
      }
      let taskId: string | null = null;
      if (body?.taskId !== undefined && body.taskId !== null) {
        if (typeof body.taskId !== "string" || !body.taskId.trim()) {
          throw new HttpError(400, "invalid asset taskId");
        }
        taskId = body.taskId.trim();
        const targetTask = this.options.graph.getTask(taskId);
        if (!targetTask || targetTask.projectId !== projectId) {
          throw new HttpError(404, "task not found in project");
        }
      }
      assertOptionalAssetFingerprintStrings(body as Record<string, unknown> | undefined);
      const existing = this.options.repos.assets.findByName(projectId, kind, name, taskId);
      if (existing) {
        const hasMeta = body?.meta !== undefined;
        const hasFingerprint =
          body?.product !== undefined ||
          body?.version !== undefined ||
          body?.banner !== undefined ||
          body?.components !== undefined;
        const updated = this.options.graph.updateAsset(existing.id, {
          state,
          ...(hasMeta || hasFingerprint
            ? { meta: body?.meta ? { ...existing.meta, ...body.meta } : { ...existing.meta } }
            : {}),
          ...(body?.product !== undefined ? { product: body.product } : {}),
          ...(body?.version !== undefined ? { version: body.version } : {}),
          ...(body?.banner !== undefined ? { banner: body.banner } : {}),
          ...(body?.components !== undefined
            ? { components: body.components as AssetComponent[] | null }
            : {}),
        });
        this.options.runtime?.onAssetChanged?.(updated);
        return updated;
      }
      const created = this.options.graph.createAsset({
        projectId,
        taskId,
        kind,
        name,
        state,
        ...(body?.meta ? { meta: body.meta } : {}),
        ...(body?.product !== undefined ? { product: body.product } : {}),
        ...(body?.version !== undefined ? { version: body.version } : {}),
        ...(body?.banner !== undefined ? { banner: body.banner } : {}),
        ...(body?.components !== undefined
          ? { components: body.components as AssetComponent[] | null }
          : {}),
      });
      this.options.runtime?.onAssetChanged?.(created);
      return created;
    });

    this.route("PATCH", "/api/assets/:aid", (ctx) => {
      const assetId = ctx.params["aid"] as string;
      const existing = this.options.graph.getAsset(assetId);
      if (!existing) {
        throw new HttpError(404, "asset not found");
      }
      const body = ctx.body as {
        state?: AssetState;
        meta?: Record<string, unknown>;
        product?: string | null;
        version?: string | null;
        banner?: string | null;
        components?: AssetComponent[] | null;
      };
      if (body?.state !== undefined && !VALID_ASSET_STATES.has(body.state)) {
        throw new HttpError(400, "invalid asset state");
      }
      assertOptionalAssetFingerprintStrings(body as Record<string, unknown> | undefined);
      const updated = this.options.graph.updateAsset(assetId, {
        ...(body?.state !== undefined ? { state: body.state } : {}),
        ...(body?.meta !== undefined ? { meta: { ...existing.meta, ...body.meta } } : {}),
        ...(body?.product !== undefined ? { product: body.product } : {}),
        ...(body?.version !== undefined ? { version: body.version } : {}),
        ...(body?.banner !== undefined ? { banner: body.banner } : {}),
        ...(body?.components !== undefined ? { components: body.components } : {}),
      });
      this.options.runtime?.onAssetChanged?.(updated);
      return updated;
    });

    // -----------------------------------------------------------------------
    // Tasks
    // -----------------------------------------------------------------------

    this.route("GET", "/api/projects/:pid/tasks", (ctx) =>
      this.options.graph.listTasks(ctx.params["pid"]),
    );

    this.route("GET", "/api/tasks", () => this.options.graph.listTasks());

    this.route("GET", "/api/tasks/:tid", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      const resolved = resolveTaskPlatform(task, this.options.graph, this.options.plugins);
      return {
        task,
        goals: this.options.graph.listGoals(taskId),
        assets: this.options.graph.listTaskAssets(taskId),
        running: this.options.runtime?.isTaskRunning(taskId) ?? false,
        runInfo: this.options.runtime?.getTaskRunInfo?.(taskId) ?? null,
        tokenUsage: this.options.repos.agentRuns.summarizeTokenUsageByTask(taskId),
        backgroundTasks: this.options.runtime?.listBackgroundTasks?.(taskId) ?? [],
        platform: resolved
          ? {
              kind: resolved.provider.kind,
              label: resolved.provider.label,
              configured: Boolean(resolved.plugin),
              externalId: task.externalId,
              supportsContainer: Boolean(resolved.provider.supportsContainer),
              supportsHint: Boolean(resolved.provider.supportsHint),
            }
          : null,
      };
    });

    this.route("GET", "/api/tasks/:tid/background-tasks", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      return {
        tasks: this.options.runtime?.listBackgroundTasks?.(taskId) ?? [],
      };
    });

    this.route("GET", "/api/tasks/:tid/background-tasks/:bgId/logs", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const bgId = ctx.params["bgId"] as string;
      if (!this.options.graph.getTask(taskId)) throw new HttpError(404, "task not found");
      const rawTail = ctx.query.get("tail");
      const parsedTail = rawTail ? Number.parseInt(rawTail, 10) : undefined;
      const tailLines =
        parsedTail !== undefined && Number.isFinite(parsedTail)
          ? Math.max(10, Math.min(500, parsedTail))
          : undefined;
      const res = this.options.runtime?.getBackgroundTaskLogs?.(taskId, bgId, tailLines);
      if (!res) throw new HttpError(404, "background task logs unavailable");
      if (!res.ok) throw new HttpError(404, res.error);
      return { summary: res.summary, content: res.content };
    });

    this.route("POST", "/api/tasks/:tid/background-tasks/:bgId/stop", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const bgId = ctx.params["bgId"] as string;
      if (!this.options.graph.getTask(taskId)) throw new HttpError(404, "task not found");
      const res = this.options.runtime?.stopBackgroundTask?.(taskId, bgId);
      if (!res) throw new HttpError(404, "background task stop unavailable");
      if (!res.ok) throw new HttpError(404, res.error);
      return { summary: res.summary, wasAlive: res.wasAlive };
    });

    this.route("GET", "/api/tasks/:tid/metrics", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const broadcast = this.options.runtime?.getBroadcastStats?.(taskId);
      const metrics = buildTaskMetrics(this.options.repos, taskId, {
        nowIso: now(),
        ...(broadcast ? { broadcast } : {}),
      });
      if (!metrics) throw new HttpError(404, "task not found");
      return metrics;
    });

    this.route("GET", "/api/tasks/:tid/report", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      const project = this.options.graph.getProject(task.projectId);
      return {
        taskId,
        report: this.options.repos.taskReports.get(taskId) ?? null,
        effectiveAutoReport: shouldAutoGenerateReport(task, project),
        hasCustomTemplate: Boolean(project?.settings.reportTemplate?.trim()),
      };
    });

    this.route("POST", "/api/tasks/:tid/report", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      const body = (ctx.body as { template?: string; wait?: boolean } | undefined) ?? {};
      const wait = body.wait === true || ctx.query.get("wait") === "1";
      const templateOverride =
        typeof body.template === "string" && body.template.trim()
          ? body.template.trim()
          : undefined;

      const report = await this.triggerTaskReportGeneration(taskId, {
        ...(templateOverride ? { templateOverride } : {}),
        reason: "manual",
        wait,
      });
      return { ok: true, report };
    });

    this.route("GET", "/api/tasks/:tid/report/download", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      const report = this.options.repos.taskReports.get(taskId);
      if (!report || report.status !== "ready" || !report.markdown.trim()) {
        throw new HttpError(404, "该任务尚无已生成的报告");
      }
      const payload = Buffer.from(`${report.markdown.trimEnd()}\n`, "utf8");
      const { filename, asciiFallback } = buildTaskReportDownloadNames(task.title);
      ctx.res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Length": payload.length,
        "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      });
      ctx.res.end(payload);
      return undefined;
    });

    this.route("GET", "/api/tasks/:tid/platform/status", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const { task, plugin } = this.requireTaskPlatformPlugin(taskId);
      if (!task.externalId) {
        throw new HttpError(400, "该任务没有关联平台题目 externalId");
      }
      if (!plugin.getChallengeStatus) {
        throw new HttpError(501, "当前平台插件不支持状态查询");
      }
      try {
        const status = await plugin.getChallengeStatus(task.externalId);
        if (status.containerStatus === "available" && status.addresses?.length) {
          recordContainerAddresses(this.options.graph, this.options.repos, task, status.addresses, {
            ...(this.options.workspaces ? { workspaces: this.options.workspaces } : {}),
            recordResetFact: true,
          });
        } else if (status.containerStatus === "stopped") {
          markContainerAssetsStopped(this.options.graph, task);
        }
        return status;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isPlatformRunFinishedError(error)) {
          markContainerAssetsStopped(this.options.graph, task);
          return {
            externalId: task.externalId,
            containerStatus: "stopped",
            addresses: [],
            note: `平台运行任务已结束，远端容器已回收（${message}）`,
          };
        }
        throw new HttpError(400, message);
      }
    });

    this.route("POST", "/api/tasks/:tid/platform/container", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const { task, provider, plugin } = this.requireTaskPlatformPlugin(taskId);
      if (!task.externalId) {
        throw new HttpError(400, "该任务没有关联平台题目 externalId");
      }
      const body = ctx.body as { action?: string } | undefined;
      const action = body?.action;
      if (action !== "start" && action !== "close") {
        throw new HttpError(400, "action must be start | close");
      }

      try {
        if (action === "start") {
          if (!plugin.startContainer) {
            throw new HttpError(501, `${provider.label} 不支持容器启动控制`);
          }
          const result = await plugin.startContainer(task.externalId);
          const recorded =
            result.addresses.length > 0
              ? recordContainerAddresses(
                  this.options.graph,
                  this.options.repos,
                  task,
                  result.addresses,
                  {
                    ...(this.options.workspaces ? { workspaces: this.options.workspaces } : {}),
                    recordResetFact: true,
                  },
                )
              : { assetsAdded: 0, factsAdded: 0 };

          this.emit({
            type: "log",
            level: "info",
            taskId,
            projectId: task.projectId,
            message:
              result.addresses.length > 0
                ? `靶场容器已启动，入口地址: ${result.addresses.join(", ")}`
                : "容器已请求启动，等待分配入口地址",
          });

          return {
            action: "start",
            addresses: result.addresses,
            containerStatus:
              result.status ?? (result.addresses.length > 0 ? "available" : "pending"),
            ...recorded,
          };
        }

        if (!plugin.closeContainer) {
          throw new HttpError(501, `${provider.label} 不支持容器关闭控制`);
        }
        try {
          const closedResult = await plugin.closeContainer(task.externalId);
          if (closedResult.closed) {
            markContainerAssetsStopped(this.options.graph, task);
            this.options.runtime?.notifyContainerReleased?.(taskId, true);
            this.fallbackScheduler?.notifyContainerReleased(taskId, true);
          }
          this.emit({
            type: "log",
            level: "info",
            taskId,
            projectId: task.projectId,
            message: closedResult.closed ? "靶场容器已关闭，释放槽位" : "平台未确认关闭容器",
          });
          return {
            action: "close",
            closed: closedResult.closed,
            containerStatus: closedResult.closed ? "stopped" : "unknown",
          };
        } catch (closeErr) {
          if (isPlatformRunFinishedError(closeErr)) {
            markContainerAssetsStopped(this.options.graph, task);
            this.options.runtime?.notifyContainerReleased?.(taskId, true);
            this.fallbackScheduler?.notifyContainerReleased(taskId, true);
            const msg = closeErr instanceof Error ? closeErr.message : String(closeErr);
            this.emit({
              type: "log",
              level: "info",
              taskId,
              projectId: task.projectId,
              message: `平台运行任务已结束，已将本地容器记录标记为已关闭 (${msg})`,
            });
            return {
              action: "close",
              closed: true,
              containerStatus: "stopped",
              note: `平台运行任务已结束，本地容器记录已标记关闭（${msg}）`,
            };
          }
          throw closeErr;
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/tasks/:tid/platform/hint", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const { task, provider, plugin } = this.requireTaskPlatformPlugin(taskId);
      if (!task.externalId) {
        throw new HttpError(400, "该任务没有关联平台题目 externalId");
      }
      if (!plugin.getHint) {
        throw new HttpError(501, `${provider.label} 不支持获取提示`);
      }
      try {
        return await withTaskHintLock(taskId, async () => {
          const latestTask = this.options.graph.getTask(taskId) ?? task;
          const facts = this.options.graph.listFacts(taskId);
          if (hasFetchedPlatformHint(facts, latestTask.meta)) {
            const cachedHint = extractRecordedPlatformHint(facts);
            return { hint: cachedHint, cached: true };
          }
          const rawHint = await plugin.getHint!(latestTask.externalId!);
          const hint = rawHint?.trim() || null;
          const timestamp = now();
          this.options.graph.updateTaskMeta(taskId, {
            platformHintAttemptedAt: timestamp,
            ...(hint ? { platformHintFetchedAt: timestamp } : {}),
          });
          if (hint) {
            await this.options.graph.addAnchoredFactAsync({
              taskId: latestTask.id,
              content: `平台提示 (${latestTask.externalId}): ${hint}`,
              path: `hint/${latestTask.externalId}`,
              origin: "external",
              discoveredBy: "operator",
              edgeDescription: "获取平台题目提示",
              edgeCreator: "operator",
            });
            this.emit({
              type: "log",
              level: "info",
              taskId,
              projectId: latestTask.projectId,
              message: `已获取题目提示并写入图谱: ${hint}`,
            });
          }
          return { hint };
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/tasks", async (ctx) => {
      const body = ctx.body as {
        projectId?: string;
        title?: string;
        origin?: string;
        status?: TaskStatus;
        meta?: TaskMeta;
        goals?: Array<{
          description: string;
          checkerKind?: CheckerKind;
          checkerName?: string | null;
          criteria?: string;
        }>;
        assets?: Array<{
          kind: AssetKind;
          name: string;
          state?: AssetState;
          meta?: Record<string, unknown>;
          product?: string | null;
          version?: string | null;
          banner?: string | null;
          taskScoped?: boolean;
        }>;
      };
      if (!body?.projectId) throw new HttpError(400, "projectId is required");
      if (!this.options.graph.getProject(body.projectId)) {
        throw new HttpError(404, "project not found");
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) throw new HttpError(400, "title is required");
      if (body.status !== undefined && !VALID_INITIAL_TASK_STATUSES.has(body.status)) {
        throw new HttpError(400, "initial status must be pending | active | stopped");
      }

      for (const goal of body.goals ?? []) {
        if (!goal.description?.trim()) {
          throw new HttpError(400, "goal description is required");
        }
        if (goal.checkerKind && !VALID_CHECKER_KINDS.has(goal.checkerKind)) {
          throw new HttpError(400, "invalid checkerKind");
        }
      }
      for (const asset of body.assets ?? []) {
        const name = asset.name?.trim();
        if (!name || !VALID_ASSET_KINDS.has(asset.kind)) continue;
        assertOptionalAssetFingerprintStrings(asset as Record<string, unknown>);
      }

      const cleanMeta = sanitizeTaskMeta(body.meta);
      const task = this.options.graph.createTask({
        projectId: body.projectId,
        title,
        origin: body.origin?.trim() || title,
        status: body.status ?? "pending",
        ...(cleanMeta ? { meta: cleanMeta } : {}),
        goals: (body.goals ?? []).map((goal) => ({
          description: goal.description.trim(),
          checkerKind: goal.checkerKind ?? "manual",
          checkerName: goal.checkerName?.trim() || null,
          criteria: goal.criteria ?? "",
        })),
      });

      for (const asset of body.assets ?? []) {
        const name = asset.name?.trim();
        if (!name || !VALID_ASSET_KINDS.has(asset.kind)) continue;
        const created = this.options.graph.createAsset({
          projectId: body.projectId,
          ...(asset.taskScoped ? { taskId: task.id } : {}),
          kind: asset.kind,
          name,
          state: asset.state && VALID_ASSET_STATES.has(asset.state) ? asset.state : "unknown",
          ...(asset.meta ? { meta: asset.meta } : {}),
          ...(asset.product !== undefined ? { product: asset.product } : {}),
          ...(asset.version !== undefined ? { version: asset.version } : {}),
          ...(asset.banner !== undefined ? { banner: asset.banner } : {}),
          ...((asset as { components?: AssetComponent[] | null }).components !== undefined
            ? { components: (asset as { components?: AssetComponent[] | null }).components }
            : {}),
        });
        this.options.runtime?.onAssetChanged?.(created);
      }

      return task;
    });

    this.route("PATCH", "/api/tasks/:tid/meta", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const body = ctx.body as Partial<TaskMeta> | undefined;
      if (!body || typeof body !== "object") {
        throw new HttpError(400, "meta payload is required");
      }
      const patch = sanitizeTaskMeta(body, true) ?? {};
      const updated = this.options.graph.updateTaskMeta(taskId, patch);
      this.emit({ type: "scheduler_updated", state: this.getSchedulerState() });
      return updated;
    });

    this.route("PATCH", "/api/tasks/:tid/status", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const prevTask = this.options.graph.getTask(taskId);
      if (!prevTask) {
        throw new HttpError(404, "task not found");
      }
      const body = ctx.body as { status?: string };
      const requestedStatus = body?.status as TaskStatus | undefined;
      if (!requestedStatus || !VALID_MUTABLE_TASK_STATUSES.has(requestedStatus)) {
        throw new HttpError(
          400,
          "status must be pending | active | stopped | completed | finished",
        );
      }
      const status: TaskStatus = requestedStatus === "completed" ? "finished" : requestedStatus;
      if (this.options.runtime?.isTaskRunning(taskId) && status !== "stopped") {
        throw new HttpError(409, "cannot change status of a running task except to stopped");
      }
      this.options.graph.setTaskStatus(taskId, status);
      if (prevTask.status === "stopped" && (status === "active" || status === "pending")) {
        this.options.graph.updateTaskMeta(
          taskId,
          buildTaskSoftBudgetResetMeta(this.options.repos, taskId, now()),
        );
      }
      // Any status other than `running` means the container should go back
      // to the platform.
      if (status !== "running") {
        await this.ensureTerminalTaskContainerClosed(taskId);
      }
      this.fallbackScheduler?.onTaskStatusChanged(taskId, status);
      this.maybeAutoTriggerReportOnFinished(taskId);
      return this.options.graph.getTask(taskId);
    });

    this.route("DELETE", "/api/tasks/:tid", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const isPreparing = Boolean(
        this.options.runtime?.getSchedulerState?.()?.preparingTaskIds?.includes(taskId),
      );
      if (this.options.runtime?.isTaskRunning(taskId) || isPreparing) {
        throw new HttpError(409, "cannot delete a running task");
      }
      const hadQueue = Boolean(this.options.repos.schedulerQueue.get(taskId));
      const deleted = this.options.graph.deleteTask(taskId);
      if (!deleted) throw new HttpError(404, "task not found");
      if (hadQueue) {
        this.emit({ type: "scheduler_updated", state: this.getSchedulerState() });
      }
      return { ok: true, id: taskId };
    });

    this.route("POST", "/api/tasks/:tid/run", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      if (!this.options.runtime) {
        throw new HttpError(501, "task runner is not configured");
      }
      if (this.options.runtime.isTaskRunning(taskId)) {
        throw new HttpError(409, "task is already running");
      }
      const body = ctx.body as
        | { maxSubagents?: number; maxRounds?: number; manualControl?: boolean }
        | undefined;
      const rawLimit = body?.maxSubagents ?? body?.maxRounds;
      const maxSubagents =
        typeof rawLimit === "number" && rawLimit >= 1 ? Math.floor(rawLimit) : undefined;
      const manualControl =
        typeof body?.manualControl === "boolean"
          ? body.manualControl
          : task.status === "finished" || task.status === "completed";
      const runOptions = {
        ...(maxSubagents !== undefined ? { maxSubagents } : {}),
        ...(manualControl ? { manualControl: true } : {}),
      };
      try {
        this.options.runtime.startTaskRun(
          taskId,
          Object.keys(runOptions).length > 0 ? runOptions : undefined,
        );
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      return { started: true, taskId, ...(manualControl ? { manualControl: true } : {}) };
    });

    // -----------------------------------------------------------------------
    // Goals & Checker
    // -----------------------------------------------------------------------

    this.route("POST", "/api/tasks/:tid/goals", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const body = ctx.body as {
        description?: string;
        checkerKind?: CheckerKind;
        checkerName?: string | null;
        criteria?: string;
      };
      const description = typeof body?.description === "string" ? body.description.trim() : "";
      if (!description) throw new HttpError(400, "description is required");
      const checkerKind = body?.checkerKind ?? "manual";
      if (!VALID_CHECKER_KINDS.has(checkerKind)) {
        throw new HttpError(400, "invalid checkerKind");
      }
      return this.options.graph.addGoal({
        taskId,
        description,
        checkerKind,
        checkerName: body?.checkerName?.trim() || null,
        criteria: body?.criteria ?? "",
      });
    });

    this.route("PATCH", "/api/tasks/:tid/goals/:gid", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const goalId = ctx.params["gid"] as string;
      const goal = this.options.graph.getGoal(goalId);
      if (!goal || goal.taskId !== taskId) {
        throw new HttpError(404, "goal not found");
      }
      const body = ctx.body as {
        checkerKind?: CheckerKind;
        checkerName?: string | null;
        criteria?: string;
      };
      if (body?.checkerKind !== undefined && !VALID_CHECKER_KINDS.has(body.checkerKind)) {
        throw new HttpError(400, "invalid checkerKind");
      }
      try {
        return this.options.graph.updateGoal(goalId, {
          ...(body?.checkerKind !== undefined ? { checkerKind: body.checkerKind } : {}),
          ...(body?.checkerName !== undefined
            ? { checkerName: body.checkerName?.trim() || null }
            : {}),
          ...(body?.criteria !== undefined ? { criteria: body.criteria } : {}),
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/tasks/:tid/goals/:gid/check", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const goalId = ctx.params["gid"] as string;
      const body = ctx.body as { candidate?: string; result?: string; detail?: string };
      const outcome = await this.options.checker.check({
        taskId,
        goalId,
        result: body?.result ?? body?.candidate ?? "",
        ...(body?.detail ? { detail: body.detail } : {}),
      });
      await this.ensureTerminalTaskContainerClosed(taskId);
      this.maybeAutoTriggerReportOnFinished(taskId);
      return outcome;
    });

    this.route("POST", "/api/tasks/:tid/goals/:gid/verdict", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const goalId = ctx.params["gid"] as string;
      const goal = this.options.graph.getGoal(goalId);
      if (!goal || goal.taskId !== taskId) {
        throw new HttpError(404, "goal not found");
      }
      const body = ctx.body as { passed?: boolean; reason?: string };
      if (typeof body?.passed !== "boolean") {
        throw new HttpError(400, "passed must be a boolean");
      }
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!reason) {
        throw new HttpError(400, "reason is required");
      }
      const outcome = await this.options.checker.commitVerdict({
        taskId,
        goalId,
        passed: body.passed,
        reason,
        checkedBy: "operator",
      });
      await this.ensureTerminalTaskContainerClosed(taskId);
      this.maybeAutoTriggerReportOnFinished(taskId);
      return outcome;
    });

    // -----------------------------------------------------------------------
    // Graph / Facts / Possibilities / Trace
    // -----------------------------------------------------------------------

    this.route("POST", "/api/tasks/:tid/facts", async (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");

      const body = ctx.body as {
        content?: string;
        path?: string;
        assetId?: string | null;
        from?: string[];
      };
      const content = typeof body?.content === "string" ? body.content.trim() : "";
      const path = typeof body?.path === "string" ? body.path.trim() : "";
      if (!content) throw new HttpError(400, "content is required");
      if (!path) throw new HttpError(400, "path is required");
      if (body?.from !== undefined && !Array.isArray(body.from)) {
        throw new HttpError(400, "from must be an array of fact ids");
      }
      const from = body?.from?.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );

      if (body.assetId) {
        const asset = this.options.graph.getAsset(body.assetId);
        if (!asset || asset.projectId !== task.projectId) {
          throw new HttpError(400, "asset does not belong to this project");
        }
      }

      let outcome;
      try {
        outcome = await this.options.graph.addAnchoredFactDetailedAsync({
          taskId,
          content,
          path,
          assetId: body.assetId ?? null,
          origin: "external",
          discoveredBy: "operator",
          ...(from && from.length > 0 ? { from } : {}),
          edgeDescription: "人工补充情报",
          edgeCreator: "operator",
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      if (outcome.created && outcome.fact) return outcome.fact;
      const existing =
        outcome.duplicateOf ??
        outcome.fact ??
        this.options.graph.listFacts(taskId).find((f) => f.content === content);
      return existing ?? { ok: true };
    });

    this.route("POST", "/api/tasks/:tid/possibilities", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const body = ctx.body as {
        description?: string;
        from?: string[];
        path?: string;
      };
      const description = typeof body?.description === "string" ? body.description.trim() : "";
      if (!description) throw new HttpError(400, "description is required");
      const from = Array.isArray(body?.from)
        ? body.from.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      try {
        const possibility = this.options.graph.declarePossibility({
          taskId,
          description,
          from,
          path: typeof body?.path === "string" ? body.path.trim() : "",
          creator: "operator",
        });
        return {
          ...possibility,
          sources: this.options.repos.possibilities.listSources(possibility.id),
        };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("GET", "/api/tasks/:tid/graph", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      return {
        ...this.options.graph.getGraph(taskId),
        // Budget events live outside the Fact graph — they are not discoveries
        // and must not become causal nodes — so they are joined in here rather
        // than in `getGraph`.
        budgetEvents: this.options.repos.taskBudgetEvents.listByTask(taskId),
      };
    });

    this.route("GET", "/api/tasks/:tid/reflog", (ctx) =>
      this.options.graph.listReflog(ctx.params["tid"] as string),
    );

    this.route("GET", "/api/tasks/:tid/progress", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      if (!this.options.workspaces) {
        return { content: "", entries: [] };
      }
      const content = new ProgressLog(this.options.workspaces.taskRoot(taskId)).read();
      return { content, entries: parseProgressEntries(content) };
    });

    this.route("GET", "/api/tasks/:tid/agents", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const agents =
        this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
        this.options.repos.agentRuns.listByTask(taskId).map(summarizeAgentRun);
      return {
        agents,
        tokenUsage: mergeTokenUsageSummaries(agents.map((item) => item.tokenUsage)),
      };
    });

    this.route("GET", "/api/tasks/:tid/tokens", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const agents =
        this.options.repos.agentRuns.listSummariesByTask?.(taskId) ??
        this.options.repos.agentRuns.listByTask(taskId).map(summarizeAgentRun);
      return {
        taskId,
        tokenUsage: mergeTokenUsageSummaries(agents.map((item) => item.tokenUsage)),
        agents: agents.map((agent) => ({
          agentId: agent.id,
          kind: agent.kind,
          model: agent.model,
          status: agent.status,
          round: agent.round,
          tokenUsage: agent.tokenUsage,
        })),
      };
    });

    this.route("GET", "/api/tasks/:tid/agents/:aid", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const agentId = ctx.params["aid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const agent = this.options.repos.agentRuns.get(agentId);
      if (!agent || agent.taskId !== taskId) {
        throw new HttpError(404, "agent run not found");
      }
      const parentAgent = agent.parentAgentId
        ? (this.options.repos.agentRuns.getSummary?.(agent.parentAgentId) ??
          (() => {
            const parentRaw = this.options.repos.agentRuns.get(agent.parentAgentId);
            return parentRaw ? summarizeAgentRun(parentRaw) : null;
          })())
        : null;
      const childAgents =
        this.options.repos.agentRuns.listChildSummaries?.(agent.id) ??
        this.options.repos.agentRuns
          .listByTask(taskId)
          .filter((item) => item.parentAgentId === agent.id)
          .map(summarizeAgentRun);
      const possibility = agent.possibilityId
        ? (this.options.graph.getPossibility(agent.possibilityId) ?? null)
        : null;
      const producedFacts = agent.factIds
        .map((id) => this.options.graph.getFact(id))
        .filter((item): item is Fact => Boolean(item));
      const spawnedPossibilities = agent.spawnedPossibilityIds
        .map((id) => this.options.graph.getPossibility(id))
        .filter((item): item is Possibility => Boolean(item));

      return {
        agent,
        parentAgent,
        childAgents,
        possibility,
        producedFacts,
        spawnedPossibilities,
      };
    });

    this.route("POST", "/api/tasks/:tid/agents/manual", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");
      if (!this.options.runtime?.startManualAgent) {
        throw new HttpError(501, "manual agent is not configured");
      }
      const body = ctx.body as
        | {
            prompt?: unknown;
            model?: unknown;
            thinkingLevel?: unknown;
            includeContext?: unknown;
          }
        | undefined;
      const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        throw new HttpError(400, "prompt is required");
      }
      const model =
        typeof body?.model === "string" && body.model.trim() ? body.model.trim() : undefined;
      const validThinking = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
      const thinkingLevel =
        typeof body?.thinkingLevel === "string" && validThinking.has(body.thinkingLevel)
          ? (body.thinkingLevel as ThinkingLevel)
          : undefined;
      const includeContext =
        typeof body?.includeContext === "boolean" ? body.includeContext : undefined;
      try {
        const created = this.options.runtime.startManualAgent(taskId, {
          prompt,
          ...(model ? { model } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(includeContext !== undefined ? { includeContext } : {}),
        });
        return { started: true, ...created };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/tasks/:tid/agents/:aid/stop", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const agentId = ctx.params["aid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const agent = this.options.repos.agentRuns.get(agentId);
      if (!agent || agent.taskId !== taskId) {
        throw new HttpError(404, "agent run not found");
      }
      if (!this.options.runtime?.stopManualAgent) {
        throw new HttpError(501, "manual agent stop is not configured");
      }
      const stopped = this.options.runtime.stopManualAgent(taskId, agentId);
      return { stopped, taskId, agentId };
    });

    this.route("GET", "/api/tasks/:tid/fact-sources", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      return { sources: this.getCachedTaskFactSources(taskId) };
    });

    this.route("GET", "/api/tasks/:tid/facts/:fid/source", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const factId = ctx.params["fid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const fact = this.options.graph.getFact(factId);
      if (!fact || fact.taskId !== taskId) {
        throw new HttpError(404, "fact not found");
      }
      const runs = this.options.repos.agentRuns.listByTask(taskId);
      return { source: resolveFactSourceLink(fact, runs) };
    });

    this.route("GET", "/api/tasks/:tid/events", (ctx) => {
      this.streamEvents(ctx.res, { taskId: ctx.params["tid"] as string });
      return undefined;
    });

    // -----------------------------------------------------------------------
    // Settings & Runtime Info
    // -----------------------------------------------------------------------

    this.route("GET", "/api/settings", async () => {
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      const registry = this.options.checkerRegistry ?? new CheckerRegistry();
      return {
        runtime,
        checkers: {
          programmatic: registry.listProgrammatic(),
          llm: registry.listJudges(),
        },
        plugins: {
          inputs: [...(this.options.plugins?.inputs.keys() ?? [])],
          outputs: [...(this.options.plugins?.outputs.keys() ?? [])],
          providers: [...(this.options.plugins?.providers.values() ?? [])].map((provider) => ({
            kind: provider.kind,
            label: provider.label,
            description: provider.description ?? "",
            checkerName: provider.checkerName ?? null,
            supportsContainer: Boolean(provider.supportsContainer),
            supportsHint: Boolean(provider.supportsHint),
            supportsTeamId: Boolean(provider.supportsTeamId),
          })),
          intel: [...(this.options.plugins?.intel?.values() ?? [])].map((plugin) => ({
            name: plugin.name,
            label: plugin.label,
            description: plugin.description ?? "",
            active: plugin.isActive(),
          })),
        },
        concurrency: this.options.runtime?.getConcurrencyStats() ?? {
          global: 0,
          perTask: {},
          perProvider: {},
        },
        environment: {
          ...this.options.runtime?.getEnvironment(),
          ...(this.boundAddress ? { listen: this.boundAddress } : {}),
        },
        // Which filesystem isolation layer Subagent shell commands run under.
        // Reported so a degraded environment is visible instead of silent.
        sandbox: await (async () => {
          const dockerAvailable = this.options.runtime?.getDockerSandboxAvailable
            ? await this.options.runtime.getDockerSandboxAvailable()
            : false;
          const hostSandboxAllowed = Boolean(this.options.runtime?.isHostSandboxAllowed?.());
          const sandboxBackend = runtime.sandboxBackend ?? "local";
          let isolationLayer: string = probeIsolationLayer();
          if (sandboxBackend === "docker" && dockerAvailable) {
            isolationLayer = "docker";
          } else if (sandboxBackend === "host" && hostSandboxAllowed) {
            isolationLayer = "host";
          }
          return {
            sandboxBackend,
            isolationLayer,
            bwrapAvailable: supportsBwrap(),
            landlockAvailable: supportsLandlock(),
            dockerAvailable,
            hostSandboxAllowed,
          };
        })(),
      };
    });

    this.route("PATCH", "/api/settings", (ctx) => {
      const body = ctx.body as Partial<RuntimeSettings> | undefined;
      if (!body || typeof body !== "object") {
        throw new HttpError(400, "settings payload is required");
      }
      try {
        return { runtime: this.applyRuntimeSettingsPatch(body) };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("GET", "/api/settings/concurrency/export", (ctx) => {
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      return this.respondConfigExport(ctx, "suisei-concurrency", exportConcurrencyConfig(runtime));
    });

    this.route("GET", "/api/settings/export", async (ctx) => {
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      const includeSecrets = ctx.query.get("includeSecrets") !== "0";
      const formatParam = (ctx.query.get("format") ?? "base64").trim().toLowerCase();
      if (formatParam === "env") {
        const rawSections = (ctx.query.get("sections") ?? "").trim();
        let sections: ConfigSectionId[] | undefined;
        if (rawSections) {
          try {
            sections = rawSections
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => parseConfigSectionId(s));
          } catch (error) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
          }
        }
        const compact = ctx.query.get("compact") !== "0";
        const exportedEnv = await exportGlobalConfigDotenv({
          runtime,
          models: this.models,
          ...(this.options.webAccessConfigPath
            ? { webAccessConfigPath: this.options.webAccessConfigPath }
            : {}),
          includeSecrets,
          compact,
          ...(sections && sections.length > 0 ? { sections } : {}),
        });
        if (ctx.query.get("download") === "1") {
          return this.sendConfigAttachment(
            ctx.res,
            `suisei-config-${exportedEnv.exportedAt.slice(0, 10)}.env`,
            "text/plain; charset=utf-8",
            exportedEnv.env,
          );
        }
        return {
          ...exportedEnv,
          encoding: "env" as const,
        };
      }
      const exported = await exportGlobalConfigSnapshot({
        runtime,
        models: this.models,
        ...(this.options.webAccessConfigPath
          ? { webAccessConfigPath: this.options.webAccessConfigPath }
          : {}),
        includeSecrets,
      });
      return this.respondConfigExport(ctx, "suisei-config", exported);
    });

    this.route("GET", "/api/settings/sections/:section/export", async (ctx) => {
      let section: ConfigSectionId;
      try {
        section = parseConfigSectionId(ctx.params["section"] ?? "");
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      const formatParam = (ctx.query.get("format") ?? "env").trim().toLowerCase();
      if (formatParam !== "env" && formatParam !== "base64" && formatParam !== "json") {
        throw new HttpError(400, 'format 仅支持 "env"、"base64" 或 "json"');
      }
      const includeSecrets = ctx.query.get("includeSecrets") !== "0";
      const compact = ctx.query.get("compact") !== "0";
      const download = ctx.query.get("download") === "1";
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      const meta = getConfigSectionDescriptor(section);
      const payload = await exportConfigSectionSnapshot({
        section,
        runtime,
        models: this.models,
        ...(this.options.webAccessConfigPath
          ? { webAccessConfigPath: this.options.webAccessConfigPath }
          : {}),
        includeSecrets,
        compact,
      });
      const exportedAt = now();
      const dateTag = exportedAt.slice(0, 10);

      if (formatParam === "json") {
        return download
          ? this.sendConfigAttachment(
              ctx.res,
              `${meta.filename}-${dateTag}.json`,
              "application/json; charset=utf-8",
              `${JSON.stringify(payload, null, 2)}\n`,
            )
          : payload;
      }

      const encoded = compact ? encodeConfigCompact(payload) : encodeConfigBase64(payload);
      if (formatParam === "base64") {
        if (download) {
          return this.sendConfigAttachment(
            ctx.res,
            `${meta.filename}-${dateTag}.b64.txt`,
            "text/plain; charset=utf-8",
            `${encoded}\n`,
          );
        }
        return {
          section: meta.id,
          label: meta.label,
          envVar: meta.envVar,
          format: DOTENV_CONFIG_FORMAT,
          encoding: "base64" as const,
          exportedAt,
          includeSecrets,
          base64: encoded,
          length: encoded.length,
        };
      }

      const envLine = `${meta.envVar}=${encoded}`;
      if (download) {
        return this.sendConfigAttachment(
          ctx.res,
          `${meta.filename}-${dateTag}.env`,
          "text/plain; charset=utf-8",
          `# ${meta.label}\n${envLine}\n`,
        );
      }
      return {
        section: meta.id,
        label: meta.label,
        envVar: meta.envVar,
        format: DOTENV_CONFIG_FORMAT,
        encoding: "env" as const,
        exportedAt,
        includeSecrets,
        value: encoded,
        env: envLine,
        length: encoded.length,
      };
    });

    this.route(
      "POST",
      "/api/settings/sections/:section/import",
      async (ctx) => {
        let section: ConfigSectionId;
        try {
          section = parseConfigSectionId(ctx.params["section"] ?? "");
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        if (!ctx.rawBody || ctx.rawBody.length === 0) {
          throw new HttpError(400, "section config payload is required");
        }
        try {
          return await importConfigSectionPayload({
            section,
            payload: ctx.rawBody,
            models: this.models,
            currentRuntime: () =>
              this.options.runtime
                ? this.options.runtime.getSettings()
                : loadRuntimeSettings(this.options.repos.settings),
            applyRuntimePatch: (patch) => this.applyRuntimeSettingsPatch(patch),
            ...(this.options.webAccessConfigPath
              ? { webAccessConfigPath: this.options.webAccessConfigPath }
              : {}),
          });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      },
      { rawBody: true },
    );

    this.route(
      "POST",
      "/api/settings/import",
      async (ctx) => {
        if (!ctx.rawBody || ctx.rawBody.length === 0) {
          throw new HttpError(400, "global config payload is required");
        }
        try {
          return await importGlobalConfigPayload({
            payload: ctx.rawBody,
            models: this.models,
            currentRuntime: () =>
              this.options.runtime
                ? this.options.runtime.getSettings()
                : loadRuntimeSettings(this.options.repos.settings),
            applyRuntimePatch: (patch) => this.applyRuntimeSettingsPatch(patch),
            ...(this.options.webAccessConfigPath
              ? { webAccessConfigPath: this.options.webAccessConfigPath }
              : {}),
          });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      },
      { rawBody: true },
    );

    this.route(
      "POST",
      "/api/settings/concurrency/import",
      (ctx) => {
        if (!ctx.rawBody || ctx.rawBody.length === 0) {
          throw new HttpError(400, "concurrency config payload is required");
        }
        try {
          const patch = parseConcurrencyConfigImport(ctx.rawBody);
          const runtime = this.applyRuntimeSettingsPatch(patch);
          return {
            importedKeys: Object.keys(patch),
            runtime,
          };
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      },
      { rawBody: true },
    );

    this.route("GET", "/api/settings/web-access", () => {
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      try {
        return loadWebAccessConfigView({
          ...(this.options.webAccessConfigPath
            ? { configPath: this.options.webAccessConfigPath }
            : {}),
          webAccessEnabled: runtime.webAccessEnabled ?? true,
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("PUT", "/api/settings/web-access", (ctx) => {
      const body = ctx.body as WebAccessConfigUpdateInput | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "web-access config payload is required");
      }
      try {
        let runtime = this.options.runtime
          ? this.options.runtime.getSettings()
          : loadRuntimeSettings(this.options.repos.settings);
        if (typeof body.webAccessEnabled === "boolean") {
          runtime = this.options.runtime
            ? this.options.runtime.updateSettings({ webAccessEnabled: body.webAccessEnabled })
            : saveRuntimeSettings(this.options.repos.settings, {
                webAccessEnabled: body.webAccessEnabled,
              });
        }
        return saveWebAccessConfig(body, {
          ...(this.options.webAccessConfigPath
            ? { configPath: this.options.webAccessConfigPath }
            : {}),
          webAccessEnabled: runtime.webAccessEnabled ?? true,
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    // -----------------------------------------------------------------------
    // Plugins — Vollection 漏洞与 PoC 知识库
    // -----------------------------------------------------------------------

    this.route("GET", "/api/plugins/vollection", async (ctx) => {
      const svc = this.requireVollection();
      const status = svc.getStatus();
      if (ctx.query.get("checkOnline") === "1") {
        const onlineStats = await svc.testConnection();
        return { ...status, onlineStats };
      }
      return status;
    });

    this.route("PUT", "/api/plugins/vollection", (ctx) => {
      const body = ctx.body as { enabled?: unknown; baseUrl?: unknown; mode?: unknown } | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "vollection config payload is required");
      }
      const patch: Partial<RuntimeSettings> = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled must be a boolean");
        }
        patch.vollectionEnabled = body.enabled;
      }
      if (body.baseUrl !== undefined) {
        if (typeof body.baseUrl !== "string") {
          throw new HttpError(400, "baseUrl must be a string");
        }
        patch.vollectionBaseUrl = body.baseUrl;
      }
      if (body.mode !== undefined) {
        if (typeof body.mode !== "string") {
          throw new HttpError(400, "mode must be a string");
        }
        patch.vollectionMode = body.mode as VollectionLookupMode;
      }
      try {
        if (Object.keys(patch).length > 0) {
          if (this.options.runtime) {
            this.options.runtime.updateSettings(patch);
          } else {
            saveRuntimeSettings(this.options.repos.settings, patch);
          }
        }
        const svc = this.requireVollection();
        if (svc.isEffectiveActive()) {
          svc.ensureSkillFile();
        }
        return svc.getStatus();
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/plugins/vollection/test", async (ctx) => {
      const body = ctx.body as { baseUrl?: unknown } | undefined;
      if (body?.baseUrl !== undefined && typeof body.baseUrl !== "string") {
        throw new HttpError(400, "baseUrl must be a string");
      }
      const svc = this.requireVollection();
      try {
        return await svc.testConnection(
          typeof body?.baseUrl === "string" ? body.baseUrl : undefined,
        );
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/plugins/vollection/download", async (ctx) => {
      const body = ctx.body as { year?: unknown; baseUrl?: unknown; wait?: unknown } | undefined;
      if (body && (typeof body !== "object" || Array.isArray(body))) {
        throw new HttpError(400, "download payload must be an object");
      }
      let year: number | undefined;
      if (body?.year !== undefined && body.year !== null && body.year !== "") {
        const parsed = typeof body.year === "number" ? body.year : Number(body.year);
        if (!Number.isInteger(parsed) || parsed < 1999 || parsed > 2100) {
          throw new HttpError(400, "year must be an integer between 1999 and 2100");
        }
        year = parsed;
      }
      if (body?.baseUrl !== undefined && typeof body.baseUrl !== "string") {
        throw new HttpError(400, "baseUrl must be a string");
      }
      const svc = this.requireVollection();
      const opts = {
        ...(year !== undefined ? { year } : {}),
        ...(typeof body?.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
      };
      try {
        if (body?.wait === true) {
          await svc.downloadOfflineBundle(opts);
          return { started: true, status: svc.getStatus() };
        }
        const result = svc.startDownloadOfflineBundle(opts);
        return { started: result.started, status: svc.getStatus() };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/plugins/vollection/bundle", () => {
      const svc = this.requireVollection();
      svc.clearOfflineBundle();
      return svc.getStatus();
    });

    this.route("GET", "/api/plugins/vollection/search", async (ctx) => {
      const query = ctx.query.get("q")?.trim() ?? "";
      if (!query) {
        throw new HttpError(400, "query parameter q is required");
      }
      const version = ctx.query.get("version")?.trim() || undefined;
      const modeParam = ctx.query.get("mode")?.trim();
      const mode = parseLookupModeParam(modeParam, "vollection");
      const year = parseOptionalIntParam(ctx.query.get("year"), "year");
      const limit = parseOptionalIntParam(ctx.query.get("limit"), "limit");
      const minCvssRaw = ctx.query.get("minCvss")?.trim();
      let minCvss: number | undefined;
      if (minCvssRaw) {
        minCvss = Number(minCvssRaw);
        if (!Number.isFinite(minCvss) || minCvss < 0 || minCvss > 10) {
          throw new HttpError(400, "minCvss must be a number between 0 and 10");
        }
      }
      const onlyCollectedRaw = ctx.query.get("onlyCollected")?.trim();
      const onlyCollected = onlyCollectedRaw === "1" || onlyCollectedRaw === "true";

      const svc = this.requireVollection();
      try {
        return await svc.search({
          query,
          ...(version ? { version } : {}),
          ...(year !== undefined ? { year } : {}),
          ...(minCvss !== undefined ? { minCvss } : {}),
          ...(onlyCollectedRaw ? { onlyCollected } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(mode ? { mode } : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("GET", "/api/plugins/vollection/cve/:id", async (ctx) => {
      const cveId = ctx.params["id"] as string;
      const mode = parseLookupModeParam(ctx.query.get("mode")?.trim(), "vollection");
      const svc = this.requireVollection();
      try {
        return await svc.getDetail({
          cveId,
          ...(mode ? { mode } : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    // -----------------------------------------------------------------------
    // Nekozuki plugin (CTF tricks knowledge base)
    // -----------------------------------------------------------------------

    this.route("GET", "/api/plugins/nekozuki", async (ctx) => {
      const svc = this.requireNekozuki();
      const status = svc.getStatus();
      if (ctx.query.get("checkOnline") === "1") {
        const onlineStats = await svc.testConnection();
        return { ...status, onlineStats };
      }
      return status;
    });

    this.route("PUT", "/api/plugins/nekozuki", (ctx) => {
      const body = ctx.body as { enabled?: unknown; baseUrl?: unknown; mode?: unknown } | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "nekozuki config payload is required");
      }
      const patch: Partial<RuntimeSettings> = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          throw new HttpError(400, "enabled must be a boolean");
        }
        patch.nekozukiEnabled = body.enabled;
      }
      if (body.baseUrl !== undefined) {
        if (typeof body.baseUrl !== "string") {
          throw new HttpError(400, "baseUrl must be a string");
        }
        patch.nekozukiBaseUrl = body.baseUrl;
      }
      if (body.mode !== undefined) {
        if (typeof body.mode !== "string") {
          throw new HttpError(400, "mode must be a string");
        }
        patch.nekozukiMode = body.mode as NekozukiLookupMode;
      }
      try {
        if (Object.keys(patch).length > 0) {
          if (this.options.runtime) {
            this.options.runtime.updateSettings(patch);
          } else {
            saveRuntimeSettings(this.options.repos.settings, patch);
          }
        }
        const svc = this.requireNekozuki();
        if (svc.isEffectiveActive()) {
          svc.ensureSkillFile();
        }
        return svc.getStatus();
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/plugins/nekozuki/test", async (ctx) => {
      const body = ctx.body as { baseUrl?: unknown } | undefined;
      if (body?.baseUrl !== undefined && typeof body.baseUrl !== "string") {
        throw new HttpError(400, "baseUrl must be a string");
      }
      const svc = this.requireNekozuki();
      try {
        return await svc.testConnection(
          typeof body?.baseUrl === "string" ? body.baseUrl : undefined,
        );
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/plugins/nekozuki/download", async (ctx) => {
      const body = ctx.body as { baseUrl?: unknown; wait?: unknown } | undefined;
      if (body && (typeof body !== "object" || Array.isArray(body))) {
        throw new HttpError(400, "download payload must be an object");
      }
      if (body?.baseUrl !== undefined && typeof body.baseUrl !== "string") {
        throw new HttpError(400, "baseUrl must be a string");
      }
      const svc = this.requireNekozuki();
      const opts = {
        ...(typeof body?.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
      };
      try {
        if (body?.wait === true) {
          await svc.downloadOfflineBundle(opts);
          return { started: true, status: svc.getStatus() };
        }
        const result = svc.startDownloadOfflineBundle(opts);
        return { started: result.started, status: svc.getStatus() };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/plugins/nekozuki/bundle", () => {
      const svc = this.requireNekozuki();
      svc.clearOfflineBundle();
      return svc.getStatus();
    });

    this.route("GET", "/api/plugins/nekozuki/search", async (ctx) => {
      const query = ctx.query.get("q")?.trim() ?? "";
      if (!query) {
        throw new HttpError(400, "query parameter q is required");
      }
      const mode = parseLookupModeParam(ctx.query.get("mode")?.trim(), "nekozuki");
      const limit = parseOptionalIntParam(ctx.query.get("limit"), "limit");
      const ragRaw = ctx.query.get("rag")?.trim();
      const useRag = ragRaw === "1" || ragRaw === "true";

      const svc = this.requireNekozuki();
      try {
        return await svc.search({
          query,
          ...(limit !== undefined ? { limit } : {}),
          ...(mode ? { mode } : {}),
          ...(ragRaw ? { useRag } : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("GET", "/api/plugins/nekozuki/tricks/:id", async (ctx) => {
      const trickId = decodeURIComponent(ctx.params["id"] as string);
      const mode = parseLookupModeParam(ctx.query.get("mode")?.trim(), "nekozuki");
      const svc = this.requireNekozuki();
      try {
        return await svc.getTrickDetail({
          trickId,
          ...(mode ? { mode } : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("GET", "/api/plugins/nekozuki/techniques/:name", async (ctx) => {
      const name = decodeURIComponent(ctx.params["name"] as string);
      const mode = parseLookupModeParam(ctx.query.get("mode")?.trim(), "nekozuki");
      const svc = this.requireNekozuki();
      try {
        return await svc.getTechnique({
          name,
          ...(mode ? { mode } : {}),
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    // -----------------------------------------------------------------------
    // Auto-Scheduler & Queue
    // -----------------------------------------------------------------------

    this.route("GET", "/api/scheduler", (ctx) => {
      const projectId = ctx.query.get("projectId")?.trim() || undefined;
      return this.getSchedulerState(projectId);
    });

    this.route("PATCH", "/api/scheduler/config", (ctx) => {
      const body = ctx.body as Partial<RuntimeSettings> | undefined;
      if (!body || typeof body !== "object") {
        throw new HttpError(400, "scheduler config payload is required");
      }
      const patch: Partial<RuntimeSettings> = {};
      if (body.autoScheduleEnabled !== undefined) {
        patch.autoScheduleEnabled = body.autoScheduleEnabled;
      }
      if (body.requeueOnMaxSubagents !== undefined) {
        patch.requeueOnMaxSubagents = body.requeueOnMaxSubagents;
      } else if (body.requeueOnMaxRounds !== undefined) {
        patch.requeueOnMaxSubagents = body.requeueOnMaxRounds;
      }
      if (body.schedulePolicy !== undefined) {
        patch.schedulePolicy = body.schedulePolicy;
      }
      if (body.restingAfterRounds !== undefined) {
        patch.restingAfterRounds = body.restingAfterRounds;
      }
      if (body.platformMaxContainers !== undefined) {
        patch.platformMaxContainers = body.platformMaxContainers;
      }
      if (body.maxConcurrentTasks !== undefined) {
        patch.maxConcurrentTasks = body.maxConcurrentTasks;
      }
      if (body.maxConcurrentRemoteTasks !== undefined) {
        patch.maxConcurrentRemoteTasks = body.maxConcurrentRemoteTasks;
      }
      if (body.maxConcurrentLocalTasks !== undefined) {
        patch.maxConcurrentLocalTasks = body.maxConcurrentLocalTasks;
      }
      if (body.softTimeBudgetMinutes !== undefined) {
        patch.softTimeBudgetMinutes = body.softTimeBudgetMinutes;
      } else if (body.taskTimeBudgetMinutes !== undefined) {
        patch.softTimeBudgetMinutes = body.taskTimeBudgetMinutes;
      }
      if (body.hardTimeBudgetMinutes !== undefined) {
        patch.hardTimeBudgetMinutes = body.hardTimeBudgetMinutes;
      }
      if (body.softCostBudgetUsd !== undefined) {
        patch.softCostBudgetUsd = body.softCostBudgetUsd;
      }
      if (body.hardCostBudgetUsd !== undefined) {
        patch.hardCostBudgetUsd = body.hardCostBudgetUsd;
      } else if (body.taskCostBudgetUsd !== undefined) {
        patch.hardCostBudgetUsd = body.taskCostBudgetUsd;
      }
      if (body.softTokenBudgetM !== undefined) {
        patch.softTokenBudgetM = body.softTokenBudgetM;
      }
      if (body.hardTokenBudgetM !== undefined) {
        patch.hardTokenBudgetM = body.hardTokenBudgetM;
      } else if (body.taskTokenBudgetM !== undefined) {
        patch.hardTokenBudgetM = body.taskTokenBudgetM;
      }
      if (body.possibilitySelectionMode !== undefined) {
        patch.possibilitySelectionMode = body.possibilitySelectionMode;
      }
      try {
        const runtime = this.options.runtime
          ? this.options.runtime.updateSettings(patch)
          : saveRuntimeSettings(this.options.repos.settings, patch);
        if (this.options.runtime?.notifySchedulerConfigChanged) {
          this.options.runtime.notifySchedulerConfigChanged();
        } else {
          this.fallbackScheduler?.notifyConfigChanged();
        }
        return {
          runtime,
          state: this.getSchedulerState(),
        };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/scheduler/queue/enqueue", (ctx) => {
      const body = ctx.body as { taskIds?: unknown; front?: boolean } | undefined;
      if (!body || !Array.isArray(body.taskIds)) {
        throw new HttpError(400, "taskIds array is required");
      }
      const taskIds = body.taskIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      if (taskIds.length === 0) {
        throw new HttpError(400, "taskIds must contain at least one valid task id");
      }
      const opts = body.front ? { front: true } : undefined;
      return this.options.runtime?.enqueueSchedulerTasks
        ? this.options.runtime.enqueueSchedulerTasks(taskIds, opts)
        : this.fallbackScheduler!.enqueue(taskIds, opts);
    });

    this.route("POST", "/api/scheduler/queue/remove", (ctx) => {
      const body = ctx.body as { taskIds?: unknown } | undefined;
      if (!body || !Array.isArray(body.taskIds)) {
        throw new HttpError(400, "taskIds array is required");
      }
      const taskIds = body.taskIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      return this.options.runtime?.removeSchedulerTasks
        ? this.options.runtime.removeSchedulerTasks(taskIds)
        : this.fallbackScheduler!.remove(taskIds);
    });

    this.route("PUT", "/api/scheduler/queue/reorder", (ctx) => {
      const body = ctx.body as { orderedTaskIds?: unknown; projectId?: string } | undefined;
      if (!body || !Array.isArray(body.orderedTaskIds)) {
        throw new HttpError(400, "orderedTaskIds array is required");
      }
      const orderedTaskIds = body.orderedTaskIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      const projectId =
        typeof body.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;
      const state = this.options.runtime?.reorderSchedulerQueue
        ? this.options.runtime.reorderSchedulerQueue(orderedTaskIds, projectId)
        : this.fallbackScheduler!.reorder(orderedTaskIds, projectId);
      return { state };
    });

    this.route("POST", "/api/scheduler/queue/wake-resting", (ctx) => {
      const body = ctx.body as { projectId?: unknown } | undefined;
      const projectId =
        typeof body?.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;
      const wokenCount = this.options.runtime?.wakeRestingSchedulerTasks
        ? this.options.runtime.wakeRestingSchedulerTasks(projectId)
        : 0;
      return { wokenCount, state: this.getSchedulerState(projectId) };
    });

    this.route("POST", "/api/scheduler/queue/clear", (ctx) => {
      const body = (ctx.body ?? {}) as { projectId?: string };
      const projectId =
        typeof body.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;
      return this.options.runtime?.clearSchedulerQueue
        ? this.options.runtime.clearSchedulerQueue(projectId)
        : this.fallbackScheduler!.clear(projectId);
    });

    // -----------------------------------------------------------------------
    // Model & Provider Management
    // -----------------------------------------------------------------------

    this.route("GET", "/api/models", async (ctx) => {
      const catalog = await this.models.listCatalog();
      const providerFilter = ctx.query.get("provider")?.trim();
      const configuredOnly = ctx.query.get("configuredOnly") === "1";

      const models = catalog.models.filter((item) => {
        if (providerFilter && item.provider !== providerFilter) return false;
        if (configuredOnly && !item.hasAuth) return false;
        return true;
      });
      return {
        models,
        providers: catalog.providers,
        apis: catalog.apis,
      };
    });

    this.route("GET", "/api/models/export", async (ctx) => {
      const runtime = this.options.runtime
        ? this.options.runtime.getSettings()
        : loadRuntimeSettings(this.options.repos.settings);
      const includeSecrets = ctx.query.get("includeSecrets") !== "0";
      const exported = await this.models.exportConfig(runtime, { includeSecrets });
      return this.respondConfigExport(ctx, "suisei-models", exported);
    });

    this.route(
      "POST",
      "/api/models/import",
      async (ctx) => {
        if (!ctx.rawBody || ctx.rawBody.length === 0) {
          throw new HttpError(400, "model config payload is required");
        }
        try {
          const result = await this.models.importConfig(ctx.rawBody);
          const runtime =
            Object.keys(result.runtimePatch).length > 0
              ? this.applyRuntimeSettingsPatch(result.runtimePatch)
              : this.options.runtime
                ? this.options.runtime.getSettings()
                : loadRuntimeSettings(this.options.repos.settings);
          return {
            importedProviders: result.importedProviders,
            updatedCredentials: result.updatedCredentials,
            skippedMaskedKeys: result.skippedMaskedKeys,
            runtime,
          };
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
      },
      { rawBody: true },
    );

    this.route("POST", "/api/models/providers", async (ctx) => {
      const body = ctx.body as CustomProviderInput | undefined;
      if (!body || typeof body !== "object") {
        throw new HttpError(400, "provider payload is required");
      }
      try {
        const provider = await this.models.saveCustomProvider(body);
        return { provider };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/models/providers/:pid", async (ctx) => {
      const providerId = ctx.params["pid"] as string;
      const result = await this.models.deleteCustomProvider(providerId);
      if (!result.deleted) {
        throw new HttpError(404, "custom provider not found");
      }
      return result;
    });

    this.route("PUT", "/api/models/auth/:pid", async (ctx) => {
      const providerId = ctx.params["pid"] as string;
      const body = ctx.body as { apiKey?: string } | undefined;
      const apiKey = typeof body?.apiKey === "string" ? body.apiKey : "";
      if (!apiKey.trim()) {
        throw new HttpError(400, "apiKey is required");
      }
      try {
        const provider = await this.models.setProviderApiKey(providerId, apiKey);
        return { provider };
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/models/auth/:pid", async (ctx) => {
      const providerId = ctx.params["pid"] as string;
      try {
        return await this.models.deleteProviderApiKey(providerId);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("POST", "/api/models/test", async (ctx) => {
      const body = ctx.body as { model?: string; prompt?: string; timeoutMs?: number } | undefined;
      const model = typeof body?.model === "string" ? body.model : "";
      if (!model.trim()) {
        throw new HttpError(400, "model is required");
      }
      try {
        return await this.models.testModel({
          model,
          ...(typeof body?.prompt === "string" ? { prompt: body.prompt } : {}),
          ...(typeof body?.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });
  }

  // -------------------------------------------------------------------------
  // Request handling
  // -------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // CORS, for the dev server.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    const route = this.routes.find(
      (candidate) => candidate.method === req.method && candidate.pattern.test(url.pathname),
    );

    if (!route) {
      // Fall back to the static web app only for non-API GET routes.
      const isApiPath = url.pathname === "/api" || url.pathname.startsWith("/api/");
      if (!isApiPath && req.method === "GET" && this.options.webRoot) {
        if (this.serveStatic(url.pathname, res, req)) return;
      }
      this.sendJson(res, 404, { error: "not found" }, req);
      return;
    }

    try {
      const match = route.pattern.exec(url.pathname);
      const params: Record<string, string> = {};
      if (match) {
        route.keys.forEach((key, index) => {
          params[key] = decodeURIComponent(match[index + 1] ?? "");
        });
      }
      const rawBody = await this.readRawBody(req);
      const body = route.rawBody ? undefined : this.parseJsonBuffer(rawBody);
      const result = await route.handler({
        params,
        query: url.searchParams,
        body,
        ...(route.rawBody && rawBody ? { rawBody } : {}),
        req,
        res,
      });
      // A handler that took over the response (the SSE stream) has already
      // written to it; sending a JSON body on top would throw.
      if (res.headersSent || res.writableEnded) return;
      this.sendJson(res, route.status, result ?? { ok: true }, req);
    } catch (error) {
      if (error instanceof HttpError) {
        this.sendJson(res, error.status, { error: error.message }, req);
        return;
      }
      this.log("error", `request failed: ${String(error)}`);
      this.sendJson(res, 500, { error: String(error) }, req);
    }
  }

  private async readRawBody(req: IncomingMessage): Promise<Buffer | undefined> {
    if (req.method === "GET" || req.method === "HEAD") return undefined;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        throw new HttpError(
          413,
          `请求体超过最大限制 (${Math.floor(MAX_BODY_BYTES / (1024 * 1024))} MB)`,
        );
      }
      chunks.push(buf);
    }
    return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  }

  private parseJsonBuffer(raw: Buffer | undefined): unknown {
    if (!raw || raw.length === 0) return undefined;
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      return undefined;
    }
  }

  private getCachedTaskFactSources(taskId: string): Record<string, FactSourceLink> {
    const facts = this.options.repos.facts.listByTask(taskId);
    const runSignature = this.options.repos.agentRuns.getTaskSignature?.(taskId);
    if (!runSignature) {
      const runs = this.options.repos.agentRuns.listByTask(taskId);
      return resolveTaskFactSources(facts, runs);
    }

    const lastFact = facts[facts.length - 1];
    const signature = `${facts.length}:${lastFact?.seq ?? 0}:${lastFact?.id ?? ""}|${runSignature}`;
    const cached = this.factSourcesCache.get(taskId);
    if (cached && cached.signature === signature) {
      // Refresh LRU insertion order.
      this.factSourcesCache.delete(taskId);
      this.factSourcesCache.set(taskId, cached);
      return cached.sources;
    }

    const runs = this.options.repos.agentRuns.listByTask(taskId);
    const sources = resolveTaskFactSources(facts, runs);
    if (this.factSourcesCache.size >= 64) {
      const oldestKey = this.factSourcesCache.keys().next().value;
      if (oldestKey !== undefined) this.factSourcesCache.delete(oldestKey);
    }
    this.factSourcesCache.set(taskId, { signature, sources });
    return sources;
  }

  private acceptsGzip(req?: IncomingMessage): boolean {
    const header = req?.headers["accept-encoding"];
    return typeof header === "string" && /\bgzip\b/i.test(header);
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    req?: IncomingMessage,
  ): void {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    if (raw.length >= 1024 && this.acceptsGzip(req)) {
      const gz = gzipSync(raw, { level: zlibConstants.Z_BEST_SPEED });
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
        "Content-Length": gz.length,
      });
      res.end(gz);
      return;
    }
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": raw.length,
    });
    res.end(raw);
  }

  /**
   * SSE stream (spec §8.3).
   *
   * Pushes incremental events. The client applies them locally — the full
   * graph is fetched separately via `/api/tasks/:tid/graph`.
   */
  private streamEvents(
    res: ServerResponse,
    filter: { taskId?: string; projectId?: string; types?: ReadonlySet<string> },
  ): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");

    const unsubscribe = this.onEvent((event) => {
      if (res.writableEnded || res.destroyed) return;
      if (filter.types && !filter.types.has(event.type)) return;
      if (filter.taskId) {
        const targetTaskId = eventTaskId(event);
        if (targetTaskId && targetTaskId !== filter.taskId) return;
        if (event.type === "asset_updated") {
          const task = this.options.graph.getTask(filter.taskId);
          if (task && task.projectId !== event.asset.projectId) return;
        }
      } else if (filter.projectId) {
        if (!this.eventBelongsToProject(event, filter.projectId)) return;
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    // Keep-alive comment frames stop proxies from closing the connection.
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(": ping\n\n");
    }, 25000);

    const closeStream = (): void => {
      if (!this.activeStreams.delete(closeStream)) return;
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    };
    this.activeStreams.add(closeStream);
    res.on("close", closeStream);
  }

  private eventBelongsToProject(event: GraphEvent, projectId: string): boolean {
    if (event.type === "task_report_updated") {
      return event.projectId === projectId;
    }
    if (event.type === "asset_updated") {
      return event.asset.projectId === projectId;
    }
    if (event.type === "scheduler_updated") {
      return true;
    }
    if (event.type === "log") {
      if (event.projectId) return event.projectId === projectId;
      if (event.taskId) {
        return this.options.graph.getTask(event.taskId)?.projectId === projectId;
      }
      return true;
    }
    const targetTaskId = eventTaskId(event);
    if (!targetTaskId) return false;
    return this.options.graph.getTask(targetTaskId)?.projectId === projectId;
  }

  /** Serve the built web app. Returns false when the path does not match. */
  private serveStatic(pathname: string, res: ServerResponse, req?: IncomingMessage): boolean {
    const root = this.options.webRoot;
    if (!root) return false;
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = resolveWithin(root, relative);
    if (!resolved) {
      this.sendJson(res, 403, { error: "forbidden" }, req);
      return true;
    }
    try {
      let targetPath = resolved;
      let requestPath = pathname;
      if (!existsSync(targetPath)) {
        const isStaticAssetRequest =
          pathname.startsWith("/assets/") ||
          /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|json)$/i.test(
            pathname,
          );
        if (isStaticAssetRequest) {
          this.sendJson(res, 404, { error: "not found" }, req);
          return true;
        }
        // SPA fallback for client routes only.
        const indexPath = resolveWithin(root, "index.html");
        if (!indexPath || !existsSync(indexPath)) {
          this.sendJson(res, 404, { error: "not found" }, req);
          return true;
        }
        targetPath = indexPath;
        requestPath = "/index.html";
      }

      const stat = statSync(targetPath);
      if (!stat.isFile()) return false;

      let entry = this.staticCache.get(targetPath);
      if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
        const raw = readFileSync(targetPath);
        const type = contentType(targetPath);
        const isHtml = requestPath === "/" || requestPath.endsWith(".html");
        const immutable = !isHtml && requestPath.startsWith("/assets/");
        const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        const gzip =
          raw.length >= 1024 ? gzipSync(raw, { level: zlibConstants.Z_BEST_SPEED }) : null;
        if (this.staticCache.size >= 256) {
          const oldestKey = this.staticCache.keys().next().value;
          if (oldestKey !== undefined) this.staticCache.delete(oldestKey);
        }
        entry = { mtimeMs: stat.mtimeMs, size: stat.size, contentType: type, etag, immutable, raw, gzip };
        this.staticCache.set(targetPath, entry);
      }

      const cacheControl = entry.immutable ? "public, max-age=31536000, immutable" : "no-cache";
      const ifNoneMatch = req?.headers["if-none-match"];
      if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() === entry.etag) {
        res.writeHead(304, {
          ETag: entry.etag,
          "Cache-Control": cacheControl,
          Vary: "Accept-Encoding",
        });
        res.end();
        return true;
      }

      if (entry.gzip && this.acceptsGzip(req)) {
        res.writeHead(200, {
          "Content-Type": entry.contentType,
          "Content-Encoding": "gzip",
          Vary: "Accept-Encoding",
          ETag: entry.etag,
          "Cache-Control": cacheControl,
          "Content-Length": entry.gzip.length,
        });
        res.end(entry.gzip);
        return true;
      }

      res.writeHead(200, {
        "Content-Type": entry.contentType,
        Vary: "Accept-Encoding",
        ETag: entry.etag,
        "Cache-Control": cacheControl,
        "Content-Length": entry.raw.length,
      });
      res.end(entry.raw);
      return true;
    } catch {
      return false;
    }
  }

  private getSchedulerState(projectId?: string): SchedulerState {
    return this.options.runtime?.getSchedulerState
      ? this.options.runtime.getSchedulerState(projectId)
      : this.fallbackScheduler!.getState(projectId);
  }

  private requireTaskPlatformPlugin(taskId: string): {
    task: Task;
    provider: PlatformProvider;
    plugin: PlatformContainerPlugin;
  } {
    const task = this.options.graph.getTask(taskId);
    if (!task) throw new HttpError(404, "task not found");

    const resolved = resolveTaskPlatform(task, this.options.graph, this.options.plugins);
    if (!resolved) {
      throw new HttpError(400, "当前任务所属项目未关联平台插件");
    }
    if (!resolved.plugin) {
      throw new HttpError(
        400,
        `平台插件 "${resolved.provider.label}" 缺少 API URL 或访问 Token，请在项目设置中补充`,
      );
    }
    return { task, provider: resolved.provider, plugin: resolved.plugin };
  }

  /**
   * Release the container of a task that is no longer running.
   *
   * "No longer running" covers every terminal state — stopped, completed,
   * finished — plus `pending` and `active`, which mean the task is not
   * executing anything. The platform allows only a few containers at once,
   * so a container left behind blocks every other task.
   */
  private async ensureTerminalTaskContainerClosed(taskId: string): Promise<void> {
    const task = this.options.graph.getTask(taskId);
    if (!task || task.status === "running") return;

    const force = task.status === "finished";
    if (this.options.runtime?.closeTaskContainer) {
      await this.options.runtime.closeTaskContainer(taskId, { force });
      return;
    }

    try {
      const closed = await closeTaskContainerIfActive(
        this.options.graph,
        task,
        this.options.plugins,
        { force },
      );
      if (closed) {
        this.emit({
          type: "log",
          level: "info",
          taskId,
          projectId: task.projectId,
          message: force
            ? `任务 "${task.title}" 已标记为 finished，已强制关闭远程环境`
            : `任务 "${task.title}" 已达成 Goal，已关闭远程环境`,
        });
      }
    } catch (closeErr) {
      this.emit({
        type: "log",
        level: "warn",
        taskId,
        projectId: task.projectId,
        message: `关闭已完成任务 "${task.title}" 远程容器时出错: ${
          closeErr instanceof Error ? closeErr.message : String(closeErr)
        }`,
      });
    }
  }

  private applyRuntimeSettingsPatch(patch: Partial<RuntimeSettings>): RuntimeSettings {
    const allowHostSandbox = Boolean(this.options.runtime?.isHostSandboxAllowed?.());
    if (patch.sandboxBackend === "host" && !allowHostSandbox) {
      throw new Error(
        "sandboxBackend='host' 需要显式激活（请设置 SUISEI_ALLOW_HOST_SANDBOX=true 或传递 --allow-host-sandbox）",
      );
    }
    const runtime = this.options.runtime
      ? this.options.runtime.updateSettings(patch)
      : saveRuntimeSettings(this.options.repos.settings, patch, {}, { allowHostSandbox });
    if (this.options.runtime?.notifySchedulerConfigChanged) {
      this.options.runtime.notifySchedulerConfigChanged();
    } else {
      this.fallbackScheduler?.notifyConfigChanged();
    }
    return runtime;
  }

  private respondConfigExport(
    ctx: RequestContext,
    baseFilename: string,
    exported: { format: string; exportedAt: string; includeSecrets?: boolean },
  ): unknown {
    const formatParam = (ctx.query.get("format") ?? "base64").trim().toLowerCase();
    if (formatParam !== "base64" && formatParam !== "json") {
      throw new HttpError(400, 'format 仅支持 "base64" 或 "json"');
    }
    const download = ctx.query.get("download") === "1";
    const dateTag = exported.exportedAt.slice(0, 10);
    if (formatParam === "json") {
      return download
        ? this.sendConfigAttachment(
            ctx.res,
            `${baseFilename}-${dateTag}.json`,
            "application/json; charset=utf-8",
            `${JSON.stringify(exported, null, 2)}\n`,
          )
        : exported;
    }
    const base64 = encodeConfigBase64(exported);
    if (download) {
      return this.sendConfigAttachment(
        ctx.res,
        `${baseFilename}-${dateTag}.b64.txt`,
        "text/plain; charset=utf-8",
        `${base64}\n`,
      );
    }
    return {
      format: exported.format,
      encoding: "base64" as const,
      exportedAt: exported.exportedAt,
      ...(exported.includeSecrets !== undefined ? { includeSecrets: exported.includeSecrets } : {}),
      base64,
    };
  }

  private sendConfigAttachment(
    res: ServerResponse,
    filename: string,
    contentType: string,
    content: string,
  ): undefined {
    const payload = Buffer.from(content, "utf8");
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
    res.end(payload);
    return undefined;
  }

  private maybeAutoTriggerReportOnFinished(taskId: string): void {
    if (this.options.runtime?.isTaskRunning(taskId)) return;
    const task = this.options.graph.getTask(taskId);
    if (!task || task.status !== "finished") return;
    const project = this.options.graph.getProject(task.projectId);
    if (!shouldAutoGenerateReport(task, project)) return;
    void this.triggerTaskReportGeneration(taskId, {
      reason: "auto_on_finished",
      wait: false,
    }).catch(() => {});
  }

  private async triggerTaskReportGeneration(
    taskId: string,
    options: {
      templateOverride?: string;
      reason: "auto_on_finished" | "manual";
      wait?: boolean;
    },
  ): Promise<TaskReport> {
    if (this.options.runtime?.generateTaskReport) {
      return this.options.runtime.generateTaskReport(taskId, options);
    }
    if (!this.fallbackReportAgent) {
      throw new HttpError(501, "report agent is not configured");
    }
    const promise = this.fallbackReportAgent.generateTaskReport({
      taskId,
      ...(options.templateOverride ? { templateOverride: options.templateOverride } : {}),
      reason: options.reason,
    });
    if (options.wait === false) {
      void promise.catch(() => {});
      const current = this.options.repos.taskReports.get(taskId);
      if (current) return current;
    }
    return promise;
  }

  private requireVollection(): VollectionService {
    if (this.options.vollection) return this.options.vollection;
    if (this.fallbackVollection) return this.fallbackVollection;
    if (this.options.workspaces) {
      this.fallbackVollection = new VollectionService({
        dataRoot: this.options.workspaces.getDataRoot(),
        getConfig: () => {
          const runtime = this.options.runtime
            ? this.options.runtime.getSettings()
            : loadRuntimeSettings(this.options.repos.settings);
          return {
            baseUrl: runtime.vollectionBaseUrl ?? "",
            mode: runtime.vollectionMode ?? "auto",
            enabled: runtime.vollectionEnabled ?? true,
          };
        },
        log: this.log,
      });
      return this.fallbackVollection;
    }
    throw new HttpError(503, "Vollection service is not available");
  }

  private requireNekozuki(): NekozukiService {
    if (this.options.nekozuki) return this.options.nekozuki;
    if (this.fallbackNekozuki) return this.fallbackNekozuki;
    if (this.options.workspaces) {
      this.fallbackNekozuki = new NekozukiService({
        dataRoot: this.options.workspaces.getDataRoot(),
        getConfig: () => {
          const runtime = this.options.runtime
            ? this.options.runtime.getSettings()
            : loadRuntimeSettings(this.options.repos.settings);
          return {
            baseUrl: runtime.nekozukiBaseUrl ?? "",
            mode: runtime.nekozukiMode ?? "auto",
            enabled: runtime.nekozukiEnabled ?? true,
          };
        },
        log: this.log,
      });
      return this.fallbackNekozuki;
    }
    throw new HttpError(503, "Nekozuki service is not available");
  }
}

function parseLookupModeParam(
  raw: string | undefined,
  pluginName: string,
): "auto" | "online" | "offline" | undefined {
  if (!raw) return undefined;
  if (raw === "auto" || raw === "online" || raw === "offline") return raw;
  throw new HttpError(400, `Invalid ${pluginName} mode: ${raw}`);
}

function parseOptionalIntParam(raw: string | null, name: string): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new HttpError(400, `${name} must be a positive integer`);
  }
  return parsed;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function eventTaskId(event: GraphEvent): string | undefined {
  switch (event.type) {
    case "fact_added":
      return event.fact.taskId;
    case "possibility_added":
    case "possibility_concluded":
      return event.possibility.taskId;
    case "ref_moved":
      return event.ref.taskId;
    case "goal_added":
    case "goal_satisfied":
      return event.goal.taskId;
    case "task_status":
    case "task_run":
    case "log":
      return event.taskId;
    case "agent_updated":
      return event.agent.taskId;
    case "task_report_updated":
      return event.taskId;
    case "asset_updated":
      return event.asset.taskId ?? undefined;
    case "scheduler_updated":
      return undefined;
  }
}

function contentType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".woff2")) return "font/woff2";
  return "application/octet-stream";
}

/** Resolve `relative` inside `root`, refusing to escape the root. */
function resolveWithin(root: string, relative: string): string | null {
  const rootPath = resolve(root);
  const target = resolve(rootPath, relative);
  if (target !== rootPath && !target.startsWith(rootPath + sep)) return null;
  return target;
}

/** Validate and normalize incoming ProjectSettings (e.g. `platform.maxContainers`). */
function normalizeProjectSettings(settings: ProjectSettings): ProjectSettings {
  const next: ProjectSettings = { ...settings };
  for (const modelField of [
    "agentModel",
    "agentModelLow",
    "agentModelMedium",
    "agentModelHigh",
    "plannerModel",
    "judgeModel",
    "supervisorModel",
    "visionModel",
  ] as const) {
    if (modelField in next && typeof next[modelField] === "string") {
      next[modelField] = next[modelField].trim();
    }
  }
  if ("autoReportEnabled" in next) {
    next.autoReportEnabled = Boolean(next.autoReportEnabled);
  }
  if ("reportTemplate" in next && typeof next.reportTemplate === "string") {
    next.reportTemplate = next.reportTemplate.trim();
  }
  const validateOptionalNumber = (
    field:
      | "softTimeBudgetMinutes"
      | "hardTimeBudgetMinutes"
      | "softCostBudgetUsd"
      | "hardCostBudgetUsd"
      | "softTokenBudgetM"
      | "hardTokenBudgetM"
      | "taskTimeBudgetMinutes"
      | "taskCostBudgetUsd"
      | "taskTokenBudgetM"
      | "autoHintAfterMinutes"
      | "autoHintAfterRounds"
      | "autoHintAfterTokensM",
    integerOnly: boolean,
  ): void => {
    if (!(field in next)) return;
    const raw = (next as unknown as Record<string, unknown>)[field];
    if (raw === undefined || raw === null) {
      return;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new HttpError(400, `${field} must be a non-negative number >= 0`);
    }
    next[field] = integerOnly ? Math.floor(raw) : raw;
  };
  validateOptionalNumber("softTimeBudgetMinutes", false);
  validateOptionalNumber("hardTimeBudgetMinutes", false);
  validateOptionalNumber("softCostBudgetUsd", false);
  validateOptionalNumber("hardCostBudgetUsd", false);
  validateOptionalNumber("softTokenBudgetM", false);
  validateOptionalNumber("hardTokenBudgetM", false);
  validateOptionalNumber("taskTimeBudgetMinutes", false);
  validateOptionalNumber("taskCostBudgetUsd", false);
  validateOptionalNumber("taskTokenBudgetM", false);
  validateOptionalNumber("autoHintAfterMinutes", false);
  validateOptionalNumber("autoHintAfterRounds", true);
  validateOptionalNumber("autoHintAfterTokensM", false);

  const migrated = normalizeLegacyProjectBudgets(next);
  for (const field of [
    "softTimeBudgetMinutes",
    "hardTimeBudgetMinutes",
    "softCostBudgetUsd",
    "hardCostBudgetUsd",
    "softTokenBudgetM",
    "hardTokenBudgetM",
    "autoHintAfterMinutes",
    "autoHintAfterRounds",
    "autoHintAfterTokensM",
  ] as const) {
    if (field in migrated && migrated[field] === null) {
      migrated[field] = undefined;
    }
  }
  Object.assign(next, migrated);
  delete next.taskTimeBudgetMinutes;
  delete next.taskCostBudgetUsd;
  delete next.taskTokenBudgetM;

  if ("possibilitySelectionMode" in next) {
    const rawMode = (next as unknown as Record<string, unknown>)["possibilitySelectionMode"];
    if (rawMode === undefined || rawMode === null || rawMode === "") {
      next.possibilitySelectionMode = undefined;
    } else if (rawMode !== "llm" && rawMode !== "programmatic_cost") {
      throw new HttpError(
        400,
        "possibilitySelectionMode must be 'llm' or 'programmatic_cost'",
      );
    }
  }

  const platform = next.platform;
  if (!platform) return next;
  if (!("maxContainers" in platform)) return next;
  const rawMax = (platform as unknown as Record<string, unknown>)["maxContainers"];
  if (rawMax === undefined || rawMax === null) {
    return { ...next, platform: { ...platform, maxContainers: undefined } };
  }
  if (typeof rawMax !== "number" || !Number.isFinite(rawMax) || rawMax < 1) {
    throw new HttpError(400, "platform.maxContainers must be a positive integer >= 1");
  }
  return {
    ...next,
    platform: {
      ...platform,
      maxContainers: Math.floor(rawMax),
    },
  };
}

/** Pick recognized TaskMeta fields safely. */
function sanitizeTaskMeta(raw: unknown, allowReset = false): TaskMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = raw as Record<string, unknown>;
  const meta: TaskMeta = {};
  if (typeof input["requiresContainer"] === "boolean") {
    meta.requiresContainer = input["requiresContainer"];
  }
  if (typeof input["difficulty"] === "string" && input["difficulty"].trim()) {
    meta.difficulty = input["difficulty"].trim();
  }
  if (typeof input["level"] === "number" && Number.isFinite(input["level"])) {
    meta.level = input["level"];
  }
  if (typeof input["score"] === "number" && Number.isFinite(input["score"])) {
    meta.score = input["score"];
  }
  if (typeof input["solveCount"] === "number" && Number.isFinite(input["solveCount"])) {
    meta.solveCount = input["solveCount"];
  }
  if (typeof input["category"] === "string" && input["category"].trim()) {
    meta.category = input["category"].trim();
  }
  if (typeof input["generateReport"] === "boolean") {
    meta.generateReport = input["generateReport"];
  } else if (allowReset && input["generateReport"] === null) {
    meta.generateReport = undefined;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** Redact sensitive platform tokens before returning Project records to the client. */
function sanitizeProject(project: Project): Project {
  const platform = project.settings.platform;
  if (!platform) return project;
  const { token, ...rest } = platform;
  return {
    ...project,
    settings: {
      ...project.settings,
      platform: {
        ...rest,
        hasToken: Boolean(token),
      },
    },
  };
}
