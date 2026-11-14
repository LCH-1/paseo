import { powerMonitor } from "electron";

/** Renderer event carrying `{ locked: boolean }` whenever the tracked lock state changes. */
export const SCREEN_LOCK_EVENT_CHANNEL = "paseo:event:screen-lock";

/**
 * While the screen is believed locked, the OS is asked again this often, so a missed
 * unlock-screen event cannot leave the windows paused for longer than this.
 */
export const LOCKED_RECHECK_INTERVAL_MS = 10_000;

/**
 * The idle threshold passed to powerMonitor.getSystemIdleState, which only the lock answer is
 * read from. Electron throws a TypeError for a threshold that is not above 0, and Chromium
 * reports a locked session as locked before it compares the idle time, so the smallest valid
 * threshold reads the lock for any idle time.
 */
const LOCK_READ_IDLE_THRESHOLD_SECONDS = 1;

type ScreenLockEvent = "lock-screen" | "unlock-screen";

export interface ScreenLockPowerMonitor {
  getSystemIdleState(idleThresholdSeconds: number): string;
  on(event: ScreenLockEvent, listener: () => void): unknown;
  off(event: ScreenLockEvent, listener: () => void): unknown;
}

export interface ScreenLockTracker {
  isLocked(): boolean;
  /** Asks the OS again, publishes a change, and returns the answer. */
  refresh(): boolean;
  subscribe(listener: (locked: boolean) => void): () => void;
  dispose(): void;
}

export interface ScreenLockTrackerOptions {
  platform: NodeJS.Platform;
  powerMonitor: ScreenLockPowerMonitor;
  setInterval?: (callback: () => void, delayMs: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  onError?: (error: unknown) => void;
}

const UNLOCKED_TRACKER: ScreenLockTracker = {
  isLocked: () => false,
  refresh: () => false,
  subscribe: () => () => {},
  dispose: () => {},
};

/**
 * Tracks whether the Windows session is locked, for the renderer to treat like a hidden window.
 *
 * Chromium only learns about a lock from the session-lock notification it receives while
 * running: an app started on a locked session counts its windows as visible until the first
 * unlock, and the renderer keeps drawing (on the measured desktop, every frame at 165Hz for
 * as long as an agent ran). The tracker therefore reads the lock state once at start, follows
 * lock-screen and unlock-screen, and while locked checks again every
 * LOCKED_RECHECK_INTERVAL_MS. A failed read counts as unlocked, so the windows never stay
 * paused on a guess. Other platforms report unlocked.
 */
export function createScreenLockTracker(options: ScreenLockTrackerOptions): ScreenLockTracker {
  if (options.platform !== "win32") {
    return UNLOCKED_TRACKER;
  }

  const monitor = options.powerMonitor;
  const startRecheck =
    options.setInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
  const stopRecheck =
    options.clearInterval ??
    ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const listeners = new Set<(locked: boolean) => void>();
  let locked = false;
  let recheckTimer: unknown = null;
  let disposed = false;

  const readLocked = (): boolean => {
    try {
      return monitor.getSystemIdleState(LOCK_READ_IDLE_THRESHOLD_SECONDS) === "locked";
    } catch (error) {
      options.onError?.(error);
      return false;
    }
  };

  const syncRecheck = (): void => {
    if (locked && !disposed && recheckTimer === null) {
      recheckTimer = startRecheck(() => setLocked(readLocked()), LOCKED_RECHECK_INTERVAL_MS);
    } else if ((!locked || disposed) && recheckTimer !== null) {
      stopRecheck(recheckTimer);
      recheckTimer = null;
    }
  };

  const setLocked = (next: boolean): void => {
    if (disposed || next === locked) return;
    locked = next;
    syncRecheck();
    for (const listener of Array.from(listeners)) listener(locked);
  };

  const handleLock = () => setLocked(true);
  const handleUnlock = () => setLocked(false);

  locked = readLocked();
  syncRecheck();
  monitor.on("lock-screen", handleLock);
  monitor.on("unlock-screen", handleUnlock);

  return {
    isLocked: () => locked,
    refresh: () => {
      setLocked(readLocked());
      return locked;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      syncRecheck();
      listeners.clear();
      monitor.off("lock-screen", handleLock);
      monitor.off("unlock-screen", handleUnlock);
    },
  };
}

interface ScreenLockWindow {
  isDestroyed(): boolean;
  once(event: "closed", listener: () => void): unknown;
  webContents: { send(channel: string, payload: { locked: boolean }): void };
}

/** Forwards every lock change to the window's renderer until the window closes. */
export function sendScreenLockChanges(win: ScreenLockWindow, tracker: ScreenLockTracker): void {
  const unsubscribe = tracker.subscribe((locked) => {
    if (win.isDestroyed()) return;
    win.webContents.send(SCREEN_LOCK_EVENT_CHANNEL, { locked });
  });
  win.once("closed", unsubscribe);
}

let sharedTracker: ScreenLockTracker | null = null;

/** The app's tracker. Call only after the app is ready: powerMonitor needs it. */
export function getScreenLockTracker(): ScreenLockTracker {
  sharedTracker ??= createScreenLockTracker({
    platform: process.platform,
    powerMonitor: {
      getSystemIdleState: (idleThresholdSeconds) =>
        powerMonitor.getSystemIdleState(idleThresholdSeconds),
      on: (event, listener) => powerMonitor.on(event as "lock-screen", listener),
      off: (event, listener) => powerMonitor.off(event as "lock-screen", listener),
    },
    onError: (error) => console.warn("[screen-lock] Could not read the screen lock state", error),
  });
  return sharedTracker;
}
