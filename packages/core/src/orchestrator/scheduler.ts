import { now } from "../ids.ts";
import type { GraphService } from "../graph/graph-service.ts";
import { isPlatformRunFinishedError } from "../plugins/sync.ts";
import { tripTargetCircuitBreaker } from "../plugins/target-circuit-breaker.ts";
import type { PlatformProvider } from "../plugins/types.ts";
import type { Repositories, StoredQueueEntry } from "../repositories/interfaces.ts";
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

export interface TaskSchedulerOptions {
  graph: GraphService;
  repos: Repositories;
  getSettings: () => RuntimeSettings;
  getPlatformProvider?: (kind: string) => PlatformProvider | undefined;
  canDispatch?: () => boolean;
  isTaskRunning: (taskId: string) => boolean;
  listRunningTaskIds: () => string[];
  prepareTask?: (taskId: string, requiresRemote: boolean) => Promise<void>;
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
  /** Cooldown (ms) before re-dispatching a task deferred due to LLM retry exhaustion (default 30s). */
  llmRetryBackoffMs?: number;
  /** Maximum cooldown (ms) for exponential LLM retry backoff on a single task (default 5m). */
  llmMaxRetryBackoffMs?: number;
  /** Global scheduler cooldown (ms) when provider quota/billing limit is exhausted (default 5m). */
  llmQuotaCooldownMs?: number;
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

const DIFFICULTY_RANK: Record<string, number> = {
  trivial: 0,
  beginner: 1,
  easy: 1,
  简单: 1,
  初级: 1,
  入门: 1,
  normal: 2,
  medium: 2,
  中等: 2,
  中级: 2,
  hard: 3,
  困难: 3,
  高级: 3,
  expert: 4,
  insane: 4,
  extreme: 4,
  地狱: 4,
};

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
  const raw = meta?.difficulty?.trim().toLowerCase();
  if (!raw) return unknownRank;
  if (raw in DIFFICULTY_RANK) {
    return DIFFICULTY_RANK[raw] ?? unknownRank;
  }
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? numeric : unknownRank;
}

/**
 * Order queued candidates according to the active `SchedulePolicy`.
 * Defaults to strict FIFO (`position` ascending) while honoring solve-count
 * and difficulty comparators when selected.
 */
export function sortQueuedEntries<T extends { position: number; meta?: TaskMeta }>(
  items: readonly T[],
  policy: SchedulePolicy,
): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    if (policy === "solves_desc") {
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

function isRunnableTaskStatus(status: TaskStatus): boolean {
  return status === "pending" || status === "active";
}

function isTerminalTaskStatus(status: TaskStatus): boolean {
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
    /(?:too\s+many|limit\s+exceeded|capacity|quota).{0,40}(?:container|instance)/i.test(message) ||
    /请先关闭.*(?:容器|实例|题目)|(?:容器|实例).*(?:上限|已满|最多)/.test(message) ||
    /\b429\b|too many requests|rate\s*limit/i.test(message)
  );
}

/**
 * Queue-driven background Task scheduler enforcing global, remote-container,
 * local-task, and per-project container concurrency limits.
 */
export class TaskScheduler {
  private readonly options: TaskSchedulerOptions;
  private readonly preparing = new Map<string, { projectId: string; requiresRemote: boolean }>();
  private readonly closingRemote = new Map<string, { projectId: string }>();
  private readonly inFlightLaunches = new Set<Promise<void>>();
  private readonly llmDeferredUntil = new Map<string, number>();
  private readonly llmDeferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly llmDeferralCounts = new Map<string, number>();
  private llmQuotaPausedUntil: number | null = null;
  private llmQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteCapacityPaused = false;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private inPump = false;
  private pumpRequested = false;

  constructor(options: TaskSchedulerOptions) {
    this.options = options;
  }

  /** Stop any pending background backoff timers and prevent further dispatches. */
  dispose(): void {
    this.disposed = true;
    this.clearRemoteRetryTimer();
    this.clearAllLlmDeferrals();
    this.clearLlmQuotaPause();
  }

  /** Wait for any in-flight `prepareTask` launches to finish cleanly. */
  async waitForIdle(): Promise<void> {
    if (this.inFlightLaunches.size === 0) return;
    await Promise.allSettled(Array.from(this.inFlightLaunches));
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
    this.clearRemoteRetryTimer();
  }

  private pauseRemoteForCapacity(): void {
    this.remoteCapacityPaused = true;
    if (this.disposed || this.remoteRetryTimer !== null) return;
    const delayMs = this.options.remoteCapacityRetryMs ?? 30_000;
    const timer = setTimeout(() => {
      this.remoteRetryTimer = null;
      if (this.disposed) return;
      this.remoteCapacityPaused = false;
      this.pump();
    }, delayMs);
    timer.unref?.();
    this.remoteRetryTimer = timer;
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
    const maxMs = Math.max(baseMs, this.options.llmMaxRetryBackoffMs ?? 5 * 60_000);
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
    const cooldownMs = Math.max(0, this.options.llmQuotaCooldownMs ?? 5 * 60_000);
    if (this.disposed || cooldownMs <= 0) return 0;
    this.llmQuotaPausedUntil = Date.now() + cooldownMs;
    const timer = setTimeout(() => {
      this.llmQuotaTimer = null;
      this.llmQuotaPausedUntil = null;
      if (!this.disposed) {
        this.pump();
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
        ...(task?.meta ? { meta: task.meta } : {}),
      };
    });

    return {
      enabled: settings.autoScheduleEnabled,
      policy: settings.schedulePolicy,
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
        }
      }
    }

    if (added.length > 0) {
      this.clearRemoteCapacityPause();
      this.pump();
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
    for (const id of unique) {
      this.resetLlmDeferralCount(id);
      this.clearLlmDeferral(id);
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
      }
    } else {
      this.resetLlmDeferralCount();
      this.clearAllLlmDeferrals();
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
      for (const entry of this.options.repos.schedulerQueue.listByProject(projectId)) {
        if (entry.status === "queued") {
          this.resetLlmDeferralCount(entry.taskId);
          this.clearLlmDeferral(entry.taskId);
        }
      }
    } else {
      this.resetLlmDeferralCount();
      this.clearAllLlmDeferrals();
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
    this.resetLlmDeferralCount(taskId);
    this.clearLlmDeferral(taskId);
    const removed = this.options.repos.schedulerQueue.remove([taskId]);
    if (removed > 0) {
      this.emitState();
    }
    this.pump();
  }

  onTaskRunFinished(
    taskId: string,
    options?: {
      deferToBack?: boolean;
      requeueOnMaxRounds?: boolean;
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
        this.options.repos.schedulerQueue.requeueToBack({
          taskId: task.id,
          projectId: task.projectId,
          addedAt: now(),
        });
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

    if (options?.requeueOnMaxRounds && !this.disposed) {
      const task = this.options.graph.getTask(taskId);
      const existing = this.options.repos.schedulerQueue.get(taskId);
      const settings = this.options.getSettings();
      if (
        (settings.requeueOnMaxRounds ?? false) &&
        task &&
        isRunnableTaskStatus(task.status) &&
        (existing || settings.autoScheduleEnabled)
      ) {
        this.options.repos.schedulerQueue.requeueToBack({
          taskId: task.id,
          projectId: task.projectId,
          addedAt: now(),
        });
        this.resetLlmDeferralCount(task.id);
        this.clearLlmDeferral(task.id);
        this.options.onLog?.(
          "info",
          `任务 "${task.title}" 已达最大轮数上限，已按配置重新移至调度队列末尾等待继续运行`,
          { taskId: task.id, projectId: task.projectId },
        );
        this.emitState();
        this.pump();
        return;
      }
    }

    this.resetLlmDeferralCount(taskId);
    this.clearLlmDeferral(taskId);
    this.options.repos.schedulerQueue.remove([taskId]);
    this.emitState();
    this.pump();
  }

  notifyConfigChanged(): void {
    this.clearRemoteCapacityPause();
    this.clearLlmQuotaPause();
    this.resetLlmDeferralCount();
    this.clearAllLlmDeferrals();
    this.pump();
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
    const candidates: Array<{
      entry: StoredQueueEntry;
      position: number;
      task: Task;
      meta?: TaskMeta;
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
      candidates.push({
        entry,
        position: entry.position,
        task,
        ...(task.meta ? { meta: task.meta } : {}),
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

    const ordered = sortQueuedEntries(candidates, settings.schedulePolicy);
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
        if (this.remoteCapacityPaused || runningRemote >= remoteLimit) {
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
      void promise.finally(() => {
        this.inFlightLaunches.delete(promise);
      });
    }

    return toLaunch.length;
  }

  private async launchTask(task: Task, requiresRemote: boolean): Promise<void> {
    try {
      if (this.options.prepareTask && !this.disposed) {
        await this.options.prepareTask(task.id, requiresRemote);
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
        !latestTask ||
        !isRunnableTaskStatus(latestTask.status) ||
        !entry ||
        entry.status !== "dispatched"
      ) {
        return;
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
      } else {
        this.options.onLog?.("error", `自动调度准备任务 "${task.title}" 失败，已移出队列: ${msg}`, {
          taskId: task.id,
          projectId: task.projectId,
        });
        this.options.repos.schedulerQueue.remove([task.id]);
      }
    } finally {
      this.preparing.delete(task.id);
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
