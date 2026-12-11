import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import {
  renderAcceptedFlagRecord,
  renderAsset,
  renderBackgroundTasksSection,
  selectSteppedTail,
  sliceProgressTailStable,
  sortPromptAssets,
  summarizeValidationProgress,
  type PromptAsset,
  type PromptBackgroundProcess,
} from "../agent/prompts.ts";
import { serializeSessionTranscript, trackSessionTranscript } from "../agent/transcript.ts";
import { parsePossibilityCostProfile } from "../graph/possibility-cost.ts";
import { newId, now } from "../ids.ts";
import { listOpenPossibilities } from "../graph/open-possibilities.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type {
  AgentRunRecord,
  Fact,
  Goal,
  Possibility,
  PossibilityCostProfile,
  PossibilitySelectionMode,
  ThinkingLevel,
} from "../types.ts";
import type { SupervisorDecision } from "../supervisor/supervisor.ts";
import { isBinaryCategory } from "./category.ts";

const PLANNER_SYSTEM_PROMPT =
  "你是 Suisei 的渗透测试规划 Agent，只负责根据任务图规划与调度探索方向，不使用任何工具，严格输出有效 JSON。";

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
  /** Task-scoped and shared Assets (with product/version/banner & container_status). */
  assets?: PromptAsset[];
  /** Challenge category when known or inferred (`binary` / `web` / `pentest`). */
  category?: string;
  /** Pre-rendered category-aware surface coverage summary. */
  coverageSection?: string;
  /** Prompt summaries of active vulnerability-intel plugins available to Subagents (e.g. Vollection). */
  intelHints?: string[];
  /** Running or recently finished Task-scoped background tasks (`startup` scans / `agent` fuzz jobs). */
  backgroundTasks?: PromptBackgroundProcess[];
  /** Container restart epoch (> 1 means prior dynamic state invalidated). */
  containerEpoch?: number;
  /** Tail of the Task's `progress.log` (shows excluded directions and recent progress). */
  progressTail?: string;
  /** Number of facts already visible. Used to keep the prompt bounded. */
  maxFacts?: number;
  /** Maximum number of possibilities the Planner may dispatch in this round. */
  maxDispatch?: number;
  /** Optional model override for this planning step (e.g. from project settings). */
  model?: string;
  /** Optional thinking level override. */
  thinkingLevel?: ThinkingLevel;
  /** True when operator manually started/resumed an already-finished Task. */
  manualControl?: boolean;
  /** TaskRunner round index associated with this planning step. */
  round?: number;
  /** Caller-assigned agent run id (used to link spawned subagents). */
  agentId?: string;
  /** Optional parent agent id for lineage tracking. */
  parentAgentId?: string | null;
  /** Pre-summarized Fact digest covering earlier rounds/facts (replaces verbose full Fact list). */
  factSummary?: {
    summary: string;
    coveredUpToSeq: number;
    coveredCount: number;
  };
  /** Optional deterministic handoff digest compiled when resuming/requeuing a prior Task. */
  retryHandoffDigest?: string;
  /** Optional supervision feedback from the previous round / watchdog. */
  supervisorFeedback?: SupervisorDecision;
  /** Selection mode governing how Possibilities are prioritized (`"llm"` vs `"programmatic_cost"`). */
  possibilitySelectionMode?: PossibilitySelectionMode;
  /** Newly verified breakthrough Facts eligible for one-time bonus derivation. */
  breakthroughFocus?: {
    facts: Fact[];
    minCount: number;
    targetCount: number;
  };
  /** Summary of soft-frozen scopes / trimmed side-branch facts while focusing on breakthroughs. */
  dormantContext?: {
    frozenScopes: string[];
    omittedFactCount: number;
  };
  /** Optional A* status tags (`SAT`, `PRECONDITIONS_UNMET`) for currently open Possibilities. */
  openPossibilityAnnotations?: Record<string, string>;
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
    /** Optional structured cost & readiness checklist for programmatic A* prioritization. */
    costProfile?: PossibilityCostProfile;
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
  thinkingLevel?: ThinkingLevel;
  maxFacts?: number;
  maxDispatch?: number;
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
    patch: Partial<Pick<LlmPlannerOptions, "model" | "thinkingLevel" | "maxFacts" | "maxDispatch">>,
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
    const prompt = buildPlanPrompt(input, this.options.maxFacts ?? 80, this.options.maxDispatch);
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
        systemPrompt: PLANNER_SYSTEM_PROMPT,
        ...(model ? { model } : {}),
        ...(modelRuntime ? { modelRuntime } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        // The planner reasons; it does not run commands.
        tools: [],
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
        const snapshot = serializeSessionTranscript(handle, model);
        repos.agentRuns.update(agentId, {
          status: "completed",
          finishedAt: now(),
          error: null,
          messages: snapshot.messages,
          tokenUsage: snapshot.tokenUsage,
        });
        emitUpdate();
      }
      return parsed;
    } catch (error) {
      const aborted = Boolean(input.signal?.aborted || isAbortError(error));
      if (repos && shouldPersist) {
        const snapshot = handle ? serializeSessionTranscript(handle, model) : undefined;
        repos.agentRuns.update(agentId, {
          status: "failed",
          finishedAt: now(),
          error: aborted
            ? "程序停止，任务已暂停"
            : error instanceof Error
              ? error.message
              : String(error),
          ...(snapshot ? { messages: snapshot.messages, tokenUsage: snapshot.tokenUsage } : {}),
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

export function buildPlanPrompt(
  input: PlanInput,
  maxFacts: number,
  defaultMaxDispatch = 3,
): string {
  const facts = selectSteppedTail(input.facts, maxFacts, 20);
  const lines: string[] = [];
  const isBinary = isBinaryCategory(input.category);
  const activeIntelHints = (input.intelHints ?? [])
    .map((h) => h.trim())
    .filter((h) => Boolean(h) && (!isBinary || !/\bvollection\b/i.test(h)));
  const hasVollectionHint = !isBinary && activeIntelHints.some((h) => /\bvollection\b/i.test(h));
  const rawMaxDispatch = input.maxDispatch ?? defaultMaxDispatch;
  const maxDispatch =
    typeof rawMaxDispatch === "number" && Number.isFinite(rawMaxDispatch) && rawMaxDispatch >= 1
      ? Math.floor(rawMaxDispatch)
      : 3;
  const newRefHint =
    maxDispatch === 1
      ? "`@new:0`"
      : maxDispatch <= 4
        ? `\`${Array.from({ length: maxDispatch }, (_, idx) => `@new:${idx}`).join("/")}\``
        : `\`@new:0..@new:${maxDispatch - 1}\``;

  const roleHeader = isBinary
    ? "你是二进制安全主 Agent，负责调度可执行文件/固件逆向与二进制漏洞利用的静态及动态探索方向。"
    : "你是渗透测试主 Agent，负责调度探索方向。";

  const categoryRules = isBinary
    ? [
        "- **围绕目标程序与交互服务规划**：仅围绕样本核心机制与缺陷分析派发方向，禁止再声明或派发 `vuln/known-cve` 与无关外部网络/目录探测。",
      ]
    : [];

  // Place static rules and output format at the very front, followed by
  // append-only stepped Facts, and push mutable fields (Assets, Progress,
  // Goals, Coverage, Possibilities, Supervisor feedback) to the tail to maximize KV cache hits.
  const open = listOpenPossibilities(input.possibilities);
  const isProgrammaticCost = input.possibilitySelectionMode === "programmatic_cost";
  const dispatchGoalRule = isProgrammaticCost
    ? input.manualControl
      ? `2. \`dispatch\`：当前启用程序化 A* 最小 Cost 调度，系统将按 \`cost_profile\` 与历史代价自动从全局开放池选取 <=${maxDispatch} 个最优方向（\`dispatch\` 可留空 \`[]\` 或写参考顺序；用户人工续跑模式保持推进）。`
      : `2. \`dispatch\`：当前启用程序化 A* 最小 Cost 调度，系统将按 \`cost_profile\` 与历史代价自动从全局开放池选取 <=${maxDispatch} 个最优方向（\`dispatch\` 可留空 \`[]\` 或写参考顺序）；全部 Goal 满足时返回 \`[]\`。`
    : input.manualControl
      ? `2. \`dispatch\`：按优先级选 <=${maxDispatch} 个立即派发（写已有 id 前 8 位或 ${newRefHint}；不补满即尊重暂缓）；当前处于用户人工接管续跑模式（即使原 Goal 已标记达成，也继续围绕未尽线索或验证假设派发）。`
      : `2. \`dispatch\`：按优先级选 <=${maxDispatch} 个立即派发（写已有 id 前 8 位或 ${newRefHint}；不补满即尊重暂缓）；全部 Goal 满足时返回 \`[]\`。`;
  const taskSteps = [
    isProgrammaticCost
      ? "1. `declare`：声明新方向（`from` 引用已存在 fact id）并填写 `cost_profile` 清单；历史未饱和/不重复方向将留在开放池统一按代价排序。"
      : "1. `declare`：声明代表当前意图的新方向（`from` 引用已存在 fact id）。未在 `declare`/`dispatch` 保留的未认领旧方向将被替换出队列。",
    dispatchGoalRule,
    "3. **批量收敛与前置门禁（先验核验 + 去框架偏置）**：仅当缺少真实外部实体条件（如缺有效会话/凭据、前置入口恒定不可达/阻断）时才可将 `preconditions_met` 设为 `false`；若目标数据/端点已可访问且仅需调用既有工具、解析、解码或执行单步交互，**`preconditions_met` 必须为 `true`**。遇到前置校验门槛时，优先把「单步验证并打通该门槛」拆成独立的 `single_target` `pivot` 节点（不要把 3~4 步串联捆成单一 `hard + multi_step + many` 重链）；针对同一门槛的零成本绕过/格式核查合并到 **1 次** `bfs` 并快速收敛，严禁在无新证据时连续换名派生同类浅层旁路探测。同类变体合并批测，通用 Web 框架/运行时指纹仅作栈参考，不在无征兆时反复派生框架套路分支。",
    "3b. **前置阻塞 = 必须先派「取前置」方向（强制成对声明）**：给任何方向标 `preconditions_met: false` 时，**必须同时声明一条去获取该前置的方向**（典型：`cred/<目标>` 口令喷洒、`prereq/<目标>` 会话样本获取、`prereq/<字段>/structure` 结构探测），并把后者标 `preconditions_met: true` 使其立即可跑。判定口径：只要该前置在本任务内存在**可达成的获取路径**（而非物理上无法取得），就 **必须派**；仅当该前置在本任务条件下根本不可获得时才允许只停放不派。被 `negative/*` 判死的方向，其结论仅在该前置缺席时成立，前置一旦取得应立即重新排队。这是硬要求：只标 false 而不配等效的取前置方向，视为规划失败。",
    "4. **代价清单 (`cost_profile`)**：为每条 `declare` 填写客观属性清单以便加权算分：`expected_cost`(easy/middle/hard)、`scope`(single_target/multi_step/broad_scan)、`need_bruteforce`(bool)、`need_heavy_analysis`(bool)、`estimated_turns`(few/moderate/many)、`preconditions_met`(bool)、`requires_state_mutation`(bool)、`requires_external_dependency`(bool)、`reproducibility`(high/medium/low)、`direct_signal_strength`(strong/medium/weak)、`goal_proximity`(direct_goal/pivot/discovery)、`search_mode`(bfs/dfs)。",
    isBinary
      ? "5. **BFS/DFS 模式与路径组织**：二进制/逆向任务默认 `search_mode: \"dfs\"` 深挖单一分析/利用线；仅需快速盘点多入口或服务功能面时用 `bfs` 并按 `surface/<模块或接口>` 组织路径，通过 `from` 精确引用直接前置 fact id。"
      : `5. **起步多 BFS 并行 + BFS/DFS 混合并发与按面分层路径**：当并发配额允许且存在多个尚未测绘的独立入口、服务或功能域时，依据当前目标实际上下文拆出 ${maxDispatch >= 2 ? `2~${Math.min(maxDispatch, 4)}` : "多"} 条职责互斥的 \`surface/<入口或模块>\` 方向并设 \`search_mode: "bfs"\` 并行测绘；存在多个独立服务/主机端口时优先把并发槽位分摊到不同目标实例，同一服务实例的同一利用阶段（如同一服务上的多个 \`vuln/*\` / \`exploit/*\` 假设）同轮只派发 1 条主攻线，其余同类假设错峰留待后续轮次。同一单个接口内部的多维度假设仍合并由 1 个 BFS Agent 横向过筛（勿拆碎单一端点）。一旦发现明确征兆、凭据或高价值 Sink，即按 \`surface/<功能或接口>/<假设或Sink>\`、\`vuln/*\` 或 \`exploit/*\` 派生 \`search_mode: "dfs"\` 与其余新面 BFS **并行调度**，\`from\` 精确指向直接前置 fact id。`,
  ];
  const exampleJson = `{ "declare": [{ "description": "...", "from": ["fact_id"], "path": "${isBinary ? "binary/analysis" : "cred/ssh"}", "cost_profile": { "expected_cost": "easy", "scope": "single_target", "need_bruteforce": false, "need_heavy_analysis": false, "estimated_turns": "few", "preconditions_met": true, "requires_state_mutation": false, "requires_external_dependency": false, "reproducibility": "high", "direct_signal_strength": "strong", "goal_proximity": "pivot", "search_mode": "dfs" } }], "dispatch": ["${isProgrammaticCost ? "" : "@new:0"}"], "reasoning": "..." }`;

  lines.push(
    [
      roleHeader,
      "## 你的任务",
      ...taskSteps,
      ...categoryRules,
      "",
      "Planner 无任何工具（禁输出工具标签或命令），只输出 JSON:",
      "```json",
      exampleJson,
      "```",
    ].join("\n"),
  );

  if (activeIntelHints.length > 0) {
    lines.push(
      [
        "## 可用知识库插件与资产漏洞联动",
        ...activeIntelHints,
        ...(hasVollectionHint
          ? [
              "**已知漏洞规划原则**：`vollection` 同时支持**资产指纹自动联动（`asset_update` / `record_fact`）**与**Subagent 按需精准调用（`vollection`）**。若 `## 已知事实` 中已有组件的 `intel/vollection/*` 或 `intel/nuclei-*` 节点，表明自动初筛已完成，**不再派发泛化通用检索**，请直接围绕已知高相关 CVE（可用 `vuln/known-cve` 路径，结合 `artifacts/vollection/<CVE-ID>/` 自动解压的 PoC）派发验证与利用；仅在平台提示或源码审计给出具体 CVE 编号、特定短产品词、或需核对影响版本范围时按需调用 `vollection(search/detail/extract_poc)`，已在 `negative/*` 排除的编号不再重复派发。",
            ]
          : []),
      ].join("\n"),
    );
  }

  lines.push(`## 任务: ${input.taskTitle} (${input.taskId})`);

  const handoffDigest = input.retryHandoffDigest?.trim();
  if (handoffDigest) {
    lines.push(["## 重试/恢复交接简报 (RetryHandoff)", handoffDigest].join("\n"));
  }

  const digest = input.factSummary?.summary.trim();
  if (digest) {
    lines.push(
      [`## 已知事实摘要 (覆盖 ${input.factSummary!.coveredCount} 条事实)`, digest].join("\n"),
    );
    const uncovered = input.facts.filter((fact) => fact.seq > input.factSummary!.coveredUpToSeq);
    if (uncovered.length > 0) {
      const tailUncovered = selectSteppedTail(uncovered, maxFacts, 20);
      lines.push(
        [
          `## 最新未摘要事实 (${uncovered.length})`,
          ...tailUncovered.map(
            (fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`,
          ),
        ].join("\n"),
      );
    }
  } else {
    lines.push(
      [
        "## 已知事实",
        ...facts.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
      ].join("\n"),
    );
  }

  const manualFacts = input.facts.filter((fact) => fact.path.startsWith("manual/"));
  if (manualFacts.length > 0) {
    lines.push(
      [
        "## 人工确认环境边界（须严格遵守，禁止质疑、推翻或派发与其冲突的试错方向）",
        "- 以下 `manual/*` 结论由人工/运行方确认，属于权威环境边界（不同于普通探索产出的 `negative/*`，普通 `negative/*` 在前置条件变化后仍可复测）。请直接遵守，严禁继续派发违背这些边界的探测、访问或利用方向：",
        ...manualFacts.map((fact) => `- \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`),
      ].join("\n"),
    );
  }

  const epochWarning =
    input.containerEpoch && input.containerEpoch > 1
      ? `> 容器实例变更: 当前第 ${input.containerEpoch} 个容器实例，优先 \`alive\` 入口；仅动态运行状态与内部地址需一键复验刷新，固有逻辑与已证伪向量保持有效，勿重复基础枚举。`
      : null;

  if (input.assets && input.assets.length > 0) {
    lines.push(
      [
        "## 已知资产与指纹",
        ...(epochWarning ? [epochWarning] : []),
        ...sortPromptAssets(input.assets).map(renderAsset),
      ].join("\n"),
    );
  } else if (epochWarning) {
    lines.push(["## 容器实例状态", epochWarning].join("\n"));
  }

  if (input.progressTail && input.progressTail.trim().length > 0) {
    const sliced = sliceProgressTailStable(input.progressTail, 2_000);
    const body = sliced.truncated ? `…（已截断前部）\n${sliced.text}` : sliced.text;
    lines.push(["## 最近进展 (progress.log)", body].join("\n"));
  }

  if (input.breakthroughFocus && input.breakthroughFocus.facts.length > 0) {
    lines.push(
      [
        `## 重大突破奖励配额（必须基于突破 Fact 派生 ${input.breakthroughFocus.minCount}~${input.breakthroughFocus.targetCount} 个后续方向）`,
        `- 系统已授予一次性 **+${input.breakthroughFocus.targetCount}** 个额外 Subagent 额度专门深化该突破方向。`,
        "- 请优先在本轮 `declare` 派生至少上述数量的后继 `Possibility`：**每条派生方向的 `from` 数组必须包含下列突破 Fact id 之一**（可同时结合其他辅助 Fact 如入口路由、资产或凭证，但不能脱离突破 Fact 单独派生），并在 `dispatch` 中置于最前优先派发；若开放池已有足够未执行衍生方向或关键运行前置已被明确阻断（如后端持续不可达），无需硬凑不满足前置的新方向：",
        ...input.breakthroughFocus.facts.map(
          (fact) => `  - \`${fact.id.slice(0, 8)}\` (${fact.path}): ${fact.content}`,
        ),
      ].join("\n"),
    );
  }

  if (input.goals.length > 0) {
    const validationSummary = summarizeValidationProgress(input.facts);
    lines.push(
      [
        "## 目标 (Goal)",
        ...input.goals.map(
          (goal) => `- \`${goal.id}\` ${goal.description}${goal.satisfied ? " ✓已满足" : ""}`,
        ),
        ...(validationSummary.acceptedRecords.length > 0
          ? [
              `- 已验收 flag 与来源（避免重复派发这些位置）: ${validationSummary.acceptedRecords.map(renderAcceptedFlagRecord).join("；")}`,
            ]
          : []),
      ].join("\n"),
    );
  }

  const activeInFlight = input.possibilities.filter(
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt && Boolean(p.owner),
  );
  if (activeInFlight.length > 0) {
    lines.push(
      [
        `## 当前并行探索中方向 (${activeInFlight.length}) — 其他 Subagent 正在执行，勿重复声明或派发`,
        ...activeInFlight.map(
          (p) => `- \`${p.id.slice(0, 8)}\` (${p.path || "general"}) ${p.description} (owner=${p.owner})`,
        ),
      ].join("\n"),
    );
  }

  lines.push(
    [
      `## 当前探索方向 (Possibility: ${open.length})`,
      ...(open.length > 0
        ? open.map((p) => {
            const note = input.openPossibilityAnnotations?.[p.id];
            return `- \`${p.id.slice(0, 8)}\` (${p.path || "general"}) ${p.description} (owner=${p.owner ?? "无"})${note ? ` ${note}` : ""}`;
          })
        : ["（暂无）"]),
    ].join("\n"),
  );

  const dormant = input.possibilities.filter(
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && Boolean(p.dormantAt),
  );
  if (dormant.length > 0 || (input.dormantContext?.frozenScopes.length ?? 0) > 0) {
    const scopeLabels = input.dormantContext?.frozenScopes ?? [];
    const omittedNote =
      (input.dormantContext?.omittedFactCount ?? 0) > 0
        ? `；已折叠 ${input.dormantContext!.omittedFactCount} 条纯旁路中间 Fact`
        : "";
    lines.push(
      [
        `## 已冻结待命分支 (${dormant.length} 条 · 聚焦突破主链期间暂停，主链受阻将自动解冻；严禁重复声明以下同域旁路${omittedNote})`,
        ...dormant.slice(0, 12).map(
          (p) =>
            `- [DORMANT] \`${p.id.slice(0, 8)}\` (${p.path || "general"}): ${p.description.slice(0, 90)}${p.dormantReason ? ` — ${p.dormantReason}` : ""}`,
        ),
        ...(dormant.length > 12 ? [`- …其余 ${dormant.length - 12} 条冻结分支同上`] : []),
        ...(scopeLabels.length > 0 ? [`- 已冻结域前缀: ${scopeLabels.join(", ")}`] : []),
      ].join("\n"),
    );
  }

  if (input.backgroundTasks && input.backgroundTasks.length > 0) {
    lines.push(
      renderBackgroundTasksSection(
        input.backgroundTasks,
        "## 当前任务后台异步任务 (Task: 跨 Agent 运行；避免重复派发，已完成的扫描/Fuzz 可派发 Subagent 读取 log/out)",
      ),
    );
  }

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
        `- 结论: ${fb.reasoning}`,
        ...(fb.replan ? ["- 需要重新规划探索方向。"] : []),
        ...(fb.unaddressedGoals.length > 0
          ? [`- 未推进 Goal: ${fb.unaddressedGoals.join(", ")}`]
          : []),
        ...(fb.terminate.length > 0
          ? [`- 已终止重复线: ${fb.terminate.map((id) => id.slice(0, 8)).join(", ")}`]
          : []),
        ...(fb.stalled.length > 0
          ? [`- 已回收停滞线: ${fb.stalled.map((id) => id.slice(0, 8)).join(", ")}`]
          : []),
      ].join("\n"),
    );
  }

  return lines.join("\n\n");
}

function buildPlanRepairPrompt(): string {
  return [
    "你上一条回复没有输出有效 JSON。Planner 无任何工具，请直接输出唯一一段 JSON：",
    "```json",
    '{ "declare": [{ "description": "...", "from": ["fact_id"], "path": "cred/ssh" }], "dispatch": ["possibility_id"], "reasoning": "..." }',
    "```",
  ].join("\n");
}

function isPlanCandidate(obj: Record<string, unknown>): boolean {
  return Array.isArray(obj["declare"]) || Array.isArray(obj["dispatch"]);
}

function isRecoveredPlanCandidate(obj: Record<string, unknown>): boolean {
  if (Array.isArray(obj["dispatch"])) return true;
  if (!Array.isArray(obj["declare"])) return false;
  return obj["declare"].some(
    (entry) =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as Record<string, unknown>)["description"] === "string" &&
      ((entry as Record<string, unknown>)["description"] as string).trim().length > 0,
  );
}

function extractPlanJsonObject(text: string): unknown {
  const direct = extractJsonObject(text, isPlanCandidate);
  if (direct !== undefined) return direct;

  // Recover headless plan JSON when an upstream streaming proxy clips the
  // opening `{` or `{"declare` prefix right after thinking blocks.
  const declareKeyMatch = /"declare"\s*:\s*\[/.exec(text);
  if (declareKeyMatch) {
    const recovered = extractJsonObject(
      `{${text.slice(declareKeyMatch.index)}`,
      isRecoveredPlanCandidate,
    );
    if (recovered !== undefined) return recovered;
  }

  const headlessPattern = /(?:^|[\]\s])("\s*:\s*\[)/g;
  for (const match of text.matchAll(headlessPattern)) {
    const full = match[0];
    const group = match[1];
    if (!group || match.index === undefined) continue;
    const quoteOffset = match.index + (full.length - group.length);
    const recovered = extractJsonObject(
      `{"declare${text.slice(quoteOffset)}`,
      isRecoveredPlanCandidate,
    );
    if (recovered !== undefined) return recovered;
  }

  return undefined;
}

/** Parse the planner's output. Tolerates prose around the JSON. */
export function parsePlan(text: string): Plan | undefined {
  const raw = extractPlanJsonObject(text);
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isPlanCandidate(obj)) return undefined;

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
      const costProfile = parsePossibilityCostProfile(
        item["cost_profile"] ?? item["costProfile"] ?? item,
      );
      declare.push({ description, from, path, ...(costProfile ? { costProfile } : {}) });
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
