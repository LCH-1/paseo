import { constants as perfConstants, monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  EventLoopDelayWindow,
  GcPauseWindow,
  observeGcPauses,
  type EventLoopDelayHistogram,
  type GcPause,
} from "./event-loop-stalls.js";

const MS = 1e6;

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
      await new Promise((resolve) => setTimeout(resolve, 30));
      window.poll();
      const stallStartedAt = Date.now();
      while (Date.now() - stallStartedAt < 150) {
        // Hold the main thread the way a long synchronous task does.
      }
      const stallEndedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 30));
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

  it("counts full collections and names the longest pause of any kind", () => {
    const window = new GcPauseWindow();
    const pauses: GcPause[] = [
      { kind: minor, durationMs: 3.1, at: 1_000.4 },
      { kind: major, durationMs: 84.24, at: 2_000.6 },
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
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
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
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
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
