import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isLlmApiError } from "../agent/llm-errors.ts";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { selectSteppedTail } from "../agent/prompts.ts";
import { serializeSessionTranscript, trackSessionTranscript } from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { AgentRunRecord, Fact, Goal } from "../types.ts";

const FACT_SUMMARIZER_SYSTEM_PROMPT =
  "你是 Suisei 的事实摘要与精简 Agent，只负责将当前积累的 Fact 合并去重并提炼为结构化状态摘要，不使用任何工具，严格输出精简 Markdown 摘要。";

const DEFAULT_MIN_FACTS_TO_SUMMARIZE = 12;
const DEFAULT_MIN_DELTA_FACTS_TO_SUMMARIZE = 5;
const DEFAULT_SUMMARIZE_TIMEOUT_MS = 120_000;
const MAX_FULL_FACTS = 120;
const MAX_DELTA_FACTS = 60;

export interface FactSummaryResult {
  /** Concise structured Markdown digest preserving key 8-char `fact_id` anchors. */
  summary: string;
  /** Highest Fact `seq` already covered by `summary`. */
  coveredUpToSeq: number;
  /** Total count of Facts covered by `summary`. */
  coveredCount: number;
  /** True when no new Facts arrived and the cached summary was reused verbatim. */
  cached?: boolean;
}

export interface SummarizeFactsInput {
  taskId: string;
  taskTitle: string;
  facts: Fact[];
  goals: Goal[];
  round: number;
  previousSummary?: FactSummaryResult;
  model?: string;
  signal?: AbortSignal;
}

export interface FactSummarizer {
  isEnabled?(): boolean;
  summarize(input: SummarizeFactsInput): Promise<FactSummaryResult | undefined>;
}

export interface LlmFactSummarizerOptions {
  model?: string;
  cwd?: string;
  resolveCwd?: (taskId: string) => string;
  getModelRuntime?: () => Promise<ModelRuntime>;
  repos?: Repositories;
  onAgentUpdate?: (run: AgentRunRecord) => void;
  /** Toggle summary compression dynamically (`true` by default). */
  enabled?: boolean;
  /** Live toggle callback checked before summarizing. */
  isEnabled?: () => boolean;
  /** Minimum number of Facts before calling the LLM summarizer (default: 12). */
  minFactsToSummarize?: number;
  /**
   * Minimum number of new uncovered Facts since `previousSummary.coveredUpToSeq`
   * required to trigger an incremental re-summarization (default: 5).
   * Smaller deltas reuse `previousSummary` so Planner appends them raw under
   * `## 最新未摘要事实` without paying a serial Summarizer LLM round-trip.
   */
  minDeltaFactsToSummarize?: number;
  /** Per-call timeout (ms) before falling back to raw facts instead of blocking planning (default: 120s). */
  timeoutMs?: number;
}

/**
 * Build the prompt for distilling a Task's Fact graph into a compact,
 * Planner-ready digest while retaining exact 8-char `fact_id` references so
 * `declare[].from` remains valid.
 */
export function buildFactSummaryPrompt(input: {
  taskId: string;
  taskTitle: string;
  facts: Fact[];
  goals: Goal[];
  previousSummary?: FactSummaryResult;
}): string {
  const prev = input.previousSummary;
  const newFacts = prev
    ? input.facts.filter((fact) => fact.seq > prev.coveredUpToSeq)
    : input.facts;

  const lines: string[] = [
    `请为渗透测试 Planner 总结并精简任务「${input.taskTitle}」(${input.taskId}) 当前已确认的客观事实。`,
    "",
    "要求：",
    "1. **保留 8 位 `fact_id` 锚点**：每条关键结论必须保留其代表性 `` `xxxxxxxx` `` id（供 Planner 在 `declare[].from` 引用）。",
    "2. **合并去重与淘汰过期信息**：把同源重复探测、同一接口反复验证合并成一条精炼结论；若容器实例已变更（新 IP/新动态 flag），明确标出最新有效入口，淘汰失效旧地址。",
    "3. **按结构分组输出**（有内容才写，无内容省略，总字数控制在 1500 字内）：",
    "   - `### 已确立入口与利用链`（有效入口坐标、已验证利用路径与持久通道）",
    "   - `### 资产与内网拓扑`（各节点端口、服务指纹及网络归属）",
    "   - `### 凭据、密钥与会话`（已验证凭据/令牌/密钥，明确区分失败尝试）",
    "   - `### 已验收关卡与已排除方向`（已达成目标位置 + 已彻底排除的测试范围与前置边界；禁止模糊概括，须保留具体排除项以防重复派发）",
    "4. 仅陈述已确认事实，不臆测、不输出 JSON、不给出下一步行动计划。",
  ];

  if (input.goals.length > 0) {
    lines.push(
      "",
      "## 当前目标",
      ...input.goals.map(
        (goal) => `- \`${goal.id}\` ${goal.description}${goal.satisfied ? " ✓已满足" : ""}`,
      ),
    );
  }

  if (prev && prev.summary.trim()) {
    const deltaTail = selectSteppedTail(newFacts, MAX_DELTA_FACTS, 20);
    lines.push(
      "",
      `## 上一轮摘要（已覆盖前 ${prev.coveredCount} 条事实，seq <= ${prev.coveredUpToSeq}）`,
      prev.summary.trim(),
      "",
      `## 本轮新增事实（${newFacts.length} 条，请融合进最新完整精简摘要）`,
      ...deltaTail.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
    );
  } else {
    const keptFacts = selectSteppedTail(input.facts, MAX_FULL_FACTS, 20);
    lines.push(
      "",
      `## 当前全部事实（共 ${input.facts.length} 条，展示 ${keptFacts.length} 条）`,
      ...keptFacts.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
    );
  }

  return lines.join("\n");
}

function maxFactSeq(facts: readonly Fact[]): number {
  let max = 0;
  for (const fact of facts) {
    if (fact.seq > max) max = fact.seq;
  }
  return max;
}

/**
 * Incremental per-round Fact summarizer that keeps Planner prompts concise on
 * long-running challenges without dropping early critical footholds.
 */
export class LlmFactSummarizer implements FactSummarizer {
  private options: LlmFactSummarizerOptions;
  private readonly cacheByTask = new Map<string, FactSummaryResult>();

  constructor(options: LlmFactSummarizerOptions = {}) {
    this.options = { ...options };
  }

  updateOptions(
    patch: Partial<
      Pick<
        LlmFactSummarizerOptions,
        "model" | "enabled" | "isEnabled" | "minFactsToSummarize" | "minDeltaFactsToSummarize"
      >
    >,
  ): void {
    this.options = { ...this.options, ...patch };
  }

  isEnabled(): boolean {
    if (this.options.isEnabled) return this.options.isEnabled();
    return this.options.enabled ?? true;
  }

  private cwdFor(taskId: string): string {
    if (this.options.cwd) return this.options.cwd;
    if (this.options.resolveCwd) return this.options.resolveCwd(taskId);
    return process.cwd();
  }

  async summarize(input: SummarizeFactsInput): Promise<FactSummaryResult | undefined> {
    if (input.signal?.aborted || !this.isEnabled()) return undefined;
    const minFacts = Math.max(
      1,
      this.options.minFactsToSummarize ?? DEFAULT_MIN_FACTS_TO_SUMMARIZE,
    );
    const minDeltaFacts = Math.max(
      1,
      this.options.minDeltaFactsToSummarize ?? DEFAULT_MIN_DELTA_FACTS_TO_SUMMARIZE,
    );
    if (input.facts.length < minFacts) {
      return undefined;
    }

    const latestSeq = maxFactSeq(input.facts);
    const prev = input.previousSummary ?? this.cacheByTask.get(input.taskId);
    if (prev) {
      if (prev.coveredUpToSeq >= latestSeq) {
        return { ...prev, cached: true };
      }
      const deltaCount = input.facts.reduce(
        (acc, fact) => (fact.seq > prev.coveredUpToSeq ? acc + 1 : acc),
        0,
      );
      if (deltaCount < minDeltaFacts) {
        return { ...prev, cached: true };
      }
    }

    const prompt = buildFactSummaryPrompt({
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      facts: input.facts,
      goals: input.goals,
      ...(prev ? { previousSummary: prev } : {}),
    });

    const model = input.model || this.options.model;
    const repos = this.options.repos;
    const agentId = newId("summarizer");
    const shouldPersist = Boolean(repos?.tasks.get(input.taskId));

    const emitUpdate = (): void => {
      if (!repos || !shouldPersist) return;
      const latest = repos.agentRuns.get(agentId);
      if (latest) this.options.onAgentUpdate?.(latest);
    };

    if (repos && shouldPersist) {
      repos.agentRuns.create({
        id: agentId,
        taskId: input.taskId,
        kind: "summarizer",
        parentAgentId: null,
        possibilityId: null,
        possibilityDescription: null,
        possibilityPath: null,
        derivedFromCreator: null,
        round: input.round,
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
      emitUpdate();
    }

    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS;
    const callController = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => {
      callController.abort(input.signal?.reason);
    };
    if (input.signal) {
      if (input.signal.aborted) {
        callController.abort(input.signal.reason);
      } else {
        input.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timeoutTimer =
      timeoutMs > 0 && Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            if (!input.signal?.aborted) {
              timedOut = true;
              callController.abort("fact_summarizer_timeout");
            }
          }, timeoutMs)
        : undefined;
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
        systemPrompt: FACT_SUMMARIZER_SYSTEM_PROMPT,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        thinkingLevel: "off",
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

      const text = (await runAbortablePrompt(handle, prompt, callController.signal)).trim();
      if (repos && shouldPersist) {
        const snapshot = serializeSessionTranscript(handle, model);
        repos.agentRuns.update(agentId, {
          status: "completed",
          finishedAt: now(),
          error: null,
          messages: snapshot.messages,
          tokenUsage: snapshot.tokenUsage,
        });
        emitUpdate();
      }

      if (!text) return prev;
      const nextResult: FactSummaryResult = {
        summary: text,
        coveredUpToSeq: latestSeq,
        coveredCount: input.facts.length,
      };
      this.cacheByTask.set(input.taskId, nextResult);
      return nextResult;
    } catch (error) {
      const abortedExternally = Boolean(input.signal?.aborted);
      const aborted = abortedExternally || (!timedOut && isAbortError(error));
      if (repos && shouldPersist) {
        const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
        repos.agentRuns.update(agentId, {
          status: "failed",
          finishedAt: now(),
          error: abortedExternally
            ? "程序停止，任务已暂停"
            : timedOut
              ? `Fact 摘要超时（${Math.round(timeoutMs / 1000)}s），回退使用原始事实`
              : aborted
                ? "程序停止，任务已暂停"
                : error instanceof Error
                  ? error.message
                  : String(error),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitUpdate();
      }
      if (aborted) return undefined;
      if (isLlmApiError(error)) {
        throw error;
      }
      return prev;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      untrack?.();
      handle?.dispose();
    }
  }
}
