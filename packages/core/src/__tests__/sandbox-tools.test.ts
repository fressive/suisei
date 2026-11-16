import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import {
  assertSandboxPathAllowed,
  createSandboxedBuiltinTools,
  detectUnsafeBashCommand,
  scrubSandboxEnv,
  supportsBwrap,
} from "../agent/sandbox-tools.ts";

describe("subagent sandbox tools (P0-2 & P0-3)", () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupSandboxTree() {
    const root = makeTmp("suisei-sbx-");
    const dataRoot = join(root, "data");
    const dbPath = join(dataRoot, "suisei.db");
    const serverLog = join(dataRoot, "server.log");
    const taskRoot = join(dataRoot, "tasks", "task_current");
    const otherTaskRoot = join(dataRoot, "tasks", "task_other");
    const cwd = join(taskRoot, "workspace", "agent_a");
    const siblingCwd = join(taskRoot, "workspace", "agent_b");
    const sharedArtifacts = join(taskRoot, "artifacts");
    const progressLog = join(taskRoot, "progress.log");
    const repoRoot = join(root, "repo");
    const repoPkg = join(repoRoot, "packages", "core");

    for (const d of [cwd, siblingCwd, sharedArtifacts, otherTaskRoot, repoPkg]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(dbPath, "SQLITE_SECRET", "utf8");
    writeFileSync(`${dbPath}-wal`, "WAL_SECRET", "utf8");
    writeFileSync(serverLog, "LOG_SECRET", "utf8");
    writeFileSync(join(otherTaskRoot, "secret.txt"), "OTHER_TASK_DATA", "utf8");
    writeFileSync(join(siblingCwd, "notes.txt"), "SIBLING_AGENT_NOTES", "utf8");
    writeFileSync(join(repoPkg, "source.ts"), "REPO_SOURCE", "utf8");
    writeFileSync(progressLog, "## 2026-11-16 | ok\n", "utf8");
    writeFileSync(join(sharedArtifacts, "shared.txt"), "SHARED_DATA", "utf8");
    writeFileSync(join(cwd, "local.txt"), "LOCAL_DATA", "utf8");
    symlinkSync(dbPath, join(cwd, "leak.db"));

    return {
      root,
      dataRoot,
      dbPath,
      serverLog,
      taskRoot,
      otherTaskRoot,
      cwd,
      siblingCwd,
      sharedArtifacts,
      progressLog,
      repoRoot,
      repoPkg,
      sandbox: {
        dataRoot,
        taskRoot,
        sharedArtifactsDir: sharedArtifacts,
        databasePath: dbPath,
        repoRoot,
      },
    };
  }

  it("blocks reads/writes to suisei.db, sibling tasks/agents, repo source, and symlinks while allowing workspace & shared artifacts", async () => {
    const t = setupSandboxTree();

    expect(() => assertSandboxPathAllowed(t.dbPath, "read", t.cwd, t.sandbox)).toThrow(/数据库/);
    expect(() => assertSandboxPathAllowed(`${t.dbPath}-wal`, "read", t.cwd, t.sandbox)).toThrow(
      /数据库/,
    );
    expect(() => assertSandboxPathAllowed(t.serverLog, "read", t.cwd, t.sandbox)).toThrow(/日志/);
    expect(() =>
      assertSandboxPathAllowed(join(t.otherTaskRoot, "secret.txt"), "read", t.cwd, t.sandbox),
    ).toThrow(/跨任务|平台数据目录/);
    expect(() =>
      assertSandboxPathAllowed(join(t.siblingCwd, "notes.txt"), "read", t.cwd, t.sandbox),
    ).toThrow(/并发 Subagent/);
    expect(() =>
      assertSandboxPathAllowed(join(t.repoPkg, "source.ts"), "read", t.cwd, t.sandbox),
    ).toThrow(/框架/);
    // Symlink inside cwd pointing to suisei.db must still be rejected.
    expect(() =>
      assertSandboxPathAllowed(join(t.cwd, "leak.db"), "read", t.cwd, t.sandbox),
    ).toThrow(/数据库/);

    // Direct writes to progress.log are blocked (must use record_progress), while reading is allowed.
    expect(() => assertSandboxPathAllowed(t.progressLog, "read", t.cwd, t.sandbox)).not.toThrow();
    expect(() => assertSandboxPathAllowed(t.progressLog, "write", t.cwd, t.sandbox)).toThrow(
      /record_progress/,
    );

    const tools = createSandboxedBuiltinTools(t.cwd, { ...t.sandbox, enableBwrap: false });
    const readTool = tools.find((tool) => tool.name === "read")!;
    const writeTool = tools.find((tool) => tool.name === "write")!;
    const editTool = tools.find((tool) => tool.name === "edit")!;

    await expect(
      readTool.execute("r1", { path: "leak.db" }, undefined, undefined, undefined as never),
    ).rejects.toThrow(/数据库/);

    const okRead = await readTool.execute(
      "r2",
      { path: join(t.sharedArtifacts, "shared.txt") },
      undefined,
      undefined,
      undefined as never,
    );
    expect((okRead.content[0] as { text: string }).text).toContain("SHARED_DATA");

    await writeTool.execute(
      "w1",
      { path: "poc.py", content: "print('hi')\n" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(readFileSync(join(t.cwd, "poc.py"), "utf8")).toBe("print('hi')\n");

    await editTool.execute(
      "e1",
      { path: "poc.py", edits: [{ oldText: "'hi'", newText: "'ok'" }] },
      undefined,
      undefined,
      undefined as never,
    );
    expect(readFileSync(join(t.cwd, "poc.py"), "utf8")).toBe("print('ok')\n");
  });

  it("scrubs sensitive env vars, blocks nohup/docker/db commands, and enforces bounded bash timeouts", async () => {
    const t = setupSandboxTree();

    const cleanEnv = scrubSandboxEnv({
      PATH: "/usr/bin",
      BENCHMARK_TOKEN: "secret_tok",
      SUISEI_HOME: "/data",
      OPENAI_API_KEY: "sk-123",
      MINIMAX_API_KEY: "mm-123",
      CUSTOM_SECRET_KEY: "xyz",
    });
    expect(cleanEnv.PATH).toBe("/usr/bin");
    expect(cleanEnv.BENCHMARK_TOKEN).toBeUndefined();
    expect(cleanEnv.SUISEI_HOME).toBeUndefined();
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined();
    expect(cleanEnv.MINIMAX_API_KEY).toBeUndefined();
    expect(cleanEnv.CUSTOM_SECRET_KEY).toBeUndefined();

    expect(detectUnsafeBashCommand("nohup python3 brute.py &", t.cwd, t.sandbox)).toContain(
      "nohup",
    );
    expect(detectUnsafeBashCommand("podman images", t.cwd, t.sandbox)).toContain("docker/podman");
    expect(detectUnsafeBashCommand(`sqlite3 ${t.dbPath} .tables`, t.cwd, t.sandbox)).toContain(
      "SQLite",
    );
    expect(
      detectUnsafeBashCommand(`cat ${join(t.otherTaskRoot, "secret.txt")}`, t.cwd, t.sandbox),
    ).toContain("跨任务");
    expect(
      detectUnsafeBashCommand(`cat ${join(t.sharedArtifacts, "shared.txt")}`, t.cwd, t.sandbox),
    ).toBeNull();

    // Enforce short default & max timeout even if agent omits timeout or asks for 3000s.
    let stopFlag = false;
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      defaultBashTimeoutSec: 1,
      maxBashTimeoutSec: 1,
      shouldStopExploring: () => stopFlag,
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    const okRes = await bashTool.execute(
      "b1",
      { command: "cat local.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((okRes.content[0] as { text: string }).text).toContain("LOCAL_DATA");

    // Attempting `timeout: 3000` gets clamped down to `1` second and rejects swiftly.
    const startedAt = Date.now();
    await expect(
      bashTool.execute(
        "b2",
        { command: "sleep 10", timeout: 3000 },
        undefined,
        undefined,
        undefined as never,
      ),
    ).rejects.toThrow(/timed out after 1 seconds/i);
    expect(Date.now() - startedAt).toBeLessThan(4000);

    // Once Goals are satisfied, bash short-circuits immediately.
    stopFlag = true;
    const stoppedRes = await bashTool.execute(
      "b3",
      { command: "echo should_not_run" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(stoppedRes.isError).toBe(true);
    expect((stoppedRes.content[0] as { text: string }).text).toContain("全部 Goal 已达成");

    // Even a rejected `bash` invocation for `nohup` returns a structured error quickly.
    stopFlag = false;
    const nohupRes = await bashTool.execute(
      "b4",
      { command: "nohup sleep 1 &" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(nohupRes.isError).toBe(true);
    expect((nohupRes.content[0] as { text: string }).text).toContain("nohup");
    expect(existsSync(join(t.cwd, "local.txt"))).toBe(true);
  });

  it("mounts sandboxed tools inside createSubagentSession when sandbox option is passed", async () => {
    const t = setupSandboxTree();
    const handle = await createSubagentSession({
      cwd: t.cwd,
      sandbox: { ...t.sandbox, enableBwrap: false },
    });
    try {
      const names = handle.session.getActiveToolNames();
      expect(names).toEqual(expect.arrayContaining(["read", "bash", "edit", "write"]));
    } finally {
      handle.dispose();
    }
  }, 30_000);

  it("enforces kernel VFS and PID namespace masking when bwrap is available", async () => {
    if (!supportsBwrap()) return;
    const t = setupSandboxTree();
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      enableBwrap: true,
      defaultBashTimeoutSec: 5,
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    // Write a tiny probe script inside cwd so Layer 1 preflight allows execution and Layer 2 (bwrap)
    // proves kernel mount/PID namespace isolation at runtime.
    writeFileSync(
      join(t.cwd, "probe.py"),
      [
        "import os",
        `print('db', os.path.exists(${JSON.stringify(t.dataRoot)} + '/sui' + 'sei.db'))`,
        `print('sib', os.path.exists(${JSON.stringify(t.siblingCwd)}))`,
        `print('art', os.path.exists(${JSON.stringify(join(t.sharedArtifacts, "shared.txt"))}))`,
        "print('cwd', os.path.exists('local.txt'))",
        "pids = [d for d in os.listdir('/proc') if d.isdigit()]",
        "print('pidcount', len(pids))",
      ].join("\n"),
    );

    const probe = await bashTool.execute(
      "bw-1",
      { command: "python3 probe.py" },
      undefined,
      undefined,
      undefined as never,
    );
    const out = (probe.content[0] as { text: string }).text;
    expect(out).toContain("db False");
    expect(out).toContain("sib False");
    expect(out).toContain("art True");
    expect(out).toContain("cwd True");
    expect(Number(out.match(/pidcount (\d+)/)?.[1] ?? "999")).toBeLessThanOrEqual(5);
  });
});
