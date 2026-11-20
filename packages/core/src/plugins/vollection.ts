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
import type { VollectionLookupMode } from "../types.ts";
import { createVollectionTool } from "./vollection-tool.ts";
import type { VulnerabilityIntelPlugin } from "./types.ts";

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
  getConfig: () => { baseUrl: string; mode: VollectionLookupMode };
  /** Override HTTP fetch (used in tests). */
  fetchFn?: typeof fetch;
  /** Override Python binary (defaults to python3). */
  pythonBin?: string;
  /** Override unzip binary (defaults to unzip). */
  unzipBin?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;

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

  private readonly getConfig: () => { baseUrl: string; mode: VollectionLookupMode };
  private readonly fetchFn: typeof fetch;
  private readonly pythonBin: string;
  private readonly unzipBin: string;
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
    this.getConfig = options.getConfig;
    this.fetchFn = options.fetchFn ?? fetch;
    this.pythonBin = options.pythonBin ?? "python3";
    this.unzipBin = options.unzipBin ?? "unzip";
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

  isOfflineBundleInstalled(): boolean {
    return (
      existsSync(join(this.bundleDir, "collected_vulnerabilities.db")) ||
      existsSync(join(this.bundleDir, "collected_vulnerabilities.json"))
    );
  }

  isEffectiveActive(): boolean {
    const mode = this.mode;
    if (mode === "offline") return this.isOfflineBundleInstalled();
    if (mode === "online") return Boolean(this.baseUrl);
    return Boolean(this.baseUrl) || this.isOfflineBundleInstalled();
  }

  private readMeta(): VollectionBundleMeta | undefined {
    if (!existsSync(this.metaPath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.metaPath, "utf-8")) as VollectionBundleMeta;
    } catch {
      return undefined;
    }
  }

  private inspectBundleStats(): { totalVulnerabilities: number | null; years: number[] } {
    const dbPath = join(this.bundleDir, "collected_vulnerabilities.db");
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

    const jsonPath = join(this.bundleDir, "collected_vulnerabilities.json");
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
    const hasDb = existsSync(join(this.bundleDir, "collected_vulnerabilities.db"));
    const hasJson = existsSync(join(this.bundleDir, "collected_vulnerabilities.json"));
    const hasSearchScript = existsSync(join(this.bundleDir, "search_vulns.py"));
    const hasUpstreamSkill = existsSync(join(this.bundleDir, "SKILL.md"));
    const installed = hasDb || hasJson;
    const meta = installed ? this.readMeta() : undefined;
    const inspected = installed && !meta ? this.inspectBundleStats() : undefined;

    return {
      installed,
      dir: this.bundleDir,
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
    const baseUrl = this.baseUrl;
    const mode = this.mode;
    const upstreamPath = join(this.bundleDir, "SKILL.md");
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
        ? `Offline bundle directory (read-only inside sandbox): \`${this.bundleDir}\` (${bundle.totalVulnerabilities ?? "?"} collected CVEs)`
        : "Offline bundle status: not downloaded yet",
      "",
      "## Preferred Structured Tool (`vollection`)",
      "",
      "You can query Vollection directly via the `vollection` tool in any mode (`auto`, `online`, `offline`):",
      '- Search: `vollection(action="search", query="<product>", version="<ver>")`',
      '- Detail: `vollection(action="detail", cve_id="CVE-2024-1000")`',
      '- Extract PoC into your workspace: `vollection(action="extract_poc", cve_id="CVE-2024-1000")`',
      "",
    ];

    if (bundle.installed) {
      lines.push(
        "## Offline Bundle CLI / SQLite Workflow (Exact Bundle Paths)",
        "",
        `The extracted Vollection offline bundle is mounted read-only at \`${this.bundleDir}\`.`,
        "",
      );
      if (bundle.hasSearchScript) {
        lines.push(
          "1. **Search by keyword and optional version** using `search_vulns.py` (pass `--dir` because your `cwd` is isolated):",
          "   ```bash",
          `   python3 "${this.bundleDir}/search_vulns.py" "<product_or_keyword>" --version "<target_version>" --dir "${this.bundleDir}" --json`,
          "   ```",
          "   Optional filters: `--min-cvss 8.5`, `--year 2026`, `--limit 20`.",
          "",
        );
      }
      if (bundle.hasDb) {
        lines.push(
          "2. **Direct SQLite FTS5 / version query** (read-only):",
          "   ```bash",
          `   sqlite3 -readonly "${this.bundleDir}/collected_vulnerabilities.db" "SELECT cve_id, title, cvss_score, package_path FROM vulnerabilities WHERE cve_id IN (SELECT cve_id FROM vulnerabilities_fts WHERE vulnerabilities_fts MATCH '<keyword>') LIMIT 20;"`,
          "   ```",
          "",
        );
      }
      lines.push(
        "3. **Extract a matched PoC zip into your current workspace**:",
        "   ```bash",
        `   unzip -l "${this.bundleDir}/<package_path>"`,
        `   unzip -oq -d "./vollection/<cve_id>" "${this.bundleDir}/<package_path>"`,
        "   ```",
        "",
      );
      if (upstreamBody) {
        lines.push("## Upstream Bundle Reference", "", upstreamBody, "");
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

  private async searchOffline(
    input: VollectionSearchInput & { limit: number },
  ): Promise<VollectionVulnerabilityItem[]> {
    const scriptPath = join(this.bundleDir, "search_vulns.py");
    if (existsSync(scriptPath)) {
      const args = [
        scriptPath,
        input.query,
        "--dir",
        this.bundleDir,
        "--json",
        "--limit",
        String(input.limit),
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

    // Native SQLite FTS5 fallback when `search_vulns.py` is absent.
    const dbPath = join(this.bundleDir, "collected_vulnerabilities.db");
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
        const fetchLimit = input.version?.trim() ? Math.min(200, input.limit * 5) : input.limit;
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
        const ver = input.version?.trim();
        const filtered = ver
          ? items.filter((item) =>
              matchesProductVersion(ver, item.products, item.title, item.description),
            )
          : items;
        return filtered.slice(0, input.limit);
      } finally {
        db.close();
      }
    }

    throw new Error("离线包缺失 search_vulns.py 和 collected_vulnerabilities.db");
  }

  private async searchOnline(
    input: VollectionSearchInput & { limit: number },
  ): Promise<VollectionSearchResult> {
    const base = this.baseUrl;
    if (!base) {
      throw new Error("未配置 Vollection Base URL");
    }
    const ver = input.version?.trim();
    const pageSize = ver ? Math.min(100, Math.max(50, input.limit * 3)) : input.limit;
    const qs = new URLSearchParams({
      q: input.query,
      page: "1",
      page_size: String(pageSize),
    });
    if (input.onlyCollected !== false) {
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
    const items = (data.items ?? []).map(normalizeOnlineItem);
    const filtered = ver
      ? items.filter((item) =>
          matchesProductVersion(ver, item.products, item.title, item.description),
        )
      : items;
    return {
      query: input.query,
      ...(ver ? { version: ver } : {}),
      modeUsed: "online",
      items: filtered.slice(0, input.limit),
      ...(typeof data.total === "number" ? { totalHint: data.total } : {}),
    };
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
    const dbPath = join(this.bundleDir, "collected_vulnerabilities.db");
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
    const jsonPath = join(this.bundleDir, "collected_vulnerabilities.json");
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
      const detail = this.getDetailOffline(cveId);
      const yearGuess = cveId.split("-")[1];
      const candidates = [
        ...(detail?.packagePath ? [join(this.bundleDir, detail.packagePath)] : []),
        ...(yearGuess ? [join(this.bundleDir, yearGuess, `${cveId}.zip`)] : []),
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
 * Wrap `VollectionService` as a registered Suisei `VulnerabilityIntelPlugin` so
 * Orchestrator automatically mounts the `vollection` tool, `vollection-vuln-search`
 * Pi Skill, read-only offline bundle sandbox access, and prompt hints.
 */
export function createVollectionPlugin(service: VollectionService): VulnerabilityIntelPlugin {
  return {
    name: "vollection",
    label: "Vollection 漏洞与 PoC 库",
    description: "按组件名、版本与 CVE 编号检索已知漏洞并提取可复现 PoC（支持在线 API 与离线包）。",
    isActive: () => service.isEffectiveActive(),
    getSkillPaths: () => {
      if (!service.isEffectiveActive()) return [];
      return [service.ensureSkillFile()];
    },
    getReadOnlyPaths: () => {
      if (!service.isEffectiveActive()) return [];
      service.ensureSkillFile();
      return [service.rootDir];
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
        `- **漏洞与 PoC 知识库（\`vollection\` 插件 · ${modeDesc}）**：识别到目标组件名称/版本号或疑似 CVE 时，` +
        "优先使用 `vollection` 工具（`search` / `detail` / `extract_poc`）或读取 `vollection-vuln-search` Skill 查询精确 PoC，" +
        "把验证过的可利用脚本解压至工作区后结合实测复现，再用 `record_fact` 沉淀确认结论。"
      );
    },
    createAgentTool: ({ workspace }) => {
      if (!service.isEffectiveActive()) return undefined;
      return createVollectionTool({ service, workspace });
    },
  };
}
