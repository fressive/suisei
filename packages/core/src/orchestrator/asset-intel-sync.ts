import { isBinaryCategory } from "./category.ts";
import { normalizeAssetComponents } from "../graph/asset-meta.ts";
import type { GraphService } from "../graph/graph-service.ts";
import type {
  IntelAssetLookupResult,
  IntelVulnerabilityHit,
  PluginRegistry,
  VulnerabilityIntelPlugin,
} from "../plugins/types.ts";
import type { Asset, Fact } from "../types.ts";

const SKIP_COMPONENT_ROLES = new Set(["reverse-proxy", "database", "cache", "queue"]);

/**
 * Minimum number of strongly-correlated hits required before the automatic sync
 * injects an `intel/<plugin>/...` Fact. A hit counts as strongly correlated when
 * the plugin reports a directly relevant match (`relevance: "strict"`) or when it
 * ships a ready-to-run PoC. Widow/title-only matches never qualify.
 */
const MIN_AUTO_INTEL_HITS = 1;

function isStrongIntelHit(hit: IntelVulnerabilityHit): boolean {
  if (hit.relevance === "strict") return true;
  // A packaged PoC is only meaningful when the plugin also saw a concrete match;
  // some plugins report `hasPoc` for loose title hits, so require extracted/package data.
  return Boolean(hit.hasPoc && (hit.extractedDir || hit.packagePath));
}

/**
 * Generic OS, runtime, reverse-proxy, and datastore names that appear on almost
 * every container and would flood the Fact graph with unrelated CVEs if queried
 * automatically before an application/plugin component is isolated.
 */
const INFRA_RUNTIME_NOISE_RE =
  /^(?:nginx|openresty|envoy|caddy|haproxy|traefik|apache(?:\s+http\s+server)?|apache2|apache\s+httpd|httpd|php|python|python3|node(?:\.?js)?|gunicorn|uvicorn|openssh|debian|ubuntu|alpine|centos|redhat|rhel|fedora|linux|openssl|mariadb|mysql|postgresql|postgres|sqlite3?|redis|memcached|http\.server)$/i;

/**
 * Generic web/application frameworks (often reported as slash-joined composite
 * runtime strings such as `FastAPI/Starlette` or `gunicorn/Flask`). An
 * unversioned or auto-guessed version of these yields only unrelated DoS/advisory
 * noise (e.g. Starlette Range DoS) that derails the real exploit chain, so the
 * automatic sync never queries them — the Subagent can still call `vollection`.
 */
const GENERIC_WEB_FRAMEWORK_RE =
  /^(?:starlette|fastapi|flask|gunicorn|uvicorn|werkzeug|hypercorn|daphne|quart|falcon|bottle|sanice?|pyramid|sanic|litestar|tornado|aiohttp|django|express|koa|gin|echo|fasthttp|actix\s*web|rocket|axum|vite(?:\s+spa)?|react|vue|angular|nuxt|next(?:\.?js)?|svelte(?:kit)?|rails|ruby\s+on\s+rails|laravel|symfony|spring(?:\s+boot)?|phoenix|sinatra|spring\.net|asp\.net(?:\s+core)?)$/i;

/**
 * Broad CMS/e-commerce ecosystems where unversioned queries return only
 * downstream/unrelated plugin CVEs; require an explicit version before auto-querying.
 */
const BROAD_REQUIRES_VERSION_RE =
  /^(?:wordpress|drupal|joomla|magento|prestashop|woocommerce|shopware|typo3)$/i;

/**
 * Split a composite runtime string (`FastAPI/Starlette`, `gunicorn/Flask`,
 * `Apache httpd/2.4.65`) into its meaningful parts so each piece is judged on
 * its own instead of slipping past the noise filters as one opaque token.
 */
function splitCompositeRuntimeName(name: string): string[] {
  const parts = name
    .split(/\s*[/|+]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [name.trim()];
}

/**
 * Placeholder build/channel labels harvested from version-probing endpoints
 * (`/version` -> `0.1.0`, `/get_webui_version` -> `9.5 (Alpha)`). They are not
 * CVE-grade fingerprints: querying them multiplies the Fact graph with
 * unrelated CVEs, so automatic lookups skip components carrying such a version.
 */
export function isWeakOrPlaceholderVersion(version: string | undefined): boolean {
  const trimmed = (version ?? "").trim();
  if (!trimmed) return false;
  // Trailing channel labels (`9.5 (Alpha)`, `2.7.0-beta`, `1.2.3.dev0`) are guesses.
  if (/(?:alpha|beta|dev|snapshot|nightly|canary|rc\d*|-snapshot)/i.test(trimmed)) return true;
  // Anything not starting with a numeric component is a label, not a version.
  if (!/^v?\d/.test(trimmed)) return true;
  const numeric = trimmed.match(/^v?(\d+(?:\.\d+)*)/i)?.[1] ?? "";
  if (!numeric) return true;
  const segments = numeric.split(".").map((s) => Number.parseInt(s, 10));
  if (segments.every((n) => Number.isFinite(n) && n === 0)) return true;
  // `0.x.y` — upstream dev defaults, virtually never the shipped app version.
  if (segments[0] === 0) return true;
  return false;
}

/**
 * Platform verification/evaluation bridge helpers (not target attack surfaces)
 * whose fingerprints must not trigger vulnerability searches.
 */
const VERIFIER_BRIDGE_RE =
  /(?:verification(?:\s*&\s*flag)?\s*bridge|flag\s*bridge|cve-?bench[- ]bridge|tsecbench[-a-z0-9]*bridge|\bverifier\b)/i;

export interface EligibleIntelComponent {
  assetId: string;
  name: string;
  version?: string;
  role?: string;
}

export interface AssetIntelSyncOptions {
  graph: GraphService;
  plugins?: PluginRegistry;
  log?: (level: "info" | "warn" | "error", message: string, taskId?: string) => void;
  pocTargetDirForTask?: (taskId: string) => string | undefined;
  lookupTimeoutMs?: number;
  maxHitsPerFact?: number;
}

export interface AssetIntelSyncResult {
  addedCount: number;
  addedFacts: Fact[];
  assetIntelFacts: Fact[];
}

function normalizeLookupName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function slugifyPathSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 64) || "component";
}

function buildLookupKey(pluginName: string, product: string, version?: string): string {
  return `${pluginName}\0${normalizeLookupName(product)}\0${(version ?? "").trim().toLowerCase()}`;
}

export function isVerifierBridgeAsset(asset: Asset, facts?: readonly Fact[]): boolean {
  const product = typeof asset.meta["product"] === "string" ? asset.meta["product"] : "";
  const banner = typeof asset.meta["banner"] === "string" ? asset.meta["banner"] : "";
  if (VERIFIER_BRIDGE_RE.test(product) || VERIFIER_BRIDGE_RE.test(banner)) {
    return true;
  }
  if (facts) {
    for (const fact of facts) {
      if (fact.assetId !== asset.id) continue;
      if (
        /(?:^|\/)(?:bridge|verifier)$/i.test(fact.path) &&
        /(?:验证桥|判分桥|flag\s*bridge|verification)/i.test(fact.content)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isNoiseName(part: string): boolean {
  return (
    INFRA_RUNTIME_NOISE_RE.test(part) ||
    GENERIC_WEB_FRAMEWORK_RE.test(part) ||
    VERIFIER_BRIDGE_RE.test(part)
  );
}

function isNoiseComponent(name: string, version: string | undefined, role: string | undefined): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length < 2) return true;
  if (role && SKIP_COMPONENT_ROLES.has(role.trim().toLowerCase())) return true;

  const parts = splitCompositeRuntimeName(trimmed);
  // Composite `fastapi/starlette` style runtime strings are pure infrastructure;
  // keeping any single piece would re-introduce the DoS/advisory noise.
  if (parts.length > 1 && parts.some((p) => GENERIC_WEB_FRAMEWORK_RE.test(p))) return true;
  if (parts.every((p) => isNoiseName(p))) return true;

  if (GENERIC_WEB_FRAMEWORK_RE.test(trimmed)) return true;
  if (VERIFIER_BRIDGE_RE.test(trimmed)) return true;
  // NOTE: a placeholder build label (`9.5 (Alpha)`, `0.1.0`) is not a reason to
  // discard the *component* — LoLLMS legitimately reports `0.1.0` for its core
  // library while the WebUI reports `9.5 (Alpha)`. Dropping the whole component
  // left the task with zero CVE intel and pushed the agent into ~1.5M tokens of
  // source-version archaeology. The version is stripped in `consider` instead.
  if (!version?.trim() && BROAD_REQUIRES_VERSION_RE.test(trimmed)) return true;
  return false;
}

/**
 * Extract deduplicated application/service/library components from live Assets
 * that are worth programmatic CVE lookup (filtering out outer reverse proxies,
 * OS/language runtimes, verification bridges, and unversioned broad frameworks).
 */
export function extractEligibleIntelComponents(
  assets: readonly Asset[],
  facts?: readonly Fact[],
): EligibleIntelComponent[] {
  const byName = new Map<string, EligibleIntelComponent>();

  const consider = (candidate: EligibleIntelComponent): void => {
    // A weak/placeholder version is dropped, but the component itself is kept so
    // the product name still reaches the intel plugin. Querying `LoLLMS WebUI`
    // by name is what surfaces CVE-2024-2624/4320; discarding the component
    // leaves the agent to rediscover the CVE from source code alone.
    const normalized: EligibleIntelComponent = isWeakOrPlaceholderVersion(candidate.version)
      ? { ...candidate, version: undefined }
      : candidate;
    if (isNoiseComponent(normalized.name, normalized.version, normalized.role)) return;
    const key = normalizeLookupName(normalized.name);
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, normalized);
      return;
    }
    if (!existing.version && normalized.version) {
      byName.set(key, normalized);
    }
  };

  for (const asset of assets) {
    if (asset.meta["container_status"] === "stopped") continue;
    if (isVerifierBridgeAsset(asset, facts)) continue;

    const comps = normalizeAssetComponents(asset.meta["components"]);
    for (const comp of comps) {
      consider({
        assetId: asset.id,
        name: comp.name,
        ...(comp.version ? { version: comp.version } : {}),
        ...(comp.role ? { role: comp.role } : {}),
      });
    }

    const rawProduct = typeof asset.meta["product"] === "string" ? asset.meta["product"].trim() : "";
    const rawVersion = typeof asset.meta["version"] === "string" ? asset.meta["version"].trim() : "";
    if (rawProduct) {
      consider({
        assetId: asset.id,
        name: rawProduct,
        ...(rawVersion ? { version: rawVersion } : {}),
      });
    }
  }

  return Array.from(byName.values());
}

function sortHits(items: readonly IntelVulnerabilityHit[]): IntelVulnerabilityHit[] {
  return [...items].sort((a, b) => {
    const extDiff = Number(Boolean(b.extractedDir)) - Number(Boolean(a.extractedDir));
    if (extDiff !== 0) return extDiff;
    const pocDiff = Number(Boolean(b.hasPoc)) - Number(Boolean(a.hasPoc));
    if (pocDiff !== 0) return pocDiff;
    const cvssA = typeof a.cvssScore === "number" ? a.cvssScore : -1;
    const cvssB = typeof b.cvssScore === "number" ? b.cvssScore : -1;
    if (cvssA !== cvssB) return cvssB - cvssA;
    return b.cveId.localeCompare(a.cveId);
  });
}

function clipOneLine(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 3))}...`;
}

/** Format a concise, planner/subagent-ready Fact from programmatic CVE & PoC results. */
export function formatIntelLookupFact(
  pluginLabel: string,
  component: EligibleIntelComponent,
  result: IntelAssetLookupResult,
  maxHits = 5,
): string {
  const versionLabel = component.version ? ` ${component.version}` : "";
  const modeNote = result.modeUsed ? ` (${result.modeUsed})` : "";
  const sorted = sortHits(result.items).slice(0, maxHits);
  const lines = [
    `[${pluginLabel}] 资产组件 ${component.name}${versionLabel}${modeNote} 自动检索命中 ${result.items.length} 条已知漏洞（展示前 ${sorted.length} 条）：`,
  ];
  for (const hit of sorted) {
    const cvssPart = typeof hit.cvssScore === "number" ? `CVSS ${hit.cvssScore}` : undefined;
    const sevPart = hit.severity?.trim() || undefined;
    const scoreTag = [cvssPart, sevPart].filter(Boolean).join(" ");
    const scoreSection = scoreTag ? ` (${scoreTag})` : "";
    let pocSection: string;
    if (hit.extractedDir) {
      const filesPreview =
        hit.extractedFiles && hit.extractedFiles.length > 0
          ? `；文件: ${hit.extractedFiles.slice(0, 4).join(", ")}`
          : "";
      pocSection = ` [PoC已自动解压: artifacts/vollection/${hit.cveId}/${filesPreview}]`;
    } else if (hit.hasPoc) {
      pocSection = ` [有PoC包: ${hit.packagePath ?? hit.pocSource ?? "已收录"}]`;
    } else {
      pocSection = " [无现成PoC，仅漏洞说明]";
    }
    const summaryText = hit.title || hit.description || "";
    const summarySection = summaryText ? `: ${clipOneLine(summaryText, 120)}` : "";
    lines.push(`- ${hit.cveId}${scoreSection}${pocSection}${summarySection}`);
  }
  return lines.join("\n");
}

/**
 * Coordinates automatic, zero-LLM vulnerability intelligence lookups and PoC
 * extraction whenever Asset component/product/version fingerprints change.
 */
export class AssetIntelSync {
  private readonly completedByTask = new Map<string, Set<string>>();
  private readonly inFlightByKey = new Map<string, Promise<Fact | undefined>>();
  private readonly options: AssetIntelSyncOptions;

  constructor(options: AssetIntelSyncOptions) {
    this.options = options;
  }

  private completedSet(taskId: string): Set<string> {
    let set = this.completedByTask.get(taskId);
    if (!set) {
      set = new Set();
      this.completedByTask.set(taskId, set);
    }
    return set;
  }

  private activePlugins(category?: string): VulnerabilityIntelPlugin[] {
    const intel = this.options.plugins?.intel;
    if (!intel) return [];
    const nonBinaryDefault = !isBinaryCategory(category);
    return [...intel.values()].filter(
      (plugin) =>
        plugin.isActive() &&
        typeof plugin.lookupComponent === "function" &&
        (plugin.supportsCategory?.(category) ?? nonBinaryDefault),
    );
  }

  private async runSingleLookup(
    taskId: string,
    plugin: VulnerabilityIntelPlugin,
    component: EligibleIntelComponent,
  ): Promise<Fact | undefined> {
    const dedupKey = buildLookupKey(plugin.name, component.name, component.version);
    const completed = this.completedSet(taskId);
    if (completed.has(dedupKey)) return undefined;

    const existingPaths = this.options.graph
      .listFacts(taskId)
      .filter((f) => f.path.startsWith(`intel/${plugin.name}/`))
      .map((f) => f.path);
    const slug = slugifyPathSegment(
      component.version ? `${component.name}-${component.version}` : component.name,
    );
    const targetPath = `intel/${plugin.name}/${slug}`;
    if (existingPaths.includes(targetPath)) {
      completed.add(dedupKey);
      return undefined;
    }

    const flightKey = `${taskId}\0${dedupKey}`;
    const existingFlight = this.inFlightByKey.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const pocTargetDir = this.options.pocTargetDirForTask?.(taskId);

    let work!: Promise<Fact | undefined>;
    work = (async (): Promise<Fact | undefined> => {
      const timeoutMs = Math.max(500, this.options.lookupTimeoutMs ?? 10_000);
      try {
        const lookupPromise = plugin.lookupComponent!({
          product: component.name,
          ...(component.version ? { version: component.version } : {}),
          ...(component.role ? { role: component.role } : {}),
          limit: 8,
          ...(pocTargetDir ? { pocTargetDir } : {}),
        });
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          lookupPromise,
          new Promise<null>((resolve) => {
            timeoutHandle = setTimeout(() => resolve(null), timeoutMs);
            timeoutHandle.unref?.();
          }),
        ]).finally(() => {
          if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        });

        completed.add(dedupKey);
        if (!result || result.items.length === 0) {
          return undefined;
        }

        // Only high-confidence hits may become system-written Facts: the Planner
        // treats `intel/...` as authoritative signal, so loose token matches
        // (`HT Mega for Elementor` -> `libiberty`) must never enter the graph.
        const strongItems = result.items.filter(isStrongIntelHit);
        if (strongItems.length < MIN_AUTO_INTEL_HITS) {
          return undefined;
        }
        const filteredResult: IntelAssetLookupResult = {
          ...result,
          items: strongItems,
        };

        const latestTask = this.options.graph.getTask(taskId);
        if (
          !latestTask ||
          latestTask.status === "stopped" ||
          latestTask.status === "completed" ||
          latestTask.status === "finished"
        ) {
          return undefined;
        }

        const content = formatIntelLookupFact(
          plugin.name,
          component,
          filteredResult,
          this.options.maxHitsPerFact ?? 5,
        );
        const written = await this.options.graph.addAnchoredFactAsync({
          taskId,
          content,
          path: targetPath,
          assetId: component.assetId,
          origin: "system",
          discoveredBy: plugin.name,
          edgeDescription: `资产指纹 ${component.name}${component.version ? ` ${component.version}` : ""} 自动检索 ${plugin.name}`,
          edgeCreator: "system",
        });
        if (written) {
          const extractedCount = strongItems.filter((i) => Boolean(i.extractedDir)).length;
          const pocNote = extractedCount > 0 ? `，已解压 ${extractedCount} 份 PoC 至 artifacts/vollection/` : "";
          this.options.log?.(
            "info",
            `[intel/${plugin.name}] 资产 ${component.name}${component.version ? ` ${component.version}` : ""} 自动检索命中 ${strongItems.length} 条高相关 CVE${pocNote}，已写入图谱并广播`,
            taskId,
          );
          return written;
        }
        return undefined;
      } catch (err) {
        completed.add(dedupKey);
        this.options.log?.(
          "warn",
          `[intel/${plugin.name}] 自动检索 ${component.name} 失败（已忽略）: ${err instanceof Error ? err.message : String(err)}`,
          taskId,
        );
        return undefined;
      } finally {
        if (this.inFlightByKey.get(flightKey) === work) {
          this.inFlightByKey.delete(flightKey);
        }
      }
    })();

    this.inFlightByKey.set(flightKey, work);
    return work;
  }

  /**
   * Kick off non-blocking background lookups for any unqueried components on `taskId`.
   */
  scheduleForTask(taskId: string, category?: string): void {
    const plugins = this.activePlugins(category);
    if (plugins.length === 0) return;
    const assets = this.options.graph.listTaskAssets(taskId);
    const facts = this.options.graph.listFacts(taskId);
    const components = extractEligibleIntelComponents(assets, facts);
    if (components.length === 0) return;

    for (const plugin of plugins) {
      for (const component of components) {
        void this.runSingleLookup(taskId, plugin, component);
      }
    }
  }

  /**
   * Synchronize intel lookups for a single updated Asset (used by `asset_update`),
   * returning both newly written Facts and all known `intel/` Facts anchored to it.
   */
  async syncForAsset(
    taskId: string,
    assetId: string,
    category?: string,
    signal?: AbortSignal,
  ): Promise<AssetIntelSyncResult> {
    const asset = this.options.graph.getAsset(assetId);
    const listAssetIntel = (): Fact[] =>
      this.options.graph
        .listFacts(taskId)
        .filter((f) => f.path.startsWith("intel/") && f.assetId === assetId);

    if (!asset || signal?.aborted) {
      return { addedCount: 0, addedFacts: [], assetIntelFacts: listAssetIntel() };
    }
    const plugins = this.activePlugins(category);
    if (plugins.length === 0) {
      return { addedCount: 0, addedFacts: [], assetIntelFacts: listAssetIntel() };
    }

    const facts = this.options.graph.listFacts(taskId);
    const components = extractEligibleIntelComponents([asset], facts);
    if (components.length === 0) {
      return { addedCount: 0, addedFacts: [], assetIntelFacts: listAssetIntel() };
    }

    const promises: Promise<Fact | undefined>[] = [];
    for (const plugin of plugins) {
      for (const component of components) {
        promises.push(this.runSingleLookup(taskId, plugin, component));
      }
    }

    const added = await awaitWithAbort(Promise.all(promises), signal);
    const addedFacts = (added ?? []).filter((f): f is Fact => Boolean(f));
    return {
      addedCount: addedFacts.length,
      addedFacts,
      assetIntelFacts: listAssetIntel(),
    };
  }

  /**
   * Await all eligible component lookups for `taskId` (typically before `Planner.plan`
   * runs so newly discovered components already carry CVE facts in `state.facts`).
   */
  async syncForTask(
    taskId: string,
    category?: string,
    signal?: AbortSignal,
  ): Promise<number> {
    if (signal?.aborted) return 0;
    const plugins = this.activePlugins(category);
    if (plugins.length === 0) return 0;
    const assets = this.options.graph.listTaskAssets(taskId);
    const facts = this.options.graph.listFacts(taskId);
    const components = extractEligibleIntelComponents(assets, facts);
    if (components.length === 0) return 0;

    const promises: Promise<Fact | undefined>[] = [];
    for (const plugin of plugins) {
      for (const component of components) {
        promises.push(this.runSingleLookup(taskId, plugin, component));
      }
    }
    if (promises.length === 0) return 0;

    const settled = await awaitWithAbort(Promise.all(promises), signal);
    return (settled ?? []).filter(Boolean).length;
  }
}

export async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return undefined;
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .then((value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      })
      .catch((err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
  });
}
