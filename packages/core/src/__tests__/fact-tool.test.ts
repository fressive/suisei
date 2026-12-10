import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createFactTool } from "../agent/fact-tool.ts";
import { sanitizeFactAssetDetails } from "../graph/asset-meta.ts";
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
      details?: {
        product?: string;
        version?: string;
        banner?: string;
        components?: Array<{ name: string; version?: string; role?: string }>;
      },
    ) => {
      const assets = graph.listTaskAssets(task.id);
      const existing = assets.find((a) => a.id === reference || a.name === reference);
      if (existing) {
        if (details?.product || details?.version || details?.banner || details?.components) {
          return graph.updateAsset(existing.id, {
            ...(details.product ? { product: details.product } : {}),
            ...(details.version ? { version: details.version } : {}),
            ...(details.banner ? { banner: details.banner } : {}),
            ...(details.components ? { components: details.components } : {}),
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
        ...(details?.components ? { components: details.components } : {}),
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

  it("blocks reverse-proxy, backend-DB, site-title, and error-banner pollution on HTTP assets", async () => {
    const { graph, project, task, resolveAsset } = setup();
    const httpAsset = graph.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: "host",
      name: "10.0.185.144:80",
      state: "alive",
      banner: "SENTINEL // Threat Intelligence Reports",
    });

    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-asset-guard",
      resolveAsset: (ref, details) => {
        const current = graph.getAsset(httpAsset.id);
        const sanitized = sanitizeFactAssetDetails({
          assetName: current && (current.id === ref || current.name === ref) ? current.name : ref,
          assetKind: current?.kind ?? "host",
          ...(current ? { existingMeta: current.meta } : {}),
          ...(details ?? {}),
        });
        const mergedComps =
          sanitized.components && current?.meta.components
            ? [
                ...current.meta.components,
                ...sanitized.components.filter(
                  (c) => !current.meta.components?.some((e) => e.name === c.name && e.role === c.role),
                ),
              ]
            : sanitized.components;
        return resolveAsset(ref, {
          ...sanitized,
          ...(mergedComps ? { components: mergedComps } : {}),
        });
      },
    });

    // 1. Bare outer nginx without version must not overwrite HTTP asset product,
    //    yet IS preserved under components with role="reverse-proxy".
    await tool.execute(
      "g-1",
      {
        content: "Server identifies outer reverse proxy as nginx. The probe did not identify a backend framework.",
        path: "recon/fingerprint",
        asset: httpAsset.id,
        product: "nginx",
        banner: "SENTINEL // Threat Intelligence Reports",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect(graph.getAsset(httpAsset.id)?.meta.product).toBeUndefined();
    expect(graph.getAsset(httpAsset.id)?.meta.components).toEqual([
      { name: "nginx", role: "reverse-proxy" },
    ]);

    // 2. Site title noise ("SENTINEL portal") must not become asset.meta.product.
    await tool.execute(
      "g-2",
      {
        content: "入口返回 200 页面",
        path: "recon/portal",
        asset: httpAsset.id,
        product: "SENTINEL portal",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect(graph.getAsset(httpAsset.id)?.meta.product).toBeUndefined();

    // 3. Backend DB discovered via SQLi (recon/db) must not pollute :80 HTTP asset's product,
    //    and IS preserved in components alongside nginx with role="database".
    await tool.execute(
      "g-3",
      {
        content: "通过 UNION 错误确认后端数据库为 PostgreSQL",
        path: "recon/db",
        asset: httpAsset.id,
        product: "PostgreSQL",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect(graph.getAsset(httpAsset.id)?.meta.product).toBeUndefined();
    expect(graph.getAsset(httpAsset.id)?.meta.components).toEqual([
      { name: "nginx", role: "reverse-proxy" },
      { name: "PostgreSQL", role: "database" },
    ]);

    // 4. Blocked/rate-limit/error banners must not overwrite valid page title banner.
    await tool.execute(
      "g-4",
      {
        content: "触发限流返回 429",
        path: "infra/rate-limit",
        asset: httpAsset.id,
        banner: "429 Too Many Requests",
      },
      undefined,
      undefined,
      undefined as never,
    );
    await tool.execute(
      "g-5",
      {
        content: "随机路径返回 404",
        path: "negative/recon/routes",
        asset: httpAsset.id,
        banner: "JSON route-not-found response",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect(graph.getAsset(httpAsset.id)?.meta.banner).toBe("SENTINEL // Threat Intelligence Reports");

    // 5. Direct DB service endpoint (:5432) still records product=PostgreSQL cleanly.
    const dbRes = await tool.execute(
      "g-6",
      {
        content: "内网 PostgreSQL 数据库开放 5432 端口",
        path: "recon/internal",
        asset: "172.20.0.5:5432",
        product: "PostgreSQL",
        version: "16.2",
        banner: "PostgreSQL 16.2",
      },
      undefined,
      undefined,
      undefined as never,
    );
    const dbFact = graph.listFacts(task.id).find((f) => f.id === (dbRes.details as { factId: string }).factId);
    expect(graph.getAsset(dbFact!.assetId!)?.meta).toMatchObject({
      product: "PostgreSQL",
      version: "16.2",
      banner: "PostgreSQL 16.2",
    });
  });

  it("attaches scope boundary guidance on sweeping negative/* facts without concrete bounds", async () => {
    const { graph, task, resolveAsset } = setup();
    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-neg",
      resolveAsset,
    });

    const vague = await tool.execute(
      "neg-vague",
      {
        content: "目标后台无弱口令，未发现任何隐藏路由",
        path: "negative/auth/login",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect((vague.content[0] as { text: string }).text).toContain("[范围提示]");

    const concrete = await tool.execute(
      "neg-concrete",
      {
        content: "使用 ffuf -ac 配合 onelistforallmicro.txt 共 5000 条探测，全部返回 status=404，未发现任何隐藏路由",
        path: "negative/recon/routes",
      },
      undefined,
      undefined,
      undefined as never,
    );
    expect((concrete.content[0] as { text: string }).text).not.toContain("[范围提示]");
  });

  it("infers dynamic=true for volatile session artifact facts unless explicitly disabled", async () => {
    const { graph, task, resolveAsset } = setup();
    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-dyn",
      resolveAsset,
    });

    const sessionRes = await tool.execute(
      "dyn-session",
      {
        content: "已注册普通账号 testa07 并保存登录态至 artifacts/cookies.txt",
        path: "auth/session",
      },
      undefined,
      undefined,
      undefined as never,
    );
    const sessionFact = graph
      .listFacts(task.id)
      .find((f) => f.id === (sessionRes.details as { factId: string }).factId);
    expect(sessionFact?.dynamic).toBe(true);

    const staticCredRes = await tool.execute(
      "static-cred",
      {
        content: "通过 config.php 源码泄露拿到硬编码凭据 admin / admin123",
        path: "cred/admin",
      },
      undefined,
      undefined,
      undefined as never,
    );
    const staticCredFact = graph
      .listFacts(task.id)
      .find((f) => f.id === (staticCredRes.details as { factId: string }).factId);
    expect(staticCredFact?.dynamic).toBeUndefined();

    const optedOutRes = await tool.execute(
      "dyn-optout",
      {
        content: "已保存 cookie jar 至 artifacts/cj.txt",
        path: "auth/optout",
        dynamic: false,
      },
      undefined,
      undefined,
      undefined as never,
    );
    const optedOutFact = graph
      .listFacts(task.id)
      .find((f) => f.id === (optedOutRes.details as { factId: string }).factId);
    expect(optedOutFact?.dynamic).toBeUndefined();
  });

  it("rejects milestone=true on pure recon/* and challenge/* paths", async () => {
    const { graph, task, resolveAsset } = setup();
    const tool = createFactTool({
      graph,
      taskId: task.id,
      agentKey: "agent-recon",
      resolveAsset,
    });

    const reconRes = await tool.execute(
      "recon-milestone",
      {
        content: "探测到网关与框架版本指纹",
        path: "recon/fingerprint",
        milestone: true,
      },
      undefined,
      undefined,
      undefined as never,
    );
    const reconFact = graph
      .listFacts(task.id)
      .find((f) => f.id === (reconRes.details as { factId: string }).factId);
    expect(reconFact?.milestone).toBeUndefined();

    const chalRes = await tool.execute(
      "challenge-milestone",
      {
        content: "题目提示信息汇总",
        path: "challenge/meta",
        milestone: true,
      },
      undefined,
      undefined,
      undefined as never,
    );
    const chalFact = graph
      .listFacts(task.id)
      .find((f) => f.id === (chalRes.details as { factId: string }).factId);
    expect(chalFact?.milestone).toBeUndefined();
  });
});
