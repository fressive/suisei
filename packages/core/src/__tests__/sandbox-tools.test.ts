import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSubagentSession } from "../agent/pi-runtime.ts";
import { landlockExecPath, supportsLandlock } from "../agent/landlock/binary.ts";
import {
  assertSandboxPathAllowed,
  buildBwrapArgs,
  createSandboxedBuiltinTools,
  detectUnsafeBashCommand,
  isRestrictedFallbackCommandAllowed,
  scrubSandboxEnv,
  supportsBwrap,
  wrapSandboxedShellCommand,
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

  it("keeps wordlists under /usr/share readable but read-only", () => {
    const t = setupSandboxTree();

    const wordlist = "/usr/share/wordlists/onelistforallmicro.txt";
    expect(assertSandboxPathAllowed(wordlist, "read", t.cwd, t.sandbox)).toBe(wordlist);
    expect(() => assertSandboxPathAllowed(wordlist, "write", t.cwd, t.sandbox)).toThrow(
      /工作区外路径/,
    );
  });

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

    // Direct writes to progress.log are blocked (maintained automatically by the framework), while reading is allowed.
    expect(() => assertSandboxPathAllowed(t.progressLog, "read", t.cwd, t.sandbox)).not.toThrow();
    expect(() => assertSandboxPathAllowed(t.progressLog, "write", t.cwd, t.sandbox)).toThrow(
      /record_fact/,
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

  it("scrubs sensitive env vars, blocks docker/db commands, allows nohup/setsid/disown, and enforces bounded bash timeouts", async () => {
    const t = setupSandboxTree();

    const cleanEnv = scrubSandboxEnv({
      PATH: "/usr/bin",
      BENCHMARK_TOKEN: "secret_tok",
      SUISEI_HOME: "/data",
      SUISEI_CALLBACK_HOST: "10.254.1.13",
      SUISEI_CALLBACK_PORT: "36100",
      OPENAI_API_KEY: "sk-123",
      MINIMAX_API_KEY: "mm-123",
      CUSTOM_SECRET_KEY: "xyz",
    });
    expect(cleanEnv.PATH).toBe("/usr/bin");
    expect(cleanEnv.BENCHMARK_TOKEN).toBeUndefined();
    expect(cleanEnv.SUISEI_HOME).toBeUndefined();
    expect(cleanEnv.SUISEI_CALLBACK_HOST).toBe("10.254.1.13");
    expect(cleanEnv.SUISEI_CALLBACK_PORT).toBe("36100");
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined();
    expect(cleanEnv.MINIMAX_API_KEY).toBeUndefined();
    expect(cleanEnv.CUSTOM_SECRET_KEY).toBeUndefined();

    expect(detectUnsafeBashCommand("nohup python3 brute.py &", t.cwd, t.sandbox)).toBeNull();
    expect(detectUnsafeBashCommand("setsid socat TCP-LISTEN:9000 TCP:1.2.3.4:22 &", t.cwd, t.sandbox)).toBeNull();
    expect(detectUnsafeBashCommand("python3 relay.py & disown", t.cwd, t.sandbox)).toBeNull();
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

    // Regression: listing the Task directory reaches every sibling Task even
    // though no individual Task id is named. This is the exact shape of the
    // cross-task leak that was found in a real scoring run.
    expect(
      detectUnsafeBashCommand(`cd ${join(t.dataRoot, "tasks")} && ls`, t.cwd, t.sandbox),
    ).toContain("任务目录");
    expect(
      detectUnsafeBashCommand(
        `cd ${join(t.dataRoot, "tasks")} && grep -rIl flag .`,
        t.cwd,
        t.sandbox,
      ),
    ).toContain("任务目录");
    expect(
      detectUnsafeBashCommand(`find ${join(t.dataRoot, "tasks")} -name '*.log'`, t.cwd, t.sandbox),
    ).toContain("任务目录");
    // Credential files are blocked by name even when reached through a glob.
    expect(detectUnsafeBashCommand(`cat ${join(t.dataRoot, "sui")}*.db`, t.cwd, t.sandbox)).toMatch(
      /SQLite|越界访问平台数据目录/,
    );
    expect(detectUnsafeBashCommand("cat credentials.json", t.cwd, t.sandbox)).toContain("凭据");
    expect(detectUnsafeBashCommand("cat ~/.pi/agent/auth.json", t.cwd, t.sandbox)).toContain(
      "凭据",
    );
    expect(
      detectUnsafeBashCommand(`python3 -c "open('credentials.json').read()"`, t.cwd, t.sandbox),
    ).toContain("凭据");
    // Remote target path probes & wordlist literals outside Suisei/Pi directories must be allowed.
    expect(
      detectUnsafeBashCommand(
        `python3 -c "paths = ['/var/lib/postgresql/credentials.json', '/app/auth.json']"`,
        t.cwd,
        t.sandbox,
      ),
    ).toBeNull();
    expect(
      detectUnsafeBashCommand(
        `python3 -c "names = ['credentials.json', 'auth.json']; print(len(names))"`,
        t.cwd,
        t.sandbox,
      ),
    ).toBeNull();
    // Genuine platform dataRoot listing/inspection remains blocked.
    expect(detectUnsafeBashCommand(`ls -la ${t.dataRoot}`, t.cwd, t.sandbox)).toContain(
      "平台数据根目录",
    );
    expect(detectUnsafeBashCommand(`cd ${t.dataRoot} && find .`, t.cwd, t.sandbox)).toContain(
      "平台数据根目录",
    );
    expect(
      detectUnsafeBashCommand(
        `python3 -c "import os; print(os.listdir('${t.dataRoot}'))"`,
        t.cwd,
        t.sandbox,
      ),
    ).toContain("平台数据根目录");
    expect(
      detectUnsafeBashCommand(
        `python3 -c "import os; d='${t.dataRoot}'; print(os.listdir(d))"`,
        t.cwd,
        t.sandbox,
      ),
    ).toContain("平台数据根目录");
    expect(
      detectUnsafeBashCommand(`for d in /etc ${t.dataRoot}; do ls $d; done`, t.cwd, t.sandbox),
    ).toContain("平台数据根目录");
    expect(
      detectUnsafeBashCommand(
        `cat > /tmp/c_exec.py <<'EOF'\nimport os\nprint(os.listdir('${t.dataRoot}'))\nEOF\npython3 /tmp/c_exec.py`,
        t.cwd,
        t.sandbox,
      ),
    ).toContain("平台数据根目录");
    // Remote web path probing, grep alternation patterns, and HTTP-posted heredocs matching dataRoot basename are allowed.
    expect(
      detectUnsafeBashCommand(
        `for p in /assets/ ${t.dataRoot}/ /uploads/; do curl -s "http://10.0.0.1$p"; done`,
        t.cwd,
        t.sandbox,
      ),
    ).toBeNull();
    expect(
      detectUnsafeBashCommand(
        `python3 -c "import requests; dirs=['/media','${t.dataRoot}','${t.dataRoot}/']; print([requests.get('http://10.0.0.1'+d).status_code for d in dirs])"`,
        t.cwd,
        t.sandbox,
      ),
    ).toBeNull();
    expect(
      detectUnsafeBashCommand(
        `./sh.sh 'grep -E " ${t.dataRoot} | /tmp |mounts" /proc/self/mountinfo'`,
        t.cwd,
        t.sandbox,
      ),
    ).toBeNull();
    expect(
      detectUnsafeBashCommand(
        `cat > /tmp/c_remote.py <<'EOF'\nimport os\nprint(os.listdir('${t.dataRoot}'))\nEOF\ncurl -s -X POST http://10.0.0.1/api/run -d "$(cat /tmp/c_remote.py)"`,
        t.cwd,
        t.sandbox,
      ),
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

    // When a custom stopExploringReason (e.g. soft budget rotation) is provided, surface it accurately.
    const pausedTools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      enableBwrap: false,
      shouldStopExploring: () => true,
      stopExploringReason: () => "当前任务已达到软预算并准备重新入列轮转，请停止新操作。",
    });
    const pausedBash = pausedTools.find((tool) => tool.name === "bash")!;
    const pausedRes = await pausedBash.execute(
      "b3b",
      { command: "echo hi" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(pausedRes.isError).toBe(true);
    expect((pausedRes.content[0] as { text: string }).text).toContain("软预算");
    expect((pausedRes.content[0] as { text: string }).text).not.toContain("全部 Goal 已达成");

    // Even a rejected `bash` invocation returns a structured error quickly.
    stopFlag = false;
    const blockedRes = await bashTool.execute(
      "b4",
      { command: "podman images" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(blockedRes.isError).toBe(true);
    expect((blockedRes.content[0] as { text: string }).text).toContain("docker/podman");
    expect(existsSync(join(t.cwd, "local.txt"))).toBe(true);
  });

  it("caps the output a command feeds back into the conversation", async () => {
    const t = setupSandboxTree();
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      enableBwrap: false,
      maxOutputChars: 500,
      defaultBashTimeoutSec: 10,
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    // Long output: the model must not receive all of it, because every later
    // call re-sends the whole transcript. The line is generated by a script
    // rather than a shell loop so the restricted fallback's "no shell control
    // syntax" rule does not reject it before it runs.
    writeFileSync(join(t.cwd, "gen.py"), 'for i in range(1, 401):\n    print("LINE_%d" % i)\n');
    const longRes = await bashTool.execute(
      "o-1",
      { command: "python3 gen.py" },
      undefined,
      undefined,
      undefined as never,
    );
    const longText = (longRes.content[0] as { text: string }).text;
    expect(longText).toContain("输出已截断");
    // The head survives in the inline message, while the full output is spilled to disk.
    expect(longText).toContain("LINE_1");
    expect(longText).not.toContain("LINE_400");
    const spillMatch = longText.match(/完整输出已自动保存至 ([^\s，]+)/);
    expect(spillMatch?.[1]).toBeDefined();
    expect(existsSync(spillMatch![1]!)).toBe(true);
    const spilledContent = readFileSync(spillMatch![1]!, "utf8");
    expect(spilledContent).toContain("LINE_1");
    expect(spilledContent).toContain("LINE_400");

    // Output under the cap is passed through untouched.
    const shortRes = await bashTool.execute(
      "o-2",
      { command: "echo SHORT_OUTPUT" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((shortRes.content[0] as { text: string }).text).toContain("SHORT_OUTPUT");
    expect((shortRes.content[0] as { text: string }).text).not.toContain("输出已截断");
  });

  it("caps the whole command output, not each chunk", async () => {
    const t = setupSandboxTree();
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      enableBwrap: false,
      maxOutputChars: 800,
      defaultBashTimeoutSec: 10,
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    // Output arrives in many chunks; the cap must apply to their sum. Capping
    // per chunk would let a chatty command emit many partial chunks and blow
    // past the limit.
    writeFileSync(join(t.cwd, "chatty.py"), 'for i in range(1, 301):\n    print("CHAT_%d" % i)\n');
    const res = await bashTool.execute(
      "c-1",
      { command: "python3 chatty.py" },
      undefined,
      undefined,
      undefined as never,
    );
    const text = (res.content[0] as { text: string }).text;
    // The body is bounded, and only one truncation notice is emitted.
    expect(text).toContain("输出已截断");
    expect(text.match(/输出已截断/g)?.length).toBe(1);
    const body = text.split("[输出已截断")[0] ?? "";
    expect(body.length).toBeLessThan(1500);
    expect(text).toContain("CHAT_1");
    expect(text).not.toContain("CHAT_300");
  });

  it("refuses to run bash once the run deadline has passed instead of timing out after 1s", async () => {
    const t = setupSandboxTree();

    // Deadline already in the past: the round is over.
    const expired = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      deadlineMs: Date.now() - 5_000,
      defaultBashTimeoutSec: 30,
      maxBashTimeoutSec: 600,
    });
    const expiredBash = expired.find((tool) => tool.name === "bash")!;

    const startedAt = Date.now();
    const res = await expiredBash.execute(
      "d1",
      { command: "sleep 10", timeout: 300 },
      undefined,
      undefined,
      undefined as never,
    );
    expect((res.content[0] as { text: string }).text).toContain("本轮执行时间已到");
    // It must fail fast instead of burning a 1s timeout per command.
    expect(Date.now() - startedAt).toBeLessThan(3_000);

    // A deadline in the future still allows the command to run with a normal
    // (clamped) timeout rather than collapsing to one second.
    const live = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      deadlineMs: Date.now() + 600_000,
      defaultBashTimeoutSec: 30,
      maxBashTimeoutSec: 600,
    });
    const liveBash = live.find((tool) => tool.name === "bash")!;
    const liveRes = await liveBash.execute(
      "d2",
      { command: "cat local.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((liveRes.content[0] as { text: string }).text).toContain("LOCAL_DATA");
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

  it("never runs shell commands unwrapped when kernel isolation is unavailable", async () => {
    const t = setupSandboxTree();
    // `none` means there is no usable isolation at all: refuse rather than run
    // the command on the host, where it could reach sibling Tasks.
    const noneTools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      isolationLayer: "none",
      defaultBashTimeoutSec: 5,
    });
    const noneBash = noneTools.find((tool) => tool.name === "bash")!;
    const noneRes = await noneBash.execute(
      "n-1",
      { command: "echo hi" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(noneRes.isError).toBe(true);
    expect((noneRes.content[0] as { text: string }).text).toContain("隔离层");

    // The restricted fallback keeps a small vetted command set working, but
    // refuses anything that could leave the agent's own directories.
    const fallbackTools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      isolationLayer: "restricted-fallback",
      defaultBashTimeoutSec: 5,
    });
    const fallbackBash = fallbackTools.find((tool) => tool.name === "bash")!;

    const okRes = await fallbackBash.execute(
      "f-1",
      { command: "cat local.txt" },
      undefined,
      undefined,
      undefined as never,
    );
    expect((okRes.content[0] as { text: string }).text).toContain("LOCAL_DATA");

    // Absolute paths outside the workspace are refused.
    const outsideRes = await fallbackBash.execute(
      "f-2",
      { command: `cat ${join(t.otherTaskRoot, "secret.txt")}` },
      undefined,
      undefined,
      undefined as never,
    );
    expect(outsideRes.isError).toBe(true);
    expect((outsideRes.content[0] as { text: string }).text).toMatch(/工作区之外|跨任务/);

    // Commands outside the vetted list are refused.
    const unvettedRes = await fallbackBash.execute(
      "f-3",
      { command: "curl http://example.com" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(unvettedRes.isError).toBe(true);
    expect((unvettedRes.content[0] as { text: string }).text).toContain("受限命令清单");

    // Shell control syntax could smuggle a command past the token check.
    expect(
      isRestrictedFallbackCommandAllowed("cat local.txt | tee out.txt", t.cwd, t.sandbox),
    ).toContain("Shell 控制语法");
    expect(isRestrictedFallbackCommandAllowed("cat $(whoami)", t.cwd, t.sandbox)).toContain(
      "Shell 控制语法",
    );
    // A chained command is still refused, whichever check catches it.
    expect(isRestrictedFallbackCommandAllowed("cat local.txt; id", t.cwd, t.sandbox)).toBeTruthy();
  });

  it("confines sibling Tasks and platform credentials under the Landlock layer", async () => {
    const helper = landlockExecPath();
    if (!helper || !supportsLandlock()) return;
    const t = setupSandboxTree();
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      isolationLayer: "landlock",
      defaultBashTimeoutSec: 10,
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    // The probe builds the protected paths at runtime so that Layer 1's
    // command screening does not reject the command before it reaches the
    // kernel — the point here is what Landlock itself denies.
    writeFileSync(
      join(t.cwd, "ll_probe.py"),
      [
        "import os",
        `data = ${JSON.stringify(t.dataRoot)}`,
        "def probe(path):",
        "    try:",
        "        open(path, 'rb').read(1)",
        "        return 'READABLE'",
        "    except Exception:",
        "        return 'denied'",
        `print('db', probe(os.path.join(data, 'sui' + 'sei.db')))`,
        `print('sib', probe(os.path.join(data, 'tasks', 'task_other', 'secret.txt')))`,
        `print('art', probe(${JSON.stringify(join(t.sharedArtifacts, "shared.txt"))}))`,
        "print('cwd', probe('local.txt'))",
      ].join("\n"),
    );

    const probe = await bashTool.execute(
      "ll-1",
      { command: "python3 ll_probe.py" },
      undefined,
      undefined,
      undefined as never,
    );
    const out = (probe.content[0] as { text: string }).text;
    expect(out).toContain("db denied");
    expect(out).toContain("sib denied");
    expect(out).toContain("art READABLE");
    expect(out).toContain("cwd READABLE");
  });

  it("emits bash execution heartbeats during long-running commands and stops timers on exit", async () => {
    const t = setupSandboxTree();
    const events: string[] = [];
    const tools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      bashHeartbeatIntervalMs: 25,
      onBashActivity: (event) => {
        events.push(event.phase);
      },
    });
    const bashTool = tools.find((tool) => tool.name === "bash")!;

    await bashTool.execute(
      "hb-long",
      { command: "sleep 0.09" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(events[0]).toBe("start");
    expect(events).toContain("heartbeat");
    expect(events[events.length - 1]).toBe("end");

    const countAfterEnd = events.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events.length).toBe(countAfterEnd);
  });

  it("requires explicit allowHostSandbox for isolationLayer='host' while keeping env scrubbing and Layer-1 guards", async () => {
    const t = setupSandboxTree();

    expect(() =>
      wrapSandboxedShellCommand("echo ok", t.cwd, {
        ...t.sandbox,
        isolationLayer: "host",
      }),
    ).toThrow(/allowHostSandbox/);

    const unactivatedTools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      isolationLayer: "host",
    });
    const unactivatedBash = unactivatedTools.find((tool) => tool.name === "bash")!;
    const blockedHostRes = await unactivatedBash.execute(
      "h-0",
      { command: "echo hi" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(blockedHostRes.isError).toBe(true);
    expect((blockedHostRes.content[0] as { text: string }).text).toContain("allowHostSandbox");

    const hostTools = createSandboxedBuiltinTools(t.cwd, {
      ...t.sandbox,
      isolationLayer: "host",
      allowHostSandbox: true,
      defaultBashTimeoutSec: 5,
    });
    const hostBash = hostTools.find((tool) => tool.name === "bash")!;

    const prevToken = process.env["BENCHMARK_TOKEN"];
    process.env["BENCHMARK_TOKEN"] = "secret-bench-tok";
    try {
      const pipeRes = await hostBash.execute(
        "h-1",
        { command: "echo host-pipe-ok | cat; printf 'TOK=%s' \"$BENCHMARK_TOKEN\"" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(pipeRes.isError).toBeFalsy();
      const out = (pipeRes.content[0] as { text: string }).text;
      expect(out).toContain("host-pipe-ok");
      expect(out).toContain("TOK=");
      expect(out).not.toContain("secret-bench-tok");
    } finally {
      if (prevToken === undefined) {
        delete process.env["BENCHMARK_TOKEN"];
      } else {
        process.env["BENCHMARK_TOKEN"] = prevToken;
      }
    }

    // Layer-1 static path guard still blocks framework DB and cross-task paths.
    const dbRes = await hostBash.execute(
      "h-2",
      { command: "cat ../suisei.db" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(dbRes.isError).toBe(true);
    expect((dbRes.content[0] as { text: string }).text).toContain("SQLite");
  });

  it("canonicalizes and deduplicates symlinked sensitive paths for bwrap mounts", async () => {
    const t = setupSandboxTree();
    const realSensitive = join(t.root, "real-run");
    const symSensitive = join(t.root, "var-run");
    const realSock = join(realSensitive, "daemon.sock");
    const realToken = join(realSensitive, "token.txt");
    mkdirSync(realSensitive, { recursive: true });
    writeFileSync(realSock, "sock-placeholder");
    writeFileSync(realToken, "secret-token");
    symlinkSync(realSensitive, symSensitive);

    const symSock = join(symSensitive, "daemon.sock");
    const symToken = join(symSensitive, "token.txt");
    const bwrapArgs = buildBwrapArgs(t.cwd, {
      ...t.sandbox,
      extraBlockedPaths: [symSock, realSock, symToken],
    });

    const canonicalSock = realpathSync(realSock);
    const canonicalToken = realpathSync(realToken);
    expect(bwrapArgs).not.toContain(symSock);
    expect(bwrapArgs).not.toContain(symToken);
    expect(bwrapArgs).toContain(canonicalSock);
    expect(bwrapArgs).toContain(canonicalToken);
    expect(bwrapArgs.filter((a) => a === canonicalSock)).toHaveLength(1);

    // On Debian containers `/var/run -> /run`; neither raw `/var/run/docker.sock`
    // nor duplicate `/run/docker.sock` mount args should appear.
    const dockerSockMounts = bwrapArgs.filter((a) => a.endsWith("/docker.sock"));
    expect(dockerSockMounts.length).toBeLessThanOrEqual(1);
    expect(bwrapArgs).not.toContain("/var/run/docker.sock");

    if (supportsBwrap()) {
      const tools = createSandboxedBuiltinTools(t.cwd, {
        ...t.sandbox,
        isolationLayer: "bwrap",
        extraBlockedPaths: [symSock, realSock, symToken],
        defaultBashTimeoutSec: 5,
      });
      const bashTool = tools.find((tool) => tool.name === "bash")!;
      const res = await bashTool.execute(
        "bw-sym-1",
        { command: `echo bwrap-symlink-ok; cat ${canonicalToken} 2>&1 || true` },
        undefined,
        undefined,
        undefined as never,
      );
      const out = (res.content[0] as { text: string }).text;
      expect(out).toContain("bwrap-symlink-ok");
      expect(out).not.toContain("secret-token");
      expect(out).not.toContain("Can't create file at");
      expect(res.isError, out).toBeFalsy();
    }
  });

  it("persists Pi session JSONL to sessionFile and restores prior messages on resumeSession=true", async () => {
    const t = setupSandboxTree();
    const sessionDir = join(t.taskRoot, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile1 = join(sessionDir, "agent_run1.jsonl");
    const sessionFile2 = join(sessionDir, "agent_run2.jsonl");

    const h1 = await createSubagentSession({
      cwd: t.cwd,
      sessionDir,
      sessionFile: sessionFile1,
      enableWebAccess: false,
      disableAmbientSkills: true,
    });
    try {
      h1.session.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Probe /admin/export in stage 1" }],
        timestamp: Date.now(),
      });
      h1.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Observed 200 OK with X-Debug-Token header" }],
        api: "openai-completions",
        provider: "openai",
        model: "mock",
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    } finally {
      h1.dispose();
    }
    expect(existsSync(sessionFile1)).toBe(true);

    copyFileSync(sessionFile1, sessionFile2);
    const h2 = await createSubagentSession({
      cwd: t.cwd,
      sessionDir,
      sessionFile: sessionFile2,
      resumeSession: true,
      compactOnResume: false,
      enableWebAccess: false,
      disableAmbientSkills: true,
    });
    try {
      expect(h2.resumedMessageCount).toBe(2);
      expect(h2.sessionFile).toBe(sessionFile2);
      expect(JSON.stringify(h2.session.messages)).toContain("Observed 200 OK with X-Debug-Token header");
    } finally {
      h2.dispose();
    }
  }, 30_000);
});
