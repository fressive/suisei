import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import {
  api,
  formatAssetComponent,
  getAssetDetails,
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
  type ProjectSettings,
  type ReflogEntry,
  type SettingsResponse,
  type Task,
  type TaskGraph,
  type TaskReport,
} from "../api.ts";
const ReportTab = lazy(() =>
  import("./ReportTab.tsx").then((m) => ({ default: m.ReportTab })),
);
import { resolveFactJumpTarget, type SelectedNode } from "../state.ts";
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
  projectSettings?: ProjectSettings | null;
  task: Task | null;
  graph: TaskGraph | null;
  agents?: AgentRunSummary[];
  factSources?: Record<string, FactSourceLink>;
  liveReport?: TaskReport | null;
  onJumpToToolCall?: (source: FactSourceLink) => void;
  onJumpToAgentRun?: (agentId: string) => void;
  onTaskUpdated?: (updatedTask: Task) => void;
  selectedNode: SelectedNode;
  onSelectNode: (node: SelectedNode) => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
  settingsMeta: SettingsResponse | null;
  logs: LogEntry[];
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onRefreshAll: () => Promise<void>;
}

const EMPTY_FACT_SOURCES: Record<string, FactSourceLink> = {};
const EMPTY_AGENTS: AgentRunSummary[] = [];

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

type InspectorTab = "goals" | "facts" | "possibilities" | "assets" | "report" | "trace";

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
  projectSettings = null,
  task,
  graph,
  agents = EMPTY_AGENTS,
  factSources = EMPTY_FACT_SOURCES,
  liveReport = null,
  onJumpToToolCall,
  onJumpToAgentRun,
  onTaskUpdated,
  selectedNode,
  onSelectNode,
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
    (p) => !p.toFactId && !p.toGoalId && !p.supersededAt,
  ).length;
  const taskAssetCount = filterTaskAssets(task, graph).length;

  const handleJumpDeclareFromFact = (factId: string): void => {
    setDeclarePresetFactId(factId);
    setTab("possibilities");
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {selectedNode && (
        <SelectedNodeCard
          graph={graph}
          agents={agents}
          factSources={factSources}
          onJumpToToolCall={onJumpToToolCall}
          selectedNode={selectedNode}
          onSelectNode={onSelectNode}
          onDeclareFromFact={handleJumpDeclareFromFact}
          onGraphMutated={onGraphMutated}
          onError={setActionError}
        />
      )}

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
          active={tab === "report"}
          onClick={() => setTab("report")}
          label="报告"
          badge={
            liveReport && liveReport.taskId === task.id
              ? liveReport.status === "generating"
                ? "…"
                : liveReport.status === "ready"
                  ? "✓"
                  : liveReport.status === "failed"
                    ? "!"
                    : undefined
              : undefined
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
            onSelectNode={onSelectNode}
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
        {tab === "report" && (
          <Suspense
            fallback={
              <div className="p-4 text-xs text-[var(--color-muted)]">正在加载报告面板…</div>
            }
          >
            <ReportTab
              task={task}
              projectSettings={projectSettings}
              liveReport={liveReport}
              onTaskUpdated={(updatedTask) => {
                onTaskUpdated?.(updatedTask);
                void onRefreshAll();
              }}
              onJumpToAgentRun={onJumpToAgentRun}
              onError={setActionError}
            />
          </Suspense>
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

function SelectedNodeCard({
  graph,
  agents,
  factSources,
  onJumpToToolCall,
  selectedNode,
  onSelectNode,
  onDeclareFromFact,
  onGraphMutated,
  onError,
}: {
  graph: TaskGraph;
  agents: AgentRunSummary[];
  factSources: Record<string, FactSourceLink>;
  onJumpToToolCall?: (source: FactSourceLink) => void;
  selectedNode: NonNullable<SelectedNode>;
  onSelectNode: (node: SelectedNode) => void;
  onDeclareFromFact: (factId: string) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onError: (msg: string | null) => void;
}): React.ReactElement | null {
  const [copied, setCopied] = useState(false);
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
  }, [selectedAsset?.id]);

  const handleCopyId = (id: string): void => {
    void navigator.clipboard?.writeText(id);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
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
    badge = "FACT";
    body = (
      <>
        <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--color-text)]">
          {fact.content}
        </p>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-[var(--color-muted)]">
          <span className="break-all">path: {fact.path}</span>
          <span>origin: {fact.origin}</span>
          <span>seq: #{fact.seq}</span>
          {fact.discoveredBy && <span className="break-all">by: {fact.discoveredBy}</span>}
        </div>
        {factSource && (
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] text-[var(--color-muted)]">
            <span className="shrink-0">来源 Agent: {formatAgentSourceLabel(factSource)}</span>
            {factSource.toolCallId && (
              <span
                className="min-w-0 max-w-full truncate text-[var(--color-warn)]"
                title={factSource.toolCallId}
              >
                call: {factSource.toolCallId}
              </span>
            )}
          </div>
        )}
        {fact.assetId && (
          <button
            type="button"
            onClick={() => onSelectNode({ kind: "asset", id: fact.assetId! })}
            className="mt-1.5 cursor-pointer font-mono text-[10px] text-[var(--color-accent)] hover:underline"
          >
            关联资产: {fact.assetId.slice(0, 8)} →
          </button>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {factSource && onJumpToToolCall && (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => onJumpToToolCall(factSource)}
              title={
                hasToolCallTarget
                  ? `跳转到 ${formatAgentSourceLabel(factSource)} 的 ${factSource.toolName ?? "tool"} (${factSource.toolCallId ?? "locator"})`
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
                  ? `跳转 Tool Call · ${factSource.toolName ?? "tool"}`
                  : `查看来源 Agent (${factSource.agentId.slice(0, 12)})`}
              </span>
            </Button>
          )}
          <Button size="xs" onClick={() => onDeclareFromFact(fact.id)}>
            + 基于此 Fact 声明方向
          </Button>
        </div>
      </>
    );
  } else if (selectedNode.kind === "possibility") {
    const p = graph.possibilities.find((item) => item.id === selectedNode.id);
    if (!p) return null;
    const targetFactIds =
      p.targets && p.targets.length > 0 ? p.targets : p.toFactId ? [p.toFactId] : [];
    badge =
      targetFactIds.length > 0 || p.toGoalId ? "POSSIBILITY · CONCLUDED" : "POSSIBILITY · OPEN";
    badgeColor = "var(--color-warn)";
    body = (
      <>
        <p className="mt-1 text-xs leading-relaxed text-[var(--color-text)]">{p.description}</p>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-[var(--color-muted)]">
          <span>path: {p.path || "-"}</span>
          <span>owner: {p.owner ?? "未认领"}</span>
          <span>creator: {p.creator}</span>
        </div>
        {(p.sources?.length ?? 0) > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-[var(--color-muted)]">
            <span>来源:</span>
            {p.sources?.map((srcId) => (
              <button
                key={srcId}
                type="button"
                onClick={() => onSelectNode({ kind: "fact", id: srcId })}
                className="cursor-pointer rounded bg-[var(--color-panel-2)] px-1 font-mono text-[10px] text-[var(--color-accent)] hover:underline"
              >
                fact:{srcId.slice(0, 6)}
              </button>
            ))}
          </div>
        )}
        {(targetFactIds.length > 0 || p.toGoalId) && (
          <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-[var(--color-muted)]">
            <span>产出:</span>
            {targetFactIds.map((tgtId) => (
              <button
                key={tgtId}
                type="button"
                onClick={() => onSelectNode({ kind: "fact", id: tgtId })}
                className="cursor-pointer rounded bg-[var(--color-panel-2)] px-1 font-mono text-[10px] text-[var(--color-accent)] hover:underline"
              >
                fact:{tgtId.slice(0, 6)}
              </button>
            ))}
            {p.toGoalId && (
              <button
                type="button"
                onClick={() => onSelectNode({ kind: "goal", id: p.toGoalId! })}
                className="cursor-pointer rounded bg-[var(--color-panel-2)] px-1 font-mono text-[10px] text-[var(--color-accent)] hover:underline"
              >
                goal:{p.toGoalId.slice(0, 6)}
              </button>
            )}
          </div>
        )}
      </>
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
    <div className="max-h-[38vh] shrink-0 overflow-y-auto overflow-x-hidden border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/55 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] sm:px-3.5 sm:py-3">
      <div className="flex items-center justify-between gap-2">
        <span
          className="rounded-full px-2 py-0.5 font-mono text-[9px] font-semibold tracking-wide"
          style={{
            color: badgeColor,
            border: `1px solid color-mix(in srgb, ${badgeColor} 38%, transparent)`,
            backgroundColor: `color-mix(in srgb, ${badgeColor} 12%, transparent)`,
          }}
        >
          {badge}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleCopyId(selectedNode.id)}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
            title={`复制 ID: ${selectedNode.id}`}
          >
            <span>{copied ? "已复制" : selectedNode.id.slice(0, 8)}</span>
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
            title="取消选中"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>
      {body}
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

function FactsTab({
  task,
  graph,
  agents,
  factSources,
  onJumpToToolCall,
  selectedNode,
  onSelectNode,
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
  onSelectNode: (node: SelectedNode) => void;
  pathFilter: string;
  onChangePathFilter: (path: string) => void;
  onGraphMutated: (nextGraph: TaskGraph) => void;
  onError: (msg: string | null) => void;
}): React.ReactElement {
  const [search, setSearch] = useState("");
  const [formOpen, setFormOpen] = useState(false);

  const [factContent, setFactContent] = useState("");
  const [factPath, setFactPath] = useState("manual/external");
  const [factAssetId, setFactAssetId] = useState("");
  const [busy, setBusy] = useState(false);

  const query = search.trim().toLowerCase();

  const filteredFacts = useMemo(() => {
    return [...graph.facts]
      .filter((f) => (!pathFilter ? true : f.path === pathFilter))
      .filter((f) =>
        !query
          ? true
          : f.content.toLowerCase().includes(query) || f.path.toLowerCase().includes(query),
      )
      .sort((a, b) => b.seq - a.seq);
  }, [graph.facts, pathFilter, query]);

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

      <TextInput
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="搜索 Fact…"
      />

      <div className="space-y-1.5">
        <SectionTitle>Facts ({filteredFacts.length})</SectionTitle>
        {filteredFacts.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无匹配的 Fact。</p>
        ) : (
          <ul className="space-y-1">
            {filteredFacts.map((fact) => (
              <FactRow
                key={fact.id}
                fact={fact}
                source={resolveFactJumpTarget(fact, factSources, agents)}
                selected={selectedNode?.kind === "fact" && selectedNode.id === fact.id}
                onSelect={() => onSelectNode({ kind: "fact", id: fact.id })}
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

  const filteredPossibilities = useMemo(() => {
    return [...graph.possibilities]
      .filter((p) => (!pathFilter ? true : p.path === pathFilter))
      .filter((p) => {
        if (statusFilter === "all") return true;
        const concluded = Boolean(p.toFactId || p.toGoalId);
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
      .sort((a, b) => b.seq - a.seq);
  }, [graph.possibilities, pathFilter, query, statusFilter]);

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
          placeholder="搜索 Possibility…"
        />
        <div className="flex flex-wrap gap-1">
          {(
            [
              { key: "all", label: "全部" },
              { key: "open", label: "活跃/待探" },
              { key: "concluded", label: "已结题" },
              { key: "superseded", label: "已替代" },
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
      </div>

      <div className="space-y-1.5">
        <SectionTitle>Possibilities ({filteredPossibilities.length})</SectionTitle>
        {filteredPossibilities.length === 0 ? (
          <p className="text-[11px] text-[var(--color-muted)]">暂无匹配的探索方向。</p>
        ) : (
          <ul className="space-y-1">
            {filteredPossibilities.map((p) => (
              <PossibilityRow
                key={p.id}
                possibility={p}
                selected={selectedNode?.kind === "possibility" && selectedNode.id === p.id}
                onSelect={() => onSelectNode({ kind: "possibility", id: p.id })}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function PossibilityRow({
  possibility,
  selected,
  onSelect,
}: {
  possibility: Possibility;
  selected: boolean;
  onSelect: () => void;
}): React.ReactElement {
  const concluded = Boolean(possibility.toFactId || possibility.toGoalId);
  const superseded = Boolean(!concluded && possibility.supersededAt);
  const stateLabel = concluded
    ? "done"
    : superseded
      ? "replaced"
      : possibility.owner
        ? "claimed"
        : "open";
  const stateColor = concluded
    ? "var(--color-ok)"
    : superseded
      ? "var(--color-muted)"
      : possibility.owner
        ? "var(--color-warn)"
        : "var(--color-accent)";

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={`w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-all ${
          selected
            ? "border-[var(--color-accent)] bg-[var(--color-panel-2)] shadow-xs"
            : "border-[var(--color-border)] bg-[var(--color-panel-2)]/25 hover:border-[var(--color-muted)]/50 hover:bg-[var(--color-panel-2)]/60"
        } ${superseded ? "opacity-60" : ""}`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[11px] font-medium text-[var(--color-text)]">
            {possibility.description}
          </span>
          <span
            className="shrink-0 rounded-full px-1.5 py-0.2 font-mono text-[9px] uppercase"
            style={{
              color: stateColor,
              border: `1px solid color-mix(in srgb, ${stateColor} 35%, transparent)`,
              backgroundColor: `color-mix(in srgb, ${stateColor} 10%, transparent)`,
            }}
          >
            {stateLabel}
          </span>
        </div>
        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
          <span>#{possibility.seq}</span>
          <span className="truncate">{possibility.path || "-"}</span>
        </div>
      </button>
    </li>
  );
}

function FactRow({
  fact,
  source,
  selected,
  onSelect,
  onJumpToToolCall,
}: {
  fact: Fact;
  source: FactSourceLink | null;
  selected: boolean;
  onSelect: () => void;
  onJumpToToolCall?: (source: FactSourceLink) => void;
}): React.ReactElement {
  const hasToolCallTarget = Boolean(
    source && (source.toolCallId !== null || source.messageIndex !== null),
  );
  return (
    <li>
      <div
        className={`w-full rounded-lg border px-2.5 py-2 text-left transition-all ${
          selected
            ? "border-[var(--color-accent)] bg-[var(--color-panel-2)] shadow-xs"
            : "border-[var(--color-border)] bg-[var(--color-panel-2)]/25 hover:border-[var(--color-muted)]/50 hover:bg-[var(--color-panel-2)]/60"
        }`}
      >
        <button type="button" onClick={onSelect} className="w-full cursor-pointer text-left">
          <p className="line-clamp-2 text-[11px] leading-snug text-[var(--color-text)]">
            {fact.content}
          </p>
        </button>
        <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
          <button
            type="button"
            onClick={onSelect}
            className="min-w-0 flex-1 cursor-pointer truncate text-left"
          >
            #{fact.seq} · {fact.origin} · {fact.path}
          </button>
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
