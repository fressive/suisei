import { useEffect, useState } from "react";
import {
  api,
  type CheckerKind,
  type Project,
  type ProjectSettings,
  type SettingsResponse,
} from "../api.ts";
import { Button, ConfirmModal, Field, Modal, Select, TextArea, TextInput } from "./ui.tsx";

interface ProjectModalProps {
  open: boolean;
  project: Project | null; // null = create mode, non-null = edit/settings mode
  taskCount?: number;
  settingsMeta: SettingsResponse | null;
  onClose: () => void;
  onSaved: (project: Project, isNew: boolean) => void;
  onDeleted: (projectId: string) => void;
}

export function ProjectModal({
  open,
  project,
  taskCount = 0,
  settingsMeta,
  onClose,
  onSaved,
  onDeleted,
}: ProjectModalProps): React.ReactElement | null {
  const isEdit = project !== null;
  const [tab, setTab] = useState<"general" | "defaults">("general");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState("");
  const [defaultCheckerKind, setDefaultCheckerKind] = useState<CheckerKind>("manual");
  const [defaultCheckerName, setDefaultCheckerName] = useState("");
  const [defaultCriteria, setDefaultCriteria] = useState("");
  const [agentModel, setAgentModel] = useState("");
  const [plannerModel, setPlannerModel] = useState("");
  const [judgeModel, setJudgeModel] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab("general");
    setError(null);
    setConfirmDelete(false);
    if (project) {
      setTitle(project.title);
      setDescription(project.description ?? "");
      setScope(project.settings.scope ?? "");
      setDefaultCheckerKind(project.settings.defaultCheckerKind ?? "manual");
      setDefaultCheckerName(project.settings.defaultCheckerName ?? "");
      setDefaultCriteria(project.settings.defaultCriteria ?? "");
      setAgentModel(project.settings.agentModel ?? "");
      setPlannerModel(project.settings.plannerModel ?? "");
      setJudgeModel(project.settings.judgeModel ?? "");
    } else {
      setTitle("");
      setDescription("");
      setScope("");
      setDefaultCheckerKind("manual");
      setDefaultCheckerName("");
      setDefaultCriteria("");
      setAgentModel("");
      setPlannerModel("");
      setJudgeModel("");
    }
  }, [open, project]);

  const availableCheckers =
    defaultCheckerKind === "programmatic"
      ? (settingsMeta?.checkers.programmatic ?? [])
      : defaultCheckerKind === "llm"
        ? (settingsMeta?.checkers.llm ?? [])
        : [];

  const handleSave = async (): Promise<void> => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("请输入项目名称");
      return;
    }

    const nextSettings: ProjectSettings = {
      scope: scope.trim(),
      defaultCheckerKind,
      defaultCheckerName: defaultCheckerKind === "manual" ? "" : defaultCheckerName.trim(),
      defaultCriteria: defaultCriteria.trim(),
      agentModel: agentModel.trim(),
      plannerModel: plannerModel.trim(),
      judgeModel: judgeModel.trim(),
    };

    setSaving(true);
    setError(null);
    try {
      if (project) {
        const updated = await api.updateProject(project.id, {
          title: trimmedTitle,
          description: description.trim(),
          settings: nextSettings,
        });
        onSaved(updated, false);
      } else {
        const created = await api.createProject({
          title: trimmedTitle,
          description: description.trim(),
          settings: nextSettings,
        });
        onSaved(created, true);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!project) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteProject(project.id);
      setConfirmDelete(false);
      onDeleted(project.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        title={isEdit ? `项目设置 · ${project.title}` : "新建项目"}
        subtitle={
          isEdit
            ? `项目 ID: ${project.id} · 创建于 ${new Date(project.createdAt).toLocaleString("zh-CN")}`
            : "项目代表一场比赛或一次渗透测试，可包含多个任务与共享资产"
        }
        widthClass="max-w-xl"
        onClose={onClose}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {isEdit && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => setConfirmDelete(true)}
                  disabled={saving || deleting}
                >
                  删除项目
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={onClose} disabled={saving}>
                取消
              </Button>
              <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
                {saving ? "保存中…" : isEdit ? "保存设置" : "创建项目"}
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {error && (
            <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
              {error}
            </div>
          )}

          <div className="flex gap-1 border-b border-[var(--color-border)] pb-2">
            <button
              type="button"
              onClick={() => setTab("general")}
              className={`cursor-pointer rounded px-2.5 py-1 text-xs transition-colors ${
                tab === "general"
                  ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              基本信息与范围
            </button>
            <button
              type="button"
              onClick={() => setTab("defaults")}
              className={`cursor-pointer rounded px-2.5 py-1 text-xs transition-colors ${
                tab === "defaults"
                  ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
                  : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
              }`}
            >
              默认判定与模型覆盖
            </button>
          </div>

          {tab === "general" ? (
            <div className="space-y-3">
              <Field label="项目名称" required>
                <TextInput
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：CTF 2026 / 某内网渗透测试"
                  autoFocus
                />
              </Field>

              <Field label="项目描述">
                <TextArea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="简要说明项目背景或目标"
                />
              </Field>

              <Field
                label="测试范围与约束 (Scope)"
                hint="记录允许测试的网段、域名、排除项或比赛规则备注"
              >
                <TextArea
                  rows={3}
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                  placeholder="例如：仅限 10.10.0.0/24 与 *.target.local；禁止 DoS 测试"
                />
              </Field>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  新建任务默认 Goal 配置
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="默认 Checker 类型">
                    <Select
                      value={defaultCheckerKind}
                      onChange={(e) => {
                        const next = e.target.value as CheckerKind;
                        setDefaultCheckerKind(next);
                        if (next === "llm" && !defaultCheckerName) {
                          setDefaultCheckerName("default");
                        }
                      }}
                    >
                      <option value="manual">manual (人工确认)</option>
                      <option value="programmatic">programmatic (程序化)</option>
                      <option value="llm">llm (独立 LLM 评判)</option>
                    </Select>
                  </Field>

                  <Field label="默认 Checker 名称">
                    <TextInput
                      value={defaultCheckerKind === "manual" ? "" : defaultCheckerName}
                      disabled={defaultCheckerKind === "manual"}
                      list="project-checker-options"
                      onChange={(e) => setDefaultCheckerName(e.target.value)}
                      placeholder={
                        defaultCheckerKind === "manual"
                          ? "人工类型无需名称"
                          : (availableCheckers[0] ?? "例如 ctf-submit / default")
                      }
                    />
                    <datalist id="project-checker-options">
                      {availableCheckers.map((name) => (
                        <option key={name} value={name} />
                      ))}
                    </datalist>
                  </Field>
                </div>

                <div className="mt-2.5">
                  <Field
                    label="默认判定标准 (Criteria)"
                    hint="使用 LLM 评判时建议填写明确标准，防止评判者附和"
                  >
                    <TextArea
                      rows={2}
                      value={defaultCriteria}
                      onChange={(e) => setDefaultCriteria(e.target.value)}
                      placeholder="例如：存在可复现的 flag{...} 或成功执行 id 命令的证据"
                    />
                  </Field>
                </div>
              </div>

              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  项目级模型覆盖（留空则继承全局系统设置）
                </div>
                <div className="space-y-2.5">
                  <Field label="探索 Agent 模型 (agentModel)">
                    <TextInput
                      value={agentModel}
                      onChange={(e) => setAgentModel(e.target.value)}
                      placeholder={
                        settingsMeta?.runtime.agentModel
                          ? `继承全局: ${settingsMeta.runtime.agentModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                  <Field label="主控 Planner 模型 (plannerModel)">
                    <TextInput
                      value={plannerModel}
                      onChange={(e) => setPlannerModel(e.target.value)}
                      placeholder={
                        settingsMeta?.runtime.plannerModel
                          ? `继承全局: ${settingsMeta.runtime.plannerModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                  <Field
                    label="独立评判 Judge 模型 (judgeModel)"
                    hint="建议与探索 Agent 使用不同 provider，确保评判独立性"
                  >
                    <TextInput
                      value={judgeModel}
                      onChange={(e) => setJudgeModel(e.target.value)}
                      placeholder={
                        settingsMeta?.runtime.judgeModel
                          ? `继承全局: ${settingsMeta.runtime.judgeModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                </div>
              </div>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmModal
        open={confirmDelete}
        title="删除项目"
        message={`确定要删除项目“${project?.title ?? ""}”吗？这将永久删除其下 ${taskCount} 个任务、所有 Fact 图谱及项目资产，且无法恢复。`}
        confirmLabel="确认删除项目"
        busy={deleting}
        onConfirm={() => void handleDelete()}
        onClose={() => setConfirmDelete(false)}
      />
    </>
  );
}
