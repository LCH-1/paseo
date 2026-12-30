import { useCallback } from "react";
import { useSessionStore } from "@/stores/session-store";
import {
  collectAllTabs,
  findPaneById,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { resolveSidebarWorkspaceAgent } from "@/utils/workspace-agent-activity";

/** The row icon and both copy menus must describe the same conversation in this window. */
export function useSidebarWorkspaceAgentField(
  serverId: string,
  workspaceId: string,
  field: "provider" | "id",
) {
  const workspaceKey = `${serverId}:${workspaceId}`;
  const selectedAgentId = useWorkspaceLayoutStore(
    useCallback(
      (state) => {
        const sheet = state.sheetsByWorkspace[workspaceKey]?.at(-1)?.tab;
        if (sheet?.target.kind === "agent") return sheet.target.agentId;
        const layout = state.layoutByWorkspace[workspaceKey];
        if (!layout) return null;
        const pane = findPaneById(
          layout.root,
          layout.focusedPaneId ?? state.focusRestorationByWorkspace[workspaceKey]?.restorePaneId,
        );
        if (!pane?.focusedTabId || pane.hidden) return null;
        const tab = collectAllTabs({ kind: "pane", pane }).find(
          (candidate) => candidate.tabId === pane.focusedTabId,
        );
        return tab?.target.kind === "agent" ? tab.target.agentId : null;
      },
      [workspaceKey],
    ),
  );
  // The workspace's latest conversation can use another provider than the one
  // selected in this window. Display that selection without changing its model.
  return useSessionStore(
    useCallback(
      (state) => {
        const session = state.sessions[serverId];
        return resolveSidebarWorkspaceAgent({
          serverId,
          workspaceId,
          selectedAgentId,
          agents: session?.agents,
          activity: session?.workspaceAgentActivity.get(workspaceId),
        })?.[field];
      },
      [serverId, workspaceId, selectedAgentId, field],
    ),
  );
}
