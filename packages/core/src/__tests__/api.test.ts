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
});
