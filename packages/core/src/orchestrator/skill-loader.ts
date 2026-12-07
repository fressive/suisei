import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { detectRepoRoot } from "../agent/sandbox-tools.ts";
import type { VulnerabilityIntelPlugin } from "../plugins/types.ts";
import type { Fact, Possibility } from "../types.ts";
import type { PromptAsset } from "../agent/prompts.ts";
import { isBinaryCategory } from "./category.ts";

export type BuiltinSkillName = string;

export interface BuiltinSkillDescriptor {
  name: BuiltinSkillName;
  dir: string;
  skillMdPath: string;
}

export interface RecommendedSkillHint {
  name: BuiltinSkillName;
  skillMdPath: string;
  reason: string;
}

export interface SelectOnDemandSkillsInput {
  category?: string;
  possibility: Pick<Possibility, "description" | "path">;
  facts: readonly Fact[];
  /** Optional branch-scoped facts (`context.scope + context.delta`) for focused skill recommendation. */
  scopedFacts?: readonly Fact[];
  assets: readonly PromptAsset[];
  taskOrigin?: string;
  intelPlugins?: readonly VulnerabilityIntelPlugin[];
  repoRoot?: string;
  /** Override container skills directory (defaults to `/opt/suisei-skills`, mainly for tests). */
  containerSkillsRoot?: string;
}

export interface OnDemandSkillSelection {
  /** Skill paths/files mounted natively via Pi's `DefaultResourceLoader` (`<available_skills>`). */
  additionalSkillPaths: string[];
  /** All skill & intel directories allowed for read/exec inside the sandbox. */
  extraReadOnlyPaths: string[];
  /** Names of built-in skills mounted into `<available_skills>` for this run. */
  mountedBuiltinNames: BuiltinSkillName[];
  /** High-relevance skills matched against this branch's signals (for explicit read-before-act guidance). */
  recommendedSkills: RecommendedSkillHint[];
}

const LINUX_PRIVESC_SIGNAL_RE =
  /(?:\b(?:privesc|priv.?esc|suid|sgid|sudo|pkexec|polkit|dirtypipe|dirtycow|pwnkit|kernel|uname|linux-exploit|linpeas|foothold|webshell|reverse.?shell|rce|www-data|uid=\d+|capabilities|getcap|docker\.sock|gtfobins|lpe)\b|提权|内核|低权限|立足点|反弹\s*shell)/i;

const GENERIC_SKILL_SIGNAL_RULES: ReadonlyArray<{
  name: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    name: "config-path-fuzz",
    pattern:
      /(?:\blfi\b|path.?traversal|file.?read|arbitrary.?read|read.?file|load.?file|config.?path|config.?fuzz|无法.*(?:列|枚举)|不可列|盲猜.*(?:路径|文件|配置|凭据)|(?:读|读取).*(?:配置|凭据|文件原语)|^file\/(?:read|lfi))/i,
    reason: "涉及受限文件读取/路径盲猜且无法直接列目录，应先读取规范并使用矩阵生成器",
  },
  {
    name: "password-spray-fuzz",
    pattern:
      /(?:\b(?:password.?spray|cred.?fuzz|ssh.?spray)\b|口令(?:爆破|喷洒)|弱口令(?:爆破|喷洒|探测)|密码喷洒|凭据(?:爆破|喷洒))/i,
    reason: "涉及口令喷洒或弱凭据批量测试，应先查看并发限流与熔断策略",
  },
  {
    name: "token-usage-fuzz",
    pattern:
      /(?:token.?usage|auth.?header.?fuzz|(?:token|jwt|api.?key|secret).*(?:载体|请求头|header|cookie|query|消费|怎么传|如何传|认证方式|ffuf|fuzz|pitchfork|clusterbomb)|(?:header|cookie|query|载体).*(?:token|jwt|api.?key))/i,
    reason: "涉及已获取 Token/API Key 的认证载体（Header/Cookie/Query）与消费端点矩阵探测",
  },
  {
    name: "linux-exploit-suggester",
    pattern:
      /(?:\b(?:privesc|priv.?esc|suid|sgid|sudo|pkexec|polkit|dirtypipe|dirtycow|pwnkit|linpeas|gtfobins|lpe|linux-exploit)\b|^privesc\/|^lateral\/|本地提权|内核提权|权限提升)/i,
    reason: "涉及 Linux 本地提权或内核/立足点权限提升",
  },
  {
    name: "ocr",
    pattern: /(?:\b(?:captcha|ocr|tesseract|ddddocr)\b|验证码|图形验证|图片文字识别)/i,
    reason: "涉及图形验证码或图片文本预处理识别",
  },
  {
    name: "php-exploits",
    pattern: /(?:\b(?:php:\/\/filter|cnext|roundcube|unserialize|phar)\b|php.*(?:反序列化|文件读|过滤器链))/i,
    reason: "涉及 PHP 专项文件读取或反序列化利用链",
  },
  {
    name: "java-deserialization",
    pattern:
      /(?:\b(?:ysoserial(?:-net)?|ysomap|objectinputstream|objectoutputstream|java.?deserial|java.?serial|java.?chains|jndi|ldaps?|jrmp|iiop|beanfactory|resourceref|reference(?:ref)?|serialized|serdump|serializationdumper|rmg|jndi-exploit|fastjson|xstream|hessian|kryo|weblogic|shiro|rememberme|viewstate|jolokia|mbean(?:factory|server)?|standardcontext|spring.?actuator|actuator|struts|groovy|commons.?collections|commons.?beanutils|javac|jmod)\b|java.*(?:反序列化|利用链)|反序列化)/i,
    reason: "涉及 Java 反序列化、JNDI/LDAP/RMI、Actuator/Jolokia/MBean 或需现场编译 Java 代码，应先读取规范",
  },
];

function matchRecommendedSkills(
  input: SelectOnDemandSkillsInput,
  mountedDescriptors: readonly BuiltinSkillDescriptor[],
): RecommendedSkillHint[] {
  const byName = new Map(mountedDescriptors.map((s) => [s.name, s]));
  const matched: RecommendedSkillHint[] = [];
  const seen = new Set<string>();
  const addMatch = (name: string, reason: string): void => {
    if (seen.has(name) || matched.length >= 3) return;
    const desc = byName.get(name);
    if (!desc) return;
    seen.add(name);
    matched.push({ name: desc.name, skillMdPath: desc.skillMdPath, reason });
  };

  // Match strictly against THIS branch's own possibility (`path` + `description`),
  // never against historical/scoped task facts — otherwise one past Fact mentioning
  // "JWT", "RCE", or "hydra" falsely forces unrelated downstream branches into the wrong skill.
  const possibilityText = `${input.possibility.path}\n${input.possibility.description}`;
  const possibilityLower = possibilityText.toLowerCase();
  for (const desc of mountedDescriptors) {
    if (possibilityLower.includes(desc.name.toLowerCase())) {
      addMatch(desc.name, "当前探索方向明确提及该技能");
    }
  }

  for (const rule of GENERIC_SKILL_SIGNAL_RULES) {
    if (rule.pattern.test(possibilityText)) {
      addMatch(rule.name, rule.reason);
    }
  }

  return matched;
}

const DEFAULT_CONTAINER_SKILLS_ROOT = "/opt/suisei-skills";
let cachedDefaultBuiltinSkills: BuiltinSkillDescriptor[] | undefined;

function discoverBuiltinSkills(
  repoRoot?: string,
  containerSkillsRoot = DEFAULT_CONTAINER_SKILLS_ROOT,
): BuiltinSkillDescriptor[] {
  if (!repoRoot && containerSkillsRoot === DEFAULT_CONTAINER_SKILLS_ROOT && cachedDefaultBuiltinSkills !== undefined) {
    return cachedDefaultBuiltinSkills;
  }

  const candidateRoots: string[] = [];
  if (repoRoot) {
    const repoSkillsRoot = join(repoRoot, "skills");
    candidateRoots.push(repoSkillsRoot);
    // Inside the runtime container `detectRepoRoot()` resolves `/app` (from package.json),
    // while Dockerfile installs built-in skills to `/opt/suisei-skills` rather than `/app/skills`.
    if (!existsSync(repoSkillsRoot)) {
      candidateRoots.push(containerSkillsRoot);
    }
  } else {
    candidateRoots.push(containerSkillsRoot);
    const detectedRoot = detectRepoRoot();
    if (detectedRoot) {
      candidateRoots.push(join(detectedRoot, "skills"));
    }
  }

  const resolved: BuiltinSkillDescriptor[] = [];
  const seenNames = new Set<string>();
  for (const skillsRoot of candidateRoots) {
    if (!existsSync(skillsRoot)) continue;
    const entries = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (seenNames.has(entry.name)) continue;
      const dir = join(skillsRoot, entry.name);
      const skillMdPath = join(dir, "SKILL.md");
      if (!existsSync(skillMdPath)) continue;
      seenNames.add(entry.name);
      resolved.push({ name: entry.name, dir, skillMdPath });
    }
  }

  if (!repoRoot && containerSkillsRoot === DEFAULT_CONTAINER_SKILLS_ROOT) {
    cachedDefaultBuiltinSkills = resolved;
  }
  return resolved;
}

function buildBinarySignalCorpus(input: SelectOnDemandSkillsInput): string {
  const chunks: string[] = [input.possibility.description, input.possibility.path];
  if (input.taskOrigin) chunks.push(input.taskOrigin);
  for (const fact of input.facts) {
    chunks.push(fact.path, fact.content);
  }
  return chunks.join("\n");
}

/**
 * Resolve category-appropriate built-in and plugin Skills for Pi's native
 * `<available_skills>` loader (`additionalSkillPaths` + `read`), avoiding any
 * separate `load_skill` tool split.
 *
 * Non-binary tasks mount all built-in skills so the stable `<available_skills>`
 * manifest stays cacheable and any mid-run surface discovery can `read` its
 * `SKILL.md` directly. Binary tasks suppress Web-oriented skills to stay focused.
 */
export function selectOnDemandSkills(input: SelectOnDemandSkillsInput): OnDemandSkillSelection {
  const binaryTask = isBinaryCategory(input.category);
  const pathLower = input.possibility.path.trim().toLowerCase();
  const binaryCorpus = binaryTask ? buildBinarySignalCorpus(input) : "";

  const resolved = discoverBuiltinSkills(input.repoRoot, input.containerSkillsRoot);

  const additionalSkillPaths: string[] = [];
  const mountedBuiltinNames: BuiltinSkillName[] = [];
  const mountedBuiltinDescriptors: BuiltinSkillDescriptor[] = [];

  const intelPlugins = (input.intelPlugins ?? []).filter(
    (plugin) => plugin.supportsCategory?.(input.category) ?? !binaryTask,
  );
  for (const plugin of intelPlugins) {
    for (const skillPath of plugin.getSkillPaths?.() ?? []) {
      if (skillPath && !additionalSkillPaths.includes(skillPath)) {
        additionalSkillPaths.push(skillPath);
      }
    }
  }

  for (const skill of resolved) {
    const mountForBinary =
      skill.name === "linux-exploit-suggester" &&
      (pathLower.startsWith("privesc") ||
        pathLower.startsWith("lateral") ||
        pathLower.startsWith("post-exploit") ||
        LINUX_PRIVESC_SIGNAL_RE.test(binaryCorpus));
    if (!binaryTask || mountForBinary) {
      additionalSkillPaths.push(skill.dir);
      mountedBuiltinNames.push(skill.name);
      mountedBuiltinDescriptors.push(skill);
    }
  }

  const extraReadOnlyPaths = Array.from(
    new Set([
      ...intelPlugins.flatMap((plugin) => plugin.getReadOnlyPaths?.() ?? []),
      ...resolved.map((skill) => skill.dir),
    ]),
  );

  const recommendedSkills = matchRecommendedSkills(input, mountedBuiltinDescriptors);

  return {
    additionalSkillPaths,
    extraReadOnlyPaths,
    mountedBuiltinNames,
    recommendedSkills,
  };
}
