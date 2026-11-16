import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import { serializeAgentMessages, trackSessionTranscript } from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { AgentRunRecord, Fact, Goal, Possibility, ThinkingLevel } from "../types.ts";
import type { SupervisorDecision } from "../supervisor/supervisor.ts";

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
  /** TaskRunner round index associated with this planning step. */
  round?: number;
  /** Caller-assigned agent run id (used to link spawned subagents). */
  agentId?: string;
  /** Optional parent agent id for lineage tracking. */
  parentAgentId?: string | null;
  /** Optional supervision feedback from the previous round / watchdog. */
  supervisorFeedback?: SupervisorDecision;
  /** Optional signal used to abort an in-flight planning call on pause/stop. */
  signal?: AbortSignal;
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
  /** Shared Pi ModelRuntime resolver for custom providers and credentials. */
  getModelRuntime?: () => Promise<ModelRuntime>;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  maxFacts?: number;
  /** Optional repository bundle for persisting planner runs and transcripts. */
  repos?: Repositories;
  /** Optional callback fired when a planner agent run is created or updated. */
  onAgentUpdate?: (run: AgentRunRecord) => void;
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
    if (input.signal?.aborted) {
      return { declare: [], dispatch: [], reasoning: "" };
    }
    const prompt = buildPlanPrompt(input, this.options.maxFacts ?? 80);
    const model = input.model || this.options.model;
    const thinkingLevel = input.thinkingLevel || this.options.thinkingLevel;
    const repos = this.options.repos;
    const agentId = input.agentId ?? newId("planner");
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
        kind: "planner",
        parentAgentId: input.parentAgentId ?? null,
        possibilityId: null,
        possibilityDescription: null,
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
        // The planner reasons; it does not run commands.
        tools: [],
      });

      if (repos && shouldPersist) {
        untrack = trackSessionTranscript(handle, (messages) => {
          repos.agentRuns.update(agentId, { messages });
          emitUpdate();
        });
      }

      const text = await runAbortablePrompt(handle, prompt, input.signal);
      let parsed = parsePlan(text);
      if (!parsed && !input.signal?.aborted) {
        const repaired = await runAbortablePrompt(handle, buildPlanRepairPrompt(), input.signal);
        parsed = parsePlan(repaired);
      }
      if (!parsed) {
        if (input.signal?.aborted) {
          return { declare: [], dispatch: [], reasoning: "" };
        }
        throw new Error("Planner 输出未包含有效 JSON");
      }

      if (repos && shouldPersist) {
        repos.agentRuns.update(agentId, {
          status: "completed",
          finishedAt: now(),
          error: null,
          messages: serializeAgentMessages(handle.session.messages),
        });
        emitUpdate();
      }
      return parsed;
    } catch (error) {
      const aborted = Boolean(input.signal?.aborted || isAbortError(error));
      if (repos && shouldPersist) {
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
      if (aborted) {
        return { declare: [], dispatch: [], reasoning: "" };
      }
      throw error;
    } finally {
      untrack?.();
      handle?.dispose();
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

  if (
    input.supervisorFeedback &&
    (input.supervisorFeedback.replan ||
      input.supervisorFeedback.unaddressedGoals.length > 0 ||
      input.supervisorFeedback.terminate.length > 0 ||
      input.supervisorFeedback.stalled.length > 0)
  ) {
    const fb = input.supervisorFeedback;
    lines.push(
      [
        "## Supervisor 反馈",
        "",
        `- 巡检结论: ${fb.reasoning}`,
        ...(fb.replan ? ["- 需要调整/重新规划探索方向（原活跃线已走死或停滞）。"] : []),
        ...(fb.unaddressedGoals.length > 0
          ? [`- 尚无人推进的目标 (Goal): ${fb.unaddressedGoals.join(", ")}`]
          : []),
        ...(fb.terminate.length > 0
          ? [`- 已终止的重复线: ${fb.terminate.map((id) => id.slice(0, 8)).join(", ")}`]
          : []),
        ...(fb.stalled.length > 0
          ? [`- 已回收的停滞线: ${fb.stalled.map((id) => id.slice(0, 8)).join(", ")}`]
          : []),
      ].join("\n"),
    );
  }

  lines.push(
    [
      "## 你的任务",
      "",
      "1. 声明需要的新探索方向（每个方向必须引用已存在的 fact id 作为依据）。",
      "2. 选择要立即派发的 Possibility id（按优先级，最多 3 个）。",
      "3. 如果所有 Goal 已满足，`dispatch` 返回空数组。",
      "",
      "注意：Planner 阶段无任何可用工具（禁止输出 DSML/XML 工具调用标签或 bash 命令），请严格只输出 JSON:",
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

function buildPlanRepairPrompt(): string {
  return [
    "你上一条回复没有输出有效 JSON。",
    "Planner 阶段没有任何可执行工具（没有 bash / read / write），请勿输出工具调用标签、伪代码或命令，请根据前面已给事实直接输出唯一一段符合格式要求的 JSON：",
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
  ].join("\n");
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
