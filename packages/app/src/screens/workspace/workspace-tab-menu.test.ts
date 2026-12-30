import { describe, expect, it, vi } from "vitest";
import {
  buildWorkspaceDesktopTabActions,
  buildWorkspaceTabMenuEntries,
} from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

function createAgentTab(): WorkspaceTabDescriptor {
  return {
    key: "agent_123",
    tabId: "agent_123",
    kind: "agent",
    target: { kind: "agent", agentId: "agent-123" },
  };
}

describe("buildWorkspaceTabMenuEntries", () => {
  it("passes the clicked tab source to agent actions when hosts share an agent id", () => {
    const tab = {
      ...createAgentTab(),
      groupSource: { serverId: "other-host", workspaceId: "other-workspace", tabId: "agent_123" },
    };
    const onCopyAgentId = vi.fn();
    const onReloadAgent = vi.fn();
    const entries = buildWorkspaceDesktopTabActions({
      tab,
      onCopyAgentId,
      onReloadAgent,
      onCopyTerminalId: vi.fn(),
      onRenameTab: vi.fn(),
    }).menuEntries;
    for (const entry of entries) {
      if (entry.kind === "item" && ["copy-agent-id", "reload-agent"].includes(entry.key))
        entry.onSelect();
    }
    expect(onCopyAgentId).toHaveBeenCalledWith("agent-123", tab);
    expect(onReloadAgent).toHaveBeenCalledWith("agent-123", tab);
  });

  it("keeps agent identity, rename and reload without resume or close commands on the top strip", () => {
    const onCopyAgentId = vi.fn();
    const onReloadAgent = vi.fn();
    const onRenameTab = vi.fn();

    const entries = buildWorkspaceTabMenuEntries({
      tab: createAgentTab(),
      menuTestIDBase: "workspace-tab-context-agent_123",
      onCopyAgentId,
      onCopyTerminalId: vi.fn(),
      onReloadAgent,
      onRenameTab,
    });

    expect(entries.map((entry) => entry.key)).toEqual(["copy-agent-id", "rename", "reload-agent"]);
    expect(entries[0]).toMatchObject({ label: "Copy agent id", hint: "agent-1" });
  });

  it("limits the compact agent menu to the same actions as the tab strip", () => {
    const entries = buildWorkspaceTabMenuEntries({
      tab: createAgentTab(),
      menuTestIDBase: "workspace-tab-menu-agent_123",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    });

    expect(entries.filter((entry) => entry.kind === "item").map((entry) => entry.label)).toEqual([
      "Copy agent id",
      "Rename",
      "Reload agent",
    ]);
  });

  it("omits agent copy actions and rename for draft tabs", () => {
    const entries = buildWorkspaceTabMenuEntries({
      tab: {
        key: "draft_123",
        tabId: "draft_123",
        kind: "draft",
        target: { kind: "draft", draftId: "draft_123" },
      },
      menuTestIDBase: "workspace-tab-menu-draft_123",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    });

    expect(entries.some((entry) => entry.kind === "item" && entry.label === "Copy agent id")).toBe(
      false,
    );
    expect(entries.some((entry) => entry.kind === "item" && entry.label === "Reload agent")).toBe(
      false,
    );
    expect(entries.some((entry) => entry.kind === "item" && entry.label === "Rename")).toBe(false);
    expect(entries).toEqual([]);
  });

  it("adds reload tooltip copy for agent tabs", () => {
    const entries = buildWorkspaceTabMenuEntries({
      tab: createAgentTab(),
      menuTestIDBase: "workspace-tab-context-agent_123",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    });

    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: "item",
        key: "reload-agent",
        tooltip: "Reload agent to update skills, MCPs or login status.",
      }),
    );
  });

  it("invokes onRenameTab when the rename entry is selected for agent tabs", () => {
    const onRenameTab = vi.fn();
    const tab = createAgentTab();
    const entries = buildWorkspaceTabMenuEntries({
      tab,
      menuTestIDBase: "workspace-tab-context-agent_123",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab,
    });

    const renameEntry = entries.find((entry) => entry.kind === "item" && entry.label === "Rename");
    if (!renameEntry || renameEntry.kind !== "item") {
      throw new Error("Rename entry missing");
    }
    renameEntry.onSelect();

    expect(onRenameTab).toHaveBeenCalledWith(tab);
  });

  it("includes copy id and rename for terminal tabs", () => {
    const onRenameTab = vi.fn();
    const onCopyTerminalId = vi.fn();
    const terminalTab: WorkspaceTabDescriptor = {
      key: "terminal_abc",
      tabId: "terminal_abc",
      kind: "terminal",
      target: { kind: "terminal", terminalId: "terminal-abc" },
    };
    const entries = buildWorkspaceTabMenuEntries({
      tab: terminalTab,
      menuTestIDBase: "workspace-tab-context-terminal_abc",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId,
      onReloadAgent: vi.fn(),
      onRenameTab,
    });

    const labels = entries.filter((entry) => entry.kind === "item").map((entry) => entry.label);
    expect(labels[0]).toBe("Copy terminal id");
    expect(labels[1]).toBe("Rename");
    expect(labels).not.toContain("Copy resume command");
    expect(labels).not.toContain("Copy agent id");
    expect(labels).not.toContain("Copy file path");
    expect(labels).not.toContain("Reload agent");

    const copyTerminalIdEntry = entries.find(
      (entry) => entry.kind === "item" && entry.key === "copy-terminal-id",
    );
    if (!copyTerminalIdEntry || copyTerminalIdEntry.kind !== "item") {
      throw new Error("Copy terminal id entry missing");
    }
    copyTerminalIdEntry.onSelect();
    expect(onCopyTerminalId).toHaveBeenCalledWith("terminal-abc");

    const renameEntry = entries.find((entry) => entry.kind === "item" && entry.label === "Rename");
    if (!renameEntry || renameEntry.kind !== "item") {
      throw new Error("Rename entry missing");
    }
    renameEntry.onSelect();
    expect(onRenameTab).toHaveBeenCalledWith(terminalTab);
  });

  it("keeps the file actions and Open with without a trailing separator or close actions", () => {
    const entries = buildWorkspaceTabMenuEntries({
      tab: {
        key: "file_abc",
        tabId: "file_abc",
        kind: "file",
        target: { kind: "file", path: "/some/path.ts", lineStart: 1, lineEnd: 10 },
      },
      menuTestIDBase: "workspace-tab-context-file_abc",
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    });

    expect(entries.map((entry) => entry.key)).toEqual(["file-actions", "file-panel-open-with"]);
  });

  it("uses a Changes close id for the working diff tab", () => {
    const actions = buildWorkspaceDesktopTabActions({
      tab: {
        key: "working_diff_abc",
        tabId: "working_diff_abc",
        kind: "working_diff",
        target: {
          kind: "working_diff",
          focusPath: "src/example.ts",
          focusRequestId: 1,
        },
      },
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    });

    expect(actions.closeButtonTestId).toMatch(/^workspace-working-diff-close-/);
    expect(actions.menuEntries).toEqual([]);
  });

  it("uses the same rename entry shape for agent and terminal tabs", () => {
    const terminalTab: WorkspaceTabDescriptor = {
      key: "terminal_abc",
      tabId: "terminal_abc",
      kind: "terminal",
      target: { kind: "terminal", terminalId: "terminal-abc" },
    };
    const menuTestIDBase = "workspace-tab-context";
    const sharedInput = {
      menuTestIDBase,
      onCopyAgentId: vi.fn(),
      onCopyTerminalId: vi.fn(),
      onReloadAgent: vi.fn(),
      onRenameTab: vi.fn(),
    };

    const agentEntries = buildWorkspaceTabMenuEntries({ ...sharedInput, tab: createAgentTab() });
    const terminalEntries = buildWorkspaceTabMenuEntries({ ...sharedInput, tab: terminalTab });

    const agentRename = agentEntries.find(
      (entry) => entry.kind === "item" && entry.key === "rename",
    );
    const terminalRename = terminalEntries.find(
      (entry) => entry.kind === "item" && entry.key === "rename",
    );
    if (!agentRename || agentRename.kind !== "item") throw new Error("Agent rename missing");
    if (!terminalRename || terminalRename.kind !== "item")
      throw new Error("Terminal rename missing");

    expect({
      key: agentRename.key,
      label: agentRename.label,
      icon: agentRename.icon,
      testID: agentRename.testID,
    }).toEqual({
      key: terminalRename.key,
      label: terminalRename.label,
      icon: terminalRename.icon,
      testID: terminalRename.testID,
    });

    expect(agentEntries.at(-1)?.key).toBe("reload-agent");
    expect(terminalEntries.map((entry) => entry.key)).toEqual(["copy-terminal-id", "rename"]);
  });
});
