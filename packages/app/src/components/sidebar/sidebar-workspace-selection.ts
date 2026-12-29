import { createContext } from "react";
import { create } from "zustand";

export const SidebarWorkspaceSelectionContext = createContext<{
  projectKey: string;
  key: string;
  visibleKeys: () => string[];
} | null>(null);

export interface SidebarWorkspaceSelection {
  scope: string | null;
  anchor: string | null;
  keys: string[];
}

export interface WorkspaceSelectionModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export const useSidebarWorkspaceSelection = create<SidebarWorkspaceSelection>(() => ({
  scope: null,
  anchor: null,
  keys: [],
}));

export function selectSidebarWorkspace(
  current: SidebarWorkspaceSelection,
  scope: string,
  visible: string[],
  key: string,
  modifiers: WorkspaceSelectionModifiers,
): SidebarWorkspaceSelection {
  const sameScope = current.scope === scope;
  const start = sameScope && current.anchor ? visible.indexOf(current.anchor) : -1;
  const end = visible.indexOf(key);
  if (modifiers.shiftKey && start >= 0 && end >= 0) {
    return {
      scope,
      anchor: current.anchor,
      keys: visible.slice(Math.min(start, end), Math.max(start, end) + 1),
    };
  }
  if (sameScope && (modifiers.ctrlKey || modifiers.metaKey)) {
    const kept = current.keys.filter((selected) => visible.includes(selected));
    const keys = kept.includes(key) ? kept.filter((selected) => selected !== key) : [...kept, key];
    return { scope, anchor: key, keys };
  }
  return { scope, anchor: key, keys: [key] };
}

export function sidebarWorkspaceSelectionTargets(
  scope: { key: string; visibleKeys: () => string[] } | null,
  key: string,
): string[] {
  const selection = useSidebarWorkspaceSelection.getState();
  if (!scope || selection.scope !== scope.key || !selection.keys.includes(key)) return [key];
  const selected = new Set(selection.keys);
  const targets = scope.visibleKeys().filter((candidate) => selected.has(candidate));
  return targets.includes(key) ? targets : [key];
}
