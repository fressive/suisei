import { useCallback, useEffect, useState } from "react";
import { api, type WebAccessConfigView } from "../api.ts";
import { Button, Field, Select, TextInput } from "./ui.tsx";

interface WebAccessSettingsTabProps {
  onWebAccessEnabledChanged?: (enabled: boolean) => void;
}

const PROVIDER_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "自动 Fallback 链（推荐：SearXNG → Exa MCP → 已配 API Key 源）" },
  { value: "exa", label: "Exa (零配置 MCP 或 API Key)" },
  { value: "tavily", label: "Tavily" },
  { value: "brave", label: "Brave Search" },
  { value: "perplexity", label: "Perplexity" },
  { value: "searxng", label: "SearXNG (自建实例)" },
  { value: "degoog", label: "Degoog (元搜索实例)" },
  { value: "duckduckgo", label: "DuckDuckGo (免 Key)" },
  { value: "firecrawl", label: "Firecrawl" },
  { value: "jina", label: "Jina Search / Reader" },
  { value: "gemini", label: "Google Gemini Search" },
  { value: "openai", label: "OpenAI Web Search" },
  { value: "bocha", label: "Bocha (博查)" },
  { value: "kagi", label: "Kagi" },
  { value: "serper", label: "Serper" },
  { value: "mistral", label: "Mistral Search" },
];

export function WebAccessSettingsTab({
  onWebAccessEnabledChanged,
}: WebAccessSettingsTabProps): React.ReactElement {
  const [config, setConfig] = useState<WebAccessConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [webAccessEnabled, setWebAccessEnabled] = useState(true);
  const [provider, setProvider] = useState("");
  const [proxy, setProxy] = useState("");
  const [searxngBaseUrl, setSearxngBaseUrl] = useState("");
  const [degoogUrl, setDegoogUrl] = useState("");
  const [crawl4aiBaseUrl, setCrawl4aiBaseUrl] = useState("");
  const [firecrawlBaseUrl, setFirecrawlBaseUrl] = useState("");
  const [allowHttpBaseUrls, setAllowHttpBaseUrls] = useState(false);
  const [trustEnvProxy, setTrustEnvProxy] = useState(false);
  const [allowRemoteHostedProviders, setAllowRemoteHostedProviders] = useState(true);

  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [clearedKeys, setClearedKeys] = useState<Set<string>>(() => new Set());
  const [extraJson, setExtraJson] = useState("{}");

  const applyView = useCallback((view: WebAccessConfigView) => {
    setConfig(view);
    setWebAccessEnabled(view.webAccessEnabled);
    setProvider(view.provider);
    setProxy(view.proxy);
    setSearxngBaseUrl(view.searxngBaseUrl);
    setDegoogUrl(view.degoogUrl);
    setCrawl4aiBaseUrl(view.crawl4aiBaseUrl);
    setFirecrawlBaseUrl(view.firecrawlBaseUrl);
    setAllowHttpBaseUrls(view.allowHttpBaseUrls);
    setTrustEnvProxy(view.trustEnvProxy);
    setAllowRemoteHostedProviders(view.exists ? view.allowRemoteHostedProviders : true);
    setKeyDrafts({});
    setClearedKeys(new Set());
    setExtraJson(
      Object.keys(view.extraConfig).length > 0 ? JSON.stringify(view.extraConfig, null, 2) : "{}",
    );
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const view = await api.getWebAccessConfig();
      applyView(view);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyView]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async (): Promise<void> => {
    setError(null);
    setNotice(null);

    let parsedExtra: Record<string, unknown> = {};
    const trimmedExtra = extraJson.trim();
    if (trimmedExtra) {
      try {
        const raw = JSON.parse(trimmedExtra) as unknown;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          setError("高级 JSON 配置必须是一个 JSON 对象（例如 {}）");
          return;
        }
        parsedExtra = raw as Record<string, unknown>;
      } catch (err) {
        setError(`高级 JSON 语法错误: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    setSaving(true);
    try {
      const updated = await api.saveWebAccessConfig({
        webAccessEnabled,
        provider,
        proxy,
        searxngBaseUrl,
        degoogUrl,
        crawl4aiBaseUrl,
        firecrawlBaseUrl,
        allowHttpBaseUrls,
        trustEnvProxy,
        allowRemoteHostedProviders,
        apiKeys: keyDrafts,
        clearApiKeys: Array.from(clearedKeys),
        extraConfig: parsedExtra,
      });
      applyView(updated);
      onWebAccessEnabledChanged?.(updated.webAccessEnabled);
      setNotice("pi-web-access 配置已写入 web-search.json 并立即热生效");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !config) {
    return (
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-4 text-xs text-[var(--color-muted)]">
        正在读取 pi-web-access 配置...
      </div>
    );
  }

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

      {/* Master switch & file path */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <label className="flex cursor-pointer items-start justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-[var(--color-text)]">
              启用公网情报检索扩展 (pi-web-access)
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
              向探索 DiscoverAgent 挂载 <code>web_search</code> / <code>fetch_content</code> /{" "}
              <code>get_search_content</code>（零配置默认可用 Exa MCP 与 DuckDuckGo；Planner / Judge
              等纯 JSON 会话始终自动隔离不挂载）。
            </div>
          </div>
          <input
            type="checkbox"
            checked={webAccessEnabled}
            onChange={(e) => setWebAccessEnabled(e.target.checked)}
            className="mt-1 h-3.5 w-3.5 accent-[var(--color-accent)]"
          />
        </label>
        {config && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)]/50 pt-2 font-mono text-[10px] text-[var(--color-muted)]">
            <span className="truncate" title={config.configPath}>
              配置文件: {config.configPath}
            </span>
            <span>{config.exists ? "● 已存在 (0600)" : "○ 尚未创建（保存后生成）"}</span>
          </div>
        )}
      </div>

      {/* Routing, proxy & self-hosted endpoints */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-2.5 text-[11px] font-medium text-[var(--color-text)]">
          搜索路由、代理与自建实例
        </div>
        <div className="space-y-2.5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Field label="首选搜索提供方 (provider)" hint="留空按内置智能 Fallback 链自动尝试">
              <Select value={provider} onChange={(e) => setProvider(e.target.value)}>
                {PROVIDER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="HTTP / SOCKS 代理 (proxy)" hint="例如 http://127.0.0.1:7890">
              <TextInput
                value={proxy}
                onChange={(e) => setProxy(e.target.value)}
                placeholder="留空直连或遵循环境变量 HTTPS_PROXY"
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Field label="自建 SearXNG 地址 (searxngBaseUrl)">
              <TextInput
                value={searxngBaseUrl}
                onChange={(e) => setSearxngBaseUrl(e.target.value)}
                placeholder="https://searx.example.com"
              />
            </Field>
            <Field label="Degoog 实例地址 (degoogUrl)">
              <TextInput
                value={degoogUrl}
                onChange={(e) => setDegoogUrl(e.target.value)}
                placeholder="https://degoog.org"
              />
            </Field>
            <Field label="自建 Crawl4AI 地址 (crawl4aiBaseUrl)">
              <TextInput
                value={crawl4aiBaseUrl}
                onChange={(e) => setCrawl4aiBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:11235"
              />
            </Field>
            <Field label="自建 Firecrawl 地址 (firecrawlBaseUrl)">
              <TextInput
                value={firecrawlBaseUrl}
                onChange={(e) => setFirecrawlBaseUrl(e.target.value)}
                placeholder="https://api.firecrawl.dev"
              />
            </Field>
          </div>

          <div className="space-y-1.5 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-2.5 py-2">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <div>
                <div className="text-xs text-[var(--color-text)]">
                  允许非本机 HTTP 搜索/抓取源地址 (allowHttpBaseUrls)
                </div>
                <div className="text-[10px] text-[var(--color-muted)]">
                  连接局域网/内网自建 SearXNG 或 Crawl4AI 的 <code>http://</code> 地址时需开启
                </div>
              </div>
              <input
                type="checkbox"
                checked={allowHttpBaseUrls}
                onChange={(e) => setAllowHttpBaseUrls(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--color-border)]/50 pt-1.5">
              <div>
                <div className="text-xs text-[var(--color-text)]">
                  信任代理 DNS 解析 (ssrf.trustEnvProxy)
                </div>
                <div className="text-[10px] text-[var(--color-muted)]">
                  仅代理能解析外网域名时开启，跳过本地 DNS SSRF 预检
                </div>
              </div>
              <input
                type="checkbox"
                checked={trustEnvProxy}
                onChange={(e) => setTrustEnvProxy(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--color-border)]/50 pt-1.5">
              <div>
                <div className="text-xs text-[var(--color-text)]">
                  允许远程抓取器 Fallback (fetchRouting.allowRemoteHostedProviders)
                </div>
                <div className="text-[10px] text-[var(--color-muted)]">
                  直连抓取 GitHub/公告失败或超时时自动降级到 Jina Reader / Exa 提取正文
                </div>
              </div>
              <input
                type="checkbox"
                checked={allowRemoteHostedProviders}
                onChange={(e) => setAllowRemoteHostedProviders(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--color-accent)]"
              />
            </label>
          </div>
        </div>
      </div>

      {/* API Keys */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-[11px] font-medium text-[var(--color-text)]">
            搜索与抓取服务 API Key（可选）
          </span>
          <span className="text-[10px] text-[var(--color-muted)]">留空保持原已保存 Key 不变</span>
        </div>
        <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {(config?.apiKeys ?? []).map((item) => {
            const isCleared = clearedKeys.has(item.key);
            const hasSaved = item.hasSavedKey && !isCleared;
            const draft = keyDrafts[item.key] ?? "";
            return (
              <div
                key={item.key}
                className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 p-2"
              >
                <div className="mb-1 flex items-center justify-between gap-1 text-[11px]">
                  <span className="font-medium text-[var(--color-text)]">{item.label}</span>
                  <div className="flex items-center gap-1 font-mono text-[9px]">
                    {hasSaved && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                        已存 {item.maskedKey}
                      </span>
                    )}
                    {isCleared && (
                      <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-rose-300">
                        待清除
                      </span>
                    )}
                    {item.hasEnvKey && (
                      <span
                        className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300"
                        title={`环境变量 ${item.envVar} 已设置`}
                      >
                        ENV
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <TextInput
                    type="password"
                    value={draft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setKeyDrafts((prev) => ({ ...prev, [item.key]: val }));
                      if (val.trim()) {
                        setClearedKeys((prev) => {
                          const next = new Set(prev);
                          next.delete(item.key);
                          return next;
                        });
                      }
                    }}
                    placeholder={
                      hasSaved ? `已保存 (${item.maskedKey})，输入新值覆盖` : item.placeholder
                    }
                  />
                  {item.hasSavedKey && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setKeyDrafts((prev) => ({ ...prev, [item.key]: "" }));
                        setClearedKeys((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.key)) next.delete(item.key);
                          else next.add(item.key);
                          return next;
                        });
                      }}
                    >
                      {isCleared ? "撤销" : "清除"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Advanced Extra JSON */}
      <details className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
        <summary className="cursor-pointer text-[11px] font-medium text-[var(--color-text)]">
          高级 JSON 配置（searchRouting / fetchContent / fetch / customProviders 等）
        </summary>
        <p className="mt-1.5 text-[10px] text-[var(--color-muted)]">
          此处的 JSON 字段会与上方表单合并写入 <code>web-search.json</code>。
        </p>
        <textarea
          value={extraJson}
          onChange={(e) => setExtraJson(e.target.value)}
          rows={5}
          spellCheck={false}
          className="mt-2 w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
        />
      </details>

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading || saving}>
          重置
        </Button>
        <Button size="sm" variant="primary" onClick={() => void handleSave()} disabled={saving}>
          {saving ? "保存中…" : "保存联网搜索配置"}
        </Button>
      </div>
    </div>
  );
}
