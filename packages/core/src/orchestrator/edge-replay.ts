import {
  isDiscoveryOrBruteForceCommand,
  isIncompleteCommand,
  resolveCommandTargets,
} from "../graph/edge-operations.ts";
import type { GraphService } from "../graph/graph-service.ts";
import type { EdgeOperationSideEffect, Fact, PossibilityWithSources } from "../types.ts";

export const DEFAULT_RECOVER_MAX_DYNAMIC_FACTS = 12;
export const DEFAULT_RECOVER_MAX_SUPPORTING_FACTS = 15;
export const DEFAULT_RECOVER_MAX_OPS = 12;
export const DEFAULT_RECOVER_TIMEOUT_MS = 150_000;

export interface RecoveryOperationItem {
  possibilityId: string;
  possibilityPath: string;
  possibilityDescription: string;
  targetFactId: string | null;
  sideEffect: EdgeOperationSideEffect;
  command: string;
  extracts?: string[];
  exitCode?: number;
  sourceAgentDir?: string;
}

export interface RecoveryPlan {
  shouldRecover: boolean;
  skippedReason?: "already_restored" | "no_dynamic_facts" | "no_addresses";
  containerEpoch: number;
  liveAddresses: string[];
  dynamicFacts: Fact[];
  supportingFacts: Fact[];
  operations: RecoveryOperationItem[];
  sourceWorkspaces: string[];
}

export interface RecoverAgentTaskResult {
  attempted: boolean;
  status: "completed" | "failed" | "timeout" | "skipped";
  skippedReason?: RecoveryPlan["skippedReason"];
  agentKey?: string;
  recoveredFacts: Fact[];
  retractedFactIds: string[];
  restoredFact?: Fact;
  error?: string;
}

export function stateRestoreFactPath(containerEpoch: number): string {
  return `state/restored-epoch-${containerEpoch}`;
}

function isIgnoredFactPathForRecovery(path: string): boolean {
  return (
    path.startsWith("negative/") ||
    path.startsWith("blocked/") ||
    path.startsWith("infra/") ||
    path.startsWith("validation/") ||
    path.startsWith("state/restored-epoch-") ||
    path.startsWith("__") ||
    path.startsWith("container/") ||
    path.startsWith("hint/")
  );
}

/**
 * Extract only the minimal subgraph required to rebuild volatile `dynamic`
 * runtime state on a restarted container epoch:
 * - Active `dynamic === true` Facts created before `containerEpoch`
 * - Direct parent/credential supporting Facts (e.g. static `cred/*` so
 *   brute-force or discovery steps are never re-run)
 * - Clean, non-destructive, non-loop operations from edges feeding those
 *   dynamic Facts, already target-resolved to `liveAddresses`.
 */
export function collectRecoveryPlan(input: {
  facts: readonly Fact[];
  possibilities: readonly PossibilityWithSources[];
  retractedFactIds?: ReadonlySet<string>;
  containerEpoch: number;
  liveAddresses: readonly string[];
  resolveAgentWorkspace?: (agentKey: string) => string | undefined;
  maxDynamicFacts?: number;
  maxSupportingFacts?: number;
  maxOps?: number;
}): RecoveryPlan {
  const cleanAddresses = Array.from(
    new Set(input.liveAddresses.map((addr) => addr.trim()).filter(Boolean)),
  );
  const path = stateRestoreFactPath(input.containerEpoch);
  if (input.facts.some((f) => f.path === path)) {
    return {
      shouldRecover: false,
      skippedReason: "already_restored",
      containerEpoch: input.containerEpoch,
      liveAddresses: cleanAddresses,
      dynamicFacts: [],
      supportingFacts: [],
      operations: [],
      sourceWorkspaces: [],
    };
  }
  if (cleanAddresses.length === 0) {
    return {
      shouldRecover: false,
      skippedReason: "no_addresses",
      containerEpoch: input.containerEpoch,
      liveAddresses: [],
      dynamicFacts: [],
      supportingFacts: [],
      operations: [],
      sourceWorkspaces: [],
    };
  }

  const retracted = input.retractedFactIds ?? new Set<string>();
  const activeFacts = input.facts.filter(
    (f) => !retracted.has(f.id) && !isIgnoredFactPathForRecovery(f.path),
  );
  const activeFactById = new Map(activeFacts.map((f) => [f.id, f]));

  const maxDynamic = Math.max(1, input.maxDynamicFacts ?? DEFAULT_RECOVER_MAX_DYNAMIC_FACTS);
  const dynamicCandidates = activeFacts.filter(
    (f) =>
      f.dynamic === true &&
      (f.containerEpoch === undefined || f.containerEpoch < input.containerEpoch),
  );
  if (dynamicCandidates.length === 0) {
    return {
      shouldRecover: false,
      skippedReason: "no_dynamic_facts",
      containerEpoch: input.containerEpoch,
      liveAddresses: cleanAddresses,
      dynamicFacts: [],
      supportingFacts: [],
      operations: [],
      sourceWorkspaces: [],
    };
  }

  const dynamicFacts = dynamicCandidates.slice(-maxDynamic);
  const dynamicIdSet = new Set(dynamicFacts.map((f) => f.id));

  // Concluded, non-destructive edges directly targeting any dynamic Fact
  const relevantEdges = input.possibilities
    .filter((p) => {
      if (!p.concludedAt) return false;
      if (p.operations?.some((op) => op.sideEffect === "destructive")) return false;
      const targetIds = Array.from(
        new Set([...(p.toFactId ? [p.toFactId] : []), ...(p.targets ?? [])]),
      );
      if (!targetIds.some((tid) => dynamicIdSet.has(tid))) return false;
      if (p.sources.length > 0 && p.sources.every((sid) => retracted.has(sid))) return false;
      return true;
    })
    .sort((a, b) => a.seq - b.seq);

  const maxSupport = Math.max(1, input.maxSupportingFacts ?? DEFAULT_RECOVER_MAX_SUPPORTING_FACTS);
  const supportingMap = new Map<string, Fact>();
  for (const edge of relevantEdges) {
    for (const srcId of edge.sources) {
      if (dynamicIdSet.has(srcId)) continue;
      const src = activeFactById.get(srcId);
      if (src) supportingMap.set(src.id, src);
    }
  }
  for (const fact of activeFacts) {
    if (dynamicIdSet.has(fact.id) || supportingMap.has(fact.id)) continue;
    if (!fact.dynamic && /^(?:cred|auth)\//i.test(fact.path)) {
      supportingMap.set(fact.id, fact);
    }
  }
  const supportingFacts = Array.from(supportingMap.values()).slice(-maxSupport);

  const maxOps = Math.max(1, input.maxOps ?? DEFAULT_RECOVER_MAX_OPS);
  const rawOps: RecoveryOperationItem[] = [];
  const seenCommands = new Set<string>();
  const workspaceSet = new Set<string>();

  for (const edge of relevantEdges) {
    const ownerDir =
      edge.owner && input.resolveAgentWorkspace
        ? input.resolveAgentWorkspace(edge.owner)
        : undefined;
    if (ownerDir) workspaceSet.add(ownerDir);

    const ops = [...(edge.operations ?? [])].sort((a, b) => a.seq - b.seq);
    for (const op of ops) {
      if (op.sideEffect === "destructive") continue;
      if ((op.exitCode ?? 0) !== 0) continue;
      if (isDiscoveryOrBruteForceCommand(op.command) || isIncompleteCommand(op.command)) {
        continue;
      }
      const resolved = resolveCommandTargets(op.command, cleanAddresses);
      const norm = resolved?.trim();
      if (!norm || seenCommands.has(norm)) continue;
      seenCommands.add(norm);
      rawOps.push({
        possibilityId: edge.id,
        possibilityPath: edge.path,
        possibilityDescription: edge.description,
        targetFactId: edge.toFactId,
        sideEffect: op.sideEffect,
        command: norm,
        ...(op.extracts ? { extracts: op.extracts } : {}),
        ...(op.exitCode !== undefined ? { exitCode: op.exitCode } : {}),
        ...(ownerDir ? { sourceAgentDir: ownerDir } : {}),
      });
    }
  }

  // Prefer state_setup and reversible_write over plain read_only context commands,
  // then keep insertion order within each tier bounded by `maxOps`.
  const priority = (effect: EdgeOperationSideEffect): number =>
    effect === "state_setup" ? 0 : effect === "reversible_write" ? 1 : 2;
  const operations = rawOps
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => priority(a.item.sideEffect) - priority(b.item.sideEffect) || a.idx - b.idx)
    .slice(0, maxOps)
    .map((x) => x.item);

  return {
    shouldRecover: true,
    containerEpoch: input.containerEpoch,
    liveAddresses: cleanAddresses,
    dynamicFacts,
    supportingFacts,
    operations,
    sourceWorkspaces: Array.from(workspaceSet),
  };
}

/** Build the system prompt for `RecoverAgent`. */
export function buildRecoverSystemPrompt(input: {
  taskId: string;
  containerEpoch: number;
  containerEntrypoints: readonly string[];
  sharedArtifactsDir: string;
  toolReference?: string;
}): string {
  const lines = [
    "你是 Suisei 的**现场恢复 Agent（RecoverAgent）**。靶机容器刚重启进入新实例，你的唯一职责是在当前存活靶机上高效重建此前已建立的 `dynamic` 运行时前置状态，使后续探索 Agent 可以直接衔接利用。",
    "## 核心纪律",
    "- **严禁重验证静态知识**：下文给定的静态 `Fact`（如爆破出来的 `cred/*` 硬凭据、泄露密钥、已知路径、漏洞确认）一律视为已证实真值；**严禁重跑字典爆破、密码喷洒、目录扫描循环或重复验证漏洞存在性**。",
    "- **易失 Token 不硬编码进 Fact**：若恢复了 Cookie / Bearer JWT / Session，请把实际 Cookie Jar 或 Token 文件写入共享 `artifacts/`（优先覆盖或延续既有约定文件名），并在 `record_fact(..., dynamic: true)` 中写明所用凭据/接口、刷新方式及该 `artifacts/` 路径；**严禁在 Fact 文本中硬编码长 Cookie 或完整 JWT 原文**。",
    "- **最小动作、速战速决**：直接利用已有硬凭据或参考命令，尽量用 1 个精简脚本或单条命令重建并确认各动态前置生效，拿到结果立即调用 `record_fact(..., dynamic: true)` 记录新实例状态契约并总结退出。",
    "- **严禁越界发散**：不要借机开发或探测未出现的新漏洞方向，也不要攻击范围外目标。",
    "- 如需查看原探索脚本，只读检索下文中列出的工作目录文件即可。",
  ];

  if (input.toolReference?.trim()) {
    lines.push("", "## 可用环境与工具参考", "", "```text", input.toolReference.trim(), "```");
  }

  lines.push(
    "",
    "## 当前恢复环境",
    `- Task: \`${input.taskId}\` · 目标容器实例: 第 ${input.containerEpoch} 实例`,
    `- 严格目标入口: ${input.containerEntrypoints.join(", ")}`,
    `- 共享产物目录: \`${input.sharedArtifactsDir}\``,
  );

  return lines.join("\n");
}

/** Build the concise subgraph user prompt for `RecoverAgent`. */
export function buildRecoverUserPrompt(plan: RecoveryPlan): string {
  const sections: string[] = [
    `靶机已重启进入 **第 ${plan.containerEpoch} 个容器实例**，当前可用入口为: \`${plan.liveAddresses.join(", ")}\`。请仅恢复以下过期的动态运行前置状态，通过 \`record_fact(..., dynamic: true)\` 写回新状态契约后立即收工。`,
  ];

  sections.push(
    [
      "## 待恢复的动态前置 Facts（旧实例，需在新实例重建）",
      ...plan.dynamicFacts.map(
        (f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`,
      ),
    ].join("\n"),
  );

  if (plan.supportingFacts.length > 0) {
    sections.push(
      [
        "## 可直接使用的静态前置 / 凭据 Facts（勿重验）",
        ...plan.supportingFacts.map(
          (f) => `- \`${f.id.slice(0, 8)}\` (${f.path}): ${f.content}`,
        ),
      ].join("\n"),
    );
  }

  if (plan.operations.length > 0) {
    sections.push(
      [
        "## 关键历史状态构建参考命令（地址已预替换为当前新入口）",
        ...plan.operations.map((op) => {
          const hint = op.extracts?.length ? ` [extracts: ${op.extracts.join(", ")}]` : "";
          const label = op.possibilityPath || op.possibilityId.slice(0, 8);
          return `- [${label}] (${op.sideEffect}${hint}): \`${op.command}\``;
        }),
      ].join("\n"),
    );
  }

  if (plan.sourceWorkspaces.length > 0) {
    sections.push(
      [
        "## 可只读查阅的原探索工作目录",
        ...plan.sourceWorkspaces.map((dir) => `- \`${dir}\``),
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}

/**
 * Retire superseded pre-epoch `dynamic` Facts once recovery finishes and write
 * the idempotent `state/restored-epoch-<N>` system summary Fact so the same
 * epoch is never re-recovered.
 */
export function finalizeRecoveryEpoch(input: {
  graph: GraphService;
  taskId: string;
  containerEpoch: number;
  containerAddresses: readonly string[];
  oldDynamicFacts: readonly Fact[];
  recoveredFacts: readonly Fact[];
  outcomeStatus: "completed" | "failed" | "timeout";
  detail?: string;
}): {
  retractedFactIds: string[];
  restoredFact?: Fact;
} {
  const path = stateRestoreFactPath(input.containerEpoch);
  const existingRestored = input.graph.listFacts(input.taskId).find((f) => f.path === path);
  const recoveredIds = new Set(input.recoveredFacts.map((f) => f.id));

  // Always retract superseded pre-epoch dynamic facts that were not identically
  // preserved so stale cookies/sessions never linger into epoch N exploration.
  const toRetract = input.oldDynamicFacts
    .map((f) => f.id)
    .filter((id) => !recoveredIds.has(id));

  let retractedFactIds: string[] = [];
  if (toRetract.length > 0) {
    const retracted = input.graph.retractFacts({
      taskId: input.taskId,
      factIds: toRetract,
      retractedByPossibilityId: null,
      reason: `容器进入第 ${input.containerEpoch} 实例，旧动态运行态已过期并交由 RecoverAgent 重建淘汰`,
      containerEpoch: input.containerEpoch,
    });
    retractedFactIds = retracted.map((r) => r.factId);
  }

  if (existingRestored) {
    return { retractedFactIds, restoredFact: existingRestored };
  }

  const lines: string[] = [];
  if (input.outcomeStatus === "completed") {
    lines.push(
      `[RecoverAgent 现场恢复完成] 第 ${input.containerEpoch} 个实例（${input.containerAddresses.join(", ")}）：已处理 ${input.oldDynamicFacts.length} 条过期动态前置，写出 ${input.recoveredFacts.length} 条新状态 Fact（旧动态态已淘汰 ${retractedFactIds.length} 条）。`,
    );
  } else {
    lines.push(
      `[RecoverAgent 恢复未完整结束 (${input.outcomeStatus})] 第 ${input.containerEpoch} 个实例（${input.containerAddresses.join(", ")}）：已清理 ${retractedFactIds.length} 条过期动态前置，新建 ${input.recoveredFacts.length} 条状态 Fact${input.detail ? `；说明: ${input.detail}` : ""}。`,
    );
  }
  for (const rf of input.recoveredFacts.slice(0, 6)) {
    lines.push(`- [${rf.id.slice(0, 8)}] (${rf.path}): ${rf.content}`);
  }

  const restoredFact = input.graph.addAnchoredFact({
    taskId: input.taskId,
    content: lines.join("\n"),
    path,
    origin: "system",
    discoveredBy: "recover-agent",
    dynamic: false,
    containerEpoch: input.containerEpoch,
    edgeDescription: `容器第 ${input.containerEpoch} 实例 RecoverAgent 现场恢复`,
    edgeCreator: "recover-agent",
  });

  return {
    retractedFactIds,
    ...(restoredFact ? { restoredFact } : {}),
  };
}
