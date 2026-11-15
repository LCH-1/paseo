/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { setScreenLocked } from "@/utils/screen-lock";
import type { HeartbeatPayload } from "./client-activity-tracker";
import { useClientActivity } from "./use-client-activity";

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@/constants/platform", () => ({
  isWeb: true,
  isNative: false,
  getIsElectron: () => false,
}));

function createClient() {
  const heartbeats: HeartbeatPayload[] = [];
  const client = {
    isConnected: true,
    sendHeartbeat: (payload: HeartbeatPayload) => heartbeats.push(payload),
    subscribeConnectionStatus: (listener: (state: { status: string }) => void) => {
      listener({ status: "connected" });
      return () => {};
    },
  };
  return { client: client as unknown as DaemonClient, heartbeats };
}

afterEach(() => {
  cleanup();
  setScreenLocked(false);
});

describe("useClientActivity on a locked desktop", () => {
  it("reports a window that starts on a locked desktop as not visible", () => {
    setScreenLocked(true);
    const { client, heartbeats } = createClient();

    renderHook(() =>
      useClientActivity({ client, focusedAgentId: "agent-a", focusedTerminalId: null }),
    );

    expect(heartbeats.length).toBeGreaterThan(0);
    expect(heartbeats.every((payload) => payload.appVisible === false)).toBe(true);
  });

  it("tells the daemon at once when the desktop locks and unlocks", () => {
    const { client, heartbeats } = createClient();
    renderHook(() =>
      useClientActivity({ client, focusedAgentId: "agent-a", focusedTerminalId: null }),
    );
    expect(heartbeats.at(-1)?.appVisible).toBe(true);

    const beforeLock = heartbeats.length;
    act(() => setScreenLocked(true));
    expect(heartbeats.length).toBe(beforeLock + 1);
    expect(heartbeats.at(-1)?.appVisible).toBe(false);

    const beforeUnlock = heartbeats.length;
    act(() => setScreenLocked(false));
    expect(heartbeats.length).toBe(beforeUnlock + 1);
    expect(heartbeats.at(-1)?.appVisible).toBe(true);
  });

  it("keeps a locked window hidden when the page itself reports it visible", () => {
    const { client, heartbeats } = createClient();
    renderHook(() =>
      useClientActivity({ client, focusedAgentId: "agent-a", focusedTerminalId: null }),
    );
    act(() => setScreenLocked(true));

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(heartbeats.at(-1)?.appVisible).toBe(false);
  });

  it("stops listening to the lock when the hook unmounts", () => {
    const { client, heartbeats } = createClient();
    const { unmount } = renderHook(() =>
      useClientActivity({ client, focusedAgentId: "agent-a", focusedTerminalId: null }),
    );
    unmount();
    const afterUnmount = heartbeats.length;

    act(() => setScreenLocked(true));

    expect(heartbeats.length).toBe(afterUnmount);
  });
});
