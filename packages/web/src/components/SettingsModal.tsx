import { useEffect, useState } from "react";
import {
  api,
  type ConcurrencyConfigImportResponse,
  type ConfigSectionId,
  type GlobalConfigImportResponse,
  type ModelCatalogResponse,
  type ModelConfigImportResponse,
  type PossibilitySelectionMode,
  type RuntimeSettings,
  type SchedulePolicy,
  type SettingsResponse,
  type ThinkingLevel,
} from "../api.ts";
import type { GraphLayoutName, UiPreferences } from "../state.ts";
import {
  ConfigTransferModal,
  type ConfigTransferKind,
  type ConfigTransferMode,
} from "./ConfigTransferModal.tsx";
import { IconDownload, IconUpload } from "./icons.tsx";
import {
  applyUnifiedModelToRoles,
  extractProviderFromModelRef,
  ModelInput,
  UnifiedModelBar,
} from "./ModelPicker.tsx";
import {
  ModelManagementPanel,
  type ModelsSubTab,
} from "./ModelManagementPanel.tsx";
import { VollectionSettingsTab } from "./VollectionSettingsTab.tsx";
import { NekozukiSettingsTab } from "./NekozukiSettingsTab.tsx";
import { WebAccessSettingsTab } from "./WebAccessSettingsTab.tsx";
import { Button, Field, Modal, Select, TextInput } from "./ui.tsx";

interface SettingsModalProps {
  open: boolean;
  settingsMeta: SettingsResponse | null;
  modelCatalog?: ModelCatalogResponse | null;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (next: UiPreferences) => void;
  onSettingsSaved: (updated: SettingsResponse) => void;
  onRefreshSettings: () => Promise<void>;
  onRefreshCatalog?: () => Promise<ModelCatalogResponse | null>;
  onClose: () => void;
}

type SettingsTab =
  | "models"
  | "budget"
  | "scheduler"
  | "web-access"
  | "vollection"
  | "nekozuki"
  | "ui"
  | "checkers"
  | "env";

const SECTION_ENV_BAR: Partial<Record<SettingsTab, { label: string; envVar: string }>> = {
  models: { label: "模型设置", envVar: "SUISEI_MODELS_CONFIG" },
  budget: { label: "探索与预算", envVar: "SUISEI_BUDGET_CONFIG" },
  scheduler: { label: "并发与调度", envVar: "SUISEI_SCHEDULER_CONFIG" },
  "web-access": { label: "联网搜索", envVar: "SUISEI_WEB_ACCESS_CONFIG" },
  vollection: { label: "漏洞库", envVar: "SUISEI_VOLLECTION_CONFIG" },
  nekozuki: { label: "技巧库", envVar: "SUISEI_NEKOZUKI_CONFIG" },
};

type RuntimeIntFieldKey =
  | "maxConcurrentSubagents"
  | "maxConcurrentPerTask"
  | "maxConcurrentPerProvider"
  | "maxSubagents"
  | "maxDispatchPerRound"
  | "plannerIntervalSubagents"
  | "restingAfterRounds"
  | "platformMaxContainers"
  | "maxConcurrentTasks"
  | "maxConcurrentRemoteTasks"
  | "maxConcurrentLocalTasks";

export const RUNTIME_INT_FIELDS: ReadonlyArray<{
  key: RuntimeIntFieldKey;
  label: string;
  min: number;
}> = [
  { key: "maxConcurrentSubagents", label: "全局并发上限", min: 1 },
  { key: "maxConcurrentPerTask", label: "单任务并发上限", min: 1 },
  { key: "maxConcurrentPerProvider", label: "单 Provider 上限", min: 1 },
  { key: "maxSubagents", label: "单次运行最大 Subagent 数", min: 1 },
  { key: "maxDispatchPerRound", label: "单任务调度并发上限", min: 1 },
  { key: "plannerIntervalSubagents", label: "Planner 唤醒间隔 (Subagent 数)", min: 0 },
  { key: "restingAfterRounds", label: "Resting 轮数阈值", min: 0 },
  { key: "platformMaxContainers", label: "平台最大容器数", min: 1 },
  { key: "maxConcurrentTasks", label: "同时调度任务总量上限", min: 1 },
  { key: "maxConcurrentRemoteTasks", label: "含远程并发上限", min: 0 },
  { key: "maxConcurrentLocalTasks", label: "不含远程并发上限", min: 0 },
];

export function validateRuntimeIntDrafts(
  form: RuntimeSettings,
  drafts: Readonly<Partial<Record<RuntimeIntFieldKey, string>>>,
): { ok: true; values: Record<RuntimeIntFieldKey, number> } | { ok: false; error: string } {
  const values = {} as Record<RuntimeIntFieldKey, number>;
  for (const field of RUNTIME_INT_FIELDS) {
    const raw = (drafts[field.key] ?? String(form[field.key] ?? 0)).trim();
    if (raw === "") {
      return {
        ok: false,
        error: `请填写「${field.label}」（须为 >= ${field.min} 的整数）`,
      };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < field.min) {
      return {
        ok: false,
        error: `「${field.label}」必须为 >= ${field.min} 的整数`,
      };
    }
    values[field.key] = parsed;
  }
  return { ok: true, values };
}

export function SettingsModal({
  open,
  settingsMeta,
  modelCatalog = null,
  uiPrefs,
  onUpdateUiPrefs,
  onSettingsSaved,
  onRefreshSettings,
  onRefreshCatalog,
  onClose,
}: SettingsModalProps): React.ReactElement | null {
  const [tab, setTab] = useState<SettingsTab>("models");
  const [modelsSubTab, setModelsSubTab] = useState<ModelsSubTab>("routing");
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState("720");
  const [softTimeBudgetMinutesInput, setSoftTimeBudgetMinutesInput] = useState("0");
  const [hardTimeBudgetMinutesInput, setHardTimeBudgetMinutesInput] = useState("0");
  const [softCostBudgetUsdInput, setSoftCostBudgetUsdInput] = useState("0");
  const [hardCostBudgetUsdInput, setHardCostBudgetUsdInput] = useState("0");
  const [softTokenBudgetMInput, setSoftTokenBudgetMInput] = useState("0");
  const [hardTokenBudgetMInput, setHardTokenBudgetMInput] = useState("0");
  const [autoHintMinutesInput, setAutoHintMinutesInput] = useState("0");
  const [autoHintRoundsInput, setAutoHintRoundsInput] = useState("0");
  const [autoHintTokensMInput, setAutoHintTokensMInput] = useState("0");
  const [numericDrafts, setNumericDrafts] = useState<Partial<Record<RuntimeIntFieldKey, string>>>(
    {},
  );
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [transferDialog, setTransferDialog] = useState<{
    kind: ConfigTransferKind;
    section?: ConfigSectionId;
    mode: ConfigTransferMode;
  } | null>(null);
  const [globalImportRev, setGlobalImportRev] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const applySettingsRuntimeResult = (
    runtime: RuntimeSettings,
    syncForm: (next: RuntimeSettings) => void,
  ): void => {
    const nextMeta: SettingsResponse = settingsMeta
      ? { ...settingsMeta, runtime }
      : {
          runtime,
          checkers: { programmatic: [], llm: [] },
          plugins: { inputs: [], outputs: [], providers: [] },
          concurrency: { global: 0, perTask: {}, perProvider: {} },
          environment: {},
        };
    onSettingsSaved(nextMeta);
    syncForm(runtime);
  };

  const handleImportedModels = async (result: ModelConfigImportResponse): Promise<void> => {
    setError(null);
    await onRefreshCatalog?.();
    applySettingsRuntimeResult(result.runtime, (r) => {
      setForm((prev) =>
        prev
          ? {
              ...prev,
              agentModel: r.agentModel,
              agentModelLow: r.agentModelLow ?? "",
              agentModelMedium: r.agentModelMedium ?? "",
              agentModelHigh: r.agentModelHigh ?? "",
              plannerModel: r.plannerModel,
              supervisorModel: r.supervisorModel,
              judgeModel: r.judgeModel,
              visionModel: r.visionModel,
              provider: r.provider,
              thinkingLevel: r.thinkingLevel,
            }
          : { ...r },
      );
    });
    const maskedHint =
      result.skippedMaskedKeys.length > 0
        ? `（已跳过 ${result.skippedMaskedKeys.length} 个脱敏 API Key：${result.skippedMaskedKeys.join(", ")}）`
        : "";
    setNotice(
      `已导入模型配置：更新 ${result.importedProviders.length} 个 Provider、${result.updatedCredentials.length} 个凭据及角色模型路由${maskedHint}`,
    );
  };

  const syncRuntimeDraftInputs = (r: RuntimeSettings): void => {
    setTimeoutSeconds(String(Math.round(r.timeoutMs / 1000)));
    setSoftTimeBudgetMinutesInput(String(r.softTimeBudgetMinutes ?? r.taskTimeBudgetMinutes ?? 0));
    setHardTimeBudgetMinutesInput(String(r.hardTimeBudgetMinutes ?? 0));
    setSoftCostBudgetUsdInput(String(r.softCostBudgetUsd ?? 0));
    setHardCostBudgetUsdInput(String(r.hardCostBudgetUsd ?? r.taskCostBudgetUsd ?? 0));
    setSoftTokenBudgetMInput(String(r.softTokenBudgetM ?? 0));
    setHardTokenBudgetMInput(String(r.hardTokenBudgetM ?? r.taskTokenBudgetM ?? 0));
    setAutoHintMinutesInput(String(r.autoHintAfterMinutes ?? 0));
    setAutoHintRoundsInput(String(r.autoHintAfterRounds ?? 0));
    setAutoHintTokensMInput(String(r.autoHintAfterTokensM ?? 0));
    setNumericDrafts({});
  };

  const handleImportedConcurrency = (result: ConcurrencyConfigImportResponse): void => {
    setError(null);
    applySettingsRuntimeResult(result.runtime, (r) => {
      setForm((prev) =>
        prev
          ? {
              ...prev,
              maxConcurrentSubagents: r.maxConcurrentSubagents,
              maxConcurrentPerTask: r.maxConcurrentPerTask,
              maxConcurrentPerProvider: r.maxConcurrentPerProvider,
              timeoutMs: r.timeoutMs,
              maxSubagents: r.maxSubagents,
              maxDispatchPerRound: r.maxDispatchPerRound,
              softTimeBudgetMinutes: r.softTimeBudgetMinutes,
              hardTimeBudgetMinutes: r.hardTimeBudgetMinutes,
              softCostBudgetUsd: r.softCostBudgetUsd,
              hardCostBudgetUsd: r.hardCostBudgetUsd,
              softTokenBudgetM: r.softTokenBudgetM,
              hardTokenBudgetM: r.hardTokenBudgetM,
              possibilitySelectionMode: r.possibilitySelectionMode,
              plannerIntervalSubagents: r.plannerIntervalSubagents ?? 0,
              dynamicSubagentBudget: r.dynamicSubagentBudget,
              autoScheduleEnabled: r.autoScheduleEnabled,
              requeueOnMaxSubagents: r.requeueOnMaxSubagents,
              schedulePolicy: r.schedulePolicy,
              restingAfterRounds: r.restingAfterRounds ?? 0,
              platformMaxContainers: r.platformMaxContainers,
              maxConcurrentTasks: r.maxConcurrentTasks,
              maxConcurrentRemoteTasks: r.maxConcurrentRemoteTasks,
              maxConcurrentLocalTasks: r.maxConcurrentLocalTasks,
              autoHintAfterMinutes: r.autoHintAfterMinutes,
              autoHintAfterRounds: r.autoHintAfterRounds,
              autoHintAfterTokensM: r.autoHintAfterTokensM,
              ...(r.sandboxBackend !== undefined ? { sandboxBackend: r.sandboxBackend } : {}),
              ...(r.sandboxDockerImage !== undefined
                ? { sandboxDockerImage: r.sandboxDockerImage }
                : {}),
              ...(r.sandboxDockerNetwork !== undefined
                ? { sandboxDockerNetwork: r.sandboxDockerNetwork }
                : {}),
              ...(r.callbackHosts !== undefined ? { callbackHosts: r.callbackHosts } : {}),
              ...(r.sandboxDockerMemory !== undefined
                ? { sandboxDockerMemory: r.sandboxDockerMemory }
                : {}),
              ...(r.sandboxDockerCpus !== undefined
                ? { sandboxDockerCpus: r.sandboxDockerCpus }
                : {}),
              ...(r.sandboxDockerPidsLimit !== undefined
                ? { sandboxDockerPidsLimit: r.sandboxDockerPidsLimit }
                : {}),
            }
          : { ...r },
      );
      syncRuntimeDraftInputs(r);
    });
    setNotice(`已导入并应用 ${result.importedKeys.length} 项并发与调度配置参数`);
  };

  const handleImportedGlobal = async (result: GlobalConfigImportResponse): Promise<void> => {
    setError(null);
    await onRefreshCatalog?.();
    applySettingsRuntimeResult(result.runtime, (r) => {
      setForm({ ...r });
      syncRuntimeDraftInputs(r);
    });
    setGlobalImportRev((n) => n + 1);
    const parts = [
      `Provider ${result.importedProviders.length} 个`,
      `凭据 ${result.updatedCredentials.length} 个`,
      `运行时设置 ${result.importedRuntimeKeys.length} 项`,
      ...(result.webAccessUpdated ? ["WebSearch 已更新"] : []),
    ];
    const maskedHint =
      result.skippedMaskedKeys.length > 0
        ? `（已跳过 ${result.skippedMaskedKeys.length} 个脱敏 API Key：${result.skippedMaskedKeys.join(", ")}）`
        : "";
    setNotice(`已全量导入全局配置（${parts.join("，")}）${maskedHint}`);
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    if (settingsMeta) {
      setForm({ ...settingsMeta.runtime });
      syncRuntimeDraftInputs(settingsMeta.runtime);
    }
  }, [open, settingsMeta]);

  const getIntDraftValue = (key: RuntimeIntFieldKey): string =>
    form ? (numericDrafts[key] ?? String(form[key] ?? 0)) : "";

  const handleIntDraftChange = (key: RuntimeIntFieldKey, raw: string, min: number): void => {
    // Allow clearing or intermediate edits (including "") without immediately snapping back to min.
    setNumericDrafts((prev) => ({ ...prev, [key]: raw }));
    const trimmed = raw.trim();
    if (trimmed === "") return;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= min) {
      setForm((prev) => (prev ? { ...prev, [key]: parsed } : prev));
    }
  };

  const handleSaveRuntime = async (): Promise<void> => {
    if (!form) return;
    const timeoutSecNum = Number(timeoutSeconds);
    if (!Number.isFinite(timeoutSecNum) || timeoutSecNum < 1) {
      setError("Subagent 超时时间必须 >= 1 秒");
      return;
    }
    const intValidation = validateRuntimeIntDrafts(form, numericDrafts);
    if (!intValidation.ok) {
      setError(intValidation.error);
      return;
    }
    const intValues = intValidation.values;
    if (intValues.maxConcurrentRemoteTasks > intValues.platformMaxContainers) {
      setError(
        `含远程环境任务并发上限 (${intValues.maxConcurrentRemoteTasks}) 不能超过平台最大容器数 (${intValues.platformMaxContainers})`,
      );
      return;
    }
    if (intValues.maxConcurrentRemoteTasks > intValues.maxConcurrentTasks) {
      setError(
        `含远程环境任务并发上限 (${intValues.maxConcurrentRemoteTasks}) 不能超过调度总并发上限 (${intValues.maxConcurrentTasks})`,
      );
      return;
    }
    if (intValues.maxConcurrentLocalTasks > intValues.maxConcurrentTasks) {
      setError(
        `不含远程环境任务并发上限 (${intValues.maxConcurrentLocalTasks}) 不能超过调度总并发上限 (${intValues.maxConcurrentTasks})`,
      );
      return;
    }

    const parseBudgetField = (raw: string, label: string): number | null => {
      const n = raw.trim() === "" ? 0 : Number(raw.trim());
      if (!Number.isFinite(n) || n < 0) {
        setError(`${label}必须 >= 0（0 表示不限制）`);
        return null;
      }
      return n;
    };
    const parsedSoftTimeBudgetMinutes = parseBudgetField(
      softTimeBudgetMinutesInput,
      "单任务软时间预算（分钟）",
    );
    if (parsedSoftTimeBudgetMinutes === null) return;
    const parsedHardTimeBudgetMinutes = parseBudgetField(
      hardTimeBudgetMinutesInput,
      "单任务硬时间预算（分钟）",
    );
    if (parsedHardTimeBudgetMinutes === null) return;
    const parsedSoftCostBudgetUsd = parseBudgetField(softCostBudgetUsdInput, "单任务软 USD 费用上限");
    if (parsedSoftCostBudgetUsd === null) return;
    const parsedHardCostBudgetUsd = parseBudgetField(hardCostBudgetUsdInput, "单任务硬 USD 费用上限");
    if (parsedHardCostBudgetUsd === null) return;
    const parsedSoftTokenBudgetM = parseBudgetField(softTokenBudgetMInput, "单任务软 Token 上限（M）");
    if (parsedSoftTokenBudgetM === null) return;
    const parsedHardTokenBudgetM = parseBudgetField(hardTokenBudgetMInput, "单任务硬 Token 上限（M）");
    if (parsedHardTokenBudgetM === null) return;
    const parsedHintMinutes =
      autoHintMinutesInput.trim() === "" ? 0 : Number(autoHintMinutesInput.trim());
    const parsedHintRounds =
      autoHintRoundsInput.trim() === "" ? 0 : Number(autoHintRoundsInput.trim());
    const parsedHintTokensM =
      autoHintTokensMInput.trim() === "" ? 0 : Number(autoHintTokensMInput.trim());
    if (!Number.isFinite(parsedHintMinutes) || parsedHintMinutes < 0) {
      setError("自动获取提示的超过分钟数必须 >= 0（0 表示关闭）");
      return;
    }
    if (
      !Number.isFinite(parsedHintRounds) ||
      parsedHintRounds < 0 ||
      !Number.isInteger(parsedHintRounds)
    ) {
      setError("自动获取提示的超过轮数必须为 >= 0 的整数（0 表示关闭）");
      return;
    }
    if (!Number.isFinite(parsedHintTokensM) || parsedHintTokensM < 0) {
      setError("自动获取提示的超过 Token 数（M）必须 >= 0（0 表示关闭）");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Partial<RuntimeSettings> = {
        ...form,
        ...intValues,
        timeoutMs: Math.round(timeoutSecNum * 1000),
        softTimeBudgetMinutes: parsedSoftTimeBudgetMinutes,
        hardTimeBudgetMinutes: parsedHardTimeBudgetMinutes,
        softCostBudgetUsd: parsedSoftCostBudgetUsd,
        hardCostBudgetUsd: parsedHardCostBudgetUsd,
        softTokenBudgetM: parsedSoftTokenBudgetM,
        hardTokenBudgetM: parsedHardTokenBudgetM,
        autoHintAfterMinutes: parsedHintMinutes,
        autoHintAfterRounds: parsedHintRounds,
        autoHintAfterTokensM: parsedHintTokensM,
        ...(form.sandboxBackend !== undefined ? { sandboxBackend: form.sandboxBackend } : {}),
        ...(form.sandboxDockerImage !== undefined
          ? { sandboxDockerImage: form.sandboxDockerImage }
          : {}),
        ...(form.sandboxDockerNetwork !== undefined
          ? { sandboxDockerNetwork: form.sandboxDockerNetwork }
          : {}),
        ...(form.callbackHosts !== undefined ? { callbackHosts: form.callbackHosts } : {}),
        ...(form.sandboxDockerMemory !== undefined
          ? { sandboxDockerMemory: form.sandboxDockerMemory }
          : {}),
        ...(form.sandboxDockerCpus !== undefined
          ? { sandboxDockerCpus: form.sandboxDockerCpus }
          : {}),
        ...(form.sandboxDockerPidsLimit !== undefined
          ? { sandboxDockerPidsLimit: form.sandboxDockerPidsLimit }
          : {}),
      };
      const result = await api.updateSettings(payload);
      const nextMeta: SettingsResponse = settingsMeta
        ? { ...settingsMeta, runtime: result.runtime }
        : {
            runtime: result.runtime,
            checkers: { programmatic: [], llm: [] },
            plugins: { inputs: [], outputs: [], providers: [] },
            concurrency: { global: 0, perTask: {}, perProvider: {} },
            environment: {},
          };
      onSettingsSaved(nextMeta);
      setForm({ ...result.runtime });
      setNumericDrafts({});
      setTimeoutSeconds(String(Math.round(result.runtime.timeoutMs / 1000)));
      setSoftTimeBudgetMinutesInput(
        String(result.runtime.softTimeBudgetMinutes ?? result.runtime.taskTimeBudgetMinutes ?? 0),
      );
      setHardTimeBudgetMinutesInput(String(result.runtime.hardTimeBudgetMinutes ?? 0));
      setSoftCostBudgetUsdInput(String(result.runtime.softCostBudgetUsd ?? 0));
      setHardCostBudgetUsdInput(
        String(result.runtime.hardCostBudgetUsd ?? result.runtime.taskCostBudgetUsd ?? 0),
      );
      setSoftTokenBudgetMInput(String(result.runtime.softTokenBudgetM ?? 0));
      setHardTokenBudgetMInput(
        String(result.runtime.hardTokenBudgetM ?? result.runtime.taskTokenBudgetM ?? 0),
      );
      setAutoHintMinutesInput(String(result.runtime.autoHintAfterMinutes ?? 0));
      setAutoHintRoundsInput(String(result.runtime.autoHintAfterRounds ?? 0));
      setAutoHintTokensMInput(String(result.runtime.autoHintAfterTokensM ?? 0));
      setNotice("运行设置已保存并立即生效");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleRefresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await onRefreshSettings();
    } finally {
      setRefreshing(false);
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "models", label: "模型设置" },
    { id: "budget", label: "探索与预算" },
    { id: "scheduler", label: "并发与调度" },
    { id: "web-access", label: "联网搜索" },
    { id: "vollection", label: "漏洞库" },
    { id: "nekozuki", label: "技巧库" },
    { id: "ui", label: "图谱与界面" },
    { id: "checkers", label: "Checker" },
    { id: "env", label: "运行环境" },
  ];

  const isRuntimeTab =
    (tab === "models" && modelsSubTab === "routing") ||
    tab === "budget" ||
    tab === "scheduler";
  const effectiveSelectionMode = form?.possibilitySelectionMode ?? "llm";

  return (
    <>
      <Modal
        open={open}
        title="系统设置"
        subtitle="分角色模型路由、A* 探索与费用预算控制、并发调度与插件配置"
        widthClass="max-w-4xl"
        onClose={onClose}
        footer={
          isRuntimeTab ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--color-muted)]">
                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                    effectiveSelectionMode === "programmatic_cost"
                      ? "border-[var(--color-accent)]/45 bg-[var(--color-accent)]/12 text-[var(--color-accent)]"
                      : "border-[var(--color-border)] bg-[var(--color-panel-2)] text-[var(--color-text)]"
                  }`}
                >
                  {effectiveSelectionMode === "programmatic_cost" ? "A* 最小 Cost" : "LLM 选择"}
                </span>
                <span>
                  硬预算：
                  {Number(hardTimeBudgetMinutesInput) > 0
                    ? `${hardTimeBudgetMinutesInput}m`
                    : "无时间硬上限"}
                  {" / "}
                  {Number(hardCostBudgetUsdInput) > 0
                    ? `$${hardCostBudgetUsdInput}`
                    : "无费用硬上限"}
                  {" / "}
                  {Number(hardTokenBudgetMInput) > 0
                    ? `${hardTokenBudgetMInput}M Token`
                    : "无 Token 硬上限"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="ghost" onClick={onClose} disabled={saving}>
                  关闭
                </Button>
                <Button
                  variant="primary"
                  onClick={() => void handleSaveRuntime()}
                  disabled={saving || !form}
                >
                  {saving ? "保存中…" : "保存并生效"}
                </Button>
              </div>
            </div>
          ) : (
            <Button variant="secondary" onClick={onClose}>
              完成
            </Button>
          )
        }
      >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] pb-2.5">
          <div className="flex flex-wrap gap-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/65 p-1">
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setError(null);
                  setNotice(null);
                }}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs transition-all ${
                  tab === item.id
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                    : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setTransferDialog({ kind: "dotenv", mode: "export" })}
              title="按 6 个功能分组分别压缩导出 .env 环境变量，大幅缩短每个配置值长度"
            >
              <IconDownload size={11} />
              <span>导出 .env</span>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setTransferDialog({ kind: "global", mode: "import" })}
              title="一键导入全部全局设置（支持 .env 分段配置、SUISEI_CONFIG Base64 或 JSON）"
            >
              <IconUpload size={11} />
              <span>全量/.env 导入</span>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setTransferDialog({ kind: "global", mode: "export" })}
              title="一键导出全部全局设置 Base64/文件（可直接用于 SUISEI_CONFIG）"
            >
              <IconDownload size={11} />
              <span>全量导出</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
            >
              {refreshing ? "刷新中…" : "刷新状态"}
            </Button>
          </div>
        </div>

        {SECTION_ENV_BAR[tab] && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="font-medium text-[var(--color-text)]">
                {SECTION_ENV_BAR[tab]!.label}
              </span>
              <code className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-accent)]">
                {SECTION_ENV_BAR[tab]!.envVar}
              </code>
              <span className="text-[10px] text-[var(--color-muted)]">
                单独导入/导出当前分组配置，长度更短，支持启动时从环境变量自动载入
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="secondary"
                onClick={() =>
                  setTransferDialog({
                    kind: "section",
                    section: tab as ConfigSectionId,
                    mode: "import",
                  })
                }
              >
                <IconUpload size={11} />
                <span>导入该项</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                onClick={() =>
                  setTransferDialog({
                    kind: "section",
                    section: tab as ConfigSectionId,
                    mode: "export",
                  })
                }
              >
                <IconDownload size={11} />
                <span>导出 .env</span>
              </Button>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 px-3 py-2 text-xs text-[var(--color-danger)]">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded border border-[var(--color-ok)]/50 bg-[var(--color-ok)]/15 px-3 py-2 text-xs text-[var(--color-ok)]">
            {notice}
          </div>
        )}

        {tab === "models" && (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 px-3 py-2">
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    { id: "routing", label: "角色路由" },
                    {
                      id: "catalog",
                      label: `模型目录 (${modelCatalog?.models.length ?? 0})`,
                    },
                    {
                      id: "providers",
                      label: `Provider 与凭据 (${modelCatalog?.providers.length ?? 0})`,
                    },
                    {
                      id: "custom",
                      label: editingProviderId
                        ? `编辑: ${editingProviderId}`
                        : "+ 添加自定义 Provider",
                    },
                  ] as const
                ).map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => {
                      setModelsSubTab(sub.id);
                      setError(null);
                      setNotice(null);
                    }}
                    className={`cursor-pointer rounded-md px-2.5 py-1 text-xs transition-all ${
                      modelsSubTab === sub.id
                        ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-accent)] shadow-xs"
                        : "text-[var(--color-muted)] hover:text-[var(--color-text)]"
                    }`}
                  >
                    {sub.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => setTransferDialog({ kind: "models", mode: "import" })}
                  title="粘贴 Base64 字符串或从文件恢复 Provider、API Key 与角色模型路由"
                >
                  <IconUpload size={11} />
                  <span>导入 Base64</span>
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => setTransferDialog({ kind: "models", mode: "export" })}
                  title="将当前启用的模型与角色路由导出为 Base64（含 API Key、Base URL、Thinking、Vision 等）"
                >
                  <IconDownload size={11} />
                  <span>导出 Base64</span>
                </Button>
              </div>
            </div>

            {modelsSubTab === "routing" && form && (
              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-[var(--color-text)]">
                      分角色模型路由配置
                    </div>
                    <div className="text-[10px] text-[var(--color-muted)]">
                      为不同 Agent 角色绑定独立模型；留空字段自动沿用全局或上一级默认模型
                    </div>
                  </div>
                </div>

              <UnifiedModelBar
                catalog={modelCatalog}
                disabled={saving}
                onApplyAll={(model) => {
                  setForm((prev) => (prev ? applyUnifiedModelToRoles(prev, model) : prev));
                  setError(null);
                  setNotice(`已将全部 5 个角色模型设为 ${model}（请点击「保存并生效」提交）`);
                }}
              />

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Field
                  label="探索 Subagent 模型 (agentModel)"
                  hint="留空则使用 Pi 默认或环境变量 SUISEI_AGENT_MODEL"
                >
                  <ModelInput
                    value={form.agentModel}
                    onChange={(next) => setForm({ ...form, agentModel: next })}
                    catalog={modelCatalog}
                    placeholder="例如：openai/gpt-5-mini"
                  />
                </Field>

                <Field
                  label="主控 Planner 模型 (plannerModel)"
                  hint="负责读取图谱、声明新方向（cost_profile）与规划"
                >
                  <ModelInput
                    value={form.plannerModel}
                    onChange={(next) => setForm({ ...form, plannerModel: next })}
                    catalog={modelCatalog}
                    placeholder="例如：openai/gpt-5"
                  />
                </Field>

                <Field
                  label="监管 Supervisor 模型 (supervisorModel)"
                  hint="仅在灰色重叠或怀疑停滞时按需调用，留空沿用 Planner"
                >
                  <ModelInput
                    value={form.supervisorModel}
                    onChange={(next) => setForm({ ...form, supervisorModel: next })}
                    catalog={modelCatalog}
                    placeholder="留空继承 plannerModel"
                  />
                </Field>

                <Field
                  label="独立评判 Judge 模型 (judgeModel)"
                  hint="spec §6.2：建议与探索模型使用不同 Provider，避免自证"
                >
                  <ModelInput
                    value={form.judgeModel}
                    onChange={(next) => setForm({ ...form, judgeModel: next })}
                    catalog={modelCatalog}
                    placeholder="例如：anthropic/claude-opus-4-5"
                  />
                </Field>

                <Field
                  label="独立视觉 Vision 模型 (visionModel)"
                  hint="供 inspect_image 看图工具使用；留空沿用支持图像的 agentModel"
                >
                  <ModelInput
                    value={form.visionModel ?? ""}
                    onChange={(next) => setForm({ ...form, visionModel: next })}
                    catalog={modelCatalog}
                    placeholder="留空回退至支持图像的 agentModel"
                  />
                </Field>

                <div className="grid grid-cols-2 gap-2.5">
                  <Field label="Provider 限流分组名" hint="同组共享并发限制">
                    <TextInput
                      value={form.provider}
                      onChange={(e) => setForm({ ...form, provider: e.target.value })}
                      placeholder="例如：openai"
                    />
                  </Field>
                  <Field label="思考深度 (Thinking)" hint="Agent 默认推理强度">
                    <Select
                      value={form.thinkingLevel}
                      onChange={(e) =>
                        setForm({ ...form, thinkingLevel: e.target.value as ThinkingLevel | "" })
                      }
                    >
                      <option value="">默认 (Pi 默认)</option>
                      <option value="off">off</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </Select>
                  </Field>
                </div>
              </div>

              <div className="mt-3 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 p-3">
                <div className="mb-1 text-[11px] font-medium text-[var(--color-text)]">
                  多级解题模型配置（低级 → 高级，按实际难度自动分发）
                </div>
                <p className="mb-2.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
                  按题目先验难度、图谱因果深度/多 Flag 进度及重排受阻轮次评估实际难度；留空档位自动回退至上方{" "}
                  <code>agentModel</code>。
                </p>
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                  <Field label="低级模型 (Low / 简单)" hint="low 难度首轮快扫">
                    <ModelInput
                      value={form.agentModelLow ?? ""}
                      onChange={(next) => setForm({ ...form, agentModelLow: next })}
                      catalog={modelCatalog}
                      placeholder="留空回退至 agentModel"
                    />
                  </Field>
                  <Field label="中级模型 (Medium / 中等)" hint="medium 难度或首轮受阻升级">
                    <ModelInput
                      value={form.agentModelMedium ?? ""}
                      onChange={(next) => setForm({ ...form, agentModelMedium: next })}
                      catalog={modelCatalog}
                      placeholder="留空回退至 agentModel"
                    />
                  </Field>
                  <Field label="高级模型 (High / 困难与升级)" hint="high 难度、多 Flag 或 Resting 唤醒">
                    <ModelInput
                      value={form.agentModelHigh ?? ""}
                      onChange={(next) => setForm({ ...form, agentModelHigh: next })}
                      catalog={modelCatalog}
                      placeholder="留空回退至 agentModel"
                    />
                  </Field>
                </div>
              </div>

              {(() => {
                const agentProv = extractProviderFromModelRef(form.agentModel, modelCatalog);
                const judgeProv = extractProviderFromModelRef(form.judgeModel, modelCatalog);
                if (agentProv && judgeProv && agentProv === judgeProv) {
                  return (
                    <div className="mt-3 rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2.5 py-1.5 text-[11px] text-[var(--color-warn)]">
                      提示：探索 Agent 与 Judge 当前使用同一 Provider（{agentProv}），spec §6.2
                      建议更换不同 Provider 以保证独立评判。
                    </div>
                  );
                }
                return null;
              })()}
              </div>
            )}

            {modelsSubTab !== "routing" && (
              <ModelManagementPanel
                subTab={modelsSubTab}
                onChangeSubTab={setModelsSubTab}
                catalog={modelCatalog ?? null}
                settingsMeta={settingsMeta}
                onRefreshCatalog={onRefreshCatalog}
                editingProviderId={editingProviderId}
                onEditingProviderIdChange={setEditingProviderId}
                onRuntimeUpdated={(updatedRuntime) => {
                  applySettingsRuntimeResult(updatedRuntime, (r) => {
                    setForm((prev) =>
                      prev
                        ? {
                            ...prev,
                            agentModel: r.agentModel,
                            agentModelLow: r.agentModelLow ?? "",
                            agentModelMedium: r.agentModelMedium ?? "",
                            agentModelHigh: r.agentModelHigh ?? "",
                            plannerModel: r.plannerModel,
                            supervisorModel: r.supervisorModel,
                            judgeModel: r.judgeModel,
                            visionModel: r.visionModel,
                            provider: r.provider,
                            thinkingLevel: r.thinkingLevel,
                          }
                        : { ...r },
                    );
                  });
                }}
              />
            )}
          </div>
        )}

        {tab === "budget" && form && (
          <div className="space-y-3.5">
            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-[var(--color-text)]">
                    Possibility 探索派发选择策略
                  </div>
                  <div className="text-[10px] text-[var(--color-muted)]">
                    控制每轮从图谱开放池（Open List）中选取哪几个探索方向派发 Subagent（可在项目设置中单独覆盖）
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <ModeChoiceCard
                  selected={(form.possibilitySelectionMode ?? "llm") === "llm"}
                  title="LLM 直接选择 (plan.dispatch)"
                  badge="默认"
                  description="保留 Planner 的原有派发顺序与每轮声明替换（supersedeUnclaimed）行为，适合完全依赖 LLM 全局推理决定先后次序。"
                  onSelect={() => setForm({ ...form, possibilitySelectionMode: "llm" })}
                />
                <ModeChoiceCard
                  selected={form.possibilitySelectionMode === "programmatic_cost"}
                  title="程序化 A* 最小 Cost 优先"
                  badge="A* + 清单"
                  accent
                  description="Planner 声明方向与 cost_profile 清单，系统保留开放池并维护固定并发滑动窗口：空槽优先程序化补位，每探索一定数量 Subagent、无新方向或出现突破线索时调用 Planner。"
                  onSelect={() =>
                    setForm({ ...form, possibilitySelectionMode: "programmatic_cost" })
                  }
                />
              </div>

              {form.possibilitySelectionMode === "programmatic_cost" && (
                <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Field
                    label="Planner 唤醒间隔 (已完成 Subagent 数)"
                    hint="0 表示自动设为 2 × 并发窗口大小；当开放池耗尽或发现突破线索时会提前唤醒"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step={1}
                      value={getIntDraftValue("plannerIntervalSubagents")}
                      onChange={(e) =>
                        handleIntDraftChange("plannerIntervalSubagents", e.target.value, 0)
                      }
                    />
                  </Field>
                </div>
              )}

              <div className="mt-2.5 rounded border border-[var(--color-border)]/70 bg-[var(--color-panel-2)]/35 px-2.5 py-1.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
                <span className="font-medium text-[var(--color-text)]">清单加权因子：</span>
                <code>expected_cost</code>（easy/middle/hard）· <code>scope</code>（single/multi/broad）·{" "}
                <code>need_bruteforce</code> · <code>need_heavy_analysis</code> ·{" "}
                <code>estimated_turns</code> · <code>preconditions_met</code> ·{" "}
                <code>requires_state_mutation</code> · <code>requires_external_dependency</code> ·{" "}
                <code>reproducibility</code> · <code>direct_signal_strength</code> ·{" "}
                <code>goal_proximity</code>（同方向连续无突破达到 3 次自动饱和冻结，出现新正 Fact 自动解冻）。
              </div>
            </div>

            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5 space-y-3.5">
              <div>
                <div className="text-xs font-medium text-[var(--color-text)]">
                  单任务软 / 硬预算上限（全局默认值，0 表示不限制）
                </div>
                <div className="text-[10px] text-[var(--color-muted)]">
                  软预算超出时转为 active 并移至调度队尾（若当前排队与运行任务总数 ≤ 最大并行任务数则暂不重排继续运行）；硬预算累计超出时立即中止并将任务设为 stopped
                </div>
              </div>
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                  软预算（超限转为 active 重新入列）
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field
                    label="软时间预算 (分钟)"
                    hint="单轮窗口活跃运行时间软上限"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={softTimeBudgetMinutesInput}
                      onChange={(e) => setSoftTimeBudgetMinutesInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field
                    label="软 Cost 预算 ($ USD)"
                    hint="单轮窗口美元费用软上限"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={softCostBudgetUsdInput}
                      onChange={(e) => setSoftCostBudgetUsdInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field
                    label="软 Token 预算 (M)"
                    hint="单轮窗口百万 Token 软上限"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={softTokenBudgetMInput}
                      onChange={(e) => setSoftTokenBudgetMInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                </div>
              </div>
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                  硬预算（累计超限立即 stopped）
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field
                    label="硬时间上限 (分钟)"
                    hint="任务累计总活跃时间硬上限"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={hardTimeBudgetMinutesInput}
                      onChange={(e) => setHardTimeBudgetMinutesInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field
                    label="硬 Cost 上限 ($ USD)"
                    hint="任务累计全部 Agent 美元费用硬上限"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={hardCostBudgetUsdInput}
                      onChange={(e) => setHardCostBudgetUsdInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field
                    label="硬 Token 上限 (M)"
                    hint="任务累计百万 Token 硬上限（兼容 $0 网关）"
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={hardTokenBudgetMInput}
                      onChange={(e) => setHardTokenBudgetMInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
                <div className="mb-2 text-xs font-medium text-[var(--color-text)]">
                  核心探索行为开关
                </div>
                <div className="divide-y divide-[var(--color-border)]/50 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-3">
                  <ToggleRow
                    label="Fact 内容 LLM 语义去重"
                    description="写入非保留路径 Fact 时由 LLM 判重并复用既有 ID"
                    checked={form.factDedupEnabled}
                    onChange={(checked) => setForm({ ...form, factDedupEnabled: checked })}
                  />
                  <ToggleRow
                    label="Planner 事实摘要压缩"
                    description="Fact >= 12 条后由摘要模型精简注入 Planner（关闭则直接传原始事实）"
                    checked={form.factSummaryEnabled ?? true}
                    onChange={(checked) => setForm({ ...form, factSummaryEnabled: checked })}
                  />
                  <ToggleRow
                    label="动态 Subagent 并发配额"
                    description="第 1 轮单线探路，后续按分支数与有效产出自动扩缩容"
                    checked={form.dynamicSubagentBudget ?? true}
                    onChange={(checked) => setForm({ ...form, dynamicSubagentBudget: checked })}
                  />
                  <ToggleRow
                    label="公网情报检索 (pi-web-access)"
                    description="允许 DiscoverAgent 使用 web_search / fetch_content"
                    checked={form.webAccessEnabled ?? true}
                    onChange={(checked) => setForm({ ...form, webAccessEnabled: checked })}
                  />
                </div>
              </div>

              <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
                <div className="mb-1 text-xs font-medium text-[var(--color-text)]">
                  平台提示自动获取 (Auto Hint)
                </div>
                <p className="mb-2.5 text-[10px] leading-relaxed text-[var(--color-muted)]">
                  支持提示的平台题目超过任一阈值且尚未获取提示时自动拉取并广播（0 为关闭）。
                </p>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <Field label="运行分钟数" hint="活跃分钟阈值">
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={autoHintMinutesInput}
                      onChange={(e) => setAutoHintMinutesInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field label="探索轮数" hint="完成轮次阈值">
                    <TextInput
                      type="number"
                      min={0}
                      step={1}
                      value={autoHintRoundsInput}
                      onChange={(e) => setAutoHintRoundsInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                  <Field label="Token 数 (M)" hint="百万 Token 阈值">
                    <TextInput
                      type="number"
                      min={0}
                      step="any"
                      value={autoHintTokensMInput}
                      onChange={(e) => setAutoHintTokensMInput(e.target.value)}
                      placeholder="0"
                    />
                  </Field>
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === "scheduler" && form && (
          <div className="space-y-3.5">
            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-[var(--color-text)]">
                    Agent 并发池与单次循环限制
                  </div>
                  <div className="text-[10px] text-[var(--color-muted)]">
                    控制全局 / 单任务 / 单 Provider 的并发 Subagent 上限以及单轮超时、轮数配额
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => setTransferDialog({ kind: "concurrency", mode: "import" })}
                    title="粘贴 Base64 字符串或从文件导入全部并发与调度策略配置并立即生效"
                  >
                    <IconUpload size={11} />
                    <span>导入并发 Base64</span>
                  </Button>
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => setTransferDialog({ kind: "concurrency", mode: "export" })}
                    title="将当前已生效的全部并发上限、运行预算与任务调度并发配置导出为 Base64"
                  >
                    <IconDownload size={11} />
                    <span>导出并发 Base64</span>
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field label="全局并发上限" hint="所有运行中 Subagent 总槽位">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxConcurrentSubagents")}
                    onChange={(e) =>
                      handleIntDraftChange("maxConcurrentSubagents", e.target.value, 1)
                    }
                  />
                </Field>
                <Field label="单任务并发上限" hint="同一 Task 内并发行程上限">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxConcurrentPerTask")}
                    onChange={(e) =>
                      handleIntDraftChange("maxConcurrentPerTask", e.target.value, 1)
                    }
                  />
                </Field>
                <Field label="单 Provider 上限" hint="同一 LLM Provider 并发限流">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxConcurrentPerProvider")}
                    onChange={(e) =>
                      handleIntDraftChange("maxConcurrentPerProvider", e.target.value, 1)
                    }
                  />
                </Field>
                <Field label="单 Agent 超时 (秒)" hint="至少 1 秒，不设上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={timeoutSeconds}
                    onChange={(e) => setTimeoutSeconds(e.target.value)}
                  />
                </Field>
                <Field label="单次运行最大 Subagent 数" hint="单次运行累计最多派发的 Subagent 总数">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxSubagents")}
                    onChange={(e) => handleIntDraftChange("maxSubagents", e.target.value, 1)}
                  />
                </Field>
                <Field label="单任务调度并发上限" hint="同任务内同时执行的最大 Subagent 数">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxDispatchPerRound")}
                    onChange={(e) => handleIntDraftChange("maxDispatchPerRound", e.target.value, 1)}
                  />
                </Field>
              </div>
            </div>

            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
              <div className="mb-2.5 text-xs font-medium text-[var(--color-text)]">
                任务队列自动调度 (TaskScheduler) 与容器资源约束
              </div>

              <div className="mb-3 divide-y divide-[var(--color-border)]/50 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/35 px-3">
                <ToggleRow
                  label="启用队列自动调度 (TaskScheduler)"
                  description="有空余槽位时自动按队列顺序启动 pending / active 任务并托管远程容器启停"
                  checked={form.autoScheduleEnabled}
                  onChange={(checked) => setForm({ ...form, autoScheduleEnabled: checked })}
                />
                <ToggleRow
                  label="超过最大 Subagent 数后自动重排至队尾"
                  description="任务耗尽 maxSubagents 仍未完成时（未手动停止或触发熔断），自动排至队列末尾等待续跑"
                  checked={form.requeueOnMaxSubagents ?? false}
                  onChange={(checked) => setForm({ ...form, requeueOnMaxSubagents: checked })}
                />
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <Field label="调度队列策略">
                  <Select
                    value={form.schedulePolicy}
                    onChange={(e) =>
                      setForm({ ...form, schedulePolicy: e.target.value as SchedulePolicy })
                    }
                  >
                    <option value="fifo">FIFO 先进先出队列（默认）</option>
                    <option value="adaptive_cost">动态剩余成本优先（自适应重排）</option>
                    <option value="solves_desc">按解题数从高到低（预留扩展）</option>
                    <option value="solves_asc">按解题数从低到高（预留扩展）</option>
                    <option value="difficulty_asc">按难度从低到高（预留扩展）</option>
                    <option value="difficulty_desc">按难度从高到低（预留扩展）</option>
                  </Select>
                </Field>

                <Field
                  label="Resting 轮数阈值"
                  hint="第 n 轮后仍未解决进入小黑屋，无非 resting 任务后按解题进度重排（0=关闭）"
                >
                  <TextInput
                    type="number"
                    min={0}
                    step={1}
                    value={getIntDraftValue("restingAfterRounds")}
                    onChange={(e) => handleIntDraftChange("restingAfterRounds", e.target.value, 0)}
                  />
                </Field>

                <Field label="平台最大容器数" hint="物理/平台可同时存活容器总上限">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("platformMaxContainers")}
                    onChange={(e) =>
                      handleIntDraftChange("platformMaxContainers", e.target.value, 1)
                    }
                  />
                </Field>

                <Field label="同时调度任务总量上限" hint="含远程 + 不含远程同时运行总和上限">
                  <TextInput
                    type="number"
                    min={1}
                    step={1}
                    value={getIntDraftValue("maxConcurrentTasks")}
                    onChange={(e) => handleIntDraftChange("maxConcurrentTasks", e.target.value, 1)}
                  />
                </Field>

                <div className="grid grid-cols-2 gap-2">
                  <Field
                    label="含远程并发上限"
                    hint={`<= min(${form.platformMaxContainers}, ${form.maxConcurrentTasks})`}
                  >
                    <TextInput
                      type="number"
                      min={0}
                      step={1}
                      max={Math.min(form.platformMaxContainers, form.maxConcurrentTasks)}
                      value={getIntDraftValue("maxConcurrentRemoteTasks")}
                      onChange={(e) =>
                        handleIntDraftChange("maxConcurrentRemoteTasks", e.target.value, 0)
                      }
                    />
                  </Field>
                  <Field label="不含远程并发上限" hint={`<= ${form.maxConcurrentTasks}`}>
                    <TextInput
                      type="number"
                      min={0}
                      step={1}
                      max={form.maxConcurrentTasks}
                      value={getIntDraftValue("maxConcurrentLocalTasks")}
                      onChange={(e) =>
                        handleIntDraftChange("maxConcurrentLocalTasks", e.target.value, 0)
                      }
                    />
                  </Field>
                </div>
              </div>

              {(form.maxConcurrentRemoteTasks > form.platformMaxContainers ||
                form.maxConcurrentRemoteTasks > form.maxConcurrentTasks ||
                form.maxConcurrentLocalTasks > form.maxConcurrentTasks) && (
                <div className="mt-2.5 rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/10 px-2.5 py-1.5 text-[11px] text-[var(--color-danger)]">
                  配置冲突：含远程环境并发需 {"<="} 平台最大容器数与总量上限，不含远程环境并发需{" "}
                  {"<="} 总量上限。
                </div>
              )}
              {form.maxConcurrentRemoteTasks <= form.platformMaxContainers &&
                form.maxConcurrentRemoteTasks <= form.maxConcurrentTasks &&
                form.maxConcurrentLocalTasks <= form.maxConcurrentTasks &&
                form.maxConcurrentRemoteTasks + form.maxConcurrentLocalTasks >
                  form.maxConcurrentTasks && (
                  <div className="mt-2.5 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-2.5 py-1.5 text-[10px] text-[var(--color-muted)]">
                    提示：混合执行时仍严格受总并发上限 ({form.maxConcurrentTasks})
                    约束，实际总运行数不会超过 {form.maxConcurrentTasks}。
                  </div>
                )}
            </div>

            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)]/55 p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-[var(--color-text)]">
                    任务运行沙盒（Sandbox Backend）
                  </div>
                  <div className="text-[10px] text-[var(--color-muted)]">
                    为每个 Task 分配独立 Docker 容器或使用本机内核隔离（bubblewrap / Landlock）
                  </div>
                </div>
                {settingsMeta?.sandbox && (
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                      settingsMeta.sandbox.dockerAvailable
                        ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                        : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
                    }`}
                  >
                    Docker: {settingsMeta.sandbox.dockerAvailable ? "可用" : "不可用"} · 当前:{" "}
                    {settingsMeta.sandbox.isolationLayer ?? "unknown"}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <Field label="沙盒隔离后端">
                  <Select
                    value={form.sandboxBackend ?? "local"}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        sandboxBackend: e.target.value as "local" | "docker" | "host",
                      })
                    }
                  >
                    <option value="local">本机内核隔离（bubblewrap / Landlock，默认）</option>
                    <option value="docker">每任务独立 Docker 容器（Docker Sandbox）</option>
                    <option
                      value="host"
                      disabled={!settingsMeta?.sandbox?.hostSandboxAllowed && form.sandboxBackend !== "host"}
                    >
                      显式放开宿主直跑（Host Unconfined · 需 SUISEI_ALLOW_HOST_SANDBOX=true）
                    </option>
                  </Select>
                </Field>
                <Field label="Docker 沙盒镜像" hint="建议构建 --target sandbox 精简镜像">
                  <TextInput
                    value={form.sandboxDockerImage ?? "suisei-sandbox:latest"}
                    onChange={(e) =>
                      setForm({ ...form, sandboxDockerImage: e.target.value })
                    }
                    placeholder="suisei-sandbox:latest"
                  />
                </Field>
                <Field
                  label="回调 IP 候选"
                  hint="留空自动探测（优先与靶机同网段）；填写时逗号分隔，如 10.0.168.9,10.254.1.8"
                >
                  <TextInput
                    value={form.callbackHosts ?? ""}
                    onChange={(e) => setForm({ ...form, callbackHosts: e.target.value })}
                    placeholder="自动探测"
                  />
                </Field>
              </div>

              {(form.sandboxBackend ?? "local") === "docker" && (
                <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <Field label="Docker 网络" hint="留空走默认 bridge">
                    <TextInput
                      value={form.sandboxDockerNetwork ?? ""}
                      onChange={(e) =>
                        setForm({ ...form, sandboxDockerNetwork: e.target.value })
                      }
                      placeholder="默认"
                    />
                  </Field>
                  <Field label="内存上限" hint="如 2g / 1536m">
                    <TextInput
                      value={form.sandboxDockerMemory ?? "2g"}
                      onChange={(e) =>
                        setForm({ ...form, sandboxDockerMemory: e.target.value })
                      }
                      placeholder="2g"
                    />
                  </Field>
                  <Field label="CPU 核数" hint="> 0">
                    <TextInput
                      type="number"
                      min={0.25}
                      step={0.25}
                      value={String(form.sandboxDockerCpus ?? 2)}
                      onChange={(e) => {
                        const n = Number(e.target.value);
                        setForm({
                          ...form,
                          sandboxDockerCpus: Number.isFinite(n) && n > 0 ? n : 2,
                        });
                      }}
                    />
                  </Field>
                  <Field label="PID 进程上限" hint=">= 16">
                    <TextInput
                      type="number"
                      min={16}
                      step={16}
                      value={String(form.sandboxDockerPidsLimit ?? 256)}
                      onChange={(e) => {
                        const n = Number.parseInt(e.target.value, 10);
                        setForm({
                          ...form,
                          sandboxDockerPidsLimit:
                            Number.isFinite(n) && n >= 16 ? n : 256,
                        });
                      }}
                    />
                  </Field>
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "web-access" && (
          <WebAccessSettingsTab
            key={`web-access-${globalImportRev}`}
            onWebAccessEnabledChanged={(enabled) => {
              setForm((prev) => (prev ? { ...prev, webAccessEnabled: enabled } : prev));
              if (settingsMeta) {
                onSettingsSaved({
                  ...settingsMeta,
                  runtime: { ...settingsMeta.runtime, webAccessEnabled: enabled },
                });
              }
            }}
          />
        )}

        {tab === "vollection" && (
          <VollectionSettingsTab
            key={`vollection-${globalImportRev}`}
            onStatusSynced={(volStatus) => {
              const currentIntelActive =
                settingsMeta?.plugins.intel?.find((p) => p.name === "vollection")?.active ?? false;
              const changed =
                (settingsMeta?.runtime.vollectionEnabled ?? true) !== volStatus.enabled ||
                (settingsMeta?.runtime.vollectionBaseUrl ?? "") !== volStatus.baseUrl ||
                (settingsMeta?.runtime.vollectionMode ?? "auto") !== volStatus.mode ||
                currentIntelActive !== volStatus.effectiveActive;
              if (!changed) return;
              setForm((prev) =>
                prev
                  ? {
                      ...prev,
                      vollectionEnabled: volStatus.enabled,
                      vollectionBaseUrl: volStatus.baseUrl,
                      vollectionMode: volStatus.mode,
                    }
                  : prev,
              );
              if (settingsMeta) {
                onSettingsSaved({
                  ...settingsMeta,
                  runtime: {
                    ...settingsMeta.runtime,
                    vollectionEnabled: volStatus.enabled,
                    vollectionBaseUrl: volStatus.baseUrl,
                    vollectionMode: volStatus.mode,
                  },
                  plugins: {
                    ...settingsMeta.plugins,
                    ...(settingsMeta.plugins.intel
                      ? {
                          intel: settingsMeta.plugins.intel.map((p) =>
                            p.name === "vollection"
                              ? { ...p, active: volStatus.effectiveActive }
                              : p,
                          ),
                        }
                      : {}),
                  },
                });
              }
            }}
          />
        )}

        {tab === "nekozuki" && (
          <NekozukiSettingsTab
            key={`nekozuki-${globalImportRev}`}
            onStatusSynced={(nekoStatus) => {
              const currentIntelActive =
                settingsMeta?.plugins.intel?.find((p) => p.name === "nekozuki")?.active ?? false;
              const changed =
                (settingsMeta?.runtime.nekozukiEnabled ?? true) !== nekoStatus.enabled ||
                (settingsMeta?.runtime.nekozukiBaseUrl ?? "") !== nekoStatus.baseUrl ||
                (settingsMeta?.runtime.nekozukiMode ?? "auto") !== nekoStatus.mode ||
                currentIntelActive !== nekoStatus.effectiveActive;
              if (!changed) return;
              setForm((prev) =>
                prev
                  ? {
                      ...prev,
                      nekozukiEnabled: nekoStatus.enabled,
                      nekozukiBaseUrl: nekoStatus.baseUrl,
                      nekozukiMode: nekoStatus.mode,
                    }
                  : prev,
              );
              if (settingsMeta) {
                onSettingsSaved({
                  ...settingsMeta,
                  runtime: {
                    ...settingsMeta.runtime,
                    nekozukiEnabled: nekoStatus.enabled,
                    nekozukiBaseUrl: nekoStatus.baseUrl,
                    nekozukiMode: nekoStatus.mode,
                  },
                  plugins: {
                    ...settingsMeta.plugins,
                    ...(settingsMeta.plugins.intel
                      ? {
                          intel: settingsMeta.plugins.intel.map((p) =>
                            p.name === "nekozuki"
                              ? { ...p, active: nekoStatus.effectiveActive }
                              : p,
                          ),
                        }
                      : {}),
                  },
                });
              }
            }}
          />
        )}

        {tab === "ui" && (
          <div className="space-y-3">
            <Field label="默认图谱布局算法">
              <Select
                value={uiPrefs.layout}
                onChange={(e) =>
                  onUpdateUiPrefs({ ...uiPrefs, layout: e.target.value as GraphLayoutName })
                }
              >
                <option value="cose">力导向布局 (COSE)</option>
                <option value="breadthfirst">层次树布局 (Breadthfirst DAG)</option>
                <option value="concentric">同心圆布局 (Concentric)</option>
              </Select>
            </Field>

            <div className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <ToggleRow
                label="图谱节点变更时自动适应画布"
                description="收到 SSE 增量事件并新增节点时自动居中缩放"
                checked={uiPrefs.autoFit}
                onChange={(checked) => onUpdateUiPrefs({ ...uiPrefs, autoFit: checked })}
              />
              <ToggleRow
                label="在图谱中显示资产 (Asset) 节点"
                description="显示 Fact 与项目共享资产间的引用边"
                checked={uiPrefs.showAssets}
                onChange={(checked) => onUpdateUiPrefs({ ...uiPrefs, showAssets: checked })}
              />
              <ToggleRow
                label="在图谱中显示保留节点 (__origin__ / __goal__)"
                description="隐藏后可聚焦于探索过程中的有效发现"
                checked={uiPrefs.showReserved}
                onChange={(checked) => onUpdateUiPrefs({ ...uiPrefs, showReserved: checked })}
              />
              <ToggleRow
                label="在图谱中显示未结案探索方向 (幻影节点)"
                description="未认领或进行中的 Possibility 渲染为虚线菱形"
                checked={uiPrefs.showUnclaimed}
                onChange={(checked) => onUpdateUiPrefs({ ...uiPrefs, showUnclaimed: checked })}
              />
            </div>
          </div>
        )}

        {tab === "checkers" && (
          <div className="space-y-3">
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                已注册 Programmatic Checkers
              </div>
              <TagList items={settingsMeta?.checkers.programmatic ?? []} emptyText="暂无注册" />
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                已注册 LLM Judges
              </div>
              <TagList items={settingsMeta?.checkers.llm ?? []} emptyText="暂无注册" />
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                平台插件提供方 (Platform Providers)
              </div>
              {settingsMeta?.plugins.providers?.length ? (
                <ul className="space-y-2">
                  {settingsMeta.plugins.providers.map((provider) => (
                    <li
                      key={provider.kind}
                      className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/50 px-2.5 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-medium text-[var(--color-text)]">
                            {provider.label}
                          </span>
                          <span className="ml-2 font-mono text-[10px] text-[var(--color-muted)]">
                            {provider.kind}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1 font-mono text-[9px]">
                          {provider.checkerName && (
                            <span className="rounded border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/10 px-1.5 py-0.5 text-[var(--color-accent)]">
                              checker: {provider.checkerName}
                            </span>
                          )}
                          {provider.supportsContainer && (
                            <span className="rounded border border-[var(--color-ok)]/40 bg-[var(--color-ok)]/10 px-1.5 py-0.5 text-[var(--color-ok)]">
                              容器启停
                            </span>
                          )}
                          {provider.supportsHint && (
                            <span className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-1.5 py-0.5 text-[var(--color-warn)]">
                              提示获取
                            </span>
                          )}
                        </div>
                      </div>
                      {provider.description && (
                        <p className="mt-1 text-[11px] text-[var(--color-muted)]">
                          {provider.description}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-xs text-[var(--color-muted)]">
                  暂无注册（请在项目设置中配置或通过 CLI 服务启动）
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  环境变量级输入插件
                </div>
                <TagList items={settingsMeta?.plugins.inputs ?? []} emptyText="无" />
              </div>
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  环境变量级输出插件
                </div>
                <TagList items={settingsMeta?.plugins.outputs ?? []} emptyText="无" />
              </div>
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                漏洞知识库插件（Tool & Pi Skill）
              </div>
              {settingsMeta?.plugins.intel?.length ? (
                <div className="space-y-1.5">
                  {settingsMeta.plugins.intel.map((plugin) => (
                    <div
                      key={plugin.name}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--color-border)]/70 bg-[var(--color-panel)]/60 px-2.5 py-2"
                    >
                      <div>
                        <div className="text-[11px] font-medium text-[var(--color-text)]">
                          {plugin.label}{" "}
                          <span className="font-mono text-[10px] text-[var(--color-muted)]">
                            ({plugin.name})
                          </span>
                        </div>
                        {plugin.description && (
                          <div className="mt-0.5 text-[10px] text-[var(--color-muted)]">
                            {plugin.description}
                          </div>
                        )}
                      </div>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          plugin.active
                            ? "bg-[var(--color-ok)]/15 text-[var(--color-ok)]"
                            : "bg-[var(--color-panel-2)] text-[var(--color-muted)]"
                        }`}
                      >
                        {plugin.active ? "● 已激活" : "○ 未配置"}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-[11px] text-[var(--color-muted)]">暂无知识库插件</div>
              )}
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-1.5 text-[11px] font-medium text-[var(--color-text)]">
                当前活跃并发状态
              </div>
              <div className="font-mono text-[11px] text-[var(--color-muted)]">
                全局运行中 Subagent: {settingsMeta?.concurrency.global ?? 0}
              </div>
            </div>
          </div>
        )}

        {tab === "env" && (
          <div className="space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3 font-mono text-[11px]">
            <EnvRow label="databasePath" value={settingsMeta?.environment.databasePath ?? "—"} />
            <EnvRow label="dataRoot" value={settingsMeta?.environment.dataRoot ?? "—"} />
            <EnvRow
              label="webRoot"
              value={settingsMeta?.environment.webRoot || "（未配置静态目录）"}
            />
            <EnvRow
              label="listen"
              value={
                settingsMeta?.environment.listen
                  ? `${settingsMeta.environment.listen.host}:${settingsMeta.environment.listen.port}`
                  : "—"
              }
            />
            <p className="pt-2 font-sans text-[10px] leading-relaxed text-[var(--color-muted)]">
              提示：模型默认选择、并发预算、自定义 Provider 与 API Key 保存于 SQLite
              数据库中；也可通过环境变量（如 OPENAI_API_KEY）配置凭据与监听地址。
            </p>
          </div>
        )}
      </div>
    </Modal>

      <ConfigTransferModal
        open={transferDialog !== null}
        kind={transferDialog?.kind ?? "models"}
        {...(transferDialog?.section ? { section: transferDialog.section } : {})}
        mode={transferDialog?.mode ?? "export"}
        onClose={() => setTransferDialog(null)}
        onImportedModels={handleImportedModels}
        onImportedConcurrency={handleImportedConcurrency}
        onImportedGlobal={handleImportedGlobal}
      />
    </>
  );
}

function ModeChoiceCard({
  selected,
  title,
  badge,
  description,
  accent = false,
  onSelect,
}: {
  selected: boolean;
  title: string;
  badge: string;
  description: string;
  accent?: boolean;
  onSelect: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`flex cursor-pointer flex-col rounded-lg border p-3 text-left transition-all ${
        selected
          ? "border-[var(--color-accent)] bg-[var(--color-accent)]/10 shadow-[inset_0_0_0_1px_rgba(99,179,237,0.18)]"
          : "border-[var(--color-border)] bg-[var(--color-panel-2)]/30 hover:border-[var(--color-muted)]/60 hover:bg-[var(--color-panel-2)]/60"
      }`}
    >
      <div className="mb-1.5 flex w-full items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-xs font-medium text-[var(--color-text)]">
          <span
            className={`inline-block h-3 w-3 rounded-full border p-[2px] ${
              selected ? "border-[var(--color-accent)]" : "border-[var(--color-muted)]/60"
            }`}
          >
            {selected && <span className="block h-full w-full rounded-full bg-[var(--color-accent)]" />}
          </span>
          {title}
        </span>
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] ${
            selected || accent
              ? "border border-[var(--color-accent)]/35 bg-[var(--color-accent)]/12 text-[var(--color-accent)]"
              : "border border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-muted)]"
          }`}
        >
          {badge}
        </span>
      </div>
      <p className="text-[10px] leading-relaxed text-[var(--color-muted)]">{description}</p>
    </button>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}): React.ReactElement {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-2">
      <div>
        <div className="text-xs text-[var(--color-text)]">{label}</div>
        <div className="text-[10px] leading-snug text-[var(--color-muted)]">{description}</div>
      </div>
      <span className="relative inline-flex shrink-0 items-center">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span className="h-5 w-9 rounded-full border border-[var(--color-border)] bg-[var(--color-bg)] transition-colors peer-checked:border-[var(--color-accent)] peer-checked:bg-[var(--color-accent)]/85" />
        <span className="pointer-events-none absolute left-0.5 h-3.5 w-3.5 rounded-full bg-[var(--color-text)] shadow-xs transition-transform peer-checked:translate-x-4 peer-checked:bg-white" />
      </span>
    </label>
  );
}

function TagList({ items, emptyText }: { items: string[]; emptyText: string }): React.ReactElement {
  if (items.length === 0) {
    return <span className="text-xs text-[var(--color-muted)]">{emptyText}</span>;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item) => (
        <span
          key={item}
          className="rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-2 py-0.5 font-mono text-[10px] text-[var(--color-accent)]"
        >
          {item}
        </span>
      ))}
    </div>
  );
}

function EnvRow({ label, value }: { label: string; value: string }): React.ReactElement {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-[var(--color-border)]/50 py-1.5 last:border-b-0">
      <span className="text-[var(--color-muted)]">{label}</span>
      <span className="break-all text-right text-[var(--color-text)]">{value}</span>
    </div>
  );
}
