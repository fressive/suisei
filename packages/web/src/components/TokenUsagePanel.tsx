import { useMemo, useState } from "react";
import type { ModelTokenUsage, TaskStatus, TokenUsageCounters, TokenUsageSummary } from "../api.ts";
import { SectionTitle, StatusBadge } from "./ui.tsx";

export const EMPTY_TOKEN_COUNTERS: TokenUsageCounters = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cached: 0,
  reasoning: 0,
  totalTokens: 0,
  cost: 0,
  calls: 0,
};

export const EMPTY_TOKEN_SUMMARY: TokenUsageSummary = {
  total: EMPTY_TOKEN_COUNTERS,
  byModel: [],
};

export function formatTokensCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  }
  return String(Math.round(value));
}

export function formatTokensExact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  return Math.round(value).toLocaleString();
}

export function formatCacheHitRate(counters: TokenUsageCounters): string {
  const denom = counters.input + counters.cacheRead + counters.cacheWrite;
  if (denom <= 0) return "—";
  const pct = (counters.cacheRead / denom) * 100;
  return `${pct >= 10 || pct === 0 ? pct.toFixed(1) : pct.toFixed(2)}%`;
}

export function formatCostUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "";
  if (cost >= 1) return `$${cost.toFixed(2)}`;
  if (cost >= 0.01) return `$${cost.toFixed(3)}`;
  return `$${cost.toFixed(4)}`;
}

function addIntoCounters(target: TokenUsageCounters, delta: TokenUsageCounters): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  target.cached += delta.cached;
  target.reasoning += delta.reasoning;
  target.totalTokens += delta.totalTokens;
  target.cost += delta.cost;
  target.calls += delta.calls;
}

/** Merge multiple TokenUsageSummary objects on the client (e.g., from live SSE agent updates). */
export function mergeTokenUsageSummaries(
  summaries: readonly (TokenUsageSummary | null | undefined)[],
): TokenUsageSummary {
  const total: TokenUsageCounters = { ...EMPTY_TOKEN_COUNTERS };
  const models = new Map<string, ModelTokenUsage>();

  for (const summary of summaries) {
    if (!summary) continue;
    addIntoCounters(total, summary.total);
    for (const item of summary.byModel) {
      let bucket = models.get(item.model);
      if (!bucket) {
        bucket = {
          model: item.model,
          ...(item.provider ? { provider: item.provider } : {}),
          ...(item.modelId ? { modelId: item.modelId } : {}),
          ...EMPTY_TOKEN_COUNTERS,
        };
        models.set(item.model, bucket);
      }
      addIntoCounters(bucket, item);
    }
  }

  const byModel = Array.from(models.values()).sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.model.localeCompare(b.model);
  });

  return { total, byModel };
}

export function buildTokenTooltip(summary: TokenUsageSummary): string {
  const { total, byModel } = summary;
  const lines = [
    `Total: ${formatTokensExact(total.totalTokens)} (${total.calls} calls)`,
    `Input (I): ${formatTokensExact(total.input)}`,
    `Output (O): ${formatTokensExact(total.output)}${
      total.reasoning > 0 ? ` (reasoning ${formatTokensExact(total.reasoning)})` : ""
    }`,
    `Cached: ${formatTokensExact(total.cached)} (read ${formatTokensExact(total.cacheRead)} / write ${formatTokensExact(total.cacheWrite)})`,
    `Cache 命中率: ${formatCacheHitRate(total)}`,
  ];
  if (total.cost > 0) {
    lines.push(`Cost: ${formatCostUsd(total.cost)}`);
  }
  if (byModel.length > 0) {
    lines.push("按模型:");
    for (const entry of byModel) {
      lines.push(
        `  ${entry.model}: I ${formatTokensExact(entry.input)} / O ${formatTokensExact(entry.output)} / C ${formatTokensExact(entry.cached)} (Total ${formatTokensExact(entry.totalTokens)})`,
      );
    }
  }
  return lines.join("\n");
}

export function TokenSummaryInline({
  summary,
  label = "Token",
  onClick,
  active = false,
}: {
  summary?: TokenUsageSummary | null;
  label?: string;
  onClick?: () => void;
  active?: boolean;
}): React.ReactElement {
  const safe = summary ?? EMPTY_TOKEN_SUMMARY;
  const { total } = safe;
  const tooltip = buildTokenTooltip(safe);

  const inner = (
    <span className="inline-flex max-w-full flex-wrap items-center gap-x-1 gap-y-0.5">
      <span className="whitespace-nowrap text-[var(--color-muted)]">{label}</span>
      <strong className="whitespace-nowrap text-[var(--color-text)]">
        {formatTokensCompact(total.totalTokens)}
      </strong>
      {total.totalTokens > 0 && (
        <span className="hidden whitespace-nowrap text-[10px] text-[var(--color-muted)] sm:inline">
          (I <span className="text-[var(--color-accent)]">{formatTokensCompact(total.input)}</span>{" "}
          / O <span className="text-[var(--color-warn)]">{formatTokensCompact(total.output)}</span>{" "}
          / C <span className="text-[var(--color-ok)]">{formatTokensCompact(total.cached)}</span>)
        </span>
      )}
    </span>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={`${tooltip}\n点击查看按模型 I/O/Cached 明细`}
        className={`inline-flex cursor-pointer items-center rounded border px-2 py-0.5 font-mono text-[11px] tabular-nums transition-colors ${
          active
            ? "border-[var(--color-accent)]/70 bg-[var(--color-accent)]/15"
            : "border-[var(--color-border)] bg-[var(--color-bg)]/60 hover:border-[var(--color-accent)]/50"
        }`}
      >
        {inner}
      </button>
    );
  }

  return (
    <span title={tooltip} className="inline-flex items-center font-mono tabular-nums">
      {inner}
    </span>
  );
}

export interface TaskTokenRow {
  taskId: string;
  taskTitle: string;
  status: TaskStatus;
  tokenUsage: TokenUsageSummary;
}

export function TokenUsageCard({
  title,
  summary,
  taskRows,
  onSelectTask,
  compact = false,
  onClose,
}: {
  title: string;
  summary?: TokenUsageSummary | null;
  taskRows?: TaskTokenRow[];
  onSelectTask?: (taskId: string) => void;
  compact?: boolean;
  onClose?: () => void;
}): React.ReactElement {
  const [viewMode, setViewMode] = useState<"model" | "task">("model");
  const safe = summary ?? EMPTY_TOKEN_SUMMARY;
  const { total, byModel } = safe;
  const showCost = total.cost > 0;

  const sortedTaskRows = useMemo(() => {
    if (!taskRows) return [];
    return [...taskRows].sort(
      (a, b) => b.tokenUsage.total.totalTokens - a.tokenUsage.total.totalTokens,
    );
  }, [taskRows]);

  const distribution = useMemo(() => {
    const sum = total.input + total.output + total.cached;
    if (sum <= 0) return { inputPct: 0, outputPct: 0, cachedPct: 0 };
    return {
      inputPct: (total.input / sum) * 100,
      outputPct: (total.output / sum) * 100,
      cachedPct: (total.cached / sum) * 100,
    };
  }, [total.cached, total.input, total.output]);

  return (
    <section
      className={`suisei-card rounded-xl border border-[var(--color-border)] ${
        compact ? "p-3" : "p-4"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
          <SectionTitle>{title}</SectionTitle>
          <span className="text-[10px] text-[var(--color-muted)]">
            {byModel.length} 模型 · {total.calls} 次
          </span>
          {total.totalTokens > 0 && (
            <span className="flex flex-wrap items-center gap-2 rounded bg-[var(--color-bg)]/60 px-2 py-0.5 text-[10px]">
              <span className="font-semibold text-[var(--color-text)]">
                {formatTokensExact(total.totalTokens)}
              </span>
              <span className="text-[var(--color-accent)]">
                I {formatTokensCompact(total.input)}
              </span>
              <span className="text-[var(--color-warn)]">
                O {formatTokensCompact(total.output)}
              </span>
              <span
                className="text-[var(--color-ok)]"
                title={`读 ${formatTokensExact(total.cacheRead)} / 写 ${formatTokensExact(total.cacheWrite)}`}
              >
                C {formatTokensCompact(total.cached)} ({formatCacheHitRate(total)})
              </span>
              {showCost && (
                <span className="text-[var(--color-muted)]">{formatCostUsd(total.cost)}</span>
              )}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {taskRows && taskRows.length > 0 && (
            <div className="flex items-center rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setViewMode("model")}
                className={`cursor-pointer rounded px-2 py-0.5 font-mono transition-colors ${
                  viewMode === "model"
                    ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                按模型
              </button>
              <button
                type="button"
                onClick={() => setViewMode("task")}
                className={`cursor-pointer rounded px-2 py-0.5 font-mono transition-colors ${
                  viewMode === "task"
                    ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                按任务 ({sortedTaskRows.length})
              </button>
            </div>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded border border-[var(--color-border)] px-2 py-0.5 font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-text)]"
            >
              收起
            </button>
          )}
        </div>
      </div>

      {/* Proportional bar */}
      {total.totalTokens > 0 && (
        <div className="mt-2 flex h-1 w-full overflow-hidden rounded-full bg-[var(--color-bg)]">
          {distribution.inputPct > 0 && (
            <div
              className="h-full bg-[var(--color-accent)]"
              style={{ width: `${distribution.inputPct}%` }}
              title={`Input: ${distribution.inputPct.toFixed(1)}%`}
            />
          )}
          {distribution.outputPct > 0 && (
            <div
              className="h-full bg-[var(--color-warn)]"
              style={{ width: `${distribution.outputPct}%` }}
              title={`Output: ${distribution.outputPct.toFixed(1)}%`}
            />
          )}
          {distribution.cachedPct > 0 && (
            <div
              className="h-full bg-[var(--color-ok)]"
              style={{ width: `${distribution.cachedPct}%` }}
              title={`Cached: ${distribution.cachedPct.toFixed(1)}%`}
            />
          )}
        </div>
      )}

      {/* Detailed breakdown table */}
      {viewMode === "model" ? (
        byModel.length === 0 ? (
          <p className="mt-3 text-xs text-[var(--color-muted)]">
            暂无模型调用 Token 记录；启动探索或评判后将在此按模型实时统计 Input / Output / Cached。
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55">
            <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
              <thead>
                <tr className="border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/35 text-[10px] text-[var(--color-muted)]">
                  <th className="px-3 py-2 font-medium">模型</th>
                  <th className="px-2 py-2 text-right font-medium">调用</th>
                  <th className="px-2 py-2 text-right font-medium text-[var(--color-accent)]">
                    Input (I)
                  </th>
                  <th className="px-2 py-2 text-right font-medium text-[var(--color-warn)]">
                    Output (O)
                  </th>
                  <th className="px-2 py-2 text-right font-medium text-[var(--color-ok)]">
                    Cached
                  </th>
                  <th className="px-2 py-2 text-right font-medium">命中率</th>
                  <th className="px-3 py-2 text-right font-medium">Total</th>
                  {showCost && <th className="px-3 py-2 text-right font-medium">费用</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)]/60">
                {byModel.map((row) => (
                  <tr key={row.model} className="hover:bg-[var(--color-panel-2)]/40">
                    <td className="px-3 py-2 font-medium text-[var(--color-text)]">{row.model}</td>
                    <td className="px-2 py-2 text-right text-[var(--color-muted)]">{row.calls}</td>
                    <td className="px-2 py-2 text-right text-[var(--color-accent)]">
                      {formatTokensExact(row.input)}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-warn)]">
                      {formatTokensExact(row.output)}
                      {row.reasoning > 0 && (
                        <span className="ml-1 text-[9px] text-[var(--color-muted)]">
                          (思 {formatTokensCompact(row.reasoning)})
                        </span>
                      )}
                    </td>
                    <td
                      className="px-2 py-2 text-right text-[var(--color-ok)]"
                      title={`Cache Read: ${formatTokensExact(row.cacheRead)} / Cache Write: ${formatTokensExact(row.cacheWrite)}`}
                    >
                      {formatTokensExact(row.cached)}
                      {row.cacheWrite > 0 && (
                        <span className="ml-1 text-[9px] text-[var(--color-muted)]">
                          ({formatTokensCompact(row.cacheRead)}r/
                          {formatTokensCompact(row.cacheWrite)}w)
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-muted)]">
                      {formatCacheHitRate(row)}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-[var(--color-text)]">
                      {formatTokensExact(row.totalTokens)}
                    </td>
                    {showCost && (
                      <td className="px-3 py-2 text-right text-[var(--color-muted)]">
                        {formatCostUsd(row.cost) || "—"}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              {byModel.length > 1 && (
                <tfoot>
                  <tr className="border-t border-[var(--color-border)] bg-[var(--color-panel-2)]/50 font-semibold">
                    <td className="px-3 py-1.5 text-[var(--color-muted)]">合计</td>
                    <td className="px-2 py-1.5 text-right text-[var(--color-muted)]">
                      {total.calls}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[var(--color-accent)]">
                      {formatTokensExact(total.input)}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[var(--color-warn)]">
                      {formatTokensExact(total.output)}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[var(--color-ok)]">
                      {formatTokensExact(total.cached)}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[var(--color-muted)]">
                      {formatCacheHitRate(total)}
                    </td>
                    <td className="px-3 py-1.5 text-right text-[var(--color-text)]">
                      {formatTokensExact(total.totalTokens)}
                    </td>
                    {showCost && (
                      <td className="px-3 py-1.5 text-right text-[var(--color-muted)]">
                        {formatCostUsd(total.cost) || "—"}
                      </td>
                    )}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )
      ) : (
        <div className="mt-3 max-h-64 overflow-y-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/50">
          <table className="w-full border-collapse text-left font-mono text-[11px]">
            <thead>
              <tr className="border-b border-[var(--color-border)] text-[10px] text-[var(--color-muted)]">
                <th className="px-3 py-2 font-medium">任务</th>
                <th className="px-2 py-2 font-medium">状态</th>
                <th className="px-2 py-2 font-medium">模型</th>
                <th className="px-2 py-2 text-right font-medium text-[var(--color-accent)]">
                  Input (I)
                </th>
                <th className="px-2 py-2 text-right font-medium text-[var(--color-warn)]">
                  Output (O)
                </th>
                <th className="px-2 py-2 text-right font-medium text-[var(--color-ok)]">Cached</th>
                <th className="px-3 py-2 text-right font-medium">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border)]/60">
              {sortedTaskRows.map((item) => {
                const t = item.tokenUsage.total;
                const modelsLabel =
                  item.tokenUsage.byModel.length > 0
                    ? item.tokenUsage.byModel.map((m) => m.model).join(", ")
                    : "—";
                return (
                  <tr key={item.taskId} className="hover:bg-[var(--color-panel-2)]/40">
                    <td className="max-w-52 truncate px-3 py-2 font-sans">
                      {onSelectTask ? (
                        <button
                          type="button"
                          onClick={() => onSelectTask(item.taskId)}
                          className="cursor-pointer truncate text-left font-medium text-[var(--color-text)] hover:text-[var(--color-accent)]"
                        >
                          {item.taskTitle}
                        </button>
                      ) : (
                        <span className="font-medium text-[var(--color-text)]">
                          {item.taskTitle}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2">
                      <StatusBadge status={item.status} />
                    </td>
                    <td
                      className="max-w-44 truncate px-2 py-2 text-[10px] text-[var(--color-muted)]"
                      title={modelsLabel}
                    >
                      {modelsLabel}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-accent)]">
                      {formatTokensExact(t.input)}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-warn)]">
                      {formatTokensExact(t.output)}
                    </td>
                    <td className="px-2 py-2 text-right text-[var(--color-ok)]">
                      {formatTokensExact(t.cached)}
                    </td>
                    <td className="px-3 py-2 text-right font-semibold text-[var(--color-text)]">
                      {formatTokensExact(t.totalTokens)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
