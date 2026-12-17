/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopProjectWindowScope } from "@/desktop/host";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import type { UseProjectsResult } from "@/hooks/use-projects";
import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { SidebarActivityPanel } from "./panel";

const state = vi.hoisted(() => ({
  agents: [] as AggregatedAgent[],
  hosts: [
    { serverId: "host", label: "Company" },
    { serverId: "gaming", label: "Gaming" },
  ],
  statuses: new Map<string, HostRuntimeConnectionStatus>(),
  projects: [] as UseProjectsResult["projects"],
  hostErrors: [] as UseProjectsResult["hostErrors"],
  native: true,
  scope: null as DesktopProjectWindowScope | null,
  sessions: {} as Record<string, { workspaces: Map<string, { id: string; projectId: string }> }>,
  getClient: vi.fn(),
  clearAgentAttention: vi.fn(),
  openProject: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  toastError: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("@/desktop/host", () => ({
  getDesktopHost: () =>
    state.native
      ? { window: { openProject: state.openProject }, projectWindow: state.scope }
      : null,
}));
vi.mock("@/stores/session-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/session-store")>();
  return {
    ...actual,
    useSessionStore: Object.assign(
      (select: (store: { sessions: typeof state.sessions }) => unknown) =>
        select({ sessions: state.sessions }),
      actual.useSessionStore,
    ),
  };
});
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: state.toastError }) }));
vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({
    projects: state.projects,
    hostErrors: state.hostErrors,
    isLoading: false,
    refetch: state.refetch,
  }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/hooks/use-aggregated-agents", () => ({
  useAggregatedAgents: () => ({ agents: state.agents, isInitialLoad: false }),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => state.hosts,
  useHostRuntimeConnectionStatuses: () => state.statuses,
  getHostRuntimeStore: () => ({ getClient: state.getClient }),
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("@/plugins/agent-tab-titles/use-title", () => ({ useAgentTabTitle: () => "Conversation" }));
vi.mock("@/screens/session-history/use-history-conversations", () => ({
  useHistoryConversations: (agents: AggregatedAgent[]) => ({
    rows: agents.map((agent) => ({
      agent,
      isLoading: false,
      isError: false,
      summary: { lastRequestAt: null, lastResponseAt: null, preview: "", previewAt: null },
    })),
  }),
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  state.native = true;
  state.scope = null;
  state.agents = [];
  state.statuses = new Map(state.hosts.map((host) => [host.serverId, "online"]));
  state.sessions = {};
  state.getClient.mockReturnValue({ clearAgentAttention: state.clearAgentAttention });
  state.projects = [];
  state.hostErrors = [];
  state.openProject.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  useSidebarViewStore.setState({ hostFilters: [] });
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { view: "running", familyRunning: false },
  { view: "running", familyRunning: true },
  { view: "unreviewed", familyRunning: false },
])(
  "keeps a clicked $view row through the second click (family running: $familyRunning)",
  ({ view, familyRunning }) => {
    vi.useFakeTimers();
    const working = view === "running";
    state.agents = [
      {
        id: "agent",
        serverId: "host",
        serverLabel: "Host",
        workspaceId: "workspace",
        title: "Agent",
        cwd: "/repo",
        provider: familyRunning ? "claude" : "codex",
        status: "idle",
        familyRunning,
        turn:
          working && !familyRunning
            ? { phase: "open", turnId: "turn", startedAt: null, cancellationRequestId: null }
            : { phase: "idle", cancellationRequestId: null },
        requiresAttention: !working || familyRunning,
        attentionReason: !working || familyRunning ? "finished" : null,
        attentionTimestamp: null,
        pendingPermissionCount: 0,
        archivedAt: null,
        createdAt: new Date(),
        lastActivityAt: new Date(),
        labels: {},
      },
    ];
    const element = () => (
      <SidebarActivityPanel active>
        <span>Workspaces</span>
      </SidebarActivityPanel>
    );
    const screen = render(element());
    fireEvent.click(screen.getByRole("tab", { name: `sidebar.activity.${view} 1` }));
    const row = screen.getByTestId("sidebar-activity-session-host-agent");
    expect(screen.getByRole("img", { name: familyRunning ? "Claude" : "Codex" })).toBeTruthy();
    expect(screen.getByTestId("sidebar-activity-completed-at").textContent).toContain(
      working ? "inProgress" : "completedAt",
    );
    fireEvent.click(row);
    state.agents = [];
    screen.rerender(element());
    expect(screen.getByTestId("sidebar-activity-session-host-agent")).toBe(row);
    act(() => vi.advanceTimersByTime(200));
    fireEvent.click(row);
    expect(navigateToAgent).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(601));
    expect(screen.queryByTestId("sidebar-activity-session-host-agent")).toBeNull();
  },
);

it("hides disconnected hosts from running and unreviewed until they reconnect", async () => {
  vi.useFakeTimers();
  const open: AggregatedAgent = {
    id: "shared-id",
    serverId: "host",
    serverLabel: "Company",
    title: "Working session",
    cwd: "/repo",
    provider: "codex",
    status: "idle",
    workspaceId: "workspace",
    turn: { phase: "open", turnId: "turn", startedAt: null, cancellationRequestId: null },
    pendingPermissionCount: 0,
    createdAt: new Date(0),
    lastActivityAt: new Date(0),
    labels: {},
  };
  const gaming = { ...open, serverId: "gaming", serverLabel: "Gaming" };
  const family: AggregatedAgent = {
    ...gaming,
    id: "family",
    familyRunning: true,
    turn: { phase: "idle", cancellationRequestId: null },
  };
  const unread: AggregatedAgent = {
    ...family,
    id: "finished",
    familyRunning: false,
    requiresAttention: true,
    attentionReason: "finished",
  };
  const companyUnread = {
    ...unread,
    id: "company-finished",
    serverId: "host",
    serverLabel: "Company",
  };
  state.agents = [open, gaming, family, unread, companyUnread];

  const panel = () => (
    <SidebarActivityPanel active>
      <span>Workspaces</span>
    </SidebarActivityPanel>
  );
  const screen = render(panel());
  fireEvent.click(screen.getByRole("tab", { name: "sidebar.activity.running 3" }));
  fireEvent.click(screen.getByTestId("sidebar-activity-session-gaming-shared-id"));

  state.statuses = new Map(state.statuses).set("gaming", "offline");
  screen.rerender(panel());
  expect(screen.getByRole("tab", { name: "sidebar.activity.running 1" })).toBeTruthy();
  expect(screen.getByTestId("sidebar-activity-session-host-shared-id")).toBeTruthy();
  expect(screen.queryByTestId("sidebar-activity-session-gaming-shared-id")).toBeNull();
  expect(screen.queryByTestId("sidebar-activity-session-gaming-family")).toBeNull();

  state.statuses = new Map(state.statuses).set("gaming", "online");
  screen.rerender(panel());
  fireEvent.click(screen.getByRole("tab", { name: "sidebar.activity.unreviewed 2" }));
  fireEvent.click(screen.getByTestId("sidebar-activity-session-gaming-finished"));
  state.statuses = new Map(state.statuses).set("gaming", "offline");
  screen.rerender(panel());
  expect(screen.getByRole("tab", { name: "sidebar.activity.unreviewed 1" })).toBeTruthy();
  expect(screen.queryByTestId("sidebar-activity-session-gaming-finished")).toBeNull();
  expect(screen.getByTestId("sidebar-activity-session-host-company-finished")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByTestId("sidebar-activity-mark-all-read")));
  expect(state.clearAgentAttention.mock.calls).toEqual([["company-finished"]]);

  act(() => {
    useSidebarViewStore.setState({ hostFilters: ["gaming"] });
  });
  expect(screen.getByRole("tab", { name: "sidebar.activity.running 0" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "sidebar.activity.unreviewed 0" })).toBeTruthy();
  expect(screen.queryByTestId("sidebar-activity-session-host-company-finished")).toBeNull();
  expect(screen.getByTestId("sidebar-activity-mark-all-read").hasAttribute("disabled")).toBe(true);

  state.statuses = new Map(state.statuses).set("gaming", "connecting");
  screen.rerender(panel());
  expect(screen.getByRole("tab", { name: "sidebar.activity.running 0" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "sidebar.activity.unreviewed 0" })).toBeTruthy();
  state.statuses = new Map(state.statuses).set("gaming", "online");
  screen.rerender(panel());
  expect(screen.getByRole("tab", { name: "sidebar.activity.unreviewed 1" })).toBeTruthy();
  expect(screen.getByTestId("sidebar-activity-session-gaming-finished")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "sidebar.activity.running 2" }));
  expect(screen.getByTestId("sidebar-activity-session-gaming-shared-id")).toBeTruthy();
  expect(screen.getByTestId("sidebar-activity-session-gaming-family")).toBeTruthy();
});

it.each([true, false])(
  "scopes activity and mark-all-read to the project window (%s)",
  async (scoped) => {
    state.scope = scoped
      ? {
          windowId: "project-window",
          serverId: "host",
          projectId: "repo",
          projectName: "Repo",
          directory: "/repo",
        }
      : null;
    const workspaces = new Map([
      ["repo-workspace", { id: "repo-workspace", projectId: "repo" }],
      ["worktree-key", { id: "repo-worktree", projectId: "repo" }],
      ["other-workspace", { id: "other-workspace", projectId: "other" }],
    ]);
    state.sessions = { host: { workspaces }, gaming: { workspaces } };
    const locations = [
      ["host", "repo-workspace"],
      ["host", "repo-worktree"],
      ["host", "other-workspace"],
      ["gaming", "repo-workspace"],
      ["host", "unknown-workspace"],
    ] as const;
    state.agents = locations.flatMap(([serverId, workspaceId], index) =>
      [true, false].map(
        (running): AggregatedAgent => ({
          id: `${running ? "running" : "unread"}-${index}`,
          serverId,
          serverLabel: serverId,
          workspaceId,
          title: "Conversation",
          cwd: "/repo",
          provider: "codex",
          status: "idle",
          turn: running
            ? { phase: "open", turnId: "turn", startedAt: null, cancellationRequestId: null }
            : { phase: "idle", cancellationRequestId: null },
          requiresAttention: !running,
          attentionReason: running ? null : "finished",
          attentionTimestamp: null,
          pendingPermissionCount: 0,
          archivedAt: null,
          createdAt: new Date(0),
          lastActivityAt: new Date(0),
          labels: {},
        }),
      ),
    );
    const screen = render(
      <SidebarActivityPanel active>
        <span>Workspaces</span>
      </SidebarActivityPanel>,
    );
    const count = scoped ? 2 : locations.length;
    fireEvent.click(screen.getByRole("tab", { name: `sidebar.activity.running ${count}` }));
    expect(screen.getAllByTestId(/^sidebar-activity-session-/)).toHaveLength(count);
    expect(screen.getByTestId("sidebar-activity-session-host-running-0")).toBeTruthy();
    expect(screen.getByTestId("sidebar-activity-session-host-running-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: `sidebar.activity.unreviewed ${count}` }));
    expect(screen.getAllByTestId(/^sidebar-activity-session-/)).toHaveLength(count);
    await act(async () => fireEvent.click(screen.getByTestId("sidebar-activity-mark-all-read")));
    expect(state.clearAgentAttention.mock.calls).toEqual(
      locations.slice(0, count).map((_, index) => [`unread-${index}`]),
    );
    if (scoped) expect(state.getClient.mock.calls).toEqual([["host"], ["host"]]);
  },
);

function projectCatalog(): UseProjectsResult["projects"] {
  const hosts = ["host", "gaming"].map((serverId) => ({
    serverId,
    projectId: `${serverId}-project`,
    projectName: "repo",
    projectCustomName: null,
    serverName: serverId,
    isOnline: true,
    repoRoot: `/${serverId}/repo`,
    workspaceCount: 0,
    workspaces: [],
  }));
  return [
    {
      viewKey: "shared",
      projectName: "repo",
      hosts,
      totalWorkspaceCount: 0,
      hostCount: 2,
      onlineHostCount: 2,
    },
  ];
}

it("groups projects by host and opens the selected host's own project", async () => {
  state.projects = projectCatalog();
  const screen = render(
    <SidebarActivityPanel active>
      <span>Workspaces</span>
    </SidebarActivityPanel>,
  );
  const projectAction = screen.getByRole("button", { name: "settings.projects" });
  expect(
    within(screen.getByTestId("sidebar-activity-tabs")).queryByRole("tab", {
      name: "settings.projects",
    }),
  ).toBeNull();
  fireEvent.click(projectAction);
  const list = within(screen.getByTestId("sidebar-project-list"));
  expect(list.getByRole("heading", { name: "Company" })).toBeTruthy();
  expect(list.getByRole("heading", { name: "Gaming" })).toBeTruthy();
  await act(async () => fireEvent.click(list.getByTestId("sidebar-project-gaming:gaming-project")));
  expect(state.openProject).toHaveBeenCalledExactlyOnceWith({
    serverId: "gaming",
    projectId: "gaming-project",
    projectName: "repo",
    directory: "/gaming/repo",
  });
});

it("blocks duplicate opens and allows retry after a rejected native open", async () => {
  state.projects = projectCatalog();
  let rejectOpen: (error: Error) => void = () => undefined;
  state.openProject.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectOpen = reject;
    }),
  );
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const screen = render(
      <SidebarActivityPanel active>
        <span>Workspaces</span>
      </SidebarActivityPanel>,
    );
    fireEvent.click(screen.getByRole("button", { name: "settings.projects" }));
    const row = screen.getByTestId("sidebar-project-host:host-project");
    fireEvent.click(row);
    fireEvent.click(row);
    expect(state.openProject).toHaveBeenCalledTimes(1);
    await act(async () => rejectOpen(new Error("IPC unavailable")));
    expect(state.toastError).toHaveBeenCalledWith("sidebar.project.actions.openNewWindowFailed");
    await act(async () => fireEvent.click(row));
    expect(state.openProject).toHaveBeenCalledTimes(2);
  } finally {
    warning.mockRestore();
  }
});

it("keeps available projects visible when another host fails and offers retry", () => {
  state.projects = projectCatalog();
  state.hostErrors = [{ serverId: "other", serverName: "Other", message: "Unavailable" }];
  const screen = render(
    <SidebarActivityPanel active>
      <span>Workspaces</span>
    </SidebarActivityPanel>,
  );
  fireEvent.click(screen.getByRole("button", { name: "settings.projects" }));
  expect(screen.getByRole("alert").textContent).toBe("settings.projectList.hostLoadFailed");
  expect(screen.getByTestId("sidebar-project-host:host-project")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "common.actions.retry" }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
});

it("hides the native project window action when no desktop bridge is available", () => {
  state.native = false;
  const screen = render(
    <SidebarActivityPanel active>
      <span>Workspaces</span>
    </SidebarActivityPanel>,
  );
  expect(screen.queryByRole("button", { name: "settings.projects" })).toBeNull();
});
