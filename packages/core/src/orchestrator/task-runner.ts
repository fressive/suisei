import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { newId } from "../ids.ts";
import type { AgentRunRecord, TaskRunPhase } from "../types.ts";
import { Orchestrator } from "./orchestrator.ts";
import { LlmPlanner, type Planner } from "./planner.ts";
import { SupervisorRuntime } from "./supervisor-runtime.ts";

/**
 * TaskRunner — drives the main agent loop for one Task (spec §4.1).
 *
 * Each round:
 *   1. read the graph
 *   2. plan (declare new Possibilities, pick what to dispatch)
 *   3. dispatch Subagents concurrently, bounded by the concurrency limits
 *   4. let the checker seal satisfied Goals
 *   5. stop when all Goals are satisfied, or the Task is stopped, or the
 *      round budget is exhausted
 */

export interface TaskRunnerOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  orchestrator: Orchestrator;
  planner?: Planner;
  /** Runs the supervisor between rounds. Enabled by default. */
  supervisor?: SupervisorRuntime;
  /** Maximum number of rounds. */
  maxRounds?: number;
  /** Maximum concurrent dispatches per round. */
  maxDispatchPerRound?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
  onAgentUpdate?: (run: AgentRunRecord) => void;
}

export interface TaskRunCallbacks {
  maxRounds?: number;
  onRound?: (round: number) => void;
  onPhase?: (phase: TaskRunPhase, round: number, detail?: string) => void;
}

export interface RunSummary {
  taskId: string;
  rounds: number;
  completed: boolean;
  factsAdded: number;
  possibilitiesDeclared: number;
  goalsSatisfied: string[];
}

export class TaskRunner {
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private options: TaskRunnerOptions;

  constructor(options: TaskRunnerOptions) {
    this.options = { ...options };
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  updateOptions(
    patch: Partial<Pick<TaskRunnerOptions, "maxRounds" | "maxDispatchPerRound">>,
  ): void {
    this.options = { ...this.options, ...patch };
  }

  async run(taskId: string, runOptions?: TaskRunCallbacks): Promise<RunSummary> {
    const { graph, orchestrator, planner } = this.options;
    const maxRounds = runOptions?.maxRounds ?? this.options.maxRounds ?? 10;
    const maxDispatch = this.options.maxDispatchPerRound ?? 3;
    const emitPhase = (phase: TaskRunPhase, round: number, detail?: string): void => {
      this.options.onPhase?.(phase, round, detail);
      runOptions?.onPhase?.(phase, round, detail);
    };

    let rounds = 0;
    let factsAdded = 0;
    let possibilitiesDeclared = 0;
    const goalsSatisfied: string[] = [];

    while (rounds < maxRounds) {
      rounds++;
      this.options.onRound?.(rounds);
      runOptions?.onRound?.(rounds);

      const task = graph.getTask(taskId);
      if (!task) throw new Error(`task ${taskId} does not exist`);
      if (task.status === "stopped") {
        this.log("info", `task ${taskId} 已停止`);
        break;
      }
      if (task.status === "completed" || task.status === "finished") {
        this.log("info", `task ${taskId} 已完成`);
        break;
      }

      // --- 1. Read the graph ------------------------------------------------
      const state = orchestrator.readTaskState(taskId);
      const openGoals = orchestrator.openGoals(taskId);
      if (openGoals.length === 0) {
        graph.syncTaskCompletion(taskId);
        break;
      }

      // --- 2. Plan ----------------------------------------------------------
      emitPhase("planning", rounds, `规划第 ${rounds} 轮探索`);
      const project = graph.getProject(task.projectId);
      const plannerAgentId = newId("planner");
      const activePlanner =
        planner ??
        new LlmPlanner({
          repos: this.options.repos,
          ...(this.options.onAgentUpdate ? { onAgentUpdate: this.options.onAgentUpdate } : {}),
        });
      let plan: Awaited<ReturnType<Planner["plan"]>> = {
        declare: [],
        dispatch: [],
        reasoning: "",
      };
      try {
        plan = await activePlanner.plan({
          taskId,
          taskTitle: task.title,
          goals: state.goals,
          facts: state.facts,
          possibilities: state.possibilities,
          round: rounds,
          agentId: plannerAgentId,
          ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
        });
        if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
      } catch (error) {
        this.log("error", `planner failed: ${String(error)}`);
      }

      // Declare the planned Possibilities.
      const declaredIds: string[] = [];
      for (const declaration of plan.declare) {
        try {
          const created = graph.declarePossibility({
            taskId,
            description: declaration.description,
            from: declaration.from,
            path: declaration.path,
            creator: "main-agent",
          });
          declaredIds.push(created.id);
          possibilitiesDeclared++;
        } catch (error) {
          this.log("warn", `failed to declare "${declaration.description}": ${String(error)}`);
        }
      }

      if (declaredIds.length > 0 && this.options.repos.agentRuns.get(plannerAgentId)) {
        this.options.repos.agentRuns.update(plannerAgentId, {
          spawnedPossibilityIds: declaredIds,
        });
        const updatedPlanner = this.options.repos.agentRuns.get(plannerAgentId);
        if (updatedPlanner) {
          this.options.onAgentUpdate?.(updatedPlanner);
        }
      }

      // --- 3. Supervise, then pick what to dispatch ---------------------------
      // The supervisor prunes duplicate and stalled lines before the
      // planner's picks are honoured, so a dead line does not keep the
      // round's whole budget.
      const supervisor =
        this.options.supervisor ??
        new SupervisorRuntime({
          graph,
          orchestrator,
          ...(this.options.log ? { log: this.options.log } : {}),
        });
      supervisor.supervise(taskId);

      const allPossibilities = graph.listPossibilities(taskId);
      const candidates = supervisor.selectForDispatch(allPossibilities, plan.dispatch, maxDispatch);
      if (candidates.length === 0) {
        this.log("warn", `task ${taskId}: 没有可派发的探索方向`);
        break;
      }

      // --- 4. Dispatch concurrently -----------------------------------------
      emitPhase("dispatching", rounds, `并发派发 ${candidates.length} 个探索方向`);
      const results = await Promise.all(
        candidates.map((possibility) =>
          orchestrator.dispatch({
            taskId,
            possibility,
            round: rounds,
            plannerAgentId,
            ...(project?.settings.agentModel ? { agentModel: project.settings.agentModel } : {}),
          }),
        ),
      );
      for (const result of results) {
        factsAdded += result.committed.length;
        possibilitiesDeclared += result.newPossibilities.length;
      }

      // --- 5. Check completion ------------------------------------------------
      emitPhase("checking", rounds, "检验 Goal 完成条件");
      const goals = graph.listGoals(taskId);
      for (const goal of goals) {
        if (goal.satisfied && !goalsSatisfied.includes(goal.id)) {
          goalsSatisfied.push(goal.id);
        }
      }
      graph.syncTaskCompletion(taskId);

      const updated = graph.getTask(taskId);
      if (updated?.status === "completed" || updated?.status === "finished") {
        this.log("info", `task ${taskId} 全部 Goal 已满足`);
        break;
      }
    }

    const finalTask = this.options.graph.getTask(taskId);
    return {
      taskId,
      rounds,
      completed: finalTask?.status === "completed" || finalTask?.status === "finished",
      factsAdded,
      possibilitiesDeclared,
      goalsSatisfied,
    };
  }
}
