import { mergeTokenUsageSummaries, summarizeMessagesTokenUsage } from "../agent/usage.ts";
import { inferTaskCategory } from "../orchestrator/category.ts";
import { extractFlagTokens } from "../orchestrator/flag-candidates.ts";
import {
  computeCausalDifficulty,
  isAcceptedValidationFact,
  type CausalDifficultyMetrics,
} from "./causal-difficulty.ts";
import type {
  AgentRunRecord,
  Fact,
  Goal,
  PossibilityWithSources,
  Task,
  TaskStatus,
  TokenUsageSummary,
} from "../types.ts";

export interface BroadcastStatsSnapshot {
  batchesSent: number;
  deliveriesSent: number;
  factsBroadcasted: number;
}

/**
 * Cache hit rate over the canonical metric denominator.
 *
 * The denominator is `input + cacheRead` — the uncached input plus the cached
 * input that was served from cache. It deliberately excludes `cacheWrite`
 * (tokens written into the cache are not a cache hit), which is why this
 * helper exists: the web panel has its own display-oriented variant that
 * includes `cacheWrite`, and mixing the two would show two different hit
 * rates for the same task.
 */
export function computeCacheHitRate(counters: { input: number; cacheRead: number }): number {
  const denominator = counters.input + counters.cacheRead;
  return denominator > 0 ? counters.cacheRead / denominator : 0;
}

export interface TaskCostBreakdown {
  /** Whether provider usage reported non-zero USD cost (`false` falls back to Token efficiency ratios). */
  hasUsdCost: boolean;
  totalCost: number;
  totalTokens: number;
  /** Subagent runs contributing directly to winning Facts or sealing Goals. */
  winningLineCost: number;
  winningLineTokens: number;
  /** Non-winning Subagent runs that still produced at least one Fact. */
  productiveCost: number;
  productiveTokens: number;
  /** Subagent runs that produced zero Facts and claimed zero Goals. */
  wasteCost: number;
  wasteTokens: number;
  /** Non-subagent control plane runs (planner, supervisor, judge). */
  overheadCost: number;
  overheadTokens: number;
  /**
   * Share of total budget spent on the winning causal path.
   * Uses USD cost when reported, falling back to total tokens for custom providers without pricing.
   */
  goodputCostRatio: number;
  /** Share of total budget spent on winning + productive exploration (USD or Token fallback). */
  productiveCostRatio: number;
  /** Share of total budget spent on zero-yield Subagents (USD or Token fallback). */
  wasteRatio: number;
  /** Share of total budget spent on control-plane overhead (USD or Token fallback). */
  overheadRatio: number;
  /** totalCost / max(1, criticalPathHops || currentMaxCausalDepth). */
  costPerHop: number;
  /** totalCost / acceptedFlagCount (null when no flags accepted yet). */
  costPerAcceptedFlag: number | null;
  /** totalCost / max(1, difficultyScore). */
  costPerDifficultyUnit: number;
  /** totalTokens / max(1, criticalPathHops || currentMaxCausalDepth). */
  tokensPerHop: number;
  /** totalTokens / acceptedFlagCount (null when no flags accepted yet). */
  tokensPerAcceptedFlag: number | null;
  /** totalTokens / max(1, difficultyScore). */
  tokensPerDifficultyUnit: number;
  /** cacheRead / (input + cacheRead) (0 when denominator === 0). */
  cacheHitRate: number;
}

export type TaskOutlierReason =
  | "high_waste_cost"
  | "duplicate_flag_submits"
  | "repeated_timeouts"
  | "container_restarts"
  | "high_overhead"
  | "low_goodput";

export interface TaskScheduleWindow {
  /** ISO timestamp when this continuous execution window started. */
  startedAt: string;
  /** ISO timestamp when this window ended (or metrics snapshot time if still running). */
  endedAt: string;
  /** True when at least one run in this window is still active at snapshot time. */
  running: boolean;
  /** Total agent runs (planner, supervisor, subagent, etc.) in this window. */
  runCount: number;
  /** Subagent runs executed in this window. */
  subagentCount: number;
  /** Total tokens consumed within this window. */
  tokens: number;
  /** Outcome state of this scheduling window. */
  outcome: "solved" | "running" | "timeout" | "ended";
}

export interface TaskMetrics {
  taskId: string;
  projectId: string;
  title: string;
  externalId: string | null;
  category: string;
  status: TaskStatus;
  solved: boolean;
  usedHint: boolean;
  unaidedSolved: boolean;
  totalGoals: number;
  satisfiedGoals: number;
  goalCompletionRate: number;
  expectedFlagCount: number;
  acceptedFlagCount: number;
  flagYieldRate: number;
  difficulty: CausalDifficultyMetrics;
  tokenUsage: TokenUsageSummary;
  costBreakdown: TaskCostBreakdown;
  wallClockMs: number;
  ttffMs: number | null;
  /** Earliest agent run start timestamp (ISO), or null if never scheduled yet. */
  firstRunAt?: string | null;
  /** Latest agent run end timestamp (ISO, or snapshot time if still running). */
  lastRunAt?: string | null;
  /** Earliest accepted flag validation timestamp (ISO), if any. */
  firstFlagAt?: string | null;
  /** Contiguous scheduled execution windows in chronological order. */
  scheduleWindows?: TaskScheduleWindow[];
  rounds: number;
  subagentRuns: number;
  effectiveSubagentRuns: number;
  effectiveSubagentRate: number;
  liveFactCount: number;
  salvagedFactCount: number;
  flagSubmitAttempts: number;
  flagSubmitAccepted: number;
  flagSubmitRejected: number;
  flagSubmitDuplicateCount: number;
  flagSubmitPrecision: number | null;
  possibilityTotal: number;
  possibilityWasted: number;
  possibilityWasteRate: number;
  containerRestarts: number;
  timeoutRuns: number;
  llmErrorRuns: {
    quotaExhausted: number;
    retryExhausted: number;
    authError: number;
    other: number;
  };
  infraAffected: boolean;
  broadcast?: BroadcastStatsSnapshot;
}

export interface ComputeTaskMetricsInput {
  task: Task;
  goals: readonly Goal[];
  facts: readonly Fact[];
  possibilities: readonly PossibilityWithSources[];
  runs: readonly AgentRunRecord[];
  nowIso?: string;
  broadcast?: BroadcastStatsSnapshot;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const SCHEDULE_WINDOW_GAP_MS = 45_000;

interface RunIntervalEntry {
  startMs: number;
  endMs: number;
  running: boolean;
  isSubagent: boolean;
  tokens: number;
  timedOut: boolean;
  claimedGoal: boolean;
}

function buildScheduleWindows(
  intervals: readonly RunIntervalEntry[],
  solved: boolean,
): TaskScheduleWindow[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs,
  );
  const groups: Array<{
    startMs: number;
    endMs: number;
    running: boolean;
    runCount: number;
    subagentCount: number;
    tokens: number;
    hasTimeout: boolean;
    hasGoalClaim: boolean;
  }> = [];

  for (const item of sorted) {
    const prev = groups[groups.length - 1];
    if (!prev || item.startMs > prev.endMs + SCHEDULE_WINDOW_GAP_MS) {
      groups.push({
        startMs: item.startMs,
        endMs: item.endMs,
        running: item.running,
        runCount: 1,
        subagentCount: item.isSubagent ? 1 : 0,
        tokens: item.tokens,
        hasTimeout: item.timedOut,
        hasGoalClaim: item.claimedGoal,
      });
    } else {
      prev.endMs = Math.max(prev.endMs, item.endMs);
      prev.running = prev.running || item.running;
      prev.runCount += 1;
      if (item.isSubagent) prev.subagentCount += 1;
      prev.tokens += item.tokens;
      if (item.timedOut) prev.hasTimeout = true;
      if (item.claimedGoal) prev.hasGoalClaim = true;
    }
  }

  return groups.map((g, idx) => {
    const isLast = idx === groups.length - 1;
    const outcome: TaskScheduleWindow["outcome"] = g.running
      ? "running"
      : g.hasGoalClaim || (isLast && solved)
        ? "solved"
        : g.hasTimeout
          ? "timeout"
          : "ended";
    return {
      startedAt: new Date(g.startMs).toISOString(),
      endedAt: new Date(g.endMs).toISOString(),
      running: g.running,
      runCount: g.runCount,
      subagentCount: g.subagentCount,
      tokens: g.tokens,
      outcome,
    };
  });
}

const CONVERGENCE_FAILURE_ERROR_RE =
  /^(?:被收敛回收|被 Supervisor 终止|被 Supervisor 回收)|(?:turn_budget_exhausted|supervisor_stalled|supervisor_terminated)/i;

/**
 * Whether an interrupted Subagent run failed due to convergence/stall/loop budget
 * exhaustion (`turn_budget_exhausted` / `supervisor_stalled` / `supervisor_terminated`).
 */
export function isConvergenceFailureReason(
  stopReason?: string | null,
  error?: string | null,
): boolean {
  if (
    stopReason === "turn_budget_exhausted" ||
    stopReason === "supervisor_stalled" ||
    stopReason === "supervisor_terminated"
  ) {
    return true;
  }
  return typeof error === "string" && CONVERGENCE_FAILURE_ERROR_RE.test(error.trim());
}

const ORCHESTRATION_STOP_ERROR_RE =
  /^(?:任务已停止|程序停止，任务已暂停|task_stopped|task_paused)/i;

function isOrchestrationStopError(error: string | null | undefined): boolean {
  if (!error) return false;
  return (
    isConvergenceFailureReason(undefined, error) || ORCHESTRATION_STOP_ERROR_RE.test(error.trim())
  );
}

function classifyLlmError(
  error: string | null | undefined,
): "quota" | "auth" | "retry" | "other" | null {
  if (!error) return null;
  const lower = error.toLowerCase();
  if (/quota|rate.?limit|配额|用量上限|insufficient_quota|429/.test(lower)) return "quota";
  if (/unauthorized|invalid_api_key|forbidden|auth|鉴权|401|403/.test(lower)) return "auth";
  if (/retry|econnreset|socket|sse|malformed|重试/.test(lower)) return "retry";
  return "other";
}

interface FlagSubmitEvent {
  runId: string;
  toolName: "submit_flag" | "submit_result";
  token: string;
}

function analyzeRunToolCalls(run: AgentRunRecord): {
  recordFactCalls: number;
  flagSubmissions: FlagSubmitEvent[];
} {
  let recordFactCalls = 0;
  const flagSubmissions: FlagSubmitEvent[] = [];

  for (const msg of run.messages) {
    for (const block of msg.blocks) {
      if (block.type !== "toolCall") continue;
      if (block.name === "record_fact") {
        recordFactCalls += 1;
      } else if (block.name === "submit_flag") {
        const raw = typeof block.arguments["flag"] === "string" ? block.arguments["flag"] : "";
        const tokens = extractFlagTokens(raw);
        if (tokens.length > 0) {
          for (const token of tokens) {
            flagSubmissions.push({ runId: run.id, toolName: "submit_flag", token });
          }
        } else if (raw.trim()) {
          flagSubmissions.push({ runId: run.id, toolName: "submit_flag", token: raw.trim() });
        }
      } else if (block.name === "submit_result") {
        const raw = typeof block.arguments["result"] === "string" ? block.arguments["result"] : "";
        const tokens = extractFlagTokens(raw);
        for (const token of tokens) {
          flagSubmissions.push({ runId: run.id, toolName: "submit_result", token });
        }
      }
    }
  }

  return { recordFactCalls, flagSubmissions };
}

/**
 * Compute live or post-hoc efficiency, cost/token attribution, and mechanism health
 * metrics for a single Task from existing graph & agent run records.
 */
export function computeTaskMetrics(input: ComputeTaskMetricsInput): TaskMetrics {
  const { task, goals, facts, possibilities, runs, nowIso, broadcast } = input;
  const difficulty = computeCausalDifficulty({ task, goals, facts, possibilities });

  const winningFactSet = new Set(difficulty.winningFactIds);
  const winningPossibilitySet = new Set(difficulty.winningPossibilityIds);

  const totalGoals = goals.length;
  const satisfiedGoals = goals.filter((goal) => goal.satisfied).length;
  const solved =
    task.status === "finished" ||
    task.status === "completed" ||
    (totalGoals > 0 && satisfiedGoals === totalGoals);
  const usedHint = facts.some(
    (fact) => fact.path.startsWith("hint/") || fact.content.startsWith("平台提示 ("),
  );
  const unaidedSolved = solved && !usedHint;
  const goalCompletionRate = totalGoals > 0 ? round4(satisfiedGoals / totalGoals) : solved ? 1 : 0;

  const expectedFlagCount = difficulty.expectedFlagCount;
  const acceptedFlagCount = difficulty.acceptedFlagCount;
  const flagYieldRate =
    expectedFlagCount > 0
      ? round4(Math.min(1, acceptedFlagCount / expectedFlagCount))
      : solved
        ? 1
        : 0;

  // Token & 4-way Cost attribution across all runs.
  const runTokenSummaries: TokenUsageSummary[] = [];
  let winningLineCost = 0;
  let winningLineTokens = 0;
  let productiveCost = 0;
  let productiveTokens = 0;
  let wasteCost = 0;
  let wasteTokens = 0;
  let overheadCost = 0;
  let overheadTokens = 0;

  let rounds = 0;
  let subagentRuns = 0;
  let effectiveSubagentRuns = 0;
  let liveFactCount = 0;
  let salvagedFactCount = 0;
  let timeoutRuns = 0;
  const llmErrorRuns = {
    quotaExhausted: 0,
    retryExhausted: 0,
    authError: 0,
    other: 0,
  };

  let earliestStartMs: number | null = null;
  let latestEndMs: number | null = null;
  let hasRunningRun = false;

  const toolFlagSubmissions: FlagSubmitEvent[] = [];
  const runIntervals: RunIntervalEntry[] = [];
  const snapshotNowMs = parseMs(nowIso) ?? Date.now();

  for (const run of runs) {
    const usage = run.tokenUsage ?? summarizeMessagesTokenUsage(run.messages, run.model);
    runTokenSummaries.push(usage);
    const runCost = usage.total.cost;
    const runTokens = usage.total.totalTokens;

    if (typeof run.round === "number" && run.round > rounds) {
      rounds = run.round;
    }

    const startMs = parseMs(run.startedAt);
    if (startMs !== null && (earliestStartMs === null || startMs < earliestStartMs)) {
      earliestStartMs = startMs;
    }
    const endMs = parseMs(run.finishedAt);
    if (endMs !== null && (latestEndMs === null || endMs > latestEndMs)) {
      latestEndMs = endMs;
    }
    if (run.status === "running") {
      hasRunningRun = true;
    }
    if (startMs !== null) {
      const effectiveEndMs =
        run.status === "running"
          ? Math.max(startMs, snapshotNowMs)
          : Math.max(startMs, endMs ?? startMs);
      runIntervals.push({
        startMs,
        endMs: effectiveEndMs,
        running: run.status === "running",
        isSubagent: run.kind === "subagent",
        tokens: runTokens,
        timedOut:
          run.status === "timeout" ||
          Boolean(run.error && /软.*预算|timeout|timed out|预算/i.test(run.error)),
        claimedGoal: run.claimedGoalIds.length > 0,
      });
    }
    if (run.status === "timeout") {
      timeoutRuns += 1;
    }
    if (run.status === "failed" && run.error && !isOrchestrationStopError(run.error)) {
      const kind = classifyLlmError(run.error);
      if (kind === "quota") llmErrorRuns.quotaExhausted += 1;
      else if (kind === "auth") llmErrorRuns.authError += 1;
      else if (kind === "retry") llmErrorRuns.retryExhausted += 1;
      else if (kind === "other") llmErrorRuns.other += 1;
    }

    const { recordFactCalls, flagSubmissions } = analyzeRunToolCalls(run);
    toolFlagSubmissions.push(...flagSubmissions);

    if (run.kind !== "subagent") {
      overheadCost += runCost;
      overheadTokens += runTokens;
      continue;
    }

    subagentRuns += 1;
    const hasFacts = run.factIds.length > 0;
    const hasClaimedGoals = run.claimedGoalIds.length > 0;
    const onWinningLine =
      hasClaimedGoals ||
      (run.possibilityId !== null && winningPossibilitySet.has(run.possibilityId)) ||
      run.factIds.some((id) => winningFactSet.has(id));
    const isConvergenceFailure =
      run.status === "failed" && isConvergenceFailureReason(undefined, run.error);

    if (onWinningLine || (!isConvergenceFailure && hasFacts)) {
      effectiveSubagentRuns += 1;
    }

    if (onWinningLine) {
      winningLineCost += runCost;
      winningLineTokens += runTokens;
    } else if (hasFacts && !isConvergenceFailure) {
      productiveCost += runCost;
      productiveTokens += runTokens;
    } else {
      wasteCost += runCost;
      wasteTokens += runTokens;
    }

    // Separate live `record_fact` persistence from post-timeout salvaged facts.
    if (run.factIds.length > 0) {
      if (run.status === "timeout") {
        const live = Math.min(run.factIds.length, recordFactCalls);
        liveFactCount += live;
        salvagedFactCount += run.factIds.length - live;
      } else {
        liveFactCount += run.factIds.length;
      }
    }
  }

  const tokenUsage = mergeTokenUsageSummaries(runTokenSummaries);
  const totalCost = round6(tokenUsage.total.cost);
  const totalTokens = tokenUsage.total.totalTokens;
  const hasUsdCost = totalCost > 0;
  const cacheHitRate = round4(
    computeCacheHitRate({
      input: tokenUsage.total.input,
      cacheRead: tokenUsage.total.cacheRead,
    }),
  );

  const effectiveHops = Math.max(
    1,
    difficulty.criticalPathHops > 0
      ? difficulty.criticalPathHops
      : difficulty.currentMaxCausalDepth,
  );
  const effectiveDifficulty = Math.max(1, difficulty.difficultyScore);

  const budgetDenom = hasUsdCost ? totalCost : totalTokens;
  const winPart = hasUsdCost ? winningLineCost : winningLineTokens;
  const prodPart = hasUsdCost ? productiveCost : productiveTokens;
  const wastePart = hasUsdCost ? wasteCost : wasteTokens;
  const overheadPart = hasUsdCost ? overheadCost : overheadTokens;

  const costBreakdown: TaskCostBreakdown = {
    hasUsdCost,
    totalCost,
    totalTokens,
    winningLineCost: round6(winningLineCost),
    winningLineTokens,
    productiveCost: round6(productiveCost),
    productiveTokens,
    wasteCost: round6(wasteCost),
    wasteTokens,
    overheadCost: round6(overheadCost),
    overheadTokens,
    goodputCostRatio: budgetDenom > 0 ? round4(winPart / budgetDenom) : 0,
    productiveCostRatio: budgetDenom > 0 ? round4((winPart + prodPart) / budgetDenom) : 0,
    wasteRatio: budgetDenom > 0 ? round4(wastePart / budgetDenom) : 0,
    overheadRatio: budgetDenom > 0 ? round4(overheadPart / budgetDenom) : 0,
    costPerHop: round6(totalCost / effectiveHops),
    costPerAcceptedFlag: acceptedFlagCount > 0 ? round6(totalCost / acceptedFlagCount) : null,
    costPerDifficultyUnit: round6(totalCost / effectiveDifficulty),
    tokensPerHop: Math.round(totalTokens / effectiveHops),
    tokensPerAcceptedFlag:
      acceptedFlagCount > 0 ? Math.round(totalTokens / acceptedFlagCount) : null,
    tokensPerDifficultyUnit: Math.round(totalTokens / effectiveDifficulty),
    cacheHitRate,
  };

  // Wall-clock duration and Time-to-First-Flag (TTFF).
  const satisfiedTimes = goals
    .map((g) => parseMs(g.satisfiedAt))
    .filter((ms): ms is number => ms !== null);
  const maxSatisfiedMs = satisfiedTimes.length > 0 ? Math.max(...satisfiedTimes) : null;
  const referenceEndMs =
    solved && maxSatisfiedMs !== null
      ? maxSatisfiedMs
      : hasRunningRun
        ? (parseMs(nowIso) ?? Date.now())
        : (latestEndMs ?? parseMs(nowIso) ?? Date.now());
  const wallClockMs = earliestStartMs !== null ? Math.max(0, referenceEndMs - earliestStartMs) : 0;

  const acceptedValidationTimes = facts
    .filter((fact) => isAcceptedValidationFact(fact))
    .map((fact) => parseMs(fact.createdAt))
    .filter((ms): ms is number => ms !== null);
  const firstAcceptedMs =
    acceptedValidationTimes.length > 0 ? Math.min(...acceptedValidationTimes) : maxSatisfiedMs;
  const ttffMs =
    earliestStartMs !== null && firstAcceptedMs !== null
      ? Math.max(0, firstAcceptedMs - earliestStartMs)
      : null;

  // Flag submission precision & duplicate submit count.
  // Distinguish intentional same-agent `submit_flag -> submit_result` handoff from true duplicates
  // (re-submitting the same flag via the same tool, or a sibling Subagent submitting the same flag).
  const validationFacts = facts.filter((fact) => fact.path.startsWith("validation/"));
  const acceptedValidationCount = validationFacts.filter((fact) =>
    isAcceptedValidationFact(fact),
  ).length;
  const rejectedValidationCount = validationFacts.filter(
    (fact) => !isAcceptedValidationFact(fact) && /平台拒绝|未满足|flag 错误/.test(fact.content),
  ).length;

  let flagSubmitAttempts = acceptedValidationCount + rejectedValidationCount;
  let flagSubmitDuplicateCount = 0;

  if (toolFlagSubmissions.length > 0) {
    flagSubmitAttempts = Math.max(flagSubmitAttempts, toolFlagSubmissions.length);
    const seenByToken = new Map<string, { firstRunId: string; toolsInFirstRun: Set<string> }>();
    for (const ev of toolFlagSubmissions) {
      const prev = seenByToken.get(ev.token);
      if (!prev) {
        seenByToken.set(ev.token, {
          firstRunId: ev.runId,
          toolsInFirstRun: new Set([ev.toolName]),
        });
      } else if (prev.firstRunId === ev.runId && !prev.toolsInFirstRun.has(ev.toolName)) {
        // Same Subagent handing off a validated flag from `submit_flag` to `submit_result`: not a duplicate.
        prev.toolsInFirstRun.add(ev.toolName);
      } else {
        flagSubmitDuplicateCount += 1;
      }
    }
  } else {
    const seenFactTokens = new Set<string>();
    for (const fact of validationFacts) {
      for (const token of extractFlagTokens(fact.content)) {
        if (seenFactTokens.has(token)) {
          flagSubmitDuplicateCount += 1;
        } else {
          seenFactTokens.add(token);
        }
      }
    }
  }

  const flagSubmitAccepted = Math.max(acceptedFlagCount, acceptedValidationCount);
  const flagSubmitRejected = rejectedValidationCount;
  const flagSubmitPrecision =
    flagSubmitAttempts > 0 ? round4(Math.min(1, flagSubmitAccepted / flagSubmitAttempts)) : null;

  // Possibility waste rate (claimed lines that never concluded into a Fact or Goal).
  const claimedPossibilities = possibilities.filter(
    (p) => p.owner !== null || p.concludedAt !== null,
  );
  const possibilityTotal = claimedPossibilities.length;
  const possibilityWasted = claimedPossibilities.filter(
    (p) =>
      !p.toFactId &&
      !p.toGoalId &&
      !p.supersededAt &&
      !p.dormantAt &&
      (!p.targets || p.targets.length === 0),
  ).length;
  const possibilityWasteRate =
    possibilityTotal > 0 ? round4(possibilityWasted / possibilityTotal) : 0;

  const containerRestarts = Math.max(0, (task.meta?.containerEpoch ?? 1) - 1);
  const infraAffected =
    llmErrorRuns.quotaExhausted > 0 ||
    llmErrorRuns.authError > 0 ||
    (!solved && llmErrorRuns.retryExhausted > 0);

  const scheduleWindows = buildScheduleWindows(runIntervals, solved);
  const firstRunAt = scheduleWindows[0]?.startedAt ?? null;
  const lastRunAt =
    scheduleWindows.length > 0 ? scheduleWindows[scheduleWindows.length - 1]!.endedAt : null;
  const firstFlagAt =
    firstAcceptedMs !== null ? new Date(firstAcceptedMs).toISOString() : null;

  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.title,
    externalId: task.externalId ?? null,
    category: inferTaskCategory({ meta: task.meta, facts }) ?? "general",
    status: task.status,
    solved,
    usedHint,
    unaidedSolved,
    totalGoals,
    satisfiedGoals,
    goalCompletionRate,
    expectedFlagCount,
    acceptedFlagCount,
    flagYieldRate,
    difficulty,
    tokenUsage,
    costBreakdown,
    wallClockMs,
    ttffMs,
    firstRunAt,
    lastRunAt,
    firstFlagAt,
    scheduleWindows,
    rounds,
    subagentRuns,
    effectiveSubagentRuns,
    effectiveSubagentRate: subagentRuns > 0 ? round4(effectiveSubagentRuns / subagentRuns) : 0,
    liveFactCount,
    salvagedFactCount,
    flagSubmitAttempts,
    flagSubmitAccepted,
    flagSubmitRejected,
    flagSubmitDuplicateCount,
    flagSubmitPrecision,
    possibilityTotal,
    possibilityWasted,
    possibilityWasteRate,
    containerRestarts,
    timeoutRuns,
    llmErrorRuns,
    infraAffected,
    ...(broadcast ? { broadcast } : {}),
  };
}
