import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { encodeConfigBase64 } from "../settings.ts";
import { loadGlobalConfigPayloadFromEnv } from "../global-config.ts";
import { Suisei } from "../suisei.ts";

const execFileAsync = promisify(execFile);

describe("SUISEI_CONFIG & unified global config export/import", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function makeApp(suffix: string): {
    app: Suisei;
    root: string;
    webAccessPath: string;
  } {
    const root = mkdtempSync(join(tmpdir(), `suisei-global-cfg-${suffix}-`));
    const webAccessPath = join(root, "web-search.json");
    const app = new Suisei({
      databasePath: join(root, "suisei.db"),
      dataRoot: root,
      webAccessConfigPath: webAccessPath,
      recoverStale: false,
      log: () => undefined,
    });
    cleanups.push(async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    });
    return { app, root, webAccessPath };
  }

  it("loads SUISEI_CONFIG from inline JSON, Base64, file path, and @path cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-env-cfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    expect(loadGlobalConfigPayloadFromEnv(undefined)).toBeUndefined();
    expect(loadGlobalConfigPayloadFromEnv("   ")).toBeUndefined();

    const jsonText = JSON.stringify({ factDedupEnabled: false });
    expect(loadGlobalConfigPayloadFromEnv(jsonText)).toBe(jsonText);

    const b64 = encodeConfigBase64({ factDedupEnabled: false });
    expect(loadGlobalConfigPayloadFromEnv(b64)).toBe(b64);

    const filePath = join(dir, "global.json");
    writeFileSync(filePath, jsonText, "utf8");
    expect(loadGlobalConfigPayloadFromEnv(filePath)).toBe(jsonText);
    expect(loadGlobalConfigPayloadFromEnv(`@${filePath}`)).toBe(jsonText);

    expect(() => loadGlobalConfigPayloadFromEnv(join(dir, "missing.json"))).toThrow(
      /SUISEI_CONFIG 指定的配置文件不存在/,
    );
    expect(() => loadGlobalConfigPayloadFromEnv(`@${join(dir, "missing.json")}`)).toThrow(
      /SUISEI_CONFIG 指定的配置文件不存在/,
    );
  });

  it("exports and imports ALL global settings (LLM providers/keys/roles, scheduling/cost, plugins, and webAccess)", async () => {
    const { app: source } = makeApp("src");
    await source.models.saveCustomProvider({
      id: "customgw",
      name: "Custom Gateway",
      baseUrl: "http://127.0.0.1:9999/v1",
      api: "openai-completions",
      authHeader: true,
      apiKey: "sk-custom-secret-987654",
      models: [
        {
          id: "reason-pro",
          name: "Reason Pro",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 256_000,
          maxTokens: 32_000,
        },
      ],
    });
    source.updateRuntimeSettings({
      agentModel: "customgw/reason-pro",
      plannerModel: "customgw/reason-pro",
      supervisorModel: "customgw/reason-pro",
      judgeModel: "customgw/reason-pro",
      visionModel: "customgw/reason-pro",
      provider: "customgw",
      thinkingLevel: "high",
      maxConcurrentSubagents: 16,
      maxConcurrentPerTask: 4,
      maxConcurrentPerProvider: 12,
      timeoutMs: 1_080_000,
      maxSubagents: 24,
      maxDispatchPerRound: 4,
      taskTimeBudgetMinutes: 45,
      taskCostBudgetUsd: 3.5,
      taskTokenBudgetM: 12,
      possibilitySelectionMode: "programmatic_cost",
      dynamicSubagentBudget: false,
      autoScheduleEnabled: false,
      requeueOnMaxSubagents: true,
      schedulePolicy: "difficulty_asc",
      platformMaxContainers: 4,
      maxConcurrentTasks: 3,
      maxConcurrentRemoteTasks: 2,
      maxConcurrentLocalTasks: 2,
      autoHintAfterMinutes: 15,
      autoHintAfterRounds: 3,
      autoHintAfterTokensM: 10,
      factDedupEnabled: false,
      factSummaryEnabled: false,
      webAccessEnabled: false,
      vollectionEnabled: false,
      vollectionBaseUrl: "http://127.0.0.1:8090",
      vollectionMode: "online",
      nekozukiEnabled: false,
      nekozukiBaseUrl: "http://127.0.0.1:8000",
      nekozukiMode: "offline",
    });
    await source.importGlobalConfig({
      webAccess: {
        provider: "tavily",
        searxngBaseUrl: "http://127.0.0.1:8888",
        trustEnvProxy: true,
        allowRemoteHostedProviders: true,
        apiKeys: {
          tavilyApiKey: "tvly-secret-123456",
        },
        extraConfig: {
          customTimeoutSec: 25,
        },
      },
    });

    const exported = await source.exportGlobalConfig({ includeSecrets: true });
    expect(exported.format).toBe("suisei-config/v1");
    expect(exported.models.providers.some((p) => p.id === "customgw")).toBe(true);
    expect(exported.concurrency.possibilitySelectionMode).toBe("programmatic_cost");
    expect(exported.runtime.factDedupEnabled).toBe(false);
    expect(exported.runtime.factSummaryEnabled).toBe(false);
    expect(exported.runtime.vollectionEnabled).toBe(false);
    expect(exported.runtime.vollectionBaseUrl).toBe("http://127.0.0.1:8090");
    expect(exported.runtime.nekozukiEnabled).toBe(false);
    expect(exported.webAccess.apiKeys?.["tavilyApiKey"]).toBe("tvly-secret-123456");

    // Import Base64-encoded global config bundle into a brand-new instance.
    const { app: dest, webAccessPath: destWebAccessPath } = makeApp("dest");
    const b64Payload = encodeConfigBase64(exported);
    const res = await dest.importGlobalConfig(b64Payload);

    expect(res.formatDetected).toBe("suisei-config/v1");
    expect(res.importedProviders).toContain("customgw");
    expect(res.updatedCredentials).toContain("customgw");
    expect(res.webAccessUpdated).toBe(true);

    const destRuntime = dest.getRuntimeSettings();
    expect(destRuntime.agentModel).toBe("customgw/reason-pro");
    expect(destRuntime.thinkingLevel).toBe("high");
    expect(destRuntime.possibilitySelectionMode).toBe("programmatic_cost");
    expect(destRuntime.maxSubagents).toBe(24);
    expect(destRuntime.hardTokenBudgetM).toBe(12);
    expect(destRuntime.factDedupEnabled).toBe(false);
    expect(destRuntime.factSummaryEnabled).toBe(false);
    expect(destRuntime.webAccessEnabled).toBe(false);
    expect(destRuntime.vollectionEnabled).toBe(false);
    expect(destRuntime.vollectionBaseUrl).toBe("http://127.0.0.1:8090");
    expect(destRuntime.nekozukiEnabled).toBe(false);
    expect(destRuntime.nekozukiMode).toBe("offline");
    expect(dest.vollection.isEffectiveActive()).toBe(false);
    expect(dest.nekozuki.isEffectiveActive()).toBe(false);

    const destWebJson = JSON.parse(readFileSync(destWebAccessPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(destWebJson["provider"]).toBe("tavily");
    expect(destWebJson["tavilyApiKey"]).toBe("tvly-secret-123456");
    expect(destWebJson["customTimeoutSec"]).toBe(25);
    expect((destWebJson["ssrf"] as Record<string, unknown>)["trustEnvProxy"]).toBe(true);

    const catalog = await dest.models.listCatalog();
    const customProvider = catalog.providers.find((p) => p.id === "customgw");
    expect(customProvider?.hasSavedKey).toBe(true);
    expect(catalog.models.some((m) => m.provider === "customgw" && m.id === "reason-pro")).toBe(true);
  });

  it("supports standalone model/concurrency exports, nested base64 sections, flat runtime keys, and HTTP API /api/settings/export|import", async () => {
    const { app } = makeApp("api");
    const { port } = await app.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Nested Base64 concurrency export + flat runtime overrides.
    const modelB64 = encodeConfigBase64({
      format: "suisei-model-config/v1",
      thinkingLevel: "medium",
      roles: { agent: "openai/gpt-4o" },
      providers: [],
    });
    const concB64 = encodeConfigBase64({
      format: "suisei-concurrency-config/v1",
      concurrency: { maxSubagents: 18, taskTimeBudgetMinutes: 30 },
    });

    const importRes = await fetch(`${baseUrl}/api/settings/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: modelB64,
        concurrency: concB64,
        factDedupEnabled: false,
        factSummaryEnabled: false,
        vollectionMode: "offline",
      }),
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as {
      runtime: {
        agentModel: string;
        maxSubagents: number;
        factDedupEnabled: boolean;
        factSummaryEnabled: boolean;
        vollectionMode: string;
      };
    };
    expect(importBody.runtime.agentModel).toBe("openai/gpt-4o");
    expect(importBody.runtime.maxSubagents).toBe(18);
    expect(importBody.runtime.factDedupEnabled).toBe(false);
    expect(importBody.runtime.factSummaryEnabled).toBe(false);
    expect(importBody.runtime.vollectionMode).toBe("offline");

    const exportJsonRes = await fetch(`${baseUrl}/api/settings/export?format=json&includeSecrets=0`);
    expect(exportJsonRes.status).toBe(200);
    const exportedJson = (await exportJsonRes.json()) as {
      format: string;
      includeSecrets: boolean;
      models: { thinkingLevel: string };
      concurrency: { maxSubagents: number };
      runtime: { vollectionMode: string };
    };
    expect(exportedJson.format).toBe("suisei-config/v1");
    expect(exportedJson.includeSecrets).toBe(false);
    expect(exportedJson.models.thinkingLevel).toBe("medium");
    expect(exportedJson.concurrency.maxSubagents).toBe(18);
    expect(exportedJson.runtime.vollectionMode).toBe("offline");
  });

  it("applies SUISEI_CONFIG automatically on CLI startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "suisei-cli-env-cfg-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const cfgPath = join(root, "startup-config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        models: {
          thinkingLevel: "high",
          roles: {
            agent: "gw/fast-model",
            planner: "gw/fast-model",
          },
          providers: [
            {
              id: "gw",
              name: "Startup GW",
              baseUrl: "http://127.0.0.1:9001/v1",
              api: "openai-completions",
              apiKey: "sk-cli-startup-123",
              isCustom: true,
              models: [{ id: "fast-model", name: "Fast Model", reasoning: true }],
            },
          ],
        },
        concurrency: {
          possibilitySelectionMode: "programmatic_cost",
          maxSubagents: 22,
          taskTokenBudgetM: 14,
        },
        runtime: {
          factDedupEnabled: false,
      factSummaryEnabled: false,
          vollectionBaseUrl: "http://127.0.0.1:8090",
        },
        webAccess: {
          webAccessEnabled: false,
          proxy: "http://127.0.0.1:7890",
        },
      }),
      "utf8",
    );

    const cliBin = resolve(process.cwd(), "../cli/src/bin.ts");
    const dbPath = join(root, "suisei.db");
    const { stderr } = await execFileAsync(process.execPath, [cliBin, "project", "list"], {
      env: {
        ...process.env,
        SUISEI_HOME: root,
        SUISEI_DB: dbPath,
        SUISEI_CONFIG: cfgPath,
        PI_CODING_AGENT_DIR: join(root, "pi-agent"),
      },
    });
    expect(stderr).toContain("已从 SUISEI_CONFIG 导入全局配置");

    // Re-open via Suisei instance to confirm everything persisted into SQLite, credentials, and web-search.json.
    const webAccessPath = join(root, "pi-agent", "web-search.json");
    const verifyApp = new Suisei({
      databasePath: dbPath,
      dataRoot: root,
      webAccessConfigPath: webAccessPath,
      recoverStale: false,
      log: () => undefined,
    });
    cleanups.push(() => verifyApp.close());

    const rt = verifyApp.getRuntimeSettings();
    expect(rt.agentModel).toBe("gw/fast-model");
    expect(rt.thinkingLevel).toBe("high");
    expect(rt.possibilitySelectionMode).toBe("programmatic_cost");
    expect(rt.maxSubagents).toBe(22);
    expect(rt.hardTokenBudgetM).toBe(14);
    expect(rt.factDedupEnabled).toBe(false);
    expect(rt.webAccessEnabled).toBe(false);
    expect(rt.vollectionBaseUrl).toBe("http://127.0.0.1:8090");

    const catalog = await verifyApp.models.listCatalog();
    expect(catalog.providers.find((p) => p.id === "gw")?.hasSavedKey).toBe(true);
    expect(catalog.models.some((m) => m.provider === "gw" && m.id === "fast-model")).toBe(true);
    const webJson = JSON.parse(readFileSync(webAccessPath, "utf8")) as Record<string, unknown>;
    expect(webJson["proxy"]).toBe("http://127.0.0.1:7890");
  });

  it("toggles vollection and nekozuki enabled state via plugin API and runtime settings", async () => {
    const { app } = makeApp("toggle-intel");
    const { port } = await app.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Configure online URLs so both plugins become effectiveActive=true by default.
    const volEnableRes = await fetch(`${baseUrl}/api/plugins/vollection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "http://127.0.0.1:8090", mode: "online" }),
    });
    expect(volEnableRes.status).toBe(200);
    const volOn = (await volEnableRes.json()) as { enabled: boolean; effectiveActive: boolean };
    expect(volOn.enabled).toBe(true);
    expect(volOn.effectiveActive).toBe(true);

    const nekoEnableRes = await fetch(`${baseUrl}/api/plugins/nekozuki`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "http://127.0.0.1:8000", mode: "online" }),
    });
    expect(nekoEnableRes.status).toBe(200);
    const nekoOn = (await nekoEnableRes.json()) as { enabled: boolean; effectiveActive: boolean };
    expect(nekoOn.enabled).toBe(true);
    expect(nekoOn.effectiveActive).toBe(true);

    // Disable both via PUT /api/plugins/* -> effectiveActive becomes false while preserving baseUrl/mode.
    const volDisableRes = await fetch(`${baseUrl}/api/plugins/vollection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(volDisableRes.status).toBe(200);
    const volOff = (await volDisableRes.json()) as {
      enabled: boolean;
      effectiveActive: boolean;
      baseUrl: string;
    };
    expect(volOff.enabled).toBe(false);
    expect(volOff.effectiveActive).toBe(false);
    expect(volOff.baseUrl).toBe("http://127.0.0.1:8090");

    const nekoDisableRes = await fetch(`${baseUrl}/api/plugins/nekozuki`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(nekoDisableRes.status).toBe(200);
    const nekoOff = (await nekoDisableRes.json()) as {
      enabled: boolean;
      effectiveActive: boolean;
      baseUrl: string;
    };
    expect(nekoOff.enabled).toBe(false);
    expect(nekoOff.effectiveActive).toBe(false);
    expect(nekoOff.baseUrl).toBe("http://127.0.0.1:8000");

    expect(app.plugins.intel?.get("vollection")?.isActive()).toBe(false);
    expect(app.plugins.intel?.get("nekozuki")?.isActive()).toBe(false);
    expect(
      app.plugins.intel?.get("vollection")?.createAgentTool?.({
        taskId: "t1",
        workspace: "/tmp",
      }),
    ).toBeUndefined();
    expect(
      app.plugins.intel?.get("nekozuki")?.createAgentTool?.({
        taskId: "t1",
        workspace: "/tmp",
      }),
    ).toBeUndefined();

    // Re-enable via PATCH /api/settings -> active immediately.
    const reEnableRes = await fetch(`${baseUrl}/api/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ vollectionEnabled: true, nekozukiEnabled: true }),
    });
    expect(reEnableRes.status).toBe(200);
    expect(app.plugins.intel?.get("vollection")?.isActive()).toBe(true);
    expect(app.plugins.intel?.get("nekozuki")?.isActive()).toBe(true);
  });

  it("exports compact 6-section .env configuration, imports via HTTP APIs, and loads split env vars on CLI startup", async () => {
    const { app: source } = makeApp("dotenv-src");
    await source.models.saveCustomProvider({
      id: "compactgw",
      name: "Compact GW",
      baseUrl: "http://127.0.0.1:9911/v1",
      api: "anthropic-messages",
      apiKey: "sk-compact-secret-xyz",
      models: [
        {
          id: "flash-pro",
          name: "Flash Pro",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 1_000_000,
          maxTokens: 64_000,
        },
      ],
    });
    source.updateRuntimeSettings({
      agentModel: "compactgw/flash-pro",
      plannerModel: "compactgw/flash-pro",
      supervisorModel: "compactgw/flash-pro",
      judgeModel: "compactgw/flash-pro",
      visionModel: "compactgw/flash-pro",
      provider: "compactgw",
      thinkingLevel: "high",
      possibilitySelectionMode: "programmatic_cost",
      taskTimeBudgetMinutes: 18,
      taskCostBudgetUsd: 1.5,
      taskTokenBudgetM: 25,
      factDedupEnabled: false,
      factSummaryEnabled: false,
      dynamicSubagentBudget: true,
      autoHintAfterMinutes: 12,
      autoHintAfterRounds: 4,
      autoHintAfterTokensM: 8,
      maxConcurrentSubagents: 20,
      maxConcurrentPerTask: 6,
      maxConcurrentPerProvider: 12,
      timeoutMs: 600_000,
      maxSubagents: 28,
      maxDispatchPerRound: 5,
      autoScheduleEnabled: false,
      requeueOnMaxSubagents: true,
      schedulePolicy: "difficulty_asc",
      platformMaxContainers: 4,
      maxConcurrentTasks: 3,
      maxConcurrentRemoteTasks: 2,
      maxConcurrentLocalTasks: 2,
      webAccessEnabled: false,
      vollectionEnabled: true,
      vollectionBaseUrl: "http://127.0.0.1:8090",
      vollectionMode: "offline",
      nekozukiEnabled: false,
      nekozukiBaseUrl: "http://127.0.0.1:8000",
      nekozukiMode: "offline",
    });
    await source.importGlobalConfig({
      webAccess: {
        provider: "exa",
        proxy: "http://127.0.0.1:7891",
        allowRemoteHostedProviders: true,
        apiKeys: { exaApiKey: "exa-secret-key-999" },
      },
    });

    const fullB64Len = encodeConfigBase64(await source.exportGlobalConfig({ includeSecrets: true })).length;
    const dotenvExport = await source.exportConfigDotenv({ includeSecrets: true });
    expect(dotenvExport.entries.map((e) => e.section)).toEqual([
      "models",
      "budget",
      "scheduler",
      "web-access",
      "vollection",
      "nekozuki",
    ]);
    // Every individual split env variable must be substantially shorter than monolithic SUISEI_CONFIG.
    for (const entry of dotenvExport.entries) {
      expect(entry.length).toBeGreaterThan(0);
      expect(entry.length).toBeLessThan(fullB64Len * 0.5);
    }

    // 1. Round-trip via .env HTTP endpoints into a separate app instance.
    const { app: dest, webAccessPath: destWebPath } = makeApp("dotenv-dest");
    const { port } = await dest.serve(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Single-section import via POST /api/settings/sections/:section/import with VAR=... line
    const budgetEntry = dotenvExport.entries.find((e) => e.section === "budget")!;
    const budgetImportRes = await fetch(`${baseUrl}/api/settings/sections/budget/import`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: `${budgetEntry.envVar}=${budgetEntry.value}\n`,
    });
    expect(budgetImportRes.status).toBe(200);
    expect(dest.getRuntimeSettings().softTimeBudgetMinutes).toBe(18);
    expect(dest.getRuntimeSettings().hardCostBudgetUsd).toBe(1.5);
    expect(dest.getRuntimeSettings().hardTokenBudgetM).toBe(25);
    expect(dest.getRuntimeSettings().factDedupEnabled).toBe(false);
    expect(dest.getRuntimeSettings().factSummaryEnabled).toBe(false);

    // Full .env import via POST /api/settings/import
    const envImportRes = await fetch(`${baseUrl}/api/settings/import`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: dotenvExport.env,
    });
    expect(envImportRes.status).toBe(200);
    const envImportBody = (await envImportRes.json()) as {
      formatDetected: string;
      importedSections?: string[];
      importedProviders: string[];
      webAccessUpdated: boolean;
      runtime: {
        agentModel: string;
        taskTimeBudgetMinutes: number;
        maxConcurrentTasks: number;
        webAccessEnabled: boolean;
        vollectionMode: string;
        nekozukiEnabled: boolean;
      };
    };
    expect(envImportBody.formatDetected).toBe("suisei-dotenv/v1");
    expect(envImportBody.importedSections).toEqual([
      "models",
      "budget",
      "scheduler",
      "web-access",
      "vollection",
      "nekozuki",
    ]);
    expect(envImportBody.importedProviders).toContain("compactgw");
    expect(envImportBody.webAccessUpdated).toBe(true);
    expect(envImportBody.runtime.agentModel).toBe("compactgw/flash-pro");
    expect(envImportBody.runtime.softTimeBudgetMinutes).toBe(18);
    expect(envImportBody.runtime.hardCostBudgetUsd).toBe(1.5);
    expect(envImportBody.runtime.hardTokenBudgetM).toBe(25);
    expect(envImportBody.runtime.maxConcurrentTasks).toBe(3);
    expect(envImportBody.runtime.webAccessEnabled).toBe(false);
    expect(envImportBody.runtime.vollectionMode).toBe("offline");
    expect(envImportBody.runtime.nekozukiEnabled).toBe(false);

    // Verify GET /api/settings/export?format=env and GET /api/settings/sections/:section/export
    const apiDotenvRes = await fetch(`${baseUrl}/api/settings/export?format=env&sections=budget,vollection`);
    expect(apiDotenvRes.status).toBe(200);
    const apiDotenvJson = (await apiDotenvRes.json()) as {
      encoding: string;
      entries: Array<{ section: string; envVar: string; value: string }>;
    };
    expect(apiDotenvJson.encoding).toBe("env");
    expect(apiDotenvJson.entries.map((e) => e.section)).toEqual(["budget", "vollection"]);

    for (const sec of ["models", "budget", "scheduler", "web-access", "vollection", "nekozuki"]) {
      const secRes = await fetch(`${baseUrl}/api/settings/sections/${sec}/export?format=env`);
      expect(secRes.status).toBe(200);
      const secJson = (await secRes.json()) as { section: string; envVar: string; env: string };
      expect(secJson.section).toBe(sec);
      expect(secJson.env.startsWith(`${secJson.envVar}=`)).toBe(true);
    }

    const webJson = JSON.parse(readFileSync(destWebPath, "utf8")) as Record<string, unknown>;
    expect(webJson["provider"]).toBe("exa");
    expect(webJson["exaApiKey"]).toBe("exa-secret-key-999");

    // 2. CLI startup loading split SUISEI_*_CONFIG env vars (plus SUISEI_CONFIG precedence).
    const cliRoot = mkdtempSync(join(tmpdir(), "suisei-cli-split-env-"));
    cleanups.push(() => rmSync(cliRoot, { recursive: true, force: true }));
    const cliDbPath = join(cliRoot, "suisei.db");
    const splitEnvVars: Record<string, string> = {};
    for (const entry of dotenvExport.entries) {
      splitEnvVars[entry.envVar] = entry.value;
    }

    const cliBin = resolve(process.cwd(), "../cli/src/bin.ts");
    const { stderr } = await execFileAsync(process.execPath, [cliBin, "project", "list"], {
      env: {
        ...process.env,
        SUISEI_HOME: cliRoot,
        SUISEI_DB: cliDbPath,
        PI_CODING_AGENT_DIR: join(cliRoot, "pi-agent"),
        // Verify split SUISEI_BUDGET_CONFIG (taskTimeBudgetMinutes=18) overrides SUISEI_CONFIG fallback (99).
        SUISEI_CONFIG: JSON.stringify({ taskTimeBudgetMinutes: 99, factDedupEnabled: true }),
        ...splitEnvVars,
      },
    });
    expect(stderr).toContain("已从 SUISEI_CONFIG 导入全局配置");
    expect(stderr).toContain("已从环境变量导入分段配置 (models, budget, scheduler, web-access, vollection, nekozuki");

    const cliVerifyApp = new Suisei({
      databasePath: cliDbPath,
      dataRoot: cliRoot,
      webAccessConfigPath: join(cliRoot, "pi-agent", "web-search.json"),
      recoverStale: false,
      log: () => undefined,
    });
    cleanups.push(() => cliVerifyApp.close());

    const rt = cliVerifyApp.getRuntimeSettings();
    expect(rt.agentModel).toBe("compactgw/flash-pro");
    expect(rt.softTimeBudgetMinutes).toBe(18);
    expect(rt.hardCostBudgetUsd).toBe(1.5);
    expect(rt.hardTokenBudgetM).toBe(25);
    expect(rt.factDedupEnabled).toBe(false);
    expect(rt.maxConcurrentTasks).toBe(3);
    expect(rt.vollectionBaseUrl).toBe("http://127.0.0.1:8090");
    expect(rt.nekozukiEnabled).toBe(false);
    const cliWebJson = JSON.parse(
      readFileSync(join(cliRoot, "pi-agent", "web-search.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(cliWebJson["proxy"]).toBe("http://127.0.0.1:7891");
  });
});
