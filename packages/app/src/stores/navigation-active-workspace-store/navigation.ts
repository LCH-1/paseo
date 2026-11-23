import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { pickAttentionAgent } from "@/utils/agent-attention";
import {
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import { normalizeWorkspaceOpaqueId, resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { prepareWorkspaceTab, type PrepareWorkspaceTabDeps } from "@/utils/prepare-workspace-tab";
import {
  collectAllPanes,
  collectAllTabs,
  findPaneById,
  type WorkspaceLayout,
  type WorkspaceTabPlacement,
} from "@/stores/workspace-layout-actions";

export interface RouteSelectionInput {
  pathname: string;
  params: {
    serverId?: string | string[];
    workspaceId?: string | string[];
  };
}

export interface NavigateToWorkspaceInput {
  serverId: string;
  workspaceId: string;
  target?: WorkspaceTabTarget;
  surface?: "sidebar";
  pin?: boolean;
  placement?: WorkspaceTabPlacement;
  asTab?: boolean;
  preferOpenConversation?: boolean;
}

export interface NavigateToWorkspaceDeps extends PrepareWorkspaceTabDeps {
  getSessionWorkspaces: (serverId: string) => Map<string, WorkspaceDescriptor> | null | undefined;
  getSessionAgents: (serverId: string) => Iterable<Agent>;
  isWorkspaceLayoutHydrated: () => boolean;
  deferOpenTab: PrepareWorkspaceTabDeps["openTab"];
  getWorkspaceLayout: (workspaceKey: string) => WorkspaceLayout | undefined;
  hasWorkspaceDraftInput: (serverId: string, draftId: string) => boolean;
  rememberLastWorkspace: (selection: ActiveWorkspaceSelection) => void;
  navigateToRoute: (route: string) => void;
  revealTab: (workspaceKey: string, tabId: string | null) => void;
  revealWorkspace: (workspaceKey: string, surface?: "sidebar") => void;
}

export interface NavigateToLastWorkspaceDeps extends NavigateToWorkspaceDeps {
  getLastWorkspaceSelection: () => ActiveWorkspaceSelection | null;
}

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function parseWorkspaceSelectionFromRouteParams(params: {
  serverId?: string | string[];
  workspaceId?: string | string[];
}): ActiveWorkspaceSelection | null {
  const serverId = getParamValue(params.serverId);
  const workspaceValue = getParamValue(params.workspaceId);
  const workspaceId = workspaceValue ? decodeWorkspaceIdFromPathSegment(workspaceValue) : null;
  if (!serverId || !workspaceId) {
    return null;
  }
  return { serverId, workspaceId };
}

export function parseActiveWorkspaceSelection(
  input: RouteSelectionInput,
): ActiveWorkspaceSelection | null {
  const routeSelection = parseHostWorkspaceRouteFromPathname(input.pathname);
  if (routeSelection) {
    return routeSelection;
  }

  if (input.pathname !== "/" && input.pathname !== "") {
    return null;
  }

  return parseWorkspaceSelectionFromRouteParams(input.params);
}

function pickOpenWorkspaceConversation(
  layout: WorkspaceLayout | undefined,
  agents: Agent[],
  hasDraftInput: (draftId: string) => boolean,
): string | null {
  if (!layout) return null;

  const tabs = collectAllTabs(layout.root);
  const pane = findPaneById(layout.root, layout.focusedPaneId);
  const focused = pane?.hidden
    ? undefined
    : tabs.find((tab) => tab.tabId === pane?.focusedTabId)?.target;
  const activeAgents = new Map(
    agents
      .filter((agent) => !agent.archivedAt && !agent.parentAgentId)
      .map((agent) => [agent.id, agent]),
  );

  if (focused?.kind === "agent" && activeAgents.has(focused.agentId)) {
    return focused.agentId;
  }
  if (focused?.kind === "draft" && hasDraftInput(focused.draftId)) {
    return null;
  }
  if (focused && focused.kind !== "draft" && focused.kind !== "new_tab") {
    return null;
  }

  const visibleTabIds = new Set(collectAllPanes(layout.root).flatMap((pane) => pane.tabIds));
  let latest: Agent | undefined;
  for (const tab of tabs) {
    if (tab.target.kind !== "agent" || !visibleTabIds.has(tab.tabId)) continue;
    const agent = activeAgents.get(tab.target.agentId);
    if (agent && (!latest || agent.lastActivityAt > latest.lastActivityAt)) {
      latest = agent;
    }
  }
  return latest?.id ?? null;
}

export function navigateToWorkspace(
  input: NavigateToWorkspaceInput,
  deps: NavigateToWorkspaceDeps,
): string {
  const workspaces = deps.getSessionWorkspaces(input.serverId);
  const resolvedWorkspaceId = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: input.workspaceId,
  });
  const shouldDeferOpen = !resolvedWorkspaceId || !deps.isWorkspaceLayoutHydrated();
  const openTab: NavigateToWorkspaceDeps["openTab"] = (request) => {
    if (shouldDeferOpen) return deps.deferOpenTab(request);
    const tabId = deps.openTab(request);
    deps.revealTab(request.workspaceKey, tabId);
    return tabId;
  };
  if (input.target) {
    prepareWorkspaceTab({ ...input, target: input.target }, { openTab });
  } else {
    const workspaceKey = `${input.serverId}:${resolvedWorkspaceId ?? input.workspaceId}`;
    deps.revealWorkspace(workspaceKey, input.surface);
    const workspaceAgents = Array.from(deps.getSessionAgents(input.serverId)).filter(
      (agent) => normalizeWorkspaceOpaqueId(agent.workspaceId) === resolvedWorkspaceId,
    );
    let agentId = pickAttentionAgent(workspaceAgents);
    if (
      !agentId &&
      input.preferOpenConversation &&
      deps.isWorkspaceLayoutHydrated()
    ) {
      agentId = pickOpenWorkspaceConversation(
        deps.getWorkspaceLayout(workspaceKey),
        workspaceAgents,
        (draftId) => deps.hasWorkspaceDraftInput(input.serverId, draftId),
      );
    }
    if (agentId) {
      openTab({
        workspaceKey,
        target: { kind: "agent", agentId },
        intent: "reveal",
      });
    }
  }

  const route = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  deps.rememberLastWorkspace({ serverId: input.serverId, workspaceId: input.workspaceId });
  deps.navigateToRoute(route);
  return route;
}

export function navigateToLastWorkspace(deps: NavigateToLastWorkspaceDeps): boolean {
  const selection = deps.getLastWorkspaceSelection();
  if (!selection) {
    return false;
  }
  navigateToWorkspace(selection, deps);
  return true;
}
