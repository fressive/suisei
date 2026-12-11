import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SandboxBackend = "local" | "docker" | "host";

export interface DockerSandboxConfig {
  /** Container image used for per-task sandboxes (default `suisei-sandbox:latest`). */
  image?: string;
  /** Optional Docker `--network` name (empty = Docker default bridge). */
  network?: string;
  /** Docker `--memory` limit (default `"2g"`). */
  memory?: string;
  /** Docker `--cpus` limit (default `2`). */
  cpus?: number;
  /** Docker `--pids-limit` cap (default `256`). */
  pidsLimit?: number;
  /** Explicit host path backing `dataRoot` when control plane itself runs inside Docker. */
  hostDataDir?: string;
  /** Explicit host IP/interface targets can connect back to (`SUISEI_CALLBACK_HOST`). */
  callbackHost?: string;
  /** Docker CLI binary path (default `"docker"`). */
  dockerBin?: string;
}

export interface DockerTaskCallbackEndpoint {
  host: string;
  port: number;
  altPort: number;
}

export interface DockerTaskContainerSpec {
  taskId: string;
  cwd: string;
  taskRoot?: string;
  sharedArtifactsDir?: string;
  dataRoot?: string;
  extraReadOnlyPaths?: readonly string[];
  /** Primary target host/address used to resolve the reachable host callback IP. */
  targetHostHint?: string;
}

export interface DockerCommandResult {
  stdout: string;
  stderr: string;
}

export type DockerExecRunner = (
  bin: string,
  args: string[],
  timeoutMs?: number,
) => Promise<DockerCommandResult>;

interface ContainerMountInfo {
  Source?: string;
  Destination?: string;
}

const DEFAULT_SANDBOX_IMAGE = "suisei-sandbox:latest";
const DEFAULT_SANDBOX_MEMORY = "2g";
const DEFAULT_SANDBOX_CPUS = 2;
const DEFAULT_SANDBOX_PIDS_LIMIT = 256;
const DEFAULT_SANDBOX_FSIZE_BYTES = 256 * 1024 * 1024;
const DEFAULT_SANDBOX_TMPFS_SPEC = "/tmp:rw,nosuid,size=512m";
const DOCKER_CMD_TIMEOUT_MS = 30_000;

async function defaultDockerRunner(
  bin: string,
  args: string[],
  timeoutMs = DOCKER_CMD_TIMEOUT_MS,
): Promise<DockerCommandResult> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
}

function shortHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Derive a deterministic, collision-resistant Docker container name for a Task. */
export function dockerSandboxContainerName(taskId: string): string {
  const safe = taskId.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[^a-zA-Z0-9]+|-+$/g, "");
  const suffix = shortHash(taskId);
  const head = (safe || "task").slice(0, 42);
  return `suisei-sbx-${head}-${suffix}`;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function isPathInsideOrEqual(target: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function normalizeMemoryArg(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return DEFAULT_SANDBOX_MEMORY;
  return /^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/.test(trimmed) ? trimmed : DEFAULT_SANDBOX_MEMORY;
}

export function extractTargetIpv4(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let host = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(host)) {
    try {
      host = new URL(host).hostname;
    } catch {
      return undefined;
    }
  } else {
    host = host.replace(/\/.*$/, "").replace(/:\d+$/, "");
  }
  host = host.replace(/^\[|\]$/g, "").trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined;
  if (host.startsWith("127.") || host === "0.0.0.0") return undefined;
  return host;
}

const DIRECT_CALLBACK_CACHE_TTL_MS = 15_000;

/**
 * Cache for host-netns discovery results.
 *
 * `listCallbackCandidates` is called while building sandbox options, i.e. on the hot path right
 * before a Subagent starts. Shelling out to `docker run` there can consume a short task's entire
 * time budget (measured: a 120 ms budget lost the race outright), so a cold call returns the
 * in-process answer immediately and warms this cache in the background instead.
 */
interface HostNetnsSnapshot {
  expiresAtMs: number;
  /** `ip -4 route get <target>` output for the most recent target, if probed. */
  route?: { target: string; dev: string; src: string };
  /** `ip -o -4 addr show` output from the host netns. */
  addrs?: string;
}
let hostNetnsSnapshot: HostNetnsSnapshot | undefined;
let hostNetnsWarmup: Promise<void> | undefined;
const directTunnelCallbackCache = new Map<string, { host?: string; expiresAtMs: number }>();

/**
 * Pick an image to borrow for the host-netns route probe. Prefers an explicit override, then the
 * sandbox image this process already knows about, then any locally present alpine/busybox.
 */
async function pickProbeImage(bin: string): Promise<string | undefined> {
  const explicit =
    process.env["SUISEI_CALLBACK_PROBE_IMAGE"]?.trim() || process.env["SUISEI_SANDBOX_IMAGE"]?.trim();
  if (explicit) return explicit;
  for (const candidate of ["busybox:latest", "alpine:latest"]) {
    try {
      await execFileAsync(bin, ["image", "inspect", candidate], { timeout: 3_000 });
      return candidate;
    } catch {
      // Not present locally.
    }
  }
  return undefined;
}

/**
 * Run `ip ...` inside a container sharing the host network namespace.
 *
 * The `suisei` control container normally sits on a bridge network (`172.24.x.x`) and therefore
 * cannot see the host's `tun0` or its other NICs. A `docker run --network host` probe reuses the
 * host netns and observes the real egress (`dev tun0 src 10.254.1.8`) plus every host interface.
 * Returns stdout, or undefined when Docker/image is unavailable.
 */
async function execInHostNetns(ipArgs: string[]): Promise<string | undefined> {
  const bin = process.env["SUISEI_DOCKER_BIN"]?.trim() || "docker";
  const image = await pickProbeImage(bin);
  if (!image) return undefined;
  try {
    // `--entrypoint ip` avoids inheriting a sandbox image entrypoint that would swallow the command.
    const { stdout } = await execFileAsync(
      bin,
      ["run", "--rm", "--network", "host", "--entrypoint", "ip", image, ...ipArgs],
      { timeout: 5_000 },
    );
    return stdout;
  } catch {
    // Docker unavailable or image missing: caller falls back to the in-process probe.
  }
  return undefined;
}

/** Resolve the target-reachable egress device/src IP by asking the host netns. */
async function probeHostNetnsRoute(
  targetIp: string,
): Promise<{ dev: string; src: string } | undefined> {
  const stdout = await execInHostNetns(["-4", "route", "get", targetIp]);
  if (!stdout) return undefined;
  const dev = /\bdev\s+(\S+)/.exec(stdout)?.[1];
  const src = /\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(stdout)?.[1];
  return dev && src ? { dev, src } : undefined;
}

/** Kick off (or reuse) a background host-netns probe so later calls are instant. */
function warmHostNetns(targetIp: string | undefined): void {
  if (hostNetnsWarmup) return;
  if (hostNetnsSnapshot && hostNetnsSnapshot.expiresAtMs > Date.now()) return;
  hostNetnsWarmup = (async () => {
    const [route, addrs] = await Promise.all([
      targetIp ? probeHostNetnsRoute(targetIp) : Promise.resolve(undefined),
      execInHostNetns(["-o", "-4", "addr", "show"]),
    ]);
    hostNetnsSnapshot = {
      expiresAtMs: Date.now() + DIRECT_CALLBACK_CACHE_TTL_MS,
      ...(route && targetIp ? { route: { target: targetIp, ...route } } : {}),
      ...(addrs ? { addrs } : {}),
    };
  })()
    .catch(() => {
      hostNetnsSnapshot = { expiresAtMs: Date.now() + DIRECT_CALLBACK_CACHE_TTL_MS };
    })
    .finally(() => {
      hostNetnsWarmup = undefined;
    });
}

/**
 * Enumerate local addresses that a target might be able to reach back to, best-first.
 *
 * Only VPN/tunnel devices rank above plain NICs: a bridge-networked control container reports
 * `172.24.x.x`, which targets can never reach, so those are excluded entirely. The list lets the
 * agent rotate when one candidate turns out unreachable instead of betting on a single guess.
 */
export interface CallbackCandidate {
  host: string;
  dev: string;
  /** Why this address might work, for prompt rendering. */
  kind: "configured" | "vpn" | "tailscale" | "lan";
  /** True when the address shares a /24 with the target, which makes a callback far more likely. */
  sameSubnetAsTarget?: boolean;
}

export interface ListCallbackCandidatesOptions {
  /** Comma/space separated IPv4 list from settings; overrides auto-detection when non-empty. */
  configured?: string;
}

/** Parse a comma/space separated IPv4 list, keeping only well-formed entries. */
export function parseCallbackHostList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .filter((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip));
}

export async function listCallbackCandidates(
  targetHostHint?: string,
  options: ListCallbackCandidatesOptions = {},
): Promise<CallbackCandidate[]> {
  const targetIp = extractTargetIpv4(targetHostHint);
  const targetPrefix = targetIp ? targetIp.split(".").slice(0, 3).join(".") : undefined;

  // Explicit configuration wins: the platform's reachable address often is not discoverable from the
  // host (custom routing, NAT, jump host), so a settings value must not be second-guessed.
  const configured = parseCallbackHostList(
    options.configured?.trim() || process.env["SUISEI_CALLBACK_HOST"]?.trim(),
  );
  if (configured.length > 0) {
    return configured.map((host) => ({
      host,
      dev: "configured",
      kind: "configured" as const,
      ...(targetPrefix && host.split(".").slice(0, 3).join(".") === targetPrefix
        ? { sameSubnetAsTarget: true }
        : {}),
    }));
  }

  const seen = new Set<string>();
  const out: CallbackCandidate[] = [];
  const add = (host: string | undefined, dev: string): void => {
    if (!host || seen.has(host)) return;
    if (host.startsWith("127.") || host === "0.0.0.0") return;
    if (isDockerBridgeDefaultIp(host)) return;
    seen.add(host);
    const kind: CallbackCandidate["kind"] = /^(?:tun|tap|wg|vpn|utun)/i.test(dev)
      ? "vpn"
      : /^tailscale/i.test(dev)
        ? "tailscale"
        : "lan";
    out.push({
      host,
      dev,
      kind,
      ...(targetPrefix && host.split(".").slice(0, 3).join(".") === targetPrefix
        ? { sameSubnetAsTarget: true }
        : {}),
    });
  };
  const harvestAddrs = (stdout: string): void => {
    for (const line of stdout.split("\n")) {
      const m = /^\d+:\s+(\S+)\s+inet\s+(\d{1,3}(?:\.\d{1,3}){3})/.exec(line.trim());
      if (!m) continue;
      const dev = m[1];
      const ip = m[2];
      if (!dev || !ip) continue;
      // Skip loopback, docker bridges, veth pairs and fake/proxy interfaces whose addresses are not
      // routable from a target (Mihomo/Clash expose 198.18.0.1/30 as a TUN placeholder).
      if (/^(?:lo|docker|br-|veth|mihomo|clash|meta)/i.test(dev)) continue;
      if (/^198\.1[89]\./.test(ip)) continue;
      add(ip, dev);
    }
  };

  // 1) Host netns view: the authoritative route a target's callback will follow. A warm snapshot is
  // used as-is; on a cold call the in-process probe answers now and the host probe fills the cache
  // in the background, so we never block Subagent startup on `docker run`.
  const nowMs = Date.now();
  const snapshot =
    hostNetnsSnapshot && hostNetnsSnapshot.expiresAtMs > nowMs ? hostNetnsSnapshot : undefined;
  if (!snapshot) warmHostNetns(targetIp && !isDockerBridgeDefaultIp(targetIp) ? targetIp : undefined);
  if (snapshot?.route && targetIp && snapshot.route.target === targetIp) {
    add(snapshot.route.src, snapshot.route.dev);
  }
  // 2) Host netns interfaces: a bridge-networked control container only sees its own 172.24.x.x,
  // so enumerate the host's real VPN/tailscale/LAN addresses from the cached host snapshot.
  if (snapshot?.addrs) harvestAddrs(snapshot.addrs);
  // 3) Local interfaces as a last resort (host-network or bare-metal deployments).
  try {
    const { stdout } = await execFileAsync("ip", ["-o", "-4", "addr", "show"], { timeout: 1_500 });
    harvestAddrs(stdout);
  } catch {
    // Non-Linux: rely on the host probe only.
  }

  // Ordering: an address in the target's own /24 is the most likely callback path (that is what
  // benchmark platforms usually provide), then VPN, then tailscale, then plain LAN.
  const rank = { vpn: 0, tailscale: 1, lan: 2 } as const;
  out.sort((a, b) => {
    const sa = a.sameSubnetAsTarget ? 0 : 1;
    const sb = b.sameSubnetAsTarget ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return rank[a.kind as keyof typeof rank] - rank[b.kind as keyof typeof rank];
  });
  return out;
}

/**
 * Resolve a target-reachable local callback IP when running inside the control
 * container or host network namespace (e.g. OpenVPN `tun0` inside `suisei`),
 * without hardcoding fixed ports.
 */
export async function resolveDirectTunnelCallbackHost(
  targetHostHint?: string,
  execIpRoute: (args: string[]) => Promise<{ stdout: string }> = (args) =>
    execFileAsync("ip", args, { timeout: 1_500 }),
): Promise<string | undefined> {
  const explicit = process.env["SUISEI_CALLBACK_HOST"]?.trim();
  if (explicit) return explicit;

  const targetIp = extractTargetIpv4(targetHostHint);
  if (!targetIp) return undefined;

  const prefixKey = targetIp.split(".").slice(0, 2).join(".");
  const nowMs = Date.now();
  const cached = directTunnelCallbackCache.get(prefixKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.host;
  }

  const isVpnDev = (dev: string): boolean => /^(?:tun|tap|wg|vpn|utun)/i.test(dev);
  const usableSrc = (src: string): boolean =>
    !src.startsWith("127.") && !isDockerBridgeDefaultIp(src);

  let resolved: string | undefined;
  try {
    const { stdout } = await execIpRoute(["-4", "route", "get", targetIp]);
    const dev = /\bdev\s+(\S+)/.exec(stdout)?.[1];
    const srcIp = /\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(stdout)?.[1];
    if (dev && isVpnDev(dev) && srcIp && usableSrc(srcIp)) {
      resolved = srcIp;
    }
  } catch {
    // Non-Linux or missing `ip` command: try the host-netns probe instead.
  }

  // Bridge-networked control container cannot see the host VPN interface; use the cached host
  // snapshot and warm it in the background rather than blocking on `docker run`. This runs on the
  // Subagent-start path, where a multi-second probe would consume a short task's whole budget.
  if (!resolved && !isDockerBridgeDefaultIp(targetIp)) {
    const snapshot =
      hostNetnsSnapshot && hostNetnsSnapshot.expiresAtMs > Date.now() ? hostNetnsSnapshot : undefined;
    const route = snapshot?.route?.target === targetIp ? snapshot.route : undefined;
    if (route && isVpnDev(route.dev) && usableSrc(route.src)) {
      resolved = route.src;
    } else {
      warmHostNetns(targetIp);
    }
  }

  directTunnelCallbackCache.set(prefixKey, {
    host: resolved,
    expiresAtMs: nowMs + DIRECT_CALLBACK_CACHE_TTL_MS,
  });
  return resolved;
}

function isDockerBridgeDefaultIp(ip: string): boolean {
  // Docker's default bridge is 172.17.0.0/16, but user-defined networks get other 172.x ranges
  // (this deployment uses 172.24/172.25). Any 172.16.0.0/12 address handed to a target is
  // unreachable, so treat the whole range as a bridge address rather than only 172.17.
  return /^172\.(?:1[6-9]|2\d|3[01])\./.test(ip);
}

/** Build a `docker exec` shell invocation for running a command inside a Task container. */
export function buildDockerExecShellCommand(options: {
  containerName: string;
  cwd: string;
  command: string;
  dockerBin?: string;
  timeoutSec?: number;
  env?: Record<string, string>;
}): string {
  const dockerBin = options.dockerBin?.trim() || "docker";
  const args: string[] = [dockerBin, "exec", "-i", "-w", options.cwd];
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined) {
        args.push("-e", `${key}=${value}`);
      }
    }
  }
  args.push(options.containerName);
  if (options.timeoutSec !== undefined && options.timeoutSec > 0) {
    args.push("timeout", "-k", "2", String(Math.ceil(options.timeoutSec)));
  }
  args.push("bash", "-c", options.command);
  return `exec ${args.map(shellQuote).join(" ")}`;
}

/**
 * Manages one isolated long-lived Docker sandbox container per active Task.
 *
 * Parallel Subagents and `background_process` invocations for the same Task share
 * that Task's container (`suisei-sbx-<taskId>`), getting isolated process/network/port
 * namespaces, cgroup resource limits, and deterministic teardown on task finish.
 */
export class DockerSandboxManager {
  private readonly getConfig: () => DockerSandboxConfig;
  private readonly runner: DockerExecRunner;
  private readonly activeContainers = new Map<
    string,
    { containerName: string; signature: string; callback?: DockerTaskCallbackEndpoint }
  >();
  private readonly inFlightStarts = new Map<string, Promise<string>>();
  private readonly callbackHostCache = new Map<string, string | null>();
  private selfMountsPromise: Promise<ContainerMountInfo[]> | undefined;
  private lastProbe:
    | { result: { available: boolean; reason?: string }; checkedAtMs: number }
    | undefined;
  private inFlightProbe:
    | Promise<{ available: boolean; reason?: string }>
    | undefined;

  constructor(
    configOrGetter: DockerSandboxConfig | (() => DockerSandboxConfig) = {},
    runner: DockerExecRunner = defaultDockerRunner,
  ) {
    this.getConfig =
      typeof configOrGetter === "function" ? configOrGetter : () => configOrGetter;
    this.runner = runner;
  }

  /** Probe whether the Docker daemon is reachable from this runtime. */
  async probeAvailable(): Promise<{ available: boolean; reason?: string }> {
    const bin = this.getConfig().dockerBin?.trim() || "docker";
    try {
      await this.runner(bin, ["info", "--format", "{{.ServerVersion}}"], 5_000);
      return { available: true };
    } catch (err) {
      return {
        available: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Probe Docker daemon availability with short TTL caching and in-flight
   * deduplication so concurrent Subagent dispatches do not repeatedly spawn `docker info`.
   */
  async probeAvailableCached(
    ttlMs = 15_000,
  ): Promise<{ available: boolean; reason?: string }> {
    const now = Date.now();
    if (this.lastProbe && now - this.lastProbe.checkedAtMs < ttlMs) {
      return this.lastProbe.result;
    }
    if (this.inFlightProbe) {
      return this.inFlightProbe;
    }
    const probePromise = this.probeAvailable()
      .then((result) => {
        this.lastProbe = { result, checkedAtMs: Date.now() };
        return result;
      })
      .finally(() => {
        if (this.inFlightProbe === probePromise) {
          this.inFlightProbe = undefined;
        }
      });
    this.inFlightProbe = probePromise;
    return probePromise;
  }

  private async getSelfContainerMounts(): Promise<ContainerMountInfo[]> {
    if (this.selfMountsPromise) return this.selfMountsPromise;
    this.selfMountsPromise = (async () => {
      if (!existsSync("/.dockerenv")) return [];
      const containerId = process.env["HOSTNAME"]?.trim();
      if (!containerId) return [];
      const bin = this.getConfig().dockerBin?.trim() || "docker";
      try {
        const { stdout } = await this.runner(
          bin,
          ["inspect", containerId, "--format", "{{json .Mounts}}"],
          5_000,
        );
        const parsed = JSON.parse(stdout.trim() || "[]") as unknown;
        return Array.isArray(parsed) ? (parsed as ContainerMountInfo[]) : [];
      } catch {
        return [];
      }
    })();
    return this.selfMountsPromise;
  }

  /**
   * Translate a path inside the control plane into the matching host path so
   * sibling `docker run -v <host>:<container>` mounts work in both bare-host and
   * Docker-out-of-Docker deployments.
   */
  async resolveHostBindPath(containerPath: string, dataRoot?: string): Promise<string> {
    const absTarget = resolve(containerPath);
    const cfg = this.getConfig();
    const explicitHostData = cfg.hostDataDir?.trim() || process.env["SUISEI_SANDBOX_HOST_DATA_DIR"]?.trim();
    if (explicitHostData && dataRoot && isPathInsideOrEqual(absTarget, dataRoot)) {
      const rel = relative(resolve(dataRoot), absTarget);
      return rel ? join(explicitHostData, rel) : explicitHostData;
    }

    const mounts = await this.getSelfContainerMounts();
    let bestMount: { source: string; dest: string } | undefined;
    for (const m of mounts) {
      if (!m.Source || !m.Destination) continue;
      if (!isPathInsideOrEqual(absTarget, m.Destination)) continue;
      if (!bestMount || m.Destination.length > bestMount.dest.length) {
        bestMount = { source: m.Source, dest: m.Destination };
      }
    }
    if (bestMount) {
      const rel = relative(resolve(bestMount.dest), absTarget);
      return rel ? join(bestMount.source, rel) : bestMount.source;
    }
    return absTarget;
  }

  /** Build deduplicated `-v host:container:mode` pairs for a Task sandbox container. */
  private async computeBindMounts(
    spec: DockerTaskContainerSpec,
  ): Promise<Array<{ hostPath: string; containerPath: string; mode: "rw" | "ro" }>> {
    const mounts: Array<{ hostPath: string; containerPath: string; mode: "rw" | "ro" }> = [];
    const rwRoots: string[] = [];

    const addMount = async (pathStr: string, mode: "rw" | "ro"): Promise<void> => {
      const absContainer = resolve(pathStr);
      if (mounts.some((m) => resolve(m.containerPath) === absContainer)) return;
      if (mode === "ro" && rwRoots.some((rw) => isPathInsideOrEqual(absContainer, rw))) return;
      if (!existsSync(absContainer)) return;
      const hostPath = await this.resolveHostBindPath(absContainer, spec.dataRoot);
      mounts.push({ hostPath, containerPath: absContainer, mode });
      if (mode === "rw") rwRoots.push(absContainer);
    };

    if (spec.taskRoot) {
      await addMount(spec.taskRoot, "rw");
    } else {
      await addMount(spec.cwd, "rw");
    }
    if (spec.sharedArtifactsDir) {
      await addMount(spec.sharedArtifactsDir, "rw");
    }

    for (const roPath of spec.extraReadOnlyPaths ?? []) {
      const absRo = resolve(roPath);
      // `/opt/suisei-skills` is already packaged into `suisei-sandbox:latest`;
      // avoid mounting container-internal `/opt/suisei-skills*` paths across containers.
      if (absRo === "/opt/suisei-skills" || absRo.startsWith("/opt/suisei-skills/")) {
        continue;
      }
      await addMount(absRo, "ro");
    }
    return mounts;
  }

  /** Return the host-reachable callback endpoint published for a Task sandbox, if active. */
  getTaskCallbackEndpoint(taskId: string): DockerTaskCallbackEndpoint | undefined {
    return this.activeContainers.get(taskId)?.callback;
  }

  private async resolveCallbackHost(
    cfg: DockerSandboxConfig,
    bin: string,
    image: string,
    network: string,
    targetHostHint?: string,
  ): Promise<string | undefined> {
    const explicit = cfg.callbackHost?.trim() || process.env["SUISEI_CALLBACK_HOST"]?.trim();
    if (explicit) return explicit;
    if (network === "host" || network === "none") return undefined;

    const targetIp = extractTargetIpv4(targetHostHint);
    if (!targetIp) return undefined;
    const prefixKey = targetIp.split(".").slice(0, 2).join(".");
    if (this.callbackHostCache.has(prefixKey)) {
      return this.callbackHostCache.get(prefixKey) ?? undefined;
    }

    try {
      const { stdout } = await this.runner(
        bin,
        ["run", "--rm", "--network", "host", image, "ip", "-4", "route", "get", targetIp],
        5_000,
      );
      const match = /\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(stdout);
      const srcIp = match?.[1];
      if (
        srcIp &&
        !srcIp.startsWith("127.") &&
        (!isDockerBridgeDefaultIp(srcIp) || isDockerBridgeDefaultIp(targetIp))
      ) {
        this.callbackHostCache.set(prefixKey, srcIp);
        return srcIp;
      }
    } catch {
      // Target route detection failed (e.g. stripped image or isolated test runner).
    }
    this.callbackHostCache.set(prefixKey, null);
    return undefined;
  }

  private async allocateCallbackPorts(
    taskId: string,
    bin: string,
  ): Promise<{ port: number; altPort: number }> {
    const used = new Set<number>();
    for (const entry of this.activeContainers.values()) {
      if (entry.callback) {
        used.add(entry.callback.port);
        used.add(entry.callback.altPort);
      }
    }
    try {
      const { stdout } = await this.runner(
        bin,
        ["ps", "--filter", "label=suisei.sandbox=true", "--format", "{{.Ports}}"],
        5_000,
      );
      const portRe = /:(\d+)->/g;
      let m: RegExpExecArray | null;
      while ((m = portRe.exec(stdout)) !== null) {
        const p = Number(m[1]);
        if (Number.isInteger(p) && p > 0) used.add(p);
      }
    } catch {
      // Non-fatal in mocked or restricted environments.
    }

    let candidate = 36000 + (shortHash(taskId).split("").reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 0) % 6000) * 2;
    if (candidate < 36000 || candidate >= 48000) candidate = 36000;
    for (let step = 0; step < 500; step += 1) {
      const p = 36000 + ((candidate - 36000 + step * 2) % 12000);
      if (!used.has(p) && !used.has(p + 1)) {
        return { port: p, altPort: p + 1 };
      }
    }
    return { port: candidate, altPort: candidate + 1 };
  }

  /**
   * Ensure the Task's sandbox container is running and return its container name.
   * Concurrent calls for the same `taskId` share one startup promise.
   */
  async ensureTaskContainer(spec: DockerTaskContainerSpec): Promise<string> {
    const existingPending = this.inFlightStarts.get(spec.taskId);
    if (existingPending) return existingPending;

    const promise = this.ensureTaskContainerImpl(spec).finally(() => {
      if (this.inFlightStarts.get(spec.taskId) === promise) {
        this.inFlightStarts.delete(spec.taskId);
      }
    });
    this.inFlightStarts.set(spec.taskId, promise);
    return promise;
  }

  private async ensureTaskContainerImpl(spec: DockerTaskContainerSpec): Promise<string> {
    const cfg = this.getConfig();
    const bin = cfg.dockerBin?.trim() || "docker";
    const image = cfg.image?.trim() || DEFAULT_SANDBOX_IMAGE;
    const memory = normalizeMemoryArg(cfg.memory);
    const cpus =
      typeof cfg.cpus === "number" && Number.isFinite(cfg.cpus) && cfg.cpus > 0
        ? cfg.cpus
        : DEFAULT_SANDBOX_CPUS;
    const pidsLimit =
      typeof cfg.pidsLimit === "number" && Number.isFinite(cfg.pidsLimit) && cfg.pidsLimit >= 16
        ? Math.floor(cfg.pidsLimit)
        : DEFAULT_SANDBOX_PIDS_LIMIT;
    const network = cfg.network?.trim() || "";
    const containerName = dockerSandboxContainerName(spec.taskId);
    const callbackHost = await this.resolveCallbackHost(
      cfg,
      bin,
      image,
      network,
      spec.targetHostHint,
    );
    const signature = JSON.stringify({
      image,
      memory,
      cpus,
      pidsLimit,
      network,
      callbackHost: callbackHost ?? "",
      taskRoot: spec.taskRoot ? resolve(spec.taskRoot) : resolve(spec.cwd),
    });

    const cached = this.activeContainers.get(spec.taskId);
    if (cached && cached.signature === signature) {
      try {
        const { stdout } = await this.runner(bin, [
          "inspect",
          "-f",
          "{{.State.Running}}",
          containerName,
        ]);
        if (stdout.trim() === "true") {
          return containerName;
        }
      } catch {
        this.activeContainers.delete(spec.taskId);
      }
    }

    // Remove any stale/stopped container bearing the same deterministic name before recreate.
    try {
      const { stdout } = await this.runner(bin, [
        "inspect",
        "-f",
        "{{.State.Running}}",
        containerName,
      ]);
      if (stdout.trim() === "true" && (!cached || cached.signature === signature) && !callbackHost) {
        this.activeContainers.set(spec.taskId, { containerName, signature });
        return containerName;
      }
      await this.runner(bin, ["rm", "-f", containerName]);
    } catch {
      // Container does not exist yet.
    }

    const callback: DockerTaskCallbackEndpoint | undefined =
      callbackHost && network !== "host" && network !== "none"
        ? {
            host: callbackHost,
            ...(await this.allocateCallbackPorts(spec.taskId, bin)),
          }
        : undefined;

    const mounts = await this.computeBindMounts(spec);
    const runArgs: string[] = [
      "run",
      "-d",
      "--name",
      containerName,
      "--label",
      "suisei.sandbox=true",
      "--label",
      `suisei.taskId=${spec.taskId}`,
      "--label",
      `suisei.taskSlug=${basename(spec.taskRoot ?? spec.cwd)}`,
      "--init",
      "--memory",
      memory,
      "--cpus",
      String(cpus),
      "--pids-limit",
      String(pidsLimit),
      "--ulimit",
      `fsize=${DEFAULT_SANDBOX_FSIZE_BYTES}:${DEFAULT_SANDBOX_FSIZE_BYTES}`,
      "--tmpfs",
      DEFAULT_SANDBOX_TMPFS_SPEC,
      "--cap-drop=ALL",
      "--cap-add=NET_RAW",
      "--cap-add=NET_BIND_SERVICE",
      "--security-opt",
      "no-new-privileges:true",
      "-e",
      "HOME=/tmp/suisei-home",
      "-e",
      "DEBIAN_FRONTEND=noninteractive",
      "-e",
      "GIT_TERMINAL_PROMPT=0",
      "-e",
      "PATH=/opt/ctf-venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ];
    if (callback) {
      runArgs.push(
        "-p",
        `${callback.host}:${callback.port}:${callback.port}`,
        "-p",
        `${callback.host}:${callback.altPort}:${callback.altPort}`,
        "-e",
        `SUISEI_CALLBACK_HOST=${callback.host}`,
        "-e",
        `SUISEI_CALLBACK_PORT=${callback.port}`,
        "-e",
        `SUISEI_CALLBACK_PORT_ALT=${callback.altPort}`,
      );
    }
    if (network) {
      runArgs.push("--network", network);
    }
    for (const m of mounts) {
      runArgs.push("-v", `${m.hostPath}:${m.containerPath}:${m.mode}`);
    }
    runArgs.push(image, "sleep", "infinity");

    await this.runner(bin, runArgs, 60_000);
    this.activeContainers.set(spec.taskId, {
      containerName,
      signature,
      ...(callback ? { callback } : {}),
    });
    return containerName;
  }

  /** Stop and remove a Task's sandbox container cleanly. */
  async destroyTaskContainer(taskId: string): Promise<boolean> {
    const pending = this.inFlightStarts.get(taskId);
    if (pending) {
      await pending.catch(() => {});
    }
    const bin = this.getConfig().dockerBin?.trim() || "docker";
    const containerName = dockerSandboxContainerName(taskId);
    const hadRecord = this.activeContainers.delete(taskId);
    try {
      await this.runner(bin, ["rm", "-f", containerName], 15_000);
      return true;
    } catch {
      return hadRecord;
    }
  }

  /** Remove all active sandbox containers tracked (and any labeled orphans). */
  async cleanupAll(): Promise<number> {
    const bin = this.getConfig().dockerBin?.trim() || "docker";
    const trackedIds = [...this.activeContainers.keys()];
    let removed = 0;
    for (const taskId of trackedIds) {
      if (await this.destroyTaskContainer(taskId)) removed += 1;
    }
    try {
      const { stdout } = await this.runner(bin, [
        "ps",
        "-aq",
        "--filter",
        "label=suisei.sandbox=true",
      ]);
      const orphanIds = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (orphanIds.length > 0) {
        await this.runner(bin, ["rm", "-f", ...orphanIds], 15_000);
        removed += orphanIds.length;
      }
    } catch {
      // Docker may be unavailable in local-only mode.
    }
    return removed;
  }
}
