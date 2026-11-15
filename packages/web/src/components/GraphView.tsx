import { useEffect, useMemo, useRef } from "react";
import type cytoscape from "cytoscape";
import type { Core } from "cytoscape";
import type { TaskGraph } from "../api.ts";

/**
 * Graph visualization.
 *
 * Two ideas from Cairn's lessons shape this (spec §8.4):
 *
 *  1. **Unclaimed Possibilities render as phantom nodes.** They have no
 *     `to_fact_id`, so there is no endpoint for a topological layout to
 *     anchor them to — without an explicit node they would simply not appear.
 *  2. **The layout degrades as the node count grows.** So Facts are grouped
 *     by `path` (a namespace label), and the default view collapses
 *     everything except the active exploration line and its neighbourhood.
 */

interface GraphViewProps {
  graph: TaskGraph;
  selectedFactId: string | null;
  onSelectFact: (factId: string | null) => void;
}

interface NodeData {
  label: string;
  kind: "fact" | "possibility" | "goal" | "asset";
  path: string;
  detail: string;
  satisfied?: boolean;
  claimed?: boolean;
}

/** A Cytoscape node definition with Suisei's data attached. */
interface GraphNode {
  group: "nodes";
  data: NodeData & { id: string };
  classes?: string;
}

/** A Cytoscape edge definition. */
interface GraphEdge {
  group: "edges";
  data: {
    id: string;
    source: string;
    target: string;
    label: string;
    path: string;
  };
}

const COLORS = {
  fact: "#4a9db8",
  factReserved: "#7a6ea8",
  possibility: "#c98a4b",
  possibilityClaimed: "#d4a05f",
  goal: "#5aa87a",
  goalSatisfied: "#3d7a58",
  asset: "#8a8f98",
  edge: "#3a4150",
  edgeActive: "#4a9db8",
};

/**
 * Cytoscape stylesheet.
 *
 * Kept out of the component so the lazy-loaded bundle stays readable and the
 * visual language can be adjusted in one place.
 */
const STYLESHEET: cytoscape.StylesheetStyle[] = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-size": 10,
      "text-wrap": "wrap",
      "text-max-width": "150px",
      "text-valign": "bottom",
      "text-margin-y": 5,
      color: "#c8ccd4",
      "background-color": COLORS.fact,
      "border-width": 1,
      "border-color": "#1d2129",
      width: 26,
      height: 26,
      shape: "ellipse",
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
      "background-opacity": 0.8,
      "background-color": COLORS.possibilityClaimed,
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
      "font-size": 8,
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
    selector: ":selected",
    style: {
      "border-color": "#e8eaf0",
      "border-width": 3,
      "overlay-color": "#e8eaf0",
      "overlay-opacity": 0.1,
      "overlay-padding": 6,
    },
  },
];

/** Cose layout tuned for the graph shapes Suisei produces. */
const LAYOUT: cytoscape.LayoutOptions = {
  name: "cose",
  animate: false,
  padding: 40,
  nodeRepulsion: () => 9000,
  idealEdgeLength: () => 110,
  edgeElasticity: () => 120,
  nestingFactor: 1.2,
  gravity: 40,
  numIter: 900,
};

export function GraphView({
  graph,
  selectedFactId,
  onSelectFact,
}: GraphViewProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cyRef = useRef<Core | null>(null);

  // Build the element set from the graph snapshot.
  const elements = useMemo(() => {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];

    for (const goal of graph.goals) {
      nodes.push({
        group: "nodes",
        data: {
          id: `goal:${goal.id}`,
          label: goal.description,
          kind: "goal",
          path: "__goal__",
          detail: `checker: ${goal.checkerKind}${goal.checkerName ? ` / ${goal.checkerName}` : ""}`,
          satisfied: goal.satisfied,
        },
      });
    }

    for (const asset of graph.assets) {
      nodes.push({
        group: "nodes",
        data: {
          id: `asset:${asset.id}`,
          label: asset.name,
          kind: "asset",
          path: "",
          detail: `${asset.kind} / ${asset.state}`,
        },
      });
    }

    for (const fact of graph.facts) {
      const reserved = fact.path.startsWith("__");
      nodes.push({
        group: "nodes",
        data: {
          id: `fact:${fact.id}`,
          label: fact.content,
          kind: "fact",
          path: fact.path,
          detail: fact.path,
        },
        ...(reserved ? { classes: "reserved" } : {}),
      });
    }

    for (const possibility of graph.possibilities) {
      // A concluded Possibility becomes an edge between its sources and
      // its result. An open one becomes a phantom node.
      const concluded = Boolean(possibility.toFactId || possibility.toGoalId);
      if (concluded) {
        const target = possibility.toFactId
          ? `fact:${possibility.toFactId}`
          : `goal:${possibility.toGoalId}`;
        for (const source of possibility.sources ?? []) {
          edges.push({
            group: "edges",
            data: {
              id: `edge:${possibility.id}:${source}`,
              source: `fact:${source}`,
              target,
              label: possibility.description,
              path: possibility.path,
            },
          });
        }
      } else {
        nodes.push({
          group: "nodes",
          data: {
            id: `pos:${possibility.id}`,
            label: possibility.description,
            kind: "possibility",
            path: possibility.path,
            detail: possibility.owner ? `进行中: ${possibility.owner}` : "未认领",
            claimed: Boolean(possibility.owner),
          },
        });
        for (const source of possibility.sources ?? []) {
          edges.push({
            group: "edges",
            data: {
              id: `edge:${possibility.id}:${source}`,
              source: `fact:${source}`,
              target: `pos:${possibility.id}`,
              label: "",
              path: possibility.path,
            },
          });
        }
      }
    }

    // Fact → Asset.
    for (const fact of graph.facts) {
      if (!fact.assetId) continue;
      edges.push({
        group: "edges",
        data: {
          id: `asset-edge:${fact.id}`,
          source: `fact:${fact.id}`,
          target: `asset:${fact.assetId}`,
          label: "",
          path: "",
        },
      });
    }

    return [...nodes, ...edges];
  }, [graph]);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    let cy: Core | null = null;

    // Cytoscape is ~400 kB. Load it lazily so the shell paints first.
    void (async () => {
      const { default: cytoscape } = await import("cytoscape");
      if (cancelled || !containerRef.current) return;
      cy = cytoscape({
        container: containerRef.current,
        elements,
        style: STYLESHEET,
        layout: LAYOUT,
      });
      cyRef.current = cy;

      cy.on("tap", "node", (event) => {
        const id = event.target.id();
        onSelectFact(id.startsWith("fact:") ? id.slice(5) : null);
      });
    })();

    return () => {
      cancelled = true;
      cy?.destroy();
      cyRef.current = null;
    };
  }, [elements, onSelectFact]);

  // Highlight the selected Fact and its neighbourhood.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass("dimmed");
    if (!selectedFactId) return;
    const node = cy.getElementById(`fact:${selectedFactId}`);
    if (node.length === 0) return;
    node.addClass("dimmed");
    node.connectedEdges().addClass("dimmed");
    node.connectedEdges().connectedNodes().removeClass("dimmed");
  });

  return (
    // min-h-0 lets this shrink inside the flex column. Without it the
    // element's automatic minimum size is its content size, so the graph
    // would push the page taller than the viewport instead of scrolling
    // within it.
    <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)]">
      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
}
