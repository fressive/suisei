import { createSubagentSession, runPrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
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
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /** Maximum Facts handed to the judge. */
  maxFacts?: number;
  /** Working directory for the judge's session. */
  cwd?: string;
}

export class LlmJudgeChecker implements GoalChecker {
  readonly name: string;
  private readonly criteria: string;
  private readonly model?: string;
  private readonly thinkingLevel?: LlmJudgeOptions["thinkingLevel"];
  private readonly maxFacts: number;
  private readonly cwd: string;

  constructor(options: LlmJudgeOptions) {
    this.name = options.name;
    this.criteria = options.criteria ?? "";
    this.model = options.model;
    this.thinkingLevel = options.thinkingLevel;
    this.maxFacts = options.maxFacts ?? 60;
    this.cwd = options.cwd ?? process.cwd();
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

    const handle = await createSubagentSession({
      cwd: this.cwd,
      ...(this.model ? { model: this.model } : {}),
      ...(this.thinkingLevel ? { thinkingLevel: this.thinkingLevel } : {}),
      // The judge reads; it does not run commands.
      tools: ["read"],
    });

    try {
      const text = await runPrompt(handle, prompt);
      const parsed = parseJudgeOutput(text);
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
      return {
        passed: false,
        reason: `评判者执行失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      handle.dispose();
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
  const raw = extractJsonObject(text);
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

  lines.push(
    [
      "你是一个独立的评判者 (judge)。你的任务是审查一份候选证据，判断一个 Goal 是否真的被达成。",
      "",
      "**你不是提出证据的人。** 请严格审查，不要附和。如果证据不足，必须判定为不通过。",
      "",
      "## Goal",
      "",
      ctx.goal.description,
      "",
      "## 判定标准",
      "",
      criteria,
    ].join("\n"),
  );

  if (ctx.candidate) {
    lines.push(["## 候选答案", "", ctx.candidate].join("\n"));
  }

  lines.push(
    [
      "## 候选证据 (Fact)",
      "",
      ...ctx.facts
        .slice(-maxFacts)
        .map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
    ].join("\n"),
  );

  lines.push(
    [
      "## 输出",
      "",
      "只输出 JSON:",
      "",
      "```json",
      "{",
      '  "passed": true,',
      '  "reason": "<理由：说明哪些证据支持或不足以支持这个判定>"',
      "}",
      "```",
      "",
      "`reason` 是必填的 —— 它会被记录为 Fact，评判过程需要可审计。",
    ].join("\n"),
  );

  return lines.join("\n\n");
}
