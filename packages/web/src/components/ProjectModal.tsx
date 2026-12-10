import { useEffect, useState } from "react";
import {
  api,
  type CheckerKind,
  type ModelCatalogResponse,
  type PlatformSyncResult,
  type PossibilitySelectionMode,
  type Project,
  type ProjectSettings,
  type SettingsResponse,
} from "../api.ts";
import { ModelInput, UnifiedModelBar } from "./ModelPicker.tsx";
import { Button, ConfirmModal, Field, Modal, Select, TextArea, TextInput } from "./ui.tsx";

interface ProjectModalProps {
  open: boolean;
  project: Project | null; // null = create mode, non-null = edit/settings mode
  taskCount?: number;
  settingsMeta: SettingsResponse | null;
  modelCatalog?: ModelCatalogResponse | null;
  onClose: () => void;
  onSaved: (project: Project, isNew: boolean) => void;
  onSynced?: (result: PlatformSyncResult) => void;
  onExport?: (project: Project) => void;
  onDeleted: (projectId: string) => void;
}

export function ProjectModal({
  open,
  project,
  taskCount = 0,
  settingsMeta,
  modelCatalog = null,
  onClose,
  onSaved,
  onSynced,
  onExport,
  onDeleted,
}: ProjectModalProps): React.ReactElement | null {
  const [createdInSession, setCreatedInSession] = useState<Project | null>(null);
  const effectiveProject = project ?? createdInSession;
  const isEdit = project !== null;

  const [tab, setTab] = useState<"general" | "platform" | "defaults">("general");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [scope, setScope] = useState("");
  const [defaultCheckerKind, setDefaultCheckerKind] = useState<CheckerKind>("manual");
  const [defaultCheckerName, setDefaultCheckerName] = useState("");
  const [defaultCriteria, setDefaultCriteria] = useState("");
  const [agentModel, setAgentModel] = useState("");
  const [agentModelLow, setAgentModelLow] = useState("");
  const [agentModelMedium, setAgentModelMedium] = useState("");
  const [agentModelHigh, setAgentModelHigh] = useState("");
  const [plannerModel, setPlannerModel] = useState("");
  const [supervisorModel, setSupervisorModel] = useState("");
  const [judgeModel, setJudgeModel] = useState("");
  const [visionModel, setVisionModel] = useState("");
  const [autoReportEnabled, setAutoReportEnabled] = useState(false);
  const [reportTemplate, setReportTemplate] = useState("");
  const [loadingDefaultTemplate, setLoadingDefaultTemplate] = useState(false);

  // Platform plugin state
  const [platformKind, setPlatformKind] = useState("none");
  const [platformBaseUrl, setPlatformBaseUrl] = useState("");
  const [platformToken, setPlatformToken] = useState("");
  const [platformTeamId, setPlatformTeamId] = useState("");
  const [platformMaxContainers, setPlatformMaxContainers] = useState("");
  const [softTimeBudgetMinutes, setSoftTimeBudgetMinutes] = useState("");
  const [hardTimeBudgetMinutes, setHardTimeBudgetMinutes] = useState("");
  const [softCostBudgetUsd, setSoftCostBudgetUsd] = useState("");
  const [hardCostBudgetUsd, setHardCostBudgetUsd] = useState("");
  const [softTokenBudgetM, setSoftTokenBudgetM] = useState("");
  const [hardTokenBudgetM, setHardTokenBudgetM] = useState("");
  const [possibilitySelectionMode, setPossibilitySelectionMode] = useState<"" | PossibilitySelectionMode>("");
  const [autoHintAfterMinutes, setAutoHintAfterMinutes] = useState("");
  const [autoHintAfterRounds, setAutoHintAfterRounds] = useState("");
  const [autoHintAfterTokensM, setAutoHintAfterTokensM] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [syncOnCreate, setSyncOnCreate] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCreatedInSession(null);
    setTab("general");
    setError(null);
    setSyncMessage(null);
    setConfirmDelete(false);
    setShowToken(false);
    setPlatformToken("");
    setSyncOnCreate(true);

    if (project) {
      setTitle(project.title);
      setDescription(project.description ?? "");
      setScope(project.settings.scope ?? "");
      setDefaultCheckerKind(project.settings.defaultCheckerKind ?? "manual");
      setDefaultCheckerName(project.settings.defaultCheckerName ?? "");
      setDefaultCriteria(project.settings.defaultCriteria ?? "");
      setAgentModel(project.settings.agentModel ?? "");
      setAgentModelLow(project.settings.agentModelLow ?? "");
      setAgentModelMedium(project.settings.agentModelMedium ?? "");
      setAgentModelHigh(project.settings.agentModelHigh ?? "");
      setPlannerModel(project.settings.plannerModel ?? "");
      setSupervisorModel(project.settings.supervisorModel ?? "");
      setJudgeModel(project.settings.judgeModel ?? "");
      setVisionModel(project.settings.visionModel ?? "");
      setAutoReportEnabled(Boolean(project.settings.autoReportEnabled));
      setReportTemplate(project.settings.reportTemplate ?? "");
      setPlatformKind(project.settings.platform?.kind ?? "none");
      setPlatformBaseUrl(project.settings.platform?.baseUrl ?? "");
      setPlatformTeamId(project.settings.platform?.teamId ?? "");
      setPlatformMaxContainers(
        project.settings.platform?.maxContainers !== undefined &&
          project.settings.platform?.maxContainers !== null
          ? String(project.settings.platform.maxContainers)
          : "",
      );
      const softTimeVal =
        project.settings.softTimeBudgetMinutes ?? project.settings.taskTimeBudgetMinutes;
      setSoftTimeBudgetMinutes(
        softTimeVal !== undefined && softTimeVal !== null ? String(softTimeVal) : "",
      );
      setHardTimeBudgetMinutes(
        project.settings.hardTimeBudgetMinutes !== undefined &&
          project.settings.hardTimeBudgetMinutes !== null
          ? String(project.settings.hardTimeBudgetMinutes)
          : "",
      );
      setSoftCostBudgetUsd(
        project.settings.softCostBudgetUsd !== undefined &&
          project.settings.softCostBudgetUsd !== null
          ? String(project.settings.softCostBudgetUsd)
          : "",
      );
      const hardCostVal =
        project.settings.hardCostBudgetUsd ?? project.settings.taskCostBudgetUsd;
      setHardCostBudgetUsd(
        hardCostVal !== undefined && hardCostVal !== null ? String(hardCostVal) : "",
      );
      setSoftTokenBudgetM(
        project.settings.softTokenBudgetM !== undefined &&
          project.settings.softTokenBudgetM !== null
          ? String(project.settings.softTokenBudgetM)
          : "",
      );
      const hardTokenVal =
        project.settings.hardTokenBudgetM ?? project.settings.taskTokenBudgetM;
      setHardTokenBudgetM(
        hardTokenVal !== undefined && hardTokenVal !== null ? String(hardTokenVal) : "",
      );
      setPossibilitySelectionMode(project.settings.possibilitySelectionMode ?? "");
      setAutoHintAfterMinutes(
        project.settings.autoHintAfterMinutes !== undefined &&
          project.settings.autoHintAfterMinutes !== null
          ? String(project.settings.autoHintAfterMinutes)
          : "",
      );
      setAutoHintAfterRounds(
        project.settings.autoHintAfterRounds !== undefined &&
          project.settings.autoHintAfterRounds !== null
          ? String(project.settings.autoHintAfterRounds)
          : "",
      );
      setAutoHintAfterTokensM(
        project.settings.autoHintAfterTokensM !== undefined &&
          project.settings.autoHintAfterTokensM !== null
          ? String(project.settings.autoHintAfterTokensM)
          : "",
      );
    } else {
      setTitle("");
      setDescription("");
      setScope("");
      setDefaultCheckerKind("manual");
      setDefaultCheckerName("");
      setDefaultCriteria("");
      setAgentModel("");
      setAgentModelLow("");
      setAgentModelMedium("");
      setAgentModelHigh("");
      setPlannerModel("");
      setSupervisorModel("");
      setJudgeModel("");
      setVisionModel("");
      setAutoReportEnabled(false);
      setReportTemplate("");
      setPlatformKind("none");
      setPlatformBaseUrl("");
      setPlatformTeamId("");
      setPlatformMaxContainers("");
      setSoftTimeBudgetMinutes("");
      setHardTimeBudgetMinutes("");
      setSoftCostBudgetUsd("");
      setHardCostBudgetUsd("");
      setSoftTokenBudgetM("");
      setHardTokenBudgetM("");
      setPossibilitySelectionMode("");
      setAutoHintAfterMinutes("");
      setAutoHintAfterRounds("");
      setAutoHintAfterTokensM("");
    }
  }, [open, project]);

  const providers = settingsMeta?.plugins.providers ?? [];
  const selectedProvider = providers.find((p) => p.kind === platformKind) ?? null;
  const savedPlatform = effectiveProject?.settings.platform;
  const hasSavedTokenForKind = Boolean(
    savedPlatform?.hasToken && savedPlatform.kind === platformKind,
  );

  const availableCheckers =
    defaultCheckerKind === "programmatic"
      ? (settingsMeta?.checkers.programmatic ?? [])
      : defaultCheckerKind === "llm"
        ? (settingsMeta?.checkers.llm ?? [])
        : [];

  const buildSettingsPayload = (): ProjectSettings => {
    const parseOptionalThreshold = (
      raw: string,
      label: string,
      integerOnly = false,
      invalidTab: "general" | "platform" | "defaults" = "platform",
    ): number | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0 || (integerOnly && !Number.isInteger(num))) {
        setTab(invalidTab);
        throw new Error(
          integerOnly ? `${label}需为 >= 0 的整数（留空继承全局）` : `${label}需为 >= 0 的数字（留空继承全局）`,
        );
      }
      return num;
    };

    const base: ProjectSettings = {
      scope: scope.trim(),
      defaultCheckerKind,
      defaultCheckerName: defaultCheckerKind === "manual" ? "" : defaultCheckerName.trim(),
      defaultCriteria: defaultCriteria.trim(),
      agentModel: agentModel.trim(),
      agentModelLow: agentModelLow.trim(),
      agentModelMedium: agentModelMedium.trim(),
      agentModelHigh: agentModelHigh.trim(),
      plannerModel: plannerModel.trim(),
      supervisorModel: supervisorModel.trim(),
      judgeModel: judgeModel.trim(),
      visionModel: visionModel.trim(),
      autoReportEnabled,
      reportTemplate: reportTemplate.trim(),
      softTimeBudgetMinutes: parseOptionalThreshold(
        softTimeBudgetMinutes,
        "软时间预算 (分钟)",
        false,
        "defaults",
      ),
      hardTimeBudgetMinutes: parseOptionalThreshold(
        hardTimeBudgetMinutes,
        "硬时间上限 (分钟)",
        false,
        "defaults",
      ),
      softCostBudgetUsd: parseOptionalThreshold(
        softCostBudgetUsd,
        "软 Cost 预算 ($ USD)",
        false,
        "defaults",
      ),
      hardCostBudgetUsd: parseOptionalThreshold(
        hardCostBudgetUsd,
        "硬 Cost 上限 ($ USD)",
        false,
        "defaults",
      ),
      softTokenBudgetM: parseOptionalThreshold(
        softTokenBudgetM,
        "软 Token 预算 (M)",
        false,
        "defaults",
      ),
      hardTokenBudgetM: parseOptionalThreshold(
        hardTokenBudgetM,
        "硬 Token 上限 (M)",
        false,
        "defaults",
      ),
      possibilitySelectionMode: possibilitySelectionMode || null,
      autoHintAfterMinutes: parseOptionalThreshold(
        autoHintAfterMinutes,
        "自动获取提示分钟数",
        false,
      ),
      autoHintAfterRounds: parseOptionalThreshold(
        autoHintAfterRounds,
        "自动获取提示轮数",
        true,
      ),
      autoHintAfterTokensM: parseOptionalThreshold(
        autoHintAfterTokensM,
        "自动获取提示 Token 数 (M)",
        false,
      ),
    };

    if (platformKind === "none") {
      base.platform = { kind: "none", baseUrl: "" };
    } else {
      let parsedMaxContainers: number | null = null;
      if (platformMaxContainers.trim()) {
        const num = Number(platformMaxContainers.trim());
        if (!Number.isFinite(num) || num < 1) {
          setTab("platform");
          throw new Error("项目远程容器并发上限需为 >= 1 的整数");
        }
        parsedMaxContainers = Math.floor(num);
      }
      base.platform = {
        kind: platformKind,
        baseUrl: platformBaseUrl.trim(),
        ...(platformToken.trim() ? { token: platformToken.trim() } : {}),
        teamId: platformTeamId.trim(),
        maxContainers: parsedMaxContainers,
      };
    }
    return base;
  };

  const persistProject = async (): Promise<{ saved: Project; isNew: boolean }> => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setTab("general");
      throw new Error("请输入项目名称");
    }

    const nextSettings = buildSettingsPayload();
    if (effectiveProject) {
      const updated = await api.updateProject(effectiveProject.id, {
        title: trimmedTitle,
        description: description.trim(),
        settings: nextSettings,
      });
      if (!project) {
        setCreatedInSession(updated);
      }
      onSaved(updated, false);
      return { saved: updated, isNew: false };
    }

    const created = await api.createProject({
      title: trimmedTitle,
      description: description.trim(),
      settings: nextSettings,
    });
    setCreatedInSession(created);
    onSaved(created, true);
    return { saved: created, isNew: true };
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setSyncMessage(null);
    try {
      const shouldSyncImmediately = !effectiveProject && platformKind !== "none" && syncOnCreate;
      if (shouldSyncImmediately) {
        if (!platformBaseUrl.trim() || (!platformToken.trim() && !hasSavedTokenForKind)) {
          setTab("platform");
          throw new Error("勾选“立即从平台拉取任务”时，需要填写平台 API 地址和 Token");
        }
      }

      const { saved } = await persistProject();

      if (shouldSyncImmediately) {
        setSyncing(true);
        const syncResult = await api.syncProjectPlatform(saved.id, {
          kind: platformKind,
          baseUrl: platformBaseUrl.trim(),
          ...(platformToken.trim() ? { token: platformToken.trim() } : {}),
          ...(platformTeamId.trim() ? { teamId: platformTeamId.trim() } : {}),
        });
        onSaved(syncResult.project, false);
        onSynced?.(syncResult);
      }

      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
      setSyncing(false);
    }
  };

  const handleSyncNow = async (): Promise<void> => {
    if (platformKind === "none") {
      setError("请先选择一个平台插件");
      return;
    }
    if (!platformBaseUrl.trim() || (!platformToken.trim() && !hasSavedTokenForKind)) {
      setError("请填写平台 API 地址和 Token");
      return;
    }

    setSyncing(true);
    setError(null);
    setSyncMessage(null);
    try {
      const { saved } = await persistProject();
      const syncResult = await api.syncProjectPlatform(saved.id, {
        kind: platformKind,
        baseUrl: platformBaseUrl.trim(),
        ...(platformToken.trim() ? { token: platformToken.trim() } : {}),
        ...(platformTeamId.trim() ? { teamId: platformTeamId.trim() } : {}),
      });
      setPlatformToken("");
      if (!project) {
        setCreatedInSession(syncResult.project);
      }
      onSaved(syncResult.project, false);
      onSynced?.(syncResult);
      setSyncMessage(
        `同步成功：共拉取 ${syncResult.fetched} 个题目（新建 ${syncResult.created}，已存在 ${syncResult.existing}，新增 ${syncResult.assetsAdded} 资产 / ${syncResult.factsAdded} 事实）`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSyncing(false);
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
        title={
          isEdit || createdInSession ? `项目设置 · ${effectiveProject?.title ?? title}` : "新建项目"
        }
        subtitle={
          effectiveProject
            ? `项目 ID: ${effectiveProject.id} · 创建于 ${new Date(effectiveProject.createdAt).toLocaleString("zh-CN")}`
            : "项目可本地创建，也可绑定 CTF / Benchmark 平台插件一键同步题目"
        }
        widthClass="max-w-3xl"
        onClose={onClose}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {isEdit && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => setConfirmDelete(true)}
                  disabled={saving || syncing || deleting}
                >
                  删除项目
                </Button>
              )}
              {effectiveProject && onExport && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onExport(effectiveProject)}
                  disabled={saving || syncing || deleting}
                >
                  导出备份
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={onClose} disabled={saving || syncing}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSave()}
                disabled={saving || syncing}
              >
                {saving || syncing
                  ? syncing
                    ? "保存并同步中…"
                    : "保存中…"
                  : effectiveProject
                    ? "保存设置"
                    : platformKind !== "none" && syncOnCreate
                      ? "创建并同步题目"
                      : "创建项目"}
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

          {syncMessage && (
            <div className="rounded border border-[var(--color-ok)]/50 bg-[var(--color-ok)]/15 px-3 py-2 text-xs text-[var(--color-ok)]">
              {syncMessage}
            </div>
          )}

          <div className="flex gap-1 border-b border-[var(--color-border)] pb-2">
            <ProjectTabButton
              active={tab === "general"}
              onClick={() => setTab("general")}
              label="基本信息与范围"
            />
            <ProjectTabButton
              active={tab === "platform"}
              onClick={() => setTab("platform")}
              label="平台插件与同步"
              badge={platformKind !== "none" ? platformKind : undefined}
            />
            <ProjectTabButton
              active={tab === "defaults"}
              onClick={() => setTab("defaults")}
              label="默认判定与模型覆盖"
            />
          </div>

          {tab === "general" && (
            <div className="space-y-3">
              <Field label="项目名称" required>
                <TextInput
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：TSec 2026 / CTF 比赛 / 某内网渗透测试"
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
          )}

          {tab === "platform" && (
            <div className="space-y-3">
              <Field
                label="平台插件类型"
                hint="绑定平台后可直接同步题目、挂载专属 Flag Checker，并支持靶场容器控制"
              >
                <Select
                  value={platformKind}
                  onChange={(e) => {
                    const nextKind = e.target.value;
                    setPlatformKind(nextKind);
                    setSyncMessage(null);
                    if (nextKind === "none") {
                      setPlatformToken("");
                    }
                  }}
                >
                  <option value="none">不使用平台插件（仅手动创建任务）</option>
                  {providers.map((provider) => (
                    <option key={provider.kind} value={provider.kind}>
                      {provider.label} ({provider.kind})
                    </option>
                  ))}
                  {platformKind !== "none" && !selectedProvider && (
                    <option value={platformKind}>{platformKind} (未在当前服务注册)</option>
                  )}
                </Select>
              </Field>

              {providers.length === 0 && (
                <div className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-3 py-2 text-[11px] text-[var(--color-warn)]">
                  当前后端实例未注册平台 Provider（通过 `suisei serve` 启动时会自动注册内置插件）。
                </div>
              )}

              {platformKind !== "none" && (
                <div className="space-y-3 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
                  {selectedProvider && (
                    <div className="space-y-1.5 border-b border-[var(--color-border)] pb-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--color-text)]">
                          {selectedProvider.label}
                        </span>
                        <div className="flex flex-wrap gap-1 font-mono text-[9px]">
                          {selectedProvider.checkerName && (
                            <span className="rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 px-1.5 py-0.5 text-[var(--color-accent)]">
                              checker: {selectedProvider.checkerName}
                            </span>
                          )}
                          {selectedProvider.supportsContainer && (
                            <span className="rounded border border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 px-1.5 py-0.5 text-[var(--color-ok)]">
                              支持容器启停
                            </span>
                          )}
                          {selectedProvider.supportsHint && (
                            <span className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-1.5 py-0.5 text-[var(--color-warn)]">
                              支持提示获取
                            </span>
                          )}
                        </div>
                      </div>
                      {selectedProvider.description && (
                        <p className="text-[11px] text-[var(--color-muted)]">
                          {selectedProvider.description}
                        </p>
                      )}
                    </div>
                  )}

                  <Field label="平台 API 地址 (Base URL)" required>
                    <TextInput
                      value={platformBaseUrl}
                      onChange={(e) => setPlatformBaseUrl(e.target.value)}
                      placeholder={
                        platformKind === "tsec-benchmark"
                          ? "例如：https://benchmark.example.com"
                          : "例如：https://ctf.example.com/api"
                      }
                    />
                  </Field>

                  <Field
                    label={hasSavedTokenForKind ? "访问凭据 (Token · 已保存)" : "访问凭据 (Token)"}
                    hint={
                      hasSavedTokenForKind
                        ? "服务器已保存凭据；留空将保留原 Token，输入新值可覆盖。"
                        : "TSec Benchmark 对应 BENCHMARK_TOKEN，CTF 对应 Bearer Token。"
                    }
                  >
                    <div className="flex gap-1.5">
                      <TextInput
                        type={showToken ? "text" : "password"}
                        value={platformToken}
                        onChange={(e) => setPlatformToken(e.target.value)}
                        placeholder={
                          hasSavedTokenForKind ? "已保存凭据（留空保持不变）" : "输入平台访问 Token"
                        }
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setShowToken((prev) => !prev)}
                      >
                        {showToken ? "隐藏" : "显示"}
                      </Button>
                    </div>
                  </Field>

                  {selectedProvider?.supportsTeamId && (
                    <Field label="Team ID（可选）">
                      <TextInput
                        value={platformTeamId}
                        onChange={(e) => setPlatformTeamId(e.target.value)}
                        placeholder="多队伍竞赛时可选填 team_id"
                      />
                    </Field>
                  )}

                  {selectedProvider?.supportsContainer && (
                    <Field
                      label="该项目远程容器并发上限（可选）"
                      hint="留空继承全局自动调度设置；设置后同时受全局含远程上限与平台最大容器数约束"
                    >
                      <TextInput
                        type="number"
                        min={1}
                        value={platformMaxContainers}
                        onChange={(e) => setPlatformMaxContainers(e.target.value)}
                        placeholder={
                          settingsMeta?.runtime.platformMaxContainers
                            ? `继承全局上限 (含远程 ${settingsMeta.runtime.maxConcurrentRemoteTasks} / 平台 ${settingsMeta.runtime.platformMaxContainers})`
                            : "留空继承全局"
                        }
                      />
                    </Field>
                  )}

                  {selectedProvider?.supportsHint !== false && (
                    <div className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 p-2.5">
                      <div className="text-[11px] font-medium text-[var(--color-text)]">
                        自动获取提示覆盖配置（留空继承全局系统设置，填 0 表示在本项目中关闭）
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <Field label="超过分钟数 (分钟)">
                          <TextInput
                            type="number"
                            min={0}
                            step="any"
                            value={autoHintAfterMinutes}
                            onChange={(e) => setAutoHintAfterMinutes(e.target.value)}
                            placeholder={
                              settingsMeta?.runtime.autoHintAfterMinutes
                                ? `继承全局: ${settingsMeta.runtime.autoHintAfterMinutes} 分钟`
                                : "继承全局 (关闭)"
                            }
                          />
                        </Field>
                        <Field label="超过轮数 (轮)">
                          <TextInput
                            type="number"
                            min={0}
                            step={1}
                            value={autoHintAfterRounds}
                            onChange={(e) => setAutoHintAfterRounds(e.target.value)}
                            placeholder={
                              settingsMeta?.runtime.autoHintAfterRounds
                                ? `继承全局: ${settingsMeta.runtime.autoHintAfterRounds} 轮`
                                : "继承全局 (关闭)"
                            }
                          />
                        </Field>
                        <Field label="超过 Token (M)">
                          <TextInput
                            type="number"
                            min={0}
                            step="any"
                            value={autoHintAfterTokensM}
                            onChange={(e) => setAutoHintAfterTokensM(e.target.value)}
                            placeholder={
                              settingsMeta?.runtime.autoHintAfterTokensM
                                ? `继承全局: ${settingsMeta.runtime.autoHintAfterTokensM} M`
                                : "继承全局 (关闭)"
                            }
                          />
                        </Field>
                      </div>
                    </div>
                  )}

                  {!effectiveProject ? (
                    <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-[var(--color-text)]">
                      <input
                        type="checkbox"
                        checked={syncOnCreate}
                        onChange={(e) => setSyncOnCreate(e.target.checked)}
                        className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                      />
                      <span>创建项目后立即从平台拉取题目、目标 Checker 与初始资产</span>
                    </label>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] pt-2.5">
                      <div className="font-mono text-[10px] text-[var(--color-muted)]">
                        {savedPlatform?.lastSyncedAt
                          ? `上次同步: ${new Date(savedPlatform.lastSyncedAt).toLocaleString("zh-CN")}`
                          : "尚未同步题目"}
                      </div>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void handleSyncNow()}
                        disabled={syncing || saving}
                      >
                        {syncing ? "同步中…" : "保存配置并同步题目"}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === "defaults" && (
            <div className="space-y-3">
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  新建任务默认 Goal 配置
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                          : (availableCheckers[0] ?? "例如 tsec-submit / ctf-submit / default")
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

              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3.5">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-[var(--color-text)]">
                      项目级预算与 Possibility 调度策略
                    </div>
                    <div className="text-[10px] text-[var(--color-muted)]">
                      留空继承全局系统设置，数值填 0 表示在本项目中禁用对应预算限制
                    </div>
                  </div>
                </div>

                <div className="space-y-3">
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-[var(--color-text)]">
                      软预算（超出且队列有等待时转为 active 重新入列）
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <Field label="软时间预算 (分钟)" hint="单轮活跃运行时间软上限">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={softTimeBudgetMinutes}
                          onChange={(e) => setSoftTimeBudgetMinutes(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.softTimeBudgetMinutes
                              ? `继承全局: ${settingsMeta.runtime.softTimeBudgetMinutes}m`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                      <Field label="软 Cost 预算 ($)" hint="单轮费用软上限 ($)">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={softCostBudgetUsd}
                          onChange={(e) => setSoftCostBudgetUsd(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.softCostBudgetUsd
                              ? `继承全局: $${settingsMeta.runtime.softCostBudgetUsd}`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                      <Field label="软 Token 预算 (M)" hint="单轮百万 Token 软上限">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={softTokenBudgetM}
                          onChange={(e) => setSoftTokenBudgetM(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.softTokenBudgetM
                              ? `继承全局: ${settingsMeta.runtime.softTokenBudgetM}M`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 text-[11px] font-medium text-[var(--color-text)]">
                      硬预算（累计超出即强制停止并设为 stopped）
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <Field label="硬时间上限 (分钟)" hint="任务累计活跃时间硬上限">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={hardTimeBudgetMinutes}
                          onChange={(e) => setHardTimeBudgetMinutes(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.hardTimeBudgetMinutes
                              ? `继承全局: ${settingsMeta.runtime.hardTimeBudgetMinutes}m`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                      <Field label="硬 Cost 上限 ($)" hint="任务累计费用硬上限 ($)">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={hardCostBudgetUsd}
                          onChange={(e) => setHardCostBudgetUsd(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.hardCostBudgetUsd
                              ? `继承全局: $${settingsMeta.runtime.hardCostBudgetUsd}`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                      <Field label="硬 Token 上限 (M)" hint="任务累计百万 Token 硬上限">
                        <TextInput
                          type="number"
                          min={0}
                          step="any"
                          value={hardTokenBudgetM}
                          onChange={(e) => setHardTokenBudgetM(e.target.value)}
                          placeholder={
                            settingsMeta?.runtime.hardTokenBudgetM
                              ? `继承全局: ${settingsMeta.runtime.hardTokenBudgetM}M`
                              : "继承全局 (不限制)"
                          }
                        />
                      </Field>
                    </div>
                  </div>
                </div>

                <div className="mt-3">
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                    Possibility 派发选择方式
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        {
                          value: "",
                          label: "继承全局",
                          sub:
                            (settingsMeta?.runtime.possibilitySelectionMode ?? "llm") ===
                            "programmatic_cost"
                              ? "当前全局: A* 最小 Cost"
                              : "当前全局: LLM 直接选择",
                        },
                        {
                          value: "llm",
                          label: "LLM 直接选择",
                          sub: "按 Planner plan.dispatch",
                        },
                        {
                          value: "programmatic_cost",
                          label: "A* 最小 Cost 优先",
                          sub: "清单权重 + 历史惩罚排序",
                        },
                      ] as const
                    ).map((opt) => {
                      const active = possibilitySelectionMode === opt.value;
                      return (
                        <button
                          key={opt.value || "inherit"}
                          type="button"
                          onClick={() => setPossibilitySelectionMode(opt.value)}
                          className={`cursor-pointer rounded-md border px-2.5 py-2 text-left transition-all ${
                            active
                              ? "border-[var(--color-accent)] bg-[var(--color-accent)]/12 text-[var(--color-text)]"
                              : "border-[var(--color-border)] bg-[var(--color-panel-2)]/35 text-[var(--color-muted)] hover:border-[var(--color-muted)]/60 hover:text-[var(--color-text)]"
                          }`}
                        >
                          <div className="text-[11px] font-medium text-[var(--color-text)]">
                            {opt.label}
                          </div>
                          <div className="text-[10px] text-[var(--color-muted)]">{opt.sub}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/60 p-3.5">
                <div className="mb-2.5 text-xs font-medium text-[var(--color-text)]">
                  项目级模型覆盖（留空则继承全局系统设置）
                </div>
                <UnifiedModelBar
                  catalog={modelCatalog}
                  disabled={saving}
                  title="一键设置项目 5 个角色模型"
                  hint="选择一个模型一键填充本项目全部 5 个角色覆盖"
                  onApplyAll={(model) => {
                    setAgentModel(model);
                    setPlannerModel(model);
                    setSupervisorModel(model);
                    setJudgeModel(model);
                    setVisionModel(model);
                  }}
                  onClearAll={() => {
                    setAgentModel("");
                    setAgentModelLow("");
                    setAgentModelMedium("");
                    setAgentModelHigh("");
                    setPlannerModel("");
                    setSupervisorModel("");
                    setJudgeModel("");
                    setVisionModel("");
                  }}
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Field label="探索 Agent 模型 (agentModel)">
                    <ModelInput
                      value={agentModel}
                      onChange={setAgentModel}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.agentModel
                          ? `继承全局: ${settingsMeta.runtime.agentModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                  <Field label="低级探索模型 (agentModelLow)" hint="按实际难度分级覆盖">
                    <ModelInput
                      value={agentModelLow}
                      onChange={setAgentModelLow}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.agentModelLow
                          ? `继承全局: ${settingsMeta.runtime.agentModelLow}`
                          : "继承全局 / agentModel"
                      }
                    />
                  </Field>
                  <Field label="中级探索模型 (agentModelMedium)" hint="按实际难度分级覆盖">
                    <ModelInput
                      value={agentModelMedium}
                      onChange={setAgentModelMedium}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.agentModelMedium
                          ? `继承全局: ${settingsMeta.runtime.agentModelMedium}`
                          : "继承全局 / agentModel"
                      }
                    />
                  </Field>
                  <Field label="高级探索模型 (agentModelHigh)" hint="按实际难度分级覆盖">
                    <ModelInput
                      value={agentModelHigh}
                      onChange={setAgentModelHigh}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.agentModelHigh
                          ? `继承全局: ${settingsMeta.runtime.agentModelHigh}`
                          : "继承全局 / agentModel"
                      }
                    />
                  </Field>
                  <Field label="主控 Planner 模型 (plannerModel)">
                    <ModelInput
                      value={plannerModel}
                      onChange={setPlannerModel}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.plannerModel
                          ? `继承全局: ${settingsMeta.runtime.plannerModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                  <Field
                    label="监管 Supervisor 模型 (supervisorModel)"
                    hint="按需复核与停滞评估；留空继承全局/Planner"
                  >
                    <ModelInput
                      value={supervisorModel}
                      onChange={setSupervisorModel}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.supervisorModel
                          ? `继承全局: ${settingsMeta.runtime.supervisorModel}`
                          : "继承全局 / Planner"
                      }
                    />
                  </Field>
                  <Field
                    label="独立评判 Judge 模型 (judgeModel)"
                    hint="建议与探索模型使用不同 Provider"
                  >
                    <ModelInput
                      value={judgeModel}
                      onChange={setJudgeModel}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.judgeModel
                          ? `继承全局: ${settingsMeta.runtime.judgeModel}`
                          : "继承全局配置"
                      }
                    />
                  </Field>
                  <Field
                    label="独立视觉 Vision 模型 (visionModel)"
                    hint="供 inspect_image 工具调用；留空继承全局"
                  >
                    <ModelInput
                      value={visionModel}
                      onChange={setVisionModel}
                      catalog={modelCatalog}
                      placeholder={
                        settingsMeta?.runtime.visionModel
                          ? `继承全局: ${settingsMeta.runtime.visionModel}`
                          : "继承全局 / agentModel"
                      }
                    />
                  </Field>
                </div>
              </div>

              <div className="border-t border-[var(--color-border)] pt-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-[var(--color-text)]">
                      自动报告生成 (ReportAgent)
                    </div>
                    <div className="text-[11px] text-[var(--color-muted)]">
                      任务 finished 释放容器与调度占位后，自动沿 Goal 因果路径提炼 Markdown 报告。
                    </div>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)] px-2.5 py-1.5 text-xs text-[var(--color-text)]">
                    <input
                      type="checkbox"
                      checked={autoReportEnabled}
                      onChange={(e) => setAutoReportEnabled(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-[var(--color-border)] accent-[var(--color-accent)]"
                    />
                    <span>默认自动生成报告</span>
                  </label>
                </div>

                <Field
                  label="项目报告模板（Markdown，留空使用内置默认模板）"
                  hint="ReportAgent 会依据该模板的章节结构，严格结合 Goal 达成路径上的 Fact、Possibility 与工具证据生成报告。"
                >
                  <div className="mb-1.5 flex items-center gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={loadingDefaultTemplate}
                      onClick={async () => {
                        setLoadingDefaultTemplate(true);
                        try {
                          const res = await api.defaultReportTemplate();
                          setReportTemplate(res.template);
                        } catch (err) {
                          setError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setLoadingDefaultTemplate(false);
                        }
                      }}
                    >
                      {loadingDefaultTemplate ? "加载中…" : "填入默认模板"}
                    </Button>
                    {reportTemplate.trim().length > 0 && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setReportTemplate("")}
                      >
                        清空（恢复默认模板）
                      </Button>
                    )}
                  </div>
                  <TextArea
                    rows={8}
                    value={reportTemplate}
                    onChange={(e) => setReportTemplate(e.target.value)}
                    placeholder="留空时自动使用系统内置 Markdown 渗透/解题复盘模板…"
                    className="font-mono text-[11px]"
                  />
                </Field>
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

function ProjectTabButton({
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
      className={`inline-flex cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 text-xs transition-colors ${
        active
          ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
          : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
      }`}
    >
      <span>{label}</span>
      {badge && (
        <span className="rounded bg-[var(--color-accent)]/15 px-1 font-mono text-[9px] text-[var(--color-accent)]">
          {badge}
        </span>
      )}
    </button>
  );
}
