import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_OUTPUT_CHARS, truncateToolOutput } from "../agent/output-truncation.ts";

describe("tool output truncation", () => {
  it("leaves short output untouched", () => {
    const text = "hello world";
    const result = truncateToolOutput(text, 100);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(text);
  });

  it("keeps the head of long output and says where the rest went", () => {
    const text = "A".repeat(500) + "TAIL_MARKER";
    const result = truncateToolOutput(text, 100);
    expect(result.truncated).toBe(true);
    expect(result.text.startsWith("A".repeat(100))).toBe(true);
    expect(result.text).not.toContain("TAIL_MARKER");
    expect(result.text).toContain("输出已截断");
    // The notice tells the agent how much was dropped: 511 total - 100 kept.
    expect(result.text).toContain("省略 411 字符");
  });

  it("does not truncate when the cap is disabled", () => {
    const text = "B".repeat(10_000);
    const result = truncateToolOutput(text, 0);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(text);
  });

  it("defaults to a cap well below the median tool result of a real run", () => {
    // pi's own limit is 50KB; a real scoring run's p50 was 273 chars and the
    // largest was 26KB, so 8KB cuts the tail without touching typical output.
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(8_000);
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBeLessThan(26_442);
  });

  it("truncates at exactly the boundary", () => {
    expect(truncateToolOutput("x".repeat(100), 100).truncated).toBe(false);
    expect(truncateToolOutput("x".repeat(101), 100).truncated).toBe(true);
  });
});
