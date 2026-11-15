import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import type { PluginRegistry } from "../plugins/types.ts";
import type { WorkspaceManager } from "../orchestrator/workspace.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "../settings.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AssetKind,
  AssetState,
  CheckerKind,
  GraphEvent,
  ProjectSettings,
  RuntimeSettings,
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
  startTaskRun: (taskId: string, options?: { maxRounds?: number }) => void;
  isTaskRunning: (taskId: string) => boolean;
}

export interface ApiOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  checkerRegistry?: CheckerRegistry;
  plugins?: PluginRegistry;
  workspaces?: WorkspaceManager;
  runtime?: ApiRuntimeHooks;
  /** Static file serving for the built web app. */
  webRoot?: string;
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
}

interface RequestContext {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  req: IncomingMessage;
  res: ServerResponse;
}

const VALID_CHECKER_KINDS = new Set<CheckerKind>(["programmatic", "llm", "manual"]);
const VALID_ASSET_KINDS = new Set<AssetKind>(["host", "domain", "url", "service", "credential"]);
const VALID_ASSET_STATES = new Set<AssetState>(["unknown", "alive", "suspicious", "compromised"]);

export class ApiServer {
  private readonly server: Server;
  private readonly routes: Route[] = [];
  private readonly listeners = new Set<(event: GraphEvent) => void>();
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private boundAddress: { host: string; port: number } | null = null;

  private readonly options: ApiOptions;

  constructor(options: ApiOptions) {
    this.options = options;
    this.log = options.log ?? (() => undefined);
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
    await new Promise<void>((resolve) => {
      this.server.listen(port, host, () => resolve());
    });
    const address = this.server.address();
    const actual = typeof address === "object" && address ? address.port : port;
    this.boundAddress = { host, port: actual };
    this.log("info", `API listening on http://${host}:${actual}`);
    return { port: actual };
  }

  async close(): Promise<void> {
    // Closing a server that never started throws; treat that as a no-op.
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  private route(
    method: string,
    path: string,
    handler: (ctx: RequestContext) => unknown,
    status = 200,
  ): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([A-Za-z_]+)/g, (_match, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    this.routes.push({ method, pattern, keys, handler, status });
  }

  private registerRoutes(): void {
    // -----------------------------------------------------------------------
    // Projects
    // -----------------------------------------------------------------------

    this.route("GET", "/api/projects", () => this.options.graph.listProjects());

    this.route("POST", "/api/projects", (ctx) => {
      const body = ctx.body as {
        title?: string;
        description?: string;
        settings?: ProjectSettings;
      };
      const title = typeof body?.title === "string" ? body.title.trim() : "";
      if (!title) throw new HttpError(400, "title is required");
      return this.options.graph.createProject(title, {
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(body.settings && typeof body.settings === "object" ? { settings: body.settings } : {}),
      });
    });

    this.route("GET", "/api/projects/:pid", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const project = this.options.graph.getProject(projectId);
      if (!project) throw new HttpError(404, "project not found");
      return {
        project,
        tasks: this.options.graph.listTasks(projectId),
        assets: this.options.graph.listAssets(projectId),
      };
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
        return this.options.graph.updateProject(projectId, {
          ...(body?.title !== undefined ? { title: body.title } : {}),
          ...(body?.description !== undefined ? { description: body.description } : {}),
          ...(body?.settings !== undefined ? { settings: body.settings } : {}),
        });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    });

    this.route("DELETE", "/api/projects/:pid", (ctx) => {
      const projectId = ctx.params["pid"] as string;
      const deleted = this.options.graph.deleteProject(projectId);
      if (!deleted) throw new HttpError(404, "project not found");
      return { ok: true, id: projectId };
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
        kind?: AssetKind;
        name?: string;
        state?: AssetState;
        meta?: Record<string, unknown>;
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
      const existing = this.options.repos.assets.findByName(projectId, kind, name);
      if (existing) {
        return this.options.graph.updateAsset(existing.id, {
          state,
          ...(body?.meta ? { meta: body.meta } : {}),
        });
      }
      return this.options.graph.createAsset({
        projectId,
        kind,
        name,
        state,
        ...(body?.meta ? { meta: body.meta } : {}),
      });
    });

    this.route("PATCH", "/api/assets/:aid", (ctx) => {
      const assetId = ctx.params["aid"] as string;
      if (!this.options.graph.getAsset(assetId)) {
        throw new HttpError(404, "asset not found");
      }
      const body = ctx.body as {
        state?: AssetState;
        meta?: Record<string, unknown>;
      };
      if (body?.state !== undefined && !VALID_ASSET_STATES.has(body.state)) {
        throw new HttpError(400, "invalid asset state");
      }
      return this.options.graph.updateAsset(assetId, {
        ...(body?.state !== undefined ? { state: body.state } : {}),
        ...(body?.meta !== undefined ? { meta: body.meta } : {}),
      });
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
      return {
        task,
        goals: this.options.graph.listGoals(taskId),
        assets: this.options.graph.listAssets(task.projectId),
        running: this.options.runtime?.isTaskRunning(taskId) ?? false,
      };
    });

    this.route("POST", "/api/tasks", async (ctx) => {
      const body = ctx.body as {
        projectId?: string;
        title?: string;
        origin?: string;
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
        }>;
      };
      if (!body?.projectId) throw new HttpError(400, "projectId is required");
      if (!this.options.graph.getProject(body.projectId)) {
        throw new HttpError(404, "project not found");
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) throw new HttpError(400, "title is required");

      for (const goal of body.goals ?? []) {
        if (!goal.description?.trim()) {
          throw new HttpError(400, "goal description is required");
        }
        if (goal.checkerKind && !VALID_CHECKER_KINDS.has(goal.checkerKind)) {
          throw new HttpError(400, "invalid checkerKind");
        }
      }

      const task = this.options.graph.createTask({
        projectId: body.projectId,
        title,
        origin: body.origin?.trim() || title,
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
        const existing = this.options.repos.assets.findByName(body.projectId, asset.kind, name);
        if (!existing) {
          this.options.graph.createAsset({
            projectId: body.projectId,
            kind: asset.kind,
            name,
            state: asset.state && VALID_ASSET_STATES.has(asset.state) ? asset.state : "unknown",
            ...(asset.meta ? { meta: asset.meta } : {}),
          });
        }
      }

      return task;
    });

    this.route("PATCH", "/api/tasks/:tid/status", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (!this.options.graph.getTask(taskId)) {
        throw new HttpError(404, "task not found");
      }
      const body = ctx.body as { status?: string };
      const status = body?.status;
      if (status !== "active" && status !== "stopped" && status !== "completed") {
        throw new HttpError(400, "status must be active | stopped | completed");
      }
      this.options.graph.setTaskStatus(taskId, status);
      return this.options.graph.getTask(taskId);
    });

    this.route("DELETE", "/api/tasks/:tid", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      if (this.options.runtime?.isTaskRunning(taskId)) {
        throw new HttpError(409, "cannot delete a running task");
      }
      const deleted = this.options.graph.deleteTask(taskId);
      if (!deleted) throw new HttpError(404, "task not found");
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
      const body = ctx.body as { maxRounds?: number } | undefined;
      const maxRounds =
        typeof body?.maxRounds === "number" && body.maxRounds >= 1
          ? Math.floor(body.maxRounds)
          : undefined;
      try {
        this.options.runtime.startTaskRun(
          taskId,
          maxRounds !== undefined ? { maxRounds } : undefined,
        );
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      return { started: true, taskId };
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
      return this.options.checker.commitVerdict({
        taskId,
        goalId,
        passed: body.passed,
        reason,
        checkedBy: "operator",
      });
    });

    // -----------------------------------------------------------------------
    // Graph / Facts / Possibilities / Trace
    // -----------------------------------------------------------------------

    this.route("POST", "/api/tasks/:tid/facts", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const task = this.options.graph.getTask(taskId);
      if (!task) throw new HttpError(404, "task not found");

      const body = ctx.body as {
        content?: string;
        path?: string;
        assetId?: string | null;
      };
      const content = typeof body?.content === "string" ? body.content.trim() : "";
      const path = typeof body?.path === "string" ? body.path.trim() : "";
      if (!content) throw new HttpError(400, "content is required");
      if (!path) throw new HttpError(400, "path is required");

      if (body.assetId) {
        const asset = this.options.graph.getAsset(body.assetId);
        if (!asset || asset.projectId !== task.projectId) {
          throw new HttpError(400, "asset does not belong to this project");
        }
      }

      const fact = this.options.graph.addFact({
        taskId,
        content,
        path,
        assetId: body.assetId ?? null,
        origin: "external",
        discoveredBy: "operator",
      });
      if (fact) return fact;
      const existing = this.options.graph.listFacts(taskId).find((f) => f.content === content);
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
      return this.options.graph.getGraph(taskId);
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
        return { content: "" };
      }
      const progress = new ProgressLog(this.options.workspaces.taskRoot(taskId));
      return { content: progress.read() };
    });

    this.route("GET", "/api/tasks/:tid/events", (ctx) => {
      this.streamEvents(ctx.res, ctx.params["tid"] as string);
      return undefined;
    });

    // -----------------------------------------------------------------------
    // Settings & Runtime Info
    // -----------------------------------------------------------------------

    this.route("GET", "/api/settings", () => {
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
      };
    });

    this.route("PATCH", "/api/settings", (ctx) => {
      const body = ctx.body as Partial<RuntimeSettings> | undefined;
      if (!body || typeof body !== "object") {
        throw new HttpError(400, "settings payload is required");
      }
      try {
        const runtime = this.options.runtime
          ? this.options.runtime.updateSettings(body)
          : saveRuntimeSettings(this.options.repos.settings, body);
        return { runtime };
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
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    const route = this.routes.find(
      (candidate) => candidate.method === req.method && candidate.pattern.test(url.pathname),
    );

    if (!route) {
      // Fall back to the static web app.
      if (req.method === "GET" && this.options.webRoot) {
        if (this.serveStatic(url.pathname, res)) return;
      }
      this.sendJson(res, 404, { error: "not found" });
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
      const body = await this.readBody(req);
      const result = await route.handler({
        params,
        query: url.searchParams,
        body,
        req,
        res,
      });
      // A handler that took over the response (the SSE stream) has already
      // written to it; sending a JSON body on top would throw.
      if (res.headersSent || res.writableEnded) return;
      this.sendJson(res, route.status, result ?? { ok: true });
    } catch (error) {
      if (error instanceof HttpError) {
        this.sendJson(res, error.status, { error: error.message });
        return;
      }
      this.log("error", `request failed: ${String(error)}`);
      this.sendJson(res, 500, { error: String(error) });
    }
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    if (req.method === "GET" || req.method === "HEAD") return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return undefined;
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * SSE stream (spec §8.3).
   *
   * Pushes incremental events. The client applies them locally — the full
   * graph is fetched separately via `/api/tasks/:tid/graph`.
   */
  private streamEvents(res: ServerResponse, taskId: string): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");

    const unsubscribe = this.onEvent((event) => {
      const targetTaskId = eventTaskId(event);
      if (targetTaskId && targetTaskId !== taskId) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    // Keep-alive comment frames stop proxies from closing the connection.
    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
    }, 25000);

    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  /** Serve the built web app. Returns false when the path does not match. */
  private serveStatic(pathname: string, res: ServerResponse): boolean {
    const root = this.options.webRoot;
    if (!root) return false;
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = resolveWithin(root, relative);
    if (!resolved) {
      this.sendJson(res, 403, { error: "forbidden" });
      return true;
    }
    try {
      if (!existsSync(resolved)) {
        // SPA fallback.
        const indexPath = resolveWithin(root, "index.html");
        if (!indexPath || !existsSync(indexPath)) {
          this.sendJson(res, 404, { error: "not found" });
          return true;
        }
        const html = readFileSync(indexPath);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return true;
      }
      const content = readFileSync(resolved);
      res.writeHead(200, {
        "Content-Type": contentType(resolved),
        "Content-Length": content.length,
      });
      res.end(content);
      return true;
    } catch {
      return false;
    }
  }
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
    case "asset_updated":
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
