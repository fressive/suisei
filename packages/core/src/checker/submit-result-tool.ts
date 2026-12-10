import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CheckerService } from "../checker/checker-service.ts";
import type { CheckRequest } from "../checker/types.ts";
import type { Goal } from "../types.ts";

/**
 * The `submit_result` tool.
 *
 * A discovery-agent that has found something concrete — a flag, an RCE, a
 * SQLi finding — submits it for judgment while it is still exploring, rather
 * than waiting for the end of its run.
 *
 * Two properties are deliberate:
 *
 *  1. **The tool writes nothing.** It asks the checker for a verdict and
 *     returns it. Landing the judgment Fact and sealing the Goal is the main
 *     agent's job (spec §2: the main agent is the single writer). A Subagent
 *     that could seal its own Goal would make the completion state
 *     unfalsifiable.
 *
 *  2. **The verdict is cached per (goal, result).** A CTF submission or a
 *     re-test is not free, and a platform may rate-limit repeated submits.
 *     The same result judged twice gets the same answer without the checker
 *     running twice.
 *
 * The judgment still reaches the graph — the orchestrator collects the
 * pending verdicts after the agent finishes and has the main agent commit
 * them.
 */

const submitResultSchema = Type.Object({
  goal_id: Type.String({
    description: "要判定的 Goal id。必须是当前任务中尚未满足的 Goal。",
  }),
  result: Type.String({
    description:
      "要评判的具体结果。例如 CTF 的 `flag{abc}`、渗透的 `RCE on host-A via stored XSS`、代码审计的 `SQLi in User.lookup (param id)`。",
  }),
  detail: Type.Optional(
    Type.String({
      description: "支持细节：复现步骤、目标地址、证据文件位置。checker 会据此独立复测这个结果。",
    }),
  ),
});

export interface SubmitResultToolOptions {
  /** The checker service. */
  checker: CheckerService;
  /** The open Goals of the current Task, so the tool can validate the id. */
  goals: Goal[];
  /** Optional signal aborted when the enclosing Task stops or satisfies all Goals. */
  signal?: AbortSignal;
  /**
   * Called when a verdict comes back. The orchestrator uses this to collect
   * pending judgments for the main agent to commit.
   */
  onVerdict?: (
    request: CheckRequest & {
      passed: boolean;
      accepted?: boolean;
      reason: string;
      factContent?: string;
    },
  ) => void;
  /**
   * Returns true if passing this Goal satisfies all remaining open Goals for
   * the Task, so the tool can tell the Subagent to stop exploring immediately.
   */
  shouldStopAfterPass?: (goalId: string) => boolean;
}

/**
 * Build the `submit_result` tool for a Subagent session.
 */
export function createSubmitResultTool(
  options: SubmitResultToolOptions,
): ToolDefinition<typeof submitResultSchema> {
  // Cache verdicts so the checker does not run twice for the same result.
  const verdicts = new Map<
    string,
    { passed: boolean; accepted?: boolean; reason: string; factContent?: string }
  >();

  const formatVerdictText = (
    verdict: { passed: boolean; accepted?: boolean; reason: string },
    goalId: string,
  ): string => {
    if (verdict.passed) {
      const base = `checker 判定: 通过 — ${verdict.reason}`;
      if (options.shouldStopAfterPass?.(goalId)) {
        return `${base}\n\n全部 Goal 已达成。请立即停止继续探测或调用其他工具，直接输出最终 JSON 总结结束本次探索。`;
      }
      return base;
    }
    if (verdict.accepted) {
      return `checker 判定: 部分成果已接受（Goal 尚未全部完成）— ${verdict.reason}\n\n请继续探索并提交剩余目标，不要停止或重复提交同一结果。（系统已自动记录 validation/* 并广播，勿再用 record_fact 重复写该已验收 flag 值。）`;
    }
    return `checker 判定: 不通过 — ${verdict.reason}`;
  };

  return {
    name: "submit_result",
    label: "Submit Result",
    description:
      "提交一个具体结果交给 checker 判定（flag、RCE 漏洞、SQLi 发现等）。checker 会独立复测这个结果并返回通过/不通过及理由。判定结论由主 Agent 记录并封口，你只是拿到结果。",
    promptSnippet: "submit_result(goal_id, result, detail?)",
    parameters: submitResultSchema,
    async execute(_toolCallId, params, signal) {
      if (options.signal?.aborted || signal?.aborted) {
        return {
          content: [{ type: "text", text: "任务已停止或已达成 Goal，请立即停止探索。" }],
          details: { ok: false, reason: "aborted" },
          isError: true,
        };
      }

      const goal = options.goals.find((candidate) => candidate.id === params.goal_id);
      if (!goal) {
        return {
          content: [
            {
              type: "text",
              text: `找不到 goal ${params.goal_id}。可用 goal: ${
                options.goals.map((candidate) => candidate.id).join(", ") || "无"
              }`,
            },
          ],
          details: { ok: false, reason: "unknown goal" },
          isError: true,
        };
      }

      const result = params.result.trim();
      if (!result) {
        return {
          content: [{ type: "text", text: "结果不能为空。" }],
          details: { ok: false, reason: "empty result" },
          isError: true,
        };
      }

      const cacheKey = `${params.goal_id}\0${result}`;
      const cached = verdicts.get(cacheKey);
      if (cached) {
        return {
          content: [{ type: "text", text: formatVerdictText(cached, params.goal_id) }],
          details: { ...cached, cached: true },
        };
      }

      const verdict = await options.checker.judge({
        goalId: params.goal_id,
        result,
        ...(params.detail ? { detail: params.detail } : {}),
      });
      verdicts.set(cacheKey, verdict);
      options.onVerdict?.({
        goalId: params.goal_id,
        result,
        ...(params.detail ? { detail: params.detail } : {}),
        ...verdict,
      });

      return {
        content: [{ type: "text", text: formatVerdictText(verdict, params.goal_id) }],
        details: verdict,
      };
    },
  };
}
