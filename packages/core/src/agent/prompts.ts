import type { Fact, Goal, Possibility } from "../types.ts";
import type { AssembledContext } from "../context/context.ts";

/**
 * Prompt construction (spec §5.1).
 *
 * A Subagent receives three parts: scope, delta, directive. The directive
 * states what the agent is chasing; the scope and delta tell it what it
 * already knows. It never receives the whole graph.
 */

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
  assets: Array<{ id: string; name: string; kind: string; state: string }>;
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
    parts.push(
      [
        "## 资产 (Asset)",
        "",
        ...input.assets.map(
          (asset) => `- [${asset.id}] ${asset.kind} ${asset.name} (${asset.state})`,
        ),
      ].join("\n"),
    );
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
        "判定不通过时，那个方向就排除了 —— 换一个方向，不要重复提交同一个结果。",
      ].join("\n"),
    );
  }

  parts.push(
    [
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
      `task_id: \`${input.taskId}\``,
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
      '    { "content": "host-A 存在可利用的 Web 服务", "path": "recon/host-a", "asset": "asset_id" }',
      "  ],",
      '  "possibilities": [',
      '    { "from": ["fact_id"], "description": "尝试用 Web 服务拿到 shell", "path": "lateral/host-b" }',
      "  ]",
      "}",
      "```",
      "",
      "如果本次探索没有产生任何结论，`facts` 和 `possibilities` 都返回空数组。",
    ].join("\n"),
  );

  return parts.join("\n\n");
}

function renderFact(fact: Fact): string {
  const asset = fact.assetId ? ` [asset:${fact.assetId}]` : "";
  return `- \`${fact.id.slice(0, 8)}\` (${fact.path})${asset}: ${fact.content}`;
}
