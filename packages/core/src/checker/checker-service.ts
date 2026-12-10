import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { validationPath, type Fact, type Goal, type Task } from "../types.ts";
import {
  CheckerRegistry,
  type CheckContext,
  type CheckRequest,
  type CheckResult,
} from "./types.ts";

/**
 * CheckerService runs the authoritative completion judgment (spec §6).
 *
 * The checker judges a **result**, not a reasoning chain: a flag, an RCE
 * claim, a SQLi finding. It re-tests that result against the real target and
 * answers "yes" or "no" with a reason.
 *
 * Two entry points, with different write behaviour:
 *
 *   - `judge()` — used by the Subagent-facing tool. Returns the verdict and
 *     **writes nothing**. The Subagent cannot land a Fact or seal a Goal.
 *   - `check()` — used by the main agent. Writes the judgment as a Fact and
 *     seals the Goal.
 *
 * The separation exists because of the single-writer rule (spec §2): the
 * main agent is the only writer to the Fact graph, so a Subagent asking for
 * a verdict cannot also record it.
 *
 * A *failed* judgment is also recorded as a Fact. That is not bookkeeping —
 * it is high-value information: it rules out a direction, and it must not be
 * explored a second time.
 */

export interface CheckOutcome {
  passed: boolean;
  /** True when partial progress was accepted while the Goal remains open. */
  accepted?: boolean;
  goal: Goal;
  reason: string;
  /** The judgment Fact. Written for both pass and fail. */
  fact: Fact;
  /** True when an existing identical/already-accepted validation Fact was reused without writing a duplicate. */
  reusedExisting?: boolean;
  /** The sealing Possibility, when the Goal was sealed by one. */
  sealingPossibilityId?: string;
}

const FLAG_TOKEN_RE = /flag\{[^}]+\}/gi;
const ACCEPTED_VALIDATION_RE = /(?:平台接受|平台已接收|部分成果已提交|已满足)/;
const REJECTED_VALIDATION_RE = /(?:平台拒绝|未满足|flag\s*错误)/;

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
   * Judge a result without writing anything.
   *
   * This is what the Subagent-facing tool calls. It answers "is this result
   * valid?" and nothing more — the verdict is returned to the agent, and the
   * main agent decides what to do with it.
   */
  async judge(request: CheckRequest): Promise<CheckResult> {
    const goal = this.repos.goals.get(request.goalId);
    if (!goal) {
      return {
        passed: false,
        reason: `goal ${request.goalId} does not exist`,
      };
    }
    if (goal.satisfied) {
      return {
        passed: true,
        reason: `goal 已在 ${goal.satisfiedAt ?? "更早"} 封口`,
      };
    }
    const task = this.repos.tasks.get(goal.taskId);
    if (!task) {
      return {
        passed: false,
        reason: `task ${goal.taskId} does not exist`,
      };
    }

    const alreadyAccepted = this.findAlreadyAcceptedMatch(goal, request.result);
    if (alreadyAccepted) {
      return {
        passed: false,
        accepted: true,
        reason: alreadyAccepted.reason,
      };
    }

    const context = this.buildContext(task, goal, request);
    const checker = this.resolveChecker(goal);
    if (!checker) {
      return {
        passed: false,
        reason:
          goal.checkerKind === "manual"
            ? "Goal 需要人工判定，自动 checker 不可用。"
            : `未找到 checker "${goal.checkerName ?? ""}" (kind=${goal.checkerKind})，降级为人工判定。`,
      };
    }
    try {
      return await checker.verify(context);
    } catch (error) {
      return {
        passed: false,
        reason: `checker 执行失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Record a verdict that was already obtained, and seal the Goal if it
   * passed.
   *
   * This is the write half of the two-step flow: the Subagent-facing tool
   * calls `judge()` to obtain a verdict, and the main agent calls this to
   * record it. The checker does **not** run again — a CTF submission or a
   * re-test is not free, and a platform may rate-limit repeated submits.
   */
  async commitVerdict(input: {
    taskId: string;
    goalId: string;
    passed: boolean;
    accepted?: boolean;
    reason: string;
    factContent?: string;
    /** The Possibility to seal when the check passed. */
    possibilityId?: string;
    /** Supporting Fact ids that produced or justify this verdict. */
    evidenceFactIds?: string[];
    /** Who is recording the judgment. */
    checkedBy?: string;
  }): Promise<CheckOutcome> {
    const goal = this.repos.goals.get(input.goalId);
    if (!goal) throw new Error(`goal ${input.goalId} does not exist`);

    if (goal.satisfied) {
      const sealingFact = goal.satisfiedByFactId
        ? this.repos.facts.get(goal.satisfiedByFactId)
        : undefined;
      return {
        passed: true,
        goal,
        reason: `goal 已在 ${goal.satisfiedAt ?? "更早"} 封口`,
        fact: sealingFact as Fact,
      };
    }

    const result: CheckResult = {
      passed: input.passed,
      ...(input.accepted ? { accepted: true } : {}),
      reason: input.reason,
      ...(input.factContent ? { factContent: input.factContent } : {}),
    };
    const { fact, reused } = this.recordJudgmentFact(goal, result, input.checkedBy);

    return this.finish(goal, result, fact, {
      ...(reused ? { reusedFact: true } : {}),
      ...(input.possibilityId ? { possibilityId: input.possibilityId } : {}),
      ...(input.evidenceFactIds ? { evidenceFactIds: input.evidenceFactIds } : {}),
    });
  }

  /**
   * Judge a Goal and record the verdict.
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
   */
  async check(input: {
    taskId: string;
    goalId: string;
    /** The result under judgment. */
    result?: string;
    /** Supporting detail for re-testing the result. */
    detail?: string;
    /**
     * The Possibility whose exploration led to this judgment. It is used
     * as the sealing edge *only if it is still open* — a Possibility that
     * already concluded with a Fact keeps that edge, and a fresh
     * Possibility is declared to carry the Goal.
     */
    possibilityId?: string;
    /** Supporting Fact ids that produced or justify this check. */
    evidenceFactIds?: string[];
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

    const request: CheckRequest = {
      goalId: goal.id,
      result: input.result ?? "",
      ...(input.detail ? { detail: input.detail } : {}),
    };
    const alreadyAccepted = this.findAlreadyAcceptedMatch(goal, request.result);
    if (alreadyAccepted) {
      return {
        passed: false,
        accepted: true,
        goal,
        fact: alreadyAccepted.fact,
        reusedExisting: true,
        reason: alreadyAccepted.reason,
      };
    }

    const context = this.buildContext(task, goal, request);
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

    const { fact, reused } = this.recordJudgmentFact(goal, result, input.checkedBy);

    return this.finish(goal, result, fact, {
      ...(reused ? { reusedFact: true } : {}),
      ...(input.possibilityId ? { possibilityId: input.possibilityId } : {}),
      ...(input.evidenceFactIds ? { evidenceFactIds: input.evidenceFactIds } : {}),
    });
  }

  private findAlreadyAcceptedMatch(
    goal: Goal,
    resultText: string,
  ): { fact: Fact; reason: string } | undefined {
    if (goal.satisfied) return undefined;
    const fact = this.findAcceptedFlagFact(goal.taskId, goal.id, resultText);
    if (!fact) return undefined;
    const matchedTok = resultText.match(FLAG_TOKEN_RE)?.[0]?.trim() ?? "";
    const reason = matchedTok
      ? `该 flag (${matchedTok}) 已由同任务先前提交验收，无需重复提交或重复记录。`
      : "该 flag 已由同任务先前提交验收，无需重复提交或重复记录。";
    return { fact, reason };
  }

  private findAcceptedFlagFact(taskId: string, goalId: string, candidateText: string): Fact | undefined {
    const candidateTokens = (candidateText.match(FLAG_TOKEN_RE) ?? []).map((t) => t.trim());
    if (candidateTokens.length === 0) return undefined;
    const candidateSet = new Set(candidateTokens);
    const targetPath = validationPath(goalId);
    for (const fact of this.repos.facts.listByTask(taskId)) {
      if (fact.path !== targetPath) continue;
      if (REJECTED_VALIDATION_RE.test(fact.content) || !ACCEPTED_VALIDATION_RE.test(fact.content)) {
        continue;
      }
      const existingTokens = fact.content.match(FLAG_TOKEN_RE) ?? [];
      if (existingTokens.some((tok) => candidateSet.has(tok.trim()))) {
        return fact;
      }
    }
    return undefined;
  }

  private recordJudgmentFact(
    goal: Goal,
    result: CheckResult,
    checkedBy?: string,
  ): { fact: Fact; reused: boolean } {
    const partialDetail =
      result.accepted && result.factContent && !result.reason.includes(result.factContent)
        ? `${result.factContent}；${result.reason}`
        : result.reason;

    if (result.accepted && !result.passed) {
      const existingAccepted = this.findAcceptedFlagFact(goal.taskId, goal.id, partialDetail);
      if (existingAccepted) {
        return { fact: existingAccepted, reused: true };
      }
    }

    const judgmentContent = result.passed
      ? `checker 判定 goal ${goal.id} 已满足，理由：${result.reason}`
      : result.accepted
        ? `checker 确认 goal ${goal.id} 部分成果已提交（Goal 尚未全部满足）：${partialDetail}`
        : `checker 判定 goal ${goal.id} 未满足，理由：${result.reason}`;

    const fact = this.graph.addFact({
      taskId: goal.taskId,
      content: judgmentContent,
      path: validationPath(goal.id),
      origin: "system",
      discoveredBy: checkedBy ?? "checker",
    });
    if (fact) return { fact, reused: false };

    // The identical judgment was already recorded — reuse it rather than failing.
    const existing = this.repos.facts
      .listByTask(goal.taskId)
      .find((f) => f.content === judgmentContent);
    if (!existing) {
      throw new Error(`judgment fact for goal ${goal.id} could not be recorded`);
    }
    return { fact: existing, reused: true };
  }

  private linkJudgmentEvidence(
    goal: Goal,
    judgmentFact: Fact,
    passed: boolean,
    accepted?: boolean,
    evidenceFactIds?: string[],
    possibilityId?: string,
  ): void {
    const taskFactIds = new Set(this.repos.facts.listByTask(goal.taskId).map((f) => f.id));
    let candidates: string[] = [];

    if (evidenceFactIds && evidenceFactIds.length > 0) {
      candidates = evidenceFactIds;
    } else if (possibilityId) {
      const possibility = this.repos.possibilities.get(possibilityId);
      if (possibility) {
        const targets = this.repos.possibilities.listTargets(possibilityId);
        candidates =
          targets.length > 0
            ? targets
            : !possibility.toFactId && !possibility.toGoalId
              ? this.repos.possibilities.listSources(possibilityId)
              : [];
      }
    }

    const supportingIds = Array.from(new Set(candidates)).filter(
      (id) => id !== judgmentFact.id && taskFactIds.has(id),
    );
    if (supportingIds.length === 0) return;

    const alreadyLinked = this.repos.possibilities
      .listConcluding(judgmentFact.id)
      .some((edge) => edge.creator === "checker");
    if (alreadyLinked) return;

    const evidenceEdge = this.graph.declarePossibility({
      taskId: goal.taskId,
      description: passed
        ? `提交 checker 复核 goal ${goal.id}`
        : accepted
          ? `记录 checker 阶段验证 goal ${goal.id}`
          : `checker 复核未通过 goal ${goal.id}`,
      from: supportingIds,
      path: validationPath(goal.id),
      creator: "checker",
    });
    this.graph.concludePossibility({
      possibilityId: evidenceEdge.id,
      factId: judgmentFact.id,
    });
  }

  private buildContext(task: Task, goal: Goal, request: CheckRequest): CheckContext {
    return {
      task,
      goal,
      result: request.result,
      detail: request.detail ?? null,
      facts: this.repos.facts.listByTask(goal.taskId),
      assets: this.repos.assets.listByProject(task.projectId),
      candidate: request.result || null,
    };
  }

  private finish(
    goal: Goal,
    result: CheckResult,
    fact: Fact,
    options: {
      reusedFact?: boolean;
      possibilityId?: string;
      evidenceFactIds?: string[];
    } = {},
  ): CheckOutcome {
    const { reusedFact, possibilityId, evidenceFactIds } = options;

    if (!reusedFact) {
      this.linkJudgmentEvidence(
        goal,
        fact,
        result.passed,
        result.accepted,
        evidenceFactIds,
        possibilityId,
      );
    }

    if (!result.passed) {
      // Failed or partial judgment: do NOT seal. The linked Fact records progress or rules out the attempt.
      return {
        passed: false,
        ...(result.accepted ? { accepted: true } : {}),
        goal,
        reason: result.reason,
        fact,
        ...(reusedFact ? { reusedExisting: true } : {}),
      };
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
        return this.registry.getJudge(goal.checkerName || "default");
      case "manual":
        // Manual goals are never auto-satisfied.
        return undefined;
    }
  }
}
