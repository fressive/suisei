import { useEffect, useRef, useState } from "react";
import {
  api,
  type ImportConflictStrategy,
  type ImportProjectResult,
  type Project,
  type ProjectExportFormatOption,
} from "../api.ts";
import { Button, Field, Modal, Select, TextInput } from "./ui.tsx";

interface ProjectArchivePreview {
  projectId: string;
  projectTitle: string;
  exportedAt: string;
  taskCount: number;
  factCount: number;
  possibilityCount: number;
  agentRunCount: number;
  hasPlatformConfig: boolean;
  hasPlatformToken: boolean;
}

const MAX_CLIENT_PREVIEW_BYTES = 80 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function tryPreviewArchiveFile(
  file: File,
): Promise<{ preview: ProjectArchivePreview | null; warning?: string; error?: string }> {
  if (file.size > MAX_CLIENT_PREVIEW_BYTES) {
    return {
      preview: null,
      warning: `文件较大 (${formatBytes(file.size)})，已跳过本地预览，将直接上传到服务端解析。`,
    };
  }

  try {
    const headerBytes = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    const isGzip = headerBytes.length >= 2 && headerBytes[0] === 0x1f && headerBytes[1] === 0x8b;
    let jsonText = "";
    if (isGzip) {
      if (typeof DecompressionStream === "undefined") {
        return {
          preview: null,
          warning: "当前浏览器不支持 gzip 本地预览，将直接由服务端解压验证。",
        };
      }
      const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
      jsonText = await new Response(stream).text();
    } else {
      jsonText = await file.text();
    }

    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (parsed?.["format"] !== "suisei-project-export") {
      return {
        preview: null,
        error: `不是有效的 Suisei 项目归档文件 (format=${String(parsed?.["format"] ?? "unknown")})`,
      };
    }
    if (parsed?.["version"] !== 1) {
      return {
        preview: null,
        error: `不支持的项目导出版本: ${String(parsed?.["version"] ?? "unknown")}`,
      };
    }
    const project = (parsed["project"] ?? {}) as Record<string, unknown>;
    const settings = (project["settings"] ?? {}) as Record<string, unknown>;
    const platform = (settings["platform"] ?? null) as Record<string, unknown> | null;
    const tasks = Array.isArray(parsed["tasks"])
      ? (parsed["tasks"] as Array<Record<string, unknown>>)
      : [];

    let factCount = 0;
    let possibilityCount = 0;
    let agentRunCount = 0;
    for (const item of tasks) {
      factCount += Array.isArray(item["facts"]) ? item["facts"].length : 0;
      possibilityCount += Array.isArray(item["possibilities"]) ? item["possibilities"].length : 0;
      agentRunCount += Array.isArray(item["agentRuns"]) ? item["agentRuns"].length : 0;
    }

    return {
      preview: {
        projectId: String(project["id"] ?? ""),
        projectTitle: String(project["title"] ?? "未命名项目"),
        exportedAt: typeof parsed["exportedAt"] === "string" ? parsed["exportedAt"] : "",
        taskCount: tasks.length,
        factCount,
        possibilityCount,
        agentRunCount,
        hasPlatformConfig: Boolean(platform && typeof platform["kind"] === "string"),
        hasPlatformToken: Boolean(
          platform && typeof platform["token"] === "string" && platform["token"],
        ),
      },
    };
  } catch (err) {
    return {
      preview: null,
      error: `无法解析文件: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function ProjectExportModal({
  open,
  project,
  onClose,
  onExported,
}: {
  open: boolean;
  project: Project | null;
  onClose: () => void;
  onExported?: (project: Project, filename: string, sizeBytes: number) => void;
}): React.ReactElement | null {
  const [format, setFormat] = useState<ProjectExportFormatOption>("gzip");
  const [includeAgentRuns, setIncludeAgentRuns] = useState(true);
  const [includeProgressLogs, setIncludeProgressLogs] = useState(true);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setIncludeSecrets(false);
  }, [open, project?.id]);

  if (!project) return null;

  const handleExport = async (): Promise<void> => {
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await api.exportProjectDownload(project.id, {
        format,
        includeAgentRuns,
        includeProgressLogs,
        includeSecrets,
      });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      onExported?.(project, filename, blob.size);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={`导出项目数据 · ${project.title}`}
      subtitle={`项目 ID: ${project.id} · 导出任务图谱、资产、探索记录与设置`}
      widthClass="max-w-lg"
      onClose={() => {
        if (!exporting) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={exporting}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void handleExport()} disabled={exporting}>
            {exporting ? "打包导出中…" : "导出下载"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5 text-xs">
        {error && (
          <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-[var(--color-danger)]">
            {error}
          </div>
        )}

        <Field label="导出文件格式">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setFormat("gzip")}
              className={`cursor-pointer rounded border px-3 py-2 text-left transition-colors ${
                format === "gzip"
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12 text-[var(--color-text)]"
                  : "border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <div className="font-medium text-[var(--color-text)]">.suisei.json.gz</div>
              <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                Gzip 压缩归档（推荐，体积更小）
              </div>
            </button>
            <button
              type="button"
              onClick={() => setFormat("json")}
              className={`cursor-pointer rounded border px-3 py-2 text-left transition-colors ${
                format === "json"
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12 text-[var(--color-text)]"
                  : "border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              <div className="font-medium text-[var(--color-text)]">.suisei.json</div>
              <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                原始 JSON（便于直接查看与检索）
              </div>
            </button>
          </div>
        </Field>

        <div className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
          <div className="text-[11px] font-medium text-[var(--color-text)]">包含内容</div>

          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={includeAgentRuns}
              onChange={(e) => setIncludeAgentRuns(e.target.checked)}
              className="mt-0.5 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium text-[var(--color-text)]">
                包含 Agent 运行记录与 Token 统计
              </span>
              <span className="block text-[10px] text-[var(--color-muted)]">
                含 Planner / Subagent / Supervisor / Judge
                完整对话历史与推理过程；关闭可生成轻量图谱备份。
              </span>
            </span>
          </label>

          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={includeProgressLogs}
              onChange={(e) => setIncludeProgressLogs(e.target.checked)}
              className="mt-0.5 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium text-[var(--color-text)]">
                包含 progress.log 过程日志
              </span>
              <span className="block text-[10px] text-[var(--color-muted)]">
                保留各任务的阶段推进与排查摘要记录（不含 workspace 临时扫描大文件）。
              </span>
            </span>
          </label>

          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
              className="mt-0.5 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium text-[var(--color-warn)]">
                包含平台访问 Token 凭证（敏感）
              </span>
              <span className="block text-[10px] text-[var(--color-muted)]">
                默认脱敏不导出；仅在个人跨环境迁移时勾选，分享给他人请保持关闭。
              </span>
            </span>
          </label>
        </div>
      </div>
    </Modal>
  );
}

export function ProjectImportModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (result: ImportProjectResult) => void;
}): React.ReactElement | null {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ProjectArchivePreview | null>(null);
  const [previewNote, setPreviewNote] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [onConflict, setOnConflict] = useState<ImportConflictStrategy>("copy");
  const [titleOverride, setTitleOverride] = useState("");
  const [includeAgentRuns, setIncludeAgentRuns] = useState(true);
  const [includeProgressLogs, setIncludeProgressLogs] = useState(true);
  const [includeSecrets, setIncludeSecrets] = useState(true);

  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportProjectResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedFile(null);
    setPreview(null);
    setPreviewNote(null);
    setDragActive(false);
    setOnConflict("copy");
    setTitleOverride("");
    setIncludeAgentRuns(true);
    setIncludeProgressLogs(true);
    setIncludeSecrets(true);
    setImporting(false);
    setError(null);
    setResult(null);
  }, [open]);

  const handleChooseFile = async (file: File | null): Promise<void> => {
    setResult(null);
    setError(null);
    setPreview(null);
    setPreviewNote(null);
    setSelectedFile(file);
    if (!file) return;

    const inspected = await tryPreviewArchiveFile(file);
    if (inspected.error) {
      setError(inspected.error);
      return;
    }
    if (inspected.warning) {
      setPreviewNote(inspected.warning);
    }
    if (inspected.preview) {
      setPreview(inspected.preview);
    }
  };

  const handleImport = async (): Promise<void> => {
    if (!selectedFile) {
      setError("请先选择一个项目归档文件 (.suisei.json 或 .suisei.json.gz)");
      return;
    }
    setImporting(true);
    setError(null);
    try {
      const imported = await api.importProjectFile(selectedFile, {
        onConflict,
        ...(titleOverride.trim() ? { title: titleOverride.trim() } : {}),
        includeAgentRuns,
        includeProgressLogs,
        includeSecrets,
      });
      setResult(imported);
      onImported(imported);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="导入项目数据"
      subtitle="从 .suisei.json 或 .suisei.json.gz 项目归档恢复任务、图谱、资产、Agent 会话与进度日志"
      widthClass="max-w-xl"
      onClose={() => {
        if (!importing) onClose();
      }}
      footer={
        result ? (
          <Button variant="primary" onClick={onClose}>
            完成并查看项目
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={importing}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleImport()}
              disabled={importing || !selectedFile}
            >
              {importing ? "正在导入…" : "开始导入"}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3.5 text-xs">
        {error && (
          <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-[var(--color-danger)]">
            {error}
          </div>
        )}

        {result ? (
          <div className="space-y-3">
            <div className="rounded border border-[var(--color-ok)]/50 bg-[var(--color-ok)]/15 px-3 py-2.5 text-[var(--color-ok)]">
              <div className="font-semibold">已成功导入项目：{result.project.title}</div>
              <div className="mt-1 font-mono text-[11px] opacity-90">
                ID: {result.project.id}
                {result.replacedExisting
                  ? " · 已覆盖原项目"
                  : result.remappedIds
                    ? " · 已分配独立新 ID"
                    : " · 保留原始 ID"}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3 font-mono text-[11px]">
              <div>
                任务: <strong className="text-[var(--color-text)]">{result.counts.tasks}</strong>
              </div>
              <div>
                目标: <strong className="text-[var(--color-text)]">{result.counts.goals}</strong>
              </div>
              <div>
                资产: <strong className="text-[var(--color-text)]">{result.counts.assets}</strong>
              </div>
              <div>
                Fact: <strong className="text-[var(--color-text)]">{result.counts.facts}</strong>
              </div>
              <div>
                方向:{" "}
                <strong className="text-[var(--color-text)]">{result.counts.possibilities}</strong>
              </div>
              <div>
                Agent:{" "}
                <strong className="text-[var(--color-text)]">{result.counts.agentRuns}</strong>
              </div>
              <div>
                日志:{" "}
                <strong className="text-[var(--color-text)]">{result.counts.progressLogs}</strong>
              </div>
              <div>
                分支: <strong className="text-[var(--color-text)]">{result.counts.branches}</strong>
              </div>
              <div>
                Reflog: <strong className="text-[var(--color-text)]">{result.counts.reflog}</strong>
              </div>
            </div>

            {result.warnings.length > 0 && (
              <div className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 p-2.5 text-[11px] text-[var(--color-warn)]">
                <div className="font-medium">导入注意事项 ({result.warnings.length})：</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {result.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.gz,.suisei.json,.suisei.json.gz,application/json,application/gzip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                void handleChooseFile(f);
              }}
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                const f = e.dataTransfer.files?.[0] ?? null;
                void handleChooseFile(f);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`cursor-pointer rounded-lg border border-dashed p-4 text-center transition-colors ${
                dragActive
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12"
                  : "border-[var(--color-border)] bg-[var(--color-bg)]/60 hover:border-[var(--color-accent)]/60"
              }`}
            >
              {selectedFile ? (
                <div className="space-y-1">
                  <div className="font-mono text-xs font-semibold text-[var(--color-text)]">
                    {selectedFile.name}
                  </div>
                  <div className="text-[11px] text-[var(--color-muted)]">
                    大小 {formatBytes(selectedFile.size)} · 点击重新选择或拖拽替换
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="font-medium text-[var(--color-text)]">
                    点击选择或拖拽上传项目备份文件
                  </div>
                  <div className="text-[11px] text-[var(--color-muted)]">
                    支持 <code className="font-mono">.suisei.json.gz</code> 与{" "}
                    <code className="font-mono">.suisei.json</code>
                  </div>
                </div>
              )}
            </div>

            {previewNote && (
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-[11px] text-[var(--color-muted)]">
                {previewNote}
              </div>
            )}

            {preview && (
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/80 p-3 text-[11px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--color-text)]">
                    {preview.projectTitle}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--color-muted)]">
                    {preview.projectId}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-3 font-mono text-[10px] text-[var(--color-muted)]">
                  <span>任务 {preview.taskCount}</span>
                  <span>Fact {preview.factCount}</span>
                  <span>方向 {preview.possibilityCount}</span>
                  <span>Agent 记录 {preview.agentRunCount}</span>
                  {preview.hasPlatformConfig && (
                    <span>平台绑定 {preview.hasPlatformToken ? "(含 Token)" : "(无 Token)"}</span>
                  )}
                </div>
                {preview.exportedAt && (
                  <div className="mt-1 text-[10px] text-[var(--color-muted)]">
                    导出时间：{new Date(preview.exportedAt).toLocaleString("zh-CN")}
                  </div>
                )}
              </div>
            )}

            <Field
              label="导入冲突策略"
              hint={
                onConflict === "copy"
                  ? "推荐：目标库无同 ID 数据时保留原 ID；若已存在同项目则自动分配新 ID 导入为副本。"
                  : onConflict === "clone"
                    ? "始终分配全新的项目、任务与 Fact ID，作为独立副本并存。"
                    : onConflict === "replace"
                      ? "删除并替换库中同 ID 的现有项目（要求该项目中当前没有运行中的任务）。"
                      : "严格模式：一旦发现同 ID 项目、任务或 externalId 冲突即中止报错。"
              }
            >
              <Select
                value={onConflict}
                onChange={(e) => setOnConflict(e.target.value as ImportConflictStrategy)}
              >
                <option value="copy">
                  智能处理冲突：无冲突保留原 ID，冲突则自动新建副本 (推荐)
                </option>
                <option value="clone">始终另存为全新独立副本 (重新生成所有 ID)</option>
                <option value="replace">覆盖同 ID 的现有项目 (Replace)</option>
                <option value="fail">严格检查：存在冲突时报错拒绝 (Fail)</option>
              </Select>
            </Field>

            <Field
              label="导入后项目名称（可选）"
              hint="留空时沿用归档原名；若同库重名且新建副本则自动追加“(导入)”"
            >
              <TextInput
                value={titleOverride}
                onChange={(e) => setTitleOverride(e.target.value)}
                placeholder={
                  preview?.projectTitle ? `默认: ${preview.projectTitle}` : "留空沿用原项目名"
                }
              />
            </Field>

            <div className="space-y-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeAgentRuns}
                  onChange={(e) => setIncludeAgentRuns(e.target.checked)}
                  className="accent-[var(--color-accent)]"
                />
                <span className="text-[11px] text-[var(--color-text)]">
                  导入 Agent 运行记录与 Token 统计（若归档内包含）
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeProgressLogs}
                  onChange={(e) => setIncludeProgressLogs(e.target.checked)}
                  className="accent-[var(--color-accent)]"
                />
                <span className="text-[11px] text-[var(--color-text)]">
                  恢复 progress.log 过程日志（若归档内包含）
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeSecrets}
                  onChange={(e) => setIncludeSecrets(e.target.checked)}
                  className="accent-[var(--color-accent)]"
                />
                <span className="text-[11px] text-[var(--color-text)]">
                  保留归档中携带的平台 Token 凭证（若存在）
                </span>
              </label>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
