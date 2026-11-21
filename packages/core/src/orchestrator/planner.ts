import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import {
  renderAsset,
  sortPromptAssets,
  summarizeValidationProgress,
  type PromptAsset,
} from "../agent/prompts.ts";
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
  /** Task-scoped and shared Assets (with product/version & container_status). */
  assets?: PromptAsset[];
  /** Prompt summaries of active vulnerability-intel plugins available to Subagents (e.g. Vollection). */
  intelHints?: string[];
  /** Container restart epoch (> 1 means prior dynamic state invalidated). */
  containerEpoch?: number;
  /** Tail of the Task's `progress.log` (shows excluded directions and recent progress). */
  progressTail?: string;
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
    const validationSummary = summarizeValidationProgress(input.facts);
    lines.push(
      [
        "## 目标 (Goal)",
        "",
        ...input.goals.map(
          (goal) => `- \`${goal.id}\` ${goal.description}${goal.satisfied ? " ✓已满足" : ""}`,
        ),
        ...(validationSummary.acceptedFlags.length > 0
          ? [
              `- 已通过平台验收的 flag（避免重复定位同源 flag）: ${validationSummary.acceptedFlags.join(", ")}`,
            ]
          : []),
      ].join("\n"),
    );
  }

  if (input.assets && input.assets.length > 0) {
    lines.push(
      [
        "## 已知资产与指纹",
        ...(input.containerEpoch && input.containerEpoch > 1
          ? [
              "",
              `> 容器实例变更提醒: 当前为第 ${input.containerEpoch} 个容器实例，请优先基于 \`alive\` 入口规划探索，不要沿用已停用旧容器的动态内网 IP 或临时 webshell。`,
            ]
          : []),
        "",
        ...sortPromptAssets(input.assets).map(renderAsset),
      ].join("\n"),
    );
  }

  const activeIntelHints = (input.intelHints ?? []).map((h) => h.trim()).filter(Boolean);
  if (activeIntelHints.length > 0) {
    lines.push(
      [
        "## 可用漏洞知识库插件（Subagent 工具）",
        "",
        ...activeIntelHints,
        "",
        "**规划优先级原则**：当已知事实或资产指纹中包含明确产品名/组件/版本号（如 Web 框架、AI 平台、CMS、中间件等）且尚未系统核查其历史漏洞时，应**优先声明并派发 `vuln/known-cve` 探索方向，要求 Subagent 先用 `vollection`（`search` -> `detail` -> `extract_poc`）检索并实测现成 PoC，再考虑通用 `web_search` 或盲测**。",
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

  if (input.progressTail && input.progressTail.trim().length > 0) {
    const trimmed =
      input.progressTail.length > 2_500
        ? `…（已截断前部）\n${input.progressTail.slice(-2_500)}`
        : input.progressTail;
    lines.push(["## 最近探索进展与已排除方向 (progress.log)", "", trimmed].join("\n"));
  }

  const open = input.possibilities.filter((p) => !p.toFactId && !p.toGoalId && !p.supersededAt);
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
      "2. 选择要立即派发的探索方向（按优先级，最多 3 个）：",
      "   - 既可填写上方已存在的 `possibility_id`（前 8 位或完整 ID）；",
      "   - 也可直接引用本轮 `declare` 数组中刚声明的方向，格式为 `@new:0`、`@new:1`、`@new:2`（对应 `declare` 数组下标），首轮即可按你指定的优先级直接派发。",
      "   - 若你刻意决定本轮暂缓某些方向，只在 `dispatch` 中列出要立即派发的方向，系统会尊重你的选择，不再强行补满剩余槽位。",
      "3. 如果所有 Goal 已满足，`dispatch` 返回空数组。",
      "",
      "**禁止在无明显提示下规划爆破方向**：除非已有源码、配置文件或页面注释明确提示存在弱口令或特定命名规律，否则不要声明大范围口令/密钥/Token 爆破方向，优先从漏洞利用、配置泄漏或认证绕过突破。",
      "**核验负结论的覆盖边界**：看到“口令/爆破失败”Fact 时，先检查其实际覆盖的用户名与词表范围——若前序只测试了单个默认账户（如仅测 `admin`）或误用了 Web 路径词表，而未覆盖其他已枚举系统/应用用户，切勿笼统认定所有账户均无弱口令。",
      "**过滤宿主网桥网关噪音**：不要将 Docker 默认网桥网关 IP（如 `172.x.0.1` 的宿主机管理 SSH 或 `/api/v1/ranges` 评测接口）误判为待攻破靶机容器，除非源码、环境变量或配置显式指向该网关地址；内网横向优先同网段其他业务节点（末段 `>= 2` 或 `/etc/hosts` 主机名）。",
      "",
      "**你的声明代表当前意图，不是待办清单**：本轮 `declare` 之外、且尚未开始探索的旧方向会被系统替换出候选队列。" +
        "所以只声明你**现在**真正想做的方向；仍然值得做的旧方向，请原样重新声明一遍（描述与 path 保持一致即可），" +
        "否则它们会被当作已被放弃。",
      "",
      "注意：Planner 阶段无任何可用工具（禁止输出 DSML/XML 工具调用标签或 bash 命令），请严格只输出 JSON:",
      "",
      "```json",
      "{",
      '  "declare": [',
      '    { "description": "尝试 SSH 弱口令登录 host-B", "from": ["fact_id"], "path": "cred/ssh" }',
      "  ],",
      '  "dispatch": ["@new:0"],',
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

/**
 * Resolve `plan.dispatch` references (including `@new:<index>` / `declare[index]`
 * or exact declared path/description matches) against the newly created Possibility ids.
 */
export function resolvePlanDispatchIds(
  plan: Plan,
  declaredIdByIndex: ReadonlyArray<string | undefined>,
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined): void => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    resolved.push(trimmed);
  };

  const uniqueIndexByKey = (
    extractor: (item: Plan["declare"][number]) => string,
  ): Map<string, number> => {
    const counts = new Map<string, number>();
    const indices = new Map<string, number>();
    plan.declare.forEach((item, index) => {
      const key = extractor(item).trim();
      if (!key) return;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      indices.set(key, index);
    });
    const unique = new Map<string, number>();
    for (const [key, count] of counts) {
      if (count === 1) {
        unique.set(key, indices.get(key)!);
      }
    }
    return unique;
  };

  const byUniquePath = uniqueIndexByKey((item) => item.path);
  const byUniqueDescription = uniqueIndexByKey((item) => item.description);

  for (const rawEntry of plan.dispatch) {
    const token = rawEntry.trim();
    if (!token) continue;
    const indexMatch = token.match(/^(?:@?new[:._-]?|declare\[)(\d+)\]?$/i);
    if (indexMatch) {
      const idx = Number(indexMatch[1]);
      if (Number.isInteger(idx) && idx >= 0 && idx < declaredIdByIndex.length) {
        push(declaredIdByIndex[idx]);
      }
      continue;
    }
    const pathIdx = byUniquePath.get(token);
    if (pathIdx !== undefined && declaredIdByIndex[pathIdx]) {
      push(declaredIdByIndex[pathIdx]);
      continue;
    }
    const descIdx = byUniqueDescription.get(token);
    if (descIdx !== undefined && declaredIdByIndex[descIdx]) {
      push(declaredIdByIndex[descIdx]);
      continue;
    }
    push(token);
  }

  return resolved;
}
