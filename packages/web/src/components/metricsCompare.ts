import type { MatchedTaskComparison, TokenUsageCounters } from "../api.ts";

/**
 * One row of the A/B token-usage comparison table.
 *
 * The row keeps both sides' absolute values (so a reader can see the scale)
 * alongside the deltas (so a reader can see what changed).
 */
export interface TokenComparisonRow {
  matchKey: string;
  title: string;
  taskId: string;
  externalId: string | null;
  baselineStatus: string;
  candidateStatus: string;
  solvedChange: number;
  baseline: TokenUsageCounters;
  candidate: TokenUsageCounters;
  /** Candidate minus baseline. */
  inputDelta: number;
  outputDelta: number;
  cachedDelta: number;
  totalTokensDelta: number;
  callsDelta: number;
  cacheHitRateDelta: number;
}

function statusLabel(solved: boolean, status: string): string {
  return solved ? "PASS" : status;
}

/**
 * Build the per-task token comparison rows from an A/B comparison.
 *
 * Rows are returned in the comparison's own order (title-sorted by the
 * backend); sorting is left to the caller so the table and the summary
 * always agree on which rows are being discussed.
 */
export function buildTokenComparisonRows(
  matchedTasks: readonly MatchedTaskComparison[],
): TokenComparisonRow[] {
  return matchedTasks.map((item) => {
    const baseline = item.baseline.tokenUsage.total;
    const candidate = item.candidate.tokenUsage.total;
    return {
      matchKey: item.matchKey,
      title: item.title,
      taskId: item.candidate.taskId,
      externalId: item.externalId,
      baselineStatus: statusLabel(item.baseline.solved, item.baseline.status),
      candidateStatus: statusLabel(item.candidate.solved, item.candidate.status),
      solvedChange: item.deltas.solvedChange,
      baseline,
      candidate,
      inputDelta: item.tokenDeltas.inputDelta,
      outputDelta: item.tokenDeltas.outputDelta,
      cachedDelta: item.tokenDeltas.cachedDelta,
      totalTokensDelta: item.deltas.totalTokensDelta,
      callsDelta: item.tokenDeltas.callsDelta,
      cacheHitRateDelta: item.tokenDeltas.cacheHitRateDelta,
    };
  });
}

/**
 * Order rows for the comparison table.
 *
 * `totalDelta` puts the tasks whose token spend moved the most first (largest
 * absolute change), which is what someone auditing a regression wants to see
 * immediately. `input`/`output`/`cached`/`calls` order by that dimension's
 * absolute change; `title` sorts alphabetically.
 */
export type TokenComparisonSortKey =
  | "totalDelta"
  | "input"
  | "output"
  | "cached"
  | "calls"
  | "title";

export function sortTokenComparisonRows(
  rows: readonly TokenComparisonRow[],
  key: TokenComparisonSortKey,
): TokenComparisonRow[] {
  const items = [...rows];
  switch (key) {
    case "input":
      return items.sort((a, b) => Math.abs(b.inputDelta) - Math.abs(a.inputDelta));
    case "output":
      return items.sort((a, b) => Math.abs(b.outputDelta) - Math.abs(a.outputDelta));
    case "cached":
      return items.sort((a, b) => Math.abs(b.cachedDelta) - Math.abs(a.cachedDelta));
    case "calls":
      return items.sort((a, b) => Math.abs(b.callsDelta) - Math.abs(a.callsDelta));
    case "title":
      return items.sort((a, b) => a.title.localeCompare(b.title));
    case "totalDelta":
    default:
      return items.sort((a, b) => Math.abs(b.totalTokensDelta) - Math.abs(a.totalTokensDelta));
  }
}
