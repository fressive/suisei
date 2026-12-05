import type {
  PossibilityCostProfile,
  PossibilityEstimatedTurns,
  PossibilityExpectedCost,
  PossibilityGoalProximity,
  PossibilityReproducibility,
  PossibilityScope,
  PossibilitySearchMode,
  PossibilitySignalStrength,
} from "../types.ts";

/**
 * Deterministic weight table applied to LLM-emitted `cost_profile` checklists.
 *
 * Keeping numeric weights in code (rather than letting the LLM emit unbounded
 * free-form numbers) prevents cross-turn score drift while preserving rich
 * semantic priors across domains (Web, Pentest, CVE, Binary).
 */
export const COST_PROFILE_WEIGHTS = {
  expectedCost: {
    easy: 1.0,
    middle: 3.0,
    hard: 6.0,
  } satisfies Record<PossibilityExpectedCost, number>,
  scope: {
    single_target: 0.0,
    multi_step: 2.0,
    broad_scan: 4.0,
  } satisfies Record<PossibilityScope, number>,
  needBruteforce: 6.5,
  needHeavyAnalysis: 1.0,
  estimatedTurns: {
    few: 0.0,
    moderate: 1.5,
    many: 3.5,
  } satisfies Record<PossibilityEstimatedTurns, number>,
  preconditionsMissing: 18.0,
  requiresStateMutation: 2.0,
  requiresExternalDependency: 4.0,
  reproducibility: {
    high: -1.0,
    medium: 0.0,
    low: 2.0,
  } satisfies Record<PossibilityReproducibility, number>,
  directSignalStrengthH: {
    strong: -3.0,
    medium: -1.2,
    weak: 0.0,
  } satisfies Record<PossibilitySignalStrength, number>,
  goalProximityH: {
    direct_goal: -2.5,
    pivot: -1.0,
    discovery: 0.0,
  } satisfies Record<PossibilityGoalProximity, number>,
} as const;

export interface ChecklistCostBreakdown {
  checklistG: number;
  checklistHAdjustment: number;
  normalizedProfile: Required<PossibilityCostProfile>;
  usedFallbackFields: Array<keyof PossibilityCostProfile>;
}

function readEnumField<T extends string>(
  obj: Record<string, unknown>,
  keys: readonly string[],
  allowed: ReadonlySet<T>,
  aliases?: Record<string, T>,
): T | undefined {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (allowed.has(normalized as T)) return normalized as T;
    if (aliases && normalized in aliases) return aliases[normalized];
  }
  return undefined;
}

function readBoolField(obj: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "number") {
      if (raw === 1) return true;
      if (raw === 0) return false;
    }
    if (typeof raw === "string") {
      const lowered = raw.trim().toLowerCase();
      if (lowered === "true" || lowered === "yes" || lowered === "1") return true;
      if (lowered === "false" || lowered === "no" || lowered === "0") return false;
    }
  }
  return undefined;
}

const VALID_EXPECTED_COST = new Set<PossibilityExpectedCost>(["easy", "middle", "hard"]);
const EXPECTED_COST_ALIASES: Record<string, PossibilityExpectedCost> = {
  low: "easy",
  simple: "easy",
  medium: "middle",
  med: "middle",
  moderate: "middle",
  high: "hard",
  complex: "hard",
};

const VALID_SCOPE = new Set<PossibilityScope>(["single_target", "multi_step", "broad_scan"]);
const SCOPE_ALIASES: Record<string, PossibilityScope> = {
  single: "single_target",
  targeted: "single_target",
  focused: "single_target",
  multi: "multi_step",
  chain: "multi_step",
  broad: "broad_scan",
  wide: "broad_scan",
  scan: "broad_scan",
};

const VALID_TURNS = new Set<PossibilityEstimatedTurns>(["few", "moderate", "many"]);
const TURNS_ALIASES: Record<string, PossibilityEstimatedTurns> = {
  low: "few",
  short: "few",
  small: "few",
  medium: "moderate",
  mid: "moderate",
  high: "many",
  long: "many",
};

const VALID_REPRO = new Set<PossibilityReproducibility>(["high", "medium", "low"]);
const VALID_SIGNAL = new Set<PossibilitySignalStrength>(["strong", "medium", "weak"]);
const SIGNAL_ALIASES: Record<string, PossibilitySignalStrength> = {
  high: "strong",
  mid: "medium",
  moderate: "medium",
  low: "weak",
};

const VALID_PROXIMITY = new Set<PossibilityGoalProximity>(["direct_goal", "pivot", "discovery"]);
const PROXIMITY_ALIASES: Record<string, PossibilityGoalProximity> = {
  direct: "direct_goal",
  goal: "direct_goal",
  final: "direct_goal",
  exploit: "pivot",
  recon: "discovery",
};

const VALID_SEARCH_MODE = new Set<PossibilitySearchMode>(["bfs", "dfs"]);
const SEARCH_MODE_ALIASES: Record<string, PossibilitySearchMode> = {
  breadth: "bfs",
  breadth_first: "bfs",
  shallow: "bfs",
  smoke: "bfs",
  depth: "dfs",
  depth_first: "dfs",
  deep: "dfs",
  exploit: "dfs",
};

/**
 * Parse and validate an arbitrary object or JSON string (from SQLite / LLM output)
 * into a canonical `PossibilityCostProfile`. Accepts both `snake_case` and `camelCase`
 * field names. Returns `undefined` when no valid checklist fields are present.
 */
export function parsePossibilityCostProfile(raw: unknown): PossibilityCostProfile | undefined {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return undefined;

  const expectedCost = readEnumField(
    obj,
    ["expectedCost", "expected_cost"],
    VALID_EXPECTED_COST,
    EXPECTED_COST_ALIASES,
  );
  const scope = readEnumField(obj, ["scope"], VALID_SCOPE, SCOPE_ALIASES);
  const needBruteforce = readBoolField(obj, ["needBruteforce", "need_bruteforce"]);
  const needHeavyAnalysis = readBoolField(obj, ["needHeavyAnalysis", "need_heavy_analysis"]);
  const estimatedTurns = readEnumField(
    obj,
    ["estimatedTurns", "estimated_turns"],
    VALID_TURNS,
    TURNS_ALIASES,
  );
  const preconditionsMet = readBoolField(obj, ["preconditionsMet", "preconditions_met"]);
  const requiresStateMutation = readBoolField(obj, [
    "requiresStateMutation",
    "requires_state_mutation",
  ]);
  const requiresExternalDependency = readBoolField(obj, [
    "requiresExternalDependency",
    "requires_external_dependency",
  ]);
  const reproducibility = readEnumField(obj, ["reproducibility"], VALID_REPRO);
  const directSignalStrength = readEnumField(
    obj,
    ["directSignalStrength", "direct_signal_strength"],
    VALID_SIGNAL,
    SIGNAL_ALIASES,
  );
  const goalProximity = readEnumField(
    obj,
    ["goalProximity", "goal_proximity"],
    VALID_PROXIMITY,
    PROXIMITY_ALIASES,
  );
  const searchMode = readEnumField(
    obj,
    ["searchMode", "search_mode"],
    VALID_SEARCH_MODE,
    SEARCH_MODE_ALIASES,
  );

  const result: PossibilityCostProfile = {
    ...(expectedCost !== undefined ? { expectedCost } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(needBruteforce !== undefined ? { needBruteforce } : {}),
    ...(needHeavyAnalysis !== undefined ? { needHeavyAnalysis } : {}),
    ...(estimatedTurns !== undefined ? { estimatedTurns } : {}),
    ...(preconditionsMet !== undefined ? { preconditionsMet } : {}),
    ...(requiresStateMutation !== undefined ? { requiresStateMutation } : {}),
    ...(requiresExternalDependency !== undefined ? { requiresExternalDependency } : {}),
    ...(reproducibility !== undefined ? { reproducibility } : {}),
    ...(directSignalStrength !== undefined ? { directSignalStrength } : {}),
    ...(goalProximity !== undefined ? { goalProximity } : {}),
    ...(searchMode !== undefined ? { searchMode } : {}),
  };

  return Object.keys(result).length > 0 ? result : undefined;
}

/** Serialize an optional `PossibilityCostProfile` for SQLite persistence. */
export function serializePossibilityCostProfile(
  profile: PossibilityCostProfile | undefined,
): string | null {
  if (!profile) return null;
  const parsed = parsePossibilityCostProfile(profile);
  return parsed ? JSON.stringify(parsed) : null;
}

/**
 * Derive domain-agnostic fallback defaults for missing checklist fields using
 * generic `path` prefix and action keywords in `description`.
 */
export function inferFallbackCostProfile(hint?: {
  path?: string;
  description?: string;
}): Required<PossibilityCostProfile> {
  const path = (hint?.path ?? "").trim().toLowerCase();
  const desc = (hint?.description ?? "").trim().toLowerCase();

  const looksBruteforce =
    /\b(brute[-_ ]?force|fuzz(?:ing)?|wordlist|dictionary|spray(?:ing)?|enumerate|scan|sweep)\b/i.test(
      desc,
    ) ||
    /(爆破|字典|穷举|遍历|枚举|扫描|猜解|喷洒)/.test(desc) ||
    path.includes("brute");

  const looksHeavyAnalysis =
    /\b(audit|decompile|disassemble|reverse|binary[-_ ]?analysis|source[-_ ]?code|full[-_ ]?dump)\b/i.test(
      desc,
    ) || /(全面审计|源码审计|反编译|逆向|全量分析|全量下载)/.test(desc);

  const looksTargetedExploit =
    path.startsWith("vuln/") ||
    path.startsWith("exploit/") ||
    path.startsWith("privesc/") ||
    path.startsWith("cred/") ||
    path.startsWith("goal/") ||
    path.startsWith("harvest/") ||
    (path.startsWith("surface/") && path.split("/").filter(Boolean).length >= 3);

  const looksBroadRecon =
    path.startsWith("recon") ||
    path.startsWith("enum/") ||
    (path.startsWith("surface/") && path.split("/").filter(Boolean).length <= 2) ||
    /\b(discover|inventory|spider|crawl)\b/i.test(desc);

  const expectedCost: PossibilityExpectedCost = looksBruteforce
    ? "hard"
    : looksHeavyAnalysis || looksBroadRecon
      ? "middle"
      : looksTargetedExploit
        ? "easy"
        : "middle";

  const scope: PossibilityScope = looksBruteforce || looksBroadRecon
    ? "broad_scan"
    : looksHeavyAnalysis
      ? "multi_step"
      : "single_target";

  const estimatedTurns: PossibilityEstimatedTurns = looksBruteforce
    ? "many"
    : looksHeavyAnalysis || !looksTargetedExploit
      ? "moderate"
      : "few";

  const directSignalStrength: PossibilitySignalStrength = looksTargetedExploit
    ? "medium"
    : "weak";

  const goalProximity: PossibilityGoalProximity =
    path.startsWith("goal/") ||
    path.startsWith("exploit/") ||
    path.startsWith("privesc/") ||
    path.startsWith("harvest/")
      ? "direct_goal"
      : path.startsWith("vuln/") || path.startsWith("cred/")
        ? "pivot"
        : "discovery";

  return {
    expectedCost,
    scope,
    needBruteforce: looksBruteforce,
    needHeavyAnalysis: looksHeavyAnalysis,
    estimatedTurns,
    preconditionsMet: true,
    requiresStateMutation: false,
    requiresExternalDependency: false,
    reproducibility: looksBruteforce ? "low" : "medium",
    directSignalStrength,
    goalProximity,
    searchMode: looksBroadRecon ? "bfs" : "dfs",
  };
}

const BFS_PATH_RE = /^(?:(?:enum|discover)(?:\/|$)|surface\/[^/]+$)/i;
const DFS_PATH_RE = /^(?:exploit|vuln|privesc|goal|harvest|lateral|binary|reverse|pwn|crypto|misc)(?:\/|$)/i;

/**
 * Resolve whether an exploration branch should run as a shallow, broad `"bfs"`
 * smoke-probe or a focused `"dfs"` deep exploitation line.
 */
export function resolvePossibilitySearchMode(
  hint?: {
    path?: string;
    description?: string;
    costProfile?: PossibilityCostProfile;
  },
  category?: string,
): PossibilitySearchMode {
  const cat = category?.trim().toLowerCase();
  const isBinary = cat === "binary" || cat === "reverse" || cat === "pwn";
  const profile = hint?.costProfile;
  // Never allow speculative non-strong brute-force guessing to escalate into long un-capped DFS.
  if (!isBinary && profile?.needBruteforce && profile.directSignalStrength !== "strong") {
    return "bfs";
  }
  if (profile?.searchMode) {
    return profile.searchMode;
  }
  if (isBinary) {
    return "dfs";
  }
  const path = (hint?.path ?? "").trim().toLowerCase();
  if (DFS_PATH_RE.test(path)) {
    return "dfs";
  }
  if (profile?.goalProximity === "direct_goal" || profile?.directSignalStrength === "strong") {
    return "dfs";
  }
  if (
    BFS_PATH_RE.test(path) ||
    profile?.goalProximity === "discovery" ||
    profile?.scope === "broad_scan"
  ) {
    return "bfs";
  }
  if (
    /(?:横向快筛|多方向|烟雾|浅层|枚举|侦察|bfs|smoke|enumerate|surface)/i.test(
      hint?.description ?? "",
    )
  ) {
    return "bfs";
  }
  return "dfs";
}

/**
 * Fill any missing fields with domain-agnostic fallbacks and compute deterministic
 * checklist contributions for `g(p)` and `h(p)`.
 */
export function computeChecklistCostBreakdown(
  profile: PossibilityCostProfile | undefined,
  fallbackHint?: { path?: string; description?: string },
): ChecklistCostBreakdown {
  const fallback = inferFallbackCostProfile(fallbackHint);
  const usedFallbackFields: Array<keyof PossibilityCostProfile> = [];
  const pick = <K extends keyof PossibilityCostProfile>(
    field: K,
  ): NonNullable<PossibilityCostProfile[K]> => {
    const val = profile?.[field];
    if (val !== undefined) return val as NonNullable<PossibilityCostProfile[K]>;
    usedFallbackFields.push(field);
    return fallback[field];
  };

  const normalizedProfile: Required<PossibilityCostProfile> = {
    expectedCost: pick("expectedCost"),
    scope: pick("scope"),
    needBruteforce: pick("needBruteforce"),
    needHeavyAnalysis: pick("needHeavyAnalysis"),
    estimatedTurns: pick("estimatedTurns"),
    preconditionsMet: pick("preconditionsMet"),
    requiresStateMutation: pick("requiresStateMutation"),
    requiresExternalDependency: pick("requiresExternalDependency"),
    reproducibility: pick("reproducibility"),
    directSignalStrength: pick("directSignalStrength"),
    goalProximity: pick("goalProximity"),
    searchMode: pick("searchMode"),
  };

  let checklistG = 0;
  checklistG += COST_PROFILE_WEIGHTS.expectedCost[normalizedProfile.expectedCost];
  checklistG += COST_PROFILE_WEIGHTS.scope[normalizedProfile.scope];
  if (normalizedProfile.needBruteforce) checklistG += COST_PROFILE_WEIGHTS.needBruteforce;
  if (normalizedProfile.needHeavyAnalysis) checklistG += COST_PROFILE_WEIGHTS.needHeavyAnalysis;
  checklistG += COST_PROFILE_WEIGHTS.estimatedTurns[normalizedProfile.estimatedTurns];
  if (!normalizedProfile.preconditionsMet) {
    checklistG += COST_PROFILE_WEIGHTS.preconditionsMissing;
  }
  if (normalizedProfile.requiresStateMutation) {
    checklistG += COST_PROFILE_WEIGHTS.requiresStateMutation;
  }
  if (normalizedProfile.requiresExternalDependency) {
    checklistG += COST_PROFILE_WEIGHTS.requiresExternalDependency;
  }
  checklistG += COST_PROFILE_WEIGHTS.reproducibility[normalizedProfile.reproducibility];

  const checklistHAdjustment =
    COST_PROFILE_WEIGHTS.directSignalStrengthH[normalizedProfile.directSignalStrength] +
    COST_PROFILE_WEIGHTS.goalProximityH[normalizedProfile.goalProximity];

  return {
    checklistG,
    checklistHAdjustment,
    normalizedProfile,
    usedFallbackFields,
  };
}
