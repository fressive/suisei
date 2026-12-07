import type { Possibility } from "../types.ts";

/**
 * Helpers for filtering and counting open (unconcluded, un-superseded)
 * Possibilities within a Task.
 */

export type PossibilityOpenState = Pick<
  Possibility,
  "toFactId" | "toGoalId" | "supersededAt" | "dormantAt"
>;

/** True when a Possibility has neither been concluded (`toFactId`/`toGoalId`), superseded, nor frozen dormant. */
export function isOpenPossibility(possibility: PossibilityOpenState): boolean {
  return (
    !possibility.toFactId &&
    !possibility.toGoalId &&
    !possibility.supersededAt &&
    !possibility.dormantAt
  );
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
