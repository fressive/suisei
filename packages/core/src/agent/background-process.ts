import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { newId } from "../ids.ts";
import {
  detectUnsafeBashCommand,
  resolveActiveIsolationLayer,
  scrubSandboxEnv,
  wrapSandboxedShellCommand,
  type SubagentSandboxOptions,
} from "./sandbox-tools.ts";

export type BackgroundTaskKind = "startup" | "agent";
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "stopped";

export interface BackgroundTaskCostRecord {
  id: string;
  kind?: BackgroundTaskKind;
  possibilityId?: string | null;
  createdByAgentKey?: string;
  startedAtMs: number;
  endedAtMs?: number;
}

export const BACKGROUND_TASK_USD_PER_SEC = 0.0001;
export const BACKGROUND_TASK_TOKENS_PER_SEC = 1500;

/**
 * Compute cumulative compute duration, USD equivalent, and token-equivalent cost
 * for a list of Task-scoped background tasks.
 */
export function computeBackgroundTaskCost(
  tasks: readonly BackgroundTaskCostRecord[],
  nowMs = Date.now(),
): {
  count: number;
  runningCount: number;
  durationMs: number;
  costUsd: number;
  equivalentTokens: number;
} {
  let durationMs = 0;
  let runningCount = 0;
  for (const task of tasks) {
    const start = Number.isFinite(task.startedAtMs) ? task.startedAtMs : nowMs;
    const end =
      task.endedAtMs !== undefined && Number.isFinite(task.endedAtMs) ? task.endedAtMs : nowMs;
    if (task.endedAtMs === undefined) {
      runningCount += 1;
    }
    if (end > start) {
      durationMs += end - start;
    }
  }
  const durationSec = durationMs / 1000;
  return {
    count: tasks.length,
    runningCount,
    durationMs,
    costUsd: durationSec * BACKGROUND_TASK_USD_PER_SEC,
    equivalentTokens: Math.round(durationSec * BACKGROUND_TASK_TOKENS_PER_SEC),
  };
}

export interface BackgroundProcessSummary {
  id: string;
  taskId: string;
  /**
   * True when the owning process ended while this job was still running.
   *
   * Distinguishes "finished" from "was killed mid-flight" so a resumed agent
   * knows the job still needs picking up.
   */
  interrupted?: boolean;
  /** Recovered progress line from the log tail, for resume prompts. */
  lastProgress?: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  label?: string;
  command: string;
  pid: number | null;
  alive: boolean;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
  outputPath?: string;
  resultSummary?: string;
  createdByAgentKey?: string;
  possibilityId?: string | null;
  startedAtMs: number;
  endedAtMs?: number;
  durationMs: number;
  costUsd: number;
  equivalentTokens: number;
}

interface TrackedProcess {
  summary: Omit<BackgroundProcessSummary, "durationMs" | "costUsd" | "equivalentTokens">;
  child?: ChildProcess;
  abortController?: AbortController;
  dedupKey?: string;
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
}

import type { BackgroundTaskRepository } from "../repositories/interfaces.ts";
import type { PersistedBackgroundTask } from "../types.ts";

const DEFAULT_MAX_PER_TASK = 6;
const MAX_HISTORY_PER_TASK = 24;
const MAX_ARCHIVED_SUMMARIES_PER_TASK = 64;
const DEFAULT_TAIL_LINES = 60;
const MAX_TAIL_CHARS = 8_000;
const DEFAULT_WAIT_TIMEOUT_SEC = 15;
const MAX_WAIT_TIMEOUT_SEC = 45;
const SAFE_BG_ID_RE = /^(startup|bg)_[a-zA-Z0-9_-]+$/;
const SAFE_BG_LOG_FILE_RE = /^((?:startup|bg)_[a-zA-Z0-9_-]+)\.log$/;

/**
 * Grace period between the soft interrupt and the hard kill.
 *
 * Long-running resumable scripts are required to print a progress line before
 * exiting, so the job must actually get a chance to run its handler. 300ms was
 * short enough that almost nothing but a signal-unaware process would be caught
 * mid-handler; 10s lets a real script write its checkpoint before SIGKILL.
 */
const DEFAULT_SOFT_STOP_GRACE_MS = 10_000;

/**
 * Ask a process group to stop, then force it if it does not.
 *
 * SIGTERM first so the script can flush a progress line; SIGKILL after
 * `graceMs`. Idempotent enough to be called on an already-dead group.
 */
function terminateProcessGroup(
  child: ChildProcess,
  graceMs: number = DEFAULT_SOFT_STOP_GRACE_MS,
): void {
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
  }, Math.max(0, graceMs));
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

function snapshotSummary(
  base: TrackedProcess["summary"],
  nowMs = Date.now(),
): BackgroundProcessSummary {
  const end = base.endedAtMs ?? nowMs;
  const durationMs = Math.max(0, end - base.startedAtMs);
  const durationSec = durationMs / 1000;
  return {
    ...base,
    durationMs,
    costUsd: Math.round(durationSec * BACKGROUND_TASK_USD_PER_SEC * 1_000_000) / 1_000_000,
    equivalentTokens: Math.round(durationSec * BACKGROUND_TASK_TOKENS_PER_SEC),
  };
}

function createDeferredCompletion(): {
  completionPromise: Promise<void>;
  resolveCompletion: () => void;
} {
  let resolveCompletion!: () => void;
  const completionPromise = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  return { completionPromise, resolveCompletion };
}

/**
 * Manages Task-scoped persistent & asynchronous background tasks (`startup` scans
 * and `nohup`-style `agent` fuzz/scan/relay jobs) under the same sandbox isolation
 * layer as `bash`, surviving individual Subagent lifecycles across rounds while
 * tearing down cleanly when the Task finishes, pauses, or stops.
 */
export class TaskBackgroundProcessManager {
  private readonly processesByTask = new Map<string, Map<string, TrackedProcess>>();
  private readonly archivedCostByTask = new Map<string, BackgroundTaskCostRecord[]>();
  private readonly archivedSummaryByTask = new Map<string, Map<string, TrackedProcess["summary"]>>();
  private readonly maxPerTask: number;
  private readonly resolveLogDir?: (taskId: string) => string | undefined;
  /**
   * Durable mirror of the in-memory state.
   *
   * The Maps stay authoritative while the process lives; this only exists so a
   * restart does not erase what was already run. Writes are best-effort and
   * never throw — losing audit rows must not fail the background task itself.
   */
  private readonly repo?: BackgroundTaskRepository;

  constructor(options?: {
    maxPerTask?: number;
    resolveLogDir?: (taskId: string) => string | undefined;
    repo?: BackgroundTaskRepository;
  }) {
    this.maxPerTask = Math.max(1, options?.maxPerTask ?? DEFAULT_MAX_PER_TASK);
    if (options?.resolveLogDir) {
      this.resolveLogDir = options.resolveLogDir;
    }
    if (options?.repo) this.repo = options.repo;
  }

  /** Mirror one summary into durable storage. Best-effort. */
  private persist(summary: TrackedProcess["summary"]): void {
    if (!this.repo) return;
    try {
      this.repo.upsert({
        id: summary.id,
        taskId: summary.taskId,
        kind: String(summary.kind),
        status: String(summary.status),
        label: summary.label ?? null,
        command: summary.command ?? "",
        pid: summary.pid ?? null,
        exitCode: summary.exitCode ?? null,
        signal: summary.signal ?? null,
        logPath: summary.logPath ?? "",
        outputPath: summary.outputPath ?? null,
        resultSummary: summary.resultSummary ?? null,
        createdByAgentKey: summary.createdByAgentKey ?? null,
        possibilityId: summary.possibilityId ?? null,
        startedAtMs: summary.startedAtMs,
        endedAtMs: summary.endedAtMs ?? null,
        interruptedAt: null,
      });
    } catch {
      /* audit only */
    }
  }

  private archiveCostRecord(summary: TrackedProcess["summary"]): void {
    const list = this.archivedCostByTask.get(summary.taskId) ?? [];
    if (list.some((item) => item.id === summary.id)) return;
    list.push({
      id: summary.id,
      kind: summary.kind,
      ...(summary.possibilityId !== undefined ? { possibilityId: summary.possibilityId } : {}),
      ...(summary.createdByAgentKey ? { createdByAgentKey: summary.createdByAgentKey } : {}),
      startedAtMs: summary.startedAtMs,
      endedAtMs: summary.endedAtMs ?? Date.now(),
    });
    this.archivedCostByTask.set(summary.taskId, list);
  }

  private archiveSummaryRecord(summary: TrackedProcess["summary"]): void {
    let archived = this.archivedSummaryByTask.get(summary.taskId);
    if (!archived) {
      archived = new Map();
      this.archivedSummaryByTask.set(summary.taskId, archived);
    }
    archived.set(summary.id, { ...summary, alive: false });
    while (archived.size > MAX_ARCHIVED_SUMMARIES_PER_TASK) {
      const oldestKey = archived.keys().next().value;
      if (!oldestKey) break;
      archived.delete(oldestKey);
    }
  }

  private pruneHistoryIfNeeded(taskId: string, taskMap: Map<string, TrackedProcess>): void {
    if (taskMap.size <= MAX_HISTORY_PER_TASK) return;
    for (const [id, tracked] of taskMap) {
      if (taskMap.size <= MAX_HISTORY_PER_TASK) break;
      if (!tracked.summary.alive) {
        this.archiveCostRecord(tracked.summary);
        this.archiveSummaryRecord(tracked.summary);
        taskMap.delete(id);
      }
    }
  }

  private recoverLogSummaryFromDisk(taskId: string, id: string): TrackedProcess["summary"] | null {
    if (!SAFE_BG_ID_RE.test(id)) return null;
    const logDir = this.resolveLogDir?.(taskId);
    if (!logDir) return null;
    const logPath = join(logDir, `${id}.log`);
    if (!existsSync(logPath)) return null;

    try {
      const stat = statSync(logPath);
      const kind: BackgroundTaskKind = id.startsWith("startup_") ? "startup" : "agent";
      let startedAtMs = Math.round(
        Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
          ? stat.birthtimeMs
          : stat.ctimeMs || stat.mtimeMs,
      );
      let endedAtMs = Math.round(stat.mtimeMs || startedAtMs);
      let label: string | undefined;
      let status: BackgroundTaskStatus = "stopped";
      let resultSummary: string | undefined;

      const content =
        stat.size <= 524_288 ? readFileSync(logPath, "utf-8") : readLogTail(logPath, 60);
      const lines = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      for (const line of lines.slice(0, 8)) {
        const startMatch = /^\[([^\]]+)\]\s+startup task started:\s*(.+)$/.exec(line);
        if (startMatch) {
          const parsedStart = Date.parse(startMatch[1]!);
          if (Number.isFinite(parsedStart)) startedAtMs = parsedStart;
          label = startMatch[2]!.trim();
          break;
        }
      }

      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!;
        const endMatch =
          /^(?:\[([^\]]+)\]\s+)?startup task (completed|failed|stopped)(?::\s*(.+))?$/.exec(line);
        if (endMatch) {
          if (endMatch[1]) {
            const parsedEnd = Date.parse(endMatch[1]);
            if (Number.isFinite(parsedEnd)) endedAtMs = parsedEnd;
          }
          status = endMatch[2] as BackgroundTaskStatus;
          if (endMatch[3]?.trim()) {
            resultSummary = endMatch[3].trim();
          }
          break;
        }
      }

      if (endedAtMs < startedAtMs) endedAtMs = startedAtMs;

      return {
        id,
        taskId,
        kind,
        status,
        label: label ?? (kind === "startup" ? "asset-intel-scan" : id),
        command:
          kind === "startup"
            ? "startup: asset_fingerprint + nuclei + vollection"
            : "(已归档后台任务日志)",
        pid: null,
        alive: false,
        exitCode: status === "completed" ? 0 : status === "failed" ? 1 : null,
        signal: null,
        logPath,
        ...(resultSummary ? { resultSummary } : {}),
        startedAtMs,
        endedAtMs,
      };
    } catch {
      return null;
    }
  }

  private discoverDiskSummaries(
    taskId: string,
    existingIds: ReadonlySet<string>,
  ): TrackedProcess["summary"][] {
    const logDir = this.resolveLogDir?.(taskId);
    if (!logDir || !existsSync(logDir)) return [];
    let entries: string[];
    try {
      entries = readdirSync(logDir);
    } catch {
      return [];
    }
    const recovered: TrackedProcess["summary"][] = [];
    for (const file of entries) {
      const m = SAFE_BG_LOG_FILE_RE.exec(file);
      if (!m) continue;
      const id = m[1]!;
      if (existingIds.has(id)) continue;
      const summary = this.recoverLogSummaryFromDisk(taskId, id);
      if (summary) recovered.push(summary);
    }
    recovered.sort((a, b) => b.startedAtMs - a.startedAtMs);
    return recovered.slice(0, MAX_HISTORY_PER_TASK);
  }

  async start(params: {
    taskId: string;
    command: string;
    cwd: string;
    sandbox: SubagentSandboxOptions;
    label?: string;
    outputPath?: string;
    kind?: BackgroundTaskKind;
    createdByAgentKey?: string;
    possibilityId?: string | null;
    onCompleted?: (summary: BackgroundProcessSummary) => void;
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

    const kind: BackgroundTaskKind = params.kind ?? "agent";
    if (kind === "agent") {
      const aliveAgentCount = [...taskMap.values()].filter(
        (p) => p.summary.alive && p.summary.kind === "agent",
      ).length;
      if (aliveAgentCount >= this.maxPerTask) {
        return {
          ok: false,
          error: `当前任务后台异步任务数已达上限 (${aliveAgentCount}/${this.maxPerTask})，请先用 action="stop" 关闭不再使用的任务`,
        };
      }
    }

    let wrappedCommand: string;
    try {
      const layer = resolveActiveIsolationLayer(params.sandbox);
      let containerName: string | undefined;
      if (layer === "docker") {
        if (!params.sandbox.docker) {
          throw new Error("Docker 沙盒模式未绑定容器管理器。");
        }
        containerName = await params.sandbox.docker.ensureContainer();
      }
      wrappedCommand = wrapSandboxedShellCommand(
        command,
        params.cwd,
        params.sandbox,
        layer,
        ...(containerName ? [{ containerName }] : []),
      ).wrappedCommand;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const id = newId(kind === "startup" ? "startup" : "bg");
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

    const { completionPromise, resolveCompletion } = createDeferredCompletion();
    const summary: TrackedProcess["summary"] = {
      id,
      taskId: params.taskId,
      kind,
      status: "running",
      ...(params.label?.trim() ? { label: params.label.trim() } : {}),
      command,
      pid: child.pid ?? null,
      alive: true,
      exitCode: null,
      signal: null,
      logPath,
      ...(params.outputPath?.trim() ? { outputPath: params.outputPath.trim() } : {}),
      ...(params.createdByAgentKey ? { createdByAgentKey: params.createdByAgentKey } : {}),
      ...(params.possibilityId !== undefined ? { possibilityId: params.possibilityId } : {}),
      startedAtMs: Date.now(),
    };
    const tracked: TrackedProcess = {
      summary,
      child,
      completionPromise,
      resolveCompletion,
    };
    taskMap.set(id, tracked);
    this.persist(summary);
    this.pruneHistoryIfNeeded(params.taskId, taskMap);

    let finalized = false;
    const finalize = (nextStatus: BackgroundTaskStatus, code: number | null, sig: string | null) => {
      if (finalized) return;
      finalized = true;
      if (summary.alive) {
        summary.alive = false;
        summary.status = nextStatus;
        summary.exitCode = code;
        summary.signal = sig;
        summary.endedAtMs = Date.now();
        // Persist after the terminal fields are set, or the durable row records
        // a finished task with no exit code and no end time.
        this.persist(summary);
      }
      resolveCompletion();
      if (nextStatus !== "stopped") {
        params.onCompleted?.(snapshotSummary(summary));
      }
    };

    child.once("exit", (code, sig) => {
      finalize(summary.status === "stopped" ? "stopped" : code === 0 ? "completed" : "failed", code, sig);
    });
    child.once("error", () => {
      finalize(summary.status === "stopped" ? "stopped" : "failed", null, null);
    });

    // Give immediate startup failures (syntax error, address in use) a brief
    // tick to surface before returning status to the agent.
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 150);
      t.unref?.();
    });

    return {
      ok: true,
      summary: snapshotSummary(summary),
      tail: readLogTail(logPath, 20),
    };
  }

  /**
   * Launch an asynchronous in-process startup task (e.g. initial asset probing,
   * Nuclei CVE scan, Vollection lookup) tied to `taskId` so Round 1 planning
   * starts without blocking.
   */
  startStartupTask(params: {
    taskId: string;
    label: string;
    commandDescription?: string;
    logDir: string;
    dedupKey?: string;
    externalSignal?: AbortSignal;
    onCompleted?: (summary: BackgroundProcessSummary) => void;
    run: (ctx: {
      signal: AbortSignal;
      log: (line: string) => void;
      setSummary: (text: string) => void;
    }) => Promise<string | void>;
  }): BackgroundProcessSummary {
    let taskMap = this.processesByTask.get(params.taskId);
    if (!taskMap) {
      taskMap = new Map();
      this.processesByTask.set(params.taskId, taskMap);
    }

    if (params.dedupKey) {
      for (const existing of taskMap.values()) {
        if (existing.dedupKey === params.dedupKey && existing.summary.alive) {
          return snapshotSummary(existing.summary);
        }
      }
    }

    const id = newId("startup");
    mkdirSync(params.logDir, { recursive: true });
    const logPath = join(params.logDir, `${id}.log`);
    const writeLog = (line: string): void => {
      try {
        appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, "utf-8");
      } catch {
        // Non-fatal log write failure.
      }
    };

    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(params.externalSignal?.reason);
    };
    if (params.externalSignal) {
      if (params.externalSignal.aborted) {
        controller.abort(params.externalSignal.reason);
      } else {
        params.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const { completionPromise, resolveCompletion } = createDeferredCompletion();
    const summary: TrackedProcess["summary"] = {
      id,
      taskId: params.taskId,
      kind: "startup",
      status: "running",
      label: params.label,
      command: params.commandDescription ?? params.label,
      pid: null,
      alive: true,
      exitCode: null,
      signal: null,
      logPath,
      startedAtMs: Date.now(),
    };

    const tracked: TrackedProcess = {
      summary,
      abortController: controller,
      ...(params.dedupKey ? { dedupKey: params.dedupKey } : {}),
      completionPromise,
      resolveCompletion,
    };
    taskMap.set(id, tracked);
    this.pruneHistoryIfNeeded(params.taskId, taskMap);
    writeLog(`startup task started: ${params.label}`);

    void (async () => {
      try {
        const ret = await params.run({
          signal: controller.signal,
          log: writeLog,
          setSummary: (text) => {
            if (text.trim()) summary.resultSummary = text.trim();
          },
        });
        if (typeof ret === "string" && ret.trim()) {
          summary.resultSummary = ret.trim();
        }
        if (summary.alive) {
          summary.alive = false;
          summary.status = controller.signal.aborted ? "stopped" : "completed";
          this.persist(summary);
          summary.exitCode = controller.signal.aborted ? null : 0;
          summary.endedAtMs = Date.now();
          writeLog(
            `startup task ${summary.status}${summary.resultSummary ? `: ${summary.resultSummary}` : ""}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (summary.alive) {
          summary.alive = false;
          summary.status = controller.signal.aborted ? "stopped" : "failed";
          this.persist(summary);
          summary.exitCode = controller.signal.aborted ? null : 1;
          summary.endedAtMs = Date.now();
          if (!summary.resultSummary && msg) {
            summary.resultSummary = msg.slice(0, 300);
          }
          writeLog(`startup task ${summary.status}: ${msg}`);
        }
      } finally {
        if (params.externalSignal) {
          params.externalSignal.removeEventListener("abort", onExternalAbort);
        }
        resolveCompletion();
        if (summary.status !== "stopped") {
          params.onCompleted?.(snapshotSummary(summary));
        }
      }
    })();

    return snapshotSummary(summary);
  }

  private resolveSummary(taskId: string, id: string): TrackedProcess["summary"] | null {
    const active = this.processesByTask.get(taskId)?.get(id);
    if (active) return active.summary;
    const archived = this.archivedSummaryByTask.get(taskId)?.get(id);
    if (archived) return archived;
    return this.recoverLogSummaryFromDisk(taskId, id);
  }

  status(taskId: string, id?: string): BackgroundProcessSummary[] {
    if (id) {
      const found = this.resolveSummary(taskId, id);
      return found ? [snapshotSummary(found)] : [];
    }
    const taskMap = this.processesByTask.get(taskId);
    const byId = new Map<string, TrackedProcess["summary"]>();
    if (taskMap) {
      for (const tracked of taskMap.values()) {
        byId.set(tracked.summary.id, tracked.summary);
      }
    }
    const archived = this.archivedSummaryByTask.get(taskId);
    if (archived) {
      for (const summary of archived.values()) {
        if (!byId.has(summary.id)) {
          byId.set(summary.id, summary);
        }
      }
    }
    if (byId.size === 0) {
      for (const recovered of this.discoverDiskSummaries(taskId, new Set())) {
        byId.set(recovered.id, recovered);
      }
    }
    return [...byId.values()].map((summary) => snapshotSummary(summary));
  }

  /** Return all running, finished, and archived background task intervals for cost accounting. */
  listCostRecords(taskId: string): BackgroundTaskCostRecord[] {
    const byId = new Map<string, BackgroundTaskCostRecord>();
    for (const archived of this.archivedCostByTask.get(taskId) ?? []) {
      byId.set(archived.id, { ...archived });
    }
    for (const tracked of this.processesByTask.get(taskId)?.values() ?? []) {
      byId.set(tracked.summary.id, {
        id: tracked.summary.id,
        kind: tracked.summary.kind,
        ...(tracked.summary.possibilityId !== undefined
          ? { possibilityId: tracked.summary.possibilityId }
          : {}),
        ...(tracked.summary.createdByAgentKey
          ? { createdByAgentKey: tracked.summary.createdByAgentKey }
          : {}),
        startedAtMs: tracked.summary.startedAtMs,
        ...(tracked.summary.endedAtMs !== undefined
          ? { endedAtMs: tracked.summary.endedAtMs }
          : {}),
      });
    }
    return Array.from(byId.values());
  }

  logs(
    taskId: string,
    id: string,
    tailLines = DEFAULT_TAIL_LINES,
  ):
    | { ok: true; summary: BackgroundProcessSummary; content: string }
    | { ok: false; error: string } {
    const found = this.resolveSummary(taskId, id);
    if (!found) {
      return { ok: false, error: `未找到后台任务 ${id}` };
    }
    return {
      ok: true,
      summary: snapshotSummary(found),
      content: readLogTail(found.logPath, tailLines),
    };
  }

  async waitMs(
    taskId: string,
    id: string,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const found = this.processesByTask.get(taskId)?.get(id);
    if (!found || !found.summary.alive) return;
    const clampedMs = Math.max(0, maxWaitMs);
    if (clampedMs === 0) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, clampedMs);
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener("abort", finish, { once: true });
      }
      void found.completionPromise.then(finish);
    });
  }

  async wait(
    taskId: string,
    id: string,
    timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; completed: boolean; summary: BackgroundProcessSummary; tail: string }
    | { ok: false; error: string }
  > {
    const found = this.processesByTask.get(taskId)?.get(id);
    if (!found) {
      return { ok: false, error: `未找到后台任务 ${id}` };
    }
    if (found.summary.alive) {
      const clampedMs = Math.round(
        Math.min(MAX_WAIT_TIMEOUT_SEC, Math.max(1, timeoutSec)) * 1000,
      );
      await this.waitMs(taskId, id, clampedMs, signal);
    }
    return {
      ok: true,
      completed: !found.summary.alive,
      summary: snapshotSummary(found.summary),
      tail: readLogTail(found.summary.logPath, 40),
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
      return { ok: false, error: `未找到后台任务 ${id}` };
    }
    const wasAlive = found.summary.alive;
    if (wasAlive) {
      found.summary.status = "stopped";
      found.summary.alive = false;
      found.summary.endedAtMs = Date.now();
      this.persist(found.summary);
      if (found.summary.kind === "startup") {
        try {
          appendFileSync(
            found.summary.logPath,
            `[${new Date(found.summary.endedAtMs).toISOString()}] startup task stopped\n`,
            "utf-8",
          );
        } catch {
          // Non-fatal log write failure.
        }
      }
      if (found.child) {
        terminateProcessGroup(found.child);
        delete found.child;
      }
      found.abortController?.abort("background_task_stopped");
      delete found.abortController;
      found.resolveCompletion();
    }
    return { ok: true, summary: snapshotSummary(found.summary), wasAlive };
  }

  /**
   * Soft-interrupt every live background task of a Task.
   *
   * Each process is sent SIGTERM and given `graceMs` to print its progress
   * line before SIGKILL. Returns immediately; the kills land on timers.
   */
  stopAllForTask(taskId: string, graceMs: number = DEFAULT_SOFT_STOP_GRACE_MS): number {
    const taskMap = this.processesByTask.get(taskId);
    if (!taskMap) return 0;
    let stopped = 0;
    for (const tracked of taskMap.values()) {
      if (tracked.summary.alive) {
        tracked.summary.status = "stopped";
        tracked.summary.alive = false;
        tracked.summary.endedAtMs = Date.now();
        this.persist(tracked.summary);
        if (tracked.summary.kind === "startup") {
          try {
            appendFileSync(
              tracked.summary.logPath,
              `[${new Date(tracked.summary.endedAtMs).toISOString()}] startup task stopped\n`,
              "utf-8",
            );
          } catch {
            // Non-fatal log write failure.
          }
        }
        if (tracked.child) {
          terminateProcessGroup(tracked.child, graceMs);
          delete tracked.child;
        }
        tracked.abortController?.abort("task_stopped");
        delete tracked.abortController;
        tracked.resolveCompletion();
        stopped += 1;
      }
      this.archiveCostRecord(tracked.summary);
      this.archiveSummaryRecord(tracked.summary);
    }
    this.pruneHistoryIfNeeded(taskId, taskMap);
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
    Type.Literal("wait"),
    Type.Literal("stop"),
  ]),
  command: Type.Optional(
    Type.String({
      description:
        "action='start' 时要挂起（nohup 风格跨 Agent 运行）的沙箱长耗时命令（仅限 ffuf/nuclei/hydra/john 等耗时扫描或中继隧道；短平快请求请直接用 bash）。",
    }),
  ),
  label: Type.Optional(
    Type.String({
      description: "可选简短标签（如 `ffuf-api-fuzz`、`ssh-relay-22222`），便于 Planner 与其他 Agent 识别。",
    }),
  ),
  outputPath: Type.Optional(
    Type.String({
      description: "可选输出产物路径（如 `./artifacts/ffuf.json`），便于后续 Agent 直接读取结果。",
    }),
  ),
  id: Type.Optional(
    Type.String({
      description: "后台任务 ID（logs/wait/stop 必填，status 可选）。",
    }),
  ),
  tailLines: Type.Optional(
    Type.Number({
      description: "action='logs' 时读取末尾行数（默认 60）。",
    }),
  ),
  timeoutSec: Type.Optional(
    Type.Number({
      description: "action='wait' 时最多阻塞等待的秒数（默认 15，上限 45；超时后不强杀任务，直接返回当前状态）。",
    }),
  ),
});

/**
 * Create the `background_process` Pi tool for launching and inspecting Task-scoped
 * cross-Agent asynchronous tasks (`fuzz` / scans / relays / startup intel).
 */
export function createBackgroundProcessTool(options: {
  manager: TaskBackgroundProcessManager;
  taskId: string;
  cwd: string;
  sandbox: SubagentSandboxOptions;
  agentKey?: string;
  possibilityId?: string | null;
  onCompleted?: (summary: BackgroundProcessSummary) => void;
}): ToolDefinition<typeof backgroundProcessSchema> {
  return {
    name: "background_process",
    label: "Background Task / Process",
    description:
      "启动或管理跨 Agent 持久化后台任务（相当于 nohup 挂起，支持启动 startup/agent 任务状态查看与结果追踪）。仅将长耗时操作（如 ffuf fuzz、nuclei 扫描、hydra/john 爆破、或长驻隧道/中继）放入此处；短命令直接用 bash。挂起后勿死等，继续推进其他探测或提交阶段结论，后续 Agent 与 Planner 会自动继承状态与产物。",
    parameters: backgroundProcessSchema,
    async execute(_toolCallId, params, signal) {
      if (options.sandbox.shouldStopExploring?.()) {
        const stopText =
          options.sandbox.stopExploringReason?.()?.trim() ||
          "全部 Goal 已达成，请立即停止启动后台任务并输出最终 JSON 总结。";
        return {
          content: [
            {
              type: "text" as const,
              text: stopText,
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
          kind: "agent",
          ...(params.label ? { label: params.label } : {}),
          ...(params.outputPath ? { outputPath: params.outputPath } : {}),
          ...(options.agentKey ? { createdByAgentKey: options.agentKey } : {}),
          ...(options.possibilityId !== undefined ? { possibilityId: options.possibilityId } : {}),
          ...(options.onCompleted ? { onCompleted: options.onCompleted } : {}),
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

      if (params.action === "wait") {
        if (!params.id) {
          return {
            content: [{ type: "text" as const, text: 'action="wait" 必须提供 id' }],
            details: undefined,
            isError: true,
          };
        }
        const waited = await options.manager.wait(
          options.taskId,
          params.id,
          typeof params.timeoutSec === "number" ? params.timeoutSec : DEFAULT_WAIT_TIMEOUT_SEC,
          signal,
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(waited, null, 2) }],
          details: waited,
          ...(waited.ok ? {} : { isError: true }),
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
