import { useCallback, useEffect, useState } from "react";
import {
  api,
  type VollectionLookupMode,
  type VollectionOnlineStats,
  type VollectionSearchResult,
  type VollectionStatus,
} from "../api.ts";
import { Button, Field, Select, TextInput } from "./ui.tsx";

interface VollectionSettingsTabProps {
  onStatusSynced?: (status: VollectionStatus) => void;
}

const MODE_OPTIONS: Array<{ value: VollectionLookupMode; label: string }> = [
  { value: "auto", label: "自动（优先离线包，未命中时回退在线 API）" },
  { value: "online", label: "仅在线 API（实时查询 Vollection 服务）" },
  { value: "offline", label: "仅离线包（使用本地 SQLite / search_vulns.py）" },
];

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "-";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

function StatusTag({ ok, label }: { ok: boolean; label: string }): React.ReactElement {
  return (
    <span
      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
        ok
          ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
          : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
      }`}
    >
      {ok ? "✓" : "○"} {label}
    </span>
  );
}

export function VollectionSettingsTab({
  onStatusSynced,
}: VollectionSettingsTabProps): React.ReactElement {
  const [status, setStatus] = useState<VollectionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [searching, setSearching] = useState(false);

  const [enabled, setEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState("");
  const [mode, setMode] = useState<VollectionLookupMode>("auto");
  const [yearInput, setYearInput] = useState("");
  const [onlineStats, setOnlineStats] = useState<VollectionOnlineStats | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchVersion, setSearchVersion] = useState("");
  const [searchResult, setSearchResult] = useState<VollectionSearchResult | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applyStatus = useCallback(
    (next: VollectionStatus, syncDrafts: boolean) => {
      setStatus(next);
      if (next.onlineStats) setOnlineStats(next.onlineStats);
      if (syncDrafts) {
        setEnabled(next.enabled);
        setBaseUrl(next.baseUrl);
        setMode(next.mode);
      }
      onStatusSynced?.(next);
    },
    [onStatusSynced],
  );

  const load = useCallback(
    async (syncDrafts = true) => {
      if (syncDrafts) setLoading(true);
      setError(null);
      try {
        const next = await api.getVollectionStatus();
        applyStatus(next, syncDrafts);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (syncDrafts) setLoading(false);
      }
    },
    [applyStatus],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  const downloadState = status?.download.state ?? "idle";
  const isDownloading = downloadState === "downloading" || downloadState === "extracting";

  useEffect(() => {
    if (!isDownloading) return;
    const timer = setInterval(() => {
      void api
        .getVollectionStatus()
        .then((next) => {
          applyStatus(next, false);
          if (next.download.state === "ready") {
            setNotice(
              `离线包已就绪：共 ${next.bundle.totalVulnerabilities ?? "?"} 条漏洞，体积 ${formatBytes(next.bundle.bundleBytes)}`,
            );
          } else if (next.download.state === "error" && next.download.error) {
            setError(`离线包下载失败: ${next.download.error}`);
          }
        })
        .catch(() => {
          // Transient polling error; next interval will retry.
        });
    }, 1500);
    return () => clearInterval(timer);
  }, [isDownloading, applyStatus]);

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.saveVollectionConfig({
        enabled,
        baseUrl: baseUrl.trim(),
        mode,
      });
      applyStatus(next, true);
      setNotice("Vollection 插件配置已保存并即时生效");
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
      const stats = await api.testVollectionConnection(baseUrl.trim());
      setOnlineStats(stats);
      if (stats.ok) {
        setNotice(
          `连接成功：共索引 ${stats.totalIndexed ?? "?"} 条，已收集 PoC ${stats.collected ?? "?"} 条（总包 ${formatBytes(stats.totalPackageBytes)}）`,
        );
      } else {
        setError(`连接失败: ${stats.error ?? "服务不可达"}`);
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
    let parsedYear: number | undefined;
    const trimmedYear = yearInput.trim();
    if (trimmedYear) {
      parsedYear = Number(trimmedYear);
      if (!Number.isInteger(parsedYear) || parsedYear < 1999 || parsedYear > 2100) {
        setError("年份筛选必须是 1999 ~ 2100 之间的整数（留空表示下载全量离线包）");
        return;
      }
    }

    try {
      // Save baseUrl first if user edited it without clicking Save yet.
      if (baseUrl.trim() !== (status?.baseUrl ?? "")) {
        await api.saveVollectionConfig({ baseUrl: baseUrl.trim(), mode });
      }
      const res = await api.startVollectionDownload({
        ...(parsedYear !== undefined ? { year: parsedYear } : {}),
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      });
      applyStatus(res.status, false);
      setNotice(
        res.started
          ? `已启动离线包下载（/api/packages/download${parsedYear ? `?year=${parsedYear}` : ""}）`
          : "离线包下载正在进行中",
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
      const next = await api.clearVollectionBundle();
      applyStatus(next, false);
      setNotice("本地离线包已清理");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  const handleSearch = async (): Promise<void> => {
    const q = searchQuery.trim();
    if (!q) {
      setError("请输入组件名称、关键字或 CVE 编号");
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const result = await api.searchVollection({
        q,
        ...(searchVersion.trim() ? { version: searchVersion.trim() } : {}),
        mode,
        limit: 12,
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
      <div className="py-6 text-xs text-[var(--color-muted)]">正在读取 Vollection 插件状态…</div>
    );
  }

  const downloadPercent =
    status?.download.totalBytes && status.download.totalBytes > 0
      ? Math.min(
          100,
          Math.round((status.download.downloadedBytes / status.download.totalBytes) * 100),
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
            Vollection 服务连接与查询模式
          </div>
          <StatusTag
            ok={Boolean(status?.effectiveActive)}
            label={
              status && !status.enabled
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
                启用 Vollection 漏洞与 PoC 库插件
              </div>
              <div className="mt-0.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
                关闭后不再挂载 <code>vollection</code> 工具与启动资产自动查库（已安装的离线包保留在磁盘，可随时重新开启）。
              </div>
            </div>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="mt-1 h-3.5 w-3.5 accent-[var(--color-accent)]"
            />
          </label>
          <Field
            label="Vollection Base URL"
            hint="例如 http://100.73.174.74:8090（支持 HTTP / Tailscale 内网地址；留空仅使用本地离线包）"
          >
            <div className="flex gap-2">
              <TextInput
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="http://100.73.174.74:8090"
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
            hint="Auto 模式在离线包存在时优先本地快速检索，未命中时自动回退在线 API"
          >
            <Select value={mode} onChange={(e) => setMode(e.target.value as VollectionLookupMode)}>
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
                  <span>总索引: {onlineStats.totalIndexed ?? "-"}</span>
                  <span>已收集 PoC: {onlineStats.collected ?? "-"}</span>
                  <span>包体积: {formatBytes(onlineStats.totalPackageBytes)}</span>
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

      {/* 离线包管理 (/api/packages/download) */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <div className="text-[11px] font-medium text-[var(--color-text)]">
              离线漏洞库与 PoC 包（<code>/api/packages/download</code>）
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
              包含 <code>collected_vulnerabilities.db</code>、<code>search_vulns.py</code>、
              <code>SKILL.md</code> 与 CVE PoC 压缩包，供 Agent 零网络检索与复现。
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
                <StatusTag ok={status.bundle.hasDb} label="SQLite DB" />
                <StatusTag ok={status.bundle.hasJson} label="JSON" />
                <StatusTag ok={status.bundle.hasSearchScript} label="search_vulns.py" />
                <StatusTag ok={status.bundle.hasUpstreamSkill} label="SKILL.md" />
              </div>
              <div className="mt-2 grid grid-cols-1 gap-1 font-mono text-[var(--color-muted)] sm:grid-cols-2">
                <div className="truncate" title={status.bundle.dir}>
                  目录: {status.bundle.dir}
                </div>
                <div>
                  记录数: {status.bundle.totalVulnerabilities ?? "-"}（体积{" "}
                  {formatBytes(status.bundle.bundleBytes)}）
                </div>
                <div>
                  年份: {status.bundle.years.length > 0 ? status.bundle.years.join(", ") : "-"}
                </div>
                <div>更新时间: {status.bundle.downloadedAt ?? "-"}</div>
              </div>
            </div>
          )}

          {status && status.download.state !== "idle" && (
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2.5 py-2 text-[10px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--color-text)]">
                  {status.download.phaseLabel}
                </span>
                <span className="font-mono text-[var(--color-muted)]">
                  {formatBytes(status.download.downloadedBytes)}
                  {status.download.totalBytes
                    ? ` / ${formatBytes(status.download.totalBytes)}${
                        downloadPercent !== null ? ` (${downloadPercent}%)` : ""
                      }`
                    : ""}
                </span>
              </div>
              {downloadPercent !== null && isDownloading && (
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-[var(--color-panel-2)]">
                  <div
                    className="h-full bg-[var(--color-accent)] transition-all"
                    style={{ width: `${downloadPercent}%` }}
                  />
                </div>
              )}
              {status.download.error && (
                <div className="mt-1 text-[var(--color-danger)]">{status.download.error}</div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-end justify-between gap-2">
            <div className="w-56">
              <Field label="按年份增量下载（可选，留空下载全量）">
                <TextInput
                  value={yearInput}
                  onChange={(e) => setYearInput(e.target.value)}
                  placeholder="例如 2026（全量留空）"
                />
              </Field>
            </div>
            <div className="flex gap-2">
              {status?.bundle.installed && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleClearBundle}
                  disabled={clearing || isDownloading}
                >
                  {clearing ? "清理中…" : "删除离线包"}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                onClick={handleDownload}
                disabled={isDownloading || !baseUrl.trim()}
              >
                {isDownloading
                  ? "下载/解压中…"
                  : status?.bundle.installed
                    ? "重新下载离线包"
                    : "下载离线包"}
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Pi Skill & 沙箱挂载状态 */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <div className="text-[11px] font-medium text-[var(--color-text)]">
            Agent 工具与 Pi Skill 挂载（
            <code>{status?.skill.name ?? "vollection-vuln-search"}</code>）
          </div>
          <StatusTag
            ok={Boolean(status?.skill.active)}
            label={status?.skill.active ? "已对 DiscoverAgent 生效" : "未生效"}
          />
        </div>
        <div className="space-y-1 text-[10px] text-[var(--color-muted)]">
          <div>
            • 工具名：<code>vollection</code>（支持 <code>search</code> / <code>detail</code> /{" "}
            <code>extract_poc</code>，可将匹配的漏洞 PoC ZIP 解压到当前 Task 工作区）。
          </div>
          <div>
            • Pi Skill：向探索 Subagent 只读挂载 Skill 与离线包目录（可用{" "}
            <code>python3 ...search_vulns.py</code> 检索 SQLite），Planner / Judge 等 JSON
            会话保持隔离。
          </div>
          {status?.skill.path && (
            <div className="truncate font-mono" title={status.skill.path}>
              • Skill 路径: {status.skill.path}
            </div>
          )}
        </div>
      </div>

      {/* 快速检索验证 */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">快速检索测试</div>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-[180px] flex-1">
            <TextInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="输入组件名、关键字或 CVE-YYYY-NNNN"
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSearch();
              }}
            />
          </div>
          <div className="w-36">
            <TextInput
              value={searchVersion}
              onChange={(e) => setSearchVersion(e.target.value)}
              placeholder="版本 (可选)"
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSearch();
              }}
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleSearch}
            disabled={searching || !status?.effectiveActive}
          >
            {searching ? "检索中…" : "检索"}
          </Button>
        </div>

        {searchResult && (
          <div className="mt-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[10px] text-[var(--color-muted)]">
              <span>
                模式: <code>{searchResult.modeUsed}</code>
                {searchResult.fallbackAttempted ? " (已触发 fallback)" : ""}
              </span>
              <span>
                返回 {searchResult.items.length} 条
                {searchResult.totalHint !== undefined ? ` / 总计约 ${searchResult.totalHint}` : ""}
              </span>
            </div>
            {searchResult.items.length === 0 ? (
              <div className="rounded border border-[var(--color-border)]/60 px-2.5 py-2 text-[10px] text-[var(--color-muted)]">
                未命中匹配的漏洞记录
              </div>
            ) : (
              <div className="max-h-52 space-y-1 overflow-y-auto pr-1">
                {searchResult.items.map((item) => (
                  <div
                    key={item.cveId}
                    className="rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/70 px-2.5 py-1.5 text-[10px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono font-medium text-[var(--color-text)]">
                        {item.cveId}
                      </span>
                      <div className="flex items-center gap-1.5 font-mono">
                        {item.cvssScore !== null && (
                          <span className="rounded bg-[var(--color-panel-2)] px-1.5 py-0.5 text-[var(--color-text)]">
                            CVSS {item.cvssScore}
                          </span>
                        )}
                        {item.packagePath && (
                          <span className="rounded bg-[var(--color-ok)]/15 px-1.5 py-0.5 text-[var(--color-ok)]">
                            含 PoC 包
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="mt-0.5 text-[var(--color-text)]">{item.title}</div>
                    {item.pocRepo && (
                      <div className="mt-0.5 font-mono text-[9px] text-[var(--color-muted)]">
                        Repo: {item.pocRepo}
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
