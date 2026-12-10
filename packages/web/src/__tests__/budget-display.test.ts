import { describe, expect, it } from "vitest";
import { formatBudgetCountdown, describeBudgetTone } from "../components/budgetDisplay.ts";

/**
 * Remaining-budget display.
 *
 * The distinction that matters: `null` means "no budget configured", `0` means
 * "exhausted". Collapsing them would show an unenforced Task as out of time.
 */
describe("formatBudgetCountdown", () => {
  it("renders minutes and seconds under an hour", () => {
    expect(formatBudgetCountdown(90_000)).toBe("1m30s");
    expect(formatBudgetCountdown(5_000)).toBe("5s");
    expect(formatBudgetCountdown(600_000)).toBe("10m0s");
  });

  it("renders hours once the remainder is large", () => {
    expect(formatBudgetCountdown(3_600_000)).toBe("1h0m");
    expect(formatBudgetCountdown(5_400_000)).toBe("1h30m");
  });

  it("renders a dash for an unenforced budget", () => {
    // Not "0s": no budget configured is not the same as out of budget.
    expect(formatBudgetCountdown(null)).toBe("—");
    expect(formatBudgetCountdown(undefined)).toBe("—");
  });

  it("clamps negative remainders to zero", () => {
    expect(formatBudgetCountdown(-5_000)).toBe("0s");
  });
});

describe("describeBudgetTone", () => {
  it("is neutral when unenforced", () => {
    expect(describeBudgetTone(null, null)).toBe("neutral");
  });

  it("flags exhaustion", () => {
    expect(describeBudgetTone(0, 3_600_000)).toBe("exhausted");
    expect(describeBudgetTone(90_000, 0)).toBe("exhausted");
  });

  it("warns when the soft budget is nearly gone", () => {
    expect(describeBudgetTone(30_000, 3_600_000)).toBe("warning");
  });

  it("stays neutral with comfortable headroom", () => {
    expect(describeBudgetTone(600_000, 3_600_000)).toBe("neutral");
  });
});
