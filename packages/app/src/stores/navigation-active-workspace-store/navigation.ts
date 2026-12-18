import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { pickAttentionAgent } from "@/utils/agent-attention";
import {
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
  parseHostWorkspaceRouteFromPathname,
  PREFERRED_WORKSPACE_CONVERSATION,
} from "@/utils/host-routes";
import {
  normalizeWorkspaceOpaqueId,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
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
  isConversationDataHydrated: (serverId: string) => boolean;
  getWorkspaceLayout: (workspaceKey: string) => WorkspaceLayout | undefined;
  hasWorkspaceDraftInput: (serverId: string, draftId: string) => boolean;
  rememberLastWorkspace: (selection: ActiveWorkspaceSelection) => void;
  navigateToRoute: (route: string) => void;
  revealTab: (workspaceKey: string, tabId: string | null) => void;
  revealWorkspace: (workspaceKey: string, surface?: "sidebar") => void;
  clearSettingsSidebarReturn?: () => void;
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

function pickLatestAgent(agents: Iterable<Agent | undefined>): string | null {
  let latest: Agent | undefined;
  for (const agent of agents) {
    if (agent && (!latest || agent.lastActivityAt > latest.lastActivityAt)) latest = agent;
  }
  return latest?.id ?? null;
}

function keepsWorkspaceFocus(
  focused: WorkspaceTabTarget | undefined,
  hasDraftInput: (draftId: string) => boolean,
): boolean {
  switch (focused?.kind) {
    case undefined:
    case "agent":
    case "new_tab":
      return false;
    case "draft":
      return hasDraftInput(focused.draftId);
    default:
      return true;
  }
}

function pickWorkspaceConversation(
  layout: WorkspaceLayout | undefined,
  agents: Agent[],
  hasDraftInput: (draftId: string) => boolean,
): string | null {
  const activeAgents = new Map(
    agents
      .filter((agent) => !agent.archivedAt && !agent.parentAgentId)
      .map((agent) => [agent.id, agent]),
  );
  if (!layout) return pickLatestAgent(activeAgents.values());

  const tabs = collectAllTabs(layout.root);
  const focusedPane = findPaneById(layout.root, layout.focusedPaneId);
  const focused = focusedPane?.hidden
    ? undefined
    : tabs.find((tab) => tab.tabId === focusedPane?.focusedTabId)?.target;
  if (focused?.kind === "agent" && activeAgents.has(focused.agentId)) {
    return focused.agentId;
  }
  if (keepsWorkspaceFocus(focused, hasDraftInput)) return null;

  const visibleTabIds = new Set(collectAllPanes(layout.root).flatMap((pane) => pane.tabIds));
  const openAgents = tabs
    .filter((tab) => visibleTabIds.has(tab.tabId))
    .map(({ target }) => (target.kind === "agent" ? activeAgents.get(target.agentId) : undefined));
  return pickLatestAgent(openAgents) ?? pickLatestAgent(activeAgents.values());
}

function openWorkspaceAgent(
  selection: ActiveWorkspaceSelection,
  deps: NavigateToWorkspaceDeps,
  preferConversation: boolean,
): void {
  const { serverId, workspaceId } = selection;
  const workspaceKey = `${serverId}:${workspaceId}`;
  const agents = Array.from(deps.getSessionAgents(serverId)).filter(
    (agent) => normalizeWorkspaceOpaqueId(agent.workspaceId) === workspaceId,
  );
  let agentId = pickAttentionAgent(agents);
  if (!agentId && preferConversation) {
    agentId = pickWorkspaceConversation(deps.getWorkspaceLayout(workspaceKey), agents, (draftId) =>
      deps.hasWorkspaceDraftInput(serverId, draftId),
    );
  }
  if (agentId) {
    deps.openTab({ workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" });
  }
}

export function revealPreferredWorkspaceConversation(
  selection: ActiveWorkspaceSelection,
  deps: NavigateToWorkspaceDeps,
): boolean {
  const { serverId } = selection;
  if (!deps.isWorkspaceLayoutHydrated() || !deps.isConversationDataHydrated(serverId)) {
    return false;
  }
  const workspaceId = resolveWorkspaceMapKeyByIdentity({
    workspaces: deps.getSessionWorkspaces(serverId),
    workspaceId: selection.workspaceId,
  });
  if (!workspaceId) return false;
  openWorkspaceAgent(
    { serverId, workspaceId },
    {
      ...deps,
      openTab: (request) => {
        const tabId = deps.openTab(request);
        deps.revealTab(request.workspaceKey, tabId);
        return tabId;
      },
    },
    true,
  );
  return true;
}

export function navigateToWorkspace(
  input: NavigateToWorkspaceInput,
  deps: NavigateToWorkspaceDeps,
): string {
  if (input.surface !== "sidebar") {
    deps.clearSettingsSidebarReturn?.();
  }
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
  let pendingConversation = false;
  if (input.target) {
    prepareWorkspaceTab({ ...input, target: input.target }, { openTab });
  } else {
    const workspaceKey = `${input.serverId}:${resolvedWorkspaceId ?? input.workspaceId}`;
    deps.revealWorkspace(workspaceKey, input.surface);
    if (input.preferOpenConversation) {
      pendingConversation = !revealPreferredWorkspaceConversation(input, deps);
    } else if (resolvedWorkspaceId) {
      openWorkspaceAgent(
        { serverId: input.serverId, workspaceId: resolvedWorkspaceId },
        { ...deps, openTab },
        false,
      );
    }
  }

  const route = pendingConversation
    ? buildHostWorkspaceOpenRoute(
        input.serverId,
        input.workspaceId,
        PREFERRED_WORKSPACE_CONVERSATION,
      )
    : buildHostWorkspaceRoute(input.serverId, input.workspaceId);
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
