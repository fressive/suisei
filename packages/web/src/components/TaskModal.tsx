import { useEffect, useState } from "react";
import {
  api,
  type AssetKind,
  type AssetState,
  type CheckerKind,
  type Project,
  type SettingsResponse,
  type Task,
  type TaskStatus,
} from "../api.ts";
import { Button, Field, Modal, Select, TextArea, TextInput } from "./ui.tsx";

interface GoalDraft {
  description: string;
  checkerKind: CheckerKind;
  checkerName: string;
  criteria: string;
}

interface AssetDraft {
  kind: AssetKind;
  name: string;
  state: AssetState;
  product: string;
  version: string;
  banner: string;
}

interface TaskModalProps {
  open: boolean;
  projects: Project[];
  defaultProjectId: string | null;
  settingsMeta: SettingsResponse | null;
  onClose: () => void;
  onCreated: (task: Task) => void;
  onRequestCreateProject: () => void;
}

function emptyGoalFromProject(project: Project | undefined): GoalDraft {
  const kind = project?.settings.defaultCheckerKind ?? "manual";
  return {
    description: "",
    checkerKind: kind,
    checkerName: project?.settings.defaultCheckerName ?? (kind === "llm" ? "default" : ""),
    criteria: project?.settings.defaultCriteria ?? "",
  };
}

export function TaskModal({
  open,
  projects,
  defaultProjectId,
  settingsMeta,
  onClose,
  onCreated,
  onRequestCreateProject,
}: TaskModalProps): React.ReactElement | null {
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [origin, setOrigin] = useState("");
  const [initialStatus, setInitialStatus] = useState<TaskStatus>("pending");
  const [requiresContainerMode, setRequiresContainerMode] = useState<"auto" | "true" | "false">(
    "auto",
  );
  const [generateReportMode, setGenerateReportMode] = useState<"auto" | "true" | "false">("auto");
  const [goals, setGoals] = useState<GoalDraft[]>([]);
  const [assets, setAssets] = useState<AssetDraft[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const initialProjectId =
      defaultProjectId && projects.some((p) => p.id === defaultProjectId)
        ? defaultProjectId
        : (projects[0]?.id ?? "");
    const project = projects.find((p) => p.id === initialProjectId);
    setProjectId(initialProjectId);
    setTitle("");
    setOrigin("");
    setInitialStatus("pending");
    setRequiresContainerMode("auto");
    setGenerateReportMode("auto");
    setGoals([emptyGoalFromProject(project)]);
    setAssets([]);
    setError(null);
  }, [open, defaultProjectId, projects]);

  const handleProjectChange = (nextId: string): void => {
    setProjectId(nextId);
    const project = projects.find((p) => p.id === nextId);
    setGoals((current) => {
      if (
        current.length === 1 &&
        current[0] &&
        !current[0].description.trim() &&
        !current[0].criteria.trim()
      ) {
        return [emptyGoalFromProject(project)];
      }
      return current;
    });
  };

  const updateGoal = (index: number, patch: Partial<GoalDraft>): void => {
    setGoals((current) =>
      current.map((goal, idx) => (idx === index ? { ...goal, ...patch } : goal)),
    );
  };

  const updateAsset = (index: number, patch: Partial<AssetDraft>): void => {
    setAssets((current) =>
      current.map((asset, idx) => (idx === index ? { ...asset, ...patch } : asset)),
    );
  };

  const handleCreate = async (): Promise<void> => {
    if (!projectId) {
      setError("请先选择一个项目");
      return;
    }
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("请输入任务标题");
      return;
    }

    const validGoals = goals.filter((g) => g.description.trim().length > 0);
    if (validGoals.length === 0) {
      setError("请至少填写一个有效目标 (Goal)");
      return;
    }
    for (const goal of validGoals) {
      if (goal.checkerKind === "llm" && !goal.criteria.trim()) {
        setError(`LLM 评判目标“${goal.description.trim()}”必须填写判定标准 (criteria)`);
        return;
      }
    }

    const validAssets = assets
      .filter((a) => a.name.trim().length > 0)
      .map((a) => ({
        kind: a.kind,
        name: a.name.trim(),
        state: a.state,
        ...(a.product.trim() ? { product: a.product.trim() } : {}),
        ...(a.version.trim() ? { version: a.version.trim() } : {}),
        ...(a.banner.trim() ? { banner: a.banner.trim() } : {}),
      }));

    setCreating(true);
    setError(null);
    try {
      const metaPayload: { requiresContainer?: boolean; generateReport?: boolean } = {};
      if (requiresContainerMode !== "auto") {
        metaPayload.requiresContainer = requiresContainerMode === "true";
      }
      if (generateReportMode !== "auto") {
        metaPayload.generateReport = generateReportMode === "true";
      }
      const task = await api.createTask({
        projectId,
        title: trimmedTitle,
        origin: origin.trim() || trimmedTitle,
        status: initialStatus,
        ...(Object.keys(metaPayload).length > 0 ? { meta: metaPayload } : {}),
        goals: validGoals.map((g) => ({
          description: g.description.trim(),
          checkerKind: g.checkerKind,
          checkerName: g.checkerKind === "manual" ? null : g.checkerName.trim() || null,
          criteria: g.criteria.trim(),
        })),
        ...(validAssets.length > 0 ? { assets: validAssets } : {}),
      });
      onCreated(task);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  };

  const activeProject = projects.find((p) => p.id === projectId);

  return (
    <Modal
      open={open}
      title="新建任务"
      subtitle="每个任务拥有独立的 Fact 作用域、起点 (Origin) 与若干独立判定的目标 (Goal)"
      widthClass="max-w-2xl"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={creating}>
            取消
          </Button>
          {projects.length > 0 && (
            <Button variant="primary" onClick={() => void handleCreate()} disabled={creating}>
              {creating ? "创建中…" : "创建任务"}
            </Button>
          )}
        </>
      }
    >
      {projects.length === 0 ? (
        <div className="space-y-3 py-6 text-center">
          <p className="text-xs text-[var(--color-muted)]">
            还没有任何项目，任务必须归属于一个项目。
          </p>
          <Button
            variant="primary"
            onClick={() => {
              onClose();
              onRequestCreateProject();
            }}
          >
            先新建项目
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          {error && (
            <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="所属项目" required>
              <Select value={projectId} onChange={(e) => handleProjectChange(e.target.value)}>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="任务标题" required>
              <TextInput
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：web-ezlogin / 内网域控突破"
                autoFocus
              />
            </Field>

            <Field label="初始状态">
              <Select
                value={initialStatus}
                onChange={(e) => setInitialStatus(e.target.value as TaskStatus)}
              >
                <option value="pending">pending (待运行)</option>
                <option value="active">active (就绪)</option>
                <option value="stopped">stopped (暂不运行)</option>
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              label="自动调度环境分类"
              hint="用于自动调度并发名额计算（含远程环境任务受平台最大容器数限制）"
            >
              <Select
                value={requiresContainerMode}
                onChange={(e) =>
                  setRequiresContainerMode(e.target.value as "auto" | "true" | "false")
                }
              >
                <option value="auto">自动识别（依据关联资产 / 平台容器插件）</option>
                <option value="true">含远程环境 / 需要容器</option>
                <option value="false">不含远程环境（本地静态分析）</option>
              </Select>
            </Field>

            <Field
              label="完成后自动报告 (ReportAgent)"
              hint="可覆盖项目的自动报告默认设置；任务 finished 释放槽位后触发"
            >
              <Select
                value={generateReportMode}
                onChange={(e) => setGenerateReportMode(e.target.value as "auto" | "true" | "false")}
              >
                <option value="auto">
                  跟随项目设置（
                  {activeProject?.settings.autoReportEnabled ? "当前：开启" : "当前：关闭"}）
                </option>
                <option value="true">强制开启（finished 后生成）</option>
                <option value="false">强制关闭（仅允许手动生成）</option>
              </Select>
            </Field>
          </div>

          <Field
            label="任务起点 (Origin)"
            hint="作为 __origin__ 保留 Fact 写入图谱；留空则默认使用任务标题"
          >
            <TextArea
              rows={2}
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              placeholder="例如：目标站点 https://challenge.local:8080，附件已放置在 workspace/"
            />
          </Field>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--color-text)]">
                目标列表 (Goals) <span className="text-[var(--color-danger)]">*</span>
              </span>
              <Button
                size="xs"
                onClick={() =>
                  setGoals((current) => [...current, emptyGoalFromProject(activeProject)])
                }
              >
                + 添加目标
              </Button>
            </div>

            {goals.map((goal, index) => {
              const checkerOptions =
                goal.checkerKind === "programmatic"
                  ? (settingsMeta?.checkers.programmatic ?? [])
                  : goal.checkerKind === "llm"
                    ? (settingsMeta?.checkers.llm ?? [])
                    : [];
              const listId = `task-goal-checkers-${index}`;

              return (
                <div
                  key={index}
                  className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] text-[var(--color-muted)]">
                      Goal #{index + 1}
                    </span>
                    {goals.length > 1 && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          setGoals((current) => current.filter((_, idx) => idx !== index))
                        }
                      >
                        移除
                      </Button>
                    )}
                  </div>

                  <Field label="目标描述" required>
                    <TextInput
                      value={goal.description}
                      onChange={(e) => updateGoal(index, { description: e.target.value })}
                      placeholder="例如：获取目标服务器 flag{...} / 取得 root 权限"
                    />
                  </Field>

                  <div className="grid grid-cols-2 gap-2.5">
                    <Field label="Checker 类型">
                      <Select
                        value={goal.checkerKind}
                        onChange={(e) => {
                          const next = e.target.value as CheckerKind;
                          updateGoal(index, {
                            checkerKind: next,
                            checkerName:
                              next === "llm" && !goal.checkerName
                                ? "default"
                                : next === "manual"
                                  ? ""
                                  : goal.checkerName,
                          });
                        }}
                      >
                        <option value="manual">manual (人工确认)</option>
                        <option value="programmatic">programmatic (程序化验证)</option>
                        <option value="llm">llm (独立 LLM 评判)</option>
                      </Select>
                    </Field>

                    <Field label="Checker 名称">
                      <TextInput
                        value={goal.checkerKind === "manual" ? "" : goal.checkerName}
                        disabled={goal.checkerKind === "manual"}
                        list={listId}
                        onChange={(e) => updateGoal(index, { checkerName: e.target.value })}
                        placeholder={
                          goal.checkerKind === "manual"
                            ? "人工确认无需填写"
                            : (checkerOptions[0] ?? "例如 mentions-http / default")
                        }
                      />
                      <datalist id={listId}>
                        {checkerOptions.map((name) => (
                          <option key={name} value={name} />
                        ))}
                      </datalist>
                    </Field>
                  </div>

                  <Field
                    label="判定标准 (Criteria)"
                    required={goal.checkerKind === "llm"}
                    hint={
                      goal.checkerKind === "llm"
                        ? "LLM 评判必须给出明确标准，避免评判者盲目附和"
                        : "可选，说明该目标的验收依据"
                    }
                  >
                    <TextInput
                      value={goal.criteria}
                      onChange={(e) => updateGoal(index, { criteria: e.target.value })}
                      placeholder="例如：存在一条包含有效 flag{...} 或 id 命令输出 uid=0 的验证证据"
                    />
                  </Field>
                </div>
              );
            })}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--color-text)]">
                初始关联资产 (可选，归属当前项目)
              </span>
              <Button
                size="xs"
                onClick={() =>
                  setAssets((current) => [
                    ...current,
                    {
                      kind: "host",
                      name: "",
                      state: "unknown",
                      product: "",
                      version: "",
                      banner: "",
                    },
                  ])
                }
              >
                + 添加资产
              </Button>
            </div>

            {assets.map((asset, index) => (
              <div
                key={index}
                className="space-y-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-2"
              >
                <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[120px_1fr_120px_auto]">
                  <Select
                    value={asset.kind}
                    onChange={(e) => updateAsset(index, { kind: e.target.value as AssetKind })}
                  >
                    <option value="host">host</option>
                    <option value="domain">domain</option>
                    <option value="url">url</option>
                    <option value="service">service</option>
                    <option value="credential">credential</option>
                  </Select>
                  <TextInput
                    value={asset.name}
                    onChange={(e) => updateAsset(index, { name: e.target.value })}
                    placeholder="10.0.0.5 / https://..."
                  />
                  <Select
                    value={asset.state}
                    onChange={(e) => updateAsset(index, { state: e.target.value as AssetState })}
                  >
                    <option value="unknown">unknown</option>
                    <option value="alive">alive</option>
                    <option value="suspicious">suspicious</option>
                    <option value="compromised">compromised</option>
                  </Select>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setAssets((current) => current.filter((_, idx) => idx !== index))
                    }
                  >
                    ×
                  </Button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <TextInput
                    value={asset.product}
                    onChange={(e) => updateAsset(index, { product: e.target.value })}
                    placeholder="产品 / 组件（可选，如 nginx）"
                  />
                  <TextInput
                    value={asset.version}
                    onChange={(e) => updateAsset(index, { version: e.target.value })}
                    placeholder="版本（可选，如 1.24.0）"
                  />
                </div>
                <TextInput
                  value={asset.banner}
                  onChange={(e) => updateAsset(index, { banner: e.target.value })}
                  placeholder="Banner / HTTP Title（可选，HTTP 服务填页面 title）"
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}
