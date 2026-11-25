#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";

const require = createRequire(import.meta.url);

const DEFAULT_TSEC_URL = "https://tsecbench.zc.tencent.com";
const DEFAULT_SUISEI_URL = "http://127.0.0.1:4317";
const DEFAULT_SET_QUERY = "Tsecbench v1";
const PRESET_BENCHMARK_SETS = [
  { id: "4", name: "Tsecbench v1", projectPrefix: "TSec v1", aliases: ["v1", "tsecbench-v1", "4"] },
  {
    id: "9",
    name: "bctf-2026",
    projectPrefix: "TSec bctf-2026",
    aliases: ["bctf", "bctf-2026", "9"],
  },
];
const DEFAULT_STATE_FILE = join(homedir(), ".suisei", "tsec-auth.json");
const DEFAULT_PROFILE_DIR = join(homedir(), ".suisei", "tsec-browser-profile");
const DEFAULT_OUT_DIR = join(homedir(), ".suisei", "tsec-runs");
const DEFAULT_REMOTE_OVPN = "/tmp/tsec-active.ovpn";
const CREATION_PENDING_STATUSES = new Set(["queued", "dispatching", "retrying", "creating"]);

function printHelp() {
  console.log(`用法:
  node scripts/tsec-run.mjs [options]

功能:
  1. 获取/复用 TSec 登录凭证（默认唤起系统日常浏览器登录，避免自动化浏览器触发验证码风控）
  2. 停止 TSec 当前进行中/排队中的评测，创建指定靶场（默认 Tsecbench v1 / id=4；支持 id=9 bctf-2026 或自定义靶场 ID）的本地评测，下载凭据与 .ovpn
  3. 若指定 --ssh：通过 SSH 上传 .ovpn 到远程机器、重启 OpenVPN 并校验 tun 连通，
     同时自动建立临时 SSH 端口转发连向远程 Suisei（除非显式指定外部 --suisei-url）
  4. 在 Suisei 新建项目（默认 "TSec <靶场> YYYY-MM-DD-<随机后缀>"），同步题目，并将匹配 --enqueue 的题目直接入队

选项:
  --enqueue <pattern>     需要入队的题目匹配模式（支持通配符 * ?，如 b-* 或 a-01；可重复传参或逗号分隔）
  --front                 将匹配到的题目插队到调度队列最前
  --no-auto-schedule      仅入队不自动开启 Suisei 自动调度（默认入队后自动开启调度）
  --skip-completed        同步平台题目时跳过平台已完成的题目
  --ssh <user@host>       远程部署 Suisei 的主机（支持 ~/.ssh/config 别名）
  --ssh-port <port>       SSH 端口
  --ssh-key <path>        SSH 私钥路径 (-i)
  --remote-port <port>    远程主机上 Suisei 监听的端口 (默认: 4317)
  --remote-ovpn <path>    远程主机存放 active ovpn 的路径 (默认: ${DEFAULT_REMOTE_OVPN})
  --vpn                   无 --ssh 时也在本机自动连接 OpenVPN
  --no-vpn                跳过自动连接 OpenVPN（即使传了 --ssh）
  --suisei-url <url>      显式指定 Suisei API 地址（传入后不走临时 SSH 隧道，直接访问该地址）
  --tsec-url <url>        TSec 平台地址 (默认: $TSEC_URL 或 ${DEFAULT_TSEC_URL})
  --token <jwt>           直接传入 TSec 登录后的 localStorage.token（也可通过 $TSEC_TOKEN 传入）
  --set-id <id|name>      评测靶场/题集 ID 或名称（支持自定义任意 ID；默认: "${DEFAULT_SET_QUERY}" / id=4）
  --range-id <id|name>    同 --set-id，显式指定靶场 ID 或名称（也可通过 $TSEC_RANGE_ID / $TSEC_SET_ID 传入）
  --bctf                  快捷选择 id=9 靶场（bctf-2026 / 2026百度“Agent+”攻防能力挑战赛）
  --v1                    快捷选择 id=4 靶场（Tsecbench v1）
  --list-sets             列出当前 TSec 账号可见的所有靶场/题集及其 ID 后退出
  --agent <id|tag>        指定 TSec Agent ID 或 agent_tag (默认: 使用账号下第一个 Agent)
  --base-model <model>    可选传给 TSec 的 base_model（可重复传参）
  --project-title <title> 自定义 Suisei 项目名 (默认: "TSec <靶场> YYYY-MM-DD-<6位随机后缀>")
  --out-dir <dir>         本地保存凭据与 .ovpn 的目录 (默认: ${DEFAULT_OUT_DIR})
  --state-file <path>     TSec 登录态缓存文件 (默认: ${DEFAULT_STATE_FILE})
  --reuse-latest          跳过 TSec 建任务步骤，直接复用 ${DEFAULT_OUT_DIR}/latest.env 中的凭据与 .ovpn
  --login                 强制重新登录并更新缓存的 TSec Token
  --playwright            改用带持久化 Profile 的 Playwright 浏览器自动抓取 Token（部分网络可能触发风控）
  -h, --help              显示帮助
`);
}

function parseArgs(argv) {
  const opts = {
    enqueue: [],
    front: false,
    autoSchedule: true,
    skipCompleted: false,
    sshTarget: process.env.SUISEI_SSH || "",
    sshPort: process.env.SUISEI_SSH_PORT || "",
    sshKey: process.env.SUISEI_SSH_KEY || "",
    remotePort: Number(process.env.SUISEI_REMOTE_PORT || 4317),
    remoteOvpn: process.env.SUISEI_REMOTE_OVPN || DEFAULT_REMOTE_OVPN,
    vpnMode: "auto",
    suiseiUrl: process.env.SUISEI_URL || "",
    explicitSuiseiUrl: Boolean(process.env.SUISEI_URL),
    tsecUrl: process.env.TSEC_URL || DEFAULT_TSEC_URL,
    token: process.env.TSEC_TOKEN || "",
    setQuery: process.env.TSEC_RANGE_ID || process.env.TSEC_SET_ID || DEFAULT_SET_QUERY,
    listSets: false,
    agentQuery: process.env.TSEC_AGENT || "",
    baseModels: [],
    projectTitle: "",
    outDir: process.env.TSEC_OUT_DIR || DEFAULT_OUT_DIR,
    stateFile: process.env.TSEC_STATE_FILE || DEFAULT_STATE_FILE,
    reuseLatest: false,
    forceLogin: false,
    usePlaywright: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`参数 ${arg} 缺少值`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--enqueue") {
      for (const item of next().split(",")) {
        const trimmed = item.trim();
        if (trimmed) opts.enqueue.push(trimmed);
      }
    } else if (arg.startsWith("--enqueue=")) {
      for (const item of arg.slice("--enqueue=".length).split(",")) {
        const trimmed = item.trim();
        if (trimmed) opts.enqueue.push(trimmed);
      }
    } else if (arg === "--front") {
      opts.front = true;
    } else if (arg === "--no-auto-schedule") {
      opts.autoSchedule = false;
    } else if (arg === "--skip-completed") {
      opts.skipCompleted = true;
    } else if (arg === "--ssh") {
      opts.sshTarget = next().trim();
    } else if (arg.startsWith("--ssh=")) {
      opts.sshTarget = arg.slice("--ssh=".length).trim();
    } else if (arg === "--ssh-port") {
      opts.sshPort = next().trim();
    } else if (arg === "--ssh-key") {
      opts.sshKey = next().trim();
    } else if (arg === "--remote-port") {
      opts.remotePort = Number(next());
    } else if (arg === "--remote-ovpn") {
      opts.remoteOvpn = next().trim();
    } else if (arg === "--vpn") {
      opts.vpnMode = "on";
    } else if (arg === "--no-vpn") {
      opts.vpnMode = "off";
    } else if (arg === "--suisei-url") {
      opts.suiseiUrl = next();
      opts.explicitSuiseiUrl = true;
    } else if (arg.startsWith("--suisei-url=")) {
      opts.suiseiUrl = arg.slice("--suisei-url=".length);
      opts.explicitSuiseiUrl = true;
    } else if (arg === "--tsec-url") {
      opts.tsecUrl = next();
    } else if (arg.startsWith("--tsec-url=")) {
      opts.tsecUrl = arg.slice("--tsec-url=".length);
    } else if (arg === "--token") {
      opts.token = next().trim();
    } else if (arg.startsWith("--token=")) {
      opts.token = arg.slice("--token=".length).trim();
    } else if (arg === "--set-id" || arg === "--range-id" || arg === "--set") {
      opts.setQuery = next();
    } else if (arg.startsWith("--set-id=")) {
      opts.setQuery = arg.slice("--set-id=".length);
    } else if (arg.startsWith("--range-id=")) {
      opts.setQuery = arg.slice("--range-id=".length);
    } else if (arg.startsWith("--set=")) {
      opts.setQuery = arg.slice("--set=".length);
    } else if (arg === "--bctf" || arg === "--bctf-2026") {
      opts.setQuery = "9";
    } else if (arg === "--v1") {
      opts.setQuery = "4";
    } else if (arg === "--list-sets") {
      opts.listSets = true;
    } else if (arg === "--agent") {
      opts.agentQuery = next();
    } else if (arg.startsWith("--agent=")) {
      opts.agentQuery = arg.slice("--agent=".length);
    } else if (arg === "--base-model") {
      const m = next().trim();
      if (m) opts.baseModels.push(m);
    } else if (arg === "--project-title") {
      opts.projectTitle = next();
    } else if (arg === "--out-dir") {
      opts.outDir = next();
    } else if (arg === "--state-file") {
      opts.stateFile = next();
    } else if (arg === "--reuse-latest") {
      opts.reuseLatest = true;
    } else if (arg === "--login") {
      opts.forceLogin = true;
    } else if (arg === "--playwright") {
      opts.usePlaywright = true;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看说明）`);
    }
  }

  if (!Number.isInteger(opts.remotePort) || opts.remotePort < 1 || opts.remotePort > 65535) {
    throw new Error(`无效 --remote-port: ${opts.remotePort}`);
  }
  if (!opts.suiseiUrl) {
    opts.suiseiUrl = DEFAULT_SUISEI_URL;
  }
  opts.suiseiUrl = opts.suiseiUrl.replace(/\/+$/, "");
  opts.tsecUrl = opts.tsecUrl.replace(/\/+$/, "");
  opts.outDir = resolve(opts.outDir);
  opts.stateFile = resolve(opts.stateFile);
  return opts;
}

function formatLocalDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function ensureSecureFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { encoding: "utf-8", mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that reject chmod.
  }
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function sshBaseArgs(opts) {
  const args = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
  if (opts.sshPort) args.push("-p", String(opts.sshPort));
  if (opts.sshKey) args.push("-i", resolve(opts.sshKey));
  return args;
}

function runCommandOrThrow(bin, args, { input, inheritStdio = false, label }) {
  const res = spawnSync(bin, args, {
    ...(input !== undefined ? { input } : {}),
    stdio: inheritStdio ? "inherit" : ["pipe", "inherit", "inherit"],
    encoding: "utf-8",
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${label || bin} 失败 (exit=${res.status})`);
  }
}

function buildOpenVpnStartScript(ovpnPath) {
  const qOvpn = shellQuote(ovpnPath);
  const qPid = shellQuote("/tmp/tsec-openvpn.pid");
  const qLog = shellQuote("/tmp/tsec-openvpn.log");
  return `set -e
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "需要 root 权限或 sudo 以启动 openvpn" >&2
    exit 1
  fi
fi
if [ -f ${qPid} ]; then
  OLD_PID=$(cat ${qPid} 2>/dev/null || true)
  if [ -n "$OLD_PID" ]; then
    $SUDO kill "$OLD_PID" 2>/dev/null || true
  fi
fi
# Use -x (exact process comm name) instead of -f so bash -c never matches itself.
for p in $(pgrep -x openvpn 2>/dev/null || true); do
  $SUDO kill "$p" 2>/dev/null || true
done
sleep 1
for p in $(pgrep -x openvpn 2>/dev/null || true); do
  $SUDO kill -9 "$p" 2>/dev/null || true
done
$SUDO rm -f ${qLog} ${qPid}
$SUDO openvpn --config ${qOvpn} --daemon tsec-vpn --writepid ${qPid} --log ${qLog}
for i in $(seq 1 30); do
  if $SUDO grep -q "Initialization Sequence Completed" ${qLog} 2>/dev/null; then
    echo "[vpn] OpenVPN 已连接:"
    ip -4 -o addr show | grep -E "tun[0-9]+" || true
    exit 0
  fi
  if $SUDO grep -qE "AUTH_FAILED|Options error|Exiting due to fatal error" ${qLog} 2>/dev/null; then
    $SUDO cat ${qLog} >&2 || true
    exit 1
  fi
  sleep 1
done
echo "[vpn] 等待 OpenVPN 就绪超时，最近日志:" >&2
$SUDO tail -n 30 ${qLog} >&2 || true
exit 1`;
}

function connectRemoteOpenVpn(opts, ovpnContent) {
  const base = sshBaseArgs(opts);
  const qPath = shellQuote(opts.remoteOvpn);
  const qDir = shellQuote(dirname(opts.remoteOvpn));
  console.log(`[vpn] 正在上传 .ovpn 到远程主机 ${opts.sshTarget}:${opts.remoteOvpn} ...`);
  runCommandOrThrow(
    "ssh",
    [...base, opts.sshTarget, `mkdir -p ${qDir} && cat > ${qPath} && chmod 600 ${qPath}`],
    { input: ovpnContent, label: "上传 .ovpn 到远程主机" },
  );

  console.log(`[vpn] 正在远程主机 ${opts.sshTarget} 启动 OpenVPN...`);
  const script = buildOpenVpnStartScript(opts.remoteOvpn);
  runCommandOrThrow("ssh", [...base, "-t", opts.sshTarget, `bash -c ${shellQuote(script)}`], {
    inheritStdio: true,
    label: "远程启动 OpenVPN",
  });
}

function connectLocalOpenVpn(ovpnPath) {
  console.log(`[vpn] 正在本机启动 OpenVPN (${ovpnPath})...`);
  const script = buildOpenVpnStartScript(ovpnPath);
  runCommandOrThrow("bash", ["-c", script], {
    inheritStdio: true,
    label: "本机启动 OpenVPN",
  });
}

function findFreeLocalPort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePromise(port));
    });
  });
}

async function openSshSuiseiTunnel(opts) {
  const localPort = await findFreeLocalPort();
  const base = sshBaseArgs(opts);
  const args = [
    ...base,
    "-N",
    "-o",
    "ExitOnForwardFailure=yes",
    "-L",
    `${localPort}:127.0.0.1:${opts.remotePort}`,
    opts.sshTarget,
  ];
  console.log(
    `[ssh] 正在建立端口转发 127.0.0.1:${localPort} -> ${opts.sshTarget}:127.0.0.1:${opts.remotePort} ...`,
  );
  const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf-8");
  });

  let exited = false;
  let exitCode = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  const localUrl = `http://127.0.0.1:${localPort}`;
  for (let i = 0; i < 40; i += 1) {
    if (exited) {
      throw new Error(`SSH 端口转发提前退出 (code=${exitCode}): ${stderr.trim()}`);
    }
    try {
      const res = await fetch(`${localUrl}/api/projects`);
      if (res.ok) {
        return {
          url: localUrl,
          close: () => {
            if (!exited) child.kill("SIGTERM");
          },
        };
      }
    } catch {
      // Tunnel not accepting yet.
    }
    await sleep(250);
  }

  if (!exited) child.kill("SIGTERM");
  throw new Error(
    `等待 SSH 隧道就绪超时 (${localUrl} -> ${opts.sshTarget}:${opts.remotePort})${stderr ? `: ${stderr.trim()}` : ""}`,
  );
}

function loadPlaywright() {
  const candidates = ["playwright", "/usr/lib/node_modules/playwright"];
  for (const id of candidates) {
    try {
      return require(id);
    } catch {
      // Try next location.
    }
  }
  throw new Error(
    "未找到 Playwright Node 模块（已尝试 playwright 与 /usr/lib/node_modules/playwright）。",
  );
}

function resolveChromiumExecutable() {
  for (const bin of [
    process.env.CHROMIUM_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (bin && existsSync(bin)) return bin;
  }
  return undefined;
}

function openSystemBrowser(url) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(opener, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

function normalizeTokenInput(raw) {
  let text = String(raw || "").trim();
  if (!text) return "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      text = String(parsed.access_token || parsed.token || "").trim();
    } catch {
      // Fall through to string cleanup.
    }
  }
  text = text.replace(/^['"]|['"]$/g, "").trim();
  text = text.replace(/^Bearer\s+/i, "").trim();
  return text;
}

function extractAuthFromState(storageState, tsecOrigin) {
  const originEntry = (storageState?.origins || []).find((o) => o.origin === tsecOrigin);
  const ls = Object.fromEntries(
    (originEntry?.localStorage || []).map((item) => [item.name, item.value]),
  );
  const token = ls.token || "";
  const username = ls.username || "";
  const isGuest = ls.is_guest === "true";

  const host = new URL(tsecOrigin).hostname;
  const cookieHeader = (storageState?.cookies || [])
    .filter((c) => {
      const domain = String(c.domain || "").replace(/^\./, "");
      return !domain || host === domain || host.endsWith(`.${domain}`);
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

  return { token, username, isGuest, cookieHeader };
}

function saveTokenToStateFile(stateFile, tsecUrl, auth) {
  const origin = new URL(tsecUrl).origin;
  const state = {
    cookies: [],
    origins: [
      {
        origin,
        localStorage: [
          { name: "token", value: auth.token },
          ...(auth.username ? [{ name: "username", value: auth.username }] : []),
          { name: "is_guest", value: "false" },
        ],
      },
    ],
  };
  ensureSecureFile(stateFile, JSON.stringify(state, null, 2));
}

function readCachedAuth(stateFile, tsecUrl, explicitToken) {
  const origin = new URL(tsecUrl).origin;
  if (explicitToken) {
    return {
      token: normalizeTokenInput(explicitToken),
      username: "",
      isGuest: false,
      cookieHeader: process.env.TSEC_COOKIE || "",
    };
  }
  if (!existsSync(stateFile)) return null;
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf-8"));
    const auth = extractAuthFromState(raw, origin);
    if (!auth.token || auth.isGuest) return null;
    return auth;
  } catch {
    return null;
  }
}

async function interactiveSystemBrowserLogin(tsecUrl, stateFile) {
  const loginUrl = `${tsecUrl}/login`;
  console.log(`[tsec] 正在用系统默认浏览器打开 ${loginUrl} （无自动化注入，不触发验证码风控）...`);
  try {
    openSystemBrowser(loginUrl);
  } catch {
    console.log(`[tsec] 请手动在浏览器打开: ${loginUrl}`);
  }
  console.log("[tsec] 在浏览器完成登录后，按 F12 打开控制台 (Console) 执行:");
  console.log("       copy(localStorage.token)");
  console.log(
    "[tsec] 然后回到这里直接粘贴回车（会自动缓存到 ~/.suisei/tsec-auth.json，过期前无需再登）。",
  );

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = await rl.question("粘贴 Token: ");
      const token = normalizeTokenInput(answer);
      if (!token) {
        console.log("[tsec] Token 不能为空，请重新粘贴。");
        continue;
      }
      const auth = { token, username: "", isGuest: false, cookieHeader: "" };
      try {
        await requestJson(`${tsecUrl}/api/v1/my/agents/options`, {
          headers: tsecHeaders(auth),
        });
        saveTokenToStateFile(stateFile, tsecUrl, auth);
        console.log(`[tsec] Token 验证通过，已保存到 ${stateFile}`);
        return auth;
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          console.log(
            "[tsec] 该 Token 无效或仍为游客态，请确认登录成功后重新执行 copy(localStorage.token) 并粘贴。",
          );
          continue;
        }
        throw err;
      }
    }
  } finally {
    rl.close();
  }
}

async function interactivePlaywrightLogin(tsecUrl, stateFile) {
  const { chromium } = loadPlaywright();
  const executablePath = resolveChromiumExecutable();
  const origin = new URL(tsecUrl).origin;
  mkdirSync(DEFAULT_PROFILE_DIR, { recursive: true });

  console.log(`[tsec] 正在使用持久化 Profile 打开浏览器登录 ${tsecUrl}/login ...`);
  const context = await chromium.launchPersistentContext(DEFAULT_PROFILE_DIR, {
    headless: false,
    ...(executablePath ? { executablePath } : {}),
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled"],
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    await page.goto(`${tsecUrl}/login`, { waitUntil: "domcontentloaded" });
    console.log("[tsec] 请在弹出的浏览器窗口中完成登录（最长等待 5 分钟）...");

    await page.waitForFunction(
      () => {
        const token = window.localStorage.getItem("token");
        const isGuest = window.localStorage.getItem("is_guest");
        return Boolean(token && token.length > 10 && isGuest !== "true");
      },
      undefined,
      { timeout: 5 * 60 * 1000, polling: 500 },
    );

    await sleep(800);
    const storageState = await context.storageState();
    ensureSecureFile(stateFile, JSON.stringify(storageState, null, 2));
    const auth = extractAuthFromState(storageState, origin);
    if (!auth.token) {
      throw new Error("浏览器登录完成后未读取到 localStorage.token");
    }
    console.log(
      `[tsec] 登录成功${auth.username ? ` (${auth.username})` : ""}，登录态已保存到 ${stateFile}`,
    );
    return auth;
  } finally {
    await context.close();
  }
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    method: options.method || "GET",
    headers: {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const detail =
      typeof data === "object" && data && "detail" in data
        ? typeof data.detail === "string"
          ? data.detail
          : JSON.stringify(data.detail)
        : typeof data === "string"
          ? data
          : JSON.stringify(data);
    const err = new Error(`HTTP ${response.status} ${url}: ${detail || response.statusText}`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

function tsecHeaders(auth) {
  return {
    ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
    ...(auth.cookieHeader ? { Cookie: auth.cookieHeader } : {}),
  };
}

async function ensureTsecAuth(opts) {
  let auth = opts.forceLogin ? null : readCachedAuth(opts.stateFile, opts.tsecUrl, opts.token);
  if (auth) {
    try {
      await requestJson(`${opts.tsecUrl}/api/v1/my/agents/options`, {
        headers: tsecHeaders(auth),
      });
      if (opts.token) {
        saveTokenToStateFile(opts.stateFile, opts.tsecUrl, auth);
      }
      return auth;
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        console.log("[tsec] 当前 Token 已失效，需要重新登录获取...");
        auth = null;
      } else {
        throw err;
      }
    }
  }
  return opts.usePlaywright
    ? interactivePlaywrightLogin(opts.tsecUrl, opts.stateFile)
    : interactiveSystemBrowserLogin(opts.tsecUrl, opts.stateFile);
}

async function stopActiveRunsIfAny(tsecUrl, auth) {
  const headers = tsecHeaders(auth);
  const active = await requestJson(`${tsecUrl}/api/v1/runs/active`, { headers });

  if (active?.active_request?.submission_id) {
    const subId = active.active_request.submission_id;
    console.log(`[tsec] 发现排队中的创建请求 (${subId})，正在取消...`);
    await requestJson(`${tsecUrl}/api/v1/runs/requests/${encodeURIComponent(subId)}/cancel`, {
      method: "POST",
      headers,
    });
  }

  if (active?.active_run?.run_id) {
    const runId = active.active_run.run_id;
    console.log(`[tsec] 发现进行中的评测 (${runId})，正在停止...`);
    await requestJson(`${tsecUrl}/api/v1/runs/${encodeURIComponent(runId)}/finish`, {
      method: "POST",
      headers,
    });
  }

  if (active?.active_request || active?.active_run) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(1000);
      const latest = await requestJson(`${tsecUrl}/api/v1/runs/active`, { headers });
      if (!latest?.active_request && !latest?.active_run) {
        console.log("[tsec] 原评测已停止。");
        return;
      }
    }
    throw new Error("等待原评测停止超时，请到 TSec 页面确认状态后重试");
  }
}

function normalizeBenchmarkQuery(query) {
  const raw = String(query || "").trim();
  const q = raw.toLowerCase();
  const preset = PRESET_BENCHMARK_SETS.find((p) => p.aliases.includes(q));
  return { raw, normalized: q, preset };
}

function matchBenchmarkSet(sets, query) {
  if (!Array.isArray(sets) || sets.length === 0) return undefined;
  const { normalized, preset } = normalizeBenchmarkQuery(query);
  const candidates = preset
    ? [preset.id.toLowerCase(), preset.name.toLowerCase(), normalized]
    : [normalized];
  for (const cand of candidates) {
    const exactId = sets.find((s) => String(s.id).toLowerCase() === cand);
    if (exactId) return exactId;
  }
  for (const cand of candidates) {
    const exactName = sets.find((s) => String(s.name || "").toLowerCase() === cand);
    if (exactName) return exactName;
  }
  for (const cand of candidates) {
    const partialName = sets.find((s) =>
      String(s.name || "")
        .toLowerCase()
        .includes(cand),
    );
    if (partialName) return partialName;
  }
  return undefined;
}

async function fetchBenchmarkSets(tsecUrl, auth) {
  const headers = tsecHeaders(auth);
  const localSets = await requestJson(`${tsecUrl}/api/v1/benchmark-sets?mode=local`, { headers });
  let allSets = [];
  try {
    const rawAll = await requestJson(`${tsecUrl}/api/v1/benchmark-sets`, { headers });
    if (Array.isArray(rawAll)) allSets = rawAll;
  } catch {
    // Fallback gracefully to localSets only if unfiltered endpoint is unavailable.
  }
  const byId = new Map();
  for (const s of [...(Array.isArray(localSets) ? localSets : []), ...allSets]) {
    if (s && s.id !== undefined && !byId.has(String(s.id))) {
      byId.set(String(s.id), s);
    }
  }
  return {
    localSets: Array.isArray(localSets) ? localSets : [],
    allSets: [...byId.values()],
  };
}

function formatBenchmarkSetSummary(s) {
  const mode = s.hosted_only ? "hosted-only" : "local";
  const count = s.challenge_count !== undefined ? `${s.challenge_count}题` : "?题";
  const subtitle = s.subtitle ? ` — ${s.subtitle}` : "";
  return `  id=${String(s.id).padEnd(16)} | ${mode.padEnd(11)} | ${count.padEnd(5)} | ${s.name}${subtitle}`;
}

function formatDefaultProjectTitle(setId, setName) {
  const datePart = formatLocalDate();
  const suffix = randomUUID().slice(0, 6);
  const idLower = String(setId || "").toLowerCase();
  const nameLower = String(setName || "").toLowerCase();
  const preset = PRESET_BENCHMARK_SETS.find(
    (p) => p.id.toLowerCase() === idLower || p.name.toLowerCase() === nameLower,
  );
  const prefix = preset
    ? preset.projectPrefix
    : setName
      ? `TSec ${setName}`
      : setId
        ? `TSec set-${setId}`
        : "TSec";
  return `${prefix} ${datePart}-${suffix}`;
}

async function resolveSetAndAgent(tsecUrl, auth, opts) {
  const headers = tsecHeaders(auth);
  const { localSets, allSets } = await fetchBenchmarkSets(tsecUrl, auth);
  let matchedSet =
    matchBenchmarkSet(localSets, opts.setQuery) || matchBenchmarkSet(allSets, opts.setQuery);

  // Support custom/unlisted benchmark set IDs passed directly by ID.
  if (!matchedSet) {
    const { raw, preset } = normalizeBenchmarkQuery(opts.setQuery);
    const directId = preset ? preset.id : raw;
    if (directId) {
      try {
        const direct = await requestJson(
          `${tsecUrl}/api/v1/benchmark-sets/${encodeURIComponent(directId)}`,
          { headers },
        );
        if (direct && direct.id !== undefined) {
          matchedSet = direct;
        }
      } catch {
        // Handled below with available sets list.
      }
    }
  }

  if (!matchedSet) {
    const available = (localSets.length > 0 ? localSets : allSets)
      .filter((s) => !s.hosted_only)
      .map((s) => `${s.id}:${s.name}`)
      .join(", ");
    throw new Error(`未找到匹配 "${opts.setQuery}" 的靶场/题集，可用 local 题集: ${available}`);
  }
  if (matchedSet.hosted_only) {
    throw new Error(
      `靶场/题集 "${matchedSet.name}" (${matchedSet.id}) 仅支持 hosted 模式（不支持本地 local VPN 运行）`,
    );
  }

  const agents = await requestJson(`${tsecUrl}/api/v1/my/agents/options`, { headers });
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error("当前 TSec 账号下没有可用 Agent，请先在平台创建一个 Agent");
  }
  const aq = opts.agentQuery.trim().toLowerCase();
  const matchedAgent = aq
    ? agents.find(
        (a) => String(a.id).toLowerCase() === aq || String(a.agent_tag || "").toLowerCase() === aq,
      )
    : agents[0];
  if (!matchedAgent) {
    const available = agents.map((a) => `${a.id}:${a.agent_tag}`).join(", ");
    throw new Error(`未找到匹配 "${opts.agentQuery}" 的 Agent，可用 Agent: ${available}`);
  }

  return { set: matchedSet, agent: matchedAgent };
}

async function createAndWaitForLocalRun(tsecUrl, auth, setId, agentId, baseModels) {
  const headers = tsecHeaders(auth);
  const requestId = randomUUID();
  const payload = {
    set_id: setId,
    agent_id: agentId,
    run_source: "local",
    evaluation_type: "agent",
    request_id: requestId,
    ...(baseModels.length > 0 ? { base_model: baseModels } : {}),
  };

  console.log(`[tsec] 正在创建本地评测 (set_id=${setId}, agent_id=${agentId})...`);
  let created = await requestJson(`${tsecUrl}/api/v1/runs`, {
    method: "POST",
    headers,
    body: payload,
  });

  if (
    created?.creation_status &&
    CREATION_PENDING_STATUSES.has(created.creation_status) &&
    created.submission_id
  ) {
    console.log(`[tsec] 评测创建排队中 (submission_id=${created.submission_id})...`);
    for (let i = 0; i < 90; i += 1) {
      await sleep(2000);
      created = await requestJson(
        `${tsecUrl}/api/v1/runs/requests/${encodeURIComponent(created.submission_id)}`,
        { headers },
      );
      if (!CREATION_PENDING_STATUSES.has(created?.creation_status)) break;
    }
  }

  if (created?.creation_status !== "created" || !created?.run_id) {
    throw new Error(`创建评测失败: ${JSON.stringify(created)}`);
  }

  const runId = created.run_id;
  console.log(`[tsec] 评测已创建 (run_id=${runId})，正在等待凭据与 VPN 配置签发...`);

  for (let i = 0; i < 90; i += 1) {
    const status = await requestJson(`${tsecUrl}/api/v1/runs/${encodeURIComponent(runId)}/status`, {
      headers,
    });
    if (status?.token && status?.vpn_config) {
      return { runId, status };
    }
    await sleep(2000);
  }

  throw new Error(`等待 run ${runId} 签发 token/vpn_config 超时`);
}

function globToRegex(pattern) {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function selectTasksToEnqueue(tasks, patterns) {
  if (patterns.length === 0) return [];
  const regexes = patterns.map(globToRegex);
  const matched = tasks.filter((task) => {
    const code = String(task.externalId || "").trim();
    const title = String(task.title || "").trim();
    return regexes.some((re) => (code && re.test(code)) || (title && re.test(title)));
  });
  return matched.sort((a, b) =>
    String(a.externalId || a.title).localeCompare(String(b.externalId || b.title), undefined, {
      numeric: true,
    }),
  );
}

async function setupSuiseiProject({
  suiseiUrl,
  projectTitle,
  benchmarkBaseUrl,
  benchmarkToken,
  opts,
}) {
  await requestJson(`${suiseiUrl}/api/projects`);

  console.log(`[suisei] 正在创建项目 "${projectTitle}"...`);
  const project = await requestJson(`${suiseiUrl}/api/projects`, {
    method: "POST",
    body: {
      title: projectTitle,
      settings: {
        defaultCheckerKind: "programmatic",
        defaultCheckerName: "tsec-submit",
        platform: {
          kind: "tsec-benchmark",
          baseUrl: benchmarkBaseUrl,
          token: benchmarkToken,
        },
      },
    },
  });

  console.log(`[suisei] 正在同步 TSec 题目到项目 ${project.id}...`);
  const syncSummary = await requestJson(
    `${suiseiUrl}/api/projects/${encodeURIComponent(project.id)}/sync`,
    {
      method: "POST",
      body: {
        kind: "tsec-benchmark",
        baseUrl: benchmarkBaseUrl,
        token: benchmarkToken,
        saveConfig: true,
        ...(opts.skipCompleted ? { skipCompleted: true } : {}),
      },
    },
  );

  const tasks = await requestJson(
    `${suiseiUrl}/api/projects/${encodeURIComponent(project.id)}/tasks`,
  );
  const toEnqueue = selectTasksToEnqueue(tasks, opts.enqueue);
  let enqueueResult = null;
  let schedulerResult = null;
  if (opts.enqueue.length > 0) {
    if (toEnqueue.length === 0) {
      console.warn(
        `[suisei] 警告: --enqueue (${opts.enqueue.join(", ")}) 未匹配到任何题目（总题目数 ${tasks.length}）`,
      );
    } else {
      console.log(
        `[suisei] 正在将 ${toEnqueue.length} 个题目入队: ${toEnqueue
          .map((t) => t.externalId || t.title)
          .join(", ")}`,
      );
      enqueueResult = await requestJson(`${suiseiUrl}/api/scheduler/queue/enqueue`, {
        method: "POST",
        body: {
          taskIds: toEnqueue.map((t) => t.id),
          ...(opts.front ? { front: true } : {}),
        },
      });
      if (opts.autoSchedule) {
        console.log("[suisei] 正在开启自动调度 (autoScheduleEnabled=true)...");
        schedulerResult = await requestJson(`${suiseiUrl}/api/scheduler/config`, {
          method: "PATCH",
          body: { autoScheduleEnabled: true },
        });
      }
    }
  }

  return { project, syncSummary, tasks, toEnqueue, enqueueResult, schedulerResult };
}

function loadLatestLocalRun(outDir) {
  const latestEnvPath = join(outDir, "latest.env");
  if (!existsSync(latestEnvPath)) {
    throw new Error(`未找到 ${latestEnvPath}，无法使用 --reuse-latest`);
  }
  const envMap = {};
  for (const line of readFileSync(latestEnvPath, "utf-8").split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      envMap[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  if (!envMap.BENCHMARK_TOKEN || !envMap.TSEC_OVPN_PATH || !existsSync(envMap.TSEC_OVPN_PATH)) {
    throw new Error(`${latestEnvPath} 内容不完整或缺少 .ovpn 文件`);
  }
  return {
    runId: envMap.TSEC_RUN_ID || "reused",
    runCode: envMap.TSEC_UNIQUE_CODE || "reused",
    setId: envMap.TSEC_SET_ID || "",
    setName: envMap.TSEC_SET_NAME || "",
    benchmarkBaseUrl: envMap.BENCHMARK_BASE_URL || DEFAULT_TSEC_URL,
    benchmarkToken: envMap.BENCHMARK_TOKEN,
    ovpnPath: envMap.TSEC_OVPN_PATH,
    vpnConfig: readFileSync(envMap.TSEC_OVPN_PATH, "utf-8"),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.listSets) {
    const auth = await ensureTsecAuth(opts);
    const { allSets } = await fetchBenchmarkSets(opts.tsecUrl, auth);
    console.log("[tsec] 可用靶场 / 题集列表:");
    for (const s of allSets) {
      console.log(formatBenchmarkSetSummary(s));
    }
    return;
  }

  const shouldConnectVpn =
    opts.vpnMode === "on" || (opts.vpnMode === "auto" && Boolean(opts.sshTarget));

  let runId;
  let runCode;
  let setId = "";
  let setName = "";
  let benchmarkToken;
  let benchmarkBaseUrl;
  let ovpnPath;
  let vpnConfig;

  if (opts.reuseLatest) {
    const reused = loadLatestLocalRun(opts.outDir);
    ({ runId, runCode, setId, setName, benchmarkToken, benchmarkBaseUrl, ovpnPath, vpnConfig } =
      reused);
    console.log(`[tsec] 已复用本地评测凭据: ${runCode} (id=${runId})`);
  } else {
    const auth = await ensureTsecAuth(opts);
    await stopActiveRunsIfAny(opts.tsecUrl, auth);

    const { set, agent } = await resolveSetAndAgent(opts.tsecUrl, auth, opts);
    setId = String(set.id);
    setName = String(set.name || "");
    console.log(
      `[tsec] 靶场/题集: ${set.name} (id=${set.id}) | Agent: ${agent.agent_tag} (${agent.id})`,
    );

    const created = await createAndWaitForLocalRun(
      opts.tsecUrl,
      auth,
      set.id,
      agent.id,
      opts.baseModels,
    );
    runId = created.runId;
    const status = created.status;

    runCode = status.unique_code || `run_${runId}`;
    benchmarkToken = status.token;
    benchmarkBaseUrl = (status.base_url || status.benchmark_base_url || opts.tsecUrl).replace(
      /\/+$/,
      "",
    );
    vpnConfig = status.vpn_config;
    ovpnPath = join(opts.outDir, `${runCode}_vpn_config.ovpn`);
    const credPath = join(opts.outDir, `${runCode}_credentials.json`);
    const latestEnvPath = join(opts.outDir, "latest.env");

    ensureSecureFile(ovpnPath, vpnConfig);
    ensureSecureFile(
      credPath,
      JSON.stringify(
        {
          runId,
          uniqueCode: runCode,
          setId: set.id,
          setName: set.name,
          agentId: agent.id,
          agentTag: agent.agent_tag,
          benchmarkBaseUrl,
          benchmarkToken,
          ovpnPath,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    ensureSecureFile(
      latestEnvPath,
      [
        `BENCHMARK_BASE_URL=${benchmarkBaseUrl}`,
        `BENCHMARK_TOKEN=${benchmarkToken}`,
        `TSEC_RUN_ID=${runId}`,
        `TSEC_UNIQUE_CODE=${runCode}`,
        `TSEC_SET_ID=${setId}`,
        `TSEC_SET_NAME=${setName}`,
        `TSEC_OVPN_PATH=${ovpnPath}`,
        "",
      ].join("\n"),
    );

    console.log(`[tsec] 凭据与 VPN 配置已保存到本地:`);
    console.log(`  - OVPN: ${ovpnPath}`);
    console.log(`  - 凭据: ${credPath}`);
    console.log(`  - 环境变量: ${latestEnvPath}`);
  }

  const projectTitle = opts.projectTitle.trim() || formatDefaultProjectTitle(setId, setName);

  if (shouldConnectVpn) {
    if (opts.sshTarget) {
      connectRemoteOpenVpn(opts, vpnConfig);
    } else {
      connectLocalOpenVpn(ovpnPath);
    }
  }

  let tunnel = null;
  let effectiveSuiseiUrl = opts.suiseiUrl;
  try {
    if (opts.sshTarget && !opts.explicitSuiseiUrl) {
      tunnel = await openSshSuiseiTunnel(opts);
      effectiveSuiseiUrl = tunnel.url;
    }

    const suisei = await setupSuiseiProject({
      suiseiUrl: effectiveSuiseiUrl,
      projectTitle,
      benchmarkBaseUrl,
      benchmarkToken,
      opts,
    });

    console.log("\n=== 完成 ===");
    if (setId || setName) {
      console.log(`TSec 靶场:       ${setName || "-"} (id=${setId || "-"})`);
    }
    console.log(`TSec Run:        ${runCode} (id=${runId})`);
    console.log(`BENCHMARK_URL:   ${benchmarkBaseUrl}`);
    console.log(`BENCHMARK_TOKEN: ${benchmarkToken}`);
    console.log(`本地 OVPN:       ${ovpnPath}`);
    if (opts.sshTarget && shouldConnectVpn) {
      console.log(`远程 OVPN:       ${opts.sshTarget}:${opts.remoteOvpn} (已连接)`);
    }
    console.log(`Suisei 项目:     ${suisei.project.title} (${suisei.project.id})`);
    console.log(
      `同步题目:        拉取 ${suisei.syncSummary.fetched}，新建 ${suisei.syncSummary.created}，当前共 ${suisei.tasks.length} 题`,
    );
    if (opts.enqueue.length > 0) {
      console.log(
        `已入队 (${suisei.toEnqueue.length}):  ${suisei.toEnqueue.map((t) => t.externalId || t.id).join(", ") || "无"}`,
      );
      if (suisei.toEnqueue.length > 0 && opts.autoSchedule) {
        console.log(`自动调度:        已开启`);
      }
    }
  } finally {
    tunnel?.close();
  }
}

main().catch((err) => {
  console.error(`\n[失败] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
