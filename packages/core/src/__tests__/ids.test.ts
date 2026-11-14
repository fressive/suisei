import { describe, expect, it } from "vitest";
import { computeFactId, verifyFactId } from "../ids.ts";

/**
 * Fact identity is the foundation of the whole graph: dedup, immutability
 * and unforgeable identity all rest on it. If this breaks, the graph
 * silently degrades into noise.
 */
describe("fact id", () => {
  it("is a stable sha256 of task id and content", () => {
    const id = computeFactId("task-1", "host-A has root");
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(computeFactId("task-1", "host-A has root")).toBe(id);
  });

  it("differs when the content differs", () => {
    expect(computeFactId("task-1", "a")).not.toBe(computeFactId("task-1", "b"));
  });

  it("differs across tasks, so identical content stays independent", () => {
    expect(computeFactId("task-1", "same")).not.toBe(computeFactId("task-2", "same"));
  });

  it("is not confused by the task id / content boundary", () => {
    // Without the NUL separator, ("ab", "c") and ("a", "bc") would collide.
    expect(computeFactId("ab", "c")).not.toBe(computeFactId("a", "bc"));
  });

  it("verifies its own content", () => {
    const id = computeFactId("task-1", "content");
    expect(verifyFactId("task-1", "content", id)).toBe(true);
    expect(verifyFactId("task-1", "tampered", id)).toBe(false);
  });
});
