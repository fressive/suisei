import type { Asset, Fact, Goal, Task } from "../types.ts";

/**
 * Checker interface (spec §6.1).
 *
 * The checker's verdict is authoritative; an agent's own opinion is not.
 * Every checker — programmatic or LLM — must return a reason, because the
 * reason is recorded as a Fact and makes the judgment auditable.
 */

/**
 * What a Subagent submits for judgment.
 *
 * The checker judges a **result**, not a reasoning chain:
 *
 *   | domain     | result                                    |
 *   |------------|-------------------------------------------|
 *   | CTF        | `flag{abc}`                              |
 *   | pentest    | `RCE on host-A via stored XSS`            |
 *   | code audit | `SQLi in User.lookup, param id`          |
 *
 * `detail` carries the supporting material the checker needs to re-test the
 * claim — reproduction steps, a target, an evidence pointer.
 */
export interface CheckRequest {
  /** The Goal being judged. */
  goalId: string;
  /** The concrete result under judgment. */
  result: string;
  /** Supporting detail: how to reproduce, where the evidence lives. */
  detail?: string;
}

export interface CheckContext {
  task: Task;
  /** The Goal being judged. */
  goal: Goal;
  /** The result being judged — the thing the checker validates. */
  result: string;
  /** Supporting detail supplied with the result. */
  detail: string | null;
  /** All Facts in this Task. Context for the judge; not the subject. */
  facts: Fact[];
  assets: Asset[];
  /**
   * The candidate answer, kept as an alias of `result` for callers that
   * think in terms of "submitting an answer".
   */
  candidate: string | null;
}

export interface CheckResult {
  passed: boolean;
  /**
   * True when the submitted item itself was valid/accepted (for example, one
   * flag out of N on a multi-flag challenge) while the Goal as a whole is
   * not yet satisfied (`passed: false`).
   */
  accepted?: boolean;
  /** Why. Required — recorded as a Fact either way. */
  reason: string;
  /**
   * Optional Fact content produced by a passing or accepted check (e.g. the
   * flag value itself). Recorded as part of the verdict Fact.
   */
  factContent?: string;
}

export interface GoalChecker {
  /** Unique name. Programmatic: registered validator. LLM: judge config. */
  name: string;
  /** Judge the Goal. */
  verify(ctx: CheckContext): Promise<CheckResult>;
}

/**
 * Registry of programmatic checkers, keyed by name (spec §7.4).
 */
export class CheckerRegistry {
  private readonly programmatic = new Map<string, GoalChecker>();
  private readonly judges = new Map<string, GoalChecker>();

  register(checker: GoalChecker): void {
    this.programmatic.set(checker.name, checker);
  }

  registerJudge(checker: GoalChecker): void {
    this.judges.set(checker.name, checker);
  }

  getProgrammatic(name: string): GoalChecker | undefined {
    return this.programmatic.get(name);
  }

  getJudge(name: string): GoalChecker | undefined {
    return this.judges.get(name);
  }

  listProgrammatic(): string[] {
    return [...this.programmatic.keys()];
  }

  listJudges(): string[] {
    return [...this.judges.keys()];
  }
}
