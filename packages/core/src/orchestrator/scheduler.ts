import { now } from "../ids.ts";
import type { GraphService } from "../graph/graph-service.ts";
import { buildTaskSoftBudgetResetMeta } from "../plugins/auto-hint.ts";
import { isPlatformRunFinishedError } from "../plugins/sync.ts";
import { tripTargetCircuitBreaker } from "../plugins/target-circuit-breaker.ts";
import type { PlatformProvider } from "../plugins/types.ts";
import type { Repositories, StoredQueueEntry } from "../repositories/interfaces.ts";
import { parseDifficultyLabelRank } from "./dynamic-budget.ts";
import { estimateTaskScheduleCost, type TaskScheduleTier } from "./task-schedule-cost.ts";
import type {
  Asset,
  RuntimeSettings,
  SchedulePolicy,
  SchedulerState,
  Task,
  TaskMeta,
  TaskQueueEntry,
  TaskStatus,
} from "../types.ts";

/**
 * Controls which platform instances a reconciliation pass may release.
 */
export interface RemoteContainerReconcileOptions {
  /**
   * Task IDs whose platform container is an idle reservation that may be
   * released even though the Task is not terminal.
   *
   * The scheduler only fills this in while the platform is saturated and other
   * remote Tasks are waiting for a slot; the runtime additionally verifies
   * that each named Task is neither running nor preparing.
   */
  reclaimQueuedTaskIds?: readonly string[];
}

export interface TaskSchedulerOptions {
  graph: GraphService;
  repos: Repositories;
  getSettings: () => RuntimeSettings;
  getPlatformProvider?: (kind: string) => PlatformProvider | undefined;
  canDispatch?: () => boolean;
  isTaskRunning: (taskId: string) => boolean;
  listRunningTaskIds: () => string[];
  prepareTask?: (taskId: string, requiresRemote: boolean, signal?: AbortSignal) => Promise<void>;
  /** Called after a remote `prepareTask` attempt fails transiently to reclaim any half-started container. */
  onFailedRemotePrepare?: (taskId: string) => void | Promise<void>;
  /** Called if a task finished `prepareTask` after the scheduler was disposed. */
  onDisposedLaunch?: (taskId: string) => void | Promise<void>;
  startTask: (taskId: string) => void;
  onStateChange?: (state: SchedulerState) => void;
  onLog?: (
    level: "info" | "warn" | "error",
    message: string,
    context?: { taskId?: string; projectId?: string },
  ) => void;
  /** Backoff before retrying remote launch after platform capacity saturation (default 30s). */
  remoteCapacityRetryMs?: number;
  /**
   * Called when remote capacity is saturated, to close challenge instances that
   * the platform still holds open for Tasks that are already terminal locally.
   *
   * `options.reclaimQueuedTaskIds` additionally names the queued Tasks whose
   * idle platform reservations may be released to unblock the waiters.
   * Returns the number of instances actually closed (0 = nothing to reclaim).
   */
  reconcileRemoteContainers?: (options?: RemoteContainerReconcileOptions) => Promise<number>;
  /** Brief global cooldown before launching another remote task after a transient prepare error (default 10s). */
  remotePrepareCooldownMs?: number;
  /** Cooldown (ms) before re-dispatching a task deferred due to LLM retry exhaustion (default 30s). */
  llmRetryBackoffMs?: number;
  /** Maximum cooldown (ms) for exponential LLM retry backoff on a single task (default 60s). */
  llmMaxRetryBackoffMs?: number;
  /** Global scheduler cooldown (ms) when provider quota/billing limit is exhausted (default 60s). */
  llmQuotaCooldownMs?: number;
  /** Called when new tasks enter the queue or scheduler limits change so running tasks can re-check soft budgets. */
  onQueuePressureChanged?: () => void;
}

export interface EnqueueTasksResult {
  added: TaskQueueEntry[];
  skipped: Array<{ taskId: string; reason: string }>;
  state: SchedulerState;
}

export interface RemoveTasksResult {
  removedCount: number;
  state: SchedulerState;
}

function isRemoteAsset(asset: Asset): boolean {
  if (typeof asset.meta["container_status"] === "string") {
    return true;
  }
  return asset.kind === "host" || asset.kind === "url" || asset.kind === "service";
}

/**
 * Classify whether running a Task requires a remote environment / container.
 * Explicit `task.meta.requiresContainer` always wins; otherwise falls back to
 * platform container capability or remote-type assets linked to the task.
 */
export function classifyRemoteTask(
  task: Task,
  graph: GraphService,
  getPlatformProvider?: (kind: string) => PlatformProvider | undefined,
): boolean {
  if (typeof task.meta?.requiresContainer === "boolean") {
    return task.meta.requiresContainer;
  }

  const project = graph.getProject(task.projectId);
  const platformKind = project?.settings.platform?.kind;
  if (task.externalId && platformKind) {
    const provider = getPlatformProvider?.(platformKind);
    if (provider?.supportsContainer) {
      return true;
    }
  }

  const assets = graph.listTaskAssets(task.id);
  if (assets.length === 0) {
    return false;
  }
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  for (const fact of graph.listFacts(task.id)) {
    if (!fact.assetId) continue;
    const asset = assetById.get(fact.assetId);
    if (asset && isRemoteAsset(asset)) {
      return true;
    }
  }

  if (task.externalId) {
    for (const asset of assets) {
      if (asset.meta["unique_code"] === task.externalId && isRemoteAsset(asset)) {
        return true;
      }
    }
  }

  return false;
}

function difficultyValue(meta: TaskMeta | undefined, unknownRank: number): number {
  if (typeof meta?.level === "number" && Number.isFinite(meta.level)) {
    return meta.level;
  }
  return parseDifficultyLabelRank(meta?.difficulty) ?? unknownRank;
}

/**
 * Order queued candidates according to the active `SchedulePolicy`.
 * Defaults to strict FIFO (`position` ascending) while honoring solve-count
 * and difficulty comparators when selected.
 */
function advanceTaskScheduleRound(
  graph: TaskSchedulerOptions["graph"],
  requeueCounts: Map<string, number>,
  task: Pick<Task, "id" | "meta">,
): number {
  const latestMeta =
    typeof graph.getTask === "function" ? graph.getTask(task.id)?.meta : task.meta;
  const currentRound = Math.max(
    latestMeta?.scheduleRound ?? task.meta?.scheduleRound ?? 0,
    requeueCounts.get(task.id) ?? 0,
  );
  const nextRound = currentRound + 1;
  requeueCounts.set(task.id, nextRound);
  if (typeof graph.updateTaskMeta === "function") {
    graph.updateTaskMeta(task.id, { scheduleRound: nextRound });
  }
  return nextRound;
}

export function sortQueuedEntries<
  T extends {
    position: number;
    meta?: TaskMeta;
    requeueCount?: number;
    scheduleCost?: number;
    scheduleTier?: TaskScheduleTier;
    progressScore?: number;
  },
>(items: readonly T[], policy: SchedulePolicy): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    const restingA = Boolean(a.meta?.resting);
    const restingB = Boolean(b.meta?.resting);
    if (restingA !== restingB) {
      return restingA ? 1 : -1;
    }

    const wakePriorityA = Boolean(a.meta?.restingWakePriority);
    const wakePriorityB = Boolean(b.meta?.restingWakePriority);
    if (wakePriorityA !== wakePriorityB) {
      return wakePriorityA ? 1 : -1;
    }
    if (wakePriorityA && wakePriorityB) {
      const rawRa = Math.max(a.requeueCount ?? 0, a.meta?.scheduleRound ?? 0);
      const rawRb = Math.max(b.requeueCount ?? 0, b.meta?.scheduleRound ?? 0);
      const sinceWakeA = rawRa - Math.max(0, Math.floor(a.meta?.restingAnchorRound ?? 0));
      const sinceWakeB = rawRb - Math.max(0, Math.floor(b.meta?.restingAnchorRound ?? 0));
      if (sinceWakeA !== sinceWakeB) return sinceWakeA - sinceWakeB;
      const pa = typeof a.progressScore === "number" ? a.progressScore : 0;
      const pb = typeof b.progressScore === "number" ? b.progressScore : 0;
      if (Math.abs(pb - pa) > 1e-6) return pb - pa;
    }

    if (policy !== "fifo") {
      const rawRa = Math.max(a.requeueCount ?? 0, a.meta?.scheduleRound ?? 0);
      const rawRb = Math.max(b.requeueCount ?? 0, b.meta?.scheduleRound ?? 0);
      const effectiveRound = (rawR: number, tier?: TaskScheduleTier): number => {
        if (policy !== "adaptive_cost" || rawR < 1) return rawR;
        if (tier === "harvest") return Math.max(1, rawR - 1);
        if (tier === "stalled") return rawR + 1;
        return rawR;
      };
      const ra = effectiveRound(rawRa, a.scheduleTier);
      const rb = effectiveRound(rawRb, b.scheduleTier);
      if (ra !== rb) return ra - rb;
    }
    if (policy === "adaptive_cost") {
      const ca = typeof (a as { scheduleCost?: number }).scheduleCost === "number"
        ? (a as { scheduleCost: number }).scheduleCost
        : Number.MAX_SAFE_INTEGER;
      const cb = typeof (b as { scheduleCost?: number }).scheduleCost === "number"
        ? (b as { scheduleCost: number }).scheduleCost
        : Number.MAX_SAFE_INTEGER;
      if (Math.abs(ca - cb) > 1e-6) return ca - cb;
    } else if (policy === "solves_desc") {
      const sa = typeof a.meta?.solveCount === "number" ? a.meta.solveCount : -1;
      const sb = typeof b.meta?.solveCount === "number" ? b.meta.solveCount : -1;
      if (sa !== sb) return sb - sa;
    } else if (policy === "solves_asc") {
      const sa =
        typeof a.meta?.solveCount === "number" ? a.meta.solveCount : Number.MAX_SAFE_INTEGER;
      const sb =
        typeof b.meta?.solveCount === "number" ? b.meta.solveCount : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
    } else if (policy === "difficulty_asc") {
      const da = difficultyValue(a.meta, Number.MAX_SAFE_INTEGER);
      const db = difficultyValue(b.meta, Number.MAX_SAFE_INTEGER);
      if (da !== db) return da - db;
      const sa = typeof a.meta?.score === "number" ? a.meta.score : Number.MAX_SAFE_INTEGER;
      const sb = typeof b.meta?.score === "number" ? b.meta.score : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
    } else if (policy === "difficulty_desc") {
      const da = difficultyValue(a.meta, -1);
      const db = difficultyValue(b.meta, -1);
      if (da !== db) return db - da;
      const sa = typeof a.meta?.score === "number" ? a.meta.score : -1;
      const sb = typeof b.meta?.score === "number" ? b.meta.score : -1;
      if (sa !== sb) return sb - sa;
    }
    return a.position - b.position;
  });
  return copy;
}

export function isRunnableTaskStatus(status: TaskStatus): boolean {
  return status === "pending" || status === "active";
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "stopped" || status === "completed" || status === "finished";
}

/**
 * Detect upstream platform errors indicating temporary container/instance slot
 * saturation so the scheduler can pause and preserve the queue instead of dropping tasks.
 */
export function isContainerCapacityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /max\s+(?:active\s+)?(?:challenge\s+)?(?:instances|containers?)\s+reached/i.test(message) ||
    /(?:active|concurrent)\s+(?:challenge|container|instance)s?\s+(?:limit|reached)/i.test(
      message,
    ) ||
    /(?:too\s+many|limit\s+exceeded|capacity|quota).{0,40}(?:container|instance)/i.test(message) ||
    /请先关闭.*(?:容器|实例|题目)|(?:容器|实例).*(?:上限|已满|最多|关闭中|正在关闭)|最多同时|同时只能|stop_pending/i.test(
      message,
    ) ||
    /\b429\b|too many requests|rate\s*limit/i.test(message)
  );
}

/**
 * Detect temporary platform/network errors during `prepareTask` (e.g. 5xx,
 * request timeouts, socket drops, or transient `resource_unavailable` errors)
 * so the task is deferred to the queue tail for retry rather than dropped.
 */
export function isRetryablePrepareError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  if (
    /not\s+found|challenge_not_found|task_not_found|does\s+not\s+exist|missing\s+permanently|\b404\b/i.test(
      message,
    )
  ) {
    return false;
  }
  const obj = typeof error === "object" ? (error as { retryable?: unknown; status?: unknown; name?: unknown }) : undefined;
  if (obj?.retryable === true) return true;
  if (typeof obj?.status === "number" && (obj.status >= 500 || obj.status === 429 || obj.status === 408)) {
    return true;
  }
  if (obj?.name === "TimeoutError" || obj?.name === "AbortError") {
    return true;
  }
  return /timed?\s*out|请求超时|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|resource_unavailable|temporar|unavailable|\b(?:500|502|503|504)\b/i.test(
    message,
  );
}

/**
 * Queue-driven background Task scheduler enforcing global, remote-container,
 * local-task, and per-project container concurrency limits.
 */
export class TaskScheduler {
  private readonly options: TaskSchedulerOptions;
  private readonly preparing = new Map<string, { projectId: string; requiresRemote: boolean }>();
  private readonly preparingControllers = new Map<string, AbortController>();
  private readonly closingRemote = new Map<string, { projectId: string }>();
  private readonly inFlightLaunches = new Set<Promise<void>>();
  private readonly inFlightByTask = new Map<string, { projectId: string; promise: Promise<void> }>();
  private readonly llmDeferredUntil = new Map<string, number>();
  private readonly llmDeferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly llmDeferralCounts = new Map<string, number>();
  private readonly requeueCounts = new Map<string, number>();
  private llmQuotaPausedUntil: number | null = null;
  private llmQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteCapacityPaused = false;
  private remoteCapacityPauses = 0;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private remotePreparePaused = false;
  private reconciling = false;
  private pendingCapacityResume = false;
  private remotePrepareTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private inPump = false;
  private pumpRequested = false;

  constructor(options: TaskSchedulerOptions) {
    this.options = options;
  }

  /** Stop any pending background backoff timers and prevent further dispatches. */
  dispose(): void {
    this.disposed = true;
    for (const controller of this.preparingControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort("scheduler_disposed");
      }
    }
    this.clearRemoteRetryTimer();
    this.clearRemotePreparePause();
    this.clearAllLlmDeferrals();
    this.clearLlmQuotaPause();
  }

  /** Wait for any in-flight `prepareTask` launches to finish cleanly. */
  async waitForIdle(): Promise<void> {
    if (this.inFlightLaunches.size === 0) return;
    await Promise.allSettled(Array.from(this.inFlightLaunches));
  }

  /** Whether `taskId` is currently inside `prepareTask` pre-launch initialization. */
  isPreparingTask(taskId: string): boolean {
    return this.preparing.has(taskId);
  }

  /** List task IDs currently in `prepareTask` (optionally scoped to `projectId`). */
  listPreparingTaskIds(projectId?: string): string[] {
    if (!projectId) return Array.from(this.preparing.keys());
    const ids: string[] = [];
    for (const [taskId, info] of this.preparing) {
      if (info.projectId === projectId) ids.push(taskId);
    }
    return ids;
  }

  /** Signal in-flight `prepareTask` calls to abort without waiting on remote API timeouts. */
  abortPreparing(taskIds: readonly string[], reason = "task_stopped"): void {
    for (const taskId of taskIds) {
      const controller = this.preparingControllers.get(taskId);
      if (controller && !controller.signal.aborted) {
        controller.abort(reason);
      }
    }
  }

  /** Abort all in-flight `prepareTask` calls owned by `projectId`. */
  abortPreparingForProject(projectId: string, reason = "project_stopped"): string[] {
    const ids = this.listPreparingTaskIds(projectId);
    this.abortPreparing(ids, reason);
    return ids;
  }

  /** Wait briefly for any in-flight `launchTask` promises of `projectId` to settle. */
  async waitForProjectIdle(projectId: string, timeoutMs = 5_000): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const entry of this.inFlightByTask.values()) {
      if (entry.projectId === projectId) pending.push(entry.promise);
    }
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Record that a task's remote container is currently closing so pump waits for release. */
  markContainerClosing(taskId: string, projectId: string): void {
    this.closingRemote.set(taskId, { projectId });
  }

  /** Clear in-flight closing mark for `taskId`, optionally clearing capacity pause and pumping. */
  notifyContainerReleased(taskId?: string, released = true): void {
    if (taskId) {
      this.closingRemote.delete(taskId);
    }
    if (released) {
      this.clearRemoteCapacityPause();
    }
    this.pump();
  }

  private clearRemoteRetryTimer(): void {
    if (this.remoteRetryTimer !== null) {
      clearTimeout(this.remoteRetryTimer);
      this.remoteRetryTimer = null;
    }
  }

  private clearRemoteCapacityPause(): void {
    this.remoteCapacityPaused = false;
    this.pendingCapacityResume = false;
    this.clearRemoteRetryTimer();
  }

  private pauseRemoteForCapacity(): void {
    this.remoteCapacityPaused = true;
    this.remoteCapacityPauses += 1;
    if (this.disposed || this.remoteRetryTimer !== null) return;
    // Escalate the retry interval: a saturated platform is usually a leaked
    // orphan instance, not a short burst. Retrying every 30s forever only floods
    // the log without making progress.
    const baseDelayMs = this.options.remoteCapacityRetryMs ?? 30_000;
    const delayMs = Math.min(baseDelayMs * this.remoteCapacityPauses, 300_000);
    const timer = setTimeout(() => {
      this.remoteRetryTimer = null;
      if (this.disposed) return;
      if (this.options.reconcileRemoteContainers) {
        // Wait for async container reclamation before clearing capacity pause
        // and pumping, otherwise pump() races ahead into an exhausted platform.
        this.pendingCapacityResume = true;
        this.reclaimOrphanedRemoteContainers();
        this.emitState();
        return;
      }
      this.remoteCapacityPaused = false;
      this.pump();
      this.emitState();
    }, delayMs);
    timer.unref?.();
    this.remoteRetryTimer = timer;
  }

  /**
   * Collect the queued remote Tasks whose platform instance is an idle
   * reservation rather than an in-use container.
   *
   * A container held by a Task that is neither running nor preparing is not
   * doing any work — it only occupies one of the platform's few slots. When the
   * platform reports its capacity as exhausted and other remote Tasks are
   * waiting, those reservations are exactly what starves the queue.
   *
   * Returns an empty list unless the platform is saturated, so a normal
   * reconciliation never takes a container away from a Task that is about to
   * use it.
   */
  private collectIdleRemoteContainerHolders(): string[] {
    // Capacity pressure is the precondition for releasing a reservation.
    if (!this.remoteCapacityPaused) return [];

    const waiting: string[] = [];
    for (const entry of this.options.repos.schedulerQueue.list()) {
      if (entry.status !== "queued") continue;
      const task = this.options.graph.getTask(entry.taskId);
      if (!task || !isRunnableTaskStatus(task.status)) continue;
      if (this.options.isTaskRunning(entry.taskId) || this.preparing.has(entry.taskId)) continue;
      if (!classifyRemoteTask(task, this.options.graph, this.options.getPlatformProvider)) continue;
      waiting.push(entry.taskId);
    }

    // Releasing the only waiting Task's instance would just force that Task to
    // start over; it only helps when another remote Task is waiting for the slot.
    if (waiting.length < 2) return [];
    return waiting;
  }

  /**
   * Ask the runtime to close platform instances still held open for Tasks that
   * are already terminal locally. Without this the remote queue deadlocks: the
   * platform reports `max active challenge instances reached` while every
   * locally-visible Task looks finished.
   */
  private reclaimOrphanedRemoteContainers(): void {
    const reconcile = this.options.reconcileRemoteContainers;
    if (!reconcile || this.disposed || this.reconciling) return;
    this.reconciling = true;
    const reclaimQueuedTaskIds = this.collectIdleRemoteContainerHolders();
    void reconcile({ reclaimQueuedTaskIds })
      .then((closed) => {
        if (closed > 0) {
          this.remoteCapacityPauses = 0;
          this.options.onLog?.(
            "info",
            `已回收 ${closed} 个平台残留容器实例（本地任务均已终结或处于排队待发），恢复远程派发`,
          );
        }
      })
      .catch((err) => {
        this.options.onLog?.(
          "warn",
          `回收平台残留容器实例失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        this.reconciling = false;
        if (!this.disposed) {
          if (this.pendingCapacityResume) {
            this.pendingCapacityResume = false;
            this.remoteCapacityPaused = false;
          }
          this.pump();
          this.emitState();
        }
      });
  }

  private clearRemotePrepareTimer(): void {
    if (this.remotePrepareTimer !== null) {
      clearTimeout(this.remotePrepareTimer);
      this.remotePrepareTimer = null;
    }
  }

  private clearRemotePreparePause(): void {
    this.remotePreparePaused = false;
    this.clearRemotePrepareTimer();
  }

  private pauseRemoteForPrepareFailure(): void {
    const delayMs = Math.max(0, this.options.remotePrepareCooldownMs ?? 10_000);
    if (this.disposed || delayMs <= 0) return;
    this.remotePreparePaused = true;
    this.clearRemotePrepareTimer();
    const timer = setTimeout(() => {
      this.remotePrepareTimer = null;
      if (this.disposed) return;
      this.remotePreparePaused = false;
      this.pump();
      this.emitState();
    }, delayMs);
    timer.unref?.();
    this.remotePrepareTimer = timer;
  }

  private clearLlmDeferral(taskId: string): void {
    this.llmDeferredUntil.delete(taskId);
    const timer = this.llmDeferredTimers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.llmDeferredTimers.delete(taskId);
    }
  }

  private clearAllLlmDeferrals(): void {
    this.llmDeferredUntil.clear();
    for (const timer of this.llmDeferredTimers.values()) {
      clearTimeout(timer);
    }
    this.llmDeferredTimers.clear();
  }

  private resetLlmDeferralCount(taskId?: string): void {
    if (taskId) {
      this.llmDeferralCounts.delete(taskId);
    } else {
      this.llmDeferralCounts.clear();
    }
  }

  private nextLlmDeferralMs(taskId: string): { backoffMs: number; attempt: number } {
    const attempt = (this.llmDeferralCounts.get(taskId) ?? 0) + 1;
    this.llmDeferralCounts.set(taskId, attempt);
    const baseMs = Math.max(0, this.options.llmRetryBackoffMs ?? 30_000);
    if (baseMs <= 0) {
      return { backoffMs: 0, attempt };
    }
    const maxMs = Math.max(baseMs, this.options.llmMaxRetryBackoffMs ?? 60_000);
    const scaled = baseMs * Math.pow(2, Math.min(attempt - 1, 6));
    return { backoffMs: Math.min(maxMs, scaled), attempt };
  }

  /** Return true if another runnable queued task requiring a remote container is waiting. */
  hasWaitingRemoteTask(excludeTaskId?: string): boolean {
    for (const entry of this.options.repos.schedulerQueue.list()) {
      if (entry.status !== "queued") continue;
      if (excludeTaskId && entry.taskId === excludeTaskId) continue;
      const task = this.options.graph.getTask(entry.taskId);
      if (!task || !isRunnableTaskStatus(task.status)) continue;
      if (classifyRemoteTask(task, this.options.graph, this.options.getPlatformProvider)) {
        return true;
      }
    }
    return false;
  }

  private clearLlmQuotaPause(): void {
    this.llmQuotaPausedUntil = null;
    if (this.llmQuotaTimer !== null) {
      clearTimeout(this.llmQuotaTimer);
      this.llmQuotaTimer = null;
    }
  }

  private pauseLlmForQuota(reason?: string): number {
    this.clearLlmQuotaPause();
    const cooldownMs = Math.max(0, this.options.llmQuotaCooldownMs ?? 60_000);
    if (this.disposed || cooldownMs <= 0) return 0;
    this.llmQuotaPausedUntil = Date.now() + cooldownMs;
    const timer = setTimeout(() => {
      this.llmQuotaTimer = null;
      this.llmQuotaPausedUntil = null;
      if (!this.disposed) {
        this.pump();
        this.emitState();
      }
    }, cooldownMs);
    timer.unref?.();
    this.llmQuotaTimer = timer;
    const reasonHint = reason ? `: ${reason}` : "";
    this.options.onLog?.(
      "warn",
      `检测到 LLM API 配额/用量上限，已暂停自动调度 ${Math.round(cooldownMs / 1000)}s（队列已保留，更新模型/配置可立即恢复）${reasonHint}`,
    );
    return cooldownMs;
  }

  private scheduleLlmDeferral(taskId: string, delayMs: number): void {
    this.clearLlmDeferral(taskId);
    if (this.disposed || delayMs <= 0) return;
    this.llmDeferredUntil.set(taskId, Date.now() + delayMs);
    const timer = setTimeout(() => {
      this.llmDeferredTimers.delete(taskId);
      this.llmDeferredUntil.delete(taskId);
      if (!this.disposed) {
        this.pump();
      }
    }, delayMs);
    timer.unref?.();
    this.llmDeferredTimers.set(taskId, timer);
  }

  /**
   * Recover stale `"dispatched"` queue entries left over from a prior crash
   * back to `"queued"` so auto-scheduling can resume them, and remove entries
   * whose target Task is already deleted or terminal.
   */
  recoverStaleEntries(): void {
    const entries = this.options.repos.schedulerQueue.list();
    const toRemove: string[] = [];
    let restored = 0;
    for (const entry of entries) {
      const task = this.options.graph.getTask(entry.taskId);
      if (!task || isTerminalTaskStatus(task.status)) {
        toRemove.push(entry.taskId);
        continue;
      }
      if (entry.status === "dispatched" && !this.options.isTaskRunning(entry.taskId)) {
        this.options.repos.schedulerQueue.markQueued(entry.taskId);
        restored += 1;
      }
    }
    if (toRemove.length > 0) {
      this.options.repos.schedulerQueue.remove(toRemove);
    }
    if (toRemove.length > 0 || restored > 0) {
      this.emitState();
    }
  }

  getState(projectId?: string): SchedulerState {
    const settings = this.options.getSettings();
    const { running } = this.computeRunningCounts();
    const entries = projectId
      ? this.options.repos.schedulerQueue.listByProject(projectId)
      : this.options.repos.schedulerQueue.list();

    const queue = entries.map((entry) => {
      const task = this.options.graph.getTask(entry.taskId);
      const requiresRemote = task
        ? classifyRemoteTask(task, this.options.graph, this.options.getPlatformProvider)
        : false;
      return {
        ...entry,
        requiresRemote,
        taskTitle: task?.title ?? entry.taskId,
        taskStatus: task?.status ?? ("stopped" as TaskStatus),
        ...(task?.meta?.resting ? { resting: true } : {}),
        ...(task?.meta ? { meta: task.meta } : {}),
      };
    });

    const nowMs = Date.now();
    const quotaActive = this.llmQuotaPausedUntil !== null && this.llmQuotaPausedUntil > nowMs;
    const pausedReason: SchedulerState["pausedReason"] = !settings.autoScheduleEnabled
      ? "disabled"
      : quotaActive
        ? "llm_quota"
        : this.remoteCapacityPaused
          ? "remote_capacity"
          : this.remotePreparePaused
            ? "remote_prepare"
            : null;

    return {
      enabled: settings.autoScheduleEnabled,
      policy: settings.schedulePolicy,
      pausedReason,
      llmQuotaPausedUntil: quotaActive ? new Date(this.llmQuotaPausedUntil!).toISOString() : null,
      preparingTaskIds: Array.from(this.preparing.keys()),
      closingRemoteTaskIds: Array.from(this.closingRemote.keys()),
      limits: {
        platformMaxContainers: settings.platformMaxContainers,
        total: settings.maxConcurrentTasks,
        remote: settings.maxConcurrentRemoteTasks,
        local: settings.maxConcurrentLocalTasks,
      },
      running,
      queuedCount: queue.filter((item) => item.status === "queued").length,
      queue,
    };
  }

  enqueue(taskIds: string[], options?: { front?: boolean }): EnqueueTasksResult {
    const items: Array<{ taskId: string; projectId: string; addedAt: string }> = [];
    const skipped: Array<{ taskId: string; reason: string }> = [];
    const seen = new Set<string>();
    const timestamp = now();

    for (const taskId of taskIds) {
      if (!taskId || seen.has(taskId)) continue;
      seen.add(taskId);

      const task = this.options.graph.getTask(taskId);
      if (!task) {
        skipped.push({ taskId, reason: "任务不存在" });
        continue;
      }
      if (!isRunnableTaskStatus(task.status)) {
        skipped.push({ taskId, reason: `任务状态为 ${task.status}，仅 pending / active 可入队` });
        continue;
      }
      if (this.options.isTaskRunning(taskId) || this.preparing.has(taskId)) {
        skipped.push({ taskId, reason: "任务正在运行中" });
        continue;
      }
      items.push({ taskId: task.id, projectId: task.projectId, addedAt: timestamp });
    }

    const updatedRows =
      items.length > 0 ? this.options.repos.schedulerQueue.enqueue(items, options) : [];
    const itemIdSet = new Set(items.map((item) => item.taskId));
    const added = updatedRows
      .filter((row) => itemIdSet.has(row.taskId))
      .map((row) => this.hydrateEntry(row));

    if (added.length > 0 || options?.front) {
      for (const taskId of taskIds) {
        if (!this.options.isTaskRunning(taskId) && !this.preparing.has(taskId)) {
          this.resetLlmDeferralCount(taskId);
          this.clearLlmDeferral(taskId);
          this.requeueCounts.delete(taskId);
          const existingTask = this.options.graph.getTask(taskId);
          if (existingTask?.meta?.resting && typeof this.options.graph.updateTaskMeta === "function") {
            this.options.graph.updateTaskMeta(taskId, {
              resting: false,
              restingWakePriority: false,
            });
          }
        }
      }
    }

    if (added.length > 0) {
      this.clearRemoteCapacityPause();
      this.clearRemotePreparePause();
      this.pump();
      this.options.onQueuePressureChanged?.();
      this.emitState();
    }

    return {
      added,
      skipped,
      state: this.getState(),
    };
  }

  remove(taskIds: string[]): RemoveTasksResult {
    const unique = Array.from(new Set(taskIds.filter(Boolean)));
    this.abortPreparing(unique, "removed_from_queue");
    for (const id of unique) {
      this.resetLlmDeferralCount(id);
      this.clearLlmDeferral(id);
      this.requeueCounts.delete(id);
    }
    const removedCount = unique.length > 0 ? this.options.repos.schedulerQueue.remove(unique) : 0;
    if (removedCount > 0) {
      this.emitState();
    }
    return {
      removedCount,
      state: this.getState(),
    };
  }

  reorder(orderedTaskIds: string[], projectId?: string): SchedulerState {
    if (projectId) {
      for (const entry of this.options.repos.schedulerQueue.listByProject(projectId)) {
        this.resetLlmDeferralCount(entry.taskId);
        this.clearLlmDeferral(entry.taskId);
        this.requeueCounts.delete(entry.taskId);
      }
    } else {
      this.resetLlmDeferralCount();
      this.clearAllLlmDeferrals();
      this.requeueCounts.clear();
    }
    this.options.repos.schedulerQueue.reorder(orderedTaskIds, projectId);
    this.clearRemoteCapacityPause();
    this.clearLlmQuotaPause();
    this.pump();
    const state = this.getState();
    this.options.onStateChange?.(state);
    return state;
  }

  clear(projectId?: string): RemoveTasksResult {
    if (projectId) {
      this.abortPreparingForProject(projectId, "queue_cleared");
      for (const entry of this.options.repos.schedulerQueue.listByProject(projectId)) {
        if (entry.status === "queued") {
          this.resetLlmDeferralCount(entry.taskId);
          this.clearLlmDeferral(entry.taskId);
          this.requeueCounts.delete(entry.taskId);
        }
      }
    } else {
      this.abortPreparing(Array.from(this.preparingControllers.keys()), "queue_cleared");
      this.resetLlmDeferralCount();
      this.clearAllLlmDeferrals();
      this.requeueCounts.clear();
    }
    const removedCount = this.options.repos.schedulerQueue.clear(projectId);
    if (!projectId) {
      this.clearRemoteCapacityPause();
      this.clearLlmQuotaPause();
    }
    if (removedCount > 0) {
      this.emitState();
    }
    return {
      removedCount,
      state: this.getState(),
    };
  }

  onTaskStatusChanged(taskId: string, status: TaskStatus): void {
    if (!isTerminalTaskStatus(status)) {
      return;
    }
    this.abortPreparing([taskId], `task_${status}`);
    this.resetLlmDeferralCount(taskId);
    this.clearLlmDeferral(taskId);
    this.requeueCounts.delete(taskId);
    const removed = this.options.repos.schedulerQueue.remove([taskId]);
    if (removed > 0) {
      this.emitState();
    }
    this.pump();
  }

  private countQueuedAndRunningTasks(includeTaskId?: string): number {
    const ids = new Set<string>();
    const addIfNonTerminal = (taskId: string): void => {
      const task = this.options.graph.getTask(taskId);
      if (task && !isTerminalTaskStatus(task.status)) {
        ids.add(taskId);
      }
    };
    for (const id of this.options.listRunningTaskIds()) {
      addIfNonTerminal(id);
    }
    for (const id of this.preparing.keys()) {
      addIfNonTerminal(id);
    }
    for (const entry of this.options.repos.schedulerQueue.list()) {
      const task = this.options.graph.getTask(entry.taskId);
      if (!task || isTerminalTaskStatus(task.status)) continue;
      if (isRunnableTaskStatus(task.status) || entry.status === "dispatched") {
        ids.add(entry.taskId);
      }
    }
    if (includeTaskId) {
      addIfNonTerminal(includeTaskId);
    }
    return ids.size;
  }

  /**
   * Whether a running Task exceeding its soft budget should turn ACTIVE and
   * rotate back to the scheduler queue. Returns false when total non-terminal
   * queued/running tasks (including `taskId`) <= `maxConcurrentTasks`.
   */
  shouldRotateOnSoftBudget(taskId: string): boolean {
    if (this.disposed) return false;
    const task = this.options.graph.getTask(taskId);
    if (!task || isTerminalTaskStatus(task.status)) {
      return false;
    }
    const settings = this.options.getSettings();
    const existing = this.options.repos.schedulerQueue.get(taskId);
    if (!existing && !settings.autoScheduleEnabled) {
      return false;
    }
    const limit = Math.max(1, settings.maxConcurrentTasks);
    return this.countQueuedAndRunningTasks(taskId) > limit;
  }

  private resetTaskSoftBudgetWindows(taskId: string, timestamp = now()): void {
    try {
      if (typeof this.options.graph.updateTaskMeta === "function") {
        this.options.graph.updateTaskMeta(
          taskId,
          buildTaskSoftBudgetResetMeta(this.options.repos, taskId, timestamp),
        );
      }
    } catch {
      /* ignore deleted task */
    }
  }

  /**
   * Release all currently resting tasks (optionally scoped to one project) back into
   * progress-prioritized scheduling and trigger `pump()`.
   */
  wakeRestingTasks(projectId?: string): number {
    const entries = projectId
      ? this.options.repos.schedulerQueue.listByProject(projectId)
      : this.options.repos.schedulerQueue.list();
    let woken = 0;
    for (const entry of entries) {
      const task = this.options.graph.getTask(entry.taskId);
      if (!task?.meta?.resting) continue;
      const curRound = Math.max(
        Math.floor(task.meta.scheduleRound ?? 0),
        this.requeueCounts.get(task.id) ?? 0,
      );
      const nextWake = (task.meta.restingWakeCount ?? 0) + 1;
      if (typeof this.options.graph.updateTaskMeta === "function") {
        this.options.graph.updateTaskMeta(task.id, {
          resting: false,
          restingWakePriority: true,
          restingAnchorRound: curRound,
          restingWakeCount: nextWake,
        });
      }
      woken += 1;
    }
    if (woken > 0) {
      this.pump();
      this.emitState();
    }
    return woken;
  }

  private rotateTaskToQueueBack(
    taskId: string,
    message: (title: string) => string,
    requireMaxSubagentsToggle: boolean,
  ): boolean {
    if (this.disposed) return false;
    const task = this.options.graph.getTask(taskId);
    const existing = this.options.repos.schedulerQueue.get(taskId);
    const settings = this.options.getSettings();
    const allowMaxSubagentsRequeue =
      settings.requeueOnMaxSubagents ?? settings.requeueOnMaxRounds ?? false;
    if (
      (requireMaxSubagentsToggle && !allowMaxSubagentsRequeue) ||
      !task ||
      !isRunnableTaskStatus(task.status) ||
      (!existing && !settings.autoScheduleEnabled)
    ) {
      return false;
    }
    const timestamp = now();
    this.options.repos.schedulerQueue.requeueToBack({
      taskId: task.id,
      projectId: task.projectId,
      addedAt: timestamp,
    });
    const nextRound = advanceTaskScheduleRound(this.options.graph, this.requeueCounts, task);
    const latestMeta =
      typeof this.options.graph.getTask === "function"
        ? this.options.graph.getTask(task.id)?.meta
        : task.meta;
    const restingLimit = Math.max(0, Math.floor(settings.restingAfterRounds ?? 0));
    const anchorRound = Math.max(0, Math.floor(latestMeta?.restingAnchorRound ?? 0));
    const roundsSinceWake = nextRound - anchorRound;
    const enteredResting = restingLimit > 0 && roundsSinceWake >= restingLimit;
    if (enteredResting && typeof this.options.graph.updateTaskMeta === "function") {
      this.options.graph.updateTaskMeta(task.id, {
        resting: true,
        restingEnteredAt: timestamp,
        restingWakePriority: false,
      });
    }
    this.resetLlmDeferralCount(task.id);
    this.clearLlmDeferral(task.id);
    this.resetTaskSoftBudgetWindows(task.id, timestamp);
    this.options.onLog?.("info", message(task.title), {
      taskId: task.id,
      projectId: task.projectId,
    });
    if (enteredResting) {
      this.options.onLog?.(
        "info",
        `任务 "${task.title}" 在第 ${nextRound} 次调度后仍未解决（已达阈值 ${restingLimit} 轮），进入小黑屋 (resting) 暂停调度`,
        { taskId: task.id, projectId: task.projectId },
      );
    }
    this.emitState();
    this.pump();
    return true;
  }

  onTaskRunFinished(
    taskId: string,
    options?: {
      deferToBack?: boolean;
      requeueOnMaxSubagents?: boolean;
      requeueOnMaxRounds?: boolean;
      requeueOnSoftBudget?: boolean;
      softBudgetKind?: "time" | "cost";
      requeueOnTimeBudget?: boolean;
      llmQuotaExhausted?: boolean;
      preserveOnShutdown?: boolean;
      hadProgress?: boolean;
      reason?: string;
    },
  ): void {
    if (options?.preserveOnShutdown || this.disposed) {
      const task = this.options.graph.getTask(taskId);
      const existing = this.options.repos.schedulerQueue.get(taskId);
      if (existing && task && isRunnableTaskStatus(task.status)) {
        this.clearLlmDeferral(taskId);
        this.options.repos.schedulerQueue.markQueued(taskId);
        return;
      }
    }

    if (options?.deferToBack && !this.disposed) {
      const task = this.options.graph.getTask(taskId);
      const existing = this.options.repos.schedulerQueue.get(taskId);
      const settings = this.options.getSettings();
      if (task && isRunnableTaskStatus(task.status) && (existing || settings.autoScheduleEnabled)) {
        const timestamp = now();
        this.options.repos.schedulerQueue.requeueToBack({
          taskId: task.id,
          projectId: task.projectId,
          addedAt: timestamp,
        });
        advanceTaskScheduleRound(this.options.graph, this.requeueCounts, task);
        this.resetTaskSoftBudgetWindows(task.id, timestamp);
        if (options.hadProgress) {
          this.resetLlmDeferralCount(task.id);
        }
        const { backoffMs, attempt } = this.nextLlmDeferralMs(task.id);
        if (backoffMs > 0) {
          this.scheduleLlmDeferral(task.id, backoffMs);
        } else {
          this.clearLlmDeferral(task.id);
        }
        const cooldownHint =
          backoffMs > 0
            ? attempt > 1
              ? `（第 ${attempt} 次延后，退避冷却 ${Math.round(backoffMs / 1000)}s 后可重排）`
              : `（冷却 ${Math.round(backoffMs / 1000)}s 后可重排）`
            : "";
        const reasonHint = options.reason ? `: ${options.reason}` : "";
        this.options.onLog?.(
          "warn",
          `LLM API 连续重试均失败，已将任务 "${task.title}" 移至调度队列末尾${cooldownHint}${reasonHint}`,
          { taskId: task.id, projectId: task.projectId },
        );
        if (options.llmQuotaExhausted) {
          this.pauseLlmForQuota(options.reason);
        }
        this.emitState();
        this.pump();
        return;
      }
    }

    if (
      (options?.requeueOnSoftBudget || options?.requeueOnTimeBudget) &&
      this.rotateTaskToQueueBack(
        taskId,
        (title) =>
          options.softBudgetKind === "cost"
            ? `任务 "${title}" 已达软费用/Token 预算，已转为 active 并移至调度队列末尾等待继续运行`
            : `任务 "${title}" 已达软时间预算，已转为 active 并移至调度队列末尾等待继续运行`,
        false,
      )
    ) {
      return;
    }

    if (
      (options?.requeueOnMaxSubagents || options?.requeueOnMaxRounds) &&
      this.rotateTaskToQueueBack(
        taskId,
        (title) => `任务 "${title}" 已达最大 Subagent 数上限，已按配置重新移至调度队列末尾等待继续运行`,
        true,
      )
    ) {
      return;
    }

    this.resetLlmDeferralCount(taskId);
    this.clearLlmDeferral(taskId);
    this.requeueCounts.delete(taskId);
    this.options.repos.schedulerQueue.remove([taskId]);
    this.emitState();
    this.pump();
  }

  notifyConfigChanged(): void {
    this.clearRemoteCapacityPause();
    this.clearRemotePreparePause();
    this.clearLlmQuotaPause();
    this.resetLlmDeferralCount();
    this.clearAllLlmDeferrals();
    // A stale instance from a previous process lifetime can still be holding a
    // platform slot; reclaim it before the first dispatch attempt deadlocks.
    this.reclaimOrphanedRemoteContainers();
    const settings = this.options.getSettings();
    if ((settings.restingAfterRounds ?? 0) <= 0) {
      for (const entry of this.options.repos.schedulerQueue.list()) {
        const task = this.options.graph.getTask(entry.taskId);
        if ((task?.meta?.resting || task?.meta?.restingWakePriority) && typeof this.options.graph.updateTaskMeta === "function") {
          this.options.graph.updateTaskMeta(entry.taskId, {
            resting: false,
            restingWakePriority: false,
          });
        }
      }
    }
    this.pump();
    this.options.onQueuePressureChanged?.();
    this.emitState();
  }

  pump(): number {
    if (this.inPump) {
      this.pumpRequested = true;
      return 0;
    }

    this.inPump = true;
    let totalDispatched = 0;

    try {
      do {
        this.pumpRequested = false;
        totalDispatched += this.runPumpPass();
      } while (this.pumpRequested);
    } finally {
      this.inPump = false;
    }

    return totalDispatched;
  }

  private runPumpPass(): number {
    if (this.disposed) {
      return 0;
    }
    const settings = this.options.getSettings();
    if (
      !settings.autoScheduleEnabled ||
      (this.options.canDispatch && !this.options.canDispatch())
    ) {
      return 0;
    }
    if (this.llmQuotaPausedUntil !== null) {
      if (this.llmQuotaPausedUntil > Date.now()) {
        return 0;
      }
      this.clearLlmQuotaPause();
    }

    const totalLimit = Math.max(1, settings.maxConcurrentTasks);
    const platformMax = Math.max(1, settings.platformMaxContainers);
    const remoteLimit = Math.min(
      Math.max(0, settings.maxConcurrentRemoteTasks),
      platformMax,
      totalLimit,
    );
    const localLimit = Math.min(Math.max(0, settings.maxConcurrentLocalTasks), totalLimit);

    const { activeIds, running, runningRemoteByProject } = this.computeRunningCounts();
    let runningTotal = running.total;
    let runningRemote = running.remote;
    let runningLocal = running.local;

    const allEntries = this.options.repos.schedulerQueue.list();
    const staleIds: string[] = [];
    const useAdaptiveCost = settings.schedulePolicy === "adaptive_cost";
    const restingEnabled = (settings.restingAfterRounds ?? 0) > 0;
    const nowMs = Date.now();
    const candidates: Array<{
      entry: StoredQueueEntry;
      position: number;
      requeueCount: number;
      task: Task;
      meta?: TaskMeta;
      scheduleCost?: number;
      scheduleTier?: TaskScheduleTier;
      progressScore?: number;
    }> = [];

    for (const entry of allEntries) {
      const task = this.options.graph.getTask(entry.taskId);
      if (!task || isTerminalTaskStatus(task.status)) {
        staleIds.push(entry.taskId);
        continue;
      }
      if (entry.status !== "queued") {
        continue;
      }
      if (!isRunnableTaskStatus(task.status) || activeIds.has(task.id)) {
        continue;
      }
      const deferredUntil = this.llmDeferredUntil.get(task.id);
      if (deferredUntil !== undefined) {
        if (deferredUntil > Date.now()) {
          continue;
        }
        this.clearLlmDeferral(task.id);
      }
      const persistedRound = Math.max(0, Math.floor(task.meta?.scheduleRound ?? 0));
      const requeueCount = Math.max(persistedRound, this.requeueCounts.get(task.id) ?? 0);
      let scheduleCost: number | undefined;
      let scheduleTier: TaskScheduleTier | undefined;
      let progressScore: number | undefined;
      if (useAdaptiveCost || restingEnabled || task.meta?.resting || task.meta?.restingWakePriority) {
        const queuedAtMs = Date.parse(entry.addedAt);
        const estimate = estimateTaskScheduleCost({
          task,
          goals: this.options.graph.listGoals(task.id),
          facts: this.options.repos.facts.listByTask(task.id),
          possibilities: this.options.repos.possibilities.listByTaskWithSources(task.id),
          runs: this.options.repos.agentRuns.listByTask(task.id),
          retractedFactIds: new Set(this.options.repos.facts.listRetractedIds(task.id)),
          requeueCount,
          ...(Number.isFinite(queuedAtMs) ? { queuedAtMs } : {}),
          nowMs,
        });
        scheduleCost = estimate.score;
        scheduleTier = estimate.tier;
        progressScore = estimate.progressScore;
      }
      candidates.push({
        entry,
        position: entry.position,
        requeueCount,
        task,
        ...(task.meta ? { meta: task.meta } : {}),
        ...(scheduleCost !== undefined ? { scheduleCost } : {}),
        ...(scheduleTier !== undefined ? { scheduleTier } : {}),
        ...(progressScore !== undefined ? { progressScore } : {}),
      });
    }

    if (staleIds.length > 0) {
      this.options.repos.schedulerQueue.remove(staleIds);
    }

    if (runningTotal >= totalLimit || candidates.length === 0) {
      if (staleIds.length > 0) {
        this.emitState();
      }
      return 0;
    }

    const nonRestingCandidates = candidates.filter((c) => !c.meta?.resting);
    const restingCandidates = candidates.filter((c) => Boolean(c.meta?.resting));
    let dispatchPool = nonRestingCandidates;
    let wakingFromRestingWave = false;

    if (nonRestingCandidates.length === 0 && restingCandidates.length > 0) {
      // No schedulable non-resting tasks remain in the queue.
      if (activeIds.size === 0) {
        // Every remaining non-terminal task is resting: wake the entire resting wave ordered by progress.
        for (const c of restingCandidates) {
          const curRound = Math.max(c.requeueCount, c.meta?.scheduleRound ?? 0);
          const nextWake = (c.meta?.restingWakeCount ?? 0) + 1;
          const wakeMeta: Partial<TaskMeta> = {
            resting: false,
            restingWakePriority: true,
            restingAnchorRound: curRound,
            restingWakeCount: nextWake,
          };
          if (typeof this.options.graph.updateTaskMeta === "function") {
            this.options.graph.updateTaskMeta(c.task.id, wakeMeta);
          }
          c.meta = { ...(c.meta ?? {}), ...wakeMeta };
          c.task = { ...c.task, meta: { ...(c.task.meta ?? {}), ...wakeMeta } };
        }
        this.options.onLog?.(
          "info",
          `队列中已无非 resting 可调度任务（剩余 ${restingCandidates.length} 项全为 resting），按解题进度重新唤醒调度`,
        );
        dispatchPool = restingCandidates;
        wakingFromRestingWave = true;
      } else {
        // Tail non-resting task(s) are still running while queue has only resting tasks:
        // allow highest-progress resting candidates to fill available capacity cleanly.
        dispatchPool = [...restingCandidates].sort((a, b) => {
          const pa = a.progressScore ?? 0;
          const pb = b.progressScore ?? 0;
          if (Math.abs(pb - pa) > 1e-6) return pb - pa;
          return a.position - b.position;
        });
        wakingFromRestingWave = true;
      }
    }

    const ordered = wakingFromRestingWave
      ? [...dispatchPool].sort((a, b) => {
          const pa = a.progressScore ?? 0;
          const pb = b.progressScore ?? 0;
          if (Math.abs(pb - pa) > 1e-6) return pb - pa;
          const ca = a.scheduleCost ?? Number.MAX_SAFE_INTEGER;
          const cb = b.scheduleCost ?? Number.MAX_SAFE_INTEGER;
          if (Math.abs(ca - cb) > 1e-6) return ca - cb;
          return a.position - b.position;
        })
      : sortQueuedEntries(dispatchPool, settings.schedulePolicy);
    const toLaunch: Array<{ task: Task; requiresRemote: boolean }> = [];
    const timestamp = now();

    for (const candidate of ordered) {
      if (runningTotal >= totalLimit) {
        break;
      }
      const { task } = candidate;
      const requiresRemote = classifyRemoteTask(
        task,
        this.options.graph,
        this.options.getPlatformProvider,
      );

      if (requiresRemote) {
        if (this.remoteCapacityPaused || this.remotePreparePaused || runningRemote >= remoteLimit) {
          continue;
        }
        const project = this.options.graph.getProject(task.projectId);
        const projectMaxContainers = project?.settings.platform?.maxContainers;
        if (typeof projectMaxContainers === "number" && projectMaxContainers > 0) {
          const currentProjectRemote = runningRemoteByProject.get(task.projectId) ?? 0;
          if (currentProjectRemote >= projectMaxContainers) {
            continue;
          }
        }
      } else if (runningLocal >= localLimit) {
        continue;
      }

      if (candidate.meta?.resting) {
        // Wake individual slot-filler resting candidate only once capacity checks pass.
        const curRound = Math.max(candidate.requeueCount, candidate.meta?.scheduleRound ?? 0);
        const nextWake = (candidate.meta?.restingWakeCount ?? 0) + 1;
        const wakeMeta: Partial<TaskMeta> = {
          resting: false,
          restingWakePriority: true,
          restingAnchorRound: curRound,
          restingWakeCount: nextWake,
        };
        if (typeof this.options.graph.updateTaskMeta === "function") {
          this.options.graph.updateTaskMeta(task.id, wakeMeta);
        }
        candidate.meta = { ...(candidate.meta ?? {}), ...wakeMeta };
        candidate.task = { ...task, meta: { ...(task.meta ?? {}), ...wakeMeta } };
        this.options.onLog?.(
          "info",
          `队列中无其他可调度任务，按解题进度优先唤醒 resting 任务 "${task.title}" (progress=${Math.round(candidate.progressScore ?? 0)})`,
          { taskId: task.id, projectId: task.projectId },
        );
      }

      runningTotal += 1;
      if (requiresRemote) {
        runningRemote += 1;
        runningRemoteByProject.set(
          task.projectId,
          (runningRemoteByProject.get(task.projectId) ?? 0) + 1,
        );
      } else {
        runningLocal += 1;
      }

      activeIds.add(task.id);
      this.preparing.set(task.id, { projectId: task.projectId, requiresRemote });
      this.options.repos.schedulerQueue.markDispatched(task.id, timestamp);
      toLaunch.push({ task, requiresRemote });
    }

    if (toLaunch.length > 0 || staleIds.length > 0) {
      this.emitState();
    }

    for (const item of toLaunch) {
      const promise = this.launchTask(item.task, item.requiresRemote);
      this.inFlightLaunches.add(promise);
      this.inFlightByTask.set(item.task.id, { projectId: item.task.projectId, promise });
      void promise.finally(() => {
        this.inFlightLaunches.delete(promise);
        if (this.inFlightByTask.get(item.task.id)?.promise === promise) {
          this.inFlightByTask.delete(item.task.id);
        }
      });
    }

    return toLaunch.length;
  }

  private async launchTask(task: Task, requiresRemote: boolean): Promise<void> {
    const prepController = new AbortController();
    this.preparingControllers.set(task.id, prepController);
    try {
      if (this.options.prepareTask && !this.disposed && !prepController.signal.aborted) {
        await this.options.prepareTask(task.id, requiresRemote, prepController.signal);
      }
      if (this.disposed) {
        const pendingEntry = this.options.repos.schedulerQueue.get(task.id);
        if (pendingEntry?.status === "dispatched") {
          this.options.repos.schedulerQueue.markQueued(task.id);
        }
        await this.options.onDisposedLaunch?.(task.id);
        return;
      }
      const latestTask = this.options.graph.getTask(task.id);
      const entry = this.options.repos.schedulerQueue.get(task.id);
      if (
        prepController.signal.aborted ||
        !latestTask ||
        !isRunnableTaskStatus(latestTask.status) ||
        !entry ||
        entry.status !== "dispatched"
      ) {
        if ((prepController.signal.aborted || !latestTask) && requiresRemote && this.options.onFailedRemotePrepare) {
          await Promise.resolve(this.options.onFailedRemotePrepare(task.id)).catch(() => undefined);
        }
        return;
      }
      if ((this.requeueCounts.get(task.id) ?? 0) > 0) {
        this.resetTaskSoftBudgetWindows(task.id);
      }
      this.options.startTask(task.id);
    } catch (err) {
      if (this.disposed) {
        const pendingEntry = this.options.repos.schedulerQueue.get(task.id);
        if (pendingEntry?.status === "dispatched") {
          this.options.repos.schedulerQueue.markQueued(task.id);
        }
        return;
      }
      if (prepController.signal.aborted || !this.options.graph.getTask(task.id)) {
        if (requiresRemote && this.options.onFailedRemotePrepare) {
          await Promise.resolve(this.options.onFailedRemotePrepare(task.id)).catch(() => undefined);
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (requiresRemote && isContainerCapacityError(err)) {
        this.options.repos.schedulerQueue.markQueued(task.id);
        this.pauseRemoteForCapacity();
        this.options.onLog?.(
          "warn",
          `平台远程容器数已达上限，已暂停继续派发远程任务并将 "${task.title}" 退回队列等待空闲槽位: ${msg}`,
          { taskId: task.id, projectId: task.projectId },
        );
      } else if (requiresRemote && isPlatformRunFinishedError(err)) {
        tripTargetCircuitBreaker({
          graph: this.options.graph,
          taskId: task.id,
          reason: msg,
          kind: "platform_finished",
          log: (level, message) =>
            this.options.onLog?.(level, message, { taskId: task.id, projectId: task.projectId }),
        });
        this.options.repos.schedulerQueue.remove([task.id]);
      } else if (isRetryablePrepareError(err)) {
        const timestamp = now();
        this.options.repos.schedulerQueue.requeueToBack({
          taskId: task.id,
          projectId: task.projectId,
          addedAt: timestamp,
        });
        const { backoffMs, attempt } = this.nextLlmDeferralMs(task.id);
        if (backoffMs > 0) {
          this.scheduleLlmDeferral(task.id, backoffMs);
        } else {
          this.clearLlmDeferral(task.id);
        }
        if (requiresRemote) {
          this.pauseRemoteForPrepareFailure();
        }
        this.options.onLog?.(
          "warn",
          `自动调度准备任务 "${task.title}" 遇到临时异常，已移至队列末尾（第 ${attempt} 次，冷却 ${Math.round(
            backoffMs / 1000,
          )}s 后重试）: ${msg}`,
          { taskId: task.id, projectId: task.projectId },
        );
        if (requiresRemote && this.options.onFailedRemotePrepare) {
          try {
            await this.options.onFailedRemotePrepare(task.id);
          } catch {
            // Best-effort cleanup of any half-started remote container.
          }
        }
      } else {
        this.options.onLog?.("error", `自动调度准备任务 "${task.title}" 失败，已移出队列: ${msg}`, {
          taskId: task.id,
          projectId: task.projectId,
        });
        this.options.repos.schedulerQueue.remove([task.id]);
      }
    } finally {
      this.preparing.delete(task.id);
      this.preparingControllers.delete(task.id);
      this.emitState();
      if (!this.disposed) {
        this.pump();
      }
    }
  }

  private computeRunningCounts(): {
    activeIds: Set<string>;
    running: { total: number; remote: number; local: number };
    runningRemoteByProject: Map<string, number>;
  } {
    const activeIds = new Set<string>(this.options.listRunningTaskIds());
    for (const id of this.preparing.keys()) {
      activeIds.add(id);
    }
    for (const id of this.closingRemote.keys()) {
      activeIds.add(id);
    }

    let remote = 0;
    let local = 0;
    const runningRemoteByProject = new Map<string, number>();

    for (const taskId of activeIds) {
      const prep = this.preparing.get(taskId);
      if (prep) {
        if (prep.requiresRemote) {
          remote += 1;
          runningRemoteByProject.set(
            prep.projectId,
            (runningRemoteByProject.get(prep.projectId) ?? 0) + 1,
          );
        } else {
          local += 1;
        }
        continue;
      }
      const closing = this.closingRemote.get(taskId);
      if (closing) {
        remote += 1;
        runningRemoteByProject.set(
          closing.projectId,
          (runningRemoteByProject.get(closing.projectId) ?? 0) + 1,
        );
        continue;
      }
      const task = this.options.graph.getTask(taskId);
      if (!task) {
        local += 1;
        continue;
      }
      const requiresRemote = classifyRemoteTask(
        task,
        this.options.graph,
        this.options.getPlatformProvider,
      );
      if (requiresRemote) {
        remote += 1;
        runningRemoteByProject.set(
          task.projectId,
          (runningRemoteByProject.get(task.projectId) ?? 0) + 1,
        );
      } else {
        local += 1;
      }
    }

    return {
      activeIds,
      running: {
        total: activeIds.size,
        remote,
        local,
      },
      runningRemoteByProject,
    };
  }

  private hydrateEntry(row: StoredQueueEntry): TaskQueueEntry {
    const task = this.options.graph.getTask(row.taskId);
    const requiresRemote = task
      ? classifyRemoteTask(task, this.options.graph, this.options.getPlatformProvider)
      : false;
    return {
      ...row,
      requiresRemote,
    };
  }

  private emitState(): void {
    if (!this.options.onStateChange) return;
    this.options.onStateChange(this.getState());
  }
}
