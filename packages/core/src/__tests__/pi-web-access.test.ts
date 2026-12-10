import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSubagentSession, resolvePiWebAccessExtensionPath } from "../agent/pi-runtime.ts";
import { Suisei } from "../suisei.ts";

describe("pi-web-access extension integration", () => {
  it("resolves the bundled pi-web-access extension and registers web tools on DiscoverAgent sessions only", async () => {
    const extPath = resolvePiWebAccessExtensionPath();
    expect(extPath).toBeTruthy();

    const tempDir = mkdtempSync(join(tmpdir(), "suisei-web-access-"));
    try {
      const subagentHandle = await createSubagentSession({
        cwd: tempDir,
        enableWebAccess: true,
        sandbox: {
          dataRoot: tempDir,
          taskRoot: tempDir,
          sharedArtifactsDir: join(tempDir, "artifacts"),
        },
      });
      try {
        const activeTools = subagentHandle.session.getActiveToolNames();
        expect(activeTools).toContain("web_search");
        expect(activeTools).toContain("fetch_content");
        expect(activeTools).toContain("get_search_content");
        expect(activeTools).toContain("bash");
        expect(activeTools).toContain("read");
        expect(subagentHandle.session.systemPrompt).not.toContain("Pi documentation");
        expect(subagentHandle.session.systemPrompt).not.toContain(
          "coding assistant running inside pi",
        );
      } finally {
        subagentHandle.dispose();
      }

      // Structured JSON sessions (`tools: []`, e.g. Planner / Supervisor / Judge / Summarizer)
      // must stay strictly tool-free even if `enableWebAccess` is passed, and omit Pi SDK docs/cwd.
      const plannerHandle = await createSubagentSession({
        cwd: tempDir,
        systemPrompt: "FIXED_PLANNER_PROMPT",
        tools: [],
        enableWebAccess: true,
      });
      try {
        expect(plannerHandle.session.getActiveToolNames()).toEqual([]);
        expect(plannerHandle.session.systemPrompt).toContain("FIXED_PLANNER_PROMPT");
        expect(plannerHandle.session.systemPrompt).not.toContain("Pi documentation");
        expect(plannerHandle.session.systemPrompt).not.toContain(
          "coding assistant running inside pi",
        );
      } finally {
        plannerHandle.dispose();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("manages web-search.json and runtime webAccessEnabled via /api/settings/web-access with secret masking", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-web-access-api-"));
    const cfgPath = join(tempDir, "web-search.json");
    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: join(tempDir, "data"),
      webAccessConfigPath: cfgPath,
      log: () => undefined,
    });
    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      const initRes = await fetch(`${base}/api/settings/web-access`);
      expect(initRes.status).toBe(200);
      const initView = (await initRes.json()) as {
        configPath: string;
        exists: boolean;
        webAccessEnabled: boolean;
      };
      expect(initView.configPath).toBe(cfgPath);
      expect(initView.exists).toBe(false);
      expect(initView.webAccessEnabled).toBe(true);

      const put1 = await fetch(`${base}/api/settings/web-access`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webAccessEnabled: false,
          provider: "tavily",
          searxngBaseUrl: "http://127.0.0.1:8888",
          proxy: "http://127.0.0.1:7890",
          allowHttpBaseUrls: true,
          trustEnvProxy: true,
          allowRemoteHostedProviders: true,
          apiKeys: {
            tavilyApiKey: "tvly-secret-123456",
            exaApiKey: "exa-secret-987654",
          },
          extraConfig: {
            searchRouting: { providers: ["searxng", "tavily"] },
            fetchRouting: { providers: ["http", "exa", "jina"] },
            ssrf: { allowRanges: ["10.0.0.0/8"] },
          },
        }),
      });
      expect(put1.status).toBe(200);
      const view1 = (await put1.json()) as {
        exists: boolean;
        webAccessEnabled: boolean;
        provider: string;
        searxngBaseUrl: string;
        allowHttpBaseUrls: boolean;
        trustEnvProxy: boolean;
        allowRemoteHostedProviders: boolean;
        apiKeys: Array<{ key: string; hasSavedKey: boolean; maskedKey?: string }>;
        extraConfig: Record<string, unknown>;
      };
      expect(view1.exists).toBe(true);
      expect(view1.webAccessEnabled).toBe(false);
      expect(app.getRuntimeSettings().webAccessEnabled).toBe(false);
      expect(view1.provider).toBe("tavily");
      expect(view1.searxngBaseUrl).toBe("http://127.0.0.1:8888");
      expect(view1.allowHttpBaseUrls).toBe(true);
      expect(view1.trustEnvProxy).toBe(true);
      expect(view1.allowRemoteHostedProviders).toBe(true);
      expect((view1.extraConfig["fetchRouting"] as Record<string, unknown>)?.["providers"]).toEqual([
        "http",
        "exa",
        "jina",
      ]);
      const tavilyStatus = view1.apiKeys.find((k) => k.key === "tavilyApiKey");
      expect(tavilyStatus?.hasSavedKey).toBe(true);
      expect(tavilyStatus?.maskedKey).toBe("tvly••••3456");

      const put2 = await fetch(`${base}/api/settings/web-access`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webAccessEnabled: true,
          apiKeys: { exaApiKey: "" },
          clearApiKeys: ["tavilyApiKey"],
        }),
      });
      expect(put2.status).toBe(200);
      const rawDisk = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
      expect(rawDisk["tavilyApiKey"]).toBeUndefined();
      expect(rawDisk["exaApiKey"]).toBe("exa-secret-987654");
      expect((rawDisk["ssrf"] as Record<string, unknown>)?.["trustEnvProxy"]).toBe(true);
      expect((rawDisk["ssrf"] as Record<string, unknown>)?.["allowRanges"]).toEqual(["10.0.0.0/8"]);
      expect((rawDisk["fetchRouting"] as Record<string, unknown>)?.["allowRemoteHostedProviders"]).toBe(
        true,
      );
      expect((rawDisk["fetchRouting"] as Record<string, unknown>)?.["providers"]).toEqual([
        "http",
        "exa",
        "jina",
      ]);
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
