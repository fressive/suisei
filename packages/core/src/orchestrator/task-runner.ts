import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerService } from "../checker/checker-service.ts";
import type { PossibilityWithSources } from "../types.ts";
import { Orchestrator } from "./orchestrator.ts";
import { LlmPlanner, type Planner } from "./planner.ts";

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
	/** Maximum number of rounds. */
	maxRounds?: number;
	/** Maximum concurrent dispatches per round. */
	maxDispatchPerRound?: number;
	log?: (level: "info" | "warn" | "error", message: string) => void;
	onRound?: (round: number) => void;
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

	private readonly options: TaskRunnerOptions;

	constructor(options: TaskRunnerOptions) {
		this.options = options;
		this.log =
			options.log ??
			((level, message) => {
				const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
				console.error(`${prefix} ${message}`);
			});
	}

	async run(taskId: string): Promise<RunSummary> {
		const { graph, orchestrator, planner } = this.options;
		const maxRounds = this.options.maxRounds ?? 10;
		const maxDispatch = this.options.maxDispatchPerRound ?? 3;

		let rounds = 0;
		let factsAdded = 0;
		let possibilitiesDeclared = 0;
		const goalsSatisfied: string[] = [];

		while (rounds < maxRounds) {
			rounds++;
			this.options.onRound?.(rounds);

			const task = graph.getTask(taskId);
			if (!task) throw new Error(`task ${taskId} does not exist`);
			if (task.status === "stopped") {
				this.log("info", `task ${taskId} 已停止`);
				break;
			}
			if (task.status === "completed") {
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
			const activePlanner = planner ?? new LlmPlanner();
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
				});
				if (plan.reasoning) this.log("info", `plan: ${plan.reasoning}`);
			} catch (error) {
				this.log("error", `planner failed: ${String(error)}`);
			}

			// Declare the planned Possibilities.
			for (const declaration of plan.declare) {
				try {
					graph.declarePossibility({
						taskId,
						description: declaration.description,
						from: declaration.from,
						path: declaration.path,
						creator: "main-agent",
					});
					possibilitiesDeclared++;
				} catch (error) {
					this.log(
						"warn",
						`failed to declare "${declaration.description}": ${String(error)}`,
					);
				}
			}

			// --- 3. Pick what to dispatch -----------------------------------------
			const allPossibilities = graph.listPossibilities(taskId);
			const candidates = this.selectDispatch(
				allPossibilities,
				plan.dispatch,
				maxDispatch,
			);
			if (candidates.length === 0) {
				this.log("warn", `task ${taskId}: 没有可派发的探索方向`);
				break;
			}

			// --- 4. Dispatch concurrently -----------------------------------------
			const results = await Promise.all(
				candidates.map((possibility) =>
					orchestrator.dispatch({ taskId, possibility }),
				),
			);
			for (const result of results) {
				factsAdded += result.committed.length;
				possibilitiesDeclared += result.newPossibilities.length;
			}

			// --- 5. Check completion ------------------------------------------------
			const goals = graph.listGoals(taskId);
			for (const goal of goals) {
				if (goal.satisfied && !goalsSatisfied.includes(goal.id)) {
					goalsSatisfied.push(goal.id);
				}
			}
			graph.syncTaskCompletion(taskId);

			const updated = graph.getTask(taskId);
			if (updated?.status === "completed") {
				this.log("info", `task ${taskId} 全部 Goal 已满足`);
				break;
			}
		}

		const finalTask = this.options.graph.getTask(taskId);
		return {
			taskId,
			rounds,
			completed: finalTask?.status === "completed",
			factsAdded,
			possibilitiesDeclared,
			goalsSatisfied,
		};
	}

	/**
	 * Choose which Possibilities to dispatch.
	 *
	 * The planner's picks come first, in its stated order. Anything else is
	 * appended so that unclaimed lines still make progress when the planner
	 * is silent.
	 */
	private selectDispatch(
		possibilities: PossibilityWithSources[],
		preferred: string[],
		limit: number,
	): PossibilityWithSources[] {
		const open = possibilities.filter(
			(p) => !p.toFactId && !p.toGoalId && !p.owner,
		);
		const selected: PossibilityWithSources[] = [];
		const used = new Set<string>();

		for (const id of preferred) {
			// The planner may refer to a Possibility by a truncated id.
			const match = open.find(
				(p) => p.id === id || p.id.startsWith(id) || id.startsWith(p.id),
			);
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
