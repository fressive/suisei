import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { validationPath, type Fact, type Goal } from "../types.ts";
import { CheckerRegistry, type CheckContext, type CheckResult } from "./types.ts";

/**
 * CheckerService runs the authoritative completion judgment (spec §6).
 *
 * The ordering rule (spec §6.5) is load-bearing:
 *
 *   1. checker passes
 *   2. write the judgment as a Fact (path = validation/<goal-id>)
 *   3. let that Fact seal the Possibility
 *   4. mark the Goal satisfied
 *
 * The Fact must be written first because `possibilities.to_fact_id` has a
 * foreign key into `facts`.
 *
 * A *failed* judgment is also recorded as a Fact. That is not bookkeeping —
 * it is high-value information: it rules out a direction, and it must not be
 * explored a second time.
 */

export interface CheckOutcome {
  passed: boolean;
  goal: Goal;
  reason: string;
  /** The judgment Fact. Written for both pass and fail. */
  fact: Fact;
  /** The sealing Possibility, when the Goal was sealed by one. */
  sealingPossibilityId?: string;
}

export class CheckerService {
  private readonly graph: GraphService;
  private readonly repos: Repositories;
  private readonly registry: CheckerRegistry;

  constructor(graph: GraphService, repos: Repositories, registry: CheckerRegistry) {
    this.graph = graph;
    this.repos = repos;
    this.registry = registry;
  }

  /**
   * Judge a Goal.
   *
   * Dispatches on `goals.checker_kind`:
   *   - programmatic: look up a registered validator by name
   *   - llm:         look up a judge config by name
   *   - manual:      never auto-passes; requires an external marker
   */
  async check(input: {
    taskId: string;
    goalId: string;
    candidate?: string | null;
    /**
     * The Possibility whose exploration led to this judgment. It is used
     * as the sealing edge *only if it is still open* — a Possibility that
     * already concluded with a Fact keeps that edge, and a fresh
     * Possibility is declared to carry the Goal.
     */
    possibilityId?: string;
    /** Who is running the check. Recorded on the judgment Fact. */
    checkedBy?: string;
  }): Promise<CheckOutcome> {
    const goal = this.repos.goals.get(input.goalId);
    if (!goal) throw new Error(`goal ${input.goalId} does not exist`);
    const task = this.repos.tasks.get(goal.taskId);
    if (!task) throw new Error(`task ${goal.taskId} does not exist`);

    // An already-satisfied Goal is not re-judged: sealing is terminal, and
    // a second check would try to seal it again. Report the standing
    // conclusion instead of throwing.
    if (goal.satisfied) {
      const sealingFact = goal.satisfiedByFactId
        ? this.repos.facts.get(goal.satisfiedByFactId)
        : undefined;
      return {
        passed: true,
        goal,
        reason: `goal 已在 ${goal.satisfiedAt ?? "更早"} 封口${
          sealingFact ? `，判定依据: ${sealingFact.content}` : ""
        }`,
        fact: sealingFact as Fact,
      };
    }

    const context: CheckContext = {
      task,
      goal,
      facts: this.repos.facts.listByTask(goal.taskId),
      assets: this.repos.assets.listByProject(task.projectId),
      candidate: input.candidate ?? null,
    };

    const checker = this.resolveChecker(goal);
    let result: CheckResult;

    if (!checker) {
      // No checker available — degrade to manual. The Goal keeps
      // checker_kind = 'manual' so auditors know this conclusion has no
      // automated referee behind it (spec §6.1, `intent.md`).
      result = {
        passed: false,
        reason:
          goal.checkerKind === "manual"
            ? "Goal 需要人工判定，自动 checker 不可用。"
            : `未找到 checker "${goal.checkerName ?? ""}" (kind=${goal.checkerKind})，降级为人工判定。`,
      };
    } else {
      result = await checker.verify(context);
    }

    // The judgment is a Fact — passed or failed.
    const judgmentContent = result.passed
      ? `checker 判定 goal ${goal.id} 已满足，理由：${result.reason}`
      : `checker 判定 goal ${goal.id} 未满足，理由：${result.reason}`;

    const fact = this.graph.addFact({
      taskId: goal.taskId,
      content: judgmentContent,
      path: validationPath(goal.id),
      origin: "system",
      discoveredBy: input.checkedBy ?? "checker",
    });

    if (!fact) {
      // The identical judgment was already recorded — reuse it rather
      // than failing the whole check.
      const existing = this.repos.facts
        .listByTask(goal.taskId)
        .find((f) => f.content === judgmentContent);
      if (!existing) {
        throw new Error(`judgment fact for goal ${goal.id} could not be recorded`);
      }
      return this.finish(goal, result, existing, input.possibilityId);
    }

    return this.finish(goal, result, fact, input.possibilityId);
  }

  private finish(
    goal: Goal,
    result: CheckResult,
    fact: Fact,
    possibilityId?: string,
  ): CheckOutcome {
    if (!result.passed) {
      // Failed judgment: do NOT seal. The Fact alone rules out the
      // direction. Exploration continues.
      return { passed: false, goal, reason: result.reason, fact };
    }

    // --- Seal the Goal ------------------------------------------------------
    // A Goal is sealed by *a* Possibility pointing at it. The Possibility
    // that produced the evidence has usually already concluded with that
    // evidence, so it cannot also carry the Goal edge (conclusion is
    // terminal). In that case declare a dedicated sealing Possibility.
    let sealingId: string | undefined;

    if (possibilityId) {
      const possibility = this.repos.possibilities.get(possibilityId);
      if (possibility && !possibility.toFactId && !possibility.toGoalId) {
        sealingId = possibilityId;
      }
    }

    if (!sealingId) {
      // Declare the sealing edge: from the judgment Fact to the Goal.
      sealingId = this.graph.declarePossibility({
        taskId: goal.taskId,
        description: `封口 goal ${goal.id}: ${goal.description}`,
        from: [fact.id],
        path: validationPath(goal.id),
        creator: "checker",
      }).id;
    }

    this.graph.sealGoal({
      goalId: goal.id,
      factId: fact.id,
      possibilityId: sealingId,
    });
    const updated = this.repos.goals.get(goal.id) as Goal;
    return {
      passed: true,
      goal: updated,
      reason: result.reason,
      fact,
      sealingPossibilityId: sealingId,
    };
  }

  private resolveChecker(goal: Goal) {
    switch (goal.checkerKind) {
      case "programmatic":
        return goal.checkerName ? this.registry.getProgrammatic(goal.checkerName) : undefined;
      case "llm":
        return goal.checkerName ? this.registry.getJudge(goal.checkerName) : undefined;
      case "manual":
        // Manual goals are never auto-satisfied.
        return undefined;
    }
  }
}
