import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockerSandboxManager,
  buildDockerExecShellCommand,
  dockerSandboxContainerName,
  listCallbackCandidates,
  parseCallbackHostList,
  resolveDirectTunnelCallbackHost,
  type DockerExecRunner,
} from "../agent/docker-sandbox.ts";
import { buildDiscoveryPrompt, buildDiscoverySystemPrompt } from "../agent/prompts.ts";
import {
  createSandboxedBuiltinTools,
  detectUnsafeBashCommand,
  resolveActiveIsolationLayer,
  wrapSandboxedShellCommand,
} from "../agent/sandbox-tools.ts";
import { TaskBackgroundProcessManager } from "../agent/background-process.ts";
import { Database } from "../db/database.ts";
import { loadRuntimeSettings, saveRuntimeSettings } from "../settings.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { CheckerRegistry } from "../checker/types.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { ApiServer } from "../api/server.ts";

describe("docker sandbox backend", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("generates deterministic, docker-safe container names", () => {
    const nameA = dockerSandboxContainerName("task_ABC-123");
    const nameB = dockerSandboxContainerName("task_ABC-123");
    expect(nameA).toBe(nameB);
    expect(nameA).toMatch(/^suisei-sbx-[a-zA-Z0-9_.-]+$/);

    const weird = dockerSandboxContainerName(
      "Task/With Spaces & Very/Long/Identifier_" + "x".repeat(80),
    );
    expect(weird).toMatch(/^suisei-sbx-[a-zA-Z0-9_.-]+$/);
    expect(weird.length).toBeLessThanOrEqual(63);
  });

  it("builds docker exec shell commands with quoting, env, workdir, and timeout", () => {
    const cmd = buildDockerExecShellCommand({
      containerName: "suisei-sbx-task1",
      cwd: "/data/tasks/task1/workspace/agent",
      command: "echo 'hello world' && id",
      timeoutSec: 30,
      env: {
        FOO: "bar baz",
      },
    });

    expect(cmd).toContain("exec 'docker' 'exec'");
    expect(cmd).toContain("'-w' '/data/tasks/task1/workspace/agent'");
    expect(cmd).toContain("'-e' 'FOO=bar baz'");
    expect(cmd).toContain("'suisei-sbx-task1'");
    expect(cmd).toContain("'timeout' '-k' '2' '30'");
    expect(cmd).toContain("echo '\\''hello world'\\'' && id");
  });

  it("probes docker availability via runner", async () => {
    const okRunner: DockerExecRunner = vi.fn(async () => ({
      stdout: "27.5.1\n",
      stderr: "",
      exitCode: 0,
    }));
    const okMgr = new DockerSandboxManager({}, okRunner);
    expect(await okMgr.probeAvailable()).toEqual({ available: true });
    expect(okRunner).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["info"]),
      expect.any(Number),
    );

    const failRunner: DockerExecRunner = vi.fn(async () => {
      throw new Error("Cannot connect to the Docker daemon");
    });
    const failMgr = new DockerSandboxManager({}, failRunner);
    const failRes = await failMgr.probeAvailable();
    expect(failRes.available).toBe(false);
    expect(failRes.reason).toContain("Cannot connect to the Docker daemon");
  });

  it("resolves host bind paths from hostDataDir override, env var, or inspect fallback", async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const runner: DockerExecRunner = async (bin, args) => {
      calls.push({ bin, args });
      if (args[0] === "inspect") {
        return {
          stdout: JSON.stringify([
            {
              Destination: "/data",
              Source: "/var/lib/docker/volumes/suisei-data/_data",
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const overrideMgr = new DockerSandboxManager(
      { hostDataDir: "/host/suisei/data" },
      runner,
    );
    expect(
      await overrideMgr.resolveHostBindPath("/data/tasks/t1/workspace", "/data"),
    ).toBe("/host/suisei/data/tasks/t1/workspace");
    // Direct path outside dataRoot stays as-is
    expect(
      await overrideMgr.resolveHostBindPath("/tmp/custom-work", "/data"),
    ).toBe("/tmp/custom-work");
    expect(calls).toHaveLength(0);

    const prevEnv = process.env.SUISEI_SANDBOX_HOST_DATA_DIR;
    process.env.SUISEI_SANDBOX_HOST_DATA_DIR = "/env/host/data";
    try {
      const envMgr = new DockerSandboxManager({}, runner);
      expect(
        await envMgr.resolveHostBindPath("/data/tasks/t1/artifacts", "/data"),
      ).toBe("/env/host/data/tasks/t1/artifacts");
    } finally {
      if (prevEnv === undefined) {
        delete process.env.SUISEI_SANDBOX_HOST_DATA_DIR;
      } else {
        process.env.SUISEI_SANDBOX_HOST_DATA_DIR = prevEnv;
      }
    }

    const bareMgr = new DockerSandboxManager({}, runner);
    const resolved = await bareMgr.resolveHostBindPath(
      "/data/tasks/t1/workspace",
      "/data",
    );
    if (existsSync("/.dockerenv")) {
      expect(resolved).toBe(
        "/var/lib/docker/volumes/suisei-data/_data/tasks/t1/workspace",
      );
    } else {
      expect(resolved).toBe("/data/tasks/t1/workspace");
    }
  });

  it("deduplicates concurrent ensureTaskContainer calls and passes security + resource flags", async () => {
    const root = makeTmp("suisei-docker-mgr-");
    const taskRoot = join(root, "tasks", "task_alpha");
    const rwDir = join(taskRoot, "workspace", "agent_1");
    const sharedArtifactsDir = join(taskRoot, "artifacts");
    const roDir = join(root, "readonly");
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(sharedArtifactsDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });

    const invocations: Array<{ bin: string; args: string[] }> = [];
    const runner: DockerExecRunner = async (bin, args) => {
      invocations.push({ bin, args });
      if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
        return { stdout: "", stderr: "No such object", exitCode: 1 };
      }
      if (args[0] === "run") {
        await new Promise((r) => setTimeout(r, 20));
        return { stdout: "container123\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rm") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const mgr = new DockerSandboxManager(
      () => ({
        image: "suisei-sandbox:latest",
        network: "bridge",
        memory: "2g",
        cpus: 2,
        pidsLimit: 256,
        dataRoot: root,
        hostDataDir: root,
      }),
      runner,
    );

    const spec = {
      taskId: "task_alpha",
      cwd: rwDir,
      taskRoot,
      sharedArtifactsDir,
      dataRoot: root,
      extraReadOnlyPaths: [roDir, "/opt/suisei-skills"],
    };

    const [c1, c2] = await Promise.all([
      mgr.ensureTaskContainer(spec),
      mgr.ensureTaskContainer(spec),
    ]);
    expect(c1).toBe(dockerSandboxContainerName("task_alpha"));
    expect(c2).toBe(c1);

    const runCalls = invocations.filter((c) => c.args[0] === "run");
    expect(runCalls).toHaveLength(1);
    const runArgs = runCalls[0].args;
    expect(runArgs).toContain("--memory");
    expect(runArgs).toContain("2g");
    expect(runArgs).toContain("--cpus");
    expect(runArgs).toContain("2");
    expect(runArgs).toContain("--pids-limit");
    expect(runArgs).toContain("256");
    expect(runArgs).toContain("--ulimit");
    expect(runArgs).toContain("fsize=268435456:268435456");
    expect(runArgs).toContain("--tmpfs");
    expect(runArgs).toContain("/tmp:rw,nosuid,size=512m");
    expect(runArgs).toContain("--network");
    expect(runArgs).toContain("bridge");
    expect(runArgs).toContain("--cap-drop=ALL");
    expect(runArgs).toContain("--cap-add=NET_RAW");
    expect(runArgs).toContain("--cap-add=NET_BIND_SERVICE");
    expect(runArgs).toContain("suisei.taskId=task_alpha");
    expect(runArgs).toContain(`${taskRoot}:${taskRoot}:rw`);
    expect(runArgs).toContain(`${sharedArtifactsDir}:${sharedArtifactsDir}:rw`);
    expect(runArgs).toContain(`${roDir}:${roDir}:ro`);
    expect(runArgs.some((a) => a.includes("/opt/suisei-skills"))).toBe(false);
    expect(runArgs).toContain("suisei-sandbox:latest");

    await mgr.destroyTaskContainer("task_alpha");
    expect(
      invocations.some((c) => c.args[0] === "rm" && c.args.includes(c1)),
    ).toBe(true);
  });

  it("auto-resolves host callback IP via ip route get and publishes per-task callback ports", async () => {
    const root = makeTmp("suisei-docker-callback-");
    const taskRoot = join(root, "tasks", "task_cb");
    const rwDir = join(taskRoot, "workspace", "agent_1");
    mkdirSync(rwDir, { recursive: true });

    const invocations: Array<{ bin: string; args: string[] }> = [];
    const runner: DockerExecRunner = async (bin, args) => {
      invocations.push({ bin, args });
      if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
        return { stdout: "", stderr: "No such object", exitCode: 1 };
      }
      if (args[0] === "run" && args.includes("--network") && args.includes("host")) {
        return {
          stdout: "10.0.177.2 via 10.254.1.1 dev tun0 src 10.254.1.48 uid 0\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "ps") {
        return { stdout: "10.254.1.48:36000->36000/tcp\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "run") {
        return { stdout: "container_cb\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const mgr = new DockerSandboxManager(
      () => ({
        image: "suisei-sandbox:latest",
        dataRoot: root,
        hostDataDir: root,
      }),
      runner,
    );

    await mgr.ensureTaskContainer({
      taskId: "task_cb",
      cwd: rwDir,
      taskRoot,
      dataRoot: root,
      targetHostHint: "10.0.177.2:80",
    });

    const ep = mgr.getTaskCallbackEndpoint("task_cb");
    expect(ep).toBeDefined();
    expect(ep!.host).toBe("10.254.1.48");
    expect(ep!.port).toBeGreaterThanOrEqual(36000);
    expect(ep!.altPort).toBe(ep!.port + 1);
    expect(ep!.port).not.toBe(36000);

    const sandboxRun = invocations.find(
      (c) => c.args[0] === "run" && c.args.includes("sleep"),
    )!;
    expect(sandboxRun.args).toContain(`${ep!.host}:${ep!.port}:${ep!.port}`);
    expect(sandboxRun.args).toContain(`${ep!.host}:${ep!.altPort}:${ep!.altPort}`);
    expect(sandboxRun.args).toContain(`SUISEI_CALLBACK_HOST=${ep!.host}`);
    expect(sandboxRun.args).toContain(`SUISEI_CALLBACK_PORT=${ep!.port}`);
    expect(sandboxRun.args).toContain(`SUISEI_CALLBACK_PORT_ALT=${ep!.altPort}`);

    const sysPrompt = buildDiscoverySystemPrompt({ taskId: "task_cb" });
    expect(sysPrompt).toContain("172.17.x.x");
    const userPrompt = buildDiscoveryPrompt({
      taskId: "task_cb",
      possibility: {
        id: "p1",
        taskId: "task_cb",
        description: "Test callback",
        creator: "main-agent",
        owner: "agent_1",
        claimedAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        toFactId: null,
        toGoalId: null,
        path: "surface/callback",
        createdAt: "2026-01-01T00:00:00.000Z",
        concludedAt: null,
        supersededAt: null,
        seq: 1,
        sources: [],
      },
      context: { scope: [], delta: [], filteredIds: [] },
      goals: [],
      assets: [],
      workspace: rwDir,
      callbackEndpoint: ep!,
    });
    expect(userPrompt).toContain(`http://${ep!.host}:${ep!.port}`);
    expect(userPrompt).toContain(`0.0.0.0:${ep!.port}`);
  });

  it("cleans up all active containers on cleanupAll()", async () => {
    const root = makeTmp("suisei-docker-cleanup-");
    const removed: string[] = [];
    const runner: DockerExecRunner = async (_bin, args) => {
      if (args[0] === "inspect") {
        return { stdout: "", stderr: "missing", exitCode: 1 };
      }
      if (args[0] === "run") {
        return { stdout: "id\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rm") {
        removed.push(args[args.length - 1]);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const mgr = new DockerSandboxManager(
      { dataRoot: root, hostDataDir: root },
      runner,
    );
    await mgr.ensureTaskContainer({ taskId: "t1", cwd: root });
    await mgr.ensureTaskContainer({ taskId: "t2", cwd: root });
    await mgr.cleanupAll();

    expect(removed).toContain(dockerSandboxContainerName("t1"));
    expect(removed).toContain(dockerSandboxContainerName("t2"));
  });

  it("selects docker isolation layer and wraps bash/background commands", async () => {
    const root = makeTmp("suisei-docker-wrap-");
    const artifacts = join(root, "artifacts");
    mkdirSync(artifacts, { recursive: true });

    const sandbox = {
      dataRoot: root,
      taskRoot: root,
      sharedArtifactsDir: artifacts,
      isolationLayer: "docker" as const,
    };

    const crossTaskToken = join(root, "tasks", "t2", "flag");
    expect(resolveActiveIsolationLayer(sandbox)).toBe("docker");
    expect(
      detectUnsafeBashCommand(
        `curl http://10.0.0.1/download?id=${crossTaskToken} && docker ps`,
        root,
        sandbox,
      ),
    ).toBeNull();
    expect(
      detectUnsafeBashCommand(
        `curl http://10.0.0.1/download?id=${crossTaskToken}`,
        root,
        {
          dataRoot: root,
          taskRoot: join(root, "tasks", "t1"),
          sharedArtifactsDir: artifacts,
          enableBwrap: false,
        },
      ),
    ).toBeTruthy();
    expect(
      resolveActiveIsolationLayer({
        dataRoot: root,
        taskRoot: root,
        sharedArtifactsDir: artifacts,
        enableBwrap: false,
      }),
    ).not.toBe("docker");

    const wrapped = wrapSandboxedShellCommand("whoami", root, sandbox, "docker", {
      containerName: "suisei-sbx-t1",
      timeoutSec: 15,
    });
    expect(wrapped.layer).toBe("docker");
    expect(wrapped.wrappedCommand).toContain("exec 'docker' 'exec'");
    expect(wrapped.wrappedCommand).toContain("'suisei-sbx-t1'");
    expect(wrapped.wrappedCommand).toContain("'timeout' '-k' '2' '15'");

    expect(() =>
      wrapSandboxedShellCommand("whoami", root, sandbox, "docker"),
    ).toThrow(/Docker/i);

    const ensureContainer = vi.fn(async () => {
      throw new Error("simulated container boot failure");
    });
    const tools = createSandboxedBuiltinTools(root, {
      ...sandbox,
      docker: {
        ensureContainer,
      },
    });
    const bashTool = tools.find((t) => t.name === "bash");
    expect(bashTool).toBeDefined();
    await expect(
      bashTool!.execute(
        "call-1",
        { command: "echo hi" },
        undefined,
        undefined,
        undefined as never,
      ),
    ).rejects.toThrow("simulated container boot failure");
    expect(ensureContainer).toHaveBeenCalledTimes(1);

    const bg = new TaskBackgroundProcessManager({ maxPerTask: 2 });
    const bgRes = await bg.start({
      taskId: "t1",
      cwd: root,
      command: "sleep 10",
      sandbox: {
        ...sandbox,
        docker: { ensureContainer },
      },
    });
    expect(bgRes.ok).toBe(false);
    expect(bgRes.error).toContain("simulated container boot failure");
    expect(ensureContainer).toHaveBeenCalledTimes(2);
  });

  it("persists sandbox runtime settings and exposes docker availability via /api/settings", async () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const repos = createSqliteRepositories(db);

    const defaults = loadRuntimeSettings(repos.settings);
    expect(defaults.sandboxBackend).toBe("local");
    expect(defaults.sandboxDockerImage).toBe("suisei-sandbox:latest");
    expect(defaults.sandboxDockerNetwork).toBe("");
    expect(defaults.sandboxDockerMemory).toBe("2g");
    expect(defaults.sandboxDockerCpus).toBe(2);
    expect(defaults.sandboxDockerPidsLimit).toBe(256);

    const updated = saveRuntimeSettings(repos.settings, {
      sandboxBackend: "docker",
      sandboxDockerImage: "custom-sandbox:v2",
      sandboxDockerNetwork: "none",
      sandboxDockerMemory: "8g",
      sandboxDockerCpus: 4,
      sandboxDockerPidsLimit: 1024,
    });
    expect(updated.sandboxBackend).toBe("docker");
    expect(updated.sandboxDockerImage).toBe("custom-sandbox:v2");
    expect(updated.sandboxDockerNetwork).toBe("none");
    expect(updated.sandboxDockerMemory).toBe("8g");
    expect(updated.sandboxDockerCpus).toBe(4);
    expect(updated.sandboxDockerPidsLimit).toBe(1024);

    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const api = new ApiServer({
      graph,
      repos,
      checker,
      runtime: {
        getSettings: () => loadRuntimeSettings(repos.settings),
        updateSettings: (patch) => saveRuntimeSettings(repos.settings, patch),
        getEnvironment: () => ({}),
        getConcurrencyStats: () => ({ global: 0, perTask: {}, perProvider: {} }),
        startTaskRun: () => undefined,
        isTaskRunning: () => false,
        getDockerSandboxAvailable: async () => true,
      },
    });
    const { port } = await api.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => api.close());

    const res = (await fetch(`http://127.0.0.1:${port}/api/settings`).then(
      (r) => r.json(),
    )) as {
      runtime: { sandboxBackend: string };
      sandbox: {
        sandboxBackend: string;
        isolationLayer: string;
        dockerAvailable: boolean;
      };
    };
    expect(res.runtime.sandboxBackend).toBe("docker");
    expect(res.sandbox.sandboxBackend).toBe("docker");
    expect(res.sandbox.isolationLayer).toBe("docker");
    expect(res.sandbox.dockerAvailable).toBe(true);
  });

  it("caches probeAvailableCached results and reports local fallback isolationLayer in /api/settings when docker is unreachable", async () => {
    let calls = 0;
    const failMgr = new DockerSandboxManager({}, async () => {
      calls += 1;
      throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
    });

    const [p1, p2] = await Promise.all([
      failMgr.probeAvailableCached(10_000),
      failMgr.probeAvailableCached(10_000),
    ]);
    expect(p1.available).toBe(false);
    expect(p2.available).toBe(false);
    expect(calls).toBe(1);

    const p3 = await failMgr.probeAvailableCached(10_000);
    expect(p3.available).toBe(false);
    expect(calls).toBe(1);

    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const repos = createSqliteRepositories(db);
    saveRuntimeSettings(repos.settings, { sandboxBackend: "docker" });
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const api = new ApiServer({
      graph,
      repos,
      checker,
      runtime: {
        getSettings: () => loadRuntimeSettings(repos.settings),
        updateSettings: (patch) => saveRuntimeSettings(repos.settings, patch),
        getEnvironment: () => ({}),
        getConcurrencyStats: () => ({ global: 0, perTask: {}, perProvider: {} }),
        startTaskRun: () => undefined,
        isTaskRunning: () => false,
        getDockerSandboxAvailable: async () => (await failMgr.probeAvailableCached()).available,
      },
    });
    const { port } = await api.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => api.close());

    const res = (await fetch(`http://127.0.0.1:${port}/api/settings`).then(
      (r) => r.json(),
    )) as {
      runtime: { sandboxBackend: string };
      sandbox: {
        sandboxBackend: string;
        isolationLayer: string;
        dockerAvailable: boolean;
      };
    };
    expect(res.runtime.sandboxBackend).toBe("docker");
    expect(res.sandbox.dockerAvailable).toBe(false);
    expect(res.sandbox.isolationLayer).not.toBe("docker");
  });

  it("gates sandboxBackend='host' behind explicit allowHostSandbox in settings and ApiServer", async () => {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const repos = createSqliteRepositories(db);

    // Without allowHostSandbox=true, saving "host" fails and loading stored "host" degrades to "local".
    expect(() =>
      saveRuntimeSettings(repos.settings, { sandboxBackend: "host" }),
    ).toThrow(/SUISEI_ALLOW_HOST_SANDBOX/);
    saveRuntimeSettings(
      repos.settings,
      { sandboxBackend: "host" },
      {},
      { allowHostSandbox: true },
    );
    expect(loadRuntimeSettings(repos.settings).sandboxBackend).toBe("local");
    expect(
      loadRuntimeSettings(repos.settings, {}, { allowHostSandbox: true }).sandboxBackend,
    ).toBe("host");

    let hostAllowed = false;
    const graph = new GraphService(repos);
    const checker = new CheckerService(graph, repos, new CheckerRegistry());
    const api = new ApiServer({
      graph,
      repos,
      checker,
      runtime: {
        getSettings: () =>
          loadRuntimeSettings(repos.settings, {}, { allowHostSandbox: hostAllowed }),
        updateSettings: (patch) =>
          saveRuntimeSettings(repos.settings, patch, {}, { allowHostSandbox: hostAllowed }),
        getEnvironment: () => ({}),
        getConcurrencyStats: () => ({ global: 0, perTask: {}, perProvider: {} }),
        startTaskRun: () => undefined,
        isTaskRunning: () => false,
        getDockerSandboxAvailable: async () => false,
        isHostSandboxAllowed: () => hostAllowed,
      },
    });
    const { port } = await api.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => api.close());

    const denyPatch = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sandboxBackend: "host" }),
    });
    expect(denyPatch.status).toBe(400);

    hostAllowed = true;
    const allowPatch = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sandboxBackend: "host" }),
    });
    expect(allowPatch.status).toBe(200);

    const statusRes = (await fetch(`http://127.0.0.1:${port}/api/settings`).then(
      (r) => r.json(),
    )) as {
      runtime: { sandboxBackend: string };
      sandbox: {
        sandboxBackend: string;
        isolationLayer: string;
        hostSandboxAllowed: boolean;
      };
    };
    expect(statusRes.runtime.sandboxBackend).toBe("host");
    expect(statusRes.sandbox.sandboxBackend).toBe("host");
    expect(statusRes.sandbox.isolationLayer).toBe("host");
    expect(statusRes.sandbox.hostSandboxAllowed).toBe(true);
  });

  it("falls back to a host-netns probe when the control container only sees the bridge route", async () => {
    // Reproduces the real failure: `suisei` sits on a bridge (172.24.0.0/16) and cannot see host `tun0`,
    // so the in-process probe reports `dev eth0 src 172.24.0.2` while the target is actually reachable
    // over the host VPN. Without the host-netns fallback this returned undefined and the callback section
    // was dropped from the prompt entirely, so agents advertised an unreachable 172.24.0.2.
    const prevImage = process.env["SUISEI_CALLBACK_PROBE_IMAGE"];
    process.env["SUISEI_CALLBACK_PROBE_IMAGE"] = "suisei-sandbox:test";
    try {
      const host = await resolveDirectTunnelCallbackHost("http://100.64.77.9:8080", async () => ({
        stdout: "100.64.77.9 via 172.24.0.1 dev eth0 src 172.24.0.2 uid 0 \n    cache \n",
      }));
      // docker is unavailable in the unit-test runner, so the probe cannot confirm tun0 here;
      // the important assertion is that the bridge route is never returned as a callback host.
      expect(host).not.toBe("172.24.0.2");
    } finally {
      if (prevImage === undefined) delete process.env["SUISEI_CALLBACK_PROBE_IMAGE"];
      else process.env["SUISEI_CALLBACK_PROBE_IMAGE"] = prevImage;
    }
  });

  it("prefers a configured callback host over auto-detection", async () => {
    const candidates = await listCallbackCandidates("http://10.0.168.65:8080", {
      configured: "192.0.2.10, 192.0.2.11",
    });
    expect(candidates.map((c) => c.host)).toEqual(["192.0.2.10", "192.0.2.11"]);
    expect(candidates.every((c) => c.kind === "configured")).toBe(true);
  });

  it("marks a configured address that shares the target's /24", async () => {
    const candidates = await listCallbackCandidates("http://10.0.168.65:8080", {
      configured: "10.9.9.9,10.0.168.9",
    });
    // Config order is preserved, but same-subnet intent is surfaced for prompt rendering.
    expect(candidates[0]?.host).toBe("10.9.9.9");
    expect(candidates[0]?.sameSubnetAsTarget).toBeUndefined();
    expect(candidates[1]?.sameSubnetAsTarget).toBe(true);
  });

  it("parses callback host lists from settings and rejects malformed entries", () => {
    expect(parseCallbackHostList("10.0.0.1, 10.0.0.2  10.0.0.3")).toEqual([
      "10.0.0.1",
      "10.0.0.2",
      "10.0.0.3",
    ]);
    expect(parseCallbackHostList("")).toEqual([]);
    expect(parseCallbackHostList("not-an-ip,10.0.0.1")).toEqual(["10.0.0.1"]);
  });

  it("offers ordered callback candidates so agents can rotate instead of betting on one address", async () => {
    const prev = process.env["SUISEI_CALLBACK_HOST"];
    delete process.env["SUISEI_CALLBACK_HOST"];
    try {
      const candidates = await listCallbackCandidates("http://100.64.77.9:8080");
      // Docker bridges must never be advertised: targets cannot route to 172.16.0.0/12.
      for (const c of candidates) {
        expect(c.host).not.toMatch(/^172\.(?:1[6-9]|2\d|3[01])\./);
        expect(c.host).not.toMatch(/^127\./);
      }
      // Ordering contract: VPN interfaces outrank tailscale, which outranks plain LAN NICs.
      const rank = { vpn: 0, tailscale: 1, lan: 2 } as const;
      const ranks = candidates.map((c) => rank[c.kind]);
      expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    } finally {
      if (prev === undefined) delete process.env["SUISEI_CALLBACK_HOST"];
      else process.env["SUISEI_CALLBACK_HOST"] = prev;
    }
  });

  it("renders the rotation strategy with the fallback IPs when candidates exist", () => {
    const prompt = buildDiscoveryPrompt({
      task: {
        id: "task_rotate",
        projectId: "proj_1",
        title: "Test",
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        origin: "http://10.0.167.138:80",
      },
      possibility: {
        id: "p1",
        taskId: "task_rotate",
        description: "callback rotation",
        creator: "main-agent",
        owner: "agent_1",
        claimedAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        toFactId: null,
        toGoalId: null,
        path: "surface/callback",
        createdAt: "2026-01-01T00:00:00.000Z",
        concludedAt: null,
        supersededAt: null,
        seq: 1,
        sources: [],
      },
      context: { scope: [], delta: [], filteredIds: [] },
      goals: [],
      assets: [],
      workspace: mkdtempSync(join(tmpdir(), "suisei-rotate-")),
      callbackHost: "10.254.1.8",
      callbackCandidates: ["10.254.1.8", "100.73.174.74", "10.1.121.119"],
    });
    expect(prompt).toContain("回调 IP 轮换策略");
    expect(prompt).toContain("`100.73.174.74`");
    expect(prompt).toContain("`10.1.121.119`");
    // `refused` means wrong port, `timed out` means wrong IP — the distinction drives rotation.
    expect(prompt).toContain("Connection refused");
    expect(prompt).toContain("connect timed out");
  });

  it("detects tun0 callback host for host/bwrap sandboxes and renders callbackHost prompt instructions", async () => {
    const rwDir = makeTmp("suisei-direct-cb-");
    const tunHost = await resolveDirectTunnelCallbackHost("http://10.0.167.138:80", async () => ({
      stdout: "10.0.167.138 via 10.254.1.1 dev tun0 src 10.254.1.13 uid 0 \n    cache \n",
    }));
    expect(tunHost).toBe("10.254.1.13");

    // Non-tunnel eth0 route must NOT be misidentified as a tunnel callback host.
    const ethHost = await resolveDirectTunnelCallbackHost("http://192.168.50.10:80", async () => ({
      stdout: "192.168.50.10 via 192.168.50.1 dev eth0 src 192.168.50.2 uid 0 \n",
    }));
    expect(ethHost).toBeUndefined();

    const prompt = buildDiscoveryPrompt({
      task: {
        id: "task_direct_cb",
        projectId: "proj_1",
        title: "Test",
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        origin: "http://10.0.167.138:80",
      },
      possibility: {
        id: "p1",
        taskId: "task_direct_cb",
        description: "Test direct tun0 callback",
        creator: "main-agent",
        owner: "agent_1",
        claimedAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        toFactId: null,
        toGoalId: null,
        path: "surface/callback",
        createdAt: "2026-01-01T00:00:00.000Z",
        concludedAt: null,
        supersededAt: null,
        seq: 1,
        sources: [],
      },
      context: { scope: [], delta: [], filteredIds: [] },
      goals: [],
      assets: [],
      workspace: rwDir,
      callbackHost: tunHost!,
    });
    expect(prompt).toContain("10.254.1.13");
    expect(prompt).toContain("$SUISEI_CALLBACK_HOST");
    expect(prompt).toContain("0.0.0.0:<随机空闲高端口>");
  });
});
