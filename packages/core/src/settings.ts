import { now } from "./ids.ts";
import { DEFAULT_CONCURRENCY } from "./orchestrator/concurrency.ts";
import type { SettingsRepository } from "./repositories/interfaces.ts";
import type { RuntimeSettings, ThinkingLevel } from "./types.ts";

const SETTINGS_PREFIX = "runtime.";
const VALID_THINKING_LEVELS = new Set<string>(["", "off", "low", "medium", "high"]);

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  agentModel: "",
  plannerModel: "",
  judgeModel: "",
  provider: "",
  thinkingLevel: "",
  maxConcurrentSubagents: DEFAULT_CONCURRENCY.maxConcurrentSubagents,
  maxConcurrentPerTask: DEFAULT_CONCURRENCY.maxConcurrentPerTask,
  maxConcurrentPerProvider: DEFAULT_CONCURRENCY.maxConcurrentPerProvider,
  timeoutMs: 15 * 60 * 1000,
  maxRounds: 10,
  maxDispatchPerRound: 3,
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
    field: "agentModel" | "plannerModel" | "judgeModel" | "provider",
  ): string => {
    const k = keyFor(field);
    return k in stored ? (stored[k] ?? "") : base[field];
  };

  const thinkingRaw =
    keyFor("thinkingLevel") in stored ? stored[keyFor("thinkingLevel")] : base.thinkingLevel;
  const thinkingLevel = VALID_THINKING_LEVELS.has(thinkingRaw ?? "")
    ? ((thinkingRaw ?? "") as ThinkingLevel | "")
    : base.thinkingLevel;

  return {
    agentModel: stringField("agentModel"),
    plannerModel: stringField("plannerModel"),
    judgeModel: stringField("judgeModel"),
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
    maxRounds: readPositiveInt(stored[keyFor("maxRounds")], base.maxRounds, 1),
    maxDispatchPerRound: readPositiveInt(
      stored[keyFor("maxDispatchPerRound")],
      base.maxDispatchPerRound,
      1,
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
  const at = now();

  const writeString = (
    field: "agentModel" | "plannerModel" | "judgeModel" | "provider",
    value: unknown,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "string") throw new Error(`${field} must be a string`);
    repo.set(keyFor(field), value.trim(), at);
  };

  const writePositiveInt = (
    field:
      | "maxConcurrentSubagents"
      | "maxConcurrentPerTask"
      | "maxConcurrentPerProvider"
      | "timeoutMs"
      | "maxRounds"
      | "maxDispatchPerRound",
    value: unknown,
    min = 1,
  ): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
      throw new Error(`${field} must be a number >= ${min}`);
    }
    repo.set(keyFor(field), String(Math.floor(value)), at);
  };

  writeString("agentModel", patch.agentModel);
  writeString("plannerModel", patch.plannerModel);
  writeString("judgeModel", patch.judgeModel);
  writeString("provider", patch.provider);

  if (patch.thinkingLevel !== undefined) {
    if (
      typeof patch.thinkingLevel !== "string" ||
      !VALID_THINKING_LEVELS.has(patch.thinkingLevel)
    ) {
      throw new Error("thinkingLevel must be one of '', 'off', 'low', 'medium', 'high'");
    }
    repo.set(keyFor("thinkingLevel"), patch.thinkingLevel, at);
  }

  writePositiveInt("maxConcurrentSubagents", patch.maxConcurrentSubagents, 1);
  writePositiveInt("maxConcurrentPerTask", patch.maxConcurrentPerTask, 1);
  writePositiveInt("maxConcurrentPerProvider", patch.maxConcurrentPerProvider, 1);
  writePositiveInt("timeoutMs", patch.timeoutMs, 1000);
  writePositiveInt("maxRounds", patch.maxRounds, 1);
  writePositiveInt("maxDispatchPerRound", patch.maxDispatchPerRound, 1);

  return loadRuntimeSettings(repo, initial);
}
