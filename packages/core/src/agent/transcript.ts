import type { AgentSessionHandle } from "./pi-runtime.ts";
import { summarizeMessagesTokenUsage } from "./usage.ts";
import type { AgentMessageBlock, AgentTranscriptMessage, TokenUsageSummary } from "../types.ts";

const MAX_BLOCK_CHARS = 65_536;
const MAX_IMAGE_DATA_CHARS = 65_536;

/**
 * The budget for one stored transcript.
 *
 * A per-block cap is not enough: an agent run can hold hundreds of messages,
 * and a long run's transcript reached 577 KB — which made `agent_runs` 92%
 * of the database and, because SQLite sorts those rows through a temp file,
 * turned a slow query into a fatal `disk I/O error`.
 *
 * The budget applies to the whole transcript. When it is exceeded, the
 * **oldest** messages are dropped: the beginning of a run carries the setup
 * and the plan, but the recent turns are what an operator reads.
 */
const MAX_TRANSCRIPT_CHARS = 128_000;

/** Drop the oldest messages until the transcript fits the budget. */
function trimToBudget(messages: AgentTranscriptMessage[]): AgentTranscriptMessage[] {
  let total = 0;
  for (const message of messages) {
    total += JSON.stringify(message).length;
  }
  if (total <= MAX_TRANSCRIPT_CHARS) return messages;

  // Walk from the end, keeping the newest messages.
  const kept: AgentTranscriptMessage[] = [];
  let keptTotal = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const size = JSON.stringify(message).length;
    if (keptTotal + size > MAX_TRANSCRIPT_CHARS) break;
    kept.push(message);
    keptTotal += size;
  }
  kept.reverse();

  // Keep the system prompt: it explains the run's setup and is small.
  const system = messages.find((message) => message.role === "system");
  if (system && !kept.includes(system)) {
    kept.unshift(system);
  }
  return kept;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateText(text: string, limit = MAX_BLOCK_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]`;
}

function extractBlocks(content: unknown): AgentMessageBlock[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: truncateText(content) }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks: AgentMessageBlock[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const type = item.type;
    if (type === "text" && typeof item.text === "string") {
      blocks.push({ type: "text", text: truncateText(item.text) });
    } else if (type === "thinking" && typeof item.thinking === "string") {
      blocks.push({
        type: "thinking",
        thinking: truncateText(item.thinking),
        ...(typeof item.redacted === "boolean" ? { redacted: item.redacted } : {}),
      });
    } else if (type === "toolCall" && typeof item.name === "string") {
      blocks.push({
        type: "toolCall",
        id: typeof item.id === "string" ? item.id : "",
        name: item.name,
        arguments: isRecord(item.arguments) ? item.arguments : {},
      });
    } else if (type === "image") {
      const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";
      const data =
        typeof item.data === "string" && item.data.length <= MAX_IMAGE_DATA_CHARS
          ? item.data
          : undefined;
      blocks.push({
        type: "image",
        mimeType,
        ...(data !== undefined ? { data } : {}),
      });
    }
  }
  return blocks;
}

function extractUsage(raw: unknown): AgentTranscriptMessage["usage"] | undefined {
  if (!isRecord(raw)) return undefined;
  const input = typeof raw.input === "number" ? raw.input : 0;
  const output = typeof raw.output === "number" ? raw.output : 0;
  const cacheRead = typeof raw.cacheRead === "number" ? raw.cacheRead : undefined;
  const cacheWrite = typeof raw.cacheWrite === "number" ? raw.cacheWrite : undefined;
  const reasoning = typeof raw.reasoning === "number" ? raw.reasoning : undefined;
  const totalTokens =
    typeof raw.totalTokens === "number"
      ? raw.totalTokens
      : input + output + (cacheRead ?? 0) + (cacheWrite ?? 0);

  let cost: number | undefined;
  if (typeof raw.cost === "number") {
    cost = raw.cost;
  } else if (isRecord(raw.cost) && typeof raw.cost.total === "number") {
    cost = raw.cost.total;
  }

  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens,
    ...(cost !== undefined ? { cost } : {}),
  };
}

function formatSystemSections(sections: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(sections)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    parts.push(key === "preamble" ? trimmed : `<${key}>\n${trimmed}\n</${key}>`);
  }
  return parts.join("\n\n");
}

function formatSystemMessageContent(msg: Record<string, unknown>): string {
  const chunks: string[] = [];
  if (isRecord(msg.sections)) {
    const formatted = formatSystemSections(msg.sections);
    if (formatted) chunks.push(formatted);
  }
  const added = Array.isArray(msg.toolsAdded)
    ? msg.toolsAdded
        .map((t) => (isRecord(t) && typeof t.name === "string" ? t.name : typeof t === "string" ? t : ""))
        .filter(Boolean)
    : [];
  const removed = Array.isArray(msg.toolsRemoved)
    ? msg.toolsRemoved
        .map((t) => (isRecord(t) && typeof t.name === "string" ? t.name : typeof t === "string" ? t : ""))
        .filter(Boolean)
    : [];
  if (added.length > 0 || removed.length > 0) {
    const parts: string[] = [];
    if (added.length > 0) parts.push(`+tools: ${added.join(", ")}`);
    if (removed.length > 0) parts.push(`-tools: ${removed.join(", ")}`);
    chunks.push(`[${parts.join(" | ")}]`);
  }
  return chunks.join("\n\n");
}

/**
 * Convert Pi SDK `AgentSession.messages` into Suisei's persisted transcript format
 * without applying the 128 KB storage trim, so cumulative usage accounting sees every turn.
 */
function serializeAgentMessagesRaw(
  messages: readonly unknown[],
  systemPromptFallback?: string | null,
): AgentTranscriptMessage[] {
  const out: AgentTranscriptMessage[] = [];
  const trimmedFallback = systemPromptFallback?.trim() || "";
  let usedSystemFallback = false;

  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const rawRole = msg.role;
    const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();

    let role: AgentTranscriptMessage["role"];
    let blocks = extractBlocks(msg.content);

    if (
      rawRole === "system" ||
      rawRole === "user" ||
      rawRole === "assistant" ||
      rawRole === "toolResult"
    ) {
      role = rawRole;
      if (role === "system" && blocks.length === 0) {
        const extra = formatSystemMessageContent(msg);
        if (extra) {
          blocks = [{ type: "text", text: truncateText(extra) }];
        } else if (!usedSystemFallback && trimmedFallback) {
          blocks = [{ type: "text", text: truncateText(trimmedFallback) }];
          usedSystemFallback = true;
        }
      }
    } else if (rawRole === "bashExecution") {
      role = "system";
      const command = typeof msg.command === "string" ? msg.command : "";
      const output = typeof msg.output === "string" ? msg.output : "";
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
      const rendered = [
        command ? `$ ${command}` : "",
        exitCode !== undefined ? `(exit=${exitCode})` : "",
        output,
      ]
        .filter(Boolean)
        .join("\n");
      if (rendered) blocks = [{ type: "text", text: truncateText(rendered) }];
    } else if (
      (rawRole === "branchSummary" || rawRole === "compactionSummary") &&
      typeof msg.summary === "string"
    ) {
      role = "system";
      if (msg.summary.trim()) {
        blocks = [{ type: "text", text: truncateText(msg.summary) }];
      }
    } else if (typeof rawRole === "string" && "content" in msg) {
      role = "system";
      if (blocks.length === 0) continue;
    } else {
      continue;
    }

    const usage = extractUsage(msg.usage);

    const entry: AgentTranscriptMessage = {
      role,
      timestamp,
      blocks,
      ...(typeof msg.model === "string" ? { model: msg.model } : {}),
      ...(typeof msg.provider === "string" ? { provider: msg.provider } : {}),
      ...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
      ...(typeof msg.errorMessage === "string"
        ? { errorMessage: truncateText(msg.errorMessage, 4096) }
        : {}),
      ...(typeof msg.durationMs === "number" ? { durationMs: msg.durationMs } : {}),
      ...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
      ...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
      ...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
      ...(usage ? { usage } : {}),
    };

    out.push(entry);
  }

  if (trimmedFallback && !usedSystemFallback) {
    const hasNonEmptySystem = out.some(
      (entry) => entry.role === "system" && entry.blocks.length > 0,
    );
    if (!hasNonEmptySystem) {
      out.unshift({
        role: "system",
        timestamp: out[0]?.timestamp ?? Date.now(),
        blocks: [{ type: "text", text: truncateText(trimmedFallback) }],
      });
    }
  }

  return out;
}

/**
 * Convert Pi SDK `AgentSession.messages` into Suisei's persisted transcript format.
 * Preserves thinking blocks, tool calls, tool results, usage, timings, and errors
 * while capping oversized outputs so SQLite storage remains bounded.
 */
export function serializeAgentMessages(
  messages: readonly unknown[],
  systemPrompt?: string | null,
): AgentTranscriptMessage[] {
  return trimToBudget(serializeAgentMessagesRaw(messages, systemPrompt));
}

/**
 * Serialize a Pi session transcript for persistence together with the untruncated
 * `TokenUsageSummary` computed prior to `trimToBudget` (so long runs >128 KB do not
 * lose early turn token counts).
 */
export function serializeAgentTranscript(
  messages: readonly unknown[],
  model?: string | null,
  systemPrompt?: string | null,
): { messages: AgentTranscriptMessage[]; tokenUsage: TokenUsageSummary } {
  const raw = serializeAgentMessagesRaw(messages, systemPrompt);
  return {
    messages: trimToBudget(raw),
    tokenUsage: summarizeMessagesTokenUsage(raw, model ?? null),
  };
}

/**
 * Serialize an active `AgentSessionHandle` including its resolved `session.systemPrompt`
 * fallback (Pi SDK stores structured prompts in `system.sections` or projects them via
 * `session.systemPrompt` rather than placing plain text in `system.content`).
 */
export function serializeSessionTranscript(
  handle: AgentSessionHandle,
  model?: string | null,
): { messages: AgentTranscriptMessage[]; tokenUsage: TokenUsageSummary } {
  let systemPrompt: string | undefined;
  try {
    const raw = (handle.session as { systemPrompt?: unknown }).systemPrompt;
    if (typeof raw === "string") systemPrompt = raw;
  } catch {
    // Some unit-test mock sessions omit or throw on `systemPrompt` getter.
  }
  return serializeAgentTranscript(handle.session.messages, model, systemPrompt);
}

/** Merge primary and follow-up transcripts while staying within the storage budget. */
export function mergeAgentTranscripts(
  base: AgentTranscriptMessage[],
  extra: AgentTranscriptMessage[],
): AgentTranscriptMessage[] {
  if (extra.length === 0) return base;
  return trimToBudget([...base, ...extra]);
}

/**
 * Subscribe to Pi session turn/tool boundaries and emit the latest serialized
 * transcript (plus untruncated token usage) so UI observers and metrics stay accurate.
 */
export function trackSessionTranscript(
  handle: AgentSessionHandle,
  onMessages: (messages: AgentTranscriptMessage[], tokenUsage: TokenUsageSummary) => void,
  model?: string | null,
): () => void {
  return handle.session.subscribe((event) => {
    if (
      event.type === "message_end" ||
      event.type === "tool_execution_end" ||
      event.type === "agent_end"
    ) {
      const snapshot = serializeSessionTranscript(handle, model);
      onMessages(snapshot.messages, snapshot.tokenUsage);
    }
  });
}
