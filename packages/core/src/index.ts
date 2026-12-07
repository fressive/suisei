/**
 * `@suisei/core` — the Suisei automated penetration-testing framework.
 *
 * Design rationale lives in `docs/intent.md`; the implementation contract in
 * `docs/spec.md`.
 */

export { Suisei, shouldRetainRemoteContainer, type SuiseiOptions } from "./suisei.ts";
export {
  CONCURRENCY_SETTING_KEYS,
  DEFAULT_RUNTIME_SETTINGS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  MAX_SUBAGENT_TIMEOUT_MS,
  decodeConfigBase64,
  BUDGET_SETTING_KEYS,
  encodeConfigBase64,
  encodeConfigCompact,
  exportConcurrencyConfig,
  loadRuntimeSettings,
  NEKOZUKI_SETTING_KEYS,
  parseConcurrencyConfigImport,
  pickRuntimeSettings,
  saveRuntimeSettings,
  SCHEDULER_SETTING_KEYS,
  unwrapConfigPayload,
  validateSchedulerSettings,
  VOLLECTION_SETTING_KEYS,
  type BudgetSettingKey,
  type ConcurrencyConfigExport,
  type ConcurrencySettingKey,
  type ConcurrencySettingsValues,
  type NekozukiSettingKey,
  type SchedulerSettingKey,
  type VollectionSettingKey,
} from "./settings.ts";

export * from "./types.ts";
export { computeFactId, verifyFactId, newId, now } from "./ids.ts";
export { Database } from "./db/database.ts";
export { SCHEMA_VERSION } from "./db/schema.ts";

export { GraphService } from "./graph/graph-service.ts";
export type { GraphEventLike } from "./graph/graph-service.ts";
export {
  extractHttpTitle,
  formatAssetComponent,
  hasIdentifiedBackendAssetMeta,
  mergeAssetComponents,
  normalizeAssetBanner,
  normalizeAssetComponents,
  sanitizeFactAssetDetails,
} from "./graph/asset-meta.ts";
export {
  countOpenPossibilities,
  isOpenPossibility,
  listOpenPossibilities,
  type PossibilityOpenState,
} from "./graph/open-possibilities.ts";
export {
  buildFactDedupPrompt,
  createLlmFactDeduplicator,
  isReservedFactPath,
  parseFactDedupResponse,
  type FactDedupCandidate,
  type FactDedupDecision,
  type FactDeduplicator,
  type LlmFactDeduplicatorOptions,
} from "./graph/fact-dedup.ts";
export {
  COST_PROFILE_WEIGHTS,
  computeChecklistCostBreakdown,
  inferFallbackCostProfile,
  parsePossibilityCostProfile,
  resolvePossibilitySearchMode,
  serializePossibilityCostProfile,
  type ChecklistCostBreakdown,
} from "./graph/possibility-cost.ts";
export {
  EdgeOperationRecorder,
  capEdgeOperations,
  classifyBashOperation,
  isDiscoveryOrBruteForceCommand,
  isIncompleteCommand,
  parameterizeCommandForAssets,
  parseEdgeOperations,
  resolveCommandTargets,
  serializeEdgeOperations,
  type EdgeOperationRecorderOptions,
} from "./graph/edge-operations.ts";
export {
  buildRecoverSystemPrompt,
  buildRecoverUserPrompt,
  collectRecoveryPlan,
  finalizeRecoveryEpoch,
  stateRestoreFactPath,
  type RecoverAgentTaskResult,
  type RecoveryOperationItem,
  type RecoveryPlan,
} from "./orchestrator/edge-replay.ts";

export { createSqliteRepositories } from "./repositories/sqlite/index.ts";
export { summarizeAgentRun } from "./repositories/sqlite/mappers.ts";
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
  AgentRunRepository,
  SchedulerQueueRepository,
  StoredQueueEntry,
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
export { resolveFactSourceLink, resolveTaskFactSources } from "./agent/fact-tool-link.ts";

export {
  createSubagentSession,
  isAbortError,
  resolvePiWebAccessExtensionPath,
  runPrompt,
  type AgentSessionHandle,
  type PiSessionOptions,
} from "./agent/pi-runtime.ts";
export { resolveRoleThinkingLevel, type AgentThinkingRole } from "./agent/thinking-policy.ts";
export {
  CONFIG_SECTIONS,
  DOTENV_CONFIG_FORMAT,
  GLOBAL_CONFIG_FORMAT,
  buildCompactModelConfig,
  exportConfigSectionSnapshot,
  exportGlobalConfigDotenv,
  exportGlobalConfigSnapshot,
  getConfigSectionDescriptor,
  importConfigSectionPayload,
  importGlobalConfigPayload,
  loadConfigPayloadFromEnv,
  loadGlobalConfigPayloadFromEnv,
  parseConfigSectionId,
  parseDotenvConfig,
  type ConfigSectionDescriptor,
  type ConfigSectionId,
  type DotenvConfigEntry,
  type DotenvConfigExport,
  type GlobalConfigExport,
  type GlobalConfigImportResult,
  type GlobalExtraRuntimeSettings,
} from "./global-config.ts";
export {
  WEB_ACCESS_SECRET_CATALOG,
  exportWebAccessConfig,
  importWebAccessConfig,
  loadWebAccessConfigView,
  resolveWebSearchConfigPath,
  saveWebAccessConfig,
  type WebAccessConfigUpdateInput,
  type WebAccessConfigView,
  type WebAccessSecretKeyMeta,
  type WebAccessSecretKeyStatus,
} from "./agent/web-access-config.ts";
export {
  classifyLlmErrorMessage,
  LlmApiError,
  isLlmApiError,
  isLlmAuthError,
  isLlmDeferrableError,
  isLlmQuotaExhaustedError,
  isLlmRetryExhaustedError,
  type LlmErrorKind,
} from "./agent/llm-errors.ts";
export {
  BACKGROUND_TASK_TOKENS_PER_SEC,
  BACKGROUND_TASK_USD_PER_SEC,
  computeBackgroundTaskCost,
  createBackgroundProcessTool,
  TaskBackgroundProcessManager,
  type BackgroundProcessSummary,
  type BackgroundTaskCostRecord,
  type BackgroundTaskKind,
  type BackgroundTaskStatus,
} from "./agent/background-process.ts";
export {
  buildDockerExecShellCommand,
  dockerSandboxContainerName,
  DockerSandboxManager,
  type DockerCommandResult,
  type DockerExecRunner,
  type DockerSandboxConfig,
  type DockerTaskContainerSpec,
  type SandboxBackend,
} from "./agent/docker-sandbox.ts";
export {
  assertSandboxPathAllowed,
  BashLoopDetector,
  createSandboxedBuiltinTools,
  DEFAULT_BASH_TIMEOUT_SEC,
  detectRepoRoot,
  detectUnsafeBashCommand,
  isRestrictedFallbackCommandAllowed,
  MAX_BASH_TIMEOUT_SEC,
  normalizeBashLoopSignature,
  normalizeBashOutputFingerprint,
  probeIsolationLayer,
  resolveActiveIsolationLayer,
  resolveCanonicalPath,
  scrubSandboxEnv,
  supportsBwrap,
  wrapSandboxedShellCommand,
  type DockerSandboxBinding,
  type IsolationLayer,
  type SubagentSandboxOptions,
} from "./agent/sandbox-tools.ts";

export {
  buildDiscoveryPrompt,
  buildDiscoverySystemPrompt,
  renderAcceptedFlagRecord,
  renderAsset,
  summarizeValidationProgress,
  type AcceptedFlagRecord,
  type DiscoverySystemPromptInput,
  type PromptAsset,
  type PromptInput,
  type ValidationProgressSummary,
} from "./agent/prompts.ts";
export {
  CONTAINER_TOOLS_DIR,
  MAX_TOOL_REFERENCE_CHARS,
  REPO_TOOLS_DIR,
  TOOL_REFERENCE_MANIFEST,
  loadAgentToolReference,
  loadToolReferenceIndex,
  renderToolReferenceIndex,
  resolveToolReferenceBlock,
  resolveToolReferenceRoot,
  type ResolvedToolReference,
  type ToolReferenceBlock,
  type ToolReferenceEntry,
} from "./agent/tool-reference.ts";
export {
  detectCrossContainerViolation,
  extractIpv4Host,
  extractTaskContainerScope,
  sameIpv4Slash24,
  type CrossContainerViolation,
  type ScopeAssetLike,
  type TaskContainerScope,
} from "./agent/network-scope.ts";
export {
  serializeAgentMessages,
  serializeAgentTranscript,
  serializeSessionTranscript,
  trackSessionTranscript,
} from "./agent/transcript.ts";
export {
  createEmptyTokenUsageCounters,
  createEmptyTokenUsageSummary,
  resolveMessageModelIdentity,
  summarizeMessagesTokenUsage,
  summarizeRunsTokenUsage,
  mergeTokenUsageSummaries,
} from "./agent/usage.ts";
export { ProgressLog, type ProgressEntry } from "./agent/progress-log.ts";
export { createProgressTool, type ProgressToolOptions } from "./agent/progress-tool.ts";
export {
  createFactTool,
  recordAgentFact,
  type AssetResolveDetails,
  type FactToolOptions,
  type RecordFactInput,
  type RecordFactOutcome,
} from "./agent/fact-tool.ts";
export { createAssetUpdateTool, type AssetUpdateToolOptions } from "./agent/asset-tool.ts";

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
  type OrchestratorOptions,
  type TaskStopReason,
  type DispatchResult,
  type DispatchOptions,
} from "./orchestrator/orchestrator.ts";
export {
  AssetIntelSync,
  extractEligibleIntelComponents,
  formatIntelLookupFact,
  isWeakOrPlaceholderVersion,
  type AssetIntelSyncOptions,
  type EligibleIntelComponent,
} from "./orchestrator/asset-intel-sync.ts";
export {
  AssetAutoEnricher,
  createSubprocessProbeRunner,
  extractNucleiCveLookupParams,
  parseNucleiCveFindings,
  parseNucleiTechFindings,
  resolveDiscoveryScriptPath,
  shouldAutoEnrichAsset,
  shouldRunAutoNucleiCve,
  type AssetAutoEnricherOptions,
  type AssetEnrichProbeRunner,
  type AssetEnrichResult,
  type AssetFingerprintProbeHttpEntry,
  type AssetFingerprintProbeReport,
  type AssetFingerprintProbeTcpEntry,
  type NucleiProbeFinding,
  type NucleiProbeReport,
  type VerifiedNucleiCveEntry,
} from "./orchestrator/asset-enricher.ts";
export { TaskRunner, type RunSummary, type TaskRunCallbacks } from "./orchestrator/task-runner.ts";
export {
  LlmPlanner,
  parsePlan,
  resolvePlanDispatchIds,
  type Plan,
  type Planner,
} from "./orchestrator/planner.ts";
export {
  DEFAULT_ASTAR_CONFIG,
  rankOpenPossibilitiesByCost,
  scorePossibilityForAStar,
  type AStarSelectorConfig,
  type PossibilityScoreBreakdown,
  type RankOpenPossibilitiesInput,
  type RankedPossibilitiesResult,
  type SelectorAgentRunLike,
} from "./orchestrator/possibility-selector.ts";
export { inferAssetKind } from "./orchestrator/orchestrator.ts";
export {
  ConcurrencyLimiter,
  DEFAULT_CONCURRENCY,
  type ConcurrencyConfig,
} from "./orchestrator/concurrency.ts";
export { WorkspaceManager } from "./orchestrator/workspace.ts";
export {
  TaskScheduler,
  classifyRemoteTask,
  isContainerCapacityError,
  isRetryablePrepareError,
  sortQueuedEntries,
  type TaskSchedulerOptions,
  type EnqueueTasksResult,
  type RemoveTasksResult,
} from "./orchestrator/scheduler.ts";

export {
  decide,
  detectOverlaps,
  structuralOverlap,
  extractAssetHint,
  originFactIds,
  type AmbiguousOverlapPair,
  type OverlapDetectionOptions,
  type OverlapOptions,
  type SupervisorDecision,
  type SupervisorInput,
} from "./supervisor/supervisor.ts";
export {
  LlmSupervisor,
  buildSupervisorPrompt,
  parseSupervisorOutput,
  type LlmSupervisorInput,
  type LlmSupervisorOptions,
  type LlmSupervisorVerdict,
} from "./supervisor/llm-supervisor.ts";
export {
  SupervisorRuntime,
  type DroppedCandidate,
  type SupervisorInspectOptions,
  type SupervisorInspectResult,
  type SupervisorRuntimeOptions,
} from "./orchestrator/supervisor-runtime.ts";

export {
  PROJECT_EXPORT_FORMAT,
  PROJECT_EXPORT_VERSION,
  ProjectImportConflictError,
  ProjectImportValidationError,
  buildProjectExportFilename,
  exportProjectBundle,
  importProjectBundle,
  parseProjectBundle,
  serializeProjectBundle,
} from "./export/project-archive.ts";

export { ApiServer, type ApiOptions, type ApiRuntimeHooks } from "./api/server.ts";
export {
  buildProjectOverview,
  parseProgressEntries,
  type BuildProjectOverviewOptions,
  type ProgressEntrySummary,
  type ProjectActivityItem,
  type ProjectActivityKind,
  type ProjectContainerInfo,
  type ProjectOverview,
  type ProjectOverviewStats,
  type ProjectPlatformSummary,
  type ProjectTaskSummary,
  type RuntimeLogEntry,
} from "./api/project-overview.ts";

export {
  createPluginRegistry,
  registerInputPlugin,
  registerOutputPlugin,
  registerChecker,
  registerPlatformProvider,
  registerIntelPlugin,
  checkerFromSubmit,
  type InputPlugin,
  type OutputPlugin,
  type TaskSpec,
  type FactSpec,
  type SubmitResult,
  type ProgressEvent,
  type PluginRegistry,
  type PlatformConfigInput,
  type PlatformContainerStatus,
  type PlatformContainerPlugin,
  type PlatformProvider,
  type IntelVulnerabilityHit,
  type IntelAssetLookupResult,
  type VulnerabilityIntelPlugin,
} from "./plugins/types.ts";
export {
  VollectionService,
  createVollectionPlugin,
  versionRangeMatches,
  type VollectionBundleMeta,
  type VollectionDownloadStatus,
  type VollectionOfflineBundleStatus,
  type VollectionOnlineStats,
  type VollectionProductInfo,
  type VollectionSearchInput,
  type VollectionSearchResult,
  type VollectionServiceOptions,
  type VollectionStatus,
  type VollectionVersionRange,
  type VollectionVulnerabilityItem,
} from "./plugins/vollection.ts";
export { createVollectionTool, type VollectionToolOptions } from "./plugins/vollection-tool.ts";
export {
  NekozukiService,
  createNekozukiPlugin,
  isNekozukiDisabledByEnv,
  parseNekozukiTrickSection,
  parseNekozukiMarkdownFile,
  type NekozukiDownloadStatus,
  type NekozukiOfflineBundleStatus,
  type NekozukiOnlineStats,
  type NekozukiSearchResult,
  type NekozukiServiceOptions,
  type NekozukiStatus,
  type NekozukiTechniqueSummary,
  type NekozukiTrickItem,
} from "./plugins/nekozuki.ts";
export { createNekozukiTool, type NekozukiToolOptions } from "./plugins/nekozuki-tool.ts";
export {
  createContainerTool,
  createSubmitFlagTool,
  type ContainerToolOptions,
  type SubmitFlagToolOptions,
} from "./plugins/container-tool.ts";
export {
  decideHint,
  evaluateHintGate,
  DEFAULT_HINT_POLICY,
  type HintDecision,
  type HintGateInput,
  type HintPolicy,
} from "./plugins/hint-policy.ts";
export {
  buildTaskSoftBudgetResetMeta,
  evaluateAutoHintTrigger,
  hasFetchedPlatformHint,
  maybeAutoFetchTaskHint,
  measureTaskActiveElapsedMs,
  measureTaskAutoHintUsage,
  measureTaskCostUsage,
  measureTaskSoftCostUsage,
  normalizeLegacyProjectBudgets,
  resolveAutoHintThresholds,
  resolveHardCostBudgetUsd,
  resolveHardTimeBudgetMinutes,
  resolveHardTokenBudgetM,
  resolveSoftCostBudgetUsd,
  resolveSoftTimeBudgetMinutes,
  resolveSoftTokenBudgetM,
  resolveTaskCostBudgetUsd,
  resolveTaskTimeBudgetMinutes,
  resolveTaskTokenBudgetM,
  type AutoFetchTaskHintOptions,
  type AutoFetchTaskHintResult,
  type AutoHintThresholds,
  type AutoHintTriggerEvaluation,
  type AutoHintUsageSnapshot,
  type MeasureAutoHintUsageOptions,
} from "./plugins/auto-hint.ts";
export {
  applyChainRules,
  classifyFact,
  openDirectionsByKind,
  pathToKind,
  CHAIN_RULES,
  type ChainRule,
  type ChainRuleKind,
  type DerivedDirection,
} from "./orchestrator/chain-rules.ts";
export {
  buildFactSummaryPrompt,
  LlmFactSummarizer,
  type FactSummarizer,
  type FactSummaryResult,
  type LlmFactSummarizerOptions,
  type SummarizeFactsInput,
} from "./orchestrator/fact-summarizer.ts";
export {
  compileRetryHandoffDigest,
  type RetryHandoffInput,
} from "./orchestrator/retry-handoff.ts";
export {
  BINARY_SURFACE_FAMILIES,
  computeCoverage,
  renderCoverageSection,
  renderCoverageDiscipline,
  selectSurfaceCatalogue,
  SURFACE_FAMILIES,
  type CoverageReport,
  type CoverageState,
  type FamilyCoverage,
  type SurfaceFamily,
} from "./orchestrator/coverage.ts";
export {
  BRUTE_FORCE_FAILURE_HINT,
  BRUTE_FORCE_LIST_PATHS,
  BRUTE_FORCE_SUCCESS_HINT,
  BRUTE_FORCE_WORDLIST_TIERS,
  isBruteForceFailure,
  isBruteForceSuccess,
} from "./orchestrator/brute-force.ts";
export { inferTaskCategory, isBinaryCategory } from "./orchestrator/category.ts";
export {
  extractJudgedFlags,
  extractAcceptedFlags,
  extractFlagTokens,
  isAlreadyJudged,
  selectCandidate,
  inferExpectedFlagCount,
  hasPlatformCompletionConfirmation,
  goalsToSealFromAcceptedFlags,
  type CandidateFilterResult,
  type PlatformFlagGoalReconcileOptions,
} from "./orchestrator/flag-candidates.ts";
export {
  TASK_DIFFICULTY_RANK,
  parseDifficultyLabelRank,
  resolveBreakthroughBonusSubagents,
  resolveInitialDynamicMaxSubagents,
  resolveRequeuedMaxSubagents,
  resolveInitialDynamicMaxRounds,
  resolveRequeuedMaxRounds,
  resolveRoundSubagentBudget,
  type BreakthroughBonusInput,
  type BreakthroughBonusResult,
  type DynamicMaxSubagentsInput,
  type DynamicMaxSubagentsPlan,
  type RequeuedMaxSubagentsInput,
  type RequeuedMaxSubagentsResult,
  type DynamicMaxRoundsInput,
  type DynamicMaxRoundsPlan,
  type DynamicSubagentBudgetDecision,
  type DynamicSubagentBudgetInput,
  type RequeuedMaxRoundsInput,
  type RequeuedMaxRoundsResult,
} from "./orchestrator/dynamic-budget.ts";
export {
  classifyDifficultyTier,
  computeCausalDifficulty,
  isAcceptedValidationFact,
  computeTaskMetrics,
  buildTaskMetrics,
  buildProjectMetrics,
  compareProjectMetrics,
  formatProjectMetricsMarkdown,
  formatComparisonMarkdown,
  type BroadcastStatsSnapshot,
  type BuildProjectMetricsOptions,
  type CausalDifficultyMetrics,
  type ComputeCausalDifficultyInput,
  type ComputeTaskMetricsInput,
  type DifficultyTier,
  type MatchedTaskComparison,
  type MetricsBucketSummary,
  type ProjectMetrics,
  type ProjectMetricsComparison,
  type ProjectMetricsSummary,
  type TaskCostBreakdown,
  type TaskMetrics,
  type TaskOutlierAlert,
  type TaskOutlierReason,
} from "./metrics/index.ts";
export {
  closeTaskContainerIfActive,
  prepareTaskContainer,
  syncPlatformTasks,
  recordContainerAddresses,
  type PlatformSyncSummary,
  type ContainerRecordSummary,
} from "./plugins/sync.ts";

export {
  ModelService,
  SUPPORTED_MODEL_APIS,
  MODEL_PROVIDERS_SETTING_KEY,
  /**
   * Legacy location of the provider API keys. They now live in the credential
   * file; this key is only read by `ModelService.migrateDatabaseCredentials()`.
   */
  MODEL_AUTH_SETTING_KEY,
  maskApiKey,
  type ModelServiceOptions,
  type CustomModelCost,
  type CustomModelConfig,
  type CustomProviderConfig,
  type CustomProviderInput,
  type ModelCatalogEntry,
  type ProviderCatalogEntry,
  type ModelCatalogResponse,
  type ModelTestResult,
  type ExportedModelEntry,
  type ExportedEnabledProviderEntry,
  type ExportedRoleModelEntry,
  type ModelConfigExport,
  type ModelConfigImportResult,
} from "./models/model-service.ts";
export {
  TSEC_BENCH_LLM_HOST_SUFFIX,
  isTsecBenchEnvEnabled,
  resolveLlmBaseUrl,
  toTsecBenchLlmUrl,
  withTsecBenchLlmModelUrl,
} from "./models/tsec-bench-url.ts";

export {
  DEFAULT_REPORT_TEMPLATE,
  ReportAgent,
  buildProjectCombinedMarkdown,
  buildProjectReportsDownloadNames,
  buildProjectReportsZip,
  buildReportPrompt,
  buildTaskReportDownloadNames,
  extractGoalReportContext,
  resolveReportTemplate,
  sanitizeReportFilenameBase,
  shouldAutoGenerateReport,
  type GoalPathStep,
  type GoalReportContext,
  type GoalReportSection,
  type ReportAgentOptions,
  type ReportPromptRunner,
  type ReportPromptRunnerInput,
  type TaskReportExportItem,
  type WinningEvidenceSnippet,
} from "./reporting/index.ts";

export {
  FileCredentialStore,
  defaultCredentialPath,
  migrateDatabaseCredentials,
  type StoredCredential,
  type CredentialInfo,
  type CredentialStore,
} from "./models/credential-store.ts";
