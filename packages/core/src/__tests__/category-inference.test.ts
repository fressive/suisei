import { describe, expect, it } from "vitest";
import { inferTaskCategory } from "../orchestrator/category.ts";
import {
  computeCoverage,
  PWN_SURFACE_FAMILIES,
  renderCoverageDiscipline,
  renderCoverageSection,
  REVERSE_SURFACE_FAMILIES,
} from "../orchestrator/coverage.ts";
import { buildPlanPrompt } from "../orchestrator/planner.ts";
import type { Fact, Goal, Possibility } from "../types.ts";

const makeFact = (path: string, content: string): Fact => ({
  id: `fact_${path}_${content.slice(0, 8)}`,
  taskId: "t1",
  content,
  path,
  assetId: null,
  origin: "agent",
  discoveredBy: "agent-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  seq: 1,
});

const goal: Goal = {
  id: "g1",
  taskId: "t1",
  description: "取得 flag",
  checkerKind: "programmatic",
  checkerName: "tsec-submit",
  criteria: "平台接受提交的 flag",
  satisfied: false,
  satisfiedAt: null,
  satisfiedByFactId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("general task category inference and adaptation", () => {
  it("infers reverse/pwn/cloud/pentest while excluding web/nodejs sandbox challenges", () => {
    expect(
      inferTaskCategory({
        origin: "某固件包含自研字节码执行机制与访问校验，请逆向分析该可执行文件并取得凭据。",
      }),
    ).toBe("reverse");

    expect(
      inferTaskCategory({
        origin: "某在线 JavaScript 执行服务使用 nodejs vm2 沙箱隔离，请逃逸读取 flag。",
      }),
    ).toBeUndefined();

    expect(
      inferTaskCategory({
        origin: "分析 ELF 服务程序，利用栈溢出绕过 canary 并通过 ROP 读取目标文件。",
      }),
    ).toBe("pwn");

    expect(
      inferTaskCategory({
        origin: "审计目标系统暴露的 S3 bucket 对象存储与 IAM 权限配置。",
      }),
    ).toBe("cloud");

    // Dynamic upgrade from opaque description once binary ELF facts arrive.
    expect(
      inferTaskCategory({
        origin: "分析目标资产并获取受保护的凭据。",
        facts: [makeFact("recon/host-a", "下载可执行文件: ELF 64-bit LSB PIE, stripped")],
      }),
    ).toBe("reverse");

    // Explicit meta.category takes precedence.
    expect(
      inferTaskCategory({
        meta: { category: "Web" },
        origin: "请分析可执行文件。",
      }),
    ).toBe("web");
  });

  it("uses binary-specific coverage catalogues for reverse and pwn tasks", () => {
    const revReport = computeCoverage({
      facts: [makeFact("recon/sample", "ELF 64-bit")],
      possibilities: [],
      goals: [goal],
      category: "reverse",
    });
    expect(revReport.families).toHaveLength(REVERSE_SURFACE_FAMILIES.length);
    const revText = renderCoverageSection(revReport).join("\n");
    expect(revText).toContain("核心机制与数据流");
    expect(revText).not.toContain("注入类");
    expect(revText).not.toContain("横向与提权");
    expect(renderCoverageDiscipline(revReport).join("\n")).toContain("访问码");

    const pwnReport = computeCoverage({
      facts: [],
      possibilities: [],
      goals: [goal],
      category: "pwn",
    });
    expect(pwnReport.families).toHaveLength(PWN_SURFACE_FAMILIES.length);
    expect(pwnReport.untried.map((f) => f.label)).toContain("内存与逻辑缺陷");
  });

  it("suppresses vollection CVE/port-scan bias in planner prompts for reverse tasks", () => {
    const planPrompt = buildPlanPrompt(
      {
        taskId: "t1",
        taskTitle: "rev-01",
        category: "reverse",
        goals: [goal],
        facts: [makeFact("__origin__", "分析自研执行机制可执行文件")],
        possibilities: [] as Possibility[],
        intelHints: ["使用 vollection 查询组件历史 CVE 与 PoC"],
        coverageSection: renderCoverageSection(
          computeCoverage({ facts: [], possibilities: [], category: "reverse" }),
        ).join("\n"),
      },
      40,
    );

    expect(planPrompt).toContain("逆向分析主 Agent");
    expect(planPrompt).toContain("禁止再声明或派发 `vuln/known-cve`");
    expect(planPrompt).not.toContain("优先声明并派发 `vuln/known-cve`");
    expect(planPrompt).toContain("核心机制与数据流");
  });
});
