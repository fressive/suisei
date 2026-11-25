import type { Fact, Goal, Possibility } from "../types.ts";
import { isBinaryCategory } from "./category.ts";

/**
 * Coverage — the "what have we not tried yet?" view.
 *
 * The planner sees a flat list of Facts and a flat list of Possibilities. From
 * that it cannot tell the difference between *a surface nobody has touched*
 * and *a surface that was tried and ruled out*. So it re-litigates: the live
 * runs show a planner proposing weak-password login for the third time on a
 * host where it had already been ruled out, while an untouched upload
 * endpoint sat unexamined. That is not a reasoning failure — it is a missing
 * view. The graph holds every input needed to compute it; nothing rendered it.
 *
 * This module turns the graph into three explicit buckets per attack-surface
 * family:
 *
 *  - **open** — a live Possibility is working this family right now.
 *  - **tried** — the family was explored: Facts landed in its namespace, or
 *    Possibilities concluded (produced a Fact) inside it.
 *  - **untried** — the family is in the catalogue and nothing has touched it.
 *
 * `untried` is the valuable one. It is what turns "keep poking at what we
 * have" into "there are four surfaces we have not opened".
 *
 * The family catalogue is deliberately generic — it is the standard web /
 * network / multi-stage attack-surface vocabulary, not a transcription of any
 * particular challenge.
 */

/** A recognized attack-surface family. */
export interface SurfaceFamily {
  id: string;
  label: string;
  /** Path namespaces whose Facts count as activity in this family. */
  namespaces: readonly string[];
  /** What "trying" this family looks like, shown to the planner. */
  probes: readonly string[];
}

/**
 * The catalogue.
 *
 * `namespaces` are matched as path prefixes, so `recon` covers `recon/host-a`
 * and `recon/10.0.0.5`. The list is intentionally broad: a family with no
 * explicit Fact still gets an entry so the planner sees it as untried rather
 * than never hearing about it.
 */
export const SURFACE_FAMILIES: readonly SurfaceFamily[] = [
  {
    id: "recon",
    label: "侦察与指纹",
    namespaces: ["recon"],
    probes: [
      "端口/服务扫描",
      "Web 指纹、版本与 Banner/Title",
      "目录与备份文件枚举",
      "robots.txt / sitemap",
    ],
  },
  {
    id: "auth",
    label: "认证与凭据",
    namespaces: ["cred", "auth", "login"],
    probes: ["弱口令/默认凭据", "凭证复用（撞库到其他服务）", "JWT/cookie 伪造"],
  },
  {
    id: "auth-brute",
    label: "登录爆破",
    namespaces: ["cred", "auth", "login"],
    probes: [
      "按词表分级做口令验证（`common-100.txt` → `common-1k.txt` → `common-10k.txt` → `common-100k.txt`）",
    ],
  },
  {
    id: "injection",
    label: "注入类",
    namespaces: ["inject", "sqli", "sql", "template"],
    probes: ["SQLi（含 orderBy/limit 等冷门位置）", "命令注入", "模板注入 SSTI", "LDAP/XPath 注入"],
  },
  {
    id: "file",
    label: "文件与上传",
    namespaces: ["file", "upload", "lfi", "traversal"],
    probes: [
      "任意文件读取 / 目录遍历",
      "文件上传绕过（后缀/内容/MIME）",
      "本地文件包含",
      "备份与源码泄漏",
    ],
  },
  {
    id: "rce",
    label: "代码执行",
    namespaces: ["rce", "exploit", "shell", "exec"],
    probes: ["已知 CVE 定向利用", "反序列化", "表达式注入（SpEL/OGNL）", "上传到 Shell"],
  },
  {
    id: "enum",
    label: "认证后枚举",
    namespaces: ["enum", "post", "admin"],
    probes: ["后台功能点逐一测试", "越权/水平越权（IDOR）", "配置文件与密钥读取", "接口参数篡改"],
  },
  {
    id: "harvest",
    label: "目标收割",
    namespaces: ["harvest", "flag", "validation"],
    probes: [
      "定位 flag 文件（/flag*、根目录、网站根）",
      "数据库中的凭据与 flag",
      "环境变量",
      "内存/进程信息",
    ],
  },
  {
    id: "lateral",
    label: "横向与提权",
    namespaces: ["lateral", "privesc", "internal", "tunnel"],
    probes: [
      "内网网段与主机发现",
      "代理/隧道搭建",
      "提权（SUID/内核/服务）",
      "域内横向（凭据传递）",
    ],
  },
  {
    id: "waf",
    label: "边界绕过",
    namespaces: ["bypass", "waf"],
    probes: ["大小写/编码变形", "分块传输", "重复参数/参数污染", "注释与空白符混淆"],
  },
];

export const BINARY_SURFACE_FAMILIES: readonly SurfaceFamily[] = [
  {
    id: "recon",
    label: "样本与保护定位",
    namespaces: ["recon", "sample", "checksec"],
    probes: [
      "文件格式、架构与保护机制（ELF/PE/固件、RELRO/Canary/NX/PIE）",
      "段表虚拟地址与文件偏移映射、libc/交互入口与字符串/导入符号",
    ],
  },
  {
    id: "control",
    label: "解析与控制流",
    namespaces: ["reverse", "control", "auth", "protocol"],
    probes: [
      "主控循环、输入解析与菜单分支",
      "关键分支校验条件、缓冲区/堆块结构体与常量表/跳转表定位",
    ],
  },
  {
    id: "mechanism",
    label: "核心机制与缺陷分析",
    namespaces: [
      "vm",
      "bytecode",
      "crypto",
      "obfuscation",
      "binary",
      "vuln",
      "pwn",
      "overflow",
      "heap",
      "uaf",
      "fmt",
    ],
    probes: [
      "VM/解释器分派表、操作码置换与密文/密钥表跨表组合/旋转/仿射关系",
      "栈/堆溢出与越界读写、UAF / Double Free、格式化字符串与整数溢出",
    ],
  },
  {
    id: "exploit",
    label: "求解仿真与利用验证",
    namespaces: ["exploit", "solve", "patch", "dynamic", "rop", "shell"],
    probes: [
      "Python 静态等价表达式合成（含跨表组合+位旋转+死操作数）与全可打印 ASCII/大小写无关前缀筛选",
      "gdb/qemu 动态断点/补丁仿真、基址/Canary 泄露及 ROP/GOT/堆利用验证",
    ],
  },
  {
    id: "harvest",
    label: "目标收割",
    namespaces: ["harvest", "flag", "validation"],
    probes: ["读取目标凭据或 flag 并核对原文/编码及大小写格式", "向平台 checker 提交验证"],
  },
];

export function selectSurfaceCatalogue(category?: string): readonly SurfaceFamily[] {
  return isBinaryCategory(category) ? BINARY_SURFACE_FAMILIES : SURFACE_FAMILIES;
}

export type CoverageState = "open" | "tried" | "untried";

export interface FamilyCoverage {
  family: SurfaceFamily;
  state: CoverageState;
  /** Facts whose path falls in this family's namespaces. */
  factCount: number;
  /** Open (unconcluded) Possibilities in this family. */
  openPossibilities: Possibility[];
}

export interface CoverageReport {
  category?: string;
  families: FamilyCoverage[];
  /** Families with nothing against them — the actionable shortlist. */
  untried: SurfaceFamily[];
  /** Families currently being worked. */
  open: SurfaceFamily[];
  /** Families with history but no live line. */
  tried: SurfaceFamily[];
}

const SUB_PATH_TO_FAMILY: ReadonlyArray<{ pattern: RegExp; familyId: string }> = [
  { pattern: /(?:sqli|sql|ssti|template|inject|xpath|ldap|xxe|nosql|crlf|eval)/i, familyId: "injection" },
  { pattern: /(?:lfi|file|upload|traversal|source|backup|read|phar|path)/i, familyId: "file" },
  { pattern: /(?:rce|exec|shell|deserial|unserialize|pop-chain|gadget|known-cve|cve-|command|code)/i, familyId: "rce" },
  { pattern: /(?:waf|bypass|boundary|smuggl|filter|encoding|parse|rate-limit|whitelist)/i, familyId: "waf" },
  { pattern: /(?:auth|cred|login|session|jwt|role|rbac|idor|oauth|token|bypass-auth)/i, familyId: "auth" },
  { pattern: /(?:enum|authed|admin|post|logic|api-surface|workflow|race)/i, familyId: "enum" },
  { pattern: /(?:recon|probe|fingerprint|port|vhost|subnet|routes|endpoint|js|bundle)/i, familyId: "recon" },
  { pattern: /(?:lateral|privesc|internal|tunnel|pivot|ssrf)/i, familyId: "lateral" },
  { pattern: /(?:harvest|flag|validation)/i, familyId: "harvest" },
];

/** Whether a path belongs to a family (direct head match or mapped sub-path / negative prefix). */
function pathInFamily(path: string, family: SurfaceFamily): boolean {
  const normalized = path.trim().toLowerCase().replace(/^negative\//, "");
  const segments = normalized.split("/").filter(Boolean);
  const head = segments[0] ?? "";
  if (!head) return false;
  if (family.namespaces.some((namespace) => namespace.toLowerCase() === head)) {
    return true;
  }
  const rest = segments.slice(1).join("/");
  const probe = rest || normalized;
  for (const rule of SUB_PATH_TO_FAMILY) {
    if (rule.pattern.test(probe)) {
      return family.id === rule.familyId;
    }
  }
  return false;
}

const INTERNAL_LATERAL_HINT_RE =
  /(?:内网|跳板|lateral|jump\s*server|eth\d+|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/i;

/**
 * Compute the coverage report for a Task.
 *
 * `goals` is accepted so a caller can suppress the "harvest" family once every
 * Goal is satisfied — declaring "collect the flag" as untried on a finished
 * Task would be misleading.
 */
export function computeCoverage(input: {
  facts: readonly Fact[];
  possibilities: readonly Possibility[];
  goals?: readonly Goal[];
  category?: string;
  expectedFlagCount?: number;
}): CoverageReport {
  const { facts, possibilities } = input;
  const catalogue = selectSurfaceCatalogue(input.category);
  const allGoalsDone =
    (input.goals?.length ?? 0) > 0 && (input.goals ?? []).every((goal) => goal.satisfied);
  const singleStageWeb =
    input.expectedFlagCount !== undefined &&
    input.expectedFlagCount <= 1 &&
    !isBinaryCategory(input.category) &&
    input.category !== "pentest";
  const hasLateralSignal =
    !singleStageWeb ||
    facts.some(
      (fact) =>
        pathInFamily(fact.path, {
          id: "lateral",
          label: "",
          namespaces: ["lateral", "pivot"],
          probes: [],
        }) || INTERNAL_LATERAL_HINT_RE.test(fact.content),
    );

  const families: FamilyCoverage[] = [];

  for (const family of catalogue) {
    if (family.id === "lateral" && !hasLateralSignal) {
      continue;
    }
    const familyFacts = facts.filter((fact) => pathInFamily(fact.path, family));
    const openPossibilities = possibilities.filter(
      (possibility) =>
        !possibility.toFactId && !possibility.toGoalId && pathInFamily(possibility.path, family),
    );
    // A concluded Possibility whose *original* namespace was this family also
    // counts as history, even if its Facts were filed elsewhere.
    const concludedHere = possibilities.filter(
      (possibility) =>
        (possibility.toFactId || possibility.toGoalId) && pathInFamily(possibility.path, family),
    ).length;

    const touched = familyFacts.length > 0 || concludedHere > 0;
    let state: CoverageState;
    if (openPossibilities.length > 0) state = "open";
    else if (touched) state = "tried";
    else state = "untried";

    // Once every Goal is satisfied there is nothing left to harvest, so the
    // "harvest" family is not an open surface. Reporting it as untried would
    // push the planner to go collect a flag it already has.
    if (allGoalsDone && family.id === "harvest" && state === "untried") {
      state = "tried";
    }

    families.push({
      family,
      state,
      factCount: familyFacts.length,
      openPossibilities,
    });
  }

  return {
    ...(input.category ? { category: input.category } : {}),
    families,
    untried: families.filter((entry) => entry.state === "untried").map((entry) => entry.family),
    open: families.filter((entry) => entry.state === "open").map((entry) => entry.family),
    tried: families.filter((entry) => entry.state === "tried").map((entry) => entry.family),
  };
}

/**
 * Render the coverage section for the planner prompt.
 *
 * The untried list comes first and is stated imperatively: the planner's
 * failure mode is not "chose the wrong line", it is "kept choosing a line that
 * was already spent". Naming the untouched surfaces is what breaks the loop.
 *
 * Returns an empty array when there is nothing useful to say (no Families at
 * all is impossible given the catalogue, so this only skips the redundant
 * "everything is open" case in a brand-new Task).
 */
export function renderCoverageSection(report: CoverageReport): string[] {
  const lines: string[] = ["## 攻击面覆盖", ""];

  if (report.untried.length > 0) {
    lines.push(`**尚未尝试 (untried)：${report.untried.length} 个族**`);
    for (const family of report.untried) {
      lines.push(`- ${family.label}：${family.probes.join(" / ")}`);
    }
    lines.push("");
  } else {
    lines.push("所有已知攻击面族都已有动作（open 或 tried）。");
    lines.push("");
  }

  if (report.open.length > 0) {
    lines.push(`**正在推进 (open)：${report.open.map((f) => f.label).join(", ")}**`);
    lines.push("");
  }

  if (report.tried.length > 0) {
    lines.push(
      `**已尝试 (tried)：${report.tried.map((f) => f.label).join(", ")}** —— ` +
        "这些族要么已产出事实、要么已被排除，**除非有新证据，不要再原样重试**。",
    );
    lines.push("");
  }

  lines.push(
    "规划纪律：已有高置信可利用线索时优先深挖利用；确需拓展视角再把 `untried` 的族开成新 Possibility；`tried` 的族只有拿到**新事实**（新凭据/新接口/新主机）时才重开。切忌为了填满 `untried` 边缘面（如盲扫上传/SSTI/备份）而忽略对已知核心入口（JS bundle、源码、现有接口前置条件）的深入审计。",
  );

  return lines;
}

/**
 * Render the coverage section for a Subagent's discovery prompt.
 *
 * Shorter than the planner's: the Subagent works one Possibility, so what it
 * needs is the discipline ("do not stop at the foothold") plus a reminder of
 * the surfaces it is *not* responsible for, so it reports rather than
 * wanders.
 */
export function renderCoverageDiscipline(report: CoverageReport): string[] {
  const lead = isBinaryCategory(report.category)
    ? "- 拿到局部常量/字节码表或测出崩溃/部分泄露 **不是终点**，立即完整还原数据流/变换模型或精确计算偏移并完成求解/利用以读出目标凭据或 flag。"
    : "- 拿到凭据/会话/RCE **不是终点**，立即用来推进后续枚举或读 flag。";

  const lines: string[] = [
    "## 推进纪律",
    "",
    lead,
    "- 目标数据（flag/凭据/配置）必须写为 Fact，新结构/边界线索及时汇报供派生。",
  ];

  if (report.untried.length > 0) {
    lines.push(
      `- 尚未尝试的攻击面族：${report.untried.map((f) => f.label).join("、")}（当前路走死可据此换向）。`,
    );
  }

  return lines;
}
