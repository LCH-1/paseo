const SYNCED_LOADER_DURATION_MS = 950;
export const SYNCED_LOADER_DOT_COUNT = 6;

const SYNCED_LOADER_OPACITY_STATES = [
  [1, 0, 0.78, 0, 0.56, 0.34],
  [0.78, 1, 0.56, 0, 0.34, 0],
  [0.56, 0.78, 0.34, 1, 0, 0],
  [0.34, 0.56, 0, 0.78, 0, 1],
  [0, 0.34, 0, 0.56, 1, 0.78],
  [0, 0, 1, 0.34, 0.78, 0.56],
] as const;

export function getSyncedLoaderStep(nowMs: number): number {
  "worklet";
  const elapsedMs = nowMs % SYNCED_LOADER_DURATION_MS;
  return Math.floor((elapsedMs * SYNCED_LOADER_DOT_COUNT) / SYNCED_LOADER_DURATION_MS);
}

/**
 * How long until the step after the one shown at `nowMs` begins. The dots change six times
 * per cycle, so the clock sleeps until then instead of waking every display frame.
 */
export function getSyncedLoaderMsUntilNextStep(nowMs: number): number {
  "worklet";
  const elapsedMs = nowMs % SYNCED_LOADER_DURATION_MS;
  const nextStep = getSyncedLoaderStep(nowMs) + 1;
  const nextStepStartMs = Math.ceil(
    (nextStep * SYNCED_LOADER_DURATION_MS) / SYNCED_LOADER_DOT_COUNT,
  );
  return Math.max(1, nextStepStartMs - elapsedMs);
}

export function getSyncedLoaderDotOpacity(step: number, dot: number): number {
  "worklet";
  return SYNCED_LOADER_OPACITY_STATES[step]?.[dot] ?? 0;
}
