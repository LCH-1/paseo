// @vitest-environment jsdom

import React from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStatusRingStepRotation } from "@/components/status-ring/geometry";

let visibilityState: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibilityState,
});

function setDocumentVisibility(next: DocumentVisibilityState): void {
  visibilityState = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

let timerWakeups = 0;
const startedAnimations: { iterations: unknown }[] = [];

function installCounters(): void {
  timerWakeups = 0;
  startedAnimations.length = 0;
  const fakeSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((callback: (...args: unknown[]) => void, delay?: number) =>
    fakeSetTimeout(() => {
      timerWakeups += 1;
      callback();
    }, delay)) as typeof setTimeout);
  // jsdom has no Web Animations; record what a ring would have asked the compositor to run.
  HTMLElement.prototype.animate = function animate(
    _keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) {
    startedAnimations.push({
      iterations: typeof options === "object" ? options.iterations : undefined,
    });
    return { cancel() {}, startTime: null } as unknown as Animation;
  };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// The ring clock and the ticker are module state; load fresh copies for each test.
async function loadRing() {
  const [{ useStatusRingAnimationRef }, { RetainedPanelActivity }] = await Promise.all([
    import("@/components/status-ring/clock.web"),
    import("@/components/retained-panel"),
  ]);
  function Ring() {
    const ref = useStatusRingAnimationRef();
    return <div data-testid="ring" ref={ref as unknown as React.Ref<HTMLDivElement>} />;
  }
  function Rings({ count }: { count: number }) {
    return (
      <>
        {Array.from({ length: count }, (_, index) => (
          <Ring key={index} />
        ))}
      </>
    );
  }
  return { Rings, RetainedPanelActivity };
}

function rotations(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='ring']")).map(
    (element) => element.style.transform,
  );
}

function expectedRotation(): string {
  return `rotate(${getStatusRingStepRotation(Date.now())}deg)`;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_000_010 });
  installCounters();
  setDocumentVisibility("visible");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

describe("web status ring clock", () => {
  it("turns every ring in 30° steps from one timer instead of a per-frame animation", async () => {
    const { Rings } = await loadRing();
    const view = render(<Rings count={20} />);
    expect(startedAnimations).toEqual([]);
    expect(new Set(rotations(view.container))).toEqual(new Set([expectedRotation()]));

    await advance(65);
    timerWakeups = 0;
    const seen = new Set<string>();
    for (let elapsed = 0; elapsed < 9_000; elapsed += 5) {
      await advance(5);
      const shown = new Set(rotations(view.container));
      expect(shown).toEqual(new Set([expectedRotation()]));
      seen.add(expectedRotation());
    }

    // 12 steps per 900ms turn: 120 wakeups in nine seconds for all twenty rings together, where
    // an infinite animation draws every vsync (1,485 frames at 165Hz).
    expect(timerWakeups).toBe(120);
    expect(seen.size).toBe(12);
    view.unmount();
  });

  it("keeps the turn direction and period of the continuous rotation", () => {
    const turn: number[] = [];
    for (let nowMs = 0; nowMs < 900; nowMs += 75) turn.push(getStatusRingStepRotation(nowMs));
    expect(turn).toEqual([0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330]);
    expect(getStatusRingStepRotation(900)).toBe(0);
    expect(getStatusRingStepRotation(74)).toBe(0);
  });

  it("stops while the window is hidden and shows the current step when it returns", async () => {
    const { Rings } = await loadRing();
    const view = render(<Rings count={3} />);
    await advance(200);

    act(() => setDocumentVisibility("hidden"));
    timerWakeups = 0;
    await advance(5_000);
    expect(timerWakeups).toBe(0);

    await advance(40);
    act(() => setDocumentVisibility("visible"));
    expect(new Set(rotations(view.container))).toEqual(new Set([expectedRotation()]));
    await advance(1_800);
    expect(timerWakeups).toBe(24);
    view.unmount();
  });

  it("stops on a locked desktop session and resumes on focus after a missed unlock", async () => {
    const { Rings } = await loadRing();
    const [{ startDesktopScreenLockSync }, screenLock] = await Promise.all([
      import("@/desktop/electron/screen-lock"),
      import("@/utils/screen-lock"),
    ]);
    let mainProcessSaysLocked = true;
    const view = render(<Rings count={3} />);
    // The window opened on a session that was already locked; its page still reports visible.
    const stopSync = startDesktopScreenLockSync({
      listen: async () => () => {},
      query: async () => mainProcessSaysLocked,
      window,
      document,
      isLocked: screenLock.getIsScreenLocked,
      setLocked: screenLock.setScreenLocked,
    });
    await advance(0);
    expect(screenLock.getIsScreenLocked()).toBe(true);
    timerWakeups = 0;
    await advance(5_000);
    expect(timerWakeups).toBe(0);

    // The session is unlocked, but unlock-screen never reached this window.
    mainProcessSaysLocked = false;
    await advance(20);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await advance(0);
    expect(screenLock.getIsScreenLocked()).toBe(false);
    expect(new Set(rotations(view.container))).toEqual(new Set([expectedRotation()]));
    timerWakeups = 0;
    await advance(1_800);
    expect(timerWakeups).toBe(24);

    stopSync();
    view.unmount();
  });

  it("gives a ring mounted mid-turn the rotation the others show", async () => {
    const { Rings } = await loadRing();
    const view = render(<Rings count={1} />);
    await advance(410);

    view.rerender(<Rings count={4} />);

    expect(new Set(rotations(view.container))).toEqual(new Set([expectedRotation()]));
    view.unmount();
  });

  it("leaves rings in a hidden retained panel out until the panel is shown", async () => {
    const { Rings, RetainedPanelActivity } = await loadRing();
    const view = render(
      <RetainedPanelActivity active={false}>
        <Rings count={3} />
      </RetainedPanelActivity>,
    );
    timerWakeups = 0;
    await advance(3_000);
    expect(timerWakeups).toBe(0);

    view.rerender(
      <RetainedPanelActivity active>
        <Rings count={3} />
      </RetainedPanelActivity>,
    );
    expect(new Set(rotations(view.container))).toEqual(new Set([expectedRotation()]));
    view.unmount();
  });

  it("stops waking after the last ring unmounts", async () => {
    const { Rings } = await loadRing();
    const view = render(<Rings count={2} />);
    await advance(300);
    view.rerender(<Rings count={0} />);
    timerWakeups = 0;

    await advance(5_000);

    expect(timerWakeups).toBe(0);
    view.unmount();
  });
});
