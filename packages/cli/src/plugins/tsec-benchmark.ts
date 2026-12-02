import {
  type CheckContext,
  type CheckResult,
  type FactSpec,
  type GoalChecker,
  type InputPlugin,
  type OutputPlugin,
  type PlatformContainerPlugin,
  type PlatformContainerStatus,
  type PlatformProvider,
  type PluginRegistry,
  type SubmitResult,
  type Task,
  type TaskSpec,
  inferTaskCategory,
} from "@suisei/core";

/**
 * TSec Benchmark Platform plugin.
 *
 * Implements the `CHALLENGES_API.md` contract:
 *
 *   GET  /openapi/v1/challenges          list challenges + progress
 *   POST /openapi/v1/challenges/start    start the target container
 *   GET  /openapi/v1/challenges/hint     get a hint (costs points)
 *   POST /openapi/v1/challenges/submit   submit a flag
 *   POST /openapi/v1/challenges/close    release the container
 *
 * Platform-specific facts that shape the design:
 *
 *  - **Authentication is a `BENCHMARK_TOKEN` header**, not a bearer token.
 *  - **`container_addr` is only populated when `container_status` is
 *    `available`.** A challenge that has never been started has no address,
 *    so the Task cannot know its target until `start` is called.
 *  - **A challenge may hold several flags** (`flag_count`). Each is
 *    submitted separately, and the Goal is only satisfied when all are
 *    correct.
 *  - **Only 3 challenges may be running at once.** Starting a 4th returns
 *    `invalid_state`.
 *  - **Errors have two shapes**: the business error `{code, message, detail}`
 *    and FastAPI's 422 `{detail: [{loc, msg, type}]}`. Both have a `detail`
 *    key, so the reader has to know which one it got.
 *  - **The API is idempotent** where it says so: `start` on a running
 *    challenge returns the existing address, `close` on a stopped one
 *    returns `closed: true`.
 */

export interface TsecBenchmarkOptions {
  /** Base URL of the platform, e.g. https://benchmark.example.com */
  baseUrl: string;
  /** The BENCHMARK_TOKEN issued when the run task was created. */
  token: string;
  /** Injected fetch, so tests do not hit the network. */
  fetch?: typeof globalThis.fetch;
}

/** Container lifecycle states reported by the platform. */
export type ContainerStatus = "pending" | "available" | "stop_pending" | "stopped";

/** A challenge as the platform reports it. */
export interface TsecChallenge {
  unique_code: string;
  description: string | null;
  category?: string | null;
  difficulty: string;
  level: number;
  total_score: number;
  flag_count: number;
  correct_flag_count: number;
  is_completed: boolean;
  container_status: ContainerStatus;
  container_addr: string[];
}

/** The platform's error codes (§4.2). */
export type TsecErrorCode =
  | "task_not_found"
  | "challenge_not_found"
  | "invalid_state"
  | "duplicate"
  | "resource_unavailable"
  | "internal_error";

/** A business error from the platform. */
export class TsecApiError extends Error {
  readonly code: TsecErrorCode | string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "TsecApiError";
    this.status = status;
    this.code = code;
  }

  /**
   * True when the error means "try again later" — the target range did not
   * respond, or the container slot is temporarily busy.
   */
  get retryable(): boolean {
    return this.code === "resource_unavailable";
  }
}

export class TsecBenchmarkPlugin implements InputPlugin, OutputPlugin, PlatformContainerPlugin {
  readonly name = "tsec-benchmark";
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: TsecBenchmarkOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  // -------------------------------------------------------------------------
  // Input side
  // -------------------------------------------------------------------------

  /**
   * Fetch every challenge in the run task.
   *
   * Completed challenges are included: the graph should record what was
   * already solved, not silently omit it. The Goal they carry is already
   * satisfied on the platform side, so its checker will confirm it.
   */
  async fetchTasks(): Promise<TaskSpec[]> {
    const challenges = await this.listChallenges();
    return challenges.map((challenge) => this.toTaskSpec(challenge));
  }

  /**
   * Resolve a challenge into its target assets and initial Facts.
   *
   * `container_addr` is empty unless the container is running, so a challenge
   * that has not been started yields no assets — the addresses appear once
   * `start` has run.
   */
  async discoverAssets(task: TaskSpec): Promise<{
    assets: TaskSpec["assets"];
    facts: FactSpec[];
  }> {
    const challenge = await this.getChallenge(task.externalId);
    const facts: FactSpec[] = [];

    if (challenge.description) {
      facts.push({
        content: challenge.description,
        path: `challenge/${challenge.unique_code}`,
        origin: "external",
      });
    }

    facts.push({
      content:
        `题目 ${challenge.unique_code}：难度 ${challenge.difficulty}，` +
        `关卡 ${challenge.level}，满分 ${challenge.total_score}，` +
        `共 ${challenge.flag_count} 个 flag`,
      path: `challenge/${challenge.unique_code}`,
      origin: "external",
    });

    if (challenge.container_status === "available" && challenge.container_addr.length > 0) {
      for (const addr of challenge.container_addr) {
        facts.push({
          content: `靶场容器已就绪，入口地址 ${addr}`,
          path: `recon/${challenge.unique_code}`,
          asset: addr,
          origin: "external",
        });
      }
    }

    return { assets: this.toAssets(challenge), facts };
  }

  // -------------------------------------------------------------------------
  // Output side
  // -------------------------------------------------------------------------

  /**
   * Submit a candidate flag for a Task.
   *
   * The Task's `externalId` is the platform's `unique_code`.
   */
  async submit(task: Task, candidate: string): Promise<SubmitResult> {
    const uniqueCode = task.externalId;
    if (!uniqueCode) {
      return {
        submitted: false,
        correct: false,
        message: "任务没有 externalId，无法提交到平台。",
      };
    }
    return this.submitFlag(uniqueCode, candidate);
  }

  /**
   * Submit a flag to the platform.
   *
   * The platform answers with the verdict plus the score, so the reason
   * carries the score — that is the "re-test" the checker needs.
   */
  async submitFlag(uniqueCode: string, flag: string): Promise<SubmitResult> {
    try {
      const result = await this.request<{
        correct: boolean;
        awarded: number;
        cumulative_score: number;
        correct_flag_count: number;
        total_flag_count: number;
        matched_flag_index: number | null;
      }>("/openapi/v1/challenges/submit", {
        method: "POST",
        body: JSON.stringify({ unique_code: uniqueCode, flag }),
      });

      const remaining = Math.max(0, result.total_flag_count - result.correct_flag_count);
      const completed =
        result.correct === true && (result.total_flag_count > 0 ? remaining === 0 : true);
      const progress = remaining > 0 ? `，还剩 ${remaining} 个 flag` : "，本题已全部通关";
      const slotLabel =
        result.correct &&
        typeof result.matched_flag_index === "number" &&
        Number.isInteger(result.matched_flag_index) &&
        result.matched_flag_index >= 0 &&
        result.total_flag_count > 1
          ? `第 ${result.matched_flag_index + 1} 个 `
          : "";

      return {
        submitted: true,
        correct: result.correct,
        completed,
        correctFlagCount: result.correct_flag_count,
        totalFlagCount: result.total_flag_count,
        matchedFlagIndex: result.matched_flag_index ?? null,
        message: result.correct
          ? `${slotLabel}flag 正确，获得 ${result.awarded} 分，累计 ${result.cumulative_score} 分${progress}`
          : `flag 错误${progress}`,
      };
    } catch (error) {
      if (error instanceof TsecApiError) {
        // `duplicate` means this flag was already accepted — the challenge
        // is further along than the agent thinks, but the flag is not wrong.
        // Query challenge progress when possible so multi-flag challenges are
        // not falsely marked completed from a duplicate single-flag submit.
        if (error.code === "duplicate") {
          try {
            const challenge = await this.getChallenge(uniqueCode);
            const remaining = Math.max(0, challenge.flag_count - challenge.correct_flag_count);
            const completed =
              challenge.is_completed || (challenge.flag_count > 0 && remaining === 0);
            const progress = completed
              ? "，本题已全部通关"
              : `，当前已解 ${challenge.correct_flag_count}/${challenge.flag_count}，还剩 ${remaining} 个 flag`;
            return {
              submitted: true,
              correct: true,
              completed,
              correctFlagCount: challenge.correct_flag_count,
              totalFlagCount: challenge.flag_count,
              message: `该 flag 已提交过，幂等保护触发${progress}。`,
            };
          } catch {
            return {
              submitted: true,
              correct: true,
              message: "该 flag 已提交过，幂等保护触发。",
            };
          }
        }
        // Any other error means the platform never judged this flag. A
        // validation failure, a missing challenge, a server error — reporting
        // `submitted: true` here would tell the checker the flag was
        // evaluated, which is exactly the false signal the checker must not
        // get.
        return {
          submitted: false,
          correct: false,
          message: error.message,
        };
      }
      return {
        submitted: false,
        correct: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Container lifecycle
  // -------------------------------------------------------------------------

  /**
   * Start the target container and return its addresses.
   *
   * Idempotent: starting an already-running challenge returns the existing
   * address rather than failing.
   */
  async start(uniqueCode: string): Promise<string[]> {
    const result = await this.request<{ unique_code: string; container_addr: string[] }>(
      `/openapi/v1/challenges/start?unique_code=${encodeURIComponent(uniqueCode)}`,
      { method: "POST" },
    );
    return result.container_addr;
  }

  /**
   * Close the container and release its slot.
   *
   * Idempotent: closing a stopped challenge is not an error.
   */
  async close(uniqueCode: string): Promise<boolean> {
    const result = await this.request<{ unique_code: string; closed: boolean }>(
      `/openapi/v1/challenges/close?unique_code=${encodeURIComponent(uniqueCode)}`,
      { method: "POST" },
    );
    return result.closed;
  }

  /**
   * Get a hint for a challenge.
   *
   * Hints cost points, so this is deliberately not exposed to agents
   * automatically — it is a human decision.
   */
  async hint(uniqueCode: string): Promise<string | null> {
    const result = await this.request<{ unique_code: string; hint: string | null }>(
      `/openapi/v1/challenges/hint?unique_code=${encodeURIComponent(uniqueCode)}`,
    );
    return result.hint;
  }

  /** The platform's current view of a challenge. */
  async getChallenge(uniqueCode: string): Promise<TsecChallenge> {
    const challenges = await this.listChallenges();
    const found = challenges.find((challenge) => challenge.unique_code === uniqueCode);
    if (!found) {
      throw new TsecApiError(404, "challenge_not_found", `题目 ${uniqueCode} 不存在`);
    }
    return found;
  }

  /** All challenges in the run task. */
  async listChallenges(): Promise<TsecChallenge[]> {
    return this.request<TsecChallenge[]>("/openapi/v1/challenges");
  }

  async startContainer(externalId: string): Promise<{ addresses: string[]; status?: string }> {
    const addresses = await this.start(externalId);
    return {
      addresses,
      status: addresses.length > 0 ? "available" : "pending",
    };
  }

  async closeContainer(externalId: string): Promise<{ closed: boolean }> {
    const closed = await this.close(externalId);
    return { closed };
  }

  async getHint(externalId: string): Promise<string | null> {
    return this.hint(externalId);
  }

  async getChallengeStatus(externalId: string): Promise<PlatformContainerStatus> {
    const challenge = await this.getChallenge(externalId);
    return toContainerStatus(challenge);
  }

  async listChallengeStatuses(): Promise<PlatformContainerStatus[]> {
    const challenges = await this.listChallenges();
    return challenges.map(toContainerStatus);
  }

  // -------------------------------------------------------------------------
  // Checker
  // -------------------------------------------------------------------------

  /**
   * The checker for this platform.
   *
   * A platform whose submit API answers "correct / wrong" *is* the checker
   * (spec §7.3) — writing the same call twice is how they drift apart.
   */
  asChecker(): GoalChecker {
    // An arrow function, so `this` stays bound to the plugin.
    const submit = (uniqueCode: string, candidate: string) =>
      this.submitFlag(uniqueCode, candidate);
    return {
      name: "tsec-submit",
      verify: async (ctx: CheckContext): Promise<CheckResult> => {
        const uniqueCode = ctx.task.externalId;
        if (!uniqueCode) {
          return {
            passed: false,
            reason: "任务没有 externalId，无法提交到平台判定。",
          };
        }

        const candidate = (ctx.result || ctx.candidate || "").trim();
        if (!candidate) {
          return {
            passed: false,
            reason: "没有提交结果可供验证。",
          };
        }

        const result = await submit(uniqueCode, candidate);
        if (result.correct !== true) {
          return {
            passed: false,
            reason: result.message ?? "平台拒绝。",
          };
        }

        const slotPrefix =
          typeof result.matchedFlagIndex === "number" &&
          Number.isInteger(result.matchedFlagIndex) &&
          result.matchedFlagIndex >= 0 &&
          (result.totalFlagCount ?? 0) > 1
            ? `第 ${result.matchedFlagIndex + 1} 个 `
            : "";
        const cleanDetail = ctx.detail?.trim().replace(/\s+/g, " ") ?? "";
        const sourceNote = cleanDetail
          ? `（来源: ${cleanDetail.length > 120 ? `${cleanDetail.slice(0, 117)}...` : cleanDetail}）`
          : "";

        // A multi-flag challenge is only satisfied when every required flag
        // has been accepted (`completed === true`), never on the first partial
        // flag.
        if (result.completed === false) {
          return {
            passed: false,
            accepted: true,
            reason: result.message ?? "该 flag 已被平台接受，但仍有未提交的 flag。",
            factContent: `平台接受提交的 ${slotPrefix}flag: ${candidate}${sourceNote}`,
          };
        }

        // `duplicate` without a successful `/challenges` status lookup cannot
        // confirm whether remaining flags exist — fail closed on Goal sealing.
        if (result.completed === undefined) {
          return {
            passed: false,
            accepted: true,
            reason: `${result.message ?? "该 flag 已提交过。"} 无法从平台确认剩余 flag 数量，暂不判定 Goal 完成。`,
            factContent: `平台已接收过该 ${slotPrefix}flag: ${candidate}${sourceNote}`,
          };
        }

        return {
          passed: true,
          reason: result.message ?? "平台接受。",
          factContent: `平台接受提交的 ${slotPrefix}flag: ${candidate}${sourceNote}`,
        };
      },
    };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Map a challenge onto Suisei's TaskSpec.
   *
   * One Goal per challenge rather than one per flag: the platform judges a
   * single submitted flag at a time, and the challenge is only complete when
   * every flag is accepted.
   */
  private toTaskSpec(challenge: TsecChallenge): TaskSpec {
    const inferredCategory = inferTaskCategory({
      ...(challenge.category ? { meta: { category: challenge.category } } : {}),
      origin: challenge.description ?? undefined,
    });
    return {
      externalId: challenge.unique_code,
      title: challenge.unique_code,
      origin:
        challenge.description ??
        `题目 ${challenge.unique_code} (${challenge.difficulty}, 关卡 ${challenge.level})`,
      goals: [
        {
          description:
            challenge.flag_count > 1
              ? `取得 ${challenge.unique_code} 的全部 ${challenge.flag_count} 个 flag`
              : `取得 ${challenge.unique_code} 的 flag`,
          checkerKind: "programmatic",
          checkerName: "tsec-submit",
          criteria:
            challenge.flag_count > 1
              ? `平台接受全部 ${challenge.flag_count} 个 flag`
              : "平台接受提交的 flag",
        },
      ],
      assets: this.toAssets(challenge),
      meta: {
        requiresContainer: true,
        ...(inferredCategory ? { category: inferredCategory } : {}),
        difficulty: challenge.difficulty,
        level: challenge.level,
        score: challenge.total_score,
        flagCount: challenge.flag_count,
      },
    };
  }

  /**
   * The challenge's target addresses.
   *
   * Only populated while the container is running — the platform clears the
   * array in every other state.
   */
  private toAssets(challenge: TsecChallenge): TaskSpec["assets"] {
    if (challenge.container_status !== "available") return [];
    return challenge.container_addr.map((address) => ({
      kind: "host" as const,
      name: address,
      meta: {
        unique_code: challenge.unique_code,
        container_status: challenge.container_status,
      },
    }));
  }

  /**
   * One place for the token header, bounded request timeout, the URL, and error decoding.
   */
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const isContainerLifecycle =
      path.startsWith("/openapi/v1/challenges/start") ||
      path.startsWith("/openapi/v1/challenges/close");
    const timeoutMs = isContainerLifecycle ? 90_000 : 30_000;
    const signal =
      init.signal ??
      (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(timeoutMs)
        : undefined);

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        ...(signal ? { signal } : {}),
        headers: {
          "Content-Type": "application/json",
          // The platform authenticates with a dedicated header, not a bearer
          // token (§1).
          BENCHMARK_TOKEN: this.token,
          ...normalizeHeaders(init.headers),
        },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new TsecApiError(
          504,
          "resource_unavailable",
          `TSec 平台请求超时 (${Math.round(timeoutMs / 1000)}s): ${path}`,
        );
      }
      throw error;
    }

    if (!response.ok) {
      throw await this.decodeError(response);
    }
    return (await response.json()) as T;
  }

  /**
   * Decode the platform's two error shapes (§4.3).
   *
   * Business errors are `{code, message, detail}`. FastAPI's 422 validation
   * errors are `{detail: [{loc, msg, type}]}` — a different `detail` shape, so
   * they have to be told apart.
   */
  private async decodeError(response: Response): Promise<TsecApiError> {
    const status = response.status;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (body && typeof body === "object") {
      const obj = body as Record<string, unknown>;

      // Business error: has a string `code`.
      if (typeof obj["code"] === "string") {
        return new TsecApiError(
          status,
          obj["code"],
          typeof obj["message"] === "string" ? obj["message"] : `平台返回 ${status}`,
        );
      }

      // FastAPI 422: `detail` is an array of validation problems.
      if (Array.isArray(obj["detail"])) {
        const messages = obj["detail"]
          .map((entry) => {
            if (entry && typeof entry === "object") {
              const item = entry as Record<string, unknown>;
              const loc = Array.isArray(item["loc"]) ? item["loc"].join(".") : "";
              const msg = typeof item["msg"] === "string" ? item["msg"] : "invalid";
              return loc ? `${loc}: ${msg}` : msg;
            }
            return String(entry);
          })
          .join("; ");
        return new TsecApiError(status, "validation_error", messages || "参数校验失败");
      }
    }

    return new TsecApiError(status, "internal_error", `平台返回 ${status}`);
  }
}

function toContainerStatus(challenge: TsecChallenge): PlatformContainerStatus {
  return {
    externalId: challenge.unique_code,
    containerStatus: challenge.container_status,
    addresses: challenge.container_addr,
    flagCount: challenge.flag_count,
    correctFlagCount: challenge.correct_flag_count,
    isCompleted: challenge.is_completed,
  };
}

/**
 * Normalize request headers to a plain object.
 *
 * `RequestInit["headers"]` may be a record, an array of pairs, or a `Headers`
 * instance; spreading an array into an object would produce index keys
 * instead of header names.
 */
function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers) as Record<string, string>;
  }
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * Register the platform's plugins.
 */
export function registerTsecBenchmark(
  registry: PluginRegistry,
  options: TsecBenchmarkOptions,
): TsecBenchmarkPlugin {
  const plugin = new TsecBenchmarkPlugin(options);
  registry.inputs.set(plugin.name, plugin);
  registry.outputs.set(plugin.name, plugin);
  registry.checkers.set("tsec-submit", plugin.asChecker());
  return plugin;
}

export const tsecBenchmarkProvider: PlatformProvider = {
  kind: "tsec-benchmark",
  label: "TSec Benchmark",
  description: "支持题目同步、靶场容器启停、获取提示及多 Flag 自动提交校验。",
  checkerName: "tsec-submit",
  supportsContainer: true,
  supportsHint: true,
  supportsTeamId: false,
  createPlugin: (config) =>
    new TsecBenchmarkPlugin({
      baseUrl: config.baseUrl,
      token: config.token,
    }),
};
