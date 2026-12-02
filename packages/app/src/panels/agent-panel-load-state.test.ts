// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentScreenMissingState } from "@/hooks/use-agent-screen-state-machine";
import {
  clearHistorySyncErrorAfterSuccessfulSync,
  useMissingAgentLookup,
  resolveTimelineSyncErrorReason,
} from "./agent-panel-load-state";

type AgentDetail = NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>;

const host = vi.hoisted(() => {
  const snapshot = {
    client: null as unknown,
    connectionStatus: "online",
    connectionEpoch: 1,
  };
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (_serverId: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { snapshot, listeners, store };
});
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => host.store,
}));

beforeEach(() => {
  host.snapshot.client = null;
  host.snapshot.connectionEpoch = 1;
  host.snapshot.connectionStatus = "online";
});
afterEach(cleanup);

describe("useMissingAgentLookup", () => {
  it("leaves a transport failure retryable and performs only the requested retry", async () => {
    const client = {
      fetchAgent: vi
        .fn()
        .mockRejectedValueOnce(new Error("host route not found"))
        .mockResolvedValue(null),
    };
    host.snapshot.client = client;
    const input = {
      client,
      serverId: "nas",
      agentId: "agent-1",
      onFound: vi.fn(),
    };
    const panel = renderHook(() => useMissingAgentLookup(input));
    await waitFor(() =>
      expect(panel.result.current.state).toEqual({
        kind: "error",
        message: "host route not found",
      }),
    );
    panel.rerender();
    expect(client.fetchAgent).toHaveBeenCalledTimes(1);
    act(() => panel.result.current.retry());
    await waitFor(() => expect(panel.result.current.state.kind).toBe("not_found"));
    expect(client.fetchAgent).toHaveBeenCalledTimes(2);
    expect(input.onFound).not.toHaveBeenCalled();
  });

  it("discards a late response when a different client takes ownership of the same agent", async () => {
    let resolveOld!: (result: AgentDetail) => void;
    const oldClient = {
      fetchAgent: vi.fn(
        () =>
          new Promise<AgentDetail>((resolve) => {
            resolveOld = resolve;
          }),
      ),
    };
    const newClient = { fetchAgent: vi.fn().mockResolvedValue(null) };
    host.snapshot.client = oldClient;
    const onFound = vi.fn();
    const panel = renderHook(
      ({ client }: { client: Pick<DaemonClient, "fetchAgent"> }) =>
        useMissingAgentLookup({
          client,
          serverId: "nas",
          agentId: "agent-1",
          onFound,
        }),
      { initialProps: { client: oldClient } },
    );
    host.snapshot.client = newClient;
    panel.rerender({ client: newClient });
    await waitFor(() => expect(panel.result.current.state.kind).toBe("not_found"));
    await act(async () => resolveOld({} as AgentDetail));
    expect(onFound).not.toHaveBeenCalled();
    expect(panel.result.current.state.kind).toBe("not_found");
  });

  it("retries a failed lookup when the same client reconnects between renders", async () => {
    const client = {
      fetchAgent: vi.fn().mockRejectedValueOnce(new Error("disconnected")).mockResolvedValue(null),
    };
    host.snapshot.client = client;
    const input = {
      client,
      serverId: "nas",
      agentId: "agent-1",
      onFound: vi.fn(),
    };
    const panel = renderHook(() => useMissingAgentLookup(input));
    await waitFor(() => expect(panel.result.current.state.kind).toBe("error"));
    act(() => {
      for (const listener of host.listeners) listener();
    });
    expect(client.fetchAgent).toHaveBeenCalledTimes(1);
    act(() => {
      host.snapshot.connectionStatus = "offline";
      for (const listener of host.listeners) listener();
      host.snapshot.connectionEpoch++;
      host.snapshot.connectionStatus = "online";
      for (const listener of host.listeners) listener();
    });
    await waitFor(() => expect(panel.result.current.state.kind).toBe("not_found"));
    expect(client.fetchAgent).toHaveBeenCalledTimes(2);
  });

  it.each(["found", "absent", "failed"] as const)(
    "ignores a late %s response after reconnect, even before React observes the new epoch",
    async (outcome) => {
      const old = Promise.withResolvers<AgentDetail | null>();
      const next = Promise.withResolvers<AgentDetail | null>();
      const client = {
        fetchAgent: vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise),
      };
      host.snapshot.client = client;
      const onFound = vi.fn();
      const panel = renderHook(() =>
        useMissingAgentLookup({
          client,
          serverId: "nas",
          agentId: "agent-1",
          onFound,
        }),
      );
      host.snapshot.connectionEpoch++;
      await act(async () => {
        if (outcome === "failed") old.reject(new Error("old connection"));
        else old.resolve(outcome === "found" ? ({} as AgentDetail) : null);
      });
      expect(onFound).not.toHaveBeenCalled();
      expect(panel.result.current.state.kind).toBe("resolving");
      act(() => {
        for (const listener of host.listeners) listener();
      });
      expect(client.fetchAgent).toHaveBeenCalledTimes(2);
      const result = {} as AgentDetail;
      await act(async () => next.resolve(result));
      expect(onFound).toHaveBeenCalledExactlyOnceWith({
        serverId: "nas",
        result,
      });
      expect(panel.result.current.state.kind).toBe("idle");
    },
  );

  it("does not issue a metadata lookup when only history is missing and ignores an unmounted lookup", async () => {
    let resolve!: (result: AgentDetail) => void;
    const client = {
      fetchAgent: vi.fn(
        () =>
          new Promise<AgentDetail>((done) => {
            resolve = done;
          }),
      ),
    };
    const onFound = vi.fn();
    const panel = renderHook(
      ({ agentId }: { agentId?: string }) =>
        useMissingAgentLookup({ client, serverId: "nas", agentId, onFound }),
      { initialProps: {} },
    );
    expect(panel.result.current.state.kind).toBe("idle");
    expect(client.fetchAgent).not.toHaveBeenCalled();
    expect(host.listeners.size).toBe(0);
    host.snapshot.client = client;
    panel.rerender({ agentId: "agent-1" });
    expect(panel.result.current.state.kind).toBe("resolving");
    panel.unmount();
    await act(async () => resolve({} as AgentDetail));
    expect(onFound).not.toHaveBeenCalled();
  });
});

describe("clearHistorySyncErrorAfterSuccessfulSync", () => {
  it("clears a sync error after a later successful refresh", () => {
    expect(
      clearHistorySyncErrorAfterSuccessfulSync({
        kind: "error",
        message: "Failed to get logs: session is archived",
      }),
    ).toEqual({ kind: "idle" });
  });

  it("leaves non-error states alone", () => {
    const state: AgentScreenMissingState = { kind: "resolving" };

    expect(clearHistorySyncErrorAfterSuccessfulSync(state)).toBe(state);
  });
});

describe("resolveTimelineSyncErrorReason", () => {
  it("shows the refusal a plugin wrote for the user without the daemon's hook wrapper", () => {
    expect(
      resolveTimelineSyncErrorReason({
        missingAgentState: { kind: "idle" },
        timelineError:
          "Plugin aster before agent.session_open failed: Aster: 모든 Claude 계정의 사용 한도가 소진되었습니다. 가장 빠른 초기화는 오후 03:00입니다.",
      }),
    ).toBe(
      "Aster: 모든 Claude 계정의 사용 한도가 소진되었습니다. 가장 빠른 초기화는 오후 03:00입니다.",
    );
  });

  it("shows any other daemon failure as it was reported", () => {
    expect(
      resolveTimelineSyncErrorReason({
        missingAgentState: { kind: "idle" },
        timelineError: "Agent agent-1 already has an active writer",
      }),
    ).toBe("Agent agent-1 already has an active writer");
  });

  it("prefers the agent lookup failure that put the panel in its error state", () => {
    expect(
      resolveTimelineSyncErrorReason({
        missingAgentState: {
          kind: "error",
          message: "Timeout waiting for message (15000ms)",
        },
        timelineError: null,
      }),
    ).toBe("Timeout waiting for message (15000ms)");
  });

  it("has no reason when nothing was reported", () => {
    expect(
      resolveTimelineSyncErrorReason({
        missingAgentState: { kind: "idle" },
        timelineError: null,
      }),
    ).toBeNull();
    expect(
      resolveTimelineSyncErrorReason({
        missingAgentState: { kind: "idle" },
        timelineError: "  ",
      }),
    ).toBeNull();
  });
});
