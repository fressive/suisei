/**
 * Rate-limit pollution detection.
 *
 * A batch probe whose responses were dominated by the target's own limiter
 * (`429` / "too many requests") did not *test* the hypotheses it was sent to
 * test. Counting such a batch as a failed attempt makes the selector saturate
 * a family that was never actually disproven, which silently closes the only
 * viable line on a task.
 *
 * The distinction is load-bearing and must stay narrow:
 *
 *  - "this endpoint is rate limited" is a legitimate infrastructure Fact and
 *    proves nothing about the payload set either way;
 *  - "N of N responses in this batch were 429, so 0 candidates were really
 *    evaluated" means the batch is *unassessed*, not *negative*.
 *
 * Only the second shape may suppress saturation accounting. A batch that
 * mixes real verdicts with some 429 noise is still a real verdict.
 */

import type { Fact } from "../types.ts";

const IPV4_HOST_RE = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/;

/**
 * Responses that indicate the target's limiter answered instead of the application.
 *
 * The status codes are guarded against numeric context on both sides: a bare
 * `\b503\b` matches the `503` inside a measured ratio like `0.503`, and a
 * measurement of "bit 置位比 0.503" is not a rate-limit observation.
 */
const LIMITER_RESPONSE_RE =
  /(?<![\d.])(?:429|503)(?![\d.])|请求过于频繁|too\s*many\s*requests|rate[\s_-]?limit(?:ed|ing)?/i;

/**
 * A quantifier paired with a limiter status code, capturing what sits between.
 *
 * The gap is inspected by `hasAffirmedWholeBatchLimiter` rather than baked into
 * the pattern, because the two things that disqualify a match — a negation and
 * a competing status code — have to be judged *relative to the status code*,
 * not to the sentence. "全线转为 429：最终 315 条记录不可作为否定证据" is
 * pollution; the "不" belongs to the conclusion, not to the `429`.
 */
const QUANTIFIER_THEN_LIMITER_RE =
  /(?:全(?:部|为|数|线)|均为|皆为|清一色|100\s*%|\d+\s*\/\s*\d+)([^。；\n]{0,20}?)(?:429|503|请求过于频繁)/gi;

/** Negations and hedges that mean "the limiter did not answer this batch". */
const NEGATION_OR_HEDGE_RE = /(?:未|无|没有|不|非|零|并未|偶发|零星|少数|个别)/;

/** A different HTTP status sitting between the quantifier and the limiter code. */
const OTHER_STATUS_RE = /(?<![\d.])[2-5]\d{2}(?![\d.])/;

/**
 * Does the text affirm that the batch as a whole was answered by the limiter?
 *
 * Rejects the two shapes that only *look* like it:
 *  - a negation or hedge inside the gap ("全部 401 且未出现 429", "全程无 429",
 *    "全部 404，期间偶发 429");
 *  - a competing status code inside the gap, which means the quantifier
 *    described that other status, not the `429`.
 */
function hasAffirmedWholeBatchLimiter(content: string): boolean {
  QUANTIFIER_THEN_LIMITER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUANTIFIER_THEN_LIMITER_RE.exec(content)) !== null) {
    const gap = match[1] ?? "";
    if (NEGATION_OR_HEDGE_RE.test(gap)) continue;
    if (OTHER_STATUS_RE.test(gap)) continue;
    return true;
  }
  return false;
}

/**
 * Phrasings that state outright that nothing in the batch was really evaluated.
 *
 * The strongest signal, and it stands on its own: an agent that audited its
 * own artifacts and wrote "0 条被真实评估" has already told us the measurement
 * failed.
 */
const ZERO_EVALUATED_RE =
  /(?:0\s*条|零条|无一条|没有一条)[^。;；\n]{0,12}(?:被)?(?:真实|实际)?(?:评估|测试|验证)/i;

/** Fact paths that already carry infrastructure / edge semantics. */
const INFRA_PATH_PREFIXES = ["infra/", "blocked/"];

function isInfraPath(path: string): boolean {
  const normalized = path.trim().toLowerCase();
  return INFRA_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Does this Fact state that its own batch of probes was swallowed by the
 * target's limiter and therefore proves nothing about the payloads?
 *
 * Requires *both* a limiter-response mention and an explicit whole-batch
 * "unassessed" claim. A Fact that merely documents the limiter's threshold
 * (e.g. "429 after ~50 requests") returns `false` — that is a useful
 * infrastructure observation, not a polluted result set.
 */
export function isRateLimitPollutedFact(fact: Pick<Fact, "path" | "content">): boolean {
  const content = fact.content ?? "";
  if (!LIMITER_RESPONSE_RE.test(content)) return false;
  if (ZERO_EVALUATED_RE.test(content)) return true;
  return hasAffirmedWholeBatchLimiter(content);
}

/**
 * Whether an ended attempt produced *only* limiter-polluted or infrastructure
 * Facts, meaning it established no technical boundary of its own.
 *
 * Used to keep such attempts out of saturation accounting: the family was not
 * disproven, the measurement failed.
 */
export function isUnassessedAttempt(facts: readonly Pick<Fact, "path" | "content">[]): boolean {
  if (facts.length === 0) return false;
  return facts.every((fact) => isInfraPath(fact.path) || isRateLimitPollutedFact(fact));
}

/**
 * Resolve the target-side mutual-exclusion key for a Possibility, or
 * `undefined` when the line is not rate-sensitive **or** its target cannot be
 * identified.
 *
 * Rate-sensitive lines are the ones whose *volume* is the point: credential
 * spraying and broad sweeps. Running two of them against one target from one
 * egress address does not halve the wall-clock time — it merges both batches
 * into a single counter on the target side and returns `429` for work that was
 * never actually evaluated.
 *
 * Keying on `taskId + target` keeps the exclusion as narrow as the hazard: work
 * on a different target, or a non-rate-sensitive line on the same target, is
 * unaffected.
 *
 * An unidentifiable target returns `undefined` rather than a task-wide key.
 * Falling back to "one slot per Task" would serialize every spray and sweep in
 * the Task against each other — halving concurrency to protect against a
 * hazard that was never established. Doing nothing is the cheaper error.
 *
 * Prefer passing `assetKey` from `resolvePossibilityAssetKey`, which resolves
 * the source Facts' explicit `assetId` before falling back to a host literal.
 */
export function resolveRateSensitiveExclusiveKey(
  possibility: {
    taskId: string;
    description: string;
    costProfile?: { needBruteforce?: boolean; scope?: string } | null;
  },
  assetKey?: string,
): string | undefined {
  const profile = possibility.costProfile;
  const rateSensitive = profile?.needBruteforce === true || profile?.scope === "broad_scan";
  if (!rateSensitive) return undefined;
  const host =
    assetKey && assetKey !== "task"
      ? assetKey
      : IPV4_HOST_RE.exec(possibility.description)?.[1];
  if (!host) return undefined;
  return `${possibility.taskId}\0${host}`;
}
