import { useEffect } from "react";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { getDesktopHost } from "@/desktop/host";
import { useStableEvent } from "@/hooks/use-stable-event";
import { isProjectWindowWorkspace } from "@/project-window/state";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

interface OpenAgentEventPayload {
  serverId?: unknown;
  agentId?: unknown;
  workspaceId?: unknown;
  pin?: unknown;
}

async function findProjectWorkspace(serverId: string, agentId: string): Promise<string | null> {
  const scope = getDesktopHost()?.projectWindow;
  if (!scope || scope.serverId !== serverId) return null;
  const getSession = () => useSessionStore.getState().sessions[serverId];
  const getWorkspace = (workspaceId: string | null | undefined) => {
    const id = normalizeWorkspaceOpaqueId(workspaceId);
    return id && isProjectWindowWorkspace(serverId, getSession()?.workspaces.get(id), scope)
      ? id
      : null;
  };
  const session = getSession();
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  if (agent) return getWorkspace(agent.workspaceId);
  const host = getHostRuntimeStore().getSnapshot(serverId);
  if (!host?.client || !isHostRuntimeConnected(host)) return null;
  const result = await host.client.fetchAgent({ agentId, timeout: 1200 });
  if (getHostRuntimeStore().getSnapshot(serverId)?.client !== host.client) return null;
  return getWorkspace(result?.agent.workspaceId);
}

export function AgentNavigationListener() {
  const openAgent = useStableEvent((payload: OpenAgentEventPayload | null) => {
    const serverId = typeof payload?.serverId === "string" ? payload.serverId.trim() : "";
    const agentId = typeof payload?.agentId === "string" ? payload.agentId.trim() : "";
    if (!serverId || !agentId) {
      return;
    }
    const workspaceId =
      typeof payload?.workspaceId === "string" ? payload.workspaceId.trim() : undefined;
    navigateToAgent({
      serverId,
      agentId,
      workspaceId: workspaceId || undefined,
      pin: payload?.pin === true ? true : undefined,
    });
  });

  useEffect(() => {
    const host = getDesktopHost();
    const ready = host?.agentNavigation?.ready;
    if (typeof host?.events?.on !== "function" || typeof ready !== "function") {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let unlistenProject: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      let dispose: (() => void) | null = null;
      try {
        dispose = await listenToDesktopEvent<OpenAgentEventPayload>("open-agent", openAgent);
        if (disposed) {
          dispose();
          return;
        }
        unlisten = dispose;
        const report = host.agentNavigation?.reportProjectMatch;
        if (report && host.projectWindow) {
          const stop = await listenToDesktopEvent<{
            requestId: string;
            serverId: string;
            agentId: string;
          }>("find-agent-project", ({ requestId, serverId, agentId }) => {
            void findProjectWorkspace(serverId, agentId)
              .catch(() => null)
              .then((workspaceId) => (disposed ? undefined : report(requestId, workspaceId)))
              .catch(() => {});
          });
          if (disposed) {
            stop();
            return;
          }
          unlistenProject = stop;
        }
        const pending = await ready();
        if (!disposed && pending) {
          openAgent(pending);
        }
      } catch {
        unlistenProject?.();
        unlistenProject = null;
        dispose?.();
        if (unlisten === dispose) {
          unlisten = null;
        }
        if (!disposed) {
          retryTimer = setTimeout(() => void connect(), 1_000);
        }
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      unlisten?.();
      unlistenProject?.();
    };
  }, [openAgent]);

  return null;
}
