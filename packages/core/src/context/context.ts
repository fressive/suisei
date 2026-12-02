import type { Repositories } from "../repositories/interfaces.ts";
import type { Asset, Fact, Possibility } from "../types.ts";

/**
 * Context mechanism (spec §5).
 *
 * Three sources feed a Subagent prompt:
 *
 *   | part      | content                                             | budget |
 *   |-----------|-----------------------------------------------------|--------|
 *   | scope     | Facts related to the current Possibility            | fixed  |
 *   | delta     | Facts added since this agent last looked            | fixed  |
 *   | directive | Goal description, Possibility description, constraints | small |
 *
 * The delta is computed from the Fact graph, never from a Fact-count
 * heuristic and never from the Pi session transcript (spec §5.2).
 */

export interface ContextBudget {
  /** Maximum Facts in the scope portion. */
  maxScopeFacts: number;
  /** Maximum Facts in the delta portion. */
  maxDeltaFacts: number;
  /** How many ancestor Facts to keep per causal path. */
  maxAncestorsPerPath: number;
  /** Approximate character budget for the whole rendered context. */
  maxChars: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxScopeFacts: 40,
  maxDeltaFacts: 20,
  maxAncestorsPerPath: 3,
  maxChars: 24000,
};

export interface ScopeOptions {
  /** Path prefix used to group relevant Facts. */
  pathPrefix?: string;
  /** How far to walk causal ancestors. */
  maxAncestorsPerPath?: number;
}

export interface ScopeResult {
  /** Facts directly supporting the Possibility. */
  direct: Fact[];
  /** Facts reachable by walking causal edges backwards. */
  ancestors: Fact[];
  /** Facts sharing the path prefix with the Possibility. */
  pathRelated: Fact[];
}

/**
 * Compute the scope for a Possibility.
 *
 * Scope is deliberately over-inclusive in each tier and relies on the pruning
 * pass to cut it down — that keeps the selection logic simple and predictable
 * instead of trying to be clever about relevance.
 */
export function computeScope(
  repos: Repositories,
  taskId: string,
  possibility: Possibility,
  options: ScopeOptions = {},
): ScopeResult {
  const maxAncestors = options.maxAncestorsPerPath ?? DEFAULT_CONTEXT_BUDGET.maxAncestorsPerPath;
  const retracted = new Set(repos.facts.listRetractedIds(taskId));

  // Tier 1: the Possibility's own sources — always kept unless retracted.
  const directIds = repos.possibilities.listSources(possibility.id);
  const direct = repos.facts.getMany(directIds).filter((f) => !retracted.has(f.id));

  // Tier 2: walk causal edges backwards. A Fact's ancestors are the Facts
  // that supported the Possibilities which produced it.
  const ancestors: Fact[] = [];
  const visited = new Set<string>(directIds);
  let frontier = directIds;
  for (let depth = 0; depth < maxAncestors; depth++) {
    const next: string[] = [];
    for (const factId of frontier) {
      const parents = repos.possibilities.listConcluding(factId);
      for (const parent of parents) {
        for (const sourceId of repos.possibilities.listSources(parent.id)) {
          if (visited.has(sourceId)) continue;
          visited.add(sourceId);
          next.push(sourceId);
        }
      }
    }
    if (next.length === 0) break;
    ancestors.push(...repos.facts.getMany(next).filter((f) => !retracted.has(f.id)));
    frontier = next;
  }

  // Tier 3: same-path Facts — the namespace view of the exploration line,
  // including prior negative conclusions (`negative/<path>`) so later rounds
  // do not repeat already-falsified wordlists, endpoints, or hypotheses.
  const prefix = options.pathPrefix ?? possibility.path;
  let pathRelated: Fact[] = [];
  if (prefix) {
    const trimmedPrefix = prefix.trim();
    if (trimmedPrefix) {
      const negativePrefix = trimmedPrefix.startsWith("negative/")
        ? trimmedPrefix
        : `negative/${trimmedPrefix}`;
      const samePath = repos.facts.listByTaskAndPath(taskId, trimmedPrefix);
      const negativeSamePath =
        negativePrefix !== trimmedPrefix
          ? repos.facts.listByTaskAndPath(taskId, negativePrefix)
          : [];
      const seenPathIds = new Set<string>(visited);
      pathRelated = [...samePath, ...negativeSamePath].filter((fact) => {
        if (retracted.has(fact.id) || seenPathIds.has(fact.id)) return false;
        seenPathIds.add(fact.id);
        return true;
      });
    }
  }

  return { direct, ancestors, pathRelated };
}

/**
 * Compute the incremental Facts for an agent.
 *
 * Per spec §5.2 the delta is a true set difference:
 *
 *   1. take the Possibility's from Facts
 *   2. walk `possibility_sources` backwards to get the causally relevant set
 *   3. subtract the Facts this agent has already seen
 *   4. the difference is the delta
 *
 * Two kinds of Fact qualify as "new":
 *
 *   - **causally relevant** — it supports, or is an ancestor of, this
 *     Possibility. The agent may not have seen it yet.
 *   - **discovered after the Possibility was declared** — a parallel line
 *     produced it while this agent was working. The planner could not have
 *     known about it when it chose these sources.
 *
 * Using a real set difference (rather than Cairn's count-based heuristic)
 * avoids both false positives and false negatives.
 */
export function computeDelta(
  repos: Repositories,
  possibility: Possibility,
  seenFactIds: string[],
): Fact[] {
  const seen = new Set(seenFactIds);
  const retracted = new Set(repos.facts.listRetractedIds(possibility.taskId));
  const sourceIds = repos.possibilities.listSources(possibility.id);

  // Causally relevant: the sources themselves plus their causal ancestors.
  const causal = new Set<string>(sourceIds);
  let frontier = [...sourceIds];
  for (let depth = 0; depth < DEFAULT_CONTEXT_BUDGET.maxAncestorsPerPath; depth++) {
    const next: string[] = [];
    for (const factId of frontier) {
      for (const parent of repos.possibilities.listConcluding(factId)) {
        for (const sourceId of repos.possibilities.listSources(parent.id)) {
          if (causal.has(sourceId)) continue;
          causal.add(sourceId);
          next.push(sourceId);
        }
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }

  // The Possibility's own position in the insertion order. Facts written
  // after it are news the planner could not have known about.
  const possibilitySeq = repos.possibilities.getSeq(possibility.id) ?? 0;

  return repos.facts.listByTask(possibility.taskId).filter((fact) => {
    if (retracted.has(fact.id) || seen.has(fact.id)) return false;
    if (causal.has(fact.id)) return true;
    // Discovered after this Possibility was declared. Compared on the
    // insertion sequence, not the timestamp: two Facts written in the
    // same millisecond are unordered by created_at.
    return fact.seq > possibilitySeq;
  });
}

/**
 * Three-tier pruning (spec §5.3).
 *
 * Priority, highest to lowest:
 *   1. keep   — direct sources, Goal description, Possibility description
 *   2. compress — causal ancestors: keep the nearest N per path
 *   3. drop  — path-irrelevant Facts
 *
 * When over budget, cut from the lowest tier up.
 */
export interface PrunedContext {
  kept: Fact[];
  dropped: number;
  /** True when the ancestor tier was truncated to fit the budget. */
  ancestorsTruncated: boolean;
}

export function pruneFacts(
  facts: Fact[],
  budget: {
    maxFacts: number;
    maxAncestorsPerPath: number;
    maxChars: number;
  },
  options: { directIds?: string[] } = {},
): PrunedContext {
  const directIds = new Set(options.directIds ?? []);
  const direct = facts.filter((fact) => directIds.has(fact.id));
  const rest = facts.filter((fact) => !directIds.has(fact.id));

  // Tier 2: ancestors are compressed — keep the nearest N per path.
  const byPath = new Map<string, Fact[]>();
  for (const fact of rest) {
    const list = byPath.get(fact.path) ?? [];
    list.push(fact);
    byPath.set(fact.path, list);
  }
  const compressed: Fact[] = [];
  for (const [, list] of byPath) {
    // Facts are ordered oldest-first; the *nearest* ancestor is the most
    // recent one, so keep the tail.
    compressed.push(...list.slice(-budget.maxAncestorsPerPath));
  }

  // Tier 3: path-irrelevant Facts are dropped outright. Anything not
  // already classified is considered low-value.
  const keepOrder = [...direct, ...compressed];
  const kept: Fact[] = [];
  let chars = 0;
  let dropped = facts.length;
  let ancestorsTruncated = compressed.length < rest.length;

  for (const fact of keepOrder) {
    const cost = fact.content.length + fact.path.length + 32;
    if (kept.length >= budget.maxFacts) {
      dropped--;
      continue;
    }
    if (chars + cost > budget.maxChars) {
      dropped--;
      continue;
    }
    kept.push(fact);
    chars += cost;
  }
  dropped = facts.length - kept.length;

  return { kept, dropped, ancestorsTruncated };
}

/**
 * Assemble the full context for a Subagent.
 */
export interface AssembleContextInput {
  repos: Repositories;
  taskId: string;
  possibility: Possibility;
  agentKey: string;
  budget?: Partial<ContextBudget>;
  /** Extra Facts to always include (e.g. Goal facts). */
  includeFactIds?: string[];
}

export interface ContextSeeds {
  products: string[];
  envPrefixes: string[];
  serviceNames: string[];
  usernames: string[];
}

export interface AssembledContext {
  scope: Fact[];
  delta: Fact[];
  pruned: PrunedContext;
  /** Facts the agent has now seen and should record as seen. */
  seenFactIds: string[];
  /** Cross-branch context stems extracted from task Facts & Assets. */
  contextSeeds?: ContextSeeds;
}

const NOISE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "PWD",
  "LANG",
  "TERM",
  "USER",
  "HOSTNAME",
  "SHELL",
  "LC_ALL",
  "NODE_ENV",
  "PYTHON_VERSION",
  "GOSU_VERSION",
  "PG_SHA256",
  "PG_MAJOR",
  "PG_VERSION",
]);

const NOISE_SERVICE_SLUGS = new Set([
  "utf-8",
  "x-forwarded-for",
  "x-real-ip",
  "user-agent",
  "content-type",
  "content-length",
  "cache-control",
  "accept-encoding",
  "accept-language",
  "set-cookie",
  "scram-sha-256",
  "non-interactive",
  "http-1",
  "text-html",
  "text-plain",
  "application-json",
  "form-data",
  "pc-linux-musl",
  "pc-linux-gnu",
  "x86-64",
  "little-endian",
  "big-endian",
  "python-requests",
  "dot-segments",
  "server-status",
  "status-code",
  "rate-limit",
  "soft-404",
  "brute-force",
  "path-traversal",
  "file-read",
  "double-encoding",
  "url-encoding",
  "same-origin",
  "cross-origin",
  "read-only",
  "no-proxy",
  "pre-auth",
  "single-byte",
  "multi-byte",
  "non-ascii",
  "next-action",
  "next-url",
]);

const ENV_KEY_RE = /\b([A-Z][A-Z0-9]{1,20})_(?:TOKEN|KEY|SECRET|PASS|PASSWORD|URL|URI|HOST|PORT|USER|USERNAME|DB|DSN|API)\b/g;
const KEBAB_SERVICE_RE = /\b([a-z][a-z0-9]{1,16}(?:-[a-z0-9]{2,16})+)\b/g;
const HIGH_SIGNAL_HOST_RE =
  /(?:https?:\/\/|host(?:addr)?=|\/\/)([a-z][a-z0-9-]{2,24})\b|\b([a-z][a-z0-9-]{2,24}):\d{2,5}\b|\b([a-z][a-z0-9]{1,16}-(?:db|api|svc|service|agent|proxy|web|app|worker|server|cache|auth|gateway|node|host))\b/gi;
const NOISE_SLUG_PREFIX_RE = /^(?:[a-z]+\d{2,4}|\d{2,4}|task|agent|goal|pos|fact|cve|ghsa|cwe)-/i;
const PASSWD_USER_RE = /(?:^|\s)([a-z_][a-z0-9_-]{1,20}):[^:\s]*:(?:100\d|[1-9]\d{3,4}):\d+:/gm;

function isNoisyServiceSlug(raw: string): boolean {
  const low = raw.trim().toLowerCase();
  return !low || NOISE_SERVICE_SLUGS.has(low) || NOISE_SLUG_PREFIX_RE.test(low);
}

function pushLimited(target: string[], seen: Set<string>, raw: string, max: number): void {
  const val = raw.trim();
  if (!val || target.length >= max) return;
  const key = val.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  target.push(val);
}

/**
 * Extract compact, cross-branch entity seeds (products, env prefixes, internal
 * service aliases, and discovered usernames) across all non-negative task Facts
 * and Assets so downstream probing subagents never lose early recon terms due
 * to `scope`/`delta` pruning.
 */
export function extractContextSeeds(
  facts: readonly Fact[],
  assets: readonly Asset[],
  maxPerCategory = 8,
): ContextSeeds {
  const products: string[] = [];
  const envPrefixes: string[] = [];
  const serviceNames: string[] = [];
  const usernames: string[] = [];
  const maxServiceNames = Math.max(maxPerCategory, 12);

  const seenProd = new Set<string>();
  const seenEnv = new Set<string>();
  const seenSvc = new Set<string>();
  const seenUser = new Set<string>();

  for (const asset of assets) {
    if (asset.meta?.["container_status"] === "stopped") continue;
    if (typeof asset.meta?.["product"] === "string") {
      pushLimited(products, seenProd, asset.meta["product"], maxPerCategory);
    }
    if (Array.isArray(asset.meta?.["components"])) {
      for (const comp of asset.meta["components"]) {
        if (comp && typeof comp.name === "string") {
          pushLimited(products, seenProd, comp.name, maxPerCategory);
        }
      }
    }
    if (asset.name && !/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(asset.name.trim())) {
      const hostOnly = asset.name.trim().replace(/^https?:\/\//i, "").split(/[:/]/)[0] ?? "";
      if (hostOnly && !/^localhost$/i.test(hostOnly) && !isNoisyServiceSlug(hostOnly)) {
        pushLimited(serviceNames, seenSvc, hostOnly, maxServiceNames);
      }
    }
  }

  const eligibleFacts = facts.filter(
    (fact) =>
      !fact.path.startsWith("negative/") &&
      !fact.path.startsWith("blocked/") &&
      !fact.path.startsWith("infra/"),
  );

  // Pass 1: Extract high-confidence service/host aliases (`hint/*`, `__origin__`, URLs, `host=`, `name:port`, `*-db`/`*-api`/etc.).
  for (const fact of eligibleFacts) {
    const text = fact.content;

    for (const match of text.matchAll(ENV_KEY_RE)) {
      const fullKey = match[0];
      const prefix = match[1];
      if (!fullKey || !prefix || NOISE_ENV_KEYS.has(fullKey)) continue;
      pushLimited(envPrefixes, seenEnv, prefix.toLowerCase(), maxPerCategory);
    }

    for (const match of text.matchAll(HIGH_SIGNAL_HOST_RE)) {
      const candidate = match[1] ?? match[2] ?? match[3];
      if (candidate && !isNoisyServiceSlug(candidate)) {
        pushLimited(serviceNames, seenSvc, candidate.toLowerCase(), maxServiceNames);
      }
    }

    if (fact.path.startsWith("hint/") || fact.path === "__origin__") {
      for (const match of text.matchAll(KEBAB_SERVICE_RE)) {
        const slug = match[1];
        if (slug && !isNoisyServiceSlug(slug)) {
          pushLimited(serviceNames, seenSvc, slug, maxServiceNames);
        }
      }
    }

    for (const match of text.matchAll(PASSWD_USER_RE)) {
      const user = match[1];
      if (user && !/^(?:nobody|www-data|sync|daemon)$/i.test(user)) {
        pushLimited(usernames, seenUser, user, maxPerCategory);
      }
    }
  }

  // Pass 2: Backfill remaining non-noisy kebab service aliases from other facts.
  for (const fact of eligibleFacts) {
    if (serviceNames.length >= maxServiceNames) break;
    for (const match of fact.content.matchAll(KEBAB_SERVICE_RE)) {
      const slug = match[1];
      if (slug && !isNoisyServiceSlug(slug)) {
        pushLimited(serviceNames, seenSvc, slug, maxServiceNames);
      }
    }
  }

  return { products, envPrefixes, serviceNames, usernames };
}

export function assembleContext(input: AssembleContextInput): AssembledContext {
  const budget = { ...DEFAULT_CONTEXT_BUDGET, ...input.budget };
  const scope = computeScope(input.repos, input.taskId, input.possibility, {
    maxAncestorsPerPath: budget.maxAncestorsPerPath,
  });
  const seenFactIds = input.repos.seen.listSeen(input.agentKey);
  const delta = computeDelta(input.repos, input.possibility, seenFactIds);

  const retracted = new Set(input.repos.facts.listRetractedIds(input.taskId));
  const directIds = input.repos.possibilities.listSources(input.possibility.id);
  const scopeCandidates = [
    ...scope.direct,
    ...scope.ancestors,
    ...scope.pathRelated,
    ...input.repos.facts.getMany(input.includeFactIds ?? []).filter((f) => !retracted.has(f.id)),
  ];

  // Deduplicate while preserving tier order.
  const seen = new Set<string>();
  const unique = scopeCandidates.filter((fact) => {
    if (seen.has(fact.id)) return false;
    seen.add(fact.id);
    return true;
  });

  const pruned = pruneFacts(
    unique,
    {
      maxFacts: budget.maxScopeFacts,
      maxAncestorsPerPath: budget.maxAncestorsPerPath,
      maxChars: budget.maxChars,
    },
    { directIds },
  );
  // Normalize kept scope facts to chronological insertion order so sibling
  // subagents sharing overlapping scope facts emit an identical KV prefix.
  const orderedScope = [...pruned.kept].sort((a, b) => a.seq - b.seq);

  // The delta is capped independently of the scope budget.
  const cappedDelta = delta.slice(0, budget.maxDeltaFacts);
  const contextSeeds = extractContextSeeds(
    input.repos.facts.listByTask(input.taskId).filter((f) => !retracted.has(f.id)),
    input.repos.assets.listByTask(input.taskId),
  );

  return {
    scope: orderedScope,
    delta: cappedDelta,
    pruned: { ...pruned, kept: orderedScope },
    seenFactIds: [
      ...new Set([
        ...seenFactIds,
        ...orderedScope.map((f) => f.id),
        ...cappedDelta.map((f) => f.id),
      ]),
    ],
    ...(contextSeeds.products.length > 0 ||
    contextSeeds.envPrefixes.length > 0 ||
    contextSeeds.serviceNames.length > 0 ||
    contextSeeds.usernames.length > 0
      ? { contextSeeds }
      : {}),
  };
}
