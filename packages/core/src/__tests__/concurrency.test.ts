import { describe, expect, it } from "vitest";
import { ConcurrencyLimiter } from "../orchestrator/concurrency.ts";

/**
 * Concurrency limits (spec §4.2).
 *
 * Three layers, each catching a different failure: the host being swamped,
 * one Task eating the whole quota, and a provider's API rate limiter being
 * tripped. The provider layer is the one that bites in practice.
 */
describe("concurrency limiter", () => {
  it("caps the global number of running agents", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 2,
      maxConcurrentPerTask: 5,
      maxConcurrentPerProvider: 5,
    });
    expect(limiter.tryAcquire("t1", "p1")).toBe(true);
    expect(limiter.tryAcquire("t2", "p1")).toBe(true);
    expect(limiter.tryAcquire("t3", "p1")).toBe(false);
  });

  it("caps agents per Task so one Task cannot eat the quota", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 10,
      maxConcurrentPerTask: 1,
      maxConcurrentPerProvider: 10,
    });
    expect(limiter.tryAcquire("t1", "p1")).toBe(true);
    expect(limiter.tryAcquire("t1", "p2")).toBe(false);
    // A different Task is unaffected.
    expect(limiter.tryAcquire("t2", "p1")).toBe(true);
  });

  it("caps agents per provider, not per worker", () => {
    // Two different Tasks, one provider, limit of 1: the second must wait.
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 10,
      maxConcurrentPerTask: 10,
      maxConcurrentPerProvider: 1,
    });
    expect(limiter.tryAcquire("t1", "openai")).toBe(true);
    expect(limiter.tryAcquire("t2", "openai")).toBe(false);
    // A different provider is unaffected.
    expect(limiter.tryAcquire("t2", "anthropic")).toBe(true);
  });

  it("frees a slot on release", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 1,
      maxConcurrentPerTask: 1,
      maxConcurrentPerProvider: 1,
    });
    expect(limiter.tryAcquire("t1", "p1")).toBe(true);
    expect(limiter.tryAcquire("t1", "p1")).toBe(false);
    limiter.release("t1", "p1");
    expect(limiter.tryAcquire("t1", "p1")).toBe(true);
  });

  it("wakes a waiter when a slot frees up", async () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 1,
      maxConcurrentPerTask: 1,
      maxConcurrentPerProvider: 1,
    });
    limiter.tryAcquire("t1", "p1");

    let acquired = false;
    const waiting = limiter.acquire("t2", "p1").then(() => {
      acquired = true;
    });

    // The waiter should still be blocked.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(acquired).toBe(false);

    limiter.release("t1", "p1");
    await waiting;
    expect(acquired).toBe(true);
  });

  it("reports its statistics", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 4,
      maxConcurrentPerTask: 2,
      maxConcurrentPerProvider: 2,
    });
    limiter.tryAcquire("t1", "p1");
    const stats = limiter.stats();
    expect(stats.global).toBe(1);
    expect(stats.perTask["t1"]).toBe(1);
    expect(stats.perProvider["p1"]).toBe(1);
  });

  it("aborts a queued acquire waiter cleanly without claiming a slot later", async () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 1,
      maxConcurrentPerTask: 1,
      maxConcurrentPerProvider: 1,
    });
    limiter.tryAcquire("t1", "p1");

    const controller = new AbortController();
    const wait = limiter.acquire("t1", "p1", controller.signal);
    controller.abort("goal_satisfied");

    await expect(wait).rejects.toThrow();

    limiter.release("t1", "p1");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(limiter.stats().global).toBe(0);

    // Pre-aborted signal also rejects before taking any free slot.
    await expect(limiter.acquire("t1", "p1", controller.signal)).rejects.toThrow();
    expect(limiter.stats().global).toBe(0);
  });
  it("serializes rate-sensitive work on one target via exclusiveKey", () => {
    // Plenty of room on every existing layer: only the target-side key blocks.
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 10,
      maxConcurrentPerTask: 10,
      maxConcurrentPerProvider: 10,
    });
    expect(limiter.tryAcquire("t1", "p1", undefined, "t1\0assetA")).toBe(true);
    // A second rate-sensitive line against the same target must wait, otherwise
    // both share one egress address and merge into the target's 429 counter.
    expect(limiter.tryAcquire("t1", "p1", undefined, "t1\0assetA")).toBe(false);
    // A different target is unaffected.
    expect(limiter.tryAcquire("t1", "p1", undefined, "t1\0assetB")).toBe(true);
    // Non-exclusive work is unaffected.
    expect(limiter.tryAcquire("t1", "p1")).toBe(true);

    limiter.release("t1", "p1", "t1\0assetA");
    expect(limiter.tryAcquire("t1", "p1", undefined, "t1\0assetA")).toBe(true);
  });

  it("releases an exclusive slot even when the caller omits the key", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 10,
      maxConcurrentPerTask: 10,
      maxConcurrentPerProvider: 10,
    });
    expect(limiter.tryAcquire("t1", "p1", undefined, "t1\0assetA")).toBe(true);
    expect(limiter.stats().exclusive["t1\0assetA"]).toBe("t1");

    limiter.release("t1", "p1");
    expect(limiter.stats().exclusive["t1\0assetA"]).toBeUndefined();
    expect(limiter.tryAcquire("t2", "p1", undefined, "t1\0assetA")).toBe(true);
  });

  it("keeps exclusive and non-exclusive slots independent", () => {
    const limiter = new ConcurrencyLimiter({
      maxConcurrentSubagents: 10,
      maxConcurrentPerTask: 10,
      maxConcurrentPerProvider: 10,
    });
    limiter.tryAcquire("t1", "p1", undefined, "keyA");
    // Releasing an unrelated non-exclusive slot must not free the exclusive key.
    limiter.tryAcquire("t2", "p1");
    limiter.release("t2", "p1");
    expect(limiter.stats().exclusive["keyA"]).toBe("t1");
  });
});
