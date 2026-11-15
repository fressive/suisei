import { createSubagentSession, runPrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import type { Fact, Goal, Possibility, ThinkingLevel } from "../types.ts";

/**
 * Planner — the main agent's decision step (spec §4.1 step 2).
 *
 * Reads the Task's graph and decides which exploration lines to push. It may
 * also propose new Possibilities to declare.
 *
 * The planner is an LLM, but it is deliberately *not* the same session as the
 * exploring agents: it sees the whole picture (within budget) and only
 * proposes — the graph service validates and commits.
 */

export interface PlanInput {
  taskId: string;
  taskTitle: string;
  goals: Goal[];
  facts: Fact[];
  possibilities: Possibility[];
  /** Number of facts already visible. Used to keep the prompt bounded. */
  maxFacts?: number;
  /** Optional model override for this planning step (e.g. from project settings). */
  model?: string;
  /** Optional thinking level override. */
  thinkingLevel?: ThinkingLevel;
}

export interface Plan {
  /** Possibilities to declare. */
  declare: Array<{
    description: string;
    /** Fact ids supporting this direction. */
    from: string[];
    path: string;
  }>;
  /** Possibility ids to dispatch now, in priority order. */
  dispatch: string[];
  /** Short reasoning, logged for audit. */
  reasoning: string;
}

export interface Planner {
  plan(input: PlanInput): Promise<Plan>;
}

export interface LlmPlannerOptions {
  model?: string;
  /** Fixed working directory. Overrides `resolveCwd`. */
  cwd?: string;
  /**
   * Working directory per Task.
   *
   * The planner runs inside the runtime, so it should see the Task
   * workspace — not the repository the CLI happens to be started from.
   */
  resolveCwd?: (taskId: string) => string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  maxFacts?: number;
}

export class LlmPlanner implements Planner {
  private options: LlmPlannerOptions;

  constructor(options: LlmPlannerOptions = {}) {
    this.options = { ...options };
  }

  updateOptions(
    patch: Partial<Pick<LlmPlannerOptions, "model" | "thinkingLevel" | "maxFacts">>,
  ): void {
    this.options = { ...this.options, ...patch };
  }

  /** The working directory for a Task's planning session. */
  private cwdFor(taskId: string): string {
    if (this.options.cwd) return this.options.cwd;
    if (this.options.resolveCwd) return this.options.resolveCwd(taskId);
    return process.cwd();
  }

  async plan(input: PlanInput): Promise<Plan> {
    const prompt = buildPlanPrompt(input, this.options.maxFacts ?? 80);
    const model = input.model || this.options.model;
    const thinkingLevel = input.thinkingLevel || this.options.thinkingLevel;
    const handle = await createSubagentSession({
      cwd: this.cwdFor(input.taskId),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      // The planner reasons; it does not run commands.
      tools: [],
    });
    try {
      const text = await runPrompt(handle, prompt);
      return parsePlan(text) ?? { declare: [], dispatch: [], reasoning: "" };
    } finally {
      handle.dispose();
    }
  }
}

export function buildPlanPrompt(input: PlanInput, maxFacts: number): string {
  const facts = input.facts.slice(-maxFacts);
  const lines: string[] = [];

  lines.push(
    [
      "你是渗透测试任务的主 Agent，负责调度探索方向。",
      "",
      `## 任务: ${input.taskTitle}`,
      `## Task ID: ${input.taskId}`,
    ].join("\n"),
  );

  if (input.goals.length > 0) {
    lines.push(
      [
        "## 目标 (Goal)",
        "",
        ...input.goals.map(
          (goal) => `- \`${goal.id}\` ${goal.description}${goal.satisfied ? " ✓已满足" : ""}`,
        ),
      ].join("\n"),
    );
  }

  lines.push(
    [
      "## 已知事实",
      "",
      ...facts.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
    ].join("\n"),
  );

  const open = input.possibilities.filter((p) => !p.toFactId && !p.toGoalId);
  lines.push(
    [
      "## 当前探索方向 (Possibility)",
      "",
      ...(open.length > 0
        ? open.map((p) => `- \`${p.id.slice(0, 8)}\` ${p.description} (owner=${p.owner ?? "无"})`)
        : ["（暂无）"]),
    ].join("\n"),
  );

  lines.push(
    [
      "## 你的任务",
      "",
      "1. 声明需要的新探索方向（每个方向必须引用已存在的 fact id 作为依据）。",
      "2. 选择要立即派发的 Possibility id（按优先级，最多 3 个）。",
      "3. 如果所有 Goal 已满足，`dispatch` 返回空数组。",
      "",
      "只输出 JSON:",
      "",
      "```json",
      "{",
      '  "declare": [',
      '    { "description": "尝试 SSH 弱口令登录 host-B", "from": ["fact_id"], "path": "cred/ssh" }',
      "  ],",
      '  "dispatch": ["possibility_id"],',
      '  "reasoning": "为什么这样规划"',
      "}",
      "```",
    ].join("\n"),
  );

  return lines.join("\n\n");
}

/** Parse the planner's output. Tolerates prose around the JSON. */
export function parsePlan(text: string): Plan | undefined {
  const raw = extractJsonObject(text);
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;

  const declare: Plan["declare"] = [];
  if (Array.isArray(obj["declare"])) {
    for (const entry of obj["declare"]) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const description = typeof item["description"] === "string" ? item["description"].trim() : "";
      if (!description) continue;
      const from = Array.isArray(item["from"])
        ? item["from"].filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
      const path = typeof item["path"] === "string" ? item["path"].trim() : "";
      declare.push({ description, from, path });
    }
  }

  const dispatch = Array.isArray(obj["dispatch"])
    ? obj["dispatch"].filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];

  const reasoning = typeof obj["reasoning"] === "string" ? obj["reasoning"].trim() : "";

  return { declare, dispatch, reasoning };
}
