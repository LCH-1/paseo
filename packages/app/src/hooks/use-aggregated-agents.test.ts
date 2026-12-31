/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAggregatedAgents } from "./use-aggregated-agents";

const directory = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const hosts = [{ serverId: "host", label: "Office" }];
  let version = 0;
  let status = "ready";
  const runtime = {
    getVersion: () => version,
    subscribeAll(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => ({ agentDirectoryStatus: status }),
    acquireDirectoryDemand: () => () => {},
  };
  const row = {
    id: "session",
    title: "First",
    turn: { phase: "idle" },
    lastActivityAt: new Date(1),
    pendingPermissions: [],
  };
  const sessions = { host: { agents: new Map([[row.id, row]]) } };
  return {
    hosts,
    sessions,
    runtime,
    listeners,
    notify(next: string) {
      version++;
      status = next;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => directory.hosts,
  getHostRuntimeStore: () => directory.runtime,
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: typeof directory) => unknown) => select(directory),
}));
vi.mock("@/subagents/provider-store", () => ({ useProviderSubagentStore: () => null }));

afterEach(cleanup);

it("stays unsubscribed when closed and refreshes loading state on reopen", () => {
  const { result, rerender } = renderHook((demand: boolean) => useAggregatedAgents({ demand }), {
    initialProps: false,
  });
  expect(directory.listeners.size).toBe(0);
  expect(result.current.agents).toHaveLength(0);
  act(() => directory.notify("initial_loading"));
  expect(result.current.isLoading).toBe(false);
  rerender(true);
  expect(directory.listeners.size).toBe(1);
  expect(result.current.isLoading).toBe(true);
  act(() => directory.notify("ready"));
  expect(result.current.isLoading).toBe(false);
  rerender(false);
  expect(directory.listeners.size).toBe(0);
});

it("does not walk or sort the agent directory on host-only updates", () => {
  const host = directory.sessions.host;
  const visits = vi.spyOn(host.agents, "values");
  const { result, rerender } = renderHook(() => useAggregatedAgents());
  const rows = result.current.agents;
  expect(rows[0].title).toBe("First");
  visits.mockClear();
  act(() => directory.notify("ready"));
  act(() => directory.notify("revalidating"));
  expect(result.current.isRevalidating).toBe(true);
  expect(result.current.agents).toBe(rows);
  act(() => directory.notify("ready"));
  expect(result.current.isLoading).toBe(false);
  expect(visits).not.toHaveBeenCalled();

  const row = host.agents.get("session")!;
  host.agents = new Map([[row.id, { ...row, title: "Updated" }]]);
  rerender();
  expect(result.current.agents[0].title).toBe("Updated");
  host.agents = new Map();
  act(() => directory.notify("initial_loading"));
  expect(result.current.isInitialLoad).toBe(true);
  expect(result.current.agents).toHaveLength(0);
});
