import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type DifficultyTier, type Project, type ProjectMetrics, type Task } from "../api.ts";
import {
  ANALYTICS_METRIC_BY_KEY,
  ANALYTICS_METRICS,
  ANALYTICS_PALETTE,
  buildCrossProjectTaskMatrix,
  buildProjectAnalyticsPoints,
  buildSingleTaskBarItems,
  extractProjectMetricValue,
  extractTaskMetricValue,
  formatCompactDuration,
  formatCompactTokens,
  formatPct,
  stepFocusedTaskMatchKey,
  type AnalyticsMetricKey,
  type CrossTaskSortKey,
  type ProjectAggregateScope,
} from "./analyticsData.ts";
import {
  MultiSeriesLineChart,
  ProjectTokenCompositionBars,
  SingleTaskProjectBarChart,
  TaskScheduleTimelineChart,
} from "./AnalyticsCharts.tsx";
import { IconAnalytics, IconChevronDown, IconRefresh } from "./icons.tsx";
import { Button, SectionTitle } from "./ui.tsx";

interface AnalyticsViewProps {
  projects: readonly Project[];
  tasks: readonly Task[];
  focusedProjectId: string | null;
  onOpenTask: (projectId: string, taskId: string) => void;
  onError?: (message: string | null) => void;
}

const DEFAULT_MAX_AUTO_PROJECTS = 4;

export function AnalyticsView({
  projects,
  tasks,
  focusedProjectId,
  onOpenTask,
  onError,
}: AnalyticsViewProps): React.ReactElement {
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [projectSortOrder, setProjectSortOrder] = useState<"chrono_asc" | "chrono_desc">(
    "chrono_asc",
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectSearch, setProjectSearch] = useState("");
  const [excludeInfra, setExcludeInfra] = useState(false);
  const [excludeUnsolved, setExcludeUnsolved] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [tierFilter, setTierFilter] = useState<"all" | DifficultyTier>("all");

  const [metricKey, setMetricKey] = useState<AnalyticsMetricKey>("totalTokens");
  const [aggregateScope, setAggregateScope] = useState<ProjectAggregateScope>("total");
  const [compositionMode, setCompositionMode] = useState<"utility" | "cache">("utility");

  const [onlySharedTasks, setOnlySharedTasks] = useState(true);
  const [taskSortBy, setTaskSortBy] = useState<CrossTaskSortKey>("variance");
  const [taskQuery, setTaskQuery] = useState("");
  const [focusedMatchKey, setFocusedMatchKey] = useState<string | null>(null);
  const [scheduleProjectId, setScheduleProjectId] = useState<string>("");

  const [metricsCache, setMetricsCache] = useState<Record<string, ProjectMetrics>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [refreshTick, setRefreshTick] = useState(0);

  const taskCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      map.set(t.projectId, (map.get(t.projectId) ?? 0) + 1);
    }
    return map;
  }, [tasks]);

  // Sort all available projects newest-first in picker; initialize defaults from recent active ones.
  const projectsNewestFirst = useMemo(() => {
    return [...projects].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.title.localeCompare(b.title),
    );
  }, [projects]);

  useEffect(() => {
    if (projects.length === 0) return;
    setSelectedProjectIds((prev) => {
      const valid = prev.filter((id) => projects.some((p) => p.id === id));
      if (valid.length > 0) return valid;

      const withTasks = projectsNewestFirst.filter((p) => (taskCountByProject.get(p.id) ?? 0) > 0);
      const pool = withTasks.length > 0 ? withTasks : projectsNewestFirst;
      const picked = pool.slice(0, DEFAULT_MAX_AUTO_PROJECTS).map((p) => p.id);
      if (focusedProjectId && !picked.includes(focusedProjectId)) {
        return [focusedProjectId, ...picked.slice(0, DEFAULT_MAX_AUTO_PROJECTS - 1)];
      }
      return picked;
    });
  }, [focusedProjectId, projects, projectsNewestFirst, taskCountByProject]);

  const orderedSelectedProjects = useMemo(() => {
    const selectedSet = new Set(selectedProjectIds);
    return projects
      .filter((p) => selectedSet.has(p.id))
      .sort((a, b) => {
        const diff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
        return projectSortOrder === "chrono_asc" ? diff : -diff;
      });
  }, [projectSortOrder, projects, selectedProjectIds]);

  const cacheKey = useCallback(
    (pid: string) => `${pid}|infra:${excludeInfra ? 1 : 0}|unsolved:${excludeUnsolved ? 1 : 0}`,
    [excludeInfra, excludeUnsolved],
  );

  // Fetch metrics for any selected project not yet cached under current flags.
  useEffect(() => {
    if (orderedSelectedProjects.length === 0) return;
    const missing = orderedSelectedProjects.filter(
      (p) => !metricsCache[cacheKey(p.id)] || refreshTick > 0,
    );
    if (missing.length === 0) return;

    let cancelled = false;
    setLoadingMap((prev) => {
      const next = { ...prev };
      for (const p of missing) next[p.id] = true;
      return next;
    });

    void Promise.all(
      missing.map(async (p) => {
        try {
          const data = await api.projectMetrics(p.id, { excludeInfra, excludeUnsolved });
          return { pid: p.id, data, err: null as string | null };
        } catch (err) {
          return {
            pid: p.id,
            data: null as ProjectMetrics | null,
            err: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      setMetricsCache((prev) => {
        const next = { ...prev };
        for (const res of results) {
          if (res.data) next[cacheKey(res.pid)] = res.data;
        }
        return next;
      });
      setLoadingMap((prev) => {
        const next = { ...prev };
        for (const res of results) delete next[res.pid];
        return next;
      });
      const firstErr = results.find((r) => r.err)?.err;
      if (firstErr) {
        onError?.(`加载项目分析指标失败: ${firstErr}`);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, excludeInfra, excludeUnsolved, onError, orderedSelectedProjects, refreshTick]);

  const metricsById = useMemo(() => {
    const map = new Map<string, ProjectMetrics>();
    for (const p of orderedSelectedProjects) {
      const hit = metricsCache[cacheKey(p.id)];
      if (hit) map.set(p.id, hit);
    }
    return map;
  }, [cacheKey, metricsCache, orderedSelectedProjects]);

  const availableCategories = useMemo(() => {
    const set = new Set<string>();
    for (const m of metricsById.values()) {
      for (const t of m.tasks) {
        if (t.category) set.add(t.category);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [metricsById]);

  const projectPoints = useMemo(
    () =>
      buildProjectAnalyticsPoints(orderedSelectedProjects, metricsById, {
        category: categoryFilter,
        tier: tierFilter,
      }),
    [categoryFilter, metricsById, orderedSelectedProjects, tierFilter],
  );

  const activeMetric = ANALYTICS_METRIC_BY_KEY[metricKey];
  const anyLoading = orderedSelectedProjects.some((p) => loadingMap[p.id]);

  // Project-level multi-line / trend series
  const projectTrendSeries = useMemo(() => {
    const primaryValues = projectPoints.map((pt) =>
      extractProjectMetricValue(pt, metricKey, aggregateScope),
    );
    const list = [
      {
        id: "primary",
        label:
          aggregateScope === "avgPerTask" && !activeMetric.isRateOrAvg
            ? `单题平均${activeMetric.label}`
            : activeMetric.label,
        color: "#38bdf8",
        values: primaryValues,
      },
    ];
    // For totalTokens, overlay Waste Tokens so operators see wasted vs total trend at a glance.
    if (metricKey === "totalTokens") {
      list.push({
        id: "waste",
        label:
          aggregateScope === "avgPerTask" ? "单题平均 Waste Tokens" : "空跑浪费 Waste Tokens",
        color: "#f87171",
        values: projectPoints.map((pt) =>
          extractProjectMetricValue(pt, "wasteTokens", aggregateScope),
        ),
      });
      list.push({
        id: "winning",
        label:
          aggregateScope === "avgPerTask"
            ? "单题平均 Winning Tokens"
            : "关键路径 Winning Tokens",
        color: "#34d399",
        values: projectPoints.map((pt) =>
          aggregateScope === "avgPerTask"
            ? Math.round(pt.winningLineTokens / Math.max(1, pt.taskCount))
            : pt.winningLineTokens,
        ),
      });
    } else if (metricKey === "wallClockMs") {
      list.push({
        id: "ttff",
        label: "平均 TTFF (首次拿 Flag)",
        color: "#34d399",
        values: projectPoints.map((pt) => pt.avgTtffMs),
      });
    }
    return list;
  }, [activeMetric.isRateOrAvg, activeMetric.label, aggregateScope, metricKey, projectPoints]);

  // Cross-project aligned tasks matrix
  const crossTaskRows = useMemo(
    () =>
      buildCrossProjectTaskMatrix(orderedSelectedProjects, metricsById, {
        metricKey,
        category: categoryFilter,
        tier: tierFilter,
        onlyShared: onlySharedTasks,
        query: taskQuery,
        sortBy: taskSortBy,
      }),
    [
      categoryFilter,
      metricKey,
      metricsById,
      onlySharedTasks,
      orderedSelectedProjects,
      taskQuery,
      taskSortBy,
      tierFilter,
    ],
  );

  const scheduleProject = useMemo(() => {
    if (orderedSelectedProjects.length === 0) return null;
    if (scheduleProjectId) {
      const hit = orderedSelectedProjects.find((p) => p.id === scheduleProjectId);
      if (hit) return hit;
    }
    if (focusedProjectId) {
      const hit = orderedSelectedProjects.find((p) => p.id === focusedProjectId);
      if (hit) return hit;
    }
    return orderedSelectedProjects[orderedSelectedProjects.length - 1] ?? null;
  }, [focusedProjectId, orderedSelectedProjects, scheduleProjectId]);

  const scheduleTasks = useMemo(() => {
    if (!scheduleProject) return [];
    const pm = metricsById.get(scheduleProject.id);
    if (!pm) return [];
    return pm.tasks.filter((t) => {
      if (categoryFilter !== "all" && t.category !== categoryFilter) return false;
      if (tierFilter !== "all" && t.difficulty.tier !== tierFilter) return false;
      return true;
    });
  }, [categoryFilter, metricsById, scheduleProject, tierFilter]);

  useEffect(() => {
    if (crossTaskRows.length === 0) {
      setFocusedMatchKey(null);
      return;
    }
    if (focusedMatchKey && crossTaskRows.some((r) => r.matchKey === focusedMatchKey)) {
      return;
    }
    setFocusedMatchKey(crossTaskRows[0]!.matchKey);
  }, [crossTaskRows, focusedMatchKey]);

  const focusedRowIndex = useMemo(() => {
    if (!focusedMatchKey) return crossTaskRows.length > 0 ? 0 : -1;
    const idx = crossTaskRows.findIndex((r) => r.matchKey === focusedMatchKey);
    return idx >= 0 ? idx : crossTaskRows.length > 0 ? 0 : -1;
  }, [crossTaskRows, focusedMatchKey]);

  const focusedTaskRow = useMemo(
    () => (focusedRowIndex >= 0 ? crossTaskRows[focusedRowIndex] ?? null : null),
    [crossTaskRows, focusedRowIndex],
  );

  const focusedTaskBarItems = useMemo(
    () => buildSingleTaskBarItems(focusedTaskRow, projectPoints, metricKey),
    [focusedTaskRow, metricKey, projectPoints],
  );

  const stepFocusedTask = useCallback(
    (delta: number) => {
      const nextKey = stepFocusedTaskMatchKey(crossTaskRows, focusedTaskRow?.matchKey ?? null, delta);
      if (nextKey) setFocusedMatchKey(nextKey);
    },
    [crossTaskRows, focusedTaskRow?.matchKey],
  );

  const focusedTaskTokenSeries = useMemo(() => {
    if (!focusedTaskRow) return [];
    return [
      {
        id: "total",
        label: "总 Tokens",
        color: "#38bdf8",
        values: projectPoints.map(
          (pt) => focusedTaskRow.byProject[pt.projectId]?.costBreakdown.totalTokens ?? null,
        ),
      },
      {
        id: "winning",
        label: "Winning 关键链",
        color: "#34d399",
        values: projectPoints.map(
          (pt) => focusedTaskRow.byProject[pt.projectId]?.costBreakdown.winningLineTokens ?? null,
        ),
      },
      {
        id: "waste",
        label: "Waste 零产出",
        color: "#f87171",
        values: projectPoints.map(
          (pt) => focusedTaskRow.byProject[pt.projectId]?.costBreakdown.wasteTokens ?? null,
        ),
      },
    ];
  }, [focusedTaskRow, projectPoints]);

  const focusedTaskTimeSeries = useMemo(() => {
    if (!focusedTaskRow) return [];
    return [
      {
        id: "wallClockMs",
        label: "总耗时 (Wall Clock)",
        color: "#a78bfa",
        values: projectPoints.map(
          (pt) => focusedTaskRow.byProject[pt.projectId]?.wallClockMs ?? null,
        ),
      },
      {
        id: "ttffMs",
        label: "首次拿 Flag (TTFF)",
        color: "#34d399",
        values: projectPoints.map(
          (pt) => focusedTaskRow.byProject[pt.projectId]?.ttffMs ?? null,
        ),
      },
    ];
  }, [focusedTaskRow, projectPoints]);

  const filteredPickerProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projectsNewestFirst;
    return projectsNewestFirst.filter(
      (p) => p.title.toLowerCase().includes(q) || p.id.toLowerCase().includes(q),
    );
  }, [projectSearch, projectsNewestFirst]);

  const toggleProject = (pid: string): void => {
    setSelectedProjectIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid],
    );
  };

  const selectRecentN = (n: number): void => {
    const withTasks = projectsNewestFirst.filter((p) => (taskCountByProject.get(p.id) ?? 0) > 0);
    const pool = withTasks.length > 0 ? withTasks : projectsNewestFirst;
    setSelectedProjectIds(pool.slice(0, n).map((p) => p.id));
  };

  const handleManualRefresh = (): void => {
    setMetricsCache({});
    setRefreshTick((t) => t + 1);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--color-bg)]">
      {/* Top toolbar */}
      <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] bg-[var(--color-panel)]/80 px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--color-text)]">
              <IconAnalytics size={15} className="text-[var(--color-accent)]" />
              <span>跨项目调试分析</span>
            </div>
            <button
              type="button"
              onClick={() => setPickerOpen((o) => !o)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/80 px-2.5 py-1 text-xs text-[var(--color-text)] hover:border-[var(--color-accent)]/60"
            >
              <span>已选项目 ({orderedSelectedProjects.length})</span>
              <IconChevronDown
                size={11}
                className={`transition-transform ${pickerOpen ? "rotate-180" : ""}`}
              />
            </button>
            <div className="hidden flex-wrap items-center gap-1 md:flex">
              {projectPoints.slice(0, 6).map((pt) => (
                <button
                  key={pt.projectId}
                  type="button"
                  onClick={() => toggleProject(pt.projectId)}
                  title={`${pt.projectTitle}（点击移除）`}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]/60 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-text)] hover:border-[var(--color-danger)]/60"
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: pt.color }}
                  />
                  <span className="max-w-32 truncate">{pt.shortLabel}</span>
                </button>
              ))}
              {projectPoints.length > 6 && (
                <span className="font-mono text-[10px] text-[var(--color-muted)]">
                  +{projectPoints.length - 6}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
              title="按题目分类筛选"
            >
              <option value="all">全部分类</option>
              {availableCategories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>

            <select
              value={tierFilter}
              onChange={(e) => setTierFilter(e.target.value as "all" | DifficultyTier)}
              className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
              title="按实际因果难度分桶筛选"
            >
              <option value="all">全部难度</option>
              <option value="low">低难度 (≤3)</option>
              <option value="medium">中难度 (3–7)</option>
              <option value="high">高难度 (&gt;7)</option>
            </select>

            <select
              value={projectSortOrder}
              onChange={(e) =>
                setProjectSortOrder(e.target.value as "chrono_asc" | "chrono_desc")
              }
              className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
              title="X 轴项目排列方向"
            >
              <option value="chrono_asc">时间演进 (旧→新)</option>
              <option value="chrono_desc">时间倒序 (新→旧)</option>
            </select>

            <label className="flex cursor-pointer items-center gap-1 rounded-md border border-[var(--color-border)]/70 bg-[var(--color-bg)]/50 px-2 py-1 text-[11px] text-[var(--color-muted)]">
              <input
                type="checkbox"
                checked={excludeInfra}
                onChange={(e) => setExcludeInfra(e.target.checked)}
                className="accent-[var(--color-accent)]"
              />
              <span>排除基建异常</span>
            </label>

            <label className="flex cursor-pointer items-center gap-1 rounded-md border border-[var(--color-border)]/70 bg-[var(--color-bg)]/50 px-2 py-1 text-[11px] text-[var(--color-muted)]">
              <input
                type="checkbox"
                checked={excludeUnsolved}
                onChange={(e) => setExcludeUnsolved(e.target.checked)}
                className="accent-[var(--color-accent)]"
              />
              <span>仅已解题目</span>
            </label>

            <Button size="xs" variant="secondary" disabled={anyLoading} onClick={handleManualRefresh}>
              <IconRefresh size={11} className={anyLoading ? "animate-spin" : ""} />
              <span>{anyLoading ? "加载中…" : "刷新"}</span>
            </Button>
          </div>
        </div>

        {/* Collapsible multi-project selector */}
        {pickerOpen && (
          <div className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/85 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={projectSearch}
                  onChange={(e) => setProjectSearch(e.target.value)}
                  placeholder="搜索项目名或 ID…"
                  className="w-48 rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-1 text-xs text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                />
                <Button size="xs" variant="ghost" onClick={() => selectRecentN(3)}>
                  最近 3 个
                </Button>
                <Button size="xs" variant="ghost" onClick={() => selectRecentN(5)}>
                  最近 5 个
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    setSelectedProjectIds(
                      projectsNewestFirst
                        .filter((p) => (taskCountByProject.get(p.id) ?? 0) > 0)
                        .map((p) => p.id),
                    )
                  }
                >
                  全部有任务项目
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setSelectedProjectIds([])}>
                  清空
                </Button>
              </div>
              <Button size="xs" variant="secondary" onClick={() => setPickerOpen(false)}>
                收起
              </Button>
            </div>

            <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {filteredPickerProjects.map((project) => {
                const checked = selectedProjectIds.includes(project.id);
                const orderIdx = orderedSelectedProjects.findIndex((p) => p.id === project.id);
                const color =
                  orderIdx >= 0
                    ? ANALYTICS_PALETTE[orderIdx % ANALYTICS_PALETTE.length]
                    : undefined;
                const count = taskCountByProject.get(project.id) ?? 0;
                return (
                  <label
                    key={project.id}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2 py-1 text-xs transition-colors ${
                      checked
                        ? "border-[var(--color-accent)]/60 bg-[var(--color-panel-2)]/70 text-[var(--color-text)]"
                        : "border-[var(--color-border)]/70 bg-[var(--color-panel)]/40 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProject(project.id)}
                        className="accent-[var(--color-accent)]"
                      />
                      {color && (
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: color }}
                        />
                      )}
                      <span className="truncate">{project.title}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] opacity-75">{count} 题</span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {/* Metric selector bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-1">
            {ANALYTICS_METRICS.map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={() => setMetricKey(m.key)}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  metricKey === m.key
                    ? "border border-[var(--color-accent)]/50 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          {!activeMetric.isRateOrAvg && (
            <div className="flex items-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setAggregateScope("total")}
                className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
                  aggregateScope === "total"
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                项目总量
              </button>
              <button
                type="button"
                onClick={() => setAggregateScope("avgPerTask")}
                className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
                  aggregateScope === "avgPerTask"
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                单题均值
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main scrollable analytics body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 sm:p-4">
        {orderedSelectedProjects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--color-border)] bg-[var(--color-panel)]/40 p-10 text-center text-xs text-[var(--color-muted)]">
            请先在上方「已选项目」中至少勾选 1 个项目（建议选择 2 个及以上同题库迭代项目进行对比）。
          </div>
        ) : (
          <>
            {/* Section 1: Project-level trend line + Token breakdown */}
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
              <section className="suisei-card rounded-xl border border-[var(--color-border)] p-3.5 xl:col-span-7">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <SectionTitle>
                      项目级趋势折线图 ·{" "}
                      {aggregateScope === "avgPerTask" && !activeMetric.isRateOrAvg
                        ? `单题平均${activeMetric.label}`
                        : activeMetric.label}
                    </SectionTitle>
                    <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">
                      横轴按选中项目顺序排列，支持悬浮查看精确指标与点击图例筛选曲线。
                    </p>
                  </div>
                  <span className="font-mono text-[10px] text-[var(--color-muted)]">
                    {activeMetric.lowerIsBetter ? "↓ 越低越优" : "↑ 越高越优"}
                  </span>
                </div>

                <MultiSeriesLineChart
                  labels={projectPoints.map((pt) => pt.shortLabel)}
                  subLabels={projectPoints.map(
                    (pt) => `${pt.projectTitle} (${pt.solvedCount}/${pt.taskCount} solved)`,
                  )}
                  series={projectTrendSeries}
                  formatValue={activeMetric.format}
                  formatAxis={activeMetric.formatAxis}
                  height={230}
                />
              </section>

              <section className="suisei-card rounded-xl border border-[var(--color-border)] p-3.5 xl:col-span-5">
                <SectionTitle>多项目 Token 构成对比</SectionTitle>
                <p className="mt-0.5 mb-2.5 text-[11px] text-[var(--color-muted)]">
                  切换效用构成（关键链 vs 空跑浪费）与输入缓存分布。
                </p>
                <ProjectTokenCompositionBars
                  points={projectPoints}
                  mode={compositionMode}
                  onChangeMode={setCompositionMode}
                />
              </section>
            </div>

            {/* Project summary comparison table */}
            <section className="suisei-card rounded-xl border border-[var(--color-border)] p-3.5">
              <SectionTitle>项目总体效率矩阵 ({projectPoints.length})</SectionTitle>
              <div className="mt-2.5 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
                    <tr>
                      <th className="py-1.5 pr-3">项目</th>
                      <th className="py-1.5 pr-3">已解 / 题数</th>
                      <th className="py-1.5 pr-3">解决率</th>
                      <th className="py-1.5 pr-3">总 Tokens</th>
                      <th className="py-1.5 pr-3">均单题 Tokens</th>
                      <th className="py-1.5 pr-3">空跑 Waste</th>
                      <th className="py-1.5 pr-3">Cache 命中</th>
                      <th className="py-1.5 pr-3">Goodput</th>
                      <th className="py-1.5 pr-3">均耗时 / TTFF</th>
                      <th className="py-1.5">Subagent (有效率) / 超时</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px] tabular-nums">
                    {projectPoints.map((pt) => {
                      const wastePct = pt.totalTokens > 0 ? pt.wasteTokens / pt.totalTokens : 0;
                      const avgTok =
                        pt.taskCount > 0 ? Math.round(pt.totalTokens / pt.taskCount) : 0;
                      return (
                        <tr key={pt.projectId}>
                          <td className="py-1.5 pr-3 font-sans">
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-text)]">
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: pt.color }}
                              />
                              <span title={pt.projectTitle}>{pt.shortLabel}</span>
                            </span>
                          </td>
                          <td className="py-1.5 pr-3">
                            {pt.solvedCount}/{pt.taskCount}
                          </td>
                          <td className="py-1.5 pr-3 text-emerald-400">
                            {formatPct(pt.passRate)}
                          </td>
                          <td className="py-1.5 pr-3">{formatCompactTokens(pt.totalTokens)}</td>
                          <td className="py-1.5 pr-3 text-[var(--color-muted)]">
                            {formatCompactTokens(avgTok)}
                          </td>
                          <td className="py-1.5 pr-3 text-rose-300">
                            {formatCompactTokens(pt.wasteTokens)} ({formatPct(wastePct)})
                          </td>
                          <td className="py-1.5 pr-3">{formatPct(pt.cacheHitRate)}</td>
                          <td className="py-1.5 pr-3">{formatPct(pt.goodputCostRatio)}</td>
                          <td className="py-1.5 pr-3">
                            {formatCompactDuration(pt.avgWallClockMs)} /{" "}
                            {formatCompactDuration(pt.avgTtffMs)}
                          </td>
                          <td className="py-1.5">
                            {pt.subagentRuns} ({formatPct(pt.effectiveSubagentRate)}) /{" "}
                            <span
                              className={
                                pt.timeoutRuns > 0 ? "text-amber-400" : "text-[var(--color-muted)]"
                              }
                            >
                              {pt.timeoutRuns}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Task Scheduling Sequence Timeline */}
            {scheduleProject && (
              <section className="suisei-card space-y-2.5 rounded-xl border border-[var(--color-border)] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <SectionTitle>
                      任务调度时序图 · {scheduleProject.title}（纵轴：任务 · 横轴：时间）
                    </SectionTitle>
                    <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">
                      直观呈现单次运行中各任务的启动先后、并发与软预算轮转切分切片；点击任务条可进入对应任务工作台。
                    </p>
                  </div>
                  {orderedSelectedProjects.length > 1 && (
                    <select
                      value={scheduleProject.id}
                      onChange={(e) => setScheduleProjectId(e.target.value)}
                      className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
                      aria-label="选择时序图所属项目"
                    >
                      {orderedSelectedProjects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <TaskScheduleTimelineChart
                  tasks={scheduleTasks}
                  onSelectTask={(t) => onOpenTask(t.projectId, t.taskId)}
                />
              </section>
            )}

            {/* Section 2: Cross-Project Per-Task Bar Chart (one task at a time with Prev/Next navigation) */}
            <section
              className="suisei-card space-y-3 rounded-xl border border-[var(--color-border)] p-3.5 focus:outline-none"
              tabIndex={0}
              onKeyDown={(e) => {
                const tag = (e.target as HTMLElement | null)?.tagName;
                if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  stepFocusedTask(-1);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  stepFocusedTask(1);
                }
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <SectionTitle>
                    跨项目各任务趋势对比 · {activeMetric.label} ({crossTaskRows.length} 题)
                  </SectionTitle>
                  <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">
                    按单题横向对比各选中项目的柱状指标；支持左右切换题目（或键盘 ← / →），点击柱条进入任务工作台。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <input
                    type="text"
                    value={taskQuery}
                    onChange={(e) => setTaskQuery(e.target.value)}
                    placeholder="过滤任务名称…"
                    className="w-36 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                  />

                  <select
                    value={taskSortBy}
                    onChange={(e) => setTaskSortBy(e.target.value as CrossTaskSortKey)}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
                  >
                    <option value="variance">按跨项目极差 (大→小)</option>
                    <option value="meanDiff">按差值均值 (大→小)</option>
                    <option value="peak">按峰值 (高→低)</option>
                    <option value="latest">按最新项目值 (高→低)</option>
                    <option value="difficulty">按难度分 (高→低)</option>
                    <option value="title">按任务名</option>
                  </select>

                  {orderedSelectedProjects.length >= 2 && (
                    <label className="flex cursor-pointer items-center gap-1 rounded border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-2 py-1 text-[11px] text-[var(--color-muted)]">
                      <input
                        type="checkbox"
                        checked={onlySharedTasks}
                        onChange={(e) => setOnlySharedTasks(e.target.checked)}
                        className="accent-[var(--color-accent)]"
                      />
                      <span>仅共有题目</span>
                    </label>
                  )}
                </div>
              </div>

              {focusedTaskRow && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)]/75 bg-[var(--color-bg)]/55 px-2.5 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={focusedRowIndex <= 0}
                      onClick={() => stepFocusedTask(-1)}
                      aria-label="上一题"
                    >
                      ← 上一题
                    </Button>

                    <select
                      value={focusedTaskRow.matchKey}
                      onChange={(e) => setFocusedMatchKey(e.target.value)}
                      aria-label="选择对比题目"
                      className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-1 font-mono text-xs text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      {crossTaskRows.map((r, i) => (
                        <option key={r.matchKey} value={r.matchKey}>
                          {i + 1}/{crossTaskRows.length} · {r.title}
                        </option>
                      ))}
                    </select>

                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={focusedRowIndex < 0 || focusedRowIndex >= crossTaskRows.length - 1}
                      onClick={() => stepFocusedTask(1)}
                      aria-label="下一题"
                    >
                      下一题 →
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-1.5 py-0.5 text-[var(--color-muted)]">
                      第 {focusedRowIndex + 1} / {crossTaskRows.length} 题
                    </span>
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-1.5 py-0.5 text-[var(--color-muted)]">
                      {focusedTaskRow.category} · 难度 {focusedTaskRow.difficultyScore.toFixed(1)} (
                      {focusedTaskRow.difficultyTier})
                    </span>
                    {focusedTaskRow.presentCount >= 2 && (
                      <>
                        <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-1.5 py-0.5 text-[var(--color-text)]">
                          极差 {activeMetric.format(focusedTaskRow.spread)}
                        </span>
                        <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-1.5 py-0.5 text-[var(--color-text)]">
                          差值均值 {activeMetric.format(focusedTaskRow.meanDiff)}
                        </span>
                      </>
                    )}
                    {focusedTaskRow.solvedRegressed && (
                      <span className="rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 text-rose-300">
                        状态退化
                      </span>
                    )}
                  </div>
                </div>
              )}

              <SingleTaskProjectBarChart
                items={focusedTaskBarItems}
                formatValue={activeMetric.format}
                formatAxis={activeMetric.formatAxis}
                height={255}
                onSelectBar={(item) => {
                  if (item.taskId) onOpenTask(item.projectId, item.taskId);
                }}
                emptyMessage="当前筛选条件下没有可对比的跨项目任务指标（可尝试取消勾选“仅共有题目”或放宽分类筛选）。"
              />
            </section>

            {/* Section 2b: Focused single-task cross-project evolution */}
            {focusedTaskRow && (
              <section className="suisei-card space-y-3 rounded-xl border border-[var(--color-accent)]/35 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <SectionTitle>单任务跨项目追踪 · {focusedTaskRow.title}</SectionTitle>
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                      {focusedTaskRow.category} · 难度 {focusedTaskRow.difficultyScore.toFixed(1)} (
                      {focusedTaskRow.difficultyTier})
                    </span>
                    {focusedTaskRow.solvedRegressed && (
                      <span className="rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                        状态退化（旧项目曾解出，最新项目未解）
                      </span>
                    )}
                  </div>

                  <select
                    value={focusedTaskRow.matchKey}
                    onChange={(e) => setFocusedMatchKey(e.target.value)}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-xs text-[var(--color-text)]"
                  >
                    {crossTaskRows.map((r) => (
                      <option key={r.matchKey} value={r.matchKey}>
                        {r.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/45 p-3">
                    <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                      Token 演化趋势（总量 / 关键链 / 空跑浪费）
                    </div>
                    <MultiSeriesLineChart
                      labels={projectPoints.map((pt) => pt.shortLabel)}
                      subLabels={projectPoints.map((pt) => pt.projectTitle)}
                      series={focusedTaskTokenSeries}
                      formatValue={formatCompactTokens}
                      formatAxis={formatCompactTokens}
                      height={195}
                    />
                  </div>

                  <div className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/45 p-3">
                    <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                      耗时演化趋势（总耗时 Wall Clock / 首次 Flag TTFF）
                    </div>
                    <MultiSeriesLineChart
                      labels={projectPoints.map((pt) => pt.shortLabel)}
                      subLabels={projectPoints.map((pt) => pt.projectTitle)}
                      series={focusedTaskTimeSeries}
                      formatValue={formatCompactDuration}
                      formatAxis={formatCompactDuration}
                      height={195}
                    />
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
                      <tr>
                        <th className="py-1.5 pr-3">项目</th>
                        <th className="py-1.5 pr-3">状态</th>
                        <th className="py-1.5 pr-3">总 Tokens</th>
                        <th className="py-1.5 pr-3">Input / Output / Cached</th>
                        <th className="py-1.5 pr-3">Waste</th>
                        <th className="py-1.5 pr-3">Cache%</th>
                        <th className="py-1.5 pr-3">耗时 / TTFF</th>
                        <th className="py-1.5 pr-3">轮数 / Subagent</th>
                        <th className="py-1.5 pr-3">超时 / 重启</th>
                        <th className="py-1.5">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px] tabular-nums">
                      {projectPoints.map((pt) => {
                        const task = focusedTaskRow.byProject[pt.projectId];
                        if (!task) {
                          return (
                            <tr key={pt.projectId} className="text-[var(--color-muted)]/60">
                              <td className="py-1.5 pr-3 font-sans">{pt.shortLabel}</td>
                              <td colSpan={9} className="py-1.5">
                                未包含该题目
                              </td>
                            </tr>
                          );
                        }
                        return (
                          <tr key={pt.projectId}>
                            <td className="py-1.5 pr-3 font-sans">
                              <span className="inline-flex items-center gap-1.5 text-[var(--color-text)]">
                                <span
                                  className="h-2 w-2 rounded-full"
                                  style={{ backgroundColor: pt.color }}
                                />
                                <span>{pt.shortLabel}</span>
                              </span>
                            </td>
                            <td className="py-1.5 pr-3">
                              <span
                                className={
                                  task.solved
                                    ? "text-emerald-400"
                                    : task.status === "running"
                                      ? "text-[var(--color-accent)]"
                                      : "text-[var(--color-muted)]"
                                }
                              >
                                {task.solved ? (task.usedHint ? "PASS(hint)" : "PASS") : task.status}
                              </span>
                            </td>
                            <td className="py-1.5 pr-3 font-semibold text-[var(--color-text)]">
                              {formatCompactTokens(task.costBreakdown.totalTokens)}
                            </td>
                            <td className="py-1.5 pr-3 text-[var(--color-muted)]">
                              {formatCompactTokens(task.tokenUsage.total.input)} /{" "}
                              {formatCompactTokens(task.tokenUsage.total.output)} /{" "}
                              {formatCompactTokens(task.tokenUsage.total.cached)}
                            </td>
                            <td className="py-1.5 pr-3 text-rose-300">
                              {formatCompactTokens(task.costBreakdown.wasteTokens)}
                            </td>
                            <td className="py-1.5 pr-3">
                              {formatPct(task.costBreakdown.cacheHitRate)}
                            </td>
                            <td className="py-1.5 pr-3">
                              {formatCompactDuration(task.wallClockMs)} /{" "}
                              {formatCompactDuration(task.ttffMs)}
                            </td>
                            <td className="py-1.5 pr-3">
                              R{task.rounds} · {task.effectiveSubagentRuns}/{task.subagentRuns}
                            </td>
                            <td className="py-1.5 pr-3">
                              {task.timeoutRuns} / {task.containerRestarts}
                            </td>
                            <td className="py-1.5 font-sans">
                              <button
                                type="button"
                                onClick={() => onOpenTask(pt.projectId, task.taskId)}
                                className="cursor-pointer text-[11px] text-[var(--color-accent)] hover:underline"
                              >
                                打开工作台 →
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* Section 3: Full cross-project per-task matrix */}
            <section className="suisei-card rounded-xl border border-[var(--color-border)] p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <SectionTitle>
                  全量任务跨项目对比矩阵 ({crossTaskRows.length} 题 · 当前指标：{activeMetric.label})
                </SectionTitle>
                <span className="font-mono text-[10px] text-[var(--color-muted)]">
                  点击行名聚焦上方演化图表
                </span>
              </div>
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-[var(--color-border)] bg-[var(--color-panel)] text-[10px] text-[var(--color-muted)]">
                    <tr>
                      <th className="py-1.5 pr-3">任务</th>
                      <th className="py-1.5 pr-3">分类 / 难度</th>
                      <th className="py-1.5 pr-3">通过数</th>
                      {projectPoints.map((pt) => (
                        <th key={pt.projectId} className="py-1.5 pr-3 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: pt.color }}
                            />
                            <span>{pt.shortLabel}</span>
                          </span>
                        </th>
                      ))}
                      <th className="py-1.5 pr-3">极差</th>
                      <th className="py-1.5">差值均值</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px] tabular-nums">
                    {crossTaskRows.map((row) => {
                      const isFocused = focusedTaskRow?.matchKey === row.matchKey;
                      return (
                        <tr
                          key={row.matchKey}
                          onClick={() => setFocusedMatchKey(row.matchKey)}
                          className={`cursor-pointer transition-colors ${
                            isFocused
                              ? "bg-[var(--color-accent)]/10"
                              : "hover:bg-[var(--color-panel-2)]/50"
                          }`}
                        >
                          <td className="py-1.5 pr-3 font-sans">
                            <span className="font-medium text-[var(--color-accent)]">
                              {row.title}
                            </span>
                            {row.solvedRegressed && (
                              <span className="ml-1.5 rounded bg-rose-500/15 px-1 py-0.2 font-mono text-[9px] text-rose-300">
                                退化
                              </span>
                            )}
                          </td>
                          <td className="py-1.5 pr-3 text-[var(--color-muted)]">
                            {row.category} · {row.difficultyScore.toFixed(1)}
                          </td>
                          <td className="py-1.5 pr-3">
                            {row.solvedCount}/{row.presentCount}
                          </td>
                          {projectPoints.map((pt) => {
                            const task = row.byProject[pt.projectId];
                            if (!task) {
                              return (
                                <td
                                  key={pt.projectId}
                                  className="py-1.5 pr-3 text-[var(--color-muted)]/50"
                                >
                                  —
                                </td>
                              );
                            }
                            const val = extractTaskMetricValue(task, metricKey);
                            return (
                              <td key={pt.projectId} className="py-1.5 pr-3 whitespace-nowrap">
                                <span
                                  className={
                                    task.solved ? "text-[var(--color-text)]" : "text-[var(--color-muted)]"
                                  }
                                >
                                  {activeMetric.format(val)}
                                </span>
                                <span
                                  className={`ml-1 text-[9px] ${
                                    task.solved
                                      ? "text-emerald-400"
                                      : task.status === "running"
                                        ? "text-[var(--color-accent)]"
                                        : "text-rose-300/80"
                                  }`}
                                >
                                  {task.solved ? "✓" : task.status === "running" ? "…" : "✗"}
                                </span>
                              </td>
                            );
                          })}
                          <td className="py-1.5 pr-3 text-[var(--color-muted)]">
                            {row.presentCount >= 2 ? activeMetric.format(row.spread) : "—"}
                          </td>
                          <td className="py-1.5 text-[var(--color-muted)]">
                            {row.presentCount >= 2 ? activeMetric.format(row.meanDiff) : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
