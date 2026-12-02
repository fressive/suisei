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
 * `totalDelta` and `cacheHitRate` sort signed values descending (positive to
 * negative, without `Math.abs`). `input`/`output`/`cached`/`calls` order by
 * that dimension's absolute change; `title` sorts alphabetically.
 */
export type TokenComparisonSortKey =
  | "totalDelta"
  | "cacheHitRate"
  | "input"
  | "output"
  | "cached"
  | "calls"
  | "title";

/**
 * Colour a delta by direction.
 *
 * For consumption metrics (`higherIsBetter = false`), an increase is amber and a
 * decrease is emerald. For rate metrics like cache hit rate (`higherIsBetter = true`),
 * an increase is emerald (green) and a decrease is amber (yellow).
 */
export function deltaToneClass(delta: number, higherIsBetter = false): string {
  if (delta > 0) return higherIsBetter ? "text-emerald-400" : "text-amber-400";
  if (delta < 0) return higherIsBetter ? "text-amber-400" : "text-emerald-400";
  return "text-[var(--color-muted)]";
}

export function sortTokenComparisonRows(
  rows: readonly TokenComparisonRow[],
  key: TokenComparisonSortKey,
): TokenComparisonRow[] {
  const items = [...rows];
  switch (key) {
    case "cacheHitRate":
      return items.sort((a, b) => b.cacheHitRateDelta - a.cacheHitRateDelta);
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
      return items.sort((a, b) => b.totalTokensDelta - a.totalTokensDelta);
  }
}
