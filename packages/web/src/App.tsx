import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type Fact,
  type Goal,
  type GraphEvent,
  type Project,
  type Task,
  type TaskGraph,
} from "./api.ts";
import { GraphView } from "./components/GraphView.tsx";

/**
 * Suisei operator console.
 *
 * The layout follows the data model rather than a generic dashboard:
 *
 *   - left:  projects and tasks (the scope)
 *   - center: the graph (the Fact graph is the point of the whole system)
 *   - right: goals, then the Facts of the selected path
 *
 * Live updates arrive as incremental SSE events and are applied locally —
 * the full graph is not refetched on every change.
 */
export function App(): React.ReactElement {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [graph, setGraph] = useState<TaskGraph | null>(null);
  const [selectedFactId, setSelectedFactId] = useState<string | null>(null);
  const [pathFilter, setPathFilter] = useState<string>("");
  const [events, setEvents] = useState<Array<{ level: string; message: string }>>([]);
  const [error, setError] = useState<string | null>(null);

  // Load projects and tasks once.
  useEffect(() => {
    void (async () => {
      try {
        const loadedProjects = await api.projects();
        setProjects(loadedProjects);
        const loadedTasks = await api.tasks();
        setTasks(loadedTasks);
        if (loadedTasks.length > 0) setTaskId(loadedTasks[0]!.id);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
  }, []);

  // Load the graph and subscribe to events when the task changes.
  useEffect(() => {
    if (!taskId) return;
    void (async () => {
      try {
        setGraph(await api.graph(taskId));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();

    const unsubscribe = api.subscribe(taskId, (event) => {
      setGraph((current) => applyEvent(current, event));
      if (event.type === "log") {
        setEvents((current) =>
          [...current, { level: event.level, message: event.message }].slice(-100),
        );
      }
    });
    return unsubscribe;
  }, [taskId]);

  const handleSelectFact = useCallback((factId: string | null) => {
    setSelectedFactId(factId);
  }, []);

  // The path prefixes present in the graph, for the filter dropdown.
  const paths = useMemo(() => {
    if (!graph) return [];
    const set = new Set<string>();
    for (const fact of graph.facts) set.add(fact.path);
    return [...set].sort();
  }, [graph]);

  const visibleFacts = useMemo(() => {
    if (!graph) return [];
    if (!pathFilter) return graph.facts;
    return graph.facts.filter(
      (fact) => fact.path === pathFilter || fact.path.startsWith(`${pathFilter}/`),
    );
  }, [graph, pathFilter]);

  const selectedFact: Fact | null = useMemo(
    () => graph?.facts.find((fact) => fact.id === selectedFactId) ?? null,
    [graph, selectedFactId],
  );

  const task = tasks.find((candidate) => candidate.id === taskId);

  return (
    // h-full + overflow-hidden: the app fills the viewport exactly, and
    // nothing inside it can make the document scroll.
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex items-center gap-4 border-b border-[var(--color-border)] px-4 py-2.5">
        <h1 className="font-mono text-sm font-semibold tracking-wider text-[var(--color-accent)]">
          SUISEI
        </h1>
        <span className="text-xs text-[var(--color-muted)]">自动化渗透测试框架</span>
        {task && (
          <span className="ml-auto flex items-center gap-2 text-xs">
            <span className="font-mono text-[var(--color-muted)]">{task.title}</span>
            <StatusBadge status={task.status} />
          </span>
        )}
      </header>

      {error && (
        <div className="border-b border-[var(--color-border)] bg-[var(--color-danger)]/15 px-4 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-[240px_minmax(0,1fr)_340px]">
        {/* min-h-0 on every grid item: a grid item's default min-height is
            "auto", so its content would otherwise size the row instead of
            being clipped by it. Without this the graph pushes the page
            taller than the viewport and the whole document scrolls. */}
        <aside className="min-h-0 overflow-y-auto border-r border-[var(--color-border)] p-3">
          <SectionTitle>项目</SectionTitle>
          <ul className="mb-4 space-y-0.5">
            {projects.map((project) => (
              <li key={project.id} className="truncate text-xs text-[var(--color-muted)]">
                {project.title}
              </li>
            ))}
            {projects.length === 0 && <li className="text-xs text-[var(--color-muted)]">（无）</li>}
          </ul>

          <SectionTitle>任务</SectionTitle>
          <ul className="space-y-1">
            {tasks.map((candidate) => {
              const active = candidate.id === taskId;
              return (
                <li key={candidate.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setTaskId(candidate.id);
                      setSelectedFactId(null);
                      setPathFilter("");
                    }}
                    className={`w-full rounded px-2 py-1.5 text-left text-xs transition-colors ${
                      active
                        ? "bg-[var(--color-panel-2)] text-[var(--color-text)]"
                        : "text-[var(--color-muted)] hover:bg-[var(--color-panel)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{candidate.title}</span>
                      <StatusBadge status={candidate.status} />
                    </div>
                  </button>
                </li>
              );
            })}
            {tasks.length === 0 && (
              <li className="px-2 text-xs text-[var(--color-muted)]">（无）</li>
            )}
          </ul>

          {events.length > 0 && (
            <>
              <div className="mt-5">
                <SectionTitle>日志</SectionTitle>
              </div>
              <ul className="space-y-0.5 font-mono text-[10px]">
                {events
                  .slice(-20)
                  .reverse()
                  .map((entry, index) => (
                    <li
                      key={index}
                      className={
                        entry.level === "error"
                          ? "text-[var(--color-danger)]"
                          : entry.level === "warn"
                            ? "text-[var(--color-warn)]"
                            : "text-[var(--color-muted)]"
                      }
                    >
                      {entry.message}
                    </li>
                  ))}
              </ul>
            </>
          )}
        </aside>

        <main className="flex min-h-0 min-w-0 flex-col p-3">
          <GraphView
            graph={
              graph ?? {
                facts: [],
                possibilities: [],
                assets: [],
                branches: [],
                refs: [],
                goals: [],
              }
            }
            selectedFactId={selectedFactId}
            onSelectFact={handleSelectFact}
          />
          <div className="mt-2 flex shrink-0 items-center gap-2 text-xs text-[var(--color-muted)]">
            <span>
              {graph?.facts.length ?? 0} 事实 · {graph?.possibilities.length ?? 0} 方向 ·{" "}
              {graph?.goals.length ?? 0} 目标
            </span>
            <span className="ml-auto">实线 = 已结案方向 · 虚线 = 未认领方向</span>
          </div>
        </main>

        <aside className="min-h-0 overflow-y-auto border-l border-[var(--color-border)] p-3">
          <SectionTitle>目标 (Goal)</SectionTitle>
          <ul className="mb-5 space-y-2">
            {(graph?.goals ?? []).map((goal) => (
              <GoalItem key={goal.id} goal={goal} taskId={taskId} />
            ))}
            {(graph?.goals ?? []).length === 0 && (
              <li className="text-xs text-[var(--color-muted)]">（无）</li>
            )}
          </ul>

          <div className="mb-2 flex items-center justify-between">
            <SectionTitle>事实 (Fact)</SectionTitle>
            <select
              value={pathFilter}
              onChange={(event) => setPathFilter(event.target.value)}
              className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-text)] outline-none"
            >
              <option value="">全部路径</option>
              {paths.map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </select>
          </div>

          {selectedFact ? (
            <div className="mb-3 rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 p-2">
              <div className="mb-1 font-mono text-[10px] text-[var(--color-muted)]">
                {selectedFact.path}
              </div>
              <div className="text-xs leading-relaxed">{selectedFact.content}</div>
            </div>
          ) : null}

          <ul className="space-y-1.5">
            {visibleFacts.map((fact) => (
              <li key={fact.id}>
                <button
                  type="button"
                  onClick={() => setSelectedFactId(fact.id)}
                  className={`w-full rounded border-l-2 px-2 py-1.5 text-left text-[11px] leading-relaxed transition-colors ${
                    selectedFactId === fact.id
                      ? "border-[var(--color-accent)] bg-[var(--color-panel-2)]"
                      : "border-transparent hover:bg-[var(--color-panel)]"
                  }`}
                >
                  <span
                    className={`mr-1.5 font-mono text-[9px] ${
                      fact.path.startsWith("__")
                        ? "text-[var(--color-warn)]"
                        : "text-[var(--color-muted)]"
                    }`}
                  >
                    {fact.path}
                  </span>
                  {fact.content}
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

function GoalItem({ goal, taskId }: { goal: Goal; taskId: string | null }): React.ReactElement {
  const [checking, setChecking] = useState(false);

  return (
    <li className="rounded border border-[var(--color-border)] bg-[var(--color-panel)] p-2">
      <div className="flex items-start gap-2">
        <span
          className={`mt-0.5 text-xs ${
            goal.satisfied ? "text-[var(--color-ok)]" : "text-[var(--color-muted)]"
          }`}
        >
          {goal.satisfied ? "✓" : "○"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-xs leading-relaxed">{goal.description}</div>
          <div className="mt-1 font-mono text-[9px] text-[var(--color-muted)]">
            {goal.checkerKind}
            {goal.checkerName ? ` / ${goal.checkerName}` : ""}
          </div>
          {goal.criteria && (
            <div className="mt-1 text-[10px] leading-relaxed text-[var(--color-muted)]">
              判定标准: {goal.criteria}
            </div>
          )}
        </div>
        {!goal.satisfied && taskId && (
          <button
            type="button"
            disabled={checking}
            onClick={() => {
              setChecking(true);
              void api
                .checkGoal(taskId, goal.id)
                .catch(() => undefined)
                .finally(() => setChecking(false));
            }}
            className="shrink-0 rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[10px] text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] disabled:opacity-40"
          >
            {checking ? "…" : "判定"}
          </button>
        )}
      </div>
    </li>
  );
}

function StatusBadge({ status }: { status: Task["status"] }): React.ReactElement {
  const color =
    status === "completed"
      ? "var(--color-ok)"
      : status === "stopped"
        ? "var(--color-danger)"
        : "var(--color-accent)";
  return (
    <span
      className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] uppercase"
      style={{ color, border: `1px solid ${color}40` }}
    >
      {status}
    </span>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <h2 className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-muted)]">
      {children}
    </h2>
  );
}

/**
 * Apply an incremental graph event to the current snapshot.
 *
 * The server pushes deltas, not full graphs (spec §8.3), so the client
 * updates locally.
 */
export function applyEvent(current: TaskGraph | null, event: GraphEvent): TaskGraph | null {
  if (!current) return current;
  switch (event.type) {
    case "fact_added": {
      if (current.facts.some((fact) => fact.id === event.fact.id)) {
        return current;
      }
      return { ...current, facts: [...current.facts, event.fact] };
    }
    case "possibility_added": {
      if (current.possibilities.some((p) => p.id === event.possibility.id)) {
        return current;
      }
      return {
        ...current,
        possibilities: [...current.possibilities, event.possibility],
      };
    }
    case "possibility_concluded": {
      return {
        ...current,
        possibilities: current.possibilities.map((p) =>
          p.id === event.possibility.id ? event.possibility : p,
        ),
      };
    }
    case "goal_satisfied": {
      return {
        ...current,
        goals: current.goals.map((goal) => (goal.id === event.goal.id ? event.goal : goal)),
      };
    }
    case "ref_moved": {
      const existing = current.refs.findIndex(
        (ref) => ref.taskId === event.ref.taskId && ref.name === event.ref.name,
      );
      const refs = [...current.refs];
      if (existing === -1) refs.push(event.ref);
      else refs[existing] = event.ref;
      return { ...current, refs };
    }
    default:
      return current;
  }
}
