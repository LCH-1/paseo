import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { setStringAsync } from "expo-clipboard";
import { agent as fixtureAgent } from "@/plugins/client-state/fixtures";
// The browser test stub discards all sheet children. Mount the menu body without native animation.
vi.mock("@/components/ui/isolated-bottom-sheet-modal", async (original) => ({
  ...(await original<typeof import("@/components/ui/isolated-bottom-sheet-modal")>()),
  IsolatedBottomSheetModal: ({
    children,
    contextBridge,
  }: {
    children: ReactNode;
    contextBridge?: (body: ReactNode) => ReactNode;
  }) => (contextBridge ? contextBridge(children) : children),
}));
vi.mock(import("expo-clipboard"), async (original) => ({
  ...(await original()),
  setStringAsync: vi.fn(async () => true),
}));
import { useSidebarWorkspaceGroups } from "./sidebar-workspace-groups";
import { useSidebarWorkspaceSelection } from "./sidebar-workspace-selection";
import { getProjectWindowScope } from "@/project-window/state";
vi.mock(import("@/project-window/state"), async (importOriginal) => ({
  ...(await importOriginal()),
  getProjectWindowScope: vi.fn(() => null),
}));
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { CoreActionsProvider } from "@/core-actions";
import { SidebarModelProvider, useSidebarListModel } from "@/components/sidebar/sidebar-model";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";

let SidebarWorkspaceList: typeof import("@/components/sidebar-workspace-list").SidebarWorkspaceList;

beforeAll(async () => {
  await page.viewport(390, 844);
  ({ SidebarWorkspaceList } = await import("@/components/sidebar-workspace-list"));
});

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-mobile-cleanup";
const PROJECT_ID = "prj-paseo";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function makeHost(): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Local",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspaces(): WorkspaceDescriptor[] {
  return [
    {
      createdAt: null,
      lastUserMessageAt: null,
      id: "ws-main",
      projectId: PROJECT_ID,
      projectDisplayName: "paseo",
      projectRootPath: "/repo/paseo",
      workspaceDirectory: "/repo/paseo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    },
    {
      createdAt: null,
      lastUserMessageAt: null,
      id: "ws-feature",
      projectId: PROJECT_ID,
      projectDisplayName: "paseo",
      projectRootPath: "/repo/paseo",
      workspaceDirectory: "/repo/paseo/feature",
      projectKind: "git",
      workspaceKind: "worktree",
      name: "feature",
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    },
  ];
}

function seedSidebarSession(): void {
  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
  } as unknown as DaemonClient;
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };
  act(() => {
    runtime.setHostsAndSync([makeHost()]);
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: Record<string, unknown>) => void;
    };
    controller?.updateSnapshot({
      connectionStatus: "online",
      client: fakeClient,
    });
    useSessionStore.getState().initializeSession(SERVER_ID, fakeClient, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.20.3",
      features: {
        workspaceMultiplicity: true,
        projectRemove: true,
      },
    });
    const workspaces = makeWorkspaces();
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({ projectOrder: [PROJECT_ID] });
    useSidebarViewStore.setState({
      groupMode: "project",
      hostFilters: [SERVER_ID],
      projectFilters: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: new Set(),
    });
  });
}

function SidebarListHarness() {
  const model = useSidebarListModel();
  return (
    <SidebarWorkspaceList
      workspaceGroups={model.workspaceGroups}
      projectIconTargets={model.projectIconTargets}
      pinnedGroups={model.pinnedGroups}
      projects={model.projects}
      hasProjectsBeforeFilter={model.hasProjectsBeforeFilter}
      hasActiveProjectFilter={model.resolvedProjectFilters.length > 0}
      entriesStore={model.entriesStore}
      workspaceEntriesByKey={model.workspaceEntriesByKey}
      collapsedProjectKeys={model.collapsedProjectKeys}
      onToggleProjectCollapsed={model.toggleProjectCollapsed}
      shortcutIndexByWorkspaceKey={model.shortcutModel.shortcutIndexByWorkspaceKey}
      groupMode={model.groupMode}
    />
  );
}

const GESTURE_ROOT_STYLE = { flex: 1, height: "100%" as const };
const COMPACT_CONTAINER_STYLE = { width: 390, height: 700 };
const POINTER_CONTAINER_STYLE = { width: 320, height: 700 };

function SidebarChromeProviders({ compact, children }: { compact: boolean; children: ReactNode }) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={compact}>
          <WindowChromeProvider>
            <PortalProvider>
              <SidebarModelProvider active keyboardNavigationActive={false}>
                {children}
              </SidebarModelProvider>
            </PortalProvider>
          </WindowChromeProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function Providers({
  compact,
  queryClient,
  children,
}: {
  compact: boolean;
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <SidebarChromeProviders compact={compact}>{children}</SidebarChromeProviders>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSidebarOrderStore.setState({ projectOrder: [] });
    useSidebarWorkspaceGroups.setState({ projects: {} });
    useSidebarWorkspaceSelection.setState({ scope: null, anchor: null, keys: [] });
    vi.mocked(getProjectWindowScope).mockReturnValue(null);
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
  });
});

async function mountSidebarList(compact: boolean): Promise<HTMLDivElement> {
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  seedSidebarSession();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = compact ? "390px" : "320px";
  container.style.height = "700px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers compact={compact} queryClient={queryClient}>
        <View style={compact ? COMPACT_CONTAINER_STYLE : POINTER_CONTAINER_STYLE}>
          <SidebarListHarness />
        </View>
      </Providers>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(() => container.querySelector(`[data-testid="sidebar-project-row-${PROJECT_ID}"]`))
    .not.toBeNull();
  return container;
}

function centerX(rect: DOMRect): number {
  return rect.left + rect.width / 2;
}

describe("project sidebar upgrade compatibility", () => {
  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const main = SERVER_ID + ":ws-main";
  const other = SERVER_ID + ":ws-feature";
  it("keeps the fold control and hides Workspaces only in a dedicated project window", async () => {
    vi.mocked(getProjectWindowScope).mockReturnValue({
      serverId: SERVER_ID,
      projectId: PROJECT_ID,
      windowId: "dedicated",
      projectName: "paseo",
      directory: "/repo/paseo",
    });
    await mountSidebarList(false);
    expect(byId("sidebar-workspaces-section-header-title")).toBeNull();
    const fold = byId("sidebar-collapse-all-hosts")!;
    expect(fold).toBeTruthy();
    await userEvent.click(fold);
    await expect.poll(() => byId("sidebar-workspace-row-" + main)).toBeNull();
    await userEvent.click(fold);
    await expect.poll(() => byId("sidebar-workspace-row-" + main)).toBeTruthy();
  });
  it.each([true, false])(
    "renders stored groups without duplicating rows and folds just the group (compact=%s)",
    async (compact) => {
      useSidebarWorkspaceGroups.setState({
        projects: {
          [PROJECT_ID]: [
            {
              id: "old",
              name: "기존 그룹",
              collapsed: false,
              color: "blue",
              workspaceKeys: [main],
            },
          ],
        },
      });
      await mountSidebarList(compact);
      const title = byId("sidebar-workspace-group-old-title");
      expect(title?.textContent).toBe("기존 그룹");
      expect(
        document.querySelectorAll('[data-testid="sidebar-workspace-row-' + main + '"]'),
      ).toHaveLength(1);
      await userEvent.click(byId("sidebar-workspace-group-old")!);
      await expect.poll(() => byId("sidebar-workspace-row-" + main)).toBeNull();
      expect(byId("sidebar-workspace-row-" + other)).toBeTruthy();
      await userEvent.click(byId("sidebar-workspace-group-old")!);
      await expect.poll(() => byId("sidebar-workspace-row-" + main)).toBeTruthy();
    },
  );
  it("recovers valid saved groups without duplicating or hiding loose rows", async () => {
    await AsyncStorage.setItem(
      "sidebar-project-workspace-groups",
      JSON.stringify({
        version: 0,
        state: {
          projects: {
            broken: null,
            [PROJECT_ID]: [
              { id: "broken", name: "No rows" },
              { id: "old", name: "저장한 그룹", color: "blue", workspaceKeys: [main, null, main] },
              { id: "old", name: "Duplicate", workspaceKeys: [other] },
              { id: "stale", name: "Duplicate row", workspaceKeys: [main] },
            ],
          },
        },
      }),
    );
    await useSidebarWorkspaceGroups.persist.rehydrate();
    await mountSidebarList(false);
    expect(useSidebarWorkspaceGroups.getState().projects[PROJECT_ID]).toEqual([
      { id: "old", name: "저장한 그룹", color: "blue", collapsed: false, workspaceKeys: [main] },
    ]);
    expect(byId("sidebar-workspace-group-old-title")?.textContent).toBe("저장한 그룹");
    expect(byId("sidebar-workspace-row-" + other)).toBeTruthy();
  });
  it("drags a loose row into a group, then releases it without losing the original row", async () => {
    useSidebarWorkspaceGroups.setState({
      projects: {
        [PROJECT_ID]: [
          { id: "target", name: "기존 그룹", collapsed: false, workspaceKeys: [main] },
        ],
      },
    });
    await mountSidebarList(false);
    expect(useSidebarViewStore.getState().workspaceSort).toBe("manual");
    const source = byId("sidebar-workspace-row-" + other)!;
    const target = byId("sidebar-workspace-group-target")!;
    const from = source.getBoundingClientRect(),
      to = target.getBoundingClientRect();
    const move = async (type: string, element: HTMLElement | Document, y: number) => {
      await act(async () => {
        element.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: type === "mouseup" ? 0 : 1,
            clientX: from.x + 80,
            clientY: y,
          }),
        );
        await new Promise<number>(requestAnimationFrame);
      });
    };
    await move("mousedown", source, from.y + 12);
    await move("mousemove", document, from.y + 1);
    await move("mousemove", document, to.y + 10);
    await move("mousemove", document, to.y + 11);
    await move("mouseup", document, to.y + 11);
    await expect
      .poll(() => useSidebarWorkspaceGroups.getState().projects[PROJECT_ID]?.[0]?.workspaceKeys)
      .toEqual([main, other]);
    await userEvent.hover(target);
    await userEvent.click(byId("sidebar-workspace-group-menu-target")!);
    await expect.poll(() => byId("sidebar-workspace-group-remove-target")).toBeTruthy();
    await userEvent.click(byId("sidebar-workspace-group-remove-target")!);
    await expect.poll(() => byId("sidebar-workspace-group-target")).toBeNull();
    expect(byId("sidebar-workspace-row-" + main)).toBeTruthy();
    expect(byId("sidebar-workspace-row-" + other)).toBeTruthy();
  });
  it("moves a Shift range through the right-click menu in host mode, in visible order", async () => {
    const container = await mountSidebarList(false);
    await act(async () => {
      await useSidebarViewStore.setState({ groupMode: "host", workspaceSort: "manual" });
    });
    const ids = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid^="sidebar-workspace-row-"]'),
      (item) => item.dataset.testid!.slice("sidebar-workspace-row-".length),
    );
    expect(ids).toHaveLength(2);
    const row = byId("sidebar-workspace-row-" + ids[1])!;
    await userEvent.click(byId("sidebar-workspace-row-" + ids[0])!, { modifiers: ["Shift"] });
    await userEvent.click(row, { modifiers: ["Shift"] });
    expect(useSidebarWorkspaceSelection.getState().keys).toEqual(ids);
    await userEvent.click(row, { button: "right" });
    const groupId = "sidebar-workspace-menu-group-" + ids[1];
    await expect.poll(() => byId(groupId)).toBeTruthy();
    await userEvent.click(byId(groupId)!);
    await expect.poll(() => byId("sidebar-workspace-group-create")).toBeTruthy();
    await userEvent.click(byId("sidebar-workspace-group-create")!);
    await expect
      .poll(() => useSidebarWorkspaceGroups.getState().projects[PROJECT_ID]?.[0]?.workspaceKeys)
      .toEqual(ids);
  });
  it.each(["context", "dots", "compact"])(
    "copies only the clicked workspace's full agent id from %s",
    async (via) => {
      await mountSidebarList(via === "compact");
      const a = {
        ...fixtureAgent,
        serverId: SERVER_ID,
        id: "1234567-first",
        workspaceId: "ws-main",
      };
      const b = { ...a, id: "abcdefg-other", workspaceId: "ws-feature" };
      act(() => {
        useSessionStore.getState().setAgents(
          SERVER_ID,
          new Map([
            [a.id, a],
            [b.id, b],
          ]),
        );
      });
      vi.mocked(setStringAsync).mockClear();
      const row = byId("sidebar-workspace-row-" + other)!;
      if (via === "context") {
        await userEvent.click(row, { button: "right" });
      } else {
        if (via === "dots") await userEvent.hover(row);
        expect(byId("sidebar-workspace-archive-button-" + other)).toBeNull();
        expect(byId("sidebar-workspace-menu-archive-" + other)).toBeNull();
        const trigger = "sidebar-workspace-kebab-" + other;
        await expect.poll(() => byId(trigger)).toBeTruthy();
        await userEvent.click(byId(trigger)!);
      }
      expect(byId("sidebar-workspace-archive-button-" + other)).toBeNull();
      const archive = "sidebar-workspace-menu-archive-" + other;
      await expect.poll(() => Boolean(byId(archive))).toBe(via !== "context");
      const key = "sidebar-workspace-menu-copy-agent-id-" + other;
      await expect.poll(() => byId(key)?.textContent).toContain("abcdefg");
      expect(byId(key)?.textContent).not.toContain(b.id);
      await userEvent.click(byId(key)!);
      expect(setStringAsync).toHaveBeenCalledExactlyOnceWith(b.id);
    },
  );
  it("creates a group from the workspace menu without restoring removed entries", async () => {
    await mountSidebarList(false);
    const row = byId("sidebar-workspace-row-" + main)!;
    await userEvent.hover(row);
    const trigger = "sidebar-workspace-kebab-" + main;
    await expect.poll(() => byId(trigger)).toBeTruthy();
    await userEvent.click(byId(trigger)!);
    const groupId = "sidebar-workspace-menu-group-" + main;
    await expect.poll(() => byId(groupId)).toBeTruthy();
    for (const item of ["copy-agent-id", "copy-path", "mark-as-unread", "pin", "labels", "select"])
      expect(byId("sidebar-workspace-menu-" + item + "-" + main)).toBeNull();
    await userEvent.click(byId(groupId)!);
    await expect.poll(() => byId("sidebar-workspace-group-create")).toBeTruthy();
    await userEvent.click(byId("sidebar-workspace-group-create")!);
    await expect
      .poll(() => useSidebarWorkspaceGroups.getState().projects[PROJECT_ID]?.[0]?.workspaceKeys)
      .toEqual([main]);
  });
});

describe("mobile sidebar project row cleanup", () => {
  it("removes phone project kebab, moves section and project chevrons inline, and aligns right-rail controls on x=368 with zero overlap", async () => {
    const container = await mountSidebarList(true);

    // 1. Touch-only ProjectKebabMenu is deleted.
    expect(
      container.querySelector(`[data-testid="sidebar-project-kebab-${PROJECT_ID}"]`),
    ).toBeNull();

    // 2. Workspaces header chevron is inline after title and visible without hover; Sliders moved out of Workspaces header on compact.
    const workspacesTitle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    );
    const workspacesChevron = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-chevron"]',
    );
    const sliders = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-display-preferences-menu"]',
    );
    expect(workspacesTitle).not.toBeNull();
    expect(workspacesChevron).not.toBeNull();
    expect(sliders).toBeNull();

    const workspacesTitleRect = workspacesTitle!.getBoundingClientRect();
    const workspacesChevronRect = workspacesChevron!.getBoundingClientRect();
    expect(workspacesChevronRect.left).toBeGreaterThanOrEqual(workspacesTitleRect.right);

    // 3. Project header chevron is inline after project name (not on right edge).
    const projectRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-row-${PROJECT_ID}"]`,
    )!;
    const projectChevron = projectRow.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-chevron-${PROJECT_ID}"]`,
    );
    const newWorktreeButton = projectRow.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-new-worktree-${PROJECT_ID}"]`,
    );
    expect(projectChevron).not.toBeNull();
    expect(newWorktreeButton).not.toBeNull();
    // Trailing SidebarGroupChevron is not rendered on touch project headers.
    expect(projectRow.querySelector('[data-testid="sidebar-group-chevron"]')).toBeNull();

    const plusRect = newWorktreeButton!.getBoundingClientRect();
    const projectChevronRect = projectChevron!.getBoundingClientRect();
    expect(projectChevronRect.right).toBeLessThan(plusRect.left);
    expect(plusRect.width).toBeCloseTo(44, 0);
    expect(plusRect.height).toBeCloseTo(44, 0);
    expect(centerX(plusRect)).toBeCloseTo(368, 1);

    // 4. Workspace row kebab visual box is 32x32 centered at x=368.
    const workspaceKebab1 = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-kebab-${SERVER_ID}:ws-main"]`,
    );
    const workspaceKebab2 = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-kebab-${SERVER_ID}:ws-feature"]`,
    );
    expect(workspaceKebab1).not.toBeNull();
    expect(workspaceKebab2).not.toBeNull();
    const kebab1Rect = workspaceKebab1!.getBoundingClientRect();
    const kebab2Rect = workspaceKebab2!.getBoundingClientRect();
    expect(kebab1Rect.width).toBeCloseTo(32, 0);
    expect(kebab1Rect.height).toBeCloseTo(32, 0);
    expect(centerX(kebab1Rect)).toBeCloseTo(368, 1);
    expect(centerX(kebab2Rect)).toBeCloseTo(368, 1);

    // 5. Zero vertical overlap between + (44x44) and workspace kebabs (with top:4, bottom:8 hitSlop).
    const [firstKebabRect, secondKebabRect] = [kebab1Rect, kebab2Rect].sort(
      (a, b) => a.top - b.top,
    );
    const firstKebabHitTop = firstKebabRect!.top - 4;
    const firstKebabHitBottom = firstKebabRect!.bottom + 8;
    const secondKebabHitTop = secondKebabRect!.top - 4;
    expect(plusRect.bottom).toBeLessThanOrEqual(firstKebabHitTop + 0.5);
    expect(firstKebabHitBottom).toBeLessThanOrEqual(secondKebabHitTop + 0.5);
  });

  it("keeps trailing chevron and the bulk toggle on desktop/pointer headers", async () => {
    const container = await mountSidebarList(false);

    expect(container.querySelector('[data-testid="sidebar-display-preferences-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-collapse-all-hosts"]')).not.toBeNull();
    const projectRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-row-${PROJECT_ID}"]`,
    )!;
    expect(projectRow.querySelector('[data-testid="sidebar-group-chevron"]')).not.toBeNull();
    expect(
      projectRow.querySelector(`[data-testid="sidebar-project-chevron-${PROJECT_ID}"]`),
    ).toBeNull();
  });
});
