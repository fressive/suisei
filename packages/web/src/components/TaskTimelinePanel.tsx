import { useMemo, useRef, useState } from "react";
import {
  formatAssetComponent,
  getAssetDetails,
  isBreakthroughFact,
  type AgentRunSummary,
  type Fact,
  type FactSourceLink,
  type Task,
  type TaskGraph,
} from "../api.ts";
import type { TaskBudgetEvent } from "../api.ts";
import type { SelectedNode } from "../state.ts";
import {
  buildTaskDerivationTimeline,
  computeChecklistEstimate,
  formatTimelineDuration,
  formatTimelineTime,
  getPathToneColor,
  isTimelineNegativeFactPath,
  type TimelineExplorationItem,
  type TimelineItem,
  type TimelineSection,
} from "./timeline.ts";
import { formatCostUsd, formatTokensCompact } from "./TokenUsagePanel.tsx";
import { IconAgents, IconBolt, IconCheck, IconTimeline, IconWrench } from "./icons.tsx";
import { TextInput } from "./ui.tsx";

type TimelineFilterMode = "all" | "winning" | "positive";

interface TaskTimelinePanelProps {
  task: Task;
  graph: TaskGraph;
  agents: AgentRunSummary[];
  factSources: Record<string, FactSourceLink>;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  onJumpToAgentRun: (agentId: string) => void;
  onJumpToToolCall: (source: FactSourceLink) => void;
}

export function TaskTimelinePanel({
  task,
  graph,
  agents,
  factSources,
  selectedNode,
  onSelectNode,
  onJumpToAgentRun,
  onJumpToToolCall,
}: TaskTimelinePanelProps): React.ReactElement {
  const [filterMode, setFilterMode] = useState<TimelineFilterMode>("all");
  const [reverseOrder, setReverseOrder] = useState(false);
  const [search, setSearch] = useState("");
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const model = useMemo(
    () => buildTaskDerivationTimeline({ task, graph, agents, factSources }),
    [agents, factSources, graph, task],
  );

  const query = search.trim().toLowerCase();

  const matchesSearch = (item: TimelineItem): boolean => {
    if (!query) return true;
    const hay: string[] = [];
    if (item.kind === "setup") {
      for (const f of item.originFacts) hay.push(f.content, f.path);
      for (const a of item.assets) hay.push(a.name, getAssetDetails(a).product);
      for (const g of item.goals) hay.push(g.description);
    } else if (item.kind === "planner") {
      hay.push("planner", item.agent.model ?? "");
      for (const p of item.declaredPossibilities) hay.push(p.description, p.path);
    } else if (item.kind === "recover") {
      hay.push("recover", item.agent.id);
      for (const f of item.facts) hay.push(f.content, f.path);
    } else if (item.kind === "exploration") {
      hay.push(
        item.possibility.description,
        item.possibility.path,
        item.possibility.owner ?? "",
        item.agent?.id ?? "",
      );
      for (const f of item.sourceFacts) hay.push(f.content, f.path);
      for (const f of item.producedFacts) hay.push(f.content, f.path);
      if (item.sealedGoal) hay.push(item.sealedGoal.description);
    } else if (item.kind === "fact_event") {
      hay.push(item.fact.content, item.fact.path, item.asset?.name ?? "");
    } else if (item.kind === "goal_milestone") {
      hay.push(item.goal.description, item.evidenceFact?.content ?? "");
    } else if (item.kind === "supervisor") {
      hay.push("supervisor", item.agent.id);
    } else if (item.kind === "agent_misc") {
      hay.push(item.agent.kind, item.agent.id, item.agent.error ?? "");
      for (const f of item.facts) hay.push(f.content, f.path);
    } else if (item.kind === "budget_event") {
      hay.push(item.event.kind, item.event.reason, item.event.agentKey ?? "", "预算 加时 剩余");
    }
    return hay.some((entry) => entry.toLowerCase().includes(query));
  };

  const visibleSections = useMemo(() => {
    const filtered: TimelineSection[] = [];
    for (const sec of model.sections) {
      const items = sec.items.filter((item) => {
        if (filterMode === "winning" && !item.onWinningPath) return false;
        if (filterMode === "positive") {
          if (item.kind === "supervisor") return false;
          if (item.kind === "exploration" && item.isNegativeOnly) return false;
          if (item.kind === "fact_event" && item.isNegativeOrBlocked) return false;
          if (
            item.kind === "agent_misc" &&
            item.facts.length === 0 &&
            item.agent.status !== "running"
          ) {
            return false;
          }
        }
        return matchesSearch(item);
      });
      if (items.length === 0) continue;
      filtered.push({
        ...sec,
        items: reverseOrder ? [...items].reverse() : items,
      });
    }
    return reverseOrder ? [...filtered].reverse() : filtered;
  }, [filterMode, model.sections, query, reverseOrder]);

  const scrollToSection = (sectionId: string): void => {
    const el = scrollContainerRef.current?.querySelector(`[data-timeline-section="${sectionId}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const { stats } = model;

  return (
    <div className="suisei-card flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--color-border)]">
      {/* Summary & controls header */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--color-border)] bg-[var(--color-panel)]/80 px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--color-text)]">
              <IconTimeline size={13} className="text-[var(--color-accent)]" />
              <span>推导时间线</span>
            </span>
            <StatPill label="轮次" value={`${stats.roundCount}`} />
            <StatPill
              label="方向"
              value={`${stats.concludedCount}/${stats.explorationCount}`}
              sub={stats.runningCount > 0 ? `${stats.runningCount} 进行中` : undefined}
              tone={stats.runningCount > 0 ? "var(--color-warn)" : undefined}
            />
            <StatPill
              label="线索"
              value={`+${stats.positiveFactCount}`}
              sub={
                stats.negativeFactCount > 0 || stats.dynamicFactCount > 0
                  ? [
                      stats.negativeFactCount > 0 ? `-${stats.negativeFactCount}排除` : "",
                      stats.dynamicFactCount > 0 ? `${stats.dynamicFactCount}动态` : "",
                    ]
                      .filter(Boolean)
                      .join(" ")
                  : undefined
              }
              tone="var(--color-accent)"
            />
            {stats.winningStepCount > 0 && (
              <StatPill
                label="关键链"
                value={`${stats.winningStepCount} 步`}
                tone="var(--color-ok)"
              />
            )}
          </div>

          {/* Sort order toggle */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setReverseOrder((prev) => !prev)}
              className="cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]/80 px-2 py-1 font-mono text-[10px] text-[var(--color-muted)] transition-colors hover:border-[var(--color-muted)]/60 hover:text-[var(--color-text)]"
              title="切换时间顺序"
            >
              {reverseOrder ? "倒序 · 最新优先 ↓" : "正序 · 因果推演 ↑"}
            </button>
          </div>
        </div>

        {/* Filters + Search + Round jumps */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "全部过程" },
                { id: "positive", label: "仅看突破/线索" },
                {
                  id: "winning",
                  label:
                    stats.satisfiedGoalCount > 0
                      ? `★ 关键推导链 (${stats.winningStepCount})`
                      : "★ 关键推导链",
                },
              ] as const
            ).map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => setFilterMode(btn.id)}
                className={`cursor-pointer rounded border px-2 py-0.5 text-[10px] transition-colors ${
                  filterMode === btn.id
                    ? btn.id === "winning"
                      ? "border-[var(--color-ok)]/60 bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                      : "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]/60 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                {btn.label}
              </button>
            ))}

            {visibleSections.length > 1 && (
              <div className="ml-1 hidden flex-wrap items-center gap-1 border-l border-[var(--color-border)] pl-2 md:flex">
                {visibleSections.map((sec) => (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => scrollToSection(sec.id)}
                    className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                      sec.hasWinningItem
                        ? "border border-[var(--color-ok)]/35 bg-[var(--color-ok)]/10 text-[var(--color-ok)] hover:bg-[var(--color-ok)]/20"
                        : "border border-[var(--color-border)]/70 bg-[var(--color-bg)]/50 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {sec.round === 0 ? "初始" : sec.round !== null ? `R${sec.round}` : "补充"}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="w-full sm:w-52">
            <TextInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索方向、path、Fact…"
              className="!py-1 !text-[11px]"
            />
          </div>
        </div>
      </div>

      {/* Main vertical timeline scroll area */}
      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5 sm:py-4">
        {visibleSections.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--color-muted)]">
            <IconTimeline size={20} className="opacity-45" />
            <p>
              {filterMode === "winning" && stats.satisfiedGoalCount === 0
                ? "尚无已达成的 Goal，暂时无法标定关键成功推导链。请切换「全部过程」查看当前探索进展。"
                : "当前筛选条件下暂无推导事件。"}
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {visibleSections.map((section) => (
              <section
                key={section.id}
                data-timeline-section={section.id}
                className="space-y-2.5"
              >
                {/* Round / phase sticky header */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 px-3 py-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-[var(--color-bg)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--color-text)]">
                      {section.label}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                      {formatTimelineTime(section.startedAt)}
                    </span>
                    {section.hasWinningItem && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-ok)]/40 bg-[var(--color-ok)]/12 px-2 py-0.5 font-mono text-[9px] text-[var(--color-ok)]">
                        <IconCheck size={9} />
                        <span>含关键突破链</span>
                      </span>
                    )}
                  </div>
                  {(section.totalTokens > 0 || section.totalDurationMs > 0) && (
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                      {section.totalDurationMs > 0 && (
                        <span>{formatTimelineDuration(section.totalDurationMs)}</span>
                      )}
                      {section.totalTokens > 0 && (
                        <span>{formatTokensCompact(section.totalTokens)} tok</span>
                      )}
                      {section.totalCostUsd > 0 && (
                        <span className="text-[var(--color-text)]">
                          {formatCostUsd(section.totalCostUsd)}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* Vertical timeline spine */}
                <div className="relative ml-2.5 space-y-2.5 border-l-2 border-[var(--color-border)]/80 pl-4 sm:ml-3.5 sm:pl-5">
                  {section.items.map((item) => (
                    <TimelineItemCard
                      key={item.id}
                      item={item}
                      factSources={factSources}
                      selectedNode={selectedNode}
                      onSelectNode={onSelectNode}
                      onJumpToAgentRun={onJumpToAgentRun}
                      onJumpToToolCall={onJumpToToolCall}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function StatPill({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: string;
}): React.ReactElement {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)]/80 bg-[var(--color-bg)]/65 px-2 py-0.5 font-mono text-[10px] tabular-nums">
      <span className="text-[var(--color-muted)]">{label}</span>
      <strong style={tone ? { color: tone } : undefined} className="text-[var(--color-text)]">
        {value}
      </strong>
      {sub && <span className="text-[9px] text-[var(--color-muted)]">({sub})</span>}
    </span>
  );
}

const BUDGET_EVENT_LABELS: Record<TaskBudgetEvent["kind"], string> = {
  soft_mercy_renew: "软预算续期",
  soft_budget_exhausted: "软预算耗尽",
  hard_budget_exhausted: "硬预算耗尽",
  agent_lease_renew: "进展租约续期",
  agent_mercy_grant: "Mercy 宽限",
  agent_lease_expired: "租约到期",
};

function nodeDotColor(item: TimelineItem): string {
  if (item.kind === "goal_milestone") return "var(--color-ok)";
  if (item.onWinningPath) return "var(--color-ok)";
  switch (item.kind) {
    case "setup":
      return "var(--color-accent)";
    case "recover":
      return "var(--color-warn)";
    case "planner":
      return "var(--color-accent)";
    case "exploration":
      return item.status === "concluded"
        ? item.hasPositiveOutcome
          ? "var(--color-accent)"
          : "var(--color-muted)"
        : item.status === "running"
          ? "var(--color-warn)"
          : item.status === "failed" || item.status === "timeout"
            ? "var(--color-danger, #ef4444)"
            : "var(--color-muted)";
    case "fact_event":
      return item.isNegativeOrBlocked ? "var(--color-muted)" : "var(--color-accent)";
    case "budget_event":
      return item.isGrant ? "var(--color-warn)" : "var(--color-danger, #ef4444)";
    case "supervisor":
    case "agent_misc":
      return "var(--color-muted)";
  }
}

function TimelineItemCard({
  item,
  factSources,
  selectedNode,
  onSelectNode,
  onJumpToAgentRun,
  onJumpToToolCall,
}: {
  item: TimelineItem;
  factSources: Record<string, FactSourceLink>;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  onJumpToAgentRun: (agentId: string) => void;
  onJumpToToolCall: (source: FactSourceLink) => void;
}): React.ReactElement {
  const dotColor = nodeDotColor(item);
  const winningBorder =
    item.onWinningPath && item.kind !== "setup"
      ? "border-[var(--color-ok)]/45 bg-[var(--color-ok)]/5"
      : "border-[var(--color-border)] bg-[var(--color-bg)]/55";

  return (
    <div className="relative">
      {/* Timeline rail node dot */}
      <span
        className={`absolute top-3 -left-[22px] h-2.5 w-2.5 rounded-full border-2 border-[var(--color-panel)] sm:-left-[26px] ${
          item.kind === "exploration" && item.status === "running" ? "animate-pulse" : ""
        }`}
        style={{ backgroundColor: dotColor }}
      />

      {item.kind === "setup" && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-wide text-[var(--color-accent)]">
              TASK INIT · 靶标与目标设定
            </span>
            <span className="font-mono text-[10px] text-[var(--color-muted)]">
              {formatTimelineTime(item.timestamp)}
            </span>
          </div>

          {item.originFacts.length > 0 && (
            <div className="space-y-1">
              {item.originFacts.map((fact) => (
                <FactChipRow
                  key={fact.id}
                  fact={fact}
                  selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
                  onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
                />
              ))}
            </div>
          )}

          {item.assets.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--color-muted)]">初始资产:</span>
              {item.assets.map((asset) => {
                const fp = getAssetDetails(asset);
                const selected = selectedNode?.kind === "asset" && selectedNode.id === asset.id;
                return (
                  <button
                    key={asset.id}
                    type="button"
                    onClick={() => onSelectNode({ kind: "asset", id: asset.id })}
                    className={`cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                      selected
                        ? "border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                        : "border-[var(--color-border)] bg-[var(--color-panel-2)]/50 text-[var(--color-text)] hover:border-[var(--color-accent)]/50"
                    }`}
                  >
                    {asset.name}
                    {fp.product ? ` · ${fp.product}${fp.version ? ` ${fp.version}` : ""}` : ""}
                    {fp.components.length > 0
                      ? ` (${fp.components.map(formatAssetComponent).slice(0, 2).join(", ")})`
                      : ""}
                  </button>
                );
              })}
            </div>
          )}

          {item.goals.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-[var(--color-muted)]">目标 Goal:</span>
              {item.goals.map((goal) => (
                <button
                  key={goal.id}
                  type="button"
                  onClick={() => onSelectNode({ kind: "goal", id: goal.id })}
                  className={`cursor-pointer rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                    goal.satisfied
                      ? "border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 text-[var(--color-ok)]"
                      : "border-[var(--color-border)] bg-[var(--color-panel-2)]/40 text-[var(--color-text)] hover:border-[var(--color-accent)]/50"
                  }`}
                >
                  {goal.satisfied ? "✓ " : "○ "}
                  {goal.description}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {item.kind === "recover" && (
        <div className="rounded-lg border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/8 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--color-warn)]">
                RECOVER · 状态恢复
              </span>
              <span className="text-[11px] text-[var(--color-text)]">
                恢复运行态前置状态 ({item.facts.length} 条记录)
              </span>
            </div>
            <AgentMetaChip agent={item.agent} onJump={() => onJumpToAgentRun(item.agent.id)} />
          </div>
          {item.facts.length > 0 && (
            <div className="mt-2 space-y-1">
              {item.facts.map((fact) => (
                <FactChipRow
                  key={fact.id}
                  fact={fact}
                  source={factSources[fact.id] ?? null}
                  selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
                  onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
                  onJumpToToolCall={onJumpToToolCall}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {item.kind === "planner" && (
        <div className={`rounded-lg border p-2.5 text-xs ${winningBorder}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/12 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--color-accent)]">
                PLANNER 规划
              </span>
              <span className="text-[11px] text-[var(--color-text)]">
                {item.declaredPossibilities.length > 0
                  ? `声明 ${item.declaredPossibilities.length} 个探索方向`
                  : "评估图谱并调度既有方向"}
              </span>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {formatTimelineTime(item.timestamp)}
              </span>
            </div>
            <AgentMetaChip agent={item.agent} onJump={() => onJumpToAgentRun(item.agent.id)} />
          </div>

          {item.declaredPossibilities.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {item.declaredPossibilities.map((p) => {
                const est = computeChecklistEstimate(p.costProfile);
                const selected = selectedNode?.kind === "possibility" && selectedNode.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => onSelectNode({ kind: "possibility", id: p.id })}
                    title={p.description}
                    className={`max-w-full cursor-pointer truncate rounded border px-2 py-0.5 text-left font-mono text-[10px] transition-colors ${
                      selected
                        ? "border-[var(--color-accent)] bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                        : "border-[var(--color-border)] bg-[var(--color-panel-2)]/50 text-[var(--color-text)] hover:border-[var(--color-accent)]/50"
                    }`}
                  >
                    #{p.seq} {p.path || "general"}
                    {est !== null ? ` · cost≈${est.toFixed(1)}` : ""}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {item.kind === "exploration" && (
        <ExplorationStepCard
          item={item}
          factSources={factSources}
          selectedNode={selectedNode}
          onSelectNode={onSelectNode}
          onJumpToAgentRun={onJumpToAgentRun}
          onJumpToToolCall={onJumpToToolCall}
        />
      )}

      {item.kind === "supervisor" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/40 px-2.5 py-1.5 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-1.5 py-0.2 font-mono text-[9px] text-[var(--color-muted)]">
              SUPERVISOR 巡检
            </span>
            <span className="font-mono text-[10px] text-[var(--color-muted)]">
              {formatTimelineTime(item.timestamp)}
            </span>
          </div>
          <AgentMetaChip agent={item.agent} onJump={() => onJumpToAgentRun(item.agent.id)} />
        </div>
      )}

      {item.kind === "fact_event" && (
        <div className={`rounded-lg border p-2.5 text-xs ${winningBorder}`}>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-1.5 py-0.2 font-mono text-[9px] text-[var(--color-accent)]">
                外部 / 自动线索
              </span>
              {item.onWinningPath && (
                <span className="rounded border border-[var(--color-ok)]/40 bg-[var(--color-ok)]/12 px-1.5 py-0.2 font-mono text-[9px] text-[var(--color-ok)]">
                  ★ 关键推导
                </span>
              )}
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {formatTimelineTime(item.timestamp)}
              </span>
            </div>
            {item.asset && (
              <button
                type="button"
                onClick={() => onSelectNode({ kind: "asset", id: item.asset!.id })}
                className="cursor-pointer font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-accent)]"
              >
                资产: {item.asset.name}
              </button>
            )}
          </div>
          <FactChipRow
            fact={item.fact}
            source={item.source}
            selected={selectedNode?.kind === "fact" && selectedNode.id === item.fact.id}
            onSelect={() => onSelectNode({ kind: "fact", id: item.fact.id })}
            onJumpToToolCall={onJumpToToolCall}
          />
        </div>
      )}

      {item.kind === "goal_milestone" && (
        <div className="rounded-lg border border-[var(--color-ok)]/55 bg-[var(--color-ok)]/12 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-ok)]/50 bg-[var(--color-ok)]/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-ok)]">
                <IconCheck size={10} />
                <span>GOAL 达成里程碑</span>
              </span>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {formatTimelineTime(item.timestamp)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onSelectNode({ kind: "goal", id: item.goal.id })}
              className="cursor-pointer font-mono text-[10px] text-[var(--color-ok)] hover:underline"
            >
              查看 Goal 详情 →
            </button>
          </div>
          <p className="mt-1.5 text-xs font-medium text-[var(--color-text)]">
            {item.goal.description}
          </p>
          {item.evidenceFact && (
            <div className="mt-2">
              <FactChipRow
                fact={item.evidenceFact}
                source={factSources[item.evidenceFact.id] ?? null}
                selected={selectedNode?.kind === "fact" && selectedNode.id === item.evidenceFact.id}
                onSelect={() => onSelectNode({ kind: "fact", id: item.evidenceFact!.id })}
                onJumpToToolCall={onJumpToToolCall}
              />
            </div>
          )}
        </div>
      )}

      {item.kind === "budget_event" && (
        <div
          className={`rounded-lg border p-2.5 text-xs ${
            item.isGrant
              ? "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/5"
              : "border-[var(--color-danger,#ef4444)]/40 bg-[var(--color-danger,#ef4444)]/5"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase ${
                  item.isGrant
                    ? "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 text-[var(--color-warn)]"
                    : "border-[var(--color-danger,#ef4444)]/40 bg-[var(--color-danger,#ef4444)]/10 text-[var(--color-danger,#ef4444)]"
                }`}
              >
                {BUDGET_EVENT_LABELS[item.event.kind]}
              </span>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {formatTimelineTime(item.timestamp)}
              </span>
              {item.event.grantedMs > 0 && (
                <span className="font-mono text-[10px] font-semibold text-[var(--color-warn)]">
                  +{formatTimelineDuration(item.event.grantedMs)}
                </span>
              )}
              {item.event.agentKey && (
                <span className="font-mono text-[9px] text-[var(--color-muted)]">
                  {item.event.agentKey.slice(0, 10)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 font-mono text-[9px] text-[var(--color-muted)] tabular-nums">
              <span title="该事件发生后剩余的软时间预算">
                软剩余{" "}
                <strong className="text-[var(--color-text)]">
                  {item.event.remainingSoftMs === null
                    ? "—"
                    : formatTimelineDuration(item.event.remainingSoftMs)}
                </strong>
              </span>
              <span title="该事件发生后剩余的硬时间预算">
                硬剩余{" "}
                <strong className="text-[var(--color-text)]">
                  {item.event.remainingHardMs === null
                    ? "—"
                    : formatTimelineDuration(item.event.remainingHardMs)}
                </strong>
              </span>
            </div>
          </div>
          {item.event.reason && (
            <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
              {item.event.reason}
            </p>
          )}
        </div>
      )}
      {item.kind === "agent_misc" && (
        <div className={`rounded-lg border p-2.5 text-xs ${winningBorder}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--color-muted)]">
                {item.agent.kind}
              </span>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {formatTimelineTime(item.timestamp)}
              </span>
              {item.agent.error && (
                <span className="truncate text-[10px] text-[var(--color-danger,#ef4444)]">
                  {item.agent.error}
                </span>
              )}
            </div>
            <AgentMetaChip agent={item.agent} onJump={() => onJumpToAgentRun(item.agent.id)} />
          </div>
          {item.facts.length > 0 && (
            <div className="mt-2 space-y-1">
              {item.facts.map((fact) => (
                <FactChipRow
                  key={fact.id}
                  fact={fact}
                  source={factSources[fact.id] ?? null}
                  selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
                  onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
                  onJumpToToolCall={onJumpToToolCall}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ExplorationStepCard({
  item,
  factSources,
  selectedNode,
  onSelectNode,
  onJumpToAgentRun,
  onJumpToToolCall,
}: {
  item: TimelineExplorationItem;
  factSources: Record<string, FactSourceLink>;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  onJumpToAgentRun: (agentId: string) => void;
  onJumpToToolCall: (source: FactSourceLink) => void;
}): React.ReactElement {
  const { possibility: p, agent } = item;
  const pathTone = getPathToneColor(p.path || "");
  const est = computeChecklistEstimate(p.costProfile);

  const statusMeta: Record<TimelineExplorationItem["status"], { label: string; color: string }> = {
    concluded: { label: "已结题", color: "var(--color-ok)" },
    running: { label: "探索中", color: "var(--color-warn)" },
    superseded: { label: "已替代", color: "var(--color-muted)" },
    failed: { label: "失败", color: "var(--color-danger, #ef4444)" },
    timeout: { label: "超时", color: "var(--color-warn)" },
    open: { label: "待派发", color: "var(--color-accent)" },
  };
  const sm = statusMeta[item.status];
  const isSelectedPos = selectedNode?.kind === "possibility" && selectedNode.id === p.id;

  return (
    <div
      className={`rounded-lg border p-3 text-xs transition-colors ${
        isSelectedPos
          ? "border-[var(--color-accent)] bg-[var(--color-panel-2)]/65"
          : item.onWinningPath
            ? "border-[var(--color-ok)]/50 bg-[var(--color-ok)]/6"
            : item.status === "superseded"
              ? "border-[var(--color-border)]/65 bg-[var(--color-bg)]/35 opacity-75"
              : "border-[var(--color-border)] bg-[var(--color-bg)]/60"
      }`}
    >
      {/* Card Header: Possibility badge + status + Agent jump */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="rounded-full px-1.5 py-0.2 font-mono text-[9px] font-medium"
            style={{
              color: sm.color,
              border: `1px solid color-mix(in srgb, ${sm.color} 38%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${sm.color} 10%, transparent)`,
            }}
          >
            {sm.label}
          </span>
          <span
            className="rounded px-1.5 py-0.2 font-mono text-[10px]"
            style={{
              color: pathTone,
              border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
            }}
          >
            {p.path || "general"}
          </span>
          <span className="font-mono text-[10px] text-[var(--color-muted)]">#{p.seq}</span>
          {est !== null && (
            <span className="rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-1 py-0.2 font-mono text-[9px] text-[var(--color-accent)]">
              cost≈{est.toFixed(1)}
            </span>
          )}
          {item.onWinningPath && (
            <span className="inline-flex items-center gap-0.5 rounded border border-[var(--color-ok)]/45 bg-[var(--color-ok)]/15 px-1.5 py-0.2 font-mono text-[9px] text-[var(--color-ok)]">
              <IconBolt size={9} />
              <span>关键推导</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[10px] text-[var(--color-muted)]">
            {formatTimelineTime(item.timestamp)}
          </span>
          {agent && (
            <AgentMetaChip agent={agent} onJump={() => onJumpToAgentRun(agent.id)} />
          )}
        </div>
      </div>

      {/* Step 1: Source facts (Prerequisites) */}
      {item.sourceFacts.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1 text-[10px] text-[var(--color-muted)]">
          <span className="shrink-0">依据前提:</span>
          {item.sourceFacts.map((sf) => (
            <button
              key={sf.id}
              type="button"
              title={sf.content}
              onClick={() => onSelectNode({ kind: "fact", id: sf.id })}
              className="max-w-xs cursor-pointer truncate rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)] hover:border-[var(--color-accent)]/60"
            >
              #{sf.seq} {sf.path}
            </button>
          ))}
        </div>
      )}

      {/* Step 2: Direction description */}
      <button
        type="button"
        onClick={() => onSelectNode({ kind: "possibility", id: p.id })}
        className="mt-1.5 w-full cursor-pointer text-left"
      >
        <p className="text-[12px] font-medium leading-relaxed text-[var(--color-text)] hover:text-[var(--color-accent)]">
          → {p.description}
        </p>
      </button>

      {/* Error / stop detail if agent failed without outputs */}
      {agent?.error && (
        <div className="mt-1.5 rounded border border-[var(--color-danger,#ef4444)]/35 bg-[var(--color-danger,#ef4444)]/10 px-2 py-1 font-mono text-[10px] text-[var(--color-danger,#ef4444)]">
          {agent.error}
        </div>
      )}

      {/* Step 3: Produced Facts / Sealed Goal */}
      {(item.producedFacts.length > 0 || item.sealedGoal) && (
        <div className="mt-2 space-y-1 border-t border-[var(--color-border)]/60 pt-2">
          <div className="font-mono text-[9px] uppercase tracking-wide text-[var(--color-muted)]">
            推导产出 ({item.producedFacts.length + (item.sealedGoal ? 1 : 0)})
          </div>
          {item.producedFacts.map((fact) => (
            <FactChipRow
              key={fact.id}
              fact={fact}
              source={factSources[fact.id] ?? null}
              selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
              onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
              onJumpToToolCall={onJumpToToolCall}
            />
          ))}
          {item.sealedGoal && (
            <button
              type="button"
              onClick={() => onSelectNode({ kind: "goal", id: item.sealedGoal!.id })}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded border border-[var(--color-ok)]/45 bg-[var(--color-ok)]/12 px-2 py-1 text-left font-mono text-[10px] text-[var(--color-ok)] hover:bg-[var(--color-ok)]/20"
            >
              <span>★ 达成目标 Goal: {item.sealedGoal.description}</span>
              <span className="shrink-0">详情 →</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FactChipRow({
  fact,
  source = null,
  selected,
  onSelect,
  onJumpToToolCall,
}: {
  fact: Fact;
  source?: FactSourceLink | null;
  selected: boolean;
  onSelect: () => void;
  onJumpToToolCall?: (source: FactSourceLink) => void;
}): React.ReactElement {
  const pathTone = getPathToneColor(fact.path);
  const isNeg = isTimelineNegativeFactPath(fact.path);
  const breakthrough = isBreakthroughFact(fact);
  const hasToolTarget = Boolean(
    source && (source.toolCallId !== null || source.messageIndex !== null),
  );
  return (
    <div
      className={`flex items-start justify-between gap-2 rounded border px-2 py-1.5 transition-colors ${
        selected
          ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12"
          : breakthrough
            ? "border-[var(--color-warn)]/45 bg-[var(--color-warn)]/8 hover:border-[var(--color-warn)]/70"
            : isNeg
              ? "border-[var(--color-border)]/60 bg-[var(--color-panel-2)]/25 opacity-80"
              : "border-[var(--color-border)] bg-[var(--color-panel-2)]/40 hover:border-[var(--color-muted)]/60"
      }`}
    >
      <button type="button" onClick={onSelect} className="min-w-0 flex-1 cursor-pointer text-left">
        <div className="flex flex-wrap items-center gap-1.5">
          {breakthrough && (
            <span className="rounded border border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 px-1 py-0.2 font-mono text-[9px] font-semibold text-[var(--color-warn)]">
              ★ 突破
            </span>
          )}
          <span
            className="rounded px-1 py-0.2 font-mono text-[9px]"
            style={{
              color: pathTone,
              border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
            }}
          >
            {fact.path}
          </span>
          <span className="font-mono text-[9px] text-[var(--color-muted)]">#{fact.seq}</span>
          {fact.dynamic && (
            <span className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/12 px-1 py-0.2 font-mono text-[9px] text-[var(--color-warn)]">
              dynamic{fact.containerEpoch ? ` E${fact.containerEpoch}` : ""}
            </span>
          )}
        </div>
        <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-[var(--color-text)]">
          {fact.content}
        </p>
      </button>
      {source && onJumpToToolCall && (
        <button
          type="button"
          onClick={() => onJumpToToolCall(source)}
          title={`跳转到 ${source.toolName ?? "Agent"} 执行记录`}
          className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] transition-colors ${
            hasToolTarget
              ? "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 text-[var(--color-warn)] hover:bg-[var(--color-warn)]/20"
              : "border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/20"
          }`}
        >
          {hasToolTarget ? <IconWrench size={9} /> : <IconAgents size={9} />}
          <span>{hasToolTarget ? `${source.toolName ?? "tool"} →` : "日志 →"}</span>
        </button>
      )}
    </div>
  );
}

function AgentMetaChip({
  agent,
  onJump,
}: {
  agent: AgentRunSummary;
  onJump: () => void;
}): React.ReactElement {
  const dur = formatTimelineDuration(agent.durationMs);
  const tokens = agent.tokenUsage?.total.totalTokens ?? agent.totalTokens ?? 0;
  const cost = agent.tokenUsage?.total.cost ?? 0;
  return (
    <button
      type="button"
      onClick={onJump}
      title={`查看 ${agent.id} 完整对话与工具轨迹`}
      className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-muted)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-accent)] tabular-nums"
    >
      <IconAgents size={9} />
      <span>{agent.kind === "subagent" ? `${agent.id.slice(0, 10)}` : agent.kind}</span>
      {agent.toolCallCount > 0 && <span>{agent.toolCallCount} calls</span>}
      {dur && <span>{dur}</span>}
      {tokens > 0 && <span>{formatTokensCompact(tokens)}</span>}
      {cost > 0 && <span className="text-[var(--color-text)]">{formatCostUsd(cost)}</span>}
      <span>→</span>
    </button>
  );
}
