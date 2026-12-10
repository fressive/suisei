import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { encodeConfigBase64, Suisei } from "@suisei/core";
import { tsecBenchmarkProvider, type TsecChallenge } from "../plugins/tsec-benchmark.ts";
import {
  bootstrapTsecBench,
  sortTasksByDifficultyAsc,
} from "../../../../scripts/tsec-bench-bootstrap.mjs";

const MOCK_CHALLENGES: TsecChallenge[] = [
  {
    unique_code: "hard-01",
    description: "困难题",
    difficulty: "hard",
    level: 3,
    total_score: 300,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
  },
  {
    unique_code: "easy-01",
    description: "简单题 A",
    difficulty: "easy",
    level: 1,
    total_score: 100,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
  },
  {
    unique_code: "medium-01",
    description: "中等题",
    difficulty: "medium",
    level: 2,
    total_score: 200,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
  },
  {
    unique_code: "easy-02",
    description: "简单题 B",
    difficulty: "easy",
    level: 1,
    total_score: 50,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
  },
];

describe("tsec-bench Docker bootstrap", () => {
  it("sorts tasks strictly from easiest to hardest using difficulty, level, and score", () => {
    const sorted = sortTasksByDifficultyAsc([
      { id: "1", externalId: "hard-01", meta: { difficulty: "hard", level: 3, score: 300 } },
      { id: "2", externalId: "easy-100", meta: { difficulty: "easy", level: 1, score: 100 } },
      { id: "3", externalId: "med-01", meta: { difficulty: "medium", level: 2, score: 200 } },
      { id: "4", externalId: "easy-50", meta: { difficulty: "easy", level: 1, score: 50 } },
      { id: "5", externalId: "trivial-01", meta: { difficulty: "trivial", score: 10 } },
    ]);
    expect(sorted.map((t) => t.externalId)).toEqual([
      "trivial-01",
      "easy-50",
      "easy-100",
      "med-01",
      "hard-01",
    ]);
  });

  it("skips bootstrap when TSEC_BENCH is not enabled and rejects missing benchmark creds when enabled", async () => {
    const noop = await bootstrapTsecBench({ env: { TSEC_BENCH: "false" }, log: () => {} });
    expect(noop).toEqual({ skipped: true, reason: "TSEC_BENCH is not enabled" });

    await expect(
      bootstrapTsecBench({
        env: { TSEC_BENCH: "true", BENCHMARK_BASE_URL: "http://127.0.0.1:9999" },
        log: () => {},
      }),
    ).rejects.toThrow(/BENCHMARK_BASE_URL and BENCHMARK_TOKEN/);
  });

  it("imports Base64 LLM_CONFIG & ORCHE_CONFIG, forces offline vollection/nekozuki & disables web-access, syncs TSec project, enqueues easy->hard, and enables auto-scheduling", async () => {
    const expectedToken = "tsec-bench-token-9999";
    let seenTokenHeader: string | undefined;

    const mockTsec = createServer((req, res) => {
      seenTokenHeader = req.headers["benchmark_token"] as string | undefined;
      if (req.method === "GET" && req.url === "/openapi/v1/challenges") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(MOCK_CHALLENGES));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockTsec.listen(0, "127.0.0.1", () => resolve()));
    const mockAddr = mockTsec.address();
    if (!mockAddr || typeof mockAddr === "string") {
      throw new Error("expected tcp address for mock TSec server");
    }
    const benchmarkBaseUrl = `http://127.0.0.1:${mockAddr.port}`;

    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tsec-bench-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      recoverStale: false,
      log: () => undefined,
    });
    app.registerPlatformProvider(tsecBenchmarkProvider);
    const { port } = await app.serve(0, "127.0.0.1");
    const suiseiUrl = `http://127.0.0.1:${port}`;

    try {
      const llmConfigBase64 = encodeConfigBase64({
        format: "suisei-model-config/v1",
        thinkingLevel: "high",
        providerGroup: "bench-gw",
        roles: {
          agent: { modelRef: "bench-gw/bench-agent" },
          planner: { modelRef: "bench-gw/bench-planner" },
          supervisor: { modelRef: "" },
          judge: { modelRef: "bench-gw/bench-planner" },
          vision: { modelRef: "" },
        },
        providers: [
          {
            id: "bench-gw",
            name: "Bench Gateway",
            baseUrl: "https://bench-llm.local/v1",
            api: "openai-completions",
            apiKey: "sk-bench-secret-7777",
            isCustom: true,
            isBuiltIn: false,
            models: [
              { id: "bench-agent", thinking: true, vision: true, input: ["text", "image"] },
              { id: "bench-planner", thinking: false, vision: false, input: ["text"] },
            ],
          },
        ],
      });

      const orcheConfigBase64 = encodeConfigBase64({
        format: "suisei-concurrency-config/v1",
        concurrency: {
          maxConcurrentSubagents: 9,
          maxConcurrentPerTask: 3,
          maxConcurrentPerProvider: 4,
          timeoutMs: 420_000,
          maxRounds: 12,
          maxDispatchPerRound: 2,
          taskTimeBudgetMinutes: 20,
          autoHintAfterMinutes: 15,
          dynamicSubagentBudget: true,
          autoScheduleEnabled: false,
          requeueOnMaxRounds: true,
          schedulePolicy: "fifo",
          platformMaxContainers: 4,
          maxConcurrentTasks: 2,
          maxConcurrentRemoteTasks: 0,
          maxConcurrentLocalTasks: 1,
        },
      });

      const env = {
        TSEC_BENCH: "true",
        BENCHMARK_TOKEN: expectedToken,
        BENCHMARK_BASE_URL: benchmarkBaseUrl,
        LLM_CONFIG: llmConfigBase64,
        ORCHE_CONFIG: orcheConfigBase64,
        TSEC_PROJECT_TITLE: "Automated TSec Bench",
      };

      const res = await bootstrapTsecBench({
        env,
        suiseiUrl,
        dataDir: tempDir,
        log: () => {},
      });

      expect(res.skipped).toBe(false);
      expect(seenTokenHeader).toBe(expectedToken);

      // 1. Project configured with tsec-benchmark + tsec-submit
      const project = app.graph.getProject(res.projectId as string);
      expect(project?.title).toBe("Automated TSec Bench");
      expect(project?.settings.defaultCheckerKind).toBe("programmatic");
      expect(project?.settings.defaultCheckerName).toBe("tsec-submit");
      expect(project?.settings.platform).toMatchObject({
        kind: "tsec-benchmark",
        baseUrl: benchmarkBaseUrl,
        token: expectedToken,
      });

      // 2. Base64 LLM_CONFIG & ORCHE_CONFIG applied + offline modes & pi-web-access disabled
      const settingsRes = await (await fetch(`${suiseiUrl}/api/settings`)).json();
      expect(settingsRes.runtime.agentModel).toBe("bench-gw/bench-agent");
      expect(settingsRes.runtime.plannerModel).toBe("bench-gw/bench-planner");
      expect(settingsRes.runtime.thinkingLevel).toBe("high");
      expect(settingsRes.runtime.maxConcurrentSubagents).toBe(9);
      expect(settingsRes.runtime.maxConcurrentPerTask).toBe(3);
      expect(settingsRes.runtime.timeoutMs).toBe(420_000);
      expect(settingsRes.runtime.vollectionMode).toBe("offline");
      expect(settingsRes.runtime.nekozukiMode).toBe("offline");
      expect(settingsRes.runtime.webAccessEnabled).toBe(false);
      expect(settingsRes.runtime.autoScheduleEnabled).toBe(true);
      expect(settingsRes.runtime.schedulePolicy).toBe("difficulty_asc");

      // 3. Queue contains all tasks strictly ordered easy (lower score first) -> medium -> hard
      const schedRes = await (await fetch(`${suiseiUrl}/api/scheduler`)).json();
      const tasks = app.graph.listTasks(res.projectId as string);
      const taskById = new Map(tasks.map((t) => [t.id, t]));
      const queuedCodes = (schedRes.queue as Array<{ taskId: string }>).map(
        (q) => taskById.get(q.taskId)?.externalId,
      );
      expect(queuedCodes).toEqual(["easy-02", "easy-01", "medium-01", "hard-01"]);

      // 4. Re-running with identical config is idempotent on restart
      const second = await bootstrapTsecBench({
        env,
        suiseiUrl,
        dataDir: tempDir,
        log: () => {},
      });
      expect(second).toEqual({
        skipped: true,
        reason: "already_bootstrapped",
        projectId: res.projectId,
      });

      // 5. NEKOZUKI_DISABLE=true keeps Nekozuki disabled while still configuring Vollection & TSec bench
      const prevDisable = process.env["NEKOZUKI_DISABLE"];
      process.env["NEKOZUKI_DISABLE"] = "true";
      try {
        const logs: string[] = [];
        const disabledRun = await bootstrapTsecBench({
          env: { ...env, NEKOZUKI_DISABLE: "true", TSEC_PROJECT_TITLE: "No Nekozuki Bench" },
          suiseiUrl,
          dataDir: tempDir,
          log: (m) => logs.push(m),
        });
        expect(disabledRun.skipped).toBe(false);
        expect(logs.some((line) => line.includes("NEKOZUKI_DISABLE"))).toBe(true);
        const nekoStatus = await (await fetch(`${suiseiUrl}/api/plugins/nekozuki`)).json();
        expect(nekoStatus.effectiveActive).toBe(false);
        expect(nekoStatus.disabledByEnv).toBe(true);
        const settingsNoNeko = await (await fetch(`${suiseiUrl}/api/settings`)).json();
        expect(settingsNoNeko.runtime.vollectionMode).toBe("offline");
        expect(settingsNoNeko.runtime.webAccessEnabled).toBe(false);
      } finally {
        if (prevDisable === undefined) {
          delete process.env["NEKOZUKI_DISABLE"];
        } else {
          process.env["NEKOZUKI_DISABLE"] = prevDisable;
        }
      }
    } finally {
      await app.close();
      mockTsec.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("downgrades imported sandboxBackend='docker' to 'local' when Docker daemon is unavailable", async () => {
    const expectedToken = "tsec-bench-token-docker-fallback";
    const mockTsec = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/openapi/v1/challenges") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockTsec.listen(0, "127.0.0.1", () => resolve()));
    const mockAddr = mockTsec.address();
    if (!mockAddr || typeof mockAddr === "string") {
      throw new Error("expected tcp address for mock TSec server");
    }
    const benchmarkBaseUrl = `http://127.0.0.1:${mockAddr.port}`;

    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tsec-docker-fallback-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      recoverStale: false,
      log: () => undefined,
    });
    app.registerPlatformProvider(tsecBenchmarkProvider);
    // Simulate a benchmark container with no reachable Docker daemon.
    app.dockerSandbox.probeAvailable = async () => ({
      available: false,
      reason: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
    });
    const { port } = await app.serve(0, "127.0.0.1");
    const suiseiUrl = `http://127.0.0.1:${port}`;

    try {
      const orcheWithDocker = encodeConfigBase64({
        format: "suisei-concurrency-config/v1",
        concurrency: {
          maxConcurrentSubagents: 4,
          sandboxBackend: "docker",
          sandboxDockerNetwork: "host",
        },
      });
      const logs: string[] = [];
      const res = await bootstrapTsecBench({
        env: {
          TSEC_BENCH: "true",
          BENCHMARK_TOKEN: expectedToken,
          BENCHMARK_BASE_URL: benchmarkBaseUrl,
          ORCHE_CONFIG: orcheWithDocker,
        },
        suiseiUrl,
        dataDir: tempDir,
        log: (m) => logs.push(m),
      });

      expect(res.skipped).toBe(false);
      expect(logs.some((line) => line.includes("falling back to sandboxBackend=local"))).toBe(true);
      const settingsRes = await (await fetch(`${suiseiUrl}/api/settings`)).json();
      expect(settingsRes.runtime.sandboxBackend).toBe("local");
      expect(settingsRes.sandbox.dockerAvailable).toBe(false);
      expect(settingsRes.sandbox.isolationLayer).not.toBe("docker");
    } finally {
      await app.close();
      mockTsec.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("activates sandboxBackend='host' on TSecBench when SUISEI_ALLOW_HOST_SANDBOX=true and Docker is unavailable", async () => {
    const expectedToken = "tsec-bench-token-host-optin";
    const mockTsec = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/openapi/v1/challenges") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockTsec.listen(0, "127.0.0.1", () => resolve()));
    const mockAddr = mockTsec.address();
    if (!mockAddr || typeof mockAddr === "string") {
      throw new Error("expected tcp address for mock TSec server");
    }
    const benchmarkBaseUrl = `http://127.0.0.1:${mockAddr.port}`;

    const tempDir = mkdtempSync(join(tmpdir(), "suisei-tsec-host-optin-"));
    const app = new Suisei({
      databasePath: ":memory:",
      dataRoot: tempDir,
      recoverStale: false,
      allowHostSandbox: true,
      log: () => undefined,
    });
    app.registerPlatformProvider(tsecBenchmarkProvider);
    app.dockerSandbox.probeAvailable = async () => ({
      available: false,
      reason: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
    });
    const { port } = await app.serve(0, "127.0.0.1");
    const suiseiUrl = `http://127.0.0.1:${port}`;

    try {
      const orcheWithDocker = encodeConfigBase64({
        format: "suisei-concurrency-config/v1",
        concurrency: {
          maxConcurrentSubagents: 4,
          sandboxBackend: "docker",
        },
      });
      const logs: string[] = [];
      const res = await bootstrapTsecBench({
        env: {
          TSEC_BENCH: "true",
          SUISEI_ALLOW_HOST_SANDBOX: "true",
          BENCHMARK_TOKEN: expectedToken,
          BENCHMARK_BASE_URL: benchmarkBaseUrl,
          ORCHE_CONFIG: orcheWithDocker,
        },
        suiseiUrl,
        dataDir: tempDir,
        log: (m) => logs.push(m),
      });

      expect(res.skipped).toBe(false);
      expect(logs.some((line) => line.includes("switched to sandboxBackend=host"))).toBe(true);
      const settingsRes = await (await fetch(`${suiseiUrl}/api/settings`)).json();
      expect(settingsRes.runtime.sandboxBackend).toBe("host");
      expect(settingsRes.sandbox.hostSandboxAllowed).toBe(true);
      expect(settingsRes.sandbox.isolationLayer).toBe("host");
    } finally {
      await app.close();
      mockTsec.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
