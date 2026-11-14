import { constants as perfConstants, monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  EVENT_LOOP_DELAY_POLL_MS,
  EventLoopDelayWindow,
  GcPauseWindow,
  observeGcPauses,
  startEventLoopStallObservers,
  type EventLoopDelayHistogram,
  type GcPause,
} from "./event-loop-stalls.js";

const MS = 1e6;

function exposeGc(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

function holdMainThread(ms: number): void {
  const startedAt = Date.now();
  while (Date.now() - startedAt < ms) {
    // Hold the main thread the way a long synchronous task does.
  }
}

function nextTasks(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeHistogram(): EventLoopDelayHistogram & { max: number } {
  return {
    max: 0,
    percentile(percentile: number) {
      return percentile >= 99 ? this.max : 11 * MS;
    },
    reset() {
      this.max = 0;
    },
  };
}

describe("EventLoopDelayWindow", () => {
  it("names the poll at which the window's longest delay was first seen", () => {
    let now = 1_000;
    const histogram = fakeHistogram();
    const window = new EventLoopDelayWindow(histogram, () => now);

    histogram.max = 21 * MS;
    window.poll();
    now = 6_000;
    histogram.max = 104.26 * MS;
    window.poll();
    now = 11_000;
    window.poll();
    now = 16_000;

    expect(window.snapshotAndReset()).toEqual({
      p50Ms: 11,
      p99Ms: 104.3,
      maxMs: 104.3,
      maxAt: 6_000,
    });
  });

  it("dates a smaller longest delay in the window after a larger one", () => {
    let now = 1_000;
    const histogram = fakeHistogram();
    const window = new EventLoopDelayWindow(histogram, () => now);
    histogram.max = 130 * MS;
    window.poll();
    expect(window.snapshotAndReset()).toMatchObject({ maxMs: 130, maxAt: 1_000 });

    now = 6_000;
    histogram.max = 50 * MS;
    window.poll();
    now = 11_000;

    expect(window.snapshotAndReset()).toMatchObject({ maxMs: 50, maxAt: 6_000 });
  });

  it("dates a longest delay the polls missed at the window's end, and starts over", () => {
    let now = 1_000;
    const histogram = fakeHistogram();
    const window = new EventLoopDelayWindow(histogram, () => now);
    window.poll();
    histogram.max = 130 * MS;
    now = 3_000;

    expect(window.snapshotAndReset()).toMatchObject({ maxMs: 130, maxAt: 3_000 });
    // The next window has seen no delay yet, so it names no time.
    expect(window.snapshotAndReset()).toEqual({ p50Ms: 11, p99Ms: 0, maxMs: 0 });
  });

  it("sees a real stall within the poll after it", async () => {
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    try {
      const window = new EventLoopDelayWindow(histogram);
      await nextTasks(30);
      window.poll();
      holdMainThread(150);
      const stallEndedAt = Date.now();
      await nextTasks(30);
      window.poll();

      const snapshot = window.snapshotAndReset();
      expect(snapshot.maxMs).toBeGreaterThanOrEqual(100);
      expect(snapshot.maxAt).toBeGreaterThanOrEqual(stallEndedAt);
      expect(snapshot.maxAt).toBeLessThanOrEqual(Date.now());
    } finally {
      histogram.disable();
    }
  });
});

describe("GcPauseWindow", () => {
  const major = perfConstants.NODE_PERFORMANCE_GC_MAJOR;
  const minor = perfConstants.NODE_PERFORMANCE_GC_MINOR;
  const incremental = perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL;
  const weakCallbacks = perfConstants.NODE_PERFORMANCE_GC_WEAKCB;

  it("counts full collections and names the longest pause of any kind", () => {
    const window = new GcPauseWindow();
    // Incremental marking and weak callbacks come as entries of their own (allocation churn on
    // Node 24 gives one incremental entry per full one); they are not further full collections.
    const pauses: GcPause[] = [
      { kind: minor, durationMs: 3.1, at: 1_000.4 },
      { kind: incremental, durationMs: 6.3, at: 1_990 },
      { kind: major, durationMs: 84.24, at: 2_000.6 },
      { kind: weakCallbacks, durationMs: 0.4, at: 2_085 },
      { kind: incremental, durationMs: 5, at: 2_990 },
      { kind: major, durationMs: 12, at: 3_000 },
    ];
    for (const pause of pauses) window.record(pause);

    expect(window.snapshotAndReset()).toEqual({
      major: 2,
      majorMaxMs: 84.2,
      maxMs: 84.2,
      maxAt: 2_001,
    });
    expect(window.snapshotAndReset()).toEqual({ major: 0, majorMaxMs: 0, maxMs: 0 });
  });

  it("names a long scavenge even when no full collection ran", () => {
    const window = new GcPauseWindow();
    window.record({ kind: minor, durationMs: 41.06, at: 5_000 });

    expect(window.snapshotAndReset()).toEqual({
      major: 0,
      majorMaxMs: 0,
      maxMs: 41.1,
      maxAt: 5_000,
    });
  });
});

describe("observeGcPauses", () => {
  it("reports a full collection with its kind, duration and start time", async () => {
    const collectGarbage = exposeGc();
    const pauses: GcPause[] = [];
    const stop = observeGcPauses((pause) => pauses.push(pause));
    try {
      const before = Date.now();
      collectGarbage();
      // Entries reach observers after the task that collected.
      await new Promise((resolve) => setTimeout(resolve, 20));

      const full = pauses.find((pause) => pause.kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR);
      expect(full).toBeDefined();
      expect(full!.durationMs).toBeGreaterThanOrEqual(0);
      expect(full!.at).toBeGreaterThanOrEqual(before - 5);
      expect(full!.at).toBeLessThanOrEqual(Date.now());
    } finally {
      stop();
    }
  });

  it("dates a pause on the wall clock after it drifted from the monotonic timeline", async () => {
    const collectGarbage = exposeGc();
    // The wall clock of a daemon up for two days, adjusted 7.7s away from performance.timeOrigin
    // plus the monotonic time.
    const driftMs = 7_671;
    const wallNow = () => Date.now() + driftMs;
    const pauses: GcPause[] = [];
    const stop = observeGcPauses((pause) => pauses.push(pause), {
      wallNow,
      monotonicNow: () => performance.now(),
    });
    try {
      const before = wallNow();
      collectGarbage();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const full = pauses.find((pause) => pause.kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR);
      expect(full).toBeDefined();
      expect(full!.at).toBeGreaterThanOrEqual(before - 5);
      expect(full!.at).toBeLessThanOrEqual(wallNow());
    } finally {
      stop();
    }
  });
});

// The observers the daemon's metrics windows read; the tests above cover their parts on their own.
describe("startEventLoopStallObservers", () => {
  it("feeds the process's GC pauses into its window until stopped", async () => {
    const collectGarbage = exposeGc();
    const observers = startEventLoopStallObservers();
    try {
      collectGarbage();
      // Entries reach observers after the task that collected.
      await nextTasks(20);
      expect(observers.gc.snapshotAndReset().major).toBeGreaterThanOrEqual(1);
    } finally {
      observers.stop();
    }

    collectGarbage();
    await nextTasks(20);
    expect(observers.gc.snapshotAndReset()).toEqual({ major: 0, majorMaxMs: 0, maxMs: 0 });
  });

  it("measures the event loop delay until stopped", async () => {
    const observers = startEventLoopStallObservers();
    try {
      await nextTasks(30);
      holdMainThread(150);
      await nextTasks(30);
      const snapshot = observers.eventLoop.snapshotAndReset();
      expect(snapshot.maxMs).toBeGreaterThanOrEqual(100);
      expect(snapshot.maxAt).toBeDefined();
    } finally {
      observers.stop();
    }

    holdMainThread(150);
    await nextTasks(30);
    expect(observers.eventLoop.snapshotAndReset().maxMs).toBe(0);
  });

  it("looks for a new longest delay every EVENT_LOOP_DELAY_POLL_MS until stopped", () => {
    vi.useFakeTimers();
    const poll = vi.spyOn(EventLoopDelayWindow.prototype, "poll");
    try {
      const observers = startEventLoopStallObservers();
      try {
        vi.advanceTimersByTime(EVENT_LOOP_DELAY_POLL_MS - 1);
        expect(poll).not.toHaveBeenCalled();
        vi.advanceTimersByTime(EVENT_LOOP_DELAY_POLL_MS + 1);
        expect(poll).toHaveBeenCalledTimes(2);
      } finally {
        observers.stop();
      }

      vi.advanceTimersByTime(EVENT_LOOP_DELAY_POLL_MS * 3);
      expect(poll).toHaveBeenCalledTimes(2);
    } finally {
      poll.mockRestore();
      vi.useRealTimers();
    }
  });
});
