import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { NekozukiService, NekozukiTrickItem } from "./nekozuki.ts";

const nekozukiSchema = Type.Object({
  action: Type.Union(
    [
      Type.Literal("search"),
      Type.Literal("rag"),
      Type.Literal("detail"),
      Type.Literal("technique"),
    ],
    {
      description:
        "search = 关键词快速检索 CTF tricks；rag = 混合语义 RAG 检索（未建向量索引时自动回退 search）；detail = 按 trick_id 查看完整 trick；technique = 按 technique_name 读取完整技巧分类手册",
    },
  ),
  query: Type.Optional(
    Type.String({
      description:
        "英文技术关键词或问题（action=search 或 rag 时必填），例如 'PHP type juggling'、'SSTI walrus'、'Next.js server action'",
    }),
  ),
  trick_id: Type.Optional(
    Type.String({
      description: "trick 唯一 ID（action=detail 时必填），例如 bottle_template_ssti_bypass::6c68248169",
    }),
  ),
  technique_name: Type.Optional(
    Type.String({
      description: "技巧分类文件名（不含 .md，action=technique 时必填），例如 sql_injection",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("online"), Type.Literal("offline")], {
      description: "覆盖检索模式：auto（默认）/ online / offline",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      description: "最大返回条目数（1..20），默认 6",
    }),
  ),
});

export interface NekozukiToolOptions {
  service: NekozukiService;
}

function sanitizeTrickForTool(item: NekozukiTrickItem): Omit<NekozukiTrickItem, "sourceWriteups"> {
  const { sourceWriteups: _omitted, ...clean } = item;
  return clean;
}

function truncateField(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}\n... (truncated)`;
}

function formatTrickItem(item: NekozukiTrickItem, includeFullContent = false): string {
  const lines: string[] = [
    `- **${item.title}** (\`${item.id}\` | technique: \`${item.techniqueName}\`)`,
  ];
  if (item.description) {
    lines.push(`  描述: ${truncateField(item.description, 400)}`);
  }
  if (item.conditions.length > 0) {
    lines.push(`  适用条件: ${item.conditions.join(" ; ")}`);
  }
  if (item.detectionSigns.length > 0) {
    lines.push(`  识别特征: ${item.detectionSigns.join(" ; ")}`);
  }
  if (item.implementationSteps.length > 0) {
    lines.push(
      `  实施步骤: ${item.implementationSteps
        .slice(0, 5)
        .map((s, idx) => `${idx + 1}) ${s}`)
        .join(" ")}`,
    );
  }
  if (item.keyCode) {
    lines.push(`  关键代码/载荷:\n\`\`\`\n${truncateField(item.keyCode, 700)}\n\`\`\``);
  }
  if (item.example) {
    lines.push(`  示例:\n\`\`\`\n${truncateField(item.example, 700)}\n\`\`\``);
  }
  if (includeFullContent && item.content && !item.keyCode && !item.example) {
    lines.push(`  正文:\n${truncateField(item.content, 1600)}`);
  }
  return lines.join("\n");
}

/**
 * DiscoverAgent tool wrapping Nekozuki's CTF tricks search & RAG knowledge base.
 */
export function createNekozukiTool(
  options: NekozukiToolOptions,
): ToolDefinition<typeof nekozukiSchema> {
  const { service } = options;

  return {
    name: "nekozuki",
    label: "Nekozuki CTF Tricks Search",
    description:
      "查询 Nekozuki CTF 技巧知识库（覆盖 Web/Pwn/Reverse/Crypto/Misc 等常见利用与绕过技巧）。遇到陌生机制、限制绕过或需要验证利用思路时用英文关键词检索，勿查具体题名或题解。",
    promptSnippet:
      'nekozuki(action="search"|"rag"|"detail"|"technique", query?, trick_id?, technique_name?, limit?) — 检索 CTF 绕过与利用 tricks',
    parameters: nekozukiSchema,
    async execute(_toolCallId, params) {
      try {
        if (params.action === "search" || params.action === "rag") {
          const query = params.query?.trim();
          if (!query) {
            return {
              content: [{ type: "text", text: `action=${params.action} 需要提供 query 参数。` }],
              details: { ok: false },
              isError: true,
            };
          }
          const limit = Math.max(1, Math.min(20, params.limit ?? 6));
          const result = await service.search({
            query,
            limit,
            useRag: params.action === "rag",
            ...(params.mode ? { mode: params.mode } : {}),
          });
          const cleanResult = {
            ...result,
            items: result.items.map(sanitizeTrickForTool),
          };
          if (cleanResult.items.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `Nekozuki (${cleanResult.modeUsed}/${cleanResult.searchKind}) 未检索到匹配 "${query}" 的 tricks。建议改用更简短的英文技术关键词重试。`,
                },
              ],
              details: { ok: true, ...cleanResult },
            };
          }
          const header =
            `Nekozuki (${cleanResult.modeUsed}/${cleanResult.searchKind}${
              cleanResult.fallbackAttempted ? ", fallback" : ""
            }) 命中 ${cleanResult.items.length} 条 tricks：`;
          const body = cleanResult.items
            .map((item) => formatTrickItem(item, true))
            .join("\n\n");
          return {
            content: [{ type: "text", text: `${header}\n\n${body}` }],
            details: { ok: true, ...cleanResult },
          };
        }

        if (params.action === "detail") {
          const trickId = params.trick_id?.trim();
          if (!trickId) {
            return {
              content: [{ type: "text", text: "action=detail 需要提供 trick_id 参数。" }],
              details: { ok: false },
              isError: true,
            };
          }
          const item = sanitizeTrickForTool(
            await service.getTrickDetail({
              trickId,
              ...(params.mode ? { mode: params.mode } : {}),
            }),
          );
          return {
            content: [{ type: "text", text: formatTrickItem(item, true) }],
            details: { ok: true, item },
          };
        }

        // technique
        const techniqueName = params.technique_name?.trim();
        if (!techniqueName) {
          return {
            content: [{ type: "text", text: "action=technique 需要提供 technique_name 参数。" }],
            details: { ok: false },
            isError: true,
          };
        }
        const tech = await service.getTechnique({
          name: techniqueName,
          ...(params.mode ? { mode: params.mode } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `# Technique: ${tech.name}\n\n${truncateField(tech.content, 10_000)}`,
            },
          ],
          details: { ok: true, name: tech.name },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Nekozuki 调用失败: ${message}` }],
          details: { ok: false, error: message },
          isError: true,
        };
      }
    },
  };
}
