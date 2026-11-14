/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { setScreenLocked } from "@/utils/screen-lock";
import { useAgentAttentionClear } from "./use-agent-attention-clear";

// The real app-visibility and screen-lock modules: the desktop lock reaches this hook only
// through the screen-lock store, so the store is what these tests drive. Subscriptions are
// counted so a test can see the hook let go of the store.
const lockSubscriptions = vi.hoisted(() => ({ active: 0 }));
vi.mock("@/utils/screen-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/screen-lock")>();
  return {
    ...actual,
    subscribeToScreenLock: (listener: () => void) => {
      lockSubscriptions.active += 1;
      const stop = actual.subscribeToScreenLock(listener);
      return () => {
        lockSubscriptions.active -= 1;
        stop();
      };
    },
  };
});
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@/constants/platform", () => ({ isWeb: true, isNative: false }));

const clear = vi.fn().mockResolvedValue(undefined);
const client = { clearAgentAttention: clear } as unknown as DaemonClient;
const initial = {
  agentId: "agent-a",
  client,
  isConnected: true,
  requiresAttention: true,
  attentionReason: "finished" as "finished" | "permission" | "error" | null,
  attentionTimestamp: null as Date | number | null,
  isScreenFocused: true,
  isContentReady: true,
};

/** What Chromium sends a window around a lock or an unlock, in no fixed order with the app's own report. */
function dispatchWindowEvents(...types: ("visibilitychange" | "focus" | "blur")[]): void {
  act(() => {
    for (const type of types) {
      const target = type === "visibilitychange" ? document : window;
      target.dispatchEvent(new Event(type));
    }
  });
}

beforeEach(() => {
  clear.mockReset().mockResolvedValue(undefined);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  setScreenLocked(false);
  vi.restoreAllMocks();
});

describe("attention on a locked desktop session", () => {
  it("reads the displayed completion of a window opened on a locked session once it unlocks", async () => {
    setScreenLocked(true);
    renderHook(() => useAgentAttentionClear(initial));
    await act(async () => {});
    expect(clear).not.toHaveBeenCalled();

    // Chromium sends nothing on this unlock; the desktop app's report is the only signal.
    act(() => setScreenLocked(false));

    expect(clear).toHaveBeenCalledExactlyOnceWith("agent-a");
  });

  it("reads a completion that finished while locked when the unlock lands after the window's own events", async () => {
    const view = renderHook(useAgentAttentionClear, {
      initialProps: { ...initial, requiresAttention: false },
    });
    act(() => setScreenLocked(true));
    dispatchWindowEvents("blur", "visibilitychange");
    view.rerender(initial);
    await act(async () => {});
    expect(clear).not.toHaveBeenCalled();

    dispatchWindowEvents("visibilitychange", "focus");
    expect(clear).not.toHaveBeenCalled();
    act(() => setScreenLocked(false));

    expect(clear).toHaveBeenCalledExactlyOnceWith("agent-a");
  });

  it("clears focus-entry attention on the conversation in front of the user once unlocked", async () => {
    setScreenLocked(true);
    renderHook(() => useAgentAttentionClear({ ...initial, attentionReason: "error" }));
    await act(async () => {});
    expect(clear).not.toHaveBeenCalled();

    act(() => setScreenLocked(false));

    expect(clear).toHaveBeenCalledExactlyOnceWith("agent-a");
  });

  it("lets go of the lock store when unmounted", () => {
    const view = renderHook(() => useAgentAttentionClear(initial));
    expect(lockSubscriptions.active).toBe(1);

    view.unmount();

    expect(lockSubscriptions.active).toBe(0);
  });
});
