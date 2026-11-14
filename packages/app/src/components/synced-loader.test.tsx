// @vitest-environment jsdom

import React from "react";
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getSyncedLoaderStep } from "@/components/synced-loader-state";

// synced-loader.tsx relies on the automatic JSX runtime that Vitest does not configure.
(globalThis as { React?: typeof React }).React = React;

// A 165Hz display, as on the desktop that measured the running loader at one frame per vsync.
const FRAME_MS = 1000 / 165;

let visibilityState: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => visibilityState,
});

function setDocumentVisibility(next: DocumentVisibilityState): void {
  visibilityState = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

let counts = { frames: 0, timers: 0 };

// Counts every display frame and timer callback the page runs, on a 165Hz frame clock.
function installCountingScheduler(): void {
  counts = { frames: 0, timers: 0 };
  const fakeSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    fakeSetTimeout(() => {
      counts.frames += 1;
      callback(performance.now());
    }, FRAME_MS),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
  vi.stubGlobal("setTimeout", ((callback: (...args: unknown[]) => void, delay?: number) =>
    fakeSetTimeout(() => {
      counts.timers += 1;
      callback();
    }, delay)) as typeof setTimeout);
}

function resetCounts(): void {
  counts = { frames: 0, timers: 0 };
}

function collapseRepeats(values: number[]): number[] {
  return values.filter((value, index) => index === 0 || values[index - 1] !== value);
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// The loader clock is module state; each test loads a fresh copy so a clock left running by
// one test's fake timers cannot leak into the next.
async function loadLoader() {
  const [loader, retainedPanel] = await Promise.all([
    import("@/components/synced-loader"),
    import("@/components/retained-panel"),
  ]);
  // Loading worklets under Vitest swaps in its own zero-delay frame polyfill; put the 165Hz
  // display back afterwards.
  installCountingScheduler();
  return {
    SyncedLoader: loader.SyncedLoader,
    useSyncedLoaderStep: loader.useSyncedLoaderStep,
    RetainedPanelActivity: retainedPanel.RetainedPanelActivity,
  };
}

// The first load of the loader compiles Reanimated and worklets, which took 3-5s and once ran past
// the 5s test timeout under parallel load. Compile them once here, outside any test's timeout;
// the fresh copies each test loads reuse the compiled modules.
beforeAll(async () => {
  await import("@/components/synced-loader");
}, 60_000);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_000_000 });
  setDocumentVisibility("visible");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SyncedLoader clock", () => {
  it("wakes once per step instead of once per display frame", async () => {
    const { SyncedLoader } = await loadLoader();
    const view = render(<SyncedLoader color="#fff" />);
    await advance(100);
    resetCounts();

    await advance(10_000);

    // Six steps every 950ms is 63 step starts in ten seconds; a 165Hz frame loop wakes 1,650
    // times for them.
    expect(counts.frames).toBe(0);
    expect(counts.timers).toBeGreaterThanOrEqual(63);
    expect(counts.timers).toBeLessThanOrEqual(64);
    view.unmount();
  });

  it("publishes the same steps as the frame loop, on their boundary rather than a frame late", async () => {
    const { useSyncedLoaderStep } = await loadLoader();
    const { result, unmount } = renderHook(() => useSyncedLoaderStep(true, false));
    await advance(0);
    expect(result.current.value).toBe(getSyncedLoaderStep(Date.now()));

    // Sample every millisecond across two cycles. The dots go through the same states in the
    // same order as with the frame loop, and each change lands on the millisecond its
    // wall-clock boundary passes, where the frame loop showed it up to one frame later.
    const published: number[] = [];
    const expected: number[] = [];
    for (let elapsed = 0; elapsed < 1_900; elapsed += 1) {
      await advance(1);
      published.push(result.current.value);
      expected.push(getSyncedLoaderStep(Date.now()));
    }
    expect(collapseRepeats(published)).toEqual(collapseRepeats(expected));
    expect(published).toEqual(expected);
    unmount();
  });

  it("shows the current step at once when a paused loader resumes", async () => {
    const { useSyncedLoaderStep } = await loadLoader();
    const { result, rerender, unmount } = renderHook(
      ({ active }: { active: boolean }) => useSyncedLoaderStep(active, false),
      { initialProps: { active: true } },
    );
    await advance(200);

    rerender({ active: false });
    await advance(300);
    resetCounts();
    await advance(5_000);
    expect(counts.frames + counts.timers).toBe(0);

    await advance(53);
    rerender({ active: true });
    await advance(0);
    expect(result.current.value).toBe(getSyncedLoaderStep(Date.now()));
    unmount();
  });

  it("stops waking while the window is hidden and resumes when it is shown", async () => {
    const { SyncedLoader } = await loadLoader();
    const view = render(<SyncedLoader color="#fff" />);
    await advance(500);

    act(() => setDocumentVisibility("hidden"));
    await advance(300);
    resetCounts();
    await advance(5_000);
    expect(counts.frames + counts.timers).toBe(0);

    act(() => setDocumentVisibility("visible"));
    await advance(10);
    resetCounts();
    await advance(1_900);
    expect(counts.timers).toBeGreaterThanOrEqual(12);
    view.unmount();
  });

  it("stops waking on a locked desktop session and resumes on unlock", async () => {
    const { SyncedLoader } = await loadLoader();
    const { setScreenLocked } = await import("@/utils/screen-lock");
    const view = render(<SyncedLoader color="#fff" />);
    await advance(500);

    // Chromium still calls the page visible; only the desktop app knows the session is locked.
    act(() => setScreenLocked(true));
    await advance(300);
    resetCounts();
    await advance(5_000);
    expect(counts.frames + counts.timers).toBe(0);

    act(() => setScreenLocked(false));
    await advance(10);
    resetCounts();
    await advance(1_900);
    expect(counts.timers).toBeGreaterThanOrEqual(12);
    view.unmount();
  });

  it("stops waking inside an inactive retained panel", async () => {
    const { SyncedLoader, RetainedPanelActivity } = await loadLoader();
    const view = render(
      <RetainedPanelActivity active={false}>
        <SyncedLoader color="#fff" />
      </RetainedPanelActivity>,
    );
    await advance(100);
    resetCounts();
    await advance(3_000);
    expect(counts.frames + counts.timers).toBe(0);
    view.unmount();
  });

  it("keeps one clock for many loaders and stops it after the last unmounts", async () => {
    const { SyncedLoader } = await loadLoader();
    const first = render(<SyncedLoader color="#fff" />);
    const second = render(<SyncedLoader color="#fff" />);
    await advance(100);
    resetCounts();
    await advance(1_900);
    expect(counts.timers).toBeLessThanOrEqual(13);

    first.unmount();
    await advance(300);
    expect(counts.timers).toBeGreaterThan(0);
    second.unmount();
    await advance(300);
    resetCounts();
    await advance(3_000);
    expect(counts.frames + counts.timers).toBe(0);
  });
});
