import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { Database } from "../db/database.ts";
import { createSqliteRepositories } from "../repositories/sqlite/index.ts";
import { GraphService } from "../graph/graph-service.ts";
import {
  DEFAULT_REPORT_TEMPLATE,
  ReportAgent,
  buildProjectCombinedMarkdown,
  buildProjectReportsZip,
  extractGoalReportContext,
  resolveReportTemplate,
  shouldAutoGenerateReport,
} from "../reporting/index.ts";
import { Suisei } from "../suisei.ts";
import type { PlatformProvider } from "../plugins/types.ts";

function parseZipEntries(zipBuf: Buffer): Array<{ name: string; content: string }> {
  const entries: Array<{ name: string; content: string }> = [];
  let offset = 0;
  while (offset + 4 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const dataStart = nameStart + nameLen + extraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const content = inflateRawSync(compressed).toString("utf8");
    entries.push({ name, content });
    offset = dataStart + compressedSize;
  }
  return entries;
}

describe("reporting & ReportAgent", () => {
  it("resolves report template and per-task auto-report overrides accurately", () => {
    expect(resolveReportTemplate(undefined)).toBe(DEFAULT_REPORT_TEMPLATE);
    expect(resolveReportTemplate({ reportTemplate: "  " })).toBe(DEFAULT_REPORT_TEMPLATE);
    expect(resolveReportTemplate({ reportTemplate: "# Custom\n{{taskTitle}}" })).toBe(
      "# Custom\n{{taskTitle}}",
    );
    expect(resolveReportTemplate({ reportTemplate: "# Project" }, "# Override")).toBe("# Override");

    expect(shouldAutoGenerateReport({}, { settings: {} })).toBe(false);
    expect(shouldAutoGenerateReport({}, { settings: { autoReportEnabled: true } })).toBe(true);
    expect(
      shouldAutoGenerateReport(
        { meta: { generateReport: false } },
        { settings: { autoReportEnabled: true } },
      ),
    ).toBe(false);
    expect(
      shouldAutoGenerateReport(
        { meta: { generateReport: true } },
        { settings: { autoReportEnabled: false } },
      ),
    ).toBe(true);
  });

  it("extracts Goal causal path and winning evidence while excluding unrelated noise", () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);

    const project = graph.createProject("Report Proj", {
      settings: { autoReportEnabled: true },
    });
    const task = graph.createTask({
      projectId: project.id,
      title: "web-01",
      origin: "Target http://10.0.0.8:80",
      goals: [{ description: "拿到 flag", checkerKind: "manual" }],
    });
    const goal = graph.listGoals(task.id)[0]!;
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;

    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "LFI read /challenge/flag.txt via proxy.php",
      from: [origin.id],
      path: "exploit/lfi",
    });
    const fWin = graph.addFact({
      taskId: task.id,
      content: "LFI verified: flag{goal-path-123}",
      path: "exploit/lfi",
      origin: "agent",
      discoveredBy: "agent_win",
    })!;
    graph.concludePossibility({ possibilityId: p1.id, factIds: [fWin.id] });

    const pNoise = graph.declarePossibility({
      taskId: task.id,
      description: "Brute force unrelated admin panel",
      from: [origin.id],
      path: "negative/admin",
    });
    const fNoise = graph.addFact({
      taskId: task.id,
      content: "Admin brute force failed (unrelated noise)",
      path: "negative/admin",
      origin: "agent",
      discoveredBy: "agent_noise",
    })!;
    graph.concludePossibility({ possibilityId: pNoise.id, factIds: [fNoise.id] });

    const verdict = graph.addFact({
      taskId: task.id,
      content: "checker 判定 goal 已满足：flag{goal-path-123}",
      path: `validation/${goal.id}`,
      origin: "system",
    })!;
    const pSeal = graph.declarePossibility({
      taskId: task.id,
      description: "Submit flag",
      from: [fWin.id],
      path: "exploit/submit",
    });
    graph.concludePossibility({ possibilityId: pSeal.id, factIds: [verdict.id], goalId: goal.id });
    repos.goals.markSatisfied(goal.id, verdict.id, "2026-11-24T12:00:00.000Z");

    repos.agentRuns.create({
      id: "agent_win",
      taskId: task.id,
      kind: "subagent",
      parentAgentId: null,
      possibilityId: p1.id,
      round: 1,
      model: "openai/gpt-5",
      status: "completed",
      startedAt: "2026-11-24T12:00:00.000Z",
      finishedAt: "2026-11-24T12:00:10.000Z",
      factIds: [fWin.id],
      spawnedPossibilityIds: [],
      claimedGoalIds: [],
      messages: [
        {
          role: "assistant",
          timestamp: 1,
          blocks: [
            {
              type: "toolCall",
              id: "tc_1",
              name: "bash",
              arguments: {
                command: "curl 'http://10.0.0.8/proxy.php?url=file:///challenge/flag.txt'",
              },
            },
            {
              type: "toolCall",
              id: "tc_2",
              name: "record_fact",
              arguments: { content: fWin.content, path: fWin.path },
            },
          ],
        },
      ],
    });

    const ctx = extractGoalReportContext({
      project,
      task,
      goals: graph.listGoals(task.id),
      facts: graph.listFacts(task.id),
      possibilities: graph.listPossibilities(task.id),
      assets: graph.listTaskAssets(task.id),
      runs: repos.agentRuns.listByTask(task.id),
    });

    expect(ctx.winningFacts.map((f) => f.id)).toContain(fWin.id);
    expect(ctx.winningFacts.map((f) => f.id)).not.toContain(fNoise.id);
    expect(ctx.acceptedFlags).toContain("flag{goal-path-123}");
    expect(ctx.evidenceSnippets[0]?.commandOrAction).toContain("file:///challenge/flag.txt");
    db.close();
  });

  it("triggers ReportAgent after finished releases resources, supports manual invocation and ZIP/Markdown project export", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "suisei-report-api-"));
    const capturedPrompts: string[] = [];
    let reportDelayResolve: (() => void) | null = null;

    const app = new Suisei({
      databasePath: join(tempDir, "test.db"),
      dataRoot: tempDir,
      log: () => undefined,
      reportRunner: async ({ prompt }) => {
        capturedPrompts.push(prompt);
        if (reportDelayResolve) {
          await new Promise<void>((resolve) => {
            const done = reportDelayResolve!;
            reportDelayResolve = null;
            setTimeout(() => {
              done();
              resolve();
            }, 30);
          });
        }
        const taskMatch = /- 任务：([^\n(]+)/.exec(prompt);
        const title = taskMatch?.[1]?.trim() ?? "task";
        return {
          text: `# ${title} 渗透测试报告\n\n## 结论\n已取得全部目标。`,
          modelRef: "mock/reporter-v1",
        };
      },
    });
    app.updateRuntimeSettings({ factDedupEnabled: false });

    let containerClosed = 0;
    const provider: PlatformProvider = {
      kind: "report-mock",
      label: "Report Mock",
      supportsContainer: true,
      checkerName: "report-submit",
      createPlugin: () => ({
        name: "report-mock",
        fetchTasks: async () => [],
        submit: async (_task, candidate) => ({
          submitted: true,
          correct: candidate === "flag{ok}",
          message: candidate === "flag{ok}" ? "correct" : "wrong",
        }),
        closeContainer: async () => {
          containerClosed += 1;
          return { closed: true };
        },
        asChecker: () => ({
          name: "report-submit",
          verify: async (ctx) => ({
            passed: ctx.result === "flag{ok}",
            reason: ctx.result === "flag{ok}" ? "ok" : "wrong",
          }),
        }),
      }),
    };
    app.registerPlatformProvider(provider);

    const { port } = await app.serve(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    try {
      const proj = (await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Report Demo Project",
          settings: {
            autoReportEnabled: true,
            reportTemplate: "# {{taskTitle}} 自定义模板报告\n\n## 结论\n...",
            platform: {
              kind: "report-mock",
              baseUrl: "https://mock.local",
              token: "tok",
            },
          },
        }),
      }).then((r) => r.json())) as { id: string };

      // Task 1: finished via checker check (auto-report triggers after container release)
      const task1 = (await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "b-02",
          origin: "Target http://10.0.0.2",
          goals: [
            {
              description: "取得 flag",
              checkerKind: "programmatic",
              checkerName: "report-submit",
            },
          ],
          meta: { requiresContainer: true },
        }),
      }).then((r) => r.json())) as { id: string };

      const detail1 = (await fetch(`${base}/api/tasks/${task1.id}`).then((r) => r.json())) as {
        goals: Array<{ id: string }>;
      };

      // Non-finished (active) task can also invoke ReportAgent manually for an interim report
      const earlyReportRes = await fetch(`${base}/api/tasks/${task1.id}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wait: true }),
      });
      expect(earlyReportRes.status).toBe(200);
      const earlyReportJson = (await earlyReportRes.json()) as {
        ok: boolean;
        report: { status: string; markdown: string };
      };
      expect(earlyReportJson.ok).toBe(true);
      expect(earlyReportJson.report.status).toBe("ready");
      expect(capturedPrompts[0]).toContain("阶段性报告说明");
      expect(capturedPrompts[0]).toContain("状态为 `pending`");

      // Mark finished via checker check -> closes container & triggers auto ReportAgent asynchronously
      await new Promise<void>((resolve) => {
        reportDelayResolve = resolve;
        void fetch(`${base}/api/tasks/${task1.id}/goals/${detail1.goals[0]!.id}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ result: "flag{ok}" }),
        }).then(async () => {
          // Wait briefly for background report generation to complete
        });
      });

      // Poll until report1 becomes ready after the post-finish auto regeneration
      let report1Status = "";
      for (let i = 0; i < 30; i += 1) {
        const res = (await fetch(`${base}/api/tasks/${task1.id}/report`).then((r) => r.json())) as {
          report: { status: string; markdown: string } | null;
          effectiveAutoReport: boolean;
          hasCustomTemplate: boolean;
        };
        if (res.report?.status === "ready" && capturedPrompts.length >= 2) {
          report1Status = res.report.status;
          expect(res.effectiveAutoReport).toBe(true);
          expect(res.hasCustomTemplate).toBe(true);
          expect(res.report.markdown).toContain("# b-02 渗透测试报告");
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(report1Status).toBe("ready");
      expect(capturedPrompts[1]).toContain("自定义模板报告");
      expect(capturedPrompts[1]).not.toContain("阶段性报告说明");

      // Task 2: explicit per-task generateReport = false skips auto-report, then manual trigger succeeds
      const task2 = (await fetch(`${base}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: proj.id,
          title: "c-01",
          origin: "Target http://10.0.0.3",
          goals: [{ description: "Get c-01", checkerKind: "manual" }],
          meta: { generateReport: false },
        }),
      }).then((r) => r.json())) as { id: string };

      const task2StatusRes = await fetch(`${base}/api/tasks/${task2.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "finished" }),
      });
      expect(task2StatusRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 40));

      const beforeManual = (await fetch(`${base}/api/tasks/${task2.id}/report`).then((r) =>
        r.json(),
      )) as { report: unknown; effectiveAutoReport: boolean };
      expect(beforeManual.effectiveAutoReport).toBe(false);
      expect(beforeManual.report).toBeNull();

      // Manual summon of ReportAgent for finished task2
      const manualRes = (await fetch(`${base}/api/tasks/${task2.id}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wait: true }),
      }).then((r) => r.json())) as { ok: boolean; report: { status: string; markdown: string } };
      expect(manualRes.ok).toBe(true);
      expect(manualRes.report.status).toBe("ready");
      expect(manualRes.report.markdown).toContain("# c-01 渗透测试报告");

      // Reporter AgentRunRecord was persisted
      const task2Agents = (await fetch(`${base}/api/tasks/${task2.id}/agents`).then((r) =>
        r.json(),
      )) as { agents: Array<{ kind: string; status: string }> };
      expect(
        task2Agents.agents.some((a) => a.kind === "reporter" && a.status === "completed"),
      ).toBe(true);

      // Single-task Markdown download
      const dlSingle = await fetch(`${base}/api/tasks/${task1.id}/report/download`);
      expect(dlSingle.status).toBe(200);
      expect(dlSingle.headers.get("content-type")).toContain("text/markdown");
      expect(dlSingle.headers.get("content-disposition")).toContain("b-02.md");
      expect(await dlSingle.text()).toContain("# b-02 渗透测试报告");

      // Project reports list
      const projReports = (await fetch(`${base}/api/projects/${proj.id}/reports`).then((r) =>
        r.json(),
      )) as { reports: Array<{ taskId: string; report: { status: string } | null }> };
      expect(projReports.reports).toHaveLength(2);
      expect(projReports.reports.every((r) => r.report?.status === "ready")).toBe(true);

      // Project export: combined Markdown
      const dlMd = await fetch(`${base}/api/projects/${proj.id}/reports/export?format=markdown`);
      expect(dlMd.status).toBe(200);
      const mdText = await dlMd.text();
      expect(mdText).toContain("# Report Demo Project — 项目渗透测试汇总报告");
      expect(mdText).toContain("# b-02 渗透测试报告");
      expect(mdText).toContain("# c-01 渗透测试报告");

      // Project export: ZIP archive
      const dlZip = await fetch(`${base}/api/projects/${proj.id}/reports/export?format=zip`);
      expect(dlZip.status).toBe(200);
      expect(dlZip.headers.get("content-type")).toBe("application/zip");
      const zipBuf = Buffer.from(await dlZip.arrayBuffer());
      const entries = parseZipEntries(zipBuf);
      expect(entries.map((e) => e.name).sort()).toEqual(["b-02.md", "c-01.md"]);
      expect(entries.find((e) => e.name === "b-02.md")?.content).toContain("# b-02 渗透测试报告");
      expect(entries.find((e) => e.name === "c-01.md")?.content).toContain("# c-01 渗透测试报告");
    } finally {
      await app.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("deduplicates colliding task report filenames in ZIP archives cleanly", () => {
    const zip = buildProjectReportsZip([
      {
        task: {
          id: "task_111111aaaaaa",
          title: "same/title",
          status: "finished",
          externalId: null,
        },
        report: {
          taskId: "task_111111aaaaaa",
          projectId: "prj_1",
          status: "ready",
          markdown: "# First",
          model: null,
          agentRunId: null,
          error: null,
          createdAt: "2026-11-24T12:00:00.000Z",
          updatedAt: "2026-11-24T12:00:00.000Z",
        },
      },
      {
        task: {
          id: "task_222222bbbbbb",
          title: "same/title",
          status: "finished",
          externalId: null,
        },
        report: {
          taskId: "task_222222bbbbbb",
          projectId: "prj_1",
          status: "ready",
          markdown: "# Second",
          model: null,
          agentRunId: null,
          error: null,
          createdAt: "2026-11-24T12:00:00.000Z",
          updatedAt: "2026-11-24T12:00:00.000Z",
        },
      },
    ]);
    const entries = parseZipEntries(zip);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.name).toBe("same-title.md");
    expect(entries[1]?.name).toBe("same-title-bbbbbb.md");
    expect(entries[0]?.content.trim()).toBe("# First");
    expect(entries[1]?.content.trim()).toBe("# Second");

    const combined = buildProjectCombinedMarkdown(
      { id: "prj_1", title: "Demo", description: "" },
      [],
      "2026-11-24T12:00:00.000Z",
    );
    expect(combined).toContain("Demo");
  });

  it("generates interim reports for stopped/pending/active tasks using fallback progress steps and facts", async () => {
    const db = new Database(":memory:");
    const repos = createSqliteRepositories(db);
    const graph = new GraphService(repos);

    const project = graph.createProject("Interim Proj");
    const task = graph.createTask({
      projectId: project.id,
      title: "stopped-midway",
      origin: "Target http://10.0.0.9:8080",
      status: "stopped",
      goals: [{ description: "Get admin shell", checkerKind: "manual" }],
    });
    const origin = graph.listFacts(task.id).find((f) => f.path === "__origin__")!;
    const p1 = graph.declarePossibility({
      taskId: task.id,
      description: "Inspect exposed /actuator/env",
      from: [origin.id],
      path: "recon/actuator",
    });
    const f1 = graph.addFact({
      taskId: task.id,
      content: "Found Spring Boot actuator env exposing DB creds",
      path: "recon/actuator",
      origin: "agent",
    })!;
    graph.concludePossibility({ possibilityId: p1.id, factIds: [f1.id] });

    let capturedPrompt = "";
    const agent = new ReportAgent({
      repos,
      runPrompt: async ({ prompt }) => {
        capturedPrompt = prompt;
        return { text: "# stopped-midway 阶段性报告\n\n已发现 actuator 敏感信息。", modelRef: "mock/r" };
      },
    });

    const report = await agent.generateTaskReport({ taskId: task.id, reason: "manual" });
    expect(report.status).toBe("ready");
    expect(report.markdown).toContain("阶段性报告");
    expect(capturedPrompt).toContain("阶段性报告说明");
    expect(capturedPrompt).toContain("状态为 `stopped`");
    expect(capturedPrompt).toContain("## 阶段性推进步骤");
    expect(capturedPrompt).toContain("Inspect exposed /actuator/env");
    expect(capturedPrompt).toContain("Found Spring Boot actuator env exposing DB creds");
    db.close();
  });
});
