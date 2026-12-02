import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService, type GraphEventLike } from "../graph/graph-service.ts";
import {
  buildFactDedupPrompt,
  createLlmFactDeduplicator,
  isReservedFactPath,
  parseFactDedupResponse,
} from "../graph/fact-dedup.ts";
import { createFactTool, recordAgentFact } from "../agent/fact-tool.ts";
import { commitCandidates } from "../orchestrator/commit-candidates.ts";
import { syncPlatformTasks } from "../plugins/sync.ts";
import type { PlatformProvider } from "../plugins/types.ts";
import { Suisei } from "../suisei.ts";
import type { Fact } from "../types.ts";

function makeFact(overrides: Partial<Fact> = {}): Fact {
  return {
    id: overrides.id ?? "fact_0123456789abcdef",
    taskId: overrides.taskId ?? "task_1",
    content: overrides.content ?? "Host 10.0.0.5 exposes nginx 1.24 on TCP port 80",
    path: overrides.path ?? "recon/http",
    assetId: overrides.assetId ?? null,
    origin: overrides.origin ?? "agent",
    discoveredBy: overrides.discoveredBy ?? "agent_1",
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
    references: overrides.references ?? [],
  };
}

/** Extract only the candidate Fact section so mock judges don't match text inside `## 已有 Fact 列表`. */
function candidateSection(prompt: string): string {
  return prompt.split("## 待写入 Fact")[1] ?? prompt;
}

describe("fact semantic deduplication", () => {
  const createGraph = () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const events: GraphEventLike[] = [];
    const graph = new GraphService(repos, (event) => events.push(event));
    const project = graph.createProject("Dedup Project");
    const task = graph.createTask({
      projectId: project.id,
      title: "Dedup Task",
      origin: "target 10.0.0.5",
      goals: [{ description: "Find root flag", checkerKind: "manual" }],
    });
    events.length = 0;
    return { db, repos, events, graph, project, task };
  };

  it("identifies reserved paths and system facts while leaving finding paths non-reserved", () => {
    expect(isReservedFactPath("__origin__", "system")).toBe(true);
    expect(isReservedFactPath("__goal__", "agent")).toBe(true);
    expect(isReservedFactPath("__custom__", "user")).toBe(true);
    expect(isReservedFactPath("validation/goal_1", "agent")).toBe(true);
    expect(isReservedFactPath("hint/chal-1", "external")).toBe(true);
    expect(isReservedFactPath("intel/vollection/app", "external")).toBe(true);
    expect(isReservedFactPath("recon/http", "system")).toBe(true);

    expect(isReservedFactPath("recon/http", "agent")).toBe(false);
    expect(isReservedFactPath("exploit/sqli", "user")).toBe(false);
    expect(isReservedFactPath("challenge/web-01", "external")).toBe(false);
  });

  it("builds structured prompts and parses exact or unique prefix IDs safely", () => {
    const f1 = makeFact({
      id: "aaaa1111bbbb2222",
      content: "Port 80/tcp is open with nginx 1.24",
      path: "recon/http",
    });
    const f2 = makeFact({
      id: "aaaa1199cccc3333",
      content: "Admin login panel located at /admin",
      path: "recon/web",
    });

    const prompt = buildFactDedupPrompt({
      taskId: "task_1",
      content: "Target serves nginx 1.24 on port 80",
      path: "recon/service",
      assetId: null,
      origin: "agent",
      existingFacts: [f1, f2],
    });
    expect(prompt).toContain("Target serves nginx 1.24 on port 80");
    expect(prompt).toContain(f1.id.slice(0, 8));
    expect(prompt).toContain(f2.id.slice(0, 8));
    expect(prompt).toContain(f1.content);
    expect(prompt).toContain(f2.content);

    expect(prompt).toContain("等价复测");
    expect(prompt).toContain("旧结论打包重述");

    // Exact match inside fenced JSON
    expect(
      parseFactDedupResponse(
        '```json\n{"duplicateOf": "aaaa1111bbbb2222", "reason": "same port 80 nginx"}\n```',
        [f1, f2],
      ),
    ).toEqual({ duplicateOfFactId: f1.id, reason: "same port 80 nginx" });

    // Unique 8-char prefix match
    expect(
      parseFactDedupResponse(JSON.stringify({ duplicateOf: "aaaa1111", reason: "prefix" }), [
        f1,
        f2,
      ]),
    ).toEqual({ duplicateOfFactId: f1.id, reason: "prefix" });

    // Ambiguous 6-char prefix matching both aaaa1111... and aaaa1199... is rejected
    expect(
      parseFactDedupResponse(JSON.stringify({ duplicateOf: "aaaa11", reason: "ambiguous" }), [
        f1,
        f2,
      ]),
    ).toEqual({ duplicateOfFactId: null, reason: "ambiguous" });

    // Null / malformed / unknown IDs return null
    expect(parseFactDedupResponse(JSON.stringify({ duplicateOf: null }), [f1, f2])).toEqual({
      duplicateOfFactId: null,
    });
    expect(parseFactDedupResponse("not valid json at all", [f1, f2])).toEqual({
      duplicateOfFactId: null,
      parseError: true,
    });
  });

  it("reuses existing Fact on semantic duplicate without extra Fact, event, or anchor Possibility", async () => {
    const { db, events, graph, task } = createGraph();
    try {
      let enabled = true;
      const promptsSeen: string[] = [];
      graph.setFactDeduplicator(
        createLlmFactDeduplicator({
          isEnabled: () => enabled,
          resolveModel: () => "test/mock-model",
          runPrompt: async ({ prompt }) => {
            promptsSeen.push(prompt);
            const cand = candidateSection(prompt);
            const existing = graph
              .listFacts(task.id)
              .find((f) => f.content === "Port 80/tcp is open with nginx 1.24");
            if (existing && cand.includes("nginx 1.24") && cand.includes("80")) {
              return JSON.stringify({
                duplicateOf: existing.id.slice(0, 8),
                reason: "Same nginx 1.24 on port 80 finding",
              });
            }
            return JSON.stringify({ duplicateOf: null, reason: "Distinct fact" });
          },
        }),
      );

      // Write first non-reserved finding via addAnchoredFactDetailedAsync
      const first = await graph.addAnchoredFactDetailedAsync({
        taskId: task.id,
        content: "Port 80/tcp is open with nginx 1.24",
        path: "recon/http",
        origin: "agent",
      });
      expect(first.created).toBe(true);
      expect(first.fact).toBeDefined();
      const firstFact = first.fact!;
      // No prior non-reserved facts existed yet, so no judge prompt was needed
      expect(promptsSeen).toHaveLength(0);

      // Reserved/system paths never invoke the LLM judge even when non-reserved facts exist
      const originNote = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "custom origin note",
        path: "__origin__",
        origin: "system",
      });
      expect(originNote.created).toBe(true);
      const validationNote = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "validation verdict snapshot",
        path: "validation/goal_1",
        origin: "system",
      });
      expect(validationNote.created).toBe(true);
      expect(promptsSeen).toHaveLength(0);

      const possCountAfterFirst = graph.getGraph(task.id).possibilities.length;
      const factEventsAfterFirst = events.filter((e) => e.type === "fact_added").length;

      // Second semantically duplicate finding in another wording & path
      const dupAnchored = await graph.addAnchoredFactDetailedAsync({
        taskId: task.id,
        content: "Target host exposes TCP port 80 running nginx 1.24",
        path: "recon/services",
        origin: "agent",
      });
      expect(dupAnchored.created).toBe(false);
      expect(dupAnchored.duplicateOf?.id).toBe(firstFact.id);
      expect(dupAnchored.fact?.id).toBe(firstFact.id);
      expect(promptsSeen).toHaveLength(1);
      // System/reserved facts are filtered out of candidates sent to the LLM
      expect(promptsSeen[0]).not.toContain("custom origin note");
      expect(promptsSeen[0]).not.toContain("validation verdict snapshot");
      // No extra Fact, no extra fact_added event, no duplicate anchor Possibility
      expect(graph.getGraph(task.id).possibilities).toHaveLength(possCountAfterFirst);
      expect(events.filter((e) => e.type === "fact_added")).toHaveLength(factEventsAfterFirst);

      // Distinct finding is written normally
      const distinct = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "Admin credentials discovered: admin / s3cr3t",
        path: "exploit/creds",
        origin: "agent",
      });
      expect(distinct.created).toBe(true);
      expect(distinct.fact?.id).not.toBe(firstFact.id);
      expect(promptsSeen).toHaveLength(2);

      // Toggling enabled=false bypasses LLM completely and writes another rephrased port 80 fact
      enabled = false;
      const writtenWhenDisabled = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "80/tcp open running nginx 1.24 web server",
        path: "recon/nmap",
        origin: "agent",
      });
      expect(writtenWhenDisabled.created).toBe(true);
      expect(writtenWhenDisabled.fact?.id).not.toBe(firstFact.id);
      expect(promptsSeen).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("fails open on LLM errors and serializes concurrent async writes per task", async () => {
    const { db, graph, task } = createGraph();
    try {
      const warnings: string[] = [];
      let callCount = 0;
      let holdNextCall = false;
      let releaseFirstCall!: () => void;
      const firstCallStarted = new Promise<void>((resolve) => {
        graph.setFactDeduplicator(
          createLlmFactDeduplicator({
            isEnabled: () => true,
            resolveModel: () => undefined,
            log: (level, message) => {
              if (level === "warn") warnings.push(message);
            },
            runPrompt: async ({ prompt }) => {
              callCount += 1;
              const cand = candidateSection(prompt);
              if (cand.includes("trigger error")) {
                throw new Error("upstream 503 overloaded");
              }
              if (cand.includes("trigger malformed")) {
                return "Here is my analysis without JSON";
              }
              if (holdNextCall && callCount === 1) {
                resolve();
                await new Promise<void>((r) => {
                  releaseFirstCall = r;
                });
                return JSON.stringify({ duplicateOf: null });
              }
              const seeded = graph
                .listFacts(task.id)
                .find((f) => f.content === "Redis 6379 without auth");
              if (seeded && cand.includes("Unauthenticated Redis on port 6379")) {
                return JSON.stringify({ duplicateOf: seeded.id, reason: "same redis" });
              }
              return JSON.stringify({ duplicateOf: null });
            },
          }),
        );
      });

      const seed = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "SSH 22 open",
        path: "recon/ssh",
      });
      expect(seed.created).toBe(true);

      // Fail-open when runPrompt throws
      const failOpenRes = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "trigger error finding /robots.txt",
        path: "recon/web",
      });
      expect(failOpenRes.created).toBe(true);
      expect(warnings.some((w) => w.includes("已回退保留写入") && w.includes("503"))).toBe(true);

      // Fail-open with warning when model returns non-JSON text
      const malformedRes = await graph.addFactDetailedAsync({
        taskId: task.id,
        content: "trigger malformed response /sitemap.xml",
        path: "recon/web",
      });
      expect(malformedRes.created).toBe(true);
      expect(warnings.some((w) => w.includes("响应解析失败") && w.includes("Here is my analysis"))).toBe(
        true,
      );

      callCount = 0;
      holdNextCall = true;

      // Concurrent writes on same task serialize via withTaskFactLock
      const p1 = graph.addFactDetailedAsync({
        taskId: task.id,
        content: "Redis 6379 without auth",
        path: "recon/redis",
      });
      const p2 = graph.addFactDetailedAsync({
        taskId: task.id,
        content: "Unauthenticated Redis on port 6379",
        path: "recon/redis-check",
      });

      await firstCallStarted;
      expect(callCount).toBe(1);
      releaseFirstCall();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.created).toBe(true);
      expect(r2.created).toBe(false);
      expect(r2.duplicateOf?.id).toBe(r1.fact?.id);
    } finally {
      db.close();
    }
  });

  it("deduplicates across record_fact, commitCandidates, and syncPlatformTasks", async () => {
    const { db, repos, graph, project, task } = createGraph();
    try {
      graph.setFactDeduplicator(
        createLlmFactDeduplicator({
          isEnabled: () => true,
          resolveModel: () => undefined,
          runPrompt: async ({ prompt }) => {
            const cand = candidateSection(prompt);
            const allFacts = graph
              .listProjects()
              .flatMap((p) => graph.listTasks(p.id))
              .flatMap((t) => graph.listFacts(t.id))
              .filter((f) => !isReservedFactPath(f.path, f.origin));
            for (const existing of allFacts) {
              if (
                (existing.content.includes("/graphql") && cand.includes("GraphQL")) ||
                (existing.content.includes("SQLi") && cand.includes("SQL injection")) ||
                (existing.content.includes("难度 easy") && cand.includes("easy 难度"))
              ) {
                return JSON.stringify({
                  duplicateOf: existing.id,
                  reason: "Semantic duplicate in test",
                });
              }
            }
            return JSON.stringify({ duplicateOf: null });
          },
        }),
      );

      const resolveAsset = (reference: string) =>
        graph.createAsset({
          projectId: project.id,
          kind: "host",
          name: reference,
        });

      // 1. record_fact tool
      const tool = createFactTool({
        graph,
        taskId: task.id,
        agentKey: "subagent-1",
        resolveAsset,
      });

      const firstToolRes = await tool.execute(
        "c1",
        { content: "Exposed endpoint /graphql accepts introspection", path: "recon/graphql" },
        undefined,
        undefined,
        undefined as never,
      );
      const firstId = (firstToolRes.details as { factId: string }).factId;

      const dupToolOutcome = await recordAgentFact({
        graph,
        taskId: task.id,
        agentKey: "subagent-2",
        content: "GraphQL introspection enabled at /graphql",
        path: "recon/api",
        resolveAsset,
      });
      expect(dupToolOutcome).toMatchObject({ ok: true, created: false });
      if (dupToolOutcome.ok) {
        expect(dupToolOutcome.fact.id).toBe(firstId);
      }

      // 2. commitCandidates
      const firstSqli = await recordAgentFact({
        graph,
        taskId: task.id,
        agentKey: "subagent-1",
        content: "Parameter id on /users has error-based SQLi",
        path: "vuln/sqli",
        resolveAsset,
      });
      expect(firstSqli.ok).toBe(true);
      const sqliId = firstSqli.ok ? firstSqli.fact.id : "";

      const committed = await commitCandidates({
        graph,
        repos,
        taskId: task.id,
        agentKey: "subagent-3",
        resolveAsset,
        text: JSON.stringify({
          facts: [
            {
              content: "SQL injection in /users?id= parameter",
              path: "exploit/sqli",
            },
          ],
          possibilities: [
            {
              from: [sqliId],
              description: "Dump database tables via SQL injection",
              path: "exploit/sqli",
            },
          ],
        }),
      });
      expect(committed.rejections).toEqual([]);
      expect(committed.written).toHaveLength(1);
      expect(committed.written[0]?.id).toBe(sqliId);
      expect(committed.possibilities).toHaveLength(1);
      const findings = graph
        .listFacts(task.id)
        .filter((f) => !isReservedFactPath(f.path, f.origin));
      expect(findings).toHaveLength(2);

      // 3. syncPlatformTasks
      const syncProj = graph.createProject("Sync Dedup Project");
      const syncedTask = graph.createTask({
        projectId: syncProj.id,
        title: "chal-1",
        origin: "chal-1",
        externalId: "chal-1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      graph.addAnchoredFact({
        taskId: syncedTask.id,
        content: "题目 chal-1：难度 easy，共 1 个 flag",
        path: "challenge/chal-1",
        origin: "external",
      });

      const syncSummary = await syncPlatformTasks(graph, repos, syncProj.id, {
        name: "mock",
        async fetchTasks() {
          return [
            {
              externalId: "chal-1",
              title: "chal-1",
              origin: "chal-1",
              goals: [{ description: "flag", checkerKind: "manual" }],
              assets: [],
            },
          ];
        },
        async discoverAssets() {
          return {
            assets: [],
            facts: [
              {
                content: "chal-1 题目为 easy 难度且包含 1 个 flag",
                path: "challenge/meta",
                origin: "external",
              },
            ],
          };
        },
      });
      expect(syncSummary.factsAdded).toBe(0);
    } finally {
      db.close();
    }
  });

  it("exposes factDedupEnabled toggle via Suisei API settings and applies it to POST /facts and /platform/hint", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-fact-dedup-api-"));
    const app = new Suisei({
      databasePath: join(tempDir, "suisei.db"),
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });

    const mockProvider: PlatformProvider = {
      kind: "mock-hint",
      label: "Mock Hint",
      description: "Mock provider with hint support",
      supportsContainer: false,
      supportsHint: true,
      supportsTeamId: false,
      createPlugin: () => ({
        name: "mock-hint",
        fetchTasks: async () => [
          {
            externalId: "web-99",
            title: "Web Challenge",
            origin: "Analyze web app",
            goals: [{ description: "Find flag", checkerKind: "manual" }],
            assets: [],
          },
        ],
        getHint: async () => "Visit /robots.txt for clues",
      }),
    };
    app.registerPlatformProvider(mockProvider);

    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      // Default setting is enabled
      const settingsRes = (await fetch(`${base}/api/settings`).then((r) => r.json())) as {
        runtime: { factDedupEnabled: boolean };
      };
      expect(settingsRes.runtime.factDedupEnabled).toBe(true);

      // Create platform-backed project & sync task so externalId is populated
      const proj = (await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "HTTP Dedup Project",
          settings: {
            platform: { kind: "mock-hint", baseUrl: "https://mock.local", token: "tok" },
          },
        }),
      }).then((r) => r.json())) as { id: string };

      const syncRes = (await fetch(`${base}/api/projects/${proj.id}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json())) as { taskIds: string[] };
      const taskId = syncRes.taskIds[0]!;

      let llmCalls = 0;
      vi.spyOn(app.models, "completePromptText").mockImplementation(async ({ prompt }) => {
        llmCalls += 1;
        const cand = candidateSection(prompt);
        const facts = app.graph
          .listFacts(taskId)
          .filter((f) => !isReservedFactPath(f.path, f.origin));
        const first = facts.find((f) => f.content.includes("/robots.txt"));
        if (first && (cand.includes("robots.txt") || cand.includes("Disallow"))) {
          return {
            text: JSON.stringify({
              duplicateOf: first.id.slice(0, 8),
              reason: "Same robots.txt discovery",
            }),
            modelRef: "mock/judge",
          };
        }
        return {
          text: JSON.stringify({ duplicateOf: null }),
          modelRef: "mock/judge",
        };
      });

      // 1st POST /facts inserts Fact A
      const f1 = (await fetch(`${base}/api/tasks/${taskId}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Discovered /robots.txt listing disallowed routes",
          path: "recon/robots",
        }),
      }).then((r) => r.json())) as { id: string; content: string };

      const possAfterFirst = app.graph.getGraph(taskId).possibilities.length;

      // 2nd semantically duplicate POST /facts hits LLM and returns existing Fact A
      const fDup = (await fetch(`${base}/api/tasks/${taskId}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Found Disallow entries inside robots.txt on target",
          path: "recon/files",
        }),
      }).then((r) => r.json())) as { id: string; content: string };
      expect(fDup.id).toBe(f1.id);
      expect(llmCalls).toBe(1);
      expect(app.graph.getGraph(taskId).possibilities).toHaveLength(possAfterFirst);

      // POST /platform/hint writes a reserved hint/ Fact directly without being blocked by semantic dedup
      const hintRes = await fetch(`${base}/api/tasks/${taskId}/platform/hint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(hintRes.status).toBe(200);
      expect(llmCalls).toBe(1);
      expect(app.graph.listFacts(taskId).some((f) => f.path.startsWith("hint/"))).toBe(true);
      expect(
        app.graph.listFacts(taskId).filter((f) => !isReservedFactPath(f.path, f.origin)),
      ).toHaveLength(1);

      // Disable factDedupEnabled via PATCH /api/settings
      const disableRes = (await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ factDedupEnabled: false }),
      }).then((r) => r.json())) as { runtime: { factDedupEnabled: boolean } };
      expect(disableRes.runtime.factDedupEnabled).toBe(false);

      // Now a rephrased POST /facts bypasses LLM completely and creates a new Fact
      const callsBeforeDisabledWrite = llmCalls;
      const f2 = (await fetch(`${base}/api/tasks/${taskId}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Another phrasing: robots.txt reveals hidden paths",
          path: "recon/robots-extra",
        }),
      }).then((r) => r.json())) as { id: string };
      expect(llmCalls).toBe(callsBeforeDisabledWrite);
      expect(f2.id).not.toBe(f1.id);
      expect(
        app.graph.listFacts(taskId).filter((f) => !isReservedFactPath(f.path, f.origin)),
      ).toHaveLength(2);

      // Re-enable factDedupEnabled dynamically
      const enableRes = (await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ factDedupEnabled: true }),
      }).then((r) => r.json())) as { runtime: { factDedupEnabled: boolean } };
      expect(enableRes.runtime.factDedupEnabled).toBe(true);

      const fDupAgain = (await fetch(`${base}/api/tasks/${taskId}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "Confirmed robots.txt lists admin paths",
          path: "recon/robots-confirm",
        }),
      }).then((r) => r.json())) as { id: string };
      expect(llmCalls).toBe(callsBeforeDisabledWrite + 1);
      expect(fDupAgain.id).toBe(f1.id);
    } finally {
      vi.restoreAllMocks();
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
