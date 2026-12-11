import { closeSync, copyFileSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveCliModel, type ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PluginRegistry, VulnerabilityIntelPlugin } from "../plugins/types.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { EdgeOperationRecorder } from "../graph/edge-operations.ts";
import { mergeAssetComponents, sanitizeFactAssetDetails } from "../graph/asset-meta.ts";
import { resolvePossibilitySearchMode } from "../graph/possibility-cost.ts";
import { AssetIntelSync } from "./asset-intel-sync.ts";
import { assembleContext, type AssembledContext } from "../context/context.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { createSubagentSession, runPrompt, type AgentSessionHandle } from "../agent/pi-runtime.ts";
import { resolveRoleThinkingLevel } from "../agent/thinking-policy.ts";
import { DEFAULT_SUBAGENT_TIMEOUT_MS } from "../settings.ts";
import {
  LlmApiError,
  type LlmErrorKind,
  isLlmApiError,
  isLlmAuthError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
} from "../agent/llm-errors.ts";
import {
  buildDiscoveryPrompt,
  buildDiscoverySystemPrompt,
  hasInterruptedHistory,
  renderBackgroundTasksSection,
  type PromptAsset,
} from "../agent/prompts.ts";
import { resolveToolReferenceBlock } from "../agent/tool-reference.ts";
import {
  detectCrossContainerViolation,
  extractTaskContainerScope,
} from "../agent/network-scope.ts";
import { createFactTool, type AssetResolveDetails } from "../agent/fact-tool.ts";
import { createAssetUpdateTool } from "../agent/asset-tool.ts";
import {
  createBackgroundProcessTool,
  TaskBackgroundProcessManager,
  type BackgroundProcessSummary,
  type BackgroundTaskCostRecord,
} from "../agent/background-process.ts";
import {
  createInspectImageTool,
  type CompleteVisionPromptFn,
} from "../agent/inspect-image-tool.ts";
import {
  listCallbackCandidates,
  resolveDirectTunnelCallbackHost,
  type DockerSandboxManager,
  type SandboxBackend,
} from "../agent/docker-sandbox.ts";
import type { SubagentSandboxOptions } from "../agent/sandbox-tools.ts";
import { isSameProgressEntry, ProgressLog, type ProgressEntry } from "../agent/progress-log.ts";
import { createSubmitResultTool } from "../checker/submit-result-tool.ts";
import { createContainerTool, createSubmitFlagTool } from "../plugins/container-tool.ts";
import { recordContainerAddresses } from "../plugins/sync.ts";
import { tripTargetCircuitBreaker } from "../plugins/target-circuit-breaker.ts";
import type { HintPolicy } from "../plugins/hint-policy.ts";
import { extractTargetInstanceKeys } from "../supervisor/supervisor.ts";
import { resolveRateSensitiveExclusiveKey } from "./rate-limit.ts";
import { resolvePossibilityAssetKey } from "./possibility-selector.ts";
import { AssetAutoEnricher, type AssetEnrichProbeRunner } from "./asset-enricher.ts";
import { commitCandidates } from "./commit-candidates.ts";
import { applyChainRules } from "./chain-rules.ts";
import { inferTaskCategory, isBinaryCategory } from "./category.ts";
import { selectOnDemandSkills } from "./skill-loader.ts";
import {
  buildRecoverSystemPrompt,
  buildRecoverUserPrompt,
  DEFAULT_RECOVER_TIMEOUT_MS,
  type RecoverAgentTaskResult,
  type RecoveryPlan,
} from "./edge-replay.ts";
import {
  extractAcceptedFlags,
  extractFlagTokens,
  extractJudgedFlags,
  goalsToSealFromAcceptedFlags,
  selectCandidate,
} from "./flag-candidates.ts";
import {
  serializeSessionTranscript,
  trackSessionTranscript,
} from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Asset,
  AssetKind,
  Fact,
  Goal,
  Possibility,
  PossibilitySearchMode,
  PossibilityWithSources,
  Task,
  TaskBudgetEventKind,
  ThinkingLevel,
  TokenUsageSummary,
} from "../types.ts";
import { ConcurrencyLimiter, type ConcurrencyConfig } from "./concurrency.ts";
import type { BroadcastStatsSnapshot } from "../metrics/task-metrics.ts";
import {
  TRANSIENT_RESUME_PROMPT,
  isTransientProviderError,
  sleepUnlessAborted,
  transientRetryDelayMs,
} from "./transient-errors.ts";
import { WorkspaceManager } from "./workspace.ts";

/**
 * Orchestrator — the main agent loop (spec §2, §4.1).
 *
 * The main agent is the scheduler *and* the single writer to the Fact graph.
 * Its loop is:
 *
 *   1. read the Task's graph, active exploration lines, and goals
 *   2. decide which line to push, declare a Possibility
 *   3. dispatch a Subagent, building its prompt from scope + delta
 *   4. validate the Subagent's candidate Facts, then commit them
 *   5. judge goals with a checker, seal the ones that pass
 *
 * Subagents never write to the graph. Their candidates are validated here and
 * only land if they pass.
 */

export type TaskStopReason =
  | "goal_satisfied"
  | "task_stopped"
  | "task_paused"
  | "task_time_budget_exhausted"
  | "task_hard_time_budget_exhausted"
  | "task_soft_cost_budget_exhausted"
  | "task_cost_budget_exhausted"
  | "supervisor_terminated"
  | "supervisor_stalled"
  | "turn_budget_exhausted"
  | "llm_retry_exhausted"
  | "llm_quota_exhausted"
  | "llm_auth_error"
  | "llm_error"
  | "target_unavailable";

interface PendingJudgment {
  goalId: string;
  result: string;
  detail?: string;
  passed: boolean;
  accepted?: boolean;
  reason: string;
  factContent?: string;
  committed?: boolean;
  commitPromise?: Promise<void>;
}

interface ActiveSubagent {
  taskId: string;
  agentKey: string;
  possibilityId?: string;
  controller: AbortController;
  handle?: { abort(): Promise<void> };
  steer?: (text: string) => Promise<unknown>;
  activeBash?: { command: string; startedAtMs: number };
  toolCalls?: number;
  lastToolName?: string;
  lastToolAtMs?: number;
  committedFacts?: number;
  stopReason?: TaskStopReason;
  stopDetail?: string;
  pendingForceStopReason?: TaskStopReason;
  /**
   * Soft-budget sleep: the Subagent must finish its in-flight tool call, then stop
   * cooperatively (instead of being aborted mid-work) so its Pi session can be resumed
   * verbatim on the next dispatch of the same Task. Unlike `pendingForceStopReason` this
   * does NOT abort the run; it only asks the agent to wrap up after the current tool result.
   */
  sleepRequested?: boolean;
  sleepReason?: string;
  forceStopTimer?: NodeJS.Timeout;
  wrapUpTimer?: NodeJS.Timeout;
  finalizing?: boolean;
  operationRecorder?: EdgeOperationRecorder;
}

export interface OrchestratorOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  workspaces: WorkspaceManager;
  concurrency?: ConcurrencyConfig;
  /** Model used by exploring Subagents. */
  agentModel?: string;
  /** Thinking level for exploring Subagents. */
  thinkingLevel?: ThinkingLevel;
  /** Provider name used for the provider-level concurrency limit. */
  provider?: string;
  /** Per-Subagent timeout / initial progress lease period. */
  timeoutMs?: number;
  /**
   * Optional per-Subagent progress lease renewal duration (ms). When enabled (default:
   * up to `300_000`ms when base timeout >= 30s; `0` disables multi-round lease renewal),
   * an active Subagent making forward progress (new Facts, distinct tool ops, or goal
   * judgments without loop/error spin) automatically renews its lease indefinitely.
   */
  leaseWindowMs?: number;
  /**
   * Optional per-Subagent mercy timeout (ms) granted once when lease/deadline expires
   * without new forward velocity, to flush uncommitted findings (default: 60_000
   * when timeout >= 30s; set `0` to disable).
   */
  mercyTimeoutMs?: number;
  /** Interval (ms) for bash execution heartbeat ticks updating `lastSeenAt` (default 30s). */
  bashHeartbeatIntervalMs?: number;
  /** @deprecated No longer used; post-interruption summarization is disabled. */
  summaryTimeoutMs?: number;
  /** Timeout budget (ms) for `RecoverAgent` after a container epoch reset (default: 150_000). */
  recoverTimeoutMs?: number;
  /** @deprecated No longer used; post-interruption summarization is disabled. */
  summaryModel?: string;
  /**
   * How many times a Subagent turn is resumed after a transient provider fault
   * (truncated SSE stream, dropped socket, shared-pool 503 mid-turn).
   *
   * These failures never reach Pi's status-code retry, so without this they
   * fail the run outright and everything gathered so far is lost. Retries are
   * drawn from the same `timeoutMs` budget. Defaults to 3.
   */
  transientRetries?: number;
  /**
   * Grace window (ms) given to the winning Subagent to emit its final summary
   * after `submit_result` passes all remaining open Goals before aborting it.
   */
  goalWrapUpGraceMs?: number;
  /**
   * Grace window (ms) given to an active Agent after steering it to call `record_fact`
   * before forcibly aborting its session (defaults to 15_000). Set `0` to abort immediately.
   */
  forceStopFactGraceMs?: number;
  /**
   * Debounce window (ms) for micro-batching new Fact broadcasts to active sibling
   * Subagents within the same Task. Defaults to 200ms.
   */
  factBroadcastDebounceMs?: number;
  /**
   * Optional directory holding per-domain tool reference files (for explicit
   * on-demand routing overrides).
   */
  toolsDir?: string;
  /**
   * Path to a single concise `tools.txt` reference file injected directly into
   * the Subagent system prompt. Defaults to `$SUISEI_TOOLS_FILE`, `/tools.txt`,
   * then the repository `tools.txt`.
   */
  toolsFile?: string;
  /** Database path protected by Subagent file/bash sandboxes. */
  databasePath?: string;
  /** Repository root protected from Subagent inspection. */
  repoRoot?: string;
  /** Optional custom/mock probe runner for automatic Asset port + Nuclei enrichment. */
  assetEnrichProbeRunner?: AssetEnrichProbeRunner;
  /** Shared Pi ModelRuntime resolver for custom providers and credentials. */
  getModelRuntime?: () => Promise<ModelRuntime>;
  /** Optional dedicated vision model ref (`provider/id`) for `inspect_image`. */
  visionModel?: string;
  /** Optional dynamic task-scoped resolver for `visionModel`. */
  resolveVisionModel?: (taskId: string) => string | undefined;
  /** Single-turn multimodal completion handler backing the `inspect_image` tool. */
  completeVisionPrompt?: CompleteVisionPromptFn;
  /**
   * The plugin registry, used to reach platform providers.
   *
   * Platform capabilities are exposed to agents as tools, not as shell
   * commands — the agent asks the plugin directly.
   */
  plugins?: PluginRegistry;
  /** Called when an agent run is created, updated mid-stream, or finished. */
  onAgentUpdate?: (run: AgentRunRecord) => void;
  /** Called immediately when all remaining Goals of a Task pass verification. */
  onAllGoalsPassed?: (taskId: string) => void;
  /**
   * Seal off hints for every Task in this process.
   *
   * Set when the point of the run is to measure what the agent can do
   * unaided: the effort/score gate would otherwise open mid-run and spend
   * points on the agent's behalf. See `hint-policy.ts`.
   */
  hintsDisabled?: boolean;
  /** Explicit hint policy, overriding `hintsDisabled` where both are set. */
  hintPolicy?: Partial<HintPolicy>;
  /** Enable the bundled `pi-web-access` Pi extension on exploring Subagents (default: `true`). */
  webAccessEnabled?: boolean;
  /**
   * Maximum consecutive tool calls without producing a new Fact before aborting
   * the Subagent cleanly into interrupted summary salvage (default: 30; `<= 0` disables).
   */
  maxToolCallsWithoutFact?: number;
  /**
   * Hard ceiling on total tool calls executed by a single Subagent across its
   * entire run, even when intermittent Facts are written (default: 64 for single-stage
   * tasks, 100 for multi-flag / pentest tasks; `<= 0` disables).
   */
  maxTotalToolCalls?: number;
  /**
   * Hard ceiling on cumulative total tokens consumed by a single Subagent
   * across its entire run (default: `0` / disabled; `<= 0` disables).
   */
  maxTotalTokens?: number;
  /** Maximum total Subagent progress-lease renewals per dispatch (default: `2`; `<= 0` = unlimited). */
  maxLeaseRenewals?: number;
  /** Called for logging. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Optional task-scoped logger so automated background intel updates appear in task UI logs. */
  onTaskLog?: (taskId: string, level: "info" | "warn" | "error", message: string) => void;
  /** Optional per-task Docker container sandbox manager (used when `getSandboxBackend() === "docker"`). */
  dockerSandbox?: DockerSandboxManager;
  /** Resolve the active sandbox execution backend (`"local"` | `"docker"` | `"host"`). */
  getSandboxBackend?: () => SandboxBackend;
  /** Resolve configured target-reachable callback IPs (settings `callbackHosts`); empty means auto-detect. */
  getCallbackHosts?: () => string;
  /** Explicit activation flag required before `"host"` unconfined execution can be used. */
  allowHostSandbox?: boolean;
}

export interface DispatchOptions {
  taskId: string;
  possibility: PossibilityWithSources;
  /** Agent identifier. Defaults to a generated one. */
  agentKey?: string;
  /** Optional model override for this dispatch (e.g. from project settings). */
  agentModel?: string;
  /** Optional thinking level override for this dispatch. */
  thinkingLevel?: ThinkingLevel;
  /** TaskRunner round index for lineage/display. */
  round?: number;
  /** Planner run id that triggered this round, used when Possibility creator is `main-agent`. */
  plannerAgentId?: string;
  /** Optional dynamic per-Task concurrency cap override (`<= maxConcurrentPerTask`). */
  taskLimitOverride?: number;
  /** Remaining hard task time budget in ms; clamps Subagent deadline when smaller than mode timeout. */
  maxBudgetMs?: number;
  /** Optional explicit progress lease renewal window override (ms) for this dispatch (`0` disables). */
  leaseWindowMs?: number;
  /** Optional explicit mercy timeout override (ms) for this dispatch (`0` disables). */
  mercyTimeoutMs?: number;
  /** Optional dynamic callback returning remaining task-level hard time budget (ms). */
  resolveHardRemainingMs?: () => number | undefined;
  /** Optional dynamic callback returning remaining task-level soft-budget mercy window (ms). */
  resolveExtraBudgetMs?: () => number;
  /** Optional explicit cap on progress-lease renewals for this dispatch (`<= 0` = unlimited). */
  maxLeaseRenewals?: number;
}

export interface DispatchResult {
  agentKey: string;
  possibilityId: string;
  /** Facts that landed in the graph. */
  committed: Fact[];
  /** Facts that were rejected during validation. */
  rejected: Array<{ content: string; reason: string }>;
  /** Possibilities declared by the Subagent. */
  newPossibilities: Possibility[];
  /** Whether the agent believed a Goal was achieved. */
  claimedGoalIds: string[];
  timedOut: boolean;
  error?: string;
  /** Terminal interruption / abort reason when the Subagent did not finish normally. */
  stopReason?: TaskStopReason | "timeout";
  /** Set when the agent stopped cooperatively at a turn boundary because of a soft-budget sleep. */
  sleepReason?: string;
  /** True when the Subagent failed because an LLM API call exhausted consecutive retries or quota. */
  llmRetryExhausted?: boolean;
  /** Number of consecutive auto/transient retries attempted inside Pi/Orchestrator before failing. */
  llmRetryAttempts?: number;
  /** Structured classification when the Subagent stopped due to an LLM API failure. */
  llmErrorKind?: LlmErrorKind;
  /** True when bash tool calls observed persistent target network timeout/unreachable errors. */
  hadNetworkOutage?: boolean;
}

export interface ManualAgentOptions {
  taskId: string;
  prompt: string;
  agentKey?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  /** Inject a compact summary of the task's origin, Goals, entrypoints & recent Facts (default: true). */
  includeContext?: boolean;
}

export interface ManualAgentResult {
  agentKey: string;
  taskId: string;
  status: "completed" | "failed" | "timeout";
  text: string;
  committed: Fact[];
  timedOut: boolean;
  error?: string;
}

interface ActiveManualAgent {
  taskId: string;
  agentKey: string;
  controller: AbortController;
  handle?: AgentSessionHandle;
  steer?: (text: string) => Promise<unknown>;
  stopReason?: TaskStopReason | "timeout";
  pendingForceStopReason?: TaskStopReason;
  forceStopTimer?: NodeJS.Timeout;
}

const DEFAULT_FORCE_STOP_FACT_GRACE_MS = 15_000;
const DEFAULT_SUBAGENT_MERCY_TIMEOUT_MS = 60_000;
const DEFAULT_SUBAGENT_LEASE_RENEWAL_MS = 5 * 60_000;
const DEFAULT_MAX_SUBAGENT_LEASE_RENEWALS = 2;

/**
 * Returns `true` when a Fact records positive/substantive discovery progress rather than
 * negative/blocked/infra dead-end boundaries or internal metadata (`__...`).
 */
export function isPositiveExplorationFact(fact: Pick<Fact, "path">): boolean {
  return (
    !fact.path.startsWith("negative/") &&
    !fact.path.startsWith("blocked/") &&
    !fact.path.startsWith("infra/") &&
    !fact.path.startsWith("__")
  );
}

function shouldNotifyBeforeForceStop(reason: TaskStopReason): boolean {
  return (
    reason !== "goal_satisfied" &&
    // Budget exhaustion now uses the cooperative sleep path: the agent is flagged and stops at its
    // next turn boundary with a resumable session. Injecting a "you will be killed in N seconds"
    // warning made agents abandon in-flight verification and dump half-finished work, which is
    // exactly the churn we want to avoid.
    reason !== "task_time_budget_exhausted" &&
    reason !== "task_soft_cost_budget_exhausted" &&
    reason !== "llm_quota_exhausted" &&
    reason !== "llm_auth_error" &&
    reason !== "llm_retry_exhausted" &&
    reason !== "llm_error" &&
    reason !== "target_unavailable"
  );
}

function describeForceStopReason(reason: TaskStopReason | "timeout"): string {
  switch (reason) {
    case "supervisor_stalled":
      return "Supervisor 判定探索停滞";
    case "supervisor_terminated":
      return "Supervisor 终止重复或低效探索线";
    case "turn_budget_exhausted":
      return "达到单 Agent 收敛/轮次上限";
    case "task_time_budget_exhausted":
      return "达到任务软时间预算上限";
    case "task_hard_time_budget_exhausted":
      return "达到任务硬时间预算上限";
    case "task_soft_cost_budget_exhausted":
      return "达到任务软费用/Token 预算上限";
    case "task_cost_budget_exhausted":
      return "达到任务硬费用/Token 预算上限";
    case "task_paused":
      return "任务正在暂停";
    case "task_stopped":
      return "任务被要求停止";
    case "timeout":
      return "即将达到单 Agent 超时上限";
    default:
      return reason;
  }
}

function buildForceStopFactPrompt(reason: TaskStopReason | "timeout", graceSec: number): string {
  const why = describeForceStopReason(reason);
  if (reason === "timeout") {
    return `超时预警（${why}）：系统约 ${graceSec} 秒后将强制终止当前会话。请立即停止新扫描与新试错，马上调用 \`record_fact\` 将尚未落盘的全部已确认事实（端口、路径、凭据、组件版本、利用线索或已排除负边界）写入图谱，并在最后直接输出简洁 JSON（\`facts\` / \`possibilities\`）收工！`;
  }
  return `强制停止预警（${why}）：系统将在约 ${graceSec} 秒后强制终止当前会话。请立即停止一切新命令与继续试错，马上调用 \`record_fact\` 将目前已确认的客观发现、线索与已排除负边界写入图谱，并直接输出最终 JSON 收尾！`;
}

export interface RecoverAgentOptions {
  taskId: string;
  plan: RecoveryPlan;
  round?: number;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class Orchestrator {
  /**
   * Record a budget grant or cutoff on the Task's timeline.
   *
   * Budget decisions used to live only in log lines, so a finished run could
   * not explain why it ran past its soft budget. Recording them keeps the
   * remaining budget and the justification attached to the moment they were
   * decided.
   *
   * Never throws: this is audit data, and failing to persist it must not abort
   * the dispatch that produced it.
   */
  private recordBudgetEvent(input: {
    taskId: string;
    kind: TaskBudgetEventKind;
    grantedMs: number;
    remainingHardMs?: number | null;
    reason: string;
    agentKey?: string | null;
  }): void {
    try {
      this.options.repos.taskBudgetEvents.insert({
        id: newId("budget"),
        taskId: input.taskId,
        kind: input.kind,
        grantedMs: Math.max(0, Math.round(input.grantedMs)),
        remainingSoftMs: null,
        remainingHardMs:
          input.remainingHardMs !== undefined &&
          input.remainingHardMs !== null &&
          Number.isFinite(input.remainingHardMs)
            ? Math.round(input.remainingHardMs)
            : null,
        reason: input.reason,
        agentKey: input.agentKey ?? null,
        createdAt: now(),
      });
    } catch {
      /* audit data only */
    }
  }

  private readonly limiter: ConcurrencyLimiter;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly activeByTask = new Map<string, Map<string, ActiveSubagent>>();
  private readonly activeManualById = new Map<string, ActiveManualAgent>();
  private readonly activeRecoverById = new Map<string, ActiveManualAgent>();
  private readonly manualControlTasks = new Set<string>();
  private readonly passedGoalsByTask = new Map<string, Set<string>>();
  private readonly notifiedAllGoalsPassed = new Set<string>();
  private readonly broadcastedFactIdsByTask = new Map<string, Set<string>>();
  private readonly broadcastStatsByTask = new Map<string, BroadcastStatsSnapshot>();
  private readonly factOriginAgentById = new Map<string, string>();
  private readonly pendingBroadcastByTask = new Map<
    string,
    { timer?: NodeJS.Timeout; items: Array<{ fact: Fact; sourceLabel: string }> }
  >();
  private readonly backgroundProcesses: TaskBackgroundProcessManager;
  private readonly assetIntelSync: AssetIntelSync;
  private readonly assetEnricher: AssetAutoEnricher;
  private readonly lastContainerRecreateAtByTask = new Map<string, number>();
  private readonly dockerFallbackWarnedTasks = new Set<string>();
  private readonly hostSandboxNoticeTasks = new Set<string>();

  private options: OrchestratorOptions;

  constructor(options: OrchestratorOptions) {
    this.options = { ...options };
    this.backgroundProcesses = new TaskBackgroundProcessManager({
      resolveLogDir: (taskId) => options.workspaces.artifacts(taskId),
      repo: options.repos.backgroundTasks,
    });
    this.limiter = new ConcurrencyLimiter(options.concurrency);
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
    this.assetIntelSync = new AssetIntelSync({
      graph: options.graph,
      ...(options.plugins ? { plugins: options.plugins } : {}),
      pocTargetDirForTask: (taskId) => join(options.workspaces.artifacts(taskId), "vollection"),
      log: (level, message, taskId) => {
        if (taskId && options.onTaskLog) {
          options.onTaskLog(taskId, level, message);
        } else {
          this.log(level, message);
        }
      },
    });
    this.assetEnricher = new AssetAutoEnricher({
      graph: options.graph,
      assetIntelSync: this.assetIntelSync,
      ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}),
      ...(options.assetEnrichProbeRunner ? { probeRunner: options.assetEnrichProbeRunner } : {}),
      onAssetEnriched: (taskId) => {
        this.flushFactBroadcast(taskId);
      },
      log: (level, message, taskId) => {
        if (taskId && options.onTaskLog) {
          options.onTaskLog(taskId, level, message);
        } else {
          this.log(level, message);
        }
      },
    });
    this.options.graph.onEvent((event) => {
      if (event.type === "fact_added") {
        this.queueFactBroadcast(event.fact);
      }
    });
  }

  get concurrency(): ConcurrencyLimiter {
    return this.limiter;
  }

  /** Update mutable runtime options (models, provider, timeout, concurrency, webAccessEnabled). */
  updateOptions(
    patch: Partial<
      Pick<
        OrchestratorOptions,
        "agentModel" | "thinkingLevel" | "provider" | "timeoutMs" | "webAccessEnabled"
      >
    > & { concurrency?: Partial<ConcurrencyConfig> },
  ): void {
    const { concurrency, ...rest } = patch;
    this.options = { ...this.options, ...rest };
    if (concurrency) {
      this.limiter.updateConfig(concurrency);
    }
  }

  /**
   * Abort all active or queued Subagents running for `taskId`.
   *
   * Returns the number of newly signalled Subagents.
   */
  /** Terminate any Task-scoped background tunnel/relay processes spawned by Subagents
   * and destroy the Task's Docker sandbox container if active. */
  stopTaskBackgroundProcesses(taskId: string): number {
    const stopped = this.backgroundProcesses.stopAllForTask(taskId);
    void this.options.dockerSandbox?.destroyTaskContainer(taskId);
    return stopped;
  }

  /** Build unified sandbox options (per-task Docker container when reachable, else local bwrap/landlock). */
  private async resolveTaskSandboxOptions(input: {
    taskId: string;
    cwd: string;
    taskRoot: string;
    sharedArtifactsDir: string;
    extraReadOnlyPaths?: readonly string[];
    deadlineMs: number;
    shouldStopExploring: () => boolean;
    stopExploringReason?: () => string | undefined;
    onBashActivity?: SubagentSandboxOptions["onBashActivity"];
    searchMode?: PossibilitySearchMode;
    targetHostHint?: string;
  }): Promise<SubagentSandboxOptions> {
    const { workspaces, dockerSandbox, getSandboxBackend } = this.options;
    const requestedBackend = getSandboxBackend?.() ?? "local";    let useHostUnconfined = false;
    if (requestedBackend === "host") {
      if (this.options.allowHostSandbox === true) {
        useHostUnconfined = true;
        if (!this.hostSandboxNoticeTasks.has(input.taskId)) {
          this.hostSandboxNoticeTasks.add(input.taskId);
          const msg =
            "已显式激活 Host 放开直跑模式（跳过 bwrap/landlock/命令白名单，保留环境变量脱敏与路径前检）。";
          if (this.options.onTaskLog) {
            this.options.onTaskLog(input.taskId, "info", msg);
          } else {
            this.log("info", msg);
          }
        }
      } else if (!this.dockerFallbackWarnedTasks.has(input.taskId)) {
        this.dockerFallbackWarnedTasks.add(input.taskId);
        const msg =
          'sandboxBackend="host" 但未显式激活 allowHostSandbox（SUISEI_ALLOW_HOST_SANDBOX=true），已拒绝放开并回退本地沙盒隔离。';
        if (this.options.onTaskLog) {
          this.options.onTaskLog(input.taskId, "warn", msg);
        } else {
          this.log("warn", msg);
        }
      }
    }
    let activeDockerSandbox = requestedBackend === "docker" ? dockerSandbox : undefined;
    if (activeDockerSandbox) {
      const probe = await activeDockerSandbox.probeAvailableCached();
      if (!probe.available) {
        activeDockerSandbox = undefined;
        if (!this.dockerFallbackWarnedTasks.has(input.taskId)) {
          this.dockerFallbackWarnedTasks.add(input.taskId);
          const msg = `Docker 沙盒后端不可用（${probe.reason ?? "Docker daemon unreachable"}），已自动回退至本地沙盒隔离。`;
          if (this.options.onTaskLog) {
            this.options.onTaskLog(input.taskId, "warn", msg);
          } else {
            this.log("warn", msg);
          }
        }
      }
    }
    const directCallbackHost = !activeDockerSandbox
      ? await resolveDirectTunnelCallbackHost(input.targetHostHint)
      : undefined;
    // Offer the agent an ordered fallback list: the primary may be unreachable from this particular
    // target (wrong VPN route, firewall), and betting on one address was the root cause of a stalled
    // reverse-callback chain. Ordering prefers an address inside the target's own /24.
    const callbackCandidates = !activeDockerSandbox
      ? (
          await listCallbackCandidates(input.targetHostHint, {
            configured: this.options.getCallbackHosts?.() ?? "",
          })
        ).map((c) => c.host)
      : [];
    return {
      dataRoot: workspaces.getDataRoot(),
      taskRoot: input.taskRoot,
      sharedArtifactsDir: input.sharedArtifactsDir,
      ...(input.extraReadOnlyPaths && input.extraReadOnlyPaths.length > 0
        ? { extraReadOnlyPaths: [...input.extraReadOnlyPaths] }
        : {}),
      ...(this.options.databasePath ? { databasePath: this.options.databasePath } : {}),
      ...(this.options.repoRoot ? { repoRoot: this.options.repoRoot } : {}),
      deadlineMs: input.deadlineMs,
      ...(this.options.bashHeartbeatIntervalMs !== undefined
        ? { bashHeartbeatIntervalMs: this.options.bashHeartbeatIntervalMs }
        : {}),
      ...(input.onBashActivity ? { onBashActivity: input.onBashActivity } : {}),
      ...(input.searchMode ? { searchMode: input.searchMode } : {}),
      shouldStopExploring: input.shouldStopExploring,
      ...(input.stopExploringReason ? { stopExploringReason: input.stopExploringReason } : {}),
      ...(useHostUnconfined
        ? { isolationLayer: "host" as const, allowHostSandbox: true }
        : {}),
      ...(directCallbackHost ? { callbackHost: directCallbackHost } : {}),
      ...(callbackCandidates.length > 1 ? { callbackCandidates } : {}),
      ...(activeDockerSandbox
        ? {
            docker: {
              ensureContainer: () =>
                activeDockerSandbox.ensureTaskContainer({
                  taskId: input.taskId,
                  cwd: input.cwd,
                  taskRoot: input.taskRoot,
                  sharedArtifactsDir: input.sharedArtifactsDir,
                  dataRoot: workspaces.getDataRoot(),
                  ...(input.extraReadOnlyPaths
                    ? { extraReadOnlyPaths: input.extraReadOnlyPaths }
                    : {}),
                  ...(input.targetHostHint ? { targetHostHint: input.targetHostHint } : {}),
                }),
            },
          }
        : {}),
    };
  }

  /** List active and recently finished Task-scoped background tasks (`startup` + `agent`). */
  listBackgroundTasks(taskId: string): BackgroundProcessSummary[] {
    const live = this.backgroundProcesses.status(taskId);
    const seen = new Set(live.map((s) => s.id));
    // Fold in rows from previous process lifetimes so a restart does not erase
    // the task list. Anything the in-memory manager still knows wins, because
    // it carries the authoritative live status.
    const historical: BackgroundProcessSummary[] = [];
    try {
      for (const row of this.options.repos.backgroundTasks.listByTask(taskId)) {
        if (seen.has(row.id)) continue;
        const endedAtMs = row.endedAtMs ?? undefined;
        // Recover the last progress line the script printed, so a resume prompt
        // can say where it stopped instead of "figure it out yourself".
        const recoveredProgress = row.interruptedAt
          ? this.readLastProgressLine(row.logPath)
          : undefined;
        historical.push({
          id: row.id,
          taskId: row.taskId,
          kind: row.kind as BackgroundProcessSummary["kind"],
          status: row.status as BackgroundProcessSummary["status"],
          ...(row.label ? { label: row.label } : {}),
          command: row.command,
          pid: row.pid,
          alive: false,
          exitCode: row.exitCode,
          signal: row.signal,
          logPath: row.logPath,
          ...(row.outputPath ? { outputPath: row.outputPath } : {}),
          ...(row.resultSummary ? { resultSummary: row.resultSummary } : {}),
          ...(row.interruptedAt ? { interrupted: true } : {}),
          ...(recoveredProgress ? { lastProgress: recoveredProgress } : {}),
          ...(row.createdByAgentKey ? { createdByAgentKey: row.createdByAgentKey } : {}),
          possibilityId: row.possibilityId,
          startedAtMs: row.startedAtMs,
          ...(endedAtMs !== undefined ? { endedAtMs } : {}),
          durationMs:
            endedAtMs !== undefined ? Math.max(0, endedAtMs - row.startedAtMs) : 0,
          costUsd: 0,
          equivalentTokens: 0,
        });
      }
    } catch {
      /* historical rows are advisory */
    }
    const all = [...live, ...historical];
    return all.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return b.startedAtMs - a.startedAtMs;
    });
  }

  /**
   * Recover the last structured progress line from a background task log.
   *
   * Long-running resumable scripts are required to print a progress line before
   * they exit; this reads the most recent one so a resumed agent can be told
   * where the previous run stopped. Best-effort: a missing or unreadable log
   * yields `undefined` rather than an error.
   */
  private readLastProgressLine(logPath: string): string | undefined {
    if (!logPath) return undefined;
    try {
      if (!existsSync(logPath)) return undefined;
      const stat = statSync(logPath);
      // Only the tail matters, and logs here can be large.
      const size = stat.size;
      const readFrom = Math.max(0, size - 64 * 1024);
      const fd = openSync(logPath, "r");
      try {
        const buf = Buffer.alloc(size - readFrom);
        readSync(fd, buf, 0, buf.length, readFrom);
        const lines = buf
          .toString("utf-8")
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i]!.trim();
          if (/(?:progress|进度|processed|done|completed|\d+\s*\/\s*\d+|offset|next)/i.test(line)) {
            return line.slice(0, 300);
          }
        }
        return undefined;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  /** Fetch tail logs for a Task-scoped background task. */
  getBackgroundTaskLogs(taskId: string, id: string, tailLines?: number) {
    return this.backgroundProcesses.logs(taskId, id, tailLines);
  }

  /** Stop a running Task-scoped background task cleanly. */
  stopBackgroundTask(taskId: string, id: string) {
    return this.backgroundProcesses.stop(taskId, id);
  }

  /** List all running, finished, and archived background task intervals for cost accounting. */
  listBackgroundTasksForCost(taskId: string): BackgroundTaskCostRecord[] {
    return this.backgroundProcesses.listCostRecords(taskId);
  }

  /** Wait briefly (up to `maxWaitMs`) for a Task-scoped background task to settle. */
  async waitBackgroundTaskMs(
    taskId: string,
    id: string,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.backgroundProcesses.waitMs(taskId, id, maxWaitMs, signal);
  }

  private steerActiveAgentForBackground(
    taskId: string,
    agentKey: string,
    message: string,
  ): boolean {
    const sub = this.activeByTask.get(taskId)?.get(agentKey);
    if (
      sub &&
      !sub.stopReason &&
      !sub.pendingForceStopReason &&
      !sub.finalizing &&
      !sub.controller.signal.aborted &&
      sub.steer
    ) {
      void Promise.resolve(sub.steer(message)).catch(() => undefined);
      return true;
    }
    const manual = this.activeManualById.get(agentKey);
    if (
      manual &&
      manual.taskId === taskId &&
      !manual.stopReason &&
      !manual.pendingForceStopReason &&
      !manual.controller.signal.aborted
    ) {
      const session = manual.handle?.session as
        | { steer?: (text: string) => Promise<unknown> }
        | undefined;
      if (typeof session?.steer === "function") {
        void Promise.resolve(session.steer(message)).catch(() => undefined);
        return true;
      }
    }
    return false;
  }

  private notifyBackgroundTaskCompleted(taskId: string, summary: BackgroundProcessSummary): void {
    const durSec = Math.max(0, Math.round(summary.durationMs / 1000));
    const tag = summary.label ? `${summary.id} (${summary.label})` : summary.id;
    const msg =
      `[后台任务通知] [${summary.kind}] ${tag} 已结束 (status=${summary.status}, exit=${summary.exitCode ?? "n/a"}, 耗时=${durSec}s)` +
      `${summary.resultSummary ? ` · ${summary.resultSummary}` : ""}` +
      ` · 日志: \`${summary.logPath}\`` +
      `${summary.outputPath ? ` · 产物: \`${summary.outputPath}\`` : ""}`;

    if (this.options.onTaskLog) {
      this.options.onTaskLog(taskId, summary.status === "failed" ? "warn" : "info", msg);
    } else {
      this.log(summary.status === "failed" ? "warn" : "info", msg);
    }

    if (this.isTaskHalted(taskId)) return;

    // `startup` tasks produce global task intel -> notify all active agents;
    // `agent` tasks (e.g. local fuzz/brute) notify only the launching agent so
    // unrelated sibling branches are not interrupted mid-exploration.
    if (summary.kind === "startup") {
      const taskAgents = this.activeByTask.get(taskId);
      if (taskAgents) {
        for (const agentKey of taskAgents.keys()) {
          this.steerActiveAgentForBackground(taskId, agentKey, msg);
        }
      }
      for (const [agentKey, manual] of this.activeManualById) {
        if (manual.taskId === taskId) {
          this.steerActiveAgentForBackground(taskId, agentKey, msg);
        }
      }
      return;
    }

    if (summary.createdByAgentKey) {
      this.steerActiveAgentForBackground(taskId, summary.createdByAgentKey, msg);
    }
  }

  /**
   * Launch initial asset probing + Nuclei CVE scan + Vollection lookup as a
   * non-blocking Task-level `startup` task so Round 1 planning starts immediately.
   */
  startStartupAssetIntelTask(
    taskId: string,
    category?: string,
    signal?: AbortSignal,
  ): BackgroundProcessSummary {
    const resolvedCategory = category ?? this.resolveTaskCategory(taskId);
    const logDir = this.options.workspaces.artifacts(taskId);
    return this.backgroundProcesses.startStartupTask({
      taskId,
      label: "asset-intel-scan",
      commandDescription: "startup: asset_fingerprint + nuclei + vollection",
      logDir,
      dedupKey: `startup:asset-intel:${taskId}`,
      ...(signal ? { externalSignal: signal } : {}),
      onCompleted: (summary) => this.notifyBackgroundTaskCompleted(taskId, summary),
      run: async ({ signal: startupSignal, log, setSummary }) => {
        log(`starting asset enrichment & CVE intel sync (category=${resolvedCategory ?? "auto"})`);
        const beforeFactIds = new Set(
          this.options.graph.listFacts(taskId).map((fact) => fact.id),
        );
        await this.syncAssetIntel(taskId, resolvedCategory, startupSignal);
        const newFacts = this.options.graph
          .listFacts(taskId)
          .filter(
            (fact) =>
              !beforeFactIds.has(fact.id) &&
              (fact.path.startsWith("asset/enrich-") || fact.path.startsWith("intel/")),
          );
        const enrichFactCount = newFacts.filter((fact) =>
          fact.path.startsWith("asset/enrich-"),
        ).length;
        const intelFactCount = newFacts.filter((fact) =>
          fact.path.startsWith("intel/"),
        ).length;
        const summaryParts: string[] = [];
        if (enrichFactCount > 0) summaryParts.push(`${enrichFactCount} 条资产指纹`);
        if (intelFactCount > 0) summaryParts.push(`${intelFactCount} 条 CVE 情报`);
        const summaryText =
          newFacts.length > 0
            ? `新增 ${newFacts.length} 条图谱 Fact（${summaryParts.join("，")}）`
            : "未发现新的高置信资产指纹或 CVE 情报（0 条 Fact 写入）";
        setSummary(summaryText);
        log(summaryText);
        return summaryText;
      },
    });
  }

  /** Mark whether `taskId` is running under manual post-`finished` user control. */
  setTaskManualControl(taskId: string, enabled: boolean): void {
    if (enabled) {
      this.manualControlTasks.add(taskId);
    } else {
      this.manualControlTasks.delete(taskId);
    }
  }

  stopTaskAgents(
    taskId: string,
    reason: TaskStopReason = "task_stopped",
    options?: { excludeAgentKey?: string },
  ): number {
    if (
      reason === "task_stopped" ||
      reason === "goal_satisfied" ||
      reason === "task_paused" ||
      reason === "task_time_budget_exhausted" ||
      reason === "task_hard_time_budget_exhausted" ||
      reason === "task_soft_cost_budget_exhausted" ||
      reason === "task_cost_budget_exhausted"
    ) {
      this.backgroundProcesses.stopAllForTask(taskId);
    }
    let stopped = 0;
    const active = this.activeByTask.get(taskId);
    if (active && active.size > 0) {
      stopped += this.abortTaskMap(active, reason, options);
    }
    if (
      reason === "task_stopped" ||
      reason === "task_paused" ||
      reason === "task_time_budget_exhausted" ||
      reason === "task_hard_time_budget_exhausted" ||
      reason === "task_soft_cost_budget_exhausted" ||
      reason === "task_cost_budget_exhausted" ||
      reason === "goal_satisfied"
    ) {
      for (const entry of this.activeRecoverById.values()) {
        if (entry.taskId !== taskId) continue;
        if (options?.excludeAgentKey && entry.agentKey === options.excludeAgentKey) continue;
        if (
          this.requestEntryForceStop(entry, reason, (finalReason) =>
            this.abortManualEntry(entry, finalReason),
          )
        ) {
          stopped += 1;
        }
      }
    }
    if (reason === "task_stopped" || reason === "task_paused") {
      for (const entry of this.activeManualById.values()) {
        if (entry.taskId !== taskId) continue;
        if (options?.excludeAgentKey && entry.agentKey === options.excludeAgentKey) continue;
        if (
          this.requestEntryForceStop(entry, reason, (finalReason) =>
            this.abortManualEntry(entry, finalReason),
          )
        ) {
          stopped += 1;
        }
      }
    }
    if (stopped > 0) {
      const why =
        reason === "goal_satisfied"
          ? "任务已达成 Goal"
          : reason === "task_paused"
            ? "程序正在暂停任务"
            : reason === "task_time_budget_exhausted"
              ? "任务已达到软时间预算"
              : reason === "task_hard_time_budget_exhausted"
                ? "任务已达到硬时间预算上限"
                : reason === "task_soft_cost_budget_exhausted"
                  ? "任务已达到软费用/Token 预算"
                  : reason === "task_cost_budget_exhausted"
                    ? "任务已达到硬费用/Token 预算上限"
                    : reason === "llm_quota_exhausted"
                      ? "同任务 Agent 触发 LLM 配额/用量上限"
                      : reason === "llm_auth_error"
                        ? "同任务 Agent 触发 LLM 鉴权失败"
                        : reason === "llm_retry_exhausted"
                          ? "同任务 Agent LLM API 重试均失败"
                          : reason === "llm_error"
                            ? "同任务 Agent 连续触发 LLM API 错误"
                            : "任务已停止";
      this.log("info", `${why}，正在终止 task ${taskId} 的 ${stopped} 个运行/等待中 Agent`);
    }
    return stopped;
  }

  private readSessionHeaderCwd(
    sessionFile: string,
    expectedTaskWorkspaceRoot: string,
  ): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(sessionFile, "r");
      const buf = Buffer.alloc(4096);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) return undefined;
      const chunk = buf.subarray(0, bytesRead).toString("utf8");
      const nl = chunk.indexOf("\n");
      const firstLine = (nl >= 0 ? chunk.slice(0, nl) : chunk).trim();
      if (!firstLine) return undefined;
      const parsed = JSON.parse(firstLine) as { type?: unknown; cwd?: unknown };
      if (parsed?.type !== "session" || typeof parsed.cwd !== "string" || !parsed.cwd) {
        return undefined;
      }
      const resolvedCwd = resolve(parsed.cwd);
      const resolvedRoot = resolve(expectedTaskWorkspaceRoot);
      if (
        resolvedCwd !== resolvedRoot &&
        resolvedCwd.startsWith(`${resolvedRoot}/`) &&
        existsSync(resolvedCwd)
      ) {
        return resolvedCwd;
      }
    } catch {
      // Ignore malformed session headers and allocate a fresh workspace if needed.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
    return undefined;
  }

  private resolveResumableSession(
    taskId: string,
    possibility: Pick<PossibilityWithSources, "id" | "description" | "creator">,
  ): { prevRun: AgentRunRecord; sessionFile: string; workspace: string } | undefined {
    const { repos, workspaces } = this.options;
    if (typeof workspaces.agentSessionFile !== "function") return undefined;
    const isSoftOrPauseStopError = (err?: string | null): boolean =>
      Boolean(
        err &&
          (err.includes("软时间预算") ||
            err.includes("软 Cost/Token 预算") ||
            err.includes("暂停") ||
            err === "timeout"),
      );
    const runs = repos.agentRuns
      .listByTask(taskId)
      .filter((r) => r.kind === "subagent" && r.status !== "running")
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

    let candidateRun: AgentRunRecord | undefined;
    if (possibility.description.startsWith("[断点续接") && possibility.creator) {
      const creatorRun = repos.agentRuns.get(possibility.creator);
      if (creatorRun && creatorRun.kind === "subagent" && creatorRun.taskId === taskId) {
        candidateRun = creatorRun;
      }
    }
    if (!candidateRun) {
      candidateRun = runs.find((r) => r.possibilityId === possibility.id);
    }
    if (!candidateRun) return undefined;
    if (candidateRun.status !== "failed" && candidateRun.status !== "timeout") {
      return undefined;
    }
    if (!isSoftOrPauseStopError(candidateRun.error)) {
      return undefined;
    }
    const prevSessionFile = workspaces.agentSessionFile(taskId, candidateRun.id);
    if (!existsSync(prevSessionFile)) return undefined;
    try {
      if (statSync(prevSessionFile).size <= 0) return undefined;
    } catch {
      return undefined;
    }
    const taskWsRoot = workspaces.workspace(taskId);
    const headerCwd = this.readSessionHeaderCwd(prevSessionFile, taskWsRoot);
    const fallbackWs = workspaces.agentWorkspace(taskId, candidateRun.id);
    const workspace = headerCwd ?? (existsSync(fallbackWs) ? fallbackWs : "");
    return {
      prevRun: candidateRun,
      sessionFile: prevSessionFile,
      workspace,
    };
  }

  /**
   * Inspect whether an open Possibility has a persisted interrupted Pi session
   * (from soft-budget rotation, pause, or timeout) ready for Option 4 Session Resume.
   */
  findResumableCheckpointForPossibility(
    taskId: string,
    possibility: Pick<PossibilityWithSources, "id" | "description" | "creator">,
  ): { prevAgentKey: string; reason: string; hasSessionFile: boolean } | undefined {
    const resolved = this.resolveResumableSession(taskId, possibility);
    if (!resolved) return undefined;
    return {
      prevAgentKey: resolved.prevRun.id,
      reason: resolved.prevRun.error ?? resolved.prevRun.status,
      hasSessionFile: true,
    };
  }

  /** Returns true when any active Subagent on `taskId` has an in-flight bash call or recent tool activity. */
  hasActiveSubagentActivity(taskId: string, windowMs = 60_000): boolean {
    const active = this.activeByTask.get(taskId);
    if (!active || active.size === 0) return false;
    const nowMs = Date.now();
    for (const entry of active.values()) {
      if (entry.stopReason || entry.controller.signal.aborted) continue;
      if (entry.activeBash) return true;
      if (entry.lastToolAtMs !== undefined && nowMs - entry.lastToolAtMs <= windowMs) {
        return true;
      }
      if (entry.pendingForceStopReason) return true;
    }
    return false;
  }

  /**
   * Ask every active Subagent on `taskId` to finish its current tool call and then sleep,
   * instead of being aborted.
   *
   * Soft-budget rotation used to abort agents mid-turn, so a run that was 90% through a long
   * enumeration came back with zero Facts and had to be redone from scratch. Here the agent is
   * only flagged: it stops at the next turn boundary, its Pi session stays on disk, and the next
   * dispatch of the same Task resumes that exact session rather than starting a new agent.
   *
   * Returns the agent keys that were flagged, so the caller can record them for resumption.
   */
  sleepTaskAgents(taskId: string, reason: string): { agentKeys: string[]; notified: number } {
    const active = this.activeByTask.get(taskId);
    const agentKeys: string[] = [];
    if (!active || active.size === 0) return { agentKeys, notified: 0 };
    let notified = 0;
    // Intentionally no `steer`: the agent simply stops starting new exploration (gated by
    // `shouldStopExploring`) and finishes its current tool call. Injecting a message here made
    // agents abandon whatever they were verifying to go flush partial notes.
    for (const [key, entry] of active) {
      if (entry.stopReason || entry.pendingForceStopReason || entry.controller.signal.aborted) {
        continue;
      }
      if (entry.finalizing) continue;
      entry.sleepRequested = true;
      entry.sleepReason = reason;
      agentKeys.push(key);
      notified += 1;
    }
    return { agentKeys, notified };
  }

  /**
   * Steer active Subagents that a task-level soft budget expired and they have a
   * cooperative Mercy Timeout window to finish critical verification & commit Facts.
   * Unlike `stopTaskAgents`, this does NOT set `pendingForceStopReason`, so active
   * `bash`, `record_fact`, and `submit_result` calls remain permitted during mercy.
   */
  notifyTaskAgentsMercy(
    taskId: string,
    reason: "task_time_budget_exhausted" | "task_soft_cost_budget_exhausted",
    mercyMs: number,
  ): number {
    const active = this.activeByTask.get(taskId);
    if (!active || active.size === 0) return 0;
    // No prompt is injected: soft-budget rotation now sleeps agents cooperatively at their next
    // turn boundary (see `sleepTaskAgents`). Telling a running agent "you have N seconds left" only
    // makes it abandon verification mid-way and lose the work it was about to commit.
    let notified = 0;
    for (const entry of active.values()) {
      if (entry.stopReason || entry.pendingForceStopReason || entry.controller.signal.aborted) {
        continue;
      }
      if (entry.sleepRequested) continue;
      notified += 1;
    }
    void reason;
    void mercyMs;
    return notified;
  }

  /**
   * Abort all active or queued Subagents across all tasks (used on shutdown).
   *
   * Returns the total number of newly signalled Subagents.
   */
  stopAllAgents(reason: TaskStopReason = "task_paused"): number {
    this.backgroundProcesses.stopAll();
    let total = 0;
    for (const [taskId, active] of this.activeByTask) {
      if (active.size === 0) continue;
      const stopped = this.abortTaskMap(active, reason, { maxGraceMs: 8_000 });
      if (stopped > 0) {
        total += stopped;
        this.log("info", `程序正在暂停任务，终止 task ${taskId} 的 ${stopped} 个 Subagent`);
      }
    }
    for (const entry of this.activeManualById.values()) {
      if (
        this.requestEntryForceStop(
          entry,
          reason,
          (finalReason) => this.abortManualEntry(entry, finalReason),
          { maxGraceMs: 8_000 },
        )
      ) {
        total += 1;
      }
    }
    for (const entry of this.activeRecoverById.values()) {
      if (
        this.requestEntryForceStop(
          entry,
          reason,
          (finalReason) => this.abortManualEntry(entry, finalReason),
          { maxGraceMs: 8_000 },
        )
      ) {
        total += 1;
      }
    }
    return total;
  }

  /** Abort a single running manual Agent by its `agentKey`. */
  stopManualAgent(agentKey: string, reason: TaskStopReason = "task_stopped"): boolean {
    const entry = this.activeManualById.get(agentKey);
    if (!entry || entry.stopReason || entry.controller.signal.aborted) return false;
    const signalled = this.requestEntryForceStop(entry, reason, (finalReason) =>
      this.abortManualEntry(entry, finalReason),
    );
    if (signalled) {
      this.log("info", `已向人工 Agent ${agentKey} 发送停止指令`);
    }
    return signalled;
  }

  private clearForceStopTimer(entry: { forceStopTimer?: NodeJS.Timeout }): void {
    if (!entry.forceStopTimer) return;
    clearTimeout(entry.forceStopTimer);
    entry.forceStopTimer = undefined;
  }

  private requestEntryForceStop<
    T extends {
      taskId: string;
      agentKey: string;
      controller: AbortController;
      steer?: (text: string) => Promise<unknown>;
      handle?: unknown;
      stopReason?: TaskStopReason | "timeout";
      pendingForceStopReason?: TaskStopReason;
      forceStopTimer?: NodeJS.Timeout;
    },
  >(
    entry: T,
    reason: TaskStopReason,
    abortImmediately: (finalReason: TaskStopReason) => void,
    options?: { maxGraceMs?: number },
  ): boolean {
    if (entry.stopReason || entry.controller.signal.aborted) return false;

    const rawGraceMs = Math.max(
      0,
      this.options.forceStopFactGraceMs ?? DEFAULT_FORCE_STOP_FACT_GRACE_MS,
    );
    const graceMs =
      options?.maxGraceMs !== undefined ? Math.min(rawGraceMs, options.maxGraceMs) : rawGraceMs;

    if (!shouldNotifyBeforeForceStop(reason)) {
      this.clearForceStopTimer(entry);
      entry.pendingForceStopReason = undefined;
      abortImmediately(reason);
      return true;
    }

    if (entry.pendingForceStopReason) {
      return false;
    }

    if (graceMs <= 0 || !entry.handle || typeof entry.steer !== "function") {
      if (entry.handle && typeof entry.steer === "function") {
        void Promise.resolve(entry.steer(buildForceStopFactPrompt(reason, 0))).catch(
          () => undefined,
        );
      }
      abortImmediately(reason);
      return true;
    }

    entry.pendingForceStopReason = reason;
    const graceSec = Math.max(1, Math.ceil(graceMs / 1000));
    this.log(
      "info",
      `agent ${entry.agentKey}: 准备强制停止 (${describeForceStopReason(reason)})，已通知其先调用 record_fact 写入 Fact（宽限 ${graceSec}s）`,
    );
    void Promise.resolve(entry.steer(buildForceStopFactPrompt(reason, graceSec))).catch(
      () => undefined,
    );

    entry.forceStopTimer = setTimeout(() => {
      entry.forceStopTimer = undefined;
      if (entry.stopReason || entry.controller.signal.aborted) return;
      const finalReason = entry.pendingForceStopReason ?? reason;
      this.log(
        "warn",
        `agent ${entry.agentKey}: 写入 Fact 收尾宽限超时 (${graceSec}s)，执行强制终止`,
      );
      abortImmediately(finalReason);
    }, graceMs);
    entry.forceStopTimer.unref?.();
    return true;
  }

  private abortManualEntry(entry: ActiveManualAgent, reason: TaskStopReason): void {
    this.clearForceStopTimer(entry);
    entry.stopReason = reason;
    entry.controller.abort(reason);
    if (entry.handle) {
      void entry.handle.abort().catch(() => undefined);
    }
  }

  private abortTaskMap(
    active: Map<string, ActiveSubagent>,
    reason: TaskStopReason,
    options?: { excludeAgentKey?: string; maxGraceMs?: number },
  ): number {
    let stopped = 0;
    for (const [key, entry] of active) {
      if (options?.excludeAgentKey === key) continue;
      if (entry.finalizing) continue;
      if (entry.stopReason) continue;
      if (
        this.requestEntryForceStop(
          entry,
          reason,
          (finalReason) => this.abortSubagent(entry, finalReason),
          options?.maxGraceMs !== undefined ? { maxGraceMs: options.maxGraceMs } : undefined,
        )
      ) {
        stopped += 1;
      }
    }
    return stopped;
  }

  /**
   * Abort a single active or queued Subagent by its `agentKey`.
   *
   * Used by the Supervisor when a line overlaps another better-informed line
   * or has stalled. Returns `true` if a live Subagent was signalled.
   */
  stopSubagent(
    taskId: string,
    agentKey: string,
    reason: TaskStopReason = "supervisor_terminated",
  ): boolean {
    const entry = this.activeByTask.get(taskId)?.get(agentKey);
    if (!entry || entry.stopReason || entry.finalizing) return false;
    return this.requestEntryForceStop(entry, reason, (finalReason) =>
      this.abortSubagent(entry, finalReason),
    );
  }

  private registerActiveAgent(taskId: string, agentKey: string): ActiveSubagent {
    const entry: ActiveSubagent = {
      taskId,
      agentKey,
      controller: new AbortController(),
    };
    let taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) {
      taskAgents = new Map();
      this.activeByTask.set(taskId, taskAgents);
    }
    taskAgents.set(agentKey, entry);
    return entry;
  }

  private unregisterActiveAgent(entry: ActiveSubagent): void {
    this.clearWrapUpTimer(entry);
    this.clearForceStopTimer(entry);
    const taskAgents = this.activeByTask.get(entry.taskId);
    if (!taskAgents) return;
    taskAgents.delete(entry.agentKey);
    if (taskAgents.size === 0) {
      this.activeByTask.delete(entry.taskId);
      this.passedGoalsByTask.delete(entry.taskId);
      this.notifiedAllGoalsPassed.delete(entry.taskId);
      this.clearPendingBroadcast(entry.taskId);
      this.broadcastedFactIdsByTask.delete(entry.taskId);
    }
  }

  private findActiveSubagentByPossibility(
    taskId: string,
    possibilityId: string,
  ): ActiveSubagent | undefined {
    const taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) return undefined;
    for (const entry of taskAgents.values()) {
      if (entry.possibilityId === possibilityId) return entry;
    }
    return undefined;
  }

  /** Inspect live execution telemetry for an active Possibility under supervisor review. */
  getActiveExecutionStats(
    taskId: string,
    possibilityId: string,
    nowMs = Date.now(),
  ):
    | {
        isActive: boolean;
        toolCalls: number;
        committedFacts: number;
        activeBashCmd?: string;
        activeBashElapsedMs?: number;
        lastToolName?: string;
        lastToolAgoMs?: number;
      }
    | undefined {
    const taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) return undefined;
    for (const entry of taskAgents.values()) {
      if (
        entry.possibilityId !== possibilityId ||
        entry.stopReason ||
        entry.pendingForceStopReason ||
        entry.finalizing
      ) {
        continue;
      }
      const activeBashElapsedMs = entry.activeBash
        ? Math.max(0, nowMs - entry.activeBash.startedAtMs)
        : undefined;
      const lastToolAgoMs =
        entry.lastToolAtMs !== undefined ? Math.max(0, nowMs - entry.lastToolAtMs) : undefined;
      const isActive = Boolean(
        entry.activeBash || (lastToolAgoMs !== undefined && lastToolAgoMs <= 90_000),
      );
      return {
        isActive,
        toolCalls: entry.toolCalls ?? 0,
        committedFacts: entry.committedFacts ?? 0,
        ...(entry.activeBash ? { activeBashCmd: entry.activeBash.command } : {}),
        ...(activeBashElapsedMs !== undefined ? { activeBashElapsedMs } : {}),
        ...(entry.lastToolName ? { lastToolName: entry.lastToolName } : {}),
        ...(lastToolAgoMs !== undefined ? { lastToolAgoMs } : {}),
      };
    }
    return undefined;
  }

  /** Deliver a non-destructive steering hint to an active Subagent working on `possibilityId`. */
  steerPossibilityAgent(taskId: string, possibilityId: string, message: string): boolean {
    const taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) return false;
    for (const entry of taskAgents.values()) {
      if (
        entry.possibilityId === possibilityId &&
        !entry.stopReason &&
        !entry.pendingForceStopReason &&
        !entry.finalizing &&
        !entry.controller.signal.aborted &&
        entry.steer
      ) {
        void Promise.resolve(entry.steer(message)).catch(() => undefined);
        return true;
      }
    }
    return false;
  }

  /** Describe an active `bash` command running under `possibilityId` for supervisor inspection. */
  getActiveExecutionHint(
    taskId: string,
    possibilityId: string,
    nowMs = Date.now(),
  ): string | undefined {
    const taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents) return undefined;
    for (const entry of taskAgents.values()) {
      if (
        entry.possibilityId === possibilityId &&
        !entry.stopReason &&
        !entry.finalizing &&
        entry.activeBash
      ) {
        const elapsedSec = Math.max(0, Math.round((nowMs - entry.activeBash.startedAtMs) / 1000));
        return `bash("${entry.activeBash.command}", 已运行 ${elapsedSec}s)`;
      }
    }
    return undefined;
  }

  /** Return runtime broadcast delivery counters recorded for `taskId` in this process. */
  getBroadcastStats(taskId: string): BroadcastStatsSnapshot | undefined {
    const stats = this.broadcastStatsByTask.get(taskId);
    return stats ? { ...stats } : undefined;
  }

  private recordBroadcastDelivery(
    taskId: string,
    deliveries: number,
    factsBroadcasted: number,
  ): void {
    if (deliveries <= 0) return;
    let stats = this.broadcastStatsByTask.get(taskId);
    if (!stats) {
      stats = { batchesSent: 0, deliveriesSent: 0, factsBroadcasted: 0 };
      this.broadcastStatsByTask.set(taskId, stats);
    }
    stats.batchesSent += 1;
    stats.deliveriesSent += deliveries;
    stats.factsBroadcasted += factsBroadcasted;
  }

  /**
   * Broadcast a message via `session.steer` to every active DiscoverAgent
   * currently running on `taskId` (optionally excluding the sender).
   */
  broadcastToTaskAgents(
    taskId: string,
    message: string,
    options?: { excludeAgentKey?: string },
  ): number {
    const taskAgents = this.activeByTask.get(taskId);
    if (!taskAgents || taskAgents.size === 0) return 0;

    let sent = 0;
    for (const [agentKey, entry] of taskAgents) {
      if (options?.excludeAgentKey && agentKey === options.excludeAgentKey) continue;
      if (entry.stopReason || entry.finalizing || entry.controller.signal.aborted || !entry.steer) {
        continue;
      }
      sent += 1;
      void Promise.resolve(entry.steer(message)).catch(() => undefined);
    }
    this.recordBroadcastDelivery(taskId, sent, 0);
    return sent;
  }

  private markFactBroadcastOrigin(factId: string, agentKey: string): void {
    this.factOriginAgentById.set(factId, agentKey);
  }

  private clearPendingBroadcast(taskId: string): void {
    const pending = this.pendingBroadcastByTask.get(taskId);
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    for (const item of pending.items) {
      this.factOriginAgentById.delete(item.fact.id);
    }
    this.pendingBroadcastByTask.delete(taskId);
  }

  private formatBroadcastSource(fact: Fact): string {
    if (fact.path.startsWith("hint/") || fact.discoveredBy === "auto-hint") return "平台提示";
    if (fact.path.startsWith("intel/")) return "漏洞情报库";
    if (fact.path.startsWith("asset/")) return "资产更新";
    if (fact.path.startsWith("validation/")) return "平台验证";
    if (fact.path.startsWith("container/")) return "容器状态";
    if (fact.discoveredBy === "operator") return "人工补充";
    if (fact.discoveredBy === "checker") return "Checker 判定";
    if (fact.discoveredBy && fact.discoveredBy !== "platform") {
      return `Agent ${fact.discoveredBy.slice(0, 8)}`;
    }
    return fact.origin === "external" ? "外部同步" : "系统通知";
  }

  private queueFactBroadcast(fact: Fact): void {
    if (fact.path.startsWith("__")) return;
    const taskAgents = this.activeByTask.get(fact.taskId);
    if (!taskAgents || taskAgents.size === 0) return;
    if (this.areAllTaskGoalsCovered(fact.taskId) || this.isTaskHalted(fact.taskId)) return;

    let seen = this.broadcastedFactIdsByTask.get(fact.taskId);
    if (!seen) {
      seen = new Set();
      this.broadcastedFactIdsByTask.set(fact.taskId, seen);
    }
    if (seen.has(fact.id)) return;
    seen.add(fact.id);

    let pending = this.pendingBroadcastByTask.get(fact.taskId);
    if (!pending) {
      pending = { items: [] };
      this.pendingBroadcastByTask.set(fact.taskId, pending);
    }
    pending.items.push({ fact, sourceLabel: this.formatBroadcastSource(fact) });

    if (!pending.timer) {
      const debounceMs = Math.max(0, this.options.factBroadcastDebounceMs ?? 200);
      pending.timer = setTimeout(() => {
        this.flushFactBroadcast(fact.taskId);
      }, debounceMs);
      pending.timer.unref?.();
    }
  }

  private flushFactBroadcast(taskId: string): void {
    const pending = this.pendingBroadcastByTask.get(taskId);
    if (!pending) return;
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    this.pendingBroadcastByTask.delete(taskId);

    const items = pending.items;
    try {
      const taskAgents = this.activeByTask.get(taskId);
      if (
        !taskAgents ||
        taskAgents.size === 0 ||
        this.areAllTaskGoalsCovered(taskId) ||
        this.isTaskHalted(taskId)
      ) {
        return;
      }

      let deliveries = 0;
      const deliveredFactIds = new Set<string>();
      for (const [recipientKey, entry] of taskAgents) {
        if (
          entry.stopReason ||
          entry.pendingForceStopReason ||
          entry.finalizing ||
          entry.controller.signal.aborted ||
          !entry.steer
        ) {
          continue;
        }
        const visible = items.filter(({ fact }) => {
          const originAgent =
            this.factOriginAgentById.get(fact.id) ?? fact.discoveredBy ?? undefined;
          return originAgent !== recipientKey;
        });
        if (visible.length === 0) continue;

        for (const item of visible) {
          deliveredFactIds.add(item.fact.id);
        }
        deliveries += 1;
        const lines = visible.map(({ fact, sourceLabel }) => {
          const shortId = fact.id.slice(0, 8);
          const preview =
            fact.content.length > 320 ? `${fact.content.slice(0, 317)}...` : fact.content;
          return `- [${sourceLabel}] \`${shortId}\` (${fact.path}): ${preview}`;
        });
        const firstShortId = visible[0]!.fact.id.slice(0, 8);
        const message = [
          `[广播通知] 同任务并发探索新增 ${visible.length} 条事实（请结合新情报避免重复劳动或及时调整方向；若沿此新情报继续验证/利用并写出新事实，请在 record_fact 的 basedOn 中引用对应短 id，如 ["${firstShortId}"]；若为已验收 flag 或容器地址变更请立即避重/切换目标）：`,
          ...lines,
        ].join("\n");
        void Promise.resolve(entry.steer(message)).catch(() => undefined);
      }
      this.recordBroadcastDelivery(taskId, deliveries, deliveredFactIds.size);
    } finally {
      for (const item of items) {
        this.factOriginAgentById.delete(item.fact.id);
      }
    }
  }

  private notifyAllGoalsPassed(taskId: string, excludeAgentKey: string): void {
    this.stopTaskAgents(taskId, "goal_satisfied", { excludeAgentKey });
    if (this.notifiedAllGoalsPassed.has(taskId)) return;
    this.notifiedAllGoalsPassed.add(taskId);
    this.options.onAllGoalsPassed?.(taskId);
  }

  private abortSubagent(entry: ActiveSubagent, reason: TaskStopReason): void {
    this.clearWrapUpTimer(entry);
    this.clearForceStopTimer(entry);
    entry.stopReason = reason;
    entry.controller.abort(reason);
    if (entry.handle) {
      void entry.handle.abort().catch(() => undefined);
    }
  }

  private clearWrapUpTimer(entry: ActiveSubagent): void {
    if (!entry.wrapUpTimer) return;
    clearTimeout(entry.wrapUpTimer);
    entry.wrapUpTimer = undefined;
  }

  private startWrapUpGraceTimer(entry: ActiveSubagent): void {
    if (entry.wrapUpTimer || entry.stopReason) return;
    const graceMs = Math.max(0, this.options.goalWrapUpGraceMs ?? 25_000);
    entry.wrapUpTimer = setTimeout(() => {
      entry.wrapUpTimer = undefined;
      if (entry.stopReason) return;
      this.log("warn", `agent ${entry.agentKey}: 达成 Goal 后收尾超时，正在终止会话`);
      this.abortSubagent(entry, "goal_satisfied");
    }, graceMs);
  }

  private isTaskHalted(taskId: string): boolean {
    const status = this.options.graph.getTask(taskId)?.status;
    if (this.manualControlTasks.has(taskId)) {
      return status === "stopped";
    }
    return status === "stopped" || status === "completed" || status === "finished";
  }

  private markGoalPassedInFlight(taskId: string, goalId: string): boolean {
    let passed = this.passedGoalsByTask.get(taskId);
    if (!passed) {
      passed = new Set();
      this.passedGoalsByTask.set(taskId, passed);
    }
    passed.add(goalId);
    return this.areAllTaskGoalsCovered(taskId);
  }

  private areAllTaskGoalsCovered(taskId: string): boolean {
    if (this.manualControlTasks.has(taskId)) {
      return false;
    }
    const goals = this.options.graph.listGoals(taskId);
    if (goals.length === 0) return false;
    const passed = this.passedGoalsByTask.get(taskId);
    return goals.every((goal) => goal.satisfied || passed?.has(goal.id) === true);
  }

  // -------------------------------------------------------------------------
  // Reading the graph
  // -------------------------------------------------------------------------

  /** Everything the main agent needs to decide what to do next. */
  readTaskState(taskId: string) {
    const graph = this.options.graph;
    const task = graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    const goals = graph.listGoals(taskId);
    const facts = graph.listActiveFacts(taskId);
    const possibilities = graph.listPossibilities(taskId);
    const refs = graph.listRefs(taskId);
    const branches = graph.listBranches(taskId);
    return { task, goals, facts, possibilities, refs, branches };
  }

  /** Goals that are still open. */
  openGoals(taskId: string): Goal[] {
    return this.options.graph.listGoals(taskId).filter((goal) => !goal.satisfied);
  }

  /** Whether every Goal is already persisted as satisfied or marked passed in flight. */
  areTaskGoalsCovered(taskId: string): boolean {
    return this.areAllTaskGoalsCovered(taskId);
  }

  /** Assets visible to a Task (both task-owned and shared project assets). */
  readTaskAssets(taskId: string): Asset[] {
    return this.taskAssets(taskId);
  }

  /**
   * How an agent can reach its Goals' checkers, and how it can obtain the
   * target it needs.
   */
  /**
   * Wall-clock budget for one Subagent, stated in its prompt.
   *
   * Measured on b-01: 32 Subagents, 15 hard timeouts, 0 voluntary finishes.
   * The agents were never told they had a deadline, so every round burned the
   * full 15-minute ceiling and the salvage path — not the agent — produced
   * the Findings. Stating the budget and demanding an early first Fact gives
   * the agent a chance to finish, submit, and let the Goal seal stop siblings.
   */
  private effectiveAgentTimeoutMs(
    searchMode?: PossibilitySearchMode,
    maxBudgetMs?: number,
  ): number {
    const baseMs = Math.max(1_000, this.options.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS);
    const modeCapMs =
      searchMode === "bfs"
        ? Math.min(baseMs, Math.max(5 * 60_000, Math.floor(baseMs * 0.45)))
        : baseMs;
    if (maxBudgetMs !== undefined && Number.isFinite(maxBudgetMs) && maxBudgetMs > 0) {
      return Math.max(1_000, Math.min(modeCapMs, Math.floor(maxBudgetMs)));
    }
    return modeCapMs;
  }

  private budgetHint(timeoutMs = this.effectiveAgentTimeoutMs()): string {
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
    const leaseEnabled =
      this.options.leaseWindowMs !== undefined
        ? this.options.leaseWindowMs > 0
        : this.options.mercyTimeoutMs === undefined && timeoutMs >= 30_000;
    const leadLine = leaseEnabled
      ? `本轮限 ${minutes}m（基础进展租约：持续产出新 Fact 或推进有效操作会自动续期，空转停滞才会回收）；请在 ${Math.max(1, Math.round(minutes / 3))}m 内落地首条 Fact。`
      : `本轮限 ${minutes}m（到点会中断并抢救已落地 Fact）；请在 ${Math.max(1, Math.round(minutes / 3))}m 内落地首条 Fact。`;
    return [
      leadLine,
      "拿到 flag 立刻调用 `submit_result`，连续两次尝试无新证据即换方向。",
    ].join("\n");
  }

  private checkerHints(taskId: string): string | undefined {
    const hints: string[] = ["调用 `submit_result` 提交结果，checker 会独立复测并返回判定。"];

    const task = this.options.graph.getTask(taskId);
    if (task?.externalId) {
      hints.push(
        '外部平台容器由调度器统一托管：已有 `alive` 入口直接测试且**勿主动关闭容器**；仅无可用入口或失联时调 `container` 工具（`action="start"`），**勿用 shell 跑平台 CLI**。',
      );
    }

    return hints.join("\n");
  }

  /**
   * The platform tools for a Task, when it is bound to a platform.
   *
   * `container` manages the target's lifecycle; `submit_flag` hands a flag to
   * the platform only when `submit_result` does not already handle that checker.
   */
  private platformTools(taskId: string, goals: Goal[] = [], agentKey?: string): ToolDefinition[] {
    const plugins = this.options.plugins;
    if (!plugins) return [];
    const task = this.options.graph.getTask(taskId);
    if (!task?.externalId) return [];

    const project = this.options.graph.getProject(task.projectId);
    const platform = project?.settings.platform;
    if (!platform) return [];

    const provider = plugins.providers.get(platform.kind);
    const hasProgrammaticPlatformGoal = Boolean(
      provider?.checkerName &&
      goals.some(
        (goal) => goal.checkerKind === "programmatic" && goal.checkerName === provider.checkerName,
      ),
    );

    const resolveConfig = () => ({
      kind: platform.kind,
      config: {
        baseUrl: platform.baseUrl,
        token: platform.token ?? "",
        ...(platform.teamId ? { teamId: platform.teamId } : {}),
      },
    });

    const tools: ToolDefinition[] = [
      createContainerTool({
        graph: this.options.graph,
        providers: plugins.providers,
        taskId,
        resolveConfig,
        resolveExternalId: () => task.externalId ?? undefined,
        canClose: (id) => {
          const activeCount = this.activeByTask.get(id)?.size ?? 0;
          if (activeCount > 1) {
            return `当前仍有 ${activeCount} 个同任务 Subagent 正在并发运行，禁止提前关闭共享容器；任务结束或全部 Goal 满足后系统会自动回收。`;
          }
          return undefined;
        },
        canRecreate: (id) => {
          const lastAt = this.lastContainerRecreateAtByTask.get(id);
          if (lastAt !== undefined && Date.now() - lastAt < 60_000) {
            const waitSec = Math.max(1, Math.ceil((60_000 - (Date.now() - lastAt)) / 1000));
            return `容器刚刚已重建过，请等待 ${waitSec}s 冷却后再尝试 recreate，避免并发重复重启。`;
          }
          const latestTask = this.options.graph.getTask(id);
          const recreateCount = latestTask?.meta?.containerRecreateCount ?? 0;
          const maxRecreates = 3;
          if (recreateCount >= maxRecreates) {
            return `本任务容器 recreate 重建次数已达上限 (${recreateCount}/${maxRecreates})，禁止继续重建；请基于当前入口或既有事实推进/收敛。`;
          }
          const lastSeq = latestTask?.meta?.lastRecreateFactSeq;
          if (recreateCount >= 2 && typeof lastSeq === "number") {
            const factsSince = this.options.graph
              .listActiveFacts(id)
              .filter((f) => f.seq > lastSeq && f.origin !== "external");
            const hasPositiveProgress = factsSince.some((f) => {
              const p = f.path.trim().toLowerCase();
              return (
                !p.startsWith("negative/") &&
                !p.startsWith("blocked/") &&
                !p.startsWith("infra/") &&
                !p.startsWith("state/") &&
                !p.startsWith("meta/")
              );
            });
            if (!hasPositiveProgress) {
              return `连续 ${recreateCount} 次 recreate 后仍未恢复有效服务或取得新进展，继续重建已无法解决故障，禁止再次 recreate；请转向离线分析或上报阻塞结论。`;
            }
          }
          return undefined;
        },
        shouldShortCircuitClose: (id) => {
          if (this.areAllTaskGoalsCovered(id)) {
            return "全部 Goal 已达成，主控正在自动回收容器资源，无需重复关闭；请立即停止探测并直接输出最终 JSON 总结。";
          }
          if (this.isTaskHalted(id)) {
            return "当前任务已暂停或停止，主控正在回收容器资源；请立即停止探测并输出当前已确认事实的 JSON 总结。";
          }
          return undefined;
        },
        onRecreated: (id) => {
          this.lastContainerRecreateAtByTask.set(id, Date.now());
          const latestTask = this.options.graph.getTask(id);
          const nextCount = (latestTask?.meta?.containerRecreateCount ?? 0) + 1;
          const maxSeq = this.options.graph
            .listFacts(id)
            .reduce((acc, f) => (f.seq > acc ? f.seq : acc), 0);
          if (latestTask) {
            this.options.graph.updateTaskMeta(id, {
              containerRecreateCount: nextCount,
              lastRecreateFactSeq: maxSeq,
            });
          }
          this.log("info", `task ${id} 已通过 recreate 关闭并重建靶场容器 (${nextCount}/3)`);
        },
        recordAddresses: (id, addresses) => {
          const targetTask = this.options.graph.getTask(id);
          if (!targetTask) return;
          recordContainerAddresses(this.options.graph, this.options.repos, targetTask, addresses, {
            workspaces: this.options.workspaces,
            recordResetFact: true,
            ...(agentKey
              ? { onFact: (fact) => this.markFactBroadcastOrigin(fact.id, agentKey) }
              : {}),
          });
        },
        onClosed: (id) => {
          this.log("info", `task ${id} 容器已关闭`);
        },
        onPlatformRunFinished: (id, message) => {
          tripTargetCircuitBreaker({
            graph: this.options.graph,
            taskId: id,
            reason: message,
            kind: "platform_finished",
            log: this.log,
          });
          this.stopTaskAgents(id, "target_unavailable");
        },
        // The hint gate needs the run history to tell "barely started" from
        // "stuck". Without it the gate fails closed — safe, but it would
        // never open.
        repos: this.options.repos,
        // `hintsDisabled` is the operator's "measure the agent unaided"
        // switch; a `hintPolicy` override takes precedence when both are set.
        ...((this.options.hintPolicy ?? this.options.hintsDisabled)
          ? {
              hintPolicy: {
                ...(this.options.hintsDisabled ? { disabled: true } : {}),
                ...this.options.hintPolicy,
              },
            }
          : {}),
      }),
    ];

    // Avoid mounting redundant `submit_flag` when `submit_result` already routes
    // directly to this platform's checker (`tsec-submit`), preventing duplicate
    // validation calls and split submission caches across tools.
    if (!hasProgrammaticPlatformGoal) {
      tools.push(
        createSubmitFlagTool({
          graph: this.options.graph,
          providers: plugins.providers,
          taskId,
          resolveConfig,
          resolveExternalId: () => task.externalId ?? undefined,
          ...(agentKey
            ? { onFact: (fact) => this.markFactBroadcastOrigin(fact.id, agentKey) }
            : {}),
        }),
      );
    }

    return tools;
  }

  private activeIntelPlugins(category?: string): VulnerabilityIntelPlugin[] {
    const intel = this.options.plugins?.intel;
    if (!intel) return [];
    const nonBinaryDefault = !isBinaryCategory(category);
    return [...intel.values()].filter(
      (plugin) => plugin.isActive() && (plugin.supportsCategory?.(category) ?? nonBinaryDefault),
    );
  }

  /**
   * Prompt summaries for currently active intelligence plugins applicable to `category`,
   * shared across Planner and DiscoverAgent prompts.
   */
  activeIntelHints(category?: string): string[] {
    return this.collectIntelHints(this.activeIntelPlugins(category));
  }

  private collectIntelHints(plugins: readonly VulnerabilityIntelPlugin[]): string[] {
    return plugins
      .map((plugin) => plugin.getPromptSummary?.())
      .filter((hint): hint is string => Boolean(hint && hint.trim().length > 0));
  }

  /**
   * Kick off non-blocking port+HTTP+Nuclei discovery for a newly created/updated
   * un-fingerprinted Asset (e.g. bare IP from UI/API or container startup).
   */
  scheduleAssetEnrich(asset: Asset, taskId?: string): void {
    const resolvedTaskId = taskId ?? asset.taskId ?? undefined;
    const category = resolvedTaskId ? this.resolveTaskCategory(resolvedTaskId) : undefined;
    this.assetEnricher.scheduleForAsset(asset, {
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      ...(category ? { category } : {}),
    });
    if (resolvedTaskId) {
      this.assetIntelSync.scheduleForTask(resolvedTaskId, category);
    }
  }

  /**
   * Programmatically discover open ports / Nuclei technologies on un-fingerprinted
   * Assets and query active intel plugins (e.g. `vollection`) for components on
   * `taskId` before planning.
   */
  async syncAssetIntel(
    taskId: string,
    category?: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const resolvedCategory = category ?? this.resolveTaskCategory(taskId);
    const enrichedCount = await this.assetEnricher.enrichTaskAssets(
      taskId,
      resolvedCategory,
      signal,
    );
    const intelCount = await this.assetIntelSync.syncForTask(taskId, resolvedCategory, signal);
    return enrichedCount + intelCount;
  }

  // -------------------------------------------------------------------------
  // Dispatching
  // -------------------------------------------------------------------------

  /**
   * Dispatch a Subagent onto a Possibility.
   *
   * The Subagent explores and produces *candidates*; nothing it produces
   * touches the graph until it has been validated here.
   */
  async dispatch(options: DispatchOptions): Promise<DispatchResult> {
    const { graph, repos, workspaces, checker } = this.options;
    const agentKey = options.agentKey ?? newId("agent");
    const possibility = options.possibility;
    const provider = this.options.provider ?? "default";

    const result: DispatchResult = {
      agentKey,
      possibilityId: possibility.id,
      committed: [],
      rejected: [],
      newPossibilities: [],
      claimedGoalIds: [],
      timedOut: false,
    };

    if (this.isTaskHalted(possibility.taskId)) {
      result.error = "task halted";
      return result;
    }

    // Claim the Possibility. Losing the race means another dispatcher won.
    if (!graph.claimPossibility(possibility.id, agentKey)) {
      this.log("warn", `possibility ${possibility.id} was claimed elsewhere`);
      result.error = "already claimed";
      return result;
    }

    const entry = this.registerActiveAgent(possibility.taskId, agentKey);
    entry.possibilityId = possibility.id;
    const shouldPersistRun = Boolean(repos.tasks.get(possibility.taskId));
    let slotAcquired = false;
    // Rate-sensitive lines (spraying, broad sweeps) against one target must not
    // overlap: they share an egress address, so concurrent batches merge into
    // the target's own limiter and come back as `429` for work never evaluated.
    // Resolve the target from the source Facts' asset, not from the description
    // text, and leave the key unset when the target is unidentifiable — a
    // task-wide fallback would serialize every spray in the Task.
    const sourceFacts = repos.facts.getMany(possibility.sources ?? []);
    const exclusiveKey = resolveRateSensitiveExclusiveKey(
      possibility,
      resolvePossibilityAssetKey(
        possibility,
        new Map(sourceFacts.map((f) => [f.id, f])),
      ),
    );
    let runPersisted = false;
    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    let context: AssembledContext | undefined;
    let goals: Goal[] = [];
    let assets: PromptAsset[] = [];
    let workspace: string | undefined;
    let model: string | undefined;
    let thinkingLevel: ThinkingLevel | undefined;
    let modelRuntime: ModelRuntime | undefined;
    let runStarted = false;
    let lastText: string | undefined;
    const ownProgressEntries: ProgressEntry[] = [];
    const fallbackConfirmedFactIds = new Set<string>();
    const fallbackConfirmedPositiveFactIds = new Set<string>();
    const sourceFactIds = new Set(repos.possibilities.listSources(possibility.id));
    let toolExecutionCount = 0;
    let toolCallsSinceLastFact = 0;
    let toolCallsSinceLastPositiveFact = 0;
    let consecutiveNegativeFacts = 0;
    let consecutiveToolErrors = 0;
    let repeatedBashStreak = 0;
    let repeatedScriptStreak = 0;
    let lastBashSignature = "";
    let lastBashScriptTarget = "";
    let recordedBashInSandbox = false;
    let networkOutageHits = 0;
    const seenOpSignatures = new Set<string>();
    let distinctOpsCount = 0;
    const recordDistinctOp = (sig: string): void => {
      const normalized = sig.trim().slice(0, 180);
      if (!normalized) return;
      if (!seenOpSignatures.has(normalized)) {
        if (seenOpSignatures.size < 1024) {
          seenOpSignatures.add(normalized);
        }
        distinctOpsCount += 1;
      }
    };
    const extractBashScriptTarget = (command: string): string => {
      const match =
        /(?:^|[;&|]\s*)(?:python3?|bash|sh|node|ruby|perl)\s+(?:-[^\s]+\s+)*([^\s;&|]+\.(?:py|sh|js|rb|pl))\b/i.exec(
          command.trim(),
        );
      return match?.[1]?.toLowerCase() ?? "";
    };
    const updateBashRepeatStreak = (command: string): void => {
      const sig = command.trim().replace(/\s+/g, " ").slice(0, 160);
      if (!sig) return;
      if (sig === lastBashSignature) {
        repeatedBashStreak += 1;
      } else {
        lastBashSignature = sig;
        repeatedBashStreak = 1;
      }
      const scriptTarget = extractBashScriptTarget(command);
      if (scriptTarget && scriptTarget === lastBashScriptTarget) {
        repeatedScriptStreak += 1;
      } else {
        lastBashScriptTarget = scriptTarget;
        repeatedScriptStreak = scriptTarget ? 1 : 0;
      }
    };
    const appendCommittedFact = (fact: Fact, syncRun = true): boolean => {
      if (result.committed.some((existing) => existing.id === fact.id)) {
        return false;
      }
      result.committed.push(fact);
      entry.committedFacts = result.committed.length;
      toolCallsSinceLastFact = 0;
      consecutiveToolErrors = 0;
      repeatedBashStreak = 0;
      if (fact.path.startsWith("negative/")) {
        consecutiveNegativeFacts += 1;
      } else if (isPositiveExplorationFact(fact)) {
        toolCallsSinceLastPositiveFact = 0;
        consecutiveNegativeFacts = 0;
        repeatedScriptStreak = 0;
      }
      if (syncRun && runPersisted) {
        repos.agentRuns.update(agentKey, {
          factIds: result.committed.map((f) => f.id),
        });
        emitAgentUpdate();
      }
      return true;
    };
    // Verdicts the Subagent collected through `submit_result`. The tool
    // itself writes nothing; the orchestrator commits them when the run
    // completes or is interrupted after collecting progress.
    const pendingJudgments: PendingJudgment[] = [];

    const emitAgentUpdate = (): void => {
      if (!shouldPersistRun) return;
      const latest = repos.agentRuns.get(agentKey);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    try {
      if (
        entry.stopReason ||
        entry.controller.signal.aborted ||
        this.isTaskHalted(possibility.taskId)
      ) {
        entry.stopReason = this.inferAbortReason(entry);
        graph.releasePossibility(possibility.id);
        const errMsg = this.stopReasonError(entry.stopReason);
        if (errMsg) result.error = errMsg;
        return result;
      }

      try {
        await this.limiter.acquire(
          possibility.taskId,
          provider,
          entry.controller.signal,
          options.taskLimitOverride,
          exclusiveKey,
        );
        slotAcquired = true;
      } catch (error) {
        graph.releasePossibility(possibility.id);
        if (entry.stopReason || entry.controller.signal.aborted) {
          const reason = this.inferAbortReason(entry);
          result.stopReason = reason;
          const errMsg = this.stopReasonError(reason, entry);
          if (errMsg) result.error = errMsg;
          return result;
        }
        throw error;
      }

      if (
        entry.stopReason ||
        entry.controller.signal.aborted ||
        this.isTaskHalted(possibility.taskId)
      ) {
        const reason = this.inferAbortReason(entry);
        result.stopReason = reason;
        graph.releasePossibility(possibility.id);
        const errMsg = this.stopReasonError(reason, entry);
        if (errMsg) result.error = errMsg;
        return result;
      }

      const searchMode = resolvePossibilitySearchMode(
        {
          path: possibility.path,
          description: possibility.description,
          ...(possibility.costProfile ? { costProfile: possibility.costProfile } : {}),
        },
        this.taskCategory(possibility.taskId),
      );
      model = options.agentModel || this.options.agentModel;
      thinkingLevel = resolveRoleThinkingLevel(
        options.thinkingLevel || this.options.thinkingLevel,
        "subagent",
        {
          ...(options.round !== undefined ? { round: options.round } : {}),
          searchMode,
        },
      );
      const creatorAgent =
        possibility.creator &&
        possibility.creator !== "main-agent" &&
        possibility.creator !== "operator"
          ? repos.agentRuns.get(possibility.creator)
          : undefined;
      const plannerAgent = options.plannerAgentId
        ? repos.agentRuns.get(options.plannerAgentId)
        : undefined;
      const parentAgentId = creatorAgent?.id ?? plannerAgent?.id ?? null;

      if (shouldPersistRun) {
        repos.agentRuns.create({
          id: agentKey,
          taskId: possibility.taskId,
          kind: "subagent",
          parentAgentId,
          possibilityId: possibility.id,
          possibilityDescription: possibility.description,
          possibilityPath: possibility.path,
          derivedFromCreator: possibility.creator,
          round: options.round ?? null,
          model: model ?? null,
          status: "running",
          startedAt: now(),
          finishedAt: null,
          error: null,
          factIds: [],
          spawnedPossibilityIds: [],
          claimedGoalIds: [],
          messages: [],
        });
        runPersisted = true;
        emitAgentUpdate();
      }

      const resumeCheckpoint = this.resolveResumableSession(possibility.taskId, possibility);
      const sessionDir =
        typeof workspaces.ensureSessionDir === "function"
          ? workspaces.ensureSessionDir(possibility.taskId)
          : undefined;
      const sessionFile =
        typeof workspaces.agentSessionFile === "function"
          ? workspaces.agentSessionFile(possibility.taskId, agentKey)
          : undefined;
      let isResumingSession = false;
      if (resumeCheckpoint && sessionFile) {
        workspace = resumeCheckpoint.workspace || workspaces.ensureAgentWorkspace(possibility.taskId, agentKey);
        try {
          copyFileSync(resumeCheckpoint.sessionFile, sessionFile);
          isResumingSession = true;
        } catch {
          isResumingSession = false;
        }
      } else {
        workspace = workspaces.ensureAgentWorkspace(possibility.taskId, agentKey);
      }
      // The progress log lives at the Task root, beside `workspace/`
      // and `artifacts/` (spec §3.4).
      const progressDir = workspaces.taskRoot(possibility.taskId);
      const sharedArtifactsDir = workspaces.artifacts(possibility.taskId);
      const progress = new ProgressLog(progressDir);
      const recordAutoProgress = (entryItem: ProgressEntry): void => {
        const lastEntry = ownProgressEntries[ownProgressEntries.length - 1];
        if (isSameProgressEntry(lastEntry, entryItem)) {
          return;
        }
        ownProgressEntries.push(entryItem);
        try {
          progress.append({
            ...entryItem,
            phase: `${entryItem.phase} (${agentKey})`,
          });
        } catch {
          // Best-effort log update; do not interrupt fact/verdict persistence.
        }
      };
      const taskRecord = graph.getTask(possibility.taskId);

      // Build scoped context and durable guardrails before launching session.
      const taskFactsForScope = graph.listActiveFacts(possibility.taskId);
      const pinnedFactIds = [
        ...taskFactsForScope
          .filter((fact) => fact.path.startsWith("validation/") || fact.path.startsWith("manual/"))
          .map((f) => f.id),
        ...taskFactsForScope
          .filter(
            (fact) =>
              fact.path.startsWith("container/") ||
              (taskRecord?.externalId ? fact.path === `recon/${taskRecord.externalId}` : false),
          )
          .slice(-3)
          .map((f) => f.id),
      ];
      context = assembleContext({
        repos,
        taskId: possibility.taskId,
        possibility,
        agentKey,
        ...(pinnedFactIds.length > 0 ? { includeFactIds: pinnedFactIds } : {}),
      });
      goals = this.openGoals(possibility.taskId);
      assets = this.taskAssets(possibility.taskId);
      const category = this.taskCategory(possibility.taskId);
      const containerScope = taskRecord ? extractTaskContainerScope(taskRecord, assets) : undefined;
      const operationRecorder = new EdgeOperationRecorder({
        resolveAssetAddresses: () => {
          const latestTask = graph.getTask(possibility.taskId) ?? taskRecord;
          if (!latestTask) return [];
          const scopeNow = extractTaskContainerScope(latestTask, this.taskAssets(latestTask.id));
          return scopeNow.entrypoints;
        },
        resolveContainerEpoch: () =>
          (graph.getTask(possibility.taskId) ?? taskRecord)?.meta?.containerEpoch,
      });
      entry.operationRecorder = operationRecorder;
      const validateFact = taskRecord
        ? (candidate: { content: string; path: string; asset?: string | null }) =>
            detectCrossContainerViolation({
              task: taskRecord,
              assets: this.taskAssets(taskRecord.id),
              reference: candidate.asset ?? null,
              content: candidate.content,
            })?.reason ?? null
        : undefined;

      modelRuntime = this.options.getModelRuntime
        ? await this.options.getModelRuntime()
        : undefined;
      const webAccessEnabled = this.options.webAccessEnabled !== false;
      const toolReferenceBlock = resolveToolReferenceBlock({
        ...(this.options.toolsDir ? { toolsDir: this.options.toolsDir } : {}),
        ...(this.options.toolsFile ? { toolsFile: this.options.toolsFile } : {}),
        onWarn: (message) => this.log("warn", `[tools] ${message}`),
      });
      const intelPlugins = this.activeIntelPlugins(category);
      const taskOriginFact = taskFactsForScope.find((fact) => fact.path === "__origin__");
      const skillSelection = selectOnDemandSkills({
        ...(category ? { category } : {}),
        possibility,
        facts: taskFactsForScope,
        scopedFacts: [...context.scope, ...context.delta],
        assets,
        ...(taskOriginFact ? { taskOrigin: taskOriginFact.content } : {}),
        intelPlugins,
        ...(this.options.repoRoot ? { repoRoot: this.options.repoRoot } : {}),
      });
      const additionalSkillPaths = skillSelection.additionalSkillPaths;
      const extraReadOnlyPaths = skillSelection.extraReadOnlyPaths;
      const intelHints = this.collectIntelHints(intelPlugins);
      const agentWorkspace = workspace;
      const intelTools = intelPlugins
        .map((plugin) =>
          plugin.createAgentTool?.({ taskId: possibility.taskId, workspace: agentWorkspace }),
        )
        .filter((tool): tool is ToolDefinition => Boolean(tool));

      const systemPrompt = buildDiscoverySystemPrompt({
        taskId: possibility.taskId,
        ...(containerScope?.entrypoints.length
          ? { containerEntrypoints: containerScope.entrypoints }
          : {}),
        sharedArtifactsDir,
        ...(toolReferenceBlock
          ? toolReferenceBlock.kind === "index"
            ? { toolReferenceIndex: toolReferenceBlock.text }
            : { toolReference: toolReferenceBlock.text }
          : {}),
        ...(intelHints.length > 0 ? { intelHints } : {}),
        webAccessEnabled,
      });
      const fullModeTimeoutMs = this.effectiveAgentTimeoutMs(searchMode);
      const agentTimeoutMs = this.effectiveAgentTimeoutMs(searchMode, options.maxBudgetMs);
      const budgetTailClamped = agentTimeoutMs < fullModeTimeoutMs;
      const deadlineMs = Date.now() + agentTimeoutMs;
      const pendingBashCommandsByCallId = new Map<string, string>();
      const pendingReadPathsByCallId = new Map<string, string>();
      let lastCompletedBashCommand: string | undefined;
      const primaryTargetHint = containerScope?.entrypoints[0];
      const sandboxOptions = await this.resolveTaskSandboxOptions({
        taskId: possibility.taskId,
        cwd: workspace,
        taskRoot: progressDir,
        sharedArtifactsDir,
        extraReadOnlyPaths,
        deadlineMs,
        searchMode,
        ...(primaryTargetHint ? { targetHostHint: primaryTargetHint } : {}),
        onBashActivity: (event) => {
          if (event.phase === "start") {
            const nowMs = Date.now();
            entry.activeBash = {
              command: summarizeBashCommand(event.command),
              startedAtMs: nowMs,
            };
            entry.lastToolName = "bash";
            entry.lastToolAtMs = nowMs;
          } else if (event.phase === "heartbeat") {
            if (!entry.stopReason && !entry.controller.signal.aborted && !entry.finalizing) {
              graph.touchPossibility(possibility.id);
            }
          } else if (event.phase === "end") {
            entry.activeBash = undefined;
            entry.lastToolAtMs = Date.now();
            recordedBashInSandbox = true;
            lastCompletedBashCommand = event.command;
            updateBashRepeatStreak(event.command);
          }
        },
        shouldStopExploring: () =>
          Boolean(entry.stopReason) ||
          Boolean(entry.pendingForceStopReason) ||
          // A sleeping agent must not start new exploration, but its turn is allowed to finish so
          // the session ends at a clean boundary and can be resumed verbatim.
          Boolean(entry.sleepRequested) ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId) ||
          Date.now() >= deadlineMs,
        stopExploringReason: () => {
          if (this.areAllTaskGoalsCovered(possibility.taskId)) {
            return "全部 Goal 已达成，请立即停止执行新命令并直接输出最终 JSON 总结。";
          }
          if (entry.sleepRequested) {
            return "当前任务达到软预算并进入休眠，本轮不再发起新探索；请直接输出已确认事实的 JSON 总结，完整会话与工作目录将被保留供下次调度续接。";
          }
          const reason = entry.stopReason ?? entry.pendingForceStopReason;
          if (
            reason === "task_time_budget_exhausted" ||
            reason === "task_soft_cost_budget_exhausted"
          ) {
            return "当前任务已达到软预算并准备重新入列轮转，请立即停止新操作并直接输出已确认事实的 JSON 总结。";
          }
          if (reason === "task_paused") {
            return "当前任务已暂停，请立即停止执行新命令并直接输出已确认事实的 JSON 总结。";
          }
          // The round deadline outranks the generic "stopped" wording, but not an
          // explicit stop reason above.
          if (Date.now() >= deadlineMs) {
            return "本轮执行时间已到，请立即停止执行新命令并直接输出已确认事实的 JSON 总结。";
          }
          return "当前运行已停止或触发收敛中止，请立即停止执行新命令并直接输出已确认事实的 JSON 总结。";
        },
      });
      const isKnownCveLine = /^vuln\/(?:known-cve|cve-)/i.test(possibility.path.trim());
      const maxTotalToolCalls = this.options.maxTotalToolCalls ?? 0;
      const configuredVisionModel =
        this.options.resolveVisionModel?.(possibility.taskId)?.trim() ||
        this.options.visionModel?.trim() ||
        undefined;
      let agentSupportsImages = false;
      if (modelRuntime && model) {
        try {
          const resolvedAgent = resolveCliModel({ cliModel: model, modelRuntime });
          agentSupportsImages = Boolean(resolvedAgent.model?.input.includes("image"));
        } catch {
          agentSupportsImages = false;
        }
      }
      const inspectImageTools: ToolDefinition[] =
        this.options.completeVisionPrompt && (configuredVisionModel || agentSupportsImages)
          ? [
              createInspectImageTool({
                cwd: workspace,
                sandbox: sandboxOptions,
                resolveVisionModel: () => configuredVisionModel || model,
                completeVisionPrompt: this.options.completeVisionPrompt,
              }),
            ]
          : [];
      const dispatchStartedAtMs = Date.now();
      handle = await createSubagentSession({
        cwd: workspace,
        systemPrompt,
        enableWebAccess: webAccessEnabled,
        disableAmbientSkills: true,
        ...(additionalSkillPaths.length > 0 ? { additionalSkillPaths } : {}),
        sandbox: sandboxOptions,
        ...(sessionDir ? { sessionDir } : {}),
        ...(sessionFile ? { sessionFile } : {}),
        ...(isResumingSession ? { resumeSession: true, compactOnResume: true } : {}),
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        customTools: [
          createBackgroundProcessTool({
            manager: this.backgroundProcesses,
            taskId: possibility.taskId,
            cwd: workspace,
            sandbox: sandboxOptions,
            agentKey,
            possibilityId: possibility.id,
            onCompleted: (summary) =>
              this.notifyBackgroundTaskCompleted(possibility.taskId, summary),
          }),
          // Incremental fact persistence: each verified finding enters the
          // graph and SSE stream immediately instead of waiting for completion.
          createFactTool({
            graph,
            taskId: possibility.taskId,
            agentKey,
            signal: entry.controller.signal,
            captureOperations: (opts) => operationRecorder.captureForFact(opts),
            ...(validateFact ? { validateFact } : {}),
            resolveAsset: (reference, details) => {
              const currentTask = graph.getTask(possibility.taskId);
              if (!currentTask) {
                throw new Error(`task ${possibility.taskId} does not exist`);
              }
              return this.resolveAsset(currentTask, reference, details);
            },
            onRecord: (fact, meta) => {
              if (meta.created) {
                if (!entry.stopReason && !entry.controller.signal.aborted) {
                  graph.touchPossibility(possibility.id);
                }
                appendCommittedFact(fact, true);
                recordAutoProgress({
                  phase: fact.path || possibility.path || "recon",
                  goal: fact.content,
                });
                const isSubstantivePositiveFact =
                  !fact.path.startsWith("negative/") && !fact.path.startsWith("__");
                const pastHalfToolBudget =
                  maxTotalToolCalls > 0 &&
                  toolExecutionCount >= Math.max(1, Math.floor(maxTotalToolCalls * 0.5));
                const pastHalfTimeBudget =
                  Date.now() - dispatchStartedAtMs >= Math.floor(agentTimeoutMs * 0.5);
                const crossedFromReconToExploit =
                  possibility.path.startsWith("recon") &&
                  /^(cred|vuln|exploit|pivot|rce|lfi|ssrf|sqli)\b/i.test(fact.path) &&
                  toolExecutionCount >= 12;
                if (
                  isSubstantivePositiveFact &&
                  (pastHalfToolBudget || pastHalfTimeBudget || crossedFromReconToExploit)
                ) {
                  const shortId = fact.id.slice(0, 8);
                  return `[阶段交棒建议] 当前会话已消耗较多轮次/预算且已锁定关键突破 Fact [${shortId}]。若无法在 3~5 步内直接拿到最终 flag，建议立即在末尾 JSON 输出基于 [${shortId}] 的后续 possibilities 并收工交棒，由全新零历史上下文的 Subagent 接力深挖。`;
                }
              } else if (!fact.path.startsWith("__") && !sourceFactIds.has(fact.id)) {
                fallbackConfirmedFactIds.add(fact.id);
                if (isPositiveExplorationFact(fact)) {
                  fallbackConfirmedPositiveFactIds.add(fact.id);
                }
              }
              return undefined;
            },
          }),
          createAssetUpdateTool({
            graph,
            taskId: possibility.taskId,
            agentKey,
            signal: entry.controller.signal,
            resolveAsset: (reference, details) => {
              const currentTask = graph.getTask(possibility.taskId);
              if (!currentTask) {
                throw new Error(`task ${possibility.taskId} does not exist`);
              }
              return this.resolveAsset(currentTask, reference, details);
            },
            ...(validateFact
              ? {
                  validateAsset: (reference, summaryText) =>
                    validateFact({
                      content: summaryText || reference,
                      path: "asset/update",
                      asset: reference,
                    }),
                }
              : {}),
            enrichAsset: async (assetId, enrichSignal) => {
              await this.assetEnricher.enrichSingleAsset(assetId, {
                taskId: possibility.taskId,
                ...(this.resolveTaskCategory(possibility.taskId)
                  ? { category: this.resolveTaskCategory(possibility.taskId) }
                  : {}),
                ...(enrichSignal ? { signal: enrichSignal } : {}),
              });
            },
            syncAssetIntel: (assetId, syncSignal) =>
              this.assetIntelSync.syncForAsset(
                possibility.taskId,
                assetId,
                this.resolveTaskCategory(possibility.taskId),
                syncSignal,
              ),
            onFactRecorded: (fact, created) => {
              if (created) {
                if (!entry.stopReason && !entry.controller.signal.aborted) {
                  graph.touchPossibility(possibility.id);
                }
                appendCommittedFact(fact, true);
                recordAutoProgress({
                  phase: fact.path || "asset",
                  goal: fact.content,
                });
              } else if (!fact.path.startsWith("__") && !sourceFactIds.has(fact.id)) {
                fallbackConfirmedFactIds.add(fact.id);
                if (isPositiveExplorationFact(fact)) {
                  fallbackConfirmedPositiveFactIds.add(fact.id);
                }
              }
            },
            onBroadcastFlush: () => {
              this.flushFactBroadcast(possibility.taskId);
            },
          }),
          // The result tool lets the Subagent ask for a verdict mid-run.
          createSubmitResultTool({
            checker,
            goals,
            signal: entry.controller.signal,
            onVerdict: (verdict) => {
              const entryVerdict: PendingJudgment = { ...verdict };
              pendingJudgments.push(entryVerdict);
              if (!entry.stopReason && !entry.controller.signal.aborted) {
                graph.touchPossibility(possibility.id);
              }
              if (verdict.passed || verdict.accepted) {
                recordAutoProgress({
                  phase: `${verdict.passed ? "done" : "flag"}/${possibility.path || "goal"}`,
                  goal: verdict.reason || `Goal ${verdict.goalId} 验证通过`,
                });
              }
              if (!verdict.passed) {
                if (verdict.accepted) {
                  const evidenceFactIds = this.selectEvidenceFactIds(
                    result.committed,
                    possibility,
                    verdict.result,
                  );
                  entryVerdict.commitPromise = checker
                    .commitVerdict({
                      taskId: possibility.taskId,
                      goalId: verdict.goalId,
                      passed: false,
                      accepted: true,
                      reason: verdict.reason,
                      ...(verdict.factContent ? { factContent: verdict.factContent } : {}),
                      possibilityId: possibility.id,
                      evidenceFactIds,
                      checkedBy: agentKey,
                    })
                    .then((outcome) => {
                      entryVerdict.committed = true;
                      this.log(
                        "info",
                        `goal ${verdict.goalId} 阶段成果已实时记录（Goal 尚未全部满足）: ${outcome.reason}`,
                      );
                      if (outcome.fact && !outcome.reusedExisting) {
                        this.markFactBroadcastOrigin(outcome.fact.id, agentKey);
                        this.queueFactBroadcast(outcome.fact);
                      }
                    })
                    .catch((err) => {
                      this.log(
                        "warn",
                        `goal ${verdict.goalId} 阶段成果实时记录失败，将在结束时重试: ${
                          err instanceof Error ? err.message : String(err)
                        }`,
                      );
                    });
                }
                return;
              }
              const allPassed = this.markGoalPassedInFlight(possibility.taskId, verdict.goalId);
              if (!allPassed) return;
              this.log(
                "info",
                `agent ${agentKey}: task ${possibility.taskId} 的全部 Goal 已通过验证，正在停止同任务其余 Subagent 并触发资源回收`,
              );
              this.notifyAllGoalsPassed(possibility.taskId, agentKey);
              this.startWrapUpGraceTimer(entry);
            },
            shouldStopAfterPass: () => this.areAllTaskGoalsCovered(possibility.taskId),
          }),
          // Platform capabilities, as tools. The agent must never reach for
          // a shell command to talk to the platform — an earlier version
          // told it to run `suisei tsec start`, which does not exist on the
          // agent's PATH, and the agent went off reading the framework's
          // own source and database to find it.
          ...this.platformTools(possibility.taskId, goals, agentKey),
          ...intelTools,
          ...inspectImageTools,
        ],
      });
      entry.handle = handle;
      const session = handle.session as unknown as
        | { steer?: (text: string) => Promise<unknown> }
        | undefined;
      if (typeof session?.steer === "function") {
        const steerFn = session.steer;
        entry.steer = (text: string) => steerFn.call(session, text);
      }

      const validationFacts = graph
        .listFacts(possibility.taskId)
        .filter((fact) => fact.path.startsWith("validation/"));
      const activeBackgroundProcesses = this.listBackgroundTasks(possibility.taskId)
        .filter(
          (proc) =>
            // Interrupted jobs must survive this filter: they are the ones a
            // resumed agent has to pick up, and they are neither alive nor
            // completed/failed.
            proc.interrupted ||
            proc.alive ||
            proc.status === "completed" ||
            proc.status === "failed",
        )
        .slice(0, 10);
      if (sandboxOptions.docker?.ensureContainer) {
        try {
          await sandboxOptions.docker.ensureContainer();
        } catch {
          // Non-fatal: bash tool will retry/report container setup error if needed.
        }
      }
      const callbackEndpoint = sandboxOptions.docker
        ? this.options.dockerSandbox?.getTaskCallbackEndpoint(possibility.taskId)
        : undefined;
      const callbackHost = !callbackEndpoint ? sandboxOptions.callbackHost : undefined;
      const callbackCandidates =
        !callbackEndpoint && callbackHost ? (sandboxOptions.callbackCandidates ?? []) : [];
      const assetsById = new Map(assets.map((a) => [a.id, a]));
      const factsById = new Map(taskFactsForScope.map((f) => [f.id, f]));
      const siblingPossibilities = graph
        .listPossibilities(possibility.taskId)
        .filter(
          (p) =>
            p.id !== possibility.id &&
            !p.toFactId &&
            !p.toGoalId &&
            !p.supersededAt &&
            !p.dormantAt,
        )
        .map((p) => {
          const sources = repos.possibilities.listSources(p.id);
          const keys = extractTargetInstanceKeys({ ...p, sources }, factsById);
          let targetLabel: string | undefined;
          for (const key of keys) {
            if (key.startsWith("endpoint:")) {
              targetLabel = key.slice("endpoint:".length);
              break;
            }
            if (key.startsWith("asset:")) {
              const assetObj = assetsById.get(key.slice("asset:".length));
              if (assetObj) {
                targetLabel = assetObj.name;
                break;
              }
            }
            if (!targetLabel && key.startsWith("host:")) {
              targetLabel = key.slice("host:".length);
            }
          }
          return {
            id: p.id,
            path: p.path,
            ...(targetLabel ? { targetLabel } : {}),
            status: (p.owner ? "running" : "queued") as "running" | "queued",
          };
        });
      const prompt = buildDiscoveryPrompt({
        possibility,
        taskId: possibility.taskId,
        context,
        goals,
        assets,
        workspace,
        sharedArtifactsDir,
        progressLogPath: progress.path,
        checkerHints: this.checkerHints(possibility.taskId),
        ...(category ? { category } : {}),
        searchMode,
        budgetHint: this.budgetHint(agentTimeoutMs),
        ...(taskRecord?.externalId ? { externalId: taskRecord.externalId } : {}),
        ...(containerScope?.entrypoints.length
          ? { containerEntrypoints: containerScope.entrypoints }
          : {}),
        ...(taskRecord?.meta?.containerEpoch !== undefined
          ? { containerEpoch: taskRecord.meta.containerEpoch }
          : {}),
        ...(handle.supportsImages !== undefined ? { supportsImages: handle.supportsImages } : {}),
        ...(inspectImageTools.length > 0 ? { hasInspectImageTool: true } : {}),
        ...(validationFacts.length > 0 ? { validationFacts } : {}),
        ...(intelHints.length > 0 ? { intelHints } : {}),
        ...(siblingPossibilities.length > 0 ? { siblingPossibilities } : {}),
        ...(activeBackgroundProcesses.length > 0 ? { activeBackgroundProcesses } : {}),
        ...(callbackEndpoint ? { callbackEndpoint } : {}),
        ...(callbackHost ? { callbackHost } : {}),
        ...(callbackCandidates.length > 1 ? { callbackCandidates } : {}),
        ...(skillSelection.recommendedSkills.length > 0
          ? { recommendedSkills: skillSelection.recommendedSkills }
          : {}),
      });

      if (
        entry.stopReason ||
        entry.controller.signal.aborted ||
        this.isTaskHalted(possibility.taskId)
      ) {
        return await this.finalizeInterruptedRun({
          reason: this.inferAbortReason(entry),
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      if (shouldPersistRun) {
        untrack = trackSessionTranscript(
          handle,
          (messages, tokenUsage) => {
            repos.agentRuns.update(agentKey, { messages, tokenUsage });
            emitAgentUpdate();
          },
          model,
        );
      }

      // Run with timeout and cancellation support. On interruption without a
      // passed verdict, summarize verified intermediate findings if any.
      //
      // `throwOnSessionError` is on: a turn whose final assistant message
      // carries `stopReason === "error"` resolved normally but produced no
      // answer. Without this the run falls through to the success path and is
      // recorded `completed` with zero tokens — a hard failure wearing a
      // success label, and the Possibility is left claimed.
      //
      // A provider fault that never reaches Pi's status-code retry (truncated
      // SSE stream, dropped socket) is resumed on the same session instead of
      // failing the run: the transcript survives, only the in-flight reply was
      // lost, and the remaining exploration is usually far more valuable than
      // a clean restart.
      const runLeaseStartedAtMs = Date.now();
      runStarted = true;
      let turnDeadline = runLeaseStartedAtMs + agentTimeoutMs;
      let mercyTimeoutUsed = false;
      let leaseRenewalCount = 0;
      const leaseWatermark = {
        factsCount: result.committed.length + fallbackConfirmedFactIds.size,
        positiveFactsCount:
          result.committed.filter((f) => isPositiveExplorationFact(f)).length +
          fallbackConfirmedPositiveFactIds.size,
        possibilitiesCount: result.newPossibilities.length,
        judgmentsCount: pendingJudgments.length,
        distinctOpsCount,
        activeBashStartedAtMs: entry.activeBash?.startedAtMs as number | undefined,
      };
      const transientRetries = Math.max(0, this.options.transientRetries ?? 3);
      const maxLengthResumes = 2;
      let transientAttempt = 0;
      let lengthResumeAttempt = 0;
      let turnPrompt = prompt;
      if (isResumingSession && resumeCheckpoint && (handle.resumedMessageCount ?? 0) > 0) {
        const deltaFactsLines =
          context.delta.length > 0
            ? context.delta
                .map((f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`)
                .join("\n")
            : "（挂起期间图谱无新增外部事实）";
        // The resumed turn prompt replaces the freshly built discovery prompt, so the container
        // epoch warning that `buildDiscoveryPrompt` renders would be lost here. A session that slept
        // across a container restart still holds the old entrypoint, cookies and in-container
        // addresses in its history, so the current coordinates must be restated explicitly.
        const resumedEpoch = taskRecord?.meta?.containerEpoch ?? 1;
        const liveEntrypoints = containerScope?.entrypoints ?? [];
        const stoppedEntrypoints = containerScope?.stoppedEntrypoints ?? [];
        const containerShiftLines: string[] =
          resumedEpoch > 1 || stoppedEntrypoints.length > 0
            ? [
                "## 容器实例变更警示",
                `当前为第 ${resumedEpoch} 次容器实例` +
                  `${liveEntrypoints.length > 0 ? `（可用入口: ${liveEntrypoints.join(", ")}）` : ""}` +
                  `${stoppedEntrypoints.length > 0 ? `；旧入口 ${stoppedEntrypoints.join(", ")} 已停用` : ""}。` +
                  "你的对话历史是在旧实例上产生的，其中的动态地址、已登录 Cookie/Session/Token、临时上传物与容器内路径可能全部失效。恢复工作前**先按上述当前入口复验一次基线**，确认仍然有效再沿用；镜像固有逻辑与已证伪方向不因重启改变，不要重复测试已排除方向。",
              ]
            : [];
        turnPrompt = [
          "【软上限/中断恢复原会话 (Session Resume)】",
          `此前执行因「${resumeCheckpoint.prevRun.error ?? "软预算轮转"}」暂挂让出调度队列，现已原地恢复你的完整 Pi 对话历史（保留 ${handle.resumedMessageCount} 条历史记录）及原工作目录 \`${workspace}\`（所有临时脚本、PoC 与中间件均保留）。`,
          ...containerShiftLines,
          "## 挂起期间新增图谱上下文 (Delta)",
          deltaFactsLines,
          "## 本轮进展租约节奏",
          this.budgetHint(agentTimeoutMs),
          "请直接从上次中断点继续下一步验证或利用，无需从零重头扫描；确认 flag 后立即调用 `submit_result`。",
        ].join("\n\n");
        this.log(
          "info",
          `agent ${agentKey}: 从会话 ${resumeCheckpoint.prevRun.id} 恢复 Pi Session 继续执行（历史消息 ${handle.resumedMessageCount} 条，复用工作目录 ${workspace}）`,
        );
      }
      let steeredForFact = false;
      let steeredForLoop = false;
      let steeredForRepeatedFailure = false;
      let steeredForConvergence = false;
      let steeredForCapConvergence = false;
      const maxToolCallsWithoutFact = this.options.maxToolCallsWithoutFact ?? 0;
      const maxTotalTokens = this.options.maxTotalTokens ?? 0;
      const maybeSteerRepeatedFailure = (): void => {
        if (
          steeredForRepeatedFailure ||
          entry.stopReason ||
          entry.controller.signal.aborted ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId)
        ) {
          return;
        }
        const steerFn = (handle?.session as { steer?: (text: string) => Promise<void> } | undefined)
          ?.steer;
        if (typeof steerFn !== "function") return;
        steeredForRepeatedFailure = true;
        void Promise.resolve(
          steerFn.call(
            handle!.session,
            "纠偏提醒：检测到连续多次工具报错或重复执行相似命令。请立即停止盲目重试同一命令：1）先核查报错根因、脚本语法或网络连通性；2）若当前接口/参数/假设已连续证伪，立即调用 `record_fact` 记录负结论边界并切换方向或收敛结题。",
          ),
        ).catch(() => undefined);
      };
      const maybeSteerFactReminder = (): void => {
        if (
          steeredForFact ||
          result.committed.length > 0 ||
          Date.now() - dispatchStartedAtMs < Math.floor(agentTimeoutMs / 2) ||
          entry.stopReason ||
          entry.controller.signal.aborted ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId)
        ) {
          return;
        }
        const steerFn = (handle?.session as { steer?: (text: string) => Promise<void> } | undefined)
          ?.steer;
        if (typeof steerFn !== "function") return;
        steeredForFact = true;
        const reminderText =
          searchMode === "bfs"
            ? "BFS 阶段提醒：已过半程时间预算。请停止单点深挖，立即整理目前已探测到的特征与已排除方向，调用 `record_fact` 按 `surface/<功能>/<假设>` 落库收束，便于调度器派生 DFS。"
            : "阶段提醒：你已推进多步操作但尚未沉淀 Fact。请立即把目前已验证确认的客观发现（开放端口、有效路由、凭据、版本或已排除方向）调用 `record_fact` 实时记录，避免后续超时造成中间结果丢失。";
        void Promise.resolve(steerFn.call(handle!.session, reminderText)).catch(() => undefined);
      };
      const maybeSteerLoopReminder = (): void => {
        if (
          steeredForLoop ||
          entry.stopReason ||
          entry.controller.signal.aborted ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId)
        ) {
          return;
        }
        const steerFn = (handle?.session as { steer?: (text: string) => Promise<void> } | undefined)
          ?.steer;
        if (typeof steerFn !== "function") return;
        steeredForLoop = true;
        void Promise.resolve(
          steerFn.call(
            handle!.session,
            "收敛提醒：你已连续多步操作未产出新的已验证 Fact，继续试错即将触发系统强制回收并作废本次进展。请立即先调用 `record_fact` 写入已确认事实或已排除负边界（注意切勿把超时/断连计为密码错误），再决定切换思路或收敛结题。",
          ),
        ).catch(() => undefined);
      };
      const maybeSteerConvergence = (isCapWarning = false): void => {
        const alreadySent = isCapWarning ? steeredForCapConvergence : steeredForConvergence;
        if (
          alreadySent ||
          entry.stopReason ||
          entry.controller.signal.aborted ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId)
        ) {
          return;
        }
        const steerFn = (handle?.session as { steer?: (text: string) => Promise<void> } | undefined)
          ?.steer;
        if (typeof steerFn !== "function") return;
        if (isCapWarning) {
          steeredForCapConvergence = true;
        } else {
          steeredForConvergence = true;
        }
        const message = isCapWarning
          ? "硬上限预警：当前工具调用或 Token 消耗已接近单 Subagent 硬上限，再继续发散将被强行中止。请立即停止新试错，马上调用 `record_fact` 写入全部已确认事实与已排除边界，并输出最终 JSON 收工。"
          : "轮次收敛提醒：当前已执行较多轮工具调用，上下文已显著膨胀。除非即将完成 Goal 验证，否则请立即停止发散试错，调用 `record_fact` 写明已确认事实与已排除边界后直接输出最终 JSON 收工。";
        void Promise.resolve(steerFn.call(handle!.session, message)).catch(() => undefined);
      };
      const triggerBudgetForceStop = (detail: string): void => {
        entry.stopDetail = detail;
        this.requestEntryForceStop(entry, "turn_budget_exhausted", (finalReason) =>
          this.abortSubagent(entry, finalReason),
        );
      };
      const checkSubagentBudget = (): void => {
        if (
          entry.stopReason ||
          entry.pendingForceStopReason ||
          entry.controller.signal.aborted ||
          this.areAllTaskGoalsCovered(possibility.taskId) ||
          this.isTaskHalted(possibility.taskId)
        ) {
          return;
        }
        const totalTokens = computeSessionTotalTokens(handle?.session.messages ?? []);
        const nearToolCap =
          maxTotalToolCalls > 0 &&
          toolExecutionCount >= Math.max(1, Math.floor(maxTotalToolCalls * 0.75));
        const nearTokenCap = maxTotalTokens > 0 && totalTokens >= Math.floor(maxTotalTokens * 0.75);
        if (nearToolCap || nearTokenCap) {
          maybeSteerConvergence(true);
        } else if (
          maxTotalToolCalls > 0 &&
          toolExecutionCount >= 25 &&
          toolCallsSinceLastFact >= 10
        ) {
          maybeSteerConvergence(false);
        }
        if (maxToolCallsWithoutFact > 0 && toolCallsSinceLastFact >= maxToolCallsWithoutFact) {
          this.log(
            "warn",
            `agent ${agentKey}: 连续 ${toolCallsSinceLastFact} 次工具调用未产出新 Fact，触发收敛回收`,
          );
          triggerBudgetForceStop("被收敛回收：连续多步未产出新 Fact");
          return;
        }
        if (
          maxToolCallsWithoutFact > 0 &&
          consecutiveNegativeFacts >= 4 &&
          toolCallsSinceLastPositiveFact >= Math.max(12, maxToolCallsWithoutFact)
        ) {
          this.log(
            "warn",
            `agent ${agentKey}: 连续 ${consecutiveNegativeFacts} 条负结论且 ${toolCallsSinceLastPositiveFact} 次调用无正向突破，触发收敛回收`,
          );
          triggerBudgetForceStop("被收敛回收：连续多次负结论且无正向突破");
          return;
        }
        if (maxTotalToolCalls > 0 && toolExecutionCount >= maxTotalToolCalls) {
          this.log(
            "warn",
            `agent ${agentKey}: 总工具调用次数达到硬上限 (${toolExecutionCount}/${maxTotalToolCalls})，触发收敛回收`,
          );
          triggerBudgetForceStop(
            `被收敛回收：达到单 Subagent 总调用次数硬上限 (${toolExecutionCount}/${maxTotalToolCalls})`,
          );
          return;
        }
        if (maxTotalTokens > 0 && totalTokens >= maxTotalTokens) {
          this.log(
            "warn",
            `agent ${agentKey}: 累计 Token 消耗达到硬上限 (${totalTokens}/${maxTotalTokens})，触发收敛回收`,
          );
          triggerBudgetForceStop(
            `被收敛回收：达到单 Subagent 总 Token 硬上限 (${totalTokens}/${maxTotalTokens})`,
          );
        }
      };
      const steerUnsub =
        typeof handle.session.subscribe === "function"
          ? handle.session.subscribe((event) => {
              const eventType = (event as { type?: unknown }).type;
              if (eventType === "tool_execution_start") {
                const startEv = event as {
                  toolCallId?: unknown;
                  toolName?: unknown;
                  args?: { command?: unknown; path?: unknown; file_path?: unknown };
                };
                const nowMs = Date.now();
                if (typeof startEv.toolName === "string" && startEv.toolName.length > 0) {
                  entry.lastToolName = startEv.toolName;
                }
                entry.lastToolAtMs = nowMs;
                if (
                  startEv.toolName === "bash" &&
                  typeof startEv.toolCallId === "string" &&
                  typeof startEv.args?.command === "string"
                ) {
                  pendingBashCommandsByCallId.set(startEv.toolCallId, startEv.args.command);
                } else if (startEv.toolName === "read" && typeof startEv.toolCallId === "string") {
                  const readPath =
                    typeof startEv.args?.path === "string"
                      ? startEv.args.path
                      : typeof startEv.args?.file_path === "string"
                        ? startEv.args.file_path
                        : undefined;
                  if (readPath) {
                    pendingReadPathsByCallId.set(startEv.toolCallId, readPath);
                  }
                }
              } else if (eventType === "tool_execution_end") {
                toolExecutionCount += 1;
                entry.toolCalls = toolExecutionCount;
                entry.lastToolAtMs = Date.now();
                toolCallsSinceLastFact += 1;
                toolCallsSinceLastPositiveFact += 1;
                const ev = event as {
                  toolCallId?: unknown;
                  toolName?: unknown;
                  isError?: unknown;
                  args?: { command?: unknown; path?: unknown; file_path?: unknown };
                  result?: { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown }> };
                };
                const isErr = ev.isError === true || ev.result?.isError === true;
                if (ev.toolName === "read") {
                  const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
                  const startedPath = callId ? pendingReadPathsByCallId.get(callId) : undefined;
                  if (callId) pendingReadPathsByCallId.delete(callId);
                  const readPath =
                    startedPath ??
                    (typeof ev.args?.path === "string"
                      ? ev.args.path
                      : typeof ev.args?.file_path === "string"
                        ? ev.args.file_path
                        : "");
                  if (readPath && !isErr) recordDistinctOp(`read:${readPath}`);
                } else if (ev.toolName === "write" || ev.toolName === "edit") {
                  const targetPath =
                    typeof ev.args?.path === "string"
                      ? ev.args.path
                      : typeof ev.args?.file_path === "string"
                        ? ev.args.file_path
                        : "";
                  if (!isErr) {
                    distinctOpsCount += 1;
                  }
                } else if (ev.toolName === "bash") {
                  const callId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
                  const startedCmd = callId ? pendingBashCommandsByCallId.get(callId) : undefined;
                  if (callId) pendingBashCommandsByCallId.delete(callId);
                  const cmd =
                    startedCmd ??
                    (typeof ev.args?.command === "string" ? ev.args.command : undefined) ??
                    lastCompletedBashCommand;
                  lastCompletedBashCommand = undefined;
                  const outText = Array.isArray(ev.result?.content)
                    ? ev.result.content
                        .map((c) => (typeof c?.text === "string" ? c.text : ""))
                        .join("\n")
                    : "";
                  if (cmd) {
                    if (!isErr) {
                      recordDistinctOp(`bash:${cmd.replace(/\s+/g, " ")}`);
                    }
                    operationRecorder.recordExecution({
                      tool: "bash",
                      command: cmd,
                      exitCode: isErr ? 1 : 0,
                      outputText: outText,
                    });
                  }
                  if (
                    /(?:connection\s+timed\s+out|100%\s+packet\s+loss|network\s+is\s+unreachable|host\s+is\s+unreachable|no\s+route\s+to\s+host)/i.test(
                      outText,
                    )
                  ) {
                    networkOutageHits += 1;
                    if (networkOutageHits >= 2) {
                      result.hadNetworkOutage = true;
                    }
                  }
                } else if (
                  !isErr &&
                  (ev.toolName === "record_fact" ||
                    ev.toolName === "submit_result" ||
                    ev.toolName === "submit_flag" ||
                    ev.toolName === "background_process" ||
                    ev.toolName === "container")
                ) {
                  distinctOpsCount += 1;
                }
                if (isErr) {
                  consecutiveToolErrors += 1;
                } else if (ev.isError === false || ev.result?.isError === false) {
                  consecutiveToolErrors = 0;
                }
                if (recordedBashInSandbox) {
                  recordedBashInSandbox = false;
                } else if (ev.toolName === "bash" && typeof ev.args?.command === "string") {
                  updateBashRepeatStreak(ev.args.command);
                }
                if (consecutiveToolErrors >= 3 || repeatedBashStreak >= 3 || repeatedScriptStreak >= 4) {
                  maybeSteerRepeatedFailure();
                }
                if (
                  (maxToolCallsWithoutFact > 0 && toolCallsSinceLastFact >= 20) ||
                  (maxToolCallsWithoutFact > 0 &&
                    isKnownCveLine &&
                    consecutiveNegativeFacts >= 2 &&
                    toolCallsSinceLastPositiveFact >= 12) ||
                  consecutiveNegativeFacts >= 3
                ) {
                  maybeSteerLoopReminder();
                }
                checkSubagentBudget();
              } else if (eventType === "message_end") {
                checkSubagentBudget();
              }
            })
          : undefined;
      let steerTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleHalfTimeFactReminder = (): void => {
        const halfTimeoutMs = Math.floor(agentTimeoutMs / 2);
        if (
          halfTimeoutMs <= 0 ||
          steeredForFact ||
          result.committed.length > 0 ||
          entry.stopReason ||
          entry.controller.signal.aborted
        ) {
          return;
        }
        const remainingMs = halfTimeoutMs - (Date.now() - dispatchStartedAtMs);
        if (remainingMs <= 0) {
          maybeSteerFactReminder();
          return;
        }
        steerTimer = setTimeout(() => {
          scheduleHalfTimeFactReminder();
        }, remainingMs);
      };
      if (agentTimeoutMs >= 1_000) {
        scheduleHalfTimeFactReminder();
      }
      const configuredLease = options.leaseWindowMs ?? this.options.leaseWindowMs;
      const configuredMercy = options.mercyTimeoutMs ?? this.options.mercyTimeoutMs;
      // Velocity-based unlimited progress lease activates whenever explicit `leaseWindowMs`
      // is set OR for real runs (`agentTimeoutMs >= 30_000`) unless explicitly disabled (`leaseWindowMs: 0`)
      // or explicitly running in legacy single-shot mercy-only mode (`mercyTimeoutMs` without `leaseWindowMs`).
      const rawMaxLeaseRenewals = options.maxLeaseRenewals ?? this.options.maxLeaseRenewals;
      const maxLeaseRenewals =
        rawMaxLeaseRenewals === undefined
          ? DEFAULT_MAX_SUBAGENT_LEASE_RENEWALS
          : rawMaxLeaseRenewals > 0 && Number.isFinite(rawMaxLeaseRenewals)
            ? Math.floor(rawMaxLeaseRenewals)
            : 0;
      const leaseEnabled =
        configuredLease !== undefined
          ? configuredLease > 0
          : configuredMercy === undefined && agentTimeoutMs >= 30_000;

      const rawGraceMs = Math.max(
        0,
        this.options.forceStopFactGraceMs ?? DEFAULT_FORCE_STOP_FACT_GRACE_MS,
      );
      let text: string;
      try {
        for (;;) {
          try {
            text = await this.awaitPrompt(
              runPrompt(handle, turnPrompt),
              Math.max(1_000, turnDeadline - Date.now()),
              handle,
              entry,
              result,
              () => {
                if (
                  entry.stopReason ||
                  entry.pendingForceStopReason ||
                  entry.controller.signal.aborted ||
                  this.isTaskHalted(possibility.taskId) ||
                  this.areAllTaskGoalsCovered(possibility.taskId)
                ) {
                  return 0;
                }
                const hardRemainingRaw = options.resolveHardRemainingMs?.();
                const hardRemainingMs =
                  hardRemainingRaw !== undefined && Number.isFinite(hardRemainingRaw)
                    ? Math.max(0, Math.floor(hardRemainingRaw - 250))
                    : undefined;
                if (hardRemainingMs !== undefined && hardRemainingMs <= 0) {
                  return 0;
                }

                const curFacts = result.committed.length + fallbackConfirmedFactIds.size;
                const curPositiveFacts =
                  result.committed.filter((f) => isPositiveExplorationFact(f)).length +
                  fallbackConfirmedPositiveFactIds.size;
                const curPoss = result.newPossibilities.length;
                const curJudgments = pendingJudgments.length;
                const deltaFacts = curFacts - leaseWatermark.factsCount;
                const deltaPositiveFacts = curPositiveFacts - leaseWatermark.positiveFactsCount;
                const deltaPoss = curPoss - leaseWatermark.possibilitiesCount;
                const deltaJudgments = curJudgments - leaseWatermark.judgmentsCount;
                const deltaDistinctOps = distinctOpsCount - leaseWatermark.distinctOpsCount;
                const activeBashAlive =
                  entry.activeBash !== undefined &&
                  entry.activeBash.startedAtMs !== leaseWatermark.activeBashStartedAtMs;
                const inLoopSpin =
                  consecutiveToolErrors >= 3 ||
                  repeatedBashStreak >= 3 ||
                  repeatedScriptStreak >= 4;
                const hasVerifiedVelocity =
                  deltaPositiveFacts > 0 || deltaPoss > 0 || deltaJudgments > 0;
                // Renewal #1 allows active distinct ops or first facts; renewal #2+ requires
                // verified positive progress (positive Facts / Possibilities / Goal verdicts).
                const hasForwardVelocity =
                  leaseRenewalCount === 0
                    ? hasVerifiedVelocity ||
                      ((deltaDistinctOps > 0 || deltaFacts > 0) && !inLoopSpin) ||
                      activeBashAlive
                    : hasVerifiedVelocity;
                const leaseCapReached =
                  maxLeaseRenewals > 0 && leaseRenewalCount >= maxLeaseRenewals;

                if (leaseEnabled && !leaseCapReached && hasForwardVelocity && !budgetTailClamped) {
                  const baseLeaseMs =
                    configuredLease !== undefined
                      ? configuredLease
                      : Math.min(DEFAULT_SUBAGENT_LEASE_RENEWAL_MS, agentTimeoutMs);
                  let grantMs = Math.max(0, Math.floor(baseLeaseMs));
                  if (hardRemainingMs !== undefined) {
                    grantMs = Math.min(grantMs, hardRemainingMs);
                  }
                  if (grantMs > 0) {
                    leaseRenewalCount += 1;
                    leaseWatermark.factsCount = curFacts;
                    leaseWatermark.positiveFactsCount = curPositiveFacts;
                    leaseWatermark.possibilitiesCount = curPoss;
                    leaseWatermark.judgmentsCount = curJudgments;
                    leaseWatermark.distinctOpsCount = distinctOpsCount;
                    leaseWatermark.activeBashStartedAtMs = entry.activeBash?.startedAtMs;
                    turnDeadline = Date.now() + grantMs;
                    const leaseSec = Math.max(1, Math.round(grantMs / 1000));
                    this.log(
                      "info",
                      `agent ${agentKey}: 进展租约续期 #${leaseRenewalCount} (+${leaseSec}s; +${deltaFacts} Facts, +${deltaDistinctOps} 新操作)`,
                    );
                    this.recordBudgetEvent({
                      taskId: possibility.taskId,
                      kind: "agent_lease_renew",
                      grantedMs: grantMs,
                      remainingHardMs: hardRemainingMs ?? null,
                      reason: `进展租约续期 #${leaseRenewalCount}：+${deltaFacts} Facts，+${deltaDistinctOps} 个新操作，判定为持续推进`,
                      agentKey,
                    });
                    if (toolCallsSinceLastFact >= 12 && typeof entry.steer === "function") {
                      void Promise.resolve(
                        entry.steer(
                          `[进展租约续期 #${leaseRenewalCount}] 检测到你正在持续推进有效操作，已自动续期 +${leaseSec}s；若有已验证确认的阶段性发现，请及时调用 \`record_fact\` 落盘以免中断丢失。`,
                        ),
                      ).catch(() => undefined);
                    }
                    return grantMs;
                  }
                }

                // Fallback 1-shot Mercy Timeout wrap-up when velocity stalled or budgetTailClamped
                // (never stack extra Mercy Timeout after lease renewals already extended the deadline).
                if (mercyTimeoutUsed || leaseRenewalCount > 0) {
                  return 0;
                }
                const hasActiveWork =
                  entry.activeBash !== undefined ||
                  (entry.lastToolAtMs !== undefined && Date.now() - entry.lastToolAtMs <= 45_000) ||
                  result.committed.length > 0 ||
                  fallbackConfirmedFactIds.size > 0 ||
                  pendingJudgments.length > 0;
                if (!hasActiveWork) {
                  return 0;
                }
                let grantMs = 0;
                if (budgetTailClamped) {
                  const taskExtraMs = Math.max(
                    0,
                    Math.floor(options.resolveExtraBudgetMs?.() ?? 0),
                  );
                  if (taskExtraMs <= 0) return 0;
                  const baseCap =
                    configuredMercy !== undefined
                      ? Math.max(0, configuredMercy)
                      : DEFAULT_SUBAGENT_MERCY_TIMEOUT_MS;
                  grantMs = baseCap > 0 ? Math.min(taskExtraMs, baseCap) : taskExtraMs;
                } else if (configuredMercy !== undefined) {
                  grantMs = Math.max(0, configuredMercy);
                } else if (agentTimeoutMs >= 30_000) {
                  grantMs = Math.min(
                    DEFAULT_SUBAGENT_MERCY_TIMEOUT_MS,
                    Math.max(15_000, Math.round(agentTimeoutMs * 0.25)),
                  );
                }
                if (hardRemainingMs !== undefined) {
                  grantMs = Math.min(grantMs, hardRemainingMs);
                }
                if (grantMs <= 0) return 0;
                mercyTimeoutUsed = true;
                turnDeadline = Date.now() + grantMs;
                const mercySec = Math.max(1, Math.round(grantMs / 1000));
                this.log(
                  "info",
                  `agent ${agentKey}: 达到基础超时上限 (${Math.round(agentTimeoutMs / 1000)}s)，检测到活跃进展，触发 Mercy Timeout 宽限 +${mercySec}s 完成验证与落盘`,
                );
                this.recordBudgetEvent({
                  taskId: possibility.taskId,
                  kind: "agent_mercy_grant",
                  grantedMs: grantMs,
                  remainingHardMs: hardRemainingMs ?? null,
                  reason: budgetTailClamped
                    ? `基础超时已到但仍有活跃操作，且任务额外预算尚有余量，给予一次性宽限`
                    : `基础超时已到但仍有活跃操作（未落盘的工作会丢失），给予一次性宽限收尾`,
                  agentKey,
                });
                // Intentionally silent: the extra time is granted so the in-flight work can finish,
                // not so the agent can stop and dump partial results. A "you have N seconds" steer
                // makes agents abandon the verification they were about to commit.
                return grantMs;
              },
            );
            const stopReason = lastAssistantStopReason(handle.session);
            const canResumeLength =
              !text.trim() &&
              stopReason === "length" &&
              lengthResumeAttempt < maxLengthResumes &&
              !result.timedOut &&
              !entry.stopReason &&
              !entry.pendingForceStopReason &&
              !entry.controller.signal.aborted &&
              !pendingJudgments.some((v) => v.passed) &&
              !this.isTaskHalted(possibility.taskId) &&
              !this.areAllTaskGoalsCovered(possibility.taskId) &&
              turnDeadline - Date.now() > 20_000;
            if (canResumeLength) {
              lengthResumeAttempt += 1;
              this.log(
                "warn",
                `agent ${agentKey}: 单轮思考触发输出长度截断 (stopReason=length) 且未产出文本/结论，第 ${lengthResumeAttempt}/${maxLengthResumes} 次在同一会话精简续跑`,
              );
              turnPrompt =
                "上一步在纯思考/推导阶段因单次输出长度上限（stopReason=length）提前截断，尚未输出结论或工具调用。请立即停止长篇纯文本推演：1）若有已通过命令确认的客观发现，马上调用 `record_fact` 落盘；2）需要运行较大分析或枚举脚本时，先用 `write` 工具分文件落盘再通过 `bash` 执行（避免单次长 heredoc 截断）；3）否则直接收敛并在末尾严格输出最终 JSON（`facts` / `possibilities`）。";
              continue;
            }
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const interrupted =
              result.timedOut ||
              entry.stopReason !== undefined ||
              entry.pendingForceStopReason !== undefined ||
              entry.controller.signal.aborted;
            const transient = isTransientProviderError(message);
            if (interrupted || transientAttempt >= transientRetries || !transient) {
              if (!interrupted && transient && !isLlmApiError(error)) {
                throw new LlmApiError(message, {
                  retryExhausted: transientRetries > 0 && transientAttempt >= transientRetries,
                  retryAttempts: transientAttempt,
                });
              }
              throw error;
            }
            transientAttempt += 1;
            const delayMs = transientRetryDelayMs(transientAttempt);
            if (turnDeadline - Date.now() <= delayMs) {
              // Not enough budget left to back off and still produce a turn.
              if (!isLlmApiError(error)) {
                throw new LlmApiError(message, {
                  retryExhausted: transientRetries > 0 && transientAttempt >= transientRetries,
                  retryAttempts: transientAttempt - 1,
                });
              }
              throw error;
            }
            this.log(
              "warn",
              `agent ${agentKey}: 模型服务端中断（第 ${transientAttempt}/${transientRetries} 次，${message.slice(0, 120)}），${Math.round(delayMs / 1000)}s 后在同一会话续跑`,
            );
            if (!(await sleepUnlessAborted(delayMs, entry.controller.signal))) {
              throw error;
            }
            turnPrompt = TRANSIENT_RESUME_PROMPT;
          }
        }
      } finally {
        steerUnsub?.();
        if (steerTimer) clearTimeout(steerTimer);
      }
      lastText = text;
      this.clearWrapUpTimer(entry);
      this.clearForceStopTimer(entry);
      if (!entry.stopReason && entry.pendingForceStopReason) {
        entry.stopReason = entry.pendingForceStopReason;
      }

      // Soft-budget sleep: the turn boundary was reached without being aborted, so the Pi session
      // is complete and resumable. Persist it as a cooperative stop instead of an aborted run, so
      // `resolveResumableSession` can pick it up and the next dispatch continues from here rather
      // than restarting the exploration from scratch.
      if (entry.sleepRequested && !result.timedOut && !entry.stopReason) {
        result.sleepReason = entry.sleepReason ?? "soft_budget";
        this.log(
          "info",
          `agent ${agentKey}: 已在当前工具调用完成后进入休眠，保留完整会话供下次调度续接（${entry.sleepReason ?? "软预算"}）`,
        );
        return await this.finalizeInterruptedRun({
          reason: "task_time_budget_exhausted",
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          pendingJudgments,
          fallbackConfirmedFactIds: Array.from(fallbackConfirmedFactIds),
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      const hasPassedVerdict = pendingJudgments.some((v) => v.passed);

      if (result.timedOut && !hasPassedVerdict) {
        const timeoutStopReason =
          entry.stopReason ??
          entry.pendingForceStopReason ??
          (budgetTailClamped ? "task_time_budget_exhausted" : "timeout");
        return await this.finalizeInterruptedRun({
          reason: timeoutStopReason,
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          pendingJudgments,
          fallbackConfirmedFactIds: Array.from(fallbackConfirmedFactIds),
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      const stoppedExternally =
        entry.stopReason === "task_stopped" ||
        (!entry.stopReason && graph.getTask(possibility.taskId)?.status === "stopped");
      if (stoppedExternally) {
        return await this.finalizeInterruptedRun({
          reason: "task_stopped",
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          pendingJudgments,
          fallbackConfirmedFactIds: Array.from(fallbackConfirmedFactIds),
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      if (
        (entry.stopReason === "goal_satisfied" ||
          entry.stopReason === "task_paused" ||
          entry.stopReason === "task_time_budget_exhausted" ||
          entry.stopReason === "task_hard_time_budget_exhausted" ||
          entry.stopReason === "task_soft_cost_budget_exhausted" ||
          entry.stopReason === "task_cost_budget_exhausted" ||
          entry.stopReason === "supervisor_terminated" ||
          entry.stopReason === "supervisor_stalled" ||
          entry.stopReason === "turn_budget_exhausted" ||
          entry.stopReason === "llm_retry_exhausted" ||
          entry.stopReason === "llm_quota_exhausted" ||
          entry.stopReason === "llm_auth_error" ||
          entry.stopReason === "llm_error") &&
        !hasPassedVerdict
      ) {
        return await this.finalizeInterruptedRun({
          reason: entry.stopReason,
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          handle,
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          pendingJudgments,
          fallbackConfirmedFactIds: Array.from(fallbackConfirmedFactIds),
          lastText: text,
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }

      // Record what the agent has seen, so the next delta is correct.
      graph.markSeen(agentKey, context.seenFactIds);

      await this.commitCandidates(result, possibility, text, Array.from(fallbackConfirmedFactIds));

      // Conclude the dispatched Possibility with *all* Facts it produced
      // BEFORE running/committing checker verdicts. Otherwise, if a verdict
      // passed mid-run, the checker consumes the still-open exploration
      // Possibility as its Goal-sealing edge — leaving every discovered Fact
      // and the judgment Fact without causal edges.
      this.concludeOrReleasePossibility(
        possibility.id,
        result,
        Array.from(fallbackConfirmedFactIds),
        { releaseWhenEmpty: false },
      );

      // Commit the verdicts the Subagent collected through `submit_result`.
      // This happens after both the candidate Facts and the exploration
      // conclusions are in the graph, so CheckerService keeps the
      // exploration edge, links evidence -> judgment Fact, and seals the
      // Goal with a dedicated sealing edge.
      const judged = new Set(pendingJudgments.map((v) => v.goalId));
      await this.commitPendingJudgments(result, pendingJudgments, possibility);

      // The fallback: a Subagent that produced a result but never called
      // `submit_result`. Goals already covered by a tool verdict are
      // skipped, so nothing is judged twice; skip if halted or timed out.
      if (!entry.stopReason && !result.timedOut && !this.isTaskHalted(possibility.taskId)) {
        await this.judgeOpenGoals(result, goals, possibility, judged);
      }

      // `submit_flag` talks to the platform directly and lands a
      // `validation/*` Fact, so it never reaches CheckerService.check() and
      // would leave a scored Goal open. Reconcile accepted flags against open
      // Goals here; one accepted flag seals one Goal, never more.
      result.claimedGoalIds.push(
        ...(await this.reconcilePlatformFlags(possibility.taskId, possibility)),
      );

      // Cover the fallback `judgeOpenGoals` win path too: if all Goals are now
      // satisfied, stop sibling Subagents and notify resource reclamation hooks.
      if (result.claimedGoalIds.length > 0 && this.areAllTaskGoalsCovered(possibility.taskId)) {
        this.notifyAllGoalsPassed(possibility.taskId, agentKey);
      }

      // Normal completion: an explored Possibility that did not commit any new
      // Fact is concluded with a bounded exploration-completion Fact so it is
      // marked done instead of remaining in the open pool indefinitely.
      this.concludeOrReleasePossibility(
        possibility.id,
        result,
        Array.from(fallbackConfirmedFactIds),
        { concludeOnEmpty: { agentKey, lastText: text } },
      );

      if (runPersisted && graph.getTask(possibility.taskId)) {
        const snapshot = serializeSessionTranscript(handle, model);
        repos.agentRuns.update(agentKey, {
          status: "completed",
          finishedAt: now(),
          error: null,
          factIds: result.committed.map((f) => f.id),
          spawnedPossibilityIds: result.newPossibilities.map((p) => p.id),
          claimedGoalIds: result.claimedGoalIds,
          messages: snapshot.messages,
          tokenUsage: snapshot.tokenUsage,
        });
        emitAgentUpdate();
      }
      return result;
    } catch (error) {
      if (result.timedOut || entry.stopReason || entry.controller.signal.aborted) {
        return await this.finalizeInterruptedRun({
          reason: result.timedOut ? "timeout" : this.inferAbortReason(entry),
          entry,
          possibility,
          agentKey,
          result,
          shouldPersistRun: runPersisted,
          ...(handle ? { handle } : {}),
          untrack,
          runStarted,
          progressEntries: ownProgressEntries,
          pendingJudgments,
          fallbackConfirmedFactIds: Array.from(fallbackConfirmedFactIds),
          lastText: lastText ?? handle?.lastText(),
          context,
          goals,
          assets,
          workspace,
          model,
          modelRuntime,
          thinkingLevel,
          emitAgentUpdate,
        });
      }
      result.error = error instanceof Error ? error.message : String(error);
      if (isLlmApiError(error)) {
        result.llmRetryAttempts = error.retryAttempts;
        if (isLlmQuotaExhaustedError(error)) {
          result.llmRetryExhausted = Boolean(error.retryExhausted);
          result.llmErrorKind = "quota_exhausted";
        } else if (isLlmAuthError(error)) {
          result.llmErrorKind = "auth_error";
        } else if (isLlmRetryExhaustedError(error)) {
          result.llmRetryExhausted = true;
          result.llmErrorKind = "retry_exhausted";
        } else {
          result.llmErrorKind = "other";
        }
      }
      this.log("error", `agent ${agentKey} failed: ${result.error}`);
      // Conclude if `record_fact` already wrote Facts, otherwise release the claim.
      if (graph.getTask(possibility.taskId)) {
        this.concludeOrReleasePossibility(
          possibility.id,
          result,
          Array.from(fallbackConfirmedFactIds),
        );
      }
      if (runPersisted && graph.getTask(possibility.taskId)) {
        const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
        repos.agentRuns.update(agentKey, {
          status: "failed",
          finishedAt: now(),
          error: result.error,
          factIds: result.committed.map((f) => f.id),
          spawnedPossibilityIds: result.newPossibilities.map((p) => p.id),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitAgentUpdate();
      }
      return result;
    } finally {
      untrack?.();
      entry.steer = undefined;
      this.unregisterActiveAgent(entry);
      handle?.dispose();
      if (slotAcquired) {
        this.limiter.release(possibility.taskId, provider, exclusiveKey);
      }
    }
  }

  /**
   * Run a user-initiated manual Agent with a custom prompt to handle ad-hoc
   * follow-up tasks (even after the main Task is `finished`).
   */
  async runManualAgent(options: ManualAgentOptions): Promise<ManualAgentResult> {
    const { graph, repos, workspaces } = this.options;
    const taskId = options.taskId;
    const userPrompt = options.prompt.trim();
    const agentKey = options.agentKey ?? newId("manual");

    const taskRecord = graph.getTask(taskId);
    if (!taskRecord) {
      throw new Error(`task ${taskId} does not exist`);
    }
    if (!userPrompt) {
      throw new Error("prompt 不能为空");
    }

    const result: ManualAgentResult = {
      agentKey,
      taskId,
      status: "completed",
      text: "",
      committed: [],
      timedOut: false,
    };

    const entry: ActiveManualAgent = {
      taskId,
      agentKey,
      controller: new AbortController(),
    };
    this.activeManualById.set(agentKey, entry);

    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    let runPersisted = false;

    const emitAgentUpdate = (): void => {
      if (!runPersisted) return;
      const latest = repos.agentRuns.get(agentKey);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    const model = options.model?.trim() || this.options.agentModel;
    const thinkingLevel = resolveRoleThinkingLevel(
      options.thinkingLevel || this.options.thinkingLevel,
      "subagent",
    );

    try {
      repos.agentRuns.create({
        id: agentKey,
        taskId,
        kind: "manual",
        parentAgentId: null,
        possibilityId: null,
        possibilityDescription: userPrompt.length > 240 ? `${userPrompt.slice(0, 237)}...` : userPrompt,
        possibilityPath: "manual/custom",
        derivedFromCreator: "operator",
        round: null,
        model: model ?? null,
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
      runPersisted = true;
      emitAgentUpdate();

      const workspace = workspaces.ensureAgentWorkspace(taskId, agentKey);
      const progressDir = workspaces.taskRoot(taskId);
      const sharedArtifactsDir = workspaces.artifacts(taskId);
      const assets = this.taskAssets(taskId);
      const goals = graph.listGoals(taskId);
      const taskFacts = graph.listFacts(taskId);
      const category = this.taskCategory(taskId);
      const containerScope = extractTaskContainerScope(taskRecord, assets);
      const webAccessEnabled = this.options.webAccessEnabled !== false;
      const intelPlugins = this.activeIntelPlugins(category);
      const intelHints = this.collectIntelHints(intelPlugins);
      const toolReferenceBlock = resolveToolReferenceBlock({
        ...(this.options.toolsDir ? { toolsDir: this.options.toolsDir } : {}),
        ...(this.options.toolsFile ? { toolsFile: this.options.toolsFile } : {}),
        onWarn: (message) => this.log("warn", `[tools] ${message}`),
      });
      const skillSelection = selectOnDemandSkills({
        ...(category ? { category } : {}),
        possibility: {
          description: userPrompt,
          path: "manual/custom",
        },
        facts: taskFacts,
        assets,
        ...(taskFacts[0] ? { taskOrigin: taskFacts[0].content } : {}),
        intelPlugins,
        ...(this.options.repoRoot ? { repoRoot: this.options.repoRoot } : {}),
      });
      const agentTimeoutMs = Math.max(this.effectiveAgentTimeoutMs(), 10 * 60_000);
      const deadlineMs = Date.now() + agentTimeoutMs;
      const sandboxOptions = await this.resolveTaskSandboxOptions({
        taskId,
        cwd: workspace,
        taskRoot: progressDir,
        sharedArtifactsDir,
        extraReadOnlyPaths: skillSelection.extraReadOnlyPaths,
        deadlineMs,
        shouldStopExploring: () =>
          Boolean(entry.stopReason) ||
          entry.controller.signal.aborted ||
          Date.now() >= deadlineMs,
      });

      const modelRuntime = this.options.getModelRuntime
        ? await this.options.getModelRuntime()
        : undefined;
      const configuredVisionModel =
        this.options.resolveVisionModel?.(taskId)?.trim() ||
        this.options.visionModel?.trim() ||
        undefined;
      let agentSupportsImages = false;
      if (modelRuntime && model) {
        try {
          const resolved = resolveCliModel({ cliModel: model, modelRuntime });
          agentSupportsImages = Boolean(resolved.model?.input.includes("image"));
        } catch {
          agentSupportsImages = false;
        }
      }

      const systemPromptParts = [
        "你是人工指派的执行 Agent（Manual Agent）。用户的明确指令是最高优先级，请准确、直接、彻底地完成用户交给你的任务，并用中文简明汇报执行结果与关键输出。",
        `## 当前环境`,
        `- 任务: ${taskRecord.title} (${taskId}) · 状态: ${taskRecord.status}`,
        `- 工作目录: \`${workspace}\``,
        `- 共享产物目录: \`${sharedArtifactsDir}\``,
        ...(containerScope.entrypoints.length > 0
          ? [`- 当前存活靶机入口: ${containerScope.entrypoints.join(", ")}`]
          : []),
        ...(toolReferenceBlock ? [toolReferenceBlock.text] : []),
        ...(intelHints.length > 0 ? ["## 可用情报插件", ...intelHints] : []),
        "- 如在执行中获得了可持久化的客观新发现，可调用 `record_fact` 写入图谱；若无需新增 Fact 则直接完成用户指令并输出结果即可。",
      ];

      const promptSections = ["## 用户指令", userPrompt];
      const manualBgTasks = this.listBackgroundTasks(taskId)
        .filter((proc) => proc.alive || proc.status === "completed" || proc.status === "failed")
        .slice(0, 10);
      if (manualBgTasks.length > 0) {
        promptSections.push(renderBackgroundTasksSection(manualBgTasks));
      }
      if (options.includeContext !== false) {
        const recentFacts = taskFacts.slice(-30);
        const goalLines = goals.map(
          (g) => `- [${g.satisfied ? "已达成" : "未达成"}] ${g.description}`,
        );
        const factLines = recentFacts.map(
          (f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content.slice(0, 320)}`,
        );
        promptSections.push(
          "## 当前任务上下文参考",
          ...(goalLines.length > 0 ? ["### Goals", ...goalLines] : []),
          ...(factLines.length > 0 ? [`### 已知 Facts（最近 ${factLines.length} 条）`, ...factLines] : []),
        );
      }
      const prompt = promptSections.join("\n\n");

      const intelTools = intelPlugins
        .map((plugin) => plugin.createAgentTool?.({ taskId, workspace }))
        .filter((tool): tool is ToolDefinition => Boolean(tool));
      const inspectImageTools: ToolDefinition[] =
        this.options.completeVisionPrompt && (configuredVisionModel || agentSupportsImages)
          ? [
              createInspectImageTool({
                cwd: workspace,
                sandbox: sandboxOptions,
                resolveVisionModel: () => configuredVisionModel || model,
                completeVisionPrompt: this.options.completeVisionPrompt,
              }),
            ]
          : [];

      handle = await createSubagentSession({
        cwd: workspace,
        systemPrompt: systemPromptParts.join("\n\n"),
        enableWebAccess: webAccessEnabled,
        disableAmbientSkills: true,
        ...(skillSelection.additionalSkillPaths.length > 0
          ? { additionalSkillPaths: skillSelection.additionalSkillPaths }
          : {}),
        sandbox: sandboxOptions,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        customTools: [
          createBackgroundProcessTool({
            manager: this.backgroundProcesses,
            taskId,
            cwd: workspace,
            sandbox: sandboxOptions,
            agentKey,
            possibilityId: null,
            onCompleted: (summary) => this.notifyBackgroundTaskCompleted(taskId, summary),
          }),
          createFactTool({
            graph,
            taskId,
            agentKey,
            signal: entry.controller.signal,
            resolveAsset: (reference, details) => {
              const currentTask = graph.getTask(taskId);
              if (!currentTask) throw new Error(`task ${taskId} does not exist`);
              return this.resolveAsset(currentTask, reference, details);
            },
            onRecord: (fact, meta) => {
              if (meta.created && !result.committed.some((f) => f.id === fact.id)) {
                result.committed.push(fact);
                repos.agentRuns.update(agentKey, {
                  factIds: result.committed.map((f) => f.id),
                });
                emitAgentUpdate();
              }
              return undefined;
            },
          }),
          createAssetUpdateTool({
            graph,
            taskId,
            agentKey,
            signal: entry.controller.signal,
            resolveAsset: (reference, details) => {
              const currentTask = graph.getTask(taskId);
              if (!currentTask) throw new Error(`task ${taskId} does not exist`);
              return this.resolveAsset(currentTask, reference, details);
            },
            enrichAsset: async (assetId, enrichSignal) => {
              await this.assetEnricher.enrichSingleAsset(assetId, {
                taskId,
                ...(this.resolveTaskCategory(taskId)
                  ? { category: this.resolveTaskCategory(taskId) }
                  : {}),
                ...(enrichSignal ? { signal: enrichSignal } : {}),
              });
            },
            syncAssetIntel: (assetId, syncSignal) =>
              this.assetIntelSync.syncForAsset(
                taskId,
                assetId,
                this.resolveTaskCategory(taskId),
                syncSignal,
              ),
            onFactRecorded: (fact, created) => {
              if (created && !result.committed.some((f) => f.id === fact.id)) {
                result.committed.push(fact);
                repos.agentRuns.update(agentKey, {
                  factIds: result.committed.map((f) => f.id),
                });
                emitAgentUpdate();
              }
            },
            onBroadcastFlush: () => {
              this.flushFactBroadcast(taskId);
            },
          }),
          ...this.platformTools(taskId, goals, agentKey),
          ...intelTools,
          ...inspectImageTools,
        ],
      });
      entry.handle = handle;
      const manualSession = handle.session as unknown as
        | { steer?: (text: string) => Promise<unknown> }
        | undefined;
      if (typeof manualSession?.steer === "function") {
        const steerFn = manualSession.steer;
        entry.steer = (text: string) => steerFn.call(manualSession, text);
      }

      if (entry.stopReason || entry.controller.signal.aborted) {
        throw new Error("已手动停止");
      }

      untrack = trackSessionTranscript(
        handle,
        (messages, tokenUsage) => {
          repos.agentRuns.update(agentKey, { messages, tokenUsage });
          emitAgentUpdate();
        },
        model,
      );

      const text = await this.awaitPrompt(
        runPrompt(handle, prompt),
        agentTimeoutMs,
        handle,
        entry,
        result,
      );
      this.clearForceStopTimer(entry);
      if (!entry.stopReason && entry.pendingForceStopReason) {
        entry.stopReason = entry.pendingForceStopReason;
      }
      result.text = text;
      if (entry.stopReason || entry.controller.signal.aborted) {
        throw new Error("已手动停止");
      }
      const snapshot = serializeSessionTranscript(handle, model);
      repos.agentRuns.update(agentKey, {
        status: "completed",
        finishedAt: now(),
        error: null,
        factIds: result.committed.map((f) => f.id),
        messages: snapshot.messages,
        tokenUsage: snapshot.tokenUsage,
      });
      emitAgentUpdate();
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      result.error = result.timedOut
        ? "人工 Agent 执行超时"
        : entry.stopReason || entry.controller.signal.aborted
          ? "已手动停止"
          : msg;
      result.status = result.timedOut ? "timeout" : "failed";
      const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
      if (runPersisted) {
        repos.agentRuns.update(agentKey, {
          status: result.status,
          finishedAt: now(),
          error: result.error,
          factIds: result.committed.map((f) => f.id),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitAgentUpdate();
      }
      return result;
    } finally {
      this.clearForceStopTimer(entry);
      untrack?.();
      this.activeManualById.delete(agentKey);
      handle?.dispose();
    }
  }

  /**
   * Launch a focused, low-thinking sandboxed `RecoverAgent` to rebuild volatile
   * `dynamic` runtime state (sessions/cookies/runtime writes) on a restarted
   * container epoch without re-running brute-force/discovery steps.
   */
  async runRecoverAgent(options: RecoverAgentOptions): Promise<RecoverAgentTaskResult> {
    const { graph, repos, workspaces } = this.options;
    const { taskId, plan } = options;
    const agentKey = newId("recover");

    if (!plan.shouldRecover || plan.dynamicFacts.length === 0) {
      return {
        attempted: false,
        status: "skipped",
        ...(plan.skippedReason ? { skippedReason: plan.skippedReason } : {}),
        recoveredFacts: [],
        retractedFactIds: [],
      };
    }

    const taskRecord = graph.getTask(taskId);
    if (!taskRecord) {
      return {
        attempted: false,
        status: "failed",
        recoveredFacts: [],
        retractedFactIds: [],
        error: `task ${taskId} does not exist`,
      };
    }

    const entry: ActiveManualAgent = {
      taskId,
      agentKey,
      controller: new AbortController(),
    };
    this.activeRecoverById.set(agentKey, entry);

    let onExternalAbort: (() => void) | undefined;
    if (options.signal) {
      onExternalAbort = () => this.abortManualEntry(entry, "task_stopped");
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const committed: Fact[] = [];
    const promptState = { timedOut: false };
    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    let runPersisted = false;

    const emitAgentUpdate = (): void => {
      if (!runPersisted) return;
      const latest = repos.agentRuns.get(agentKey);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    const model = options.model?.trim() || this.options.agentModel;
    const thinkingLevel = resolveRoleThinkingLevel(
      options.thinkingLevel || this.options.thinkingLevel,
      "recover",
    );
    const recoverTimeoutMs = Math.min(
      this.effectiveAgentTimeoutMs(),
      Math.max(10_000, options.timeoutMs ?? this.options.recoverTimeoutMs ?? DEFAULT_RECOVER_TIMEOUT_MS),
    );
    const recoverDeadlineMs = Date.now() + recoverTimeoutMs;

    try {
      repos.agentRuns.create({
        id: agentKey,
        taskId,
        kind: "recover",
        parentAgentId: null,
        possibilityId: null,
        possibilityDescription: `容器第 ${plan.containerEpoch} 实例现场恢复 (${plan.dynamicFacts.length} 条动态前置)`,
        possibilityPath: "state/recover",
        derivedFromCreator: "recover-agent",
        round: options.round ?? null,
        model: model ?? null,
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
      runPersisted = true;
      emitAgentUpdate();

      const workspace = workspaces.ensureAgentWorkspace(taskId, agentKey);
      const progressDir = workspaces.taskRoot(taskId);
      const sharedArtifactsDir = workspaces.artifacts(taskId);
      const validateFact = (candidate: { content: string; path: string; asset?: string | null }) =>
        detectCrossContainerViolation({
          task: taskRecord,
          assets: this.taskAssets(taskRecord.id),
          reference: candidate.asset ?? null,
          content: candidate.content,
        })?.reason ?? null;
      const toolReferenceBlock = resolveToolReferenceBlock({
        ...(this.options.toolsDir ? { toolsDir: this.options.toolsDir } : {}),
        ...(this.options.toolsFile ? { toolsFile: this.options.toolsFile } : {}),
        onWarn: (message) => this.log("warn", `[tools] ${message}`),
      });

      const systemPrompt = buildRecoverSystemPrompt({
        taskId,
        containerEpoch: plan.containerEpoch,
        containerEntrypoints: plan.liveAddresses,
        sharedArtifactsDir,
        ...(toolReferenceBlock ? { toolReference: toolReferenceBlock.text } : {}),
      });
      const prompt = buildRecoverUserPrompt(plan);

      const sandboxOptions = await this.resolveTaskSandboxOptions({
        taskId,
        cwd: workspace,
        taskRoot: progressDir,
        sharedArtifactsDir,
        extraReadOnlyPaths: plan.sourceWorkspaces,
        deadlineMs: recoverDeadlineMs,
        shouldStopExploring: () =>
          Boolean(entry.stopReason) ||
          Boolean(entry.pendingForceStopReason) ||
          entry.controller.signal.aborted ||
          this.isTaskHalted(taskId) ||
          Date.now() >= recoverDeadlineMs,
      });
      const modelRuntime = this.options.getModelRuntime
        ? await this.options.getModelRuntime()
        : undefined;

      handle = await createSubagentSession({
        cwd: workspace,
        systemPrompt,
        enableWebAccess: false,
        disableAmbientSkills: true,
        sandbox: sandboxOptions,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        customTools: [
          createFactTool({
            graph,
            taskId,
            agentKey,
            signal: entry.controller.signal,
            validateFact,
            resolveAsset: (reference, details) => {
              const currentTask = graph.getTask(taskId);
              if (!currentTask) throw new Error(`task ${taskId} does not exist`);
              return this.resolveAsset(currentTask, reference, details);
            },
            onRecord: (fact) => {
              if (!committed.some((f) => f.id === fact.id)) {
                committed.push(fact);
                repos.agentRuns.update(agentKey, {
                  factIds: committed.map((f) => f.id),
                });
                emitAgentUpdate();
              }
              return undefined;
            },
          }),
        ],
      });
      entry.handle = handle;
      const recoverSession = handle.session as unknown as
        | { steer?: (text: string) => Promise<unknown> }
        | undefined;
      if (typeof recoverSession?.steer === "function") {
        const steerFn = recoverSession.steer;
        entry.steer = (text: string) => steerFn.call(recoverSession, text);
      }

      if (entry.stopReason || entry.controller.signal.aborted) {
        throw new Error("恢复任务已停止");
      }

      untrack = trackSessionTranscript(
        handle,
        (messages, tokenUsage) => {
          repos.agentRuns.update(agentKey, { messages, tokenUsage });
          emitAgentUpdate();
        },
        model,
      );

      await this.awaitPrompt(
        runPrompt(handle, prompt),
        recoverTimeoutMs,
        handle,
        entry,
        promptState,
      );
      this.clearForceStopTimer(entry);
      if (!entry.stopReason && entry.pendingForceStopReason) {
        entry.stopReason = entry.pendingForceStopReason;
      }

      if (promptState.timedOut) {
        throw new Error("RecoverAgent 执行超时");
      }
      if (entry.stopReason || entry.controller.signal.aborted) {
        throw new Error("恢复任务已停止");
      }

      const snapshot = serializeSessionTranscript(handle, model);
      repos.agentRuns.update(agentKey, {
        status: "completed",
        finishedAt: now(),
        error: null,
        factIds: committed.map((f) => f.id),
        messages: snapshot.messages,
        tokenUsage: snapshot.tokenUsage,
      });
      emitAgentUpdate();
      return {
        attempted: true,
        status: "completed",
        agentKey,
        recoveredFacts: committed,
        retractedFactIds: [],
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status: "failed" | "timeout" = promptState.timedOut ? "timeout" : "failed";
      const errText = promptState.timedOut ? "RecoverAgent 执行超时" : msg;
      const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
      if (runPersisted) {
        repos.agentRuns.update(agentKey, {
          status,
          finishedAt: now(),
          error: errText,
          factIds: committed.map((f) => f.id),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitAgentUpdate();
      }
      return {
        attempted: true,
        status,
        agentKey,
        recoveredFacts: committed,
        retractedFactIds: [],
        error: errText,
      };
    } finally {
      this.clearForceStopTimer(entry);
      if (onExternalAbort && options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      untrack?.();
      this.activeRecoverById.delete(agentKey);
      handle?.dispose();
    }
  }

  /**
   * Validate and commit the Subagent's candidates.
   *
   * The whole batch is discarded if any entry is invalid — "宁可少一条，
   * 不可脏一条" (spec §4.3).
   */
  /**
   * Commit the verdicts the Subagent collected through `submit_result`.
   *
   * The tool itself wrote nothing — this is where the main agent (the single
   * writer) records the judgment as a Fact and seals the Goal.
   *
   * A verdict that already passed is not re-judged: the checker ran once in
   * the tool, and running it again could re-submit a flag or re-run a
   * re-test. The recorded reason is the checker's, so the audit trail stays
   * truthful.
   */
  private async commitPendingJudgments(
    result: DispatchResult,
    pending: PendingJudgment[],
    possibility: Possibility,
  ): Promise<void> {
    const { graph, checker } = this.options;
    const taskId = possibility.taskId;

    for (const verdict of pending) {
      if (verdict.commitPromise) {
        await verdict.commitPromise;
      }
      if (verdict.committed) continue;

      const goal = graph.getGoal(verdict.goalId);
      if (!goal || goal.satisfied) continue;

      // Record the verdict the checker already gave. The checker does not
      // run again — a CTF submission or a re-test is not free, and a
      // platform may rate-limit repeated submits.
      const evidenceFactIds = this.selectEvidenceFactIds(
        result.committed,
        possibility,
        verdict.result,
      );
      const outcome = await checker.commitVerdict({
        taskId,
        goalId: goal.id,
        passed: verdict.passed,
        ...(verdict.accepted ? { accepted: true } : {}),
        reason: verdict.reason,
        ...(verdict.factContent ? { factContent: verdict.factContent } : {}),
        possibilityId: possibility.id,
        evidenceFactIds,
        checkedBy: result.agentKey,
      });

      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      } else if (outcome.accepted) {
        this.log("info", `goal ${goal.id} 阶段成果已记录（Goal 尚未全部满足）: ${outcome.reason}`);
      } else {
        this.log("info", `goal ${goal.id} 判定未通过: ${outcome.reason}`);
      }
    }
  }

  private concludeOrReleasePossibility(
    possibilityId: string,
    result: DispatchResult,
    fallbackFactIds: ReadonlyArray<string> = [],
    options: {
      releaseWhenEmpty?: boolean;
      concludeOnEmpty?: { agentKey: string; lastText?: string };
    } = {},
  ): boolean {
    const { graph } = this.options;
    const stored = graph.getPossibility(possibilityId);
    if (!stored) return false;
    const activeEntry = this.findActiveSubagentByPossibility(stored.taskId, possibilityId);
    const recordedOps = activeEntry?.operationRecorder?.snapshotAll();
    if (stored.toFactId || stored.toGoalId) {
      if (
        recordedOps &&
        recordedOps.length > 0 &&
        (!stored.operations || recordedOps.length > stored.operations.length)
      ) {
        graph.setPossibilityOperations(possibilityId, recordedOps);
      }
      return false;
    }

    const factIds =
      result.committed.length > 0 ? result.committed.map((fact) => fact.id) : [...fallbackFactIds];
    if (factIds.length > 0) {
      graph.concludePossibility({
        possibilityId,
        factIds,
        ...(recordedOps ? { operations: recordedOps } : {}),
      });
      return true;
    }

    if (options.concludeOnEmpty) {
      const completionFact = this.recordExplorationCompletionFact(
        stored,
        options.concludeOnEmpty.agentKey,
        options.concludeOnEmpty.lastText,
      );
      if (completionFact) {
        graph.concludePossibility({
          possibilityId,
          factId: completionFact.id,
          ...(recordedOps ? { operations: recordedOps } : {}),
        });
        return true;
      }
    }

    if (options.releaseWhenEmpty !== false) {
      graph.releasePossibility(possibilityId);
    }
    return false;
  }

  private recordExplorationCompletionFact(
    possibility: Possibility,
    agentKey: string,
    lastText?: string,
  ): Fact | undefined {
    const { graph } = this.options;
    const shortId = possibility.id.slice(0, 8);
    const trimmedPath = possibility.path.trim();
    const label = trimmedPath ? `${trimmedPath}: ` : "";
    const desc = possibility.description.trim().replace(/\s+/g, " ").slice(0, 120);
    const note = extractCompletionSummaryNote(lastText);
    const content = note
      ? `已完成方向 [${shortId}]（${label}${desc}）探索并结题：${note}`
      : `已完成方向 [${shortId}]（${label}${desc}）探索并结题：经核查未发现新增有效线索或可利用路径`;
    const completionPath = trimmedPath
      ? trimmedPath.startsWith("negative/")
        ? trimmedPath
        : `negative/${trimmedPath}`
      : `negative/${shortId}`;

    return (
      graph.addFact({
        taskId: possibility.taskId,
        content,
        path: completionPath,
        origin: "system",
        discoveredBy: agentKey,
      }) ?? graph.getFact(graph.factId(possibility.taskId, content))
    );
  }

  private async commitCandidates(
    result: DispatchResult,
    possibility: Possibility,
    text: string,
    fallbackConfirmedFactIds: ReadonlyArray<string> = [],
  ): Promise<void> {
    const { graph, repos, workspaces } = this.options;
    const task = graph.getTask(possibility.taskId);
    if (!task) return;
    const progress = new ProgressLog(workspaces.taskRoot(possibility.taskId));

    const committed = await commitCandidates({
      graph,
      repos,
      taskId: possibility.taskId,
      agentKey: result.agentKey,
      text,
      resolveAsset: (reference, details) => this.resolveAsset(task, reference, details),
      validateFact: (candidate) =>
        detectCrossContainerViolation({
          task,
          assets: this.taskAssets(task.id),
          reference: candidate.asset ?? null,
          content: candidate.content,
        })?.reason ?? null,
      onFactsCommitted: (written) => {
        const seenIds = new Set(result.committed.map((fact) => fact.id));
        for (const fact of written) {
          if (!seenIds.has(fact.id)) {
            seenIds.add(fact.id);
            result.committed.push(fact);
            try {
              progress.append({
                phase: `${fact.path || possibility.path || "recon"} (${result.agentKey})`,
                goal: fact.content,
              });
            } catch {
              // Best-effort log update.
            }
          }
        }
        this.concludeOrReleasePossibility(possibility.id, result, fallbackConfirmedFactIds, {
          releaseWhenEmpty: false,
        });
      },
    });

    const existingIds = new Set(result.committed.map((fact) => fact.id));
    for (const fact of committed.written) {
      if (!existingIds.has(fact.id)) {
        existingIds.add(fact.id);
        result.committed.push(fact);
      }
    }
    result.rejected.push(...committed.rejections);
    for (const id of committed.possibilities) {
      const declared = graph.getPossibility(id);
      if (declared) result.newPossibilities.push(declared);
    }

    // Deterministic stage advancement.
    //
    // The agent's own candidate Possibilities are now in the graph, so a rule
    // that would duplicate one of them is suppressed by the same "is this Fact
    // already cited" check. What this adds is the implication the agent *did
    // not* draw: it reported a credential and moved on, and the next step —
    // use the credential — is a rule, not a judgment call.
    //
    // Runs even when the agent declared nothing: a turn that produced only
    // Facts is exactly the case this exists for.
    const derived = applyChainRules({
      graph,
      repos,
      taskId: possibility.taskId,
      facts: committed.written,
      creator: "chain-rules",
    });
    for (const direction of derived) {
      const declared = graph.getPossibility(direction.possibilityId);
      if (declared) result.newPossibilities.push(declared);
    }
    if (derived.length > 0) {
      this.log(
        "info",
        `chain-rules: 由 ${derived.length} 条新事实派生后续方向 (${derived
          .map((d) => d.kind)
          .join(", ")})`,
      );
    }

    if (committed.rejections.length > 0) {
      this.log(
        "warn",
        `agent ${result.agentKey}: 丢弃 ${committed.rejections.length} 条非法候选 (${committed.rejections
          .map((r) => r.reason)
          .join("; ")})`,
      );
    }
  }

  /**
   * Seal Goals that the platform already scored through `submit_flag`.
   *
   * The tool records a verdict Fact but has no access to CheckerService, so
   * without this pass the graph never learns that a Goal was won: no sealing
   * edge, no `goal_satisfied`, no wrap-up, and every remaining Subagent runs
   * to the full timeout. Reconciliation is idempotent — `commitVerdict`
   * refuses to re-seal a satisfied Goal — and is bounded by the number of
   * distinct flags the platform accepted.
   */
  private async reconcilePlatformFlags(
    taskId: string,
    possibility: Possibility,
  ): Promise<string[]> {
    const task = this.options.graph.getTask(taskId);
    const facts = this.options.graph.listFacts(taskId);
    const allGoals = this.options.repos.goals.listByTask(taskId);
    const toSeal = goalsToSealFromAcceptedFlags(extractAcceptedFlags(facts), allGoals, {
      facts,
      ...(task?.meta?.flagCount !== undefined ? { taskFlagCount: task.meta.flagCount } : {}),
    });
    if (toSeal.length === 0) return [];

    const claimed: string[] = [];
    for (const goalId of toSeal) {
      const outcome = await this.options.checker.commitVerdict({
        taskId,
        goalId,
        passed: true,
        reason: "平台已接受该 flag（submit_flag 工具路径对账封口）",
        possibilityId: possibility.id,
        checkedBy: "platform-reconcile",
      });
      if (outcome.passed) claimed.push(goalId);
    }
    if (claimed.length > 0) {
      this.log(
        "info",
        `平台已接受的 flag 已对账封口 ${claimed.length} 个 Goal: ${claimed.join(", ")}`,
      );
    }
    return claimed;
  }

  /**
   * The fallback judgment, for a Subagent that produced a result but never
   * called `submit_result`.
   *
   * Only Goals that no tool verdict already covered are judged here — a
   * Goal judged twice could re-submit a flag or re-run a re-test.
   */
  private async judgeOpenGoals(
    result: DispatchResult,
    goals: Goal[],
    possibility: Possibility,
    alreadyJudged: Set<string>,
  ): Promise<void> {
    const { graph, checker } = this.options;
    const taskId = possibility.taskId;
    if (result.committed.length === 0) return;

    const judgedFlags = extractJudgedFlags(graph.listFacts(taskId));
    let loggedSkip = false;

    for (const goal of goals) {
      if (goal.satisfied) continue;
      if (alreadyJudged.has(goal.id)) continue;
      // A manual Goal has no automated referee — an external marker seals it.
      if (goal.checkerKind === "manual") continue;

      const candidateAnswer = this.extractCandidate(result.committed, {
        judgedFlags,
        goal,
        onSkip: (skipped) => {
          if (loggedSkip) return;
          loggedSkip = true;
          this.log("info", `跳过重复提交：${skipped.reason}（${skipped.candidate}）`);
        },
      });
      if (!candidateAnswer) continue;

      const evidenceFactIds = this.selectEvidenceFactIds(
        result.committed,
        possibility,
        candidateAnswer,
      );
      const outcome = await checker.check({
        taskId,
        goalId: goal.id,
        result: candidateAnswer,
        possibilityId: possibility.id,
        evidenceFactIds,
        checkedBy: result.agentKey,
      });
      for (const token of extractFlagTokens(candidateAnswer)) {
        judgedFlags.add(token);
      }
      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      }
    }
  }

  /**
   * Pick the most specific supporting Fact(s) for a Goal judgment: prefer
   * committed Facts mentioning the submitted result, falling back to all
   * committed Facts or the Possibility's own source Facts.
   */
  private selectEvidenceFactIds(
    committed: Fact[],
    possibility: Possibility,
    submittedResult?: string,
  ): string[] {
    if (committed.length > 0) {
      const needle = submittedResult?.trim().toLowerCase();
      if (needle) {
        const matched = committed
          .filter((fact) => fact.content.toLowerCase().includes(needle))
          .map((fact) => fact.id);
        if (matched.length > 0) return matched;
      }
      return committed.map((fact) => fact.id);
    }
    return this.options.repos.possibilities.listSources(possibility.id);
  }

  /**
   * Pull a candidate answer out of the produced Facts.
   *
   * Flags the platform has already judged are skipped: on a multi-Goal Task
   * this fallback runs once per Goal, so without the filter one flag Fact
   * could be submitted three times in a single turn, and again next round.
   * The `validation/*` Facts hold the record of what was already answered.
   *
   * For flag-submission checkers (`tsec-submit`, `ctf-submit`, etc.), never
   * fall back to sending an arbitrary recon Fact sentence to the submission API.
   */
  private extractCandidate(
    facts: Fact[],
    options?: {
      taskId?: string;
      goal?: Goal;
      judgedFlags?: ReadonlySet<string>;
      onSkip?: (skipped: { candidate: string; reason: string }) => void;
    },
  ): string | null {
    const judged =
      options?.judgedFlags ??
      (options?.taskId
        ? extractJudgedFlags(this.options.graph.listFacts(options.taskId))
        : undefined);
    let candidate: string | null = null;
    if (judged) {
      const selected = selectCandidate(facts, judged);
      if (selected.skipped) {
        options?.onSkip?.(selected.skipped);
      }
      candidate = selected.candidate;
    } else {
      for (const fact of facts) {
        const match = /flag\{[^}]+\}/i.exec(fact.content);
        if (match) {
          candidate = match[0];
          break;
        }
      }
      if (candidate === null) {
        candidate = facts.length > 0 ? facts[facts.length - 1]!.content : null;
      }
    }

    if (candidate === null) return null;

    const checkerName = options?.goal?.checkerName?.toLowerCase() ?? "";
    const flagOnlyChecker =
      options?.goal?.checkerKind === "programmatic" &&
      (checkerName === "tsec-submit" ||
        checkerName.includes("flag") ||
        checkerName.includes("submit"));
    if (flagOnlyChecker && extractFlagTokens(candidate).length === 0) {
      return null;
    }

    return candidate;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve an asset reference from an agent's Fact.
   *
   * Agents name assets by id or by name. A name that matches nothing is
   * *registered* rather than rejected: discovering a host is exactly the
   * kind of thing an exploration agent should be able to report, and
   * dropping the Fact because the target was not yet in the table would
   * throw away the finding.
   *
   * The kind is inferred from the name when possible, so `10.0.0.5` becomes
   * a `host` and `example.com` a `domain`.
   */
  private resolveAsset(task: Task, reference: string, details?: AssetResolveDetails): Asset {
    const { graph } = this.options;
    const assets = graph.listTaskAssets(task.id);
    const cleanRef = reference.trim();

    const existing =
      assets.find((asset) => asset.id === cleanRef) ??
      assets.find((asset) => asset.name === cleanRef);
    const sanitized = sanitizeFactAssetDetails({
      assetName: existing?.name ?? cleanRef,
      assetKind: existing?.kind ?? inferAssetKind(cleanRef),
      ...(existing ? { existingMeta: existing.meta } : {}),
      ...(details?.factPath !== undefined ? { factPath: details.factPath } : {}),
      ...(details?.factContent !== undefined ? { factContent: details.factContent } : {}),
      ...(details?.product !== undefined ? { product: details.product } : {}),
      ...(details?.version !== undefined ? { version: details.version } : {}),
      ...(details?.banner !== undefined ? { banner: details.banner } : {}),
      ...(details?.components !== undefined ? { components: details.components } : {}),
    });
    const product = sanitized.product;
    const version = sanitized.version;
    const banner = sanitized.banner;
    const components = sanitized.components;

    if (existing) {
      const existingProd =
        typeof existing.meta["product"] === "string" ? existing.meta["product"].trim() : "";
      const existingVer =
        typeof existing.meta["version"] === "string" ? existing.meta["version"].trim() : "";
      const productPatch = product && existingProd !== product ? product : undefined;
      const versionPatch = version && existingVer !== version ? version : undefined;
      const bannerPatch = banner && existing.meta["banner"] !== banner ? banner : undefined;
      const extraComps = [...(components ?? [])];
      if (productPatch && existingProd) {
        extraComps.push({
          name: existingProd,
          ...(existingVer ? { version: existingVer } : {}),
        });
      }
      let componentsPatch: ReturnType<typeof mergeAssetComponents> | undefined;
      if (extraComps.length > 0) {
        const merged = mergeAssetComponents(existing.meta["components"], extraComps);
        if (JSON.stringify(merged) !== JSON.stringify(existing.meta["components"] ?? [])) {
          componentsPatch = merged;
        }
      }
      if (
        productPatch !== undefined ||
        versionPatch !== undefined ||
        bannerPatch !== undefined ||
        componentsPatch !== undefined
      ) {
        const updated = graph.updateAsset(existing.id, {
          ...(productPatch !== undefined ? { product: productPatch } : {}),
          ...(versionPatch !== undefined ? { version: versionPatch } : {}),
          ...(bannerPatch !== undefined ? { banner: bannerPatch } : {}),
          ...(componentsPatch !== undefined ? { components: componentsPatch } : {}),
        });
        if (
          productPatch !== undefined ||
          versionPatch !== undefined ||
          componentsPatch !== undefined
        ) {
          this.assetIntelSync.scheduleForTask(task.id, this.resolveTaskCategory(task.id));
        }
        return updated;
      }
      return existing;
    }

    const scopeToTask = Boolean(task.externalId) || graph.listTaskOwnedAssets(task.id).length > 0;

    // New asset — register it cleanly with optional product/version/banner fingerprint.
    const created = graph.createAsset({
      projectId: task.projectId,
      ...(scopeToTask ? { taskId: task.id } : {}),
      kind: inferAssetKind(cleanRef),
      name: cleanRef,
      state: "unknown",
      ...(product ? { product } : {}),
      ...(version ? { version } : {}),
      ...(banner ? { banner } : {}),
      ...(components && components.length > 0 ? { components } : {}),
    });
    if (product || (components && components.length > 0)) {
      this.assetIntelSync.scheduleForTask(task.id, this.resolveTaskCategory(task.id));
    } else {
      const resolvedCategory = this.resolveTaskCategory(task.id);
      this.assetEnricher.scheduleForAsset(created, {
        taskId: task.id,
        ...(resolvedCategory ? { category: resolvedCategory } : {}),
      });
    }
    return created;
  }

  private taskAssets(taskId: string): Asset[] {
    return this.options.graph.listTaskAssets(taskId);
  }

  /**
   * The Task's challenge category, when the platform recorded one.
   *
   * Set by the platform plugin at sync time (`TaskMeta.category`). It selects
   * the Subagent playbook — the difference between running `strings` on an
   * ELF and firing HTTP requests at a file server.
   */
  /**
   * Resolve the Task's challenge category from explicit metadata or general
   * structural cues across its origin and discovered Facts.
   */
  resolveTaskCategory(taskId: string): string | undefined {
    const { graph } = this.options;
    const task = graph.getTask(taskId);
    const facts = graph.listFacts(taskId);
    const originFact = facts.find((f) => f.path === "__origin__");
    return inferTaskCategory({
      meta: task?.meta,
      origin: originFact?.content ?? null,
      facts,
    });
  }

  private taskCategory(taskId: string): string | undefined {
    return this.resolveTaskCategory(taskId);
  }

  private inferAbortReason(entry: ActiveSubagent): TaskStopReason {
    if (entry.stopReason) return entry.stopReason;
    return this.options.graph.getTask(entry.taskId)?.status === "stopped"
      ? "task_stopped"
      : "goal_satisfied";
  }

  private stopReasonError(reason: TaskStopReason, entry?: ActiveSubagent): string | undefined {
    switch (reason) {
      case "task_stopped":
        return "任务已停止";
      case "task_paused":
        return "程序停止，任务已暂停";
      case "task_time_budget_exhausted":
        return "任务已达到软时间预算，结束本轮运行";
      case "task_hard_time_budget_exhausted":
        return "任务已达到硬时间预算上限，强制停止";
      case "task_soft_cost_budget_exhausted":
        return "任务已达到软费用/Token 预算，结束本轮运行";
      case "task_cost_budget_exhausted":
        return "任务已达到硬费用/Token 预算上限，强制停止";
      case "supervisor_terminated":
        return "被 Supervisor 终止：探索方向重复";
      case "supervisor_stalled":
        return "被 Supervisor 回收：探索长时间停滞";
      case "turn_budget_exhausted":
        return entry?.stopDetail ?? "被收敛回收：连续多步未产出新 Fact";
      case "llm_retry_exhausted":
        return "同任务 Agent LLM API 重试均失败，已中止本轮执行";
      case "llm_quota_exhausted":
        return "同任务 Agent 触发 LLM 配额/用量上限，已中止本轮执行";
      case "llm_auth_error":
        return "同任务 Agent 触发 LLM 鉴权失败，已中止本轮执行";
      case "llm_error":
        return "同任务 Agent 连续触发 LLM API 错误，已中止本轮执行";
      case "target_unavailable":
        return entry?.stopDetail ?? "靶机熔断：目标容器不可达或平台运行已结束";
      case "goal_satisfied":
        return undefined;
    }
  }

  private async finalizeInterruptedRun(options: {
    reason: "timeout" | TaskStopReason;
    entry: ActiveSubagent;
    possibility: PossibilityWithSources;
    agentKey: string;
    result: DispatchResult;
    shouldPersistRun: boolean;
    handle?: AgentSessionHandle;
    untrack?: () => void;
    runStarted: boolean;
    progressEntries: ProgressEntry[];
    pendingJudgments?: PendingJudgment[];
    fallbackConfirmedFactIds?: string[];
    lastText?: string;
    context?: AssembledContext;
    goals: Goal[];
    assets: PromptAsset[];
    workspace?: string;
    model?: string;
    modelRuntime?: ModelRuntime;
    thinkingLevel?: ThinkingLevel;
    emitAgentUpdate: () => void;
  }): Promise<DispatchResult> {
    const { graph, repos } = this.options;
    options.entry.finalizing = true;
    options.untrack?.();

    if (!graph.getTask(options.possibility.taskId)) {
      options.result.stopReason = options.reason;
      return options.result;
    }

    const rawTranscript = options.handle
      ? serializeSessionTranscript(options.handle, options.model ?? null)
      : undefined;
    const rawMessages = rawTranscript?.messages;
    let messages = rawMessages;
    let tokenUsage: TokenUsageSummary | undefined = rawTranscript?.tokenUsage;

    // If the session wrapped up cleanly during the pre-stop Fact grace window without aborting,
    // commit any final JSON submission in `lastText` before concluding or releasing.
    const completedGraceCleanly =
      Boolean(options.entry.pendingForceStopReason) && !options.entry.controller.signal.aborted;
    if (completedGraceCleanly && options.lastText?.trim()) {
      if (options.context) {
        graph.markSeen(options.agentKey, options.context.seenFactIds);
      }
      await this.commitCandidates(
        options.result,
        options.possibility,
        options.lastText,
        options.fallbackConfirmedFactIds ?? [],
      );
    }

    if (options.pendingJudgments?.length && options.reason !== "goal_satisfied") {
      await this.commitPendingJudgments(
        options.result,
        options.pendingJudgments,
        options.possibility,
      );
    }

    const priorInterruptedRuns = repos.agentRuns
      .listByTask(options.possibility.taskId)
      .filter(
        (run) =>
          run.id !== options.agentKey &&
          run.possibilityId === options.possibility.id &&
          (run.status === "failed" || run.status === "timeout"),
      ).length;
    const hadActionableHistory = hasInterruptedHistory({
      messages: rawMessages ?? [],
      progressEntries: options.progressEntries,
      lastText: options.lastText,
    });
    const shouldConcludeInsteadOfRelease =
      (options.reason === "turn_budget_exhausted" && hadActionableHistory) ||
      (priorInterruptedRuns >= 1 && options.reason === "supervisor_stalled");

    this.concludeOrReleasePossibility(
      options.possibility.id,
      options.result,
      options.fallbackConfirmedFactIds ?? [],
      shouldConcludeInsteadOfRelease
        ? {
            concludeOnEmpty: {
              agentKey: options.agentKey,
              lastText: options.lastText,
            },
          }
        : {},
    );

    // If an interrupted run (timeout, pause, budget, LLM fault) concluded the Possibility
    // only to anchor intermediate positive Facts in the causal graph (without passing a Goal
    // or declaring downstream handoff possibilities), automatically declare a ready continuation
    // Possibility wired from the discovered Facts so the exploration path stays alive in `open`.
    const isResumableInterruption =
      options.reason === "timeout" ||
      options.reason === "task_paused" ||
      options.reason === "task_stopped" ||
      options.reason === "task_time_budget_exhausted" ||
      options.reason === "task_soft_cost_budget_exhausted" ||
      options.reason === "llm_retry_exhausted" ||
      options.reason === "llm_quota_exhausted" ||
      options.reason === "llm_auth_error" ||
      options.reason === "llm_error";
    const positiveCommitted = options.result.committed.filter((f) => {
      const p = f.path.trim().toLowerCase();
      return !p.startsWith("negative/") && !p.startsWith("blocked/") && !p.startsWith("infra/");
    });
    const storedAfterConclude = graph.getPossibility(options.possibility.id);
    const hasPassedVerdict = options.pendingJudgments?.some((v) => v.passed) ?? false;
    if (
      isResumableInterruption &&
      storedAfterConclude?.toFactId &&
      positiveCommitted.length > 0 &&
      options.result.newPossibilities.length === 0 &&
      !hasPassedVerdict &&
      !this.areAllTaskGoalsCovered(options.possibility.taskId)
    ) {
      const contMatch = /^\[断点续接(?:#(\d+))?\]\s*(.*)$/s.exec(
        options.possibility.description.trim(),
      );
      const prevDepth = contMatch ? Number(contMatch[1] ?? "1") || 1 : 0;
      if (prevDepth < 3) {
        const nextDepth = prevDepth + 1;
        const baseDesc = (contMatch?.[2] ?? options.possibility.description).trim();
        const latestFactSummary = positiveCommitted
          .slice(-2)
          .map((f) => `[${f.id.slice(0, 8)}] ${f.content.slice(0, 80)}`)
          .join("；");
        const existingSources =
          Array.isArray(options.possibility.sources) && options.possibility.sources.length > 0
            ? options.possibility.sources
            : repos.possibilities.listSources(options.possibility.id);
        const contSources = Array.from(
          new Set([...existingSources, ...positiveCommitted.map((f) => f.id)]),
        );
        const contDesc = `[断点续接#${nextDepth}] ${baseDesc}（前序已获事实：${latestFactSummary}，请直接从断点继续验证）`;
        try {
          const contPos = graph.declarePossibility({
            taskId: options.possibility.taskId,
            description: contDesc,
            from: contSources,
            path: options.possibility.path,
            creator: options.agentKey,
            ...(options.possibility.costProfile
              ? { costProfile: options.possibility.costProfile }
              : {}),
          });
          options.result.newPossibilities.push(contPos);
        } catch {
          // Best-effort: duplicate or deleted task must not fail finalization.
        }
      }
    }

    const factIds = options.result.committed.map((f) => f.id);
    const spawnedPossibilityIds = options.result.newPossibilities.map((p) => p.id);
    options.result.stopReason = options.reason;

    if (options.reason === "timeout") {
      this.log("warn", `agent ${options.agentKey} timed out`);
      if (options.shouldPersistRun) {
        repos.agentRuns.update(options.agentKey, {
          status: "timeout",
          finishedAt: now(),
          error: "timeout",
          factIds,
          spawnedPossibilityIds,
          ...(messages ? { messages } : {}),
          ...(tokenUsage ? { tokenUsage } : {}),
        });
        options.emitAgentUpdate();
      }
      return options.result;
    }

    const errMsg = this.stopReasonError(options.reason, options.entry);
    if (errMsg) {
      options.result.error = errMsg;
      if (options.reason !== "task_stopped") {
        this.log("warn", `agent ${options.agentKey}: ${errMsg}`);
      }
      if (options.shouldPersistRun) {
        repos.agentRuns.update(options.agentKey, {
          status: "failed",
          finishedAt: now(),
          error: errMsg,
          factIds,
          spawnedPossibilityIds,
          ...(messages ? { messages } : {}),
          ...(tokenUsage ? { tokenUsage } : {}),
        });
        options.emitAgentUpdate();
      }
      return options.result;
    }

    this.log("info", `agent ${options.agentKey} 因任务达成 Goal 已提前停止`);
    if (options.shouldPersistRun) {
      repos.agentRuns.update(options.agentKey, {
        status: "completed",
        finishedAt: now(),
        error: null,
        factIds,
        spawnedPossibilityIds,
        ...(messages ? { messages } : {}),
        ...(tokenUsage ? { tokenUsage } : {}),
      });
      options.emitAgentUpdate();
    }
    return options.result;
  }

  /** Run a prompt with timeout and cooperative abort handling. */
  private async awaitPrompt(
    promise: Promise<string>,
    timeoutMs: number,
    handle: { abort(): Promise<void>; lastText(): string | undefined },
    entry: { controller: AbortController; stopReason?: TaskStopReason | "timeout" },
    result: { timedOut: boolean },
    onTimeoutCheckMercy?: () => number,
  ): Promise<string> {
    // Prevent unhandled rejections if the underlying prompt rejects after timeout/abort wins.
    promise.catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const timeout = new Promise<never>((_resolve, reject) => {
      const armTimer = (waitMs: number): void => {
        timer = setTimeout(() => {
          if (typeof onTimeoutCheckMercy === "function") {
            const extraMs = Math.max(0, Math.floor(onTimeoutCheckMercy()));
            if (extraMs > 0) {
              armTimer(extraMs);
              return;
            }
          }
          result.timedOut = true;
          reject(new Error("timeout"));
        }, waitMs);
      };
      armTimer(timeoutMs);
    });

    const aborted = new Promise<string>((resolve) => {
      let abortSettled = false;
      const finishAbort = (): void => {
        if (abortSettled) return;
        abortSettled = true;
        resolve(handle.lastText() ?? "");
      };
      onAbort = () => {
        const graceTimer = setTimeout(finishAbort, 2_000);
        graceTimer.unref?.();
        void handle
          .abort()
          .catch(() => undefined)
          .finally(() => {
            clearTimeout(graceTimer);
            finishAbort();
          });
      };
      if (entry.controller.signal.aborted) {
        onAbort();
      } else {
        entry.controller.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    try {
      return await Promise.race([promise, timeout, aborted]);
    } catch (error) {
      if (result.timedOut || entry.stopReason || entry.controller.signal.aborted) {
        await handle.abort().catch(() => undefined);
        return handle.lastText() ?? "";
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) entry.controller.signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Infer an Asset's kind from its name.
 *
 * A heuristic, but a useful one: it lets the UI group assets sensibly
 * without the agent having to declare a kind.
 */
export function inferAssetKind(name: string): AssetKind {
  if (/^https?:\/\//i.test(name)) return "url";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return "host";
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(name)) {
    return "domain";
  }
  if (name.includes(":")) return "service";
  return "host";
}

function summarizeBashCommand(command: string): string {
  const collapsed = command.replace(/\s+/g, " ").trim();
  return collapsed.length <= 80 ? collapsed : `${collapsed.slice(0, 77)}...`;
}

function lastAssistantStopReason(
  session: { messages?: readonly unknown[] } | undefined,
): string | undefined {
  const messages = session?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    if (msg["role"] !== "assistant") continue;
    return typeof msg["stopReason"] === "string" ? msg["stopReason"] : undefined;
  }
  return undefined;
}

function extractCompletionSummaryNote(lastText?: string): string {
  if (!lastText) return "";
  const stripped = lastText
    .replace(/```json[\s\S]*?```/gi, "")
    .replace(/\{[\s\S]*"facts"[\s\S]*\}\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length < 6 || stripped === "{}") return "";
  return stripped.length > 180 ? `${stripped.slice(0, 177)}...` : stripped;
}

function computeSessionTotalTokens(messages: readonly unknown[]): number {
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const usage = (msg as { usage?: unknown }).usage;
    if (!usage || typeof usage !== "object") continue;
    const u = usage as Record<string, unknown>;
    if (typeof u["totalTokens"] === "number" && Number.isFinite(u["totalTokens"])) {
      total += Math.max(0, u["totalTokens"]);
      continue;
    }
    const num = (key: string): number => {
      const val = u[key];
      return typeof val === "number" && Number.isFinite(val) ? Math.max(0, val) : 0;
    };
    total += num("input") + num("output") + num("cacheRead") + num("cacheWrite");
  }
  return total;
}
