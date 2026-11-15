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
import { ProgressLog } from "../agent/progress-log.ts";
import { Suisei } from "../suisei.ts";
import type { PlatformProvider } from "../plugins/types.ts";

/**
 * HTTP API (spec §8.1).
 *
 * Two properties matter beyond the endpoints existing: the SSE stream must
 * deliver incremental events without the server trying to write a JSON body
 * on top of the open stream, and the static web app must be served.
 */
describe("api server", () => {
  const setup = async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    const checker = new CheckerService(graph, repos, registry);
    const api = new ApiServer({ graph, repos, checker });

    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      goals: [{ description: "g", checkerKind: "manual" }],
    });
    const { port } = await api.listen({ port: 0, host: "127.0.0.1" });
    return { db, api, graph, task, base: `http://127.0.0.1:${port}` };
  };

  it("serves the project and task list", async () => {
    const { api, base, db } = await setup();
    const projects = await fetch(`${base}/api/projects`).then((r) => r.json());
    expect(projects).toHaveLength(1);
    const tasks = await fetch(`${base}/api/tasks`).then((r) => r.json());
    expect(tasks).toHaveLength(1);
    await api.close();
    db.close();
  });

  it("serves the task graph", async () => {
    const { api, base, db, task } = await setup();
    const graph = await fetch(`${base}/api/tasks/${task.id}/graph`).then((r) => r.json());
    expect(graph.facts.length).toBeGreaterThan(0);
    expect(graph.goals).toHaveLength(1);
    await api.close();
    db.close();
  });

  it("returns 404 for an unknown task", async () => {
    const { api, base, db } = await setup();
    const response = await fetch(`${base}/api/tasks/nope`);
    expect(response.status).toBe(404);
    await api.close();
    db.close();
  });

  it("rejects an invalid task status", async () => {
    const { api, base, db, task } = await setup();
    const response = await fetch(`${base}/api/tasks/${task.id}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status: "bogus" }),
    });
    expect(response.status).toBe(400);
    await api.close();
    db.close();
  });

  it("streams graph events over SSE without corrupting the response", async () => {
    // The SSE handler takes over the response. If the router then tries to
    // write a JSON body on top of it, the server throws
    // ERR_HTTP_HEADERS_SENT and the stream dies.
    const { api, base, db, graph, task } = await setup();

    const response = await fetch(`${base}/api/tasks/${task.id}/events`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    // The connect preamble.
    const preamble = await reader.read();
    expect(decoder.decode(preamble.value)).toContain(": connected");

    // Mutate the graph; the event should arrive as a data frame.
    const fact = graph.addFact({
      taskId: task.id,
      content: "SSE 事实",
      path: "recon/test",
    })!;

    let buffer = "";
    const deadline = Date.now() + 5000;
    let received = false;
    while (Date.now() < deadline && !received) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      received = buffer.includes("fact_added") && buffer.includes(fact.id);
    }
    await reader.cancel();

    expect(received).toBe(true);
    await api.close();
    db.close();
  });

  it("supports project settings, assets, task creation, facts/possibilities, and cascade delete", async () => {
    const { db, api, base } = await setup();

    // Create project with description & settings
    const createProjRes = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "red-team-alpha",
        description: "Internal target assessment",
        settings: {
          scope: "10.0.0.0/24",
          defaultCheckerKind: "manual",
          defaultCriteria: "Valid proof of access",
          agentModel: "openai/gpt-5.4",
        },
      }),
    });
    expect(createProjRes.status).toBe(200);
    const createdProj = (await createProjRes.json()) as {
      id: string;
      title: string;
      description: string;
      settings: { scope?: string; agentModel?: string };
    };
    expect(createdProj.title).toBe("red-team-alpha");
    expect(createdProj.description).toBe("Internal target assessment");
    expect(createdProj.settings.scope).toBe("10.0.0.0/24");

    // Update project settings
    const patchProjRes = await fetch(`${base}/api/projects/${createdProj.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Updated scope",
        settings: { scope: "10.10.0.0/16", plannerModel: "openai/gpt-5.4-mini" },
      }),
    });
    expect(patchProjRes.status).toBe(200);
    const patchedProj = (await patchProjRes.json()) as {
      description: string;
      settings: { scope?: string; plannerModel?: string };
    };
    expect(patchedProj.description).toBe("Updated scope");
    expect(patchedProj.settings.scope).toBe("10.10.0.0/16");
    expect(patchedProj.settings.plannerModel).toBe("openai/gpt-5.4-mini");

    // Create & update project asset
    const assetRes = await fetch(`${base}/api/projects/${createdProj.id}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host", name: "10.10.1.5", state: "unknown" }),
    });
    expect(assetRes.status).toBe(200);
    const asset = (await assetRes.json()) as { id: string; state: string };

    const assetPatchRes = await fetch(`${base}/api/assets/${asset.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "alive" }),
    });
    expect(assetPatchRes.status).toBe(200);
    const updatedAsset = (await assetPatchRes.json()) as { state: string };
    expect(updatedAsset.state).toBe("alive");

    // Create task with origin + goals + initial assets
    const taskRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: createdProj.id,
        title: "Web enum",
        origin: "Start from 10.10.1.5:8080",
        goals: [{ description: "Find admin panel", checkerKind: "manual", criteria: "HTTP 200" }],
        assets: [{ kind: "url", name: "http://10.10.1.5:8080" }],
      }),
    });
    expect(taskRes.status).toBe(200);
    const newTask = (await taskRes.json()) as { id: string };

    // Add manual fact & declare possibility referencing it
    const factRes = await fetch(`${base}/api/tasks/${newTask.id}/facts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "Discovered /admin login endpoint",
        path: "recon/web",
        assetId: asset.id,
      }),
    });
    expect(factRes.status).toBe(200);
    const fact = (await factRes.json()) as { id: string; assetId: string | null };
    expect(fact.assetId).toBe(asset.id);

    const posRes = await fetch(`${base}/api/tasks/${newTask.id}/possibilities`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Test default credentials on /admin",
        from: [fact.id],
      }),
    });
    expect(posRes.status).toBe(200);

    // Cascade delete project cleanly without FK violations
    const delProjRes = await fetch(`${base}/api/projects/${createdProj.id}`, {
      method: "DELETE",
    });
    expect(delProjRes.status).toBe(200);

    const missingProjRes = await fetch(`${base}/api/projects/${createdProj.id}`);
    expect(missingProjRes.status).toBe(404);

    await api.close();
    db.close();
  });

  it("supports goal addition, update, manual verdict sealing, task delete, and settings", async () => {
    const { db, api, task, base } = await setup();

    // Add manual goal + patch checker config
    const addGoalRes = await fetch(`${base}/api/tasks/${task.id}/goals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Manual review goal",
        checkerKind: "programmatic",
        checkerName: "contains-secret",
        criteria: "placeholder",
      }),
    });
    expect(addGoalRes.status).toBe(200);
    const addedGoal = (await addGoalRes.json()) as { id: string; checkerKind: string };

    const patchGoalRes = await fetch(`${base}/api/tasks/${task.id}/goals/${addedGoal.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        checkerKind: "manual",
        checkerName: null,
        criteria: "Operator confirmation required",
      }),
    });
    expect(patchGoalRes.status).toBe(200);
    const patchedGoal = (await patchGoalRes.json()) as { checkerKind: string; criteria: string };
    expect(patchedGoal.checkerKind).toBe("manual");
    expect(patchedGoal.criteria).toBe("Operator confirmation required");

    // Submit manual verdict
    const verdictRes = await fetch(`${base}/api/tasks/${task.id}/goals/${addedGoal.id}/verdict`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passed: true, reason: "Verified in browser" }),
    });
    expect(verdictRes.status).toBe(200);
    const outcome = (await verdictRes.json()) as { passed: boolean; goal: { satisfied: boolean } };
    expect(outcome.passed).toBe(true);
    expect(outcome.goal.satisfied).toBe(true);

    // Check progress.log endpoint returns JSON cleanly
    const progressRes = await fetch(`${base}/api/tasks/${task.id}/progress`);
    expect(progressRes.status).toBe(200);
    const progress = (await progressRes.json()) as { content: string };
    expect(typeof progress.content).toBe("string");

    // Delete task
    const delTaskRes = await fetch(`${base}/api/tasks/${task.id}`, { method: "DELETE" });
    expect(delTaskRes.status).toBe(200);
    const getDeletedRes = await fetch(`${base}/api/tasks/${task.id}`);
    expect(getDeletedRes.status).toBe(404);

    // Read & update runtime settings
    const getSettingsRes = await fetch(`${base}/api/settings`);
    expect(getSettingsRes.status).toBe(200);
    const patchSettingsRes = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentModel: "anthropic/claude-sonnet-4-5",
        maxConcurrentSubagents: 6,
      }),
    });
    expect(patchSettingsRes.status).toBe(200);
    const updatedSettings = (await patchSettingsRes.json()) as {
      runtime: { agentModel: string; maxConcurrentSubagents: number };
    };
    expect(updatedSettings.runtime.agentModel).toBe("anthropic/claude-sonnet-4-5");
    expect(updatedSettings.runtime.maxConcurrentSubagents).toBe(6);

    await api.close();
    db.close();
  });

  it("supports project platform plugins, task sync, token redaction, container control, and checker", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-platform-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      log: () => undefined,
    });

    let startedCount = 0;
    let closedCount = 0;

    const mockProvider: PlatformProvider = {
      kind: "mock-tsec",
      label: "Mock TSec",
      description: "Mock container platform",
      checkerName: "mock-submit",
      supportsContainer: true,
      supportsHint: true,
      supportsTeamId: false,
      createPlugin: (cfg) => ({
        name: "mock-tsec",
        fetchTasks: async () => [
          {
            externalId: "chal_01",
            title: "chal_01",
            origin: `Origin from ${cfg.baseUrl}`,
            goals: [
              {
                description: "Submit chal_01 flag",
                checkerKind: "programmatic",
                checkerName: "mock-submit",
                criteria: "Accepted by mock platform",
              },
            ],
            assets: [],
          },
        ],
        discoverAssets: async () => ({
          assets: [],
          facts: [
            {
              content: "Challenge chal_01 metadata before container start",
              path: "challenge/chal_01",
              origin: "external",
            },
          ],
        }),
        submit: async (_task, candidate) => ({
          submitted: true,
          correct: candidate === `flag{${cfg.token}}`,
          message: candidate === `flag{${cfg.token}}` ? "correct" : "wrong",
        }),
        startContainer: async () => {
          startedCount += 1;
          return { addresses: ["10.99.0.1:8080"], status: "available" };
        },
        closeContainer: async () => {
          closedCount += 1;
          return { closed: true };
        },
        getHint: async () => "Check /robots.txt",
        getChallengeStatus: async (externalId) => ({
          externalId,
          containerStatus: startedCount > closedCount ? "available" : "stopped",
          addresses: startedCount > closedCount ? ["10.99.0.1:8080"] : [],
          flagCount: 1,
          correctFlagCount: 0,
          isCompleted: false,
        }),
        asChecker: () => ({
          name: "mock-submit",
          verify: async (ctx) => {
            const passed = ctx.result === `flag{${cfg.token}}`;
            return {
              passed,
              reason: passed ? "Platform accepted flag" : "Invalid flag",
            };
          },
        }),
      }),
    };

    app.registerPlatformProvider(mockProvider);
    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      const settingsRes = await fetch(`${base}/api/settings`);
      const settingsBody = (await settingsRes.json()) as {
        plugins: { providers: Array<{ kind: string; supportsContainer: boolean }> };
        checkers: { programmatic: string[] };
      };
      expect(settingsBody.plugins.providers.some((p) => p.kind === "mock-tsec")).toBe(true);
      expect(settingsBody.checkers.programmatic).toContain("mock-submit");

      // Create project with platform config and verify token redaction
      const projRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Platform Project",
          settings: {
            platform: {
              kind: "mock-tsec",
              baseUrl: "https://mock.local",
              token: "secret-tok",
            },
          },
        }),
      });
      expect(projRes.status).toBe(200);
      const proj = (await projRes.json()) as {
        id: string;
        settings: {
          platform?: { kind: string; baseUrl: string; token?: string; hasToken?: boolean };
        };
      };
      expect(proj.settings.platform?.hasToken).toBe(true);
      expect(proj.settings.platform?.token).toBeUndefined();

      // Patch platform without re-entering token -> preserved server-side
      const patchRes = await fetch(`${base}/api/projects/${proj.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: {
            platform: {
              kind: "mock-tsec",
              baseUrl: "https://mock-updated.local",
              token: "",
            },
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as typeof proj;
      expect(patched.settings.platform?.hasToken).toBe(true);
      expect(patched.settings.platform?.baseUrl).toBe("https://mock-updated.local");

      // Sync platform tasks (with empty initial assets; facts still persisted)
      const sync1 = (await fetch(`${base}/api/projects/${proj.id}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json())) as {
        fetched: number;
        created: number;
        factsAdded: number;
        taskIds: string[];
      };
      expect(sync1.fetched).toBe(1);
      expect(sync1.created).toBe(1);
      expect(sync1.factsAdded).toBe(1);

      const taskId = sync1.taskIds[0]!;

      // Second sync is idempotent on existing tasks & facts
      const sync2 = (await fetch(`${base}/api/projects/${proj.id}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json())) as { created: number; existing: number };
      expect(sync2.created).toBe(0);
      expect(sync2.existing).toBe(1);

      // Task detail exposes platform capabilities
      const taskDetail = (await fetch(`${base}/api/tasks/${taskId}`).then((r) => r.json())) as {
        goals: Array<{ id: string }>;
        platform: {
          kind: string;
          configured: boolean;
          supportsContainer: boolean;
          supportsHint: boolean;
        };
      };
      expect(taskDetail.platform.kind).toBe("mock-tsec");
      expect(taskDetail.platform.configured).toBe(true);
      expect(taskDetail.platform.supportsContainer).toBe(true);
      expect(taskDetail.platform.supportsHint).toBe(true);

      // Start container -> adds host Asset & external Fact
      const startRes = (await fetch(`${base}/api/tasks/${taskId}/platform/container`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      }).then((r) => r.json())) as {
        addresses: string[];
        containerStatus: string;
        assetsAdded: number;
      };
      expect(startRes.containerStatus).toBe("available");
      expect(startRes.addresses).toEqual(["10.99.0.1:8080"]);
      expect(startRes.assetsAdded).toBe(1);

      // Check container status & hint
      const statusRes = (await fetch(`${base}/api/tasks/${taskId}/platform/status`).then((r) =>
        r.json(),
      )) as { containerStatus: string };
      expect(statusRes.containerStatus).toBe("available");

      const hintRes = (await fetch(`${base}/api/tasks/${taskId}/platform/hint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }).then((r) => r.json())) as { hint: string };
      expect(hintRes.hint).toBe("Check /robots.txt");

      // Programmatic checker resolves project-bound token automatically!
      const goalId = taskDetail.goals[0]!.id;
      const checkRes = (await fetch(`${base}/api/tasks/${taskId}/goals/${goalId}/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result: "flag{secret-tok}" }),
      }).then((r) => r.json())) as { passed: boolean; goal: { satisfied: boolean } };
      expect(checkRes.passed).toBe(true);
      expect(checkRes.goal.satisfied).toBe(true);
      const finishedTask = (await fetch(`${base}/api/tasks/${taskId}`).then((r) => r.json())) as {
        task: { status: string };
      };
      expect(finishedTask.task.status).toBe("finished");

      // Close container
      const closeRes = (await fetch(`${base}/api/tasks/${taskId}/platform/container`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close" }),
      }).then((r) => r.json())) as { closed: boolean; containerStatus: string };
      expect(closeRes.closed).toBe(true);
      expect(closeRes.containerStatus).toBe("stopped");

      // Lightweight overview (`containers=0`) reflects stopped container without stale "available" status.
      const afterCloseOverview = (await fetch(
        `${base}/api/projects/${proj.id}/overview?containers=0`,
      ).then((r) => r.json())) as {
        stats: { activeContainers: number };
        containers: Array<{ taskId: string; containerStatus: string; addresses: string[] }>;
      };
      expect(afterCloseOverview.stats.activeContainers).toBe(0);
      expect(afterCloseOverview.containers.find((c) => c.taskId === taskId)?.containerStatus).toBe(
        "stopped",
      );
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("manages models, custom providers, and API keys without leaking secrets", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-models-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      log: () => undefined,
    });
    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      const catalogRes = await fetch(`${base}/api/models`);
      expect(catalogRes.status).toBe(200);
      const catalog = (await catalogRes.json()) as {
        models: Array<{ ref: string }>;
        providers: Array<{ id: string }>;
        apis: Array<{ id: string }>;
      };
      expect(catalog.models.length).toBeGreaterThan(0);
      expect(catalog.providers.some((p) => p.id === "openai")).toBe(true);
      expect(catalog.apis.some((a) => a.id === "openai-completions")).toBe(true);

      // Save custom provider + API key
      const secretKey = "sk-api-route-secret-4321";
      const saveRes = await fetch(`${base}/api/models/providers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "corp-gateway",
          name: "Corp Gateway",
          baseUrl: "https://gateway.corp.local/v1",
          api: "openai-completions",
          apiKey: secretKey,
          models: [{ id: "corp-gpt", reasoning: true }],
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedText = await saveRes.text();
      expect(savedText).not.toContain(secretKey);
      const savedPayload = JSON.parse(savedText) as {
        provider: { id: string; hasSavedKey: boolean; maskedKey?: string; hasAuth: boolean };
      };
      expect(savedPayload.provider.id).toBe("corp-gateway");
      expect(savedPayload.provider.hasSavedKey).toBe(true);
      expect(savedPayload.provider.hasAuth).toBe(true);
      expect(savedPayload.provider.maskedKey).toBe("sk-a••••4321");

      // Rotate API key via PUT /api/models/auth/:pid
      const rotatedKey = "sk-rotated-key-9999";
      const authPut = await fetch(`${base}/api/models/auth/corp-gateway`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: rotatedKey }),
      });
      expect(authPut.status).toBe(200);
      const authText = await authPut.text();
      expect(authText).not.toContain(rotatedKey);
      expect(JSON.parse(authText).provider.maskedKey).toBe("sk-r••••9999");

      // Assign role model via /api/settings
      const assignRes = await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plannerModel: "corp-gateway/corp-gpt" }),
      });
      expect(assignRes.status).toBe(200);
      const assigned = (await assignRes.json()) as { runtime: { plannerModel: string } };
      expect(assigned.runtime.plannerModel).toBe("corp-gateway/corp-gpt");

      // Test model failure cleanly reports clear diagnostic for unconfigured model
      const testBadRes = await fetch(`${base}/api/models/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "nonexistent/model-x" }),
      });
      expect(testBadRes.status).toBe(200);
      const testBad = (await testBadRes.json()) as { ok: boolean; error?: string };
      expect(testBad.ok).toBe(false);
      expect(testBad.error).toBeTruthy();

      // Clear key and delete custom provider
      const authDel = await fetch(`${base}/api/models/auth/corp-gateway`, { method: "DELETE" });
      expect(authDel.status).toBe(200);
      const delProv = await fetch(`${base}/api/models/providers/corp-gateway`, {
        method: "DELETE",
      });
      expect(delProv.status).toBe(200);
      const delJson = (await delProv.json()) as { deleted: boolean };
      expect(delJson.deleted).toBe(true);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports pending/running task statuses, crash recovery, project overview, and project SSE", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-overview-"));
    const dbPath = join(tempDir, "suisei.db");

    // Seed a task stuck in `running` before starting Suisei to verify crash recovery.
    {
      const seed = new Suisei({ databasePath: dbPath, dataRoot: tempDir, log: () => undefined });
      const seedProj = seed.graph.createProject("Recovery");
      const stale = seed.graph.createTask({
        projectId: seedProj.id,
        title: "Stale running task",
        origin: "seed",
        goals: [{ description: "g", checkerKind: "manual" }],
      });
      seed.graph.setTaskStatus(stale.id, "running");
      await seed.close();
    }

    const app = new Suisei({
      databasePath: dbPath,
      dataRoot: tempDir,
      log: () => undefined,
    });
    let containerStatusCalls = 0;
    const provider: PlatformProvider = {
      kind: "mock-overview",
      label: "Mock Overview Platform",
      checkerName: "mock-ov-submit",
      supportsContainer: true,
      supportsHint: false,
      createPlugin: (cfg) => ({
        name: "mock-overview",
        fetchTasks: async () => [
          {
            externalId: "chal_ov_1",
            title: "Synced Pending Challenge",
            origin: "Solve chal_ov_1",
            goals: [
              {
                description: "Submit flag",
                checkerKind: "programmatic",
                checkerName: "mock-ov-submit",
              },
            ],
            assets: [],
          },
        ],
        submit: async (_task, candidate) => ({
          submitted: true,
          correct: candidate === `flag{${cfg.token}}`,
        }),
        getChallengeStatus: async (externalId) => {
          containerStatusCalls += 1;
          return {
            externalId,
            containerStatus: "available",
            addresses: ["10.77.0.2:9000"],
            flagCount: 1,
            correctFlagCount: 0,
            isCompleted: false,
          };
        },
        asChecker: () => ({
          name: "mock-ov-submit",
          verify: async () => ({ passed: false, reason: "nope" }),
        }),
      }),
    };
    app.registerPlatformProvider(provider);

    // Check stale running task recovered on startup.
    const recoveredTasks = app.graph.listTasks();
    const staleRecovered = recoveredTasks.find((t) => t.title === "Stale running task");
    expect(staleRecovered?.status).toBe("active");

    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      // Create project with platform config and sync one pending challenge.
      const projRes = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Overview Project",
          description: "Project view smoke test",
          settings: {
            scope: "10.77.0.0/24",
            platform: {
              kind: "mock-overview",
              baseUrl: "https://platform.test",
              token: "super-secret-ov-tok",
            },
          },
        }),
      });
      const proj = (await projRes.json()) as { id: string };

      const syncRes = await fetch(`${base}/api/projects/${proj.id}/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(syncRes.status).toBe(200);
      const synced = (await syncRes.json()) as { taskIds: string[] };
      const syncedTaskId = synced.taskIds[0]!;
      const syncedTask = await fetch(`${base}/api/tasks/${syncedTaskId}`).then(
        (r) => r.json() as Promise<{ task: { status: string } }>,
      );
      expect(syncedTask.task.status).toBe("pending");

      // Create another task manually (defaults to pending) and test rejecting manual `running` status.
      const manualTaskRes = await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "Manual Queued Task",
          goals: [{ description: "Verify root" }],
        }),
      });
      expect(manualTaskRes.status).toBe(200);
      const manualTask = (await manualTaskRes.json()) as { id: string; status: string };
      expect(manualTask.status).toBe("pending");

      const bogusRunningRes = await fetch(`${base}/api/tasks/${manualTask.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "running" }),
      });
      expect(bogusRunningRes.status).toBe(400);

      // Write a ProgressLog entry for the synced task and add a Fact to verify activity timeline.
      new ProgressLog(app.workspaces.taskRoot(syncedTaskId)).append({
        phase: "recon/http",
        goal: "Inspect login endpoints",
        next: "Test default credentials",
      });
      app.graph.addFact({
        taskId: syncedTaskId,
        content: "Discovered /api/login on 10.77.0.2:9000",
        path: "recon/http",
        origin: "agent",
      });

      // Open project-wide SSE stream and verify events arrive.
      const sseRes = await fetch(`${base}/api/projects/${proj.id}/events`);
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const preamble = await sseReader.read();
      expect(decoder.decode(preamble.value)).toContain(": connected");

      await fetch(`${base}/api/tasks/${manualTask.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "active" }),
      });
      const sseChunk = await sseReader.read();
      const frame = decoder.decode(sseChunk.value);
      expect(frame).toContain('"type":"task_status"');
      expect(frame).toContain('"status":"active"');
      await sseReader.cancel();

      // Fetch full Project Overview (including remote container polling)
      const overviewRes = await fetch(`${base}/api/projects/${proj.id}/overview`);
      expect(overviewRes.status).toBe(200);
      const rawOverviewText = await overviewRes.text();
      expect(rawOverviewText).not.toContain("super-secret-ov-tok");
      const overview = JSON.parse(rawOverviewText) as {
        project: { settings: { platform?: { hasToken?: boolean; token?: string } } };
        platform: { kind: string; configured: boolean; supportsContainer: boolean } | null;
        stats: {
          totalTasks: number;
          byStatus: Record<string, number>;
          activeContainers: number;
          totalGoals: number;
        };
        tasks: Array<{
          task: { id: string; status: string };
          latestProgress: { phase: string; goal: string; next?: string } | null;
          factCount: number;
        }>;
        containers: Array<{
          externalId: string;
          containerStatus: string;
          addresses: string[];
        }>;
        recentActivity: Array<{ kind: string; summary: string; taskId: string | null }>;
      };

      expect(overview.project.settings.platform?.hasToken).toBe(true);
      expect(overview.platform?.supportsContainer).toBe(true);
      expect(overview.stats.totalTasks).toBe(2);
      expect(overview.stats.byStatus["pending"]).toBe(1);
      expect(overview.stats.byStatus["active"]).toBe(1);
      expect(overview.stats.activeContainers).toBe(1);
      expect(overview.containers).toHaveLength(1);
      expect(overview.containers[0]?.addresses).toEqual(["10.77.0.2:9000"]);
      const syncedSummary = overview.tasks.find((item) => item.task.id === syncedTaskId);
      expect(syncedSummary?.latestProgress?.phase).toBe("recon/http");
      expect(syncedSummary?.latestProgress?.goal).toBe("Inspect login endpoints");
      expect(overview.recentActivity.some((item) => item.kind === "fact")).toBe(true);
      expect(overview.recentActivity.some((item) => item.kind === "progress")).toBe(true);
      expect(containerStatusCalls).toBe(1);

      // Lightweight overview with `?containers=0` must NOT invoke remote container status polling.
      const lightOverviewRes = await fetch(`${base}/api/projects/${proj.id}/overview?containers=0`);
      expect(lightOverviewRes.status).toBe(200);
      expect(containerStatusCalls).toBe(1);

      // Live run transition: pending -> running -> active with runInfo exposed in overview & /tasks/:tid
      let releaseRun!: () => void;
      const runGate = new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      app.taskRunner.run = async (tid, opts) => {
        opts?.onRound?.(1);
        opts?.onPhase?.("dispatching", 1, "Testing live phase");
        await runGate;
        return {
          taskId: tid,
          rounds: 1,
          completed: false,
          factsAdded: 2,
          possibilitiesDeclared: 1,
          goalsSatisfied: [],
        };
      };

      const runRes = await fetch(`${base}/api/tasks/${syncedTaskId}/run`, { method: "POST" });
      expect(runRes.status).toBe(200);
      expect(app.graph.getTask(syncedTaskId)?.status).toBe("running");

      const runningOverview = (await fetch(
        `${base}/api/projects/${proj.id}/overview?containers=0`,
      ).then((r) => r.json())) as {
        stats: { runningCount: number; byStatus: Record<string, number> };
        tasks: Array<{
          task: { id: string; status: string };
          running: boolean;
          runInfo: { round: number; phase: string; lastMessage?: string } | null;
        }>;
      };
      expect(runningOverview.stats.runningCount).toBe(1);
      expect(runningOverview.stats.byStatus["running"]).toBe(1);
      const liveTask = runningOverview.tasks.find((t) => t.task.id === syncedTaskId);
      expect(liveTask?.running).toBe(true);
      expect(liveTask?.runInfo?.round).toBe(1);
      expect(liveTask?.runInfo?.phase).toBe("dispatching");

      // Changing status of a running task to anything other than `stopped` is blocked (409).
      const conflictStatus = await fetch(`${base}/api/tasks/${syncedTaskId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "pending" }),
      });
      expect(conflictStatus.status).toBe(409);

      releaseRun();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(app.graph.getTask(syncedTaskId)?.status).toBe("active");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes task agents list, derivation lineage, full transcripts, and finished status", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-agents-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      log: () => undefined,
    });
    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      const project = app.graph.createProject("AgentTrace");
      const task = app.graph.createTask({
        projectId: project.id,
        title: "Trace Subagents",
        origin: "root",
        goals: [{ description: "Verify flag", checkerKind: "manual" }],
      });

      const originFact = app.graph.listFacts(task.id)[0]!;
      const rootPoss = app.graph.declarePossibility({
        taskId: task.id,
        description: "Enumerate admin endpoint",
        from: [originFact.id],
        path: "recon/admin",
        creator: "main-agent",
      });
      const discoveredFact = app.graph.addFact({
        taskId: task.id,
        content: "Discovered /admin/export endpoint",
        path: "recon/admin",
        discoveredBy: "agent_child_a",
      })!;
      const childPoss = app.graph.declarePossibility({
        taskId: task.id,
        description: "Test /admin/export parameter injection",
        from: [discoveredFact.id],
        path: "exploit/admin",
        creator: "agent_child_a",
      });

      app.repos.agentRuns.create({
        id: "planner_r1",
        taskId: task.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-15T00:00:00.000Z",
        finishedAt: "2026-11-15T00:00:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [rootPoss.id],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 1000,
            blocks: [
              { type: "thinking", thinking: "Prioritize /admin enumeration first" },
              { type: "text", text: '{"declare":[],"dispatch":["' + rootPoss.id + '"]}' },
            ],
            usage: { input: 100, output: 40, totalTokens: 140 },
          },
        ],
      });

      app.repos.agentRuns.create({
        id: "agent_child_a",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: "planner_r1",
        possibilityId: rootPoss.id,
        possibilityDescription: rootPoss.description,
        possibilityPath: rootPoss.path,
        derivedFromCreator: "main-agent",
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-15T00:00:06.000Z",
        finishedAt: "2026-11-15T00:00:18.000Z",
        factIds: [discoveredFact.id],
        spawnedPossibilityIds: [childPoss.id],
        claimedGoalIds: [],
        messages: [
          {
            role: "user",
            timestamp: 2000,
            blocks: [{ type: "text", text: "Explore admin endpoint" }],
          },
          {
            role: "assistant",
            timestamp: 2500,
            blocks: [
              { type: "thinking", thinking: "Run curl to inspect /admin" },
              {
                type: "toolCall",
                id: "call_1",
                name: "bash",
                arguments: { command: "curl -s http://target/admin" },
              },
            ],
            usage: { input: 200, output: 80, totalTokens: 280 },
          },
          {
            role: "toolResult",
            timestamp: 2600,
            toolCallId: "call_1",
            toolName: "bash",
            isError: false,
            durationMs: 120,
            blocks: [{ type: "text", text: "HTTP/1.1 200 OK\n/admin/export" }],
          },
        ],
      });

      app.repos.agentRuns.create({
        id: "agent_child_b",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: "agent_child_a",
        possibilityId: childPoss.id,
        possibilityDescription: childPoss.description,
        possibilityPath: childPoss.path,
        derivedFromCreator: "agent_child_a",
        round: 2,
        model: "openai/gpt-5",
        status: "running",
        startedAt: "2026-11-15T00:00:20.000Z",
        finishedAt: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });

      // List summary endpoint
      const listRes = (await fetch(`${base}/api/tasks/${task.id}/agents`).then((r) =>
        r.json(),
      )) as {
        agents: Array<{
          id: string;
          parentAgentId: string | null;
          thinkingCount: number;
          toolCallCount: number;
          totalTokens: number;
        }>;
      };
      expect(listRes.agents).toHaveLength(3);
      const summaryA = listRes.agents.find((a) => a.id === "agent_child_a");
      expect(summaryA?.parentAgentId).toBe("planner_r1");
      expect(summaryA?.thinkingCount).toBe(1);
      expect(summaryA?.toolCallCount).toBe(1);
      expect(summaryA?.totalTokens).toBe(280);

      // Detail endpoint returns parent, children, possibility, facts, and transcript
      const detailRes = (await fetch(`${base}/api/tasks/${task.id}/agents/agent_child_a`).then(
        (r) => r.json(),
      )) as {
        agent: { id: string; messages: Array<{ role: string; blocks: unknown[] }> };
        parentAgent: { id: string } | null;
        childAgents: Array<{ id: string }>;
        possibility: { id: string } | null;
        producedFacts: Array<{ id: string }>;
        spawnedPossibilities: Array<{ id: string }>;
      };
      expect(detailRes.agent.id).toBe("agent_child_a");
      expect(detailRes.parentAgent?.id).toBe("planner_r1");
      expect(detailRes.childAgents.map((c) => c.id)).toEqual(["agent_child_b"]);
      expect(detailRes.possibility?.id).toBe(rootPoss.id);
      expect(detailRes.producedFacts.map((f) => f.id)).toEqual([discoveredFact.id]);
      expect(detailRes.spawnedPossibilities.map((p) => p.id)).toEqual([childPoss.id]);
      expect(detailRes.agent.messages).toHaveLength(3);

      // Status PATCH accepts `finished`
      const patchRes = await fetch(`${base}/api/tasks/${task.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "finished" }),
      });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { status: string }).status).toBe("finished");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("manages scheduler queue endpoints, validation, task meta, and SSE updates", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-sched-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const proj = (await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Sched Project",
          settings: { platform: { kind: "none", maxContainers: 2 } },
        }),
      }).then((r) => r.json())) as { id: string };

      const tRemote = (await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "remote-task",
          meta: { requiresContainer: true, difficulty: "easy", solveCount: 10 },
          goals: [{ description: "goal-r" }],
        }),
      }).then((r) => r.json())) as { id: string; meta?: { requiresContainer?: boolean } };
      expect(tRemote.meta?.requiresContainer).toBe(true);

      const tLocal = (await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "local-task",
          goals: [{ description: "goal-l" }],
        }),
      }).then((r) => r.json())) as { id: string };

      // Pause auto-scheduler before enqueueing so queued items stay inspectable & reorderable.
      const cfgPause = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoScheduleEnabled: false,
          platformMaxContainers: 4,
          maxConcurrentTasks: 3,
          maxConcurrentRemoteTasks: 2,
          maxConcurrentLocalTasks: 2,
        }),
      });
      expect(cfgPause.status).toBe(200);

      // Invalid cross-field limits return 400.
      const badCfg = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          maxConcurrentRemoteTasks: 5,
        }),
      });
      expect(badCfg.status).toBe(400);

      const badCfg2 = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          maxConcurrentLocalTasks: 4,
        }),
      });
      expect(badCfg2.status).toBe(400);

      // Subscribe SSE to verify `scheduler_updated` events propagate.
      const sseRes = await fetch(`${base}/api/projects/${proj.id}/events`);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      await reader.read(); // : connected

      const enqRes = (await fetch(`${base}/api/scheduler/queue/enqueue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskIds: [tRemote.id, tLocal.id] }),
      }).then((r) => r.json())) as {
        added: Array<{ taskId: string }>;
        state: { queuedCount: number; queue: Array<{ taskId: string; requiresRemote: boolean }> };
      };
      expect(enqRes.added).toHaveLength(2);
      expect(enqRes.state.queuedCount).toBe(2);
      expect(enqRes.state.queue[0]?.requiresRemote).toBe(true);
      expect(enqRes.state.queue[1]?.requiresRemote).toBe(false);

      const sseFrame = decoder.decode((await reader.read()).value);
      expect(sseFrame).toContain('"type":"scheduler_updated"');
      await reader.cancel();

      // Reorder queue.
      const reorderRes = (await fetch(`${base}/api/scheduler/queue/reorder`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderedTaskIds: [tLocal.id, tRemote.id], projectId: proj.id }),
      }).then((r) => r.json())) as {
        state: { queue: Array<{ taskId: string; position: number }> };
      };
      expect(reorderRes.state.queue.map((q) => q.taskId)).toEqual([tLocal.id, tRemote.id]);

      // Overview exposes queuePosition, queueStatus, and requiresRemote.
      const overview = (await fetch(`${base}/api/projects/${proj.id}/overview?containers=0`).then(
        (r) => r.json(),
      )) as {
        tasks: Array<{
          task: { id: string };
          queuePosition: number | null;
          queueStatus: string | null;
          requiresRemote: boolean;
        }>;
      };
      const localSummary = overview.tasks.find((t) => t.task.id === tLocal.id);
      expect(localSummary?.queueStatus).toBe("queued");
      expect(localSummary?.queuePosition).toBe(0);
      expect(localSummary?.requiresRemote).toBe(false);

      // Update task meta flips requiresRemote.
      await fetch(`${base}/api/tasks/${tLocal.id}/meta`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requiresContainer: true }),
      });
      const schedAfterMeta = (await fetch(`${base}/api/scheduler`).then((r) => r.json())) as {
        queue: Array<{ taskId: string; requiresRemote: boolean }>;
      };
      expect(schedAfterMeta.queue.find((q) => q.taskId === tLocal.id)?.requiresRemote).toBe(true);

      // Remove one & clear remaining.
      const remRes = (await fetch(`${base}/api/scheduler/queue/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskIds: [tLocal.id] }),
      }).then((r) => r.json())) as { removedCount: number; state: { queuedCount: number } };
      expect(remRes.removedCount).toBe(1);
      expect(remRes.state.queuedCount).toBe(1);

      const clrRes = (await fetch(`${base}/api/scheduler/queue/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: proj.id }),
      }).then((r) => r.json())) as { removedCount: number; state: { queuedCount: number } };
      expect(clrRes.removedCount).toBe(1);
      expect(clrRes.state.queuedCount).toBe(0);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
