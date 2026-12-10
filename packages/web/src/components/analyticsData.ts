import type { DifficultyTier, Project, ProjectMetrics, TaskMetrics, TaskScheduleWindow } from "../api.ts";

export type AnalyticsMetricKey =
  | "totalTokens"
  | "wasteTokens"
  | "wallClockMs"
  | "ttffMs"
  | "cacheHitRate"
  | "goodputCostRatio"
  | "subagentRuns"
  | "timeoutRuns"
  | "tokensPerDifficultyUnit";

export type ProjectAggregateScope = "total" | "avgPerTask";
export type CrossTaskSortKey =
  | "variance"
  | "meanDiff"
  | "peak"
  | "latest"
  | "difficulty"
  | "title";

export interface AnalyticsMetricSpec {
  key: AnalyticsMetricKey;
  label: string;
  shortLabel: string;
  unitHint: string;
  /** True when a lower value generally indicates better efficiency. */
  lowerIsBetter: boolean;
  /** True when per-project aggregate is naturally an average/rate rather than a sum. */
  isRateOrAvg: boolean;
  format: (value: number | null | undefined) => string;
  formatAxis: (value: number) => string;
}

export const ANALYTICS_PALETTE = [
  "#38bdf8", // cyan
  "#a78bfa", // violet
  "#34d399", // emerald
  "#fbbf24", // amber
  "#f472b6", // pink
  "#fb923c", // orange
  "#2dd4bf", // teal
  "#60a5fa", // blue
] as const;

export function formatCompactTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "-";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

export function formatCompactDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}h${remMin}m` : `${hours}h`;
}

export function formatPct(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "-";
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export const ANALYTICS_METRICS: readonly AnalyticsMetricSpec[] = [
  {
    key: "totalTokens",
    label: "总 Tokens",
    shortLabel: "Tokens",
    unitHint: "tokens",
    lowerIsBetter: true,
    isRateOrAvg: false,
    format: formatCompactTokens,
    formatAxis: (v) => formatCompactTokens(v),
  },
  {
    key: "wallClockMs",
    label: "任务耗时",
    shortLabel: "耗时",
    unitHint: "wall clock",
    lowerIsBetter: true,
    isRateOrAvg: true,
    format: formatCompactDuration,
    formatAxis: (v) => formatCompactDuration(v),
  },
  {
    key: "ttffMs",
    label: "首次 Flag 耗时 (TTFF)",
    shortLabel: "TTFF",
    unitHint: "time to first flag",
    lowerIsBetter: true,
    isRateOrAvg: true,
    format: formatCompactDuration,
    formatAxis: (v) => formatCompactDuration(v),
  },
  {
    key: "wasteTokens",
    label: "空跑浪费 Tokens",
    shortLabel: "Waste",
    unitHint: "zero-yield subagents",
    lowerIsBetter: true,
    isRateOrAvg: false,
    format: formatCompactTokens,
    formatAxis: (v) => formatCompactTokens(v),
  },
  {
    key: "cacheHitRate",
    label: "缓存命中率",
    shortLabel: "Cache%",
    unitHint: "cacheRead / (input + cacheRead)",
    lowerIsBetter: false,
    isRateOrAvg: true,
    format: formatPct,
    formatAxis: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: "goodputCostRatio",
    label: "关键路径有效率 (Goodput)",
    shortLabel: "Goodput",
    unitHint: "winning / total",
    lowerIsBetter: false,
    isRateOrAvg: true,
    format: formatPct,
    formatAxis: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: "subagentRuns",
    label: "Subagent 派发数",
    shortLabel: "Subagents",
    unitHint: "runs",
    lowerIsBetter: true,
    isRateOrAvg: false,
    format: formatCount,
    formatAxis: (v) => formatCount(v),
  },
  {
    key: "timeoutRuns",
    label: "超时次数",
    shortLabel: "Timeout",
    unitHint: "timeouts",
    lowerIsBetter: true,
    isRateOrAvg: false,
    format: formatCount,
    formatAxis: (v) => formatCount(v),
  },
  {
    key: "tokensPerDifficultyUnit",
    label: "单位难度 Token",
    shortLabel: "Tok/Diff",
    unitHint: "tokens / difficulty",
    lowerIsBetter: true,
    isRateOrAvg: true,
    format: formatCompactTokens,
    formatAxis: (v) => formatCompactTokens(v),
  },
];

export const ANALYTICS_METRIC_BY_KEY: Record<AnalyticsMetricKey, AnalyticsMetricSpec> =
  Object.fromEntries(ANALYTICS_METRICS.map((spec) => [spec.key, spec])) as Record<
    AnalyticsMetricKey,
    AnalyticsMetricSpec
  >;

export function taskMatchKey(task: Pick<TaskMetrics, "externalId" | "title">): string {
  const ext = task.externalId?.trim();
  if (ext) return `ext:${ext.toLowerCase()}`;
  return `title:${task.title.trim().toLowerCase()}`;
}

export function extractTaskMetricValue(
  task: TaskMetrics,
  metricKey: AnalyticsMetricKey,
): number | null {
  switch (metricKey) {
    case "totalTokens":
      return task.costBreakdown.totalTokens;
    case "wasteTokens":
      return task.costBreakdown.wasteTokens;
    case "wallClockMs":
      return task.wallClockMs;
    case "ttffMs":
      return task.ttffMs;
    case "cacheHitRate":
      return task.costBreakdown.cacheHitRate;
    case "goodputCostRatio":
      return task.costBreakdown.goodputCostRatio;
    case "subagentRuns":
      return task.subagentRuns;
    case "timeoutRuns":
      return task.timeoutRuns;
    case "tokensPerDifficultyUnit":
      return task.costBreakdown.tokensPerDifficultyUnit;
  }
}

export interface ProjectAnalyticsPoint {
  projectId: string;
  projectTitle: string;
  shortLabel: string;
  createdAt: string;
  color: string;
  taskCount: number;
  solvedCount: number;
  unaidedSolvedCount: number;
  passRate: number;
  unaidedPassRate: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheReadTokens: number;
  winningLineTokens: number;
  productiveTokens: number;
  wasteTokens: number;
  overheadTokens: number;
  cacheHitRate: number;
  goodputCostRatio: number;
  avgWallClockMs: number;
  avgTtffMs: number | null;
  subagentRuns: number;
  effectiveSubagentRuns: number;
  effectiveSubagentRate: number;
  timeoutRuns: number;
  avgTokensPerDifficultyUnit: number;
}

export function shortenProjectLabel(title: string, maxLen = 18): string {
  const trimmed = title.trim();
  if (trimmed.length <= maxLen) return trimmed;
  // Often benchmark names share prefix + timestamp/hash suffix like "TSec CVE-Bench 2026-12-02-0ef2d5"
  const tailHashMatch = /\b(\d{2}-\d{2}-[0-9a-f]{4,8}|[0-9a-f]{5,8})$/i.exec(trimmed);
  if (tailHashMatch && tailHashMatch[1]) {
    const suffix = tailHashMatch[1];
    const headBudget = Math.max(4, maxLen - suffix.length - 1);
    return `${trimmed.slice(0, headBudget)}…${suffix}`;
  }
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

export function filterProjectTasks(
  tasks: readonly TaskMetrics[],
  filters: { category?: string; tier?: "all" | DifficultyTier },
): TaskMetrics[] {
  return tasks.filter((t) => {
    if (filters.category && filters.category !== "all" && t.category !== filters.category) {
      return false;
    }
    if (filters.tier && filters.tier !== "all" && t.difficulty.tier !== filters.tier) {
      return false;
    }
    return true;
  });
}

export function buildProjectAnalyticsPoints(
  projects: readonly Project[],
  metricsById: ReadonlyMap<string, ProjectMetrics>,
  filters: { category?: string; tier?: "all" | DifficultyTier } = {},
): ProjectAnalyticsPoint[] {
  return projects.flatMap((project, idx) => {
    const m = metricsById.get(project.id);
    if (!m) return [];

    const tasks = filterProjectTasks(m.tasks, filters);
    const color = ANALYTICS_PALETTE[idx % ANALYTICS_PALETTE.length]!;
    const taskCount = tasks.length;
    const solvedCount = tasks.filter((t) => t.solved).length;
    const unaidedSolvedCount = tasks.filter((t) => t.unaidedSolved).length;

    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let cacheReadTokens = 0;
    let winningLineTokens = 0;
    let productiveTokens = 0;
    let wasteTokens = 0;
    let overheadTokens = 0;
    let wallClockSum = 0;
    let ttffSum = 0;
    let ttffCount = 0;
    let subagentRuns = 0;
    let effectiveSubagentRuns = 0;
    let timeoutRuns = 0;
    let tokensPerDiffSum = 0;

    for (const t of tasks) {
      totalTokens += t.costBreakdown.totalTokens;
      inputTokens += t.tokenUsage.total.input;
      outputTokens += t.tokenUsage.total.output;
      cachedTokens += t.tokenUsage.total.cached;
      cacheReadTokens += t.tokenUsage.total.cacheRead;
      winningLineTokens += t.costBreakdown.winningLineTokens;
      productiveTokens += t.costBreakdown.productiveTokens;
      wasteTokens += t.costBreakdown.wasteTokens;
      overheadTokens += t.costBreakdown.overheadTokens;
      wallClockSum += t.wallClockMs;
      if (t.ttffMs !== null) {
        ttffSum += t.ttffMs;
        ttffCount += 1;
      }
      subagentRuns += t.subagentRuns;
      effectiveSubagentRuns += t.effectiveSubagentRuns;
      timeoutRuns += t.timeoutRuns;
      tokensPerDiffSum += t.costBreakdown.tokensPerDifficultyUnit;
    }

    const cacheDenom = inputTokens + cacheReadTokens;
    const avgWallClockMs = taskCount > 0 ? Math.round(wallClockSum / taskCount) : 0;
    const avgTtffMs = ttffCount > 0 ? Math.round(ttffSum / ttffCount) : null;

    return [
      {
        projectId: project.id,
        projectTitle: project.title,
        shortLabel: shortenProjectLabel(project.title),
        createdAt: project.createdAt,
        color,
        taskCount,
        solvedCount,
        unaidedSolvedCount,
        passRate: taskCount > 0 ? solvedCount / taskCount : 0,
        unaidedPassRate: taskCount > 0 ? unaidedSolvedCount / taskCount : 0,
        totalTokens,
        inputTokens,
        outputTokens,
        cachedTokens,
        cacheReadTokens,
        winningLineTokens,
        productiveTokens,
        wasteTokens,
        overheadTokens,
        cacheHitRate: cacheDenom > 0 ? cacheReadTokens / cacheDenom : 0,
        goodputCostRatio: totalTokens > 0 ? winningLineTokens / totalTokens : 0,
        avgWallClockMs,
        avgTtffMs,
        subagentRuns,
        effectiveSubagentRuns,
        effectiveSubagentRate: subagentRuns > 0 ? effectiveSubagentRuns / subagentRuns : 0,
        timeoutRuns,
        avgTokensPerDifficultyUnit: taskCount > 0 ? tokensPerDiffSum / taskCount : 0,
      },
    ];
  });
}

export function extractProjectMetricValue(
  point: ProjectAnalyticsPoint,
  metricKey: AnalyticsMetricKey,
  scope: ProjectAggregateScope,
): number | null {
  const denom = Math.max(1, point.taskCount);
  switch (metricKey) {
    case "totalTokens":
      return scope === "avgPerTask" ? Math.round(point.totalTokens / denom) : point.totalTokens;
    case "wasteTokens":
      return scope === "avgPerTask" ? Math.round(point.wasteTokens / denom) : point.wasteTokens;
    case "wallClockMs":
      return point.avgWallClockMs;
    case "ttffMs":
      return point.avgTtffMs;
    case "cacheHitRate":
      return point.cacheHitRate;
    case "goodputCostRatio":
      return point.goodputCostRatio;
    case "subagentRuns":
      return scope === "avgPerTask"
        ? Math.round((point.subagentRuns / denom) * 10) / 10
        : point.subagentRuns;
    case "timeoutRuns":
      return scope === "avgPerTask"
        ? Math.round((point.timeoutRuns / denom) * 10) / 10
        : point.timeoutRuns;
    case "tokensPerDifficultyUnit":
      return Math.round(point.avgTokensPerDifficultyUnit);
  }
}

export interface CrossProjectTaskRow {
  matchKey: string;
  title: string;
  externalId: string | null;
  category: string;
  difficultyTier: DifficultyTier;
  difficultyScore: number;
  byProject: Record<string, TaskMetrics>;
  presentCount: number;
  solvedCount: number;
  minValue: number | null;
  maxValue: number | null;
  latestValue: number | null;
  spread: number;
  /** Mean absolute pairwise difference across projects containing a valid metric value. */
  meanDiff: number;
  /** True if solved in an earlier selected project and unsolved in the latest selected project containing this task. */
  solvedRegressed: boolean;
}

export function buildCrossProjectTaskMatrix(
  orderedProjects: readonly Project[],
  metricsById: ReadonlyMap<string, ProjectMetrics>,
  options: {
    metricKey: AnalyticsMetricKey;
    category?: string;
    tier?: "all" | DifficultyTier;
    onlyShared?: boolean;
    query?: string;
    sortBy?: CrossTaskSortKey;
  },
): CrossProjectTaskRow[] {
  const grouped = new Map<
    string,
    {
      matchKey: string;
      title: string;
      externalId: string | null;
      category: string;
      difficultyTier: DifficultyTier;
      difficultyScore: number;
      byProject: Record<string, TaskMetrics>;
    }
  >();

  for (const project of orderedProjects) {
    const metrics = metricsById.get(project.id);
    if (!metrics) continue;
    const tasks = filterProjectTasks(metrics.tasks, options);
    for (const task of tasks) {
      const key = taskMatchKey(task);
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          matchKey: key,
          title: task.title,
          externalId: task.externalId,
          category: task.category,
          difficultyTier: task.difficulty.tier,
          difficultyScore: task.difficulty.difficultyScore,
          byProject: {},
        };
        grouped.set(key, entry);
      } else if (task.difficulty.difficultyScore > entry.difficultyScore) {
        entry.difficultyScore = task.difficulty.difficultyScore;
        entry.difficultyTier = task.difficulty.tier;
      }
      entry.byProject[project.id] = task;
    }
  }

  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const minProjects = options.onlyShared && orderedProjects.length >= 2 ? 2 : 1;
  const rows: CrossProjectTaskRow[] = [];

  for (const entry of grouped.values()) {
    const presentProjects = orderedProjects.filter((p) => Boolean(entry.byProject[p.id]));
    const presentCount = presentProjects.length;
    if (presentCount < minProjects) continue;
    if (
      normalizedQuery &&
      !entry.title.toLowerCase().includes(normalizedQuery) &&
      !(entry.externalId ?? "").toLowerCase().includes(normalizedQuery) &&
      !entry.category.toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }

    let solvedCount = 0;
    const values: number[] = [];
    let latestValue: number | null = null;
    let sawSolvedEarlier = false;
    let solvedRegressed = false;

    for (let i = 0; i < presentProjects.length; i++) {
      const task = entry.byProject[presentProjects[i]!.id]!;
      if (task.solved) {
        solvedCount += 1;
        sawSolvedEarlier = true;
      }
      if (i === presentProjects.length - 1 && !task.solved && sawSolvedEarlier) {
        solvedRegressed = true;
      }
      const val = extractTaskMetricValue(task, options.metricKey);
      if (val !== null && Number.isFinite(val)) {
        values.push(val);
        latestValue = val;
      }
    }

    const minValue = values.length > 0 ? Math.min(...values) : null;
    const maxValue = values.length > 0 ? Math.max(...values) : null;
    const spread = minValue !== null && maxValue !== null ? maxValue - minValue : 0;
    let pairDiffSum = 0;
    let pairDiffCount = 0;
    for (let i = 0; i < values.length; i++) {
      for (let j = i + 1; j < values.length; j++) {
        pairDiffSum += Math.abs(values[i]! - values[j]!);
        pairDiffCount += 1;
      }
    }
    const meanDiff = pairDiffCount > 0 ? pairDiffSum / pairDiffCount : 0;

    rows.push({
      matchKey: entry.matchKey,
      title: entry.title,
      externalId: entry.externalId,
      category: entry.category,
      difficultyTier: entry.difficultyTier,
      difficultyScore: entry.difficultyScore,
      byProject: entry.byProject,
      presentCount,
      solvedCount,
      minValue,
      maxValue,
      latestValue,
      spread,
      meanDiff,
      solvedRegressed,
    });
  }

  const sortBy = options.sortBy ?? "variance";
  rows.sort((a, b) => {
    switch (sortBy) {
      case "variance":
        return b.spread - a.spread || (b.maxValue ?? -1) - (a.maxValue ?? -1) || a.title.localeCompare(b.title);
      case "meanDiff":
        return (
          b.meanDiff - a.meanDiff ||
          b.spread - a.spread ||
          (b.maxValue ?? -1) - (a.maxValue ?? -1) ||
          a.title.localeCompare(b.title)
        );
      case "peak":
        return (b.maxValue ?? -1) - (a.maxValue ?? -1) || b.spread - a.spread || a.title.localeCompare(b.title);
      case "latest":
        return (b.latestValue ?? -1) - (a.latestValue ?? -1) || b.spread - a.spread || a.title.localeCompare(b.title);
      case "difficulty":
        return b.difficultyScore - a.difficultyScore || a.title.localeCompare(b.title);
      case "title":
        return a.title.localeCompare(b.title);
    }
  });

  return rows;
}

export interface LineChartSeries {
  id: string;
  label: string;
  color: string;
  values: Array<number | null>;
}

/**
 * Split a nullable numeric series into contiguous SVG polyline point segments
 * so missing data (`null`) cleanly creates a visual break instead of dropping to 0.
 */
export function buildLineSegments(
  values: readonly (number | null)[],
  xAt: (index: number) => number,
  yAt: (value: number) => number,
): Array<Array<{ index: number; x: number; y: number; value: number }>> {
  const segments: Array<Array<{ index: number; x: number; y: number; value: number }>> = [];
  let current: Array<{ index: number; x: number; y: number; value: number }> = [];

  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (val === null || val === undefined || !Number.isFinite(val)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    current.push({ index: i, x: xAt(i), y: yAt(val), value: val });
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

/** Compute clean human-readable Y axis ceiling and ticks starting from 0. */
export function computeYAxisTicks(
  seriesList: readonly LineChartSeries[],
  tickCount = 4,
): { max: number; ticks: number[] } {
  let rawMax = 0;
  for (const s of seriesList) {
    for (const v of s.values) {
      if (v !== null && Number.isFinite(v) && v > rawMax) {
        rawMax = v;
      }
    }
  }
  if (rawMax <= 0) {
    return { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  }
  // Round ceiling up slightly for clean visual headroom.
  const exp = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const norm = rawMax / exp;
  const niceNorm = norm <= 1.2 ? 1.2 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 3 ? 3 : norm <= 5 ? 5 : norm <= 8 ? 8 : 10;
  const max = niceNorm * exp;
  const ticks: number[] = [];
  for (let i = 0; i <= tickCount; i++) {
    ticks.push((max * i) / tickCount);
  }
  return { max, ticks };
}

export type ScheduleTimelineSortKey = "first_run" | "duration" | "slices" | "title";

export interface ScheduleTimelineSegment {
  index: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  running: boolean;
  runCount: number;
  subagentCount: number;
  tokens: number;
  outcome: TaskScheduleWindow["outcome"];
}

export interface ScheduleTimelineRow {
  /** 1-based rank by earliest execution start (`null` if never scheduled). */
  orderIndex: number | null;
  task: TaskMetrics;
  firstRunMs: number | null;
  lastRunMs: number | null;
  firstFlagMs: number | null;
  segments: ScheduleTimelineSegment[];
}

export interface ScheduleTimelineTick {
  ms: number;
  ratio: number;
  label: string;
}

export interface ScheduleTimelineModel {
  minStartMs: number;
  maxEndMs: number;
  spanMs: number;
  ticks: ScheduleTimelineTick[];
  rows: ScheduleTimelineRow[];
  scheduledCount: number;
  unscheduledCount: number;
}

/** Format a wall-clock timestamp for the scheduling Gantt X axis based on total span. */
export function formatScheduleAxisTime(ms: number, spanMs: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (spanMs <= 6 * 3_600_000) {
    return `${hhmm}:${pad(d.getSeconds())}`;
  }
  if (spanMs <= 24 * 3_600_000) {
    return hhmm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

/**
 * Build a task-by-time scheduling sequence model (Y = task, X = wall-clock time)
 * from `TaskMetrics.scheduleWindows`.
 */
export function buildTaskScheduleTimeline(
  tasks: readonly TaskMetrics[],
  options: {
    sortBy?: ScheduleTimelineSortKey;
    includeUnscheduled?: boolean;
    tickCount?: number;
  } = {},
): ScheduleTimelineModel {
  const parseIso = (iso: string | null | undefined): number | null => {
    if (!iso) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  };

  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = Number.NEGATIVE_INFINITY;

  const baseRows = tasks.map((task) => {
    const rawWindows = task.scheduleWindows ?? [];
    const segments: ScheduleTimelineSegment[] = [];
    for (let i = 0; i < rawWindows.length; i++) {
      const w = rawWindows[i]!;
      const startMs = parseIso(w.startedAt);
      const endMs = parseIso(w.endedAt);
      if (startMs === null || endMs === null) continue;
      const safeEnd = Math.max(startMs, endMs);
      if (startMs < minStartMs) minStartMs = startMs;
      if (safeEnd > maxEndMs) maxEndMs = safeEnd;
      segments.push({
        index: segments.length + 1,
        startMs,
        endMs: safeEnd,
        durationMs: Math.max(0, safeEnd - startMs),
        running: w.running,
        runCount: w.runCount,
        subagentCount: w.subagentCount,
        tokens: w.tokens,
        outcome: w.outcome,
      });
    }

    const firstRunMs =
      parseIso(task.firstRunAt) ?? (segments.length > 0 ? segments[0]!.startMs : null);
    const lastRunMs =
      parseIso(task.lastRunAt) ??
      (segments.length > 0 ? segments[segments.length - 1]!.endMs : null);
    const firstFlagMs =
      parseIso(task.firstFlagAt) ??
      (firstRunMs !== null && task.ttffMs !== null ? firstRunMs + task.ttffMs : null);

    return {
      task,
      firstRunMs,
      lastRunMs,
      firstFlagMs,
      segments,
    };
  });

  // Assign deterministic 1-based scheduling order rank from earliest `firstRunMs`.
  const scheduledSorted = baseRows
    .filter((r) => r.segments.length > 0 && r.firstRunMs !== null)
    .sort(
      (a, b) =>
        (a.firstRunMs ?? 0) - (b.firstRunMs ?? 0) ||
        a.task.title.localeCompare(b.task.title),
    );
  const orderByTaskId = new Map<string, number>();
  scheduledSorted.forEach((r, idx) => {
    orderByTaskId.set(r.task.taskId, idx + 1);
  });

  const scheduledCount = scheduledSorted.length;
  const unscheduledCount = baseRows.length - scheduledCount;

  const includeUnscheduled = options.includeUnscheduled ?? false;
  const visibleRows: ScheduleTimelineRow[] = baseRows
    .filter((r) => includeUnscheduled || r.segments.length > 0)
    .map((r) => ({
      orderIndex: orderByTaskId.get(r.task.taskId) ?? null,
      task: r.task,
      firstRunMs: r.firstRunMs,
      lastRunMs: r.lastRunMs,
      firstFlagMs: r.firstFlagMs,
      segments: r.segments,
    }));

  const sortBy = options.sortBy ?? "first_run";
  visibleRows.sort((a, b) => {
    // Always keep scheduled tasks before unscheduled placeholders.
    const aSched = a.segments.length > 0 ? 0 : 1;
    const bSched = b.segments.length > 0 ? 0 : 1;
    if (aSched !== bSched) return aSched - bSched;

    switch (sortBy) {
      case "first_run":
        return (
          (a.firstRunMs ?? Number.MAX_SAFE_INTEGER) -
            (b.firstRunMs ?? Number.MAX_SAFE_INTEGER) ||
          a.task.title.localeCompare(b.task.title)
        );
      case "duration":
        return b.task.wallClockMs - a.task.wallClockMs || a.task.title.localeCompare(b.task.title);
      case "slices":
        return (
          b.segments.length - a.segments.length ||
          (a.firstRunMs ?? 0) - (b.firstRunMs ?? 0) ||
          a.task.title.localeCompare(b.task.title)
        );
      case "title":
        return a.task.title.localeCompare(b.task.title);
    }
  });

  if (!Number.isFinite(minStartMs) || !Number.isFinite(maxEndMs)) {
    return {
      minStartMs: 0,
      maxEndMs: 0,
      spanMs: 0,
      ticks: [],
      rows: visibleRows,
      scheduledCount,
      unscheduledCount,
    };
  }

  const rawSpan = maxEndMs - minStartMs;
  const safeSpan = Math.max(1_000, rawSpan);
  const safeMaxEnd = rawSpan >= 1_000 ? maxEndMs : minStartMs + 1_000;
  const tickCount = Math.max(2, options.tickCount ?? 5);
  const ticks: ScheduleTimelineTick[] = [];
  for (let i = 0; i <= tickCount; i++) {
    const ratio = i / tickCount;
    const ms = Math.round(minStartMs + safeSpan * ratio);
    ticks.push({
      ms,
      ratio,
      label: formatScheduleAxisTime(ms, safeSpan),
    });
  }

  return {
    minStartMs,
    maxEndMs: safeMaxEnd,
    spanMs: safeSpan,
    ticks,
    rows: visibleRows,
    scheduledCount,
    unscheduledCount,
  };
}

export interface SingleTaskBarItem {
  projectId: string;
  taskId: string | null;
  shortLabel: string;
  projectTitle: string;
  color: string;
  value: number | null;
  solved: boolean;
  usedHint: boolean;
  status: string | null;
}

/** Build per-project bar chart items for a single cross-project aligned task. */
export function buildSingleTaskBarItems(
  row: CrossProjectTaskRow | null,
  projectPoints: readonly ProjectAnalyticsPoint[],
  metricKey: AnalyticsMetricKey,
): SingleTaskBarItem[] {
  if (!row) return [];
  return projectPoints.map((pt) => {
    const task = row.byProject[pt.projectId];
    return {
      projectId: pt.projectId,
      taskId: task?.taskId ?? null,
      shortLabel: pt.shortLabel,
      projectTitle: pt.projectTitle,
      color: pt.color,
      value: task ? extractTaskMetricValue(task, metricKey) : null,
      solved: Boolean(task?.solved),
      usedHint: Boolean(task?.usedHint),
      status: task?.status ?? null,
    };
  });
}

/** Step forward/backward across filtered cross-project task rows, clamped to valid bounds. */
export function stepFocusedTaskMatchKey(
  rows: readonly Pick<CrossProjectTaskRow, "matchKey">[],
  currentMatchKey: string | null,
  delta: number,
): string | null {
  if (rows.length === 0) return null;
  const curIdx = currentMatchKey ? rows.findIndex((r) => r.matchKey === currentMatchKey) : -1;
  const baseIdx = curIdx >= 0 ? curIdx : 0;
  const nextIdx = Math.max(0, Math.min(rows.length - 1, baseIdx + delta));
  return rows[nextIdx]?.matchKey ?? null;
}
