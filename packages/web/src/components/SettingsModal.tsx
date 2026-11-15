import { useEffect, useState } from "react";
import { api, type RuntimeSettings, type SettingsResponse, type ThinkingLevel } from "../api.ts";
import type { GraphLayoutName, UiPreferences } from "../state.ts";
import { Button, Field, Modal, Select, TextInput } from "./ui.tsx";

interface SettingsModalProps {
  open: boolean;
  settingsMeta: SettingsResponse | null;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (next: UiPreferences) => void;
  onSettingsSaved: (updated: SettingsResponse) => void;
  onRefreshSettings: () => Promise<void>;
  onClose: () => void;
}

type SettingsTab = "runtime" | "ui" | "checkers" | "env";

export function SettingsModal({
  open,
  settingsMeta,
  uiPrefs,
  onUpdateUiPrefs,
  onSettingsSaved,
  onRefreshSettings,
  onClose,
}: SettingsModalProps): React.ReactElement | null {
  const [tab, setTab] = useState<SettingsTab>("runtime");
  const [form, setForm] = useState<RuntimeSettings | null>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState("900");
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
    }
  }, [open, settingsMeta]);

  const handleSaveRuntime = async (): Promise<void> => {
    if (!form) return;
    const timeoutSecNum = Number(timeoutSeconds);
    if (!Number.isFinite(timeoutSecNum) || timeoutSecNum < 1) {
      setError("Subagent 超时时间必须 >= 1 秒");
      return;
    }
    if (
      form.maxConcurrentSubagents < 1 ||
      form.maxConcurrentPerTask < 1 ||
      form.maxConcurrentPerProvider < 1 ||
      form.maxRounds < 1 ||
      form.maxDispatchPerRound < 1
    ) {
      setError("并发上限、轮数与派发数量均需 >= 1");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Partial<RuntimeSettings> = {
        ...form,
        timeoutMs: Math.round(timeoutSecNum * 1000),
      };
      const result = await api.updateSettings(payload);
      const nextMeta: SettingsResponse = settingsMeta
        ? { ...settingsMeta, runtime: result.runtime }
        : {
            runtime: result.runtime,
            checkers: { programmatic: [], llm: [] },
            plugins: { inputs: [], outputs: [] },
            concurrency: { global: 0, perTask: {}, perProvider: {} },
            environment: {},
          };
      onSettingsSaved(nextMeta);
      setForm({ ...result.runtime });
      setTimeoutSeconds(String(Math.round(result.runtime.timeoutMs / 1000)));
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
    { id: "ui", label: "图谱与界面" },
    { id: "checkers", label: "Checker 与插件" },
    { id: "env", label: "运行环境" },
  ];

  return (
    <Modal
      open={open}
      title="系统设置"
      subtitle="配置模型路由、并发限制、图谱视图偏好与运行时状态"
      widthClass="max-w-2xl"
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
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] pb-2">
          <div className="flex flex-wrap gap-1">
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setError(null);
                  setNotice(null);
                }}
                className={`cursor-pointer rounded px-2.5 py-1 text-xs transition-colors ${
                  tab === item.id
                    ? "bg-[var(--color-panel-2)] font-medium text-[var(--color-text)]"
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
              <div className="mb-2.5 text-[11px] font-medium text-[var(--color-text)]">
                分角色模型配置
              </div>
              <div className="space-y-2.5">
                <Field
                  label="探索 Subagent 模型 (agentModel)"
                  hint="留空则使用 Pi 默认模型或环境变量 SUISEI_AGENT_MODEL"
                >
                  <TextInput
                    value={form.agentModel}
                    onChange={(e) => setForm({ ...form, agentModel: e.target.value })}
                    placeholder="例如：openai/gpt-5-mini"
                  />
                </Field>

                <Field
                  label="主控 Planner 模型 (plannerModel)"
                  hint="负责读取图谱、声明新方向与派发决策"
                >
                  <TextInput
                    value={form.plannerModel}
                    onChange={(e) => setForm({ ...form, plannerModel: e.target.value })}
                    placeholder="例如：openai/gpt-5"
                  />
                </Field>

                <Field
                  label="独立评判 Judge 模型 (judgeModel)"
                  hint="spec §6.2 约束：建议与探索模型使用不同 provider，避免自证"
                >
                  <TextInput
                    value={form.judgeModel}
                    onChange={(e) => setForm({ ...form, judgeModel: e.target.value })}
                    placeholder="例如：anthropic/claude-opus-4-8"
                  />
                </Field>

                <div className="grid grid-cols-2 gap-2.5">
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
                    </Select>
                  </Field>
                </div>
              </div>
            </div>

            <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
              <div className="mb-2.5 text-[11px] font-medium text-[var(--color-text)]">
                三层并发与运行循环预算
              </div>
              <div className="grid grid-cols-3 gap-2.5">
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

              <div className="mt-2.5 grid grid-cols-3 gap-2.5">
                <Field label="单 Agent 超时 (秒)">
                  <TextInput
                    type="number"
                    min={1}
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
          </div>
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

            <div className="grid grid-cols-2 gap-3">
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  输入侧插件
                </div>
                <TagList items={settingsMeta?.plugins.inputs ?? []} emptyText="无" />
              </div>
              <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/50 p-3">
                <div className="mb-2 text-[11px] font-medium text-[var(--color-text)]">
                  输出侧插件
                </div>
                <TagList items={settingsMeta?.plugins.outputs ?? []} emptyText="无" />
              </div>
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
              提示：模型运行设置保存于 SQLite 数据库中；数据库路径、API 密钥（如
              OPENAI_API_KEY）与网络监听地址通过环境变量配置。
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
