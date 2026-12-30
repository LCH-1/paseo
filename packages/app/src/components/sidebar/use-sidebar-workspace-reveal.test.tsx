/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarRevealStore } from "@/stores/sidebar-reveal-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { sidebarHostProjectKey } from "./host-project-groups";
import { useSidebarWorkspaceReveal } from "./use-sidebar-workspace-reveal";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useLimitedSidebarGroup } from "./use-limited-sidebar-group";
import { followSidebarWorkspace } from "./sidebar-workspace-scroll";
import { useSidebarWorkspaceGroups } from "./sidebar-workspace-groups";
import { useSidebarWorkspaceSelection } from "./sidebar-workspace-selection";

vi.mock("./sidebar-workspace-scroll", () => ({ followSidebarWorkspace: vi.fn(() => vi.fn()) }));

const workspace: SidebarWorkspacePlacement = {
  workspaceKey: "host-a:workspace-a",
  serverId: "host-a",
  workspaceId: "workspace-a",
  projectViewKey: "project-a",
  projectName: "Project",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "Workspace",
};
const project: SidebarProjectEntry = {
  viewKey: "project-a",
  projectName: "Project",
  projectKind: "git",
  iconWorkingDir: "/project",
  hosts: [],
  workspaces: [workspace],
};
const collapseKey = sidebarHostProjectKey({
  serverId: "host-a",
  projectViewKey: "project-a",
});
const input = {
  projects: [project],
  pinnedGroups: { pinnedChats: [], unpinnedProjects: [project] },
  workspaceGroups: [],
  groupMode: "host" as const,
};
function reveal() {
  act(() => {
    useSidebarRevealStore.getState().reveal({ serverId: "host-a", workspaceId: "workspace-a" });
  });
}
beforeEach(() => {
  useSidebarViewStore.setState({ groupMode: "host" });
  useSidebarRevealStore.setState({ request: null });
  useSidebarWorkspaceSelection.setState({ scope: null, anchor: null, keys: [] });
  useSidebarCollapsedSectionsStore.setState({
    collapsedProjectKeys: new Set([collapseKey, "other", "host:host-a", "host:host-b"]),
    collapsedWorkspaceGroupKeys: new Set(["host:host-a", "host:host-b"]),
    collapsedPinned: true,
  });
});
afterEach(() => {
  cleanup();
  useSidebarWorkspaceGroups.setState({ projects: {} });
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("sidebar workspace reveal", () => {
  it("clears stale sidebar selection when an open tab activates another row in the same project", () => {
    const other = "host-a:workspace-b";
    useSidebarWorkspaceSelection.setState({ scope: "project-a", anchor: other, keys: [other] });
    const view = renderHook(() => useSidebarWorkspaceReveal(input));

    reveal();

    expect(useSidebarWorkspaceSelection.getState()).toEqual({
      scope: null,
      anchor: null,
      keys: [],
    });

    // A subsequent Ctrl-click must survive ordinary sidebar refreshes.
    const next = { scope: "project-a", anchor: other, keys: [workspace.workspaceKey, other] };
    act(() => useSidebarWorkspaceSelection.setState(next));
    view.rerender();
    expect(useSidebarWorkspaceSelection.getState()).toEqual(next);

    reveal();
    expect(useSidebarWorkspaceSelection.getState().keys).toEqual([]);
  });

  it("keeps the range anchor after navigation from a plain sidebar click", () => {
    const key = workspace.workspaceKey;
    const clicked = { scope: "project-a", anchor: key, keys: [key] };
    useSidebarWorkspaceSelection.setState(clicked);
    renderHook(() => useSidebarWorkspaceReveal(input));
    reveal();
    expect(useSidebarWorkspaceSelection.getState()).toEqual(clicked);
  });

  it("opens only the selected host and project and preserves manual collapse until another activation", () => {
    const view = renderHook(() => useSidebarWorkspaceReveal(input));
    reveal();
    expect(useSidebarCollapsedSectionsStore.getState().collapsedProjectKeys).toEqual(
      new Set(["other", "host:host-b"]),
    );
    expect(useSidebarCollapsedSectionsStore.getState().collapsedWorkspaceGroupKeys).toEqual(
      new Set(["host:host-a", "host:host-b"]),
    );
    act(() => {
      useSidebarCollapsedSectionsStore.getState().setProjectCollapsed(collapseKey, true);
    });
    view.rerender();
    expect(useSidebarCollapsedSectionsStore.getState().collapsedProjectKeys.has(collapseKey)).toBe(
      true,
    );
    reveal();
    expect(useSidebarCollapsedSectionsStore.getState().collapsedProjectKeys.has(collapseKey)).toBe(
      false,
    );
  });
  it("only expands a hidden target, preserving unrelated groups and manual collapse until reactivation", () => {
    const target = {
      id: "one",
      name: "Project",
      collapsed: true,
      workspaceKeys: [workspace.workspaceKey],
    };
    const sibling = {
      id: "two",
      name: "Project",
      collapsed: true,
      workspaceKeys: ["host-a:another"],
    };
    const otherHost = { ...target, workspaceKeys: ["host-b:workspace-a"] };
    useSidebarWorkspaceGroups.setState({
      projects: { [project.viewKey]: [target, sibling], other: [otherHost] },
    });
    const view = renderHook(() => useSidebarWorkspaceReveal(input));
    reveal();
    const revealed = useSidebarWorkspaceGroups.getState().projects;
    expect(revealed).toEqual({
      [project.viewKey]: [{ ...target, collapsed: false }, sibling],
      other: [otherHost],
    });
    reveal();
    expect(useSidebarWorkspaceGroups.getState().projects).toBe(revealed);
    act(() =>
      useSidebarWorkspaceGroups.getState().update(project.viewKey, target.id, { collapsed: true }),
    );
    view.rerender();
    expect(useSidebarWorkspaceGroups.getState().projects[project.viewKey]?.[0]?.collapsed).toBe(
      true,
    );
    reveal();
    expect(useSidebarWorkspaceGroups.getState().projects).toEqual(revealed);
  });

  it("reveals a pinned workspace and waits for late directory hydration", () => {
    const view = renderHook(
      ({ ready }) =>
        useSidebarWorkspaceReveal({
          ...input,
          projects: [],
          pinnedGroups: {
            pinnedChats: ready ? [workspace] : [],
            unpinnedProjects: [],
          },
        }),
      { initialProps: { ready: false } },
    );
    reveal();
    expect(useSidebarCollapsedSectionsStore.getState().collapsedPinned).toBe(true);
    view.rerender({ ready: true });
    expect(useSidebarCollapsedSectionsStore.getState().collapsedPinned).toBe(false);
  });
  it("does not match another host with the same workspace id", () => {
    renderHook(() => useSidebarWorkspaceReveal(input));
    act(() => {
      useSidebarRevealStore.getState().reveal({ serverId: "host-b", workspaceId: "workspace-a" });
    });
    expect(useSidebarCollapsedSectionsStore.getState().collapsedProjectKeys.has(collapseKey)).toBe(
      true,
    );
  });
  it("opens only the matching status group in status mode", () => {
    useSidebarViewStore.setState({ groupMode: "status" });
    useSidebarCollapsedSectionsStore.setState({
      collapsedWorkspaceGroupKeys: new Set(["running", "done", "host:host-a"]),
    });
    renderHook(() =>
      useSidebarWorkspaceReveal({
        ...input,

        projects: [],
        workspaceGroups: [
          {
            key: "running",
            label: "Running",
            leading: { kind: "status", bucket: "running" },
            rows: [
              {
                ...workspace,
                title: null,
                workspaceDirectory: "/project",
                workspaceDirectoryLabel: "project",
                currentBranch: null,
                statusBucket: "running",
                createdAt: null,
                lastUserMessageAt: null,
                waitingOn: 0,
                heartbeatCount: 0,
                statusEnteredAt: null,
                archivingAt: null,
                diffStat: null,
                prHint: null,
                archiveHasUncommittedChanges: null,
                archiveUnpushedCommitCount: null,
                scripts: [],
                hasRunningScripts: false,
              },
            ],
          },
        ],
      }),
    );
    reveal();
    expect(useSidebarCollapsedSectionsStore.getState().collapsedWorkspaceGroupKeys).toEqual(
      new Set(["done", "host:host-a"]),
    );
  });
  it("expands a limited list once without reordering or overriding a later collapse", () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      serverId: "host-a",
      workspaceId: "workspace-" + i,
    }));
    const selection = items[24];
    const onReveal = vi.fn();
    const view = renderHook(() =>
      useLimitedSidebarGroup({ items, selection, collapsed: false, expanded: false, onReveal }),
    );
    act(() => useSidebarRevealStore.getState().reveal(selection));
    view.rerender();
    expect(onReveal).toHaveBeenCalledTimes(1);
  });
  it("restarts viewport tracking on every activation and stops it on unmount", () => {
    const stop = vi.fn();
    vi.mocked(followSidebarWorkspace).mockReturnValue(stop);
    const view = renderHook(() => useSidebarWorkspaceReveal(input));
    reveal();
    expect(followSidebarWorkspace).toHaveBeenLastCalledWith("host-a:workspace-a");
    reveal();
    expect(stop).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
