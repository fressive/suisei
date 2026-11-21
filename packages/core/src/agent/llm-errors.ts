export type LlmErrorKind = "retry_exhausted" | "quota_exhausted" | "auth_error" | "other";

const QUOTA_EXHAUSTED_PATTERN = new RegExp(
  [
    "已达到\\s*Token\\s*Plan\\s*用量上限",
    "Token\\s*Plan.*(?:上限|耗尽|用尽)",
    "套餐用量已用尽",
    "积分(?:不足|用尽)",
    "(?:购买|补充)积分",
    "请升级.*套餐",
    "\\(2056\\)",
    '"code"\\s*:\\s*"?(?:2056|1308)(?![0-9])',
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "Monthly usage limit reached",
    "insufficient_quota",
    "quota[ _-]?exceeded",
    "out of budget",
    "credit balance is too low",
    "exceeded your current quota",
    "usage limit reached",
    "billing(?:_not_active|_error|.{0,30}(?:limit|exhausted|disabled))",
    "insufficient\\s+(?:user\\s+)?balance",
    "balance\\s+(?:is\\s+)?(?:insufficient|too\\s+low|exhausted|depleted)",
    "top\\s*up.*balance",
    "账户?余额(?:不足|用尽|耗尽)",
  ].join("|"),
  "i",
);

const EXPLICIT_AUTH_ERROR_PATTERN = new RegExp(
  [
    "(?<![a-z0-9])401(?![a-z0-9])",
    "unauthorized",
    "invalid[ _-]?api[ _-]?key",
    "authentication[ _-]?(?:error|failed)",
    "invalid[ _-]?token",
    "permission_error",
  ].join("|"),
  "i",
);

const HTTP_403_PATTERN = /(?<![a-z0-9])403(?![a-z0-9])/;

const CONTENT_AUDIT_REJECT_PATTERN = new RegExp(
  [
    "内容审计",
    "命中风险规则",
    "content[ _-]?(?:filter|moderation|policy)",
    "safety[ _-]?filter",
    "invalid_request_error",
  ].join("|"),
  "i",
);

/**
 * Classify deterministic provider error messages that should fail fast or
 * pause scheduling instead of burning all round budgets.
 */
export function classifyLlmErrorMessage(
  message: string,
): "quota_exhausted" | "auth_error" | "other" {
  if (!message) return "other";
  if (QUOTA_EXHAUSTED_PATTERN.test(message)) {
    return "quota_exhausted";
  }
  if (EXPLICIT_AUTH_ERROR_PATTERN.test(message)) {
    return "auth_error";
  }
  if (HTTP_403_PATTERN.test(message) && !CONTENT_AUDIT_REJECT_PATTERN.test(message)) {
    return "auth_error";
  }
  return "other";
}

/**
 * Structured error for LLM API failures surfaced out of Pi agent sessions.
 *
 * Kept in its own module (separate from `pi-runtime.ts`) so tests that mock
 * `pi-runtime.ts` still preserve the exact `LlmApiError` type and helpers.
 */
export class LlmApiError extends Error {
  readonly retryExhausted: boolean;
  readonly retryAttempts: number;
  readonly kind: LlmErrorKind;
  readonly quotaExhausted: boolean;
  readonly authError: boolean;

  constructor(
    message: string,
    options?: {
      retryExhausted?: boolean;
      retryAttempts?: number;
      kind?: LlmErrorKind;
      quotaExhausted?: boolean;
      authError?: boolean;
    },
  ) {
    super(message);
    this.name = "LlmApiError";
    this.retryExhausted = Boolean(options?.retryExhausted);
    this.retryAttempts = options?.retryAttempts ?? 0;
    const classified = classifyLlmErrorMessage(message);
    this.quotaExhausted = Boolean(options?.quotaExhausted ?? classified === "quota_exhausted");
    this.authError = Boolean(
      options?.authError ?? (!this.quotaExhausted && classified === "auth_error"),
    );
    this.kind =
      options?.kind ??
      (this.quotaExhausted
        ? "quota_exhausted"
        : this.authError
          ? "auth_error"
          : this.retryExhausted
            ? "retry_exhausted"
            : "other");
  }
}

export const ADAPTIVE_THINKING_REQUIRED_RE =
  /requires adaptive thinking|thinking\.type=["']?disabled["']?.*not allowed|reasoning\.effort=none/i;

/**
 * Check whether an LLM error indicates the endpoint rejected disabled/none thinking
 * and requires adaptive thinking (`thinking.type="adaptive"` / non-`off` level).
 */
export function isAdaptiveThinkingRequiredError(message: string): boolean {
  return Boolean(message) && ADAPTIVE_THINKING_REQUIRED_RE.test(message);
}

/**
 * Patch a model descriptor so adaptive thinking is enabled and `off`/`minimal`
 * clamp upward rather than emitting `thinking.type="disabled"` or `reasoning_effort=none`.
 */
export function withAdaptiveThinkingSupport<
  T extends {
    api?: string;
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, unknown>;
    compat?: Record<string, unknown>;
  },
>(model: T): T {
  const nextMap = {
    ...model.thinkingLevelMap,
    off: null,
    ...(model.thinkingLevelMap?.["minimal"] === undefined ? { minimal: null } : {}),
  };
  return {
    ...model,
    reasoning: true,
    thinkingLevelMap: nextMap,
    ...(model.api === "anthropic-messages"
      ? {
          compat: {
            ...model.compat,
            forceAdaptiveThinking: true,
          },
        }
      : {}),
  };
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

/** Check whether an LLM call failed due to provider quota/plan/billing exhaustion. */
export function isLlmQuotaExhaustedError(error: unknown): boolean {
  if (!isLlmApiError(error)) return false;
  return Boolean(error.quotaExhausted || error.kind === "quota_exhausted");
}

/** Check whether an LLM call failed due to non-retryable API authentication/permission rejection. */
export function isLlmAuthError(error: unknown): boolean {
  if (!isLlmApiError(error)) return false;
  return Boolean(error.authError || error.kind === "auth_error");
}

/**
 * Check whether an LLM failure warrants aborting the current round and
 * deferring the task cleanly instead of spinning through remaining rounds.
 */
export function isLlmDeferrableError(error: unknown): boolean {
  return isLlmRetryExhaustedError(error) || isLlmQuotaExhaustedError(error);
}
