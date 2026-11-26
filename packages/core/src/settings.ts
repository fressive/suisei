import { now } from "./ids.ts";
import { DEFAULT_CONCURRENCY } from "./orchestrator/concurrency.ts";
import type { SettingsRepository } from "./repositories/interfaces.ts";
import type {
  NekozukiLookupMode,
  RuntimeSettings,
  SchedulePolicy,
  ThinkingLevel,
  VollectionLookupMode,
} from "./types.ts";

const SETTINGS_PREFIX = "runtime.";
const VALID_THINKING_LEVELS = new Set<string>(["", "off", "low", "medium", "high", "xhigh", "max"]);
const VALID_LOOKUP_MODES = new Set<string>(["auto", "online", "offline"]);
const VALID_SCHEDULE_POLICIES = new Set<string>([
  "fifo",
  "solves_desc",
  "solves_asc",
  "difficulty_asc",
  "difficulty_desc",
]);

export const DEFAULT_SUBAGENT_TIMEOUT_MS = 18 * 60 * 1000;
export const MAX_SUBAGENT_TIMEOUT_MS = 30 * 60 * 1000;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  agentModel: "",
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
  maxRounds: 10,
  maxDispatchPerRound: 3,
  autoScheduleEnabled: true,
  requeueOnMaxRounds: false,
  factDedupEnabled: true,
  webAccessEnabled: true,
  dynamicSubagentBudget: true,
  vollectionBaseUrl: "",
  vollectionMode: "auto",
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

/**
 * Load effective runtime settings by layering persisted SQLite settings
 * over process-level initial defaults (`SuiseiOptions` / env vars).
 */
export function loadRuntimeSettings(
  repo: SettingsRepository,
  initial: Partial<RuntimeSettings> = {},
): RuntimeSettings {
  const stored = repo.getAll();
  const base: RuntimeSettings = { ...DEFAULT_RUNTIME_SETTINGS, ...initial };

  const stringField = (
    field:
      | "agentModel"
      | "plannerModel"
      | "judgeModel"
      | "supervisorModel"
      | "visionModel"
      | "provider",
  ): string => {
    const k = keyFor(field);
    return k in stored ? (stored[k] ?? "") : base[field];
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
    timeoutMs: Math.min(
      MAX_SUBAGENT_TIMEOUT_MS,
      readPositiveInt(stored[keyFor("timeoutMs")], base.timeoutMs, 1000),
    ),
    maxRounds: readPositiveInt(stored[keyFor("maxRounds")], base.maxRounds, 1),
    maxDispatchPerRound: readPositiveInt(
      stored[keyFor("maxDispatchPerRound")],
      base.maxDispatchPerRound,
      1,
    ),
    autoScheduleEnabled: readBoolean(
      stored[keyFor("autoScheduleEnabled")],
      base.autoScheduleEnabled,
    ),
    requeueOnMaxRounds: readBoolean(
      stored[keyFor("requeueOnMaxRounds")],
      base.requeueOnMaxRounds ?? false,
    ),
    factDedupEnabled: readBoolean(stored[keyFor("factDedupEnabled")], base.factDedupEnabled),
    webAccessEnabled: readBoolean(
      stored[keyFor("webAccessEnabled")],
      base.webAccessEnabled ?? true,
    ),
    dynamicSubagentBudget: readBoolean(
      stored[keyFor("dynamicSubagentBudget")],
      base.dynamicSubagentBudget ?? true,
    ),
    vollectionBaseUrl: vollectionUrlRaw.trim().replace(/\/+$/, ""),
    vollectionMode,
    nekozukiBaseUrl: nekozukiUrlRaw.trim().replace(/\/+$/, ""),
    nekozukiMode,
    schedulePolicy,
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
  };
}

/**
 * Validate and persist a partial runtime settings update.
 */
export function saveRuntimeSettings(
  repo: SettingsRepository,
  patch: Partial<RuntimeSettings>,
  initial: Partial<RuntimeSettings> = {},
): RuntimeSettings {
  const current = loadRuntimeSettings(repo, initial);
  const candidate: RuntimeSettings = { ...current };
  const writes: Array<[string, string]> = [];

  const checkString = (
    field:
      | "agentModel"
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
      | "maxRounds"
      | "maxDispatchPerRound"
      | "platformMaxContainers"
      | "maxConcurrentTasks"
      | "maxConcurrentRemoteTasks"
      | "maxConcurrentLocalTasks"
      | "autoHintAfterRounds",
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
    field: "autoHintAfterMinutes" | "autoHintAfterTokensM",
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
      | "requeueOnMaxRounds"
      | "factDedupEnabled"
      | "webAccessEnabled"
      | "dynamicSubagentBudget",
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
  checkBoolean("requeueOnMaxRounds", patch.requeueOnMaxRounds);
  checkBoolean("factDedupEnabled", patch.factDedupEnabled);
  checkBoolean("webAccessEnabled", patch.webAccessEnabled);
  checkBoolean("dynamicSubagentBudget", patch.dynamicSubagentBudget);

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
        "schedulePolicy must be one of 'fifo', 'solves_desc', 'solves_asc', 'difficulty_asc', 'difficulty_desc'",
      );
    }
    candidate.schedulePolicy = patch.schedulePolicy;
    writes.push([keyFor("schedulePolicy"), patch.schedulePolicy]);
  }

  checkInt("maxConcurrentSubagents", patch.maxConcurrentSubagents, 1);
  checkInt("maxConcurrentPerTask", patch.maxConcurrentPerTask, 1);
  checkInt("maxConcurrentPerProvider", patch.maxConcurrentPerProvider, 1);
  checkInt("timeoutMs", patch.timeoutMs, 1000, MAX_SUBAGENT_TIMEOUT_MS);
  checkInt("maxRounds", patch.maxRounds, 1);
  checkInt("maxDispatchPerRound", patch.maxDispatchPerRound, 1);
  checkInt("platformMaxContainers", patch.platformMaxContainers, 1);
  checkInt("maxConcurrentTasks", patch.maxConcurrentTasks, 1);
  checkInt("maxConcurrentRemoteTasks", patch.maxConcurrentRemoteTasks, 0);
  checkInt("maxConcurrentLocalTasks", patch.maxConcurrentLocalTasks, 0);
  checkNonNegativeNumber("autoHintAfterMinutes", patch.autoHintAfterMinutes);
  checkInt("autoHintAfterRounds", patch.autoHintAfterRounds, 0);
  checkNonNegativeNumber("autoHintAfterTokensM", patch.autoHintAfterTokensM);

  validateSchedulerSettings(candidate);

  const at = now();
  for (const [k, v] of writes) {
    repo.set(k, v, at);
  }

  return loadRuntimeSettings(repo, initial);
}
