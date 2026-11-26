import { useEffect, useState } from "react";
import {
  api,
  type ModelCatalogResponse,
  type RuntimeSettings,
  type SchedulePolicy,
  type SettingsResponse,
  type ThinkingLevel,
} from "../api.ts";
import type { GraphLayoutName, UiPreferences } from "../state.ts";
import { extractProviderFromModelRef, ModelInput } from "./ModelPicker.tsx";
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
  onOpenModels?: () => void;
  onClose: () => void;
}

type SettingsTab = "runtime" | "web-access" | "vollection" | "nekozuki" | "ui" | "checkers" | "env";

export function SettingsModal({
  open,
  settingsMeta,
  modelCatalog = null,
  uiPrefs,
  onUpdateUiPrefs,
  onSettingsSaved,
  onRefreshSettings,
  onOpenModels,
  onClose,
}: SettingsModalProps): React.ReactElement | null {
  const [tab, setTab] = useState<SettingsTab>("runtime");
  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState("720");
  const [autoHintMinutesInput, setAutoHintMinutesInput] = useState("0");
  const [autoHintRoundsInput, setAutoHintRoundsInput] = useState("0");
  const [autoHintTokensMInput, setAutoHintTokensMInput] = useState("0");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    if (settingsMeta) {
      setForm({ ...settingsMeta.runtime });
      setTimeoutSeconds(String(Math.round(settingsMeta.runtime.timeoutMs / 1000)));
      setAutoHintMinutesInput(String(settingsMeta.runtime.autoHintAfterMinutes ?? 0));
      setAutoHintRoundsInput(String(settingsMeta.runtime.autoHintAfterRounds ?? 0));
      setAutoHintTokensMInput(String(settingsMeta.runtime.autoHintAfterTokensM ?? 0));
    }
  }, [open, settingsMeta]);

  const handleSaveRuntime = async (): Promise<void> => {
    if (!form) return;
    const timeoutSecNum = Number(timeoutSeconds);
    if (!Number.isFinite(timeoutSecNum) || timeoutSecNum < 1 || timeoutSecNum > 900) {
      setError("Subagent 超时时间必须在 1 ~ 900 秒（15 分钟）之间");
      return;
    }
    if (
      form.maxConcurrentSubagents < 1 ||
      form.maxConcurrentPerTask < 1 ||
      form.maxConcurrentPerProvider < 1 ||
      form.maxRounds < 1 ||
      form.maxDispatchPerRound < 1 ||
      form.platformMaxContainers < 1 ||
      form.maxConcurrentTasks < 1
    ) {
      setError("并发上限、平台最大容器数、轮数与派发数量均需 >= 1");
      return;
    }
    if (form.maxConcurrentRemoteTasks < 0 || form.maxConcurrentLocalTasks < 0) {
      setError("含远程/不含远程任务并发上限不能小于 0");
      return;
    }
    if (form.maxConcurrentRemoteTasks > form.platformMaxContainers) {
      setError(
        `含远程环境任务并发上限 (${form.maxConcurrentRemoteTasks}) 不能超过平台最大容器数 (${form.platformMaxContainers})`,
      );
      return;
    }
    if (form.maxConcurrentRemoteTasks > form.maxConcurrentTasks) {
      setError(
        `含远程环境任务并发上限 (${form.maxConcurrentRemoteTasks}) 不能超过调度总并发上限 (${form.maxConcurrentTasks})`,
      );
      return;
    }
    if (form.maxConcurrentLocalTasks > form.maxConcurrentTasks) {
      setError(
        `不含远程环境任务并发上限 (${form.maxConcurrentLocalTasks}) 不能超过调度总并发上限 (${form.maxConcurrentTasks})`,
      );
      return;
    }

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
        timeoutMs: Math.round(timeoutSecNum * 1000),
        autoHintAfterMinutes: parsedHintMinutes,
        autoHintAfterRounds: parsedHintRounds,
        autoHintAfterTokensM: parsedHintTokensM,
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
      setTimeoutSeconds(String(Math.round(result.runtime.timeoutMs / 1000)));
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
    { id: "runtime", label: "模型与调度" },
    { id: "web-access", label: "联网搜索" },
    { id: "vollection", label: "漏洞库" },
    { id: "nekozuki", label: "技巧库" },
    { id: "ui", label: "图谱与界面" },
    { id: "checkers", label: "Checker" },
    { id: "env", label: "运行环境" },
  ];

  return (
    <Modal
      open={open}
      title="系统设置"
      subtitle="配置模型路由、并发限制、图谱视图偏好与运行时状态"
      widthClass="max-w-3xl"
      onClose={onClose}
      footer={
        tab === "runtime" ? (
          <>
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
          </>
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

          <Button
            size="xs"
            variant="ghost"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
          >
            {refreshing ? "刷新中…" : "刷新状态"}
          </Button>
        </div>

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

        {tab === "runtime" && form && (
          <div className="space-y-4">
            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="text-[11px] font-medium text-[var(--color-text)]">
                  分角色模型配置
                </div>
                {onOpenModels && (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      onClose();
                      onOpenModels();
                    }}
                  >
                    管理 Provider / API Key / 测试 →
                  </Button>
                )}
              </div>
              <div className="space-y-2.5">
                <Field
                  label="探索 Subagent 模型 (agentModel)"
                  hint="留空则使用 Pi 默认模型或环境变量 SUISEI_AGENT_MODEL"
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
                  hint="负责读取图谱、声明新方向与派发决策"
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
                  hint="仅在结构规则出现灰色重叠或需要读 progress.log 判定停滞时按需调用，留空则沿用 Planner 模型"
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
                  hint="spec §6.2 约束：建议与探索模型使用不同 provider，避免自证"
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
                  hint="供 inspect_image 工具单轮看图使用（自动转 PNG 放大去噪，不占用主对话历史）；留空则沿用支持图像的 agentModel"
                >
                  <ModelInput
                    value={form.visionModel ?? ""}
                    onChange={(next) => setForm({ ...form, visionModel: next })}
                    catalog={modelCatalog}
                    placeholder="留空则回退至支持图像的 agentModel"
                  />
                </Field>

                {(() => {
                  const agentProv = extractProviderFromModelRef(form.agentModel, modelCatalog);
                  const judgeProv = extractProviderFromModelRef(form.judgeModel, modelCatalog);
                  if (agentProv && judgeProv && agentProv === judgeProv) {
                    return (
                      <div className="rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2.5 py-1.5 text-[10px] text-[var(--color-warn)]">
                        提示：探索 Agent 与 Judge 当前使用同一 Provider（{agentProv}），spec §6.2
                        建议更换不同 Provider 以保证独立评判。
                      </div>
                    );
                  }
                  return null;
                })()}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Field label="Provider 限流分组名">
                    <TextInput
                      value={form.provider}
                      onChange={(e) => setForm({ ...form, provider: e.target.value })}
                      placeholder="例如：openai"
                    />
                  </Field>
                  <Field label="思考深度 (Thinking Level)">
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
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2.5 text-[11px] font-medium text-[var(--color-text)]">
                三层并发与运行循环预算
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field label="全局并发上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxConcurrentSubagents}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        maxConcurrentSubagents: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                  />
                </Field>
                <Field label="单任务并发上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxConcurrentPerTask}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        maxConcurrentPerTask: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                  />
                </Field>
                <Field label="单 Provider 上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxConcurrentPerProvider}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        maxConcurrentPerProvider: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                  />
                </Field>
              </div>

              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field label="单 Agent 超时 (秒, 上限 900)">
                  <TextInput
                    type="number"
                    min={1}
                    max={900}
                    value={timeoutSeconds}
                    onChange={(e) => setTimeoutSeconds(e.target.value)}
                  />
                </Field>
                <Field label="单次运行最大轮数">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxRounds}
                    onChange={(e) =>
                      setForm({ ...form, maxRounds: Math.max(1, Number(e.target.value) || 1) })
                    }
                  />
                </Field>
                <Field label="每轮最大派发数">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxDispatchPerRound}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        maxDispatchPerRound: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                  />
                </Field>
              </div>
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-1 text-[11px] font-medium text-[var(--color-text)]">
                平台提示自动获取策略 (Auto Hint)
              </div>
              <p className="mb-2.5 text-[10px] text-[var(--color-muted)]">
                当支持提示的平台题目在运行期间超过任一设定阈值且尚未获取提示时，系统将自动向平台获取提示、写入 Fact 图谱并实时广播给探索中的 Agent（0 表示关闭该项触发）。
              </p>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field label="超过运行分钟数 (分钟)" hint="按任务累计活跃运行时间计算，0 为关闭">
                  <TextInput
                    type="number"
                    min={0}
                    step="any"
                    value={autoHintMinutesInput}
                    onChange={(e) => setAutoHintMinutesInput(e.target.value)}
                    placeholder="0"
                  />
                </Field>
                <Field label="超过探索轮数 (轮)" hint="跑完设定轮数并进入下一轮时触发，0 为关闭">
                  <TextInput
                    type="number"
                    min={0}
                    step={1}
                    value={autoHintRoundsInput}
                    onChange={(e) => setAutoHintRoundsInput(e.target.value)}
                    placeholder="0"
                  />
                </Field>
                <Field label="超过 Token 数 (M)" hint="单位为百万 Token (1M = 1,000,000)，0 为关闭">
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

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                任务队列自动调度与并发约束
              </div>

              <div className="mb-3 space-y-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-2.5 py-1.5">
                <ToggleRow
                  label="启用队列自动调度 (TaskScheduler)"
                  description="开启后，有空余槽位时自动按队列顺序启动 pending / active 任务并托管远程容器启停"
                  checked={form.autoScheduleEnabled}
                  onChange={(checked) => setForm({ ...form, autoScheduleEnabled: checked })}
                />
                <div className="border-t border-[var(--color-border)]/50 pt-1.5">
                  <ToggleRow
                    label="超过最大轮数后自动重排至队尾"
                    description="开启后，任务跑满 maxRounds 仍未完成时（未被手动暂停/停止或触发熔断），自动移至调度队列末尾等待空余槽位继续运行；默认关闭"
                    checked={form.requeueOnMaxRounds ?? false}
                    onChange={(checked) => setForm({ ...form, requeueOnMaxRounds: checked })}
                  />
                </div>
                <div className="border-t border-[var(--color-border)]/50 pt-1.5">
                  <ToggleRow
                    label="启用 Fact 内容 LLM 语义去重"
                    description="开启后，写入非保留路径 Fact 时由 LLM 判断是否与同任务已有事实等价（重复则复用既有 Fact ID）；关闭后仅保留精确文本去重"
                    checked={form.factDedupEnabled}
                    onChange={(checked) => setForm({ ...form, factDedupEnabled: checked })}
                  />
                </div>
                <div className="border-t border-[var(--color-border)]/50 pt-1.5">
                  <ToggleRow
                    label="启用公网情报检索扩展 (pi-web-access)"
                    description="开启后，DiscoverAgent 可使用 web_search / fetch_content 检索公开 CVE、PoC 与文档（详细搜索源与 API Key 可在「联网搜索」标签页配置）"
                    checked={form.webAccessEnabled ?? true}
                    onChange={(checked) => setForm({ ...form, webAccessEnabled: checked })}
                  />
                </div>
                <div className="border-t border-[var(--color-border)]/50 pt-1.5">
                  <ToggleRow
                    label="启用基于实际因果复杂度的动态 Subagent 并发配额"
                    description="默认开启；第 1 轮保守单线探路，后续轮次按实时分支数、剩余 Flag 数与有效产出率在 1..每轮最大派发数 之间自动扩缩容（关闭则按固定并发派发）"
                    checked={form.dynamicSubagentBudget ?? true}
                    onChange={(checked) => setForm({ ...form, dynamicSubagentBudget: checked })}
                  />
                </div>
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
                    <option value="solves_desc">按解题数从高到低（预留扩展）</option>
                    <option value="solves_asc">按解题数从低到高（预留扩展）</option>
                    <option value="difficulty_asc">按难度从低到高（预留扩展）</option>
                    <option value="difficulty_desc">按难度从高到低（预留扩展）</option>
                  </Select>
                </Field>

                <Field label="平台最大容器数" hint="物理/平台可同时存活容器总上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.platformMaxContainers}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        platformMaxContainers: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
                  />
                </Field>

                <Field label="同时调度任务总量上限" hint="含远程 + 不含远程同时运行总和上限">
                  <TextInput
                    type="number"
                    min={1}
                    value={form.maxConcurrentTasks}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        maxConcurrentTasks: Math.max(1, Number(e.target.value) || 1),
                      })
                    }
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
                      max={Math.min(form.platformMaxContainers, form.maxConcurrentTasks)}
                      value={form.maxConcurrentRemoteTasks}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        setForm({
                          ...form,
                          maxConcurrentRemoteTasks: Number.isFinite(raw)
                            ? Math.max(0, Math.floor(raw))
                            : 0,
                        });
                      }}
                    />
                  </Field>
                  <Field label="不含远程并发上限" hint={`<= ${form.maxConcurrentTasks}`}>
                    <TextInput
                      type="number"
                      min={0}
                      max={form.maxConcurrentTasks}
                      value={form.maxConcurrentLocalTasks}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        setForm({
                          ...form,
                          maxConcurrentLocalTasks: Number.isFinite(raw)
                            ? Math.max(0, Math.floor(raw))
                            : 0,
                        });
                      }}
                    />
                  </Field>
                </div>
              </div>

              {(form.maxConcurrentRemoteTasks > form.platformMaxContainers ||
                form.maxConcurrentRemoteTasks > form.maxConcurrentTasks ||
                form.maxConcurrentLocalTasks > form.maxConcurrentTasks) && (
                <div className="mt-2 rounded border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/10 px-2.5 py-1.5 text-[11px] text-[var(--color-danger)]">
                  配置冲突：含远程环境并发需 {"<="} 平台最大容器数与总量上限，不含远程环境并发需{" "}
                  {"<="} 总量上限。
                </div>
              )}
              {form.maxConcurrentRemoteTasks <= form.platformMaxContainers &&
                form.maxConcurrentRemoteTasks <= form.maxConcurrentTasks &&
                form.maxConcurrentLocalTasks <= form.maxConcurrentTasks &&
                form.maxConcurrentRemoteTasks + form.maxConcurrentLocalTasks >
                  form.maxConcurrentTasks && (
                  <div className="mt-2 rounded border border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-2.5 py-1.5 text-[10px] text-[var(--color-muted)]">
                    提示：混合执行时仍严格受总并发上限 ({form.maxConcurrentTasks})
                    约束，实际总运行数不会超过 {form.maxConcurrentTasks}。
                  </div>
                )}
            </div>
          </div>
        )}

        {tab === "web-access" && (
          <WebAccessSettingsTab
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
            onStatusSynced={(volStatus) => {
              const currentIntelActive =
                settingsMeta?.plugins.intel?.find((p) => p.name === "vollection")?.active ?? false;
              const changed =
                (settingsMeta?.runtime.vollectionBaseUrl ?? "") !== volStatus.baseUrl ||
                (settingsMeta?.runtime.vollectionMode ?? "auto") !== volStatus.mode ||
                currentIntelActive !== volStatus.effectiveActive;
              if (!changed) return;
              setForm((prev) =>
                prev
                  ? {
                      ...prev,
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
            onStatusSynced={(nekoStatus) => {
              const currentIntelActive =
                settingsMeta?.plugins.intel?.find((p) => p.name === "nekozuki")?.active ?? false;
              const changed =
                (settingsMeta?.runtime.nekozukiBaseUrl ?? "") !== nekoStatus.baseUrl ||
                (settingsMeta?.runtime.nekozukiMode ?? "auto") !== nekoStatus.mode ||
                currentIntelActive !== nekoStatus.effectiveActive;
              if (!changed) return;
              setForm((prev) =>
                prev
                  ? {
                      ...prev,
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
    <label className="flex cursor-pointer items-start justify-between gap-3 py-1">
      <div>
        <div className="text-xs text-[var(--color-text)]">{label}</div>
        <div className="text-[10px] text-[var(--color-muted)]">{description}</div>
      </div>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-1 h-3.5 w-3.5 accent-[var(--color-accent)]"
      />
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
