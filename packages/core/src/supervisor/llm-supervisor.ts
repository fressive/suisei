import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import { serializeSessionTranscript, trackSessionTranscript } from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Fact,
  Goal,
  PossibilityWithSources,
  Task,
  ThinkingLevel,
} from "../types.ts";
import { selectSteppedTail, sliceProgressTailStable } from "../agent/prompts.ts";
import type { SupervisorDecision } from "./supervisor.ts";

const SUPERVISOR_SYSTEM_PROMPT =
  "你是 Suisei 的 supervisor-agent，专门监督活跃探索线是否重复、停滞或存在未覆盖 Goal，只输出严格 JSON，不使用任何工具。";

/**
 * LlmSupervisor — semantic fallback for the supervisor-agent (spec §2, §10,
 * `intent.md`).
 *
 * Structural overlap & heartbeat checks run deterministically first. When a
 * pair falls into the gray zone, or when a running line's `progress.log` needs
 * semantic inspection to tell steady progress from spinning in place, this
 * Pi session is woken up on demand with read-only context.
 */

export interface LlmBreakthroughPivotContext {
  breakthroughFacts: Fact[];
  protectedIds: string[];
  eligibleOpenIds: string[];
  eligibleActiveIds: string[];
}

export interface LlmSupervisorInput {
  taskId: string;
  taskTitle: string;
  goals: Goal[];
  active: PossibilityWithSources[];
  openPossibilities: PossibilityWithSources[];
  facts: Fact[];
  ruleDecision: SupervisorDecision;
  progressLog?: string;
  round?: number;
  agentId?: string;
  parentAgentId?: string | null;
  activeExecutionHints?: Record<string, string>;
  /** When set, runs focused breakthrough-pivot adjudication instead of routine watchdog review. */
  breakthroughPivot?: LlmBreakthroughPivotContext;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  signal?: AbortSignal;
}

export interface LlmSupervisorVerdict {
  terminate: string[];
  stalled: string[];
  freezeOpen?: string[];
  windDownActive?: string[];
  preserveIds?: string[];
  replan: boolean;
  unaddressedGoals: string[];
  reasoning: string;
  messages: AgentTranscriptMessage[];
  model: string | null;
}

export interface LlmSupervisorOptions {
  model?: string;
  resolveModel?: (task: Task) => string | undefined;
  cwd?: string;
  resolveCwd?: (taskId: string) => string;
  getModelRuntime?: () => Promise<ModelRuntime>;
  thinkingLevel?: ThinkingLevel;
  resolveThinkingLevel?: () => ThinkingLevel | undefined;
  maxFacts?: number;
  maxProgressChars?: number;
  repos?: Repositories;
  onAgentUpdate?: (run: AgentRunRecord) => void;
}

export class LlmSupervisor {
  private options: LlmSupervisorOptions;

  constructor(options: LlmSupervisorOptions = {}) {
    this.options = { ...options };
  }

  updateOptions(
    patch: Partial<
      Pick<LlmSupervisorOptions, "model" | "thinkingLevel" | "maxFacts" | "maxProgressChars">
    >,
  ): void {
    this.options = { ...this.options, ...patch };
  }

  private cwdFor(taskId: string): string {
    if (this.options.cwd) return this.options.cwd;
    if (this.options.resolveCwd) return this.options.resolveCwd(taskId);
    return process.cwd();
  }

  async review(input: LlmSupervisorInput): Promise<LlmSupervisorVerdict> {
    if (input.signal?.aborted) {
      const err = new Error("程序停止，任务已暂停");
      err.name = "AbortError";
      throw err;
    }
    const repos = this.options.repos;
    const task = repos?.tasks.get(input.taskId);
    const model =
      input.model || this.options.model || (task ? this.options.resolveModel?.(task) : undefined);
    const thinkingLevel =
      input.thinkingLevel || this.options.thinkingLevel || this.options.resolveThinkingLevel?.();

    const prompt = buildSupervisorPrompt(
      input,
      this.options.maxFacts ?? 60,
      this.options.maxProgressChars ?? 4000,
    );

    const agentId = input.agentId ?? newId("sup");
    const shouldPersist = Boolean(repos && task);
    const createdHere = Boolean(shouldPersist && !repos?.agentRuns.get(agentId));

    const emitUpdate = (): void => {
      if (!repos || !shouldPersist) return;
      const latest = repos.agentRuns.get(agentId);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    if (repos && shouldPersist) {
      if (createdHere) {
        repos.agentRuns.create({
          id: agentId,
          taskId: input.taskId,
          kind: "supervisor",
          parentAgentId: input.parentAgentId ?? null,
          possibilityId: null,
          possibilityDescription: "Supervisor 语义巡检与停滞评估",
          possibilityPath: null,
          derivedFromCreator: null,
          round: input.round ?? null,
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
      } else if (model) {
        repos.agentRuns.update(agentId, { model });
      }
      emitUpdate();
    }

    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    try {
      const modelRuntime = this.options.getModelRuntime
        ? await this.options.getModelRuntime()
        : undefined;
      if (input.signal?.aborted) {
        const err = new Error("程序停止，任务已暂停");
        err.name = "AbortError";
        throw err;
      }
      handle = await createSubagentSession({
        cwd: this.cwdFor(input.taskId),
        systemPrompt: SUPERVISOR_SYSTEM_PROMPT,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        // Pure supervision reasoning over graph & progress snapshot — no shell tools.
        tools: [],
      });

      if (repos && shouldPersist) {
        untrack = trackSessionTranscript(
          handle,
          (messages, tokenUsage) => {
            repos.agentRuns.update(agentId, { messages, tokenUsage });
            emitUpdate();
          },
          model,
        );
      }

      // runAbortablePrompt delegates to runPrompt, which now throws LlmApiError
      // on an errored turn unconditionally. That keeps the rule-engine verdict
      // and logs the LLM review as not-run, instead of merging an empty verdict
      // that looks like a real "no action" conclusion — while still honoring
      // the abort signal.
      const text = await runAbortablePrompt(handle, prompt, input.signal);
      let snapshot = serializeSessionTranscript(handle, model);
      let parsed = parseSupervisorOutput(text, input);
      const rawFirst = extractJsonObject(text, isSupervisorCandidate);
      if ((!rawFirst || typeof rawFirst !== "object") && !input.signal?.aborted) {
        const repaired = await runAbortablePrompt(
          handle,
          buildSupervisorRepairPrompt(),
          input.signal,
        );
        snapshot = serializeSessionTranscript(handle, model);
        const rawRepaired = extractJsonObject(repaired, isSupervisorCandidate);
        if (rawRepaired && typeof rawRepaired === "object") {
          parsed = parseSupervisorOutput(repaired, input);
        }
      }

      if (repos && shouldPersist) {
        repos.agentRuns.update(agentId, {
          ...(createdHere ? { status: "completed", finishedAt: now(), error: null } : {}),
          messages: snapshot.messages,
          tokenUsage: snapshot.tokenUsage,
        });
        emitUpdate();
      }

      return {
        ...parsed,
        messages: snapshot.messages,
        model: model ?? null,
      };
    } catch (error) {
      const aborted = Boolean(input.signal?.aborted || isAbortError(error));
      if (repos && shouldPersist && createdHere) {
        const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
        repos.agentRuns.update(agentId, {
          status: "failed",
          finishedAt: now(),
          error: aborted
            ? "程序停止，任务已暂停"
            : error instanceof Error
              ? error.message
              : String(error),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitUpdate();
      }
      throw error;
    } finally {
      untrack?.();
      handle?.dispose();
    }
  }
}

export function buildSupervisorPrompt(
  input: LlmSupervisorInput,
  maxFacts: number,
  maxProgressChars: number,
): string {
  const facts = selectSteppedTail(input.facts, maxFacts, 15);
  const parts: string[] = [];

  // Put static instructions and JSON schema first, followed by stepped Facts,
  // and place volatile per-tick active status (`lastSeen`, `activeCmd`, `ruleDecision`)
  // at the end so watchdog inspections share a stable prefix across ticks.
  const hasAmbiguousOverlap = (input.ruleDecision.ambiguousPairs?.length ?? 0) > 0;
  if (input.breakthroughPivot) {
    parts.push(
      [
        "你是 Suisei 的 supervisor-agent，当前处于「突破聚焦裁决 (Breakthrough Pivot)」，负责判断在已有关键突破 Fact 的前提下，其余非突破分支应当冻结待命、优雅收尾还是保留互补（不做图规划）。",
        "## 裁决准则（聚焦主链、严防误伤多目标/互补支撑线）",
        "1. `freezeOpen`: 仅从「可裁决 open 方向」中挑选被当前突破覆盖、不再需要继续横向猜想的 id 移入休眠冻结池（`dormant`，主链受阻会自动解冻）。",
        "2. `windDownActive`: 对正在运行且失去主链价值、但可能持有半成品线索的活跃线，下发优雅收尾提醒（写完当前已知 Fact 后尽快结束，不再新开探测）。",
        "3. `terminate`: 仅对刚起步、零有效产出且明确被突破取代的低效重复/盲扫活跃线放入 `terminate`（带 15s 宽限后中止并移入冻结池）。",
        "4. `preserveIds`: 若某条可裁决的活跃/待派发线对突破后段**互补有用**（例如正在提取端点、密钥或源码契约，或覆盖另一独立业务面），放入 `preserveIds` 显式保留。",
        "5. 标注 `[PROTECTED]` 的多 Goal / 未完成初探独立资产线与突破衍生线严禁冻结或中止。",
        "",
        "只输出 JSON:",
        "```json",
        '{ "freezeOpen": [], "windDownActive": [], "terminate": [], "preserveIds": [], "replan": false, "reasoning": "..." }',
        "```",
      ].join("\n"),
    );
  } else {
    parts.push(
      [
        "你是 Suisei 的 supervisor-agent，负责判定活跃探索线是否停滞或有未覆盖 Goal（不做具体图规划）。",
        "## 判定要求（宁漏勿误杀，避免打断正常推进）",
        hasAmbiguousOverlap
          ? "1. `terminate`（严格去重）：仅当灰色重叠列表中两条活跃线攻打同一组件、同一端点且采用相同利用向量时，保留信息更充分者、将其余 id 放入 `terminate`；不同攻击面、互补阶段或刚产出 Fact 收尾中的线严禁终止。"
          : "1. `terminate`：本次无待复核重复对，固定输出空数组 `[]`，禁止以“重复”为由终止已在运行的探索线。",
        "2. `stalled`（严格停滞）：结合 `lastSeen`/`activeCmd`/`recentTool`/`progress.log` 判断；凡带有 `activeCmd=` 或 `recentTool=` 且工具持续推进、或 `lastSeen` 较新，均为正常执行中，严禁放入 `stalled`；仅当长时间无任何进展、进程僵死或已证伪前提后持续死循环空转时才放入 `stalled`。",
        "3. `replan`：仅当活跃线全停或未满足 Goal 长期无人推进时设为 `true`。所有 id 须精确来自下方列表；无问题返回空数组。",
        "",
        "只输出 JSON:",
        "```json",
        '{ "terminate": [], "stalled": [], "unaddressedGoals": [], "replan": false, "reasoning": "..." }',
        "```",
      ].join("\n"),
    );
  }

  parts.push(`## 任务: ${input.taskTitle} (${input.taskId})`);

  if (facts.length > 0) {
    parts.push(
      [
        "## 最近事实",
        ...facts.map((f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`),
      ].join("\n"),
    );
  }

  if (input.goals.length > 0) {
    parts.push(
      [
        "## 目标 (Goal)",
        ...input.goals.map(
          (g) => `- \`${g.id}\` ${g.description}${g.satisfied ? " ✓已满足" : " (未满足)"}`,
        ),
      ].join("\n"),
    );
  }

  const openList = input.openPossibilities ?? [];
  if (openList.length > 0) {
    parts.push(
      [
        "## 未认领方向 (open)",
        ...openList.map(
          (p) => `- \`${p.id}\` [${p.path || "未分类"}] ${p.description}`,
        ),
      ].join("\n"),
    );
  }

  if (input.progressLog && input.progressLog.trim().length > 0) {
    const sliced = sliceProgressTailStable(input.progressLog, maxProgressChars);
    const body = sliced.truncated ? `…（已截断前部）\n${sliced.text}` : sliced.text;
    parts.push(["## progress.log 尾部", body].join("\n"));
  }

  parts.push(
    [
      "## 活跃探索线 (active)",
      ...(input.active.length > 0
        ? input.active.map((p) => {
            const activeCmd = input.activeExecutionHints?.[p.id];
            return (
              `- \`${p.id}\` [${p.path || "未分类"}] ${p.description} | owner=${p.owner ?? "无"} | sources=[${p.sources.map((s) => s.slice(0, 8)).join(",")}] | lastSeen=${p.lastSeenAt ?? p.createdAt}` +
              (activeCmd ? ` | activeCmd=${activeCmd}` : "")
            );
          })
        : ["（无）"]),
    ].join("\n"),
  );

  if (input.breakthroughPivot && input.breakthroughPivot.breakthroughFacts.length > 0) {
    const bp = input.breakthroughPivot;
    const protectedSet = new Set(bp.protectedIds);
    const eligibleOpenSet = new Set(bp.eligibleOpenIds);
    const eligibleActiveSet = new Set(bp.eligibleActiveIds);
    parts.push(
      [
        "## 新确认的关键突破 (Breakthrough Facts)",
        ...bp.breakthroughFacts.map(
          (f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`,
        ),
        `- 可裁决 open 方向 (${eligibleOpenSet.size}): ${bp.eligibleOpenIds.join(", ") || "无"}`,
        `- 可裁决活跃方向 (${eligibleActiveSet.size}): ${bp.eligibleActiveIds.join(", ") || "无"}`,
        `- 受保护方向 [PROTECTED] (${protectedSet.size}): ${bp.protectedIds.join(", ") || "无"}`,
      ].join("\n"),
    );
  }

  parts.push(
    [
      "## 规则初筛",
      `- 结论: ${input.ruleDecision.reasoning}`,
      ...(input.ruleDecision.ambiguousPairs?.length
        ? input.ruleDecision.ambiguousPairs.map(
            (pair) =>
              `- 灰色重叠: ${pair.aId} vs ${pair.bId} (score=${pair.score.toFixed(2)}, ${pair.signals.join(",")})`,
          )
        : []),
    ].join("\n"),
  );

  return parts.join("\n\n");
}

function buildSupervisorRepairPrompt(): string {
  return [
    "你上一条回复没有输出有效 JSON。Supervisor 无任何工具，直接输出唯一一段 JSON：",
    "```json",
    '{ "terminate": [], "stalled": [], "unaddressedGoals": [], "replan": false, "reasoning": "..." }',
    "```",
  ].join("\n");
}

function resolveKnownId(candidate: string, allowedIds: readonly string[]): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  return allowedIds.find((id) => id === trimmed || id.startsWith(trimmed));
}

const isSupervisorCandidate = (obj: Record<string, unknown>): boolean =>
  "terminate" in obj ||
  "replan" in obj ||
  "stalled" in obj ||
  "unaddressedGoals" in obj ||
  "freezeOpen" in obj ||
  "windDownActive" in obj;

export function parseSupervisorOutput(
  text: string,
  input: Pick<LlmSupervisorInput, "active" | "openPossibilities" | "goals" | "breakthroughPivot">,
): Omit<LlmSupervisorVerdict, "messages" | "model"> {
  const raw = extractJsonObject(text, isSupervisorCandidate);
  if (!raw || typeof raw !== "object") {
    return {
      terminate: [],
      stalled: [],
      ...(input.breakthroughPivot
        ? { freezeOpen: [], windDownActive: [], preserveIds: [] }
        : {}),
      replan: false,
      unaddressedGoals: [],
      reasoning: text.trim().slice(0, 300) || "LLM Supervisor 输出未包含有效 JSON",
    };
  }

  const obj = raw as Record<string, unknown>;
  const activeIds = input.active.map((p) => p.id);
  const openIds = (input.openPossibilities ?? []).map((p) => p.id);
  const allCandidateIds = [...new Set([...activeIds, ...openIds])];
  const openGoalIds = input.goals.filter((g) => !g.satisfied).map((g) => g.id);

  const collectIds = (field: unknown, allowed: readonly string[]): string[] => {
    if (!Array.isArray(field)) return [];
    const seen = new Set<string>();
    for (const item of field) {
      if (typeof item !== "string") continue;
      const resolved = resolveKnownId(item, allowed);
      if (resolved) seen.add(resolved);
    }
    return [...seen];
  };

  let terminate = collectIds(obj["terminate"], activeIds);
  // Guardrail: never let semantic overlap terminate every single active line at once.
  if (!input.breakthroughPivot && activeIds.length > 0 && terminate.length >= activeIds.length) {
    terminate = terminate.slice(1);
  }
  const stalled = collectIds(obj["stalled"], activeIds).filter((id) => !terminate.includes(id));
  const preserveIds = input.breakthroughPivot
    ? collectIds(obj["preserveIds"], allCandidateIds)
    : [];
  const preserveSet = new Set(preserveIds);
  const freezeOpen = input.breakthroughPivot
    ? collectIds(obj["freezeOpen"], openIds).filter((id) => !preserveSet.has(id))
    : [];
  const windDownActive = input.breakthroughPivot
    ? collectIds(obj["windDownActive"], activeIds).filter(
        (id) => !preserveSet.has(id) && !terminate.includes(id),
      )
    : [];
  const unaddressedGoals = collectIds(obj["unaddressedGoals"], openGoalIds);
  const replan = Boolean(obj["replan"]);
  const reasoning = typeof obj["reasoning"] === "string" ? obj["reasoning"].trim() : "";

  return {
    terminate: input.breakthroughPivot
      ? terminate.filter((id) => !preserveSet.has(id))
      : terminate,
    stalled,
    ...(input.breakthroughPivot ? { freezeOpen, windDownActive, preserveIds } : {}),
    replan,
    unaddressedGoals,
    reasoning,
  };
}
