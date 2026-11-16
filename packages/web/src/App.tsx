import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type AgentRunSummary,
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
  type TaskRunInfo,
  type TaskStatus,
  type TokenUsageSummary,
} from "./api.ts";
import { AgentsPanel } from "./components/AgentsPanel.tsx";
import { GraphView } from "./components/GraphView.tsx";
import { InspectorPanel, type LogEntry } from "./components/InspectorPanel.tsx";
import { ModelsModal } from "./components/ModelsModal.tsx";
import { ProjectModal } from "./components/ProjectModal.tsx";
import { ProjectExportModal, ProjectImportModal } from "./components/ProjectTransferModals.tsx";
import { ProjectView } from "./components/ProjectView.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { TaskModal } from "./components/TaskModal.tsx";
import { TaskPlatformBar } from "./components/TaskPlatformBar.tsx";
import {
  EMPTY_TOKEN_SUMMARY,
  mergeTokenUsageSummaries,
  TokenSummaryInline,
  TokenUsageCard,
} from "./components/TokenUsagePanel.tsx";
import { Button, ConfirmModal, SectionTitle, StatusBadge } from "./components/ui.tsx";
import {
  applyEvent,
  applyTaskEventToList,
  loadUiPreferences,
  mergeProjectTasks,
  saveUiPreferences,
  sortSidebarTasks,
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
    default:
      return null;
  }
}

export function App(): React.ReactElement {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [mainView, setMainView] = useState<"project" | "task">("task");
  const [taskCenterTab, setTaskCenterTab] = useState<"graph" | "agents">("graph");
  const [taskRunning, setTaskRunning] = useState(false);
  const [taskRunInfo, setTaskRunInfo] = useState<TaskRunInfo | null>(null);
  const [taskPlatform, setTaskPlatform] = useState<TaskPlatformInfo | null>(null);
  const [taskTokenSnapshot, setTaskTokenSnapshot] = useState<TokenUsageSummary | null>(null);
  const [showTaskTokens, setShowTaskTokens] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [graph, setGraph] = useState<TaskGraph | null>(null);
  const [taskAgents, setTaskAgents] = useState<AgentRunSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [agentDetailRevision, setAgentDetailRevision] = useState(0);
  const selectedAgentIdRef = useRef<string | null>(null);
  selectedAgentIdRef.current = selectedAgentId;
  const tasksRef = useRef<Task[]>(tasks);
  tasksRef.current = tasks;
  const selectedTaskIdRef = useRef<string | null>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const [selectedNode, setSelectedNode] = useState<SelectedNode>(null);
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
  const [modelsModalOpen, setModelsModalOpen] = useState(false);
  const [deleteTaskConfirmOpen, setDeleteTaskConfirmOpen] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [taskActionBusy, setTaskActionBusy] = useState(false);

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
    try {
      const catalog = await api.models();
      setModelCatalog(catalog);
      return catalog;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      const [projectList, taskList, settings, catalog] = await Promise.all([
        api.projects(),
        api.tasks(),
        api.settings().catch(() => null),
        api.models().catch(() => null),
      ]);
      setProjects(projectList);
      setTasks(taskList);
      if (settings) setSettingsMeta(settings);
      if (catalog) setModelCatalog(catalog);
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
      const [detail, snapshot] = await Promise.all([api.task(taskId), api.graph(taskId)]);
      setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)));
      setTaskRunning(Boolean(detail.running));
      setTaskRunInfo(detail.runInfo ?? null);
      setTaskTokenSnapshot(detail.tokenUsage ?? null);
      setTaskPlatform(detail.platform ?? null);
      setGraph(snapshot);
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
      const res = await api.taskAgents(taskId);
      setTaskAgents(res.agents);
    } catch {
      // ignore transient agent fetch failure
    } finally {
      setAgentsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedTaskId) {
      setGraph(null);
      setTaskAgents([]);
      setSelectedAgentId(null);
      setTaskRunning(false);
      setTaskRunInfo(null);
      setTaskTokenSnapshot(null);
      setTaskPlatform(null);
      return;
    }

    let cancelled = false;
    setSelectedNode(null);
    setSelectedAgentId(null);
    setTaskAgents([]);
    setAgentDetailRevision(0);
    setPathFilter("");
    setLogs([]);
    setTaskTokenSnapshot(null);

    void (async () => {
      try {
        const [detail, snapshot, agentsRes] = await Promise.all([
          api.task(selectedTaskId),
          api.graph(selectedTaskId),
          api.taskAgents(selectedTaskId).catch(() => ({ agents: [] as AgentRunSummary[] })),
        ]);
        if (cancelled) return;
        setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)));
        setTaskRunning(Boolean(detail.running));
        setTaskRunInfo(detail.runInfo ?? null);
        setTaskTokenSnapshot(detail.tokenUsage ?? null);
        setTaskPlatform(detail.platform ?? null);
        setGraph(snapshot);
        setTaskAgents(agentsRes.agents);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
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
      unsubscribe();
    };
  }, [selectedTaskId]);

  const visibleTasks = useMemo(() => {
    const filtered = selectedProjectId
      ? tasks.filter((t) => t.projectId === selectedProjectId)
      : tasks;
    return sortSidebarTasks(filtered);
  }, [selectedProjectId, tasks]);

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

  const projectById = useMemo(() => {
    return new Map(projects.map((p) => [p.id, p]));
  }, [projects]);

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const activeProject =
    (activeTask ? projectById.get(activeTask.projectId) : null) ??
    (selectedProjectId ? projectById.get(selectedProjectId) : null) ??
    null;
  const focusedProject =
    (selectedProjectId ? projectById.get(selectedProjectId) : null) ?? activeProject ?? null;

  const handleSelectProject = (projectId: string | null): void => {
    setSelectedProjectId(projectId);
    if (!projectId) {
      setMainView("task");
      if (!selectedTaskId && tasks[0]) {
        setSelectedTaskId(tasks[0].id);
      }
      return;
    }
    setMainView("project");
    const matching = tasks.filter((t) => t.projectId === projectId);
    if (!matching.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(matching[0]?.id ?? null);
    }
  };

  const handleSelectTask = (taskId: string): void => {
    setSelectedTaskId(taskId);
    setMainView("task");
  };

  const handleToggleTaskStatus = async (): Promise<void> => {
    if (!activeTask) return;
    const shouldStop =
      taskRunning ||
      activeTask.status === "running" ||
      activeTask.status === "active" ||
      activeTask.status === "pending";
    const nextStatus: TaskStatus = shouldStop ? "stopped" : "active";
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
    setTaskActionBusy(true);
    setError(null);
    try {
      await api.runTask(activeTask.id);
      setTaskRunning(true);
      setTasks((prev) =>
        prev.map((t) => (t.id === activeTask.id ? { ...t, status: "running" } : t)),
      );
      setLogs((prev) => [
        { level: "info", message: "已触发后台编排运行", at: new Date().toLocaleTimeString() },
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

  const isProjectView = mainView === "project" && Boolean(focusedProject);
  const effectiveSseStatus = selectedTaskId && !isProjectView ? sseStatus : globalSseStatus;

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
    graph?.possibilities.filter((p) => !p.toFactId && !p.toGoalId).length ?? 0;
  const taskTokenUsage = useMemo(() => {
    if (taskAgents.length > 0) {
      return mergeTokenUsageSummaries(taskAgents.map((agent) => agent.tokenUsage));
    }
    return taskTokenSnapshot ?? EMPTY_TOKEN_SUMMARY;
  }, [taskAgents, taskTokenSnapshot]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-panel)] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="font-mono text-sm font-semibold tracking-wide text-[var(--color-text)]">
            SUISEI
          </span>

          {focusedProject && (
            <div className="hidden items-center gap-0.5 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] p-0.5 text-[11px] md:flex">
              <button
                type="button"
                onClick={() => {
                  setSelectedProjectId(focusedProject.id);
                  setMainView("project");
                }}
                className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
                  mainView === "project"
                    ? "bg-[var(--color-accent)]/20 font-medium text-[var(--color-accent)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                项目
              </button>
              <button
                type="button"
                onClick={() => setMainView("task")}
                className={`cursor-pointer rounded px-2 py-0.5 transition-colors ${
                  mainView === "task"
                    ? "bg-[var(--color-accent)]/20 font-medium text-[var(--color-accent)]"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                任务
              </button>
            </div>
          )}

          {!isProjectView && focusedProject && (
            <button
              type="button"
              onClick={() => setProjectModal({ open: true, project: focusedProject })}
              title="打开当前项目设置"
              className="hidden cursor-pointer items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-2 py-0.5 text-[11px] text-[var(--color-muted)] hover:border-[var(--color-accent)]/60 hover:text-[var(--color-text)] lg:inline-flex"
            >
              <span className="max-w-36 truncate font-medium text-[var(--color-text)]">
                {focusedProject.title}
              </span>
              <span className="text-[10px]">⚙</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!isProjectView && activeTask && (
            <div className="flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-0.5">
              <StatusBadge status={activeTask.status} />
              {(taskRunning || activeTask.status === "running") && (
                <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--color-ok)]">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                  {taskRunInfo ? `R${taskRunInfo.round}/${taskRunInfo.maxRounds}` : "运行中"}
                </span>
              )}
              {(activeTask.status === "active" || activeTask.status === "pending") && (
                <Button
                  size="xs"
                  variant="primary"
                  disabled={taskActionBusy || taskRunning}
                  onClick={() => void handleRunTask()}
                >
                  {taskRunning ? "运行中…" : "启动"}
                </Button>
              )}
              <Button
                size="xs"
                variant="secondary"
                disabled={taskActionBusy}
                onClick={() => void handleToggleTaskStatus()}
              >
                {taskRunning ||
                activeTask.status === "running" ||
                activeTask.status === "active" ||
                activeTask.status === "pending"
                  ? "停止"
                  : "恢复"}
              </Button>
              <Button
                size="xs"
                variant="danger"
                disabled={taskActionBusy || taskRunning || activeTask.status === "running"}
                onClick={() => setDeleteTaskConfirmOpen(true)}
              >
                删除
              </Button>
            </div>
          )}

          <div
            className="hidden items-center gap-1.5 px-1.5 font-mono text-[10px] text-[var(--color-muted)] sm:flex"
            title={`SSE 事件流: ${sseLabel}`}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: sseIndicatorColor }}
            />
            <span className="hidden lg:inline">{sseLabel}</span>
          </div>

          <Button
            size="sm"
            variant="secondary"
            onClick={() => setProjectModal({ open: true, project: null })}
          >
            + 项目
          </Button>
          <Button size="sm" variant="primary" onClick={() => setTaskModalOpen(true)}>
            + 任务
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setModelsModalOpen(true)}
            title="模型、Provider 与 API Key 管理"
          >
            模型
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSettingsModalOpen(true)}
            title="系统与运行设置"
          >
            ⚙ 设置
          </Button>
        </div>
      </header>

      {error && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--color-danger)]/40 bg-[var(--color-danger)]/15 px-4 py-1.5 text-xs text-[var(--color-danger)]">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="cursor-pointer font-mono text-[11px] underline"
          >
            关闭
          </button>
        </div>
      )}

      {/* Main layout (2 columns in project view, 3 columns with task inspector in task view) */}
      <div
        className={`grid min-h-0 flex-1 ${
          isProjectView ? "grid-cols-[270px_1fr]" : "grid-cols-[270px_1fr_360px]"
        }`}
      >
        {/* Left sidebar: Projects + Tasks + Live logs */}
        <aside className="min-h-0 overflow-y-auto border-r border-[var(--color-border)] bg-[var(--color-panel)]">
          {/* Projects */}
          <div className="border-b border-[var(--color-border)] p-3">
            <div className="flex items-center justify-between">
              <SectionTitle>项目 ({projects.length})</SectionTitle>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportProjectModalOpen(true)}
                  className="cursor-pointer text-[11px] text-[var(--color-muted)] hover:text-[var(--color-text)] hover:underline"
                  title="从 .suisei.json / .suisei.json.gz 导入项目备份"
                >
                  导入
                </button>
                <button
                  type="button"
                  onClick={() => setProjectModal({ open: true, project: null })}
                  className="cursor-pointer text-[11px] text-[var(--color-accent)] hover:underline"
                >
                  + 新建
                </button>
              </div>
            </div>

            <ul className="mt-2 space-y-1">
              <li>
                <button
                  type="button"
                  onClick={() => handleSelectProject(null)}
                  className={`flex w-full cursor-pointer items-center justify-between rounded px-2 py-1.5 text-left text-xs transition-colors ${
                    selectedProjectId === null
                      ? "border border-[var(--color-accent)]/40 bg-[var(--color-panel-2)] text-[var(--color-text)]"
                      : "text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
                  }`}
                >
                  <span>全部项目</span>
                  <span className="font-mono text-[10px] opacity-80">{tasks.length}</span>
                </button>
              </li>

              {projects.map((project) => {
                const selected = selectedProjectId === project.id;
                const count = taskCountsByProject.get(project.id) ?? 0;
                const runningCount = runningCountsByProject.get(project.id) ?? 0;
                const projectTip =
                  [project.settings.platform?.kind, project.settings.scope, project.description]
                    .filter(Boolean)
                    .join(" · ") || undefined;
                return (
                  <li key={project.id} className="group flex items-stretch gap-0.5">
                    <button
                      type="button"
                      title={projectTip}
                      onClick={() => handleSelectProject(project.id)}
                      className={`min-w-0 flex-1 cursor-pointer rounded px-2 py-1.5 text-left text-xs transition-colors ${
                        selected
                          ? "border border-[var(--color-accent)]/40 bg-[var(--color-panel-2)] text-[var(--color-text)]"
                          : "text-[var(--color-text)]/85 hover:bg-[var(--color-panel-2)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          {runningCount > 0 && (
                            <span
                              title={`${runningCount} 个任务运行中`}
                              className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--color-ok)]"
                            />
                          )}
                          <span className="truncate font-medium">{project.title}</span>
                          {project.settings.platform?.kind && (
                            <span className="shrink-0 rounded bg-[var(--color-accent)]/15 px-1 font-mono text-[9px] text-[var(--color-accent)]">
                              {project.settings.platform.kind}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--color-muted)]">
                          {count}
                        </span>
                      </div>
                    </button>
                    {project.settings.platform?.kind && (
                      <button
                        type="button"
                        title="同步平台题目"
                        disabled={syncingProjectId === project.id}
                        onClick={() => void handleQuickSyncProject(project)}
                        className="cursor-pointer rounded px-1 text-[11px] text-[var(--color-accent)] opacity-60 hover:bg-[var(--color-panel-2)] hover:opacity-100 disabled:opacity-30"
                      >
                        {syncingProjectId === project.id ? "…" : "↻"}
                      </button>
                    )}
                    <button
                      type="button"
                      title="项目设置"
                      onClick={() => setProjectModal({ open: true, project })}
                      className="cursor-pointer rounded px-1 text-[11px] text-[var(--color-muted)] opacity-60 hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)] hover:opacity-100"
                    >
                      ⚙
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          {/* Tasks */}
          <div className="border-b border-[var(--color-border)] p-3">
            <div className="flex items-center justify-between">
              <SectionTitle>任务 ({visibleTasks.length})</SectionTitle>
              <button
                type="button"
                onClick={() => setTaskModalOpen(true)}
                className="cursor-pointer text-[11px] text-[var(--color-accent)] hover:underline"
              >
                + 新建
              </button>
            </div>

            {visibleTasks.length === 0 ? (
              <div className="mt-2.5 rounded border border-dashed border-[var(--color-border)] p-2.5 text-center text-[11px] text-[var(--color-muted)]">
                <p>{projects.length === 0 ? "先创建一个项目再添加任务" : "当前项目下暂无任务"}</p>
                <button
                  type="button"
                  onClick={() =>
                    projects.length === 0
                      ? setProjectModal({ open: true, project: null })
                      : setTaskModalOpen(true)
                  }
                  className="mt-1.5 cursor-pointer text-[var(--color-accent)] hover:underline"
                >
                  {projects.length === 0 ? "+ 创建项目" : "+ 新建任务"}
                </button>
              </div>
            ) : (
              <ul className="mt-2 space-y-1">
                {visibleTasks.map((task) => {
                  const selected = task.id === selectedTaskId;
                  const proj = projectById.get(task.projectId);
                  return (
                    <li key={task.id}>
                      <button
                        type="button"
                        title={task.id}
                        onClick={() => handleSelectTask(task.id)}
                        className={`w-full cursor-pointer rounded px-2 py-1.5 text-left text-xs transition-colors ${
                          selected
                            ? "border border-[var(--color-accent)]/50 bg-[var(--color-panel-2)] text-[var(--color-text)]"
                            : "border border-transparent hover:bg-[var(--color-panel-2)]/60"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate font-medium">{task.title}</span>
                          <StatusBadge status={task.status} />
                        </div>
                        {selectedProjectId === null && proj && (
                          <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--color-muted)]">
                            {proj.title}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Collapsible Compact Live Logs */}
          <div className="p-3">
            <button
              type="button"
              onClick={() => setLogsOpen((open) => !open)}
              className="flex w-full cursor-pointer items-center justify-between text-left"
            >
              <SectionTitle>最近日志 ({logs.length})</SectionTitle>
              <span className="font-mono text-[10px] text-[var(--color-muted)]">
                {logsOpen ? "▾" : "▸"}
              </span>
            </button>
            {logsOpen &&
              (logs.length === 0 ? (
                <p className="mt-2 text-[11px] text-[var(--color-muted)]">尚无事件。</p>
              ) : (
                <ul className="mt-2 space-y-1 font-mono text-[10px]">
                  {logs.slice(0, 10).map((entry, idx) => (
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
                      <span className="mr-1 opacity-60">{entry.at}</span>
                      {entry.message}
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </aside>

        {/* Center canvas: Project Overview or Task Graph */}
        <main className="flex min-h-0 min-w-0 flex-col bg-[var(--color-bg)]">
          {isProjectView && focusedProject ? (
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
              onLog={appendLog}
              onError={setError}
            />
          ) : activeTask && graph ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3">
              {/* Task summary strip */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] px-3 py-2 text-xs">
                <div
                  className="min-w-0 truncate font-semibold text-[var(--color-text)]"
                  title={
                    activeProject?.settings.scope
                      ? `${activeTask.title} · Scope: ${activeProject.settings.scope}`
                      : activeTask.title
                  }
                >
                  {activeTask.title}
                </div>

                <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px] text-[var(--color-muted)]">
                  <span>
                    Goal{" "}
                    <strong className="text-[var(--color-text)]">
                      {satisfiedGoals}/{graph.goals.length}
                    </strong>
                  </span>
                  <span>
                    Fact <strong className="text-[var(--color-text)]">{graph.facts.length}</strong>
                  </span>
                  {openPossibilities > 0 && (
                    <span>
                      待探 <strong className="text-[var(--color-warn)]">{openPossibilities}</strong>
                    </span>
                  )}
                  <TokenSummaryInline
                    summary={taskTokenUsage}
                    label="Tokens"
                    active={showTaskTokens}
                    onClick={() => setShowTaskTokens((open) => !open)}
                  />
                </div>

                {/* Sibling switcher: Graph vs Agents panel */}
                <div className="flex shrink-0 items-center rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setTaskCenterTab("graph")}
                    className={`cursor-pointer rounded px-2.5 py-1 font-medium transition-colors ${
                      taskCenterTab === "graph"
                        ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-sm"
                        : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    探索图谱
                  </button>
                  <button
                    type="button"
                    onClick={() => setTaskCenterTab("agents")}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                      taskCenterTab === "agents"
                        ? "bg-[var(--color-panel-2)] text-[var(--color-text)] shadow-sm"
                        : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {taskAgents.some((a) => a.status === "running") && (
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
                    )}
                    <span>Agent 面板</span>
                    <span className="rounded bg-[var(--color-panel)] px-1 py-0.2 font-mono text-[10px] text-[var(--color-muted)]">
                      {taskAgents.length}
                    </span>
                  </button>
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

              {taskPlatform && (
                <TaskPlatformBar
                  task={activeTask}
                  platform={taskPlatform}
                  assets={graph.assets}
                  onRefreshTask={() => refreshTaskDetail(activeTask.id)}
                  onOpenProjectSettings={() => {
                    if (activeProject) {
                      setProjectModal({ open: true, project: activeProject });
                    }
                  }}
                  onLog={appendLog}
                  onError={setError}
                />
              )}

              {taskCenterTab === "agents" ? (
                <AgentsPanel
                  taskId={activeTask.id}
                  agents={taskAgents}
                  loading={agentsLoading}
                  selectedAgentId={selectedAgentId}
                  onSelectAgent={setSelectedAgentId}
                  onRefresh={() => void refreshTaskAgents(activeTask.id)}
                  onLocateGraphNode={(node) => {
                    setSelectedNode(node);
                    setTaskCenterTab("graph");
                  }}
                  liveRevision={agentDetailRevision}
                />
              ) : (
                <GraphView
                  taskId={activeTask.id}
                  graph={graph}
                  selectedNode={selectedNode}
                  onSelectNode={setSelectedNode}
                  uiPrefs={uiPrefs}
                  onUpdateUiPrefs={handleUpdateUiPrefs}
                  pathFilter={pathFilter}
                  onChangePathFilter={setPathFilter}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-8">
              <div className="max-w-md rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] p-6 text-center shadow-lg">
                <div className="font-mono text-xs uppercase tracking-widest text-[var(--color-accent)]">
                  Suisei Operator Console
                </div>
                <h1 className="mt-2 text-base font-semibold text-[var(--color-text)]">
                  {projects.length === 0 ? "从创建第一个项目开始" : "创建或选择一个任务"}
                </h1>
                <p className="mt-2 text-xs leading-relaxed text-[var(--color-muted)]">
                  {projects.length === 0
                    ? "项目用于组织评估范围（Scope）、默认 Goal Checker 与模型覆盖策略；任务则基于 Fact / Possibility 图谱驱动多轮自主探索。"
                    : "选择左侧任务查看实时探索图谱，或新建一个带 Goal 与初始资产的探索任务。"}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {focusedProject && (
                    <Button variant="secondary" size="md" onClick={() => setMainView("project")}>
                      打开项目视图
                    </Button>
                  )}
                  <Button
                    variant={projects.length === 0 ? "primary" : "secondary"}
                    size="md"
                    onClick={() => setProjectModal({ open: true, project: null })}
                  >
                    + 新建项目
                  </Button>
                  <Button
                    variant="secondary"
                    size="md"
                    onClick={() => setImportProjectModalOpen(true)}
                  >
                    导入项目
                  </Button>
                  <Button
                    variant={projects.length > 0 ? "primary" : "secondary"}
                    size="md"
                    onClick={() => setTaskModalOpen(true)}
                  >
                    + 新建任务
                  </Button>
                  <Button variant="ghost" size="md" onClick={() => setSettingsModalOpen(true)}>
                    ⚙ 系统设置
                  </Button>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* Right sidebar: Inspector (task view only) */}
        {!isProjectView && (
          <aside className="flex min-h-0 flex-col border-l border-[var(--color-border)] bg-[var(--color-panel)]">
            <InspectorPanel
              projectId={activeTask?.projectId ?? selectedProjectId}
              task={activeTask}
              graph={graph}
              selectedNode={selectedNode}
              onSelectNode={setSelectedNode}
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

      {/* Modals */}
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

      <ProjectImportModal
        open={importProjectModalOpen}
        onClose={() => setImportProjectModalOpen(false)}
        onImported={(result) => void handleProjectImported(result)}
      />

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

      <SettingsModal
        open={settingsModalOpen}
        settingsMeta={settingsMeta}
        modelCatalog={modelCatalog}
        uiPrefs={uiPrefs}
        onUpdateUiPrefs={handleUpdateUiPrefs}
        onSettingsSaved={setSettingsMeta}
        onRefreshSettings={refreshSettings}
        onOpenModels={() => setModelsModalOpen(true)}
        onClose={() => setSettingsModalOpen(false)}
      />

      <ModelsModal
        open={modelsModalOpen}
        catalog={modelCatalog}
        settingsMeta={settingsMeta}
        onRefreshCatalog={refreshModelCatalog}
        onSettingsSaved={setSettingsMeta}
        onClose={() => setModelsModalOpen(false)}
      />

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
