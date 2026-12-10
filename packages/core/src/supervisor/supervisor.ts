import { RESERVED_PATHS, type Fact, type Goal, type PossibilityWithSources } from "../types.ts";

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
 *   - point at the same path / path prefix, or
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
  /** Unclaimed open Possibilities available for dispatch. */
  openPossibilities?: PossibilityWithSources[];
  /** Task Goals, used to detect unaddressed open Goals. */
  goals?: Goal[];
  /** Possibilities that have not produced anything for a while. */
  stalled?: PossibilityWithSources[];
  /** Facts available, used to filter root `__origin__` facts and for semantic fallback. */
  facts?: Array<{ id: string; content: string; path: string; assetId: string | null }>;
  /** Tail of the Task's `progress.log`, used by stall review / LLM fallback. */
  progressLog?: string;
  /** How long since an agent last reported, in ms. */
  stallThresholdMs?: number;
  /** Lower bound of structural overlap score that warrants LLM semantic review. */
  grayZoneThreshold?: number;
  /** Skip checking overlaps/duplicates among already-active lines (`terminate` stays empty). */
  skipActiveOverlap?: boolean;
  /** Optional reference timestamp (ms) for deterministic stall testing. */
  nowMs?: number;
}

export interface AmbiguousOverlapPair {
  aId: string;
  bId: string;
  score: number;
  signals: string[];
}

export interface SupervisorDecision {
  /** Possibility ids to terminate because they duplicate another line. */
  terminate: string[];
  /** Possibility id to keep from each overlapping group. */
  keep: string[];
  /** Possibility ids that have stalled. */
  stalled: string[];
  /** Non-breakthrough open Possibility ids soft-frozen into the dormant pool. */
  freezeOpen?: string[];
  /** Non-breakthrough active Possibility ids steered to wrap up and exit cleanly. */
  windDownActive?: string[];
  /** Complementary active/open Possibility ids explicitly preserved across a breakthrough pivot. */
  preserveIds?: string[];
  /** Whether the exploration needs re-planning. */
  replan: boolean;
  /** Goals that no line is currently pushing. */
  unaddressedGoals: string[];
  reasoning: string;
  /** Structural signals recorded per Possibility id. */
  overlapSignals?: Record<string, string[]>;
  /** Gray-zone pairs whose structural score fell just below `overlapThreshold`. */
  ambiguousPairs?: AmbiguousOverlapPair[];
}

export interface OverlapOptions {
  /** Source Fact ids excluded from shared-source overlap (e.g. root `__origin__` facts). */
  ignoredSourceIds?: ReadonlySet<string>;
}

export interface OverlapDetectionOptions extends OverlapOptions {
  /** Minimum overlap score that marks a pair as ambiguous for LLM fallback. */
  grayZoneThreshold?: number;
}

/**
 * Collect root `__origin__` Fact ids so initial Possibilities sharing only the
 * task's single origin prompt are not automatically treated as overlapping.
 */
export function originFactIds(facts?: ReadonlyArray<{ id: string; path: string }>): Set<string> {
  const ids = new Set<string>();
  if (!facts) return ids;
  for (const fact of facts) {
    if (
      fact.path === RESERVED_PATHS.origin ||
      fact.path === RESERVED_PATHS.goal ||
      fact.path.startsWith("challenge/")
    ) {
      ids.add(fact.id);
    }
  }
  return ids;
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
  options?: OverlapOptions,
): { score: number; signals: string[] } {
  const signals: string[] = [];
  let score = 0;

  // Same path or same path prefix.
  const aPath = a.path ?? "";
  const bPath = b.path ?? "";
  if (aPath && bPath) {
    if (aPath === bPath) {
      signals.push(`same-path:${aPath}`);
      score += 0.5;
    } else {
      const aPrefix = firstSegment(aPath);
      const bPrefix = firstSegment(bPath);
      if (aPrefix === bPrefix) {
        signals.push(`same-path-prefix:${aPrefix}`);
        score += 0.4;
      }
    }
  }

  // Same non-origin source Facts.
  const ignored = options?.ignoredSourceIds;
  const aSources = new Set(ignored ? a.sources.filter((id) => !ignored.has(id)) : a.sources);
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
  options?: OverlapDetectionOptions,
): {
  groups: PossibilityWithSources[][];
  detail: Map<string, string[]>;
  ambiguousPairs: AmbiguousOverlapPair[];
} {
  const detail = new Map<string, string[]>();
  const parent = new Map<string, string>();
  const groups = new Map<string, PossibilityWithSources[]>();
  const ambiguousPairs: AmbiguousOverlapPair[] = [];
  const grayThreshold = options?.grayZoneThreshold ?? 0.3;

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
      const { skip, score, signals } = shouldSkipDuplicateAtDispatch(a, b, threshold, options);
      if (skip) {
        union(a.id, b.id);
        detail.set(a.id, [...(detail.get(a.id) ?? []), ...signals]);
        detail.set(b.id, [...(detail.get(b.id) ?? []), ...signals]);
      } else if (score >= grayThreshold) {
        const onlyPrefix =
          signals.length > 0 &&
          signals.every((s) => s.startsWith("same-path-prefix:")) &&
          (a.path ?? "") !== (b.path ?? "");
        if (onlyPrefix) {
          const sim = descriptionSimilarity(a.description, b.description);
          if (sim.minSize >= 6 && sim.jaccard < 0.08) {
            continue;
          }
        }
        ambiguousPairs.push({ aId: a.id, bId: b.id, score, signals });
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
    ambiguousPairs,
  };
}

/**
 * Pure decision function. Kept free of I/O so it can be unit tested
 * directly — this is the supervisor's real logic.
 */
export function decide(input: SupervisorInput, overlapThreshold = 0.5): SupervisorDecision {
  const ignoredSourceIds = originFactIds(input.facts);
  const { groups, detail, ambiguousPairs } = input.skipActiveOverlap
    ? {
        groups: [] as PossibilityWithSources[][],
        detail: new Map<string, string[]>(),
        ambiguousPairs: [] as AmbiguousOverlapPair[],
      }
    : detectOverlaps(input.active, overlapThreshold, {
        ignoredSourceIds,
        ...(input.grayZoneThreshold !== undefined
          ? { grayZoneThreshold: input.grayZoneThreshold }
          : {}),
      });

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
  const nowMs = input.nowMs ?? Date.now();
  for (const possibility of input.active) {
    if (!possibility.owner) continue;
    if (terminate.includes(possibility.id)) continue;
    const seen = possibility.lastSeenAt
      ? Date.parse(possibility.lastSeenAt)
      : Date.parse(possibility.createdAt);
    if (!Number.isNaN(seen) && nowMs - seen > threshold) {
      stalled.push(possibility.id);
    }
  }

  const liveLines = input.active.filter(
    (p) => !terminate.includes(p.id) && !stalled.includes(p.id),
  );
  const openUnclaimed = (input.openPossibilities ?? []).filter(
    (p) => !p.owner && !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
  );

  // Identify Goals that have no live or pending line pushing them.
  const unaddressedGoals = input.goals
    ? findUnaddressedGoals(input.goals, liveLines, openUnclaimed)
    : [];

  // Re-plan when every active line is dead, or when open Goals have no active/open lines left.
  const replan =
    (input.active.length > 0 && liveLines.length === 0) ||
    (unaddressedGoals.length > 0 && liveLines.length === 0 && openUnclaimed.length === 0);

  const overlapSignals: Record<string, string[]> = {};
  for (const [id, signals] of detail.entries()) {
    overlapSignals[id] = Array.from(new Set(signals));
  }

  const reasoningParts = [
    groups.length > 0
      ? `检测到 ${groups.length} 组方向重叠${
          detail.size > 0 ? ` (${Array.from(new Set([...detail.values()].flat())).join(", ")})` : ""
        }`
      : "未检测到方向重叠",
    stalled.length > 0 ? `${stalled.length} 条线停滞` : "无停滞线",
  ];
  if (unaddressedGoals.length > 0) {
    reasoningParts.push(`${unaddressedGoals.length} 个 Goal 暂无探索线推进`);
  }
  if (ambiguousPairs.length > 0) {
    reasoningParts.push(`${ambiguousPairs.length} 组灰色重叠待语义复核`);
  }

  return {
    terminate,
    keep,
    stalled,
    replan,
    unaddressedGoals,
    reasoning: reasoningParts.join("；"),
    ...(Object.keys(overlapSignals).length > 0 ? { overlapSignals } : {}),
    ...(ambiguousPairs.length > 0 ? { ambiguousPairs } : {}),
  };
}

function findUnaddressedGoals(
  goals: Goal[],
  liveLines: PossibilityWithSources[],
  openUnclaimed: PossibilityWithSources[],
): string[] {
  const openGoals = goals.filter((g) => !g.satisfied);
  if (openGoals.length === 0) return [];

  const covering = [...liveLines, ...openUnclaimed];
  if (covering.length === 0) {
    return openGoals.map((g) => g.id);
  }

  // Only flag individual unaddressed goals when at least one Goal is already
  // satisfied (per intent.md) and the open Goal carries a specific asset hint.
  const hasSatisfied = goals.some((g) => g.satisfied);
  if (!hasSatisfied) return [];

  const unaddressed: string[] = [];
  for (const goal of openGoals) {
    const goalAsset = extractAssetHint(goal.description);
    if (!goalAsset) continue;
    const matched = covering.some((line) => {
      const text = `${line.path} ${line.description}`.toLowerCase();
      return text.includes(goalAsset) || extractAssetHint(line.description) === goalAsset;
    });
    if (!matched) {
      unaddressed.push(goal.id);
    }
  }
  return unaddressed;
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
  if (match?.[1]) {
    return match[1].toLowerCase().replace(/[\s_]/g, "-");
  }
  const ipPortMatch = /\b(\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?)\b/.exec(description);
  return ipPortMatch?.[1] ?? null;
}

const DEEP_EXPLOIT_STAGE_RE =
  /^(?:exploit|vuln|rce|sqli|lfi|ssrf|privesc|lateral|harvest)(?:\/|$)/i;

/** Whether a Possibility path represents a deep exploitation/harvest stage (not broad surface/recon). */
export function isDeepExploitStagePath(path?: string | null): boolean {
  const trimmed = path?.trim() ?? "";
  return trimmed.length > 0 && DEEP_EXPLOIT_STAGE_RE.test(trimmed);
}

/**
 * Extract normalized target instance keys (`asset:<id>`, `endpoint:<ip:port>`,
 * or `host:<ip>` / `hint:<name>`) for concurrency staggering across deep exploit lines.
 */
export function extractTargetInstanceKeys(
  possibility: Pick<PossibilityWithSources, "path" | "description" | "sources"> & {
    assetId?: string | null;
  },
  factsById?: ReadonlyMap<string, Pick<Fact, "id" | "assetId" | "content" | "path">>,
  ignoredSourceIds?: ReadonlySet<string>,
): Set<string> {
  const specific = new Set<string>();
  const fallbackHosts = new Set<string>();
  const combined = `${possibility.path ?? ""} ${possibility.description}`;

  if (possibility.assetId) {
    specific.add(`asset:${possibility.assetId}`);
  }
  for (const m of combined.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3}:\d{1,5})\b/g)) {
    if (m[1]) specific.add(`endpoint:${m[1]}`);
  }
  if (factsById) {
    for (const sid of possibility.sources) {
      if (ignoredSourceIds?.has(sid)) continue;
      const fact = factsById.get(sid);
      if (!fact) continue;
      if (fact.assetId) specific.add(`asset:${fact.assetId}`);
      for (const m of fact.content.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3}:\d{1,5})\b/g)) {
        if (m[1]) specific.add(`endpoint:${m[1]}`);
      }
    }
  }
  if (specific.size > 0) return specific;

  for (const m of combined.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    if (m[1]) fallbackHosts.add(`host:${m[1]}`);
  }
  const hint = extractAssetHint(possibility.description);
  if (hint) fallbackHosts.add(`hint:${hint}`);
  return fallbackHosts;
}

const ASCII_TERM_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "via",
  "from",
  "flag",
  "goal",
  "task",
  "fact",
  "agent",
  "target",
  "check",
  "test",
  "line",
]);

const CJK_BIGRAM_STOPWORDS = new Set([
  "进行",
  "尝试",
  "继续",
  "确认",
  "检查",
  "是否",
  "可能",
  "相关",
  "方向",
  "提取",
  "获取",
  "发现",
  "分析",
  "验证",
  "避免",
  "重复",
  "问题",
  "工作",
  "当前",
  "所有",
  "其他",
  "利用",
  "通过",
  "基于",
  "用于",
  "直接",
  "存在",
  "重点",
  "定位",
  "排查",
  "审计",
  "还原",
  "核对",
]);

export function extractDistinctiveTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const lower = text.toLowerCase();
  const asciiMatches = lower.match(/[a-z0-9][a-z0-9._:-]*/g) ?? [];
  for (const raw of asciiMatches) {
    const cleaned = raw.replace(/^[._:-]+|[._:-]+$/g, "");
    if (cleaned.length >= 2 && !ASCII_TERM_STOPWORDS.has(cleaned)) {
      terms.add(cleaned);
    }
  }
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!CJK_BIGRAM_STOPWORDS.has(bigram)) {
        terms.add(bigram);
      }
    }
  }
  return terms;
}

export function descriptionSimilarity(
  aDesc: string,
  bDesc: string,
): { jaccard: number; sharedCount: number; minSize: number } {
  const aTerms = extractDistinctiveTerms(aDesc);
  const bTerms = extractDistinctiveTerms(bDesc);
  const minSize = Math.min(aTerms.size, bTerms.size);
  if (aTerms.size === 0 || bTerms.size === 0) {
    return { jaccard: 0, sharedCount: 0, minSize };
  }
  let sharedCount = 0;
  for (const term of aTerms) {
    if (bTerms.has(term)) sharedCount += 1;
  }
  const union = aTerms.size + bTerms.size - sharedCount;
  return {
    jaccard: union > 0 ? sharedCount / union : 0,
    sharedCount,
    minSize,
  };
}

/**
 * Determine whether two pre-dispatch candidate lines are genuine structural
 * duplicates worth dropping before execution.
 *
 * Unlike active-line watchdog termination (which can escalate ambiguous pairs to
 * `llmSupervisor`), pre-dispatch filtering is synchronous and must avoid
 * silently killing distinct hypotheses that merely share a broad `recon/*`
 * prefix or one common setup Fact while targeting unrelated attack surfaces.
 */
export function shouldSkipDuplicateAtDispatch(
  candidate: PossibilityWithSources,
  existing: PossibilityWithSources,
  overlapThreshold = 0.5,
  options?: OverlapOptions,
): { skip: boolean; score: number; signals: string[] } {
  const { score, signals } = structuralOverlap(candidate, existing, options);
  if (score < overlapThreshold) {
    return { skip: false, score, signals };
  }

  const sharedSignal = signals.find((s) => s.startsWith("shared-sources:"));
  const sharedCount = sharedSignal ? Number(sharedSignal.split(":")[1]) || 0 : 0;
  const candPath = candidate.path ?? "";
  const existPath = existing.path ?? "";
  const hasDistinctPaths = Boolean(candPath && existPath && candPath !== existPath);
  const sameFullPath = Boolean(candPath && existPath && candPath === existPath);
  const onlyPrefixMatch = Boolean(
    hasDistinctPaths &&
    signals.some((s) => s.startsWith("same-path-prefix:")),
  );
  const sim = descriptionSimilarity(candidate.description, existing.description);
  const clearlyDisjoint = sim.minSize >= 6 && sim.jaccard < 0.08;
  // Two possibilities on distinct sub-paths (e.g. `exploit/a/m1` vs `exploit/a/m2`)
  // often share a single pivot breakthrough Fact or host Asset; do not skip them unless
  // their textual mechanisms also substantially overlap.
  const distinctMechanismOnPivot =
    hasDistinctPaths && sharedCount <= 2 && sim.minSize >= 4 && sim.jaccard < 0.45;

  const hasSameAsset = signals.some((s) => s.startsWith("same-asset:"));
  if (hasSameAsset) {
    if (distinctMechanismOnPivot) {
      return { skip: false, score, signals };
    }
    return { skip: true, score, signals };
  }

  if (onlyPrefixMatch && distinctMechanismOnPivot) {
    return { skip: false, score, signals };
  }

  if ((onlyPrefixMatch || sameFullPath) && sharedCount <= 1 && clearlyDisjoint) {
    return { skip: false, score, signals };
  }

  return { skip: true, score, signals };
}

const EMPTY_OR_NEGATIVE_OUTCOME_RE =
  /^(?:已完成方向\s*\[pos_|经核查未发现新增有效线索|负结论|已排除|全面负结论)/i;

const VULN_ID_RE = /\b(?:CVE-\d{4}-\d{4,}|GHSA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})\b/gi;
const IPV4_OR_HOSTPORT_RE = /\b(\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)\b/;
const HARD_PATCHED_OR_INAPPLICABLE_RE =
  /(?:已修复|已打补丁|补丁已应用|未受影响|特征不存在|路由不存在|全部?\s*404|均返回\s*404|版本不符|架构不符|libc|无\s*TLS)/i;
const PRECONDITION_MISSING_RE =
  /(?:需(?:要)?登录|需(?:要)?认证|未授权不可|缺少.*(?:凭据|cookie|token|权限)|前置条件不(?:足|满足))/i;

function extractVulnIds(text: string): string[] {
  const matches = text.match(VULN_ID_RE) ?? [];
  return Array.from(new Set(matches.map((m) => m.toUpperCase())));
}

function extractTargetScopes(text: string, assetId?: string | null): Set<string> {
  const scopes = new Set<string>();
  if (assetId) scopes.add(`asset:${assetId}`);
  const hint = extractAssetHint(text);
  if (hint) scopes.add(`hint:${hint}`);
  const ipMatch = IPV4_OR_HOSTPORT_RE.exec(text);
  if (ipMatch?.[1]) scopes.add(`ip:${ipMatch[1].split(":")[0]}`);
  return scopes;
}

function targetScopesConflict(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const item of a) {
    if (b.has(item)) return false;
  }
  // Only treat as conflicting when both sides name the same kind of host/ip locator
  // (e.g., two different IPs or two different `host-*` labels).
  const aKinds = new Set([...a].map((s) => s.split(":")[0]));
  const bKinds = new Set([...b].map((s) => s.split(":")[0]));
  for (const kind of aKinds) {
    if (bKinds.has(kind)) return true;
  }
  return false;
}

function isUnlockingFactForFalsifiedVuln(
  srcFact: Pick<Fact, "path" | "content">,
  options: { preconditionOnly: boolean; vulnIds: readonly string[] },
): boolean {
  const p = srcFact.path.trim().toLowerCase();
  if (p.startsWith("negative/") || p.startsWith("blocked/") || p.startsWith("infra/")) {
    return false;
  }
  // Source code audit / container reset / credential & session breakthroughs can legitimately
  // unlock a previously failed exploit or precondition-blocked vulnerability.
  if (p.startsWith("source/") || p.startsWith("container/")) {
    return true;
  }
  if (
    options.preconditionOnly &&
    (p.startsWith("cred/") ||
      p.startsWith("session/") ||
      p.startsWith("auth/") ||
      p.startsWith("harvest/") ||
      p.startsWith("lateral/"))
  ) {
    return true;
  }
  const upperContent = srcFact.content.toUpperCase();
  if (options.vulnIds.some((id) => upperContent.includes(id))) {
    return true;
  }
  return false;
}

function normalizePathWithoutNegative(path: string): string {
  const trimmed = path.trim().toLowerCase();
  return trimmed.startsWith("negative/") ? trimmed.slice("negative/".length) : trimmed;
}

type HistoricalFactRef = Pick<Fact, "id" | "path" | "content" | "seq"> & {
  assetId?: string | null;
};

function isFalsifiedOrTerminatedHistory(
  possibility: PossibilityWithSources,
  factsById: ReadonlyMap<string, HistoricalFactRef>,
): {
  eligible: boolean;
  cutoffSeq: number;
  reason: string;
  targetFacts: HistoricalFactRef[];
} {
  if (possibility.toGoalId) {
    return { eligible: false, cutoffSeq: 0, reason: "", targetFacts: [] };
  }

  // A claimed line that Supervisor terminated & retired (`supersededAt` set, no target Fact).
  if (possibility.supersededAt && possibility.claimedAt && !possibility.toFactId) {
    return {
      eligible: true,
      cutoffSeq: possibility.seq,
      reason: "历史重复线曾被 Supervisor 终止",
      targetFacts: [],
    };
  }

  // A concluded line whose target Facts are all negative / no-new-finding conclusions.
  const targetIds =
    possibility.targets && possibility.targets.length > 0
      ? possibility.targets
      : possibility.toFactId
        ? [possibility.toFactId]
        : [];
  if (!possibility.concludedAt && targetIds.length === 0) {
    return { eligible: false, cutoffSeq: 0, reason: "", targetFacts: [] };
  }
  if (targetIds.length === 0) {
    return { eligible: false, cutoffSeq: 0, reason: "", targetFacts: [] };
  }

  let cutoffSeq = possibility.seq;
  const targetFacts: HistoricalFactRef[] = [];
  for (const tid of targetIds) {
    const fact = factsById.get(tid);
    if (!fact) return { eligible: false, cutoffSeq: 0, reason: "", targetFacts: [] };
    if (fact.seq > cutoffSeq) cutoffSeq = fact.seq;
    const isNegativeTarget =
      fact.path.startsWith("negative/") || EMPTY_OR_NEGATIVE_OUTCOME_RE.test(fact.content.trim());
    if (!isNegativeTarget) {
      return { eligible: false, cutoffSeq: 0, reason: "", targetFacts: [] };
    }
    targetFacts.push(fact);
  }

  return {
    eligible: true,
    cutoffSeq,
    reason: "历史相同方向已结题为负结论/无新增线索",
    targetFacts,
  };
}

export interface HistoricalDuplicateMatch {
  matchedPossibilityId: string;
  reason: string;
}

/**
 * Detect whether `candidate` repeats a previously falsified (negative-concluded)
 * or Supervisor-terminated exploration line without citing any new positive
 * breakthrough Fact discovered strictly after that line concluded.
 */
export function findHistoricalDuplicate(input: {
  candidate: Pick<PossibilityWithSources, "path" | "description" | "sources">;
  historicalPossibilities: readonly PossibilityWithSources[];
  factsById: ReadonlyMap<string, HistoricalFactRef>;
  ignoredSourceIds?: ReadonlySet<string>;
}): HistoricalDuplicateMatch | null {
  const candPath = normalizePathWithoutNegative(input.candidate.path ?? "");
  const candDesc = input.candidate.description.trim();
  if (!candDesc) return null;

  const candVulnIds = extractVulnIds(`${candPath} ${candDesc}`);
  const candScopes = extractTargetScopes(candDesc);

  const hasPostBreakthrough = (
    cutoffSeq: number,
    options?: { strictVulnGate?: boolean; preconditionOnly?: boolean; vulnIds?: readonly string[] },
  ): boolean =>
    (input.candidate.sources ?? []).some((srcId) => {
      if (input.ignoredSourceIds?.has(srcId)) return false;
      const srcFact = input.factsById.get(srcId);
      if (!srcFact) return false;
      if (srcFact.path.startsWith("negative/")) return false;
      if (srcFact.seq <= cutoffSeq) return false;
      if (options?.strictVulnGate) {
        return isUnlockingFactForFalsifiedVuln(srcFact, {
          preconditionOnly: Boolean(options.preconditionOnly),
          vulnIds: options.vulnIds ?? [],
        });
      }
      return true;
    });

  // 1. Check candidate CVE/GHSA identifiers directly against recorded negative facts,
  // even when the enclosing Possibility also produced unrelated positive facts.
  if (candVulnIds.length > 0) {
    for (const fact of input.factsById.values()) {
      if (!fact.path.startsWith("negative/")) continue;
      const factVulnIds = extractVulnIds(`${fact.path} ${fact.content}`);
      const matchedVulns = candVulnIds.filter((id) => factVulnIds.includes(id));
      if (matchedVulns.length === 0) continue;

      const factScopes = extractTargetScopes(fact.content, fact.assetId);
      if (targetScopesConflict(candScopes, factScopes)) continue;

      const preconditionOnly =
        PRECONDITION_MISSING_RE.test(fact.content) &&
        !HARD_PATCHED_OR_INAPPLICABLE_RE.test(fact.content);
      if (
        hasPostBreakthrough(fact.seq, {
          strictVulnGate: true,
          preconditionOnly,
          vulnIds: matchedVulns,
        })
      ) {
        continue;
      }
      return {
        matchedPossibilityId: fact.id,
        reason: `历史已证伪漏洞 ${matchedVulns.join(", ")} (${fact.id.slice(0, 8)})`,
      };
    }
  }

  for (const hist of input.historicalPossibilities) {
    const check = isFalsifiedOrTerminatedHistory(hist, input.factsById);
    if (!check.eligible) continue;

    const histCombinedText = [
      hist.path ?? "",
      hist.description,
      ...check.targetFacts.map((f) => `${f.path} ${f.content}`),
    ].join(" ");
    const histVulnIds = extractVulnIds(histCombinedText);
    const sharedVulns = candVulnIds.filter((id) => histVulnIds.includes(id));
    const isHardPatched = check.targetFacts.some((f) =>
      HARD_PATCHED_OR_INAPPLICABLE_RE.test(f.content),
    );
    const preconditionOnly =
      !isHardPatched && check.targetFacts.some((f) => PRECONDITION_MISSING_RE.test(f.content));

    // Exempt if the candidate cites a genuine post-cutoff breakthrough Fact.
    // For falsified CVEs / hard-patched vulnerabilities, require an actual unlocking
    // breakthrough (source/container/precondition or explicit CVE update) rather than
    // any unrelated recon Fact.
    if (
      hasPostBreakthrough(check.cutoffSeq, {
        strictVulnGate: sharedVulns.length > 0 || isHardPatched,
        preconditionOnly,
        vulnIds: sharedVulns,
      })
    ) {
      continue;
    }

    if (sharedVulns.length > 0) {
      const histScopes = extractTargetScopes(
        `${hist.description} ${check.targetFacts.map((f) => f.content).join(" ")}`,
        check.targetFacts.find((f) => f.assetId)?.assetId,
      );
      if (!targetScopesConflict(candScopes, histScopes)) {
        return {
          matchedPossibilityId: hist.id,
          reason: `${check.reason} (${hist.id.slice(0, 8)}, 同漏洞 ${sharedVulns.join(", ")})`,
        };
      }
    }

    if (candDesc.toLowerCase() === hist.description.trim().toLowerCase()) {
      return {
        matchedPossibilityId: hist.id,
        reason: `${check.reason} (${hist.id.slice(0, 8)} 完全同描述)`,
      };
    }

    const histPath = normalizePathWithoutNegative(hist.path ?? "");
    const sim = descriptionSimilarity(candDesc, hist.description);
    if (sim.minSize >= 6 && sim.jaccard >= 0.45) {
      return {
        matchedPossibilityId: hist.id,
        reason: `${check.reason} (${hist.id.slice(0, 8)}, jaccard=${sim.jaccard.toFixed(2)})`,
      };
    }

    const sameSpecificPath =
      Boolean(candPath && histPath && candPath === histPath && candPath.includes("/"));
    if (sameSpecificPath && (sim.sharedCount >= 3 || sim.jaccard >= 0.25)) {
      return {
        matchedPossibilityId: hist.id,
        reason: `${check.reason} (${hist.id.slice(0, 8)}, 同路径 ${candPath})`,
      };
    }
  }

  return null;
}
