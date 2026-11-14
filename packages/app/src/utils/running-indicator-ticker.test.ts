import { describe, expect, it } from "vitest";
import {
  RUNNING_INDICATOR_TICK_MS,
  createRunningIndicatorTicker,
  type RunningIndicatorTickerDeps,
} from "./running-indicator-ticker";

interface Timer {
  id: number;
  at: number;
  callback: () => void;
}

function createHarness(input: { nowMs?: number; visible?: boolean } = {}) {
  let nowMs = input.nowMs ?? 1_000_000;
  let visible = input.visible ?? true;
  let nextId = 1;
  let timers: Timer[] = [];
  const visibilityListeners = new Set<() => void>();
  let wakeups = 0;

  const deps: RunningIndicatorTickerDeps = {
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const timer = { id: nextId++, at: nowMs + delayMs, callback };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (handle) => {
      timers = timers.filter((timer) => timer.id !== handle);
    },
    isVisible: () => visible,
    subscribeToVisibility: (listener) => {
      visibilityListeners.add(listener);
      return () => visibilityListeners.delete(listener);
    },
  };

  return {
    ticker: createRunningIndicatorTicker(deps),
    get pendingTimers() {
      return timers.length;
    },
    get visibilityListeners() {
      return visibilityListeners.size;
    },
    get wakeups() {
      return wakeups;
    },
    now: () => nowMs,
    advance(ms: number) {
      const end = nowMs + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        nowMs = next.at;
        wakeups += 1;
        next.callback();
      }
      nowMs = end;
    },
    setVisible(next: boolean) {
      visible = next;
      for (const listener of Array.from(visibilityListeners)) listener();
    },
  };
}

// A distinct listener per indicator, as each ring or shimmer subscribes its own.
function createIndicator(): (nowMs: number) => void {
  return () => {};
}

describe("running indicator ticker", () => {
  it("calls at once and then on every wall-clock multiple of the tick", () => {
    const harness = createHarness({ nowMs: 1_000_010 });
    const calls: number[] = [];
    harness.ticker.subscribe((nowMs) => calls.push(nowMs));

    harness.advance(300);

    expect(calls).toEqual([1_000_010, 1_000_050, 1_000_125, 1_000_200, 1_000_275]);
    expect(calls.slice(1).every((nowMs) => nowMs % RUNNING_INDICATOR_TICK_MS === 0)).toBe(true);
  });

  it("wakes about 13 times a second however many indicators listen", () => {
    const harness = createHarness();
    const unsubscribes = Array.from({ length: 25 }, () =>
      harness.ticker.subscribe(createIndicator()),
    );

    harness.advance(9_000);

    expect(harness.wakeups).toBe(9_000 / RUNNING_INDICATOR_TICK_MS);
    expect(harness.pendingTimers).toBe(1);
    for (const unsubscribe of unsubscribes) unsubscribe();
  });

  it("stops while the app is hidden and catches up once it is shown again", () => {
    const harness = createHarness();
    const calls: number[] = [];
    harness.ticker.subscribe((nowMs) => calls.push(nowMs));
    harness.advance(150);

    harness.setVisible(false);
    expect(harness.pendingTimers).toBe(0);
    const callsWhileVisible = calls.length;
    const wakeupsWhileVisible = harness.wakeups;
    harness.advance(60_000);
    expect(calls).toHaveLength(callsWhileVisible);
    expect(harness.wakeups).toBe(wakeupsWhileVisible);

    harness.advance(30);
    harness.setVisible(true);
    expect(calls.at(-1)).toBe(harness.now());
    harness.advance(RUNNING_INDICATOR_TICK_MS);
    expect(calls.length).toBe(callsWhileVisible + 2);
  });

  it("draws the first position but does not tick when subscribed while hidden", () => {
    const harness = createHarness({ visible: false });
    const calls: number[] = [];
    harness.ticker.subscribe((nowMs) => calls.push(nowMs));

    harness.advance(10_000);

    expect(calls).toHaveLength(1);
    expect(harness.wakeups).toBe(0);
  });

  it("releases its timer and visibility listener after the last indicator leaves", () => {
    const harness = createHarness();
    const first = harness.ticker.subscribe(() => {});
    const second = harness.ticker.subscribe(() => {});
    first();
    expect(harness.pendingTimers).toBe(1);
    second();

    expect(harness.pendingTimers).toBe(0);
    expect(harness.visibilityListeners).toBe(0);
    harness.advance(5_000);
    expect(harness.wakeups).toBe(0);
  });

  it("ignores a second unsubscribe of the same indicator", () => {
    const harness = createHarness();
    const first = harness.ticker.subscribe(() => {});
    harness.ticker.subscribe(() => {});
    first();
    first();

    expect(harness.pendingTimers).toBe(1);
  });
});
