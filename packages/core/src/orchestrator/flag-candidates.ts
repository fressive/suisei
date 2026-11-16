import type { Fact, Goal } from "../types.ts";

/**
 * Flag-candidate bookkeeping.
 *
 * A multi-flag platform judges one submission at a time. The orchestrator's
 * fallback path (`judgeOpenGoals`) picks a candidate out of the Facts a
 * Subagent produced and hands it to the checker. On a Task with several
 * Goals, that fallback runs once per Goal — so a turn that produced one flag
 * Fact could get the same flag submitted against three different Goals, and
 * the next round could submit it again.
 *
 * The platform answers `duplicate` for a repeat, which is harmless to the
 * *score* but not to the *run*: each repeat is a round trip, and a rejected
 * candidate keeps being retried forever because nothing records that it was
 * already answered.
 *
 * The graph already holds the answer. Every submission — accepted or
 * rejected — lands as a Fact under `validation/<code>` (see the
 * `submit_flag` tool and the tsec checker). Reading those Facts back gives
 * the set of flags that have already been judged, which is exactly the set
 * the fallback must skip.
 *
 * This module is pure so the filtering rule can be tested without a platform.
 */

/** Facts whose namespace marks a judged submission. */
const VALIDATION_PATH = /^validation\//i;

/**
 * The flags a Task has already submitted to the platform, whatever the
 * verdict.
 *
 * Both verdicts are collected: an accepted flag must not be resubmitted
 * (the platform would call it a duplicate), and a rejected one must not
 * either (it was already judged wrong, and submitting it again wastes a
 * round trip and teaches nothing).
 */
export function extractJudgedFlags(facts: readonly Fact[]): Set<string> {
  const judged = new Set<string>();
  for (const fact of facts) {
    if (!VALIDATION_PATH.test(fact.path)) continue;
    for (const flag of extractFlagTokens(fact.content)) judged.add(flag);
  }
  return judged;
}

/** Flags the platform accepted, parsed from the same validation Facts. */
export function extractAcceptedFlags(facts: readonly Fact[]): Set<string> {
  const accepted = new Set<string>();
  for (const fact of facts) {
    if (!VALIDATION_PATH.test(fact.path)) continue;
    if (!/接受/.test(fact.content)) continue;
    for (const flag of extractFlagTokens(fact.content)) accepted.add(flag);
  }
  return accepted;
}

/**
 * Every `flag{...}` token in a string.
 *
 * The conventional wrapper is the only shape treated as a flag. A bare
 * token would match ordinary prose ("the admin flag") and blanket-exclude
 * legitimate candidates.
 */
export function extractFlagTokens(content: string): string[] {
  const tokens: string[] = [];
  const pattern = /flag\{[^}\s]{1,4096}\}/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}

/** True when the candidate is a `flag{...}` token already judged. */
export function isAlreadyJudged(candidate: string, judged: ReadonlySet<string>): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  return judged.has(trimmed);
}

export interface CandidateFilterResult {
  /** The candidate to use, or null if nothing usable is left. */
  candidate: string | null;
  /** Why the original candidate was dropped, when it was. */
  skipped?: { candidate: string; reason: string };
}

/**
 * Choose a candidate answer from a turn's Facts, skipping anything already
 * judged.
 *
 * Preference order is unchanged from the inline implementation this
 * replaces: a `flag{...}` Fact wins over a generic one, because the flag is
 * the addressable result. The difference is that a flag already seen is
 * passed over in favour of the next Fact rather than submitted again.
 */
export function selectCandidate(
  facts: readonly Fact[],
  judged: ReadonlySet<string>,
): CandidateFilterResult {
  // Pass 1: an unjudged `flag{...}`.
  for (const fact of facts) {
    for (const token of extractFlagTokens(fact.content)) {
      if (!judged.has(token)) return { candidate: token };
    }
  }

  // Pass 2: no new flag. Fall back to the last Fact's content, unless that
  // exact content is itself a flag we have already judged.
  const last = facts[facts.length - 1];
  if (!last) return { candidate: null };
  const lastFlags = extractFlagTokens(last.content);
  if (lastFlags.length > 0 && lastFlags.every((token) => judged.has(token))) {
    return {
      candidate: null,
      skipped: {
        candidate: lastFlags.join(", "),
        reason: "该 flag 已提交过（平台已判定），跳过重复提交",
      },
    };
  }
  return { candidate: last.content };
}

/**
 * Which Goals a directly-submitted flag should seal.
 *
 * `submit_flag` talks to the platform itself and records a `validation/*`
 * Fact, but it never goes through `CheckerService.check()`, so the Goal it
 * won stays open in the graph. On a 4-flag Task that means the board still
 * reads 0/4 after the platform scored flag #1, no `goal_satisfied` edge is
 * ever emitted, the wrap-up timer never starts, and every Subagent burns the
 * full 15-minute ceiling for the remaining 7 rounds.
 *
 * One accepted flag seals exactly one Goal. Counting distinct accepted
 * `flag{...}` tokens against already-sealed flag Goals keeps that invariant
 * even when the same flag was submitted several times (the platform answers
 * "already submitted" on repeats, which must not mint extra seals).
 */
export function goalsToSealFromAcceptedFlags(
  acceptedFlags: ReadonlySet<string>,
  goals: readonly Goal[],
): string[] {
  const flagGoals = goals.filter((goal) => goal.checkerName === "tsec-submit");
  const sealed = flagGoals.filter((goal) => goal.satisfied).length;
  const open = flagGoals.filter(
    (goal) => !goal.satisfied && goal.checkerKind !== "manual",
  );
  const budget = Math.max(0, acceptedFlags.size - sealed);
  return open.slice(0, budget).map((goal) => goal.id);
}
