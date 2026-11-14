import { getAppVisibleSnapshot, subscribeToAppVisibility } from "@/hooks/use-app-visible";

/**
 * How often the web running indicators move: the status ring and the tool-call shimmer. Both
 * used to be browser animations that drew every display frame, which kept a 165Hz desktop
 * drawing 165 frames a second for as long as an agent ran. At this rate the ring turns in 12
 * steps of 30° per 900ms turn and the shimmer sweeps in 75ms steps, about 13 frames a second.
 */
export const RUNNING_INDICATOR_TICK_MS = 75;

/** Receives the wall-clock time of the tick; listeners derive their own phase from it. */
export type RunningIndicatorTickListener = (nowMs: number) => void;

export interface RunningIndicatorTickerDeps {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  isVisible: () => boolean;
  subscribeToVisibility: (listener: () => void) => () => void;
}

export interface RunningIndicatorTicker {
  /**
   * Calls `listener` at once and then on every tick while the app is visible. Ticks stop while
   * the app is hidden (minimized, covered, or on a locked desktop session) and catch up with one
   * call as soon as it is shown again.
   */
  subscribe(listener: RunningIndicatorTickListener): () => void;
}

/**
 * One timer for every running indicator in the window, aligned to wall-clock multiples of the
 * tick so indicators that start at different times still move together.
 */
export function createRunningIndicatorTicker(
  deps: RunningIndicatorTickerDeps,
  tickMs: number = RUNNING_INDICATOR_TICK_MS,
): RunningIndicatorTicker {
  const listeners = new Set<RunningIndicatorTickListener>();
  let timer: unknown = null;
  let stopWatchingVisibility: (() => void) | null = null;

  function emit(): void {
    const nowMs = deps.now();
    for (const listener of Array.from(listeners)) listener(nowMs);
  }

  function schedule(): void {
    const nowMs = deps.now();
    timer = deps.setTimeout(tick, Math.max(1, tickMs - (nowMs % tickMs)));
  }

  function tick(): void {
    timer = null;
    if (listeners.size === 0 || !deps.isVisible()) return;
    emit();
    schedule();
  }

  function stop(): void {
    if (timer === null) return;
    deps.clearTimeout(timer);
    timer = null;
  }

  function handleVisibilityChange(): void {
    if (!deps.isVisible()) {
      stop();
      return;
    }
    if (listeners.size > 0 && timer === null) {
      emit();
      schedule();
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      stopWatchingVisibility ??= deps.subscribeToVisibility(handleVisibilityChange);
      listener(deps.now());
      if (timer === null && deps.isVisible()) schedule();

      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        stop();
        stopWatchingVisibility?.();
        stopWatchingVisibility = null;
      };
    },
  };
}

let sharedTicker: RunningIndicatorTicker | null = null;

/** The window's ticker, paused while the app-visibility store reports the app hidden or locked. */
export function getRunningIndicatorTicker(): RunningIndicatorTicker {
  sharedTicker ??= createRunningIndicatorTicker({
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    isVisible: getAppVisibleSnapshot,
    subscribeToVisibility: subscribeToAppVisibility,
  });
  return sharedTicker;
}
