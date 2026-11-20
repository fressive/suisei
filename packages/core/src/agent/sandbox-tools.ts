import { execFileSync } from "node:child_process";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import {
  access as fsAccess,
  mkdir as fsMkdir,
  open as fsOpen,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type EditOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";

/**
 * Sandboxed built-in tools (`read`, `write`, `edit`, `bash`) for Subagents.
 *
 * Defenses operate in two layers:
 *  1. Always-on Node preflight & canonical realpath guards that keep Subagents
 *     inside their assigned Task workspace / shared artifacts and enforce hard
 *     per-command timeouts + background-daemon prevention.
 *  2. Linux kernel VFS + PID namespace isolation via `bubblewrap` (`bwrap`)
 *     when available, hiding `suisei.db`, logs, framework source, and sibling
 *     Task/Subagent directories at the OS level and binding process lifetimes
 *     with `--die-with-parent`.
 */

export const DEFAULT_BASH_TIMEOUT_SEC = 120;
export const MAX_BASH_TIMEOUT_SEC = 300;

export interface SubagentSandboxOptions {
  /** Root data directory (`<data_root>`). Protected except inside `taskRoot`. */
  dataRoot?: string;
  /** Current Task root (`<data_root>/tasks/<taskId>`). */
  taskRoot?: string;
  /** Task shared artifacts directory (`<taskRoot>/artifacts`). */
  sharedArtifactsDir?: string;
  /** SQLite database file path (also blocks `-wal`, `-shm`, `-journal`). */
  databasePath?: string;
  /** Framework repository root (blocks `packages/` and `docs/`). */
  repoRoot?: string;
  /** Extra directories/files to keep inaccessible to Subagents. */
  extraBlockedPaths?: string[];
  /** Extra shared read-only directories (e.g. Vollection offline bundle/skill) accessible inside the sandbox. */
  extraReadOnlyPaths?: string[];
  /** Default bash command timeout (seconds) when omitted by the caller. */
  defaultBashTimeoutSec?: number;
  /** Hard ceiling on bash command timeout (seconds). */
  maxBashTimeoutSec?: number;
  /** Overall Subagent run deadline (`Date.now()` ms) to clamp command timeouts against. */
  deadlineMs?: number;
  /** Optional predicate returning true once all Task Goals are satisfied. */
  shouldStopExploring?: () => boolean;
  /** Disable or force kernel `bwrap` wrapping; defaults to auto-detect on Linux. */
  enableBwrap?: boolean;
}

let cachedBwrapSupport: boolean | undefined;

/** Probe once whether `bubblewrap` can create a PID+mount namespace here. */
export function supportsBwrap(): boolean {
  if (cachedBwrapSupport !== undefined) return cachedBwrapSupport;
  if (process.platform !== "linux") {
    cachedBwrapSupport = false;
    return false;
  }
  try {
    execFileSync(
      "bwrap",
      [
        "--bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--unshare-pid",
        "--die-with-parent",
        "--",
        "true",
      ],
      { stdio: "ignore", timeout: 2_000 },
    );
    cachedBwrapSupport = true;
  } catch {
    cachedBwrapSupport = false;
  }
  return cachedBwrapSupport;
}

/** Resolve the Suisei repository root when running from a source checkout or `/app`. */
export function detectRepoRoot(): string | undefined {
  let cursor = resolve(import.meta.dirname);
  for (let i = 0; i < 8; i += 1) {
    if (
      existsSync(join(cursor, "packages", "core", "package.json")) &&
      existsSync(join(cursor, "packages", "cli", "package.json"))
    ) {
      return resolveCanonicalPath(cursor);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

/**
 * Resolve `targetPath` cleanly following symlinks even when trailing segments
 * do not exist yet, preventing symlink escapes into protected paths.
 */
export function resolveCanonicalPath(targetPath: string, baseDir?: string): string {
  const raw = baseDir ? resolve(baseDir, targetPath) : resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = raw;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  try {
    realBase = realpathSync(cursor);
  } catch {
    realBase = cursor;
  }
  return missingSegments.length > 0 ? resolve(realBase, ...missingSegments) : realBase;
}

function isPathInside(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function buildResolvedPolicy(cwd: string, sandbox: SubagentSandboxOptions) {
  const realCwd = resolveCanonicalPath(cwd);
  const realTaskRoot = sandbox.taskRoot ? resolveCanonicalPath(sandbox.taskRoot) : undefined;
  const realDataRoot = sandbox.dataRoot ? resolveCanonicalPath(sandbox.dataRoot) : undefined;
  const realSharedArtifacts = sandbox.sharedArtifactsDir
    ? resolveCanonicalPath(sandbox.sharedArtifactsDir)
    : realTaskRoot
      ? resolveCanonicalPath(join(realTaskRoot, "artifacts"))
      : undefined;
  const realWorkspaceParent = realTaskRoot
    ? resolveCanonicalPath(join(realTaskRoot, "workspace"))
    : undefined;
  const realProgressLog = realTaskRoot
    ? resolveCanonicalPath(join(realTaskRoot, "progress.log"))
    : undefined;
  const realDbPath =
    sandbox.databasePath && sandbox.databasePath !== ":memory:"
      ? resolveCanonicalPath(sandbox.databasePath)
      : undefined;
  const realRepoRoot = sandbox.repoRoot ? resolveCanonicalPath(sandbox.repoRoot) : detectRepoRoot();
  const realTmp = resolveCanonicalPath(tmpdir());
  const home = resolveCanonicalPath(homedir());

  const hostSensitiveDirs = [
    join(home, ".suisei"),
    join(home, ".config", "suisei"),
    join(home, ".ctf-agent"),
    join(home, "Code", "ctf-agent"),
    ...(realRepoRoot
      ? [
          join(realRepoRoot, "packages"),
          join(realRepoRoot, "docs"),
          join(realRepoRoot, "package.json"),
          join(realRepoRoot, "pnpm-lock.yaml"),
        ]
      : []),
    ...(sandbox.extraBlockedPaths ?? []).map((p) => resolveCanonicalPath(p)),
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman",
  ].filter(
    (blocked) =>
      // Never block an ancestor that legitimately contains this Subagent's workspace.
      !isPathInside(realCwd, blocked) && !(realTaskRoot && isPathInside(realTaskRoot, blocked)),
  );

  const extraReadOnlyPaths = (sandbox.extraReadOnlyPaths ?? [])
    .filter((p) => Boolean(p && p.trim()))
    .map((p) => resolveCanonicalPath(p));

  return {
    realCwd,
    realTaskRoot,
    realDataRoot,
    realSharedArtifacts,
    realWorkspaceParent,
    realProgressLog,
    realDbPath,
    realRepoRoot,
    realTmp,
    hostSensitiveDirs,
    extraReadOnlyPaths,
  };
}

/** Assert that reading or mutating `targetPath` obeys Subagent sandbox boundaries. */
export function assertSandboxPathAllowed(
  targetPath: string,
  mode: "read" | "write",
  cwd: string,
  sandbox: SubagentSandboxOptions,
): string {
  const target = resolveCanonicalPath(targetPath, cwd);
  const policy = buildResolvedPolicy(cwd, sandbox);

  if (
    policy.realDbPath &&
    (target === policy.realDbPath || target.startsWith(`${policy.realDbPath}-`))
  ) {
    throw new Error(`安全策略拒绝${mode === "write" ? "写入" : "读取"}平台数据库: ${targetPath}`);
  }
  if (/^suisei\.db(?:-wal|-shm|-journal)?$/i.test(basename(target))) {
    throw new Error(`安全策略拒绝访问平台数据库文件: ${targetPath}`);
  }
  const baseName = basename(target);
  if (
    (baseName === "server.log" || baseName === "crash.log") &&
    ((policy.realDataRoot && isPathInside(target, policy.realDataRoot)) ||
      isPathInside(target, resolveCanonicalPath(join(homedir(), ".suisei"))))
  ) {
    throw new Error(`安全策略拒绝访问平台运行日志: ${targetPath}`);
  }

  const insideAllowedReadOnly =
    mode === "read" && policy.extraReadOnlyPaths.some((roPath) => isPathInside(target, roPath));

  if (policy.realDataRoot && isPathInside(target, policy.realDataRoot) && !insideAllowedReadOnly) {
    if (!policy.realTaskRoot || !isPathInside(target, policy.realTaskRoot)) {
      throw new Error(`安全策略拒绝跨任务/越界访问平台数据目录: ${targetPath}`);
    }
    if (
      policy.realWorkspaceParent &&
      isPathInside(target, policy.realWorkspaceParent) &&
      !isPathInside(target, policy.realCwd)
    ) {
      throw new Error(`安全策略拒绝访问并发 Subagent 隔离工作区: ${targetPath}`);
    }
  }

  for (const blocked of policy.hostSensitiveDirs) {
    if (isPathInside(target, blocked)) {
      throw new Error(`安全策略拒绝访问受保护框架或宿主路径: ${targetPath}`);
    }
  }

  if (mode === "write") {
    const insideCwd = isPathInside(target, policy.realCwd);
    const insideSharedArtifacts =
      policy.realSharedArtifacts !== undefined && isPathInside(target, policy.realSharedArtifacts);
    const insideTmp = isPathInside(target, policy.realTmp);
    const isDevNull = target === "/dev/null";
    if (!insideCwd && !insideSharedArtifacts && !insideTmp && !isDevNull) {
      throw new Error(
        `安全策略禁止写入工作区外路径 (${targetPath})；请写入当前工作目录、共享证据目录或临时目录`,
      );
    }
    if (policy.realProgressLog && target === policy.realProgressLog) {
      throw new Error("请通过 `record_progress` 工具记录进度，禁止直接覆写 progress.log");
    }
  }

  return target;
}

const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:SUISEI_|BENCHMARK_|OPENAI_|ANTHROPIC_|MINIMAX_|DEEPSEEK_|GEMINI_|AZURE_OPENAI_|GOOGLE_API|GROQ_|MISTRAL_|XAI_|TOGETHER_|OPENROUTER_|COHERE_|AWS_ACCESS|AWS_SECRET)|(?:_API_KEY|_SECRET_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_BEARER_TOKEN)$/i;

/** Remove framework, platform, and model-provider credentials from Subagent shell env. */
export function scrubSandboxEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    scrubbed[key] = value;
  }
  scrubbed.DEBIAN_FRONTEND ??= "noninteractive";
  scrubbed.GIT_TERMINAL_PROMPT ??= "0";
  return scrubbed;
}

/** Reject obviously unsafe shell invocations before spawning. */
export function detectUnsafeBashCommand(
  command: string,
  cwd: string,
  sandbox: SubagentSandboxOptions,
): string | null {
  if (/(?:^|[;&|(\n])\s*(?:nohup|setsid|disown)(?=$|[;&|\s)])/m.test(command)) {
    return "稳定性限制：禁止使用 `nohup`、`setsid` 或 `disown` 创建脱离控制的后台驻留进程；请直接运行带 timeout 的前台命令。";
  }

  if (
    /(?:^|[;&|(\s])(?:docker|podman)(?:\s+(?:ps|images|inspect|exec|logs|run|cp|network|volume|stats|top|rm|stop|start|kill|build|pull|save))(?=$|[;&|\s)])/m.test(
      command,
    ) ||
    /\/(?:var\/)?run\/(?:docker\.sock|podman)/.test(command)
  ) {
    return "安全策略：禁止访问宿主 docker/podman 容器运行时；容器管理请使用 `container` 工具。";
  }

  const policy = buildResolvedPolicy(cwd, sandbox);
  if (/\bsuisei\.db(?:-wal|-shm|-journal)?\b/i.test(command)) {
    return "安全策略：禁止访问平台 SQLite 数据库文件。";
  }
  if (/(?:\.suisei\/(?:server|crash)\.log|\/\.ctf-agent(?:\/|\b))/i.test(command)) {
    return "安全策略：禁止读取平台日志或外部项目工作区。";
  }
  if (policy.realRepoRoot) {
    const pkgPath = join(policy.realRepoRoot, "packages");
    const docPath = join(policy.realRepoRoot, "docs");
    if (command.includes(pkgPath) || command.includes(docPath)) {
      return "安全策略：禁止读取框架源码与开发者文档。";
    }
  }
  if (command.includes("/app/packages")) {
    return "安全策略：禁止读取框架源码目录。";
  }

  // Catch explicit references to another Task directory inside `<dataRoot>/tasks/<other>`.
  if (policy.realDataRoot && policy.realTaskRoot) {
    const tasksDir = join(policy.realDataRoot, "tasks");
    const taskId = basename(policy.realTaskRoot);
    const escapedTasksDir = tasksDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const taskRefPattern = new RegExp(`${escapedTasksDir}\\/([^/\\s"';|&]+)`, "g");
    for (const match of command.matchAll(taskRefPattern)) {
      const referenced = match[1];
      if (referenced && referenced !== taskId) {
        return `安全策略：禁止跨任务读取其他任务目录 (${referenced})。`;
      }
    }
    const baseDataEscaped = policy.realDataRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rootListPattern = new RegExp(`(?:^|[\\s"'])${baseDataEscaped}\\/?(?:[\\s"';|&]|$)`);
    if (rootListPattern.test(command)) {
      return "安全策略：禁止列举或访问平台数据根目录，请在当前任务工作区内操作。";
    }
  }

  return null;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function buildBwrapArgs(cwd: string, sandbox: SubagentSandboxOptions): string[] {
  const policy = buildResolvedPolicy(cwd, sandbox);
  const args: string[] = [
    "--bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--unshare-pid",
    "--die-with-parent",
  ];

  // Mask platform data root first, then re-expose this Task's own root
  // (plus any explicitly permitted shared read-only directories like Vollection).
  if (policy.realDataRoot && existsSync(policy.realDataRoot)) {
    args.push("--tmpfs", policy.realDataRoot);
    if (policy.realTaskRoot && existsSync(policy.realTaskRoot)) {
      args.push("--bind", policy.realTaskRoot, policy.realTaskRoot);
      if (
        policy.realWorkspaceParent &&
        existsSync(policy.realWorkspaceParent) &&
        isPathInside(policy.realCwd, policy.realWorkspaceParent)
      ) {
        args.push("--tmpfs", policy.realWorkspaceParent);
        args.push("--bind", policy.realCwd, policy.realCwd);
      }
    }
    for (const roPath of policy.extraReadOnlyPaths) {
      if (isPathInside(roPath, policy.realDataRoot) && existsSync(roPath)) {
        args.push("--ro-bind", roPath, roPath);
      }
    }
  } else {
    for (const roPath of policy.extraReadOnlyPaths) {
      if (existsSync(roPath)) {
        args.push("--ro-bind", roPath, roPath);
      }
    }
  }

  if (
    policy.realDbPath &&
    existsSync(policy.realDbPath) &&
    (!policy.realDataRoot || !isPathInside(policy.realDbPath, policy.realDataRoot))
  ) {
    args.push("--ro-bind", "/dev/null", policy.realDbPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = `${policy.realDbPath}${suffix}`;
      if (existsSync(sidecar)) {
        args.push("--ro-bind", "/dev/null", sidecar);
      }
    }
  }

  for (const blocked of policy.hostSensitiveDirs) {
    if (!existsSync(blocked)) continue;
    if (policy.realDataRoot && isPathInside(blocked, policy.realDataRoot)) continue;
    if (blocked.endsWith(".sock") || blocked.endsWith(".json") || blocked.endsWith(".yaml")) {
      args.push("--ro-bind", "/dev/null", blocked);
    } else {
      args.push("--tmpfs", blocked);
    }
  }

  args.push("--chdir", policy.realCwd);
  return args;
}

function clampTimeoutSeconds(
  requestedTimeout: number | undefined,
  sandbox: SubagentSandboxOptions,
): number {
  const defaultSec = Math.max(1, sandbox.defaultBashTimeoutSec ?? DEFAULT_BASH_TIMEOUT_SEC);
  const maxSec = Math.max(defaultSec, sandbox.maxBashTimeoutSec ?? MAX_BASH_TIMEOUT_SEC);
  const desired =
    typeof requestedTimeout === "number" &&
    Number.isFinite(requestedTimeout) &&
    requestedTimeout > 0
      ? requestedTimeout
      : defaultSec;
  const remainingSec =
    sandbox.deadlineMs !== undefined
      ? Math.max(1, Math.ceil((sandbox.deadlineMs - Date.now()) / 1000))
      : Infinity;
  return Math.max(1, Math.min(desired, maxSec, remainingSec));
}

function failTool(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: undefined,
    isError: true,
  };
}

async function detectImageMimeFromHeader(absolutePath: string): Promise<string | undefined> {
  const fh = await fsOpen(absolutePath, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (
      bytesRead >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return "image/png";
    }
    if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
    if (bytesRead >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
      return "image/gif";
    }
    if (
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    if (bytesRead >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
      return "image/bmp";
    }
    return undefined;
  } finally {
    await fh.close();
  }
}

/** Build sandbox-enforced replacements for Pi's `read`, `write`, `edit`, and `bash` tools. */
export function createSandboxedBuiltinTools(
  cwd: string,
  sandbox: SubagentSandboxOptions,
): ToolDefinition[] {
  const checkRead = (absolutePath: string) => {
    assertSandboxPathAllowed(absolutePath, "read", cwd, sandbox);
  };
  const checkWrite = (absolutePath: string) => {
    if (sandbox.shouldStopExploring?.()) {
      throw new Error("全部 Goal 已达成，请立即停止修改文件并输出最终 JSON 总结。");
    }
    assertSandboxPathAllowed(absolutePath, "write", cwd, sandbox);
  };

  const readOps: ReadOperations = {
    access: async (absolutePath) => {
      checkRead(absolutePath);
      await fsAccess(absolutePath, fsConstants.R_OK);
    },
    readFile: async (absolutePath) => {
      checkRead(absolutePath);
      return fsReadFile(absolutePath);
    },
    detectImageMimeType: async (absolutePath) => {
      checkRead(absolutePath);
      return detectImageMimeFromHeader(absolutePath);
    },
    createReadStream: async function* (absolutePath, options) {
      checkRead(absolutePath);
      const handle = await fsOpen(absolutePath, "r");
      try {
        const stats = await handle.stat();
        const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
        for await (const chunk of handle.createReadStream({
          ...(end !== undefined ? { end } : {}),
          signal: options.signal,
          autoClose: false,
        })) {
          yield chunk as Uint8Array;
        }
      } finally {
        await handle.close();
      }
    },
  };

  const writeOps: WriteOperations = {
    mkdir: async (dir) => {
      assertSandboxPathAllowed(dir, "write", cwd, sandbox);
      await fsMkdir(dir, { recursive: true });
    },
    writeFile: async (absolutePath, content) => {
      checkWrite(absolutePath);
      await fsWriteFile(absolutePath, content, "utf-8");
    },
  };

  const editOps: EditOperations = {
    access: async (absolutePath) => {
      checkWrite(absolutePath);
      await fsAccess(absolutePath, fsConstants.R_OK | fsConstants.W_OK);
    },
    readFile: async (absolutePath) => {
      checkRead(absolutePath);
      return fsReadFile(absolutePath);
    },
    writeFile: async (absolutePath, content) => {
      checkWrite(absolutePath);
      await fsWriteFile(absolutePath, content, "utf-8");
    },
  };

  const localBashOps = createLocalBashOperations();
  const useBwrap = sandbox.enableBwrap ?? supportsBwrap();
  const guardedBashOps: BashOperations = {
    exec: async (command, execCwd, opts) => {
      const effectiveCwd = execCwd || cwd;
      const unsafeReason = detectUnsafeBashCommand(command, effectiveCwd, sandbox);
      if (unsafeReason) {
        throw new Error(unsafeReason);
      }
      if (!useBwrap) {
        return localBashOps.exec(command, effectiveCwd, opts);
      }
      const bwrapArgs = buildBwrapArgs(effectiveCwd, sandbox);
      const wrappedCommand = `exec ${["bwrap", ...bwrapArgs, "--", "bash", "-c", command].map(shellQuote).join(" ")}`;
      return localBashOps.exec(wrappedCommand, effectiveCwd, opts);
    },
  };

  const baseBash = createBashToolDefinition(cwd, {
    operations: guardedBashOps,
    spawnHook: (ctx) => ({
      ...ctx,
      env: scrubSandboxEnv(ctx.env),
    }),
  });

  const defaultSec = Math.max(1, sandbox.defaultBashTimeoutSec ?? DEFAULT_BASH_TIMEOUT_SEC);
  const maxSec = Math.max(defaultSec, sandbox.maxBashTimeoutSec ?? MAX_BASH_TIMEOUT_SEC);

  const guardedBash: typeof baseBash = {
    ...baseBash,
    description: `${baseBash.description} Default timeout is ${defaultSec}s; maximum allowed timeout is ${maxSec}s.`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (sandbox.shouldStopExploring?.()) {
        return failTool("全部 Goal 已达成，请立即停止执行新命令并直接输出最终 JSON 总结。");
      }
      const unsafeReason = detectUnsafeBashCommand(params.command, ctx?.cwd || cwd, sandbox);
      if (unsafeReason) {
        return failTool(unsafeReason);
      }
      const timeout = clampTimeoutSeconds(params.timeout, sandbox);
      return baseBash.execute(
        toolCallId,
        { command: params.command, timeout },
        signal,
        onUpdate,
        ctx,
      );
    },
  };

  return [
    createReadToolDefinition(cwd, { operations: readOps }) as unknown as ToolDefinition,
    guardedBash as unknown as ToolDefinition,
    createEditToolDefinition(cwd, { operations: editOps }) as unknown as ToolDefinition,
    createWriteToolDefinition(cwd, { operations: writeOps }) as unknown as ToolDefinition,
  ];
}
