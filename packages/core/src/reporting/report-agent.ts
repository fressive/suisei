import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunRecord,
  AgentTranscriptMessage,
  Fact,
  GraphEvent,
  TaskReport,
} from "../types.ts";
import { resolveReportTemplate } from "./default-template.ts";
import { extractGoalReportContext, type GoalReportContext } from "./goal-path.ts";

export interface ReportPromptRunnerInput {
  model?: string;
  prompt: string;
  maxTokens?: number;
  reasoningMaxTokens?: number;
  timeoutMs?: number;
}

export type ReportPromptRunner = (
  input: ReportPromptRunnerInput,
) => Promise<{ text: string; modelRef?: string }>;

export interface ReportAgentOptions {
  repos: Repositories;
  resolveModel?: (taskId: string) => string | undefined;
  runPrompt: ReportPromptRunner;
  onEvent?: (event: GraphEvent) => void;
  onAgentUpdate?: (agent: AgentRunRecord) => void;
  log?: (
    level: "info" | "warn" | "error",
    message: string,
    context?: { taskId?: string; projectId?: string },
  ) => void;
}

const MAX_PROMPT_WINNING_FACTS = 80;
const MAX_PROMPT_EVIDENCE = 30;

function renderFactLine(fact: Fact): string {
  return `- \`${fact.id.slice(0, 8)}\` [${fact.path}] ${fact.content}`;
}

/** Build the single-turn ReportAgent prompt grounded in the Goal causal path. */
export function buildReportPrompt(context: GoalReportContext, template: string): string {
  const {
    project,
    task,
    goals,
    originFacts,
    winningFacts,
    fallbackFacts,
    winningSteps,
    fallbackSteps,
    goalSections,
    assets,
    acceptedFlags,
    evidenceSnippets,
  } = context;

  const isTaskFinished = task.status === "finished" || task.status === "completed";
  const satisfiedCount = goals.filter((g) => g.satisfied).length;
  const goalSummary = `${satisfiedCount}/${goals.length} 已满足`;

  const renderedTemplate = template
    .replaceAll("{{projectTitle}}", project?.title ?? task.projectId)
    .replaceAll("{{taskTitle}}", task.title)
    .replaceAll("{{taskId}}", task.id)
    .replaceAll("{{taskStatus}}", task.status)
    .replaceAll("{{goalSummary}}", goalSummary);

  const lines: string[] = [
    "你是 Suisei 的安全报告提炼 Agent（ReportAgent）。请严格根据下方“Goal 因果路径证据”与“报告模板”撰写最终 Markdown 渗透测试报告。",
    "",
    "## 撰写要求",
    "1. **严守事实边界**：只能陈述下方已验证事实、资产、Flag 与命令证据中真实出现的内容，禁止编造任何 URL、IP、端口号、口令、命令或未验收的 Flag。",
    "2. **围绕 Goal 路径提炼**：优先按 Goal 因果链条（从初始入口 → 中间突破 → Goal 达成）组织逻辑，自动剔除无效试错与重复探索噪音。",
    "3. **严格遵循模板**：保留模板的一级/二级章节结构与格式风格；把模板里的 `{{...}}` 占位符替换为真实内容；直接输出完整 Markdown 正文（不要用额外说明包裹）。",
    ...(isTaskFinished
      ? []
      : [
          `4. **阶段性报告说明**：当前任务尚未完成（状态为 \`${task.status}\`），请客观总结截至目前已完成目标、阶段性突破线索、已发现资产与待推进方向，明确标注未达成 Goal 的现状，严禁虚构尚未取得的成果。`,
        ]),
    "",
    "## 报告模板",
    "```markdown",
    renderedTemplate.trim(),
    "```",
    "",
    "## 任务与目标信息",
    `- 项目：${project?.title ?? task.projectId} (\`${task.projectId}\`)`,
    `- 任务：${task.title} (\`${task.id}\`) | 状态：${task.status}`,
    ...(task.meta?.difficulty ? [`- 难度：${task.meta.difficulty}`] : []),
    ...(task.meta?.score !== undefined ? [`- 分值：${task.meta.score}`] : []),
    ...goals.map(
      (g) =>
        `- Goal \`${g.id}\`: ${g.description} | 状态: ${g.satisfied ? "已满足" : "未满足"} | 判定方式: ${g.checkerKind}${g.checkerName ? ` (${g.checkerName})` : ""}${g.satisfiedByFactId ? ` | 封口 Fact: \`${g.satisfiedByFactId.slice(0, 8)}\`` : ""}`,
    ),
  ];

  if (acceptedFlags.length > 0) {
    lines.push("", "## 已验收 Flag / 成果", ...acceptedFlags.map((flag) => `- \`${flag}\``));
  }

  if (originFacts.length > 0) {
    lines.push("", "## 题目初始背景与入口信息", ...originFacts.map(renderFactLine));
  }

  if (goalSections.length > 0) {
    lines.push("", "## Goal 因果推导路径");
    for (const section of goalSections) {
      lines.push(`### Goal: ${section.goal.description} (\`${section.goal.id}\`)`);
      if (section.steps.length === 0) {
        lines.push("（无显式 Possibility 因果边记录，请结合下方关键事实归纳）");
      } else {
        for (const step of section.steps) {
          const fromStr =
            step.sourceFactIds.map((id) => `\`${id.slice(0, 8)}\``).join(", ") || "无";
          const toStr =
            step.producedFactIds.map((id) => `\`${id.slice(0, 8)}\``).join(", ") ||
            (step.sealsGoalId ? `Goal \`${step.sealsGoalId}\`` : "无");
          lines.push(
            `- [${step.path || "step"}] ${step.description}（前驱: ${fromStr} → 产出: ${toStr}）`,
          );
        }
      }
    }
  } else if (winningSteps.length > 0) {
    lines.push(
      "",
      "## 关键推进步骤",
      ...winningSteps.map(
        (step) =>
          `- [${step.path || "step"}] ${step.description}（前驱: ${step.sourceFactIds.map((id) => `\`${id.slice(0, 8)}\``).join(", ")}）`,
      ),
    );
  }
  if (fallbackSteps.length > 0) {
    lines.push(
      "",
      "## 阶段性推进步骤",
      ...fallbackSteps.map(
        (step) =>
          `- [${step.path || "step"}] ${step.description}（前驱: ${step.sourceFactIds.map((id) => `\`${id.slice(0, 8)}\``).join(", ")}）`,
      ),
    );
  }

  const keyFacts = (winningFacts.length > 0 ? winningFacts : fallbackFacts).slice(
    -MAX_PROMPT_WINNING_FACTS,
  );
  if (keyFacts.length > 0) {
    lines.push(
      "",
      winningFacts.length > 0
        ? `## 致胜路径关键 Fact (${keyFacts.length})`
        : `## 关键非负结论 Fact (${keyFacts.length})`,
      ...keyFacts.map(renderFactLine),
    );
  }
  if (winningFacts.length > 0 && fallbackFacts.length > 0) {
    const extraFacts = fallbackFacts.slice(-MAX_PROMPT_WINNING_FACTS);
    lines.push("", `## 其他阶段性非负发现 (${extraFacts.length})`, ...extraFacts.map(renderFactLine));
  }

  if (evidenceSnippets.length > 0) {
    lines.push(
      "",
      "## 关联关键命令与操作证据",
      ...evidenceSnippets
        .slice(-MAX_PROMPT_EVIDENCE)
        .map(
          (item) =>
            `- Fact \`${item.factId.slice(0, 8)}\` (${item.agentId}${item.round !== null ? ` R${item.round}` : ""}, tool=${item.toolName ?? "unknown"}): \`${item.commandOrAction}\``,
        ),
    );
  }

  if (assets.length > 0) {
    lines.push(
      "",
      "## 关联资产清单",
      ...assets.slice(0, 40).map((asset) => {
        const fp = [asset.meta?.product, asset.meta?.version, asset.meta?.banner]
          .filter(Boolean)
          .join(" / ");
        return `- [${asset.kind}] \`${asset.name}\` (${asset.state})${fp ? ` — ${fp}` : ""}`;
      }),
    );
  }

  return lines.join("\n");
}

function stripOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Post-finish ReportAgent: distills a Goal-path Markdown report after a Task
 * finishes and releases its container/scheduler slot.
 */
export class ReportAgent {
  private readonly options: ReportAgentOptions;
  private readonly inFlight = new Map<string, Promise<TaskReport>>();

  constructor(options: ReportAgentOptions) {
    this.options = options;
  }

  isGenerating(taskId: string): boolean {
    return this.inFlight.has(taskId);
  }

  async generateTaskReport(input: {
    taskId: string;
    templateOverride?: string;
    reason?: "auto_on_finished" | "manual";
  }): Promise<TaskReport> {
    const existingFlight = this.inFlight.get(input.taskId);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = this.runGeneration(input).finally(() => {
      this.inFlight.delete(input.taskId);
    });
    this.inFlight.set(input.taskId, promise);
    return promise;
  }

  private async runGeneration(input: {
    taskId: string;
    templateOverride?: string;
    reason?: "auto_on_finished" | "manual";
  }): Promise<TaskReport> {
    const { repos } = this.options;
    const task = repos.tasks.get(input.taskId);
    if (!task) {
      throw new Error(`task ${input.taskId} does not exist`);
    }

    const project = repos.projects.get(task.projectId);
    const previousReport = repos.taskReports.get(task.id);
    const createdAt = previousReport?.createdAt ?? now();
    const startedAt = now();
    const model = this.options.resolveModel?.(task.id);
    const agentRunId = newId("reporter");

    const runRecord: AgentRunRecord = {
      id: agentRunId,
      taskId: task.id,
      kind: "reporter",
      parentAgentId: null,
      possibilityId: null,
      possibilityDescription: "提炼 Goal 路径渗透测试报告",
      possibilityPath: "report/goal-summary",
      round: null,
      model: model ?? null,
      status: "running",
      startedAt,
      finishedAt: null,
      error: null,
      factIds: [],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [],
    };
    repos.agentRuns.create(runRecord);
    this.options.onAgentUpdate?.(runRecord);

    const generatingReport: TaskReport = {
      taskId: task.id,
      projectId: task.projectId,
      status: "generating",
      markdown: previousReport?.markdown ?? "",
      model: model ?? null,
      agentRunId,
      error: null,
      createdAt,
      updatedAt: startedAt,
    };
    repos.taskReports.upsert(generatingReport);
    this.emitReportUpdate(generatingReport);
    this.options.log?.(
      "info",
      `task ${task.id} (${task.title}) 已进入 ReportAgent 提炼报告${input.reason === "auto_on_finished" ? "（任务已 finished 并释放资源）" : ""}`,
      { taskId: task.id, projectId: task.projectId },
    );

    try {
      const goals = repos.goals.listByTask(task.id);
      const facts = repos.facts.listByTask(task.id);
      const possibilities = repos.possibilities.listByTaskWithSources(task.id);
      const assets = repos.assets.listForTask(task.projectId, task.id);
      const runs = repos.agentRuns.listByTask(task.id);

      const context = extractGoalReportContext({
        ...(project ? { project } : {}),
        task,
        goals,
        facts,
        possibilities,
        assets,
        runs,
      });
      const template = resolveReportTemplate(project?.settings, input.templateOverride);
      const prompt = buildReportPrompt(context, template);

      const reply = await this.options.runPrompt({
        ...(model ? { model } : {}),
        prompt,
        maxTokens: 4096,
        reasoningMaxTokens: 8192,
        timeoutMs: 90_000,
      });

      const markdown = stripOuterMarkdownFence(reply.text);
      if (!markdown) {
        throw new Error("ReportAgent 返回空报告内容");
      }

      const finishedAt = now();
      const usedModel = reply.modelRef ?? model ?? null;
      const messages: AgentTranscriptMessage[] = [
        {
          role: "user",
          timestamp: Date.parse(startedAt) || Date.now(),
          blocks: [{ type: "text", text: prompt }],
        },
        {
          role: "assistant",
          timestamp: Date.parse(finishedAt) || Date.now(),
          ...(usedModel ? { model: usedModel } : {}),
          blocks: [{ type: "text", text: markdown }],
        },
      ];
      repos.agentRuns.update(agentRunId, {
        status: "completed",
        finishedAt,
        ...(usedModel ? { model: usedModel } : {}),
        messages,
      });
      const updatedRun = repos.agentRuns.get(agentRunId);
      if (updatedRun) {
        this.options.onAgentUpdate?.(updatedRun);
      }

      const readyReport: TaskReport = {
        taskId: task.id,
        projectId: task.projectId,
        status: "ready",
        markdown,
        model: usedModel,
        agentRunId,
        error: null,
        createdAt,
        updatedAt: finishedAt,
      };
      repos.taskReports.upsert(readyReport);
      this.emitReportUpdate(readyReport);
      this.options.log?.(
        "info",
        `task ${task.id} (${task.title}) 报告已生成 (${markdown.length} 字)`,
        {
          taskId: task.id,
          projectId: task.projectId,
        },
      );
      return readyReport;
    } catch (error) {
      const finishedAt = now();
      const message = error instanceof Error ? error.message : String(error);
      repos.agentRuns.update(agentRunId, {
        status: "failed",
        finishedAt,
        error: message,
      });
      const updatedRun = repos.agentRuns.get(agentRunId);
      if (updatedRun) {
        this.options.onAgentUpdate?.(updatedRun);
      }

      const failedReport: TaskReport = {
        taskId: task.id,
        projectId: task.projectId,
        status: "failed",
        markdown: previousReport?.markdown ?? "",
        model: model ?? null,
        agentRunId,
        error: message,
        createdAt,
        updatedAt: finishedAt,
      };
      repos.taskReports.upsert(failedReport);
      this.emitReportUpdate(failedReport);
      this.options.log?.("error", `task ${task.id} (${task.title}) 报告生成失败: ${message}`, {
        taskId: task.id,
        projectId: task.projectId,
      });
      throw error;
    }
  }

  private emitReportUpdate(report: TaskReport): void {
    this.options.onEvent?.({
      type: "task_report_updated",
      taskId: report.taskId,
      projectId: report.projectId,
      report,
    });
  }
}
