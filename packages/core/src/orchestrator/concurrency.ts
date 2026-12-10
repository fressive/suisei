/**
 * Concurrency limits (spec §4.2).
 *
 * Three layers, because each catches a different failure mode:
 *
 *   | layer  | setting                    | default | prevents                          |
 *   |--------|----------------------------|---------|-----------------------------------|
 *   | global | maxConcurrentSubagents     | 4       | the host being swamped            |
 *   | task   | maxConcurrentPerTask       | 2       | one Task eating the whole quota   |
 *   | provider | maxConcurrentPerProvider | 2       | tripping a provider's rate limit |
 *
 * The provider layer matters most in practice: several Subagents hitting the
 * same provider with the same key will trip the API's limiter immediately.
 * Limiting is per *provider*, not per worker.
 *
 * All three protect *our* resources. None of them protects the **target's**
 * limiter, which is the failure mode that costs the most: two Subagents on one
 * Task share a single egress address, so any rate-sensitive operation they run
 * concurrently (credential spraying, directory sweeps) merges into one counter
 * on the target side. The batch then comes back as `429`, which proves nothing
 * about the payloads — the attempt was never really made.
 *
 * `exclusiveKey` closes that gap: callers dispatching a rate-sensitive line
 * pass a key scoped to the target (e.g. `taskId\0assetKey`), and only one
 * holder of that key may run at a time regardless of the other three layers.
 */

export interface ConcurrencyConfig {
  maxConcurrentSubagents: number;
  maxConcurrentPerTask: number;
  maxConcurrentPerProvider: number;
}

export const DEFAULT_CONCURRENCY: ConcurrencyConfig = {
  maxConcurrentSubagents: 4,
  maxConcurrentPerTask: 2,
  maxConcurrentPerProvider: 2,
};

/**
 * A counting semaphore with per-key sub-limits.
 */
export class ConcurrencyLimiter {
  private globalCount = 0;
  private readonly perTask = new Map<string, number>();
  private readonly perProvider = new Map<string, number>();
  /**
   * Exclusive keys currently held.
   *
   * `exclusiveHolders` answers "is this key taken, and by whom" for the
   * mutual-exclusion check; `exclusiveByTask` is the reverse index that lets
   * `release()` free the slot even when the caller omits the key. An exclusive
   * key is mutually exclusive by construction, so a Task holds at most one at a
   * time and the reverse mapping stays unambiguous.
   */
  private readonly exclusiveHolders = new Map<string, string>();
  private readonly exclusiveByTask = new Map<string, string>();
  private readonly waiters: Array<() => void> = [];

  private config: ConcurrencyConfig = { ...DEFAULT_CONCURRENCY };

  constructor(config: ConcurrencyConfig = DEFAULT_CONCURRENCY) {
    this.config = { ...config };
  }

  getConfig(): ConcurrencyConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<ConcurrencyConfig>): ConcurrencyConfig {
    this.config = { ...this.config, ...next };
    this.drain();
    return this.getConfig();
  }

  /**
   * Can a new agent start right now without exceeding a limit?
   *
   * `exclusiveKey` opts into target-side mutual exclusion: while any agent
   * holds that key, no other agent may start, even if every other layer has
   * room. Pass the same key for every rate-sensitive line against one target.
   */
  canAcquire(
    taskId: string,
    provider: string,
    taskLimitOverride?: number,
    exclusiveKey?: string,
  ): boolean {
    if (this.globalCount >= this.config.maxConcurrentSubagents) return false;
    const effectiveTaskLimit =
      taskLimitOverride !== undefined && Number.isFinite(taskLimitOverride)
        ? Math.min(this.config.maxConcurrentPerTask, Math.max(1, Math.floor(taskLimitOverride)))
        : this.config.maxConcurrentPerTask;
    if ((this.perTask.get(taskId) ?? 0) >= effectiveTaskLimit) {
      return false;
    }
    if ((this.perProvider.get(provider) ?? 0) >= this.config.maxConcurrentPerProvider) {
      return false;
    }
    if (exclusiveKey !== undefined && this.exclusiveHolders.has(exclusiveKey)) {
      return false;
    }
    return true;
  }

  /** Try to acquire a slot without waiting. */
  tryAcquire(
    taskId: string,
    provider: string,
    taskLimitOverride?: number,
    exclusiveKey?: string,
  ): boolean {
    if (!this.canAcquire(taskId, provider, taskLimitOverride, exclusiveKey)) return false;
    this.increment(taskId, provider, exclusiveKey);
    return true;
  }

  /** Wait until a slot is free, then take it (cancelling cleanly if `signal` aborts). */
  async acquire(
    taskId: string,
    provider: string,
    signal?: AbortSignal,
    taskLimitOverride?: number,
    exclusiveKey?: string,
  ): Promise<void> {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    while (!this.canAcquire(taskId, provider, taskLimitOverride, exclusiveKey)) {
      await this.waitForSlot(signal);
    }
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    this.increment(taskId, provider, exclusiveKey);
  }

  private waitForSlot(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(toAbortError(signal));
        return;
      }
      const onWake = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(onWake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(toAbortError(signal));
      };
      this.waiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Free a slot.
   *
   * `exclusiveKey` may be omitted: the limiter remembers which key the Task
   * took, so callers that cannot easily thread it through still release
   * correctly.
   */
  release(taskId: string, provider: string, exclusiveKey?: string): void {
    this.globalCount = Math.max(0, this.globalCount - 1);
    this.decrement(this.perTask, taskId);
    this.decrement(this.perProvider, provider);
    const key = exclusiveKey ?? this.exclusiveByTask.get(taskId);
    if (key !== undefined && this.exclusiveHolders.get(key) === taskId) {
      this.exclusiveHolders.delete(key);
      this.exclusiveByTask.delete(taskId);
    }
    this.drain();
  }

  private increment(taskId: string, provider: string, exclusiveKey?: string): void {
    this.globalCount++;
    this.perTask.set(taskId, (this.perTask.get(taskId) ?? 0) + 1);
    this.perProvider.set(provider, (this.perProvider.get(provider) ?? 0) + 1);
    if (exclusiveKey !== undefined) {
      this.exclusiveHolders.set(exclusiveKey, taskId);
      this.exclusiveByTask.set(taskId, exclusiveKey);
    }
  }

  private decrement(map: Map<string, number>, key: string): void {
    const next = (map.get(key) ?? 0) - 1;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }

  /** Wake waiters so they can re-check their own limits. */
  private drain(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) resolve();
  }

  get activeCount(): number {
    return this.globalCount;
  }

  stats(): {
    global: number;
    perTask: Record<string, number>;
    perProvider: Record<string, number>;
    exclusive: Record<string, string>;
  } {
    return {
      global: this.globalCount,
      perTask: Object.fromEntries(this.perTask),
      perProvider: Object.fromEntries(this.perProvider),
      exclusive: Object.fromEntries(this.exclusiveHolders),
    };
  }
}

/** Normalize an aborted `AbortSignal` into an `AbortError`. */
function toAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal?.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "Concurrency acquire aborted",
  );
  err.name = "AbortError";
  return err;
}
