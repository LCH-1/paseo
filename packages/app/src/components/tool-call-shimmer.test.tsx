// @vitest-environment jsdom

import React from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebShimmerTrack } from "@/components/tool-call-shimmer";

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

function installTimerCounter(): void {
  timerWakeups = 0;
  const fakeSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((callback: (...args: unknown[]) => void, delay?: number) =>
    fakeSetTimeout(() => {
      timerWakeups += 1;
      callback();
    }, delay)) as typeof setTimeout);
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// What the removed keyframes drew: a linear sweep of background-position x from the track's
// start to its end once per duration.
function keyframePositionX(nowMs: number, track: WebShimmerTrack): number {
  const progress = (nowMs % track.durationMs) / track.durationMs;
  return track.startPx + (track.endPx - track.startPx) * progress;
}

function shownPositionsX(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='shimmer']")).map(
    (element) => Number.parseFloat(element.style.backgroundPosition),
  );
}

const TRACK: WebShimmerTrack = { startPx: -60, endPx: 240, durationMs: 1_500 };
const REMEASURED_TRACK: WebShimmerTrack = { startPx: -40, endPx: 400, durationMs: 2_000 };

// The shimmer hook and the ticker are module state; load fresh copies for each test.
async function loadShimmer() {
  const [{ useWebShimmerTextRef }, { RetainedPanelActivity }] = await Promise.all([
    import("@/components/tool-call-shimmer"),
    import("@/components/retained-panel"),
  ]);
  function Shimmer({ track }: { track: WebShimmerTrack }) {
    const ref = useWebShimmerTextRef(track);
    return <span data-testid="shimmer" ref={ref as React.Ref<HTMLSpanElement>} />;
  }
  function Shimmers({ count, track = TRACK }: { count: number; track?: WebShimmerTrack }) {
    return (
      <>
        {Array.from({ length: count }, (_, index) => (
          <Shimmer key={index} track={track} />
        ))}
      </>
    );
  }
  return { Shimmers, RetainedPanelActivity };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: 1_000_010 });
  installTimerCounter();
  setDocumentVisibility("visible");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("web tool-call shimmer", () => {
  it("follows the keyframe sweep in ticker steps from one timer", async () => {
    const { Shimmers } = await loadShimmer();
    const view = render(<Shimmers count={10} />);
    expect(shownPositionsX(view.container)).toEqual(
      Array.from({ length: 10 }, () => keyframePositionX(Date.now(), TRACK)),
    );

    await advance(65);
    timerWakeups = 0;
    // Every position shown is the keyframe position of the latest tick, at most one 75ms tick
    // behind the continuous animation.
    const stepPx = ((TRACK.endPx - TRACK.startPx) * 75) / TRACK.durationMs;
    for (let elapsed = 0; elapsed < 9_000; elapsed += 5) {
      await advance(5);
      const lastTickMs = Date.now() - (Date.now() % 75);
      for (const x of shownPositionsX(view.container)) {
        expect(x).toBeCloseTo(keyframePositionX(lastTickMs, TRACK), 6);
        const behindPx = keyframePositionX(Date.now(), TRACK) - x;
        expect(behindPx >= 0 ? behindPx : behindPx + TRACK.endPx - TRACK.startPx).toBeLessThan(
          stepPx,
        );
      }
    }

    // Ten running tool calls wake one 75ms timer: 120 times in nine seconds, where the CSS
    // animation repainted every vsync (1,485 frames at 165Hz).
    expect(timerWakeups).toBe(120);
    view.unmount();
  });

  it("covers the whole span from start to end each sweep", async () => {
    const { Shimmers } = await loadShimmer();
    vi.setSystemTime(3_000_000);
    const view = render(<Shimmers count={1} />);
    const seen: number[] = [];
    for (let elapsed = 0; elapsed < TRACK.durationMs; elapsed += 75) {
      seen.push(shownPositionsX(view.container)[0]!);
      await advance(75);
    }
    expect(seen[0]).toBe(TRACK.startPx);
    expect(Math.max(...seen)).toBeCloseTo(TRACK.endPx - stepOf(TRACK), 6);
    expect(new Set(seen).size).toBe(20);
    view.unmount();
  });

  it("stops while the window is hidden and shows the current position when it returns", async () => {
    const { Shimmers } = await loadShimmer();
    const view = render(<Shimmers count={2} />);
    await advance(200);

    act(() => setDocumentVisibility("hidden"));
    timerWakeups = 0;
    await advance(5_000);
    expect(timerWakeups).toBe(0);

    await advance(33);
    act(() => setDocumentVisibility("visible"));
    for (const x of shownPositionsX(view.container)) {
      expect(x).toBeCloseTo(keyframePositionX(Date.now(), TRACK), 6);
    }
    view.unmount();
  });

  it("does not tick for a tool call in a hidden retained panel", async () => {
    const { Shimmers, RetainedPanelActivity } = await loadShimmer();
    const view = render(
      <RetainedPanelActivity active={false}>
        <Shimmers count={3} />
      </RetainedPanelActivity>,
    );
    timerWakeups = 0;

    await advance(3_000);

    expect(timerWakeups).toBe(0);
    view.unmount();
  });

  it("moves to the remeasured track before the next tick", async () => {
    const { Shimmers } = await loadShimmer();
    const view = render(<Shimmers count={1} />);
    await advance(30);

    view.rerender(<Shimmers count={1} track={REMEASURED_TRACK} />);

    expect(shownPositionsX(view.container)[0]).toBeCloseTo(
      keyframePositionX(Date.now(), REMEASURED_TRACK),
      6,
    );
    view.unmount();
  });
});

function stepOf(track: WebShimmerTrack): number {
  return ((track.endPx - track.startPx) * 75) / track.durationMs;
}
