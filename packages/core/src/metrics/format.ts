import type { ProjectMetrics, ProjectMetricsComparison } from "./project-metrics.ts";
import type { TaskOutlierReason } from "./task-metrics.ts";

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function usd(cost: number): string {
  return `$${cost.toFixed(4)}`;
}

function compactTokens(tokens: number): string {
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return `${Math.round(tokens)}`;
}

function signedUsd(cost: number): string {
  return `${cost >= 0 ? "+" : "-"}$${Math.abs(cost).toFixed(4)}`;
}

function signedTokens(tokens: number): string {
  return `${tokens >= 0 ? "+" : "-"}${compactTokens(Math.abs(tokens))}`;
}

function signedPct(ratio: number): string {
  return `${ratio >= 0 ? "+" : ""}${(ratio * 100).toFixed(1)}%`;
}

function duration(ms: number | null): string {
  if (ms === null) return "-";
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem}s`;
}

const REASON_LABELS: Record<TaskOutlierReason, string> = {
  high_waste_cost: "空跑浪费过高",
  duplicate_flag_submits: "重复提交 flag",
  repeated_timeouts: "多次超时",
  container_restarts: "容器重启",
  high_overhead: "控制面开销高",
  low_goodput: "关键路径占比低",
};

/** Render a ProjectMetrics report as Markdown (auto-adapts between USD cost and Token cost). */
export function formatProjectMetricsMarkdown(metrics: ProjectMetrics): string {
  const s = metrics.summary;
  const useUsd = s.hasUsdCost;
  const fmtBudget = (cost: number, tokens: number): string =>
    useUsd ? usd(cost) : `${compactTokens(tokens)} tok`;
  const budgetLabel = useUsd ? "成本" : "Token";

  const lines: string[] = [
    `# 项目评测报告: ${metrics.projectTitle} (\`${metrics.projectId}\`)`,
    "",
    `- 统计样本: ${s.evaluatedTasks}/${s.totalTasks} 题${s.excludedInfraTasks > 0 ? `（已排除 ${s.excludedInfraTasks} 题基建故障）` : ""}${s.excludedUnsolvedTasks > 0 ? `（已排除 ${s.excludedUnsolvedTasks} 题未解出，均值仅按已解出题计算；通关率仍按尝试题数 ${s.attemptedTasks} 计算）` : ""}${useUsd ? "" : "（Provider 未上报 USD 单价，自动以 Token 维度核算）"}`,
    `- 通关率: ${s.solvedTasks}/${s.attemptedTasks} (${pct(s.passRate)}) ｜ 无 Hint 通关率: ${s.unaidedSolvedTasks}/${s.attemptedTasks} (${pct(s.unaidedPassRate)})`,
    `- Flag 覆盖率: ${s.totalAcceptedFlags}/${s.totalExpectedFlags} (${pct(s.flagYieldRate)}) ｜ 重复提交: ${s.totalDuplicateFlagSubmits} 次`,
    `- 总${budgetLabel}: ${fmtBudget(s.totalCost, s.totalTokens)} ｜ 单位难度均耗: ${fmtBudget(s.avgCostPerDifficultyUnit, s.avgTokensPerDifficultyUnit)} ｜ 已解题中位消耗: ${
      useUsd
        ? s.medianCostPerSolvedTask !== null
          ? usd(s.medianCostPerSolvedTask)
          : "-"
        : s.medianTokensPerSolvedTask !== null
          ? `${compactTokens(s.medianTokensPerSolvedTask)} tok`
          : "-"
    }`,
    `- 四分法拆解: 关键路径 ${fmtBudget(s.winningLineCost, s.winningLineTokens)} (${pct(s.goodputCostRatio)}) / 有效探索 ${fmtBudget(s.productiveCost, s.productiveTokens)} / 空跑浪费 ${fmtBudget(s.wasteCost, s.wasteTokens)} / 控制面 ${fmtBudget(s.overheadCost, s.overheadTokens)}`,
    `- Cache 命中率: ${pct(s.cacheHitRate)} ｜ 有效 Subagent 率: ${pct(s.effectiveSubagentRate)} (${s.totalSubagentRuns} 次) ｜ 平均耗时: ${duration(s.avgWallClockMs)} ｜ 平均 TTFF: ${duration(s.avgTtffMs)}`,
    "",
    "## 按实际难度分桶",
    "",
    `| 难度档位 | 题数 | 通关率 | 均难度分 | 总${budgetLabel} | 单位难度均耗 | Goodput | 平均耗时 |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const bucket of metrics.byDifficultyTier) {
    lines.push(
      `| ${bucket.key} | ${bucket.taskCount} | ${pct(bucket.passRate)} | ${bucket.avgDifficultyScore.toFixed(2)} | ${fmtBudget(bucket.totalCost, bucket.totalTokens)} | ${fmtBudget(bucket.avgCostPerDifficultyUnit, bucket.avgTokensPerDifficultyUnit)} | ${pct(bucket.goodputCostRatio)} | ${duration(bucket.avgWallClockMs)} |`,
    );
  }

  if (metrics.outliers.length > 0) {
    lines.push(
      "",
      "## 低难度-高消耗 / 异常离群告警",
      "",
      `| 级别 | 题目 | 难度分(档) | 总${budgetLabel} | 单位难度均耗 | Goodput | 空跑浪费 | 主因 |`,
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
    );
    for (const alert of metrics.outliers) {
      const reasons = alert.reasons.map((r) => REASON_LABELS[r]).join("、");
      lines.push(
        `| ${alert.severity.toUpperCase()} | ${alert.title} | ${alert.difficultyScore.toFixed(1)} (${alert.difficultyTier}) | ${fmtBudget(alert.totalCost, alert.totalTokens)} | ${fmtBudget(alert.costPerDifficultyUnit, alert.tokensPerDifficultyUnit)} | ${pct(alert.goodputCostRatio)} | ${fmtBudget(alert.wasteCost, alert.wasteTokens)} | ${reasons} |`,
      );
    }
  }

  lines.push(
    "",
    `## 单题明细（按单位难度${budgetLabel}降序）`,
    "",
    `| 题目 | 状态 | Flag | 实际难度(跳/Fact) | 总${budgetLabel} | 单位难度 | Goodput | 空跑浪费 | 耗时 | TTFF | 重复提Flag |`,
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const task of metrics.tasks) {
    const hops = task.difficulty.estimated
      ? `${task.difficulty.currentMaxCausalDepth}*`
      : `${task.difficulty.criticalPathHops}`;
    lines.push(
      `| ${task.title} | ${task.solved ? (task.usedHint ? "PASS(hint)" : "PASS") : task.status} | ${task.acceptedFlagCount}/${task.expectedFlagCount} | ${task.difficulty.difficultyScore.toFixed(1)} (${hops}/${task.difficulty.winningFactCount}) | ${fmtBudget(task.costBreakdown.totalCost, task.costBreakdown.totalTokens)} | ${fmtBudget(task.costBreakdown.costPerDifficultyUnit, task.costBreakdown.tokensPerDifficultyUnit)} | ${pct(task.costBreakdown.goodputCostRatio)} | ${fmtBudget(task.costBreakdown.wasteCost, task.costBreakdown.wasteTokens)} | ${duration(task.wallClockMs)} | ${duration(task.ttffMs)} | ${task.flagSubmitDuplicateCount} |`,
    );
  }

  return lines.join("\n");
}

/** Render a baseline vs candidate A/B comparison report as Markdown. */
export function formatComparisonMarkdown(cmp: ProjectMetricsComparison): string {
  const d = cmp.summaryDelta;
  const useUsd =
    d.totalCostDelta !== 0 || cmp.matchedTasks.some((m) => m.baseline.costBreakdown.hasUsdCost);
  const tokens = cmp.tokenSummary;
  const lines: string[] = [
    `# 评测对比: ${cmp.baselineTitle} → ${cmp.candidateTitle}`,
    "",
    `- 通关率变化: ${signedPct(d.passRateDelta)} ｜ 无 Hint 通关率变化: ${signedPct(d.unaidedPassRateDelta)}`,
    `- Flag 覆盖率变化: ${signedPct(d.flagYieldRateDelta)}`,
    useUsd
      ? `- 总成本变化: ${signedUsd(d.totalCostDelta)}${d.totalCostChangePct !== null ? ` (${signedPct(d.totalCostChangePct)})` : ""} ｜ 单位难度均价变化: ${signedUsd(d.avgCostPerDifficultyUnitDelta)}`
      : `- 总 Token 变化: ${signedTokens(d.totalTokensDelta)}${d.totalTokensChangePct !== null ? ` (${signedPct(d.totalTokensChangePct)})` : ""} ｜ 单位难度 Token 变化: ${signedTokens(d.avgTokensPerDifficultyUnitDelta)}`,
    `- Goodput 变化: ${signedPct(d.goodputCostRatioDelta)} ｜ 重复提交变化: ${d.duplicateFlagSubmitsDelta >= 0 ? "+" : ""}${d.duplicateFlagSubmitsDelta} ｜ 平均耗时变化: ${d.avgWallClockMsDelta >= 0 ? "+" : "-"}${duration(Math.abs(d.avgWallClockMsDelta))}`,
    `- Token 构成（匹配题合计）: Input ${compactTokens(tokens.baseline.input)} → ${compactTokens(tokens.candidate.input)} (${signedTokens(tokens.deltas.input)}) ｜ Output ${compactTokens(tokens.baseline.output)} → ${compactTokens(tokens.candidate.output)} (${signedTokens(tokens.deltas.output)}) ｜ Cached ${compactTokens(tokens.baseline.cached)} → ${compactTokens(tokens.candidate.cached)} (${signedTokens(tokens.deltas.cached)})`,
    `- 模型调用次数: ${tokens.baseline.calls} → ${tokens.candidate.calls} (${tokens.deltas.calls >= 0 ? "+" : ""}${tokens.deltas.calls}) ｜ Cache 命中率: ${pct(tokens.baseline.cacheHitRate)} → ${pct(tokens.candidate.cacheHitRate)} (${signedPct(tokens.deltas.cacheHitRateDelta)})`,
    cmp.baseline.excludeUnsolved || cmp.candidate.excludeUnsolved
      ? `- 已忽略未解出题目（baseline 排除 ${cmp.baseline.summary.excludedUnsolvedTasks} 题 / candidate 排除 ${cmp.candidate.summary.excludedUnsolvedTasks} 题）：Token 与成本均值只按已解出题计算，通关率仍按尝试题数计算`
      : "",
    "",
    `## 同题逐题对比 (${cmp.matchedTasks.length} 题)`,
    "",
    `| 题目 | Baseline → Candidate | Input Δ | Output Δ | Cached Δ | Total Δ | 调用次数 Δ | Cache 命中率 Δ | ${useUsd ? "成本变化 | " : ""}单位难度变化 | Goodput 变化 | 重复提交变化 |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ${useUsd ? "---: | " : ""}---: | ---: | ---: |`,
  ];

  for (const item of cmp.matchedTasks) {
    const statusText = `${item.baseline.solved ? "PASS" : item.baseline.status} → ${item.candidate.solved ? "PASS" : item.candidate.status}`;
    const td = item.tokenDeltas;
    const costCell = useUsd ? `${signedUsd(item.deltas.totalCostDelta)} | ` : "";
    lines.push(
      `| ${item.title} | ${statusText} | ${signedTokens(td.inputDelta)} | ${signedTokens(td.outputDelta)} | ${signedTokens(td.cachedDelta)} | ${signedTokens(item.deltas.totalTokensDelta)} | ${td.callsDelta >= 0 ? "+" : ""}${td.callsDelta} | ${signedPct(td.cacheHitRateDelta)} | ${costCell}${useUsd ? signedUsd(item.deltas.costPerDifficultyUnitDelta) : signedTokens(item.deltas.tokensPerDifficultyUnitDelta)} | ${signedPct(item.deltas.goodputCostRatioDelta)} | ${item.deltas.duplicateFlagSubmitsDelta >= 0 ? "+" : ""}${item.deltas.duplicateFlagSubmitsDelta} |`,
    );
  }

  return lines.join("\n");
}
