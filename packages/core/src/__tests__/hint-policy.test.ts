import { describe, expect, it } from "vitest";
import { decideHint, DEFAULT_HINT_POLICY } from "../plugins/hint-policy.ts";

/**
 * Hint policy.
 *
 * A hint costs points against the challenge's whole score, with no refund.
 * The gate must open only when the Task has spent real effort on a challenge
 * worth the discount — and it must fail *closed*, because the wrong direction
 * spends points that cannot be recovered.
 */

describe("hint gate", () => {
  it("refuses a hint on a Task that has barely started", () => {
    const decision = decideHint({ factCount: 2, attempts: 1, score: 1200, alreadyFetched: false });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("最后手段");
    expect(decision.reason).toContain("1 轮");
  });

  it("allows a hint once real effort has been spent on a valuable challenge", () => {
    const decision = decideHint({ factCount: 20, attempts: 3, score: 1200, alreadyFetched: false });
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toContain("救回");
  });

  it("refuses a hint on a low-value challenge even after many attempts", () => {
    // The discount is a larger share of a smaller prize.
    const decision = decideHint({ factCount: 30, attempts: 6, score: 100, alreadyFetched: false });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("阈值");
  });

  it("refuses to re-fetch a hint that is already in the graph", () => {
    const decision = decideHint({ factCount: 30, attempts: 6, score: 1200, alreadyFetched: true });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("已经取过");
  });

  it("allows an operator-forced hint regardless of the gate", () => {
    const decision = decideHint({
      factCount: 1,
      attempts: 0,
      score: 50,
      alreadyFetched: false,
      policy: { force: true },
    });
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toContain("操作者");
  });

  it("still refuses a forced re-fetch, because the points are already spent", () => {
    const decision = decideHint({
      factCount: 1,
      attempts: 0,
      alreadyFetched: true,
      policy: { force: true },
    });
    expect(decision.allowed).toBe(false);
  });

  it("ignores the score gate when the platform recorded no score", () => {
    const decision = decideHint({ factCount: 20, attempts: 3, alreadyFetched: false });
    expect(decision.allowed).toBe(true);
  });

  it("defaults are the documented effort/score thresholds", () => {
    expect(DEFAULT_HINT_POLICY.minAttempts).toBe(2);
    expect(DEFAULT_HINT_POLICY.minScore).toBe(300);
  });

  it("treats the threshold as inclusive", () => {
    const decision = decideHint({
      factCount: 10,
      attempts: DEFAULT_HINT_POLICY.minAttempts,
      score: DEFAULT_HINT_POLICY.minScore,
      alreadyFetched: false,
    });
    expect(decision.allowed).toBe(true);
  });

  it("refuses every hint when the operator has sealed the gate shut", () => {
    // A no-hint measurement run must not have the effort/score gate open on
    // its behalf: the run exists precisely to see what the agent does alone.
    const decision = decideHint({
      factCount: 50,
      attempts: 20,
      score: 1800,
      alreadyFetched: false,
      policy: { disabled: true },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("无提示");
  });

  it("lets the shutoff outrank a forced hint", () => {
    // A shutoff a stray `force` can bypass is not a shutoff.
    const decision = decideHint({
      factCount: 1,
      attempts: 0,
      score: 1800,
      alreadyFetched: false,
      policy: { disabled: true, force: true },
    });
    expect(decision.allowed).toBe(false);
  });

  it("reports the shutoff, not re-fetch, when both would deny", () => {
    // Otherwise the agent reads "已经取过" on a task with no hint and goes
    // hunting for one that does not exist.
    const decision = decideHint({
      factCount: 5,
      attempts: 9,
      score: 1800,
      alreadyFetched: true,
      policy: { disabled: true },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("无提示");
  });
});
