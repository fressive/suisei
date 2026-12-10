import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import { createContainerTool, createSubmitFlagTool } from "../plugins/container-tool.ts";
import type { PlatformProvider, PluginRegistry } from "../plugins/types.ts";
import { createPluginRegistry } from "../plugins/types.ts";

/**
 * The platform tools.
 *
 * A platform's target address only exists once its container is running, so
 * the agent needs a way to start it. Telling the agent to run a shell
 * command does not work — the CLI is not on the agent's PATH, and the agent
 * goes hunting for the binary instead. That is how an agent ended up reading
 * the framework's own source and database.
 *
 * So platform access is a tool: the agent asks, the plugin answers.
 */
describe("container tool", () => {
  let db: Database;
  let repos: ReturnType<typeof createSqliteRepositories>;
  let graph: GraphService;
  let registry: PluginRegistry;
  let started: string[];
  let closed: string[];
  let submitted: Array<{ task: string; flag: string }>;

  beforeEach(() => {
    db = new Database(":memory:");
    repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    registry = createPluginRegistry();
    started = [];
    closed = [];
    submitted = [];

    const provider: PlatformProvider = {
      kind: "tsec-benchmark",
      label: "TSec Benchmark",
      checkerName: "tsec-submit",
      supportsContainer: true,
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit(_task, candidate) {
          submitted.push({ task: "t", flag: candidate });
          return { submitted: true, correct: candidate === "flag{ok}" };
        },
        async startContainer(externalId) {
          started.push(externalId);
          return { addresses: ["10.0.1.5:8080"] };
        },
        async closeContainer(externalId) {
          closed.push(externalId);
          return { closed: true };
        },
        async getHint() {
          return "试试单引号";
        },
        asChecker() {
          return {
            name: "tsec-submit",
            async verify() {
              return { passed: true, reason: "ok" };
            },
          };
        },
      }),
    };
    registry.providers.set(provider.kind, provider);
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      externalId: "web_sql_injection_01",
      goals: [],
    });
    return { project, task };
  };

  const tool = (taskId: string, projectId: string) =>
    createContainerTool({
      graph,
      providers: registry.providers,
      taskId,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => graph.getTask(taskId)?.externalId ?? undefined,
      recordAddresses: (id, addresses) => {
        for (const address of addresses) {
          graph.createAsset({
            projectId,
            kind: "host",
            name: address,
            state: "alive",
          });
          graph.addFact({
            taskId: id,
            content: `靶场容器已就绪，入口地址 ${address}`,
            path: "recon/x",
            origin: "external",
          });
        }
      },
    });

  it("starts the container and returns the addresses", async () => {
    const { project, task } = setup();
    const result = await tool(task.id, project.id).execute(
      "c1",
      { action: "start" },
      undefined,
      undefined,
      undefined as never,
    );

    expect(started).toEqual(["web_sql_injection_01"]);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("10.0.1.5:8080");
  });

  it("records the addresses so the next turn can see them", async () => {
    const { project, task } = setup();
    await tool(task.id, project.id).execute(
      "c1",
      { action: "start" },
      undefined,
      undefined,
      undefined as never,
    );

    const facts = graph.listFacts(task.id);
    expect(facts.some((f) => f.content.includes("10.0.1.5:8080"))).toBe(true);
    expect(graph.listAssets(project.id).map((a) => a.name)).toContain("10.0.1.5:8080");
  });

  it("closes the container", async () => {
    const { project, task } = setup();
    const result = await tool(task.id, project.id).execute(
      "c1",
      { action: "close" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(closed).toEqual(["web_sql_injection_01"]);
    expect((result.content[0] as { text: string }).text).toContain("已关闭");
  });

  it("short-circuits close without calling provider when shouldShortCircuitClose returns true", async () => {
    const { project, task } = setup();
    const shortCircuitTool = createContainerTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => graph.getTask(task.id)?.externalId ?? undefined,
      recordAddresses: () => undefined,
      markAssetsStopped: () => undefined,
      projectId: project.id,
      shouldShortCircuitClose: () => true,
    });
    const result = await shortCircuitTool.execute(
      "c1",
      { action: "close" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBeUndefined();
    expect(closed).toEqual([]);
    expect((result.details as { closed?: boolean; shortCircuited?: boolean }).closed).toBe(true);
    expect((result.details as { shortCircuited?: boolean }).shortCircuited).toBe(true);
  });

  it("explains itself when the platform does not support containers", async () => {
    const { project, task } = setup();
    registry.providers.set("tsec-benchmark", {
      kind: "tsec-benchmark",
      label: "TSec",
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit() {
          return { submitted: false };
        },
        asChecker() {
          return {
            name: "tsec-submit",
            async verify() {
              return { passed: false, reason: "" };
            },
          };
        },
      }),
    });

    const result = await tool(task.id, project.id).execute(
      "c1",
      { action: "start" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("不支持");
  });

  it("reports that no platform is configured", async () => {
    const { task } = setup();
    const result = await createContainerTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => undefined,
      resolveExternalId: () => undefined,
    }).execute("c1", { action: "start" }, undefined, undefined, undefined as never);

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("没有绑定平台");
  });

  it("supports container(action='recreate') to close and rebuild an unresponsive instance with cooldown", async () => {
    const { task, project } = setup();
    let throttled = false;
    let recreatedCount = 0;
    const t = createContainerTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => graph.getTask(task.id)?.externalId ?? undefined,
      canRecreate: () => (throttled ? "容器刚刚已重建过，请等待冷却" : undefined),
      onRecreated: () => {
        recreatedCount += 1;
        throttled = true;
      },
      recordAddresses: (id, addresses) => {
        for (const address of addresses) {
          graph.createAsset({
            projectId: project.id,
            taskId: id,
            kind: "host",
            name: address,
          });
        }
      },
    });

    const first = await t.execute(
      "r1",
      { action: "recreate", detail: "service returned 404 everywhere" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(first.isError).toBeFalsy();
    expect(closed).toEqual(["web_sql_injection_01"]);
    expect(started).toEqual(["web_sql_injection_01"]);
    expect(recreatedCount).toBe(1);
    expect((first.content[0] as { text: string }).text).toContain("重建新实例");

    const second = await t.execute(
      "r2",
      { action: "recreate" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(second.isError).toBe(true);
    expect((second.content[0] as { text: string }).text).toContain("冷却");
  });

  /**
   * The hint gate.
   *
   * A hint costs points against the challenge score with no refund, so the
   * tool must refuse one until real effort has been spent on a challenge
   * worth the discount. The failure direction matters: refusing when unsure
   * costs a little effort; allowing when unsure costs points.
   */
  describe("hint gate", () => {
    const hintTool = (taskId: string) =>
      createContainerTool({
        graph,
        repos,
        providers: registry.providers,
        taskId,
        resolveConfig: () => ({
          kind: "tsec-benchmark",
          config: { baseUrl: "https://x", token: "t" },
        }),
        resolveExternalId: () => graph.getTask(taskId)?.externalId ?? undefined,
        recordAddresses: () => {},
        hintPolicy: { minAttempts: 2, minScore: 300 },
      });

    const seedScore = (taskId: string, score: number): void => {
      const task = graph.getTask(taskId)!;
      graph.updateTaskMeta(taskId, { ...task.meta, score });
    };

    it("refuses a hint before the Task has spent enough effort", async () => {
      const { task } = setup();
      seedScore(task.id, 1200);
      const result = await hintTool(task.id).execute(
        "c1",
        { action: "hint" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("最后手段");
    });

    it("refuses a hint on a low-value challenge even after several attempts", async () => {
      const { task } = setup();
      seedScore(task.id, 100);
      // Three planner runs = real effort, but not on a prize worth a discount.
      for (let i = 0; i < 3; i++) {
        repos.agentRuns.create({
          id: `run_${i}`,
          taskId: task.id,
          kind: "planner",
          parentAgentId: null,
          possibilityId: null,
          round: i,
          model: null,
          status: "completed",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
          error: null,
          factIds: [],
          spawnedPossibilityIds: [],
          claimedGoalIds: [],
          messages: [],
        });
      }
      const result = await hintTool(task.id).execute(
        "c1",
        { action: "hint" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("阈值");
    });

    it("allows the hint once the gate opens", async () => {
      const { task } = setup();
      seedScore(task.id, 1200);
      for (let i = 0; i < 2; i++) {
        repos.agentRuns.create({
          id: `run_${i}`,
          taskId: task.id,
          kind: "planner",
          parentAgentId: null,
          possibilityId: null,
          round: i,
          model: null,
          status: "completed",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
          error: null,
          factIds: [],
          spawnedPossibilityIds: [],
          claimedGoalIds: [],
          messages: [],
        });
      }
      const result = await hintTool(task.id).execute(
        "c1",
        { action: "hint" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(result.isError).toBeFalsy();
      expect((result.content[0] as { text: string }).text).toContain("单引号");
    });

    it("refuses even an otherwise-eligible hint when the operator sealed the gate", async () => {
      const { task } = setup();
      seedScore(task.id, 1800);
      for (let i = 0; i < 5; i++) {
        repos.agentRuns.create({
          id: `run_${i}`,
          taskId: task.id,
          kind: "planner",
          parentAgentId: null,
          possibilityId: null,
          round: i,
          model: null,
          status: "completed",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
          error: null,
          factIds: [],
          spawnedPossibilityIds: [],
          claimedGoalIds: [],
          messages: [],
        });
      }
      const sealed = createContainerTool({
        graph,
        repos,
        providers: registry.providers,
        taskId: task.id,
        resolveConfig: () => ({
          kind: "tsec-benchmark",
          config: { baseUrl: "https://x", token: "t" },
        }),
        resolveExternalId: () => graph.getTask(task.id)?.externalId ?? undefined,
        recordAddresses: () => {},
        hintPolicy: { disabled: true },
      });
      const result = await sealed.execute(
        "c1",
        { action: "hint" },
        undefined,
        undefined,
        undefined as never,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("无提示");
    });
  });
});

describe("submit_flag tool", () => {
  let db: Database;
  let graph: GraphService;
  let registry: PluginRegistry;
  let submitted: Array<{ flag: string }>;

  beforeEach(() => {
    db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    graph = new GraphService(repos);
    registry = createPluginRegistry();
    submitted = [];

    registry.providers.set("tsec-benchmark", {
      kind: "tsec-benchmark",
      label: "TSec",
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit(_task, candidate) {
          submitted.push({ flag: candidate });
          return {
            submitted: true,
            correct: candidate === "flag{ok}",
            message: candidate === "flag{ok}" ? "accepted" : "wrong",
          };
        },
        asChecker() {
          return {
            name: "tsec-submit",
            async verify() {
              return { passed: false, reason: "" };
            },
          };
        },
      }),
    });
  });

  const setup = () => {
    const project = graph.createProject("P");
    const task = graph.createTask({
      projectId: project.id,
      title: "T",
      origin: "o",
      externalId: "web_sql_injection_01",
      goals: [],
    });
    return { project, task };
  };

  it("submits the flag and reports the platform's verdict", async () => {
    const { task } = setup();
    const result = await createSubmitFlagTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => task.externalId ?? undefined,
    }).execute("c1", { flag: "flag{ok}" }, undefined, undefined, undefined as never);

    expect(submitted).toEqual([{ flag: "flag{ok}" }]);
    expect((result.content[0] as { text: string }).text).toContain("接受");
  });

  it("records the verdict as a Fact", async () => {
    const { task } = setup();
    await createSubmitFlagTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => task.externalId ?? undefined,
    }).execute("c1", { flag: "flag{wrong}" }, undefined, undefined, undefined as never);

    const facts = graph.listFacts(task.id);
    const verdict = facts.find((f) => f.path.startsWith("validation/"));
    expect(verdict).toBeDefined();
    expect(verdict?.content).toContain("拒绝");
  });

  it("distinguishes partial accepted flags (completed=false) from final completion (completed=true)", async () => {
    const { task } = setup();
    registry.providers.set("tsec-benchmark", {
      kind: "tsec-benchmark",
      label: "TSec",
      createPlugin: () => ({
        name: "tsec",
        async fetchTasks() {
          return [];
        },
        async submit(_task, candidate) {
          submitted.push({ flag: candidate });
          if (candidate === "flag{part-1}") {
            return {
              submitted: true,
              correct: true,
              completed: false,
              correctFlagCount: 1,
              totalFlagCount: 6,
              message: "flag 正确，获得 270 分，累计 270 分，还剩 5 个 flag",
            };
          }
          return {
            submitted: true,
            correct: true,
            completed: true,
            correctFlagCount: 6,
            totalFlagCount: 6,
            message: "全部 6 个 flag 已提交",
          };
        },
        asChecker() {
          return {
            name: "tsec-submit",
            async verify() {
              return { passed: false, reason: "" };
            },
          };
        },
      }),
    });

    const tool = createSubmitFlagTool({
      graph,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => task.externalId ?? undefined,
    });

    const partialRes = await tool.execute(
      "c-partial",
      { flag: "flag{part-1}" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(partialRes.isError).toBeFalsy();
    const partialText = (partialRes.content[0] as { text: string }).text;
    expect(partialText).toContain("接受");
    expect(partialText).toContain("还剩 5 个 flag");

    const finalRes = await tool.execute(
      "c-final",
      { flag: "flag{part-6}" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(finalRes.isError).toBeFalsy();
    const finalText = (finalRes.content[0] as { text: string }).text;
    expect(finalText).toContain("接受");
    expect(finalText).toContain("全部 6 个 flag 已提交");
    expect(finalText).toContain("submit_result");
  });

  it("serializes concurrent container(hint) calls so getHint executes at most once per task", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    let hintCalls = 0;

    const registry = createPluginRegistry();
    registry.providers.set("tsec-benchmark", {
      kind: "tsec-benchmark",
      label: "TSec Benchmark",
      supportsContainer: true,
      supportsHint: true,
      createPlugin: () => ({
        name: "tsec-concurrent-hint",
        listChallenges: async () => [],
        getHint: async () => {
          hintCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return "Only fetch once";
        },
      }),
    });

    const project = graph.createProject("Concurrent Hint", {
      settings: { platform: { kind: "tsec-benchmark", baseUrl: "https://x", token: "t" } },
    });
    const task = graph.createTask({
      projectId: project.id,
      title: "chal-once",
      origin: "http://target",
      externalId: "chal_once",
      meta: { score: 800 },
    });
    for (let i = 0; i < 2; i += 1) {
      repos.agentRuns.create({
        id: `run_c_${i}`,
        taskId: task.id,
        kind: "planner",
        parentAgentId: null,
        possibilityId: null,
        round: i,
        model: null,
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        error: null,
        factIds: [],
        spawnedPossibilityIds: [],
        claimedGoalIds: [],
        messages: [],
      });
    }

    const tool = createContainerTool({
      graph,
      repos,
      providers: registry.providers,
      taskId: task.id,
      resolveConfig: () => ({
        kind: "tsec-benchmark",
        config: { baseUrl: "https://x", token: "t" },
      }),
      resolveExternalId: () => task.externalId ?? undefined,
      recordAddresses: () => {},
      hintPolicy: { minAttempts: 2, minScore: 300 },
    });

    const [res1, res2] = await Promise.all([
      tool.execute("h1", { action: "hint" }, undefined, undefined, undefined as never),
      tool.execute("h2", { action: "hint" }, undefined, undefined, undefined as never),
    ]);

    expect(hintCalls).toBe(1);
    expect(res1.isError).toBeFalsy();
    expect(res2.isError).toBe(true);
    expect((res2.content[0] as { text: string }).text).toContain("已经取过了");
    db.close();
  });
});
