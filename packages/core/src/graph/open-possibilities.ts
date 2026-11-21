import type { Possibility } from "../types.ts";

/**
 * Maximum number of concurrent open (unconcluded, un-superseded) Possibilities
 * allowed per Task across automated planning, candidate commit, and chain rules.
 *
 * Once a Task has `MAX_OPEN_POSSIBILITIES` open lines, new Possibilities are
 * forbidden until existing ones are explored and concluded ("marked done").
 */
export const MAX_OPEN_POSSIBILITIES = 3;

export type PossibilityOpenState = Pick<Possibility, "toFactId" | "toGoalId" | "supersededAt">;

/** True when a Possibility has neither been concluded (`toFactId`/`toGoalId`) nor superseded. */
export function isOpenPossibility(possibility: PossibilityOpenState): boolean {
  return !possibility.toFactId && !possibility.toGoalId && !possibility.supersededAt;
}

/** Filter a list down to currently open Possibilities, preserving input order. */
export function listOpenPossibilities<T extends PossibilityOpenState>(
  possibilities: readonly T[],
): T[] {
  return possibilities.filter(isOpenPossibility);
}

/** Count currently open Possibilities (both claimed and unclaimed). */
export function countOpenPossibilities(possibilities: readonly PossibilityOpenState[]): number {
  let count = 0;
  for (const possibility of possibilities) {
    if (isOpenPossibility(possibility)) count += 1;
  }
  return count;
}

/** Remaining capacity before hitting `limit` (0 when full or over). */
export function remainingOpenPossibilitySlots(
  possibilities: readonly PossibilityOpenState[],
  limit = MAX_OPEN_POSSIBILITIES,
): number {
  return Math.max(0, limit - countOpenPossibilities(possibilities));
}
