import { describe, expect, it } from "vitest";
import {
  selectSidebarWorkspace,
  type SidebarWorkspaceSelection,
} from "./sidebar-workspace-selection";

const empty: SidebarWorkspaceSelection = { scope: null, anchor: null, keys: [] };
const visible = ["primary", "grouped", "last"];

describe("sidebar workspace selection", () => {
  it("starts at the plain clicked row and toggles with Ctrl or Cmd", () => {
    const first = selectSidebarWorkspace(empty, "project", visible, "primary", {});
    const second = selectSidebarWorkspace(first, "project", visible, "last", { ctrlKey: true });
    expect(second.keys).toEqual(["primary", "last"]);
    expect(
      selectSidebarWorkspace(second, "project", visible, "primary", { metaKey: true }).keys,
    ).toEqual(["last"]);
  });

  it("uses a stable anchor and visible ordering for repeated Shift clicks", () => {
    const first = selectSidebarWorkspace(empty, "project", visible, "last", {});
    const extended = selectSidebarWorkspace(first, "project", visible, "primary", {
      shiftKey: true,
    });
    expect(extended.keys).toEqual(visible);
    expect(
      selectSidebarWorkspace(extended, "project", visible, "grouped", { shiftKey: true }).keys,
    ).toEqual(["grouped", "last"]);
  });

  it("starts a fresh selection when the project changes or the anchor is hidden", () => {
    const first = selectSidebarWorkspace(empty, "project", visible, "last", {});
    expect(
      selectSidebarWorkspace(first, "other", visible, "grouped", { ctrlKey: true }).keys,
    ).toEqual(["grouped"]);
    expect(
      selectSidebarWorkspace(first, "project", ["primary", "grouped"], "primary", {
        shiftKey: true,
      }).keys,
    ).toEqual(["primary"]);
  });
});
