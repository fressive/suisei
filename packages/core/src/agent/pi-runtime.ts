import {
  createAgentSession,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { LlmApiError, isLlmApiError, isLlmRetryExhaustedError } from "./llm-errors.ts";

export { LlmApiError, isLlmApiError, isLlmRetryExhaustedError };

/**
 * Pi session factory.
 *
 * Suisei uses the Pi SDK in-process (spec §1.1) — never the CLI as a
 * subprocess — so the orchestrator can read the structured event stream and
 * drive the session directly.
 *
 * Isolation between Tasks comes from `cwd`: each Subagent runs inside its own
 * Task workspace directory (spec §3.4), so agents cannot see each other's
 * files.
 */

export interface PiSessionOptions {
  /** Working directory — the Task workspace. */
  cwd: string;
  /** Override the model (e.g. `"openai/gpt-5"` or bare `"gpt-5"`). */
  model?: string;
  /** Pre-resolved Pi Model object (takes precedence over `model` string). */
  resolvedModel?: CreateAgentSessionOptions["model"];
  /** Shared Pi ModelRuntime (with persisted custom providers & API keys). */
  modelRuntime?: ModelRuntime;
  /** Override the thinking level. */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /** Extra system prompt appended to Pi's default. */
  systemPrompt?: string;
  /** Tool allowlist. Defaults to read/write/bash — Suisei agents need shell access. */
  tools?: string[];
  /** Extra tools to register alongside the built-ins. */
  customTools?: ToolDefinition[];
  /** Whether to persist the session to disk. Defaults to false. */
  persist?: boolean;
}

export interface AgentSessionHandle {
  session: AgentSession;
  /** The last assistant text, used as the structured-output carrier. */
  lastText(): string | undefined;
  /** Abort the current run and wait for the session to go idle. */
  abort(): Promise<void>;
  dispose(): void;
}

/**
 * Create a Pi session for a Subagent.
 *
 * `SessionManager.inMemory()` is the default: the Pi session is an execution
 * trace, not the source of truth. Facts live in the Fact graph (spec §5.2).
 */
export async function createSubagentSession(
  options: PiSessionOptions,
): Promise<AgentSessionHandle> {
  const sessionManager = options.persist ? undefined : SessionManager.inMemory();
  const needsCustomResolution = Boolean(!options.resolvedModel && options.model);
  const modelRuntime =
    options.modelRuntime ??
    (needsCustomResolution ? await ModelRuntime.create({ allowModelNetwork: false }) : undefined);

  let resolvedModel = options.resolvedModel;
  let resolvedThinking: string | undefined = options.thinkingLevel;

  if (!resolvedModel && options.model && modelRuntime) {
    const resolved = resolveCliModel({
      cliModel: options.model,
      ...(options.thinkingLevel ? { cliThinking: options.thinkingLevel } : {}),
      modelRuntime,
    });
    if (resolved.error || !resolved.model) {
      throw new Error(resolved.error ?? `无法解析模型 "${options.model}"`);
    }
    resolvedModel = resolved.model;
    if (!resolvedThinking && resolved.thinkingLevel) {
      resolvedThinking = resolved.thinkingLevel;
    }
  }

  const { session } = await createAgentSession({
    cwd: options.cwd,
    ...(modelRuntime ? { modelRuntime } : {}),
    ...(sessionManager ? { sessionManager } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedThinking ? { thinkingLevel: resolvedThinking as never } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.customTools ? { customTools: options.customTools } : {}),
  });

  return {
    session,
    lastText: () => session.getLastAssistantText(),
    abort: async () => {
      await session.abort();
    },
    dispose: () => session.dispose(),
  };
}

/** Check whether an error came from aborting an operation via `AbortSignal`. */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name !== "AbortError") {
      reason.name = "AbortError";
    }
    return reason;
  }
  const error = new Error(typeof reason === "string" && reason ? reason : "aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Run a prompt on `handle` while honoring an external `AbortSignal`.
 *
 * When `signal` fires, the underlying Pi session is aborted and an
 * `AbortError` is thrown so callers can cleanly record the interruption.
 */
export async function runAbortablePrompt(
  handle: AgentSessionHandle,
  prompt: string,
  signal?: AbortSignal,
  onText?: (delta: string) => void,
): Promise<string> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  if (!signal) {
    return runPrompt(handle, prompt, onText);
  }
  const onAbort = (): void => {
    void handle.abort().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const text = await runPrompt(handle, prompt, onText);
    if (signal.aborted) {
      throw createAbortError(signal.reason);
    }
    return text;
  } catch (error) {
    if (signal.aborted) {
      throw createAbortError(signal.reason);
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function findLastAssistantOutcome(
  messages: AgentSession["messages"],
): { stopReason?: string; errorMessage?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as
      | { role?: unknown; stopReason?: unknown; errorMessage?: unknown }
      | undefined;
    if (msg?.role === "assistant") {
      return {
        ...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
        ...(typeof msg.errorMessage === "string" ? { errorMessage: msg.errorMessage } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Run a prompt to completion and return the final assistant text.
 *
 * `prompt()` resolves when the run finishes, including Pi's own retries.
 * When the session finishes with `stopReason === "error"`, throws
 * `LlmApiError` (carrying whether Pi's consecutive auto-retries were exhausted)
 * instead of silently returning an empty string.
 */
export async function runPrompt(
  handle: AgentSessionHandle,
  prompt: string,
  onText?: (delta: string) => void,
): Promise<string> {
  let autoRetryFailed = false;
  let retryAttempts = 0;

  const unsubscribe = handle.session.subscribe((event) => {
    const record = event as {
      type?: unknown;
      assistantMessageEvent?: { type?: unknown; delta?: unknown };
      attempt?: unknown;
      success?: unknown;
    };
    if (
      onText &&
      record.type === "message_update" &&
      record.assistantMessageEvent?.type === "text_delta" &&
      typeof record.assistantMessageEvent.delta === "string"
    ) {
      onText(record.assistantMessageEvent.delta);
      return;
    }
    if (record.type === "auto_retry_start") {
      autoRetryFailed = false;
      const attempt = Number(record.attempt);
      if (Number.isFinite(attempt) && attempt > retryAttempts) {
        retryAttempts = attempt;
      }
      return;
    }
    if (record.type === "auto_retry_end") {
      if (record.success === true) {
        // Pi resets its consecutive retry counter after any successful turn.
        autoRetryFailed = false;
        retryAttempts = 0;
      } else {
        autoRetryFailed = true;
        const attempt = Number(record.attempt);
        if (Number.isFinite(attempt) && attempt > retryAttempts) {
          retryAttempts = attempt;
        }
      }
    }
  });
  try {
    await handle.session.prompt(prompt);
  } finally {
    unsubscribe();
  }

  const lastAssistant = findLastAssistantOutcome(handle.session.messages);
  if (lastAssistant?.stopReason === "error") {
    const detail = lastAssistant.errorMessage?.trim() || "LLM API 调用失败";
    throw new LlmApiError(detail, {
      retryExhausted: autoRetryFailed,
      retryAttempts,
    });
  }

  return handle.lastText() ?? "";
}
