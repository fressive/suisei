import { useEffect, useMemo, useRef, useState } from "react";
import type cytoscape from "cytoscape";
import type { Core } from "cytoscape";
import { getAssetDetails, type Asset, type TaskGraph } from "../api.ts";
import type { GraphLayoutName, SelectedNode, UiPreferences } from "../state.ts";
import { IconFit, IconMinus, IconPlus, IconRefresh } from "./icons.tsx";

/**
 * Graph visualization.
 *
 * Two ideas from Cairn's lessons shape this (spec §8.4):
 *
 *  1. **Unclaimed Possibilities render as phantom nodes.** They have no
 *     `to_fact_id`, so there is no endpoint for a topological layout to
 *     anchor them to — without an explicit node they would simply not appear.
 *  2. **The layout degrades as the node count grows.** So Facts are grouped
 *     by `path` (a namespace label), and operators can filter by path, toggle
 *     reserved/asset/unclaimed nodes, and switch Cytoscape layouts.
 */

interface GraphViewProps {
  taskId?: string | null;
  graph: TaskGraph;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (next: UiPreferences) => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
}

interface NodeData {
  label: string;
  kind: "fact" | "possibility" | "goal" | "asset";
  path: string;
  detail: string;
  satisfied?: boolean;
  claimed?: boolean;
  concluded?: boolean;
}

interface GraphNode {
  group: "nodes";
  data: NodeData & { id: string };
  classes?: string;
}

interface GraphEdge {
  group: "edges";
  data: {
    id: string;
    source: string;
    target: string;
    label: string;
    path: string;
    concluded?: boolean;
  };
}

export interface PossibilityLike {
  id: string;
  description: string;
  owner: string | null;
  toFactId: string | null;
  toGoalId: string | null;
  path: string;
  sources?: string[];
  targets?: string[];
}

export function buildAssetElements(assets: readonly Asset[]): GraphNode[] {
  return assets.map((asset) => {
    const fp = getAssetDetails(asset);
    const bannerSummary = fp.banner ? truncateLabel(fp.banner, 36) : "";
    const detail = [asset.kind, asset.state, fp.label, bannerSummary].filter(Boolean).join(" / ");
    return {
      group: "nodes",
      data: {
        id: `asset:${asset.id}`,
        label: truncateLabel(asset.name, 32),
        kind: "asset",
        path: "",
        detail,
      },
    };
  });
}

export function buildPossibilityElements(params: {
  possibilities: PossibilityLike[];
  facts?: Array<{ id: string; discoveredBy: string | null }>;
  nodeIds: Set<string>;
  pathFilter?: string | null;
  showUnclaimed: boolean;
}): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const { possibilities, facts, nodeIds, pathFilter, showUnclaimed } = params;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (const possibility of possibilities) {
    const rawTargets: string[] = [];
    const factTargets =
      possibility.targets && possibility.targets.length > 0
        ? possibility.targets
        : possibility.toFactId
          ? [possibility.toFactId]
          : [];
    for (const factId of factTargets) {
      const cyId = `fact:${factId}`;
      if (!rawTargets.includes(cyId)) rawTargets.push(cyId);
    }
    if (possibility.toGoalId) {
      const goalCyId = `goal:${possibility.toGoalId}`;
      if (!rawTargets.includes(goalCyId)) rawTargets.push(goalCyId);
    }

    const isConcluded = rawTargets.length > 0;
    const visibleSources = (possibility.sources ?? [])
      .map((source) => `fact:${source}`)
      .filter((sourceCy) => nodeIds.has(sourceCy));

    if (isConcluded) {
      const visibleTargets = rawTargets.filter((targetId) => nodeIds.has(targetId));
      if (visibleTargets.length === 0) continue;

      if (pathFilter && possibility.path !== pathFilter) {
        // Under a Fact path filter, keep a cross-path Possibility when it bridges
        // visible nodes (source -> target or multi-target sibling hub), instead of
        // stranding filtered Facts as disconnected dots.
        const bridgesVisible =
          visibleTargets.length > 1 ||
          (visibleTargets.length === 1 && visibleSources.length > 0);
        if (!bridgesVisible) continue;
      }

      if (visibleTargets.length === 1) {
        const target = visibleTargets[0];
        if (!target) continue;
        for (const sourceCy of visibleSources) {
          edges.push({
            group: "edges",
            data: {
              id: `edge:${possibility.id}:${sourceCy.slice(5)}`,
              source: sourceCy,
              target,
              label: truncateLabel(possibility.description, 32),
              path: possibility.path,
            },
          });
        }
        continue;
      }

      const hubId = `pos:${possibility.id}`;
      nodeIds.add(hubId);
      nodes.push({
        group: "nodes",
        data: {
          id: hubId,
          label: truncateLabel(possibility.description),
          kind: "possibility",
          path: possibility.path,
          detail: `已收敛 · ${visibleTargets.length} 条结果`,
          concluded: true,
        },
      });
      for (const sourceCy of visibleSources) {
        edges.push({
          group: "edges",
          data: {
            id: `edge:${possibility.id}:in:${sourceCy.slice(5)}`,
            source: sourceCy,
            target: hubId,
            label: "",
            path: possibility.path,
            concluded: true,
          },
        });
      }
      for (const targetCy of visibleTargets) {
        edges.push({
          group: "edges",
          data: {
            id: `edge:${possibility.id}:out:${targetCy}`,
            source: hubId,
            target: targetCy,
            label: "",
            path: possibility.path,
            concluded: true,
          },
        });
      }
      continue;
    }

    if (!showUnclaimed && !possibility.owner) {
      continue;
    }
    const sourceIds = new Set(possibility.sources ?? []);
    const liveFacts =
      possibility.owner && facts?.length
        ? facts.filter((fact) => {
            if (sourceIds.has(fact.id) || fact.discoveredBy !== possibility.owner) return false;
            return nodeIds.has(`fact:${fact.id}`);
          })
        : [];
    if (
      pathFilter &&
      possibility.path !== pathFilter &&
      visibleSources.length === 0 &&
      liveFacts.length === 0
    ) {
      continue;
    }
    const posId = `pos:${possibility.id}`;
    nodeIds.add(posId);
    nodes.push({
      group: "nodes",
      data: {
        id: posId,
        label: truncateLabel(possibility.description),
        kind: "possibility",
        path: possibility.path,
        detail: possibility.owner ? `进行中: ${possibility.owner}` : "未认领",
        claimed: Boolean(possibility.owner),
      },
    });
    for (const sourceCy of visibleSources) {
      edges.push({
        group: "edges",
        data: {
          id: `edge:${possibility.id}:${sourceCy.slice(5)}`,
          source: sourceCy,
          target: posId,
          label: "",
          path: possibility.path,
        },
      });
    }
    for (const fact of liveFacts) {
      edges.push({
        group: "edges",
        data: {
          id: `edge:${possibility.id}:live:${fact.id}`,
          source: posId,
          target: `fact:${fact.id}`,
          label: "",
          path: possibility.path,
        },
      });
    }
  }

  return { nodes, edges };
}

type GraphElement = GraphNode | GraphEdge;

const COLORS = {
  fact: "#4a9db8",
  factReserved: "#7a6ea8",
  possibility: "#c98a4b",
  possibilityClaimed: "#d4a05f",
  goal: "#5aa87a",
  goalSatisfied: "#3d7a58",
  asset: "#8a8f98",
  edge: "#3a4150",
};

const NODE_LABEL_MAX_WIDTH = 120;
const GRAPH_FONT_FAMILY =
  '"Inter", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';

const STYLESHEET: cytoscape.StylesheetStyle[] = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-family": GRAPH_FONT_FAMILY,
      "font-size": 10,
      "line-height": 1.25,
      "text-wrap": "wrap",
      "text-overflow-wrap": "anywhere",
      "text-max-width": `${NODE_LABEL_MAX_WIDTH}px`,
      "text-valign": "bottom",
      "text-margin-y": 6,
      "text-background-color": "#11141b",
      "text-background-opacity": 0.9,
      "text-background-padding": "3px",
      "text-background-shape": "roundrectangle",
      color: "#d4d8e1",
      "background-color": COLORS.fact,
      "border-width": 1.5,
      "border-color": "#181c24",
      width: 26,
      height: 26,
      shape: "ellipse",
      "transition-property": "opacity, border-color, border-width",
      "transition-duration": 140,
    },
  },
  {
    selector: "node[kind = 'goal']",
    style: {
      "background-color": COLORS.goal,
      shape: "round-rectangle",
      width: 34,
      height: 20,
    },
  },
  {
    selector: "node[kind = 'goal'][satisfied]",
    style: {
      "background-color": COLORS.goalSatisfied,
      "border-color": COLORS.goal,
      "border-width": 2,
    },
  },
  {
    selector: "node[kind = 'asset']",
    style: {
      "background-color": COLORS.asset,
      shape: "diamond",
      width: 20,
      height: 20,
    },
  },
  {
    selector: "node[kind = 'possibility']",
    style: {
      "background-color": COLORS.possibility,
      "background-opacity": 0.45,
      "border-style": "dashed",
      "border-width": 2,
      "border-color": COLORS.possibility,
      shape: "round-diamond",
      width: 24,
      height: 24,
    },
  },
  {
    selector: "node[kind = 'possibility'][claimed]",
    style: {
      "background-opacity": 0.85,
      "background-color": COLORS.possibilityClaimed,
    },
  },
  {
    selector: "node[kind = 'possibility'][concluded]",
    style: {
      "background-color": COLORS.possibility,
      "background-opacity": 0.9,
      "border-style": "solid",
      "border-width": 1.5,
      "border-color": COLORS.possibility,
      shape: "diamond",
      width: 18,
      height: 18,
    },
  },
  {
    selector: "node.reserved",
    style: {
      "background-color": COLORS.factReserved,
    },
  },
  {
    selector: "edge",
    style: {
      width: 1.2,
      "line-color": COLORS.edge,
      "target-arrow-color": COLORS.edge,
      "target-arrow-shape": "triangle",
      "curve-style": "bezier",
      label: "data(label)",
      "font-family": GRAPH_FONT_FAMILY,
      "font-size": 8,
      "text-wrap": "wrap",
      "text-overflow-wrap": "anywhere",
      "text-max-width": "100px",
      color: "#6b7280",
      "text-rotation": "autorotate",
      "text-background-color": "#161a21",
      "text-background-opacity": 0.85,
      "text-background-padding": "2px",
    },
  },
  {
    selector: "edge[label = '']",
    style: {
      "line-style": "dashed",
      "line-color": "#2b313b",
    },
  },
  {
    selector: "edge[label = ''][concluded]",
    style: {
      "line-style": "solid",
      "line-color": "#3d4654",
      "target-arrow-color": "#3d4654",
    },
  },
  {
    selector: ":selected",
    style: {
      "border-color": "#67e8f9",
      "border-width": 2.5,
      "overlay-color": "#38bdf8",
      "overlay-opacity": 0.14,
      "overlay-padding": 7,
    },
  },
  {
    selector: ".dimmed",
    style: {
      opacity: 0.2,
      "text-opacity": 0.15,
    },
  },
];

function buildLayoutOptions(name: GraphLayoutName, nodeCount: number): cytoscape.LayoutOptions {
  if (name === "breadthfirst") {
    return {
      name: "breadthfirst",
      directed: true,
      animate: false,
      fit: false,
      padding: 48,
      spacingFactor: 1.85,
      avoidOverlap: true,
      nodeDimensionsIncludeLabels: true,
      boundingBox: {
        x1: 0,
        y1: 0,
        w: Math.max(960, nodeCount * 190),
        h: Math.max(520, nodeCount * 75),
      },
    };
  }
  if (name === "concentric") {
    return {
      name: "concentric",
      animate: false,
      fit: false,
      padding: 48,
      minNodeSpacing: 110,
      avoidOverlap: true,
      nodeDimensionsIncludeLabels: true,
    };
  }
  return {
    name: "cose",
    animate: false,
    fit: false,
    padding: 48,
    nodeDimensionsIncludeLabels: true,
    nodeRepulsion: () => 750_000,
    idealEdgeLength: () => 180,
    edgeElasticity: () => 120,
    nestingFactor: 1.2,
    gravity: 0.2,
    numIter: 1400,
    componentSpacing: 130,
    nodeOverlap: 64,
  };
}

/**
 * Estimate wrapped label pixel bounds deterministically (especially CJK labels
 * wrapped via `text-overflow-wrap: anywhere` at `NODE_LABEL_MAX_WIDTH`) so
 * overlap detection remains accurate even before Canvas paints the first frame.
 */
export function estimateLabelBounds(
  label: string,
  maxWidth = NODE_LABEL_MAX_WIDTH,
  fontSize = 10,
): { width: number; height: number } {
  const clean = label.trim();
  if (!clean) return { width: 0, height: 0 };

  let lines = 1;
  let lineWidth = 0;
  let maxSeenWidth = 0;
  for (const ch of clean) {
    if (ch === "\n") {
      maxSeenWidth = Math.max(maxSeenWidth, lineWidth);
      lines += 1;
      lineWidth = 0;
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    const chWidth = code >= 0x2e80 ? fontSize : fontSize * 0.62;
    if (lineWidth + chWidth > maxWidth && lineWidth > 0) {
      maxSeenWidth = Math.max(maxSeenWidth, lineWidth);
      lines += 1;
      lineWidth = chWidth;
    } else {
      lineWidth += chWidth;
    }
  }
  maxSeenWidth = Math.max(maxSeenWidth, lineWidth);
  return {
    width: Math.min(maxWidth, Math.ceil(maxSeenWidth)) + 8,
    height: Math.ceil(lines * fontSize * 1.3) + 8,
  };
}

interface CollisionBox {
  node: cytoscape.NodeSingular;
  x: number;
  y: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Deterministic bounding-box de-overlap pass after Cytoscape layout finishes.
 * Uses directional extents (since bottom-aligned labels extend further downward)
 * plus a rank-aware horizontal sweep for DAG rows so wrapped CJK labels stay spaced.
 */
export function resolveNodeOverlaps(
  cy: Core,
  layoutName: GraphLayoutName = "cose",
  padding = 24,
): boolean {
  const nodes = cy.nodes().toArray();
  if (nodes.length <= 1) return false;

  const items: CollisionBox[] = nodes.map((node) => {
    const pos = node.position();
    const bb = node.boundingBox({ includeLabels: true, includeOverlays: false });
    const kind = String(node.data("kind") ?? "fact");
    const shapeW = kind === "goal" ? 34 : kind === "asset" ? 20 : 26;
    const shapeH = kind === "goal" ? 20 : kind === "asset" ? 20 : 26;
    const labelEst = estimateLabelBounds(String(node.data("label") ?? ""));
    const halfLabelW = Math.max(shapeW / 2, labelEst.width / 2);

    const left = Math.max(pos.x - bb.x1, halfLabelW) + padding / 2;
    const right = Math.max(bb.x2 - pos.x, halfLabelW) + padding / 2;
    const top = Math.max(pos.y - bb.y1, shapeH / 2) + padding / 2;
    const bottom = Math.max(bb.y2 - pos.y, shapeH / 2 + 5 + labelEst.height) + padding / 2;

    return {
      node,
      x: pos.x,
      y: pos.y,
      left,
      right,
      top,
      bottom,
    };
  });

  const initialPositions = items.map((item) => ({ x: item.x, y: item.y }));

  // Stage 1: For hierarchical DAG layouts, sweep horizontal rows first so siblings on
  // the same depth stay horizontally aligned while clearing wide wrapped labels, and
  // enforce vertical clearance between consecutive rows.
  if (layoutName === "breadthfirst") {
    const sortedByY = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    const rows: CollisionBox[][] = [];
    for (const item of sortedByY) {
      const currentRow = rows[rows.length - 1];
      if (!currentRow || Math.abs(item.y - currentRow[0]!.y) > 36) {
        rows.push([item]);
      } else {
        currentRow.push(item);
      }
    }

    const rowGapX = 12;
    const rowGapY = 30;
    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      const originalMeanX = row.reduce((acc, item) => acc + item.x, 0) / row.length;
      const meanY = row.reduce((acc, item) => acc + item.y, 0) / row.length;
      for (let i = 0; i < row.length; i++) {
        row[i]!.y = meanY;
        if (i === 0) continue;
        const prev = row[i - 1]!;
        const curr = row[i]!;
        const minCenterX = prev.x + prev.right + rowGapX + curr.left;
        if (curr.x < minCenterX) {
          curr.x = minCenterX;
        }
      }
      const nextMeanX = row.reduce((acc, item) => acc + item.x, 0) / row.length;
      const recenterShift = originalMeanX - nextMeanX;
      for (const item of row) {
        item.x += recenterShift;
      }
    }

    for (let r = 1; r < rows.length; r++) {
      const prevRow = rows[r - 1]!;
      const currRow = rows[r]!;
      const prevBottom = Math.max(...prevRow.map((item) => item.y + item.bottom));
      const currTop = Math.min(...currRow.map((item) => item.y - item.top));
      const minAllowedTop = prevBottom + rowGapY;
      if (currTop < minAllowedTop) {
        const shiftY = minAllowedTop - currTop;
        for (let tail = r; tail < rows.length; tail++) {
          for (const item of rows[tail]!) {
            item.y += shiftY;
          }
        }
      }
    }
  }

  // Stage 2: General 2D asymmetric box de-overlap pass.
  const maxIterations = 120;
  for (let iter = 0; iter < maxIterations; iter++) {
    let iterMoved = false;
    for (let i = 0; i < items.length; i++) {
      const a = items[i]!;
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j]!;
        const aX1 = a.x - a.left;
        const aX2 = a.x + a.right;
        const bX1 = b.x - b.left;
        const bX2 = b.x + b.right;
        const overlapX = Math.min(aX2, bX2) - Math.max(aX1, bX1);
        if (overlapX <= 0) continue;

        const aY1 = a.y - a.top;
        const aY2 = a.y + a.bottom;
        const bY1 = b.y - b.top;
        const bY2 = b.y + b.bottom;
        const overlapY = Math.min(aY2, bY2) - Math.max(aY1, bY1);
        if (overlapY <= 0) continue;

        iterMoved = true;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
          const angle = i * 2.39996 + j * 0.7;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
        }

        const totalSpanX = a.left + a.right + b.left + b.right;
        const totalSpanY = a.top + a.bottom + b.top + b.bottom;
        const normX = overlapX / Math.max(1, totalSpanX);
        const normY = overlapY / Math.max(1, totalSpanY);
        const sameHorizontalBand = Math.abs(dy) < 18 && layoutName === "breadthfirst";

        if (sameHorizontalBand || normX < normY) {
          const dir = dx >= 0 ? 1 : -1;
          const shift = overlapX / 2 + 1.5;
          a.x -= dir * shift;
          b.x += dir * shift;
        } else {
          const dir = dy >= 0 ? 1 : -1;
          const shift = overlapY / 2 + 1.5;
          a.y -= dir * shift;
          b.y += dir * shift;
        }
      }
    }
    if (!iterMoved) break;
  }

  let changed = false;
  cy.batch(() => {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const prev = initialPositions[i]!;
      if (Math.abs(item.x - prev.x) > 1.5 || Math.abs(item.y - prev.y) > 1.5) {
        changed = true;
      }
      item.node.position({ x: item.x, y: item.y });
    }
  });
  return changed;
}

function parseCyId(id: string): SelectedNode {
  if (id.startsWith("fact:")) return { kind: "fact", id: id.slice(5) };
  if (id.startsWith("pos:")) return { kind: "possibility", id: id.slice(4) };
  if (id.startsWith("goal:")) return { kind: "goal", id: id.slice(5) };
  if (id.startsWith("asset:")) return { kind: "asset", id: id.slice(6) };
  return null;
}

function toCyId(node: NonNullable<SelectedNode>): string {
  if (node.kind === "possibility") return `pos:${node.id}`;
  return `${node.kind}:${node.id}`;
}

function truncateLabel(text: string, maxLen = 28): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function GraphView({
  taskId,
  graph,
  selectedNode,
  onSelectNode,
  uiPrefs,
  onUpdateUiPrefs,
  pathFilter,
  onChangePathFilter,
}: GraphViewProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cyRef = useRef<Core | null>(null);
  const onSelectRef = useRef(onSelectNode);
  onSelectRef.current = onSelectNode;

  const [cyReady, setCyReady] = useState(false);
  const [relayoutTick, setRelayoutTick] = useState(0);
  const lastLayoutSignatureRef = useRef<string>("");

  const availablePaths = useMemo(() => {
    const set = new Set<string>();
    for (const fact of graph.facts) {
      if (fact.path) set.add(fact.path);
    }
    for (const p of graph.possibilities) {
      if (p.path) set.add(p.path);
    }
    return [...set].sort();
  }, [graph.facts, graph.possibilities]);

  const { elements, topologySignature, hiddenReservedCount } = useMemo(() => {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const nodeIds = new Set<string>();
    let hiddenReserved = 0;

    for (const goal of graph.goals) {
      const id = `goal:${goal.id}`;
      nodeIds.add(id);
      nodes.push({
        group: "nodes",
        data: {
          id,
          label: truncateLabel(goal.description),
          kind: "goal",
          path: "__goal__",
          detail: `${goal.checkerKind}${goal.checkerName ? ` / ${goal.checkerName}` : ""}`,
          satisfied: goal.satisfied,
        },
      });
    }

    if (uiPrefs.showAssets) {
      for (const node of buildAssetElements(graph.assets)) {
        nodeIds.add(node.data.id);
        nodes.push(node);
      }
    }

    for (const fact of graph.facts) {
      const reserved = fact.path.startsWith("__");
      if (!uiPrefs.showReserved && reserved) {
        hiddenReserved += 1;
        continue;
      }
      if (pathFilter && fact.path !== pathFilter) {
        continue;
      }
      const id = `fact:${fact.id}`;
      nodeIds.add(id);
      nodes.push({
        group: "nodes",
        data: {
          id,
          label: truncateLabel(fact.content),
          kind: "fact",
          path: fact.path,
          detail: fact.path,
        },
        ...(reserved ? { classes: "reserved" } : {}),
      });
    }

    const possibilityElements = buildPossibilityElements({
      possibilities: graph.possibilities,
      facts: graph.facts,
      nodeIds,
      pathFilter,
      showUnclaimed: uiPrefs.showUnclaimed,
    });
    nodes.push(...possibilityElements.nodes);
    edges.push(...possibilityElements.edges);

    if (uiPrefs.showAssets) {
      for (const fact of graph.facts) {
        if (!fact.assetId) continue;
        const sourceCy = `fact:${fact.id}`;
        const targetCy = `asset:${fact.assetId}`;
        if (!nodeIds.has(sourceCy) || !nodeIds.has(targetCy)) continue;
        edges.push({
          group: "edges",
          data: {
            id: `asset-edge:${fact.id}`,
            source: sourceCy,
            target: targetCy,
            label: "",
            path: "",
          },
        });
      }
    }

    const allElements: GraphElement[] = [...nodes, ...edges];
    const sigIds = allElements
      .map((el) => el.data.id)
      .sort()
      .join("|");
    return {
      elements: allElements,
      topologySignature: `${taskId ?? ""}::${uiPrefs.layout}::${sigIds}`,
      hiddenReservedCount: hiddenReserved,
    };
  }, [
    graph,
    pathFilter,
    taskId,
    uiPrefs.layout,
    uiPrefs.showAssets,
    uiPrefs.showReserved,
    uiPrefs.showUnclaimed,
  ]);

  // Create the Cytoscape instance once; element updates are applied incrementally via batch().
  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    let cy: Core | null = null;
    let resizeObserver: ResizeObserver | null = null;

    // Cytoscape is ~400 kB. Load it lazily so the shell paints first.
    void (async () => {
      const { default: cytoscape } = await import("cytoscape");
      if (cancelled || !containerRef.current) return;
      cy = cytoscape({
        container: containerRef.current,
        elements: [],
        style: STYLESHEET,
        minZoom: 0.15,
        maxZoom: 3,
      });
      cyRef.current = cy;

      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          cy?.resize();
        });
        resizeObserver.observe(containerRef.current);
      }

      cy.on("tap", (event) => {
        if (event.target === cy) {
          onSelectRef.current(null);
        }
      });
      cy.on("tap", "node", (event) => {
        const parsed = parseCyId(event.target.id());
        onSelectRef.current(parsed);
      });

      setCyReady(true);
    })();

    return () => {
      cancelled = true;
      setCyReady(false);
      lastLayoutSignatureRef.current = "";
      resizeObserver?.disconnect();
      cy?.destroy();
      cyRef.current = null;
    };
  }, []);

  // Incrementally sync elements and only re-run layout on topology/layout changes.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !cyReady) return;

    const nextById = new Map(elements.map((el) => [el.data.id, el]));
    const toAdd: GraphElement[] = [];

    cy.batch(() => {
      cy.elements().forEach((existing) => {
        const nextEl = nextById.get(existing.id());
        if (!nextEl) {
          existing.remove();
          return;
        }
        existing.data(nextEl.data);
        if (nextEl.group === "nodes") {
          if (nextEl.classes === "reserved") {
            existing.addClass("reserved");
          } else {
            existing.removeClass("reserved");
          }
        }
      });

      for (const el of elements) {
        if (cy.getElementById(el.data.id).length === 0) {
          toAdd.push(el);
        }
      }
      if (toAdd.length > 0) {
        cy.add(toAdd as cytoscape.ElementDefinition[]);
      }
    });

    const fullSignature = `${topologySignature}::layout=${uiPrefs.layout}::relayout=${relayoutTick}`;
    let rafId: number | null = null;
    if (lastLayoutSignatureRef.current !== fullSignature) {
      lastLayoutSignatureRef.current = fullSignature;
      if (elements.length > 0) {
        const nodeCount = cy.nodes().length;
        cy.resize();
        const layout = cy.layout(buildLayoutOptions(uiPrefs.layout, nodeCount));
        layout.run();
        resolveNodeOverlaps(cy, uiPrefs.layout);
        if (uiPrefs.autoFit) {
          cy.fit(undefined, 52);
        }
        // Re-verify once after browser canvas paints wrapped font metrics.
        rafId = window.requestAnimationFrame(() => {
          if (cyRef.current !== cy || cy.destroyed()) return;
          cy.resize();
          if (resolveNodeOverlaps(cy, uiPrefs.layout) && uiPrefs.autoFit) {
            cy.fit(undefined, 52);
          }
        });
      }
    }
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [cyReady, elements, relayoutTick, topologySignature, uiPrefs.autoFit, uiPrefs.layout]);

  // Highlight selected node and its direct neighbourhood, dimming non-neighbours.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !cyReady) return;

    const cyId = selectedNode ? toCyId(selectedNode) : null;
    cy.batch(() => {
      cy.elements().removeClass("dimmed");
      cy.elements(":selected").unselect();
      if (!cyId) return;
      const target = cy.getElementById(cyId);
      if (target.length === 0) return;
      target.select();
      const neighbourhood = target.closedNeighborhood();
      cy.elements().difference(neighbourhood).addClass("dimmed");
    });
  }, [cyReady, elements, selectedNode]);

  const handleFit = (): void => {
    cyRef.current?.fit(undefined, 40);
  };

  const handleZoom = (factor: number): void => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.zoom({
      level: cy.zoom() * factor,
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  };

  const visibleNodeCount = elements.filter((el) => el.group === "nodes").length;

  return (
    // min-h-0 lets this shrink inside the flex column. Without it the
    // element's automatic minimum size is its content size, so the graph
    // would push the page taller than the viewport instead of scrolling
    // within it.
    <div className="suisei-canvas-grid relative min-h-0 flex-1 overflow-hidden rounded-xl border border-[var(--color-border)] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      <div ref={containerRef} className="h-full w-full" />

      {/* Top canvas control bar */}
      <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap items-center justify-between gap-2">
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/88 px-2 py-1 text-[11px] shadow-lg backdrop-blur-md">
          <select
            aria-label="图谱布局"
            value={uiPrefs.layout}
            onChange={(event) =>
              onUpdateUiPrefs({
                ...uiPrefs,
                layout: event.target.value as GraphLayoutName,
              })
            }
            className="h-6 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 text-[11px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none"
          >
            <option value="cose">力导向 (cose)</option>
            <option value="breadthfirst">层次树 (breadthfirst)</option>
            <option value="concentric">同心圆 (concentric)</option>
          </select>

          <select
            aria-label="按 Path 过滤"
            value={pathFilter}
            onChange={(event) => onChangePathFilter(event.target.value)}
            className="h-6 max-w-40 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 font-mono text-[10px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none"
          >
            <option value="">全部 Path ({availablePaths.length})</option>
            {availablePaths.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>

          <span className="h-3.5 w-px bg-[var(--color-border)]/80" />

          <TogglePill
            active={uiPrefs.showAssets}
            onClick={() => onUpdateUiPrefs({ ...uiPrefs, showAssets: !uiPrefs.showAssets })}
            label="资产"
          />
          <TogglePill
            active={uiPrefs.showReserved}
            onClick={() => onUpdateUiPrefs({ ...uiPrefs, showReserved: !uiPrefs.showReserved })}
            label="保留节点"
          />
          <TogglePill
            active={uiPrefs.showUnclaimed}
            onClick={() => onUpdateUiPrefs({ ...uiPrefs, showUnclaimed: !uiPrefs.showUnclaimed })}
            label="未认领方向"
          />
          <TogglePill
            active={uiPrefs.autoFit}
            onClick={() => onUpdateUiPrefs({ ...uiPrefs, autoFit: !uiPrefs.autoFit })}
            label="自动适配"
          />
        </div>

        <div className="pointer-events-auto flex items-center gap-0.5 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/88 p-1 text-[11px] shadow-lg backdrop-blur-md">
          <ToolbarButton onClick={() => setRelayoutTick((v) => v + 1)} title="重新计算布局">
            <IconRefresh size={12} />
            <span>重排</span>
          </ToolbarButton>
          <ToolbarButton onClick={handleFit} title="缩放适配全部节点">
            <IconFit size={12} />
            <span>适配</span>
          </ToolbarButton>
          <span className="mx-0.5 h-3.5 w-px bg-[var(--color-border)]/80" />
          <ToolbarButton onClick={() => handleZoom(1.25)} title="放大">
            <IconPlus size={12} />
          </ToolbarButton>
          <ToolbarButton onClick={() => handleZoom(0.8)} title="缩小">
            <IconMinus size={12} />
          </ToolbarButton>
        </div>
      </div>

      {/* Empty graph / filtered empty prompt */}
      {visibleNodeCount === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="suisei-card pointer-events-auto max-w-xs rounded-xl border border-[var(--color-border)] px-5 py-4 text-center shadow-xl">
            <p className="text-xs font-semibold text-[var(--color-text)]">当前视图无可展示节点</p>
            <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--color-muted)]">
              {pathFilter
                ? `当前 Path 过滤 "${pathFilter}" 下暂无节点。`
                : hiddenReservedCount > 0
                  ? `已隐藏 ${hiddenReservedCount} 个系统保留 Fact（如 __origin__）。`
                  : "可在右侧录入初始 Fact、声明 Possibility 或添加 Goal。"}
            </p>
            <div className="mt-3 flex justify-center gap-2">
              {pathFilter && (
                <button
                  type="button"
                  onClick={() => onChangePathFilter("")}
                  className="cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-panel-2)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)]"
                >
                  清除 Path 过滤
                </button>
              )}
              {!uiPrefs.showReserved && hiddenReservedCount > 0 && (
                <button
                  type="button"
                  onClick={() => onUpdateUiPrefs({ ...uiPrefs, showReserved: true })}
                  className="cursor-pointer rounded-md border border-[var(--color-accent)]/50 bg-[var(--color-accent)]/15 px-2.5 py-1 text-[11px] font-medium text-[var(--color-accent)]"
                >
                  显示保留节点
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Compact legend at bottom-left */}
      <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-3 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/85 px-3 py-1.5 text-[10px] text-[var(--color-muted)] shadow-md backdrop-blur-md">
        <LegendItem color={COLORS.fact} label="Fact" />
        {uiPrefs.showReserved && <LegendItem color={COLORS.factReserved} label="系统 Fact" />}
        <LegendItem color={COLORS.possibility} label="开放方向" dashed shape="diamond" />
        <LegendItem color={COLORS.possibility} label="已收敛推导" shape="diamond" />
        <LegendItem color={COLORS.goal} label="Goal" shape="rect" />
        {uiPrefs.showAssets && <LegendItem color={COLORS.asset} label="资产" shape="diamond" />}
        {selectedNode && (
          <button
            type="button"
            onClick={() => onSelectNode(null)}
            className="pointer-events-auto ml-1 cursor-pointer border-l border-[var(--color-border)] pl-2.5 font-mono text-[10px] text-[var(--color-accent)] hover:underline"
          >
            清除选中
          </button>
        )}
      </div>
    </div>
  );
}

function TogglePill({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[10px] font-medium transition-all ${
        active
          ? "border border-[var(--color-accent)]/45 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
          : "border border-transparent bg-[var(--color-panel)]/80 text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          active ? "bg-[var(--color-accent)]" : "bg-[var(--color-muted)]/40"
        }`}
      />
      <span>{label}</span>
    </button>
  );
}

function ToolbarButton({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[11px] font-medium text-[var(--color-text)] transition-colors hover:bg-[var(--color-panel-2)]"
    >
      {children}
    </button>
  );
}

function LegendItem({
  color,
  label,
  dashed = false,
  shape = "circle",
}: {
  color: string;
  label: string;
  dashed?: boolean;
  shape?: "circle" | "diamond" | "rect";
}): React.ReactElement {
  const shapeClass =
    shape === "diamond"
      ? "rotate-45 rounded-[1px]"
      : shape === "rect"
        ? "rounded-[2px]"
        : "rounded-full";
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className={`inline-block h-2 w-2 ${shapeClass}`}
        style={{
          backgroundColor: dashed ? "transparent" : color,
          border: `1.5px ${dashed ? "dashed" : "solid"} ${color}`,
        }}
      />
      <span>{label}</span>
    </span>
  );
}
