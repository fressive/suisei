import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isBreakthroughFact,
  type AgentKind,
  type AgentMessageBlock,
  type AgentRunDetail,
  type AgentRunStatus,
  type AgentRunSummary,
  type AgentTranscriptMessage,
  type ModelCatalogEntry,
} from "../api.ts";
import type { FocusedToolCall, SelectedNode } from "../state.ts";
import {
  EMPTY_TOKEN_SUMMARY,
  formatTokensCompact,
  mergeTokenUsageSummaries,
  TokenSummaryInline,
} from "./TokenUsagePanel.tsx";
import { Button } from "./ui.tsx";
import {
  IconAgents,
  IconBolt,
  IconBrain,
  IconMessage,
  IconPlus,
  IconRefresh,
  IconStop,
  IconWrench,
} from "./icons.tsx";

interface AgentsPanelProps {
  taskId: string;
  agents: AgentRunSummary[];
  loading: boolean;
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string | null) => void;
  onRefresh: () => void;
  onLocateGraphNode?: (node: NonNullable<SelectedNode>) => void;
  focusedToolCall?: FocusedToolCall | null;
  liveRevision?: number;
  models?: ModelCatalogEntry[] | undefined;
  defaultAgentModel?: string | undefined;
  onManualAgentStarted?: (agentId: string) => void;
  onError?: (message: string | null) => void;
}

type TranscriptFilter = "all" | "messages" | "thinking" | "tools";
type AgentStatusFilter = "all" | AgentRunStatus;

interface AgentTreeNode {
  agent: AgentRunSummary;
  depth: number;
  parent: AgentRunSummary | null;
}

const AGENT_STATUS_META: Record<AgentRunStatus, { label: string; color: string; pulse?: boolean }> =
  {
    running: { label: "running", color: "var(--color-ok)", pulse: true },
    completed: { label: "completed", color: "var(--color-accent)" },
    failed: { label: "failed", color: "var(--color-danger)" },
    timeout: { label: "timeout", color: "var(--color-warn)" },
  };

const AGENT_KIND_META: Record<AgentKind, { label: string; color: string }> = {
  planner: { label: "Planner", color: "#a78bfa" },
  summarizer: { label: "Summarizer", color: "#38bdf8" },
  supervisor: { label: "Supervisor", color: "#fbbf24" },
  subagent: { label: "Subagent", color: "var(--color-accent)" },
  judge: { label: "Judge", color: "#34d399" },
  reporter: { label: "Report", color: "#f472b6" },
  manual: { label: "人工", color: "#fb923c" },
  recover: { label: "Recover", color: "#2dd4bf" },
};

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

function formatClock(isoOrMs: string | number | null | undefined): string {
  if (!isoOrMs) return "—";
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return String(isoOrMs);
  return d.toLocaleTimeString();
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function buildAgentTree(agents: AgentRunSummary[]): AgentTreeNode[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const childrenMap = new Map<string, AgentRunSummary[]>();
  const roots: AgentRunSummary[] = [];

  for (const agent of agents) {
    if (agent.parentAgentId && byId.has(agent.parentAgentId) && agent.parentAgentId !== agent.id) {
      const list = childrenMap.get(agent.parentAgentId) ?? [];
      list.push(agent);
      childrenMap.set(agent.parentAgentId, list);
    } else {
      roots.push(agent);
    }
  }

  const visited = new Set<string>();
  const flattened: AgentTreeNode[] = [];

  const visit = (agent: AgentRunSummary, depth: number): void => {
    if (visited.has(agent.id)) return;
    visited.add(agent.id);
    const parent = agent.parentAgentId ? (byId.get(agent.parentAgentId) ?? null) : null;
    flattened.push({ agent, depth, parent });
    const children = childrenMap.get(agent.id) ?? [];
    for (const child of children) {
      visit(child, depth + 1);
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }
  for (const agent of agents) {
    if (!visited.has(agent.id)) {
      visit(agent, 0);
    }
  }

  return flattened;
}

export function AgentsPanel({
  taskId,
  agents,
  loading,
  selectedAgentId,
  onSelectAgent,
  onRefresh,
  onLocateGraphNode,
  focusedToolCall = null,
  liveRevision = 0,
  models,
  defaultAgentModel,
  onManualAgentStarted,
  onError,
}: AgentsPanelProps): React.ReactElement {
  const [statusFilter, setStatusFilter] = useState<AgentStatusFilter>("all");
  const [transcriptFilter, setTranscriptFilter] = useState<TranscriptFilter>("all");
  const [expandThinking, setExpandThinking] = useState(false);
  const [expandTools, setExpandTools] = useState(false);
  const [expandPrompts, setExpandPrompts] = useState(false);
  const [expandContext, setExpandContext] = useState(false);
  const [detail, setDetail] = useState<AgentRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [missingTargetNotice, setMissingTargetNotice] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [manualPrompt, setManualPrompt] = useState("");
  const [manualModel, setManualModel] = useState("");
  const [includeContext, setIncludeContext] = useState(true);
  const [manualLaunching, setManualLaunching] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [stoppingAgentId, setStoppingAgentId] = useState<string | null>(null);
  const transcriptContainerRef = useRef<HTMLDivElement>(null);
  const lastFilterSyncKeyRef = useRef(0);
  const lastHandledJumpKeyRef = useRef(0);

  useEffect(() => {
    setComposerOpen(false);
    setManualPrompt("");
    setManualError(null);
  }, [taskId]);

  const selectableModels = useMemo(() => {
    const list = models ?? [];
    const authed = list.filter((m) => m.hasAuth);
    return authed.length > 0 ? authed : list;
  }, [models]);

  const treeNodes = useMemo(() => buildAgentTree(agents), [agents]);

  const filteredTree = useMemo(() => {
    if (statusFilter === "all") return treeNodes;
    return treeNodes.filter((node) => node.agent.status === statusFilter);
  }, [statusFilter, treeNodes]);

  // Auto-select the first visible or running agent when none is chosen.
  useEffect(() => {
    if (agents.length === 0) return;
    if (selectedAgentId && agents.some((a) => a.id === selectedAgentId)) return;
    const running = agents.find((a) => a.status === "running");
    onSelectAgent((running ?? agents[0])!.id);
  }, [agents, onSelectAgent, selectedAgentId]);

  const fetchDetail = useCallback(
    async (agentId: string, silent = false) => {
      if (!silent) {
        setDetailLoading(true);
      }
      setDetailError(null);
      try {
        const res = await api.taskAgent(taskId, agentId);
        setDetail(res);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) {
          setDetailLoading(false);
        }
      }
    },
    [taskId],
  );

  useEffect(() => {
    if (!selectedAgentId) {
      setDetail(null);
      return;
    }
    void fetchDetail(selectedAgentId, false);
  }, [fetchDetail, selectedAgentId]);

  // Keep detail synchronized smoothly when SSE `agent_updated` bumps liveRevision.
  useEffect(() => {
    if (!selectedAgentId || liveRevision === 0) return;
    void fetchDetail(selectedAgentId, true);
  }, [fetchDetail, liveRevision, selectedAgentId]);

  const activeAgent = detail?.agent ?? null;
  const activeFocusedTarget =
    focusedToolCall && activeAgent && focusedToolCall.agentId === activeAgent.id
      ? focusedToolCall
      : null;

  useEffect(() => {
    if (!focusedToolCall) {
      setMissingTargetNotice(null);
      return;
    }
    if (lastFilterSyncKeyRef.current === focusedToolCall.requestKey) return;
    lastFilterSyncKeyRef.current = focusedToolCall.requestKey;
    setMissingTargetNotice(null);
    const hasToolLocator =
      focusedToolCall.toolCallId !== null || focusedToolCall.messageIndex !== null;
    if (hasToolLocator && (transcriptFilter === "messages" || transcriptFilter === "thinking")) {
      setTranscriptFilter("all");
    }
  }, [focusedToolCall, transcriptFilter]);

  useEffect(() => {
    setMissingTargetNotice(null);
    setExpandContext(false);
  }, [selectedAgentId]);

  useEffect(() => {
    if (!activeFocusedTarget || !activeAgent) return;
    if (lastHandledJumpKeyRef.current === activeFocusedTarget.requestKey) return;

    const hasToolLocator =
      activeFocusedTarget.toolCallId !== null || activeFocusedTarget.messageIndex !== null;
    if (!hasToolLocator) {
      lastHandledJumpKeyRef.current = activeFocusedTarget.requestKey;
      setMissingTargetNotice(null);
      return;
    }

    if (transcriptFilter !== "all" && transcriptFilter !== "tools") {
      return;
    }

    const container = transcriptContainerRef.current;
    if (!container) return;

    let targetEl: Element | undefined;
    if (activeFocusedTarget.toolCallId) {
      const candidates = Array.from(container.querySelectorAll("[data-tool-call-id]"));
      targetEl = candidates.find(
        (el) => el.getAttribute("data-tool-call-id") === activeFocusedTarget.toolCallId,
      );
    } else if (
      activeFocusedTarget.messageIndex !== null &&
      activeFocusedTarget.blockIndex !== null
    ) {
      const locator = `${activeFocusedTarget.messageIndex}:${activeFocusedTarget.blockIndex}`;
      const candidates = Array.from(container.querySelectorAll("[data-tool-locator]"));
      targetEl = candidates.find((el) => el.getAttribute("data-tool-locator") === locator);
    }

    if (targetEl) {
      lastHandledJumpKeyRef.current = activeFocusedTarget.requestKey;
      setMissingTargetNotice(null);
      const scrollNode = targetEl;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => {
          if (typeof scrollNode.scrollIntoView === "function") {
            scrollNode.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        });
      } else if (typeof scrollNode.scrollIntoView === "function") {
        scrollNode.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return;
    }

    if (!detailLoading) {
      lastHandledJumpKeyRef.current = activeFocusedTarget.requestKey;
      setMissingTargetNotice(
        `未在当前保存的对话片段中找到 Tool Call${
          activeFocusedTarget.toolCallId ? ` (${activeFocusedTarget.toolCallId})` : ""
        }，可能因单次运行日志超过 128 KB 已被早期截断。`,
      );
    }
  }, [activeAgent, activeFocusedTarget, detailLoading, transcriptFilter]);

  const counts = useMemo(() => {
    let planners = 0;
    let summarizers = 0;
    let supervisors = 0;
    let subagents = 0;
    let judges = 0;
    let reporters = 0;
    let manuals = 0;
    let recovers = 0;
    let running = 0;
    for (const a of agents) {
      if (a.kind === "planner") planners += 1;
      else if (a.kind === "summarizer") summarizers += 1;
      else if (a.kind === "supervisor") supervisors += 1;
      else if (a.kind === "subagent") subagents += 1;
      else if (a.kind === "judge") judges += 1;
      else if (a.kind === "reporter") reporters += 1;
      else if (a.kind === "manual") manuals += 1;
      else if (a.kind === "recover") recovers += 1;
      if (a.status === "running") running += 1;
    }
    return {
      planners,
      summarizers,
      supervisors,
      subagents,
      judges,
      reporters,
      manuals,
      recovers,
      running,
    };
  }, [agents]);

  const handleLaunchManualAgent = async (): Promise<void> => {
    const prompt = manualPrompt.trim();
    if (!prompt || manualLaunching) return;
    setManualLaunching(true);
    setManualError(null);
    onError?.(null);
    try {
      const created = await api.runManualAgent(taskId, {
        prompt,
        ...(manualModel ? { model: manualModel } : {}),
        includeContext,
      });
      setManualPrompt("");
      setComposerOpen(false);
      onSelectAgent(created.agentId);
      onManualAgentStarted?.(created.agentId);
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setManualError(msg);
      onError?.(msg);
    } finally {
      setManualLaunching(false);
    }
  };

  const handleStopManualAgent = async (agentId: string): Promise<void> => {
    if (stoppingAgentId) return;
    setStoppingAgentId(agentId);
    onError?.(null);
    try {
      await api.stopManualAgent(taskId, agentId);
      onRefresh();
      await fetchDetail(agentId, true);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingAgentId(null);
    }
  };

  const totalAgentTokens = useMemo(
    () => mergeTokenUsageSummaries(agents.map((a) => a.tokenUsage)),
    [agents],
  );
  const agentSummaryById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const toolResultsByCallId = useMemo(() => {
    const map = new Map<string, AgentTranscriptMessage>();
    for (const msg of detail?.agent.messages ?? []) {
      if (msg.role === "toolResult" && msg.toolCallId) {
        map.set(msg.toolCallId, msg);
      }
    }
    return map;
  }, [detail?.agent.messages]);

  const matchedToolResultIds = useMemo(() => {
    const matched = new Set<string>();
    for (const msg of detail?.agent.messages ?? []) {
      for (const block of msg.blocks) {
        if (block.type === "toolCall" && block.id && toolResultsByCallId.has(block.id)) {
          matched.add(block.id);
        }
      }
    }
    return matched;
  }, [detail?.agent.messages, toolResultsByCallId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] md:flex-row">
      {/* Left column: Agent hierarchy & derivation list */}
      <div
        className={`${
          selectedAgentId ? "hidden md:flex" : "flex flex-1"
        } min-h-0 min-w-0 w-full shrink-0 flex-col overflow-hidden bg-[var(--color-panel)] md:w-80 md:flex-none md:border-r md:border-[var(--color-border)]`}
      >
        <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/25 p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text)]">
                <IconAgents size={13} className="shrink-0 text-[var(--color-accent)]" />
                <span className="truncate">Agent 派生列表</span>
              </div>
              <div className="mt-0.5 font-mono text-[10px] leading-relaxed text-[var(--color-muted)] tabular-nums">
                Planner {counts.planners}
                {counts.summarizers > 0 ? ` · Summary ${counts.summarizers}` : ""}
                {counts.supervisors > 0 ? ` · Supervisor ${counts.supervisors}` : ""} · Subagent{" "}
                {counts.subagents}
                {counts.judges > 0 ? ` · Judge ${counts.judges}` : ""}
                {counts.reporters > 0 ? ` · Report ${counts.reporters}` : ""}
                {counts.recovers > 0 ? ` · Recover ${counts.recovers}` : ""}
                {counts.manuals > 0 ? ` · 人工 ${counts.manuals}` : ""}
                {counts.running > 0 ? ` · 运行中 ${counts.running}` : ""}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                variant={composerOpen ? "primary" : "secondary"}
                onClick={() => {
                  setManualError(null);
                  setComposerOpen((open) => !open);
                }}
                title="启动自定义 Prompt 人工 Agent"
              >
                <IconPlus size={11} />
                <span>人工</span>
              </Button>
              <Button size="xs" variant="secondary" disabled={loading} onClick={onRefresh}>
                <IconRefresh size={11} className={loading ? "animate-spin" : ""} />
                <span>{loading ? "加载…" : "刷新"}</span>
              </Button>
            </div>
          </div>

          {totalAgentTokens.total.totalTokens > 0 && (
            <div className="font-mono text-[10px]">
              <TokenSummaryInline summary={totalAgentTokens} label="累计" />
            </div>
          )}

          <div className="flex flex-wrap gap-1">
            {(
              [
                { id: "all", label: `全部 (${agents.length})` },
                { id: "running", label: "运行" },
                { id: "completed", label: "完成" },
                { id: "failed", label: "失败" },
                { id: "timeout", label: "超时" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setStatusFilter(item.id)}
                className={`cursor-pointer rounded-md px-2 py-0.5 font-mono text-[10px] whitespace-nowrap transition-colors ${
                  statusFilter === item.id
                    ? "border border-[var(--color-accent)]/45 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {composerOpen && (
            <div className="space-y-2 rounded-lg border border-[var(--color-accent)]/35 bg-[var(--color-bg)]/80 p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--color-text)]">
                <span>手工 Prompt 任务（人工 Agent）</span>
                <span className="font-mono text-[10px] text-[var(--color-muted)]">
                  Ctrl/Cmd+Enter
                </span>
              </div>
              <textarea
                value={manualPrompt}
                onChange={(e) => setManualPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleLaunchManualAgent();
                  }
                }}
                rows={3}
                placeholder="输入任意指令（如重新验证某漏洞、整理特定产物、执行补充脚本或测试）…"
                className="w-full resize-y rounded-md border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-1.5 text-xs text-[var(--color-text)] placeholder:text-[var(--color-muted)]/70 focus:border-[var(--color-accent)] focus:outline-none"
              />
              {selectableModels.length > 0 && (
                <select
                  value={manualModel}
                  onChange={(e) => setManualModel(e.target.value)}
                  className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-1 font-mono text-[10px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                  title="选择模型（默认跟随系统配置）"
                >
                  <option value="">
                    默认模型 ({defaultAgentModel || "全局 agentModel"})
                  </option>
                  {selectableModels.map((m) => (
                    <option key={m.ref} value={m.ref}>
                      {m.ref}
                    </option>
                  ))}
                </select>
              )}
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <input
                  type="checkbox"
                  checked={includeContext}
                  onChange={(e) => setIncludeContext(e.target.checked)}
                  className="accent-[var(--color-accent)]"
                />
                <span>附带任务上下文（Goal / 入口 / 近期 Facts）</span>
              </label>
              {manualError && (
                <div className="rounded border border-[var(--color-danger)]/45 bg-[var(--color-danger)]/10 px-2 py-1 font-mono text-[10px] text-[var(--color-danger)]">
                  {manualError}
                </div>
              )}
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={manualLaunching}
                  onClick={() => setComposerOpen(false)}
                >
                  取消
                </Button>
                <Button
                  size="xs"
                  variant="primary"
                  disabled={manualLaunching || !manualPrompt.trim()}
                  onClick={() => void handleLaunchManualAgent()}
                >
                  {manualLaunching ? "启动中…" : "启动人工 Agent"}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {filteredTree.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/35 p-4 text-center text-xs text-[var(--color-muted)]">
              {agents.length === 0
                ? "当前任务尚未记录 Agent 运行记录。点击「启动」开始自动探索，或点击「+ 人工」输入自定义 Prompt 执行补充任务。"
                : "没有符合当前状态筛选条件的 Agent。"}
            </div>
          ) : (
            <ul className="space-y-1.5">
              {filteredTree.map(({ agent, depth, parent }) => {
                const selected = agent.id === selectedAgentId;
                const statusMeta = AGENT_STATUS_META[agent.status];
                const kindMeta = AGENT_KIND_META[agent.kind];
                const indentPx = Math.min(depth, 5) * 14;

                return (
                  <li key={agent.id} style={{ paddingLeft: `${indentPx}px` }}>
                    <button
                      type="button"
                      onClick={() => onSelectAgent(agent.id)}
                      className={`w-full cursor-pointer overflow-hidden rounded-lg border px-2.5 py-2 text-left text-xs transition-all ${
                        selected
                          ? "border-[var(--color-accent)]/70 bg-[var(--color-panel-2)] text-[var(--color-text)] ring-1 ring-[var(--color-accent)]/25"
                          : "border-[var(--color-border)]/70 bg-[var(--color-bg)]/45 hover:border-[var(--color-border)] hover:bg-[var(--color-panel-2)]/65"
                      }`}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          {depth > 0 && (
                            <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)]/70">
                              └─
                            </span>
                          )}
                          <span
                            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase"
                            style={{
                              color: kindMeta.color,
                              backgroundColor: `color-mix(in srgb, ${kindMeta.color} 14%, transparent)`,
                            }}
                          >
                            {kindMeta.label}
                          </span>
                          {agent.round !== null && (
                            <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                              R{agent.round}
                            </span>
                          )}
                          <span className="min-w-0 truncate font-mono text-[10px] text-[var(--color-text)]">
                            {agent.id}
                          </span>
                        </div>

                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[9px]"
                          style={{
                            color: statusMeta.color,
                            border: `1px solid color-mix(in srgb, ${statusMeta.color} 35%, transparent)`,
                            backgroundColor: `color-mix(in srgb, ${statusMeta.color} 10%, transparent)`,
                          }}
                        >
                          {statusMeta.pulse && (
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                          )}
                          {statusMeta.label}
                        </span>
                      </div>

                      {agent.possibilityDescription && (
                        <div className="mt-1.5 line-clamp-2 text-[11px] leading-snug text-[var(--color-text)]/90">
                          {agent.possibilityDescription}
                        </div>
                      )}

                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                        {parent ? (
                          <span className="truncate text-[var(--color-accent)]/90">
                            派生自 {AGENT_KIND_META[parent.kind].label} {parent.id.slice(0, 10)}
                          </span>
                        ) : agent.derivedFromCreator ? (
                          <span>来源 {agent.derivedFromCreator}</span>
                        ) : null}
                      </div>

                      <div className="mt-1.5 flex flex-wrap items-center gap-2.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                        <span className="inline-flex items-center gap-1" title="消息数">
                          <IconMessage size={10} />
                          {agent.messageCount}
                        </span>
                        <span className="inline-flex items-center gap-1" title="思考轮次">
                          <IconBrain size={10} />
                          {agent.thinkingCount}
                        </span>
                        <span className="inline-flex items-center gap-1" title="工具调用">
                          <IconWrench size={10} />
                          {agent.toolCallCount}
                        </span>
                        {agent.factIds.length > 0 && (
                          <span className="text-[var(--color-ok)]">
                            Fact +{agent.factIds.length}
                          </span>
                        )}
                        {agent.spawnedPossibilityIds.length > 0 && (
                          <span className="text-[var(--color-warn)]">
                            方向 +{agent.spawnedPossibilityIds.length}
                          </span>
                        )}
                        {(agent.tokenUsage?.total.totalTokens ?? agent.totalTokens) > 0 && (
                          <span
                            className="inline-flex items-center gap-0.5"
                            title={`I ${agent.tokenUsage?.total.input ?? 0} / O ${agent.tokenUsage?.total.output ?? 0} / C ${agent.tokenUsage?.total.cached ?? 0}`}
                          >
                            <IconBolt size={10} className="text-[var(--color-accent)]" />
                            {formatTokensCompact(
                              agent.tokenUsage?.total.totalTokens ?? agent.totalTokens,
                            )}
                          </span>
                        )}
                        <span className="ml-auto opacity-85">
                          {formatDuration(agent.durationMs)}
                        </span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {/* Right column: Detailed lineage & transcript viewer */}
      <div
        className={`${
          selectedAgentId ? "flex" : "hidden md:flex"
        } min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--color-bg)]/40`}
      >
        {!selectedAgentId ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--color-muted)]">
            从左侧选择任意 Planner 或 Subagent 查看派生关系与详细执行日志。
          </div>
        ) : detailLoading && !activeAgent ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--color-muted)]">
            正在加载 Agent 执行记录…
          </div>
        ) : detailError && !activeAgent ? (
          <div className="m-4 space-y-2 rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/10 p-3 text-xs text-[var(--color-danger)]">
            <div className="md:hidden">
              <Button size="xs" variant="secondary" onClick={() => onSelectAgent(null)}>
                ← 返回列表
              </Button>
            </div>
            <div>加载失败: {detailError}</div>
          </div>
        ) : activeAgent ? (
          <>
            {/* Agent detail header & compact collapsible lineage strip */}
            <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] bg-[var(--color-panel)]/70 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => onSelectAgent(null)}
                    className="md:hidden"
                  >
                    ← 列表
                  </Button>
                  <span
                    className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase"
                    style={{
                      color: AGENT_KIND_META[activeAgent.kind].color,
                      backgroundColor: `color-mix(in srgb, ${AGENT_KIND_META[activeAgent.kind].color} 15%, transparent)`,
                    }}
                  >
                    {AGENT_KIND_META[activeAgent.kind].label}
                  </span>
                  <span className="font-mono text-xs font-semibold text-[var(--color-text)]">
                    {activeAgent.id}
                  </span>
                  <span
                    className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                    style={{
                      color: AGENT_STATUS_META[activeAgent.status].color,
                      border: `1px solid ${AGENT_STATUS_META[activeAgent.status].color}40`,
                    }}
                  >
                    {AGENT_STATUS_META[activeAgent.status].label}
                  </span>
                  {activeAgent.model && (
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                      {activeAgent.model}
                    </span>
                  )}
                  {activeAgent.kind === "manual" && activeAgent.status === "running" && (
                    <Button
                      size="xs"
                      variant="danger"
                      disabled={stoppingAgentId === activeAgent.id}
                      onClick={() => void handleStopManualAgent(activeAgent.id)}
                      title="停止该人工 Agent"
                    >
                      <IconStop size={10} />
                      <span>{stoppingAgentId === activeAgent.id ? "停止中…" : "停止"}</span>
                    </Button>
                  )}
                </div>

                {(() => {
                  const summary = agentSummaryById.get(activeAgent.id);
                  const usage = summary?.tokenUsage ?? EMPTY_TOKEN_SUMMARY;
                  const totalTok = usage.total.totalTokens;
                  const durationMs = summary?.durationMs ?? null;
                  return (
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                      <span>{formatClock(activeAgent.startedAt)}</span>
                      {durationMs !== null && <span>{formatDuration(durationMs)}</span>}
                      <span>消息 {activeAgent.messages.length}</span>
                      {totalTok > 0 && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[var(--color-text)]"
                          title={`I ${usage.total.input} / O ${usage.total.output} / C ${usage.total.cached}`}
                        >
                          <IconBolt size={10} className="text-[var(--color-accent)]" />
                          {formatTokensCompact(totalTok)}
                        </span>
                      )}
                    </div>
                  );
                })()}
              </div>

              {activeAgent.error && activeAgent.status !== "completed" && (
                <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/10 px-2.5 py-1 font-mono text-[11px] text-[var(--color-danger)]">
                  <div className={expandContext ? "" : "line-clamp-2"}>
                    错误: {activeAgent.error}
                  </div>
                </div>
              )}

              {/* Lineage & Possibility summary: compact single-line preview by default so transcript stays tall */}
              {(detail?.parentAgent ||
                detail?.possibility ||
                (detail?.producedFacts.length ?? 0) > 0 ||
                (detail?.childAgents.length ?? 0) > 0) && (
                <div className="space-y-1.5 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    {detail?.parentAgent && (
                      <button
                        type="button"
                        onClick={() => onSelectAgent(detail.parentAgent!.id)}
                        className="shrink-0 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)] hover:border-[var(--color-accent)]"
                      >
                        ↑ {detail.parentAgent.kind}:{detail.parentAgent.id.slice(0, 10)}
                      </button>
                    )}

                    {detail?.possibility && !expandContext && (
                      <button
                        type="button"
                        onClick={() =>
                          onLocateGraphNode?.({ kind: "possibility", id: detail.possibility!.id })
                        }
                        className="min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2 py-0.5 text-left text-[10px] text-[var(--color-warn)] hover:bg-[var(--color-warn)]/20"
                        title={`${detail.possibility.description}\n\n（点击在探索图谱中定位此方向）`}
                      >
                        方向 [{detail.possibility.path}]: {detail.possibility.description}
                      </button>
                    )}

                    {!expandContext && (detail?.producedFacts.length ?? 0) > 0 && (
                      <span className="shrink-0 rounded border border-[var(--color-ok)]/35 bg-[var(--color-ok)]/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-ok)]">
                        +{detail!.producedFacts.length} Fact
                      </span>
                    )}
                    {!expandContext && (detail?.childAgents.length ?? 0) > 0 && (
                      <span className="shrink-0 rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]">
                        ↓ {detail!.childAgents.length} 子Agent
                      </span>
                    )}

                    {(detail?.possibility ||
                      (detail?.producedFacts.length ?? 0) > 0 ||
                      (detail?.childAgents.length ?? 0) > 0) && (
                      <button
                        type="button"
                        onClick={() => setExpandContext((prev) => !prev)}
                        className="ml-auto shrink-0 cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-bg)]/70 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      >
                        {expandContext ? "收起详情" : "展开方向/血缘"}
                      </button>
                    )}
                  </div>

                  {expandContext && (
                    <div className="flex max-h-40 flex-wrap items-start gap-1.5 overflow-y-auto rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/50 p-2">
                      {detail?.possibility && (
                        <button
                          type="button"
                          onClick={() =>
                            onLocateGraphNode?.({
                              kind: "possibility",
                              id: detail.possibility!.id,
                            })
                          }
                          className="w-full cursor-pointer rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2 py-1 text-left text-[10px] leading-relaxed text-[var(--color-warn)] hover:bg-[var(--color-warn)]/20"
                          title="在探索图谱中定位此方向"
                        >
                          方向 [{detail.possibility.path}]: {detail.possibility.description}
                        </button>
                      )}

                      {detail?.producedFacts.map((fact) => {
                        const breakthrough = isBreakthroughFact(fact);
                        return (
                          <button
                            key={fact.id}
                            type="button"
                            onClick={() => onLocateGraphNode?.({ kind: "fact", id: fact.id })}
                            className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-[10px] ${
                              breakthrough
                                ? "border-[var(--color-warn)]/55 bg-[var(--color-warn)]/15 font-semibold text-[var(--color-warn)] hover:bg-[var(--color-warn)]/25"
                                : "border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 text-[var(--color-ok)] hover:bg-[var(--color-ok)]/20"
                            }`}
                            title={fact.content}
                          >
                            {breakthrough ? `★ +Fact [${fact.path}]` : `+Fact [${fact.path}]`}
                          </button>
                        );
                      })}

                      {detail?.childAgents.map((child) => (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => onSelectAgent(child.id)}
                          className="cursor-pointer rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 px-2 py-0.5 font-mono text-[10px] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/20"
                        >
                          ↓ 派生子 Agent {child.id.slice(0, 12)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Transcript filter bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)]/60 pt-1.5">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "all", label: "全部记录" },
                      { id: "messages", label: "仅对话" },
                      { id: "thinking", label: "仅思考" },
                      { id: "tools", label: "仅工具调用" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setTranscriptFilter(item.id)}
                      className={`cursor-pointer rounded px-2 py-0.5 text-[11px] transition-colors ${
                        transcriptFilter === item.id
                          ? "bg-[var(--color-accent)]/20 font-medium text-[var(--color-accent)]"
                          : "text-[var(--color-muted)] hover:bg-[var(--color-panel-2)]"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="xs" variant="ghost" onClick={() => setExpandPrompts((v) => !v)}>
                    {expandPrompts ? "折叠提示词" : "展开提示词"}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setExpandThinking((v) => !v)}>
                    {expandThinking ? "折叠思考" : "展开思考"}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setExpandTools((v) => !v)}>
                    {expandTools ? "折叠工具详情" : "展开工具详情"}
                  </Button>
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => void fetchDetail(activeAgent.id, false)}
                  >
                    <IconRefresh size={11} />
                    <span>刷新详情</span>
                  </Button>
                </div>
              </div>
            </div>

            {/* Transcript stream */}
            <div
              ref={transcriptContainerRef}
              className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3"
            >
              {missingTargetNotice && (
                <div className="rounded-lg border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-3 py-2 text-[11px] text-[var(--color-warn)]">
                  {missingTargetNotice}
                </div>
              )}
              {activeAgent.messages.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--color-border)] p-6 text-center text-xs text-[var(--color-muted)]">
                  {activeAgent.status === "running"
                    ? "Agent 正在启动或等待首轮响应，消息与工具调用将自动刷新…"
                    : "暂无记录到的对话历史。"}
                </div>
              ) : (
                activeAgent.messages.map((msg, idx) => {
                  // Hide already-paired toolResult messages in "all"/"tools" because they render
                  // inline right inside their parent toolCall card for clarity.
                  if (
                    msg.role === "toolResult" &&
                    msg.toolCallId &&
                    matchedToolResultIds.has(msg.toolCallId) &&
                    transcriptFilter !== "all"
                  ) {
                    return null;
                  }

                  const visibleBlocks = filterMessageBlocks(
                    msg,
                    transcriptFilter,
                    matchedToolResultIds,
                  );
                  if (visibleBlocks === null) return null;

                  return (
                    <MessageCard
                      key={`${msg.timestamp}-${idx}`}
                      messageIndex={idx}
                      message={msg}
                      blocks={visibleBlocks}
                      toolResultsByCallId={toolResultsByCallId}
                      focusedToolCall={activeFocusedTarget}
                      expandPrompts={expandPrompts}
                      expandThinking={expandThinking || transcriptFilter === "thinking"}
                      expandTools={expandTools || transcriptFilter === "tools"}
                    />
                  );
                })
              )}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

interface IndexedMessageBlock {
  block: AgentMessageBlock;
  originalIndex: number;
}

function filterMessageBlocks(
  msg: AgentTranscriptMessage,
  filter: TranscriptFilter,
  matchedToolResultIds: Set<string>,
): IndexedMessageBlock[] | null {
  const indexed = msg.blocks.map((block, originalIndex) => ({ block, originalIndex }));
  if (filter === "all") {
    if (msg.role === "toolResult" && msg.toolCallId && matchedToolResultIds.has(msg.toolCallId)) {
      return null;
    }
    return indexed;
  }
  if (filter === "messages") {
    if (msg.role === "toolResult") return null;
    const textBlocks = indexed.filter(
      ({ block }) => block.type === "text" || block.type === "image",
    );
    return textBlocks.length > 0 ? textBlocks : null;
  }
  if (filter === "thinking") {
    if (msg.role !== "assistant") return null;
    const thinkingBlocks = indexed.filter(({ block }) => block.type === "thinking");
    return thinkingBlocks.length > 0 ? thinkingBlocks : null;
  }
  // filter === "tools"
  if (msg.role === "toolResult") {
    return msg.toolCallId && matchedToolResultIds.has(msg.toolCallId) ? null : indexed;
  }
  const toolBlocks = indexed.filter(({ block }) => block.type === "toolCall");
  return toolBlocks.length > 0 ? toolBlocks : null;
}

function MessageCard({
  messageIndex,
  message,
  blocks,
  toolResultsByCallId,
  focusedToolCall,
  expandPrompts,
  expandThinking,
  expandTools,
}: {
  messageIndex: number;
  message: AgentTranscriptMessage;
  blocks: IndexedMessageBlock[];
  toolResultsByCallId: Map<string, AgentTranscriptMessage>;
  focusedToolCall: FocusedToolCall | null;
  expandPrompts: boolean;
  expandThinking: boolean;
  expandTools: boolean;
}): React.ReactElement {
  const roleLabel =
    message.role === "user"
      ? "USER PROMPT"
      : message.role === "assistant"
        ? "ASSISTANT"
        : message.role === "toolResult"
          ? `TOOL RESULT · ${message.toolName ?? ""}`
          : "SYSTEM";

  const roleColor =
    message.role === "user"
      ? "var(--color-accent)"
      : message.role === "assistant"
        ? "var(--color-ok)"
        : message.role === "toolResult"
          ? "var(--color-warn)"
          : "var(--color-muted)";

  return (
    <div
      className="suisei-card rounded-xl border border-[var(--color-border)] border-l-2 p-3 text-xs"
      style={{ borderLeftColor: roleColor }}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)]/50 pb-1.5 font-mono text-[10px]">
        <div className="flex items-center gap-2">
          <span className="font-semibold tracking-wide" style={{ color: roleColor }}>
            {roleLabel}
          </span>
          {message.model && <span className="text-[var(--color-muted)]">{message.model}</span>}
          {message.stopReason && (
            <span className="rounded bg-[var(--color-bg)] px-1.5 py-0.5 text-[9px] text-[var(--color-muted)]">
              stop: {message.stopReason}
            </span>
          )}
          {message.isError && (
            <span className="rounded bg-[var(--color-danger)]/20 px-1.5 py-0.5 text-[9px] text-[var(--color-danger)]">
              error
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-[var(--color-muted)] tabular-nums">
          {message.usage && (
            <span>
              tokens {message.usage.totalTokens} (I {message.usage.input} / O {message.usage.output}
              {(message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0) > 0
                ? ` / C ${(message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0)}`
                : ""}
              )
            </span>
          )}
          {message.durationMs !== undefined && <span>{formatDuration(message.durationMs)}</span>}
          <span>{formatClock(message.timestamp)}</span>
        </div>
      </div>

      {message.errorMessage && (
        <div className="mb-2 rounded-md border border-[var(--color-danger)]/40 bg-[var(--color-danger)]/10 p-2 font-mono text-[11px] text-[var(--color-danger)]">
          {message.errorMessage}
        </div>
      )}

      <div className="space-y-2">
        {blocks.length === 0 ? (
          <div className="rounded border border-dashed border-[var(--color-border)]/60 bg-[var(--color-bg)]/40 px-2.5 py-1.5 font-mono text-[10px] text-[var(--color-muted)]">
            {message.role === "system"
              ? "系统提示词未在历史会话中保存文本内容（旧版本运行记录或空增量片段）。"
              : "(无文本块)"}
          </div>
        ) : (
          blocks.map(({ block, originalIndex }) => {
          if (block.type === "thinking") {
            return (
              <details
                key={originalIndex}
                open={expandThinking}
                className="rounded-lg border border-indigo-400/25 bg-indigo-950/15 px-3 py-2"
              >
                <summary className="flex cursor-pointer select-none items-center gap-1.5 font-mono text-[10px] font-semibold text-indigo-300">
                  <IconBrain size={11} />
                  <span>
                    THINKING {block.redacted ? "(redacted)" : `(${block.thinking.length} chars)`}
                  </span>
                </summary>
                <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-indigo-100/90">
                  {block.thinking || "(empty)"}
                </pre>
              </details>
            );
          }

          if (block.type === "toolCall") {
            const pairedResult = block.id ? toolResultsByCallId.get(block.id) : undefined;
            const isTargetToolCall = Boolean(
              focusedToolCall &&
              (focusedToolCall.toolCallId
                ? block.id === focusedToolCall.toolCallId
                : focusedToolCall.messageIndex === messageIndex &&
                  focusedToolCall.blockIndex === originalIndex),
            );
            return (
              <details
                key={originalIndex}
                open={expandTools || isTargetToolCall}
                data-tool-call-id={block.id || undefined}
                data-tool-locator={`${messageIndex}:${originalIndex}`}
                className={`rounded-lg border px-3 py-2 transition-all ${
                  isTargetToolCall
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12 ring-2 ring-[var(--color-accent)]/40 shadow-sm"
                    : "border-[var(--color-warn)]/30 bg-[var(--color-warn)]/5"
                }`}
              >
                <summary className="flex cursor-pointer select-none flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-text)]">
                  <span className="inline-flex items-center gap-1.5">
                    <IconWrench
                      size={11}
                      className={
                        isTargetToolCall ? "text-[var(--color-accent)]" : "text-[var(--color-warn)]"
                      }
                    />
                    <span>
                      TOOL CALL:{" "}
                      <strong
                        className={
                          isTargetToolCall
                            ? "text-[var(--color-accent)]"
                            : "text-[var(--color-warn)]"
                        }
                      >
                        {block.name}
                      </strong>
                    </span>
                    {block.id && (
                      <span className="break-all text-[var(--color-muted)]">({block.id})</span>
                    )}
                    {isTargetToolCall && (
                      <span className="rounded bg-[var(--color-accent)]/20 px-1.5 py-0.2 text-[9px] font-semibold text-[var(--color-accent)]">
                        已定位
                      </span>
                    )}
                  </span>
                  {pairedResult && (
                    <span
                      className={`tabular-nums ${
                        pairedResult.isError
                          ? "text-[var(--color-danger)]"
                          : "text-[var(--color-ok)]"
                      }`}
                    >
                      {pairedResult.isError ? "✖ Error" : "✓ Result"}
                      {pairedResult.durationMs !== undefined
                        ? ` · ${formatDuration(pairedResult.durationMs)}`
                        : ""}
                    </span>
                  )}
                </summary>

                <div className="mt-2 space-y-2">
                  <div>
                    <div className="mb-1 font-mono text-[9px] uppercase text-[var(--color-muted)]">
                      Arguments
                    </div>
                    <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)]/60 bg-[var(--color-bg)] p-2 font-mono text-[11px] text-[var(--color-text)]">
                      {formatJson(block.arguments)}
                    </pre>
                  </div>

                  {pairedResult && (
                    <div>
                      <div className="mb-1 font-mono text-[9px] uppercase text-[var(--color-muted)]">
                        Result ({pairedResult.toolName ?? block.name})
                      </div>
                      <pre
                        className={`max-h-72 overflow-auto rounded-md border border-[var(--color-border)]/60 bg-[var(--color-bg)] p-2 font-mono text-[11px] whitespace-pre-wrap break-words ${
                          pairedResult.isError
                            ? "text-[var(--color-danger)]"
                            : "text-[var(--color-text)]"
                        }`}
                      >
                        {renderToolResultText(pairedResult)}
                      </pre>
                    </div>
                  )}
                </div>
              </details>
            );
          }

          if (block.type === "image") {
            return (
              <div
                key={originalIndex}
                className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[10px] text-[var(--color-muted)]"
              >
                [Image: {block.mimeType}]
              </div>
            );
          }

          const isCollapsiblePrompt =
            block.type === "text" &&
            (message.role === "system" ||
              (message.role === "user" && block.text.length > 420));

          if (isCollapsiblePrompt) {
            const firstLine =
              block.text
                .split(/\r?\n/)
                .map((l) => l.trim())
                .find(Boolean) ?? "";
            const preview =
              firstLine.length > 84 ? `${firstLine.slice(0, 81)}...` : firstLine;
            return (
              <details
                key={originalIndex}
                open={expandPrompts}
                className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-3 py-2"
              >
                <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-muted)]">
                  <span className="min-w-0 truncate">
                    {message.role === "system" ? "系统提示词" : "任务初始 Prompt"}
                    {preview ? ` · ${preview}` : ""}
                  </span>
                  <span className="shrink-0 opacity-75">
                    {block.text.length} chars
                  </span>
                </summary>
                <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[var(--color-text)]">
                  {block.text}
                </pre>
              </details>
            );
          }

          return (
            <pre
              key={originalIndex}
              className="whitespace-pre-wrap break-words rounded bg-[var(--color-bg)]/60 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--color-text)]"
            >
              {block.text}
            </pre>
          );
        })
        )}
      </div>
    </div>
  );
}

function renderToolResultText(result: AgentTranscriptMessage): string {
  const parts = result.blocks.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return `[Image: ${block.mimeType}]`;
    return formatJson(block);
  });
  return parts.join("\n") || "(no output)";
}
