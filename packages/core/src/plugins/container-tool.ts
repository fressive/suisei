import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GraphService } from "../graph/graph-service.ts";
import type { Fact } from "../types.ts";
import { now } from "../ids.ts";
import { hasAttemptedPlatformHint, withTaskHintLock } from "./auto-hint.ts";
import { isPlatformRunFinishedError, markContainerAssetsStopped } from "./sync.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import { evaluateHintGate, type HintPolicy } from "./hint-policy.ts";
import type {
  PlatformConfigInput,
  PlatformContainerPlugin,
  PlatformProvider,
} from "../plugins/types.ts";

/**
 * The `container` tool.
 *
 * A platform's target address often only exists once its container is
 * running: the API reports `container_addr` only while `container_status` is
 * `available`. So an agent that has not started the container has nothing to
 * attack.
 *
 * Telling the agent to run a shell command for this does not work — the CLI
 * is not on the agent's PATH, so the command fails, and the agent goes
 * looking for the binary. That happened in the live data: an agent hunting
 * for the `suisei` command read the framework's own source, including its
 * configuration, and then queried the framework's database.
 *
 * **Everything the platform can do is a tool, never a shell command.** The
 * agent asks; the plugin answers. No PATH lookups, no reverse engineering a
 * CLI, no reading the framework's own files.
 *
 * The tool writes the addresses into the Task's Fact graph as Assets and
 * Facts, so the next turn's context contains them.
 */

const containerSchema = Type.Object({
  action: Type.Union(
    [Type.Literal("start"), Type.Literal("close"), Type.Literal("recreate"), Type.Literal("hint")],
    {
      description:
        "start = 启动靶场容器拿入口地址；close = 关闭容器释放资源；recreate = 强制关闭并重建容器实例（仅当确认目标应用进程僵死/全路径异常且无法恢复时使用）；hint = 获取提示（会扣分）",
    },
  ),
  detail: Type.Optional(
    Type.String({
      description: "补充说明，会记录进 Fact（可选）",
    }),
  ),
});

export interface ContainerToolOptions {
  /** The graph, used to record the addresses. */
  graph: GraphService;
  /** The registered platform providers, keyed by kind. */
  providers: Map<string, PlatformProvider>;
  /** The Task this tool belongs to. */
  taskId: string;
  /**
   * The platform configuration for the Task's project, if any.
   *
   * Returns the provider kind alongside the config — the kind selects the
   * provider, the config is what the provider is built with.
   */
  resolveConfig: (taskId: string) => { kind: string; config: PlatformConfigInput } | undefined;
  /** The Task's platform identifier (e.g. a CTF's `unique_code`). */
  resolveExternalId: (taskId: string) => string | undefined;
  /** Record an address as an Asset + Fact on the Task. */
  recordAddresses?: (taskId: string, addresses: string[]) => void;
  /** Optional guard returning an error message when closing would disrupt concurrent work. */
  canClose?: (taskId: string) => string | undefined;
  /** Optional guard (e.g. cooldown) preventing rapid concurrent recreate storms. */
  canRecreate?: (taskId: string) => string | undefined;
  /** Optional short-circuit message when all Goals are already covered and main agent is closing the container. */
  shouldShortCircuitClose?: (taskId: string) => string | undefined;
  /** Optional hook invoked after a container closes cleanly. */
  onClosed?: (taskId: string) => void;
  /** Optional hook invoked after `recreate` completes cleanly. */
  onRecreated?: (taskId: string) => void;
  /** Optional hook invoked when `container(start)` fails because the platform run already ended. */
  onPlatformRunFinished?: (taskId: string, reason: string) => void;
  /**
   * Repositories, so the hint gate can count the Task's spent effort.
   *
   * Without this the gate cannot tell "barely started" from "stuck", and the
   * only safe default is to deny — which is the correct failure direction
   * when points are at stake.
   */
  repos?: Repositories;
  /**
   * Policy for spending a hint.
   *
   * Hints cost points, so the tool refuses one until the Task has spent real
   * effort on a challenge worth the discount. See `hint-policy.ts`.
   */
  hintPolicy?: Partial<HintPolicy>;
}

/**
 * Create the container tool for one Task.
 */
export function createContainerTool(
  options: ContainerToolOptions,
): ToolDefinition<typeof containerSchema> {
  const { providers, taskId } = options;

  const fail = (text: string, reason: string) => ({
    content: [{ type: "text" as const, text }],
    details: { ok: false, reason },
    isError: true,
  });

  /** Resolve the platform plugin for this Task, or explain why not. */
  const resolvePlugin = ():
    | { plugin: PlatformContainerPlugin; provider: PlatformProvider }
    | { error: string; reason: string } => {
    const resolved = options.resolveConfig(taskId);
    if (!resolved) {
      return {
        error: "当前任务没有绑定平台，无法操作容器。",
        reason: "no platform configured",
      };
    }
    const provider = providers.get(resolved.kind);
    if (!provider) {
      return {
        error: `未注册的平台类型 "${resolved.kind}"。`,
        reason: "unknown provider",
      };
    }
    const externalId = options.resolveExternalId(taskId);
    if (!externalId) {
      return {
        error: "当前任务没有平台题目标识，无法操作容器。",
        reason: "task has no external id",
      };
    }
    return { plugin: provider.createPlugin(resolved.config), provider };
  };

  return {
    name: "container",
    label: "Container",
    description:
      "操作靶场容器：start 启动并返回入口地址，close 关闭释放资源，recreate 关闭损坏/僵死实例并重建拉起新容器，" +
      "hint 获取提示（**会按比例扣分，是最后手段**）。" +
      "入口地址只有容器启动后才有 —— 拿到地址才能攻击目标。" +
      "hint 只应在自己多轮推进仍无突破、且题目分值较高时才用；工具会在时机不合适时拒绝并说明原因。" +
      "不要用 shell 去跑平台 CLI，直接用这个工具。",
    promptSnippet: "container(action, detail?)",
    parameters: containerSchema,
    async execute(_toolCallId, params) {
      const resolved = resolvePlugin();
      if ("error" in resolved) {
        return fail(resolved.error, resolved.reason);
      }
      const { plugin, provider } = resolved;
      const externalId = options.resolveExternalId(taskId)!;

      try {
        if (params.action === "start") {
          if (!plugin.startContainer) {
            return fail(`平台 "${provider.label}" 不支持启动容器。`, "containers unsupported");
          }
          const result = await plugin.startContainer(externalId);
          if (result.addresses.length > 0) {
            options.recordAddresses?.(taskId, result.addresses);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  result.addresses.length > 0
                    ? `容器已启动，入口地址: ${result.addresses.join(", ")}` +
                      (params.detail ? `\n${params.detail}` : "")
                    : "容器已启动，但平台还没有返回入口地址（可能仍在拉起，稍后重试）",
              },
            ],
            details: { ok: true, ...result },
          };
        }

        if (params.action === "close") {
          const shortCircuitMsg = options.shouldShortCircuitClose?.(taskId);
          if (shortCircuitMsg) {
            return {
              content: [{ type: "text", text: shortCircuitMsg }],
              details: { ok: true, closed: true, shortCircuited: true },
            };
          }
          const closeBlockedReason = options.canClose?.(taskId);
          if (closeBlockedReason) {
            return fail(
              closeBlockedReason,
              "container close blocked while concurrent agents active",
            );
          }
          if (!plugin.closeContainer) {
            return fail(`平台 "${provider.label}" 不支持关闭容器。`, "containers unsupported");
          }
          const result = await plugin.closeContainer(externalId);
          if (result.closed) {
            const task = options.graph.getTask(options.taskId);
            if (task) {
              markContainerAssetsStopped(options.graph, task);
            }
            options.onClosed?.(options.taskId);
          }
          return {
            content: [
              {
                type: "text",
                text: result.closed ? "容器已关闭，资源已释放。" : "平台未确认关闭。",
              },
            ],
            details: { ok: true, ...result },
          };
        }

        if (params.action === "recreate") {
          const shortCircuitMsg = options.shouldShortCircuitClose?.(taskId);
          if (shortCircuitMsg) {
            return {
              content: [{ type: "text", text: shortCircuitMsg }],
              details: { ok: true, recreated: false, shortCircuited: true },
            };
          }
          const recreateBlockedReason = options.canRecreate?.(taskId);
          if (recreateBlockedReason) {
            return fail(recreateBlockedReason, "container recreate throttled");
          }
          if (!plugin.startContainer) {
            return fail(`平台 "${provider.label}" 不支持启动容器。`, "containers unsupported");
          }
          if (plugin.closeContainer) {
            const closeRes = await plugin.closeContainer(externalId);
            if (closeRes.closed) {
              const task = options.graph.getTask(options.taskId);
              if (task) {
                markContainerAssetsStopped(options.graph, task);
              }
              options.onClosed?.(options.taskId);
            }
          }
          const startRes = await plugin.startContainer(externalId);
          if (startRes.addresses.length > 0) {
            options.recordAddresses?.(taskId, startRes.addresses);
          }
          options.onRecreated?.(options.taskId);
          return {
            content: [
              {
                type: "text",
                text:
                  startRes.addresses.length > 0
                    ? `旧容器已关闭并重建新实例，新入口地址: ${startRes.addresses.join(", ")}` +
                      (params.detail ? `\n${params.detail}` : "")
                    : "已请求关闭并重建容器，但平台尚未返回入口地址（请稍后重试 start）。",
              },
            ],
            details: { ok: true, recreated: true, ...startRes },
          };
        }

        // hint — gated.
        //
        // A hint costs points against the challenge's whole score, with no
        // refund and no un-fetch. Spending it on a challenge the agent is
        // about to solve anyway is a pure loss, so the tool refuses until
        // real effort has been spent on a challenge worth the discount.
        if (!plugin.getHint) {
          return fail(`平台 "${provider.label}" 不提供提示。`, "hints unsupported");
        }
        // The operator's "no assistance" switch short-circuits before the
        // effort/score gate, so no platform call can happen either way.
        if (options.hintPolicy?.disabled) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "提示暂不可取：本次运行不取提示，这是一次无提示的能力测量，请完全依靠自己的侦察与推理推进。\n\n" +
                  "取提示会按比例扣分且不可撤销，所以它被设计成最后手段。",
              },
            ],
            details: { ok: false, reason: "hint gate closed", gate: "disabled" },
            isError: true,
          };
        }
        return await withTaskHintLock(taskId, async () => {
          const currentTask = options.graph.getTask(taskId);
          const currentFacts = options.graph.listFacts(taskId);
          if (hasAttemptedPlatformHint(currentFacts, currentTask?.meta)) {
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    "提示暂不可取：本题的提示已经取过了，不会重复扣分再取一次。请把现有提示当作已知事实使用。\n\n" +
                    "取提示会按比例扣分且不可撤销，所以它被设计成最后手段。",
                },
              ],
              details: { ok: false, reason: "hint gate closed", gate: "already_fetched" },
              isError: true,
            };
          }
          if (options.repos) {
            const gate = evaluateHintGate({
              graph: options.graph,
              repos: options.repos,
              taskId,
              ...(options.hintPolicy ? { policy: options.hintPolicy } : {}),
            });
            if (!gate.allowed) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text:
                      `提示暂不可取：${gate.reason}\n\n` +
                      "取提示会按比例扣分且不可撤销，所以它被设计成最后手段。",
                  },
                ],
                details: { ok: false, reason: "hint gate closed", gate: gate.reason },
                isError: true,
              };
            }
          }
          const result = await plugin.getHint!(externalId);
          const timestamp = now();
          const trimmedHint = result?.trim() ?? "";
          options.graph.updateTaskMeta(taskId, {
            platformHintAttemptedAt: timestamp,
            ...(trimmedHint ? { platformHintFetchedAt: timestamp } : {}),
          });
          if (trimmedHint) {
            const facts = options.graph.listFacts(taskId);
            if (!facts.some((f) => f.path.startsWith("hint/"))) {
              options.graph.addFact({
                taskId,
                content: `平台提示 (${externalId}): ${trimmedHint}`,
                path: `hint/${externalId}`,
                origin: "external",
                discoveredBy: "agent",
              });
            }
          }
          return {
            content: [
              {
                type: "text",
                text: result
                  ? `提示: ${result}\n\n注意：查看提示后提交会按比例扣分。`
                  : "该题目没有提示。",
              },
            ],
            details: { ok: true, hint: result },
          };
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (params.action === "start" && isPlatformRunFinishedError(error)) {
          const task = options.graph.getTask(options.taskId);
          if (task) {
            markContainerAssetsStopped(options.graph, task);
          }
          options.onPlatformRunFinished?.(options.taskId, message);
          return fail(
            `靶场容器已不可恢复（平台运行已结束），系统已触发熔断并停止任务：${message}`,
            message,
          );
        }
        return fail(`操作失败: ${message}`, message);
      }
    },
  };
}

/**
 * The `submit_flag` tool.
 *
 * A CTF platform judges the flag itself, so the agent should hand it over
 * and let the platform answer — not ask a shell command to do it.
 */
const submitFlagSchema = Type.Object({
  flag: Type.String({ description: "要提交的 flag，例如 flag{abc}" }),
  goal_id: Type.Optional(Type.String({ description: "对应的 Goal id（可选）" })),
});

export interface SubmitFlagToolOptions {
  graph: GraphService;
  providers: Map<string, PlatformProvider>;
  taskId: string;
  resolveConfig: (taskId: string) => { kind: string; config: PlatformConfigInput } | undefined;
  resolveExternalId: (taskId: string) => string | undefined;
  onFact?: (fact: Fact) => void;
}

export function createSubmitFlagTool(
  options: SubmitFlagToolOptions,
): ToolDefinition<typeof submitFlagSchema> {
  const { graph, providers, taskId } = options;

  return {
    name: "submit_flag",
    label: "Submit Flag",
    description:
      "把 flag 提交给平台判定，平台会返回对/错。不要用 shell 跑平台 CLI，直接用这个工具。",
    promptSnippet: "submit_flag(flag, goal_id?)",
    parameters: submitFlagSchema,
    async execute(_toolCallId, params) {
      const resolved = options.resolveConfig(taskId);
      if (!resolved) {
        return {
          content: [{ type: "text", text: "当前任务没有绑定平台，无法提交。" }],
          details: { ok: false, reason: "no platform configured" },
          isError: true,
        };
      }
      const provider = providers.get(resolved.kind);
      if (!provider) {
        return {
          content: [{ type: "text", text: `未注册的平台类型 "${resolved.kind}"。` }],
          details: { ok: false, reason: "unknown provider" },
          isError: true,
        };
      }
      const externalId = options.resolveExternalId(taskId);
      if (!externalId) {
        return {
          content: [{ type: "text", text: "当前任务没有平台题目标识，无法提交。" }],
          details: { ok: false, reason: "task has no external id" },
          isError: true,
        };
      }

      const plugin = provider.createPlugin(resolved.config);
      const task = graph.getTask(taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: "找不到当前任务。" }],
          details: { ok: false, reason: "task not found" },
          isError: true,
        };
      }
      try {
        const result = await plugin.submit(task, params.flag);
        const completionSuffix = !result.correct
          ? ""
          : result.completed === true && !/全部通关/.test(result.message ?? "")
            ? "；本题已全部通关"
            : result.completed === false &&
                !/还剩\s*\d+\s*个\s*flag|尚未全部/.test(result.message ?? "")
              ? "；仍有未提交的 flag"
              : "";
        // The verdict is a Fact: it rules the direction in or out.
        const fact = graph.addFact({
          taskId,
          content: result.correct
            ? `平台接受提交的 flag: ${params.flag}（${result.message ?? ""}${completionSuffix}）`.trim()
            : `平台拒绝提交的 flag: ${params.flag}（${result.message ?? ""}）`.trim(),
          path: `validation/${options.resolveExternalId(taskId) ?? "flag"}`,
          origin: "system",
          discoveredBy: "platform",
        });
        if (fact) {
          options.onFact?.(fact);
        }
        const responseText = !result.correct
          ? `平台拒绝了这个 flag。${result.message ?? ""}`
          : result.completed === false
            ? `平台接受了这个 flag。${result.message ?? ""} 题目尚未全部完成，请继续探索并提交剩余 flag。`
            : result.completed === true
              ? `平台接受了这个 flag。${result.message ?? ""} 若仍有未封口的 Goal，请调用 submit_result 提交该 flag 以完成 Goal 封口。`
              : `平台接受了这个 flag。${result.message ?? ""}`;
        return {
          content: [
            {
              type: "text",
              text: responseText,
            },
          ],
          details: { ok: true, ...result },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `提交失败: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          },
          isError: true,
        };
      }
    },
  };
}
