import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  exportWebAccessConfig,
  importWebAccessConfig,
  type WebAccessConfigUpdateInput,
  type WebAccessConfigView,
} from "./agent/web-access-config.ts";
import { now } from "./ids.ts";
import type { ModelConfigExport, ModelService } from "./models/model-service.ts";
import {
  BUDGET_SETTING_KEYS,
  CONCURRENCY_SETTING_KEYS,
  encodeConfigBase64,
  encodeConfigCompact,
  exportConcurrencyConfig,
  NEKOZUKI_SETTING_KEYS,
  parseConcurrencyConfigImport,
  pickRuntimeSettings,
  SCHEDULER_SETTING_KEYS,
  unwrapConfigPayload,
  VOLLECTION_SETTING_KEYS,
  type ConcurrencySettingsValues,
} from "./settings.ts";
import type {
  NekozukiLookupMode,
  RuntimeSettings,
  VollectionLookupMode,
} from "./types.ts";

export const GLOBAL_CONFIG_FORMAT = "suisei-config/v1" as const;
export const DOTENV_CONFIG_FORMAT = "suisei-dotenv/v1" as const;

export type ConfigSectionId =
  | "models"
  | "budget"
  | "scheduler"
  | "web-access"
  | "vollection"
  | "nekozuki";

export interface ConfigSectionDescriptor {
  id: ConfigSectionId;
  label: string;
  envVar: string;
  filename: string;
}

/**
 * Canonical section table matching the 6 settings categories in the WebUI,
 * paired with their dedicated split environment variable names.
 */
export const CONFIG_SECTIONS: readonly ConfigSectionDescriptor[] = [
  { id: "models", label: "模型路由", envVar: "SUISEI_MODELS_CONFIG", filename: "suisei-models" },
  { id: "budget", label: "探索与预算", envVar: "SUISEI_BUDGET_CONFIG", filename: "suisei-budget" },
  {
    id: "scheduler",
    label: "并发与调度",
    envVar: "SUISEI_SCHEDULER_CONFIG",
    filename: "suisei-scheduler",
  },
  {
    id: "web-access",
    label: "联网搜索",
    envVar: "SUISEI_WEB_ACCESS_CONFIG",
    filename: "suisei-web-access",
  },
  {
    id: "vollection",
    label: "漏洞库",
    envVar: "SUISEI_VOLLECTION_CONFIG",
    filename: "suisei-vollection",
  },
  {
    id: "nekozuki",
    label: "技巧库",
    envVar: "SUISEI_NEKOZUKI_CONFIG",
    filename: "suisei-nekozuki",
  },
] as const;

const CONFIG_SECTION_BY_ID = new Map<ConfigSectionId, ConfigSectionDescriptor>(
  CONFIG_SECTIONS.map((s) => [s.id, s]),
);

const KNOWN_DOTENV_KEYS = new Set<string>([
  "SUISEI_CONFIG",
  ...CONFIG_SECTIONS.map((s) => s.envVar),
  "LLM_CONFIG",
  "ORCHE_CONFIG",
]);

/** Resolve a section id to its descriptor, throwing cleanly if invalid. */
export function getConfigSectionDescriptor(section: ConfigSectionId): ConfigSectionDescriptor {
  const desc = CONFIG_SECTION_BY_ID.get(section);
  if (!desc) {
    throw new Error(`未知的配置分段: ${String(section)}`);
  }
  return desc;
}

/** Parse and validate a section identifier (accepting aliases like `web_access` / `webAccess`). */
export function parseConfigSectionId(raw: string): ConfigSectionId {
  const normalized = raw.trim().toLowerCase().replace(/_/g, "-");
  const mapped = normalized === "webaccess" ? "web-access" : normalized;
  if (!CONFIG_SECTION_BY_ID.has(mapped as ConfigSectionId)) {
    throw new Error(
      `不支持的配置分段 "${raw}"，可选值: ${CONFIG_SECTIONS.map((s) => s.id).join(", ")}`,
    );
  }
  return mapped as ConfigSectionId;
}

/** Non-concurrency, non-model global runtime settings exported under `runtime`. */
export interface GlobalExtraRuntimeSettings {
  factDedupEnabled: boolean;
  factSummaryEnabled?: boolean;
  webAccessEnabled: boolean;
  vollectionEnabled: boolean;
  vollectionBaseUrl: string;
  vollectionMode: VollectionLookupMode;
  nekozukiEnabled: boolean;
  nekozukiBaseUrl: string;
  nekozukiMode: NekozukiLookupMode;
}

export interface GlobalConfigExport {
  format: typeof GLOBAL_CONFIG_FORMAT;
  exportedAt: string;
  includeSecrets: boolean;
  models: ModelConfigExport;
  concurrency: ConcurrencySettingsValues;
  runtime: GlobalExtraRuntimeSettings;
  webAccess: WebAccessConfigUpdateInput;
}

export interface DotenvConfigEntry {
  section: ConfigSectionId;
  label: string;
  envVar: string;
  value: string;
  length: number;
}

export interface DotenvConfigExport {
  format: typeof DOTENV_CONFIG_FORMAT;
  exportedAt: string;
  includeSecrets: boolean;
  env: string;
  entries: DotenvConfigEntry[];
}

export interface GlobalConfigImportResult {
  formatDetected: string;
  importedProviders: string[];
  updatedCredentials: string[];
  skippedMaskedKeys: string[];
  importedRuntimeKeys: string[];
  webAccessUpdated: boolean;
  importedSections?: ConfigSectionId[];
  runtime: RuntimeSettings;
  webAccess?: WebAccessConfigView;
}

const RUNTIME_SETTING_ALLOWLIST = new Set<string>([
  "agentModel",
  "agentModelLow",
  "agentModelMedium",
  "agentModelHigh",
  "plannerModel",
  "judgeModel",
  "supervisorModel",
  "visionModel",
  "provider",
  "thinkingLevel",
  "factDedupEnabled",
  "factSummaryEnabled",
  "webAccessEnabled",
  "vollectionEnabled",
  "vollectionBaseUrl",
  "vollectionMode",
  "nekozukiEnabled",
  "nekozukiBaseUrl",
  "nekozukiMode",
  "maxRounds",
  "requeueOnMaxRounds",
  "taskTimeBudgetMinutes",
  "taskCostBudgetUsd",
  "taskTokenBudgetM",
  ...CONCURRENCY_SETTING_KEYS,
]);

const BUNDLE_WRAPPER_KEYS = new Set<string>([
  "format",
  "exportedAt",
  "includeSecrets",
  "models",
  "concurrency",
  "runtime",
  "webAccess",
  "web_access",
]);

function extractRuntimeFields(source: Record<string, unknown>): Partial<RuntimeSettings> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && RUNTIME_SETTING_ALLOWLIST.has(key)) {
      patch[key] = value;
    }
  }
  return patch as Partial<RuntimeSettings>;
}

/**
 * Resolve `SUISEI_CONFIG` env text into a raw config payload (file path, `@path`,
 * JSON string, or Base64/Base64URL string).
 */
/**
 * Resolve an environment variable config payload (`SUISEI_CONFIG` or split `SUISEI_*_CONFIG`).
 * Accepts inline JSON, plain/gzipped Base64 (`gz:...` / Base64), `.env` content,
 * an existing file path, or an explicit `@/path/to/file`.
 */
export function loadConfigPayloadFromEnv(
  rawValue: string | undefined,
  envVarName = "SUISEI_CONFIG",
): string | undefined {
  if (typeof rawValue !== "string") return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;

  const resolveUserPath = (p: string): string => {
    if (p === "~") return homedir();
    if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
    return resolve(p);
  };

  if (trimmed.startsWith("@")) {
    const filePath = resolveUserPath(trimmed.slice(1).trim());
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw new Error(`${envVarName} 指定的配置文件不存在: ${filePath}`);
    }
    return readFileSync(filePath, "utf8");
  }

  // Treat as file path when an actual regular file exists at the path.
  const maybePath = resolveUserPath(trimmed);
  if (existsSync(maybePath)) {
    try {
      if (statSync(maybePath).isFile()) {
        return readFileSync(maybePath, "utf8");
      }
    } catch {
      // Fall through to inline JSON/Base64/.env parsing.
    }
  } else if (
    (trimmed.startsWith("./") ||
      trimmed.startsWith("../") ||
      trimmed.startsWith("~/") ||
      /^(?:\/|[A-Za-z]:[\\/]).*\.[A-Za-z0-9]+$/.test(trimmed)) &&
    !trimmed.startsWith("{")
  ) {
    throw new Error(`${envVarName} 指定的配置文件不存在: ${maybePath}`);
  }

  return trimmed;
}

/**
 * Resolve `SUISEI_CONFIG` from an inline JSON string, Base64 string, `.env` text,
 * file path, or `@/path/to/file`. Returns `undefined` when unset or blank.
 */
export function loadGlobalConfigPayloadFromEnv(rawValue: string | undefined): string | undefined {
  return loadConfigPayloadFromEnv(rawValue, "SUISEI_CONFIG");
}

/**
 * Reduce a full `suisei-model-config/v1` export into a compact yet lossless
 * payload suitable for short `.env` / single-line env vars.
 */
export function buildCompactModelConfig(
  exported: ModelConfigExport,
): Record<string, unknown> {
  const compactRoles = {
    agent: exported.roles.agent.modelRef,
    planner: exported.roles.planner.modelRef,
    supervisor: exported.roles.supervisor.modelRef,
    judge: exported.roles.judge.modelRef,
    vision: exported.roles.vision.modelRef,
  };

  const compactProviders = exported.providers.map((p) => {
    const compactModels = p.models.map((m) => {
      const hasVision = Array.isArray(m.input) ? m.input.includes("image") : m.vision;
      const hasThinking = Boolean(m.thinking ?? m.reasoning);
      const hasNonZeroCost =
        m.cost &&
        (m.cost.input !== 0 ||
          m.cost.output !== 0 ||
          m.cost.cacheRead !== 0 ||
          m.cost.cacheWrite !== 0);
      return {
        id: m.id,
        ...(m.name && m.name !== m.id ? { name: m.name } : {}),
        ...(m.api && m.api !== p.api ? { api: m.api } : {}),
        ...(m.baseUrl && m.baseUrl !== p.baseUrl ? { baseUrl: m.baseUrl } : {}),
        ...(hasThinking ? { thinking: true } : {}),
        ...(hasVision ? { input: ["text", "image"] as const } : {}),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
        ...(hasNonZeroCost ? { cost: m.cost } : {}),
        ...(m.headers && Object.keys(m.headers).length > 0 ? { headers: m.headers } : {}),
      };
    });
    return {
      id: p.id,
      ...(p.name && p.name !== p.id ? { name: p.name } : {}),
      ...(p.api ? { api: p.api } : {}),
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      ...(p.apiKey !== undefined ? { apiKey: p.apiKey } : {}),
      ...(p.authHeader ? { authHeader: true } : {}),
      ...(p.headers && Object.keys(p.headers).length > 0 ? { headers: p.headers } : {}),
      ...(p.isCustom ? { isCustom: true } : {}),
      ...(p.isCustom || compactModels.length > 0 ? { models: compactModels } : {}),
    };
  });

  return {
    format: exported.format,
    thinkingLevel: exported.thinkingLevel,
    ...(exported.providerGroup ? { providerGroup: exported.providerGroup } : {}),
    roles: compactRoles,
    providers: compactProviders,
  };
}

/**
 * Export a single global settings category (`models`, `budget`, `scheduler`,
 * `web-access`, `vollection`, or `nekozuki`) as a portable JSON object.
 */
export async function exportConfigSectionSnapshot(input: {
  section: ConfigSectionId;
  runtime: RuntimeSettings;
  models: ModelService;
  webAccessConfigPath?: string;
  includeSecrets?: boolean;
  compact?: boolean;
}): Promise<Record<string, unknown>> {
  const includeSecrets = input.includeSecrets !== false;
  const compact = input.compact !== false;
  switch (input.section) {
    case "models": {
      const full = await input.models.exportConfig(input.runtime, { includeSecrets });
      return compact
        ? buildCompactModelConfig(full)
        : (full as unknown as Record<string, unknown>);
    }
    case "budget":
      return pickRuntimeSettings(input.runtime, BUDGET_SETTING_KEYS) as unknown as Record<
        string,
        unknown
      >;
    case "scheduler":
      return pickRuntimeSettings(input.runtime, SCHEDULER_SETTING_KEYS) as unknown as Record<
        string,
        unknown
      >;
    case "web-access":
      return {
        webAccess: exportWebAccessConfig({
          ...(input.webAccessConfigPath ? { configPath: input.webAccessConfigPath } : {}),
          includeSecrets,
          webAccessEnabled: input.runtime.webAccessEnabled ?? true,
        }),
      };
    case "vollection":
      return pickRuntimeSettings(input.runtime, VOLLECTION_SETTING_KEYS) as unknown as Record<
        string,
        unknown
      >;
    case "nekozuki":
      return pickRuntimeSettings(input.runtime, NEKOZUKI_SETTING_KEYS) as unknown as Record<
        string,
        unknown
      >;
  }
}

/**
 * Export split `.env` lines across all 6 settings sections (or a requested subset),
 * encoding each value compactly (`gz:` / Base64) to minimize per-variable length.
 */
export async function exportGlobalConfigDotenv(input: {
  runtime: RuntimeSettings;
  models: ModelService;
  webAccessConfigPath?: string;
  includeSecrets?: boolean;
  sections?: readonly ConfigSectionId[];
  compact?: boolean;
}): Promise<DotenvConfigExport> {
  const includeSecrets = input.includeSecrets !== false;
  const compact = input.compact !== false;
  const sectionIds =
    input.sections && input.sections.length > 0
      ? input.sections
      : CONFIG_SECTIONS.map((s) => s.id);

  const entries: DotenvConfigEntry[] = [];
  const lines: string[] = [
    "# Suisei 分段环境配置 (.env)",
    `# Exported at ${now()}${includeSecrets ? "" : " (API Keys Masked)"}`,
  ];

  for (const sectionId of sectionIds) {
    const meta = getConfigSectionDescriptor(sectionId);
    const payload = await exportConfigSectionSnapshot({
      ...input,
      section: sectionId,
      includeSecrets,
      compact,
    });
    const value = compact ? encodeConfigCompact(payload) : encodeConfigBase64(payload);
    entries.push({
      section: meta.id,
      label: meta.label,
      envVar: meta.envVar,
      value,
      length: value.length,
    });
    lines.push(`# ${meta.label} (${value.length} chars)`);
    lines.push(`${meta.envVar}=${value}`);
  }

  return {
    format: DOTENV_CONFIG_FORMAT,
    exportedAt: now(),
    includeSecrets,
    env: `${lines.join("\n")}\n`,
    entries,
  };
}

/**
 * Parse `.env` text (`KEY=VALUE` lines with optional `#` comments and quotes)
 * into a flat record. Returns `undefined` when the input is not `.env` syntax
 * (for example JSON or a standalone Base64/`gz:` token).
 */
export function parseDotenvConfig(rawText: string): Record<string, string> | undefined {
  const trimmed = rawText.trim();
  if (
    !trimmed ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.toLowerCase().startsWith("gz:") ||
    trimmed.toLowerCase().startsWith("base64:")
  ) {
    return undefined;
  }

  const result: Record<string, string> = {};
  let hasKnownKey = false;
  let totalCandidateLines = 0;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match) {
      return undefined;
    }
    const key = match[1]!;
    // Guard against plain Base64 strings ending with `=` that happen to match `[A-Z0-9_]+=`
    if (!KNOWN_DOTENV_KEYS.has(key) && !key.includes("_")) {
      return undefined;
    }
    totalCandidateLines += 1;
    if (KNOWN_DOTENV_KEYS.has(key)) {
      hasKnownKey = true;
    }

    let val = match[2]!.trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
    }
    result[key] = val;
  }

  if (totalCandidateLines === 0) return undefined;
  if (!hasKnownKey && totalCandidateLines === 0) return undefined;
  return result;
}

/**
 * Build a portable snapshot of ALL global Suisei settings (LLM providers/keys/roles,
 * concurrency & scheduler budgets, plugin URLs/modes, and `web-search.json`).
 */
export async function exportGlobalConfigSnapshot(input: {
  runtime: RuntimeSettings;
  models: ModelService;
  webAccessConfigPath?: string;
  includeSecrets?: boolean;
}): Promise<GlobalConfigExport> {
  const includeSecrets = input.includeSecrets ?? true;
  const models = await input.models.exportConfig(input.runtime, { includeSecrets });
  const { concurrency } = exportConcurrencyConfig(input.runtime);
  const webAccess = exportWebAccessConfig({
    ...(input.webAccessConfigPath ? { configPath: input.webAccessConfigPath } : {}),
    includeSecrets,
    webAccessEnabled: input.runtime.webAccessEnabled ?? true,
  });

  return {
    format: GLOBAL_CONFIG_FORMAT,
    exportedAt: now(),
    includeSecrets,
    models,
    concurrency,
    runtime: {
      factDedupEnabled: input.runtime.factDedupEnabled,
      factSummaryEnabled: input.runtime.factSummaryEnabled ?? true,
      webAccessEnabled: input.runtime.webAccessEnabled ?? true,
      vollectionEnabled: input.runtime.vollectionEnabled ?? true,
      vollectionBaseUrl: input.runtime.vollectionBaseUrl ?? "",
      vollectionMode: input.runtime.vollectionMode ?? "auto",
      nekozukiEnabled: input.runtime.nekozukiEnabled ?? true,
      nekozukiBaseUrl: input.runtime.nekozukiBaseUrl ?? "",
      nekozukiMode: input.runtime.nekozukiMode ?? "auto",
    },
    webAccess,
  };
}

/**
 * Import a full global configuration bundle (`suisei-config/v1`) — or standalone
 * `suisei-model-config/v1` / `suisei-concurrency-config/v1` / flat runtime payload —
/**
 * Merge and deduplicate two `GlobalConfigImportResult` objects sequentially.
 */
function mergeImportResults(
  acc: GlobalConfigImportResult | null,
  next: GlobalConfigImportResult,
  sectionTag?: ConfigSectionId,
): GlobalConfigImportResult {
  const uniq = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];
  const prevSections = acc?.importedSections ?? [];
  const nextSections = sectionTag
    ? ([...new Set([...prevSections, ...(next.importedSections ?? []), sectionTag])] as ConfigSectionId[])
    : ([...new Set([...prevSections, ...(next.importedSections ?? [])])] as ConfigSectionId[]);
  if (!acc) {
    return {
      ...next,
      ...(nextSections.length > 0 ? { importedSections: nextSections } : {}),
    };
  }
  return {
    formatDetected: acc.formatDetected,
    importedProviders: uniq(acc.importedProviders, next.importedProviders),
    updatedCredentials: uniq(acc.updatedCredentials, next.updatedCredentials),
    skippedMaskedKeys: uniq(acc.skippedMaskedKeys, next.skippedMaskedKeys),
    importedRuntimeKeys: uniq(acc.importedRuntimeKeys, next.importedRuntimeKeys),
    webAccessUpdated: acc.webAccessUpdated || next.webAccessUpdated,
    ...(nextSections.length > 0 ? { importedSections: nextSections } : {}),
    runtime: next.runtime,
    ...(next.webAccess ? { webAccess: next.webAccess } : acc.webAccess ? { webAccess: acc.webAccess } : {}),
  };
}

/**
 * Import a single section (`models`, `budget`, `scheduler`, `web-access`,
 * `vollection`, or `nekozuki`) from JSON, Base64, `gz:...`, or `.env` line input.
 */
export async function importConfigSectionPayload(input: {
  section: ConfigSectionId;
  payload: unknown;
  models: ModelService;
  currentRuntime: () => RuntimeSettings;
  applyRuntimePatch: (patch: Partial<RuntimeSettings>) => RuntimeSettings;
  webAccessConfigPath?: string;
}): Promise<GlobalConfigImportResult> {
  const meta = getConfigSectionDescriptor(input.section);
  let candidate: unknown = Buffer.isBuffer(input.payload)
    ? input.payload.toString("utf8")
    : input.payload;

  if (typeof candidate === "string") {
    const envMap = parseDotenvConfig(candidate);
    if (envMap) {
      const envVal = envMap[meta.envVar];
      if (!envVal) {
        throw new Error(`.env 内容中缺少分段 "${meta.label}" 对应的环境变量 ${meta.envVar}`);
      }
      candidate = envVal;
    }
  } else if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    const rec = candidate as Record<string, unknown>;
    if (typeof rec[meta.envVar] === "string") {
      candidate = rec[meta.envVar];
    } else if (typeof rec["env"] === "string") {
      const envMap = parseDotenvConfig(rec["env"]);
      if (envMap && envMap[meta.envVar]) {
        candidate = envMap[meta.envVar];
      }
    }
  }

  let decoded = unwrapConfigPayload(candidate);
  if (
    decoded &&
    typeof decoded === "object" &&
    !Array.isArray(decoded) &&
    input.section === "web-access" &&
    (decoded as Record<string, unknown>)["webAccess"] === undefined &&
    (decoded as Record<string, unknown>)["web_access"] === undefined
  ) {
    decoded = { webAccess: decoded };
  }

  const res = await importGlobalConfigPayload({
    payload: decoded,
    models: input.models,
    currentRuntime: input.currentRuntime,
    applyRuntimePatch: input.applyRuntimePatch,
    ...(input.webAccessConfigPath ? { webAccessConfigPath: input.webAccessConfigPath } : {}),
  });
  return {
    ...res,
    importedSections: [input.section],
  };
}

/**
 * Import a unified global configuration bundle (`suisei-config/v1`),
 * a `.env` block containing split `SUISEI_*_CONFIG` variables,
 * or a standalone `suisei-model-config/v1` / `suisei-concurrency-config/v1` payload,
 * applying LLM providers/keys, runtime/scheduler settings, and `web-search.json`.
 */
export async function importGlobalConfigPayload(input: {
  payload: unknown;
  models: ModelService;
  currentRuntime: () => RuntimeSettings;
  applyRuntimePatch: (patch: Partial<RuntimeSettings>) => RuntimeSettings;
  webAccessConfigPath?: string;
}): Promise<GlobalConfigImportResult> {
  const rawInput = Buffer.isBuffer(input.payload)
    ? input.payload.toString("utf8")
    : input.payload;
  const dotenvText =
    typeof rawInput === "string"
      ? rawInput
      : rawInput &&
          typeof rawInput === "object" &&
          !Array.isArray(rawInput) &&
          typeof (rawInput as Record<string, unknown>)["env"] === "string"
        ? ((rawInput as Record<string, unknown>)["env"] as string)
        : undefined;

  if (dotenvText !== undefined) {
    const envMap = parseDotenvConfig(dotenvText);
    if (envMap) {
      let merged: GlobalConfigImportResult | null = null;
      const baseGlobal = envMap["SUISEI_CONFIG"]?.trim();
      if (baseGlobal) {
        const res = await importGlobalConfigPayload({
          ...input,
          payload: baseGlobal,
        });
        merged = mergeImportResults(merged, res);
      }

      const legacyLlm = envMap["LLM_CONFIG"]?.trim();
      if (legacyLlm && !envMap["SUISEI_MODELS_CONFIG"]?.trim()) {
        const res = await importConfigSectionPayload({
          ...input,
          section: "models",
          payload: legacyLlm,
        });
        merged = mergeImportResults(merged, res, "models");
      }

      const legacyOrche = envMap["ORCHE_CONFIG"]?.trim();
      if (legacyOrche) {
        const res = await importGlobalConfigPayload({
          ...input,
          payload: legacyOrche,
        });
        merged = mergeImportResults(merged, res);
      }

      for (const meta of CONFIG_SECTIONS) {
        const rawVal = envMap[meta.envVar]?.trim();
        if (!rawVal) continue;
        const res = await importConfigSectionPayload({
          ...input,
          section: meta.id,
          payload: rawVal,
        });
        merged = mergeImportResults(merged, res, meta.id);
      }

      if (!merged) {
        throw new Error("导入的 .env 配置中未包含任何有效的 SUISEI_* 配置项");
      }
      return {
        ...merged,
        formatDetected: DOTENV_CONFIG_FORMAT,
      };
    }
  }

  const unwrapped = unwrapConfigPayload(rawInput);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    throw new Error("全局配置必须解码为 JSON 对象");
  }
  const obj = unwrapped as Record<string, unknown>;
  const rawFormat = typeof obj["format"] === "string" ? obj["format"] : undefined;

  if (rawFormat === "suisei-model-config/v1") {
    const modelRes = await input.models.importConfig(obj);
    const mergedPatch: Partial<RuntimeSettings> = {
      ...modelRes.runtimePatch,
      ...extractRuntimeFields(obj),
    };
    const runtime =
      Object.keys(mergedPatch).length > 0
        ? input.applyRuntimePatch(mergedPatch)
        : input.currentRuntime();
    return {
      formatDetected: rawFormat,
      importedProviders: modelRes.importedProviders,
      updatedCredentials: modelRes.updatedCredentials,
      skippedMaskedKeys: modelRes.skippedMaskedKeys,
      importedRuntimeKeys: Object.keys(mergedPatch),
      webAccessUpdated: false,
      runtime,
    };
  }

  if (rawFormat === "suisei-concurrency-config/v1") {
    const patch = parseConcurrencyConfigImport(obj);
    const runtime = input.applyRuntimePatch(patch);
    return {
      formatDetected: rawFormat,
      importedProviders: [],
      updatedCredentials: [],
      skippedMaskedKeys: [],
      importedRuntimeKeys: Object.keys(patch),
      webAccessUpdated: false,
      runtime,
    };
  }

  if (rawFormat !== undefined && rawFormat !== GLOBAL_CONFIG_FORMAT) {
    throw new Error(`不支持的全局配置格式: ${rawFormat}`);
  }

  const importedProviders: string[] = [];
  const updatedCredentials: string[] = [];
  const skippedMaskedKeys: string[] = [];
  let modelRuntimePatch: Partial<RuntimeSettings> = {};
  let concurrencyPatch: Partial<RuntimeSettings> = {};
  let extraRuntimePatch: Partial<RuntimeSettings> = {};

  // 1. Models section (explicit `models`, or top-level `providers`/`roles` when not using `models`).
  const hasExplicitModels = obj["models"] !== undefined;
  const hasTopLevelModelKeys =
    !hasExplicitModels &&
    (obj["providers"] !== undefined ||
      obj["roles"] !== undefined ||
      obj["providerGroup"] !== undefined);

  if (hasExplicitModels || hasTopLevelModelKeys) {
    const modelSource = hasExplicitModels ? obj["models"] : obj;
    const shouldSkipEmptyModelsObj =
      hasExplicitModels &&
      modelSource &&
      typeof modelSource === "object" &&
      !Array.isArray(modelSource) &&
      Object.keys(modelSource as Record<string, unknown>).length === 0;

    if (!shouldSkipEmptyModelsObj) {
      const modelRes = await input.models.importConfig(modelSource);
      importedProviders.push(...modelRes.importedProviders);
      updatedCredentials.push(...modelRes.updatedCredentials);
      skippedMaskedKeys.push(...modelRes.skippedMaskedKeys);
      modelRuntimePatch = modelRes.runtimePatch;
    }
  }

  // 2. Concurrency & scheduler section.
  if (obj["concurrency"] !== undefined) {
    const rawConc = obj["concurrency"];
    const shouldSkipEmptyConc =
      rawConc &&
      typeof rawConc === "object" &&
      !Array.isArray(rawConc) &&
      Object.keys(rawConc as Record<string, unknown>).length === 0;
    if (!shouldSkipEmptyConc) {
      concurrencyPatch = parseConcurrencyConfigImport(rawConc);
    }
  }

  // 3. Explicit `runtime` section + flat top-level runtime keys.
  if (obj["runtime"] !== undefined) {
    if (!obj["runtime"] || typeof obj["runtime"] !== "object" || Array.isArray(obj["runtime"])) {
      throw new Error("runtime 字段必须是 JSON 对象");
    }
    const rawRuntimeObj = obj["runtime"] as Record<string, unknown>;
    extraRuntimePatch = extractRuntimeFields(rawRuntimeObj);
  }

  const flatEntries: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (BUNDLE_WRAPPER_KEYS.has(k)) continue;
    if (hasTopLevelModelKeys && (k === "providers" || k === "roles" || k === "providerGroup")) {
      continue;
    }
    if (k === "providerGroup" && v !== undefined && flatEntries["provider"] === undefined) {
      flatEntries["provider"] = v;
      continue;
    }
    flatEntries[k] = v;
  }
  const flatPatch = extractRuntimeFields(flatEntries);

  // Check webAccess section before merging runtime settings so `webAccess.webAccessEnabled` syncs too.
  const webAccessSource =
    obj["webAccess"] !== undefined ? obj["webAccess"] : obj["web_access"];

  const webAccessFlagFromSection =
    webAccessSource &&
    typeof webAccessSource === "object" &&
    !Array.isArray(webAccessSource) &&
    typeof (webAccessSource as Record<string, unknown>)["webAccessEnabled"] === "boolean"
      ? {
          webAccessEnabled: (webAccessSource as Record<string, unknown>)[
            "webAccessEnabled"
          ] as boolean,
        }
      : {};

  const mergedRuntimePatch: Partial<RuntimeSettings> = {
    ...modelRuntimePatch,
    ...concurrencyPatch,
    ...webAccessFlagFromSection,
    ...extraRuntimePatch,
    ...flatPatch,
  };

  if (
    !hasExplicitModels &&
    !hasTopLevelModelKeys &&
    obj["concurrency"] === undefined &&
    obj["runtime"] === undefined &&
    webAccessSource === undefined &&
    Object.keys(mergedRuntimePatch).length === 0
  ) {
    throw new Error("全局配置中未包含任何有效的设置项 (models / concurrency / runtime / webAccess)");
  }

  const runtime =
    Object.keys(mergedRuntimePatch).length > 0
      ? input.applyRuntimePatch(mergedRuntimePatch)
      : input.currentRuntime();

  let webAccessView: WebAccessConfigView | undefined;
  let webAccessUpdated = false;
  if (webAccessSource !== undefined) {
    const resolvedWebAccess =
      typeof webAccessSource === "string" ? unwrapConfigPayload(webAccessSource) : webAccessSource;
    const isEmptyObj =
      resolvedWebAccess &&
      typeof resolvedWebAccess === "object" &&
      !Array.isArray(resolvedWebAccess) &&
      Object.keys(resolvedWebAccess as Record<string, unknown>).length === 0;
    if (!isEmptyObj) {
      webAccessView = importWebAccessConfig(resolvedWebAccess, {
        ...(input.webAccessConfigPath ? { configPath: input.webAccessConfigPath } : {}),
        webAccessEnabled: runtime.webAccessEnabled ?? true,
      });
      webAccessUpdated = true;
    }
  }

  return {
    formatDetected: rawFormat ?? GLOBAL_CONFIG_FORMAT,
    importedProviders,
    updatedCredentials,
    skippedMaskedKeys,
    importedRuntimeKeys: Object.keys(mergedRuntimePatch),
    webAccessUpdated,
    runtime,
    ...(webAccessView ? { webAccess: webAccessView } : {}),
  };
}
