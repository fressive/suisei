import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import { buildDockerExecShellCommand } from "./docker-sandbox.ts";
import { buildLandlockArgs, supportsLandlock } from "./landlock/binary.ts";
import { DEFAULT_MAX_OUTPUT_CHARS, truncateToolOutput } from "./output-truncation.ts";
import type { PossibilitySearchMode } from "../types.ts";

/**
 * Sandboxed built-in tools (`read`, `write`, `edit`, `bash`) for Subagents.
 *
 * Defenses operate in three layers:
 *  1. Always-on Node preflight & canonical realpath guards that keep Subagents
 *     inside their assigned Task workspace / shared artifacts and enforce hard
 *     per-command timeouts + background-daemon prevention.
 *  2. Kernel filesystem isolation via `bubblewrap` (`bwrap`) when it can create
 *     a mount namespace, hiding `suisei.db`, logs, framework source, and sibling
 *     Task/Subagent directories at the OS level.
 *  3. Kernel filesystem isolation via Landlock (`landlock-exec`) when bwrap is
 *     unavailable. Landlock needs no namespace, so it still works inside
 *     restricted containers, and it denies unlisted paths in the kernel — which
 *     covers globbing, relative paths and symlinks that a command-string
 *     blocklist cannot.
 *
 * Layers 2 and 3 are probed at runtime. When neither is available the shell
 * falls back to a restricted command whitelist rather than running unwrapped,
 * and the active layer is reported so the degradation is never silent.
 */

export const DEFAULT_BASH_TIMEOUT_SEC = 180;
export const MAX_BASH_TIMEOUT_SEC = 600;

/**
 * Which filesystem isolation layer the shell commands run under.
 *
 * - `bwrap` — mount namespace isolation via bubblewrap (strongest).
 * - `landlock` — Landlock LSM allowlist (survives restricted containers).
 * - `host` — explicit opt-in unconfined host execution (no kernel fs isolation; keeps env scrubbing + Layer-1 guards).
 * - `restricted-fallback` — no kernel isolation available; only a vetted
 *   subset of commands may run, and only against the agent's own workspace.
 * - `none` — nothing usable; shell commands are refused outright.
 */
export type IsolationLayer =
  | "docker"
  | "bwrap"
  | "landlock"
  | "host"
  | "restricted-fallback"
  | "none";

export interface DockerSandboxBinding {
  /** Lazily ensure the per-task Docker container is running and return its name. */
  ensureContainer: () => Promise<string>;
  /** Pre-resolved container name (used when wrapping synchronously). */
  containerName?: string;
  /** Docker CLI binary (default `"docker"`). */
  dockerBin?: string;
}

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
  /**
   * Per-command character cap for output handed back to the model.
   * Over-long output is cut to its head; the agent is pointed at the file on
   * disk for the rest. Defaults to {@link DEFAULT_MAX_OUTPUT_CHARS}.
   */
  maxOutputChars?: number;
  /** Overall Subagent run deadline (`Date.now()` ms) to clamp command timeouts against. */
  deadlineMs?: number;
  /** Optional predicate returning true once exploration should halt (goals met, paused, stopped, or timed out). */
  shouldStopExploring?: () => boolean;
  /** Optional contextual stop explanation shown instead of the generic Goal-satisfied text when halted for pause/budget/stop. */
  stopExploringReason?: () => string | undefined;
  /**
   * Optional callback invoked when a validated `bash` command starts running,
   * emits streaming output, stays active across heartbeat intervals, or ends.
   */
  onBashActivity?: (event: {
    phase: "start" | "output" | "heartbeat" | "end";
    command: string;
  }) => void;
  /** Interval (ms) between periodic heartbeats while a `bash` command is running (default 30s). */
  bashHeartbeatIntervalMs?: number;
  /** Disable or force kernel `bwrap` wrapping; defaults to auto-detect on Linux. */
  enableBwrap?: boolean;
  /**
   * Force a specific isolation layer instead of probing. `none` refuses shell
   * commands outright; `restricted-fallback` runs them under a vetted command
   * whitelist without kernel isolation; `host` runs without kernel fs isolation
   * and requires explicit `allowHostSandbox: true`.
   */
  isolationLayer?: IsolationLayer;
  /** Explicit activation gate required before `isolationLayer: "host"` can execute unconfined commands. */
  allowHostSandbox?: boolean;
  /** Optional per-Task Docker container sandbox binding (used when `isolationLayer === "docker"` or `sandboxBackend === "docker"`). */
  docker?: DockerSandboxBinding;
  /** Optional target-reachable callback IP injected into sandbox shell env (`SUISEI_CALLBACK_HOST`). */
  callbackHost?: string;
  /** Ordered fallback callback IPs to rotate through when `callbackHost` is unreachable from the target. */
  callbackCandidates?: string[];
  /** Exploration mode (`bfs` tightens repeated-command loop detection to 2 streaks). */
  searchMode?: PossibilitySearchMode;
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
    const probeArgs = [
      "--unshare-user",
      "--bind",
      "/",
      "/",
      // Mount a fresh procfs rather than binding the host one. Binding the
      // host procfs would expose /proc/1/environ — the platform's own
      // environment, including model credentials — to every Subagent.
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--unshare-pid",
      "--die-with-parent",
    ];
    // Include canonical container socket masks in the bwrap capability probe so
    // runtime mounts match probe assumptions and never crash every command later.
    const probedSockets = new Set<string>();
    for (const rawSock of ["/var/run/docker.sock", "/run/docker.sock"]) {
      const realSock = resolveCanonicalPath(rawSock);
      if (!probedSockets.has(realSock) && existsSync(realSock)) {
        probedSockets.add(realSock);
        probeArgs.push("--ro-bind", "/dev/null", realSock);
      }
    }
    probeArgs.push("--", "true");
    execFileSync("bwrap", probeArgs, { stdio: "ignore", timeout: 2_000 });
    cachedBwrapSupport = true;
  } catch {
    cachedBwrapSupport = false;
  }
  return cachedBwrapSupport;
}

/**
 * Determine which isolation layer to run shell commands under.
 *
 * Probed in order of strength. `bwrap` and `landlock` both confine the
 * filesystem in the kernel; `landlock` is the fallback because it does not
 * need namespaces and therefore survives restricted container runtimes.
 */
export function probeIsolationLayer(): IsolationLayer {
  if (supportsBwrap()) return "bwrap";
  if (supportsLandlock()) return "landlock";
  return "restricted-fallback";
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

  const hostSensitiveDirs = Array.from(
    new Set(
      [
        join(home, ".suisei"),
        join(home, ".config", "suisei"),
        // The Pi agent directory holds provider credentials (auth.json) and session
        // state. It is mounted into the runtime container, so it must be masked
        // explicitly — otherwise `--bind / /` exposes it to every Subagent.
        join(home, ".pi"),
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
        ...(sandbox.extraBlockedPaths ?? []),
        "/var/run/docker.sock",
        "/run/docker.sock",
        "/run/podman",
      ].map((p) => resolveCanonicalPath(p)),
    ),
  ).filter(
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
      throw new Error("progress.log 由框架自动维护，请通过 `record_fact` 记录发现，禁止直接覆写 progress.log");
    }
  }

  return target;
}

const SENSITIVE_ENV_KEY_PATTERN =
  /^(?:SUISEI_|BENCHMARK_|OPENAI_|ANTHROPIC_|MINIMAX_|DEEPSEEK_|GEMINI_|AZURE_OPENAI_|GOOGLE_API|GROQ_|MISTRAL_|XAI_|TOGETHER_|OPENROUTER_|COHERE_|AWS_ACCESS|AWS_SECRET)|(?:_API_KEY|_SECRET_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_BEARER_TOKEN)$/i;

const PRESERVED_SUISEI_ENV_KEYS = new Set([
  "SUISEI_CALLBACK_HOST",
  "SUISEI_CALLBACK_PORT",
  "SUISEI_CALLBACK_PORT_ALT",
]);

/** Remove framework, platform, and model-provider credentials from Subagent shell env. */
export function scrubSandboxEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key) && !PRESERVED_SUISEI_ENV_KEYS.has(key)) continue;
    scrubbed[key] = value;
  }
  scrubbed.DEBIAN_FRONTEND ??= "noninteractive";
  scrubbed.GIT_TERMINAL_PROMPT ??= "0";
  return scrubbed;
}

const SAFE_REMOTE_PREFIX_RE =
  /(?:https?:\/\/\S*|\/(?:app|etc|opt|srv|usr|var|tmp|proc|run)\/\S*)$/i;

const LOCAL_FILE_READ_CALL_RE =
  /(?:open|readFile(?:Sync)?|createReadStream|read_text|read_bytes|load|cat|head|tail|less|more|grep|egrep|fgrep|rg|sed|awk|strings|xxd|hexdump|base64|cp|mv|ln|source)\b[\s"'(=<]*$/;

/**
 * Check whether `command` attempts to access a sensitive platform/model credential
 * file (`credentials.json` or `auth.json`) on the host/sandbox filesystem, while
 * allowing target-probing scripts that only embed remote paths or wordlist items.
 */
function referencesProtectedCredentialFile(
  command: string,
  filename: string,
  policy: ReturnType<typeof buildResolvedPolicy>,
): boolean {
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filePattern = new RegExp(`\\b${escaped}\\b`, "gi");
  const matches = Array.from(command.matchAll(filePattern));
  if (matches.length === 0) return false;

  const touchesPlatformLocations =
    /(?:\.suisei\b|\.pi\b|\$HOME\/\.pi|\$SUISEI_HOME\b)/i.test(command) ||
    Boolean(policy.realDataRoot && command.includes(policy.realDataRoot)) ||
    policy.hostSensitiveDirs.some((dir) => command.includes(dir));
  if (touchesPlatformLocations) return true;

  for (const m of matches) {
    const idx = m.index ?? 0;
    const prefix = command.slice(Math.max(0, idx - 80), idx);
    if (SAFE_REMOTE_PREFIX_RE.test(prefix)) {
      continue;
    }
    const charBefore = idx > 0 ? command[idx - 1] : "";
    const charAfter = command[idx + filename.length] ?? "";
    const isQuotedLiteral =
      (charBefore === "'" || charBefore === '"') &&
      charAfter === charBefore &&
      !LOCAL_FILE_READ_CALL_RE.test(command.slice(Math.max(0, idx - 48), idx));
    if (isQuotedLiteral) {
      continue;
    }
    return true;
  }

  return false;
}

const LOCAL_FS_DIR_OR_EXEC_API_RE =
  /\b(?:os\.(?:listdir|walk|scandir|stat|lstat)|glob\.i?glob|fs\.(?:readdir|readFile|stat|lstat)|Path\(|readdirSync|readFileSync)\b|(?:^|[;&|(\s])(?:ls|find|cd|pushd|tree|du|sqlite3|tar)(?=$|[\s;&|])/m;

const HEREDOC_LOCAL_EXEC_RE =
  /(?:^|[;&|(\s])(?:python[23]?|node|bash|sh|dash|zsh|php|perl|ruby|source|\.)\s+[^\n]*\/tmp\/|chmod\s+\+x\s/m;

function findHeredocBodySpans(command: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const headerRe = /<<[-~]?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n/g;
  for (const m of command.matchAll(headerRe)) {
    const bodyStart = (m.index ?? 0) + m[0].length;
    const tag = m[2]!;
    const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const closeRe = new RegExp(`(?:^|\\n)[ \\t]*${escapedTag}(?=\\r?\\n|$)`, "g");
    closeRe.lastIndex = bodyStart;
    const closeMatch = closeRe.exec(command);
    const bodyEnd = closeMatch ? closeMatch.index : command.length;
    spans.push({ start: bodyStart, end: bodyEnd });
  }
  return spans;
}

function isQuotedRegexAlternationForSearch(
  command: string,
  matchStart: number,
  matchEnd: number,
): boolean {
  for (const quoteChar of ['"', "'"]) {
    const openIdx = command.lastIndexOf(quoteChar, matchStart - 1);
    const closeIdx = command.indexOf(quoteChar, matchEnd);
    if (openIdx === -1 || closeIdx === -1) continue;
    const inside = command.slice(openIdx + 1, closeIdx);
    if (inside.includes("\n") || !inside.includes("|")) continue;
    const beforeQuote = command.slice(Math.max(0, openIdx - 32), openIdx);
    if (/(?:grep|egrep|rg)\b[^;\n]*$/.test(beforeQuote)) {
      return true;
    }
  }
  return false;
}

function isInsideSafeHttpForLoopList(
  command: string,
  matchStart: number,
  matchEnd: number,
  dataRoot: string,
): boolean {
  const lineStart = command.lastIndexOf("\n", matchStart - 1) + 1;
  const lineEndRaw = command.indexOf("\n", matchEnd);
  const lineEnd = lineEndRaw === -1 ? command.length : lineEndRaw;
  const line = command.slice(lineStart, lineEnd);
  const offsetInLine = matchStart - lineStart;

  const forHeaderRe = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+)/g;
  for (const m of line.matchAll(forHeaderRe)) {
    const listStart = (m.index ?? 0) + m[0].indexOf(m[2]!);
    const listEnd = listStart + m[2]!.length;
    if (offsetInLine < listStart || offsetInLine > listEnd) continue;
    const varName = m[1]!;
    const items = m[2]!.trim().split(/\s+/);
    const pathItems = items.filter((item) => item.startsWith("/"));
    if (pathItems.length < 2) continue;
    const hasHttpClient = /(?:https?:\/\/|\b(?:curl|wget)\b)/i.test(command);
    if (!hasHttpClient) continue;
    const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const fsVarRef = new RegExp(
      `\\b(?:ls|find|cd|pushd|tree|du|stat|cat|head|tail|grep|rg|awk|sed|cp|mv|rm|tar|sqlite3)\\b[^;\\n]*\\$(?:\\{${escapedVar}\\}|${escapedVar}\\b)`,
    );
    if (fsVarRef.test(command)) continue;
    const escapedRoot = dataRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(
        `\\b(?:ls|find|cd|pushd|tree|du|stat|cat|head|tail|grep|rg|tar|sqlite3)\\b[^;\\n]*${escapedRoot}(?:\\/|[\\s"';|&]|$)`,
      ).test(command)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Determine whether references to the root path itself (e.g. `/data` or `/data/`)
 * actually attempt local host filesystem inspection/listing rather than harmlessly
 * naming a remote web path (`/data/`), a `grep -E` pattern, or an HTTP-uploaded payload.
 */
function isUnsafeDataRootAccess(command: string, dataRoot: string): boolean {
  const escapedRoot = dataRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rootRefPattern = new RegExp(
    `(?:^|[\\s"'=(\\[,])(${escapedRoot}\\/?)(?=$|[\\s"';|&)\\],])`,
    "g",
  );
  const matches = Array.from(command.matchAll(rootRefPattern));
  if (matches.length === 0) return false;

  const heredocSpans = findHeredocBodySpans(command);
  const uploadsPayloadViaHttp =
    heredocSpans.length > 0 &&
    /(?:https?:\/\/|\b(?:curl|wget)\b)/i.test(command) &&
    !HEREDOC_LOCAL_EXEC_RE.test(command);

  const hasHttpProbing =
    /(?:https?:\/\/|\b(?:curl|wget|requests|httpx|urllib|aiohttp|fetch)\b)/i.test(command);
  const hasLocalFsApi = LOCAL_FS_DIR_OR_EXEC_API_RE.test(command);

  for (const m of matches) {
    const token = m[1]!;
    const fullIndex = m.index ?? 0;
    const matchStart = fullIndex + m[0].indexOf(token);
    const matchEnd = matchStart + token.length;

    if (
      uploadsPayloadViaHttp &&
      heredocSpans.some((span) => matchStart >= span.start && matchEnd <= span.end)
    ) {
      continue;
    }

    if (isQuotedRegexAlternationForSearch(command, matchStart, matchEnd)) {
      continue;
    }

    if (isInsideSafeHttpForLoopList(command, matchStart, matchEnd, dataRoot)) {
      continue;
    }

    const charBefore = matchStart > 0 ? command[matchStart - 1] : "";
    const charAfter = command[matchEnd] ?? "";
    const isQuotedLiteral =
      (charBefore === "'" || charBefore === '"') &&
      charAfter === charBefore &&
      !LOCAL_FILE_READ_CALL_RE.test(command.slice(Math.max(0, matchStart - 48), matchStart));
    if (isQuotedLiteral && hasHttpProbing && !hasLocalFsApi) {
      continue;
    }

    return true;
  }

  return false;
}

/** Reject obviously unsafe shell invocations before spawning (local modes only; Docker containers isolate the filesystem directly). */
export function detectUnsafeBashCommand(
  command: string,
  cwd: string,
  sandbox: SubagentSandboxOptions,
): string | null {
  if (resolveActiveIsolationLayer(sandbox) === "docker") {
    return null;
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
  if (referencesProtectedCredentialFile(command, "credentials.json", policy)) {
    return "安全策略：禁止访问平台凭据文件。";
  }
  if (referencesProtectedCredentialFile(command, "auth.json", policy)) {
    return "安全策略：禁止访问模型凭据文件。";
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
    // A relative path after `cd <repoRoot>` reaches the same files without ever
    // spelling out the absolute path, so block the relative spellings too.
    if (
      /(^|[\s;&|])cd\s+[^\s;&|]*(suisei|ctf-agent)[\s;&|]/.test(command) ||
      /(^|[\s;&|])(cat|ls|head|tail|grep|find|sed|awk|cp|tar|xxd|strings)\s+(\.\/)?(packages|docs)\b/.test(
        command,
      )
    ) {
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
    if (isUnsafeDataRootAccess(command, policy.realDataRoot)) {
      return "安全策略：禁止列举或访问平台数据根目录，请在当前任务工作区内操作。";
    }
    // Listing the Task directory itself reaches every sibling Task, even though
    // no individual Task id is named. Block that directory outright — but only
    // when it is addressed directly, not as a prefix of this Task's own paths.
    const escapedTasksDirEnd = tasksDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tasksDirDirectPattern = new RegExp(
      `(?:^|[\\s"'])cd\\s+${escapedTasksDirEnd}(?:\\s|$|[;&|])`,
    );
    const tasksDirRecursivePattern = new RegExp(
      `(?:^|[\\s"'])(?:find|ls|tree|du)\\s+(?:-[^\\s]+\\s+)*${escapedTasksDirEnd}(?:\\s|$|[;&|])`,
    );
    if (tasksDirDirectPattern.test(command) || tasksDirRecursivePattern.test(command)) {
      return "安全策略：禁止列举或访问平台任务目录，请在当前任务工作区内操作。";
    }
  }

  // Any absolute path that resolves inside the platform data root but outside
  // this Task's own directories is off limits. Checking the resolved path — not
  // the literal text — also catches glob forms such as `/data/sui*.db`, which a
  // literal-name check would miss.
  for (const token of extractPathLikeTokens(command)) {
    if (!token.startsWith("/")) continue;
    // A glob cannot be resolved to a single path; compare its literal prefix.
    const globIndex = token.search(/[*?[\]]/);
    const prefix = globIndex >= 0 ? token.slice(0, globIndex) : token;
    if (!policy.realDataRoot) continue;
    const resolvedPrefix = resolveCanonicalPath(prefix, cwd);
    if (!isPathInside(resolvedPrefix, policy.realDataRoot)) continue;
    if (policy.realTaskRoot && isPathInside(resolvedPrefix, policy.realTaskRoot)) continue;
    if (
      resolvedPrefix === policy.realDataRoot &&
      !isUnsafeDataRootAccess(command, policy.realDataRoot)
    ) {
      continue;
    }
    return `安全策略：禁止跨任务/越界访问平台数据目录: ${token}`;
  }

  return null;
}

/**
 * Extract absolute path-like tokens from a shell command.
 *
 * Deliberately simple: it looks for slash-prefixed words and strips trailing
 * punctuation, which is enough to spot the paths a command would open.
 */
function extractPathLikeTokens(command: string): string[] {
  const matches = command.match(/\/[^\s"';|&<>()]+/g);
  if (!matches) return [];
  return matches.map((token) => token.replace(/[.,:;]+$/, ""));
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildBwrapArgs(cwd: string, sandbox: SubagentSandboxOptions): string[] {
  const policy = buildResolvedPolicy(cwd, sandbox);
  const args: string[] = [
    "--unshare-user",
    "--bind",
    "/",
    "/",
    // A fresh procfs, so the Subagent sees only its own PID namespace and
    // cannot read the platform process environment.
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

  const mountedSensitive = new Set<string>();
  for (const rawBlocked of policy.hostSensitiveDirs) {
    const blocked = resolveCanonicalPath(rawBlocked);
    if (mountedSensitive.has(blocked)) continue;
    mountedSensitive.add(blocked);
    if (!existsSync(blocked)) continue;
    if (policy.realDataRoot && isPathInside(blocked, policy.realDataRoot)) continue;
    let isDir = false;
    try {
      isDir = statSync(blocked).isDirectory();
    } catch {
      isDir = !(blocked.endsWith(".sock") || blocked.endsWith(".json") || blocked.endsWith(".yaml"));
    }
    if (!isDir) {
      args.push("--ro-bind", "/dev/null", blocked);
    } else {
      args.push("--tmpfs", blocked);
    }
  }

  args.push("--chdir", policy.realCwd);
  return args;
}

/**
 * Whether a directory may be granted to the Landlock allowlist.
 *
 * Landlock rules are additive, so granting a directory grants everything below
 * it. A directory that *contains* protected content must therefore never be
 * granted — otherwise the protection is void. This happens in practice when
 * the data root lives under the temp directory (`/tmp`), which is the default
 * for a locally hosted runtime.
 */
function isLandlockGrantable(dir: string, policy: ReturnType<typeof buildResolvedPolicy>): boolean {
  if (policy.realDataRoot && isPathInside(policy.realDataRoot, dir)) return false;
  if (policy.realDbPath && isPathInside(policy.realDbPath, dir)) return false;
  for (const blocked of policy.hostSensitiveDirs) {
    if (isPathInside(blocked, dir)) return false;
  }
  return true;
}

/**
 * Directories the shell may read (system tooling, this Task's own files).
 *
 * Landlock rules are additive, so granting a directory grants everything below
 * it. Only the directories that genuinely need to be reachable are listed —
 * notably the platform data root is never granted, which is what keeps sibling
 * Task workspaces, the platform database and the credential store out of reach.
 */
function buildLandlockReadOnlyDirs(cwd: string, sandbox: SubagentSandboxOptions): string[] {
  const policy = buildResolvedPolicy(cwd, sandbox);
  const dirs = new Set<string>();

  // System tooling and shared runtime data.
  for (const dir of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"]) {
    if (existsSync(dir) && isLandlockGrantable(dir, policy)) dirs.add(dir);
  }
  // The agent needs to see its own process metadata (tools commonly read
  // /proc/self/*), but not other processes: /proc/1/environ would leak the
  // platform's environment, including model credentials.
  for (const dir of ["/proc/self", "/proc/thread-self"]) {
    if (existsSync(dir) && isLandlockGrantable(dir, policy)) dirs.add(dir);
  }
  // The agent's own working directory and its Task's shared artifacts.
  if (policy.realCwd) dirs.add(policy.realCwd);
  if (policy.realSharedArtifacts && existsSync(policy.realSharedArtifacts)) {
    dirs.add(policy.realSharedArtifacts);
  }
  // Explicitly permitted shared read-only bundles (e.g. the Vollection corpus).
  for (const roPath of policy.extraReadOnlyPaths) {
    if (existsSync(roPath) && isLandlockGrantable(roPath, policy)) dirs.add(roPath);
  }
  return [...dirs];
}

/** Directories the shell may write to. */
function buildLandlockReadWriteDirs(cwd: string, sandbox: SubagentSandboxOptions): string[] {
  const policy = buildResolvedPolicy(cwd, sandbox);
  const dirs = new Set<string>();
  if (policy.realCwd) dirs.add(policy.realCwd);
  if (policy.realSharedArtifacts && existsSync(policy.realSharedArtifacts)) {
    dirs.add(policy.realSharedArtifacts);
  }
  // The temp directory is a normal scratch space — but only when it does not
  // contain the platform data root, in which case granting it would hand out
  // the whole data tree.
  if (policy.realTmp && existsSync(policy.realTmp) && isLandlockGrantable(policy.realTmp, policy)) {
    dirs.add(policy.realTmp);
  }
  return [...dirs];
}

/**
 * Commands that may run when no kernel isolation is available.
 *
 * This is a last-resort fallback, not a security boundary: it exists so a
 * misconfigured runtime degrades to "much less capable" rather than
 * "no isolation at all". Every entry is a tool whose usefulness does not
 * depend on reaching outside the agent's workspace.
 */
const RESTRICTED_FALLBACK_COMMANDS = new Set([
  "awk",
  "bash",
  "cat",
  "chmod",
  "cksum",
  "cp",
  "cut",
  "diff",
  "dirname",
  "du",
  "echo",
  "file",
  "find",
  "grep",
  "head",
  "jq",
  "ls",
  "mkdir",
  "mv",
  "nl",
  "od",
  "printf",
  "python3",
  "readelf",
  "realpath",
  "rm",
  "sed",
  "sha1sum",
  "sha256sum",
  "sort",
  "stat",
  "strings",
  "tail",
  "tee",
  "touch",
  "tr",
  "uniq",
  "wc",
  "which",
  "xxd",
]);

/** Shell metacharacters that can chain a command past a first-token check. */
const SHELL_CONTROL_PATTERN = /[;&|`$(){}<>]|\$\(|\|\|/;

/**
 * Decide whether a command is safe to run without kernel isolation.
 *
 * Conservative by design: anything with shell control syntax, a redirect
 * outside the workspace, or a path that leaves the agent's own directories is
 * refused. Absolute paths are only allowed when they point inside the agent's
 * workspace, its shared artifacts or the temp directory.
 */
export function isRestrictedFallbackCommandAllowed(
  command: string,
  cwd: string,
  sandbox: SubagentSandboxOptions,
): string | null {
  const policy = buildResolvedPolicy(cwd, sandbox);
  const trimmed = command.trim();
  if (!trimmed) return "降级模式禁止执行空命令。";

  // Split on the separators we allow (&& / || / ;) and inspect each segment.
  const segments = trimmed.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  for (const segment of segments) {
    // Shell control syntax can smuggle in commands the token check never sees.
    if (SHELL_CONTROL_PATTERN.test(segment)) {
      return "降级模式禁止使用管道、重定向或命令替换等 Shell 控制语法。";
    }
    const tokens = segment.trim().split(/\s+/);
    const head = tokens[0] ?? "";
    const base = head.split("/").pop() ?? head;
    if (!RESTRICTED_FALLBACK_COMMANDS.has(base)) {
      return `降级模式仅允许受限命令清单内的程序，拒绝执行 ${base}。`;
    }
    // Reject arguments that reach outside the agent's own directories.
    for (const token of tokens.slice(1)) {
      if (!token.startsWith("/")) continue;
      const resolved = resolveCanonicalPath(token, cwd);
      const insideCwd = isPathInside(resolved, policy.realCwd);
      const insideArtifacts =
        policy.realSharedArtifacts !== undefined &&
        isPathInside(resolved, policy.realSharedArtifacts);
      const insideTmp = isPathInside(resolved, policy.realTmp);
      if (!insideCwd && !insideArtifacts && !insideTmp) {
        return `降级模式禁止访问工作区之外的路径: ${token}`;
      }
    }
  }
  return null;
}

/**
 * Seconds still available before the Subagent's run deadline.
 *
 * Returns `0` once the deadline has passed — the caller must refuse to run
 * anything rather than start a command that cannot finish.
 */
function remainingDeadlineSeconds(sandbox: SubagentSandboxOptions): number {
  if (sandbox.deadlineMs === undefined) return Infinity;
  return Math.ceil((sandbox.deadlineMs - Date.now()) / 1000);
}

/**
 * Effective timeout for a bash command, in seconds.
 *
 * Returns `0` when the run deadline has already passed. The old behaviour
 * floored the remaining budget at 1 second, so an expired round kept running
 * every command with a 1s budget and reported `Command timed out after 1
 * seconds` — which reads like "the command needs more time" and invites the
 * agent to retry with a longer timeout that can never help.
 */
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
  const remainingSec = remainingDeadlineSeconds(sandbox);
  if (remainingSec <= 0) return 0;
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

export function resolveActiveIsolationLayer(sandbox: SubagentSandboxOptions): IsolationLayer {
  if (sandbox.isolationLayer) return sandbox.isolationLayer;
  if (sandbox.docker) return "docker";
  if (sandbox.enableBwrap === true) return "bwrap";
  if (sandbox.enableBwrap === false) {
    return supportsLandlock() ? "landlock" : "restricted-fallback";
  }
  return probeIsolationLayer();
}

/**
 * Wrap a validated shell command in the resolved sandbox isolation layer
 * (`docker`, `bwrap`, `landlock`, or `restricted-fallback`).
 */
export function wrapSandboxedShellCommand(
  command: string,
  cwd: string,
  sandbox: SubagentSandboxOptions,
  layer = resolveActiveIsolationLayer(sandbox),
  options?: { containerName?: string; timeoutSec?: number },
): { layer: IsolationLayer; wrappedCommand: string } {
  if (layer === "none") {
    throw new Error("沙箱隔离不可用，拒绝执行 Shell 命令。");
  }
  if (layer === "docker") {
    const containerName = options?.containerName ?? sandbox.docker?.containerName;
    if (!containerName) {
      throw new Error("Docker 沙盒容器尚未初始化。");
    }
    return {
      layer,
      wrappedCommand: buildDockerExecShellCommand({
        containerName,
        cwd,
        command,
        ...(sandbox.docker?.dockerBin ? { dockerBin: sandbox.docker.dockerBin } : {}),
        ...(options?.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
      }),
    };
  }
  if (layer === "host") {
    if (!sandbox.allowHostSandbox) {
      throw new Error(
        "安全策略：未显式激活 Host 放开模式 (allowHostSandbox)，禁止在无内核隔离下执行 Shell 命令。",
      );
    }
    const fsizeCappedCommand = `ulimit -f 262144 2>/dev/null || true\n${command}`;
    return { layer, wrappedCommand: fsizeCappedCommand };
  }
  if (layer === "restricted-fallback") {
    const fallbackReason = isRestrictedFallbackCommandAllowed(command, cwd, sandbox);
    if (fallbackReason) throw new Error(fallbackReason);
    return { layer, wrappedCommand: command };
  }
  if (layer === "landlock") {
    const landlockArgs = buildLandlockArgs(
      command,
      buildLandlockReadOnlyDirs(cwd, sandbox),
      buildLandlockReadWriteDirs(cwd, sandbox),
    );
    return { layer, wrappedCommand: `exec ${landlockArgs.map(shellQuote).join(" ")}` };
  }
  const bwrapArgs = buildBwrapArgs(cwd, sandbox);
  const fsizeCappedCommand = `ulimit -f 262144 2>/dev/null || true\n${command}`;
  const wrappedCommand = `exec ${["bwrap", ...bwrapArgs, "--", "bash", "-c", fsizeCappedCommand].map(shellQuote).join(" ")}`;
  return { layer, wrappedCommand };
}

const DEFAULT_LOOP_REPEAT_THRESHOLD = 3;

/**
 * Normalize a shell command into an attack-pattern skeleton for per-agent
 * loop detection (`BashLoopDetector`). Strips volatile host/IP/port/numeric/hex
 * tokens while preserving binary names, scripts, subcommands, and URL paths.
 */
export function normalizeBashLoopSignature(command: string): string {
  const collapsed = command
    .replace(/#[^\n]*/g, " ")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, "<HOST>")
    .replace(/(https?:\/\/[^\s"'/;?]+)(?::\d{1,5})?/gi, "$1")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<HEX>")
    .replace(/([=?&/,])\d+\b/g, "$1<N>")
    .replace(/(?:^|\s)\d+(?=\s|$)/g, " <N>")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > 220 ? collapsed.slice(0, 220) : collapsed;
}

/**
 * Produce a coarse fingerprint of a command's stdout/stderr so repeating the
 * same failing probe against incrementing IDs/offsets is detected cleanly.
 */
export function normalizeBashOutputFingerprint(text: string, isError?: boolean): string {
  const stripped = text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TS>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, "<HOST>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<HEX>")
    .replace(/\b\d+\b/g, "<N>")
    .replace(/\s+/g, " ")
    .trim();
  const sample = stripped.slice(0, 240);
  return `${isError ? "err" : "ok"}:${sample}`;
}

/**
 * Lightweight per-Subagent loop detector (inspired by CHYing ABANDON).
 * Resets whenever the agent writes/edits local files so script iteration cycles
 * are never penalized, while alerting on consecutive no-progress repetitions.
 */
export class BashLoopDetector {
  private lastSignature = "";
  private lastOutputFingerprint = "";
  private streak = 0;
  private readonly threshold: number;

  constructor(threshold = DEFAULT_LOOP_REPEAT_THRESHOLD) {
    this.threshold = Math.max(2, Math.floor(threshold));
  }

  /** Reset streak after the agent edits/writes scripts or artifacts. */
  reset(): void {
    this.lastSignature = "";
    this.lastOutputFingerprint = "";
    this.streak = 0;
  }

  recordBash(
    command: string,
    outputText: string,
    isError?: boolean,
  ): { repeated: boolean; streak: number; signature: string } {
    const signature = normalizeBashLoopSignature(command);
    const outputFingerprint = normalizeBashOutputFingerprint(outputText, isError);
    if (
      signature.length > 0 &&
      signature === this.lastSignature &&
      outputFingerprint === this.lastOutputFingerprint
    ) {
      this.streak += 1;
    } else {
      this.lastSignature = signature;
      this.lastOutputFingerprint = outputFingerprint;
      this.streak = 1;
    }
    return {
      repeated: this.streak >= this.threshold,
      streak: this.streak,
      signature,
    };
  }
}

/** Build sandbox-enforced replacements for Pi's `read`, `write`, `edit`, and `bash` tools. */
export function createSandboxedBuiltinTools(
  cwd: string,
  sandbox: SubagentSandboxOptions,
): ToolDefinition[] {
  const loopDetector =
    sandbox.searchMode === "bfs" ? new BashLoopDetector(2) : new BashLoopDetector();
  const resolveStopMessage = (fallback: string): string =>
    sandbox.stopExploringReason?.()?.trim() || fallback;
  const checkRead = (absolutePath: string) => {
    assertSandboxPathAllowed(absolutePath, "read", cwd, sandbox);
  };
  const checkWrite = (absolutePath: string) => {
    if (sandbox.shouldStopExploring?.()) {
      throw new Error(resolveStopMessage("全部 Goal 已达成，请立即停止修改文件并输出最终 JSON 总结。"));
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
      loopDetector.reset();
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
      loopDetector.reset();
    },
  };

  const localBashOps = createLocalBashOperations();
  const maxOutputChars = Math.max(0, sandbox.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
  const activeLayer = resolveActiveIsolationLayer(sandbox);

  const guardedBashOps: BashOperations = {
    exec: async (command, execCwd, opts) => {
      const effectiveCwd = execCwd || cwd;
      const unsafeReason = detectUnsafeBashCommand(command, effectiveCwd, sandbox);
      if (unsafeReason) {
        throw new Error(unsafeReason);
      }
      /*
       * Cap what the command feeds back into the conversation. Every later
       * model call re-sends the whole transcript, so a long output is billed
       * again on every remaining call of this agent.
       *
       * Output arrives in chunks, so the cap has to be applied to the whole
       * command's output, not per chunk — capping each chunk separately would
       * let a chatty command emit many truncated chunks and defeat the cap.
       * Chunks are therefore buffered: the first ones pass through, and once
       * the budget is spent the rest is dropped and replaced by one notice.
       */
      let outputChars = 0;
      let truncationNoticeSent = false;
      const headChunks: Buffer[] = [];
      let spillPath: string | undefined;
      let spillBytes = 0;
      const MAX_SPILL_BYTES = 512 * 1024;
      const appendSpillChunk = (chunk: Buffer): void => {
        if (!spillPath || spillBytes >= MAX_SPILL_BYTES) return;
        const roomBytes = MAX_SPILL_BYTES - spillBytes;
        const slice = chunk.length <= roomBytes ? chunk : chunk.subarray(0, roomBytes);
        try {
          appendFileSync(spillPath, slice);
          spillBytes += slice.length;
        } catch {
          // Best-effort spillover persistence.
        }
      };
      const ensureSpilloverFile = (currentChunk: Buffer): string | undefined => {
        if (spillPath) {
          appendSpillChunk(currentChunk);
          return spillPath;
        }
        const policy = buildResolvedPolicy(effectiveCwd, sandbox);
        const spillDir = policy.realSharedArtifacts ?? policy.realCwd;
        if (!spillDir) return undefined;
        try {
          mkdirSync(spillDir, { recursive: true });
          const candidatePath = join(
            spillDir,
            `bash-output-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`,
          );
          writeFileSync(candidatePath, "");
          spillPath = candidatePath;
          for (const prev of headChunks) {
            appendSpillChunk(prev);
          }
          headChunks.length = 0;
          appendSpillChunk(currentChunk);
          return spillPath;
        } catch {
          return undefined;
        }
      };
      const cappedOpts = {
        ...opts,
        onData: (data: Buffer) => {
          if (!opts.onData) return;
          if (maxOutputChars <= 0) {
            opts.onData(data);
            return;
          }
          const raw = data.toString("utf8");
          if (outputChars >= maxOutputChars) {
            const savedPath = ensureSpilloverFile(data);
            if (!truncationNoticeSent) {
              truncationNoticeSent = true;
              const locationHint = savedPath
                ? `完整输出已自动保存至 ${savedPath}，可用 read 或 rg 按需检索。`
                : "完整输出请写入 artifacts/ 后用 read 读取。";
              opts.onData(
                Buffer.from(
                  `\n\n[输出已截断：超过 ${maxOutputChars} 字符上限，后续输出已丢弃。${locationHint}]`,
                  "utf8",
                ),
              );
            }
            return;
          }
          const room = maxOutputChars - outputChars;
          if (raw.length <= room) {
            outputChars += raw.length;
            headChunks.push(Buffer.from(data));
            opts.onData(data);
            return;
          }
          // This chunk crosses the limit: keep the head, spill the full stream to disk, then close the inline stream.
          outputChars = maxOutputChars;
          const savedPath = ensureSpilloverFile(data);
          const { text } = truncateToolOutput(raw, room, savedPath ? { savedPath } : undefined);
          opts.onData(Buffer.from(text, "utf8"));
          truncationNoticeSent = true;
        },
      };
      let containerName: string | undefined;
      if (activeLayer === "docker") {
        if (!sandbox.docker) {
          throw new Error("Docker 沙盒模式未绑定容器管理器。");
        }
        containerName = await sandbox.docker.ensureContainer();
      }
      const rawTimeout = (opts as { timeout?: number }).timeout;
      const effectiveTimeoutSec = clampTimeoutSeconds(rawTimeout, sandbox);
      if (effectiveTimeoutSec === 0) {
        throw new Error(
          "本轮执行时间已到，已拒绝执行新命令。请立即停止探索，输出最终 JSON 总结（含已落地的 Fact）。",
        );
      }
      const { wrappedCommand } = wrapSandboxedShellCommand(
        command,
        effectiveCwd,
        sandbox,
        activeLayer,
        {
          ...(containerName ? { containerName } : {}),
          ...(activeLayer === "docker" ? { timeoutSec: effectiveTimeoutSec } : {}),
        },
      );
      return localBashOps.exec(wrappedCommand, effectiveCwd, cappedOpts);
    },
  };

  const baseBash = createBashToolDefinition(cwd, {
    operations: guardedBashOps,
    spawnHook: (ctx) => {
      const env = scrubSandboxEnv(ctx.env);
      if (sandbox.callbackHost) {
        env.SUISEI_CALLBACK_HOST = sandbox.callbackHost;
      }
      return {
        ...ctx,
        env,
      };
    },
  });

  const defaultSec = Math.max(1, sandbox.defaultBashTimeoutSec ?? DEFAULT_BASH_TIMEOUT_SEC);
  const maxSec = Math.max(defaultSec, sandbox.maxBashTimeoutSec ?? MAX_BASH_TIMEOUT_SEC);

  const guardedBash: typeof baseBash = {
    ...baseBash,
    description: `${baseBash.description} Default timeout is ${defaultSec}s; maximum allowed timeout is ${maxSec}s.`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (sandbox.shouldStopExploring?.()) {
        return failTool(
          resolveStopMessage("全部 Goal 已达成，请立即停止执行新命令并直接输出最终 JSON 总结。"),
        );
      }
      const unsafeReason = detectUnsafeBashCommand(params.command, ctx?.cwd || cwd, sandbox);
      if (unsafeReason) {
        return failTool(unsafeReason);
      }
      if (activeLayer === "none") {
        return failTool(
          "安全策略：当前运行环境没有可用的文件系统隔离层，已拒绝执行 Shell 命令。" +
            "请检查 bubblewrap / landlock-exec 是否可用。",
        );
      }
      if (activeLayer === "host" && !sandbox.allowHostSandbox) {
        return failTool(
          "安全策略：未显式激活 Host 放开模式 (allowHostSandbox)，禁止在无内核隔离下执行 Shell 命令。",
        );
      }
      if (activeLayer === "restricted-fallback") {
        const fallbackReason = isRestrictedFallbackCommandAllowed(
          params.command,
          ctx?.cwd || cwd,
          sandbox,
        );
        if (fallbackReason) return failTool(fallbackReason);
      }
      const timeout = clampTimeoutSeconds(params.timeout, sandbox);
      if (timeout === 0) {
        return failTool(
          "本轮执行时间已到，已拒绝执行新命令。请立即停止探索，输出最终 JSON 总结（含已落地的 Fact）。",
        );
      }
      const notifyActivity = sandbox.onBashActivity;
      const heartbeatIntervalMs =
        sandbox.bashHeartbeatIntervalMs === undefined
          ? 30_000
          : Math.max(0, sandbox.bashHeartbeatIntervalMs);
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      const wrappedOnUpdate: typeof onUpdate = notifyActivity
        ? (partial) => {
            notifyActivity({ phase: "output", command: params.command });
            onUpdate?.(partial);
          }
        : onUpdate;

      if (notifyActivity) {
        notifyActivity({ phase: "start", command: params.command });
        if (heartbeatIntervalMs > 0) {
          heartbeatTimer = setInterval(() => {
            if (signal?.aborted || sandbox.shouldStopExploring?.()) return;
            notifyActivity({ phase: "heartbeat", command: params.command });
          }, heartbeatIntervalMs);
          heartbeatTimer.unref?.();
        }
      }
      try {
        const result = await baseBash.execute(
          toolCallId,
          { command: params.command, timeout },
          signal,
          wrappedOnUpdate,
          ctx,
        );
        const rawText = (result.content ?? [])
          .filter((item): item is { type: "text"; text: string } => item.type === "text")
          .map((item) => item.text)
          .join("\n");
        const loopCheck = loopDetector.recordBash(
          params.command,
          rawText,
          Boolean((result as { isError?: boolean }).isError),
        );
        const notes: string[] = [];
        if (activeLayer === "docker") {
          notes.push("[环境: Docker 本地沙盒容器 · 非目标靶机]");
        }
        if (loopCheck.repeated) {
          notes.push(
            `[反打转提醒] 已连续 ${loopCheck.streak} 次执行同类命令（${loopCheck.signature}）且输出无实质变化。请停止微调同类参数空转，先分析协议/响应根因并切换载荷家族或攻击面；若确认该路径不可行，请通过 record_fact(negative/...) 结案。`,
          );
        }
        if (notes.length > 0 && Array.isArray(result.content)) {
          const suffix = `\n${notes.join("\n")}`;
          const lastTextIdx = result.content.findLastIndex((item) => item.type === "text");
          if (lastTextIdx >= 0) {
            const nextContent = [...result.content];
            const prev = nextContent[lastTextIdx] as { type: "text"; text: string };
            nextContent[lastTextIdx] = { ...prev, text: `${prev.text}${suffix}` };
            return { ...result, content: nextContent };
          }
          return {
            ...result,
            content: [...result.content, { type: "text" as const, text: suffix.trimStart() }],
          };
        }
        return result;
      } finally {
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
        }
        notifyActivity?.({ phase: "end", command: params.command });
      }
    },
  };

  return [
    createReadToolDefinition(cwd, { operations: readOps }) as unknown as ToolDefinition,
    guardedBash as unknown as ToolDefinition,
    createEditToolDefinition(cwd, { operations: editOps }) as unknown as ToolDefinition,
    createWriteToolDefinition(cwd, { operations: writeOps }) as unknown as ToolDefinition,
  ];
}
