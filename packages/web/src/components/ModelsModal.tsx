import { useEffect, useMemo, useState } from "react";
import {
  api,
  type CustomModelConfig,
  type ModelCatalogEntry,
  type ModelCatalogResponse,
  type ModelConfigImportResponse,
  type ModelTestResult,
  type ProviderCatalogEntry,
  type RuntimeSettings,
  type SettingsResponse,
} from "../api.ts";
import { ConfigTransferModal, type ConfigTransferMode } from "./ConfigTransferModal.tsx";
import { sortCatalogModels } from "./ModelPicker.tsx";
import { IconDownload, IconUpload } from "./icons.tsx";
import { Button, ConfirmModal, Field, Modal, Select, TextInput } from "./ui.tsx";

export type ModelsModalTab = "catalog" | "providers" | "custom";

interface ModelsModalProps {
  open: boolean;
  initialTab?: ModelsModalTab;
  catalog: ModelCatalogResponse | null;
  settingsMeta: SettingsResponse | null;
  onRefreshCatalog: () => Promise<ModelCatalogResponse | null>;
  onSettingsSaved: (updated: SettingsResponse) => void;
  onClose: () => void;
}

interface CustomModelDraft {
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  image: boolean;
}

const DEFAULT_MODEL_ROW = (): CustomModelDraft => ({
  id: "",
  name: "",
  contextWindow: "128000",
  maxTokens: "16384",
  reasoning: false,
  image: false,
});

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

function authSourceLabel(provider: ProviderCatalogEntry): string {
  if (!provider.hasAuth) return "未配置凭据";
  switch (provider.authSource) {
    case "suisei":
      return provider.maskedKey ? `Suisei 密钥 (${provider.maskedKey})` : "Suisei 密钥";
    case "environment":
      return provider.authLabel ? `环境变量 (${provider.authLabel})` : "环境变量";
    case "stored":
      return "Pi auth.json";
    case "models_json_key":
    case "models_json_command":
      return "Pi models.json";
    default:
      return provider.authLabel || "已就绪";
  }
}

export function ModelsModal({
  open,
  initialTab = "catalog",
  catalog,
  settingsMeta,
  onRefreshCatalog,
  onSettingsSaved,
  onClose,
}: ModelsModalProps): React.ReactElement | null {
  const [tab, setTab] = useState<ModelsModalTab>(initialTab);
  const [refreshing, setRefreshing] = useState(false);
  const [transferMode, setTransferMode] = useState<ConfigTransferMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Tab 1: Catalog filters & testing
  const [modelSearch, setModelSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState("all");
  const [configuredOnly, setConfiguredOnly] = useState(false);
  const [assigningRole, setAssigningRole] = useState<string | null>(null);
  const [testingRef, setTestingRef] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);

  // Tab 2: Providers & API key inputs
  const [providerSearch, setProviderSearch] = useState("");
  const [providerScope, setProviderScope] = useState<"all" | "configured" | "custom">("all");
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [savingKeyFor, setSavingKeyFor] = useState<string | null>(null);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState<string | null>(null);
  const [deletingProvider, setDeletingProvider] = useState(false);

  // Tab 3: Custom provider editor
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customApi, setCustomApi] = useState("openai-completions");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customAuthHeader, setCustomAuthHeader] = useState(false);
  const [customModels, setCustomModels] = useState<CustomModelDraft[]>([DEFAULT_MODEL_ROW()]);
  const [savingProvider, setSavingProvider] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setError(null);
    setNotice(null);
    setTestResult(null);
    void onRefreshCatalog();
  }, [open, initialTab, onRefreshCatalog]);

  const providers = useMemo(() => catalog?.providers ?? [], [catalog]);
  const models = useMemo(() => sortCatalogModels(catalog?.models ?? []), [catalog]);
  const runtime = settingsMeta?.runtime;

  const configuredProviderCount = useMemo(
    () => providers.filter((p) => p.hasAuth).length,
    [providers],
  );
  const customProviderCount = useMemo(
    () => providers.filter((p) => p.isCustom).length,
    [providers],
  );

  const filteredModels = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    return models.filter((model) => {
      if (configuredOnly && !model.hasAuth) return false;
      if (providerFilter !== "all" && model.provider !== providerFilter) return false;
      if (!query) return true;
      return (
        model.ref.toLowerCase().includes(query) ||
        model.name.toLowerCase().includes(query) ||
        model.providerName.toLowerCase().includes(query)
      );
    });
  }, [models, configuredOnly, providerFilter, modelSearch]);

  const filteredProviders = useMemo(() => {
    const query = providerSearch.trim().toLowerCase();
    return providers.filter((provider) => {
      if (providerScope === "configured" && !provider.hasAuth) return false;
      if (providerScope === "custom" && !provider.isCustom) return false;
      if (!query) return true;
      return (
        provider.id.toLowerCase().includes(query) ||
        provider.name.toLowerCase().includes(query) ||
        (provider.baseUrl?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [providers, providerScope, providerSearch]);

  const resetCustomForm = (): void => {
    setEditingProviderId(null);
    setCustomId("");
    setCustomName("");
    setCustomApi("openai-completions");
    setCustomBaseUrl("");
    setCustomApiKey("");
    setCustomAuthHeader(false);
    setCustomModels([DEFAULT_MODEL_ROW()]);
  };

  const openProviderEditor = (provider: ProviderCatalogEntry): void => {
    setError(null);
    setNotice(null);
    const cfg = provider.customConfig;
    setEditingProviderId(provider.isCustom ? provider.id : null);
    setCustomId(provider.id);
    setCustomName(cfg?.name ?? provider.name);
    setCustomApi(cfg?.api ?? "openai-completions");
    setCustomBaseUrl(cfg?.baseUrl ?? provider.baseUrl ?? "");
    setCustomApiKey("");
    setCustomAuthHeader(Boolean(cfg?.authHeader));
    if (cfg && cfg.models.length > 0) {
      setCustomModels(
        cfg.models.map((m) => ({
          id: m.id,
          name: m.name ?? "",
          contextWindow: String(m.contextWindow ?? 128000),
          maxTokens: String(m.maxTokens ?? 16384),
          reasoning: Boolean(m.reasoning),
          image: Array.isArray(m.input) ? m.input.includes("image") : false,
        })),
      );
    } else if (provider.isBuiltIn) {
      // Built-in provider endpoint override: allow empty extra model list cleanly.
      setCustomModels([]);
    } else {
      setCustomModels([DEFAULT_MODEL_ROW()]);
    }
    setTab("custom");
  };

  const handleRefresh = async (): Promise<void> => {
    setRefreshing(true);
    setError(null);
    try {
      await onRefreshCatalog();
      setNotice("模型与 Provider 状态已刷新");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleAssignRole = async (
    role: "agentModel" | "plannerModel" | "supervisorModel" | "judgeModel" | "visionModel",
    modelRef: string,
  ): Promise<void> => {
    setAssigningRole(`${role}:${modelRef}`);
    setError(null);
    setNotice(null);
    try {
      const patch: Partial<RuntimeSettings> = { [role]: modelRef };
      const { runtime: updatedRuntime } = await api.updateSettings(patch);
      if (settingsMeta) {
        onSettingsSaved({ ...settingsMeta, runtime: updatedRuntime });
      }
      const roleLabel =
        role === "agentModel"
          ? "Agent"
          : role === "plannerModel"
            ? "Planner"
            : role === "supervisorModel"
              ? "Supervisor"
              : role === "judgeModel"
                ? "Judge"
                : "Vision";
      setNotice(`已将全局默认 ${roleLabel} 模型设为 ${modelRef}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAssigningRole(null);
    }
  };

  const handleTestModel = async (modelRef: string): Promise<void> => {
    const trimmed = modelRef.trim();
    if (!trimmed) return;
    setTestingRef(trimmed);
    setError(null);
    setTestResult(null);
    try {
      const result = await api.testModel({ model: trimmed });
      setTestResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingRef(null);
    }
  };

  const handleImportedModels = async (result: ModelConfigImportResponse): Promise<void> => {
    setError(null);
    await onRefreshCatalog();
    if (settingsMeta) {
      onSettingsSaved({ ...settingsMeta, runtime: result.runtime });
    }
    const maskedHint =
      result.skippedMaskedKeys.length > 0
        ? `（注意：${result.skippedMaskedKeys.length} 个 Provider 的脱敏 API Key 已跳过：${result.skippedMaskedKeys.join(", ")}）`
        : "";
    setNotice(
      `已导入模型配置：更新 ${result.importedProviders.length} 个 Provider、${result.updatedCredentials.length} 个凭据及角色模型路由${maskedHint}`,
    );
  };

  const handleSaveApiKey = async (providerId: string): Promise<void> => {
    const key = (keyDrafts[providerId] ?? "").trim();
    if (!key) {
      setError(`请输入 Provider “${providerId}” 的 API Key`);
      return;
    }
    setSavingKeyFor(providerId);
    setError(null);
    setNotice(null);
    try {
      await api.setProviderApiKey(providerId, key);
      setKeyDrafts((prev) => ({ ...prev, [providerId]: "" }));
      await onRefreshCatalog();
      setNotice(`已保存 Provider “${providerId}” 的 API Key`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKeyFor(null);
    }
  };

  const handleClearApiKey = async (providerId: string): Promise<void> => {
    setSavingKeyFor(providerId);
    setError(null);
    setNotice(null);
    try {
      await api.deleteProviderApiKey(providerId);
      await onRefreshCatalog();
      setNotice(`已清除 Provider “${providerId}” 保存在 Suisei 中的 API Key`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKeyFor(null);
    }
  };

  const handleDeleteProvider = async (): Promise<void> => {
    if (!confirmDeleteProvider) return;
    setDeletingProvider(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteCustomProvider(confirmDeleteProvider);
      await onRefreshCatalog();
      if (editingProviderId === confirmDeleteProvider) {
        resetCustomForm();
      }
      setNotice(`已移除自定义配置 “${confirmDeleteProvider}”`);
      setConfirmDeleteProvider(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingProvider(false);
    }
  };

  const handleSaveCustomProvider = async (): Promise<void> => {
    setError(null);
    setNotice(null);

    const parsedModels: CustomModelConfig[] = customModels
      .filter((row) => row.id.trim().length > 0)
      .map((row) => ({
        id: row.id.trim(),
        ...(row.name.trim() ? { name: row.name.trim() } : {}),
        contextWindow: Math.max(1024, Number(row.contextWindow) || 128_000),
        maxTokens: Math.max(256, Number(row.maxTokens) || 16_384),
        reasoning: row.reasoning,
        input: row.image ? ["text", "image"] : ["text"],
      }));

    setSavingProvider(true);
    try {
      const { provider } = await api.saveCustomProvider({
        id: customId.trim(),
        ...(customName.trim() ? { name: customName.trim() } : {}),
        baseUrl: customBaseUrl.trim(),
        api: customApi,
        authHeader: customAuthHeader,
        models: parsedModels,
        ...(customApiKey.trim() ? { apiKey: customApiKey.trim() } : {}),
      });
      await onRefreshCatalog();
      setNotice(`Provider “${provider.id}” 已保存并立即生效（包含 ${provider.modelCount} 个模型）`);
      setEditingProviderId(provider.id);
      setCustomApiKey("");
      setTab("providers");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const applyPreset = (preset: "ollama" | "vllm" | "openai-proxy" | "anthropic-proxy"): void => {
    setEditingProviderId(null);
    setError(null);
    if (preset === "ollama") {
      setCustomId("ollama");
      setCustomName("Ollama 本地模型");
      setCustomApi("openai-completions");
      setCustomBaseUrl("http://127.0.0.1:11434/v1");
      setCustomApiKey("ollama");
      setCustomAuthHeader(false);
      setCustomModels([
        {
          id: "qwen2.5-coder:32b",
          name: "Qwen 2.5 Coder 32B",
          contextWindow: "65536",
          maxTokens: "8192",
          reasoning: false,
          image: false,
        },
      ]);
      return;
    }
    if (preset === "vllm") {
      setCustomId("vllm");
      setCustomName("vLLM 本地推理");
      setCustomApi("openai-completions");
      setCustomBaseUrl("http://127.0.0.1:8000/v1");
      setCustomApiKey("vllm");
      setCustomAuthHeader(false);
      setCustomModels([
        {
          id: "Qwen/Qwen3-32B",
          name: "Qwen3 32B",
          contextWindow: "131072",
          maxTokens: "16384",
          reasoning: true,
          image: false,
        },
      ]);
      return;
    }
    if (preset === "openai-proxy") {
      setCustomId("openai-proxy");
      setCustomName("OpenAI 兼容网关");
      setCustomApi("openai-completions");
      setCustomBaseUrl("https://api.example.com/v1");
      setCustomApiKey("");
      setCustomAuthHeader(true);
      setCustomModels([
        {
          id: "gpt-4o",
          name: "GPT-4o (Proxy)",
          contextWindow: "128000",
          maxTokens: "16384",
          reasoning: false,
          image: true,
        },
      ]);
      return;
    }
    setCustomId("anthropic-proxy");
    setCustomName("Anthropic 兼容网关");
    setCustomApi("anthropic-messages");
    setCustomBaseUrl("https://api.example.com/v1");
    setCustomApiKey("");
    setCustomAuthHeader(false);
    setCustomModels([
      {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5 (Proxy)",
        contextWindow: "200000",
        maxTokens: "16384",
        reasoning: true,
        image: true,
      },
    ]);
  };

  return (
    <>
      <Modal
        open={open}
        title="模型与 Provider 管理"
        subtitle={`共 ${models.length} 个模型 · ${configuredProviderCount}/${providers.length} 个 Provider 已就绪 · ${customProviderCount} 个自定义端点`}
        widthClass="max-w-4xl"
        onClose={onClose}
        footer={
          tab === "custom" ? (
            <>
              <Button variant="ghost" onClick={resetCustomForm} disabled={savingProvider}>
                清空表单
              </Button>
              <Button
                variant="secondary"
                onClick={() => setTab("providers")}
                disabled={savingProvider}
              >
                返回列表
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveCustomProvider()}
                disabled={savingProvider}
              >
                {savingProvider ? "保存中…" : "保存并应用"}
              </Button>
            </>
          ) : (
            <Button variant="secondary" onClick={onClose}>
              完成
            </Button>
          )
        }
      >
        <div className="space-y-4">
          {/* Tabs bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] pb-2.5">
            <div className="flex flex-wrap gap-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/65 p-1">
              {(
                [
                  { id: "catalog", label: `模型目录 (${models.length})` },
                  { id: "providers", label: `Provider 与凭据 (${providers.length})` },
                  {
                    id: "custom",
                    label: editingProviderId
                      ? `编辑: ${editingProviderId}`
                      : "+ 添加自定义 Provider",
                  },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setTab(item.id);
                    setError(null);
                    setNotice(null);
                  }}
                  className={`cursor-pointer rounded-md px-2.5 py-1 text-xs transition-all ${
                    tab === item.id
                      ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                      : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="secondary"
                onClick={() => setTransferMode("import")}
                title="粘贴 Base64 字符串或从文件导入已启用模型与角色路由"
              >
                <IconUpload size={11} />
                <span>导入 Base64</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                onClick={() => setTransferMode("export")}
                title="将当前启用的模型与角色路由导出为 Base64 字符串或文件（含 API Key、Base URL、Thinking、Vision 等）"
              >
                <IconDownload size={11} />
                <span>导出 Base64</span>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
              >
                {refreshing ? "刷新中…" : "刷新目录"}
              </Button>
            </div>
          </div>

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

          {testResult && (
            <div
              className={`rounded border px-3 py-2 text-xs ${
                testResult.ok
                  ? "border-[var(--color-ok)]/50 bg-[var(--color-ok)]/10 text-[var(--color-text)]"
                  : "border-[var(--color-danger)]/50 bg-[var(--color-danger)]/10 text-[var(--color-danger)]"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-medium">
                  {testResult.ok ? "✓ 连接测试成功" : "✖ 连接测试失败"} · {testResult.modelRef} (
                  {testResult.latencyMs}ms)
                </span>
                <button
                  type="button"
                  onClick={() => setTestResult(null)}
                  className="cursor-pointer text-[11px] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                >
                  关闭
                </button>
              </div>
              {testResult.reply && (
                <div className="mt-1 font-mono text-[11px] text-[var(--color-muted)]">
                  响应: {testResult.reply}
                  {testResult.usage
                    ? ` · tokens: ${testResult.usage.input} in / ${testResult.usage.output} out${
                        (testResult.usage.cacheRead ?? 0) + (testResult.usage.cacheWrite ?? 0) > 0
                          ? ` / ${(testResult.usage.cacheRead ?? 0) + (testResult.usage.cacheWrite ?? 0)} cached`
                          : ""
                      }`
                    : ""}
                </div>
              )}
              {testResult.error && <div className="mt-1 text-[11px]">{testResult.error}</div>}
            </div>
          )}

          {/* TAB 1: Catalog & quick role binding */}
          {tab === "catalog" && (
            <div className="space-y-3">
              {/* Role binding summary bar */}
              <div className="grid grid-cols-2 gap-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-2.5 text-xs sm:grid-cols-5">
                {(
                  [
                    { key: "agentModel", label: "探索 Agent", val: runtime?.agentModel },
                    { key: "plannerModel", label: "主控 Planner", val: runtime?.plannerModel },
                    {
                      key: "supervisorModel",
                      label: "监管 Supervisor",
                      val: runtime?.supervisorModel,
                    },
                    { key: "judgeModel", label: "独立 Judge", val: runtime?.judgeModel },
                    { key: "visionModel", label: "视觉 Vision", val: runtime?.visionModel },
                  ] as const
                ).map((role) => (
                  <div
                    key={role.key}
                    className="flex items-center justify-between gap-2 rounded border border-[var(--color-border)]/60 bg-[var(--color-panel)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="text-[10px] text-[var(--color-muted)]">{role.label}</div>
                      <div className="truncate font-mono text-[11px] text-[var(--color-text)]">
                        {role.val || "（默认）"}
                      </div>
                    </div>
                    {role.val && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={testingRef === role.val}
                        onClick={() => void handleTestModel(role.val!)}
                      >
                        {testingRef === role.val ? "测试中" : "测试"}
                      </Button>
                    )}
                  </div>
                ))}
              </div>

              {/* Search & filter controls */}
              <div className="flex flex-wrap items-center gap-2">
                <TextInput
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder="搜索模型 ID、名称或 Provider…"
                  className="min-w-[200px] flex-1"
                />
                <Select
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  className="w-44"
                >
                  <option value="all">全部 Provider ({providers.length})</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.hasAuth ? "✓ " : ""}
                      {p.id} ({p.modelCount})
                    </option>
                  ))}
                </Select>
                <label className="flex cursor-pointer items-center gap-1.5 rounded border border-[var(--color-border)] px-2.5 py-1.5 text-xs text-[var(--color-text)]">
                  <input
                    type="checkbox"
                    checked={configuredOnly}
                    onChange={(e) => setConfiguredOnly(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                  />
                  <span>仅显示已配置凭据</span>
                </label>
              </div>

              {/* Model rows */}
              <div className="max-h-[400px] divide-y divide-[var(--color-border)]/70 overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-bg)]/40">
                {filteredModels.length === 0 ? (
                  <div className="p-6 text-center text-xs text-[var(--color-muted)]">
                    没有匹配的模型。可取消“仅显示已配置凭据”或在「Provider 与凭据」中添加 API Key /
                    自定义 Provider。
                  </div>
                ) : (
                  filteredModels
                    .slice(0, 150)
                    .map((model) => (
                      <ModelRow
                        key={model.ref}
                        model={model}
                        runtime={runtime}
                        assigningRole={assigningRole}
                        testingRef={testingRef}
                        onAssign={(role) => void handleAssignRole(role, model.ref)}
                        onTest={() => void handleTestModel(model.ref)}
                      />
                    ))
                )}
              </div>
              {filteredModels.length > 150 && (
                <div className="text-right text-[10px] text-[var(--color-muted)]">
                  当前显示前 150 项，共匹配 {filteredModels.length} 个模型，请使用搜索缩小范围
                </div>
              )}
            </div>
          )}

          {/* TAB 2: Providers & API Keys */}
          {tab === "providers" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <TextInput
                  value={providerSearch}
                  onChange={(e) => setProviderSearch(e.target.value)}
                  placeholder="搜索 Provider ID、名称或 Base URL…"
                  className="min-w-[200px] flex-1"
                />
                <div className="flex rounded border border-[var(--color-border)] p-0.5 text-xs">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "configured", label: "已就绪" },
                      { id: "custom", label: "自定义" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setProviderScope(item.id)}
                      className={`cursor-pointer rounded px-2.5 py-1 ${
                        providerScope === item.id
                          ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    resetCustomForm();
                    setTab("custom");
                  }}
                >
                  + 新增自定义 Provider
                </Button>
              </div>

              <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {filteredProviders.map((provider) => (
                  <div
                    key={provider.id}
                    className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-semibold text-[var(--color-text)]">
                            {provider.id}
                          </span>
                          {provider.name !== provider.id && (
                            <span className="text-xs text-[var(--color-muted)]">
                              ({provider.name})
                            </span>
                          )}
                          {provider.isCustom && (
                            <span className="rounded bg-[var(--color-accent)]/20 px-1.5 py-0.5 text-[10px] text-[var(--color-accent)]">
                              自定义
                            </span>
                          )}
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] ${
                              provider.hasAuth
                                ? "bg-[var(--color-ok)]/20 text-[var(--color-ok)]"
                                : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
                            }`}
                          >
                            {authSourceLabel(provider)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-3 font-mono text-[10px] text-[var(--color-muted)]">
                          <span>{provider.modelCount} 个模型</span>
                          {provider.baseUrl && <span className="truncate">{provider.baseUrl}</span>}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => openProviderEditor(provider)}
                        >
                          {provider.isCustom ? "编辑配置" : "自定义端点"}
                        </Button>
                        {provider.isCustom && (
                          <Button
                            size="xs"
                            variant="danger"
                            onClick={() => setConfirmDeleteProvider(provider.id)}
                          >
                            删除
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="mt-2.5 flex items-center gap-2">
                      <TextInput
                        type="password"
                        value={keyDrafts[provider.id] ?? ""}
                        onChange={(e) =>
                          setKeyDrafts((prev) => ({ ...prev, [provider.id]: e.target.value }))
                        }
                        placeholder={
                          provider.hasSavedKey
                            ? `已保存 ${provider.maskedKey ?? "••••"}，输入新密钥覆盖…`
                            : "输入 API Key，将保存在 Suisei SQLite 中…"
                        }
                        className="flex-1 font-mono"
                      />
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={
                          savingKeyFor === provider.id || !(keyDrafts[provider.id] ?? "").trim()
                        }
                        onClick={() => void handleSaveApiKey(provider.id)}
                      >
                        {savingKeyFor === provider.id ? "保存中…" : "保存 Key"}
                      </Button>
                      {provider.hasSavedKey && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={savingKeyFor === provider.id}
                          onClick={() => void handleClearApiKey(provider.id)}
                        >
                          清除
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 3: Add / Edit Custom Provider */}
          {tab === "custom" && (
            <div className="space-y-4">
              {!editingProviderId && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--color-muted)]">快速模板：</span>
                  <Button size="xs" variant="ghost" onClick={() => applyPreset("openai-proxy")}>
                    OpenAI 兼容代理
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => applyPreset("anthropic-proxy")}>
                    Anthropic 兼容代理
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => applyPreset("ollama")}>
                    Ollama 本地
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => applyPreset("vllm")}>
                    vLLM 本地
                  </Button>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label="Provider ID"
                  hint={
                    editingProviderId
                      ? "编辑模式下 ID 不可变更"
                      : "小写字母/数字/连字符，如 deepseek-proxy 或 ollama"
                  }
                >
                  <TextInput
                    value={customId}
                    disabled={Boolean(editingProviderId)}
                    onChange={(e) => setCustomId(e.target.value)}
                    placeholder="例如：my-openai-proxy"
                    className="font-mono"
                  />
                </Field>
                <Field label="显示名称">
                  <TextInput
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    placeholder="例如：公司内部 LLM 网关"
                  />
                </Field>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="API 协议格式">
                  <Select value={customApi} onChange={(e) => setCustomApi(e.target.value)}>
                    {(
                      catalog?.apis ?? [
                        { id: "openai-completions", label: "OpenAI Chat Completions 兼容" },
                        { id: "anthropic-messages", label: "Anthropic Messages 兼容" },
                      ]
                    ).map((apiOpt) => (
                      <option key={apiOpt.id} value={apiOpt.id}>
                        {apiOpt.label} ({apiOpt.id})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Base URL">
                  <TextInput
                    value={customBaseUrl}
                    onChange={(e) => setCustomBaseUrl(e.target.value)}
                    placeholder="例如：https://api.example.com/v1"
                    className="font-mono"
                  />
                </Field>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label="API Key（可选）"
                  hint="保存在本地 SQLite 中，不会在页面回显明文；留空则保留现有密钥"
                >
                  <TextInput
                    type="password"
                    value={customApiKey}
                    onChange={(e) => setCustomApiKey(e.target.value)}
                    placeholder="sk-..."
                    className="font-mono"
                  />
                </Field>
                <div className="flex items-end pb-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--color-text)]">
                    <input
                      type="checkbox"
                      checked={customAuthHeader}
                      onChange={(e) => setCustomAuthHeader(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                    />
                    <span>附加标准 Bearer Authorization 请求头</span>
                  </label>
                </div>
              </div>

              {/* Models table */}
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <div>
                    <div className="text-xs font-medium text-[var(--color-text)]">模型列表</div>
                    <div className="text-[10px] text-[var(--color-muted)]">
                      {providers.find((p) => p.id === customId)?.isBuiltIn
                        ? "覆盖内置 Provider 时，这里添加的模型将与内置目录合并（留空则仅修改 Base URL）"
                        : "至少配置一个模型 ID，配置后即可通过 provider/modelId 引用"}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => setCustomModels((prev) => [...prev, DEFAULT_MODEL_ROW()])}
                  >
                    + 添加模型
                  </Button>
                </div>

                {customModels.length === 0 ? (
                  <div className="py-3 text-center text-xs text-[var(--color-muted)]">
                    当前未额外定义模型（将沿用内置模型目录并应用上方 Base URL）。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {customModels.map((row, idx) => (
                      <div
                        key={idx}
                        className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1.5fr_1.2fr_90px_90px_auto_auto_auto]"
                      >
                        <TextInput
                          value={row.id}
                          onChange={(e) =>
                            setCustomModels((prev) =>
                              prev.map((m, i) => (i === idx ? { ...m, id: e.target.value } : m)),
                            )
                          }
                          placeholder="模型 ID (如 qwen3-coder)"
                          className="font-mono"
                        />
                        <TextInput
                          value={row.name}
                          onChange={(e) =>
                            setCustomModels((prev) =>
                              prev.map((m, i) => (i === idx ? { ...m, name: e.target.value } : m)),
                            )
                          }
                          placeholder="显示名（可选）"
                        />
                        <TextInput
                          type="number"
                          min={1024}
                          value={row.contextWindow}
                          onChange={(e) =>
                            setCustomModels((prev) =>
                              prev.map((m, i) =>
                                i === idx ? { ...m, contextWindow: e.target.value } : m,
                              ),
                            )
                          }
                          title="上下文窗口大小 (Context Window)"
                          placeholder="128000"
                        />
                        <TextInput
                          type="number"
                          min={256}
                          value={row.maxTokens}
                          onChange={(e) =>
                            setCustomModels((prev) =>
                              prev.map((m, i) =>
                                i === idx ? { ...m, maxTokens: e.target.value } : m,
                              ),
                            )
                          }
                          title="最大输出 Tokens"
                          placeholder="16384"
                        />
                        <label
                          className="flex cursor-pointer items-center gap-1 text-[11px] text-[var(--color-muted)]"
                          title="支持思考/推理"
                        >
                          <input
                            type="checkbox"
                            checked={row.reasoning}
                            onChange={(e) =>
                              setCustomModels((prev) =>
                                prev.map((m, i) =>
                                  i === idx ? { ...m, reasoning: e.target.checked } : m,
                                ),
                              )
                            }
                            className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                          />
                          <span>推理</span>
                        </label>
                        <label
                          className="flex cursor-pointer items-center gap-1 text-[11px] text-[var(--color-muted)]"
                          title="支持图像/多模态输入（启用后允许 Agent 用 read 查看图片）"
                        >
                          <input
                            type="checkbox"
                            checked={row.image}
                            onChange={(e) =>
                              setCustomModels((prev) =>
                                prev.map((m, i) =>
                                  i === idx ? { ...m, image: e.target.checked } : m,
                                ),
                              )
                            }
                            className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                          />
                          <span>图像</span>
                        </label>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            setCustomModels((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          删
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmModal
        open={confirmDeleteProvider !== null}
        title="移除自定义 Provider"
        message={`确定要删除自定义配置 “${confirmDeleteProvider ?? ""}” 吗？若为内置 Provider 覆盖，将恢复其默认端点和模型目录。`}
        confirmLabel="确认移除"
        busy={deletingProvider}
        onConfirm={() => void handleDeleteProvider()}
        onClose={() => setConfirmDeleteProvider(null)}
      />

      <ConfigTransferModal
        open={transferMode !== null}
        kind="models"
        mode={transferMode ?? "export"}
        onClose={() => setTransferMode(null)}
        onImportedModels={handleImportedModels}
      />
    </>
  );
}

function ModelRow({
  model,
  runtime,
  assigningRole,
  testingRef,
  onAssign,
  onTest,
}: {
  model: ModelCatalogEntry;
  runtime: RuntimeSettings | undefined;
  assigningRole: string | null;
  testingRef: string | null;
  onAssign: (
    role: "agentModel" | "plannerModel" | "supervisorModel" | "judgeModel" | "visionModel",
  ) => void;
  onTest: () => void;
}): React.ReactElement {
  const isAgent = runtime?.agentModel === model.ref;
  const isPlanner = runtime?.plannerModel === model.ref;
  const isSupervisor = runtime?.supervisorModel === model.ref;
  const isJudge = runtime?.judgeModel === model.ref;
  const isVision = runtime?.visionModel === model.ref;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[var(--color-panel)]/60">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              model.hasAuth ? "bg-[var(--color-ok)]" : "bg-[var(--color-muted)]/40"
            }`}
            title={model.hasAuth ? "已配置凭据" : "未配置凭据"}
          />
          <span className="font-mono font-medium text-[var(--color-text)]">{model.ref}</span>
          {model.name && model.name !== model.id && (
            <span className="text-[11px] text-[var(--color-muted)]">{model.name}</span>
          )}
          {model.isCustom && (
            <span className="rounded bg-[var(--color-accent)]/20 px-1.5 py-0.5 text-[10px] text-[var(--color-accent)]">
              自定义
            </span>
          )}
          {model.reasoning && (
            <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] text-cyan-300">
              推理
            </span>
          )}
          {model.input.includes("image") && (
            <span className="rounded bg-purple-500/15 px-1.5 py-0.5 text-[10px] text-purple-300">
              图像
            </span>
          )}
          <span className="rounded border border-[var(--color-border)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
            {formatContextWindow(model.contextWindow)}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="xs"
          variant={isAgent ? "primary" : "ghost"}
          disabled={assigningRole !== null}
          onClick={() => onAssign("agentModel")}
        >
          {isAgent ? "✓ Agent" : "设为 Agent"}
        </Button>
        <Button
          size="xs"
          variant={isPlanner ? "primary" : "ghost"}
          disabled={assigningRole !== null}
          onClick={() => onAssign("plannerModel")}
        >
          {isPlanner ? "✓ Planner" : "设为 Planner"}
        </Button>
        <Button
          size="xs"
          variant={isSupervisor ? "primary" : "ghost"}
          disabled={assigningRole !== null}
          onClick={() => onAssign("supervisorModel")}
        >
          {isSupervisor ? "✓ Supervisor" : "设为 Supervisor"}
        </Button>
        <Button
          size="xs"
          variant={isJudge ? "primary" : "ghost"}
          disabled={assigningRole !== null}
          onClick={() => onAssign("judgeModel")}
        >
          {isJudge ? "✓ Judge" : "设为 Judge"}
        </Button>
        {model.input.includes("image") && (
          <Button
            size="xs"
            variant={isVision ? "primary" : "ghost"}
            disabled={assigningRole !== null}
            onClick={() => onAssign("visionModel")}
            title="设为 inspect_image 工具使用的视觉模型"
          >
            {isVision ? "✓ Vision" : "设为 Vision"}
          </Button>
        )}
        <Button size="xs" variant="secondary" disabled={testingRef === model.ref} onClick={onTest}>
          {testingRef === model.ref ? "测试中…" : "测试"}
        </Button>
      </div>
    </div>
  );
}
