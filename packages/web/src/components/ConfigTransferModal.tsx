import { useEffect, useRef, useState } from "react";
import {
  api,
  triggerBrowserDownload,
  type ConcurrencyConfigImportResponse,
  type ConfigSectionId,
  type DotenvConfigEntry,
  type GlobalConfigImportResponse,
  type ModelConfigImportResponse,
} from "../api.ts";
import { copyTextToClipboard } from "../clipboard.ts";
import { IconCheck, IconCopy, IconDownload, IconUpload } from "./icons.tsx";
import { Button, Modal, TextArea } from "./ui.tsx";

export type ConfigTransferKind = "models" | "concurrency" | "global" | "dotenv" | "section";
export type ConfigTransferMode = "export" | "import";

export interface ConfigTransferModalProps {
  open: boolean;
  kind: ConfigTransferKind;
  section?: ConfigSectionId;
  mode: ConfigTransferMode;
  onClose: () => void;
  onImportedModels?: (result: ModelConfigImportResponse) => void | Promise<void>;
  onImportedConcurrency?: (result: ConcurrencyConfigImportResponse) => void | Promise<void>;
  onImportedGlobal?: (result: GlobalConfigImportResponse) => void | Promise<void>;
}

const SECTION_DESCRIPTORS: Record<ConfigSectionId, { label: string; envVar: string }> = {
  models: { label: "模型路由", envVar: "SUISEI_MODELS_CONFIG" },
  budget: { label: "探索与预算", envVar: "SUISEI_BUDGET_CONFIG" },
  scheduler: { label: "并发与调度", envVar: "SUISEI_SCHEDULER_CONFIG" },
  "web-access": { label: "联网搜索", envVar: "SUISEI_WEB_ACCESS_CONFIG" },
  vollection: { label: "漏洞库", envVar: "SUISEI_VOLLECTION_CONFIG" },
  nekozuki: { label: "技巧库", envVar: "SUISEI_NEKOZUKI_CONFIG" },
};

const ALL_SECTION_IDS: ConfigSectionId[] = [
  "models",
  "budget",
  "scheduler",
  "web-access",
  "vollection",
  "nekozuki",
];

const DESCRIPTORS: Record<
  Exclude<ConfigTransferKind, "section">,
  { label: string; exportSubtitle: string; importSubtitle: string }
> = {
  models: {
    label: "模型配置",
    exportSubtitle:
      "仅包含当前角色（Agent / Planner / Supervisor / Judge / Vision）启用的模型及其 API Key、Base URL、Thinking、Vision 等配置（Base64 编码）",
    importSubtitle:
      "粘贴导出的模型配置 Base64 字符串或选择文件读取，导入后立即恢复 Provider、凭据与角色模型路由",
  },
  concurrency: {
    label: "并发与调度配置",
    exportSubtitle: "包含三层并发上限、运行循环预算与任务调度队列并发参数（Base64 编码）",
    importSubtitle:
      "粘贴导出的并发配置 Base64 字符串或选择文件读取，导入后立即生效",
  },
  global: {
    label: "全量全局配置",
    exportSubtitle:
      "一键打包导出模型与 API Key、并发与调度、Vollection/Nekozuki 插件及 WebSearch 全部全局设置（Base64 编码，可直接用于 SUISEI_CONFIG）",
    importSubtitle:
      "粘贴全量配置（Base64、.env 分段变量块或 JSON，兼容单独模型/并发配置）或选择文件读取，导入后立即生效",
  },
  dotenv: {
    label: "分段 .env 配置",
    exportSubtitle:
      "按模型路由 / 探索与预算 / 并发与调度 / 联网搜索 / 漏洞库 / 技巧库拆分为 6 个独立环境变量并高密度压缩，显著缩短单个变量长度",
    importSubtitle:
      "粘贴任意 `.env` 内容（支持全量或部分 `SUISEI_*_CONFIG=` 变量行）或读取 `.env` 文件，导入后立即生效",
  },
};

function resolveMeta(
  kind: ConfigTransferKind,
  section?: ConfigSectionId,
): { titleSuffix: string; label: string; exportSubtitle: string; importSubtitle: string } {
  if (kind === "section") {
    const sec = SECTION_DESCRIPTORS[section ?? "models"];
    return {
      titleSuffix: ".env",
      label: `${sec.label} (${sec.envVar})`,
      exportSubtitle: `单独导出「${sec.label}」的紧凑配置行 (${sec.envVar}=...)，可直接写入 .env 或平台环境变量注入`,
      importSubtitle: `粘贴「${sec.label}」的 .env 行 (${sec.envVar}=...)、紧凑编码 (gz: / Base64) 或 JSON，导入后仅更新该分组配置`,
    };
  }
  const base = DESCRIPTORS[kind];
  return {
    titleSuffix: kind === "dotenv" ? ".env" : "Base64",
    ...base,
  };
}

export function ConfigTransferModal({
  open,
  kind,
  section,
  mode,
  onClose,
  onImportedModels,
  onImportedConcurrency,
  onImportedGlobal,
}: ConfigTransferModalProps): React.ReactElement | null {
  const [content, setContent] = useState("");
  const [sectionRawValue, setSectionRawValue] = useState("");
  const [dotenvEntries, setDotenvEntries] = useState<DotenvConfigEntry[]>([]);
  const [selectedSections, setSelectedSections] = useState<ConfigSectionId[]>(ALL_SECTION_IDS);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const meta = resolveMeta(kind, section);
  const effectiveSection: ConfigSectionId = section ?? "models";

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCopiedKey(null);
    setSectionRawValue("");
    setDotenvEntries([]);
    if (mode === "import") {
      setContent("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setContent("");

    const run = async (): Promise<void> => {
      if (kind === "dotenv") {
        if (selectedSections.length === 0) {
          if (!cancelled) {
            setContent("");
            setDotenvEntries([]);
          }
          return;
        }
        const res = await api.exportGlobalConfigDotenv({ sections: selectedSections });
        if (!cancelled) {
          setContent(res.env);
          setDotenvEntries(res.entries);
        }
        return;
      }
      if (kind === "section") {
        const res = await api.exportSectionConfigEnv(effectiveSection);
        if (!cancelled) {
          setContent(res.env);
          setSectionRawValue(res.value);
        }
        return;
      }
      const res =
        kind === "models"
          ? await api.exportModelConfigBase64()
          : kind === "concurrency"
            ? await api.exportConcurrencyConfigBase64()
            : await api.exportGlobalConfigBase64();
      if (!cancelled) {
        setContent(res.base64);
      }
    };

    run()
      .catch((cause) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, kind, effectiveSection, mode, selectedSections]);

  if (!open) return null;

  const markCopied = (key: string): void => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const handleCopyText = async (text: string, key = "main"): Promise<void> => {
    if (!text) return;
    try {
      await copyTextToClipboard(text);
      markCopied(key);
    } catch (cause) {
      setError(`复制失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const handleDownload = async (): Promise<void> => {
    setError(null);
    try {
      const { blob, filename } =
        kind === "dotenv"
          ? await api.exportGlobalConfigDotenvDownload({ sections: selectedSections })
          : kind === "section"
            ? await api.exportSectionConfigDownload(effectiveSection, { format: "env" })
            : kind === "models"
              ? await api.exportModelConfigDownload()
              : kind === "concurrency"
                ? await api.exportConcurrencyConfigDownload()
                : await api.exportGlobalConfigDownload();
      triggerBrowserDownload(blob, filename);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    try {
      const text = await file.text();
      setContent(text.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleImportSubmit = async (): Promise<void> => {
    const trimmed = content.trim();
    if (!trimmed) {
      setError("请粘贴配置字符串或从文件读取");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (kind === "models") {
        const result = await api.importModelConfig(trimmed);
        await onImportedModels?.(result);
      } else if (kind === "concurrency") {
        const result = await api.importConcurrencyConfig(trimmed);
        await onImportedConcurrency?.(result);
      } else if (kind === "section") {
        const result = await api.importSectionConfig(effectiveSection, trimmed);
        await onImportedGlobal?.(result);
      } else {
        const result = await api.importGlobalConfig(trimmed);
        await onImportedGlobal?.(result);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const toggleSectionCheckbox = (id: ConfigSectionId): void => {
    setSelectedSections((prev) =>
      prev.includes(id)
        ? prev.filter((item) => item !== id)
        : ALL_SECTION_IDS.filter((item) => item === id || prev.includes(item)),
    );
  };

  return (
    <Modal
      open={open}
      title={`${mode === "export" ? "导出" : "导入"}${meta.label} (${meta.titleSuffix})`}
      subtitle={mode === "export" ? meta.exportSubtitle : meta.importSubtitle}
      widthClass="max-w-2xl"
      onClose={onClose}
      footer={
        mode === "export" ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              关闭
            </Button>
            <Button
              variant="secondary"
              disabled={!content || loading}
              onClick={() => void handleDownload()}
            >
              <IconDownload size={12} />
              <span>{kind === "dotenv" || kind === "section" ? "下载 .env" : "下载文件"}</span>
            </Button>
            {kind === "section" && sectionRawValue && (
              <Button
                variant="secondary"
                disabled={!sectionRawValue || loading}
                onClick={() => void handleCopyText(sectionRawValue, "raw")}
              >
                {copiedKey === "raw" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copiedKey === "raw" ? "已复制值" : "仅复制值"}</span>
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!content || loading}
              onClick={() => void handleCopyText(content, "main")}
            >
              {copiedKey === "main" ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span>
                {copiedKey === "main"
                  ? "已复制"
                  : kind === "dotenv"
                    ? "复制全部 .env"
                    : kind === "section"
                      ? "复制 .env 行"
                      : "复制 Base64"}
              </span>
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={submitting || !content.trim()}
              onClick={() => void handleImportSubmit()}
            >
              <IconUpload size={12} />
              <span>{submitting ? "导入中…" : "导入并生效"}</span>
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3">
        {mode === "export" && kind === "dotenv" && (
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--color-text)]">
                选择要导出的配置分组
              </span>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {selectedSections.length}/{ALL_SECTION_IDS.length} 项
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {ALL_SECTION_IDS.map((id) => {
                const checked = selectedSections.includes(id);
                return (
                  <label
                    key={id}
                    className={`flex cursor-pointer items-center gap-1.5 rounded border px-2 py-1 text-[11px] transition-colors ${
                      checked
                        ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/12 text-[var(--color-text)]"
                        : "border-[var(--color-border)] bg-[var(--color-panel-2)]/30 text-[var(--color-muted)]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSectionCheckbox(id)}
                      className="accent-[var(--color-accent)]"
                    />
                    <span>{SECTION_DESCRIPTORS[id].label}</span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {mode === "export" && kind === "section" && sectionRawValue && (
          <div className="flex items-center justify-between rounded border border-[var(--color-border)] bg-[var(--color-bg)]/55 px-2.5 py-1.5 text-[11px]">
            <span className="font-mono text-[var(--color-accent)]">
              {SECTION_DESCRIPTORS[effectiveSection].envVar}
            </span>
            <span className="font-mono text-[10px] text-[var(--color-muted)]">
              值长度 {sectionRawValue.length} 字符
            </span>
          </div>
        )}

        {mode === "import" && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--color-muted)]">
              支持直接粘贴 `.env` / `gz:` / Base64 / JSON 文本，或读取 `.env` / `.b64.txt` / `.json` 文件
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".env,.txt,.b64,.json,text/plain,application/json"
              className="hidden"
              onChange={(e) => void handleFileChange(e)}
            />
            <Button
              size="xs"
              variant="secondary"
              onClick={() => fileInputRef.current?.click()}
              disabled={submitting}
            >
              <IconUpload size={11} />
              <span>选择文件读取</span>
            </Button>
          </div>
        )}

        <TextArea
          rows={kind === "dotenv" && mode === "export" ? 8 : 6}
          readOnly={mode === "export"}
          value={loading ? "正在生成配置…" : content}
          onChange={(e) => mode === "import" && setContent(e.target.value)}
          onFocus={(e) => mode === "export" && e.currentTarget.select()}
          placeholder={
            mode === "import"
              ? kind === "dotenv"
                ? "在此粘贴 .env 内容（如 SUISEI_MODELS_CONFIG=... 等）…"
                : kind === "section"
                  ? `在此粘贴 ${SECTION_DESCRIPTORS[effectiveSection].envVar}=... 或压缩值/JSON…`
                  : "在此粘贴 Base64、.env 分段变量块或 JSON 配置…"
              : ""
          }
          className="font-mono text-[11px] break-all"
        />

        {mode === "export" && kind === "dotenv" && dotenvEntries.length > 0 && (
          <div className="max-h-48 space-y-1.5 overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-bg)]/45 p-2">
            {dotenvEntries.map((entry) => (
              <div
                key={entry.section}
                className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)]/70 bg-[var(--color-panel-2)]/40 px-2.5 py-1.5 text-[11px]"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[var(--color-text)]">{entry.label}</span>
                    <code className="font-mono text-[10px] text-[var(--color-accent)]">
                      {entry.envVar}
                    </code>
                    <span className="font-mono text-[10px] text-[var(--color-muted)]">
                      {entry.length} 字符
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => void handleCopyText(entry.value, `val-${entry.section}`)}
                  >
                    {copiedKey === `val-${entry.section}` ? (
                      <IconCheck size={11} />
                    ) : (
                      <IconCopy size={11} />
                    )}
                    <span>{copiedKey === `val-${entry.section}` ? "已复制" : "复制值"}</span>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void handleCopyText(`${entry.envVar}=${entry.value}`, `line-${entry.section}`)
                    }
                  >
                    {copiedKey === `line-${entry.section}` ? (
                      <IconCheck size={11} />
                    ) : (
                      <IconCopy size={11} />
                    )}
                    <span>{copiedKey === `line-${entry.section}` ? "已复制" : "复制行"}</span>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
