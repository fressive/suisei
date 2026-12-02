import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type AgentRunSummary,
  type BackgroundProcessSummary,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
  type Possibility,
} from "../api.ts";
import type { SelectedNode } from "../state.ts";
import { formatTokensCompact } from "./TokenUsagePanel.tsx";
import { Button } from "./ui.tsx";
import { IconBolt, IconRefresh, IconStop, IconTasks } from "./icons.tsx";

interface BackgroundTasksPanelProps {
  taskId: string;
  tasks: BackgroundProcessSummary[];
  loading: boolean;
  possibilities?: Possibility[];
  agents?: AgentRunSummary[];
  onRefresh: () => void;
  onJumpToAgentRun?: (agentId: string) => void;
  onLocateGraphNode?: (node: NonNullable<SelectedNode>) => void;
  onError?: (message: string | null) => void;
}

type StatusFilter = "all" | "running" | "completed" | "ended_bad";

const STATUS_META: Record<
  BackgroundTaskStatus,
  { label: string; color: string; pulse?: boolean }
> = {
  running: { label: "running", color: "var(--color-ok)", pulse: true },
  completed: { label: "completed", color: "var(--color-accent)" },
  failed: { label: "failed", color: "var(--color-danger)" },
  stopped: { label: "stopped", color: "var(--color-warn)" },
};

const KIND_META: Record<BackgroundTaskKind, { label: string; color: string }> = {
  startup: { label: "Startup", color: "#a78bfa" },
  agent: { label: "Task", color: "#38bdf8" },
};

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

function formatClock(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString();
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

export function BackgroundTasksPanel({
  taskId,
  tasks,
  loading,
  possibilities = [],
  agents = [],
  onRefresh,
  onJumpToAgentRun,
  onLocateGraphNode,
  onError,
}: BackgroundTasksPanelProps): React.ReactElement {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tailLines, setTailLines] = useState<80 | 200>(80);
  const [logsContent, setLogsContent] = useState<string>("");
  const [logsSummary, setLogsSummary] = useState<BackgroundProcessSummary | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasRunning = useMemo(() => tasks.some((t) => t.alive || t.status === "running"), [tasks]);

  useEffect(() => {
    setSelectedId(null);
    setLogsContent("");
    setLogsSummary(null);
    setLogsError(null);
    setTailLines(80);
  }, [taskId]);

  // Tick elapsed timer smoothly while any background task is running.
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const counts = useMemo(() => {
    let running = 0;
    let completed = 0;
    let endedBad = 0;
    let startup = 0;
    let agent = 0;
    let totalCostUsd = 0;
    let totalEqTokens = 0;
    for (const t of tasks) {
      if (t.status === "running" || t.alive) running += 1;
      else if (t.status === "completed") completed += 1;
      else endedBad += 1;
      if (t.kind === "startup") startup += 1;
      else agent += 1;
      totalCostUsd += t.costUsd;
      totalEqTokens += t.equivalentTokens;
    }
    return { running, completed, endedBad, startup, agent, totalCostUsd, totalEqTokens };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    if (statusFilter === "all") return tasks;
    if (statusFilter === "running") return tasks.filter((t) => t.status === "running" || t.alive);
    if (statusFilter === "completed") return tasks.filter((t) => t.status === "completed");
    return tasks.filter((t) => t.status === "failed" || t.status === "stopped");
  }, [statusFilter, tasks]);

  useEffect(() => {
    if (tasks.length === 0) {
      setSelectedId(null);
      return;
    }
    if (selectedId && tasks.some((t) => t.id === selectedId)) return;
    const running = tasks.find((t) => t.alive || t.status === "running");
    setSelectedId((running ?? tasks[0])!.id);
  }, [selectedId, tasks]);

  const selectedTask = useMemo(
    () =>
      tasks.find((t) => t.id === selectedId) ??
      (logsSummary && logsSummary.id === selectedId ? logsSummary : null),
    [logsSummary, selectedId, tasks],
  );

  const possibilityById = useMemo(
    () => new Map(possibilities.map((p) => [p.id, p])),
    [possibilities],
  );
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const fetchLogs = useCallback(
    async (bgId: string, silent = false) => {
      if (!silent) setLogsLoading(true);
      setLogsError(null);
      try {
        const res = await api.taskBackgroundTaskLogs(taskId, bgId, tailLines);
        if (res.summary.taskId !== taskId) return;
        setLogsSummary(res.summary);
        setLogsContent(res.content);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setLogsError(message);
        if (message.includes("未找到")) {
          onRefresh();
        }
      } finally {
        if (!silent) setLogsLoading(false);
      }
    },
    [onRefresh, tailLines, taskId],
  );

  const selectedBelongsToCurrentTask =
    selectedId !== null &&
    (tasks.some((t) => t.id === selectedId) ||
      (logsSummary?.id === selectedId && logsSummary?.taskId === taskId));

  useEffect(() => {
    if (!selectedId || !selectedBelongsToCurrentTask) {
      setLogsContent("");
      setLogsSummary(null);
      setLogsError(null);
      return;
    }
    void fetchLogs(selectedId, false);
  }, [fetchLogs, selectedBelongsToCurrentTask, selectedId]);

  useEffect(() => {
    if (!selectedTask || (!selectedTask.alive && selectedTask.status !== "running")) return;
    const timer = window.setInterval(() => {
      void fetchLogs(selectedTask.id, true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [fetchLogs, selectedTask]);

  const handleStop = async (bgId: string): Promise<void> => {
    if (stoppingId) return;
    setStoppingId(bgId);
    onError?.(null);
    try {
      await api.stopTaskBackgroundTask(taskId, bgId);
      onRefresh();
      await fetchLogs(bgId, true);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingId(null);
    }
  };

  const liveDurationMs = (item: BackgroundProcessSummary): number => {
    if (item.alive || item.status === "running") {
      return Math.max(item.durationMs, nowMs - item.startedAtMs);
    }
    return item.durationMs;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] md:flex-row">
      {/* Left list: Task-scoped persistent background processes */}
      <div
        className={`${
          selectedId ? "hidden md:flex" : "flex flex-1"
        } min-h-0 min-w-0 w-full shrink-0 flex-col overflow-hidden bg-[var(--color-panel)] md:w-80 md:flex-none md:border-r md:border-[var(--color-border)]`}
      >
        <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/25 p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text)]">
                <IconTasks size={13} className="shrink-0 text-[var(--color-accent)]" />
                <span className="truncate">后台任务列表</span>
              </div>
              <div className="mt-0.5 font-mono text-[10px] leading-relaxed text-[var(--color-muted)] tabular-nums">
                Startup {counts.startup} · Agent Task {counts.agent}
                {counts.running > 0 ? ` · 运行中 ${counts.running}` : ""}
              </div>
            </div>
            <Button size="xs" variant="secondary" disabled={loading} onClick={onRefresh}>
              <IconRefresh size={11} className={loading ? "animate-spin" : ""} />
              <span>{loading ? "加载…" : "刷新"}</span>
            </Button>
          </div>

          {tasks.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
              <span className="inline-flex items-center gap-1 text-[var(--color-text)]">
                <IconBolt size={10} className="text-[var(--color-accent)]" />
                估算消耗 ~{formatTokensCompact(counts.totalEqTokens)} tok
              </span>
              <span>· {formatUsd(counts.totalCostUsd)}</span>
            </div>
          )}

          <div className="flex flex-wrap gap-1">
            {(
              [
                { id: "all", label: `全部 (${tasks.length})` },
                { id: "running", label: `运行 (${counts.running})` },
                { id: "completed", label: `完成 (${counts.completed})` },
                { id: "ended_bad", label: `异常/停止 (${counts.endedBad})` },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setStatusFilter(item.id)}
                className={`cursor-pointer rounded-md px-2 py-0.5 font-mono text-[10px] whitespace-nowrap transition-colors ${
                  statusFilter === item.id
                    ? "border border-[var(--color-accent)]/45 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {filteredTasks.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/35 p-4 text-center text-xs leading-relaxed text-[var(--color-muted)]">
              {tasks.length === 0
                ? "当前任务尚未记录异步后台任务（启动探测 `startup` 与 Agent 挂载的 `nohup` 扫描/Fuzz 任务会显示在此）。"
                : "没有符合当前筛选状态的后台任务。"}
            </div>
          ) : (
            <ul className="space-y-1.5">
              {filteredTasks.map((item) => {
                const selected = item.id === selectedId;
                const statusMeta = STATUS_META[item.status];
                const kindMeta = KIND_META[item.kind];
                const linkedPos = item.possibilityId
                  ? possibilityById.get(item.possibilityId)
                  : undefined;

                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className={`w-full cursor-pointer overflow-hidden rounded-lg border px-2.5 py-2 text-left text-xs transition-all ${
                        selected
                          ? "border-[var(--color-accent)]/70 bg-[var(--color-panel-2)] text-[var(--color-text)] ring-1 ring-[var(--color-accent)]/25"
                          : "border-[var(--color-border)]/70 bg-[var(--color-bg)]/45 hover:border-[var(--color-border)] hover:bg-[var(--color-panel-2)]/65"
                      }`}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase"
                            style={{
                              color: kindMeta.color,
                              backgroundColor: `color-mix(in srgb, ${kindMeta.color} 14%, transparent)`,
                            }}
                          >
                            {kindMeta.label}
                          </span>
                          <span className="min-w-0 truncate font-mono text-[10px] font-medium text-[var(--color-text)]">
                            {item.label || item.id}
                          </span>
                        </div>

                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[9px]"
                          style={{
                            color: statusMeta.color,
                            border: `1px solid color-mix(in srgb, ${statusMeta.color} 35%, transparent)`,
                            backgroundColor: `color-mix(in srgb, ${statusMeta.color} 10%, transparent)`,
                          }}
                        >
                          {statusMeta.pulse && (
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                          )}
                          {statusMeta.label}
                        </span>
                      </div>

                      <div className="mt-1 line-clamp-2 font-mono text-[10px] leading-snug text-[var(--color-text)]/85">
                        {item.command}
                      </div>

                      {item.resultSummary && (
                        <div className="mt-1 truncate text-[10px] text-[var(--color-ok)]">
                          {item.resultSummary}
                        </div>
                      )}

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                        {item.pid !== null && <span>PID {item.pid}</span>}
                        {linkedPos && <span className="truncate">[{linkedPos.path}]</span>}
                        <span>~{formatTokensCompact(item.equivalentTokens)} tok</span>
                        <span className="ml-auto">{formatDuration(liveDurationMs(item))}</span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {/* Right detail pane: Command metadata, lineage jumps, and live log tail */}
      <div
        className={`${
          selectedId ? "flex" : "hidden md:flex"
        } min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--color-bg)]/40`}
      >
        {!selectedTask ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--color-muted)]">
            从左侧选择任意后台任务查看命令参数、关联 Agent / 方向与实时输出日志。
          </div>
        ) : (
          <>
            <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] bg-[var(--color-panel)]/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => setSelectedId(null)}
                    className="md:hidden"
                  >
                    ← 列表
                  </Button>
                  <span
                    className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase"
                    style={{
                      color: KIND_META[selectedTask.kind].color,
                      backgroundColor: `color-mix(in srgb, ${KIND_META[selectedTask.kind].color} 15%, transparent)`,
                    }}
                  >
                    {KIND_META[selectedTask.kind].label}
                  </span>
                  <span className="font-mono text-xs font-semibold text-[var(--color-text)]">
                    {selectedTask.label ? `${selectedTask.label} (${selectedTask.id})` : selectedTask.id}
                  </span>
                  <span
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px]"
                    style={{
                      color: STATUS_META[selectedTask.status].color,
                      border: `1px solid ${STATUS_META[selectedTask.status].color}40`,
                    }}
                  >
                    {STATUS_META[selectedTask.status].pulse && (
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                    )}
                    {STATUS_META[selectedTask.status].label}
                  </span>
                  {(selectedTask.alive || selectedTask.status === "running") && (
                    <Button
                      size="xs"
                      variant="danger"
                      disabled={stoppingId === selectedTask.id}
                      onClick={() => void handleStop(selectedTask.id)}
                    >
                      <IconStop size={10} />
                      <span>{stoppingId === selectedTask.id ? "停止中…" : "停止任务"}</span>
                    </Button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                  {selectedTask.pid !== null && <span>PID {selectedTask.pid}</span>}
                  <span>开始 {formatClock(selectedTask.startedAtMs)}</span>
                  {selectedTask.endedAtMs && <span>结束 {formatClock(selectedTask.endedAtMs)}</span>}
                  <span>耗时 {formatDuration(liveDurationMs(selectedTask))}</span>
                  {selectedTask.exitCode !== null && <span>exit={selectedTask.exitCode}</span>}
                  <span className="text-[var(--color-text)]">
                    {formatUsd(selectedTask.costUsd)} · ~
                    {formatTokensCompact(selectedTask.equivalentTokens)} tok
                  </span>
                </div>
              </div>

              <div className="rounded-md border border-[var(--color-border)]/70 bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--color-text)]">
                $ {selectedTask.command}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                {selectedTask.createdByAgentKey &&
                  (onJumpToAgentRun && agentById.has(selectedTask.createdByAgentKey) ? (
                    <button
                      type="button"
                      onClick={() => onJumpToAgentRun(selectedTask.createdByAgentKey!)}
                      className="cursor-pointer rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 px-2 py-0.5 font-mono text-[var(--color-accent)] hover:bg-[var(--color-accent)]/20"
                    >
                      发起 Agent: {selectedTask.createdByAgentKey.slice(0, 14)} →
                    </button>
                  ) : (
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5 font-mono text-[var(--color-muted)]">
                      发起 Agent: {selectedTask.createdByAgentKey.slice(0, 14)}
                    </span>
                  ))}

                {selectedTask.possibilityId &&
                  (() => {
                    const pos = possibilityById.get(selectedTask.possibilityId!);
                    return onLocateGraphNode ? (
                      <button
                        type="button"
                        onClick={() =>
                          onLocateGraphNode({
                            kind: "possibility",
                            id: selectedTask.possibilityId!,
                          })
                        }
                        className="cursor-pointer rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2 py-0.5 font-mono text-[var(--color-warn)] hover:bg-[var(--color-warn)]/20"
                      >
                        方向 {pos ? `[${pos.path}]` : selectedTask.possibilityId.slice(0, 12)} →
                      </button>
                    ) : null;
                  })()}

                {selectedTask.outputPath && (
                  <span className="truncate rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5 font-mono text-[var(--color-muted)]">
                    产物: {selectedTask.outputPath}
                  </span>
                )}
              </div>

              {selectedTask.resultSummary && (
                <div className="rounded border border-[var(--color-ok)]/35 bg-[var(--color-ok)]/10 px-2.5 py-1 text-[11px] text-[var(--color-ok)]">
                  {selectedTask.resultSummary}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)]/60 pt-2">
                <div className="min-w-0 truncate font-mono text-[10px] text-[var(--color-muted)]">
                  日志: {selectedTask.logPath}
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="flex items-center rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 font-mono text-[10px]">
                    {([80, 200] as const).map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setTailLines(n)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 transition-colors ${
                          tailLines === n
                            ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                            : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                        }`}
                      >
                        末 {n} 行
                      </button>
                    ))}
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={logsLoading}
                    onClick={() => void fetchLogs(selectedTask.id, false)}
                  >
                    <IconRefresh size={11} className={logsLoading ? "animate-spin" : ""} />
                    <span>刷新日志</span>
                  </Button>
                </div>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {logsError ? (
                <div className="rounded border border-[var(--color-danger)]/40 bg-[var(--color-danger)]/10 p-3 font-mono text-[11px] text-[var(--color-danger)]">
                  读取日志失败: {logsError}
                </div>
              ) : logsLoading && !logsContent ? (
                <div className="p-4 text-xs text-[var(--color-muted)]">正在读取后台任务日志…</div>
              ) : logsContent ? (
                <pre className="min-h-full whitespace-pre-wrap break-words rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--color-text)]">
                  {logsContent}
                </pre>
              ) : (
                <div className="rounded-lg border border-dashed border-[var(--color-border)] p-6 text-center text-xs text-[var(--color-muted)]">
                  暂无标准输出日志（进程可能仍在启动或仅写入指定产物文件）。
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
