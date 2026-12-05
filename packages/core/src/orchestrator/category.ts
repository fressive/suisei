import type { Fact, TaskMeta } from "../types.ts";

/**
 * General challenge-category inference.
 *
 * Explicit `meta.category` set by a platform plugin or operator always wins.
 * When a platform omits `category`, structural cues from the task origin
 * and discovered Facts allow both the Planner and Subagents to switch into
 * the right playbook (e.g. avoiding Web CVE / full-port-scan loops on pure
 * binary targets).
 */

const EXPLICIT_WEB_OR_JS_SANDBOX_RE =
  /(?:\bnode\.?js\b|\bvm2?\b(?:\s*escape|.*沙箱)|在线\s*javascript|沙箱逃逸|\bsql\s*注|\bxss\b|\bssti\b|\bssrf\b|反序列化|deseriali[sz]|\bflask\b|\bdjango\b|\bspring\b|\bphp\b|\bexpress\b|\bwordpress\b|\bfastapi\b|\buvicorn\b|\bgunicorn\b|\bvite\b|\breact\b|\bvue\b|\bnext\.?js\b|\bopenapi\b|\bswagger\b|multipart\/form-data|(?:前端|frontend)\s*(?:js|单页|\bspa\b)|目录遍历|文件上传)/i;

const BINARY_CUE_RE =
  /(?:可执行文件|二进制文件|固件产物|固件分析|自研.*(?:执行机制|虚拟机|字节码)|反汇编|反编译|逆向分析|\bELF\s*(?:64|32)-bit|\bPE32\b|\bMach-O\b|\bobjdump\b|\breadelf\b|\bghidra\b|栈溢出|堆溢出|格式化字符串|buffer\s*overflow|use[- ]after[- ]free|\buaf\b|\brop\b|shellcode|ret2(?:libc|text|csu)|heap\s*exploit|\bchecksec\b|got\s*覆写|堆利用)/i;

const PENTEST_CUE_RE = /(?:内网横向|多阶段|跳板|域控|靶机群|多台主机)/i;

const WEB_FACT_PATH_PREFIXES = ["sqli/", "xss/", "ssti/", "lfi/", "upload/", "inject/", "waf/"];

const BINARY_CATEGORIES = new Set(["binary", "reverse", "rev", "pwn"]);

/** Whether a challenge category represents binary analysis (reverse / pwn). */
export function isBinaryCategory(category?: string | null): boolean {
  if (typeof category !== "string") return false;
  return BINARY_CATEGORIES.has(category.trim().toLowerCase());
}

export function inferTaskCategory(input: {
  meta?: TaskMeta | null;
  origin?: string | null;
  facts?: readonly Fact[];
}): string | undefined {
  const explicit = input.meta?.category;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return explicit.trim().toLowerCase();
  }

  const facts = input.facts ?? [];
  const relevantFacts = facts.filter((f) => !f.path.startsWith("validation/"));
  const textCorpus = [
    input.origin ?? "",
    ...relevantFacts.map((f) => `${f.path}\n${f.content}`),
  ].join("\n");

  if (!textCorpus.trim()) return undefined;

  const hasWebFactPath = relevantFacts.some((f) => {
    const lower = f.path.toLowerCase();
    return (
      WEB_FACT_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
      /\/(?:sqli|xss|ssti|lfi|rce|upload|ssrf)\b/.test(lower)
    );
  });

  const hasWebOrSandboxText = EXPLICIT_WEB_OR_JS_SANDBOX_RE.test(textCorpus) || hasWebFactPath;

  const hasBinaryPath = relevantFacts.some((f) => {
    const lower = f.path.toLowerCase();
    return (
      lower.startsWith("binary/") ||
      lower.startsWith("reverse/") ||
      lower.startsWith("pwn/") ||
      lower.startsWith("checksec/") ||
      lower === "checksec" ||
      lower.startsWith("vuln/overflow") ||
      lower.startsWith("vuln/uaf") ||
      lower.startsWith("vuln/fmt") ||
      lower === "recon/binary-analysis" ||
      lower.startsWith("recon/binary")
    );
  });

  if (!hasWebOrSandboxText && (hasBinaryPath || BINARY_CUE_RE.test(textCorpus))) {
    return "binary";
  }

  if (PENTEST_CUE_RE.test(textCorpus)) {
    return "pentest";
  }

  return undefined;
}
