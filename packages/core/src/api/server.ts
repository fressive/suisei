import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { GraphEvent } from "../types.ts";

/**
 * HTTP API (spec §8.1).
 *
 * Deliberately dependency-free: `node:http` plus a small router keeps the
 * deployment story at "one executable + one database file".
 *
 * The SSE stream pushes *incremental* graph events, never the whole graph —
 * the frontend updates locally on each event.
 */

export interface ApiOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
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
}

interface RequestContext {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  req: IncomingMessage;
  res: ServerResponse;
}

export class ApiServer {
  private readonly server: Server;
  private readonly routes: Route[] = [];
  private readonly listeners = new Set<(event: GraphEvent) => void>();
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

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

  private route(method: string, path: string, handler: (ctx: RequestContext) => unknown): void {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([A-Za-z_]+)/g, (_match, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    this.routes.push({ method, pattern, keys, handler });
  }

  private registerRoutes(): void {
    this.route("GET", "/api/projects", () => this.options.graph.listProjects());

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
      };
    });

    this.route("POST", "/api/tasks", async (ctx) => {
      const body = ctx.body as {
        projectId?: string;
        title?: string;
        origin?: string;
        goals?: Array<{
          description: string;
          checkerKind?: "programmatic" | "llm" | "manual";
          checkerName?: string | null;
          criteria?: string;
        }>;
      };
      if (!body?.projectId) throw new HttpError(400, "projectId is required");
      if (!body.title) throw new HttpError(400, "title is required");
      const task = this.options.graph.createTask({
        projectId: body.projectId,
        title: body.title,
        origin: body.origin ?? body.title,
        goals: (body.goals ?? []).map((goal) => ({
          description: goal.description,
          checkerKind: goal.checkerKind ?? "manual",
          checkerName: goal.checkerName ?? null,
          criteria: goal.criteria ?? "",
        })),
      });
      return task;
    });

    this.route("PATCH", "/api/tasks/:tid/status", (ctx) => {
      const taskId = ctx.params["tid"] as string;
      const body = ctx.body as { status?: string };
      const status = body?.status;
      if (status !== "active" && status !== "stopped" && status !== "completed") {
        throw new HttpError(400, "status must be active | stopped | completed");
      }
      this.options.graph.setTaskStatus(taskId, status);
      return this.options.graph.getTask(taskId);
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

    this.route("GET", "/api/tasks/:tid/graph", (ctx) =>
      this.options.graph.getGraph(ctx.params["tid"] as string),
    );

    this.route("GET", "/api/tasks/:tid/reflog", (ctx) =>
      this.options.graph.listReflog(ctx.params["tid"] as string),
    );

    this.route("GET", "/api/tasks/:tid/events", (ctx) => {
      this.streamEvents(ctx.res);
      return undefined;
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
      this.sendJson(res, 200, result ?? { ok: true });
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
  private streamEvents(res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");

    const unsubscribe = this.onEvent((event) => {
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
