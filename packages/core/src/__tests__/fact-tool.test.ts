import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createFactTool } from "../agent/fact-tool.ts";
import type { GraphEvent } from "../types.ts";

describe("record_fact tool", () => {
  const setup = () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const events: GraphEvent[] = [];
    const graph = new GraphService(repos, (event) => {
      events.push(event);
    });
    const project = graph.createProject("Fact Tool Project");
    const task = graph.createTask({
      projectId: project.id,
      title: "SQLi",
      origin: "target",
      goals: [],
    });
    const resolveAsset = (
      reference: string,
      details?: { product?: string; version?: string; banner?: string },
    ) => {
      const assets = graph.listAssets(project.id);
      const existing = assets.find((a) => a.id === reference || a.name === reference);
      if (existing) {
        if (details?.product || details?.version || details?.banner) {
          return graph.updateAsset(existing.id, {
            ...(details.product ? { product: details.product } : {}),
            ...(details.version ? { version: details.version } : {}),
            ...(details.banner ? { banner: details.banner } : {}),
          });
        }
        return existing;
      }
      return graph.createAsset({
        projectId: project.id,
        kind: "host",
        name: reference,
        state: "unknown",
        ...(details?.product ? { product: details.product } : {}),
        ...(details?.version ? { version: details.version } : {}),
        ...(details?.banner ? { banner: details.banner } : {}),
      });
    };
    // Clear initial task-setup __origin__ / __goal__ events before testing tool emissions.
    events.length = 0;
    return { graph, project, task, events, resolveAsset };
  };

  it("persists each Fact immediately, emits fact_added, and returns its short id", async () => {
    const { graph, task, events, resolveAsset } = setup();
    const recorded: string[] = [];
    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-live",
      resolveAsset,
      onRecord: (fact, meta) => {
        recorded.push(`${fact.id}:${meta.created}`);
      },
    });

    const r1 = await tool.execute(
      "call-1",
      {
        content: "目标开放 8080 端口",
        path: "recon/port",
        asset: "10.0.0.5:8080",
        product: "nginx",
        version: "1.24.0",
        banner: "<title>Welcome to nginx!</title>",
      },
      undefined,
      undefined,
      undefined as never,
    );
    const fact1 = graph.listFacts(task.id).find((f) => f.content === "目标开放 8080 端口")!;
    expect(fact1).toBeDefined();
    expect(fact1.discoveredBy).toBe("agent-live");
    expect(fact1.assetId).toBeTruthy();
    expect(graph.getAsset(fact1.assetId!)?.meta).toMatchObject({
      product: "nginx",
      version: "1.24.0",
      banner: "Welcome to nginx!",
    });
    expect(events.filter((e) => e.type === "fact_added")).toHaveLength(1);
    expect((r1.content[0] as { text: string }).text).toContain(fact1.id.slice(0, 8));
    expect(r1.details).toMatchObject({ ok: true, factId: fact1.id, created: true });

    const r2 = await tool.execute(
      "call-2",
      { content: "/admin 登录页存在 SQL 注入", path: "vuln/sqli" },
      undefined,
      undefined,
      undefined as never,
    );
    const fact2 = graph.listFacts(task.id).find((f) => f.content === "/admin 登录页存在 SQL 注入")!;
    expect(fact2).toBeDefined();
    expect(events.filter((e) => e.type === "fact_added")).toHaveLength(2);
    expect(recorded).toEqual([`${fact1.id}:true`, `${fact2.id}:true`]);
    expect(r2.details).toMatchObject({ ok: true, factId: fact2.id, created: true });

    // Content-addressed dedup: second identical call does not emit a duplicate event.
    const rDup = await tool.execute(
      "call-3",
      { content: "  目标开放 8080 端口  ", path: "recon/port" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(events.filter((e) => e.type === "fact_added")).toHaveLength(2);
    expect(rDup.details).toMatchObject({ ok: true, factId: fact1.id, created: false });
  });

  it("rejects empty content/path or aborted runs cleanly", async () => {
    const { graph, task, events, resolveAsset } = setup();
    const controller = new AbortController();
    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-guard",
      signal: controller.signal,
      resolveAsset,
    });

    const emptyContent = await tool.execute(
      "call-empty",
      { content: "   ", path: "recon" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((emptyContent as { isError?: boolean }).isError).toBe(true);
    expect(emptyContent.details).toMatchObject({ ok: false });

    const emptyPath = await tool.execute(
      "call-path",
      { content: "valid finding", path: "  " },
      undefined,
      undefined,
      undefined as never,
    );
    expect((emptyPath as { isError?: boolean }).isError).toBe(true);
    expect(events.filter((e) => e.type === "fact_added")).toHaveLength(0);

    controller.abort();
    const aborted = await tool.execute(
      "call-aborted",
      { content: "late finding", path: "recon" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((aborted as { isError?: boolean }).isError).toBe(true);
    expect(graph.listFacts(task.id).some((f) => f.content === "late finding")).toBe(false);
  });
});
