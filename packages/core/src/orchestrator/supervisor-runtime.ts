import { GraphService } from "../graph/graph-service.ts";
import { Orchestrator } from "./orchestrator.ts";
import { decide, type SupervisorDecision, type SupervisorInput } from "../supervisor/supervisor.ts";
import type { PossibilityWithSources } from "../types.ts";

/**
 * SupervisorRuntime — applies the supervisor's decisions to the graph.
 *
 * The pure decision logic lives in `supervisor/supervisor.ts`; this class
 * is the part that acts on it. Keeping them apart means the decision can be
 * unit tested without a database, and the graph mutations stay in one place.
 *
 * The supervisor answers a different question from the planner: the planner
 * asks "which way should the graph go", the supervisor asks "should these
 * agents be running at the same time".
 */

export interface SupervisorRuntimeOptions {
  graph: GraphService;
  orchestrator: Orchestrator;
  /** How long an agent may go without a heartbeat before it is stalled. */
  stallThresholdMs?: number;
  /** Minimum overlap score before two lines are considered duplicates. */
  overlapThreshold?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export class SupervisorRuntime {
  private readonly graph: GraphService;
  private readonly orchestrator: Orchestrator;
  private readonly stallThresholdMs: number | undefined;
  private readonly overlapThreshold: number;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  constructor(options: SupervisorRuntimeOptions) {
    this.graph = options.graph;
    this.orchestrator = options.orchestrator;
    this.stallThresholdMs = options.stallThresholdMs;
    this.overlapThreshold = options.overlapThreshold ?? 0.5;
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  /**
   * Inspect the running lines of a Task and act.
   *
   * Returns the decision so a caller (or a test) can see what was done.
   */
  supervise(taskId: string): SupervisorDecision {
    const active = this.graph
      .listPossibilities(taskId)
      .filter((p) => p.owner && !p.toFactId && !p.toGoalId);

    const input: SupervisorInput = {
      taskId,
      active,
      facts: this.graph.listFacts(taskId),
      ...(this.stallThresholdMs !== undefined ? { stallThresholdMs: this.stallThresholdMs } : {}),
    };

    const decision = decide(input, this.overlapThreshold);

    if (decision.terminate.length > 0) {
      this.log(
        "warn",
        `终止 ${decision.terminate.length} 条重复的探索线: ${decision.terminate.join(", ")}`,
      );
      for (const id of decision.terminate) {
        // Release the claim so the line can be re-explored, and so it
        // does not block the planner forever.
        this.graph.releasePossibility(id);
      }
    }

    if (decision.stalled.length > 0) {
      this.log(
        "warn",
        `回收 ${decision.stalled.length} 条停滞的探索线: ${decision.stalled.join(", ")}`,
      );
      for (const id of decision.stalled) {
        this.graph.releasePossibility(id);
      }
    }

    if (decision.replan) {
      this.log("info", "所有探索线已走死，需要重新规划");
    }

    return decision;
  }

  /**
   * Possibilities that should be dispatched next, after the supervisor has
   * pruned duplicates and stalled lines.
   */
  selectForDispatch(
    possibilities: PossibilityWithSources[],
    preferred: string[],
    limit: number,
  ): PossibilityWithSources[] {
    const open = possibilities.filter((p) => !p.toFactId && !p.toGoalId && !p.owner);
    const selected: PossibilityWithSources[] = [];
    const used = new Set<string>();

    for (const id of preferred) {
      const match = open.find((p) => p.id === id || p.id.startsWith(id) || id.startsWith(p.id));
      if (match && !used.has(match.id)) {
        selected.push(match);
        used.add(match.id);
        if (selected.length >= limit) return selected;
      }
    }
    for (const possibility of open) {
      if (selected.length >= limit) break;
      if (used.has(possibility.id)) continue;
      selected.push(possibility);
      used.add(possibility.id);
    }
    return selected;
  }
}
