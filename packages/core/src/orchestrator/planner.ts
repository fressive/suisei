import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSubagentSession, isAbortError, runAbortablePrompt } from "../agent/pi-runtime.ts";
import { extractJsonObject } from "../agent/parse-submission.ts";
import {
  renderAcceptedFlagRecord,
  renderAsset,
  selectSteppedTail,
  sliceProgressTailStable,
  sortPromptAssets,
  summarizeValidationProgress,
  type PromptAsset,
} from "../agent/prompts.ts";
import { serializeAgentTranscript, trackSessionTranscript } from "../agent/transcript.ts";
import { newId, now } from "../ids.ts";
import { listOpenPossibilities } from "../graph/open-possibilities.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { AgentRunRecord, Fact, Goal, Possibility, ThinkingLevel } from "../types.ts";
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
        const snapshot = serializeAgentTranscript(handle.session.messages, model);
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
        const snapshot = handle
          ? serializeAgentTranscript(handle.session.messages, model)
          : undefined;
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
        "- **围绕二进制本体与服务突破**：若入口 HTTP 仅用于静态下载样本且程序无网络交互，禁止再声明或派发 `vuln/known-cve`、Web 字典爆破（`ffuf`/`dirsearch`）或全端口/UDP 扫描；交互式二进制服务优先派发 checksec/协议解析逆向、缺陷定位与泄露/利用验证。",
        "- **约束建模优先于盲目猜解**：发现自研 VM/字节码或自定义编码/加密变换时，优先派发逆向提取分发逻辑与常量表并做等价表达式/约束求解，兼容大小写前缀（`FLAG{`/`flag{`）。",
      ]
    : [];

  // Place static rules and output format at the very front, followed by
  // append-only stepped Facts, and push mutable fields (Assets, Progress,
  // Goals, Coverage, Possibilities, Supervisor feedback) to the tail to maximize KV cache hits.
  const open = listOpenPossibilities(input.possibilities);
  const dispatchGoalRule = input.manualControl
    ? `2. \`dispatch\`：按优先级选 <=${maxDispatch} 个立即派发（写已有 id 前 8 位或 ${newRefHint}；不补满即尊重暂缓）；当前处于用户人工接管续跑模式（即使原 Goal 已标记达成，也不要仅因 Goal 满足就返回空 \`[]\`，继续围绕未尽线索或验证假设派发）。`
    : `2. \`dispatch\`：按优先级选 <=${maxDispatch} 个立即派发（写已有 id 前 8 位或 ${newRefHint}；不补满即尊重暂缓）；全部 Goal 满足时返回 \`[]\`。`;
  const taskSteps = [
    "1. `declare`：声明新方向（`from` 引用已存在的 fact id）。**你的声明代表当前意图**，本轮未保留在 `declare`/`dispatch` 中的未认领旧方向会被系统替换出队列（想继续保留请原样重声明）。",
    dispatchGoalRule,
    "3. **合并批量探测与源码优先**：同一接口的参数/编码/请求头/WAF绕过变体必须在同一个 Possibility 中通过脚本做矩阵批测，禁止按单个 payload 拆轮次；若存在前端 JS bundle（`/assets/*.js` 等）或已拿 shell/文件读权限，优先安排源码/构建产物（含 `.next/`、`dist/`、路由 manifest）与全量 `env` 审计以提取硬编码凭据、隐藏路由、认证头与过滤逻辑，避免盲扫；仅外层网关 403/429 拦截且已知有效头组合时须延续复用该请求模板。",
    ...(isBinary
      ? []
      : [
          "4. **高开销分支止损与主线收敛**：已有 RCE/DB 注入且存在明确内网服务坐标（如 `*_URL`/`*_HOST` 等服务地址环境变量）时，优先排查完所有内网服务认证头（同脚本测 `Bearer`/`X-*-Token`/`X-Api-Key`）与业务路径，严禁提前派发内核 LPE；无 RCE/文件读前置时不派发 `post-ex/*`；无用户名/弱口令线索的慢速 Web 登录（`>=50ms`/次）在 `cred/*` 跑完一轮 `common-1k` 与上下文派生后即止损，勿拆出“剩余 N 组未测组合”连续接力爆破；局部预览/单种语法的负结论（如仅测试了预览页）不代表整类渲染/注入已高置信排除，若题干暗示的核心机制仍未解释，应优先继续排查未覆盖的渲染语法、占位字段或触发链路。",
        ]),
  ];
  const exampleJson = `{ "declare": [{ "description": "...", "from": ["fact_id"], "path": "${isBinary ? "binary/analysis" : "cred/ssh"}" }], "dispatch": ["@new:0"], "reasoning": "..." }`;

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
        "## 可用知识库插件（Subagent 工具）",
        ...activeIntelHints,
        ...(hasVollectionHint
          ? [
              "**规划优先与防打崩/前置校验**：已有组件/版本指纹且未系统排查时，优先声明并派发 `vuln/known-cve` 要求 Subagent 先用 `vollection` 查 PoC（嵌套栈须同时查上层产品与底层框架）；**执行前须核实协议/libc/认证等前置条件**，对 Redis/DB 等有状态内网服务须先排完凭据与读取路径，勿过早派发可能打崩进程的溢出/UAF PoC；**禁重复已知失败 CVE**：凡已在 `negative/*` 记为已修复/特征不符/利用失败的 CVE-ID，严禁换措辞或引用无关新扫描 Fact 重新派发（除非新拿到源码/凭据/容器重启等可解锁前置条件），已知 CVE 排查无果应转向源码/配置/凭据或其它攻击面。",
            ]
          : []),
      ].join("\n"),
    );
  }

  lines.push(`## 任务: ${input.taskTitle} (${input.taskId})`);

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

  const epochWarning =
    input.containerEpoch && input.containerEpoch > 1
      ? `> 容器实例变更: 当前第 ${input.containerEpoch} 个容器实例，优先 \`alive\` 入口；**仅动态状态失效**（内存/临时 webshell、中继脚本、同网段 \`172.x\` IP 角色与动态 Token 需重测），**静态镜像内的代码逻辑、路由表、WAF 规则与已验证无效向量依然有效**，严禁因重启容器而重新派发已证伪向量或重跑基础端口/字典扫描；首轮优先只派发 1 个单脚本快速回归方向，一次性复验既有利用链并刷新内网坐标。`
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

  if (input.coverageSection && input.coverageSection.trim().length > 0) {
    lines.push(input.coverageSection.trim());
  }

  lines.push(
    [
      `## 当前探索方向 (Possibility: ${open.length})`,
      ...(open.length > 0
        ? open.map(
            (p) =>
              `- \`${p.id.slice(0, 8)}\` (${p.path || "general"}) ${p.description} (owner=${p.owner ?? "无"})`,
          )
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
