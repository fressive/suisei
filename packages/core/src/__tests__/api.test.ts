import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { ApiServer } from "../api/server.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { LlmJudgeChecker } from "../checker/llm-judge.ts";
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

    // Create & update project asset (including product/version/banner metadata preservation)
    const assetRes = await fetch(`${base}/api/projects/${createdProj.id}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "host",
        name: "10.10.1.5",
        state: "unknown",
        product: "nginx",
        version: "1.24.0",
        banner: "<title>Welcome to nginx!</title>",
        meta: { unique_code: "c-01" },
      }),
    });
    expect(assetRes.status).toBe(200);
    const asset = (await assetRes.json()) as {
      id: string;
      state: string;
      meta: Record<string, unknown>;
    };
    expect(asset.meta).toMatchObject({
      unique_code: "c-01",
      product: "nginx",
      version: "1.24.0",
      banner: "Welcome to nginx!",
    });

    const badBannerPatch = await fetch(`${base}/api/assets/${asset.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ banner: 123 }),
    });
    expect(badBannerPatch.status).toBe(400);

    const assetPatchRes = await fetch(`${base}/api/assets/${asset.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "alive", product: "OpenResty", version: null, banner: null }),
    });
    expect(assetPatchRes.status).toBe(200);
    const updatedAsset = (await assetPatchRes.json()) as {
      state: string;
      meta: Record<string, unknown>;
    };
    expect(updatedAsset.state).toBe("alive");
    expect(updatedAsset.meta).toEqual({
      unique_code: "c-01",
      product: "OpenResty",
    });

    // Reject invalid asset banner in POST /api/tasks before creating a task
    const badTaskAssetRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: createdProj.id,
        title: "Invalid banner task",
        goals: [{ description: "Find admin panel", checkerKind: "manual" }],
        assets: [{ kind: "url", name: "http://10.10.1.5:9000", banner: 42 }],
      }),
    });
    expect(badTaskAssetRes.status).toBe(400);

    // Create task with origin + goals + initial assets
    const taskRes = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: createdProj.id,
        title: "Web enum",
        origin: "Start from 10.10.1.5:8080",
        goals: [{ description: "Find admin panel", checkerKind: "manual", criteria: "HTTP 200" }],
        assets: [
          {
            kind: "url",
            name: "http://10.10.1.5:8080",
            product: "Flask",
            version: "3.0",
            banner: "Flask Demo App",
          },
        ],
      }),
    });
    expect(taskRes.status).toBe(200);
    const newTask = (await taskRes.json()) as { id: string };
    const projectAssets = (await (
      await fetch(`${base}/api/projects/${createdProj.id}/assets`)
    ).json()) as Array<{
      name: string;
      meta: Record<string, unknown>;
    }>;
    expect(projectAssets.find((a) => a.name === "http://10.10.1.5:8080")?.meta).toMatchObject({
      product: "Flask",
      version: "3.0",
      banner: "Flask Demo App",
    });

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
    app.updateRuntimeSettings({ factDedupEnabled: false });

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

      // Single-task container asset is NOT a project asset and is invisible to sibling tasks.
      const projAssetsAfterContainer = (await fetch(`${base}/api/projects/${proj.id}/assets`).then(
        (r) => r.json(),
      )) as Array<{ id: string }>;
      expect(projAssetsAfterContainer).toHaveLength(0);

      const ownTaskGraph = (await fetch(`${base}/api/tasks/${taskId}/graph`).then((r) =>
        r.json(),
      )) as { assets: Array<{ name: string; taskId: string | null }> };
      expect(ownTaskGraph.assets).toHaveLength(1);
      expect(ownTaskGraph.assets[0]?.name).toBe("10.99.0.1:8080");
      expect(ownTaskGraph.assets[0]?.taskId).toBe(taskId);

      const siblingTask = (await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "sibling-task",
          origin: "Sibling origin",
        }),
      }).then((r) => r.json())) as { id: string };
      const siblingGraph = (await fetch(`${base}/api/tasks/${siblingTask.id}/graph`).then((r) =>
        r.json(),
      )) as { assets: Array<{ name: string }> };
      expect(siblingGraph.assets).toHaveLength(0);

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
      // Marking finished via checker pass automatically force-closes the remote container.
      expect(closedCount).toBe(1);

      // Lightweight overview (`containers=0`) reflects stopped container immediately after finished.
      const afterFinishOverview = (await fetch(
        `${base}/api/projects/${proj.id}/overview?containers=0`,
      ).then((r) => r.json())) as {
        stats: { activeContainers: number };
        containers: Array<{ taskId: string; containerStatus: string; addresses: string[] }>;
      };
      expect(afterFinishOverview.stats.activeContainers).toBe(0);
      expect(afterFinishOverview.containers.find((c) => c.taskId === taskId)?.containerStatus).toBe(
        "stopped",
      );

      // Manual container close endpoint remains idempotent afterwards.
      const closeRes = (await fetch(`${base}/api/tasks/${taskId}/platform/container`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close" }),
      }).then((r) => r.json())) as { closed: boolean; containerStatus: string };
      expect(closeRes.closed).toBe(true);
      expect(closeRes.containerStatus).toBe("stopped");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("force-closes remote environment on finished status even when pre-check reports stopped/none", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-force-close-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    const closedExternalIds: string[] = [];
    const provider: PlatformProvider = {
      kind: "force-mock",
      label: "Force Mock",
      supportsContainer: true,
      createPlugin: () => ({
        kind: "force-mock",
        fetchTasks: async () => [],
        getChallengeStatus: async (externalId) => ({
          externalId,
          // Even if cached/remote status claims "none", marking finished must still force-close.
          containerStatus: "none",
          addresses: [],
        }),
        closeContainer: async (externalId) => {
          closedExternalIds.push(externalId);
          return { closed: true };
        },
      }),
    };
    app.registerPlatformProvider(provider);

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const proj = app.graph.createProject("Force Close Project", {
        settings: {
          platform: { kind: "force-mock", baseUrl: "https://mock.local", token: "tok" },
        },
      });
      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-api-finish",
        origin: "chal-1",
        externalId: "ext_1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-direct-finish",
        origin: "chal-2",
        externalId: "ext_2",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });

      const a1 = app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.0.0.1:8080",
        state: "alive",
        meta: { unique_code: "ext_1", container_status: "available" },
      });

      const patchRes = await fetch(`${base}/api/tasks/${t1.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "finished" }),
      });
      expect(patchRes.status).toBe(200);
      expect(closedExternalIds).toEqual(["ext_1"]);
      expect(app.graph.getAsset(a1.id)?.meta["container_status"]).toBe("stopped");

      // Direct graph status change to finished also triggers forced container closure.
      app.graph.setTaskStatus(t2.id, "finished");
      await app.closeTaskContainer(t2.id, { force: true });
      expect(closedExternalIds).toEqual(["ext_1", "ext_2"]);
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
    app.updateRuntimeSettings({ factDedupEnabled: false });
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
        body: JSON.stringify({
          agentModel: "corp-gateway/corp-gpt",
          plannerModel: "corp-gateway/corp-gpt",
        }),
      });
      expect(assignRes.status).toBe(200);
      const assigned = (await assignRes.json()) as {
        runtime: { agentModel: string; plannerModel: string };
      };
      expect(assigned.runtime.plannerModel).toBe("corp-gateway/corp-gpt");

      // Export enabled model configuration as Base64 (default) plus ?format=json & ?includeSecrets=0&download=1
      const exportB64Res = await fetch(`${base}/api/models/export`);
      expect(exportB64Res.status).toBe(200);
      const exportB64Json = (await exportB64Res.json()) as {
        format: string;
        encoding: string;
        includeSecrets: boolean;
        base64: string;
      };
      expect(exportB64Json.format).toBe("suisei-model-config/v1");
      expect(exportB64Json.encoding).toBe("base64");
      expect(exportB64Json.includeSecrets).toBe(true);
      const exportRaw = JSON.parse(
        Buffer.from(exportB64Json.base64, "base64").toString("utf8"),
      ) as {
        format: string;
        includeSecrets: boolean;
        providers: Array<{
          id: string;
          apiKey?: string;
          baseUrl?: string;
          models: Array<{ id: string; thinking: boolean; vision: boolean }>;
        }>;
        roles: {
          agent: { effectiveModelRef: string; apiKey?: string; thinking: boolean };
          planner: { effectiveModelRef: string; apiKey?: string; baseUrl?: string };
        };
      };
      expect(exportRaw.format).toBe("suisei-model-config/v1");
      expect(exportRaw.includeSecrets).toBe(true);
      const corpProvider = exportRaw.providers.find((p) => p.id === "corp-gateway");
      expect(corpProvider?.apiKey).toBe(rotatedKey);
      expect(corpProvider?.baseUrl).toBe("https://gateway.corp.local/v1");
      expect(corpProvider?.models.find((m) => m.id === "corp-gpt")?.thinking).toBe(true);
      expect(exportRaw.roles.agent.effectiveModelRef).toBe("corp-gateway/corp-gpt");
      expect(exportRaw.roles.planner.effectiveModelRef).toBe("corp-gateway/corp-gpt");
      expect(exportRaw.roles.planner.apiKey).toBe(rotatedKey);
      expect(exportRaw.roles.planner.baseUrl).toBe("https://gateway.corp.local/v1");

      const exportMaskedRes = await fetch(`${base}/api/models/export?includeSecrets=0&download=1`);
      expect(exportMaskedRes.status).toBe(200);
      expect(exportMaskedRes.headers.get("content-disposition")).toMatch(
        /^attachment; filename="suisei-models-\d{4}-\d{2}-\d{2}\.b64\.txt"$/,
      );
      expect(exportMaskedRes.headers.get("cache-control")).toBe("no-store");
      const exportMaskedB64 = (await exportMaskedRes.text()).trim();
      const exportMaskedText = Buffer.from(exportMaskedB64, "base64").toString("utf8");
      expect(exportMaskedText).not.toContain(rotatedKey);
      const exportMasked = JSON.parse(exportMaskedText) as {
        includeSecrets: boolean;
        roles: { planner: { apiKey?: string } };
      };
      expect(exportMasked.includeSecrets).toBe(false);
      expect(exportMasked.roles.planner.apiKey).toBe("sk-r••••9999");

      const exportJsonCompat = await fetch(`${base}/api/models/export?format=json`);
      expect(exportJsonCompat.status).toBe(200);
      expect(((await exportJsonCompat.json()) as { format: string }).format).toBe(
        "suisei-model-config/v1",
      );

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

      // Re-import the exported Base64 model configuration via POST /api/models/import
      const importRes = await fetch(`${base}/api/models/import`, {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: exportB64Json.base64,
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        importedProviders: string[];
        updatedCredentials: string[];
        skippedMaskedKeys: string[];
        runtime: { agentModel: string; plannerModel: string };
      };
      expect(importJson.importedProviders).toContain("corp-gateway");
      expect(importJson.updatedCredentials).toContain("corp-gateway");
      expect(importJson.runtime.agentModel).toBe("corp-gateway/corp-gpt");
      expect(importJson.runtime.plannerModel).toBe("corp-gateway/corp-gpt");

      const reExportAfterImport = (await (
        await fetch(`${base}/api/models/export?format=json`)
      ).json()) as {
        providers: Array<{ id: string; apiKey?: string; baseUrl?: string }>;
      };
      expect(reExportAfterImport.providers.find((p) => p.id === "corp-gateway")).toMatchObject({
        apiKey: rotatedKey,
        baseUrl: "https://gateway.corp.local/v1",
      });

      // Reject invalid Base64 and wrong model import format
      const badModelB64 = await fetch(`${base}/api/models/import`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "%%%not-valid-base64%%%",
      });
      expect(badModelB64.status).toBe(400);

      const badModelImport = await fetch(`${base}/api/models/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "suisei-concurrency-config/v1" }),
      });
      expect(badModelImport.status).toBe(400);

      // Concurrency config Base64 export & import round-trip
      const updateConcRes = await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          maxConcurrentSubagents: 12,
          maxConcurrentPerTask: 5,
          maxConcurrentPerProvider: 4,
          timeoutMs: 600_000,
          maxSubagents: 15,
          maxDispatchPerRound: 4,
          dynamicSubagentBudget: false,
          autoScheduleEnabled: false,
          requeueOnMaxSubagents: true,
          schedulePolicy: "difficulty_asc",
          platformMaxContainers: 6,
          maxConcurrentTasks: 5,
          maxConcurrentRemoteTasks: 3,
          maxConcurrentLocalTasks: 2,
        }),
      });
      expect(updateConcRes.status).toBe(200);

      const exportConcB64Res = await fetch(`${base}/api/settings/concurrency/export`);
      expect(exportConcB64Res.status).toBe(200);
      const exportConcB64Json = (await exportConcB64Res.json()) as {
        format: string;
        encoding: string;
        base64: string;
      };
      expect(exportConcB64Json.format).toBe("suisei-concurrency-config/v1");
      expect(exportConcB64Json.encoding).toBe("base64");

      const exportConcRes = await fetch(`${base}/api/settings/concurrency/export?download=1`);
      expect(exportConcRes.status).toBe(200);
      expect(exportConcRes.headers.get("content-disposition")).toMatch(
        /^attachment; filename="suisei-concurrency-\d{4}-\d{2}-\d{2}\.b64\.txt"$/,
      );
      expect(exportConcRes.headers.get("cache-control")).toBe("no-store");
      const downloadedConcB64 = (await exportConcRes.text()).trim();
      const exportedConc = JSON.parse(
        Buffer.from(downloadedConcB64, "base64").toString("utf8"),
      ) as {
        format: string;
        concurrency: Record<string, unknown>;
      };
      expect(exportedConc.format).toBe("suisei-concurrency-config/v1");
      expect(exportedConc.concurrency).toMatchObject({
        maxConcurrentSubagents: 12,
        maxConcurrentPerTask: 5,
        maxConcurrentPerProvider: 4,
        timeoutMs: 600_000,
        maxSubagents: 15,
        maxDispatchPerRound: 4,
        softTimeBudgetMinutes: 15,
        hardTimeBudgetMinutes: 0,
        softCostBudgetUsd: 0,
        hardCostBudgetUsd: 0,
        softTokenBudgetM: 0,
        hardTokenBudgetM: 0,
        possibilitySelectionMode: "llm",
        dynamicSubagentBudget: false,
        autoScheduleEnabled: false,
        requeueOnMaxSubagents: true,
        schedulePolicy: "difficulty_asc",
        restingAfterRounds: 0,
        platformMaxContainers: 6,
        maxConcurrentTasks: 5,
        maxConcurrentRemoteTasks: 3,
        maxConcurrentLocalTasks: 2,
        autoHintAfterMinutes: 0,
        autoHintAfterRounds: 0,
        autoHintAfterTokensM: 0,
        sandboxBackend: "local",
        sandboxDockerImage: "suisei-sandbox:latest",
        sandboxDockerNetwork: "",
        sandboxDockerMemory: "2g",
        sandboxDockerCpus: 2,
        sandboxDockerPidsLimit: 256,
      });

      // Change settings & verify raw Base64 import restores exported concurrency without touching model assignments
      await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrentSubagents: 3, maxConcurrentTasks: 1, maxConcurrentRemoteTasks: 1, maxConcurrentLocalTasks: 1 }),
      });
      const importConcRes = await fetch(`${base}/api/settings/concurrency/import`, {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: downloadedConcB64,
      });
      expect(importConcRes.status).toBe(200);
      const importConcJson = (await importConcRes.json()) as {
        importedKeys: string[];
        runtime: { maxConcurrentSubagents: number; agentModel: string; maxConcurrentRemoteTasks: number };
      };
      expect(importConcJson.importedKeys).toHaveLength(31);
      expect(importConcJson.runtime.maxConcurrentSubagents).toBe(12);
      expect(importConcJson.runtime.maxConcurrentRemoteTasks).toBe(3);
      expect(importConcJson.runtime.agentModel).toBe("corp-gateway/corp-gpt");

      // Also verify non-concurrency key injection inside Base64 payload is ignored by whitelist
      const poisonedB64 = Buffer.from(
        JSON.stringify({
          ...exportedConc,
          concurrency: { ...exportedConc.concurrency, agentModel: "should-not-overwrite" },
        }),
        "utf8",
      ).toString("base64");
      const poisonedRes = await fetch(`${base}/api/settings/concurrency/import`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: poisonedB64,
      });
      expect(poisonedRes.status).toBe(200);
      expect(
        ((await poisonedRes.json()) as { runtime: { agentModel: string } }).runtime.agentModel,
      ).toBe("corp-gateway/corp-gpt");

      // Invalid cross-field concurrency import returns 400
      const invalidConcImport = await fetch(`${base}/api/settings/concurrency/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          base64: Buffer.from(
            JSON.stringify({
              format: "suisei-concurrency-config/v1",
              concurrency: { platformMaxContainers: 2, maxConcurrentRemoteTasks: 5 },
            }),
            "utf8",
          ).toString("base64"),
        }),
      });
      expect(invalidConcImport.status).toBe(400);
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

      const listTasksRes = await fetch(`${base}/api/projects/${proj.id}/tasks`).then(
        (r) => r.json() as Promise<Array<{ id: string; createdAt: string; lastActivityAt?: string }>>,
      );
      const syncedTaskSummary = listTasksRes.find((t) => t.id === syncedTaskId);
      expect(syncedTaskSummary?.lastActivityAt).toBeTruthy();
      expect(syncedTaskSummary!.lastActivityAt! >= syncedTaskSummary!.createdAt).toBe(true);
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
    app.updateRuntimeSettings({ factDedupEnabled: false });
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

  it("exposes project and task token usage endpoints broken down by model (I/O/Cached) including judge runs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-tokens-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: tempDir,
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const project = app.graph.createProject("Token Audit");
      const task1 = app.graph.createTask({
        projectId: project.id,
        title: "Task One",
        origin: "ctf",
        goals: [{ description: "Find flag 1", checkerKind: "llm", criteria: "Verify flag" }],
      });
      const task2 = app.graph.createTask({
        projectId: project.id,
        title: "Task Two",
        origin: "ctf",
        goals: [{ description: "Find flag 2", checkerKind: "manual" }],
      });

      app.repos.agentRuns.create({
        id: "tok_planner_1",
        taskId: task1.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "anthropic/claude-sonnet-4",
        status: "finished",
        startedAt: "2026-11-15T01:00:00.000Z",
        finishedAt: "2026-11-15T01:00:10.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 100,
            provider: "anthropic",
            model: "claude-sonnet-4",
            blocks: [{ type: "text", text: "Plan round 1" }],
            usage: {
              input: 500,
              output: 120,
              cacheRead: 1500,
              cacheWrite: 300,
              totalTokens: 2420,
              cost: 0.015,
            },
          },
        ],
      });

      app.repos.agentRuns.create({
        id: "tok_sub_1",
        taskId: task1.id,
        kind: "subagent",
        parentAgentId: "tok_planner_1",
        possibilityId: null,
        round: 1,
        model: "openai/gpt-4o",
        status: "finished",
        startedAt: "2026-11-15T01:00:12.000Z",
        finishedAt: "2026-11-15T01:00:25.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 200,
            provider: "openai",
            model: "gpt-4o",
            blocks: [{ type: "text", text: "Subagent work" }],
            usage: {
              input: 300,
              output: 80,
              cacheRead: 200,
              cacheWrite: 0,
              totalTokens: 580,
              cost: 0.005,
            },
          },
        ],
      });

      app.repos.agentRuns.create({
        id: "tok_judge_1",
        taskId: task2.id,
        kind: "judge",
        parentAgentId: null,
        possibilityId: null,
        round: null,
        model: "anthropic/claude-sonnet-4",
        status: "completed",
        startedAt: "2026-11-15T01:01:00.000Z",
        finishedAt: "2026-11-15T01:01:04.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 300,
            provider: "anthropic",
            model: "claude-sonnet-4",
            blocks: [{ type: "text", text: '{"passed":true,"reason":"Verified"}' }],
            usage: {
              input: 200,
              output: 40,
              cacheRead: 600,
              cacheWrite: 0,
              totalTokens: 840,
              cost: 0.004,
            },
          },
        ],
      });

      // Verify project overview includes tokenUsage at project stats & task summary levels.
      const overview = (await fetch(
        `${base}/api/projects/${project.id}/overview?containers=0`,
      ).then((r) => r.json())) as {
        stats: {
          tokenUsage: {
            total: {
              input: number;
              output: number;
              cached: number;
              totalTokens: number;
              calls: number;
            };
            byModel: Array<{
              model: string;
              input: number;
              output: number;
              cached: number;
              totalTokens: number;
            }>;
          };
        };
        tasks: Array<{
          task: { id: string };
          tokenUsage: {
            total: { input: number; output: number; cached: number; totalTokens: number };
          };
        }>;
      };

      expect(overview.stats.tokenUsage.total).toMatchObject({
        input: 1000,
        output: 240,
        cached: 2600,
        totalTokens: 3840,
        calls: 3,
      });
      expect(overview.stats.tokenUsage.byModel.map((m) => m.model)).toEqual([
        "anthropic/claude-sonnet-4",
        "openai/gpt-4o",
      ]);
      expect(overview.stats.tokenUsage.byModel[0]).toMatchObject({
        input: 700,
        output: 160,
        cached: 2400,
        totalTokens: 3260,
      });
      expect(overview.tasks.find((t) => t.task.id === task1.id)?.tokenUsage.total.totalTokens).toBe(
        3000,
      );
      expect(overview.tasks.find((t) => t.task.id === task2.id)?.tokenUsage.total.totalTokens).toBe(
        840,
      );

      // Verify dedicated project tokens endpoint.
      const projTokens = (await fetch(`${base}/api/projects/${project.id}/tokens`).then((r) =>
        r.json(),
      )) as {
        projectId: string;
        tokenUsage: { total: { totalTokens: number } };
        tasks: Array<{ taskId: string; tokenUsage: { total: { totalTokens: number } } }>;
      };
      expect(projTokens.projectId).toBe(project.id);
      expect(projTokens.tokenUsage.total.totalTokens).toBe(3840);
      expect(projTokens.tasks).toHaveLength(2);

      // Verify task detail, task agents, and dedicated task tokens endpoints.
      const taskDetail = (await fetch(`${base}/api/tasks/${task1.id}`).then((r) => r.json())) as {
        tokenUsage: {
          total: { input: number; output: number; cached: number; totalTokens: number };
        };
      };
      expect(taskDetail.tokenUsage.total).toMatchObject({
        input: 800,
        output: 200,
        cached: 2000,
        totalTokens: 3000,
      });

      const taskAgents = (await fetch(`${base}/api/tasks/${task1.id}/agents`).then((r) =>
        r.json(),
      )) as {
        tokenUsage: { total: { totalTokens: number }; byModel: Array<{ model: string }> };
        agents: Array<{ id: string; tokenUsage: { total: { totalTokens: number } } }>;
      };
      expect(taskAgents.tokenUsage.total.totalTokens).toBe(3000);
      expect(taskAgents.tokenUsage.byModel).toHaveLength(2);
      expect(
        taskAgents.agents.find((a) => a.id === "tok_planner_1")?.tokenUsage.total.totalTokens,
      ).toBe(2420);

      const taskTokens = (await fetch(`${base}/api/tasks/${task1.id}/tokens`).then((r) =>
        r.json(),
      )) as {
        taskId: string;
        tokenUsage: { total: { totalTokens: number } };
        agents: Array<{
          agentId: string;
          kind: string;
          tokenUsage: { total: { totalTokens: number } };
        }>;
      };
      expect(taskTokens.taskId).toBe(task1.id);
      expect(taskTokens.tokenUsage.total.totalTokens).toBe(3000);
      expect(taskTokens.agents.find((a) => a.agentId === "tok_sub_1")).toMatchObject({
        kind: "subagent",
        tokenUsage: { total: { totalTokens: 580 } },
      });

      // Verify LlmJudgeChecker persists a kind="judge" agent_runs record and emits onAgentUpdate.
      const emittedStatuses: string[] = [];
      const judge = new LlmJudgeChecker({
        name: "llm",
        model: "nonexistent-provider/nonexistent-model",
        repos: app.repos,
        onAgentUpdate: (run) => emittedStatuses.push(`${run.kind}:${run.status}`),
      });
      const goal1 = app.repos.goals.listByTask(task1.id)[0];
      expect(goal1).toBeTruthy();
      const judgeRes = await judge.verify({
        task: app.graph.getTask(task1.id)!,
        goal: goal1!,
        result: "FLAG{test}",
        facts: [],
      });
      expect(judgeRes.passed).toBe(false);
      expect(emittedStatuses).toEqual(["judge:running", "judge:failed"]);
      const judgeRuns = app.repos.agentRuns.listByTask(task1.id).filter((r) => r.kind === "judge");
      expect(judgeRuns).toHaveLength(1);
      expect(judgeRuns[0]?.model).toBe("nonexistent-provider/nonexistent-model");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("batches container status polling and reconciles stale containers when remote run already finished", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-finished-run-"));
    let remoteRunFinished = false;
    let batchCalls = 0;
    let singleCalls = 0;

    const fakeProvider: PlatformProvider = {
      kind: "tsec-mock",
      label: "TSec Mock",
      supportsContainer: true,
      supportsHint: false,
      supportsTeamId: false,
      createPlugin: () => ({
        name: "tsec-mock",
        fetchTasks: async () => [],
        publishResult: async () => ({ accepted: true, status: "accepted" }),
        listChallengeStatuses: async () => {
          batchCalls += 1;
          if (remoteRunFinished) {
            throw new Error("状态查询失败: task task_2026118teu63plrv already finished");
          }
          return [
            {
              externalId: "e1-04",
              containerStatus: "available",
              addresses: ["10.0.179.201:80"],
            },
            {
              externalId: "e1-05",
              containerStatus: "stopped",
              addresses: [],
            },
          ];
        },
        getChallengeStatus: async (externalId) => {
          singleCalls += 1;
          if (remoteRunFinished) {
            throw new Error("task task_2026118teu63plrv already finished");
          }
          return {
            externalId,
            containerStatus: externalId === "e1-04" ? "available" : "stopped",
            addresses: externalId === "e1-04" ? ["10.0.179.201:80"] : [],
          };
        },
        closeContainer: async () => {
          if (remoteRunFinished) {
            throw new Error("task task_2026118teu63plrv already finished");
          }
          return { closed: true };
        },
        asChecker: () => ({
          name: "tsec-mock",
          verify: async () => ({ passed: false, reason: "n/a" }),
        }),
      }),
    };

    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: tempDir,
      log: () => undefined,
    });
    app.registerPlatformProvider(fakeProvider);

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const project = app.graph.createProject("TSec Run", {
        settings: {
          platform: {
            kind: "tsec-mock",
            baseUrl: "https://bench.example.com",
            token: "tok_secret",
          },
        },
      });
      const task1 = app.graph.createTask({
        projectId: project.id,
        title: "e1-04",
        origin: "e1-04",
        externalId: "e1-04",
        meta: { requiresContainer: true },
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const task2 = app.graph.createTask({
        projectId: project.id,
        title: "e1-05",
        origin: "e1-05",
        externalId: "e1-05",
        meta: { requiresContainer: true },
        goals: [{ description: "flag2", checkerKind: "manual" }],
      });

      // First overview poll uses ONE batch call rather than N individual calls.
      const ov1 = (await fetch(`${base}/api/projects/${project.id}/overview`).then((r) =>
        r.json(),
      )) as {
        stats: { activeContainers: number };
        containers: Array<{ taskId: string; containerStatus: string; addresses: string[] }>;
        containerNotice?: string;
      };
      expect(batchCalls).toBe(1);
      expect(singleCalls).toBe(0);
      expect(ov1.stats.activeContainers).toBe(1);
      expect(ov1.containers.find((c) => c.taskId === task1.id)?.addresses).toEqual([
        "10.0.179.201:80",
      ]);

      // Simulate benchmark run ending remotely while local asset still has container_status="available".
      remoteRunFinished = true;

      const ov2 = (await fetch(`${base}/api/projects/${project.id}/overview`).then((r) =>
        r.json(),
      )) as {
        stats: { activeContainers: number };
        containers: Array<{
          taskId: string;
          containerStatus: string;
          addresses: string[];
          error?: string;
        }>;
        containerNotice?: string;
      };
      expect(batchCalls).toBe(2);
      expect(ov2.stats.activeContainers).toBe(0);
      expect(ov2.containers.find((c) => c.taskId === task1.id)).toMatchObject({
        containerStatus: "stopped",
        addresses: [],
      });
      expect(ov2.containers.find((c) => c.taskId === task2.id)?.containerStatus).toBe("stopped");
      expect(ov2.containerNotice).toContain("平台运行任务已结束");

      // Container asset belongs strictly to task1 (not project-level, not visible to task2).
      expect(app.graph.listAssets(project.id)).toHaveLength(0);
      expect(app.graph.listTaskAssets(task2.id)).toHaveLength(0);

      // Re-mark the existing host asset active and verify per-task status & close endpoints reconcile cleanly too.
      const hostAsset = app.graph
        .listTaskOwnedAssets(task1.id)
        .find((a) => a.name === "10.0.179.201:80")!;
      app.graph.updateAsset(hostAsset.id, {
        state: "alive",
        meta: { unique_code: "e1-04", container_status: "available" },
      });

      const taskStatus = (await fetch(`${base}/api/tasks/${task1.id}/platform/status`).then((r) =>
        r.json(),
      )) as { containerStatus: string; addresses: string[]; note?: string };
      expect(taskStatus.containerStatus).toBe("stopped");
      expect(taskStatus.addresses).toEqual([]);
      expect(taskStatus.note).toContain("平台运行任务已结束");

      app.graph.updateAsset(hostAsset.id, {
        state: "alive",
        meta: { unique_code: "e1-04", container_status: "available" },
      });
      const closeRes = await fetch(`${base}/api/tasks/${task1.id}/platform/container`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close" }),
      });
      expect(closeRes.status).toBe(200);
      const closeBody = (await closeRes.json()) as {
        closed: boolean;
        containerStatus: string;
        note?: string;
      };
      expect(closeBody.closed).toBe(true);
      expect(closeBody.containerStatus).toBe("stopped");
      expect(
        app.graph.listTaskOwnedAssets(task1.id).find((a) => a.name === "10.0.179.201:80")?.meta[
          "container_status"
        ],
      ).toBe("stopped");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("anchors manual POST /facts to __origin__ or explicit from Facts and validates bad from", async () => {
    const { api, db, graph, task, base } = await setup();
    try {
      const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

      const res1 = await fetch(`${base}/api/tasks/${task.id}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "admin panel at /admin", path: "recon/http" }),
      });
      expect(res1.status).toBe(200);
      const f1 = (await res1.json()) as { id: string };

      const res2 = await fetch(`${base}/api/tasks/${task.id}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "default creds admin:admin",
          path: "recon/auth",
          from: [f1.id],
        }),
      });
      expect(res2.status).toBe(200);
      const f2 = (await res2.json()) as { id: string };

      const badRes = await fetch(`${base}/api/tasks/${task.id}/facts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "dangling",
          path: "recon/bad",
          from: ["nonexistent_fact"],
        }),
      });
      expect(badRes.status).toBe(400);

      const g = graph.getGraph(task.id);
      const edgeToF1 = g.possibilities.find(
        (p) => p.toFactId === f1.id || p.targets?.includes(f1.id),
      );
      const edgeToF2 = g.possibilities.find(
        (p) => p.toFactId === f2.id || p.targets?.includes(f2.id),
      );
      expect(edgeToF1?.sources).toEqual([origin.id]);
      expect(edgeToF2?.sources).toEqual([f1.id]);
    } finally {
      await api.close();
      db.close();
    }
  });

  it("stops active task agents and reclaims remote containers when goals complete via verdict", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-goal-reclaim-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    const closedExternalIds: string[] = [];
    const provider: PlatformProvider = {
      kind: "reclaim-mock",
      label: "Reclaim Mock",
      supportsContainer: true,
      createPlugin: () => ({
        kind: "reclaim-mock",
        fetchTasks: async () => [],
        getChallengeStatus: async (externalId) => ({
          externalId,
          containerStatus: closedExternalIds.includes(externalId) ? "stopped" : "available",
          addresses: [],
        }),
        closeContainer: async (externalId) => {
          closedExternalIds.push(externalId);
          return { closed: true };
        },
      }),
    };
    app.registerPlatformProvider(provider);

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const stopSpy = vi.spyOn(app.orchestrator, "stopTaskAgents");

      const proj = app.graph.createProject("Goal Reclaim Project", {
        settings: {
          platform: { kind: "reclaim-mock", baseUrl: "https://mock.local", token: "tok" },
        },
      });
      const t1 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-complete",
        origin: "chal-1",
        externalId: "ext_comp",
        goals: [{ description: "manual verify", checkerKind: "manual" }],
      });
      const g1 = app.graph.listGoals(t1.id)[0]!;
      const asset = app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.0.0.2:8080",
        state: "alive",
        meta: { unique_code: "ext_comp", container_status: "available" },
      });

      const verdictRes = await fetch(`${base}/api/tasks/${t1.id}/goals/${g1.id}/verdict`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passed: true, reason: "operator approved" }),
      });
      expect(verdictRes.status).toBe(200);
      expect(app.graph.getTask(t1.id)?.status).toBe("finished");
      expect(stopSpy).toHaveBeenCalledWith(t1.id, "goal_satisfied");
      expect(closedExternalIds).toEqual(["ext_comp"]);
      expect(app.graph.getAsset(asset.id)?.meta["container_status"]).toBe("stopped");

      // Stopping a task stops its subagents with `task_stopped` AND releases
      // its container: a stopped task is not running, and the platform allows
      // only a few containers at once, so a leaked one blocks every other task.
      const t2 = app.graph.createTask({
        projectId: proj.id,
        title: "chal-stop",
        origin: "chal-2",
        externalId: "ext_stop",
        goals: [{ description: "manual verify", checkerKind: "manual" }],
      });
      const stopRes = await fetch(`${base}/api/tasks/${t2.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "stopped" }),
      });
      expect(stopRes.status).toBe(200);
      expect(stopSpy).toHaveBeenCalledWith(t2.id, "task_stopped");
      expect(closedExternalIds).toEqual(["ext_comp", "ext_stop"]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("streams filtered global SSE events across projects via /api/events", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-global-sse-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const p1 = app.graph.createProject("P1");
      const p2 = app.graph.createProject("P2");
      const t1 = app.graph.createTask({ projectId: p1.id, title: "t1", origin: "a" });
      const t2 = app.graph.createTask({ projectId: p2.id, title: "t2", origin: "b" });

      const controller = new AbortController();
      const res = await fetch(`${base}/api/events?types=task_status,task_run`, {
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const preamble = await reader.read();
      expect(decoder.decode(preamble.value)).toContain(": connected");

      // fact_added must be filtered out; subsequent task_status across both projects must arrive.
      app.graph.addFact({
        taskId: t1.id,
        content: "Noise fact",
        path: "recon",
        origin: "agent",
      });
      app.graph.setTaskStatus(t2.id, "running");

      const chunk = await reader.read();
      const frame = decoder.decode(chunk.value);
      expect(frame).toContain('"type":"task_status"');
      expect(frame).toContain(`"taskId":"${t2.id}"`);
      expect(frame).not.toContain('"type":"fact_added"');

      controller.abort();
      await reader.cancel().catch(() => undefined);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("closes cleanly without hanging when an SSE client connection is still open", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-sse-close-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const res = await fetch(`${base}/api/events`);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const preamble = await reader.read();
      expect(new TextDecoder().decode(preamble.value)).toContain(": connected");

      // Deliberately keep the SSE reader open and call app.close(): must terminate immediately.
      await app.close();
      const tail = await reader.read();
      expect(tail.done).toBe(true);
    } finally {
      await app.close().catch(() => undefined);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("overview?containers=0 ignores legacy assets without container_status, deduplicates addresses, and excludes stopped tasks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-overview-legacy-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });
    app.registerPlatformProvider({
      kind: "mock-light",
      label: "Mock Light Platform",
      checkerName: "mock-light-submit",
      supportsContainer: true,
      supportsHint: false,
      createPlugin: () => ({
        name: "mock-light",
        fetchTasks: async () => [],
        submit: async () => ({ submitted: true, correct: false }),
        asChecker: () => ({
          name: "mock-light-submit",
          verify: async () => ({ passed: false, reason: "" }),
        }),
      }),
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const proj = app.graph.createProject("Light Overview Legacy", {
        settings: {
          platform: {
            kind: "mock-light",
            baseUrl: "https://platform.test",
            token: "tok",
          },
        },
      });
      app.graph.createTask({
        projectId: proj.id,
        title: "b-01",
        origin: "ctf",
        externalId: "b-01",
        status: "running",
      });
      app.graph.createTask({
        projectId: proj.id,
        title: "c-01",
        origin: "ctf",
        externalId: "c-01",
        status: "finished",
      });

      // Open task with duplicate host assets
      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.99.0.1:8080",
        state: "alive",
        meta: { unique_code: "b-01", container_status: "available" },
      });
      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.99.0.1:8080",
        state: "alive",
        meta: { unique_code: "b-01", container_status: "available" },
      });

      // Finished task with both a stopped asset and legacy duplicate alive assets missing container_status
      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.99.0.2:9000",
        state: "alive",
        meta: { unique_code: "c-01", container_status: "stopped" },
      });
      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.99.0.2:9000",
        state: "alive",
        meta: { unique_code: "c-01" },
      });
      app.graph.createAsset({
        projectId: proj.id,
        kind: "host",
        name: "10.99.0.2:9001",
        state: "alive",
        meta: { unique_code: "c-01" },
      });

      const res = await fetch(`${base}/api/projects/${proj.id}/overview?containers=0`);
      expect(res.status).toBe(200);
      const overview = (await res.json()) as {
        stats: { activeContainers: number };
        containers: Array<{
          externalId: string;
          containerStatus: string;
          addresses: string[];
        }>;
      };

      expect(overview.stats.activeContainers).toBe(1);
      const b01 = overview.containers.find((c) => c.externalId === "b-01");
      const c01 = overview.containers.find((c) => c.externalId === "c-01");
      expect(b01?.containerStatus).toBe("available");
      expect(b01?.addresses).toEqual(["10.99.0.1:8080"]);
      expect(c01?.containerStatus).toBe("stopped");
      expect(c01?.addresses).toEqual([]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("serves /api/projects/:pid/metrics, /api/tasks/:tid/metrics, and /api/metrics/compare", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-metrics-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });
    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const p1 = app.graph.createProject("MetricsBase");
      const p2 = app.graph.createProject("MetricsCand");
      const t1 = app.graph.createTask({
        projectId: p1.id,
        title: "chal-a",
        origin: "chal-a",
        externalId: "chal-a",
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const t2 = app.graph.createTask({
        projectId: p2.id,
        title: "chal-a",
        origin: "chal-a",
        externalId: "chal-a",
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });

      // The baseline solved its chal-a too, so the pair is comparable.
      const g1 = app.graph.listGoals(t1.id)[0]!;
      const f1 = app.graph.addFact({
        taskId: t1.id,
        content: "平台接受提交的 flag: flag{ok}",
        path: "validation/chal-a",
        origin: "system",
      })!;
      app.repos.goals.markSatisfied(g1.id, f1.id, new Date().toISOString());
      app.graph.syncTaskCompletion(t1.id);

      const g2 = app.graph.listGoals(t2.id)[0]!;
      const f2 = app.graph.addFact({
        taskId: t2.id,
        content: "平台接受提交的 flag: flag{ok}",
        path: "validation/chal-a",
        origin: "system",
      })!;
      app.repos.goals.markSatisfied(g2.id, f2.id, new Date().toISOString());
      app.graph.syncTaskCompletion(t2.id);

      // A second task in the candidate project that was never solved.
      app.graph.createTask({
        projectId: p2.id,
        title: "chal-b",
        origin: "chal-b",
        externalId: "chal-b",
        meta: { category: "web", flagCount: 1 },
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });

      const projRes = await fetch(`${base}/api/projects/${p2.id}/metrics`);
      expect(projRes.status).toBe(200);
      const projMetrics = (await projRes.json()) as {
        projectId: string;
        summary: { solvedTasks: number; passRate: number };
      };
      expect(projMetrics.projectId).toBe(p2.id);
      expect(projMetrics.summary.solvedTasks).toBe(1);
      // Two tasks in p2, one solved — without the filter the rate is 1/2.
      expect(projMetrics.summary.passRate).toBe(0.5);

      const taskRes = await fetch(`${base}/api/tasks/${t2.id}/metrics`);
      expect(taskRes.status).toBe(200);
      const taskMetrics = (await taskRes.json()) as { taskId: string; solved: boolean };
      expect(taskMetrics.taskId).toBe(t2.id);
      expect(taskMetrics.solved).toBe(true);

      const cmpRes = await fetch(
        `${base}/api/metrics/compare?baseline=${encodeURIComponent(p1.id)}&candidate=${encodeURIComponent(p2.id)}`,
      );
      expect(cmpRes.status).toBe(200);
      const cmp = (await cmpRes.json()) as {
        summaryDelta: { passRateDelta: number };
        matchedTasks: Array<{ externalId: string | null }>;
      };
      // Baseline solved its only task (1/1), candidate solved one of two (1/2).
      expect(cmp.summaryDelta.passRateDelta).toBe(-0.5);
      expect(cmp.matchedTasks).toHaveLength(1);
      expect(cmp.matchedTasks[0]?.externalId).toBe("chal-a");

      // excludeUnsolved drops unsolved tasks from the evaluated set. The
      // outcome rates still count the failure, so the pass rate stays honest.
      const unsolvedRes = await fetch(
        `${base}/api/projects/${encodeURIComponent(p2.id)}/metrics?excludeUnsolved=1`,
      );
      expect(unsolvedRes.status).toBe(200);
      const unsolvedMetrics = (await unsolvedRes.json()) as {
        excludeUnsolved: boolean;
        summary: {
          evaluatedTasks: number;
          attemptedTasks: number;
          excludedUnsolvedTasks: number;
          solvedTasks: number;
          passRate: number;
        };
      };
      expect(unsolvedMetrics.excludeUnsolved).toBe(true);
      // p2 has two tasks, one solved and one not — the filter drops the
      // unsolved one from the evaluated set but keeps it in the rate
      // denominator, so the pass rate still shows the failure.
      expect(unsolvedMetrics.summary.attemptedTasks).toBe(2);
      expect(unsolvedMetrics.summary.evaluatedTasks).toBe(1);
      expect(unsolvedMetrics.summary.excludedUnsolvedTasks).toBe(1);
      expect(unsolvedMetrics.summary.solvedTasks).toBe(1);
      expect(unsolvedMetrics.summary.passRate).toBe(0.5);

      const unsolvedCmp = await fetch(
        `${base}/api/metrics/compare?baseline=${encodeURIComponent(p1.id)}&candidate=${encodeURIComponent(p2.id)}&excludeUnsolved=1`,
      );
      expect(unsolvedCmp.status).toBe(200);
      const unsolvedCmpJson = (await unsolvedCmp.json()) as {
        matchedTasks: Array<{ externalId: string | null }>;
      };
      // Only the task solved in both runs survives the filter.
      expect(unsolvedCmpJson.matchedTasks).toHaveLength(1);
      expect(unsolvedCmpJson.matchedTasks[0]?.externalId).toBe("chal-a");

      const badCmp = await fetch(`${base}/api/metrics/compare?baseline=${p1.id}`);
      expect(badCmp.status).toBe(400);
      const missingTask = await fetch(`${base}/api/tasks/nonexistent/metrics`);
      expect(missingTask.status).toBe(404);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves fact-to-tool-call provenance via /fact-sources and /facts/:fid/source", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-api-fact-sources-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      log: () => undefined,
    });
    app.updateRuntimeSettings({ factDedupEnabled: false });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const project = app.graph.createProject("FactLinkProject");
      const task = app.graph.createTask({
        projectId: project.id,
        title: "Trace Fact Tool Calls",
        origin: "root",
        goals: [{ description: "Find flag", checkerKind: "manual" }],
      });

      const fact = app.graph.addFact({
        taskId: task.id,
        content: "Found hardcoded XOR key 0x5a",
        path: "reverse/crypto",
        origin: "agent",
        discoveredBy: "agent_rev_1",
      })!;

      app.repos.agentRuns.create({
        id: "agent_rev_1",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "openai/gpt-5",
        status: "completed",
        startedAt: "2026-11-22T00:00:00.000Z",
        finishedAt: "2026-11-22T00:00:05.000Z",
        factIds: [fact.id],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [
          {
            role: "assistant",
            timestamp: 1000,
            blocks: [
              {
                type: "toolCall",
                id: "call_xor_fact",
                name: "record_fact",
                arguments: { content: "Found hardcoded XOR key 0x5a", path: "reverse/crypto" },
              },
            ],
          },
          {
            role: "toolResult",
            timestamp: 1100,
            toolCallId: "call_xor_fact",
            toolName: "record_fact",
            blocks: [
              {
                type: "text",
                text: `已实时写入 Fact [${fact.id.slice(0, 8)}] (reverse/crypto): Found hardcoded XOR key 0x5a`,
              },
            ],
          },
        ],
      });

      const listRes = await fetch(`${base}/api/tasks/${task.id}/fact-sources`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        sources: Record<
          string,
          { agentId: string; toolCallId: string | null; toolName: string | null }
        >;
      };
      expect(listJson.sources[fact.id]).toMatchObject({
        agentId: "agent_rev_1",
        toolCallId: "call_xor_fact",
        toolName: "record_fact",
      });

      const singleRes = await fetch(`${base}/api/tasks/${task.id}/facts/${fact.id}/source`);
      expect(singleRes.status).toBe(200);
      const singleJson = (await singleRes.json()) as {
        source: { agentId: string; toolCallId: string | null; sourceKind: string } | null;
      };
      expect(singleJson.source).toMatchObject({
        agentId: "agent_rev_1",
        toolCallId: "call_xor_fact",
        sourceKind: "record_fact",
      });

      const missingFactRes = await fetch(`${base}/api/tasks/${task.id}/facts/no_such_fact/source`);
      expect(missingFactRes.status).toBe(404);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("stops all running tasks in a project, aborts agents with task_stopped, closes containers, and pauses auto-scheduling while preserving queue", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-stop-all-"));
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      log: () => undefined,
    });

    const closedExternalIds: string[] = [];
    const provider: PlatformProvider = {
      kind: "stop-all-mock",
      label: "StopAll Mock",
      supportsContainer: true,
      createPlugin: () => ({
        kind: "stop-all-mock",
        fetchTasks: async () => [],
        getChallengeStatus: async (externalId) => ({
          externalId,
          containerStatus: "available",
          addresses: ["http://10.0.0.1:8080"],
        }),
        closeContainer: async (externalId) => {
          closedExternalIds.push(externalId);
          return { closed: true };
        },
      }),
    };
    app.registerPlatformProvider(provider);

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const projA = app.graph.createProject("Target Project", {
        settings: {
          platform: { kind: "stop-all-mock", baseUrl: "https://mock.local", token: "tok" },
        },
      });
      const projB = app.graph.createProject("Other Project", {
        settings: {
          platform: { kind: "stop-all-mock", baseUrl: "https://mock.local", token: "tok" },
        },
      });

      const runningA1 = app.graph.createTask({
        projectId: projA.id,
        title: "A running 1",
        origin: "a-run-1",
        externalId: "ext_a_1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const runningA2 = app.graph.createTask({
        projectId: projA.id,
        title: "A running 2",
        origin: "a-run-2",
        externalId: "ext_a_2",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      const pendingA1 = app.graph.createTask({
        projectId: projA.id,
        title: "A queued 1",
        origin: "a-queue-1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      app.graph.setTaskStatus(pendingA1.id, "pending");
      const pendingA2 = app.graph.createTask({
        projectId: projA.id,
        title: "A queued 2",
        origin: "a-queue-2",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });
      app.graph.setTaskStatus(pendingA2.id, "pending");
      const runningB1 = app.graph.createTask({
        projectId: projB.id,
        title: "B running 1",
        origin: "b-run-1",
        externalId: "ext_b_1",
        goals: [{ description: "flag", checkerKind: "manual" }],
      });

      // Limit total concurrency to 1 so queued tasks remain in queue while runningA1 runs.
      const cfgRes = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoScheduleEnabled: true,
          platformMaxContainers: 1,
          maxConcurrentTasks: 1,
          maxConcurrentRemoteTasks: 1,
          maxConcurrentLocalTasks: 1,
        }),
      });
      expect(cfgRes.status).toBe(200);

      let markPlannerStarted!: () => void;
      const plannerStarted = new Promise<void>((resolve) => {
        markPlannerStarted = resolve;
      });
      const plannerSpy = vi
        .spyOn(
          (app as unknown as {
            planner: { plan: (input: { signal?: AbortSignal }) => Promise<unknown> };
          }).planner,
          "plan",
        )
        .mockImplementation(
          (input) =>
            new Promise((resolve) => {
              markPlannerStarted();
              if (input.signal?.aborted) {
                resolve({ declare: [], dispatch: [], reasoning: "" });
                return;
              }
              input.signal?.addEventListener(
                "abort",
                () => resolve({ declare: [], dispatch: [], reasoning: "" }),
                { once: true },
              );
            }),
        );
      const stopAgentsSpy = vi.spyOn(app.orchestrator, "stopTaskAgents");

      app.startTaskRun(runningA1.id);
      await plannerStarted;

      const enqRes = await fetch(`${base}/api/scheduler/queue/enqueue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskIds: [pendingA1.id, pendingA2.id] }),
      });
      expect(enqRes.status).toBe(200);

      app.graph.setTaskStatus(runningA2.id, "running");
      app.graph.setTaskStatus(runningB1.id, "running");

      const stopAllRes = await fetch(`${base}/api/projects/${projA.id}/stop-all`, {
        method: "POST",
      });
      expect(stopAllRes.status).toBe(200);
      const stopAllJson = (await stopAllRes.json()) as {
        projectId: string;
        stoppedTaskIds: string[];
        stoppedCount: number;
        autoScheduleEnabled: boolean;
        state: {
          enabled: boolean;
          queue: Array<{ taskId: string; position: number }>;
        };
      };

      expect(stopAllJson.projectId).toBe(projA.id);
      expect(stopAllJson.stoppedCount).toBe(2);
      expect(new Set(stopAllJson.stoppedTaskIds)).toEqual(new Set([runningA1.id, runningA2.id]));
      expect(stopAllJson.autoScheduleEnabled).toBe(false);
      expect(stopAllJson.state.enabled).toBe(false);
      expect(stopAllJson.state.queue.map((q) => q.taskId)).toEqual([pendingA1.id, pendingA2.id]);
      expect(app.getRuntimeSettings().autoScheduleEnabled).toBe(false);

      // Give async container reclamation and TaskRunner shutdown a moment to settle.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(app.graph.getTask(runningA1.id)?.status).toBe("stopped");
      expect(app.graph.getTask(runningA2.id)?.status).toBe("stopped");
      expect(app.graph.getTask(pendingA1.id)?.status).toBe("pending");
      expect(app.graph.getTask(pendingA2.id)?.status).toBe("pending");
      // Other project's running task is untouched.
      expect(app.graph.getTask(runningB1.id)?.status).toBe("running");

      // Both TaskRunner abort path and graph_status handler use "task_stopped", never "task_paused".
      const stopReasonsA1 = stopAgentsSpy.mock.calls
        .filter(([tid]) => tid === runningA1.id)
        .map(([, reason]) => reason);
      expect(stopReasonsA1.length).toBeGreaterThanOrEqual(1);
      expect(stopReasonsA1.every((r) => r === "task_stopped")).toBe(true);
      expect(stopAgentsSpy).toHaveBeenCalledWith(runningA2.id, "task_stopped");

      expect(new Set(closedExternalIds)).toEqual(new Set(["ext_a_1", "ext_a_2"]));

      const missingRes = await fetch(`${base}/api/projects/no_such_project/stop-all`, {
        method: "POST",
      });
      expect(missingRes.status).toBe(404);

      plannerSpy.mockRestore();
      stopAgentsSpy.mockRestore();
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("compresses large JSON and static responses with gzip, serves immutable cache headers + 304 ETag, and invalidates cached fact-sources", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-perf-http-"));
    const webRoot = join(tempDir, "web");
    mkdirSync(join(webRoot, "assets"), { recursive: true });
    const bigJs = `export const payload = "${"x".repeat(4096)}";\n`;
    const html = `<!doctype html><html><script type="module" src="/assets/app-12345.js"></script></html>`;
    writeFileSync(join(webRoot, "index.html"), html, "utf8");
    writeFileSync(join(webRoot, "assets", "app-12345.js"), bigJs, "utf8");

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const checkers = new CheckerService(repos, new CheckerRegistry());
    const server = new ApiServer({ graph, repos, checkers, webRoot });

    const rawGet = (url: string, headers: Record<string, string> = {}) =>
      new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        body: Buffer;
      }>((resolve, reject) => {
        const req = httpGet(url, { headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        });
        req.on("error", reject);
      });

    try {
      const { port } = await server.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      // Hashed asset: gzip + immutable cache + ETag + 304 on If-None-Match.
      const assetRes = await rawGet(`${base}/assets/app-12345.js`, {
        "Accept-Encoding": "gzip",
      });
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers["content-encoding"]).toBe("gzip");
      expect(assetRes.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(gunzipSync(assetRes.body).toString("utf8")).toBe(bigJs);

      const etag = String(assetRes.headers["etag"]);
      expect(etag).toBeTruthy();
      const notModified = await rawGet(`${base}/assets/app-12345.js`, {
        "If-None-Match": etag,
        "Accept-Encoding": "gzip",
      });
      expect(notModified.status).toBe(304);

      // HTML entry uses no-cache; SPA routes fallback to index.html, while missing /assets/*.js return 404.
      const htmlRes = await rawGet(`${base}/`, { "Accept-Encoding": "gzip" });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers["cache-control"]).toBe("no-cache");
      const spaFallbackRes = await rawGet(`${base}/projects/prj_1/tasks`, {});
      expect(spaFallbackRes.status).toBe(200);
      expect(String(spaFallbackRes.headers["content-type"])).toContain("text/html");
      const staleChunkRes = await rawGet(`${base}/assets/ReportTab-STALE123.js`, {});
      expect(staleChunkRes.status).toBe(404);
      expect(String(staleChunkRes.headers["content-type"])).toContain("application/json");

      // Large JSON endpoint is gzip-compressed on the wire when client accepts gzip.
      const project = graph.createProject("Perf Project");
      const task = graph.createTask({
        projectId: project.id,
        title: "Perf Task",
        origin: "root",
        goals: [{ description: "goal", checkerKind: "manual" }],
      });
      let trackedFactId = "";
      for (let i = 0; i < 15; i += 1) {
        const added = graph.addFact({
          taskId: task.id,
          content: `Fact ${i} with repeated details ${"abc".repeat(40)}`,
          path: "recon/http",
          discoveredBy: "agent_perf_1",
        });
        if (i === 0) trackedFactId = added.id;
      }
      const graphWire = await rawGet(`${base}/api/tasks/${task.id}/graph`, {
        "Accept-Encoding": "gzip",
      });
      expect(graphWire.status).toBe(200);
      expect(graphWire.headers["content-encoding"]).toBe("gzip");
      expect(graphWire.headers["vary"]).toBe("Accept-Encoding");
      const parsedGraph = JSON.parse(gunzipSync(graphWire.body).toString("utf8")) as {
        facts: Array<{ id: string }>;
      };
      expect(parsedGraph.facts.length).toBeGreaterThanOrEqual(15);

      // Fact-sources cache hits cleanly and invalidates as soon as a new Fact/run mutation occurs.
      repos.agentRuns.create({
        id: "agent_perf_1",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 1,
        model: "anthropic/claude-sonnet-4-5",
        status: "completed",
        startedAt: "2026-11-24T00:00:00.000Z",
        finishedAt: "2026-11-24T00:00:05.000Z",
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });

      const firstSources = (await (
        await fetch(`${base}/api/tasks/${task.id}/fact-sources`)
      ).json()) as { sources: Record<string, { agentId: string }> };
      expect(firstSources.sources[trackedFactId]?.agentId).toBe("agent_perf_1");

      const lateFact = graph.addFact({
        taskId: task.id,
        content: "Late discovered fact",
        path: "recon/late",
        discoveredBy: "agent_perf_2",
      });
      repos.agentRuns.create({
        id: "agent_perf_2",
        taskId: task.id,
        kind: "subagent",
        parentAgentId: null,
        possibilityId: null,
        round: 2,
        model: "anthropic/claude-sonnet-4-5",
        status: "completed",
        startedAt: "2026-11-24T00:01:00.000Z",
        finishedAt: "2026-11-24T00:01:05.000Z",
        factIds: [lateFact.id],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });

      const refreshedSources = (await (
        await fetch(`${base}/api/tasks/${task.id}/fact-sources`)
      ).json()) as { sources: Record<string, { agentId: string }> };
      expect(refreshedSources.sources[lateFact.id]?.agentId).toBe("agent_perf_2");
    } finally {
      await server.close();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists requeueOnMaxSubagents (and legacy requeueOnMaxRounds alias) via PATCH /api/scheduler/config", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-requeue-cfg-"));
    const app = new Suisei({
      databasePath: join(tempDir, "suisei.db"),
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });
    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const initialRes = await fetch(`${base}/api/settings`);
      expect(initialRes.status).toBe(200);
      const initialJson = (await initialRes.json()) as {
        runtime: { requeueOnMaxSubagents?: boolean };
      };
      expect(initialJson.runtime.requeueOnMaxSubagents).toBe(false);

      const patchRes = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requeueOnMaxSubagents: true }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        runtime: { requeueOnMaxSubagents?: boolean };
      };
      expect(patchJson.runtime.requeueOnMaxSubagents).toBe(true);
      expect(app.getRuntimeSettings().requeueOnMaxSubagents).toBe(true);

      const aliasRes = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requeueOnMaxRounds: false }),
      });
      expect(aliasRes.status).toBe(200);
      expect(app.getRuntimeSettings().requeueOnMaxSubagents).toBe(false);

      const badRes = await fetch(`${base}/api/scheduler/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requeueOnMaxSubagents: "yes" }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("stops running tasks, aborts active agents, clears queue, and closes containers on DELETE /api/projects/:pid", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-del-proj-teardown-"));
    const closedExternalIds: string[] = [];
    const app = new Suisei({
      databasePath: join(tempDir, "suisei.db"),
      dataRoot: join(tempDir, "data"),
      recoverStale: false,
      log: () => undefined,
    });
    const provider: PlatformProvider = {
      kind: "tsec-del-test",
      displayName: "TSec Delete Test",
      supportsContainer: true,
      supportsHint: false,
      createPlugin: () => ({
        kind: "tsec-del-test",
        listChallenges: async () => [],
        getChallengeStatus: async (externalId) => ({
          externalId,
          title: externalId,
          containerStatus: "available",
          addresses: ["127.0.0.1:9090"],
          flagCount: 1,
          correctFlagCount: 0,
          isCompleted: false,
        }),
        startContainer: async () => ({ addresses: ["127.0.0.1:9090"] }),
        closeContainer: async (externalId) => {
          closedExternalIds.push(externalId);
          return true;
        },
        asChecker: () => ({ verify: async () => ({ passed: false, reason: "nope" }) }),
      }),
    };
    app.registerPlatformProvider(provider);

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const proj = app.graph.createProject("del-proj", {
        settings: {
          platform: {
            kind: "tsec-del-test",
            baseUrl: "http://127.0.0.1:9999",
            token: "tok",
          },
        },
      });
      const runningTask = app.graph.createTask({
        projectId: proj.id,
        title: "running-task",
        externalId: "ext_del_running",
        origin: "target",
        meta: { requiresContainer: true },
        goals: [{ description: "goal", checkerKind: "manual" }],
      });
      const queuedTask = app.graph.createTask({
        projectId: proj.id,
        title: "queued-task",
        externalId: "ext_del_queued",
        origin: "target",
        meta: { requiresContainer: true },
        goals: [{ description: "goal", checkerKind: "manual" }],
      });
      app.repos.schedulerQueue.enqueue([
        { taskId: queuedTask.id, projectId: proj.id, addedAt: "2026-12-01T00:00:00Z" },
      ]);

      let markPlannerStarted!: () => void;
      const plannerStarted = new Promise<void>((resolve) => {
        markPlannerStarted = resolve;
      });
      const plannerSpy = vi
        .spyOn(
          (app as unknown as {
            planner: { plan: (input: { signal?: AbortSignal }) => Promise<unknown> };
          }).planner,
          "plan",
        )
        .mockImplementation(
          (input) =>
            new Promise((resolve) => {
              markPlannerStarted();
              if (input.signal?.aborted) {
                resolve({ declare: [], dispatch: [], reasoning: "" });
                return;
              }
              input.signal?.addEventListener(
                "abort",
                () => resolve({ declare: [], dispatch: [], reasoning: "" }),
                { once: true },
              );
            }),
        );
      const stopAgentsSpy = vi.spyOn(app.orchestrator, "stopTaskAgents");

      app.startTaskRun(runningTask.id, { maxRounds: 1 });
      await plannerStarted;
      expect(app.isTaskRunning(runningTask.id)).toBe(true);

      const delRes = await fetch(`${base}/api/projects/${proj.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(app.graph.getProject(proj.id)).toBeUndefined();
      expect(app.isTaskRunning(runningTask.id)).toBe(false);
      expect(stopAgentsSpy).toHaveBeenCalledWith(runningTask.id, "task_stopped");
      expect(closedExternalIds).toContain("ext_del_running");
      expect(app.repos.schedulerQueue.listByProject(proj.id)).toHaveLength(0);

      plannerSpy.mockRestore();
      stopAgentsSpy.mockRestore();
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes background tasks list, logs, and stop routes", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const registry = new CheckerRegistry();
    const checker = new CheckerService(graph, repos, registry);
    const project = graph.createProject("BG");
    const task = graph.createTask({
      projectId: project.id,
      title: "BG-Task",
      origin: "o",
      goals: [{ description: "g", checkerKind: "manual" }],
    });

    const summary = {
      id: "bgtask_1",
      taskId: task.id,
      kind: "agent" as const,
      status: "running" as const,
      label: "dir-fuzz",
      command: "ffuf -u http://target/FUZZ",
      pid: 4242,
      alive: true,
      exitCode: null,
      signal: null,
      logPath: "/tmp/bgtask_1.log",
      createdByAgentKey: "agent_1",
      possibilityId: null,
      startedAtMs: 1_700_000_000_000,
      durationMs: 3_000,
      costUsd: 0.0003,
      equivalentTokens: 4_500,
    };

    const apiServer = new ApiServer({
      graph,
      repos,
      checker,
      runtime: {
        getSettings: () => ({}) as never,
        updateSettings: () => ({}) as never,
        getEnvironment: () => ({}),
        getConcurrencyStats: () => ({ global: 0, perTask: {}, perProvider: {} }),
        startTaskRun: () => undefined,
        isTaskRunning: () => false,
        listBackgroundTasks: (tid) => (tid === task.id ? [summary] : []),
        getBackgroundTaskLogs: (tid, bgId) =>
          tid === task.id && bgId === summary.id
            ? { ok: true, summary, content: "[200] /admin\n" }
            : { ok: false, error: "not found" },
        stopBackgroundTask: (tid, bgId) =>
          tid === task.id && bgId === summary.id
            ? {
                ok: true,
                wasAlive: true,
                summary: { ...summary, status: "stopped", alive: false },
              }
            : { ok: false, error: "not found" },
      },
    });
    const { port } = await apiServer.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${port}`;
    try {
      const listRes = await fetch(`${base}/api/tasks/${task.id}/background-tasks`).then((r) =>
        r.json(),
      );
      expect(listRes.tasks).toHaveLength(1);
      expect(listRes.tasks[0].id).toBe("bgtask_1");

      const logRes = await fetch(
        `${base}/api/tasks/${task.id}/background-tasks/bgtask_1/logs?tail=80`,
      ).then((r) => r.json());
      expect(logRes.content).toContain("/admin");

      const stopRes = await fetch(
        `${base}/api/tasks/${task.id}/background-tasks/bgtask_1/stop`,
        { method: "POST" },
      ).then((r) => r.json());
      expect(stopRes.wasAlive).toBe(true);
      expect(stopRes.summary.status).toBe("stopped");
    } finally {
      await apiServer.close();
      db.close();
    }
  });
});
