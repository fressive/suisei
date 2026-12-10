import type { GraphService } from "../graph/graph-service.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { hasAttemptedPlatformHint } from "./auto-hint.ts";

/**
 * Hint policy — a hint is a last resort, not a first move.
 *
 * A platform hint costs points: per the platform contract, fetching one
 * reduces that challenge's score by a configured ratio, and the reduction
 * applies to the challenge as a whole. There is no refund for a hint the
 * agent turned out not to need, and no un-fetch.
 *
 * That makes the timing decision the whole game:
 *
 *  - Buying early is the worst case. It pays full price for information the
 *    agent was about to derive anyway, on a challenge it might have solved
 *    unaided.
 *  - Buying when the agent is genuinely stuck salvages a challenge that would
 *    otherwise score zero. A discounted solve beats no solve.
 *
 * So the gate opens only when two conditions hold together: the Task has
 * **spent real effort** (a minimum number of agent runs) and it is **worth
 * the discount** (its score clears a threshold). Either alone is the wrong
 * signal — a high-value challenge the agent has barely touched should be left
 * alone, and a cheap challenge the agent has hammered is not worth the
 * points.
 *
 * This is the operator's policy expressed as a rule, applied at the one place
 * a hint can be spent: the `container` tool's `hint` action.
 */

export interface HintPolicy {
  /** Minimum completed/in-flight agent runs before a hint is eligible. */
  minAttempts: number;
  /**
   * Minimum challenge score worth spending a hint on.
   *
   * Below this the discount is a larger share of a smaller prize, and the
   * agent's remaining budget is better spent elsewhere.
   */
  minScore: number;
  /**
   * When true, ignore the effort/score gate entirely.
   *
   * Reserved for a human decision — an operator who has read the challenge
   * and decided the hint is worth it. Nothing in the agent loop sets this.
   */
  force?: boolean;
  /**
   * When true, no hint may be spent at all, under any circumstance.
   *
   * This is the operator's "measure the agent, do not assist it" switch: a
   * run whose whole point is to find out what the agent can do unaided must
   * not have the effort/score gate silently open halfway through and spend
   * points on its behalf. It outranks `force` — a hard shutoff that a stray
   * `force` could bypass would not be a shutoff.
   *
   * The CLI's `tsec hint --yes` does not go through this gate, so an operator
   * can still buy a hint by hand while the agent loop is sealed off.
   */
  disabled?: boolean;
}

export const DEFAULT_HINT_POLICY: HintPolicy = {
  minAttempts: 2,
  minScore: 300,
};

export interface HintDecision {
  allowed: boolean;
  /** Why, in the operator's words. Shown to the agent when denied. */
  reason: string;
}

export interface HintGateInput {
  /** Facts on the Task. */
  factCount: number;
  /** Agent runs recorded against the Task (any kind). */
  attempts: number;
  /** Challenge score, when the platform recorded one. */
  score?: number;
  /** Whether a hint Fact already exists on the Task. */
  alreadyFetched: boolean;
  policy?: Partial<HintPolicy>;
}

/**
 * Decide whether a hint may be spent on this Task right now.
 *
 * Pure, so the policy is testable without a graph or a platform. Every denial
 * carries a reason the agent can act on — "not yet" must not read as "no".
 */
export function decideHint(input: HintGateInput): HintDecision {
  const policy: HintPolicy = { ...DEFAULT_HINT_POLICY, ...input.policy };

  // The hard shutoff is checked first, before `alreadyFetched`, so its reason
  // is the one the agent sees. An agent told "已经取过" on a task that has no
  // hint would go looking for a hint that does not exist.
  if (policy.disabled) {
    return {
      allowed: false,
      reason: "本次运行不取提示：这是一次无提示的能力测量，请完全依靠自己的侦察与推理推进。",
    };
  }

  if (input.alreadyFetched) {
    return {
      allowed: false,
      reason: "本题的提示已经取过了，不会重复扣分再取一次。请把现有提示当作已知事实使用。",
    };
  }

  if (policy.force) {
    return { allowed: true, reason: "已由操作者显式授权取提示。" };
  }

  if (input.attempts < policy.minAttempts) {
    return {
      allowed: false,
      reason:
        `提示是最后手段，会按比例扣分。本题目前只尝试了 ${input.attempts} 轮，` +
        `至少 ${policy.minAttempts} 轮后仍未突破才值得取。` +
        "现在请先自己推进：checkpoint 现有事实、换攻击面族、验证已有线索的下一步。",
    };
  }

  if (input.score !== undefined && input.score < policy.minScore) {
    return {
      allowed: false,
      reason:
        `本题满分 ${input.score}，低于 ${policy.minScore} 的阈值，` +
        "取提示的扣分占比不划算。请优先靠自己的能力推进。",
    };
  }

  const scoreNote = input.score !== undefined ? `（满分 ${input.score}）` : "";
  return {
    allowed: true,
    reason:
      `已尝试 ${input.attempts} 轮仍未突破${scoreNote}，` + "此时取提示可以救回这道题，允许。",
  };
}

/**
 * Apply the policy to a live Task.
 *
 * `attempts` counts every recorded agent run, including the planner's — a
 * Task that has been planned and dispatched twice has spent real budget even
 * if only one Subagent produced Facts.
 */
export function evaluateHintGate(options: {
  graph: GraphService;
  repos: Repositories;
  taskId: string;
  policy?: Partial<HintPolicy>;
}): HintDecision {
  const { graph, repos, taskId } = options;
  const task = graph.getTask(taskId);
  const facts = graph.listFacts(taskId);

  let attempts = 0;
  try {
    attempts = repos.agentRuns.listByTask(taskId).length;
  } catch {
    // A run history that cannot be read must not open the gate — fail closed,
    // since the wrong direction here spends points.
    attempts = Number.POSITIVE_INFINITY;
  }

  const rawScore = task?.meta?.["score"];
  const score = typeof rawScore === "number" ? rawScore : undefined;

  const alreadyFetched = hasAttemptedPlatformHint(facts, task?.meta);

  return decideHint({
    factCount: facts.length,
    attempts,
    ...(score !== undefined ? { score } : {}),
    alreadyFetched,
    ...(options.policy ? { policy: options.policy } : {}),
  });
}
