import type { Repositories } from "../repositories/interfaces.ts";
import { GraphService } from "../graph/graph-service.ts";
import { assembleContext } from "../context/context.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { createSubagentSession, runPrompt } from "../agent/pi-runtime.ts";
import { parseSubmission } from "../agent/parse-submission.ts";
import { buildDiscoveryPrompt } from "../agent/prompts.ts";
import { ProgressLog } from "../agent/progress-log.ts";
import { createProgressTool } from "../agent/progress-tool.ts";
import { createSubmitResultTool } from "../checker/submit-result-tool.ts";
import { newId } from "../ids.ts";
import type {
  Asset,
  AssetKind,
  Fact,
  Goal,
  Possibility,
  PossibilityWithSources,
  ThinkingLevel,
} from "../types.ts";
import { ConcurrencyLimiter, type ConcurrencyConfig } from "./concurrency.ts";
import { WorkspaceManager } from "./workspace.ts";

/**
 * Orchestrator — the main agent loop (spec §2, §4.1).
 *
 * The main agent is the scheduler *and* the single writer to the Fact graph.
 * Its loop is:
 *
 *   1. read the Task's graph, active exploration lines, and goals
 *   2. decide which line to push, declare a Possibility
 *   3. dispatch a Subagent, building its prompt from scope + delta
 *   4. validate the Subagent's candidate Facts, then commit them
 *   5. judge goals with a checker, seal the ones that pass
 *
 * Subagents never write to the graph. Their candidates are validated here and
 * only land if they pass.
 */

export interface OrchestratorOptions {
  graph: GraphService;
  repos: Repositories;
  checker: CheckerService;
  workspaces: WorkspaceManager;
  concurrency?: ConcurrencyConfig;
  /** Model used by exploring Subagents. */
  agentModel?: string;
  /** Thinking level for exploring Subagents. */
  thinkingLevel?: ThinkingLevel;
  /** Provider name used for the provider-level concurrency limit. */
  provider?: string;
  /** Per-Subagent timeout. */
  timeoutMs?: number;
  /** Called for logging. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface DispatchOptions {
  taskId: string;
  possibility: PossibilityWithSources;
  /** Agent identifier. Defaults to a generated one. */
  agentKey?: string;
  /** Optional model override for this dispatch (e.g. from project settings). */
  agentModel?: string;
  /** Optional thinking level override for this dispatch. */
  thinkingLevel?: ThinkingLevel;
}

export interface DispatchResult {
  agentKey: string;
  possibilityId: string;
  /** Facts that landed in the graph. */
  committed: Fact[];
  /** Facts that were rejected during validation. */
  rejected: Array<{ content: string; reason: string }>;
  /** Possibilities declared by the Subagent. */
  newPossibilities: Possibility[];
  /** Whether the agent believed a Goal was achieved. */
  claimedGoalIds: string[];
  timedOut: boolean;
  error?: string;
}

export class Orchestrator {
  private readonly limiter: ConcurrencyLimiter;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  private options: OrchestratorOptions;

  constructor(options: OrchestratorOptions) {
    this.options = { ...options };
    this.limiter = new ConcurrencyLimiter(options.concurrency);
    this.log =
      options.log ??
      ((level, message) => {
        const prefix = level === "error" ? "✖" : level === "warn" ? "▲" : "•";
        console.error(`${prefix} ${message}`);
      });
  }

  get concurrency(): ConcurrencyLimiter {
    return this.limiter;
  }

  /** Update mutable runtime options (models, provider, timeout, concurrency). */
  updateOptions(
    patch: Partial<
      Pick<OrchestratorOptions, "agentModel" | "thinkingLevel" | "provider" | "timeoutMs">
    > & { concurrency?: Partial<ConcurrencyConfig> },
  ): void {
    const { concurrency, ...rest } = patch;
    this.options = { ...this.options, ...rest };
    if (concurrency) {
      this.limiter.updateConfig(concurrency);
    }
  }

  // -------------------------------------------------------------------------
  // Reading the graph
  // -------------------------------------------------------------------------

  /** Everything the main agent needs to decide what to do next. */
  readTaskState(taskId: string) {
    const graph = this.options.graph;
    const task = graph.getTask(taskId);
    if (!task) throw new Error(`task ${taskId} does not exist`);
    const goals = graph.listGoals(taskId);
    const facts = graph.listFacts(taskId);
    const possibilities = graph.listPossibilities(taskId);
    const refs = graph.listRefs(taskId);
    const branches = graph.listBranches(taskId);
    return { task, goals, facts, possibilities, refs, branches };
  }

  /** Goals that are still open. */
  openGoals(taskId: string): Goal[] {
    return this.options.graph.listGoals(taskId).filter((goal) => !goal.satisfied);
  }

  /**
   * How an agent can reach its Goals' checkers, and how it can obtain the
   * target it needs.
   *
   * This is what makes a platform-driven workflow usable: on a platform whose
   * target address only exists once a container is started, the agent has to
   * be told which command starts it — otherwise it has no address to attack.
   *
   * The hints are per-Task because the commands are Task-scoped (they need
   * the Task's `externalId`).
   */
  private checkerHints(taskId: string): string | undefined {
    const hints: string[] = [];

    // The `submit_result` tool is the primary path — the checker re-tests
    // the result rather than judging the agent's word for it.
    hints.push("调用 `submit_result` 工具提交结果，checker 会独立复测并返回判定。");

    // Platform commands, when the Task came from a platform.
    const task = this.options.graph.getTask(taskId);
    if (task?.externalId) {
      hints.push(
        "",
        "本任务来自外部平台，入口地址可能需要先启动容器才能获得：",
        `- 启动容器: suisei tsec start ${task.id}`,
        `- 关闭容器: suisei tsec close ${task.id}  （做完务必关闭，平台同时最多开 3 个）`,
        "",
        "启动后入口地址会写入任务的资产与事实，你可以在下一轮读到。",
      );
    }

    return hints.join("\n");
  }

  // -------------------------------------------------------------------------
  // Dispatching
  // -------------------------------------------------------------------------

  /**
   * Dispatch a Subagent onto a Possibility.
   *
   * The Subagent explores and produces *candidates*; nothing it produces
   * touches the graph until it has been validated here.
   */
  async dispatch(options: DispatchOptions): Promise<DispatchResult> {
    const { graph, repos, workspaces, checker } = this.options;
    const agentKey = options.agentKey ?? newId("agent");
    const possibility = options.possibility;
    const provider = this.options.provider ?? "default";

    const result: DispatchResult = {
      agentKey,
      possibilityId: possibility.id,
      committed: [],
      rejected: [],
      newPossibilities: [],
      claimedGoalIds: [],
      timedOut: false,
    };

    // Claim the Possibility. Losing the race means another dispatcher won.
    if (!graph.claimPossibility(possibility.id, agentKey)) {
      this.log("warn", `possibility ${possibility.id} was claimed elsewhere`);
      result.error = "already claimed";
      return result;
    }

    await this.limiter.acquire(possibility.taskId, provider);

    let handle: Awaited<ReturnType<typeof createSubagentSession>> | undefined;
    try {
      const workspace = workspaces.ensure(possibility.taskId);
      // The progress log lives at the Task root, beside `workspace/`
      // and `artifacts/` (spec §3.4).
      const progressDir = workspaces.taskRoot(possibility.taskId);
      const progress = new ProgressLog(progressDir);

      // Build the prompt: scope + delta + directive.
      const context = assembleContext({
        repos,
        taskId: possibility.taskId,
        possibility,
        agentKey,
      });
      const goals = this.openGoals(possibility.taskId);
      const assets = this.taskAssets(possibility.taskId);
      const prompt = buildDiscoveryPrompt({
        possibility,
        context,
        goals,
        assets,
        workspace,
        progressLogPath: progress.path,
        checkerHints: this.checkerHints(possibility.taskId),
      });

      // Verdicts the Subagent collected through `submit_result`. The tool
      // itself writes nothing; the main agent commits them once the agent
      // has finished and its Facts are in the graph.
      const pendingJudgments: Array<{
        goalId: string;
        result: string;
        detail?: string;
        passed: boolean;
        reason: string;
      }> = [];

      const model = options.agentModel || this.options.agentModel;
      const thinkingLevel = options.thinkingLevel || this.options.thinkingLevel;
      handle = await createSubagentSession({
        cwd: workspace,
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        customTools: [
          // The progress tool makes the "write progress in real time"
          // requirement mechanical rather than aspirational.
          createProgressTool({ dir: progressDir, agentKey }),
          // The result tool lets the Subagent ask for a verdict mid-run.
          createSubmitResultTool({
            checker,
            goals,
            onVerdict: (verdict) => {
              pendingJudgments.push(verdict);
            },
          }),
        ],
      });

      // Run with a timeout. On timeout the Possibility is released and
      // no Fact is written — a crashed Subagent leaves no half-finished
      // state in the graph (spec §4.1).
      const text = await this.withTimeout(
        runPrompt(handle, prompt),
        this.options.timeoutMs ?? 15 * 60 * 1000,
        handle,
        result,
      );

      // Record what the agent has seen, so the next delta is correct.
      graph.markSeen(agentKey, context.seenFactIds);

      if (result.timedOut) {
        graph.releasePossibility(possibility.id);
        this.log("warn", `agent ${agentKey} timed out`);
        return result;
      }

      await this.commitCandidates(result, possibility, text);

      // Commit the verdicts the Subagent collected through `submit_result`.
      // This happens after the candidate Facts are in the graph, so the
      // judgment's supporting evidence exists when the checker — and the
      // audit trail — refers to it.
      const judged = new Set(pendingJudgments.map((v) => v.goalId));
      await this.commitPendingJudgments(result, pendingJudgments, possibility);

      // The fallback: a Subagent that produced a result but never called
      // `submit_result`. Goals already covered by a tool verdict are
      // skipped, so nothing is judged twice.
      await this.judgeOpenGoals(result, goals, possibility, judged);

      // Conclude the dispatched Possibility with the Fact it produced.
      //
      // When a Goal was sealed, the checker already consumed this
      // Possibility as the sealing edge — conclusion is terminal, so it
      // cannot also point at the produced Fact. Otherwise the Fact becomes
      // this Possibility's result.
      const stored = graph.getPossibility(possibility.id);
      const sealed = stored?.toGoalId !== null && stored?.toGoalId !== undefined;
      if (!sealed && result.committed.length > 0 && !stored?.toFactId) {
        graph.concludePossibility({
          possibilityId: possibility.id,
          factId: result.committed[0]!.id,
        });
      }

      // A Possibility that produced no Fact is still open — the line was
      // explored but not resolved. Release the claim so another agent
      // can pick it up, and so the next round can retry it.
      const after = graph.getPossibility(possibility.id);
      if (after && !after.toFactId && !after.toGoalId) {
        graph.releasePossibility(possibility.id);
      }
      return result;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      this.log("error", `agent ${agentKey} failed: ${result.error}`);
      // Release the claim so another agent can pick the line up.
      graph.releasePossibility(possibility.id);
      return result;
    } finally {
      handle?.dispose();
      this.limiter.release(possibility.taskId, provider);
    }
  }

  /**
   * Validate and commit the Subagent's candidates.
   *
   * The whole batch is discarded if any entry is invalid — "宁可少一条，
   * 不可脏一条" (spec §4.3).
   */
  /**
   * Commit the verdicts the Subagent collected through `submit_result`.
   *
   * The tool itself wrote nothing — this is where the main agent (the single
   * writer) records the judgment as a Fact and seals the Goal.
   *
   * A verdict that already passed is not re-judged: the checker ran once in
   * the tool, and running it again could re-submit a flag or re-run a
   * re-test. The recorded reason is the checker's, so the audit trail stays
   * truthful.
   */
  private async commitPendingJudgments(
    result: DispatchResult,
    pending: Array<{
      goalId: string;
      result: string;
      detail?: string;
      passed: boolean;
      reason: string;
    }>,
    possibility: Possibility,
  ): Promise<void> {
    const { graph, checker } = this.options;
    const taskId = possibility.taskId;

    for (const verdict of pending) {
      const goal = graph.getGoal(verdict.goalId);
      if (!goal || goal.satisfied) continue;

      // Record the verdict the checker already gave. The checker does not
      // run again — a CTF submission or a re-test is not free, and a
      // platform may rate-limit repeated submits.
      const outcome = await checker.commitVerdict({
        taskId,
        goalId: goal.id,
        passed: verdict.passed,
        reason: verdict.reason,
        possibilityId: possibility.id,
        checkedBy: result.agentKey,
      });

      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      } else {
        this.log("info", `goal ${goal.id} 判定未通过: ${outcome.reason}`);
      }
    }
  }

  private async commitCandidates(
    result: DispatchResult,
    possibility: Possibility,
    text: string,
  ): Promise<void> {
    const { graph, repos } = this.options;
    const submission = parseSubmission(text);
    if (!submission) {
      this.log("warn", `agent ${result.agentKey} returned no parseable submission`);
      return;
    }

    const taskId = possibility.taskId;
    const task = graph.getTask(taskId);
    if (!task) return;

    // --- Validate the facts -------------------------------------------------
    const validatedFacts: Array<{
      content: string;
      path: string;
      assetId: string | null;
    }> = [];
    const rejections: Array<{ content: string; reason: string }> = [];

    for (const candidate of submission.facts) {
      if (!candidate.content.trim()) {
        rejections.push({ content: candidate.content, reason: "内容为空" });
        continue;
      }
      if (!candidate.path.trim()) {
        rejections.push({ content: candidate.content, reason: "缺少 path" });
        continue;
      }
      let assetId: string | null = null;
      if (candidate.asset) {
        // An agent that discovers a new host should not have its
        // finding discarded for naming a target nobody registered
        // yet. Resolve what we can, and register the rest.
        const resolved = this.resolveAsset(task.projectId, candidate.asset);
        assetId = resolved.id;
      }
      validatedFacts.push({
        content: candidate.content.trim(),
        path: candidate.path.trim(),
        assetId,
      });
    }

    // --- Validate the possibilities -----------------------------------------
    const validatedPossibilities: Array<{
      from: string[];
      description: string;
      path: string;
    }> = [];

    for (const candidate of submission.possibilities) {
      if (!candidate.description.trim()) {
        rejections.push({ content: candidate.description, reason: "描述为空" });
        continue;
      }
      // Agents refer to Facts by the short prefix shown in their prompt,
      // so resolve prefixes rather than requiring full 64-char ids.
      let from: string[];
      try {
        from = graph.resolveFactIds(taskId, candidate.from);
      } catch (error) {
        rejections.push({
          content: candidate.description,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (from.length === 0) {
        rejections.push({
          content: candidate.description,
          reason: "from 未引用任何存在的 fact",
        });
        continue;
      }
      validatedPossibilities.push({
        from,
        description: candidate.description.trim(),
        path: candidate.path?.trim() ?? "",
      });
    }

    if (rejections.length > 0) {
      result.rejected = rejections;
      this.log(
        "warn",
        `agent ${result.agentKey}: 丢弃 ${rejections.length} 条非法候选 (${rejections
          .map((r) => r.reason)
          .join("; ")})`,
      );
    }

    // --- Commit --------------------------------------------------------------
    // Facts are written first so that a Possibility can reference them.
    const writtenFacts: Fact[] = [];
    for (const candidate of validatedFacts) {
      const fact = graph.addFact({
        taskId,
        content: candidate.content,
        path: candidate.path,
        assetId: candidate.assetId,
        origin: "agent",
        discoveredBy: result.agentKey,
      });
      // `undefined` means an identical Fact already exists — content
      // addressing deduped it. That is a success, not a failure.
      if (fact) {
        writtenFacts.push(fact);
      } else {
        const existing = repos.facts
          .listByTask(taskId)
          .find((f) => f.content === candidate.content);
        if (existing) writtenFacts.push(existing);
      }
    }

    result.committed = writtenFacts;

    // --- Declare the new Possibilities --------------------------------------
    for (const candidate of validatedPossibilities) {
      try {
        const declared = graph.declarePossibility({
          taskId,
          description: candidate.description,
          from: candidate.from,
          path: candidate.path,
          creator: result.agentKey,
        });
        result.newPossibilities.push(declared);
      } catch (error) {
        this.log(
          "warn",
          `failed to declare possibility "${candidate.description}": ${String(error)}`,
        );
      }
    }

    // --- Judge the goals -----------------------------------------------------
    // Handled after the candidate Facts are in the graph, by
    // `commitPendingJudgments` (tool verdicts) and `judgeOpenGoals`
    // (the fallback for a Subagent that forgot to submit).
  }

  /**
   * The fallback judgment, for a Subagent that produced a result but never
   * called `submit_result`.
   *
   * Only Goals that no tool verdict already covered are judged here — a
   * Goal judged twice could re-submit a flag or re-run a re-test.
   */
  private async judgeOpenGoals(
    result: DispatchResult,
    goals: Goal[],
    possibility: Possibility,
    alreadyJudged: Set<string>,
  ): Promise<void> {
    const { checker } = this.options;
    const taskId = possibility.taskId;

    // The candidate the Subagent produced, if any.
    const candidateAnswer = this.extractCandidate(result.committed);
    if (!candidateAnswer) return;

    for (const goal of goals) {
      if (goal.satisfied) continue;
      if (alreadyJudged.has(goal.id)) continue;
      // A manual Goal has no automated referee — an external marker seals it.
      if (goal.checkerKind === "manual") continue;

      const outcome = await checker.check({
        taskId,
        goalId: goal.id,
        result: candidateAnswer,
        possibilityId: possibility.id,
        checkedBy: result.agentKey,
      });
      if (outcome.passed) {
        this.log("info", `goal ${goal.id} 已封口: ${outcome.reason}`);
        result.claimedGoalIds.push(goal.id);
      }
    }
  }

  /**
   * Pull a candidate answer out of the produced Facts.
   *
   * Flags are conventionally wrapped in `flag{...}`; prefer such a Fact.
   */
  private extractCandidate(facts: Fact[]): string | null {
    for (const fact of facts) {
      const match = /flag\{[^}]+\}/i.exec(fact.content);
      if (match) return match[0];
    }
    return facts.length > 0 ? facts[facts.length - 1]!.content : null;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve an asset reference from an agent's Fact.
   *
   * Agents name assets by id or by name. A name that matches nothing is
   * *registered* rather than rejected: discovering a host is exactly the
   * kind of thing an exploration agent should be able to report, and
   * dropping the Fact because the target was not yet in the table would
   * throw away the finding.
   *
   * The kind is inferred from the name when possible, so `10.0.0.5` becomes
   * a `host` and `example.com` a `domain`.
   */
  private resolveAsset(projectId: string, reference: string): Asset {
    const { graph } = this.options;
    const assets = graph.listAssets(projectId);

    // By id.
    const byId = assets.find((asset) => asset.id === reference);
    if (byId) return byId;

    // By name.
    const byName = assets.find((asset) => asset.name === reference);
    if (byName) return byName;

    // New asset — register it.
    return graph.createAsset({
      projectId,
      kind: inferAssetKind(reference),
      name: reference,
      state: "unknown",
    });
  }

  private taskAssets(taskId: string): Asset[] {
    const task = this.options.graph.getTask(taskId);
    if (!task) return [];
    return this.options.graph.listAssets(task.projectId);
  }

  /** Run a promise with a timeout; abort the session when it expires. */
  private async withTimeout(
    promise: Promise<string>,
    timeoutMs: number,
    handle: { abort(): Promise<void> },
    result: DispatchResult,
  ): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        result.timedOut = true;
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } catch (error) {
      if (result.timedOut) {
        await handle.abort().catch(() => undefined);
        return "";
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/**
 * Infer an Asset's kind from its name.
 *
 * A heuristic, but a useful one: it lets the UI group assets sensibly
 * without the agent having to declare a kind.
 */
export function inferAssetKind(name: string): AssetKind {
  if (/^https?:\/\//i.test(name)) return "url";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return "host";
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(name)) {
    return "domain";
  }
  if (name.includes(":")) return "service";
  return "host";
}
