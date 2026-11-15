import { useId } from "react";
import type { ModelCatalogEntry, ModelCatalogResponse } from "../api.ts";
import { Select, TextInput } from "./ui.tsx";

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
            className="w-40 shrink-0 font-mono text-[11px]"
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
