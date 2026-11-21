import type { Fact, Goal, Possibility } from "../types.ts";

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
    probes: ["端口/服务扫描", "Web 指纹与版本", "目录与备份文件枚举", "robots.txt / sitemap"],
  },
  {
    id: "auth",
    label: "认证与凭据",
    namespaces: ["cred", "auth", "login"],
    probes: [
      "弱口令/默认凭据",
      "登录爆破（限速）",
      "凭证复用（撞库到其他服务）",
      "JWT/cookie 伪造",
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
    probes: ["已知 CVE 定向利用（nuclei）", "反序列化", "表达式注入（SpEL/OGNL）", "上传到 Shell"],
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
  families: FamilyCoverage[];
  /** Families with nothing against them — the actionable shortlist. */
  untried: SurfaceFamily[];
  /** Families currently being worked. */
  open: SurfaceFamily[];
  /** Families with history but no live line. */
  tried: SurfaceFamily[];
}

/** Whether a path belongs to a family (prefix match on the first segment). */
function pathInFamily(path: string, family: SurfaceFamily): boolean {
  const head = path.split("/")[0]?.toLowerCase() ?? "";
  if (!head) return false;
  return family.namespaces.some((namespace) => namespace.toLowerCase() === head);
}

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
}): CoverageReport {
  const { facts, possibilities } = input;
  const allGoalsDone =
    (input.goals?.length ?? 0) > 0 && (input.goals ?? []).every((goal) => goal.satisfied);

  const families: FamilyCoverage[] = [];

  for (const family of SURFACE_FAMILIES) {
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
    "规划纪律：优先把 `untried` 的族开成新的 Possibility；`tried` 的族只有拿到**新事实**（新凭据/新接口/新主机）时才重开。",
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
  const lines: string[] = [
    "## 推进纪律",
    "",
    "你只负责当前这一条探索线。但请注意：",
    "",
    "- 拿到凭据、会话、执行权限**都不是终点** —— 立刻用它去访问下一步（登录 / 枚举 / 读 flag）。",
    "- 拿到目标数据（flag / 凭据 / 配置）时要**明确汇报成 Fact**，不要只写在进度里。",
    "- 你发现的新主机、新接口、新网段要汇报，供主 Agent 派生后续方向。",
  ];

  if (report.untried.length > 0) {
    lines.push(
      "",
      `全局尚未尝试的攻击面族：${report.untried.map((f) => f.label).join("、")}。` +
        "如果当前线走死，这是换方向的依据（汇报给主 Agent，由它派发）。",
    );
  }

  return lines;
}
