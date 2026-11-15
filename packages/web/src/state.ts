import type { GraphEvent, TaskGraph } from "./api.ts";

export type SelectedNode =
  | { kind: "fact"; id: string }
  | { kind: "possibility"; id: string }
  | { kind: "goal"; id: string }
  | { kind: "asset"; id: string }
  | null;

export type GraphLayoutName = "cose" | "breadthfirst" | "concentric";

export interface UiPreferences {
  layout: GraphLayoutName;
  autoFit: boolean;
  showAssets: boolean;
  showReserved: boolean;
  showUnclaimed: boolean;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  layout: "cose",
  autoFit: true,
  showAssets: true,
  showReserved: true,
  showUnclaimed: true,
};

const PREFS_STORAGE_KEY = "suisei.ui.preferences.v1";

export function loadUiPreferences(): UiPreferences {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_UI_PREFERENCES;
    }
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_UI_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UiPreferences>;
    const layout =
      parsed.layout === "cose" || parsed.layout === "breadthfirst" || parsed.layout === "concentric"
        ? parsed.layout
        : DEFAULT_UI_PREFERENCES.layout;
    return {
      layout,
      autoFit:
        typeof parsed.autoFit === "boolean" ? parsed.autoFit : DEFAULT_UI_PREFERENCES.autoFit,
      showAssets:
        typeof parsed.showAssets === "boolean"
          ? parsed.showAssets
          : DEFAULT_UI_PREFERENCES.showAssets,
      showReserved:
        typeof parsed.showReserved === "boolean"
          ? parsed.showReserved
          : DEFAULT_UI_PREFERENCES.showReserved,
      showUnclaimed:
        typeof parsed.showUnclaimed === "boolean"
          ? parsed.showUnclaimed
          : DEFAULT_UI_PREFERENCES.showUnclaimed,
    };
  } catch {
    return DEFAULT_UI_PREFERENCES;
  }
}

export function saveUiPreferences(prefs: UiPreferences): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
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
      const exists = current.possibilities.some((p) => p.id === event.possibility.id);
      if (!exists) {
        return {
          ...current,
          possibilities: [...current.possibilities, event.possibility],
        };
      }
      return {
        ...current,
        possibilities: current.possibilities.map((p) =>
          p.id === event.possibility.id
            ? {
                ...event.possibility,
                sources: event.possibility.sources ?? p.sources,
              }
            : p,
        ),
      };
    }
    case "goal_added": {
      if (current.goals.some((g) => g.id === event.goal.id)) {
        return current;
      }
      return { ...current, goals: [...current.goals, event.goal] };
    }
    case "goal_satisfied": {
      return {
        ...current,
        goals: current.goals.map((goal) => (goal.id === event.goal.id ? event.goal : goal)),
      };
    }
    case "asset_updated": {
      const idx = current.assets.findIndex((a) => a.id === event.asset.id);
      if (idx === -1) {
        return { ...current, assets: [...current.assets, event.asset] };
      }
      const assets = [...current.assets];
      assets[idx] = event.asset;
      return { ...current, assets };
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
