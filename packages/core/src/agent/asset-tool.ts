import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  formatAssetComponent,
  normalizeAssetComponents,
  sanitizeFactAssetDetails,
  summarizeAssetEnrichmentMeta,
} from "../graph/asset-meta.ts";
import type { GraphService } from "../graph/graph-service.ts";
import type { AssetIntelSyncResult } from "../orchestrator/asset-intel-sync.ts";
import type { Asset, AssetComponent, Fact } from "../types.ts";
import type { AssetResolveDetails } from "./fact-tool.ts";

const assetUpdateSchema = Type.Object({
  asset: Type.String({
    description: "目标 Asset id 或地址/名称（如 asset_xxx 或 10.0.0.5:8080）。",
  }),
  product: Type.Optional(
    Type.String({
      description:
        "主服务/应用名称（如 LoLLMS WebUI、Apache OFBiz、Cacti；若仅是在已有主应用上新增依赖库/插件如 fastjson，请优先放在 components 中，避免覆盖主产品）。",
    }),
  ),
  version: Type.Optional(
    Type.String({
      description: "主服务/应用的准确版本号（如 1.2.26、9.5）。",
    }),
  ),
  banner: Type.Optional(
    Type.String({
      description: "正常服务 banner 或首页 `<title>`。",
    }),
  ),
  components: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({
          description: "新发现或需补全的组件/依赖/插件名（如 fastjson、Log4j、salon-booking-system、Next.js）。",
        }),
        version: Type.Optional(Type.String({ description: "组件版本号（可选，如 1.2.47、9.8）。" })),
        role: Type.Optional(
          Type.String({
            description: "组件角色（如 library、plugin、web-framework、application、reverse-proxy、database）。",
          }),
        ),
      }),
      {
        description: "新增或补充的组件列表，将与该资产已有组件列表去重合并。",
      },
    ),
  ),
  evidence: Type.Optional(
    Type.String({
      description: "可选：简短客观证据说明（如报错回显、pom.xml 依赖或静态资源版本号）。",
    }),
  ),
});

export interface AssetUpdateToolOptions {
  graph: GraphService;
  taskId: string;
  agentKey: string;
  signal?: AbortSignal;
  resolveAsset: (reference: string, details?: AssetResolveDetails) => Asset;
  validateAsset?: (reference: string, summaryText: string) => string | null;
  enrichAsset?: (assetId: string, signal?: AbortSignal) => Promise<void>;
  syncAssetIntel?: (assetId: string, signal?: AbortSignal) => Promise<AssetIntelSyncResult>;
  onFactRecorded?: (fact: Fact, created: boolean) => void;
  onBroadcastFlush?: () => void;
}

function isDisallowedUnregisteredProbeTarget(reference: string): boolean {
  if (/^https?:\/\//i.test(reference)) {
    try {
      const parsed = new URL(reference);
      const hasSubpath = parsed.pathname !== "" && parsed.pathname !== "/";
      return hasSubpath || parsed.search.length > 0 || parsed.hash.length > 0;
    } catch {
      return true;
    }
  }
  return /^[a-z0-9.-]+:\d+[/?#]/i.test(reference);
}

function summarizeComponentsText(asset: Asset): string {
  const comps = normalizeAssetComponents(asset.meta["components"]);
  if (comps.length === 0) return "（无）";
  return comps.map(formatAssetComponent).join(", ");
}

function formatUpdatedAssetBlock(asset: Asset): string {
  const prod = typeof asset.meta["product"] === "string" ? asset.meta["product"] : undefined;
  const ver = typeof asset.meta["version"] === "string" ? asset.meta["version"] : undefined;
  const banner = typeof asset.meta["banner"] === "string" ? asset.meta["banner"] : undefined;
  const enriched = summarizeAssetEnrichmentMeta(asset.meta);
  const lines = [
    `资产已更新: ${asset.name} (${asset.id}, kind=${asset.kind})`,
    `- 主产品: ${prod ? (ver ? `${prod} ${ver}` : prod) : "（未指定）"}`,
    `- 组件清单: ${summarizeComponentsText(asset)}`,
  ];
  if (enriched.ports.length > 0) {
    lines.push(`- 开放端口: ${enriched.ports.slice(0, 10).join(", ")}`);
  }
  if (enriched.urls.length > 0) {
    lines.push(`- HTTP 入口: ${enriched.urls.slice(0, 6).join(", ")}`);
  }
  if (enriched.verifiedCves.length > 0) {
    lines.push(`- Nuclei 实测验证 CVE: ${enriched.verifiedCves.slice(0, 8).join(", ")}`);
  }
  if (banner) {
    lines.push(`- Banner: ${banner}`);
  }
  return lines.join("\n");
}

/**
 * Create the `asset_update` tool for Subagents to incrementally update Asset
 * components/versions (e.g. discovering `fastjson 1.2.47`), automatically run
 * `vollection` CVE lookup + PoC extraction, broadcast updates to all sibling
 * Subagents, and return the enriched Asset profile + CVE summary.
 */
export function createAssetUpdateTool(
  options: AssetUpdateToolOptions,
): ToolDefinition<typeof assetUpdateSchema> {
  return {
    name: "asset_update",
    label: "Asset Update",
    description:
      "更新或补充资产的组件与版本指纹（如发现新依赖 fastjson 1.2.47、插件或框架版本）。系统会自动合并资产信息、触发 vollection 漏洞库检索并将可用 PoC 解压到任务 artifacts/vollection/，同时向所有运行中 Subagent 广播并返回最新资产信息与已知漏洞。",
    promptSnippet:
      "asset_update(asset, components?, product?, version?, banner?, evidence?): 更新资产组件指纹，自动检索 CVE/PoC 并广播给全员",
    parameters: assetUpdateSchema,
    async execute(_toolCallId, params, executeSignal) {
      if (options.signal?.aborted || executeSignal?.aborted) {
        return {
          content: [{ type: "text", text: "当前任务已停止，未更新资产。" }],
          details: { ok: false, aborted: true },
        };
      }

      const assetRef = params.asset.trim();
      if (!assetRef) {
        return {
          content: [{ type: "text", text: "asset 不能为空。" }],
          details: { ok: false, reason: "missing_asset" },
        };
      }

      const incomingComps = Array.isArray(params.components)
        ? (params.components as AssetComponent[])
        : [];
      const hasProduct = typeof params.product === "string" && params.product.trim().length > 0;
      const hasVersion = typeof params.version === "string" && params.version.trim().length > 0;
      const hasBanner = typeof params.banner === "string" && params.banner.trim().length > 0;
      const hasComponents = incomingComps.some(
        (c) => typeof c.name === "string" && c.name.trim().length > 0,
      );
      if (!hasProduct && !hasVersion && !hasBanner && !hasComponents) {
        return {
          content: [
            {
              type: "text",
              text: "资产更新被拒: asset_update 仅用于补充或更新主产品、版本、Banner 或组件指纹，请至少提供 product、version、banner 或 components 中的一项。",
            },
          ],
          details: { ok: false, reason: "missing_fingerprint_fields" },
        };
      }

      const existing =
        options.graph.listTaskAssets(options.taskId).find((a) => a.id === assetRef || a.name === assetRef);
      if (!existing && isDisallowedUnregisteredProbeTarget(assetRef)) {
        return {
          content: [
            {
              type: "text",
              text: `资产更新被拒: asset_update 不能对未注册的子路径或带查询参数的探测 URL（${assetRef}）新建资产或发起 HTTP 探测；请传入已有资产 ID/host:port/根 URL 更新指纹，端点路由请通过 bash 验证后使用 record_fact 记录。`,
            },
          ],
          details: { ok: false, reason: "disallowed_probe_url_asset" },
        };
      }

      const summaryParts = [
        params.product ? `${params.product}${params.version ? ` ${params.version}` : ""}` : "",
        ...incomingComps.map((c) => `${c.name}${c.version ? ` ${c.version}` : ""}`),
        params.evidence ?? "",
      ].filter(Boolean);

      if (options.validateAsset) {
        const scopeError = options.validateAsset(assetRef, summaryParts.join(" "));
        if (scopeError) {
          return {
            content: [{ type: "text", text: `资产更新被拒: ${scopeError}` }],
            details: { ok: false, reason: scopeError },
          };
        }
      }

      const sanitized = sanitizeFactAssetDetails({
        assetName: existing?.name ?? assetRef,
        ...(existing ? { assetKind: existing.kind, existingMeta: existing.meta } : {}),
        factPath: "recon/asset",
        factContent: params.evidence ?? summaryParts.join("; "),
        product: params.product ?? null,
        version: params.version ?? null,
        banner: params.banner ?? null,
        components: incomingComps,
      });

      const details: AssetResolveDetails = {
        ...sanitized,
        factPath: "recon/asset",
        ...(params.evidence ? { factContent: params.evidence } : {}),
      };
      const updatedAsset = options.resolveAsset(assetRef, details);

      const addedLabels = [
        sanitized.product
          ? `${sanitized.product}${sanitized.version ? ` ${sanitized.version}` : ""}`
          : "",
        ...(sanitized.components ?? []).map(formatAssetComponent),
      ].filter(Boolean);

      if (addedLabels.length > 0 || params.evidence?.trim()) {
        const labelText = addedLabels.length > 0 ? addedLabels.join(", ") : updatedAsset.name;
        const evText = params.evidence?.trim() ? `（依据: ${params.evidence.trim()}）` : "";
        const assetFactContent = `资产 ${updatedAsset.name} 组件指纹更新: ${labelText}${evText}`;
        const slug = updatedAsset.name
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48) || "target";
        const factOutcome = await options.graph.addFactDetailedAsync({
          taskId: options.taskId,
          content: assetFactContent,
          path: `asset/${slug}`,
          assetId: updatedAsset.id,
          origin: "system",
          discoveredBy: options.agentKey,
        });
        if (factOutcome.fact) {
          options.onFactRecorded?.(factOutcome.fact, factOutcome.created);
        }
      }

      const signal = executeSignal ?? options.signal;
      if (options.enrichAsset) {
        await options.enrichAsset(updatedAsset.id, signal);
      }
      const syncResult = options.syncAssetIntel
        ? await options.syncAssetIntel(updatedAsset.id, signal)
        : {
            addedCount: 0,
            addedFacts: [],
            assetIntelFacts: options.graph
              .listFacts(options.taskId)
              .filter((f) => f.path.startsWith("intel/") && f.assetId === updatedAsset.id),
          };

      options.onBroadcastFlush?.();

      const refreshedAsset = options.graph.getAsset(updatedAsset.id) ?? updatedAsset;
      const lines = [formatUpdatedAssetBlock(refreshedAsset)];
      if (syncResult.assetIntelFacts.length > 0) {
        lines.push("", "已知漏洞与 PoC 情报:");
        for (const fact of syncResult.assetIntelFacts) {
          lines.push(`[${fact.id.slice(0, 8)}] ${fact.content}`);
        }
      } else {
        lines.push("", "已知漏洞情报: 暂未检索到直接匹配的公开 CVE。");
      }
      lines.push("", "已同步写入任务图谱并向运行中 Subagent 广播。");

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          ok: true,
          asset: refreshedAsset,
          intelFacts: syncResult.assetIntelFacts.map((f) => ({
            id: f.id,
            shortId: f.id.slice(0, 8),
            path: f.path,
            content: f.content,
          })),
          newlyMatchedIntelCount: syncResult.addedCount,
        },
      };
    },
  };
}
