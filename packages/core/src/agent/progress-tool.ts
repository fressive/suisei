import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isSameProgressEntry, ProgressLog, type ProgressEntry } from "./progress-log.ts";

/**
 * The `record_progress` tool.
 *
 * `intent.md` requires a discovery-agent to write its progress to a file in
 * real time. Asking the model to "remember to append to a file" is not
 * reliable — it may batch its writes to the very end, or skip them, and then
 * a crashed agent leaves no trace of what it tried.
 *
 * A tool makes the requirement mechanical: one call, one appended block.
 *
 * Note what this tool does *not* do: it does not write to the Fact graph.
 * The progress log is a process record; only the main Agent may land Facts,
 * and only after validating the Subagent's candidates (spec §2, §4.1).
 */

const progressSchema = Type.Object({
  phase: Type.String({
    description: "当前阶段 / 正在推进的探索线，例如 recon/host-a",
  }),
  goal: Type.String({
    description: "本轮正在确认什么",
  }),
  excluded: Type.Optional(
    Type.Array(Type.String(), {
      description: "已排除的方向及原因",
    }),
  ),
  evidence: Type.Optional(
    Type.Array(Type.String(), {
      description: "原始输出的位置，例如 artifacts/scan.txt",
    }),
  ),
  next: Type.Optional(Type.String({ description: "下一步打算做什么" })),
});

export interface ProgressToolOptions {
  /** Directory that holds `progress.log` — the Task root (spec §3.4). */
  dir: string;
  /** Agent identifier, recorded in the log for auditing. */
  agentKey?: string;
  /** Called right after appending an entry (`meta.changed` is false for duplicate consecutive records). */
  onRecord?: (entry: ProgressEntry, meta: { changed: boolean }) => void;
}

/**
 * Build the `record_progress` tool for a Subagent session.
 */
export function createProgressTool(
  options: ProgressToolOptions,
): ToolDefinition<typeof progressSchema> {
  const log = new ProgressLog(options.dir);
  let lastEntry: ProgressEntry | undefined;
  return {
    name: "record_progress",
    label: "Record Progress",
    description:
      "把当前探索进度追加写入进度文件。必须在每轮实质探索后调用一次，让 supervisor 能判断是否停滞，也让后续接手的 agent 不必从零开始。",
    promptSnippet: "record_progress(phase, goal, excluded?, evidence?, next?)",
    parameters: progressSchema,
    async execute(_toolCallId, params) {
      const entry: ProgressEntry = {
        phase: params.phase,
        goal: params.goal,
        ...(params.excluded ? { excluded: params.excluded } : {}),
        ...(params.evidence ? { evidence: params.evidence } : {}),
        ...(params.next ? { next: params.next } : {}),
      };
      const changed = !isSameProgressEntry(lastEntry, entry);
      if (changed) {
        log.append(entry);
        lastEntry = entry;
      }
      options.onRecord?.(entry, { changed });
      return {
        content: [
          {
            type: "text",
            text: changed
              ? `已记录进度到 ${log.path}`
              : `与上一条进度内容相同，未重复写入 ${log.path}；请在取得新观察或切换方向后再更新进度。`,
          },
        ],
        details: { path: log.path, changed },
      };
    },
  };
}
