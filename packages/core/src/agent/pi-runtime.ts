import {
  createAgentSession,
  SessionManager,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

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
  /** Override the model. */
  model?: string;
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

  const { session } = await createAgentSession({
    cwd: options.cwd,
    ...(sessionManager ? { sessionManager } : {}),
    ...(options.model ? { model: options.model as never } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel as never } : {}),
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

/**
 * Run a prompt to completion and return the final assistant text.
 *
 * `prompt()` resolves when the run finishes, including Pi's own retries.
 */
export async function runPrompt(
  handle: AgentSessionHandle,
  prompt: string,
  onText?: (delta: string) => void,
): Promise<string> {
  const unsubscribe = handle.session.subscribe((event) => {
    if (
      onText &&
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      onText(event.assistantMessageEvent.delta);
    }
  });
  try {
    await handle.session.prompt(prompt);
  } finally {
    unsubscribe();
  }
  return handle.lastText() ?? "";
}
