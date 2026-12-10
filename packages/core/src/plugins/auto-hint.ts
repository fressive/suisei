import type { GraphService } from "../graph/graph-service.ts";
import { now } from "../ids.ts";
import {
  computeBackgroundTaskCost,
  type BackgroundTaskCostRecord,
} from "../agent/background-process.ts";
import { summarizeAgentRun } from "../repositories/sqlite/mappers.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunSummary,
  Fact,
  PossibilitySelectionMode,
  ProjectSettings,
  RuntimeSettings,
  TaskMeta,
} from "../types.ts";
import { resolveTaskPlatform } from "./sync.ts";
import type { PluginRegistry } from "./types.ts";

export interface AutoHintThresholds {
  /** Trigger when active execution minutes reach this threshold (`0` disables). */
  afterMinutes: number;
  /** Trigger when task exploration rounds strictly exceed this threshold (`0` disables). */
  afterRounds: number;
  /** Trigger when cumulative task tokens reach `afterTokensM * 1_000_000` (`0` disables). */
  afterTokensM: number;
}

export interface AutoHintUsageSnapshot {
  elapsedMs: number;
  elapsedMinutes: number;
  rounds: number;
  totalTokens: number;
  totalTokensM: number;
}

export interface AutoHintTriggerEvaluation {
  shouldFetch: boolean;
  reason?: "minutes" | "rounds" | "tokens";
  detail?: string;
  metrics: AutoHintUsageSnapshot;
  thresholds: AutoHintThresholds;
}

export interface MeasureAutoHintUsageOptions {
  currentRound?: number;
  currentRunStartedAtMs?: number;
  sessionPlannerIds?: ReadonlySet<string>;
  nowMs?: number;
  /** Ignore run intervals ending at or before this epoch timestamp (ms), and clamp earlier starts. */
  sinceMs?: number;
}

export interface AutoFetchTaskHintOptions {
  graph: GraphService;
  repos: Repositories;
  plugins?: PluginRegistry;
  taskId: string;
  currentRound?: number;
  currentRunStartedAtMs?: number;
  sessionPlannerIds?: ReadonlySet<string>;
  hintsDisabled?: boolean;
  runtimeSettings?: Partial<
    Pick<RuntimeSettings, "autoHintAfterMinutes" | "autoHintAfterRounds" | "autoHintAfterTokensM">
  >;
  inFlightTasks?: Set<string>;
  emptyHintTasks?: Set<string>;
  nowMs?: number;
  signal?: AbortSignal;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface AutoFetchTaskHintResult {
  fetched: boolean;
  hint?: string | null;
  reason?: "minutes" | "rounds" | "tokens";
  detail?: string;
  skipped?:
    | "disabled"
    | "aborted"
    | "task_unavailable"
    | "no_open_goals"
    | "no_thresholds"
    | "unsupported"
    | "already_fetched"
    | "in_flight"
    | "empty_cached"
    | "below_threshold"
    | "empty_hint"
    | "error";
}

function clampNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function pickLayeredThreshold(
  projVal: number | null | undefined,
  rtVal: number | undefined,
  integerOnly = false,
): number {
  const raw =
    projVal !== undefined && projVal !== null ? clampNonNegative(projVal) : clampNonNegative(rtVal);
  return integerOnly ? Math.floor(raw) : raw;
}

function pickLegacyOrNew(
  primary: number | null | undefined,
  legacy: number | null | undefined,
): number | null | undefined {
  return primary !== undefined ? primary : legacy;
}

export { normalizeLegacyProjectBudgets } from "../settings.ts";

/**
 * Resolve effective soft task time budget (in minutes, `0` disables / unlimited).
 */
export function resolveSoftTimeBudgetMinutes(
  runtime?: Partial<Pick<RuntimeSettings, "softTimeBudgetMinutes" | "taskTimeBudgetMinutes">>,
  project?: Partial<Pick<ProjectSettings, "softTimeBudgetMinutes" | "taskTimeBudgetMinutes">>,
): number {
  return pickLayeredThreshold(
    pickLegacyOrNew(project?.softTimeBudgetMinutes, project?.taskTimeBudgetMinutes),
    runtime?.softTimeBudgetMinutes ?? runtime?.taskTimeBudgetMinutes,
    false,
  );
}

/**
 * Resolve effective hard task cumulative active time cap (in minutes, `0` disables / unlimited).
 */
export function resolveHardTimeBudgetMinutes(
  runtime?: Partial<Pick<RuntimeSettings, "hardTimeBudgetMinutes">>,
  project?: Partial<Pick<ProjectSettings, "hardTimeBudgetMinutes">>,
): number {
  return pickLayeredThreshold(project?.hardTimeBudgetMinutes, runtime?.hardTimeBudgetMinutes, false);
}

/**
 * Resolve effective soft task USD cost budget (`0` disables / unlimited).
 */
export function resolveSoftCostBudgetUsd(
  runtime?: Partial<Pick<RuntimeSettings, "softCostBudgetUsd">>,
  project?: Partial<Pick<ProjectSettings, "softCostBudgetUsd">>,
): number {
  return pickLayeredThreshold(project?.softCostBudgetUsd, runtime?.softCostBudgetUsd, false);
}

/**
 * Resolve effective hard task cumulative USD cost cap (`0` disables / unlimited).
 */
export function resolveHardCostBudgetUsd(
  runtime?: Partial<Pick<RuntimeSettings, "hardCostBudgetUsd" | "taskCostBudgetUsd">>,
  project?: Partial<Pick<ProjectSettings, "hardCostBudgetUsd" | "taskCostBudgetUsd">>,
): number {
  return pickLayeredThreshold(
    pickLegacyOrNew(project?.hardCostBudgetUsd, project?.taskCostBudgetUsd),
    runtime?.hardCostBudgetUsd ?? runtime?.taskCostBudgetUsd,
    false,
  );
}

/**
 * Resolve effective soft task token budget in millions (`M`, `0` disables / unlimited).
 */
export function resolveSoftTokenBudgetM(
  runtime?: Partial<Pick<RuntimeSettings, "softTokenBudgetM">>,
  project?: Partial<Pick<ProjectSettings, "softTokenBudgetM">>,
): number {
  return pickLayeredThreshold(project?.softTokenBudgetM, runtime?.softTokenBudgetM, false);
}

/**
 * Resolve effective hard task cumulative token cap in millions (`M`, `0` disables / unlimited).
 */
export function resolveHardTokenBudgetM(
  runtime?: Partial<Pick<RuntimeSettings, "hardTokenBudgetM" | "taskTokenBudgetM">>,
  project?: Partial<Pick<ProjectSettings, "hardTokenBudgetM" | "taskTokenBudgetM">>,
): number {
  return pickLayeredThreshold(
    pickLegacyOrNew(project?.hardTokenBudgetM, project?.taskTokenBudgetM),
    runtime?.hardTokenBudgetM ?? runtime?.taskTokenBudgetM,
    false,
  );
}

/** @deprecated Use `resolveSoftTimeBudgetMinutes`. */
export const resolveTaskTimeBudgetMinutes = resolveSoftTimeBudgetMinutes;

/** @deprecated Use `resolveHardCostBudgetUsd`. */
export const resolveTaskCostBudgetUsd = resolveHardCostBudgetUsd;

/** @deprecated Use `resolveHardTokenBudgetM`. */
export const resolveTaskTokenBudgetM = resolveHardTokenBudgetM;

/**
 * Resolve effective open-Possibility selection policy (`"llm"` or `"programmatic_cost"`).
 */
export function resolvePossibilitySelectionMode(
  runtime?: Partial<Pick<RuntimeSettings, "possibilitySelectionMode">>,
  project?: Partial<Pick<ProjectSettings, "possibilitySelectionMode">>,
): PossibilitySelectionMode {
  const raw = project?.possibilitySelectionMode ?? runtime?.possibilitySelectionMode;
  return raw === "programmatic_cost" ? "programmatic_cost" : "llm";
}

/**
 * Resolve effective auto-hint thresholds by layering per-project overrides over
 * global runtime settings (`null`/`undefined` on project inherits global; `0`
 * explicitly disables that trigger for the project).
 */
export function resolveAutoHintThresholds(
  runtime?: Partial<
    Pick<RuntimeSettings, "autoHintAfterMinutes" | "autoHintAfterRounds" | "autoHintAfterTokensM">
  >,
  project?: Partial<
    Pick<ProjectSettings, "autoHintAfterMinutes" | "autoHintAfterRounds" | "autoHintAfterTokensM">
  >,
): AutoHintThresholds {
  return {
    afterMinutes: pickLayeredThreshold(project?.autoHintAfterMinutes, runtime?.autoHintAfterMinutes, false),
    afterRounds: pickLayeredThreshold(project?.autoHintAfterRounds, runtime?.autoHintAfterRounds, true),
    afterTokensM: pickLayeredThreshold(project?.autoHintAfterTokensM, runtime?.autoHintAfterTokensM, false),
  };
}

/**
 * Determine whether a Task already has a platform hint recorded in its Fact graph or TaskMeta.
 */
export function hasFetchedPlatformHint(
  facts: readonly Fact[],
  meta?: Pick<TaskMeta, "platformHintFetchedAt">,
): boolean {
  if (meta?.platformHintFetchedAt) return true;
  return facts.some(
    (fact) => fact.path.startsWith("hint/") || fact.content.startsWith("平台提示 ("),
  );
}

/**
 * Determine whether a Task has already fetched or attempted to fetch a platform hint
 * (persisted across rounds and restarts so empty/one-shot hints are never re-requested).
 */
export function hasAttemptedPlatformHint(
  facts: readonly Fact[],
  meta?: Pick<TaskMeta, "platformHintFetchedAt" | "platformHintAttemptedAt">,
): boolean {
  return hasFetchedPlatformHint(facts, meta) || Boolean(meta?.platformHintAttemptedAt);
}

const taskHintLocks = new Map<string, Promise<unknown>>();

/**
 * Serialize per-Task platform hint requests across auto-hint, container tool, and API routes
 * so concurrent Subagents or watchdogs cannot issue duplicate `getHint` requests.
 */
export async function withTaskHintLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prev = taskHintLocks.get(taskId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(
    () => undefined,
    () => undefined,
  );
  taskHintLocks.set(taskId, tracked);
  try {
    return await next;
  } finally {
    if (taskHintLocks.get(taskId) === tracked) {
      taskHintLocks.delete(taskId);
    }
  }
}

export function extractRecordedPlatformHint(facts: readonly Fact[]): string | null {
  const hintFact = facts.find(
    (fact) => fact.path.startsWith("hint/") || fact.content.startsWith("平台提示 ("),
  );
  if (!hintFact) return null;
  const prefixMatch = /^平台提示 \([^)]+\):\s*([\s\S]*)$/.exec(hintFact.content);
  return (prefixMatch?.[1] ?? hintFact.content).trim() || null;
}

function mergeElapsedMs(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i++) {
    const [nextStart, nextEnd] = intervals[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += Math.max(0, curEnd - curStart);
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += Math.max(0, curEnd - curStart);
  return total;
}

function countPriorRounds(
  runs: readonly AgentRunSummary[],
  options: MeasureAutoHintUsageOptions,
): number {
  const { currentRunStartedAtMs, sessionPlannerIds } = options;

  const isPriorRun = (run: AgentRunSummary): boolean => {
    if (sessionPlannerIds && run.kind === "planner") {
      return !sessionPlannerIds.has(run.id);
    }
    if (currentRunStartedAtMs !== undefined && Number.isFinite(currentRunStartedAtMs)) {
      if (sessionPlannerIds && run.parentAgentId && sessionPlannerIds.has(run.parentAgentId)) {
        return false;
      }
      const started = Date.parse(run.startedAt);
      return Number.isFinite(started) && started < currentRunStartedAtMs;
    }
    return true;
  };

  const priorRuns = runs.filter((run) => run.kind !== "reporter" && isPriorRun(run));
  const priorPlanners = priorRuns.filter((run) => run.kind === "planner");
  if (priorPlanners.length > 0) {
    return priorPlanners.length;
  }

  // Fallback when planner runs were not persisted (e.g. mock planners in tests):
  // sum monotonic round peaks across separate sessions.
  const ordered = priorRuns
    .filter((run) => typeof run.round === "number" && Number.isFinite(run.round) && run.round > 0)
    .slice()
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  if (ordered.length === 0) return 0;

  let total = 0;
  let currentMax = 0;
  for (const run of ordered) {
    const r = run.round!;
    if (r < currentMax) {
      total += currentMax;
      currentMax = r;
    } else {
      currentMax = Math.max(currentMax, r);
    }
  }
  return total + currentMax;
}

function collectMergedElapsedMs(
  runs: readonly AgentRunSummary[],
  options: {
    currentRunStartedAtMs?: number;
    nowMs?: number;
    sinceMs?: number;
    backgroundTasks?: readonly BackgroundTaskCostRecord[];
  } = {},
): number {
  const nowMs = options.nowMs ?? Date.now();
  const sinceMs =
    options.sinceMs !== undefined && Number.isFinite(options.sinceMs) ? options.sinceMs : undefined;
  const intervals: Array<[number, number]> = [];

  for (const run of runs) {
    if (run.kind === "reporter") continue;
    const startMs = Date.parse(run.startedAt);
    if (!Number.isFinite(startMs)) continue;
    let endMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
    if (!Number.isFinite(endMs)) {
      endMs = run.status === "running" ? nowMs : startMs;
    }
    const clampedStart = sinceMs !== undefined ? Math.max(startMs, sinceMs) : startMs;
    if (endMs > clampedStart) {
      intervals.push([clampedStart, endMs]);
    }
  }

  for (const task of options.backgroundTasks ?? []) {
    if (!Number.isFinite(task.startedAtMs)) continue;
    const endMs =
      task.endedAtMs !== undefined && Number.isFinite(task.endedAtMs) ? task.endedAtMs : nowMs;
    const clampedStart = sinceMs !== undefined ? Math.max(task.startedAtMs, sinceMs) : task.startedAtMs;
    if (endMs > clampedStart) {
      intervals.push([clampedStart, endMs]);
    }
  }

  if (options.currentRunStartedAtMs !== undefined && Number.isFinite(options.currentRunStartedAtMs)) {
    const curStart =
      sinceMs !== undefined
        ? Math.max(options.currentRunStartedAtMs, sinceMs)
        : options.currentRunStartedAtMs;
    if (nowMs > curStart) {
      intervals.push([curStart, nowMs]);
    }
  }

  return mergeElapsedMs(intervals);
}

/**
 * Measure cumulative USD cost and total tokens (plus background task compute equivalents)
 * for a Task across all Agent runs and Task-scoped background tasks.
 */
export function measureTaskCostUsage(
  repos: Repositories,
  taskId: string,
  options: {
    backgroundTasks?: readonly BackgroundTaskCostRecord[];
    nowMs?: number;
  } = {},
): {
  totalCostUsd: number;
  totalTokens: number;
  totalTokensM: number;
  agentTokens: number;
  backgroundTaskCount: number;
  backgroundTaskDurationMs: number;
  backgroundTaskCostUsd: number;
  backgroundTaskEquivalentTokens: number;
} {
  const runs: AgentRunSummary[] =
    repos.agentRuns.listSummariesByTask?.(taskId) ??
    repos.agentRuns.listByTask(taskId).map(summarizeAgentRun);

  let agentCostUsd = 0;
  let agentTokens = 0;
  for (const run of runs) {
    const runCost = run.tokenUsage?.total.cost ?? 0;
    if (Number.isFinite(runCost) && runCost > 0) {
      agentCostUsd += runCost;
    }
    const runTokens = run.tokenUsage?.total.totalTokens ?? run.totalTokens ?? 0;
    if (Number.isFinite(runTokens) && runTokens > 0) {
      agentTokens += runTokens;
    }
  }

  const bg = computeBackgroundTaskCost(options.backgroundTasks ?? [], options.nowMs);
  const totalCostUsd = agentCostUsd + bg.costUsd;
  const totalTokens = agentTokens + bg.equivalentTokens;
  return {
    totalCostUsd,
    totalTokens,
    totalTokensM: totalTokens / 1_000_000,
    agentTokens,
    backgroundTaskCount: bg.count,
    backgroundTaskDurationMs: bg.durationMs,
    backgroundTaskCostUsd: bg.costUsd,
    backgroundTaskEquivalentTokens: bg.equivalentTokens,
  };
}

/**
 * Measure USD cost and tokens consumed since the latest soft-budget window reset
 * by subtracting the recorded cumulative baseline (`softCostBaselineUsd`, `softTokenBaseline`).
 */
export function measureTaskSoftCostUsage(
  repos: Repositories,
  taskId: string,
  taskMeta?: Pick<TaskMeta, "softCostBaselineUsd" | "softTokenBaseline">,
  options: {
    backgroundTasks?: readonly BackgroundTaskCostRecord[];
    nowMs?: number;
  } = {},
): {
  softCostUsd: number;
  softTokens: number;
  softTokensM: number;
  cumulative: ReturnType<typeof measureTaskCostUsage>;
} {
  const cumulative = measureTaskCostUsage(repos, taskId, options);
  const baselineUsd =
    typeof taskMeta?.softCostBaselineUsd === "number" &&
    Number.isFinite(taskMeta.softCostBaselineUsd) &&
    taskMeta.softCostBaselineUsd >= 0
      ? taskMeta.softCostBaselineUsd
      : 0;
  const baselineTokens =
    typeof taskMeta?.softTokenBaseline === "number" &&
    Number.isFinite(taskMeta.softTokenBaseline) &&
    taskMeta.softTokenBaseline >= 0
      ? taskMeta.softTokenBaseline
      : 0;
  const softCostUsd = Math.max(0, cumulative.totalCostUsd - baselineUsd);
  const softTokens = Math.max(0, cumulative.totalTokens - baselineTokens);
  return {
    softCostUsd,
    softTokens,
    softTokensM: softTokens / 1_000_000,
    cumulative,
  };
}

/**
 * Snapshot cumulative cost/token baselines and soft-budget reset timestamps so the
 * next scheduled slice receives a fresh soft-budget window across time, cost, and tokens.
 */
export function buildTaskSoftBudgetResetMeta(
  repos: Repositories,
  taskId: string,
  timestamp: string,
): Pick<
  TaskMeta,
  "timeBudgetResetAt" | "costBudgetResetAt" | "softCostBaselineUsd" | "softTokenBaseline"
> {
  const cumulative = measureTaskCostUsage(repos, taskId);
  return {
    timeBudgetResetAt: timestamp,
    costBudgetResetAt: timestamp,
    softCostBaselineUsd: cumulative.totalCostUsd,
    softTokenBaseline: cumulative.totalTokens,
  };
}

/**
 * Measure cumulative active execution time (in ms) for a Task across persisted
 * non-reporter Agent runs, active background tasks, and the optional current session window.
 */
export function measureTaskActiveElapsedMs(
  repos: Repositories,
  taskId: string,
  options: Pick<MeasureAutoHintUsageOptions, "currentRunStartedAtMs" | "nowMs" | "sinceMs"> & {
    backgroundTasks?: readonly BackgroundTaskCostRecord[];
  } = {},
): number {
  const runs: AgentRunSummary[] =
    repos.agentRuns.listSummariesByTask?.(taskId) ??
    repos.agentRuns.listByTask(taskId).map(summarizeAgentRun);
  return collectMergedElapsedMs(runs, options);
}

/**
 * Measure cumulative active execution time, exploration rounds, and tokens for a Task.
 */
export function measureTaskAutoHintUsage(
  repos: Repositories,
  taskId: string,
  options: MeasureAutoHintUsageOptions = {},
): AutoHintUsageSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const runs: AgentRunSummary[] =
    repos.agentRuns.listSummariesByTask?.(taskId) ??
    repos.agentRuns.listByTask(taskId).map(summarizeAgentRun);

  let totalTokens = 0;
  for (const run of runs) {
    const runTokens = run.tokenUsage?.total.totalTokens ?? run.totalTokens ?? 0;
    if (Number.isFinite(runTokens) && runTokens > 0) {
      totalTokens += runTokens;
    }
  }

  const elapsedMs = collectMergedElapsedMs(runs, {
    currentRunStartedAtMs: options.currentRunStartedAtMs,
    nowMs,
  });
  const elapsedMinutes = elapsedMs / 60_000;
  const priorRounds = countPriorRounds(runs, options);
  const currentRound =
    typeof options.currentRound === "number" && Number.isFinite(options.currentRound)
      ? Math.max(0, Math.floor(options.currentRound))
      : 0;
  const rounds = options.currentRound !== undefined ? priorRounds + currentRound : priorRounds;

  return {
    elapsedMs,
    elapsedMinutes,
    rounds,
    totalTokens,
    totalTokensM: totalTokens / 1_000_000,
  };
}

/**
 * Evaluate whether any configured auto-hint threshold has been exceeded.
 */
export function evaluateAutoHintTrigger(
  metrics: AutoHintUsageSnapshot,
  thresholds: AutoHintThresholds,
): AutoHintTriggerEvaluation {
  if (thresholds.afterMinutes > 0 && metrics.elapsedMinutes >= thresholds.afterMinutes) {
    return {
      shouldFetch: true,
      reason: "minutes",
      detail: `运行耗时 ${metrics.elapsedMinutes.toFixed(1)} 分钟 >= 阈值 ${thresholds.afterMinutes} 分钟`,
      metrics,
      thresholds,
    };
  }
  if (thresholds.afterRounds > 0 && metrics.rounds > thresholds.afterRounds) {
    return {
      shouldFetch: true,
      reason: "rounds",
      detail: `当前进入第 ${metrics.rounds} 轮 > 阈值 ${thresholds.afterRounds} 轮`,
      metrics,
      thresholds,
    };
  }
  if (thresholds.afterTokensM > 0 && metrics.totalTokens >= thresholds.afterTokensM * 1_000_000) {
    return {
      shouldFetch: true,
      reason: "tokens",
      detail: `累计消耗 ${metrics.totalTokensM.toFixed(2)}M tokens >= 阈值 ${thresholds.afterTokensM}M`,
      metrics,
      thresholds,
    };
  }
  return {
    shouldFetch: false,
    metrics,
    thresholds,
  };
}

/**
 * Check auto-hint thresholds for a Task and, when exceeded, fetch the platform hint
 * once, record it into the Fact graph (`hint/<externalId>`), and let GraphService
 * broadcast it to active Subagents & UI.
 */
export async function maybeAutoFetchTaskHint(
  options: AutoFetchTaskHintOptions,
): Promise<AutoFetchTaskHintResult> {
  const { graph, repos, plugins, taskId, signal } = options;
  if (options.hintsDisabled) {
    return { fetched: false, skipped: "disabled" };
  }
  if (signal?.aborted) {
    return { fetched: false, skipped: "aborted" };
  }
  if (options.inFlightTasks?.has(taskId)) {
    return { fetched: false, skipped: "in_flight" };
  }
  if (options.emptyHintTasks?.has(taskId)) {
    return { fetched: false, skipped: "empty_cached" };
  }

  const task = graph.getTask(taskId);
  if (
    !task ||
    task.status === "stopped" ||
    task.status === "completed" ||
    task.status === "finished"
  ) {
    return { fetched: false, skipped: "task_unavailable" };
  }

  const openGoals = graph.listGoals(taskId).filter((goal) => !goal.satisfied);
  if (openGoals.length === 0) {
    return { fetched: false, skipped: "no_open_goals" };
  }

  const project = graph.getProject(task.projectId);
  const thresholds = resolveAutoHintThresholds(options.runtimeSettings, project?.settings);
  if (
    thresholds.afterMinutes <= 0 &&
    thresholds.afterRounds <= 0 &&
    thresholds.afterTokensM <= 0
  ) {
    return { fetched: false, skipped: "no_thresholds" };
  }

  const resolved = resolveTaskPlatform(task, graph, plugins);
  if (
    !task.externalId ||
    !resolved?.provider.supportsHint ||
    !resolved.plugin?.getHint
  ) {
    return { fetched: false, skipped: "unsupported" };
  }

  const facts = graph.listFacts(taskId);
  if (hasAttemptedPlatformHint(facts, task.meta)) {
    return { fetched: false, skipped: "already_fetched" };
  }

  const metrics = measureTaskAutoHintUsage(repos, taskId, {
    ...(options.currentRound !== undefined ? { currentRound: options.currentRound } : {}),
    ...(options.currentRunStartedAtMs !== undefined
      ? { currentRunStartedAtMs: options.currentRunStartedAtMs }
      : {}),
    ...(options.sessionPlannerIds ? { sessionPlannerIds: options.sessionPlannerIds } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  const evaluation = evaluateAutoHintTrigger(metrics, thresholds);
  if (!evaluation.shouldFetch) {
    return { fetched: false, skipped: "below_threshold" };
  }

  options.inFlightTasks?.add(taskId);
  try {
    return await withTaskHintLock(taskId, async (): Promise<AutoFetchTaskHintResult> => {
      const lockedTask = graph.getTask(taskId);
      if (
        !lockedTask ||
        lockedTask.status === "stopped" ||
        lockedTask.status === "completed" ||
        lockedTask.status === "finished"
      ) {
        return { fetched: false, skipped: "task_unavailable" };
      }
      if (hasAttemptedPlatformHint(graph.listFacts(taskId), lockedTask.meta)) {
        return { fetched: false, skipped: "already_fetched" };
      }
      options.log?.(
        "info",
        `任务 ${lockedTask.title} 触发自动获取提示（${evaluation.detail}），正在向 ${resolved.provider.label} 请求提示`,
      );
      const rawHint = await resolved.plugin!.getHint!(lockedTask.externalId!);
      const hint = rawHint?.trim() ?? "";
      const timestamp = now();
      if (!hint) {
        options.emptyHintTasks?.add(taskId);
        graph.updateTaskMeta(taskId, { platformHintAttemptedAt: timestamp });
        options.log?.("info", `任务 ${lockedTask.title} 触发自动获取提示，但平台返回无可用提示`);
        return {
          fetched: false,
          hint: null,
          ...(evaluation.reason ? { reason: evaluation.reason } : {}),
          ...(evaluation.detail ? { detail: evaluation.detail } : {}),
          skipped: "empty_hint",
        };
      }

      if (signal?.aborted) {
        graph.updateTaskMeta(taskId, {
          platformHintAttemptedAt: timestamp,
          platformHintFetchedAt: timestamp,
        });
        return { fetched: false, skipped: "aborted" };
      }
      const latestTask = graph.getTask(taskId);
      if (
        !latestTask ||
        latestTask.status === "stopped" ||
        latestTask.status === "completed" ||
        latestTask.status === "finished"
      ) {
        graph.updateTaskMeta(taskId, {
          platformHintAttemptedAt: timestamp,
          platformHintFetchedAt: timestamp,
        });
        return { fetched: false, skipped: "task_unavailable" };
      }
      if (hasFetchedPlatformHint(graph.listFacts(taskId), latestTask.meta)) {
        return { fetched: false, skipped: "already_fetched" };
      }

      graph.updateTaskMeta(taskId, {
        platformHintAttemptedAt: timestamp,
        platformHintFetchedAt: timestamp,
      });
      await graph.addAnchoredFactAsync({
        taskId: lockedTask.id,
        content: `平台提示 (${lockedTask.externalId}): ${hint}`,
        path: `hint/${lockedTask.externalId}`,
        origin: "external",
        discoveredBy: "auto-hint",
        edgeDescription: `自动获取平台题目提示（${evaluation.detail}）`,
        edgeCreator: "system",
      });

      options.log?.(
        "info",
        `已自动获取平台提示并写入图谱（${evaluation.detail}）: ${hint}`,
      );

      return {
        fetched: true,
        hint,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        ...(evaluation.detail ? { detail: evaluation.detail } : {}),
      };
    });
  } catch (error) {
    options.log?.(
      "warn",
      `自动获取平台提示失败 (${task.title}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      fetched: false,
      skipped: "error",
      ...(evaluation.reason ? { reason: evaluation.reason } : {}),
      ...(evaluation.detail ? { detail: evaluation.detail } : {}),
    };
  } finally {
    options.inFlightTasks?.delete(taskId);
  }
}
