import { execFile } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { newId, now } from "../ids.ts";
import { isBinaryCategory } from "../orchestrator/category.ts";
import { isWeakOrPlaceholderVersion } from "../orchestrator/asset-intel-sync.ts";
import { createVollectionTool } from "./vollection-tool.ts";
import type { VollectionLookupMode } from "../types.ts";
import type {
  IntelAssetLookupResult,
  IntelVulnerabilityHit,
  VulnerabilityIntelPlugin,
} from "./types.ts";

export interface VollectionVersionRange {
  version?: string | null;
  lessThan?: string | null;
  lessThanOrEqual?: string | null;
  less_than?: string | null;
  less_than_or_equal?: string | null;
  status?: string | null;
}

export interface VollectionProductInfo {
  vendor: string;
  product: string;
  versions: VollectionVersionRange[];
}

export interface VollectionVulnerabilityItem {
  cveId: string;
  year: number | null;
  title: string;
  description: string;
  cvssScore: number | null;
  severity: string | null;
  products: VollectionProductInfo[];
  pocRepo: string | null;
  pocUrl: string | null;
  packagePath: string | null;
  status?: string;
  source: "offline" | "online";
  references?: string[];
}

export interface VollectionSearchInput {
  query: string;
  version?: string;
  minCvss?: number;
  year?: number;
  onlyCollected?: boolean;
  limit?: number;
  mode?: VollectionLookupMode;
}

export interface VollectionSearchResult {
  query: string;
  version?: string;
  modeUsed: "offline" | "online";
  fallbackAttempted?: boolean;
  items: VollectionVulnerabilityItem[];
  totalHint?: number;
}

export interface VollectionBundleMeta {
  downloadedAt: string;
  sourceBaseUrl: string;
  year: number | null;
  bundleBytes: number;
  totalVulnerabilities: number | null;
  years: number[];
}

export interface VollectionOfflineBundleStatus {
  installed: boolean;
  dir: string;
  hasDb: boolean;
  hasJson: boolean;
  hasSearchScript: boolean;
  hasUpstreamSkill: boolean;
  totalVulnerabilities: number | null;
  years: number[];
  bundleBytes: number | null;
  downloadedAt: string | null;
  sourceBaseUrl: string | null;
  yearFilter: number | null;
}

export interface VollectionDownloadStatus {
  state: "idle" | "downloading" | "extracting" | "ready" | "error";
  phaseLabel: string;
  year: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface VollectionOnlineStats {
  ok: boolean;
  baseUrl: string;
  running?: boolean;
  totalIndexed?: number;
  collected?: number;
  extractedFromCollection?: number;
  totalPackageBytes?: number;
  error?: string;
}

export interface VollectionStatus {
  enabled: boolean;
  baseUrl: string;
  mode: VollectionLookupMode;
  effectiveActive: boolean;
  bundle: VollectionOfflineBundleStatus;
  download: VollectionDownloadStatus;
  skill: {
    name: string;
    path: string;
    active: boolean;
  };
  onlineStats?: VollectionOnlineStats;
}

export interface VollectionServiceOptions {
  dataRoot: string;
  getConfig: () => { baseUrl: string; mode: VollectionLookupMode; enabled?: boolean };
  /** Optional read-only prebuilt offline bundle root (e.g. baked into container image). */
  bundledDir?: string;
  /** Override HTTP fetch (used in tests). */
  fetchFn?: typeof fetch;
  /** Override Python binary (defaults to python3). */
  pythonBin?: string;
  /** Override unzip binary (defaults to unzip). */
  unzipBin?: string;
  /** Optional OSV.dev-compatible HTTP query endpoint for package advisory fallback. */
  osvApiUrl?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface VollectionOsvAdvisory {
  id: string;
  cveId?: string;
  severity?: string;
  summary: string;
  references: string[];
}

const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;

const OSV_PACKAGE_ALIASES: Record<string, string> = {
  "next.js": "next",
  nextjs: "next",
  "react-server-dom": "react-server-dom-webpack",
};

/**
 * Package-registry slugs that are safe to query on OSV by name alone. Anything
 * else (WordPress plugin display names, distro packages, multi-word products)
 * must NOT be sent to OSV: its full-text search happily returns unrelated
 * distro advisories (`HT Mega for Elementor` -> `HT` -> `UBUNTU-CVE-2016-4488`
 * / libiberty). Only compact, registry-shaped single tokens are accepted.
 */
function resolveOsvPackageCandidates(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  const candidates: string[] = [];
  const alias = OSV_PACKAGE_ALIASES[trimmed];
  if (alias) {
    candidates.push(alias);
  }
  const isRegistrySlug =
    /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(trimmed) ||
    /^[a-z0-9][a-z0-9._-]{2,}$/.test(trimmed);
  if (
    isRegistrySlug &&
    !GENERIC_QUERY_STOP_TOKENS.has(trimmed) &&
    !VERSION_LIKE_TOKEN_RE.test(trimmed) &&
    !CVE_ID_RE.test(trimmed)
  ) {
    candidates.push(trimmed);
  }
  return [...new Set(candidates)].slice(0, 2);
}

function scoreOsvAdvisory(v: { severity?: string; summary: string; aliases: string[] }): number {
  const sevMap: Record<string, number> = {
    CRITICAL: 400,
    HIGH: 300,
    MODERATE: 200,
    MEDIUM: 200,
    LOW: 100,
  };
  let score = sevMap[(v.severity ?? "").toUpperCase()] ?? 50;
  const text = v.summary.toLowerCase();
  if (/(remote code execution|arbitrary code|\brce\b|command execution)/.test(text)) score += 90;
  if (/(arbitrary file|path traversal|directory traversal|file read|lfi)/.test(text)) score += 60;
  if (/(auth|authentication|authorization|acl|bypass|unauthenticated)/.test(text)) score += 45;
  if (/(ssrf|server-side request forgery|deserialization|prototype pollution)/.test(text)) {
    score += 40;
  }
  if (v.aliases.some((a) => CVE_ID_RE.test(a))) score += 10;
  return score;
}

function execFileAsync(
  command: string,
  args: string[],
  options?: { timeoutMs?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: options?.timeoutMs ?? 60_000,
        maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          rejectPromise(new Error(`${command} failed: ${detail}`));
          return;
        }
        resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function parseVersionTokens(raw: string): Array<[0, number] | [1, string]> | null {
  const cleaned = raw.trim().replace(/^[vV]+/, "");
  if (!cleaned) return null;
  const matches = cleaned.match(/\d+|[a-zA-Z]+/g);
  if (!matches || matches.length === 0) return null;
  return matches.map((tok) =>
    /^\d+$/.test(tok) ? ([0, Number(tok)] as [0, number]) : ([1, tok.toLowerCase()] as [1, string]),
  );
}

function compareVersions(a: string, b: string): number | null {
  const pa = parseVersionTokens(a);
  const pb = parseVersionTokens(b);
  if (!pa || !pb) return null;
  const maxLen = Math.max(pa.length, pb.length);
  for (let i = 0; i < maxLen; i++) {
    const ta = pa[i] ?? ([0, 0] as [0, number]);
    const tb = pb[i] ?? ([0, 0] as [0, number]);
    if (ta[0] === tb[0] && ta[1] === tb[1]) continue;
    if (ta[0] !== tb[0]) {
      return ta[0] === 1 ? -1 : 1;
    }
    return ta[1] < tb[1] ? -1 : 1;
  }
  return 0;
}

export function versionRangeMatches(targetVer: string, entry: VollectionVersionRange): boolean {
  const status = String(entry.status ?? "affected").toLowerCase();
  if (status === "unaffected") return false;

  const targetNorm = targetVer.trim().toLowerCase();
  if (!targetNorm) return true;

  const ver = String(entry.version ?? "").trim();
  const lt = String(entry.lessThan ?? entry.less_than ?? "").trim();
  const lte = String(entry.lessThanOrEqual ?? entry.less_than_or_equal ?? "").trim();

  if (lt || lte) {
    if (ver && !new Set(["0", "*", "all", "unspecified", "n/a"]).has(ver.toLowerCase())) {
      const cmpLow = compareVersions(targetVer, ver);
      if (cmpLow !== null && cmpLow < 0) return false;
    }
    if (lt) {
      const cmpHigh = compareVersions(targetVer, lt);
      return cmpHigh !== null && cmpHigh < 0;
    }
    if (lte) {
      if (new Set(["*", "latest", "all"]).has(lte.toLowerCase())) return true;
      const cmpHigh = compareVersions(targetVer, lte);
      return cmpHigh !== null && cmpHigh <= 0;
    }
  }

  if (!ver || new Set(["unspecified", "n/a", "unknown"]).has(ver.toLowerCase())) return false;
  if (ver === "*") return true;
  if (targetNorm === ver.toLowerCase()) return true;
  const cmpEq = compareVersions(targetVer, ver);
  if (cmpEq === 0) return true;
  return ver.toLowerCase().includes(targetNorm);
}

function matchesProductVersion(
  targetVer: string,
  products: readonly VollectionProductInfo[],
  title: string,
  description: string,
): boolean {
  for (const prod of products) {
    for (const ver of prod.versions ?? []) {
      if (versionRangeMatches(targetVer, ver)) return true;
    }
  }
  const escaped = targetVer.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const verRe = new RegExp(`(?<![\\w.])${escaped}(?![\\w.])`, "i");
  return verRe.test(title) || verRe.test(description);
}

const GENERIC_QUERY_STOP_TOKENS = new Set([
  "apache",
  "gnu",
  "eclipse",
  "microsoft",
  "oracle",
  "google",
  "ibm",
  "adobe",
  "linux",
  "redhat",
  "project",
  "framework",
  "server",
  "platform",
  "edition",
  "community",
  "enterprise",
  "open",
  "source",
  "software",
  "cms",
  "web",
  "app",
  "api",
  "plugin",
  "module",
  "sdk",
  "cli",
  "ai",
  "v",
  "ver",
  "version",
  // Generic security/architecture terms that cause unrelated CVE noise when
  // LLMs pass multi-word descriptive phrases to `vollection(action="search")`.
  "components",
  "component",
  "actions",
  "action",
  "flight",
  "rce",
  "cve",
  "poc",
  "exploit",
  "bypass",
  "deserialization",
  "deser",
  "injection",
  "ssrf",
  "lfi",
  "ssti",
  "sqli",
  "xss",
  "csrf",
  "prototype",
  "pollution",
  "overflow",
  "arbitrary",
  "file",
  "read",
  "code",
  "execution",
  "remote",
  "local",
  "auth",
  "authentication",
  "authorization",
  "middleware",
  "payload",
  "handler",
  "endpoint",
  "service",
  "client",
  "core",
  "runtime",
  "engine",
  "unauthenticated",
  "vulnerability",
  "advisory",
  "details",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractQueryTokens(query: string): string[] {
  const parts = query
    .trim()
    .toLowerCase()
    .split(/[\s/\\,;:"'()[\]{}]+/)
    .map((p) => p.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((p) => p.length > 0);
  return [...new Set(parts)];
}

const VERSION_LIKE_TOKEN_RE = /^v?\d+(?:\.\d+)+(?:[-+._][a-z0-9]+)*$/i;

function normalizeProductKey(value: string): string {
  const tail = value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value;
  return tail.toLowerCase().replace(/[._-]+/g, "");
}

/**
 * When a multi-word Vollection query (e.g. `"langgenius dify"`, `"Apache OFBiz"`,
 * `"Gradio 4.12.0"`) returns zero contiguous LIKE matches from upstream SQL/script
 * search, pick up to 2 most specific non-version product tokens (preferring
 * package/product identifiers and avoiding generic vulnerability descriptors)
 * to broaden candidate retrieval.
 */
function pickFallbackSearchQueries(query: string): string[] {
  const tokens = extractQueryTokens(query);
  if (tokens.length < 2) return [];

  const nonVersion = tokens.filter((t) => !VERSION_LIKE_TOKEN_RE.test(t) && !/^\d+$/.test(t));
  const pool = nonVersion.length > 0 ? nonVersion : tokens;

  const isSpecific = (t: string): boolean => !GENERIC_QUERY_STOP_TOKENS.has(t) && !CVE_ID_RE.test(t);
  const packageLike = pool.filter((t) => t.length >= 3 && isSpecific(t) && /[-.]/.test(t));
  const specificReversed = [...pool]
    .reverse()
    .filter((t) => t.length >= 3 && isSpecific(t) && !packageLike.includes(t));
  const mediumReversed = [...pool]
    .reverse()
    .filter(
      (t) =>
        t.length >= 2 &&
        isSpecific(t) &&
        !packageLike.includes(t) &&
        !specificReversed.includes(t),
    );
  const fallbackReversed = [...pool]
    .reverse()
    .filter(
      (t) =>
        t.length >= 2 &&
        !CVE_ID_RE.test(t) &&
        !packageLike.includes(t) &&
        !specificReversed.includes(t) &&
        !mediumReversed.includes(t),
    );

  return [...packageLike, ...specificReversed, ...mediumReversed, ...fallbackReversed].slice(0, 2);
}

function mergeCandidatesByCve(
  primary: readonly VollectionVulnerabilityItem[],
  secondary: readonly VollectionVulnerabilityItem[],
): VollectionVulnerabilityItem[] {
  const merged = new Map<string, VollectionVulnerabilityItem>();
  for (const item of primary) {
    merged.set(item.cveId.toUpperCase(), item);
  }
  for (const item of secondary) {
    const key = item.cveId.toUpperCase();
    if (!merged.has(key)) {
      merged.set(key, item);
    }
  }
  return [...merged.values()];
}

/**
 * Filter mid-word substring noise (e.g. `"dify"` matching `"modify"` in unrelated CVEs)
 * and rank hits so structured product/title/word-boundary matches lead before CVSS sorting.
 */
export function rankAndFilterByQuery(
  items: readonly VollectionVulnerabilityItem[],
  query: string,
): VollectionVulnerabilityItem[] {
  if (items.length === 0) return [];
  const fullQueryLower = query.trim().toLowerCase();
  const fullQueryNorm = normalizeProductKey(fullQueryLower);
  const tokens = extractQueryTokens(query);
  if (tokens.length === 0) return [...items];

  const explicitSpecific = tokens.filter(
    (tok) => !GENERIC_QUERY_STOP_TOKENS.has(tok) && !VERSION_LIKE_TOKEN_RE.test(tok) && !/^\d+$/.test(tok),
  );
  const hasSpecificTokens = explicitSpecific.length > 0;
  const specificSet = new Set(hasSpecificTokens ? explicitSpecific : tokens);

  const matchers = tokens.map((tok) => {
    const escaped = escapeRegExp(tok);
    return {
      tok,
      norm: normalizeProductKey(tok),
      isSpecific: specificSet.has(tok),
      wordRe: new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i"),
      prefixRe: new RegExp(`(?<![a-z0-9])${escaped}`, "i"),
    };
  });

  interface ScoredCandidate {
    item: VollectionVulnerabilityItem;
    tier: number;
    matchedSpecificTokens: number;
    matchedTokens: number;
    exactProdBonus: number;
  }

  const scored: ScoredCandidate[] = [];
  for (const item of items) {
    const cveLower = item.cveId.toLowerCase();
    const vendors = item.products.map((p) => p.vendor.toLowerCase());
    const products = item.products.map((p) => p.product.toLowerCase());
    const normProducts = item.products.map((p) => normalizeProductKey(p.product));
    const titleLower = item.title.toLowerCase();
    const pocLower = `${item.pocRepo ?? ""} ${item.pocUrl ?? ""}`.toLowerCase();
    const descLower = item.description.toLowerCase();

    let bestTier = 0;
    let matchedSpecificTokens = 0;
    let matchedTokens = 0;
    let exactProdBonus = 0;

    if (cveLower === fullQueryLower) {
      bestTier = 4;
      matchedSpecificTokens = specificSet.size;
      matchedTokens = matchers.length;
      exactProdBonus = 2;
    }

    for (const { tok, norm, isSpecific, wordRe, prefixRe } of matchers) {
      const exactCve = cveLower === tok;
      const exactProd =
        products.some((p) => p === fullQueryLower || p === tok) ||
        (norm.length >= 2 && normProducts.some((np) => np === fullQueryNorm || np === norm));
      const wordProd = exactProd || products.some((p) => wordRe.test(p));
      const wordTitle = wordRe.test(titleLower);
      const wordPoc = wordRe.test(pocLower);
      const wordVendor = vendors.some((v) => wordRe.test(v));
      const wordDesc = wordRe.test(descLower);
      const anyPrefix =
        products.some((p) => prefixRe.test(p)) ||
        vendors.some((v) => prefixRe.test(v)) ||
        prefixRe.test(titleLower) ||
        prefixRe.test(pocLower) ||
        prefixRe.test(descLower) ||
        prefixRe.test(cveLower);

      let matched = false;
      if (exactCve) {
        bestTier = Math.max(bestTier, 4);
        matched = true;
      } else if (exactProd) {
        bestTier = Math.max(bestTier, 4);
        exactProdBonus += 1;
        matched = true;
      } else if (wordProd || wordTitle) {
        bestTier = Math.max(bestTier, 3);
        matched = true;
      } else if (wordVendor || wordDesc || wordPoc) {
        // Keep `pocRepo` URL hits in tier 2 so unrelated repos whose URL
        // happens to mention another product name cannot tie with true product CVEs.
        bestTier = Math.max(bestTier, 2);
        matched = true;
      } else if (anyPrefix) {
        bestTier = Math.max(bestTier, 1);
        matched = true;
      }

      if (matched) {
        matchedTokens += 1;
        if (isSpecific) matchedSpecificTokens += 1;
      }
    }

    // Drop pure mid-word substring noise (`tier === 0`), and when the query
    // named concrete products/packages, drop candidates that only matched
    // generic stopwords (e.g. `"flight"` -> `"in-flight"` KVM).
    if (matchedTokens === 0 || bestTier === 0) continue;
    if (hasSpecificTokens && matchedSpecificTokens === 0) continue;
    scored.push({ item, tier: bestTier, matchedSpecificTokens, matchedTokens, exactProdBonus });
  }

  scored.sort((a, b) => {
    if (a.matchedSpecificTokens !== b.matchedSpecificTokens) {
      return b.matchedSpecificTokens - a.matchedSpecificTokens;
    }
    if (a.tier !== b.tier) return b.tier - a.tier;
    if (a.matchedTokens !== b.matchedTokens) return b.matchedTokens - a.matchedTokens;
    if (a.exactProdBonus !== b.exactProdBonus) return b.exactProdBonus - a.exactProdBonus;
    const cvssA = a.item.cvssScore ?? -1;
    const cvssB = b.item.cvssScore ?? -1;
    if (cvssA !== cvssB) return cvssB - cvssA;
    return (b.item.year ?? 0) - (a.item.year ?? 0);
  });

  return scored.map((entry) => entry.item);
}

const GENERIC_NON_SPECIFIC_ASSET_TOKENS = new Set([
  ...GENERIC_QUERY_STOP_TOKENS,
  "bridge",
  "verifier",
  "flag",
  "app",
  "web",
  "portal",
  "system",
  "plugin",
  "module",
  "theme",
  "extension",
  "hub",
  "api",
]);

function isMeaningfulProductRecord(p: VollectionProductInfo): boolean {
  const prod = p.product.trim().toLowerCase();
  return Boolean(prod && prod !== "n/a" && prod !== "unspecified" && prod !== "unknown");
}

function productRecordMatchesQuery(
  p: VollectionProductInfo,
  productQuery: string,
  specificTokens: readonly string[],
  fullQueryNorm: string,
): boolean {
  const rawProd = p.product.trim().toLowerCase();
  const normProd = normalizeProductKey(rawProd);
  const normCombined = normalizeProductKey(`${p.vendor} ${p.product}`);
  const normQuery = normalizeProductKey(productQuery);

  if (
    (normProd.length >= 2 && (normProd === fullQueryNorm || normProd === normQuery)) ||
    (normCombined.length >= 2 && (normCombined === fullQueryNorm || normCombined === normQuery))
  ) {
    return true;
  }

  // Reject third-party ecosystem plugins formatted like `something-for-<query>` or `wp-<other>`
  // when searching for the base platform (`wordpress`, `woocommerce`, etc.).
  const forPluginRe = new RegExp(`(?:-|^)for[-_]${escapeRegExp(normQuery)}$`, "i");
  if (forPluginRe.test(rawProd) && normProd !== normQuery) {
    return false;
  }

  if (specificTokens.length >= 2) {
    const prodAndVendor = `${p.vendor} ${p.product}`.toLowerCase();
    return specificTokens.every((tok) => {
      const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(tok)}(?![a-z0-9])`, "i");
      return re.test(prodAndVendor);
    });
  }

  if (specificTokens.length === 1) {
    const tok = specificTokens[0]!;
    const tokNorm = normalizeProductKey(tok);
    if (normProd === tokNorm) return true;
    // Allow minor suffix/prefix variants like `lollms-webui` vs `lollms` or `apache-ofbiz` vs `ofbiz`,
    // while disallowing unrelated third-party plugins like `the-events-calendar` or `orderconvo`.
    const tokRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(tok)}(?![a-z0-9])`, "i");
    return tokRe.test(rawProd) && !/\bfor\b|[-_]for[-_]/i.test(rawProd);
  }

  return false;
}

/**
 * Strict product-ownership check used by programmatic asset-driven CVE lookups
 * so third-party ecosystem plugins (`"X for WordPress"`), description mentions
 * (`"FastAPI"` -> unrelated app), and generic token splits (`"bridge"` -> NFSv4)
 * do not pollute the Fact graph.
 */
export function matchesStrictComponentProduct(
  item: VollectionVulnerabilityItem,
  productQuery: string,
  version?: string,
): boolean {
  const cleanQuery = productQuery.trim();
  if (!cleanQuery) return false;
  if (item.cveId.trim().toLowerCase() === cleanQuery.toLowerCase()) return true;

  const tokens = extractQueryTokens(cleanQuery).filter(
    (t) =>
      !GENERIC_NON_SPECIFIC_ASSET_TOKENS.has(t) &&
      !VERSION_LIKE_TOKEN_RE.test(t) &&
      !/^\d+$/.test(t),
  );
  if (tokens.length === 0) return false;

  const fullQueryNorm = normalizeProductKey(cleanQuery);
  const meaningfulProducts = item.products.filter(isMeaningfulProductRecord);
  const verTrimmed = version?.trim() || "";

  if (meaningfulProducts.length > 0) {
    return meaningfulProducts.some((prod) => {
      if (!productRecordMatchesQuery(prod, cleanQuery, tokens, fullQueryNorm)) {
        return false;
      }
      if (!verTrimmed) return true;
      if (prod.versions && prod.versions.length > 0) {
        return prod.versions.some((entry) => versionRangeMatches(verTrimmed, entry));
      }
      return matchesProductVersion(verTrimmed, [], item.title, item.description);
    });
  }

  // Fallback when upstream advisory has empty `products` array: require title
  // match as primary subject (not trailing `"for <product>"` plugin mentions).
  const titleLower = item.title.toLowerCase();
  if (!titleLower) return false;

  const allTokensInTitle = tokens.every((tok) => {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(tok)}(?![a-z0-9])`, "i");
    return re.test(titleLower);
  });
  if (!allTokensInTitle) return false;

  const forClauseIdx = titleLower.search(/\s+for\s+/);
  if (forClauseIdx > 0) {
    const beforeFor = titleLower.slice(0, forClauseIdx);
    const inSubject = tokens.every((tok) => {
      const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(tok)}(?![a-z0-9])`, "i");
      return re.test(beforeFor);
    });
    if (!inSubject) return false;
  }

  if (verTrimmed) {
    return matchesProductVersion(verTrimmed, [], item.title, item.description);
  }
  return true;
}

function normalizeProducts(raw: unknown): VollectionProductInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: VollectionProductInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const vendor = typeof obj["vendor"] === "string" ? obj["vendor"] : "";
    const product = typeof obj["product"] === "string" ? obj["product"] : "";
    const rawVersions = Array.isArray(obj["versions"]) ? obj["versions"] : [];
    const versions: VollectionVersionRange[] = rawVersions
      .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
      .map((v) => ({
        version: typeof v["version"] === "string" ? v["version"] : null,
        lessThan:
          typeof v["lessThan"] === "string"
            ? v["lessThan"]
            : typeof v["less_than"] === "string"
              ? v["less_than"]
              : null,
        lessThanOrEqual:
          typeof v["lessThanOrEqual"] === "string"
            ? v["lessThanOrEqual"]
            : typeof v["less_than_or_equal"] === "string"
              ? v["less_than_or_equal"]
              : null,
        status: typeof v["status"] === "string" ? v["status"] : null,
      }));
    out.push({ vendor, product, versions });
  }
  return out;
}

function normalizeOfflineItem(raw: Record<string, unknown>): VollectionVulnerabilityItem {
  return {
    cveId: String(raw["cve_id"] ?? raw["cveId"] ?? ""),
    year: typeof raw["year"] === "number" ? raw["year"] : null,
    title: String(raw["title"] ?? ""),
    description: String(raw["description"] ?? ""),
    cvssScore: typeof raw["cvss_score"] === "number" ? raw["cvss_score"] : null,
    severity: typeof raw["severity"] === "string" ? raw["severity"] : null,
    products: normalizeProducts(raw["products"]),
    pocRepo: typeof raw["poc_repo"] === "string" ? raw["poc_repo"] : null,
    pocUrl: typeof raw["poc_url"] === "string" ? raw["poc_url"] : null,
    packagePath: typeof raw["package_path"] === "string" ? raw["package_path"] : null,
    source: "offline",
  };
}

function normalizeOnlineItem(raw: Record<string, unknown>): VollectionVulnerabilityItem {
  return {
    cveId: String(raw["cve_id"] ?? ""),
    year: typeof raw["year"] === "number" ? raw["year"] : null,
    title: String(raw["title"] ?? ""),
    description: String(raw["description"] ?? ""),
    cvssScore: typeof raw["cvss_score"] === "number" ? raw["cvss_score"] : null,
    severity: typeof raw["severity"] === "string" ? raw["severity"] : null,
    products: normalizeProducts(raw["affected"]),
    pocRepo: typeof raw["selected_repo"] === "string" ? raw["selected_repo"] : null,
    pocUrl: typeof raw["selected_repo_url"] === "string" ? raw["selected_repo_url"] : null,
    packagePath: typeof raw["package_path"] === "string" ? raw["package_path"] : null,
    ...(typeof raw["status"] === "string" ? { status: raw["status"] } : {}),
    ...(Array.isArray(raw["references"])
      ? { references: raw["references"].filter((r): r is string => typeof r === "string") }
      : {}),
    source: "online",
  };
}

function isSafeRelativeZipEntry(entryPath: string): boolean {
  if (!entryPath || entryPath.startsWith("/") || entryPath.startsWith("\\")) return false;
  if (entryPath.includes("\0")) return false;
  const parts = entryPath.split(/[\\/]+/);
  return !parts.some((p) => p === "..");
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Manages the Vollection vulnerability/PoC knowledge plugin:
 * - Online API lookup (`/api/health`, `/api/stats`, `/api/vulnerabilities`, `/api/vulnerabilities/{cve}/download`)
 * - Offline bundle download (`/api/packages/download`) + atomic ZIP extraction
 * - Offline search via bundled `search_vulns.py` / SQLite FTS5 + PoC archive extraction
 * - Dynamic Pi Skill (`vollection-vuln-search/SKILL.md`) generation
 */
export class VollectionService {
  readonly rootDir: string;
  readonly bundleDir: string;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly tmpDir: string;
  readonly metaPath: string;
  readonly bundledDir: string | undefined;

  private readonly getConfig: () => { baseUrl: string; mode: VollectionLookupMode; enabled?: boolean };
  private readonly fetchFn: typeof fetch;
  private readonly pythonBin: string;
  private readonly unzipBin: string;
  private readonly osvApiUrl: string | undefined;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private downloadStatus: VollectionDownloadStatus = {
    state: "idle",
    phaseLabel: "",
    year: null,
    downloadedBytes: 0,
    totalBytes: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  };
  private activeDownloadPromise: Promise<VollectionOfflineBundleStatus> | undefined;
  private activeDownloadAbort: AbortController | undefined;

  constructor(options: VollectionServiceOptions) {
    this.rootDir = join(options.dataRoot, "vollection");
    this.bundleDir = join(this.rootDir, "bundle");
    this.skillDir = join(this.rootDir, "skill");
    this.skillFilePath = join(this.skillDir, "SKILL.md");
    this.tmpDir = join(this.rootDir, "tmp");
    this.metaPath = join(this.rootDir, "bundle-meta.json");
    const bundled =
      options.bundledDir !== undefined
        ? options.bundledDir.trim()
        : (process.env.SUISEI_VOLLECTION_BUNDLE_DIR ?? "").trim();
    this.bundledDir = bundled || undefined;
    this.getConfig = options.getConfig;
    this.fetchFn = options.fetchFn ?? fetch;
    this.pythonBin = options.pythonBin ?? "python3";
    this.unzipBin = options.unzipBin ?? "unzip";
    this.osvApiUrl = options.osvApiUrl?.trim() || undefined;
    this.log =
      options.log ??
      ((level, msg) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${msg}`);
      });
  }

  get baseUrl(): string {
    return this.getConfig().baseUrl.trim().replace(/\/+$/, "");
  }

  get mode(): VollectionLookupMode {
    return this.getConfig().mode;
  }

  get enabled(): boolean {
    return this.getConfig().enabled ?? true;
  }

  private hasBundleIndex(dir: string): boolean {
    return (
      existsSync(join(dir, "collected_vulnerabilities.db")) ||
      existsSync(join(dir, "collected_vulnerabilities.json"))
    );
  }

  private resolveActiveBundle(): {
    bundleDir: string;
    metaPath: string;
    isBundled: boolean;
  } {
    if (this.hasBundleIndex(this.bundleDir)) {
      return { bundleDir: this.bundleDir, metaPath: this.metaPath, isBundled: false };
    }
    if (this.bundledDir) {
      const nestedBundleDir = join(this.bundledDir, "bundle");
      if (this.hasBundleIndex(nestedBundleDir)) {
        return {
          bundleDir: nestedBundleDir,
          metaPath: join(this.bundledDir, "bundle-meta.json"),
          isBundled: true,
        };
      }
      if (this.hasBundleIndex(this.bundledDir)) {
        return {
          bundleDir: this.bundledDir,
          metaPath: join(this.bundledDir, "bundle-meta.json"),
          isBundled: true,
        };
      }
    }
    return { bundleDir: this.bundleDir, metaPath: this.metaPath, isBundled: false };
  }

  getReadOnlyPaths(): string[] {
    const active = this.resolveActiveBundle();
    return active.isBundled && this.bundledDir
      ? [this.rootDir, this.bundledDir]
      : [this.rootDir];
  }

  isOfflineBundleInstalled(): boolean {
    return this.hasBundleIndex(this.resolveActiveBundle().bundleDir);
  }

  isEffectiveActive(): boolean {
    if (!this.enabled) return false;
    const mode = this.mode;
    if (mode === "offline") return this.isOfflineBundleInstalled();
    if (mode === "online") return Boolean(this.baseUrl);
    return Boolean(this.baseUrl) || this.isOfflineBundleInstalled();
  }

  private readMeta(): VollectionBundleMeta | undefined {
    const metaPath = this.resolveActiveBundle().metaPath;
    if (!existsSync(metaPath)) return undefined;
    try {
      return JSON.parse(readFileSync(metaPath, "utf-8")) as VollectionBundleMeta;
    } catch {
      return undefined;
    }
  }

  private inspectBundleStats(): { totalVulnerabilities: number | null; years: number[] } {
    const activeDir = this.resolveActiveBundle().bundleDir;
    const dbPath = join(activeDir, "collected_vulnerabilities.db");
    if (existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM vulnerabilities").get() as
          | { cnt?: number }
          | undefined;
        const yearRows = db
          .prepare(
            "SELECT DISTINCT year FROM vulnerabilities WHERE year IS NOT NULL ORDER BY year DESC",
          )
          .all() as Array<{ year?: number }>;
        return {
          totalVulnerabilities: typeof countRow?.cnt === "number" ? countRow.cnt : null,
          years: yearRows
            .map((r) => r.year)
            .filter((y): y is number => typeof y === "number" && Number.isInteger(y)),
        };
      } catch {
        // Ignore broken DB inspection
      } finally {
        db.close();
      }
    }

    const jsonPath = join(activeDir, "collected_vulnerabilities.json");
    if (existsSync(jsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(jsonPath, "utf-8")) as Array<
          Record<string, unknown>
        >;
        if (Array.isArray(parsed)) {
          const years = Array.from(
            new Set(
              parsed
                .map((item) => item["year"])
                .filter((y): y is number => typeof y === "number" && Number.isInteger(y)),
            ),
          ).sort((a, b) => b - a);
          return { totalVulnerabilities: parsed.length, years };
        }
      } catch {
        // Ignore
      }
    }
    return { totalVulnerabilities: null, years: [] };
  }

  getBundleStatus(): VollectionOfflineBundleStatus {
    const activeDir = this.resolveActiveBundle().bundleDir;
    const hasDb = existsSync(join(activeDir, "collected_vulnerabilities.db"));
    const hasJson = existsSync(join(activeDir, "collected_vulnerabilities.json"));
    const hasSearchScript = existsSync(join(activeDir, "search_vulns.py"));
    const hasUpstreamSkill = existsSync(join(activeDir, "SKILL.md"));
    const installed = hasDb || hasJson;
    const meta = installed ? this.readMeta() : undefined;
    const inspected = installed && !meta ? this.inspectBundleStats() : undefined;

    return {
      installed,
      dir: activeDir,
      hasDb,
      hasJson,
      hasSearchScript,
      hasUpstreamSkill,
      totalVulnerabilities: meta?.totalVulnerabilities ?? inspected?.totalVulnerabilities ?? null,
      years: meta?.years ?? inspected?.years ?? [],
      bundleBytes: meta?.bundleBytes ?? null,
      downloadedAt: meta?.downloadedAt ?? null,
      sourceBaseUrl: meta?.sourceBaseUrl ?? null,
      yearFilter: meta?.year ?? null,
    };
  }

  /**
   * Generate/update the Suisei-mounted Pi Skill (`vollection-vuln-search/SKILL.md`)
   * combining Vollection's offline `search_vulns.py` / SQLite FTS5 workflow with
   * exact sandbox paths and online API guidance.
   */
  ensureSkillFile(): string {
    mkdirSync(this.skillDir, { recursive: true });
    const bundle = this.getBundleStatus();
    const activeDir = bundle.dir;
    const baseUrl = this.baseUrl;
    const mode = this.mode;
    const upstreamPath = join(activeDir, "SKILL.md");
    const upstreamBody = existsSync(upstreamPath)
      ? readFileSync(upstreamPath, "utf-8")
          .replace(/^---[\s\S]*?---\s*/, "")
          .trim()
      : "";

    const lines: string[] = [
      "---",
      "name: vollection-vuln-search",
      "description: Search Vollection CVE/POC archives (offline bundle and online API) by product keyword and version, then inspect or extract matching PoC packages.",
      "---",
      "",
      "# Vollection Vulnerability & PoC Search Skill",
      "",
      `Current plugin mode: \`${mode}\``,
      baseUrl
        ? `Configured Vollection API: \`${baseUrl}\``
        : "Configured Vollection API: (not set)",
      bundle.installed
        ? `Offline bundle directory (read-only inside sandbox): \`${activeDir}\` (${bundle.totalVulnerabilities ?? "?"} collected CVEs)`
        : "Offline bundle status: not downloaded yet",
      "",
      "## Preferred Structured Tool (`vollection`)",
      "",
      "You can query Vollection directly via the `vollection` tool in any mode (`auto`, `online`, `offline`):",
      '- Search: `vollection(action="search", query="<product>", version="<ver>")`',
      '- Detail: `vollection(action="detail", cve_id="CVE-2024-1000")`',
      '- Extract PoC into your workspace: `vollection(action="extract_poc", cve_id="CVE-2024-1000")`',
      "- Query tips: put the core short product name in `query` (e.g. `ofbiz`, `dify`, `hugegraph`, `langflow`) and the target version in `version`; extract matched PoC archives immediately with `extract_poc`.",
      "",
    ];

    if (bundle.installed) {
      lines.push(
        "## Offline Bundle CLI / SQLite Workflow (Exact Bundle Paths)",
        "",
        `The extracted Vollection offline bundle is mounted read-only at \`${activeDir}\`.`,
        "",
      );
      if (bundle.hasSearchScript) {
        lines.push(
          "1. **Search by keyword and optional version** using `search_vulns.py` (pass `--dir` because your `cwd` is isolated):",
          "   ```bash",
          `   python3 "${activeDir}/search_vulns.py" "<product_or_keyword>" --version "<target_version>" --dir "${activeDir}" --json`,
          "   ```",
          "   Optional filters: `--min-cvss 8.5`, `--year 2026`, `--limit 20`.",
          "",
        );
      }
      if (bundle.hasDb) {
        lines.push(
          "2. **Direct SQLite FTS5 / version query** (read-only):",
          "   ```bash",
          `   sqlite3 -readonly "${activeDir}/collected_vulnerabilities.db" "SELECT cve_id, title, cvss_score, package_path FROM vulnerabilities WHERE cve_id IN (SELECT cve_id FROM vulnerabilities_fts WHERE vulnerabilities_fts MATCH '<keyword>') LIMIT 20;"`,
          "   ```",
          "",
        );
      }
      lines.push(
        "3. **Extract a matched PoC zip into your current workspace**:",
        "   ```bash",
        `   unzip -l "${activeDir}/<package_path>"`,
        `   unzip -oq -d "./vollection/<cve_id>" "${activeDir}/<package_path>"`,
        "   ```",
        "",
      );
      if (upstreamBody) {
        if (upstreamBody.length <= 1500) {
          lines.push("## Upstream Bundle Reference", "", upstreamBody, "");
        } else {
          lines.push(
            "## Upstream Bundle Reference (On-Demand)",
            "",
            `Read \`${upstreamPath}\` with \`read\` if you need the full upstream bundle CLI reference.`,
            "",
          );
        }
      }
    }

    writeFileSync(this.skillFilePath, `${lines.join("\n").trimEnd()}\n`, "utf-8");
    return this.skillFilePath;
  }

  getStatus(): VollectionStatus {
    const active = this.isEffectiveActive();
    if (active && !existsSync(this.skillFilePath)) {
      this.ensureSkillFile();
    }
    return {
      enabled: this.enabled,
      baseUrl: this.baseUrl,
      mode: this.mode,
      effectiveActive: active,
      bundle: this.getBundleStatus(),
      download: { ...this.downloadStatus },
      skill: {
        name: "vollection-vuln-search",
        path: this.skillFilePath,
        active,
      },
    };
  }

  async testConnection(overrideBaseUrl?: string): Promise<VollectionOnlineStats> {
    const targetUrl = (overrideBaseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      return { ok: false, baseUrl: "", error: "未配置 Vollection Base URL" };
    }
    try {
      const healthRes = await this.fetchFn(`${targetUrl}/api/health`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!healthRes.ok) {
        return {
          ok: false,
          baseUrl: targetUrl,
          error: `/api/health 返回 HTTP ${healthRes.status}`,
        };
      }
      const health = (await healthRes.json()) as { status?: string; running?: boolean };
      const statsRes = await this.fetchFn(`${targetUrl}/api/stats`, {
        signal: AbortSignal.timeout(10_000),
      });
      let statsData: Record<string, unknown> = {};
      if (statsRes.ok) {
        const body = (await statsRes.json()) as { stats?: Record<string, unknown> };
        statsData = body.stats ?? {};
      }
      return {
        ok: health.status === "ok" || healthRes.ok,
        baseUrl: targetUrl,
        ...(typeof health.running === "boolean" ? { running: health.running } : {}),
        ...(typeof statsData["total_indexed"] === "number"
          ? { totalIndexed: statsData["total_indexed"] }
          : {}),
        ...(typeof statsData["collected"] === "number"
          ? { collected: statsData["collected"] }
          : {}),
        ...(typeof statsData["extracted_from_collection"] === "number"
          ? { extractedFromCollection: statsData["extracted_from_collection"] }
          : {}),
        ...(typeof statsData["total_package_bytes"] === "number"
          ? { totalPackageBytes: statsData["total_package_bytes"] }
          : {}),
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl: targetUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  startDownloadOfflineBundle(options?: { year?: number; baseUrl?: string }): {
    started: boolean;
    download: VollectionDownloadStatus;
  } {
    if (this.activeDownloadPromise) {
      return { started: false, download: { ...this.downloadStatus } };
    }
    const targetUrl = (options?.baseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      throw new Error("未配置 Vollection Base URL，无法下载离线包");
    }
    const promise = this.downloadOfflineBundle(options);
    // Background callers poll `getStatus()`; prevent unhandled rejections on network/extract errors.
    void promise.catch(() => {});
    return { started: true, download: { ...this.downloadStatus } };
  }

  async waitForActiveDownload(): Promise<VollectionOfflineBundleStatus | undefined> {
    return this.activeDownloadPromise;
  }

  cancelActiveDownload(): void {
    this.activeDownloadAbort?.abort();
  }

  downloadOfflineBundle(options?: {
    year?: number;
    baseUrl?: string;
  }): Promise<VollectionOfflineBundleStatus> {
    if (this.activeDownloadPromise) {
      return this.activeDownloadPromise;
    }
    const promise = this.runDownloadOfflineBundle(options).finally(() => {
      if (this.activeDownloadPromise === promise) {
        this.activeDownloadPromise = undefined;
        this.activeDownloadAbort = undefined;
      }
    });
    this.activeDownloadPromise = promise;
    return promise;
  }

  private async runDownloadOfflineBundle(options?: {
    year?: number;
    baseUrl?: string;
  }): Promise<VollectionOfflineBundleStatus> {
    const targetUrl = (options?.baseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      throw new Error("未配置 Vollection Base URL，无法下载离线包");
    }
    const yearFilter =
      options?.year !== undefined && Number.isInteger(options.year) ? options.year : null;

    mkdirSync(this.tmpDir, { recursive: true });
    const runId = newId("vol");
    const zipPath = join(this.tmpDir, `bundle-${runId}.zip`);
    const stageDir = join(this.tmpDir, `extract-${runId}`);
    const controller = new AbortController();
    this.activeDownloadAbort = controller;

    this.downloadStatus = {
      state: "downloading",
      phaseLabel: yearFilter
        ? `正在下载 ${yearFilter} 年离线包 (/api/packages/download?year=${yearFilter})`
        : "正在下载完整离线包 (/api/packages/download)",
      year: yearFilter,
      downloadedBytes: 0,
      totalBytes: null,
      startedAt: now(),
      finishedAt: null,
      error: null,
    };

    try {
      const url = yearFilter
        ? `${targetUrl}/api/packages/download?year=${yearFilter}`
        : `${targetUrl}/api/packages/download`;
      const response = await this.fetchFn(url, { signal: controller.signal });
      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `下载离线包失败 (${response.status}): ${errText.slice(0, 200) || response.statusText}`,
        );
      }

      const contentLen = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLen) && contentLen > 0) {
        this.downloadStatus.totalBytes = contentLen;
      }

      const nodeStream = Readable.fromWeb(response.body as never);
      nodeStream.on("data", (chunk: Buffer) => {
        this.downloadStatus.downloadedBytes += chunk.length;
      });
      await pipeline(nodeStream, createWriteStream(zipPath));

      const bundleBytes = statSync(zipPath).size;
      this.downloadStatus.state = "extracting";
      this.downloadStatus.phaseLabel = "正在校验并解压离线包到持久化目录";

      await this.extractArchiveSafely(zipPath, stageDir);

      // Verify expected bundle layout (handle either root-level or single nested folder).
      const payloadRoot = this.resolveExtractedPayloadRoot(stageDir);
      const hasDb = existsSync(join(payloadRoot, "collected_vulnerabilities.db"));
      const hasJson = existsSync(join(payloadRoot, "collected_vulnerabilities.json"));
      if (!hasDb && !hasJson) {
        throw new Error(
          "离线包格式异常：未找到 collected_vulnerabilities.db 或 collected_vulnerabilities.json",
        );
      }

      // Atomic directory swap into bundleDir.
      const backupDir = join(this.tmpDir, `bundle-prev-${runId}`);
      if (existsSync(this.bundleDir)) {
        renameSync(this.bundleDir, backupDir);
      }
      renameSync(payloadRoot, this.bundleDir);
      rmSync(backupDir, { recursive: true, force: true });
      rmSync(stageDir, { recursive: true, force: true });
      rmSync(zipPath, { force: true });

      const inspected = this.inspectBundleStats();
      const meta: VollectionBundleMeta = {
        downloadedAt: now(),
        sourceBaseUrl: targetUrl,
        year: yearFilter,
        bundleBytes,
        totalVulnerabilities: inspected.totalVulnerabilities,
        years: inspected.years,
      };
      writeFileSync(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
      this.ensureSkillFile();

      this.downloadStatus = {
        ...this.downloadStatus,
        state: "ready",
        phaseLabel: "离线包已就绪",
        finishedAt: now(),
        error: null,
      };
      this.log(
        "info",
        `vollection: 离线包下载解压完成 (${inspected.totalVulnerabilities ?? "?"} 条漏洞记录)`,
      );
      return this.getBundleStatus();
    } catch (err) {
      rmSync(zipPath, { force: true });
      rmSync(stageDir, { recursive: true, force: true });
      const msg = err instanceof Error ? err.message : String(err);
      this.downloadStatus = {
        ...this.downloadStatus,
        state: "error",
        phaseLabel: "下载或解压失败",
        finishedAt: now(),
        error: msg,
      };
      throw err;
    }
  }

  clearOfflineBundle(): VollectionOfflineBundleStatus {
    if (this.activeDownloadPromise) {
      throw new Error("正在下载离线包，请等待完成后再删除");
    }
    rmSync(this.bundleDir, { recursive: true, force: true });
    rmSync(this.metaPath, { force: true });
    this.downloadStatus = {
      state: "idle",
      phaseLabel: "",
      year: null,
      downloadedBytes: 0,
      totalBytes: null,
      startedAt: null,
      finishedAt: null,
      error: null,
    };
    this.ensureSkillFile();
    return this.getBundleStatus();
  }

  private resolveExtractedPayloadRoot(stageDir: string): string {
    if (
      existsSync(join(stageDir, "collected_vulnerabilities.db")) ||
      existsSync(join(stageDir, "collected_vulnerabilities.json"))
    ) {
      return stageDir;
    }
    const entries = readdirSync(stageDir, { withFileTypes: true });
    if (entries.length === 1 && entries[0]?.isDirectory()) {
      return join(stageDir, entries[0].name);
    }
    return stageDir;
  }

  private async extractArchiveSafely(zipPath: string, destDir: string): Promise<void> {
    mkdirSync(destDir, { recursive: true });
    // Validate archive entries for path traversal (`..` or absolute paths) before extracting.
    try {
      const { stdout } = await execFileAsync(this.unzipBin, ["-Z1", zipPath], {
        timeoutMs: 120_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!isSafeRelativeZipEntry(trimmed)) {
          throw new Error(`压缩包包含不安全路径条目: ${trimmed}`);
        }
      }
      await execFileAsync(this.unzipBin, ["-oq", zipPath, "-d", destDir], {
        timeoutMs: 10 * 60_000,
      });
      return;
    } catch (err) {
      // Fallback to Python zipfile only if `unzip` binary itself is missing.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/ENOENT|not found/i.test(msg)) {
        throw err;
      }
    }

    const pyScript = [
      "import pathlib, sys, zipfile",
      "zip_path, dest = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]).resolve()",
      "with zipfile.ZipFile(zip_path, 'r') as zf:",
      "    for member in zf.infolist():",
      "        target = (dest / member.filename).resolve()",
      "        if not str(target).startswith(str(dest) + '/') and target != dest:",
      "            raise RuntimeError(f'unsafe zip entry: {member.filename}')",
      "    zf.extractall(dest)",
    ].join("\n");
    await execFileAsync(this.pythonBin, ["-c", pyScript, zipPath, destDir], {
      timeoutMs: 10 * 60_000,
    });
  }

  async search(input: VollectionSearchInput): Promise<VollectionSearchResult> {
    const query = input.query.trim();
    if (!query) {
      throw new Error("query 不能为空");
    }
    const mode = input.mode ?? this.mode;
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)));
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);

    if (mode === "offline") {
      if (!hasOffline) {
        throw new Error("当前设为仅离线模式，但尚未下载离线包");
      }
      const items = await this.searchOffline({ ...input, query, limit });
      return {
        query,
        ...(input.version ? { version: input.version } : {}),
        modeUsed: "offline",
        items,
      };
    }

    if (mode === "online") {
      if (!hasOnline) {
        throw new Error("当前设为仅在线模式，但尚未配置 Vollection Base URL");
      }
      return this.searchOnline({ ...input, query, limit });
    }

    // auto mode: prefer offline bundle if installed, falling back to online API when empty or absent.
    if (hasOffline) {
      try {
        const offlineItems = await this.searchOffline({ ...input, query, limit });
        if (offlineItems.length > 0 || !hasOnline) {
          return {
            query,
            ...(input.version ? { version: input.version } : {}),
            modeUsed: "offline",
            items: offlineItems,
          };
        }
      } catch (err) {
        if (!hasOnline) throw err;
      }
      const onlineResult = await this.searchOnline({ ...input, query, limit });
      return { ...onlineResult, fallbackAttempted: true };
    }

    if (hasOnline) {
      return this.searchOnline({ ...input, query, limit });
    }

    throw new Error("Vollection 未配置 Base URL 且未安装离线包");
  }

  /**
   * Query OSV.dev (when configured) as a fast version-aware advisory fallback
   * for ecosystem packages (PyPI/npm/Maven/Go) when Vollection misses CVEs
   * tracked primarily under GHSA/OSV IDs (e.g. `CVE-2024-1561` on `gradio 4.12.0`).
   */
  async searchOsvAdvisories(input: {
    query: string;
    version: string;
    limit?: number;
  }): Promise<VollectionOsvAdvisory[]> {
    const endpoint = this.osvApiUrl;
    const version = input.version.trim();
    const trimmedQuery = input.query.trim();
    if (!endpoint || !version || !trimmedQuery || CVE_ID_RE.test(trimmedQuery)) {
      return [];
    }

    const candidates = resolveOsvPackageCandidates(trimmedQuery);
    if (candidates.length === 0) return [];

    const byId = new Map<string, VollectionOsvAdvisory & { _score: number }>();

    for (const pkgName of candidates) {
      try {
        const res = await this.fetchFn(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version, package: { name: pkgName } }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) continue;
        const body = (await res.json()) as {
          vulns?: Array<{
            id?: string;
            aliases?: string[];
            summary?: string;
            details?: string;
            database_specific?: { severity?: string };
            references?: Array<{ type?: string; url?: string }>;
          }>;
        };
        for (const vuln of body.vulns ?? []) {
          const id = typeof vuln.id === "string" ? vuln.id.trim() : "";
          if (!id || byId.has(id)) continue;
          const aliases = Array.isArray(vuln.aliases)
            ? vuln.aliases.filter((a): a is string => typeof a === "string")
            : [];
          const cveId = aliases.find((a) => CVE_ID_RE.test(a))?.toUpperCase();
          const severity =
            typeof vuln.database_specific?.severity === "string"
              ? vuln.database_specific.severity
              : undefined;
          const rawSummary =
            (typeof vuln.summary === "string" && vuln.summary.trim()) ||
            (typeof vuln.details === "string" && vuln.details.trim()) ||
            "";
          const cleanSummary = rawSummary.replace(/\s+/g, " ").trim();
          const summary =
            cleanSummary.length > 180 ? `${cleanSummary.slice(0, 177)}...` : cleanSummary;
          const references = Array.isArray(vuln.references)
            ? vuln.references
                .map((r) => (typeof r?.url === "string" ? r.url : ""))
                .filter(Boolean)
                .slice(0, 2)
            : [];
          byId.set(id, {
            id,
            ...(cveId ? { cveId } : {}),
            ...(severity ? { severity } : {}),
            summary,
            references,
            _score: scoreOsvAdvisory({
              ...(severity ? { severity } : {}),
              summary: cleanSummary,
              aliases,
            }),
          });
        }
        if (byId.size > 0) break;
      } catch {
        // Fallback is best-effort; never fail main Vollection search on OSV errors/timeouts.
      }
    }

    const limit = Math.max(1, Math.min(12, input.limit ?? 6));
    return [...byId.values()]
      .sort((a, b) => b._score - a._score)
      .slice(0, limit)
      .map(({ _score: _ignored, ...rest }) => rest);
  }

  private async runOfflineScriptSearch(
    scriptPath: string,
    bundleDir: string,
    query: string,
    input: VollectionSearchInput & { limit: number },
    fetchLimit: number,
  ): Promise<VollectionVulnerabilityItem[]> {
    const args = [
      scriptPath,
      query,
      "--dir",
      bundleDir,
      "--json",
      "--limit",
      String(fetchLimit),
    ];
    if (input.version?.trim()) {
      args.push("--version", input.version.trim());
    }
    if (input.minCvss !== undefined) {
      args.push("--min-cvss", String(input.minCvss));
    }
    if (input.year !== undefined) {
      args.push("--year", String(input.year));
    }
    const { stdout } = await execFileAsync(this.pythonBin, args, { timeoutMs: 30_000 });
    const parsed = JSON.parse(stdout || "[]") as Array<Record<string, unknown>>;
    return parsed.map(normalizeOfflineItem);
  }

  private async searchOffline(
    input: VollectionSearchInput & { limit: number },
  ): Promise<VollectionVulnerabilityItem[]> {
    const activeDir = this.resolveActiveBundle().bundleDir;
    const fetchLimit = Math.min(200, Math.max(60, input.limit * 5));
    const scriptPath = join(activeDir, "search_vulns.py");
    if (existsSync(scriptPath)) {
      let candidates = await this.runOfflineScriptSearch(
        scriptPath,
        activeDir,
        input.query,
        input,
        fetchLimit,
      );
      let ranked = rankAndFilterByQuery(candidates, input.query);
      if (ranked.length === 0) {
        for (const fallbackQ of pickFallbackSearchQueries(input.query)) {
          const extra = await this.runOfflineScriptSearch(
            scriptPath,
            activeDir,
            fallbackQ,
            input,
            fetchLimit,
          );
          candidates = mergeCandidatesByCve(candidates, extra);
          ranked = rankAndFilterByQuery(candidates, input.query);
          if (ranked.length > 0) break;
        }
      }
      return ranked.slice(0, input.limit);
    }

    // Native SQLite FTS5 fallback when `search_vulns.py` is absent.
    const dbPath = join(activeDir, "collected_vulnerabilities.db");
    if (existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const tokens = (input.query.match(/[A-Za-z0-9_.-]+/g) ?? []).map((t) => `"${t}"*`);
        const clauses: string[] = [];
        const params: Array<string | number> = [];
        if (tokens.length > 0) {
          clauses.push(
            "v.cve_id IN (SELECT cve_id FROM vulnerabilities_fts WHERE vulnerabilities_fts MATCH ?)",
          );
          params.push(tokens.join(" AND "));
        } else {
          const like = `%${input.query}%`;
          clauses.push(
            "(v.cve_id LIKE ? OR v.title LIKE ? OR v.description LIKE ? OR v.products_json LIKE ?)",
          );
          params.push(like, like, like, like);
        }
        if (input.minCvss !== undefined) {
          clauses.push("v.cvss_score >= ?");
          params.push(input.minCvss);
        }
        if (input.year !== undefined) {
          clauses.push("v.year = ?");
          params.push(input.year);
        }
        const rows = db
          .prepare(
            `SELECT * FROM vulnerabilities v WHERE ${clauses.join(" AND ")} ORDER BY v.cvss_score DESC NULLS LAST, v.year DESC LIMIT ?`,
          )
          .all(...params, fetchLimit) as Array<Record<string, unknown>>;

        const items = rows.map((row) => {
          let products: VollectionProductInfo[] = [];
          try {
            products = normalizeProducts(JSON.parse(String(row["products_json"] ?? "[]")));
          } catch {
            products = [];
          }
          return normalizeOfflineItem({ ...row, products });
        });
        const ranked = rankAndFilterByQuery(items, input.query);
        const ver = input.version?.trim();
        const filtered = ver
          ? ranked.filter((item) =>
              matchesProductVersion(ver, item.products, item.title, item.description),
            )
          : ranked;
        return filtered.slice(0, input.limit);
      } finally {
        db.close();
      }
    }

    throw new Error("离线包缺失 search_vulns.py 和 collected_vulnerabilities.db");
  }

  private async fetchOnlineSearchPage(
    base: string,
    query: string,
    page: number,
    pageSize: number,
    onlyCollected: boolean,
    input: VollectionSearchInput,
  ): Promise<{ items: VollectionVulnerabilityItem[]; total?: number }> {
    const qs = new URLSearchParams({
      q: query,
      page: String(page),
      page_size: String(pageSize),
    });
    if (onlyCollected) {
      qs.set("status", "collected");
    }
    if (input.minCvss !== undefined) {
      qs.set("min_cvss", String(input.minCvss));
    }
    if (input.year !== undefined) {
      qs.set("year", String(input.year));
    }

    const res = await this.fetchFn(`${base}/api/vulnerabilities?${qs.toString()}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Vollection 在线查询失败 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      total?: number;
      items?: Array<Record<string, unknown>>;
    };
    return {
      items: (data.items ?? []).map(normalizeOnlineItem),
      ...(typeof data.total === "number" ? { total: data.total } : {}),
    };
  }

  private filterCandidatesByQueryAndVersion(
    candidates: readonly VollectionVulnerabilityItem[],
    originalQuery: string,
    version?: string,
  ): VollectionVulnerabilityItem[] {
    const ranked = rankAndFilterByQuery(candidates, originalQuery);
    const ver = version?.trim();
    return ver
      ? ranked.filter((item) =>
          matchesProductVersion(ver, item.products, item.title, item.description),
        )
      : ranked;
  }

  private async fetchOnlineQueryWithBoundedPages(
    base: string,
    originalQuery: string,
    searchQuery: string,
    pageSize: number,
    onlyCollected: boolean,
    input: VollectionSearchInput & { limit: number },
  ): Promise<{
    candidates: VollectionVulnerabilityItem[];
    filtered: VollectionVulnerabilityItem[];
    total?: number;
  }> {
    const page1 = await this.fetchOnlineSearchPage(
      base,
      searchQuery,
      1,
      pageSize,
      onlyCollected,
      input,
    );
    let candidates = page1.items;
    let filtered = this.filterCandidatesByQueryAndVersion(candidates, originalQuery, input.version);
    const total = page1.total;

    // When noisy substring matches crowd page 1 (e.g. "modify" crowding "dify"),
    // inspect up to 2 extra pages while upstream still has more rows.
    const maxPages = 3;
    for (
      let page = 2;
      page <= maxPages &&
      filtered.length < input.limit &&
      typeof total === "number" &&
      candidates.length < total &&
      page1.items.length >= pageSize;
      page++
    ) {
      const next = await this.fetchOnlineSearchPage(
        base,
        searchQuery,
        page,
        pageSize,
        onlyCollected,
        input,
      );
      if (next.items.length === 0) break;
      candidates = mergeCandidatesByCve(candidates, next.items);
      filtered = this.filterCandidatesByQueryAndVersion(candidates, originalQuery, input.version);
    }

    return {
      candidates,
      filtered,
      ...(typeof total === "number" ? { total } : {}),
    };
  }

  private async searchOnlineByStatus(
    base: string,
    input: VollectionSearchInput & { limit: number },
    onlyCollected: boolean,
  ): Promise<VollectionSearchResult> {
    const ver = input.version?.trim();
    const pageSize = Math.min(100, Math.max(60, input.limit * 5));
    const primary = await this.fetchOnlineQueryWithBoundedPages(
      base,
      input.query,
      input.query,
      pageSize,
      onlyCollected,
      input,
    );
    let candidates = primary.candidates;
    let filtered = primary.filtered;
    let totalHint = primary.total;

    if (filtered.length === 0) {
      for (const fallbackQ of pickFallbackSearchQueries(input.query)) {
        const extra = await this.fetchOnlineQueryWithBoundedPages(
          base,
          input.query,
          fallbackQ,
          pageSize,
          onlyCollected,
          input,
        );
        candidates = mergeCandidatesByCve(candidates, extra.candidates);
        if (typeof extra.total === "number") {
          totalHint = extra.total;
        }
        filtered = this.filterCandidatesByQueryAndVersion(candidates, input.query, input.version);
        if (filtered.length > 0) break;
      }
    }

    return {
      query: input.query,
      ...(ver ? { version: ver } : {}),
      modeUsed: "online",
      items: filtered.slice(0, input.limit),
      ...(typeof totalHint === "number" ? { totalHint } : {}),
    };
  }

  private async searchOnline(
    input: VollectionSearchInput & { limit: number },
  ): Promise<VollectionSearchResult> {
    const base = this.baseUrl;
    if (!base) {
      throw new Error("未配置 Vollection Base URL");
    }
    const wantCollectedOnly = input.onlyCollected !== false;
    const result = await this.searchOnlineByStatus(base, input, wantCollectedOnly);
    // When caller didn't force `onlyCollected: true` and `collected` returned no matching
    // CVEs (or no version match), retry once across all indexed statuses (`maybe_in_ref` / `no_poc`).
    if (input.onlyCollected === undefined && result.items.length === 0) {
      const broadened = await this.searchOnlineByStatus(base, input, false);
      if (broadened.items.length > 0) {
        return broadened;
      }
    }
    return result;
  }

  async getDetail(input: {
    cveId: string;
    mode?: VollectionLookupMode;
  }): Promise<VollectionVulnerabilityItem> {
    const cveId = input.cveId.trim().toUpperCase();
    if (!CVE_ID_RE.test(cveId)) {
      throw new Error(`无效的 CVE 编号: ${input.cveId}`);
    }
    const mode = input.mode ?? this.mode;
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);

    if (mode !== "online" && hasOffline) {
      const offline = this.getDetailOffline(cveId);
      if (offline) return offline;
      if (mode === "offline") {
        throw new Error(`离线包中未找到 ${cveId}`);
      }
    }

    if (mode !== "offline" && hasOnline) {
      const res = await this.fetchFn(
        `${this.baseUrl}/api/vulnerabilities/${encodeURIComponent(cveId)}`,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (res.status === 404) {
        throw new Error(`Vollection 未收录 ${cveId}`);
      }
      if (!res.ok) {
        throw new Error(`Vollection 详情查询失败 (HTTP ${res.status})`);
      }
      const raw = (await res.json()) as Record<string, unknown>;
      return normalizeOnlineItem(raw);
    }

    throw new Error(`无法查询 ${cveId}：请检查 Vollection 配置或离线包`);
  }

  private getDetailOffline(cveId: string): VollectionVulnerabilityItem | undefined {
    const activeDir = this.resolveActiveBundle().bundleDir;
    const dbPath = join(activeDir, "collected_vulnerabilities.db");
    if (existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT * FROM vulnerabilities WHERE cve_id = ? COLLATE NOCASE")
          .get(cveId) as Record<string, unknown> | undefined;
        if (row) {
          let products: VollectionProductInfo[] = [];
          try {
            products = normalizeProducts(JSON.parse(String(row["products_json"] ?? "[]")));
          } catch {
            products = [];
          }
          return normalizeOfflineItem({ ...row, products });
        }
      } finally {
        db.close();
      }
    }
    const jsonPath = join(activeDir, "collected_vulnerabilities.json");
    if (existsSync(jsonPath)) {
      try {
        const arr = JSON.parse(readFileSync(jsonPath, "utf-8")) as Array<Record<string, unknown>>;
        const hit = arr.find((item) => String(item["cve_id"] ?? "").toUpperCase() === cveId);
        if (hit) return normalizeOfflineItem(hit);
      } catch {
        // Ignore
      }
    }
    return undefined;
  }

  async extractPoc(input: {
    cveId: string;
    workspace: string;
    outputDir?: string;
    mode?: VollectionLookupMode;
  }): Promise<{
    cveId: string;
    source: "offline" | "online";
    destDir: string;
    files: string[];
    vulnInfo?: Record<string, unknown>;
    readmePreview?: string;
  }> {
    const cveId = input.cveId.trim().toUpperCase();
    if (!CVE_ID_RE.test(cveId)) {
      throw new Error(`无效的 CVE 编号: ${input.cveId}`);
    }
    const realWorkspace = resolve(input.workspace);
    const relOut = input.outputDir?.trim() || join("vollection", cveId);
    const destDir = resolve(realWorkspace, relOut);
    const relCheck = relative(realWorkspace, destDir);
    if (relCheck === ".." || relCheck.startsWith("../") || isAbsolute(relCheck)) {
      throw new Error(`安全限制：PoC 解压目录必须位于当前工作区内 (${relOut})`);
    }

    const mode = input.mode ?? this.mode;
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);

    let zipToExtract: string | undefined;
    let tempZipToDelete: string | undefined;
    let source: "offline" | "online" = "offline";

    if (mode !== "online" && hasOffline) {
      const activeDir = this.resolveActiveBundle().bundleDir;
      const detail = this.getDetailOffline(cveId);
      const yearGuess = cveId.split("-")[1];
      const candidates = [
        ...(detail?.packagePath ? [join(activeDir, detail.packagePath)] : []),
        ...(yearGuess ? [join(activeDir, yearGuess, `${cveId}.zip`)] : []),
      ];
      zipToExtract = candidates.find((p) => existsSync(p));
      if (!zipToExtract && mode === "offline") {
        throw new Error(`离线包中未找到 ${cveId} 的 PoC 压缩包`);
      }
    }

    if (!zipToExtract) {
      if (mode === "offline" || !hasOnline) {
        throw new Error(`无法获取 ${cveId} 的 PoC 包：离线包未命中且未配置可用在线 API`);
      }
      source = "online";
      const res = await this.fetchFn(
        `${this.baseUrl}/api/vulnerabilities/${encodeURIComponent(cveId)}/download`,
        { signal: AbortSignal.timeout(60_000) },
      );
      if (res.status === 404) {
        throw new Error(`Vollection 未收集到 ${cveId} 的可下载 PoC 包`);
      }
      if (!res.ok || !res.body) {
        throw new Error(`下载 ${cveId} PoC 包失败 (HTTP ${res.status})`);
      }
      mkdirSync(this.tmpDir, { recursive: true });
      tempZipToDelete = join(this.tmpDir, `poc-${cveId}-${newId("dl")}.zip`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tempZipToDelete));
      zipToExtract = tempZipToDelete;
    }

    try {
      await this.extractArchiveSafely(zipToExtract, destDir);
    } finally {
      if (tempZipToDelete) {
        rmSync(tempZipToDelete, { force: true });
      }
    }

    const files = listFilesRecursive(destDir);
    const infoPath = join(destDir, "vuln_info.json");
    let vulnInfo: Record<string, unknown> | undefined;
    if (existsSync(infoPath)) {
      try {
        vulnInfo = JSON.parse(readFileSync(infoPath, "utf-8")) as Record<string, unknown>;
      } catch {
        // Ignore parse error
      }
    }
    const readmeCandidate = files.find((f) => /(?:^|\/)README(?:\.md|\.txt)?$/i.test(f));
    let readmePreview: string | undefined;
    if (readmeCandidate) {
      try {
        const text = readFileSync(join(destDir, readmeCandidate), "utf-8").trim();
        readmePreview = text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
      } catch {
        // Ignore
      }
    }

    return {
      cveId,
      source,
      destDir,
      files,
      ...(vulnInfo ? { vulnInfo } : {}),
      ...(readmePreview ? { readmePreview } : {}),
    };
  }
}

/**
 * Wrap `VollectionService` as a `VulnerabilityIntelPlugin` supporting both
 * Asset-bound programmatic CVE/PoC enrichment (`lookupComponent`) and direct
 * scoped `vollection` tool queries (`search` / `detail` / `extract_poc`), while
 * keeping raw offline bundle files isolated from Subagent shell access.
 */
export function createVollectionPlugin(service: VollectionService): VulnerabilityIntelPlugin {
  return {
    name: "vollection",
    label: "Vollection 漏洞与 PoC 库",
    description:
      "按资产组件或主动短词/CVE 编号检索已知漏洞并提取 PoC 到工作区/artifacts/（不直接暴露底层语料目录）。",
    getSkillPaths: () => [],
    getReadOnlyPaths: () => [],
    isActive: () => service.isEffectiveActive(),
    supportsCategory: (category) => !isBinaryCategory(category),
    // A scoped agent tool (`search` / `detail` / `extract_poc`) is exposed again, but the
    // raw offline corpus path stays sandboxed: LLM-driven narrowing (short tokens, CVE-ID
    // lookups, selective PoC extraction) is far more precise than the programmatic sync.
    createAgentTool: ({ workspace }) => {
      if (!service.isEffectiveActive()) return undefined;
      return createVollectionTool({ service, workspace });
    },
    getPromptSummary: () => {
      if (!service.isEffectiveActive()) return undefined;
      const status = service.getStatus();
      const modeDesc =
        status.bundle.installed && status.baseUrl
          ? "离线包 + 在线 API"
          : status.bundle.installed
            ? "离线包"
            : "在线 API";
      return (
        `- **漏洞情报库（\`vollection\` · ${modeDesc}）**：发现新组件/版本时调用 \`asset_update\`（或 \`record_fact\` 附带指纹），` +
        "系统会自动检索并解压匹配 PoC 至 `artifacts/vollection/<CVE-ID>/` 且全员广播；" +
        "同时保留 \`vollection\` 工具供主动核查：源码审计锁定可疑组件、平台/源码给出 CVE 编号、或需缩窄关键词时，" +
        "用 \`search\`（传核心短产品词而非带斜杠复合串）→ \`detail\` 核对影响版本 → \`extract_poc\` 按需解包；" +
        "系统只自动查询已确认的应用/插件组件，通用 Web 框架、运行时、代理与占位版本（如 0.1.0、9.5 (Alpha)）不会自动查库。"
      );
    },
    lookupComponent: async ({
      product,
      version,
      limit = 8,
      pocTargetDir,
    }): Promise<IntelAssetLookupResult | null> => {
      if (!service.isEffectiveActive()) return null;
      const cleanProduct = product.trim();
      if (!cleanProduct) return null;
      // A placeholder/derived version (`0.1.0`, `9.5 (Alpha)`) is not a reliable
      // range filter, but it must NOT cancel the lookup: LoLLMS really reports
      // `0.1.0` for its core lib. Query by product name instead of returning null,
      // otherwise the caller gets no intel at all for a known-CVE application.
      const rawVersion = version?.trim() || undefined;
      const cleanVersion = isWeakOrPlaceholderVersion(rawVersion) ? undefined : rawVersion;
      const cappedLimit = Math.max(1, Math.min(20, Math.floor(limit)));
      const fetchLimit = Math.max(20, cappedLimit * 3);
      const spacedVariant = /[-_]/.test(cleanProduct)
        ? cleanProduct.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim()
        : undefined;
      const queryVariants =
        spacedVariant && spacedVariant.toLowerCase() !== cleanProduct.toLowerCase()
          ? [cleanProduct, spacedVariant]
          : [cleanProduct];

      let bestModeUsed: string | undefined;
      let bestQueryUsed = cleanProduct;
      let strictItems: VollectionVulnerabilityItem[] = [];

      for (const queryVariant of queryVariants) {
        const res = await service.search({
          query: queryVariant,
          ...(cleanVersion ? { version: cleanVersion } : {}),
          limit: fetchLimit,
        });
        bestModeUsed = res.modeUsed;
        bestQueryUsed = res.query;
        strictItems = res.items.filter((item) =>
          matchesStrictComponentProduct(item, cleanProduct, cleanVersion),
        );
        if (strictItems.length > 0) break;
      }

      const status = service.getStatus();
      if (strictItems.length === 0 && status.mode !== "offline" && Boolean(status.baseUrl)) {
        for (const queryVariant of queryVariants) {
          try {
            const fullOnline = await service.search({
              query: queryVariant,
              ...(cleanVersion ? { version: cleanVersion } : {}),
              onlyCollected: false,
              mode: "online",
              limit: fetchLimit,
            });
            const filtered = fullOnline.items.filter((item) =>
              matchesStrictComponentProduct(item, cleanProduct, cleanVersion),
            );
            if (filtered.length > 0) {
              bestModeUsed = fullOnline.modeUsed;
              bestQueryUsed = fullOnline.query;
              strictItems = filtered;
              break;
            }
          } catch {
            // Fall through to OSV / empty return cleanly.
          }
        }
      }

      const hits: IntelVulnerabilityHit[] = strictItems.map((item) => {
        const pocSource = item.packagePath ?? item.pocRepo ?? undefined;
        return {
          cveId: item.cveId,
          ...(item.title ? { title: item.title } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(item.cvssScore !== null ? { cvssScore: item.cvssScore } : {}),
          ...(item.severity ? { severity: item.severity } : {}),
          hasPoc: Boolean(item.packagePath || item.pocRepo),
          ...(pocSource ? { pocSource } : {}),
          ...(item.packagePath ? { packagePath: item.packagePath } : {}),
          relevance: "strict" as const,
        };
      });

      if (cleanVersion && hits.length <= 2 && status.mode !== "offline" && !/\s/.test(cleanProduct) && cleanProduct.length >= 3) {
        const seenCves = new Set(hits.map((h) => h.cveId.toUpperCase()));
        const productRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(cleanProduct)}(?![a-z0-9])`, "i");
        for (const queryVariant of queryVariants) {
          if (/\s/.test(queryVariant)) continue;
          try {
            const osvItems = await service.searchOsvAdvisories({
              query: queryVariant,
              version: cleanVersion,
              limit: 4,
            });
            let addedOsv = 0;
            for (const adv of osvItems) {
              if (!adv.cveId || !productRe.test(adv.summary)) continue;
              const idKey = adv.cveId.toUpperCase();
              if (seenCves.has(idKey)) continue;
              seenCves.add(idKey);
              hits.push({
                cveId: adv.cveId,
                ...(adv.summary ? { title: adv.summary } : {}),
                ...(adv.severity ? { severity: adv.severity } : {}),
                hasPoc: false,
                // OSV fallback keeps the CVE ID against an already strict-matched
                // package, but it never carries PoC/version proof of its own.
                relevance: "loose" as const,
              });
              addedOsv += 1;
            }
            if (addedOsv > 0) break;
          } catch {
            // Ignore OSV lookup failure cleanly.
          }
        }
      }

      if (hits.length === 0) {
        return null;
      }

      const sortedHits = [...hits]
        .sort((a, b) => {
          const strictDiff =
            Number(b.relevance === "strict") - Number(a.relevance === "strict");
          if (strictDiff !== 0) return strictDiff;
          const pocDiff = Number(Boolean(b.hasPoc)) - Number(Boolean(a.hasPoc));
          if (pocDiff !== 0) return pocDiff;
          const cvssA = typeof a.cvssScore === "number" ? a.cvssScore : -1;
          const cvssB = typeof b.cvssScore === "number" ? b.cvssScore : -1;
          if (cvssA !== cvssB) return cvssB - cvssA;
          return b.cveId.localeCompare(a.cveId);
        })
        .slice(0, cappedLimit);

      if (pocTargetDir?.trim()) {
        let extractedCount = 0;
        for (const hit of sortedHits) {
          // Auto-extraction is a system action: only strict, version-backed hits
          // may write PoC archives into the shared workspace.
          if (hit.relevance !== "strict" || !hit.hasPoc || extractedCount >= 3) continue;
          const cveUpper = hit.cveId.trim().toUpperCase();
          if (!CVE_ID_RE.test(cveUpper)) continue;
          const existingDir = join(pocTargetDir, cveUpper);
          if (existsSync(existingDir)) {
            const existingFiles = listFilesRecursive(existingDir);
            if (existingFiles.length > 0) {
              hit.extractedDir = existingDir;
              hit.extractedFiles = existingFiles.filter((f) => f !== "vuln_info.json").slice(0, 6);
              extractedCount += 1;
              continue;
            }
          }
          try {
            const extracted = await service.extractPoc({
              cveId: cveUpper,
              workspace: pocTargetDir,
              outputDir: cveUpper,
            });
            hit.extractedDir = extracted.destDir;
            hit.extractedFiles = extracted.files.filter((f) => f !== "vuln_info.json").slice(0, 6);
            if (extracted.readmePreview) {
              hit.pocPreview = extracted.readmePreview.slice(0, 240);
            }
            extractedCount += 1;
          } catch {
            // Keep metadata (`hasPoc`) intact if PoC archive extraction fails or is unavailable.
          }
        }
      }

      return {
        query: bestQueryUsed,
        ...(cleanVersion ? { version: cleanVersion } : {}),
        ...(bestModeUsed ? { modeUsed: bestModeUsed } : {}),
        items: sortedHits,
      };
    },
  };
}
