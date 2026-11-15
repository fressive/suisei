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
});
