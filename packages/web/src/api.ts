/**
 * API client and shared types.
 *
 * Mirrors the shapes in `packages/core/src/types.ts` (spec §8.2).
 */

export type CheckerKind = "programmatic" | "llm" | "manual";
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type SchedulePolicy =
  | "fifo"
  | "solves_desc"
  | "solves_asc"
  | "difficulty_asc"
  | "difficulty_desc"
  | "adaptive_cost";

export interface TaskMeta {
  requiresContainer?: boolean;
  difficulty?: string;
  level?: number;
  score?: number;
  solveCount?: number;
  category?: string;
  scheduleRound?: number;
  resting?: boolean;
  restingEnteredAt?: string;
  restingAnchorRound?: number;
  restingWakeCount?: number;
  restingWakePriority?: boolean;
  generateReport?: boolean;
}

export type QueueEntryStatus = "queued" | "dispatched";

export interface TaskQueueEntry {
  taskId: string;
  projectId: string;
  position: number;
  status: QueueEntryStatus;
  requiresRemote: boolean;
  addedAt: string;
  dispatchedAt: string | null;
}

export interface SchedulerState {
  enabled: boolean;
  policy: SchedulePolicy;
  pausedReason?: "remote_capacity" | "remote_prepare" | "llm_quota" | "disabled" | null;
  llmQuotaPausedUntil?: string | null;
  preparingTaskIds?: string[];
  closingRemoteTaskIds?: string[];
  limits: {
    platformMaxContainers: number;
    total: number;
    remote: number;
    local: number;
  };
  running: {
    total: number;
    remote: number;
    local: number;
  };
  queuedCount: number;
  queue: Array<
    TaskQueueEntry & {
      taskTitle: string;
      taskStatus: TaskStatus;
      resting?: boolean;
      progressScore?: number;
      meta?: TaskMeta;
    }
  >;
}

export interface ProjectPlatformConfig {
  kind: string;
  baseUrl: string;
  token?: string;
  hasToken?: boolean;
  teamId?: string;
  maxContainers?: number | null;
  lastSyncedAt?: string;
}

export type PossibilitySelectionMode = "llm" | "programmatic_cost";

export interface ProjectSettings {
  agentModel?: string;
  agentModelLow?: string;
  agentModelMedium?: string;
  agentModelHigh?: string;
  plannerModel?: string;
  supervisorModel?: string;
  judgeModel?: string;
  visionModel?: string;
  defaultCheckerKind?: CheckerKind;
  defaultCheckerName?: string;
  defaultCriteria?: string;
  scope?: string;
  autoReportEnabled?: boolean;
  reportTemplate?: string;
  softTimeBudgetMinutes?: number | null;
  hardTimeBudgetMinutes?: number | null;
  softCostBudgetUsd?: number | null;
  hardCostBudgetUsd?: number | null;
  softTokenBudgetM?: number | null;
  hardTokenBudgetM?: number | null;
  taskTimeBudgetMinutes?: number | null;
  taskCostBudgetUsd?: number | null;
  taskTokenBudgetM?: number | null;
  possibilitySelectionMode?: PossibilitySelectionMode | null;
  autoHintAfterMinutes?: number | null;
  autoHintAfterRounds?: number | null;
  autoHintAfterTokensM?: number | null;
  platform?: ProjectPlatformConfig;
}

export type TaskReportStatus = "generating" | "ready" | "failed";

export interface TaskReport {
  taskId: string;
  projectId: string;
  status: TaskReportStatus;
  markdown: string;
  model: string | null;
  agentRunId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskReportResponse {
  taskId: string;
  report: TaskReport | null;
  effectiveAutoReport: boolean;
  hasCustomTemplate: boolean;
}

export interface ProjectReportsResponse {
  projectId: string;
  autoReportEnabled: boolean;
  hasCustomTemplate: boolean;
  defaultTemplate: string;
  reports: Array<{
    taskId: string;
    taskTitle: string;
    taskStatus: TaskStatus;
    generateReport: boolean | null;
    effectiveAutoReport: boolean;
    report: TaskReport | null;
  }>;
}

export interface Project {
  id: string;
  title: string;
  description: string;
  settings: ProjectSettings;
  createdAt: string;
}

export type ImportConflictStrategy = "copy" | "clone" | "replace" | "fail";
export type ProjectExportFormatOption = "gzip" | "json";

export interface ImportProjectResult {
  project: Project;
  remappedIds: boolean;
  replacedExisting: boolean;
  counts: {
    assets: number;
    tasks: number;
    goals: number;
    facts: number;
    possibilities: number;
    branches: number;
    refs: number;
    reflog: number;
    agentRuns: number;
    seenFacts: number;
    progressLogs: number;
  };
  warnings: string[];
}

export type TaskStatus = "pending" | "active" | "running" | "stopped" | "completed" | "finished";

export type AgentKind =
  | "planner"
  | "subagent"
  | "judge"
  | "supervisor"
  | "summarizer"
  | "reporter"
  | "manual"
  | "recover";
export type AgentRunStatus = "running" | "completed" | "failed" | "timeout";

export type AgentMessageBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "image"; mimeType: string; data?: string };

export interface AgentTranscriptMessage {
  role: "system" | "user" | "assistant" | "toolResult";
  timestamp: number;
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    totalTokens: number;
    cost?: number;
  };
  blocks: AgentMessageBlock[];
}

export interface TokenUsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cached: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
  calls: number;
}

export interface ModelTokenUsage extends TokenUsageCounters {
  model: string;
  provider?: string;
  modelId?: string;
}

export interface TokenUsageSummary {
  total: TokenUsageCounters;
  byModel: ModelTokenUsage[];
}

export interface AgentRunSummary {
  id: string;
  taskId: string;
  kind: AgentKind;
  parentAgentId: string | null;
  possibilityId: string | null;
  possibilityDescription?: string | null;
  possibilityPath?: string | null;
  derivedFromCreator?: string | null;
  round: number | null;
  model: string | null;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error?: string | null;
  factIds: string[];
  spawnedPossibilityIds: string[];
  claimedGoalIds: string[];
  messageCount: number;
  thinkingCount: number;
  toolCallCount: number;
  totalTokens: number;
  tokenUsage?: TokenUsageSummary;
  durationMs: number | null;
}

export interface AgentRunRecord {
  id: string;
  taskId: string;
  kind: AgentKind;
  parentAgentId: string | null;
  possibilityId: string | null;
  possibilityDescription?: string | null;
  possibilityPath?: string | null;
  derivedFromCreator?: string | null;
  round: number | null;
  model: string | null;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error?: string | null;
  factIds: string[];
  spawnedPossibilityIds: string[];
  claimedGoalIds: string[];
  messages: AgentTranscriptMessage[];
}

export interface AgentRunDetail {
  agent: AgentRunRecord;
  parentAgent: AgentRunSummary | null;
  childAgents: AgentRunSummary[];
  possibility: Possibility | null;
  producedFacts: Fact[];
  spawnedPossibilities: Possibility[];
}

export type FactSourceToolKind =
  | "record_fact"
  | "submit_result"
  | "submit_flag"
  | "container"
  | "agent_summary";

export interface FactSourceLink {
  factId: string;
  agentId: string;
  agentKind: AgentKind;
  round: number | null;
  status: AgentRunStatus;
  toolCallId: string | null;
  toolName: string | null;
  messageIndex: number | null;
  blockIndex: number | null;
  sourceKind: FactSourceToolKind;
}

export type TaskRunPhase = "initializing" | "planning" | "supervising" | "dispatching" | "checking";

export type BackgroundTaskKind = "startup" | "agent";
export type BackgroundTaskStatus = "running" | "completed" | "failed" | "stopped";

export interface BackgroundProcessSummary {
  id: string;
  taskId: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  label?: string;
  command: string;
  pid: number | null;
  alive: boolean;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
  outputPath?: string;
  resultSummary?: string;
  createdByAgentKey?: string;
  possibilityId?: string | null;
  startedAtMs: number;
  endedAtMs?: number;
  durationMs: number;
  costUsd: number;
  equivalentTokens: number;
}

export interface TaskRunInfo {
  taskId: string;
  startedAt: string;
  round: number;
  maxRounds: number;
  subagentsDispatched?: number;
  activeSubagents?: number;
  maxSubagents?: number;
  phase: TaskRunPhase;
  lastMessage?: string;
  manualControl?: boolean;
  /** Live time-budget snapshot; absent until the run starts enforcing budgets. */
  budget?: TaskRunBudget;
}

export interface TaskRunBudget {
  softBudgetMs: number | null;
  remainingSoftMs: number | null;
  hardBudgetMs: number | null;
  remainingHardMs: number | null;
  elapsedMs: number;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  createdAt: string;
  lastActivityAt?: string;
  externalId?: string | null;
  meta?: TaskMeta;
}

export interface ProjectPlatformSummary {
  kind: string;
  label: string;
  configured: boolean;
  hasToken: boolean;
  baseUrl?: string;
  teamId?: string;
  lastSyncedAt?: string;
  supportsContainer: boolean;
  supportsHint: boolean;
}

export interface ProjectContainerInfo {
  taskId: string;
  taskTitle: string;
  externalId: string;
  containerStatus: string;
  addresses: string[];
  flagCount?: number;
  correctFlagCount?: number;
  isCompleted?: boolean;
  error?: string;
}

export interface ProgressEntrySummary {
  timestamp: string;
  phase: string;
  goal: string;
  excluded?: string;
  evidence?: string;
  next?: string;
}

export interface ProjectTaskSummary {
  task: Task;
  running: boolean;
  runInfo: TaskRunInfo | null;
  goalTotal: number;
  goalSatisfied: number;
  factCount: number;
  possibilityTotal: number;
  openPossibilityCount: number;
  latestProgress: ProgressEntrySummary | null;
  lastActivityAt: string;
  container: ProjectContainerInfo | null;
  queuePosition?: number | null;
  queueStatus?: QueueEntryStatus | null;
  requiresRemote?: boolean;
  tokenUsage?: TokenUsageSummary;
}

export type ProjectActivityKind = "fact" | "possibility" | "goal" | "ref" | "progress" | "log";

export interface ProjectActivityItem {
  id: string;
  at: string;
  kind: ProjectActivityKind;
  level?: "info" | "warn" | "error";
  taskId: string | null;
  taskTitle: string | null;
  summary: string;
  detail?: string;
}

export interface ProjectOverviewStats {
  totalTasks: number;
  byStatus: Record<TaskStatus, number>;
  runningCount: number;
  totalGoals: number;
  satisfiedGoals: number;
  totalAssets: number;
  aliveAssets: number;
  activeContainers: number;
  concurrency: {
    global: number;
    perTask: Record<string, number>;
    perProvider: Record<string, number>;
  };
  tokenUsage?: TokenUsageSummary;
}

export interface ProjectOverview {
  project: Project;
  platform: ProjectPlatformSummary | null;
  stats: ProjectOverviewStats;
  tasks: ProjectTaskSummary[];
  containers: ProjectContainerInfo[];
  containerNotice?: string;
  recentActivity: ProjectActivityItem[];
  fetchedAt: string;
}

export interface Goal {
  id: string;
  taskId: string;
  description: string;
  checkerKind: CheckerKind;
  checkerName: string | null;
  criteria: string;
  satisfied: boolean;
  satisfiedAt: string | null;
  satisfiedByFactId: string | null;
  createdAt: string;
}

export type AssetKind = "host" | "domain" | "url" | "service" | "credential";
export type AssetState = "unknown" | "alive" | "suspicious" | "compromised";

export interface AssetComponent {
  name: string;
  version?: string;
  role?: string;
}

export interface AssetMeta extends Record<string, unknown> {
  product?: string;
  version?: string;
  banner?: string;
  components?: AssetComponent[];
  unique_code?: string;
  container_status?: string;
}

export interface Asset {
  id: string;
  projectId: string;
  taskId?: string | null;
  kind: AssetKind;
  name: string;
  meta: AssetMeta;
  state: AssetState;
}

export interface AssetDetails {
  product: string;
  version: string;
  banner: string;
  components: AssetComponent[];
  label: string;
  componentsLabel: string;
}

export function formatAssetComponent(comp: AssetComponent): string {
  const head = comp.version ? `${comp.name} ${comp.version}` : comp.name;
  return comp.role ? `${head} (${comp.role})` : head;
}

/** Extract normalized `product`, `version`, `banner`, and `components` from an Asset. */
export function getAssetDetails(asset: Pick<Asset, "meta">): AssetDetails {
  const product = typeof asset.meta["product"] === "string" ? asset.meta["product"].trim() : "";
  const version = typeof asset.meta["version"] === "string" ? asset.meta["version"].trim() : "";
  const banner = typeof asset.meta["banner"] === "string" ? asset.meta["banner"].trim() : "";
  const rawComps = asset.meta["components"];
  const components: AssetComponent[] = Array.isArray(rawComps)
    ? rawComps.flatMap((c): AssetComponent[] => {
        if (!c || typeof c !== "object") return [];
        const rec = c as unknown as Record<string, unknown>;
        const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
        if (!name) return [];
        const ver = typeof rec["version"] === "string" ? rec["version"].trim() : "";
        const role = typeof rec["role"] === "string" ? rec["role"].trim() : "";
        return [
          {
            name,
            ...(ver ? { version: ver } : {}),
            ...(role ? { role } : {}),
          },
        ];
      })
    : [];
  const label = [product, version].filter(Boolean).join(" ");
  const componentsLabel = components.map(formatAssetComponent).join(", ");
  return {
    product,
    version,
    banner,
    components,
    label,
    componentsLabel,
  };
}

export interface Fact {
  id: string;
  taskId: string;
  content: string;
  path: string;
  assetId: string | null;
  origin: "agent" | "external" | "system";
  discoveredBy: string | null;
  createdAt: string;
  dynamic?: boolean;
  milestone?: boolean;
  containerEpoch?: number;
  seq: number;
}

const NON_BREAKTHROUGH_FACT_PREFIXES = [
  "negative/",
  "blocked/",
  "infra/",
  "__",
  "asset/",
  "container/",
  "state/",
] as const;

const ACCEPTED_VALIDATION_RE = /接受|已接收|已满足|部分成果已提交/;
const REJECTED_VALIDATION_RE = /平台拒绝|未满足|flag 错误/;

/**
 * Mirror backend `isBreakthroughFact` semantics so GraphView, Inspector, and
 * Timeline highlight the exact Facts treated as verified breakthroughs.
 */
export function isBreakthroughFact(
  fact: Pick<Fact, "path" | "milestone" | "content">,
): boolean {
  const low = fact.path.trim().toLowerCase();
  if (NON_BREAKTHROUGH_FACT_PREFIXES.some((prefix) => low.startsWith(prefix))) {
    return false;
  }
  if (low.startsWith("validation/")) {
    return !REJECTED_VALIDATION_RE.test(fact.content) && ACCEPTED_VALIDATION_RE.test(fact.content);
  }
  return fact.milestone === true;
}

export interface PossibilityCostProfile {
  expectedCost?: "easy" | "middle" | "hard";
  scope?: "single_target" | "multi_step" | "broad_scan";
  needBruteforce?: boolean;
  needHeavyAnalysis?: boolean;
  estimatedTurns?: "few" | "moderate" | "many";
  preconditionsMet?: boolean;
  requiresStateMutation?: boolean;
  requiresExternalDependency?: boolean;
  reproducibility?: "high" | "medium" | "low";
  directSignalStrength?: "strong" | "medium" | "weak";
  goalProximity?: "direct_goal" | "pivot" | "discovery";
}

export interface Possibility {
  id: string;
  taskId: string;
  description: string;
  creator: string;
  owner: string | null;
  claimedAt: string | null;
  lastSeenAt: string | null;
  toFactId: string | null;
  toGoalId: string | null;
  path: string;
  createdAt: string;
  concludedAt: string | null;
  supersededAt?: string | null;
  dormantAt?: string | null;
  dormantByFactId?: string | null;
  dormantReason?: string | null;
  seq: number;
  sources?: string[];
  targets?: string[];
  costProfile?: PossibilityCostProfile;
}

export interface Branch {
  id: string;
  taskId: string;
  name: string;
  headFactId: string | null;
  state: "active" | "abandoned" | "done";
  createdAt: string;
  updatedAt: string;
}

export interface Ref {
  taskId: string;
  name: string;
  branchId: string;
  updatedAt: string;
}

export interface ReflogEntry {
  id: number;
  taskId: string;
  refName: string;
  fromBranch: string | null;
  toBranch: string;
  reason: string | null;
  at: string;
}

export type TaskBudgetEventKind =
  | "soft_mercy_renew"
  | "soft_budget_exhausted"
  | "hard_budget_exhausted"
  | "agent_lease_renew"
  | "agent_mercy_grant"
  | "agent_lease_expired";

export interface TaskBudgetEvent {
  id: string;
  taskId: string;
  kind: TaskBudgetEventKind;
  grantedMs: number;
  remainingSoftMs: number | null;
  remainingHardMs: number | null;
  reason: string;
  agentKey: string | null;
  createdAt: string;
}

export interface TaskGraph {
  facts: Fact[];
  possibilities: Possibility[];
  assets: Asset[];
  branches: Branch[];
  refs: Ref[];
  goals: Goal[];
  budgetEvents?: TaskBudgetEvent[];
}

export interface RuntimeSettings {
  agentModel: string;
  agentModelLow?: string;
  agentModelMedium?: string;
  agentModelHigh?: string;
  plannerModel: string;
  supervisorModel: string;
  judgeModel: string;
  visionModel: string;
  provider: string;
  thinkingLevel: ThinkingLevel | "";
  maxConcurrentSubagents: number;
  maxConcurrentPerTask: number;
  maxConcurrentPerProvider: number;
  timeoutMs: number;
  maxSubagents: number;
  maxRounds?: number;
  maxDispatchPerRound: number;
  softTimeBudgetMinutes?: number;
  hardTimeBudgetMinutes?: number;
  softCostBudgetUsd?: number;
  hardCostBudgetUsd?: number;
  softTokenBudgetM?: number;
  hardTokenBudgetM?: number;
  taskTimeBudgetMinutes?: number;
  taskCostBudgetUsd?: number;
  taskTokenBudgetM?: number;
  possibilitySelectionMode?: PossibilitySelectionMode;
  plannerIntervalSubagents?: number;
  autoScheduleEnabled: boolean;
  requeueOnMaxSubagents?: boolean;
  requeueOnMaxRounds?: boolean;
  factDedupEnabled: boolean;
  factSummaryEnabled?: boolean;
  webAccessEnabled?: boolean;
  dynamicSubagentBudget?: boolean;
  vollectionEnabled?: boolean;
  vollectionBaseUrl?: string;
  vollectionMode?: VollectionLookupMode;
  nekozukiEnabled?: boolean;
  nekozukiBaseUrl?: string;
  nekozukiMode?: NekozukiLookupMode;
  schedulePolicy: SchedulePolicy;
  restingAfterRounds?: number;
  platformMaxContainers: number;
  maxConcurrentTasks: number;
  maxConcurrentRemoteTasks: number;
  maxConcurrentLocalTasks: number;
  autoHintAfterMinutes: number;
  autoHintAfterRounds: number;
  autoHintAfterTokensM: number;
  sandboxBackend?: "local" | "docker" | "host";
  sandboxDockerImage?: string;
  sandboxDockerNetwork?: string;
  sandboxDockerMemory?: string;
  sandboxDockerCpus?: number;
  sandboxDockerPidsLimit?: number;
}

export interface PlatformProviderMeta {
  kind: string;
  label: string;
  description: string;
  checkerName: string | null;
  supportsContainer: boolean;
  supportsHint: boolean;
  supportsTeamId: boolean;
}

export interface TaskPlatformInfo {
  kind: string;
  label: string;
  configured: boolean;
  externalId: string | null;
  supportsContainer: boolean;
  supportsHint: boolean;
}

export interface TaskPlatformStatus {
  externalId: string;
  containerStatus?: string;
  addresses?: string[];
  flagCount?: number;
  correctFlagCount?: number;
  isCompleted?: boolean;
  note?: string;
}

export interface PlatformSyncResult {
  fetched: number;
  created: number;
  existing: number;
  assetsAdded: number;
  factsAdded: number;
  taskIds: string[];
  project: Project;
}

export interface CustomModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CustomModelConfig {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  cost?: CustomModelCost;
  headers?: Record<string, string>;
}

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models: CustomModelConfig[];
  updatedAt: string;
}

export interface CustomProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: CustomModelConfig[];
  apiKey?: string;
}

export interface ModelCatalogEntry {
  ref: string;
  id: string;
  name: string;
  provider: string;
  providerName: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  contextWindow: number;
  maxTokens: number;
  cost: CustomModelCost;
  hasAuth: boolean;
  isCustom: boolean;
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  baseUrl?: string;
  hasAuth: boolean;
  authSource?: string;
  authLabel?: string;
  hasSavedKey: boolean;
  maskedKey?: string;
  isCustom: boolean;
  isBuiltIn: boolean;
  customConfig?: CustomProviderConfig;
  modelCount: number;
  availableModelCount: number;
}

export interface ModelCatalogResponse {
  models: ModelCatalogEntry[];
  providers: ProviderCatalogEntry[];
  apis: Array<{ id: string; label: string }>;
}

export interface ModelTestResult {
  ok: boolean;
  modelRef: string;
  provider: string;
  modelId: string;
  latencyMs: number;
  reply?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens: number;
  };
  error?: string;
}

export interface IntelPluginMeta {
  name: string;
  label: string;
  description: string;
  active: boolean;
}

export interface SettingsResponse {
  runtime: RuntimeSettings;
  checkers: {
    programmatic: string[];
    llm: string[];
  };
  plugins: {
    inputs: string[];
    outputs: string[];
    providers?: PlatformProviderMeta[];
    intel?: IntelPluginMeta[];
  };
  concurrency: {
    global: number;
    perTask: Record<string, number>;
    perProvider: Record<string, number>;
  };
  environment: {
    databasePath?: string;
    dataRoot?: string;
    webRoot?: string;
    listen?: { host: string; port: number };
  };
  sandbox?: {
    sandboxBackend?: "local" | "docker" | "host";
    isolationLayer?: string;
    bwrapAvailable?: boolean;
    landlockAvailable?: boolean;
    dockerAvailable?: boolean;
    hostSandboxAllowed?: boolean;
  };
}

export type VollectionLookupMode = "auto" | "online" | "offline";

export interface VollectionVersionRange {
  version?: string | null;
  lessThan?: string | null;
  lessThanOrEqual?: string | null;
  less_than?: string | null;
  less_than_or_equal?: string | null;
  status?: string | null;
}

export interface VollectionProductInfo {
  vendor: string;
  product: string;
  versions: VollectionVersionRange[];
}

export interface VollectionVulnerabilityItem {
  cveId: string;
  year: number | null;
  title: string;
  description: string;
  cvssScore: number | null;
  severity: string | null;
  products: VollectionProductInfo[];
  pocRepo: string | null;
  pocUrl: string | null;
  packagePath: string | null;
  status?: string;
  source: "offline" | "online";
  references?: string[];
}

export interface VollectionSearchResult {
  query: string;
  version?: string;
  modeUsed: "offline" | "online";
  fallbackAttempted?: boolean;
  items: VollectionVulnerabilityItem[];
  totalHint?: number;
}

export interface VollectionOfflineBundleStatus {
  installed: boolean;
  dir: string;
  hasDb: boolean;
  hasJson: boolean;
  hasSearchScript: boolean;
  hasUpstreamSkill: boolean;
  totalVulnerabilities: number | null;
  years: number[];
  bundleBytes: number | null;
  downloadedAt: string | null;
  sourceBaseUrl: string | null;
  yearFilter: number | null;
}

export interface VollectionDownloadStatus {
  state: "idle" | "downloading" | "extracting" | "ready" | "error";
  phaseLabel: string;
  year: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface VollectionOnlineStats {
  ok: boolean;
  baseUrl: string;
  running?: boolean;
  totalIndexed?: number;
  collected?: number;
  extractedFromCollection?: number;
  totalPackageBytes?: number;
  error?: string;
}

export interface VollectionStatus {
  enabled: boolean;
  baseUrl: string;
  mode: VollectionLookupMode;
  effectiveActive: boolean;
  bundle: VollectionOfflineBundleStatus;
  download: VollectionDownloadStatus;
  skill: {
    name: string;
    path: string;
    active: boolean;
  };
  onlineStats?: VollectionOnlineStats;
}

export type NekozukiLookupMode = "auto" | "online" | "offline";

export interface NekozukiTrickItem {
  id: string;
  techniqueName: string;
  title: string;
  description: string;
  conditions: string[];
  implementationSteps: string[];
  keyCode: string | null;
  example: string | null;
  detectionSigns: string[];
  content?: string;
  score?: number;
  source: "offline" | "online";
  sourceWriteups?: string[];
}

export interface NekozukiSearchResult {
  query: string;
  modeUsed: "offline" | "online";
  searchKind: "tricks" | "rag";
  fallbackAttempted?: boolean;
  items: NekozukiTrickItem[];
  totalHint?: number;
}

export interface NekozukiOfflineBundleStatus {
  installed: boolean;
  dir: string;
  hasDb: boolean;
  hasMarkdownDir: boolean;
  totalTechniques: number | null;
  totalTricks: number | null;
  bundleBytes: number | null;
  downloadedAt: string | null;
  sourceBaseUrl: string | null;
}

export interface NekozukiDownloadStatus {
  state: "idle" | "downloading" | "indexing" | "ready" | "error";
  phaseLabel: string;
  downloadedItems: number;
  totalItems: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface NekozukiOnlineStats {
  ok: boolean;
  baseUrl: string;
  totalTechniques?: number;
  totalTricks?: number;
  error?: string;
}

export interface NekozukiStatus {
  enabled: boolean;
  baseUrl: string;
  mode: NekozukiLookupMode;
  effectiveActive: boolean;
  disabledByEnv?: boolean;
  bundle: NekozukiOfflineBundleStatus;
  download: NekozukiDownloadStatus;
  skill: {
    name: string;
    path: string;
    active: boolean;
  };
  onlineStats?: NekozukiOnlineStats;
}

export interface WebAccessSecretKeyStatus {
  key: string;
  label: string;
  envVar: string;
  placeholder: string;
  hasSavedKey: boolean;
  maskedKey?: string;
  hasEnvKey: boolean;
}

export interface WebAccessConfigView {
  configPath: string;
  exists: boolean;
  webAccessEnabled: boolean;
  provider: string;
  searxngBaseUrl: string;
  degoogUrl: string;
  crawl4aiBaseUrl: string;
  firecrawlBaseUrl: string;
  proxy: string;
  allowHttpBaseUrls: boolean;
  trustEnvProxy: boolean;
  allowRemoteHostedProviders: boolean;
  apiKeys: WebAccessSecretKeyStatus[];
  extraConfig: Record<string, unknown>;
}

export interface WebAccessConfigUpdateInput {
  webAccessEnabled?: boolean;
  provider?: string;
  searxngBaseUrl?: string;
  degoogUrl?: string;
  crawl4aiBaseUrl?: string;
  firecrawlBaseUrl?: string;
  proxy?: string;
  allowHttpBaseUrls?: boolean;
  trustEnvProxy?: boolean;
  allowRemoteHostedProviders?: boolean;
  apiKeys?: Record<string, string>;
  clearApiKeys?: string[];
  extraConfig?: Record<string, unknown>;
}

export interface CheckOutcome {
  passed: boolean;
  goal: Goal;
  reason: string;
  fact: Fact;
  sealingPossibilityId?: string;
}

export type DifficultyTier = "low" | "medium" | "high";

export interface CausalDifficultyMetrics {
  estimated: boolean;
  criticalPathHops: number;
  currentMaxCausalDepth: number;
  winningFactCount: number;
  winningFactIds: string[];
  winningPossibilityIds: string[];
  expectedFlagCount: number;
  acceptedFlagCount: number;
  independentOpenBranches: number;
  difficultyScore: number;
  tier: DifficultyTier;
}

export interface BroadcastStatsSnapshot {
  batchesSent: number;
  deliveriesSent: number;
  factsBroadcasted: number;
}

export interface TaskCostBreakdown {
  hasUsdCost: boolean;
  totalCost: number;
  totalTokens: number;
  winningLineCost: number;
  winningLineTokens: number;
  productiveCost: number;
  productiveTokens: number;
  wasteCost: number;
  wasteTokens: number;
  overheadCost: number;
  overheadTokens: number;
  goodputCostRatio: number;
  productiveCostRatio: number;
  wasteRatio: number;
  overheadRatio: number;
  costPerHop: number;
  costPerAcceptedFlag: number | null;
  costPerDifficultyUnit: number;
  tokensPerHop: number;
  tokensPerAcceptedFlag: number | null;
  tokensPerDifficultyUnit: number;
  cacheHitRate: number;
}

export type TaskOutlierReason =
  | "high_waste_cost"
  | "duplicate_flag_submits"
  | "repeated_timeouts"
  | "container_restarts"
  | "high_overhead"
  | "low_goodput";

export interface TaskScheduleWindow {
  startedAt: string;
  endedAt: string;
  running: boolean;
  runCount: number;
  subagentCount: number;
  tokens: number;
  outcome: "solved" | "running" | "timeout" | "ended";
}

export interface TaskMetrics {
  taskId: string;
  projectId: string;
  title: string;
  externalId: string | null;
  category: string;
  status: TaskStatus;
  solved: boolean;
  usedHint: boolean;
  unaidedSolved: boolean;
  totalGoals: number;
  satisfiedGoals: number;
  goalCompletionRate: number;
  expectedFlagCount: number;
  acceptedFlagCount: number;
  flagYieldRate: number;
  difficulty: CausalDifficultyMetrics;
  tokenUsage: TokenUsageSummary;
  costBreakdown: TaskCostBreakdown;
  wallClockMs: number;
  ttffMs: number | null;
  firstRunAt?: string | null;
  lastRunAt?: string | null;
  firstFlagAt?: string | null;
  scheduleWindows?: TaskScheduleWindow[];
  rounds: number;
  subagentRuns: number;
  effectiveSubagentRuns: number;
  effectiveSubagentRate: number;
  liveFactCount: number;
  salvagedFactCount: number;
  flagSubmitAttempts: number;
  flagSubmitAccepted: number;
  flagSubmitRejected: number;
  flagSubmitDuplicateCount: number;
  flagSubmitPrecision: number | null;
  possibilityTotal: number;
  possibilityWasted: number;
  possibilityWasteRate: number;
  containerRestarts: number;
  timeoutRuns: number;
  llmErrorRuns: {
    quotaExhausted: number;
    retryExhausted: number;
    authError: number;
    other: number;
  };
  infraAffected: boolean;
  broadcast?: BroadcastStatsSnapshot;
}

export interface MetricsBucketSummary {
  key: string;
  taskCount: number;
  solvedCount: number;
  unaidedSolvedCount: number;
  passRate: number;
  avgDifficultyScore: number;
  totalCost: number;
  avgCost: number;
  avgCostPerDifficultyUnit: number;
  totalTokens: number;
  avgTokensPerDifficultyUnit: number;
  goodputCostRatio: number;
  avgWallClockMs: number;
}

export interface TaskOutlierAlert {
  taskId: string;
  title: string;
  externalId: string | null;
  category: string;
  solved: boolean;
  difficultyScore: number;
  difficultyTier: DifficultyTier;
  totalCost: number;
  costPerDifficultyUnit: number;
  totalTokens: number;
  tokensPerDifficultyUnit: number;
  goodputCostRatio: number;
  wasteCost: number;
  wasteTokens: number;
  severity: "warn" | "high";
  reasons: TaskOutlierReason[];
}

export interface ProjectMetricsSummary {
  hasUsdCost: boolean;
  totalTasks: number;
  evaluatedTasks: number;
  attemptedTasks: number;
  excludedInfraTasks: number;
  excludedUnsolvedTasks: number;
  solvedTasks: number;
  unaidedSolvedTasks: number;
  passRate: number;
  unaidedPassRate: number;
  totalExpectedFlags: number;
  totalAcceptedFlags: number;
  flagYieldRate: number;
  totalCost: number;
  totalTokens: number;
  winningLineCost: number;
  winningLineTokens: number;
  productiveCost: number;
  productiveTokens: number;
  wasteCost: number;
  wasteTokens: number;
  overheadCost: number;
  overheadTokens: number;
  goodputCostRatio: number;
  productiveCostRatio: number;
  cacheHitRate: number;
  medianCostPerSolvedTask: number | null;
  medianTokensPerSolvedTask: number | null;
  avgCostPerDifficultyUnit: number;
  avgTokensPerDifficultyUnit: number;
  avgWallClockMs: number;
  avgTtffMs: number | null;
  totalDuplicateFlagSubmits: number;
  totalSubagentRuns: number;
  effectiveSubagentRate: number;
}

export interface ProjectMetrics {
  projectId: string;
  projectTitle: string;
  generatedAt: string;
  excludeInfraFailures: boolean;
  excludeUnsolved: boolean;
  summary: ProjectMetricsSummary;
  byDifficultyTier: MetricsBucketSummary[];
  byCategory: MetricsBucketSummary[];
  outliers: TaskOutlierAlert[];
  tasks: TaskMetrics[];
}

/**
 * Per-task token-usage deltas between two runs.
 *
 * Mirrors `TokenUsageDeltas` in packages/core/src/metrics/project-metrics.ts.
 * The cache hit rate uses the canonical metric denominator
 * (`input + cacheRead`), so it matches the single-project metrics.
 */
export interface TokenUsageDeltas {
  inputDelta: number;
  outputDelta: number;
  cachedDelta: number;
  callsDelta: number;
  cacheHitRateDelta: number;
}

export interface MatchedTaskComparison {
  matchKey: string;
  title: string;
  externalId: string | null;
  baseline: TaskMetrics;
  candidate: TaskMetrics;
  deltas: {
    solvedChange: number;
    flagYieldDelta: number;
    totalCostDelta: number;
    costPerDifficultyUnitDelta: number;
    totalTokensDelta: number;
    tokensPerDifficultyUnitDelta: number;
    goodputCostRatioDelta: number;
    wallClockMsDelta: number;
    duplicateFlagSubmitsDelta: number;
  };
  tokenDeltas: TokenUsageDeltas;
}

/** Aggregate token counters for a set of tasks. */
export interface TokenUsageTotals {
  input: number;
  output: number;
  cached: number;
  totalTokens: number;
  calls: number;
  cacheHitRate: number;
}

export interface ProjectMetricsComparison {
  baselineProjectId: string;
  baselineTitle: string;
  candidateProjectId: string;
  candidateTitle: string;
  generatedAt: string;
  baseline: ProjectMetrics;
  candidate: ProjectMetrics;
  summaryDelta: {
    passRateDelta: number;
    unaidedPassRateDelta: number;
    flagYieldRateDelta: number;
    totalCostDelta: number;
    totalCostChangePct: number | null;
    totalTokensDelta: number;
    totalTokensChangePct: number | null;
    goodputCostRatioDelta: number;
    avgCostPerDifficultyUnitDelta: number;
    avgTokensPerDifficultyUnitDelta: number;
    duplicateFlagSubmitsDelta: number;
    avgWallClockMsDelta: number;
  };
  tokenSummary: {
    baseline: TokenUsageTotals;
    candidate: TokenUsageTotals;
    deltas: Omit<TokenUsageTotals, "cacheHitRate"> & { cacheHitRateDelta: number };
  };
  matchedTasks: MatchedTaskComparison[];
  onlyInBaseline: Array<{ taskId: string; title: string; externalId: string | null }>;
  onlyInCandidate: Array<{ taskId: string; title: string; externalId: string | null }>;
}

export type GraphEvent =
  | { type: "fact_added"; fact: Fact }
  | { type: "possibility_added"; possibility: Possibility }
  | {
      type: "possibility_concluded";
      possibility: Possibility;
      fact: Fact;
      targets?: string[];
      facts?: Fact[];
    }
  | { type: "ref_moved"; ref: Ref; reason: string }
  | { type: "goal_added"; goal: Goal }
  | { type: "goal_satisfied"; goal: Goal; fact: Fact }
  | { type: "asset_updated"; asset: Asset }
  | { type: "task_status"; status: TaskStatus; taskId?: string }
  | { type: "task_run"; taskId: string; running: boolean; runInfo?: TaskRunInfo }
  | { type: "agent_updated"; agent: AgentRunSummary }
  | { type: "task_report_updated"; taskId: string; projectId: string; report: TaskReport }
  | { type: "scheduler_updated"; state: SchedulerState }
  | {
      type: "log";
      level: "info" | "warn" | "error";
      message: string;
      taskId?: string;
      projectId?: string;
    };

export type SseStatus = "connecting" | "open" | "error";

function subscribeEventSource(
  url: string,
  onEvent: (event: GraphEvent) => void,
  onStatus?: (status: SseStatus) => void,
): () => void {
  onStatus?.("connecting");
  const source = new EventSource(url);
  source.onopen = () => {
    onStatus?.("open");
  };
  source.onmessage = (message) => {
    try {
      onEvent(JSON.parse(message.data) as GraphEvent);
    } catch {
      // A malformed frame should not kill the stream.
    }
  };
  source.onerror = () => {
    onStatus?.("error");
  };
  return () => source.close();
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...normalizeHeaders(init?.headers),
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

/**
 * Normalize `HeadersInit` to a plain object.
 *
 * `HeadersInit` may be an array of pairs; spreading that into an object
 * would produce index keys instead of header names.
 */
function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers) as Record<string, string>;
  }
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  return headers as Record<string, string>;
}

export const api = {
  // Projects
  projects: () => request<Project[]>("/api/projects"),

  createProject: (input: { title: string; description?: string; settings?: ProjectSettings }) =>
    request<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  project: (projectId: string) =>
    request<{ project: Project; tasks: Task[]; assets: Asset[] }>(`/api/projects/${projectId}`),

  projectOverview: (projectId: string, options?: { includeContainers?: boolean }) => {
    const query = options?.includeContainers === false ? "?containers=0" : "";
    return request<ProjectOverview>(`/api/projects/${projectId}/overview${query}`);
  },

  projectMetrics: (
    projectId: string,
    options?: { excludeInfra?: boolean; excludeUnsolved?: boolean },
  ) => {
    const query = new URLSearchParams();
    if (options?.excludeInfra) query.set("excludeInfra", "1");
    if (options?.excludeUnsolved) query.set("excludeUnsolved", "1");
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request<ProjectMetrics>(
      `/api/projects/${encodeURIComponent(projectId)}/metrics${suffix}`,
    );
  },

  taskMetrics: (taskId: string) =>
    request<TaskMetrics>(`/api/tasks/${encodeURIComponent(taskId)}/metrics`),

  compareMetrics: (
    baselineProjectId: string,
    candidateProjectId: string,
    options?: { excludeInfra?: boolean; excludeUnsolved?: boolean },
  ) => {
    const query = new URLSearchParams({
      baseline: baselineProjectId,
      candidate: candidateProjectId,
    });
    if (options?.excludeInfra) query.set("excludeInfra", "1");
    if (options?.excludeUnsolved) query.set("excludeUnsolved", "1");
    return request<ProjectMetricsComparison>(`/api/metrics/compare?${query.toString()}`);
  },

  updateProject: (
    projectId: string,
    patch: { title?: string; description?: string; settings?: ProjectSettings },
  ) =>
    request<Project>(`/api/projects/${projectId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteProject: (projectId: string) =>
    request<{ ok: boolean; id: string }>(`/api/projects/${projectId}`, {
      method: "DELETE",
    }),

  exportProjectDownload: async (
    projectId: string,
    options?: {
      format?: ProjectExportFormatOption;
      includeAgentRuns?: boolean;
      includeSecrets?: boolean;
      includeProgressLogs?: boolean;
    },
  ): Promise<{ blob: Blob; filename: string }> => {
    const query = new URLSearchParams();
    const format = options?.format ?? "gzip";
    query.set("format", format);
    query.set("download", "1");
    if (options?.includeAgentRuns === false) query.set("includeAgentRuns", "0");
    if (options?.includeSecrets === true) query.set("includeSecrets", "1");
    if (options?.includeProgressLogs === false) query.set("includeProgressLogs", "0");

    const response = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/export?${query.toString()}`,
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
    }
    const contentTypeHeader = (response.headers.get("Content-Type") ?? "").toLowerCase();
    if (contentTypeHeader.includes("text/html")) {
      throw new Error("后端返回了 HTML 页面而非项目归档（请确认 suisei serve 已重启更新）");
    }
    const blob = await response.blob();
    if (blob.size === 0) {
      throw new Error("导出失败：服务端返回了空归档");
    }
    if (format === "gzip") {
      const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
      if (magic.length < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
        throw new Error("导出失败：返回数据不是有效的 gzip 归档（请确认 suisei serve 已重启更新）");
      }
    } else {
      const prefix = (await blob.slice(0, 16).text()).trimStart();
      if (prefix.startsWith("<")) {
        throw new Error("导出失败：返回数据不是有效的 JSON 归档（请确认 suisei serve 已重启更新）");
      }
    }
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const plainMatch = /filename="([^"]+)"/i.exec(disposition);
    const fallbackName = `${projectId}.${format === "gzip" ? "suisei.json.gz" : "suisei.json"}`;
    let filename = fallbackName;
    if (utf8Match?.[1]) {
      try {
        filename = decodeURIComponent(utf8Match[1]);
      } catch {
        filename = plainMatch?.[1] ?? fallbackName;
      }
    } else if (plainMatch?.[1]) {
      filename = plainMatch[1];
    }
    return { blob, filename };
  },

  importProjectFile: async (
    file: Blob,
    options?: {
      onConflict?: ImportConflictStrategy;
      title?: string;
      includeAgentRuns?: boolean;
      includeSecrets?: boolean;
      includeProgressLogs?: boolean;
    },
  ): Promise<ImportProjectResult> => {
    const query = new URLSearchParams();
    if (options?.onConflict) query.set("onConflict", options.onConflict);
    if (options?.title?.trim()) query.set("title", options.title.trim());
    if (options?.includeAgentRuns === false) query.set("includeAgentRuns", "0");
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    if (options?.includeProgressLogs === false) query.set("includeProgressLogs", "0");

    const suffix = query.toString();
    const fileName =
      "name" in file && typeof (file as File).name === "string" ? (file as File).name : "";
    const isGzip =
      file.type === "application/gzip" ||
      file.type === "application/x-gzip" ||
      fileName.toLowerCase().endsWith(".gz");

    const response = await fetch(`/api/projects/import${suffix ? `?${suffix}` : ""}`, {
      method: "POST",
      headers: {
        "Content-Type": isGzip ? "application/gzip" : "application/json",
      },
      body: file,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
    }
    return (await response.json()) as ImportProjectResult;
  },

  syncProjectPlatform: (
    projectId: string,
    input?: {
      kind?: string;
      baseUrl?: string;
      token?: string;
      teamId?: string;
      saveConfig?: boolean;
    },
  ) =>
    request<PlatformSyncResult>(`/api/projects/${projectId}/sync`, {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),

  // Assets
  assets: (projectId: string) => request<Asset[]>(`/api/projects/${projectId}/assets`),

  createAsset: (
    projectId: string,
    input: {
      taskId?: string | null;
      kind: AssetKind;
      name: string;
      state?: AssetState;
      product?: string | null;
      version?: string | null;
      banner?: string | null;
      components?: AssetComponent[] | null;
      meta?: AssetMeta;
    },
  ) =>
    request<Asset>(`/api/projects/${projectId}/assets`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateAsset: (
    assetId: string,
    patch: {
      state?: AssetState;
      product?: string | null;
      version?: string | null;
      banner?: string | null;
      components?: AssetComponent[] | null;
      meta?: AssetMeta;
    },
  ) =>
    request<Asset>(`/api/assets/${assetId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  // Tasks
  tasks: (projectId?: string) =>
    request<Task[]>(projectId ? `/api/projects/${projectId}/tasks` : "/api/tasks"),

  task: (taskId: string) =>
    request<{
      task: Task;
      goals: Goal[];
      assets: Asset[];
      running?: boolean;
      runInfo?: TaskRunInfo | null;
      tokenUsage?: TokenUsageSummary;
      backgroundTasks?: BackgroundProcessSummary[];
      platform?: TaskPlatformInfo | null;
    }>(`/api/tasks/${taskId}`),

  taskBackgroundTasks: (taskId: string) =>
    request<{ tasks: BackgroundProcessSummary[] }>(
      `/api/tasks/${encodeURIComponent(taskId)}/background-tasks`,
    ),

  taskBackgroundTaskLogs: (taskId: string, bgId: string, tail = 120) =>
    request<{ summary: BackgroundProcessSummary; content: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}/background-tasks/${encodeURIComponent(bgId)}/logs?tail=${tail}`,
    ),

  stopTaskBackgroundTask: (taskId: string, bgId: string) =>
    request<{ summary: BackgroundProcessSummary; wasAlive: boolean }>(
      `/api/tasks/${encodeURIComponent(taskId)}/background-tasks/${encodeURIComponent(bgId)}/stop`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),

  projectTokens: (projectId: string) =>
    request<{
      projectId: string;
      tokenUsage: TokenUsageSummary;
      tasks: Array<{
        taskId: string;
        taskTitle: string;
        status: TaskStatus;
        tokenUsage: TokenUsageSummary;
      }>;
    }>(`/api/projects/${projectId}/tokens`),

  taskTokens: (taskId: string) =>
    request<{
      taskId: string;
      tokenUsage: TokenUsageSummary;
      agents: Array<{
        agentId: string;
        kind: AgentKind;
        model: string | null;
        status: AgentRunStatus;
        round: number | null;
        tokenUsage: TokenUsageSummary;
      }>;
    }>(`/api/tasks/${taskId}/tokens`),

  taskPlatformStatus: (taskId: string) =>
    request<TaskPlatformStatus>(`/api/tasks/${taskId}/platform/status`),

  controlTaskContainer: (taskId: string, action: "start" | "close") =>
    request<{
      action: "start" | "close";
      addresses?: string[];
      closed?: boolean;
      containerStatus: string;
      assetsAdded?: number;
      factsAdded?: number;
      note?: string;
    }>(`/api/tasks/${taskId}/platform/container`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),

  fetchTaskPlatformHint: (taskId: string) =>
    request<{ hint: string | null }>(`/api/tasks/${taskId}/platform/hint`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  createTask: (input: {
    projectId: string;
    title: string;
    origin?: string;
    status?: TaskStatus;
    meta?: TaskMeta;
    goals?: Array<{
      description: string;
      checkerKind?: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    }>;
    assets?: Array<{
      kind: AssetKind;
      name: string;
      state?: AssetState;
      product?: string | null;
      version?: string | null;
      banner?: string | null;
      taskScoped?: boolean;
    }>;
  }) =>
    request<Task>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateTaskMeta: (
    taskId: string,
    meta: Partial<Omit<TaskMeta, "generateReport">> & { generateReport?: boolean | null },
  ) =>
    request<Task>(`/api/tasks/${taskId}/meta`, {
      method: "PATCH",
      body: JSON.stringify(meta),
    }),

  defaultReportTemplate: () => request<{ template: string }>("/api/reports/default-template"),

  taskReport: (taskId: string) =>
    request<TaskReportResponse>(`/api/tasks/${encodeURIComponent(taskId)}/report`),

  generateTaskReport: (taskId: string, options?: { template?: string; wait?: boolean }) =>
    request<{ ok: boolean; report: TaskReport }>(
      `/api/tasks/${encodeURIComponent(taskId)}/report`,
      {
        method: "POST",
        body: JSON.stringify(options ?? { wait: false }),
      },
    ),

  downloadTaskReport: async (
    taskId: string,
    fallbackTitle?: string,
  ): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/report/download`);
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
    }
    const blob = await response.blob();
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const plainMatch = /filename="([^"]+)"/i.exec(disposition);
    const fallbackName = `${fallbackTitle?.trim() || taskId}.md`;
    const filename = utf8Match?.[1]
      ? decodeURIComponent(utf8Match[1])
      : (plainMatch?.[1] ?? fallbackName);
    return { blob, filename };
  },

  projectReports: (projectId: string) =>
    request<ProjectReportsResponse>(`/api/projects/${encodeURIComponent(projectId)}/reports`),

  exportProjectReportsDownload: async (
    projectId: string,
    format: "zip" | "markdown",
  ): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/reports/export?format=${format}`,
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
    }
    const blob = await response.blob();
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const plainMatch = /filename="([^"]+)"/i.exec(disposition);
    const fallbackName = `${projectId}-reports.${format === "zip" ? "zip" : "md"}`;
    const filename = utf8Match?.[1]
      ? decodeURIComponent(utf8Match[1])
      : (plainMatch?.[1] ?? fallbackName);
    return { blob, filename };
  },

  setTaskStatus: (taskId: string, status: TaskStatus) =>
    request<Task>(`/api/tasks/${taskId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  deleteTask: (taskId: string) =>
    request<{ ok: boolean; id: string }>(`/api/tasks/${taskId}`, {
      method: "DELETE",
    }),

  runTask: (
    taskId: string,
    options?: number | { maxSubagents?: number; maxRounds?: number; manualControl?: boolean },
  ) => {
    const payload =
      typeof options === "number"
        ? { maxSubagents: options }
        : options
          ? {
              ...(options.maxSubagents !== undefined
                ? { maxSubagents: options.maxSubagents }
                : options.maxRounds !== undefined
                  ? { maxSubagents: options.maxRounds }
                  : {}),
              ...(options.manualControl !== undefined
                ? { manualControl: options.manualControl }
                : {}),
            }
          : {};
    return request<{ started: boolean; taskId: string; manualControl?: boolean }>(
      `/api/tasks/${taskId}/run`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },

  runManualAgent: (
    taskId: string,
    input: {
      prompt: string;
      model?: string;
      thinkingLevel?: ThinkingLevel;
      includeContext?: boolean;
    },
  ) =>
    request<{ started: boolean; agentId: string; taskId: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}/agents/manual`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),

  stopManualAgent: (taskId: string, agentId: string) =>
    request<{ stopped: boolean; taskId: string; agentId: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}/agents/${encodeURIComponent(agentId)}/stop`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),

  // Goals & Checker
  addGoal: (
    taskId: string,
    input: {
      description: string;
      checkerKind?: CheckerKind;
      checkerName?: string | null;
      criteria?: string;
    },
  ) =>
    request<Goal>(`/api/tasks/${taskId}/goals`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateGoal: (
    taskId: string,
    goalId: string,
    patch: { checkerKind?: CheckerKind; checkerName?: string | null; criteria?: string },
  ) =>
    request<Goal>(`/api/tasks/${taskId}/goals/${goalId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  checkGoal: (taskId: string, goalId: string, input?: { result?: string; detail?: string }) =>
    request<CheckOutcome>(`/api/tasks/${taskId}/goals/${goalId}/check`, {
      method: "POST",
      body: JSON.stringify({
        result: input?.result ?? "",
        ...(input?.detail ? { detail: input.detail } : {}),
      }),
    }),

  submitManualVerdict: (
    taskId: string,
    goalId: string,
    input: { passed: boolean; reason: string },
  ) =>
    request<CheckOutcome>(`/api/tasks/${taskId}/goals/${goalId}/verdict`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Facts & Possibilities
  addFact: (
    taskId: string,
    input: { content: string; path: string; assetId?: string | null; from?: string[] },
  ) =>
    request<Fact>(`/api/tasks/${taskId}/facts`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  declarePossibility: (
    taskId: string,
    input: { description: string; from: string[]; path?: string },
  ) =>
    request<Possibility>(`/api/tasks/${taskId}/possibilities`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Graph & Trace
  graph: (taskId: string) => request<TaskGraph>(`/api/tasks/${taskId}/graph`),

  reflog: (taskId: string) => request<ReflogEntry[]>(`/api/tasks/${taskId}/reflog`),

  progress: (taskId: string) =>
    request<{ content: string; entries?: ProgressEntrySummary[] }>(`/api/tasks/${taskId}/progress`),

  taskAgents: (taskId: string) =>
    request<{ agents: AgentRunSummary[]; tokenUsage?: TokenUsageSummary }>(
      `/api/tasks/${taskId}/agents`,
    ),

  taskAgent: (taskId: string, agentId: string) =>
    request<AgentRunDetail>(`/api/tasks/${taskId}/agents/${encodeURIComponent(agentId)}`),

  taskFactSources: (taskId: string) =>
    request<{ sources: Record<string, FactSourceLink> }>(
      `/api/tasks/${encodeURIComponent(taskId)}/fact-sources`,
    ),

  taskFactSource: (taskId: string, factId: string) =>
    request<{ source: FactSourceLink | null }>(
      `/api/tasks/${encodeURIComponent(taskId)}/facts/${encodeURIComponent(factId)}/source`,
    ),

  // Settings
  settings: () => request<SettingsResponse>("/api/settings"),

  updateSettings: (patch: Partial<RuntimeSettings>) =>
    request<{ runtime: RuntimeSettings }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  getWebAccessConfig: () => request<WebAccessConfigView>("/api/settings/web-access"),

  saveWebAccessConfig: (input: WebAccessConfigUpdateInput) =>
    request<WebAccessConfigView>("/api/settings/web-access", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  // Vollection plugin
  getVollectionStatus: (options?: { checkOnline?: boolean }) =>
    request<VollectionStatus>(
      `/api/plugins/vollection${options?.checkOnline ? "?checkOnline=1" : ""}`,
    ),

  saveVollectionConfig: (input: {
    enabled?: boolean;
    baseUrl?: string;
    mode?: VollectionLookupMode;
  }) =>
    request<VollectionStatus>("/api/plugins/vollection", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  testVollectionConnection: (baseUrl?: string) =>
    request<VollectionOnlineStats>("/api/plugins/vollection/test", {
      method: "POST",
      body: JSON.stringify(baseUrl !== undefined ? { baseUrl } : {}),
    }),

  startVollectionDownload: (options?: { year?: number; baseUrl?: string }) =>
    request<{ started: boolean; status: VollectionStatus }>("/api/plugins/vollection/download", {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    }),

  clearVollectionBundle: () =>
    request<VollectionStatus>("/api/plugins/vollection/bundle", {
      method: "DELETE",
    }),

  searchVollection: (options: {
    q: string;
    version?: string;
    year?: number;
    minCvss?: number;
    onlyCollected?: boolean;
    mode?: VollectionLookupMode;
    limit?: number;
  }) => {
    const query = new URLSearchParams();
    query.set("q", options.q);
    if (options.version) query.set("version", options.version);
    if (options.year !== undefined) query.set("year", String(options.year));
    if (options.minCvss !== undefined) query.set("minCvss", String(options.minCvss));
    if (options.onlyCollected) query.set("onlyCollected", "1");
    if (options.mode) query.set("mode", options.mode);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return request<VollectionSearchResult>(`/api/plugins/vollection/search?${query.toString()}`);
  },

  getVollectionCve: (cveId: string, mode?: VollectionLookupMode) => {
    const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
    return request<VollectionVulnerabilityItem>(
      `/api/plugins/vollection/cve/${encodeURIComponent(cveId)}${query}`,
    );
  },

  // Nekozuki plugin (CTF tricks knowledge base)
  getNekozukiStatus: (options?: { checkOnline?: boolean }) =>
    request<NekozukiStatus>(
      `/api/plugins/nekozuki${options?.checkOnline ? "?checkOnline=1" : ""}`,
    ),

  saveNekozukiConfig: (input: {
    enabled?: boolean;
    baseUrl?: string;
    mode?: NekozukiLookupMode;
  }) =>
    request<NekozukiStatus>("/api/plugins/nekozuki", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  testNekozukiConnection: (baseUrl?: string) =>
    request<NekozukiOnlineStats>("/api/plugins/nekozuki/test", {
      method: "POST",
      body: JSON.stringify(baseUrl !== undefined ? { baseUrl } : {}),
    }),

  startNekozukiDownload: (options?: { baseUrl?: string }) =>
    request<{ started: boolean; status: NekozukiStatus }>("/api/plugins/nekozuki/download", {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    }),

  clearNekozukiBundle: () =>
    request<NekozukiStatus>("/api/plugins/nekozuki/bundle", {
      method: "DELETE",
    }),

  searchNekozuki: (options: {
    q: string;
    mode?: NekozukiLookupMode;
    limit?: number;
    rag?: boolean;
  }) => {
    const query = new URLSearchParams();
    query.set("q", options.q);
    if (options.mode) query.set("mode", options.mode);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.rag) query.set("rag", "1");
    return request<NekozukiSearchResult>(`/api/plugins/nekozuki/search?${query.toString()}`);
  },

  getNekozukiTrick: (trickId: string, mode?: NekozukiLookupMode) => {
    const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
    return request<NekozukiTrickItem>(
      `/api/plugins/nekozuki/tricks/${encodeURIComponent(trickId)}${query}`,
    );
  },

  getNekozukiTechnique: (name: string, mode?: NekozukiLookupMode) => {
    const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
    return request<{ name: string; content: string; source: "offline" | "online" }>(
      `/api/plugins/nekozuki/techniques/${encodeURIComponent(name)}${query}`,
    );
  },

  // Models & Providers
  models: (options?: { provider?: string; configuredOnly?: boolean }) => {
    const query = new URLSearchParams();
    if (options?.provider) query.set("provider", options.provider);
    if (options?.configuredOnly) query.set("configuredOnly", "1");
    const suffix = query.toString();
    return request<ModelCatalogResponse>(`/api/models${suffix ? `?${suffix}` : ""}`);
  },

  saveCustomProvider: (input: CustomProviderInput) =>
    request<{ provider: ProviderCatalogEntry }>("/api/models/providers", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  deleteCustomProvider: (providerId: string) =>
    request<{ deleted: boolean; clearedKey: boolean }>(
      `/api/models/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" },
    ),

  setProviderApiKey: (providerId: string, apiKey: string) =>
    request<{ provider: ProviderCatalogEntry }>(
      `/api/models/auth/${encodeURIComponent(providerId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ apiKey }),
      },
    ),

  deleteProviderApiKey: (providerId: string) =>
    request<{ deleted: boolean; provider?: ProviderCatalogEntry }>(
      `/api/models/auth/${encodeURIComponent(providerId)}`,
      { method: "DELETE" },
    ),

  testModel: (input: { model: string; prompt?: string; timeoutMs?: number }) =>
    request<ModelTestResult>("/api/models/test", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  exportModelConfigBase64: (options?: { includeSecrets?: boolean }) => {
    const query = new URLSearchParams({ format: "base64" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    return request<Base64ConfigExportResponse>(`/api/models/export?${query.toString()}`);
  },

  exportModelConfigDownload: async (options?: {
    includeSecrets?: boolean;
  }): Promise<{ blob: Blob; filename: string }> => {
    const query = new URLSearchParams({ format: "base64", download: "1" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    return downloadConfigAttachment(
      `/api/models/export?${query.toString()}`,
      `suisei-models-${new Date().toISOString().slice(0, 10)}.b64.txt`,
    );
  },

  importModelConfig: (payload: string | Record<string, unknown>) =>
    request<ModelConfigImportResponse>("/api/models/import", {
      method: "POST",
      ...(typeof payload === "string"
        ? { headers: { "Content-Type": "text/plain; charset=utf-8" }, body: payload }
        : { body: JSON.stringify(payload) }),
    }),

  exportConcurrencyConfigBase64: () =>
    request<Base64ConfigExportResponse>("/api/settings/concurrency/export?format=base64"),

  exportConcurrencyConfigDownload: async (): Promise<{ blob: Blob; filename: string }> =>
    downloadConfigAttachment(
      "/api/settings/concurrency/export?format=base64&download=1",
      `suisei-concurrency-${new Date().toISOString().slice(0, 10)}.b64.txt`,
    ),

  importConcurrencyConfig: (payload: string | Record<string, unknown>) =>
    request<ConcurrencyConfigImportResponse>("/api/settings/concurrency/import", {
      method: "POST",
      ...(typeof payload === "string"
        ? { headers: { "Content-Type": "text/plain; charset=utf-8" }, body: payload }
        : { body: JSON.stringify(payload) }),
    }),

  exportGlobalConfigBase64: (options?: { includeSecrets?: boolean }) => {
    const query = new URLSearchParams({ format: "base64" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    return request<Base64ConfigExportResponse>(`/api/settings/export?${query.toString()}`);
  },

  exportGlobalConfigDotenv: (options?: {
    includeSecrets?: boolean;
    compact?: boolean;
    sections?: ConfigSectionId[];
  }) => {
    const query = new URLSearchParams({ format: "env" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    if (options?.compact === false) query.set("compact", "0");
    if (options?.sections && options.sections.length > 0) {
      query.set("sections", options.sections.join(","));
    }
    return request<DotenvConfigExportResponse>(`/api/settings/export?${query.toString()}`);
  },

  exportGlobalConfigDotenvDownload: async (options?: {
    includeSecrets?: boolean;
    compact?: boolean;
    sections?: ConfigSectionId[];
  }): Promise<{ blob: Blob; filename: string }> => {
    const query = new URLSearchParams({ format: "env", download: "1" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    if (options?.compact === false) query.set("compact", "0");
    if (options?.sections && options.sections.length > 0) {
      query.set("sections", options.sections.join(","));
    }
    return downloadConfigAttachment(
      `/api/settings/export?${query.toString()}`,
      `suisei-config-${new Date().toISOString().slice(0, 10)}.env`,
    );
  },

  exportGlobalConfigDownload: async (options?: {
    includeSecrets?: boolean;
  }): Promise<{ blob: Blob; filename: string }> => {
    const query = new URLSearchParams({ format: "base64", download: "1" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    return downloadConfigAttachment(
      `/api/settings/export?${query.toString()}`,
      `suisei-config-${new Date().toISOString().slice(0, 10)}.b64.txt`,
    );
  },

  exportSectionConfigEnv: (
    section: ConfigSectionId,
    options?: { includeSecrets?: boolean; compact?: boolean },
  ) => {
    const query = new URLSearchParams({ format: "env" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    if (options?.compact === false) query.set("compact", "0");
    return request<SectionEnvExportResponse>(
      `/api/settings/sections/${encodeURIComponent(section)}/export?${query.toString()}`,
    );
  },

  exportSectionConfigDownload: async (
    section: ConfigSectionId,
    options?: { includeSecrets?: boolean; compact?: boolean; format?: "env" | "base64" | "json" },
  ): Promise<{ blob: Blob; filename: string }> => {
    const format = options?.format ?? "env";
    const query = new URLSearchParams({ format, download: "1" });
    if (options?.includeSecrets === false) query.set("includeSecrets", "0");
    if (options?.compact === false) query.set("compact", "0");
    const ext = format === "json" ? "json" : format === "base64" ? "b64.txt" : "env";
    return downloadConfigAttachment(
      `/api/settings/sections/${encodeURIComponent(section)}/export?${query.toString()}`,
      `suisei-${section}-${new Date().toISOString().slice(0, 10)}.${ext}`,
    );
  },

  importSectionConfig: (section: ConfigSectionId, payload: string | Record<string, unknown>) =>
    request<GlobalConfigImportResponse>(
      `/api/settings/sections/${encodeURIComponent(section)}/import`,
      {
        method: "POST",
        ...(typeof payload === "string"
          ? { headers: { "Content-Type": "text/plain; charset=utf-8" }, body: payload }
          : { body: JSON.stringify(payload) }),
      },
    ),

  importGlobalConfig: (payload: string | Record<string, unknown>) =>
    request<GlobalConfigImportResponse>("/api/settings/import", {
      method: "POST",
      ...(typeof payload === "string"
        ? { headers: { "Content-Type": "text/plain; charset=utf-8" }, body: payload }
        : { body: JSON.stringify(payload) }),
    }),

  getSchedulerState: (projectId?: string) =>
    request<SchedulerState>(
      projectId ? `/api/scheduler?projectId=${encodeURIComponent(projectId)}` : "/api/scheduler",
    ),

  updateSchedulerConfig: (patch: Partial<RuntimeSettings>) =>
    request<{ runtime: RuntimeSettings; state: SchedulerState }>("/api/scheduler/config", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  enqueueTasks: (taskIds: string[], options?: { front?: boolean }) =>
    request<{
      added: TaskQueueEntry[];
      skipped: Array<{ taskId: string; reason: string }>;
      state: SchedulerState;
    }>("/api/scheduler/queue/enqueue", {
      method: "POST",
      body: JSON.stringify({ taskIds, ...(options?.front ? { front: true } : {}) }),
    }),

  removeQueuedTasks: (taskIds: string[]) =>
    request<{ removedCount: number; state: SchedulerState }>("/api/scheduler/queue/remove", {
      method: "POST",
      body: JSON.stringify({ taskIds }),
    }),

  reorderQueue: (orderedTaskIds: string[], projectId?: string) =>
    request<{ state: SchedulerState }>("/api/scheduler/queue/reorder", {
      method: "PUT",
      body: JSON.stringify({ orderedTaskIds, ...(projectId ? { projectId } : {}) }),
    }),

  clearQueue: (projectId?: string) =>
    request<{ removedCount: number; state: SchedulerState }>("/api/scheduler/queue/clear", {
      method: "POST",
      body: JSON.stringify(projectId ? { projectId } : {}),
    }),

  wakeRestingQueue: (projectId?: string) =>
    request<{ wokenCount: number; state: SchedulerState }>(
      "/api/scheduler/queue/wake-resting",
      {
        method: "POST",
        body: JSON.stringify(projectId ? { projectId } : {}),
      },
    ),

  stopAllProjectTasks: (projectId: string) =>
    request<{
      projectId: string;
      stoppedTaskIds: string[];
      stoppedCount: number;
      autoScheduleEnabled: boolean;
      requeueOnMaxSubagents?: boolean;
      requeueOnMaxRounds?: boolean;
      state: SchedulerState;
    }>(`/api/projects/${encodeURIComponent(projectId)}/stop-all`, {
      method: "POST",
    }),

  /**
   * Subscribe to the graph event stream.
   *
   * Events are incremental — the client applies them locally rather than
   * refetching the whole graph.
   */
  subscribe(
    taskId: string,
    onEvent: (event: GraphEvent) => void,
    onStatus?: (status: SseStatus) => void,
  ): () => void {
    return subscribeEventSource(`/api/tasks/${taskId}/events`, onEvent, onStatus);
  },

  subscribeProject(
    projectId: string,
    onEvent: (event: GraphEvent) => void,
    onStatus?: (status: SseStatus) => void,
  ): () => void {
    return subscribeEventSource(`/api/projects/${projectId}/events`, onEvent, onStatus);
  },

  /** Subscribe to global events across all projects and tasks (optionally filtered by event type). */
  subscribeGlobalEvents(
    onEvent: (event: GraphEvent) => void,
    onStatus?: (status: SseStatus) => void,
    options?: { types?: readonly GraphEvent["type"][] },
  ): () => void {
    const query =
      options?.types && options.types.length > 0
        ? `?types=${encodeURIComponent(options.types.join(","))}`
        : "";
    return subscribeEventSource(`/api/events${query}`, onEvent, onStatus);
  },
};

export interface Base64ConfigExportResponse {
  format: string;
  encoding: "base64";
  exportedAt: string;
  includeSecrets?: boolean;
  base64: string;
}

export interface ModelConfigImportResponse {
  importedProviders: string[];
  updatedCredentials: string[];
  skippedMaskedKeys: string[];
  runtime: RuntimeSettings;
}

export interface ConcurrencyConfigImportResponse {
  importedKeys: string[];
  runtime: RuntimeSettings;
}

export type ConfigSectionId =
  | "models"
  | "budget"
  | "scheduler"
  | "web-access"
  | "vollection"
  | "nekozuki";

export interface DotenvConfigEntry {
  section: ConfigSectionId;
  label: string;
  envVar: string;
  value: string;
  length: number;
}

export interface DotenvConfigExportResponse {
  format: string;
  encoding: "env";
  exportedAt: string;
  includeSecrets: boolean;
  env: string;
  entries: DotenvConfigEntry[];
}

export interface SectionEnvExportResponse {
  section: ConfigSectionId;
  label: string;
  envVar: string;
  format: string;
  encoding: "env";
  exportedAt: string;
  includeSecrets: boolean;
  value: string;
  env: string;
  length: number;
}

export interface GlobalConfigImportResponse {
  formatDetected: string;
  importedProviders: string[];
  updatedCredentials: string[];
  skippedMaskedKeys: string[];
  importedRuntimeKeys: string[];
  webAccessUpdated: boolean;
  importedSections?: ConfigSectionId[];
  runtime: RuntimeSettings;
}

async function downloadConfigAttachment(
  url: string,
  fallbackFilename: string,
): Promise<{ blob: Blob; filename: string }> {
  const response = await fetch(url);
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error("导出失败：服务端返回了空配置");
  }
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/i.exec(disposition);
  const filename = match?.[1] || fallbackFilename;
  return { blob, filename };
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
