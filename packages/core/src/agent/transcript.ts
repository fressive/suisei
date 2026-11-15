import type { AgentSessionHandle } from "./pi-runtime.ts";
import type { AgentMessageBlock, AgentTranscriptMessage } from "../types.ts";

const MAX_BLOCK_CHARS = 65_536;
const MAX_IMAGE_DATA_CHARS = 65_536;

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
  const reasoning = typeof raw.reasoning === "number" ? raw.reasoning : undefined;
  const totalTokens =
    typeof raw.totalTokens === "number" ? raw.totalTokens : input + output + (reasoning ?? 0);

  let cost: number | undefined;
  if (typeof raw.cost === "number") {
    cost = raw.cost;
  } else if (isRecord(raw.cost) && typeof raw.cost.total === "number") {
    cost = raw.cost.total;
  }

  return {
    input,
    output,
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens,
    ...(cost !== undefined ? { cost } : {}),
  };
}

/**
 * Convert Pi SDK `AgentSession.messages` into Suisei's persisted transcript format.
 * Preserves thinking blocks, tool calls, tool results, usage, timings, and errors
 * while capping oversized outputs so SQLite storage remains bounded.
 */
export function serializeAgentMessages(messages: readonly unknown[]): AgentTranscriptMessage[] {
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
 * Subscribe to Pi session turn/tool boundaries and emit the latest serialized
 * transcript so UI observers can inspect conversation history, thinking blocks,
 * and tool calls while an agent is actively running.
 */
export function trackSessionTranscript(
  handle: AgentSessionHandle,
  onMessages: (messages: AgentTranscriptMessage[]) => void,
): () => void {
  return handle.session.subscribe((event) => {
    if (
      event.type === "message_end" ||
      event.type === "tool_execution_end" ||
      event.type === "agent_end"
    ) {
      onMessages(serializeAgentMessages(handle.session.messages));
    }
  });
}
