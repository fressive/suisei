import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssetKind, Fact, Task, TaskMeta } from "../types.ts";
import type { GoalChecker } from "../checker/types.ts";

/**
 * Plugin interfaces (spec §7).
 *
 * Plugins expose platform differences only — they never touch the core model.
 *
 *   input side  → task fetching, asset discovery (produce Asset + initial Fact)
 *   output side → flag submission, progress reporting
 *   checker     → completion judgment (a specialization of the output side)
 */

// ---------------------------------------------------------------------------
// Input side
// ---------------------------------------------------------------------------

/** A task as described by a platform, before it becomes a Task in the graph. */
export interface TaskSpec {
  /** Platform-local identifier. */
  externalId: string;
  title: string;
  /** Where the task came from, e.g. a CTF challenge name. May be empty; the Task title is used instead. */
  origin: string;
  goals: Array<{
    description: string;
    checkerKind: "programmatic" | "llm" | "manual";
    checkerName?: string | null;
    criteria?: string;
  }>;
  assets: Array<{
    kind: AssetKind;
    name: string;
    meta?: Record<string, unknown>;
  }>;
  /** Free-form attachments (challenge files, etc). */
  attachments?: string[];
  /** Optional scheduling/challenge metadata (requiresContainer, difficulty, level, score, solveCount). */
  meta?: TaskMeta;
}

export interface InputPlugin {
  /** Stable plugin name. */
  name: string;
  /** Pull pending tasks. */
  fetchTasks(): Promise<TaskSpec[]>;
  /** Resolve a target into assets and initial facts. */
  discoverAssets?(task: TaskSpec): Promise<{ assets: TaskSpec["assets"]; facts: FactSpec[] }>;
}

/** A Fact produced by a plugin, before it is committed to the graph. */
export interface FactSpec {
  /** Fact body. May be empty; a Fact without content is dropped during sync. */
  content: string;
  path: string;
  asset?: string | null;
  origin?: Fact["origin"];
}

// ---------------------------------------------------------------------------
// Output side
// ---------------------------------------------------------------------------

export interface SubmitResult {
  submitted: boolean;
  correct?: boolean;
  /**
   * Whether the underlying challenge/goal is now fully satisfied after this
   * submission (`true` once all required flags have been accepted). When
   * omitted, callers fall back to `correct === true`.
   */
  completed?: boolean;
  /** Number of flags accepted on the platform so far, when known. */
  correctFlagCount?: number;
  /** Total number of flags required by the challenge, when known. */
  totalFlagCount?: number;
  /** Zero-based flag slot index matched by the platform, when known. */
  matchedFlagIndex?: number | null;
  message?: string;
}

export type ProgressEvent =
  | { type: "task_discovered"; task: TaskSpec }
  | { type: "task_submitted"; taskId: string; result: SubmitResult }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };

export interface OutputPlugin {
  name: string;
  /** Submit an answer (flag / artifact). */
  submit(task: Task, candidate: string): Promise<SubmitResult>;
  /** Report progress for the UI. */
  report?(event: ProgressEvent): void;
}

// ---------------------------------------------------------------------------
// Platform Providers & Container Lifecycle
// ---------------------------------------------------------------------------

export interface PlatformConfigInput {
  baseUrl: string;
  token: string;
  teamId?: string;
  /**
   * Restrict a sync to matching challenge identifiers (substring match).
   *
   * Empty/undefined means "everything". Used for targeted re-runs.
   */
  only?: string[];
  /** Skip challenges the platform already reports as fully solved. */
  skipCompleted?: boolean;
  /**
   * Whether to fetch each challenge's hint during sync and record it as a
   * Fact on the Task. Hints cost points, so this is opt-in.
   *
   * `true` means every challenge; an array restricts the spend to matching
   * `unique_code` substrings.
   */
  includeHints?: boolean | string[];
}

export interface PlatformContainerStatus {
  externalId: string;
  containerStatus?: string;
  addresses?: string[];
  flagCount?: number;
  correctFlagCount?: number;
  isCompleted?: boolean;
}

export interface PlatformContainerPlugin extends InputPlugin, OutputPlugin {
  startContainer?(externalId: string): Promise<{ addresses: string[]; status?: string }>;
  closeContainer?(externalId: string): Promise<{ closed: boolean }>;
  getHint?(externalId: string): Promise<string | null>;
  getChallengeStatus?(externalId: string): Promise<PlatformContainerStatus>;
  /** Optional batch challenge status query to avoid N repeated remote list calls. */
  listChallengeStatuses?(): Promise<PlatformContainerStatus[]>;
  asChecker(): GoalChecker;
}

export interface PlatformProvider {
  /** Stable plugin identifier matching ProjectPlatformConfig.kind. */
  kind: string;
  label: string;
  description?: string;
  checkerName?: string;
  supportsContainer?: boolean;
  supportsHint?: boolean;
  supportsTeamId?: boolean;
  createPlugin(config: PlatformConfigInput): PlatformContainerPlugin;
}

// ---------------------------------------------------------------------------
// Vulnerability Intelligence / Knowledge Plugins
// ---------------------------------------------------------------------------

export interface IntelVulnerabilityHit {
  cveId: string;
  title?: string;
  description?: string;
  cvssScore?: number;
  severity?: string;
  hasPoc?: boolean;
  pocSource?: string;
  packagePath?: string;
  extractedDir?: string;
  extractedFiles?: string[];
  pocPreview?: string;
  /**
   * How well this hit matches the queried component.
   *
   * - `strict`: the advisory is really about the queried product/version.
   * - `loose`: only token/title overlap (or an unrelated OSV fallback) matched.
   *
   * Automatic (system-originated) Fact writing only keeps `strict` hits; the
   * LLM-facing `vollection` tool may still surface `loose` ones for triage.
   */
  relevance?: "strict" | "loose";
}

export interface IntelAssetLookupResult {
  query: string;
  version?: string;
  modeUsed?: string;
  items: IntelVulnerabilityHit[];
}

export interface VulnerabilityIntelPlugin {
  /** Stable plugin identifier (e.g. `"vollection"`). */
  name: string;
  label: string;
  description?: string;
  /** Whether the plugin is currently configured or holds an offline corpus. */
  isActive(): boolean;
  /** Whether this plugin applies to the given Task category (defaults to non-binary when omitted). */
  supportsCategory?(category?: string): boolean;
  /** Pi Skill directory / `SKILL.md` paths exposed to DiscoverAgents when active. */
  getSkillPaths?(): string[];
  /** Extra host directories mounted read-only inside Subagent sandboxes. */
  getReadOnlyPaths?(): string[];
  /** Optional system-prompt summary line describing how to query this plugin. */
  getPromptSummary?(): string | undefined;
  /** Programmatically query known CVEs (and optionally extract PoCs) for an asset component. */
  lookupComponent?(input: {
    product: string;
    version?: string;
    role?: string;
    limit?: number;
    pocTargetDir?: string;
  }): Promise<IntelAssetLookupResult | null | undefined>;
  /** Create an exploration tool mounted on DiscoverAgent sessions. */
  createAgentTool?(context: { taskId: string; workspace: string }): ToolDefinition | undefined;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export interface PluginRegistry {
  inputs: Map<string, InputPlugin>;
  outputs: Map<string, OutputPlugin>;
  checkers: Map<string, GoalChecker>;
  providers: Map<string, PlatformProvider>;
  intel?: Map<string, VulnerabilityIntelPlugin>;
}

export function createPluginRegistry(): PluginRegistry {
  return {
    inputs: new Map(),
    outputs: new Map(),
    checkers: new Map(),
    providers: new Map(),
    intel: new Map(),
  };
}

export function registerInputPlugin(registry: PluginRegistry, plugin: InputPlugin): void {
  registry.inputs.set(plugin.name, plugin);
}

export function registerOutputPlugin(registry: PluginRegistry, plugin: OutputPlugin): void {
  registry.outputs.set(plugin.name, plugin);
}

export function registerChecker(registry: PluginRegistry, checker: GoalChecker): void {
  registry.checkers.set(checker.name, checker);
}

export function registerPlatformProvider(
  registry: PluginRegistry,
  provider: PlatformProvider,
): void {
  registry.providers.set(provider.kind, provider);
}

export function registerIntelPlugin(
  registry: PluginRegistry,
  plugin: VulnerabilityIntelPlugin,
): void {
  if (!registry.intel) {
    registry.intel = new Map();
  }
  registry.intel.set(plugin.name, plugin);
}

/**
 * Helper for a plugin that doubles as its own checker.
 *
 * A platform whose submit API answers "correct / wrong" *is* the checker
 * (spec §7.3) — there is no reason to write the same call twice.
 */
export function checkerFromSubmit(
  name: string,
  submit: (candidate: string) => Promise<SubmitResult>,
): GoalChecker {
  return {
    name,
    async verify(ctx) {
      // The result under judgment. For a CTF platform this is the flag.
      const candidate = ctx.result || ctx.candidate || "";
      if (!candidate) {
        return {
          passed: false,
          reason: "没有提交结果可供验证。",
        };
      }
      const result = await submit(candidate);
      const correct = result.correct === true;
      const completed = result.completed ?? correct;
      const passed = correct && completed;
      return {
        passed,
        ...(correct && !passed ? { accepted: true } : {}),
        reason: result.message ?? (correct ? "提交被平台接受。" : "提交被平台拒绝。"),
        ...(correct ? { factContent: `已提交并被接受: ${candidate}` } : {}),
      };
    },
  };
}
