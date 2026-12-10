import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Task, TaskReport } from "../api.ts";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";
import { ReportTab } from "../components/ReportTab.tsx";

const SAMPLE_TASK: Task = {
  id: "task_rep_test",
  projectId: "prj_rep_test",
  title: "bctf2026-01",
  status: "running",
  createdAt: "2026-12-08T11:00:52.081Z",
  meta: {
    requiresContainer: true,
    difficulty: "hard",
    level: 1,
    score: 900,
  },
};

describe("ReportTab & ErrorBoundary", () => {
  it("renders ReportTab safely with null, ready, and malformed report payloads", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(ReportTab, {
        task: SAMPLE_TASK,
        projectSettings: null,
        liveReport: null,
        onTaskUpdated: () => {},
        onError: () => {},
      }),
    );
    expect(emptyHtml).toContain("召唤 ReportAgent");

    const readyReport: TaskReport = {
      taskId: SAMPLE_TASK.id,
      projectId: SAMPLE_TASK.projectId,
      status: "ready",
      markdown: [
        "# 解题报告",
        "",
        "| 步骤 | 结论 |",
        "| --- | --- |",
        "| 1 | 发现入口 `http://10.0.0.1` |",
        "",
        "```bash",
        "curl http://10.0.0.1/",
        "```",
      ].join("\n"),
      createdAt: "2026-12-08T14:49:00.000Z",
      updatedAt: "2026-12-08T14:50:00.000Z",
      model: "test-model",
      agentRunId: "rep_1234567890abcd",
      error: null,
    };

    const readyHtml = renderToStaticMarkup(
      createElement(ReportTab, {
        task: SAMPLE_TASK,
        projectSettings: { autoReportEnabled: true },
        liveReport: readyReport,
        onTaskUpdated: () => {},
        onError: () => {},
      }),
    );
    expect(readyHtml).toContain("已生成");
    expect(readyHtml).toContain("解题报告");
    expect(readyHtml).toContain("curl http://10.0.0.1/");

    // Defensive: unexpected status or missing markdown must not crash rendering.
    const malformedReport: TaskReport = {
      taskId: SAMPLE_TASK.id,
      projectId: SAMPLE_TASK.projectId,
      status: "unknown_future_status" as TaskReport["status"],
      markdown: undefined as unknown as string,
      createdAt: "2026-12-08T14:49:00.000Z",
      updatedAt: "invalid-date",
      model: null,
      agentRunId: null,
      error: null,
    };
    const malformedHtml = renderToStaticMarkup(
      createElement(ReportTab, {
        task: SAMPLE_TASK,
        projectSettings: null,
        liveReport: malformedReport,
        onTaskUpdated: () => {},
        onError: () => {},
      }),
    );
    expect(malformedHtml).toContain("报告策略");
  });

  it("renders fallback recovery UI in ErrorBoundary when getDerivedStateFromError catches an error", () => {
    const derived = ErrorBoundary.getDerivedStateFromError(
      new Error("Failed to fetch dynamically imported module: /assets/ReportTab-OLD.js"),
    );
    expect(derived.error?.message).toContain("dynamically imported module");
  });
});
