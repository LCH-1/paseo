import { useCallback } from "react";

import { useActionHandler } from "@/actions";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { newWorkspaceTabsBridge } from "@/workspace-tabs/new-workspace-tabs";

export function useGlobalNewWorkspaceAction() {
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspaceId = selection?.workspaceId ?? null;
  const hosts = useHosts();
  const activeWorkspace = useWorkspace(serverId, workspaceId);
  const supportsWorkspaceMultiplicity = useHostFeature(serverId, "workspaceMultiplicity");
  const canUseActiveWorkspaceContext = Boolean(
    activeWorkspace &&
    (supportsWorkspaceMultiplicity || canCreateWorktreeForProjectKind(activeWorkspace.projectKind)),
  );

  const handle = useCallback(() => {
    if (hosts.length === 0) {
      return { handled: false } as const;
    }
    if (serverId && activeWorkspace && canUseActiveWorkspaceContext) {
      newWorkspaceTabsBridge.open({
        serverId,
        sourceDirectory: activeWorkspace.projectRootPath,
        projectId: activeWorkspace.projectId,
      });
    } else {
      newWorkspaceTabsBridge.open(serverId ? { serverId } : {});
    }
    return;
  }, [activeWorkspace, canUseActiveWorkspaceContext, hosts.length, serverId]);

  useActionHandler("paseo/workspace.new", handle, { enabled: hosts.length > 0 });
}
