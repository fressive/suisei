import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type NekozukiLookupMode,
  type NekozukiOnlineStats,
  type NekozukiSearchResult,
  type NekozukiStatus,
} from "../api.ts";
import { Button, Field, Select, TextInput } from "./ui.tsx";

interface NekozukiSettingsTabProps {
  onStatusSynced?: (status: NekozukiStatus) => void;
}

const MODE_OPTIONS: Array<{ value: NekozukiLookupMode; label: string }> = [
  { value: "auto", label: "Auto（优先本地离线索引，未命中回退在线 API）" },
  { value: "online", label: "Online（仅查询 Nekozuki 在线 API）" },
  { value: "offline", label: "Offline（仅检索本地离线语料库）" },
];

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function NekozukiSettingsTab({ onStatusSynced }: NekozukiSettingsTabProps) {
  const [status, setStatus] = useState<NekozukiStatus | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState("");
  const [mode, setMode] = useState<NekozukiLookupMode>("auto");
  const [onlineStats, setOnlineStats] = useState<NekozukiOnlineStats | null>(null);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [searching, setSearching] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [useRag, setUseRag] = useState(false);
  const [searchResult, setSearchResult] = useState<NekozukiSearchResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const syncedRef = useRef(onStatusSynced);
  syncedRef.current = onStatusSynced;

  const applyStatus = useCallback((next: NekozukiStatus, syncForm: boolean) => {
    setStatus(next);
    if (syncForm) {
      setEnabled(next.enabled);
      setBaseUrl(next.baseUrl);
      setMode(next.mode);
    }
    if (next.onlineStats) {
      setOnlineStats(next.onlineStats);
    }
    syncedRef.current?.(next);
  }, []);

  const refreshStatus = useCallback(
    async (syncForm: boolean): Promise<void> => {
      try {
        const next = await api.getNekozukiStatus();
        applyStatus(next, syncForm);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [applyStatus],
  );

  useEffect(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  const downloadState = status?.download.state;
  const isDownloading = downloadState === "downloading" || downloadState === "indexing";

  useEffect(() => {
    if (!isDownloading) return;
    const timer = window.setInterval(() => {
      void refreshStatus(false);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isDownloading, refreshStatus]);

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.saveNekozukiConfig({
        enabled,
        baseUrl: baseUrl.trim(),
        mode,
      });
      applyStatus(next, true);
      setNotice("Nekozuki 插件配置已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const stats = await api.testNekozukiConnection(baseUrl.trim() || undefined);
      setOnlineStats(stats);
      if (!stats.ok) {
        setError(stats.error ?? "无法连接到 Nekozuki 服务");
      } else {
        setNotice("Nekozuki 在线服务连接正常");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleDownload = async (): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      if (baseUrl.trim() !== (status?.baseUrl ?? "")) {
        await api.saveNekozukiConfig({ baseUrl: baseUrl.trim(), mode });
      }
      const res = await api.startNekozukiDownload({
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      });
      applyStatus(res.status, false);
      setNotice(
        res.started
          ? "已启动离线技巧语料库同步（/api/techniques → SQLite FTS5）"
          : "离线技巧语料库同步正在进行中",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearBundle = async (): Promise<void> => {
    setClearing(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.clearNekozukiBundle();
      applyStatus(next, false);
      setNotice("本地离线语料库已清理");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  const handleSearch = async (): Promise<void> => {
    const q = searchQuery.trim();
    if (!q) {
      setError("请输入利用手法、漏洞类型或技术关键字");
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const result = await api.searchNekozuki({
        q,
        mode,
        limit: 12,
        ...(useRag ? { rag: true } : {}),
      });
      setSearchResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  if (loading && !status) {
    return (
      <div className="py-6 text-xs text-[var(--color-muted)]">正在读取 Nekozuki 插件状态…</div>
    );
  }

  const downloadPercent =
    status?.download.totalItems && status.download.totalItems > 0
      ? Math.min(
          100,
          Math.round((status.download.downloadedItems / status.download.totalItems) * 100),
        )
      : null;

  return (
    <div className="space-y-3.5">
      {error && (
        <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded border border-[var(--color-ok)]/50 bg-[var(--color-ok)]/15 px-3 py-2 text-xs text-[var(--color-ok)]">
          {notice}
        </div>
      )}

      {/* 服务地址与查询模式 */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-[11px] font-medium text-[var(--color-text)]">
            Nekozuki CTF 技巧库服务与查询模式
          </div>
          <StatusTag
            ok={Boolean(status?.effectiveActive)}
            label={
              status?.disabledByEnv
                ? "已通过 NEKOZUKI_DISABLE 禁用"
                : status && !status.enabled
                  ? "已关闭"
                  : status?.effectiveActive
                    ? "插件已激活"
                    : "未配置"
            }
          />
        </div>

        <div className="space-y-2.5">
          <label className="flex cursor-pointer items-start justify-between gap-3 rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/50 px-2.5 py-2">
            <div>
              <div className="text-[11px] font-medium text-[var(--color-text)]">
                启用 Nekozuki CTF 技巧库插件
              </div>
              <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
                关闭后不再向 Subagent 挂载 <code>nekozuki</code> 工具、<code>nekozuki-tricks-search</code>{" "}
                Skill 与语料目录（已同步的离线语料库保留在磁盘，可随时重新开启）。
              </div>
            </div>
            <input
              type="checkbox"
              checked={enabled}
              disabled={Boolean(status?.disabledByEnv)}
              onChange={(e) => setEnabled(e.target.checked)}
              className="mt-1 h-3.5 w-3.5 accent-[var(--color-accent)]"
            />
          </label>
          <Field
            label="Nekozuki Base URL"
            hint="例如 http://100.73.174.74:8000（支持 HTTP / Tailscale 内网地址；留空仅使用本地离线语料库）"
          >
            <div className="flex gap-2">
              <TextInput
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://100.73.174.74:8000"
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={handleTest}
                disabled={testing || !baseUrl.trim()}
              >
                {testing ? "测试中…" : "测试连接"}
              </Button>
            </div>
          </Field>

          <Field
            label="查询模式"
            hint="Auto 模式在离线语料库存在时优先本地 FTS5 检索，未命中时回退在线 API"
          >
            <Select value={mode} onChange={(e) => setMode(e.target.value as NekozukiLookupMode)}>
              {MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </Field>

          {onlineStats && (
            <div className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/70 px-2.5 py-2 font-mono text-[10px]">
              {onlineStats.ok ? (
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[var(--color-text)]">
                  <span>● 服务正常 ({onlineStats.baseUrl})</span>
                  <span>技巧文档: {onlineStats.totalTechniques ?? "-"}</span>
                  <span>Tricks 条目: {onlineStats.totalTricks ?? "-"}</span>
                </div>
              ) : (
                <div className="text-[var(--color-danger)]">
                  ✕ 无法连接 {onlineStats.baseUrl}: {onlineStats.error}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end">
            <Button variant="primary" size="sm" onClick={handleSave} disabled={saving}>
              {saving ? "保存中…" : "保存配置"}
            </Button>
          </div>
        </div>
      </div>

      {/* 离线语料库管理 (/api/techniques + /api/technique/{name}) */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <div className="text-[11px] font-medium text-[var(--color-text)]">
              离线 Tricks 语料库与本地索引（<code>/api/techniques</code>）
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
              拉取全部 Markdown 技巧文档并构建本地 SQLite FTS5 索引（<code>tricks.db</code>
              ），供 Web / Pwn / Reverse / Crypto / Misc 任务零网络检索。
            </div>
          </div>
          <StatusTag
            ok={Boolean(status?.bundle.installed)}
            label={status?.bundle.installed ? "已安装" : "未安装"}
          />
        </div>

        <div className="space-y-2.5">
          {status?.bundle && (
            <div className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/60 p-2.5 text-[10px]">
              <div className="flex flex-wrap gap-1.5">
                <StatusTag ok={status.bundle.hasDb} label="SQLite FTS5" />
                <StatusTag ok={status.bundle.hasMarkdownDir} label="Markdown Corpus" />
              </div>
              <div className="mt-2 grid grid-cols-1 gap-1 font-mono text-[var(--color-muted)] sm:grid-cols-2">
                <div className="truncate" title={status.bundle.dir}>
                  目录: {status.bundle.dir}
                </div>
                <div>
                  文档 / Tricks: {status.bundle.totalTechniques ?? "-"} /{" "}
                  {status.bundle.totalTricks ?? "-"}（{formatBytes(status.bundle.bundleBytes)}）
                </div>
                <div>来源: {status.bundle.sourceBaseUrl ?? "-"}</div>
                <div>更新时间: {status.bundle.downloadedAt ?? "-"}</div>
              </div>
            </div>
          )}

          {status && status.download.state !== "idle" && (
            <div className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/60 px-2.5 py-2 text-[10px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--color-text)]">
                  {status.download.phaseLabel || status.download.state}
                </span>
                <span className="font-mono text-[var(--color-muted)]">
                  {status.download.downloadedItems}
                  {status.download.totalItems ? ` / ${status.download.totalItems}` : ""}
                  {downloadPercent !== null ? ` (${downloadPercent}%)` : ""}
                </span>
              </div>
              {isDownloading && (
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-[var(--color-border)]">
                  <div
                    className="h-full bg-[var(--color-accent)] transition-all"
                    style={{ width: `${downloadPercent ?? 35}%` }}
                  />
                </div>
              )}
              {status.download.error && (
                <div className="mt-1 text-[var(--color-danger)]">{status.download.error}</div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            {status?.bundle.installed && (
              <Button
                variant="danger"
                size="sm"
                onClick={handleClearBundle}
                disabled={clearing || isDownloading}
              >
                {clearing ? "清理中…" : "清理离线语料"}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              onClick={handleDownload}
              disabled={isDownloading || !baseUrl.trim()}
            >
              {isDownloading
                ? "正在同步…"
                : status?.bundle.installed
                  ? "重新同步离线语料库"
                  : "同步离线语料库"}
            </Button>
          </div>
        </div>
      </div>

      {/* Agent Skill 挂载状态 */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3 text-[11px]">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="font-medium text-[var(--color-text)]">
              Agent 技能挂载（<code>{status?.skill.name ?? "nekozuki-tricks-search"}</code>）
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
              插件激活后，覆盖 Web / Pwn / Reverse / Crypto / Misc 的 Agent 会话自动获得{" "}
              <code>nekozuki</code> 工具、技巧检索 Skill 以及只读本地语料库（若已同步）。
            </div>
          </div>
          <StatusTag
            ok={Boolean(status?.skill.active)}
            label={status?.skill.active ? "已挂载" : "未挂载"}
          />
        </div>
        {status?.skill.path && (
          <div className="mt-1.5 truncate font-mono text-[10px] text-[var(--color-muted)]">
            {status.skill.path}
          </div>
        )}
      </div>

      {/* 快速搜索测试 */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="text-[11px] font-medium text-[var(--color-text)]">
            在线 / 离线 Tricks 快速检索测试
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-[var(--color-muted)]">
            <input
              type="checkbox"
              checked={useRag}
              onChange={(e) => setUseRag(e.target.checked)}
              className="accent-[var(--color-accent)]"
            />
            启用语义 RAG（在线）
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-[200px] flex-1">
            <TextInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="英文关键词，例如 prototype pollution / ssti / heap overflow / jwt..."
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSearch();
                }
              }}
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleSearch}
            disabled={searching || !status?.effectiveActive}
          >
            {searching ? "检索中…" : "测试检索"}
          </Button>
        </div>

        {searchResult && (
          <div className="mt-2.5 space-y-1.5">
            <div className="text-[10px] text-[var(--color-muted)]">
              模式:{" "}
              <span className="font-mono text-[var(--color-text)]">
                {searchResult.modeUsed}/{searchResult.searchKind}
              </span>
              {searchResult.fallbackAttempted ? "（已自动回退）" : ""} · 命中{" "}
              <span className="font-mono text-[var(--color-text)]">
                {searchResult.items.length}
              </span>{" "}
              条
              {searchResult.totalHint !== undefined ? ` / 共 ${searchResult.totalHint} 条` : ""}
            </div>
            {searchResult.items.length === 0 ? (
              <div className="rounded border border-[var(--color-border)]/60 px-2.5 py-2 text-[11px] text-[var(--color-muted)]">
                未命中匹配 trick
              </div>
            ) : (
              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                {searchResult.items.map((item) => (
                  <div
                    key={item.id}
                    className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/60 px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 truncate font-medium text-[var(--color-text)]">
                        {item.title}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                        <span className="rounded bg-[var(--color-bg)] px-1.5 py-0.5 text-[var(--color-accent)]">
                          {item.techniqueName}
                        </span>
                        {item.score !== undefined && (
                          <span className="text-[var(--color-muted)]">
                            {item.score.toFixed(2)}
                          </span>
                        )}
                        <span className="text-[var(--color-muted)]">{item.id}</span>
                      </div>
                    </div>
                    {item.description && (
                      <div className="mt-1 line-clamp-2 text-[10px] text-[var(--color-muted)]">
                        {item.description}
                      </div>
                    )}
                    {item.conditions.length > 0 && (
                      <div className="mt-1 truncate font-mono text-[10px] text-[var(--color-muted)]">
                        Conditions: {item.conditions.slice(0, 2).join(" | ")}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StatusTag({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
        ok
          ? "border-[var(--color-ok)]/40 bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
          : "border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-muted)]"
      }`}
    >
      {ok ? "● " : "○ "}
      {label}
    </span>
  );
}
