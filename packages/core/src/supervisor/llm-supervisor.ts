import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import { serializeAgentMessages, trackSessionTranscript } from "../agent/transcript.ts";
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
import type { SupervisorDecision } from "./supervisor.ts";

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
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        // Pure supervision reasoning over graph & progress snapshot — no shell tools.
        tools: [],
      });

      if (repos && shouldPersist) {
        untrack = trackSessionTranscript(handle, (messages) => {
          repos.agentRuns.update(agentId, { messages });
          emitUpdate();
        });
      }

      // runAbortablePrompt delegates to runPrompt, which now throws LlmApiError
      // on an errored turn unconditionally. That keeps the rule-engine verdict
      // and logs the LLM review as not-run, instead of merging an empty verdict
      // that looks like a real "no action" conclusion — while still honoring
      // the abort signal.
      const text = await runAbortablePrompt(handle, prompt, input.signal);
      let serialized = serializeAgentMessages(handle.session.messages);
      let parsed = parseSupervisorOutput(text, input);
      const rawFirst = extractJsonObject(text);
      if ((!rawFirst || typeof rawFirst !== "object") && !input.signal?.aborted) {
        const repaired = await runAbortablePrompt(
          handle,
          buildSupervisorRepairPrompt(),
          input.signal,
        );
        serialized = serializeAgentMessages(handle.session.messages);
        const rawRepaired = extractJsonObject(repaired);
        if (rawRepaired && typeof rawRepaired === "object") {
          parsed = parseSupervisorOutput(repaired, input);
        }
      }

      if (repos && shouldPersist) {
        repos.agentRuns.update(agentId, {
          ...(createdHere ? { status: "completed", finishedAt: now(), error: null } : {}),
          messages: serialized,
        });
        emitUpdate();
      }

      return {
        ...parsed,
        messages: serialized,
        model: model ?? null,
      };
    } catch (error) {
      const aborted = Boolean(input.signal?.aborted || isAbortError(error));
      if (repos && shouldPersist && createdHere) {
        repos.agentRuns.update(agentId, {
          status: "failed",
          finishedAt: now(),
          error: aborted
            ? "程序停止，任务已暂停"
            : error instanceof Error
              ? error.message
              : String(error),
          ...(handle ? { messages: serializeAgentMessages(handle.session.messages) } : {}),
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
  const facts = input.facts.slice(-maxFacts);
  const parts: string[] = [];

  parts.push(
    [
      "你是 Suisei 的 supervisor-agent，负责监督正在运行的探索 Subagent。",
      "你的关注点不是决定下一步图怎么走（那是 Planner 的职责），而是判断当前活跃探索线是否应当同时运行、是否停滞、以及是否有未满足的 Goal 被长期忽略。",
      "",
      `## 任务: ${input.taskTitle}`,
      `## Task ID: ${input.taskId}`,
    ].join("\n"),
  );

  if (input.goals.length > 0) {
    parts.push(
      [
        "## 目标 (Goal)",
        "",
        ...input.goals.map(
          (g) => `- \`${g.id}\` ${g.description}${g.satisfied ? " ✓已满足" : " (未满足)"}`,
        ),
      ].join("\n"),
    );
  }

  parts.push(
    [
      "## 正在运行的活跃探索线 (active)",
      "",
      ...(input.active.length > 0
        ? input.active.map((p) => {
            const activeCmd = input.activeExecutionHints?.[p.id];
            return (
              `- \`${p.id}\` [${p.path || "未分类"}] ${p.description} | owner=${p.owner ?? "无"} | sources=[${p.sources.map((s) => s.slice(0, 8)).join(",")}] | lastSeen=${p.lastSeenAt ?? p.createdAt}` +
              (activeCmd ? ` | activeCmd=${activeCmd}` : "")
            );
          })
        : ["（当前无活跃探索线）"]),
    ].join("\n"),
  );

  if (input.openPossibilities.length > 0) {
    parts.push(
      [
        "## 尚未认领的探索方向 (open)",
        "",
        ...input.openPossibilities.map(
          (p) => `- \`${p.id}\` [${p.path || "未分类"}] ${p.description}`,
        ),
      ].join("\n"),
    );
  }

  parts.push(
    [
      "## 结构规则初筛结果",
      "",
      `规则结论: ${input.ruleDecision.reasoning}`,
      ...(input.ruleDecision.ambiguousPairs?.length
        ? [
            "灰色重叠对:",
            ...input.ruleDecision.ambiguousPairs.map(
              (pair) =>
                `- ${pair.aId} vs ${pair.bId} (score=${pair.score.toFixed(2)}, signals=${pair.signals.join(",")})`,
            ),
          ]
        : []),
    ].join("\n"),
  );

  if (facts.length > 0) {
    parts.push(
      [
        "## 最近已知事实 (Fact)",
        "",
        ...facts.map((f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`),
      ].join("\n"),
    );
  }

  if (input.progressLog && input.progressLog.trim().length > 0) {
    const trimmed =
      input.progressLog.length > maxProgressChars
        ? `…（已截断前部）\n${input.progressLog.slice(-maxProgressChars)}`
        : input.progressLog;
    parts.push(["## 过程记录 (progress.log 尾部)", "", trimmed].join("\n"));
  }

  parts.push(
    [
      "## 判定原则与输出要求",
      "",
      "1. 如果两条活跃探索线实质在攻同一个目标或做重复尝试，只保留信息更充分的一条，把多余的 id 放入 `terminate`。",
      "2. 结合 `lastSeen`、`activeCmd` 和 `progress.log`，如果某条活跃线长时间原地打转或完全无推进，把它的 id 放入 `stalled`；若行内带有活跃的 `activeCmd=...` 且 `lastSeen` 较新，说明后台脚本正在阻塞运行中，切勿误判为停滞。",
      "3. 只有当全部活跃线都需停止、或有明确未满足 Goal 无人推进时才把 `replan` 设为 `true`。",
      "4. 所有 id 必须精确来自上面列出的列表；没有问题时数组返回空 `[]`。",
      "",
      "只输出 JSON:",
      "",
      "```json",
      "{",
      '  "terminate": ["pos_id"],',
      '  "stalled": ["pos_id"],',
      '  "unaddressedGoals": ["goal_id"],',
      '  "replan": false,',
      '  "reasoning": "简明说明判断依据"',
      "}",
      "```",
    ].join("\n"),
  );

  return parts.join("\n\n");
}

function buildSupervisorRepairPrompt(): string {
  return [
    "你上一条回复没有输出有效 JSON。",
    "Supervisor 阶段没有任何可执行工具，请勿输出工具调用标签或冗余解释，请直接输出唯一一段符合格式要求的 JSON：",
    "",
    "```json",
    "{",
    '  "terminate": [],',
    '  "stalled": [],',
    '  "unaddressedGoals": [],',
    '  "replan": false,',
    '  "reasoning": "简明说明判断依据"',
    "}",
    "```",
  ].join("\n");
}

function resolveKnownId(candidate: string, allowedIds: readonly string[]): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  return allowedIds.find((id) => id === trimmed || id.startsWith(trimmed));
}

export function parseSupervisorOutput(
  text: string,
  input: Pick<LlmSupervisorInput, "active" | "goals">,
): Omit<LlmSupervisorVerdict, "messages" | "model"> {
  const raw = extractJsonObject(text);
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
