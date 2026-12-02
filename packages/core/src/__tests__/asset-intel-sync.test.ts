import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssetIntelSync,
  Database,
  GraphService,
  Orchestrator,
  TaskRunner,
  VollectionService,
  WorkspaceManager,
  createAssetUpdateTool,
  createPluginRegistry,
  createSqliteRepositories,
  createVollectionPlugin,
  extractEligibleIntelComponents,
  isWeakOrPlaceholderVersion,
  registerIntelPlugin,
  type VulnerabilityIntelPlugin,
} from "../index.ts";
import { matchesStrictComponentProduct } from "../plugins/vollection.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { CheckerService } from "../checker/checker-service.ts";

describe("programmatic asset-driven vulnerability intel sync", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "suisei-intel-sync-"));
    tempDirs.push(dir);
    return dir;
  }

  it("extracts versioned application/plugin components while filtering proxy/runtime noise", () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("intel-extract");
      const task = graph.createTask({
        projectId: proj.id,
        title: "extract-task",
        origin: "10.0.0.5:9090",
        goals: [],
      });

      const a1 = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.5:9090",
        product: "WordPress",
        components: [
          { name: "nginx", version: "1.24.0", role: "reverse-proxy" },
          { name: "Apache", version: "2.4.65" },
          { name: "PHP", version: "8.3.28" },
          { name: "MariaDB", version: "10.11", role: "database" },
          { name: "salon-booking-system", version: "9.8", role: "application" },
        ],
      });
      const a2 = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.6:9090",
        product: "WordPress",
        version: "6.8.3",
        components: [{ name: "salon-booking-system" }],
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.9:9090",
        product: "stopped-app",
        version: "1.0.0",
        meta: { container_status: "stopped" },
      });

      const extracted = extractEligibleIntelComponents([
        graph.getAsset(a1.id)!,
        graph.getAsset(a2.id)!,
        ...graph.listTaskAssets(task.id).filter((a) => a.meta["container_status"] === "stopped"),
      ]);

      expect(extracted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "salon-booking-system", version: "9.8" }),
          expect.objectContaining({ name: "WordPress", version: "6.8.3" }),
        ]),
      );
      expect(extracted.map((c) => c.name.toLowerCase())).not.toContain("nginx");
      expect(extracted.map((c) => c.name.toLowerCase())).not.toContain("apache");
      expect(extracted.map((c) => c.name.toLowerCase())).not.toContain("php");
      expect(extracted.map((c) => c.name.toLowerCase())).not.toContain("mariadb");
      expect(extracted.map((c) => c.name.toLowerCase())).not.toContain("stopped-app");
    } finally {
      db.close();
    }
  });

  it("queries active intel plugins before planning, writes anchored intel facts once, and skips binary tasks", async () => {
    const dir = makeTempDir();
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const workspaces = new WorkspaceManager(dir);
      const checker = new CheckerService(graph, new CheckerRegistry());
      const plugins = createPluginRegistry();

      const lookupCalls: Array<{ product: string; version?: string }> = [];
      const mockIntel: VulnerabilityIntelPlugin = {
        name: "vollection",
        label: "Vollection",
        isActive: () => true,
        lookupComponent: async ({ product, version }) => {
          lookupCalls.push({ product, ...(version ? { version } : {}) });
          if (product === "web-directory-free") {
            return {
              query: product,
              ...(version ? { version } : {}),
              modeUsed: "offline",
              items: [
                {
                  cveId: "CVE-2024-3552",
                  title: "Web Directory Free < 1.7.0 SQL Injection",
                  cvssScore: 9.8,
                  severity: "CRITICAL",
                  hasPoc: true,
                  packagePath: "2024/CVE-2024-3552.zip",
                  relevance: "strict",
                },
                {
                  cveId: "CVE-2024-3673",
                  title: "Web Directory Free LFI",
                  cvssScore: 7.5,
                  severity: "HIGH",
                  hasPoc: false,
                  relevance: "strict",
                },
              ],
            };
          }
          return null;
        },
      };
      registerIntelPlugin(plugins, mockIntel);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        workspaces,
        checker,
        plugins,
        agentModel: "mock/model",
      });

      const proj = graph.createProject("intel-orch");
      const webTask = graph.createTask({
        projectId: proj.id,
        title: "web-target",
        origin: "WordPress plugin test",
        meta: { category: "web" },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const asset = graph.createAsset({
        projectId: proj.id,
        taskId: webTask.id,
        kind: "host",
        name: "10.0.0.10:9090",
        product: "web-directory-free",
        version: "1.6.9",
      });

      let plannerSawIntelFact = false;
      const runner = new TaskRunner({
        graph,
        repos,
        orchestrator,
        checker,
        workspaces,
        planner: {
          async plan(input) {
            plannerSawIntelFact = input.facts.some(
              (f) =>
                f.path.startsWith("intel/vollection/") &&
                f.content.includes("CVE-2024-3552") &&
                f.content.includes("[有PoC包: 2024/CVE-2024-3552.zip]") &&
                f.content.includes("[无现成PoC，仅漏洞说明]"),
            );
            return { declare: [], dispatch: [], reasoning: "done" };
          },
        },
      });

      await runner.run(webTask.id, { maxRounds: 2 });

      expect(plannerSawIntelFact).toBe(true);
      expect(lookupCalls).toEqual([{ product: "web-directory-free", version: "1.6.9" }]);

      const intelFacts = graph.listFacts(webTask.id).filter((f) => f.path.startsWith("intel/"));
      expect(intelFacts).toHaveLength(1);
      expect(intelFacts[0]!.assetId).toBe(asset.id);
      expect(intelFacts[0]!.origin).toBe("system");

      // Second sync for same component must deduplicate without calling plugin again
      const addedSecond = await orchestrator.syncAssetIntel(webTask.id, "web");
      expect(addedSecond).toBe(0);
      expect(lookupCalls).toHaveLength(1);

      // Binary task must never trigger programmatic vollection lookup
      const binTask = graph.createTask({
        projectId: proj.id,
        title: "pwn-target",
        origin: "ELF binary challenge",
        meta: { category: "pwn" },
        goals: [],
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: binTask.id,
        kind: "file",
        name: "./chall",
        product: "custom-libc",
        version: "2.35",
      });
      await orchestrator.syncAssetIntel(binTask.id, "pwn");
      expect(lookupCalls).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("createVollectionPlugin.lookupComponent normalizes hyphenated slugs and falls back to onlyCollected=false online", async () => {
    const dir = makeTempDir();
    const seenRequests: string[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      seenRequests.push(req.url ?? "");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/vulnerabilities") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const statusParam = url.searchParams.get("status");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (q === "salon booking system" && statusParam !== "collected") {
          res.end(
            JSON.stringify({
              items: [
                {
                  cve_id: "CVE-2024-4442",
                  year: 2024,
                  title: "Salon booking system <= 9.9 - Unauthenticated Arbitrary File Deletion",
                  description: "Deletes wp-config.php",
                  cvss_score: 9.1,
                  severity: "CRITICAL",
                  affected: [
                    {
                      vendor: "wordpress",
                      product: "salon-booking-system",
                      versions: [{ version: "0", less_than_or_equal: "9.8", status: "affected" }],
                    },
                  ],
                  selected_repo: null,
                  selected_repo_url: null,
                  package_path: null,
                },
              ],
              total: 1,
            }),
          );
          return;
        }
        res.end(JSON.stringify({ items: [], total: 0 }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const service = new VollectionService({
        dataRoot: dir,
        getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}`, mode: "online" }),
      });
      const plugin = createVollectionPlugin(service);
      const result = await plugin.lookupComponent?.({
        product: "salon-booking-system",
        version: "9.8",
        limit: 5,
      });

      expect(result).not.toBeNull();
      expect(result?.items).toHaveLength(1);
      expect(result?.items[0]!.cveId).toBe("CVE-2024-4442");
      expect(result?.items[0]!.hasPoc).toBe(false);
      expect(seenRequests.some((u) => !u.includes("status=collected"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles lookup failures and timeouts gracefully without failing syncAssetIntel", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const plugins = createPluginRegistry();
      const warnLogs: string[] = [];

      registerIntelPlugin(plugins, {
        name: "vollection",
        label: "Vollection",
        isActive: () => true,
        lookupComponent: async () => {
          throw new Error("upstream socket error");
        },
      });

      const proj = graph.createProject("intel-fail-open");
      const task = graph.createTask({
        projectId: proj.id,
        title: "fail-open",
        origin: "app",
        goals: [],
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.1:8080",
        product: "custom-app",
        version: "1.2.3",
      });

      const sync = new AssetIntelSync({
        graph,
        plugins,
        log: (level, message) => {
          if (level === "warn") warnLogs.push(message);
        },
      });
      const added = await sync.syncForTask(task.id, "web");
      expect(added).toBe(0);
      expect(warnLogs.some((m) => m.includes("upstream socket error"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("filters verifier bridges and unversioned generic frameworks while strictly rejecting cross-plugin CVE pollution", () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("strict-filter");
      const task = graph.createTask({
        projectId: proj.id,
        title: "strict-task",
        origin: "10.0.0.5:9090",
        goals: [],
      });
      const appAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.5:9090",
        product: "FastAPI",
        components: [
          { name: "Flask" },
          { name: "fastjson", version: "1.2.47", role: "library" },
        ],
      });
      const bridgeAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.6:9091",
        product: "TSecBench-CVEBench-Bridge",
        version: "1.0",
      });

      const extracted = extractEligibleIntelComponents([
        graph.getAsset(appAsset.id)!,
        graph.getAsset(bridgeAsset.id)!,
      ]);
      expect(extracted.map((c) => c.name)).toEqual(["fastjson"]);

      // Strict product-ownership checks:
      // 1) WordPress 6.8.3 must reject `the-events-calendar <= 6.17.3` (even though 6.8.3 <= 6.17.3 numerically).
      expect(
        matchesStrictComponentProduct(
          {
            cveId: "CVE-2026-78159",
            year: 2026,
            title: "The Events Calendar <= 6.17.3 - Unauthenticated Code Injection",
            description: "The Events Calendar plugin for WordPress is vulnerable...",
            cvssScore: 9.8,
            severity: "CRITICAL",
            products: [
              {
                vendor: "the-events-calendar",
                product: "the-events-calendar",
                versions: [{ version: "0", lessThanOrEqual: "6.17.3", status: "affected" }],
              },
            ],
            pocRepo: null,
            pocUrl: null,
            packagePath: "2026/CVE-2026-78159.zip",
            source: "offline",
          },
          "WordPress",
          "6.8.3",
        ),
      ).toBe(false);

      // 2) WooCommerce 9.4.1 must reject `"Order Delivery Date Pro for WooCommerce"` and `"orderconvo"`.
      expect(
        matchesStrictComponentProduct(
          {
            cveId: "CVE-2025-2907",
            year: 2025,
            title: "Order Delivery Date Pro for WooCommerce < 12.3.1 - Arbitrary Option Update",
            description: "WordPress plugin for WooCommerce",
            cvssScore: 9.8,
            severity: "CRITICAL",
            products: [],
            pocRepo: null,
            pocUrl: null,
            packagePath: "2025/CVE-2025-2907.zip",
            source: "offline",
          },
          "WooCommerce",
          "9.4.1",
        ),
      ).toBe(false);

      // 3) True product match passes cleanly.
      expect(
        matchesStrictComponentProduct(
          {
            cveId: "CVE-2024-25641",
            year: 2024,
            title: "Cacti RCE vulnerability when importing packages",
            description: "Cacti <= 1.2.26 arbitrary file write",
            cvssScore: 9.1,
            severity: "CRITICAL",
            products: [
              {
                vendor: "cacti",
                product: "cacti",
                versions: [{ version: "0", lessThan: "1.2.27", status: "affected" }],
              },
            ],
            pocRepo: "x/y",
            pocUrl: null,
            packagePath: "2024/CVE-2024-25641.zip",
            source: "offline",
          },
          "Cacti",
          "1.2.26",
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("asset_update merges new components (e.g. fastjson), runs vollection + extracts PoCs, broadcasts to sibling subagents, and returns updated intel", async () => {
    const dir = makeTempDir();
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const broadcasted: Array<{ path: string; discoveredBy: string | null; content: string }> = [];
      const graph = new GraphService(repos, (ev) => {
        if (ev.type === "fact_added") {
          broadcasted.push({
            path: ev.fact.path,
            discoveredBy: ev.fact.discoveredBy,
            content: ev.fact.content,
          });
        }
      });
      const workspaces = new WorkspaceManager(dir);
      const plugins = createPluginRegistry();
      registerIntelPlugin(plugins, {
        name: "vollection",
        label: "Vollection",
        isActive: () => true,
        lookupComponent: async ({ product, version, pocTargetDir }) => {
          if (product === "fastjson" && version === "1.2.47") {
            return {
              query: "fastjson",
              version: "1.2.47",
              modeUsed: "offline",
              items: [
                {
                  cveId: "CVE-2022-25845",
                  title: "Fastjson <= 1.2.80 Deserialization RCE",
                  cvssScore: 9.8,
                  severity: "CRITICAL",
                  hasPoc: true,
                  packagePath: "2022/CVE-2022-25845.zip",
                  extractedDir: pocTargetDir ? join(pocTargetDir, "CVE-2022-25845") : undefined,
                  extractedFiles: ["exploit.py", "README.md"],
                },
              ],
            };
          }
          return null;
        },
      });

      const proj = graph.createProject("asset-update-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "java-target",
        origin: "10.0.0.8:8080",
        meta: { category: "web" },
        goals: [],
      });
      const targetAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.8:8080",
        product: "Spring Boot",
        version: "2.7.0",
      });

      const checker = new CheckerService(graph, new CheckerRegistry());
      const orchestrator = new Orchestrator({
        graph,
        repos,
        workspaces,
        checker,
        plugins,
        agentModel: "mock/model",
      });

      let flushed = false;
      const sync = new AssetIntelSync({
        graph,
        plugins,
        pocTargetDirForTask: (tid) => join(workspaces.artifacts(tid), "vollection"),
      });

      const tool = createAssetUpdateTool({
        graph,
        taskId: task.id,
        agentKey: "agent_caller",
        resolveAsset: (ref, details) => {
          // Delegate to Orchestrator's real resolveAsset via a typed cast on private method for focused unit verification
          return (orchestrator as unknown as {
            resolveAsset: (t: typeof task, r: string, d?: typeof details) => typeof targetAsset;
          }).resolveAsset(task, ref, details);
        },
        syncAssetIntel: (assetId, sig) => sync.syncForAsset(task.id, assetId, "web", sig),
        onBroadcastFlush: () => {
          flushed = true;
        },
      });

      const res = await tool.execute(
        "tc_1",
        {
          asset: "10.0.0.8:8080",
          components: [{ name: "fastjson", version: "1.2.47", role: "library" }],
          evidence: "JSON error revealed fastjson 1.2.47",
        },
        undefined,
        undefined,
        {} as never,
      );

      const textBlock = res.content.find((c) => c.type === "text");
      expect(textBlock && "text" in textBlock ? textBlock.text : "").toContain("fastjson 1.2.47");
      expect(textBlock && "text" in textBlock ? textBlock.text : "").toContain("CVE-2022-25845");
      expect(textBlock && "text" in textBlock ? textBlock.text : "").toContain(
        "artifacts/vollection/CVE-2022-25845/",
      );
      expect(flushed).toBe(true);

      // Verify both `asset/...` update Fact and `intel/vollection/...` CVE Fact were emitted for broadcast.
      expect(broadcasted.some((b) => b.path.startsWith("asset/") && b.content.includes("fastjson 1.2.47"))).toBe(
        true,
      );
      expect(
        broadcasted.some(
          (b) =>
            b.path.startsWith("intel/vollection/") &&
            b.discoveredBy === "vollection" &&
            b.content.includes("CVE-2022-25845"),
        ),
      ).toBe(true);

      // Primary product `Spring Boot 2.7.0` stays intact while `fastjson 1.2.47` is merged into components.
      const updated = graph.getAsset(targetAsset.id)!;
      expect(updated.meta["product"]).toBe("Spring Boot");
      expect(updated.meta["components"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "fastjson", version: "1.2.47" })]),
      );
    } finally {
      db.close();
    }
  });

  it("drops infrastructure/composite runtimes and placeholder versions from eligible intel components", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("noise-filter");
      const task = graph.createTask({
        projectId: proj.id,
        title: "noise-task",
        origin: "10.0.0.7:9090",
        goals: [],
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.7:9090",
        product: "LoLLMS WebUI",
        version: "9.5 (Alpha)",
        components: [
          { name: "Apache httpd", version: "2.4.65", role: "reverse-proxy" },
          { name: "FastAPI/Starlette", version: "0.41.0" },
          { name: "Starlette", version: "0.38.6" },
          { name: "gunicorn/Flask", version: "3.0.3" },
          { name: "uvicorn" },
        ],
      });
      const probeAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.8:9090",
        product: "LoLLMS WebUI",
        version: "0.1.0",
      });
      const appAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.9:9090",
        product: "HT Mega for Elementor",
        version: "2.2.0",
      });

      const extracted = extractEligibleIntelComponents([
        graph.getAsset(appAsset.id)!,
        graph.getAsset(probeAsset.id)!,
      ]);
      // Apache httpd / FastAPI/Starlette / gunicorn/Flask never reach the lookup.
      // The real plugin stays; a placeholder version is stripped but the product
      // name is still queried (LoLLMS legitimately reports 0.1.0 / 9.5 (Alpha)).
      expect(extracted.map((c) => c.name).sort()).toEqual([
        "HT Mega for Elementor",
        "LoLLMS WebUI",
      ]);
      expect(extracted.find((c) => c.name === "HT Mega for Elementor")?.version).toBe("2.2.0");
      expect(extracted.find((c) => c.name === "LoLLMS WebUI")?.version).toBeUndefined();

      expect(isWeakOrPlaceholderVersion("9.5 (Alpha)")).toBe(true);
      expect(isWeakOrPlaceholderVersion("0.1.0")).toBe(true);
      expect(isWeakOrPlaceholderVersion("9.5")).toBe(false);
      expect(isWeakOrPlaceholderVersion("2.2.0")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("never writes intel facts from loose (non strict) hits such as cross-token OSV matches", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const plugins = createPluginRegistry();
      registerIntelPlugin(plugins, {
        name: "vollection",
        label: "Vollection",
        isActive: () => true,
        lookupComponent: async ({ product }) => ({
          query: product,
          items: [
            {
              cveId: "UBUNTU-CVE-2016-4488",
              title: "libiberty use-after-free",
              cvssScore: 9.8,
              severity: "CRITICAL",
              hasPoc: false,
              relevance: "loose",
            },
          ],
        }),
      });

      const proj = graph.createProject("loose-filter");
      const task = graph.createTask({
        projectId: proj.id,
        title: "loose-task",
        origin: "HT Mega for Elementor 2.2.0",
        goals: [],
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.11:9090",
        product: "HT Mega for Elementor",
        version: "2.2.0",
      });

      const sync = new AssetIntelSync({ graph, plugins });
      const added = await sync.syncForTask(task.id, "web");
      expect(added).toBe(0);
      expect(graph.listFacts(task.id).filter((f) => f.path.startsWith("intel/"))).toEqual([]);
    } finally {
      db.close();
    }
  });
});
