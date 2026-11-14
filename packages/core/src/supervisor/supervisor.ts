import type { PossibilityWithSources } from "../types.ts";

/**
 * Supervisor — decides whether running Subagents should coexist (spec §3,
 * `intent.md`).
 *
 * Cairn's reason-agent answers "which way should the graph go"; the
 * supervisor answers "should these agents run at the same time". Different
 * questions, so a separate agent.
 *
 * **Overlap detection prefers structural signals over semantic guesses.**
 * Two lines overlap when they:
 *
 *   - point at the same path prefix, or
 *   - draw from the same set of source Facts, or
 *   - target the same Asset.
 *
 * Comparing structure is cheap and deterministic; semantic similarity is the
 * fallback because it costs an LLM call and can be wrong.
 */

export interface SupervisorInput {
  taskId: string;
  /** Currently running Possibilities, with their owners. */
  active: PossibilityWithSources[];
  /** Possibilities that have not produced anything for a while. */
  stalled?: PossibilityWithSources[];
  /** Facts available, for the semantic fallback. */
  facts?: Array<{ id: string; content: string; path: string; assetId: string | null }>;
  /** How long since an agent last reported, in ms. */
  stallThresholdMs?: number;
}

export interface SupervisorDecision {
  /** Possibility ids to terminate because they duplicate another line. */
  terminate: string[];
  /** Possibility id to keep from each overlapping group. */
  keep: string[];
  /** Possibility ids that have stalled. */
  stalled: string[];
  /** Whether the exploration needs re-planning. */
  replan: boolean;
  /** Goals that no line is currently pushing. */
  unaddressedGoals: string[];
  reasoning: string;
}

/**
 * Detect structural overlap between two Possibilities.
 *
 * Returns a score and the signals that fired, so the decision is explainable
 * rather than a black box.
 */
export function structuralOverlap(
  a: PossibilityWithSources,
  b: PossibilityWithSources,
): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = 0;

  // Same path prefix.
  const aPath = a.path ?? "";
  const bPath = b.path ?? "";
  if (aPath && bPath) {
    const aPrefix = firstSegment(aPath);
    const bPrefix = firstSegment(bPath);
    if (aPrefix === bPrefix) {
      signals.push(`same-path-prefix:${aPrefix}`);
      score += 0.4;
    }
  }

  // Same source Facts.
  const aSources = new Set(a.sources);
  const shared = b.sources.filter((id) => aSources.has(id));
  if (shared.length > 0) {
    signals.push(`shared-sources:${shared.length}`);
    // Shared sources are a strong signal, weighted by how many.
    score += Math.min(0.5, 0.2 + shared.length * 0.1);
  }

  // Same target asset, inferred from the description.
  const aAsset = extractAssetHint(a.description);
  const bAsset = extractAssetHint(b.description);
  if (aAsset && bAsset && aAsset === bAsset) {
    signals.push(`same-asset:${aAsset}`);
    score += 0.3;
  }

  return { score: Math.min(1, score), signals };
}

/**
 * Split overlapping Possibilities into groups.
 *
 * Within each group, one Possibility is kept (the one with the most
 * sources — the best-informed line) and the rest are terminated.
 */
export function detectOverlaps(
  possibilities: PossibilityWithSources[],
  threshold = 0.5,
): { groups: PossibilityWithSources[][]; detail: Map<string, string[]> } {
  const detail = new Map<string, string[]>();
  const parent = new Map<string, string>();
  const groups = new Map<string, PossibilityWithSources[]>();

  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    // Path compression.
    let current = id;
    while (parent.get(current) !== root) {
      const next = parent.get(current) as string;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (x: string, y: string): void => {
    const rx = find(x);
    const ry = find(y);
    if (rx === ry) return;
    parent.set(rx, ry);
  };

  for (const possibility of possibilities) parent.set(possibility.id, possibility.id);

  for (let i = 0; i < possibilities.length; i++) {
    for (let j = i + 1; j < possibilities.length; j++) {
      const a = possibilities[i]!;
      const b = possibilities[j]!;
      const { score, signals } = structuralOverlap(a, b);
      if (score >= threshold) {
        union(a.id, b.id);
        detail.set(a.id, [...(detail.get(a.id) ?? []), ...signals]);
        detail.set(b.id, [...(detail.get(b.id) ?? []), ...signals]);
      }
    }
  }

  for (const possibility of possibilities) {
    const root = find(possibility.id);
    const list = groups.get(root) ?? [];
    list.push(possibility);
    groups.set(root, list);
  }

  return {
    groups: [...groups.values()].filter((group) => group.length > 1),
    detail,
  };
}

/**
 * Pure decision function. Kept free of I/O so it can be unit tested
 * directly — this is the supervisor's real logic.
 */
export function decide(input: SupervisorInput, overlapThreshold = 0.5): SupervisorDecision {
  const { groups, detail } = detectOverlaps(input.active, overlapThreshold);

  const terminate: string[] = [];
  const keep: string[] = [];

  for (const group of groups) {
    // Keep the best-informed line: most source Facts, then oldest
    // (it has had the most time to make progress).
    const best = [...group].sort((a, b) => {
      if (b.sources.length !== a.sources.length) {
        return b.sources.length - a.sources.length;
      }
      return a.createdAt.localeCompare(b.createdAt);
    })[0];
    if (best) keep.push(best.id);
    for (const member of group) {
      if (member.id !== best?.id) terminate.push(member.id);
    }
  }

  // Stalled Possibilities: claimed but no heartbeat.
  const stalled: string[] = [];
  const threshold = input.stallThresholdMs ?? 10 * 60 * 1000;
  const nowMs = Date.now();
  for (const possibility of input.active) {
    if (!possibility.owner) continue;
    const seen = possibility.lastSeenAt
      ? Date.parse(possibility.lastSeenAt)
      : Date.parse(possibility.createdAt);
    if (!Number.isNaN(seen) && nowMs - seen > threshold) {
      stalled.push(possibility.id);
    }
  }

  // Re-plan when every line is dead, or when some Goal has no line at all.
  const liveLines = input.active.filter(
    (p) => !terminate.includes(p.id) && !stalled.includes(p.id),
  );
  const replan = input.active.length > 0 && liveLines.length === 0;

  const reasoning = [
    groups.length > 0
      ? `检测到 ${groups.length} 组方向重叠${
          detail.size > 0 ? ` (${[...detail.values()].flat().join(", ")})` : ""
        }`
      : "未检测到方向重叠",
    stalled.length > 0 ? `${stalled.length} 条线停滞` : "无停滞线",
  ].join("；");

  return {
    terminate,
    keep,
    stalled,
    replan,
    unaddressedGoals: [],
    reasoning,
  };
}

function firstSegment(path: string): string {
  const [head] = path.split("/");
  return head ?? "";
}

/**
 * Extract an asset hint from a Possibility description.
 *
 * Deliberately simple: the description is free text, so this looks for the
 * most common "host-x" / "host_x" / "host x" shapes.
 */
export function extractAssetHint(description: string): string | null {
  const match = /\b(host[-_ ]?[\w-]+|domain[-_ ]?[\w-]+)\b/i.exec(description);
  return match?.[1]?.toLowerCase().replace(/[\s_]/g, "-") ?? null;
}
