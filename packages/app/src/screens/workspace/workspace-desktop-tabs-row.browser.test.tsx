import React, { type PropsWithChildren, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vitest";
import { RetainedPanel } from "@/components/retained-panel";
import type { DraggableRenderItemInfo, InlineListDrop } from "@/components/draggable-list.types";
import type { WorkspaceTabDescriptor } from "./workspace-tabs-types";
import type { WorkspaceTabPresentation } from "./workspace-tab-presentation";
import {
  WorkspaceDesktopTabsRow,
  paneTabKeyboardProps,
  type WorkspaceDesktopTabRowItem,
  type WorkspaceDesktopTabsRowProps,
} from "./workspace-desktop-tabs-row";

const fixture = vi.hoisted(() => ({ reorder: () => {} }));

vi.mock("@/file-panels", () => ({ useFilePanelOpenWithMenu: () => ({ trigger: null }) }));
vi.mock("@/screens/workspace/use-file-tab-menu", () => ({ useFileTabMenu: () => null }));
vi.mock("@/screens/workspace/post-unarchive-reveal-holds", () => ({
  usePostUnarchiveRevealHold: () => false,
}));
vi.mock("@/stores/session-store", () => ({ useSessionStore: () => null }));
vi.mock("@/shell-layout/provider", async () => {
  const { useLayoutEffect, useState } = await import("react");
  return {
    useCenterChromeLayout: () => {
      const host = document.querySelector<HTMLElement>("[data-tab-fixture]")!;
      const [tabRailWidth, resize] = useState(() => host.clientWidth);
      useLayoutEffect(() => {
        const observer = new ResizeObserver(() => resize(host.clientWidth));
        observer.observe(host);
        resize(host.clientWidth);
        return () => observer.disconnect();
      }, [host]);
      return { tabRailWidth };
    },
  };
});
vi.mock("@/workspace-tabs/reopen", () => ({ reopenLastClosedWorkspaceTab: () => null }));
vi.mock("@/actions", () => ({ useActionScope: () => null, useActionHandler: () => {} }));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/workspace-tabs/use-tab-group-drag", () => ({ useTabGroupDrag: () => ({}) }));
vi.mock("@/workspace-tabs/tab-group-drag", () => ({ TAB_GROUP_ROW_HEIGHT: 34 }));
vi.mock("@/workspace-tabs/tab-group-controls", () => ({
  TabGroupHeader: () => null,
  TabGroupItems: () => null,
  TabGroupUnderline: () => null,
}));
vi.mock("@/workspace-tabs/tab-groups", () => ({ TAB_GROUP_COLORS: [] }));
vi.mock("@/workspace-tabs/use-grouped-workspace-tabs", async () => {
  const { createContext } = await import("react");
  return {
    TabGroupRowContext: createContext(null),
    useTabGroupRow: () => null,
    useGroupedWorkspaceTabs: (
      rowProps: WorkspaceDesktopTabsRowProps,
      resolvedRows: WorkspaceDesktopTabRowItem[],
    ) => ({
      rows: resolvedRows,
      context: { reorder: rowProps.onReorderTabs, closeTab: rowProps.onCloseTab },
    }),
  };
});
vi.mock("@/screens/workspace/workspace-tab-presentation", async () => {
  const { useMemo } = await import("react");
  function Icon() {
    return null;
  }
  return {
    WorkspaceTabIcon: Icon,
    WorkspaceTabPresentationResolver: function Presentation({
      tab,
      children,
    }: {
      tab: WorkspaceTabDescriptor;
      children: (presentation: WorkspaceTabPresentation) => ReactElement;
    }) {
      const presentation = useMemo<WorkspaceTabPresentation>(
        () => ({
          key: tab.key,
          kind: tab.kind,
          label: tab.target.kind === "file" ? tab.target.path : tab.tabId,
          tooltip: tab.tabId,
          subtitle: "",
          modified: false,
          showCloseButton: true,
          titleState: "ready",
          icon: Icon,
          statusBucket: null,
          ...(tab.target.kind === "agent"
            ? { titleLines: { primaryLabel: "Project", secondaryLabel: tab.tabId } }
            : {}),
        }),
        [tab],
      );
      return children(presentation);
    },
  };
});
vi.mock("@/components/sortable-inline-list", () => ({
  SortableInlineList: function Sortable({
    data,
    renderItem,
    onDragEnd,
  }: {
    data: WorkspaceDesktopTabRowItem[];
    renderItem: (input: DraggableRenderItemInfo<WorkspaceDesktopTabRowItem>) => ReactElement;
    onDragEnd: (rows: WorkspaceDesktopTabRowItem[], drop: InlineListDrop) => void;
  }) {
    fixture.reorder = () =>
      onDragEnd(data.toReversed(), { activeKey: data[0].tab.key, overKey: data[2].tab.key });
    return (
      <>
        {data.map((item, index) => (
          <React.Fragment key={item.tab.key}>
            {renderItem({ item, index, isActive: false, drag: () => {} })}
          </React.Fragment>
        ))}
      </>
    );
  },
}));
vi.mock("@/screens/workspace/workspace-tab-menu", () => ({
  buildWorkspaceDesktopTabActions: ({ tab }: { tab: WorkspaceTabDescriptor }) => ({
    menuEntries: [],
    closeButtonTestId: `fixture-close-${tab.tabId}`,
    contextMenuTestId: "fixture-menu",
  }),
}));
vi.mock("@/components/ui/context-menu", async () => {
  const { Pressable } = await import("react-native");
  return {
    ContextMenu: ({ children }: PropsWithChildren) => children,
    ContextMenuTrigger: Pressable,
    ContextMenuContent: () => null,
    ContextMenuItem: () => null,
    ContextMenuSeparator: () => null,
  };
});
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
  TooltipTrigger: ({ children }: PropsWithChildren) => children,
  TooltipContent: () => null,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: PropsWithChildren) => children,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));
vi.mock("@/components/ui/pane-content-toolbar", () => ({
  paneContentToolbarIconSize: () => 16,
  paneContentToolbarTrailingPadding: () => 0,
  ToolbarButton: ({ testID }: { testID: string }) => <button type="button" data-testid={testID} />,
  ToolbarControls: ({ children }: PropsWithChildren) => children,
}));
vi.mock("@/screens/workspace/workspace-new-tab-menu", () => ({
  WorkspaceNewTabMenuContent: () => null,
}));
vi.mock("@/keyboard", () => ({ useShortcutKeys: () => null }));
vi.mock("@/hooks/use-time-ago", () => ({
  useCompactTimeAgo: () => null,
  useCompletionTimeAgo: () => "0m",
}));
vi.mock("@/utils/render-profiler", () => ({
  RenderProfile: ({ children }: PropsWithChildren) => children,
}));
vi.mock("@/components/ui/horizontal-scroll-boundary", () => ({
  HorizontalScrollBoundaryShades: () => null,
  useHorizontalScrollBoundary: () => ({}),
}));
vi.mock("@/components/ui/trailing-action-scrim", () => ({ TrailingActionScrim: () => null }));
vi.mock("@/components/ui/shortcut", () => ({ Shortcut: () => null }));
vi.mock("@/components/ui/loading-spinner", () => ({ LoadingSpinner: () => null }));

function rows(labels: string[]): WorkspaceDesktopTabRowItem[] {
  return labels.map((path, index) => ({
    tab: {
      key: `file-${index}`,
      tabId: `file-${index}`,
      kind: "file",
      target: { kind: "file", path },
    },
    isActive: index === 0,
    isCloseHovered: false,
    isClosingTab: false,
  }));
}

function props(tabs: WorkspaceDesktopTabRowItem[]): WorkspaceDesktopTabsRowProps {
  const noop = () => {};
  return {
    tabs,
    normalizedServerId: "fixture",
    normalizedWorkspaceId: "workspace",
    host: "explorer",
    setHoveredCloseTabKey: noop,
    onNavigateTab: noop,
    onCloseTab: noop,
    onCopyResumeCommand: noop,
    onCopyAgentId: noop,
    onCopyTerminalId: noop,
    onReloadAgent: noop,
    onRenameTab: noop,
    onCloseTabsToLeft: noop,
    onCloseTabsToRight: noop,
    onCloseOtherTabs: noop,
    onCreateNewTab: noop,
    onReorderTabs: noop,
    focusModeEnabled: false,
    onExitFocusMode: noop,
  };
}

function chips(host: HTMLElement): HTMLElement[] {
  return Array.from(
    host.querySelectorAll<HTMLElement>(
      '[data-testid^="workspace-tab-file_"],[data-testid^="workspace-tab-agent_"]',
    ),
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function firstFrames(host: HTMLElement): Promise<number[]> {
  const counts: number[] = [];
  for (let frame = 0; frame < 3; frame++) {
    await nextFrame();
    counts.push(chips(host).length);
  }
  return counts;
}

it("keeps navigation on the focused rail when the pane owns the new-tab shortcut", () => {
  expect(paneTabKeyboardProps(true)).toEqual({
    isFocused: true,
    ownsKeyboardShortcuts: true,
    ownsNewTabShortcut: false,
  });
  expect(paneTabKeyboardProps(false)).toEqual({
    isFocused: false,
    ownsKeyboardShortcuts: false,
    ownsNewTabShortcut: false,
  });
});

it("omits main rail add and split controls with and without overflow", async () => {
  const host = document.createElement("div");
  host.dataset.tabFixture = "true";
  host.style.cssText = "display:flex;width:1000px;height:100px";
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    for (const count of [2, 35]) {
      const tabProps = props(rows(Array.from({ length: count }, (_, i) => i + ".txt")));
      flushSync(() =>
        root.render(
          <RetainedPanel active>
            <WorkspaceDesktopTabsRow
              {...tabProps}
              host="main"
              showPaneSplitActions
              onSplitRight={vi.fn()}
              onSplitDown={vi.fn()}
            />
          </RetainedPanel>,
        ),
      );
      await firstFrames(host);
      expect(chips(host).length).toBeGreaterThan(0);
      expect(host.querySelector('[data-testid="workspace-new-tab-button"]')).toBeNull();
      expect(host.querySelector('[data-testid="workspace-split-pane-menu"]')).toBeNull();
    }
  } finally {
    root.unmount();
    host.remove();
  }
});

it("paints measured tabs immediately and retains them through the first returned frames", async () => {
  const host = document.createElement("div");
  host.dataset.tabFixture = "true";
  host.style.cssText = "display:flex;width:1000px;height:100px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const tabProps = props(rows(["one.txt", "two.txt", "three.txt"]));
  tabProps.tabs = tabProps.tabs.map((row, index) => ({
    ...row,
    tab: { ...row.tab, kind: "agent", target: { kind: "agent", agentId: `agent-${index}` } },
  }));
  function render(active: boolean) {
    flushSync(() =>
      root.render(
        <RetainedPanel active={active}>
          <WorkspaceDesktopTabsRow {...tabProps} />
        </RetainedPanel>,
      ),
    );
  }
  try {
    render(true);
    expect(chips(host)).toHaveLength(3);
    expect(await firstFrames(host)).toEqual([3, 3, 3]);
    const firstChip = chips(host)[0];
    const width = firstChip.getBoundingClientRect().width;
    expect(width).toBeGreaterThan(0);
    render(false);
    await firstFrames(host);
    expect(firstChip.getBoundingClientRect().width).toBe(0);
    render(true);
    expect(await firstFrames(host)).toEqual([3, 3, 3]);
    expect(chips(host)[0]).toBe(firstChip);
    expect(firstChip.getBoundingClientRect().width).toBe(width);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it("keeps the last positive track while hidden and measures changed titles before revealing it", async () => {
  const host = document.createElement("div");
  host.dataset.tabFixture = "true";
  host.style.cssText = "display:flex;width:1000px;height:100px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const original = ["one.txt", "two.txt", "three.txt"];
  const changed = [
    "first-much-longer-file-name.txt",
    "second-much-longer-file-name.txt",
    "third-much-longer-file-name.txt",
  ];
  let tabProps = props(rows(original));
  function render(active: boolean) {
    flushSync(() =>
      root.render(
        <RetainedPanel active={active}>
          <WorkspaceDesktopTabsRow {...tabProps} />
        </RetainedPanel>,
      ),
    );
  }
  try {
    render(true);
    await firstFrames(host);
    const originalWidths = chips(host).map((chip) => getComputedStyle(chip).width);
    expect(chips(host).every((chip) => chip.getBoundingClientRect().width > 0)).toBe(true);
    render(false);
    await firstFrames(host);
    host.style.width = "260px";
    tabProps = { ...tabProps, tabs: rows(changed) };
    render(false);
    await firstFrames(host);
    expect(chips(host).map((chip) => chip.textContent)).toEqual(original);
    expect(chips(host).map((chip) => chip.getBoundingClientRect().width)).toEqual([0, 0, 0]);
    expect(chips(host).map((chip) => getComputedStyle(chip).width)).toEqual(originalWidths);
    render(true);
    expect(chips(host).map((chip) => chip.textContent)).toEqual(changed);
    expect(chips(host).map((chip) => chip.getBoundingClientRect().width)).toEqual([69, 69, 69]);
    expect(await firstFrames(host)).toEqual([3, 3, 3]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it("still reacts to rendered font geometry changes through onLayout", async () => {
  const host = document.createElement("div");
  host.dataset.tabFixture = "true";
  host.style.cssText = "display:flex;width:1000px;height:100px";
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <RetainedPanel active>
          <WorkspaceDesktopTabsRow {...props(rows(["readme.md"]))} />
        </RetainedPanel>,
      ),
    );
    await firstFrames(host);
    const width = chips(host)[0].getBoundingClientRect().width;
    expect(width).toBeGreaterThan(64);
    expect(width).toBeLessThan(160);
    const measurement = host.querySelector('[data-testid="workspace-tabs-row"]')?.firstElementChild
      ?.firstElementChild;
    if (!(measurement instanceof HTMLElement)) throw Error("Label measurement did not mount");
    measurement.style.fontSize = "32px";
    await vi.waitFor(() => expect(chips(host)[0].getBoundingClientRect().width).toBe(160));
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it("remeasures long labels on resize and preserves ordering, navigation, close and reorder actions", async () => {
  const host = document.createElement("div");
  host.dataset.tabFixture = "true";
  host.style.cssText = "display:flex;width:260px;height:100px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const tabProps = props(
    rows([
      "very-long-first-file-name.txt",
      "very-long-second-file-name.txt",
      "very-long-third-file-name.txt",
    ]),
  );
  tabProps.onNavigateTab = vi.fn();
  tabProps.onCloseTab = vi.fn();
  tabProps.onReorderTabs = vi.fn();
  try {
    flushSync(() =>
      root.render(
        <RetainedPanel active>
          <WorkspaceDesktopTabsRow {...tabProps} />
        </RetainedPanel>,
      ),
    );
    expect(chips(host).map((chip) => chip.getBoundingClientRect().width)).toEqual([69, 69, 69]);
    expect(await firstFrames(host)).toEqual([3, 3, 3]);
    host.style.width = "1000px";
    await vi.waitFor(() =>
      expect(chips(host).map((chip) => chip.getBoundingClientRect().width)).toEqual([
        160, 160, 160,
      ]),
    );
    expect(chips(host).map((chip) => chip.textContent)).toEqual(
      tabProps.tabs.map((row) => (row.tab.target.kind === "file" ? row.tab.target.path : "")),
    );
    flushSync(() => chips(host)[1].click());
    expect(tabProps.onNavigateTab).toHaveBeenCalledExactlyOnceWith("file-1");
    const close = host.querySelector<HTMLElement>('[data-testid="fixture-close-file-1"]');
    if (!close) throw Error("Close action did not mount");
    flushSync(() => close.click());
    expect(tabProps.onCloseTab).toHaveBeenCalledExactlyOnceWith("file-1");
    fixture.reorder();
    expect(tabProps.onReorderTabs).toHaveBeenCalledExactlyOnceWith(
      tabProps.tabs.map((row) => row.tab).toReversed(),
    );
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
