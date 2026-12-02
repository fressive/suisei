import { useId, useState } from "react";
import type { ModelCatalogEntry, ModelCatalogResponse } from "../api.ts";
import { Button, Select, TextInput } from "./ui.tsx";

export const FIVE_ROLE_MODEL_KEYS = [
  "agentModel",
  "plannerModel",
  "supervisorModel",
  "judgeModel",
  "visionModel",
] as const;

export type RoleModelKey = (typeof FIVE_ROLE_MODEL_KEYS)[number];

/** Return a shallow copy with all five agent/orchestration role models set to `model`. */
export function applyUnifiedModelToRoles<
  T extends Partial<Record<RoleModelKey, string>>,
>(target: T, model: string): T {
  const normalized = model.trim();
  return {
    ...target,
    agentModel: normalized,
    plannerModel: normalized,
    supervisorModel: normalized,
    judgeModel: normalized,
    visionModel: normalized,
  };
}

export function extractProviderFromModelRef(
  ref: string,
  catalog?: ModelCatalogResponse | null,
): string | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const candidate = trimmed.slice(0, slashIdx).toLowerCase();
    if (!catalog) return candidate;
    const matchedProvider = catalog.providers.find((p) => p.id.toLowerCase() === candidate);
    if (matchedProvider) return matchedProvider.id;
  }
  const exactModel = catalog?.models.find(
    (m) =>
      m.ref.toLowerCase() === trimmed.toLowerCase() || m.id.toLowerCase() === trimmed.toLowerCase(),
  );
  return exactModel?.provider ?? (slashIdx > 0 ? trimmed.slice(0, slashIdx) : null);
}

interface ModelInputProps {
  value: string;
  onChange: (next: string) => void;
  catalog: ModelCatalogResponse | null;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * Combines free-form `provider/modelId` input (with datalist autocomplete) and
 * a compact catalog selector prioritizing authenticated & custom models.
 */
export function ModelInput({
  value,
  onChange,
  catalog,
  placeholder,
  disabled,
}: ModelInputProps): React.ReactElement {
  const datalistId = useId();
  const sortedModels = sortCatalogModels(catalog?.models ?? []);
  const configuredModels = sortedModels.filter((m) => m.hasAuth || m.isCustom);
  const unconfiguredModels = sortedModels.filter((m) => !m.hasAuth && !m.isCustom);

  const matchedProviderId = extractProviderFromModelRef(value, catalog);
  const matchedProvider = matchedProviderId
    ? catalog?.providers.find((p) => p.id === matchedProviderId)
    : undefined;

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <TextInput
          list={datalistId}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder ?? "例如：openai/gpt-5 或 provider/model-id"}
          className="min-w-0 flex-1 font-mono"
        />
        {sortedModels.length > 0 && (
          <Select
            aria-label="从模型目录快速选择"
            disabled={disabled}
            value={sortedModels.some((m) => m.ref === value) ? value : ""}
            onChange={(e) => {
              if (e.target.value) onChange(e.target.value);
            }}
            className="w-44 shrink-0 font-mono text-[11px]"
          >
            <option value="">选择目录模型…</option>
            {configuredModels.length > 0 && (
              <optgroup label="已配置凭据 / 自定义">
                {configuredModels.map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.hasAuth ? "✓ " : ""}
                    {m.ref}
                  </option>
                ))}
              </optgroup>
            )}
            {unconfiguredModels.length > 0 && (
              <optgroup label="内置目录（需配置 Key）">
                {unconfiguredModels.slice(0, 120).map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.ref}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        )}
      </div>

      <datalist id={datalistId}>
        {sortedModels.slice(0, 300).map((m) => (
          <option key={m.ref} value={m.ref}>
            {m.name} {m.hasAuth ? "(已就绪)" : "(未配置凭据)"}
          </option>
        ))}
      </datalist>

      {value.trim() && matchedProvider && !matchedProvider.hasAuth && (
        <div className="text-[10px] text-[var(--color-warn)]">
          ⚠ Provider “{matchedProvider.id}” 尚未配置 API Key，运行前请在「模型管理 → Provider
          与凭据」中补充。
        </div>
      )}
    </div>
  );
}

export function sortCatalogModels(models: readonly ModelCatalogEntry[]): ModelCatalogEntry[] {
  return [...models].sort((a, b) => {
    if (a.hasAuth !== b.hasAuth) return a.hasAuth ? -1 : 1;
    if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
    return a.ref.localeCompare(b.ref);
  });
}

interface UnifiedModelBarProps {
  catalog: ModelCatalogResponse | null;
  onApplyAll: (model: string) => void;
  onClearAll?: () => void;
  disabled?: boolean;
  title?: string;
  hint?: string;
}

/**
 * One-click picker that assigns a single chosen model across all 5 role fields
 * (agent, planner, supervisor, judge, vision).
 */
export function UnifiedModelBar({
  catalog,
  onApplyAll,
  onClearAll,
  disabled,
  title = "一键设置全部 5 个角色模型",
  hint = "选择一个模型后，一键同步填充 agent / planner / supervisor / judge / vision",
}: UnifiedModelBarProps): React.ReactElement {
  const [selectedModel, setSelectedModel] = useState("");

  const trimmed = selectedModel.trim();

  return (
    <div className="mb-3 rounded-lg border border-[var(--color-accent)]/30 bg-[var(--color-accent)]/6 p-2.5">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] font-medium text-[var(--color-text)]">{title}</div>
        <div className="text-[10px] text-[var(--color-muted)]">{hint}</div>
      </div>
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <ModelInput
            value={selectedModel}
            onChange={setSelectedModel}
            catalog={catalog}
            disabled={disabled}
            placeholder="输入或从右侧目录选择统一模型…"
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="primary"
            disabled={disabled || !trimmed}
            onClick={() => {
              if (!trimmed) return;
              onApplyAll(trimmed);
            }}
            title="将下方 5 个角色模型字段全部设为所选模型"
          >
            一键应用到全部 5 个
          </Button>
          {onClearAll && (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                setSelectedModel("");
                onClearAll();
              }}
              title="清空全部 5 个模型覆盖，恢复继承全局设置"
            >
              全部清空
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
