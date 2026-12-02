import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSubagentSession, runPrompt } from "../agent/pi-runtime.ts";
import { Database } from "../db/database.ts";
import { maskApiKey, ModelService } from "../models/model-service.ts";
import {
  isTsecBenchEnvEnabled,
  resolveLlmBaseUrl,
  toTsecBenchLlmUrl,
  withTsecBenchLlmModelUrl,
} from "../models/tsec-bench-url.ts";
import { applyKnownModelCompatOverrides } from "../agent/llm-errors.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { DEFAULT_RUNTIME_SETTINGS, decodeConfigBase64, encodeConfigBase64 } from "../settings.ts";

describe("ModelService", () => {
  it("lists built-in catalog, persists custom providers/keys, and resolves Pi models", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-models-test-"));
    const authPath = join(tempDir, "auth.json");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const service = new ModelService({
      settings: repos.settings,
      authPath,
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      const initial = await service.listCatalog();
      expect(initial.models.length).toBeGreaterThan(0);
      expect(initial.providers.some((p) => p.id === "openai" && p.isBuiltIn)).toBe(true);
      expect(initial.apis.some((a) => a.id === "openai-completions")).toBe(true);

      // Register a custom OpenAI-compatible provider with API key.
      const secret = "sk-very-secret-test-key-9876";
      const savedProvider = await service.saveCustomProvider({
        id: "my-proxy",
        name: "My OpenAI Proxy",
        baseUrl: "https://proxy.example.com/v1",
        api: "openai-completions",
        authHeader: true,
        apiKey: secret,
        models: [
          {
            id: "qwen3-coder-custom",
            name: "Qwen3 Coder Custom",
            contextWindow: 65536,
            maxTokens: 8192,
            reasoning: true,
          },
        ],
      });

      expect(savedProvider.id).toBe("my-proxy");
      expect(savedProvider.isCustom).toBe(true);
      expect(savedProvider.hasAuth).toBe(true);
      expect(savedProvider.hasSavedKey).toBe(true);
      expect(savedProvider.maskedKey).toBe(maskApiKey(secret));
      expect(JSON.stringify(savedProvider)).not.toContain(secret);

      // Resolve custom model through Pi ModelRuntime.
      const resolved = await service.resolveModel("my-proxy/qwen3-coder-custom");
      expect(resolved.error).toBeUndefined();
      expect(resolved.model?.provider).toBe("my-proxy");
      expect(resolved.model?.id).toBe("qwen3-coder-custom");
      expect(resolved.model?.baseUrl).toBe("https://proxy.example.com/v1");
      expect(resolved.model?.reasoning).toBe(true);

      // Hydrate a fresh ModelService from the same SQLite DB (simulating restart).
      const restarted = new ModelService({
        settings: repos.settings,
        authPath,
        modelsPath: null,
        refreshOnCreate: false,
      });
      const reloadedCatalog = await restarted.listCatalog();
      const reloadedModel = reloadedCatalog.models.find(
        (m) => m.ref === "my-proxy/qwen3-coder-custom",
      );
      expect(reloadedModel).toBeDefined();
      expect(reloadedModel?.hasAuth).toBe(true);
      expect(JSON.stringify(reloadedCatalog)).not.toContain(secret);

      // Set & delete API key for a built-in provider.
      const updatedOpenAi = await service.setProviderApiKey("openai", "sk-openai-1234567890");
      expect(updatedOpenAi.hasAuth).toBe(true);
      expect(updatedOpenAi.hasSavedKey).toBe(true);
      expect(updatedOpenAi.maskedKey).toBe("sk-o••••7890");
      expect(updatedOpenAi.authSource).toBe("suisei");

      // Extend built-in provider with extra model without losing built-in catalog entries.
      const extendedOpenAi = await service.saveCustomProvider({
        id: "openai",
        name: "OpenAI Custom Proxy",
        baseUrl: "https://oai-proxy.example.com/v1",
        api: "openai-responses",
        models: [{ id: "gpt-internal-ft", reasoning: false }],
      });
      expect(extendedOpenAi.modelCount).toBeGreaterThan(2);
      const extCatalog = await service.listCatalog();
      expect(extCatalog.models.some((m) => m.ref === "openai/gpt-internal-ft")).toBe(true);
      expect(
        extCatalog.models.some((m) => m.provider === "openai" && m.id !== "gpt-internal-ft"),
      ).toBe(true);

      // Deleting built-in override restores original built-in catalog cleanly.
      const delOverride = await service.deleteCustomProvider("openai");
      expect(delOverride.deleted).toBe(true);
      const afterRestore = await service.listCatalog();
      expect(afterRestore.models.some((m) => m.ref === "openai/gpt-internal-ft")).toBe(false);
      expect(afterRestore.providers.some((p) => p.id === "openai")).toBe(true);

      // Clear built-in API key.
      const cleared = await service.deleteProviderApiKey("openai");
      expect(cleared.deleted).toBe(true);
      expect(cleared.provider?.hasSavedKey).toBe(false);

      // Delete pure custom provider.
      const delCustom = await service.deleteCustomProvider("my-proxy");
      expect(delCustom.deleted).toBe(true);
      expect(delCustom.clearedKey).toBe(true);
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("tests custom OpenAI-compatible provider live and passes resolved model into AgentSession", async () => {
    let seenAuth = "";
    const server = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? "";
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "local-test-model",
            choices: [
              { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "local-test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sse);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected tcp address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const cwd = mkdtempSync(join(tmpdir(), "suisei-model-session-"));
    const service = new ModelService({
      settings: repos.settings,
      authPath: join(cwd, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      await service.saveCustomProvider({
        id: "local-mock",
        name: "Local Mock OpenAI",
        baseUrl,
        api: "openai-completions",
        apiKey: "sk-local-mock-token",
        models: [{ id: "local-test-model", reasoning: false }],
      });

      const testResult = await service.testModel({ model: "local-mock/local-test-model" });
      expect(testResult.error).toBeUndefined();
      expect(testResult).toMatchObject({
        ok: true,
        reply: "OK",
        provider: "local-mock",
      });
      expect(seenAuth).toBe("Bearer sk-local-mock-token");

      const runtime = await service.getRuntime();
      const handle = await createSubagentSession({
        cwd,
        model: "local-mock/local-test-model",
        modelRuntime: runtime,
      });
      try {
        expect(handle.session.model?.provider).toBe("local-mock");
        expect(handle.session.model?.id).toBe("local-test-model");
        expect(handle.session.model?.baseUrl).toBe(baseUrl);
      } finally {
        handle.dispose();
      }
    } finally {
      server.close();
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("enables minimal reasoning when testing adaptive-thinking models like minimax/MiniMax-M3.1-Flash", async () => {
    const requests: Array<{ model: string; thinking?: { type?: string } }> = [];
    const server = createServer((req, res) => {
      if (
        (req.url?.startsWith("/v1/messages") || req.url?.startsWith("/messages")) &&
        req.method === "POST"
      ) {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            thinking?: { type?: string };
          };
          requests.push(parsed);
          if (parsed.thinking?.type !== "adaptive") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                type: "error",
                error: {
                  type: "invalid_request_error",
                  message:
                    'invalid params, model "MiniMax-M3.1-Flash" requires adaptive thinking; thinking.type="disabled" (including reasoning.effort=none) is not allowed (2013)',
                },
              }),
            );
            return;
          }
          const sse = [
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_test",
                type: "message",
                role: "assistant",
                model: parsed.model,
                content: [],
                stop_reason: null,
                usage: { input_tokens: 10, output_tokens: 1 },
              },
            })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "OK" },
            })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: "content_block_stop",
              index: 0,
            })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 2 },
            })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ].join("");
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(sse);
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected tcp address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const tmpDir = mkdtempSync(join(tmpdir(), "suisei-minimax-test-"));
    const service = new ModelService({
      settings: repos.settings,
      authPath: join(tmpDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      // Built-in minimax override pointing to mock Anthropic endpoint preserves compat & thinkingLevelMap
      await service.saveCustomProvider({
        id: "minimax",
        name: "MiniMax",
        baseUrl,
        api: "anthropic-messages",
        apiKey: "sk-minimax-test",
        models: [],
      });

      const builtinRes = await service.testModel({ model: "minimax/MiniMax-M3.1-Flash" });
      expect(builtinRes.error).toBeUndefined();
      expect(builtinRes.ok).toBe(true);
      expect(builtinRes.reply).toBe("OK");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.thinking?.type).toBe("adaptive");

      // Custom anthropic-messages model even without forceAdaptiveThinking falls back on 400 error
      await service.saveCustomProvider({
        id: "minimax-custom",
        name: "MiniMax Custom",
        baseUrl,
        api: "anthropic-messages",
        apiKey: "sk-minimax-custom",
        models: [{ id: "MiniMax-M3.1-Flash", reasoning: false }],
      });

      const fallbackRes = await service.testModel({ model: "minimax-custom/MiniMax-M3.1-Flash" });
      expect(fallbackRes.error).toBeUndefined();
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.reply).toBe("OK");
      expect(requests.at(-1)?.thinking?.type).toBe("adaptive");

      // Overriding built-in minimax/MiniMax-M3.1-Flash explicitly in custom models inherits
      // `thinkingLevelMap` (`off: null`) + `forceAdaptiveThinking` so AgentSession with
      // `thinkingLevel: "off"` (e.g. summary extraction) clamps upward instead of 400.
      await service.saveCustomProvider({
        id: "minimax",
        name: "MiniMax CN",
        baseUrl,
        api: "anthropic-messages",
        apiKey: "sk-minimax-test",
        models: [{ id: "MiniMax-M3.1-Flash", reasoning: true }],
      });
      const runtimeAfterOverride = await service.getRuntime();
      const countBeforeOverrideSession = requests.length;
      const overrideSession = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        model: "minimax/MiniMax-M3.1-Flash",
        modelRuntime: runtimeAfterOverride,
        thinkingLevel: "off",
      });
      try {
        expect(overrideSession.session.thinkingLevel).toBe("low");
        const reply = await runPrompt(overrideSession, "Summarize briefly");
        expect(reply).toBe("OK");
        expect(requests.slice(countBeforeOverrideSession)).toHaveLength(1);
        expect(requests.at(-1)?.thinking?.type).toBe("adaptive");
      } finally {
        overrideSession.dispose();
      }

      // Unknown custom model ID without built-in template recovers automatically in runPrompt()
      // if the endpoint rejects `thinking.type="disabled"` even when `thinkingLevel="off"`.
      await service.saveCustomProvider({
        id: "minimax-unknown",
        name: "MiniMax Unknown",
        baseUrl,
        api: "anthropic-messages",
        apiKey: "sk-minimax-unknown",
        models: [{ id: "Custom-Adaptive-Flash", reasoning: false }],
      });
      const runtimeUnknown = await service.getRuntime();
      const countBeforeUnknown = requests.length;
      const unknownSession = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        model: "minimax-unknown/Custom-Adaptive-Flash",
        modelRuntime: runtimeUnknown,
        thinkingLevel: "off",
      });
      try {
        const reply = await runPrompt(unknownSession, "Reply OK");
        expect(reply).toBe("OK");
        const newReqs = requests.slice(countBeforeUnknown);
        expect(newReqs.length).toBe(2);
        expect(newReqs[0]?.thinking?.type).not.toBe("adaptive");
        expect(newReqs[1]?.thinking?.type).toBe("adaptive");
        expect(unknownSession.session.thinkingLevel).toBe("low");
        expect(unknownSession.session.messages.filter((m) => m.role === "user")).toHaveLength(1);
      } finally {
        unknownSession.dispose();
      }
    } finally {
      server.close();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("raises completePromptText reasoning budget to 4096+ and retries on reasoning length cutoff", async () => {
    const seenMaxTokens: number[] = [];
    const server = createServer((req, res) => {
      if (req.url?.startsWith("/v1/chat/completions") && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            max_tokens?: number;
            max_completion_tokens?: number;
          };
          const maxTokens = parsed.max_completion_tokens ?? parsed.max_tokens ?? 0;
          seenMaxTokens.push(maxTokens);
          if (seenMaxTokens.length === 1) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    "server_error: Mistral Vibe Code: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning",
                },
              }),
            );
            return;
          }
          const sse = [
            `data: ${JSON.stringify({
              id: "chatcmpl-dedup",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: "reasoning-flash",
              choices: [
                { index: 0, delta: { content: '{"duplicateOf": null}' }, finish_reason: null },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "chatcmpl-dedup",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: "reasoning-flash",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join("");
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(sse);
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected tcp address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const cwd = mkdtempSync(join(tmpdir(), "suisei-prompt-budget-"));
    const service = new ModelService({
      settings: repos.settings,
      authPath: join(cwd, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      await service.saveCustomProvider({
        id: "reasoning-mock",
        name: "Reasoning Mock",
        baseUrl,
        api: "openai-completions",
        apiKey: "sk-reasoning-mock",
        models: [{ id: "reasoning-flash", reasoning: true, maxTokens: 16_384 }],
      });

      const result = await service.completePromptText({
        model: "reasoning-mock/reasoning-flash",
        prompt: "Check duplicate fact",
        maxTokens: 1024,
      });
      expect(result.text).toBe('{"duplicateOf": null}');
      expect(seenMaxTokens).toEqual([4096, 8192]);
    } finally {
      server.close();
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("exports enabled providers/models (with apiKey, baseUrl, thinking, vision) and resolved role assignments", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-export-test-"));
    const authPath = join(tempDir, "auth.json");
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const service = new ModelService({
      settings: repos.settings,
      authPath,
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      await service.saveCustomProvider({
        id: "export-gateway",
        name: "Export Gateway",
        baseUrl: "https://export.example.com/v1",
        api: "openai-completions",
        apiKey: "sk-export-secret-1234",
        headers: { "X-Env": "prod" },
        models: [
          {
            id: "reason-vision",
            name: "Reason Vision",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 128_000,
            maxTokens: 16_384,
          },
          {
            id: "fast-text",
            name: "Fast Text",
            reasoning: false,
            input: ["text"],
          },
          {
            id: "unused-model",
            name: "Unused Model",
            reasoning: false,
            input: ["text"],
          },
        ],
      });

      // Authenticated built-in provider and unused custom provider should NOT appear
      // when none of their models are active in roles.
      await service.setProviderApiKey("openai", "sk-openai-unused-key");
      await service.saveCustomProvider({
        id: "unused-provider",
        name: "Unused Provider",
        baseUrl: "https://unused.example.com/v1",
        api: "openai-completions",
        apiKey: "sk-unused-provider-key",
        models: [{ id: "idle-model" }],
      });

      const runtimeSettings = {
        ...DEFAULT_RUNTIME_SETTINGS,
        provider: "export-gateway",
        agentModel: "export-gateway/reason-vision",
        plannerModel: "export-gateway/fast-text",
        judgeModel: "export-gateway/fast-text",
        supervisorModel: "",
        visionModel: "",
        thinkingLevel: "high" as const,
      };

      const exported = await service.exportConfig(runtimeSettings);
      expect(exported.format).toBe("suisei-model-config/v1");
      expect(exported.includeSecrets).toBe(true);
      expect(exported.thinkingLevel).toBe("high");
      expect(exported.providerGroup).toBe("export-gateway");

      const prov = exported.providers.find((p) => p.id === "export-gateway");
      expect(exported.providers.map((p) => p.id)).toEqual(["export-gateway"]);
      expect(prov).toBeDefined();
      expect(prov?.baseUrl).toBe("https://export.example.com/v1");
      expect(prov?.api).toBe("openai-completions");
      expect(prov?.apiKey).toBe("sk-export-secret-1234");
      expect(prov?.headers).toEqual({ "X-Env": "prod" });
      expect(prov?.models.map((m) => m.id)).toEqual(["reason-vision", "fast-text"]);
      expect(prov?.models.find((m) => m.id === "reason-vision")).toMatchObject({
        ref: "export-gateway/reason-vision",
        thinking: true,
        reasoning: true,
        vision: true,
        input: ["text", "image"],
        baseUrl: "https://export.example.com/v1",
      });
      expect(prov?.models.find((m) => m.id === "fast-text")).toMatchObject({
        ref: "export-gateway/fast-text",
        thinking: false,
        vision: false,
        input: ["text"],
      });

      expect(exported.roles.agent).toMatchObject({
        modelRef: "export-gateway/reason-vision",
        effectiveModelRef: "export-gateway/reason-vision",
        thinkingLevel: "high",
        thinking: true,
        vision: true,
        apiKey: "sk-export-secret-1234",
        baseUrl: "https://export.example.com/v1",
        resolved: true,
      });
      expect(exported.roles.planner).toMatchObject({
        modelRef: "export-gateway/fast-text",
        effectiveModelRef: "export-gateway/fast-text",
        thinkingLevel: "high",
        thinking: false,
        vision: false,
      });
      expect(exported.roles.supervisor).toMatchObject({
        modelRef: "",
        effectiveModelRef: "export-gateway/fast-text",
        thinkingLevel: "low",
      });
      expect(exported.roles.judge).toMatchObject({
        modelRef: "export-gateway/fast-text",
        effectiveModelRef: "export-gateway/fast-text",
        thinkingLevel: "low",
      });
      expect(exported.roles.vision).toMatchObject({
        modelRef: "",
        effectiveModelRef: "export-gateway/reason-vision",
        thinkingLevel: "off",
        vision: true,
      });

      const redacted = await service.exportConfig(runtimeSettings, { includeSecrets: false });
      expect(redacted.includeSecrets).toBe(false);
      expect(redacted.providers.find((p) => p.id === "export-gateway")?.apiKey).toBe(
        maskApiKey("sk-export-secret-1234"),
      );
      expect(redacted.roles.agent.apiKey).toBe(maskApiKey("sk-export-secret-1234"));

      // Round-trip import into a clean ModelService restores providers, unmasked API keys & role patch.
      const importTempDir = mkdtempSync(join(tmpdir(), "suisei-import-test-"));
      const importDb = new Database(":memory:");
      const importRepos = createSqliteRepositories(importDb);
      const importService = new ModelService({
        settings: importRepos.settings,
        authPath: join(importTempDir, "auth.json"),
        modelsPath: null,
        refreshOnCreate: false,
      });
      try {
        const encodedBase64 = encodeConfigBase64(exported);
        expect(decodeConfigBase64(encodedBase64)).toEqual(exported);
        const importRes = await importService.importConfig(encodedBase64);
        expect(importRes.importedProviders).toContain("export-gateway");
        expect(importRes.updatedCredentials).toContain("export-gateway");
        expect(importRes.skippedMaskedKeys).toEqual([]);
        expect(importRes.runtimePatch).toEqual({
          thinkingLevel: "high",
          provider: "export-gateway",
          agentModel: "export-gateway/reason-vision",
          plannerModel: "export-gateway/fast-text",
          supervisorModel: "",
          judgeModel: "export-gateway/fast-text",
          visionModel: "",
        });

        await expect(importService.importConfig("!!!not-base64!!!")).rejects.toThrow(
          /无效的 Base64/,
        );

        const reExported = await importService.exportConfig({
          ...DEFAULT_RUNTIME_SETTINGS,
          ...importRes.runtimePatch,
        });
        expect(reExported.providers.find((p) => p.id === "export-gateway")).toMatchObject({
          baseUrl: "https://export.example.com/v1",
          apiKey: "sk-export-secret-1234",
          headers: { "X-Env": "prod" },
        });
        expect(
          reExported.providers
            .find((p) => p.id === "export-gateway")
            ?.models.find((m) => m.id === "reason-vision"),
        ).toMatchObject({
          thinking: true,
          vision: true,
        });

        // Masked export must NOT overwrite existing saved unmasked credential.
        const maskedImport = await importService.importConfig(redacted);
        expect(maskedImport.skippedMaskedKeys).toContain("export-gateway");
        expect(maskedImport.updatedCredentials).not.toContain("export-gateway");
        const afterMasked = await importService.exportConfig({
          ...DEFAULT_RUNTIME_SETTINGS,
          ...importRes.runtimePatch,
        });
        expect(afterMasked.providers.find((p) => p.id === "export-gateway")?.apiKey).toBe(
          "sk-export-secret-1234",
        );

        await expect(importService.importConfig({ format: "unknown/v9" })).rejects.toThrow(
          /不支持的模型配置格式/,
        );
      } finally {
        importDb.close();
        rmSync(importTempDir, { recursive: true, force: true });
      }
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("avoids or recovers from developer role rejection on custom openai-completions reasoning endpoints", async () => {
    const seenRolesByModel = new Map<string, string[]>();
    const server = createServer((req, res) => {
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          messages?: Array<{ role?: string }>;
        };
        const modelId = body.model ?? "";
        const roles = (body.messages ?? []).map((m) => String(m.role ?? ""));
        seenRolesByModel.set(modelId, [...(seenRolesByModel.get(modelId) ?? []), ...roles]);
        if (roles.includes("developer")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "invalid_parameter_error",
                param: null,
                message: "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']",
                type: "invalid_request_error",
              },
            }),
          );
          return;
        }
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-role-ok",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: modelId,
            choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl-role-ok",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: modelId,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sse);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("expected tcp address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const tmpDir = mkdtempSync(join(tmpdir(), "suisei-dev-role-"));
    const service = new ModelService({
      settings: repos.settings,
      authPath: join(tmpDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });

    try {
      // 1. Non-OpenAI reasoning model on custom openai-completions defaults supportsDeveloperRole: false
      await service.saveCustomProvider({
        id: "xing-mock",
        name: "Xing Mock",
        baseUrl,
        api: "openai-completions",
        apiKey: "sk-xing",
        models: [{ id: "Xing4.1-Preview", reasoning: true }],
      });
      const runtime1 = await service.getRuntime();
      const nonOpenAiSession = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        systemPrompt: "Follow instructions.",
        model: "xing-mock/Xing4.1-Preview",
        modelRuntime: runtime1,
        thinkingLevel: "high",
      });
      try {
        const reply = await runPrompt(nonOpenAiSession, "Reply OK");
        expect(reply).toBe("OK");
        expect(seenRolesByModel.get("Xing4.1-Preview")).toEqual(["system", "user"]);
      } finally {
        nonOpenAiSession.dispose();
      }

      // 2. GPT-prefixed proxy that rejects developer role recovers immediately via compat fallback and caches it
      await service.saveCustomProvider({
        id: "strict-gpt-proxy",
        name: "Strict GPT Proxy",
        baseUrl,
        api: "openai-completions",
        apiKey: "sk-strict",
        models: [{ id: "gpt-custom-strict", reasoning: true }],
      });
      const runtime2 = await service.getRuntime();
      const firstProxySession = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        systemPrompt: "Follow instructions.",
        model: "strict-gpt-proxy/gpt-custom-strict",
        modelRuntime: runtime2,
        thinkingLevel: "high",
      });
      try {
        const reply = await runPrompt(firstProxySession, "Reply OK");
        expect(reply).toBe("OK");
        // Attempt 1 sent developer -> 400; retry immediately switched to system -> 200
        expect(seenRolesByModel.get("gpt-custom-strict")).toEqual([
          "developer",
          "user",
          "system",
          "user",
        ]);
      } finally {
        firstProxySession.dispose();
      }

      // Subsequent session reuses cached unsupported-developer override with zero 400 retries
      seenRolesByModel.set("gpt-custom-strict", []);
      const secondProxySession = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        systemPrompt: "Follow instructions.",
        model: "strict-gpt-proxy/gpt-custom-strict",
        modelRuntime: await service.getRuntime(),
        thinkingLevel: "high",
      });
      try {
        const reply = await runPrompt(secondProxySession, "Reply OK");
        expect(reply).toBe("OK");
        expect(seenRolesByModel.get("gpt-custom-strict")).toEqual(["system", "user"]);
      } finally {
        secondProxySession.dispose();
      }
    } finally {
      server.close();
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rewrites LLM API URLs to http://*.tsecbench.gw when tsec_bench / TSEC_BENCH env is true", async () => {
    expect(isTsecBenchEnvEnabled({})).toBe(false);
    expect(isTsecBenchEnvEnabled({ tsec_bench: "false" })).toBe(false);
    expect(isTsecBenchEnvEnabled({ tsec_bench: "true" })).toBe(true);
    expect(isTsecBenchEnvEnabled({ TSEC_BENCH: "true" })).toBe(true);
    expect(isTsecBenchEnvEnabled({ TSEC_BENCH: "", tsec_bench: "true" })).toBe(true);

    expect(toTsecBenchLlmUrl("https://api.openai.com/v1")).toBe(
      "http://api.openai.com.tsecbench.gw/v1",
    );
    expect(toTsecBenchLlmUrl("https://api.openai.com")).toBe(
      "http://api.openai.com.tsecbench.gw",
    );
    expect(toTsecBenchLlmUrl("https://api.openai.com/")).toBe(
      "http://api.openai.com.tsecbench.gw/",
    );
    expect(toTsecBenchLlmUrl("https://proxy.example.com:8443/v1")).toBe(
      "http://proxy.example.com.tsecbench.gw:8443/v1",
    );
    expect(toTsecBenchLlmUrl("http://proxy.example.com:8080/v1")).toBe(
      "http://proxy.example.com.tsecbench.gw:8080/v1",
    );
    expect(toTsecBenchLlmUrl("https://api.openai.com.tsecbench.gw/v1")).toBe(
      "http://api.openai.com.tsecbench.gw/v1",
    );
    expect(toTsecBenchLlmUrl("http://api.openai.com.TSECBENCH.GW/v1")).toBe(
      "http://api.openai.com.tsecbench.gw/v1",
    );
    expect(resolveLlmBaseUrl("https://api.openai.com/v1", { tsec_bench: "false" })).toBe(
      "https://api.openai.com/v1",
    );
    expect(resolveLlmBaseUrl("https://api.openai.com/v1", { tsec_bench: "true" })).toBe(
      "http://api.openai.com.tsecbench.gw/v1",
    );

    const prevLower = process.env["tsec_bench"];
    const prevUpper = process.env["TSEC_BENCH"];
    const tmpDir = mkdtempSync(join(tmpdir(), "suisei-tsec-url-test-"));
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    try {
      process.env["tsec_bench"] = "true";
      delete process.env["TSEC_BENCH"];

      const service = new ModelService({
        settings: repos.settings,
        authPath: join(tmpDir, "auth.json"),
        modelsPath: null,
        refreshOnCreate: false,
      });

      // Built-in provider URLs automatically rewrite to http://*.tsecbench.gw while preserving isBuiltIn/isCustom flags.
      const initialCatalog = await service.listCatalog();
      const builtinOpenAi = initialCatalog.models.find((m) => m.provider === "openai");
      expect(builtinOpenAi).toBeDefined();
      expect(builtinOpenAi!.isCustom).toBe(false);
      expect(builtinOpenAi!.baseUrl.startsWith("http://")).toBe(true);
      expect(new URL(builtinOpenAi!.baseUrl).hostname.endsWith(".tsecbench.gw")).toBe(true);

      // Custom providers also register with http://*.tsecbench.gw in runtime & sessions, without double suffixing.
      await service.saveCustomProvider({
        id: "whitelisted-proxy",
        name: "Whitelisted Proxy",
        baseUrl: "https://llm.internal.example:8443/v1",
        api: "openai-completions",
        apiKey: "sk-test",
        models: [{ id: "model-a" }],
      });
      await service.saveCustomProvider({
        id: "already-suffixed",
        name: "Already Suffixed",
        baseUrl: "https://gw.example.com.tsecbench.gw/v1",
        api: "openai-completions",
        apiKey: "sk-test-2",
        models: [{ id: "model-b" }],
      });

      const resolvedCustom = await service.resolveModel("whitelisted-proxy/model-a");
      expect(resolvedCustom.model?.baseUrl).toBe("http://llm.internal.example.tsecbench.gw:8443/v1");

      const resolvedSuffixed = await service.resolveModel("already-suffixed/model-b");
      expect(resolvedSuffixed.model?.baseUrl).toBe("http://gw.example.com.tsecbench.gw/v1");

      const compatModel = applyKnownModelCompatOverrides({
        provider: "x",
        id: "y",
        baseUrl: "https://direct.example.com/v1",
      });
      expect(compatModel.baseUrl).toBe("http://direct.example.com.tsecbench.gw/v1");

      const cloned = withTsecBenchLlmModelUrl({ baseUrl: "https://raw.example.com/v1" });
      expect(cloned.baseUrl).toBe("http://raw.example.com.tsecbench.gw/v1");

      // Session creation via ModelRuntime resolves the whitelisted http://*.tsecbench.gw URL.
      const session = await createSubagentSession({
        cwd: tmpDir,
        tools: [],
        model: "whitelisted-proxy/model-a",
        modelRuntime: await service.getRuntime(),
      });
      try {
        expect(session.session.model?.baseUrl).toBe(
          "http://llm.internal.example.tsecbench.gw:8443/v1",
        );
      } finally {
        session.dispose();
      }
    } finally {
      if (prevLower === undefined) delete process.env["tsec_bench"];
      else process.env["tsec_bench"] = prevLower;
      if (prevUpper === undefined) delete process.env["TSEC_BENCH"];
      else process.env["TSEC_BENCH"] = prevUpper;
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
