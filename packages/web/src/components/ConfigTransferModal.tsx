import { useEffect, useRef, useState } from "react";
import {
  api,
  triggerBrowserDownload,
  type ConcurrencyConfigImportResponse,
  type ModelConfigImportResponse,
} from "../api.ts";
import { IconCheck, IconCopy, IconDownload, IconUpload } from "./icons.tsx";
import { Button, Modal, TextArea } from "./ui.tsx";

export type ConfigTransferKind = "models" | "concurrency";
export type ConfigTransferMode = "export" | "import";

export interface ConfigTransferModalProps {
  open: boolean;
  kind: ConfigTransferKind;
  mode: ConfigTransferMode;
  onClose: () => void;
  onImportedModels?: (result: ModelConfigImportResponse) => void | Promise<void>;
  onImportedConcurrency?: (result: ConcurrencyConfigImportResponse) => void | Promise<void>;
}

const DESCRIPTORS: Record<
  ConfigTransferKind,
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
};

export function ConfigTransferModal({
  open,
  kind,
  mode,
  onClose,
  onImportedModels,
  onImportedConcurrency,
}: ConfigTransferModalProps): React.ReactElement | null {
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const meta = DESCRIPTORS[kind];

  useEffect(() => {
    if (!open) return;
    setError(null);
    setCopied(false);
    if (mode === "import") {
      setContent("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setContent("");
    const loader =
      kind === "models" ? api.exportModelConfigBase64() : api.exportConcurrencyConfigBase64();
    loader
      .then((res) => {
        if (!cancelled) {
          setContent(res.base64);
        }
      })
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
  }, [open, kind, mode]);

  if (!open) return null;

  const handleCopy = async (): Promise<void> => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch (cause) {
      setError(`复制失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const handleDownload = async (): Promise<void> => {
    setError(null);
    try {
      const { blob, filename } =
        kind === "models"
          ? await api.exportModelConfigDownload()
          : await api.exportConcurrencyConfigDownload();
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
      setError("请粘贴 Base64 配置字符串或从文件读取");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (kind === "models") {
        const result = await api.importModelConfig(trimmed);
        await onImportedModels?.(result);
      } else {
        const result = await api.importConcurrencyConfig(trimmed);
        await onImportedConcurrency?.(result);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={`${mode === "export" ? "导出" : "导入"}${meta.label} (Base64)`}
      subtitle={mode === "export" ? meta.exportSubtitle : meta.importSubtitle}
      widthClass="max-w-xl"
      onClose={onClose}
      footer={
        mode === "export" ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              关闭
            </Button>
            <Button variant="secondary" disabled={!content || loading} onClick={() => void handleDownload()}>
              <IconDownload size={12} />
              <span>下载文件</span>
            </Button>
            <Button variant="primary" disabled={!content || loading} onClick={() => void handleCopy()}>
              {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
              <span>{copied ? "已复制" : "复制 Base64"}</span>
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
        {mode === "import" && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--color-muted)]">
              支持直接粘贴 Base64 文本或读取 `.b64.txt` / `.txt` / `.json` 文件
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.b64,.json,text/plain,application/json"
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
          rows={7}
          readOnly={mode === "export"}
          value={loading ? "正在生成 Base64 配置…" : content}
          onChange={(e) => mode === "import" && setContent(e.target.value)}
          onFocus={(e) => mode === "export" && e.currentTarget.select()}
          placeholder={
            mode === "import" ? "在此粘贴导出的 Base64 配置字符串…" : ""
          }
          className="font-mono text-[11px] break-all"
        />

        {error && (
          <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
