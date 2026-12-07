import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  assertSandboxPathAllowed,
  detectRepoRoot,
  type SubagentSandboxOptions,
} from "./sandbox-tools.ts";

const execFileAsync = promisify(execFile);

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const SMALL_CAPTCHA_MAX_BYTES = 150 * 1024;

export interface VisionImageInput {
  data: string;
  mimeType: string;
}

export type CompleteVisionPromptFn = (input: {
  model?: string;
  prompt: string;
  images: VisionImageInput[];
  timeoutMs?: number;
}) => Promise<{
  text: string;
  modelRef: string;
  usage?: { input: number; output: number; totalTokens: number };
}>;

export interface CreateInspectImageToolOptions {
  cwd: string;
  sandbox?: SubagentSandboxOptions;
  resolveVisionModel?: () => string | undefined;
  completeVisionPrompt: CompleteVisionPromptFn;
  prepScriptPath?: string;
}

const inspectImageSchema = Type.Object({
  path: Type.String({
    description:
      "要查看的本地图片文件路径（支持相对当前工作目录或共享 artifacts/ 的 .png/.jpg/.jpeg/.webp/.gif/.bmp）。",
  }),
  prompt: Type.Optional(
    Type.String({
      description:
        "向视觉模型提出的具体转录/查看要求（请使用客观字符描述如「Transcribe the monospace characters left to right」，避免使用可能触发安全拦截的敏感词）。",
    }),
  ),
  preprocess: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("clean"), Type.Literal("none")], {
      description:
        "图像预处理模式：auto（默认，对 .bmp 或小尺寸图片自动转 PNG 并生成 3x 放大原图+Otsu去噪图）；clean（强制放大去噪并启用 3x3 闭运算连实点阵笔画）；none（直接传原图，适合清晰大截图）。",
    }),
  ),
});

function detectMimeFromBuffer(buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }
  return undefined;
}

function resolveDefaultPrepScriptPath(repoRoot?: string): string | undefined {
  const candidates = ["/opt/suisei-skills/ocr/scripts/preprocess_image.py"];
  const root = repoRoot ?? detectRepoRoot();
  if (root) {
    candidates.push(join(root, "skills", "ocr", "scripts", "preprocess_image.py"));
  }
  return candidates.find((p) => existsSync(p));
}

async function runInlineUpscaleToPng(imagePath: string): Promise<VisionImageInput[] | undefined> {
  const tempDir = mkdtempSync(join(tmpdir(), "suisei-vision-prep-"));
  const outPng = join(tempDir, "upscaled_3x.png");
  try {
    const py = [
      "import sys",
      "from PIL import Image",
      "img = Image.open(sys.argv[1]).convert('RGB')",
      "resampling = getattr(Image, 'Resampling', Image).NEAREST",
      "img.resize((img.width * 3, img.height * 3), resampling).save(sys.argv[2], format='PNG')",
    ].join("\n");
    await execFileAsync("python3", ["-c", py, imagePath, outPng], { timeout: 15_000 });
    if (!existsSync(outPng)) return undefined;
    return [
      {
        data: readFileSync(outPng).toString("base64"),
        mimeType: "image/png",
      },
    ];
  } catch {
    return undefined;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runPreprocessToPngs(
  scriptPath: string,
  imagePath: string,
  morphClose = false,
): Promise<VisionImageInput[] | undefined> {
  const tempDir = mkdtempSync(join(tmpdir(), "suisei-vision-prep-"));
  try {
    const args = [scriptPath, imagePath, "--out-dir", tempDir, "--scale", "3"];
    if (morphClose) args.push("--close");
    await execFileAsync("python3", args, { timeout: 15_000 });
    const files = readdirSync(tempDir)
      .filter((name) => name.endsWith(".png"))
      .sort((a, b) => (a.includes("_raw_") ? -1 : b.includes("_raw_") ? 1 : a.localeCompare(b)));
    if (files.length === 0) return undefined;
    return files.map((file) => ({
      data: readFileSync(join(tempDir, file)).toString("base64"),
      mimeType: "image/png",
    }));
  } catch {
    return undefined;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Create the `inspect_image` tool for Subagents.
 *
 * Unlike `read` on an image (which keeps the image bytes in the main agent's
 * multi-turn KV context), `inspect_image` delegates a stateless single-turn call
 * to the configured `visionModel` (or multimodal `agentModel` fallback),
 * automatically converting/upscaling `.bmp` or small CAPTCHA images into PNGs
 * and returning concise text back to the main Subagent.
 */
export function createInspectImageTool(options: CreateInspectImageToolOptions): ToolDefinition {
  const prepScriptPath =
    options.prepScriptPath !== undefined
      ? options.prepScriptPath || undefined
      : resolveDefaultPrepScriptPath(options.sandbox?.repoRoot);

  return {
    name: "inspect_image",
    label: "inspect_image",
    description:
      "调用视觉模型对本地图片做单轮隔离识别（自动将 .bmp/小图转 PNG 并去噪放大），返回纯文本结果，不把图片留在主对话历史中。提示词请客观描述要转录的字符或视觉内容；遇到宽长串难识别时可先局部裁切后再分段调用。",
    parameters: inspectImageSchema,
    async execute(_toolCallId, rawParams) {
      const params = rawParams as {
        path: string;
        prompt?: string;
        preprocess?: "auto" | "clean" | "none";
      };
      const rawPath = typeof params.path === "string" ? params.path.trim() : "";
      if (!rawPath) {
        return {
          content: [{ type: "text", text: "inspect_image 参数 path 不能为空。" }],
          details: undefined,
          isError: true,
        };
      }

      const targetPath = isAbsolute(rawPath) ? rawPath : join(options.cwd, rawPath);
      try {
        if (options.sandbox) {
          assertSandboxPathAllowed(targetPath, "read", options.cwd, options.sandbox);
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : `路径受限: ${rawPath}`,
            },
          ],
          details: undefined,
          isError: true,
        };
      }

      if (!existsSync(targetPath)) {
        return {
          content: [{ type: "text", text: `图片文件不存在: ${targetPath}` }],
          details: undefined,
          isError: true,
        };
      }

      const st = statSync(targetPath);
      if (!st.isFile()) {
        return {
          content: [{ type: "text", text: `目标不是有效文件: ${targetPath}` }],
          details: undefined,
          isError: true,
        };
      }
      if (st.size === 0 || st.size > MAX_IMAGE_BYTES) {
        return {
          content: [
            {
              type: "text",
              text: `图片大小超出限制 (${st.size} 字节，允许 1 ~ ${MAX_IMAGE_BYTES} 字节)`,
            },
          ],
          details: undefined,
          isError: true,
        };
      }

      const rawBuf = readFileSync(targetPath);
      const mimeType = detectMimeFromBuffer(rawBuf);
      if (!mimeType) {
        return {
          content: [{ type: "text", text: `文件不是受支持的图片格式 (png/jpeg/gif/webp/bmp): ${targetPath}` }],
          details: undefined,
          isError: true,
        };
      }

      const mode = params.preprocess ?? "auto";
      let images: VisionImageInput[] | undefined;
      let usedPreprocess = "raw";

      const shouldPreprocess =
        mode === "clean" ||
        (mode === "auto" &&
          (mimeType === "image/bmp" || rawBuf.length <= SMALL_CAPTCHA_MAX_BYTES));

      if (shouldPreprocess && prepScriptPath) {
        const prepped = await runPreprocessToPngs(prepScriptPath, targetPath, mode === "clean");
        if (prepped && prepped.length > 0) {
          images = prepped;
          usedPreprocess =
            mode === "clean"
              ? "raw_3x+closed_3x_png"
              : prepped.length > 1
                ? "raw_3x+clean_3x_png"
                : "png";
        }
      } else if (shouldPreprocess) {
        const upscaled = await runInlineUpscaleToPng(targetPath);
        if (upscaled && upscaled.length > 0) {
          images = upscaled;
          usedPreprocess = "upscaled_3x_png";
        }
      }

      if (!images) {
        images = [{ data: rawBuf.toString("base64"), mimeType }];
      }

      const userQuestion = params.prompt?.trim()
        ? params.prompt.trim()
        : "Transcribe all visible characters, digits, symbols, or key text in this image verbatim from left to right. When two views are attached (raw upscaled vs background-cleaned), cross-check both and list top 2-3 candidates for any 1-2 occluded positions.";

      const modelOverride = options.resolveVisionModel?.()?.trim() || undefined;

      try {
        const result = await options.completeVisionPrompt({
          ...(modelOverride ? { model: modelOverride } : {}),
          prompt: userQuestion,
          images,
          timeoutMs: 60_000,
        });
        const header = `[inspect_image file=${basename(targetPath)} model=${result.modelRef} mode=${usedPreprocess}]`;
        return {
          content: [{ type: "text", text: `${header}\n${result.text.trim()}` }],
          details: {
            modelRef: result.modelRef,
            preprocess: usedPreprocess,
            imageCount: images.length,
            ...(result.usage ? { usage: result.usage } : {}),
          },
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `inspect_image 调用视觉模型失败: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          details: undefined,
          isError: true,
        };
      }
    },
  };
}
