import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProgressLog } from "../agent/progress-log.ts";
import { computeFactId, now } from "../ids.ts";
import {
  PROJECT_EXPORT_FORMAT,
  PROJECT_EXPORT_VERSION,
  ProjectImportConflictError,
  ProjectImportValidationError,
  Suisei,
  parseProjectBundle,
  serializeProjectBundle,
} from "../index.ts";
import type { AgentRunRecord } from "../types.ts";

const tempDirs: string[] = [];

function createTempDir(prefix = "suisei-archive-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createApp(dir: string): Suisei {
  return new Suisei({
    databasePath: join(dir, "suisei.db"),
    dataRoot: dir,
    log: () => undefined,
  });
}

function seedRichProject(app: Suisei) {
  const project = app.graph.createProject("TSec Archive Demo", {
    description: "Demo project for export/import",
    settings: {
      scope: "10.0.0.0/24",
      defaultCheckerKind: "programmatic",
      platform: {
        kind: "tsec-benchmark",
        baseUrl: "https://bench.example.com",
        token: "secret-bench-token-123",
        teamId: "team-42",
        maxContainers: 3,
      },
    },
  });

  const asset = app.graph.createAsset({
    projectId: project.id,
    kind: "url",
    name: "http://target.internal:8080",
    state: "alive",
    meta: { port: 8080 },
  });

  const task1 = app.graph.createTask({
    projectId: project.id,
    title: "web-01",
    origin: "Find the flag on target web service",
    externalId: "ext-web-01",
    meta: { requiresContainer: true, difficulty: "medium", score: 500 },
    goals: [
      { description: "Capture FLAG{...}", checkerKind: "programmatic", criteria: "FLAG{}" },
      { description: "Verify admin bypass", checkerKind: "manual" },
    ],
  });

  const goals1 = app.graph.listGoals(task1.id);
  const originFacts1 = app.graph.listFacts(task1.id);
  const originFactId = originFacts1[0]!.id;

  const branchMain = app.graph.createBranch({
    taskId: task1.id,
    name: "main",
    headFactId: originFactId,
  });
  const branchAlt = app.graph.createBranch({
    taskId: task1.id,
    name: "sqli-route",
    headFactId: originFactId,
  });
  app.graph.moveRef({
    taskId: task1.id,
    name: "HEAD",
    branchId: branchMain.id,
    reason: "init",
  });
  app.graph.moveRef({
    taskId: task1.id,
    name: "HEAD",
    branchId: branchAlt.id,
    reason: "explore sqli",
  });

  const plannerRun: AgentRunRecord = {
    id: "agent_planner_1",
    taskId: task1.id,
    kind: "planner",
    parentAgentId: null,
    possibilityId: null,
    round: 1,
    model: "openai/gpt-5",
    status: "completed",
    startedAt: "2026-11-16T01:00:00.000Z",
    finishedAt: "2026-11-16T01:00:05.000Z",
    error: null,
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messages: [
      {
        role: "assistant",
        timestamp: 1700000000000,
        model: "gpt-5",
        provider: "openai",
        usage: { input: 1200, output: 300, cacheRead: 400, totalTokens: 1900, cost: 0.02 },
        blocks: [{ type: "text", text: "Plan SQLi exploration" }],
      },
    ],
  };
  app.repos.agentRuns.create(plannerRun);

  const poss1 = app.graph.declarePossibility({
    taskId: task1.id,
    description: "Test /login for SQL injection",
    creator: plannerRun.id,
    from: [originFactId],
    path: "auth/sqli",
  });
  app.graph.claimPossibility(poss1.id, "agent_sub_1");

  const subRun: AgentRunRecord = {
    id: "agent_sub_1",
    taskId: task1.id,
    kind: "subagent",
    parentAgentId: plannerRun.id,
    possibilityId: poss1.id,
    possibilityDescription: poss1.description,
    possibilityPath: poss1.path,
    derivedFromCreator: plannerRun.id,
    round: 1,
    model: "openai/gpt-5",
    status: "completed",
    startedAt: "2026-11-16T01:00:06.000Z",
    finishedAt: "2026-11-16T01:00:30.000Z",
    error: null,
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [goals1[0]!.id],
    messages: [
      {
        role: "assistant",
        timestamp: 1700000010000,
        model: "gpt-5",
        provider: "openai",
        usage: { input: 2000, output: 500, cacheRead: 1000, totalTokens: 3500, cost: 0.04 },
        blocks: [{ type: "text", text: "Found SQLi and flag" }],
      },
    ],
  };

  const factA = app.graph.addFact({
    taskId: task1.id,
    content: "POST /login vulnerable to union SQLi",
    path: "auth/sqli",
    assetId: asset.id,
    origin: "agent",
    discoveredBy: subRun.id,
  })!;
  const factB = app.graph.addFact({
    taskId: task1.id,
    content: "Recovered flag FLAG{suisei_roundtrip}",
    path: "auth/sqli",
    assetId: asset.id,
    origin: "agent",
    discoveredBy: subRun.id,
  })!;

  app.graph.concludePossibility({
    possibilityId: poss1.id,
    factIds: [factA.id, factB.id],
  });
  app.graph.moveBranchHead(branchAlt.id, factB.id);
  app.graph.sealGoal({ goalId: goals1[0]!.id, factId: factB.id });

  const possSealGoal = app.graph.declarePossibility({
    taskId: task1.id,
    description: "Seal admin bypass goal",
    creator: plannerRun.id,
    from: [factA.id],
    path: "auth/sqli",
  });
  app.graph.sealGoal({
    goalId: goals1[1]!.id,
    factId: factA.id,
    possibilityId: possSealGoal.id,
  });
  app.graph.setTaskStatus(task1.id, "finished");

  subRun.factIds = [factA.id, factB.id];
  app.repos.agentRuns.create(subRun);
  app.graph.markSeen(subRun.id, [originFactId, factA.id]);

  // Also add an open claimed possibility + a running task to test normalization on import.
  const task2 = app.graph.createTask({
    projectId: project.id,
    title: "crypto-02",
    origin: "Analyze RSA cipher",
    externalId: "ext-crypto-02",
    status: "active",
    goals: [{ description: "Decrypt secret", checkerKind: "manual" }],
  });
  const t2Origin = app.graph.listFacts(task2.id)[0]!;
  const openPoss = app.graph.declarePossibility({
    taskId: task2.id,
    description: "Factor modulus N",
    creator: "planner",
    from: [t2Origin.id],
    path: "crypto/factor",
  });
  app.graph.claimPossibility(openPoss.id, "agent_inflight");
  app.graph.setTaskStatus(task2.id, "running");
  app.repos.agentRuns.create({
    id: "agent_inflight",
    taskId: task2.id,
    kind: "subagent",
    parentAgentId: null,
    possibilityId: openPoss.id,
    round: 1,
    model: "openai/gpt-5",
    status: "running",
    startedAt: now(),
    finishedAt: null,
    error: null,
    factIds: [],
    spawnedPossibilityIds: [],
    claimedGoalIds: [],
    messages: [],
  });

  const pLog = new ProgressLog(app.workspaces.taskRoot(task1.id), () => "2026-11-16 01:00:10");
  pLog.append({
    phase: "auth/sqli",
    goal: "Bypass login",
    excluded: ["GET /login"],
    evidence: ["sqlmap dump"],
    next: "submit flag",
  });

  return {
    project,
    asset,
    task1,
    task2,
    goal1: goals1[0]!,
    factA,
    factB,
    poss1,
    openPoss,
    plannerRun,
    subRun,
  };
}

describe("project export and import", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports full project data with secret redaction by default and round-trips into a fresh DB", async () => {
    const srcDir = createTempDir("suisei-src-");
    const dstDir = createTempDir("suisei-dst-");
    const srcApp = createApp(srcDir);
    const dstApp = createApp(dstDir);

    try {
      const seeded = seedRichProject(srcApp);

      // Default export strips platform token
      const redactedBundle = srcApp.exportProject(seeded.project.id);
      expect(redactedBundle.format).toBe(PROJECT_EXPORT_FORMAT);
      expect(redactedBundle.version).toBe(PROJECT_EXPORT_VERSION);
      expect(redactedBundle.project.settings.platform?.token).toBeUndefined();
      expect(redactedBundle.project.settings.platform?.hasToken).toBe(true);
      expect(redactedBundle.tasks).toHaveLength(2);

      // Explicit includeSecrets retains token, and gzip round-trip preserves structure
      const fullBundle = srcApp.exportProject(seeded.project.id, { includeSecrets: true });
      expect(fullBundle.project.settings.platform?.token).toBe("secret-bench-token-123");

      const gzBuffer = serializeProjectBundle(fullBundle, "gzip");
      expect(gzBuffer[0]).toBe(0x1f);
      expect(gzBuffer[1]).toBe(0x8b);

      const imported = dstApp.importProject(gzBuffer);
      expect(imported.remappedIds).toBe(false);
      expect(imported.replacedExisting).toBe(false);
      expect(imported.project.id).toBe(seeded.project.id);
      expect(imported.project.settings.platform?.token).toBe("secret-bench-token-123");
      expect(imported.counts.tasks).toBe(2);
      expect(imported.counts.assets).toBe(1);
      expect(imported.counts.progressLogs).toBe(1);
      expect(imported.warnings.some((w) => w.includes("running") && w.includes("active"))).toBe(
        true,
      );

      // Verify task1 graph & multi-target possibility restoration
      const restoredTask1 = dstApp.graph.getTask(seeded.task1.id)!;
      expect(restoredTask1.status).toBe("finished");
      expect(restoredTask1.externalId).toBe("ext-web-01");
      const graph1 = dstApp.graph.getGraph(seeded.task1.id);
      expect(graph1.goals[0]?.satisfied).toBe(true);
      expect(graph1.goals[0]?.satisfiedByFactId).toBe(seeded.factB.id);
      const goal2Poss = graph1.possibilities.find(
        (p) => p.description === "Seal admin bypass goal",
      )!;
      expect(goal2Poss.toGoalId).toBe(graph1.goals[1]?.id);
      const restoredPoss = graph1.possibilities.find((p) => p.id === seeded.poss1.id)!;
      expect(restoredPoss.targets).toEqual([seeded.factA.id, seeded.factB.id]);
      expect(graph1.refs[0]?.branchId).toBeTruthy();
      expect(dstApp.graph.listReflog(seeded.task1.id)).toHaveLength(2);

      // Verify token usage, agent transcripts, seenFacts, and progress.log
      const tokenSummary = dstApp.repos.agentRuns.summarizeTokenUsageByTask(seeded.task1.id);
      expect(tokenSummary.total.totalTokens).toBe(5400);
      expect(dstApp.graph.listSeen(seeded.subRun.id).sort()).toEqual(
        [dstApp.graph.listFacts(seeded.task1.id)[0]!.id, seeded.factA.id].sort(),
      );
      expect(readFileSync(dstApp.workspaces.progressLog(seeded.task1.id), "utf8")).toContain(
        "Bypass login",
      );

      // Verify in-flight task2 / possibility / agentRun normalized safely
      const restoredTask2 = dstApp.graph.getTask(seeded.task2.id)!;
      expect(restoredTask2.status).toBe("active");
      const restoredOpenPoss = dstApp.repos.possibilities.get(seeded.openPoss.id)!;
      expect(restoredOpenPoss.owner).toBeNull();
      const restoredInflightRun = dstApp.repos.agentRuns.get("agent_inflight")!;
      expect(restoredInflightRun.status).toBe("failed");

      // Verify seqCounter bumped above imported max seq so new facts remain strictly ordered
      const highSeqBundle = srcApp.exportProject(seeded.project.id);
      highSeqBundle.tasks[0]!.facts[0]!.seq = 5000;
      const dstHighDir = createTempDir("suisei-seq-");
      const dstHighApp = createApp(dstHighDir);
      try {
        dstHighApp.importProject(highSeqBundle);
        const added = dstHighApp.graph.addFact({
          taskId: seeded.task1.id,
          content: "After high seq import",
          path: "auth/sqli",
        })!;
        expect(added.seq).toBeGreaterThan(5000);
      } finally {
        await dstHighApp.close();
      }
    } finally {
      await srcApp.close();
      await dstApp.close();
    }
  });

  it("remaps IDs cleanly on copy/clone conflicts and recomputes content-addressed Fact IDs", async () => {
    const dir = createTempDir("suisei-copy-");
    const app = createApp(dir);

    try {
      const seeded = seedRichProject(app);
      // Wait for clean DB state without running task2 blocking anything
      app.graph.setTaskStatus(seeded.task2.id, "active");

      const bundle = app.exportProject(seeded.project.id);
      // Import back into the SAME DB using default "copy" strategy
      const copyResult = app.importProject(bundle);

      expect(copyResult.remappedIds).toBe(true);
      expect(copyResult.replacedExisting).toBe(false);
      expect(copyResult.project.id).not.toBe(seeded.project.id);
      expect(copyResult.project.title).toBe("TSec Archive Demo (导入)");
      expect(copyResult.warnings).toEqual([]);

      // Cloned tasks got new IDs while keeping per-project externalIds intact
      const clonedTasks = app.graph.listTasks(copyResult.project.id);
      expect(clonedTasks).toHaveLength(2);
      const clonedTask1 = clonedTasks.find((t) => t.title === "web-01")!;
      expect(clonedTask1.id).not.toBe(seeded.task1.id);
      expect(clonedTask1.externalId).toBe("ext-web-01");

      // Recomputed content-addressed Fact IDs match computeFactId(newTaskId, content)
      const clonedGraph1 = app.graph.getGraph(clonedTask1.id);
      const clonedFactB = clonedGraph1.facts.find((f) => f.content === seeded.factB.content)!;
      expect(clonedFactB.id).toBe(computeFactId(clonedTask1.id, seeded.factB.content));
      expect(clonedFactB.id).not.toBe(seeded.factB.id);

      // References across Goal, Possibility targets/sources, AgentRuns, SeenFacts, and progress.log updated cleanly
      expect(clonedGraph1.goals[0]?.satisfiedByFactId).toBe(clonedFactB.id);
      const clonedGoalPoss = clonedGraph1.possibilities.find(
        (p) => p.description === "Seal admin bypass goal",
      )!;
      expect(clonedGoalPoss.toGoalId).toBe(clonedGraph1.goals[1]?.id);
      expect(clonedGoalPoss.toGoalId).not.toBe(seeded.goal1.id);
      const clonedPoss = clonedGraph1.possibilities.find(
        (p) => p.description === seeded.poss1.description,
      )!;
      expect(clonedPoss.targets).toContain(clonedFactB.id);
      expect(clonedPoss.creator).not.toBe(seeded.plannerRun.id);

      const clonedRuns = app.repos.agentRuns.listByTask(clonedTask1.id);
      const clonedSub = clonedRuns.find((r) => r.kind === "subagent")!;
      expect(clonedSub.factIds).toContain(clonedFactB.id);
      expect(app.graph.listSeen(clonedSub.id).length).toBe(2);
      expect(readFileSync(app.workspaces.progressLog(clonedTask1.id), "utf8")).toContain(
        "Bypass login",
      );

      // Original project remains untouched
      expect(app.graph.getTask(seeded.task1.id)?.externalId).toBe("ext-web-01");
    } finally {
      await app.close();
    }
  });

  it("supports replace and fail conflict strategies and respects running task guards", async () => {
    const dir = createTempDir("suisei-replace-");
    const app = createApp(dir);

    try {
      const seeded = seedRichProject(app);
      const bundle = app.exportProject(seeded.project.id);

      // "fail" refuses existing project
      expect(() => app.importProject(bundle, { onConflict: "fail" })).toThrow(
        ProjectImportConflictError,
      );

      // "replace" refuses while task2 has status=running
      expect(() => app.importProject(bundle, { onConflict: "replace" })).toThrow(
        ProjectImportConflictError,
      );

      // Pause task2, add an extra temporary task to project, then replace from snapshot
      app.graph.setTaskStatus(seeded.task2.id, "active");
      app.graph.createTask({
        projectId: seeded.project.id,
        title: "temp-task-to-be-replaced",
        origin: "temp",
        goals: [{ description: "temp goal", checkerKind: "manual" }],
      });
      expect(app.graph.listTasks(seeded.project.id)).toHaveLength(3);

      const replaced = app.importProject(bundle, { onConflict: "replace" });
      expect(replaced.replacedExisting).toBe(true);
      expect(replaced.remappedIds).toBe(false);
      expect(app.graph.listTasks(seeded.project.id)).toHaveLength(2);
      expect(app.graph.getTask(seeded.task1.id)?.externalId).toBe("ext-web-01");
    } finally {
      await app.close();
    }
  });

  it("supports HTTP GET /export and POST /import for JSON and gzip archives", async () => {
    const srcDir = createTempDir("suisei-http-src-");
    const dstDir = createTempDir("suisei-http-dst-");
    const srcApp = createApp(srcDir);
    const dstApp = createApp(dstDir);

    try {
      const seeded = seedRichProject(srcApp);
      const { port: srcPort } = await srcApp.serve(0, "127.0.0.1");
      const { port: dstPort } = await dstApp.serve(0, "127.0.0.1");
      const srcBase = `http://127.0.0.1:${srcPort}`;
      const dstBase = `http://127.0.0.1:${dstPort}`;

      // 1. Export compressed gzip archive with Content-Disposition header
      const exportGzRes = await fetch(
        `${srcBase}/api/projects/${seeded.project.id}/export?format=gzip`,
      );
      expect(exportGzRes.status).toBe(200);
      expect(exportGzRes.headers.get("content-type")).toContain("application/gzip");
      expect(exportGzRes.headers.get("content-disposition")).toContain(".suisei.json.gz");
      const gzBytes = Buffer.from(await exportGzRes.arrayBuffer());
      const parsed = parseProjectBundle(gzBytes);
      expect(parsed.project.settings.platform?.token).toBeUndefined();

      // 2. Upload raw gzip archive directly to /api/projects/import
      const importGzRes = await fetch(`${dstBase}/api/projects/import`, {
        method: "POST",
        headers: { "Content-Type": "application/gzip" },
        body: gzBytes,
      });
      expect(importGzRes.status).toBe(200);
      const imported1 = (await importGzRes.json()) as {
        project: {
          id: string;
          title: string;
          settings: { platform?: { token?: string; hasToken?: boolean } };
        };
        remappedIds: boolean;
        counts: { tasks: number; facts: number };
      };
      expect(imported1.remappedIds).toBe(false);
      expect(imported1.project.id).toBe(seeded.project.id);
      expect(imported1.project.settings.platform?.token).toBeUndefined();
      expect(imported1.counts.tasks).toBe(2);

      // 3. Import again with fail strategy -> 409 Conflict
      const failRes = await fetch(`${dstBase}/api/projects/import?onConflict=fail`, {
        method: "POST",
        headers: { "Content-Type": "application/gzip" },
        body: gzBytes,
      });
      expect(failRes.status).toBe(409);

      // 4. Import again with JSON wrapper { bundle, onConflict: "clone", includeAgentRuns: false }
      const exportJsonRes = await fetch(
        `${srcBase}/api/projects/${seeded.project.id}/export?format=json`,
      );
      const jsonBundle = await exportJsonRes.json();
      const cloneRes = await fetch(`${dstBase}/api/projects/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bundle: jsonBundle,
          onConflict: "clone",
          title: "Custom Cloned Title",
          includeAgentRuns: false,
        }),
      });
      expect(cloneRes.status).toBe(200);
      const cloned = (await cloneRes.json()) as {
        project: { id: string; title: string };
        remappedIds: boolean;
        counts: { agentRuns: number; tasks: number };
      };
      expect(cloned.remappedIds).toBe(true);
      expect(cloned.project.title).toBe("Custom Cloned Title");
      expect(cloned.counts.tasks).toBe(2);
      expect(cloned.counts.agentRuns).toBe(0);

      // 5. Validation errors: path traversal & bad format -> 400
      const malicious = structuredClone(jsonBundle);
      malicious.tasks[0].task.id = "../../etc/passwd";
      expect(() => parseProjectBundle(malicious)).toThrow(ProjectImportValidationError);

      const badRes = await fetch(`${dstBase}/api/projects/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(malicious),
      });
      expect(badRes.status).toBe(400);

      const missingExport = await fetch(`${dstBase}/api/projects/does-not-exist/export`);
      expect(missingExport.status).toBe(404);
    } finally {
      await srcApp.close();
      await dstApp.close();
    }
  });

  it("never falls back to SPA index.html for unmatched /api routes when webRoot is set", async () => {
    const dir = createTempDir("suisei-webroot-");
    const webRoot = join(dir, "web");
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>Suisei</title>");

    const app = new Suisei({
      databasePath: join(dir, "suisei.db"),
      dataRoot: dir,
      webRoot,
      log: () => undefined,
    });

    try {
      const { port } = await app.serve(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;

      // Unmatched /api/* route must return 404 JSON, never 200 index.html
      const missingApiRes = await fetch(`${base}/api/projects/missing/unknown-endpoint`);
      expect(missingApiRes.status).toBe(404);
      expect(missingApiRes.headers.get("content-type")).toContain("application/json");
      expect(await missingApiRes.json()).toEqual({ error: "not found" });

      // Regular frontend route should still fall back to index.html
      const uiRes = await fetch(`${base}/projects/some-id`);
      expect(uiRes.status).toBe(200);
      expect(uiRes.headers.get("content-type")).toContain("text/html");
      expect(await uiRes.text()).toContain("<title>Suisei</title>");
    } finally {
      await app.close();
    }
  });

  it("merges duplicate (kind, name) assets when importing legacy export archives", async () => {
    const srcDir = createTempDir("suisei-legacy-dup-src-");
    const dstDir = createTempDir("suisei-legacy-dup-dst-");
    const srcApp = createApp(srcDir);
    const dstApp = createApp(dstDir);

    try {
      const seeded = seedRichProject(srcApp);
      const bundle = srcApp.exportProject(seeded.project.id);
      const canonicalAsset = bundle.assets[0]!;
      const dupAssetId = "asset_legacydup0000001";
      bundle.assets.unshift({
        ...canonicalAsset,
        id: dupAssetId,
        meta: { legacyFlag: true },
        state: "unknown",
      });
      // Also attach a fact referencing the secondary duplicate id so remapping is verified.
      bundle.tasks[0]!.facts.push({
        id: computeFactId(seeded.task1.id, "Dup asset referenced fact"),
        taskId: seeded.task1.id,
        content: "Dup asset referenced fact",
        path: "recon/dup",
        assetId: dupAssetId,
        origin: "agent",
        discoveredBy: null,
        createdAt: now(),
        seq: 999,
      });

      const imported = dstApp.importProject(bundle);
      expect(imported.counts.assets).toBe(1);
      expect(imported.warnings.some((w) => w.includes("重复资产"))).toBe(true);

      const importedAssets = dstApp.graph.listAssets(imported.project.id);
      expect(importedAssets).toHaveLength(1);
      expect(importedAssets[0]?.id).toBe(canonicalAsset.id);
      expect(importedAssets[0]?.meta["legacyFlag"]).toBe(true);
      expect(importedAssets[0]?.state).toBe("alive");

      const facts = dstApp.graph.listFacts(seeded.task1.id);
      const dupFact = facts.find((f) => f.content === "Dup asset referenced fact");
      expect(dupFact?.assetId).toBe(canonicalAsset.id);
    } finally {
      await srcApp.close();
      await dstApp.close();
    }
  });
});
