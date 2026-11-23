import type { CreateObservationBackend } from "./internal/contracts.js";
import { createLinuxBackend } from "./internal/linux.js";
import { createNativeRecursiveBackend } from "./internal/native-recursive.js";
import { createObserverPaths } from "./internal/paths.js";
import { FileObserverService } from "./internal/service.js";

export { SIGNATURE_BASELINE_READ_MARGIN_MS } from "./internal/contracts.js";

export type FileChangeType = "create" | "update" | "delete";

export interface FileChange {
  path: string;
  type: FileChangeType;
}

export interface FileObserverOptions {
  ignore?: string[];
  /** Cancels setup until a subscription is returned. */
  signal?: AbortSignal;
  /**
   * Files and directories below the root (a directory covers what is below it) whose current state
   * the subscriber already reflects. Their stat signature is taken before the watch starts, so a
   * report that moves nothing about them (a Windows access-time commit) is dropped from the first
   * one on instead of only from the second.
   */
  signatureBaseline?: string[];
  /**
   * When the subscriber last read the state of the baseline paths, in epoch milliseconds (the
   * clock file times use). The baseline is the state when the watch starts and may already hold a
   * change made after that read, which no report will bring: the filter would then keep it from
   * the subscriber until the next real change. Once the watch is up, every baseline path changed
   * after this (or less than `SIGNATURE_BASELINE_READ_MARGIN_MS` before it) is reported. Leave it
   * out only when the subscriber reads after the watch starts.
   */
  signatureBaselineReadAt?: number;
}

export type FileObserverCallback = (error: Error | null, events: FileChange[]) => void;

export interface FileObserverSubscription {
  updateIgnore(paths: string[]): Promise<void>;
  unsubscribe(): Promise<void>;
}

export interface FileObserverDiagnostics {
  activeObservationCount: number;
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingEventCount: number;
  pendingReconciliationWorkCount: number;
  pendingClassificationCount: number;
  reconciliationInFlightCount: number;
  reconciliationCount: number;
  scopedReconciliationCount: number;
  fullReconciliationCount: number;
  reconciliationFailureCount: number;
  observerFailureCount: number;
  directoryLimitFailureCount: number;
  nativeEventCount: number;
  nativeChangeEventCount: number;
  nativeRenameEventCount: number;
  nativePathlessEventCount: number;
  nativeClassificationCount: number;
  nativeShallowScanCount: number;
  /** Changes dropped because the path's stat signature did not move (Windows access-time updates). */
  nativeUnchangedChangeEventCount: number;
  /** Native events dropped because an ignored directory covers their path. */
  nativeIgnoredEventCount: number;
  /** The live roots that dropped the most ignored events, with the ignored directories behind them. */
  ignoredEventRoots: FileObserverIgnoredEventRoot[];
  lastReconciliationDurationMs: number;
  maxReconciliationDurationMs: number;
}

export interface FileObserverIgnoredEventRoot {
  root: string;
  ignoredEventCount: number;
  /** The share an ignored directory directly below the root accounts for: what a split watch skips. */
  rootLevelIgnoredEventCount: number;
  splitWatch: boolean;
  topIgnoredDirectories: Array<{ path: string; eventCount: number }>;
}

export interface FileObserver {
  subscribe(
    directory: string,
    callback: FileObserverCallback,
    options?: FileObserverOptions,
  ): Promise<FileObserverSubscription>;
  getDiagnostics(): FileObserverDiagnostics;
  close(): Promise<void>;
}

export type SubscribeToFileChanges = FileObserver["subscribe"];

export function createFileObserver(): FileObserver {
  const platform = process.platform;
  const paths = createObserverPaths(platform);
  const createBackend: CreateObservationBackend =
    platform === "darwin" || platform === "win32"
      ? (host) => createNativeRecursiveBackend(host, paths, undefined, { platform })
      : (host) => createLinuxBackend(host, paths);
  return new FileObserverService(createBackend, paths);
}
