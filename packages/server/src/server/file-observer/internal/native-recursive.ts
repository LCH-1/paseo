import { type Dirent, type Stats, watch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  type BackendDiagnostics,
  type ObservationBackend,
  type ObservationHost,
  SIGNATURE_BASELINE_READ_MARGIN_MS,
} from "./contracts.js";
import type { ObserverPaths } from "./paths.js";
import { isMissingPathError, toError } from "./paths.js";
import { getSharedNativeWatchRegistry, type NativeWatchRegistry } from "./watch-registry.js";

const MAX_TRACKED_ENTRIES = 250_000;
// fs.stat runs on the libuv threadpool, which is four threads and shared by the
// whole daemon. One stat per native event pins it and unrelated filesystem work
// stalls. Beyond the queue bound, fall back to a directory scan, which finds the
// same paths at a fraction of the cost.
const MAX_CONCURRENT_CLASSIFICATIONS = 32;
const MAX_QUEUED_CLASSIFICATIONS = 2_048;
const AUDIT_QUIET_MS = 500;
const AUDIT_MAX_DIRTY_MS = 5_000;
const OPTIONAL_AUDIT_QUIET_MS = 8_000;
const OPTIONAL_AUDIT_MAX_DIRTY_MS = 8_000;
const FULL_AUDIT_QUIET_MS = 30_000;
const FULL_AUDIT_MIN_INTERVAL_MS = 30_000;
const FULL_AUDIT_MAX_DIRTY_MS = 5 * 60_000;
// Windows reports a last-access time update as a change. NTFS commits access
// times at most once an hour per entry, so merely reading a file or listing a
// directory announces a change that changed nothing, and each one fanned out
// into Git refreshes and audits. A change whose stat signature matches the one
// already announced is dropped. A signature taken within this window of its
// own modification is not trusted: another write in the same timestamp tick
// would leave it identical (the racy case Git handles the same way).
const CHANGE_SIGNATURE_RACY_WINDOW_MS = 3_000;
// Bounds memory per watched root, least recently reported first. An entry costs about 700 bytes
// with Windows paths (the joined path string dominates), so a full root holds about 0.7 MB; every
// watched working tree and Git directory has its own. The paths that keep reporting (Git metadata,
// files an agent keeps rereading) stay; an evicted path costs one extra announced change.
const MAX_CHANGE_SIGNATURES = 1_024;
// Windows: once ignored directories directly below a root have dropped this many native events,
// the root stops being watched recursively. ReadDirectoryChangesW reports the whole subtree and
// the kernel pays for each event (about 0.3 ms and 50 I/O operations, measured) before JavaScript
// can drop it, so a dependency install under node_modules costs CPU however early it is filtered.
// Counting first keeps a root whose ignored directories stay quiet on its single handle.
const SPLIT_WATCH_AFTER_IGNORED_EVENTS = 1_000;
// Handles a split root may hold. A root with more kept directories goes back to one recursive watch.
const MAX_SPLIT_WATCHES = 128;
// A watch replaced by another stays open this long, and through two more polls of the event loop.
// Windows hands a watch's reports over only when the loop polls, and closing the handle discards
// what it had read but not handed over: a change made just before the replacement opened, which
// only the old watch saw, would never be reported. A scan cannot make up for it: it finds new and
// removed names, not a file changed in place.
const WATCH_HANDOVER_MS = 100;

interface DirectoryEntry {
  directories: Set<string>;
  files: Set<string>;
}

interface Inventory {
  directories: Set<string>;
  entries: Map<string, DirectoryEntry>;
  files: Set<string>;
}

type WatchDirectory = (
  directory: string,
  listener: (eventType: string, filename: string | null) => void,
  options?: { recursive: boolean },
) => {
  close(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
};

type DirectoryWatch = ReturnType<WatchDirectory>;

const watchDirectory: WatchDirectory = (directory, listener, options) =>
  watch(directory, { recursive: options?.recursive ?? true }, listener);

export interface NativeRecursiveOptions {
  /**
   * Drop a change on a known path whose stat signature has not moved since the
   * last event announced for it. On by default on Windows, where access-time
   * updates arrive as changes; FSEvents does not report them.
   */
  filterUnchangedChanges?: boolean;
  /** Decides the filter's default; the platform the daemon runs on unless a test says otherwise. */
  platform?: NodeJS.Platform;
  maxChangeSignatures?: number;
  now?: () => number;
  /**
   * How many native events ignored directories directly below the root may drop before the root
   * is watched on its own and each kept directory below it recursively. 0 splits once the initial
   * inventory is taken; Infinity never splits. Windows only by default: elsewhere it is Infinity.
   */
  splitWatchAfterIgnoredEvents?: number;
  maxSplitWatches?: number;
  /** Where this backend records its watches and learns of the others'; shared by the process. */
  watchRegistry?: NativeWatchRegistry;
}

interface SubWatch {
  directory: string;
  handle: DirectoryWatch | null;
  closed: boolean;
  /** Set once replaced: ends its handover and closes it. */
  retired: (() => void) | null;
}

interface ChangeSignature {
  value: string;
  racy: boolean;
}

interface StatJob {
  path: string;
  run: () => Promise<void>;
}

export function createNativeRecursiveBackend(
  host: ObservationHost,
  paths: ObserverPaths,
  observe: WatchDirectory = watchDirectory,
  options: NativeRecursiveOptions = {},
): ObservationBackend {
  return new NativeRecursiveBackend(host, paths, observe, options);
}

class NativeRecursiveBackend implements ObservationBackend {
  private watcher: DirectoryWatch | null = null;
  // The recursive root watch, kept open while a split attaches its own watches so that no change
  // goes unwatched in between.
  private retiringWatcher: DirectoryWatch | null = null;
  private splitWatch = false;
  private splitRequested = false;
  private splitDisabled = false;
  private rootLevelIgnoredEventCount = 0;
  // Keyed by ObserverPaths.key: one recursive watch per kept directory directly below the root.
  private readonly subWatches = new Map<string, SubWatch>();
  // Kept directories the root reported renamed: their handle may follow a directory moved away.
  private readonly suspectSubWatches = new Set<string>();
  // Replaced watches still reporting what they read before their replacements opened, by closer.
  private readonly handovers = new Set<() => void>();
  private splitSyncTail: Promise<void> = Promise.resolve();
  private queuedSplitSync: Promise<void> | null = null;
  private readonly watchRegistry: NativeWatchRegistry;
  private stopSplitLockChecks: (() => void) | null = null;
  private splitLockCheckQueued = false;
  private files = new Set<string>();
  // Files classified before their parent directory has an entries bucket.
  // walkSubtree can only reach files through that bucket, so these stay
  // tracked directly until a scoped audit builds the bucket and adopts them.
  // Bounded by every file classified within one full-audit window (up to
  // FULL_AUDIT_MAX_DIRTY_MS, 5 minutes) whose parent never got a bucket, not
  // by the size of the tracked set.
  private orphanFiles = new Set<string>();
  private directories = new Set<string>();
  private entries = new Map<string, DirectoryEntry>();
  private readonly classifications = new Set<Promise<void>>();
  private readonly classificationQueue: StatJob[] = [];
  // Last stat signature announced to consumers per path. Entries for deleted
  // paths are harmless: a recreated file has a new identity and change time.
  private readonly changeSignatures = new Map<string, ChangeSignature>();
  private readonly filterUnchangedChanges: boolean;
  private readonly splitWatchAfterIgnoredEvents: number;
  private readonly maxSplitWatches: number;
  private readonly maxChangeSignatures: number;
  private readonly now: () => number;
  private readonly localScopes = new Set<string>();
  private readonly changeScopes = new Set<string>();
  private readonly recursiveScopes = new Set<string>();
  // Kept directories watched again after a stretch with no watch of their own. A scan finds new and
  // removed names only, and a file there may have changed in place, or been deleted (and announced
  // so) and written again under the same name: the next scan of each announces every file it finds.
  private readonly announceScopes = new Set<string>();
  private reconcileTail: Promise<void> = Promise.resolve();
  private queueDepth = 0;
  private inFlight = false;
  private auditTimer: NodeJS.Timeout | null = null;
  private fullAuditTimer: NodeJS.Timeout | null = null;
  private fullAuditRequested = false;
  private auditDirty = false;
  private auditDirtySince: number | null = null;
  private auditLastDirtyAt: number | null = null;
  private auditQueued = false;
  private auditRunning = false;
  private safetyAuditPending = false;
  private safetyAuditDirtySince: number | null = null;
  private safetyAuditLastDirtyAt: number | null = null;
  private lastFullAuditAt = Number.NEGATIVE_INFINITY;
  private generation = 0;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly host: ObservationHost,
    private readonly paths: ObserverPaths,
    private readonly observe: WatchDirectory,
    options: NativeRecursiveOptions,
  ) {
    const windows = (options.platform ?? process.platform) === "win32";
    this.filterUnchangedChanges = options.filterUnchangedChanges ?? windows;
    this.splitWatchAfterIgnoredEvents =
      options.splitWatchAfterIgnoredEvents ??
      (windows ? SPLIT_WATCH_AFTER_IGNORED_EVENTS : Number.POSITIVE_INFINITY);
    this.maxSplitWatches = options.maxSplitWatches ?? MAX_SPLIT_WATCHES;
    this.maxChangeSignatures = options.maxChangeSignatures ?? MAX_CHANGE_SIGNATURES;
    this.now = options.now ?? Date.now;
    this.watchRegistry = options.watchRegistry ?? getSharedNativeWatchRegistry();
  }

  async start(): Promise<void> {
    // Before the watch: whatever changes after this has to come back different.
    const baseline = await this.takeSignatureBaseline();
    if (Number.isFinite(this.splitWatchAfterIgnoredEvents)) {
      this.stopSplitLockChecks = this.watchRegistry.onRelease(this, () => this.checkSplitLock());
    }
    this.watcher = this.openRootWatch(true);
    this.fullAuditRequested = true;
    this.auditQueued = true;
    await Promise.all([
      this.enqueueAudit(false, this.generation),
      this.reportChangesSinceRead(baseline),
    ]);
    if (this.splitWatchAfterIgnoredEvents <= 0) await this.enterSplitWatch();
  }

  async updateIgnore(): Promise<void> {
    this.discardIgnoredClassifications();
    const inFlight = [...this.classifications];
    this.generation += 1;
    // Watch what the new list keeps before the full audit below reads it.
    if (this.splitWatch) await this.syncSplitWatches();
    this.cancelAudits();
    this.fullAuditRequested = true;
    this.auditQueued = true;
    await this.enqueueAudit(true, this.generation);
    await Promise.allSettled(inFlight);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopSplitLockChecks?.();
    this.stopSplitLockChecks = null;
    this.cancelAudits();
    this.closeWatches();
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  getDiagnostics(): BackendDiagnostics {
    return {
      nativeHandleCount:
        Number(this.watcher !== null) +
        Number(this.retiringWatcher !== null) +
        this.subWatches.size +
        this.handovers.size,
      nativeTrackedFileCount: this.files.size,
      pendingReconciliationWorkCount:
        this.localScopes.size +
        this.changeScopes.size +
        this.recursiveScopes.size +
        this.classifications.size +
        this.classificationQueue.length +
        this.queueDepth +
        Number(this.auditTimer !== null || this.auditQueued || this.auditDirty),
      pendingClassificationCount: this.classifications.size + this.classificationQueue.length,
      reconciliationInFlight: this.inFlight,
      splitWatch: this.splitWatch,
      handingOverWatchCount: this.handovers.size,
    };
  }

  private closeWatches(): void {
    this.watcher?.close();
    this.watcher = null;
    this.retiringWatcher?.close();
    this.retiringWatcher = null;
    for (const [key, subWatch] of this.subWatches) this.detachSubWatch(key, subWatch);
    this.suspectSubWatches.clear();
    for (const close of this.handovers) close();
  }

  /**
   * Closes a replaced watch once what it read before its replacement opened has come in. Returns
   * what closes it sooner.
   */
  private handOver(close: () => void): () => void {
    if (!this.host.isActive()) {
      close();
      return () => {};
    }
    const finish = (): void => {
      if (this.handovers.delete(finish)) close();
    };
    this.handovers.add(finish);
    // The timer fires before the loop polls; each immediate runs after one more poll.
    const timer = setTimeout(() => setImmediate(() => setImmediate(finish)), WATCH_HANDOVER_MS);
    timer.unref();
    return finish;
  }

  private async finishClose(): Promise<void> {
    await this.reconcileTail;
    await this.splitSyncTail;
    this.classificationQueue.length = 0;
    await Promise.allSettled(this.classifications);
    this.closeWatches();
    this.files.clear();
    this.orphanFiles.clear();
    this.directories.clear();
    this.entries.clear();
    this.changeSignatures.clear();
  }

  /** Opens a watch on the root, recorded in the registry until it closes. */
  private openRootWatch(recursive: boolean): DirectoryWatch {
    const root = this.host.root;
    let closed = false;
    const handle = this.observe(
      root,
      (eventType, filename) => {
        // A replaced watch reports until it closes (see handOver), not what it read before that.
        if (closed) return;
        this.onNativeEvent(root, eventType, filename);
      },
      { recursive },
    );
    const release = this.watchRegistry.hold(this, root);
    const watcher: DirectoryWatch = {
      close: () => {
        if (closed) return;
        closed = true;
        handle.close();
        release();
      },
      on: (event, onError) => handle.on(event, onError),
    };
    watcher.on("error", (error) => {
      if (this.host.isActive()) this.host.fail(toError(error));
    });
    return watcher;
  }

  private onNativeEvent(base: string, eventType: string, filename: string | null): void {
    if (!this.host.isActive()) return;
    this.host.metrics.nativeEventCount += 1;
    if (!filename) {
      this.host.metrics.nativePathlessEventCount += 1;
      this.host.queueEvent("update", base);
      // Lost events below `base`. A root scan is shallow; the safety audit it arms covers the rest.
      this.requestAudit(base, base !== this.host.root);
      // What the root lost may have named a new kept directory, and only a sync watches one.
      if (this.splitWatch && base === this.host.root) this.scheduleSplitSync();
      return;
    }
    const path = resolve(base, filename.toString());
    const ignoredRoot = this.ignoredRootOf(path);
    if (ignoredRoot !== null) {
      this.noteIgnoredEvent(ignoredRoot);
      return;
    }
    if (this.splitWatch && eventType !== "change" && this.isRootEntry(path)) {
      this.noteRootEntryRenamed(path);
    }
    const scope = path === this.host.root ? this.host.root : dirname(path);
    const knownDirectory = this.directories.has(path);
    if (eventType === "change") {
      this.host.metrics.nativeChangeEventCount += 1;
      if (knownDirectory || this.files.has(path)) {
        if (this.filterUnchangedChanges) this.verifyChange(path, scope, knownDirectory);
        else this.acceptChange(path, scope, knownDirectory);
        return;
      }
      // A coalesced creation can arrive only as a change. Classify unknown
      // paths so later deletion scans can find them in the inventory.
      this.requestChangeAudit(scope);
      this.host.queueEvent("update", path);
    } else {
      this.requestChangeAudit(scope);
      this.host.metrics.nativeRenameEventCount += 1;
      if (knownDirectory) this.requestAudit(scope);
    }
    this.classify(path, (isDirectory) => {
      if (!isDirectory) {
        const entry = this.entries.get(scope);
        if (entry) {
          // Remember files as soon as we announce them. A coalesced delete must
          // still be found by the next audit, even before the first directory scan.
          this.files.add(path);
          entry.files.add(path);
        } else {
          // No inventory for the parent yet. runClassification already
          // announced this as a create, so it must stay findable for a
          // matching delete: track it directly until a scoped audit builds
          // the bucket and adopts it (see orphanFiles above).
          this.files.add(path);
          this.orphanFiles.add(path);
          this.requestAudit(scope);
        }
        return;
      }
      if (knownDirectory) this.requestAudit(path, true);
      else this.requestAudit(scope);
    });
  }

  private ignoredRootOf(path: string): string | null {
    if (this.host.ignoredRootOf) return this.host.ignoredRootOf(path);
    return this.host.isIgnored(path) ? path : null;
  }

  private noteIgnoredEvent(ignoredRoot: string): void {
    this.host.metrics.nativeIgnoredEventCount += 1;
    this.host.noteIgnoredEvent?.(ignoredRoot);
    if (this.splitWatch || this.splitRequested || this.splitDisabled) return;
    if (!this.isRootEntry(ignoredRoot)) return;
    this.rootLevelIgnoredEventCount += 1;
    if (this.rootLevelIgnoredEventCount < this.splitWatchAfterIgnoredEvents) return;
    this.splitRequested = true;
    // Not from inside the native callback: the events queued behind this one still arrive there.
    setImmediate(() => {
      void this.enterSplitWatch().catch((error: unknown) => {
        if (this.host.isActive()) this.host.fail(toError(error));
      });
    });
  }

  private isRootEntry(path: string): boolean {
    return this.paths.key(dirname(path)) === this.paths.key(this.host.root);
  }

  /**
   * Stops watching the root recursively. The root keeps a watch of its own for its direct entries,
   * and each directory directly below it that the ignore list keeps gets a recursive watch, so the
   * ignored ones (node_modules, build output, Git objects) cost the kernel nothing at all.
   */
  private async enterSplitWatch(): Promise<void> {
    if (this.splitWatch || this.splitDisabled || !this.host.isActive()) return;
    if (!this.splitLocksNothingNew()) {
      // Counted afresh: by the next count another watch may hold the root already.
      this.splitRequested = false;
      this.rootLevelIgnoredEventCount = 0;
      return;
    }
    this.splitWatch = true;
    this.retiringWatcher = this.watcher;
    this.watcher = this.openRootWatch(false);
    await this.syncSplitWatches();
    // Every kept directory has a watch of its own now (or the split was given up, and the
    // recursive watch took over again). What only the recursive watch saw before then still has
    // to come in.
    const recursive = this.retiringWatcher;
    this.retiringWatcher = null;
    if (recursive) this.handOver(() => recursive.close());
  }

  /**
   * Windows keeps a directory from being renamed or moved while a handle is open on anything below
   * it. A recursive watch holds the root alone, which leaves the root free to move; a split holds
   * each kept directory, which would lock the root itself (a linked worktree that `git worktree
   * move` or Explorer could no longer move). So a root is split only where that locks nothing new:
   * another watch below it holds it already (a checkout whose .git directory is watched), or it is
   * a checkout's .git directory, which nothing renames in use and whose own watch is what locks
   * the checkout around it.
   */
  private splitLocksNothingNew(): boolean {
    const root = this.host.root;
    return this.paths.key(basename(root)) === ".git" || this.watchRegistry.isHeldBelow(root, this);
  }

  /** Another watch closed: if it was what held a split root, the split must not hold it instead. */
  private checkSplitLock(): void {
    if (!this.splitWatch || this.splitLockCheckQueued) return;
    this.splitLockCheckQueued = true;
    // After whatever closed it has opened its replacement (a watch reopened, a split left).
    setImmediate(() => {
      this.splitLockCheckQueued = false;
      if (!this.splitWatch || !this.host.isActive() || this.splitLocksNothingNew()) return;
      this.leaveSplitWatch(false);
    });
  }

  /**
   * Back to one recursive watch: it opens before the split ones close, and they report until it has
   * taken over, so nothing goes unwatched or unreported. For good when the split could not keep up
   * with its directories (it is never worse than no split); otherwise counting starts over, for
   * when another watch holds the root again.
   */
  private leaveSplitWatch(permanently: boolean): void {
    if (!this.splitWatch) return;
    this.splitWatch = false;
    if (permanently) {
      this.splitDisabled = true;
    } else {
      this.splitRequested = false;
      this.rootLevelIgnoredEventCount = 0;
    }
    const split = this.watcher;
    let recursive = this.retiringWatcher;
    this.retiringWatcher = null;
    if (!recursive && this.host.isActive()) {
      try {
        recursive = this.openRootWatch(true);
      } catch (error) {
        // Without it nothing outside the kept directories is watched any more. The failed
        // observation closes the split watches, and its subscriber falls back to polling.
        this.host.fail(toError(error));
        return;
      }
    }
    this.watcher = recursive;
    if (split) this.handOver(() => split.close());
    for (const [key, subWatch] of this.subWatches) this.retireSubWatch(key, subWatch);
    this.suspectSubWatches.clear();
  }

  /** Brings the watches of a split root in line with the directories directly below it. */
  private syncSplitWatches(): Promise<void> {
    if (this.queuedSplitSync) return this.queuedSplitSync;
    const run = this.splitSyncTail.then(() => {
      this.queuedSplitSync = null;
      return this.runSplitSync();
    });
    this.queuedSplitSync = run;
    this.splitSyncTail = run.catch(() => undefined);
    return run;
  }

  private scheduleSplitSync(): void {
    void this.syncSplitWatches().catch((error: unknown) => {
      if (this.host.isActive()) this.host.fail(toError(error));
    });
  }

  /** A kept directory a scan of a split root found with no watch of its own (its report was lost). */
  private watchFoundDirectories(directories: Iterable<string>): void {
    if (!this.splitWatch) return;
    for (const directory of directories) {
      if (this.subWatches.has(this.paths.key(directory))) continue;
      this.scheduleSplitSync();
      return;
    }
  }

  /** The directories directly below the root that the ignore list keeps, by key; null if unlisted. */
  private async listKeptDirectories(): Promise<Map<string, string> | null> {
    const root = this.host.root;
    let children: Dirent[];
    try {
      children = await readdir(root, { withFileTypes: true });
    } catch (error) {
      // A vanished root is the audit's to report; anything else, the recursive watch handles.
      if (!isMissingPathError(error)) this.leaveSplitWatch(true);
      return null;
    }
    const kept = new Map<string, string>();
    for (const child of children) {
      // Junctions and links are entries, not directories, here as in every scan.
      if (!child.isDirectory()) continue;
      const path = join(root, child.name);
      if (!this.host.isIgnored(path)) kept.set(this.paths.key(path), path);
    }
    return kept;
  }

  private async runSplitSync(): Promise<void> {
    if (!this.splitWatch || !this.host.isActive()) return;
    const root = this.host.root;
    const kept = await this.listKeptDirectories();
    if (!kept || !this.splitWatch || !this.host.isActive()) return;
    if (kept.size > this.maxSplitWatches) {
      this.leaveSplitWatch(true);
      return;
    }
    for (const [key, subWatch] of this.subWatches) {
      // Removed, renamed away, or ignored now. The root's own events and audit report the entries.
      if (!kept.has(key)) this.detachSubWatch(key, subWatch);
    }
    // While the recursive root watch is still open it covers every directory being attached.
    const covered = this.retiringWatcher !== null;
    let attached = false;
    for (const [key, directory] of kept) {
      const current = this.subWatches.get(key);
      const suspect = this.suspectSubWatches.delete(key);
      if (current && !suspect) continue;
      let subWatch: SubWatch | null;
      try {
        subWatch = this.attachSubWatch(key, directory);
      } catch {
        // Out of handles or refused: the recursive watch never needed more than one.
        this.leaveSplitWatch(true);
        return;
      }
      if (!subWatch) continue;
      // The fresh handle is open before the old one closes, and the old one reports until then:
      // it was the only watch on this name, even if it may follow a directory moved elsewhere.
      if (current) this.retireSubWatch(key, current);
      this.subWatches.set(key, subWatch);
      if (covered) continue;
      // Entries written before this watch opened went unreported: scan for them, and announce the
      // ones the inventory already lists, which the scan cannot tell apart from unchanged. This
      // finds them in a directory the inventory knows; the root scan below finds one it does not
      // know whole.
      this.announceScopes.add(directory);
      this.requestAudit(directory, true);
      attached = true;
    }
    this.suspectSubWatches.clear();
    if (attached) this.requestAudit(root);
  }

  private attachSubWatch(key: string, directory: string): SubWatch | null {
    const subWatch: SubWatch = { directory, handle: null, closed: false, retired: null };
    try {
      subWatch.handle = this.observe(
        directory,
        (eventType, filename) => this.onSubWatchEvent(key, subWatch, eventType, filename),
        { recursive: true },
      );
    } catch (error) {
      // Gone again before the watch opened; the next sync sees what is there.
      if (isMissingPathError(error) || this.paths.isExpectedWatchDisappearance(error)) return null;
      throw error;
    }
    subWatch.handle.on("error", (error) => {
      if (subWatch.closed || !this.host.isActive()) return;
      // On its way out anyway: its replacement covers everything since it opened.
      if (subWatch.retired) {
        subWatch.retired();
        return;
      }
      if (this.paths.isExpectedWatchDisappearance(error)) {
        this.dropSubWatch(key, subWatch);
        return;
      }
      this.host.fail(toError(error));
    });
    return subWatch;
  }

  private onSubWatchEvent(
    key: string,
    subWatch: SubWatch,
    eventType: string,
    filename: string | null,
  ): void {
    if (subWatch.closed || !this.host.isActive()) return;
    if (filename && isAbsolute(filename.toString())) {
      // Windows names the watched directory itself, by its absolute path and over and over until
      // the handle closes, once that directory is deleted or moved away.
      this.host.metrics.nativeEventCount += 1;
      // A replaced watch has nothing more to hand over.
      if (subWatch.retired) subWatch.retired();
      else this.dropSubWatch(key, subWatch);
      return;
    }
    this.onNativeEvent(subWatch.directory, eventType, filename);
  }

  /** A kept directory's watch lost its directory: let the root audit and a sync find out why. */
  private dropSubWatch(key: string, subWatch: SubWatch): void {
    this.detachSubWatch(key, subWatch);
    this.requestAudit(this.host.root);
    this.scheduleSplitSync();
  }

  private detachSubWatch(key: string, subWatch: SubWatch): void {
    this.closeSubWatch(subWatch);
    if (this.subWatches.get(key) === subWatch) this.subWatches.delete(key);
  }

  /** Like detachSubWatch, but the watch reports until what it read so far has come in. */
  private retireSubWatch(key: string, subWatch: SubWatch): void {
    if (this.subWatches.get(key) === subWatch) this.subWatches.delete(key);
    subWatch.retired = this.handOver(() => this.closeSubWatch(subWatch));
  }

  private closeSubWatch(subWatch: SubWatch): void {
    if (subWatch.closed) return;
    subWatch.closed = true;
    subWatch.handle?.close();
  }

  private noteRootEntryRenamed(path: string): void {
    const key = this.paths.key(path);
    if (this.subWatches.has(key)) this.suspectSubWatches.add(key);
    this.scheduleSplitSync();
  }

  private enqueueAudit(emitDiff: boolean, generation: number): Promise<void> {
    this.queueDepth += 1;
    const result = this.reconcileTail
      .then(() => this.runAudit(emitDiff, generation))
      .finally(() => {
        this.queueDepth -= 1;
      });
    this.reconcileTail = result.catch(() => undefined);
    return result;
  }

  private async runAudit(emitDiff: boolean, generation: number): Promise<void> {
    this.auditQueued = false;
    if (!this.canCommit(generation)) return;
    const fullAudit = this.fullAuditRequested;
    const localScopes = [...this.localScopes];
    const changeScopes = [...this.changeScopes];
    const recursiveScopes = [...this.recursiveScopes];
    const announceScopes = [...this.announceScopes];
    this.fullAuditRequested = false;
    this.localScopes.clear();
    this.changeScopes.clear();
    this.recursiveScopes.clear();
    this.announceScopes.clear();
    if (fullAudit) this.clearSafetyAudit();
    this.auditRunning = true;
    this.auditDirty = false;
    this.auditDirtySince = null;
    this.auditLastDirtyAt = null;
    this.inFlight = true;
    const startedAt = performance.now();
    try {
      if (fullAudit) {
        const next = await this.scanTree(this.host.root);
        if (!this.canCommit(generation)) return;
        if (emitDiff) {
          this.queueDiff(next.files, this.files);
          this.queueRemovedDirectories(next.directories, this.directories);
          this.announceKnownFiles(announceScopes, next.files, this.files);
        }
        this.replaceInventory(next);
        this.watchFoundDirectories(next.entries.get(this.host.root)?.directories ?? []);
        this.lastFullAuditAt = performance.now();
        this.host.metrics.fullReconciliationCount += 1;
      } else {
        await this.reconcileScopes(
          localScopes,
          changeScopes,
          recursiveScopes,
          new Set(announceScopes),
          generation,
        );
        this.host.metrics.scopedReconciliationCount += 1;
      }
    } catch (error) {
      this.host.metrics.reconciliationFailureCount += 1;
      throw error;
    } finally {
      const durationMs = performance.now() - startedAt;
      this.host.metrics.reconciliationCount += 1;
      this.host.metrics.lastReconciliationDurationMs = durationMs;
      this.host.metrics.maxReconciliationDurationMs = Math.max(
        this.host.metrics.maxReconciliationDurationMs,
        durationMs,
      );
      this.inFlight = false;
      this.auditRunning = false;
      // Superseded (an ignore update): the audit that replaces it announces them.
      if (!this.canCommit(generation)) {
        for (const scope of announceScopes) this.announceScopes.add(scope);
      }
      if (this.safetyAuditPending && this.host.isActive()) this.scheduleFullAudit();
      if (this.auditDirty && this.host.isActive()) this.scheduleAudit();
    }
  }

  private async scanTree(root: string): Promise<Inventory> {
    const files = new Set<string>();
    const directories = new Set<string>();
    const entries = new Map<string, DirectoryEntry>();
    const pending = [root];
    while (pending.length > 0 && this.host.isActive()) {
      const directory = pending.pop();
      if (!directory) continue;
      let children: Dirent[];
      try {
        children = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isMissingPathError(error) && !this.host.isActive()) {
          return { directories, entries, files };
        }
        if (!isMissingPathError(error) || directory === this.host.root) throw error;
        continue;
      }
      directories.add(directory);
      this.assertWithinLimit(files.size + directories.size);
      const entry: DirectoryEntry = { directories: new Set(), files: new Set() };
      for (const child of children) {
        const path = join(directory, child.name);
        if (this.host.isIgnored(path)) continue;
        if (child.isDirectory()) {
          entry.directories.add(path);
          pending.push(path);
        } else {
          entry.files.add(path);
          files.add(path);
          this.assertWithinLimit(files.size + directories.size);
        }
      }
      entries.set(directory, entry);
    }
    return { directories, entries, files };
  }

  private async reconcileScopes(
    localScopes: string[],
    changeScopes: string[],
    recursiveScopes: string[],
    announceScopes: Set<string>,
    generation: number,
  ): Promise<void> {
    const forcedLocalScopes = new Set(localScopes);
    const forcedRecursiveScopes = this.paths.collapse(recursiveScopes);
    for (const directory of new Set(localScopes)) {
      await this.reconcileDirectory(directory, generation);
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
    for (const directory of new Set(recursiveScopes)) {
      await this.reconcileSubtree(directory, generation, announceScopes.has(directory));
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
    // Parent scans are shallow, so a queued parent cannot cover its children.
    for (const directory of new Set(changeScopes)) {
      const alreadyCovered =
        forcedLocalScopes.has(directory) ||
        forcedRecursiveScopes.some((scope) => this.host.isPathInside(scope, directory));
      if (alreadyCovered) continue;
      await this.reconcileDirectory(directory, generation);
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
  }

  private async reconcileDirectory(directory: string, generation: number): Promise<void> {
    if (this.host.isIgnored(directory)) {
      this.removeSubtree(directory, false);
      return;
    }
    if (directory !== this.host.root && !this.directories.has(directory)) {
      await this.reconcileUnknownSubtree(directory, generation);
      return;
    }
    const next = await this.readDirectory(directory);
    if (!this.canCommit(generation)) return;
    if (!next) {
      this.removeSubtree(directory, true);
      return;
    }
    const previous = this.entries.get(directory) ?? {
      directories: new Set<string>(),
      files: new Set<string>(),
    };
    for (const path of previous.files) {
      if (!next.files.has(path)) {
        this.files.delete(path);
        this.host.queueEvent("delete", path);
      }
    }
    for (const path of previous.directories) {
      if (!next.directories.has(path)) this.removeSubtree(path, true);
    }
    for (const path of next.files) {
      this.orphanFiles.delete(path);
      if (!previous.files.has(path)) {
        this.files.add(path);
        this.host.queueEvent("create", path);
      }
    }
    for (const path of next.directories) {
      if (previous.directories.has(path)) continue;
      const inventory = await this.scanTree(path);
      if (!this.canCommit(generation)) return;
      if (!inventory.directories.has(path)) {
        next.directories.delete(path);
        continue;
      }
      this.mergeInventory(inventory, true);
    }
    this.directories.add(directory);
    this.entries.set(directory, next);
    this.assertWithinLimit(this.files.size + this.directories.size);
    if (directory === this.host.root) this.watchFoundDirectories(next.directories);
  }

  private async reconcileUnknownSubtree(directory: string, generation: number): Promise<void> {
    const inventory = await this.scanTree(directory);
    if (!this.canCommit(generation)) return;
    if (!inventory.directories.has(directory)) {
      this.removeSubtree(directory, true);
      return;
    }
    this.entries.get(dirname(directory))?.directories.add(directory);
    this.mergeInventory(inventory, true);
  }

  private async readDirectory(directory: string): Promise<DirectoryEntry | null> {
    this.host.metrics.nativeShallowScanCount += 1;
    let children: Dirent[];
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!isMissingPathError(error) || directory === this.host.root) throw error;
      return null;
    }
    const entry: DirectoryEntry = { directories: new Set(), files: new Set() };
    for (const child of children) {
      const path = join(directory, child.name);
      if (this.host.isIgnored(path)) continue;
      if (child.isDirectory()) entry.directories.add(path);
      else entry.files.add(path);
    }
    return entry;
  }

  private async reconcileSubtree(
    directory: string,
    generation: number,
    announceKnown = false,
  ): Promise<void> {
    if (!this.directories.has(directory) || this.host.isIgnored(directory)) return;
    const inventory = await this.scanTree(directory);
    if (!this.canCommit(generation)) return;
    const previousFiles = new Set<string>();
    for (const tracked of this.walkSubtree(directory)) {
      const entry = this.entries.get(tracked);
      if (!entry) continue;
      for (const file of entry.files) previousFiles.add(file);
    }
    this.queueDiff(inventory.files, previousFiles);
    if (announceKnown) this.announceKnownFiles([directory], inventory.files, previousFiles);
    this.queueRemovedDirectories(inventory.directories, this.walkSubtree(directory));
    this.removeSubtree(directory, false);
    // removeSubtree unlinks `directory` from its own parent's directories set
    // as part of tearing down the old subtree. Mirror reconcileUnknownSubtree
    // and re-link it, guarded on the directory still existing -- it can
    // vanish between the `this.directories.has` check above and this scan --
    // or walkSubtree can no longer reach anything under it from the root.
    if (inventory.directories.has(directory)) {
      this.entries.get(dirname(directory))?.directories.add(directory);
    }
    this.mergeInventory(inventory, false);
  }

  private queueDiff(nextFiles: Set<string>, previousFiles: Set<string>): void {
    for (const path of nextFiles) {
      if (!previousFiles.has(path)) this.host.queueEvent("create", path);
    }
    for (const path of previousFiles) {
      if (!nextFiles.has(path)) this.host.queueEvent("delete", path);
    }
  }

  /** Announces as changed each file below one of `scopes` that a scan found and already knew. */
  private announceKnownFiles(
    scopes: string[],
    nextFiles: Set<string>,
    previousFiles: Set<string>,
  ): void {
    if (scopes.length === 0) return;
    for (const path of nextFiles) {
      if (!previousFiles.has(path)) continue;
      if (scopes.some((scope) => this.host.isPathInside(scope, path))) {
        this.host.queueEvent("update", path);
      }
    }
  }

  private queueRemovedDirectories(next: Set<string>, previous: Iterable<string>): void {
    for (const directory of previous) {
      if (!next.has(directory)) this.host.queueEvent("delete", directory);
    }
  }

  private replaceInventory(inventory: Inventory): void {
    this.files = inventory.files;
    // A full scan gives every existing file a directory-index home.
    this.orphanFiles.clear();
    this.directories = inventory.directories;
    this.entries = inventory.entries;
  }

  private mergeInventory(inventory: Inventory, emitCreates: boolean): void {
    for (const directory of inventory.directories) this.directories.add(directory);
    for (const [directory, entry] of inventory.entries) this.entries.set(directory, entry);
    for (const path of inventory.files) {
      this.orphanFiles.delete(path);
      const added = !this.files.has(path);
      this.files.add(path);
      if (emitCreates && added) this.host.queueEvent("create", path);
    }
    this.assertWithinLimit(this.files.size + this.directories.size);
  }

  // Depends on the invariant that every tracked directory has an `entries`
  // bucket, and that `this.directories` and `this.entries` are written and
  // cleared together. A root with no bucket yields nothing here, which makes
  // `removeSubtree` a near no-op for that root — it deletes nothing from
  // `entries`/`directories` and only cleans up matching `orphanFiles` — so
  // nothing enforces the invariant beyond this comment.
  private *walkSubtree(root: string): Generator<string> {
    const stack = [root];
    while (stack.length > 0) {
      const directory = stack.pop();
      if (directory === undefined) continue;
      const entry = this.entries.get(directory);
      if (!entry) continue;
      yield directory;
      for (const child of entry.directories) stack.push(child);
    }
  }

  private removeSubtree(root: string, emitDeletes: boolean): void {
    for (const directory of this.walkSubtree(root)) {
      const entry = this.entries.get(directory);
      if (entry) {
        for (const file of entry.files) {
          if (!this.files.delete(file)) continue;
          if (emitDeletes) this.host.queueEvent("delete", file);
        }
        // A native rename can name only a deleted file. The scoped scan still
        // knows its parent disappeared, so report that topology change too.
        if (emitDeletes) this.host.queueEvent("delete", directory);
      }
      this.entries.delete(directory);
      this.directories.delete(directory);
    }
    // Orphaned files have no directory-index home, so walkSubtree cannot
    // find them. This set is bounded by every file classified within one
    // full-audit window (up to FULL_AUDIT_MAX_DIRTY_MS, 5 minutes) whose
    // parent never got a bucket, not by the tracked-set size.
    for (const path of this.orphanFiles) {
      if (!this.host.isPathInside(root, path)) continue;
      this.orphanFiles.delete(path);
      if (this.files.delete(path) && emitDeletes) this.host.queueEvent("delete", path);
    }
    // `root` can be a tracked file rather than a directory.
    if (this.files.delete(root) && emitDeletes) this.host.queueEvent("delete", root);
    const parent = this.entries.get(dirname(root));
    parent?.directories.delete(root);
    parent?.files.delete(root);
  }

  private requestAudit(scope: string, recursive = false): void {
    if (!this.host.isActive()) return;
    if (recursive) this.recursiveScopes.add(scope);
    else this.localScopes.add(scope);
    this.markAuditDirty();
  }

  private requestChangeAudit(scope: string): void {
    if (!this.host.isActive()) return;
    this.changeScopes.add(scope);
    this.markAuditDirty();
  }

  private markAuditDirty(): void {
    this.requestSafetyAudit();
    const now = performance.now();
    this.auditDirty = true;
    this.auditDirtySince ??= now;
    this.auditLastDirtyAt = now;
    if (this.auditQueued || this.auditRunning) return;
    if (this.auditTimer) clearTimeout(this.auditTimer);
    this.auditTimer = null;
    this.scheduleAudit();
  }

  private scheduleAudit(): void {
    if (
      !this.host.isActive() ||
      !this.auditDirty ||
      this.auditQueued ||
      this.auditRunning ||
      this.auditTimer
    ) {
      return;
    }
    const now = performance.now();
    const optionalOnly = this.isOptionalOnly();
    const quietMs = optionalOnly ? OPTIONAL_AUDIT_QUIET_MS : AUDIT_QUIET_MS;
    const maxDirtyMs = optionalOnly ? OPTIONAL_AUDIT_MAX_DIRTY_MS : AUDIT_MAX_DIRTY_MS;
    const deadline = Math.min(
      (this.auditLastDirtyAt ?? now) + quietMs,
      (this.auditDirtySince ?? now) + maxDirtyMs,
    );
    this.auditTimer = setTimeout(() => this.runScheduledAudit(), Math.max(0, deadline - now));
    this.auditTimer.unref();
  }

  private runScheduledAudit(): void {
    this.auditTimer = null;
    if (!this.host.isActive()) return;
    const now = performance.now();
    const optionalOnly = this.isOptionalOnly();
    const quietMs = optionalOnly ? OPTIONAL_AUDIT_QUIET_MS : AUDIT_QUIET_MS;
    const maxDirtyMs = optionalOnly ? OPTIONAL_AUDIT_MAX_DIRTY_MS : AUDIT_MAX_DIRTY_MS;
    const deadline = Math.min(
      (this.auditLastDirtyAt ?? now) + quietMs,
      (this.auditDirtySince ?? now) + maxDirtyMs,
    );
    if (now < deadline) {
      this.scheduleAudit();
      return;
    }
    this.auditQueued = true;
    void this.enqueueAudit(true, this.generation).catch((error: unknown) =>
      this.host.fail(toError(error)),
    );
  }

  private isOptionalOnly(): boolean {
    return (
      !this.fullAuditRequested &&
      this.localScopes.size === 0 &&
      this.recursiveScopes.size === 0 &&
      this.changeScopes.size > 0
    );
  }

  private requestSafetyAudit(): void {
    const now = performance.now();
    this.safetyAuditPending = true;
    this.safetyAuditDirtySince ??= now;
    this.safetyAuditLastDirtyAt = now;
    this.scheduleFullAudit();
  }

  private scheduleFullAudit(): void {
    if (
      !this.host.isActive() ||
      !this.safetyAuditPending ||
      this.auditRunning ||
      this.fullAuditTimer
    ) {
      return;
    }
    const now = performance.now();
    const deadline = this.fullAuditDeadline(now);
    this.fullAuditTimer = setTimeout(
      () => this.runScheduledFullAudit(),
      Math.max(0, deadline - now),
    );
    this.fullAuditTimer.unref();
  }

  private runScheduledFullAudit(): void {
    this.fullAuditTimer = null;
    if (!this.host.isActive() || !this.safetyAuditPending || this.auditRunning) return;
    const now = performance.now();
    if (now < this.fullAuditDeadline(now)) {
      this.scheduleFullAudit();
      return;
    }
    this.safetyAuditPending = false;
    this.fullAuditRequested = true;
    this.auditDirty = true;
    this.auditDirtySince ??= now;
    this.scheduleAudit();
  }

  private fullAuditDeadline(now: number): number {
    const quietDeadline = (this.safetyAuditLastDirtyAt ?? now) + FULL_AUDIT_QUIET_MS;
    const intervalDeadline = this.lastFullAuditAt + FULL_AUDIT_MIN_INTERVAL_MS;
    const starvationDeadline = (this.safetyAuditDirtySince ?? now) + FULL_AUDIT_MAX_DIRTY_MS;
    return Math.min(starvationDeadline, Math.max(intervalDeadline, quietDeadline));
  }

  private clearSafetyAudit(): void {
    this.safetyAuditPending = false;
    this.safetyAuditDirtySince = null;
    this.safetyAuditLastDirtyAt = null;
    if (this.fullAuditTimer) clearTimeout(this.fullAuditTimer);
    this.fullAuditTimer = null;
  }

  private cancelAudits(): void {
    if (this.auditTimer) clearTimeout(this.auditTimer);
    if (this.fullAuditTimer) clearTimeout(this.fullAuditTimer);
    this.auditTimer = null;
    this.fullAuditTimer = null;
    this.localScopes.clear();
    this.changeScopes.clear();
    this.recursiveScopes.clear();
    // announceScopes stay: the full audit an ignore update runs next still owes them.
    this.fullAuditRequested = false;
    this.auditDirty = false;
    this.auditDirtySince = null;
    this.auditLastDirtyAt = null;
    this.safetyAuditPending = false;
    this.safetyAuditDirtySince = null;
    this.safetyAuditLastDirtyAt = null;
  }

  private acceptChange(path: string, scope: string, knownDirectory: boolean): void {
    this.requestChangeAudit(scope);
    this.host.queueEvent("update", path);
    if (knownDirectory) this.requestAudit(path, true);
  }

  private verifyChange(path: string, scope: string, knownDirectory: boolean): void {
    if (this.classificationQueue.length >= MAX_QUEUED_CLASSIFICATIONS) {
      this.acceptChange(path, scope, knownDirectory);
      return;
    }
    this.classificationQueue.push({
      path,
      run: () => this.runChangeVerification(path, scope, knownDirectory),
    });
    this.pumpClassifications();
  }

  private async runChangeVerification(
    path: string,
    scope: string,
    knownDirectory: boolean,
  ): Promise<void> {
    let signature: ChangeSignature | null = null;
    let missing = false;
    try {
      signature = this.signatureOf(await stat(path));
    } catch (error) {
      // Unreadable (a locked file on Windows) is announced and left to the scoped audit.
      missing = isMissingPathError(error);
    }
    if (!this.host.isActive() || this.host.isIgnored(path)) return;
    if (missing) {
      // Gone before the stat. The stat of its removal event may have settled first and announced
      // the delete; an update queued now would merge with it into an update of a missing file.
      // A scan of the parent announces the delete if no removal event did.
      this.rememberSignature(path, null);
      this.requestAudit(scope);
      return;
    }
    const previous = this.changeSignatures.get(path);
    if (signature && previous && !previous.racy && previous.value === signature.value) {
      this.host.metrics.nativeUnchangedChangeEventCount += 1;
      // Keep paths that keep being reported (Git metadata) at the recent end of the bound.
      this.rememberSignature(path, previous);
      return;
    }
    this.rememberSignature(path, signature);
    this.acceptChange(path, scope, knownDirectory);
  }

  /**
   * Takes the stat signature of every baseline path (and what is below a baseline directory),
   * bounded by the signature memory, and returns the paths it took. Missing or unreadable paths
   * have no state to know; their first report goes through as before.
   */
  private async takeSignatureBaseline(): Promise<Set<string>> {
    const taken = new Set<string>();
    if (!this.filterUnchangedChanges) return taken;
    const listed = this.host.signatureBaseline ?? [];
    const pending = [...listed];
    while (pending.length > 0 && taken.size < this.maxChangeSignatures && this.host.isActive()) {
      const batch = pending.splice(0, MAX_CONCURRENT_CLASSIFICATIONS);
      const found = await Promise.all(batch.map((path) => this.statForBaseline(path)));
      for (const entry of found) {
        if (!entry || taken.size >= this.maxChangeSignatures) continue;
        this.rememberSignature(entry.path, this.signatureOf(entry.stats));
        taken.add(entry.path);
        for (const child of entry.children) pending.push(join(entry.path, child));
      }
    }
    // The listed paths (HEAD, index, config) move to the recent end of the bound: once reports on
    // paths the baseline left out need room, what is below a listed directory goes first.
    for (const path of listed) {
      const signature = this.changeSignatures.get(path);
      if (signature) this.rememberSignature(path, signature);
    }
    return taken;
  }

  /**
   * Reports, once the watch is up, every baseline path changed since the subscriber read it. The
   * baseline may already hold such a change, made before the watch so that no report of it comes,
   * and dropping the reports that move nothing would keep it from the subscriber until the next
   * real change. Stats taken after the watch opened also find a change made between the baseline
   * and the watch; a later one is the watch's to report. What was added below a changed directory
   * is walked too, and a path the baseline took that is gone is reported deleted.
   */
  private async reportChangesSinceRead(baseline: ReadonlySet<string>): Promise<void> {
    const readAt = this.host.signatureBaselineReadAt;
    if (readAt === undefined || !this.filterUnchangedChanges) return;
    // A change this close before the read may not be in what the read saw.
    const since = readAt - SIGNATURE_BASELINE_READ_MARGIN_MS;
    // A listed path missing from the baseline may have been created since.
    const visited = new Set([...(this.host.signatureBaseline ?? []), ...baseline]);
    const pending = [...visited];
    let added = 0;
    while (pending.length > 0 && this.host.isActive()) {
      const batch = pending.splice(0, MAX_CONCURRENT_CLASSIFICATIONS);
      const found = await Promise.all(batch.map((path) => this.statChangedSince(path, since)));
      for (const entry of found) {
        if (entry.state === "missing") {
          if (baseline.has(entry.path)) this.host.queueEvent("delete", entry.path);
          continue;
        }
        if (entry.state === "unchanged") continue;
        this.host.queueEvent(baseline.has(entry.path) ? "update" : "create", entry.path);
        for (const child of entry.children) {
          const path = join(entry.path, child);
          if (visited.has(path) || added >= this.maxChangeSignatures) continue;
          visited.add(path);
          added += 1;
          pending.push(path);
        }
      }
    }
  }

  private async statChangedSince(
    path: string,
    since: number,
  ): Promise<{ path: string; state: "changed" | "unchanged" | "missing"; children: string[] }> {
    if (this.host.isIgnored(path)) return { path, state: "unchanged", children: [] };
    let stats: Stats;
    try {
      stats = await stat(path);
    } catch (error) {
      // Unreadable (a file being written, on Windows) cannot be told unchanged.
      return { path, state: isMissingPathError(error) ? "missing" : "changed", children: [] };
    }
    if (Math.max(stats.mtimeMs, stats.ctimeMs) < since) {
      return { path, state: "unchanged", children: [] };
    }
    const children = stats.isDirectory() ? await readdir(path).catch(() => []) : [];
    return { path, state: "changed", children };
  }

  private async statForBaseline(
    path: string,
  ): Promise<{ path: string; stats: Stats; children: string[] } | null> {
    if (this.host.isIgnored(path)) return null;
    try {
      const stats = await stat(path);
      // Listed after the stat: an entry added in between has moved the directory past it.
      const children = stats.isDirectory() ? await readdir(path) : [];
      return { path, stats, children };
    } catch {
      return null;
    }
  }

  private signatureOf(stats: Stats): ChangeSignature {
    // An access-time commit leaves all of these alone. A write moves the change
    // time even when it keeps the size and restores the modification time.
    const value = [
      stats.isDirectory() ? "d" : "f",
      stats.mtimeMs,
      stats.ctimeMs,
      stats.size,
      stats.ino,
      stats.birthtimeMs,
    ].join(":");
    const changedAt = Math.max(stats.mtimeMs, stats.ctimeMs);
    return { value, racy: this.now() - changedAt < CHANGE_SIGNATURE_RACY_WINDOW_MS };
  }

  private rememberSignature(path: string, signature: ChangeSignature | null): void {
    if (!this.filterUnchangedChanges) return;
    this.changeSignatures.delete(path);
    if (!signature) return;
    this.changeSignatures.set(path, signature);
    if (this.changeSignatures.size > this.maxChangeSignatures) {
      const oldest = this.changeSignatures.keys().next().value;
      if (oldest !== undefined) this.changeSignatures.delete(oldest);
    }
  }

  private classify(path: string, onPresent: (isDirectory: boolean) => void): void {
    if (this.classificationQueue.length >= MAX_QUEUED_CLASSIFICATIONS) {
      // Shed load onto the scoped audit, which reads the directory once instead
      // of stat-ing every entry in it.
      this.requestAudit(dirname(path));
      return;
    }
    this.classificationQueue.push({ path, run: () => this.runClassification(path, onPresent) });
    this.pumpClassifications();
  }

  private discardIgnoredClassifications(): void {
    let kept = 0;
    for (const classification of this.classificationQueue) {
      if (!this.host.isIgnored(classification.path)) {
        this.classificationQueue[kept++] = classification;
      }
    }
    this.classificationQueue.length = kept;
  }

  private pumpClassifications(): void {
    while (
      this.classifications.size < MAX_CONCURRENT_CLASSIFICATIONS &&
      this.classificationQueue.length > 0
    ) {
      const next = this.classificationQueue.shift();
      if (!next) return;
      this.startStatJob(next);
    }
  }

  private startStatJob(job: StatJob): void {
    let running!: Promise<void>;
    running = job.run().finally(() => {
      this.classifications.delete(running);
      if (this.host.isActive()) this.pumpClassifications();
    });
    this.classifications.add(running);
  }

  private runClassification(
    path: string,
    onPresent: (isDirectory: boolean) => void,
  ): Promise<void> {
    this.host.metrics.nativeClassificationCount += 1;
    return stat(path)
      .then((stats) => {
        this.host.queueEvent("create", path);
        // Consumers now know this state; a later change has to move it to count.
        this.rememberSignature(path, this.signatureOf(stats));
        if (this.host.isActive() && !this.host.isIgnored(path)) onPresent(stats.isDirectory());
        return undefined;
      })
      .catch((error: unknown) => {
        if (isMissingPathError(error)) {
          this.changeSignatures.delete(path);
          this.host.queueEvent("delete", path);
          return;
        }
        this.host.fail(toError(error));
      });
  }

  private assertWithinLimit(entryCount: number): void {
    if (entryCount <= MAX_TRACKED_ENTRIES) return;
    throw new Error(
      `Recursive file observation exceeded ${MAX_TRACKED_ENTRIES} entries under ${this.host.root}`,
    );
  }

  private canCommit(generation: number): boolean {
    return this.host.isActive() && generation === this.generation;
  }
}
