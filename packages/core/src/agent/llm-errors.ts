/**
 * Structured error for LLM API failures surfaced out of Pi agent sessions.
 *
 * Kept in its own module (separate from `pi-runtime.ts`) so tests that mock
 * `pi-runtime.ts` still preserve the exact `LlmApiError` type and helpers.
 */
export class LlmApiError extends Error {
  readonly retryExhausted: boolean;
  readonly retryAttempts: number;

  constructor(
    message: string,
    options?: {
      retryExhausted?: boolean;
      retryAttempts?: number;
    },
  ) {
    super(message);
    this.name = "LlmApiError";
    this.retryExhausted = Boolean(options?.retryExhausted);
    this.retryAttempts = options?.retryAttempts ?? 0;
  }
}

/** Check whether `error` is an `LlmApiError`. */
export function isLlmApiError(error: unknown): error is LlmApiError {
  if (error instanceof LlmApiError) return true;
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "LlmApiError";
}

/** Check whether an LLM call failed after exhausting Pi's consecutive auto-retries. */
export function isLlmRetryExhaustedError(error: unknown): boolean {
  if (!isLlmApiError(error)) return false;
  return Boolean(error.retryExhausted);
}
