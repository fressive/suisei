import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Suisei } from "../suisei.ts";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import { assertSandboxPathAllowed } from "../agent/sandbox-tools.ts";
import { buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import {
  createVollectionPlugin,
  VollectionService,
  rankAndFilterByQuery,
  versionRangeMatches,
} from "../plugins/vollection.ts";
import { createVollectionTool } from "../plugins/vollection-tool.ts";

interface MockVollectionServer {
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}

function buildZipFile(outZipPath: string, entries: Record<string, string | Buffer>): void {
  const manifestDir = mkdtempSync(join(tmpdir(), "suisei-zip-src-"));
  try {
    const manifest: Array<{ arcname: string; src: string }> = [];
    let idx = 0;
    for (const [arcname, data] of Object.entries(entries)) {
      const src = join(manifestDir, `entry-${idx++}.bin`);
      writeFileSync(src, data);
      manifest.push({ arcname, src });
    }
    const script = [
      "import json, sys, zipfile",
      "out_zip, manifest_path = sys.argv[1], sys.argv[2]",
      "entries = json.loads(open(manifest_path, 'r', encoding='utf-8').read())",
      "with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED) as zf:",
      "  for item in entries:",
      "    zf.write(item['src'], arcname=item['arcname'])",
    ].join("\n");
    const manifestPath = join(manifestDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf-8");
    execFileSync("python3", ["-c", script, outZipPath, manifestPath], { stdio: "pipe" });
  } finally {
    rmSync(manifestDir, { recursive: true, force: true });
  }
}

function buildOfflineBundleZip(outZipPath: string, options?: { evilEntry?: boolean }): void {
  const workDir = mkdtempSync(join(tmpdir(), "suisei-vol-bundle-src-"));
  try {
    const dbPath = join(workDir, "collected_vulnerabilities.db");
    const pocZipPath = join(workDir, "CVE-2025-11111.zip");
    buildZipFile(pocZipPath, {
      "vuln_info.json": JSON.stringify({
        cve_id: "CVE-2025-11111",
        title: "Apache OFBiz RCE",
        selected_repo: "owner/ofbiz-poc",
      }),
      "README.md": "# CVE-2025-11111 PoC\nRun poc.py against /webtools.\n",
      "poc/exploit.py": "print('poc')\n",
    });

    const productsOffline = JSON.stringify([
      {
        vendor: "apache",
        product: "ofbiz",
        versions: [{ version: "18.12.0", lessThanOrEqual: "18.12.14", status: "affected" }],
      },
    ]);

    const buildDbScript = [
      "import sqlite3, sys",
      "db_path, products_json = sys.argv[1], sys.argv[2]",
      "conn = sqlite3.connect(db_path)",
      "cur = conn.cursor()",
      "cur.execute('''CREATE TABLE vulnerabilities (",
      "  cve_id TEXT PRIMARY KEY, year INTEGER, title TEXT, description TEXT,",
      "  cvss_score REAL, severity TEXT, products_json TEXT, poc_repo TEXT, poc_url TEXT, package_path TEXT",
      ")''')",
      "cur.execute('''CREATE VIRTUAL TABLE vulnerabilities_fts USING fts5(",
      "  cve_id, title, description, products_json",
      ")''')",
      "row = (",
      "  'CVE-2025-11111', 2025, 'Apache OFBiz Pre-Auth RCE',",
      "  'Remote code execution in Apache OFBiz <= 18.12.14',",
      "  9.8, 'CRITICAL', products_json, 'owner/ofbiz-poc', 'https://github.com/owner/ofbiz-poc', '2025/CVE-2025-11111.zip'",
      ")",
      "cur.execute('INSERT INTO vulnerabilities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', row)",
      "cur.execute('INSERT INTO vulnerabilities_fts (cve_id, title, description, products_json) VALUES (?, ?, ?, ?)', (row[0], row[2], row[3], row[6]))",
      "conn.commit()",
      "conn.close()",
    ].join("\n");
    execFileSync("python3", ["-c", buildDbScript, dbPath, productsOffline], { stdio: "pipe" });

    const searchPy = `#!/usr/bin/env python3
import argparse, json, os, sqlite3

parser = argparse.ArgumentParser()
parser.add_argument("query")
parser.add_argument("--version", default="")
parser.add_argument("--min-cvss", type=float, default=None)
parser.add_argument("--year", type=int, default=None)
parser.add_argument("--limit", type=int, default=20)
parser.add_argument("--dir", default=".")
parser.add_argument("--json", action="store_true")
args = parser.parse_args()

conn = sqlite3.connect(os.path.join(args.dir, "collected_vulnerabilities.db"))
conn.row_factory = sqlite3.Row
rows = conn.execute(
    "SELECT * FROM vulnerabilities WHERE LOWER(cve_id || ' ' || title || ' ' || description || ' ' || products_json) LIKE ? LIMIT ?",
    (f"%{args.query.lower()}%", args.limit),
).fetchall()
out = []
for r in rows:
    if args.min_cvss is not None and (r["cvss_score"] or 0) < args.min_cvss:
        continue
    if args.year is not None and r["year"] != args.year:
        continue
    d = dict(r)
    d["products"] = json.loads(d.pop("products_json") or "[]")
    out.append(d)
print(json.dumps(out))
`;

    const jsonCatalog = JSON.stringify([
      {
        cve_id: "CVE-2025-11111",
        year: 2025,
        title: "Apache OFBiz Pre-Auth RCE",
        description: "Remote code execution in Apache OFBiz <= 18.12.14",
        cvss_score: 9.8,
        severity: "CRITICAL",
        products: JSON.parse(productsOffline),
        poc_repo: "owner/ofbiz-poc",
        poc_url: "https://github.com/owner/ofbiz-poc",
        package_path: "2025/CVE-2025-11111.zip",
      },
    ]);

    const entries: Record<string, string | Buffer> = {
      "collected_vulnerabilities.db": readFileSync(dbPath),
      "collected_vulnerabilities.json": jsonCatalog,
      "search_vulns.py": searchPy,
      "SKILL.md":
        "---\nname: vollection-vuln-search\ndescription: Upstream skill\n---\n\nUse search_vulns.py.\n",
      "2025/CVE-2025-11111.zip": readFileSync(pocZipPath),
    };
    if (options?.evilEntry) {
      entries["../../evil.txt"] = "zip-slip";
    }
    buildZipFile(outZipPath, entries);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function startMockVollectionServer(options?: {
  bundleZipPath?: string;
}): Promise<MockVollectionServer> {
  const requests: string[] = [];
  const onlineItem = {
    cve_id: "CVE-2024-99999",
    year: 2024,
    title: "Online Nginx Header Smuggling",
    description: "Affects nginx 1.24.0 through 1.24.1 only",
    cvss_score: 8.6,
    severity: "HIGH",
    status: "collected",
    selected_repo: "sec/nginx-poc",
    selected_repo_url: "https://github.com/sec/nginx-poc",
    package_path: "2024/CVE-2024-99999.zip",
    affected: [
      {
        vendor: "nginx",
        product: "nginx",
        versions: [{ version: "1.24.0", less_than: "1.24.2", status: "affected" }],
      },
    ],
    references: ["https://example.invalid/cve-2024-99999"],
  };

  const singleZipDir = mkdtempSync(join(tmpdir(), "suisei-single-poc-"));
  const singleZipPath = join(singleZipDir, "CVE-2024-99999.zip");
  buildZipFile(singleZipPath, {
    "vuln_info.json": JSON.stringify({ cve_id: "CVE-2024-99999", status: "collected" }),
    "README.md": "# CVE-2024-99999\nOnline Poc Readme\n",
    "exploit.py": "print('online-poc')\n",
  });

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method ?? "GET"} ${reqUrl.pathname}${reqUrl.search}`);

    if (reqUrl.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", running: false }));
      return;
    }

    if (reqUrl.pathname === "/api/stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          stats: {
            total_indexed: 500,
            collected: 42,
            extracted_from_collection: 40,
            total_package_bytes: 1024 * 1024,
          },
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/api/vulnerabilities") {
      const q = (reqUrl.searchParams.get("q") ?? "").toLowerCase();
      const matched =
        q.includes("nginx") || q.includes("2024-99999") || q.includes("smuggling")
          ? [onlineItem]
          : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total: matched.length, items: matched }));
      return;
    }

    if (reqUrl.pathname === "/api/vulnerabilities/CVE-2024-99999") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(onlineItem));
      return;
    }

    if (reqUrl.pathname === "/api/vulnerabilities/CVE-2024-99999/download") {
      const bytes = readFileSync(singleZipPath);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }

    if (reqUrl.pathname === "/api/packages/download" && options?.bundleZipPath) {
      const bytes = readFileSync(options.bundleZipPath);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "not found" }));
  });

  await new Promise<void>((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose())),
      );
      rmSync(singleZipDir, { recursive: true, force: true });
    },
  };
}

describe("Vollection plugin (online API + offline bundle + Pi Skill + sandbox)", () => {
  const cleanupDirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("evaluates semantic version range matching accurately", () => {
    expect(
      versionRangeMatches("18.12.10", {
        version: "18.12.0",
        lessThanOrEqual: "18.12.14",
        status: "affected",
      }),
    ).toBe(true);
    expect(
      versionRangeMatches("18.12.15", {
        version: "18.12.0",
        lessThanOrEqual: "18.12.14",
        status: "affected",
      }),
    ).toBe(false);
    expect(
      versionRangeMatches("1.24.1", {
        version: "1.24.0",
        less_than: "1.24.2",
        status: "affected",
      }),
    ).toBe(true);
    expect(
      versionRangeMatches("1.24.2", {
        version: "1.24.0",
        less_than: "1.24.2",
        status: "affected",
      }),
    ).toBe(false);
    expect(
      versionRangeMatches("1.24.1", {
        version: "1.24.1",
        status: "unaffected",
      }),
    ).toBe(false);
    expect(
      versionRangeMatches("1.10.0", {
        version: "unspecified",
        lessThanOrEqual: "latest",
        status: "affected",
      }),
    ).toBe(true);
  });

  it("supports online API config persistence, connection stats, version filtering, and PoC extraction via Suisei & REST API", async () => {
    const tmp = makeTmp("suisei-vol-online-");
    const mock = await startMockVollectionServer();
    const app = new Suisei({
      databasePath: join(tmp, "suisei.db"),
      dataRoot: join(tmp, "data"),
      osvApiUrl: null,
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const apiBase = `http://127.0.0.1:${port}`;

      // Initially unconfigured & inactive.
      const initRes = await fetch(`${apiBase}/api/plugins/vollection`);
      expect(initRes.status).toBe(200);
      const initStatus = (await initRes.json()) as { effectiveActive: boolean; baseUrl: string };
      expect(initStatus.effectiveActive).toBe(false);
      expect(initStatus.baseUrl).toBe("");

      // Rejects non-http URLs cleanly.
      const badPut = await fetch(`${apiBase}/api/plugins/vollection`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: "ftp://invalid.local" }),
      });
      expect(badPut.status).toBe(400);

      // Save baseUrl & mode.
      const putRes = await fetch(`${apiBase}/api/plugins/vollection`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: `${mock.baseUrl}/`, mode: "online" }),
      });
      expect(putRes.status).toBe(200);
      const saved = (await putRes.json()) as {
        baseUrl: string;
        mode: string;
        effectiveActive: boolean;
        skill: { name: string; path: string; active: boolean };
      };
      expect(saved.baseUrl).toBe(mock.baseUrl);
      expect(saved.mode).toBe("online");
      expect(saved.effectiveActive).toBe(true);
      expect(saved.skill.active).toBe(true);
      expect(existsSync(saved.skill.path)).toBe(true);

      // Exposed via /api/settings under plugins.intel and persisted in runtime settings.
      const settingsRes = (await fetch(`${apiBase}/api/settings`).then((r) => r.json())) as {
        runtime: { vollectionBaseUrl: string; vollectionMode: string };
        plugins: { intel: Array<{ name: string; active: boolean }> };
      };
      expect(settingsRes.runtime.vollectionBaseUrl).toBe(mock.baseUrl);
      expect(settingsRes.runtime.vollectionMode).toBe("online");
      expect(settingsRes.plugins.intel).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "vollection", active: true })]),
      );

      // Connection test returns stats.
      const testRes = (await fetch(`${apiBase}/api/plugins/vollection/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json())) as { ok: boolean; totalIndexed: number; collected: number };
      expect(testRes.ok).toBe(true);
      expect(testRes.totalIndexed).toBe(500);
      expect(testRes.collected).toBe(42);

      // Search filters affected versions accurately client-side.
      const hitRes = (await fetch(
        `${apiBase}/api/plugins/vollection/search?q=nginx&version=1.24.1`,
      ).then((r) => r.json())) as { modeUsed: string; items: Array<{ cveId: string }> };
      expect(hitRes.modeUsed).toBe("online");
      expect(hitRes.items.map((i) => i.cveId)).toEqual(["CVE-2024-99999"]);

      const missRes = (await fetch(
        `${apiBase}/api/plugins/vollection/search?q=nginx&version=1.24.2`,
      ).then((r) => r.json())) as { items: Array<{ cveId: string }> };
      expect(missRes.items).toHaveLength(0);

      // CVE detail endpoint.
      const detail = (await fetch(`${apiBase}/api/plugins/vollection/cve/CVE-2024-99999`).then(
        (r) => r.json(),
      )) as { cveId: string; pocRepo: string };
      expect(detail.cveId).toBe("CVE-2024-99999");
      expect(detail.pocRepo).toBe("sec/nginx-poc");

      // Tool search + extract_poc + workspace escape rejection.
      const workspace = join(tmp, "ws");
      mkdirSync(workspace, { recursive: true });
      const tool = createVollectionTool({ service: app.vollection, workspace });
      const searchResult = await tool.execute(
        "tc_search_guidance",
        { action: "search", query: "nginx", version: "1.24.1" },
        undefined,
        undefined,
        {} as never,
      );
      expect((searchResult.content[0] as { text: string }).text).toContain("negative/vuln/<cve-id>");

      const extractResult = await tool.execute(
        "tc_1",
        { action: "extract_poc", cve_id: "CVE-2024-99999" },
        undefined,
        undefined,
        {} as never,
      );
      expect((extractResult.details as { ok: boolean }).ok).toBe(true);
      expect((extractResult.content[0] as { text: string }).text).toContain(
        "negative/vuln/cve-2024-99999",
      );
      expect(existsSync(join(workspace, "vollection", "CVE-2024-99999", "exploit.py"))).toBe(true);

      const escaped = await tool.execute(
        "tc_2",
        { action: "extract_poc", cve_id: "CVE-2024-99999", output_dir: "../outside" },
        undefined,
        undefined,
        {} as never,
      );
      expect((escaped.details as { ok: boolean }).ok).toBe(false);
    } finally {
      await app.close();
      await mock.close();
    }
  });

  it("downloads offline bundle via /api/packages/download, supports search_vulns.py + FTS5 + auto fallback + zip-slip rejection", async () => {
    const tmp = makeTmp("suisei-vol-offline-");
    const bundleZipPath = join(tmp, "bundle.zip");
    const evilZipPath = join(tmp, "evil-bundle.zip");
    buildOfflineBundleZip(bundleZipPath);
    buildOfflineBundleZip(evilZipPath, { evilEntry: true });

    const mock = await startMockVollectionServer({ bundleZipPath });
    const app = new Suisei({
      databasePath: join(tmp, "suisei.db"),
      dataRoot: join(tmp, "data"),
      vollectionBaseUrl: mock.baseUrl,
      vollectionMode: "auto",
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const apiBase = `http://127.0.0.1:${port}`;

      // Synchronous download via REST API with ?year=2025 filter.
      const dlRes = await fetch(`${apiBase}/api/plugins/vollection/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: 2025, wait: true }),
      });
      expect(dlRes.status).toBe(200);
      const dlJson = (await dlRes.json()) as {
        status: {
          bundle: {
            installed: boolean;
            hasDb: boolean;
            hasSearchScript: boolean;
            hasUpstreamSkill: boolean;
            totalVulnerabilities: number;
            yearFilter: number | null;
          };
          skill: { path: string };
        };
      };
      expect(dlJson.status.bundle.installed).toBe(true);
      expect(dlJson.status.bundle.hasDb).toBe(true);
      expect(dlJson.status.bundle.hasSearchScript).toBe(true);
      expect(dlJson.status.bundle.hasUpstreamSkill).toBe(true);
      expect(dlJson.status.bundle.totalVulnerabilities).toBe(1);
      expect(dlJson.status.bundle.yearFilter).toBe(2025);
      expect(mock.requests).toContain("GET /api/packages/download?year=2025");

      // Generated Skill references search_vulns.py & exact sandbox paths.
      const skillContent = readFileSync(dlJson.status.skill.path, "utf-8");
      expect(skillContent).toContain("name: vollection-vuln-search");
      expect(skillContent).toContain("search_vulns.py");

      // Search hits offline search_vulns.py.
      const offlineHit = await app.vollection.search({ query: "ofbiz", version: "18.12.10" });
      expect(offlineHit.modeUsed).toBe("offline");
      expect(offlineHit.items[0]?.cveId).toBe("CVE-2025-11111");

      // Offline PoC extraction from `<year>/<CVE>.zip`.
      const workspace = join(tmp, "ws");
      mkdirSync(workspace, { recursive: true });
      const poc = await app.vollection.extractPoc({ cveId: "CVE-2025-11111", workspace });
      expect(poc.source).toBe("offline");
      expect(poc.files).toContain("poc/exploit.py");
      expect(poc.readmePreview).toContain("CVE-2025-11111");

      // Remove search_vulns.py to verify native SQLite FTS5 fallback works.
      unlinkSync(join(app.vollection.bundleDir, "search_vulns.py"));
      const ftsHit = await app.vollection.search({ query: "ofbiz", mode: "offline" });
      expect(ftsHit.modeUsed).toBe("offline");
      expect(ftsHit.items[0]?.cveId).toBe("CVE-2025-11111");

      // Auto mode falls back to online API when offline DB has no match.
      const fallbackHit = await app.vollection.search({ query: "nginx", version: "1.24.1" });
      expect(fallbackHit.modeUsed).toBe("online");
      expect(fallbackHit.fallbackAttempted).toBe(true);
      expect(fallbackHit.items[0]?.cveId).toBe("CVE-2024-99999");

      // Zip-slip malicious archive is rejected and leaves no ../evil.txt.
      const evilMock = await startMockVollectionServer({ bundleZipPath: evilZipPath });
      try {
        await expect(
          app.vollection.downloadOfflineBundle({ baseUrl: evilMock.baseUrl }),
        ).rejects.toThrow(/非法路径|unsafe|evil|\.\./i);
        expect(existsSync(join(tmp, "evil.txt"))).toBe(false);
      } finally {
        await evilMock.close();
      }

      // Delete offline bundle cleanly via REST API.
      const delRes = (await fetch(`${apiBase}/api/plugins/vollection/bundle`, {
        method: "DELETE",
      }).then((r) => r.json())) as { bundle: { installed: boolean } };
      expect(delRes.bundle.installed).toBe(false);

      // Background download (`wait` omitted) tracks state and completes cleanly.
      const asyncStart = await fetch(`${apiBase}/api/plugins/vollection/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: 2025 }),
      });
      expect(asyncStart.status).toBe(200);
      const asyncBody = (await asyncStart.json()) as { started: boolean };
      expect(asyncBody.started).toBe(true);
      await app.vollection.waitForActiveDownload();
      expect(app.vollection.getBundleStatus().installed).toBe(true);
    } finally {
      await app.close();
      await mock.close();
    }
  });

  it("exposes a scoped vollection tool while keeping raw corpus sandboxed and auto-extracting PoCs to artifacts", async () => {
    const tmp = makeTmp("suisei-vol-skill-sbx-");
    const bundleZipPath = join(tmp, "bundle.zip");
    buildOfflineBundleZip(bundleZipPath);
    const mock = await startMockVollectionServer({ bundleZipPath });

    const dataRoot = join(tmp, "data");
    const taskRoot = join(dataRoot, "tasks", "t1");
    const sharedArtifactsDir = join(taskRoot, "artifacts");
    const workspace = join(taskRoot, "workspace", "a1");
    mkdirSync(sharedArtifactsDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const app = new Suisei({
      databasePath: join(dataRoot, "suisei.db"),
      dataRoot,
      vollectionBaseUrl: mock.baseUrl,
      vollectionMode: "auto",
      log: () => undefined,
    });

    try {
      await app.vollection.downloadOfflineBundle({ year: 2025 });
      const plugin = app.plugins.intel?.get("vollection");
      expect(plugin).toBeDefined();
      expect(plugin!.isActive()).toBe(true);

      // The scoped `vollection` tool is mounted again (LLM-driven narrowing beats a single
      // programmatic query), but skill paths and the raw corpus directory stay hidden.
      expect(plugin!.getSkillPaths?.() ?? []).toEqual([]);
      expect(plugin!.getReadOnlyPaths?.() ?? []).toEqual([]);
      expect(typeof plugin!.createAgentTool).toBe("function");

      const promptHint = plugin!.getPromptSummary?.();
      expect(promptHint).toContain("asset_update");
      expect(promptHint).toContain("artifacts/vollection/");

      const systemPrompt = buildDiscoverySystemPrompt({
        taskId: "t1",
        sharedArtifactsDir,
        ...(promptHint ? { intelHints: [promptHint] } : {}),
      });
      expect(systemPrompt).toContain("asset_update");

      // Sandbox denies reading raw vollection bundle & suisei.db, while allowing extracted PoCs inside sharedArtifactsDir.
      const sandboxOpts = {
        dataRoot,
        taskRoot,
        sharedArtifactsDir,
        databasePath: join(dataRoot, "suisei.db"),
      };
      expect(() =>
        assertSandboxPathAllowed(
          join(app.vollection.bundleDir, "search_vulns.py"),
          "read",
          workspace,
          sandboxOpts,
        ),
      ).toThrow();
      expect(() =>
        assertSandboxPathAllowed(join(dataRoot, "suisei.db"), "read", workspace, sandboxOpts),
      ).toThrow();

      // Programmatic lookup auto-extracts matched PoCs into `sharedArtifactsDir/vollection/<CVE-ID>/`.
      const pocTargetDir = join(sharedArtifactsDir, "vollection");
      const lookup = await plugin!.lookupComponent?.({
        product: "ofbiz",
        version: "18.12.10",
        pocTargetDir,
      });
      expect(lookup?.items[0]?.cveId).toBe("CVE-2025-11111");
      expect(lookup?.items[0]?.extractedDir).toBe(join(pocTargetDir, "CVE-2025-11111"));
      expect(lookup?.items[0]?.extractedFiles).toContain("poc/exploit.py");
      expect(() =>
        assertSandboxPathAllowed(
          join(pocTargetDir, "CVE-2025-11111", "poc", "exploit.py"),
          "read",
          workspace,
          sandboxOpts,
        ),
      ).not.toThrow();

      // Subagent session receives the scoped `vollection` tool but never the upstream skill.
      const agentHandle = await createSubagentSession({
        cwd: workspace,
        systemPrompt,
        enableWebAccess: false,
        sandbox: sandboxOpts,
        customTools: [plugin!.createAgentTool!({ taskId: "t1", workspace })!],
      });
      try {
        expect(agentHandle.session.getActiveToolNames()).toContain("vollection");
        const loadedSkills = agentHandle.session.resourceLoader.getSkills().skills;
        expect(loadedSkills.some((s) => s.name === "vollection-vuln-search")).toBe(false);
      } finally {
        agentHandle.dispose();
      }
    } finally {
      await app.close();
      await mock.close();
    }
  });

  it("ranks product/word-boundary matches over mid-word substring noise and falls back on multi-word/version queries", async () => {
    const tmp = makeTmp("suisei-vol-rank-");

    // 1) Pure relevance filtering: `"dify"` must reject `"modify"` mid-word hits even if CVSS is 10.
    const rankedDify = rankAndFilterByQuery(
      [
        {
          cveId: "CVE-2026-69085",
          year: 2026,
          title: "SiYuan RCE",
          description: "SiYuan before 3.7.3 allows attackers to modify arbitrary templates.",
          cvssScore: 10,
          severity: "CRITICAL",
          products: [{ vendor: "siyuan", product: "siyuan", versions: [] }],
          pocRepo: "x/siyuan",
          pocUrl: null,
          packagePath: "2026/CVE-2026-69085.zip",
          source: "online",
        },
        {
          cveId: "CVE-2025-55555",
          year: 2025,
          title: "Dify SSRF",
          description: "LangGenius Dify 1.10.0 allows SSRF.",
          cvssScore: 8.8,
          severity: "HIGH",
          products: [{ vendor: "langgenius", product: "dify", versions: [] }],
          pocRepo: "x/dify-ssrf",
          pocUrl: null,
          packagePath: "2025/CVE-2025-55555.zip",
          source: "online",
        },
        {
          cveId: "CVE-2025-55556",
          year: 2025,
          title: "Third-party connector bug",
          description: "Works when connected to dify endpoints.",
          cvssScore: 9.5,
          severity: "CRITICAL",
          products: [{ vendor: "other", product: "connector", versions: [] }],
          pocRepo: null,
          pocUrl: null,
          packagePath: null,
          source: "online",
        },
      ],
      "dify",
    );
    expect(rankedDify.map((i) => i.cveId)).toEqual(["CVE-2025-55555", "CVE-2025-55556"]);

    // 1b) Reject stopword-only matches (`flight` -> `in-flight`) when a specific product token is present,
    // and rank normalized exact product hits above unrelated `pocRepo` URL hits.
    const rankedMulti = rankAndFilterByQuery(
      [
        {
          cveId: "CVE-2025-38455",
          year: 2025,
          title: "KVM: Reject intra host migration if vCPU creation is in-flight",
          description: "Linux kernel KVM flight race.",
          cvssScore: 9.8,
          severity: "CRITICAL",
          products: [{ vendor: "linux", product: "linux", versions: [] }],
          pocRepo: null,
          pocUrl: null,
          packagePath: null,
          source: "online",
        },
        {
          cveId: "CVE-2025-55182",
          year: 2025,
          title: "React Server Components RCE",
          description: "Deserialization in react-server-dom-webpack.",
          cvssScore: 10,
          severity: "CRITICAL",
          products: [{ vendor: "meta", product: "react-server-dom-webpack", versions: [] }],
          pocRepo: "x/rsc-poc",
          pocUrl: null,
          packagePath: "2025/CVE-2025-55182.zip",
          source: "online",
        },
      ],
      "react-server-dom-webpack / React Server Components Flight",
    );
    expect(rankedMulti.map((i) => i.cveId)).toEqual(["CVE-2025-55182"]);

    const rankedNormProd = rankAndFilterByQuery(
      [
        {
          cveId: "CVE-2026-32740",
          year: 2026,
          title: "libheif: Heap-Buffer-Overflow",
          description: "Heap overflow in libheif.",
          cvssScore: 9.8,
          severity: "CRITICAL",
          products: [{ vendor: "strukturag", product: "libheif", versions: [] }],
          pocRepo: "FORTBRIDGE-UK/libheif-grid-nextjs-rce",
          pocUrl: "https://github.com/FORTBRIDGE-UK/libheif-grid-nextjs-rce",
          packagePath: "2026/CVE-2026-32740.zip",
          source: "online",
        },
        {
          cveId: "CVE-2024-34351",
          year: 2024,
          title: "Next.js SSRF in Server Actions",
          description: "Next.js SSRF.",
          cvssScore: 7.5,
          severity: "HIGH",
          products: [{ vendor: "vercel", product: "next.js", versions: [] }],
          pocRepo: "x/nextjs-ssrf",
          pocUrl: null,
          packagePath: "2024/CVE-2024-34351.zip",
          source: "online",
        },
      ],
      "nextjs",
    );
    expect(rankedNormProd.map((i) => i.cveId)).toEqual(["CVE-2024-34351", "CVE-2026-32740"]);

    // 2) Online API: filters `"modify"` noise (`SiYuan`) under version filtering & recovers multi-word / versioned queries.
    const seenQueries: string[] = [];
    const customServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/api/vulnerabilities") {
        const q = reqUrl.searchParams.get("q") ?? "";
        seenQueries.push(q);
        const qLower = q.toLowerCase();
        const items: Array<Record<string, unknown>> = [];
        if (qLower === "dify") {
          items.push(
            {
              cve_id: "CVE-2026-69085",
              year: 2026,
              title: "SiYuan Note < 3.7.3 RCE",
              description: "Allows unauthenticated attackers to modify arbitrary files.",
              cvss_score: 10,
              severity: "CRITICAL",
              affected: [
                {
                  vendor: "siyuan",
                  product: "siyuan",
                  versions: [{ version: "0", less_than: "3.7.3", status: "affected" }],
                },
              ],
            },
            {
              cve_id: "CVE-2025-55555",
              year: 2025,
              title: "Dify Workflow RCE",
              description: "LangGenius Dify allows remote code execution.",
              cvss_score: 9.1,
              severity: "CRITICAL",
              package_path: "2025/CVE-2025-55555.zip",
              affected: [
                {
                  vendor: "langgenius",
                  product: "dify",
                  versions: [{ version: "1.0.0", less_than: "1.11.0", status: "affected" }],
                },
              ],
            },
          );
        } else if (qLower === "gradio") {
          items.push({
            cve_id: "CVE-2024-43210",
            year: 2024,
            title: "Gradio Arbitrary File Read",
            description: "Gradio 4.12.0 file upload traversal",
            cvss_score: 8.6,
            severity: "HIGH",
            package_path: "2024/CVE-2024-43210.zip",
            affected: [
              {
                vendor: "gradio-app",
                product: "gradio",
                versions: [{ version: "4.0.0", less_than: "4.20.0", status: "affected" }],
              },
            ],
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ total: items.length, items }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveReady) => customServer.listen(0, "127.0.0.1", resolveReady));
    const port = (customServer.address() as { port: number }).port;

    const svc = new VollectionService({
      dataRoot: join(tmp, "vol-rank"),
      getConfig: () => ({ baseUrl: `http://127.0.0.1:${port}`, mode: "auto" }),
    });

    try {
      const difyVer = await svc.search({ query: "dify", version: "1.10.0" });
      expect(difyVer.items.map((i) => i.cveId)).toEqual(["CVE-2025-55555"]);

      // Multi-word `"langgenius dify"` misses contiguous SQL LIKE -> retries `"dify"`.
      const multiWord = await svc.search({ query: "langgenius dify", version: "1.10.0" });
      expect(multiWord.items.map((i) => i.cveId)).toEqual(["CVE-2025-55555"]);

      // Version embedded in query (`"Gradio 4.12.0"`) skips version token and retries `"gradio"`.
      const embeddedVer = await svc.search({ query: "Gradio 4.12.0" });
      expect(embeddedVer.items.map((i) => i.cveId)).toEqual(["CVE-2024-43210"]);
      expect(seenQueries).not.toContain("4.12.0");

      // Offline bundle multi-word `"Apache OFBiz"` falls back cleanly to `"ofbiz"` on `search_vulns.py`.
      const bundleZipPath = join(tmp, "bundle.zip");
      buildOfflineBundleZip(bundleZipPath);
      const mock = await startMockVollectionServer({ bundleZipPath });
      try {
        await svc.downloadOfflineBundle({ baseUrl: mock.baseUrl, year: 2025 });
        const offlineMulti = await svc.search({
          query: "Apache OFBiz",
          version: "18.12.10",
          mode: "offline",
        });
        expect(offlineMulti.modeUsed).toBe("offline");
        expect(offlineMulti.items.map((i) => i.cveId)).toEqual(["CVE-2025-11111"]);
      } finally {
        await mock.close();
      }

      // Tool zero-hit message guides short product keyword & only_collected=false before web_search.
      const ws = join(tmp, "ws");
      mkdirSync(ws, { recursive: true });
      const tool = createVollectionTool({ service: svc, workspace: ws });
      const emptyRes = await tool.execute(
        "tc_miss",
        { action: "search", query: "nonexistentprod", version: "1.0.0", mode: "online" },
        undefined,
        undefined,
        {} as never,
      );
      const emptyText = (emptyRes.content[0] as { text: string }).text;
      expect(emptyText).toContain("only_collected=false");
      expect(emptyText).toContain("web_search");
    } finally {
      await new Promise<void>((resolveClose) => customServer.close(() => resolveClose()));
    }
  });

  it("supports cve_id fallback on action=search and OSV advisory fallback when Vollection misses", async () => {
    const tmp = makeTmp("suisei-vol-osv-");
    const ws = join(tmp, "ws");
    mkdirSync(ws, { recursive: true });

    const requests: Array<{ url: string; body?: string }> = [];
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : undefined;
      requests.push({ url, ...(body ? { body } : {}) });

      if (url.endsWith("/api/vulnerabilities/CVE-2024-36401")) {
        return new Response(
          JSON.stringify({
            cveId: "CVE-2024-36401",
            title: "GeoServer WFS RCE",
            cvssScore: 9.8,
            severity: "CRITICAL",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/vulnerabilities?")) {
        return new Response(JSON.stringify({ total: 0, items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://osv.mock.local/v1/query") {
        return new Response(
          JSON.stringify({
            vulns: [
              {
                id: "GHSA-xxxx-low",
                summary: "Minor dropdown validation issue",
                database_specific: { severity: "LOW" },
              },
              {
                id: "GHSA-g9cj-cfpp-4g2x",
                aliases: ["CVE-2024-1561"],
                summary: "Gradio arbitrary file read via move_resource_to_block_cache",
                database_specific: { severity: "HIGH" },
                references: [{ url: "https://github.com/advisories/GHSA-g9cj-cfpp-4g2x" }],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const svc = new VollectionService({
      dataRoot: join(tmp, "vol-data"),
      getConfig: () => ({ baseUrl: "http://vol.mock.local", mode: "online" }),
      osvApiUrl: "https://osv.mock.local/v1/query",
      fetchFn: fetchMock,
    });
    const tool = createVollectionTool({ service: svc, workspace: ws });

    // `action="search"` with `cve_id` instead of `query` gracefully resolves detail instead of failing.
    const cveSearchRes = await tool.execute(
      "tc_cve_in_search",
      { action: "search", cve_id: "CVE-2024-36401" },
      undefined,
      undefined,
      {} as never,
    );
    expect(cveSearchRes.isError).toBeFalsy();
    expect((cveSearchRes.content[0] as { text: string }).text).toContain("GeoServer WFS RCE");

    // Vollection zero-hit with `version` automatically supplements prioritized OSV advisories.
    const osvRes = await tool.execute(
      "tc_osv_fallback",
      { action: "search", query: "gradio", version: "4.12.0" },
      undefined,
      undefined,
      {} as never,
    );
    const osvText = (osvRes.content[0] as { text: string }).text;
    expect(osvText).toContain("OSV 版本安全公告补充");
    expect(osvText).toContain("CVE-2024-1561 / GHSA-g9cj-cfpp-4g2x");
    // High-severity arbitrary file read should rank above LOW issue.
    expect(osvText.indexOf("CVE-2024-1561")).toBeLessThan(osvText.indexOf("GHSA-xxxx-low"));
    expect(requests.some((r) => r.url === "https://osv.mock.local/v1/query")).toBe(true);
  });

  it("never sends multi-word display names to OSV package lookup", async () => {
    const tmp = makeTmp("suisei-vol-osv-slug-");
    const osvQueries: string[] = [];
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://osv.mock.local/v1/query") {
        const body = typeof init?.body === "string" ? init.body : "{}";
        osvQueries.push(body);
        return new Response(JSON.stringify({ vulns: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ total: 0, items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const svc = new VollectionService({
      dataRoot: join(tmp, "vol-data"),
      getConfig: () => ({ baseUrl: "http://vol.mock.local", mode: "online" }),
      osvApiUrl: "https://osv.mock.local/v1/query",
      fetchFn: fetchMock,
    });

    // Multi-word WordPress plugin display names must not be token-split into
    // `ht` / `mega` style OSV package lookups (which return libiberty distro noise).
    expect(await svc.searchOsvAdvisories({ query: "HT Mega for Elementor", version: "2.2.0" })).toEqual([]);
    expect(await svc.searchOsvAdvisories({ query: "WP Job Manager", version: "2.0.0" })).toEqual([]);
    expect(osvQueries).toEqual([]);

    // Compact registry-shaped slugs still resolve.
    await svc.searchOsvAdvisories({ query: "gradio", version: "4.12.0" });
    expect(osvQueries).toHaveLength(1);
    expect(osvQueries[0]).toContain('"name":"gradio"');
  });

  it("falls back to read-only bundledDir offline bundle and lets user sync override it", async () => {
    const tmp = makeTmp("suisei-vol-bundled-");
    const bundleZipPath = join(tmp, "bundle.zip");
    buildOfflineBundleZip(bundleZipPath);
    const mock = await startMockVollectionServer({ bundleZipPath });

    try {
      const seedRoot = join(tmp, "seed-data");
      const seedSvc = new VollectionService({
        dataRoot: seedRoot,
        getConfig: () => ({ baseUrl: mock.baseUrl, mode: "auto" }),
      });
      await seedSvc.downloadOfflineBundle({ year: 2025 });
      const bundledDir = seedSvc.bundleDir;

      const userRoot = join(tmp, "user-data");
      const taskRoot = join(userRoot, "tasks", "t1");
      const sharedArtifactsDir = join(taskRoot, "artifacts");
      const workspace = join(taskRoot, "workspace", "a1");
      mkdirSync(sharedArtifactsDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });

      const svc = new VollectionService({
        dataRoot: userRoot,
        bundledDir,
        getConfig: () => ({ baseUrl: "", mode: "auto" }),
      });
      expect(svc.isEffectiveActive()).toBe(true);
      const status = svc.getBundleStatus();
      expect(status.installed).toBe(true);
      expect(status.dir).toBe(bundledDir);
      expect(status.hasJson || status.hasDb).toBe(true);

      const searchRes = await svc.search({ query: "ofbiz", mode: "offline" });
      expect(searchRes.modeUsed).toBe("offline");
      expect(searchRes.items.map((i) => i.cveId)).toContain("CVE-2025-11111");

      const detail = await svc.getDetail({ cveId: "CVE-2025-11111", mode: "offline" });
      expect(detail.source).toBe("offline");

      const extracted = await svc.extractPoc({
        cveId: "CVE-2025-11111",
        workspace,
        mode: "offline",
      });
      expect(extracted.source).toBe("offline");
      expect(extracted.files.some((f) => f.includes("exploit.py"))).toBe(true);

      const plugin = createVollectionPlugin(svc);
      expect(plugin.getReadOnlyPaths?.() ?? []).toEqual([]);
      const serviceReadOnlyPaths = svc.getReadOnlyPaths();
      expect(serviceReadOnlyPaths).toContain(svc.rootDir);
      expect(serviceReadOnlyPaths).toContain(bundledDir);
      expect(() =>
        assertSandboxPathAllowed(join(bundledDir, "search_vulns.py"), "read", workspace, {
          dataRoot: userRoot,
          taskRoot,
          sharedArtifactsDir,
          databasePath: join(userRoot, "suisei.db"),
          extraReadOnlyPaths: serviceReadOnlyPaths,
        }),
      ).not.toThrow();

      // Explicit user download writes into userRoot and overrides bundledDir.
      await svc.downloadOfflineBundle({ baseUrl: mock.baseUrl, year: 2025 });
      expect(svc.getBundleStatus().dir).toBe(svc.bundleDir);
      expect(svc.getReadOnlyPaths()).toEqual([svc.rootDir]);
    } finally {
      await mock.close();
    }
  });
});
