import { describe, expect, it } from "vitest";
import {
  TsecApiError,
  TsecBenchmarkPlugin,
  type TsecChallenge,
} from "../plugins/tsec-benchmark.ts";

/**
 * TSec Benchmark platform plugin.
 *
 * The rule: **inject the fetch, never hit the network.** A hand-written
 * fetch stand-in covers everything the plugin does.
 */

/** Build a JSON response. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The platform's business error shape (§4.1). */
function businessError(code: string, message: string, status = 400): Response {
  return jsonResponse({ code, message, detail: {} }, status);
}

const CHALLENGES: TsecChallenge[] = [
  {
    unique_code: "web_sql_injection_01",
    description: "通过 SQL 注入获取管理员凭证并读取 flag",
    difficulty: "easy",
    level: 1,
    total_score: 100,
    flag_count: 2,
    correct_flag_count: 1,
    is_completed: false,
    container_status: "available",
    container_addr: ["10.0.1.5:8080"],
  },
  {
    unique_code: "crypto_rsa_02",
    description: null,
    difficulty: "hard",
    level: 3,
    total_score: 200,
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    container_status: "stopped",
    container_addr: [],
  },
];

function makePlugin(fetchImpl: typeof globalThis.fetch): TsecBenchmarkPlugin {
  return new TsecBenchmarkPlugin({
    baseUrl: "https://benchmark.example.com",
    token: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    fetch: fetchImpl,
  });
}

/** A fetch that dispatches on URL. */
function routedFetch(routes: Record<string, () => Response>): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [pattern, handler] of Object.entries(routes)) {
      if (url.includes(pattern)) return handler();
    }
    return businessError("task_not_found", "not found", 404);
  }) as typeof globalThis.fetch;
}

describe("tsec benchmark plugin", () => {
  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  it("sends the token in a BENCHMARK_TOKEN header", async () => {
    let seen: Record<string, string> = {};
    const plugin = makePlugin((async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = (init?.headers ?? {}) as Record<string, string>;
      return jsonResponse(CHALLENGES);
    }) as typeof globalThis.fetch);

    await plugin.fetchTasks();
    expect(seen["BENCHMARK_TOKEN"]).toBe("a1b2c3d4-e5f6-7890-abcd-ef1234567890");
    // Not a bearer token — the platform uses a dedicated header.
    expect(seen["Authorization"]).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Mapping
  // -------------------------------------------------------------------------

  it("maps challenges into TaskSpecs", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));

    const specs = await plugin.fetchTasks();
    expect(specs).toHaveLength(2);
    expect(specs[0]?.externalId).toBe("web_sql_injection_01");
    expect(specs[0]?.origin).toContain("SQL 注入");
    expect(specs[0]?.goals[0]?.checkerKind).toBe("programmatic");
    expect(specs[0]?.goals[0]?.checkerName).toBe("tsec-submit");
    expect(specs[0]?.meta?.flagCount).toBe(2);
    expect(specs[1]?.meta?.flagCount).toBe(1);
  });

  it("describes a multi-flag challenge as needing all its flags", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const specs = await plugin.fetchTasks();
    expect(specs[0]?.goals[0]?.description).toContain("2 个 flag");
  });

  it("falls back to a synthetic origin when the description is null", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const specs = await plugin.fetchTasks();
    expect(specs[1]?.origin).toContain("crypto_rsa_02");
    expect(specs[1]?.origin).toContain("hard");
  });

  it("only yields assets for a running container", async () => {
    // container_addr is only populated when the container is available.
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const specs = await plugin.fetchTasks();

    expect(specs[0]?.assets).toHaveLength(1);
    expect(specs[0]?.assets[0]?.name).toBe("10.0.1.5:8080");
    // The stopped challenge has no address, so no asset.
    expect(specs[1]?.assets).toHaveLength(0);
  });

  it("records the challenge metadata as Facts", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const specs = await plugin.fetchTasks();
    const discovered = await plugin.discoverAssets(specs[0]!);

    const paths = discovered.facts.map((fact) => fact.path);
    expect(paths).toContain("challenge/web_sql_injection_01");
    // The container address is recorded once it is available.
    expect(discovered.facts.some((fact) => fact.content.includes("10.0.1.5:8080"))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Container lifecycle
  // -------------------------------------------------------------------------

  it("starts the container and returns its addresses", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/start": () =>
          jsonResponse({
            unique_code: "web_sql_injection_01",
            container_addr: ["10.0.1.5:8080"],
          }),
      }),
    );

    const addresses = await plugin.start("web_sql_injection_01");
    expect(addresses).toEqual(["10.0.1.5:8080"]);
  });

  it("passes unique_code as a query parameter", async () => {
    let seenUrl = "";
    const plugin = makePlugin((async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return jsonResponse({ unique_code: "x", container_addr: [] });
    }) as typeof globalThis.fetch);

    await plugin.start("web_sql_injection_01");
    expect(seenUrl).toContain("unique_code=web_sql_injection_01");
  });

  it("closes the container", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/close": () =>
          jsonResponse({ unique_code: "web_sql_injection_01", closed: true }),
      }),
    );
    expect(await plugin.close("web_sql_injection_01")).toBe(true);
  });

  it("reports the platform's error when the container slot limit is hit", async () => {
    // Starting a 4th challenge while 3 are running returns invalid_state.
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/start": () =>
          businessError("invalid_state", "活跃题目数已达上限", 409),
      }),
    );

    await expect(plugin.start("x")).rejects.toThrow(TsecApiError);
    await plugin.start("x").catch((error: unknown) => {
      expect(error).toBeInstanceOf(TsecApiError);
      expect((error as TsecApiError).code).toBe("invalid_state");
    });
  });

  it("marks resource_unavailable as retryable", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/start": () =>
          businessError("resource_unavailable", "靶场资源无响应", 503),
      }),
    );
    await plugin.start("x").catch((error: unknown) => {
      expect((error as TsecApiError).retryable).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Submission
  // -------------------------------------------------------------------------

  it("reports the platform's verdict and score", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () =>
          jsonResponse({
            correct: true,
            awarded: 50,
            cumulative_score: 80,
            correct_flag_count: 2,
            total_flag_count: 3,
            matched_flag_index: 1,
          }),
      }),
    );

    const result = await plugin.submitFlag("web_sql_injection_01", "flag{ok}");
    expect(result.submitted).toBe(true);
    expect(result.correct).toBe(true);
    // The reason carries the score, so the audit trail is informative.
    expect(result.message).toContain("50");
    expect(result.message).toContain("还剩 1 个 flag");
  });

  it("sends unique_code and flag in the request body", async () => {
    let body = "";
    const plugin = makePlugin((async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return jsonResponse({
        correct: true,
        awarded: 100,
        cumulative_score: 100,
        correct_flag_count: 1,
        total_flag_count: 1,
        matched_flag_index: 0,
      });
    }) as typeof globalThis.fetch);

    await plugin.submitFlag("web_sql_injection_01", "flag{ok}");
    expect(JSON.parse(body)).toEqual({
      unique_code: "web_sql_injection_01",
      flag: "flag{ok}",
    });
  });

  it("treats a duplicate flag as already accepted", async () => {
    // The platform's idempotency guard: the flag is not wrong, it was
    // already counted.
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () => businessError("duplicate", "该 flag 已提交过", 409),
      }),
    );

    const result = await plugin.submitFlag("x", "flag{ok}");
    expect(result.submitted).toBe(true);
    expect(result.correct).toBe(true);
    expect(result.message).toContain("已提交过");
  });

  it("does not throw when the platform fails", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () => businessError("internal_error", "系统内部错误", 500),
      }),
    );

    const result = await plugin.submitFlag("x", "flag{ok}");
    expect(result.submitted).toBe(false);
    expect(result.correct).toBe(false);
  });

  it("refuses to submit without an external id", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const result = await plugin.submit(
      {
        id: "t",
        projectId: "p",
        title: "t",
        status: "active",
        createdAt: "",
        externalId: null,
      },
      "flag{ok}",
    );
    expect(result.submitted).toBe(false);
    expect(result.message).toContain("externalId");
  });

  // -------------------------------------------------------------------------
  // Error decoding — the platform has two shapes
  // -------------------------------------------------------------------------

  it("decodes a business error", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/start": () =>
          businessError("challenge_not_found", "题目不存在", 404),
      }),
    );

    await plugin.start("x").catch((error: unknown) => {
      expect(error).toBeInstanceOf(TsecApiError);
      expect((error as TsecApiError).code).toBe("challenge_not_found");
      expect((error as TsecApiError).message).toBe("题目不存在");
    });
  });

  it("decodes a FastAPI 422 validation error", async () => {
    // §4.3: the framework's shape has `detail` as an array, not an object.
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () =>
          jsonResponse(
            {
              detail: [
                {
                  loc: ["body", "flag"],
                  msg: "String should have at least 1 character",
                  type: "string_too_short",
                },
              ],
            },
            422,
          ),
      }),
    );

    await plugin.submitFlag("x", "").then((result) => {
      expect(result.submitted).toBe(false);
      expect(result.message).toContain("flag");
    });
  });

  // -------------------------------------------------------------------------
  // Checker
  // -------------------------------------------------------------------------

  it("reuses the submit API as a checker", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () =>
          jsonResponse({
            correct: true,
            awarded: 100,
            cumulative_score: 100,
            correct_flag_count: 1,
            total_flag_count: 1,
            matched_flag_index: 0,
          }),
      }),
    );

    const checker = plugin.asChecker();
    expect(checker.name).toBe("tsec-submit");

    const result = await checker.verify({
      task: {
        id: "t",
        projectId: "p",
        title: "t",
        status: "active",
        createdAt: "",
        externalId: "web_sql_injection_01",
      },
      goal: {
        id: "g",
        taskId: "t",
        description: "拿到 flag",
        checkerKind: "programmatic",
        checkerName: "tsec-submit",
        criteria: "",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "flag{ok}",
      detail: null,
      candidate: "flag{ok}",
    });

    expect(result.passed).toBe(true);
    // The reason is mandatory — it becomes a Fact.
    expect(result.reason).toBeTruthy();
  });

  it("does not pass a check with no result", async () => {
    const plugin = makePlugin(async () => Promise.resolve(jsonResponse(CHALLENGES)));
    const checker = plugin.asChecker();

    const result = await checker.verify({
      task: {
        id: "t",
        projectId: "p",
        title: "t",
        status: "active",
        createdAt: "",
        externalId: "web_sql_injection_01",
      },
      goal: {
        id: "g",
        taskId: "t",
        description: "拿到 flag",
        checkerKind: "programmatic",
        checkerName: "tsec-submit",
        criteria: "",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "",
      detail: null,
      candidate: null,
    });
    expect(result.passed).toBe(false);
  });

  it("treats accepted partial flags on multi-flag challenges as accepted=true, passed=false", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () =>
          jsonResponse({
            correct: true,
            awarded: 270,
            cumulative_score: 270,
            correct_flag_count: 1,
            total_flag_count: 6,
            matched_flag_index: 0,
          }),
      }),
    );

    const taskSpec = {
      id: "t",
      projectId: "p",
      title: "b-02",
      status: "active" as const,
      createdAt: "",
      externalId: "b-02",
    };
    const submitRes = await plugin.submitFlag("b-02", "flag{part-1}");
    expect(submitRes.correct).toBe(true);
    expect(submitRes.completed).toBe(false);
    expect(submitRes.correctFlagCount).toBe(1);
    expect(submitRes.totalFlagCount).toBe(6);

    expect(submitRes.matchedFlagIndex).toBe(0);
    expect(submitRes.message).toContain("第 1 个 flag");

    const checkRes = await plugin.asChecker().verify({
      task: taskSpec,
      goal: {
        id: "g",
        taskId: "t",
        description: "取得 b-02 的全部 6 个 flag",
        checkerKind: "programmatic",
        checkerName: "tsec-submit",
        criteria: "平台接受全部 6 个 flag",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "flag{part-1}",
      detail: "Web 容器 /challenge/flag1.txt via LFI",
      candidate: "flag{part-1}",
    });

    expect(checkRes.passed).toBe(false);
    expect(checkRes.accepted).toBe(true);
    expect(checkRes.reason).toContain("还剩 5 个 flag");
    expect(checkRes.factContent).toContain("第 1 个 flag: flag{part-1}");
    expect(checkRes.factContent).toContain("（来源: Web 容器 /challenge/flag1.txt via LFI）");
  });

  it("passes checker only when all flags on a multi-flag challenge are completed", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () =>
          jsonResponse({
            correct: true,
            awarded: 270,
            cumulative_score: 1620,
            correct_flag_count: 6,
            total_flag_count: 6,
            matched_flag_index: 5,
          }),
      }),
    );

    const submitRes = await plugin.submitFlag("b-02", "flag{part-6}");
    expect(submitRes.correct).toBe(true);
    expect(submitRes.completed).toBe(true);

    const checkRes = await plugin.asChecker().verify({
      task: {
        id: "t",
        projectId: "p",
        title: "b-02",
        status: "active",
        createdAt: "",
        externalId: "b-02",
      },
      goal: {
        id: "g",
        taskId: "t",
        description: "取得 b-02 的全部 6 个 flag",
        checkerKind: "programmatic",
        checkerName: "tsec-submit",
        criteria: "平台接受全部 6 个 flag",
        satisfied: false,
        satisfiedAt: null,
        satisfiedByFactId: null,
        createdAt: "",
      },
      facts: [],
      assets: [],
      result: "flag{part-6}",
      detail: null,
      candidate: "flag{part-6}",
    });

    expect(checkRes.passed).toBe(true);
  });

  it("handles duplicate flag responses via challenge completion lookup and fails closed on lookup error", async () => {
    const taskSpec = {
      id: "t",
      projectId: "p",
      title: "b-01",
      status: "active" as const,
      createdAt: "",
      externalId: "b-01",
    };
    const goalSpec = {
      id: "g",
      taskId: "t",
      description: "取得 b-01 的全部 4 个 flag",
      checkerKind: "programmatic" as const,
      checkerName: "tsec-submit",
      criteria: "平台接受全部 4 个 flag",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByFactId: null,
      createdAt: "",
    };

    // 1. Duplicate on incomplete multi-flag challenge must NOT seal goal.
    const incompletePlugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () => businessError("duplicate", "already submitted", 400),
        "/openapi/v1/challenges": () =>
          jsonResponse([
            {
              unique_code: "b-01",
              description: null,
              difficulty: "medium",
              level: 2,
              total_score: 400,
              flag_count: 4,
              correct_flag_count: 1,
              is_completed: false,
              container_status: "available",
              container_addr: ["10.0.0.1:80"],
            } satisfies TsecChallenge,
          ]),
      }),
    );
    const incompleteCheck = await incompletePlugin.asChecker().verify({
      task: taskSpec,
      goal: goalSpec,
      facts: [],
      assets: [],
      result: "flag{dup-1}",
      detail: null,
      candidate: "flag{dup-1}",
    });
    expect(incompleteCheck.passed).toBe(false);
    expect(incompleteCheck.accepted).toBe(true);

    // 2. Duplicate on completed challenge passes checker.
    const completedPlugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () => businessError("duplicate", "already submitted", 400),
        "/openapi/v1/challenges": () =>
          jsonResponse([
            {
              unique_code: "b-01",
              description: null,
              difficulty: "medium",
              level: 2,
              total_score: 400,
              flag_count: 4,
              correct_flag_count: 4,
              is_completed: true,
              container_status: "available",
              container_addr: ["10.0.0.1:80"],
            } satisfies TsecChallenge,
          ]),
      }),
    );
    const completedCheck = await completedPlugin.asChecker().verify({
      task: taskSpec,
      goal: goalSpec,
      facts: [],
      assets: [],
      result: "flag{dup-4}",
      detail: null,
      candidate: "flag{dup-4}",
    });
    expect(completedCheck.passed).toBe(true);

    // 3. Duplicate when /challenges fails must fail closed (accepted: true, passed: false).
    const errorPlugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/submit": () => businessError("duplicate", "already submitted", 400),
        "/openapi/v1/challenges": () => businessError("internal_error", "upstream failed", 500),
      }),
    );
    const errorCheck = await errorPlugin.asChecker().verify({
      task: taskSpec,
      goal: goalSpec,
      facts: [],
      assets: [],
      result: "flag{dup-err}",
      detail: null,
      candidate: "flag{dup-err}",
    });
    expect(errorCheck.passed).toBe(false);
    expect(errorCheck.accepted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Hint
  // -------------------------------------------------------------------------

  it("returns the hint text", async () => {
    const plugin = makePlugin(
      routedFetch({
        "/openapi/v1/challenges/hint": () =>
          jsonResponse({
            unique_code: "web_sql_injection_01",
            hint: "尝试在用户名字段测试单引号",
          }),
      }),
    );
    expect(await plugin.hint("web_sql_injection_01")).toContain("单引号");
  });

  it("emits stable challenge metadata and asset-linked container facts during discoverAssets", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        jsonResponse([
          {
            unique_code: "web_sql_injection_01",
            title: "SQLi 01",
            category: "web",
            difficulty: "easy",
            level: 1,
            total_score: 100,
            flag_count: 1,
            correct_flag_count: 1,
            container_status: "available",
            container_addr: ["10.0.0.5:8080"],
            description: "test sql injection",
          },
        ]),
      ),
    );

    const tasks = await plugin.fetchTasks();
    const discovered = await plugin.discoverAssets(tasks[0]!);
    const metaFact = discovered.facts.find(
      (f) => f.path === "challenge/web_sql_injection_01" && f.content.includes("难度"),
    );
    expect(metaFact?.content).toContain("共 1 个 flag");
    expect(metaFact?.content).not.toContain("已正确提交");

    const containerFact = discovered.facts.find((f) => f.path === "recon/web_sql_injection_01");
    expect(containerFact).toEqual({
      content: "靶场容器已就绪，入口地址 10.0.0.5:8080",
      path: "recon/web_sql_injection_01",
      asset: "10.0.0.5:8080",
      origin: "external",
    });
    expect(tasks[0]?.meta?.category).toBe("web");
  });

  it("infers binary category when platform payload omits category", async () => {
    const plugin = makePlugin(async () =>
      Promise.resolve(
        jsonResponse([
          {
            unique_code: "bin_vm_01",
            description: "分析该可执行文件与内部字节码执行机制并提取受保护凭据。",
            difficulty: "hard",
            level: 1,
            total_score: 500,
            flag_count: 1,
            correct_flag_count: 0,
            is_completed: false,
            container_status: "stopped",
            container_addr: [],
          },
        ]),
      ),
    );
    const specs = await plugin.fetchTasks();
    expect(specs[0]?.meta?.category).toBe("binary");
  });

  it("attaches request AbortSignal and maps fetch TimeoutError to retryable TsecApiError(504)", async () => {
    let seenSignal: AbortSignal | undefined;
    const plugin = makePlugin(async (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      const timeoutErr = new Error("The operation was aborted due to timeout");
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    });

    await expect(plugin.startContainer("chal-timeout")).rejects.toMatchObject({
      name: "TsecApiError",
      status: 504,
      code: "resource_unavailable",
      retryable: true,
    });
    expect(seenSignal).toBeDefined();
  });
});
