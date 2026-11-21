import { describe, expect, it } from "vitest";
import {
  TRANSIENT_RESUME_PROMPT,
  isTransientProviderError,
  sleepUnlessAborted,
  transientRetryDelayMs,
} from "../orchestrator/transient-errors.ts";

describe("isTransientProviderError", () => {
  it("treats a truncated SSE stream as transient", () => {
    // This is the exact text the bundled OpenAI SDK throws when the upstream
    // proxy cuts a chunk in half. It killed 19 runs in one window.
    expect(
      isTransientProviderError(
        "模型返回错误: Error reading response: malformed server-sent event JSON.",
      ),
    ).toBe(true);
  });

  it("treats dropped sockets and shared-pool exhaustion as transient", () => {
    expect(isTransientProviderError("socket hang up")).toBe(true);
    expect(isTransientProviderError("terminated")).toBe(true);
    expect(isTransientProviderError("read ECONNRESET")).toBe(true);
    expect(isTransientProviderError("503 group_rpm_exceeded")).toBe(true);
    expect(isTransientProviderError("fetch failed")).toBe(true);
    expect(isTransientProviderError("the model is overloaded, please retry")).toBe(true);
  });

  it("does not retry faults that will fail identically next attempt", () => {
    expect(isTransientProviderError("API_KEY_REQUIRED: 当前 Key 不正确")).toBe(false);
    expect(isTransientProviderError("invalid_request_error: max_tokens is required")).toBe(false);
    expect(isTransientProviderError("模型返回状态: error")).toBe(false);
    expect(isTransientProviderError("")).toBe(false);
    expect(isTransientProviderError(undefined)).toBe(false);
  });
});

describe("transientRetryDelayMs", () => {
  it("backs off 10s, 30s, then 60s and holds", () => {
    expect(transientRetryDelayMs(1)).toBe(10_000);
    expect(transientRetryDelayMs(2)).toBe(30_000);
    expect(transientRetryDelayMs(3)).toBe(60_000);
    expect(transientRetryDelayMs(9)).toBe(60_000);
  });

  it("treats non-positive attempts as the first retry", () => {
    expect(transientRetryDelayMs(0)).toBe(10_000);
    expect(transientRetryDelayMs(-4)).toBe(10_000);
  });
});

describe("sleepUnlessAborted", () => {
  it("returns true when the wait completes", async () => {
    await expect(sleepUnlessAborted(5)).resolves.toBe(true);
  });

  it("returns false immediately when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleepUnlessAborted(60_000, controller.signal)).resolves.toBe(false);
  });

  it("wakes up early when the signal fires mid-wait", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 10);
    await expect(sleepUnlessAborted(60_000, controller.signal)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("TRANSIENT_RESUME_PROMPT", () => {
  it("asks for a continuation instead of a restart", () => {
    expect(TRANSIENT_RESUME_PROMPT).toContain("继续");
    expect(TRANSIENT_RESUME_PROMPT).toContain("不要重复");
  });
});
