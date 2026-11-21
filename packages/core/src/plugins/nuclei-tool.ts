import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GraphService } from "../graph/graph-service.ts";

/**
 * The `nuclei` tool.
 *
 * A discovery agent's job is "product → CVE → exploit", and the middle step
 * is the one it gets wrong. Left to its own devices it reads a banner, guesses
 * a CVE from memory, and hand-writes a curl that may or may not match the real
 * vulnerability — which is exactly the "215K tokens of blind scanning" failure
 * mode seen in the c-09 run.
 *
 * Nuclei already holds the mapping. Give it a CVE id, a product tag, or a
 * severity and it runs the templates that match, and reports which ones
 * actually fired. That turns a guess into a cited detection.
 *
 * Three deliberate properties:
 *
 *  1. **Template-scoped, never a full sweep.** A scan with no selector runs
 *     the whole ~13k-template tree against a CTF box — minutes of traffic for
 *     almost no signal. The tool requires a selector (`cve`, `tags`, or
 *     `templates`) unless `allowBroad` is explicitly set.
 *  2. **No network side effects.** `-no-interactsh` and
 *     `-disable-update-check` are always passed: an OOB interaction server and
 *     a template auto-update are both unacceptable during a timed run.
 *  3. **Findings are facts, not prose.** Each match is returned structured
 *     (template id, severity, matched-at, extracted values) so the agent can
 *     report it as a Fact rather than paraphrase a wall of text.
 */

const nucleiSchema = Type.Object({
  action: Type.Union([Type.Literal("scan"), Type.Literal("search")], {
    description:
      "scan = 对目标运行模板；search = 只列出匹配的模板（不扫目标），用于先确认有没有现成 POC",
  }),
  target: Type.Optional(
    Type.String({
      description: "scan 的目标 URL，例如 http://10.0.0.5:8080（search 不需要）",
    }),
  ),
  cve: Type.Optional(
    Type.String({
      description: "CVE 编号，例如 CVE-2024-39907。优先用这个 —— 有编号就按编号定向，不要盲扫",
    }),
  ),
  tags: Type.Optional(
    Type.Array(Type.String(), {
      description: "nuclei 标签，例如 ['cve','apache']、'1panel'、'ofbiz'",
    }),
  ),
  templates: Type.Optional(
    Type.Array(Type.String(), {
      description: "模板路径或目录（相对模板库根），例如 ['http/cves/2024/CVE-2024-39907.yaml']",
    }),
  ),
  severity: Type.Optional(
    Type.Array(Type.String(), {
      description: "按严重级别过滤，例如 ['critical','high']",
    }),
  ),
  allowBroad: Type.Optional(
    Type.Boolean({
      description:
        "允许无条件全量扫描（很慢，谨慎）。默认 false：没有 cve/tags/templates 时工具会拒绝",
    }),
  ),
  timeoutSec: Type.Optional(Type.Number({ description: "单次扫描总超时（秒），默认 180" })),
});

export type NucleiAction = "scan" | "search";

export interface NucleiRequest {
  action: NucleiAction;
  target?: string;
  cve?: string;
  tags?: string[];
  templates?: string[];
  severity?: string[];
  allowBroad?: boolean;
  timeoutSec?: number;
}

export interface NucleiFinding {
  templateId: string;
  name?: string;
  severity?: string;
  matchedAt?: string;
  matcherName?: string;
  extractedResults?: string[];
  description?: string;
  cveIds?: string[];
}

export interface NucleiRunResult {
  findings: NucleiFinding[];
  /** Template ids that were loaded for the scan (JSONL "template-id" seen). */
  matchedTemplateIds: string[];
  raw: string;
  exitCode: number;
  stderr: string;
}

/** A pluggable process runner, so tests never spawn a real nuclei. */
export type NucleiExecutor = (input: {
  bin: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface NucleiToolOptions {
  graph: GraphService;
  taskId: string;
  /** Working directory for the child process (the Task workspace). */
  cwd: string;
  /** Explicit binary path; overrides auto-detection. */
  binPath?: string;
  /** Template repository root; overrides the env var and default. */
  templateDir?: string;
  /** Injected runner (tests). */
  executor?: NucleiExecutor;
  /** Record a fired template as a Fact. Wired to the main agent. */
  recordFindings?: (
    findings: NucleiFinding[],
    context: { taskId: string; target?: string },
  ) => void;
}

const CVE_PATTERN = /^CVE-\d{4}-\d{4,}$/i;

/** Normalize a CVE id to nuclei's canonical upper-case form. */
export function normalizeCve(value: string): string {
  return value.trim().toUpperCase();
}

/** True when the string looks like a CVE id. */
export function isCveId(value: string): boolean {
  return CVE_PATTERN.test(value.trim());
}

/**
 * Candidate locations for the nuclei binary.
 *
 * Auto-detection exists because the binary is frequently installed outside
 * PATH on Windows. The result is only used when the file actually exists;
 * `resolveNucleiBin` handles the explicit overrides before consulting this.
 */
export function candidateNucleiPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  const home = env["USERPROFILE"] ?? env["HOME"] ?? "";
  if (home) {
    candidates.push(join(home, "Desktop", "nuclei", "nuclei.exe"));
    candidates.push(join(home, "nuclei", "nuclei.exe"));
    candidates.push(join(home, "Desktop", "nuclei", "nuclei"));
  }
  return candidates;
}

/** Candidate template-repository roots (auto-detection only). */
export function candidateTemplateDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const home = env["USERPROFILE"] ?? env["HOME"] ?? "";
  if (home) {
    dirs.push(join(home, "nuclei-templates"));
    dirs.push(join(home, "nuclei", "nuclei-templates"));
  }
  return dirs;
}

/** Pick the first existing path from a candidate list. */
export function firstExisting(paths: readonly string[]): string | undefined {
  for (const path of paths) {
    try {
      if (existsSync(path)) return path;
    } catch {
      /* unreadable — try the next */
    }
  }
  return undefined;
}

/**
 * Resolve the binary: explicit argument → `NUCLEI_BIN` → an existing
 * auto-detected path → bare `nuclei` (so PATH resolution can try).
 *
 * An explicit path (argument or env var) is trusted as-is. If it is wrong,
 * spawning fails with a clear message, which beats silently running a
 * different binary than the operator asked for.
 */
export function resolveNucleiBin(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const fromEnv = env["NUCLEI_BIN"]?.trim();
  if (fromEnv) return fromEnv;
  return firstExisting(candidateNucleiPaths(env)) ?? "nuclei";
}

/**
 * Resolve the template directory: explicit argument → `NUCLEI_TEMPLATES` →
 * an existing auto-detected path. Undefined means "let nuclei use its own
 * configured default".
 */
export function resolveTemplateDir(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const fromEnv = env["NUCLEI_TEMPLATES"]?.trim();
  if (fromEnv) return fromEnv;
  return firstExisting(candidateTemplateDirs(env));
}

/**
 * Build the nuclei argument list.
 *
 * Pure, so the argument contract is testable without a process. Throws when
 * the request would run an unintended full sweep.
 *
 * Scan-only on purpose. `search` used to build a `-tl` listing run, but
 * `nuclei -tl` in v3.2 walks the entire template tree and hangs (measured:
 * 240 s, no output, killed by timeout). Listing is now a filesystem walk —
 * see `searchTemplates` — so this function never emits `-tl`.
 */
export function buildNucleiArgs(
  request: NucleiRequest,
  options: { templateDir?: string } = {},
): string[] {
  if (request.action === "search") {
    throw new Error(
      "search 不再调用 nuclei 进程（-tl 在 3.2 会挂起），请用 searchTemplates() 直接遍历模板库。",
    );
  }

  const args: string[] = ["-jsonl", "-silent", "-no-interactsh", "-disable-update-check"];

  const cve = request.cve?.trim();
  const tags = (request.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  const templates = (request.templates ?? []).map((t) => t.trim()).filter(Boolean);

  // --- scan ---
  const target = request.target?.trim();
  if (!target) throw new Error("scan 需要 target（目标 URL）");

  let selectorProvided = false;
  if (cve) {
    if (!isCveId(cve)) {
      throw new Error(`"${cve}" 不是合法的 CVE 编号（形如 CVE-2024-39907）`);
    }
    // `-id` is an exact template-id match: no ambiguity, and it loads only
    // the matching template instead of the whole tree.
    args.push("-id", normalizeCve(cve));
    selectorProvided = true;
  }
  if (tags.length > 0) {
    args.push("-tags", tags.join(","));
    selectorProvided = true;
  }
  if (templates.length > 0) {
    args.push("-t", templates.join(","));
    selectorProvided = true;
  }
  if (!selectorProvided && !request.allowBroad) {
    throw new Error(
      "没有指定 cve / tags / templates —— 这会跑全量模板库，非常慢。" +
        "请给出 CVE 编号或 tags；确实要全量请显式传 allowBroad=true。",
    );
  }

  // When a selector is used, anchor the template load to the repo root so
  // nuclei finds the templates by relative path (`http/cves/...`) without a
  // full filesystem walk.
  if (options.templateDir) {
    args.push("-t", options.templateDir);
  }

  if (request.severity && request.severity.length > 0) {
    args.push("-severity", request.severity.join(","));
  }
  args.push("-stats", "false");
  args.push("-u", target);
  return args;
}

/**
 * Parse nuclei's JSONL output into findings.
 *
 * Tolerant by design: nuclei also prints non-JSON lines (banner, errors), and
 * a half-written final line is normal when a scan is truncated by timeout.
 */
export function parseNucleiOutput(raw: string): NucleiFinding[] {
  const findings: NucleiFinding[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const templateId =
      typeof parsed["template-id"] === "string"
        ? parsed["template-id"]
        : typeof parsed["templateID"] === "string"
          ? parsed["templateID"]
          : "";
    if (!templateId) continue;

    const info =
      parsed["info"] && typeof parsed["info"] === "object"
        ? (parsed["info"] as Record<string, unknown>)
        : {};
    const classification =
      info["classification"] && typeof info["classification"] === "object"
        ? (info["classification"] as Record<string, unknown>)
        : {};

    const extractedResults: string[] = [];
    if (Array.isArray(parsed["extracted-results"])) {
      for (const value of parsed["extracted-results"]) {
        if (typeof value === "string" && value.length > 0) extractedResults.push(value);
      }
    }
    if (typeof parsed["extracted-results"] === "string" && parsed["extracted-results"]) {
      extractedResults.push(parsed["extracted-results"]);
    }

    const cveIds: string[] = [];
    const rawCveIds = classification["cve-id"];
    if (typeof rawCveIds === "string") cveIds.push(rawCveIds);
    else if (Array.isArray(rawCveIds)) {
      for (const id of rawCveIds) if (typeof id === "string") cveIds.push(id);
    }

    findings.push({
      templateId,
      ...(typeof info["name"] === "string" ? { name: info["name"] } : {}),
      ...(typeof info["severity"] === "string" ? { severity: info["severity"] } : {}),
      ...(typeof parsed["matched-at"] === "string" ? { matchedAt: parsed["matched-at"] } : {}),
      ...(typeof parsed["matcher-name"] === "string"
        ? { matcherName: parsed["matcher-name"] }
        : {}),
      ...(extractedResults.length > 0 ? { extractedResults } : {}),
      ...(typeof info["description"] === "string" ? { description: info["description"] } : {}),
      ...(cveIds.length > 0 ? { cveIds } : {}),
    });
  }
  return findings;
}

/**
 * Find template files in a repository by CVE id, tags, or a filename fragment.
 *
 * This is a **filesystem** search, not `nuclei -tl`. `-tl` in nuclei v3.2
 * walks the entire template tree and hangs on a full repository — measured at
 * over four minutes with no output before the timeout. A direct directory
 * walk is instant and gives the same answer.
 *
 * Matching is deliberately loose: a CVE is matched by filename (`CVE-2024-39907`
 * appears in `http/cves/2024/CVE-2024-39907.yaml`), a tag by the template's
 * `tags:` line, and a free string by filename or content.
 */
export function searchTemplates(
  root: string,
  query: { cve?: string; tags?: string[]; match?: string },
  options: { limit?: number; maxFiles?: number } = {},
): string[] {
  const limit = options.limit ?? 50;
  const maxFiles = options.maxFiles ?? 20_000;
  const results: string[] = [];

  const cve = query.cve ? normalizeCve(query.cve) : undefined;
  const tags = (query.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  const match = query.match?.trim().toLowerCase();

  const walk = (dir: string, depth: number): void => {
    if (results.length >= limit || depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) return;
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (entry.startsWith(".") || entry === "node_modules") continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
      if (results.length >= maxFiles) return;

      // A CVE is unambiguous: the filename carries it.
      if (cve) {
        if (!entry.toUpperCase().includes(cve)) continue;
        results.push(full);
        continue;
      }

      let body: string | undefined;
      const readBody = (): string => {
        if (body === undefined) {
          try {
            body = readFileSync(full, "utf8");
          } catch {
            body = "";
          }
        }
        return body;
      };

      if (tags.length > 0) {
        const tagLine = /tags:\s*(.+)/.exec(readBody())?.[1]?.toLowerCase() ?? "";
        if (!tags.some((tag) => tagLine.includes(tag))) continue;
        results.push(full);
        continue;
      }
      if (match) {
        if (entry.toLowerCase().includes(match) || readBody().toLowerCase().includes(match)) {
          results.push(full);
        }
      }
    }
  };

  walk(root, 0);
  return results;
}

/** The default runner: spawn nuclei and collect stdout. */
export function createNucleiExecutor(): NucleiExecutor {
  return (input) =>
    new Promise((resolve) => {
      execFile(
        input.bin,
        input.args,
        {
          cwd: input.cwd,
          timeout: input.timeoutMs,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const exitCode =
            error && typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code?: number }).code as number)
              : error
                ? 1
                : 0;
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode });
        },
      );
    });
}

/** Render findings for the agent, newest signal first. */
export function formatFindings(findings: readonly NucleiFinding[]): string {
  if (findings.length === 0) return "没有模板命中（目标可能不在模板覆盖范围内）。";
  return findings
    .map((finding, index) => {
      const parts = [
        `${index + 1}. [${finding.severity ?? "unknown"}] ${finding.templateId}${
          finding.name ? ` — ${finding.name}` : ""
        }`,
      ];
      if (finding.matchedAt) parts.push(`   命中: ${finding.matchedAt}`);
      if (finding.cveIds?.length) parts.push(`   CVE: ${finding.cveIds.join(", ")}`);
      if (finding.extractedResults?.length) {
        parts.push(`   提取: ${finding.extractedResults.join(" | ").slice(0, 400)}`);
      }
      return parts.join("\n");
    })
    .join("\n");
}

export function createNucleiTool(options: NucleiToolOptions): ToolDefinition<typeof nucleiSchema> {
  const executor = options.executor ?? createNucleiExecutor();
  const bin = resolveNucleiBin(options.binPath);
  const templateDir = resolveTemplateDir(options.templateDir);

  return {
    name: "nuclei",
    label: "Nuclei",
    description:
      "用 nuclei 模板做定向漏洞检测。**有 CVE 编号就用 cve 参数按编号定向**，" +
      "也可以按 tags（产品名，如 1panel/ofbiz）或 templates 路径。action=search 先查有没有现成模板。" +
      "不要不加选择器就全量扫（很慢），工具会拒绝；确实要全量传 allowBroad=true。" +
      "命中的模板会记录下来，可以直接作为证据汇报。",
    promptSnippet: "nuclei(action, target?, cve?, tags?, templates?, severity?)",
    parameters: nucleiSchema,
    async execute(_toolCallId, params) {
      const request: NucleiRequest = {
        action: params.action,
        ...(params.target ? { target: params.target } : {}),
        ...(params.cve ? { cve: params.cve } : {}),
        ...(params.tags ? { tags: params.tags } : {}),
        ...(params.templates ? { templates: params.templates } : {}),
        ...(params.severity ? { severity: params.severity } : {}),
        ...(params.allowBroad !== undefined ? { allowBroad: params.allowBroad } : {}),
        ...(params.timeoutSec !== undefined ? { timeoutSec: params.timeoutSec } : {}),
      };

      // `search` never spawns nuclei: a filesystem walk answers "is there a
      // template for this?" instantly, while `nuclei -tl` walks the whole
      // tree and hangs. See `searchTemplates`.
      if (request.action === "search") {
        if (!templateDir || !existsSync(templateDir)) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `找不到 nuclei 模板库（当前指向 ${templateDir ?? "未设置"}）。` +
                  "请设置 NUCLEI_TEMPLATES 指向模板仓库根目录后重试。",
              },
            ],
            details: { ok: false, reason: "no template dir" },
            isError: true,
          };
        }
        const matches = searchTemplates(templateDir, {
          ...(request.cve ? { cve: request.cve } : {}),
          ...(request.tags ? { tags: request.tags } : {}),
          ...(request.templates?.[0] ? { match: request.templates[0] } : {}),
        });
        // Report paths relative to the repo root and with forward slashes:
        // that is exactly what `-t` wants back on the next scan, and it stays
        // stable across Windows and POSIX.
        const relativePaths = matches.map((path) =>
          relative(templateDir, path).replace(/\\/g, "/"),
        );
        const text =
          relativePaths.length > 0
            ? `匹配到 ${relativePaths.length} 个模板:\n${relativePaths.join("\n")}`
            : "没有匹配到模板。换个 tags 或确认 CVE 编号是否正确。";
        return {
          content: [{ type: "text" as const, text }],
          details: { ok: true, count: relativePaths.length, templates: relativePaths },
        };
      }

      let args: string[];
      try {
        args = buildNucleiArgs(request, templateDir ? { templateDir } : {});
      } catch (error) {
        return {
          content: [
            { type: "text" as const, text: error instanceof Error ? error.message : String(error) },
          ],
          details: { ok: false, reason: "invalid request" },
          isError: true,
        };
      }

      const timeoutMs = Math.max(5, Math.min(900, request.timeoutSec ?? 180)) * 1000;
      let result: { stdout: string; stderr: string; exitCode: number };
      try {
        result = await executor({ bin, args, cwd: options.cwd, timeoutMs });
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `nuclei 执行失败（${bin}）: ${error instanceof Error ? error.message : String(error)}\n` +
                "如果本机没装 nuclei，请设置 NUCLEI_BIN 指向可执行文件。",
            },
          ],
          details: { ok: false, reason: "exec failed" },
          isError: true,
        };
      }

      const findings = parseNucleiOutput(result.stdout);
      if (findings.length > 0) {
        options.recordFindings?.(findings, {
          taskId: options.taskId,
          ...(request.target ? { target: request.target } : {}),
        });
      }

      const header =
        findings.length > 0
          ? `nuclei 命中 ${findings.length} 个模板:`
          : `nuclei 未命中（exit=${result.exitCode}）`;
      const stderrTail = result.stderr.trim().slice(-500);
      const text = [header, formatFindings(findings), stderrTail ? `\n[stderr]\n${stderrTail}` : ""]
        .filter(Boolean)
        .join("\n");

      return {
        content: [{ type: "text" as const, text }],
        details: {
          ok: true,
          matched: findings.length,
          findings,
          exitCode: result.exitCode,
        },
      };
    },
  };
}
