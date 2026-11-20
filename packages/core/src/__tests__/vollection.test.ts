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
import { versionRangeMatches } from "../plugins/vollection.ts";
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
  });

  it("supports online API config persistence, connection stats, version filtering, and PoC extraction via Suisei & REST API", async () => {
    const tmp = makeTmp("suisei-vol-online-");
    const mock = await startMockVollectionServer();
    const app = new Suisei({
      databasePath: join(tmp, "suisei.db"),
      dataRoot: join(tmp, "data"),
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
      const extractResult = await tool.execute(
        "tc_1",
        { action: "extract_poc", cve_id: "CVE-2024-99999" },
        undefined,
        undefined,
        {} as never,
      );
      expect((extractResult.details as { ok: boolean }).ok).toBe(true);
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

  it("mounts vollection-vuln-search Skill + read-only sandbox paths only on DiscoverAgent sessions while keeping suisei.db isolated", async () => {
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

      const skillPaths = plugin!.getSkillPaths?.() ?? [];
      const readOnlyPaths = plugin!.getReadOnlyPaths?.() ?? [];
      const promptHint = plugin!.getPromptSummary?.();
      expect(skillPaths).toHaveLength(1);
      expect(existsSync(skillPaths[0]!)).toBe(true);
      expect(readOnlyPaths).toContain(app.vollection.rootDir);
      expect(promptHint).toContain("vollection-vuln-search");

      const systemPrompt = buildDiscoverySystemPrompt({
        taskId: "t1",
        sharedArtifactsDir,
        ...(promptHint ? { intelHints: [promptHint] } : {}),
      });
      expect(systemPrompt).toContain("vollection");
      expect(systemPrompt).toContain("vollection-vuln-search");

      // Sandbox allows read inside vollection rootDir, denies write inside it, and denies suisei.db.
      const sandboxOpts = {
        dataRoot,
        taskRoot,
        sharedArtifactsDir,
        databasePath: join(dataRoot, "suisei.db"),
        extraReadOnlyPaths: readOnlyPaths,
      };
      expect(() =>
        assertSandboxPathAllowed(skillPaths[0]!, "read", workspace, sandboxOpts),
      ).not.toThrow();
      expect(() =>
        assertSandboxPathAllowed(
          join(app.vollection.bundleDir, "search_vulns.py"),
          "read",
          workspace,
          sandboxOpts,
        ),
      ).not.toThrow();
      expect(() =>
        assertSandboxPathAllowed(skillPaths[0]!, "write", workspace, sandboxOpts),
      ).toThrow();
      expect(() =>
        assertSandboxPathAllowed(join(dataRoot, "suisei.db"), "read", workspace, sandboxOpts),
      ).toThrow();

      // Pi session mounts the skill + vollection tool on DiscoverAgent sessions only.
      const agentHandle = await createSubagentSession({
        cwd: workspace,
        systemPrompt,
        enableWebAccess: false,
        additionalSkillPaths: skillPaths,
        sandbox: sandboxOpts,
        customTools: [plugin!.createAgentTool!({ taskId: "t1", workspace })!],
      });
      try {
        expect(agentHandle.session.getActiveToolNames()).toContain("vollection");
        const loadedSkills = agentHandle.session.resourceLoader.getSkills().skills;
        expect(loadedSkills.some((s) => s.name === "vollection-vuln-search")).toBe(true);
      } finally {
        agentHandle.dispose();
      }

      // Structured JSON session (`tools: []`) keeps skills & tools disabled.
      const jsonHandle = await createSubagentSession({
        cwd: workspace,
        tools: [],
        enableWebAccess: false,
        additionalSkillPaths: skillPaths,
      });
      try {
        expect(jsonHandle.session.getActiveToolNames()).toEqual([]);
        const jsonSkills = jsonHandle.session.resourceLoader.getSkills().skills;
        expect(jsonSkills.some((s) => s.name === "vollection-vuln-search")).toBe(false);
      } finally {
        jsonHandle.dispose();
      }
    } finally {
      await app.close();
      await mock.close();
    }
  });
});
