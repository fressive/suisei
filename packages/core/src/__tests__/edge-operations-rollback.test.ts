import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../db/schema.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  EdgeOperationRecorder,
  capEdgeOperations,
  classifyBashOperation,
  parameterizeCommandForAssets,
  resolveCommandTargets,
} from "../graph/edge-operations.ts";
import { assembleContext, computeDelta, computeScope } from "../context/context.ts";
import { recordAgentFact } from "../agent/fact-tool.ts";
import { recordContainerAddresses } from "../plugins/sync.ts";
import { resolveRoleThinkingLevel } from "../agent/thinking-policy.ts";
import {
  buildRecoverSystemPrompt,
  buildRecoverUserPrompt,
  collectRecoveryPlan,
  finalizeRecoveryEpoch,
  stateRestoreFactPath,
} from "../orchestrator/edge-replay.ts";
import { CheckerService } from "../checker/checker-service.ts";
import { Orchestrator } from "../orchestrator/orchestrator.ts";
import { TaskRunner } from "../orchestrator/task-runner.ts";
import { WorkspaceManager } from "../orchestrator/workspace.ts";
import { createPluginRegistry } from "../index.ts";
import { exportProjectBundle, importProjectBundle } from "../export/project-archive.ts";

describe("graph edge operations, negative-state rollback, and prefix replay", () => {
  const setup = () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);
    const project = graph.createProject("EdgeOps");
    const task = graph.createTask({
      projectId: project.id,
      title: "edge-task",
      origin: "target web portal",
      externalId: "t-edge",
      goals: [{ description: "get flag", checkerKind: "manual" }],
    });
    const originFact = graph.listFacts(task.id)[0]!;
    return { db, repos, graph, project, task, originFact };
  };

  it("upgrades legacy v14 databases to v15 with possibilities.operations_json and fact_retractions", () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-mig-v15-"));
    const dbPath = join(dir, "legacy-v14.db");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (let i = 0; i < 14; i++) {
        legacy.exec(MIGRATIONS[i]!);
      }
      legacy.prepare("INSERT INTO _meta (key, value) VALUES ('schema_version', '14')").run();
      legacy
        .prepare("INSERT INTO projects (id, title, created_at) VALUES (?, ?, ?)")
        .run("prj_legacy", "Legacy", "2026-12-01T00:00:00Z");
      legacy
        .prepare(
          "INSERT INTO tasks (id, project_id, title, status, created_at, meta) VALUES (?, ?, ?, 'active', ?, '{}')",
        )
        .run("task_legacy", "prj_legacy", "t-14", "2026-12-01T00:00:00Z");
      legacy.close();

      const upgraded = new Database(dbPath);
      try {
        const versionRow = upgraded.get<{ value: string }>(
          "SELECT value FROM _meta WHERE key = 'schema_version'",
        );
        expect(Number(versionRow?.value)).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(15);

        const cols = upgraded.all<{ name: string }>("PRAGMA table_info(possibilities)");
        expect(cols.some((c) => c.name === "operations_json")).toBe(true);
        const factCols = upgraded.all<{ name: string }>("PRAGMA table_info(facts)");
        expect(factCols.some((c) => c.name === "dynamic")).toBe(true);
        expect(factCols.some((c) => c.name === "container_epoch")).toBe(true);
        const tables = upgraded.all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='fact_retractions'",
        );
        expect(tables).toHaveLength(1);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies, parameterizes, and caps edge operations cleanly", () => {
    const setupCmd =
      "curl -s -c /tmp/cookies.txt -X POST http://10.0.190.115:9090/auth/login -d 'u=demo&p=pass'";
    const parameterized = parameterizeCommandForAssets(setupCmd, ["10.0.190.115:9090"]);
    expect(parameterized).toContain("http://{{target_0}}/auth/login");

    const resolved = resolveCommandTargets(parameterized, ["10.0.192.44:9090"]);
    expect(resolved).toBe(
      "curl -s -c /tmp/cookies.txt -X POST http://10.0.192.44:9090/auth/login -d 'u=demo&p=pass'",
    );

    const setupClass = classifyBashOperation({
      command: setupCmd,
      exitCode: 0,
      outputText: "Set-Cookie: session=abc123",
    });
    expect(setupClass.sideEffect).toBe("state_setup");
    expect(setupClass.replayable).toBe(true);
    expect(setupClass.extracts).toContain("cookie");

    const destructiveClass = classifyBashOperation({
      command: "curl -s -X DELETE http://10.0.190.115:9090/api/config && rm -rf /tmp/state",
      exitCode: 0,
    });
    expect(destructiveClass.sideEffect).toBe("destructive");
    expect(destructiveClass.replayable).toBe(false);

    // Local /tmp scratch cleanup or passive enumeration loops must not trigger destructive or state_setup noise
    const benignTmpRm = classifyBashOperation({
      command: "rm -rf /tmp/probe_cache && curl -s http://10.0.190.115:9090/health",
      exitCode: 0,
    });
    expect(benignTmpRm.sideEffect).toBe("read_only");

    const reconLoop = classifyBashOperation({
      command: 'for p in "" "index.html" "login" "token"; do curl -s http://10.0.190.115:9090/$p; done',
      exitCode: 0,
      outputText: "HTTP/1.1 404 Not Found",
    });
    expect(reconLoop.sideEffect).toBe("read_only");
    expect(reconLoop.replayable).toBe(false);

    const truncatedHeredoc = classifyBashOperation({
      command: "python3 - <<'PY'\nimport requests\n# truncated mid-script...",
      exitCode: 0,
      forceStateSetup: true,
    });
    expect(truncatedHeredoc.replayable).toBe(false);

    const capped = capEdgeOperations(
      Array.from({ length: 12 }, (_, idx) => ({
        seq: idx + 1,
        tool: "bash",
        command: idx === 0 ? setupCmd : `curl -s http://{{target_0}}/item/${idx}`,
        sideEffect: idx === 0 ? ("state_setup" as const) : ("read_only" as const),
        replayable: idx === 0,
      })),
    );
    expect(capped.length).toBeLessThanOrEqual(8);
    expect(capped.some((op) => op.sideEffect === "state_setup")).toBe(true);
  });

  it("attaches captured operations on record_fact(basedOn, stateSetup) and archive round-trip", async () => {
    const { repos, graph, project, task, originFact } = setup();
    const recorder = new EdgeOperationRecorder({
      resolveAssetAddresses: () => ["10.0.0.8:8080"],
      resolveContainerEpoch: () => 1,
    });

    recorder.recordExecution({
      tool: "bash",
      command: "curl -s -c /tmp/cj.txt http://10.0.0.8:8080/api/token",
      exitCode: 0,
      outputText: '{"access_token":"tok123"}',
    });

    const authOutcome = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_a",
      content: "Authenticated session stored in shared artifacts/session_admin.cookies",
      path: "auth/session",
      basedOn: [originFact.id],
      dynamic: true,
      captureOperations: (opts) => recorder.captureForFact(opts),
      resolveAsset: (ref) => graph.createAsset({ projectId: project.id, taskId: task.id, kind: "host", name: ref }),
    });
    expect(authOutcome.ok).toBe(true);
    expect(authOutcome.fact?.dynamic).toBe(true);

    const staticCredOutcome = await recordAgentFact({
      graph,
      taskId: task.id,
      agentKey: "agent_a",
      content: "Hardcoded admin credentials: admin / s3cr3t",
      path: "cred/admin",
      basedOn: [originFact.id],
      resolveAsset: (ref) => graph.createAsset({ projectId: project.id, taskId: task.id, kind: "host", name: ref }),
    });
    expect(staticCredOutcome.ok).toBe(true);
    expect(staticCredOutcome.fact?.dynamic).toBeUndefined();

    const edges = graph.listPossibilities(task.id);
    const causalEdge = edges.find((e) => e.toFactId === authOutcome.fact?.id);
    expect(causalEdge?.operations).toHaveLength(1);
    expect(causalEdge?.operations?.[0]?.sideEffect).toBe("state_setup");
    expect(causalEdge?.operations?.[0]?.replayable).toBe(true);
    expect(causalEdge?.operations?.[0]?.command).toContain("{{target_0}}");

    // Archive export -> import preserves operations and dynamic flag
    const bundle = exportProjectBundle({ projectId: project.id, repos });
    const imported = importProjectBundle({
      bundle: JSON.parse(JSON.stringify(bundle)),
      graph,
      repos,
      options: { onConflict: "copy" },
    });
    const importedTask = graph.listTasks(imported.project.id)[0]!;
    const importedAuth = graph.listFacts(importedTask.id).find((f) => f.path === "auth/session");
    expect(importedAuth?.dynamic).toBe(true);
    const importedEdge = graph
      .listPossibilities(importedTask.id)
      .find((e) => e.operations && e.operations.length > 0);
    expect(importedEdge?.operations?.[0]?.command).toContain("{{target_0}}");
  });

  it("rolls back negative branches, hides retracted facts from context, and auto-cleans on container restart", () => {
    const { repos, graph, project, task, originFact } = setup();

    // Create positive prerequisite edge + fact
    const loginEdge = graph.declarePossibility({
      taskId: task.id,
      description: "login setup",
      from: [originFact.id],
      path: "auth/login",
    });
    const loginFact = graph.addFact({
      taskId: task.id,
      content: "Logged in as tester",
      path: "auth/login",
    })!;
    graph.concludePossibility({
      possibilityId: loginEdge.id,
      factId: loginFact.id,
      operations: [
        {
          seq: 1,
          tool: "bash",
          command: "curl -s -c /tmp/c.txt http://{{target_0}}/login",
          sideEffect: "state_setup",
          replayable: true,
          exitCode: 0,
        },
      ],
    });

    // Bad branch causes destructive state + downstream polluted negative facts
    const badEdge = graph.declarePossibility({
      taskId: task.id,
      description: "destructive config test",
      from: [loginFact.id],
      path: "vuln/destructive",
    });
    const brokenFact = graph.addFact({
      taskId: task.id,
      content: "negative/broken-state: service entered error redirect after config delete",
      path: "negative/vuln/destructive",
    })!;
    graph.concludePossibility({
      possibilityId: badEdge.id,
      factId: brokenFact.id,
      operations: [
        {
          seq: 2,
          tool: "bash",
          command: "curl -s -X DELETE http://{{target_0}}/wp-config.php",
          sideEffect: "destructive",
          replayable: false,
          exitCode: 0,
        },
      ],
    });

    const siblingPolluted = graph.addFact({
      taskId: task.id,
      content: "Endpoint returned 302 setup redirect (all probes failed)",
      path: "negative/web/probe",
    })!;
    const openChild = graph.declarePossibility({
      taskId: task.id,
      description: "retry after broken setup",
      from: [brokenFact.id],
      path: "exploit/retry",
    });

    const branch = graph.createBranch({
      taskId: task.id,
      name: "main",
      headFactId: brokenFact.id,
    });
    graph.moveRef({
      taskId: task.id,
      name: "HEAD",
      branchId: branch.id,
      reason: "advance to broken probe",
    });

    const rollback = graph.rollbackNegativeBranch({
      taskId: task.id,
      badPossibilityId: badEdge.id,
      reason: "rollback destructive state",
      containerEpoch: 1,
      retractPollutedNegativesAfterSeq: true,
    });

    expect(rollback.retractedFactIds).toContain(brokenFact.id);
    expect(rollback.retractedFactIds).toContain(siblingPolluted.id);
    expect(rollback.retractedFactIds).not.toContain(loginFact.id);
    expect(rollback.supersededPossibilityIds).toContain(openChild.id);
    expect(rollback.newHeadFactId).toBe(loginFact.id);

    // Physical facts remain append-only, while active view and context exclude retracted items
    expect(graph.listFacts(task.id).some((f) => f.id === brokenFact.id)).toBe(true);
    expect(graph.listActiveFacts(task.id).some((f) => f.id === brokenFact.id)).toBe(false);

    const nextPoss = graph.declarePossibility({
      taskId: task.id,
      description: "continue from login",
      from: [loginFact.id],
      path: "web/probe",
    });
    const scope = computeScope(repos, task.id, nextPoss);
    const delta = computeDelta(repos, nextPoss, [originFact.id]);
    const assembled = assembleContext({ repos, taskId: task.id, possibility: nextPoss, agentKey: "ag1" });
    expect(scope.pathRelated.some((f) => f.id === siblingPolluted.id)).toBe(false);
    expect(delta.some((f) => f.id === brokenFact.id || f.id === siblingPolluted.id)).toBe(false);
    expect(assembled.pruned.kept.some((f) => f.id === brokenFact.id)).toBe(false);

    // Also verify recordContainerAddresses auto-retracts post-destruction negative facts while keeping positive anchor
    const task2 = graph.createTask({
      projectId: project.id,
      title: "restart-auto-retract",
      origin: "target",
      externalId: "t-restart",
      goals: [],
    });
    const origin2 = graph.listFacts(task2.id)[0]!;
    recordContainerAddresses(graph, repos, task2, ["10.0.1.10:9090"]);
    const edgePos = graph.declarePossibility({
      taskId: task2.id,
      description: "destructive exploit confirmed",
      from: [origin2.id],
      path: "vuln/file-del",
    });
    const positiveFact = graph.addFact({
      taskId: task2.id,
      content: "Confirmed path traversal delete primitive",
      path: "vuln/file-del",
    })!;
    graph.concludePossibility({
      possibilityId: edgePos.id,
      factId: positiveFact.id,
      operations: [
        {
          seq: 1,
          tool: "bash",
          command: "rm -f /tmp/test && curl -s -X DELETE http://{{target_0}}/item",
          sideEffect: "destructive",
          replayable: false,
          exitCode: 0,
        },
      ],
    });
    const postNegative = graph.addFact({
      taskId: task2.id,
      content: "Subsequent check returned 500",
      path: "negative/web/subsequent",
    })!;

    recordContainerAddresses(graph, repos, graph.getTask(task2.id)!, ["10.0.1.20:9090"], {
      recordResetFact: true,
    });
    const activeIds = new Set(graph.listActiveFacts(task2.id).map((f) => f.id));
    expect(activeIds.has(positiveFact.id)).toBe(true);
    expect(activeIds.has(postNegative.id)).toBe(false);
  });

  it("skips recovery for static-only credentials and invokes RecoverAgent with minimal dynamic subgraph when needed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "suisei-recover-agent-"));
    try {
      const db = new Database(":memory:");
      const repos = createSqliteRepositories(db);
      const graph = new GraphService(repos);
      const checker = new CheckerService({ graph });
      const workspaces = new WorkspaceManager(dir);
      const plugins = createPluginRegistry();
      const orchestrator = new Orchestrator({ graph, repos, checker, workspaces, plugins });

      expect(resolveRoleThinkingLevel("high", "recover")).toBe("low");

      const project = graph.createProject("RecoverProj");

      // 1) Task with only brute-forced static cred (`dynamic: false`/omitted) -> skips RecoverAgent
      const staticTask = graph.createTask({
        projectId: project.id,
        title: "static-cred-only",
        origin: "web app",
        externalId: "rec-static",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const staticOrigin = graph.listFacts(staticTask.id)[0]!;
      recordContainerAddresses(graph, repos, staticTask, ["10.0.4.10:8080"]);
      const bruteEdge = graph.declarePossibility({
        taskId: staticTask.id,
        description: "brute-force login",
        from: [staticOrigin.id],
        path: "auth/bruteforce",
      });
      const credFact = graph.addFact({
        taskId: staticTask.id,
        content: "Brute-forced hardcoded credential admin:hunter2",
        path: "cred/admin",
        dynamic: false,
      })!;
      graph.concludePossibility({
        possibilityId: bruteEdge.id,
        factId: credFact.id,
      });
      recordContainerAddresses(graph, repos, graph.getTask(staticTask.id)!, ["10.0.4.11:8080"], {
        workspaces,
      });
      let staticRecoverCalled = false;
      const staticRunner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        workspaces,
        recoverAgent: async () => {
          staticRecoverCalled = true;
          return { attempted: true, status: "completed", recoveredFacts: [], retractedFactIds: [] };
        },
        planner: {
          async plan() {
            return { declare: [], dispatch: [], reasoning: "done" };
          },
        },
      });
      await staticRunner.run(staticTask.id, { maxRounds: 1 });
      expect(staticRecoverCalled).toBe(false);

      // 2) Task with dynamic state + static cred + unrelated recon loop -> compact subgraph passed to RecoverAgent
      const task = graph.createTask({
        projectId: project.id,
        title: "dynamic-recover-task",
        origin: "web app",
        externalId: "rec-dyn",
        goals: [{ description: "get flag", checkerKind: "manual" }],
      });
      const origin = graph.listFacts(task.id)[0]!;
      recordContainerAddresses(graph, repos, task, ["10.0.5.10:9090"]);

      const staticCredEdge = graph.declarePossibility({
        taskId: task.id,
        description: "password spray discovered cred",
        from: [origin.id],
        path: "auth/spray",
      });
      const discoveredCred = graph.addFact({
        taskId: task.id,
        content: "Admin login credentials: admin / pass123",
        path: "cred/admin",
      })!;
      graph.concludePossibility({
        possibilityId: staticCredEdge.id,
        factId: discoveredCred.id,
        operations: [
          {
            seq: 1,
            tool: "bash",
            command: "for p in a b pass123; do curl -s -X POST http://{{target_0}}/login -d p=$p; done",
            sideEffect: "read_only",
            replayable: false,
            exitCode: 0,
          },
        ],
      });

      const noiseReconFact = graph.addFact({
        taskId: task.id,
        content: "Static nginx banner observed",
        path: "recon/banner",
      })!;

      const sessionEdge = graph.declarePossibility({
        taskId: task.id,
        description: "login and store session cookie jar",
        from: [discoveredCred.id],
        path: "auth/session",
        creator: "agent_prev",
      });
      graph.claimPossibility(sessionEdge.id, "agent_prev");
      const epoch1Session = graph.addFact({
        taskId: task.id,
        content: "Logged in as admin; session cookie stored at artifacts/session_admin.cookies",
        path: "auth/session",
        dynamic: true,
      })!;
      graph.concludePossibility({
        possibilityId: sessionEdge.id,
        factId: epoch1Session.id,
        operations: [
          {
            seq: 2,
            tool: "bash",
            command: "curl -s -c artifacts/session_admin.cookies -X POST http://{{target_0}}/login -d 'u=admin&p=pass123'",
            sideEffect: "state_setup",
            replayable: true,
            extracts: ["cookie"],
            exitCode: 0,
          },
          {
            seq: 3,
            tool: "bash",
            command: 'for x in login admin; do curl -s http://{{target_0}}/$x; done',
            sideEffect: "read_only",
            replayable: false,
            exitCode: 0,
          },
        ],
      });

      const destructiveEdge = graph.declarePossibility({
        taskId: task.id,
        description: "bad destructive op",
        from: [epoch1Session.id],
        path: "exploit/bad",
      });
      const destructiveFact = graph.addFact({
        taskId: task.id,
        content: "Broke target",
        path: "negative/exploit/bad",
      })!;
      graph.concludePossibility({
        possibilityId: destructiveEdge.id,
        factId: destructiveFact.id,
        operations: [
          {
            seq: 4,
            tool: "bash",
            command: "curl -s -X DELETE http://{{target_0}}/wp-config.php",
            sideEffect: "destructive",
            replayable: false,
            exitCode: 0,
          },
        ],
      });

      // Restart container into epoch 2
      recordContainerAddresses(graph, repos, graph.getTask(task.id)!, ["10.0.5.99:9090"], {
        workspaces,
        recordResetFact: true,
      });

      const plan = collectRecoveryPlan({
        facts: graph.listFacts(task.id),
        possibilities: graph.listPossibilities(task.id),
        retractedFactIds: new Set(repos.facts.listRetractedIds(task.id)),
        containerEpoch: 2,
        liveAddresses: ["10.0.5.99:9090"],
        resolveAgentWorkspace: (owner) => workspaces.agentWorkspace(task.id, owner),
      });
      expect(plan.shouldRecover).toBe(true);
      expect(plan.dynamicFacts.map((f) => f.id)).toEqual([epoch1Session.id]);
      expect(plan.supportingFacts.map((f) => f.id)).toContain(discoveredCred.id);
      expect(plan.supportingFacts.some((f) => f.id === noiseReconFact.id)).toBe(false);
      expect(plan.operations).toHaveLength(1);
      expect(plan.operations[0]!.command).toBe(
        "curl -s -c artifacts/session_admin.cookies -X POST http://10.0.5.99:9090/login -d 'u=admin&p=pass123'",
      );

      const sysPrompt = buildRecoverSystemPrompt({
        taskId: task.id,
        containerEpoch: 2,
        containerEntrypoints: plan.liveAddresses,
        sharedArtifactsDir: workspaces.artifacts(task.id),
      });
      expect(sysPrompt).toContain("RecoverAgent");
      const userPrompt = buildRecoverUserPrompt(plan);
      expect(userPrompt).toContain("artifacts/session_admin.cookies");
      expect(userPrompt).toContain("10.0.5.99:9090");

      let receivedPlanOps: string[] = [];
      let plannerSawFreshSession = false;
      let plannerSawStaleEpoch1Session = true;
      let plannerSawRestoredAnchor = false;
      let plannerSawRetractedNegative = true;

      const runner = new TaskRunner({
        graph,
        repos,
        checker,
        orchestrator,
        workspaces,
        recoverAgent: async ({ plan: activePlan }) => {
          receivedPlanOps = activePlan.operations.map((op) => op.command);
          const refreshed = graph.addAnchoredFact({
            taskId: task.id,
            content:
              "Epoch 2 admin session refreshed via POST /login; cookie jar updated at artifacts/session_admin.cookies",
            path: "auth/session",
            dynamic: true,
            containerEpoch: activePlan.containerEpoch,
            origin: "agent",
            discoveredBy: "recover_1",
          })!;
          return {
            attempted: true,
            status: "completed",
            agentKey: "recover_1",
            recoveredFacts: [refreshed],
            retractedFactIds: [],
          };
        },
        planner: {
          async plan(input) {
            plannerSawFreshSession = input.facts.some(
              (f) => f.path === "auth/session" && f.content.includes("Epoch 2 admin session refreshed"),
            );
            plannerSawStaleEpoch1Session = input.facts.some((f) => f.id === epoch1Session.id);
            plannerSawRestoredAnchor = input.facts.some(
              (f) => f.path === stateRestoreFactPath(2) && f.content.includes("RecoverAgent"),
            );
            plannerSawRetractedNegative = input.facts.some((f) => f.id === destructiveFact.id);
            return { declare: [], dispatch: [], reasoning: "stop" };
          },
        },
      });

      await runner.run(task.id, { maxRounds: 1 });
      expect(receivedPlanOps).toEqual([
        "curl -s -c artifacts/session_admin.cookies -X POST http://10.0.5.99:9090/login -d 'u=admin&p=pass123'",
      ]);
      expect(plannerSawFreshSession).toBe(true);
      expect(plannerSawStaleEpoch1Session).toBe(false);
      expect(plannerSawRestoredAnchor).toBe(true);
      expect(plannerSawRetractedNegative).toBe(false);

      // Idempotent if checked again for epoch 2
      const repeatPlan = collectRecoveryPlan({
        facts: graph.listFacts(task.id),
        possibilities: graph.listPossibilities(task.id),
        retractedFactIds: new Set(repos.facts.listRetractedIds(task.id)),
        containerEpoch: 2,
        liveAddresses: ["10.0.5.99:9090"],
      });
      expect(repeatPlan.shouldRecover).toBe(false);
      expect(repeatPlan.skippedReason).toBe("already_restored");

      // Epoch 3 failure fallback still retires stale epoch-2 dynamic fact & records recovery anchor
      const epoch2FreshFact = graph
        .listActiveFacts(task.id)
        .find((f) => f.path === "auth/session" && f.dynamic === true)!;
      const failFinalize = finalizeRecoveryEpoch({
        graph,
        taskId: task.id,
        containerEpoch: 3,
        containerAddresses: ["10.0.5.100:9090"],
        oldDynamicFacts: [epoch2FreshFact],
        recoveredFacts: [],
        outcomeStatus: "failed",
        detail: "HTTP 403 Forbidden",
      });
      expect(failFinalize.retractedFactIds).toEqual([epoch2FreshFact.id]);
      expect(failFinalize.restoredFact?.path).toBe(stateRestoreFactPath(3));
      expect(failFinalize.restoredFact?.content).toContain("HTTP 403 Forbidden");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
