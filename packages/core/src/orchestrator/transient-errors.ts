/**
 * Provider faults that are worth retrying at the dispatch layer.
 *
 * Pi already retries by HTTP status (408/409/429/5xx), but a shared-tier
 * endpoint fails in ways that never surface as a status code:
 *
 * - the upstream proxy truncates the SSE stream mid-chunk, so the bundled
 *   OpenAI SDK's `JSON.parse` throws `Error reading response: malformed
 *   server-sent event JSON.` — a `SyntaxError`, not an `APIError`;
 * - the socket dies between chunks (`terminated`, `socket hang up`);
 * - the gateway answers 200 and then yields an error event.
 *
 * None of those are retried anywhere: they propagate out of `session.prompt`
 * and kill the run in seconds, discarding everything the Subagent had done.
 * On a saturated pool that is the dominant failure mode — one 39-minute
 * window lost 19 runs to it — so treat it as transient at our own layer.
 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /malformed server-sent event JSON/i,
  /malformed newline-delimited JSON/i,
  /Error reading response/i,
  /group_rpm_exceeded/i,
  /socket hang up/i,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE/i,
  /fetch failed/i,
  /^(?:terminated|other side closed)$/i,
  /\b(?:429|500|502|503|504)\b.*(?:too many requests|unavailable|bad gateway|timeout)/i,
  /overloaded|rate.?limit|capacity/i,
];

/**
 * Whether a failure message describes a transient provider fault.
 *
 * Deliberately narrow: an authentication failure, a malformed tool argument,
 * or a genuine model error must NOT be retried, because retrying burns the
 * time budget without changing the outcome.
 */
export function isTransientProviderError(message: string | undefined): boolean {
  if (!message) return false;
  const text = message.trim();
  if (text.length === 0) return false;
  // A bad key or a rejected request will fail identically on every attempt.
  if (/API_KEY_REQUIRED|invalid.?api.?key|unauthorized|invalid_request_error/i.test(text)) {
    return false;
  }
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Backoff before the n-th retry (1-based): 10s, 30s, 60s, then 60s. */
export function transientRetryDelayMs(attempt: number): number {
  const schedule = [10_000, 30_000, 60_000];
  const index = Math.min(Math.max(attempt, 1), schedule.length) - 1;
  return schedule[index] ?? 60_000;
}

/**
 * Sleep that gives up early when the run is aborted.
 *
 * Returns `false` when the signal fired, so the caller can stop retrying
 * instead of sleeping through a cancellation.
 */
export async function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(true), ms);
    const onAbort = (): void => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Prompt used to resume a turn whose stream died.
 *
 * The session transcript is intact — only the in-flight response was lost —
 * so the cheapest recovery is to ask for a continuation rather than to
 * restart the whole exploration.
 */
export const TRANSIENT_RESUME_PROMPT =
  "上一条回复在传输中被服务端截断，没有收到完整结果。请从中断处继续，不要重复已经完成的步骤。";
