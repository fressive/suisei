import type { AgentTranscriptMessage, Fact, Goal, Possibility } from "../types.ts";
import type { AssembledContext } from "../context/context.ts";
import type { ProgressEntry } from "./progress-log.ts";
import {
  formatAssetComponent,
  hasIdentifiedBackendAssetMeta,
  normalizeAssetBanner,
  normalizeAssetComponents,
} from "../graph/asset-meta.ts";
import { isBinaryCategory } from "../orchestrator/category.ts";
import { extractTaskContainerScope } from "./network-scope.ts";

export { loadAgentToolReference } from "./tool-reference.ts";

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

export interface PromptBackgroundProcess {
  id: string;
  label?: string;
  command: string;
  pid: number | null;
  logPath: string;
}

export interface AcceptedFlagRecord {
  flag: string;
  slot: number | null;
  source: string | null;
}

export interface ValidationProgressSummary {
  acceptedFlags: string[];
  acceptedRecords: AcceptedFlagRecord[];
  rejectedFlags: string[];
  notes: string[];
}

const FLAG_TOKEN_RE = /flag\{[^}]+\}/gi;
const ACCEPTED_FACT_RE = /(平台接受|平台已接收|部分成果已提交|已满足)/;
const REJECTED_FACT_RE = /(平台拒绝|未满足|flag 错误)/;
const FLAG_SLOT_RE = /(?:第\s*(\d+)\s*个\s*flag|flag\s*#\s*(\d+))/i;
const FLAG_SOURCE_RE = /（来源[:：]\s*([^）]+)）/;

/** Format one accepted flag record with its optional stage slot and source location. */
export function renderAcceptedFlagRecord(record: AcceptedFlagRecord): string {
  const slot = record.slot !== null ? `#${record.slot} ` : "";
  const source = record.source ? `（来源: ${record.source}）` : "";
  return `${slot}\`${record.flag}\`${source}`;
}

/** Collect accepted/rejected flag verdicts from recorded `validation/*` Facts. */
export function summarizeValidationProgress(facts: readonly Fact[]): ValidationProgressSummary {
  const acceptedFlags = new Set<string>();
  const recordByFlag = new Map<string, AcceptedFlagRecord>();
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
      const slotMatch = FLAG_SLOT_RE.exec(fact.content);
      const rawSlot = slotMatch?.[1] ?? slotMatch?.[2];
      const parsedSlot = rawSlot ? Number(rawSlot) : null;
      const slot =
        parsedSlot !== null && Number.isInteger(parsedSlot) && parsedSlot > 0 ? parsedSlot : null;
      const sourceMatch = FLAG_SOURCE_RE.exec(fact.content);
      const source = sourceMatch?.[1]?.trim() || null;

      for (const token of tokens) {
        acceptedFlags.add(token);
        const existing = recordByFlag.get(token);
        if (!existing) {
          recordByFlag.set(token, { flag: token, slot, source });
        } else {
          if (existing.slot === null && slot !== null) existing.slot = slot;
          if (!existing.source && source) existing.source = source;
        }
      }
      notes.add(fact.content);
    } else if (isRejected) {
      for (const token of tokens) rejectedFlags.add(token);
      notes.add(fact.content);
    }
  }

  return {
    acceptedFlags: Array.from(acceptedFlags),
    acceptedRecords: Array.from(recordByFlag.values()),
    rejectedFlags: Array.from(rejectedFlags),
    notes: Array.from(notes),
  };
}

export interface DiscoverySystemPromptInput {
  taskId: string;
  containerEntrypoints?: string[];
  sharedArtifactsDir?: string;
  /** Concise single-file tool reference injected verbatim into the system prompt. */
  toolReference?: string;
  /** Optional routing table when an operator explicitly configures `toolsDir`. */
  toolReferenceIndex?: string;
  webAccessEnabled?: boolean;
  intelHints?: string[];
}

/**
 * Build durable system-level guardrails injected via Pi's `appendSystemPrompt`
 * so long multi-turn exploration and context compaction do not drop core rules.
 */
export function buildDiscoverySystemPrompt(input: DiscoverySystemPromptInput): string {
  const lines: string[] = [
    "## Suisei 探索规范与边界",
    // Put static cross-task guidelines, intel hints, and tool reference BEFORE
    // per-task identifiers (`taskId`, `containerEntrypoints`, `sharedArtifactsDir`)
    // so every Task and Subagent shares the static system prefix in KV cache.
    "- 严禁读写或执行框架自身源码、配置及 SQLite 数据库。",
    "- **常用词表与凭据测试**：仅在当前职责明确属于凭据/认证/横向（`cred/*`、`auth/*`、`lateral/*`）时执行字典喷洒；非凭据职责（如 `inj/*`、`vuln/*`、`post-ex/*`）**严禁中途自行起跑百/千级口令爆破**，发现登录入口只须记录 Fact 并声明 `cred/...` 方向交由 Planner 统一去重调度。Web/SSH/FTP 凭据测试优先用 `/opt/suisei-skills/password-spray-fuzz/scripts/cred_fuzz_gen.py`（`--products` 须保留题目初始描述中的全部品牌/系统关键词与现场指纹，禁手写几十条残缺口令表替代）生成上下文口令，内网 SSH/FTP 优先通过中继或跳板跑 `ssh_spray.py`（禁手写高并发 `sshpass` 打崩靶机）。基础口令词表位于 `/usr/share/wordlists/passwords/`（按 `common-100.txt` → `common-1k.txt` → `chinese-top10k.txt`/`common-10k.txt` → `ncsc-100k.txt`/`common-100k.txt` 逐级扩大，不可跳过 `common-1k.txt`），用户名词表位于 `/usr/share/wordlists/usernames/`，默认凭据位于 `/usr/share/wordlists/default-creds/all.txt`（`user:pass`），轻量 CTF 专项词表位于 `/usr/share/wordlists/ctf-micro/`（`paths.txt`、`passwords.txt`、`usernames.txt`、`sqli.txt`、`lfi.txt`、`flag_hunting.txt`）；Web 路径词表用 `onelistforall*.txt` 或 `ctf-micro/paths.txt`（优先按 `web-path-discovery` 结合 `ffuf -ac`、JS/OpenAPI 抽取、双段 `clusterbomb` 与 `POST/405` 复测探测）。已枚举出少量用户名（`<= 10` 个）时须覆盖全量已枚举用户名（防单一诱饵账号）；若 Web 登录无弱口令或用户名枚举线索且单次验证耗时 `>= 50ms`，跑完 `common-1k.txt` 与上下文派生即止损，勿升级上万次爆破；批量试错脚本须静默失败输出，仅打印命中与总计数。",
    "- **并发与长驻进程控制**：扫描/爆破并发 `<= 10`，命令带超时（如 `--max-time 8`）；hydra 并发 `<= 8`（`-t 8 -f`，仅明确限速/封锁时加 `-W`）。需跨 `bash` 保留本地隧道/中继/SOCKS 代理或监听服务时优先使用 `background_process` 工具（任务结束自动清理）；**共享跳板保护铁律**：经已控入口容器（如 PHP/nginx 跳板 `socat`）攻击内网时，严禁在跳板容器内跑高并发 `curl_multi`/`hydra` 洪泛压榨 CPU 或 `php-fpm` worker，`ssh_spray.py` 经中继严格 `--threads <= 2`（遇 `CIRCUIT_OPEN` 或连续 drop 立即停手降档/重扫 `/24`）。",
    "- **直连私网禁代理与边缘拦截隔离**：请求 `10.x`/`172.16-31.x`/`192.168.x` 等私网靶机时脚本默认禁用环境代理（`requests` 设 `trust_env=False`、`curl --noproxy '*'`）；仅命中外层网关/限流（`nginx`/`envoy` 403/429、无后端应用响应）的拦截记为 `blocked/edge` 或 `infra/rate-limit`，**严禁写入 `negative/<exploit>`**（避免去重屏蔽有效漏洞方向）；一旦某组请求头或冷却间隔打通后端 200，后续探测须复用该已验证请求模板。",
    "- **禁止未实测自设过滤 & 按栈验证模板渲染**：未经独立单关键词探针实测证实服务端真正拦截/过滤前，**严禁在本地脚本自建黑名单剔除候选输入**（如自行屏蔽特定关键词）；仅在确认存在模板渲染或基于后端技术栈测试 SSTI 时，结合对应引擎语法（表达式、控制流与报错探针）验证，避免无关语法误触发关键词拦截；当某输入/预览位按原文转义输出时，仅以 `negative/vuln/<mechanism>-<surface>` 标记该局部面，严禁据此宣布整类机制不可利用——仍须在同一会话内测完其余渲染点、占位符/插值语法与自动填充字段。",
    "- **容器重启与 IP/指纹漂移识别**：若已确认过服务指纹的内网节点（如 `21/22` 文件服务器）在高并发试错后突发 `Connection refused` 或同一 IP 骤变为完全不同的服务（如突然返回 Web 页面），优先判断为容器重启/IP 漂移或短暂冷却封禁——立即重扫内网 `/24` 按服务指纹重新定位，勿误当新攻击面深挖或错判为永久网络不可达。",
    "- **过滤宿主机网关诱饵**：容器内网 `.1` 网关（如 `172.x.0.1` 返回纯文本 `404 page not found`、`/api/v1/ranges` 或 `/dashboard` 401）通常是宿主基础设施而非靶机，禁止耗费轮次穷举其令牌，优先探测并推进 `.2+` 业务与跳板节点。",
    "- **防自毁与实时沉淀**：LFI 优先只读协议（`php://filter`）；勿向共享 `access.log` 写残缺可执行代码（如未闭合 PHP）。每确认一条结论立即 `record_fact`（已知凭据/漏洞/指纹只写增量新发现，禁止复测同接口或与前情打包重写）。",
    "- **LFI 收获与枚举收敛**：拿到任意文件读/代码执行后先查 `/flag*`、`/challenge/flag*`、`/root/`，常规未命中立即读 `/proc/self/mountinfo`、`/proc/1/environ`（遇 `Content-Length: 0` 用 raw socket 或忽略长度头）；目录枚举持续全 404 或 `ls` 受限时，须结合运行时/挂载信息并用**题面及服务专有词根**组合常见配置文件后缀（如 `.conf`/`.json`/`.env`/`.yml`）批测，勿仅猜通用文件名。",
    "- **脚本落盘防截断** / **控制单步思考长度**：多行脚本先 `write` 再 `bash`（避免长 heredoc/思考超限），每 1–2 个假设即实测；脚本报错或超时不得当作负结论，须先修复确认真实输出。",
    "- **双指纹查库与按需切片读源码**：检索历史漏洞时须同时用**上层产品名**与**底层运行时/框架名**（如上层应用产品名与底层 Web 框架/运行时名）；`vollection` 未命中时先查版本安全公告（如 OSV/GHSA）或精准端点，禁止先下载整包 `.whl/.tar.gz` 盲看，读大型源码/JS chunk 须先 `rg -n` 定位后局部读（`<=100` 行）。拿到代码执行后先搜索应用入口与构建产物（`.next/`、`dist/`、路由 manifest）及全量 `env` 再探测内网服务；持 `*_TOKEN`/`*_KEY` 测试内网接口须同批覆盖 `Authorization: Bearer`、`X-<Service>-Token`、`X-Api-Key`、`X-Auth-Token`（可结合 `token-usage-fuzz` 用 `ffuf` 做双基线载体矩阵探测），勿以未鉴权 `/health` 200 误判认证头正确。",
    "- **反代隔跳与已知漏洞止损铁律**：多跳代理须分别标注每跳 `Server` 头，严禁将外层 `nginx/x.y.z` 版本嫁接到内网未暴露版本的组件（如 `gunicorn`）；资产探测与组件/Web 框架识别优先按 `asset-discovery` Skill（`asset_fingerprint.py --deep`）拆解反代与后端框架，并通过 `record_fact` 写入 `product`/`version`/`banner`；检索漏洞库时按**单个核心包名/产品短名**分别查询上层产品与底层运行时/依赖包（勿拼接长句描述）。使用 `vollection`/公告 PoC 前须先核实硬性冲突前置条件（如无 TLS 则跳过 FTPS CVE、glibc 环境跳过 musl-only CVE、明确返回未登录则标注前置缺失）；**若目标接口形态/报错特征疑似对应某类协议或反序列化漏洞、只是隐藏了静态资源或标准响应头，严禁仅凭缺少版本指纹或响应头就直接写入 `negative/vuln/<cve-id>`，须先 `extract_poc` 或发送最小协议原语探针实测后再做真假判定**；**单 CVE 最多做 2–3 次实质性适配（原版 PoC + 1–2 次路径/编码微调）**，若实测稳定无漏洞特征或已打补丁，立即写入 `negative/vuln/<cve-id>`（注明已测特征与“已修复/不适用/需登录”等原因）并跳至下一个线索，严禁反复魔改打不通的 PoC；对 Redis/DB 等有状态内网服务先完成凭据与数据读取，勿过早触发可能打崩进程的栈溢出/内存破坏型 PoC。",
  ];

  // The tool routing table goes BEFORE the intel hints: hints come from plugin
  // state and can differ between Tasks, so anything after them falls out of the
  // shared KV-cache prefix. The routing table is task-independent and must
  // stay cached for every Task and Subagent.
  if (input.toolReferenceIndex?.trim()) {
    lines.push("", input.toolReferenceIndex.trim());
  } else if (input.toolReference?.trim()) {
    lines.push("", "## 可用环境与工具参考", "", "```text", input.toolReference.trim(), "```");
  }

  for (const hint of input.intelHints ?? []) {
    if (hint.trim()) {
      lines.push(hint.trim());
    }
  }

  if (input.webAccessEnabled) {
    lines.push(
      "- **公网情报检索（`pi-web-access`）**：有组件/版本/CVE 时**先查 `vollection`**（`search`->`detail`->`extract_poc`）；当 `vollection` 未命中、PoC 缺少具体请求格式/端点细节，或遇到陌生框架语法、协议报错原语与运行时特性时，主动用 `web_search`/`fetch_content` 查阅公开安全公告、官方技术文档与 PoC 细节（私网入口探测仍走 `bash`/`curl`）。",
      '- **检索式要带特征**：query 须带**组件名 + 版本号 + 漏洞/协议或报错特征**（如 `"<product> <version> advisory PoC"` 或 `"<framework> <error_message>"`），并用 `fetch_content` 获取利用或规范细节。',
      "- **严禁检索本题题解、writeup 或与本题无关的 flag**：禁止按题号/题名/flag 格式搜题解或提交无关 flag，凭据须来自本地实测。",
    );
  }

  lines.push("", `## 当前任务上下文`, `- Task: \`${input.taskId}\``);

  if (input.containerEntrypoints && input.containerEntrypoints.length > 0) {
    lines.push(
      `- **严格目标网络边界**：当前入口 ${input.containerEntrypoints.join(", ")}。` +
        "只允许攻击上述精确 IP:Port，**严禁从攻击机侧扫描入口所在 /24 或 /18 网段**（同网段为其他题目容器）；" +
        "多节点内网须先攻破入口容器再跳板探测，勿将 Docker 网桥网关（如 `172.x.0.1` 宿主机 SSH `/api/v1/ranges`）当作靶机攻击。",
    );
  }

  if (input.sharedArtifactsDir) {
    lines.push(
      `- **工作区隔离**：大输出存至 \`${input.sharedArtifactsDir}/\`（以 agent 前缀命名防覆盖）。`,
    );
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
   * The challenge category, when known (`web` / `binary` / `pentest` / `misc`;
   * legacy `reverse`/`pwn` aliases also route to the unified binary playbook).
   *
   * Selects the playbook below. The default prompt is a web-pentest prompt;
   * giving it to a binary challenge sends the agent at an HTTP endpoint that
   * does not exist.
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
  /** Whether the dedicated single-turn `inspect_image` vision tool is mounted. */
  hasInspectImageTool?: boolean;
  /** Existing validation facts (e.g., partial flags accepted so far) for deduplicating submissions. */
  validationFacts?: Fact[];
  /** Prompt summaries of active vulnerability-intel plugins (e.g. Vollection) for prioritization. */
  intelHints?: string[];
  /** Currently running task-scoped background processes (tunnels, relays, listeners) reusable across subagents. */
  activeBackgroundProcesses?: PromptBackgroundProcess[];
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
  if (isBinaryCategory(category)) {
    return [
      "你是二进制安全分析 Agent（涵盖逆向分析与二进制漏洞利用，非 Web 渗透），在隔离工作目录分析可执行文件/固件或远程二进制服务（不要去扫端口、发 HTTP 请求或做目录爆破）：",
      "1. `file`/`xxd`/`readelf -h/-S`/`checksec` 确认架构、保护（RELRO/Canary/NX/PIE）与段表，对照节 `Addr` 与 `Offset` 写 `va_to_off()` 再切二进制（严禁把虚拟地址直接当文件偏移）；`strings -n 6` 与 `objdump -d` 定位校验分支、输入解析、跳转表与常量表。",
      "2. 逆向与约束求解：自定义字节码/VM 先定位分发逻辑、操作码映射与常量表，用单脚本综合位运算（XOR、`rotl/rotr`、加减/仿射变换）及多表组合进行等价建模与约束求解；解码筛选按全可打印 ASCII 与花括号结构过滤（严禁仅匹配小写 `flag{`，须兼容 `FLAG{`/`flag{`）。",
      "3. 漏洞利用与动态验证：若存在栈/堆溢出、UAF、越界读写或格式化字符串且提供交互服务，结合本地 `gdb`/`qemu` 调试与 `nc` 验证崩溃、泄露与利用链，目标是取出受保护凭据或 flag（不要求 getshell）。",
    ];
  }
  switch (category?.trim().toLowerCase()) {
    case "pentest":
      return [
        "你是红队渗透 Agent（多阶段任务：入口→立足点→提权/横向→核心数据）。每阶段凭据/主机/路由须写为 Fact 供下一轮使用；多 flag 题每拿一个立刻提交，不要解出一个就停。",
      ];
    default:
      return ["你是渗透测试探索 Agent，在隔离工作目录开展探索。"];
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

  // Order sections from static -> task-shared -> per-agent volatile so sibling
  // Subagents in the same Task/round maximize shared KV prompt cache prefix hits.
  parts.push(renderRoleAndPlaybook(input.category).join("\n"));

  parts.push(
    [
      "## 工具汇报规范",
      "- `record_fact`：**一条一条**实时落库已证实结论（禁写猜测；负结论须含测试用户/词表/端口；显式指定分类 `path`；大输出存 `artifacts/`）；识别出服务指纹或 banner 时配合 `asset` 填入 `product`/`version`/`banner`（`product` 仅填该资产自身真实组件/框架，勿填无版本外层反代、页面虚构名称或经 SQLi 测得的后端 DB；`banner` 中 HTTP 服务取页面 `<title>`，勿传 403/404/429 错误页）。",
      "- **必须探索并结题 (mark done)**：结束前须通过 `record_fact` 记录有效发现或限定范围的负结论（说明已测接口/参数/工具与观察结果），使当前 possibility 明确结题，避免长期停留在 `open`。",
      ...(input.goals.length > 0
        ? [
            "- `submit_result`：拿到具体结果即提交给 checker 复测（不写入图）；返回「部分成果已接受」时继续找其余目标。",
          ]
        : []),
    ].join("\n"),
  );

  parts.push(renderDiscoverySubmissionRules(input.taskId));

  if (input.budgetHint && input.budgetHint.trim().length > 0) {
    parts.push(["## 时间预算", input.budgetHint.trim()].join("\n"));
  }

  if (entrypoints.length > 0) {
    parts.push(
      [
        "## 目标网络边界",
        `- 外部直连仅限: ${entrypoints.join(", ")}；**严禁从攻击侧扫描同网段相邻 IP**（兄弟容器），内网须经已控容器探测。`,
      ].join("\n"),
    );
  }

  if (input.supportsImages === false && input.hasInspectImageTool) {
    parts.push(
      [
        "## 模型视觉能力",
        "- 主模型**不支持直接用 `read` 读取图片**，但已挂载 **`inspect_image` 工具**（调用独立视觉模型，自动将 `.bmp`/小图转为放大去噪 PNG 并仅返回简洁文本，不污染长上下文）；如需查看或转录本地图片，请直接调用 `inspect_image`。",
      ].join("\n"),
    );
  } else if (input.supportsImages === false) {
    parts.push(
      [
        "## 模型视觉能力",
        "- 当前模型**不支持图片视觉输入**，请勿用 `read` 读取 `.png/.jpg/.gif/.bmp` 等图片文件。",
      ].join("\n"),
    );
  } else if (input.supportsImages === true) {
    parts.push(
      [
        "## 模型视觉能力",
        input.hasInspectImageTool
          ? "- 当前模型**支持视觉识别**，且同时挂载了 **`inspect_image` 工具**（单轮隔离识图 + 自动 `.bmp→PNG` 去噪放大，不残留大图进后续 `cacheRead` 上下文）；如需识图或转录，可直接调用 `inspect_image` 或 `read`。"
          : "- 当前模型**支持视觉识别**，可通过 `read` 查看本地 PNG/JPEG 等图片细节（若需处理 `.bmp` 原图或局部放大可配合图像处理脚本转为 PNG 后再 `read`）。",
      ].join("\n"),
    );
  }

  if (input.goals.length > 0) {
    const validationSummary = summarizeValidationProgress([
      ...(input.validationFacts ?? []),
      ...input.context.scope,
      ...input.context.delta,
    ]);
    parts.push(
      [
        "## 目标 (Goal)",
        ...input.goals.map(
          (goal) =>
            `- [${goal.id}] ${goal.description}${goal.criteria ? `（判定标准: ${goal.criteria}）` : ""}`,
        ),
        ...(validationSummary.acceptedRecords.length > 0
          ? [
              `- 已通过平台验收的 flag（勿重复提交；**禁止再去以下已验收位置找新 flag，同源位置再生新 UUID 仍对应同一关卡**）: ${validationSummary.acceptedRecords.map(renderAcceptedFlagRecord).join("；")}`,
            ]
          : []),
        ...(validationSummary.rejectedFlags.length > 0
          ? [`- 已被拒绝的无效 flag（勿再提交）: ${validationSummary.rejectedFlags.join(", ")}`]
          : []),
        "- 你可提交 `submit_result` 判定，但**无权宣布达成**（工具本身**不写入图**，由主 Agent 封口）。",
        ...(input.checkerHints ? [`checker 说明:\n${input.checkerHints}`] : []),
      ].join("\n"),
    );
  }

  const activeIntelHints = (input.intelHints ?? []).map((h) => h.trim()).filter(Boolean);
  const canUseWebVulnIntel = !isBinaryCategory(input.category);
  if (input.assets.length > 0) {
    const assetLines = ["## 资产 (Asset)", ...sortPromptAssets(input.assets).map(renderAsset)];
    if (activeIntelHints.length > 0 && canUseWebVulnIntel) {
      const hasIdentifiedProduct = input.assets.some((a) =>
        hasIdentifiedBackendAssetMeta(a.meta),
      );
      assetLines.push(
        hasIdentifiedProduct
          ? '**[已知组件漏洞优先排查]** 已有指纹：**先用 `vollection(action="search")` + `extract_poc`** 查 PoC，未命中、缺少请求细节或需查协议/报错机制时立即用 `web_search` / `fetch_content` 补全；仅限公开技术情报，**禁止检索本题题解/writeup/无关 flag，不得提交检索结果中出现的、与本题无关的 flag**。'
          : '**[漏洞知识库提示]** 识别出组件/版本后先用 `vollection(action="search")` + `extract_poc`，未命中、缺少细节或遇到陌生协议报错时用 `web_search` / `fetch_content` 补充公开技术情报；**禁止检索本题题解/writeup/无关 flag，不得提交检索结果中出现的、与本题无关的 flag**。',
      );
    }
    parts.push(assetLines.join("\n"));
  } else if (activeIntelHints.length > 0 && canUseWebVulnIntel) {
    parts.push(["## 已知漏洞库优先原则", ...activeIntelHints].join("\n"));
  }

  if ((input.containerEpoch ?? 1) > 1 || taskContainerScope.stoppedEntrypoints.length > 0) {
    parts.push(
      [
        "## 容器实例变更警示",
        `第 ${input.containerEpoch ?? 2} 次容器实例` +
          `${entrypoints.length > 0 ? `（可用入口: ${entrypoints.join(", ")}）` : ""}` +
          `${taskContainerScope.stoppedEntrypoints.length > 0 ? `；旧入口 ${taskContainerScope.stoppedEntrypoints.join(", ")} 已停用` : ""}。` +
          "旧内网 IP（如 172.x，同网段节点角色与 IP 可能重新分配）与内存/临时 webshell、中继脚本等**动态状态**可能已失效，须在新实例重测确认；但**镜像内的静态代码逻辑、路由、过滤规则与已证伪攻击向量不会因重启容器而变化**，禁止重新测试已排除方向；热启动优先用单个回归脚本一键复验已有利用链与刷新动态坐标，勿重跑基础端口与常规字典扫描；**已验收关卡对应的同源位置若再生出新随机 flag 仍属同一关卡，禁止重复读取或提交**，请直接推进剩余未解关卡。",
      ].join("\n"),
    );
  }

  if (input.coverageDiscipline && input.coverageDiscipline.trim().length > 0) {
    parts.push(input.coverageDiscipline.trim());
  }

  if (input.context.scope.length > 0) {
    parts.push(["## 已知事实 (作用域)", ...input.context.scope.map(renderFact)].join("\n"));
  }

  if (input.context.delta.length > 0) {
    parts.push(["## 新增事实 (增量)", ...input.context.delta.map(renderFact)].join("\n"));
  }

  const seenNegativeFactIds = new Set<string>();
  const negativeFacts = [...input.context.scope, ...input.context.delta].filter((fact) => {
    if (!fact.path.startsWith("negative/")) return false;
    if (seenNegativeFactIds.has(fact.id)) return false;
    seenNegativeFactIds.add(fact.id);
    return true;
  });
  if (negativeFacts.length > 0) {
    parts.push(
      [
        "## 已排除方向与负结论边界（严禁重复测试相同词表/接口/假设）",
        ...negativeFacts.map(renderFact),
      ].join("\n"),
    );
  }

  if (input.activeBackgroundProcesses && input.activeBackgroundProcesses.length > 0) {
    parts.push(
      [
        "## 当前任务已存活后台进程（可直接复用，勿重复启动相同端口/隧道；可用 `background_process` 查看 `logs`/`status`）",
        ...input.activeBackgroundProcesses.map(
          (proc) =>
            `- [${proc.id}]${proc.label ? ` (${proc.label})` : ""} pid=${proc.pid ?? "n/a"} | cmd: \`${proc.command}\` | log: \`${proc.logPath}\``,
        ),
      ].join("\n"),
    );
  }

  const seeds = input.context.contextSeeds;
  if (
    seeds &&
    (seeds.products.length > 0 ||
      seeds.envPrefixes.length > 0 ||
      seeds.serviceNames.length > 0 ||
      seeds.usernames.length > 0)
  ) {
    const seedLines = [
      "## 跨分支实体词根 (Context Seeds — 做路径/配置/凭据/Token 载体探测时请传入生成器或 ffuf)",
      ...(seeds.products.length > 0 ? [`- 组件/产品词根: ${seeds.products.join(", ")}`] : []),
      ...(seeds.envPrefixes.length > 0
        ? [`- 环境变量前缀: ${seeds.envPrefixes.join(", ")}`]
        : []),
      ...(seeds.serviceNames.length > 0
        ? [`- 服务/别名词根: ${seeds.serviceNames.join(", ")}`]
        : []),
      ...(seeds.usernames.length > 0 ? [`- 已发现用户名: ${seeds.usernames.join(", ")}`] : []),
    ];
    parts.push(seedLines.join("\n"));
  }

  parts.push(
    [
      `## 你的任务\n\n${input.possibility.description}`,
      `工作目录: ${input.workspace}${input.sharedArtifactsDir ? ` | 共享证据目录: ${input.sharedArtifactsDir}` : ""}`,
    ].join("\n"),
  );

  return parts.join("\n\n");
}

export type InterruptedStopReason =
  | "timeout"
  | "supervisor_stalled"
  | "supervisor_terminated"
  | "turn_budget_exhausted"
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
      "你是安全探索总结 Agent。请从被中断 Subagent 的历史记录中提炼**已通过输出明确验证的客观中间发现**为 Fact，避免后续重复探测。",
    ].join("\n"),
  ];

  parts.push(
    [
      "## 提炼规则 (宁可少一条，不可脏一条)",
      `- 仅写命令/文件/响应中明确证实的新发现（未验证猜测、失败尝试与计划勿写）；已在「已知事实」中记录过的凭据、漏洞、指纹或同接口等价复测（如换 \`../\` 层级或换已知账号重测同一漏洞）严禁换措辞或打包重写；若被中断前已多次实测特定 \`CVE-ID\`/漏洞均未打通，须明确提炼为 \`negative/vuln/<cve-id>\`（注明具体失败特征/是否已修复或缺少前置条件），防止下一轮重复派发；\`path\` 默认沿用 \`${input.possibility.path || "recon"}\`。`,
      "- 仅在有确切切入点时声明 `possibilities`；无新验证事实时 `facts`/`possibilities` 均返回 `[]`（禁虚构）。",
    ].join("\n"),
  );

  parts.push(renderSubmissionRules(input.taskId));

  if (input.goals.length > 0) {
    parts.push(
      [
        "## 未达成目标 (勿猜测已满足)",
        ...input.goals.map(
          (goal) =>
            `- [${goal.id}] ${goal.description}${goal.criteria ? `（${goal.criteria}）` : ""}`,
        ),
      ].join("\n"),
    );
  }

  if (input.knownFacts.length > 0) {
    const keptFacts = selectSteppedTail(input.knownFacts, 120, 20);
    parts.push(["## 已知事实 (勿重复)", ...keptFacts.map(renderFact)].join("\n"));
  }

  if (input.assets.length > 0) {
    parts.push(["## 资产 (Asset)", ...sortPromptAssets(input.assets).map(renderAsset)].join("\n"));
  }

  parts.push(
    `## 被中断任务信息\n中断原因: ${describeStopReason(input.stopReason)} | 原方向 (${input.possibility.path || "default"}): ${input.possibility.description}`,
  );

  if (input.progressEntries.length > 0) {
    parts.push(["## 过程记录", formatProgressEntries(input.progressEntries)].join("\n"));
  }

  const transcript = formatTranscriptForSummary(input.messages);
  if (transcript) {
    parts.push(["## 执行历史", transcript].join("\n"));
  }

  const trailingText = extractDistinctTrailingText(input.messages, input.lastText);
  if (trailingText) {
    parts.push(["## 中断前输出", truncateSummaryText(trailingText, 6_000)].join("\n"));
  }

  return parts.join("\n\n");
}

function renderDiscoverySubmissionRules(taskId: string): string {
  return [
    "## 输出格式",
    `- 当前任务 \`task_id\`: \`${taskId}\`；\`possibilities.from\` 引用上下文前 8 位 fact id 或 \`record_fact\` 返回的 id，仅在确有高收益关键下一步时写入 \`possibilities\`（每轮最多 1-2 个，避免把同一接口的参数/编码变体拆成多个分支）。`,
    "- **矩阵批测与否定归一**：测试某接口的编码、请求头、方法或正则绕过时，用单次脚本批量矩阵验证后直接给出结论，不要留“再试 X 变体”的零碎方向；明确被后端封死或不存在的向量用 `negative/<path>` 记录以便系统去重，而仅命中外层网关/限流（`nginx`/`envoy` 403/429、未到后端应用）的拦截用 `blocked/edge` 或 `infra/rate-limit` 记录。",
    "- 发现应已通过 `record_fact` 实时落库；最终回复**只包含 JSON**（无新内容则数组留空）：",
    "```json",
    '{ "facts": [], "possibilities": [{ "from": ["fact_id"], "description": "...", "path": "lateral/host-b" }] }',
    "```",
  ].join("\n");
}

function renderSubmissionRules(taskId: string): string {
  return [
    "## 输出格式",
    `- task_id: \`${taskId}\`；\`facts\` 仅放可独立复核的客观结论（\`path\` 显式分类，如 \`recon/host-a\`）；\`possibilities.from\` 引用前 8 位 fact id 或 \`sha256(task_id + "\\0" + content)\`。`,
    "- 最终回复**只包含 JSON**（无新结论均返回空数组）：",
    "```json",
    '{ "facts": [{ "content": "...", "path": "recon/host-a", "asset": "asset_id", "product": "nginx", "version": "1.24.0", "banner": "Welcome to nginx!" }], "possibilities": [{ "from": ["fact_id"], "description": "...", "path": "lateral/host-b" }] }',
    "```",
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
    case "turn_budget_exhausted":
      return "连续多步未产出新 Fact 触发收敛回收";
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

/**
 * Select up to `maxItems` trailing items while stepping the drop offset in fixed
 * multiples of `stride` rather than shifting 1-by-1.
 *
 * Prevents a rolling `.slice(-maxItems)` window from changing element 0 on every
 * single Fact append once `items.length > maxItems`, preserving KV prompt cache
 * prefixes across up to `stride` consecutive additions.
 */
export function selectSteppedTail<T>(
  items: readonly T[],
  maxItems: number,
  stride = Math.max(1, Math.min(20, Math.floor(maxItems / 4))),
): T[] {
  if (maxItems <= 0 || items.length === 0) return [];
  if (items.length <= maxItems) return [...items];
  const safeStride = Math.max(1, Math.min(maxItems, stride));
  const dropCount = Math.ceil((items.length - maxItems) / safeStride) * safeStride;
  return items.slice(dropCount);
}

/**
 * Truncate a growing log tail in stepped increments aligned to newline
 * boundaries so small appends keep the starting prefix byte-identical for caching.
 */
export function sliceProgressTailStable(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  const stride = Math.max(200, Math.floor(maxChars / 3));
  const minDrop = text.length - maxChars;
  const steppedDrop = Math.min(text.length, Math.ceil(minDrop / stride) * stride);
  const nextNewline = text.indexOf("\n", steppedDrop);
  const start = nextNewline !== -1 && nextNewline + 1 < text.length ? nextNewline + 1 : steppedDrop;
  return { text: text.slice(start), truncated: start > 0 };
}

/** Order active/alive assets before stopped historical container assets, deterministically. */
export function sortPromptAssets<
  T extends { id?: string; name?: string; meta?: Record<string, unknown> },
>(assets: readonly T[]): T[] {
  return [...assets].sort((a, b) => {
    const aStopped = a.meta?.["container_status"] === "stopped";
    const bStopped = b.meta?.["container_status"] === "stopped";
    if (aStopped !== bStopped) return aStopped ? 1 : -1;
    if (a.id && b.id && a.id !== b.id) return a.id.localeCompare(b.id);
    if (a.name && b.name && a.name !== b.name) return a.name.localeCompare(b.name);
    return 0;
  });
}

const MAX_PROMPT_BANNER_CHARS = 120;

export function renderAsset(asset: PromptAsset): string {
  const product = typeof asset.meta?.["product"] === "string" ? asset.meta["product"].trim() : "";
  const version = typeof asset.meta?.["version"] === "string" ? asset.meta["version"].trim() : "";
  const rawBanner =
    typeof asset.meta?.["banner"] === "string" ? normalizeAssetBanner(asset.meta["banner"]) : "";
  const banner =
    rawBanner.length > MAX_PROMPT_BANNER_CHARS
      ? `${rawBanner.slice(0, MAX_PROMPT_BANNER_CHARS - 1)}…`
      : rawBanner;
  const containerStatus =
    typeof asset.meta?.["container_status"] === "string" ? asset.meta["container_status"] : "";
  const components = normalizeAssetComponents(asset.meta?.["components"])
    .filter((c) => !product || c.name.toLowerCase() !== product.toLowerCase())
    .map(formatAssetComponent);
  const fingerprint = [product, version].filter(Boolean).join(" ");
  const containerTag = containerStatus === "stopped" ? " [已停用旧容器]" : "";
  const compTag = components.length > 0 ? ` [components: ${components.join(", ")}]` : "";
  return `- [${asset.id}] ${asset.kind} ${asset.name} (${asset.state})${containerTag}${fingerprint ? ` [${fingerprint}]` : ""}${compTag}${banner ? ` [banner: ${banner}]` : ""}`;
}
