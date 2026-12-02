import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeBackgroundTaskCost,
  createBackgroundProcessTool,
  TaskBackgroundProcessManager,
} from "../agent/background-process.ts";

describe("TaskBackgroundProcessManager & background_process tool", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("starts a sandboxed persistent process, reads logs/status, enforces per-task cap, and cleans up on stopAllForTask", async () => {
    const root = mkdtempSync(join(tmpdir(), "suisei-bg-proc-"));
    const artifacts = join(root, "artifacts");
    const manager = new TaskBackgroundProcessManager({ maxPerTask: 2 });
    cleanups.push(() => {
      manager.stopAll();
      rmSync(root, { recursive: true, force: true });
    });

    const tool = createBackgroundProcessTool({
      manager,
      taskId: "task_bg_1",
      cwd: root,
      sandbox: {
        dataRoot: root,
        taskRoot: root,
        sharedArtifactsDir: artifacts,
        isolationLayer: "restricted-fallback",
      },
    });

    writeFileSync(
      join(root, "relay.py"),
      'import time, sys\nprint("READY_1", flush=True)\ntime.sleep(30)\n',
      "utf-8",
    );

    // Reject unsafe bash invocation (e.g. reading suisei.db).
    const denied = await tool.execute(
      "c_bad",
      { action: "start", command: "cat suisei.db" },
      new AbortController().signal,
    );
    expect(denied.isError).toBe(true);

    // Start two persistent processes (using restricted-fallback allowed `python3`).
    const started1 = await tool.execute(
      "c1",
      {
        action: "start",
        label: "relay-1",
        command: "python3 relay.py",
      },
      new AbortController().signal,
    );
    expect(started1.isError).toBeFalsy();
    const s1 = started1.details as { summary: { id: string; alive: boolean; logPath: string } };
    expect(s1.summary.alive).toBe(true);
    for (let i = 0; i < 20; i += 1) {
      if (readFileSync(s1.summary.logPath, "utf-8").includes("READY_1")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(readFileSync(s1.summary.logPath, "utf-8")).toContain("READY_1");

    const started2 = await tool.execute(
      "c2",
      {
        action: "start",
        label: "relay-2",
        command: "python3 relay.py",
      },
      new AbortController().signal,
    );
    expect(started2.isError).toBeFalsy();

    // Third start hits the per-task cap (2).
    const capped = await tool.execute(
      "c3",
      { action: "start", command: "python3 relay.py" },
      new AbortController().signal,
    );
    expect(capped.isError).toBe(true);

    const statusRes = await tool.execute(
      "c_stat",
      { action: "status" },
      new AbortController().signal,
    );
    expect((statusRes.details as { processes: unknown[] }).processes).toHaveLength(2);

    const logsRes = await tool.execute(
      "c_logs",
      { action: "logs", id: s1.summary.id },
      new AbortController().signal,
    );
    expect((logsRes.details as { content: string }).content).toContain("READY_1");

    // Task teardown stops all remaining live background processes while preserving logs/history.
    const stoppedCount = manager.stopAllForTask("task_bg_1");
    expect(stoppedCount).toBe(2);
    const afterStop = manager.status("task_bg_1");
    expect(afterStop).toHaveLength(2);
    expect(afterStop.every((item) => !item.alive && item.status === "stopped")).toBe(true);
    const logsAfterStop = manager.logs("task_bg_1", s1.summary.id);
    expect(logsAfterStop.ok).toBe(true);
    if (logsAfterStop.ok) {
      expect(logsAfterStop.content).toContain("READY_1");
      expect(logsAfterStop.summary.status).toBe("stopped");
    }
    // Cost records remain archived for task cost accounting even after teardown.
    expect(manager.listCostRecords("task_bg_1")).toHaveLength(2);
  });

  it("supports wait/outputPath on finite agent fuzz tasks, non-blocking startup tasks, and cost computation", async () => {
    const root = mkdtempSync(join(tmpdir(), "suisei-bg-task-"));
    const artifacts = join(root, "artifacts");
    const manager = new TaskBackgroundProcessManager();
    cleanups.push(() => {
      manager.stopAll();
      rmSync(root, { recursive: true, force: true });
    });

    const completions: string[] = [];
    const startupSummary = manager.startStartupTask({
      taskId: "task_bg_2",
      label: "asset-intel-scan",
      logDir: artifacts,
      dedupKey: "startup:asset-intel:task_bg_2",
      onCompleted: (s) => completions.push(`${s.id}:${s.status}`),
      run: async ({ log, setSummary }) => {
        log("probing HTTP fingerprint");
        await new Promise((r) => setTimeout(r, 80));
        setSummary("发现 1 条漏洞情报");
        return "发现 1 条漏洞情报";
      },
    });
    expect(startupSummary.kind).toBe("startup");
    expect(startupSummary.status).toBe("running");

    // Deduplicate concurrent startup task launch with same key.
    const dupStartup = manager.startStartupTask({
      taskId: "task_bg_2",
      label: "asset-intel-scan",
      logDir: artifacts,
      dedupKey: "startup:asset-intel:task_bg_2",
      run: async () => "should not run",
    });
    expect(dupStartup.id).toBe(startupSummary.id);

    const tool = createBackgroundProcessTool({
      manager,
      taskId: "task_bg_2",
      cwd: root,
      sandbox: {
        dataRoot: root,
        taskRoot: root,
        sharedArtifactsDir: artifacts,
        isolationLayer: "restricted-fallback",
      },
      agentKey: "agent_fuzz_1",
      possibilityId: "pos_fuzz_1",
      onCompleted: (s) => completions.push(`${s.id}:${s.status}`),
    });

    writeFileSync(
      join(root, "mini_fuzz.py"),
      'import time\nprint("FUZZ_DONE", flush=True)\ntime.sleep(0.05)\n',
      "utf-8",
    );

    const started = await tool.execute(
      "c_fuzz",
      {
        action: "start",
        label: "ffuf-api",
        outputPath: "./artifacts/ffuf.json",
        command: "python3 mini_fuzz.py",
      },
      new AbortController().signal,
    );
    expect(started.isError).toBeFalsy();
    const fuzzId = (started.details as { summary: { id: string } }).summary.id;

    // Wait for both startup task and finite fuzz task cleanly via wait().
    const waitedStartup = await manager.wait("task_bg_2", startupSummary.id, 5);
    expect(waitedStartup.ok).toBe(true);
    if (waitedStartup.ok) {
      expect(waitedStartup.completed).toBe(true);
      expect(waitedStartup.summary.status).toBe("completed");
      expect(waitedStartup.summary.resultSummary).toBe("发现 1 条漏洞情报");
    }

    const waitedFuzz = await tool.execute(
      "c_wait",
      { action: "wait", id: fuzzId, timeoutSec: 5 },
      new AbortController().signal,
    );
    expect(waitedFuzz.isError).toBeFalsy();
    const fuzzWaitDetails = waitedFuzz.details as {
      completed: boolean;
      summary: { status: string; exitCode: number | null; outputPath?: string; createdByAgentKey?: string; possibilityId?: string | null };
      tail: string;
    };
    expect(fuzzWaitDetails.completed).toBe(true);
    expect(fuzzWaitDetails.summary.status).toBe("completed");
    expect(fuzzWaitDetails.summary.exitCode).toBe(0);
    expect(fuzzWaitDetails.summary.outputPath).toBe("./artifacts/ffuf.json");
    expect(fuzzWaitDetails.summary.createdByAgentKey).toBe("agent_fuzz_1");
    expect(fuzzWaitDetails.summary.possibilityId).toBe("pos_fuzz_1");
    expect(fuzzWaitDetails.tail).toContain("FUZZ_DONE");
    expect(completions.some((c) => c === `${startupSummary.id}:completed`)).toBe(true);

    const cost = computeBackgroundTaskCost(manager.listCostRecords("task_bg_2"));
    expect(cost.count).toBe(2);
    expect(cost.durationMs).toBeGreaterThan(0);
    expect(cost.costUsd).toBeGreaterThan(0);
    expect(cost.equivalentTokens).toBeGreaterThanOrEqual(0);

    // Simulating a server restart: a fresh manager with resolveLogDir recovers startup & bg logs from disk.
    const restartedManager = new TaskBackgroundProcessManager({
      resolveLogDir: () => artifacts,
    });
    const recoveredList = restartedManager.status("task_bg_2");
    expect(recoveredList.some((item) => item.id === startupSummary.id && item.status === "completed")).toBe(
      true,
    );
    const recoveredLogs = restartedManager.logs("task_bg_2", startupSummary.id);
    expect(recoveredLogs.ok).toBe(true);
    if (recoveredLogs.ok) {
      expect(recoveredLogs.summary.label).toBe("asset-intel-scan");
      expect(recoveredLogs.summary.status).toBe("completed");
      expect(recoveredLogs.content).toContain("probing HTTP fingerprint");
    }
    const unsafeLookup = restartedManager.logs("task_bg_2", "../secret");
    expect(unsafeLookup.ok).toBe(false);
  });
});
