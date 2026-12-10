import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type DifficultyTier,
  type Project,
  type ProjectMetrics,
  type ProjectMetricsComparison,
  type TaskOutlierReason,
  type TokenUsageCounters,
} from "../api.ts";
import { Button, SectionTitle } from "./ui.tsx";
import { TaskScheduleTimelineChart } from "./AnalyticsCharts.tsx";
import { formatTokensExact } from "./TokenUsagePanel.tsx";
import {
  buildTokenComparisonRows,
  deltaToneClass,
  sortTokenComparisonRows,
  type TokenComparisonRow,
  type TokenComparisonSortKey,
} from "./metricsCompare.ts";

interface ProjectMetricsPanelProps {
  projectId: string;
  onSelectTask: (taskId: string) => void;
  onError?: (message: string) => void;
}

type TaskSortKey =
  | "costPerDifficultyUnit"
  | "totalCost"
  | "wasteCost"
  | "goodputCostRatio"
  | "difficultyScore"
  | "wallClockMs";

const TIER_LABELS: Record<DifficultyTier, string> = {
  low: "低难度 (≤3)",
  medium: "中难度 (3–7)",
  high: "高难度 (>7)",
};

const REASON_LABELS: Record<TaskOutlierReason, string> = {
  high_waste_cost: "空跑浪费高",
  duplicate_flag_submits: "重复提交 Flag",
  repeated_timeouts: "多次超时",
  container_restarts: "容器重启",
  high_overhead: "控制面开销高",
  low_goodput: "关键路径占比低",
};

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtUsd(cost: number): string {
  if (cost === 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(3)}`;
}

function fmtTokens(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

function fmtSignedUsd(cost: number): string {
  const sign = cost > 0 ? "+" : cost < 0 ? "-" : "";
  return `${sign}${fmtUsd(Math.abs(cost))}`;
}

function fmtSignedTokens(tokens: number): string {
  const sign = tokens > 0 ? "+" : tokens < 0 ? "-" : "";
  return `${sign}${fmtTokens(Math.abs(tokens))}`;
}

function fmtSignedPct(ratio: number): string {
  const sign = ratio > 0 ? "+" : "";
  return `${sign}${(ratio * 100).toFixed(1)}%`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || ms < 0) return "-";
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

/**
 * Cache hit rate over the canonical metric denominator (`input + cacheRead`).
 *
 * Matches the single-project metrics so a task shows the same rate in both
 * panels. `TokenUsagePanel.formatCacheHitRate` uses a different denominator
 * (it also counts `cacheWrite`), so it is deliberately not used here.
 */
function cacheHitRate(counters: TokenUsageCounters): number {
  const denominator = counters.input + counters.cacheRead;
  return denominator > 0 ? counters.cacheRead / denominator : 0;
}

/** Colour a delta by direction: more tokens is amber, less is emerald; cache hit rate is inverted. */
function deltaClass(delta: number, higherIsBetter = false): string {
  return deltaToneClass(delta, higherIsBetter);
}

export function ProjectMetricsPanel({
  projectId,
  onSelectTask,
  onError,
}: ProjectMetricsPanelProps): React.ReactElement {
  const [metrics, setMetrics] = useState<ProjectMetrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [excludeInfra, setExcludeInfra] = useState(false);
  const [excludeUnsolved, setExcludeUnsolved] = useState(false);
  const [sortBy, setSortBy] = useState<TaskSortKey>("costPerDifficultyUnit");

  const [projects, setProjects] = useState<Project[]>([]);
  const [compareBaselineId, setCompareBaselineId] = useState<string>("");
  const [comparison, setComparison] = useState<ProjectMetricsComparison | null>(null);
  const [loadingCompare, setLoadingCompare] = useState(false);
  const [tokenSortBy, setTokenSortBy] = useState<TokenComparisonSortKey>("totalDelta");

  const loadMetrics = useCallback(async () => {
    setLoading(true);
    try {
      const [nextMetrics, allProjects] = await Promise.all([
        api.projectMetrics(projectId, { excludeInfra, excludeUnsolved }),
        api.projects().catch(() => [] as Project[]),
      ]);
      setMetrics(nextMetrics);
      setProjects(allProjects.filter((p) => p.id !== projectId));
    } catch (err) {
      onError?.(`加载评测指标失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [projectId, excludeInfra, excludeUnsolved, onError]);

  useEffect(() => {
    void loadMetrics();
  }, [loadMetrics]);

  useEffect(() => {
    if (!compareBaselineId) {
      setComparison(null);
      return;
    }
    let cancelled = false;
    setLoadingCompare(true);
    api
      .compareMetrics(compareBaselineId, projectId, { excludeInfra, excludeUnsolved })
      .then((res) => {
        if (!cancelled) setComparison(res);
      })
      .catch((err) => {
        if (!cancelled) {
          onError?.(`项目对比失败: ${err instanceof Error ? err.message : String(err)}`);
          setComparison(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingCompare(false);
      });
    return () => {
      cancelled = true;
    };
  }, [compareBaselineId, projectId, excludeInfra, excludeUnsolved, onError]);

  const useUsd = metrics?.summary.hasUsdCost ?? false;

  const sortedTasks = useMemo(() => {
    const items = metrics?.tasks ?? [];
    return [...items].sort((a, b) => {
      switch (sortBy) {
        case "totalCost":
          return useUsd
            ? b.costBreakdown.totalCost - a.costBreakdown.totalCost
            : b.costBreakdown.totalTokens - a.costBreakdown.totalTokens;
        case "wasteCost":
          return useUsd
            ? b.costBreakdown.wasteCost - a.costBreakdown.wasteCost
            : b.costBreakdown.wasteTokens - a.costBreakdown.wasteTokens;
        case "goodputCostRatio":
          return a.costBreakdown.goodputCostRatio - b.costBreakdown.goodputCostRatio;
        case "difficultyScore":
          return b.difficulty.difficultyScore - a.difficulty.difficultyScore;
        case "wallClockMs":
          return b.wallClockMs - a.wallClockMs;
        case "costPerDifficultyUnit":
        default:
          return useUsd
            ? b.costBreakdown.costPerDifficultyUnit - a.costBreakdown.costPerDifficultyUnit
            : b.costBreakdown.tokensPerDifficultyUnit - a.costBreakdown.tokensPerDifficultyUnit;
      }
    });
  }, [metrics?.tasks, sortBy, useUsd]);

  const tokenRows: TokenComparisonRow[] = useMemo(
    () => (comparison ? buildTokenComparisonRows(comparison.matchedTasks) : []),
    [comparison],
  );

  const sortedTokenRows = useMemo(
    () => sortTokenComparisonRows(tokenRows, tokenSortBy),
    [tokenRows, tokenSortBy],
  );

  if (loading && !metrics) {
    return (
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-4 text-xs text-[var(--color-muted)]">
        正在计算因果难度与成本效率指标...
      </section>
    );
  }

  if (!metrics) {
    return (
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-4 text-xs text-[var(--color-muted)]">
        暂无评测指标数据。
      </section>
    );
  }

  const s = metrics.summary;
  const fmtBudget = (cost: number, tokens: number): string =>
    useUsd ? fmtUsd(cost) : `${fmtTokens(tokens)} tok`;
  const budgetLabel = useUsd ? "成本" : "Token";
  const totalBudget = useUsd ? s.totalCost : s.totalTokens;
  const winVal = useUsd ? s.winningLineCost : s.winningLineTokens;
  const prodVal = useUsd ? s.productiveCost : s.productiveTokens;
  const wasteVal = useUsd ? s.wasteCost : s.wasteTokens;
  const overheadVal = useUsd ? s.overheadCost : s.overheadTokens;
  const segPct = (part: number): string =>
    totalBudget > 0
      ? `${Math.max(0, Math.min(100, (part / totalBudget) * 100)).toFixed(1)}%`
      : "0%";

  return (
    <div className="space-y-3.5">
      {/* Controls & KPI strip */}
      <section className="suisei-card rounded-xl border border-[var(--color-border)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SectionTitle>成本与效率评测总览</SectionTitle>
            {!useUsd && s.totalTokens > 0 && (
              <span className="rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]">
                Token 核算模式
              </span>
            )}
            {s.excludedUnsolvedTasks > 0 && (
              <span
                className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
                title={`均值仅按 ${s.evaluatedTasks} 题已解出题计算；通关率仍按尝试题数 ${s.attemptedTasks} 计算`}
              >
                已排除 {s.excludedUnsolvedTasks} 题未解出
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
              <input
                type="checkbox"
                checked={excludeInfra}
                onChange={(e) => setExcludeInfra(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
              剔除基建/配额故障未解题
            </label>
            <label
              className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-muted)]"
              title="只统计两轮都解出的题目，避免未解题稀释均值"
            >
              <input
                type="checkbox"
                checked={excludeUnsolved}
                onChange={(e) => setExcludeUnsolved(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
              忽略未解出题目
            </label>
            {projects.length > 0 && (
              <select
                value={compareBaselineId}
                onChange={(e) => setCompareBaselineId(e.target.value)}
                className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
                aria-label="选择 Baseline 对比项目"
              >
                <option value="">A/B 对比：选择 Baseline 项目...</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    vs {p.title}
                  </option>
                ))}
              </select>
            )}
            <Button size="sm" variant="ghost" onClick={() => void loadMetrics()} disabled={loading}>
              {loading ? "刷新中..." : "刷新"}
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          <KpiCard
            label="通关率 (无 Hint)"
            value={fmtPct(s.passRate)}
            sub={`${s.solvedTasks}/${s.attemptedTasks} · 无Hint ${fmtPct(s.unaidedPassRate)}`}
          />
          <KpiCard
            label="Flag 覆盖率"
            value={fmtPct(s.flagYieldRate)}
            sub={`${s.totalAcceptedFlags}/${s.totalExpectedFlags} · 重复 ${s.totalDuplicateFlagSubmits}`}
          />
          <KpiCard
            label={`总${budgetLabel} / 单位难度`}
            value={fmtBudget(s.totalCost, s.totalTokens)}
            sub={`单位难度 ${fmtBudget(s.avgCostPerDifficultyUnit, s.avgTokensPerDifficultyUnit)}`}
          />
          <KpiCard
            label="有效产出率 (Goodput)"
            value={fmtPct(s.goodputCostRatio)}
            sub={`含有效探索 ${fmtPct(s.productiveCostRatio)}`}
          />
          <KpiCard
            label="Cache 命中率"
            value={fmtPct(s.cacheHitRate)}
            sub={`有效 Subagent ${fmtPct(s.effectiveSubagentRate)}`}
          />
          <KpiCard
            label="平均耗时 / TTFF"
            value={fmtDuration(s.avgWallClockMs)}
            sub={`TTFF ${fmtDuration(s.avgTtffMs)}`}
          />
        </div>

        {/* 4-way Budget Breakdown Stacked Bar */}
        <div className="mt-3.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-medium text-[var(--color-text)]">{budgetLabel}四分法拆解</span>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-[var(--color-muted)]">
              <span className="text-emerald-400">
                ● 关键路径 {fmtBudget(s.winningLineCost, s.winningLineTokens)} ({segPct(winVal)})
              </span>
              <span className="text-sky-400">
                ● 有效探索 {fmtBudget(s.productiveCost, s.productiveTokens)} ({segPct(prodVal)})
              </span>
              <span className="text-rose-400">
                ● 空跑浪费 {fmtBudget(s.wasteCost, s.wasteTokens)} ({segPct(wasteVal)})
              </span>
              <span className="text-amber-400">
                ● 控制面 {fmtBudget(s.overheadCost, s.overheadTokens)} ({segPct(overheadVal)})
              </span>
            </div>
          </div>
          <div className="mt-2 flex h-2.5 w-full overflow-hidden rounded-full bg-[var(--color-border)]/40">
            {totalBudget > 0 && (
              <>
                <div
                  className="bg-emerald-500/85"
                  style={{ width: segPct(winVal) }}
                  title={`关键路径: ${fmtBudget(s.winningLineCost, s.winningLineTokens)}`}
                />
                <div
                  className="bg-sky-500/80"
                  style={{ width: segPct(prodVal) }}
                  title={`有效探索: ${fmtBudget(s.productiveCost, s.productiveTokens)}`}
                />
                <div
                  className="bg-rose-500/85"
                  style={{ width: segPct(wasteVal) }}
                  title={`空跑浪费: ${fmtBudget(s.wasteCost, s.wasteTokens)}`}
                />
                <div
                  className="bg-amber-500/80"
                  style={{ width: segPct(overheadVal) }}
                  title={`控制面: ${fmtBudget(s.overheadCost, s.overheadTokens)}`}
                />
              </>
            )}
          </div>
        </div>
      </section>

      {/* Task Scheduling Order Gantt Timeline */}
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <SectionTitle>任务调度时序图（纵轴：任务 · 横轴：时间）</SectionTitle>
            <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">
              按首调先后展示各题执行时间段，多段横条对应软预算/队列轮转后的切出与恢复顺序；点击任务可打开工作台。
            </p>
          </div>
        </div>
        <TaskScheduleTimelineChart
          tasks={metrics.tasks}
          onSelectTask={(t) => onSelectTask(t.taskId)}
        />
      </section>

      {/* Optional A/B Comparison Section */}
      {compareBaselineId && (
        <section className="rounded-xl border border-[var(--color-accent)]/40 bg-[var(--color-panel)] p-3.5">
          <div className="flex items-center justify-between gap-2">
            <SectionTitle>
              A/B 对比
              {comparison ? `：${comparison.baselineTitle} → ${comparison.candidateTitle}` : ""}
            </SectionTitle>
            {loadingCompare && (
              <span className="text-[11px] text-[var(--color-muted)]">计算对比中...</span>
            )}
          </div>
          {comparison && (
            <div className="mt-2.5 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 lg:grid-cols-6">
              <KpiCard
                label="通关率 Δ"
                value={fmtSignedPct(comparison.summaryDelta.passRateDelta)}
              />
              <KpiCard
                label="Flag 覆盖 Δ"
                value={fmtSignedPct(comparison.summaryDelta.flagYieldRateDelta)}
              />
              <KpiCard
                label={`总${budgetLabel} Δ`}
                value={
                  useUsd
                    ? fmtSignedUsd(comparison.summaryDelta.totalCostDelta)
                    : fmtSignedTokens(comparison.summaryDelta.totalTokensDelta)
                }
                sub={
                  useUsd
                    ? comparison.summaryDelta.totalCostChangePct !== null
                      ? fmtSignedPct(comparison.summaryDelta.totalCostChangePct)
                      : undefined
                    : comparison.summaryDelta.totalTokensChangePct !== null
                      ? fmtSignedPct(comparison.summaryDelta.totalTokensChangePct)
                      : undefined
                }
              />
              <KpiCard
                label={`单位难度${budgetLabel} Δ`}
                value={
                  useUsd
                    ? fmtSignedUsd(comparison.summaryDelta.avgCostPerDifficultyUnitDelta)
                    : fmtSignedTokens(comparison.summaryDelta.avgTokensPerDifficultyUnitDelta)
                }
              />
              <KpiCard
                label="Goodput Δ"
                value={fmtSignedPct(comparison.summaryDelta.goodputCostRatioDelta)}
              />
              <KpiCard
                label="重复提 Flag Δ"
                value={`${comparison.summaryDelta.duplicateFlagSubmitsDelta >= 0 ? "+" : ""}${comparison.summaryDelta.duplicateFlagSubmitsDelta}`}
                sub={`匹配 ${comparison.matchedTasks.length} 题`}
              />
              <KpiCard
                label="模型调用次数 Δ"
                value={`${comparison.tokenSummary.deltas.calls >= 0 ? "+" : ""}${comparison.tokenSummary.deltas.calls}`}
                sub={`${comparison.tokenSummary.baseline.calls} → ${comparison.tokenSummary.candidate.calls} 次`}
              />
              <KpiCard
                label="Cache 命中率 Δ"
                value={fmtSignedPct(comparison.tokenSummary.deltas.cacheHitRateDelta)}
                valueClassName={deltaClass(comparison.tokenSummary.deltas.cacheHitRateDelta, true)}
                sub={`${fmtPct(comparison.tokenSummary.baseline.cacheHitRate)} → ${fmtPct(comparison.tokenSummary.candidate.cacheHitRate)}`}
              />
            </div>
          )}

          {/* Per-task token usage: where the difference between the two runs actually came from. */}
          {comparison && tokenRows.length > 0 && (
            <div className="mt-3">
              <div className="flex items-center justify-between gap-2">
                <SectionTitle>同题 Token 用量对比 ({tokenRows.length} 题)</SectionTitle>
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                  <span>排序:</span>
                  <select
                    value={tokenSortBy}
                    onChange={(e) => setTokenSortBy(e.target.value as TokenComparisonSortKey)}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
                  >
                    <option value="totalDelta">Total 变化（正→负）</option>
                    <option value="cacheHitRate">Cache 命中率变化（正→负）</option>
                    <option value="input">Input 变化（幅度大→小）</option>
                    <option value="output">Output 变化（幅度大→小）</option>
                    <option value="cached">Cached 变化（幅度大→小）</option>
                    <option value="calls">调用次数变化（幅度大→小）</option>
                    <option value="title">题目名</option>
                  </select>
                </div>
              </div>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
                    <tr>
                      <th className="py-1.5 pr-3">题目</th>
                      <th className="py-1.5 pr-3">状态</th>
                      <th className="py-1.5 pr-3">Input</th>
                      <th className="py-1.5 pr-3">Output</th>
                      <th className="py-1.5 pr-3">Cached</th>
                      <th className="py-1.5 pr-3">Total</th>
                      <th className="py-1.5 pr-3">调用次数</th>
                      <th className="py-1.5 pr-3">Cache 命中率</th>
                      <th className="py-1.5">Total Δ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px]">
                    {sortedTokenRows.map((row) => (
                      <tr key={row.matchKey}>
                        <td className="py-1.5 pr-3 font-sans">
                          <button
                            type="button"
                            onClick={() => onSelectTask(row.taskId)}
                            className="cursor-pointer text-[var(--color-accent)] hover:underline"
                          >
                            {row.title}
                          </button>
                        </td>
                        <td
                          className={`py-1.5 pr-3 ${row.solvedChange > 0 ? "text-emerald-400" : row.solvedChange < 0 ? "text-amber-400" : ""}`}
                        >
                          {row.baselineStatus} → {row.candidateStatus}
                        </td>
                        <td className="py-1.5 pr-3">
                          {formatTokensExact(row.baseline.input)} →{" "}
                          {formatTokensExact(row.candidate.input)}
                          <span className={deltaClass(row.inputDelta)}>
                            {" "}
                            {fmtSignedTokens(row.inputDelta)}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3">
                          {formatTokensExact(row.baseline.output)} →{" "}
                          {formatTokensExact(row.candidate.output)}
                          <span className={deltaClass(row.outputDelta)}>
                            {" "}
                            {fmtSignedTokens(row.outputDelta)}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3">
                          {formatTokensExact(row.baseline.cached)} →{" "}
                          {formatTokensExact(row.candidate.cached)}
                          <span className={deltaClass(row.cachedDelta)}>
                            {" "}
                            {fmtSignedTokens(row.cachedDelta)}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3">
                          {formatTokensExact(row.baseline.totalTokens)} →{" "}
                          {formatTokensExact(row.candidate.totalTokens)}
                          <span className={deltaClass(row.totalTokensDelta)}>
                            {" "}
                            {fmtSignedTokens(row.totalTokensDelta)}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3">
                          {row.baseline.calls} → {row.candidate.calls}
                          <span className={deltaClass(row.callsDelta)}>
                            {" "}
                            {row.callsDelta >= 0 ? "+" : ""}
                            {row.callsDelta}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3">
                          {fmtPct(cacheHitRate(row.baseline))} →{" "}
                          {fmtPct(cacheHitRate(row.candidate))}
                          <span className={deltaClass(row.cacheHitRateDelta, true)}>
                            {" "}
                            {fmtSignedPct(row.cacheHitRateDelta)}
                          </span>
                        </td>
                        <td className={`py-1.5 ${deltaClass(row.totalTokensDelta)}`}>
                          {fmtSignedTokens(row.totalTokensDelta)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Outliers Alerts */}
      {metrics.outliers.length > 0 && (
        <section className="rounded-xl border border-amber-500/35 bg-[var(--color-panel)] p-3.5">
          <SectionTitle>低难度-高消耗 / 异常离群告警 ({metrics.outliers.length})</SectionTitle>
          <div className="mt-2.5 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
                <tr>
                  <th className="py-1.5 pr-3">级别</th>
                  <th className="py-1.5 pr-3">题目</th>
                  <th className="py-1.5 pr-3">实际难度</th>
                  <th className="py-1.5 pr-3">总{budgetLabel}</th>
                  <th className="py-1.5 pr-3">单位难度</th>
                  <th className="py-1.5 pr-3">Goodput</th>
                  <th className="py-1.5 pr-3">空跑浪费</th>
                  <th className="py-1.5">主因诊断</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px]">
                {metrics.outliers.map((alert) => (
                  <tr key={alert.taskId}>
                    <td className="py-1.5 pr-3">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          alert.severity === "high"
                            ? "bg-rose-500/20 text-rose-300"
                            : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {alert.severity.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 font-sans">
                      <button
                        type="button"
                        onClick={() => onSelectTask(alert.taskId)}
                        className="cursor-pointer text-[var(--color-accent)] hover:underline"
                      >
                        {alert.title}
                      </button>
                    </td>
                    <td className="py-1.5 pr-3">
                      {alert.difficultyScore.toFixed(1)} ({alert.difficultyTier})
                    </td>
                    <td className="py-1.5 pr-3">{fmtBudget(alert.totalCost, alert.totalTokens)}</td>
                    <td className="py-1.5 pr-3 text-rose-300">
                      {fmtBudget(alert.costPerDifficultyUnit, alert.tokensPerDifficultyUnit)}
                    </td>
                    <td className="py-1.5 pr-3">{fmtPct(alert.goodputCostRatio)}</td>
                    <td className="py-1.5 pr-3">{fmtBudget(alert.wasteCost, alert.wasteTokens)}</td>
                    <td className="py-1.5 font-sans text-[11px] text-[var(--color-muted)]">
                      {alert.reasons.map((r) => REASON_LABELS[r]).join(" · ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Difficulty Tier Breakdown */}
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
        <SectionTitle>按实际因果难度分桶</SectionTitle>
        <div className="mt-2.5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
              <tr>
                <th className="py-1.5 pr-3">难度档位</th>
                <th className="py-1.5 pr-3">题数</th>
                <th className="py-1.5 pr-3">通关率</th>
                <th className="py-1.5 pr-3">均难度分</th>
                <th className="py-1.5 pr-3">总{budgetLabel}</th>
                <th className="py-1.5 pr-3">单位难度均耗</th>
                <th className="py-1.5 pr-3">Goodput</th>
                <th className="py-1.5">平均耗时</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px]">
              {metrics.byDifficultyTier.map((bucket) => (
                <tr key={bucket.key}>
                  <td className="py-1.5 pr-3 font-sans text-[var(--color-text)]">
                    {TIER_LABELS[bucket.key as DifficultyTier] ?? bucket.key}
                  </td>
                  <td className="py-1.5 pr-3">{bucket.taskCount}</td>
                  <td className="py-1.5 pr-3">{fmtPct(bucket.passRate)}</td>
                  <td className="py-1.5 pr-3">{bucket.avgDifficultyScore.toFixed(2)}</td>
                  <td className="py-1.5 pr-3">{fmtBudget(bucket.totalCost, bucket.totalTokens)}</td>
                  <td className="py-1.5 pr-3">
                    {fmtBudget(bucket.avgCostPerDifficultyUnit, bucket.avgTokensPerDifficultyUnit)}
                  </td>
                  <td className="py-1.5 pr-3">{fmtPct(bucket.goodputCostRatio)}</td>
                  <td className="py-1.5">{fmtDuration(bucket.avgWallClockMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Per-Task Detail Table */}
      <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SectionTitle>单题效率明细 ({sortedTasks.length})</SectionTitle>
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
            <span>排序:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as TaskSortKey)}
              className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)]"
            >
              <option value="costPerDifficultyUnit">单位难度{budgetLabel}（高→低）</option>
              <option value="totalCost">总{budgetLabel}（高→低）</option>
              <option value="wasteCost">空跑浪费（高→低）</option>
              <option value="goodputCostRatio">Goodput（低→高）</option>
              <option value="difficultyScore">实际难度分（高→低）</option>
              <option value="wallClockMs">耗时（长→短）</option>
            </select>
          </div>
        </div>
        <div className="mt-2.5 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
              <tr>
                <th className="py-1.5 pr-3">题目</th>
                <th className="py-1.5 pr-3">状态</th>
                <th className="py-1.5 pr-3">Flag</th>
                <th className="py-1.5 pr-3">难度(跳/Fact)</th>
                <th className="py-1.5 pr-3">总{budgetLabel}</th>
                <th className="py-1.5 pr-3">单位难度</th>
                <th className="py-1.5 pr-3">Goodput</th>
                <th className="py-1.5 pr-3">空跑浪费</th>
                <th className="py-1.5 pr-3">耗时 / TTFF</th>
                <th className="py-1.5">重复提Flag</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border)]/50 font-mono text-[11px]">
              {sortedTasks.map((task) => {
                const hops = task.difficulty.estimated
                  ? `${task.difficulty.currentMaxCausalDepth}*`
                  : `${task.difficulty.criticalPathHops}`;
                return (
                  <tr key={task.taskId}>
                    <td className="py-1.5 pr-3 font-sans">
                      <button
                        type="button"
                        onClick={() => onSelectTask(task.taskId)}
                        className="cursor-pointer text-[var(--color-accent)] hover:underline"
                      >
                        {task.title}
                      </button>
                    </td>
                    <td className="py-1.5 pr-3">
                      <span
                        className={
                          task.solved
                            ? "text-emerald-400"
                            : task.infraAffected
                              ? "text-amber-400"
                              : "text-[var(--color-muted)]"
                        }
                      >
                        {task.solved ? (task.usedHint ? "PASS(hint)" : "PASS") : task.status}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3">
                      {task.acceptedFlagCount}/{task.expectedFlagCount}
                    </td>
                    <td className="py-1.5 pr-3">
                      {task.difficulty.difficultyScore.toFixed(1)} ({hops}/
                      {task.difficulty.winningFactCount})
                    </td>
                    <td className="py-1.5 pr-3">
                      {fmtBudget(task.costBreakdown.totalCost, task.costBreakdown.totalTokens)}
                    </td>
                    <td className="py-1.5 pr-3">
                      {fmtBudget(
                        task.costBreakdown.costPerDifficultyUnit,
                        task.costBreakdown.tokensPerDifficultyUnit,
                      )}
                    </td>
                    <td className="py-1.5 pr-3">{fmtPct(task.costBreakdown.goodputCostRatio)}</td>
                    <td className="py-1.5 pr-3">
                      {fmtBudget(task.costBreakdown.wasteCost, task.costBreakdown.wasteTokens)}
                    </td>
                    <td className="py-1.5 pr-3">
                      {fmtDuration(task.wallClockMs)} / {fmtDuration(task.ttffMs)}
                    </td>
                    <td className="py-1.5">{task.flagSubmitDuplicateCount}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function KpiCard({
  label,
  value,
  valueClassName,
  sub,
}: {
  label: string;
  value: string;
  valueClassName?: string;
  sub?: string;
}): React.ReactElement {
  return (
    <div className="suisei-subcard rounded-lg border border-[var(--color-border)] px-3 py-2.5">
      <div className="text-[10px] text-[var(--color-muted)]">{label}</div>
      <div
        className={`mt-1 font-mono text-base font-semibold tabular-nums ${
          valueClassName ?? "text-[var(--color-text)]"
        }`}
      >
        {value}
      </div>
      {sub && (
        <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
          {sub}
        </div>
      )}
    </div>
  );
}
