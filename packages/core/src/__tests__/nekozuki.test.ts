import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Suisei } from "../suisei.ts";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import { assertSandboxPathAllowed } from "../agent/sandbox-tools.ts";
import { buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import {
  createNekozukiPlugin,
  NekozukiService,
  parseNekozukiMarkdownFile,
} from "../plugins/nekozuki.ts";
import { createNekozukiTool } from "../plugins/nekozuki-tool.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import { selectOnDemandSkills } from "../orchestrator/skill-loader.ts";

interface MockNekozukiServer {
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}

const SAMPLE_CACHE_TECHNIQUE_MD = [
  "# Cache Header Normalization",
  "",
  "## HTTP Header Precedence Mismatch",
  "",
  "Description: Reverse proxy and backend interpret duplicate forwarding headers differently during key generation.",
  "Conditions: Reverse proxy caches GET responses; Backend reads forwarded host header differently",
  "Implementation:",
  "- Inspect response caching headers to see which input header varies the cache key.",
  "- Compare backend resolution order against proxy key normalization.",
  "Key code/payload:",
  "```http",
  "GET /status HTTP/1.1",
  "Host: app.local",
  "X-Forwarded-Prefix: /admin",
  "```",
  "Example:",
  "```python",
  "resp = client.get('/status', headers={'X-Forwarded-Prefix': '/admin'})",
  "```",
  "Detection signs:",
  "- Cache hit header present on dynamic route responses",
  "- Redirect location reflects forwarded prefix",
  "",
  "Example challenge: Sample Writeup 2025",
].join("\n");

const SAMPLE_ELF_TECHNIQUE_MD = [
  "# ELF Loader Internals",
  "",
  "## Relocations With Partial RELRO",
  "",
  "Description: When GOT entries remain writable at runtime, symbol pointers can be inspected and adjusted after lazy resolution.",
  "Conditions: Binary compiled without FULL_RELRO; Writable memory relocation target exists",
  "Implementation:",
  "- Check checksec metadata for relocation read-only flags.",
  "- Locate deterministic symbol offsets in loaded libc.",
  "Detection signs:",
  "- readelf shows RELRO without BIND_NOW",
].join("\n");

async function startMockNekozukiServer(options?: {
  ragAvailable?: boolean;
}): Promise<MockNekozukiServer> {
  const requests: string[] = [];
  const techniques: Record<string, string> = {
    "cache-normalization": SAMPLE_CACHE_TECHNIQUE_MD,
    "elf-relocations": SAMPLE_ELF_TECHNIQUE_MD,
  };
  const allTricks = Object.entries(techniques).flatMap(([name, md]) =>
    parseNekozukiMarkdownFile(name, md),
  );

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method ?? "GET"} ${url.pathname}${url.search}`);

    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    if (url.pathname === "/api/techniques") {
      const list = Object.entries(techniques).map(([name, md]) => ({
        name,
        tricks: parseNekozukiMarkdownFile(name, md).length,
        size_bytes: Buffer.byteLength(md, "utf8"),
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ techniques: list }));
      return;
    }

    if (url.pathname.startsWith("/api/technique/")) {
      const name = decodeURIComponent(url.pathname.slice("/api/technique/".length));
      const content = techniques[name];
      if (!content) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: `Technique '${name}' not found` }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name, content }));
      return;
    }

    if (url.pathname === "/api/tricks/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const limit = Number(url.searchParams.get("limit") ?? "20");
      const matched = allTricks.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          t.techniqueName.toLowerCase().includes(q) ||
          (t.content ?? "").toLowerCase().includes(q),
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          query: url.searchParams.get("q") ?? "",
          results: matched.slice(0, limit).map((t) => ({
            id: t.id,
            technique_name: t.techniqueName,
            title: t.title,
            description: t.description,
            conditions: t.conditions,
            implementation_steps: t.implementationSteps,
            key_code: t.keyCode,
            example: t.example,
            detection_signs: t.detectionSigns,
            content: t.content,
            source_writeups: ["https://example.invalid/writeup"],
          })),
          total: matched.length,
        }),
      );
      return;
    }

    if (url.pathname.startsWith("/api/tricks/")) {
      const trickId = decodeURIComponent(url.pathname.slice("/api/tricks/".length));
      const found = allTricks.find((t) => t.id === trickId);
      if (!found) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Trick not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: found.id,
          technique_name: found.techniqueName,
          title: found.title,
          description: found.description,
          conditions: found.conditions,
          implementation_steps: found.implementationSteps,
          key_code: found.keyCode,
          example: found.example,
          detection_signs: found.detectionSigns,
          content: found.content,
          source_writeups: ["https://example.invalid/writeup"],
        }),
      );
      return;
    }

    if (url.pathname === "/api/rag/query" && req.method === "POST") {
      if (options?.ragAvailable === false) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Vector index not loaded" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        query?: string;
        top_k?: number;
      };
      const q = (body.query ?? "").toLowerCase();
      const matched = allTricks.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          (t.content ?? "").toLowerCase().includes(q),
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          query: body.query ?? "",
          time_ms: 12.5,
          results: matched.slice(0, body.top_k ?? 5).map((t) => ({
            chunk_id: t.id,
            technique_name: t.techniqueName,
            section_title: t.title,
            content: t.content ?? "",
            rerank_score: 0.91,
            source_writeups: ["https://example.invalid/writeup"],
          })),
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind mock nekozuki server");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("Nekozuki plugin integration", () => {
  const tmpDirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses Nekozuki markdown tricks accurately", () => {
    const parsed = parseNekozukiMarkdownFile("cache-normalization", SAMPLE_CACHE_TECHNIQUE_MD);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.techniqueName).toBe("cache-normalization");
    expect(parsed[0]!.title).toBe("HTTP Header Precedence Mismatch");
    expect(parsed[0]!.conditions).toEqual([
      "Reverse proxy caches GET responses",
      "Backend reads forwarded host header differently",
    ]);
    expect(parsed[0]!.implementationSteps).toHaveLength(2);
    expect(parsed[0]!.keyCode).toContain("X-Forwarded-Prefix");
    expect(parsed[0]!.detectionSigns).toHaveLength(2);
    expect(parsed[0]!.id).toMatch(/^cache-normalization::[0-9a-f]{10}$/);
  });

  it("persists runtime config, supports online search/rag/503-fallback, offline corpus sync, FTS5 search, and cleanup", async () => {
    const tmp = makeTmp("suisei-neko-e2e-");
    const mock = await startMockNekozukiServer({ ragAvailable: true });
    const app = new Suisei({
      databasePath: join(tmp, "suisei.db"),
      dataRoot: tmp,
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const apiBase = `http://127.0.0.1:${port}`;

      // 1. Default status is inactive until configured.
      const initStatus = (await fetch(`${apiBase}/api/plugins/nekozuki`).then((r) => r.json())) as {
        effectiveActive: boolean;
        baseUrl: string;
        mode: string;
        bundle: { installed: boolean };
      };
      expect(initStatus.effectiveActive).toBe(false);
      expect(initStatus.baseUrl).toBe("");
      expect(initStatus.mode).toBe("auto");
      expect(initStatus.bundle.installed).toBe(false);

      // 2. Test connection.
      const testRes = (await fetch(`${apiBase}/api/plugins/nekozuki/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: mock.baseUrl }),
      }).then((r) => r.json())) as {
        ok: boolean;
        totalTechniques?: number;
        totalTricks?: number;
      };
      expect(testRes.ok).toBe(true);
      expect(testRes.totalTechniques).toBe(2);
      expect(testRes.totalTricks).toBe(2);

      // 3. Save config via PUT /api/plugins/nekozuki.
      const putRes = (await fetch(`${apiBase}/api/plugins/nekozuki`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: `${mock.baseUrl}/`, mode: "online" }),
      }).then((r) => r.json())) as {
        baseUrl: string;
        mode: string;
        effectiveActive: boolean;
        skill: { active: boolean; path: string };
      };
      expect(putRes.baseUrl).toBe(mock.baseUrl);
      expect(putRes.mode).toBe("online");
      expect(putRes.effectiveActive).toBe(true);
      expect(putRes.skill.active).toBe(true);
      expect(existsSync(putRes.skill.path)).toBe(true);

      // 4. Online keyword search & RAG search & trick detail & technique doc via API.
      const searchRes = (await fetch(
        `${apiBase}/api/plugins/nekozuki/search?q=RELRO&mode=online`,
      ).then((r) => r.json())) as {
        modeUsed: string;
        searchKind: string;
        items: Array<{ id: string; techniqueName: string; title: string }>;
      };
      expect(searchRes.modeUsed).toBe("online");
      expect(searchRes.searchKind).toBe("tricks");
      expect(searchRes.items).toHaveLength(1);
      expect(searchRes.items[0]!.techniqueName).toBe("elf-relocations");

      const ragRes = (await fetch(
        `${apiBase}/api/plugins/nekozuki/search?q=precedence&mode=online&rag=1`,
      ).then((r) => r.json())) as {
        modeUsed: string;
        searchKind: string;
        items: Array<{ id: string; score?: number }>;
      };
      expect(ragRes.modeUsed).toBe("online");
      expect(ragRes.searchKind).toBe("rag");
      expect(ragRes.items).toHaveLength(1);
      expect(ragRes.items[0]!.score).toBeGreaterThan(0.8);

      const trickDetail = (await fetch(
        `${apiBase}/api/plugins/nekozuki/tricks/${encodeURIComponent(ragRes.items[0]!.id)}?mode=online`,
      ).then((r) => r.json())) as {
        id: string;
        title: string;
      };
      expect(trickDetail.title).toBe("HTTP Header Precedence Mismatch");

      const techDoc = (await fetch(
        `${apiBase}/api/plugins/nekozuki/techniques/elf-relocations?mode=online`,
      ).then((r) => r.json())) as {
        name: string;
        content: string;
        source: string;
      };
      expect(techDoc.source).toBe("online");
      expect(techDoc.content).toContain("Relocations With Partial RELRO");

      // 5. Offline corpus sync (`wait=true`) builds SQLite FTS5 tricks.db and markdown files.
      const dlRes = (await fetch(`${apiBase}/api/plugins/nekozuki/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wait: true }),
      }).then((r) => r.json())) as {
        started: boolean;
        status: {
          bundle: {
            installed: boolean;
            hasDb: boolean;
            hasMarkdownDir: boolean;
            totalTechniques: number | null;
            totalTricks: number | null;
          };
        };
      };
      expect(dlRes.started).toBe(true);
      expect(dlRes.status.bundle.installed).toBe(true);
      expect(dlRes.status.bundle.hasDb).toBe(true);
      expect(dlRes.status.bundle.hasMarkdownDir).toBe(true);
      expect(dlRes.status.bundle.totalTechniques).toBe(2);
      expect(dlRes.status.bundle.totalTricks).toBe(2);

      // 6. Auto mode queries offline SQLite FTS5 without hitting remote API.
      const reqCountBeforeOffline = mock.requests.length;
      const offlineHit = await app.nekozuki.search({
        query: "forwarded header",
        mode: "auto",
      });
      expect(offlineHit.modeUsed).toBe("offline");
      expect(offlineHit.items).toHaveLength(1);
      expect(offlineHit.items[0]!.techniqueName).toBe("cache-normalization");
      expect(mock.requests.length).toBe(reqCountBeforeOffline);

      // 7. CreateAgentTool omits source_writeups URLs from tool output.
      const tool = createNekozukiTool({ service: app.nekozuki });
      const toolResult = await tool.execute("tc-1", {
        action: "search",
        query: "RELRO",
        mode: "online",
      });
      const serialized = JSON.stringify(toolResult.details);
      expect(serialized).toContain("elf-relocations");
      expect(serialized).not.toContain("example.invalid");

      // 8. Delete offline corpus cleanly via REST API.
      const delRes = (await fetch(`${apiBase}/api/plugins/nekozuki/bundle`, {
        method: "DELETE",
      }).then((r) => r.json())) as { bundle: { installed: boolean } };
      expect(delRes.bundle.installed).toBe(false);
    } finally {
      await app.close();
      await mock.close();
    }

    // 9. RAG 503 falls back automatically to /api/tricks/search.
    const noRagMock = await startMockNekozukiServer({ ragAvailable: false });
    try {
      const svc = new NekozukiService({
        dataRoot: makeTmp("suisei-neko-rag-fallback-"),
        getConfig: () => ({ baseUrl: noRagMock.baseUrl, mode: "online" }),
      });
      const fallbackRes = await svc.search({
        query: "RELRO",
        useRag: true,
        mode: "online",
      });
      expect(fallbackRes.modeUsed).toBe("online");
      expect(fallbackRes.searchKind).toBe("tricks");
      expect(fallbackRes.fallbackAttempted).toBe(true);
      expect(fallbackRes.items).toHaveLength(1);
    } finally {
      await noRagMock.close();
    }
  });

  it("works across both web and binary tasks while keeping Vollection excluded on binary tasks and sandbox isolated", async () => {
    const tmp = makeTmp("suisei-neko-sbx-");
    const mock = await startMockNekozukiServer({ ragAvailable: true });
    const dataRoot = join(tmp, "data");
    const taskRoot = join(dataRoot, "tasks", "t1");
    const sharedArtifactsDir = join(taskRoot, "artifacts");
    const workspace = join(taskRoot, "workspace", "a1");
    mkdirSync(sharedArtifactsDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const app = new Suisei({
      databasePath: join(dataRoot, "suisei.db"),
      dataRoot,
      nekozukiBaseUrl: mock.baseUrl,
      nekozukiMode: "auto",
      log: () => undefined,
    });

    try {
      await app.nekozuki.downloadOfflineBundle();
      const plugin = app.plugins.intel?.get("nekozuki");
      expect(plugin).toBeDefined();
      expect(plugin!.isActive()).toBe(true);
      expect(plugin!.supportsCategory?.("web")).toBe(true);
      expect(plugin!.supportsCategory?.("binary")).toBe(true);
      expect(plugin!.supportsCategory?.("pentest")).toBe(true);

      const skillPaths = plugin!.getSkillPaths?.() ?? [];
      const readOnlyPaths = plugin!.getReadOnlyPaths?.() ?? [];
      const promptHint = plugin!.getPromptSummary?.();
      expect(skillPaths).toHaveLength(1);
      expect(existsSync(skillPaths[0]!)).toBe(true);
      expect(readOnlyPaths).toContain(app.nekozuki.rootDir);
      expect(promptHint).toContain("nekozuki");

      // Planner keeps nekozuki hint on binary tasks, without enabling web vuln/known-cve block.
      const binaryPlanPrompt = buildPlanPrompt({
        taskId: "t1",
        taskTitle: "heap note",
        category: "binary",
        goals: [
          {
            id: "g1",
            taskId: "t1",
            description: "Retrieve protected token",
            checkerKind: "programmatic",
            checkerName: "tsec-submit",
            criteria: "valid flag accepted",
            satisfied: false,
            satisfiedAt: null,
            satisfiedByFactId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        facts: [],
        possibilities: [],
        intelHints: promptHint ? [promptHint] : [],
      });
      expect(binaryPlanPrompt).toContain("nekozuki");
      expect(binaryPlanPrompt).not.toContain("优先声明并派发 `vuln/known-cve`");

      // Skill loader mounts nekozuki-tricks-search when tricks signal or facts are present, even on binary.
      const binarySelected = selectOnDemandSkills({
        category: "binary",
        possibility: {
          description: "Analyze heap chunk unlink and GOT overwrite trick bypass",
          path: "binary/heap-unlink",
        },
        assets: [],
        facts: [],
        intelPlugins: plugin ? [plugin] : [],
      });
      expect(binarySelected.additionalSkillPaths).toContain(skillPaths[0]!);

      // Sandbox allows read inside nekozuki rootDir, denies write inside it, and denies suisei.db.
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
        assertSandboxPathAllowed(app.nekozuki.dbPath, "read", workspace, sandboxOpts),
      ).not.toThrow();
      expect(() =>
        assertSandboxPathAllowed(skillPaths[0]!, "write", workspace, sandboxOpts),
      ).toThrow();
      expect(() =>
        assertSandboxPathAllowed(join(dataRoot, "suisei.db"), "read", workspace, sandboxOpts),
      ).toThrow();

      // Pi session mounts the skill + nekozuki tool on DiscoverAgent sessions.
      const systemPrompt = buildDiscoverySystemPrompt({
        taskId: "t1",
        sharedArtifactsDir,
        ...(promptHint ? { intelHints: [promptHint] } : {}),
      });
      const agentHandle = await createSubagentSession({
        cwd: workspace,
        systemPrompt,
        enableWebAccess: false,
        additionalSkillPaths: skillPaths,
        sandbox: sandboxOpts,
        customTools: [plugin!.createAgentTool!({ taskId: "t1", workspace })!],
      });
      try {
        expect(agentHandle.session.getActiveToolNames()).toContain("nekozuki");
        const loadedSkills = agentHandle.session.resourceLoader.getSkills().skills;
        expect(loadedSkills.some((s) => s.name === "nekozuki-tricks-search")).toBe(true);
      } finally {
        agentHandle.dispose();
      }
    } finally {
      await app.close();
      await mock.close();
    }
  });

  it("falls back to read-only bundledDir offline corpus and lets user sync override it", async () => {
    const tmp = makeTmp("suisei-neko-bundled-");
    const mock = await startMockNekozukiServer();
    try {
      // Prebuild a bundled corpus in an independent root (simulating /opt/suisei-nekozuki in image).
      const seedDataRoot = join(tmp, "seed-data");
      const seedSvc = new NekozukiService({
        dataRoot: seedDataRoot,
        getConfig: () => ({ baseUrl: mock.baseUrl, mode: "auto" }),
      });
      await seedSvc.downloadOfflineBundle();
      const bundledDir = seedSvc.rootDir;

      const userDataRoot = join(tmp, "user-data");
      const taskRoot = join(userDataRoot, "tasks", "t1");
      const sharedArtifactsDir = join(taskRoot, "artifacts");
      const workspace = join(taskRoot, "workspace", "a1");
      mkdirSync(sharedArtifactsDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });

      const svc = new NekozukiService({
        dataRoot: userDataRoot,
        bundledDir,
        getConfig: () => ({ baseUrl: "", mode: "auto" }),
      });
      expect(svc.isEffectiveActive()).toBe(true);
      const bundledStatus = svc.getBundleStatus();
      expect(bundledStatus.installed).toBe(true);
      expect(bundledStatus.dir).toBe(join(bundledDir, "corpus"));
      expect(bundledStatus.totalTricks).toBe(2);

      const searchRes = await svc.search({ query: "RELRO", mode: "offline" });
      expect(searchRes.modeUsed).toBe("offline");
      expect(searchRes.items.length).toBeGreaterThan(0);

      const tech = await svc.getTechnique({ name: "cache-normalization", mode: "offline" });
      expect(tech.source).toBe("offline");
      expect(tech.content).toContain("X-Forwarded-Prefix");

      const plugin = createNekozukiPlugin(svc);
      const readOnlyPaths = plugin.getReadOnlyPaths?.() ?? [];
      expect(readOnlyPaths).toContain(svc.rootDir);
      expect(readOnlyPaths).toContain(bundledDir);
      expect(() =>
        assertSandboxPathAllowed(join(bundledDir, "corpus", "tricks.db"), "read", workspace, {
          dataRoot: userDataRoot,
          taskRoot,
          sharedArtifactsDir,
          databasePath: join(userDataRoot, "suisei.db"),
          extraReadOnlyPaths: readOnlyPaths,
        }),
      ).not.toThrow();

      // Explicit user sync writes into userDataRoot and takes precedence over bundledDir.
      await svc.downloadOfflineBundle({ baseUrl: mock.baseUrl });
      expect(svc.getBundleStatus().dir).toBe(svc.corpusDir);
      expect(plugin.getReadOnlyPaths?.()).toEqual([svc.rootDir]);

      // Setting NEKOZUKI_DISABLE=true disables Nekozuki completely even with offline corpus and baseUrl.
      const prevDisable = process.env["NEKOZUKI_DISABLE"];
      process.env["NEKOZUKI_DISABLE"] = "true";
      try {
        const envControlledSvc = new NekozukiService({
          dataRoot: userDataRoot,
          bundledDir,
          getConfig: () => ({ baseUrl: mock.baseUrl, mode: "offline" }),
        });
        const envControlledPlugin = createNekozukiPlugin(envControlledSvc);
        expect(envControlledSvc.isDisabled()).toBe(true);
        expect(envControlledSvc.isEffectiveActive()).toBe(false);
        expect(envControlledSvc.getStatus()).toMatchObject({
          effectiveActive: false,
          disabledByEnv: true,
        });
        expect(envControlledPlugin.isActive()).toBe(false);
        expect(envControlledPlugin.getSkillPaths?.()).toEqual([]);
        expect(envControlledPlugin.getReadOnlyPaths?.()).toEqual([]);
        expect(envControlledPlugin.getPromptSummary?.({ taskId: "t1", agentType: "subagent" } as never)).toBeUndefined();
        expect(envControlledPlugin.createAgentTool?.({ taskId: "t1" } as never)).toBeUndefined();
        await expect(envControlledSvc.search({ query: "RELRO" })).rejects.toThrow(
          /NEKOZUKI_DISABLE/,
        );
      } finally {
        if (prevDisable === undefined) {
          delete process.env["NEKOZUKI_DISABLE"];
        } else {
          process.env["NEKOZUKI_DISABLE"] = prevDisable;
        }
      }
    } finally {
      await mock.close();
    }
  });
});
