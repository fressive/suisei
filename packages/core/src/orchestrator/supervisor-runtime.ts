import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GraphService } from "../graph/graph-service.ts";
import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { LlmSupervisor } from "../supervisor/llm-supervisor.ts";
import {
  decide,
  extractTargetInstanceKeys,
  findHistoricalDuplicate,
  isDeepExploitStagePath,
  originFactIds,
  shouldSkipDuplicateAtDispatch,
  type SupervisorDecision,
  type SupervisorInput,
} from "../supervisor/supervisor.ts";
import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Fact,
  PossibilityWithSources,
} from "../types.ts";
import { Orchestrator, type TaskStopReason } from "./orchestrator.ts";
import {
  evaluateFreezeEligibility,
  type FreezeEligibilityResult,
} from "./breakthrough-pruning.ts";
import type { WorkspaceManager } from "./workspace.ts";

/**
 * SupervisorRuntime — applies the supervisor's decisions to the graph and
 * active Subagents, persists supervision traces to `agent_runs`, and escalates
 * ambiguous cases to the Pi `supervisor-agent` on demand.
 *
 * The pure decision logic lives in `supervisor/supervisor.ts`; this class
 * handles orchestration side-effects, transcript visibility, and live aborts.
 */

export interface SupervisorRuntimeOptions {
  graph: GraphService;
  orchestrator: Orchestrator;
  repos?: Repositories;
  workspaces?: WorkspaceManager;
  llmSupervisor?: LlmSupervisor;
  /** How long an agent may go without a heartbeat before it is stalled. */
  stallThresholdMs?: number;
  /**
   * How long an agent may go without updating `lastSeenAt` before the
   * watchdog invokes the Pi LLM supervisor to read `progress.log` (if configured).
   */
  progressReviewAfterMs?: number;
  /**
   * How long an active line may run without committing any new Fact before the
   * watchdog wakes the LLM supervisor to evaluate unproductive spinning (default 5 min).
   */
  noFactReviewAfterMs?: number;
  /** Minimum overlap score before two lines are considered duplicates. */
  overlapThreshold?: number;
  /** Lower overlap bound for gray-zone semantic review. */
  grayZoneThreshold?: number;
  /**
   * Check already-running Subagents for duplicate overlap and terminate redundant ones.
   * Disabled by default (`false`) since pre-dispatch deduplication + A* cost scheduling
   * prevent overlapping picks without wasting running Subagents mid-flight.
   */
  checkActiveDuplicates?: boolean;
  onAgentUpdate?: (run: AgentRunRecord) => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface SupervisorInspectOptions {
  trigger?: "round" | "watchdog";
  round?: number;
  parentAgentId?: string | null;
  preferredDispatch?: string[];
  /**
   * When true and `preferredDispatch` matches at least one open Possibility,
   * Supervisor avoids forcefully backfilling other open directions Planner chose not to run.
   */
  respectPreferredDispatch?: boolean;
  maxDispatch?: number;
  enableLlm?: boolean;
  nowMs?: number;
  signal?: AbortSignal;
}

export interface DroppedCandidate {
  id: string;
  description: string;
  reason: string;
}

export interface SupervisorInspectResult {
  decision: SupervisorDecision;
  candidates: PossibilityWithSources[];
  droppedDuplicates: DroppedCandidate[];
  escalatedToLlm: boolean;
  agentId?: string;
}

export class SupervisorRuntime {
  private readonly graph: GraphService;
  private readonly orchestrator: Orchestrator;
  private readonly repos: Repositories | undefined;
  private readonly workspaces: WorkspaceManager | undefined;
  private readonly llmSupervisor: LlmSupervisor | undefined;
  private readonly stallThresholdMs: number | undefined;
  private readonly progressReviewAfterMs: number;
  private readonly noFactReviewAfterMs: number;
  private readonly overlapThreshold: number;
  private readonly grayZoneThreshold: number;
  private readonly checkActiveDuplicates: boolean;
  private readonly onAgentUpdate: ((run: AgentRunRecord) => void) | undefined;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly lastLlmSignatureByTask = new Map<string, string>();
  private readonly suppressedDuplicatesByTask = new Map<string, Set<string>>();
  private readonly steeredNoFactWarnedAt = new Map<string, number>();
  private readonly woundDownByTask = new Map<string, Set<string>>();

  constructor(options: SupervisorRuntimeOptions) {
    this.graph = options.graph;
    this.orchestrator = options.orchestrator;
    this.repos = options.repos;
    this.workspaces = options.workspaces;
    this.llmSupervisor = options.llmSupervisor;
    this.stallThresholdMs = options.stallThresholdMs;
    this.progressReviewAfterMs = options.progressReviewAfterMs ?? 5 * 60 * 1000;
    this.noFactReviewAfterMs = options.noFactReviewAfterMs ?? 8 * 60 * 1000;
    this.overlapThreshold = options.overlapThreshold ?? 0.5;
    this.grayZoneThreshold = options.grayZoneThreshold ?? 0.3;
    this.checkActiveDuplicates = options.checkActiveDuplicates ?? false;
    this.onAgentUpdate = options.onAgentUpdate;
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  /**
   * Synchronous rule-only inspection for callers that do not need LLM fallback
   * or pre-dispatch deduplication.
   */
  supervise(taskId: string): SupervisorDecision {
    const allPossibilities = this.graph.listPossibilities(taskId);
    const active = allPossibilities.filter((p) => p.owner && !p.toFactId && !p.toGoalId);
    const open = allPossibilities.filter(
      (p) => !p.owner && !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
    );
    const facts = this.graph.listFacts(taskId);
    const goals = this.graph.listGoals(taskId);

    const input: SupervisorInput = {
      taskId,
      active,
      openPossibilities: open,
      goals,
      facts,
      grayZoneThreshold: this.grayZoneThreshold,
      skipActiveOverlap: !this.checkActiveDuplicates,
      ...(this.stallThresholdMs !== undefined ? { stallThresholdMs: this.stallThresholdMs } : {}),
    };

    const decision = decide(input, this.overlapThreshold);
    this.applyDecision(taskId, active, decision);
    return decision;
  }

  /**
   * Full supervision pass: runs structural rules, optionally deduplicates
   * candidates before dispatch, escalates gray-zone/stall cases to the Pi
   * `supervisor-agent` when configured, aborts/releases lines, and persists
   * an `agent_runs` trace so Supervisor activity is visible in the UI & logs.
   */
  async inspect(
    taskId: string,
    options: SupervisorInspectOptions = {},
  ): Promise<SupervisorInspectResult> {
    const trigger = options.trigger ?? "round";
    if (trigger === "round" && options.round === 1) {
      this.lastLlmSignatureByTask.delete(taskId);
      this.suppressedDuplicatesByTask.delete(taskId);
      this.woundDownByTask.delete(taskId);
    }
    const nowMs = options.nowMs ?? Date.now();
    const task = this.graph.getTask(taskId);
    const allPossibilities = this.graph.listPossibilities(taskId);
    const facts = this.graph.listFacts(taskId);
    const goals = this.graph.listGoals(taskId);
    const progressLog = this.readProgressLog(taskId);

    const active = allPossibilities.filter((p) => p.owner && !p.toFactId && !p.toGoalId);
    const open = allPossibilities.filter(
      (p) => !p.owner && !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
    );

    const ruleDecision = decide(
      {
        taskId,
        active,
        openPossibilities: open,
        goals,
        facts,
        progressLog,
        grayZoneThreshold: this.grayZoneThreshold,
        skipActiveOverlap: !this.checkActiveDuplicates,
        nowMs,
        ...(this.stallThresholdMs !== undefined ? { stallThresholdMs: this.stallThresholdMs } : {}),
      },
      this.overlapThreshold,
    );

    const liveAfterRule = active.filter(
      (p) => !ruleDecision.terminate.includes(p.id) && !ruleDecision.stalled.includes(p.id),
    );

    const dispatchSelection =
      options.maxDispatch !== undefined
        ? this.selectDistinctForDispatch(
            taskId,
            allPossibilities,
            options.preferredDispatch ?? [],
            options.maxDispatch,
            facts,
            liveAfterRule,
            Boolean(options.respectPreferredDispatch),
          )
        : { selected: [] as PossibilityWithSources[], droppedDuplicates: [] as DroppedCandidate[] };

    const lastFactByOwnerMs = new Map<string, number>();
    for (const fact of facts) {
      if (!fact.discoveredBy) continue;
      const ts = Date.parse(fact.createdAt);
      if (Number.isNaN(ts)) continue;
      const prev = lastFactByOwnerMs.get(fact.discoveredBy);
      if (prev === undefined || ts > prev) {
        lastFactByOwnerMs.set(fact.discoveredBy, ts);
      }
    }
    const noFactDurationByPossibility = new Map<string, number>();
    let maxNoFactDurationMs = 0;
    for (const p of liveAfterRule) {
      if (!p.owner) continue;
      const claimedMs = Date.parse(p.claimedAt ?? p.createdAt);
      const factMs = lastFactByOwnerMs.get(p.owner);
      const anchorMs =
        factMs !== undefined && !Number.isNaN(claimedMs)
          ? Math.max(claimedMs, factMs)
          : (factMs ?? claimedMs);
      if (!Number.isNaN(anchorMs)) {
        const ageMs = Math.max(0, nowMs - anchorMs);
        noFactDurationByPossibility.set(p.id, ageMs);
        if (ageMs > maxNoFactDurationMs) {
          maxNoFactDurationMs = ageMs;
        }
      }
    }
    const needsNoFactReview =
      this.noFactReviewAfterMs > 0 && maxNoFactDurationMs > this.noFactReviewAfterMs;

    const execStatsById = new Map<
      string,
      ReturnType<NonNullable<Orchestrator["getActiveExecutionStats"]>>
    >();
    for (const p of liveAfterRule) {
      const stats = this.orchestrator.getActiveExecutionStats?.(taskId, p.id, nowMs);
      if (stats) execStatsById.set(p.id, stats);
    }

    const needsProgressReview =
      needsNoFactReview ||
      (Boolean(progressLog.trim()) &&
        liveAfterRule.some((p) => {
          if (execStatsById.get(p.id)?.isActive) return false;
          const seen = p.lastSeenAt ? Date.parse(p.lastSeenAt) : Date.parse(p.createdAt);
          return !Number.isNaN(seen) && nowMs - seen > this.progressReviewAfterMs;
        }));

    const noFactBucket = needsNoFactReview
      ? Math.floor(maxNoFactDurationMs / Math.max(1, this.progressReviewAfterMs))
      : 0;
    const llmSignature = [
      options.round ?? 0,
      active.map((p) => p.id).join(","),
      ruleDecision.ambiguousPairs?.map((p) => `${p.aId}:${p.bId}`).join(",") ?? "",
      ruleDecision.unaddressedGoals.join(","),
      needsProgressReview ? "prog" : "",
      noFactBucket > 0 ? `nf:${noFactBucket}` : "",
    ].join("|");

    const wantsLlm =
      options.enableLlm !== false &&
      Boolean(this.llmSupervisor) &&
      Boolean(task) &&
      ((ruleDecision.ambiguousPairs?.length ?? 0) > 0 ||
        needsProgressReview ||
        (ruleDecision.unaddressedGoals.length > 0 && active.length > 0)) &&
      this.lastLlmSignatureByTask.get(taskId) !== llmSignature;

    const hasIntervention =
      ruleDecision.terminate.length > 0 ||
      ruleDecision.stalled.length > 0 ||
      ruleDecision.replan ||
      ruleDecision.unaddressedGoals.length > 0 ||
      dispatchSelection.droppedDuplicates.length > 0;

    const repos = this.repos;
    const shouldPersist = Boolean(
      repos?.tasks.get(taskId) && (trigger === "round" || hasIntervention || wantsLlm),
    );
    const agentId = shouldPersist ? newId("sup") : undefined;

    const emitUpdate = (): void => {
      if (!repos || !agentId) return;
      const latest = repos.agentRuns.get(agentId);
      if (latest) this.onAgentUpdate?.(latest);
    };

    const inspectionSummary = formatInspectionPromptSummary({
      trigger,
      round: options.round,
      active,
      open,
      candidates: dispatchSelection.selected,
      droppedDuplicates: dispatchSelection.droppedDuplicates,
      ruleDecision,
      wantsLlm,
    });

    const initialMessages: AgentTranscriptMessage[] = [
      {
        role: "user",
        timestamp: nowMs,
        blocks: [{ type: "text", text: inspectionSummary }],
      },
    ];

    if (repos && agentId) {
      repos.agentRuns.create({
        id: agentId,
        taskId,
        kind: "supervisor",
        parentAgentId: options.parentAgentId ?? null,
        possibilityId: null,
        possibilityDescription:
          trigger === "round" ? `第 ${options.round ?? "?"} 轮监督巡检` : "后台 Watchdog 巡检",
        possibilityPath: null,
        derivedFromCreator: null,
        round: options.round ?? null,
        model: wantsLlm ? null : "rule-engine",
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: initialMessages,
      });
      emitUpdate();
    }

    let finalDecision: SupervisorDecision = ruleDecision;
    let escalatedToLlm = false;
    let llmMessages: AgentTranscriptMessage[] = [];
    let resolvedModel: string | null = "rule-engine";

    if (wantsLlm && this.llmSupervisor && task && !options.signal?.aborted) {
      this.lastLlmSignatureByTask.set(taskId, llmSignature);
      try {
        const activeExecutionHints: Record<string, string> = {};
        for (const p of active) {
          const hintParts: string[] = [];
          const cmdHint = this.orchestrator.getActiveExecutionHint?.(taskId, p.id, nowMs);
          if (cmdHint) hintParts.push(cmdHint);
          const stats = execStatsById.get(p.id);
          if (stats) {
            if (
              !cmdHint &&
              stats.lastToolName &&
              stats.lastToolAgoMs !== undefined &&
              stats.lastToolAgoMs <= 120_000
            ) {
              hintParts.push(`recentTool=${stats.lastToolName}(${Math.round(stats.lastToolAgoMs / 1000)}s前)`);
            }
            hintParts.push(`tools=${stats.toolCalls}`, `facts=${stats.committedFacts}`);
          }
          const noFactMs = noFactDurationByPossibility.get(p.id);
          if (noFactMs !== undefined && noFactMs > this.noFactReviewAfterMs) {
            hintParts.push(`noNewFactFor=${Math.round(noFactMs / 1000)}s`);
          }
          if (hintParts.length > 0) {
            activeExecutionHints[p.id] = hintParts.join(" | ");
          }
        }
        const verdict = await this.llmSupervisor.review({
          taskId,
          taskTitle: task.title,
          goals,
          active,
          openPossibilities: open,
          facts,
          ruleDecision,
          progressLog,
          ...(Object.keys(activeExecutionHints).length > 0 ? { activeExecutionHints } : {}),
          ...(options.round !== undefined ? { round: options.round } : {}),
          ...(agentId ? { agentId } : {}),
          ...(options.parentAgentId !== undefined ? { parentAgentId: options.parentAgentId } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        escalatedToLlm = true;
        llmMessages = verdict.messages;
        if (verdict.model) {
          resolvedModel = verdict.model;
        }
        finalDecision = mergeDecisions(ruleDecision, verdict, active.length);
        finalDecision = this.applyLlmGuardrails({
          taskId,
          active,
          ruleDecision,
          merged: finalDecision,
          lastFactByOwnerMs,
          noFactDurationByPossibility,
          execStatsById,
          nowMs,
        });
      } catch (error) {
        if (!options.signal?.aborted) {
          this.log(
            "warn",
            `Supervisor LLM 语义复核未运行，沿用规则结论: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    if (options.signal?.aborted) {
      if (repos && agentId) {
        repos.agentRuns.update(agentId, {
          model: wantsLlm ? resolvedModel : "rule-engine",
          status: "failed",
          finishedAt: now(),
          error: "程序停止，任务已暂停",
          messages: [...initialMessages, ...llmMessages],
        });
        emitUpdate();
      }
      return {
        decision: ruleDecision,
        candidates: [],
        droppedDuplicates: dispatchSelection.droppedDuplicates,
        escalatedToLlm,
        ...(agentId ? { agentId } : {}),
      };
    }

    // Apply terminations & stalls (both graph release and live Subagent abort).
    this.applyDecision(taskId, active, finalDecision);

    if (
      trigger === "round" ||
      escalatedToLlm ||
      hasIntervention ||
      finalDecision !== ruleDecision
    ) {
      const prefix =
        trigger === "round"
          ? `Supervisor 第 ${options.round ?? "?"} 轮巡检`
          : "Supervisor Watchdog";
      const dispatchNote =
        options.maxDispatch !== undefined
          ? `，待派发 ${dispatchSelection.selected.length} 条${
              dispatchSelection.droppedDuplicates.length > 0
                ? `（去重跳过 ${dispatchSelection.droppedDuplicates.length} 条）`
                : ""
            }`
          : "";
      this.log(
        finalDecision.terminate.length > 0 || finalDecision.stalled.length > 0 ? "warn" : "info",
        `${prefix}: 活跃 ${active.length} 条${dispatchNote} — ${finalDecision.reasoning}`,
      );
    }

    if (repos && agentId) {
      const outcomeSummary = formatDecisionSummary(
        finalDecision,
        dispatchSelection.selected,
        dispatchSelection.droppedDuplicates,
        escalatedToLlm,
      );
      const finalMessages: AgentTranscriptMessage[] =
        llmMessages.length > 0
          ? [
              ...initialMessages,
              ...llmMessages,
              {
                role: "assistant",
                timestamp: Date.now(),
                blocks: [{ type: "text", text: outcomeSummary }],
              },
            ]
          : [
              ...initialMessages,
              {
                role: "assistant",
                timestamp: Date.now(),
                blocks: [{ type: "text", text: outcomeSummary }],
              },
            ];

      repos.agentRuns.update(agentId, {
        model: resolvedModel,
        status: "completed",
        finishedAt: now(),
        error: null,
        claimedGoalIds: finalDecision.unaddressedGoals,
        messages: finalMessages,
      });
      emitUpdate();
    }

    return {
      decision: finalDecision,
      candidates: dispatchSelection.selected,
      droppedDuplicates: dispatchSelection.droppedDuplicates,
      escalatedToLlm,
      ...(agentId ? { agentId } : {}),
    };
  }

  /**
   * Event-driven Supervisor adjudication when a verified Breakthrough Fact appears:
   * evaluates non-breakthrough open/active lines under strict multi-flag & unexplored-asset
   * guardrails, parks obsolete open lines as reversible `dormant`, gracefully steers
   * non-essential active lines to wrap up, and never touches protected or preserved lines.
   */
  async adjudicateBreakthroughPivot(
    taskId: string,
    options: {
      round?: number;
      parentAgentId?: string | null;
      exhaustedBreakthroughIds?: ReadonlySet<string>;
      retractedFactIds?: ReadonlySet<string>;
      expectedFlagCount?: number;
      acceptedFlagCount?: number;
      enableLlm?: boolean;
      nowMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    decision: SupervisorDecision;
    eligibility: FreezeEligibilityResult;
    frozenOpenIds: string[];
    woundDownActiveIds: string[];
    terminatedActiveIds: string[];
    preservedIds: string[];
    escalatedToLlm: boolean;
    agentId?: string;
  }> {
    const nowMs = options.nowMs ?? Date.now();
    const task = this.graph.getTask(taskId);
    const allPossibilities = this.graph.listPossibilities(taskId);
    const facts = this.graph.listFacts(taskId);
    const goals = this.graph.listGoals(taskId);
    const progressLog = this.readProgressLog(taskId);

    const lastFactByOwnerMs = new Map<string, number>();
    for (const fact of facts) {
      if (!fact.discoveredBy) continue;
      const ts = Date.parse(fact.createdAt);
      if (Number.isNaN(ts)) continue;
      const prev = lastFactByOwnerMs.get(fact.discoveredBy);
      if (prev === undefined || ts > prev) lastFactByOwnerMs.set(fact.discoveredBy, ts);
    }

    const eligibility = evaluateFreezeEligibility({
      possibilities: allPossibilities,
      facts,
      goals,
      ...(options.exhaustedBreakthroughIds
        ? { exhaustedBreakthroughIds: options.exhaustedBreakthroughIds }
        : {}),
      ...(options.retractedFactIds ? { retractedFactIds: options.retractedFactIds } : {}),
      ...(options.expectedFlagCount !== undefined
        ? { expectedFlagCount: options.expectedFlagCount }
        : {}),
      ...(options.acceptedFlagCount !== undefined
        ? { acceptedFlagCount: options.acceptedFlagCount }
        : {}),
      lastFactByOwnerMs,
      nowMs,
    });

    const eligibleOpenIds = eligibility.eligibleOpen.map((p) => p.id);
    const eligibleActiveIds = eligibility.eligibleActive.map((p) => p.id);
    const emptyDecision: SupervisorDecision = {
      terminate: [],
      keep: [],
      stalled: [],
      freezeOpen: [],
      windDownActive: [],
      preserveIds: [],
      replan: false,
      unaddressedGoals: [],
      reasoning: "当前无需要冻结裁决的非突破旁路分支",
    };

    if (
      eligibility.lineage.activeBreakthroughIds.size === 0 ||
      (eligibleOpenIds.length === 0 && eligibleActiveIds.length === 0)
    ) {
      return {
        decision: emptyDecision,
        eligibility,
        frozenOpenIds: [],
        woundDownActiveIds: [],
        terminatedActiveIds: [],
        preservedIds: [],
        escalatedToLlm: false,
      };
    }

    const active = allPossibilities.filter((p) => p.owner && !p.toFactId && !p.toGoalId);
    const open = allPossibilities.filter(
      (p) => !p.owner && !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
    );
    const activeById = new Map(active.map((p) => [p.id, p]));
    const openById = new Map(open.map((p) => [p.id, p]));

    const woundDownSet = this.woundDownByTask.get(taskId) ?? new Set<string>();
    this.woundDownByTask.set(taskId, woundDownSet);

    const ruleDecision: SupervisorDecision = {
      terminate: [],
      keep: [...eligibility.protectedIds],
      stalled: [],
      freezeOpen: eligibleOpenIds,
      windDownActive: eligibleActiveIds.filter((id) => !woundDownSet.has(id)),
      preserveIds: [...eligibility.protectedIds],
      replan: false,
      unaddressedGoals: [],
      reasoning: `规则默认按突破 Fact (${eligibility.lineage.activeBreakthroughFacts.map((f) => f.id.slice(0, 8)).join(",")}) 冻结 ${eligibleOpenIds.length} 条旁路 Open 方向并引导 ${eligibleActiveIds.length} 条非突破活跃线优雅收尾`,
    };

    const repos = this.repos;
    const shouldPersist = Boolean(repos?.tasks.get(taskId));
    const agentId = shouldPersist ? newId("sup") : undefined;
    const emitUpdate = (): void => {
      if (!repos || !agentId) return;
      const latest = repos.agentRuns.get(agentId);
      if (latest) this.onAgentUpdate?.(latest);
    };

    const wantsLlm =
      options.enableLlm !== false &&
      Boolean(this.llmSupervisor) &&
      Boolean(task) &&
      !options.signal?.aborted;

    const initialSummary = [
      `[Supervisor 突破聚焦裁决 (Breakthrough Pivot)]`,
      `- 突破 Fact: ${eligibility.lineage.activeBreakthroughFacts.map((f) => `${f.id.slice(0, 8)}(${f.path})`).join(", ")}`,
      `- 可裁决 open (${eligibleOpenIds.length}): ${eligibleOpenIds.map((id) => id.slice(0, 8)).join(", ") || "无"}`,
      `- 可裁决活跃 (${eligibleActiveIds.length}): ${eligibleActiveIds.map((id) => id.slice(0, 8)).join(", ") || "无"}`,
      `- 受保护不可冻结 (${eligibility.protectedIds.size}): ${[...eligibility.protectedIds].map((id) => id.slice(0, 8)).join(", ") || "无"}`,
    ].join("\n");

    const initialMessages: AgentTranscriptMessage[] = [
      { role: "user", timestamp: nowMs, blocks: [{ type: "text", text: initialSummary }] },
    ];

    if (repos && agentId) {
      repos.agentRuns.create({
        id: agentId,
        taskId,
        kind: "supervisor",
        parentAgentId: options.parentAgentId ?? null,
        possibilityId: null,
        possibilityDescription: "突破聚焦裁决 (Breakthrough Pivot)",
        possibilityPath: null,
        derivedFromCreator: null,
        round: options.round ?? null,
        model: wantsLlm ? null : "rule-engine",
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: initialMessages,
      });
      emitUpdate();
    }

    let finalDecision: SupervisorDecision = ruleDecision;
    let escalatedToLlm = false;
    let llmMessages: AgentTranscriptMessage[] = [];
    let resolvedModel: string | null = "rule-engine";

    if (wantsLlm && this.llmSupervisor && task) {
      try {
        const activeExecutionHints: Record<string, string> = {};
        for (const p of active) {
          const hintParts: string[] = [];
          const cmdHint = this.orchestrator.getActiveExecutionHint?.(taskId, p.id, nowMs);
          if (cmdHint) hintParts.push(cmdHint);
          const stats = this.orchestrator.getActiveExecutionStats?.(taskId, p.id, nowMs);
          if (stats) {
            hintParts.push(`tools=${stats.toolCalls}`, `facts=${stats.committedFacts}`);
          }
          if (hintParts.length > 0) activeExecutionHints[p.id] = hintParts.join(" | ");
        }
        const verdict = await this.llmSupervisor.review({
          taskId,
          taskTitle: task.title,
          goals,
          active,
          openPossibilities: open,
          facts,
          ruleDecision,
          progressLog,
          breakthroughPivot: {
            breakthroughFacts: eligibility.lineage.activeBreakthroughFacts,
            protectedIds: [...eligibility.protectedIds],
            eligibleOpenIds,
            eligibleActiveIds,
          },
          ...(Object.keys(activeExecutionHints).length > 0 ? { activeExecutionHints } : {}),
          ...(options.round !== undefined ? { round: options.round } : {}),
          ...(agentId ? { agentId } : {}),
          ...(options.parentAgentId !== undefined ? { parentAgentId: options.parentAgentId } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        escalatedToLlm = true;
        llmMessages = verdict.messages;
        if (verdict.model) resolvedModel = verdict.model;

        const eligibleOpenSet = new Set(eligibleOpenIds);
        const eligibleActiveSet = new Set(eligibleActiveIds);
        const preserveSet = new Set([
          ...eligibility.protectedIds,
          ...(verdict.preserveIds ?? []).filter(
            (id) => eligibleOpenSet.has(id) || eligibleActiveSet.has(id),
          ),
        ]);
        const freezeOpen = (verdict.freezeOpen ?? []).filter(
          (id) => eligibleOpenSet.has(id) && !preserveSet.has(id),
        );
        const rawTerminate = (verdict.terminate ?? []).filter(
          (id) => eligibleActiveSet.has(id) && !preserveSet.has(id),
        );
        const downgradedToWindDown: string[] = [];
        const terminateActive: string[] = [];
        for (const id of rawTerminate) {
          if (eligibility.recentPositiveActiveIds.has(id)) {
            downgradedToWindDown.push(id);
          } else {
            terminateActive.push(id);
          }
        }
        const windDownActive = Array.from(
          new Set([
            ...(verdict.windDownActive ?? []).filter(
              (id) =>
                eligibleActiveSet.has(id) &&
                !preserveSet.has(id) &&
                !terminateActive.includes(id),
            ),
            ...downgradedToWindDown,
          ]),
        );

        finalDecision = {
          terminate: terminateActive,
          keep: [...preserveSet],
          stalled: [],
          freezeOpen,
          windDownActive,
          preserveIds: [...preserveSet],
          replan: verdict.replan,
          unaddressedGoals: verdict.unaddressedGoals,
          reasoning: verdict.reasoning || ruleDecision.reasoning,
        };
      } catch (error) {
        if (!options.signal?.aborted) {
          this.log(
            "warn",
            `Supervisor 突破聚焦 LLM 裁决异常，回退确定性软冻结策略: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    const primaryBt = eligibility.lineage.activeBreakthroughFacts[0];
    const freezeReason = `突破 ${primaryBt?.id.slice(0, 8) ?? ""} 聚焦期间暂冻待命`;
    const frozenOpenIds: string[] = [];
    for (const id of finalDecision.freezeOpen ?? []) {
      if (!openById.has(id) || eligibility.protectedIds.has(id)) continue;
      if (this.graph.freezePossibility(id, primaryBt?.id ?? null, freezeReason)) {
        frozenOpenIds.push(id);
      }
    }

    const woundDownActiveIds: string[] = [];
    const btSummaryLabel = eligibility.lineage.activeBreakthroughFacts
      .map((f) => `${f.id.slice(0, 8)}(${f.path})`)
      .join("、");
    for (const id of finalDecision.windDownActive ?? []) {
      const p = activeById.get(id);
      if (!p?.owner || eligibility.protectedIds.has(id) || woundDownSet.has(id)) continue;
      woundDownSet.add(id);
      const sent = this.orchestrator.steerPossibilityAgent?.(
        taskId,
        id,
        `Supervisor 突破聚焦提示：同任务已取得关键突破 [${btSummaryLabel}]。请立即停止扩展新的探测范围，用最后 1~2 步调用 record_fact 沉淀目前已确认事实并直接输出最终 JSON 结束本轮（已冻结核外衍生）。`,
      );
      if (sent !== false) woundDownActiveIds.push(id);
    }

    const terminatedActiveIds: string[] = [];
    for (const id of finalDecision.terminate) {
      const p = activeById.get(id);
      if (!p || eligibility.protectedIds.has(id)) continue;
      if (p.owner) {
        this.orchestrator.stopSubagent(taskId, p.owner, "supervisor_terminated");
      }
      // Move terminated non-breakthrough line to dormant so it can thaw if breakthrough stalls.
      this.graph.freezePossibility(id, primaryBt?.id ?? null, `${freezeReason} (优雅中止转休眠)`);
      terminatedActiveIds.push(id);
    }

    const preservedIds = [...new Set(finalDecision.preserveIds ?? [])];

    if (frozenOpenIds.length > 0 || woundDownActiveIds.length > 0 || terminatedActiveIds.length > 0) {
      this.log(
        "info",
        `task ${taskId} 突破聚焦裁决 (${escalatedToLlm ? "rule+llm" : "rule"}): 冻结待命 ${frozenOpenIds.length} 条 open, 优雅收尾 ${woundDownActiveIds.length} 条 active, 休眠中止 ${terminatedActiveIds.length} 条 active, 保留 ${preservedIds.length} 条`,
      );
    }

    if (repos && agentId) {
      const summaryText = JSON.stringify(
        {
          mode: escalatedToLlm ? "breakthrough+llm" : "breakthrough+rule",
          frozenOpenIds,
          woundDownActiveIds,
          terminatedActiveIds,
          preservedIds,
          reasoning: finalDecision.reasoning,
        },
        null,
        2,
      );
      repos.agentRuns.update(agentId, {
        model: resolvedModel,
        status: options.signal?.aborted ? "failed" : "completed",
        finishedAt: now(),
        error: options.signal?.aborted ? "程序停止，任务已暂停" : null,
        messages: [
          ...initialMessages,
          ...llmMessages,
          { role: "assistant", timestamp: Date.now(), blocks: [{ type: "text", text: summaryText }] },
        ],
      });
      emitUpdate();
    }

    return {
      decision: finalDecision,
      eligibility,
      frozenOpenIds,
      woundDownActiveIds,
      terminatedActiveIds,
      preservedIds,
      escalatedToLlm,
      ...(agentId ? { agentId } : {}),
    };
  }

  /**
   * Possibilities that should be dispatched next, after filtering out
   * candidates that structurally duplicate active lines or higher-priority picks.
   */
  selectForDispatch(
    possibilities: PossibilityWithSources[],
    preferred: string[],
    limit: number,
    facts?: Fact[],
  ): PossibilityWithSources[] {
    const active = possibilities.filter((p) => p.owner && !p.toFactId && !p.toGoalId);
    const taskId = possibilities[0]?.taskId ?? "";
    return this.selectDistinctForDispatch(taskId, possibilities, preferred, limit, facts, active)
      .selected;
  }

  private selectDistinctForDispatch(
    taskId: string,
    possibilities: PossibilityWithSources[],
    preferred: string[],
    limit: number,
    facts: Fact[] | undefined,
    activeLines: PossibilityWithSources[],
    respectPreferredDispatch = false,
  ): { selected: PossibilityWithSources[]; droppedDuplicates: DroppedCandidate[] } {
    const open = possibilities.filter(
      (p) => !p.toFactId && !p.toGoalId && !p.owner && !p.supersededAt && !p.dormantAt,
    );
    const historicalPossibilities = possibilities.filter(
      (p) => Boolean(p.concludedAt || p.toFactId || (p.supersededAt && p.claimedAt)),
    );
    const factsById = new Map((facts ?? []).map((f) => [f.id, f]));
    const suppressed = this.suppressedDuplicatesByTask.get(taskId);
    const ignoredSourceIds = originFactIds(facts);
    const selected: PossibilityWithSources[] = [];
    const droppedDuplicates: DroppedCandidate[] = [];
    const used = new Set<string>();
    const busyDeepTargetKeys = new Set<string>();
    for (const activeLine of activeLines) {
      if (!isDeepExploitStagePath(activeLine.path)) continue;
      for (const key of extractTargetInstanceKeys(activeLine, factsById, ignoredSourceIds)) {
        busyDeepTargetKeys.add(key);
      }
    }
    let matchedPreferredCount = 0;

    const trySelect = (candidate: PossibilityWithSources): void => {
      if (used.has(candidate.id) || selected.length >= limit) return;
      used.add(candidate.id);

      if (suppressed?.has(candidate.id)) {
        droppedDuplicates.push({
          id: candidate.id,
          description: candidate.description,
          reason: "已被 Supervisor 判定为重复方向并终止，跳过再次派发",
        });
        return;
      }

      const histDup = findHistoricalDuplicate({
        candidate,
        historicalPossibilities,
        factsById,
        ignoredSourceIds,
      });
      if (histDup) {
        droppedDuplicates.push({
          id: candidate.id,
          description: candidate.description,
          reason: histDup.reason,
        });
        return;
      }

      let conflictSignals: { score: number; signals: string[] } | undefined;
      const conflict = [...activeLines, ...selected].find((existing) => {
        const res = shouldSkipDuplicateAtDispatch(candidate, existing, this.overlapThreshold, {
          ignoredSourceIds,
        });
        if (!res.skip) return false;
        conflictSignals = { score: res.score, signals: res.signals };
        return true;
      });
      if (conflict && conflictSignals) {
        droppedDuplicates.push({
          id: candidate.id,
          description: candidate.description,
          reason: `与 ${conflict.id.slice(0, 8)} 重复 (score=${conflictSignals.score.toFixed(2)}: ${conflictSignals.signals.join(", ")})`,
        });
        return;
      }

      // Stagger deep exploitation on the same target instance so two Subagents do not
      // simultaneously race to exploit the same service; leave open for subsequent rounds.
      if (isDeepExploitStagePath(candidate.path)) {
        const targetKeys = extractTargetInstanceKeys(candidate, factsById, ignoredSourceIds);
        let targetBusy = false;
        for (const key of targetKeys) {
          if (busyDeepTargetKeys.has(key)) {
            targetBusy = true;
            break;
          }
        }
        if (targetBusy) {
          return;
        }
        for (const key of targetKeys) {
          busyDeepTargetKeys.add(key);
        }
      }

      selected.push(candidate);
    };

    for (const id of preferred) {
      const match = open.find((p) => p.id === id || p.id.startsWith(id) || id.startsWith(p.id));
      if (match) {
        matchedPreferredCount += 1;
        trySelect(match);
        if (selected.length >= limit) break;
      }
    }
    const shouldBackfillOpen = !respectPreferredDispatch || matchedPreferredCount === 0;
    if (shouldBackfillOpen) {
      for (const possibility of open) {
        if (selected.length >= limit) break;
        trySelect(possibility);
      }
    }
    return { selected, droppedDuplicates };
  }

  private applyDecision(
    taskId: string,
    active: PossibilityWithSources[],
    decision: SupervisorDecision,
  ): void {
    const activeById = new Map(active.map((p) => [p.id, p]));

    if (decision.terminate.length > 0) {
      let suppressed = this.suppressedDuplicatesByTask.get(taskId);
      if (!suppressed) {
        suppressed = new Set();
        this.suppressedDuplicatesByTask.set(taskId, suppressed);
      }
      for (const id of decision.terminate) {
        suppressed.add(id);
      }
      this.log(
        "warn",
        `终止 ${decision.terminate.length} 条重复的探索线: ${decision.terminate.join(", ")}`,
      );
      this.stopAndRelease(taskId, activeById, decision.terminate, "supervisor_terminated");
    }

    if (decision.stalled.length > 0) {
      this.log(
        "warn",
        `回收 ${decision.stalled.length} 条停滞的探索线: ${decision.stalled.join(", ")}`,
      );
      this.stopAndRelease(taskId, activeById, decision.stalled, "supervisor_stalled");
    }

    if (decision.replan) {
      this.log("info", "Supervisor 建议重新规划探索方向");
    }
  }

  private stopAndRelease(
    taskId: string,
    activeById: Map<string, PossibilityWithSources>,
    possibilityIds: string[],
    reason: TaskStopReason,
  ): void {
    const taskRuns = this.repos ? this.repos.agentRuns.listByTask(taskId) : [];
    for (const id of possibilityIds) {
      const possibility = activeById.get(id);
      if (possibility?.owner) {
        this.orchestrator.stopSubagent(taskId, possibility.owner, reason);
      }
      if (reason === "supervisor_terminated") {
        // Duplicate lines must leave the open candidate pool instead of being
        // released back as unclaimed `open` possibilities on the next round.
        this.graph.supersedePossibility(id);
      } else {
        const priorFailedCount = taskRuns.filter(
          (run) =>
            run.possibilityId === id &&
            run.id !== possibility?.owner &&
            (run.status === "failed" || run.status === "timeout"),
        ).length;
        if (reason === "supervisor_stalled" && priorFailedCount >= 1) {
          // A line that stalls repeatedly is retired instead of bouncing back into `open`.
          this.graph.supersedePossibility(id);
        } else {
          // Release stalled claims so the line can be retried/re-evaluated and
          // does not stay orphaned if the agent wasn't tracked in-memory.
          this.graph.releasePossibility(id);
        }
      }
    }
  }

  private applyLlmGuardrails(input: {
    taskId: string;
    active: PossibilityWithSources[];
    ruleDecision: SupervisorDecision;
    merged: SupervisorDecision;
    lastFactByOwnerMs: ReadonlyMap<string, number>;
    noFactDurationByPossibility: ReadonlyMap<string, number>;
    execStatsById: ReadonlyMap<
      string,
      ReturnType<NonNullable<Orchestrator["getActiveExecutionStats"]>>
    >;
    nowMs: number;
  }): SupervisorDecision {
    const {
      taskId,
      active,
      ruleDecision,
      merged,
      lastFactByOwnerMs,
      noFactDurationByPossibility,
      execStatsById,
      nowMs,
    } = input;
    const activeById = new Map(active.map((p) => [p.id, p]));
    const ruleTerminateSet = new Set(ruleDecision.terminate);
    const ruleStalledSet = new Set(ruleDecision.stalled);
    const ambiguousPairIds = new Set<string>();
    for (const pair of ruleDecision.ambiguousPairs ?? []) {
      ambiguousPairIds.add(pair.aId);
      ambiguousPairIds.add(pair.bId);
    }

    const guardrailNotes: string[] = [];

    // Guardrail 1: when runtime active-duplicate checking is disabled (default), never
    // terminate running Subagents as duplicates. Even when enabled, require structural
    // gray-zone pairing and never interrupt a line wrapping up after a recent Fact.
    const filteredTerminate = merged.terminate.filter((id) => {
      if (!this.checkActiveDuplicates) {
        return false;
      }
      if (ruleTerminateSet.has(id)) return true;
      const possibility = activeById.get(id);
      if (!possibility) return false;
      if (!ambiguousPairIds.has(id)) {
        guardrailNotes.push(`放行非重叠线 ${id.slice(0, 8)}（未达灰色重叠阈值）`);
        return false;
      }
      const lastFactMs = possibility.owner ? lastFactByOwnerMs.get(possibility.owner) : undefined;
      if (lastFactMs !== undefined && nowMs - lastFactMs <= 90_000) {
        guardrailNotes.push(`放行刚产出 Fact 收尾中的线 ${id.slice(0, 8)}`);
        return false;
      }
      return true;
    });

    // Guardrail 2: protect actively executing Subagents from abrupt Watchdog stall kills.
    // Steer once on prolonged no-new-fact streaks before allowing forced recycle.
    const filteredStalled = merged.stalled.filter((id) => {
      if (ruleStalledSet.has(id)) return true;
      const stats = execStatsById.get(id);
      if (!stats?.isActive) {
        return true;
      }
      const noFactMs = noFactDurationByPossibility.get(id) ?? 0;
      if (noFactMs <= this.noFactReviewAfterMs) {
        guardrailNotes.push(`放行活跃执行中线 ${id.slice(0, 8)}（tools=${stats.toolCalls}）`);
        return false;
      }
      const possibility = activeById.get(id);
      const warnedAt = this.steeredNoFactWarnedAt.get(id);
      const lastFactMs = possibility?.owner ? lastFactByOwnerMs.get(possibility.owner) : undefined;
      if (warnedAt !== undefined && lastFactMs !== undefined && lastFactMs > warnedAt) {
        this.steeredNoFactWarnedAt.delete(id);
      }
      if (!this.steeredNoFactWarnedAt.has(id)) {
        this.steeredNoFactWarnedAt.set(id, nowMs);
        this.orchestrator.steerPossibilityAgent?.(
          taskId,
          id,
          "Supervisor 提醒：你已持续探索较长时间但尚未新增 Fact。请立即调用 `record_fact` 沉淀目前已确认的事实或排除边界并决定收敛；若继续长时间无新增产出将在后续巡检中被回收。",
        );
        guardrailNotes.push(`首次预警活跃线 ${id.slice(0, 8)}（暂不直接回收）`);
        return false;
      }
      return true;
    });

    for (const id of filteredStalled) {
      this.steeredNoFactWarnedAt.delete(id);
    }

    if (
      filteredTerminate.length === merged.terminate.length &&
      filteredStalled.length === merged.stalled.length
    ) {
      return merged;
    }

    const keptActiveCount = active.filter(
      (p) => !filteredTerminate.includes(p.id) && !filteredStalled.includes(p.id),
    ).length;
    const replan =
      keptActiveCount === 0 && active.length > 0
        ? true
        : ruleDecision.replan ||
          (merged.replan &&
            (filteredTerminate.length > 0 ||
              filteredStalled.length > 0 ||
              merged.unaddressedGoals.length > 0));
    const note = guardrailNotes.length > 0 ? `；护栏: ${guardrailNotes.join(", ")}` : "";
    return {
      ...merged,
      terminate: filteredTerminate,
      stalled: filteredStalled,
      replan,
      reasoning: `${merged.reasoning}${note}`,
    };
  }

  private readProgressLog(taskId: string): string {
    if (!this.workspaces) return "";
    const filePath = join(this.workspaces.taskRoot(taskId), "progress.log");
    if (!existsSync(filePath)) return "";
    try {
      return readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }
}

function mergeDecisions(
  rule: SupervisorDecision,
  llm: {
    terminate: string[];
    stalled: string[];
    replan: boolean;
    unaddressedGoals: string[];
    reasoning: string;
  },
  activeCount: number,
): SupervisorDecision {
  const terminate = Array.from(new Set([...rule.terminate, ...llm.terminate]));
  if (activeCount > 0 && terminate.length >= activeCount && rule.terminate.length < activeCount) {
    terminate.splice(activeCount - 1);
  }
  const stalled = Array.from(new Set([...rule.stalled, ...llm.stalled])).filter(
    (id) => !terminate.includes(id),
  );
  const unaddressedGoals = Array.from(new Set([...rule.unaddressedGoals, ...llm.unaddressedGoals]));
  const replan = rule.replan || llm.replan;
  const reasoning = llm.reasoning
    ? `${rule.reasoning}；语义复核: ${llm.reasoning}`
    : rule.reasoning;

  return {
    ...rule,
    terminate,
    stalled,
    unaddressedGoals,
    replan,
    reasoning,
  };
}

function formatInspectionPromptSummary(input: {
  trigger: "round" | "watchdog";
  round: number | undefined;
  active: PossibilityWithSources[];
  open: PossibilityWithSources[];
  candidates: PossibilityWithSources[];
  droppedDuplicates: DroppedCandidate[];
  ruleDecision: SupervisorDecision;
  wantsLlm: boolean;
}): string {
  const lines = [
    `[Supervisor ${input.trigger === "round" ? `第 ${input.round ?? "?"} 轮派发前巡检` : "后台 Watchdog 巡检"}]`,
    `- 活跃中探索线: ${input.active.length}`,
    `- 未认领探索线: ${input.open.length}`,
    ...(input.active.length > 0
      ? [
          "活跃线详情:",
          ...input.active.map(
            (p) =>
              `  • ${p.id.slice(0, 8)} [${p.path || "-"}] ${p.description} (owner=${p.owner}, lastSeen=${p.lastSeenAt ?? p.createdAt})`,
          ),
        ]
      : []),
    ...(input.candidates.length > 0
      ? [
          `筛选后拟派发 (${input.candidates.length}):`,
          ...input.candidates.map(
            (p) => `  • ${p.id.slice(0, 8)} [${p.path || "-"}] ${p.description}`,
          ),
        ]
      : []),
    ...(input.droppedDuplicates.length > 0
      ? [
          `派发前去重跳过 (${input.droppedDuplicates.length}):`,
          ...input.droppedDuplicates.map(
            (d) => `  • ${d.id.slice(0, 8)} ${d.description} — ${d.reason}`,
          ),
        ]
      : []),
    `- 结构规则初判: ${input.ruleDecision.reasoning}`,
    `- 触发 Pi 语义复核: ${input.wantsLlm ? "是" : "否（仅确定性结构规则）"}`,
  ];
  return lines.join("\n");
}

function formatDecisionSummary(
  decision: SupervisorDecision,
  candidates: PossibilityWithSources[],
  droppedDuplicates: DroppedCandidate[],
  escalatedToLlm: boolean,
): string {
  return JSON.stringify(
    {
      mode: escalatedToLlm ? "rule+llm" : "rule-engine",
      terminate: decision.terminate,
      stalled: decision.stalled,
      unaddressedGoals: decision.unaddressedGoals,
      replan: decision.replan,
      dispatchedCount: candidates.length,
      droppedDuplicateCount: droppedDuplicates.length,
      reasoning: decision.reasoning,
    },
    null,
    2,
  );
}
