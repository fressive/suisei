import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildLineSegments,
  computeYAxisTicks,
  formatCompactTokens,
  type LineChartSeries,
  type ProjectAnalyticsPoint,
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
