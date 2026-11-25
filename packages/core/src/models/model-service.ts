import { homedir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, resolveCliModel } from "@earendil-works/pi-coding-agent";
import {
  isAdaptiveThinkingRequiredError,
  withAdaptiveThinkingSupport,
} from "../agent/llm-errors.ts";
import { now } from "../ids.ts";
import type { SettingsRepository } from "../repositories/interfaces.ts";
import type { ThinkingLevel } from "../types.ts";
import {
  FileCredentialStore,
  defaultCredentialPath,
  migrateDatabaseCredentials,
} from "./credential-store.ts";

/**
 * Model & provider management backed by Pi's `ModelRuntime`.
 *
 * Custom providers are persisted in SQLite (`app_settings`); provider API keys
 * are kept in a separate `0600` credential file (`FileCredentialStore`), never
 * in the database.
 *
 * Responsibilities:
 * - Expose the combined catalog of built-in + custom providers and models
 * - Persist custom providers (OpenAI-compatible, Anthropic-compatible, Ollama,
 *   local vLLM, proxies) in SQLite, and provider API keys in the credential
 *   file, without exposing raw secrets back over HTTP
 * - Hydrate Pi's `ModelRuntime` dynamically so Planner, Orchestrator subagents,
 *   LLM Judge, and live connectivity tests all share the same provider/model setup
 */

export type PiModel = ReturnType<ModelRuntime["getModels"]>[number];
export type PiProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];
type PiProviderModelConfig = NonNullable<PiProviderConfigInput["models"]>[number];
type PiProviderChatModelConfig = Extract<PiProviderModelConfig, { type?: "chat" }>;
type PiCompleteOptions = NonNullable<Parameters<ModelRuntime["completeSimple"]>[2]>;
type PiReasoningLevel = NonNullable<PiCompleteOptions["reasoning"]>;

export const MODEL_PROVIDERS_SETTING_KEY = "models.providers.v1";
/**
 * Legacy location of the provider API keys.
 *
 * Keys used to be stored here as plaintext JSON. They now live in the
 * credential file (`FileCredentialStore`); this key is only read by
 * `ModelService.migrateDatabaseCredentials()` and is removed afterwards.
 */
export const MODEL_AUTH_SETTING_KEY = "models.auth.v1";

export const SUPPORTED_MODEL_APIS = [
  { id: "openai-completions", label: "OpenAI Chat Completions 兼容" },
  { id: "openai-responses", label: "OpenAI Responses API" },
  { id: "anthropic-messages", label: "Anthropic Messages 兼容" },
  { id: "google-generative-ai", label: "Google Gemini API" },
  { id: "mistral-conversations", label: "Mistral Conversations" },
  { id: "azure-openai-responses", label: "Azure OpenAI Responses" },
  { id: "bedrock-converse-stream", label: "AWS Bedrock Converse" },
] as const;

export interface CustomModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CustomModelConfig {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: CustomModelCost;
  headers?: Record<string, string>;
}

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models: CustomModelConfig[];
  updatedAt: string;
}

export interface CustomProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: CustomModelConfig[];
  /** Optional API key stored separately in the credential file. */
  apiKey?: string;
}

export interface ModelCatalogEntry {
  ref: string;
  id: string;
  name: string;
  provider: string;
  providerName: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  contextWindow: number;
  maxTokens: number;
  cost: CustomModelCost;
  hasAuth: boolean;
  isCustom: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  baseUrl?: string;
  hasAuth: boolean;
  authSource?: string;
  authLabel?: string;
  hasSavedKey: boolean;
  maskedKey?: string;
  isCustom: boolean;
  isBuiltIn: boolean;
  customConfig?: CustomProviderConfig;
  modelCount: number;
  availableModelCount: number;
}

export interface ModelCatalogResponse {
  models: ModelCatalogEntry[];
  providers: ProviderCatalogEntry[];
  apis: Array<{ id: string; label: string }>;
}

export interface ModelTestResult {
  ok: boolean;
  modelRef: string;
  provider: string;
  modelId: string;
  latencyMs: number;
  reply?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens: number;
  };
  error?: string;
}

export interface ModelServiceOptions {
  settings: SettingsRepository;
  /**
   * Path of the credential file that holds the provider API keys.
   *
   * Legacy name: this used to point at Pi's own `auth.json`. Suisei now owns
   * the credential file, so this is the path of the `0600` JSON file that
   * `FileCredentialStore` reads and writes. Mainly used for isolated tests.
   */
  authPath?: string;
  /** Explicit credential file path; takes precedence over `authPath`. */
  credentialsPath?: string;
  /** Root directory for Suisei data. The credential file lives beside it. */
  dataRoot?: string;
  /** Override Pi `modelsPath`; pass `null` to skip reading ~/.pi/agent/models.json. */
  modelsPath?: string | null;
  /** Custom credential store (e.g. a `FileCredentialStore` at a specific path). */
  credentials?: FileCredentialStore;
  /** Skip initial Pi catalog refresh (defaults to true so env/auth.json are detected locally). */
  refreshOnCreate?: boolean;
}

const DEFAULT_COST: CustomModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const VALID_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 6) {
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  }
  return "••••";
}

function toProviderChatModelConfig(
  model: PiModel,
  overrideBaseUrl?: string,
): PiProviderChatModelConfig {
  return {
    type: "chat",
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: overrideBaseUrl ?? model.baseUrl,
    reasoning: model.reasoning,
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(model.promptCache ? { promptCache: model.promptCache } : {}),
    input: [...model.input],
    ...(model.inputLimits ? { inputLimits: model.inputLimits } : {}),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
      ...(model.cost.tiers ? { tiers: model.cost.tiers } : {}),
    },
    ...(model.headers ? { headers: { ...model.headers } } : {}),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
    ...(model.samplingParamsByThinkingLevel
      ? { samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel }
      : {}),
    ...(model.compat ? { compat: model.compat } : {}),
  };
}

function normalizeCustomModel(raw: CustomModelConfig, providerApi: string): CustomModelConfig {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) {
    throw new Error("模型 ID 不能为空");
  }
  const contextWindow =
    typeof raw.contextWindow === "number" &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
      ? Math.floor(raw.contextWindow)
      : 128_000;
  const maxTokens =
    typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0
      ? Math.floor(raw.maxTokens)
      : 16_384;
  const input: Array<"text" | "image"> =
    Array.isArray(raw.input) && raw.input.length > 0
      ? raw.input.filter((m): m is "text" | "image" => m === "text" || m === "image")
      : ["text"];

  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
    api: typeof raw.api === "string" && raw.api.trim() ? raw.api.trim() : providerApi,
    reasoning: Boolean(raw.reasoning),
    input: input.length > 0 ? input : ["text"],
    contextWindow,
    maxTokens,
    cost: raw.cost
      ? {
          input: Number(raw.cost.input) || 0,
          output: Number(raw.cost.output) || 0,
          cacheRead: Number(raw.cost.cacheRead) || 0,
          cacheWrite: Number(raw.cost.cacheWrite) || 0,
        }
      : { ...DEFAULT_COST },
    ...(raw.headers && Object.keys(raw.headers).length > 0 ? { headers: { ...raw.headers } } : {}),
  };
}

function pickMinimalReasoningLevel(model: PiModel): PiReasoningLevel | undefined {
  if (!model.reasoning) return undefined;
  const candidates: PiReasoningLevel[] = ["low", "minimal", "medium", "high", "xhigh", "max"];
  for (const level of candidates) {
    if (model.thinkingLevelMap?.[level] !== null) {
      return level;
    }
  }
  return "low";
}

function extractTextContent(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("")
    .trim();
}

function formatTestReply(
  content: ReadonlyArray<{ type: string; text?: string; thinking?: string }>,
): string {
  const text = extractTextContent(content);
  if (text) return text;
  const thinking = content
    .filter(
      (part): part is { type: "thinking"; thinking: string } =>
        part.type === "thinking" && typeof part.thinking === "string",
    )
    .map((part) => part.thinking)
    .join("")
    .trim();
  return thinking ? `(thinking) ${thinking.slice(0, 120)}` : "";
}

function validateBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Base URL 不能为空");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Base URL 格式无效: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL 必须使用 http:// 或 https:// 协议`);
  }
  return trimmed;
}

export class ModelService {
  private readonly options: ModelServiceOptions;
  private runtimePromise: Promise<ModelRuntime> | null = null;
  private builtinProviderIds = new Set<string>();
  private builtinModelsByProvider = new Map<string, readonly PiModel[]>();
  private credentialStore: FileCredentialStore | undefined;

  constructor(options: ModelServiceOptions) {
    this.options = options;
  }

  /** The credential store, created lazily. */
  private getCredentials(): FileCredentialStore {
    if (!this.credentialStore) {
      const path =
        this.options.credentialsPath ??
        this.options.authPath ??
        this.options.credentials?.filePath ??
        defaultCredentialPath(this.options.dataRoot ?? join(homedir(), ".suisei"));
      this.credentialStore = this.options.credentials ?? new FileCredentialStore(path);
    }
    return this.credentialStore;
  }

  /** Lazily create and hydrate the shared Pi `ModelRuntime`. */
  async getRuntime(): Promise<ModelRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = this.initRuntime().catch((error) => {
        this.runtimePromise = null;
        throw error;
      });
    }
    return this.runtimePromise;
  }

  private async initRuntime(): Promise<ModelRuntime> {
    const runtime = await ModelRuntime.create({
      // Suisei owns the credential store, so Pi's own `auth.json` is not consulted.
      credentials: this.getCredentials(),
      ...(this.options.modelsPath !== undefined ? { modelsPath: this.options.modelsPath } : {}),
      ...(this.options.refreshOnCreate !== undefined
        ? { refreshOnCreate: this.options.refreshOnCreate }
        : {}),
      allowModelNetwork: false,
    });

    this.builtinProviderIds = new Set(runtime.getProviders().map((p) => p.id));
    this.builtinModelsByProvider.clear();
    for (const providerId of this.builtinProviderIds) {
      this.builtinModelsByProvider.set(providerId, [...runtime.getModels(providerId)]);
    }

    for (const provider of this.readStoredProviders()) {
      this.applyProviderToRuntime(runtime, provider);
    }

    // Replay the stored keys into the runtime. The credential store is the
    // source of truth; the runtime overlay is what the SDK actually uses.
    const store = this.getCredentials();
    for (const info of await store.list()) {
      const key = await store.apiKey(info.providerId);
      if (key) {
        await runtime.setRuntimeApiKey(info.providerId, key);
      }
    }

    return runtime;
  }

  // -------------------------------------------------------------------------
  // Persistence helpers (`app_settings` via SettingsRepository)
  // -------------------------------------------------------------------------

  private readStoredProviders(): CustomProviderConfig[] {
    const raw = this.options.settings.get(MODEL_PROVIDERS_SETTING_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as CustomProviderConfig[]) : [];
    } catch {
      return [];
    }
  }

  private writeStoredProviders(providers: CustomProviderConfig[]): void {
    this.options.settings.set(MODEL_PROVIDERS_SETTING_KEY, JSON.stringify(providers), now());
  }

  private findBuiltinModelTemplate(
    providerId: string,
    modelId: string,
    api: string,
  ): PiModel | undefined {
    const targetLower = modelId.toLowerCase();
    const sameProvider = this.builtinModelsByProvider.get(providerId) ?? [];
    const exactSameProvider = sameProvider.find((m) => m.id === modelId);
    if (exactSameProvider) return exactSameProvider;
    const ciSameProvider = sameProvider.find((m) => m.id.toLowerCase() === targetLower);
    if (ciSameProvider) return ciSameProvider;

    const targetTail = targetLower.split("/").pop() ?? targetLower;
    for (const models of this.builtinModelsByProvider.values()) {
      const exactSameApi = models.find((m) => m.api === api && m.id.toLowerCase() === targetLower);
      if (exactSameApi) return exactSameApi;
    }
    if (targetTail.length >= 4) {
      for (const models of this.builtinModelsByProvider.values()) {
        const tailMatch = models.find(
          (m) => m.api === api && (m.id.toLowerCase().split("/").pop() ?? "") === targetTail,
        );
        if (tailMatch) return tailMatch;
      }
    }
    return undefined;
  }

  private applyProviderToRuntime(runtime: ModelRuntime, provider: CustomProviderConfig): void {
    const builtinModels = this.builtinModelsByProvider.get(provider.id) ?? [];
    const customModelConfigs: PiProviderChatModelConfig[] = provider.models.map((m) => {
      const rawApi = m.api || provider.api;
      const api = rawApi as PiProviderChatModelConfig["api"];
      const template = this.findBuiltinModelTemplate(provider.id, m.id, rawApi);
      // Inherit built-in thinking/compat capabilities when overriding a built-in provider's
      // model or when the custom entry enables reasoning, so adaptive-thinking models preserve
      // `thinkingLevelMap` (`off: null`) and `compat.forceAdaptiveThinking`.
      const inheritCapabilities =
        template && (Boolean(m.reasoning) || template.provider === provider.id)
          ? template
          : undefined;
      return {
        type: "chat",
        id: m.id,
        name: m.name ?? m.id,
        api,
        baseUrl: provider.baseUrl,
        reasoning: Boolean(m.reasoning),
        ...(inheritCapabilities?.thinkingLevelMap
          ? { thinkingLevelMap: inheritCapabilities.thinkingLevelMap }
          : {}),
        ...(inheritCapabilities?.promptCache
          ? { promptCache: inheritCapabilities.promptCache }
          : {}),
        input: m.input && m.input.length > 0 ? m.input : ["text"],
        ...(inheritCapabilities?.inputLimits
          ? { inputLimits: inheritCapabilities.inputLimits }
          : {}),
        contextWindow: m.contextWindow ?? 128_000,
        maxTokens: m.maxTokens ?? 16_384,
        cost: m.cost ?? { ...DEFAULT_COST },
        ...(inheritCapabilities?.samplingParams
          ? { samplingParams: inheritCapabilities.samplingParams }
          : {}),
        ...(inheritCapabilities?.samplingParamsByThinkingLevel
          ? { samplingParamsByThinkingLevel: inheritCapabilities.samplingParamsByThinkingLevel }
          : {}),
        ...(inheritCapabilities?.compat ? { compat: inheritCapabilities.compat } : {}),
        ...(m.headers ? { headers: m.headers } : {}),
      };
    });

    let mergedModels: PiProviderModelConfig[] | undefined;
    if (builtinModels.length > 0) {
      if (customModelConfigs.length > 0) {
        // Preserve built-in catalog entries while letting custom entries override or extend them.
        const customIds = new Set(customModelConfigs.map((m) => m.id));
        const inherited = builtinModels
          .filter((m) => !customIds.has(m.id))
          .map((m) => toProviderChatModelConfig(m, provider.baseUrl));
        mergedModels = [...inherited, ...customModelConfigs];
      }
    } else {
      mergedModels = customModelConfigs;
    }

    runtime.registerProvider(provider.id, {
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: provider.api as PiProviderConfigInput["api"],
      ...(provider.authHeader !== undefined ? { authHeader: provider.authHeader } : {}),
      ...(provider.headers && Object.keys(provider.headers).length > 0
        ? { headers: provider.headers }
        : {}),
      ...(mergedModels ? { models: mergedModels } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Public catalog, custom provider CRUD & API key management
  // -------------------------------------------------------------------------

  async listCatalog(): Promise<ModelCatalogResponse> {
    const runtime = await this.getRuntime();
    const customProviders = this.readStoredProviders();
    const customById = new Map(customProviders.map((p) => [p.id, p]));

    const runtimeProviders = runtime.getProviders();
    const providerNameMap = new Map(runtimeProviders.map((p) => [p.id, p.name || p.id]));
    const allModels = runtime.getModels();

    const customModelKeys = new Set<string>();
    for (const cp of customProviders) {
      for (const m of cp.models) {
        customModelKeys.add(`${cp.id}/${m.id}`);
      }
    }

    const modelsByProvider = new Map<string, PiModel[]>();
    for (const model of allModels) {
      const list = modelsByProvider.get(model.provider) ?? [];
      list.push(model);
      modelsByProvider.set(model.provider, list);
    }

    const store = this.getCredentials();
    const savedKeys = new Map<string, string>();
    for (const info of await store.list()) {
      const key = await store.apiKey(info.providerId);
      if (key) savedKeys.set(info.providerId, key);
    }

    const providers: ProviderCatalogEntry[] = runtimeProviders.map((provider) => {
      const authStatus = runtime.getProviderAuthStatus(provider.id);
      const savedKey = savedKeys.get(provider.id);
      const hasSavedKey = Boolean(savedKey);
      const hasAuth = runtime.hasConfiguredAuth(provider.id) || authStatus.configured;
      const customConfig = customById.get(provider.id);
      const providerModels = modelsByProvider.get(provider.id) ?? [];

      return {
        id: provider.id,
        name: provider.name || provider.id,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        hasAuth,
        ...(hasSavedKey && authStatus.source === "runtime"
          ? { authSource: "suisei", authLabel: "已在 Suisei 设置中保存" }
          : authStatus.source
            ? {
                authSource: authStatus.source,
                ...(authStatus.label ? { authLabel: authStatus.label } : {}),
              }
            : {}),
        hasSavedKey,
        ...(hasSavedKey && savedKey ? { maskedKey: maskApiKey(savedKey) } : {}),
        isCustom: Boolean(customConfig),
        isBuiltIn: this.builtinProviderIds.has(provider.id),
        ...(customConfig ? { customConfig } : {}),
        modelCount: providerModels.length,
        availableModelCount: hasAuth ? providerModels.length : 0,
      };
    });

    providers.sort((a, b) => {
      if (a.hasAuth !== b.hasAuth) return a.hasAuth ? -1 : 1;
      if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

    const providerAuthMap = new Map(providers.map((p) => [p.id, p.hasAuth]));

    const models: ModelCatalogEntry[] = allModels.map((model) => {
      const ref = `${model.provider}/${model.id}`;
      return {
        ref,
        id: model.id,
        name: model.name || model.id,
        provider: model.provider,
        providerName: providerNameMap.get(model.provider) ?? model.provider,
        api: model.api,
        baseUrl: model.baseUrl,
        reasoning: model.reasoning,
        input: [...model.input],
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        cost: {
          input: model.cost.input,
          output: model.cost.output,
          cacheRead: model.cost.cacheRead,
          cacheWrite: model.cost.cacheWrite,
        },
        hasAuth: providerAuthMap.get(model.provider) ?? false,
        isCustom: customModelKeys.has(ref) || !this.builtinProviderIds.has(model.provider),
      };
    });

    return {
      models,
      providers,
      apis: SUPPORTED_MODEL_APIS.map((item) => ({ ...item })),
    };
  }

  async saveCustomProvider(input: CustomProviderInput): Promise<ProviderCatalogEntry> {
    const id = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
    if (!VALID_PROVIDER_ID_RE.test(id)) {
      throw new Error(
        "Provider ID 须为小写字母/数字/连字符/下划线/点（1-64字符），如 deepseek-proxy 或 ollama",
      );
    }
    const baseUrl = validateBaseUrl(input.baseUrl);
    const api =
      typeof input.api === "string" && input.api.trim() ? input.api.trim() : "openai-completions";
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : id;

    const runtime = await this.getRuntime();
    const isBuiltIn = this.builtinProviderIds.has(id);

    const rawModels = Array.isArray(input.models) ? input.models : [];
    const seenIds = new Set<string>();
    const models: CustomModelConfig[] = [];
    for (const item of rawModels) {
      const normalized = normalizeCustomModel(item, api);
      if (seenIds.has(normalized.id)) {
        throw new Error(`模型 ID 重复: ${normalized.id}`);
      }
      seenIds.add(normalized.id);
      models.push(normalized);
    }

    if (!isBuiltIn && models.length === 0) {
      throw new Error("自定义 Provider 至少需要配置一个模型 ID");
    }

    const record: CustomProviderConfig = {
      id,
      name,
      baseUrl,
      api,
      ...(input.authHeader !== undefined ? { authHeader: Boolean(input.authHeader) } : {}),
      ...(input.headers && Object.keys(input.headers).length > 0
        ? { headers: { ...input.headers } }
        : {}),
      models,
      updatedAt: now(),
    };

    // Validate & register live on Pi ModelRuntime before persisting to SQLite.
    this.applyProviderToRuntime(runtime, record);

    const list = this.readStoredProviders();
    const index = list.findIndex((p) => p.id === id);
    if (index >= 0) {
      list[index] = record;
    } else {
      list.push(record);
    }
    this.writeStoredProviders(list);

    if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      await this.setProviderApiKey(id, input.apiKey.trim());
    }

    const catalog = await this.listCatalog();
    const entry = catalog.providers.find((p) => p.id === id);
    if (!entry) {
      throw new Error(`Provider "${id}" 注册后未出现在目录中`);
    }
    return entry;
  }

  async deleteCustomProvider(
    providerId: string,
  ): Promise<{ deleted: boolean; clearedKey: boolean }> {
    const id = providerId.trim().toLowerCase();
    if (!id) throw new Error("provider id is required");

    const runtime = await this.getRuntime();
    const list = this.readStoredProviders();
    const next = list.filter((p) => p.id !== id);
    if (next.length === list.length) {
      return { deleted: false, clearedKey: false };
    }

    this.writeStoredProviders(next);
    runtime.unregisterProvider(id);

    let clearedKey = false;
    if (!this.builtinProviderIds.has(id)) {
      // A built-in provider's key survives provider deletion by design; a
      // custom provider's key goes away with the provider.
      const store = this.getCredentials();
      if (await store.apiKey(id)) {
        await store.delete(id);
        await runtime.removeRuntimeApiKey(id);
        clearedKey = true;
      }
    }

    return { deleted: true, clearedKey };
  }

  async setProviderApiKey(providerId: string, apiKey: string): Promise<ProviderCatalogEntry> {
    const id = providerId.trim();
    const trimmedKey = apiKey.trim();
    if (!id) throw new Error("provider id is required");
    if (!trimmedKey) throw new Error("API Key 不能为空");

    const runtime = await this.getRuntime();
    if (!runtime.getProvider(id)) {
      throw new Error(`未知 Provider "${id}"`);
    }

    await runtime.setRuntimeApiKey(id, trimmedKey);
    // Persist to the credential file, not the database.
    await this.getCredentials().modify(id, async () => ({
      type: "api_key",
      key: trimmedKey,
    }));

    const catalog = await this.listCatalog();
    const entry = catalog.providers.find((p) => p.id === id);
    if (!entry) {
      throw new Error(`Provider "${id}" 未找到`);
    }
    return entry;
  }

  async deleteProviderApiKey(
    providerId: string,
  ): Promise<{ deleted: boolean; provider?: ProviderCatalogEntry }> {
    const id = providerId.trim();
    if (!id) throw new Error("provider id is required");

    const runtime = await this.getRuntime();
    const store = this.getCredentials();
    const existed = Boolean(await store.apiKey(id));
    if (existed) {
      await store.delete(id);
    }

    await runtime.removeRuntimeApiKey(id);

    const catalog = await this.listCatalog();
    const provider = catalog.providers.find((p) => p.id === id);
    return {
      deleted: existed,
      ...(provider ? { provider } : {}),
    };
  }

  /**
   * Move API keys that were stored in the database into the credential file.
   *
   * The database entries are removed afterwards, so the plaintext does not
   * linger in a world-readable file.
   */
  async migrateDatabaseCredentials(): Promise<number> {
    const raw = this.options.settings.get(MODEL_AUTH_SETTING_KEY);
    if (!raw) return 0;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 0;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
    const map = parsed as Record<string, { apiKey?: string }>;
    const entries = Object.entries(map)
      .filter(([, v]) => typeof v?.apiKey === "string" && v.apiKey.trim())
      .map(([providerId, v]) => ({ providerId, apiKey: v.apiKey as string }));
    if (entries.length === 0) return 0;
    // The imported helper is the module-level function from ./credential-store.ts.
    return migrateDatabaseCredentials(this.getCredentials(), entries, (providerId) => {
      delete map[providerId];
      this.options.settings.set(MODEL_AUTH_SETTING_KEY, JSON.stringify(map), now());
    });
  }

  async resolveModel(
    modelRef: string,
    options: { preferredProvider?: string; thinkingLevel?: ThinkingLevel } = {},
  ): Promise<{
    model?: PiModel;
    thinkingLevel?: ThinkingLevel;
    warning?: string;
    error?: string;
  }> {
    const runtime = await this.getRuntime();
    const hasExplicitProvider = modelRef.includes("/") && !options.preferredProvider;
    const res = resolveCliModel({
      cliModel: modelRef,
      ...(!hasExplicitProvider && options.preferredProvider
        ? { cliProvider: options.preferredProvider }
        : {}),
      ...(options.thinkingLevel ? { cliThinking: options.thinkingLevel } : {}),
      modelRuntime: runtime,
    });
    const mappedThinking: ThinkingLevel | undefined = res.thinkingLevel
      ? res.thinkingLevel === "minimal"
        ? "low"
        : res.thinkingLevel
      : undefined;
    return {
      ...(res.model ? { model: res.model } : {}),
      ...(mappedThinking ? { thinkingLevel: mappedThinking } : {}),
      ...(res.warning ? { warning: res.warning } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  }

  private async completeWithAdaptiveThinking(
    runtime: ModelRuntime,
    model: PiModel,
    prompt:
      | string
      | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>,
    options: {
      maxTokens?: number;
      reasoningMaxTokens?: number;
      timeoutMs: number;
      disableReasoning?: boolean;
    },
  ) {
    const computeMaxTokens = (
      targetModel: PiModel,
      reasoning: PiReasoningLevel | undefined,
      reasoningBudgetOverride?: number,
    ): number =>
      reasoning
        ? Math.min(
            reasoningBudgetOverride ?? options.reasoningMaxTokens ?? 4096,
            targetModel.maxTokens || 4096,
          )
        : (options.maxTokens ?? 256);

    const runAttempt = async (
      targetModel: PiModel,
      reasoning: PiReasoningLevel | undefined,
      reasoningBudgetOverride?: number,
    ) => {
      const maxTokens = computeMaxTokens(targetModel, reasoning, reasoningBudgetOverride);
      return runtime.completeSimple(
        targetModel,
        {
          messages: [
            {
              role: "user",
              content: prompt,
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens,
          ...(reasoning ? { reasoning } : {}),
          signal: AbortSignal.timeout(options.timeoutMs),
        },
      );
    };

    const initialReasoning = options.disableReasoning
      ? undefined
      : pickMinimalReasoningLevel(model);
    let activeModel = model;
    let activeReasoning = initialReasoning;
    let response = await runAttempt(activeModel, activeReasoning);

    // Some endpoints (e.g. MiniMax-M3.1-Flash or misconfigured custom models)
    // reject thinking.type="disabled" unless adaptive thinking is explicitly sent.
    if (
      (response.stopReason === "error" || response.stopReason === "aborted") &&
      response.errorMessage &&
      isAdaptiveThinkingRequiredError(response.errorMessage) &&
      (!initialReasoning ||
        (model.api === "anthropic-messages" &&
          (model.compat as { forceAdaptiveThinking?: boolean } | undefined)
            ?.forceAdaptiveThinking !== true))
    ) {
      activeModel = withAdaptiveThinkingSupport(model) as PiModel;
      activeReasoning = initialReasoning ?? "low";
      response = await runAttempt(activeModel, activeReasoning);
    }

    // Reasoning-enabled models may exhaust a tight max_tokens budget on thinking
    // alone and emit an empty reply (e.g. "cut at its length, the whole output
    // spent on reasoning"); retry once with a larger reasoning budget.
    if (activeReasoning) {
      const usedMaxTokens = computeMaxTokens(activeModel, activeReasoning);
      const text = extractTextContent(
        response.content as ReadonlyArray<{ type: string; text?: string }>,
      );
      const isReasoningLengthCutoff =
        (response.stopReason === "length" && !text) ||
        ((response.stopReason === "error" || response.stopReason === "aborted") &&
          Boolean(response.errorMessage) &&
          /cut at its length|spent on reasoning|empty reply/i.test(response.errorMessage ?? ""));
      const modelCap = activeModel.maxTokens || 8192;
      const expandedBudget = Math.min(Math.max(usedMaxTokens * 2, 8192), modelCap);
      if (isReasoningLengthCutoff && expandedBudget > usedMaxTokens) {
        response = await runAttempt(activeModel, activeReasoning, expandedBudget);
      }
    }

    return response;
  }

  /**
   * Run a lightweight single-turn text prompt using an authenticated model
   * (no tool-calling agent session overhead).
   */
  async completePromptText(input: {
    model?: string;
    prompt: string;
    maxTokens?: number;
    reasoningMaxTokens?: number;
    timeoutMs?: number;
  }): Promise<{ text: string; modelRef: string }> {
    const runtime = await this.getRuntime();
    let targetModel: PiModel | undefined;
    const requested = input.model?.trim();
    if (requested) {
      const resolved = resolveCliModel({ cliModel: requested, modelRuntime: runtime });
      if (resolved.error || !resolved.model) {
        throw new Error(resolved.error ?? `无法解析模型 "${requested}"`);
      }
      targetModel = resolved.model;
    } else {
      for (const candidate of runtime.getModels()) {
        const status = runtime.getProviderAuthStatus(candidate.provider);
        if (runtime.hasConfiguredAuth(candidate.provider) || status.configured) {
          targetModel = candidate;
          break;
        }
      }
      if (!targetModel) {
        throw new Error("未配置可用的已鉴权模型");
      }
    }

    const authStatus = runtime.getProviderAuthStatus(targetModel.provider);
    if (!runtime.hasConfiguredAuth(targetModel.provider) && !authStatus.configured) {
      throw new Error(`Provider "${targetModel.provider}" 尚未配置凭据`);
    }

    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(1000, Math.min(120_000, input.timeoutMs))
        : 15_000;

    const response = await this.completeWithAdaptiveThinking(runtime, targetModel, input.prompt, {
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      reasoningMaxTokens: Math.max(input.reasoningMaxTokens ?? 0, input.maxTokens ?? 1024, 4096),
      timeoutMs,
    });
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new Error(response.errorMessage || `模型返回状态: ${response.stopReason}`);
    }
    const text = extractTextContent(
      response.content as ReadonlyArray<{ type: string; text?: string }>,
    );
    return {
      text,
      modelRef: `${targetModel.provider}/${targetModel.id}`,
    };
  }

  /**
   * Run a single-turn multimodal vision prompt (text + images) against a
   * configured `visionModel` or multimodal fallback model.
   */
  async completeVisionPrompt(input: {
    model?: string;
    prompt: string;
    images: Array<{ data: string; mimeType: string }>;
    maxTokens?: number;
    reasoningMaxTokens?: number;
    timeoutMs?: number;
  }): Promise<{
    text: string;
    modelRef: string;
    usage?: { input: number; output: number; totalTokens: number };
  }> {
    if (!Array.isArray(input.images) || input.images.length === 0) {
      throw new Error("completeVisionPrompt requires at least one image");
    }
    const runtime = await this.getRuntime();
    let targetModel: PiModel | undefined;
    const requested = input.model?.trim();
    if (requested) {
      const resolved = resolveCliModel({ cliModel: requested, modelRuntime: runtime });
      if (resolved.error || !resolved.model) {
        throw new Error(resolved.error ?? `无法解析视觉模型 "${requested}"`);
      }
      targetModel = resolved.model;
      if (!targetModel.input.includes("image")) {
        throw new Error(
          `模型 "${requested}" 当前未启用 image 输入能力，请在模型管理中勾选「图像」或更换支持视觉的模型`,
        );
      }
    } else {
      for (const candidate of runtime.getModels()) {
        if (!candidate.input.includes("image")) continue;
        const status = runtime.getProviderAuthStatus(candidate.provider);
        if (runtime.hasConfiguredAuth(candidate.provider) || status.configured) {
          targetModel = candidate;
          break;
        }
      }
      if (!targetModel) {
        throw new Error("未找到已鉴权且支持 image 输入的视觉模型");
      }
    }

    const authStatus = runtime.getProviderAuthStatus(targetModel.provider);
    if (!runtime.hasConfiguredAuth(targetModel.provider) && !authStatus.configured) {
      throw new Error(`视觉模型 Provider "${targetModel.provider}" 尚未配置凭据`);
    }

    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(1000, Math.min(120_000, input.timeoutMs))
        : 60_000;

    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [
      { type: "text", text: input.prompt },
      ...input.images.map((img) => ({
        type: "image" as const,
        data: img.data,
        mimeType: img.mimeType,
      })),
    ];

    const callOnce = async () => {
      const response = await this.completeWithAdaptiveThinking(runtime, targetModel!, content, {
        maxTokens: input.maxTokens ?? 1024,
        reasoningMaxTokens: Math.max(input.reasoningMaxTokens ?? 0, input.maxTokens ?? 1024, 4096),
        timeoutMs,
        disableReasoning: true,
      });
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        throw new Error(response.errorMessage || `视觉模型返回状态: ${response.stopReason}`);
      }
      return response;
    };

    let response;
    try {
      response = await callOnce();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const transientStream =
        /stream ended|terminal response|aborted|ECONNRESET|socket hang up|empty reply/i.test(msg);
      if (!transientStream) throw err;
      response = await callOnce();
    }
    const text = extractTextContent(
      response.content as ReadonlyArray<{ type: string; text?: string }>,
    );
    return {
      text,
      modelRef: `${targetModel.provider}/${targetModel.id}`,
      ...(response.usage
        ? {
            usage: {
              input: response.usage.input,
              output: response.usage.output,
              totalTokens: response.usage.totalTokens,
            },
          }
        : {}),
    };
  }

  async testModel(input: {
    model: string;
    prompt?: string;
    timeoutMs?: number;
  }): Promise<ModelTestResult> {
    const started = Date.now();
    const ref = input.model.trim();
    if (!ref) {
      throw new Error("请指定要测试的模型，例如 openai/gpt-5 或 custom/model-id");
    }

    const runtime = await this.getRuntime();
    const resolved = resolveCliModel({ cliModel: ref, modelRuntime: runtime });
    if (resolved.error || !resolved.model) {
      return {
        ok: false,
        modelRef: ref,
        provider: "",
        modelId: "",
        latencyMs: Date.now() - started,
        error: resolved.error ?? `无法解析模型 "${ref}"`,
      };
    }

    const model = resolved.model;
    const modelRef = `${model.provider}/${model.id}`;

    const authStatus = runtime.getProviderAuthStatus(model.provider);
    const hasAuth = runtime.hasConfiguredAuth(model.provider) || authStatus.configured;
    if (!hasAuth) {
      return {
        ok: false,
        modelRef,
        provider: model.provider,
        modelId: model.id,
        latencyMs: Date.now() - started,
        error: `Provider "${model.provider}" 尚未配置 API Key 或环境变量，请先配置凭据`,
      };
    }

    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(1000, Math.min(120_000, input.timeoutMs))
        : 20_000;

    const testPrompt = input.prompt?.trim() || "Reply with OK only.";
    try {
      const response = await this.completeWithAdaptiveThinking(runtime, model, testPrompt, {
        maxTokens: 64,
        reasoningMaxTokens: 1024,
        timeoutMs,
      });

      const latencyMs = Date.now() - started;
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        return {
          ok: false,
          modelRef,
          provider: model.provider,
          modelId: model.id,
          latencyMs,
          error: response.errorMessage || `模型返回状态: ${response.stopReason}`,
        };
      }

      const reply = formatTestReply(
        response.content as ReadonlyArray<{ type: string; text?: string; thinking?: string }>,
      );

      return {
        ok: true,
        modelRef,
        provider: model.provider,
        modelId: model.id,
        latencyMs,
        reply,
        usage: {
          input: response.usage.input,
          output: response.usage.output,
          ...(typeof response.usage.cacheRead === "number"
            ? { cacheRead: response.usage.cacheRead }
            : {}),
          ...(typeof response.usage.cacheWrite === "number"
            ? { cacheWrite: response.usage.cacheWrite }
            : {}),
          totalTokens: response.usage.totalTokens,
        },
      };
    } catch (error) {
      return {
        ok: false,
        modelRef,
        provider: model.provider,
        modelId: model.id,
        latencyMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
