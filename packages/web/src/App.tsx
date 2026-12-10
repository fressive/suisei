import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import {
  api,
  type AgentRunSummary,
  type BackgroundProcessSummary,
  type FactSourceLink,
  type GraphEvent,
  type ImportProjectResult,
  type ModelCatalogResponse,
  type PlatformSyncResult,
  type Project,
  type SettingsResponse,
  type SseStatus,
  type Task,
  type TaskGraph,
  type TaskPlatformInfo,
  type TaskReport,
  type TaskRunBudget,
  type TaskRunInfo,
  type TaskStatus,
  type TokenUsageSummary,
} from "./api.ts";
import { describeBudgetTone, formatBudgetCountdown } from "./components/budgetDisplay.ts";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { GraphView } from "./components/GraphView.tsx";
import { InspectorPanel, type LogEntry } from "./components/InspectorPanel.tsx";
import { TaskPlatformBar } from "./components/TaskPlatformBar.tsx";

const CHUNK_RELOAD_STORAGE_KEY = "suisei_chunk_reload_at";

function lazyWithReload<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    try {
      return await loader();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isChunkError =
        /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError|text\/html/i.test(
          msg,
        );
      if (isChunkError && typeof window !== "undefined") {
        try {
          const lastAt = Number(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY) || "0");
          if (!Number.isFinite(lastAt) || Date.now() - lastAt > 15_000) {
            window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now()));
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
        } catch {
          // Ignore storage errors and fall through to ErrorBoundary.
        }
      }
      throw error;
    }
  });
}

const AgentsPanel = lazyWithReload(() =>
  import("./components/AgentsPanel.tsx").then((m) => ({ default: m.AgentsPanel })),
);
const AnalyticsView = lazyWithReload(() =>
  import("./components/AnalyticsView.tsx").then((m) => ({ default: m.AnalyticsView })),
);
const BackgroundTasksPanel = lazyWithReload(() =>
  import("./components/BackgroundTasksPanel.tsx").then((m) => ({
    default: m.BackgroundTasksPanel,
  })),
);
const ReportTab = lazyWithReload(() =>
  import("./components/ReportTab.tsx").then((m) => ({ default: m.ReportTab })),
);
const ProjectModal = lazyWithReload(() =>
  import("./components/ProjectModal.tsx").then((m) => ({ default: m.ProjectModal })),
);
const ProjectExportModal = lazyWithReload(() =>
  import("./components/ProjectTransferModals.tsx").then((m) => ({
    default: m.ProjectExportModal,
  })),
);
const ProjectImportModal = lazyWithReload(() =>
  import("./components/ProjectTransferModals.tsx").then((m) => ({
    default: m.ProjectImportModal,
  })),
);
const ProjectView = lazyWithReload(() =>
  import("./components/ProjectView.tsx").then((m) => ({ default: m.ProjectView })),
);
const SettingsModal = lazyWithReload(() =>
  import("./components/SettingsModal.tsx").then((m) => ({ default: m.SettingsModal })),
);
const TaskModal = lazyWithReload(() =>
  import("./components/TaskModal.tsx").then((m) => ({ default: m.TaskModal })),
);
/**
 * Live time-budget indicator.
 *
 * Shows what is actually left, not what was granted: the soft budget is the
 * current round's remaining grant, the hard budget is what is left of the
 * Task's cumulative ceiling. A `null` side is unenforced and renders as `—`,
 * never `0`, so a Task with no budget does not look doomed.
 */
function BudgetIndicator({ budget }: { budget: TaskRunBudget }): React.ReactElement {
  const tone = describeBudgetTone(budget.remainingSoftMs, budget.remainingHardMs);
  const color =
    tone === "exhausted"
      ? "text-[var(--color-danger,#ef4444)]"
      : tone === "warning"
        ? "text-[var(--color-warn)]"
        : "text-[var(--color-muted)]";
  const soft = formatBudgetCountdown(budget.remainingSoftMs);
  const hard = formatBudgetCountdown(budget.remainingHardMs);
  return (
    <span
      className={`inline-flex items-center gap-1 font-mono text-[10px] tabular-nums ${color}`}
      title={`软预算剩余 ${soft}（本轮配额 ${formatBudgetCountdown(budget.softBudgetMs)}）；硬预算剩余 ${hard}（累计上限 ${formatBudgetCountdown(budget.hardBudgetMs)}）；已用时 ${formatBudgetCountdown(budget.elapsedMs)}`}
    >
      <IconTimeline size={10} className="opacity-70" />
      <span>软 {soft}</span>
      <span className="opacity-40">/</span>
      <span>硬 {hard}</span>
    </span>
  );
}

const TaskTimelinePanel = lazyWithReload(() =>
  import("./components/TaskTimelinePanel.tsx").then((m) => ({ default: m.TaskTimelinePanel })),
);
import {
  EMPTY_TOKEN_SUMMARY,
  mergeTokenUsageSummaries,
  TokenSummaryInline,
  TokenUsageCard,
} from "./components/TokenUsagePanel.tsx";
import { Button, ConfirmModal, SectionTitle, StatusBadge } from "./components/ui.tsx";
import {
  BrandMark,
  IconAgents,
  IconAnalytics,
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFolder,
  IconGraph,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconReport,
  IconSearch,
  IconSettings,
  IconStop,
  IconTasks,
  IconTimeline,
  IconTrash,
  IconUpload,
  IconWrench,
} from "./components/icons.tsx";
import {
  applyEvent,
  applyTaskEventToList,
  collectTaskCategories,
  filterTaskItems,
  loadUiPreferences,
  mergeProjectTasks,
  saveUiPreferences,
  selectTaskSortField,
  sortTaskItems,
  touchTaskActivityInList,
  type AutoRefreshInterval,
  type FocusedToolCall,
  type TaskSortConfig,
  type TaskSortField,
  type TaskStatusFilter,
  UNCATEGORIZED_TASK_CATEGORY,
  type SelectedNode,
  type UiPreferences,
} from "./state.ts";

function formatEventLog(event: GraphEvent): LogEntry | null {
  const at = new Date().toLocaleTimeString();
  switch (event.type) {
    case "log":
      return { level: event.level, message: event.message, at };
    case "goal_added":
      return { level: "info", message: `新增目标: ${event.goal.description}`, at };
    case "goal_satisfied":
      return { level: "info", message: `目标达成: ${event.goal.description}`, at };
    case "possibility_concluded":
      return { level: "info", message: `探索收敛: ${event.possibility.description}`, at };
    case "ref_moved":
      return { level: "info", message: `指针 ${event.ref.name}: ${event.reason}`, at };
    case "task_status":
      return { level: "info", message: `任务状态变更 → ${event.status}`, at };
    case "task_run":
      return {
        level: "info",
        message: event.running ? "编排循环已启动" : "编排循环已结束",
        at,
      };
    case "agent_updated":
      if (event.agent.status === "running" && event.agent.messageCount > 0) {
        return null;
      }
      return {
        level: event.agent.status === "failed" ? "error" : "info",
        message: `Agent ${event.agent.id.slice(0, 12)} (${event.agent.kind}) → ${event.agent.status}`,
        at,
      };
    case "task_report_updated":
      return {
        level: event.report.status === "failed" ? "error" : "info",
        message:
          event.report.status === "ready"
            ? "ReportAgent 报告已生成"
            : event.report.status === "generating"
              ? "ReportAgent 正在生成报告…"
              : event.report.status === "failed"
                ? `ReportAgent 生成失败: ${event.report.error ?? "未知错误"}`
                : "任务报告已更新",
        at,
      };
    default:
      return null;
  }
}

export function App(): React.ReactElement {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [sidebarTaskQuery, setSidebarTaskQuery] = useState("");
  const [sidebarStatusFilter, setSidebarStatusFilter] = useState<TaskStatusFilter>("all");
  const [sidebarCategoryFilter, setSidebarCategoryFilter] = useState("all");
  const [mainView, setMainView] = useState<"project" | "task" | "analytics">("task");
  const [mobilePane, setMobilePane] = useState<"sidebar" | "main" | "inspector">("main");
  const [taskCenterTab, setTaskCenterTab] = useState<
    "graph" | "timeline" | "agents" | "tasks" | "report"
  >("graph");
  const [taskRunning, setTaskRunning] = useState(false);
  const [taskRunInfo, setTaskRunInfo] = useState<TaskRunInfo | null>(null);
  const [taskPlatform, setTaskPlatform] = useState<TaskPlatformInfo | null>(null);
  const [taskTokenSnapshot, setTaskTokenSnapshot] = useState<TokenUsageSummary | null>(null);
  const [taskBackgroundTasks, setTaskBackgroundTasks] = useState<BackgroundProcessSummary[]>([]);
  const [backgroundTasksLoading, setBackgroundTasksLoading] = useState(false);
  const [taskReport, setTaskReport] = useState<TaskReport | null>(null);
  const [showTaskTokens, setShowTaskTokens] = useState(false);
  const [projectsCollapsed, setProjectsCollapsed] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [graph, setGraph] = useState<TaskGraph | null>(null);
  const [taskAgents, setTaskAgents] = useState<AgentRunSummary[]>([]);
  const [factSources, setFactSources] = useState<Record<string, FactSourceLink>>({});
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [focusedToolCall, setFocusedToolCall] = useState<FocusedToolCall | null>(null);
  const [agentDetailRevision, setAgentDetailRevision] = useState(0);
  const jumpCounterRef = useRef(0);
  const factSourcesRefreshTimerRef = useRef<number | null>(null);
  const selectedAgentIdRef = useRef<string | null>(null);
  selectedAgentIdRef.current = selectedAgentId;
  const tasksRef = useRef<Task[]>(tasks);
  tasksRef.current = tasks;
  const selectedTaskIdRef = useRef<string | null>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const [selectedNode, setSelectedNode] = useState<SelectedNode>(null);
  const [selectedFactIds, setSelectedFactIds] = useState<string[]>([]);
  const [multiFactInspectOpen, setMultiFactInspectOpen] = useState(false);
  const [pathFilter, setPathFilter] = useState("");
  const [sseStatus, setSseStatus] = useState<SseStatus>("connecting");
  const [globalSseStatus, setGlobalSseStatus] = useState<SseStatus>("connecting");
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [settingsMeta, setSettingsMeta] = useState<SettingsResponse | null>(null);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogResponse | null>(null);
  const [uiPrefs, setUiPrefs] = useState<UiPreferences>(() => loadUiPreferences());
  const [error, setError] = useState<string | null>(null);

  // Modals & action busy flags
  const [projectModal, setProjectModal] = useState<{ open: boolean; project: Project | null }>({
    open: false,
    project: null,
  });
  const [exportProjectTarget, setExportProjectTarget] = useState<Project | null>(null);
  const [importProjectModalOpen, setImportProjectModalOpen] = useState(false);
  const [projectViewRevision, setProjectViewRevision] = useState(0);
  const [syncingProjectId, setSyncingProjectId] = useState<string | null>(null);
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const [reopenTaskAfterProject, setReopenTaskAfterProject] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [deleteTaskConfirmOpen, setDeleteTaskConfirmOpen] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [taskActionBusy, setTaskActionBusy] = useState(false);
  const [refreshingHome, setRefreshingHome] = useState(false);
  const [projectRefreshSignal, setProjectRefreshSignal] = useState<{
    seq: number;
    includeContainers: boolean;
  }>({ seq: 0, includeContainers: false });
  const refreshInFlightRef = useRef(false);
  const sseStatusRef = useRef<SseStatus>(sseStatus);
  sseStatusRef.current = sseStatus;
  const globalSseStatusRef = useRef<SseStatus>(globalSseStatus);
  globalSseStatusRef.current = globalSseStatus;
  const lastFullListRefreshAtRef = useRef(0);
  const modelCatalogRef = useRef<ModelCatalogResponse | null>(modelCatalog);
  modelCatalogRef.current = modelCatalog;
  const modelCatalogPromiseRef = useRef<Promise<ModelCatalogResponse | null> | null>(null);
  const taskRunningRef = useRef(taskRunning);
  taskRunningRef.current = taskRunning;
  const isProjectViewRef = useRef(false);
  const isAnalyticsViewRef = useRef(false);

  const handleUpdateUiPrefs = useCallback((next: UiPreferences) => {
    setUiPrefs(next);
    saveUiPreferences(next);
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const next = await api.settings();
      setSettingsMeta(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshModelCatalog = useCallback(async (): Promise<ModelCatalogResponse | null> => {
    if (modelCatalogPromiseRef.current) {
      return modelCatalogPromiseRef.current;
    }
    const pending = api
      .models()
      .then((catalog) => {
        setModelCatalog(catalog);
        return catalog;
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
        return null;
      })
      .finally(() => {
        modelCatalogPromiseRef.current = null;
      });
    modelCatalogPromiseRef.current = pending;
    return pending;
  }, []);

  const ensureModelCatalog = useCallback(async (): Promise<ModelCatalogResponse | null> => {
    if (modelCatalogRef.current) return modelCatalogRef.current;
    return refreshModelCatalog();
  }, [refreshModelCatalog]);

  useEffect(() => {
    if (settingsModalOpen || projectModal.open || taskCenterTab === "agents") {
      void ensureModelCatalog();
    }
  }, [ensureModelCatalog, projectModal.open, settingsModalOpen, taskCenterTab]);

  const loadOverview = useCallback(async () => {
    try {
      // Load settings in parallel without blocking sidebar/project/task initialization,
      // and defer the large model catalog until a settings/project/models modal opens.
      void api
        .settings()
        .then((settings) => {
          setSettingsMeta(settings);
        })
        .catch(() => null);

      const [projectList, taskList] = await Promise.all([api.projects(), api.tasks()]);
      lastFullListRefreshAtRef.current = Date.now();
      setProjects(projectList);
      setTasks(taskList);
      setSelectedProjectId((curr) =>
        curr && !projectList.some((p) => p.id === curr) ? null : curr,
      );
      setSelectedTaskId((curr) => {
        if (curr && taskList.some((t) => t.id === curr)) return curr;
        return taskList[0]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const refreshTaskDetail = useCallback(async (taskId: string) => {
    try {
      const [detail, snapshot, sourcesRes] = await Promise.all([
        api.task(taskId),
        api.graph(taskId),
        api
          .taskFactSources(taskId)
          .catch(() => ({ sources: {} as Record<string, FactSourceLink> })),
      ]);
      setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)));
      setTaskRunning(Boolean(detail.running));
      setTaskRunInfo(detail.runInfo ?? null);
      setTaskTokenSnapshot(detail.tokenUsage ?? null);
      setTaskBackgroundTasks(detail.backgroundTasks ?? []);
      setTaskPlatform(detail.platform ?? null);
      setGraph(snapshot);
      setFactSources(sourcesRes.sources);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshTasksOnly = useCallback(async () => {
    try {
      const taskList = await api.tasks();
      setTasks(taskList);
    } catch {
      // ignore transient error
    }
  }, []);

  const runHomeRefresh = useCallback(async (options?: { manual?: boolean }) => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const manual = Boolean(options?.manual);
    if (manual) setRefreshingHome(true);
    try {
      const nowMs = Date.now();
      const shouldSyncLists =
        manual ||
        globalSseStatusRef.current !== "open" ||
        nowMs - lastFullListRefreshAtRef.current >= 30_000;

      if (shouldSyncLists) {
        const [projectList, taskList] = await Promise.all([api.projects(), api.tasks()]);
        lastFullListRefreshAtRef.current = Date.now();
        setProjects((prev) =>
          JSON.stringify(prev) === JSON.stringify(projectList) ? prev : projectList,
        );
        setTasks((prev) => (JSON.stringify(prev) === JSON.stringify(taskList) ? prev : taskList));
        setSelectedProjectId((curr) =>
          curr && !projectList.some((p) => p.id === curr) ? null : curr,
        );
        setSelectedTaskId((curr) => {
          if (curr && taskList.some((t) => t.id === curr)) return curr;
          return curr ? (taskList[0]?.id ?? null) : null;
        });
      }

      if (isProjectViewRef.current) {
        setProjectRefreshSignal((curr) => ({ seq: curr.seq + 1, includeContainers: manual }));
      } else if (!isAnalyticsViewRef.current) {
        const taskId = selectedTaskIdRef.current;
        if (taskId && (manual || sseStatusRef.current !== "open")) {
          const [detail, snapshot, agentsRes, sourcesRes] = await Promise.all([
            api.task(taskId),
            api.graph(taskId),
            api.taskAgents(taskId).catch(() => null),
            api.taskFactSources(taskId).catch(() => null),
          ]);
          if (selectedTaskIdRef.current !== taskId) return;
          setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)));
          setTaskRunning(Boolean(detail.running));
          setTaskRunInfo(detail.runInfo ?? null);
          setTaskTokenSnapshot(detail.tokenUsage ?? null);
          setTaskBackgroundTasks(detail.backgroundTasks ?? []);
          setTaskPlatform(detail.platform ?? null);
          setGraph((prev) =>
            prev && JSON.stringify(prev) === JSON.stringify(snapshot) ? prev : snapshot,
          );
          if (agentsRes) {
            setTaskAgents((prev) =>
              JSON.stringify(prev) === JSON.stringify(agentsRes.agents) ? prev : agentsRes.agents,
            );
          }
          if (sourcesRes) {
            setFactSources((prev) =>
              JSON.stringify(prev) === JSON.stringify(sourcesRes.sources)
                ? prev
                : sourcesRes.sources,
            );
          }
        }
      }
    } catch (err) {
      if (manual) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      refreshInFlightRef.current = false;
      if (manual) setRefreshingHome(false);
    }
  }, []);

  useEffect(() => {
    if (uiPrefs.autoRefreshSec <= 0) return;
    const intervalMs = uiPrefs.autoRefreshSec * 1000;
    let lastRefreshAt = Date.now();
    const trigger = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      lastRefreshAt = Date.now();
      void runHomeRefresh({ manual: false });
    };
    const timer = window.setInterval(trigger, intervalMs);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && Date.now() - lastRefreshAt >= intervalMs) {
        trigger();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [runHomeRefresh, uiPrefs.autoRefreshSec]);

  const handleProjectTasksSynced = useCallback((projectId: string, projectTasks: Task[]) => {
    setTasks((prev) => mergeProjectTasks(prev, projectId, projectTasks));
  }, []);

  useEffect(() => {
    let hadError = false;
    const unsubscribe = api.subscribeGlobalEvents(
      (event) => {
        setTasks((prev) => applyTaskEventToList(prev, event).tasks);
        const { unknownTaskId } = applyTaskEventToList(tasksRef.current, event);
        if (unknownTaskId) {
          void refreshTasksOnly();
        }
      },
      (status) => {
        setGlobalSseStatus(status);
        if (status === "error") {
          hadError = true;
        } else if (status === "open" && hadError) {
          hadError = false;
          void refreshTasksOnly();
          if (selectedTaskIdRef.current) {
            void refreshTaskDetail(selectedTaskIdRef.current);
          }
        }
      },
      { types: ["task_status", "task_run"] },
    );
    return unsubscribe;
  }, [refreshTaskDetail, refreshTasksOnly]);

  const refreshTaskAgents = useCallback(async (taskId: string) => {
    setAgentsLoading(true);
    try {
      const [res, sourcesRes] = await Promise.all([
        api.taskAgents(taskId),
        api
          .taskFactSources(taskId)
          .catch(() => ({ sources: {} as Record<string, FactSourceLink> })),
      ]);
      if (selectedTaskIdRef.current !== taskId) return;
      setTaskAgents(res.agents);
      setFactSources(sourcesRes.sources);
    } catch {
      // ignore transient agent fetch failure
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  const refreshBackgroundTasks = useCallback(async (taskId: string, silent = false) => {
    if (!silent) setBackgroundTasksLoading(true);
    try {
      const res = await api.taskBackgroundTasks(taskId);
      if (selectedTaskIdRef.current !== taskId) return;
      setTaskBackgroundTasks(res.tasks);
    } catch {
      // ignore transient background tasks fetch failure
    } finally {
      if (!silent) setBackgroundTasksLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedTaskId || taskCenterTab !== "tasks") return;
    void refreshBackgroundTasks(selectedTaskId, false);
    const timer = window.setInterval(() => {
      void refreshBackgroundTasks(selectedTaskId, true);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [refreshBackgroundTasks, selectedTaskId, taskCenterTab]);

  const scheduleFactSourcesRefresh = useCallback((taskId: string) => {
    if (factSourcesRefreshTimerRef.current !== null) {
      window.clearTimeout(factSourcesRefreshTimerRef.current);
    }
    factSourcesRefreshTimerRef.current = window.setTimeout(() => {
      factSourcesRefreshTimerRef.current = null;
      void api
        .taskFactSources(taskId)
        .then((res) => {
          if (selectedTaskIdRef.current === taskId) {
            setFactSources(res.sources);
          }
        })
        .catch(() => {
          // ignore transient refresh failure
        });
    }, 250);
  }, []);

  useEffect(() => {
    if (!selectedTaskId) {
      if (factSourcesRefreshTimerRef.current !== null) {
        window.clearTimeout(factSourcesRefreshTimerRef.current);
        factSourcesRefreshTimerRef.current = null;
      }
      setGraph(null);
      setTaskAgents([]);
      setFactSources({});
      setSelectedAgentId(null);
      setFocusedToolCall(null);
      setTaskRunning(false);
      setTaskRunInfo(null);
      setTaskTokenSnapshot(null);
      setTaskBackgroundTasks([]);
      setTaskPlatform(null);
      setTaskReport(null);
      return;
    }

    let cancelled = false;
    setSelectedNode(null);
    setSelectedFactIds([]);
    setMultiFactInspectOpen(false);
    setSelectedAgentId(null);
    setFocusedToolCall(null);
    setTaskAgents([]);
    setTaskBackgroundTasks([]);
    setFactSources({});
    setAgentDetailRevision(0);
    setPathFilter("");
    setLogs([]);
    setTaskTokenSnapshot(null);
    setTaskReport(null);

    void (async () => {
      await Promise.all([
        api
          .task(selectedTaskId)
          .then((detail) => {
            if (cancelled) return;
            setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)));
            setTaskRunning(Boolean(detail.running));
            setTaskRunInfo(detail.runInfo ?? null);
            setTaskTokenSnapshot(detail.tokenUsage ?? null);
            setTaskBackgroundTasks(detail.backgroundTasks ?? []);
            setTaskPlatform(detail.platform ?? null);
          })
          .catch((err) => {
            if (!cancelled) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }),
        api
          .graph(selectedTaskId)
          .then((snapshot) => {
            if (!cancelled) setGraph(snapshot);
          })
          .catch((err) => {
            if (!cancelled) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }),
        api
          .taskAgents(selectedTaskId)
          .then((agentsRes) => {
            if (!cancelled) setTaskAgents(agentsRes.agents);
          })
          .catch(() => {
            if (!cancelled) setTaskAgents([]);
          }),
        api
          .taskFactSources(selectedTaskId)
          .then((sourcesRes) => {
            if (!cancelled) setFactSources(sourcesRes.sources);
          })
          .catch(() => {
            if (!cancelled) setFactSources({});
          }),
        api
          .taskReport(selectedTaskId)
          .then((reportRes) => {
            if (!cancelled) setTaskReport(reportRes?.report ?? null);
          })
          .catch(() => {
            if (!cancelled) setTaskReport(null);
          }),
      ]);
    })();

    const unsubscribe = api.subscribe(
      selectedTaskId,
      (event) => {
        setGraph((prev) => applyEvent(prev, event));
        if (event.type === "task_status" || event.type === "task_run") {
          setTasks((prev) => applyTaskEventToList(prev, event).tasks);
        }
        if (event.type === "task_run" && event.taskId === selectedTaskId) {
          setTaskRunning(event.running);
          setTaskRunInfo(event.running ? (event.runInfo ?? null) : null);
          void refreshBackgroundTasks(selectedTaskId, true);
        } else if (event.type === "task_status" && event.taskId === selectedTaskId) {
          void refreshBackgroundTasks(selectedTaskId, true);
        } else if (
          event.type === "log" &&
          (event.message.includes("[后台任务") || event.message.includes("Startup Task"))
        ) {
          void refreshBackgroundTasks(selectedTaskId, true);
        } else if (event.type === "agent_updated" && event.agent.taskId === selectedTaskId) {
          setTaskAgents((prev) => {
            const idx = prev.findIndex((item) => item.id === event.agent.id);
            if (idx === -1) return [...prev, event.agent];
            const next = [...prev];
            next[idx] = event.agent;
            return next;
          });
          if (selectedAgentIdRef.current === event.agent.id) {
            setAgentDetailRevision((rev) => rev + 1);
          }
          if (
            event.agent.toolCallCount > 0 ||
            event.agent.factIds.length > 0 ||
            event.agent.status !== "running"
          ) {
            scheduleFactSourcesRefresh(selectedTaskId);
          }
        } else if (event.type === "task_report_updated" && event.report.taskId === selectedTaskId) {
          setTaskReport(event.report);
        } else if (
          event.type === "fact_added" ||
          event.type === "possibility_concluded" ||
          event.type === "goal_satisfied"
        ) {
          scheduleFactSourcesRefresh(selectedTaskId);
        }

        const activityAt =
          event.type === "fact_added"
            ? event.fact.createdAt
            : event.type === "possibility_added"
              ? event.possibility.createdAt
              : event.type === "possibility_concluded"
                ? (event.possibility.concludedAt ?? event.fact.createdAt)
                : event.type === "goal_satisfied"
                  ? (event.goal.satisfiedAt ?? event.fact.createdAt)
                  : event.type === "agent_updated" && event.agent.taskId === selectedTaskId
                    ? (event.agent.finishedAt ?? event.agent.startedAt)
                    : null;
        if (activityAt) {
          setTasks((prev) => touchTaskActivityInList(prev, selectedTaskId, activityAt));
        }

        const logEntry = formatEventLog(event);
        if (logEntry) {
          setLogs((prev) => [logEntry, ...prev].slice(0, 80));
        }
      },
      (status) => setSseStatus(status),
    );

    return () => {
      cancelled = true;
      if (factSourcesRefreshTimerRef.current !== null) {
        window.clearTimeout(factSourcesRefreshTimerRef.current);
        factSourcesRefreshTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [refreshBackgroundTasks, scheduleFactSourcesRefresh, selectedTaskId]);

  const projectById = useMemo(() => {
    return new Map(projects.map((p) => [p.id, p]));
  }, [projects]);

  const projectScopedTasks = useMemo(
    () => (selectedProjectId ? tasks.filter((t) => t.projectId === selectedProjectId) : tasks),
    [selectedProjectId, tasks],
  );

  const sidebarCategories = useMemo(
    () => collectTaskCategories(projectScopedTasks),
    [projectScopedTasks],
  );

  const effectiveSidebarCategory =
    sidebarCategoryFilter === "all" ||
    sidebarCategoryFilter === UNCATEGORIZED_TASK_CATEGORY ||
    sidebarCategories.categories.some(
      (cat) => cat.toLowerCase() === sidebarCategoryFilter.toLowerCase(),
    )
      ? sidebarCategoryFilter
      : "all";

  const hasSidebarTaskFilters =
    sidebarTaskQuery.trim().length > 0 ||
    sidebarStatusFilter !== "all" ||
    effectiveSidebarCategory !== "all";

  const clearSidebarTaskFilters = (): void => {
    setSidebarTaskQuery("");
    setSidebarStatusFilter("all");
    setSidebarCategoryFilter("all");
  };

  const taskSort: TaskSortConfig = useMemo(
    () => ({
      field: uiPrefs.taskSortField,
      direction: uiPrefs.taskSortDirection,
    }),
    [uiPrefs.taskSortDirection, uiPrefs.taskSortField],
  );

  const handleUpdateTaskSort = useCallback((next: TaskSortConfig) => {
    setUiPrefs((prev) => {
      const updated: UiPreferences = {
        ...prev,
        taskSortField: next.field,
        taskSortDirection: next.direction,
      };
      saveUiPreferences(updated);
      return updated;
    });
  }, []);

  const visibleTasks = useMemo(() => {
    const filtered = filterTaskItems(
      projectScopedTasks,
      (task) => ({
        task,
        extraSearchText: projectById.get(task.projectId)?.title,
      }),
      {
        query: sidebarTaskQuery,
        status: sidebarStatusFilter,
        category: effectiveSidebarCategory,
      },
    );
    return sortTaskItems(filtered, (task) => task, taskSort, "sidebar");
  }, [
    effectiveSidebarCategory,
    projectById,
    projectScopedTasks,
    sidebarStatusFilter,
    sidebarTaskQuery,
    taskSort,
  ]);

  const taskCountsByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  const runningCountsByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      if (task.status === "running") {
        counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
      }
    }
    return counts;
  }, [tasks]);

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const activeProject =
    (activeTask ? projectById.get(activeTask.projectId) : null) ??
    (selectedProjectId ? projectById.get(selectedProjectId) : null) ??
    null;
  const focusedProject =
    (selectedProjectId ? projectById.get(selectedProjectId) : null) ?? activeProject ?? null;

  const handleSelectProject = (projectId: string | null): void => {
    setSelectedProjectId(projectId);
    clearSidebarTaskFilters();
    if (!projectId) {
      setMainView("task");
      if (!selectedTaskId && tasks[0]) {
        setSelectedTaskId(tasks[0].id);
      }
      return;
    }
    setMainView("project");
    setMobilePane("main");
    const matching = tasks.filter((t) => t.projectId === projectId);
    if (!matching.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(matching[0]?.id ?? null);
    }
  };

  const handleSelectTask = (taskId: string): void => {
    setSelectedTaskId(taskId);
    setMainView("task");
    setMobilePane("main");
  };

  const handleToggleTaskStatus = async (): Promise<void> => {
    if (!activeTask) return;
    const shouldStop =
      taskRunning ||
      activeTask.status === "running" ||
      activeTask.status === "active" ||
      activeTask.status === "pending";
    const taskGoals = graph ? graph.goals.filter((g) => g.taskId === activeTask.id) : [];
    const allGoalsSatisfied = taskGoals.length > 0 && taskGoals.every((g) => g.satisfied);
    const nextStatus: TaskStatus = shouldStop
      ? "stopped"
      : allGoalsSatisfied
        ? "finished"
        : "active";
    setTaskActionBusy(true);
    setError(null);
    try {
      const updated = await api.setTaskStatus(activeTask.id, nextStatus);
      setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTaskActionBusy(false);
    }
  };

  const handleRunTask = async (): Promise<void> => {
    if (!activeTask) return;
    const isManualTakeover =
      activeTask.status === "finished" || activeTask.status === "completed";
    setTaskActionBusy(true);
    setError(null);
    try {
      await api.runTask(activeTask.id, isManualTakeover ? { manualControl: true } : undefined);
      setTaskRunning(true);
      setTasks((prev) =>
        prev.map((t) => (t.id === activeTask.id ? { ...t, status: "running" } : t)),
      );
      setLogs((prev) => [
        {
          level: "info",
          message: isManualTakeover
            ? "已以人工接管模式启动（不运行 Planner 循环）"
            : "已触发后台编排运行",
          at: new Date().toLocaleTimeString(),
        },
        ...prev,
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTaskActionBusy(false);
    }
  };

  const handleDeleteTask = async (): Promise<void> => {
    if (!activeTask) return;
    setDeletingTask(true);
    setError(null);
    try {
      const removedId = activeTask.id;
      await api.deleteTask(removedId);
      const remaining = tasks.filter((t) => t.id !== removedId);
      setTasks(remaining);
      const nextMatching = selectedProjectId
        ? remaining.filter((t) => t.projectId === selectedProjectId)
        : remaining;
      setSelectedTaskId(nextMatching[0]?.id ?? null);
      setDeleteTaskConfirmOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingTask(false);
    }
  };

  const handleProjectSaved = (saved: Project, isNew: boolean): void => {
    setProjects((prev) => {
      if (isNew) return [saved, ...prev];
      return prev.map((p) => (p.id === saved.id ? saved : p));
    });
    setSelectedProjectId(saved.id);
    if (isNew) {
      setMainView("project");
      const matching = tasks.filter((t) => t.projectId === saved.id);
      if (matching.length === 0) setSelectedTaskId(null);
    }
    if (reopenTaskAfterProject) {
      setReopenTaskAfterProject(false);
      setTaskModalOpen(true);
    }
  };

  const handleProjectDeleted = (projectId: string): void => {
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    const remainingTasks = tasks.filter((t) => t.projectId !== projectId);
    setTasks(remainingTasks);
    if (selectedProjectId === projectId) {
      setSelectedProjectId(null);
      setMainView("task");
    }
    if (activeTask?.projectId === projectId) {
      setSelectedTaskId(remainingTasks[0]?.id ?? null);
    }
  };

  const handleTaskCreated = (task: Task): void => {
    setTasks((prev) => [task, ...prev]);
    setSelectedProjectId(task.projectId);
    setSelectedTaskId(task.id);
    setMainView("task");
  };

  const appendLog = useCallback((level: "info" | "warn" | "error", message: string) => {
    setLogs((prev) =>
      [{ level, message, at: new Date().toLocaleTimeString() }, ...prev].slice(0, 80),
    );
  }, []);

  const handlePlatformSynced = useCallback(
    async (result: PlatformSyncResult) => {
      setProjects((prev) => prev.map((p) => (p.id === result.project.id ? result.project : p)));
      const updatedTasks = await api.tasks().catch(() => null);
      if (updatedTasks) {
        setTasks(updatedTasks);
      }
      if (result.taskIds[0]) {
        setSelectedProjectId(result.project.id);
        setSelectedTaskId((curr) =>
          curr && result.taskIds.includes(curr) ? curr : (result.taskIds[0] ?? curr),
        );
      }
      if (selectedTaskId && result.taskIds.includes(selectedTaskId)) {
        await refreshTaskDetail(selectedTaskId);
      }
      appendLog(
        "info",
        `平台同步完成：拉取 ${result.fetched} 题（新建 ${result.created}，已存在 ${result.existing}）`,
      );
    },
    [appendLog, refreshTaskDetail, selectedTaskId],
  );

  const handleQuickSyncProject = async (project: Project): Promise<void> => {
    setSyncingProjectId(project.id);
    setError(null);
    try {
      const result = await api.syncProjectPlatform(project.id);
      await handlePlatformSynced(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingProjectId(null);
    }
  };

  const handleProjectImported = useCallback(
    async (result: ImportProjectResult) => {
      await loadOverview();
      setSelectedProjectId(result.project.id);
      setSelectedTaskId(null);
      setSelectedNode(null);
      setSelectedFactIds([]);
      setMultiFactInspectOpen(false);
      setGraph(null);
      setMainView("project");
      setProjectViewRevision((rev) => rev + 1);
      appendLog(
        "info",
        `已导入项目 "${result.project.title}"（${result.counts.tasks} 个任务，${result.counts.facts} 条 Fact）`,
      );
      for (const warning of result.warnings) {
        appendLog("warn", warning);
      }
    },
    [appendLog, loadOverview],
  );

  const handleRefreshAll = useCallback(async () => {
    if (selectedTaskId) {
      await refreshTaskDetail(selectedTaskId);
    }
    await loadOverview();
  }, [loadOverview, refreshTaskDetail, selectedTaskId]);

  useEffect(() => {
    if (!graph) return;
    const validFactIds = new Set(graph.facts.map((f) => f.id));
    setSelectedFactIds((prev) => {
      const next = prev.filter((id) => validFactIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [graph]);

  const handleSelectNode = useCallback((node: SelectedNode) => {
    setSelectedNode(node);
    setMultiFactInspectOpen(false);
    setSelectedFactIds(node?.kind === "fact" ? [node.id] : []);
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedNode(null);
    setSelectedFactIds([]);
    setMultiFactInspectOpen(false);
  }, []);

  const handleToggleFactSelection = useCallback(
    (factId: string, opts?: { openInspector?: boolean }) => {
      const openInspector = opts?.openInspector !== false;
      const base =
        selectedFactIds.length > 0
          ? selectedFactIds
          : selectedNode?.kind === "fact"
            ? [selectedNode.id]
            : [];
      const next = base.includes(factId)
        ? base.filter((id) => id !== factId)
        : [...base, factId];

      setSelectedFactIds(next);
      if (!openInspector) {
        setSelectedNode(null);
        setMultiFactInspectOpen(false);
        return;
      }
      if (next.length === 0) {
        setSelectedNode(null);
        setMultiFactInspectOpen(false);
      } else if (next.length === 1) {
        setSelectedNode({ kind: "fact", id: next[0]! });
        setMultiFactInspectOpen(false);
      } else {
        setSelectedNode(null);
        setMultiFactInspectOpen(true);
      }
    },
    [selectedFactIds, selectedNode],
  );

  const handleSelectFactIds = useCallback(
    (factIds: string[], opts?: { openInspector?: boolean }) => {
      const openInspector = Boolean(opts?.openInspector);
      const unique = [...new Set(factIds)];
      setSelectedFactIds(unique);
      if (!openInspector) {
        setSelectedNode(null);
        setMultiFactInspectOpen(false);
        return;
      }
      if (unique.length === 0) {
        setSelectedNode(null);
        setMultiFactInspectOpen(false);
      } else if (unique.length === 1) {
        setSelectedNode({ kind: "fact", id: unique[0]! });
        setMultiFactInspectOpen(false);
      } else {
        setSelectedNode(null);
        setMultiFactInspectOpen(true);
      }
    },
    [],
  );

  const handleJumpToFactToolCall = useCallback((source: FactSourceLink) => {
    jumpCounterRef.current += 1;
    const requestKey = jumpCounterRef.current;
    setSelectedAgentId(source.agentId);
    setFocusedToolCall({
      agentId: source.agentId,
      toolCallId: source.toolCallId,
      messageIndex: source.messageIndex,
      blockIndex: source.blockIndex,
      sourceKind: source.sourceKind,
      requestKey,
    });
    setTaskCenterTab("agents");
    setMobilePane("main");

    const taskId = selectedTaskIdRef.current;
    if (taskId && source.sourceKind === "agent_summary") {
      void api
        .taskFactSource(taskId, source.factId)
        .then((res) => {
          const fresh = res.source;
          if (!fresh || selectedTaskIdRef.current !== taskId) return;
          setFactSources((prev) => ({ ...prev, [fresh.factId]: fresh }));
          if (fresh.toolCallId || fresh.messageIndex !== null) {
            jumpCounterRef.current += 1;
            const upgradedKey = jumpCounterRef.current;
            setSelectedAgentId(fresh.agentId);
            setFocusedToolCall((curr) =>
              curr && curr.requestKey === requestKey
                ? {
                    agentId: fresh.agentId,
                    toolCallId: fresh.toolCallId,
                    messageIndex: fresh.messageIndex,
                    blockIndex: fresh.blockIndex,
                    sourceKind: fresh.sourceKind,
                    requestKey: upgradedKey,
                  }
                : curr,
            );
          }
        })
        .catch(() => {
          // ignore transient lookup error
        });
    }
  }, []);

  const isProjectView = mainView === "project" && Boolean(focusedProject);
  const isAnalyticsView = mainView === "analytics";
  const isWideCenterView = isProjectView || isAnalyticsView;
  isProjectViewRef.current = isProjectView;
  isAnalyticsViewRef.current = isAnalyticsView;
  const effectiveMobilePane = isWideCenterView && mobilePane === "inspector" ? "main" : mobilePane;
  const effectiveSseStatus = selectedTaskId && !isWideCenterView ? sseStatus : globalSseStatus;

  const sseIndicatorColor =
    effectiveSseStatus === "open"
      ? "var(--color-ok)"
      : effectiveSseStatus === "error"
        ? "var(--color-danger)"
        : "var(--color-warn)";

  const sseLabel =
    effectiveSseStatus === "open"
      ? "实时连接"
      : effectiveSseStatus === "error"
        ? "连接异常"
        : "连接中";

  const satisfiedGoals = graph?.goals.filter((g) => g.satisfied).length ?? 0;
  const openPossibilities =
    graph?.possibilities.filter((p) => !p.toFactId && !p.toGoalId && !p.supersededAt).length ?? 0;
  const goalPct =
    graph && graph.goals.length > 0 ? Math.round((satisfiedGoals / graph.goals.length) * 100) : 0;
  const taskTokenUsage = useMemo(() => {
    if (taskAgents.length > 0) {
      return mergeTokenUsageSummaries(taskAgents.map((agent) => agent.tokenUsage));
    }
    return taskTokenSnapshot ?? EMPTY_TOKEN_SUMMARY;
  }, [taskAgents, taskTokenSnapshot]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[var(--color-border)] bg-[var(--color-panel)] px-2.5 py-1.5 shadow-[inset_0_-1px_0_rgba(255,255,255,0.03)] sm:px-4 lg:h-12 lg:flex-nowrap lg:gap-3 lg:py-0">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <div className="flex items-center gap-1.5 sm:gap-2">
            <BrandMark size={19} className="text-[var(--color-accent)]" />
            <span className="font-mono text-[13px] font-semibold tracking-[0.14em] text-[var(--color-text)]">
              SUISEI
            </span>
          </div>

          {(focusedProject || projects.length > 0) && (
            <div className="flex items-center gap-0.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/80 p-0.5 text-[11px]">
              {focusedProject && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedProjectId(focusedProject.id);
                    setMainView("project");
                    setMobilePane("main");
                  }}
                  className={`cursor-pointer rounded-md px-2 py-0.5 transition-all sm:px-2.5 sm:py-1 ${
                    mainView === "project"
                      ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                      : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                  }`}
                >
                  <span className="sm:hidden">项目</span>
                  <span className="hidden sm:inline">项目概览</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMainView("task");
                  setMobilePane("main");
                }}
                className={`cursor-pointer rounded-md px-2 py-0.5 transition-all sm:px-2.5 sm:py-1 ${
                  mainView === "task"
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                <span className="sm:hidden">任务</span>
                <span className="hidden sm:inline">任务工作台</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMainView("analytics");
                  setMobilePane("main");
                }}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 transition-all sm:px-2.5 sm:py-1 ${
                  mainView === "analytics"
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                <IconAnalytics size={11} className="hidden sm:inline" />
                <span className="sm:hidden">分析</span>
                <span className="hidden sm:inline">调试分析</span>
              </button>
            </div>
          )}

          {!isWideCenterView && focusedProject && (
            <button
              type="button"
              onClick={() => setProjectModal({ open: true, project: focusedProject })}
              title="打开当前项目设置"
              className="hidden cursor-pointer items-center gap-1.5 rounded-md border border-[var(--color-border)]/80 bg-[var(--color-panel-2)]/65 px-2.5 py-1 text-[11px] text-[var(--color-muted)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-text)] lg:inline-flex"
            >
              <span className="max-w-36 truncate font-medium text-[var(--color-text)] sm:max-w-52 xl:max-w-72">
                {focusedProject.title}
              </span>
              <IconSettings size={12} className="opacity-70" />
            </button>
          )}
        </div>

        <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-2">
          {!isWideCenterView && activeTask && (
            <div className="order-last flex w-full items-center justify-between gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/85 px-2 py-1 sm:order-none sm:w-auto sm:justify-start">
              <div className="flex min-w-0 items-center gap-1.5">
                <StatusBadge status={activeTask.status} />
                {(taskRunning || activeTask.status === "running") && (
                  <span
                    className={`inline-flex items-center gap-1 font-mono text-[10px] tabular-nums ${
                      taskRunInfo?.manualControl
                        ? "rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 px-1.5 py-0.5 text-[var(--color-accent)]"
                        : "text-[var(--color-ok)]"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 animate-pulse rounded-full ${
                        taskRunInfo?.manualControl
                          ? "bg-[var(--color-accent)]"
                          : "bg-[var(--color-ok)]"
                      }`}
                    />
                    {taskRunInfo?.manualControl
                      ? "人工接管"
                      : taskRunInfo
                        ? `S${taskRunInfo.subagentsDispatched ?? 0}/${taskRunInfo.maxSubagents ?? taskRunInfo.maxRounds}`
                        : "运行中"}
                  </span>
                )}
                {taskRunInfo?.budget && <BudgetIndicator budget={taskRunInfo.budget} />}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {(activeTask.status === "active" ||
                  activeTask.status === "pending" ||
                  activeTask.status === "finished" ||
                  activeTask.status === "completed") && (
                  <Button
                    size="xs"
                    variant="primary"
                    disabled={taskActionBusy || taskRunning}
                    onClick={() => void handleRunTask()}
                    title={
                      activeTask.status === "finished" || activeTask.status === "completed"
                        ? "任务已完成，点击后由人工接管手动启停"
                        : "启动后台编排运行"
                    }
                  >
                    <IconPlay size={10} />
                    <span>{taskRunning ? "运行中…" : "启动"}</span>
                  </Button>
                )}
                {(taskRunning ||
                  activeTask.status === "running" ||
                  activeTask.status === "active" ||
                  activeTask.status === "pending" ||
                  activeTask.status === "stopped") && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={taskActionBusy}
                    onClick={() => void handleToggleTaskStatus()}
                  >
                    {taskRunning ||
                    activeTask.status === "running" ||
                    activeTask.status === "active" ||
                    activeTask.status === "pending" ? (
                      <>
                        <IconStop size={10} />
                        <span>停止</span>
                      </>
                    ) : (
                      <>
                        <IconPlay size={10} />
                        <span>恢复</span>
                      </>
                    )}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="danger"
                  disabled={taskActionBusy || taskRunning || activeTask.status === "running"}
                  onClick={() => setDeleteTaskConfirmOpen(true)}
                  title="删除任务"
                >
                  <IconTrash size={11} />
                </Button>
              </div>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <div
              className="flex items-center gap-1.5 rounded-full border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-2 py-1 font-mono text-[10px] text-[var(--color-muted)] sm:px-2.5"
              title={`SSE 事件流: ${sseLabel}`}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: sseIndicatorColor,
                  boxShadow: `0 0 6px ${sseIndicatorColor}`,
                }}
              />
              <span className="hidden lg:inline">{sseLabel}</span>
            </div>

            <div
              className="flex items-center overflow-hidden rounded-full border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 font-mono text-[10px] text-[var(--color-muted)]"
              title="主页自动刷新设置与手动刷新"
            >
              <button
                type="button"
                onClick={() => void runHomeRefresh({ manual: true })}
                disabled={refreshingHome}
                title="立即刷新主页数据"
                aria-label="立即刷新主页"
                className="inline-flex h-6 cursor-pointer items-center gap-1 px-2 text-[var(--color-text)] transition-colors hover:bg-[var(--color-panel-2)] disabled:opacity-50"
              >
                <IconRefresh
                  size={11}
                  className={refreshingHome ? "animate-spin text-[var(--color-accent)]" : ""}
                />
                <span className="hidden sm:inline">刷新</span>
              </button>
              <select
                aria-label="主页自动刷新间隔"
                value={uiPrefs.autoRefreshSec}
                onChange={(event) =>
                  handleUpdateUiPrefs({
                    ...uiPrefs,
                    autoRefreshSec: Number(event.target.value) as AutoRefreshInterval,
                  })
                }
                className="h-6 cursor-pointer border-l border-[var(--color-border)]/70 bg-transparent px-1 font-mono text-[10px] text-[var(--color-accent)] focus:outline-none sm:px-1.5"
              >
                <option value={5} className="bg-[var(--color-panel)] text-[var(--color-text)]">
                  5s
                </option>
                <option value={10} className="bg-[var(--color-panel)] text-[var(--color-text)]">
                  10s
                </option>
                <option value={30} className="bg-[var(--color-panel)] text-[var(--color-text)]">
                  30s
                </option>
                <option value={0} className="bg-[var(--color-panel)] text-[var(--color-text)]">
                  关
                </option>
              </select>
            </div>

            <div className="hidden sm:contents">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setProjectModal({ open: true, project: null })}
              >
                <IconPlus size={12} />
                <span>项目</span>
              </Button>
            </div>
            <Button size="xs" variant="primary" className="sm:hidden" onClick={() => setTaskModalOpen(true)}>
              <IconPlus size={11} />
              <span>任务</span>
            </Button>
            <div className="hidden sm:contents">
              <Button size="sm" variant="primary" onClick={() => setTaskModalOpen(true)}>
                <IconPlus size={12} />
                <span>任务</span>
              </Button>

              <span className="hidden h-4 w-px bg-[var(--color-border)] sm:inline-block" />

              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSettingsModalOpen(true)}
                title="系统与模型设置"
              >
                <IconSettings size={13} />
                <span>设置</span>
              </Button>
            </div>

            {/* Mobile overflow menu */}
            <div className="relative sm:hidden">
              <button
                type="button"
                aria-label="更多全局操作"
                aria-expanded={mobileMoreOpen}
                onClick={() => setMobileMoreOpen((open) => !open)}
                className={`inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-md border px-2 font-mono text-[10px] transition-colors ${
                  mobileMoreOpen
                    ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]/70 text-[var(--color-text)]"
                }`}
              >
                <IconSettings size={11} />
                <IconChevronDown
                  size={10}
                  className={`transition-transform ${mobileMoreOpen ? "rotate-180" : ""}`}
                />
              </button>

              {mobileMoreOpen && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    onClick={() => setMobileMoreOpen(false)}
                  />
                  <div className="absolute top-full right-0 z-40 mt-1.5 flex w-40 flex-col gap-0.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-1 text-xs shadow-xl">
                    <button
                      type="button"
                      onClick={() => {
                        setMobileMoreOpen(false);
                        setProjectModal({ open: true, project: null });
                      }}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[var(--color-text)] hover:bg-[var(--color-panel-2)]"
                    >
                      <IconPlus size={12} className="text-[var(--color-accent)]" />
                      <span>新建项目</span>
                    </button>
                    {!isWideCenterView && focusedProject && (
                      <button
                        type="button"
                        onClick={() => {
                          setMobileMoreOpen(false);
                          setProjectModal({ open: true, project: focusedProject });
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[var(--color-text)] hover:bg-[var(--color-panel-2)]"
                      >
                        <IconFolder size={12} className="text-[var(--color-muted)]" />
                        <span className="truncate">当前项目设置</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setMobileMoreOpen(false);
                        setSettingsModalOpen(true);
                      }}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[var(--color-text)] hover:bg-[var(--color-panel-2)]"
                    >
                      <IconSettings size={12} className="text-[var(--color-muted)]" />
                      <span>系统设置</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </header>

      {error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-danger)]/40 bg-[var(--color-danger)]/14 px-4 py-1.5 text-xs text-[var(--color-danger)]">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] hover:bg-[var(--color-danger)]/15"
          >
            <IconClose size={11} />
            <span>关闭</span>
          </button>
        </div>
      )}

      {/* Main layout (single active pane on mobile, 2/3 columns on lg+) */}
      <div
        className={`grid min-h-0 flex-1 overflow-hidden ${
          isWideCenterView
            ? "grid-cols-1 lg:grid-cols-[276px_minmax(0,1fr)] xl:grid-cols-[288px_minmax(0,1fr)]"
            : "grid-cols-1 lg:grid-cols-[276px_minmax(0,1fr)_360px] xl:grid-cols-[288px_minmax(0,1fr)_392px]"
        }`}
      >
        {/* Left sidebar: Projects + Tasks + Docked Live logs */}
        <aside
          className={`${
            effectiveMobilePane === "sidebar" ? "flex" : "hidden"
          } min-h-0 min-w-0 flex-col overflow-hidden border-[var(--color-border)] bg-[var(--color-panel)] lg:flex lg:border-r`}
        >
          {/* Projects (independently scrollable & collapsible so long project lists never obscure tasks) */}
          <div className="flex shrink-0 flex-col border-b border-[var(--color-border)]">
            <div className="flex items-center justify-between px-3 pt-2.5 pb-2">
              <button
                type="button"
                onClick={() => setProjectsCollapsed((collapsed) => !collapsed)}
                className="flex min-w-0 cursor-pointer items-center gap-1 text-left text-[var(--color-muted)] transition-colors hover:text-[var(--color-text)]"
                title={projectsCollapsed ? "展开项目列表" : "折叠项目列表"}
              >
                {projectsCollapsed ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
                <SectionTitle>项目 ({projects.length})</SectionTitle>
                {projectsCollapsed && (
                  <span className="ml-1 truncate font-mono text-[10px] text-[var(--color-accent)]">
                    {selectedProjectId
                      ? (projectById.get(selectedProjectId)?.title ?? "")
                      : "全部项目"}
                  </span>
                )}
              </button>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportProjectModalOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--color-muted)] transition-colors hover:text-[var(--color-text)]"
                  title="从 .suisei.json / .suisei.json.gz 导入项目备份"
                >
                  <IconUpload size={11} />
                  <span>导入</span>
                </button>
                <button
                  type="button"
                  onClick={() => setProjectModal({ open: true, project: null })}
                  className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-[var(--color-accent)] hover:underline"
                >
                  <IconPlus size={11} />
                  <span>新建</span>
                </button>
              </div>
            </div>

            {!projectsCollapsed && (
              <ul className="max-h-[34vh] space-y-1 overflow-y-auto px-2.5 pb-2.5">
                <li>
                  <button
                    type="button"
                    onClick={() => handleSelectProject(null)}
                    className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-xs transition-all ${
                      selectedProjectId === null
                        ? "border-[var(--color-accent)]/55 bg-[var(--color-panel-2)] text-[var(--color-text)] ring-1 ring-[var(--color-accent)]/20"
                        : "border-transparent text-[var(--color-muted)] hover:border-[var(--color-border)]/70 hover:bg-[var(--color-panel-2)]/60 hover:text-[var(--color-text)]"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 font-medium">
                      {selectedProjectId === null && (
                        <span className="h-3 w-0.5 rounded-full bg-[var(--color-accent)]" />
                      )}
                      <span>全部项目</span>
                    </span>
                    <span className="rounded bg-[var(--color-bg)]/75 px-1.5 py-0.5 font-mono text-[10px] tabular-nums opacity-85">
                      {tasks.length}
                    </span>
                  </button>
                </li>

                {projects.map((project) => {
                  const selected = selectedProjectId === project.id;
                  const count = taskCountsByProject.get(project.id) ?? 0;
                  const runningCount = runningCountsByProject.get(project.id) ?? 0;
                  const projectTip =
                    [
                      project.title,
                      project.settings.platform?.kind,
                      project.settings.scope,
                      project.description,
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined;
                  return (
                    <li
                      key={project.id}
                      className={`group rounded-lg border px-2.5 py-1.5 transition-all ${
                        selected
                          ? "border-[var(--color-accent)]/55 bg-[var(--color-panel-2)] ring-1 ring-[var(--color-accent)]/20"
                          : "border-transparent hover:border-[var(--color-border)]/70 hover:bg-[var(--color-panel-2)]/60"
                      }`}
                    >
                      <button
                        type="button"
                        title={projectTip}
                        onClick={() => handleSelectProject(project.id)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-xs"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {selected && (
                            <span className="h-3.5 w-0.5 shrink-0 rounded-full bg-[var(--color-accent)]" />
                          )}
                          {runningCount > 0 && (
                            <span
                              title={`${runningCount} 个任务运行中`}
                              className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--color-ok)]"
                            />
                          )}
                          <span
                            className={`truncate font-medium ${
                              selected ? "text-[var(--color-text)]" : "text-[var(--color-text)]/90"
                            }`}
                          >
                            {project.title}
                          </span>
                        </span>
                        <span className="shrink-0 rounded bg-[var(--color-bg)]/75 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                          {count}
                        </span>
                      </button>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10px]">
                          {project.settings.platform?.kind ? (
                            <span className="truncate rounded bg-[var(--color-accent)]/12 px-1.5 py-0.5 text-[9px] text-[var(--color-accent)]">
                              {project.settings.platform.kind}
                            </span>
                          ) : (
                            <span className="text-[10px] text-[var(--color-muted)]/75">
                              本地项目
                            </span>
                          )}
                          {runningCount > 0 && (
                            <span className="shrink-0 text-[var(--color-ok)]">
                              {runningCount} 运行中
                            </span>
                          )}
                        </div>

                        <div
                          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                            selected || syncingProjectId === project.id
                              ? "opacity-90"
                              : "opacity-45 group-hover:opacity-100 focus-within:opacity-100"
                          }`}
                        >
                          {project.settings.platform?.kind && (
                            <button
                              type="button"
                              title="同步平台题目"
                              disabled={syncingProjectId === project.id}
                              onClick={() => void handleQuickSyncProject(project)}
                              className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--color-accent)] hover:bg-[var(--color-bg)]/70 disabled:opacity-30"
                            >
                              <IconRefresh
                                size={11}
                                className={syncingProjectId === project.id ? "animate-spin" : ""}
                              />
                            </button>
                          )}
                          <button
                            type="button"
                            title="项目设置"
                            onClick={() => setProjectModal({ open: true, project })}
                            className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--color-muted)] hover:bg-[var(--color-bg)]/70 hover:text-[var(--color-text)]"
                          >
                            <IconSettings size={11} />
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Tasks (pinned filter header + independently scrollable task list) */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 border-b border-[var(--color-border)]/60 px-3 pt-2.5 pb-2">
              <div className="flex items-center justify-between">
                <SectionTitle>
                  任务 (
                  {hasSidebarTaskFilters
                    ? `${visibleTasks.length}/${projectScopedTasks.length}`
                    : visibleTasks.length}
                  )
                </SectionTitle>
                <button
                  type="button"
                  onClick={() => setTaskModalOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] font-medium text-[var(--color-accent)] hover:underline"
                >
                  <IconPlus size={11} />
                  <span>新建</span>
                </button>
              </div>

              {projectScopedTasks.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  <div className="relative">
                    <IconSearch
                      size={11}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--color-muted)]"
                    />
                    <input
                      type="text"
                      value={sidebarTaskQuery}
                      onChange={(e) => setSidebarTaskQuery(e.target.value)}
                      placeholder="搜索任务 / 分类 / ID…"
                      aria-label="过滤侧边栏任务"
                      className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-1 pr-6 pl-7 text-[11px] text-[var(--color-text)] placeholder:text-[var(--color-muted)]/70 focus:border-[var(--color-accent)] focus:outline-none"
                    />
                    {sidebarTaskQuery && (
                      <button
                        type="button"
                        aria-label="清空侧边栏过滤"
                        onClick={() => setSidebarTaskQuery("")}
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      >
                        <IconClose size={10} />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label="侧边栏按状态过滤任务"
                      value={sidebarStatusFilter}
                      onChange={(e) => setSidebarStatusFilter(e.target.value as TaskStatusFilter)}
                      className="h-6 min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 text-[10px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      <option value="all">全部状态</option>
                      <option value="running">运行中</option>
                      <option value="pending">pending</option>
                      <option value="active">active</option>
                      <option value="stopped">stopped</option>
                      <option value="finished">已完成</option>
                    </select>
                    {sidebarCategories.categories.length > 0 && (
                      <select
                        aria-label="侧边栏按分类过滤任务"
                        value={effectiveSidebarCategory}
                        onChange={(e) => setSidebarCategoryFilter(e.target.value)}
                        className="h-6 min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 text-[10px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                      >
                        <option value="all">全部分类</option>
                        {sidebarCategories.categories.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                        {sidebarCategories.hasUncategorized && (
                          <option value={UNCATEGORIZED_TASK_CATEGORY}>未分类</option>
                        )}
                      </select>
                    )}
                    {hasSidebarTaskFilters && (
                      <button
                        type="button"
                        onClick={clearSidebarTaskFilters}
                        className="h-6 shrink-0 cursor-pointer rounded-md border border-[var(--color-border)]/70 px-1.5 font-mono text-[10px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
                        title="重置任务过滤条件"
                      >
                        重置
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label="侧边栏任务排序字段"
                      value={taskSort.field}
                      onChange={(e) =>
                        handleUpdateTaskSort(
                          selectTaskSortField(taskSort, e.target.value as TaskSortField),
                        )
                      }
                      className="h-6 min-w-0 flex-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 text-[10px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                    >
                      <option value="default">排序: 默认</option>
                      <option value="lastActive">排序: 最后活跃</option>
                      <option value="title">排序: 名称</option>
                      <option value="difficulty">排序: 难度</option>
                      <option value="score">排序: 分值</option>
                    </select>
                    <button
                      type="button"
                      aria-label="切换侧边栏任务排序方向"
                      title={
                        taskSort.direction === "asc"
                          ? "当前正序（点击切换倒序）"
                          : "当前倒序（点击切换正序）"
                      }
                      onClick={() =>
                        handleUpdateTaskSort({
                          ...taskSort,
                          direction: taskSort.direction === "asc" ? "desc" : "asc",
                        })
                      }
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 font-mono text-[10px] text-[var(--color-text)] transition-colors hover:bg-[var(--color-panel-2)]"
                    >
                      {taskSort.direction === "asc" ? (
                        <>
                          <IconArrowUp size={10} />
                          <span>正序</span>
                        </>
                      ) : (
                        <>
                          <IconArrowDown size={10} />
                          <span>倒序</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
              {visibleTasks.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-bg)]/35 p-3 text-center text-[11px] text-[var(--color-muted)]">
                  {projectScopedTasks.length > 0 && hasSidebarTaskFilters ? (
                    <>
                      <p>没有符合过滤条件的任务</p>
                      <button
                        type="button"
                        onClick={clearSidebarTaskFilters}
                        className="mt-1.5 inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--color-accent)] hover:underline"
                      >
                        <span>重置过滤条件</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <p>
                        {projects.length === 0 ? "先创建一个项目再添加任务" : "当前项目下暂无任务"}
                      </p>
                      <button
                        type="button"
                        onClick={() =>
                          projects.length === 0
                            ? setProjectModal({ open: true, project: null })
                            : setTaskModalOpen(true)
                        }
                        className="mt-1.5 inline-flex cursor-pointer items-center gap-1 font-medium text-[var(--color-accent)] hover:underline"
                      >
                        <IconPlus size={11} />
                        <span>{projects.length === 0 ? "创建项目" : "新建任务"}</span>
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <ul className="space-y-1">
                  {visibleTasks.map((task) => {
                    const selected = task.id === selectedTaskId;
                    const proj = projectById.get(task.projectId);
                    const lastActIso = task.lastActivityAt ?? task.createdAt;
                    const lastActText = (() => {
                      const d = new Date(lastActIso);
                      return Number.isFinite(d.getTime())
                        ? d.toLocaleTimeString([], { hour12: false })
                        : "";
                    })();
                    const metaTags = [
                      selectedProjectId === null && proj ? proj.title : null,
                      task.meta?.category?.trim() || null,
                      task.meta?.difficulty?.trim() || null,
                      typeof task.meta?.score === "number" && Number.isFinite(task.meta.score)
                        ? `${task.meta.score}分`
                        : null,
                      taskSort.field === "lastActive" && lastActText ? `活跃 ${lastActText}` : null,
                    ].filter(Boolean);
                    return (
                      <li key={task.id}>
                        <button
                          type="button"
                          title={
                            lastActIso ? `${task.id} · 最后活跃 ${lastActIso}` : task.id
                          }
                          onClick={() => handleSelectTask(task.id)}
                          className={`w-full cursor-pointer rounded-lg border px-2.5 py-1.5 text-left text-xs transition-all ${
                            selected
                              ? "border-[var(--color-accent)]/55 bg-[var(--color-panel-2)] text-[var(--color-text)] ring-1 ring-[var(--color-accent)]/20"
                              : "border-transparent hover:border-[var(--color-border)]/60 hover:bg-[var(--color-panel-2)]/60"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              {selected && (
                                <span className="h-3 w-0.5 shrink-0 rounded-full bg-[var(--color-accent)]" />
                              )}
                              <span className="truncate font-medium">{task.title}</span>
                            </span>
                            <StatusBadge status={task.status} />
                          </div>
                          {metaTags.length > 0 && (
                            <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--color-muted)]">
                              {metaTags.join(" · ")}
                            </div>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Docked Collapsible Compact Live Logs */}
          <div className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-bg)]/45 p-3">
            <button
              type="button"
              onClick={() => setLogsOpen((open) => !open)}
              className="flex w-full cursor-pointer items-center justify-between text-left text-[var(--color-muted)] hover:text-[var(--color-text)]"
            >
              <SectionTitle>最近日志 ({logs.length})</SectionTitle>
              {logsOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </button>
            {logsOpen &&
              (logs.length === 0 ? (
                <p className="mt-2 text-[11px] text-[var(--color-muted)]">尚无事件。</p>
              ) : (
                <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto pr-1 font-mono text-[10px]">
                  {logs.slice(0, 12).map((entry, idx) => (
                    <li
                      key={idx}
                      className={`leading-relaxed ${
                        entry.level === "error"
                          ? "text-[var(--color-danger)]"
                          : entry.level === "warn"
                            ? "text-[var(--color-warn)]"
                            : "text-[var(--color-muted)]"
                      }`}
                    >
                      <span className="mr-1.5 opacity-55 tabular-nums">{entry.at}</span>
                      {entry.message}
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </aside>

        {/* Center canvas: Analytics, Project Overview, or Task Graph */}
        <main
          className={`${
            effectiveMobilePane === "main" ? "flex" : "hidden"
          } min-h-0 min-w-0 flex-col bg-[var(--color-bg)] lg:flex`}
        >
          {isAnalyticsView ? (
            <Suspense
              fallback={
                <div className="p-6 text-xs text-[var(--color-muted)]">正在加载调试分析…</div>
              }
            >
              <AnalyticsView
                projects={projects}
                tasks={tasks}
                focusedProjectId={focusedProject?.id ?? null}
                onOpenTask={(projectId, taskId) => {
                  setSelectedProjectId(projectId);
                  handleSelectTask(taskId);
                }}
                onError={setError}
              />
            </Suspense>
          ) : isProjectView && focusedProject ? (
            <Suspense
              fallback={
                <div className="p-6 text-xs text-[var(--color-muted)]">正在加载项目概览…</div>
              }
            >
              <ProjectView
                key={`${focusedProject.id}:${projectViewRevision}`}
                project={focusedProject}
                onSelectTask={(taskId) => handleSelectTask(taskId)}
                onOpenProjectSettings={(project) => setProjectModal({ open: true, project })}
                onExportProject={(project) => setExportProjectTarget(project)}
                onOpenSchedulerSettings={() => setSettingsModalOpen(true)}
                onCreateTask={() => setTaskModalOpen(true)}
                onSyncProject={(project) => handleQuickSyncProject(project)}
                syncingProject={syncingProjectId === focusedProject.id}
                onTaskStateChanged={refreshTasksOnly}
                onTasksSynced={handleProjectTasksSynced}
                refreshSignal={projectRefreshSignal}
                taskSort={taskSort}
                onChangeTaskSort={handleUpdateTaskSort}
                onLog={appendLog}
                onError={setError}
              />
            </Suspense>
          ) : activeTask && graph ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2 p-2 sm:gap-2.5 sm:p-3">
              {/* Unified task header: title + metrics + workspace tabs + embedded platform bar */}
              <div className="suisei-card flex shrink-0 flex-col gap-1.5 rounded-xl border border-[var(--color-border)] px-2.5 py-1.5 text-xs sm:px-3.5 sm:py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-initial">
                    <div
                      className="min-w-0 truncate text-[13px] font-semibold text-[var(--color-text)]"
                      title={
                        activeProject?.settings.scope
                          ? `${activeTask.title} · Scope: ${activeProject.settings.scope}`
                          : activeTask.title
                      }
                    >
                      {activeTask.title}
                    </div>
                    {activeProject?.settings.scope && (
                      <span className="hidden max-w-44 truncate rounded border border-[var(--color-border)]/80 bg-[var(--color-bg)]/60 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] xl:inline-block">
                        {activeProject.settings.scope}
                      </span>
                    )}
                  </div>

                  <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums sm:w-auto sm:gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-2 py-0.5">
                      <span className="text-[10px] text-[var(--color-muted)]">Goal</span>
                      <strong className="text-[var(--color-text)]">
                        {satisfiedGoals}/{graph.goals.length}
                      </strong>
                      {graph.goals.length > 0 && (
                        <span className="h-1.5 w-7 overflow-hidden rounded-full bg-[var(--color-panel-2)] sm:w-8">
                          <span
                            className="block h-full rounded-full bg-[var(--color-ok)] transition-all"
                            style={{ width: `${goalPct}%` }}
                          />
                        </span>
                      )}
                    </span>

                    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 px-2 py-0.5">
                      <span className="text-[10px] text-[var(--color-muted)]">Fact</span>
                      <strong className="text-[var(--color-text)]">{graph.facts.length}</strong>
                    </span>

                    {openPossibilities > 0 && (
                      <span
                        title="当前未结题 open possibility 数量（上限 3）"
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${
                          openPossibilities >= 3
                            ? "border-[var(--color-warn)]/45 bg-[var(--color-warn)]/12 text-[var(--color-warn)]"
                            : "border-[var(--color-border)]/70 bg-[var(--color-bg)]/60 text-[var(--color-muted)]"
                        }`}
                      >
                        <span className="text-[10px]">待探</span>
                        <strong className={openPossibilities >= 3 ? "" : "text-[var(--color-warn)]"}>
                          {openPossibilities}/3
                        </strong>
                      </span>
                    )}

                    <TokenSummaryInline
                      summary={taskTokenUsage}
                      label="Tokens"
                      active={showTaskTokens}
                      onClick={() => setShowTaskTokens((open) => !open)}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)]/50 pt-1.5">
                  <div className="flex max-w-full flex-wrap items-center rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/85 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setTaskCenterTab("graph")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-all sm:gap-1.5 sm:px-2.5 sm:py-1 ${
                        taskCenterTab === "graph"
                          ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-xs"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      <IconGraph size={12} />
                      <span className="sm:hidden">图谱</span>
                      <span className="hidden sm:inline">探索图谱</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTaskCenterTab("timeline")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-all sm:gap-1.5 sm:px-2.5 sm:py-1 ${
                        taskCenterTab === "timeline"
                          ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-xs"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      <IconTimeline size={12} />
                      <span className="sm:hidden">时间线</span>
                      <span className="hidden sm:inline">推导时间线</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTaskCenterTab("agents")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-all sm:gap-1.5 sm:px-2.5 sm:py-1 ${
                        taskCenterTab === "agents"
                          ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-xs"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      {taskAgents.some((a) => a.status === "running") ? (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                      ) : (
                        <IconAgents size={12} />
                      )}
                      <span className="sm:hidden">Agent</span>
                      <span className="hidden sm:inline">Agent 面板</span>
                      <span className="rounded bg-[var(--color-panel)] px-1 py-0.2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums sm:px-1.5">
                        {taskAgents.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setTaskCenterTab("tasks")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-all sm:gap-1.5 sm:px-2.5 sm:py-1 ${
                        taskCenterTab === "tasks"
                          ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-xs"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      {taskBackgroundTasks.some((t) => t.alive || t.status === "running") ? (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                      ) : (
                        <IconTasks size={12} />
                      )}
                      <span className="sm:hidden">任务</span>
                      <span className="hidden sm:inline">后台任务</span>
                      {taskBackgroundTasks.length > 0 && (
                        <span className="rounded bg-[var(--color-panel)] px-1 py-0.2 font-mono text-[10px] text-[var(--color-muted)] tabular-nums sm:px-1.5">
                          {taskBackgroundTasks.length}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setTaskCenterTab("report")}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-all sm:gap-1.5 sm:px-2.5 sm:py-1 ${
                        taskCenterTab === "report"
                          ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-xs"
                          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                      }`}
                    >
                      {taskReport &&
                      taskReport.taskId === activeTask.id &&
                      taskReport.status === "generating" ? (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-accent)]" />
                      ) : (
                        <IconReport size={12} />
                      )}
                      <span>报告</span>
                      {taskReport && taskReport.taskId === activeTask.id && (
                        <span
                          className={`rounded px-1 py-0.2 font-mono text-[10px] ${
                            taskReport.status === "ready"
                              ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                              : taskReport.status === "failed"
                                ? "bg-[var(--color-danger)]/15 text-[var(--color-danger)]"
                                : "bg-[var(--color-panel)] text-[var(--color-muted)]"
                          }`}
                        >
                          {taskReport.status === "ready"
                            ? "✓"
                            : taskReport.status === "generating"
                              ? "…"
                              : taskReport.status === "failed"
                                ? "!"
                                : undefined}
                        </span>
                      )}
                    </button>
                  </div>

                  {taskPlatform && (
                    <div className="min-w-0 flex-1 basis-full xl:basis-auto">
                      <TaskPlatformBar
                        embedded
                        task={activeTask}
                        platform={taskPlatform}
                        assets={graph.assets}
                        facts={graph.facts}
                        onRefreshTask={() => refreshTaskDetail(activeTask.id)}
                        onOpenProjectSettings={() => {
                          if (activeProject) {
                            setProjectModal({ open: true, project: activeProject });
                          }
                        }}
                        onLog={appendLog}
                        onError={setError}
                      />
                    </div>
                  )}
                </div>
              </div>

              {showTaskTokens && (
                <TokenUsageCard
                  title="任务 Token 统计（按模型 I / O / Cached）"
                  summary={taskTokenUsage}
                  compact
                  onClose={() => setShowTaskTokens(false)}
                />
              )}

              {taskCenterTab === "agents" ? (
                <Suspense
                  fallback={
                    <div className="p-6 text-xs text-[var(--color-muted)]">
                      正在加载 Agent 面板…
                    </div>
                  }
                >
                  <AgentsPanel
                    taskId={activeTask.id}
                    agents={taskAgents}
                    loading={agentsLoading}
                    selectedAgentId={selectedAgentId}
                    onSelectAgent={(id) => {
                      setSelectedAgentId(id);
                      setFocusedToolCall((curr) => (curr && curr.agentId === id ? curr : null));
                    }}
                    onRefresh={() => void refreshTaskAgents(activeTask.id)}
                    onLocateGraphNode={(node) => {
                      handleSelectNode(node);
                      setTaskCenterTab("graph");
                      setMobilePane("main");
                    }}
                    focusedToolCall={focusedToolCall}
                    liveRevision={agentDetailRevision}
                    models={modelCatalog?.models}
                    defaultAgentModel={settingsMeta?.runtime.agentModel}
                    onManualAgentStarted={(agentId) => {
                      setSelectedAgentId(agentId);
                      void refreshTaskAgents(activeTask.id);
                    }}
                    onError={setError}
                  />
                </Suspense>
              ) : taskCenterTab === "tasks" ? (
                <Suspense
                  fallback={
                    <div className="p-6 text-xs text-[var(--color-muted)]">
                      正在加载后台任务列表…
                    </div>
                  }
                >
                  <BackgroundTasksPanel
                    taskId={activeTask.id}
                    tasks={taskBackgroundTasks}
                    loading={backgroundTasksLoading}
                    possibilities={graph.possibilities}
                    agents={taskAgents}
                    onRefresh={() => void refreshBackgroundTasks(activeTask.id, false)}
                    onJumpToAgentRun={(agentId) => {
                      setSelectedAgentId(agentId);
                      setTaskCenterTab("agents");
                      setMobilePane("main");
                    }}
                    onLocateGraphNode={(node) => {
                      handleSelectNode(node);
                      setTaskCenterTab("graph");
                      setMobilePane("main");
                    }}
                    onError={setError}
                  />
                </Suspense>
              ) : taskCenterTab === "report" ? (
                <div className="suisei-card min-h-0 flex-1 overflow-y-auto rounded-xl border border-[var(--color-border)] p-4">
                  <div className="mx-auto max-w-4xl">
                    <ErrorBoundary key={activeTask.id} label="报告面板">
                      <Suspense
                        fallback={
                          <div className="p-4 text-xs text-[var(--color-muted)]">
                            正在加载报告面板…
                          </div>
                        }
                      >
                        <ReportTab
                          task={activeTask}
                          projectSettings={activeProject?.settings ?? null}
                          liveReport={taskReport}
                          onTaskUpdated={(updatedTask) => {
                            setTasks((prev) =>
                              prev.map((t) => (t.id === updatedTask.id ? updatedTask : t)),
                            );
                            void refreshTaskDetail(activeTask.id);
                          }}
                          onJumpToAgentRun={(agentId) => {
                            setSelectedAgentId(agentId);
                            setTaskCenterTab("agents");
                            setMobilePane("main");
                          }}
                          onError={setError}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  </div>
                </div>
              ) : taskCenterTab === "timeline" ? (
                graph ? (
                  <Suspense
                    fallback={
                      <div className="p-6 text-xs text-[var(--color-muted)]">
                        正在加载推导时间线…
                      </div>
                    }
                  >
                    <TaskTimelinePanel
                      task={activeTask}
                      graph={graph}
                      agents={taskAgents}
                      factSources={factSources}
                      selectedNode={selectedNode}
                      onSelectNode={(node) => {
                        handleSelectNode(node);
                        setMobilePane("inspector");
                      }}
                      onJumpToAgentRun={(agentId) => {
                        setSelectedAgentId(agentId);
                        setTaskCenterTab("agents");
                        setMobilePane("main");
                      }}
                      onJumpToToolCall={handleJumpToFactToolCall}
                    />
                  </Suspense>
                ) : (
                  <div className="flex flex-1 items-center justify-center p-6 text-xs text-[var(--color-muted)]">
                    正在加载图谱数据以构建推导时间线…
                  </div>
                )
              ) : (
                <GraphView
                  taskId={activeTask.id}
                  graph={graph}
                  selectedNode={selectedNode}
                  selectedFactIds={selectedFactIds}
                  onSelectNode={handleSelectNode}
                  onToggleFactSelection={(factId) =>
                    handleToggleFactSelection(factId, { openInspector: true })
                  }
                  onClearSelection={handleClearSelection}
                  onOpenInspector={() => {
                    if (selectedFactIds.length > 1 && !selectedNode) {
                      setMultiFactInspectOpen(true);
                    }
                    setMobilePane("inspector");
                  }}
                  uiPrefs={uiPrefs}
                  onUpdateUiPrefs={handleUpdateUiPrefs}
                  pathFilter={pathFilter}
                  onChangePathFilter={setPathFilter}
                />
              )}
            </div>
          ) : (
            <div className="suisei-canvas-grid flex flex-1 items-center justify-center overflow-y-auto p-4 sm:p-8">
              <div className="suisei-card max-w-lg rounded-2xl border border-[var(--color-border)] p-5 text-center shadow-xl sm:p-6">
                <div className="inline-flex items-center gap-2 rounded-full border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/10 px-3 py-1 font-mono text-[10px] uppercase tracking-widest text-[var(--color-accent)]">
                  <BrandMark size={13} />
                  <span>Suisei Operator Console</span>
                </div>
                <h1 className="mt-3 text-base font-semibold tracking-tight text-[var(--color-text)]">
                  {projects.length === 0 ? "从创建第一个项目开始" : "创建或选择一个探索任务"}
                </h1>
                <p className="mt-1.5 text-xs leading-relaxed text-[var(--color-muted)]">
                  {projects.length === 0
                    ? "项目用于组织评估范围（Scope）、平台同步与默认模型覆盖；任务基于 Fact / Possibility 因果图谱驱动多轮自主探索。"
                    : "选择任务进入实时因果图谱与 Agent 派生追踪，或新建带 Goal 与初始资产的任务。"}
                </p>

                <div className="mt-4 grid grid-cols-1 gap-2 text-left text-[11px] sm:grid-cols-3">
                  <div className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/55 p-2.5">
                    <div className="font-mono text-[10px] text-[var(--color-accent)]">
                      01 · CONFIG
                    </div>
                    <div className="mt-0.5 font-medium text-[var(--color-text)]">配置模型凭据</div>
                    <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                      设定 Planner / Agent 路由
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/55 p-2.5">
                    <div className="font-mono text-[10px] text-[var(--color-accent)]">
                      02 · SCOPE
                    </div>
                    <div className="mt-0.5 font-medium text-[var(--color-text)]">
                      建立项目或导入
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                      同步题库或绑定范围
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--color-border)]/70 bg-[var(--color-bg)]/55 p-2.5">
                    <div className="font-mono text-[10px] text-[var(--color-accent)]">
                      03 · GRAPH
                    </div>
                    <div className="mt-0.5 font-medium text-[var(--color-text)]">启动多轮探索</div>
                    <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                      实时追踪 Fact 与 Agent
                    </div>
                  </div>
                </div>

                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  {focusedProject && (
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={() => {
                        setMainView("project");
                        setMobilePane("main");
                      }}
                    >
                      打开项目视图
                    </Button>
                  )}
                  <Button
                    variant={projects.length === 0 ? "primary" : "secondary"}
                    size="md"
                    onClick={() => setProjectModal({ open: true, project: null })}
                  >
                    <IconPlus size={12} />
                    <span>新建项目</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="md"
                    onClick={() => setImportProjectModalOpen(true)}
                  >
                    <IconUpload size={12} />
                    <span>导入项目</span>
                  </Button>
                  <Button
                    variant={projects.length > 0 ? "primary" : "secondary"}
                    size="md"
                    onClick={() => setTaskModalOpen(true)}
                  >
                    <IconPlus size={12} />
                    <span>新建任务</span>
                  </Button>
                  <Button variant="ghost" size="md" onClick={() => setSettingsModalOpen(true)}>
                    <IconSettings size={13} />
                    <span>系统设置</span>
                  </Button>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* Right sidebar: Inspector (task view only) */}
        {!isWideCenterView && (
          <aside
            className={`${
              effectiveMobilePane === "inspector" ? "flex" : "hidden"
            } min-h-0 min-w-0 flex-col overflow-hidden border-[var(--color-border)] bg-[var(--color-panel)] lg:flex lg:border-l`}
          >
            <InspectorPanel
              projectId={activeTask?.projectId ?? selectedProjectId}
              task={activeTask}
              graph={graph}
              agents={taskAgents}
              factSources={factSources}
              onJumpToToolCall={handleJumpToFactToolCall}
              onJumpToAgentRun={(agentId) => {
                setSelectedAgentId(agentId);
                setTaskCenterTab("agents");
                setMobilePane("main");
              }}
              selectedNode={selectedNode}
              selectedFactIds={selectedFactIds}
              multiFactInspectOpen={multiFactInspectOpen}
              onSelectNode={handleSelectNode}
              onToggleFactSelection={handleToggleFactSelection}
              onSelectFactIds={handleSelectFactIds}
              onOpenMultiFactInspect={() => {
                setSelectedNode(null);
                setMultiFactInspectOpen(true);
              }}
              onCloseMultiFactInspect={() => setMultiFactInspectOpen(false)}
              onClearSelection={handleClearSelection}
              pathFilter={pathFilter}
              onChangePathFilter={setPathFilter}
              settingsMeta={settingsMeta}
              logs={logs}
              onGraphMutated={setGraph}
              onRefreshAll={handleRefreshAll}
            />
          </aside>
        )}
      </div>

      {/* Mobile bottom pane switcher (lg:hidden) */}
      <nav
        aria-label="移动端视图切换"
        className={`grid shrink-0 border-t border-[var(--color-border)] bg-[var(--color-panel)] px-2 pt-1 pb-[calc(0.25rem+env(safe-area-inset-bottom))] lg:hidden ${
          isWideCenterView ? "grid-cols-2" : "grid-cols-3"
        }`}
      >
        <button
          type="button"
          onClick={() => setMobilePane("sidebar")}
          className={`flex cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[11px] font-medium transition-colors ${
            effectiveMobilePane === "sidebar"
              ? "bg-[var(--color-panel-2)] text-[var(--color-accent)]"
              : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
          }`}
        >
          <span className="relative inline-flex items-center">
            <IconFolder size={14} />
            {tasks.some((t) => t.status === "running") && (
              <span className="absolute -top-0.5 -right-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
            )}
          </span>
          <span>列表 ({visibleTasks.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setMobilePane("main")}
          className={`flex cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[11px] font-medium transition-colors ${
            effectiveMobilePane === "main"
              ? "bg-[var(--color-panel-2)] text-[var(--color-accent)]"
              : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
          }`}
        >
          <IconGraph size={14} />
          <span>
            {isAnalyticsView
              ? "调试分析"
              : isProjectView
                ? "项目概览"
                : taskCenterTab === "agents"
                  ? "Agent"
                  : taskCenterTab === "timeline"
                    ? "时间线"
                    : "图谱"}
          </span>
        </button>

        {!isWideCenterView && (
          <button
            type="button"
            onClick={() => setMobilePane("inspector")}
            className={`flex cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[11px] font-medium transition-colors ${
              effectiveMobilePane === "inspector"
                ? "bg-[var(--color-panel-2)] text-[var(--color-accent)]"
                : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
            }`}
          >
            <span className="relative inline-flex items-center">
              <IconWrench size={14} />
              {(selectedNode || selectedFactIds.length > 0) && (
                <span className="absolute -top-0.5 -right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--color-accent)]" />
              )}
            </span>
            <span>详情</span>
          </button>
        )}
      </nav>

      {/* Modals */}
      {projectModal.open && (
        <Suspense fallback={null}>
          <ProjectModal
            open={projectModal.open}
            project={projectModal.project}
            taskCount={
              projectModal.project ? (taskCountsByProject.get(projectModal.project.id) ?? 0) : 0
            }
            settingsMeta={settingsMeta}
            modelCatalog={modelCatalog}
            onClose={() => {
              setProjectModal({ open: false, project: null });
              setReopenTaskAfterProject(false);
            }}
            onSaved={handleProjectSaved}
            onSynced={(result) => void handlePlatformSynced(result)}
            onExport={(target) => {
              setProjectModal({ open: false, project: null });
              setExportProjectTarget(target);
            }}
            onDeleted={handleProjectDeleted}
          />
        </Suspense>
      )}

      {Boolean(exportProjectTarget) && (
        <Suspense fallback={null}>
          <ProjectExportModal
            open={Boolean(exportProjectTarget)}
            project={exportProjectTarget}
            onClose={() => setExportProjectTarget(null)}
            onExported={(project, filename, sizeBytes) => {
              appendLog(
                "info",
                `已导出项目 "${project.title}" → ${filename} (${(sizeBytes / 1024).toFixed(1)} KB)`,
              );
            }}
          />
        </Suspense>
      )}

      {importProjectModalOpen && (
        <Suspense fallback={null}>
          <ProjectImportModal
            open={importProjectModalOpen}
            onClose={() => setImportProjectModalOpen(false)}
            onImported={(result) => void handleProjectImported(result)}
          />
        </Suspense>
      )}

      {taskModalOpen && (
        <Suspense fallback={null}>
          <TaskModal
            open={taskModalOpen}
            projects={projects}
            defaultProjectId={selectedProjectId ?? activeProject?.id ?? null}
            settingsMeta={settingsMeta}
            onClose={() => setTaskModalOpen(false)}
            onCreated={handleTaskCreated}
            onRequestCreateProject={() => {
              setTaskModalOpen(false);
              setReopenTaskAfterProject(true);
              setProjectModal({ open: true, project: null });
            }}
          />
        </Suspense>
      )}

      {settingsModalOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsModalOpen}
            settingsMeta={settingsMeta}
            modelCatalog={modelCatalog}
            uiPrefs={uiPrefs}
            onUpdateUiPrefs={handleUpdateUiPrefs}
            onSettingsSaved={setSettingsMeta}
            onRefreshSettings={refreshSettings}
            onRefreshCatalog={refreshModelCatalog}
            onClose={() => setSettingsModalOpen(false)}
          />
        </Suspense>
      )}

      <ConfirmModal
        open={deleteTaskConfirmOpen}
        title="删除任务"
        message={
          activeTask
            ? `确定要永久删除任务 “${activeTask.title}” 吗？该操作将一并移除其关联的 Fact、Possibility、Goal 与 Reflog 记录。`
            : ""
        }
        busy={deletingTask}
        onConfirm={() => void handleDeleteTask()}
        onClose={() => setDeleteTaskConfirmOpen(false)}
      />
    </div>
  );
}
