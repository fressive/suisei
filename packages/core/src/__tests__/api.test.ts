import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { ApiServer } from "../api/server.ts";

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
});
