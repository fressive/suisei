import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import type { PromptAsset } from "../agent/prompts.ts";
import { assertSandboxPathAllowed, type SubagentSandboxOptions } from "../agent/sandbox-tools.ts";
import { hasIdentifiedBackendAssetMeta, normalizeAssetComponents } from "../graph/asset-meta.ts";
import type { VulnerabilityIntelPlugin } from "../plugins/types.ts";
import type { Fact, Possibility } from "../types.ts";
import {
  resolveAssetDiscoverySkillDir,
  resolveCaptchaSkillDir,
  resolveConfigPathFuzzSkillDir,
  resolveLinuxExploitSuggesterSkillDir,
  resolvePasswordSpraySkillDir,
  resolvePivotHttpProxySkillDir,
  resolveTokenUsageFuzzSkillDir,
  resolveWebPathDiscoverySkillDir,
} from "./brute-force.ts";
import { isBinaryCategory } from "./category.ts";

export type BuiltinSkillName =
  | "asset-discovery"
  | "captcha-solver"
  | "config-path-fuzz"
  | "linux-exploit-suggester"
  | "password-spray-fuzz"
  | "pivot-http-proxy"
  | "token-usage-fuzz"
  | "web-path-discovery";

export interface BuiltinSkillDescriptor {
  name: BuiltinSkillName;
  dir: string;
  skillMdPath: string;
  triggerSummary: string;
}

export interface SelectOnDemandSkillsInput {
  category?: string;
  possibility: Pick<Possibility, "description" | "path">;
  facts: readonly Fact[];
  assets: readonly PromptAsset[];
  taskOrigin?: string;
  intelPlugins?: readonly VulnerabilityIntelPlugin[];
  repoRoot?: string;
}

export interface OnDemandSkillSelection {
  /** Skill paths/files mounted into Pi's `<available_skills>` for this Subagent. */
  additionalSkillPaths: string[];
  /** Built-in skills NOT pre-mounted, available via `load_skill` on demand. */
  deferredSkills: BuiltinSkillDescriptor[];
  /** All skill & intel directories allowed for read/exec inside the sandbox. */
  extraReadOnlyPaths: string[];
  /** Names of built-in skills pre-mounted for this run. */
  mountedBuiltinNames: BuiltinSkillName[];
}

const AUTH_SPRAY_SIGNAL_RE =
  /(?:\b(?:ssh|ftp|smb|rdp|ldap|mysql|postgres|postgresql|redis|login|signin|auth|oauth|admin|password|passwd|cred|credential|spray|brute|wordlist|user(?:name)?s?)\b|口令|密码|凭据|爆破|喷洒|登录|后台|认证|弱口令|邀请制)/i;

const CAPTCHA_SIGNAL_RE =
  /(?:\b(?:captcha|ocr|ddddocr|tesseract|dot_matrix|glcdfont|verify.?code|promo.?code)\b|\.bmp\b|验证码|图形验证|点阵|滑块|识图)/i;

const LINUX_PRIVESC_SIGNAL_RE =
  /(?:\b(?:privesc|priv.?esc|suid|sgid|sudo|pkexec|polkit|dirtypipe|dirtycow|pwnkit|kernel|uname|linux-exploit|linpeas|foothold|webshell|reverse.?shell|rce|www-data|uid=\d+|capabilities|getcap|docker\.sock|gtfobins|lpe)\b|提权|内核|低权限|立足点|反弹\s*shell)/i;

const INTEL_SKILL_SIGNAL_RE =
  /(?:\b(?:cve-\d{4}-\d+|poc|exploit|vollection|search_vulns|framework|middleware|spring|tomcat|nginx|flask|django|bottle|next\.?js|react|dify|ofbiz|sharepoint|jenkins|gitlab|grafana|weblogic|struts|jackson)\b|组件|版本|指纹|漏洞库|历史漏洞)/i;

const TOKEN_USAGE_SIGNAL_RE =
  /(?:\b(?:jwt|bearer|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|x-[a-z0-9-]+-token|x-api-key|x-auth-token|session[_-]?cookie|token[_-]?(?:fuzz|probe|usage|header)|whoami)\b|(?:token|令牌|密钥|秘钥|jwt|bearer|api[_-]?key)[^。\n]{0,16}(?:如何|怎么|使用|探测|fuzz|验证|鉴权|认证|请求头|header|拿到|获得|获取|泄露|持有|提取)|(?:拿到|获得|得到|获取|发现|泄露|持有)[^。\n]{0,16}(?:token|jwt|bearer|api[_-]?key|secret|令牌))/i;

const WEB_PATH_DISCOVERY_SIGNAL_RE =
  /(?:\b(?:ffuf|dirsearch|gobuster|feroxbuster|onelistforall|openapi|swagger|api-docs|sourcemap|robots\.txt|sitemap\.xml|soft-?404|405\s+method\s+not\s+allowed)\b|\.js\.map\b|路径(?:探测|枚举|发现|扫描|爆破)|目录(?:探测|枚举|发现|扫描|爆破)|路由(?:探测|枚举|发现|提取)|隐藏(?:路径|路由|接口|端点)|端点(?:探测|枚举|发现)|(?:web|api)\s*(?:路径|路由|端点|接口)(?:探测|枚举|发现|扫描))/i;

const ASSET_DISCOVERY_SIGNAL_RE =
  /(?:\b(?:fingerprint|banner|tech.?stack|framework|wappalyzer|nmap|port.?scan|service.?discovery|asset.?discovery|subnet|\/24|server.?header)\b|资产(?:探测|发现|识别|清点|盘点|测绘)|组件识别|框架识别|指纹(?:识别|探测|提取|采集)|端口(?:扫描|探测|发现)|内网(?:扫描|探测|网段|服务发现)|服务(?:指纹|发现|识别))/i;

const CONFIG_PATH_FUZZ_SIGNAL_RE =
  /(?:\b(?:lfi|pg_read_file|load_file|config_path_gen|read_file|mountinfo|arbitrary.?file.?read)\b|文件读取|任意文件读|目录不可列举|配置文件|凭据文件)/i;

const PIVOT_PROXY_SIGNAL_RE =
  /(?:\b(?:\/?dev\/tcp|socks5?|http[_-]?proxy|https[_-]?proxy|pivot|tunnel|jump[_-]?host|regeorg|chisel|socat|ssrf)\b|跳板(?:机|容器)?|内网代理|端口转发|隧道|缺(?:少|乏)?\s*(?:curl|python|ffuf|sqlmap|工具)|没有\s*(?:curl|python|wget|nc|ffuf|sqlmap))/i;

function buildSignalCorpus(input: SelectOnDemandSkillsInput): string {
  const chunks: string[] = [input.possibility.description, input.possibility.path];
  if (input.taskOrigin) chunks.push(input.taskOrigin);
  for (const fact of input.facts) {
    chunks.push(fact.path, fact.content);
  }
  for (const asset of input.assets) {
    chunks.push(asset.kind, asset.name);
    const product = asset.meta?.["product"];
    const version = asset.meta?.["version"];
    const banner = asset.meta?.["banner"];
    if (typeof product === "string" && product) chunks.push(product);
    if (typeof version === "string" && version) chunks.push(version);
    if (typeof banner === "string" && banner) chunks.push(banner);
    for (const comp of normalizeAssetComponents(asset.meta?.["components"])) {
      chunks.push(comp.name);
      if (comp.version) chunks.push(comp.version);
      if (comp.role) chunks.push(comp.role);
    }
  }
  return chunks.join("\n");
}

function hasIdentifiedProductAsset(assets: readonly PromptAsset[]): boolean {
  return assets.some((asset) => hasIdentifiedBackendAssetMeta(asset.meta));
}

/**
 * Select which built-in and plugin Skills belong in the Subagent's initial
 * `<available_skills>` prompt based on task category, Possibility, Facts, and Assets.
 *
 * Unmatched built-in skills stay out of the system prompt (`deferredSkills`) and
 * remain readable on demand via `load_skill` + `extraReadOnlyPaths`.
 */
export function selectOnDemandSkills(input: SelectOnDemandSkillsInput): OnDemandSkillSelection {
  const canUseWebVulnIntel = !isBinaryCategory(input.category);
  const corpus = buildSignalCorpus(input);
  const pathLower = input.possibility.path.trim().toLowerCase();

  const resolved: BuiltinSkillDescriptor[] = [];
  const sprayDir = resolvePasswordSpraySkillDir(input.repoRoot);
  if (sprayDir) {
    resolved.push({
      name: "password-spray-fuzz",
      dir: sprayDir,
      skillMdPath: join(sprayDir, "SKILL.md"),
      triggerSummary: "Web/SSH/FTP/DB 口令喷洒、上下文密码合成与限速退避",
    });
  }
  const captchaDir = resolveCaptchaSkillDir(input.repoRoot);
  if (captchaDir) {
    resolved.push({
      name: "captcha-solver",
      dir: captchaDir,
      skillMdPath: join(captchaDir, "SKILL.md"),
      triggerSummary: "图形/点阵验证码绕过、ddddocr 批量识别、模板求解与视觉读图",
    });
  }
  const privescDir = resolveLinuxExploitSuggesterSkillDir(input.repoRoot);
  if (privescDir) {
    resolved.push({
      name: "linux-exploit-suggester",
      dir: privescDir,
      skillMdPath: join(privescDir, "SKILL.md"),
      triggerSummary: "Linux 本地提权错配枚举、LES 内核评估与离线静态 PoC 编译投递",
    });
  }
  const tokenFuzzDir = resolveTokenUsageFuzzSkillDir(input.repoRoot);
  if (tokenFuzzDir) {
    resolved.push({
      name: "token-usage-fuzz",
      dir: tokenFuzzDir,
      skillMdPath: join(tokenFuzzDir, "SKILL.md"),
      triggerSummary: "拿到 Token/JWT/API Key 后基于 ffuf 的双基线载体矩阵探测（Header/Cookie/Query/Body 与定制服务头）",
    });
  }
  const webPathDir = resolveWebPathDiscoverySkillDir(input.repoRoot);
  if (webPathDir) {
    resolved.push({
      name: "web-path-discovery",
      dir: webPathDir,
      skillMdPath: join(webPathDir, "SKILL.md"),
      triggerSummary: "基于 ffuf 的 Web 路径与隐藏路由探测（-ac 自动校准、JS/OpenAPI 提取、clusterbomb 双段路由与 POST/405 复测）",
    });
  }
  const assetDiscoveryDir = resolveAssetDiscoverySkillDir(input.repoRoot);
  if (assetDiscoveryDir) {
    resolved.push({
      name: "asset-discovery",
      dir: assetDiscoveryDir,
      skillMdPath: join(assetDiscoveryDir, "SKILL.md"),
      triggerSummary: "全流程资产探测与组件/Web 框架识别（asset_fingerprint.py 多跳反代拆解、.1 网关诱饵过滤、服务 Banner 与结构化沉淀）",
    });
  }
  const pivotProxyDir = resolvePivotHttpProxySkillDir(input.repoRoot);
  if (pivotProxyDir) {
    resolved.push({
      name: "pivot-http-proxy",
      dir: pivotProxyDir,
      skillMdPath: join(pivotProxyDir, "SKILL.md"),
      triggerSummary: "跳板机缺少 Web 工具时的 HTTP(S) 代理封装（RCE /dev/tcp/nc/php/python、SSRF、SOCKS5 或自定义桥接转 127.0.0.1 代理供 ffuf/sqlmap/curl 调用）",
    });
  }
  const configPathFuzzDir = resolveConfigPathFuzzSkillDir(input.repoRoot);
  if (configPathFuzzDir) {
    resolved.push({
      name: "config-path-fuzz",
      dir: configPathFuzzDir,
      skillMdPath: join(configPathFuzzDir, "SKILL.md"),
      triggerSummary: "LFI/DB读文件且目录不可列举时的配置文件与凭据路径交叉生成（config_path_gen.py + /proc 词根提取 + 存在性状态标定）",
    });
  }

  const shouldMount = (name: BuiltinSkillName): boolean => {
    switch (name) {
      case "password-spray-fuzz": {
        const explicitAuthTrack =
          pathLower.startsWith("cred") ||
          pathLower.startsWith("auth") ||
          pathLower.startsWith("lateral") ||
          pathLower.includes("spray") ||
          pathLower.includes("brute") ||
          pathLower.includes("login");
        const focusedOtherTrack =
          pathLower.startsWith("inj") ||
          pathLower.startsWith("vuln") ||
          pathLower.startsWith("exploit") ||
          pathLower.startsWith("post-ex") ||
          pathLower.startsWith("bypass") ||
          pathLower.startsWith("reverse") ||
          pathLower.startsWith("crypto");
        return (
          canUseWebVulnIntel &&
          (explicitAuthTrack ||
            (!focusedOtherTrack &&
              (input.category === "pentest" ||
                AUTH_SPRAY_SIGNAL_RE.test(input.possibility.description))))
        );
      }
      case "captcha-solver":
        return (
          canUseWebVulnIntel &&
          (pathLower.includes("captcha") ||
            pathLower.includes("ocr") ||
            CAPTCHA_SIGNAL_RE.test(corpus))
        );
      case "linux-exploit-suggester":
        return (
          pathLower.startsWith("privesc") ||
          pathLower.startsWith("lateral") ||
          pathLower.startsWith("post-exploit") ||
          LINUX_PRIVESC_SIGNAL_RE.test(corpus)
        );
      case "token-usage-fuzz":
        return (
          canUseWebVulnIntel &&
          (pathLower.startsWith("session") ||
            pathLower.startsWith("token") ||
            pathLower.startsWith("enum/") ||
            TOKEN_USAGE_SIGNAL_RE.test(corpus))
        );
      case "web-path-discovery":
        return (
          canUseWebVulnIntel &&
          !pathLower.includes("captcha") &&
          (pathLower.startsWith("recon") ||
            pathLower.startsWith("enum") ||
            pathLower.startsWith("source") ||
            WEB_PATH_DISCOVERY_SIGNAL_RE.test(corpus))
        );
      case "asset-discovery":
        return (
          canUseWebVulnIntel &&
          !pathLower.includes("captcha") &&
          (pathLower.startsWith("recon") ||
            pathLower.startsWith("enum") ||
            pathLower.startsWith("lateral") ||
            ASSET_DISCOVERY_SIGNAL_RE.test(corpus))
        );
      case "config-path-fuzz":
        return (
          canUseWebVulnIntel &&
          !pathLower.includes("captcha") &&
          (pathLower.startsWith("file") ||
            pathLower.startsWith("harvest/read") ||
            (pathLower.startsWith("cred") && CONFIG_PATH_FUZZ_SIGNAL_RE.test(corpus)) ||
            CONFIG_PATH_FUZZ_SIGNAL_RE.test(corpus))
        );
      case "pivot-http-proxy":
        return (
          canUseWebVulnIntel &&
          !pathLower.includes("captcha") &&
          (pathLower.startsWith("pivot") ||
            pathLower.startsWith("lateral") ||
            pathLower.startsWith("tunnel") ||
            PIVOT_PROXY_SIGNAL_RE.test(corpus))
        );
    }
  };

  const additionalSkillPaths: string[] = [];
  const deferredSkills: BuiltinSkillDescriptor[] = [];
  const mountedBuiltinNames: BuiltinSkillName[] = [];

  const intelPlugins = (input.intelPlugins ?? []).filter(
    (plugin) => plugin.supportsCategory?.(input.category) ?? canUseWebVulnIntel,
  );
  const mountVollectionSkill =
    canUseWebVulnIntel &&
    (hasIdentifiedProductAsset(input.assets) ||
      input.facts.length > 3 ||
      INTEL_SKILL_SIGNAL_RE.test(corpus));
  const mountGeneralTrickSkill =
    input.facts.length > 2 ||
    INTEL_SKILL_SIGNAL_RE.test(corpus) ||
    /\b(?:trick|tricks|bypass|ssti|sqli|rop|heap|vm|cipher|padding|oracle)\b|绕过|技巧/i.test(corpus);
  for (const plugin of intelPlugins) {
    const shouldMountPluginSkill =
      plugin.name === "vollection" ? mountVollectionSkill : mountGeneralTrickSkill;
    if (!shouldMountPluginSkill) continue;
    for (const skillPath of plugin.getSkillPaths?.() ?? []) {
      if (skillPath && !additionalSkillPaths.includes(skillPath)) {
        additionalSkillPaths.push(skillPath);
      }
    }
  }

  for (const skill of resolved) {
    if (shouldMount(skill.name)) {
      additionalSkillPaths.push(skill.dir);
      mountedBuiltinNames.push(skill.name);
    } else {
      deferredSkills.push(skill);
    }
  }

  const extraReadOnlyPaths = Array.from(
    new Set([
      ...intelPlugins.flatMap((plugin) => plugin.getReadOnlyPaths?.() ?? []),
      ...resolved.map((skill) => skill.dir),
    ]),
  );

  return {
    additionalSkillPaths,
    deferredSkills,
    extraReadOnlyPaths,
    mountedBuiltinNames,
  };
}

function listSkillSupportingFiles(skillDir: string, subdir: "references" | "scripts"): string[] {
  const targetDir = join(skillDir, subdir);
  if (!existsSync(targetDir)) return [];
  try {
    return readdirSync(targetDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.endsWith(".pyc"))
      .map((entry) => join(targetDir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

export interface LoadSkillToolOptions {
  skills: readonly BuiltinSkillDescriptor[];
  cwd: string;
  sandbox?: SubagentSandboxOptions;
}

/**
 * Create a lightweight `load_skill` tool for deferred built-in skills so a
 * Subagent can load an unmounted skill on demand mid-run without paying its
 * prompt footprint upfront.
 */
export function createLoadSkillTool(options: LoadSkillToolOptions): ToolDefinition<TSchema> {
  const byName = new Map(options.skills.map((s) => [s.name, s]));
  const nameSchema =
    options.skills.length === 1
      ? Type.Literal(options.skills[0]!.name)
      : Type.Union(options.skills.map((s) => Type.Literal(s.name)));
  const paramsSchema = Type.Object({
    name: nameSchema,
  });

  const summaryList = options.skills
    .map((s) => `${s.name}（${s.triggerSummary}）`)
    .join("；");

  return {
    name: "load_skill",
    label: "Load Skill",
    description: `按需加载未预挂载的内置技能手册（${summaryList}）。仅在实测确实遇到对应场景时调用，切勿提前全量加载。`,
    promptSnippet: "load_skill(name)",
    parameters: paramsSchema,
    async execute(_toolCallId, params) {
      const name = String((params as { name?: unknown }).name ?? "") as BuiltinSkillName;
      const skill = byName.get(name);
      if (!skill) {
        return {
          content: [{ type: "text", text: `未知或未安装的技能: ${name}` }],
          details: { ok: false, name },
          isError: true,
        };
      }
      if (options.sandbox) {
        assertSandboxPathAllowed(skill.skillMdPath, "read", options.cwd, options.sandbox);
      }
      if (!existsSync(skill.skillMdPath)) {
        return {
          content: [{ type: "text", text: `技能手册不存在: ${skill.skillMdPath}` }],
          details: { ok: false, name, path: skill.skillMdPath },
          isError: true,
        };
      }

      const content = readFileSync(skill.skillMdPath, "utf-8").trim();
      const refs = listSkillSupportingFiles(skill.dir, "references");
      const scripts = listSkillSupportingFiles(skill.dir, "scripts");
      const footerLines = [`\n\n---\nSkill 目录: \`${skill.dir}\``];
      if (refs.length > 0) {
        footerLines.push(`按需参考文档（可用 \`read\` 读取）:\n${refs.map((p) => `- \`${p}\``).join("\n")}`);
      }
      if (scripts.length > 0) {
        footerLines.push(`配套脚本:\n${scripts.map((p) => `- \`${p}\``).join("\n")}`);
      }

      return {
        content: [{ type: "text", text: `${content}${footerLines.join("\n")}` }],
        details: { ok: true, name, dir: skill.dir, path: skill.skillMdPath },
      };
    },
  };
}
