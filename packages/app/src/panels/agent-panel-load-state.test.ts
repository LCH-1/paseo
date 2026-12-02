// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentScreenMissingState } from "@/hooks/use-agent-screen-state-machine";
import {
  clearHistorySyncErrorAfterSuccessfulSync,
  useMissingAgentLookup,
  resolveTimelineSyncErrorReason,
} from "./agent-panel-load-state";

type AgentDetail = NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>;

afterEach(cleanup);

describe("useMissingAgentLookup", () => {
  it("leaves a transport failure retryable and performs only the requested retry", async () => {
    const client = {
      fetchAgent: vi
        .fn()
        .mockRejectedValueOnce(new Error("host route not found"))
        .mockResolvedValue(null),
    };
    const input = { client, serverId: "nas", agentId: "agent-1", onFound: vi.fn() };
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
    const onFound = vi.fn();
    const panel = renderHook(
      ({ client }: { client: Pick<DaemonClient, "fetchAgent"> }) =>
        useMissingAgentLookup({ client, serverId: "nas", agentId: "agent-1", onFound }),
      { initialProps: { client: oldClient } },
    );
    panel.rerender({ client: newClient });
    await waitFor(() => expect(panel.result.current.state.kind).toBe("not_found"));
    await act(async () => resolveOld({} as AgentDetail));
    expect(onFound).not.toHaveBeenCalled();
    expect(panel.result.current.state.kind).toBe("not_found");
  });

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
        missingAgentState: { kind: "error", message: "Timeout waiting for message (15000ms)" },
        timelineError: null,
      }),
    ).toBe("Timeout waiting for message (15000ms)");
  });

  it("has no reason when nothing was reported", () => {
    expect(
      resolveTimelineSyncErrorReason({ missingAgentState: { kind: "idle" }, timelineError: null }),
    ).toBeNull();
    expect(
      resolveTimelineSyncErrorReason({ missingAgentState: { kind: "idle" }, timelineError: "  " }),
    ).toBeNull();
  });
});
