import { useEffect, useMemo, useState } from "react";
import {
  api,
  formatAssetComponent,
  getAssetDetails,
  isBreakthroughFact,
  type AgentRunSummary,
  type Asset,
  type AssetComponent,
  type AssetKind,
  type AssetState,
  type CheckOutcome,
  type CheckerKind,
  type Fact,
  type FactSourceLink,
  type Goal,
  type Possibility,
  type PossibilityCostProfile,
  type ReflogEntry,
  type SettingsResponse,
  type Task,
  type TaskGraph,
} from "../api.ts";
import { copyTextToClipboard } from "../clipboard.ts";
import { resolveFactJumpTarget, summarizeMultiFactPaths, type SelectedNode } from "../state.ts";
import {
  computeChecklistEstimate,
  getPathToneColor,
  isTimelineNegativeFactPath as isNegativeOrBlockedFactPath,
} from "./timeline.ts";
import { Button, SectionTitle, Select, TextArea, TextInput } from "./ui.tsx";
import {
  IconAgents,
  IconCheck,
  IconClose,
  IconCopy,
  IconRefresh,
  IconTarget,
  IconWrench,
} from "./icons.tsx";

export interface LogEntry {
  level: string;
  message: string;
  at: string;
}

interface InspectorPanelProps {
  projectId: string | null;
  task: Task | null;
  graph: TaskGraph | null;
  agents?: AgentRunSummary[];
  factSources?: Record<string, FactSourceLink>;
  onJumpToToolCall?: (source: FactSourceLink) => void;
  onJumpToAgentRun?: (agentId: string) => void;
  selectedNode: SelectedNode;
  selectedFactIds?: readonly string[];
  multiFactInspectOpen?: boolean;
  onSelectNode: (node: SelectedNode) => void;
  onToggleFactSelection?: (factId: string, opts?: { openInspector?: boolean }) => void;
  onSelectFactIds?: (factIds: string[], opts?: { openInspector?: boolean }) => void;
  onOpenMultiFactInspect?: () => void;
  onCloseMultiFactInspect?: () => void;
  onClearSelection?: () => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
  settingsMeta: SettingsResponse | null;
  logs: LogEntry[];
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onRefreshAll: () => Promise<void>;
}

const EMPTY_FACT_SOURCES: Record<string, FactSourceLink> = {};
const EMPTY_AGENTS: AgentRunSummary[] = [];
const EMPTY_SELECTED_FACT_IDS: readonly string[] = [];

function formatAgentSourceLabel(source: FactSourceLink): string {
  const kindLabel =
    source.agentKind === "subagent"
      ? "Subagent"
      : source.agentKind === "planner"
        ? "Planner"
        : source.agentKind === "summarizer"
          ? "Summarizer"
          : source.agentKind === "supervisor"
            ? "Supervisor"
            : source.agentKind === "reporter"
              ? "Report"
              : source.agentKind === "manual"
                ? "人工"
                : source.agentKind === "recover"
                  ? "Recover"
                  : "Judge";
  const roundSuffix = source.round !== null ? ` R${source.round}` : "";
  return `${kindLabel}${roundSuffix} · ${source.agentId.slice(0, 12)}`;
}

type InspectorTab = "goals" | "facts" | "possibilities" | "assets" | "trace";

const ASSET_STATES: AssetState[] = ["unknown", "alive", "suspicious", "compromised"];
const ASSET_KINDS: AssetKind[] = ["host", "domain", "url", "service", "credential"];

function parseComponentsInput(raw: string): AssetComponent[] {
  const items: AssetComponent[] = [];
  for (const part of raw.split(/[,;\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let role: string | undefined;
    let body = trimmed;
    const roleMatch = /\(([^)]+)\)\s*$/.exec(body);
    if (roleMatch && roleMatch[1]) {
      role = roleMatch[1].trim() || undefined;
      body = body.slice(0, roleMatch.index).trim();
    }
    const tokens = body.split(/\s+/);
    const last = tokens[tokens.length - 1] ?? "";
    const hasVersion = tokens.length > 1 && /^[vV]?\d[\d.a-zA-Z_-]*$/.test(last);
    const name = hasVersion ? tokens.slice(0, -1).join(" ") : body;
    const version = hasVersion ? last : undefined;
    if (!name) continue;
    items.push({
      name,
      ...(version ? { version } : {}),
      ...(role ? { role } : {}),
    });
  }
  return items;
}

export function InspectorPanel({
  projectId,
  task,
  graph,
  agents = EMPTY_AGENTS,
  factSources = EMPTY_FACT_SOURCES,
  onJumpToToolCall,
  onJumpToAgentRun,
  selectedNode,
  selectedFactIds = EMPTY_SELECTED_FACT_IDS,
  multiFactInspectOpen = false,
  onSelectNode,
  onToggleFactSelection,
  onSelectFactIds,
  onOpenMultiFactInspect,
  onCloseMultiFactInspect,
  onClearSelection,
  pathFilter,
  onChangePathFilter,
  settingsMeta,
  logs,
  onGraphMutated,
  onRefreshAll,
}: InspectorPanelProps): React.ReactElement {
  const [tab, setTab] = useState<InspectorTab>("goals");
  const [declarePresetFactId, setDeclarePresetFactId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setActionError(null);
  }, [task?.id]);

  if (!task || !graph) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--color-muted)]">
        <IconTarget size={22} className="text-[var(--color-muted)]/50" />
        <p className="max-w-56 leading-relaxed">
          选择一个任务后，可在此查看并操作 Goal、Fact、Possibility、资产与 Trace。
        </p>
      </div>
    );
  }

  const satisfiedCount = graph.goals.filter((g) => g.satisfied).length;
  const openPosCount = graph.possibilities.filter(
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt && !p.dormantAt,
  ).length;
  const taskAssetCount = filterTaskAssets(task, graph).length;

  const handleJumpDeclareFromFact = (factId: string): void => {
    setDeclarePresetFactId(factId);
    setTab("possibilities");
    onSelectNode(null);
  };

  if (selectedNode) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        {actionError && (
          <div className="shrink-0 border-b border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 px-3 py-1.5 text-[11px] text-[var(--color-danger)]">
            {actionError}
          </div>
        )}
        <SelectedNodeCard
          graph={graph}
          agents={agents}
          factSources={factSources}
          onJumpToToolCall={onJumpToToolCall}
          onJumpToAgentRun={onJumpToAgentRun}
          selectedNode={selectedNode}
          selectedFactIds={selectedFactIds}
          onSelectNode={onSelectNode}
          onContinueMultiSelect={
            onSelectFactIds
              ? (factId) => {
                  const next = selectedFactIds.includes(factId)
                    ? [...selectedFactIds]
                    : [...selectedFactIds, factId];
                  onSelectFactIds(next, { openInspector: false });
                  setTab("facts");
                }
              : undefined
          }
          onFilterPathAndBack={(nextPath) => {
            onChangePathFilter(nextPath);
            setTab(selectedNode.kind === "possibility" ? "possibilities" : "facts");
            onSelectNode(null);
          }}
          onDeclareFromFact={handleJumpDeclareFromFact}
          onGraphMutated={onGraphMutated}
          onError={setActionError}
        />
      </div>
    );
  }

  if (multiFactInspectOpen && selectedFactIds.length > 1) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        {actionError && (
          <div className="shrink-0 border-b border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 px-3 py-1.5 text-[11px] text-[var(--color-danger)]">
            {actionError}
          </div>
        )}
        <MultiFactSelectionCard
          graph={graph}
          selectedFactIds={selectedFactIds}
          onSelectNode={onSelectNode}
          onToggleFactSelection={onToggleFactSelection}
          onBackToFactsList={() => {
            onCloseMultiFactInspect?.();
            setTab("facts");
          }}
          onClearSelection={() => (onClearSelection ? onClearSelection() : onSelectNode(null))}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Tab bar */}
      <div className="flex shrink-0 items-stretch overflow-x-auto border-b border-[var(--color-border)] bg-[var(--color-panel)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <TabButton
          active={tab === "goals"}
          onClick={() => setTab("goals")}
          label="目标"
          badge={`${satisfiedCount}/${graph.goals.length}`}
        />
        <TabButton
          active={tab === "facts"}
          onClick={() => setTab("facts")}
          label="Fact"
          badge={String(graph.facts.length)}
        />
        <TabButton
          active={tab === "possibilities"}
          onClick={() => setTab("possibilities")}
          label="方向"
          badge={
            openPosCount > 0
              ? `${openPosCount}/${graph.possibilities.length}`
              : String(graph.possibilities.length)
          }
        />
        <TabButton
          active={tab === "assets"}
          onClick={() => setTab("assets")}
          label="资产"
          badge={
            graph.assets.length > taskAssetCount
              ? `${taskAssetCount}/${graph.assets.length}`
              : String(taskAssetCount)
          }
        />
        <TabButton
          active={tab === "trace"}
          onClick={() => setTab("trace")}
          label="Trace"
          badge={logs.length > 0 ? String(logs.length) : undefined}
        />
      </div>

      {actionError && (
        <div className="shrink-0 border-b border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 px-3 py-1.5 text-[11px] text-[var(--color-danger)]">
          {actionError}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-3.5">
        {tab === "goals" && (
          <GoalsTab
            task={task}
            graph={graph}
            settingsMeta={settingsMeta}
            onSelectNode={onSelectNode}
            onGraphMutated={onGraphMutated}
            onRefreshAll={onRefreshAll}
            onError={setActionError}
          />
        )}
        {tab === "facts" && (
          <FactsTab
            task={task}
            graph={graph}
            agents={agents}
            factSources={factSources}
            onJumpToToolCall={onJumpToToolCall}
            selectedNode={selectedNode}
            selectedFactIds={selectedFactIds}
            onSelectNode={onSelectNode}
            onToggleFactSelection={(factId) =>
              onToggleFactSelection?.(factId, { openInspector: false })
            }
            onSelectFactIds={(factIds) =>
              onSelectFactIds?.(factIds, { openInspector: false })
            }
            onOpenMultiFactInspect={onOpenMultiFactInspect}
            onClearSelection={onClearSelection}
            pathFilter={pathFilter}
            onChangePathFilter={onChangePathFilter}
            onGraphMutated={onGraphMutated}
            onError={setActionError}
          />
        )}
        {tab === "possibilities" && (
          <PossibilitiesTab
            task={task}
            graph={graph}
            selectedNode={selectedNode}
            onSelectNode={onSelectNode}
            pathFilter={pathFilter}
            onChangePathFilter={onChangePathFilter}
            presetSourceFactId={declarePresetFactId}
            onConsumedPreset={() => setDeclarePresetFactId(null)}
            onGraphMutated={onGraphMutated}
            onError={setActionError}
          />
        )}
        {tab === "assets" && (
          <AssetsTab
            projectId={projectId ?? task.projectId}
            task={task}
            graph={graph}
            selectedNode={selectedNode}
            onSelectNode={onSelectNode}
            onGraphMutated={onGraphMutated}
            onRefreshAll={onRefreshAll}
            onError={setActionError}
          />
        )}
        {tab === "trace" && (
          <TraceTab task={task} graph={graph} logs={logs} onError={setActionError} />
        )}
      </div>
    </div>
  );
}

function TabButton({
  active,
  label,
  badge,
  onClick,
}: {
  active: boolean;
  label: string;
  badge?: string;
  onClick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex min-w-0 shrink-0 flex-1 cursor-pointer items-center justify-center gap-1 whitespace-nowrap border-b-2 px-1 py-2 text-[11px] font-medium transition-colors sm:px-1.5 ${
        active
          ? "border-[var(--color-accent)] bg-[var(--color-panel-2)]/35 text-[var(--color-accent)]"
          : "border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)]/20 hover:text-[var(--color-text)]"
      }`}
    >
      <span>{label}</span>
      {badge !== undefined && (
        <span
          className={`rounded-full px-1 py-0.2 font-mono text-[9px] tabular-nums sm:px-1.5 ${
            active
              ? "bg-[var(--color-accent)]/18 text-[var(--color-accent)]"
              : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
          }`}
        >
          {badge}
        </span>
      )}
    </button>
  );
}

function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function SelectedNodeCard({
  graph,
  agents,
  factSources,
  onJumpToToolCall,
  onJumpToAgentRun,
  selectedNode,
  selectedFactIds = EMPTY_SELECTED_FACT_IDS,
  onSelectNode,
  onContinueMultiSelect,
  onFilterPathAndBack,
  onDeclareFromFact,
  onGraphMutated,
  onError,
}: {
  graph: TaskGraph;
  agents: AgentRunSummary[];
  factSources: Record<string, FactSourceLink>;
  onJumpToToolCall?: (source: FactSourceLink) => void;
  onJumpToAgentRun?: (agentId: string) => void;
  selectedNode: NonNullable<SelectedNode>;
  selectedFactIds?: readonly string[];
  onSelectNode: (node: SelectedNode) => void;
  onContinueMultiSelect?: (factId: string) => void;
  onFilterPathAndBack?: (path: string) => void;
  onDeclareFromFact: (factId: string) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onError: (msg: string | null) => void;
}): React.ReactElement | null {
  const [copied, setCopied] = useState(false);
  const [copiedBody, setCopiedBody] = useState(false);
  const [editingAsset, setEditingAsset] = useState(false);
  const [productInput, setProductInput] = useState("");
  const [versionInput, setVersionInput] = useState("");
  const [bannerInput, setBannerInput] = useState("");
  const [componentsInput, setComponentsInput] = useState("");
  const [savingAsset, setSavingAsset] = useState(false);

  const selectedAsset =
    selectedNode.kind === "asset"
      ? (graph.assets.find((a) => a.id === selectedNode.id) ?? null)
      : null;

  useEffect(() => {
    setCopied(false);
    setCopiedBody(false);
    setEditingAsset(false);
    if (selectedAsset) {
      const fp = getAssetDetails(selectedAsset);
      setProductInput(fp.product);
      setVersionInput(fp.version);
      setBannerInput(fp.banner);
      setComponentsInput(fp.components.map(formatAssetComponent).join(", "));
    } else {
      setProductInput("");
      setVersionInput("");
      setBannerInput("");
      setComponentsInput("");
    }
  }, [selectedAsset, selectedNode.id, selectedNode.kind]);

  const handleCopyId = (id: string): void => {
    void copyTextToClipboard(id).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      },
      () => undefined,
    );
  };

  const handleCopyBody = (text: string): void => {
    void copyTextToClipboard(text).then(
      () => {
        setCopiedBody(true);
        setTimeout(() => setCopiedBody(false), 1200);
      },
      () => undefined,
    );
  };

  let body: React.ReactNode = null;
  let badge = "";
  let badgeColor = "var(--color-accent)";

  if (selectedNode.kind === "fact") {
    const fact = graph.facts.find((f) => f.id === selectedNode.id);
    if (!fact) return null;
    const factSource = resolveFactJumpTarget(fact, factSources, agents);
    const hasToolCallTarget = Boolean(
      factSource && (factSource.toolCallId !== null || factSource.messageIndex !== null),
    );
    const linkedAsset = fact.assetId
      ? graph.assets.find((a) => a.id === fact.assetId)
      : undefined;
    const producingPossibilities = graph.possibilities.filter(
      (p) => p.toFactId === fact.id || p.targets?.includes(fact.id),
    );
    const downstreamPossibilities = graph.possibilities.filter((p) =>
      p.sources?.includes(fact.id),
    );
    const pathTone = getPathToneColor(fact.path);
    const breakthrough = isBreakthroughFact(fact);
    badge = breakthrough
      ? fact.dynamic
        ? fact.containerEpoch
          ? `★ FACT · 突破 · DYNAMIC (E${fact.containerEpoch})`
          : "★ FACT · 突破 · DYNAMIC"
        : "★ FACT · 突破"
      : fact.dynamic
        ? fact.containerEpoch
          ? `FACT · DYNAMIC (E${fact.containerEpoch})`
          : "FACT · DYNAMIC"
        : "FACT 详情";
    badgeColor = breakthrough
      ? "var(--color-warn)"
      : fact.dynamic
        ? "var(--color-warn)"
        : pathTone;
    body = (
      <div className="space-y-3">
        {/* Main content card */}
        <div
          className={`rounded-lg border p-3 ${
            breakthrough
              ? "border-[var(--color-warn)]/45 bg-[var(--color-warn)]/8"
              : "border-[var(--color-border)] bg-[var(--color-bg)]/70"
          }`}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {breakthrough && (
                <span className="rounded border border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-warn)]">
                  ★ Breakthrough
                </span>
              )}
              <button
                type="button"
                onClick={() => onFilterPathAndBack?.(fact.path)}
                title="返回列表并按此 path 筛选"
                className="cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] hover:underline"
                style={{
                  color: pathTone,
                  border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
                  backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
                }}
              >
                {fact.path}
              </button>
              <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                #{fact.seq}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleCopyBody(fact.content)}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 px-1.5 py-0.5 text-[10px] text-[var(--color-muted)] transition-colors hover:text-[var(--color-text)]"
            >
              {copiedBody ? (
                <>
                  <IconCheck size={10} className="text-[var(--color-ok)]" />
                  <span>已复制正文</span>
                </>
              ) : (
                <>
                  <IconCopy size={10} />
                  <span>复制正文</span>
                </>
              )}
            </button>
          </div>
          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--color-text)]">
            {fact.content}
          </p>
        </div>

        {/* Metadata 2x2 grid */}
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/45 p-2.5 text-[10px]">
          <div>
            <div className="text-[var(--color-muted)]">来源类型 (Origin)</div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--color-text)]">
              {fact.origin}
              {fact.discoveredBy ? ` · ${fact.discoveredBy}` : ""}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">状态生命周期</div>
            <div className="mt-0.5 font-mono text-[11px]">
              {fact.dynamic ? (
                <span className="text-[var(--color-warn)]">
                  动态易失{fact.containerEpoch ? ` (Epoch #${fact.containerEpoch})` : ""}
                </span>
              ) : (
                <span className="text-[var(--color-text)]">静态持久事实</span>
              )}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">记录时间</div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--color-text)]">
              {formatLocalDateTime(fact.createdAt)}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">关联资产</div>
            <div className="mt-0.5 font-mono text-[11px]">
              {fact.assetId ? (
                <button
                  type="button"
                  onClick={() => onSelectNode({ kind: "asset", id: fact.assetId! })}
                  className="cursor-pointer truncate text-left text-[var(--color-accent)] hover:underline"
                >
                  {linkedAsset ? linkedAsset.name : fact.assetId.slice(0, 8)} →
                </button>
              ) : (
                <span className="text-[var(--color-muted)]">无</span>
              )}
            </div>
          </div>
        </div>

        {/* Execution provenance */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/45 p-2.5">
          {factSource && (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 font-mono text-[10px] text-[var(--color-muted)]">
              <span>执行来源: {formatAgentSourceLabel(factSource)}</span>
              {factSource.toolCallId && (
                <span className="truncate text-[var(--color-warn)]" title={factSource.toolCallId}>
                  {factSource.toolName ?? "tool"} · {factSource.toolCallId.slice(0, 14)}
                </span>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {factSource && onJumpToToolCall && (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => onJumpToToolCall(factSource)}
                title={
                  hasToolCallTarget
                    ? `跳转到 ${formatAgentSourceLabel(factSource)} 的 ${sourceNameOrTool(factSource)}`
                    : `查看来源 ${formatAgentSourceLabel(factSource)}（该 Fact 来自 Agent 结论汇总或早期对话已截断）`
                }
              >
                {hasToolCallTarget ? (
                  <IconWrench size={11} className="text-[var(--color-warn)]" />
                ) : (
                  <IconAgents size={11} className="text-[var(--color-accent)]" />
                )}
                <span>
                  {hasToolCallTarget
                    ? `查看 Tool Call · ${factSource.toolName ?? "tool"}`
                    : `查看来源 Agent (${factSource.agentId.slice(0, 12)})`}
                </span>
              </Button>
            )}
            <Button size="xs" variant="primary" onClick={() => onDeclareFromFact(fact.id)}>
              + 基于此 Fact 声明方向
            </Button>
            {onContinueMultiSelect && (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => onContinueMultiSelect(fact.id)}
                title="保留该 Fact 路径选中状态，返回 Facts 列表继续勾选更多 Fact 叠加展示"
              >
                {selectedFactIds.length > 1 && selectedFactIds.includes(fact.id)
                  ? `✓ 继续多选 (${selectedFactIds.length})`
                  : "+ 多选路径对比"}
              </Button>
            )}
          </div>
        </div>

        {/* Producing possibilities */}
        {producingPossibilities.length > 0 && (
          <div className="space-y-1.5">
            <SectionTitle>来自探索方向 ({producingPossibilities.length})</SectionTitle>
            <ul className="space-y-1">
              {producingPossibilities.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => onSelectNode({ kind: "possibility", id: p.id })}
                    className="w-full cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-warn)]/60 hover:bg-[var(--color-panel-2)]/65"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span className="text-[var(--color-warn)]">
                        #{p.seq} · {p.path || "general"}
                      </span>
                      <span className="text-[var(--color-muted)]">查看 →</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                      {p.description}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Downstream possibilities */}
        {downstreamPossibilities.length > 0 && (
          <div className="space-y-1.5">
            <SectionTitle>衍生探索方向 ({downstreamPossibilities.length})</SectionTitle>
            <ul className="space-y-1">
              {downstreamPossibilities.map((p) => {
                const concluded = Boolean(
                  p.toFactId || p.toGoalId || (p.targets?.length ?? 0) > 0,
                );
                const statusText = concluded
                  ? "已结题"
                  : p.supersededAt
                    ? "已替代"
                    : p.dormantAt
                      ? "已冻结"
                      : p.owner
                        ? "执行中"
                        : "待派发";
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => onSelectNode({ kind: "possibility", id: p.id })}
                      className="w-full cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-accent)]/60 hover:bg-[var(--color-panel-2)]/65"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="text-[var(--color-accent)]">
                          #{p.seq} · {p.path || "general"}
                        </span>
                        <span className="text-[var(--color-muted)]">{statusText} →</span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                        {p.description}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    );
  } else if (selectedNode.kind === "possibility") {
    const p = graph.possibilities.find((item) => item.id === selectedNode.id);
    if (!p) return null;
    const targetFactIds =
      p.targets && p.targets.length > 0 ? p.targets : p.toFactId ? [p.toFactId] : [];
    const concluded = targetFactIds.length > 0 || Boolean(p.toGoalId);
    const superseded = Boolean(!concluded && p.supersededAt);
    const dormant = Boolean(!concluded && !superseded && p.dormantAt);
    const pathTone = getPathToneColor(p.path || "");
    const checklistTags = describeCostProfileBadges(p.costProfile);
    const checklistEst = computeChecklistEstimate(p.costProfile);
    const ownerAgent = p.owner ? agents.find((a) => a.id === p.owner) : undefined;
    badge = concluded
      ? "POSSIBILITY · 已结题"
      : superseded
        ? "POSSIBILITY · 已替代"
        : dormant
          ? "POSSIBILITY · 已冻结"
          : p.owner
            ? "POSSIBILITY · 执行中"
            : "POSSIBILITY · 待派发";
    badgeColor = concluded
      ? "var(--color-ok)"
      : superseded || dormant
        ? "var(--color-muted)"
        : p.owner
          ? "var(--color-warn)"
          : "var(--color-accent)";
    body = (
      <div className="space-y-3">
        {/* Description card */}
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/70 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onFilterPathAndBack?.(p.path || "")}
                title="返回列表并按此 path 筛选"
                className="cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] hover:underline"
                style={{
                  color: pathTone,
                  border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
                  backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
                }}
              >
                {p.path || "general"}
              </button>
              <span className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                #{p.seq}
              </span>
              {checklistEst !== null && (
                <span className="rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/12 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]">
                  预估 Cost ≈ {checklistEst.toFixed(1)}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => handleCopyBody(p.description)}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 px-1.5 py-0.5 text-[10px] text-[var(--color-muted)] transition-colors hover:text-[var(--color-text)]"
            >
              {copiedBody ? (
                <>
                  <IconCheck size={10} className="text-[var(--color-ok)]" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <IconCopy size={10} />
                  <span>复制</span>
                </>
              )}
            </button>
          </div>
          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--color-text)]">
            {p.description}
          </p>
        </div>

        {/* Metadata 2x2 grid */}
        <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/45 p-2.5 text-[10px]">
          <div>
            <div className="text-[var(--color-muted)]">认领执行者 (Owner)</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <span className={p.owner ? "text-[var(--color-text)]" : "text-[var(--color-muted)]"}>
                {p.owner ?? "未认领"}
              </span>
              {p.owner && ownerAgent && onJumpToAgentRun && (
                <button
                  type="button"
                  onClick={() => onJumpToAgentRun(ownerAgent.id)}
                  className="cursor-pointer rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-1 py-0.2 text-[9px] text-[var(--color-accent)] hover:bg-[var(--color-accent)]/20"
                >
                  看 Agent 日志 →
                </button>
              )}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">提出者 (Creator)</div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--color-text)]">
              {p.creator}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">创建时间</div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--color-text)]">
              {formatLocalDateTime(p.createdAt)}
            </div>
          </div>
          <div>
            <div className="text-[var(--color-muted)]">
              {concluded
                ? "收敛时间"
                : superseded
                  ? "替代时间"
                  : dormant
                    ? "冻结时间"
                    : "认领时间"}
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-[var(--color-text)]">
              {concluded
                ? formatLocalDateTime(p.concludedAt)
                : superseded
                  ? formatLocalDateTime(p.supersededAt)
                  : dormant
                    ? formatLocalDateTime(p.dormantAt)
                    : formatLocalDateTime(p.claimedAt)}
            </div>
          </div>
        </div>

        {/* Cost profile checklist */}
        {checklistTags.length > 0 && (
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/45 p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-[10px] text-[var(--color-muted)]">
              <span className="font-medium text-[var(--color-text)]">Cost 清单评估属性</span>
              {checklistEst !== null && (
                <span className="font-mono text-[var(--color-accent)]">
                  checklist ≈ {checklistEst.toFixed(1)}
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {checklistTags.map((tag) => (
                <span
                  key={tag.label}
                  className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                  style={{
                    color: tag.color,
                    border: `1px solid color-mix(in srgb, ${tag.color} 35%, transparent)`,
                    backgroundColor: `color-mix(in srgb, ${tag.color} 10%, transparent)`,
                  }}
                >
                  {tag.label}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Source facts */}
        {(p.sources?.length ?? 0) > 0 && (
          <div className="space-y-1.5">
            <SectionTitle>前提来源 Fact ({p.sources?.length ?? 0})</SectionTitle>
            <ul className="space-y-1">
              {p.sources?.map((srcId) => {
                const srcFact = graph.facts.find((f) => f.id === srcId);
                return (
                  <li key={srcId}>
                    <button
                      type="button"
                      onClick={() => onSelectNode({ kind: "fact", id: srcId })}
                      className="w-full cursor-pointer rounded-md border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-accent)]/60 hover:bg-[var(--color-panel-2)]/65"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="text-[var(--color-accent)]">
                          {srcFact ? `#${srcFact.seq} · ${srcFact.path}` : `fact:${srcId.slice(0, 8)}`}
                        </span>
                        <span className="text-[var(--color-muted)]">查看 →</span>
                      </div>
                      {srcFact && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                          {srcFact.content}
                        </p>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* Produced targets / goal */}
        {(targetFactIds.length > 0 || p.toGoalId) && (
          <div className="space-y-1.5">
            <SectionTitle>
              产出结论 ({targetFactIds.length + (p.toGoalId ? 1 : 0)})
            </SectionTitle>
            <ul className="space-y-1">
              {targetFactIds.map((tgtId) => {
                const tgtFact = graph.facts.find((f) => f.id === tgtId);
                return (
                  <li key={tgtId}>
                    <button
                      type="button"
                      onClick={() => onSelectNode({ kind: "fact", id: tgtId })}
                      className="w-full cursor-pointer rounded-md border border-[var(--color-ok)]/35 bg-[var(--color-ok)]/8 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-ok)]/65"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="text-[var(--color-ok)]">
                          {tgtFact ? `#${tgtFact.seq} · ${tgtFact.path}` : `fact:${tgtId.slice(0, 8)}`}
                        </span>
                        <span className="text-[var(--color-muted)]">查看 →</span>
                      </div>
                      {tgtFact && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                          {tgtFact.content}
                        </p>
                      )}
                    </button>
                  </li>
                );
              })}
              {p.toGoalId && (
                <li>
                  {(() => {
                    const goal = graph.goals.find((g) => g.id === p.toGoalId);
                    return (
                      <button
                        type="button"
                        onClick={() => onSelectNode({ kind: "goal", id: p.toGoalId! })}
                        className="w-full cursor-pointer rounded-md border border-[var(--color-ok)]/45 bg-[var(--color-ok)]/12 px-2.5 py-1.5 text-left"
                      >
                        <div className="font-mono text-[10px] text-[var(--color-ok)]">
                          ★ 达成 Goal · {p.toGoalId.slice(0, 8)} →
                        </div>
                        {goal && (
                          <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                            {goal.description}
                          </p>
                        )}
                      </button>
                    );
                  })()}
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
    );
  } else if (selectedNode.kind === "goal") {
    const goal = graph.goals.find((g) => g.id === selectedNode.id);
    if (!goal) return null;
    badge = goal.satisfied ? "GOAL · SATISFIED" : "GOAL · PENDING";
    badgeColor = goal.satisfied ? "var(--color-ok)" : "var(--color-accent)";
    body = (
      <>
        <p className="mt-1 text-xs leading-relaxed text-[var(--color-text)]">{goal.description}</p>
        <div className="mt-1.5 font-mono text-[10px] text-[var(--color-muted)]">
          checker: {goal.checkerKind}
          {goal.checkerName ? ` / ${goal.checkerName}` : ""}
        </div>
        {goal.criteria && (
          <p className="mt-1 text-[11px] text-[var(--color-muted)]">标准: {goal.criteria}</p>
        )}
        {goal.satisfiedByFactId && (
          <button
            type="button"
            onClick={() => onSelectNode({ kind: "fact", id: goal.satisfiedByFactId! })}
            className="mt-1.5 cursor-pointer font-mono text-[10px] text-[var(--color-ok)] hover:underline"
          >
            证据 Fact: {goal.satisfiedByFactId.slice(0, 8)} →
          </button>
        )}
      </>
    );
  } else {
    const asset = selectedAsset;
    if (!asset) return null;
    const fp = getAssetDetails(asset);
    const handleSaveAssetFingerprint = async (event: React.FormEvent): Promise<void> => {
      event.preventDefault();
      setSavingAsset(true);
      onError(null);
      try {
        const parsedComponents = parseComponentsInput(componentsInput);
        const updated = await api.updateAsset(asset.id, {
          product: productInput.trim() || null,
          version: versionInput.trim() || null,
          banner: bannerInput.trim() || null,
          components: parsedComponents.length > 0 ? parsedComponents : null,
        });
        onGraphMutated({
          ...graph,
          assets: graph.assets.map((a) => (a.id === updated.id ? updated : a)),
        });
        setEditingAsset(false);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingAsset(false);
      }
    };
    badge = `ASSET · ${asset.kind.toUpperCase()}`;
    badgeColor = "var(--color-muted)";
    body = (
      <>
        <p className="mt-1 font-mono text-xs text-[var(--color-text)]">{asset.name}</p>
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-muted)]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>状态: {asset.state}</span>
            <span>产品: {fp.product || "-"}</span>
            <span>版本: {fp.version || "-"}</span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setProductInput(fp.product);
              setVersionInput(fp.version);
              setBannerInput(fp.banner);
              setComponentsInput(fp.components.map(formatAssetComponent).join(", "));
              setEditingAsset(!editingAsset);
            }}
          >
            {editingAsset ? "取消" : "补充/编辑"}
          </Button>
        </div>
        <div className="mt-1 break-words font-mono text-[10px] text-[var(--color-muted)]">
          Banner: {fp.banner || "-"}
        </div>
        {Array.isArray(asset.meta["open_ports"]) && asset.meta["open_ports"].length > 0 && (
          <div className="mt-1 break-words font-mono text-[10px] text-[var(--color-muted)]">
            开放端口:{" "}
            {(asset.meta["open_ports"] as Array<Record<string, unknown>>)
              .map((p) => {
                const port = p["port"];
                const svc = typeof p["service"] === "string" && p["service"] ? p["service"] : "tcp";
                const prod = typeof p["product"] === "string" && p["product"] ? p["product"] : "";
                const ver = typeof p["version"] === "string" && p["version"] ? p["version"] : "";
                return prod ? `${port}/${svc} (${ver ? `${prod} ${ver}` : prod})` : `${port}/${svc}`;
              })
              .join(", ")}
          </div>
        )}
        {Array.isArray(asset.meta["discovered_urls"]) && asset.meta["discovered_urls"].length > 0 && (
          <div className="mt-1 break-all font-mono text-[10px] text-[var(--color-muted)]">
            HTTP 入口: {(asset.meta["discovered_urls"] as string[]).join(", ")}
          </div>
        )}
        {Array.isArray(asset.meta["verified_cves"]) && asset.meta["verified_cves"].length > 0 && (
          <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10px] text-[var(--color-danger,#ef4444)]">
            <span>实测 CVE:</span>
            {(asset.meta["verified_cves"] as Array<Record<string, unknown>>).map((v, idx) => (
              <span
                key={`${String(v["cveId"] ?? v["templateId"] ?? idx)}`}
                className="rounded border border-red-500/40 bg-red-500/10 px-1.5 py-0.2"
              >
                {String(v["cveId"] ?? v["templateId"])}
              </span>
            ))}
          </div>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10px] text-[var(--color-muted)]">
          <span>组件:</span>
          {fp.components.length === 0 ? (
            <span>-</span>
          ) : (
            fp.components.map((comp, idx) => (
              <span
                key={`${comp.name}-${comp.role ?? idx}`}
                className="rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/12 px-1.5 py-0.2 text-[var(--color-accent)]"
              >
                {formatAssetComponent(comp)}
              </span>
            ))
          )}
        </div>
        {editingAsset && (
          <form
            onSubmit={handleSaveAssetFingerprint}
            className="mt-2 space-y-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-2"
          >
            <div className="grid grid-cols-2 gap-1.5">
              <TextInput
                value={productInput}
                onChange={(e) => setProductInput(e.target.value)}
                placeholder="主产品 / 应用（如 Next.js）"
              />
              <TextInput
                value={versionInput}
                onChange={(e) => setVersionInput(e.target.value)}
                placeholder="版本（如 1.24.0）"
              />
            </div>
            <TextInput
              value={bannerInput}
              onChange={(e) => setBannerInput(e.target.value)}
              placeholder="Banner / HTTP Title（HTTP 服务填页面 title）"
            />
            <TextInput
              value={componentsInput}
              onChange={(e) => setComponentsInput(e.target.value)}
              placeholder="分层组件（如 nginx (reverse-proxy), PostgreSQL (database)）"
            />
            <div className="flex justify-end">
              <Button type="submit" size="xs" variant="primary" disabled={savingAsset}>
                {savingAsset ? "保存中…" : "保存补充信息"}
              </Button>
            </div>
          </form>
        )}
        {Object.keys(asset.meta).length > 0 && (
          <pre className="mt-1.5 overflow-x-auto rounded bg-[var(--color-bg)] p-1.5 font-mono text-[10px] text-[var(--color-muted)]">
            {JSON.stringify(asset.meta, null, 2)}
          </pre>
        )}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-panel)] px-3 py-2 sm:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => onSelectNode(null)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 px-2 py-0.5 text-[11px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 hover:bg-[var(--color-panel-2)]"
            title="返回列表"
          >
            <span>←</span>
            <span>返回</span>
          </button>
          <span
            className="truncate rounded-full px-2 py-0.5 font-mono text-[9px] font-semibold tracking-wide"
            style={{
              color: badgeColor,
              border: `1px solid color-mix(in srgb, ${badgeColor} 38%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${badgeColor} 12%, transparent)`,
            }}
          >
            {badge}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleCopyId(selectedNode.id)}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
            title={`复制 ID: ${selectedNode.id}`}
          >
            <span>{copied ? "已复制 ID" : selectedNode.id.slice(0, 8)}</span>
            {copied ? (
              <IconCheck size={10} className="text-[var(--color-ok)]" />
            ) : (
              <IconCopy size={10} />
            )}
          </button>
          <button
            type="button"
            onClick={() => onSelectNode(null)}
            className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
            title="关闭详情"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-3.5">{body}</div>
    </div>
  );
}

function MultiFactSelectionCard({
  graph,
  selectedFactIds,
  onSelectNode,
  onToggleFactSelection,
  onBackToFactsList,
  onClearSelection,
}: {
  graph: TaskGraph;
  selectedFactIds: readonly string[];
  onSelectNode: (node: SelectedNode) => void;
  onToggleFactSelection?: (factId: string, opts?: { openInspector?: boolean }) => void;
  onBackToFactsList: () => void;
  onClearSelection: () => void;
}): React.ReactElement {
  const summary = useMemo(
    () => summarizeMultiFactPaths(graph, selectedFactIds),
    [graph, selectedFactIds],
  );
  const targetIdSet = useMemo(
    () => new Set(summary.targetFacts.map((f) => f.id)),
    [summary.targetFacts],
  );
  const sharedIdSet = useMemo(
    () => new Set(summary.sharedAncestorFacts.map((f) => f.id)),
    [summary.sharedAncestorFacts],
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-panel)] px-3 py-2 sm:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBackToFactsList}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 px-2 py-0.5 text-[11px] text-[var(--color-text)] transition-colors hover:border-[var(--color-muted)]/60 hover:bg-[var(--color-panel-2)]"
            title="返回 Facts 列表继续勾选"
          >
            <span>←</span>
            <span>列表</span>
          </button>
          <span className="truncate rounded-full border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/12 px-2 py-0.5 font-mono text-[9px] font-semibold tracking-wide text-[var(--color-accent)]">
            联合路径 · {summary.targetFacts.length} Fact
          </span>
        </div>
        <button
          type="button"
          onClick={onClearSelection}
          className="cursor-pointer rounded px-2 py-0.5 font-mono text-[10px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
        >
          清除选中
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden p-3 sm:p-3.5">
        <div className="grid grid-cols-3 gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 p-2.5 text-center">
          <div>
            <div className="font-mono text-sm font-semibold text-[var(--color-accent)] tabular-nums">
              {summary.targetFacts.length}
            </div>
            <div className="text-[10px] text-[var(--color-muted)]">已选目标</div>
          </div>
          <div>
            <div className="font-mono text-sm font-semibold text-[var(--color-text)] tabular-nums">
              {summary.allFacts.length}
            </div>
            <div className="text-[10px] text-[var(--color-muted)]">路径 Fact</div>
          </div>
          <div>
            <div className="font-mono text-sm font-semibold text-[var(--color-warn)] tabular-nums">
              {summary.sharedAncestorFacts.length}
            </div>
            <div className="text-[10px] text-[var(--color-muted)]">共同节点</div>
          </div>
        </div>

        <div className="space-y-1.5">
          <SectionTitle>已选目标 Fact ({summary.targetFacts.length})</SectionTitle>
          <ul className="space-y-1.5">
            {summary.targetFacts.map((fact) => {
              const pathTone = getPathToneColor(fact.path);
              return (
                <li
                  key={fact.id}
                  className="rounded-lg border border-[var(--color-accent)]/45 bg-[var(--color-panel-2)]/60 px-2.5 py-2"
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span
                      className="truncate rounded px-1.5 py-0.2 font-mono text-[9px]"
                      style={{
                        color: pathTone,
                        border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
                        backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
                      }}
                    >
                      #{fact.seq} · {fact.path}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectNode({ kind: "fact", id: fact.id })}
                        className="cursor-pointer font-mono text-[10px] text-[var(--color-accent)] hover:underline"
                      >
                        详情
                      </button>
                      {onToggleFactSelection && (
                        <button
                          type="button"
                          onClick={() => onToggleFactSelection(fact.id, { openInspector: true })}
                          className="cursor-pointer rounded px-1 font-mono text-[11px] text-[var(--color-muted)] hover:bg-[var(--color-panel)] hover:text-[var(--color-text)]"
                          title="移出多选"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="line-clamp-2 text-[11px] leading-relaxed text-[var(--color-text)]">
                    {fact.content}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>

        {summary.sharedAncestorFacts.length > 0 && (
          <div className="space-y-1.5">
            <SectionTitle>共同前置 / 分叉节点 ({summary.sharedAncestorFacts.length})</SectionTitle>
            <ul className="space-y-1">
              {summary.sharedAncestorFacts.map((fact) => (
                <li key={fact.id}>
                  <button
                    type="button"
                    onClick={() => onSelectNode({ kind: "fact", id: fact.id })}
                    className="w-full cursor-pointer rounded-md border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--color-warn)]/70"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span className="truncate text-[var(--color-warn)]">
                        #{fact.seq} · {fact.path}
                      </span>
                      <span className="shrink-0 text-[var(--color-muted)]">查看 →</span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                      {fact.content}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="space-y-1.5">
          <SectionTitle>
            联合推导节点 ({summary.allFacts.length} Fact · {summary.possibilities.length} 步)
          </SectionTitle>
          <ul className="space-y-1">
            {summary.allFacts.map((fact) => {
              const isTarget = targetIdSet.has(fact.id);
              const isShared = sharedIdSet.has(fact.id);
              return (
                <li key={fact.id}>
                  <button
                    type="button"
                    onClick={() => onSelectNode({ kind: "fact", id: fact.id })}
                    className={`w-full cursor-pointer rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                      isTarget
                        ? "border-[var(--color-accent)]/55 bg-[var(--color-accent)]/10"
                        : isShared
                          ? "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/8"
                          : "border-[var(--color-border)] bg-[var(--color-panel-2)]/30 hover:border-[var(--color-muted)]/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 font-mono text-[9px]">
                      <span className="truncate text-[var(--color-muted)]">
                        #{fact.seq} · {fact.path}
                      </span>
                      <span className="shrink-0 text-[var(--color-accent)]">
                        {isTarget ? "目标" : isShared ? "共祖" : "前置"}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-text)]">
                      {fact.content}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

function GoalsTab({
  task,
  graph,
  settingsMeta,
  onSelectNode,
  onGraphMutated,
  onRefreshAll,
  onError,
}: {
  task: Task;
  graph: TaskGraph;
  settingsMeta: SettingsResponse | null;
  onSelectNode: (node: SelectedNode) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onRefreshAll: () => Promise<void>;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [showAdd, setShowAdd] = useState(false);
  const [newDesc, setNewDesc] = useState("");
  const [newKind, setNewKind] = useState<CheckerKind>("manual");
  const [newName, setNewName] = useState("");
  const [newCriteria, setNewCriteria] = useState("");
  const [adding, setAdding] = useState(false);

  const handleAddGoal = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!newDesc.trim()) return;
    setAdding(true);
    onError(null);
    try {
      const created = await api.addGoal(task.id, {
        description: newDesc.trim(),
        checkerKind: newKind,
        checkerName: newName.trim() || null,
        criteria: newCriteria.trim(),
      });
      if (!graph.goals.some((g) => g.id === created.id)) {
        onGraphMutated({ ...graph, goals: [...graph.goals, created] });
      }
      setNewDesc("");
      setNewName("");
      setNewCriteria("");
      setShowAdd(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <SectionTitle>任务目标 ({graph.goals.length})</SectionTitle>
        <Button
          size="xs"
          variant={showAdd ? "ghost" : "primary"}
          onClick={() => setShowAdd(!showAdd)}
        >
          {showAdd ? "收起" : "+ 添加目标"}
        </Button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAddGoal}
          className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 p-2.5"
        >
          <TextInput
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="目标描述 *"
          />
          <div className="grid grid-cols-2 gap-2">
            <Select
              value={newKind}
              onChange={(e) => {
                const kind = e.target.value as CheckerKind;
                setNewKind(kind);
                if (kind === "llm" && !newName) setNewName("default");
                if (kind === "manual") setNewName("");
              }}
            >
              <option value="manual">manual</option>
              <option value="programmatic">programmatic</option>
              <option value="llm">llm</option>
            </Select>
            <CheckerNameInput
              kind={newKind}
              value={newName}
              onChange={setNewName}
              settingsMeta={settingsMeta}
            />
          </div>
          <TextInput
            value={newCriteria}
            onChange={(e) => setNewCriteria(e.target.value)}
            placeholder="判定标准 / 目标匹配规则（可选）"
          />
          <div className="flex justify-end">
            <Button type="submit" size="xs" variant="primary" disabled={adding || !newDesc.trim()}>
              {adding ? "添加中…" : "确认添加"}
            </Button>
          </div>
        </form>
      )}

      {graph.goals.length === 0 ? (
        <p className="text-xs text-[var(--color-muted)]">暂无目标，可点击上方按钮添加。</p>
      ) : (
        <ul className="space-y-2.5">
          {graph.goals.map((goal) => (
            <GoalCard
              key={goal.id}
              task={task}
              goal={goal}
              graph={graph}
              settingsMeta={settingsMeta}
              onSelectNode={onSelectNode}
              onGraphMutated={onGraphMutated}
              onRefreshAll={onRefreshAll}
              onError={onError}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function GoalCard({
  task,
  goal,
  graph,
  settingsMeta,
  onSelectNode,
  onGraphMutated,
  onRefreshAll,
  onError,
}: {
  task: Task;
  goal: Goal;
  graph: TaskGraph;
  settingsMeta: SettingsResponse | null;
  onSelectNode: (node: SelectedNode) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onRefreshAll: () => Promise<void>;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [mode, setMode] = useState<"none" | "edit" | "check" | "verdict">("none");
  const [editKind, setEditKind] = useState<CheckerKind>(goal.checkerKind);
  const [editName, setEditName] = useState(goal.checkerName ?? "");
  const [editCriteria, setEditCriteria] = useState(goal.criteria);
  const [checkResult, setCheckResult] = useState("");
  const [checkDetail, setCheckDetail] = useState("");
  const [verdictPassed, setVerdictPassed] = useState(true);
  const [verdictReason, setVerdictReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [lastOutcome, setLastOutcome] = useState<CheckOutcome | null>(null);

  useEffect(() => {
    setEditKind(goal.checkerKind);
    setEditName(goal.checkerName ?? "");
    setEditCriteria(goal.criteria);
  }, [goal.checkerKind, goal.checkerName, goal.criteria]);

  const handleSaveEdit = async (): Promise<void> => {
    setBusy(true);
    onError(null);
    try {
      const updated = await api.updateGoal(task.id, goal.id, {
        checkerKind: editKind,
        checkerName: editKind === "manual" ? null : editName.trim() || null,
        criteria: editCriteria.trim(),
      });
      onGraphMutated({
        ...graph,
        goals: graph.goals.map((g) => (g.id === updated.id ? updated : g)),
      });
      setMode("none");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunCheck = async (): Promise<void> => {
    setBusy(true);
    onError(null);
    try {
      const outcome = await api.checkGoal(task.id, goal.id, {
        result: checkResult,
        detail: checkDetail || undefined,
      });
      setLastOutcome(outcome);
      await onRefreshAll();
      if (outcome.passed) setMode("none");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitVerdict = async (): Promise<void> => {
    if (!verdictReason.trim()) {
      onError("请填写裁决理由");
      return;
    }
    setBusy(true);
    onError(null);
    try {
      const outcome = await api.submitManualVerdict(task.id, goal.id, {
        passed: verdictPassed,
        reason: verdictReason.trim(),
      });
      setLastOutcome(outcome);
      await onRefreshAll();
      setMode("none");
      setVerdictReason("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li
      className={`rounded-lg border p-3 text-xs transition-colors ${
        goal.satisfied
          ? "border-[var(--color-border)] border-l-2 border-l-[var(--color-ok)] bg-[var(--color-panel-2)]/30"
          : "border-[var(--color-border)] border-l-2 border-l-[var(--color-warn)] bg-[var(--color-panel-2)]/35"
      }`}
    >
      <div className="flex items-start gap-2">
        <span
          className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full"
          style={{
            background: goal.satisfied ? "var(--color-ok)" : "var(--color-warn)",
          }}
        />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => onSelectNode({ kind: "goal", id: goal.id })}
            className="cursor-pointer text-left leading-snug text-[var(--color-text)] hover:text-[var(--color-accent)]"
          >
            {goal.description}
          </button>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--color-muted)]">
            <span>
              {goal.checkerKind}
              {goal.checkerName ? ` / ${goal.checkerName}` : ""}
            </span>
            {goal.satisfied && (
              <span className="text-[var(--color-ok)]">
                已达成
                {goal.satisfiedByFactId && (
                  <>
                    {" @ "}
                    <button
                      type="button"
                      onClick={() => onSelectNode({ kind: "fact", id: goal.satisfiedByFactId! })}
                      className="cursor-pointer underline"
                    >
                      {goal.satisfiedByFactId.slice(0, 6)}
                    </button>
                  </>
                )}
              </span>
            )}
          </div>
          {goal.criteria && (
            <div className="mt-1 text-[10px] text-[var(--color-muted)]">标准: {goal.criteria}</div>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5">
        <Button
          size="xs"
          variant={mode === "edit" ? "primary" : "secondary"}
          onClick={() => setMode(mode === "edit" ? "none" : "edit")}
        >
          配置 Checker
        </Button>
        {!goal.satisfied && goal.checkerKind === "manual" && (
          <Button
            size="xs"
            variant={mode === "verdict" ? "primary" : "secondary"}
            onClick={() => setMode(mode === "verdict" ? "none" : "verdict")}
          >
            人工裁决
          </Button>
        )}
        {!goal.satisfied && goal.checkerKind !== "manual" && (
          <Button
            size="xs"
            variant={mode === "check" ? "primary" : "secondary"}
            onClick={() => setMode(mode === "check" ? "none" : "check")}
          >
            执行校验
          </Button>
        )}
      </div>

      {mode === "edit" && (
        <div className="mt-2 space-y-2 border-t border-[var(--color-border)] pt-2">
          <div className="grid grid-cols-2 gap-2">
            <Select
              value={editKind}
              onChange={(e) => {
                const next = e.target.value as CheckerKind;
                setEditKind(next);
                if (next === "llm" && !editName) setEditName("default");
                if (next === "manual") setEditName("");
              }}
            >
              <option value="manual">manual</option>
              <option value="programmatic">programmatic</option>
              <option value="llm">llm</option>
            </Select>
            <CheckerNameInput
              kind={editKind}
              value={editName}
              onChange={setEditName}
              settingsMeta={settingsMeta}
            />
          </div>
          <TextInput
            value={editCriteria}
            onChange={(e) => setEditCriteria(e.target.value)}
            placeholder="判定标准"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setMode("none")}>
              取消
            </Button>
            <Button size="xs" variant="primary" disabled={busy} onClick={handleSaveEdit}>
              {busy ? "保存中…" : "保存配置"}
            </Button>
          </div>
        </div>
      )}

      {mode === "check" && (
        <div className="mt-2 space-y-2 border-t border-[var(--color-border)] pt-2">
          <TextArea
            rows={2}
            value={checkResult}
            onChange={(e) => setCheckResult(e.target.value)}
            placeholder="输入待检验的发现摘要 / result *"
          />
          <TextInput
            value={checkDetail}
            onChange={(e) => setCheckDetail(e.target.value)}
            placeholder="补充 detail / 原始上下文（可选）"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setMode("none")}>
              取消
            </Button>
            <Button
              size="xs"
              variant="primary"
              disabled={busy || !checkResult.trim()}
              onClick={handleRunCheck}
            >
              {busy ? "检验中…" : "运行 Checker"}
            </Button>
          </div>
        </div>
      )}

      {mode === "verdict" && (
        <div className="mt-2 space-y-2 border-t border-[var(--color-border)] pt-2">
          <div className="flex gap-2">
            <label className="flex cursor-pointer items-center gap-1 text-[11px]">
              <input type="radio" checked={verdictPassed} onChange={() => setVerdictPassed(true)} />
              <span>确认达成 (passed)</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1 text-[11px]">
              <input
                type="radio"
                checked={!verdictPassed}
                onChange={() => setVerdictPassed(false)}
              />
              <span>未达成 (rejected)</span>
            </label>
          </div>
          <TextInput
            value={verdictReason}
            onChange={(e) => setVerdictReason(e.target.value)}
            placeholder="裁决依据 / 理由 *"
          />
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setMode("none")}>
              取消
            </Button>
            <Button size="xs" variant="primary" disabled={busy} onClick={handleSubmitVerdict}>
              {busy ? "提交中…" : "提交人工裁决"}
            </Button>
          </div>
        </div>
      )}

      {lastOutcome && (
        <div
          className={`mt-2 rounded border px-2 py-1.5 text-[10px] ${
            lastOutcome.passed
              ? "border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 text-[var(--color-ok)]"
              : "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 text-[var(--color-warn)]"
          }`}
        >
          {lastOutcome.passed ? "通过" : "未通过"}: {lastOutcome.reason}
        </div>
      )}
    </li>
  );
}

function CheckerNameInput({
  kind,
  value,
  onChange,
  settingsMeta,
}: {
  kind: CheckerKind;
  value: string;
  onChange: (value: string) => void;
  settingsMeta: SettingsResponse | null;
}): React.ReactElement {
  const registered =
    kind === "programmatic"
      ? (settingsMeta?.checkers.programmatic ?? [])
      : kind === "llm"
        ? (settingsMeta?.checkers.llm ?? ["default"])
        : [];
  const datalistId = `checker-${kind}-names`;

  return (
    <>
      <TextInput
        list={datalistId}
        disabled={kind === "manual"}
        value={kind === "manual" ? "" : value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={kind === "manual" ? "无需 Checker" : "Checker 名称"}
      />
      <datalist id={datalistId}>
        {registered.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </>
  );
}

type FactFilter = "all" | "breakthrough" | "positive" | "dynamic" | "negative" | "reserved";

function FactsTab({
  task,
  graph,
  agents,
  factSources,
  onJumpToToolCall,
  selectedNode,
  selectedFactIds = EMPTY_SELECTED_FACT_IDS,
  onSelectNode,
  onToggleFactSelection,
  onSelectFactIds,
  onOpenMultiFactInspect,
  onClearSelection,
  pathFilter,
  onChangePathFilter,
  onGraphMutated,
  onError,
}: {
  task: Task;
  graph: TaskGraph;
  agents: AgentRunSummary[];
  factSources: Record<string, FactSourceLink>;
  onJumpToToolCall?: (source: FactSourceLink) => void;
  selectedNode: SelectedNode;
  selectedFactIds?: readonly string[];
  onSelectNode: (node: SelectedNode) => void;
  onToggleFactSelection?: (factId: string) => void;
  onSelectFactIds?: (factIds: string[]) => void;
  onOpenMultiFactInspect?: () => void;
  onClearSelection?: () => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<FactFilter>("all");
  const [formOpen, setFormOpen] = useState(false);

  const [factContent, setFactContent] = useState("");
  const [factPath, setFactPath] = useState("manual/external");
  const [factAssetId, setFactAssetId] = useState("");
  const [busy, setBusy] = useState(false);

  const query = search.trim().toLowerCase();

  const assetsById = useMemo(() => {
    const map = new Map<string, Asset>();
    for (const a of graph.assets) map.set(a.id, a);
    return map;
  }, [graph.assets]);

  const branchCountByFactId = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of graph.possibilities) {
      for (const sid of p.sources ?? []) {
        map.set(sid, (map.get(sid) ?? 0) + 1);
      }
    }
    return map;
  }, [graph.possibilities]);

  const factCounts = useMemo(() => {
    let breakthrough = 0;
    let dynamic = 0;
    let negative = 0;
    let reserved = 0;
    let positive = 0;
    for (const f of graph.facts) {
      if (isBreakthroughFact(f)) breakthrough += 1;
      if (f.dynamic) dynamic += 1;
      if (f.path.startsWith("__")) reserved += 1;
      else if (isNegativeOrBlockedFactPath(f.path)) negative += 1;
      else positive += 1;
    }
    return { all: graph.facts.length, breakthrough, positive, dynamic, negative, reserved };
  }, [graph.facts]);

  const filteredFacts = useMemo(() => {
    return [...graph.facts]
      .filter((f) => (!pathFilter ? true : f.path === pathFilter))
      .filter((f) => {
        if (categoryFilter === "all") return true;
        if (categoryFilter === "breakthrough") return isBreakthroughFact(f);
        if (categoryFilter === "dynamic") return Boolean(f.dynamic);
        if (categoryFilter === "reserved") return f.path.startsWith("__");
        if (categoryFilter === "negative") return isNegativeOrBlockedFactPath(f.path);
        return !f.path.startsWith("__") && !isNegativeOrBlockedFactPath(f.path);
      })
      .filter((f) =>
        !query
          ? true
          : f.content.toLowerCase().includes(query) || f.path.toLowerCase().includes(query),
      )
      .sort((a, b) => b.seq - a.seq);
  }, [categoryFilter, graph.facts, pathFilter, query]);

  const handleAddFact = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!factContent.trim() || !factPath.trim()) return;
    setBusy(true);
    onError(null);
    try {
      const fact = await api.addFact(task.id, {
        content: factContent.trim(),
        path: factPath.trim(),
        assetId: factAssetId || null,
      });
      if (!graph.facts.some((f) => f.id === fact.id)) {
        onGraphMutated({ ...graph, facts: [...graph.facts, fact] });
      }
      onSelectNode({ kind: "fact", id: fact.id });
      setFactContent("");
      setFormOpen(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <Button
          size="xs"
          variant={formOpen ? "primary" : "secondary"}
          onClick={() => setFormOpen((open) => !open)}
        >
          + 录入 Fact
        </Button>
        {pathFilter && (
          <button
            type="button"
            onClick={() => onChangePathFilter("")}
            className="cursor-pointer rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]"
          >
            {pathFilter} ×
          </button>
        )}
      </div>

      {formOpen && (
        <form
          onSubmit={handleAddFact}
          className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 p-2.5"
        >
          <TextArea
            rows={2}
            value={factContent}
            onChange={(e) => setFactContent(e.target.value)}
            placeholder="外部发现 / 事实描述 *"
          />
          <div className="grid grid-cols-2 gap-2">
            <TextInput
              value={factPath}
              onChange={(e) => setFactPath(e.target.value)}
              placeholder="path，如 recon/web *"
            />
            <Select value={factAssetId} onChange={(e) => setFactAssetId(e.target.value)}>
              <option value="">不关联资产</option>
              {graph.assets.map((asset) => (
                <option key={asset.id} value={asset.id}>
                  {asset.kind}: {asset.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="primary"
              disabled={busy || !factContent.trim() || !factPath.trim()}
            >
              {busy ? "写入中…" : "写入 Fact"}
            </Button>
          </div>
        </form>
      )}

      <div className="space-y-1.5">
        <TextInput
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索 Fact 内容或 path…"
        />
        <div className="flex flex-wrap gap-1">
          {(
            [
              { key: "all", label: `全部 (${factCounts.all})` },
              { key: "breakthrough", label: `★ 突破 (${factCounts.breakthrough})` },
              { key: "positive", label: `正向 (${factCounts.positive})` },
              { key: "dynamic", label: `动态 (${factCounts.dynamic})` },
              { key: "negative", label: `排除/拦截 (${factCounts.negative})` },
              { key: "reserved", label: `保留 (${factCounts.reserved})` },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setCategoryFilter(item.key)}
              className={`cursor-pointer rounded border px-2 py-0.5 text-[10px] transition-colors ${
                categoryFilter === item.key
                  ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                  : "border-[var(--color-border)] bg-[var(--color-bg)]/60 text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {selectedFactIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-accent)]/45 bg-[var(--color-accent)]/10 px-2.5 py-2 text-[11px]">
          <span className="font-mono text-[10px] font-medium text-[var(--color-accent)]">
            已选 {selectedFactIds.length} 个 Fact（图谱同步展示路径）
          </span>
          <div className="flex items-center gap-1.5">
            {selectedFactIds.length >= 2 && onOpenMultiFactInspect && (
              <button
                type="button"
                onClick={onOpenMultiFactInspect}
                className="cursor-pointer rounded border border-[var(--color-accent)]/50 bg-[var(--color-accent)]/20 px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)]/30"
              >
                联合路径摘要
              </button>
            )}
            <button
              type="button"
              onClick={() => (onClearSelection ? onClearSelection() : onSelectNode(null))}
              className="cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-0.5 font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-text)]"
            >
              清空
            </button>
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle>Facts ({filteredFacts.length})</SectionTitle>
          {filteredFacts.length > 1 && onSelectFactIds && (
            <button
              type="button"
              onClick={() => {
                const filteredIds = filteredFacts.map((f) => f.id);
                const allSelected = filteredIds.every((id) => selectedFactIds.includes(id));
                if (allSelected) {
                  const filteredSet = new Set(filteredIds);
                  onSelectFactIds(selectedFactIds.filter((id) => !filteredSet.has(id)));
                } else {
                  const merged = new Set([...selectedFactIds, ...filteredIds]);
                  onSelectFactIds([...merged]);
                }
              }}
              className="cursor-pointer font-mono text-[10px] text-[var(--color-accent)] hover:underline"
              title="勾选当前筛选结果中的全部 Fact 以叠加展示路径"
            >
              {filteredFacts.every((f) => selectedFactIds.includes(f.id))
                ? "取消全选当前"
                : `全选当前 (${filteredFacts.length})`}
            </button>
          )}
        </div>
        {filteredFacts.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无匹配的 Fact。</p>
        ) : (
          <ul className="space-y-1.5">
            {filteredFacts.map((fact) => (
              <FactRow
                key={fact.id}
                fact={fact}
                asset={fact.assetId ? assetsById.get(fact.assetId) : undefined}
                branchCount={branchCountByFactId.get(fact.id) ?? 0}
                source={resolveFactJumpTarget(fact, factSources, agents)}
                selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
                multiSelected={selectedFactIds.includes(fact.id)}
                onToggleMultiSelect={
                  onToggleFactSelection ? () => onToggleFactSelection(fact.id) : undefined
                }
                onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
                onFilterPath={(path) => onChangePathFilter(pathFilter === path ? "" : path)}
                onJumpToToolCall={onJumpToToolCall}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

type PossibilityFilter = "all" | "open" | "concluded" | "superseded";
type PossibilitySort = "seq_desc" | "cost_asc";

function PossibilitiesTab({
  task,
  graph,
  selectedNode,
  onSelectNode,
  pathFilter,
  onChangePathFilter,
  presetSourceFactId,
  onConsumedPreset,
  onGraphMutated,
  onError,
}: {
  task: Task;
  graph: TaskGraph;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
  presetSourceFactId: string | null;
  onConsumedPreset: () => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<PossibilityFilter>("all");
  const [sortMode, setSortMode] = useState<PossibilitySort>("seq_desc");
  const [formOpen, setFormOpen] = useState(false);

  const [posDesc, setPosDesc] = useState("");
  const [posPath, setPosPath] = useState("");
  const [posSources, setPosSources] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!presetSourceFactId) return;
    setFormOpen(true);
    setPosSources((prev) =>
      prev.includes(presetSourceFactId) ? prev : [...prev, presetSourceFactId],
    );
    const srcFact = graph.facts.find((f) => f.id === presetSourceFactId);
    if (srcFact && !posPath) {
      setPosPath(srcFact.path.startsWith("__") ? "manual/explore" : srcFact.path);
    }
    onConsumedPreset();
  }, [graph.facts, onConsumedPreset, posPath, presetSourceFactId]);

  const query = search.trim().toLowerCase();

  const statusCounts = useMemo(() => {
    let open = 0;
    let concluded = 0;
    let superseded = 0;
    for (const p of graph.possibilities) {
      const done = Boolean(p.toFactId || p.toGoalId || (p.targets?.length ?? 0) > 0);
      if (done) concluded += 1;
      else if (p.supersededAt) superseded += 1;
      else open += 1;
    }
    return { all: graph.possibilities.length, open, concluded, superseded };
  }, [graph.possibilities]);

  const filteredPossibilities = useMemo(() => {
    return [...graph.possibilities]
      .filter((p) => (!pathFilter ? true : p.path === pathFilter))
      .filter((p) => {
        if (statusFilter === "all") return true;
        const concluded = Boolean(p.toFactId || p.toGoalId || (p.targets?.length ?? 0) > 0);
        const superseded = Boolean(p.supersededAt);
        if (statusFilter === "concluded") return concluded;
        if (statusFilter === "superseded") return !concluded && superseded;
        return !concluded && !superseded;
      })
      .filter((p) =>
        !query
          ? true
          : p.description.toLowerCase().includes(query) || p.path.toLowerCase().includes(query),
      )
      .sort((a, b) => {
        if (sortMode === "cost_asc") {
          const estA = computeChecklistEstimate(a.costProfile) ?? 999;
          const estB = computeChecklistEstimate(b.costProfile) ?? 999;
          if (Math.abs(estA - estB) > 1e-6) return estA - estB;
        }
        return b.seq - a.seq;
      });
  }, [graph.possibilities, pathFilter, query, sortMode, statusFilter]);

  const handleDeclarePos = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!posDesc.trim() || posSources.length === 0) return;
    setBusy(true);
    onError(null);
    try {
      const p = await api.declarePossibility(task.id, {
        description: posDesc.trim(),
        from: posSources,
        ...(posPath.trim() ? { path: posPath.trim() } : {}),
      });
      if (!graph.possibilities.some((item) => item.id === p.id)) {
        onGraphMutated({ ...graph, possibilities: [...graph.possibilities, p] });
      }
      onSelectNode({ kind: "possibility", id: p.id });
      setPosDesc("");
      setPosSources([]);
      setFormOpen(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleSourceFact = (id: string): void => {
    setPosSources((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <Button
          size="xs"
          variant={formOpen ? "primary" : "secondary"}
          onClick={() => setFormOpen((open) => !open)}
        >
          + 声明方向
        </Button>
        {pathFilter && (
          <button
            type="button"
            onClick={() => onChangePathFilter("")}
            className="cursor-pointer rounded bg-[var(--color-accent)]/15 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]"
          >
            {pathFilter} ×
          </button>
        )}
      </div>

      {formOpen && (
        <form
          onSubmit={handleDeclarePos}
          className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 p-2.5"
        >
          <TextInput
            value={posDesc}
            onChange={(e) => setPosDesc(e.target.value)}
            placeholder="探索方向描述（例如：测试 /admin 弱口令）*"
          />
          <TextInput
            value={posPath}
            onChange={(e) => setPosPath(e.target.value)}
            placeholder="path（留空则继承来源 Fact 的 path）"
          />
          <div>
            <div className="mb-1 text-[10px] text-[var(--color-muted)]">
              来源 Fact（至少选 1 个，已选 {posSources.length} 个）*
            </div>
            <div className="max-h-28 space-y-1 overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-1.5">
              {graph.facts.map((fact) => (
                <label
                  key={fact.id}
                  className="flex cursor-pointer items-start gap-1.5 rounded px-1 py-0.5 text-[11px] hover:bg-[var(--color-panel-2)]"
                >
                  <input
                    type="checkbox"
                    checked={posSources.includes(fact.id)}
                    onChange={() => toggleSourceFact(fact.id)}
                    className="mt-0.5"
                  />
                  <span className="truncate text-[var(--color-text)]">
                    <span className="mr-1 font-mono text-[10px] text-[var(--color-muted)]">
                      #{fact.seq}
                    </span>
                    {fact.content}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="primary"
              disabled={busy || !posDesc.trim() || posSources.length === 0}
            >
              {busy ? "提交中…" : "声明方向"}
            </Button>
          </div>
        </form>
      )}

      <div className="space-y-1.5">
        <TextInput
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索 Possibility 描述或 path…"
        />
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap gap-1">
            {(
              [
                { key: "all", label: `全部 (${statusCounts.all})` },
                { key: "open", label: `活跃 (${statusCounts.open})` },
                { key: "concluded", label: `已结题 (${statusCounts.concluded})` },
                { key: "superseded", label: `已替代 (${statusCounts.superseded})` },
              ] as const
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setStatusFilter(item.key)}
                className={`cursor-pointer rounded border px-2 py-0.5 text-[10px] transition-colors ${
                  statusFilter === item.key
                    ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]/60 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="flex items-center rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-0.5 text-[10px]">
            <button
              type="button"
              onClick={() => setSortMode("seq_desc")}
              className={`cursor-pointer rounded px-1.5 py-0.5 transition-colors ${
                sortMode === "seq_desc"
                  ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              最新
            </button>
            <button
              type="button"
              onClick={() => setSortMode("cost_asc")}
              className={`cursor-pointer rounded px-1.5 py-0.5 transition-colors ${
                sortMode === "cost_asc"
                  ? "bg-[var(--color-panel-2)] text-[var(--color-accent)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
              title="按 cost_profile 清单预估成本从低到高排序"
            >
              预估 Cost ↑
            </button>
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <SectionTitle>Possibilities ({filteredPossibilities.length})</SectionTitle>
        {filteredPossibilities.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无匹配的探索方向。</p>
        ) : (
          <ul className="space-y-1.5">
            {filteredPossibilities.map((p) => (
              <PossibilityRow
                key={p.id}
                possibility={p}
                selected={selectedNode?.kind === "possibility" && selectedNode.id === p.id}
                onSelect={() => onSelectNode({ kind: "possibility", id: p.id })}
                onFilterPath={(path) => onChangePathFilter(pathFilter === path ? "" : path)}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function sourceNameOrTool(source: FactSourceLink): string {
  return `${source.toolName ?? "tool"} (${source.toolCallId ?? "locator"})`;
}

function describeCostProfileBadges(
  profile?: PossibilityCostProfile,
  compact = false,
): Array<{ label: string; color: string }> {
  if (!profile) return [];
  const tags: Array<{ label: string; color: string }> = [];
  if (profile.expectedCost) {
    tags.push({
      label: compact ? profile.expectedCost : `代价:${profile.expectedCost}`,
      color:
        profile.expectedCost === "easy"
          ? "var(--color-ok)"
          : profile.expectedCost === "hard"
            ? "var(--color-danger, #ef4444)"
            : "var(--color-warn)",
    });
  }
  if (profile.needBruteforce) {
    tags.push({ label: "爆破/枚举", color: "var(--color-danger, #ef4444)" });
  }
  if (profile.preconditionsMet === false) {
    tags.push({ label: "缺前置条件", color: "var(--color-warn)" });
  } else if (!compact && profile.preconditionsMet === true) {
    tags.push({ label: "前置就绪", color: "var(--color-ok)" });
  }
  if (profile.directSignalStrength === "strong") {
    tags.push({ label: "强线索", color: "var(--color-accent)" });
  } else if (!compact && profile.directSignalStrength) {
    tags.push({ label: `线索:${profile.directSignalStrength}`, color: "var(--color-muted)" });
  }
  if (profile.goalProximity === "direct_goal") {
    tags.push({ label: "直达目标", color: "var(--color-ok)" });
  } else if (!compact && profile.goalProximity) {
    tags.push({ label: `距离:${profile.goalProximity}`, color: "var(--color-muted)" });
  }
  if (!compact) {
    if (profile.scope) {
      tags.push({ label: `范围:${profile.scope}`, color: "var(--color-muted)" });
    }
    if (profile.estimatedTurns) {
      tags.push({ label: `轮次:${profile.estimatedTurns}`, color: "var(--color-muted)" });
    }
    if (profile.needHeavyAnalysis) {
      tags.push({ label: "重度分析", color: "var(--color-warn)" });
    }
    if (profile.requiresStateMutation) {
      tags.push({ label: "修改状态", color: "var(--color-warn)" });
    }
    if (profile.requiresExternalDependency) {
      tags.push({ label: "外部依赖", color: "var(--color-muted)" });
    }
    if (profile.reproducibility) {
      tags.push({ label: `复现:${profile.reproducibility}`, color: "var(--color-muted)" });
    }
  }
  return tags;
}

function PossibilityRow({
  possibility,
  selected,
  onSelect,
  onFilterPath,
}: {
  possibility: Possibility;
  selected: boolean;
  onSelect: () => void;
  onFilterPath?: (path: string) => void;
}): React.ReactElement {
  const targetCount = possibility.targets?.length || (possibility.toFactId ? 1 : 0);
  const concluded = Boolean(possibility.toFactId || possibility.toGoalId || targetCount > 0);
  const superseded = Boolean(!concluded && possibility.supersededAt);
  const dormant = Boolean(!concluded && !superseded && possibility.dormantAt);
  const stateLabel = concluded
    ? "已结题"
    : superseded
      ? "已替代"
      : dormant
        ? "已冻结"
        : possibility.owner
          ? "执行中"
          : "待派发";
  const stateColor = concluded
    ? "var(--color-ok)"
    : superseded || dormant
      ? "var(--color-muted)"
      : possibility.owner
        ? "var(--color-warn)"
        : "var(--color-accent)";
  const pathTone = getPathToneColor(possibility.path || "");
  const checklistEst = computeChecklistEstimate(possibility.costProfile);
  const compactTags = describeCostProfileBadges(possibility.costProfile, true);

  return (
    <li>
      <div
        className={`w-full rounded-lg border px-2.5 py-2 text-left transition-all ${
          selected
            ? "border-[var(--color-accent)] bg-[var(--color-panel-2)] shadow-xs"
            : "border-[var(--color-border)] bg-[var(--color-panel-2)]/25 hover:border-[var(--color-muted)]/50 hover:bg-[var(--color-panel-2)]/60"
        } ${superseded ? "opacity-60" : ""}`}
      >
        <div className="flex items-start justify-between gap-2">
          <button type="button" onClick={onSelect} className="min-w-0 flex-1 cursor-pointer text-left">
            <p className="line-clamp-2 text-[11px] font-medium leading-snug text-[var(--color-text)]">
              {possibility.description}
            </p>
          </button>
          <span
            className="shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[9px]"
            style={{
              color: stateColor,
              border: `1px solid color-mix(in srgb, ${stateColor} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${stateColor} 10%, transparent)`,
            }}
          >
            {stateLabel}
          </span>
        </div>

        {(compactTags.length > 0 || checklistEst !== null) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {checklistEst !== null && (
              <span className="rounded border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-1 py-0.2 font-mono text-[9px] text-[var(--color-accent)]">
                cost≈{checklistEst.toFixed(1)}
              </span>
            )}
            {compactTags.map((tag) => (
              <span
                key={tag.label}
                className="rounded px-1 py-0.2 font-mono text-[9px]"
                style={{
                  color: tag.color,
                  border: `1px solid color-mix(in srgb, ${tag.color} 32%, transparent)`,
                  backgroundColor: `color-mix(in srgb, ${tag.color} 8%, transparent)`,
                }}
              >
                {tag.label}
              </span>
            ))}
          </div>
        )}

        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span>#{possibility.seq}</span>
            {possibility.path && (
              <button
                type="button"
                onClick={() => onFilterPath?.(possibility.path)}
                title="点击按此 path 筛选"
                className="cursor-pointer truncate rounded px-1 py-0.2 hover:underline"
                style={{
                  color: pathTone,
                  border: `1px solid color-mix(in srgb, ${pathTone} 30%, transparent)`,
                  backgroundColor: `color-mix(in srgb, ${pathTone} 8%, transparent)`,
                }}
              >
                {possibility.path}
              </button>
            )}
            {possibility.owner && <span className="truncate">@{possibility.owner}</span>}
          </div>
          {concluded && (
            <span className="shrink-0 text-[9px] text-[var(--color-ok)]">
              {possibility.toGoalId
                ? "★ 达成 Goal"
                : targetCount > 0
                  ? `✓ +${targetCount} Fact`
                  : "✓ 已收敛"}
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

function FactRow({
  fact,
  asset,
  branchCount,
  source,
  selected,
  multiSelected = false,
  onToggleMultiSelect,
  onSelect,
  onFilterPath,
  onJumpToToolCall,
}: {
  fact: Fact;
  asset?: Asset;
  branchCount: number;
  source: FactSourceLink | null;
  selected: boolean;
  multiSelected?: boolean;
  onToggleMultiSelect?: () => void;
  onSelect: () => void;
  onFilterPath?: (path: string) => void;
  onJumpToToolCall?: (source: FactSourceLink) => void;
}): React.ReactElement {
  const hasToolCallTarget = Boolean(
    source && (source.toolCallId !== null || source.messageIndex !== null),
  );
  const pathTone = getPathToneColor(fact.path);
  const breakthrough = isBreakthroughFact(fact);
  const highlighted = selected || multiSelected;
  return (
    <li>
      <div
        className={`w-full rounded-lg border px-2.5 py-2 text-left transition-all ${
          highlighted
            ? "border-[var(--color-accent)] bg-[var(--color-panel-2)] shadow-xs"
            : breakthrough
              ? "border-[var(--color-warn)]/45 bg-[var(--color-warn)]/8 hover:border-[var(--color-warn)]/70 hover:bg-[var(--color-warn)]/12"
              : "border-[var(--color-border)] bg-[var(--color-panel-2)]/25 hover:border-[var(--color-muted)]/50 hover:bg-[var(--color-panel-2)]/60"
        }`}
      >
        <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {onToggleMultiSelect && (
              <button
                type="button"
                role="checkbox"
                aria-checked={multiSelected}
                aria-label={`多选 Fact #${fact.seq}`}
                title={multiSelected ? "从多选路径中移出" : "加入多选路径（可勾选多个同时查看）"}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleMultiSelect();
                }}
                className={`inline-flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded border text-[9px] transition-colors ${
                  multiSelected
                    ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-[#091018]"
                    : "border-[var(--color-muted)]/60 bg-[var(--color-bg)]/70 text-transparent hover:border-[var(--color-accent)]"
                }`}
              >
                <IconCheck size={9} />
              </button>
            )}
            {breakthrough && (
              <span className="rounded border border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 px-1 py-0.2 font-mono text-[9px] font-semibold text-[var(--color-warn)]">
                ★ 突破
              </span>
            )}
            <button
              type="button"
              onClick={() => onFilterPath?.(fact.path)}
              title="点击按此 path 筛选"
              className="cursor-pointer truncate rounded px-1.5 py-0.2 font-mono text-[9px] hover:underline"
              style={{
                color: pathTone,
                border: `1px solid color-mix(in srgb, ${pathTone} 35%, transparent)`,
                backgroundColor: `color-mix(in srgb, ${pathTone} 10%, transparent)`,
              }}
            >
              {fact.path}
            </button>
            {fact.dynamic && (
              <span className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/12 px-1 py-0.2 font-mono text-[9px] text-[var(--color-warn)]">
                dynamic{fact.containerEpoch ? ` E${fact.containerEpoch}` : ""}
              </span>
            )}
            {asset && (
              <span
                className="max-w-36 truncate rounded border border-[var(--color-border)] bg-[var(--color-bg)]/70 px-1 py-0.2 font-mono text-[9px] text-[var(--color-muted)]"
                title={asset.name}
              >
                {asset.name}
              </span>
            )}
          </div>
          <span className="shrink-0 font-mono text-[9px] text-[var(--color-muted)] tabular-nums">
            #{fact.seq} · {fact.origin}
          </span>
        </div>

        <button
          type="button"
          onClick={(event) => {
            if (
              onToggleMultiSelect &&
              (event.shiftKey || event.ctrlKey || event.metaKey)
            ) {
              onToggleMultiSelect();
              return;
            }
            onSelect();
          }}
          className="w-full cursor-pointer text-left"
        >
          <p className="line-clamp-3 text-[11px] leading-relaxed text-[var(--color-text)]">
            {fact.content}
          </p>
        </button>

        {(branchCount > 0 || (source && onJumpToToolCall)) && (
          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[9px] text-[var(--color-muted)]">
            <span>{branchCount > 0 ? `延伸 ${branchCount} 条方向` : ""}</span>
            {source && onJumpToToolCall && (
              <button
                type="button"
                onClick={() => onJumpToToolCall(source)}
                title={
                  hasToolCallTarget
                    ? `跳转到 ${formatAgentSourceLabel(source)} 的 ${source.toolName ?? "tool"} (${source.toolCallId ?? "locator"})`
                    : `查看来源 ${formatAgentSourceLabel(source)}`
                }
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9px] transition-colors ${
                  hasToolCallTarget
                    ? "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 text-[var(--color-warn)] hover:border-[var(--color-warn)]/70 hover:bg-[var(--color-warn)]/20"
                    : "border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 text-[var(--color-accent)] hover:border-[var(--color-accent)]/65 hover:bg-[var(--color-accent)]/20"
                }`}
              >
                {hasToolCallTarget ? <IconWrench size={9} /> : <IconAgents size={9} />}
                <span>{hasToolCallTarget ? `${source.toolName ?? "tool"} →` : "Agent →"}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

function filterTaskAssets(task: Task, graph: TaskGraph): Asset[] {
  const referencedIds = new Set<string>();
  for (const fact of graph.facts) {
    if (fact.assetId) {
      referencedIds.add(fact.assetId);
    }
  }
  return graph.assets.filter(
    (asset) =>
      asset.taskId === task.id ||
      referencedIds.has(asset.id) ||
      Boolean(
        task.externalId && asset.taskId == null && asset.meta["unique_code"] === task.externalId,
      ),
  );
}

function AssetsTab({
  projectId,
  task,
  graph,
  selectedNode,
  onSelectNode,
  onGraphMutated,
  onRefreshAll,
  onError,
}: {
  projectId: string;
  task: Task;
  graph: TaskGraph;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onRefreshAll: () => Promise<void>;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [scope, setScope] = useState<"task" | "project">("task");
  const [showAdd, setShowAdd] = useState(false);
  const [kind, setKind] = useState<AssetKind>("host");
  const [name, setName] = useState("");
  const [product, setProduct] = useState("");
  const [version, setVersion] = useState("");
  const [banner, setBanner] = useState("");
  const [state, setState] = useState<AssetState>("unknown");
  const [taskOnly, setTaskOnly] = useState(Boolean(task.externalId));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTaskOnly(Boolean(task.externalId));
  }, [task.id, task.externalId]);

  const taskAssets = useMemo(() => filterTaskAssets(task, graph), [task, graph]);
  const visibleAssets = scope === "task" ? taskAssets : graph.assets;

  const handleAddAsset = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    onError(null);
    try {
      await api.createAsset(projectId, {
        ...(taskOnly ? { taskId: task.id } : {}),
        kind,
        name: name.trim(),
        state,
        ...(product.trim() ? { product: product.trim() } : {}),
        ...(version.trim() ? { version: version.trim() } : {}),
        ...(banner.trim() ? { banner: banner.trim() } : {}),
      });
      await onRefreshAll();
      setScope(taskOnly ? "task" : "project");
      setName("");
      setProduct("");
      setVersion("");
      setBanner("");
      setShowAdd(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStateChange = async (asset: Asset, nextState: AssetState): Promise<void> => {
    onError(null);
    try {
      const updated = await api.updateAsset(asset.id, { state: nextState });
      onGraphMutated({
        ...graph,
        assets: graph.assets.map((a) => (a.id === updated.id ? updated : a)),
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <SectionTitle>
            {scope === "task" ? "任务资产" : "全部可见资产"} ({visibleAssets.length})
          </SectionTitle>
          <div className="inline-flex rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 p-0.5 text-[10px]">
            <button
              type="button"
              onClick={() => setScope("task")}
              className={`cursor-pointer rounded px-1.5 py-0.5 ${
                scope === "task"
                  ? "bg-[var(--color-accent)]/20 text-[var(--color-text)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              本任务 {taskAssets.length}
            </button>
            <button
              type="button"
              onClick={() => setScope("project")}
              className={`cursor-pointer rounded px-1.5 py-0.5 ${
                scope === "project"
                  ? "bg-[var(--color-accent)]/20 text-[var(--color-text)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              含项目共享 {graph.assets.length}
            </button>
          </div>
        </div>
        <Button
          size="xs"
          variant={showAdd ? "ghost" : "primary"}
          onClick={() => setShowAdd(!showAdd)}
        >
          {showAdd ? "收起" : "+ 添加资产"}
        </Button>
      </div>

      {showAdd && (
        <form
          onSubmit={handleAddAsset}
          className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/60 p-2.5"
        >
          <div className="grid grid-cols-2 gap-2">
            <Select value={kind} onChange={(e) => setKind(e.target.value as AssetKind)}>
              {ASSET_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </Select>
            <Select value={state} onChange={(e) => setState(e.target.value as AssetState)}>
              {ASSET_STATES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </div>
          <TextInput
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="资产标识（IP / URL / 域名 / 服务）*"
          />
          <div className="grid grid-cols-2 gap-2">
            <TextInput
              value={product}
              onChange={(e) => setProduct(e.target.value)}
              placeholder="产品 / 组件（可选，如 nginx）"
            />
            <TextInput
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="版本（可选，如 1.24.0）"
            />
          </div>
          <TextInput
            value={banner}
            onChange={(e) => setBanner(e.target.value)}
            placeholder="Banner / HTTP Title（可选，HTTP 服务填页面 title）"
          />
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
            <input
              type="checkbox"
              checked={taskOnly}
              onChange={(e) => setTaskOnly(e.target.checked)}
              className="rounded border-[var(--color-border)] bg-[var(--color-bg)]"
            />
            <span>仅当前任务可见（单任务容器/私有目标，不计入项目资产）</span>
          </label>
          <div className="flex justify-end">
            <Button type="submit" size="xs" variant="primary" disabled={busy || !name.trim()}>
              {busy ? "创建中…" : "添加资产"}
            </Button>
          </div>
        </form>
      )}

      {visibleAssets.length === 0 ? (
        <div className="space-y-1.5 text-xs text-[var(--color-muted)]">
          <p>{scope === "task" ? "当前任务暂无专属或已关联资产。" : "当前暂无可用资产记录。"}</p>
          {scope === "task" && graph.assets.length > 0 && (
            <button
              type="button"
              onClick={() => setScope("project")}
              className="cursor-pointer text-[11px] text-[var(--color-accent)] hover:underline"
            >
              查看项目共享资产 ({graph.assets.length})
            </button>
          )}
        </div>
      ) : (
        <ul className="space-y-1.5">
          {visibleAssets.map((asset) => {
            const isSelected = selectedNode?.kind === "asset" && selectedNode.id === asset.id;
            const shortId = asset.id.replace(/^asset_/, "").slice(0, 6);
            const uniqueCode =
              typeof asset.meta["unique_code"] === "string" ? asset.meta["unique_code"] : "";
            const fp = getAssetDetails(asset);
            const scopeLabel = asset.taskId === task.id ? "本任务" : "项目共享";
            return (
              <li
                key={asset.id}
                className={`flex items-center justify-between gap-2 rounded border px-2.5 py-2 text-xs ${
                  isSelected
                    ? "border-[var(--color-accent)] bg-[var(--color-panel-2)]"
                    : "border-[var(--color-border)] bg-[var(--color-panel-2)]/30"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectNode({ kind: "asset", id: asset.id })}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-[11px] text-[var(--color-text)]">
                      {asset.name}
                    </span>
                    {fp.label && (
                      <span className="shrink-0 rounded bg-[var(--color-accent)]/15 px-1.5 py-0.2 font-mono text-[10px] text-[var(--color-accent)]">
                        {fp.label}
                      </span>
                    )}
                    {fp.components
                      .filter((c) => !fp.product || c.name.toLowerCase() !== fp.product.toLowerCase())
                      .map((comp, idx) => (
                        <span
                          key={`${comp.name}-${comp.role ?? idx}`}
                          className="shrink-0 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/80 px-1.5 py-0.2 font-mono text-[10px] text-[var(--color-muted)]"
                        >
                          {formatAssetComponent(comp)}
                        </span>
                      ))}
                  </div>
                  {fp.banner && (
                    <div
                      className="truncate font-mono text-[10px] text-[var(--color-text)]/80"
                      title={fp.banner}
                    >
                      banner: {fp.banner}
                    </div>
                  )}
                  <div className="font-mono text-[10px] text-[var(--color-muted)]">
                    {asset.kind} · {scopeLabel}
                    {uniqueCode ? ` · ${uniqueCode}` : ""} · {shortId}
                  </div>
                </button>
                <Select
                  value={asset.state}
                  onChange={(e) => void handleStateChange(asset, e.target.value as AssetState)}
                  className="!w-28 shrink-0 !py-1 text-[11px]"
                >
                  {ASSET_STATES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function TraceTab({
  task,
  graph,
  logs,
  onError,
}: {
  task: Task;
  graph: TaskGraph;
  logs: LogEntry[];
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [progressText, setProgressText] = useState("");
  const [reflog, setReflog] = useState<ReflogEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const refreshTrace = async (): Promise<void> => {
    setLoading(true);
    onError(null);
    try {
      const [prog, entries] = await Promise.all([api.progress(task.id), api.reflog(task.id)]);
      setProgressText(prog.content);
      setReflog(entries);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshTrace();
  }, [task.id]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <SectionTitle>运行 Trace & 日志</SectionTitle>
        <Button size="xs" onClick={() => void refreshTrace()} disabled={loading}>
          <IconRefresh size={11} className={loading ? "animate-spin" : ""} />
          <span>{loading ? "加载中…" : "刷新"}</span>
        </Button>
      </div>

      {/* Live SSE Log */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--color-muted)]">
          实时事件日志 ({logs.length})
        </div>
        {logs.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">尚无事件日志。</p>
        ) : (
          <ul className="max-h-36 space-y-1 overflow-y-auto rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[10px]">
            {logs.slice(0, 40).map((entry, idx) => (
              <li
                key={idx}
                className={
                  entry.level === "error"
                    ? "text-[var(--color-danger)]"
                    : entry.level === "warn"
                      ? "text-[var(--color-warn)]"
                      : "text-[var(--color-muted)]"
                }
              >
                <span className="mr-1.5 opacity-60">{entry.at}</span>
                {entry.message}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* progress.log */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--color-muted)]">progress.log</div>
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[10px] leading-relaxed text-[var(--color-muted)]">
          {progressText.trim() ? progressText : "暂无 progress.log 记录。"}
        </pre>
      </div>

      {/* Branches & Refs */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--color-muted)]">
          分支 ({graph.branches.length}) / 指针 ({graph.refs.length})
        </div>
        {graph.refs.length === 0 && graph.branches.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无分支信息。</p>
        ) : (
          <ul className="space-y-1 font-mono text-[10px]">
            {graph.refs.map((ref) => {
              const branch = graph.branches.find((b) => b.id === ref.branchId);
              return (
                <li
                  key={ref.name}
                  className="flex items-center justify-between rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-2 py-1"
                >
                  <span className="text-[var(--color-accent)]">{ref.name}</span>
                  <span className="text-[var(--color-muted)]">
                    → {branch?.name ?? ref.branchId.slice(0, 8)} ({branch?.state ?? "?"})
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Reflog */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--color-muted)]">
          Reflog ({reflog.length})
        </div>
        {reflog.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无 Reflog 记录。</p>
        ) : (
          <ul className="max-h-40 space-y-1 overflow-y-auto font-mono text-[10px]">
            {reflog.slice(0, 30).map((entry) => (
              <li
                key={entry.id}
                className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[var(--color-muted)]"
              >
                <div className="flex items-center justify-between text-[var(--color-text)]">
                  <span>{entry.refName}</span>
                  <span className="text-[var(--color-muted)]">
                    {entry.fromBranch ? `${entry.fromBranch.slice(0, 6)} → ` : ""}
                    {entry.toBranch.slice(0, 6)}
                  </span>
                </div>
                {entry.reason && <div className="truncate opacity-80">{entry.reason}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
