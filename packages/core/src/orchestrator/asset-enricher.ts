import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isBinaryCategory } from "./category.ts";
import {
  awaitWithAbort,
  type AssetIntelSync,
} from "./asset-intel-sync.ts";
import {
  formatAssetComponent,
  hasIdentifiedBackendAssetMeta,
  mergeAssetComponents,
  normalizeAssetComponents,
  sanitizeFactAssetDetails,
} from "../graph/asset-meta.ts";
import type { GraphService } from "../graph/graph-service.ts";
import type { Asset, AssetComponent, AssetMeta, Fact } from "../types.ts";

const execFileAsync = promisify(execFile);

const DOCKER_SKILL_SCRIPTS_DIR = "/opt/suisei-skills/asset-discovery/scripts";
const HTTP_STANDARD_PORTS = new Set([80, 443, 3000, 5000, 7001, 8000, 8008, 8080, 8081, 8088, 8443, 8888, 9000, 9090]);
const TLS_HTTP_PORTS = new Set([443, 8443]);

const REVERSE_PROXY_RE = /^(?:nginx|openresty|envoy|caddy|haproxy|traefik)$/i;
const DATABASE_RE = /^(?:mysql|mariadb|mysql\/mariadb|postgresql|postgres|redis|memcached|mongodb|sqlite3?|clickhouse|elasticsearch)$/i;
const CMS_RE = /^(?:wordpress|drupal|joomla|magento|prestashop|typecho|discuz|dedecms|ghost|moodle)$/i;
const WEB_FRAMEWORK_RE =
  /^(?:spring(?:\s+boot)?|laravel|symfony|django|flask|fastapi|express|next\.?js|nuxt|rails|ruby on rails|thinkphp|struts|tornado|gin|fiber|asp\.net)$/i;
const NOISE_NUCLEI_TEMPLATE_RE =
  /^(?:tech-detect|http-missing-security-headers|favicon-detect|waf-detect|robots-txt|security-txt|options-method|caa-fingerprint|dns-waf-detect)$/i;
const NOISE_NUCLEI_NAME_RE =
  /^(?:wappalyzer|http missing security headers|security headers|tls\b|ssl\b)/i;
const CLEAN_VERSION_RE = /^v?([0-9]+(?:\.[0-9]+)+(?:[-._+][a-zA-Z0-9._-]+)?)$/;
const PREFIXED_VERSION_RE = /^[a-zA-Z0-9._-]{2,28}[/ ](?:v?)([0-9]+(?:\.[0-9]+)+(?:[-._+][a-zA-Z0-9._-]+)?)$/;

export interface AssetFingerprintProbeHttpEntry {
  target?: string;
  reachable?: boolean;
  final_url?: string;
  status?: number;
  title?: string;
  server?: string;
  proxy_layer?: { name: string; version?: string; raw?: string };
  components?: Array<{ name: string; version?: string; role?: string }>;
  recommended_record_fact?: {
    asset?: string;
    product?: string;
    version?: string;
    banner?: string;
    components?: Array<{ name: string; version?: string; role?: string }>;
  };
}

export interface AssetFingerprintProbeTcpEntry {
  host: string;
  port: number;
  service?: string;
  product?: string;
  version?: string;
  banner?: string;
}

export interface AssetFingerprintProbeReport {
  http?: AssetFingerprintProbeHttpEntry[];
  tcp_open?: AssetFingerprintProbeTcpEntry[];
}

export interface NucleiProbeFinding {
  templateId: string;
  name: string;
  severity: string;
  matchedAt?: string;
  matcher?: string;
  extracted?: string[];
  tags?: string[];
  cveIds?: string[];
}

export interface NucleiProbeReport {
  ok: boolean;
  timedOut?: boolean;
  mode?: string;
  target?: string;
  findingCount?: number;
  findings?: NucleiProbeFinding[];
  error?: string;
}

function extractPortFromUrlOrTarget(raw: string | undefined): number | undefined {
  const value = (raw ?? "").trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10);
      if (Number.isFinite(port) && port > 0) return port;
    }
    return parsed.protocol === "https:" ? 443 : 80;
  } catch {
    return undefined;
  }
}

export interface VerifiedNucleiCveEntry {
  cveId?: string;
  templateId: string;
  name: string;
  severity: string;
  matchedAt: string;
}

export interface AssetEnrichProbeRunner {
  runFingerprint(
    targets: string[],
    options: { deep?: boolean; timeoutMs: number; signal?: AbortSignal },
  ): Promise<AssetFingerprintProbeReport | null>;
  runNucleiTech(
    targetUrl: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<NucleiProbeReport | null>;
  runNucleiNetwork?(
    targetHostPort: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<NucleiProbeReport | null>;
  runNucleiCve?(
    targetUrl: string,
    options: { ids?: string[]; tags?: string[]; timeoutMs: number; signal?: AbortSignal },
  ): Promise<NucleiProbeReport | null>;
}

export interface AssetEnrichResult {
  assetId: string;
  updated: boolean;
  discoveredPorts: number;
  discoveredUrls: number;
  verifiedCves: number;
  addedFacts: Fact[];
}

export interface AssetAutoEnricherOptions {
  graph: GraphService;
  assetIntelSync?: AssetIntelSync;
  repoRoot?: string;
  pythonBin?: string;
  nucleiBin?: string;
  nucleiTemplatesDir?: string;
  fingerprintTimeoutMs?: number;
  nucleiTimeoutMs?: number;
  maxHttpTargetsPerAsset?: number;
  maxConcurrentEnrichments?: number;
  probeRunner?: AssetEnrichProbeRunner;
  onAssetEnriched?: (taskId: string, asset: Asset, factsAdded: Fact[]) => void;
  log?: (level: "info" | "warn" | "error", message: string, taskId?: string) => void;
}

function slugifyPathSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "target";
}

/**
 * Locate bundled `skills/asset-discovery/scripts/*` from either the local repo
 * workspace or the container image's `/opt/suisei-skills` installation path.
 */
export function resolveDiscoveryScriptPath(
  scriptName: "asset_fingerprint.py" | "nuclei_probe.py",
  repoRoot?: string,
): string | undefined {
  const candidates = [
    ...(repoRoot ? [join(repoRoot, "skills/asset-discovery/scripts", scriptName)] : []),
    join(process.cwd(), "skills/asset-discovery/scripts", scriptName),
    join(DOCKER_SKILL_SCRIPTS_DIR, scriptName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function inferComponentRole(name: string, tags?: readonly string[]): string | undefined {
  const clean = name.trim();
  if (!clean) return undefined;
  if (REVERSE_PROXY_RE.test(clean)) return "reverse-proxy";
  if (DATABASE_RE.test(clean)) return "database";
  if (CMS_RE.test(clean)) return "cms";
  if (WEB_FRAMEWORK_RE.test(clean)) return "web-framework";
  const lowerTags = new Set((tags ?? []).map((t) => t.trim().toLowerCase()));
  if (lowerTags.has("panel") || lowerTags.has("exposed-panels")) return "application";
  return undefined;
}

function cleanNucleiProductName(rawName: string): string {
  let cleaned = rawName.trim();
  if (!cleaned) return "";
  cleaned = cleaned.replace(/\s*(?:[-–:|]\s*|\s+)(?:Detection|Detect|Exposed\s+Panel|Login\s+Panel|Admin\s+Panel|Panel|Version|Exposure|Tech(?:nology)?)$/i, "");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  return cleaned;
}

function extractCleanNucleiVersion(extracted?: readonly string[]): string | undefined {
  if (!extracted || extracted.length === 0) return undefined;
  for (const item of extracted) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 36 || /\s/.test(trimmed)) continue;
    const direct = CLEAN_VERSION_RE.exec(trimmed);
    if (direct?.[1]) return direct[1];
    const prefixed = PREFIXED_VERSION_RE.exec(trimmed);
    if (prefixed?.[1]) return prefixed[1];
  }
  return undefined;
}

/**
 * Parse `nuclei_probe.py --mode tech` findings into deduplicated application/panel
 * components, primary product candidate, and optional inline CVE identifiers.
 */
export function parseNucleiTechFindings(report: NucleiProbeReport | null | undefined): {
  product?: string;
  version?: string;
  components: AssetComponent[];
  cveIds: string[];
  matchedUrls: string[];
} {
  if (!report || !Array.isArray(report.findings) || report.findings.length === 0) {
    return { components: [], cveIds: [], matchedUrls: [] };
  }

  let components: AssetComponent[] = [];
  const cveSet = new Set<string>();
  const urlSet = new Set<string>();
  let primaryProduct: string | undefined;
  let primaryVersion: string | undefined;

  for (const finding of report.findings) {
    const templateId = (finding.templateId ?? "").trim();
    const rawName = (finding.name ?? "").trim();
    if (finding.matchedAt && /^https?:\/\//i.test(finding.matchedAt)) {
      urlSet.add(finding.matchedAt.trim());
    }
    for (const cve of finding.cveIds ?? []) {
      if (typeof cve === "string" && /^CVE-\d{4}-\d{4,}$/i.test(cve.trim())) {
        cveSet.add(cve.trim().toUpperCase());
      }
    }

    if (!rawName || NOISE_NUCLEI_TEMPLATE_RE.test(templateId) || NOISE_NUCLEI_NAME_RE.test(rawName)) {
      continue;
    }

    const cleanedName = cleanNucleiProductName(rawName);
    if (!cleanedName || cleanedName.length < 2) continue;

    const version = extractCleanNucleiVersion(finding.extracted);
    const role = inferComponentRole(cleanedName, finding.tags);
    const comp: AssetComponent = {
      name: cleanedName,
      ...(version ? { version } : {}),
      ...(role ? { role } : {}),
    };
    components = mergeAssetComponents(components, [comp]);

    if (role !== "reverse-proxy" && role !== "database") {
      if (!primaryProduct || (!primaryVersion && version)) {
        primaryProduct = cleanedName;
        primaryVersion = version;
      }
    }
  }

  return {
    ...(primaryProduct ? { product: primaryProduct } : {}),
    ...(primaryVersion ? { version: primaryVersion } : {}),
    components,
    cveIds: Array.from(cveSet),
    matchedUrls: Array.from(urlSet),
  };
}

function classifyAssetTarget(asset: Asset): {
  probeTarget: string;
  isBareHost: boolean;
  explicitHttpUrl?: string;
} | null {
  const name = asset.name.trim();
  if (!name || /\s|\*/.test(name)) return null;

  if (/^https?:\/\//i.test(name)) {
    return { probeTarget: name, isBareHost: false, explicitHttpUrl: name };
  }

  // Match host:port (avoid confusing bare IPv6 without brackets unless bracketed [::1]:8080)
  const portMatch = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(name);
  if (portMatch?.[1] && portMatch[2]) {
    const port = Number.parseInt(portMatch[2], 10);
    if (Number.isFinite(port) && port > 0 && port <= 65535) {
      const explicitHttpUrl = HTTP_STANDARD_PORTS.has(port)
        ? `${TLS_HTTP_PORTS.has(port) ? "https" : "http"}://${name}/`
        : undefined;
      return {
        probeTarget: name,
        isBareHost: false,
        ...(explicitHttpUrl ? { explicitHttpUrl } : {}),
      };
    }
  }

  return { probeTarget: name, isBareHost: true };
}

function parseJsonFromStdout<T>(stdout: string): T | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

const CVE_ID_EXTRACT_RE = /\bCVE-\d{4}-\d{4,}\b/gi;
const CVE_INFRA_TAG_NOISE_RE =
  /^(?:nginx|openresty|envoy|caddy|haproxy|traefik|apache(?:\s+http\s+server)?|apache2|httpd|php|python3?|node(?:\.?js)?|gunicorn|uvicorn|openssh|debian|ubuntu|alpine|centos|redhat|rhel|fedora|linux|openssl|mariadb|mysql|mysql\/mariadb|postgresql|postgres|sqlite3?|redis|memcached|http\.server)$/i;
const VENDOR_PREFIX_RE = /^(?:apache|eclipse|oracle|microsoft|hashicorp|elastic|redhat)$/i;
const GENERIC_TAG_STOPWORDS = new Set([
  "server",
  "panel",
  "system",
  "web",
  "webui",
  "ui",
  "app",
  "http",
  "https",
  "service",
  "agent",
  "daemon",
  "runtime",
  "database",
  "library",
  "plugin",
  "application",
  "cms",
  "login",
  "admin",
  "detection",
  "detect",
  "edition",
  "community",
  "enterprise",
  "console",
  "dashboard",
  "manager",
]);

function deriveNucleiTagsFromName(rawName: string): string[] {
  const clean = rawName.trim();
  if (!clean || CVE_INFRA_TAG_NOISE_RE.test(clean)) return [];
  const words = clean
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
  if (words.length === 0) return [];

  const out: string[] = [];
  const addTag = (tag: string): void => {
    const t = tag.replace(/^-+|-+$/g, "");
    if (t.length >= 2 && !GENERIC_TAG_STOPWORDS.has(t) && !CVE_INFRA_TAG_NOISE_RE.test(t) && !out.includes(t)) {
      out.push(t);
    }
  };

  if (words.length === 1) {
    addTag(words[0]!);
    return out;
  }

  addTag(words.join("-"));
  if (words.length <= 3) {
    addTag(words.join(""));
  }
  if (VENDOR_PREFIX_RE.test(words[0]!) && words.length >= 2) {
    addTag(words.slice(1).join("-"));
  }
  const coreWords = words.filter((w) => !GENERIC_TAG_STOPWORDS.has(w) && !VENDOR_PREFIX_RE.test(w));
  if (coreWords.length > 0 && coreWords.length < words.length) {
    addTag(coreWords.join("-"));
    if (coreWords.length <= 2) {
      addTag(coreWords.join(""));
    }
  }
  return out;
}

/**
 * Derive bounded `--id` (CVE IDs) and `--tags` (application/component slugs) for
 * targeted `nuclei_probe.py --mode cve` verification from asset components and
 * `vollection` CVE facts, filtering generic runtime/proxy noise.
 */
export function extractNucleiCveLookupParams(input: {
  product?: string;
  components?: readonly AssetComponent[];
  assetIntelFacts?: readonly Fact[];
  extraCveIds?: readonly string[];
}): { ids: string[]; tags: string[] } {
  const idSet = new Set<string>();
  const tagSet = new Set<string>();

  for (const cve of input.extraCveIds ?? []) {
    const cleaned = cve.trim().toUpperCase();
    if (/^CVE-\d{4}-\d{4,}$/.test(cleaned)) {
      idSet.add(cleaned);
    }
  }
  for (const fact of input.assetIntelFacts ?? []) {
    const matches = fact.content.match(CVE_ID_EXTRACT_RE) ?? [];
    for (const m of matches) {
      idSet.add(m.toUpperCase());
    }
  }

  if (input.product) {
    for (const tag of deriveNucleiTagsFromName(input.product)) {
      tagSet.add(tag);
    }
  }
  for (const comp of normalizeAssetComponents(input.components ?? [])) {
    if (comp.role === "reverse-proxy" || comp.role === "database" || comp.role === "cache" || comp.role === "queue") {
      continue;
    }
    for (const tag of deriveNucleiTagsFromName(comp.name)) {
      tagSet.add(tag);
    }
  }

  return {
    ids: Array.from(idSet).slice(0, 25),
    tags: Array.from(tagSet).slice(0, 6),
  };
}

/**
 * Deduplicate verified vulnerability/CVE findings from `nuclei_probe.py --mode cve`.
 */
export function parseNucleiCveFindings(
  reports: readonly NucleiProbeReport[],
): VerifiedNucleiCveEntry[] {
  const entries: VerifiedNucleiCveEntry[] = [];
  const seen = new Set<string>();

  for (const rep of reports) {
    for (const finding of rep.findings ?? []) {
      const templateId = (finding.templateId ?? "").trim();
      const name = (finding.name ?? templateId).trim();
      const severity = (finding.severity ?? "info").trim().toLowerCase();
      const matchedAt = (finding.matchedAt ?? rep.target ?? "").trim();
      const primaryCve = (finding.cveIds ?? []).find((c) => /^CVE-\d{4}-\d{4,}$/i.test(c.trim()));
      const templateCve = /^CVE-\d{4}-\d{4,}$/i.test(templateId) ? templateId.toUpperCase() : undefined;
      const cveId = primaryCve ? primaryCve.trim().toUpperCase() : templateCve;

      if (!cveId && severity === "info") continue;
      const dedupKey = `${cveId ?? templateId}\0${matchedAt}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      entries.push({
        ...(cveId ? { cveId } : {}),
        templateId: templateId || cveId || "unknown",
        name: name || cveId || templateId,
        severity,
        matchedAt,
      });
    }
  }

  return entries;
}

export function createSubprocessProbeRunner(options?: {
  repoRoot?: string;
  pythonBin?: string;
  nucleiBin?: string;
  nucleiTemplatesDir?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}): AssetEnrichProbeRunner {
  const pythonBin = options?.pythonBin ?? "python3";
  const nucleiBin = options?.nucleiBin ?? process.env["NUCLEI_BIN"];
  const templatesDir = options?.nucleiTemplatesDir ?? process.env["NUCLEI_TEMPLATES_DIR"];

  const execNucleiProbe = async (
    targetUrl: string,
    modeArgs: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<NucleiProbeReport | null> => {
    const scriptPath = resolveDiscoveryScriptPath("nuclei_probe.py", options?.repoRoot);
    if (!scriptPath || !targetUrl) return null;

    // Leave real slack between the script's own `--max-time` and the process
    // kill: nuclei writes its JSON only after templates finish, so a kill at
    // `max-time + 2s` guarantees "Command failed" with no usable output.
    const maxTimeSec = Math.max(5, Math.floor(timeoutMs / 1000) - 8);
    const args = [
      scriptPath,
      targetUrl,
      ...modeArgs,
      "--timeout",
      "4",
      "--rate-limit",
      "10",
      "--concurrency",
      "10",
      "--max-time",
      String(maxTimeSec),
      ...(nucleiBin ? ["--nuclei-bin", nucleiBin] : []),
      ...(templatesDir ? ["--templates-dir", templatesDir] : []),
    ];
    try {
      const { stdout } = await execFileAsync(pythonBin, args, {
        timeout: Math.max(8000, timeoutMs + 10_000),
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      return parseJsonFromStdout<NucleiProbeReport>(stdout);
    } catch (err) {
      const execErr = err as { stdout?: string; name?: string; message?: string };
      if (typeof execErr.stdout === "string") {
        const parsed = parseJsonFromStdout<NucleiProbeReport>(execErr.stdout);
        // `nuclei_probe.py` exits 1 both when it genuinely failed and when it hit
        // its own `--max-time` **with usable output** (`ok:false, timedOut:true`).
        // The latter is a normal, expected outcome for a slow target — treating it
        // as a failure discarded every partial finding and logged a warning each
        // time. Accept any well-formed report that carries a target/mode.
        if (parsed && (parsed.ok || (parsed.findings?.length ?? 0) > 0 || parsed.timedOut)) {
          return parsed;
        }
        if (parsed && typeof parsed.mode === "string" && !parsed.error) {
          return parsed;
        }
        if (parsed?.error) {
          return null;
        }
      }
      if (execErr.name !== "AbortError") {
        options?.log?.("warn", `[asset-enrich] nuclei_probe skipped for ${targetUrl}: ${execErr.message ?? String(err)}`);
      }
      return null;
    }
  };

  return {
    async runFingerprint(targets, runOpts) {
      const scriptPath = resolveDiscoveryScriptPath("asset_fingerprint.py", options?.repoRoot);
      if (!scriptPath || targets.length === 0) return null;

      const args = [
        scriptPath,
        ...targets,
        ...(runOpts.deep !== false ? ["--deep"] : []),
        "--timeout",
        "2",
        "--threads",
        "8",
        "--json",
      ];
      try {
        const { stdout } = await execFileAsync(pythonBin, args, {
          timeout: Math.max(2000, runOpts.timeoutMs),
          maxBuffer: 4 * 1024 * 1024,
          ...(runOpts.signal ? { signal: runOpts.signal } : {}),
        });
        return parseJsonFromStdout<AssetFingerprintProbeReport>(stdout);
      } catch (err) {
        const execErr = err as { stdout?: string; name?: string; message?: string };
        if (typeof execErr.stdout === "string") {
          const parsed = parseJsonFromStdout<AssetFingerprintProbeReport>(execErr.stdout);
          if (parsed) return parsed;
        }
        if (execErr.name !== "AbortError") {
          options?.log?.("warn", `[asset-enrich] asset_fingerprint skipped: ${execErr.message ?? String(err)}`);
        }
        return null;
      }
    },

    async runNucleiTech(targetUrl, runOpts) {
      return execNucleiProbe(targetUrl, ["--mode", "tech"], runOpts.timeoutMs, runOpts.signal);
    },

    async runNucleiNetwork(targetHostPort, runOpts) {
      return execNucleiProbe(targetHostPort, ["--mode", "network"], runOpts.timeoutMs, runOpts.signal);
    },

    async runNucleiCve(targetUrl, runOpts) {
      const ids = (runOpts.ids ?? []).map((id) => id.trim()).filter(Boolean).slice(0, 25);
      const tags = (runOpts.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 6);
      if (ids.length === 0 && tags.length === 0) return null;

      const mergedFindings: NucleiProbeFinding[] = [];
      const seen = new Set<string>();
      const collect = (rep: NucleiProbeReport | null) => {
        if (!rep?.findings) return;
        for (const f of rep.findings) {
          const key = `${f.templateId}\0${f.matchedAt ?? ""}\0${f.matcher ?? ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          mergedFindings.push(f);
        }
      };

      // Run --id and --tags separately because Nuclei treats `-id` + `-tags` as AND.
      if (ids.length > 0 && !runOpts.signal?.aborted) {
        collect(
          await execNucleiProbe(
            targetUrl,
            ["--mode", "cve", "--id", ids.join(",")],
            runOpts.timeoutMs,
            runOpts.signal,
          ),
        );
      }
      if (tags.length > 0 && !runOpts.signal?.aborted) {
        collect(
          await execNucleiProbe(
            targetUrl,
            ["--mode", "cve", "--tags", tags.join(",")],
            runOpts.timeoutMs,
            runOpts.signal,
          ),
        );
      }

      return {
        ok: true,
        mode: "cve",
        target: targetUrl,
        findingCount: mergedFindings.length,
        findings: mergedFindings,
      };
    },
  };
}

function buildComponentSignature(asset: Asset): string {
  const prod = typeof asset.meta["product"] === "string" ? asset.meta["product"].trim() : "";
  const ver = typeof asset.meta["version"] === "string" ? asset.meta["version"].trim() : "";
  const comps = normalizeAssetComponents(asset.meta["components"]).map(
    (c) => `${c.name.toLowerCase()}@${c.version ?? ""}`,
  );
  comps.sort();
  return `${prod.toLowerCase()}@${ver}|${comps.join(",")}`;
}

/**
 * Determine whether an Asset is eligible for targeted `nuclei_probe.py --mode cve`
 * verification (requires identified components or prior discovery endpoints,
 * deduplicated by asset name, restart generation, and component signature).
 */
export function shouldRunAutoNucleiCve(
  asset: Asset,
  facts?: readonly Fact[],
  category?: string,
): boolean {
  if (isBinaryCategory(category)) return false;
  if (asset.kind !== "host" && asset.kind !== "url" && asset.kind !== "domain") return false;
  if (asset.meta["container_status"] === "stopped") return false;
  const targetInfo = classifyAssetTarget(asset);
  if (!targetInfo) return false;

  const hasEndpoint =
    Boolean(targetInfo.explicitHttpUrl) ||
    (Array.isArray(asset.meta["discovered_urls"]) && asset.meta["discovered_urls"].length > 0) ||
    (Array.isArray(asset.meta["open_ports"]) && asset.meta["open_ports"].length > 0) ||
    !targetInfo.isBareHost;
  if (!hasEndpoint && !shouldAutoEnrichAsset(asset, facts, category)) {
    return false;
  }

  const restartedAt =
    typeof asset.meta["container_restarted_at"] === "string"
      ? asset.meta["container_restarted_at"]
      : "";
  const sig = `${asset.name}\0${restartedAt}\0${buildComponentSignature(asset)}`;
  const prevCveSig =
    typeof asset.meta["auto_nuclei_cve_sig"] === "string" ? asset.meta["auto_nuclei_cve_sig"] : "";
  if (prevCveSig === sig) {
    return false;
  }

  if (shouldAutoEnrichAsset(asset, facts, category)) {
    return true;
  }
  const prod = typeof asset.meta["product"] === "string" ? asset.meta["product"] : undefined;
  const comps = normalizeAssetComponents(asset.meta["components"]);
  const intelFacts = (facts ?? []).filter((f) => f.assetId === asset.id && f.path.startsWith("intel/"));
  const params = extractNucleiCveLookupParams({
    ...(prod ? { product: prod } : {}),
    components: comps,
    assetIntelFacts: intelFacts,
  });
  return params.ids.length > 0 || params.tags.length > 0;
}

/**
 * Determine whether an Asset is eligible for automatic discovery/fingerprinting
 * (`asset_fingerprint.py` port+HTTP discovery + `nuclei_probe.py --mode tech`).
 */
export function shouldAutoEnrichAsset(
  asset: Asset,
  _facts?: readonly Fact[],
  category?: string,
): boolean {
  if (isBinaryCategory(category)) return false;
  if (asset.kind !== "host" && asset.kind !== "url" && asset.kind !== "domain") return false;
  if (asset.meta["container_status"] === "stopped") return false;
  if (!classifyAssetTarget(asset)) return false;

  const restartedAt =
    typeof asset.meta["container_restarted_at"] === "string"
      ? asset.meta["container_restarted_at"]
      : "";
  const prevEnrichedName =
    typeof asset.meta["auto_enriched_for"] === "string" ? asset.meta["auto_enriched_for"] : "";
  const prevEnrichedRestart =
    typeof asset.meta["auto_enriched_restarted_at"] === "string"
      ? asset.meta["auto_enriched_restarted_at"]
      : "";
  if (prevEnrichedName === asset.name && prevEnrichedRestart === restartedAt) {
    return false;
  }

  // Already carries concrete application/framework fingerprint: skip re-probing.
  if (hasIdentifiedBackendAssetMeta(asset.meta)) {
    return false;
  }

  return true;
}

/**
 * Programmatic asset discovery & fingerprinting service:
 * - Bare IP/hostname: TCP port discovery + HTTP service upgrade via `asset_fingerprint.py`
 * - HTTP endpoints (`http://...`, `host:port`, or discovered HTTP ports): `nuclei_probe.py --mode tech`
 * - Updates Asset (`open_ports`, `discovered_urls`, `product`, `version`, `banner`, `components`)
 * - Writes `asset/enrich-...` anchored Fact + triggers `AssetIntelSync` (`vollection` CVE/PoC lookup)
 */
export class AssetAutoEnricher {
  private readonly options: AssetAutoEnricherOptions;
  private readonly probeRunner: AssetEnrichProbeRunner;
  private readonly inFlightByKey = new Map<string, Promise<AssetEnrichResult>>();
  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(options: AssetAutoEnricherOptions) {
    this.options = options;
    this.probeRunner =
      options.probeRunner ??
      createSubprocessProbeRunner({
        ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
        ...(options.pythonBin ? { pythonBin: options.pythonBin } : {}),
        ...(options.nucleiBin ? { nucleiBin: options.nucleiBin } : {}),
        ...(options.nucleiTemplatesDir ? { nucleiTemplatesDir: options.nucleiTemplatesDir } : {}),
        log: (level, message) => options.log?.(level, message),
      });
  }

  private async withSemaphore<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    const limit = Math.max(1, this.options.maxConcurrentEnrichments ?? 2);
    if (this.activeCount >= limit) {
      await awaitWithAbort(
        new Promise<void>((resolve) => {
          this.waitQueue.push(resolve);
        }),
        signal,
      );
      if (signal?.aborted) return undefined;
    }
    this.activeCount += 1;
    try {
      return await fn();
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      const next = this.waitQueue.shift();
      next?.();
    }
  }

  /**
   * Kick off non-blocking background enrichment when a new bare-IP / un-fingerprinted
   * Asset is created via UI/API or `record_fact`.
   */
  scheduleForAsset(
    asset: Asset,
    context?: { taskId?: string; category?: string },
  ): void {
    const taskId = context?.taskId ?? asset.taskId ?? undefined;
    const facts = taskId ? this.options.graph.listFacts(taskId) : undefined;
    if (
      !shouldAutoEnrichAsset(asset, facts, context?.category) &&
      !shouldRunAutoNucleiCve(asset, facts, context?.category)
    ) {
      return;
    }
    void this.enrichSingleAsset(asset.id, {
      ...(taskId ? { taskId } : {}),
      ...(context?.category ? { category: context.category } : {}),
    });
  }

  /**
   * Enrich all eligible Assets associated with `taskId` (port+tech discovery
   * followed by `AssetIntelSync` and targeted `nuclei --mode cve` verification
   * immediately before `Planner.plan`).
   */
  async enrichTaskAssets(
    taskId: string,
    category?: string,
    signal?: AbortSignal,
  ): Promise<number> {
    if (signal?.aborted || isBinaryCategory(category)) return 0;
    const assets = this.options.graph.listTaskAssets(taskId);
    const facts = this.options.graph.listFacts(taskId);
    const eligible = assets.filter(
      (asset) =>
        shouldAutoEnrichAsset(asset, facts, category) ||
        shouldRunAutoNucleiCve(asset, facts, category),
    );
    if (eligible.length === 0) return 0;

    const results = await awaitWithAbort(
      Promise.all(
        eligible.map((asset) =>
          this.enrichSingleAsset(asset.id, {
            taskId,
            ...(category ? { category } : {}),
            ...(signal ? { signal } : {}),
          }),
        ),
      ),
      signal,
    );
    return (results ?? []).filter(
      (r) => r.updated || r.verifiedCves > 0 || r.addedFacts.length > 0,
    ).length;
  }

  /**
   * Run port+HTTP discovery, Nuclei tech detection, and targeted Nuclei CVE
   * verification for a single Asset, merging metadata/components and chaining
   * `AssetIntelSync`.
   */
  async enrichSingleAsset(
    assetId: string,
    context?: { taskId?: string; category?: string; signal?: AbortSignal },
  ): Promise<AssetEnrichResult> {
    const empty: AssetEnrichResult = {
      assetId,
      updated: false,
      discoveredPorts: 0,
      discoveredUrls: 0,
      verifiedCves: 0,
      addedFacts: [],
    };
    const initialAsset = this.options.graph.getAsset(assetId);
    if (!initialAsset || context?.signal?.aborted) {
      return empty;
    }

    const effectiveTaskId = context?.taskId ?? initialAsset.taskId ?? undefined;
    const facts = effectiveTaskId ? this.options.graph.listFacts(effectiveTaskId) : undefined;
    const needsDiscovery = shouldAutoEnrichAsset(initialAsset, facts, context?.category);
    const needsCveScan = shouldRunAutoNucleiCve(initialAsset, facts, context?.category);
    if (!needsDiscovery && !needsCveScan) {
      return empty;
    }

    const restartedAt =
      typeof initialAsset.meta["container_restarted_at"] === "string"
        ? initialAsset.meta["container_restarted_at"]
        : "";
    const flightKey = `${assetId}\0${initialAsset.name}\0${restartedAt}\0${buildComponentSignature(initialAsset)}`;
    const existingFlight = this.inFlightByKey.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    let work!: Promise<AssetEnrichResult>;
    work = (async (): Promise<AssetEnrichResult> => {
      try {
        const result = await this.withSemaphore(
          () =>
            this.executeProbeAndUpdate(
              initialAsset,
              effectiveTaskId,
              context?.category,
              context?.signal,
              needsDiscovery,
              needsCveScan,
            ),
          context?.signal,
        );
        return result ?? empty;
      } finally {
        if (this.inFlightByKey.get(flightKey) === work) {
          this.inFlightByKey.delete(flightKey);
        }
      }
    })();

    this.inFlightByKey.set(flightKey, work);
    return work;
  }

  private async executeProbeAndUpdate(
    initialAsset: Asset,
    taskId: string | undefined,
    category: string | undefined,
    signal: AbortSignal | undefined,
    needsDiscovery: boolean,
    needsCveScan: boolean,
  ): Promise<AssetEnrichResult> {
    const empty: AssetEnrichResult = {
      assetId: initialAsset.id,
      updated: false,
      discoveredPorts: 0,
      discoveredUrls: 0,
      verifiedCves: 0,
      addedFacts: [],
    };
    const targetInfo = classifyAssetTarget(initialAsset);
    if (!targetInfo || signal?.aborted) {
      return empty;
    }

    let tcpOpen: AssetFingerprintProbeTcpEntry[] = [];
    let httpReachable: AssetFingerprintProbeHttpEntry[] = [];
    let httpUrls: string[] = [];
    const nucleiTechReports: NucleiProbeReport[] = [];

    if (needsDiscovery) {
      const fpReport = await this.probeRunner.runFingerprint([targetInfo.probeTarget], {
        deep: true,
        timeoutMs: Math.max(3000, this.options.fingerprintTimeoutMs ?? 15_000),
        ...(signal ? { signal } : {}),
      });

      tcpOpen = (fpReport?.tcp_open ?? []).filter((e) => Number.isFinite(e.port) && e.port > 0);
      httpReachable = (fpReport?.http ?? []).filter((h) => h.reachable);

      // Only ports the fingerprint probe actually classified as HTTP *services*
      // are worth a Nuclei tech pass. Falling back to "standard HTTP port"
      // guesses makes every non-listening `:80` cost a full ~20s nuclei timeout
      // (`Command failed`) with zero information gain.
      const unreachableHttpPorts = new Set<number>();
      for (const h of fpReport?.http ?? []) {
        if (h.reachable) continue;
        const port = extractPortFromUrlOrTarget(h.final_url ?? h.target);
        if (port !== undefined) unreachableHttpPorts.add(port);
      }

      // Collect deduplicated HTTP candidate URLs for Nuclei `--mode tech`
      const httpUrlSet = new Set<string>();
      for (const h of httpReachable) {
        const candidate = (h.final_url || h.target || "").trim();
        if (/^https?:\/\//i.test(candidate)) {
          httpUrlSet.add(candidate);
        }
      }
      for (const tcp of tcpOpen) {
        if (tcp.service !== "http" || unreachableHttpPorts.has(tcp.port)) {
          continue;
        }
        const scheme = TLS_HTTP_PORTS.has(tcp.port) ? "https" : "http";
        const candidate = `${scheme}://${tcp.host}:${tcp.port}/`;
        const alreadyCovered = Array.from(httpUrlSet).some((u) => {
          try {
            const parsed = new URL(u);
            const defaultPort = parsed.protocol === "https:" ? 443 : 80;
            const actualPort = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
            return actualPort === tcp.port;
          } catch {
            return false;
          }
        });
        if (!alreadyCovered) {
          httpUrlSet.add(candidate);
        }
      }
      if (httpUrlSet.size === 0 && targetInfo.explicitHttpUrl && httpReachable.length > 0) {
        // Only keep the explicit URL when discovery actually reached something;
        // an unreachable target must not fall back to a guaranteed-to-fail probe.
        httpUrlSet.add(targetInfo.explicitHttpUrl);
      }

      const maxHttpTargets = Math.max(1, this.options.maxHttpTargetsPerAsset ?? 4);
      httpUrls = Array.from(httpUrlSet).slice(0, maxHttpTargets);

      for (const url of httpUrls) {
        if (signal?.aborted) break;
        const rep = await this.probeRunner.runNucleiTech(url, {
          timeoutMs: Math.max(5000, this.options.nucleiTimeoutMs ?? 25_000),
          ...(signal ? { signal } : {}),
        });
        if (rep && (rep.ok || (rep.findings?.length ?? 0) > 0)) {
          nucleiTechReports.push(rep);
        }
      }

      if (this.probeRunner.runNucleiNetwork) {
        const coveredHttpPorts = new Set<number>(
          httpUrls
            .map((u) => extractPortFromUrlOrTarget(u))
            .filter((p): p is number => p !== undefined),
        );
        const unknownTcpTargets = tcpOpen
          .filter(
            (p) =>
              !p.product &&
              p.service !== "http" &&
              !coveredHttpPorts.has(p.port),
          )
          .slice(0, 2);
        for (const tcpTarget of unknownTcpTargets) {
          if (signal?.aborted) break;
          const rep = await this.probeRunner.runNucleiNetwork(
            `${tcpTarget.host}:${tcpTarget.port}`,
            {
              timeoutMs: Math.max(5000, this.options.nucleiTimeoutMs ?? 20_000),
              ...(signal ? { signal } : {}),
            },
          );
          if (rep && (rep.ok || (rep.findings?.length ?? 0) > 0)) {
            nucleiTechReports.push(rep);
          }
        }
      }
    } else {
      const urlSet = new Set<string>();
      if (Array.isArray(initialAsset.meta["discovered_urls"])) {
        for (const u of initialAsset.meta["discovered_urls"]) {
          if (typeof u === "string" && /^https?:\/\//i.test(u)) urlSet.add(u);
        }
      }
      if (targetInfo.explicitHttpUrl) {
        urlSet.add(targetInfo.explicitHttpUrl);
      }
      const maxHttpTargets = Math.max(1, this.options.maxHttpTargetsPerAsset ?? 4);
      httpUrls = Array.from(urlSet).slice(0, maxHttpTargets);
    }

    // Re-read latest asset state to avoid clobbering concurrent updates
    const latestAsset = this.options.graph.getAsset(initialAsset.id);
    if (!latestAsset) {
      return empty;
    }

    let mergedComponents = mergeAssetComponents(latestAsset.meta["components"], []);
    let primaryProduct =
      typeof latestAsset.meta["product"] === "string" && latestAsset.meta["product"].trim()
        ? latestAsset.meta["product"].trim()
        : undefined;
    let primaryVersion =
      typeof latestAsset.meta["version"] === "string" && latestAsset.meta["version"].trim()
        ? latestAsset.meta["version"].trim()
        : undefined;
    let primaryBanner =
      typeof latestAsset.meta["banner"] === "string" && latestAsset.meta["banner"].trim()
        ? latestAsset.meta["banner"].trim()
        : undefined;
    const discoveredCves = new Set<string>();

    if (needsDiscovery) {
      for (const h of httpReachable) {
        if (Array.isArray(h.components) && h.components.length > 0) {
          mergedComponents = mergeAssetComponents(mergedComponents, h.components);
        }
        const rec = h.recommended_record_fact;
        if (rec?.components?.length) {
          mergedComponents = mergeAssetComponents(mergedComponents, rec.components);
        }
        if (rec?.product && !primaryProduct) {
          primaryProduct = rec.product;
          if (rec?.version) primaryVersion = rec.version;
        }
        if ((rec?.banner || h.title) && !primaryBanner) {
          primaryBanner = rec?.banner ?? h.title;
        }
      }

      for (const rep of nucleiTechReports) {
        const parsed = parseNucleiTechFindings(rep);
        if (parsed.components.length > 0) {
          mergedComponents = mergeAssetComponents(mergedComponents, parsed.components);
        }
        if (parsed.product) {
          if (
            !primaryProduct ||
            (!primaryVersion &&
              parsed.version &&
              parsed.product.toLowerCase() === primaryProduct.toLowerCase())
          ) {
            primaryProduct = parsed.product;
            if (parsed.version) primaryVersion = parsed.version;
          }
        }
        for (const cve of parsed.cveIds) {
          discoveredCves.add(cve);
        }
      }

      for (const tcp of tcpOpen) {
        if (tcp.product) {
          const role = DATABASE_RE.test(tcp.product) ? "database" : "service";
          mergedComponents = mergeAssetComponents(mergedComponents, [
            {
              name: tcp.product,
              ...(tcp.version ? { version: tcp.version } : {}),
              role,
            },
          ]);
          if (!primaryProduct && httpReachable.length === 0 && nucleiTechReports.length === 0) {
            primaryProduct = tcp.product;
            if (tcp.version) primaryVersion = tcp.version;
          }
        }
        if (tcp.banner && !primaryBanner && httpReachable.length === 0) {
          primaryBanner = tcp.banner;
        }
      }
    }

    const sanitized = sanitizeFactAssetDetails({
      assetName: latestAsset.name,
      assetKind: latestAsset.kind,
      existingMeta: latestAsset.meta,
      factPath: "asset/enrich",
      factContent: [primaryProduct, ...mergedComponents.map(formatAssetComponent)].filter(Boolean).join(", "),
      ...(primaryProduct ? { product: primaryProduct } : {}),
      ...(primaryVersion ? { version: primaryVersion } : {}),
      ...(primaryBanner ? { banner: primaryBanner } : {}),
      ...(mergedComponents.length > 0 ? { components: mergedComponents } : {}),
    });

    const compactPorts = tcpOpen.map((p) => ({
      port: p.port,
      ...(p.service ? { service: p.service } : {}),
      ...(p.product ? { product: p.product } : {}),
      ...(p.version ? { version: p.version } : {}),
    }));
    const compactUrls = Array.from(
      new Set([
        ...httpReachable.map((h) => h.final_url || h.target || "").filter(Boolean),
        ...httpUrls,
      ]),
    );

    const restartedAt =
      typeof latestAsset.meta["container_restarted_at"] === "string"
        ? latestAsset.meta["container_restarted_at"]
        : undefined;
    let updatedAsset = latestAsset;
    if (needsDiscovery) {
      const nextMeta: AssetMeta = {
        ...latestAsset.meta,
        auto_enriched_for: latestAsset.name,
        auto_enriched_at: new Date().toISOString(),
        ...(restartedAt ? { auto_enriched_restarted_at: restartedAt } : {}),
        ...(compactPorts.length > 0 ? { open_ports: compactPorts } : {}),
        ...(compactUrls.length > 0 ? { discovered_urls: compactUrls } : {}),
      };

      const reachableAny =
        tcpOpen.length > 0 ||
        httpReachable.length > 0 ||
        nucleiTechReports.some((r) => (r.findings?.length ?? 0) > 0);
      updatedAsset = this.options.graph.updateAsset(latestAsset.id, {
        ...(reachableAny &&
        latestAsset.state === "unknown" &&
        latestAsset.meta["container_status"] !== "stopped"
          ? { state: "alive" }
          : {}),
        meta: nextMeta,
        ...(sanitized.product ? { product: sanitized.product } : {}),
        ...(sanitized.version ? { version: sanitized.version } : {}),
        ...(sanitized.banner ? { banner: sanitized.banner } : {}),
        ...(sanitized.components && sanitized.components.length > 0 ? { components: sanitized.components } : {}),
      });
    }

    const addedFacts: Fact[] = [];
    const slug = slugifyPathSegment(updatedAsset.name);
    const latestTask = taskId ? this.options.graph.getTask(taskId) : undefined;
    const taskWritable = Boolean(
      taskId &&
        latestTask &&
        latestTask.status !== "stopped" &&
        latestTask.status !== "completed" &&
        latestTask.status !== "finished",
    );

    const hasDiscoveryFindings =
      needsDiscovery &&
      (compactPorts.length > 0 ||
        compactUrls.length > 0 ||
        Boolean(sanitized.product) ||
        (sanitized.components?.length ?? 0) > 0 ||
        discoveredCves.size > 0);

    if (taskId && taskWritable && hasDiscoveryFindings) {
      const parts: string[] = [`资产 ${updatedAsset.name} 自动指纹补全完成:`];
      if (compactPorts.length > 0) {
        parts.push(
          `开放端口=[${compactPorts
            .map((p) =>
              p.product
                ? `${p.port}/${p.service ?? "tcp"} (${p.product}${p.version ? ` ${p.version}` : ""})`
                : `${p.port}/${p.service ?? "tcp"}`,
            )
            .join(", ")}]`,
        );
      }
      if (compactUrls.length > 0) {
        parts.push(`HTTP入口=[${compactUrls.join(", ")}]`);
      }
      if (sanitized.product) {
        parts.push(`主产品=${sanitized.product}${sanitized.version ? ` ${sanitized.version}` : ""}`);
      }
      if (sanitized.components && sanitized.components.length > 0) {
        parts.push(`识别组件=[${sanitized.components.map(formatAssetComponent).join(", ")}]`);
      }
      if (discoveredCves.size > 0) {
        parts.push(`Nuclei命中CVE=[${Array.from(discoveredCves).join(", ")}]`);
      }

      const enrichFact = await this.options.graph.addAnchoredFactAsync({
        taskId,
        content: parts.join(" "),
        path: `asset/enrich-${slug}`,
        assetId: updatedAsset.id,
        origin: "system",
        discoveredBy: "asset-enrich",
        edgeDescription: `资产 ${updatedAsset.name} 自动端口与 Nuclei 指纹识别`,
        edgeCreator: "system",
      });
      if (enrichFact) {
        addedFacts.push(enrichFact);
      }
    }

    let assetIntelFacts: Fact[] = [];
    if (taskId && taskWritable && this.options.assetIntelSync) {
      const syncRes = await this.options.assetIntelSync.syncForAsset(
        taskId,
        updatedAsset.id,
        category,
        signal,
      );
      addedFacts.push(...syncRes.addedFacts);
      assetIntelFacts = syncRes.assetIntelFacts;
    }

    // Targeted Nuclei `--mode cve` verification after product/component + vollection CVE isolation
    let verifiedCvesCount = 0;
    if (needsCveScan && this.probeRunner.runNucleiCve && !signal?.aborted) {
      const latestForCve = this.options.graph.getAsset(updatedAsset.id) ?? updatedAsset;
      const cveSig = `${latestForCve.name}\0${restartedAt ?? ""}\0${buildComponentSignature(latestForCve)}`;
      const cveTargets =
        compactUrls.length > 0
          ? compactUrls
          : compactPorts.length > 0
            ? compactPorts.map((p) => `${targetInfo.probeTarget}:${p.port}`).slice(0, 2)
            : !needsDiscovery && !targetInfo.isBareHost
              ? [targetInfo.explicitHttpUrl ?? targetInfo.probeTarget]
              : [];

      const cveParams = extractNucleiCveLookupParams({
        ...(sanitized.product ? { product: sanitized.product } : {}),
        ...(sanitized.components
          ? { components: sanitized.components }
          : { components: normalizeAssetComponents(latestForCve.meta["components"]) }),
        assetIntelFacts,
        extraCveIds: Array.from(discoveredCves),
      });

      const cveReports: NucleiProbeReport[] = [];
      if (cveTargets.length > 0 && (cveParams.ids.length > 0 || cveParams.tags.length > 0)) {
        for (const cveTarget of cveTargets) {
          if (signal?.aborted) break;
          const rep = await this.probeRunner.runNucleiCve(cveTarget, {
            ids: cveParams.ids,
            tags: cveParams.tags,
            timeoutMs: Math.max(5000, this.options.nucleiTimeoutMs ?? 25_000),
            ...(signal ? { signal } : {}),
          });
          if (rep && (rep.ok || (rep.findings?.length ?? 0) > 0)) {
            cveReports.push(rep);
          }
        }
      }

      const verifiedEntries = parseNucleiCveFindings(cveReports);
      verifiedCvesCount = verifiedEntries.length;
      const existingVerified = Array.isArray(latestForCve.meta["verified_cves"])
        ? (latestForCve.meta["verified_cves"] as VerifiedNucleiCveEntry[])
        : [];
      const mergedVerified = [...existingVerified];
      for (const entry of verifiedEntries) {
        if (
          !mergedVerified.some(
            (e) =>
              (e.cveId ?? e.templateId) === (entry.cveId ?? entry.templateId) &&
              e.matchedAt === entry.matchedAt,
          )
        ) {
          mergedVerified.push(entry);
        }
      }

      updatedAsset = this.options.graph.updateAsset(latestForCve.id, {
        ...(verifiedEntries.length > 0 &&
        latestForCve.state === "unknown" &&
        latestForCve.meta["container_status"] !== "stopped"
          ? { state: "alive" }
          : {}),
        meta: {
          ...latestForCve.meta,
          auto_nuclei_cve_sig: cveSig,
          auto_nuclei_cve_at: new Date().toISOString(),
          ...(mergedVerified.length > 0 ? { verified_cves: mergedVerified } : {}),
        },
      });

      if (taskId && taskWritable && verifiedEntries.length > 0) {
        const hitSummaries = verifiedEntries
          .slice(0, 8)
          .map(
            (v) =>
              `[${v.severity.toUpperCase()}] ${v.cveId ?? v.templateId} (${v.name}) @ ${v.matchedAt}`,
          );
        const cveFact = await this.options.graph.addAnchoredFactAsync({
          taskId,
          content: `Nuclei 定向 CVE 验证命中（${updatedAsset.name}）:\n- ${hitSummaries.join("\n- ")}`,
          path: `intel/nuclei-${slug}`,
          assetId: updatedAsset.id,
          origin: "system",
          discoveredBy: "nuclei",
          edgeDescription: `资产 ${updatedAsset.name} 定向 Nuclei CVE 验证`,
          edgeCreator: "system",
        });
        if (cveFact) {
          addedFacts.push(cveFact);
        }
        this.options.log?.(
          "info",
          `[asset-enrich/nuclei-cve] 资产 ${updatedAsset.name} 实测命中 ${verifiedEntries.length} 条 CVE，已写入图谱并广播`,
          taskId,
        );
      }
    }

    if (taskId && hasDiscoveryFindings) {
      this.options.log?.(
        "info",
        `[asset-enrich] 资产 ${updatedAsset.name} 自动补全完成（端口 ${compactPorts.length}，HTTP ${compactUrls.length}，组件 ${sanitized.components?.length ?? 0}${sanitized.product ? `，主产品 ${sanitized.product}` : ""}）`,
        taskId,
      );
    }

    if (taskId && addedFacts.length > 0) {
      this.options.onAssetEnriched?.(taskId, updatedAsset, addedFacts);
    }

    return {
      assetId: updatedAsset.id,
      updated: hasDiscoveryFindings || verifiedCvesCount > 0 || addedFacts.length > 0,
      discoveredPorts: compactPorts.length,
      discoveredUrls: compactUrls.length,
      verifiedCves: verifiedCvesCount,
      addedFacts,
    };
  }
}
