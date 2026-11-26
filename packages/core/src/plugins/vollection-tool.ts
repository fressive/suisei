import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { VollectionOsvAdvisory, VollectionService } from "./vollection.ts";

const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;

const vollectionSchema = Type.Object({
  action: Type.Union(
    [Type.Literal("search"), Type.Literal("detail"), Type.Literal("extract_poc")],
    {
      description:
        "search = 按产品/关键词和版本号查找 CVE；detail = 查看指定 CVE 详情；extract_poc = 下载/提取该 CVE 的 PoC 压缩包到当前工作区",
    },
  ),
  query: Type.Optional(
    Type.String({
      description:
        "单个核心产品/包名、厂商或 CVE 编号，例如 ofbiz、gitlab、react（action=search 时必填；勿传带斜杠或长句描述，嵌套技术栈请对上层框架与底层核心包分别搜索）",
    }),
  ),
  version: Type.Optional(
    Type.String({
      description: "目标组件版本号，用于匹配受影响版本范围，例如 18.12.10 或 2.4.0",
    }),
  ),
  cve_id: Type.Optional(
    Type.String({
      description: "CVE 编号，例如 CVE-2024-38856（action=detail 或 extract_poc 时必填）",
    }),
  ),
  min_cvss: Type.Optional(
    Type.Number({
      description: "最低 CVSS 评分过滤，例如 8.0",
    }),
  ),
  year: Type.Optional(
    Type.Integer({
      description: "按 CVE 年份过滤，例如 2026",
    }),
  ),
  only_collected: Type.Optional(
    Type.Boolean({
      description: "在线检索时是否只返回已成功收集 PoC 的 CVE，默认 true",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("online"), Type.Literal("offline")], {
      description: "覆盖检索模式：auto（默认，优先离线包并回退在线 API）/ online / offline",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      description: "最大返回条目数（1..50），默认 15",
    }),
  ),
  output_dir: Type.Optional(
    Type.String({
      description: "extract_poc 解压到工作区内的相对子目录，默认 vollection/<CVE-ID>",
    }),
  ),
});

export interface VollectionToolOptions {
  service: VollectionService;
  workspace: string;
}

/**
 * DiscoverAgent tool wrapping Vollection's online API and offline CVE/PoC bundle.
 */
export function createVollectionTool(
  options: VollectionToolOptions,
): ToolDefinition<typeof vollectionSchema> {
  const { service, workspace } = options;

  return {
    name: "vollection",
    label: "Vollection CVE & PoC Search",
    description:
      "【已知组件/CVE 优先调用】查询 Vollection 漏洞与 PoC 库（自动支持离线包与在线 API）。识别到产品名或版本号后应优先于 web_search 调用本工具匹配历史 CVE 并把现成 PoC 解压到工作区。",
    promptSnippet:
      'vollection(action="search"|"detail"|"extract_poc", query?, version?, cve_id?, only_collected?, mode?) — 识别组件后优先于 web_search 调用',
    parameters: vollectionSchema,
    async execute(_toolCallId, params) {
      try {
        if (params.action === "search") {
          let query = params.query?.trim();
          const cveFallback = params.cve_id?.trim();
          if (!query && cveFallback) {
            if (CVE_ID_RE.test(cveFallback)) {
              try {
                const detailItem = await service.getDetail({
                  cveId: cveFallback.toUpperCase(),
                  ...(params.mode ? { mode: params.mode } : {}),
                });
                return {
                  content: [{ type: "text", text: JSON.stringify(detailItem, null, 2) }],
                  details: { ok: true, item: detailItem },
                };
              } catch {
                // Fall back to searching by CVE string if detail lookup misses.
              }
            }
            query = cveFallback;
          }
          if (!query) {
            return {
              content: [{ type: "text", text: "action=search 需要提供 query 参数。" }],
              details: { ok: false },
              isError: true,
            };
          }
          const result = await service.search({
            query,
            ...(params.version !== undefined ? { version: params.version } : {}),
            ...(params.min_cvss !== undefined ? { minCvss: params.min_cvss } : {}),
            ...(params.year !== undefined ? { year: params.year } : {}),
            ...(params.only_collected !== undefined
              ? { onlyCollected: params.only_collected }
              : {}),
            ...(params.mode ? { mode: params.mode } : {}),
            limit: Math.max(1, Math.min(50, params.limit ?? 15)),
          });

          const versionTrimmed = params.version?.trim();
          let osvAdvisories: VollectionOsvAdvisory[] = [];
          if (
            versionTrimmed &&
            params.mode !== "offline" &&
            result.items.length <= 3 &&
            typeof service.searchOsvAdvisories === "function"
          ) {
            const seenCves = new Set(result.items.map((item) => item.cveId.toUpperCase()));
            const rawOsv = await service.searchOsvAdvisories({
              query,
              version: versionTrimmed,
              limit: 6,
            });
            osvAdvisories = rawOsv.filter(
              (adv) => !adv.cveId || !seenCves.has(adv.cveId.toUpperCase()),
            );
          }

          if (result.items.length === 0 && osvAdvisories.length === 0) {
            const suggestions = [
              "尝试只保留核心产品短名（如 `ofbiz`、`dify`、`hugegraph`，去掉厂商/版本号前缀）",
              ...(params.only_collected !== false
                ? ["设置 `only_collected=false` 查询尚未打包 PoC 的全量 CVE 索引"]
                : []),
              ...(result.version ? ["去掉 `version` 过滤以查看相邻受影响版本与 PoC 思路"] : []),
              "若仍未命中，再辅以 `web_search`",
            ];
            return {
              content: [
                {
                  type: "text",
                  text:
                    `Vollection (${result.modeUsed}) 未检索到匹配 "${query}"${result.version ? ` (version ${result.version})` : ""} 的漏洞。\n` +
                    `建议：${suggestions.join("；")}。`,
                },
              ],
              details: { ok: true, ...result },
            };
          }

          const lines: string[] = [];
          if (result.items.length > 0) {
            lines.push(
              `Vollection (${result.modeUsed}) 匹配到 ${result.items.length} 条记录：`,
              "",
            );
          } else {
            lines.push(
              `Vollection (${result.modeUsed}) 本地/在线库未命中 "${query}"${result.version ? ` (version ${result.version})` : ""}，以下为 OSV 版本安全公告补充：`,
              "",
            );
          }
          for (const item of result.items) {
            const cvss = item.cvssScore !== null ? `${item.cvssScore}` : "N/A";
            const sev = item.severity ? ` ${item.severity}` : "";
            const prodSummary = item.products
              .slice(0, 3)
              .map((p) => {
                const vers = p.versions
                  .slice(0, 3)
                  .map((v) =>
                    v.lessThan
                      ? `${v.version ?? "*"}..<${v.lessThan}`
                      : v.lessThanOrEqual
                        ? `${v.version ?? "*"}..<=${v.lessThanOrEqual}`
                        : (v.version ?? "*"),
                  )
                  .join(", ");
                return `${p.vendor ? `${p.vendor}/` : ""}${p.product}${vers ? ` (${vers})` : ""}`;
              })
              .join("; ");
            const desc = item.description.replace(/\s+/g, " ").trim();
            const descPreview = desc.length > 180 ? `${desc.slice(0, 177)}...` : desc;
            lines.push(
              `- **${item.cveId}** [CVSS ${cvss}${sev}] ${item.title}`,
              ...(prodSummary ? [`  受影响产品: ${prodSummary}`] : []),
              ...(item.pocUrl ? [`  PoC 仓库: ${item.pocUrl}`] : []),
              ...(item.packagePath
                ? [`  离线/可提取包: ${item.packagePath}`]
                : ["  状态: 仅 CVE 情报索引（无内置 PoC 包，可查 `detail` 或参考链接）"]),
              ...(descPreview ? [`  摘要: ${descPreview}`] : []),
            );
          }
          if (osvAdvisories.length > 0) {
            if (result.items.length > 0) {
              lines.push("", `### OSV 版本安全公告补充 (${query} ${versionTrimmed})`);
            }
            for (const adv of osvAdvisories) {
              const idLabel = adv.cveId ? `${adv.cveId} / ${adv.id}` : adv.id;
              const sevLabel = adv.severity ? ` [${adv.severity}]` : "";
              lines.push(
                `- **${idLabel}**${sevLabel}${adv.summary ? `: ${adv.summary}` : ""}`,
                ...(adv.references.length > 0 ? [`  参考: ${adv.references.join(" , ")}`] : []),
              );
            }
          }
          if (result.items.some((item) => Boolean(item.packagePath))) {
            lines.push(
              "",
              '下一步：先核对与目标明确冲突的硬性前置条件；若目标无明显冲突或采用定制无头部署（缺少静态构建资源/标准响应头），**切勿仅凭缺少版本指纹或响应头直接否定**，应先 `vollection(action="extract_poc", cve_id="<CVE-ID>")`（或用 `web_search` 补全官方细节）并用最小协议/解析原语探针实测后再定论。每个 CVE 最多做 2–3 次实质性适配，确认无效再记为 `negative/vuln/<cve-id>`。',
            );
          }

          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: {
              ok: true,
              ...result,
              ...(osvAdvisories.length > 0 ? { osvAdvisories } : {}),
            },
          };
        }

        if (params.action === "detail") {
          const cveId = params.cve_id?.trim();
          if (!cveId) {
            return {
              content: [{ type: "text", text: "action=detail 需要提供 cve_id 参数。" }],
              details: { ok: false },
              isError: true,
            };
          }
          const item = await service.getDetail({
            cveId,
            ...(params.mode ? { mode: params.mode } : {}),
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(item, null, 2),
              },
            ],
            details: { ok: true, item },
          };
        }

        // extract_poc
        const cveId = params.cve_id?.trim();
        if (!cveId) {
          return {
            content: [{ type: "text", text: "action=extract_poc 需要提供 cve_id 参数。" }],
            details: { ok: false },
            isError: true,
          };
        }
        const extracted = await service.extractPoc({
          cveId,
          workspace,
          ...(params.output_dir ? { outputDir: params.output_dir } : {}),
          ...(params.mode ? { mode: params.mode } : {}),
        });
        const lines: string[] = [
          `已从 ${extracted.source} 提取 ${extracted.cveId} PoC 包到工作区目录: ${extracted.destDir}`,
          `文件清单 (${extracted.files.length}): ${extracted.files.join(", ")}`,
          `实测纪律: 执行前先用 1 步轻量请求核验关键端点/版本特征/前置条件是否成立；若 ${extracted.cveId} 经 2–3 次有依据的适配仍无法触发漏洞或返回已修复特征，立即用 \`record_fact\` 记为 \`negative/vuln/${extracted.cveId.toLowerCase()}\`（写明失败特征/原因）并放弃继续魔改该 PoC。`,
        ];
        if (extracted.readmePreview) {
          lines.push("", "README 预览:", extracted.readmePreview);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { ok: true, ...extracted },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Vollection 调用失败: ${message}` }],
          details: { ok: false, error: message },
          isError: true,
        };
      }
    },
  };
}
