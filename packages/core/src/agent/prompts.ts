import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTranscriptMessage, Fact, Goal, Possibility } from "../types.ts";
import type { AssembledContext } from "../context/context.ts";
import type { ProgressEntry } from "./progress-log.ts";
import { extractTaskContainerScope } from "./network-scope.ts";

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

export interface ValidationProgressSummary {
  acceptedFlags: string[];
  rejectedFlags: string[];
  notes: string[];
}

const FLAG_TOKEN_RE = /flag\{[^}]+\}/gi;
const ACCEPTED_FACT_RE = /(平台接受|平台已接收|部分成果已提交|已满足)/;
const REJECTED_FACT_RE = /(平台拒绝|未满足|flag 错误)/;

/** Collect accepted/rejected flag verdicts from recorded `validation/*` Facts. */
export function summarizeValidationProgress(facts: readonly Fact[]): ValidationProgressSummary {
  const acceptedFlags = new Set<string>();
  const rejectedFlags = new Set<string>();
  const notes = new Set<string>();

  for (const fact of facts) {
    if (!fact.path.startsWith("validation/")) continue;
    const isRejected = REJECTED_FACT_RE.test(fact.content);
    const isAccepted =
      ACCEPTED_FACT_RE.test(fact.content) &&
      !fact.content.includes("未满足") &&
      !fact.content.includes("平台拒绝");
    const tokens = fact.content.match(FLAG_TOKEN_RE) ?? [];
    if (isAccepted) {
      for (const token of tokens) acceptedFlags.add(token);
      notes.add(fact.content);
    } else if (isRejected) {
      for (const token of tokens) rejectedFlags.add(token);
      notes.add(fact.content);
    }
  }

  return {
    acceptedFlags: Array.from(acceptedFlags),
    rejectedFlags: Array.from(rejectedFlags),
    notes: Array.from(notes),
  };
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_TOOLS_FILE = resolve(MODULE_DIR, "../../../../tools.txt");
const CONTAINER_TOOLS_FILE = "/tools.txt";
const MAX_TOOL_REFERENCE_CHARS = 12_000;

/**
 * Load the agent runtime tool reference file (`tools.txt`).
 *
 * Resolution order:
 *   1. Explicit `filePath` argument
 *   2. `process.env.SUISEI_TOOLS_FILE`
 *   3. `/tools.txt` inside the Docker runtime
 *   4. Repository root `tools.txt`
 */
export function loadAgentToolReference(filePath?: string): string | undefined {
  const envPath = process.env["SUISEI_TOOLS_FILE"]?.trim();
  const candidates = filePath?.trim()
    ? [filePath.trim()]
    : [...(envPath ? [envPath] : []), CONTAINER_TOOLS_FILE, REPO_TOOLS_FILE];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const content = readFileSync(candidate, "utf8").trim();
      if (!content) continue;
      return content.length > MAX_TOOL_REFERENCE_CHARS
        ? `${content.slice(0, MAX_TOOL_REFERENCE_CHARS)}\n… [truncated]`
        : content;
    } catch {
      // Try next candidate if unreadable.
    }
  }
  return undefined;
}

export interface DiscoverySystemPromptInput {
  taskId: string;
  containerEntrypoints?: string[];
  sharedArtifactsDir?: string;
  toolReference?: string;
  webAccessEnabled?: boolean;
  intelHints?: string[];
}

/**
 * Build durable system-level guardrails injected via Pi's `appendSystemPrompt`
 * so long multi-turn exploration and context compaction do not drop core rules.
 */
export function buildDiscoverySystemPrompt(input: DiscoverySystemPromptInput): string {
  const lines: string[] = [
    "## Suisei 探索执行规范与安全边界",
    "",
    `- 当前任务 ID: \`${input.taskId}\``,
    "- 禁止读取、修改或执行框架自身源码、配置及 SQLite 数据库。",
  ];

  if (input.containerEntrypoints && input.containerEntrypoints.length > 0) {
    lines.push(
      `- **严格目标网络边界**：当前任务由平台分配独立靶场入口 ${input.containerEntrypoints.join(", ")}。` +
        "只允许攻击上述精确 IP:Port，**严禁从攻击机侧扫描入口所在 /24 或 /18 网段的其他 IP**（同网段相邻 IP 属于并发评测中的其他题目容器）；" +
        "若存在多节点内网目标，必须先攻破当前入口容器，再从容器内部网络（如 172.x、ip route、/etc/hosts）发现并经由容器跳板访问，同时注意区分 Docker 默认网桥网关（如 `172.x.0.1` 常见为评测宿主机 `/api/v1/ranges` 或宿主机 SSH 管理面，除非源码/配置明确指向，否则不要把网桥网关 `.0.1` 当作题目靶机容器持续攻击）。",
    );
  }

  lines.push(
    "- **禁止在无明显提示下进行爆破**：严禁在缺少源码线索、配置文件提示或页面“弱口令/存在特定接口”等明确依据的情况下，对登录口、SSH、Token/Session 密钥、密码或哈希展开大词表/盲目爆破；仅在已有明确提示时使用小规模精准常用词表结合全量已枚举用户名定向验证，且严禁误将目录路径词表（如 `onelistforall*.txt`）当作密码词表使用。",
    "- **严谨限定负结论边界**：记录“弱口令/枚举均失败”等负结论 Fact 时，必须明确列出实际覆盖的精确用户名列表、词表规模/代表样本与目标端口（如 `仅测 admin × top10 失败`）；严禁将单一用户名或残缺字典的失败外推为“全部枚举用户（如 `devops`/`www-data`/`root`）均无弱口令”，以免误导后续规划提前放弃。",
    "- **耗时操作前先报进度**：启动预计耗时超过 30 秒的扫描、枚举或凭据验证脚本前，先调用 `record_progress` 写明目标、范围与脚本路径，避免长命令期间因无进度日志被误判停滞。",
    "- **并发与探测速率限制**：HTTP 爆破、目录枚举或盲注并发不得超过 10；每条 curl/扫描命令必须设置超时（如 `--max-time 8`），优先小字典与源码 clues，禁止单条命令长时间阻塞或大字典空转。",
    "- **防自毁与无损探索**：测试 LFI/文件包含前优先尝试只读协议（`php://filter`、`/proc/self/environ`、`session`）；若需向 Web 日志写探针，先用无语法破坏的纯文本标记确认包含路径，严禁直接向共享 `access.log`/`error.log` 写入残缺可执行代码（如未闭合 PHP 标签）。",
    "- **实时沉淀**：每确认一条客观发现立即调用 `record_fact`；每推进一轮实质探索且方向/目标变化时调用 `record_progress`。",
    "- **脚本落盘防截断**：编写多行 Python/C 分析或验证脚本时优先使用 `write` 工具写入文件后再用 `bash` 执行，避免在 `bash` JSON 参数中内联超长 heredoc 导致参数截断失败。",
    "- **控制单步思考长度**：避免在单次回复的纯推导中耗尽输出上限；每推导 1–2 个可检验假设就通过脚本实测验证，得出负结论及时 `record_fact`。",
  );

  if (input.sharedArtifactsDir) {
    lines.push(
      `- **工作区隔离**：当前 \`cwd\` 仅属于本 Subagent；需长期留存供跨轮次查看的大输出请写入 \`${input.sharedArtifactsDir}/\`（以 agent 前缀命名防覆盖）。`,
    );
  }

  for (const hint of input.intelHints ?? []) {
    if (hint.trim()) {
      lines.push(hint.trim());
    }
  }

  if (input.webAccessEnabled) {
    lines.push(
      "- **公网情报检索（`pi-web-access`）**：已挂载 `web_search` / `fetch_content` / `get_search_content` 工具，可用于检索公开 CVE 公告、PoC/漏洞细节、组件官方文档或 GitHub 仓库（识别到组件/版本/CVE 时应**先查 `vollection`（`search` -> `detail` -> `extract_poc`），未命中再调用 `web_search`**；访问靶场私有 IP 入口仍须通过 `bash`/`curl`）。",
      '- **检索式要带特征，不要泛搜**：检索目标组件的漏洞时，query 里必须同时带上**组件名 + 版本号 + 漏洞类型或端点特征**，例如 `"Gradio 4.12.0 CVE arbitrary file read /file= endpoint"`、`"gunicorn 22.0.0 request smuggling Transfer-Encoding"`。' +
        '只搜 `"<组件> CVE"` 通常只能拿到 CVE 编号，拿不到可用的端点与参数；**目标是拿到可直接复现的利用细节**（具体路径、请求体、函数名），而不是一个 CVE 号。搜到编号后继续用 `fetch_content` 抓取对应的 advisory / PoC 页面正文。',
      "- **严禁检索本题题解、writeup 或现成 flag**：禁止用题号、题面标题、题面原文、access code、flag 格式等**本题特征**去搜题解、赛后 writeup、官方解法仓库或现成 flag；也禁止在检索结果里挑选与本题无关的 flag 提交。" +
        "允许检索的是**目标的公开技术情报**：组件的已知漏洞与 PoC、官方文档、源码、通用漏洞分析。若检索结果里出现了明显属于其它题目的 flag，必须忽略并继续按本地样本独立推导。" +
        "**本题的凭据必须来自对本地样本的实测**，外部题解既不计入成绩也可能串题。",
    );
  }

  if (input.toolReference?.trim()) {
    lines.push("", "## 可用环境与工具参考", "", "```text", input.toolReference.trim(), "```");
  }

  return lines.join("\n");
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
  /**
   * The challenge category, when known (`web` / `reverse` / `pwn` /
   * `pentest` / `cloud` / `misc`).
   *
   * Selects the playbook below. The default prompt is a web-pentest prompt;
   * giving it to a reverse-engineering task sends the agent at an HTTP
   * endpoint that does not exist.
   */
  category?: string;
  /**
   * Stage-advancement discipline plus the not-yet-tried attack surfaces,
   * pre-rendered by the caller.
   *
   * Passed as text rather than computed here so the prompt module does not
   * depend on the orchestrator's coverage view — the dependency would be
   * circular, and the discipline is caller policy, not prompt vocabulary.
   */
  coverageDiscipline?: string;
  /**
   * Remaining wall-clock budget for this one Subagent, pre-rendered by the
   * caller. Without it an agent keeps enumerating until the hard timeout,
   * and the salvage path — not the agent — decides what the round produced.
   */
  budgetHint?: string;
  /** Shared task artifacts directory across Subagent runs. */
  sharedArtifactsDir?: string;
  /** External challenge identifier if bound to a benchmark/CTF platform. */
  externalId?: string | null;
  /** External container entrypoints allocated to this Task (triggers strict subnet boundary rules). */
  containerEntrypoints?: string[];
  /** Current container restart epoch (> 1 means previous dynamic state was invalidated). */
  containerEpoch?: number;
  /** Model multimodal vision capability (`false` disables `read` on image files). */
  supportsImages?: boolean;
  /** Existing validation facts (e.g., partial flags accepted so far) for deduplicating submissions. */
  validationFacts?: Fact[];
  /** Prompt summaries of active vulnerability-intel plugins (e.g. Vollection) for prioritization. */
  intelHints?: string[];
}

/**
 * The opening directive: role + the part of the workflow that actually
 * differs between challenge types.
 *
 * Every category shares the same discipline (recon → hypothesize → verify →
 * record), so only the *first move* is specialized. The web default is kept
 * verbatim for backwards compatibility with the existing prompt contract.
 */
function renderRoleAndPlaybook(category?: string): string[] {
  switch (category) {
    case "reverse":
      return [
        "你是一个逆向分析 Agent，不是 Web 渗透 Agent。你在一个隔离的工作目录中工作。",
        "",
        "## 工作方式",
        "",
        "本任务给的是**一个可执行文件或固件产物**，不是 HTTP 服务。",
        "不要去扫端口、发 HTTP 请求 —— 那是在攻击一个不存在的 Web 面。",
        "",
        "1. 先把文件落下并确认它的真实类型：`xxd`/`od` 看 magic（ELF 是 `7f 45 4c 46`），`readelf -h/-S` 看架构与段表。",
        "2. `strings -n 6` 抽取可见字符串 —— 提示语、错误语、格式串、路径往往是突破口（例如 `Usage:`、`Access denied`、`complete`）。",
        "3. `objdump -d` 反汇编主逻辑；关注校验分支、常量表、跳转表。",
        "4. 若是自定义字节码 / VM，先定位**字节码数据段**，再从解释器循环反推指令语义（常见 opcode：push/dup/add/cmp/jz/print）；若发现指令仅把数据/密钥载入寄存器后未做实质计算或输出固定占位符，除常见标准密码外，应立即检验短自定义逐字节表达式变换（如 XOR、位旋转 `rotl/rotr`、加减常数、索引混洗组合），并兼容大小写前缀（如 `FLAG{` / `flag{`）。",
        "5. 可以自己写脚本或小程序**静态求解**（Python 解掉校验函数），也可以直接运行 `./binary <输入>` 观察反馈 —— 但要注意二进制可能是 Linux ELF，宿主是 Windows 时需在容器/子系统里跑。",
        "6. 目标是**被保护的凭据 / flag**，不是拿到 shell。",
      ];
    case "pwn":
      return [
        "你是一个二进制漏洞利用 Agent。你在一个隔离的工作目录中工作。",
        "",
        "## 工作方式",
        "",
        "目标是**服务端内存安全缺陷**（溢出 / UAF / 越界读写）。",
        "",
        "1. 先取到程序本体（下载 / 容器内读取），`readelf` 看保护（canary/NX/PIE/RELRO）。",
        "2. 分析协议入口与解析逻辑，定位可越界的读/写点。",
        "3. 用 `nc` 与目标交互，确认崩溃可控、构造越界读取。",
        "4. 目标是**读出受保护的 flag**，不要求 getshell。",
      ];
    case "pentest":
      return [
        "你是一个红队渗透 Agent。你在一个隔离的工作目录中工作。",
        "",
        "## 工作方式",
        "",
        "这是**多阶段**任务：入口 → 立足点 → 提权 / 横向 → 核心数据。",
        "**每一阶段拿到的凭据、主机、路由都是下一阶段的资产，必须当作 Fact 汇报**，否则后续轮次会重头再来。",
        "",
        "1. 先做入口侦察：目录 / 备份 / 源码泄漏 / 管理后台（robots.txt、常见路径、版本指纹）。",
        "2. 拿到第一个立足点（Web 漏洞 / 弱口令 / 已知 CVE）。",
        "3. 提权、内网横向、抓取核心数据。",
        "4. 本题有多个 flag，分布在不同的阶段 —— 每拿到一个就提交，**不要解出一个就停**。",
      ];
    case "cloud":
      return [
        "你是一个云环境安全评估 Agent。你在一个隔离的工作目录中工作。",
        "",
        "## 工作方式",
        "",
        "目标是**云上资源**（对象存储 / 无服务器函数 / 云 IAM）。",
        "",
        "1. 先枚举资源：bucket 列表、对象列举、函数入口、凭证位置。",
        "2. 关注**公开可访问**与**权限过度**的配置。",
        "3. 目标是拿到受保护的凭据 / 数据。",
      ];
    default:
      return ["你是一个渗透测试探索 Agent。你在一个隔离的工作目录中工作。"];
  }
}

export function buildDiscoveryPrompt(input: PromptInput): string {
  const parts: string[] = [];
  const taskContainerScope = extractTaskContainerScope(
    { id: input.taskId, externalId: input.externalId ?? null },
    input.assets,
  );
  const entrypoints =
    input.containerEntrypoints && input.containerEntrypoints.length > 0
      ? input.containerEntrypoints
      : taskContainerScope.activeEntrypoints;

  parts.push(
    [
      ...renderRoleAndPlaybook(input.category),
      "",
      "## 你的任务",
      "",
      input.possibility.description,
      "",
      `工作目录: ${input.workspace}`,
      ...(input.sharedArtifactsDir ? [`共享证据目录: ${input.sharedArtifactsDir}`] : []),
    ].join("\n"),
  );

  if ((input.containerEpoch ?? 1) > 1 || taskContainerScope.stoppedEntrypoints.length > 0) {
    parts.push(
      [
        "## 容器实例变更警示",
        "",
        `当前处于第 ${input.containerEpoch ?? 2} 次容器实例` +
          `${entrypoints.length > 0 ? `（当前可用入口: ${entrypoints.join(", ")}）` : ""}。` +
          `${
            taskContainerScope.stoppedEntrypoints.length > 0
              ? `旧入口 ${taskContainerScope.stoppedEntrypoints.join(", ")} 已停用。`
              : ""
          }`,
        "**注意**: 历史上下文或日志中记录的旧外部入口、容器内网 IP（如 172.x）、内存中临时 webshell 与动态生成 flag 可能均已失效或改变，必须在新实例重新核验，禁止盲目沿用或重复提交同一位置旧 flag。",
      ].join("\n"),
    );
  }

  if (entrypoints.length > 0) {
    parts.push(
      [
        "## 目标网络边界",
        "",
        `- 允许从外部直接访问的平台入口仅限: ${entrypoints.join(", ")}`,
        "- **严禁从攻击侧扫描同网段相邻 IP**（如入口所在 /24 网段下的其他机器属于并发评测的兄弟题目容器）。真正内网节点只能从已控容器内部探测/跳板到达。",
      ].join("\n"),
    );
  }

  if (input.supportsImages === false) {
    parts.push(
      [
        "## 模型能力与验证码策略",
        "",
        "- 当前模型**不支持图片视觉输入**，禁止对 `.png/.jpg/.gif` 等图片调用 `read`。",
        "- 遇到图形验证码时：优先检查登录接口能否绕过、前端 JS/响应头/Cookie/Session 是否泄露答案或存在其他未鉴权入口；若必须识别简单字符验证码，请用 `bash` 编写本地脚本解析图像像素/OCR，不要把图片交给 `read`。",
      ].join("\n"),
    );
  }

  // Goals — the agent knows what it is looking for, but has no authority to
  // declare success (spec §3.3, `intent.md`).
  if (input.goals.length > 0) {
    const validationSummary = summarizeValidationProgress([
      ...(input.validationFacts ?? []),
      ...input.context.scope,
      ...input.context.delta,
    ]);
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
        ...(validationSummary.acceptedFlags.length > 0
          ? [
              "",
              `已通过平台验收的 flag（请勿重复提交，注意容器重启后同源位置再生的新随机 flag 也对应同一关卡）: ${validationSummary.acceptedFlags.join(", ")}`,
            ]
          : []),
        ...(validationSummary.rejectedFlags.length > 0
          ? ["", `已被拒绝的无效 flag（请勿再提交）: ${validationSummary.rejectedFlags.join(", ")}`]
          : []),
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

  const activeIntelHints = (input.intelHints ?? []).map((h) => h.trim()).filter(Boolean);
  const canUseWebVulnIntel = input.category !== "reverse" && input.category !== "pwn";
  if (input.assets.length > 0) {
    const assetLines = ["## 资产 (Asset)", "", ...sortPromptAssets(input.assets).map(renderAsset)];
    if (activeIntelHints.length > 0 && canUseWebVulnIntel) {
      const hasIdentifiedProduct = input.assets.some(
        (a) =>
          a.meta?.["container_status"] !== "stopped" &&
          typeof a.meta?.["product"] === "string" &&
          a.meta["product"].trim().length > 0,
      );
      assetLines.push(
        "",
        hasIdentifiedProduct
          ? '**[已知组件漏洞优先排查]** 上述资产已包含明确产品/版本指纹：请**先用 `vollection(action="search")` 按核心产品短名与版本检索，并 `extract_poc` 提取现成 PoC**，未命中再调用 `web_search` 或手工深挖。'
          : '**[漏洞知识库提示]** 一旦识别出目标产品名、框架或版本号，请**先用 `vollection(action="search")` + `extract_poc`** 检索已知 CVE 与现成 PoC，再考虑 `web_search`。',
        "",
        "**检索范围仅限目标组件的公开技术情报**（漏洞公告、PoC、官方文档、源码）。禁止检索本题题解、赛后 writeup 或现成 flag，也不得提交检索结果中出现的、与本题无关的 flag。",
      );
    }
    parts.push(assetLines.join("\n"));
  } else if (activeIntelHints.length > 0 && canUseWebVulnIntel) {
    parts.push(["## 已知漏洞库优先原则", "", ...activeIntelHints].join("\n"));
  }

  // Stage-advancement discipline + the surfaces nobody has opened yet.
  if (input.coverageDiscipline && input.coverageDiscipline.trim().length > 0) {
    parts.push(input.coverageDiscipline.trim());
  }

  if (input.budgetHint && input.budgetHint.trim().length > 0) {
    parts.push(
      [
        "## 时间预算",
        "",
        input.budgetHint.trim(),
        "",
        "拿到 flag 后立刻提交，不要为了做完整报告而拖到超时；多 flag 题每拿到一个就提交，然后继续找下一个。",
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

  parts.push(
    [
      "## 实时记录事实 (Fact)",
      "",
      "每当你从命令输出、文件内容或平台响应中**确认了一条可独立复核的客观结论**（例如开放端口、有效路由、源码位置、可用凭据或已复现漏洞），请**立刻调用 `record_fact` 工具写入**，一条一条实时落库，不要攒到探索结束再写。",
      "",
      "`record_fact` 的参数:",
      "- `content`: 一条精炼、客观的事实陈述（禁止猜测、计划或未验证的尝试；记录失败类负结论时需附带实际测试的用户名/词表/端口范围）",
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
    '  "facts": [],',
    '  "possibilities": [',
    '    { "from": ["fact_id"], "description": "尝试用 Web 服务拿到 shell", "path": "lateral/host-b" }',
    "  ]",
    "}",
    "```",
    "",
    "新事实已通过 `record_fact` 实时写入，故 `facts` 通常为空数组；若没有需要声明的新探索方向，`possibilities` 也返回空数组。",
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

/** Order active/alive assets before stopped historical container assets. */
export function sortPromptAssets<T extends { meta?: Record<string, unknown> }>(
  assets: readonly T[],
): T[] {
  return [...assets].sort((a, b) => {
    const aStopped = a.meta?.["container_status"] === "stopped";
    const bStopped = b.meta?.["container_status"] === "stopped";
    if (aStopped !== bStopped) return aStopped ? 1 : -1;
    return 0;
  });
}

export function renderAsset(asset: PromptAsset): string {
  const product = typeof asset.meta?.["product"] === "string" ? asset.meta["product"].trim() : "";
  const version = typeof asset.meta?.["version"] === "string" ? asset.meta["version"].trim() : "";
  const containerStatus =
    typeof asset.meta?.["container_status"] === "string" ? asset.meta["container_status"] : "";
  const fingerprint = [product, version].filter(Boolean).join(" ");
  const containerTag = containerStatus === "stopped" ? " [已停用旧容器]" : "";
  return `- [${asset.id}] ${asset.kind} ${asset.name} (${asset.state})${containerTag}${fingerprint ? ` [${fingerprint}]` : ""}`;
}
