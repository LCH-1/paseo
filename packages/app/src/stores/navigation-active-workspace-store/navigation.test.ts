import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceLayout } from "@/stores/workspace-layout-actions";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";
import {
  navigateToLastWorkspace,
  navigateToWorkspace,
  parseActiveWorkspaceSelection,
  revealPreferredWorkspaceConversation,
  type NavigateToLastWorkspaceDeps,
  type NavigateToWorkspaceDeps,
} from "./navigation";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";

interface RecordedTab {
  workspaceKey: string;
  target: WorkspaceTabTarget;
  pin: boolean;
}

function createFakeDeps(overrides: Partial<NavigateToWorkspaceDeps> = {}) {
  const navigations: string[] = [];
  const remembered: ActiveWorkspaceSelection[] = [];
  const openedTabs: RecordedTab[] = [];
  const deferredTabs: unknown[] = [];
  const revealed: Array<string | null> = [];
  const deps: NavigateToWorkspaceDeps = {
    revealTab: (_key, tabId) => {
      revealed.push(tabId);
    },
    revealWorkspace: () => {
      revealed.push(null);
    },
    deferOpenTab: (input) => {
      deferredTabs.push(input);
      return null;
    },
    getSessionWorkspaces: () => null,
    getSessionAgents: () => [],
    isWorkspaceLayoutHydrated: () => true,
    isConversationDataHydrated: () => true,
    getWorkspaceLayout: () => undefined,
    hasWorkspaceDraftInput: () => false,
    openTab: ({ workspaceKey, target, pin = false }) => {
      openedTabs.push({ workspaceKey, target, pin });
      return target.kind === "agent" ? target.agentId : null;
    },
    rememberLastWorkspace: (selection) => remembered.push(selection),
    navigateToRoute: (route) => navigations.push(route),
    ...overrides,
  };
  return { deps, navigations, remembered, openedTabs, deferredTabs, revealed };
}

function createLastSelectionDeps(
  initial: ActiveWorkspaceSelection | null,
  overrides: Partial<NavigateToWorkspaceDeps> = {},
): {
  deps: NavigateToLastWorkspaceDeps;
  navigations: string[];
  remembered: ActiveWorkspaceSelection[];
} {
  let lastSelection = initial;
  const base = createFakeDeps({
    rememberLastWorkspace: (selection) => {
      lastSelection = selection;
      base.remembered.push(selection);
    },
    ...overrides,
  });
  return {
    deps: { ...base.deps, getLastWorkspaceSelection: () => lastSelection },
    navigations: base.navigations,
    remembered: base.remembered,
  };
}

describe("workspace navigation", () => {
  it("reveals even a current workspace without agents", () => {
    const { deps, revealed } = createFakeDeps();
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace" }, deps);
    expect(revealed).toEqual([null]);
  });

  it("returns to the sidebar without revealing workspace content first", () => {
    const surfaces: (string | undefined)[] = [];
    let clearedSidebarReturn = 0;
    const { deps, navigations } = createFakeDeps({
      revealWorkspace: (_workspaceKey, surface) => surfaces.push(surface),
      clearSettingsSidebarReturn: () => {
        clearedSidebarReturn += 1;
      },
    });
    navigateToWorkspace({ serverId: "server", workspaceId: "workspace", surface: "sidebar" }, deps);
    expect(surfaces).toEqual(["sidebar"]);
    expect(clearedSidebarReturn).toBe(0);
    expect(navigations).toEqual(["/h/server/workspace/workspace"]);
  });

  it("clears any pending Settings sidebar return on explicit workspace navigation", () => {
    const workspace = { id: "workspace" } as WorkspaceDescriptor;
    let clearedSidebarReturn = 0;
    const { deps } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
      clearSettingsSidebarReturn: () => {
        clearedSidebarReturn += 1;
      },
    });
    navigateToWorkspace(
      { serverId: "server", workspaceId: "workspace", target: { kind: "agent", agentId: "root" } },
      deps,
    );
    expect(clearedSidebarReturn).toBe(1);
  });

  it("reveals an explicit target after opening instead of forcing center", () => {
    const workspace = { id: "workspace" } as WorkspaceDescriptor;
    const { deps, revealed } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });
    navigateToWorkspace(
      { serverId: "server", workspaceId: "workspace", target: { kind: "agent", agentId: "root" } },
      deps,
    );
    expect(revealed).toEqual(["root"]);
  });

  it("reports when no last workspace is known", () => {
    const { deps } = createLastSelectionDeps(null);

    expect(navigateToLastWorkspace(deps)).toBe(false);
  });

  it("navigates to a workspace route and remembers the selection", () => {
    const { deps, navigations, remembered } = createFakeDeps();

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(remembered).toEqual([{ serverId: "server-1", workspaceId: "workspace-a" }]);
  });

  it("reveals the workspace without choosing a different tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace({ serverId: "server-1", workspaceId: "workspace-a" }, deps);

    expect(openedTabs).toEqual([]);
  });

  it("opens an explicitly requested tab", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, openedTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "draft", draftId: "draft-1" },
        pin: false,
      },
    ]);
  });

  function createWorkspaceWithConversation(focusedTarget: WorkspaceTabTarget, archived = false) {
    const workspace = { id: "workspace-a" } as WorkspaceDescriptor;
    const agent = {
      id: "restored-agent",
      workspaceId: workspace.id,
      lastActivityAt: new Date("2026-11-21T00:00:00Z"),
      archivedAt: archived ? new Date("2026-11-21T01:00:00Z") : null,
    } as Agent;
    const pane = {
      id: "pane-a",
      focusedTabId: "focused-tab",
      tabIds: ["restored-tab", "focused-tab"],
      tabs: [
        {
          tabId: "restored-tab",
          target: { kind: "agent", agentId: agent.id },
          createdAt: 1,
        },
        { tabId: "focused-tab", target: focusedTarget, createdAt: 2 },
      ],
    };
    const layout: WorkspaceLayout = {
      root: { kind: "pane", pane },
      focusedPaneId: pane.id,
    };
    return {
      input: {
        serverId: "server-1",
        workspaceId: workspace.id,
        preferOpenConversation: true,
      },
      overrides: {
        getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
        getSessionAgents: () => [agent],
        getWorkspaceLayout: () => layout,
      },
    };
  }

  it("reveals the open conversation from the sidebar when the focused draft is empty", () => {
    const { input, overrides } = createWorkspaceWithConversation({
      kind: "draft",
      draftId: "empty",
    });
    const { deps, openedTabs } = createFakeDeps(overrides);
    navigateToWorkspace({ ...input, preferOpenConversation: false }, deps);
    expect(openedTabs).toEqual([]);

    navigateToWorkspace(input, deps);
    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "agent", agentId: "restored-agent" },
        pin: false,
      },
    ]);
  });

  it("reopens the latest active root conversation after its workspace layout was removed", () => {
    const { input, overrides } = createWorkspaceWithConversation({ kind: "new_tab" });
    const [agent] = Array.from(overrides.getSessionAgents());
    const { deps, openedTabs } = createFakeDeps({
      ...overrides,
      getWorkspaceLayout: () => undefined,
      getSessionAgents: () => [
        { ...agent, id: "older", lastActivityAt: new Date("2026-11-20T00:00:00Z") },
        {
          ...agent,
          id: "child",
          parentAgentId: agent.id,
          lastActivityAt: new Date("2026-11-22T00:00:00Z"),
        },
        { ...agent, id: "archived", archivedAt: new Date("2026-11-22T00:00:00Z") },
        agent,
      ],
    });
    navigateToWorkspace(input, deps);
    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "agent", agentId: agent.id },
        pin: false,
      },
    ]);
  });

  it("reopens the conversation when the only tab is an empty launcher", () => {
    const { input, overrides } = createWorkspaceWithConversation({ kind: "new_tab" });
    const layout = overrides.getWorkspaceLayout();
    if (layout.root.kind !== "pane") throw new Error("Expected a single pane");
    const pane = layout.root.pane;
    pane.tabIds = pane.focusedTabId ? [pane.focusedTabId] : [];
    const { deps, openedTabs } = createFakeDeps(overrides);

    navigateToWorkspace(input, deps);
    expect(openedTabs[0]?.target).toEqual({ kind: "agent", agentId: "restored-agent" });
  });

  it("carries sidebar navigation through layout and conversation hydration", () => {
    const { input, overrides } = createWorkspaceWithConversation({ kind: "new_tab" });
    let layoutHydrated = false;
    let directoryHydrated = false;
    const { deps, navigations, openedTabs } = createFakeDeps({
      ...overrides,
      isWorkspaceLayoutHydrated: () => layoutHydrated,
      isConversationDataHydrated: () => directoryHydrated,
      getSessionAgents: () => (directoryHydrated ? overrides.getSessionAgents() : []),
    });
    navigateToWorkspace(input, deps);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a?open=conversation"]);
    expect(openedTabs).toEqual([]);

    layoutHydrated = true;
    expect(revealPreferredWorkspaceConversation(input, deps)).toBe(false);
    expect(openedTabs).toEqual([]);

    directoryHydrated = true;
    expect(revealPreferredWorkspaceConversation(input, deps)).toBe(true);
    expect(openedTabs).toEqual([
      {
        workspaceKey: "server-1:workspace-a",
        target: { kind: "agent", agentId: "restored-agent" },
        pin: false,
      },
    ]);
  });

  it("keeps a draft with unsent input focused", () => {
    const { input, overrides } = createWorkspaceWithConversation({
      kind: "draft",
      draftId: "typed",
    });
    const { deps, openedTabs } = createFakeDeps({
      ...overrides,
      hasWorkspaceDraftInput: (serverId, draftId) => serverId === "server-1" && draftId === "typed",
    });
    navigateToWorkspace(input, deps);
    expect(openedTabs).toEqual([]);
  });

  it("preserves a focused terminal", () => {
    const { input, overrides } = createWorkspaceWithConversation({
      kind: "terminal",
      terminalId: "term-1",
    });
    const { deps, openedTabs } = createFakeDeps(overrides);
    navigateToWorkspace(input, deps);
    expect(openedTabs).toEqual([]);
  });

  it("keeps an archived conversation closed from an empty tab", () => {
    const { input, overrides } = createWorkspaceWithConversation({ kind: "new_tab" }, true);
    const { deps, openedTabs } = createFakeDeps(overrides);
    navigateToWorkspace(input, deps);
    expect(openedTabs).toEqual([]);
  });

  it("does not reopen an archived agent with stale attention ahead of the existing conversation", () => {
    const { input, overrides } = createWorkspaceWithConversation({ kind: "new_tab" });
    const [active] = overrides.getSessionAgents();
    const archived: Agent = {
      ...active,
      id: "archived",
      archivedAt: new Date(),
      requiresAttention: true,
      attentionReason: "permission",
    };
    const { deps, openedTabs } = createFakeDeps({
      ...overrides,
      getSessionAgents: () => [archived, active],
    });
    navigateToWorkspace(input, deps);
    expect(openedTabs.map(({ target }) => target)).toEqual([{ kind: "agent", agentId: active.id }]);
  });

  it("defers an agent tab until a missing workspace is recovered", () => {
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map(),
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("defers an agent tab until persisted workspace layout has hydrated", () => {
    const workspace = {
      id: "workspace-a",
      workspaceDirectory: "/repo/workspace-a",
    } as WorkspaceDescriptor;
    const { deps, navigations, openedTabs, deferredTabs } = createFakeDeps({
      getSessionWorkspaces: () => new Map([[workspace.id, workspace]]),
      isWorkspaceLayoutHydrated: () => false,
    });

    navigateToWorkspace(
      {
        serverId: "server-1",
        workspaceId: "workspace-a",
        target: { kind: "agent", agentId: "agent-1" },
        pin: true,
      },
      deps,
    );

    expect(openedTabs).toEqual([]);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
    expect(deferredTabs).toHaveLength(1);
  });

  it("reads the active workspace from the current route", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/h/server-1/workspace/workspace-a",
      params: {},
    });

    expect(selection).toEqual({ serverId: "server-1", workspaceId: "workspace-a" });
  });

  it("falls back to workspace route params during cold route mount", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/",
      params: {
        serverId: "server-1",
        workspaceId: "b64_L3RtcC9wYXNlby1taXNzaW5nLXdvcmtzcGFjZQ",
      },
    });

    expect(selection).toEqual({
      serverId: "server-1",
      workspaceId: "/tmp/paseo-missing-workspace",
    });
  });

  // Desktop cold-starts at "/" (packages/desktop/src/main.ts) and restores the
  // remembered workspace, so a workspace is mounted while the pathname carries
  // no workspace at all. Anything that identifies the active workspace from the
  // pathname alone silently gets nothing there — and reports that workspace's
  // panes as closed.
  it("resolves a workspace the pathname alone cannot identify", () => {
    const params = { serverId: "server-1", workspaceId: "workspace-a" };

    expect(parseHostWorkspaceRouteFromPathname("/")).toBeNull();
    expect(parseActiveWorkspaceSelection({ pathname: "/", params })).toEqual({
      serverId: "server-1",
      workspaceId: "workspace-a",
    });
  });

  it("ignores stale workspace route params while an app-wide route is active", () => {
    const selection = parseActiveWorkspaceSelection({
      pathname: "/settings/general",
      params: {
        serverId: "server-1",
        workspaceId: "workspace-a",
      },
    });

    expect(selection).toBeNull();
  });

  it("navigates to the last workspace once a route observation has been remembered", () => {
    const { deps, navigations } = createLastSelectionDeps(null);

    const observed = parseActiveWorkspaceSelection({
      pathname: "/h/server-1/workspace/workspace-a",
      params: {},
    });
    expect(observed).not.toBeNull();
    if (observed) {
      deps.rememberLastWorkspace(observed);
    }

    expect(navigateToLastWorkspace(deps)).toBe(true);
    expect(navigations).toEqual(["/h/server-1/workspace/workspace-a"]);
  });
});
