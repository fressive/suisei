import { extractJsonObject } from "../agent/parse-submission.ts";
import { selectSteppedTail } from "../agent/prompts.ts";
import type { Fact } from "../types.ts";

/**
 * Pure-LLM semantic deduplication for Facts.
 *
 * Content-addressed SHA-256 already collapses identical strings within a Task;
 * this module optionally evaluates whether a candidate Fact states the exact
 * same finding as an existing non-reserved Fact in different wording.
 */

export interface FactDedupCandidate {
  taskId: string;
  content: string;
  path: string;
  assetId: string | null;
  origin: Fact["origin"];
  existingFacts: Fact[];
}

export interface FactDedupDecision {
  duplicateOfFactId?: string | null;
  reason?: string;
}

export type FactDeduplicator = (
  candidate: FactDedupCandidate,
) => Promise<FactDedupDecision | undefined>;

/**
 * Paths and origins that carry system metadata or checker verdicts and must
 * bypass LLM semantic deduplication.
 */
export function isReservedFactPath(path: string, origin?: Fact["origin"]): boolean {
  return (
    path.startsWith("__") ||
    path.startsWith("validation/") ||
    path.startsWith("hint/") ||
    path.startsWith("intel/") ||
    path.startsWith("asset/") ||
    origin === "system"
  );
}

/** Build the single-turn LLM prompt comparing a new Fact against existing ones. */
export function buildFactDedupPrompt(candidate: FactDedupCandidate, maxExistingFacts = 80): string {
  const existing = selectSteppedTail(candidate.existingFacts, maxExistingFacts, 20);
  const existingLines = existing.map(
    (fact) => `- \`${fact.id.slice(0, 8)}\` [${fact.path}] ${fact.content}`,
  );

  return [
    "你是渗透测试知识图谱的 Fact 去重判定器。请判断“待写入 Fact”是否与下方“已有 Fact 列表”中的某一条表达了本质相同的事实发现。",
    "",
    "## 判定准则",
    "1. **应判定为重复并填写主匹配 `duplicateOf` 的情况**：",
    "   - 待写入 Fact 与某一条已有 Fact 核心结论相同（只是换了措辞、标点、格式或总结角度），且未新增新的资产、接口/参数、凭据、权限级别或利用原语；",
    "   - **等价复测**：用同一已知漏洞/入口做重复验证（如换不同 `../` 层级、换另一个已发现账号会话、读取 `/etc/passwd` 与 `/etc/hostname` 等同类系统文件，或只补充了不同的状态码/响应字节数片段），未开辟新攻击面；",
    "   - **旧结论打包重述**：把多条已有 Fact 的内容重新组合摘要，或仅在已有主结论上附带无关紧要的边界说明。",
    "2. **必须判定为不重复（`duplicateOf: null`）的情况（防误合并硬边界）**：",
    "   - 不同的 IP、主机名、域名、URL、路径或端口号；",
    "   - 不同的账号、密码、Token、Cookie、密钥或访问码；",
    "   - 不同的 Flag 值（如 flag1 与 flag2）、不同的漏洞类型或不同的接口参数；",
    "   - 极性反转或前置条件变更：例如此前结论为失败/不可达/被拦截（`negative/*` 或旧方法受阻），而新 Fact 证明改用另一条件/上下文/参数后实测可行（或相反地发现已验证路径失效），绝不可合并；",
    "   - 此前 Fact 完全未记录的新源码文件关键逻辑、新版本/组件指纹、新权限提升结果或新可利用条件。",
    "",
    "只输出 JSON：",
    "```json",
    '{ "duplicateOf": "<匹配的已有 Fact 8位前缀或完整id；不重复则为 null>", "reason": "<一句话理由>" }',
    "```",
    "",
    "## 已有 Fact 列表",
    "",
    ...(existingLines.length > 0 ? existingLines : ["（暂无）"]),
    "",
    "## 待写入 Fact",
    "",
    `[${candidate.path}] ${candidate.content}`,
  ].join("\n");
}

/** Parse and resolve the LLM's JSON verdict against existing Facts safely. */
export function parseFactDedupResponse(
  text: string,
  existingFacts: readonly Fact[],
): { duplicateOfFactId: string | null; reason?: string; parseError?: boolean } {
  const raw = extractJsonObject(text);
  if (!raw || typeof raw !== "object") {
    return { duplicateOfFactId: null, parseError: true };
  }
  const record = raw as Record<string, unknown>;
  const reason = typeof record["reason"] === "string" ? record["reason"].trim() : undefined;
  const dupRaw = record["duplicateOf"];
  if (typeof dupRaw !== "string") {
    return { duplicateOfFactId: null, ...(reason ? { reason } : {}) };
  }

  const ref = dupRaw.trim().replace(/^`+|`+$/g, "");
  if (!ref || ref === "null" || ref === "none" || ref === "undefined") {
    return { duplicateOfFactId: null, ...(reason ? { reason } : {}) };
  }

  const exact = existingFacts.find((f) => f.id === ref);
  if (exact) {
    return { duplicateOfFactId: exact.id, ...(reason ? { reason } : {}) };
  }

  if (ref.length >= 6) {
    const matches = existingFacts.filter((f) => f.id.startsWith(ref));
    if (matches.length === 1) {
      return { duplicateOfFactId: matches[0]!.id, ...(reason ? { reason } : {}) };
    }
  }

  return { duplicateOfFactId: null, ...(reason ? { reason } : {}) };
}

export interface LlmFactDeduplicatorOptions {
  /** Dynamic runtime switch checked on every non-reserved Fact write. */
  isEnabled: () => boolean;
  /** Resolve the preferred model ref for the target Task (or undefined for default). */
  resolveModel: (taskId: string) => string | undefined;
  /** Lightweight single-turn prompt runner. */
  runPrompt: (input: { model?: string; prompt: string }) => Promise<string>;
  /** Optional logger for dedup decisions & fail-open warnings. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /** Maximum number of recent existing Facts included in the prompt (default 80). */
  maxExistingFacts?: number;
}

/**
 * Create a pure-LLM `FactDeduplicator` that honors the runtime toggle and fails
 * open on model errors/timeouts so real findings are never lost.
 */
export function createLlmFactDeduplicator(options: LlmFactDeduplicatorOptions): FactDeduplicator {
  const maxExisting = options.maxExistingFacts ?? 80;
  return async (candidate) => {
    if (!options.isEnabled()) return undefined;
    if (isReservedFactPath(candidate.path, candidate.origin)) return undefined;
    if (candidate.existingFacts.length === 0) return undefined;

    const prompt = buildFactDedupPrompt(candidate, maxExisting);
    const model = options.resolveModel(candidate.taskId);

    try {
      const reply = await options.runPrompt({
        ...(model ? { model } : {}),
        prompt,
      });
      const parsed = parseFactDedupResponse(reply, candidate.existingFacts);
      if (parsed.parseError) {
        options.log?.(
          "warn",
          `Fact 语义去重响应解析失败，已回退保留写入: task ${candidate.taskId} [${candidate.path}] (${reply.trim().slice(0, 120)})`,
        );
        return { duplicateOfFactId: null };
      }
      if (parsed.duplicateOfFactId) {
        options.log?.(
          "info",
          `Fact 语义去重命中: task ${candidate.taskId} [${candidate.path}] 复用已有 Fact ${parsed.duplicateOfFactId.slice(0, 8)}${parsed.reason ? ` (${parsed.reason})` : ""}`,
        );
        return {
          duplicateOfFactId: parsed.duplicateOfFactId,
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        };
      }
      return { duplicateOfFactId: null };
    } catch (error) {
      options.log?.(
        "warn",
        `Fact 语义去重调用失败，已回退保留写入: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };
}
