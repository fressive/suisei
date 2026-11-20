import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  classifyLlmErrorMessage,
  LlmApiError,
  isLlmApiError,
  isLlmAuthError,
  isLlmDeferrableError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
} from "./llm-errors.ts";
import { createSandboxedBuiltinTools, type SubagentSandboxOptions } from "./sandbox-tools.ts";

export {
  classifyLlmErrorMessage,
  LlmApiError,
  isLlmApiError,
  isLlmAuthError,
  isLlmDeferrableError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
};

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
  /** Optional Subagent filesystem/bash sandbox policy overriding built-in file/shell tools. */
  sandbox?: SubagentSandboxOptions;
  /** Whether to load the bundled `pi-web-access` Pi extension (`web_search`, `fetch_content`, etc.). */
  enableWebAccess?: boolean;
  /** Additional Pi extension file/directory paths to load for this session. */
  additionalExtensionPaths?: string[];
  /** Additional Pi Skill file/directory paths (`SKILL.md`) to load for this session. */
  additionalSkillPaths?: string[];
  /** Whether to persist the session to disk. Defaults to false. */
  persist?: boolean;
}

let cachedPiWebAccessPath: string | null | undefined;

/**
 * Resolve the installed `pi-web-access` Pi extension entrypoint (`dist` directory
 * or package root), returning `undefined` if the optional package is unavailable.
 */
export function resolvePiWebAccessExtensionPath(): string | undefined {
  if (cachedPiWebAccessPath !== undefined) {
    return cachedPiWebAccessPath ?? undefined;
  }
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve("pi-web-access/package.json");
    const pkgRoot = dirname(pkgJsonPath);
    const distDir = join(pkgRoot, "dist");
    const resolved = existsSync(join(distDir, "index.js")) ? distDir : pkgRoot;
    cachedPiWebAccessPath = resolved;
    return resolved;
  } catch {
    cachedPiWebAccessPath = null;
    return undefined;
  }
}

export interface AgentSessionHandle {
  session: AgentSession;
  /** Whether the resolved session model declares `"image"` input capability (`undefined` if unknown). */
  supportsImages?: boolean;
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

  let resourceLoader: DefaultResourceLoader | undefined;
  const trimmedSystemPrompt = options.systemPrompt?.trim();
  const disableTools = Array.isArray(options.tools) && options.tools.length === 0;
  const extensionPaths: string[] = [];
  const skillPaths: string[] = [];
  if (!disableTools) {
    if (options.enableWebAccess) {
      const webAccessPath = resolvePiWebAccessExtensionPath();
      if (webAccessPath) extensionPaths.push(webAccessPath);
    }
    for (const extPath of options.additionalExtensionPaths ?? []) {
      if (extPath && !extensionPaths.includes(extPath)) {
        extensionPaths.push(extPath);
      }
    }
    for (const skillPath of options.additionalSkillPaths ?? []) {
      if (skillPath && !skillPaths.includes(skillPath)) {
        skillPaths.push(skillPath);
      }
    }
  }
  if (trimmedSystemPrompt || disableTools || extensionPaths.length > 0 || skillPaths.length > 0) {
    resourceLoader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: getAgentDir(),
      ...(disableTools ? { noExtensions: true, noSkills: true } : {}),
      ...(extensionPaths.length > 0 ? { additionalExtensionPaths: extensionPaths } : {}),
      ...(skillPaths.length > 0 ? { additionalSkillPaths: skillPaths } : {}),
      ...(trimmedSystemPrompt
        ? { appendSystemPromptOverride: (base) => [...base, trimmedSystemPrompt] }
        : {}),
    });
    await resourceLoader.reload();
  }

  const useSandboxedBuiltins = Boolean(options.sandbox && options.tools === undefined);
  const customTools = useSandboxedBuiltins
    ? [
        ...createSandboxedBuiltinTools(options.cwd, options.sandbox!),
        ...(options.customTools ?? []),
      ]
    : options.customTools;

  const { session } = await createAgentSession({
    cwd: options.cwd,
    ...(modelRuntime ? { modelRuntime } : {}),
    ...(sessionManager ? { sessionManager } : {}),
    ...(resourceLoader ? { resourceLoader } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedThinking ? { thinkingLevel: resolvedThinking as never } : {}),
    ...(useSandboxedBuiltins
      ? { noTools: "builtin" as const }
      : options.tools
        ? { tools: options.tools }
        : {}),
    ...(customTools ? { customTools } : {}),
  });

  const activeModel = resolvedModel ?? session.model;
  const supportsImages = Array.isArray(activeModel?.input)
    ? activeModel.input.includes("image")
    : undefined;

  return {
    session,
    ...(supportsImages !== undefined ? { supportsImages } : {}),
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

export interface SessionFailure {
  failed: boolean;
  stopReason?: string;
  errorMessage?: string;
}

/**
 * Inspect the session's message log for a terminal model error.
 *
 * Only the *last* assistant message counts: an earlier turn may have errored
 * and been retried successfully by Pi, in which case the run is fine.
 * `stopReason === "aborted"` is deliberately not a failure — an operator
 * stop is a deliberate interruption, and the orchestrator has a dedicated
 * path for it.
 *
 * Some providers report the failure only through `errorMessage` without
 * setting `stopReason`, so a non-empty error message on the final assistant
 * message is also a failure.
 */
export function describeSessionFailure(session: { messages: readonly unknown[] }): SessionFailure {
  const messages = session.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    if (msg["role"] !== "assistant") continue;

    const stopReason = typeof msg["stopReason"] === "string" ? msg["stopReason"] : undefined;
    const errorMessage =
      typeof msg["errorMessage"] === "string" && msg["errorMessage"].trim().length > 0
        ? msg["errorMessage"]
        : undefined;

    if (stopReason === "error") {
      return {
        failed: true,
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
      };
    }
    if (errorMessage) {
      return {
        failed: true,
        ...(stopReason ? { stopReason } : {}),
        errorMessage,
      };
    }
    return { failed: false, ...(stopReason ? { stopReason } : {}) };
  }
  return { failed: false };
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
      errorMessage?: unknown;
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
      // Do not waste 14s+ backing off on deterministic quota/plan exhaustion or auth failures.
      const errorMsg = typeof record.errorMessage === "string" ? record.errorMessage : "";
      if (errorMsg && classifyLlmErrorMessage(errorMsg) !== "other") {
        queueMicrotask(() => {
          (handle.session as { abortRetry?: () => void }).abortRetry?.();
        });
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

  const failure = describeSessionFailure(handle.session);
  if (failure.failed) {
    const detail = failure.errorMessage?.trim() || "LLM API 调用失败";
    throw new LlmApiError(detail, {
      retryExhausted: autoRetryFailed,
      retryAttempts,
    });
  }

  return handle.lastText() ?? "";
}
