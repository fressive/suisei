import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, runPrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import { serializeAgentTranscript, trackSessionTranscript } from "../agent/transcript.ts";
import { selectSteppedTail } from "../agent/prompts.ts";
import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { AgentRunRecord, Task, ThinkingLevel } from "../types.ts";
import type { GoalChecker, CheckContext, CheckResult } from "./types.ts";

/**
 * LLM judge checker (spec §6.2).
 *
 * The critical constraint: **the judge must not be the self-certifier.** A
 * judge that shares a session, a model, or a provider with the agent that
 * produced the candidate evidence will simply agree with it.
 *
 * Two mechanisms enforce independence here:
 *
 *  1. The judge runs in its own Pi session, created fresh for each judgment.
 *  2. The judge is configured with an explicit `criteria` string. Without
 *     criteria, a judge tends to confirm rather than audit — so a Goal with
 *     `checker_kind = 'llm'` and empty criteria is rejected up front.
 *
 * The judge must return a reason. The reason becomes a Fact, so the judgment
 * is auditable after the fact.
 */

export interface LlmJudgeOptions {
  name: string;
  /** Explicit judgment criteria. Required. */
  criteria?: string;
  /** Model for the judge. Should differ from the exploring agent's model. */
  model?: string;
  /** Dynamic model resolver (e.g. live settings + project overrides). */
  resolveModel?: (task: Task) => string | undefined;
  /** Shared Pi ModelRuntime resolver for custom providers and credentials. */
  getModelRuntime?: () => Promise<ModelRuntime>;
  thinkingLevel?: ThinkingLevel;
  resolveThinkingLevel?: () => ThinkingLevel | undefined;
  /** Maximum Facts handed to the judge. */
  maxFacts?: number;
  /** Fixed working directory. Overrides `resolveCwd`. */
  cwd?: string;
  /**
   * Working directory per Task.
   *
   * The judge runs inside the runtime, so it should see the Task workspace —
   * not the repository the CLI happens to be started from.
   */
  resolveCwd?: (taskId: string) => string;
  /** Optional repositories for persisting judge token usage & transcripts. */
  repos?: Repositories;
  onAgentUpdate?: (run: AgentRunRecord) => void;
}

export class LlmJudgeChecker implements GoalChecker {
  readonly name: string;
  private readonly criteria: string;
  private readonly model?: string;
  private readonly resolveModel: ((task: Task) => string | undefined) | undefined;
  private readonly getModelRuntime: (() => Promise<ModelRuntime>) | undefined;
  private readonly thinkingLevel?: ThinkingLevel;
  private readonly resolveThinkingLevel: (() => ThinkingLevel | undefined) | undefined;
  private readonly maxFacts: number;
  private readonly cwd: string | undefined;
  private readonly resolveCwd: ((taskId: string) => string) | undefined;
  private readonly repos: Repositories | undefined;
  private readonly onAgentUpdate: ((run: AgentRunRecord) => void) | undefined;

  constructor(options: LlmJudgeOptions) {
    this.name = options.name;
    this.criteria = options.criteria ?? "";
    this.model = options.model;
    this.resolveModel = options.resolveModel;
    this.getModelRuntime = options.getModelRuntime;
    this.thinkingLevel = options.thinkingLevel;
    this.resolveThinkingLevel = options.resolveThinkingLevel;
    this.maxFacts = options.maxFacts ?? 60;
    this.cwd = options.cwd;
    this.resolveCwd = options.resolveCwd;
    this.repos = options.repos;
    this.onAgentUpdate = options.onAgentUpdate;
  }

  /** The working directory for a Task's judging session. */
  private cwdFor(taskId: string): string {
    if (this.cwd) return this.cwd;
    if (this.resolveCwd) return this.resolveCwd(taskId);
    return process.cwd();
  }

  async verify(ctx: CheckContext): Promise<CheckResult> {
    const criteria = this.criteria || ctx.goal.criteria;
    if (!criteria.trim()) {
      return {
        passed: false,
        reason:
          "LLM 评判缺少判定标准 (criteria)。没有标准的评判只会附和，不会审查。请为该 Goal 补充 criteria。",
      };
    }

    const prompt = buildJudgePrompt(ctx, criteria, this.maxFacts);
    const model = this.model || this.resolveModel?.(ctx.task);
    const thinkingLevel = this.thinkingLevel || this.resolveThinkingLevel?.();
    const modelRuntime = this.getModelRuntime ? await this.getModelRuntime() : undefined;

    const repos = this.repos;
    const agentId = newId("judge");
    const shouldPersist = Boolean(repos?.tasks.get(ctx.goal.taskId));
    const emitUpdate = (): void => {
      if (!repos || !shouldPersist) return;
      const latest = repos.agentRuns.get(agentId);
      if (latest) this.onAgentUpdate?.(latest);
    };

    if (repos && shouldPersist) {
      repos.agentRuns.create({
        id: agentId,
        taskId: ctx.goal.taskId,
        kind: "judge",
        parentAgentId: null,
        possibilityId: null,
        possibilityDescription: `Goal 判定: ${ctx.goal.description}`,
        possibilityPath: null,
        derivedFromCreator: null,
        round: null,
        model: model ?? null,
        status: "running",
        startedAt: now(),
        finishedAt: null,
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [ctx.goal.id],
        messages: [],
      });
      emitUpdate();
    }

    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    let untrack: (() => void) | undefined;
    try {
      handle = await createSubagentSession({
        cwd: this.cwdFor(ctx.goal.taskId),
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        // The judge reads; it does not run commands.
        tools: ["read"],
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

      // `throwOnSessionError` is on: an errored judge turn resolves with no
      // verdict. Throwing lands in the catch below, which reports the judge
      // as failed with the model's own error message instead of the much
      // weaker "评判者没有给出可解析的结论".
      const text = await runPrompt(handle, prompt);
      const parsed = parseJudgeOutput(text);
      if (repos && shouldPersist) {
        const snapshot = serializeAgentTranscript(handle.session.messages, model);
        repos.agentRuns.update(agentId, {
          status: "completed",
          finishedAt: now(),
          error: null,
          messages: snapshot.messages,
          tokenUsage: snapshot.tokenUsage,
        });
        emitUpdate();
      }
      if (!parsed) {
        return {
          passed: false,
          reason: `评判者没有给出可解析的结论。原始输出: ${text.slice(0, 500)}`,
        };
      }
      return {
        passed: parsed.passed,
        reason: parsed.reason,
        ...(parsed.factContent ? { factContent: parsed.factContent } : {}),
      };
    } catch (error) {
      if (repos && shouldPersist) {
        const snapshot = handle
          ? serializeAgentTranscript(handle.session.messages, model)
          : undefined;
        repos.agentRuns.update(agentId, {
          status: "failed",
          finishedAt: now(),
          error: error instanceof Error ? error.message : String(error),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
        });
        emitUpdate();
      }
      return {
        passed: false,
        reason: `评判者执行失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      untrack?.();
      handle?.dispose();
    }
  }
}

interface JudgeOutput {
  passed: boolean;
  reason: string;
  factContent?: string;
}

/**
 * Parse the judge's verdict.
 *
 * Accepts either a JSON object or a plain `PASS`/`FAIL` line with a reason.
 * JSON is preferred because it separates the verdict from the reasoning
 * unambiguously.
 */
export function parseJudgeOutput(text: string): JudgeOutput | undefined {
  const raw = extractJsonObject(
    text,
    (obj) => obj["passed"] !== undefined || obj["verdict"] !== undefined,
  );
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const passed = normalizeVerdict(obj["passed"] ?? obj["verdict"]);
    const reason = typeof obj["reason"] === "string" ? obj["reason"].trim() : "";
    if (passed === undefined || !reason) return undefined;
    const factContent = typeof obj["factContent"] === "string" ? obj["factContent"].trim() : "";
    return {
      passed,
      reason,
      ...(factContent ? { factContent } : {}),
    };
  }

  // Fallback: a "PASS: reason" / "FAIL: reason" line.
  const match = /(?:^|\n)\s*(PASS|FAIL)\s*[:：-]\s*(.+)/i.exec(text);
  if (match) {
    const passed = match[1]?.toUpperCase() === "PASS";
    const reason = match[2]?.trim();
    if (reason) return { passed, reason };
  }
  return undefined;
}

function normalizeVerdict(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["pass", "passed", "true", "yes", "通过", "满足"].includes(normalized)) {
      return true;
    }
    if (["fail", "failed", "false", "no", "不通过", "未满足", "reject"].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

function buildJudgePrompt(ctx: CheckContext, criteria: string, maxFacts: number): string {
  const lines: string[] = [];
  const facts = selectSteppedTail(ctx.facts, maxFacts, 15);

  // Place static role, JSON output contract, Goal/criteria, and stepped facts
  // before the volatile candidate result & reproduction details for cache reuse.
  lines.push(
    [
      "你是独立的评判者 (judge)，严格审查具体结果是否真正成立；不成立或证据不足则判定为不通过。",
      "## Goal",
      ctx.goal.description,
      "## 判定标准",
      criteria,
      "## 输出（只输出 JSON，`reason` 必填且将记录为可审计 Fact）",
      "```json",
      '{ "passed": true, "reason": "<判定依据>" }',
      "```",
    ].join("\n"),
  );

  lines.push(
    [
      "## 上下文事实 (Fact，仅供参考，判定依据是待评判结果)",
      ...facts.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
    ].join("\n"),
  );

  lines.push(["## 待评判的结果", ctx.result || ctx.candidate || "(空)"].join("\n"));

  if (ctx.detail) {
    lines.push(["## 复现细节", ctx.detail].join("\n"));
  }

  return lines.join("\n\n");
}
