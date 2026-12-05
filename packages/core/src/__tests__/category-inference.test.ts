import { describe, expect, it } from "vitest";
import { inferTaskCategory, isBinaryCategory } from "../orchestrator/category.ts";
import {
  BINARY_SURFACE_FAMILIES,
  computeCoverage,
  renderCoverageDiscipline,
  renderCoverageSection,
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
  it("infers unified binary and pentest categories while excluding web/nodejs sandbox and removed cloud category", () => {
    expect(
      inferTaskCategory({
        origin: "某固件包含自研字节码执行机制与访问校验，请逆向分析该可执行文件并取得凭据。",
      }),
    ).toBe("binary");

    expect(
      inferTaskCategory({
        origin: "某在线 JavaScript 执行服务使用 nodejs vm2 沙箱隔离，请逃逸读取 flag。",
      }),
    ).toBeUndefined();

    expect(
      inferTaskCategory({
        origin: "分析 ELF 服务程序，利用栈溢出绕过 canary 并通过 ROP 读取目标文件。",
      }),
    ).toBe("binary");

    // Cloud category has been removed and falls back to default exploration unless pentest cues exist.
    expect(
      inferTaskCategory({
        origin: "审计目标系统暴露的 S3 bucket 对象存储与 IAM 权限配置。",
      }),
    ).toBeUndefined();

    expect(
      inferTaskCategory({
        origin: "进入内网横向多阶段攻防演练，通过跳板攻击域控靶机群。",
      }),
    ).toBe("pentest");

    // Dynamic upgrade from opaque description once binary ELF facts arrive.
    expect(
      inferTaskCategory({
        origin: "分析目标资产并获取受保护的凭据。",
        facts: [makeFact("recon/host-a", "下载可执行文件: ELF 64-bit LSB PIE, stripped")],
      }),
    ).toBe("binary");

    // Web SPA / FastAPI apps whose frontend bundle description mentions "反编译" stay non-binary.
    expect(
      inferTaskCategory({
        origin: "一个代码安全审计 Agent：上传源码包并指定模型 API 地址。",
        facts: [
          makeFact(
            "recon/web-app",
            '入口为 Vite/React SPA，后端为 uvicorn (FastAPI)，/openapi.json 公开；反编译 assets/index-123.js 得 multipart/form-data 上传接口。',
          ),
        ],
      }),
    ).toBeUndefined();

    // Explicit meta.category takes precedence.
    expect(
      inferTaskCategory({
        meta: { category: "Web" },
        origin: "请分析可执行文件。",
      }),
    ).toBe("web");

    expect(isBinaryCategory("binary")).toBe(true);
    expect(isBinaryCategory("reverse")).toBe(true);
    expect(isBinaryCategory("pwn")).toBe(true);
    expect(isBinaryCategory("web")).toBe(false);
    expect(isBinaryCategory("cloud")).toBe(false);
  });

  it("uses unified binary coverage catalogue for binary, reverse, and pwn tasks", () => {
    for (const category of ["binary", "reverse", "pwn"]) {
      const report = computeCoverage({
        facts: [makeFact("recon/sample", "ELF 64-bit")],
        possibilities: [],
        goals: [goal],
        category,
      });
      expect(report.families).toHaveLength(BINARY_SURFACE_FAMILIES.length);
      const text = renderCoverageSection(report).join("\n");
      expect(text).toContain("核心机制与缺陷分析");
      expect(text).toContain("求解仿真与利用验证");
      expect(text).not.toContain("注入类");
      expect(text).not.toContain("横向与提权");
      expect(renderCoverageDiscipline(report).join("\n")).toContain("精确计算偏移");
    }
  });

  it("suppresses vollection CVE/port-scan bias in planner prompts for binary tasks", () => {
    const planPrompt = buildPlanPrompt(
      {
        taskId: "t1",
        taskTitle: "bin-01",
        category: "binary",
        goals: [goal],
        facts: [makeFact("__origin__", "分析自研执行机制可执行文件")],
        possibilities: [] as Possibility[],
        intelHints: ["使用 vollection 查询组件历史 CVE 与 PoC"],
        coverageSection: renderCoverageSection(
          computeCoverage({ facts: [], possibilities: [], category: "binary" }),
        ).join("\n"),
      },
      40,
    );

    expect(planPrompt).toContain("二进制安全主 Agent");
    expect(planPrompt).toContain("禁止再声明或派发 `vuln/known-cve`");
    expect(planPrompt).not.toContain("优先声明并派发 `vuln/known-cve`");
    expect(planPrompt).toContain("核心机制与缺陷分析");
  });
});
