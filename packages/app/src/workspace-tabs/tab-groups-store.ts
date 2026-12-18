import { getTabGroupWindow } from "./tab-groups-window";
import { projectWindowStorageKey } from "@/project-window/state";
import { removeFromTabGroups, groupForTab } from "./tab-groups";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { EMPTY_TAB_GROUPS, type TabGroupsState } from "./tab-groups";

export const useTabGroups = create<{
  state: TabGroupsState;
  update: (reduce: (state: TabGroupsState) => TabGroupsState) => void;
}>()(
  persist(
    (set) => ({
      state: EMPTY_TAB_GROUPS,
      update: (reduce) => set((current) => ({ state: reduce(current.state) })),
    }),
    {
      name: projectWindowStorageKey("workspace-tab-groups"),
      storage: createJSONStorage(() => AsyncStorage),
    },
  ),
);

export function isTabGroupKeyVisible(key: string): boolean {
  const window = getTabGroupWindow();
  const state = useTabGroups.getState().state;
  const detachedGroup =
    window.groupId &&
    state.groups.find((group) => group.id === window.groupId && group.windowKey === window.key);
  const excludedKeys =
    window.excludedKeys ?? (detachedGroup ? detachedGroup.windowExcludedKeys : undefined);
  if (excludedKeys?.includes(key)) return false;
  const group = groupForTab(state, key);
  return !group?.closed && (!group?.windowKey || group.windowKey === window.key);
}

export function forgetTabGroupKey(key: string): void {
  const state = useTabGroups.getState();
  if (groupForTab(state.state, key)) state.update((current) => removeFromTabGroups(current, [key]));
}
