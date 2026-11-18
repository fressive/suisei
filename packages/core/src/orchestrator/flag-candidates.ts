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

export interface PlatformFlagGoalReconcileOptions {
  /** Expected total number of flags required by this Task (overrides inference). */
  expectedFlagCount?: number;
  /** True only when the platform explicitly confirmed all flags are solved. */
  platformCompleted?: boolean;
  /** Optional Task Facts (`validation/*`, `challenge/*`, `__goal__`) used to infer progress & completion. */
  facts?: readonly Fact[];
  /** Optional explicit `TaskMeta.flagCount`. */
  taskFlagCount?: number;
}

const GOAL_FLAG_COUNT_RE = /(?:全部|共)\s*(\d+)\s*个\s*flag/gi;
const ACCEPTED_PROGRESS_COUNT_RE = /当前已解\s*\d+\s*\/\s*(\d+)/gi;
const LUMPED_MULTI_FLAG_TEXT_RE = /全部\s*\d*\s*个?\s*flag|全部\s*flag/i;
const PLATFORM_COMPLETED_TEXT_RE = /本题已全部通关/;
const PLATFORM_INCOMPLETE_TEXT_RE =
  /Goal 尚未全部满足|还剩\s*[1-9]\d*\s*个\s*flag|仍有未提交的 flag|无法从平台确认剩余 flag 数量/;

/**
 * Infer how many flags a Task requires from `TaskMeta.flagCount`, Goal wording
 * (`全部 N 个 flag`), challenge metadata Facts (`共 N 个 flag`), and platform
 * progress responses (`当前已解 X/N`).
 */
export function inferExpectedFlagCount(
  goals: readonly Goal[],
  facts: readonly Fact[] = [],
  taskFlagCount?: number,
): number | undefined {
  let maxCount =
    typeof taskFlagCount === "number" && Number.isInteger(taskFlagCount) && taskFlagCount > 0
      ? taskFlagCount
      : 0;

  const scanText = (text: string, pattern: RegExp): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > maxCount) {
        maxCount = n;
      }
    }
  };

  for (const goal of goals) {
    scanText(`${goal.description}\n${goal.criteria}`, GOAL_FLAG_COUNT_RE);
  }
  for (const fact of facts) {
    if (
      fact.path === "__goal__" ||
      fact.path.startsWith("challenge/") ||
      VALIDATION_PATH.test(fact.path)
    ) {
      scanText(fact.content, GOAL_FLAG_COUNT_RE);
      if (VALIDATION_PATH.test(fact.path)) {
        scanText(fact.content, ACCEPTED_PROGRESS_COUNT_RE);
      }
    }
  }

  return maxCount > 0 ? maxCount : undefined;
}

/**
 * Determine whether chronological `validation/*` Facts end with an explicit
 * platform confirmation that all flags for the challenge are completed.
 */
export function hasPlatformCompletionConfirmation(facts: readonly Fact[]): boolean {
  const ordered = facts
    .filter((fact) => VALIDATION_PATH.test(fact.path))
    .slice()
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  let completed = false;
  for (const fact of ordered) {
    if (!/接受|已接收/.test(fact.content)) continue;
    if (/平台拒绝|flag 错误/.test(fact.content)) continue;
    if (PLATFORM_INCOMPLETE_TEXT_RE.test(fact.content)) {
      completed = false;
      continue;
    }
    if (PLATFORM_COMPLETED_TEXT_RE.test(fact.content)) {
      completed = true;
    }
  }
  return completed;
}

function hasActiveIncompleteValidation(facts: readonly Fact[]): boolean {
  const ordered = facts
    .filter((fact) => VALIDATION_PATH.test(fact.path))
    .slice()
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  let incomplete = false;
  for (const fact of ordered) {
    if (!/接受|已接收/.test(fact.content)) continue;
    if (/平台拒绝|flag 错误/.test(fact.content)) continue;
    if (PLATFORM_INCOMPLETE_TEXT_RE.test(fact.content)) {
      incomplete = true;
    } else if (PLATFORM_COMPLETED_TEXT_RE.test(fact.content)) {
      incomplete = false;
    }
  }
  return incomplete;
}

/**
 * Which Goals a directly-submitted flag should seal.
 *
 * Supports two Goal layouts safely:
 * - Split per-flag Goals (`flagCount <= flagGoals.length`): one accepted flag
 *   seals one open Goal, capped by distinct accepted flags.
 * - Single lumped multi-flag Goal (`取得 X 的全部 N 个 flag`, where
 *   `flagGoals.length < N` or the Goal explicitly requests all flags): NEVER
 *   seals on partial flags; seals only once all `expectedFlagCount` flags are
 *   accepted or the platform explicitly confirms `本题已全部通关`.
 */
export function goalsToSealFromAcceptedFlags(
  acceptedFlags: ReadonlySet<string>,
  goals: readonly Goal[],
  options?: PlatformFlagGoalReconcileOptions,
): string[] {
  const flagGoals = goals.filter((goal) => goal.checkerName === "tsec-submit");
  const sealed = flagGoals.filter((goal) => goal.satisfied).length;
  const open = flagGoals.filter((goal) => !goal.satisfied && goal.checkerKind !== "manual");
  if (open.length === 0) return [];

  const expectedFlagCount =
    options?.expectedFlagCount ??
    inferExpectedFlagCount(goals, options?.facts, options?.taskFlagCount);
  const explicitMultiFlagLump = open.some((goal) =>
    LUMPED_MULTI_FLAG_TEXT_RE.test(`${goal.description}\n${goal.criteria}`),
  );
  const isLumpedMultiFlag =
    (expectedFlagCount !== undefined && expectedFlagCount > flagGoals.length) ||
    explicitMultiFlagLump;

  const platformCompleted =
    options?.platformCompleted ??
    (options?.facts ? hasPlatformCompletionConfirmation(options.facts) : false);
  const incompleteActive = options?.facts ? hasActiveIncompleteValidation(options.facts) : false;

  if (isLumpedMultiFlag || (flagGoals.length === 1 && incompleteActive)) {
    const reachedExpectedCount =
      expectedFlagCount !== undefined &&
      expectedFlagCount > 0 &&
      acceptedFlags.size >= expectedFlagCount &&
      !incompleteActive;

    if (!platformCompleted && !reachedExpectedCount) {
      return [];
    }
    return [open[0]!.id];
  }

  const budget = Math.max(0, acceptedFlags.size - sealed);
  return open.slice(0, budget).map((goal) => goal.id);
}
