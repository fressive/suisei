import type { AgentTranscriptMessage, Fact, Goal, Possibility } from "../types.ts";
import type { AssembledContext } from "../context/context.ts";
import type { ProgressEntry } from "./progress-log.ts";

/**
 * Prompt construction (spec §5.1).
 *
 * A Subagent receives three parts: scope, delta, directive. The directive
 * states what the agent is chasing; the scope and delta tell it what it
 * already knows. It never receives the whole graph.
 */

export interface PromptAsset {
  id: string;
  name: string;
  kind: string;
  state: string;
  meta?: Record<string, unknown>;
}

export interface PromptInput {
  possibility: Possibility;
  /**
   * The Task's id.
   *
   * The agent needs it to derive the id of the facts it is about to report —
   * a fact id is `sha256(task_id + "\0" + content)`, so with the task id it
   * can compute the id before the fact is written and cite its own new
   * findings as the source of a new direction.
   */
  taskId: string;
  context: AssembledContext;
  goals: Goal[];
  assets: PromptAsset[];
  /**
   * How this agent can reach its Goals' checkers, and any platform commands
   * it may use to obtain its target.
   *
   * The agent may not seal a Goal itself — but it must be able to reach the
   * evidence a checker will judge.
   */
  checkerHints?: string;
  /** Path prefix used to group the facts this agent produces. */
  defaultPath?: string;
  /** Progress log location, so the agent can append to it. */
  progressLogPath?: string;
  /** Workspace directory. */
  workspace: string;
}

export function buildDiscoveryPrompt(input: PromptInput): string {
  const parts: string[] = [];

  parts.push(
    [
      "你是一个渗透测试探索 Agent。你在一个隔离的工作目录中工作。",
      "",
      "## 你的任务",
      "",
      input.possibility.description,
      "",
      `工作目录: ${input.workspace}`,
    ].join("\n"),
  );

  // Goals — the agent knows what it is looking for, but has no authority to
  // declare success (spec §3.3, `intent.md`).
  if (input.goals.length > 0) {
    parts.push(
      [
        "## 目标 (Goal)",
        "",
        ...input.goals.map(
          (goal) =>
            `- [${goal.id}] ${goal.description}${
              goal.criteria ? `\n  判定标准: ${goal.criteria}` : ""
            }`,
        ),
        "",
        "你可以获得 Goal，但**无权宣布达成**。只有主 Agent 会调用 checker 封口。",
        input.checkerHints ? `\nchecker 调用方式:\n${input.checkerHints}` : "",
      ].join("\n"),
    );
  }

  // Scope.
  if (input.context.scope.length > 0) {
    parts.push(["## 已知事实 (作用域)", "", ...input.context.scope.map(renderFact)].join("\n"));
  }

  // Delta.
  if (input.context.delta.length > 0) {
    parts.push(["## 新增事实 (增量)", "", ...input.context.delta.map(renderFact)].join("\n"));
  }

  if (input.assets.length > 0) {
    parts.push(["## 资产 (Asset)", "", ...input.assets.map(renderAsset)].join("\n"));
  }

  parts.push(
    [
      "## 过程记录",
      "",
      "你必须实时记录进度。调用 `record_progress` 工具写入进度文件（追加式，每轮一块）。",
      input.progressLogPath ? `\n进度文件: ${input.progressLogPath}` : "",
      "",
      "`record_progress` 的参数:",
      "- `phase`: 当前阶段 / 正在推进的探索线，例如 recon/host-a",
      "- `goal`: 本轮正在确认什么",
      "- `excluded`: 已排除的方向及原因（可选）",
      "- `evidence`: 原始输出的位置，例如 artifacts/scan.txt（可选）",
      "- `next`: 下一步打算做什么（可选）",
      "",
      "进度文件是过程记录，**不是事实**。",
      "大结果写入 artifacts/ 目录，Fact 里只放结论和引用。",
    ].join("\n"),
  );

  parts.push(
    [
      "## 实时记录事实 (Fact)",
      "",
      "每当你从命令输出、文件内容或平台响应中**确认了一条可独立复核的客观结论**（例如开放端口、有效路由、源码位置、可用凭据或已复现漏洞），请**立刻调用 `record_fact` 工具写入**，一条一条实时落库，不要攒到探索结束再写。",
      "",
      "`record_fact` 的参数:",
      "- `content`: 一条精炼、客观的事实陈述（禁止猜测、计划或未验证的尝试）",
      "- `path`: 分类标签，如 `recon/host-a`、`cred/db`、`vuln/sqli`（显式指定，不要从因果推导）",
      "- `asset`: 关联的 Asset id 或目标地址/名称（可选）",
      "- `product`: 若同时识别出资产运行的产品/组件/框架（如 `nginx`、`Apache httpd`、`OpenSSH`），可配合 `asset` 一并补充（可选）",
      "- `version`: 若同时识别出资产对应版本号（如 `1.24.0`、`2.4.54`），可配合 `asset` 一并补充（可选）",
      "",
      "调用 `record_fact` 会立即返回该 Fact 的短 `id`（8 位，如 `a1b2c3d4`），你可以直接记录并在后续 `possibilities.from` 中引用它。",
    ].join("\n"),
  );

  // Result submission — the Subagent-facing checker tool.
  if (input.goals.length > 0) {
    parts.push(
      [
        "## 提交结果判定",
        "",
        "当你拿到一个**具体结果**时，调用 `submit_result` 工具交给 checker 判定。",
        "",
        "checker 评判的是结果本身，它会独立复测这个结果：",
        "- CTF：提交 flag，例如 `flag{abc}`",
        "- 渗透：提交漏洞结论，例如 `RCE on host-A via stored XSS`",
        "- 代码审计：提交漏洞定位，例如 `SQLi in User.lookup (param id)`",
        "",
        "`submit_result` 的参数:",
        "- `goal_id`: 对应的 Goal id",
        "- `result`: 要评判的具体结果",
        "- `detail`: 复现步骤、目标地址、证据位置（可选，但 checker 复测时需要）",
        "",
        "工具只返回判定结果，**不写入图**。判定结论由主 Agent 记录并封口。",
        "多目标/多 flag 任务在全部完成前会返回「部分成果已接受」，此时请继续探索并提交其余目标；只有明确判定不通过的结果才需要排除。",
      ].join("\n"),
    );
  }

  parts.push(renderDiscoverySubmissionRules(input.taskId));

  return parts.join("\n\n");
}

export type InterruptedStopReason =
  | "timeout"
  | "supervisor_stalled"
  | "supervisor_terminated"
  | "task_stopped";

export interface InterruptedSummaryPromptInput {
  possibility: Possibility;
  taskId: string;
  stopReason: InterruptedStopReason;
  knownFacts: Fact[];
  assets: PromptAsset[];
  goals: Goal[];
  messages: AgentTranscriptMessage[];
  progressEntries: ProgressEntry[];
  lastText?: string;
}

/**
 * Determine whether an interrupted/timed-out Subagent produced enough execution
 * history to warrant a post-interruption Fact summarization pass.
 */
export function hasInterruptedHistory(input: {
  messages: AgentTranscriptMessage[];
  progressEntries: ProgressEntry[];
  lastText?: string;
}): boolean {
  if (input.progressEntries.length > 0) return true;
  const trimmedLast = input.lastText?.trim() ?? "";
  if (trimmedLast.length > 0 && trimmedLast !== "{}") return true;
  return input.messages.some((message) => {
    if (message.role === "toolResult") return true;
    if (message.role !== "assistant") return false;
    return message.blocks.some((block) => {
      if (block.type === "toolCall") return true;
      if (block.type === "text") {
        const trimmed = block.text.trim();
        return trimmed.length > 0 && trimmed !== "{}";
      }
      return false;
    });
  });
}

/**
 * Build a read-only summarization prompt to distill verified intermediate findings
 * from an interrupted/timed-out Subagent transcript into candidate Facts.
 */
export function buildInterruptedSummaryPrompt(input: InterruptedSummaryPromptInput): string {
  const parts: string[] = [
    [
      "你是一个安全探索总结 Agent。下方记录了一个 Subagent 在完成全部探索前被中断的历史过程。",
      "你的任务是从这些历史过程与工具输出中，提炼**已经明确观察并验证的客观中间发现**沉淀为 Fact，避免后续轮次重复劳动。",
      "",
      `中断原因: ${describeStopReason(input.stopReason)}`,
      `原探索方向 (${input.possibility.path || "default"}): ${input.possibility.description}`,
    ].join("\n"),
  ];

  if (input.goals.length > 0) {
    parts.push(
      [
        "## 未达成目标 (仅供参考，禁止猜测已完成 Goal)",
        "",
        ...input.goals.map(
          (goal) =>
            `- [${goal.id}] ${goal.description}${
              goal.criteria ? `\n  判定标准: ${goal.criteria}` : ""
            }`,
        ),
      ].join("\n"),
    );
  }

  if (input.knownFacts.length > 0) {
    parts.push(["## 已知事实 (不要重复汇报)", "", ...input.knownFacts.map(renderFact)].join("\n"));
  }

  if (input.assets.length > 0) {
    parts.push(["## 资产 (Asset)", "", ...input.assets.map(renderAsset)].join("\n"));
  }

  if (input.progressEntries.length > 0) {
    parts.push(
      ["## Subagent 过程记录", "", formatProgressEntries(input.progressEntries)].join("\n"),
    );
  }

  const transcript = formatTranscriptForSummary(input.messages);
  if (transcript) {
    parts.push(["## Subagent 执行历史", "", transcript].join("\n"));
  }

  const trailingText = extractDistinctTrailingText(input.messages, input.lastText);
  if (trailingText) {
    parts.push(["## 中断前最终输出片段", "", truncateSummaryText(trailingText, 6_000)].join("\n"));
  }

  parts.push(
    [
      "## 提炼规则 (严格执行：宁可少一条，不可脏一条)",
      "",
      "- 只将**命令输出、文件内容、HTTP 响应或工具返回值中明确证实**的客观结论写入 `facts`（例如开放端口、已验证路由、已读配置/源码片段、确认有效的凭据或明确复现的现象）。",
      "- 未验证的猜测、单纯尝试但失败/超时的操作、未完成的命令、TODO 计划，**一律不要**写入 `facts`。",
      "- `已知事实` 中已记录过的内容不要重复输出。",
      `- \`path\` 默认沿用或细化原路径 (\`${input.possibility.path || "recon"}\`)。`,
      "- 如果从已验证发现中能明确推导出值得后续继续推进的具体切入点，可在 `possibilities` 中声明；如果没有确定可推进方向或需要重新规划，返回空数组。",
      "- 不要虚构工具输出，如果历史中没有已验证的新事实，`facts` 和 `possibilities` 都返回空数组。",
    ].join("\n"),
  );

  parts.push(renderSubmissionRules(input.taskId));
  return parts.join("\n\n");
}

function renderDiscoverySubmissionRules(taskId: string): string {
  return [
    "## 规则",
    "",
    "- 只有能被独立复核的结论才作为 Fact 通过 `record_fact` 实时汇报。过程中的观察、未验证的猜测一律不记录。",
    "- 每条 Fact 必须是客观陈述，不是建议或计划。",
    "- `path` 是分类标签 (如 `recon/host-a`、`cred/db`、`lateral`)，显式指定，不要从因果推导。",
    "- Possibility 是待验证的假设，`from` 引用支撑它的事实 id。",
    "",
    "### 如何引用事实 id",
    "",
    `当前任务 \`task_id\`: \`${taskId}\``,
    "",
    "在 `possibilities.from` 中可直接引用：",
    "- 上下文中已给出的事实 id（前 8 位即可）",
    "- 本轮每次调用 `record_fact` 后返回给你的新事实短 id",
    "",
    "### 最终回复格式",
    "",
    "所有发现应当已在探索中通过 `record_fact` 实时写入。探索结束后，你的最终回复必须是下面格式的 JSON，且**只包含 JSON**：",
    "",
    "```json",
    "{",
    '  "possibilities": [',
    '    { "from": ["fact_id"], "description": "尝试用 Web 服务拿到 shell", "path": "lateral/host-b" }',
    "  ]",
    "}",
    "```",
    "",
    '若没有需要声明的新探索方向，返回 `{"possibilities": []}` 即可。',
  ].join("\n");
}

function renderSubmissionRules(taskId: string): string {
  return [
    "## 规则",
    "",
    "- 只有能被独立复核的结论才作为 Fact 汇报。过程中的观察、未验证的猜测一律不汇报。",
    "- 每条 Fact 必须是客观陈述，不是建议或计划。",
    "- `path` 是分类标签 (如 `recon/host-a`、`cred/db`、`lateral`)，显式指定，不要从因果推导。",
    "- Possibility 是待验证的假设，`from` 引用支撑它的事实 id。",
    "",
    "### 如何引用事实 id",
    "",
    '事实 id 是 `sha256(task_id + "\\0" + content)` 的十六进制值，`task_id` 见下。',
    "你可以自己算出**本次汇报里新事实**的 id —— 这样就能用自己刚发现的事实作为新方向的依据，",
    "而不必退回到只引用旧事实。",
    "",
    `task_id: \`${taskId}\``,
    "",
    "也可以直接引用上下文中已给出的事实 id（显示的是前 8 位，够用了）。",
    "",
    "### 最终回复格式",
    "",
    "你的最终回复必须是下面格式的 JSON，且**只包含 JSON**：",
    "",
    "```json",
    "{",
    '  "facts": [',
    '    { "content": "host-A 存在可利用的 Web 服务", "path": "recon/host-a", "asset": "asset_id", "product": "nginx", "version": "1.24.0" }',
    "  ],",
    '  "possibilities": [',
    '    { "from": ["fact_id"], "description": "尝试用 Web 服务拿到 shell", "path": "lateral/host-b" }',
    "  ]",
    "}",
    "```",
    "",
    "如果本次探索没有产生任何结论，`facts` 和 `possibilities` 都返回空数组。",
  ].join("\n");
}

function describeStopReason(reason: InterruptedStopReason): string {
  switch (reason) {
    case "timeout":
      return "执行超时 (timeout)";
    case "supervisor_stalled":
      return "长时间无进展被督导回收";
    case "supervisor_terminated":
      return "路线重叠被督导终止";
    case "task_stopped":
      return "任务被手动停止";
  }
}

function formatProgressEntries(entries: ProgressEntry[]): string {
  const rendered = entries.map((entry) => {
    const lines = [`- [${entry.phase}] 目标: ${entry.goal}`];
    if (entry.excluded?.length) lines.push(`  已排除: ${entry.excluded.join(", ")}`);
    if (entry.evidence?.length) lines.push(`  证据: ${entry.evidence.join(", ")}`);
    if (entry.next) lines.push(`  下一步: ${entry.next}`);
    return lines.join("\n");
  });
  return truncateSummaryText(rendered.join("\n"), 8_000, true);
}

function formatTranscriptForSummary(messages: AgentTranscriptMessage[], maxChars = 48_000): string {
  const entries: string[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "system") continue;
    // The initial user message is the full discovery prompt itself, not agent history.
    if (msg.role === "user" && i === 0) continue;

    if (msg.role === "user") {
      const texts = extractTextFromBlocks(msg);
      if (texts) {
        entries.push(`[追加指令]\n${truncateSummaryText(texts, 2_000)}`);
      }
      continue;
    }

    if (msg.role === "assistant") {
      const chunks: string[] = [];
      for (const block of msg.blocks) {
        if (block.type === "text") {
          const trimmed = block.text.trim();
          if (trimmed && trimmed !== "{}") {
            chunks.push(truncateSummaryText(trimmed, 4_000));
          }
        } else if (block.type === "toolCall") {
          chunks.push(
            `[调用工具 ${block.name}] ${truncateSummaryText(JSON.stringify(block.arguments), 1_000)}`,
          );
        }
      }
      if (msg.errorMessage) {
        chunks.push(`[助手错误] ${truncateSummaryText(msg.errorMessage, 1_000)}`);
      }
      if (chunks.length > 0) {
        entries.push(`[Assistant]\n${chunks.join("\n")}`);
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const body = extractTextFromBlocks(msg);
      const header = `[工具结果 ${msg.toolName ?? "tool"}${msg.isError ? " ERROR" : ""}]`;
      const details = [
        body ? truncateSummaryText(body, 3_000) : "",
        msg.errorMessage ? `Error: ${truncateSummaryText(msg.errorMessage, 1_000)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (details) {
        entries.push(`${header}\n${details}`);
      }
    }
  }

  if (entries.length === 0) return "";

  const kept: string[] = [];
  let total = 0;
  let omitted = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const chunk = entries[i]!;
    if (total > 0 && total + chunk.length + 2 > maxChars) {
      omitted = i + 1;
      break;
    }
    kept.push(chunk);
    total += chunk.length + 2;
  }
  kept.reverse();

  const joined = kept.join("\n\n");
  if (omitted > 0) {
    return `[... 已省略早期 ${omitted} 条交互记录 ...]\n\n${joined}`;
  }
  return joined;
}

function extractTextFromBlocks(message: AgentTranscriptMessage): string {
  return message.blocks
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n");
}

function extractDistinctTrailingText(
  messages: AgentTranscriptMessage[],
  lastText?: string,
): string {
  const trimmed = lastText?.trim() ?? "";
  if (!trimmed || trimmed === "{}") return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const msgText = extractTextFromBlocks(msg);
    if (msgText === trimmed) return "";
    break;
  }
  return trimmed;
}

function truncateSummaryText(text: string, limit: number, keepTail = false): string {
  if (text.length <= limit) return text;
  if (keepTail) {
    return `… [truncated ${text.length - limit} chars]\n${text.slice(text.length - limit)}`;
  }
  return `${text.slice(0, limit)}\n… [truncated ${text.length - limit} chars]`;
}

function renderFact(fact: Fact): string {
  const asset = fact.assetId ? ` [asset:${fact.assetId}]` : "";
  return `- \`${fact.id.slice(0, 8)}\` (${fact.path})${asset}: ${fact.content}`;
}

function renderAsset(asset: PromptAsset): string {
  const product = typeof asset.meta?.["product"] === "string" ? asset.meta["product"].trim() : "";
  const version = typeof asset.meta?.["version"] === "string" ? asset.meta["version"].trim() : "";
  const fingerprint = [product, version].filter(Boolean).join(" ");
  return `- [${asset.id}] ${asset.kind} ${asset.name} (${asset.state})${fingerprint ? ` [${fingerprint}]` : ""}`;
}
