/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as desktop from "@/desktop/host";
import { useSidebarWorkspaceGroups } from "@/components/sidebar/sidebar-workspace-groups";
import { getTabGroupWindow } from "./tab-groups-window";
import { isTabGroupKeyVisible, useTabGroups } from "./tab-groups-store";
import {
  assignToTabGroup,
  projectTabGroups,
  reorderTabGroups,
  removeFromTabGroups,
  GROUP_HEADER_PREFIX,
  type TabGroupsState,
} from "./tab-groups";
const tab = (key: string) => ({
  key,
  tabId: key,
  kind: "new_tab" as const,
  target: { kind: "new_tab" as const },
});
const initial = (): TabGroupsState => ({
  order: [],
  groups: [
    {
      id: "one",
      name: "작업",
      color: "blue",
      collapsed: false,
      closed: false,
      tabs: [tab("a"), tab("b")],
    },
    { id: "two", name: "확인", color: "red", collapsed: false, closed: false, tabs: [tab("d")] },
  ],
});
const rows = ["a", "b", "c", "d", "e"].map((key) => ({ tab: tab(key) }));
const projected = (state: TabGroupsState) =>
  projectTabGroups(state, rows).map((item) =>
    "group" in item ? GROUP_HEADER_PREFIX + item.group.id : item.row.tab.key,
  );
describe("tab groups", () => {
  it("keeps identically named sidebar and strip groups independent across edits and reload", async () => {
    const side = useSidebarWorkspaceGroups;
    const top = useTabGroups;
    const sideKey = side.persist.getOptions().name;
    const topKey = top.persist.getOptions().name;
    if (!sideKey || !topKey) throw new Error("Group storage is not configured");
    expect(sideKey).not.toBe(topKey);
    const previousSide = side.getState().projects;
    const previousTop = top.getState().state;
    const state = initial();
    const sibling = { id: "one", name: "작업", collapsed: false, workspaceKeys: ["h:a"] };
    try {
      side.setState({ projects: { project: [sibling] } });
      top.setState({ state });
      side.getState().update("project", "one", { name: "사이드", collapsed: true, color: "red" });
      side.getState().assign("project", "h:b", "one");
      expect(top.getState().state).toEqual(initial());
      top.getState().update((old) => assignToTabGroup(old, "two", [tab("b")]));
      await Promise.all([side.persist.rehydrate(), top.persist.rehydrate()]);
      const saved = side.getState().projects.project;
      expect(saved).toEqual([
        {
          ...sibling,
          name: "사이드",
          collapsed: true,
          color: "red",
          workspaceKeys: ["h:a", "h:b"],
        },
      ]);
      expect(top.getState().state.groups[0]).toEqual({ ...initial().groups[0], tabs: [tab("a")] });
      top.getState().update((old) => removeFromTabGroups(old, ["a"]));
      expect(side.getState().projects.project).toEqual(saved);
      side.getState().remove("project", "one");
      expect(top.getState().state.groups.map((g) => g.id)).toEqual(["two"]);
    } finally {
      side.setState({ projects: previousSide });
      top.setState({ state: previousTop });
      await Promise.all([AsyncStorage.removeItem(sideKey), AsyncStorage.removeItem(topKey)]);
    }
  });
  it("ignores a sidebar-only or stale group id instead of silently ungrouping a tab", () => {
    const state = initial();
    expect(assignToTabGroup(state, "sidebar-only", [tab("a")])).toBe(state);
    const moved = reorderTabGroups(state, ["b", "a", "c"], "a", {
      tab: tab("a"),
      overKey: "c",
      groupId: "sidebar-only",
    });
    expect(moved.groups).toEqual(state.groups);
  });
  it("restores detached group visibility from the desktop window after renderer storage is cleared", async () => {
    const state = initial();
    state.groups[0].windowKey = "detached";
    state.groups[0].windowExcludedKeys = ["e"];
    const name = "workspace-tab-groups";
    await AsyncStorage.setItem(name, JSON.stringify({ state: { state }, version: 0 }));
    sessionStorage.clear();
    await useTabGroups.persist.rehydrate();
    const host = vi.spyOn(desktop, "getDesktopHost");
    try {
      host.mockReturnValue({
        projectWindow: {
          windowId: "source",
          serverId: "host",
          projectId: "repo",
          directory: "/repo",
          projectName: "Repo",
        },
        tabGroupWindow: { key: "detached", groupId: "one", restored: true },
      });
      expect(getTabGroupWindow()).toEqual({ key: "detached", groupId: "one", restored: true });
      expect(isTabGroupKeyVisible("a")).toBe(true);
      expect(isTabGroupKeyVisible("e")).toBe(false);
      host.mockReturnValue({ projectWindow: desktop.getDesktopHost()?.projectWindow });
      expect(isTabGroupKeyVisible("a")).toBe(false);
      expect(isTabGroupKeyVisible("e")).toBe(true);
    } finally {
      host.mockRestore();
      await AsyncStorage.removeItem(name);
    }
  });
  it("projects each contiguous group once without changing tab identity", () => {
    expect(projected(initial())).toEqual([
      GROUP_HEADER_PREFIX + "one",
      "a",
      "b",
      "c",
      GROUP_HEADER_PREFIX + "two",
      "d",
      "e",
    ]);
  });
  it("collapses the members while preserving them for expand", () => {
    const s = initial();
    s.groups[0].collapsed = true;
    expect(projected(s)).toEqual([
      GROUP_HEADER_PREFIX + "one",
      "c",
      GROUP_HEADER_PREFIX + "two",
      "d",
      "e",
    ]);
    expect(s.groups[0].tabs.map((t) => t.key)).toEqual(["a", "b"]);
  });
  it("closed groups remain saved but leave the strip", () => {
    const s = initial();
    s.groups[0].closed = true;
    expect(projected(s)).toEqual(["c", GROUP_HEADER_PREFIX + "two", "d", "e"]);
    expect(s.groups[0].tabs.length).toBe(2);
  });
  it("moves a tab between groups with a single membership", () => {
    const s = assignToTabGroup(initial(), "two", [tab("b")]);
    expect(s.groups[0].tabs.map((t) => t.key)).toEqual(["a"]);
    expect(s.groups[1].tabs.map((t) => t.key)).toEqual(["d", "b"]);
  });
  it("removes empty groups when the last member leaves", () => {
    const s = removeFromTabGroups(initial(), ["a", "b"]);
    expect(s.groups.map((g) => g.id)).toEqual(["two"]);
  });
  it("moving a group header moves all of its members together", () => {
    const s = reorderTabGroups(
      initial(),
      ["c", GROUP_HEADER_PREFIX + "two", "d", "e", GROUP_HEADER_PREFIX + "one", "a", "b"],
      GROUP_HEADER_PREFIX + "one",
    );
    expect(s.order).toEqual(["c", "d", "e", "a", "b"]);
  });
  it("moving a collapsed header preserves all hidden members", () => {
    const state = initial();
    state.groups[0].collapsed = true;
    const s = reorderTabGroups(
      state,
      ["c", GROUP_HEADER_PREFIX + "two", "d", "e", GROUP_HEADER_PREFIX + "one"],
      GROUP_HEADER_PREFIX + "one",
    );
    expect(s.order).toEqual(["c", "d", "e", "a", "b"]);
  });
  it("removing a grouped tab to the beginning ungroups it", () => {
    const s = reorderTabGroups(
      initial(),
      ["b", GROUP_HEADER_PREFIX + "one", "a", "c", GROUP_HEADER_PREFIX + "two", "d", "e"],
      "b",
    );
    expect(s.groups[0].tabs.map((t) => t.key)).toEqual(["a"]);
    expect(s.order[0]).toBe("b");
  });
  it("restores saved grouping without dropping temporarily disconnected rows", () => {
    const s = JSON.parse(JSON.stringify(initial()));
    expect(projected(s)).toEqual(projected(initial()));
    expect(
      projectTabGroups(s, rows.slice(2)).map((item) =>
        "group" in item ? item.group.id : item.row.tab.key,
      ),
    ).toEqual(["c", "two", "d", "e"]);
    expect(s.groups[0].tabs.length).toBe(2);
  });
});

it("reorders tabs inside an expanded group", () => {
  const s = reorderTabGroups(
    initial(),
    [GROUP_HEADER_PREFIX + "one", "b", "a", "c", GROUP_HEADER_PREFIX + "two", "d", "e"],
    "b",
  );
  expect(s.groups[0].tabs.map((t) => t.key)).toEqual(["b", "a"]);
});

it("moving a group to another window hides it only in the source and keeps its members", () => {
  const state = initial();
  state.groups[0].windowKey = "target";
  expect(
    projectTabGroups(state, rows, "main").map((item) =>
      "group" in item ? item.group.id : item.row.tab.key,
    ),
  ).toEqual(["c", "two", "d", "e"]);
  expect(
    projectTabGroups(state, rows, "target", "one").map((item) =>
      "group" in item ? item.group.id : item.row.tab.key,
    ),
  ).toEqual(["one", "a", "b"]);
});

for (const collapsed of [false, true]) {
  it(`adds an ungrouped tab dropped on a ${collapsed ? "collapsed" : "expanded"} header from the right`, () => {
    const state = initial();
    state.groups[0].collapsed = collapsed;
    const visible = [
      "e",
      GROUP_HEADER_PREFIX + "one",
      ...(collapsed ? [] : ["a", "b"]),
      "c",
      GROUP_HEADER_PREFIX + "two",
      "d",
    ];
    const next = reorderTabGroups(state, visible, "e", {
      overKey: GROUP_HEADER_PREFIX + "one",
      tab: tab("e"),
    });
    expect(next.groups[0].tabs.map((t) => t.key)).toEqual(["e", "a", "b"]);
    expect(next.groups[0].collapsed).toBe(collapsed);
    expect(projected(next)[0]).toBe(GROUP_HEADER_PREFIX + "one");
  });
}
it("adds an outside tab dropped on the first group member from the right", () => {
  const next = reorderTabGroups(
    initial(),
    [GROUP_HEADER_PREFIX + "one", "e", "a", "b", "c", GROUP_HEADER_PREFIX + "two", "d"],
    "e",
    { overKey: "a", tab: tab("e") },
  );
  expect(next.groups[0].tabs.map((t) => t.key)).toEqual(["e", "a", "b"]);
});
it("moves a member directly onto another group header without retaining old membership", () => {
  const next = reorderTabGroups(
    initial(),
    [GROUP_HEADER_PREFIX + "one", "a", "c", GROUP_HEADER_PREFIX + "two", "b", "d", "e"],
    "b",
    { overKey: GROUP_HEADER_PREFIX + "two", tab: tab("b") },
  );
  expect(next.groups.map((g) => g.tabs.map((t) => t.key))).toEqual([["a"], ["b", "d"]]);
});
it("dropping outside a group removes membership even when the previous tab is grouped", () => {
  const next = reorderTabGroups(
    initial(),
    [GROUP_HEADER_PREFIX + "one", "a", "b", "c", GROUP_HEADER_PREFIX + "two", "d", "e"],
    "b",
    { overKey: "c", tab: tab("b") },
  );
  expect(next.groups[0].tabs.map((t) => t.key)).toEqual(["a"]);
});

import { resolveTabGroupDrag } from "./tab-group-drag";
const dragItems = [
  { key: "header", left: 100, right: 160, groupId: "one", header: true },
  { key: "a", left: 160, right: 260, groupId: "one", header: false },
  { key: "b", left: 260, right: 360, groupId: "one", header: false },
  { key: "c", left: 360, right: 480, groupId: null, header: false },
];
for (const width of [64, 100, 160]) {
  for (const grab of [0.1, 0.5, 0.9]) {
    it(`joins with a 12px move regardless of ${width}px tab width and ${grab} grab point`, () => {
      const outside = { ...dragItems[3], left: 364, right: 364 + width };
      const drop = resolveTabGroupDrag({
        activeKey: "c",
        pointerX: outside.left + width * grab - 12,
        dragged: { left: outside.left - 12, right: outside.right - 12 },
        sourceGroupId: null,
        items: [...dragItems.slice(0, 3), outside],
      });
      expect(drop).toMatchObject({ overKey: "b", groupId: "one", before: false });
    });
    it(`leaves right with a 12px move regardless of ${width}px tab width and ${grab} grab point`, () => {
      const member = { ...dragItems[2], right: dragItems[2].left + width };
      const drop = resolveTabGroupDrag({
        activeKey: "b",
        pointerX: member.left + width * grab + 12,
        dragged: { left: member.left + 12, right: member.right + 12 },
        sourceGroupId: "one",
        items: [
          ...dragItems.slice(0, 2),
          member,
          { ...dragItems[3], left: member.right + 4, right: member.right + 104 },
        ],
      });
      expect(drop).toMatchObject({ overKey: "a", groupId: null, before: false });
    });
  }
}
it("leaves left when the first member edge passes the label without crossing its whole width", () => {
  const drop = resolveTabGroupDrag({
    activeKey: "a",
    pointerX: 238,
    dragged: { left: 148, right: 248 },
    sourceGroupId: "one",
    items: dragItems,
  });
  expect(drop).toMatchObject({ overKey: "header", groupId: null, before: true });
});
it("keeps a member grouped during small movement within the outer edge", () => {
  const drop = resolveTabGroupDrag({
    activeKey: "b",
    pointerX: 327,
    dragged: { left: 267, right: 367 },
    sourceGroupId: "one",
    items: dragItems,
  });
  expect(drop.groupId).toBe("one");
});
it("keeps an interior member grouped until it actually reaches an outer edge", () => {
  const drop = resolveTabGroupDrag({
    activeKey: "a",
    pointerX: 222,
    dragged: { left: 172, right: 272 },
    sourceGroupId: "one",
    items: dragItems,
  });
  expect(drop.groupId).toBe("one");
});
it("does not magnetize an outside tab moving away from a group", () => {
  const drop = resolveTabGroupDrag({
    activeKey: "c",
    pointerX: 430,
    dragged: { left: 370, right: 490 },
    sourceGroupId: null,
    items: dragItems,
  });
  expect(drop.groupId).toBeNull();
});
it("joins near a collapsed label based on the dragged edge while the pointer is still far outside", () => {
  const drop = resolveTabGroupDrag({
    activeKey: "c",
    pointerX: 220,
    dragged: { left: 168, right: 288 },
    sourceGroupId: null,
    items: [dragItems[0], dragItems[3]],
  });
  expect(drop).toMatchObject({ overKey: "header", groupId: "one", before: false });
});
it("ungroups explicitly even if the nearest reorder target remains inside the group", () => {
  const next = reorderTabGroups(
    initial(),
    [GROUP_HEADER_PREFIX + "one", "a", "b", "c", GROUP_HEADER_PREFIX + "two", "d", "e"],
    "b",
    { overKey: "a", groupId: null, tab: tab("b") },
  );
  expect(next.groups[0].tabs.map((t) => t.key)).toEqual(["a"]);
});
