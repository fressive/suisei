import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { commitCandidates } from "../orchestrator/commit-candidates.ts";
import type { Repositories } from "../repositories/interfaces.ts";

/**
 * Committing a Subagent's candidates.
 *
 * The regression this file guards: an agent's new direction cites the facts
 * it discovered in the same turn. Those facts are not in the graph when the
 * direction is validated, so validating first dropped the direction — and
 * with it the agent's reasoning.
 *
 * In the live database that left 170 of 226 facts with no causal edge.
 */
describe("commitCandidates", () => {
  let db: Database;
  let repos: Repositories;
  let graph: GraphService;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "起始描述",
      goals: [],
    });
    return { task, project };
  };

  const commit = (taskId: string, text: string) =>
    commitCandidates({
      graph,
      repos,
      taskId,
      agentKey: "agent_1",
      text,
      resolveAsset: (reference, details) =>
        graph.createAsset({
          projectId: graph.getTask(taskId)!.projectId,
          kind: "host",
          name: reference,
          ...(details?.product ? { product: details.product } : {}),
          ...(details?.version ? { version: details.version } : {}),
          ...(details?.banner ? { banner: details.banner } : {}),
        }),
    });

  it("keeps a direction whose source is a fact from the same turn", async () => {
    const { task } = setup();

    // The agent reports a fact and a direction that cites it. The fact does
    // not exist yet when the direction is written.
    const content = "WAF 可用反斜杠拆词绕过";
    const derivedId = graph.factId(task.id, content);

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [{ content, path: "exploit/waf-bypass" }],
        possibilities: [
          {
            from: [derivedId],
            description: "利用 WAF 绕过拿 shell",
            path: "exploit/cmd",
          },
        ],
      }),
    );

    // The fact landed.
    expect(result.written).toHaveLength(1);
    expect(result.written[0]?.content).toBe(content);

    // And so did the direction, with the fact as its source.
    expect(result.rejections).toEqual([]);
    expect(result.possibilities).toHaveLength(1);

    const possibility = graph.getPossibility(result.possibilities[0]!)!;
    expect(possibility.toFactId).toBeNull();
    expect(possibility.creator).toBe("agent_1");

    // The edge exists — this is what was missing.
    const stored = graph.listPossibilities(task.id)[0]!;
    expect(stored.sources).toEqual([derivedId]);
  });

  it("keeps a direction whose source is a fact from an earlier turn", async () => {
    const { task } = setup();
    const earlier = graph.addFact({
      taskId: task.id,
      content: "入口 nginx 使用自定义正则 WAF",
      path: "recon",
    })!;

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [{ content: "反斜杠可以拆词绕过", path: "exploit" }],
        possibilities: [{ from: [earlier.id], description: "测试 WAF 绕过", path: "exploit" }],
      }),
    );

    expect(result.rejections).toEqual([]);
    expect(result.possibilities).toHaveLength(1);
    const stored = graph.listPossibilities(task.id)[0]!;
    expect(stored.sources).toEqual([earlier.id]);
  });

  it("supports a hyperedge: one direction from several facts", async () => {
    const { task } = setup();
    const a = graph.addFact({ taskId: task.id, content: "面板是单路由 PHP", path: "recon" })!;
    const b = graph.addFact({ taskId: task.id, content: "后端执行 shell_exec", path: "vuln" })!;

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [],
        possibilities: [
          {
            from: [a.id, b.id],
            description: "验证命令注入",
            path: "vuln/cmd",
          },
        ],
      }),
    );

    expect(result.possibilities).toHaveLength(1);
    const stored = graph.listPossibilities(task.id)[0]!;
    expect(new Set(stored.sources)).toEqual(new Set([a.id, b.id]));
  });

  it("reports a direction whose source cannot be resolved", async () => {
    const { task } = setup();

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [],
        possibilities: [{ from: ["不存在的id"], description: "无从谈起的方向", path: "x" }],
      }),
    );

    expect(result.possibilities).toHaveLength(0);
    expect(result.rejections).toHaveLength(1);
    expect(result.rejections[0]?.reason).toContain("无法解析");
  });

  it("still lands the facts when the direction is rejected", async () => {
    const { task } = setup();

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [{ content: "有效事实", path: "recon" }],
        possibilities: [{ from: ["不存在的id"], description: "坏方向", path: "x" }],
      }),
    );

    expect(result.written).toHaveLength(1);
    expect(result.rejections).toHaveLength(1);
  });

  it("returns nothing for an unparseable reply", async () => {
    const { task } = setup();
    const result = await commit(task.id, "这不是 JSON");
    expect(result.written).toHaveLength(0);
    expect(result.possibilities).toHaveLength(0);
  });

  it("enriches linked asset meta with product, version, and banner from candidate facts", async () => {
    const { task, project } = setup();
    const existing = graph.createAsset({
      projectId: project.id,
      kind: "host",
      name: "10.0.0.8:80",
      state: "alive",
      meta: { unique_code: "b-01" },
    });

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [
          {
            content: "目标运行 Apache httpd 2.4.54",
            path: "recon/http",
            asset: "10.0.0.8:80",
            product: "Apache httpd",
            version: "2.4.54",
            banner: "<title>Apache2 Ubuntu Default Page</title>",
          },
        ],
        possibilities: [],
      }),
    );

    expect(result.written).toHaveLength(1);
    expect(result.written[0]?.assetId).toBe(existing.id);
    expect(graph.getAsset(existing.id)?.meta).toEqual({
      unique_code: "b-01",
      product: "Apache httpd",
      version: "2.4.54",
      banner: "Apache2 Ubuntu Default Page",
    });
  });

  it("deduplicates candidate possibilities sharing path or overlap with open/active directions", async () => {
    const { task } = setup();
    const seed = graph.addFact({
      taskId: task.id,
      content: "download.php 存在 LFI",
      path: "vuln/lfi",
    })!;
    const existing = graph.declarePossibility({
      taskId: task.id,
      description: "用 LFI 读取 flag 与配置",
      from: [seed.id],
      path: "harvest/read",
      creator: "chain-rules",
    });
    repos.possibilities.claim(existing.id, "agent_0", "2026-01-01T00:00:00.000Z");

    const result = await commit(
      task.id,
      JSON.stringify({
        facts: [{ content: "发现 /etc/hosts 可读", path: "recon/hosts" }],
        possibilities: [
          {
            from: [seed.id],
            description: "继续用 LFI 读取系统配置",
            path: "harvest/read",
          },
          {
            from: [seed.id],
            description: "测试 172.20.0.3 运维面板认证绕过",
            path: "lateral/ops-panel",
          },
          {
            from: [seed.id],
            description: "再次测试 172.20.0.3 运维面板",
            path: "lateral/ops-panel",
          },
        ],
      }),
    );

    expect(result.rejections).toEqual([]);
    expect(result.possibilities).toHaveLength(1);
    const allPaths = graph.listPossibilities(task.id).map((p) => p.path);
    expect(allPaths).toEqual(["harvest/read", "lateral/ops-panel"]);
  });
});
