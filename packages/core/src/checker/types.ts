import type { Asset, Fact, Goal, Task } from "../types.ts";

/**
 * Checker interface (spec §6.1).
 *
 * The checker's verdict is authoritative; an agent's own opinion is not.
 * Every checker — programmatic or LLM — must return a reason, because the
 * reason is recorded as a Fact and makes the judgment auditable.
 */

export interface CheckContext {
  task: Task;
  /** The Goal being judged. */
  goal: Goal;
  /** All Facts in this Task. */
  facts: Fact[];
  assets: Asset[];
  /** The candidate answer (e.g. a flag string). */
  candidate: string | null;
}

export interface CheckResult {
  passed: boolean;
  /** Why. Required — recorded as a Fact either way. */
  reason: string;
  /**
   * Optional Fact content produced by a passing check (e.g. the flag value
   * itself). Recorded as the sealing Fact.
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
