import {
  constants as perfConstants,
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from "node:perf_hooks";

/**
 * How often the window looks for a new longest delay. The longest delay of a window ended at most
 * this long before the time it is logged with.
 */
export const EVENT_LOOP_DELAY_POLL_MS = 5_000;

/** The part of Node's event loop delay histogram a window reads, in nanoseconds. */
export interface EventLoopDelayHistogram {
  readonly max: number;
  percentile(percentile: number): number;
  reset(): void;
}

export interface EventLoopDelaySnapshot {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  /** When the longest delay was first seen (epoch ms); it ended within one poll before. */
  maxAt?: number;
}

/** A window's garbage collection pauses on the main thread. */
export interface GcPauseSnapshot {
  /** Full (mark-sweep-compact) collections. */
  major: number;
  majorMaxMs: number;
  /** The longest pause of any kind, and when it started (epoch ms). */
  maxMs: number;
  maxAt?: number;
}

/** One garbage collection pause, as Node's performance timeline reports it. */
export interface GcPause {
  kind: number;
  durationMs: number;
  /** When the pause started (epoch ms). */
  at: number;
}

type Clock = () => number;

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * The event loop delay of one metrics window, with the time its longest delay happened. A merged
 * quiet window spans five minutes; without the time, a 100ms stall in it cannot be matched with
 * the work that ran then.
 */
export class EventLoopDelayWindow {
  private seenMaxNs = 0;
  private maxAt: number | undefined;

  constructor(
    private readonly histogram: EventLoopDelayHistogram,
    private readonly clock: Clock = Date.now,
  ) {}

  /** Notes when the window's longest delay grew; call it every EVENT_LOOP_DELAY_POLL_MS. */
  poll(): void {
    const max = this.histogram.max;
    if (max > this.seenMaxNs) {
      this.seenMaxNs = max;
      this.maxAt = this.clock();
    }
  }

  snapshotAndReset(): EventLoopDelaySnapshot {
    this.poll();
    const toMs = (nanoseconds: number): number => roundTenth(nanoseconds / 1e6);
    const snapshot: EventLoopDelaySnapshot = {
      p50Ms: toMs(this.histogram.percentile(50)),
      p99Ms: toMs(this.histogram.percentile(99)),
      maxMs: toMs(this.histogram.max),
      ...(this.maxAt !== undefined ? { maxAt: this.maxAt } : {}),
    };
    this.histogram.reset();
    this.seenMaxNs = 0;
    this.maxAt = undefined;
    return snapshot;
  }
}

/** The garbage collection pauses of one metrics window. */
export class GcPauseWindow {
  private major = 0;
  private majorMaxMs = 0;
  private longest: GcPause | undefined;

  record(pause: GcPause): void {
    if (pause.kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR) {
      this.major += 1;
      this.majorMaxMs = Math.max(this.majorMaxMs, pause.durationMs);
    }
    if (!this.longest || pause.durationMs > this.longest.durationMs) this.longest = pause;
  }

  snapshotAndReset(): GcPauseSnapshot {
    const snapshot: GcPauseSnapshot = {
      major: this.major,
      majorMaxMs: roundTenth(this.majorMaxMs),
      maxMs: roundTenth(this.longest?.durationMs ?? 0),
      ...(this.longest ? { maxAt: Math.round(this.longest.at) } : {}),
    };
    this.major = 0;
    this.majorMaxMs = 0;
    this.longest = undefined;
    return snapshot;
  }
}

/** The clocks a pause on the performance timeline is dated with. */
export interface PerformanceTimelineClocks {
  /** The wall clock the log's own time and eventLoopDelay.maxAt are read from (epoch ms). */
  wallNow: Clock;
  /** The monotonic clock the timeline's entries are timed on (ms since performance.timeOrigin). */
  monotonicNow: Clock;
}

const systemClocks: PerformanceTimelineClocks = {
  wallNow: () => Date.now(),
  monotonicNow: () => performance.now(),
};

/**
 * Reports every garbage collection pause until the returned function is called.
 *
 * A pause is dated by how long before the wall clock's now it started, not by
 * performance.timeOrigin plus its start: the monotonic timeline does not follow the adjustments
 * made to the wall clock, and in a long-running daemon the two drift seconds apart (2.6s after 5
 * hours and 7.7s after 51 hours, measured on Windows). Dated that way, a GC pause would follow the
 * event loop stall it caused.
 */
export function observeGcPauses(
  onPause: (pause: GcPause) => void,
  clocks: PerformanceTimelineClocks = systemClocks,
): () => void {
  const observer = new PerformanceObserver((list) => {
    // Entries reach the observer shortly after their pause; the clocks do not drift apart by
    // anything worth naming in between.
    const wallMinusMonotonic = clocks.wallNow() - clocks.monotonicNow();
    for (const entry of list.getEntries()) {
      // Node 16 and later put the collection kind in `detail`; the typings predate it.
      const { detail } = entry as { detail?: { kind?: unknown } | null };
      onPause({
        kind: typeof detail?.kind === "number" ? detail.kind : 0,
        durationMs: entry.duration,
        at: wallMinusMonotonic + entry.startTime,
      });
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  return () => observer.disconnect();
}

export interface EventLoopStallObservers {
  eventLoop: EventLoopDelayWindow;
  gc: GcPauseWindow;
  stop(): void;
}

/**
 * Starts measuring what stalls the main thread: the event loop delay and when its longest one
 * happened, and the garbage collection pauses that may explain it.
 */
export function startEventLoopStallObservers(): EventLoopStallObservers {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const eventLoop = new EventLoopDelayWindow(histogram);
  const gc = new GcPauseWindow();
  const stopGc = observeGcPauses((pause) => gc.record(pause));
  const poll = setInterval(() => eventLoop.poll(), EVENT_LOOP_DELAY_POLL_MS);
  (poll as unknown as { unref?: () => void }).unref?.();
  return {
    eventLoop,
    gc,
    stop: () => {
      clearInterval(poll);
      stopGc();
      histogram.disable();
    },
  };
}
