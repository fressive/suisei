import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyTextToClipboard } from "../clipboard.ts";
import {
  api,
  triggerBrowserDownload,
  type GraphEvent,
  type Project,
  type ProjectActivityItem,
  type ProjectActivityKind,
  type ProjectContainerInfo,
  type ProjectOverview,
  type ProjectReportsResponse,
  type ProjectTaskSummary,
  type SchedulePolicy,
  type SchedulerState,
  type Task,
  type TaskRunPhase,
  type TaskStatus,
} from "../api.ts";
import {
  buildTokenTooltip,
  EMPTY_TOKEN_SUMMARY,
  formatTokensCompact,
  TokenSummaryInline,
  TokenUsageCard,
  type TaskTokenRow,
} from "./TokenUsagePanel.tsx";
const ProjectMetricsPanel = lazy(() =>
  import("./ProjectMetricsPanel.tsx").then((m) => ({ default: m.ProjectMetricsPanel })),
);
import { Button, ContainerStatusBadge, SectionTitle, StatusBadge } from "./ui.tsx";
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconCopy,
  IconDownload,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconStop,
} from "./icons.tsx";
import {
  collectTaskCategories,
  filterTaskItems,
  loadUiPreferences,
  selectTaskSortField,
  sortTaskItems,
  type TaskExecutionFilter,
  type TaskQueueFilter,
  type TaskSortConfig,
  type TaskSortDirection,
  type TaskSortField,
  type TaskStatusFilter,
  UNCATEGORIZED_TASK_CATEGORY,
} from "../state.ts";

interface ProjectViewProps {
  project: Project;
  onSelectTask: (taskId: string) => void;
  onOpenProjectSettings: (project: Project) => void;
  onExportProject?: (project: Project) => void;
  onOpenSchedulerSettings?: () => void;
  onCreateTask: () => void;
  onSyncProject: (project: Project) => Promise<void>;
  syncingProject: boolean;
  onTaskStateChanged: () => Promise<void>;
  onTasksSynced?: (projectId: string, projectTasks: Task[]) => void;
  refreshSignal?: { seq: number; includeContainers: boolean };
  taskSort?: TaskSortConfig;
  onChangeTaskSort?: (sort: TaskSortConfig) => void;
  onLog: (level: "info" | "warn" | "error", message: string) => void;
  onError: (message: string | null) => void;
}

const POLICY_LABELS: Record<SchedulePolicy, string> = {
  fifo: "FIFO 队列",
  adaptive_cost: "动态成本",
  solves_desc: "解题数 ↓",
  solves_asc: "解题数 ↑",
  difficulty_asc: "难度 ↑",
  difficulty_desc: "难度 ↓",
};

type StatusFilter = TaskStatusFilter;
type ActivityFilter = "all" | "logs_progress" | "discovery" | "goals_refs";

const PHASE_LABELS: Record<TaskRunPhase, string> = {
  initializing: "初始化环境",
  planning: "规划本轮方向",
  supervising: "Supervisor 巡检",
  dispatching: "Subagent 并发探索",
  checking: "检验 Goal 状态",
};

const ACTIVITY_KIND_META: Record<ProjectActivityKind, { badge: string; color: string }> = {
  fact: { badge: "FACT", color: "var(--color-accent)" },
  possibility: { badge: "DIR", color: "var(--color-warn)" },
  goal: { badge: "GOAL", color: "var(--color-ok)" },
  ref: { badge: "REF", color: "var(--color-muted)" },
  progress: { badge: "PROG", color: "var(--color-accent)" },
  log: { badge: "LOG", color: "var(--color-muted)" },
};

const OPEN_CONTAINER_STATUSES = new Set(["available", "pending", "stop_pending"]);

function isContainerOpened(status: string | undefined): boolean {
  return Boolean(status && OPEN_CONTAINER_STATUSES.has(status));
}

function formatDuration(startedAt: string, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return "00:00";
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function eventToActivity(
  event: GraphEvent,
  taskTitleMap: Map<string, string>,
): ProjectActivityItem | null {
  const at = new Date().toISOString();
  const id = `${event.type}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;

  switch (event.type) {
    case "fact_added":
      return {
        id,
        at: event.fact.createdAt || at,
        kind: "fact",
        taskId: event.fact.taskId,
        taskTitle: taskTitleMap.get(event.fact.taskId) ?? null,
        summary: `发现 Fact [${event.fact.path}]: ${event.fact.content.slice(0, 110)}`,
        detail: `来源: ${event.fact.origin}`,
      };
    case "possibility_added":
      return {
        id,
        at: event.possibility.createdAt || at,
        kind: "possibility",
        taskId: event.possibility.taskId,
        taskTitle: taskTitleMap.get(event.possibility.taskId) ?? null,
        summary: `声明探索方向 [${event.possibility.path}]: ${event.possibility.description.slice(0, 100)}`,
      };
    case "possibility_concluded":
      return {
        id,
        at: event.possibility.concludedAt || at,
        kind: "possibility",
        taskId: event.possibility.taskId,
        taskTitle: taskTitleMap.get(event.possibility.taskId) ?? null,
        summary: `收口探索方向 [${event.possibility.path}]: ${event.possibility.description.slice(0, 100)}`,
      };
    case "goal_satisfied":
      return {
        id,
        at: event.goal.satisfiedAt || at,
        kind: "goal",
        level: "info",
        taskId: event.goal.taskId,
        taskTitle: taskTitleMap.get(event.goal.taskId) ?? null,
        summary: `达成目标: ${event.goal.description}`,
      };
    case "ref_moved":
      return {
        id,
        at,
        kind: "ref",
        taskId: event.ref.taskId,
        taskTitle: taskTitleMap.get(event.ref.taskId) ?? null,
        summary: `分支指针 ${event.ref.name} 切换`,
        detail: event.reason,
      };
    case "log":
      return {
        id,
        at,
        kind: "log",
        level: event.level,
        taskId: event.taskId ?? null,
        taskTitle: event.taskId ? (taskTitleMap.get(event.taskId) ?? null) : null,
        summary: event.message,
      };
    case "task_status":
      return {
        id,
        at,
        kind: "log",
        level: "info",
        taskId: event.taskId ?? null,
        taskTitle: event.taskId ? (taskTitleMap.get(event.taskId) ?? null) : null,
        summary: `任务状态变更为 ${event.status}`,
      };
    case "task_run":
      return {
        id,
        at,
        kind: "log",
        level: "info",
        taskId: event.taskId,
        taskTitle: taskTitleMap.get(event.taskId) ?? null,
        summary: event.running
          ? event.runInfo
            ? `Subagent ${event.runInfo.subagentsDispatched ?? 0}/${event.runInfo.maxSubagents ?? event.runInfo.maxRounds} · ${PHASE_LABELS[event.runInfo.phase]}`
            : "后台编排运行已启动"
          : "后台编排运行已结束",
      };
    case "task_report_updated":
      return {
        id,
        at: event.report.updatedAt || at,
        kind: "log",
        level: event.report.status === "failed" ? "error" : "info",
        taskId: event.report.taskId,
        taskTitle: taskTitleMap.get(event.report.taskId) ?? null,
        summary:
          event.report.status === "ready"
            ? "ReportAgent 已生成任务报告"
            : event.report.status === "generating"
              ? "ReportAgent 正在提炼任务报告…"
              : event.report.status === "failed"
                ? `报告生成失败: ${event.report.error ?? "未知错误"}`
                : "任务报告状态已更新",
      };
    default:
      return null;
  }
}

type ProjectTab = "tasks" | "scheduler" | "containers" | "tokens" | "metrics" | "activity";

export function ProjectView({
  project,
  onSelectTask,
  onOpenProjectSettings,
  onExportProject,
  onOpenSchedulerSettings,
  onCreateTask,
  onSyncProject,
  syncingProject,
  onTaskStateChanged,
  onTasksSynced,
  refreshSignal,
  taskSort,
  onChangeTaskSort,
  onLog,
  onError,
}: ProjectViewProps): React.ReactElement {
  const [overview, setOverview] = useState<ProjectOverview | null>(null);
  const [reportsSummary, setReportsSummary] = useState<ProjectReportsResponse | null>(null);
  const [schedulerState, setSchedulerState] = useState<SchedulerState | null>(null);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(() => new Set());
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  const [togglingAutoReport, setTogglingAutoReport] = useState(false);
  const [exportingReportFormat, setExportingReportFormat] = useState<"zip" | "markdown" | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [refreshingContainers, setRefreshingContainers] = useState(false);
  const [activeTab, setActiveTab] = useState<ProjectTab>("tasks");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [taskSearchQuery, setTaskSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [executionFilter, setExecutionFilter] = useState<TaskExecutionFilter>("all");
  const [queueFilter, setQueueFilter] = useState<TaskQueueFilter>("all");
  const [localTaskSort, setLocalTaskSort] = useState<TaskSortConfig>(() => {
    const prefs = loadUiPreferences();
    return { field: prefs.taskSortField, direction: prefs.taskSortDirection };
  });
  const activeTaskSort = taskSort ?? localTaskSort;
  const updateTaskSort = (next: TaskSortConfig): void => {
    setLocalTaskSort(next);
    onChangeTaskSort?.(next);
  };
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [busyTaskAction, setBusyTaskAction] = useState<Record<string, string>>({});
  const [busyContainerAction, setBusyContainerAction] = useState<Record<string, string>>({});
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const debounceRef = useRef<number | null>(null);
  const onTasksSyncedRef = useRef(onTasksSynced);
  onTasksSyncedRef.current = onTasksSynced;

  const loadOverview = useCallback(
    async (options?: {
      includeContainers?: boolean;
      silent?: boolean;
    }): Promise<ProjectOverview | null> => {
      const includeContainers = options?.includeContainers ?? true;
      if (!options?.silent) {
        if (includeContainers) {
          setRefreshingContainers(true);
        }
      }
      try {
        // Fetch scheduler & reports in parallel without delaying project overview render.
        void api
          .getSchedulerState()
          .then((nextScheduler) => {
            setSchedulerState(nextScheduler);
          })
          .catch(() => undefined);
        void api
          .projectReports(project.id)
          .then((nextReports) => {
            if (nextReports) {
              setReportsSummary(nextReports);
            }
          })
          .catch(() => undefined);

        const next = await api.projectOverview(project.id, { includeContainers });
        onTasksSyncedRef.current?.(
          project.id,
          next.tasks.map((item) => item.task),
        );
        setOverview((prev) => {
          // If containers were skipped on an incremental SSE refresh, keep previously polled container details.
          if (!includeContainers && prev) {
            const prevContainers = new Map(prev.containers.map((c) => [c.taskId, c]));
            const mergedTasks = next.tasks.map((summary) => {
              const previous = prevContainers.get(summary.task.id);
              if (!previous) return summary;
              const mergedAddresses =
                summary.container?.containerStatus === "stopped"
                  ? []
                  : summary.container && summary.container.addresses.length > 0
                    ? summary.container.addresses
                    : previous.addresses;
              const mergedContainer: ProjectContainerInfo | null = summary.container
                ? {
                    ...previous,
                    ...summary.container,
                    containerStatus:
                      summary.container.containerStatus === "unknown"
                        ? previous.containerStatus
                        : summary.container.containerStatus,
                    addresses: mergedAddresses,
                  }
                : previous;
              return { ...summary, container: mergedContainer };
            });
            return {
              ...next,
              tasks: mergedTasks,
              containers: mergedTasks
                .map((item) => item.container)
                .filter((item): item is ProjectContainerInfo => Boolean(item)),
              ...((next.containerNotice ?? prev.containerNotice)
                ? { containerNotice: next.containerNotice ?? prev.containerNotice }
                : {}),
              stats: {
                ...next.stats,
                activeContainers: mergedTasks.filter(
                  (item) => item.container?.containerStatus === "available",
                ).length,
              },
            };
          }
          return next;
        });
        return next;
      } catch (err) {
        if (!options?.silent) {
          onError(err instanceof Error ? err.message : String(err));
        }
        return null;
      } finally {
        setLoading(false);
        setRefreshingContainers(false);
      }
    },
    [onError, project.id],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setOverview(null);
    setSelectedTaskIds(new Set());
    setActiveTab("tasks");
    setStatusFilter("all");
    setTaskSearchQuery("");
    setCategoryFilter("all");
    setExecutionFilter("all");
    setQueueFilter("all");
    // Fast initial DB render first, then reconcile live remote container states in the background.
    void loadOverview({ includeContainers: false }).then((initial) => {
      if (cancelled) return;
      if (initial?.platform?.supportsContainer && initial.platform.configured) {
        void loadOverview({ includeContainers: true });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadOverview]);

  const lastRefreshSeqRef = useRef(refreshSignal?.seq ?? 0);
  useEffect(() => {
    if (
      !refreshSignal ||
      refreshSignal.seq === 0 ||
      refreshSignal.seq === lastRefreshSeqRef.current
    ) {
      return;
    }
    lastRefreshSeqRef.current = refreshSignal.seq;
    void loadOverview({
      includeContainers: refreshSignal.includeContainers,
      silent: !refreshSignal.includeContainers,
    });
  }, [loadOverview, refreshSignal]);

  const scheduleLightRefresh = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void loadOverview({ includeContainers: false, silent: true });
    }, 350);
  }, [loadOverview]);

  const taskTitleMapRef = useRef(new Map<string, string>());
  useEffect(() => {
    taskTitleMapRef.current = new Map(
      (overview?.tasks ?? []).map((item) => [item.task.id, item.task.title]),
    );
  }, [overview?.tasks]);

  useEffect(() => {
    const unsubscribe = api.subscribeProject(project.id, (event) => {
      if (event.type === "scheduler_updated") {
        setSchedulerState(event.state);
        const byTaskId = new Map(event.state.queue.map((item) => [item.taskId, item]));
        setOverview((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            tasks: prev.tasks.map((summary) => {
              const q = byTaskId.get(summary.task.id);
              return {
                ...summary,
                queuePosition: q ? q.position : null,
                queueStatus: q ? q.status : null,
                ...(q ? { requiresRemote: q.requiresRemote } : {}),
              };
            }),
          };
        });
        return;
      }

      setOverview((prev) => {
        if (!prev) return prev;
        let nextTasks = prev.tasks;
        if (event.type === "task_status" && event.taskId) {
          nextTasks = prev.tasks.map((item) =>
            item.task.id === event.taskId
              ? { ...item, task: { ...item.task, status: event.status } }
              : item,
          );
        } else if (event.type === "task_run") {
          nextTasks = prev.tasks.map((item) =>
            item.task.id === event.taskId
              ? {
                  ...item,
                  running: event.running,
                  runInfo: event.running ? (event.runInfo ?? item.runInfo) : null,
                }
              : item,
          );
        }
        const liveItem = eventToActivity(event, taskTitleMapRef.current);
        const nextActivity = liveItem
          ? [liveItem, ...prev.recentActivity.filter((item) => item.id !== liveItem.id)].slice(
              0,
              60,
            )
          : prev.recentActivity;
        return {
          ...prev,
          tasks: nextTasks,
          recentActivity: nextActivity,
        };
      });

      if (
        event.type === "fact_added" ||
        event.type === "possibility_added" ||
        event.type === "possibility_concluded" ||
        event.type === "goal_added" ||
        event.type === "goal_satisfied" ||
        event.type === "asset_updated" ||
        event.type === "task_status" ||
        event.type === "task_run" ||
        event.type === "agent_updated" ||
        event.type === "task_report_updated"
      ) {
        scheduleLightRefresh();
      }
    });

    return () => {
      unsubscribe();
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [project.id, scheduleLightRefresh]);

  const runningTasks = useMemo(
    () => (overview?.tasks ?? []).filter((item) => item.running || item.task.status === "running"),
    [overview?.tasks],
  );

  useEffect(() => {
    if (runningTasks.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [runningTasks.length]);

  const handleRunTask = async (taskId: string): Promise<void> => {
    setBusyTaskAction((prev) => ({ ...prev, [taskId]: "run" }));
    onError(null);
    try {
      await api.runTask(taskId);
      onLog("info", `已启动任务 ${taskId.slice(0, 8)} 后台探索`);
      await Promise.all([
        loadOverview({ includeContainers: false, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskAction((prev) => {
        const copy = { ...prev };
        delete copy[taskId];
        return copy;
      });
    }
  };

  const handleSetTaskStatus = async (taskId: string, status: TaskStatus): Promise<void> => {
    setBusyTaskAction((prev) => ({ ...prev, [taskId]: status }));
    onError(null);
    try {
      await api.setTaskStatus(taskId, status);
      onLog("info", `任务 ${taskId.slice(0, 8)} 状态已更新为 ${status}`);
      await Promise.all([
        loadOverview({ includeContainers: false, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskAction((prev) => {
        const copy = { ...prev };
        delete copy[taskId];
        return copy;
      });
    }
  };

  const handleContainerAction = async (
    taskId: string,
    action: "start" | "close",
  ): Promise<void> => {
    setBusyContainerAction((prev) => ({ ...prev, [taskId]: action }));
    onError(null);
    try {
      const result = await api.controlTaskContainer(taskId, action);
      onLog(
        "info",
        action === "start"
          ? result.addresses?.length
            ? `容器已启动: ${result.addresses.join(", ")}`
            : "已发送容器启动请求"
          : result.closed
            ? "远程容器已关闭"
            : "平台已接收关闭请求",
      );
      await loadOverview({ includeContainers: true });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyContainerAction((prev) => {
        const copy = { ...prev };
        delete copy[taskId];
        return copy;
      });
    }
  };

  const handleCopyAddress = async (addr: string): Promise<void> => {
    try {
      await copyTextToClipboard(addr);
      setCopiedAddr(addr);
      window.setTimeout(() => {
        setCopiedAddr((current) => (current === addr ? null : current));
      }, 1500);
    } catch {
      onLog("warn", `地址: ${addr}`);
    }
  };

  const activeProject = overview?.project ?? project;
  const autoReportEnabled = Boolean(activeProject.settings.autoReportEnabled);
  const readyReportCount =
    reportsSummary?.reports.filter(
      (item) => item.report?.status === "ready" && item.report.markdown.trim().length > 0,
    ).length ?? 0;

  const handleToggleAutoReport = async (): Promise<void> => {
    if (togglingAutoReport) return;
    setTogglingAutoReport(true);
    onError(null);
    const nextEnabled = !autoReportEnabled;
    try {
      const updated = await api.updateProject(activeProject.id, {
        settings: { autoReportEnabled: nextEnabled },
      });
      setOverview((prev) => (prev ? { ...prev, project: updated } : prev));
      onLog(
        "info",
        nextEnabled
          ? "已一键开启项目自动报告（任务 finished 释放资源后自动进入 ReportAgent）"
          : "已关闭项目自动报告（仍可在任务面板手动生成）",
      );
      await Promise.all([
        loadOverview({ includeContainers: false, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingAutoReport(false);
    }
  };

  const handleExportReports = async (format: "zip" | "markdown"): Promise<void> => {
    if (exportingReportFormat) return;
    setExportingReportFormat(format);
    onError(null);
    try {
      const { blob, filename } = await api.exportProjectReportsDownload(activeProject.id, format);
      triggerBrowserDownload(blob, filename);
      onLog(
        "info",
        format === "zip"
          ? `已导出所有任务报告打包 ZIP: ${filename}`
          : `已合并导出所有任务报告 Markdown: ${filename}`,
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingReportFormat(null);
    }
  };

  const stats = overview?.stats;
  const tasks = overview?.tasks ?? [];
  const containers = overview?.containers ?? [];
  const openContainers = useMemo(() => {
    const weight = (status: string): number =>
      status === "available" ? 0 : status === "pending" ? 1 : 2;
    return containers
      .filter((item) => isContainerOpened(item.containerStatus))
      .sort((a, b) => weight(a.containerStatus) - weight(b.containerStatus));
  }, [containers]);
  const platform = overview?.platform;

  const projectQueue = useMemo(
    () => (schedulerState?.queue ?? []).filter((item) => item.projectId === project.id),
    [project.id, schedulerState?.queue],
  );
  const projectQueuedItems = useMemo(
    () => projectQueue.filter((item) => item.status === "queued"),
    [projectQueue],
  );
  const projectRestingCount = useMemo(
    () => projectQueuedItems.filter((item) => Boolean(item.resting ?? item.meta?.resting)).length,
    [projectQueuedItems],
  );

  const pendingUnqueuedIds = useMemo(
    () =>
      tasks
        .filter(
          (item) =>
            !item.running &&
            item.task.status === "pending" &&
            item.queueStatus !== "queued" &&
            item.queueStatus !== "dispatched",
        )
        .map((item) => item.task.id),
    [tasks],
  );

  const taskSummaryById = useMemo(
    () => new Map(tasks.map((item) => [item.task.id, item])),
    [tasks],
  );

  const selectedRunnableIds = useMemo(
    () =>
      Array.from(selectedTaskIds).filter((id) => {
        const s = taskSummaryById.get(id);
        if (!s || s.running) return false;
        return (
          (s.task.status === "pending" || s.task.status === "active") &&
          s.queueStatus !== "dispatched"
        );
      }),
    [selectedTaskIds, taskSummaryById],
  );

  const selectedQueuedIds = useMemo(
    () =>
      Array.from(selectedTaskIds).filter((id) => taskSummaryById.get(id)?.queueStatus === "queued"),
    [selectedTaskIds, taskSummaryById],
  );

  const availableCategories = useMemo(
    () => collectTaskCategories(tasks.map((item) => item.task)),
    [tasks],
  );

  const effectiveCategoryFilter =
    categoryFilter === "all" ||
    categoryFilter === UNCATEGORIZED_TASK_CATEGORY ||
    availableCategories.categories.some((c) => c.toLowerCase() === categoryFilter.toLowerCase())
      ? categoryFilter
      : "all";

  const hasActiveTaskFilters =
    statusFilter !== "all" ||
    taskSearchQuery.trim().length > 0 ||
    effectiveCategoryFilter !== "all" ||
    executionFilter !== "all" ||
    queueFilter !== "all";

  const resetTaskFilters = (): void => {
    setStatusFilter("all");
    setTaskSearchQuery("");
    setCategoryFilter("all");
    setExecutionFilter("all");
    setQueueFilter("all");
  };

  const filteredTasks = useMemo(() => {
    const filtered = filterTaskItems(
      tasks,
      (summary) => ({
        task: summary.task,
        running: summary.running,
        requiresRemote: summary.requiresRemote,
        queueStatus: summary.queueStatus,
        extraSearchText: summary.latestProgress?.goal,
      }),
      {
        query: taskSearchQuery,
        status: statusFilter,
        category: effectiveCategoryFilter,
        execution: executionFilter,
        queue: queueFilter,
      },
    );
    return sortTaskItems(
      filtered,
      (summary) => summary.task,
      activeTaskSort,
      "preserve",
      (summary) => summary.lastActivityAt,
    );
  }, [
    activeTaskSort,
    effectiveCategoryFilter,
    executionFilter,
    queueFilter,
    statusFilter,
    taskSearchQuery,
    tasks,
  ]);

  const syncOverviewQueueFields = useCallback((nextState: SchedulerState) => {
    const byTaskId = new Map(nextState.queue.map((item) => [item.taskId, item]));
    setOverview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        tasks: prev.tasks.map((summary) => {
          const q = byTaskId.get(summary.task.id);
          return {
            ...summary,
            queuePosition: q ? q.position : null,
            queueStatus: q ? q.status : null,
            ...(q ? { requiresRemote: q.requiresRemote } : {}),
          };
        }),
      };
    });
  }, []);

  const handleEnqueueTasks = async (taskIds: string[], front = false): Promise<void> => {
    if (taskIds.length === 0) return;
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.enqueueTasks(taskIds, { front });
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      setSelectedTaskIds(new Set());
      onLog(
        "info",
        res.skipped.length > 0
          ? `已将 ${res.added.length} 个任务${front ? "优先插队" : "加入调度队列"}（跳过 ${res.skipped.length} 个不可调度任务）`
          : `已将 ${res.added.length} 个任务${front ? "优先插队" : "加入调度队列"}`,
      );
      await Promise.all([
        loadOverview({ includeContainers: false, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleRemoveQueuedTasks = async (taskIds: string[]): Promise<void> => {
    if (taskIds.length === 0) return;
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.removeQueuedTasks(taskIds);
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      setSelectedTaskIds((prev) => {
        const next = new Set(prev);
        for (const id of taskIds) next.delete(id);
        return next;
      });
      onLog("info", `已从调度队列移出 ${res.removedCount} 个任务`);
      await loadOverview({ includeContainers: false, silent: true });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleToggleAutoSchedule = async (): Promise<void> => {
    if (!schedulerState) return;
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.updateSchedulerConfig({
        autoScheduleEnabled: !schedulerState.enabled,
      });
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      onLog(
        "info",
        res.state.enabled ? "已开启自动调度队列" : "已暂停自动调度队列（队列顺序保留）",
      );
      await Promise.all([
        loadOverview({ includeContainers: false, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleClearProjectQueue = async (): Promise<void> => {
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.clearQueue(project.id);
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      onLog("info", `已清空本项目 ${res.removedCount} 个排队任务`);
      await loadOverview({ includeContainers: false, silent: true });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleWakeRestingTasks = async (): Promise<void> => {
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.wakeRestingQueue(project.id);
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      onLog("info", `已唤醒 ${res.wokenCount} 个 Resting 小黑屋任务（按解题进度优先重排）`);
      await loadOverview({ includeContainers: false, silent: true });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleStopAllAndPause = async (): Promise<void> => {
    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.stopAllProjectTasks(project.id);
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
      onLog("info", `已停止 ${res.stoppedCount} 个运行中任务，并暂停自动调度（排队顺序已保留）`);
      await Promise.all([
        loadOverview({ includeContainers: true, silent: true }),
        onTaskStateChanged(),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleMoveQueueItem = async (
    taskId: string,
    direction: "up" | "down" | "top",
  ): Promise<void> => {
    const dispatchedIds = projectQueue
      .filter((item) => item.status === "dispatched")
      .map((item) => item.taskId);
    const queuedIds = projectQueuedItems.map((item) => item.taskId);
    const idx = queuedIds.indexOf(taskId);
    if (idx === -1) return;

    const reorderedQueued = [...queuedIds];
    if (direction === "top") {
      if (idx === 0) return;
      reorderedQueued.splice(idx, 1);
      reorderedQueued.unshift(taskId);
    } else if (direction === "up") {
      if (idx === 0) return;
      const prev = reorderedQueued[idx - 1]!;
      reorderedQueued[idx - 1] = taskId;
      reorderedQueued[idx] = prev;
    } else {
      if (idx >= reorderedQueued.length - 1) return;
      const next = reorderedQueued[idx + 1]!;
      reorderedQueued[idx + 1] = taskId;
      reorderedQueued[idx] = next;
    }

    setSchedulerBusy(true);
    onError(null);
    try {
      const res = await api.reorderQueue([...dispatchedIds, ...reorderedQueued], project.id);
      setSchedulerState(res.state);
      syncOverviewQueueFields(res.state);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  };

  const handleToggleTaskRemote = async (summary: ProjectTaskSummary): Promise<void> => {
    const taskId = summary.task.id;
    const nextRequiresRemote = !(summary.requiresRemote ?? false);
    setBusyTaskAction((prev) => ({ ...prev, [taskId]: "meta" }));
    onError(null);
    try {
      await api.updateTaskMeta(taskId, { requiresContainer: nextRequiresRemote });
      await loadOverview({ includeContainers: false, silent: true });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskAction((prev) => {
        const copy = { ...prev };
        delete copy[taskId];
        return copy;
      });
    }
  };

  const toggleTaskSelection = (taskId: string): void => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const selectFilteredTasks = (mode: "runnable" | "pending" | "none"): void => {
    if (mode === "none") {
      setSelectedTaskIds(new Set());
      return;
    }
    const next = new Set<string>();
    for (const item of filteredTasks) {
      if (item.running || item.queueStatus === "dispatched") continue;
      if (mode === "pending" && item.task.status === "pending") {
        next.add(item.task.id);
      } else if (
        mode === "runnable" &&
        (item.task.status === "pending" ||
          item.task.status === "active" ||
          item.queueStatus === "queued")
      ) {
        next.add(item.task.id);
      }
    }
    setSelectedTaskIds(next);
  };

  const filteredActivity = useMemo(() => {
    const items = overview?.recentActivity ?? [];
    if (activityFilter === "all") return items;
    if (activityFilter === "logs_progress") {
      return items.filter((item) => item.kind === "log" || item.kind === "progress");
    }
    if (activityFilter === "discovery") {
      return items.filter((item) => item.kind === "fact" || item.kind === "possibility");
    }
    return items.filter((item) => item.kind === "goal" || item.kind === "ref");
  }, [activityFilter, overview?.recentActivity]);

  const projectTokenUsage = stats?.tokenUsage ?? EMPTY_TOKEN_SUMMARY;
  const projectTaskTokenRows = useMemo<TaskTokenRow[]>(
    () =>
      tasks.map((item) => ({
        taskId: item.task.id,
        taskTitle: item.task.title,
        status: item.task.status,
        tokenUsage: item.tokenUsage ?? EMPTY_TOKEN_SUMMARY,
      })),
    [tasks],
  );

  const statusTabs: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: "all", label: "全部", count: tasks.length },
    { key: "running", label: "运行", count: stats?.runningCount ?? 0 },
    { key: "pending", label: "pending", count: stats?.byStatus.pending ?? 0 },
    { key: "active", label: "active", count: stats?.byStatus.active ?? 0 },
    { key: "stopped", label: "stopped", count: stats?.byStatus.stopped ?? 0 },
    {
      key: "finished",
      label: "已完成",
      count: (stats?.byStatus.finished ?? 0) + (stats?.byStatus.completed ?? 0),
    },
  ];

  const showContainersTab = Boolean(platform?.supportsContainer || openContainers.length > 0);
  const currentTab: ProjectTab =
    activeTab === "containers" && !showContainersTab ? "tasks" : activeTab;

  const projectTabs: Array<{
    key: ProjectTab;
    label: string;
    badge?: string | number;
    tone?: "ok" | "accent" | "warn" | "muted";
    pulseDot?: boolean;
  }> = [
    {
      key: "tasks",
      label: "任务",
      badge:
        (stats?.runningCount ?? 0) > 0
          ? `${stats?.runningCount} 运行 / ${tasks.length}`
          : tasks.length,
      tone: (stats?.runningCount ?? 0) > 0 ? "ok" : "muted",
      pulseDot: (stats?.runningCount ?? 0) > 0,
    },
    {
      key: "scheduler",
      label: "自动调度",
      badge: projectQueuedItems.length,
      tone: schedulerState ? (schedulerState.enabled ? "ok" : "warn") : "muted",
    },
    ...(showContainersTab
      ? [
          {
            key: "containers" as const,
            label: "远程容器",
            badge: openContainers.length,
            tone: (openContainers.length > 0 ? "ok" : "muted") as "ok" | "muted",
          },
        ]
      : []),
    {
      key: "tokens",
      label: "Token 统计",
      badge:
        projectTokenUsage.total.totalTokens > 0
          ? formatTokensCompact(projectTokenUsage.total.totalTokens)
          : undefined,
      tone: projectTokenUsage.total.totalTokens > 0 ? "accent" : "muted",
    },
    {
      key: "metrics",
      label: "评测指标",
      tone: "muted",
    },
    {
      key: "activity",
      label: "项目动态",
      badge: overview?.recentActivity.length ?? 0,
      tone: "muted",
    },
  ];

  const goalTotal = stats?.totalGoals ?? 0;
  const goalDone = stats?.satisfiedGoals ?? 0;
  const goalPct = goalTotal > 0 ? Math.round((goalDone / goalTotal) * 100) : 0;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2.5 sm:p-4 lg:p-5">
      <div className="mx-auto flex max-w-7xl flex-col gap-2.5 sm:gap-3.5">
        {/* Top Project Summary Header */}
        <section className="suisei-card rounded-xl border border-[var(--color-border)] p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-base font-semibold tracking-tight text-[var(--color-text)]">
                  {project.title}
                </h1>
                {platform && (
                  <span className="rounded-md border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/12 px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--color-accent)]">
                    {platform.label}
                  </span>
                )}
                {project.settings.scope && (
                  <span className="max-w-xs truncate rounded border border-[var(--color-border)]/80 bg-[var(--color-bg)]/60 px-2 py-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                    {project.settings.scope}
                  </span>
                )}
              </div>
              {project.description && (
                <p className="truncate text-xs text-[var(--color-muted)]">{project.description}</p>
              )}
            </div>

            <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0">
              <Button size="sm" variant="primary" onClick={onCreateTask}>
                <IconPlus size={12} />
                <span>任务</span>
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={
                  schedulerBusy || (runningTasks.length === 0 && schedulerState?.enabled === false)
                }
                onClick={() => void handleStopAllAndPause()}
                title="一键停止当前项目所有运行中任务，并暂停自动调度（保留排队顺序）"
              >
                <IconStop size={12} />
                <span className="sm:hidden">停/暂停</span>
                <span className="hidden sm:inline">停止任务并暂停调度</span>
              </Button>
              {project.settings.platform?.kind && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={syncingProject}
                  onClick={() =>
                    void onSyncProject(project).then(() =>
                      loadOverview({ includeContainers: true }),
                    )
                  }
                >
                  <IconRefresh size={12} className={syncingProject ? "animate-spin" : ""} />
                  <span>{syncingProject ? "同步中…" : "同步"}</span>
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={refreshingContainers}
                onClick={() => void loadOverview({ includeContainers: true })}
              >
                <IconRefresh size={12} className={refreshingContainers ? "animate-spin" : ""} />
                <span className="hidden sm:inline">
                  {refreshingContainers ? "刷新中…" : "刷新"}
                </span>
              </Button>

              <button
                type="button"
                onClick={() => setMobileMoreOpen((open) => !open)}
                className={`ml-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[11px] transition-colors sm:hidden ${
                  mobileMoreOpen
                    ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "border-[var(--color-border)] bg-[var(--color-bg)]/70 text-[var(--color-text)]"
                }`}
                aria-expanded={mobileMoreOpen}
              >
                <span>更多</span>
                <IconChevronDown
                  size={10}
                  className={`transition-transform ${mobileMoreOpen ? "rotate-180" : ""}`}
                />
              </button>

              <div
                className={`${
                  mobileMoreOpen ? "flex w-full pt-1 sm:w-auto sm:pt-0" : "hidden sm:contents"
                } flex-wrap items-center gap-1.5`}
              >
                <Button
                  size="sm"
                  variant={autoReportEnabled ? "primary" : "secondary"}
                  disabled={togglingAutoReport}
                  onClick={() => void handleToggleAutoReport()}
                  title="一键切换项目级默认设置：任务 finished 释放资源后是否自动召唤 ReportAgent 生成报告"
                >
                  <IconCheck size={12} />
                  <span>
                    {togglingAutoReport
                      ? "切换中…"
                      : autoReportEnabled
                        ? "自动报告: 开"
                        : "自动报告: 关"}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={readyReportCount === 0 || exportingReportFormat !== null}
                  onClick={() => void handleExportReports("zip")}
                  title={
                    readyReportCount > 0
                      ? `将已生成的 ${readyReportCount} 份任务报告打包导出为 .zip`
                      : "当前项目暂无可导出的已完成报告"
                  }
                >
                  <IconDownload size={12} />
                  <span>
                    {exportingReportFormat === "zip"
                      ? "打包中…"
                      : `报告 ZIP${readyReportCount > 0 ? ` (${readyReportCount})` : ""}`}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={readyReportCount === 0 || exportingReportFormat !== null}
                  onClick={() => void handleExportReports("markdown")}
                  title={
                    readyReportCount > 0
                      ? `将已生成的 ${readyReportCount} 份任务报告合并导出为单个 .md`
                      : "当前项目暂无可导出的已完成报告"
                  }
                >
                  <IconDownload size={12} />
                  <span>{exportingReportFormat === "markdown" ? "合并中…" : "合并报告 MD"}</span>
                </Button>
                {onExportProject && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onExportProject(overview?.project ?? project)}
                    title="导出该项目数据为 .suisei.json.gz / .suisei.json"
                  >
                    <IconDownload size={12} />
                    <span>导出项目</span>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onOpenProjectSettings(overview?.project ?? project)}
                >
                  <IconSettings size={12} />
                  <span>设置</span>
                </Button>
              </div>
            </div>
          </div>

          {/* KPI Stat Cards */}
          <div className="mt-3.5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
            <button
              type="button"
              onClick={() => setActiveTab("tasks")}
              className="suisei-subcard cursor-pointer rounded-lg border border-[var(--color-border)] px-3 py-2.5 text-left transition-all hover:border-[var(--color-accent)]/45"
              title="查看任务与运行状态"
            >
              <div className="flex items-center justify-between text-[10px] text-[var(--color-muted)]">
                <span>运行中</span>
                {(stats?.runningCount ?? 0) > 0 && (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                )}
              </div>
              <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
                <span className="text-lg font-semibold text-[var(--color-ok)]">
                  {stats?.runningCount ?? 0}
                </span>
                <span className="text-[10px] text-[var(--color-muted)]">
                  上限 {stats?.concurrency.global ?? 0}
                </span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("tasks")}
              className="suisei-subcard cursor-pointer rounded-lg border border-[var(--color-border)] px-3 py-2.5 text-left transition-all hover:border-[var(--color-accent)]/45"
              title="查看全部任务"
            >
              <div className="text-[10px] text-[var(--color-muted)]">任务</div>
              <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
                <span className="text-lg font-semibold text-[var(--color-text)]">
                  {stats?.totalTasks ?? 0}
                </span>
                <span className="text-[10px] text-[var(--color-muted)]">
                  待 {stats?.byStatus.pending ?? 0} · 活 {stats?.byStatus.active ?? 0}
                </span>
              </div>
            </button>

            <div className="suisei-subcard rounded-lg border border-[var(--color-border)] px-3 py-2.5">
              <div className="flex items-center justify-between text-[10px] text-[var(--color-muted)]">
                <span>Goal 达成</span>
                {goalTotal > 0 && <span className="font-mono tabular-nums">{goalPct}%</span>}
              </div>
              <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
                <span className="text-lg font-semibold text-[var(--color-accent)]">
                  {goalDone}/{goalTotal}
                </span>
                <span className="text-[10px] text-[var(--color-muted)]">
                  已完成 {(stats?.byStatus.finished ?? 0) + (stats?.byStatus.completed ?? 0)}
                </span>
              </div>
              {goalTotal > 0 && (
                <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--color-panel-2)]">
                  <div
                    className="h-full rounded-full bg-[var(--color-accent)] transition-all"
                    style={{ width: `${goalPct}%` }}
                  />
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={!showContainersTab}
              onClick={() => showContainersTab && setActiveTab("containers")}
              className={`suisei-subcard rounded-lg border border-[var(--color-border)] px-3 py-2.5 text-left transition-all ${
                showContainersTab ? "cursor-pointer hover:border-[var(--color-accent)]/45" : ""
              }`}
              title={showContainersTab ? "查看已开远程容器" : undefined}
            >
              <div className="text-[10px] text-[var(--color-muted)]">已开容器</div>
              <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
                <span className="text-lg font-semibold text-[var(--color-text)]">
                  {stats?.activeContainers ?? 0}/{containers.length}
                </span>
                <span className="text-[10px] text-[var(--color-muted)]">
                  资产 {stats?.aliveAssets ?? 0}/{stats?.totalAssets ?? 0}
                </span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("tokens")}
              className={`suisei-subcard col-span-2 cursor-pointer rounded-lg border px-3 py-2.5 text-left transition-all sm:col-span-1 ${
                currentTab === "tokens"
                  ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/10"
                  : "border-[var(--color-border)] hover:border-[var(--color-accent)]/45"
              }`}
              title={`${buildTokenTooltip(projectTokenUsage)}\n点击查看按模型明细`}
            >
              <div className="text-[10px] text-[var(--color-muted)]">Token 消耗</div>
              <div className="mt-1 flex items-baseline justify-between gap-2 font-mono tabular-nums">
                <span className="text-lg font-semibold text-[var(--color-text)]">
                  {formatTokensCompact(projectTokenUsage.total.totalTokens)}
                </span>
                {projectTokenUsage.total.totalTokens > 0 && (
                  <span className="truncate text-[10px] text-[var(--color-muted)]">
                    I {formatTokensCompact(projectTokenUsage.total.input)} · O{" "}
                    {formatTokensCompact(projectTokenUsage.total.output)} · C{" "}
                    {formatTokensCompact(projectTokenUsage.total.cached)}
                  </span>
                )}
              </div>
            </button>
          </div>
        </section>

        {/* Functional Tabs */}
        <nav
          aria-label="项目功能视图"
          className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-1.5"
        >
          {projectTabs.map((tab) => {
            const isActive = currentTab === tab.key;
            const badgeClass =
              tab.tone === "ok"
                ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                : tab.tone === "warn"
                  ? "bg-[var(--color-warn)]/15 text-[var(--color-warn)]"
                  : tab.tone === "accent"
                    ? "bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                    : "bg-[var(--color-panel-2)] text-[var(--color-muted)]";
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab.key)}
                className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                  isActive
                    ? "bg-[var(--color-accent)]/15 text-[var(--color-accent)] shadow-xs ring-1 ring-[var(--color-accent)]/40"
                    : "text-[var(--color-muted)] hover:bg-[var(--color-panel-2)]/65 hover:text-[var(--color-text)]"
                }`}
              >
                {tab.pulseDot && (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                )}
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] tabular-nums ${badgeClass}`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {loading && !overview ? (
          <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-6 text-center text-xs text-[var(--color-muted)]">
            加载项目状态中…
          </div>
        ) : (
          <>
            {currentTab === "tasks" && (
              <div className="flex flex-col gap-3.5">
                {/* Running Tasks Panel (only rendered when active) */}
                {runningTasks.length > 0 && (
                  <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                        <SectionTitle>正在运行 ({runningTasks.length})</SectionTitle>
                      </div>
                      <span className="font-mono text-[10px] text-[var(--color-muted)]">
                        {overview ? formatShortTime(overview.fetchedAt) : ""}
                      </span>
                    </div>

                    <div className="mt-2.5 grid grid-cols-1 gap-2 lg:grid-cols-2">
                      {runningTasks.map((summary) => {
                        const info = summary.runInfo;
                        const busy = busyTaskAction[summary.task.id];
                        return (
                          <div
                            key={summary.task.id}
                            className="rounded-lg border border-[var(--color-ok)]/40 bg-[var(--color-bg)]/70 p-2.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => onSelectTask(summary.task.id)}
                                  className="cursor-pointer truncate text-left text-xs font-semibold text-[var(--color-text)] hover:text-[var(--color-accent)]"
                                >
                                  {summary.task.title}
                                </button>
                                <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)]">
                                  {info
                                    ? `S${info.subagentsDispatched ?? 0}/${info.maxSubagents ?? info.maxRounds}`
                                    : "运行中"}
                                  {info ? ` · ${PHASE_LABELS[info.phase]}` : ""}
                                  {info?.startedAt
                                    ? ` · ${formatDuration(info.startedAt, nowMs)}`
                                    : ""}
                                </span>
                              </div>

                              <Button
                                size="xs"
                                variant="danger"
                                disabled={Boolean(busy)}
                                onClick={() => void handleSetTaskStatus(summary.task.id, "stopped")}
                              >
                                {busy === "stopped" ? "…" : "停止"}
                              </Button>
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-muted)]">
                              <div className="flex items-center gap-2.5">
                                <span>
                                  Goal {summary.goalSatisfied}/{summary.goalTotal}
                                </span>
                                <span>Fact {summary.factCount}</span>
                                {(summary.tokenUsage?.total.totalTokens ?? 0) > 0 && (
                                  <TokenSummaryInline summary={summary.tokenUsage} />
                                )}
                              </div>
                              {(info?.lastMessage || summary.latestProgress) && (
                                <span className="max-w-xs truncate text-[var(--color-ok)]">
                                  {info?.lastMessage || summary.latestProgress?.goal}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* Task List & Status Controls */}
                <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SectionTitle>
                      任务 (
                      {hasActiveTaskFilters
                        ? `${filteredTasks.length}/${tasks.length}`
                        : filteredTasks.length}
                      )
                    </SectionTitle>
                    <div className="flex flex-wrap items-center gap-1">
                      {statusTabs.map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setStatusFilter(tab.key)}
                          className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                            statusFilter === tab.key
                              ? "border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                              : "border border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                          }`}
                        >
                          {tab.label}
                          {tab.count > 0 ? ` ${tab.count}` : ""}
                        </button>
                      ))}
                    </div>
                  </div>

                  {tasks.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <div className="relative min-w-[180px] flex-1">
                        <IconSearch
                          size={12}
                          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--color-muted)]"
                        />
                        <input
                          type="text"
                          value={taskSearchQuery}
                          onChange={(e) => setTaskSearchQuery(e.target.value)}
                          placeholder="过滤任务（标题 / ID / 分类 / 难度 / 进度）…"
                          aria-label="过滤项目任务"
                          className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] py-1 pr-7 pl-7 text-xs text-[var(--color-text)] placeholder:text-[var(--color-muted)]/70 focus:border-[var(--color-accent)] focus:outline-none"
                        />
                        {taskSearchQuery && (
                          <button
                            type="button"
                            aria-label="清空任务关键词"
                            onClick={() => setTaskSearchQuery("")}
                            className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[var(--color-muted)] hover:text-[var(--color-text)]"
                          >
                            <IconClose size={11} />
                          </button>
                        )}
                      </div>

                      {availableCategories.categories.length > 0 && (
                        <select
                          aria-label="按分类过滤任务"
                          value={effectiveCategoryFilter}
                          onChange={(e) => setCategoryFilter(e.target.value)}
                          className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                        >
                          <option value="all">全部分类</option>
                          {availableCategories.categories.map((cat) => (
                            <option key={cat} value={cat}>
                              {cat}
                            </option>
                          ))}
                          {availableCategories.hasUncategorized && (
                            <option value={UNCATEGORIZED_TASK_CATEGORY}>未分类</option>
                          )}
                        </select>
                      )}

                      <select
                        aria-label="按运行环境过滤任务"
                        value={executionFilter}
                        onChange={(e) => setExecutionFilter(e.target.value as TaskExecutionFilter)}
                        className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                      >
                        <option value="all">全部环境</option>
                        <option value="remote">仅远程容器</option>
                        <option value="local">仅本地</option>
                      </select>

                      <select
                        aria-label="按调度队列状态过滤任务"
                        value={queueFilter}
                        onChange={(e) => setQueueFilter(e.target.value as TaskQueueFilter)}
                        className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-[11px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none"
                      >
                        <option value="all">全部队列</option>
                        <option value="unqueued">未入队</option>
                        <option value="queued">队列中</option>
                      </select>

                      <div className="inline-flex items-center overflow-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]">
                        <select
                          aria-label="项目任务排序字段"
                          value={activeTaskSort.field}
                          onChange={(e) =>
                            updateTaskSort(
                              selectTaskSortField(activeTaskSort, e.target.value as TaskSortField),
                            )
                          }
                          className="bg-transparent px-2 py-1 text-[11px] text-[var(--color-text)] focus:outline-none"
                        >
                          <option value="default">默认排序</option>
                          <option value="lastActive">按最后活跃</option>
                          <option value="title">按名称</option>
                          <option value="difficulty">按难度</option>
                          <option value="score">按分值</option>
                        </select>
                        <button
                          type="button"
                          aria-label="切换项目任务排序方向"
                          title={
                            activeTaskSort.direction === "asc"
                              ? "当前正序（点击切换倒序）"
                              : "当前倒序（点击切换正序）"
                          }
                          onClick={() =>
                            updateTaskSort({
                              ...activeTaskSort,
                              direction:
                                activeTaskSort.direction === "asc"
                                  ? ("desc" as TaskSortDirection)
                                  : ("asc" as TaskSortDirection),
                            })
                          }
                          className="inline-flex cursor-pointer items-center gap-1 border-l border-[var(--color-border)] px-2 py-1 font-mono text-[10px] text-[var(--color-text)] transition-colors hover:bg-[var(--color-panel-2)]"
                        >
                          {activeTaskSort.direction === "asc" ? (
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

                      {hasActiveTaskFilters && (
                        <Button size="xs" variant="ghost" onClick={resetTaskFilters}>
                          重置过滤
                        </Button>
                      )}
                    </div>
                  )}

                  {filteredTasks.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/40 px-2 py-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => selectFilteredTasks("runnable")}
                        >
                          全选可调度
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => selectFilteredTasks("pending")}
                        >
                          全选 pending
                        </Button>
                        {selectedTaskIds.size > 0 && (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => selectFilteredTasks("none")}
                          >
                            清空 ({selectedTaskIds.size})
                          </Button>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1">
                        {selectedRunnableIds.length > 0 && (
                          <>
                            <Button
                              size="xs"
                              variant="primary"
                              disabled={schedulerBusy}
                              onClick={() => void handleEnqueueTasks(selectedRunnableIds)}
                            >
                              入队 ({selectedRunnableIds.length})
                            </Button>
                            <Button
                              size="xs"
                              variant="secondary"
                              disabled={schedulerBusy}
                              onClick={() => void handleEnqueueTasks(selectedRunnableIds, true)}
                            >
                              插队
                            </Button>
                          </>
                        )}
                        {selectedQueuedIds.length > 0 && (
                          <Button
                            size="xs"
                            variant="danger"
                            disabled={schedulerBusy}
                            onClick={() => void handleRemoveQueuedTasks(selectedQueuedIds)}
                          >
                            移出 ({selectedQueuedIds.length})
                          </Button>
                        )}
                        {pendingUnqueuedIds.length > 0 && (
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={schedulerBusy}
                            onClick={() => void handleEnqueueTasks(pendingUnqueuedIds)}
                          >
                            全部 pending 入队 ({pendingUnqueuedIds.length})
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {filteredTasks.length === 0 ? (
                    <div className="mt-3 flex items-center gap-2 text-xs text-[var(--color-muted)]">
                      <span>
                        {tasks.length > 0 && hasActiveTaskFilters
                          ? "没有符合过滤条件的任务。"
                          : "暂无任务。"}
                      </span>
                      {tasks.length > 0 && hasActiveTaskFilters && (
                        <Button size="xs" variant="ghost" onClick={resetTaskFilters}>
                          重置过滤
                        </Button>
                      )}
                    </div>
                  ) : (
                    <ul className="mt-2.5 space-y-1.5">
                      {filteredTasks.map((summary) => renderTaskRow(summary))}
                    </ul>
                  )}
                </section>
              </div>
            )}

            {currentTab === "scheduler" && (
              <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
                {!schedulerState ? (
                  <p className="text-xs text-[var(--color-muted)]">调度器状态加载中…</p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
                        <SectionTitle>调度队列 ({projectQueuedItems.length})</SectionTitle>
                        <button
                          type="button"
                          disabled={schedulerBusy}
                          onClick={() => void handleToggleAutoSchedule()}
                          className={`cursor-pointer rounded border px-1.5 py-0.5 transition-colors disabled:opacity-50 ${
                            schedulerState.enabled
                              ? "border-[var(--color-ok)]/50 bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                              : "border-[var(--color-warn)]/50 bg-[var(--color-warn)]/15 text-[var(--color-warn)]"
                          }`}
                        >
                          {schedulerState.enabled ? "自动调度中 · 点击暂停" : "已暂停 · 点击开启"}
                        </button>
                        <span className="text-[var(--color-muted)]">
                          总 {schedulerState.running.total}/{schedulerState.limits.total} · 远程{" "}
                          {schedulerState.running.remote}/
                          {Math.min(
                            schedulerState.limits.remote,
                            schedulerState.limits.platformMaxContainers,
                          )}{" "}
                          · 本地 {schedulerState.running.local}/{schedulerState.limits.local}
                        </span>
                        <span className="text-[var(--color-muted)]">
                          ({POLICY_LABELS[schedulerState.policy] ?? schedulerState.policy})
                        </span>
                        {schedulerState.pausedReason === "remote_capacity" && (
                          <span className="shrink-0 rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/12 px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-warn)]">
                            等待远程容器槽位…
                          </span>
                        )}
                        {schedulerState.pausedReason === "remote_prepare" && (
                          <span className="shrink-0 rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/12 px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-warn)]">
                            远程容器冷却重试中…
                          </span>
                        )}
                        {schedulerState.pausedReason === "llm_quota" && (
                          <span className="shrink-0 rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/12 px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-warn)]">
                            LLM 配额冷却中…
                          </span>
                        )}
                        {(schedulerState.preparingTaskIds?.length ?? 0) > 0 && (
                          <span className="shrink-0 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-muted)]">
                            准备容器 {schedulerState.preparingTaskIds!.length}
                          </span>
                        )}
                        {(schedulerState.closingRemoteTaskIds?.length ?? 0) > 0 && (
                          <span className="shrink-0 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-muted)]">
                            回收容器 {schedulerState.closingRemoteTaskIds!.length}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {(runningTasks.length > 0 || schedulerState.enabled) && (
                          <Button
                            size="xs"
                            variant="danger"
                            disabled={schedulerBusy}
                            onClick={() => void handleStopAllAndPause()}
                          >
                            <IconStop size={10} />
                            <span>停止运行并暂停调度</span>
                          </Button>
                        )}
                        {pendingUnqueuedIds.length > 0 && (
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={schedulerBusy}
                            onClick={() => void handleEnqueueTasks(pendingUnqueuedIds)}
                          >
                            全部 pending 入队 ({pendingUnqueuedIds.length})
                          </Button>
                        )}
                        {projectRestingCount > 0 && (
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={schedulerBusy}
                            onClick={() => void handleWakeRestingTasks()}
                          >
                            唤醒小黑屋 ({projectRestingCount})
                          </Button>
                        )}
                        {projectQueuedItems.length > 0 && (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={schedulerBusy}
                            onClick={() => void handleClearProjectQueue()}
                          >
                            清空
                          </Button>
                        )}
                        {onOpenSchedulerSettings && (
                          <Button size="xs" variant="ghost" onClick={onOpenSchedulerSettings}>
                            并发配置
                          </Button>
                        )}
                      </div>
                    </div>

                    {projectQueue.length === 0 ? (
                      <p className="mt-3 text-xs text-[var(--color-muted)]">
                        当前项目暂无排队任务。可在「任务」标签页勾选并入队任务，或一键入队所有
                        pending 任务。
                      </p>
                    ) : (
                      <ul className="mt-2.5 max-h-[520px] space-y-1 overflow-y-auto pr-1">
                        {projectQueue.map((entry) => {
                          const queuedIdx = projectQueuedItems.findIndex(
                            (item) => item.taskId === entry.taskId,
                          );
                          const isDispatched = entry.status === "dispatched";
                          return (
                            <li
                              key={entry.taskId}
                              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/50 px-2.5 py-1.5 text-xs"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <span className="font-mono text-[10px] text-[var(--color-muted)]">
                                  #{entry.position + 1}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => onSelectTask(entry.taskId)}
                                  className="cursor-pointer truncate text-left font-medium text-[var(--color-text)] hover:text-[var(--color-accent)]"
                                >
                                  {entry.taskTitle}
                                </button>
                                <span
                                  className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9px] ${
                                    isDispatched
                                      ? "bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                                      : entry.resting ?? entry.meta?.resting
                                        ? "bg-[var(--color-warn)]/15 text-[var(--color-warn)]"
                                        : entry.meta?.restingWakePriority
                                          ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                                          : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
                                  }`}
                                >
                                  {isDispatched
                                    ? "执行中"
                                    : entry.resting ?? entry.meta?.resting
                                      ? "Resting 小黑屋"
                                      : entry.meta?.restingWakePriority
                                        ? "唤醒按进度重排"
                                        : "排队"}
                                </span>
                                {entry.requiresRemote && (
                                  <span className="shrink-0 rounded border border-[var(--color-accent)]/40 px-1 py-0.5 font-mono text-[9px] text-[var(--color-accent)]">
                                    远程
                                  </span>
                                )}
                              </div>

                              {!isDispatched && (
                                <div className="flex shrink-0 items-center gap-0.5">
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={schedulerBusy || queuedIdx <= 0}
                                    onClick={() => void handleMoveQueueItem(entry.taskId, "up")}
                                    title="上移"
                                  >
                                    <IconArrowUp size={11} />
                                  </Button>
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={
                                      schedulerBusy ||
                                      queuedIdx === -1 ||
                                      queuedIdx >= projectQueuedItems.length - 1
                                    }
                                    onClick={() => void handleMoveQueueItem(entry.taskId, "down")}
                                    title="下移"
                                  >
                                    <IconArrowDown size={11} />
                                  </Button>
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={schedulerBusy}
                                    onClick={() => void handleRemoveQueuedTasks([entry.taskId])}
                                    title="移出队列"
                                  >
                                    <IconClose size={11} />
                                  </Button>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </>
                )}
              </section>
            )}

            {currentTab === "containers" && showContainersTab && (
              <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <SectionTitle>已开远程容器 ({openContainers.length})</SectionTitle>
                    {platform && !platform.configured && (
                      <span className="font-mono text-[10px] text-[var(--color-warn)]">
                        未配置平台凭证
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {platform && !platform.configured && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => onOpenProjectSettings(overview?.project ?? project)}
                      >
                        配置凭证
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={refreshingContainers}
                      onClick={() => void loadOverview({ includeContainers: true })}
                    >
                      {refreshingContainers ? "查询中…" : "↻ 刷新"}
                    </Button>
                  </div>
                </div>

                {overview?.containerNotice && (
                  <div className="mt-2.5 rounded-md border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-3 py-2 font-mono text-[11px] text-[var(--color-warn)]">
                    {overview.containerNotice}
                  </div>
                )}

                {openContainers.length === 0 ? (
                  <p className="mt-3 text-xs text-[var(--color-muted)]">
                    当前暂无已开启的远程容器。
                  </p>
                ) : (
                  <div className="mt-2.5 divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/50">
                    {openContainers.map((item) => {
                      const busy = busyContainerAction[item.taskId];
                      return (
                        <div
                          key={item.taskId}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onSelectTask(item.taskId)}
                              className="cursor-pointer font-medium text-[var(--color-text)] hover:text-[var(--color-accent)]"
                            >
                              {item.taskTitle}
                            </button>
                            <ContainerStatusBadge status={item.containerStatus} />
                            {item.addresses.map((addr) => (
                              <button
                                key={addr}
                                type="button"
                                title="点击复制入口地址"
                                onClick={() => void handleCopyAddress(addr)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 px-2 py-0.5 font-mono text-[10px] text-[var(--color-ok)] transition-colors hover:bg-[var(--color-ok)]/20"
                              >
                                <span>{addr}</span>
                                {copiedAddr === addr ? (
                                  <IconCheck size={10} />
                                ) : (
                                  <IconCopy size={10} />
                                )}
                              </button>
                            ))}
                            {item.error && (
                              <span className="font-mono text-[10px] text-[var(--color-danger)]">
                                {item.error}
                              </span>
                            )}
                          </div>

                          {platform?.configured && (
                            <div className="flex shrink-0 items-center gap-1">
                              {item.containerStatus !== "available" && (
                                <Button
                                  size="xs"
                                  variant="primary"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleContainerAction(item.taskId, "start")}
                                >
                                  {busy === "start" ? "…" : "启动"}
                                </Button>
                              )}
                              <Button
                                size="xs"
                                variant="danger"
                                disabled={Boolean(busy)}
                                onClick={() => void handleContainerAction(item.taskId, "close")}
                              >
                                {busy === "close" ? "…" : "关闭"}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            {currentTab === "tokens" && (
              <TokenUsageCard
                title="Token 明细（按模型 I / O / Cached）"
                summary={projectTokenUsage}
                taskRows={projectTaskTokenRows}
                onSelectTask={onSelectTask}
              />
            )}

            {currentTab === "activity" && (
              <section className="rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SectionTitle>动态 ({filteredActivity.length})</SectionTitle>
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        { key: "all", label: "全部" },
                        { key: "logs_progress", label: "进度" },
                        { key: "discovery", label: "发现" },
                        { key: "goals_refs", label: "目标" },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setActivityFilter(tab.key)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                          activityFilter === tab.key
                            ? "border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                            : "border border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                {filteredActivity.length === 0 ? (
                  <p className="mt-3 text-xs text-[var(--color-muted)]">暂无活动记录。</p>
                ) : (
                  <ul className="mt-2.5 max-h-[600px] space-y-1.5 overflow-y-auto pr-1">
                    {filteredActivity.map((item) => {
                      const meta = ACTIVITY_KIND_META[item.kind];
                      const textColor =
                        item.level === "error"
                          ? "var(--color-danger)"
                          : item.level === "warn"
                            ? "var(--color-warn)"
                            : meta.color;
                      return (
                        <li
                          key={item.id}
                          title={item.detail ?? item.summary}
                          className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/50 px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className="shrink-0 rounded px-1 py-0.5 font-mono text-[9px]"
                                style={{
                                  color: textColor,
                                  border: `1px solid color-mix(in srgb, ${textColor} 40%, transparent)`,
                                }}
                              >
                                {meta.badge}
                              </span>
                              {item.taskId && item.taskTitle && (
                                <button
                                  type="button"
                                  onClick={() => onSelectTask(item.taskId!)}
                                  className="cursor-pointer truncate font-mono text-[10px] text-[var(--color-accent)] hover:underline"
                                >
                                  {item.taskTitle}
                                </button>
                              )}
                            </div>
                            <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)]">
                              {formatShortTime(item.at)}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate text-[11px] text-[var(--color-text)]">
                            {item.summary}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {activeTab === "metrics" && (
              <Suspense
                fallback={
                  <div className="p-4 text-xs text-[var(--color-muted)]">正在加载统计分析…</div>
                }
              >
                <ProjectMetricsPanel
                  projectId={project.id}
                  onSelectTask={onSelectTask}
                  onError={onError}
                />
              </Suspense>
            )}
          </>
        )}
      </div>
    </div>
  );

  function renderTaskRow(summary: ProjectTaskSummary): React.ReactElement {
    const task = summary.task;
    const busy = busyTaskAction[task.id];
    const isRunning = summary.running || task.status === "running";
    const isTerminal = task.status === "completed" || task.status === "finished";
    const canRun = !isRunning && (task.status === "pending" || task.status === "active" || isTerminal);
    const canSelectForQueue =
      !isRunning &&
      !isTerminal &&
      summary.queueStatus !== "dispatched" &&
      (task.status === "pending" || task.status === "active" || summary.queueStatus === "queued");
    const isChecked = selectedTaskIds.has(task.id);
    const hasMetaLine =
      summary.goalTotal > 0 ||
      summary.factCount > 0 ||
      summary.openPossibilityCount > 0 ||
      (summary.tokenUsage?.total.totalTokens ?? 0) > 0 ||
      Boolean(summary.latestProgress);

    return (
      <li
        key={task.id}
        title={`最近活动 ${formatShortTime(summary.lastActivityAt)}${task.meta?.difficulty ? ` · 难度 ${task.meta.difficulty}` : ""}`}
        className={`rounded-lg border px-3 py-2.5 text-xs transition-all ${
          isChecked
            ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/8"
            : isRunning
              ? "border-[var(--color-ok)]/35 border-l-2 border-l-[var(--color-ok)] bg-[var(--color-bg)]/60 hover:border-[var(--color-ok)]/60"
              : "border-[var(--color-border)] bg-[var(--color-bg)]/50 hover:border-[var(--color-muted)]/45 hover:bg-[var(--color-bg)]/75"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <input
              type="checkbox"
              aria-label={`选择任务 ${task.title}`}
              checked={isChecked}
              disabled={!canSelectForQueue}
              onChange={() => toggleTaskSelection(task.id)}
              className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--color-accent)] disabled:cursor-not-allowed disabled:opacity-40"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onSelectTask(task.id)}
                  className="cursor-pointer truncate text-left font-medium text-[var(--color-text)] hover:text-[var(--color-accent)]"
                >
                  {task.title}
                </button>
                <StatusBadge status={task.status} />
                {task.meta?.category && (
                  <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1 py-0.5 font-mono text-[9px] text-[var(--color-muted)]">
                    {task.meta.category}
                  </span>
                )}
                {task.meta?.difficulty && (
                  <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1 py-0.5 font-mono text-[9px] text-[var(--color-muted)]">
                    {task.meta.difficulty}
                  </span>
                )}
                {typeof task.meta?.score === "number" && Number.isFinite(task.meta.score) && (
                  <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1 py-0.5 font-mono text-[9px] text-[var(--color-accent)] tabular-nums">
                    {task.meta.score} 分
                  </span>
                )}
                {summary.queueStatus && (
                  <span
                    className={`rounded border px-1 py-0.5 font-mono text-[9px] ${
                      summary.queueStatus === "dispatched"
                        ? "border-[var(--color-accent)]/50 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                        : "border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 text-[var(--color-warn)]"
                    }`}
                  >
                    {summary.queueStatus === "dispatched"
                      ? "调度中"
                      : `#${(summary.queuePosition ?? 0) + 1}`}
                  </span>
                )}
                <button
                  type="button"
                  disabled={isRunning || Boolean(busy)}
                  onClick={() => void handleToggleTaskRemote(summary)}
                  title={isRunning ? "运行中不可切换" : "点击切换 远程容器 / 本地"}
                  className={`cursor-pointer rounded border px-1 py-0.5 font-mono text-[9px] disabled:cursor-not-allowed disabled:opacity-60 ${
                    summary.requiresRemote
                      ? "border-[var(--color-accent)]/40 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/10"
                      : "border-[var(--color-border)] text-[var(--color-muted)] hover:text-[var(--color-text)]"
                  }`}
                >
                  {summary.requiresRemote ? "远程" : "本地"}
                </button>
                {summary.container && isContainerOpened(summary.container.containerStatus) && (
                  <ContainerStatusBadge status={summary.container.containerStatus} />
                )}
              </div>

              {hasMetaLine && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-[var(--color-muted)]">
                  <span>
                    Goal {summary.goalSatisfied}/{summary.goalTotal}
                  </span>
                  {summary.factCount > 0 && <span>Fact {summary.factCount}</span>}
                  {summary.openPossibilityCount > 0 && (
                    <span>待探 {summary.openPossibilityCount}</span>
                  )}
                  {(summary.tokenUsage?.total.totalTokens ?? 0) > 0 && (
                    <TokenSummaryInline summary={summary.tokenUsage} />
                  )}
                  {summary.latestProgress && (
                    <span className="truncate opacity-80">
                      [{summary.latestProgress.phase}] {summary.latestProgress.goal}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {canSelectForQueue && !summary.queueStatus && (
              <Button
                size="xs"
                variant="secondary"
                disabled={schedulerBusy || Boolean(busy)}
                onClick={() => void handleEnqueueTasks([task.id])}
              >
                入队
              </Button>
            )}
            {summary.queueStatus === "queued" && (
              <Button
                size="xs"
                variant="ghost"
                disabled={schedulerBusy || Boolean(busy)}
                onClick={() => void handleRemoveQueuedTasks([task.id])}
              >
                移出
              </Button>
            )}
            {canRun && (
              <Button
                size="xs"
                variant="primary"
                disabled={Boolean(busy)}
                onClick={() => void handleRunTask(task.id)}
              >
                <IconPlay size={10} />
                <span>{busy === "run" ? "…" : "启动"}</span>
              </Button>
            )}
            {isRunning && (
              <Button
                size="xs"
                variant="danger"
                disabled={Boolean(busy)}
                onClick={() => void handleSetTaskStatus(task.id, "stopped")}
              >
                <IconStop size={10} />
                <span>{busy === "stopped" ? "…" : "停止"}</span>
              </Button>
            )}
            {!isRunning && task.status === "stopped" && (
              <Button
                size="xs"
                variant="secondary"
                disabled={Boolean(busy)}
                onClick={() =>
                  void handleSetTaskStatus(
                    task.id,
                    summary.goalTotal > 0 && summary.goalSatisfied === summary.goalTotal
                      ? "finished"
                      : "active",
                  )
                }
              >
                恢复
              </Button>
            )}
          </div>
        </div>
      </li>
    );
  }
}
