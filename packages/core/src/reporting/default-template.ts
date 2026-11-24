import type { Project, ProjectSettings, Task } from "../types.ts";

/** Built-in default Markdown report template used when a Project does not define `reportTemplate`. */
export const DEFAULT_REPORT_TEMPLATE = `# {{taskTitle}} 渗透测试报告

## 1. 任务概况
- **项目**：{{projectTitle}}
- **任务**：{{taskTitle}} (\`{{taskId}}\`)
- **完成状态**：{{taskStatus}}
- **目标完成情况**：{{goalSummary}}

## 2. 目标达成与关键攻击路径
按因果推导顺序梳理从初始入口到达成各 Goal 的完整攻击链（每一步注明前置条件、利用手法与产出证据）。

## 3. 详细利用步骤与复现证据
分阶段列出关键探测命令、HTTP 请求/Payload、提权或横向移动过程及核心返回结果。

## 4. 关键资产、凭据与 Flag 清单
汇总本次突破涉及的有效目标地址、服务指纹、已验证凭据以及平台已验收的 Flag / 成果。

## 5. 风险点与修复建议
针对利用链上命中的根因漏洞与错误配置给出可落地的安全加固建议。
`;

/** Resolve the effective Markdown template for a Task (override -> project -> built-in default). */
export function resolveReportTemplate(
  projectSettings?: ProjectSettings,
  templateOverride?: string,
): string {
  const customOverride = templateOverride?.trim();
  if (customOverride) return customOverride;
  const projectTemplate = projectSettings?.reportTemplate?.trim();
  if (projectTemplate) return projectTemplate;
  return DEFAULT_REPORT_TEMPLATE;
}

/**
 * Determine whether ReportAgent should automatically run when `task` finishes.
 * Explicit `task.meta.generateReport` overrides `project.settings.autoReportEnabled`.
 */
export function shouldAutoGenerateReport(
  task: Pick<Task, "meta">,
  project?: Pick<Project, "settings">,
): boolean {
  if (typeof task.meta?.generateReport === "boolean") {
    return task.meta.generateReport;
  }
  return Boolean(project?.settings?.autoReportEnabled);
}
