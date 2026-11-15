import cytoscape from "cytoscape";
import { describe, expect, it } from "vitest";
import { estimateLabelBounds, resolveNodeOverlaps } from "../components/GraphView.tsx";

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
