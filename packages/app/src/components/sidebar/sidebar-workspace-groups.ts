import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { TabGroupColor } from "@/workspace-tabs/tab-groups";

export interface SidebarWorkspaceGroup {
  id: string;
  name: string;
  collapsed: boolean;
  color?: TabGroupColor;
  workspaceKeys: string[];
}

export type SidebarWorkspaceGroups = Record<string, SidebarWorkspaceGroup[]>;

export const EMPTY_WORKSPACE_GROUPS: SidebarWorkspaceGroup[] = [];
const STORAGE_KEY = "sidebar-project-workspace-groups";

export function splitWorkspaceGroups<T extends { workspaceKey: string }>(
  workspaces: T[],
  groups: readonly SidebarWorkspaceGroup[],
) {
  const rowsByGroupId = new Map<string, T[]>();
  if (groups.length === 0) return { ungrouped: workspaces, rowsByGroupId };

  const groupByWorkspaceKey = new Map<string, string>();
  for (const group of groups) {
    for (const key of group.workspaceKeys) groupByWorkspaceKey.set(key, group.id);
  }

  const ungrouped: T[] = [];
  for (const workspace of workspaces) {
    const id = groupByWorkspaceKey.get(workspace.workspaceKey);
    if (!id) {
      ungrouped.push(workspace);
      continue;
    }
    const rows = rowsByGroupId.get(id);
    if (rows) rows.push(workspace);
    else rowsByGroupId.set(id, [workspace]);
  }
  return { ungrouped, rowsByGroupId };
}

interface SidebarWorkspaceGroupStore {
  projects: SidebarWorkspaceGroups;
  assign: (projectKey: string, workspaceKey: string, groupId: string | null) => void;
  assignMany: (projectKey: string, workspaceKeys: string[], groupId: string | null) => void;
  create: (projectKey: string, workspaceKey: string, name: string) => void;
  createMany: (projectKey: string, workspaceKeys: string[], name: string) => void;
  update: (
    projectKey: string,
    groupId: string,
    patch: Partial<Pick<SidebarWorkspaceGroup, "name" | "collapsed" | "color">>,
  ) => void;
  remove: (projectKey: string, groupId: string) => void;
}

function assignWorkspaces(
  groups: SidebarWorkspaceGroup[],
  workspaceKeys: string[],
  groupId: string | null,
): SidebarWorkspaceGroup[] {
  if (groupId && !groups.some((group) => group.id === groupId)) return groups;
  if (
    workspaceKeys.every(
      (key) => (groups.find((group) => group.workspaceKeys.includes(key))?.id ?? null) === groupId,
    )
  ) {
    return groups;
  }
  const moving = new Set(workspaceKeys);
  return groups
    .map((group) => {
      if (group.id === groupId) {
        return {
          ...group,
          workspaceKeys: [...new Set([...group.workspaceKeys, ...workspaceKeys])],
        };
      }
      return group.workspaceKeys.some((key) => moving.has(key))
        ? { ...group, workspaceKeys: group.workspaceKeys.filter((key) => !moving.has(key)) }
        : group;
    })
    .filter((group) => group.workspaceKeys.length > 0);
}

export const useSidebarWorkspaceGroups = create<SidebarWorkspaceGroupStore>()(
  persist(
    (set, get) => {
      function changeProject(
        projectKey: string,
        change: (groups: SidebarWorkspaceGroup[]) => SidebarWorkspaceGroup[],
      ) {
        const { projects } = get();
        const groups = projects[projectKey] ?? EMPTY_WORKSPACE_GROUPS;
        const nextGroups = change(groups);
        if (nextGroups === groups) return;

        const nextProjects = { ...projects };
        if (nextGroups.length > 0) nextProjects[projectKey] = nextGroups;
        else delete nextProjects[projectKey];
        set({ projects: nextProjects });
      }

      const assignMany: SidebarWorkspaceGroupStore["assignMany"] = (projectKey, keys, groupId) =>
        changeProject(projectKey, (groups) => assignWorkspaces(groups, keys, groupId));
      const createMany: SidebarWorkspaceGroupStore["createMany"] = (projectKey, keys, name) => {
        if (keys.length === 0) return;
        changeProject(projectKey, (groups) => [
          ...assignWorkspaces(groups, keys, null),
          {
            id:
              globalThis.crypto?.randomUUID?.() ??
              `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            name,
            collapsed: false,
            workspaceKeys: [...new Set(keys)],
          },
        ]);
      };

      return {
        projects: {},
        assign: (projectKey, key, groupId) => assignMany(projectKey, [key], groupId),
        assignMany,
        create: (projectKey, key, name) => createMany(projectKey, [key], name),
        createMany,
        update: (projectKey, groupId, patch) =>
          changeProject(projectKey, (groups) =>
            groups.map((group) => (group.id === groupId ? { ...group, ...patch } : group)),
          ),
        remove: (projectKey, groupId) =>
          changeProject(projectKey, (groups) => groups.filter((group) => group.id !== groupId)),
      };
    },
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => AsyncStorage),
      partialize: ({ projects }) => ({ projects }),
    },
  ),
);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    if (event.newValue !== null) {
      void useSidebarWorkspaceGroups.persist.rehydrate();
    }
  });
}
