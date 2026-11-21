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

/**
 * Convert Pi SDK `AgentSession.messages` into Suisei's persisted transcript format
 * without applying the 128 KB storage trim, so cumulative usage accounting sees every turn.
 */
function serializeAgentMessagesRaw(messages: readonly unknown[]): AgentTranscriptMessage[] {
  const out: AgentTranscriptMessage[] = [];

  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const rawRole = msg.role;
    const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();

    let role: AgentTranscriptMessage["role"];
    if (
      rawRole === "system" ||
      rawRole === "user" ||
      rawRole === "assistant" ||
      rawRole === "toolResult"
    ) {
      role = rawRole;
    } else if (typeof rawRole === "string" && "content" in msg) {
      role = "system";
    } else {
      continue;
    }

    const blocks = extractBlocks(msg.content);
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

  return out;
}

/**
 * Convert Pi SDK `AgentSession.messages` into Suisei's persisted transcript format.
 * Preserves thinking blocks, tool calls, tool results, usage, timings, and errors
 * while capping oversized outputs so SQLite storage remains bounded.
 */
export function serializeAgentMessages(messages: readonly unknown[]): AgentTranscriptMessage[] {
  return trimToBudget(serializeAgentMessagesRaw(messages));
}

/**
 * Serialize a Pi session transcript for persistence together with the untruncated
 * `TokenUsageSummary` computed prior to `trimToBudget` (so long runs >128 KB do not
 * lose early turn token counts).
 */
export function serializeAgentTranscript(
  messages: readonly unknown[],
  model?: string | null,
): { messages: AgentTranscriptMessage[]; tokenUsage: TokenUsageSummary } {
  const raw = serializeAgentMessagesRaw(messages);
  return {
    messages: trimToBudget(raw),
    tokenUsage: summarizeMessagesTokenUsage(raw, model ?? null),
  };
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
      const snapshot = serializeAgentTranscript(handle.session.messages, model);
      onMessages(snapshot.messages, snapshot.tokenUsage);
    }
  });
}
