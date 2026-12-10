import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssetAutoEnricher,
  AssetIntelSync,
  createSubprocessProbeRunner,
  Database,
  GraphService,
  Orchestrator,
  WorkspaceManager,
  createAssetUpdateTool,
  createPluginRegistry,
  createSqliteRepositories,
  extractNucleiCveLookupParams,
  parseNucleiTechFindings,
  registerIntelPlugin,
  renderAsset,
  resolveDiscoveryScriptPath,
  shouldAutoEnrichAsset,
  shouldRunAutoNucleiCve,
  type AssetEnrichProbeRunner,
  type VulnerabilityIntelPlugin,
} from "../index.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { CheckerService } from "../checker/checker-service.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("programmatic asset auto-enrichment (port + nuclei tech -> Asset + CVE intel)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "suisei-asset-enrich-"));
    tempDirs.push(dir);
    return dir;
  }

  it("parses nuclei tech & exposed-panel findings while filtering generic noise", () => {
    const parsed = parseNucleiTechFindings({
      ok: true,
      mode: "tech",
      target: "http://10.0.0.5:8080/",
      findings: [
        {
          templateId: "http-missing-security-headers",
          name: "HTTP Missing Security Headers",
          severity: "info",
        },
        {
          templateId: "waf-detect",
          name: "Wappalyzer Tech Detect",
          severity: "info",
        },
        {
          templateId: "nginx-version",
          name: "Nginx Version",
          severity: "info",
          matchedAt: "http://10.0.0.5:8080/",
          extracted: ["nginx/1.24.0"],
          tags: ["tech", "nginx"],
        },
        {
          templateId: "grafana-detect",
          name: "Grafana Detection",
          severity: "info",
          matchedAt: "http://10.0.0.5:8080/login",
          extracted: ["8.3.0", "<html>not a version string because spaces</html>"],
          tags: ["tech", "grafana", "panel"],
          cveIds: ["cve-2021-43798"],
        },
      ],
    });

    expect(parsed.product).toBe("Grafana");
    expect(parsed.version).toBe("8.3.0");
    expect(parsed.cveIds).toEqual(["CVE-2021-43798"]);
    expect(parsed.matchedUrls).toEqual([
      "http://10.0.0.5:8080/",
      "http://10.0.0.5:8080/login",
    ]);
    expect(parsed.components).toEqual([
      { name: "Nginx", version: "1.24.0", role: "reverse-proxy" },
      { name: "Grafana", version: "8.3.0", role: "application" },
    ]);
  });

  it("accepts a timed-out nuclei report that still carries partial JSON instead of discarding it", async () => {
    const tempDir = makeTempDir();
    const fakePy = join(tempDir, "fake-python.sh");
    const partialJson = JSON.stringify({
      ok: false,
      timedOut: true,
      mode: "tech",
      target: "http://10.0.0.20/",
      findingCount: 1,
      findings: [
        {
          templateId: "grafana-detect",
          name: "Grafana Detection",
          severity: "info",
          tags: ["tech", "grafana"],
        },
      ],
      stderr: "nuclei exceeded --max-time 17s (partial findings preserved)",
    });
    writeFileSync(fakePy, `#!/bin/sh\nprintf '%s' '${partialJson}'\nexit 1\n`, {
      mode: 0o755,
    });

    // Reproduces nuclei_probe.py exiting 1 with ok:false + timedOut:true while
    // still emitting usable findings — previously discarded as "Command failed".
    const runner = createSubprocessProbeRunner({
      pythonBin: fakePy,
      repoRoot: REPO_ROOT,
      log: () => undefined,
    });

    const rep = await runner.runNucleiTech("http://10.0.0.20/", { timeoutMs: 30_000 });
    expect(rep).not.toBeNull();
    expect(rep?.timedOut).toBe(true);
    expect(rep?.findings?.[0]?.name).toBe("Grafana Detection");
  });

  it("enriches unknown non-HTTP TCP ports via runNucleiNetwork and renders ports/urls/verified_cves into prompts", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("net-probe-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "net-probe-task",
        origin: "10.0.0.12",
        goals: [],
      });
      const bare = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.12",
      });

      const networkTargets: string[] = [];
      const enricher = new AssetAutoEnricher({
        graph,
        probeRunner: {
          async runFingerprint() {
            return {
              tcp_open: [{ host: "10.0.0.12", port: 10051, service: "unknown" }],
              http: [],
            };
          },
          async runNucleiTech() {
            return null;
          },
          async runNucleiNetwork(targetHostPort) {
            networkTargets.push(targetHostPort);
            return {
              ok: true,
              mode: "network",
              target: targetHostPort,
              findings: [
                {
                  templateId: "zabbix-agent-detect",
                  name: "Zabbix Agent Detection",
                  severity: "info",
                  matchedAt: targetHostPort,
                  extracted: ["6.0.0"],
                  tags: ["network", "zabbix"],
                },
              ],
            };
          },
          async runNucleiCve(targetHostPort, opts) {
            return {
              ok: true,
              mode: "cve",
              target: targetHostPort,
              findings: opts.tags?.includes("zabbix")
                ? [
                    {
                      templateId: "CVE-2024-42327",
                      name: "Zabbix SQLi",
                      severity: "critical",
                      matchedAt: targetHostPort,
                      cveIds: ["CVE-2024-42327"],
                    },
                  ]
                : [],
            };
          },
        },
      });

      await enricher.enrichTaskAssets(task.id, "web");

      expect(networkTargets).toEqual(["10.0.0.12:10051"]);
      const updated = graph.getAsset(bare.id)!;
      expect(updated.meta["product"]).toBe("Zabbix Agent");
      expect(updated.meta["version"]).toBe("6.0.0");
      expect(updated.meta["verified_cves"]).toHaveLength(1);

      const rendered = renderAsset({
        id: updated.id,
        name: updated.name,
        kind: updated.kind,
        state: updated.state,
        meta: updated.meta,
      });
      expect(rendered).toContain("[ports: 10051/unknown]");
      expect(rendered).toContain("[verified-cve: CVE-2024-42327 (CRITICAL)]");
    } finally {
      db.close();
    }
  });

  it("skips nuclei tech probing for HTTP ports the fingerprint probe found unreachable", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("unreachable-port-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "unreachable-port-task",
        origin: "10.0.162.129",
        goals: [],
      });
      const bare = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.162.129",
      });

      const techniTargets: string[] = [];
      const enricher = new AssetAutoEnricher({
        graph,
        probeRunner: {
          async runFingerprint() {
            return {
              tcp_open: [
                { host: "10.0.162.129", port: 80 },
                { host: "10.0.162.129", port: 9090, service: "http" },
              ],
              http: [
                { target: "http://10.0.162.129:80/", reachable: false },
                {
                  target: "http://10.0.162.129:9090/",
                  reachable: true,
                  final_url: "http://10.0.162.129:9090/",
                  status: 200,
                },
              ],
            };
          },
          async runNucleiTech(targetUrl) {
            techniTargets.push(targetUrl);
            return { ok: true, mode: "tech", target: targetUrl, findings: [] };
          },
        },
      });

      await enricher.enrichTaskAssets(task.id, "web");
      // `:80` was probed as unreachable, so no nuclei tech pass may be wasted on it,
      // and the fallback must not resurrect `http://...:80/` either.
      expect(techniTargets).toEqual(["http://10.0.162.129:9090/"]);
      const enrichFact = graph
        .listFacts(task.id)
        .find((f) => f.path.startsWith("asset/enrich-"));
      expect(enrichFact?.content).not.toContain(":80/");
      expect(graph.getAsset(bare.id)!.meta["product"]).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("enforces eligibility rules (skips binary, stopped, and already fingerprinted without bridge special-casing)", () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("elig-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "elig-task",
        origin: "10.0.0.5",
        goals: [],
      });

      const bareIp = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.5",
      });
      const proxyOnly = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "url",
        name: "http://10.0.0.6:8080/",
        components: [{ name: "nginx", version: "1.24.0", role: "reverse-proxy" }],
      });
      const alreadyIdentified = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.7:3000",
        product: "Grafana",
        version: "8.3.0",
      });
      const stopped = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.8",
        meta: { container_status: "stopped" },
      });
      const restarted = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.10",
        meta: {
          auto_enriched_for: "10.0.0.10",
          container_restarted_at: "2026-11-30T10:00:00Z",
        },
      });

      expect(shouldAutoEnrichAsset(bareIp, [], "web")).toBe(true);
      expect(shouldAutoEnrichAsset(bareIp, [], "reverse")).toBe(false);
      expect(shouldAutoEnrichAsset(proxyOnly, [], "web")).toBe(true);
      expect(shouldAutoEnrichAsset(alreadyIdentified, [], "web")).toBe(false);
      expect(shouldAutoEnrichAsset(stopped, [], "web")).toBe(false);
      expect(shouldAutoEnrichAsset(restarted, [], "web")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enriches a bare IP via fingerprint + nuclei tech, updates Asset, writes Facts, and chains into vollection CVE lookup", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("bare-ip-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "bare-ip-task",
        origin: "10.0.0.5",
        goals: [],
      });

      const bareIpAsset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.0.0.5",
      });

      const fingerprintCalls: string[][] = [];
      const nucleiCalls: string[] = [];
      const probeRunner: AssetEnrichProbeRunner = {
        async runFingerprint(targets) {
          fingerprintCalls.push(targets);
          return {
            tcp_open: [
              { host: "10.0.0.5", port: 22, service: "ssh", product: "OpenSSH", version: "8.9p1" },
              { host: "10.0.0.5", port: 8080, service: "http", banner: "HTTP/1.1 200 OK" },
            ],
            http: [
              {
                target: "http://10.0.0.5:8080/",
                reachable: true,
                final_url: "http://10.0.0.5:8080/login",
                status: 200,
                title: "Grafana",
                components: [{ name: "Nginx", version: "1.24.0", role: "reverse-proxy" }],
              },
            ],
          };
        },
        async runNucleiTech(targetUrl) {
          nucleiCalls.push(targetUrl);
          return {
            ok: true,
            mode: "tech",
            target: targetUrl,
            findings: [
              {
                templateId: "grafana-detect",
                name: "Grafana Detection",
                severity: "info",
                matchedAt: targetUrl,
                extracted: ["8.3.0"],
                tags: ["tech", "grafana", "panel"],
              },
            ],
          };
        },
      };

      const intelLookups: Array<{ product: string; version?: string }> = [];
      const plugins = createPluginRegistry();
      const mockVollection: VulnerabilityIntelPlugin = {
        kind: "intel",
        name: "vollection",
        description: "mock vollection",
        isActive: () => true,
        supportsCategory: (cat) => !cat || cat === "web",
        async lookupComponent(input) {
          intelLookups.push({
            product: input.product,
            ...(input.version ? { version: input.version } : {}),
          });
          if (input.product.toLowerCase() === "grafana") {
            return {
              product: input.product,
              ...(input.version ? { version: input.version } : {}),
              total: 1,
              items: [
                {
                  cveId: "CVE-2021-43798",
                  title: "Grafana Directory Traversal",
                  severity: "high",
                  score: 7.5,
                  product: "Grafana",
                  affectedVersion: "<= 8.3.0",
                  hasPoc: true,
                  pocCount: 1,
                  extractedDir: "/tmp/poc/CVE-2021-43798",
                  relevance: "strict",
                },
              ],
            };
          }
          return { product: input.product, total: 0, items: [] };
        },
      };
      registerIntelPlugin(plugins, mockVollection);

      const assetIntelSync = new AssetIntelSync({ graph, plugins });
      const enrichNotifications: Array<{ taskId: string; factPaths: string[] }> = [];
      const enricher = new AssetAutoEnricher({
        graph,
        assetIntelSync,
        probeRunner,
        onAssetEnriched: (tId, _asset, factsAdded) => {
          enrichNotifications.push({
            taskId: tId,
            factPaths: factsAdded.map((f) => f.path),
          });
        },
      });

      const firstCount = await enricher.enrichTaskAssets(task.id, "web");
      expect(firstCount).toBe(1);
      expect(fingerprintCalls).toEqual([["10.0.0.5"]]);
      expect(nucleiCalls).toEqual(["http://10.0.0.5:8080/login"]);

      const updated = graph.getAsset(bareIpAsset.id)!;
      expect(updated.state).toBe("alive");
      expect(updated.meta["product"]).toBe("Grafana");
      expect(updated.meta["version"]).toBe("8.3.0");
      expect(updated.meta["banner"]).toBe("Grafana");
      expect(updated.meta["auto_enriched_for"]).toBe("10.0.0.5");
      expect(updated.meta["discovered_urls"]).toEqual(["http://10.0.0.5:8080/login"]);
      expect(updated.meta["open_ports"]).toEqual([
        { port: 22, service: "ssh", product: "OpenSSH", version: "8.9p1" },
        { port: 8080, service: "http" },
      ]);

      const facts = graph.listFacts(task.id);
      const enrichFact = facts.find((f) => f.path === "asset/enrich-10.0.0.5");
      const intelFact = facts.find((f) => f.path === "intel/vollection/grafana-8.3.0");
      expect(enrichFact).toBeDefined();
      expect(enrichFact?.content).toContain("8080/http");
      expect(enrichFact?.content).toContain("http://10.0.0.5:8080/login");
      expect(enrichFact?.content).toContain("Grafana 8.3.0");
      expect(intelFact).toBeDefined();
      expect(intelFact?.content).toContain("CVE-2021-43798");
      expect(intelLookups).toEqual([{ product: "Grafana", version: "8.3.0" }]);
      expect(enrichNotifications).toEqual([
        {
          taskId: task.id,
          factPaths: ["asset/enrich-10.0.0.5", "intel/vollection/grafana-8.3.0"],
        },
      ]);

      // Second run must deduplicate cleanly without invoking probes again.
      const secondCount = await enricher.enrichTaskAssets(task.id, "web");
      expect(secondCount).toBe(0);
      expect(fingerprintCalls).toHaveLength(1);
      expect(nucleiCalls).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("fails open cleanly when unreachable targets return null/empty probe reports", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("unreachable-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "unreachable-task",
        origin: "192.168.254.99",
        goals: [],
      });
      const bare = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "192.168.254.99",
      });

      let calls = 0;
      const enricher = new AssetAutoEnricher({
        graph,
        probeRunner: {
          async runFingerprint() {
            calls += 1;
            return null;
          },
          async runNucleiTech() {
            throw new Error("should not be called");
          },
        },
      });

      const count = await enricher.enrichTaskAssets(task.id, "web");
      expect(count).toBe(0);
      const updated = graph.getAsset(bare.id)!;
      expect(updated.state).toBe("unknown");
      expect(updated.meta["auto_enriched_for"]).toBe("192.168.254.99");
      expect(
        graph.listFacts(task.id).filter((f) => f.path.startsWith("asset/") || f.path.startsWith("intel/")),
      ).toHaveLength(0);

      // Should not retry already marked unreachable target
      await enricher.enrichTaskAssets(task.id, "web");
      expect(calls).toBe(1);
    } finally {
      db.close();
    }
  });

  it("wires Orchestrator.syncAssetIntel to run bare-IP enrichment before vollection intel sync", async () => {
    const db = new Database(":memory:");
    const tempDir = makeTempDir();
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const workspaces = new WorkspaceManager(join(tempDir, "ws"));
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const plugins = createPluginRegistry();

      const mockVollection: VulnerabilityIntelPlugin = {
        kind: "intel",
        name: "vollection",
        description: "mock vollection",
        isActive: () => true,
        supportsCategory: () => true,
        async lookupComponent(input) {
          if (input.product.toLowerCase() === "minio") {
            return {
              product: "MinIO",
              total: 1,
              items: [
                {
                  cveId: "CVE-2023-28432",
                  title: "MinIO Information Disclosure",
                  severity: "high",
                  score: 7.5,
                  product: "MinIO",
                  hasPoc: false,
                  pocCount: 0,
                  relevance: "strict",
                },
              ],
            };
          }
          return { product: input.product, total: 0, items: [] };
        },
      };
      registerIntelPlugin(plugins, mockVollection);

      const orchestrator = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        assetEnrichProbeRunner: {
          async runFingerprint() {
            return {
              tcp_open: [{ host: "10.10.0.2", port: 9000, service: "http" }],
              http: [
                {
                  target: "http://10.10.0.2:9000/",
                  reachable: true,
                  final_url: "http://10.10.0.2:9000/",
                  status: 200,
                },
              ],
            };
          },
          async runNucleiTech(url) {
            return {
              ok: true,
              mode: "tech",
              target: url,
              findings: [
                {
                  templateId: "minio-detect",
                  name: "MinIO Panel",
                  severity: "info",
                  matchedAt: url,
                  tags: ["panel", "minio"],
                },
              ],
            };
          },
        },
      });

      const proj = graph.createProject("orch-enrich");
      const task = graph.createTask({
        projectId: proj.id,
        title: "orch-task",
        origin: "10.10.0.2",
        goals: [],
        meta: { category: "web" },
      });
      const asset = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "host",
        name: "10.10.0.2",
      });

      const synced = await orchestrator.syncAssetIntel(task.id, "web");
      expect(synced).toBeGreaterThanOrEqual(1);
      const updated = graph.getAsset(asset.id)!;
      expect(updated.meta["product"]).toBe("MinIO");
      const facts = graph.listFacts(task.id);
      expect(facts.some((f) => f.path === "asset/enrich-10.10.0.2")).toBe(true);
      expect(facts.some((f) => f.path === "intel/vollection/minio")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("derives targeted Nuclei CVE lookup ids/tags (including WebUI suffixes) and runs --mode cve via asset_update even on pre-fingerprinted assets", async () => {
    const params = extractNucleiCveLookupParams({
      product: "LoLLMS WebUI",
      components: [
        { name: "Nginx", version: "1.24.0", role: "reverse-proxy" },
        { name: "PostgreSQL", role: "database" },
        { name: "Spring Boot", version: "2.7.0", role: "web-framework" },
      ],
      extraCveIds: ["CVE-2024-1600"],
    });
    expect(params.ids).toEqual(["CVE-2024-1600"]);
    expect(params.tags).toEqual(["lollms-webui", "lollmswebui", "lollms", "spring-boot", "springboot"]);

    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const proj = graph.createProject("cve-verify-proj");
      const task = graph.createTask({
        projectId: proj.id,
        title: "cve-verify-task",
        origin: "http://10.20.0.5:8080/",
        goals: [],
      });
      const preIdentified = graph.createAsset({
        projectId: proj.id,
        taskId: task.id,
        kind: "url",
        name: "http://10.20.0.5:8080/",
        product: "Spring Boot",
        version: "2.7.0",
      });

      expect(shouldAutoEnrichAsset(preIdentified, [], "web")).toBe(false);
      expect(shouldRunAutoNucleiCve(preIdentified, [], "web")).toBe(true);

      let fpCalls = 0;
      let techCalls = 0;
      const cveCalls: Array<{ url: string; ids?: string[]; tags?: string[] }> = [];
      const enricher = new AssetAutoEnricher({
        graph,
        probeRunner: {
          async runFingerprint() {
            fpCalls += 1;
            return null;
          },
          async runNucleiTech() {
            techCalls += 1;
            return null;
          },
          async runNucleiCve(url, opts) {
            cveCalls.push({
              url,
              ...(opts.ids ? { ids: opts.ids } : {}),
              ...(opts.tags ? { tags: opts.tags } : {}),
            });
            if (opts.tags?.includes("fastjson")) {
              return {
                ok: true,
                mode: "cve",
                target: url,
                findings: [
                  {
                    templateId: "CVE-2022-25845",
                    name: "Fastjson AutoType RCE",
                    severity: "critical",
                    matchedAt: url,
                    cveIds: ["CVE-2022-25845"],
                  },
                ],
              };
            }
            return { ok: true, mode: "cve", target: url, findings: [] };
          },
        },
      });

      const first = await enricher.enrichTaskAssets(task.id, "web");
      expect(first).toBe(0);
      expect(fpCalls).toBe(0);
      expect(techCalls).toBe(0);
      expect(cveCalls).toHaveLength(1);

      // Adding a new component via `asset_update` immediately triggers Nuclei CVE re-scan
      // even though the asset already had a backend product fingerprint.
      const tool = createAssetUpdateTool({
        graph,
        taskId: task.id,
        agentKey: "agent_1",
        resolveAsset: (_ref, details) =>
          graph.updateAsset(preIdentified.id, {
            components: [
              ...(Array.isArray(preIdentified.meta["components"]) ? preIdentified.meta["components"] : []),
              ...(details?.components ?? []),
            ],
          }),
        enrichAsset: async (assetId, sig) => {
          await enricher.enrichSingleAsset(assetId, {
            taskId: task.id,
            category: "web",
            ...(sig ? { signal: sig } : {}),
          });
        },
      });
      const res = await tool.execute(
        "tc_fj",
        {
          asset: "http://10.20.0.5:8080/",
          components: [{ name: "fastjson", version: "1.2.47", role: "library" }],
        },
        undefined,
        undefined,
        {} as never,
      );
      const outText = (res.content[0] as { text: string }).text;
      expect(outText).toContain("Nuclei 实测验证 CVE: CVE-2022-25845 (CRITICAL)");
      expect(cveCalls).toHaveLength(2);
      expect(graph.getAsset(preIdentified.id)?.meta["verified_cves"]).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("resolves bundled asset_fingerprint.py and nuclei_probe.py scripts from repoRoot", () => {
    expect(resolveDiscoveryScriptPath("asset_fingerprint.py", REPO_ROOT)).toBe(
      join(REPO_ROOT, "skills/asset-discovery/scripts/asset_fingerprint.py"),
    );
    expect(resolveDiscoveryScriptPath("nuclei_probe.py", REPO_ROOT)).toBe(
      join(REPO_ROOT, "skills/asset-discovery/scripts/nuclei_probe.py"),
    );
  });

  it("reports accurate Fact counts in startStartupAssetIntelTask for 0-fact vs enrich+intel runs", async () => {
    const db = new Database(":memory:");
    const tempDir = makeTempDir();
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const workspaces = new WorkspaceManager(join(tempDir, "ws"));
      const checker = new CheckerService(graph, repos, new CheckerRegistry());
      const plugins = createPluginRegistry();

      const emptyOrch = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        assetEnrichProbeRunner: {
          async runFingerprint() {
            return { tcp_open: [], http: [] };
          },
          async runNucleiTech(url) {
            return { ok: true, mode: "tech", target: url, findings: [] };
          },
        },
      });
      const proj = graph.createProject("startup-summary");
      const emptyTask = graph.createTask({
        projectId: proj.id,
        title: "empty-probe",
        origin: "192.0.2.10",
        goals: [],
        meta: { category: "web" },
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: emptyTask.id,
        kind: "host",
        name: "192.0.2.10",
      });

      const emptyBg = emptyOrch.startStartupAssetIntelTask(emptyTask.id, "web");
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          const cur = emptyOrch.listBackgroundTasks(emptyTask.id).find((t) => t.id === emptyBg.id);
          if (cur && cur.status !== "running") {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });
      const doneEmpty = emptyOrch.listBackgroundTasks(emptyTask.id).find((t) => t.id === emptyBg.id)!;
      expect(doneEmpty.resultSummary).toBe("未发现新的高置信资产指纹或 CVE 情报（0 条 Fact 写入）");
      expect(
        graph.listFacts(emptyTask.id).filter((f) => f.path.startsWith("asset/enrich-") || f.path.startsWith("intel/")),
      ).toHaveLength(0);

      // Now verify when enrich Fact IS created without CVE intel, summary states only asset fingerprint
      const fpOnlyOrch = new Orchestrator({
        graph,
        repos,
        checker,
        workspaces,
        plugins,
        assetEnrichProbeRunner: {
          async runFingerprint() {
            return {
              tcp_open: [{ host: "192.0.2.20", port: 80, service: "http" }],
              http: [{ target: "http://192.0.2.20/", reachable: true, final_url: "http://192.0.2.20/", status: 200 }],
            };
          },
          async runNucleiTech(url) {
            return { ok: true, mode: "tech", target: url, findings: [] };
          },
        },
      });
      const fpTask = graph.createTask({
        projectId: proj.id,
        title: "fp-only-probe",
        origin: "192.0.2.20",
        goals: [],
        meta: { category: "web" },
      });
      graph.createAsset({
        projectId: proj.id,
        taskId: fpTask.id,
        kind: "host",
        name: "192.0.2.20",
      });
      const fpBg = fpOnlyOrch.startStartupAssetIntelTask(fpTask.id, "web");
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          const cur = fpOnlyOrch.listBackgroundTasks(fpTask.id).find((t) => t.id === fpBg.id);
          if (cur && cur.status !== "running") {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });
      const doneFp = fpOnlyOrch.listBackgroundTasks(fpTask.id).find((t) => t.id === fpBg.id)!;
      expect(doneFp.resultSummary).toBe("新增 1 条图谱 Fact（1 条资产指纹）");
    } finally {
      db.close();
    }
  });

  it("blocks asset_update abuse as an unverified URL path scanner while allowing registered assets", async () => {
    const db = new Database(":memory:");
    try {
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const project = graph.createProject("asset-update-guard");
      const task = graph.createTask({
        projectId: project.id,
        title: "guard",
        origin: "10.20.0.5:3000",
        goals: [],
      });
      const rootAsset = graph.createAsset({
        projectId: project.id,
        taskId: task.id,
        kind: "url",
        name: "http://10.20.0.5:3000",
      });

      let resolveCalls = 0;
      let enrichCalls = 0;
      const tool = createAssetUpdateTool({
        graph,
        taskId: task.id,
        agentKey: "agent_guard",
        resolveAsset: (ref, details) => {
          resolveCalls += 1;
          const existing = graph
            .listTaskAssets(task.id)
            .find((a) => a.id === ref || a.name === ref);
          if (existing) {
            return graph.updateAsset(existing.id, {
              ...(details?.product ? { product: details.product } : {}),
              ...(details?.version ? { version: details.version } : {}),
              ...(details?.banner ? { banner: details.banner } : {}),
              ...(details?.components ? { components: details.components } : {}),
            });
          }
          return graph.createAsset({
            projectId: project.id,
            taskId: task.id,
            kind: "url",
            name: ref,
            ...(details?.product ? { product: details.product } : {}),
          });
        },
        enrichAsset: async () => {
          enrichCalls += 1;
        },
      });

      // 1. Calling asset_update with no fingerprint fields (only evidence) is rejected.
      const noFields = await tool.execute(
        "tc-no-fields",
        {
          asset: "http://10.20.0.5:3000",
          evidence: "probe HTTP response",
        },
        undefined,
        undefined,
        {} as never,
      );
      expect(noFields.details).toMatchObject({ ok: false, reason: "missing_fingerprint_fields" });

      // 2. Unregistered subpath/query URLs are rejected even when product/banner is set.
      for (const probeUrl of [
        "http://10.20.0.5:3000/nonexistent-probe-xyz123",
        "http://10.20.0.5:3000/?id=1",
        "10.20.0.5:3000/api/users",
      ]) {
        const probeRes = await tool.execute(
          "tc-probe",
          {
            asset: probeUrl,
            product: "Express",
          },
          undefined,
          undefined,
          {} as never,
        );
        expect(probeRes.details).toMatchObject({ ok: false, reason: "disallowed_probe_url_asset" });
      }
      expect(resolveCalls).toBe(0);
      expect(enrichCalls).toBe(0);
      expect(graph.listTaskAssets(task.id)).toHaveLength(1);
      expect(graph.listFacts(task.id).filter((f) => !f.path.startsWith("__"))).toHaveLength(0);

      // 3. Updating a registered asset or adding a valid new root service asset succeeds.
      const validExisting = await tool.execute(
        "tc-valid-existing",
        {
          asset: rootAsset.name,
          product: "Express",
          version: "4.18.2",
        },
        undefined,
        undefined,
        {} as never,
      );
      expect(validExisting.details).toMatchObject({ ok: true });
      const validNewRoot = await tool.execute(
        "tc-valid-root",
        {
          asset: "http://10.20.0.5:8080/",
          product: "Jetty",
        },
        undefined,
        undefined,
        {} as never,
      );
      expect(validNewRoot.details).toMatchObject({ ok: true });
      expect(resolveCalls).toBe(2);
      expect(enrichCalls).toBe(2);
    } finally {
      db.close();
    }
  });
});
