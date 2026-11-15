import { resolve } from "node:path";
import type { CreateObservationBackend, ObserverMetrics } from "./internal/contracts.js";
import { createLinuxBackend } from "./internal/linux.js";
import { createNativeRecursiveBackend } from "./internal/native-recursive.js";
import { createManagedObservation, type ManagedObservation } from "./internal/observation.js";
import { createObserverPaths } from "./internal/paths.js";

export { SIGNATURE_BASELINE_READ_MARGIN_MS } from "./internal/contracts.js";

export type FileChangeType = "create" | "update" | "delete";

export interface FileChange {
  path: string;
  type: FileChangeType;
}

export interface FileObserverOptions {
  ignore?: string[];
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

const MAX_REPORTED_IGNORED_EVENT_ROOTS = 5;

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

class FileObserverService implements FileObserver {
  private state:
    | {
        status: "open";
        observations: Set<ManagedObservation>;
        metrics: ObserverMetrics;
      }
    | { status: "closed" } = {
    status: "open",
    observations: new Set(),
    metrics: createObserverMetrics(),
  };
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly createBackend: CreateObservationBackend,
    private readonly paths: ReturnType<typeof createObserverPaths>,
  ) {}

  async subscribe(
    directory: string,
    callback: FileObserverCallback,
    options: FileObserverOptions = {},
  ): Promise<FileObserverSubscription> {
    if (this.state.status === "closed") throw new Error("File observer is closed");
    const state = this.state;
    let observation!: ManagedObservation;
    observation = createManagedObservation({
      root: resolve(directory),
      callback,
      options,
      paths: this.paths,
      metrics: state.metrics,
      createBackend: this.createBackend,
      onClosed: () => state.observations.delete(observation),
    });
    await observation.start();
    if (this.closePromise) {
      await observation.close();
      throw new Error("File observer is closed");
    }
    state.observations.add(observation);
    return observation.subscription();
  }

  getDiagnostics(): FileObserverDiagnostics {
    if (this.state.status === "closed") return emptyDiagnostics();
    const { observations, metrics } = this.state;
    let nativeHandleCount = 0;
    let nativeTrackedFileCount = 0;
    let pendingEventCount = 0;
    let pendingReconciliationWorkCount = 0;
    let pendingClassificationCount = 0;
    let reconciliationInFlightCount = 0;
    const ignoredEventRoots: FileObserverIgnoredEventRoot[] = [];
    for (const observation of observations) {
      const diagnostics = observation.getDiagnostics();
      if (diagnostics.ignoredEvents.ignoredEventCount > 0) {
        ignoredEventRoots.push(diagnostics.ignoredEvents);
      }
      nativeHandleCount += diagnostics.nativeHandleCount;
      nativeTrackedFileCount += diagnostics.nativeTrackedFileCount;
      pendingEventCount += diagnostics.pendingEventCount;
      pendingReconciliationWorkCount += diagnostics.pendingReconciliationWorkCount;
      pendingClassificationCount += diagnostics.pendingClassificationCount;
      reconciliationInFlightCount += Number(diagnostics.reconciliationInFlight);
    }
    return {
      activeObservationCount: observations.size,
      nativeHandleCount,
      nativeTrackedFileCount,
      pendingEventCount,
      pendingReconciliationWorkCount,
      pendingClassificationCount,
      reconciliationInFlightCount,
      ...metrics,
      ignoredEventRoots: ignoredEventRoots
        .sort((left, right) => right.ignoredEventCount - left.ignoredEventCount)
        .slice(0, MAX_REPORTED_IGNORED_EVENT_ROOTS),
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.state.status === "closed") return Promise.resolve();
    const observations = [...this.state.observations];
    this.state = { status: "closed" };
    this.closePromise = Promise.allSettled(
      observations.map((observation) => observation.close()),
    ).then(() => undefined);
    return this.closePromise;
  }
}

function createObserverMetrics(): ObserverMetrics {
  return {
    reconciliationCount: 0,
    scopedReconciliationCount: 0,
    fullReconciliationCount: 0,
    reconciliationFailureCount: 0,
    observerFailureCount: 0,
    directoryLimitFailureCount: 0,
    nativeEventCount: 0,
    nativeChangeEventCount: 0,
    nativeRenameEventCount: 0,
    nativePathlessEventCount: 0,
    nativeClassificationCount: 0,
    nativeShallowScanCount: 0,
    nativeUnchangedChangeEventCount: 0,
    nativeIgnoredEventCount: 0,
    lastReconciliationDurationMs: 0,
    maxReconciliationDurationMs: 0,
  };
}

function emptyDiagnostics(): FileObserverDiagnostics {
  return {
    activeObservationCount: 0,
    nativeHandleCount: 0,
    nativeTrackedFileCount: 0,
    pendingEventCount: 0,
    pendingReconciliationWorkCount: 0,
    pendingClassificationCount: 0,
    reconciliationInFlightCount: 0,
    ...createObserverMetrics(),
    ignoredEventRoots: [],
  };
}
