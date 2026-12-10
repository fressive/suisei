/**
 * Display helpers for a Task's live time budget.
 *
 * Two rules drive everything here:
 *
 *  1. `null` means "no budget configured", `0` means "out of budget". They must
 *     never render the same, or an unenforced Task looks like it is about to be
 *     killed.
 *  2. Remaining values are non-negative, so a clock that overshoots by a few
 *     milliseconds while the final tick lands does not print `-3s`.
 */

/** Compact countdown: `1h30m`, `10m0s`, `45s`, or `—` when unenforced. */
export function formatBudgetCountdown(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const clamped = Math.max(0, Math.floor(ms / 1000));
  if (clamped >= 3_600) {
    const h = Math.floor(clamped / 3_600);
    const m = Math.floor((clamped % 3_600) / 60);
    return `${h}h${m}m`;
  }
  if (clamped >= 60) {
    const m = Math.floor(clamped / 60);
    const s = clamped % 60;
    return `${m}m${s}s`;
  }
  return `${clamped}s`;
}

export type BudgetTone = "neutral" | "warning" | "exhausted";

/** Threshold below which the soft budget reads as "about to run out". */
const SOFT_WARNING_FLOOR_MS = 60_000;

/**
 * Pick a visual tone for the budget indicator.
 *
 * Exhaustion wins over warning: a Task that has spent its hard ceiling is done
 * regardless of how much soft budget the current round still claims.
 */
export function describeBudgetTone(
  remainingSoftMs: number | null | undefined,
  remainingHardMs: number | null | undefined,
): BudgetTone {
  const soft = remainingSoftMs ?? null;
  const hard = remainingHardMs ?? null;
  if (soft === null && hard === null) return "neutral";
  if (soft === 0 || hard === 0) return "exhausted";
  if (soft !== null && soft <= SOFT_WARNING_FLOOR_MS) return "warning";
  if (hard !== null && hard <= SOFT_WARNING_FLOOR_MS) return "warning";
  return "neutral";
}
