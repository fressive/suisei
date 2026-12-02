import type { AssetComponent, AssetMeta } from "../types.ts";

export const ASSET_FINGERPRINT_FIELDS = ["product", "version", "banner"] as const;
export type AssetFingerprintField = (typeof ASSET_FINGERPRINT_FIELDS)[number];

export interface AssetFingerprintInput {
  product?: string | null;
  version?: string | null;
  banner?: string | null;
  components?: readonly AssetComponent[] | null;
}

export interface SanitizeFactAssetDetailsInput extends AssetFingerprintInput {
  assetName?: string;
  assetKind?: string;
  existingMeta?: AssetMeta;
  factPath?: string;
  factContent?: string;
}

const REVERSE_PROXY_PRODUCT_RE = /^(?:nginx|openresty|envoy|caddy|haproxy|traefik)$/i;
const OUTER_PROXY_CONTEXT_RE =
  /(?:outer\s+reverse\s+proxy|reverse\s+proxy|proxy_layer|外层反代|外层代理|反向代理|did not identify (?:a )?backend|未识别[^。\n]{0,20}后端)/i;
const BACKEND_DATASTORE_RE =
  /^(?:postgresql|postgres|mysql|mariadb|sqlite|sqlite3|mssql|microsoft sql server|sql server|oracle|mongodb|mongo|redis|memcached|elasticsearch|rabbitmq|kafka|clickhouse|cockroachdb|neo4j)$/i;
const GENERIC_SITE_PRODUCT_RE =
  /\s+(?:portal|console|dashboard|website|webapp|web\s+app|platform|ui)$/i;
const TRANSIENT_ERROR_BANNER_RE =
  /^(?:(?:json\s+)?(?:400|401|403|404|405|407|408|413|414|415|429|500|502|503|504)\b[^\n]{0,60}|bad\s+request|unauthorized|forbidden|not\s+found|method\s+not\s+allowed|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|json\s+route-not-found\s+response)$/i;
const HTTP_PORT_SET = new Set([80, 443, 3000, 5000, 8000, 8008, 8080, 8081, 8443, 8888, 9000, 9090]);
const DB_PORT_SET = new Set([1433, 1521, 3306, 5432, 6379, 9042, 9200, 11211, 27017]);

function extractAssetPort(assetName: string | undefined): number | undefined {
  if (!assetName) return undefined;
  const trimmed = assetName.trim();
  const urlMatch = /^https?:\/\/[^/:?#]+(?::(\d+))?/i.exec(trimmed);
  if (urlMatch) {
    if (urlMatch[1]) return Number(urlMatch[1]);
    return trimmed.toLowerCase().startsWith("https://") ? 443 : 80;
  }
  const hostPortMatch = /:(\d{1,5})$/.exec(trimmed);
  if (!hostPortMatch?.[1]) return undefined;
  const port = Number(hostPortMatch[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function isHttpAssetEndpoint(assetName: string | undefined, assetKind: string | undefined): boolean {
  if (assetKind === "url") return true;
  if (assetName && /^https?:\/\//i.test(assetName.trim())) return true;
  const port = extractAssetPort(assetName);
  return port !== undefined && HTTP_PORT_SET.has(port);
}

const CACHE_OR_QUEUE_RE = /^(?:redis|memcached|rabbitmq|kafka)$/i;

function inferComponentRole(name: string, fallbackRole?: string): string | undefined {
  if (fallbackRole?.trim()) return fallbackRole.trim();
  if (REVERSE_PROXY_PRODUCT_RE.test(name)) return "reverse-proxy";
  if (CACHE_OR_QUEUE_RE.test(name)) return /^(?:redis|memcached)$/i.test(name) ? "cache" : "queue";
  if (BACKEND_DATASTORE_RE.test(name)) return "database";
  return undefined;
}

/**
 * Normalize an arbitrary component list into clean, deduplicated `AssetComponent` entries,
 * rejecting generic site-title noise (e.g. "SENTINEL portal").
 */
export function normalizeAssetComponents(raw: unknown): AssetComponent[] {
  if (!Array.isArray(raw)) return [];
  const merged: AssetComponent[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawName = typeof obj["name"] === "string" ? obj["name"].trim() : "";
    if (!rawName) continue;
    const rawVersion = typeof obj["version"] === "string" ? obj["version"].trim() : "";
    if (!rawVersion && GENERIC_SITE_PRODUCT_RE.test(rawName)) continue;
    const rawRole = typeof obj["role"] === "string" ? obj["role"].trim() : "";
    const role = inferComponentRole(rawName, rawRole);
    mergeOneComponent(merged, {
      name: rawName,
      ...(rawVersion ? { version: rawVersion } : {}),
      ...(role ? { role } : {}),
    });
  }
  return merged;
}

function mergeOneComponent(list: AssetComponent[], next: AssetComponent): void {
  const nameKey = next.name.toLowerCase();
  const roleKey = (next.role ?? "").toLowerCase();
  const existing = list.find(
    (c) =>
      c.name.toLowerCase() === nameKey &&
      (!c.role || !roleKey || c.role.toLowerCase() === roleKey),
  );
  if (existing) {
    if (next.version && !existing.version) existing.version = next.version;
    else if (next.version && existing.version && next.version !== existing.version) {
      existing.version = next.version;
    }
    if (next.role && !existing.role) existing.role = next.role;
    return;
  }
  list.push({ ...next });
}

/** Merge incoming normalized components onto an existing component list cleanly. */
export function mergeAssetComponents(
  existing: readonly AssetComponent[] | undefined,
  incoming: readonly AssetComponent[] | undefined,
): AssetComponent[] {
  const out = normalizeAssetComponents(existing ?? []);
  for (const item of normalizeAssetComponents(incoming ?? [])) {
    mergeOneComponent(out, item);
  }
  return out;
}

/** Format a single component cleanly for prompt / text display (e.g. `nginx (reverse-proxy)`). */
export function formatAssetComponent(comp: AssetComponent): string {
  const head = comp.version ? `${comp.name} ${comp.version}` : comp.name;
  return comp.role ? `${head} (${comp.role})` : head;
}

/**
 * Extract compact display summaries for programmatically enriched asset metadata
 * (`open_ports`, `discovered_urls`, and `verified_cves`) so prompts, tools, and UI
 * stay consistent without duplicating parsing logic.
 */
export function summarizeAssetEnrichmentMeta(meta: AssetMeta | undefined): {
  ports: string[];
  urls: string[];
  verifiedCves: string[];
} {
  if (!meta) return { ports: [], urls: [], verifiedCves: [] };

  const ports: string[] = [];
  if (Array.isArray(meta["open_ports"])) {
    for (const entry of meta["open_ports"]) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const port = typeof rec["port"] === "number" ? rec["port"] : Number(rec["port"]);
      if (!Number.isFinite(port) || port <= 0) continue;
      const svc = typeof rec["service"] === "string" && rec["service"].trim() ? rec["service"].trim() : "tcp";
      const prod = typeof rec["product"] === "string" && rec["product"].trim() ? rec["product"].trim() : "";
      const ver = typeof rec["version"] === "string" && rec["version"].trim() ? rec["version"].trim() : "";
      const label = prod ? `${port}/${svc} (${ver ? `${prod} ${ver}` : prod})` : `${port}/${svc}`;
      if (!ports.includes(label)) ports.push(label);
    }
  }

  const urls: string[] = [];
  if (Array.isArray(meta["discovered_urls"])) {
    for (const item of meta["discovered_urls"]) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed && !urls.includes(trimmed)) urls.push(trimmed);
    }
  }

  const verifiedCves: string[] = [];
  if (Array.isArray(meta["verified_cves"])) {
    for (const entry of meta["verified_cves"]) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const cveId = typeof rec["cveId"] === "string" ? rec["cveId"].trim() : "";
      const tplId = typeof rec["templateId"] === "string" ? rec["templateId"].trim() : "";
      const sev = typeof rec["severity"] === "string" ? rec["severity"].trim().toUpperCase() : "";
      const id = cveId || tplId;
      if (!id) continue;
      const label = sev && sev !== "INFO" ? `${id} (${sev})` : id;
      if (!verifiedCves.includes(label)) verifiedCves.push(label);
    }
  }

  return { ports, urls, verifiedCves };
}

/** Check whether an AssetMeta already holds any non-proxy identified product/component. */
export function hasIdentifiedBackendAssetMeta(meta: AssetMeta | undefined): boolean {
  if (!meta || meta["container_status"] === "stopped") return false;
  if (typeof meta["product"] === "string" && meta["product"].trim().length > 0) return true;
  const comps = normalizeAssetComponents(meta["components"]);
  return comps.some(
    (c) =>
      c.role !== "reverse-proxy" &&
      (Boolean(c.version) ||
        c.role === "web-framework" ||
        c.role === "application" ||
        c.role === "cms" ||
        c.role === "database"),
  );
}

/**
 * Filter out non-conforming asset fingerprint updates coming from `record_fact`
 * calls so negative/edge-block findings, unversioned outer reverse proxies,
 * site-title noise, and indirect backend datastores (e.g. PostgreSQL found via
 * SQLi on `:80`) do not pollute the target Asset's primary `product`/`banner`,
 * while automatically preserving multi-layer `reverse-proxy` / `database` items
 * under `components`.
 */
export function sanitizeFactAssetDetails(input: SanitizeFactAssetDetailsInput): {
  product?: string;
  version?: string;
  banner?: string;
  components?: AssetComponent[];
} {
  const pathLower = (input.factPath ?? "").trim().toLowerCase();
  if (
    pathLower.startsWith("negative/") ||
    pathLower.startsWith("blocked/") ||
    pathLower.startsWith("infra/")
  ) {
    return {};
  }

  const out: {
    product?: string;
    version?: string;
    banner?: string;
    components?: AssetComponent[];
  } = {};
  const components = normalizeAssetComponents(input.components ?? []);
  const rawProduct = typeof input.product === "string" ? input.product.trim() : "";
  const rawVersion = typeof input.version === "string" ? input.version.trim() : "";
  const rawBanner = typeof input.banner === "string" ? normalizeAssetBanner(input.banner) : "";
  const existingProduct =
    typeof input.existingMeta?.["product"] === "string"
      ? input.existingMeta["product"].trim()
      : "";
  const existingVersion =
    typeof input.existingMeta?.["version"] === "string"
      ? input.existingMeta["version"].trim()
      : "";
  const existingBanner =
    typeof input.existingMeta?.["banner"] === "string"
      ? normalizeAssetBanner(input.existingMeta["banner"])
      : "";

  if (rawBanner && !TRANSIENT_ERROR_BANNER_RE.test(rawBanner)) {
    out.banner = rawBanner;
  }

  let acceptProduct = Boolean(rawProduct);
  if (rawProduct) {
    if (REVERSE_PROXY_PRODUCT_RE.test(rawProduct)) {
      const hasEffectiveVersion = Boolean(rawVersion || (existingProduct === rawProduct && existingVersion));
      const describesOuterProxy = Boolean(input.factContent && OUTER_PROXY_CONTEXT_RE.test(input.factContent));
      const existingIsNonProxy =
        Boolean(existingProduct) && !REVERSE_PROXY_PRODUCT_RE.test(existingProduct);
      if (!hasEffectiveVersion || describesOuterProxy || existingIsNonProxy) {
        acceptProduct = false;
        mergeOneComponent(components, {
          name: rawProduct,
          ...(rawVersion ? { version: rawVersion } : {}),
          role: "reverse-proxy",
        });
      }
    }

    if (acceptProduct && BACKEND_DATASTORE_RE.test(rawProduct)) {
      const port = extractAssetPort(input.assetName);
      const isHttp = isHttpAssetEndpoint(input.assetName, input.assetKind);
      const hasNonErrorTitleBanner =
        Boolean(existingBanner || out.banner) && port !== undefined && !DB_PORT_SET.has(port);
      if (isHttp || hasNonErrorTitleBanner || pathLower === "recon/db" || pathLower.startsWith("recon/db/")) {
        acceptProduct = false;
        mergeOneComponent(components, {
          name: rawProduct,
          ...(rawVersion ? { version: rawVersion } : {}),
          role: inferComponentRole(rawProduct) ?? "database",
        });
      }
    }

    if (acceptProduct && !rawVersion && GENERIC_SITE_PRODUCT_RE.test(rawProduct)) {
      acceptProduct = false;
    }
  }

  if (acceptProduct) {
    out.product = rawProduct;
    if (rawVersion) {
      out.version = rawVersion;
    }
  } else if (rawVersion && !rawProduct && existingProduct) {
    out.version = rawVersion;
  }

  if (components.length > 0) {
    out.components = components;
  }

  return out;
}

const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (raw, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&(?:apos|#39);/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * Extract and normalize the `<title>` text from an HTML snippet or document.
 *
 * Returns `undefined` when no `<title>` element is present, or the normalized
 * single-line title text when matched.
 */
export function extractHttpTitle(html: string): string | undefined {
  const match = HTML_TITLE_RE.exec(html);
  if (!match || match[1] === undefined) return undefined;
  return decodeHtmlEntities(match[1]).replace(/\s+/g, " ").trim();
}

/**
 * Normalize an asset's banner string into a clean single-line value.
 *
 * When given an HTML document or `<title>...</title>` fragment for an HTTP
 * service, extracts the `<title>` text automatically; otherwise collapses
 * whitespace and trims.
 */
export function normalizeAssetBanner(raw: string): string {
  const title = extractHttpTitle(raw);
  if (title !== undefined) {
    return title;
  }
  return raw.replace(/\s+/g, " ").trim();
}

function normalizeAssetField(field: AssetFingerprintField, raw: string): string {
  return field === "banner" ? normalizeAssetBanner(raw) : raw.trim();
}

/**
 * Normalize fingerprint fields (`product`, `version`, `banner`, `components`) from either
 * `meta` or explicit top-level patch parameters, marking cleared fields in `unset`.
 */
export function normalizeAssetMetaPatch(
  meta: AssetMeta | undefined,
  extra: AssetFingerprintInput,
): { values: AssetMeta; unset: Array<AssetFingerprintField | "components"> } {
  const values: AssetMeta = meta ? { ...meta } : {};
  const unset: Array<AssetFingerprintField | "components"> = [];

  for (const field of ASSET_FINGERPRINT_FIELDS) {
    const extraVal = extra[field];
    const raw = extraVal !== undefined ? extraVal : values[field];
    if (extraVal === null) {
      delete values[field];
      unset.push(field);
    } else if (typeof raw === "string") {
      const normalized = normalizeAssetField(field, raw);
      if (!normalized) {
        delete values[field];
        unset.push(field);
      } else {
        values[field] = normalized;
      }
    } else if (values[field] === null) {
      delete values[field];
      unset.push(field);
    }
  }

  const extraComps = extra.components;
  if (extraComps === null) {
    delete values["components"];
    unset.push("components");
  } else if (extraComps !== undefined) {
    const normalized = normalizeAssetComponents(extraComps);
    if (normalized.length === 0) {
      delete values["components"];
      unset.push("components");
    } else {
      values["components"] = normalized;
    }
  } else if (values["components"] === null) {
    delete values["components"];
    unset.push("components");
  } else if (values["components"] !== undefined) {
    const normalized = normalizeAssetComponents(values["components"]);
    if (normalized.length === 0) {
      delete values["components"];
      unset.push("components");
    } else {
      values["components"] = normalized;
    }
  }

  return { values, unset };
}

/** Merge a normalized metadata patch onto an existing AssetMeta object. */
export function applyMergedAssetMeta(
  base: AssetMeta,
  patch: { values: AssetMeta; unset: Array<AssetFingerprintField | "components"> },
): AssetMeta {
  const next: AssetMeta = { ...base, ...patch.values };
  for (const field of patch.unset) {
    delete next[field];
  }
  return next;
}
