import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  LOCKED_RECHECK_INTERVAL_MS,
  SCREEN_LOCK_EVENT_CHANNEL,
  createScreenLockTracker,
  sendScreenLockChanges,
} from "./index.js";

/**
 * Behaves like Electron 44's powerMonitor: getSystemIdleState throws a TypeError for a threshold
 * that is not above 0 before it looks at the session, and reports a locked session as locked for
 * any valid threshold (Chromium checks the lock before the idle time).
 */
class FakePowerMonitor extends EventEmitter {
  idleState = "active";
  reads = 0;
  failReads = false;

  getSystemIdleState(idleThresholdSeconds: number): string {
    if (!(idleThresholdSeconds > 0)) {
      throw new TypeError("Invalid idle threshold, must be greater than 0");
    }
    this.reads += 1;
    if (this.failReads) throw new Error("WTSQuerySessionInformation failed");
    return this.idleState;
  }
}

function createHarness(input: { platform?: NodeJS.Platform; idleState?: string } = {}) {
  const monitor = new FakePowerMonitor();
  monitor.idleState = input.idleState ?? "active";
  const intervals = new Map<number, () => void>();
  let nextInterval = 1;
  const errors: unknown[] = [];
  const tracker = createScreenLockTracker({
    platform: input.platform ?? "win32",
    powerMonitor: monitor,
    setInterval: (callback, delayMs) => {
      expect(delayMs).toBe(LOCKED_RECHECK_INTERVAL_MS);
      const id = nextInterval++;
      intervals.set(id, callback);
      return id;
    },
    clearInterval: (handle) => {
      intervals.delete(handle as number);
    },
    onError: (error) => errors.push(error),
  });
  const published: boolean[] = [];
  tracker.subscribe((locked) => published.push(locked));
  return {
    monitor,
    tracker,
    published,
    errors,
    get recheckTimers() {
      return intervals.size;
    },
    runRecheck() {
      for (const callback of Array.from(intervals.values())) callback();
    },
  };
}

describe("screen lock tracker", () => {
  it("reads a session that was already locked when the app started", () => {
    const harness = createHarness({ idleState: "locked" });

    expect(harness.tracker.isLocked()).toBe(true);
    expect(harness.monitor.reads).toBe(1);
    expect(harness.recheckTimers).toBe(1);
    expect(harness.errors).toEqual([]);
  });

  it("keeps a lock-screen lock through its rechecks while the OS still reports locked", () => {
    const harness = createHarness();

    harness.monitor.emit("lock-screen");
    harness.monitor.idleState = "locked";
    harness.runRecheck();
    harness.runRecheck();

    expect(harness.tracker.isLocked()).toBe(true);
    expect(harness.tracker.refresh()).toBe(true);
    expect(harness.published).toEqual([true]);
    expect(harness.errors).toEqual([]);
  });

  it("starts unlocked without polling when the session is unlocked", () => {
    const harness = createHarness({ idleState: "idle" });

    expect(harness.tracker.isLocked()).toBe(false);
    expect(harness.recheckTimers).toBe(0);
  });

  it("publishes a lock and the unlock that follows, and stops polling after it", () => {
    const harness = createHarness();

    harness.monitor.emit("lock-screen");
    expect(harness.tracker.isLocked()).toBe(true);
    expect(harness.recheckTimers).toBe(1);

    harness.monitor.emit("unlock-screen");
    expect(harness.tracker.isLocked()).toBe(false);
    expect(harness.recheckTimers).toBe(0);
    expect(harness.published).toEqual([true, false]);
  });

  it("does not publish an event that changes nothing", () => {
    const harness = createHarness({ idleState: "locked" });

    harness.monitor.emit("lock-screen");
    harness.monitor.emit("lock-screen");

    expect(harness.published).toEqual([]);
  });

  it("recovers from a missed unlock-screen on its next check", () => {
    const harness = createHarness({ idleState: "locked" });
    harness.runRecheck();
    expect(harness.published).toEqual([]);

    // The session was unlocked, but the unlock-screen notification never arrived.
    harness.monitor.idleState = "active";
    harness.runRecheck();

    expect(harness.tracker.isLocked()).toBe(false);
    expect(harness.published).toEqual([false]);
    expect(harness.recheckTimers).toBe(0);
  });

  it("answers a renderer's refresh from the OS rather than from its last event", () => {
    const harness = createHarness({ idleState: "locked" });
    expect(harness.tracker.refresh()).toBe(true);

    harness.monitor.idleState = "idle";
    expect(harness.tracker.refresh()).toBe(false);
    expect(harness.published).toEqual([false]);
  });

  it("counts a failed read as unlocked so the windows never stay paused on a guess", () => {
    const harness = createHarness({ idleState: "locked" });
    harness.monitor.failReads = true;

    expect(harness.tracker.refresh()).toBe(false);
    expect(harness.errors).toHaveLength(1);
    expect(harness.recheckTimers).toBe(0);
  });

  it("reports unlocked and never touches powerMonitor outside Windows", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const harness = createHarness({ platform, idleState: "locked" });
      harness.monitor.emit("lock-screen");

      expect(harness.tracker.isLocked()).toBe(false);
      expect(harness.tracker.refresh()).toBe(false);
      expect(harness.monitor.reads).toBe(0);
      expect(harness.monitor.listenerCount("lock-screen")).toBe(0);
      expect(harness.published).toEqual([]);
    }
  });

  it("stops listening and polling once disposed", () => {
    const harness = createHarness({ idleState: "locked" });

    harness.tracker.dispose();
    harness.monitor.emit("unlock-screen");

    expect(harness.monitor.listenerCount("lock-screen")).toBe(0);
    expect(harness.monitor.listenerCount("unlock-screen")).toBe(0);
    expect(harness.recheckTimers).toBe(0);
    expect(harness.published).toEqual([]);
  });
});

class FakeWindow extends EventEmitter {
  destroyed = false;
  webContents = { send: vi.fn() };
  isDestroyed() {
    return this.destroyed;
  }
}

describe("sendScreenLockChanges", () => {
  it("forwards lock changes to the renderer until the window closes", () => {
    const harness = createHarness();
    const win = new FakeWindow();
    sendScreenLockChanges(win, harness.tracker);

    harness.monitor.emit("lock-screen");
    harness.monitor.emit("unlock-screen");
    win.emit("closed");
    harness.monitor.emit("lock-screen");

    expect(win.webContents.send.mock.calls).toEqual([
      [SCREEN_LOCK_EVENT_CHANNEL, { locked: true }],
      [SCREEN_LOCK_EVENT_CHANNEL, { locked: false }],
    ]);
  });

  it("skips a window that is already destroyed", () => {
    const harness = createHarness();
    const win = new FakeWindow();
    sendScreenLockChanges(win, harness.tracker);
    win.destroyed = true;

    harness.monitor.emit("lock-screen");

    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});
