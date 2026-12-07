import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { ApiServer } from "../api/server.ts";
import { Suisei } from "../suisei.ts";
import { syncPlatformTasks } from "../plugins/sync.ts";
import type { InputPlugin } from "../plugins/types.ts";

/**
 * A platform may describe a Task without giving it an origin, and may report
 * Facts whose body is empty. Neither may abort Task creation or a sync —
 * the graph still refuses empty Fact content, so the boundary has to absorb it.
 */
describe("task creation without a described fact", () => {
  const setup = () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    const checker = new CheckerService(graph, repos, registry);
    return { db, repos, graph, checker };
  };

  it("falls back to the task title when the origin is empty", () => {
    const { db, graph } = setup();
    try {
      const project = graph.createProject("P");
      const task = graph.createTask({
        projectId: project.id,
        title: "chal_01",
        origin: "",
        goals: [{ description: "g", checkerKind: "manual" }],
      });

      const facts = graph.listFacts(task.id);
      expect(facts.length).toBeGreaterThan(0);
      // The reserved Origin Fact must still carry content.
      const originFact = facts.find((fact) => fact.path === "__origin__");
      expect(originFact).toBeDefined();
      expect(originFact!.content.trim().length).toBeGreaterThan(0);
      expect(originFact!.content).toContain("chal_01");
    } finally {
      db.close();
    }
  });

  it("falls back to the task title when the origin is whitespace only", () => {
    const { db, graph } = setup();
    try {
      const project = graph.createProject("P");
      const task = graph.createTask({
        projectId: project.id,
        title: "chal_ws",
        origin: "   ",
        goals: [{ description: "g", checkerKind: "manual" }],
      });
      const originFact = graph.listFacts(task.id).find((fact) => fact.path === "__origin__");
      expect(originFact?.content.trim().length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("drops facts without content instead of failing the sync", async () => {
    const { db, graph, repos } = setup();
    try {
      const project = graph.createProject("P");
      const plugin: InputPlugin = {
        name: "mock",
        fetchTasks: async () => [
          {
            externalId: "chal_01",
            title: "chal_01",
            origin: "",
            goals: [
              { description: "get the flag", checkerKind: "programmatic", checkerName: "mock" },
            ],
            assets: [],
          },
        ],
        discoverAssets: async () => ({
          assets: [],
          facts: [
            { content: "", path: "challenge/chal_01" },
            { content: "   ", path: "challenge/chal_01" },
            { content: "challenge chal_01 metadata", path: "challenge/chal_01" },
          ],
        }),
      };

      const summary = await syncPlatformTasks(graph, repos, project.id, plugin);
      expect(summary.created).toBe(1);
      expect(summary.factsAdded).toBe(1);

      const taskId = summary.taskIds[0]!;
      const facts = graph.listFacts(taskId);
      expect(facts.some((fact) => fact.content.trim() === "")).toBe(false);
      expect(facts.some((fact) => fact.content.includes("challenge chal_01 metadata"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("syncs a described task whose platform facts have no body over HTTP", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-empty-fact-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      log: () => undefined,
    });
    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      app.registerPlatformProvider({
        kind: "mock-empty",
        label: "Mock",
        description: "Mock platform",
        checkerName: "mock-submit",
        supportsContainer: false,
        supportsHint: false,
        supportsTeamId: false,
        createPlugin: () => ({
          name: "mock-empty",
          fetchTasks: async () => [
            {
              externalId: "chal_empty",
              title: "chal_empty",
              origin: "",
              goals: [
                { description: "get the flag", checkerKind: "programmatic", checkerName: "mock" },
              ],
              assets: [],
            },
          ],
          discoverAssets: async () => ({
            assets: [],
            facts: [{ content: "", path: "challenge/chal_empty" }],
          }),
        }),
      });

      const projRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Empty Fact Project",
          settings: {
            platform: { kind: "mock-empty", baseUrl: "https://mock.local", token: "t" },
          },
        }),
      });
      expect(projRes.status).toBe(200);
      const proj = (await projRes.json()) as { id: string };

      const res = await fetch(`${base}/api/projects/${proj.id}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { created: number; factsAdded: number };
      expect(body.created).toBe(1);
      expect(body.factsAdded).toBe(0);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
