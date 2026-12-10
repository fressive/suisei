import type { AgentRunRecord, AgentRunSummary, Fact, Possibility } from "../types.ts";

export interface RetryHandoffInput {
  taskId: string;
  taskTitle: string;
  facts: readonly Fact[];
  possibilities: readonly Possibility[];
  agentRuns: readonly (AgentRunRecord | AgentRunSummary)[];
}

const SKIP_POSITIVE_PREFIXES = [
  "__origin__",
  "__goal__",
  "challenge/",
  "negative/",
  "blocked/",
  "infra/",
  "state/",
  "meta/",
  "intel/",
];
const MAX_HIGHLIGHTS = 6;
const MAX_NEGATIVES = 6;
const MAX_OPEN_POSSIBILITIES = 5;

function truncateOneLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Compile a concise deterministic handoff digest (`RetryHandoff`) whenever a
 * Task resumes after prior execution rounds (e.g. crash recovery, time-budget
 * rotation, or `requeueOnMaxSubagents`), so the next Planner immediately picks
 * up established preconditions and skips falsified dead ends without wasting
 * Round 1 rediscovering context.
 *
 * Returns `undefined` for brand-new Tasks with no prior Subagent/Planner runs.
 */
export function compileRetryHandoffDigest(input: RetryHandoffInput): string | undefined {
  const priorRuns = input.agentRuns.filter(
    (run) => run.kind === "subagent" || run.kind === "planner",
  );
  const subagentRuns = priorRuns.filter((run) => run.kind === "subagent");
  const touchedPossibilities = input.possibilities.some(
    (pos) => pos.concludedAt !== null || pos.owner !== null,
  );
  if (priorRuns.length === 0 && !touchedPossibilities) {
    return undefined;
  }

  let completedCount = 0;
  let failedOrTimeoutCount = 0;
  let maxRound = 0;
  let latestFailureNote: string | undefined;

  for (const run of subagentRuns) {
    if (typeof run.round === "number" && run.round > maxRound) {
      maxRound = run.round;
    }
    if (run.status === "completed") {
      completedCount += 1;
    } else if (run.status === "failed" || run.status === "timeout") {
      failedOrTimeoutCount += 1;
      if (run.error) {
        latestFailureNote = truncateOneLine(run.error, 120);
      }
    }
  }

  const lines: string[] = [
    `本任务「${input.taskTitle}」(${input.taskId}) 已有前置探索记录（恢复/重排交接），请直接从既有断点续推，勿重复开局探测。`,
    `- **历史执行概况**：累计 Subagent ${subagentRuns.length} 次（已完成 ${completedCount}，超时/失败/中止 ${failedOrTimeoutCount}${maxRound > 0 ? `，最高到达第 ${maxRound} 轮` : ""}）${latestFailureNote ? `；最近中断/报错：${latestFailureNote}` : ""}`,
  ];

  const positiveBreakthroughs = input.facts
    .filter(
      (fact) =>
        fact.origin !== "external" &&
        !SKIP_POSITIVE_PREFIXES.some(
          (prefix) => fact.path === prefix || fact.path.startsWith(prefix),
        ),
    )
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_HIGHLIGHTS)
    .reverse();

  if (positiveBreakthroughs.length > 0) {
    lines.push("- **已确立突破与前置事实（优先作为新方向 `from` 锚点）**：");
    for (const fact of positiveBreakthroughs) {
      lines.push(
        `  - \`${fact.id.slice(0, 8)}\` (${fact.path}): ${truncateOneLine(fact.content, 160)}`,
      );
    }
  }

  const negativeFacts = input.facts
    .filter((fact) => fact.path.startsWith("negative/"))
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_NEGATIVES)
    .reverse();

  const falsifiedPossibilities = input.possibilities
    .filter(
      (pos) =>
        pos.concludedAt !== null &&
        pos.toGoalId === null &&
        pos.toFactId !== null,
    )
    .slice(-MAX_NEGATIVES);

  if (negativeFacts.length > 0) {
    lines.push("- **已证伪/排除路径（除非出现新突破 Fact，否则禁止重派）**：");
    for (const fact of negativeFacts) {
      lines.push(
        `  - \`${fact.id.slice(0, 8)}\` (${fact.path}): ${truncateOneLine(fact.content, 150)}`,
      );
    }
  } else if (falsifiedPossibilities.length > 0) {
    lines.push("- **已结案历史方向（避免原样重复）**：");
    for (const pos of falsifiedPossibilities) {
      lines.push(
        `  - \`${pos.id.slice(0, 8)}\` (${pos.path || "general"}): ${truncateOneLine(pos.description, 140)}`,
      );
    }
  }

  const openPossibilities = input.possibilities
    .filter((pos) => pos.concludedAt === null)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, MAX_OPEN_POSSIBILITIES);

  if (openPossibilities.length > 0) {
    lines.push("- **当前仍开放的待续接方向**：");
    for (const pos of openPossibilities) {
      lines.push(
        `  - \`${pos.id.slice(0, 8)}\` (${pos.path || "general"}): ${truncateOneLine(pos.description, 140)}`,
      );
    }
  }

  return lines.join("\n");
}
