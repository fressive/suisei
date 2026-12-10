import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import {
  api,
  triggerBrowserDownload,
  type ProjectSettings,
  type Task,
  type TaskReport,
  type TaskReportResponse,
} from "../api.ts";
import { copyTextToClipboard } from "../clipboard.ts";
import { IconCheck, IconCopy, IconDownload, IconRefresh } from "./icons.tsx";
import { Button, SectionTitle, Select } from "./ui.tsx";

interface ReportTabProps {
  task: Task;
  projectSettings?: ProjectSettings | null;
  liveReport?: TaskReport | null;
  onTaskUpdated: (updatedTask: Task) => void;
  onJumpToAgentRun?: (agentId: string) => void;
  onError: (message: string | null) => void;
}

const REPORT_STATUS_STYLE: Record<
  TaskReport["status"] | "idle",
  { label: string; color: string; pulse?: boolean }
> = {
  idle: { label: "未生成", color: "var(--color-muted)" },
  generating: { label: "ReportAgent 提炼中…", color: "var(--color-accent)", pulse: true },
  ready: { label: "已生成", color: "var(--color-ok)" },
  failed: { label: "生成失败", color: "var(--color-danger)" },
};

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      tokens.push(
        <code
          key={`c-${key++}`}
          className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1 py-0.5 font-mono text-[10px] text-[var(--color-accent)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push(
        <strong key={`b-${key++}`} className="font-semibold text-[var(--color-text)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      tokens.push(
        <em key={`i-${key++}`} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else if (token.startsWith("[")) {
      const closeIdx = token.indexOf("](");
      const label = closeIdx >= 0 ? token.slice(1, closeIdx) : token;
      const href = match[2] ?? "#";
      tokens.push(
        <a
          key={`a-${key++}`}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--color-accent)] underline underline-offset-2 hover:opacity-80"
        >
          {label}
        </a>,
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function MarkdownView({ markdown }: { markdown: string }): React.ReactElement {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <div
          key={`code-${key++}`}
          className="overflow-hidden rounded border border-[var(--color-border)] bg-[var(--color-bg)]"
        >
          {lang && (
            <div className="border-b border-[var(--color-border)]/70 bg-[var(--color-panel-2)] px-2.5 py-1 font-mono text-[9px] text-[var(--color-muted)] uppercase">
              {lang}
            </div>
          )}
          <pre className="overflow-x-auto p-2.5 font-mono text-[10px] leading-relaxed text-[var(--color-text)]">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${key++}`} className="border-[var(--color-border)]" />);
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!;
      const cls =
        level === 1
          ? "text-sm font-bold text-[var(--color-text)] border-b border-[var(--color-border)] pb-1"
          : level === 2
            ? "text-[13px] font-semibold text-[var(--color-text)] pt-1"
            : level === 3
              ? "text-xs font-semibold text-[var(--color-accent)]"
              : "text-[11px] font-semibold text-[var(--color-text)]";
      blocks.push(
        <div key={`h-${key++}`} className={cls}>
          {renderInlineMarkdown(text)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim() !== "") {
        rows.push(parseTableRow(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div
          key={`tbl-${key++}`}
          className="overflow-x-auto rounded border border-[var(--color-border)]"
        >
          <table className="w-full border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/70">
                {headers.map((header, idx) => (
                  <th key={idx} className="px-2 py-1 font-semibold text-[var(--color-text)]">
                    {renderInlineMarkdown(header)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-t border-[var(--color-border)]/60">
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-2 py-1 text-[var(--color-text)]/90">
                      {renderInlineMarkdown(row[cIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`q-${key++}`}
          className="space-y-1 border-l-2 border-[var(--color-accent)]/60 bg-[var(--color-panel-2)]/40 py-1 pr-2 pl-2.5 text-[11px] text-[var(--color-muted)]"
        >
          {quoteLines.map((ql, idx) => (
            <p key={idx}>{renderInlineMarkdown(ql)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul
          key={`ul-${key++}`}
          className="list-disc space-y-1 pl-4 text-[11px] leading-relaxed text-[var(--color-text)]/90"
        >
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol
          key={`ol-${key++}`}
          className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-[var(--color-text)]/90"
        >
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (gather consecutive plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const next = lines[i]!;
      const nextTrimmed = next.trim();
      if (
        !nextTrimmed ||
        nextTrimmed.startsWith("```") ||
        /^(#{1,4})\s+/.test(nextTrimmed) ||
        nextTrimmed.startsWith(">") ||
        /^[-*+]\s+/.test(nextTrimmed) ||
        /^\d+\.\s+/.test(nextTrimmed) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrimmed)
      ) {
        break;
      }
      paraLines.push(nextTrimmed);
      i += 1;
    }
    blocks.push(
      <p key={`p-${key++}`} className="text-[11px] leading-relaxed text-[var(--color-text)]/90">
        {paraLines.map((pl, idx) => (
          <Fragment key={idx}>
            {idx > 0 && " "}
            {renderInlineMarkdown(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="space-y-2.5">{blocks}</div>;
}

export function ReportTab({
  task,
  projectSettings = null,
  liveReport = null,
  onTaskUpdated,
  onJumpToAgentRun,
  onError,
}: ReportTabProps): React.ReactElement {
  const [data, setData] = useState<TaskReportResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [savingSetting, setSavingSetting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");

  const loadReport = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.taskReport(task.id);
      setData(res);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onError, task.id]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  useEffect(() => {
    if (!liveReport || liveReport.taskId !== task.id) return;
    setData((prev) =>
      prev
        ? { ...prev, report: liveReport }
        : {
            taskId: task.id,
            report: liveReport,
            effectiveAutoReport:
              task.meta?.generateReport !== undefined
                ? task.meta.generateReport
                : Boolean(projectSettings?.autoReportEnabled),
            hasCustomTemplate: Boolean(projectSettings?.reportTemplate?.trim()),
          },
    );
  }, [
    liveReport,
    projectSettings?.autoReportEnabled,
    projectSettings?.reportTemplate,
    task.id,
    task.meta?.generateReport,
  ]);

  const report = liveReport && liveReport.taskId === task.id ? liveReport : (data?.report ?? null);
  const isFinished = task.status === "finished" || task.status === "completed";
  const isGenerating = report?.status === "generating" || triggering;
  const hasMarkdown = report?.status === "ready" && Boolean(report.markdown?.trim());
  const statusMeta = REPORT_STATUS_STYLE[report?.status ?? "idle"] ?? REPORT_STATUS_STYLE.idle;

  const overrideMode: "auto" | "true" | "false" =
    task.meta?.generateReport === true
      ? "true"
      : task.meta?.generateReport === false
        ? "false"
        : "auto";

  const handleOverrideChange = async (next: "auto" | "true" | "false"): Promise<void> => {
    setSavingSetting(true);
    onError(null);
    try {
      const updated = await api.updateTaskMeta(task.id, {
        generateReport: next === "auto" ? null : next === "true",
      });
      onTaskUpdated(updated);
      const refreshed = await api.taskReport(task.id);
      setData(refreshed);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSetting(false);
    }
  };

  const handleTriggerReport = async (): Promise<void> => {
    setTriggering(true);
    onError(null);
    try {
      const res = await api.generateTaskReport(task.id, { wait: false });
      setData((prev) =>
        prev
          ? { ...prev, report: res.report }
          : {
              taskId: task.id,
              report: res.report,
              effectiveAutoReport: Boolean(
                task.meta?.generateReport ?? projectSettings?.autoReportEnabled,
              ),
              hasCustomTemplate: Boolean(projectSettings?.reportTemplate?.trim()),
            },
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setTriggering(false);
    }
  };

  const handleDownload = async (): Promise<void> => {
    if (!hasMarkdown) return;
    setDownloading(true);
    onError(null);
    try {
      const { blob, filename } = await api.downloadTaskReport(task.id, task.title);
      triggerBrowserDownload(blob, filename);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (!report?.markdown) return;
    try {
      await copyTextToClipboard(report.markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      onError("剪贴板复制失败");
    }
  };

  return (
    <div className="space-y-3">
      {/* Per-task report strategy */}
      <div className="space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle>报告策略 & 召唤</SectionTitle>
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[9px]"
            style={{
              color: statusMeta.color,
              border: `1px solid color-mix(in srgb, ${statusMeta.color} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${statusMeta.color} 10%, transparent)`,
            }}
          >
            {statusMeta.pulse && (
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-accent)]" />
            )}
            {statusMeta.label}
          </span>
        </div>

        <div className="space-y-1">
          <label className="block text-[10px] text-[var(--color-muted)]">
            任务完成后自动生成报告（单任务覆盖）
          </label>
          <Select
            value={overrideMode}
            disabled={savingSetting}
            onChange={(e) => void handleOverrideChange(e.target.value as "auto" | "true" | "false")}
          >
            <option value="auto">
              跟随项目设置（{projectSettings?.autoReportEnabled ? "开启" : "关闭"}）
            </option>
            <option value="true">强制开启（finished 释放槽位后自动生成）</option>
            <option value="false">强制关闭（仅允许手动生成）</option>
          </Select>
          <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[var(--color-muted)]">
            <span>
              模板：
              {data?.hasCustomTemplate || projectSettings?.reportTemplate?.trim()
                ? "使用项目自定义模板"
                : "使用内置默认模板"}
            </span>
            {report?.model && <span className="font-mono">{report.model}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button
            size="xs"
            variant="primary"
            disabled={isGenerating}
            onClick={() => void handleTriggerReport()}
            title="基于当前图谱中的 Fact、Possibility 与 Goal 进展手动召唤 ReportAgent 生成/更新报告"
          >
            <IconRefresh size={11} className={isGenerating ? "animate-spin" : ""} />
            <span>
              {isGenerating ? "提炼报告中…" : hasMarkdown ? "重新生成报告" : "召唤 ReportAgent"}
            </span>
          </Button>

          <Button
            size="xs"
            variant="secondary"
            disabled={!hasMarkdown || downloading}
            onClick={() => void handleDownload()}
          >
            <IconDownload size={11} />
            <span>{downloading ? "下载中…" : "下载 .md"}</span>
          </Button>

          <Button
            size="xs"
            variant="ghost"
            disabled={!hasMarkdown}
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <IconCheck size={11} className="text-[var(--color-ok)]" />
            ) : (
              <IconCopy size={11} />
            )}
            <span>{copied ? "已复制" : "复制"}</span>
          </Button>
        </div>

        {!isFinished && (
          <div className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/50 px-2 py-1.5 text-[10px] text-[var(--color-muted)]">
            任务当前状态为 <span className="font-mono">{task.status}</span>，可随时手动召唤{" "}
            ReportAgent 基于当前进展生成阶段性报告；进入{" "}
            <span className="font-mono">finished</span> 并释放容器/调度占位后也可按策略自动生成。
          </div>
        )}

        {report?.agentRunId && onJumpToAgentRun && (
          <div className="flex items-center justify-between text-[10px] text-[var(--color-muted)]">
            <span className="font-mono">Run: {report.agentRunId.slice(0, 14)}</span>
            <button
              type="button"
              onClick={() => onJumpToAgentRun(report.agentRunId!)}
              className="cursor-pointer text-[var(--color-accent)] hover:underline"
            >
              查看 ReportAgent 执行记录 →
            </button>
          </div>
        )}
      </div>

      {/* Report error notice */}
      {report?.status === "failed" && report.error && (
        <div className="rounded border border-[var(--color-danger)]/40 bg-[var(--color-danger)]/10 p-2.5 text-[11px] text-[var(--color-danger)]">
          <div className="font-medium">ReportAgent 生成失败</div>
          <div className="mt-1 break-all font-mono text-[10px]">{report.error}</div>
        </div>
      )}

      {/* Markdown viewer */}
      {loading && !report ? (
        <div className="py-6 text-center text-xs text-[var(--color-muted)]">加载报告中…</div>
      ) : hasMarkdown ? (
        <div className="overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)]/30">
          <div className="flex items-center justify-between border-b border-[var(--color-border)] bg-[var(--color-panel)] px-2.5 py-1.5">
            <span className="font-mono text-[10px] text-[var(--color-muted)]">
              更新于{" "}
              {report?.updatedAt && Number.isFinite(Date.parse(report.updatedAt))
                ? new Date(report.updatedAt).toLocaleString()
                : "-"}
            </span>
            <div className="flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5">
              <button
                type="button"
                onClick={() => setViewMode("rendered")}
                className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                  viewMode === "rendered"
                    ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                预览
              </button>
              <button
                type="button"
                onClick={() => setViewMode("raw")}
                className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                  viewMode === "raw"
                    ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                源码
              </button>
            </div>
          </div>

          <div className="p-3">
            {viewMode === "raw" ? (
              <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-[var(--color-text)]/90">
                {report!.markdown}
              </pre>
            ) : (
              <MarkdownView markdown={report!.markdown} />
            )}
          </div>
        </div>
      ) : !isGenerating ? (
        <div className="rounded-lg border border-dashed border-[var(--color-border)] p-4 text-center text-[11px] text-[var(--color-muted)]">
          尚未生成任务报告。点击上方「召唤 ReportAgent」，将结合当前 Goal 与图谱发现提炼
          {isFinished ? "解题复盘报告。" : "阶段性进展报告。"}
        </div>
      ) : null}
    </div>
  );
}
