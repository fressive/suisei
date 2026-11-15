import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { newId } from "../ids.ts";
import type { AgentRunRecord, TaskRunPhase } from "../types.ts";
import type { SupervisorDecision } from "../supervisor/supervisor.ts";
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
  /** Runs the supervisor between rounds and as an in-round watchdog. */
  supervisor?: SupervisorRuntime;
  /** Interval (ms) for periodic supervisor watchdog checks while Subagents run. Set `<= 0` to disable. */
  watchdogIntervalMs?: number;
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

    const supervisor =
      this.options.supervisor ??
      new SupervisorRuntime({
        graph,
        orchestrator,
        repos: this.options.repos,
        ...(this.options.onAgentUpdate ? { onAgentUpdate: this.options.onAgentUpdate } : {}),
        ...(this.options.log ? { log: this.options.log } : {}),
      });

    let rounds = 0;
    let factsAdded = 0;
    let possibilitiesDeclared = 0;
    const goalsSatisfied: string[] = [];
    let lastSupervisorDecision: SupervisorDecision | undefined;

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
          ...(lastSupervisorDecision ? { supervisorFeedback: lastSupervisorDecision } : {}),
          ...(project?.settings.plannerModel ? { model: project.settings.plannerModel } : {}),
        });
        if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
      } catch (error) {
        this.log("error", `planner failed: ${String(error)}`);
      }

      if (this.isHalted(taskId) || orchestrator.openGoals(taskId).length === 0) {
        if (orchestrator.openGoals(taskId).length === 0) {
          graph.syncTaskCompletion(taskId);
        }
        break;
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

      // --- 3. Supervise, deduplicate, and pick what to dispatch --------------
      emitPhase("supervising", rounds, `Supervisor 巡检第 ${rounds} 轮探索线`);
      const inspection = await supervisor.inspect(taskId, {
        trigger: "round",
        round: rounds,
        parentAgentId: plannerAgentId,
        preferredDispatch: plan.dispatch,
        maxDispatch,
      });
      lastSupervisorDecision = inspection.decision;

      const candidates = inspection.candidates;
      if (candidates.length === 0) {
        this.log("warn", `task ${taskId}: 没有可派发的探索方向`);
        break;
      }

      // --- 4. Dispatch concurrently + live Supervisor watchdog --------------
      emitPhase("dispatching", rounds, `并发派发 ${candidates.length} 个探索方向`);
      const watchdogMs = this.options.watchdogIntervalMs ?? 20_000;
      let watchdogTimer: NodeJS.Timeout | undefined;
      let watchdogInFlight = false;
      if (watchdogMs > 0 && Number.isFinite(watchdogMs)) {
        watchdogTimer = setInterval(() => {
          if (watchdogInFlight || this.isHalted(taskId)) return;
          watchdogInFlight = true;
          void supervisor
            .inspect(taskId, {
              trigger: "watchdog",
              round: rounds,
              parentAgentId: plannerAgentId,
            })
            .then((res) => {
              if (
                res.decision.terminate.length > 0 ||
                res.decision.stalled.length > 0 ||
                res.decision.replan ||
                res.decision.unaddressedGoals.length > 0
              ) {
                lastSupervisorDecision = res.decision;
              }
            })
            .catch((err) => {
              this.log(
                "warn",
                `supervisor watchdog failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            })
            .finally(() => {
              watchdogInFlight = false;
            });
        }, watchdogMs);
      }

      let results: Awaited<ReturnType<Orchestrator["dispatch"]>>[];
      try {
        results = await Promise.all(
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
      } finally {
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
        }
      }
      for (const result of results) {
        factsAdded += result.committed.length;
        possibilitiesDeclared += result.newPossibilities.length;
      }

      const collectSatisfiedGoals = (): void => {
        for (const goal of graph.listGoals(taskId)) {
          if (goal.satisfied && !goalsSatisfied.includes(goal.id)) {
            goalsSatisfied.push(goal.id);
          }
        }
      };

      if (this.isHalted(taskId)) {
        collectSatisfiedGoals();
        const current = graph.getTask(taskId);
        if (current?.status === "completed" || current?.status === "finished") {
          this.log("info", `task ${taskId} 全部 Goal 已满足`);
        } else {
          this.log("info", `task ${taskId} 已停止`);
        }
        break;
      }

      // --- 5. Check completion ------------------------------------------------
      emitPhase("checking", rounds, "检验 Goal 完成条件");
      collectSatisfiedGoals();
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

  private isHalted(taskId: string): boolean {
    const status = this.options.graph.getTask(taskId)?.status;
    return status === "stopped" || status === "completed" || status === "finished";
  }
}
