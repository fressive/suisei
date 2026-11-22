import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { newId } from "../ids.ts";
import {
  detectUnsafeBashCommand,
  scrubSandboxEnv,
  wrapSandboxedShellCommand,
  type SubagentSandboxOptions,
} from "./sandbox-tools.ts";

export interface BackgroundProcessSummary {
  id: string;
  taskId: string;
  label?: string;
  command: string;
  pid: number | null;
  alive: boolean;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
  startedAtMs: number;
  endedAtMs?: number;
}

interface TrackedProcess {
  summary: BackgroundProcessSummary;
  child: ChildProcess;
}

const DEFAULT_MAX_PER_TASK = 4;
const DEFAULT_TAIL_LINES = 60;
const MAX_TAIL_CHARS = 8_000;

function terminateProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, 300);
  timer.unref?.();
}

function readLogTail(logPath: string, tailLines: number): string {
  if (!existsSync(logPath)) return "";
  try {
    const raw = readFileSync(logPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    const sliced = lines.slice(-Math.max(1, tailLines)).join("\n");
    if (sliced.length <= MAX_TAIL_CHARS) return sliced;
    return `...[truncated]...\n${sliced.slice(-MAX_TAIL_CHARS)}`;
  } catch {
    return "";
  }
}

/**
 * Manages Task-scoped persistent background processes (tunnels, SOCKS/SSH
 * relays, reverse-shell listeners) under the exact same sandbox isolation layer
 * as `bash`, and automatically tears them down when the Task stops or finishes.
 */
export class TaskBackgroundProcessManager {
  private readonly processesByTask = new Map<string, Map<string, TrackedProcess>>();
  private readonly maxPerTask: number;

  constructor(options?: { maxPerTask?: number }) {
    this.maxPerTask = Math.max(1, options?.maxPerTask ?? DEFAULT_MAX_PER_TASK);
  }

  async start(params: {
    taskId: string;
    command: string;
    cwd: string;
    sandbox: SubagentSandboxOptions;
    label?: string;
  }): Promise<
    { ok: true; summary: BackgroundProcessSummary; tail: string } | { ok: false; error: string }
  > {
    const command = params.command.trim();
    if (!command) {
      return { ok: false, error: "command 不能为空" };
    }

    const unsafeReason = detectUnsafeBashCommand(command, params.cwd, params.sandbox);
    if (unsafeReason) {
      return { ok: false, error: unsafeReason };
    }

    let taskMap = this.processesByTask.get(params.taskId);
    if (!taskMap) {
      taskMap = new Map();
      this.processesByTask.set(params.taskId, taskMap);
    }

    const aliveCount = [...taskMap.values()].filter((p) => p.summary.alive).length;
    if (aliveCount >= this.maxPerTask) {
      return {
        ok: false,
        error: `当前任务后台进程数已达上限 (${aliveCount}/${this.maxPerTask})，请先用 action="stop" 关闭不再使用的进程`,
      };
    }

    let wrappedCommand: string;
    try {
      wrappedCommand = wrapSandboxedShellCommand(
        command,
        params.cwd,
        params.sandbox,
      ).wrappedCommand;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const id = newId("bg");
    const logDir = params.sandbox.sharedArtifactsDir ?? params.cwd;
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, `${id}.log`);
    const logFd = openSync(logPath, "a");

    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", wrappedCommand], {
        cwd: params.cwd,
        env: scrubSandboxEnv(process.env),
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
    } finally {
      closeSync(logFd);
    }
    child.unref();

    const summary: BackgroundProcessSummary = {
      id,
      taskId: params.taskId,
      ...(params.label?.trim() ? { label: params.label.trim() } : {}),
      command,
      pid: child.pid ?? null,
      alive: true,
      exitCode: null,
      signal: null,
      logPath,
      startedAtMs: Date.now(),
    };
    const tracked: TrackedProcess = { summary, child };
    taskMap.set(id, tracked);

    child.once("exit", (code, sig) => {
      summary.alive = false;
      summary.exitCode = code;
      summary.signal = sig;
      summary.endedAtMs = Date.now();
    });
    child.once("error", () => {
      summary.alive = false;
      summary.endedAtMs = Date.now();
    });

    // Give immediate startup failures (syntax error, address in use) a brief
    // tick to surface before returning status to the agent.
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 150);
      t.unref?.();
    });

    return {
      ok: true,
      summary: { ...summary },
      tail: readLogTail(logPath, 20),
    };
  }

  status(taskId: string, id?: string): BackgroundProcessSummary[] {
    const taskMap = this.processesByTask.get(taskId);
    if (!taskMap) return [];
    if (id) {
      const found = taskMap.get(id);
      return found ? [{ ...found.summary }] : [];
    }
    return [...taskMap.values()].map((p) => ({ ...p.summary }));
  }

  logs(
    taskId: string,
    id: string,
    tailLines = DEFAULT_TAIL_LINES,
  ):
    | { ok: true; summary: BackgroundProcessSummary; content: string }
    | { ok: false; error: string } {
    const found = this.processesByTask.get(taskId)?.get(id);
    if (!found) {
      return { ok: false, error: `未找到后台进程 ${id}` };
    }
    return {
      ok: true,
      summary: { ...found.summary },
      content: readLogTail(found.summary.logPath, tailLines),
    };
  }

  stop(
    taskId: string,
    id: string,
  ):
    | { ok: true; summary: BackgroundProcessSummary; wasAlive: boolean }
    | { ok: false; error: string } {
    const found = this.processesByTask.get(taskId)?.get(id);
    if (!found) {
      return { ok: false, error: `未找到后台进程 ${id}` };
    }
    const wasAlive = found.summary.alive;
    if (wasAlive) {
      terminateProcessGroup(found.child);
      found.summary.alive = false;
      found.summary.endedAtMs = Date.now();
    }
    return { ok: true, summary: { ...found.summary }, wasAlive };
  }

  stopAllForTask(taskId: string): number {
    const taskMap = this.processesByTask.get(taskId);
    if (!taskMap) return 0;
    let stopped = 0;
    for (const tracked of taskMap.values()) {
      if (tracked.summary.alive) {
        terminateProcessGroup(tracked.child);
        tracked.summary.alive = false;
        tracked.summary.endedAtMs = Date.now();
        stopped += 1;
      }
    }
    this.processesByTask.delete(taskId);
    return stopped;
  }

  stopAll(): number {
    let stopped = 0;
    for (const taskId of Array.from(this.processesByTask.keys())) {
      stopped += this.stopAllForTask(taskId);
    }
    return stopped;
  }
}

const backgroundProcessSchema = Type.Object({
  action: Type.Union([
    Type.Literal("start"),
    Type.Literal("status"),
    Type.Literal("logs"),
    Type.Literal("stop"),
  ]),
  command: Type.Optional(
    Type.String({
      description:
        "action='start' 时要常驻运行的沙箱命令（例如 `python3 relay.py`、`socat`、`chisel`），禁止使用 nohup/setsid。",
    }),
  ),
  label: Type.Optional(
    Type.String({
      description: "可选简短标签（如 `ssh-relay-22222`、`socks-proxy`），便于兄弟 Agent 识别。",
    }),
  ),
  id: Type.Optional(
    Type.String({
      description: "后台进程 ID（logs/stop 必填，status 可选）。",
    }),
  ),
  tailLines: Type.Optional(
    Type.Number({
      description: "action='logs' 时读取末尾行数（默认 60）。",
    }),
  ),
});

/**
 * Create the `background_process` Pi tool for launching Task-scoped tunnels,
 * relays, and listeners that survive individual `bash` calls inside bwrap.
 */
export function createBackgroundProcessTool(options: {
  manager: TaskBackgroundProcessManager;
  taskId: string;
  cwd: string;
  sandbox: SubagentSandboxOptions;
}): ToolDefinition<typeof backgroundProcessSchema> {
  return {
    name: "background_process",
    label: "Background Process",
    description:
      "在当前任务沙箱内启动或管理跨 bash 调用持续存活的后台进程（如本地 TCP/HTTP/SSH 中继、SOCKS 代理、端口转发或监听服务）。进程绑定到任务生命周期并在任务结束时自动清理。",
    parameters: backgroundProcessSchema,
    async execute(_toolCallId, params) {
      if (options.sandbox.shouldStopExploring?.()) {
        return {
          content: [
            {
              type: "text" as const,
              text: "全部 Goal 已达成，请立即停止启动后台进程并输出最终 JSON 总结。",
            },
          ],
          details: undefined,
          isError: true,
        };
      }

      if (params.action === "start") {
        if (!params.command) {
          return {
            content: [{ type: "text" as const, text: 'action="start" 必须提供 command' }],
            details: undefined,
            isError: true,
          };
        }
        const started = await options.manager.start({
          taskId: options.taskId,
          command: params.command,
          cwd: options.cwd,
          sandbox: options.sandbox,
          ...(params.label ? { label: params.label } : {}),
        });
        if (!started.ok) {
          return {
            content: [{ type: "text" as const, text: started.error }],
            details: undefined,
            isError: true,
          };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(started, null, 2) }],
          details: started,
        };
      }

      if (params.action === "status") {
        const list = options.manager.status(options.taskId, params.id);
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ processes: list }, null, 2) }],
          details: { processes: list },
        };
      }

      if (params.action === "logs") {
        if (!params.id) {
          return {
            content: [{ type: "text" as const, text: 'action="logs" 必须提供 id' }],
            details: undefined,
            isError: true,
          };
        }
        const logs = options.manager.logs(
          options.taskId,
          params.id,
          typeof params.tailLines === "number" ? params.tailLines : DEFAULT_TAIL_LINES,
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(logs, null, 2) }],
          details: logs,
          ...(logs.ok ? {} : { isError: true }),
        };
      }

      if (!params.id) {
        return {
          content: [{ type: "text" as const, text: 'action="stop" 必须提供 id' }],
          details: undefined,
          isError: true,
        };
      }
      const stopped = options.manager.stop(options.taskId, params.id);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(stopped, null, 2) }],
        details: stopped,
        ...(stopped.ok ? {} : { isError: true }),
      };
    },
  };
}
