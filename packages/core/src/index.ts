/**
 * `@suisei/core` — the Suisei automated penetration-testing framework.
 *
 * Design rationale lives in `docs/intent.md`; the implementation contract in
 * `docs/spec.md`.
 */

export { Suisei, type SuiseiOptions } from "./suisei.ts";
export { DEFAULT_RUNTIME_SETTINGS, loadRuntimeSettings, saveRuntimeSettings } from "./settings.ts";

export * from "./types.ts";
export { computeFactId, verifyFactId, newId, now } from "./ids.ts";
export { Database } from "./db/database.ts";
export { SCHEMA_VERSION } from "./db/schema.ts";

export { GraphService } from "./graph/graph-service.ts";
export type { GraphEventLike } from "./graph/graph-service.ts";

export { createSqliteRepositories } from "./repositories/sqlite/index.ts";
export type {
  Repositories,
  ProjectRepository,
  TaskRepository,
  GoalRepository,
  AssetRepository,
  FactRepository,
  PossibilityRepository,
  BranchRepository,
  RefRepository,
  SeenFactRepository,
  SettingsRepository,
} from "./repositories/interfaces.ts";

export {
  assembleContext,
  computeScope,
  computeDelta,
  pruneFacts,
  DEFAULT_CONTEXT_BUDGET,
  type ContextBudget,
  type AssembledContext,
  type ScopeResult,
} from "./context/context.ts";

export {
  parseSubmission,
  extractJsonObject,
  type AgentSubmission,
  type CandidateFact,
  type CandidatePossibility,
} from "./agent/parse-submission.ts";

export {
  createSubagentSession,
  runPrompt,
  type PiSessionOptions,
  type AgentSessionHandle,
} from "./agent/pi-runtime.ts";

export { buildDiscoveryPrompt, type PromptInput } from "./agent/prompts.ts";
export { ProgressLog, type ProgressEntry } from "./agent/progress-log.ts";
export { createProgressTool, type ProgressToolOptions } from "./agent/progress-tool.ts";

export {
  CheckerRegistry,
  type GoalChecker,
  type CheckContext,
  type CheckRequest,
  type CheckResult,
} from "./checker/types.ts";
export { CheckerService, type CheckOutcome } from "./checker/checker-service.ts";
export { LlmJudgeChecker, parseJudgeOutput, type LlmJudgeOptions } from "./checker/llm-judge.ts";
export {
  createSubmitResultTool,
  type SubmitResultToolOptions,
} from "./checker/submit-result-tool.ts";

export {
  Orchestrator,
  type DispatchResult,
  type DispatchOptions,
} from "./orchestrator/orchestrator.ts";
export { TaskRunner, type RunSummary } from "./orchestrator/task-runner.ts";
export { LlmPlanner, parsePlan, type Plan, type Planner } from "./orchestrator/planner.ts";
export { inferAssetKind } from "./orchestrator/orchestrator.ts";
export {
  ConcurrencyLimiter,
  DEFAULT_CONCURRENCY,
  type ConcurrencyConfig,
} from "./orchestrator/concurrency.ts";
export { WorkspaceManager } from "./orchestrator/workspace.ts";

export {
  decide,
  detectOverlaps,
  structuralOverlap,
  extractAssetHint,
  type SupervisorDecision,
  type SupervisorInput,
} from "./supervisor/supervisor.ts";
export {
  SupervisorRuntime,
  type SupervisorRuntimeOptions,
} from "./orchestrator/supervisor-runtime.ts";

export { ApiServer, type ApiOptions, type ApiRuntimeHooks } from "./api/server.ts";

export {
  createPluginRegistry,
  registerInputPlugin,
  registerOutputPlugin,
  registerChecker,
  checkerFromSubmit,
  type InputPlugin,
  type OutputPlugin,
  type TaskSpec,
  type FactSpec,
  type SubmitResult,
  type ProgressEvent,
  type PluginRegistry,
} from "./plugins/types.ts";
