import type { GraphService } from "../graph/graph-service.ts";
import { summarizeAgentRun } from "../repositories/sqlite/mappers.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunSummary,
  Fact,
  ProjectSettings,
  RuntimeSettings,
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
  const pick = (
    projVal: number | null | undefined,
    rtVal: number | undefined,
    integerOnly = false,
  ): number => {
    const raw =
      projVal !== undefined && projVal !== null ? clampNonNegative(projVal) : clampNonNegative(rtVal);
    return integerOnly ? Math.floor(raw) : raw;
  };

  return {
    afterMinutes: pick(project?.autoHintAfterMinutes, runtime?.autoHintAfterMinutes, false),
    afterRounds: pick(project?.autoHintAfterRounds, runtime?.autoHintAfterRounds, true),
    afterTokensM: pick(project?.autoHintAfterTokensM, runtime?.autoHintAfterTokensM, false),
  };
}

/**
 * Determine whether a Task already has a platform hint recorded in its Fact graph.
 */
export function hasFetchedPlatformHint(facts: readonly Fact[]): boolean {
  return facts.some(
    (fact) => fact.path.startsWith("hint/") || fact.content.startsWith("平台提示 ("),
  );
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
  const intervals: Array<[number, number]> = [];

  for (const run of runs) {
    const runTokens = run.tokenUsage?.total.totalTokens ?? run.totalTokens ?? 0;
    if (Number.isFinite(runTokens) && runTokens > 0) {
      totalTokens += runTokens;
    }

    if (run.kind === "reporter") continue;
    const startMs = Date.parse(run.startedAt);
    if (!Number.isFinite(startMs)) continue;
    let endMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
    if (!Number.isFinite(endMs)) {
      endMs = run.status === "running" ? nowMs : startMs;
    }
    if (endMs > startMs) {
      intervals.push([startMs, endMs]);
    }
  }

  if (
    options.currentRunStartedAtMs !== undefined &&
    Number.isFinite(options.currentRunStartedAtMs) &&
    nowMs > options.currentRunStartedAtMs
  ) {
    intervals.push([options.currentRunStartedAtMs, nowMs]);
  }

  const elapsedMs = mergeElapsedMs(intervals);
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
  if (hasFetchedPlatformHint(facts)) {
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
    options.log?.(
      "info",
      `任务 ${task.title} 触发自动获取提示（${evaluation.detail}），正在向 ${resolved.provider.label} 请求提示`,
    );
    const rawHint = await resolved.plugin.getHint(task.externalId);
    const hint = rawHint?.trim() ?? "";
    if (!hint) {
      options.emptyHintTasks?.add(taskId);
      options.log?.("info", `任务 ${task.title} 触发自动获取提示，但平台返回无可用提示`);
      return {
        fetched: false,
        hint: null,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        ...(evaluation.detail ? { detail: evaluation.detail } : {}),
        skipped: "empty_hint",
      };
    }

    if (signal?.aborted) {
      return { fetched: false, skipped: "aborted" };
    }
    const latestTask = graph.getTask(taskId);
    if (
      !latestTask ||
      latestTask.status === "stopped" ||
      latestTask.status === "completed" ||
      latestTask.status === "finished"
    ) {
      return { fetched: false, skipped: "task_unavailable" };
    }
    if (hasFetchedPlatformHint(graph.listFacts(taskId))) {
      return { fetched: false, skipped: "already_fetched" };
    }

    await graph.addAnchoredFactAsync({
      taskId: task.id,
      content: `平台提示 (${task.externalId}): ${hint}`,
      path: `hint/${task.externalId}`,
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
