import type { Task } from "../types.ts";

const IPV4_EXACT_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_FIND_RE = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;
const EXCLUSION_HINT_RE = /(已排除|不是目标|非目标|非本[题容器]|误扫|兄弟容器|禁止|已停用|旧入口)/;

function isValidIpv4(ip: string): boolean {
  const match = IPV4_EXACT_RE.exec(ip.trim());
  if (!match) return false;
  for (let i = 1; i <= 4; i++) {
    const octet = Number(match[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return false;
  }
  return true;
}

/** Extract a valid IPv4 host from `10.0.0.5`, `10.0.0.5:8080`, or `http://10.0.0.5:8080/path`. */
export function extractIpv4Host(reference: string): string | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return null;
    }
  } else {
    candidate = candidate.split("/")[0] ?? candidate;
    const colonIdx = candidate.indexOf(":");
    if (colonIdx !== -1) {
      candidate = candidate.slice(0, colonIdx);
    }
  }

  return isValidIpv4(candidate) ? candidate : null;
}

/** Check whether two IPv4 addresses sit in the exact same `/24` subnet. */
export function sameIpv4Slash24(ipA: string, ipB: string): boolean {
  if (!isValidIpv4(ipA) || !isValidIpv4(ipB)) return false;
  const a = ipA.split(".");
  const b = ipB.split(".");
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export interface TaskContainerScope {
  activeEntrypoints: string[];
  stoppedEntrypoints: string[];
  entrypoints: string[];
  entryIps: string[];
}

export interface ScopeAssetLike {
  kind: string;
  name: string;
  meta?: Record<string, unknown>;
}

/** Collect external container entrypoints & IPv4 hosts owned by `task`. */
export function extractTaskContainerScope(
  task: Pick<Task, "id" | "externalId">,
  assets: readonly ScopeAssetLike[],
): TaskContainerScope {
  const containerAssets = assets.filter(
    (asset) =>
      asset.kind === "host" &&
      (typeof asset.meta?.["container_status"] === "string" ||
        (Boolean(task.externalId) && asset.meta?.["unique_code"] === task.externalId)),
  );

  const activeEntrypoints: string[] = [];
  const stoppedEntrypoints: string[] = [];
  const fallbackEntrypoints: string[] = [];

  for (const asset of containerAssets) {
    const status = asset.meta?.["container_status"];
    if (status === "available") {
      activeEntrypoints.push(asset.name);
    } else if (status === "stopped") {
      stoppedEntrypoints.push(asset.name);
    } else {
      fallbackEntrypoints.push(asset.name);
    }
  }

  const effective =
    activeEntrypoints.length > 0
      ? [...activeEntrypoints, ...fallbackEntrypoints]
      : [...fallbackEntrypoints, ...stoppedEntrypoints];

  const entryIps = Array.from(
    new Set(effective.map(extractIpv4Host).filter((ip): ip is string => Boolean(ip))),
  );

  return {
    activeEntrypoints,
    stoppedEntrypoints,
    entrypoints: Array.from(new Set(effective)),
    entryIps,
  };
}

export interface CrossContainerViolation {
  blockedIp: string;
  matchingEntryIp: string;
  reason: string;
}

/**
 * Guard external benchmark tasks against sibling-container lateral drift:
 * when a task has platform-assigned container IP(s), reject new agent discoveries
 * targeting other IPv4 hosts in the exact same `/24` platform host subnet.
 */
export function detectCrossContainerViolation(input: {
  task: Pick<Task, "id" | "externalId">;
  assets: readonly ScopeAssetLike[];
  reference?: string | null;
  content?: string;
}): CrossContainerViolation | null {
  if (!input.task.externalId) return null;
  const scope = extractTaskContainerScope(input.task, input.assets);
  if (scope.entryIps.length === 0) return null;

  const entryIpSet = new Set(scope.entryIps);
  const checkIp = (ip: string): CrossContainerViolation | null => {
    if (entryIpSet.has(ip)) return null;
    const match = scope.entryIps.find((entryIp) => sameIpv4Slash24(ip, entryIp));
    if (!match) return null;
    return {
      blockedIp: ip,
      matchingEntryIp: match,
      reason:
        `目标 ${ip} 与本任务平台入口 ${match} 处于同一 /24 宿主网段但非本任务分配地址，` +
        "极可能是并发评测平台上的其他题目容器；严禁从攻击机侧扫描或攻击同网段兄弟容器。" +
        "（真实多节点内网目标需先攻破本任务容器后再从容器内部网络如 172.x 探测）",
    };
  };

  if (input.reference) {
    const refIp = extractIpv4Host(input.reference);
    if (refIp) {
      const violation = checkIp(refIp);
      if (violation) return violation;
    }
  }

  if (input.content && !EXCLUSION_HINT_RE.test(input.content)) {
    const matches = input.content.match(IPV4_FIND_RE) ?? [];
    for (const candidate of matches) {
      if (!isValidIpv4(candidate)) continue;
      const violation = checkIp(candidate);
      if (violation) return violation;
    }
  }

  return null;
}
