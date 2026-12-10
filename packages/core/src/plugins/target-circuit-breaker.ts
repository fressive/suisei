import { createConnection } from "node:net";
import type { GraphService } from "../graph/graph-service.ts";
import type { Repositories } from "../repositories/interfaces.ts";
import type { AgentRunRecord, Asset, Fact, Task } from "../types.ts";
import {
  isPlatformRunFinishedError,
  markContainerAssetsStopped,
  recordContainerAddresses,
  resolveTaskPlatform,
} from "./sync.ts";
import type { PluginRegistry } from "./types.ts";
import type { WorkspaceManager } from "../orchestrator/workspace.ts";

export interface TargetEndpoint {
  raw: string;
  host: string;
  port: number;
}

export interface EndpointProbeResult {
  endpoint: TargetEndpoint;
  reachable: boolean;
  error?: string;
}

export interface HttpEndpointProbeResult {
  endpoint: TargetEndpoint;
  /** True when the endpoint returned HTTP 502/503 (proxy live, upstream dead). */
  badGateway: boolean;
  status?: number;
  error?: string;
}

export type ProbeTargetEndpointsFn = (
  endpoints: readonly TargetEndpoint[],
  timeoutMs?: number,
) => Promise<EndpointProbeResult[]>;

export type ProbeHttpEndpointsFn = (
  endpoints: readonly TargetEndpoint[],
  timeoutMs?: number,
) => Promise<HttpEndpointProbeResult[]>;

export interface TripCircuitBreakerInput {
  graph: GraphService;
  taskId: string;
  reason: string;
  kind:
    | "platform_finished"
    | "container_start_failed"
    | "restart_budget_exhausted"
    | "target_unreachable";
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface TargetHealthCheckInput {
  taskId: string;
  round: number;
  previousRoundFactCount: number;
  previousRoundEffectiveRuns: number;
  previousRoundTimeoutRuns: number;
  previousRoundNetworkOutages: number;
  recentFacts: readonly Fact[];
  recentRuns: readonly AgentRunRecord[];
  signal?: AbortSignal;
}

export interface TargetHealthCheckResult {
  healthy: boolean;
  tripped?: boolean;
  recovered?: boolean;
  reason?: string;
}

export const TARGET_CIRCUIT_BREAKER_FACT_PATH = "negative/infra/target-circuit-breaker";

const OUTAGE_SIGNAL_RE =
  /(?:完全失联|彻底失联|100%\s*丢包|packet\s+loss|全部?\s*timed?\s*out|connection\s+timed\s+out|connection\s+refused|network\s+is\s+unreachable|host\s+is\s+unreachable|no\s+route\s+to\s+host|靶机不可达|目标不可达|容器不可达|入口.*失联|already\s+finished|already\s+ended|task_finished|run\s+finished|entry-revival|entry-recovery|entry-relocate)/i;

const BAD_GATEWAY_SIGNAL_RE =
  /(?:upstream\s+connect\s+refused|backend[- ]dead|backend[- ]down|recreate[- ]route[- ]exhausted|502\s*Bad\s*Gateway|后端.*(?:未监听|僵死|不可用)|(?:返回|持续|全|均)\s*(?:nginx\s*)?50[23])/i;

const CAPACITY_ERROR_RE =
  /(?:容器(?:数量|配额)?(?:已达)?上限|max.?containers|too\s+many\s+containers|capacity|quota\s+exceeded|resource\s+limit|rate.?limit|429)/i;

/** Whether a Task relies on a provisioned/remote container target. */
export function isContainerTask(task: Task, assets: readonly Asset[]): boolean {
  if (task.meta?.requiresContainer === true) return true;
  if (task.meta?.requiresContainer === false) return false;
  return assets.some(
    (asset) =>
      typeof asset.meta?.["container_status"] === "string" ||
      typeof asset.meta?.["unique_code"] === "string",
  );
}

/** Parse a `host:port` (or `[ipv6]:port`) string into a TCP endpoint. */
export function parseHostPort(raw: string): TargetEndpoint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (candidate.includes("://")) {
    try {
      const parsed = new URL(candidate);
      const port = parsed.port
        ? Number(parsed.port)
        : parsed.protocol === "https:"
          ? 443
          : parsed.protocol === "http:"
            ? 80
            : NaN;
      if (parsed.hostname && Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { raw: trimmed, host: parsed.hostname, port };
      }
      return null;
    } catch {
      return null;
    }
  }

  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx <= 1 || candidate[closeIdx + 1] !== ":") return null;
    const host = candidate.slice(1, closeIdx).trim();
    const port = Number(candidate.slice(closeIdx + 2));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { raw: trimmed, host, port };
  }

  const colonIdx = candidate.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = candidate.slice(0, colonIdx).trim();
  const port = Number(candidate.slice(colonIdx + 1));
  if (!host || host.includes(":") || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { raw: trimmed, host, port };
}

/** Collect unique active container TCP endpoints for a Task. */
export function extractActiveContainerEndpoints(
  task: Task,
  assets: readonly Asset[],
): TargetEndpoint[] {
  const endpoints: TargetEndpoint[] = [];
  const seen = new Set<string>();

  const pushEndpoint = (raw: string): void => {
    const parsed = parseHostPort(raw);
    if (!parsed) return;
    const key = `${parsed.host}:${parsed.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    endpoints.push(parsed);
  };

  for (const asset of assets) {
    if (asset.meta?.["container_status"] === "stopped") continue;
    const isContainerAsset =
      typeof asset.meta?.["container_status"] === "string" ||
      typeof asset.meta?.["unique_code"] === "string" ||
      asset.kind === "host";
    if (!isContainerAsset) continue;
    pushEndpoint(asset.name);
    const metaAddresses = asset.meta?.["addresses"];
    if (Array.isArray(metaAddresses)) {
      for (const addr of metaAddresses) {
        if (typeof addr === "string") pushEndpoint(addr);
      }
    }
  }

  if (endpoints.length === 0 && Array.isArray(task.meta?.lastContainerAddresses)) {
    for (const addr of task.meta.lastContainerAddresses) {
      if (typeof addr === "string") pushEndpoint(addr);
    }
  }

  return endpoints;
}

/** Probe a single TCP host:port with a bounded timeout. */
export function probeTcpEndpoint(
  endpoint: TargetEndpoint,
  timeoutMs = 3_000,
): Promise<EndpointProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host: endpoint.host, port: endpoint.port });

    const finish = (reachable: boolean, error?: string): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve({
        endpoint,
        reachable,
        ...(error ? { error } : {}),
      });
    };

    socket.setTimeout(Math.max(200, timeoutMs));
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false, "timeout"));
    socket.once("error", (err) => finish(false, err.message || "connect error"));
  });
}

/** Probe all candidate target endpoints concurrently. */
export async function probeContainerEndpoints(
  endpoints: readonly TargetEndpoint[],
  timeoutMs = 3_000,
): Promise<EndpointProbeResult[]> {
  if (endpoints.length === 0) return [];
  return Promise.all(endpoints.map((ep) => probeTcpEndpoint(ep, timeoutMs)));
}

/** Probe a single TCP endpoint via HTTP `GET /` to detect persistent proxy 502/503 bad-gateway states. */
export async function probeHttpEndpointBadGateway(
  endpoint: TargetEndpoint,
  timeoutMs = 3_000,
): Promise<HttpEndpointProbeResult> {
  const scheme = endpoint.raw.startsWith("https://") || endpoint.port === 443 ? "https" : "http";
  const url = `${scheme}://${endpoint.host}:${endpoint.port}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs));
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    const badGateway = res.status === 502 || res.status === 503;
    return { endpoint, badGateway, status: res.status };
  } catch (err) {
    return {
      endpoint,
      badGateway: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHttpContainerEndpoints(
  endpoints: readonly TargetEndpoint[],
  timeoutMs = 3_000,
): Promise<HttpEndpointProbeResult[]> {
  if (endpoints.length === 0) return [];
  return Promise.all(endpoints.map((ep) => probeHttpEndpointBadGateway(ep, timeoutMs)));
}

/** Detect whether recent Facts or Subagent runs explicitly report HTTP 502/503 upstream failure. */
export function hasRoundBadGatewaySignals(
  recentFacts: readonly Fact[],
  recentRuns: readonly AgentRunRecord[],
): boolean {
  for (const fact of recentFacts) {
    if (fact.path === TARGET_CIRCUIT_BREAKER_FACT_PATH) continue;
    if (BAD_GATEWAY_SIGNAL_RE.test(fact.content) || BAD_GATEWAY_SIGNAL_RE.test(fact.path)) {
      return true;
    }
  }
  for (const run of recentRuns) {
    if (run.kind !== "subagent") continue;
    if (
      (run.possibilityPath && BAD_GATEWAY_SIGNAL_RE.test(run.possibilityPath)) ||
      (run.possibilityDescription && BAD_GATEWAY_SIGNAL_RE.test(run.possibilityDescription)) ||
      (run.error && BAD_GATEWAY_SIGNAL_RE.test(run.error))
    ) {
      return true;
    }
  }
  return false;
}

/** Detect whether the latest round exhibited target/network outage signals. */
export function hasRoundOutageSignals(input: {
  previousRoundEffectiveRuns: number;
  previousRoundTimeoutRuns: number;
  previousRoundNetworkOutages: number;
  recentFacts: readonly Fact[];
  recentRuns: readonly AgentRunRecord[];
}): boolean {
  if (input.previousRoundNetworkOutages > 0) return true;
  if (input.previousRoundTimeoutRuns > 0 && input.previousRoundEffectiveRuns === 0) return true;
  for (const fact of input.recentFacts) {
    if (fact.path === TARGET_CIRCUIT_BREAKER_FACT_PATH) continue;
    if (OUTAGE_SIGNAL_RE.test(fact.content) || OUTAGE_SIGNAL_RE.test(fact.path)) {
      return true;
    }
  }
  for (const run of input.recentRuns) {
    if (run.kind !== "subagent") continue;
    if (
      (run.possibilityPath && OUTAGE_SIGNAL_RE.test(run.possibilityPath)) ||
      (run.possibilityDescription && OUTAGE_SIGNAL_RE.test(run.possibilityDescription)) ||
      (run.error && OUTAGE_SIGNAL_RE.test(run.error))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Trip the target circuit breaker for a Task: mark its container assets stopped,
 * record a deduplicated negative infra Fact, and mark the Task `stopped`.
 */
export function tripTargetCircuitBreaker(input: TripCircuitBreakerInput): boolean {
  const { graph, taskId, reason, kind, log } = input;
  const task = graph.getTask(taskId);
  if (!task) return false;

  markContainerAssetsStopped(graph, task);

  const existing = graph
    .listFacts(taskId)
    .some((f) => f.path === TARGET_CIRCUIT_BREAKER_FACT_PATH);
  if (!existing) {
    graph.addFact({
      taskId,
      content: `靶机熔断 [${kind}]：${reason}。已停用关联容器资产并自动停止任务，避免无效空转。`,
      path: TARGET_CIRCUIT_BREAKER_FACT_PATH,
      origin: "system",
      discoveredBy: "platform",
    });
  }

  if (task.status !== "stopped" && task.status !== "finished" && task.status !== "completed") {
    graph.setTaskStatus(taskId, "stopped");
  }

  log?.("error", `task ${taskId} 触发靶机熔断 [${kind}]: ${reason}`);
  return true;
}

export interface TargetHealthCheckerOptions {
  graph: GraphService;
  repos: Repositories;
  plugins?: PluginRegistry;
  workspaces?: WorkspaceManager;
  probeEndpoints?: ProbeTargetEndpointsFn;
  probeHttpEndpoints?: ProbeHttpEndpointsFn;
  maxAutoRestarts?: number;
  maxUnreachableRounds?: number;
  maxBadGatewayRounds?: number;
  probeTimeoutMs?: number;
  /** Skip health checks / auto-recovery once goals are satisfied or shutdown begins. */
  shouldSkipHealthCheck?: (taskId: string) => boolean;
  /** Invoked after auto-recovery starts a replacement remote container instance. */
  onContainerRestarted?: (taskId: string) => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Create a per-TaskRunner stateful target health checker that detects ended
 * platform runs, crashed/stopped containers, and persistently unreachable
 * container endpoints, attempting bounded recovery before tripping the breaker.
 */
export function createTaskTargetHealthChecker(
  options: TargetHealthCheckerOptions,
): (input: TargetHealthCheckInput) => Promise<TargetHealthCheckResult> {
  const probe = options.probeEndpoints ?? probeContainerEndpoints;
  const probeHttp = options.probeHttpEndpoints ?? probeHttpContainerEndpoints;
  const maxAutoRestarts = Math.max(0, options.maxAutoRestarts ?? 2);
  const maxUnreachableRounds = Math.max(1, options.maxUnreachableRounds ?? 2);
  const maxBadGatewayRounds = Math.max(1, options.maxBadGatewayRounds ?? 3);
  const probeTimeoutMs = Math.max(200, options.probeTimeoutMs ?? 3_000);

  const perTaskState = new Map<
    string,
    {
      autoRestarts: number;
      outageStreak: number;
      badGatewayStreak: number;
      startFailureStreak: number;
    }
  >();

  const getState = (taskId: string) => {
    let state = perTaskState.get(taskId);
    if (!state) {
      state = { autoRestarts: 0, outageStreak: 0, badGatewayStreak: 0, startFailureStreak: 0 };
      perTaskState.set(taskId, state);
    }
    return state;
  };

  return async (input: TargetHealthCheckInput): Promise<TargetHealthCheckResult> => {
    if (input.signal?.aborted) {
      return { healthy: false, tripped: false, reason: "aborted" };
    }

    const isCheckObsolete = (): boolean => {
      if (input.signal?.aborted) return true;
      const latest = options.graph.getTask(input.taskId);
      if (!latest || latest.status === "stopped" || latest.status === "finished" || latest.status === "completed") {
        return true;
      }
      return Boolean(options.shouldSkipHealthCheck?.(input.taskId));
    };

    const task = options.graph.getTask(input.taskId);
    if (!task) return { healthy: false, tripped: true, reason: "task not found" };
    if (task.status === "stopped" || task.status === "finished" || task.status === "completed") {
      return { healthy: false, tripped: false, reason: `task is ${task.status}` };
    }
    if (options.shouldSkipHealthCheck?.(input.taskId)) {
      return { healthy: true };
    }

    const assets = options.graph.listTaskAssets(input.taskId);
    if (!isContainerTask(task, assets)) {
      return { healthy: true };
    }

    const state = getState(input.taskId);
    const resolved = resolveTaskPlatform(task, options.graph, options.plugins);
    const plugin =
      resolved?.provider.supportsContainer && task.externalId ? resolved.plugin : undefined;

    const tryRecoverContainer = async (triggerReason: string): Promise<TargetHealthCheckResult> => {
      if (isCheckObsolete()) {
        return { healthy: true };
      }
      if (!plugin?.startContainer || !task.externalId) {
        return { healthy: false, tripped: false, reason: triggerReason };
      }
      if (state.autoRestarts >= maxAutoRestarts) {
        const msg = `${triggerReason}，且本轮运行自动重启已达上限 (${state.autoRestarts}/${maxAutoRestarts})`;
        tripTargetCircuitBreaker({
          graph: options.graph,
          taskId: input.taskId,
          reason: msg,
          kind: "restart_budget_exhausted",
          ...(options.log ? { log: options.log } : {}),
        });
        return { healthy: false, tripped: true, reason: msg };
      }

      try {
        if (plugin.closeContainer) {
          await plugin.closeContainer(task.externalId).catch(() => undefined);
        }
        if (isCheckObsolete()) {
          return { healthy: true };
        }
        const started = await plugin.startContainer(task.externalId);
        options.onContainerRestarted?.(input.taskId);
        state.autoRestarts += 1;
        state.startFailureStreak = 0;
        if (started.addresses.length > 0) {
          const latestTask = options.graph.getTask(input.taskId) ?? task;
          recordContainerAddresses(options.graph, options.repos, latestTask, started.addresses, {
            ...(options.workspaces ? { workspaces: options.workspaces } : {}),
            recordResetFact: true,
          });
          options.log?.(
            "info",
            `task ${input.taskId} 靶机异常触发自动恢复 (${state.autoRestarts}/${maxAutoRestarts})，新入口: ${started.addresses.join(", ")}`,
          );
          return { healthy: true, recovered: true };
        }
        return { healthy: false, tripped: false, reason: "容器启动未返回有效地址" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPlatformRunFinishedError(err)) {
          tripTargetCircuitBreaker({
            graph: options.graph,
            taskId: input.taskId,
            reason: msg,
            kind: "platform_finished",
            ...(options.log ? { log: options.log } : {}),
          });
          return { healthy: false, tripped: true, reason: msg };
        }
        if (CAPACITY_ERROR_RE.test(msg)) {
          options.log?.("warn", `task ${input.taskId} 靶机重启暂遇容量限制: ${msg}`);
          return { healthy: true };
        }
        state.startFailureStreak += 1;
        if (state.startFailureStreak >= 2) {
          const fullReason = `容器连续 ${state.startFailureStreak} 次恢复失败: ${msg}`;
          tripTargetCircuitBreaker({
            graph: options.graph,
            taskId: input.taskId,
            reason: fullReason,
            kind: "container_start_failed",
            ...(options.log ? { log: options.log } : {}),
          });
          return { healthy: false, tripped: true, reason: fullReason };
        }
        options.log?.("warn", `task ${input.taskId} 靶机恢复失败，将在下轮复核: ${msg}`);
        return { healthy: false, tripped: false, reason: msg };
      }
    };

    // 1. Check remote platform container status if supported.
    if (plugin?.getChallengeStatus && task.externalId) {
      try {
        const status = await plugin.getChallengeStatus(task.externalId);
        if (status.containerStatus === "available" && status.addresses?.length) {
          recordContainerAddresses(options.graph, options.repos, task, status.addresses, {
            ...(options.workspaces ? { workspaces: options.workspaces } : {}),
            recordResetFact: true,
          });
        } else if (status.containerStatus === "stopped" || status.containerStatus === "none") {
          const recovered = await tryRecoverContainer(
            `平台状态显示容器为 ${status.containerStatus}`,
          );
          if (recovered.tripped || recovered.recovered) {
            return recovered;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isPlatformRunFinishedError(err)) {
          tripTargetCircuitBreaker({
            graph: options.graph,
            taskId: input.taskId,
            reason: msg,
            kind: "platform_finished",
            ...(options.log ? { log: options.log } : {}),
          });
          return { healthy: false, tripped: true, reason: msg };
        }
      }
    }

    // 2. When recent activity reports outage/unreachable signals (or we are already in an outage streak),
    // verify actual TCP reachability of active endpoints before spending another planning/exploration round.
    const badGatewaySignaled = hasRoundBadGatewaySignals(input.recentFacts, input.recentRuns);
    const outageSignaled = hasRoundOutageSignals({
      previousRoundEffectiveRuns: input.previousRoundEffectiveRuns,
      previousRoundTimeoutRuns: input.previousRoundTimeoutRuns,
      previousRoundNetworkOutages: input.previousRoundNetworkOutages,
      recentFacts: input.recentFacts,
      recentRuns: input.recentRuns,
    });
    if (!outageSignaled && state.outageStreak === 0 && !badGatewaySignaled && state.badGatewayStreak === 0) {
      return { healthy: true };
    }

    const latestTask = options.graph.getTask(input.taskId) ?? task;
    const latestAssets = options.graph.listTaskAssets(input.taskId);
    const endpoints = extractActiveContainerEndpoints(latestTask, latestAssets);
    if (endpoints.length === 0) {
      state.outageStreak += 1;
      const recovered = await tryRecoverContainer("无可用靶机入口地址");
      if (recovered.tripped) return recovered;
      if (recovered.recovered) {
        state.outageStreak = 0;
        return recovered;
      }
      if (state.outageStreak >= maxUnreachableRounds) {
        const msg = `连续 ${state.outageStreak} 轮无可用靶机入口地址且无法恢复`;
        tripTargetCircuitBreaker({
          graph: options.graph,
          taskId: input.taskId,
          reason: msg,
          kind: "target_unreachable",
          ...(options.log ? { log: options.log } : {}),
        });
        return { healthy: false, tripped: true, reason: msg };
      }
      return { healthy: true };
    }

    const probeResults = await probe(endpoints, probeTimeoutMs);
    const reachableEndpoints = probeResults.filter((r) => r.reachable).map((r) => r.endpoint);
    if (reachableEndpoints.length > 0) {
      state.outageStreak = 0;
      if (!badGatewaySignaled && state.badGatewayStreak === 0) {
        return { healthy: true };
      }
      const httpResults = await probeHttp(reachableEndpoints, probeTimeoutMs);
      const allBadGateway =
        httpResults.length > 0 && httpResults.every((r) => r.badGateway);
      if (!allBadGateway) {
        state.badGatewayStreak = 0;
        return { healthy: true };
      }

      state.badGatewayStreak += 1;
      const httpDetail = httpResults
        .map((r) => `${r.endpoint.raw}(HTTP ${r.status ?? r.error ?? "502/503"})`)
        .join(", ");
      const subagentRecreates = latestTask.meta?.containerRecreateCount ?? 0;
      const effectiveThreshold = subagentRecreates >= 2 ? Math.min(2, maxBadGatewayRounds) : maxBadGatewayRounds;
      options.log?.(
        "warn",
        `task ${input.taskId} 靶机 HTTP 入口持续上游不可用 (${state.badGatewayStreak}/${effectiveThreshold}): ${httpDetail}`,
      );

      if (state.badGatewayStreak < effectiveThreshold) {
        return { healthy: true };
      }

      if (plugin?.startContainer && task.externalId && subagentRecreates < 2) {
        const recovered = await tryRecoverContainer(`靶机上游持续不可用 (${httpDetail})`);
        if (recovered.tripped) return recovered;
        if (recovered.recovered) {
          const postAssets = options.graph.listTaskAssets(input.taskId);
          const postTask = options.graph.getTask(input.taskId) ?? latestTask;
          const postEndpoints = extractActiveContainerEndpoints(postTask, postAssets);
          if (postEndpoints.length > 0) {
            const postHttp = await probeHttp(postEndpoints, probeTimeoutMs);
            if (postHttp.some((r) => !r.badGateway)) {
              state.badGatewayStreak = 0;
              return { healthy: true, recovered: true };
            }
          }
          return { healthy: true };
        }
      }

      const msg = `连续 ${state.badGatewayStreak} 轮靶机入口返回上游不可用 (${httpDetail})，后端服务无法启动`;
      tripTargetCircuitBreaker({
        graph: options.graph,
        taskId: input.taskId,
        reason: msg,
        kind: "target_unreachable",
        ...(options.log ? { log: options.log } : {}),
      });
      return { healthy: false, tripped: true, reason: msg };
    }

    state.outageStreak += 1;
    const detail = probeResults
      .map((r) => `${r.endpoint.raw}(${r.error ?? "unreachable"})`)
      .join(", ");
    options.log?.(
      "warn",
      `task ${input.taskId} 靶机端口探测全部不可达 (${state.outageStreak}/${maxUnreachableRounds}): ${detail}`,
    );

    if (plugin?.startContainer && task.externalId) {
      const recovered = await tryRecoverContainer(`靶机入口不可达 (${detail})`);
      if (recovered.tripped) return recovered;
      if (recovered.recovered) {
        const postAssets = options.graph.listTaskAssets(input.taskId);
        const postTask = options.graph.getTask(input.taskId) ?? latestTask;
        const postEndpoints = extractActiveContainerEndpoints(postTask, postAssets);
        if (postEndpoints.length > 0) {
          const postProbe = await probe(postEndpoints, probeTimeoutMs);
          if (postProbe.some((r) => r.reachable)) {
            state.outageStreak = 0;
            return { healthy: true, recovered: true };
          }
        }
      }
    }

    if (state.outageStreak >= maxUnreachableRounds) {
      const msg = `连续 ${state.outageStreak} 轮靶机入口全部不可达 (${detail})`;
      tripTargetCircuitBreaker({
        graph: options.graph,
        taskId: input.taskId,
        reason: msg,
        kind: "target_unreachable",
        ...(options.log ? { log: options.log } : {}),
      });
      return { healthy: false, tripped: true, reason: msg };
    }

    return { healthy: true };
  };
}
