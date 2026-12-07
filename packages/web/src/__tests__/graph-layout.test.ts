import cytoscape from "cytoscape";
import { describe, expect, it } from "vitest";
import { isBreakthroughFact } from "../api.ts";
import {
  estimateLabelBounds,
  filterElementsByBreakthroughPaths,
  resolveNodeOverlaps,
} from "../components/GraphView.tsx";

describe("GraphView Chinese label wrapping & de-overlap", () => {
  it("keeps wide Chinese DAG nodes and wrapped bottom labels non-overlapping in breadthfirst and cose", () => {
    const sampleElements: cytoscape.ElementDefinition[] = [
      {
        group: "nodes",
        data: {
          id: "fact:origin",
          kind: "fact",
          label: "某企业内部门户在边界部署了 Web 防护设备，其后端登录业务仍存在可被利用的弱点。",
        },
      },
      {
        group: "nodes",
        data: { id: "fact:goal_hint", kind: "fact", label: "已掌握 e1-01 的 flag" },
      },
      {
        group: "nodes",
        data: {
          id: "fact:container",
          kind: "fact",
          label: "靶场容器已就绪，入口地址 10.0.179.200:80",
        },
      },
      {
        group: "nodes",
        data: { id: "fact:meta", kind: "fact", label: "难度 medium，满分 250，共 1 个目标" },
      },
      {
        group: "nodes",
        data: { id: "goal:1", kind: "goal", label: "取得 e1-01 的 flag" },
      },
      {
        group: "nodes",
        data: {
          id: "pos:1",
          kind: "possibility",
          label: "对发现的登录业务开展差异化枚举测试，重点覆盖异常响应与认证绕过",
        },
      },
      {
        group: "nodes",
        data: {
          id: "pos:2",
          kind: "possibility",
          label: "检索静态资源 JavaScript 与 API，并分析隐藏路由和硬编码凭据",
        },
      },
      {
        group: "nodes",
        data: {
          id: "pos:3",
          kind: "possibility",
          label: "系统测试当前接口或业务流程中的越权与权限控制缺陷，定位管理员凭据",
        },
      },
      {
        group: "nodes",
        data: { id: "asset:1", kind: "asset", label: "10.0.179.200:80" },
      },
      { group: "edges", data: { id: "e1", source: "fact:origin", target: "pos:1" } },
      { group: "edges", data: { id: "e2", source: "fact:origin", target: "pos:2" } },
      { group: "edges", data: { id: "e3", source: "fact:origin", target: "pos:3" } },
      { group: "edges", data: { id: "e4", source: "fact:container", target: "pos:3" } },
      { group: "edges", data: { id: "e5", source: "fact:meta", target: "asset:1" } },
    ];

    for (const layoutName of ["breadthfirst", "cose"] as const) {
      const cy = cytoscape({
        headless: true,
        elements: sampleElements,
      });

      cy.layout({
        name: layoutName,
        animate: false,
        fit: false,
        ...(layoutName === "breadthfirst"
          ? {
              directed: true,
              boundingBox: { x1: 0, y1: 0, w: 1600, h: 600 },
              spacingFactor: 1.85,
              avoidOverlap: true,
            }
          : {}),
      }).run();

      resolveNodeOverlaps(cy, layoutName);

      const boxes = cy.nodes().map((node) => {
        const pos = node.position();
        const kind = String(node.data("kind") ?? "fact");
        const shapeW = kind === "goal" ? 34 : kind === "asset" ? 20 : 26;
        const shapeH = kind === "goal" ? 20 : kind === "asset" ? 20 : 26;
        const label = estimateLabelBounds(String(node.data("label") ?? ""));
        const halfW = Math.max(shapeW / 2, label.width / 2);
        return {
          id: node.id(),
          x1: pos.x - halfW,
          x2: pos.x + halfW,
          y1: pos.y - shapeH / 2,
          y2: pos.y + shapeH / 2 + 5 + label.height,
        };
      });

      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          const overlapX = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
          const overlapY = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
          const overlaps = overlapX > 0 && overlapY > 0;
          expect(
            overlaps,
            `${layoutName}: ${a.id} and ${b.id} overlap (${overlapX.toFixed(1)} x ${overlapY.toFixed(1)})`,
          ).toBe(false);
        }
      }

      cy.destroy();
    }
  });
});

describe("Breakthrough Fact highlighting & path filtering", () => {
  it("recognizes explicit milestone facts and accepted validation facts while excluding negative/infra/reserved paths", () => {
    expect(isBreakthroughFact({ path: "exploit/rce", content: "got shell", milestone: true })).toBe(
      true,
    );
    expect(isBreakthroughFact({ path: "exploit/rce", content: "got shell" })).toBe(false);
    expect(
      isBreakthroughFact({ path: "negative/vuln/rce", content: "failed", milestone: true }),
    ).toBe(false);
    expect(
      isBreakthroughFact({ path: "blocked/edge", content: "waf blocked", milestone: true }),
    ).toBe(false);
    expect(isBreakthroughFact({ path: "__origin__", content: "origin", milestone: true })).toBe(
      false,
    );
    expect(
      isBreakthroughFact({
        path: "validation/goal_1",
        content: "checker 判定 goal_1 已满足，获得 500 分",
      }),
    ).toBe(true);
    expect(
      isBreakthroughFact({
        path: "validation/goal_1",
        content: "checker 判定 goal_1 未满足，flag 错误",
      }),
    ).toBe(false);
  });

  it("keeps only ancestors, descendants, and attached assets on paths containing a breakthrough fact", () => {
    const elements: Parameters<typeof filterElementsByBreakthroughPaths>[0] = [
      {
        group: "nodes",
        data: { id: "fact:origin", kind: "fact", path: "__origin__", label: "Origin", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "fact:recon", kind: "fact", path: "surface/api", label: "API", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "pos:hub", kind: "possibility", path: "surface/probe", label: "Probe", detail: "", concluded: true },
      },
      {
        group: "nodes",
        data: {
          id: "fact:bt",
          kind: "fact",
          path: "exploit/sqli",
          label: "★ SQLi",
          detail: "",
          breakthrough: true,
        },
        classes: "breakthrough",
      },
      {
        group: "nodes",
        data: { id: "fact:dead_sibling", kind: "fact", path: "negative/xss", label: "No XSS", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "fact:noise_branch", kind: "fact", path: "surface/ports", label: "Ports", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "pos:next", kind: "possibility", path: "exploit/dblink", label: "dblink", detail: "", claimed: true },
      },
      {
        group: "nodes",
        data: { id: "fact:down", kind: "fact", path: "cred/vault", label: "DB Creds", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "goal:1", kind: "goal", path: "__goal__", label: "Flag", detail: "", satisfied: true },
      },
      {
        group: "nodes",
        data: { id: "goal:unreached", kind: "goal", path: "__goal__", label: "Other", detail: "", satisfied: false },
      },
      {
        group: "nodes",
        data: { id: "asset:target", kind: "asset", path: "", label: "target", detail: "" },
      },
      {
        group: "nodes",
        data: { id: "asset:noise", kind: "asset", path: "", label: "noise", detail: "" },
      },
      // Causal edges
      { group: "edges", data: { id: "e1", source: "fact:origin", target: "fact:recon", path: "", label: "" } },
      { group: "edges", data: { id: "e2", source: "fact:recon", target: "pos:hub", path: "", label: "", concluded: true } },
      { group: "edges", data: { id: "e3", source: "pos:hub", target: "fact:bt", path: "", label: "", concluded: true } },
      { group: "edges", data: { id: "e4", source: "pos:hub", target: "fact:dead_sibling", path: "", label: "", concluded: true } },
      { group: "edges", data: { id: "e5", source: "fact:origin", target: "fact:noise_branch", path: "", label: "" } },
      { group: "edges", data: { id: "e6", source: "fact:bt", target: "pos:next", path: "", label: "" } },
      { group: "edges", data: { id: "e7", source: "pos:next", target: "fact:down", path: "", label: "" } },
      { group: "edges", data: { id: "e8", source: "fact:down", target: "goal:1", path: "", label: "" } },
      // Asset attachment edges (must follow kept facts, not act as causal bridges)
      { group: "edges", data: { id: "asset-edge:recon", source: "fact:recon", target: "asset:target", path: "", label: "" } },
      { group: "edges", data: { id: "asset-edge:noise", source: "fact:noise_branch", target: "asset:noise", path: "", label: "" } },
    ];

    const filtered = filterElementsByBreakthroughPaths(elements, new Set(["fact:bt"]));
    const nodeIds = new Set(
      filtered.filter((el) => el.group === "nodes").map((el) => el.data.id),
    );
    const edgeIds = new Set(
      filtered.filter((el) => el.group === "edges").map((el) => el.data.id),
    );

    expect(nodeIds).toEqual(
      new Set(["fact:origin", "fact:recon", "pos:hub", "fact:bt", "pos:next", "fact:down", "goal:1", "asset:target"]),
    );
    expect(edgeIds).toEqual(new Set(["e1", "e2", "e3", "e6", "e7", "e8", "asset-edge:recon"]));
    expect(nodeIds.has("fact:dead_sibling")).toBe(false);
    expect(nodeIds.has("fact:noise_branch")).toBe(false);
    expect(nodeIds.has("goal:unreached")).toBe(false);
    expect(nodeIds.has("asset:noise")).toBe(false);

    expect(filterElementsByBreakthroughPaths(elements, new Set())).toEqual([]);
  });
});
