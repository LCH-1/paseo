import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { getRunningIndicatorTicker } from "@/utils/running-indicator-ticker";

/**
 * The sweep of a running tool call's shimmer across one text: the gradient's background-position
 * runs from `startPx` to `endPx` once every `durationMs` and starts over.
 */
export interface WebShimmerTrack {
  startPx: number;
  endPx: number;
  durationMs: number;
}

export function getWebShimmerBackgroundPosition(nowMs: number, track: WebShimmerTrack): string {
  const progress = (nowMs % track.durationMs) / track.durationMs;
  const x = track.startPx + (track.endPx - track.startPx) * progress;
  return `${x}px 0px`;
}

/**
 * Moves the shimmer on the text this ref lands on from the shared running-indicator ticker.
 * A CSS keyframe animation of background-position, painted through `background-clip: text`,
 * cannot run on the compositor, so the page repainted the text every display frame for as
 * long as a tool call ran. The ticker moves it about 13 times a second along the same linear
 * sweep, and not at all while the window or its panel is hidden.
 */
export function useWebShimmerTextRef(track: WebShimmerTrack): RefCallback<unknown> {
  const elementRef = useRef<HTMLElement | null>(null);
  const trackRef = useRef(track);
  const shownRef = useRef<string | null>(null);
  const { startPx, endPx, durationMs } = track;
  const panelActive = useRetainedPanelActive();

  const setElement = useCallback((instance: unknown) => {
    elementRef.current = instance instanceof HTMLElement ? instance : null;
    shownRef.current = null;
  }, []);

  const paint = useCallback((nowMs: number) => {
    const element = elementRef.current;
    if (!element) return;
    const position = getWebShimmerBackgroundPosition(nowMs, trackRef.current);
    if (position === shownRef.current) return;
    shownRef.current = position;
    element.style.backgroundPosition = position;
  }, []);

  // A remeasured label moves its track; show the new position before the next tick.
  useLayoutEffect(() => {
    trackRef.current = { startPx, endPx, durationMs };
    paint(Date.now());
  }, [durationMs, endPx, paint, startPx]);

  useLayoutEffect(() => {
    if (!panelActive) return;
    return getRunningIndicatorTicker().subscribe(paint);
  }, [paint, panelActive]);

  return setElement;
}
