import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { newId, now } from "../ids.ts";
import type { NekozukiLookupMode } from "../types.ts";
import { createNekozukiTool } from "./nekozuki-tool.ts";
import type { VulnerabilityIntelPlugin } from "./types.ts";

export interface NekozukiTrickItem {
  id: string;
  techniqueName: string;
  title: string;
  description: string;
  conditions: string[];
  implementationSteps: string[];
  keyCode: string | null;
  example: string | null;
  detectionSigns: string[];
  content?: string;
  score?: number;
  source: "offline" | "online";
  sourceWriteups?: string[];
}

export interface NekozukiSearchInput {
  query: string;
  limit?: number;
  mode?: NekozukiLookupMode;
  useRag?: boolean;
}

export interface NekozukiSearchResult {
  query: string;
  modeUsed: "offline" | "online";
  searchKind: "tricks" | "rag";
  fallbackAttempted?: boolean;
  items: NekozukiTrickItem[];
  totalHint?: number;
}

export interface NekozukiTechniqueSummary {
  name: string;
  tricks: number;
  sizeBytes: number;
}

export interface NekozukiBundleMeta {
  downloadedAt: string;
  sourceBaseUrl: string;
  totalTechniques: number;
  totalTricks: number;
  bundleBytes: number;
}

export interface NekozukiOfflineBundleStatus {
  installed: boolean;
  dir: string;
  hasDb: boolean;
  hasMarkdownDir: boolean;
  totalTechniques: number | null;
  totalTricks: number | null;
  bundleBytes: number | null;
  downloadedAt: string | null;
  sourceBaseUrl: string | null;
}

export interface NekozukiDownloadStatus {
  state: "idle" | "downloading" | "indexing" | "ready" | "error";
  phaseLabel: string;
  downloadedItems: number;
  totalItems: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface NekozukiOnlineStats {
  ok: boolean;
  baseUrl: string;
  totalTechniques?: number;
  totalTricks?: number;
  error?: string;
}

export interface NekozukiStatus {
  enabled: boolean;
  baseUrl: string;
  mode: NekozukiLookupMode;
  effectiveActive: boolean;
  disabledByEnv?: boolean;
  bundle: NekozukiOfflineBundleStatus;
  download: NekozukiDownloadStatus;
  skill: {
    name: string;
    path: string;
    active: boolean;
  };
  onlineStats?: NekozukiOnlineStats;
}

export interface NekozukiServiceOptions {
  dataRoot: string;
  getConfig: () => { baseUrl: string; mode: NekozukiLookupMode; enabled?: boolean };
  /** Optional read-only prebuilt offline bundle root (e.g. baked into container image). */
  bundledDir?: string;
  /** Explicitly disable Nekozuki regardless of configured URL or offline bundles. */
  disabled?: boolean;
  /** Override HTTP fetch (used in tests). */
  fetchFn?: typeof fetch;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

/** Return true when `NEKOZUKI_DISABLE` is set to a truthy flag (`true`, `1`, `yes`). */
export function isNekozukiDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["NEKOZUKI_DISABLE"];
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase();
  return norm === "true" || norm === "1" || norm === "yes";
}

function stableTrickId(technique: string, title: string): string {
  const digest = createHash("sha1").update(title, "utf8").digest("hex").slice(0, 10);
  return `${technique}::${digest}`;
}

function sanitizeTechniqueName(raw: string): string {
  const trimmed = basename(raw.trim()).replace(/\.md$/i, "");
  if (!trimmed || trimmed === "." || trimmed === ".." || !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new Error(`非法的 technique 名称: ${raw}`);
  }
  return trimmed;
}

export function parseNekozukiTrickSection(
  technique: string,
  title: string,
  section: string,
): NekozukiTrickItem {
  const lines = section.split(/\r?\n/);
  let description = "";
  let conditions: string[] = [];
  const implementationSteps: string[] = [];
  const detectionSigns: string[] = [];
  let keyCode: string | null = null;
  let example: string | null = null;

  let current: "implementation" | "key_code" | "example" | "detection" | null = null;
  let inFence = false;
  let fenceLines: string[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const stripped = line.trim();
    if (line.startsWith("```")) {
      if (inFence) {
        const block = fenceLines.join("\n").trim() || null;
        if (current === "key_code") keyCode = block;
        else if (current === "example") example = block;
        fenceLines = [];
        current = null;
        inFence = false;
      } else {
        inFence = true;
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }
    if (stripped.startsWith("Description:")) {
      description = stripped.slice("Description:".length).trim();
      current = null;
    } else if (stripped.startsWith("Conditions:")) {
      const raw = stripped.slice("Conditions:".length).trim().replace(/;+$/, "");
      conditions = raw
        .split(";")
        .map((c) => c.trim())
        .filter(Boolean);
      current = null;
    } else if (stripped === "Implementation:") {
      current = "implementation";
    } else if (stripped === "Key code/payload:") {
      current = "key_code";
    } else if (stripped === "Example:") {
      current = "example";
    } else if (stripped === "Detection signs:") {
      current = "detection";
    } else if (stripped.startsWith("Example challenge:")) {
      current = null;
    } else if (current === "implementation" && stripped.startsWith("- ")) {
      implementationSteps.push(stripped.slice(2).trim());
    } else if (current === "detection" && stripped.startsWith("- ")) {
      detectionSigns.push(stripped.slice(2).trim());
    }
  }

  return {
    id: stableTrickId(technique, title),
    techniqueName: technique,
    title,
    description,
    conditions,
    implementationSteps,
    keyCode,
    example,
    detectionSigns,
    content: section.trim(),
    source: "offline",
  };
}

export function parseNekozukiMarkdownFile(technique: string, markdown: string): NekozukiTrickItem[] {
  const sections = markdown.split(/\r?\n(?=## )/);
  const items: NekozukiTrickItem[] = [];
  for (const section of sections) {
    if (!section.startsWith("## ")) continue;
    const nl = section.indexOf("\n");
    const title = (nl === -1 ? section.slice(3) : section.slice(3, nl)).trim();
    if (!title) continue;
    items.push(parseNekozukiTrickSection(technique, title, section));
  }
  return items;
}

function normalizeOnlineTrick(raw: Record<string, unknown>, source: "online" | "offline" = "online"): NekozukiTrickItem {
  const strList = (val: unknown): string[] =>
    Array.isArray(val) ? val.map((v) => String(v ?? "").trim()).filter(Boolean) : [];
  const techniqueName = String(raw["technique_name"] ?? raw["techniqueName"] ?? "").trim();
  const title = String(raw["title"] ?? raw["section_title"] ?? "").trim();
  const id =
    String(raw["id"] ?? "").trim() ||
    (techniqueName && title ? stableTrickId(techniqueName, title) : String(raw["chunk_id"] ?? ""));
  return {
    id,
    techniqueName,
    title,
    description: String(raw["description"] ?? "").trim(),
    conditions: strList(raw["conditions"]),
    implementationSteps: strList(raw["implementation_steps"] ?? raw["implementationSteps"]),
    keyCode: typeof raw["key_code"] === "string" ? raw["key_code"] : typeof raw["keyCode"] === "string" ? raw["keyCode"] : null,
    example: typeof raw["example"] === "string" ? raw["example"] : null,
    detectionSigns: strList(raw["detection_signs"] ?? raw["detectionSigns"]),
    ...(typeof raw["content"] === "string" ? { content: raw["content"] } : {}),
    ...(typeof raw["rerank_score"] === "number"
      ? { score: raw["rerank_score"] }
      : typeof raw["rrf_score"] === "number"
        ? { score: raw["rrf_score"] }
        : {}),
    ...(Array.isArray(raw["source_writeups"])
      ? { sourceWriteups: strList(raw["source_writeups"]) }
      : {}),
    source,
  };
}

function tokenizeQuery(query: string): string[] {
  const raw = query.toLowerCase().match(/[a-z0-9_]+|[\u4e00-\u9fff]{2,}/g) ?? [];
  return Array.from(new Set(raw.filter((t) => t.length >= 2))).slice(0, 12);
}

/**
 * Manages Nekozuki CTF trick knowledge integration: online HTTP API client,
 * local corpus sync + SQLite FTS5 offline index, and Pi Skill mounting.
 */
export class NekozukiService {
  readonly rootDir: string;
  readonly corpusDir: string;
  readonly techniquesDir: string;
  readonly dbPath: string;
  readonly metaPath: string;
  readonly tmpDir: string;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly bundledDir: string | undefined;

  private readonly getConfig: () => { baseUrl: string; mode: NekozukiLookupMode; enabled?: boolean };
  private readonly explicitDisabled: boolean | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private activeDownloadPromise: Promise<NekozukiOfflineBundleStatus> | undefined;
  private activeDownloadAbort: AbortController | undefined;
  private downloadStatus: NekozukiDownloadStatus = {
    state: "idle",
    phaseLabel: "",
    downloadedItems: 0,
    totalItems: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  };

  constructor(options: NekozukiServiceOptions) {
    this.rootDir = join(options.dataRoot, "plugins", "nekozuki");
    this.corpusDir = join(this.rootDir, "corpus");
    this.techniquesDir = join(this.corpusDir, "techniques");
    this.dbPath = join(this.corpusDir, "tricks.db");
    this.metaPath = join(this.rootDir, "bundle.json");
    this.tmpDir = join(this.rootDir, "tmp");
    this.skillDir = join(this.rootDir, "skill", "nekozuki-tricks-search");
    this.skillFilePath = join(this.skillDir, "SKILL.md");
    const bundled =
      options.bundledDir !== undefined
        ? options.bundledDir.trim()
        : (process.env.SUISEI_NEKOZUKI_BUNDLE_DIR ?? "").trim();
    this.bundledDir = bundled || undefined;
    this.getConfig = options.getConfig;
    this.explicitDisabled = options.disabled;
    this.fetchFn = options.fetchFn ?? fetch;
    this.log = options.log ?? (() => undefined);
  }

  get baseUrl(): string {
    return this.getConfig().baseUrl.trim().replace(/\/+$/, "");
  }

  get mode(): NekozukiLookupMode {
    return this.getConfig().mode;
  }

  get enabled(): boolean {
    return this.getConfig().enabled ?? true;
  }

  private resolveActiveBundle(): {
    corpusDir: string;
    techniquesDir: string;
    dbPath: string;
    metaPath: string;
    isBundled: boolean;
  } {
    if (existsSync(this.dbPath)) {
      return {
        corpusDir: this.corpusDir,
        techniquesDir: this.techniquesDir,
        dbPath: this.dbPath,
        metaPath: this.metaPath,
        isBundled: false,
      };
    }
    if (this.bundledDir) {
      const bundledCorpusDir = join(this.bundledDir, "corpus");
      const bundledDbPath = join(bundledCorpusDir, "tricks.db");
      if (existsSync(bundledDbPath)) {
        return {
          corpusDir: bundledCorpusDir,
          techniquesDir: join(bundledCorpusDir, "techniques"),
          dbPath: bundledDbPath,
          metaPath: join(this.bundledDir, "bundle.json"),
          isBundled: true,
        };
      }
    }
    return {
      corpusDir: this.corpusDir,
      techniquesDir: this.techniquesDir,
      dbPath: this.dbPath,
      metaPath: this.metaPath,
      isBundled: false,
    };
  }

  getReadOnlyPaths(): string[] {
    const active = this.resolveActiveBundle();
    return active.isBundled && this.bundledDir
      ? [this.rootDir, this.bundledDir]
      : [this.rootDir];
  }

  isOfflineBundleInstalled(): boolean {
    return existsSync(this.resolveActiveBundle().dbPath);
  }

  isDisabled(): boolean {
    if (this.explicitDisabled !== undefined) return this.explicitDisabled;
    return isNekozukiDisabledByEnv();
  }

  private assertEnabled(): void {
    if (this.isDisabled()) {
      throw new Error("Nekozuki 插件已被 NEKOZUKI_DISABLE 禁用");
    }
  }

  isEffectiveActive(): boolean {
    if (!this.enabled || this.isDisabled()) return false;
    const mode = this.mode;
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);
    if (mode === "offline") return hasOffline;
    if (mode === "online") return hasOnline;
    return hasOffline || hasOnline;
  }

  private readBundleMeta(): NekozukiBundleMeta | undefined {
    const metaPath = this.resolveActiveBundle().metaPath;
    if (!existsSync(metaPath)) return undefined;
    try {
      return JSON.parse(readFileSync(metaPath, "utf-8")) as NekozukiBundleMeta;
    } catch {
      return undefined;
    }
  }

  private inspectBundleStats(): {
    totalTechniques: number | null;
    totalTricks: number | null;
    bundleBytes: number | null;
  } {
    const meta = this.readBundleMeta();
    const dbPath = this.resolveActiveBundle().dbPath;
    let totalTechniques: number | null = meta?.totalTechniques ?? null;
    let totalTricks: number | null = meta?.totalTricks ?? null;
    let bundleBytes: number | null = meta?.bundleBytes ?? null;

    if (existsSync(dbPath)) {
      try {
        bundleBytes = bundleBytes ?? statSync(dbPath).size;
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare("SELECT COUNT(*) as tricks, COUNT(DISTINCT technique_name) as techs FROM tricks")
            .get() as { tricks?: number; techs?: number } | undefined;
          if (typeof row?.tricks === "number") totalTricks = row.tricks;
          if (typeof row?.techs === "number") totalTechniques = row.techs;
        } finally {
          db.close();
        }
      } catch {
        // Ignore read error
      }
    }
    return { totalTechniques, totalTricks, bundleBytes };
  }

  getBundleStatus(): NekozukiOfflineBundleStatus {
    const active = this.resolveActiveBundle();
    const hasDb = existsSync(active.dbPath);
    const hasMarkdownDir = existsSync(active.techniquesDir);
    const meta = this.readBundleMeta();
    const stats = this.inspectBundleStats();
    return {
      installed: hasDb,
      dir: active.corpusDir,
      hasDb,
      hasMarkdownDir,
      totalTechniques: stats.totalTechniques,
      totalTricks: stats.totalTricks,
      bundleBytes: stats.bundleBytes,
      downloadedAt: meta?.downloadedAt ?? null,
      sourceBaseUrl: meta?.sourceBaseUrl ?? null,
    };
  }

  ensureSkillFile(): string {
    mkdirSync(this.skillDir, { recursive: true });
    const active = this.resolveActiveBundle();
    const bundle = this.getBundleStatus();
    const lines: string[] = [
      "---",
      "name: nekozuki-tricks-search",
      "description: Search Nekozuki CTF tricks & exploitation techniques (online API and offline FTS5 corpus) across Web, Pwn, Reverse, Crypto, Forensics, and Misc.",
      "---",
      "",
      "# Nekozuki CTF Tricks Search Skill",
      "",
      `Current plugin mode: \`${this.mode}\``,
      this.baseUrl
        ? `Configured Nekozuki API: \`${this.baseUrl}\``
        : "Configured Nekozuki API: (not set)",
      bundle.installed
        ? `Offline corpus directory (read-only inside sandbox): \`${active.corpusDir}\` (${bundle.totalTricks ?? "?"} tricks across ${bundle.totalTechniques ?? "?"} techniques)`
        : "Offline corpus status: not synced yet",
      "",
      "## Preferred Structured Tool (`nekozuki`)",
      "",
      "Use the `nekozuki` tool when stuck or exploring unfamiliar CTF techniques/bypasses:",
      '- Keyword trick search (fast): `nekozuki(action="search", query="PHP type juggling")`',
      '- Semantic/hybrid RAG query: `nekozuki(action="rag", query="how to bypass SSTI length limit")`',
      '- Trick detail: `nekozuki(action="detail", trick_id="bottle_template_ssti_bypass::6c68248169")`',
      '- Full technique sheet: `nekozuki(action="technique", technique_name="sql_injection")`',
      "- Query tips: use concise **English** technical terms (e.g. `SSTI`, `SQL injection`, `protobuf`, `seccomp`, `heap fastbin`); never search for the target challenge name or writeups.",
      "",
    ];

    if (bundle.installed) {
      lines.push(
        "## Offline Corpus Paths (Read-Only in Sandbox)",
        "",
        `- SQLite FTS5 DB: \`${active.dbPath}\``,
        `- Markdown technique files: \`${active.techniquesDir}/*.md\``,
        "",
      );
    }

    writeFileSync(this.skillFilePath, `${lines.join("\n").trimEnd()}\n`, "utf-8");
    return this.skillFilePath;
  }

  getStatus(): NekozukiStatus {
    const active = this.isEffectiveActive();
    if (active && !existsSync(this.skillFilePath)) {
      this.ensureSkillFile();
    }
    return {
      enabled: this.enabled,
      baseUrl: this.baseUrl,
      mode: this.mode,
      effectiveActive: active,
      ...(this.isDisabled() ? { disabledByEnv: true } : {}),
      bundle: this.getBundleStatus(),
      download: { ...this.downloadStatus },
      skill: {
        name: "nekozuki-tricks-search",
        path: this.skillFilePath,
        active,
      },
    };
  }

  async testConnection(overrideBaseUrl?: string): Promise<NekozukiOnlineStats> {
    const targetUrl = (overrideBaseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      return { ok: false, baseUrl: "", error: "未配置 Nekozuki Base URL" };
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
      const health = (await healthRes.json()) as { status?: string };
      let totalTechniques: number | undefined;
      let totalTricks: number | undefined;
      try {
        const techRes = await this.fetchFn(`${targetUrl}/api/techniques`, {
          signal: AbortSignal.timeout(15_000),
        });
        if (techRes.ok) {
          const body = (await techRes.json()) as {
            techniques?: Array<{ name?: string; tricks?: number }>;
          };
          if (Array.isArray(body.techniques)) {
            totalTechniques = body.techniques.length;
            totalTricks = body.techniques.reduce(
              (acc, item) => acc + (typeof item.tricks === "number" ? item.tricks : 0),
              0,
            );
          }
        }
      } catch {
        // Optional stats fetch failure does not negate healthy /api/health
      }
      return {
        ok: health.status === "ok" || healthRes.ok,
        baseUrl: targetUrl,
        ...(totalTechniques !== undefined ? { totalTechniques } : {}),
        ...(totalTricks !== undefined ? { totalTricks } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl: targetUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  startDownloadOfflineBundle(options?: { baseUrl?: string }): {
    started: boolean;
    download: NekozukiDownloadStatus;
  } {
    if (this.activeDownloadPromise) {
      return { started: false, download: { ...this.downloadStatus } };
    }
    const targetUrl = (options?.baseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      throw new Error("未配置 Nekozuki Base URL，无法同步离线库");
    }
    const promise = this.downloadOfflineBundle(options);
    void promise.catch(() => {});
    return { started: true, download: { ...this.downloadStatus } };
  }

  async waitForActiveDownload(): Promise<NekozukiOfflineBundleStatus | undefined> {
    return this.activeDownloadPromise;
  }

  cancelActiveDownload(): void {
    this.activeDownloadAbort?.abort();
  }

  downloadOfflineBundle(options?: { baseUrl?: string }): Promise<NekozukiOfflineBundleStatus> {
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
    baseUrl?: string;
  }): Promise<NekozukiOfflineBundleStatus> {
    const targetUrl = (options?.baseUrl ?? this.baseUrl).trim().replace(/\/+$/, "");
    if (!targetUrl) {
      throw new Error("未配置 Nekozuki Base URL，无法同步离线库");
    }

    mkdirSync(this.tmpDir, { recursive: true });
    const runId = newId("neko");
    const stageDir = join(this.tmpDir, `stage-${runId}`);
    const stageTechDir = join(stageDir, "techniques");
    const stageDbPath = join(stageDir, "tricks.db");
    const controller = new AbortController();
    this.activeDownloadAbort = controller;

    this.downloadStatus = {
      state: "downloading",
      phaseLabel: "正在拉取 Nekozuki 技巧索引 (/api/techniques)",
      downloadedItems: 0,
      totalItems: null,
      startedAt: now(),
      finishedAt: null,
      error: null,
    };

    try {
      const listRes = await this.fetchFn(`${targetUrl}/api/techniques`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      if (!listRes.ok) {
        throw new Error(`获取技巧清单失败 (HTTP ${listRes.status})`);
      }
      const listBody = (await listRes.json()) as {
        techniques?: Array<{ name?: string; tricks?: number }>;
      };
      const techNames = (listBody.techniques ?? [])
        .map((t) => String(t.name ?? "").trim())
        .filter(Boolean);
      if (techNames.length === 0) {
        throw new Error("Nekozuki 服务端返回的技巧列表为空");
      }

      mkdirSync(stageTechDir, { recursive: true });
      this.downloadStatus.totalItems = techNames.length;
      this.downloadStatus.phaseLabel = `正在同步 ${techNames.length} 个技巧分类 Markdown`;

      const parsedTricks: NekozukiTrickItem[] = [];
      let cursor = 0;
      const concurrency = Math.min(12, techNames.length);
      const worker = async (): Promise<void> => {
        for (;;) {
          if (controller.signal.aborted) {
            throw new Error("离线同步已取消");
          }
          const idx = cursor++;
          if (idx >= techNames.length) return;
          const rawName = techNames[idx]!;
          const safeName = sanitizeTechniqueName(rawName);
          const res = await this.fetchFn(
            `${targetUrl}/api/technique/${encodeURIComponent(safeName)}`,
            {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
            },
          );
          if (!res.ok) {
            throw new Error(`拉取技巧 ${safeName} 失败 (HTTP ${res.status})`);
          }
          const body = (await res.json()) as { content?: string };
          const markdown = String(body.content ?? "");
          writeFileSync(join(stageTechDir, `${safeName}.md`), markdown, "utf-8");
          parsedTricks.push(...parseNekozukiMarkdownFile(safeName, markdown));
          this.downloadStatus.downloadedItems += 1;
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      this.downloadStatus.state = "indexing";
      this.downloadStatus.phaseLabel = `正在构建离线 SQLite FTS5 索引 (${parsedTricks.length} 条 tricks)`;
      buildOfflineTricksDatabase(stageDbPath, parsedTricks);

      const backupDir = join(this.tmpDir, `corpus-prev-${runId}`);
      if (existsSync(this.corpusDir)) {
        renameSync(this.corpusDir, backupDir);
      }
      renameSync(stageDir, this.corpusDir);
      rmSync(backupDir, { recursive: true, force: true });

      const bundleBytes = statSync(this.dbPath).size;
      const meta: NekozukiBundleMeta = {
        downloadedAt: now(),
        sourceBaseUrl: targetUrl,
        totalTechniques: techNames.length,
        totalTricks: parsedTricks.length,
        bundleBytes,
      };
      writeFileSync(this.metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
      this.ensureSkillFile();

      this.downloadStatus = {
        ...this.downloadStatus,
        state: "ready",
        phaseLabel: "离线技巧库已就绪",
        finishedAt: now(),
        error: null,
      };
      this.log(
        "info",
        `nekozuki: 离线技巧库同步完成 (${techNames.length} 个分类, ${parsedTricks.length} 条 tricks)`,
      );
      return this.getBundleStatus();
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      const msg = err instanceof Error ? err.message : String(err);
      this.downloadStatus = {
        ...this.downloadStatus,
        state: "error",
        phaseLabel: "离线同步失败",
        finishedAt: now(),
        error: msg,
      };
      throw err;
    }
  }

  clearOfflineBundle(): NekozukiOfflineBundleStatus {
    if (this.activeDownloadPromise) {
      throw new Error("正在同步离线技巧库，请等待完成后再删除");
    }
    rmSync(this.corpusDir, { recursive: true, force: true });
    rmSync(this.metaPath, { force: true });
    this.downloadStatus = {
      state: "idle",
      phaseLabel: "",
      downloadedItems: 0,
      totalItems: null,
      startedAt: null,
      finishedAt: null,
      error: null,
    };
    this.ensureSkillFile();
    return this.getBundleStatus();
  }

  async search(input: NekozukiSearchInput): Promise<NekozukiSearchResult> {
    this.assertEnabled();
    const query = input.query.trim();
    if (!query) {
      throw new Error("检索关键字 query 不能为空");
    }
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    const mode = input.mode ?? this.mode;
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);

    if (mode === "offline") {
      if (!hasOffline) {
        throw new Error("Nekozuki 离线技巧库尚未同步");
      }
      return this.searchOffline(query, limit);
    }

    if (mode === "online") {
      if (!hasOnline) {
        throw new Error("Nekozuki 在线 API 地址 (nekozukiBaseUrl) 未配置");
      }
      return this.searchOnline(query, limit, Boolean(input.useRag));
    }

    // auto: prefer offline when installed (unless RAG is explicitly requested and online is available)
    if (hasOffline && !input.useRag) {
      const offline = this.searchOffline(query, limit);
      if (offline.items.length > 0 || !hasOnline) {
        return offline;
      }
      const online = await this.searchOnline(query, limit, false);
      return { ...online, fallbackAttempted: true };
    }

    if (hasOnline) {
      try {
        return await this.searchOnline(query, limit, Boolean(input.useRag));
      } catch (err) {
        if (hasOffline) {
          const offline = this.searchOffline(query, limit);
          return { ...offline, fallbackAttempted: true };
        }
        throw err;
      }
    }

    if (hasOffline) {
      return this.searchOffline(query, limit);
    }

    throw new Error("Nekozuki 插件未启用：请先配置 Base URL 或同步离线技巧库");
  }

  private async searchOnline(
    query: string,
    limit: number,
    useRag: boolean,
  ): Promise<NekozukiSearchResult> {
    const base = this.baseUrl;
    if (!base) {
      throw new Error("未配置 Nekozuki Base URL");
    }

    if (useRag) {
      try {
        const ragRes = await this.fetchFn(`${base}/api/rag/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, top_k: limit }),
          signal: AbortSignal.timeout(20_000),
        });
        if (ragRes.ok) {
          const data = (await ragRes.json()) as { results?: Array<Record<string, unknown>> };
          const items = (data.results ?? []).map((raw) => normalizeOnlineTrick(raw, "online"));
          return {
            query,
            modeUsed: "online",
            searchKind: "rag",
            items: items.slice(0, limit),
            totalHint: items.length,
          };
        }
        // 503 means index not built yet — fall back to /api/tricks/search seamlessly
        if (ragRes.status !== 503) {
          throw new Error(`Nekozuki RAG 检索失败 (HTTP ${ragRes.status})`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Nekozuki RAG")) {
          throw err;
        }
        // Network/parse error or 503 fallback -> try coarse search
      }
    }

    const url = `${base}/api/tricks/search?q=${encodeURIComponent(query)}&limit=${limit}`;
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw new Error(`Nekozuki 检索失败 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      results?: Array<Record<string, unknown>>;
      total?: number;
    };
    const items = (data.results ?? []).map((raw) => normalizeOnlineTrick(raw, "online"));
    return {
      query,
      modeUsed: "online",
      searchKind: "tricks",
      items: items.slice(0, limit),
      ...(typeof data.total === "number" ? { totalHint: data.total } : {}),
      ...(useRag ? { fallbackAttempted: true } : {}),
    };
  }

  private searchOffline(query: string, limit: number): NekozukiSearchResult {
    const db = new DatabaseSync(this.resolveActiveBundle().dbPath, { readOnly: true });
    try {
      const tokens = tokenizeQuery(query);
      let rows: Array<Record<string, unknown>> = [];

      if (tokens.length > 0) {
        const ftsExpr = tokens.map((tok) => `"${tok.replace(/"/g, "")}"`).join(" OR ");
        try {
          rows = db
            .prepare(
              `SELECT t.*, bm25(tricks_fts, 10.0, 5.0, 2.0, 1.0, 1.0) AS rank_score
               FROM tricks_fts
               JOIN tricks t ON t.rowid = tricks_fts.rowid
               WHERE tricks_fts MATCH ?
               ORDER BY rank_score ASC
               LIMIT ?`,
            )
            .all(ftsExpr, limit) as Array<Record<string, unknown>>;
        } catch {
          rows = [];
        }
      }

      if (rows.length === 0) {
        const likePattern = `%${query.toLowerCase()}%`;
        rows = db
          .prepare(
            `SELECT * FROM tricks
             WHERE lower(title || ' ' || description || ' ' || content) LIKE ?
             LIMIT ?`,
          )
          .all(likePattern, limit) as Array<Record<string, unknown>>;
      }

      const items = rows.map((row) => rowToTrickItem(row));
      return {
        query,
        modeUsed: "offline",
        searchKind: "tricks",
        items,
        totalHint: items.length,
      };
    } finally {
      db.close();
    }
  }

  async getTrickDetail(input: {
    trickId: string;
    mode?: NekozukiLookupMode;
  }): Promise<NekozukiTrickItem> {
    this.assertEnabled();
    const trickId = input.trickId.trim();
    if (!trickId) {
      throw new Error("trickId 不能为空");
    }
    const mode = input.mode ?? this.mode;
    const hasOffline = this.isOfflineBundleInstalled();
    const hasOnline = Boolean(this.baseUrl);

    if (mode !== "online" && hasOffline) {
      const db = new DatabaseSync(this.resolveActiveBundle().dbPath, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT * FROM tricks WHERE id = ?")
          .get(trickId) as Record<string, unknown> | undefined;
        if (row) return rowToTrickItem(row);
      } finally {
        db.close();
      }
      if (mode === "offline") {
        throw new Error(`离线库中未找到 trick: ${trickId}`);
      }
    }

    if (mode !== "offline" && hasOnline) {
      const res = await this.fetchFn(
        `${this.baseUrl}/api/tricks/${encodeURIComponent(trickId)}`,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (res.status === 404) {
        throw new Error(`Nekozuki 未收录 trick: ${trickId}`);
      }
      if (!res.ok) {
        throw new Error(`Nekozuki 详情查询失败 (HTTP ${res.status})`);
      }
      const raw = (await res.json()) as Record<string, unknown>;
      return normalizeOnlineTrick(raw, "online");
    }

    throw new Error(`无法查询 ${trickId}：请检查 Nekozuki 配置或离线库`);
  }

  async getTechnique(input: {
    name: string;
    mode?: NekozukiLookupMode;
  }): Promise<{ name: string; content: string; source: "offline" | "online" }> {
    this.assertEnabled();
    const safeName = sanitizeTechniqueName(input.name);
    const mode = input.mode ?? this.mode;
    const localPath = join(this.resolveActiveBundle().techniquesDir, `${safeName}.md`);

    if (mode !== "online" && existsSync(localPath)) {
      return {
        name: safeName,
        content: readFileSync(localPath, "utf-8"),
        source: "offline",
      };
    }
    if (mode === "offline") {
      throw new Error(`离线库中未找到 technique: ${safeName}`);
    }
    if (!this.baseUrl) {
      throw new Error("未配置 Nekozuki Base URL");
    }
    const res = await this.fetchFn(
      `${this.baseUrl}/api/technique/${encodeURIComponent(safeName)}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (res.status === 404) {
      throw new Error(`Nekozuki 未找到 technique: ${safeName}`);
    }
    if (!res.ok) {
      throw new Error(`读取 technique 失败 (HTTP ${res.status})`);
    }
    const raw = (await res.json()) as { name?: string; content?: string };
    return {
      name: String(raw.name ?? safeName),
      content: String(raw.content ?? ""),
      source: "online",
    };
  }
}

function buildOfflineTricksDatabase(dbPath: string, tricks: readonly NekozukiTrickItem[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE tricks (
        id TEXT PRIMARY KEY,
        technique_name TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        conditions_json TEXT NOT NULL,
        implementation_steps_json TEXT NOT NULL,
        key_code TEXT,
        example TEXT,
        detection_signs_json TEXT NOT NULL,
        content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE tricks_fts USING fts5(
        technique_name,
        title,
        description,
        conditions_text,
        content,
        content='tricks',
        content_rowid='rowid'
      );
    `);

    const insertRow = db.prepare(`
      INSERT OR REPLACE INTO tricks (
        id, technique_name, title, description, conditions_json,
        implementation_steps_json, key_code, example, detection_signs_json, content
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const item of tricks) {
      insertRow.run(
        item.id,
        item.techniqueName,
        item.title,
        item.description,
        JSON.stringify(item.conditions),
        JSON.stringify(item.implementationSteps),
        item.keyCode,
        item.example,
        JSON.stringify(item.detectionSigns),
        item.content ?? "",
      );
    }
    db.exec(`
      INSERT INTO tricks_fts (rowid, technique_name, title, description, conditions_text, content)
      SELECT rowid, technique_name, title, description, conditions_json, content FROM tricks;
    `);
  } finally {
    db.close();
  }
}

function rowToTrickItem(row: Record<string, unknown>): NekozukiTrickItem {
  const parseList = (raw: unknown): string[] => {
    try {
      const parsed = JSON.parse(String(raw ?? "[]"));
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  };
  return {
    id: String(row["id"] ?? ""),
    techniqueName: String(row["technique_name"] ?? ""),
    title: String(row["title"] ?? ""),
    description: String(row["description"] ?? ""),
    conditions: parseList(row["conditions_json"]),
    implementationSteps: parseList(row["implementation_steps_json"]),
    keyCode: typeof row["key_code"] === "string" ? row["key_code"] : null,
    example: typeof row["example"] === "string" ? row["example"] : null,
    detectionSigns: parseList(row["detection_signs_json"]),
    ...(typeof row["content"] === "string" ? { content: row["content"] } : {}),
    source: "offline",
  };
}

/**
 * Wrap `NekozukiService` as a registered Suisei `VulnerabilityIntelPlugin` so
 * Orchestrator mounts the `nekozuki` tool, `nekozuki-tricks-search` Pi Skill,
 * read-only offline corpus sandbox access, and prompt hints across all categories.
 */
export function createNekozukiPlugin(service: NekozukiService): VulnerabilityIntelPlugin {
  return {
    name: "nekozuki",
    label: "Nekozuki CTF Tricks 知识库",
    description: "按技术关键字与 RAG 检索历史 CTF tricks、利用条件、检测特征与关键代码。",
    isActive: () => service.isEffectiveActive(),
    supportsCategory: () => true,
    getSkillPaths: () => {
      if (!service.isEffectiveActive()) return [];
      return [service.ensureSkillFile()];
    },
    getReadOnlyPaths: () => {
      if (!service.isEffectiveActive()) return [];
      service.ensureSkillFile();
      return service.getReadOnlyPaths();
    },
    getPromptSummary: () => {
      if (!service.isEffectiveActive()) return undefined;
      const status = service.getStatus();
      const modeDesc =
        status.bundle.installed && status.baseUrl
          ? "离线库 + 在线 API"
          : status.bundle.installed
            ? "离线库"
            : "在线 API";
      return (
        `- **CTF 技巧与绕过知识库（\`nekozuki\` · ${modeDesc}）**：遇到陌生机制、限制绕过或逆向/利用思路需要参考历史 CTF tricks 时，` +
        '可调 `nekozuki(action="search"|"rag", query="<英文技术关键词>")`（可查 `nekozuki-tricks-search` Skill），仅检索通用技术手段，勿检索本题题名或题解。'
      );
    },
    createAgentTool: () => {
      if (!service.isEffectiveActive()) return undefined;
      return createNekozukiTool({ service });
    },
  };
}
