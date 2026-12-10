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
    pattern:
      /(?:\b(?:php:\/\/filter|cnext|roundcube|unserialize|phar|thinkphp|laravel|composer\.json|phpsessid|session\.upload_progress)\b|x-powered-by:\s*php|\.php\b|php.*(?:反序列化|文件读|过滤器链|会话|上传|命令注入|对象注入|lfi))/i,
    reason: "涉及 PHP 利用面（LFI/过滤器链、session、上传、对象注入、命令注入）",
  },
  {
    name: "java-deserialization",
    pattern:
      /(?:\b(?:ysoserial(?:-net)?|ysomap|objectinputstream|objectoutputstream|java.?deserial|java.?serial|java.?chains|jndi|ldaps?|jrmp|iiop|beanfactory|resourceref|reference(?:ref)?|serialized|serdump|serializationdumper|rmg|jndi-exploit|fastjson|jackson|xstream|snakeyaml|xmldecoder|hessian|kryo|weblogic|shiro|rememberme|viewstate|jolokia|mbean(?:factory|server)?|standardcontext|spring.?actuator|actuator|struts|groovy|commons.?collections|commons.?beanutils|javac|jmod|autoType)\b|rO0AB|aced0005|(?:"@(?:type|class)"\s*:)|java.*(?:反序列化|利用链)|反序列化)/i,
    reason: "涉及 Java 反序列化、JNDI/LDAP/RMI、JSON 多态、Actuator/Jolokia/MBean 或需现场编译 Java 代码，应先读取规范",
  },
  {
    name: "web-exploitation",
    pattern:
      /(?:\b(?:sqli|sql.?injection|xss|cross.?site.?scripting|ssrf|xxe|csrf|idor|xxr|open.?redirect|ssti|template.?injection|rce|file.?upload|file.?include|lfi|rfi|path.?traversal|directory.?traversal|request.?smuggling|host.?header|crlf|jwt|oauth|oidc|saml|sso|cors|graphql|websocket|prototype.?pollution|http.?desync|cache.?poisoning|clickjacking|dom.?clobbering|nosql|injection)\b|sqlmap|burp|directory.?brute|参数爆破|越权|逻辑漏洞|验证码绕过)/i,
    reason: "涉及 Web 通用漏洞面（注入、XSS、SSRF、越权、上传包含、认证绕过），应先查阅对应 reference",
  },
  {
    name: "network-services",
    // NOTE: bare `oracle` and `ldap` are intentionally NOT used — in this corpus they overwhelmingly mean
    // analysis-side "error/existence oracle" or the generic "LDAP/XPath injection" checklist, not an exposed
    // Oracle DB / LDAP service. Require protocol-specific context phrases instead.
    pattern:
      /(?:\b(?:smb|kerberos|rdp|winrm|ssh|ftps?|nfs|tftp|ipp|ntp|rsync|redis|memcached|mongodb|elasticsearch|clickhouse|mssql|postgresql|mysql|snmp|smtp|imap|pop3|modbus|s7|vnc)\b|\boracle\s*(?:db|database|tns|listener)\b|\boracle\s*(?:端口|实例|数据库)\b|:\s?1521\b|\bldaps?(?:\s*(?:服务|端口|bind|查询|dump|枚举|目录|dn|base)|:(?:389|636)\b)|\bport\s*(?:scan|sweep)\b|服务(?:扫描|枚举|探测)|弱口令.*(?:服务|端口))/i,
    reason: "涉及具体网络服务协议的枚举、认证绕过或默认凭据，应先查阅对应服务 reference",
  },
  {
    name: "binary-exploitation",
    pattern:
      /(?:\b(?:buffer.?overflow|stack.?overflow|heap.?overflow|rop|gadget|ret2libc|ret2shellcode|shellcode|format.?string|use.?after.?free|uaf|double.?free|type.?confusion|integer.?overflow|heap.?spray|canary|aslr|pie|nx.?bit|ret.?2|got.?overwrite|shellcode|elf|pe32|windows.?binary|rop.?chain)\b|pwntools|pwn\.?tools|gdb|pwndbg|ropper|checksec|readelf|objdump)/i,
    reason: "涉及二进制漏洞利用（栈/堆溢出、ROP、格式化串、UAF），应先查阅对应利用手法 reference",
  },
  {
    name: "mobile-security",
    pattern:
      /(?:\b(?:apk|smali|dex|dalvik|frida|objection|jadx|apktool|android|ios|ipa|mobile|androidmanifest|webview|intent.?scheme|deep.?link)\b|安卓|移动端)/i,
    reason: "涉及 Android/iOS 客户端逆向与运行时 Hook，应先查阅对应 reference",
  },
  {
    name: "ai-security",
    pattern:
      /(?:\b(?:llm|prompt.?injection|jailbreak|rag|vector.?db|embedding|model.?poisoning|openai|anthropic|claude|gpt|ollama|langchain|llmagent|agent.?loop|tool.?call)\b|大模型|提示词注入|模型投毒)/i,
    reason: "涉及 LLM 应用安全（提示词注入、RAG 投毒、工具调用、越狱绕过），应先查阅对应 reference",
  },
  {
    name: "methodologies",
    pattern:
      // `lateral` only counts as "lateral movement"; a bare `lateral/...` path prefix is just a directory
      // convention and would fire on nearly every post-exploitation branch.
      /(?:\b(?:forensic|disk.?image|memory.?dump|volatility|carving|chain.?of.?custody|incident.?response|exfiltration|lateral.?movement|mitre|kill.?chain|ostrich\s*profile|curated\s*intel)\b|取证|溯源|应急响应|痕迹|攻击链)/i,
    reason: "涉及取证、应急响应或横向移动等通用方法论，应先查阅对应 reference",
  },
  {
    name: "reverse-engineering",
    pattern:
      /(?:\b(?:ghidra|ida|radare2|r2\b|angr|binwalk|upx|frida|cheat.?engine|windbg|x64dbg|ollydbg|ida.?pro|reverse.?engineer|static.?analysis|dynamic.?analysis|decompil|disassembl|bytecode|smali|apktool|jadx)\b|逆向|反编译|脱壳)/i,
    reason: "涉及二进制/应用逆向分析（反编译、脱壳、动态调试），应先查阅对应工具 reference",
  },
  {
    name: "crypto-analysis",
    // NOTE: bare `nonce` is excluded — in this corpus it is almost always OIDC/SAML `state/nonce` or a PoW
    // nonce, not a stream-cipher nonce. Crypto needs the cipher/mode context that actually implies analysis.
    pattern:
      /(?:\b(?:rsa|aes|des|cipher|ciphertext|plaintext|ecb|cbc|gcm|ctr|s-box|keystream|chacha20|salsa20|blowfish|padding.?oracle|pkcs|ecdsa|elliptic|homomorphic|brute.?force.?key|known.?plaintext|nonce.?reuse|cryptanalysis)\b|加密(?:算法|实现|模式|数据|文件)|密码学|密文|签名算法|明文攻击)/i,
    reason: "涉及密码算法分析或加密实现弱点（padding oracle、弱密钥、模式误用），应先查阅对应 reference",
  },
  {
    name: "steganography",
    pattern:
      /(?:\b(?:steghide|outguess|exiftool|steganography|lsb|hide.?and.?seek|zsteg|binwalk.?embed|png.?chunk|lsb.?steg)\b|图片隐写|隐写术)/i,
    reason: "涉及图片/文件隐写数据提取，应先查阅对应 reference",
  },
  {
    name: "blockchain-security",
    pattern:
      /(?:\b(?:solidity|ethereum|evm|web3|smart.?contract|reentrancy|tx\.origin|delegatecall|selfdestruct|metamask|erc\d+|gas|keccak|merkle|nonce.?replay)\b|智能合约|以太坊|链上)/i,
    reason: "涉及智能合约与链上安全（重入、权限、签名重放），应先查阅对应 reference",
  },
  {
    name: "desktop-app-security",
    pattern:
      /(?:\b(?:electron|wpf|winforms|qt\b|avast|xdg|flatpak|snap|msi|appx|macos.?app|notariz|codesign|plist)\b|桌面应用|客户端安全)/i,
    reason: "涉及桌面客户端安装包、签名或运行时安全，应先查阅对应 reference",
  },
  {
    name: "generic-hacking",
    pattern:
      /(?:\b(?:reverse.?shell|shell.?payload|bind.?shell|exploit.?dev|cheat.?sheet|red.?team|blue.?team|osint|reconnaissance|post.?exploitation)\b|反弹.?shell|免杀|横向移动)/i,
    reason: "涉及通用渗透技术或横向后渗透手法，应先查阅对应 reference",
  },
  {
    name: "ics-security",
    pattern:
      /(?:\b(?:modbus|plc|scada|ics|ics.?protocol|dnp3|bacnet|iec.?104|opc.?ua|historian|rtu|ied)\b|工控|工业控制|scada)/i,
    reason: "涉及工业控制系统协议与工控设备安全，应先查阅对应 reference",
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
