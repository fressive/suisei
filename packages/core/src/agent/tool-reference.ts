import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Per-domain tool reference files.
 *
 * The runtime toolchain is described by a set of small files, one per domain,
 * instead of a single monolithic document. Only a compact routing table stays
 * resident in the Subagent system prompt; the agent opens the relevant file
 * with `read` (or `cat`) when it actually needs the commands for that domain.
 *
 * Two properties make this work:
 *
 *  1. The files must live under `/usr/share` — the Subagent sandbox grants
 *     read access to `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc` and
 *     `/opt`, but NOT to the filesystem root. A file at `/tools.txt` is
 *     unreadable inside the sandbox; the same content at
 *     `/usr/share/suisei-tools/` is readable.
 *  2. The routing table must stay free of command names and wordlist paths.
 *     Those are the content that moved out; keeping them resident would
 *     defeat the split.
 */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** Where the per-domain tool reference files live inside the runtime image. */
export const CONTAINER_TOOLS_DIR = "/usr/share/suisei-tools";
/** Repository checkout fallback, for bare-host development. */
export const REPO_TOOLS_DIR = resolve(MODULE_DIR, "../../../../tools");
/** Legacy monolithic reference, kept for operators who point at a single file. */
export const CONTAINER_TOOLS_FILE = "/tools.txt";
export const REPO_TOOLS_FILE = resolve(MODULE_DIR, "../../../../tools.txt");
export const MAX_TOOL_REFERENCE_CHARS = 12_000;

/** One scenario an agent can be routed to. */
export interface ToolReferenceEntry {
  /**
   * Chinese scenario label — the routing key the model matches against. It
   * describes a *situation*, never a tool name, so the agent routes on intent
   * rather than on a command it may misremember.
   */
  scenario: string;
  /** File name relative to the tools root. */
  file: string;
}

/**
 * The routing manifest: the only tool information that stays resident.
 *
 * The order matches the legacy single-file order, so a synthesized monolithic
 * blob keeps the old reading order.
 */
export const TOOL_REFERENCE_MANIFEST: readonly ToolReferenceEntry[] = [
  {
    scenario:
      "通用命令规范（确定性/非交互、输出格式、超时与并发上限；不确定用哪个工具时先读这份）",
    file: "core.txt",
  },
  {
    scenario: "Web 路径枚举与目录爆破（参数、路径词表与作用域规则）",
    file: "web-enum.txt",
  },
  {
    scenario: "口令 / 用户名 / 设备默认凭据词表清单与分级选用规则",
    file: "wordlists.txt",
  },
  {
    scenario: "登录 / SSH 等凭据定向验证的参数组合与作用域记录要求",
    file: "cred-testing.txt",
  },
  {
    scenario: "端口扫描、协议握手与各服务客户端",
    file: "network.txt",
  },
  {
    scenario: "哈希类型模式、词表选择与结果记录",
    file: "hash-recovery.txt",
  },
  {
    scenario: "OCR / 验证码识别、图片元数据与隐写提取",
    file: "ocr-stego.txt",
  },
  {
    scenario: "压缩包解包、文件类型识别、文本检索与固件提取",
    file: "archives-text.txt",
  },
  {
    scenario: "ELF 分诊、保护检查、动态调试与编译",
    file: "binary-triage.txt",
  },
  {
    scenario: "venv 已装模块清单与适用场景（`/opt/ctf-venv` 已在 PATH）",
    file: "python-automation.txt",
  },
];

export interface ResolvedToolReference {
  /** Absolute root that holds the per-domain files. */
  root: string;
  /** Manifest entries that actually exist on disk, with absolute paths. */
  entries: Array<ToolReferenceEntry & { path: string }>;
  /** The resident routing table (Markdown) injected into the system prompt. */
  text: string;
}

/**
 * Render the resident routing table.
 *
 * The instruction is imperative and names the `read` tool: the dominant
 * failure mode is an agent writing a command from memory and never opening
 * the file that holds the correct invocation.
 */
export function renderToolReferenceIndex(
  entries: readonly (ToolReferenceEntry & { path: string })[],
): string {
  const lines = [
    "## 可用环境与工具参考（按需读取）",
    "",
    "内置分场景工具手册，**不要凭记忆写命令**：动手前先用 `read` 工具读取对应文件（也可 `cat <路径>`），照抄文件里的确切命令与参数；涉及多个场景就读多个文件。",
    "",
  ];
  for (const entry of entries) {
    lines.push(`- ${entry.scenario} → \`${entry.path}\``);
  }
  return lines.join("\n");
}

function hasManifestFiles(root: string): boolean {
  return TOOL_REFERENCE_MANIFEST.some((entry) => existsSync(join(root, entry.file)));
}

/**
 * Resolve the directory holding the per-domain tool reference files.
 *
 * Resolution order:
 *   1. Explicit `dir` argument
 *   2. `process.env.SUISEI_TOOLS_DIR`
 *   3. `/usr/share/suisei-tools` inside the Docker runtime
 *   4. Repository `tools/` directory (bare-host development)
 *
 * A candidate only wins if it actually holds at least one manifest file, so a
 * stale or empty directory never yields a routing table full of dead paths.
 */
export function resolveToolReferenceRoot(explicitDir?: string): string | undefined {
  const envDir = process.env["SUISEI_TOOLS_DIR"]?.trim();
  const candidates = [
    explicitDir?.trim(),
    envDir,
    CONTAINER_TOOLS_DIR,
    REPO_TOOLS_DIR,
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isDirectory()) continue;
    } catch {
      continue;
    }
    if (hasManifestFiles(candidate)) return candidate;
  }
  return undefined;
}

/** Load the resident routing index (scenario → absolute file path). */
export function loadToolReferenceIndex(explicitDir?: string): ResolvedToolReference | undefined {
  const root = resolveToolReferenceRoot(explicitDir);
  if (!root) return undefined;

  const entries = TOOL_REFERENCE_MANIFEST.filter((entry) =>
    existsSync(join(root, entry.file)),
  ).map((entry) => ({ ...entry, path: join(root, entry.file) }));
  if (entries.length === 0) return undefined;

  return { root, entries, text: renderToolReferenceIndex(entries) };
}

/**
 * Legacy monolithic loader: read one file and inject it whole.
 *
 * Kept for operators who point `SUISEI_TOOLS_FILE` (or
 * `OrchestratorOptions.toolsFile`) at their own single file. Semantics are
 * unchanged, including the truncation cap.
 */
export function loadAgentToolReference(filePath?: string): string | undefined {
  const envPath = process.env["SUISEI_TOOLS_FILE"]?.trim();
  const candidates = filePath?.trim()
    ? [filePath.trim()]
    : [...(envPath ? [envPath] : []), CONTAINER_TOOLS_FILE, REPO_TOOLS_FILE];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const content = readFileSync(candidate, "utf-8").trim();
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

export type ToolReferenceBlock =
  | { kind: "index"; text: string }
  | { kind: "legacy"; text: string };

/**
 * Decide what the system prompt carries about the runtime toolchain.
 *
 * Precedence:
 *   1. `options.toolsDir`  → on-demand routing index
 *   2. `options.toolsFile` → legacy monolithic blob (explicit opt-in)
 *   3. `SUISEI_TOOLS_FILE` → legacy monolithic blob, but only when the file
 *      actually exists. A stale pointer to the removed `/tools.txt` is ignored
 *      instead of silently re-inflating the prompt.
 *   4. auto-detect: container dir → repo dir → legacy file
 */
export function resolveToolReferenceBlock(
  options: {
    toolsDir?: string;
    toolsFile?: string;
    onWarn?: (message: string) => void;
  } = {},
): ToolReferenceBlock | undefined {
  const explicitDir = options.toolsDir?.trim();
  if (explicitDir) {
    const index = loadToolReferenceIndex(explicitDir);
    if (index) return { kind: "index", text: index.text };
    options.onWarn?.(`工具参考目录不可用，已回退: ${explicitDir}`);
  }

  const explicitFile = options.toolsFile?.trim();
  if (explicitFile) {
    const blob = loadAgentToolReference(explicitFile);
    if (blob) return { kind: "legacy", text: blob };
    options.onWarn?.(`工具参考文件不可用，已回退: ${explicitFile}`);
  }

  const envFile = process.env["SUISEI_TOOLS_FILE"]?.trim();
  if (envFile && existsSync(envFile)) {
    const blob = loadAgentToolReference(envFile);
    if (blob) return { kind: "legacy", text: blob };
  }

  const index = loadToolReferenceIndex();
  if (index) return { kind: "index", text: index.text };

  const blob = loadAgentToolReference();
  return blob ? { kind: "legacy", text: blob } : undefined;
}
