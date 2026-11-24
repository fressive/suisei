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
  const canUseWebVulnIntel = !isBinary;
  const activeIntelHints = canUseWebVulnIntel
    ? (input.intelHints ?? []).map((h) => h.trim()).filter(Boolean)
    : [];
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
        "- **约束建模优先于盲目猜解**：发现自研 VM/字节码、被裁减/死代码 handler 或多组常量表时，优先派发联合全部已知表与死操作数/常量的等价表达式与仿真求解，兼容大小写前缀（`FLAG{`/`flag{`）。",
      ]
    : [
        "- **过滤宿主网桥网关噪音**：除非配置明确指向，勿把 Docker 网桥网关 IP（如 `172.x.0.1` 宿主机 SSH/评测 `/api/v1/ranges`）当作待攻破靶机；横向优先同网段末段 `>= 2` 节点。",
        "- **反代版本防错配、枚举用户覆盖与跳板并发控制**：多跳代理中须区分入口代理与内网服务自身指纹，勿把外层代理（如 `nginx/1.18.0`）版本号拼接到未暴露版本的内网组件（如 `gunicorn`）查 CVE；已枚举出少量用户名（如 `ssh_users.txt` / 员工表）且认证未突破时，口令方向须覆盖全量已枚举用户名并逐级扩表（必含 `common-1k.txt` 及 `chinese-top10k.txt` / `ncsc-100k.txt`），避免只单盯注释提到的单一账号；同时强制保留题目初始背景中的全部品牌/系统关键词（如 `Weaver`）作为上下文口令种子，使用 `cred_fuzz_gen.py` + `ssh_spray.py`；**同一轮内禁止对同一内网节点或共用同一入口跳板同时派发多个重型口令爆破 Subagent**（防止把跳板 CPU 或靶机 `MaxStartups`/fail2ban 打崩）；若已识别内网节点突发 `Connection refused` 或指纹突变，优先重扫 `/24` 按服务指纹重定位。",
      ];

  // Place static rules and output format at the very front, followed by
  // append-only stepped Facts, and push mutable fields (Assets, Progress,
  // Goals, Coverage, Possibilities, Supervisor feedback) to the tail to maximize KV cache hits.
  const open = listOpenPossibilities(input.possibilities);
  const taskSteps = [
    "1. `declare`：声明新方向（`from` 引用已存在的 fact id）。**你的声明代表当前意图**，本轮未保留在 `declare`/`dispatch` 中的未认领旧方向会被系统替换出队列（想继续保留请原样重声明）。",
    `2. \`dispatch\`：按优先级选 <=${maxDispatch} 个立即派发（写已有 id 前 8 位或 ${newRefHint}；不补满即尊重暂缓）；全部 Goal 满足时返回 \`[]\`。`,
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
        "## 可用漏洞知识库插件（Subagent 工具）",
        ...activeIntelHints,
        "**规划优先与防打崩/前置校验**：已有组件/版本指纹且未系统排查时，优先声明并派发 `vuln/known-cve` 要求 Subagent 先用 `vollection` 查 PoC（嵌套栈须同时查上层产品与底层框架）；**执行前须核实协议/libc/认证等前置条件**，对 Redis/DB 等有状态内网服务须先排完凭据与读取路径，勿过早派发可能打崩进程的溢出/UAF PoC。",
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
      ? `> 容器实例变更: 当前第 ${input.containerEpoch} 个容器实例，优先 \`alive\` 入口；同网段 \`172.x\` 服务 IP 角色可能重分配，勿沿用停用容器内网 IP、webshell 或中继脚本。`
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
