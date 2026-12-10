import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskMetrics } from "../api.ts";
import {
  buildLineSegments,
  buildTaskScheduleTimeline,
  computeYAxisTicks,
  formatCompactDuration,
  formatCompactTokens,
  formatScheduleAxisTime,
  type LineChartSeries,
  type ProjectAnalyticsPoint,
  type ScheduleTimelineRow,
  type ScheduleTimelineSegment,
  type ScheduleTimelineSortKey,
  type SingleTaskBarItem,
} from "./analyticsData.ts";

interface MultiSeriesLineChartProps {
  labels: readonly string[];
  subLabels?: readonly (string | undefined)[];
  series: readonly LineChartSeries[];
  formatValue: (value: number | null) => string;
  formatAxis: (value: number) => string;
  height?: number;
  selectedIndex?: number | null;
  onSelectIndex?: (index: number) => void;
  emptyMessage?: string;
}

export function MultiSeriesLineChart({
  labels,
  subLabels,
  series,
  formatValue,
  formatAxis,
  height = 240,
  selectedIndex = null,
  onSelectIndex,
  emptyMessage = "暂无足够数据生成折线图",
}: MultiSeriesLineChartProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [hiddenSeriesIds, setHiddenSeriesIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.round(entry.contentRect.width);
      if (w >= 260) setWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenSeriesIds.has(s.id)),
    [hiddenSeriesIds, series],
  );

  const toggleSeries = (id: string): void => {
    setHiddenSeriesIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else if (visibleSeries.length > 1) {
        next.add(id);
      }
      return next;
    });
  };

  const hasAnyPoint = visibleSeries.some((s) =>
    s.values.some((v) => v !== null && Number.isFinite(v)),
  );

  const padLeft = 58;
  const padRight = 18;
  const padTop = 14;
  const padBottom = 38;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(80, height - padTop - padBottom);

  const { max: yMax, ticks: yTicks } = useMemo(
    () => computeYAxisTicks(visibleSeries, 4),
    [visibleSeries],
  );

  const n = labels.length;
  const xAt = (idx: number): number => {
    if (n <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (n - 1)) * plotW;
  };
  const yAt = (val: number): number => {
    const ratio = yMax > 0 ? Math.min(1, Math.max(0, val / yMax)) : 0;
    return padTop + plotH - ratio * plotH;
  };

  // Thin X-axis labels cleanly when there are many tasks/projects.
  const maxXLabels = Math.max(3, Math.floor(plotW / 84));
  const labelStride = n > maxXLabels ? Math.ceil(n / maxXLabels) : 1;

  const activeIdx = hoverIndex !== null && hoverIndex < n ? hoverIndex : null;
  const activeX = activeIdx !== null ? xAt(activeIdx) : null;

  const handleMouseMove = (evt: React.MouseEvent<SVGSVGElement>): void => {
    if (n === 0) return;
    const rect = evt.currentTarget.getBoundingClientRect();
    const relX = evt.clientX - rect.left;
    if (n === 1) {
      setHoverIndex(0);
      return;
    }
    const clamped = Math.max(padLeft, Math.min(padLeft + plotW, relX));
    const idx = Math.round(((clamped - padLeft) / plotW) * (n - 1));
    setHoverIndex(Math.max(0, Math.min(n - 1, idx)));
  };

  return (
    <div ref={containerRef} className="relative select-none">
      {/* Legend toggles */}
      {series.length > 1 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {series.map((s) => {
            const hidden = hiddenSeriesIds.has(s.id);
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => toggleSeries(s.id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] transition-opacity ${
                  hidden
                    ? "border-[var(--color-border)]/50 bg-transparent text-[var(--color-muted)] opacity-50"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]/70 text-[var(--color-text)]"
                }`}
                title="点击显示/隐藏该曲线"
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: s.color }}
                />
                <span className="max-w-44 truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {!hasAnyPoint || n === 0 ? (
        <div
          style={{ height }}
          className="flex items-center justify-center rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/30 text-xs text-[var(--color-muted)]"
        >
          {emptyMessage}
        </div>
      ) : (
        <div className="relative">
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHoverIndex(null)}
            onClick={() => {
              if (activeIdx !== null) {
                onSelectIndex?.(activeIdx);
              }
            }}
            className={`block overflow-visible ${onSelectIndex ? "cursor-pointer" : ""}`}
          >
            {/* Horizontal grid lines + Y ticks */}
            {yTicks.map((tick, i) => {
              const y = yAt(tick);
              return (
                <g key={i}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={padLeft + plotW}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity={i === 0 ? 0.25 : 0.12}
                    strokeDasharray={i === 0 ? undefined : "3 3"}
                    className="text-[var(--color-muted)]"
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3}
                    textAnchor="end"
                    fontSize={10}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    fill="currentColor"
                    className="text-[var(--color-muted)]"
                  >
                    {formatAxis(tick)}
                  </text>
                </g>
              );
            })}

            {/* Selected index vertical band */}
            {selectedIndex !== null && selectedIndex >= 0 && selectedIndex < n && (
              <line
                x1={xAt(selectedIndex)}
                y1={padTop}
                x2={xAt(selectedIndex)}
                y2={padTop + plotH}
                stroke="var(--color-accent)"
                strokeWidth={1.5}
                strokeOpacity={0.55}
              />
            )}

            {/* Hover crosshair */}
            {activeX !== null && (
              <line
                x1={activeX}
                y1={padTop}
                x2={activeX}
                y2={padTop + plotH}
                stroke="currentColor"
                strokeOpacity={0.32}
                strokeDasharray="3 3"
                className="text-[var(--color-text)]"
              />
            )}

            {/* Series lines and data points */}
            {visibleSeries.map((s) => {
              const segments = buildLineSegments(s.values, xAt, yAt);
              return (
                <g key={s.id}>
                  {segments.map((seg, segIdx) => {
                    if (seg.length < 2) return null;
                    const pointsAttr = seg.map((pt) => `${pt.x},${pt.y}`).join(" ");
                    return (
                      <polyline
                        key={segIdx}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        points={pointsAttr}
                      />
                    );
                  })}
                  {segments.flat().map((pt) => {
                    const isHovered = activeIdx === pt.index;
                    const isSelected = selectedIndex === pt.index;
                    const r = isHovered ? 4.5 : isSelected ? 4 : n > 24 ? 2.2 : 3.2;
                    return (
                      <circle
                        key={`${s.id}-${pt.index}`}
                        cx={pt.x}
                        cy={pt.y}
                        r={r}
                        fill={s.color}
                        stroke="var(--color-panel)"
                        strokeWidth={isHovered || isSelected ? 1.6 : 1}
                      />
                    );
                  })}
                </g>
              );
            })}

            {/* X axis labels */}
            {labels.map((label, idx) => {
              const isLast = idx === n - 1;
              if (idx % labelStride !== 0 && !isLast) return null;
              // Avoid colliding last label with penultimate strided label.
              if (isLast && n > 2 && (n - 1) % labelStride !== 0 && (n - 1) % labelStride < labelStride / 2) {
                return null;
              }
              const x = xAt(idx);
              const short = label.length > 14 ? `${label.slice(0, 12)}…` : label;
              return (
                <text
                  key={`${label}-${idx}`}
                  x={x}
                  y={padTop + plotH + 16}
                  textAnchor={n === 1 ? "middle" : idx === 0 ? "start" : isLast ? "end" : "middle"}
                  fontSize={10}
                  fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  fill="currentColor"
                  className={
                    activeIdx === idx || selectedIndex === idx
                      ? "font-semibold text-[var(--color-accent)]"
                      : "text-[var(--color-muted)]"
                  }
                >
                  {short}
                </text>
              );
            })}
          </svg>

          {/* Floating tooltip */}
          {activeIdx !== null && activeX !== null && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-44 max-w-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)]/95 p-2 text-[11px] shadow-xl backdrop-blur-xs"
              style={{
                left: activeX > width * 0.6 ? undefined : Math.min(width - 220, activeX + 12),
                right: activeX > width * 0.6 ? Math.max(8, width - activeX + 12) : undefined,
              }}
            >
              <div className="truncate font-mono text-[10px] font-semibold text-[var(--color-text)]">
                {labels[activeIdx]}
              </div>
              {subLabels?.[activeIdx] && (
                <div className="truncate font-mono text-[9px] text-[var(--color-muted)]">
                  {subLabels[activeIdx]}
                </div>
              )}
              <div className="mt-1.5 space-y-1">
                {visibleSeries.map((s) => {
                  const val = s.values[activeIdx] ?? null;
                  return (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-3 font-mono text-[10px]"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--color-muted)]">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: s.color }}
                        />
                        <span className="truncate">{s.label}</span>
                      </span>
                      <strong className="shrink-0 text-[var(--color-text)] tabular-nums">
                        {formatValue(val)}
                      </strong>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface SingleTaskProjectBarChartProps {
  items: readonly SingleTaskBarItem[];
  formatValue: (value: number | null) => string;
  formatAxis: (value: number) => string;
  height?: number;
  onSelectBar?: (item: SingleTaskBarItem) => void;
  emptyMessage?: string;
}

/** Grouped vertical bar chart comparing one task across selected projects side-by-side. */
export function SingleTaskProjectBarChart({
  items,
  formatValue,
  formatAxis,
  height = 250,
  onSelectBar,
  emptyMessage = "暂无可对比的跨项目任务指标",
}: SingleTaskProjectBarChartProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.round(entry.contentRect.width);
      if (w >= 260) setWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const hasAnyValue = items.some((d) => d.value !== null && Number.isFinite(d.value));
  const { max: yMax, ticks: yTicks } = useMemo(
    () =>
      computeYAxisTicks(
        [{ id: "bars", label: "", color: "", values: items.map((d) => d.value) }],
        4,
      ),
    [items],
  );

  const padLeft = 58;
  const padRight = 18;
  const padTop = 24;
  const padBottom = 42;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(80, height - padTop - padBottom);
  const n = items.length;
  const slotW = n > 0 ? plotW / n : plotW;
  const barW = Math.max(18, Math.min(54, slotW * 0.52));

  const yAt = (val: number): number => {
    const ratio = yMax > 0 ? Math.min(1, Math.max(0, val / yMax)) : 0;
    return padTop + plotH - ratio * plotH;
  };

  const activeItem = hoverIdx !== null && hoverIdx < n ? items[hoverIdx] : null;
  const activeCenterX = hoverIdx !== null && hoverIdx < n ? padLeft + (hoverIdx + 0.5) * slotW : null;

  return (
    <div ref={containerRef} className="relative select-none">
      {!hasAnyValue || n === 0 ? (
        <div
          style={{ height }}
          className="flex items-center justify-center rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/30 text-xs text-[var(--color-muted)]"
        >
          {emptyMessage}
        </div>
      ) : (
        <div className="relative">
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            onMouseLeave={() => setHoverIdx(null)}
            className="block overflow-visible"
          >
            {/* Horizontal grid lines & Y axis labels */}
            {yTicks.map((tick, i) => {
              const y = yAt(tick);
              return (
                <g key={i}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={padLeft + plotW}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity={i === 0 ? 0.28 : 0.12}
                    strokeDasharray={i === 0 ? undefined : "3 3"}
                    className="text-[var(--color-muted)]"
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3}
                    textAnchor="end"
                    fontSize={10}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    fill="currentColor"
                    className="text-[var(--color-muted)]"
                  >
                    {formatAxis(tick)}
                  </text>
                </g>
              );
            })}

            {/* Project bars */}
            {items.map((item, idx) => {
              const cx = padLeft + (idx + 0.5) * slotW;
              const bx = cx - barW / 2;
              const isHovered = hoverIdx === idx;
              const hasVal = item.value !== null && Number.isFinite(item.value);
              const val = hasVal ? item.value! : 0;
              const topY = hasVal ? Math.min(padTop + plotH - 3, yAt(val)) : padTop + plotH;
              const barH = hasVal ? Math.max(3, padTop + plotH - topY) : 0;
              const shortProj =
                item.shortLabel.length > 14 ? `${item.shortLabel.slice(0, 12)}…` : item.shortLabel;
              const statusTag = item.taskId === null
                ? "未包含"
                : item.solved
                  ? item.usedHint
                    ? "PASS*"
                    : "PASS"
                  : item.status === "running"
                    ? "RUN"
                    : null;

              return (
                <g
                  key={item.projectId}
                  onMouseEnter={() => setHoverIdx(idx)}
                  onClick={() => {
                    if (item.taskId && onSelectBar) onSelectBar(item);
                  }}
                  className={item.taskId && onSelectBar ? "cursor-pointer" : undefined}
                >
                  {/* Transparent hit target across entire column */}
                  <rect
                    x={padLeft + idx * slotW}
                    y={padTop}
                    width={slotW}
                    height={plotH + 26}
                    fill="transparent"
                  />

                  {isHovered && (
                    <rect
                      x={padLeft + idx * slotW + 2}
                      y={padTop}
                      width={Math.max(4, slotW - 4)}
                      height={plotH}
                      rx={4}
                      fill="currentColor"
                      fillOpacity={0.04}
                      className="text-[var(--color-text)]"
                    />
                  )}

                  {hasVal ? (
                    <>
                      <rect
                        x={bx}
                        y={topY}
                        width={barW}
                        height={barH}
                        rx={4}
                        fill={item.color}
                        fillOpacity={isHovered ? 1 : 0.85}
                        stroke={isHovered ? "var(--color-text)" : "none"}
                        strokeOpacity={0.45}
                        strokeWidth={1}
                      />
                      <text
                        x={cx}
                        y={Math.max(12, topY - 5)}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={isHovered ? 700 : 600}
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        fill="currentColor"
                        className="text-[var(--color-text)]"
                      >
                        {formatValue(item.value)}
                      </text>
                    </>
                  ) : (
                    <line
                      x1={bx}
                      y1={padTop + plotH - 1}
                      x2={bx + barW}
                      y2={padTop + plotH - 1}
                      stroke="currentColor"
                      strokeOpacity={0.35}
                      strokeDasharray="3 3"
                      className="text-[var(--color-muted)]"
                    />
                  )}

                  {/* X axis project label + compact status tag */}
                  <text
                    x={cx}
                    y={padTop + plotH + 15}
                    textAnchor="middle"
                    fontSize={10}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    fill="currentColor"
                    className={
                      isHovered
                        ? "font-semibold text-[var(--color-accent)]"
                        : "text-[var(--color-text)]"
                    }
                  >
                    {shortProj}
                  </text>
                  {statusTag && (
                    <text
                      x={cx}
                      y={padTop + plotH + 28}
                      textAnchor="middle"
                      fontSize={9}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      fill={
                        item.solved
                          ? "#34d399"
                          : item.status === "running"
                            ? "#38bdf8"
                            : "currentColor"
                      }
                      className={!item.solved && item.status !== "running" ? "text-[var(--color-muted)]" : undefined}
                    >
                      {statusTag}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {activeItem && activeCenterX !== null && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-44 max-w-68 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)]/95 p-2 text-[11px] shadow-xl backdrop-blur-xs"
              style={{
                left: activeCenterX > width * 0.6 ? undefined : Math.min(width - 230, activeCenterX + 14),
                right: activeCenterX > width * 0.6 ? Math.max(8, width - activeCenterX + 14) : undefined,
              }}
            >
              <div className="flex items-center gap-1.5 font-mono text-[10px] font-semibold text-[var(--color-text)]">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: activeItem.color }}
                />
                <span className="truncate">{activeItem.projectTitle}</span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-3 font-mono text-[10px]">
                <span className="text-[var(--color-muted)]">
                  {activeItem.taskId === null
                    ? "未包含该题目"
                    : activeItem.solved
                      ? activeItem.usedHint
                        ? "已解出 (含提示)"
                        : "已解出 (PASS)"
                      : `状态: ${activeItem.status ?? "-"}`}
                </span>
                <strong className="text-[var(--color-text)] tabular-nums">
                  {formatValue(activeItem.value)}
                </strong>
              </div>
              {activeItem.taskId && onSelectBar && (
                <div className="mt-1 text-[9px] text-[var(--color-accent)]">
                  点击柱条进入该任务工作台 →
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ProjectTokenCompositionBars({
  points,
  mode,
  onChangeMode,
}: {
  points: readonly ProjectAnalyticsPoint[];
  mode: "utility" | "cache";
  onChangeMode: (next: "utility" | "cache") => void;
}): React.ReactElement {
  const maxTotal = useMemo(
    () => Math.max(1, ...points.map((p) => p.totalTokens)),
    [points],
  );

  const legend =
    mode === "utility"
      ? [
          { label: "Winning 关键链", color: "#34d399" },
          { label: "Productive 其他有效", color: "#38bdf8" },
          { label: "Waste 零产出", color: "#f87171" },
          { label: "Overhead 控制面", color: "#fbbf24" },
        ]
      : [
          { label: "Cached 缓存命中", color: "#34d399" },
          { label: "Input 非缓存输入", color: "#38bdf8" },
          { label: "Output 输出", color: "#a78bfa" },
        ];

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 font-mono text-[10px] text-[var(--color-muted)]">
          {legend.map((item) => (
            <span key={item.label} className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: item.color }} />
              <span>{item.label}</span>
            </span>
          ))}
        </div>
        <div className="flex items-center rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => onChangeMode("utility")}
            className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
              mode === "utility"
                ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
            }`}
          >
            效用构成
          </button>
          <button
            type="button"
            onClick={() => onChangeMode("cache")}
            className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
              mode === "cache"
                ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
            }`}
          >
            I/O/C 分布
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {points.map((pt) => {
          const denom = Math.max(1, pt.totalTokens);
          const barWidthPct = Math.max(4, (pt.totalTokens / maxTotal) * 100);
          const segments =
            mode === "utility"
              ? [
                  {
                    label: "Winning",
                    value: pt.winningLineTokens,
                    color: "#34d399",
                  },
                  {
                    label: "Productive",
                    value: pt.productiveTokens,
                    color: "#38bdf8",
                  },
                  {
                    label: "Waste",
                    value: pt.wasteTokens,
                    color: "#f87171",
                  },
                  {
                    label: "Overhead",
                    value: pt.overheadTokens,
                    color: "#fbbf24",
                  },
                ]
              : [
                  {
                    label: "Cached",
                    value: pt.cachedTokens,
                    color: "#34d399",
                  },
                  {
                    label: "Input",
                    value: pt.inputTokens,
                    color: "#38bdf8",
                  },
                  {
                    label: "Output",
                    value: pt.outputTokens,
                    color: "#a78bfa",
                  },
                ];
          const segTotal = Math.max(
            1,
            segments.reduce((acc, s) => acc + s.value, 0),
            denom,
          );

          return (
            <div key={pt.projectId} className="space-y-1">
              <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--color-text)]">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: pt.color }}
                  />
                  <span className="truncate" title={pt.projectTitle}>
                    {pt.shortLabel}
                  </span>
                </span>
                <span className="shrink-0 text-[var(--color-muted)] tabular-nums">
                  {formatCompactTokens(pt.totalTokens)} · 命中{" "}
                  {(pt.cacheHitRate * 100).toFixed(1)}%
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded bg-[var(--color-bg)]">
                <div
                  className="flex h-full overflow-hidden rounded"
                  style={{ width: `${barWidthPct}%` }}
                >
                  {segments.map((seg) =>
                    seg.value > 0 ? (
                      <div
                        key={seg.label}
                        title={`${seg.label}: ${formatCompactTokens(seg.value)} (${((seg.value / segTotal) * 100).toFixed(1)}%)`}
                        style={{
                          width: `${(seg.value / segTotal) * 100}%`,
                          backgroundColor: seg.color,
                        }}
                      />
                    ) : null,
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const OUTCOME_COLORS: Record<ScheduleTimelineSegment["outcome"], { fill: string; label: string }> = {
  solved: { fill: "#34d399", label: "已解出" },
  running: { fill: "#38bdf8", label: "运行中" },
  timeout: { fill: "#fbbf24", label: "超时 / 预算轮转" },
  ended: { fill: "#818cf8", label: "结束 / 让出槽位" },
};

interface TaskScheduleTimelineChartProps {
  tasks: readonly TaskMetrics[];
  onSelectTask?: (task: TaskMetrics) => void;
  emptyMessage?: string;
}

export function TaskScheduleTimelineChart({
  tasks,
  onSelectTask,
  emptyMessage = "暂无任务运行时间记录，调度启动后将自动展示时序分布。",
}: TaskScheduleTimelineChartProps): React.ReactElement {
  const trackRef = useRef<HTMLDivElement>(null);
  const [trackWidth, setTrackWidth] = useState(640);
  const [sortBy, setSortBy] = useState<ScheduleTimelineSortKey>("first_run");
  const [includeUnscheduled, setIncludeUnscheduled] = useState(false);
  const [hoverInfo, setHoverInfo] = useState<{
    row: ScheduleTimelineRow;
    segment: ScheduleTimelineSegment;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.round(entry.contentRect.width);
      if (w >= 200) setTrackWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const model = useMemo(
    () =>
      buildTaskScheduleTimeline(tasks, {
        sortBy,
        includeUnscheduled,
        tickCount: trackWidth >= 680 ? 6 : 4,
      }),
    [includeUnscheduled, sortBy, tasks, trackWidth],
  );

  const padX = 12;
  const plotW = Math.max(120, trackWidth - padX * 2);
  const xAtMs = (ms: number): number => {
    if (model.spanMs <= 0) return padX;
    const ratio = Math.min(1, Math.max(0, (ms - model.minStartMs) / model.spanMs));
    return padX + ratio * plotW;
  };

  const rowH = 28;
  const barH = 14;
  const svgH = Math.max(rowH, model.rows.length * rowH);

  return (
    <div className="space-y-2.5 select-none">
      {/* Toolbar: legend + sort + toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-3 text-[10px] text-[var(--color-muted)]">
          {(["solved", "running", "timeout", "ended"] as const).map((key) => (
            <span key={key} className="inline-flex items-center gap-1">
              <span
                className="h-2.5 w-3 rounded-xs"
                style={{ backgroundColor: OUTCOME_COLORS[key].fill }}
              />
              <span>{OUTCOME_COLORS[key].label}</span>
            </span>
          ))}
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rotate-45 bg-emerald-300" />
            <span>首次 Flag</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {model.unscheduledCount > 0 && (
            <label className="flex cursor-pointer items-center gap-1 rounded border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-2 py-0.5 text-[10px] text-[var(--color-muted)]">
              <input
                type="checkbox"
                checked={includeUnscheduled}
                onChange={(e) => setIncludeUnscheduled(e.target.checked)}
                className="accent-[var(--color-accent)]"
              />
              <span>含未调度 ({model.unscheduledCount})</span>
            </label>
          )}
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as ScheduleTimelineSortKey)}
            className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5 text-[11px] text-[var(--color-text)]"
            aria-label="调度时序图排序方式"
          >
            <option value="first_run">纵轴：按首调先后 (早→晚)</option>
            <option value="duration">纵轴：按总耗时 (长→短)</option>
            <option value="slices">纵轴：按轮转切片数 (多→少)</option>
            <option value="title">纵轴：按任务名称</option>
          </select>
        </div>
      </div>

      {model.rows.length === 0 || model.scheduledCount === 0 ? (
        <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/30 text-xs text-[var(--color-muted)]">
          {emptyMessage}
        </div>
      ) : (
        <div className="relative rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/40">
          {/* Pinned top time-axis header */}
          <div className="flex border-b border-[var(--color-border)]/70 bg-[var(--color-panel)]/70">
            <div className="flex w-44 shrink-0 items-center justify-between border-r border-[var(--color-border)]/70 px-2.5 py-1.5 font-mono text-[10px] text-[var(--color-muted)] sm:w-52">
              <span>任务 ({model.scheduledCount})</span>
              <span>耗时</span>
            </div>
            <div ref={trackRef} className="relative min-w-0 flex-1 py-1.5">
              <svg width={trackWidth} height={18} className="block overflow-visible">
                {model.ticks.map((tick, idx) => {
                  const x = xAtMs(tick.ms);
                  const anchor =
                    idx === 0 ? "start" : idx === model.ticks.length - 1 ? "end" : "middle";
                  return (
                    <text
                      key={`${tick.ms}-${idx}`}
                      x={x}
                      y={12}
                      textAnchor={anchor}
                      fontSize={10}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      fill="currentColor"
                      className="text-[var(--color-muted)]"
                    >
                      {tick.label}
                    </text>
                  );
                })}
              </svg>
            </div>
          </div>

          {/* Scrollable task rows + Gantt timeline */}
          <div className="max-h-96 overflow-y-auto">
            <div className="flex">
              {/* Y-axis task labels */}
              <div className="w-44 shrink-0 divide-y divide-[var(--color-border)]/35 border-r border-[var(--color-border)]/70 sm:w-52">
                {model.rows.map((row) => (
                  <div
                    key={row.task.taskId}
                    style={{ height: rowH }}
                    className="flex items-center justify-between gap-1.5 px-2.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectTask?.(row.task)}
                      title={`${row.task.title} (${row.segments.length} 段调度)`}
                      className={`flex min-w-0 items-center gap-1.5 text-left ${
                        onSelectTask
                          ? "cursor-pointer hover:text-[var(--color-accent)]"
                          : "cursor-default"
                      }`}
                    >
                      <span className="w-5 shrink-0 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                        {row.orderIndex !== null ? `#${row.orderIndex}` : "—"}
                      </span>
                      <span
                        className={`truncate font-medium ${
                          row.task.solved
                            ? "text-emerald-300"
                            : row.task.status === "running"
                              ? "text-[var(--color-accent)]"
                              : "text-[var(--color-text)]"
                        }`}
                      >
                        {row.task.title}
                      </span>
                    </button>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                      {row.segments.length > 0 ? formatCompactDuration(row.task.wallClockMs) : "未启动"}
                    </span>
                  </div>
                ))}
              </div>

              {/* X-axis SVG bars */}
              <div className="relative min-w-0 flex-1">
                <svg
                  width={trackWidth}
                  height={svgH}
                  className="block"
                  onMouseLeave={() => setHoverInfo(null)}
                >
                  {/* Vertical time grid lines */}
                  {model.ticks.map((tick, idx) => {
                    const x = xAtMs(tick.ms);
                    return (
                      <line
                        key={`grid-${idx}`}
                        x1={x}
                        y1={0}
                        x2={x}
                        y2={svgH}
                        stroke="currentColor"
                        strokeOpacity={idx === 0 || idx === model.ticks.length - 1 ? 0.2 : 0.1}
                        strokeDasharray="3 3"
                        className="text-[var(--color-muted)]"
                      />
                    );
                  })}

                  {/* Rows */}
                  {model.rows.map((row, rowIdx) => {
                    const rowTop = rowIdx * rowH;
                    const cy = rowTop + rowH / 2;
                    const firstSeg = row.segments[0];
                    const lastSeg = row.segments[row.segments.length - 1];
                    const spanX1 = firstSeg ? xAtMs(firstSeg.startMs) : 0;
                    const spanX2 = lastSeg ? xAtMs(lastSeg.endMs) : 0;
                    const flagX =
                      row.firstFlagMs !== null &&
                      row.firstFlagMs >= model.minStartMs &&
                      row.firstFlagMs <= model.maxEndMs
                        ? xAtMs(row.firstFlagMs)
                        : null;

                    return (
                      <g key={row.task.taskId}>
                        <line
                          x1={0}
                          y1={rowTop + rowH}
                          x2={trackWidth}
                          y2={rowTop + rowH}
                          stroke="currentColor"
                          strokeOpacity={0.07}
                          className="text-[var(--color-muted)]"
                        />

                        {/* Dashed bridge across rotation/pause gaps for multi-slice tasks */}
                        {row.segments.length > 1 && spanX2 > spanX1 && (
                          <line
                            x1={spanX1}
                            y1={cy}
                            x2={spanX2}
                            y2={cy}
                            stroke="currentColor"
                            strokeOpacity={0.32}
                            strokeWidth={1}
                            strokeDasharray="2 3"
                            className="text-[var(--color-muted)]"
                          />
                        )}

                        {row.segments.map((seg) => {
                          const x1 = xAtMs(seg.startMs);
                          const x2 = xAtMs(seg.endMs);
                          const w = Math.max(4, x2 - x1);
                          const color = OUTCOME_COLORS[seg.outcome].fill;
                          const isHovered =
                            hoverInfo?.row.task.taskId === row.task.taskId &&
                            hoverInfo.segment.index === seg.index;

                          return (
                            <rect
                              key={`${row.task.taskId}-${seg.index}`}
                              x={x1}
                              y={cy - barH / 2}
                              width={w}
                              height={barH}
                              rx={3}
                              fill={color}
                              fillOpacity={isHovered ? 1 : 0.85}
                              stroke={isHovered ? "#ffffff" : color}
                              strokeWidth={isHovered ? 1.4 : 0.5}
                              className={onSelectTask ? "cursor-pointer" : "cursor-default"}
                              onMouseEnter={() =>
                                setHoverInfo({
                                  row,
                                  segment: seg,
                                  x: x1 + w / 2,
                                  y: rowTop,
                                })
                              }
                              onClick={() => onSelectTask?.(row.task)}
                            />
                          );
                        })}

                        {/* First accepted Flag marker */}
                        {flagX !== null && (
                          <polygon
                            points={`${flagX},${cy - 5} ${flagX + 5},${cy} ${flagX},${cy + 5} ${flagX - 5},${cy}`}
                            fill="#6ee7b7"
                            stroke="#064e3b"
                            strokeWidth={1}
                          />
                        )}
                      </g>
                    );
                  })}
                </svg>

                {hoverInfo && (
                  <div
                    className="pointer-events-none absolute z-20 w-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)]/95 p-2 text-[11px] shadow-xl backdrop-blur"
                    style={{
                      left:
                        hoverInfo.x > trackWidth * 0.6
                          ? Math.max(8, hoverInfo.x - 264)
                          : Math.min(Math.max(8, trackWidth - 264), hoverInfo.x + 8),
                      top: Math.max(6, Math.min(Math.max(6, svgH - 96), hoverInfo.y + 4)),
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 font-medium text-[var(--color-text)]">
                      <span className="truncate">
                        {hoverInfo.row.orderIndex !== null ? `#${hoverInfo.row.orderIndex} ` : ""}
                        {hoverInfo.row.task.title}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)]">
                        切片 {hoverInfo.segment.index}/{hoverInfo.row.segments.length}
                      </span>
                    </div>
                    <div className="mt-1 space-y-0.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                      <div>
                        时间:{" "}
                        <span className="text-[var(--color-text)]">
                          {formatScheduleAxisTime(hoverInfo.segment.startMs, 3_600_000)} →{" "}
                          {formatScheduleAxisTime(hoverInfo.segment.endMs, 3_600_000)}
                        </span>{" "}
                        ({formatCompactDuration(hoverInfo.segment.durationMs)})
                      </div>
                      <div>
                        状态:{" "}
                        <span style={{ color: OUTCOME_COLORS[hoverInfo.segment.outcome].fill }}>
                          {OUTCOME_COLORS[hoverInfo.segment.outcome].label}
                        </span>{" "}
                        · Subagent {hoverInfo.segment.subagentCount}/{hoverInfo.segment.runCount}
                      </div>
                      <div>
                        本段 Tokens: {formatCompactTokens(hoverInfo.segment.tokens)} · 全题累计{" "}
                        {formatCompactDuration(hoverInfo.row.task.wallClockMs)}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)]/60 px-2.5 py-1 font-mono text-[10px] text-[var(--color-muted)]">
            <span>
              时间跨度:{" "}
              {formatScheduleAxisTime(model.minStartMs, model.spanMs)} →{" "}
              {formatScheduleAxisTime(model.maxEndMs, model.spanMs)}（总长{" "}
              {formatCompactDuration(model.spanMs)}）
            </span>
            <span>纵轴共 {model.scheduledCount} 个已调度任务</span>
          </div>
        </div>
      )}
    </div>
  );
}
