import { useEffect, useMemo, useRef, useState } from "react";
import type cytoscape from "cytoscape";
import type { Core } from "cytoscape";
import {
  getAssetDetails,
  isBreakthroughFact,
  type Asset,
  type PossibilityCostProfile,
  type TaskGraph,
} from "../api.ts";
import type {
  GraphLayoutName,
  PathLayoutDirection,
  SelectedNode,
  UiPreferences,
} from "../state.ts";
import { IconChevronDown, IconFit, IconMinus, IconPlus, IconRefresh } from "./icons.tsx";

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
  selectedFactIds?: readonly string[];
  onSelectNode: (node: SelectedNode) => void;
  onToggleFactSelection?: (factId: string) => void;
  onClearSelection?: () => void;
  onOpenInspector?: () => void;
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
  breakthrough?: boolean;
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
  dormantAt?: string | null;
  dormantReason?: string | null;
  sources?: string[];
  targets?: string[];
  costProfile?: PossibilityCostProfile;
}

export function buildAssetElements(assets: readonly Asset[]): GraphNode[] {
  return assets.map((asset) => {
    const fp = getAssetDetails(asset);
    const bannerSummary = fp.banner ? truncateLabel(fp.banner, 36) : "";
    const compSummary =
      fp.components.length > 0
        ? truncateLabel(
            fp.components.map((c) => (c.version ? `${c.name} ${c.version}` : c.name)).join("+"),
            32,
          )
        : "";
    const detail = [asset.kind, asset.state, fp.label || compSummary, bannerSummary]
      .filter(Boolean)
      .join(" / ");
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
          visibleTargets.length > 1 || (visibleTargets.length === 1 && visibleSources.length > 0);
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
      const costHint = possibility.costProfile?.expectedCost
        ? ` · cost:${possibility.costProfile.expectedCost}`
        : "";
      const dormantHint = possibility.dormantAt
        ? possibility.dormantReason
          ? `已冻结: ${possibility.dormantReason}`
          : "已冻结待命"
        : null;
      nodes.push({
        group: "nodes",
        data: {
          id: posId,
          label: truncateLabel(possibility.description),
          kind: "possibility",
          path: possibility.path,
          detail: `${dormantHint ?? (possibility.owner ? `进行中: ${possibility.owner}` : "未认领")}${costHint}`,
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

/**
 * Collect the merged ancestor derivation paths (all upstream nodes and incoming
 * derivation edges) that lead to any node in `targetCyIds` within the visible graph.
 */
export function collectAncestorDerivationPaths(
  elements: readonly GraphElement[],
  targetCyIds: readonly string[],
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  if (targetCyIds.length === 0) return { nodeIds, edgeIds };

  const visibleNodeIds = new Set<string>();
  const incomingByTarget = new Map<string, Array<{ id: string; source: string }>>();

  for (const el of elements) {
    if (el.group === "nodes") {
      visibleNodeIds.add(el.data.id);
    } else {
      const entry = { id: el.data.id, source: el.data.source };
      const list = incomingByTarget.get(el.data.target);
      if (list) {
        list.push(entry);
      } else {
        incomingByTarget.set(el.data.target, [entry]);
      }
    }
  }

  const queue: string[] = [];
  for (const targetCyId of targetCyIds) {
    if (!visibleNodeIds.has(targetCyId) || nodeIds.has(targetCyId)) continue;
    nodeIds.add(targetCyId);
    queue.push(targetCyId);
  }
  if (queue.length === 0) {
    return { nodeIds, edgeIds };
  }

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    const incoming = incomingByTarget.get(current);
    if (!incoming) continue;
    for (const edge of incoming) {
      edgeIds.add(edge.id);
      if (visibleNodeIds.has(edge.source) && !nodeIds.has(edge.source)) {
        nodeIds.add(edge.source);
        queue.push(edge.source);
      }
    }
  }

  return { nodeIds, edgeIds };
}

/**
 * Collect the full ancestor derivation path (all upstream nodes and incoming
 * derivation edges) that leads to `targetCyId` within the visible graph.
 */
export function collectAncestorDerivationPath(
  elements: readonly GraphElement[],
  targetCyId: string,
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  return collectAncestorDerivationPaths(elements, [targetCyId]);
}

/**
 * Keep only nodes and edges lying on directed causal paths that pass through
 * at least one Breakthrough Fact (ancestors leading into any breakthrough plus
 * descendants deriving from it, together with attached asset nodes/edges).
 */
export function filterElementsByBreakthroughPaths(
  elements: readonly GraphElement[],
  breakthroughNodeIds: ReadonlySet<string>,
): GraphElement[] {
  if (breakthroughNodeIds.size === 0) return [];

  const visibleNodeIds = new Set<string>();
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const assetEdges: GraphEdge[] = [];

  for (const el of elements) {
    if (el.group === "nodes") {
      visibleNodeIds.add(el.data.id);
      continue;
    }
    if (el.data.id.startsWith("asset-edge:")) {
      assetEdges.push(el);
      continue;
    }
    const { source, target } = el.data;
    const outList = outgoing.get(source);
    if (outList) outList.push(target);
    else outgoing.set(source, [target]);

    const inList = incoming.get(target);
    if (inList) inList.push(source);
    else incoming.set(target, [source]);
  }

  const keptNodeIds = new Set<string>();
  const ancestorsQueue: string[] = [];
  const descendantsQueue: string[] = [];

  for (const id of breakthroughNodeIds) {
    if (!visibleNodeIds.has(id)) continue;
    keptNodeIds.add(id);
    ancestorsQueue.push(id);
    descendantsQueue.push(id);
  }
  if (keptNodeIds.size === 0) return [];

  const seenAncestors = new Set<string>(ancestorsQueue);
  for (let head = 0; head < ancestorsQueue.length; head += 1) {
    const cur = ancestorsQueue[head]!;
    for (const parent of incoming.get(cur) ?? []) {
      if (!visibleNodeIds.has(parent) || seenAncestors.has(parent)) continue;
      seenAncestors.add(parent);
      keptNodeIds.add(parent);
      ancestorsQueue.push(parent);
    }
  }

  const seenDescendants = new Set<string>(descendantsQueue);
  for (let head = 0; head < descendantsQueue.length; head += 1) {
    const cur = descendantsQueue[head]!;
    for (const child of outgoing.get(cur) ?? []) {
      if (!visibleNodeIds.has(child) || seenDescendants.has(child)) continue;
      seenDescendants.add(child);
      keptNodeIds.add(child);
      descendantsQueue.push(child);
    }
  }

  for (const edge of assetEdges) {
    if (keptNodeIds.has(edge.data.source) && visibleNodeIds.has(edge.data.target)) {
      keptNodeIds.add(edge.data.target);
    }
  }

  return elements.filter((el) => {
    if (el.group === "nodes") return keptNodeIds.has(el.data.id);
    return keptNodeIds.has(el.data.source) && keptNodeIds.has(el.data.target);
  });
}

interface NodeVisualExtent {
  halfW: number;
  aboveH: number;
  belowH: number;
}

function getNodeVisualExtent(node: GraphNode | undefined): NodeVisualExtent {
  if (!node) {
    return { halfW: 24, aboveH: 18, belowH: 36 };
  }
  const kind = node.data.kind;
  const shapeW =
    kind === "goal"
      ? 34
      : kind === "asset"
        ? 20
        : kind === "possibility" && node.data.concluded
          ? 18
          : kind === "fact" && node.data.breakthrough
            ? 32
            : 26;
  const shapeH =
    kind === "goal"
      ? 20
      : kind === "asset"
        ? 20
        : kind === "possibility" && node.data.concluded
          ? 18
          : kind === "fact" && node.data.breakthrough
            ? 32
            : 26;
  const labelEst = estimateLabelBounds(node.data.label);
  return {
    halfW: Math.max(shapeW / 2, labelEst.width / 2) + 8,
    aboveH: shapeH / 2 + 6,
    belowH: shapeH / 2 + 6 + labelEst.height + 6,
  };
}

const MAX_NODES_PER_LAYER_BAND = 5;

/**
 * Solve minimum-displacement 1D coordinates `x[i]` satisfying
 * `x[i] - x[i - 1] >= halfAfter[i - 1] + gap + halfBefore[i]` via O(n)
 * Pool Adjacent Violators (PAV), preventing rightward/downward cluster drift.
 */
function packBandCoordinates(
  desired: readonly number[],
  halfBefore: readonly number[],
  halfAfter: readonly number[],
  gap: number,
): number[] {
  const n = desired.length;
  if (n === 0) return [];
  if (n === 1) return [desired[0]!];

  const offsets = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    offsets[i] = offsets[i - 1]! + halfAfter[i - 1]! + gap + halfBefore[i]!;
  }

  const blocks: Array<{ sum: number; count: number }> = [];
  for (let i = 0; i < n; i += 1) {
    blocks.push({ sum: desired[i]! - offsets[i]!, count: 1 });
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1]!;
      const prev = blocks[blocks.length - 2]!;
      if (prev.sum / prev.count <= last.sum / last.count) break;
      prev.sum += last.sum;
      prev.count += last.count;
      blocks.pop();
    }
  }

  const result = new Array<number>(n);
  let idx = 0;
  for (const block of blocks) {
    const mean = block.sum / block.count;
    for (let k = 0; k < block.count; k += 1) {
      result[idx] = mean + offsets[idx]!;
      idx += 1;
    }
  }
  return result;
}

function splitLayerIntoBands(layer: readonly string[], maxPerBand: number): string[][] {
  if (layer.length <= maxPerBand) return [[...layer]];
  const bandCount = Math.ceil(layer.length / maxPerBand);
  const baseSize = Math.floor(layer.length / bandCount);
  const extra = layer.length % bandCount;
  const bands: string[][] = [];
  let cursor = 0;
  for (let b = 0; b < bandCount; b += 1) {
    const size = baseSize + (b < extra ? 1 : 0);
    bands.push(layer.slice(cursor, cursor + size));
    cursor += size;
  }
  return bands;
}

export interface DerivationPathLayoutResult {
  positions: Map<string, { x: number; y: number }>;
  depthById: Map<string, number>;
  skipEdgeCurves: Map<string, number>;
}

/**
 * Lay out highlighted derivation-path nodes in clean topological layers
 * (top-to-bottom "tb" or left-to-right "lr"), wrapping wide layers into
 * sub-bands, centering branches via PAV, and bowing skip-layer edges outward.
 */
export function computeDerivationPathLayout(
  elements: readonly GraphElement[],
  nodeIds: ReadonlySet<string>,
  edgeIds: ReadonlySet<string>,
  direction: PathLayoutDirection = "tb",
): DerivationPathLayoutResult {
  const positions = new Map<string, { x: number; y: number }>();
  const depthById = new Map<string, number>();
  const skipEdgeCurves = new Map<string, number>();
  if (nodeIds.size === 0) return { positions, depthById, skipEdgeCurves };
  if (nodeIds.size === 1) {
    const [onlyId] = nodeIds;
    if (onlyId) {
      positions.set(onlyId, { x: 0, y: 0 });
      depthById.set(onlyId, 0);
    }
    return { positions, depthById, skipEdgeCurves };
  }

  const nodeMap = new Map<string, GraphNode>();
  const orderIndex = new Map<string, number>();
  const rawOutgoing = new Map<string, string[]>();
  const rawInDegree = new Map<string, number>();
  const pathEdges: GraphEdge[] = [];

  for (const id of nodeIds) {
    rawOutgoing.set(id, []);
    rawInDegree.set(id, 0);
  }

  let idx = 0;
  for (const el of elements) {
    if (el.group === "nodes") {
      if (nodeIds.has(el.data.id)) {
        nodeMap.set(el.data.id, el);
        orderIndex.set(el.data.id, idx++);
      }
      continue;
    }
    if (!edgeIds.has(el.data.id)) continue;
    pathEdges.push(el);
    const { source, target } = el.data;
    if (source === target || !nodeIds.has(source) || !nodeIds.has(target)) continue;
    const outs = rawOutgoing.get(source)!;
    if (!outs.includes(target)) {
      outs.push(target);
      rawInDegree.set(target, (rawInDegree.get(target) ?? 0) + 1);
    }
  }

  // Break any cycles cleanly via DFS so topological layering always succeeds.
  const orderedIds = [...nodeIds].sort(
    (a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0),
  );
  const dfsRoots = [
    ...orderedIds.filter((id) => (rawInDegree.get(id) ?? 0) === 0),
    ...orderedIds.filter((id) => (rawInDegree.get(id) ?? 0) > 0),
  ];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const dagChildren = new Map<string, string[]>();
  const dagParents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of orderedIds) {
    dagChildren.set(id, []);
    dagParents.set(id, []);
    inDegree.set(id, 0);
  }

  const dfs = (u: string): void => {
    visited.add(u);
    visiting.add(u);
    for (const v of rawOutgoing.get(u) ?? []) {
      if (visiting.has(v)) continue;
      dagChildren.get(u)!.push(v);
      dagParents.get(v)!.push(u);
      inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
      if (!visited.has(v)) {
        dfs(v);
      }
    }
    visiting.delete(u);
  };

  for (const root of dfsRoots) {
    if (!visited.has(root)) dfs(root);
  }

  // Kahn topological sort + longest-path layering.
  const topoOrder: string[] = [];
  const queue: string[] = [];
  for (const id of orderedIds) {
    depthById.set(id, 0);
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const u = queue[head]!;
    topoOrder.push(u);
    const uDepth = depthById.get(u) ?? 0;
    for (const v of dagChildren.get(u) ?? []) {
      if ((depthById.get(v) ?? 0) < uDepth + 1) {
        depthById.set(v, uDepth + 1);
      }
      const nextDeg = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
      }
    }
  }

  // Reverse sink-tightening so shorter side-branches start right above their join node.
  for (let i = topoOrder.length - 1; i >= 0; i -= 1) {
    const u = topoOrder[i]!;
    const children = dagChildren.get(u) ?? [];
    if (children.length === 0) continue;
    let minChildDepth = Infinity;
    for (const v of children) {
      const d = depthById.get(v) ?? 0;
      if (d < minChildDepth) minChildDepth = d;
    }
    const tightDepth = minChildDepth - 1;
    if (Number.isFinite(tightDepth) && tightDepth > (depthById.get(u) ?? 0)) {
      depthById.set(u, tightDepth);
    }
  }

  let minDepth = Infinity;
  let maxDepth = 0;
  for (const d of depthById.values()) {
    if (d < minDepth) minDepth = d;
    if (d > maxDepth) maxDepth = d;
  }
  if (!Number.isFinite(minDepth)) minDepth = 0;
  maxDepth = Math.max(0, maxDepth - minDepth);

  const layers: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const id of orderedIds) {
    const normalized = (depthById.get(id) ?? 0) - minDepth;
    depthById.set(id, normalized);
    layers[normalized]!.push(id);
  }

  // Multi-pass barycenter sweeps to minimize edge crossings within each layer.
  const indexInLayer = new Map<string, number>();
  const syncLayerIndices = (): void => {
    for (const layer of layers) {
      layer.forEach((id, i) => {
        indexInLayer.set(id, i);
      });
    }
  };
  syncLayerIndices();

  const sortLayerByNeighbors = (layerIdx: number, neighborsOf: (id: string) => string[]): void => {
    const layer = layers[layerIdx];
    if (!layer || layer.length <= 1) return;
    layer.sort((a, b) => {
      const bary = (id: string): number => {
        const neighbors = neighborsOf(id);
        if (neighbors.length === 0) return indexInLayer.get(id) ?? 0;
        let sum = 0;
        for (const n of neighbors) sum += indexInLayer.get(n) ?? 0;
        return sum / neighbors.length;
      };
      const diff = bary(a) - bary(b);
      if (Math.abs(diff) > 1e-6) return diff;
      return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
    });
    syncLayerIndices();
  };

  for (let pass = 0; pass < 3; pass += 1) {
    for (let d = 1; d <= maxDepth; d += 1) {
      sortLayerByNeighbors(d, (id) => dagParents.get(id) ?? []);
    }
    for (let d = maxDepth - 1; d >= 0; d -= 1) {
      sortLayerByNeighbors(d, (id) => dagChildren.get(id) ?? []);
    }
  }

  const extents = new Map<string, NodeVisualExtent>();
  for (const id of orderedIds) {
    extents.set(id, getNodeVisualExtent(nodeMap.get(id)));
  }

  // Split wide/tall layers into compact sub-bands while preserving strict layer order.
  const layerBands = layers.map((layer) => splitLayerIntoBands(layer, MAX_NODES_PER_LAYER_BAND));
  const flatBands: Array<{ depth: number; nodes: string[] }> = [];
  for (let d = 0; d <= maxDepth; d += 1) {
    for (const band of layerBands[d]!) {
      flatBands.push({ depth: d, nodes: band });
    }
  }

  const alignBands = (
    initialGap: number,
    defaultStride: number,
    beforeExt: (id: string) => number,
    afterExt: (id: string) => number,
  ): Map<string, number> => {
    const coordById = new Map<string, number>();

    const placeBand = (band: string[], neighborFn: (id: string) => string[]): void => {
      const desired = band.map((id, i) => {
        const neighbors = neighborFn(id).filter((n) => coordById.has(n));
        if (neighbors.length > 0) {
          return neighbors.reduce((acc, n) => acc + coordById.get(n)!, 0) / neighbors.length;
        }
        return (i - (band.length - 1) / 2) * defaultStride;
      });
      const packed = packBandCoordinates(
        desired,
        band.map((id) => beforeExt(id)),
        band.map((id) => afterExt(id)),
        initialGap,
      );
      band.forEach((id, i) => coordById.set(id, packed[i]!));
    };

    // Pass 1: top-down by parents
    for (const band of flatBands) {
      placeBand(band.nodes, (id) => dagParents.get(id) ?? []);
    }
    // Pass 2: bottom-up by children + parents so branches center symmetrically
    for (let b = flatBands.length - 1; b >= 0; b -= 1) {
      placeBand(flatBands[b]!.nodes, (id) => {
        const children = dagChildren.get(id) ?? [];
        const parents = dagParents.get(id) ?? [];
        return children.length > 0 ? [...children, ...parents] : parents;
      });
    }
    // Pass 3: top-down polish
    for (const band of flatBands) {
      placeBand(band.nodes, (id) => {
        const parents = dagParents.get(id) ?? [];
        const children = dagChildren.get(id) ?? [];
        return parents.length > 0 ? [...parents, ...children] : children;
      });
    }
    return coordById;
  };

  if (direction === "lr") {
    const layerGapX = 148;
    const subColGapX = 44;
    const gapY = 38;
    const bandX = new Array<number>(flatBands.length).fill(0);
    const bandHalfW = flatBands.map((band) =>
      Math.max(24, ...band.nodes.map((id) => extents.get(id)!.halfW)),
    );
    for (let b = 1; b < flatBands.length; b += 1) {
      const sameDepth = flatBands[b]!.depth === flatBands[b - 1]!.depth;
      const gap = sameDepth ? subColGapX : layerGapX;
      bandX[b] = bandX[b - 1]! + bandHalfW[b - 1]! + gap + bandHalfW[b]!;
    }
    const midX = (bandX[0]! + bandX[flatBands.length - 1]!) / 2;
    for (let b = 0; b < flatBands.length; b += 1) bandX[b] = bandX[b]! - midX;

    const yById = alignBands(
      gapY,
      116,
      (id) => extents.get(id)!.aboveH,
      (id) => extents.get(id)!.belowH,
    );
    let minY = Infinity;
    let maxY = -Infinity;
    for (const y of yById.values()) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const midY = Number.isFinite(minY) ? (minY + maxY) / 2 : 0;
    flatBands.forEach((band, b) => {
      for (const id of band.nodes) {
        positions.set(id, { x: bandX[b]!, y: (yById.get(id) ?? 0) - midY });
      }
    });
  } else {
    // Default: top-to-bottom ("tb") layered layout
    const gapX = 44;
    const layerGapY = 88;
    const subRowGapY = 28;
    const bandY = new Array<number>(flatBands.length).fill(0);
    const bandAboveH = flatBands.map((band) =>
      Math.max(18, ...band.nodes.map((id) => extents.get(id)!.aboveH)),
    );
    const bandBelowH = flatBands.map((band) =>
      Math.max(32, ...band.nodes.map((id) => extents.get(id)!.belowH)),
    );
    for (let b = 1; b < flatBands.length; b += 1) {
      const sameDepth = flatBands[b]!.depth === flatBands[b - 1]!.depth;
      const gap = sameDepth ? subRowGapY : layerGapY;
      bandY[b] = bandY[b - 1]! + bandBelowH[b - 1]! + gap + bandAboveH[b]!;
    }
    const midY = (bandY[0]! + bandY[flatBands.length - 1]!) / 2;
    for (let b = 0; b < flatBands.length; b += 1) bandY[b] = bandY[b]! - midY;

    const xById = alignBands(
      gapX,
      168,
      (id) => extents.get(id)!.halfW,
      (id) => extents.get(id)!.halfW,
    );
    let minX = Infinity;
    let maxX = -Infinity;
    for (const x of xById.values()) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    const midX = Number.isFinite(minX) ? (minX + maxX) / 2 : 0;
    flatBands.forEach((band, b) => {
      for (const id of band.nodes) {
        positions.set(id, { x: (xById.get(id) ?? 0) - midX, y: bandY[b]! });
      }
    });
  }

  // Compute outward bezier curves for edges that skip >= 1 intermediate layers
  // so long derivation arcs route around intermediate nodes instead of cutting across them.
  const layerSpanBounds = layers.map((layer) => {
    let minLateral = Infinity;
    let maxLateral = -Infinity;
    for (const id of layer) {
      const pos = positions.get(id);
      const ext = extents.get(id);
      if (!pos || !ext) continue;
      if (direction === "lr") {
        minLateral = Math.min(minLateral, pos.y - ext.aboveH);
        maxLateral = Math.max(maxLateral, pos.y + ext.belowH);
      } else {
        minLateral = Math.min(minLateral, pos.x - ext.halfW);
        maxLateral = Math.max(maxLateral, pos.x + ext.halfW);
      }
    }
    return { min: minLateral, max: maxLateral };
  });

  let staggerMinSide = 0;
  let staggerMaxSide = 0;
  for (const edge of pathEdges) {
    const du = depthById.get(edge.data.source);
    const dv = depthById.get(edge.data.target);
    if (du === undefined || dv === undefined || dv - du < 2) continue;
    const p1 = positions.get(edge.data.source);
    const p2 = positions.get(edge.data.target);
    if (!p1 || !p2) continue;

    let interMin = Infinity;
    let interMax = -Infinity;
    for (let d = du + 1; d < dv; d += 1) {
      const b = layerSpanBounds[d];
      if (!b || !Number.isFinite(b.min)) continue;
      interMin = Math.min(interMin, b.min);
      interMax = Math.max(interMax, b.max);
    }
    if (!Number.isFinite(interMin) || !Number.isFinite(interMax)) continue;

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;

    const lateralMid = direction === "lr" ? (p1.y + p2.y) / 2 : (p1.x + p2.x) / 2;
    const lateralSpanLow =
      direction === "lr" ? Math.min(p1.y, p2.y) - 24 : Math.min(p1.x, p2.x) - 24;
    const lateralSpanHigh =
      direction === "lr" ? Math.max(p1.y, p2.y) + 24 : Math.max(p1.x, p2.x) + 24;
    if (lateralSpanHigh < interMin || lateralSpanLow > interMax) {
      continue;
    }

    const interCenter = (interMin + interMax) / 2;
    const useMinSide = lateralMid <= interCenter;
    let targetLateral: number;
    if (useMinSide) {
      targetLateral = interMin - 54 - staggerMinSide * 26;
      staggerMinSide += 1;
    } else {
      targetLateral = interMax + 54 + staggerMaxSide * 26;
      staggerMaxSide += 1;
    }

    // Cytoscape quadratic Bezier midpoint is P_mid + 0.5 * (-dy/len, dx/len) * curveDistance.
    const normalComponent = direction === "lr" ? dx / len : -dy / len;
    if (Math.abs(normalComponent) < 0.12) continue;
    const rawCurveDist = (2 * (targetLateral - lateralMid)) / normalComponent;
    const clampedDist = Math.sign(rawCurveDist) * Math.min(720, Math.max(56, Math.abs(rawCurveDist)));
    skipEdgeCurves.set(edge.data.id, Math.round(clampedDist));
  }

  return { positions, depthById, skipEdgeCurves };
}

/**
 * Deterministically lay out the nodes along a highlighted derivation path in
 * topological order, either top-to-bottom ("tb") or left-to-right ("lr"),
 * using wrapped-label bounding boxes to prevent node/label overlap.
 */
export function layoutDerivationPathNodes(
  elements: readonly GraphElement[],
  nodeIds: ReadonlySet<string>,
  edgeIds: ReadonlySet<string>,
  direction: PathLayoutDirection = "tb",
): Map<string, { x: number; y: number }> {
  return computeDerivationPathLayout(elements, nodeIds, edgeIds, direction).positions;
}

const COLORS = {
  fact: "#4a9db8",
  factBreakthrough: "#f59e0b",
  factBreakthroughBorder: "#fef08a",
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
    selector: "node.breakthrough",
    style: {
      "background-color": COLORS.factBreakthrough,
      "border-color": COLORS.factBreakthroughBorder,
      "border-width": 2.5,
      width: 32,
      height: 32,
      color: "#fef3c7",
      "z-index": 15,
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
      "transition-property": "opacity, line-color, target-arrow-color, width",
      "transition-duration": 140,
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
    selector: "node.path-highlight",
    style: {
      "border-color": "#38bdf8",
      "border-width": 2.2,
      "z-index": 20,
    },
  },
  {
    selector: "edge.path-highlight",
    style: {
      width: 2.2,
      "line-color": "#38bdf8",
      "target-arrow-color": "#38bdf8",
      color: "#e2e8f0",
      "font-size": 8.5,
      "text-rotation": "none",
      "text-max-width": "108px",
      "text-background-color": "#0f141d",
      "text-background-opacity": 0.92,
      "text-background-padding": "2px",
      "text-background-shape": "roundrectangle",
      "z-index": 20,
    },
  },
  {
    selector: "edge.path-skip",
    style: {
      "curve-style": "unbundled-bezier",
      "control-point-distances": "data(curveDistance)",
      "control-point-weights": 0.5,
      opacity: 0.82,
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
      "z-index": 30,
    },
  },
  {
    selector: ".dimmed",
    style: {
      opacity: 0.16,
      "text-opacity": 0.12,
      "z-index": 1,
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
    const isBreakthrough = Boolean(node.data("breakthrough"));
    const shapeW = kind === "goal" ? 34 : kind === "asset" ? 20 : isBreakthrough ? 32 : 26;
    const shapeH = kind === "goal" ? 20 : kind === "asset" ? 20 : isBreakthrough ? 32 : 26;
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

const EMPTY_SELECTED_FACT_IDS: readonly string[] = [];

export function GraphView({
  taskId,
  graph,
  selectedNode,
  selectedFactIds = EMPTY_SELECTED_FACT_IDS,
  onSelectNode,
  onToggleFactSelection,
  onClearSelection,
  onOpenInspector,
  uiPrefs,
  onUpdateUiPrefs,
  pathFilter,
  onChangePathFilter,
}: GraphViewProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cyRef = useRef<Core | null>(null);
  const onSelectRef = useRef(onSelectNode);
  onSelectRef.current = onSelectNode;
  const onToggleFactRef = useRef(onToggleFactSelection);
  onToggleFactRef.current = onToggleFactSelection;
  const onClearSelectionRef = useRef(onClearSelection);
  onClearSelectionRef.current = onClearSelection;

  const [cyReady, setCyReady] = useState(false);
  const [relayoutTick, setRelayoutTick] = useState(0);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [mobileLegendOpen, setMobileLegendOpen] = useState(false);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const multiSelectModeRef = useRef(multiSelectMode);
  multiSelectModeRef.current = multiSelectMode;
  const lastLayoutSignatureRef = useRef<string>("");
  const savedPositionsRef = useRef<Map<string, { x: number; y: number }> | null>(null);
  const selectedFactIdsKey = selectedFactIds.join(",");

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

  const breakthroughTotalCount = useMemo(
    () => graph.facts.filter((fact) => isBreakthroughFact(fact)).length,
    [graph.facts],
  );

  const { elements, topologySignature, hiddenReservedCount, visibleBreakthroughCount } =
    useMemo(() => {
      const nodes: GraphNode[] = [];
      const edges: GraphEdge[] = [];
      const nodeIds = new Set<string>();
      const breakthroughCyIds = new Set<string>();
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
        const breakthrough = isBreakthroughFact(fact);
        if (breakthrough) {
          breakthroughCyIds.add(id);
        }
        const dynamicSuffix = fact.dynamic
          ? fact.containerEpoch
            ? ` · dynamic (Epoch #${fact.containerEpoch})`
            : " · dynamic"
          : "";
        const breakthroughSuffix = breakthrough ? " · ★ 突破" : "";
        const nodeClasses = [
          ...(reserved ? ["reserved"] : []),
          ...(breakthrough ? ["breakthrough"] : []),
        ].join(" ");
        nodes.push({
          group: "nodes",
          data: {
            id,
            label: breakthrough
              ? `★ ${truncateLabel(fact.content, 26)}`
              : truncateLabel(fact.content),
            kind: "fact",
            path: fact.path,
            detail: `${fact.path}${dynamicSuffix}${breakthroughSuffix}`,
            ...(breakthrough ? { breakthrough: true } : {}),
          },
          ...(nodeClasses ? { classes: nodeClasses } : {}),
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

      const rawElements: GraphElement[] = [...nodes, ...edges];
      const finalElements = uiPrefs.onlyBreakthroughPaths
        ? filterElementsByBreakthroughPaths(rawElements, breakthroughCyIds)
        : rawElements;
      const sigIds = finalElements
        .map((el) => el.data.id)
        .sort()
        .join("|");
      return {
        elements: finalElements,
        topologySignature: `${taskId ?? ""}::${uiPrefs.layout}::${sigIds}`,
        hiddenReservedCount: hiddenReserved,
        visibleBreakthroughCount: breakthroughCyIds.size,
      };
    }, [
      graph,
      pathFilter,
      taskId,
      uiPrefs.layout,
      uiPrefs.onlyBreakthroughPaths,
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
          if (onClearSelectionRef.current) {
            onClearSelectionRef.current();
          } else {
            onSelectRef.current(null);
          }
        }
      });
      cy.on("tap", "node", (event) => {
        const parsed = parseCyId(event.target.id());
        const orig = event.originalEvent as
          | { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }
          | undefined;
        const isMultiGesture = Boolean(
          orig?.shiftKey || orig?.ctrlKey || orig?.metaKey || multiSelectModeRef.current,
        );
        if (parsed?.kind === "fact" && isMultiGesture && onToggleFactRef.current) {
          onToggleFactRef.current(parsed.id);
          return;
        }
        onSelectRef.current(parsed);
      });

      setCyReady(true);
    })();

    return () => {
      cancelled = true;
      setCyReady(false);
      lastLayoutSignatureRef.current = "";
      savedPositionsRef.current = null;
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
          const classSet = new Set((nextEl.classes ?? "").split(/\s+/).filter(Boolean));
          if (classSet.has("reserved")) existing.addClass("reserved");
          else existing.removeClass("reserved");
          if (classSet.has("breakthrough")) existing.addClass("breakthrough");
          else existing.removeClass("breakthrough");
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
      savedPositionsRef.current = null;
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
          if (cyRef.current !== cy || cy.destroyed() || savedPositionsRef.current) return;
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

  // Highlight the full ancestor derivation paths leading to the selected node(s),
  // arrange the path DAG in causal node order (top-to-bottom or left-to-right), and
  // restore baseline positions when selection is cleared.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !cyReady) return;

    const restoreSavedPositions = (): boolean => {
      const saved = savedPositionsRef.current;
      if (!saved) return false;
      cy.batch(() => {
        cy.nodes().forEach((node) => {
          const pos = saved.get(node.id());
          if (pos) {
            node.position({ x: pos.x, y: pos.y });
          }
        });
      });
      savedPositionsRef.current = null;
      return true;
    };

    const rawTargetCyIds =
      selectedFactIds.length > 0
        ? selectedFactIds.map((id) => `fact:${id}`)
        : selectedNode
          ? [toCyId(selectedNode)]
          : [];
    const targetCyIds = [...new Set(rawTargetCyIds)];
    if (targetCyIds.length === 0) {
      cy.batch(() => {
        cy.elements().removeClass("dimmed path-highlight path-skip");
        cy.edges().removeData("curveDistance");
        cy.elements(":selected").unselect();
      });
      if (restoreSavedPositions() && uiPrefs.autoFit) {
        cy.fit(undefined, 52);
      }
      return;
    }

    const targetNodes: cytoscape.NodeSingular[] = [];
    const visibleTargetCyIds: string[] = [];
    for (const id of targetCyIds) {
      const el = cy.getElementById(id);
      if (el.length > 0 && el.isNode()) {
        targetNodes.push(el);
        visibleTargetCyIds.push(id);
      }
    }
    if (visibleTargetCyIds.length === 0) {
      cy.batch(() => {
        cy.elements().removeClass("dimmed path-highlight path-skip");
        cy.edges().removeData("curveDistance");
        cy.elements(":selected").unselect();
      });
      if (restoreSavedPositions() && uiPrefs.autoFit) {
        cy.fit(undefined, 52);
      }
      return;
    }

    const { nodeIds, edgeIds } = collectAncestorDerivationPaths(elements, visibleTargetCyIds);
    if (nodeIds.size === 0) return;

    let targets = cy.collection();
    for (const node of targetNodes) {
      targets = targets.union(node);
    }

    if (nodeIds.size === 1 || edgeIds.size === 0) {
      const restored = restoreSavedPositions();
      cy.batch(() => {
        cy.elements().removeClass("dimmed path-highlight path-skip");
        cy.edges().removeData("curveDistance");
        cy.elements(":selected").unselect();
        targets.select();
        cy.elements().forEach((el) => {
          if (el.isNode() && nodeIds.has(el.id())) {
            el.addClass("path-highlight");
          } else {
            el.addClass("dimmed");
          }
        });
      });
      if (targets.length > 1) {
        cy.fit(targets, 56);
      } else if (restored && uiPrefs.autoFit) {
        cy.fit(undefined, 52);
      }
      return;
    }

    if (!savedPositionsRef.current) {
      const snapshot = new Map<string, { x: number; y: number }>();
      cy.nodes().forEach((node) => {
        const p = node.position();
        snapshot.set(node.id(), { x: p.x, y: p.y });
      });
      savedPositionsRef.current = snapshot;
    } else {
      const snapshot = savedPositionsRef.current;
      cy.nodes().forEach((node) => {
        if (!snapshot.has(node.id())) {
          const p = node.position();
          snapshot.set(node.id(), { x: p.x, y: p.y });
        }
      });
    }

    const { positions: pathPositions, skipEdgeCurves } = computeDerivationPathLayout(
      elements,
      nodeIds,
      edgeIds,
      uiPrefs.pathDirection,
    );

    let pathMinX = Infinity;
    let pathMaxX = -Infinity;
    let pathMinY = Infinity;
    let pathMaxY = -Infinity;
    for (const pos of pathPositions.values()) {
      if (pos.x < pathMinX) pathMinX = pos.x;
      if (pos.x > pathMaxX) pathMaxX = pos.x;
      if (pos.y < pathMinY) pathMinY = pos.y;
      if (pos.y > pathMaxY) pathMaxY = pos.y;
    }

    const clearPad = 160;
    const saved = savedPositionsRef.current;
    let minConflictY = Infinity;
    const conflictingDimmedIds = new Set<string>();
    cy.nodes().forEach((node) => {
      const id = node.id();
      if (nodeIds.has(id)) return;
      const base = saved.get(id) ?? node.position();
      if (
        base.x >= pathMinX - clearPad &&
        base.x <= pathMaxX + clearPad &&
        base.y >= pathMinY - clearPad &&
        base.y <= pathMaxY + clearPad
      ) {
        conflictingDimmedIds.add(id);
        if (base.y < minConflictY) minConflictY = base.y;
      }
    });

    cy.batch(() => {
      cy.elements().removeClass("dimmed path-highlight path-skip");
      cy.edges().removeData("curveDistance");
      cy.elements(":selected").unselect();
      targets.select();

      cy.nodes().forEach((node) => {
        const id = node.id();
        const arranged = pathPositions.get(id);
        if (arranged) {
          node.position({ x: arranged.x, y: arranged.y });
          return;
        }
        const base = saved.get(id) ?? node.position();
        if (conflictingDimmedIds.has(id)) {
          node.position({
            x: base.x,
            y: pathMaxY + 200 + (base.y - minConflictY),
          });
        } else {
          node.position({ x: base.x, y: base.y });
        }
      });

      cy.elements().forEach((el) => {
        const id = el.id();
        const inPath = el.isNode() ? nodeIds.has(id) : edgeIds.has(id);
        if (inPath) {
          el.addClass("path-highlight");
          if (el.isEdge()) {
            const curve = skipEdgeCurves.get(id);
            if (curve !== undefined) {
              el.data("curveDistance", curve);
              el.addClass("path-skip");
            }
          }
        } else {
          el.addClass("dimmed");
        }
      });
    });

    const highlighted = cy
      .elements()
      .filter((el) => (el.isNode() ? nodeIds.has(el.id()) : edgeIds.has(el.id())));
    if (highlighted.length > 0) {
      const MIN_READABLE_ZOOM = 0.68;
      const MAX_HIGHLIGHT_ZOOM = 1.35;
      cy.fit(highlighted, 56);
      const fittedZoom = cy.zoom();
      if (fittedZoom > MAX_HIGHLIGHT_ZOOM) {
        cy.zoom({
          level: MAX_HIGHLIGHT_ZOOM,
          renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
        });
        cy.center(highlighted);
      } else if (fittedZoom < MIN_READABLE_ZOOM) {
        const zoom = MIN_READABLE_ZOOM;
        const vw = cy.width();
        const vh = cy.height();
        const bb = highlighted.boundingBox({ includeLabels: true });
        const focusTarget = targetNodes[targetNodes.length - 1]!;
        const targetPos = focusTarget.position();
        const midX = (bb.x1 + bb.x2) / 2;
        const midY = (bb.y1 + bb.y2) / 2;
        const fitsW = bb.w * zoom <= vw - 96;
        const fitsH = bb.h * zoom <= vh - 96;

        cy.zoom(zoom);
        if (uiPrefs.pathDirection === "lr") {
          const panX = fitsW ? vw / 2 - midX * zoom : vw - 96 - targetPos.x * zoom;
          const panY = fitsH ? vh / 2 - midY * zoom : vh / 2 - targetPos.y * zoom;
          cy.pan({ x: panX, y: panY });
        } else {
          const panX = fitsW ? vw / 2 - midX * zoom : vw / 2 - targetPos.x * zoom;
          const panY = fitsH ? vh / 2 - midY * zoom : vh - 104 - targetPos.y * zoom;
          cy.pan({ x: panX, y: panY });
        }
      }
    }
  }, [
    cyReady,
    elements,
    relayoutTick,
    selectedFactIds,
    selectedFactIdsKey,
    selectedNode,
    uiPrefs.autoFit,
    uiPrefs.pathDirection,
  ]);

  const handleFit = (): void => {
    const cy = cyRef.current;
    if (!cy) return;
    const highlighted = cy.elements(".path-highlight");
    if (highlighted.length > 0) {
      cy.fit(highlighted, 48);
      return;
    }
    cy.fit(undefined, 40);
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

  const hasSelection = Boolean(selectedNode) || selectedFactIds.length > 0;
  const hasActiveMobileFilters =
    Boolean(pathFilter) ||
    multiSelectMode ||
    uiPrefs.pathDirection !== "tb" ||
    uiPrefs.onlyBreakthroughPaths ||
    !uiPrefs.showAssets ||
    !uiPrefs.showReserved ||
    !uiPrefs.showUnclaimed ||
    !uiPrefs.autoFit;

  return (
    // min-h-0 lets this shrink inside the flex column. Without it the
    // element's automatic minimum size is its content size, so the graph
    // would push the page taller than the viewport instead of scrolling
    // within it.
    <div className="suisei-canvas-grid relative min-h-0 flex-1 overflow-hidden rounded-xl border border-[var(--color-border)] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      <div ref={containerRef} className="h-full w-full touch-none" />

      {/* Top canvas control bar */}
      <div className="pointer-events-none absolute inset-x-2 top-2 flex items-start justify-between gap-1.5 sm:inset-x-3 sm:top-3 sm:gap-2">
        <div className="relative min-w-0 max-w-full">
          <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/88 px-1.5 py-1 text-[11px] shadow-lg backdrop-blur-md sm:gap-1.5 sm:px-2">
            <select
              aria-label="图谱布局"
              value={uiPrefs.layout}
              onChange={(event) =>
                onUpdateUiPrefs({
                  ...uiPrefs,
                  layout: event.target.value as GraphLayoutName,
                })
              }
              className="h-6 max-w-32 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-1.5 text-[11px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none sm:max-w-none sm:px-2"
            >
              <option value="cose">力导向 (cose)</option>
              <option value="breadthfirst">层次树 (breadthfirst)</option>
              <option value="concentric">同心圆 (concentric)</option>
            </select>

            <button
              type="button"
              onClick={() => setMobileFilterOpen((open) => !open)}
              className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-2 font-mono text-[10px] transition-colors sm:hidden ${
                mobileFilterOpen || pathFilter
                  ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                  : "border-[var(--color-border)] bg-[var(--color-panel)] text-[var(--color-text)]"
              }`}
              aria-expanded={mobileFilterOpen}
            >
              <span>筛选{pathFilter ? " (1)" : ""}</span>
              {hasActiveMobileFilters && !pathFilter && (
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />
              )}
              <IconChevronDown
                size={10}
                className={`transition-transform ${mobileFilterOpen ? "rotate-180" : ""}`}
              />
            </button>

            <div className="hidden sm:contents">
              <select
                aria-label="路径重排方向"
                title="点击节点后，按推导顺序重排的方向"
                value={uiPrefs.pathDirection}
                onChange={(event) =>
                  onUpdateUiPrefs({
                    ...uiPrefs,
                    pathDirection: event.target.value as PathLayoutDirection,
                  })
                }
                className="h-6 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 text-[11px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none"
              >
                <option value="tb">路径: 从上到下</option>
                <option value="lr">路径: 从左往右</option>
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
                active={uiPrefs.onlyBreakthroughPaths}
                tone="warn"
                onClick={() =>
                  onUpdateUiPrefs({
                    ...uiPrefs,
                    onlyBreakthroughPaths: !uiPrefs.onlyBreakthroughPaths,
                  })
                }
                label={breakthroughTotalCount > 0 ? `仅突破路径 (${breakthroughTotalCount})` : "仅突破路径"}
              />
              <TogglePill
                active={uiPrefs.showAssets}
                onClick={() => onUpdateUiPrefs({ ...uiPrefs, showAssets: !uiPrefs.showAssets })}
                label="资产"
              />
              <TogglePill
                active={uiPrefs.showReserved}
                onClick={() =>
                  onUpdateUiPrefs({ ...uiPrefs, showReserved: !uiPrefs.showReserved })
                }
                label="保留节点"
              />
              <TogglePill
                active={uiPrefs.showUnclaimed}
                onClick={() =>
                  onUpdateUiPrefs({ ...uiPrefs, showUnclaimed: !uiPrefs.showUnclaimed })
                }
                label="未认领方向"
              />
              <TogglePill
                active={multiSelectMode}
                title="开启后点击 Fact 节点可叠加多条推导路径（也可按住 Ctrl/Cmd/Shift 点击）"
                onClick={() => setMultiSelectMode((value) => !value)}
                label={selectedFactIds.length > 1 ? `多选路径 (${selectedFactIds.length})` : "多选 Fact"}
              />
              <TogglePill
                active={uiPrefs.autoFit}
                onClick={() => onUpdateUiPrefs({ ...uiPrefs, autoFit: !uiPrefs.autoFit })}
                label="自动适配"
              />
            </div>
          </div>

          {mobileFilterOpen && (
            <div className="pointer-events-auto mt-1.5 w-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/95 p-2.5 text-[11px] shadow-xl backdrop-blur-md sm:hidden">
              <div className="space-y-2">
                <div className="grid grid-cols-1 gap-1.5">
                  <select
                    aria-label="移动端路径重排方向"
                    value={uiPrefs.pathDirection}
                    onChange={(event) =>
                      onUpdateUiPrefs({
                        ...uiPrefs,
                        pathDirection: event.target.value as PathLayoutDirection,
                      })
                    }
                    className="h-7 w-full cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                  >
                    <option value="tb">路径: 从上到下</option>
                    <option value="lr">路径: 从左往右</option>
                  </select>
                  <select
                    aria-label="移动端按 Path 过滤"
                    value={pathFilter}
                    onChange={(event) => onChangePathFilter(event.target.value)}
                    className="h-7 w-full cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 font-mono text-[10px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                  >
                    <option value="">全部 Path ({availablePaths.length})</option>
                    {availablePaths.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-wrap gap-1.5 border-t border-[var(--color-border)]/60 pt-2">
                  <TogglePill
                    active={uiPrefs.onlyBreakthroughPaths}
                    tone="warn"
                    onClick={() =>
                      onUpdateUiPrefs({
                        ...uiPrefs,
                        onlyBreakthroughPaths: !uiPrefs.onlyBreakthroughPaths,
                      })
                    }
                    label={
                      breakthroughTotalCount > 0
                        ? `仅突破路径 (${breakthroughTotalCount})`
                        : "仅突破路径"
                    }
                  />
                  <TogglePill
                    active={uiPrefs.showAssets}
                    onClick={() =>
                      onUpdateUiPrefs({ ...uiPrefs, showAssets: !uiPrefs.showAssets })
                    }
                    label="资产"
                  />
                  <TogglePill
                    active={uiPrefs.showReserved}
                    onClick={() =>
                      onUpdateUiPrefs({ ...uiPrefs, showReserved: !uiPrefs.showReserved })
                    }
                    label="保留节点"
                  />
                  <TogglePill
                    active={uiPrefs.showUnclaimed}
                    onClick={() =>
                      onUpdateUiPrefs({ ...uiPrefs, showUnclaimed: !uiPrefs.showUnclaimed })
                    }
                    label="未认领方向"
                  />
                  <TogglePill
                    active={multiSelectMode}
                    title="开启后点击 Fact 节点可叠加多条推导路径"
                    onClick={() => setMultiSelectMode((value) => !value)}
                    label={selectedFactIds.length > 1 ? `多选路径 (${selectedFactIds.length})` : "多选 Fact"}
                  />
                  <TogglePill
                    active={uiPrefs.autoFit}
                    onClick={() => onUpdateUiPrefs({ ...uiPrefs, autoFit: !uiPrefs.autoFit })}
                    label="自动适配"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/88 p-1 text-[11px] shadow-lg backdrop-blur-md">
          <ToolbarButton onClick={() => setRelayoutTick((v) => v + 1)} title="重新计算布局">
            <IconRefresh size={12} />
            <span className="hidden sm:inline">重排</span>
          </ToolbarButton>
          <ToolbarButton onClick={handleFit} title="缩放适配全部节点">
            <IconFit size={12} />
            <span className="hidden sm:inline">适配</span>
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
              {uiPrefs.onlyBreakthroughPaths
                ? visibleBreakthroughCount === 0
                  ? pathFilter
                    ? `当前 Path 过滤 "${pathFilter}" 下暂无突破 Fact。`
                    : "当前任务暂无 Breakthrough Fact，开启“仅突破路径”后暂无可展示路径。"
                  : "已启用“仅突破路径”过滤，当前视图下无关联节点。"
                : pathFilter
                  ? `当前 Path 过滤 "${pathFilter}" 下暂无节点。`
                  : hiddenReservedCount > 0
                    ? `已隐藏 ${hiddenReservedCount} 个系统保留 Fact（如 __origin__）。`
                    : "可在右侧录入初始 Fact、声明 Possibility 或添加 Goal。"}
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {uiPrefs.onlyBreakthroughPaths && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdateUiPrefs({ ...uiPrefs, onlyBreakthroughPaths: false })
                  }
                  className="cursor-pointer rounded-md border border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 px-2.5 py-1 text-[11px] font-medium text-[var(--color-warn)] hover:bg-[var(--color-warn)]/25"
                >
                  显示全部路径
                </button>
              )}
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
      <div className="pointer-events-none absolute right-2 bottom-2 left-2 flex flex-col items-start gap-1.5 sm:right-auto sm:bottom-3 sm:left-3">
        {mobileLegendOpen && (
          <div className="pointer-events-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-[var(--color-border)]/90 bg-[var(--color-bg)]/95 px-2.5 py-1.5 text-[10px] text-[var(--color-muted)] shadow-lg backdrop-blur-md sm:hidden">
            <LegendItem color={COLORS.fact} label="Fact" />
            <LegendItem
              color={COLORS.factBreakthrough}
              borderColor={COLORS.factBreakthroughBorder}
              label="突破 Fact"
            />
            {uiPrefs.showReserved && <LegendItem color={COLORS.factReserved} label="系统 Fact" />}
            <LegendItem color={COLORS.possibility} label="开放方向" dashed shape="diamond" />
            <LegendItem color={COLORS.possibility} label="已收敛推导" shape="diamond" />
            <LegendItem color={COLORS.goal} label="Goal" shape="rect" />
            {uiPrefs.showAssets && <LegendItem color={COLORS.asset} label="资产" shape="diamond" />}
          </div>
        )}

        <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-lg border border-[var(--color-border)]/85 bg-[var(--color-bg)]/85 px-2 py-1 text-[10px] text-[var(--color-muted)] shadow-md backdrop-blur-md sm:pointer-events-none sm:flex-wrap sm:gap-3 sm:px-3 sm:py-1.5">
          <button
            type="button"
            onClick={() => setMobileLegendOpen((open) => !open)}
            className="inline-flex cursor-pointer items-center gap-1 font-mono text-[10px] text-[var(--color-text)] sm:hidden"
            aria-expanded={mobileLegendOpen}
          >
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: COLORS.fact }} />
            <span>图例</span>
            <IconChevronDown
              size={10}
              className={`transition-transform ${mobileLegendOpen ? "rotate-180" : ""}`}
            />
          </button>

          <div className="hidden sm:contents">
            <LegendItem color={COLORS.fact} label="Fact" />
            <LegendItem
              color={COLORS.factBreakthrough}
              borderColor={COLORS.factBreakthroughBorder}
              label="突破 Fact"
            />
            {uiPrefs.showReserved && <LegendItem color={COLORS.factReserved} label="系统 Fact" />}
            <LegendItem color={COLORS.possibility} label="开放方向" dashed shape="diamond" />
            <LegendItem color={COLORS.possibility} label="已收敛推导" shape="diamond" />
            <LegendItem color={COLORS.goal} label="Goal" shape="rect" />
            {uiPrefs.showAssets && <LegendItem color={COLORS.asset} label="资产" shape="diamond" />}
          </div>

          {hasSelection && (
            <div className="pointer-events-auto flex items-center gap-2 border-l border-[var(--color-border)] pl-2 sm:ml-1 sm:pl-2.5">
              {selectedFactIds.length > 1 && (
                <span className="font-mono text-[10px] font-medium text-[var(--color-accent)]">
                  已选 {selectedFactIds.length} 条路径
                </span>
              )}
              {onOpenInspector && (
                <button
                  type="button"
                  onClick={onOpenInspector}
                  className="cursor-pointer font-mono text-[10px] font-medium text-[var(--color-text)] hover:text-[var(--color-accent)] lg:hidden"
                >
                  查看详情
                </button>
              )}
              <button
                type="button"
                onClick={() => (onClearSelection ? onClearSelection() : onSelectNode(null))}
                className="cursor-pointer font-mono text-[10px] text-[var(--color-accent)] hover:underline"
              >
                清除选中
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TogglePill({
  active,
  label,
  title,
  tone = "accent",
  onClick,
}: {
  active: boolean;
  label: string;
  title?: string;
  tone?: "accent" | "warn";
  onClick: () => void;
}): React.ReactElement {
  const activeStyle =
    tone === "warn"
      ? "border border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 text-[var(--color-warn)]"
      : "border border-[var(--color-accent)]/45 bg-[var(--color-accent)]/15 text-[var(--color-accent)]";
  const dotColor = tone === "warn" ? "bg-[var(--color-warn)]" : "bg-[var(--color-accent)]";
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-[10px] font-medium transition-all ${
        active
          ? activeStyle
          : "border border-transparent bg-[var(--color-panel)]/80 text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${active ? dotColor : "bg-[var(--color-muted)]/40"}`}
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
  borderColor,
  label,
  dashed = false,
  shape = "circle",
}: {
  color: string;
  borderColor?: string;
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
          border: `1.5px ${dashed ? "dashed" : "solid"} ${borderColor ?? color}`,
        }}
      />
      <span>{label}</span>
    </span>
  );
}
