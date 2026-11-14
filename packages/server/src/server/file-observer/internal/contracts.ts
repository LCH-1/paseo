import type { FileChangeType, FileObserverDiagnostics } from "../index.js";

/**
 * How far before `signatureBaselineReadAt` the backend reports changes from: a change this close
 * before the read may not be in what the read saw, as with the racy signature window.
 */
export const SIGNATURE_BASELINE_READ_MARGIN_MS = 3_000;

export interface ObserverMetrics extends Omit<
  FileObserverDiagnostics,
  | "activeObservationCount"
  | "nativeHandleCount"
  | "nativeTrackedFileCount"
  | "pendingEventCount"
  | "pendingReconciliationWorkCount"
  | "pendingClassificationCount"
  | "reconciliationInFlightCount"
  | "ignoredEventRoots"
> {}

export interface BackendDiagnostics {
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingReconciliationWorkCount: number;
  pendingClassificationCount: number;
  reconciliationInFlight: boolean;
  /** The root is watched on its own and each kept directory directly below it recursively. */
  splitWatch?: boolean;
  /** Replaced watches still open to report what they read before their replacements opened. */
  handingOverWatchCount?: number;
}

export interface ObservationBackend {
  start(): Promise<void>;
  updateIgnore(): Promise<void>;
  close(): Promise<void>;
  getDiagnostics(): BackendDiagnostics;
}

export interface ObservationHost {
  root: string;
  metrics: ObserverMetrics;
  /**
   * Paths below the root whose stat signature the backend takes before it starts watching, so a
   * change that moves nothing about one of them is dropped from the first report on.
   */
  signatureBaseline?: readonly string[];
  /**
   * When the subscriber read the baseline paths (epoch ms). Once the watch is up, the backend
   * reports each one changed since then: the baseline would drop the reports that recovered it.
   */
  signatureBaselineReadAt?: number;
  isActive(): boolean;
  isIgnored(path: string): boolean;
  /** The ignored directory covering `path`, or null when the path is observed. */
  ignoredRootOf?(path: string): string | null;
  /** Counts a native event dropped because `ignoredRoot` covers its path. */
  noteIgnoredEvent?(ignoredRoot: string): void;
  isPathInside(root: string, path: string): boolean;
  queueEvent(type: FileChangeType, path: string): void;
  fail(error: Error): void;
}

export type CreateObservationBackend = (host: ObservationHost) => ObservationBackend;
