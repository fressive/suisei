import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sanitizeFactAssetDetails } from "../graph/asset-meta.ts";
import type { GraphService } from "../graph/graph-service.ts";
import { isAcceptedValidationFact } from "../metrics/causal-difficulty.ts";
import type { Asset, AssetComponent, EdgeOperation, Fact } from "../types.ts";

/**
 * The `record_fact` tool and shared Fact-recording helper.
 *
 * Asking a discovery Subagent to accumulate all findings and dump one large
 * JSON batch at the very end delays graph visibility, activity streams, and
 * `agent_runs` metrics until completion — and loses un-emitted findings if a
 * session aborts mid-run.
 *
 * `record_fact` makes Fact persistence incremental and immediate: one verified
 * finding, one tool call, one Fact row + `fact_added` SSE event, returning the
 * persisted short id right away so subsequent `possibilities` can cite it
 * directly without guessing SHA-256 hashes.
 */

const factSchema = Type.Object({
  content: Type.String({
    description:
      "已经过命令输出、文件内容或工具返回值证实的客观事实结论（例如开放端口、有效路由、源码定位、可用凭据或已复现漏洞）。不要写入猜测或计划。",
  }),
  path: Type.String({
    description:
      "事实分类标签，建议按功能/接口/点位组织，例如 surface/<接口>、surface/<接口>/<假设或Sink>、recon/service、cred/db、vuln/sqli、exploit/rce；若为已排除/均失败/已打补丁/无果的负结论，请使用 negative/<原路径>（如 negative/surface/api/auth 或 negative/vuln/sqli）；仅命中外层网关/限流（nginx/envoy 403/429、未到后端应用）请用 blocked/edge 或 infra/rate-limit，勿写入 negative/*。必须显式指定。",
  }),
  asset: Type.Optional(
    Type.String({
      description: "关联的 Asset id 或目标地址/名称（可选，如 asset_xxx 或 10.0.0.5:8080）。",
    }),
  ),
  basedOn: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "可选：得出该新事实所直接依赖的前置 Fact id 列表（短 id 或完整 id，如上一步刚记录的漏洞确认 Fact id 或广播收到的 Fact id），用于串联递进因果边（如 LFI 确认 → 绕过利用 → 读 flag）。",
    }),
  ),
  dynamic: Type.Optional(
    Type.Boolean({
      description:
        "可选（默认 false）：仅当该事实属于依赖当前容器运行态的易失状态（如已登录 Cookie/Session/JWT 会话、临时注册账号、写入靶机运行期配置或文件）且容器重启后需要恢复时设为 true；静态硬凭据（cred/*）、源码泄露与漏洞原理勿设为 true。dynamic 事实勿在 content 硬编码完整 Cookie/JWT 原文，应存入共享 artifacts/ 并写明路径与刷新方式。",
    }),
  ),
  stateSetup: Type.Optional(
    Type.Boolean({
      description: "dynamic 的兼容别名：设为 true 等同于 dynamic: true。",
    }),
  ),
  milestone: Type.Optional(
    Type.Boolean({
      description:
        "可选（默认 false）：仅当该发现是经实际输出实证的高价值关键突破时设为 true（例如已实测取得高权限/管理员会话、命令执行或任意读写原语、关键内部凭据/跨服务跳板、直接锁定未满足 Goal 的核心通路）。严禁将自注册普通低权限测试账号、常规路由列表或未经实测的理论推测/CVE 描述标为 true。",
    }),
  ),
  product: Type.Optional(
    Type.String({
      description:
        "关联资产本身监听服务识别出的软件/Web 框架/应用产品名（可选，需配合 asset 使用，如 Next.js、FastAPI、OpenSSH、ComfyUI）。勿填写无版本号的外层反代（如 bare `nginx`）、页面虚构标题（如 `XYZ portal`）或经 SQLi 间接探测到的后端数据库（如将 `PostgreSQL` 写到 `:80` Web 资产上）。",
    }),
  ),
  version: Type.Optional(
    Type.String({
      description: "关联资产识别出的版本号（可选，需配合 asset 使用，如 1.24.0、2.4.54、8.9p1）。",
    }),
  ),
  banner: Type.Optional(
    Type.String({
      description:
        "关联资产正常服务的 banner（可选，需配合 asset 使用；HTTP/HTTPS 服务取首页 `<title>` 文本，如 Welcome to nginx!、Admin Login；非 HTTP 服务取原始响应 banner，如 SSH-2.0-OpenSSH_8.9p1；勿传 403/404/429 拦截错误页）。",
    }),
  ),
  components: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({
          description: "组件名（如 nginx、Next.js、FastAPI、PostgreSQL、Redis）。",
        }),
        version: Type.Optional(Type.String({ description: "版本号（可选）。" })),
        role: Type.Optional(
          Type.String({
            description:
              "组件角色（可选，如 reverse-proxy、web-framework、application、database、cache、runtime）。",
          }),
        ),
      }),
      {
        description:
          "关联资产探测到的多技术栈组件列表（可选，需配合 asset 使用），用于并存记录外层反代、后端框架、数据库等组件，避免互相覆盖主 product。",
      },
    ),
  ),
});

export interface AssetResolveDetails {
  product?: string;
  version?: string;
  banner?: string;
  components?: AssetComponent[];
  factPath?: string;
  factContent?: string;
}

export interface RecordFactInput {
  graph: GraphService;
  taskId: string;
  agentKey: string;
  content: string;
  path: string;
  asset?: string | null;
  basedOn?: readonly string[];
  dynamic?: boolean;
  stateSetup?: boolean;
  milestone?: boolean;
  containerEpoch?: number;
  captureOperations?: (options?: { stateSetupHint?: boolean }) => EdgeOperation[] | undefined;
  product?: string | null;
  version?: string | null;
  banner?: string | null;
  components?: readonly AssetComponent[] | null;
  resolveAsset: (reference: string, details?: AssetResolveDetails) => Asset;
  /** Optional guardrail returning an error message when the target/fact is out of scope. */
  validateFact?: (input: { content: string; path: string; asset?: string | null }) => string | null;
}

export type RecordFactOutcome =
  | { ok: true; fact: Fact; created: boolean }
  | { ok: false; reason: string };

const NEGATIVE_FACT_CONTENT_RE =
  /^(?:负结论|已排除|全面负结论)|(?:负结论|已排除(?:该面|方向|边界)|全部?\s*404|均返回\s*404|均未命中|全部失败|全负(?:[，。:：\s）)]|$)|爆破失败|定向测试为负|测试全负|无法利用|不可利用|无果|已修复|已打补丁|补丁已应用|未受影响|不适用|不满足前置|前置条件不(?:足|满足)|特征不存在|PoC\s*无效|利用失败|打不通|未触发漏洞|未复现)/i;

const EXPLICIT_VULN_NEGATIVE_RE =
  /(?:无法利用|不可利用|利用失败|打不通|已修复|已打补丁|补丁已应用|未受影响|不适用|不满足前置|前置条件不(?:足|满足)|特征不存在|PoC\s*无效|未触发漏洞|未复现|均失败|全负(?:[，。:：\s）)]|$)|定向测试为负|测试全负)/i;

const POSITIVE_FACT_OVERRIDE_RE =
  /(?:flag\{|平台接受|成功取得|取得\s*(?:RCE|shell|flag|凭据)|拿到\s*(?:RCE|shell|flag|凭据)|登录成功|爆破成功|命中.*凭据|已复现|验证成功|利用成功|(?<![不无])可利用)/i;

const POSITIVE_VULN_PRESENCE_RE = /存在.*漏洞/i;

/**
 * Normalize clear negative/excluded findings onto `negative/<path>` so
 * prompt negative-boundary sections, coverage tracking, and historical
 * dedup see them consistently even when an agent omitted the prefix.
 */
export function normalizeNegativeFactPath(rawPath: string, content: string): string {
  const path = rawPath.trim();
  if (
    !path ||
    path.startsWith("negative/") ||
    path.startsWith("blocked/") ||
    path.startsWith("infra/") ||
    path.startsWith("__") ||
    path.startsWith("validation/") ||
    path.startsWith("container/") ||
    path.startsWith("hint/")
  ) {
    return path;
  }
  if (NEGATIVE_FACT_CONTENT_RE.test(content)) {
    const hasHardPositive = POSITIVE_FACT_OVERRIDE_RE.test(content);
    const hasUnqualifiedVulnPresence =
      POSITIVE_VULN_PRESENCE_RE.test(content) && !EXPLICIT_VULN_NEGATIVE_RE.test(content);
    if (!hasHardPositive && !hasUnqualifiedVulnPresence) {
      return `negative/${path}`;
    }
  }
  return path;
}

const SWEEPING_NEGATIVE_CLAIM_RE =
  /(?:无弱口令|无隐藏|无有效路由|无其他端点|不存在(?:任何)?(?:配置文件|凭据|敏感文件|隐藏)|未发现(?:任何)?(?:路由|端点|凭据|配置文件|接口))/i;

const CONCRETE_NEGATIVE_BOUNDARY_RE =
  /(?:onelistforall|common-100|common-1k|common-10k|cred_fuzz_gen|config_path_gen|ffuf|hydra|clusterbomb|status=|HTTP\s*\d{3}|-ac\b|\b\d+\s*(?:个|条|次|req|entries|paths))/i;

function negativeScopeGuidance(path: string, content: string): string | undefined {
  if (!path.startsWith("negative/")) return undefined;
  if (SWEEPING_NEGATIVE_CLAIM_RE.test(content) && !CONCRETE_NEGATIVE_BOUNDARY_RE.test(content)) {
    return "[范围提示] 该负结论未注明已测词表、工具参数或状态码/数量边界。仅少量手写候选未命中时建议记录局部范围或改用 ffuf / 生成器覆盖后再封口，避免小样本假阴性误排路线。";
  }
  return undefined;
}

const VOLATILE_SESSION_ARTIFACT_RE =
  /(?:artifacts\/[^\s"'`]+(?:cookie|cookies|session|cj|jwt|token)[^\s"'`]*|cookies\.txt|\bcookie\s*jar\b)/i;
const STATIC_SOURCE_CRED_RE = /(?:源码|硬编码|config\.php|\.env\b|默认口令|弱口令爆破)/i;

function isNonDynamicFactPath(path: string): boolean {
  return (
    path.startsWith("negative/") ||
    path.startsWith("blocked/") ||
    path.startsWith("infra/") ||
    path.startsWith("__") ||
    path.startsWith("validation/") ||
    path.startsWith("container/") ||
    path.startsWith("hint/") ||
    path.startsWith("state/restored-epoch-")
  );
}

function isNonBreakthroughPath(path: string): boolean {
  const low = path.trim().toLowerCase();
  return (
    low.startsWith("negative/") ||
    low.startsWith("blocked/") ||
    low.startsWith("infra/") ||
    low.startsWith("__") ||
    low.startsWith("asset/") ||
    low.startsWith("container/") ||
    low.startsWith("state/") ||
    low.startsWith("recon/") ||
    low.startsWith("challenge/")
  );
}

/**
 * Determine whether a Fact represents a verified breakthrough suitable for
 * downstream A* cost reduction and one-time Subagent bonus derivation.
 *
 * Intentionally avoids trusting bare prefixes (`vuln/*`, `cred/*`) alone,
 * requiring either explicit `milestone: true` on non-negative Facts or an
 * accepted checker/platform validation Verdict.
 */
export function isBreakthroughFact(
  fact: Pick<Fact, "path" | "milestone" | "content">,
): boolean {
  if (isNonBreakthroughPath(fact.path)) return false;
  if (fact.path.trim().toLowerCase().startsWith("validation/")) {
    return isAcceptedValidationFact(fact as Fact);
  }
  return fact.milestone === true;
}

/**
 * Infer whether an omitted `dynamic` flag actually describes volatile runtime
 * session/cookie state that expires when a target container restarts.
 */
export function inferVolatileDynamicFact(path: string, content: string): boolean {
  if (isNonDynamicFactPath(path)) return false;
  if (/^state\//i.test(path)) return true;
  if (
    /^(?:auth|session|cred)\//i.test(path) &&
    VOLATILE_SESSION_ARTIFACT_RE.test(content) &&
    !STATIC_SOURCE_CRED_RE.test(content)
  ) {
    return true;
  }
  return false;
}

/**
 * Validate and persist a single agent-discovered Fact into the Fact graph.
 *
 * Shared by both the live `record_fact` Subagent tool and the end-of-turn
 * `commitCandidates` fallback so validation and dedup behave identically.
 */
export async function recordAgentFact(input: RecordFactInput): Promise<RecordFactOutcome> {
  const content = input.content.trim();
  if (!content) {
    return { ok: false, reason: "内容为空" };
  }
  const rawPath = input.path.trim();
  if (!rawPath) {
    return { ok: false, reason: "缺少 path" };
  }
  const path = normalizeNegativeFactPath(rawPath, content);

  const assetRef = input.asset?.trim();
  if (input.validateFact) {
    const scopeError = input.validateFact({
      content,
      path,
      ...(assetRef ? { asset: assetRef } : {}),
    });
    if (scopeError) {
      return { ok: false, reason: scopeError };
    }
  }

  let assetId: string | null = null;
  if (assetRef) {
    const sanitized = sanitizeFactAssetDetails({
      assetName: assetRef,
      factPath: path,
      factContent: content,
      product: input.product ?? null,
      version: input.version ?? null,
      banner: input.banner ?? null,
      components: input.components ?? null,
    });
    const details: AssetResolveDetails | undefined =
      sanitized.product ||
      sanitized.version ||
      sanitized.banner ||
      (sanitized.components && sanitized.components.length > 0)
        ? {
            ...sanitized,
            factPath: path,
            factContent: content,
          }
        : undefined;
    // An agent discovering a new target should not fail for naming a host
    // nobody pre-registered yet.
    assetId = input.resolveAsset(assetRef, details).id;
  }

  const explicitDynamic = input.dynamic ?? input.stateSetup;
  const requestedDynamic =
    explicitDynamic !== undefined
      ? Boolean(explicitDynamic)
      : inferVolatileDynamicFact(path, content);
  const isDynamic = requestedDynamic && !isNonDynamicFactPath(path);

  const capturedOperations = input.captureOperations?.({
    ...(isDynamic ? { stateSetupHint: true } : {}),
  });

  const linkBasedOn = (fact: Fact): void => {
    const refs = (input.basedOn ?? []).map((id) => id.trim()).filter(Boolean);
    if (refs.length === 0) return;
    input.graph.linkFactsCausal({
      taskId: input.taskId,
      from: refs,
      toFactId: fact.id,
      path: fact.path,
      description: `递进推导 (${fact.path})`,
      creator: "causal-link",
      ...(capturedOperations ? { operations: capturedOperations } : {}),
    });
  };

  const outcome = await input.graph.addFactDetailedAsync({
    taskId: input.taskId,
    content,
    path,
    assetId,
    origin: "agent",
    discoveredBy: input.agentKey,
    dynamic: isDynamic,
    ...(input.milestone === true && !isNonBreakthroughPath(path) ? { milestone: true } : {}),
    ...(input.containerEpoch !== undefined ? { containerEpoch: input.containerEpoch } : {}),
  });
  if (outcome.created && outcome.fact) {
    linkBasedOn(outcome.fact);
    return { ok: true, fact: outcome.fact, created: true };
  }

  const existing =
    outcome.duplicateOf ??
    outcome.fact ??
    input.graph.getFact(input.graph.factId(input.taskId, content));
  if (existing) {
    linkBasedOn(existing);
    return { ok: true, fact: existing, created: false };
  }
  return { ok: false, reason: "写入 Fact 失败" };
}

export interface FactToolOptions {
  graph: GraphService;
  taskId: string;
  agentKey: string;
  resolveAsset: (reference: string, details?: AssetResolveDetails) => Asset;
  /** Optional guardrail returning an error message when the target/fact is out of scope. */
  validateFact?: (input: { content: string; path: string; asset?: string | null }) => string | null;
  /** Optional signal aborted when the enclosing Task stops or halts. */
  signal?: AbortSignal;
  /** Optional callback capturing recent operations executed to reach this Fact. */
  captureOperations?: (options?: { stateSetupHint?: boolean }) => EdgeOperation[] | undefined;
  /** Called right after resolving/recording the Fact (e.g. heartbeat + agent run tracking); may return an optional extra guidance line. */
  onRecord?: (fact: Fact, meta: { created: boolean }) => string | void;
}

/**
 * Build the `record_fact` tool for a discovery Subagent session.
 */
export function createFactTool(options: FactToolOptions): ToolDefinition<typeof factSchema> {
  return {
    name: "record_fact",
    label: "Record Fact",
    description:
      "每确认一条可独立复核的客观新发现时立即调用，将单个 Fact 实时写入事实图谱并返回短 id（可用于后续 basedOn 或 possibilities 引用）。不要把所有发现攒到最后才写；已在上下文已知的凭据、漏洞、指纹或同一接口的等价复测不要重复记录，只写增量差异。",
    promptSnippet:
      "record_fact(content, path, asset?, basedOn?, dynamic?, milestone?, product?, version?, banner?, components?)",
    parameters: factSchema,
    async execute(_toolCallId, params, signal) {
      if (options.signal?.aborted || signal?.aborted) {
        return {
          content: [{ type: "text", text: "任务已停止或已结束，停止记录新的 Fact。" }],
          details: { ok: false, reason: "aborted" },
          isError: true,
        };
      }

      if (!options.graph.getTask(options.taskId)) {
        return {
          content: [{ type: "text", text: `找不到任务 ${options.taskId}，无法记录 Fact。` }],
          details: { ok: false, reason: "unknown task" },
          isError: true,
        };
      }

      const outcome = await recordAgentFact({
        graph: options.graph,
        taskId: options.taskId,
        agentKey: options.agentKey,
        content: params.content,
        path: params.path,
        ...(params.asset !== undefined ? { asset: params.asset } : {}),
        ...(params.basedOn !== undefined ? { basedOn: params.basedOn } : {}),
        ...(params.dynamic !== undefined ? { dynamic: params.dynamic } : {}),
        ...(params.stateSetup !== undefined ? { stateSetup: params.stateSetup } : {}),
        ...(params.milestone !== undefined ? { milestone: params.milestone } : {}),
        ...(options.captureOperations ? { captureOperations: options.captureOperations } : {}),
        ...(params.product !== undefined ? { product: params.product } : {}),
        ...(params.version !== undefined ? { version: params.version } : {}),
        ...(params.banner !== undefined ? { banner: params.banner } : {}),
        ...(params.components !== undefined ? { components: params.components } : {}),
        resolveAsset: options.resolveAsset,
        ...(options.validateFact ? { validateFact: options.validateFact } : {}),
      });

      if (!outcome.ok) {
        return {
          content: [{ type: "text", text: `无法记录 Fact: ${outcome.reason}` }],
          details: { ok: false, reason: outcome.reason },
          isError: true,
        };
      }

      const extraHint = options.onRecord?.(outcome.fact, { created: outcome.created });
      const scopeHint = negativeScopeGuidance(outcome.fact.path, outcome.fact.content);
      const shortId = outcome.fact.id.slice(0, 8);
      const statusText = outcome.created
        ? `已实时写入 Fact [${shortId}] (${outcome.fact.path}): ${outcome.fact.content}`
        : `该 Fact 已存在 [${shortId}] (${outcome.fact.path}): ${outcome.fact.content}`;
      const baseGuidance = `如需基于此发现继续验证/利用并记录下一跳事实，可在 record_fact 的 basedOn 中引用 \`${shortId}\`（或写入 possibilities 的 from）。`;
      const extraLines = [extraHint, scopeHint]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim());
      const text = [statusText, baseGuidance, ...extraLines].join("\n");

      return {
        content: [
          {
            type: "text",
            text,
          },
        ],
        details: {
          ok: true,
          factId: outcome.fact.id,
          shortId,
          created: outcome.created,
        },
      };
    },
  };
}
