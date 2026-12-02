import { describe, expect, it } from "vitest";
import { serializeAgentMessages, serializeAgentTranscript } from "../agent/transcript.ts";

/**
 * Transcript size.
 *
 * A per-block cap is not enough: an agent run can hold hundreds of
 * messages. A long run reached 577 KB, which made `agent_runs` 92% of the
 * database and turned a slow query into a fatal `disk I/O error` (SQLite
 * sorts those rows through a temp file).
 */
describe("transcript budget", () => {
  /** Build a Pi-shaped message with a text block of the given size. */
  const message = (role: string, chars: number) => ({
    role,
    timestamp: 1_700_000_000_000,
    content: [{ type: "text", text: "x".repeat(chars) }],
  });

  it("keeps a transcript under the budget", () => {
    const messages = Array.from({ length: 200 }, (_, i) =>
      message(i === 0 ? "system" : "assistant", 3_000),
    );

    const serialized = serializeAgentMessages(messages);
    const bytes = JSON.stringify(serialized).length;

    expect(bytes).toBeLessThanOrEqual(200_000);
    // The original was 200 × 3000 = 600 KB.
    expect(bytes).toBeLessThan(600_000);
  });

  it("keeps the newest messages when it trims", () => {
    const messages = [
      message("system", 10),
      ...Array.from({ length: 100 }, () => message("assistant", 3_000)),
    ];

    const serialized = serializeAgentMessages(messages);
    const total = JSON.stringify(serialized).length;
    expect(total).toBeLessThan(200_000);

    // The last message must survive — that is what an operator reads.
    const last = serialized[serialized.length - 1];
    expect(last?.blocks[0]?.text).toHaveLength(3_000);
  });

  it("keeps the system prompt when it trims", () => {
    const messages = [
      message("system", 10),
      ...Array.from({ length: 100 }, () => message("assistant", 3_000)),
    ];

    const serialized = serializeAgentMessages(messages);
    expect(serialized[0]?.role).toBe("system");
  });

  it("leaves a small transcript untouched", () => {
    const messages = [message("system", 10), message("user", 50), message("assistant", 100)];
    const serialized = serializeAgentMessages(messages);
    expect(serialized).toHaveLength(3);
  });

  it("caps a single oversized block", () => {
    const messages = [message("assistant", 500_000)];
    const serialized = serializeAgentMessages(messages);
    const text = serialized[0]?.blocks[0]?.text ?? "";
    expect(text.length).toBeLessThan(100_000);
    expect(text).toContain("truncated");
  });

  it("computes cumulative tokenUsage before trimming transcripts exceeding 128 KB", () => {
    const messages = [
      message("system", 20),
      ...Array.from({ length: 20 }, (_, i) => ({
        role: "assistant",
        timestamp: 1_700_000_000_000 + i,
        content: [{ type: "thinking", thinking: "t".repeat(12_000) }],
        model: "minimax/MiniMax-M3.1-Flash",
        usage: {
          input: 100,
          output: 200,
          cacheRead: 1_000,
          reasoning: 150,
          totalTokens: 1_300,
        },
      })),
    ];

    const snapshot = serializeAgentTranscript(messages, "minimax/MiniMax-M3.1-Flash");
    // Trimmed stored transcript drops oldest turns to stay within 128 KB budget.
    expect(snapshot.messages.length).toBeLessThan(messages.length);
    // Token usage reflects all 20 turns rather than shrinking with trimmed messages.
    expect(snapshot.tokenUsage.total.calls).toBe(20);
    expect(snapshot.tokenUsage.total.input).toBe(2_000);
    expect(snapshot.tokenUsage.total.output).toBe(4_000);
    expect(snapshot.tokenUsage.total.cacheRead).toBe(20_000);
    expect(snapshot.tokenUsage.total.reasoning).toBe(3_000);
    expect(snapshot.tokenUsage.total.totalTokens).toBe(26_000);
  });

  it("extracts Pi structured system.sections and falls back to session.systemPrompt when content is empty", () => {
    const messagesWithSections = [
      {
        role: "system",
        content: "",
        sections: {
          preamble: "You are a helpful pentest subagent.",
          guidelines: "Follow strict evidence discipline.",
          unchanged: null,
        },
        timestamp: 1_700_000_000_000,
      },
      { role: "user", content: "Explore port 8080", timestamp: 1_700_000_000_001 },
    ];

    const fromSections = serializeAgentTranscript(messagesWithSections, "openai/gpt-5-mini");
    expect(fromSections.messages[0]?.role).toBe("system");
    expect(fromSections.messages[0]?.blocks[0]?.text).toContain("You are a helpful pentest subagent.");
    expect(fromSections.messages[0]?.blocks[0]?.text).toContain("<guidelines>");

    const messagesWithoutSystem = [
      { role: "user", content: "Plan next round", timestamp: 1_700_000_000_001 },
    ];
    const fromFallback = serializeAgentTranscript(
      messagesWithoutSystem,
      "openai/gpt-5-mini",
      "FIXED_PLANNER_SYSTEM_PROMPT",
    );
    expect(fromFallback.messages[0]?.role).toBe("system");
    expect(fromFallback.messages[0]?.blocks[0]?.text).toBe("FIXED_PLANNER_SYSTEM_PROMPT");
  });
});
