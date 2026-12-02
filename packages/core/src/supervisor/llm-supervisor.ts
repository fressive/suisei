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
  model?: string;
  thinkingLevel?: ThinkingLevel;
  signal?: AbortSignal;
}

export interface LlmSupervisorVerdict {
  terminate: string[];
  stalled: string[];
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

  if (input.openPossibilities.length > 0) {
    parts.push(
      [
        "## 未认领方向 (open)",
        ...input.openPossibilities.map(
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
  "terminate" in obj || "replan" in obj || "stalled" in obj || "unaddressedGoals" in obj;

export function parseSupervisorOutput(
  text: string,
  input: Pick<LlmSupervisorInput, "active" | "goals">,
): Omit<LlmSupervisorVerdict, "messages" | "model"> {
  const raw = extractJsonObject(text, isSupervisorCandidate);
  if (!raw || typeof raw !== "object") {
    return {
      terminate: [],
      stalled: [],
      replan: false,
      unaddressedGoals: [],
      reasoning: text.trim().slice(0, 300) || "LLM Supervisor 输出未包含有效 JSON",
    };
  }

  const obj = raw as Record<string, unknown>;
  const activeIds = input.active.map((p) => p.id);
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
  if (activeIds.length > 0 && terminate.length >= activeIds.length) {
    terminate = terminate.slice(1);
  }
  const stalled = collectIds(obj["stalled"], activeIds).filter((id) => !terminate.includes(id));
  const unaddressedGoals = collectIds(obj["unaddressedGoals"], openGoalIds);
  const replan = Boolean(obj["replan"]);
  const reasoning = typeof obj["reasoning"] === "string" ? obj["reasoning"].trim() : "";

  return {
    terminate,
    stalled,
    replan,
    unaddressedGoals,
    reasoning,
  };
}
