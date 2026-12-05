import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface WebAccessSecretKeyMeta {
  key: string;
  label: string;
  envVar: string;
  placeholder: string;
}

export const WEB_ACCESS_SECRET_CATALOG: readonly WebAccessSecretKeyMeta[] = [
  {
    key: "exaApiKey",
    label: "Exa",
    envVar: "EXA_API_KEY",
    placeholder: "Exa API Key（留空可用零配置 Exa MCP）",
  },
  { key: "tavilyApiKey", label: "Tavily", envVar: "TAVILY_API_KEY", placeholder: "tvly-..." },
  { key: "braveApiKey", label: "Brave Search", envVar: "BRAVE_API_KEY", placeholder: "BSA..." },
  {
    key: "perplexityApiKey",
    label: "Perplexity",
    envVar: "PERPLEXITY_API_KEY",
    placeholder: "pplx-...",
  },
  {
    key: "firecrawlApiKey",
    label: "Firecrawl",
    envVar: "FIRECRAWL_API_KEY",
    placeholder: "fc-...",
  },
  {
    key: "jinaApiKey",
    label: "Jina Reader / Search",
    envVar: "JINA_API_KEY",
    placeholder: "jina_...",
  },
  { key: "geminiApiKey", label: "Google Gemini", envVar: "GEMINI_API_KEY", placeholder: "AIza..." },
  { key: "openaiApiKey", label: "OpenAI Search", envVar: "OPENAI_API_KEY", placeholder: "sk-..." },
  { key: "bochaApiKey", label: "Bocha (博查)", envVar: "BOCHA_API_KEY", placeholder: "sk-..." },
  { key: "kagiApiKey", label: "Kagi", envVar: "KAGI_API_KEY", placeholder: "Kagi API Key" },
  { key: "serperApiKey", label: "Serper", envVar: "SERPER_API_KEY", placeholder: "Serper API Key" },
  {
    key: "mistralApiKey",
    label: "Mistral",
    envVar: "MISTRAL_API_KEY",
    placeholder: "Mistral API Key",
  },
];

const KNOWN_SECRET_KEY_SET = new Set<string>(WEB_ACCESS_SECRET_CATALOG.map((item) => item.key));

const STRUCTURED_NON_SECRET_KEYS = new Set<string>([
  "provider",
  "searxngBaseUrl",
  "searxngUrl",
  "degoogUrl",
  "crawl4aiBaseUrl",
  "firecrawlBaseUrl",
  "proxy",
  "allowHttpBaseUrls",
]);

export interface WebAccessSecretKeyStatus {
  key: string;
  label: string;
  envVar: string;
  placeholder: string;
  hasSavedKey: boolean;
  maskedKey?: string;
  hasEnvKey: boolean;
}

export interface WebAccessConfigView {
  configPath: string;
  exists: boolean;
  webAccessEnabled: boolean;
  provider: string;
  searxngBaseUrl: string;
  degoogUrl: string;
  crawl4aiBaseUrl: string;
  firecrawlBaseUrl: string;
  proxy: string;
  allowHttpBaseUrls: boolean;
  trustEnvProxy: boolean;
  allowRemoteHostedProviders: boolean;
  apiKeys: WebAccessSecretKeyStatus[];
  extraConfig: Record<string, unknown>;
}

export interface WebAccessConfigUpdateInput {
  webAccessEnabled?: boolean;
  provider?: string;
  searxngBaseUrl?: string;
  degoogUrl?: string;
  crawl4aiBaseUrl?: string;
  firecrawlBaseUrl?: string;
  proxy?: string;
  allowHttpBaseUrls?: boolean;
  trustEnvProxy?: boolean;
  allowRemoteHostedProviders?: boolean;
  apiKeys?: Record<string, string>;
  clearApiKeys?: string[];
  extraConfig?: Record<string, unknown>;
}

function isSecretKeyName(key: string): boolean {
  return KNOWN_SECRET_KEY_SET.has(key) || /(?:ApiKey|ApiToken|Secret|Token)$/i.test(key);
}

function maskSecret(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}••••`;
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Resolve the `web-search.json` file path following `pi-web-access`'s exact
 * lookup order (`PI_CODING_AGENT_DIR` -> `XDG_CONFIG_HOME/pi` -> `~/.pi/agent`).
 */
export function resolveWebSearchConfigPath(overridePath?: string): string {
  if (overridePath?.trim()) return overridePath.trim();
  const explicitDir = process.env["PI_CODING_AGENT_DIR"]?.trim();
  if (explicitDir) return join(explicitDir, "web-search.json");

  const xdgConfigHome = process.env["XDG_CONFIG_HOME"]?.trim();
  if (xdgConfigHome) {
    const xdgDir = join(xdgConfigHome, "pi");
    if (existsSync(join(xdgDir, "web-search.json"))) return join(xdgDir, "web-search.json");
    const legacyDir = join(homedir(), ".pi");
    if (existsSync(join(legacyDir, "web-search.json"))) return join(legacyDir, "web-search.json");
    return join(xdgDir, "web-search.json");
  }

  const agentDir = join(homedir(), ".pi", "agent");
  if (existsSync(join(agentDir, "web-search.json"))) return join(agentDir, "web-search.json");
  const legacyDir = join(homedir(), ".pi");
  if (existsSync(join(legacyDir, "web-search.json"))) return join(legacyDir, "web-search.json");
  return join(agentDir, "web-search.json");
}

function readRawConfigObject(configPath: string): {
  exists: boolean;
  raw: Record<string, unknown>;
} {
  if (!existsSync(configPath)) {
    return { exists: false, raw: {} };
  }
  const text = readFileSync(configPath, "utf-8").trim();
  if (!text) {
    return { exists: true, raw: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`解析 ${configPath} 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${configPath} 格式无效：根节点必须是 JSON 对象`);
  }
  return { exists: true, raw: { ...(parsed as Record<string, unknown>) } };
}

function strOrEmpty(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

/**
 * Load a redacted, UI-safe view of `web-search.json` along with environment key detection.
 */
export function loadWebAccessConfigView(options?: {
  configPath?: string;
  webAccessEnabled?: boolean;
}): WebAccessConfigView {
  const configPath = resolveWebSearchConfigPath(options?.configPath);
  const { exists, raw } = readRawConfigObject(configPath);

  const apiKeys: WebAccessSecretKeyStatus[] = WEB_ACCESS_SECRET_CATALOG.map((meta) => {
    const saved = strOrEmpty(raw[meta.key]);
    const envVal = strOrEmpty(process.env[meta.envVar]);
    return {
      key: meta.key,
      label: meta.label,
      envVar: meta.envVar,
      placeholder: meta.placeholder,
      hasSavedKey: saved.length > 0,
      ...(saved.length > 0 ? { maskedKey: maskSecret(saved) } : {}),
      hasEnvKey: envVal.length > 0,
    };
  });

  const ssrfObj =
    raw["ssrf"] && typeof raw["ssrf"] === "object" && !Array.isArray(raw["ssrf"])
      ? { ...(raw["ssrf"] as Record<string, unknown>) }
      : undefined;
  const trustEnvProxy = Boolean(ssrfObj && ssrfObj["trustEnvProxy"] === true);

  const fetchRoutingObj =
    raw["fetchRouting"] &&
    typeof raw["fetchRouting"] === "object" &&
    !Array.isArray(raw["fetchRouting"])
      ? { ...(raw["fetchRouting"] as Record<string, unknown>) }
      : undefined;
  const allowRemoteHostedProviders = Boolean(
    fetchRoutingObj && fetchRoutingObj["allowRemoteHostedProviders"] === true,
  );

  const extraConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (STRUCTURED_NON_SECRET_KEYS.has(key) || isSecretKeyName(key)) {
      continue;
    }
    if (key === "ssrf" && ssrfObj) {
      const restSsrf = { ...ssrfObj };
      delete restSsrf["trustEnvProxy"];
      if (Object.keys(restSsrf).length > 0) {
        extraConfig["ssrf"] = restSsrf;
      }
      continue;
    }
    if (key === "fetchRouting" && fetchRoutingObj) {
      const restFetchRouting = { ...fetchRoutingObj };
      delete restFetchRouting["allowRemoteHostedProviders"];
      if (Object.keys(restFetchRouting).length > 0) {
        extraConfig["fetchRouting"] = restFetchRouting;
      }
      continue;
    }
    extraConfig[key] = value;
  }

  return {
    configPath,
    exists,
    webAccessEnabled: options?.webAccessEnabled ?? true,
    provider: strOrEmpty(raw["provider"]),
    searxngBaseUrl: strOrEmpty(raw["searxngBaseUrl"]) || strOrEmpty(raw["searxngUrl"]),
    degoogUrl: strOrEmpty(raw["degoogUrl"]),
    crawl4aiBaseUrl: strOrEmpty(raw["crawl4aiBaseUrl"]),
    firecrawlBaseUrl: strOrEmpty(raw["firecrawlBaseUrl"]),
    proxy: strOrEmpty(raw["proxy"]),
    allowHttpBaseUrls: raw["allowHttpBaseUrls"] === true,
    trustEnvProxy,
    allowRemoteHostedProviders,
    apiKeys,
    extraConfig,
  };
}

function validateOptionalUrl(label: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} 必须是合法的 URL（如 https://... 或 http://...）`);
  }
  if (
    !["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(
      parsed.protocol,
    )
  ) {
    throw new Error(`${label} 协议不受支持: ${parsed.protocol}`);
  }
  return trimmed;
}

/**
 * Update `web-search.json` atomically (`0600`), preserving existing saved API keys
 * unless a new non-empty value is supplied or the key is listed in `clearApiKeys`.
 */
export function saveWebAccessConfig(
  input: WebAccessConfigUpdateInput,
  options?: { configPath?: string; webAccessEnabled?: boolean },
): WebAccessConfigView {
  const configPath = resolveWebSearchConfigPath(options?.configPath);
  const { raw: existing } = readRawConfigObject(configPath);

  if (
    input.extraConfig !== undefined &&
    (!input.extraConfig ||
      typeof input.extraConfig !== "object" ||
      Array.isArray(input.extraConfig))
  ) {
    throw new Error("extraConfig 必须是 JSON 对象");
  }

  // Start from existing secret keys + any extraConfig provided by caller (or existing extra keys).
  const next: Record<string, unknown> = {};

  // Preserve all existing secret keys first.
  for (const [k, v] of Object.entries(existing)) {
    if (isSecretKeyName(k) && typeof v === "string" && v.trim()) {
      next[k] = v.trim();
    }
  }

  // Merge non-secret extraConfig: if caller sent extraConfig, replace extra keys with caller's object;
  // otherwise keep existing extra keys.
  if (input.extraConfig !== undefined) {
    for (const [k, v] of Object.entries(input.extraConfig)) {
      if (STRUCTURED_NON_SECRET_KEYS.has(k)) continue;
      if (isSecretKeyName(k)) {
        if (typeof v === "string" && v.trim() && !v.includes("••••")) {
          next[k] = v.trim();
        }
        continue;
      }
      if (v !== undefined) {
        next[k] = v;
      }
    }
  } else {
    for (const [k, v] of Object.entries(existing)) {
      if (!STRUCTURED_NON_SECRET_KEYS.has(k) && !isSecretKeyName(k)) {
        next[k] = v;
      }
    }
  }

  const applyStringField = (key: string, val: string | undefined): void => {
    const effective = val !== undefined ? val.trim() : strOrEmpty(existing[key]);
    if (effective) {
      next[key] = effective;
    } else {
      delete next[key];
    }
  };

  applyStringField("provider", input.provider);
  applyStringField(
    "searxngBaseUrl",
    input.searxngBaseUrl !== undefined
      ? validateOptionalUrl("SearXNG 地址", input.searxngBaseUrl)
      : strOrEmpty(existing["searxngBaseUrl"]) || strOrEmpty(existing["searxngUrl"]),
  );
  delete next["searxngUrl"];
  applyStringField("degoogUrl", validateOptionalUrl("Degoog 地址", input.degoogUrl));
  applyStringField("crawl4aiBaseUrl", validateOptionalUrl("Crawl4AI 地址", input.crawl4aiBaseUrl));
  applyStringField(
    "firecrawlBaseUrl",
    validateOptionalUrl("Firecrawl 地址", input.firecrawlBaseUrl),
  );
  applyStringField("proxy", validateOptionalUrl("代理地址 (proxy)", input.proxy));

  const allowHttp =
    input.allowHttpBaseUrls !== undefined
      ? input.allowHttpBaseUrls
      : existing["allowHttpBaseUrls"] === true;
  if (allowHttp) {
    next["allowHttpBaseUrls"] = true;
  } else {
    delete next["allowHttpBaseUrls"];
  }

  // Handle ssrf.trustEnvProxy while preserving other ssrf fields (e.g. allowRanges).
  const baseSsrf =
    next["ssrf"] && typeof next["ssrf"] === "object" && !Array.isArray(next["ssrf"])
      ? { ...(next["ssrf"] as Record<string, unknown>) }
      : existing["ssrf"] && typeof existing["ssrf"] === "object" && !Array.isArray(existing["ssrf"])
        ? { ...(existing["ssrf"] as Record<string, unknown>) }
        : {};
  const trustEnvProxy =
    input.trustEnvProxy !== undefined ? input.trustEnvProxy : baseSsrf["trustEnvProxy"] === true;
  if (trustEnvProxy) {
    baseSsrf["trustEnvProxy"] = true;
  } else {
    delete baseSsrf["trustEnvProxy"];
  }
  if (Object.keys(baseSsrf).length > 0) {
    next["ssrf"] = baseSsrf;
  } else {
    delete next["ssrf"];
  }

  // Handle fetchRouting.allowRemoteHostedProviders while preserving other fetchRouting fields (e.g. providers).
  const baseFetchRouting =
    next["fetchRouting"] &&
    typeof next["fetchRouting"] === "object" &&
    !Array.isArray(next["fetchRouting"])
      ? { ...(next["fetchRouting"] as Record<string, unknown>) }
      : existing["fetchRouting"] &&
          typeof existing["fetchRouting"] === "object" &&
          !Array.isArray(existing["fetchRouting"])
        ? { ...(existing["fetchRouting"] as Record<string, unknown>) }
        : {};
  const allowRemoteHostedProviders =
    input.allowRemoteHostedProviders !== undefined
      ? input.allowRemoteHostedProviders
      : baseFetchRouting["allowRemoteHostedProviders"] === true;
  if (allowRemoteHostedProviders) {
    baseFetchRouting["allowRemoteHostedProviders"] = true;
  } else {
    delete baseFetchRouting["allowRemoteHostedProviders"];
  }
  if (Object.keys(baseFetchRouting).length > 0) {
    next["fetchRouting"] = baseFetchRouting;
  } else {
    delete next["fetchRouting"];
  }

  // Clear explicitly requested secret keys.
  for (const key of input.clearApiKeys ?? []) {
    if (isSecretKeyName(key)) {
      delete next[key];
    }
  }

  // Apply newly provided non-empty secret keys (ignore masked placeholders).
  if (input.apiKeys && typeof input.apiKeys === "object") {
    for (const [key, val] of Object.entries(input.apiKeys)) {
      if (!isSecretKeyName(key) || typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed || trimmed.includes("••••")) continue;
      next[key] = trimmed;
    }
  }

  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Ignore chmod errors on platforms without POSIX permissions.
  }

  return loadWebAccessConfigView({
    configPath,
    webAccessEnabled: input.webAccessEnabled ?? options?.webAccessEnabled ?? true,
  });
}

/**
 * Snapshot `web-search.json` into a portable `WebAccessConfigUpdateInput` object
 * suitable for `suisei-config/v1` export (`includeSecrets=false` masks keys).
 */
export function exportWebAccessConfig(options?: {
  configPath?: string;
  includeSecrets?: boolean;
  webAccessEnabled?: boolean;
}): WebAccessConfigUpdateInput {
  const configPath = resolveWebSearchConfigPath(options?.configPath);
  const includeSecrets = options?.includeSecrets ?? true;
  const { raw } = readRawConfigObject(configPath);

  const apiKeys: Record<string, string> = {};
  const extraConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (STRUCTURED_NON_SECRET_KEYS.has(key)) continue;
    if (isSecretKeyName(key)) {
      if (typeof value === "string" && value.trim()) {
        apiKeys[key] = includeSecrets ? value.trim() : maskSecret(value);
      }
      continue;
    }
    if (key === "ssrf" && value && typeof value === "object" && !Array.isArray(value)) {
      const rest = { ...(value as Record<string, unknown>) };
      delete rest["trustEnvProxy"];
      if (Object.keys(rest).length > 0) extraConfig["ssrf"] = rest;
      continue;
    }
    if (key === "fetchRouting" && value && typeof value === "object" && !Array.isArray(value)) {
      const rest = { ...(value as Record<string, unknown>) };
      delete rest["allowRemoteHostedProviders"];
      if (Object.keys(rest).length > 0) extraConfig["fetchRouting"] = rest;
      continue;
    }
    if (value !== undefined) {
      extraConfig[key] = value;
    }
  }

  const ssrfObj =
    raw["ssrf"] && typeof raw["ssrf"] === "object" && !Array.isArray(raw["ssrf"])
      ? (raw["ssrf"] as Record<string, unknown>)
      : undefined;
  const fetchRoutingObj =
    raw["fetchRouting"] &&
    typeof raw["fetchRouting"] === "object" &&
    !Array.isArray(raw["fetchRouting"])
      ? (raw["fetchRouting"] as Record<string, unknown>)
      : undefined;

  const provider = strOrEmpty(raw["provider"]);
  const searxngBaseUrl = strOrEmpty(raw["searxngBaseUrl"]) || strOrEmpty(raw["searxngUrl"]);
  const degoogUrl = strOrEmpty(raw["degoogUrl"]);
  const crawl4aiBaseUrl = strOrEmpty(raw["crawl4aiBaseUrl"]);
  const firecrawlBaseUrl = strOrEmpty(raw["firecrawlBaseUrl"]);
  const proxy = strOrEmpty(raw["proxy"]);
  const allowHttpBaseUrls = raw["allowHttpBaseUrls"] === true;
  const trustEnvProxy = Boolean(ssrfObj && ssrfObj["trustEnvProxy"] === true);
  const allowRemoteHostedProviders = Boolean(
    fetchRoutingObj && fetchRoutingObj["allowRemoteHostedProviders"] === true,
  );

  return {
    ...(options?.webAccessEnabled !== undefined
      ? { webAccessEnabled: options.webAccessEnabled }
      : {}),
    ...(provider ? { provider } : {}),
    ...(searxngBaseUrl ? { searxngBaseUrl } : {}),
    ...(degoogUrl ? { degoogUrl } : {}),
    ...(crawl4aiBaseUrl ? { crawl4aiBaseUrl } : {}),
    ...(firecrawlBaseUrl ? { firecrawlBaseUrl } : {}),
    ...(proxy ? { proxy } : {}),
    ...(allowHttpBaseUrls ? { allowHttpBaseUrls } : {}),
    ...(trustEnvProxy ? { trustEnvProxy } : {}),
    ...(allowRemoteHostedProviders ? { allowRemoteHostedProviders } : {}),
    ...(Object.keys(apiKeys).length > 0 ? { apiKeys } : {}),
    ...(Object.keys(extraConfig).length > 0 ? { extraConfig } : {}),
  };
}

/**
 * Normalize and apply an imported web-access configuration object (accepting either
 * `WebAccessConfigUpdateInput` or raw `web-search.json` keys).
 */
export function importWebAccessConfig(
  rawInput: unknown,
  options?: { configPath?: string; webAccessEnabled?: boolean },
): WebAccessConfigView {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw new Error("webAccess 配置必须是 JSON 对象");
  }
  const obj = rawInput as Record<string, unknown>;
  const apiKeys: Record<string, string> = {};
  if (obj["apiKeys"] !== undefined) {
    if (!obj["apiKeys"] || typeof obj["apiKeys"] !== "object" || Array.isArray(obj["apiKeys"])) {
      throw new Error("webAccess.apiKeys 必须是 JSON 对象");
    }
    for (const [k, v] of Object.entries(obj["apiKeys"] as Record<string, unknown>)) {
      if (typeof v === "string") apiKeys[k] = v;
    }
  }

  const ssrfObj =
    obj["ssrf"] && typeof obj["ssrf"] === "object" && !Array.isArray(obj["ssrf"])
      ? (obj["ssrf"] as Record<string, unknown>)
      : undefined;
  const fetchRoutingObj =
    obj["fetchRouting"] &&
    typeof obj["fetchRouting"] === "object" &&
    !Array.isArray(obj["fetchRouting"])
      ? (obj["fetchRouting"] as Record<string, unknown>)
      : undefined;

  const extraConfig: Record<string, unknown> =
    obj["extraConfig"] && typeof obj["extraConfig"] === "object" && !Array.isArray(obj["extraConfig"])
      ? { ...(obj["extraConfig"] as Record<string, unknown>) }
      : {};

  const handledKeys = new Set([
    ...STRUCTURED_NON_SECRET_KEYS,
    "webAccessEnabled",
    "trustEnvProxy",
    "allowRemoteHostedProviders",
    "apiKeys",
    "clearApiKeys",
    "extraConfig",
    "ssrf",
    "fetchRouting",
  ]);
  for (const [k, v] of Object.entries(obj)) {
    if (handledKeys.has(k)) continue;
    if (isSecretKeyName(k)) {
      if (typeof v === "string") apiKeys[k] = v;
      continue;
    }
    if (v !== undefined) extraConfig[k] = v;
  }
  if (ssrfObj) {
    const rest = { ...ssrfObj };
    delete rest["trustEnvProxy"];
    if (Object.keys(rest).length > 0) extraConfig["ssrf"] = rest;
  }
  if (fetchRoutingObj) {
    const rest = { ...fetchRoutingObj };
    delete rest["allowRemoteHostedProviders"];
    if (Object.keys(rest).length > 0) extraConfig["fetchRouting"] = rest;
  }

  const strField = (k: string): string | undefined =>
    typeof obj[k] === "string" ? (obj[k] as string) : undefined;
  const boolField = (k: string): boolean | undefined =>
    typeof obj[k] === "boolean" ? (obj[k] as boolean) : undefined;

  const update: WebAccessConfigUpdateInput = {
    ...(boolField("webAccessEnabled") !== undefined
      ? { webAccessEnabled: boolField("webAccessEnabled") }
      : {}),
    ...(strField("provider") !== undefined ? { provider: strField("provider") } : {}),
    ...((strField("searxngBaseUrl") ?? strField("searxngUrl")) !== undefined
      ? { searxngBaseUrl: strField("searxngBaseUrl") ?? strField("searxngUrl") }
      : {}),
    ...(strField("degoogUrl") !== undefined ? { degoogUrl: strField("degoogUrl") } : {}),
    ...(strField("crawl4aiBaseUrl") !== undefined
      ? { crawl4aiBaseUrl: strField("crawl4aiBaseUrl") }
      : {}),
    ...(strField("firecrawlBaseUrl") !== undefined
      ? { firecrawlBaseUrl: strField("firecrawlBaseUrl") }
      : {}),
    ...(strField("proxy") !== undefined ? { proxy: strField("proxy") } : {}),
    ...(boolField("allowHttpBaseUrls") !== undefined
      ? { allowHttpBaseUrls: boolField("allowHttpBaseUrls") }
      : {}),
    ...(typeof (obj["trustEnvProxy"] ?? ssrfObj?.["trustEnvProxy"]) === "boolean"
      ? { trustEnvProxy: (obj["trustEnvProxy"] ?? ssrfObj?.["trustEnvProxy"]) as boolean }
      : {}),
    ...(typeof (
      obj["allowRemoteHostedProviders"] ?? fetchRoutingObj?.["allowRemoteHostedProviders"]
    ) === "boolean"
      ? {
          allowRemoteHostedProviders: (obj["allowRemoteHostedProviders"] ??
            fetchRoutingObj?.["allowRemoteHostedProviders"]) as boolean,
        }
      : {}),
    ...(Object.keys(apiKeys).length > 0 ? { apiKeys } : {}),
    ...(Array.isArray(obj["clearApiKeys"])
      ? { clearApiKeys: obj["clearApiKeys"].filter((v): v is string => typeof v === "string") }
      : {}),
    ...(Object.keys(extraConfig).length > 0 ? { extraConfig } : {}),
  };

  return saveWebAccessConfig(update, options);
}
