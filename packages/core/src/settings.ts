import { gunzipSync, gzipSync } from "node:zlib";
import { now } from "./ids.ts";
import { DEFAULT_CONCURRENCY } from "./orchestrator/concurrency.ts";
import type { SettingsRepository } from "./repositories/interfaces.ts";
import type {
  NekozukiLookupMode,
  PossibilitySelectionMode,
  ProjectSettings,
  RuntimeSettings,
  SchedulePolicy,
  ThinkingLevel,
  VollectionLookupMode,
} from "./types.ts";

const SETTINGS_PREFIX = "runtime.";
const VALID_THINKING_LEVELS = new Set<string>(["", "off", "low", "medium", "high", "xhigh", "max"]);
const VALID_LOOKUP_MODES = new Set<string>(["auto", "online", "offline"]);
const VALID_POSSIBILITY_SELECTION_MODES = new Set<string>(["llm", "programmatic_cost"]);
const VALID_SCHEDULE_POLICIES = new Set<string>([
  "fifo",
  "solves_desc",
  "solves_asc",
  "difficulty_asc",
  "difficulty_desc",
  "adaptive_cost",
]);

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 18 * 60 * 1000;
export const MAX_SUBAGENT_TIMEOUT_MS = 30 * 60 * 1000;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  agentModel: "",
  agentModelLow: "",
  agentModelMedium: "",
  agentModelHigh: "",
  plannerModel: "",
  judgeModel: "",
  supervisorModel: "",
  visionModel: "",
  provider: "",
  thinkingLevel: "",
  maxConcurrentSubagents: DEFAULT_CONCURRENCY.maxConcurrentSubagents,
  maxConcurrentPerTask: DEFAULT_CONCURRENCY.maxConcurrentPerTask,
  maxConcurrentPerProvider: DEFAULT_CONCURRENCY.maxConcurrentPerProvider,
  timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS,
  maxSubagents: 15,
  maxDispatchPerRound: 3,
  softTimeBudgetMinutes: 15,
  hardTimeBudgetMinutes: 0,
  softCostBudgetUsd: 0,
  hardCostBudgetUsd: 0,
  softTokenBudgetM: 0,
  hardTokenBudgetM: 0,
  possibilitySelectionMode: "llm",
  plannerIntervalSubagents: 0,
  autoScheduleEnabled: true,
  requeueOnMaxSubagents: false,
  factDedupEnabled: true,
  factSummaryEnabled: true,
  webAccessEnabled: true,
  dynamicSubagentBudget: true,
  vollectionEnabled: true,
  vollectionBaseUrl: "",
  vollectionMode: "auto",
  nekozukiEnabled: true,
  nekozukiBaseUrl: "",
  nekozukiMode: "auto",
  schedulePolicy: "fifo",
  platformMaxContainers: 5,
  maxConcurrentTasks: 4,
  maxConcurrentRemoteTasks: 2,
  maxConcurrentLocalTasks: 2,
  autoHintAfterMinutes: 0,
  autoHintAfterRounds: 0,
  autoHintAfterTokensM: 0,
  sandboxBackend: "local",
  sandboxDockerImage: "suisei-sandbox:latest",
  sandboxDockerNetwork: "",
  /**
   * Comma/space separated candidate callback IPs advertised to agents (target-reachable addresses).
   * Empty means auto-detect: host-netns VPN/LAN addresses are enumerated and ordered best-first.
   * Set this when the platform's reachable address is not discoverable from the host (custom
   * routing, NAT, jump host), or to pin a specific address per environment.
   */
  callbackHosts: "",
  sandboxDockerMemory: "2g",
  sandboxDockerCpus: 2,
  sandboxDockerPidsLimit: 256,
};

function keyFor(field: keyof RuntimeSettings): string {
  return `${SETTINGS_PREFIX}${field}`;
}

function readPositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

function readNonNegativeNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function readBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return fallback;
}

/**
 * Validate cross-field scheduler concurrency constraints before persisting.
 */
export function validateSchedulerSettings(settings: {
  platformMaxContainers: number;
  maxConcurrentTasks: number;
  maxConcurrentRemoteTasks: number;
  maxConcurrentLocalTasks: number;
}): void {
  if (settings.maxConcurrentRemoteTasks > settings.platformMaxContainers) {
    throw new Error(
      `含远程环境任务并发上限 (${settings.maxConcurrentRemoteTasks}) 不能超过平台最大容器数 (${settings.platformMaxContainers})`,
    );
  }
  if (settings.maxConcurrentRemoteTasks > settings.maxConcurrentTasks) {
    throw new Error(
      `含远程环境任务并发上限 (${settings.maxConcurrentRemoteTasks}) 不能超过总并发上限 (${settings.maxConcurrentTasks})`,
    );
  }
  if (settings.maxConcurrentLocalTasks > settings.maxConcurrentTasks) {
    throw new Error(
      `不含远程环境任务并发上限 (${settings.maxConcurrentLocalTasks}) 不能超过总并发上限 (${settings.maxConcurrentTasks})`,
    );
  }
}

export interface RuntimeSettingsAccessOptions {
  /** Explicit activation flag required before `"host"` sandboxBackend can be loaded or persisted. */
  allowHostSandbox?: boolean;
}

/**
 * Load effective runtime settings by layering persisted SQLite settings
 * over process-level initial defaults (`SuiseiOptions` / env vars).
 */
export function loadRuntimeSettings(
  repo: SettingsRepository,
  initial: Partial<RuntimeSettings> = {},
  options: RuntimeSettingsAccessOptions = {},
): RuntimeSettings {
  const stored = repo.getAll();
  const base: RuntimeSettings = {
    ...DEFAULT_RUNTIME_SETTINGS,
    ...initial,
    ...(initial.maxSubagents === undefined && initial.maxRounds !== undefined
      ? { maxSubagents: initial.maxRounds }
      : {}),
    ...(initial.requeueOnMaxSubagents === undefined && initial.requeueOnMaxRounds !== undefined
      ? { requeueOnMaxSubagents: initial.requeueOnMaxRounds }
      : {}),
  };

  const stringField = (
    field:
      | "agentModel"
      | "agentModelLow"
      | "agentModelMedium"
      | "agentModelHigh"
      | "plannerModel"
      | "judgeModel"
      | "supervisorModel"
      | "visionModel"
      | "provider",
  ): string => {
    const k = keyFor(field);
    return k in stored ? (stored[k] ?? "") : (base[field] ?? "");
  };

  const thinkingRaw =
    keyFor("thinkingLevel") in stored ? stored[keyFor("thinkingLevel")] : base.thinkingLevel;
  const thinkingLevel = VALID_THINKING_LEVELS.has(thinkingRaw ?? "")
    ? ((thinkingRaw ?? "") as ThinkingLevel | "")
    : base.thinkingLevel;

  const policyRaw =
    keyFor("schedulePolicy") in stored ? stored[keyFor("schedulePolicy")] : base.schedulePolicy;
  const schedulePolicy = VALID_SCHEDULE_POLICIES.has(policyRaw ?? "")
    ? ((policyRaw ?? "fifo") as SchedulePolicy)
    : base.schedulePolicy;

  const selectionModeRaw =
    keyFor("possibilitySelectionMode") in stored
      ? stored[keyFor("possibilitySelectionMode")]
      : (base.possibilitySelectionMode ?? "llm");
  const possibilitySelectionMode = VALID_POSSIBILITY_SELECTION_MODES.has(selectionModeRaw ?? "")
    ? ((selectionModeRaw ?? "llm") as PossibilitySelectionMode)
    : "llm";

  const vollectionUrlRaw =
    keyFor("vollectionBaseUrl") in stored
      ? (stored[keyFor("vollectionBaseUrl")] ?? "")
      : (base.vollectionBaseUrl ?? "");
  const vollectionModeRaw =
    keyFor("vollectionMode") in stored
      ? stored[keyFor("vollectionMode")]
      : (base.vollectionMode ?? "auto");
  const vollectionMode = VALID_LOOKUP_MODES.has(vollectionModeRaw ?? "")
    ? ((vollectionModeRaw ?? "auto") as VollectionLookupMode)
    : "auto";

  const nekozukiUrlRaw =
    keyFor("nekozukiBaseUrl") in stored
      ? (stored[keyFor("nekozukiBaseUrl")] ?? "")
      : (base.nekozukiBaseUrl ?? "");
  const nekozukiModeRaw =
    keyFor("nekozukiMode") in stored
      ? stored[keyFor("nekozukiMode")]
      : (base.nekozukiMode ?? "auto");
  const nekozukiMode = VALID_LOOKUP_MODES.has(nekozukiModeRaw ?? "")
    ? ((nekozukiModeRaw ?? "auto") as NekozukiLookupMode)
    : "auto";

  return {
    agentModel: stringField("agentModel"),
    agentModelLow: stringField("agentModelLow"),
    agentModelMedium: stringField("agentModelMedium"),
    agentModelHigh: stringField("agentModelHigh"),
    plannerModel: stringField("plannerModel"),
    judgeModel: stringField("judgeModel"),
    supervisorModel: stringField("supervisorModel"),
    visionModel: stringField("visionModel"),
    provider: stringField("provider"),
    thinkingLevel,
    maxConcurrentSubagents: readPositiveInt(
      stored[keyFor("maxConcurrentSubagents")],
      base.maxConcurrentSubagents,
      1,
    ),
    maxConcurrentPerTask: readPositiveInt(
      stored[keyFor("maxConcurrentPerTask")],
      base.maxConcurrentPerTask,
      1,
    ),
    maxConcurrentPerProvider: readPositiveInt(
      stored[keyFor("maxConcurrentPerProvider")],
      base.maxConcurrentPerProvider,
      1,
    ),
    timeoutMs: readPositiveInt(stored[keyFor("timeoutMs")], base.timeoutMs, 1000),
    maxSubagents: readPositiveInt(
      stored[keyFor("maxSubagents")] ?? stored[keyFor("maxRounds")],
      base.maxSubagents,
      1,
    ),
    maxDispatchPerRound: readPositiveInt(
      stored[keyFor("maxDispatchPerRound")],
      base.maxDispatchPerRound,
      1,
    ),
    plannerIntervalSubagents: readPositiveInt(
      stored[keyFor("plannerIntervalSubagents")],
      base.plannerIntervalSubagents ?? 0,
      0,
    ),
    autoScheduleEnabled: readBoolean(
      stored[keyFor("autoScheduleEnabled")],
      base.autoScheduleEnabled,
    ),
    requeueOnMaxSubagents: readBoolean(
      stored[keyFor("requeueOnMaxSubagents")] ?? stored[keyFor("requeueOnMaxRounds")],
      base.requeueOnMaxSubagents ?? false,
    ),
    factDedupEnabled: readBoolean(stored[keyFor("factDedupEnabled")], base.factDedupEnabled),
    factSummaryEnabled: readBoolean(
      stored[keyFor("factSummaryEnabled")],
      base.factSummaryEnabled ?? true,
    ),
    webAccessEnabled: readBoolean(
      stored[keyFor("webAccessEnabled")],
      base.webAccessEnabled ?? true,
    ),
    dynamicSubagentBudget: readBoolean(
      stored[keyFor("dynamicSubagentBudget")],
      base.dynamicSubagentBudget ?? true,
    ),
    vollectionEnabled: readBoolean(
      stored[keyFor("vollectionEnabled")],
      base.vollectionEnabled ?? true,
    ),
    vollectionBaseUrl: vollectionUrlRaw.trim().replace(/\/+$/, ""),
    vollectionMode,
    nekozukiEnabled: readBoolean(
      stored[keyFor("nekozukiEnabled")],
      base.nekozukiEnabled ?? true,
    ),
    nekozukiBaseUrl: nekozukiUrlRaw.trim().replace(/\/+$/, ""),
    nekozukiMode,
    schedulePolicy,
    restingAfterRounds: readPositiveInt(
      stored[keyFor("restingAfterRounds")],
      base.restingAfterRounds ?? 0,
      0,
    ),
    platformMaxContainers: readPositiveInt(
      stored[keyFor("platformMaxContainers")],
      base.platformMaxContainers,
      1,
    ),
    maxConcurrentTasks: readPositiveInt(
      stored[keyFor("maxConcurrentTasks")],
      base.maxConcurrentTasks,
      1,
    ),
    maxConcurrentRemoteTasks: readPositiveInt(
      stored[keyFor("maxConcurrentRemoteTasks")],
      base.maxConcurrentRemoteTasks,
      0,
    ),
    maxConcurrentLocalTasks: readPositiveInt(
      stored[keyFor("maxConcurrentLocalTasks")],
      base.maxConcurrentLocalTasks,
      0,
    ),
    softTimeBudgetMinutes: readNonNegativeNumber(
      stored[keyFor("softTimeBudgetMinutes")] ?? stored[keyFor("taskTimeBudgetMinutes")],
      base.softTimeBudgetMinutes ?? base.taskTimeBudgetMinutes ?? 0,
    ),
    hardTimeBudgetMinutes: readNonNegativeNumber(
      stored[keyFor("hardTimeBudgetMinutes")],
      base.hardTimeBudgetMinutes ?? 0,
    ),
    softCostBudgetUsd: readNonNegativeNumber(
      stored[keyFor("softCostBudgetUsd")],
      base.softCostBudgetUsd ?? 0,
    ),
    hardCostBudgetUsd: readNonNegativeNumber(
      stored[keyFor("hardCostBudgetUsd")] ?? stored[keyFor("taskCostBudgetUsd")],
      base.hardCostBudgetUsd ?? base.taskCostBudgetUsd ?? 0,
    ),
    softTokenBudgetM: readNonNegativeNumber(
      stored[keyFor("softTokenBudgetM")],
      base.softTokenBudgetM ?? 0,
    ),
    hardTokenBudgetM: readNonNegativeNumber(
      stored[keyFor("hardTokenBudgetM")] ?? stored[keyFor("taskTokenBudgetM")],
      base.hardTokenBudgetM ?? base.taskTokenBudgetM ?? 0,
    ),
    possibilitySelectionMode,
    autoHintAfterMinutes: readNonNegativeNumber(
      stored[keyFor("autoHintAfterMinutes")],
      base.autoHintAfterMinutes,
    ),
    autoHintAfterRounds: readPositiveInt(
      stored[keyFor("autoHintAfterRounds")],
      base.autoHintAfterRounds,
      0,
    ),
    autoHintAfterTokensM: readNonNegativeNumber(
      stored[keyFor("autoHintAfterTokensM")],
      base.autoHintAfterTokensM,
    ),
    sandboxBackend: (() => {
      const storedBackend = stored[keyFor("sandboxBackend")];
      const candidateBackend =
        storedBackend === "docker" || storedBackend === "local" || storedBackend === "host"
          ? storedBackend
          : (base.sandboxBackend ?? "local");
      if (candidateBackend === "host" && !options.allowHostSandbox) {
        return "local";
      }
      return candidateBackend;
    })(),
    sandboxDockerImage:
      stored[keyFor("sandboxDockerImage")]?.trim() ||
      base.sandboxDockerImage ||
      "suisei-sandbox:latest",
    sandboxDockerNetwork:
      stored[keyFor("sandboxDockerNetwork")]?.trim() ??
      base.sandboxDockerNetwork ??
      "",
    callbackHosts: stored[keyFor("callbackHosts")]?.trim() ?? base.callbackHosts ?? "",
    sandboxDockerMemory:
      stored[keyFor("sandboxDockerMemory")]?.trim() ||
      base.sandboxDockerMemory ||
      "2g",
    sandboxDockerCpus: readNonNegativeNumber(
      stored[keyFor("sandboxDockerCpus")],
      base.sandboxDockerCpus ?? 2,
    ),
    sandboxDockerPidsLimit: readPositiveInt(
      stored[keyFor("sandboxDockerPidsLimit")],
      base.sandboxDockerPidsLimit ?? 256,
      16,
    ),
  };
}

/**
 * Validate and persist a partial runtime settings update.
 */
export function saveRuntimeSettings(
  repo: SettingsRepository,
  patch: Partial<RuntimeSettings>,
  initial: Partial<RuntimeSettings> = {},
  options: RuntimeSettingsAccessOptions = {},
): RuntimeSettings {
  const current = loadRuntimeSettings(repo, initial, options);
  const candidate: RuntimeSettings = { ...current };
  const writes: Array<[string, string]> = [];

  const checkString = (
    field:
      | "agentModel"
      | "agentModelLow"
      | "agentModelMedium"
      | "agentModelHigh"
      | "plannerModel"
      | "judgeModel"
      | "supervisorModel"
      | "visionModel"
      | "provider",
    value: unknown,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "string") throw new Error(`${field} must be a string`);
    const trimmed = value.trim();
    candidate[field] = trimmed;
    writes.push([keyFor(field), trimmed]);
  };

  const checkInt = (
    field:
      | "maxConcurrentSubagents"
      | "maxConcurrentPerTask"
      | "maxConcurrentPerProvider"
      | "timeoutMs"
      | "maxSubagents"
      | "maxDispatchPerRound"
      | "plannerIntervalSubagents"
      | "platformMaxContainers"
      | "maxConcurrentTasks"
      | "maxConcurrentRemoteTasks"
      | "maxConcurrentLocalTasks"
      | "autoHintAfterRounds"
      | "restingAfterRounds",
    value: unknown,
    min = 1,
    max?: number,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
      throw new Error(`${field} must be a number >= ${min}`);
    }
    const floored = Math.floor(value);
    if (max !== undefined && floored > max) {
      throw new Error(`${field} must be <= ${max}`);
    }
    candidate[field] = floored;
    writes.push([keyFor(field), String(floored)]);
  };

  const checkNonNegativeNumber = (
    field:
      | "softTimeBudgetMinutes"
      | "hardTimeBudgetMinutes"
      | "softCostBudgetUsd"
      | "hardCostBudgetUsd"
      | "softTokenBudgetM"
      | "hardTokenBudgetM"
      | "autoHintAfterMinutes"
      | "autoHintAfterTokensM",
    value: unknown,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${field} must be a number >= 0`);
    }
    candidate[field] = value;
    writes.push([keyFor(field), String(value)]);
  };

  checkString("agentModel", patch.agentModel);
  checkString("agentModelLow", patch.agentModelLow);
  checkString("agentModelMedium", patch.agentModelMedium);
  checkString("agentModelHigh", patch.agentModelHigh);
  checkString("plannerModel", patch.plannerModel);
  checkString("judgeModel", patch.judgeModel);
  checkString("supervisorModel", patch.supervisorModel);
  checkString("visionModel", patch.visionModel);
  checkString("provider", patch.provider);

  if (patch.thinkingLevel !== undefined) {
    if (
      typeof patch.thinkingLevel !== "string" ||
      !VALID_THINKING_LEVELS.has(patch.thinkingLevel)
    ) {
      throw new Error(
        "thinkingLevel must be one of '', 'off', 'low', 'medium', 'high', 'xhigh', 'max'",
      );
    }
    candidate.thinkingLevel = patch.thinkingLevel;
    writes.push([keyFor("thinkingLevel"), patch.thinkingLevel]);
  }

  const checkBoolean = (
    field:
      | "autoScheduleEnabled"
      | "requeueOnMaxSubagents"
      | "factDedupEnabled"
      | "factSummaryEnabled"
      | "webAccessEnabled"
      | "dynamicSubagentBudget"
      | "vollectionEnabled"
      | "nekozukiEnabled",
    value: unknown,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "boolean") {
      throw new Error(`${field} must be a boolean`);
    }
    candidate[field] = value;
    writes.push([keyFor(field), String(value)]);
  };

  checkBoolean("autoScheduleEnabled", patch.autoScheduleEnabled);
  checkBoolean("requeueOnMaxSubagents", patch.requeueOnMaxSubagents ?? patch.requeueOnMaxRounds);
  checkBoolean("factDedupEnabled", patch.factDedupEnabled);
  checkBoolean("factSummaryEnabled", patch.factSummaryEnabled);
  checkBoolean("webAccessEnabled", patch.webAccessEnabled);
  checkBoolean("dynamicSubagentBudget", patch.dynamicSubagentBudget);
  checkBoolean("vollectionEnabled", patch.vollectionEnabled);
  checkBoolean("nekozukiEnabled", patch.nekozukiEnabled);

  const normalizeHttpUrl = (field: string, value: unknown): string => {
    if (typeof value !== "string") {
      throw new Error(`${field} must be a string`);
    }
    const trimmed = value.trim().replace(/\/+$/, "");
    if (trimmed) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error(`${field} 必须是合法的 HTTP/HTTPS URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`${field} 仅支持 http:// 或 https:// 协议`);
      }
    }
    return trimmed;
  };

  const normalizeLookupMode = (field: string, value: unknown): VollectionLookupMode => {
    if (typeof value !== "string" || !VALID_LOOKUP_MODES.has(value)) {
      throw new Error(`${field} must be one of 'auto', 'online', 'offline'`);
    }
    return value as VollectionLookupMode;
  };

  if (patch.vollectionBaseUrl !== undefined) {
    const trimmed = normalizeHttpUrl("vollectionBaseUrl", patch.vollectionBaseUrl);
    candidate.vollectionBaseUrl = trimmed;
    writes.push([keyFor("vollectionBaseUrl"), trimmed]);
  }

  if (patch.vollectionMode !== undefined) {
    const mode = normalizeLookupMode("vollectionMode", patch.vollectionMode);
    candidate.vollectionMode = mode;
    writes.push([keyFor("vollectionMode"), mode]);
  }

  if (patch.nekozukiBaseUrl !== undefined) {
    const trimmed = normalizeHttpUrl("nekozukiBaseUrl", patch.nekozukiBaseUrl);
    candidate.nekozukiBaseUrl = trimmed;
    writes.push([keyFor("nekozukiBaseUrl"), trimmed]);
  }

  if (patch.nekozukiMode !== undefined) {
    const mode = normalizeLookupMode("nekozukiMode", patch.nekozukiMode);
    candidate.nekozukiMode = mode;
    writes.push([keyFor("nekozukiMode"), mode]);
  }

  if (patch.schedulePolicy !== undefined) {
    if (
      typeof patch.schedulePolicy !== "string" ||
      !VALID_SCHEDULE_POLICIES.has(patch.schedulePolicy)
    ) {
      throw new Error(
        "schedulePolicy must be one of 'fifo', 'solves_desc', 'solves_asc', 'difficulty_asc', 'difficulty_desc', 'adaptive_cost'",
      );
    }
    candidate.schedulePolicy = patch.schedulePolicy;
    writes.push([keyFor("schedulePolicy"), patch.schedulePolicy]);
  }

  if (patch.possibilitySelectionMode !== undefined) {
    if (
      typeof patch.possibilitySelectionMode !== "string" ||
      !VALID_POSSIBILITY_SELECTION_MODES.has(patch.possibilitySelectionMode)
    ) {
      throw new Error("possibilitySelectionMode must be 'llm' or 'programmatic_cost'");
    }
    candidate.possibilitySelectionMode = patch.possibilitySelectionMode;
    writes.push([keyFor("possibilitySelectionMode"), patch.possibilitySelectionMode]);
  }

  checkInt("maxConcurrentSubagents", patch.maxConcurrentSubagents, 1);
  checkInt("maxConcurrentPerTask", patch.maxConcurrentPerTask, 1);
  checkInt("maxConcurrentPerProvider", patch.maxConcurrentPerProvider, 1);
  checkInt("timeoutMs", patch.timeoutMs, 1000);
  checkInt("maxSubagents", patch.maxSubagents ?? patch.maxRounds, 1);
  checkInt("maxDispatchPerRound", patch.maxDispatchPerRound, 1);
  checkInt("plannerIntervalSubagents", patch.plannerIntervalSubagents, 0);
  checkInt("platformMaxContainers", patch.platformMaxContainers, 1);
  checkInt("maxConcurrentTasks", patch.maxConcurrentTasks, 1);
  checkInt("maxConcurrentRemoteTasks", patch.maxConcurrentRemoteTasks, 0);
  checkInt("maxConcurrentLocalTasks", patch.maxConcurrentLocalTasks, 0);
  checkNonNegativeNumber(
    "softTimeBudgetMinutes",
    patch.softTimeBudgetMinutes ?? patch.taskTimeBudgetMinutes,
  );
  checkNonNegativeNumber("hardTimeBudgetMinutes", patch.hardTimeBudgetMinutes);
  checkNonNegativeNumber("softCostBudgetUsd", patch.softCostBudgetUsd);
  checkNonNegativeNumber("hardCostBudgetUsd", patch.hardCostBudgetUsd ?? patch.taskCostBudgetUsd);
  checkNonNegativeNumber("softTokenBudgetM", patch.softTokenBudgetM);
  checkNonNegativeNumber("hardTokenBudgetM", patch.hardTokenBudgetM ?? patch.taskTokenBudgetM);
  checkNonNegativeNumber("autoHintAfterMinutes", patch.autoHintAfterMinutes);
  checkInt("autoHintAfterRounds", patch.autoHintAfterRounds, 0);
  checkNonNegativeNumber("autoHintAfterTokensM", patch.autoHintAfterTokensM);
  checkInt("restingAfterRounds", patch.restingAfterRounds, 0);

  if (patch.sandboxBackend !== undefined) {
    if (
      patch.sandboxBackend !== "local" &&
      patch.sandboxBackend !== "docker" &&
      patch.sandboxBackend !== "host"
    ) {
      throw new Error("sandboxBackend must be 'local', 'docker', or 'host'");
    }
    if (patch.sandboxBackend === "host" && !options.allowHostSandbox) {
      throw new Error(
        "sandboxBackend='host' 需要显式激活（请设置 SUISEI_ALLOW_HOST_SANDBOX=true 或传递 --allow-host-sandbox）",
      );
    }
    candidate.sandboxBackend = patch.sandboxBackend;
    writes.push([keyFor("sandboxBackend"), patch.sandboxBackend]);
  }
  if (patch.sandboxDockerImage !== undefined) {
    if (typeof patch.sandboxDockerImage !== "string") {
      throw new Error("sandboxDockerImage must be a string");
    }
    const img = patch.sandboxDockerImage.trim() || "suisei-sandbox:latest";
    candidate.sandboxDockerImage = img;
    writes.push([keyFor("sandboxDockerImage"), img]);
  }
  if (patch.sandboxDockerNetwork !== undefined) {
    if (typeof patch.sandboxDockerNetwork !== "string") {
      throw new Error("sandboxDockerNetwork must be a string");
    }
    const net = patch.sandboxDockerNetwork.trim();
    candidate.sandboxDockerNetwork = net;
    writes.push([keyFor("sandboxDockerNetwork"), net]);
  }
  if (patch.callbackHosts !== undefined) {
    if (typeof patch.callbackHosts !== "string") {
      throw new Error("callbackHosts must be a string");
    }
    const raw = patch.callbackHosts.trim();
    const entries = raw.split(/[\s,]+/).filter(Boolean);
    const invalid = entries.filter((ip) => !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip));
    if (invalid.length > 0) {
      throw new Error(`callbackHosts contains invalid IPv4 entries: ${invalid.join(", ")}`);
    }
    // Normalize to a stable comma-separated form so ordering is explicit and diffable.
    const normalized = entries.join(",");
    candidate.callbackHosts = normalized;
    writes.push([keyFor("callbackHosts"), normalized]);
  }
  if (patch.sandboxDockerMemory !== undefined) {
    if (typeof patch.sandboxDockerMemory !== "string") {
      throw new Error("sandboxDockerMemory must be a string");
    }
    const mem = patch.sandboxDockerMemory.trim() || "2g";
    if (!/^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/.test(mem)) {
      throw new Error("sandboxDockerMemory 格式无效（示例: 2g, 1536m）");
    }
    candidate.sandboxDockerMemory = mem;
    writes.push([keyFor("sandboxDockerMemory"), mem]);
  }
  if (patch.sandboxDockerCpus !== undefined) {
    if (
      typeof patch.sandboxDockerCpus !== "number" ||
      !Number.isFinite(patch.sandboxDockerCpus) ||
      patch.sandboxDockerCpus <= 0
    ) {
      throw new Error("sandboxDockerCpus must be a positive number");
    }
    candidate.sandboxDockerCpus = patch.sandboxDockerCpus;
    writes.push([keyFor("sandboxDockerCpus"), String(patch.sandboxDockerCpus)]);
  }
  if (patch.sandboxDockerPidsLimit !== undefined) {
    if (
      typeof patch.sandboxDockerPidsLimit !== "number" ||
      !Number.isInteger(patch.sandboxDockerPidsLimit) ||
      patch.sandboxDockerPidsLimit < 16
    ) {
      throw new Error("sandboxDockerPidsLimit must be an integer >= 16");
    }
    candidate.sandboxDockerPidsLimit = patch.sandboxDockerPidsLimit;
    writes.push([
      keyFor("sandboxDockerPidsLimit"),
      String(patch.sandboxDockerPidsLimit),
    ]);
  }

  validateSchedulerSettings(candidate);

  const at = now();
  for (const [k, v] of writes) {
    repo.set(k, v, at);
  }

  return loadRuntimeSettings(repo, initial, options);
}

export const BUDGET_SETTING_KEYS = [
  "possibilitySelectionMode",
  "softTimeBudgetMinutes",
  "hardTimeBudgetMinutes",
  "softCostBudgetUsd",
  "hardCostBudgetUsd",
  "softTokenBudgetM",
  "hardTokenBudgetM",
  "factDedupEnabled",
  "factSummaryEnabled",
  "dynamicSubagentBudget",
  "autoHintAfterMinutes",
  "autoHintAfterRounds",
  "autoHintAfterTokensM",
] as const;

export const SCHEDULER_SETTING_KEYS = [
  "maxConcurrentSubagents",
  "maxConcurrentPerTask",
  "maxConcurrentPerProvider",
  "timeoutMs",
  "maxSubagents",
  "maxDispatchPerRound",
  "autoScheduleEnabled",
  "requeueOnMaxSubagents",
  "schedulePolicy",
  "restingAfterRounds",
  "platformMaxContainers",
  "maxConcurrentTasks",
  "maxConcurrentRemoteTasks",
  "maxConcurrentLocalTasks",
  "sandboxBackend",
  "sandboxDockerImage",
  "sandboxDockerNetwork",
  "callbackHosts",
  "sandboxDockerMemory",
  "sandboxDockerCpus",
  "sandboxDockerPidsLimit",
] as const;

export const VOLLECTION_SETTING_KEYS = [
  "vollectionEnabled",
  "vollectionBaseUrl",
  "vollectionMode",
] as const;

export const NEKOZUKI_SETTING_KEYS = [
  "nekozukiEnabled",
  "nekozukiBaseUrl",
  "nekozukiMode",
] as const;

export const CONCURRENCY_SETTING_KEYS = [
  "maxConcurrentSubagents",
  "maxConcurrentPerTask",
  "maxConcurrentPerProvider",
  "timeoutMs",
  "maxSubagents",
  "maxDispatchPerRound",
  "softTimeBudgetMinutes",
  "hardTimeBudgetMinutes",
  "softCostBudgetUsd",
  "hardCostBudgetUsd",
  "softTokenBudgetM",
  "hardTokenBudgetM",
  "possibilitySelectionMode",
  "plannerIntervalSubagents",
  "dynamicSubagentBudget",
  "autoScheduleEnabled",
  "requeueOnMaxSubagents",
  "schedulePolicy",
  "restingAfterRounds",
  "platformMaxContainers",
  "maxConcurrentTasks",
  "maxConcurrentRemoteTasks",
  "maxConcurrentLocalTasks",
  "autoHintAfterMinutes",
  "autoHintAfterRounds",
  "autoHintAfterTokensM",
  "sandboxBackend",
  "sandboxDockerImage",
  "sandboxDockerNetwork",
  "sandboxDockerMemory",
  "sandboxDockerCpus",
  "sandboxDockerPidsLimit",
] as const;

export type BudgetSettingKey = (typeof BUDGET_SETTING_KEYS)[number];
export type SchedulerSettingKey = (typeof SCHEDULER_SETTING_KEYS)[number];
export type VollectionSettingKey = (typeof VOLLECTION_SETTING_KEYS)[number];
export type NekozukiSettingKey = (typeof NEKOZUKI_SETTING_KEYS)[number];
export type ConcurrencySettingKey = (typeof CONCURRENCY_SETTING_KEYS)[number];
export type ConcurrencySettingsValues = Pick<RuntimeSettings, ConcurrencySettingKey>;

/**
 * Pick a typed subset of fields from `RuntimeSettings` for section exports.
 */
export function pickRuntimeSettings<K extends keyof RuntimeSettings>(
  runtime: RuntimeSettings,
  keys: readonly K[],
): Pick<RuntimeSettings, K> {
  const picked = {} as Pick<RuntimeSettings, K>;
  for (const key of keys) {
    picked[key] = runtime[key];
  }
  return picked;
}

export interface ConcurrencyConfigExport {
  format: "suisei-concurrency-config/v1";
  exportedAt: string;
  concurrency: ConcurrencySettingsValues;
}

/**
 * Snapshot all concurrency and task-scheduler budget settings as portable JSON.
 */
export function exportConcurrencyConfig(
  runtime: ConcurrencySettingsValues,
): ConcurrencyConfigExport {
  return {
    format: "suisei-concurrency-config/v1",
    exportedAt: now(),
    concurrency: {
      maxConcurrentSubagents: runtime.maxConcurrentSubagents,
      maxConcurrentPerTask: runtime.maxConcurrentPerTask,
      maxConcurrentPerProvider: runtime.maxConcurrentPerProvider,
      timeoutMs: runtime.timeoutMs,
      maxSubagents: runtime.maxSubagents,
      maxDispatchPerRound: runtime.maxDispatchPerRound,
      softTimeBudgetMinutes: runtime.softTimeBudgetMinutes ?? 0,
      hardTimeBudgetMinutes: runtime.hardTimeBudgetMinutes ?? 0,
      softCostBudgetUsd: runtime.softCostBudgetUsd ?? 0,
      hardCostBudgetUsd: runtime.hardCostBudgetUsd ?? 0,
      softTokenBudgetM: runtime.softTokenBudgetM ?? 0,
      hardTokenBudgetM: runtime.hardTokenBudgetM ?? 0,
      possibilitySelectionMode: runtime.possibilitySelectionMode ?? "llm",
      dynamicSubagentBudget: runtime.dynamicSubagentBudget ?? true,
      autoScheduleEnabled: runtime.autoScheduleEnabled,
      requeueOnMaxSubagents: runtime.requeueOnMaxSubagents ?? false,
      schedulePolicy: runtime.schedulePolicy,
      restingAfterRounds: runtime.restingAfterRounds ?? 0,
      platformMaxContainers: runtime.platformMaxContainers,
      maxConcurrentTasks: runtime.maxConcurrentTasks,
      maxConcurrentRemoteTasks: runtime.maxConcurrentRemoteTasks,
      maxConcurrentLocalTasks: runtime.maxConcurrentLocalTasks,
      autoHintAfterMinutes: runtime.autoHintAfterMinutes ?? 0,
      autoHintAfterRounds: runtime.autoHintAfterRounds ?? 0,
      autoHintAfterTokensM: runtime.autoHintAfterTokensM ?? 0,
      ...(runtime.sandboxBackend !== undefined ? { sandboxBackend: runtime.sandboxBackend } : {}),
      ...(runtime.sandboxDockerImage !== undefined
        ? { sandboxDockerImage: runtime.sandboxDockerImage }
        : {}),
      ...(runtime.sandboxDockerNetwork !== undefined
        ? { sandboxDockerNetwork: runtime.sandboxDockerNetwork }
        : {}),
      ...(runtime.sandboxDockerMemory !== undefined
        ? { sandboxDockerMemory: runtime.sandboxDockerMemory }
        : {}),
      ...(runtime.sandboxDockerCpus !== undefined
        ? { sandboxDockerCpus: runtime.sandboxDockerCpus }
        : {}),
      ...(runtime.sandboxDockerPidsLimit !== undefined
        ? { sandboxDockerPidsLimit: runtime.sandboxDockerPidsLimit }
        : {}),
    },
  };
}

/**
 * Encode any JSON-serializable configuration object into a UTF-8 Base64 string.
 */
export function encodeConfigBase64(data: unknown): string {
  return Buffer.from(JSON.stringify(data), "utf8").toString("base64");
}

const MAX_DECODED_CONFIG_BYTES = 2 * 1024 * 1024;

/**
 * Encode a configuration object into the shortest safe single-line ASCII token
 * between plain Base64 and `gz:<base64url>` (gzipped JSON).
 */
export function encodeConfigCompact(data: unknown): string {
  const json = JSON.stringify(data);
  const plain = Buffer.from(json, "utf8").toString("base64");
  const gz = `gz:${gzipSync(Buffer.from(json, "utf8"), { level: 9 }).toString("base64url")}`;
  return gz.length < plain.length ? gz : plain;
}

/**
 * Decode a Base64 (or Base64URL, optional `base64:` / `gz:` prefix) string
 * into its parsed JSON configuration object.
 */
export function decodeConfigBase64(encoded: string): unknown {
  let raw = encoded.trim();
  let compressed = false;
  if (raw.toLowerCase().startsWith("gz:")) {
    compressed = true;
    raw = raw.slice(3);
  } else if (raw.toLowerCase().startsWith("base64:")) {
    raw = raw.slice(7);
  }
  const compact = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!compact) {
    throw new Error("Base64 配置内容不能为空");
  }
  const mod = compact.length % 4;
  if (mod === 1) {
    throw new Error("无效的 Base64 配置字符串");
  }
  const padded = mod === 0 ? compact : compact + "=".repeat(4 - mod);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
    throw new Error("无效的 Base64 配置字符串");
  }
  const bytes = Buffer.from(padded, "base64");
  let decoded: string;
  if (compressed) {
    try {
      decoded = gunzipSync(bytes, { maxOutputLength: MAX_DECODED_CONFIG_BYTES }).toString("utf8");
    } catch (cause) {
      throw new Error(
        `gz Base64 解压失败: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  } else {
    decoded = bytes.toString("utf8");
  }
  try {
    return JSON.parse(decoded) as unknown;
  } catch (cause) {
    throw new Error(
      `Base64 解码后的内容不是有效的 JSON 配置: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * Unwrap an imported configuration payload provided as a raw Base64 string,
 * UTF-8 `Buffer`, `{ base64 }`, `{ encoding: "base64", data }`, or decoded JSON object.
 */
export function unwrapConfigPayload(payload: unknown): unknown {
  if (Buffer.isBuffer(payload)) {
    return unwrapConfigPayload(payload.toString("utf8"));
  }
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) {
      throw new Error("配置内容不能为空");
    }
    if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        return unwrapConfigPayload(parsed);
      } catch {
        throw new Error("导入内容既不是合法的 Base64 也不是有效的 JSON");
      }
    }
    return decodeConfigBase64(trimmed);
  }
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    if (typeof rec["base64"] === "string") {
      return decodeConfigBase64(rec["base64"]);
    }
    if (rec["encoding"] === "base64" && typeof rec["data"] === "string") {
      return decodeConfigBase64(rec["data"]);
    }
  }
  return payload;
}

/**
 * Parse and whitelist-extract concurrency settings from a Base64 or JSON payload.
 */
export function parseConcurrencyConfigImport(payload: unknown): Partial<RuntimeSettings> {
  const unwrapped = unwrapConfigPayload(payload);
  if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
    throw new Error("并发配置必须解码为 JSON 对象");
  }
  const obj = unwrapped as Record<string, unknown>;
  if (obj["format"] !== undefined && obj["format"] !== "suisei-concurrency-config/v1") {
    throw new Error(`不支持的并发配置格式: ${String(obj["format"])}`);
  }
  const source =
    "concurrency" in obj && obj["concurrency"] !== undefined ? obj["concurrency"] : obj;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("并发配置缺少有效的 concurrency 对象");
  }
  const srcObj = source as Record<string, unknown>;
  const patch: Partial<RuntimeSettings> = {};
  const patchRecord = patch as Record<string, unknown>;
  for (const key of CONCURRENCY_SETTING_KEYS) {
    if (srcObj[key] !== undefined) {
      patchRecord[key] = srcObj[key];
    }
  }
  if (patch.maxSubagents === undefined && srcObj["maxRounds"] !== undefined) {
    patchRecord["maxSubagents"] = srcObj["maxRounds"];
  }
  if (patch.requeueOnMaxSubagents === undefined && srcObj["requeueOnMaxRounds"] !== undefined) {
    patchRecord["requeueOnMaxSubagents"] = srcObj["requeueOnMaxRounds"];
  }
  if (patch.softTimeBudgetMinutes === undefined && srcObj["taskTimeBudgetMinutes"] !== undefined) {
    patchRecord["softTimeBudgetMinutes"] = srcObj["taskTimeBudgetMinutes"];
  }
  if (patch.hardCostBudgetUsd === undefined && srcObj["taskCostBudgetUsd"] !== undefined) {
    patchRecord["hardCostBudgetUsd"] = srcObj["taskCostBudgetUsd"];
  }
  if (patch.hardTokenBudgetM === undefined && srcObj["taskTokenBudgetM"] !== undefined) {
    patchRecord["hardTokenBudgetM"] = srcObj["taskTokenBudgetM"];
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("并发配置中未包含任何有效的并发参数");
  }
  return patch;
}

/**
 * Migrate legacy single-tier budget fields on `ProjectSettings` into explicit
 * soft/hard fields (`taskTimeBudgetMinutes` -> `softTimeBudgetMinutes`,
 * `taskCostBudgetUsd` -> `hardCostBudgetUsd`, `taskTokenBudgetM` -> `hardTokenBudgetM`).
 */
export function normalizeLegacyProjectBudgets(settings: ProjectSettings): ProjectSettings {
  const next: ProjectSettings = { ...settings };
  if ("taskTimeBudgetMinutes" in next) {
    if (next.softTimeBudgetMinutes === undefined) {
      next.softTimeBudgetMinutes = next.taskTimeBudgetMinutes;
    }
    delete next.taskTimeBudgetMinutes;
  }
  if ("taskCostBudgetUsd" in next) {
    if (next.hardCostBudgetUsd === undefined) {
      next.hardCostBudgetUsd = next.taskCostBudgetUsd;
    }
    delete next.taskCostBudgetUsd;
  }
  if ("taskTokenBudgetM" in next) {
    if (next.hardTokenBudgetM === undefined) {
      next.hardTokenBudgetM = next.taskTokenBudgetM;
    }
    delete next.taskTokenBudgetM;
  }
  return next;
}
