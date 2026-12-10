import type { CausalDifficultyMetrics, DifficultyTier } from "../metrics/causal-difficulty.ts";
import type { AgentRunRecord, ProjectSettings, RuntimeSettings, Task } from "../types.ts";
import { parseDifficultyLabelRank } from "./dynamic-budget.ts";

const TIER_ORDER: Record<DifficultyTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

const TIER_BY_ORDER: readonly DifficultyTier[] = ["low", "medium", "high"];

export interface AssessActualDifficultyInput {
  task: Pick<Task, "id" | "meta">;
  causal: Pick<
    CausalDifficultyMetrics,
    | "tier"
    | "difficultyScore"
    | "currentMaxCausalDepth"
    | "expectedFlagCount"
    | "acceptedFlagCount"
  >;
  priorRuns?: readonly Pick<AgentRunRecord, "kind" | "status">[];
  currentRound?: number;
  previousRoundEffectiveRuns?: number;
  isBreakthroughRound?: boolean;
}

export interface ActualDifficultyAssessment {
  tier: DifficultyTier;
  staticTier?: DifficultyTier;
  causalTier: DifficultyTier;
  escalated: boolean;
  reasons: string[];
}

function maxTier(a: DifficultyTier, b: DifficultyTier): DifficultyTier {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}

function tierFromStaticRank(rank: number | undefined): DifficultyTier | undefined {
  if (rank === undefined) return undefined;
  if (rank <= 1) return "low";
  if (rank === 2) return "medium";
  return "high";
}

/**
 * Assess a Task's actual runtime difficulty tier (`"low" | "medium" | "high"`)
 * by combining static metadata (`difficulty`/`level`/`expectedFlagCount`),
 * live causal graph complexity (`computeCausalDifficulty`), and empirical
 * struggle signals (`scheduleRound`, timeouts/failures, zero-yield rounds).
 */
export function assessActualTaskDifficulty(
  input: AssessActualDifficultyInput,
): ActualDifficultyAssessment {
  const { task, causal } = input;
  const reasons: string[] = [];

  const parsedRank =
    parseDifficultyLabelRank(task.meta?.difficulty) ??
    (typeof task.meta?.level === "number" && Number.isFinite(task.meta.level)
      ? Math.max(0, Math.min(4, Math.round(task.meta.level)))
      : undefined);
  const staticTier = tierFromStaticRank(parsedRank);

  let tier: DifficultyTier = maxTier(staticTier ?? "low", causal.tier);
  if (staticTier) {
    reasons.push(`先验=${staticTier}`);
  }
  if (TIER_ORDER[causal.tier] > TIER_ORDER[staticTier ?? "low"]) {
    reasons.push(`因果复杂度=${causal.tier}(depth=${causal.currentMaxCausalDepth})`);
  }

  // Multi-flag tasks imply higher intrinsic breadth/depth than trivial 1-flag probes.
  if (causal.expectedFlagCount >= 3 && TIER_ORDER[tier] < TIER_ORDER.high) {
    tier = "high";
    reasons.push(`多Flag(${causal.expectedFlagCount})`);
  } else if (causal.expectedFlagCount === 2 && TIER_ORDER[tier] < TIER_ORDER.medium) {
    tier = "medium";
    reasons.push("双Flag");
  }

  const scheduleRound = Math.max(0, Math.floor(task.meta?.scheduleRound ?? 0));
  const restingWakeCount = Math.max(0, Math.floor(task.meta?.restingWakeCount ?? 0));
  const priorSubagents = (input.priorRuns ?? []).filter((r) => r.kind === "subagent");
  const priorUnsuccessful = priorSubagents.filter(
    (r) => r.status === "timeout" || r.status === "failed",
  ).length;
  const remainingUnsolved =
    causal.expectedFlagCount <= 0 || causal.acceptedFlagCount < causal.expectedFlagCount;

  const baseTier = tier;
  if (remainingUnsolved) {
    if (
      scheduleRound >= 2 ||
      restingWakeCount >= 1 ||
      priorUnsuccessful >= 3 ||
      priorSubagents.length >= 5
    ) {
      if (TIER_ORDER[tier] < TIER_ORDER.high) {
        tier = "high";
        if (scheduleRound >= 2) reasons.push(`重排第${scheduleRound + 1}轮未解`);
        if (restingWakeCount >= 1) reasons.push("Resting唤醒升级");
        if (priorUnsuccessful >= 3) reasons.push(`失败/超时${priorUnsuccessful}次`);
        else if (priorSubagents.length >= 5) reasons.push(`累计Subagent=${priorSubagents.length}`);
      }
    } else if (
      scheduleRound >= 1 ||
      priorUnsuccessful >= 1 ||
      priorSubagents.length >= 2 ||
      ((input.currentRound ?? 0) >= 2 && input.previousRoundEffectiveRuns === 0) ||
      Boolean(input.isBreakthroughRound)
    ) {
      if (TIER_ORDER[tier] < TIER_ORDER.medium) {
        tier = "medium";
        if (scheduleRound >= 1) reasons.push(`重排第${scheduleRound + 1}轮`);
        if (priorUnsuccessful >= 1) reasons.push(`受阻${priorUnsuccessful}次`);
        else if (input.isBreakthroughRound) reasons.push("突破关键链");
        else if ((input.currentRound ?? 0) >= 2 && input.previousRoundEffectiveRuns === 0) {
          reasons.push("上轮零有效产出升级");
        } else {
          reasons.push(`累计Subagent=${priorSubagents.length}`);
        }
      }
    }
  }

  return {
    tier,
    ...(staticTier ? { staticTier } : {}),
    causalTier: causal.tier,
    escalated: TIER_ORDER[tier] > TIER_ORDER[baseTier],
    reasons,
  };
}

export interface ResolveTieredAgentModelInput {
  tier: DifficultyTier;
  project?: Pick<
    ProjectSettings,
    "agentModel" | "agentModelLow" | "agentModelMedium" | "agentModelHigh"
  >;
  runtime?: Pick<
    RuntimeSettings,
    "agentModel" | "agentModelLow" | "agentModelMedium" | "agentModelHigh"
  >;
}

export interface ResolvedTieredModel {
  model: string | undefined;
  source:
    | "project_tier"
    | "runtime_tier"
    | "project_default"
    | "runtime_default"
    | "fallback_tier"
    | "none";
}

function tierFieldKey(tier: DifficultyTier): "agentModelLow" | "agentModelMedium" | "agentModelHigh" {
  if (tier === "low") return "agentModelLow";
  if (tier === "medium") return "agentModelMedium";
  return "agentModelHigh";
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve the Subagent model reference for an assessed `DifficultyTier`.
 * Precedence:
 *   1. Project tier override (`agentModelLow` / `agentModelMedium` / `agentModelHigh`)
 *   2. Project single-model override (`project.agentModel`, when no project tier matches)
 *   3. Global tier override (`runtime.agentModelLow` / `Medium` / `High`)
 *   4. Global default (`runtime.agentModel`)
 *   5. Nearest populated tier fallback (`medium` -> `high` -> `low`, etc.)
 */
export function resolveModelForDifficulty(
  input: ResolveTieredAgentModelInput,
): ResolvedTieredModel {
  const key = tierFieldKey(input.tier);
  const projectTier = nonEmpty(input.project?.[key]);
  if (projectTier) {
    return { model: projectTier, source: "project_tier" };
  }

  const projectDefault = nonEmpty(input.project?.agentModel);
  if (projectDefault) {
    return { model: projectDefault, source: "project_default" };
  }

  const runtimeTier = nonEmpty(input.runtime?.[key]);
  if (runtimeTier) {
    return { model: runtimeTier, source: "runtime_tier" };
  }

  const runtimeDefault = nonEmpty(input.runtime?.agentModel);
  if (runtimeDefault) {
    return { model: runtimeDefault, source: "runtime_default" };
  }

  const fallbackOrder: readonly DifficultyTier[] =
    input.tier === "low"
      ? ["medium", "high"]
      : input.tier === "medium"
        ? ["high", "low"]
        : ["medium", "low"];

  for (const fbTier of fallbackOrder) {
    const fbKey = tierFieldKey(fbTier);
    const fbModel = nonEmpty(input.project?.[fbKey]) ?? nonEmpty(input.runtime?.[fbKey]);
    if (fbModel) {
      return { model: fbModel, source: "fallback_tier" };
    }
  }

  return { model: undefined, source: "none" };
}

export function hasAnyTieredModelsConfigured(
  settings?: Pick<RuntimeSettings, "agentModelLow" | "agentModelMedium" | "agentModelHigh">,
): boolean {
  return TIER_BY_ORDER.some((t) => Boolean(nonEmpty(settings?.[tierFieldKey(t)])));
}
