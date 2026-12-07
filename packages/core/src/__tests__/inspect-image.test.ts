import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInspectImageTool } from "../agent/inspect-image-tool.ts";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import { Database } from "../db/database.ts";
import { ModelService } from "../models/model-service.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import {
  DEFAULT_RUNTIME_SETTINGS,
  loadRuntimeSettings,
  saveRuntimeSettings,
} from "../settings.ts";
import type { Goal, Possibility } from "../types.ts";

const goal: Goal = {
  id: "g1",
  taskId: "t1",
  description: "get flag",
  checkerKind: "manual",
  checkerName: null,
  criteria: "",
  satisfied: false,
  satisfiedAt: null,
  satisfiedByFactId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const possibility: Possibility = {
  id: "pos_1",
  taskId: "t1",
  description: "solve captcha",
  creator: "planner",
  owner: "agent_1",
  claimedAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  toFactId: null,
  toGoalId: null,
  path: "recon/captcha",
  createdAt: "2026-01-01T00:00:00.000Z",
  concludedAt: null,
  supersededAt: null,
  seq: 1,
};

const tinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("visionModel + inspect_image coexistence", () => {
  it("persists visionModel in RuntimeSettings", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);

    expect(DEFAULT_RUNTIME_SETTINGS.visionModel).toBe("");
    expect(loadRuntimeSettings(repos.settings).visionModel).toBe("");

    const saved = saveRuntimeSettings(repos.settings, {
      visionModel: "openai/gpt-4.1",
    });
    expect(saved.visionModel).toBe("openai/gpt-4.1");
    expect(loadRuntimeSettings(repos.settings).visionModel).toBe("openai/gpt-4.1");
  });

  it("rejects text-only models and forwards image content to vision-capable models in completeVisionPrompt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-vision-model-"));
    const authPath = join(tempDir, "auth.json");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);

    let receivedMessages: unknown = null;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          messages?: unknown;
        };
        receivedMessages = parsed.messages ?? null;
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-vision-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "vision-custom",
            choices: [
              { index: 0, delta: { content: "CAPTCHA: 7G9K" }, finish_reason: null },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-vision-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "vision-custom",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse);
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address() as { port: number };

    try {
      const service = new ModelService({
        settings: repos.settings,
        authPath,
        modelsPath: null,
        refreshOnCreate: false,
      });

      await service.saveCustomProvider({
        id: "vision-mock",
        name: "Vision Mock",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        api: "openai-completions",
        authHeader: true,
        apiKey: "test-key",
        models: [
          {
            id: "text-only",
            name: "Text Only",
            input: ["text"],
            contextWindow: 32768,
            maxTokens: 4096,
          },
          {
            id: "vision-custom",
            name: "Vision Custom",
            input: ["text", "image"],
            contextWindow: 32768,
            maxTokens: 4096,
          },
        ],
      });

      await expect(
        service.completeVisionPrompt({
          model: "vision-mock/text-only",
          prompt: "Read the captcha",
          images: [{ data: tinyPngBase64, mimeType: "image/png" }],
        }),
      ).rejects.toThrow(/image/i);

      const res = await service.completeVisionPrompt({
        model: "vision-mock/vision-custom",
        prompt: "Read the captcha",
        images: [{ data: tinyPngBase64, mimeType: "image/png" }],
      });

      expect(res.modelRef).toBe("vision-mock/vision-custom");
      expect(res.text).toContain("7G9K");
      const serialized = JSON.stringify(receivedMessages);
      expect(serialized).toContain("image_url");
      expect(serialized).toContain(tinyPngBase64);
    } finally {
      server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("auto-preprocesses .bmp captchas, honors preprocess='none', and enforces sandbox checks", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "suisei-inspect-sandbox-"));
    const tempDir = join(tempRoot, "tasks", "task_1");
    const outsideDir = join(tempRoot, "tasks", "task_2");
    execFileSync("mkdir", ["-p", tempDir, outsideDir]);
    const bmpPath = join(tempDir, "cap.bmp");
    const pngPath = join(tempDir, "raw.png");
    const outsidePngPath = join(outsideDir, "secret.png");

    try {
      execFileSync(
        "python3",
        [
          "-c",
          `
from PIL import Image, ImageDraw
img = Image.new("RGB", (60, 24), "white")
draw = ImageDraw.Draw(img)
draw.text((8, 6), "AB12", fill="black")
img.save(${JSON.stringify(bmpPath)}, format="BMP")
img.save(${JSON.stringify(pngPath)}, format="PNG")
img.save(${JSON.stringify(outsidePngPath)}, format="PNG")
`,
        ],
        { stdio: "pipe" },
      );

      const capturedCalls: Array<{
        model?: string;
        prompt: string;
        mimeType: string;
        data: string;
      }> = [];

      const tool = createInspectImageTool({
        cwd: tempDir,
        sandbox: {
          dataRoot: tempRoot,
          taskRoot: tempDir,
        },
        resolveVisionModel: () => "openai/gpt-4.1",
        completeVisionPrompt: async ({ model, prompt, images }) => {
          capturedCalls.push({
            model,
            prompt,
            mimeType: images[0]!.mimeType,
            data: images[0]!.data,
          });
          return {
            text: "Exact characters: AB12",
            modelRef: model ?? "auto/vision",
          };
        },
      });

      // 1. Auto-preprocess .bmp -> converted raw_3x + clean_3x PNG sent to vision model
      const bmpResult = await tool.execute(
        "call_1",
        { path: "cap.bmp", prompt: "Transcribe the 4 characters." },
        undefined,
        undefined,
        undefined as never,
      );
      const bmpText = bmpResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(bmpText).toContain("model=openai/gpt-4.1");
      expect(bmpText).toContain("mode=raw_3x+clean_3x_png");
      expect(bmpText).toContain("Exact characters: AB12");
      expect(capturedCalls[0]?.prompt).toBe("Transcribe the 4 characters.");
      expect(capturedCalls[0]?.mimeType).toBe("image/png");
      expect(capturedCalls[0]?.model).toBe("openai/gpt-4.1");
      // Decoded PNG starts with PNG signature
      const forwardedHeader = Buffer.from(capturedCalls[0]!.data, "base64").subarray(0, 4);
      expect(forwardedHeader.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);

      // 2. preprocess: "none" forwards raw PNG bytes untouched
      const rawBytesBase64 = readFileSync(pngPath).toString("base64");
      const rawResult = await tool.execute(
        "call_2",
        { path: "raw.png", preprocess: "none" },
        undefined,
        undefined,
        undefined as never,
      );
      const rawText = rawResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(rawText).toContain("mode=raw");
      expect(capturedCalls[1]?.data).toBe(rawBytesBase64);

      // 3. Sandbox blocks paths outside workspace root
      const outsideResult = await tool.execute(
        "call_3",
        { path: outsidePngPath },
        undefined,
        undefined,
        undefined as never,
      );
      const outsideText = outsideResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(outsideText).toMatch(/sandbox|路径|outside|allowed|denied|工作区/i);
      expect(capturedCalls).toHaveLength(2);

      // 4. Unsupported text file rejected cleanly
      writeFileSync(join(tempDir, "notes.txt"), "not an image", "utf-8");
      const textFileResult = await tool.execute(
        "call_4",
        { path: "notes.txt" },
        undefined,
        undefined,
        undefined as never,
      );
      const textFileMsg = textFileResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(textFileMsg).toContain("不是受支持的图片格式");

      // 5. Explicit preprocess: "clean" runs morphological closing via preprocess_image.py --close
      const cleanResult = await tool.execute(
        "call_5",
        { path: "cap.bmp", preprocess: "clean", prompt: "Transcribe cleanly." },
        undefined,
        undefined,
        undefined as never,
      );
      const cleanText = cleanResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(cleanText).toContain("mode=raw_3x+closed_3x_png");

      // 6. Disabling prepScriptPath falls back cleanly to upscaled_3x_png
      const fallbackTool = createInspectImageTool({
        cwd: tempDir,
        prepScriptPath: "",
        sandbox: {
          dataRoot: tempRoot,
          taskRoot: tempDir,
        },
        resolveVisionModel: () => "openai/gpt-4.1",
        completeVisionPrompt: async ({ model }) => ({
          text: "AB12",
          modelRef: model ?? "auto/vision",
        }),
      });
      const fallbackResult = await fallbackTool.execute(
        "call_6",
        { path: "cap.bmp" },
        undefined,
        undefined,
        undefined as never,
      );
      const fallbackText = fallbackResult.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      expect(fallbackText).toContain("mode=upscaled_3x_png");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("renders prompt guidance for all supportsImages × hasInspectImageTool coexistence modes", () => {
    const baseInput = {
      possibility,
      taskId: "t1",
      context: { scope: [], delta: [], filteredIds: [] },
      goals: [goal],
      assets: [],
      workspace: "/tmp/ws",
    };

    const textPlusInspect = buildDiscoveryPrompt({
      ...baseInput,
      supportsImages: false,
      hasInspectImageTool: true,
    });
    expect(textPlusInspect).toContain("不支持图片视觉输入");
    expect(textPlusInspect).toContain("请勿用 `read` 读取图片");
    expect(textPlusInspect).toContain("inspect_image");
    expect(textPlusInspect).not.toContain("验证码");

    const multimodalPlusInspect = buildDiscoveryPrompt({
      ...baseInput,
      supportsImages: true,
      hasInspectImageTool: true,
    });
    expect(multimodalPlusInspect).toContain("支持视觉识别");
    expect(multimodalPlusInspect).toContain("inspect_image");
    expect(multimodalPlusInspect).not.toContain("验证码");

    const multimodalOnly = buildDiscoveryPrompt({
      ...baseInput,
      supportsImages: true,
      hasInspectImageTool: false,
    });
    expect(multimodalOnly).toContain("支持视觉识别");
    expect(multimodalOnly).not.toContain("inspect_image");

    const textOnly = buildDiscoveryPrompt({
      ...baseInput,
      supportsImages: false,
      hasInspectImageTool: false,
    });
    expect(textOnly).toContain("不支持图片视觉输入");
    expect(textOnly).not.toContain("inspect_image");
  });
});
