import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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

    // Task teardown stops all remaining live background processes.
    const stoppedCount = manager.stopAllForTask("task_bg_1");
    expect(stoppedCount).toBe(2);
    expect(manager.status("task_bg_1")).toEqual([]);
  });
});
