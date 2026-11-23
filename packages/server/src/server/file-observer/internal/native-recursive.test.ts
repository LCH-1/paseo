import { EventEmitter } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  rmSync,
  stat as statWithCallback,
  watch as nativeWatch,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test, vi } from "vitest";
import {
  createFileObserver,
  type FileChange,
  SIGNATURE_BASELINE_READ_MARGIN_MS,
} from "../index.js";
import { createNativeRecursiveBackend } from "./native-recursive.js";
import { createManagedObservation } from "./observation.js";
import { createObserverPaths } from "./paths.js";
import { createNativeWatchRegistry, type NativeWatchRegistry } from "./watch-registry.js";

// Native watchers may coalesce file removals into change notifications. Keep the
// filesystem real while controlling which notifications reach reconciliation.
test.each([
  ["existing", false],
  ["new", false],
  ["existing", true],
  ["new", true],
])(
  "shallow scans recover coalesced deletes of %s files in nested scopes (signature filter %s)",
  async (population, filterUnchangedChanges) => {
    const root = await mkdtemp(join(tmpdir(), "native-scopes-"));
    const paths = createObserverPaths(process.platform);
    const removed = [
      join(root, "root.txt"),
      join(root, "child", "child.txt"),
      join(root, "child", "deep", "deep.txt"),
    ];
    await mkdir(join(root, "child", "deep"), { recursive: true });
    if (population === "existing") {
      await Promise.all(removed.map((path) => writeFile(path, "before")));
    }
    const events: FileChange[] = [];
    const notifications = new EventEmitter();
    let active = true;
    const observer = createFileObserver();
    const backend = createNativeRecursiveBackend(
      {
        root,
        metrics: observer.getDiagnostics(),
        isActive: () => active,
        isIgnored: () => false,
        isPathInside: paths.isInside,
        queueEvent: (type, path) => events.push({ type, path }),
        fail: (error) => {
          throw error;
        },
      },
      paths,
      (_root, listener) => {
        notifications.on("change", listener);
        return {
          close: () => {
            notifications.removeAllListeners();
          },
          on: (event, onError) => notifications.on(event, onError),
        };
      },
      { filterUnchangedChanges },
    );
    try {
      await backend.start();
      if (population === "new") {
        await Promise.all(removed.map((path) => writeFile(path, "before")));
        for (const path of removed) notifications.emit("change", "change", path);
      }
      await Promise.all(removed.map((path) => rm(path)));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      for (const path of removed) notifications.emit("change", "change", path);
      // With the signature filter a change on a known path settles a stat first.
      await vi.waitFor(() => expect(backend.getDiagnostics().pendingClassificationCount).toBe(0));
      await vi.advanceTimersByTimeAsync(8_000);
      vi.useRealTimers();
      await expect
        .poll(() =>
          events
            .filter((event) => event.type === "delete")
            .map((event) => event.path)
            .sort(),
        )
        .toEqual([...removed].sort());
    } finally {
      vi.useRealTimers();
      active = false;
      await backend.close();
      await observer.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a file announced only as changed remains visible to coalesced deletion scans", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-change-only-"));
  const directory = join(root, "nested");
  await mkdir(directory);
  const paths = createObserverPaths(process.platform);
  const events: FileChange[] = [];
  const notifications = new EventEmitter();
  let active = true;
  const observer = createFileObserver();
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => events.push({ type, path }),
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_root, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  try {
    await backend.start();
    const path = join(directory, "changed.txt");
    await writeFile(path, "created");
    notifications.emit("change", "change", path);
    await expect.poll(() => backend.getDiagnostics().nativeTrackedFileCount).toBe(1);

    await rm(path);
    notifications.emit("change", "change", directory);
    await expect
      .poll(() => events.filter((event) => event.type === "delete"), { timeout: 10_000 })
      .toEqual([{ path, type: "delete" }]);
  } finally {
    vi.useRealTimers();
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a native ignore update drains classifications queued below the new excluded root", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-ignore-queue-"));
  const ignored = join(root, "generated");
  await mkdir(ignored);
  const tracked = join(root, "tracked.txt");
  await writeFile(tracked, "tracked");
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  let ignoreGenerated = false;
  const delivered: string[] = [];
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: (path) => ignoreGenerated && paths.isInside(ignored, path),
      isPathInside: paths.isInside,
      queueEvent: (type, path) => {
        if (type === "create") delivered.push(path);
      },
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_root, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  try {
    await backend.start();
    for (let index = 0; index < 2_000; index += 1) {
      notifications.emit("change", "rename", join(ignored, `file-${index}.js`));
    }
    notifications.emit("change", "rename", tracked);
    expect(backend.getDiagnostics().pendingClassificationCount).toBeGreaterThan(0);
    ignoreGenerated = true;
    await backend.updateIgnore();
    expect(backend.getDiagnostics().pendingClassificationCount).toBeLessThanOrEqual(1);
    await expect.poll(() => delivered.includes(tracked)).toBe(true);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

// One fs.stat per native event is how a single dependency install pins the
// libuv threadpool and the daemon stops answering.
test("a rename burst does not spawn one stat per event", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-classify-"));
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: () => {},
    },
    paths,
    (_root, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  try {
    await backend.start();
    // Emitted synchronously: no stat can settle before the last event lands.
    for (let index = 0; index < 5_000; index += 1) {
      notifications.emit("change", "rename", join(root, `package-${index}`, "index.js"));
    }
    expect(backend.getDiagnostics().pendingClassificationCount).toBeLessThanOrEqual(2_080);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

// The shed path is only safe because this backend has a real files/entries
// inventory to diff against. Prove it does the work: force a shed onto an
// already-tracked directory and confirm the create still surfaces.
test("a classification shed onto the scoped audit still recovers the file", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-shed-"));
  const paths = createObserverPaths(process.platform);
  const shedDirectory = join(root, "shed");
  await mkdir(shedDirectory);
  const events: FileChange[] = [];
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => events.push({ type, path }),
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_root, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  try {
    await backend.start(); // The initial full audit tracks "shed" as known.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    // Jam the queue exactly as in the burst test above: 32 in flight, 2,048
    // queued, all against a directory that never existed.
    const fillerDirectory = join(root, "filler");
    for (let index = 0; index < 2_048 + 32; index += 1) {
      notifications.emit("change", "rename", join(fillerDirectory, `file-${index}.js`));
    }
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(2_080);

    // A real file lands in the already-tracked "shed" directory while the
    // queue is full, so this event must be shed rather than stat-ed. Written
    // synchronously so no queued stat can settle and free a slot before this
    // event is classified -- that would let it enqueue normally instead of
    // exercising the shed branch.
    const shedPath = join(shedDirectory, "recovered.txt");
    writeFileSync(shedPath, "content");
    notifications.emit("change", "rename", shedPath);

    // 2s clears the mandatory-audit deadline (500ms quiet / 5s max-dirty)
    // that the shed forces by adding "shed" to localScopes, but stays well
    // under the optional-only deadline (8s) that the ambient per-event
    // change-scope audit alone would use. Every event -- shed or not --
    // already schedules that ambient audit, so advancing 8s would recover
    // this file even if the shed branch were a no-op. The short window is
    // what actually proves the shed's own requestAudit call did the work.
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();

    await expect
      .poll(() => events.some((event) => event.type === "create" && event.path === shedPath))
      .toBe(true);
  } finally {
    vi.useRealTimers();
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

// C1 regression: removeSubtree unlinks its root from the parent's
// DirectoryEntry as part of tearing down the old subtree. reconcileSubtree
// re-populates the index below `directory` via mergeInventory but must also
// re-link `directory` itself back into its parent -- walkSubtree only
// descends through that link, so without the re-link a later ancestor
// removal can no longer reach anything below the reconciled directory.
test.each([
  { notification: "ancestor", deletedPath: ["a"] },
  { notification: "file", deletedPath: ["a", "b", "c", "deep.txt"] },
])(
  "a recursive-scope reconcile preserves nested deletions announced by $notification",
  async ({ deletedPath }) => {
    const root = await mkdtemp(join(tmpdir(), "native-relink-"));
    const paths = createObserverPaths(process.platform);
    const deepDirectory = join(root, "a", "b", "c");
    const deepFile = join(deepDirectory, "deep.txt");
    await mkdir(deepDirectory, { recursive: true });
    await writeFile(deepFile, "content");
    const events: FileChange[] = [];
    const notifications = new EventEmitter();
    const observer = createFileObserver();
    let active = true;
    const backend = createNativeRecursiveBackend(
      {
        root,
        metrics: observer.getDiagnostics(),
        isActive: () => active,
        isIgnored: () => false,
        isPathInside: paths.isInside,
        queueEvent: (type, path) => events.push({ type, path }),
        fail: (error) => {
          throw error;
        },
      },
      paths,
      (_root, listener) => {
        notifications.on("change", listener);
        return {
          close: () => notifications.removeAllListeners(),
          on: (event, onError) => notifications.on(event, onError),
        };
      },
    );
    const settled = async () => {
      // Classification uses real filesystem I/O and can request another audit.
      // Drain it before advancing the debounce clock so no later classification
      // leaves a fresh timer behind.
      await expect
        .poll(() => backend.getDiagnostics().pendingClassificationCount, { timeout: 10_000 })
        .toBe(0);
      // The file-only event uses the eight-second optional audit debounce.
      await vi.advanceTimersByTimeAsync(8_000);
      await expect
        .poll(
          () => {
            const diagnostics = backend.getDiagnostics();
            return (
              diagnostics.pendingReconciliationWorkCount === 0 &&
              !diagnostics.reconciliationInFlight
            );
          },
          { timeout: 10_000 },
        )
        .toBe(true);
    };
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      await backend.start(); // Tracks a, a/b, a/b/c, and deep.txt.

      // A rename event landing on the already-known directory a/b produces a
      // local scope on its parent "a" (rebuilding a's DirectoryEntry from a
      // fresh shallow scan) and, once classify()'s real stat() confirms a/b is
      // still a directory, a recursive scope on a/b itself -- the same "known
      // directory changes in place" shape the directory-churn benchmark
      // exercises via atomic replace.
      notifications.emit("change", "rename", join(root, "a", "b"));
      await settled();

      // An ancestor notification must walk the re-linked subtree. A file-only
      // notification must also recover the missing directory from its scoped scan.
      await rm(join(root, "a"), { recursive: true, force: true });
      notifications.emit("change", "rename", join(root, ...deletedPath));
      await settled();

      expect(
        events.filter((event) => event.type === "delete").map((event) => event.path),
      ).toContain(deepFile);
      expect(events).toContainEqual({ type: "delete", path: deepDirectory });
    } finally {
      vi.useRealTimers();
      active = false;
      await backend.close();
      await observer.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

test("a full native inventory audit reports a removed directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-full-audit-"));
  const directory = join(root, "removed");
  await mkdir(directory);
  await writeFile(join(directory, "tracked.txt"), "before");
  const paths = createObserverPaths(process.platform);
  const events: FileChange[] = [];
  const observer = createFileObserver();
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => true,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => events.push({ type, path }),
      fail: (error) => {
        throw error;
      },
    },
    paths,
    () => ({ close: () => {}, on: () => {} }),
  );
  try {
    await backend.start();
    await rm(directory, { recursive: true, force: true });
    await backend.updateIgnore(); // Uses the same full inventory diff as the safety audit.
    expect(events).toContainEqual({ type: "delete", path: directory });
  } finally {
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

// I2 regression: startClassification queues an unconditional "create" event
// before onPresent runs. When a file's parent directory has no entries
// bucket yet (a coalesced directory-creation event that never arrived),
// declining to track the path at all announces a create it can never
// retract -- no future scan can rediscover a path that is already gone from
// disk to emit its matching delete.
test("a file classified with no parent bucket yet still gets its delete emitted", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-orphan-"));
  const paths = createObserverPaths(process.platform);
  const newDirectory = join(root, "newdir");
  const events: FileChange[] = [];
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => events.push({ type, path }),
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_root, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  try {
    await backend.start(); // Tracks the (empty) root only.

    // A brand-new directory with no directory-created event processed for
    // it yet (coalesced away) has no entries bucket: entries.get(scope) is
    // undefined for a file inside it.
    await mkdir(newDirectory);
    const filePath = join(newDirectory, "orphan.txt");
    await writeFile(filePath, "content");
    notifications.emit("change", "rename", filePath);

    // The file must stay tracked so a later removal can still find and
    // retract the create that startClassification already queued.
    await expect.poll(() => backend.getDiagnostics().nativeTrackedFileCount).toBe(1);
    expect(events.some((event) => event.type === "create" && event.path === filePath)).toBe(true);

    // Remove the whole directory before any audit ever scans it. Nothing
    // will see filePath as "on disk and gone from a known listing" through
    // the normal directory-scan diff, since newdir never had one.
    await rm(newDirectory, { recursive: true, force: true });

    await expect
      .poll(() => events.some((event) => event.type === "delete" && event.path === filePath), {
        timeout: 10_000,
      })
      .toBe(true);
    expect(backend.getDiagnostics().nativeTrackedFileCount).toBe(0);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Windows announces an access-time commit (a read of a file, a listing of a
// directory) as a change with nothing changed. Each one used to fan out into
// Git refreshes and inventory audits; the stat signature filters them.
// The fixture writes its files just before the first event. Reading the clock a minute ahead
// models the case that matters: an access-time report long after the last write.
const aMinuteLater = () => Date.now() + 60_000;

async function createSignatureFixture(options: {
  filterUnchangedChanges?: boolean;
  platform?: NodeJS.Platform;
  now?: () => number;
  maxChangeSignatures?: number;
  /** Names HEAD, refs/ and a reftable/ not written yet as the subscriber's signature baseline. */
  baseline?: boolean;
  /** Refs written below refs/ besides main. */
  extraRefs?: number;
  /** When the subscriber read the baseline; asked once `beforeStart` is done. */
  readAt?: () => number;
  /** Runs once the fixture's files are written, before the baseline is taken. */
  beforeStart?: (fixture: { file: string; directory: string }) => Promise<void>;
  /** Runs as the root watch opens: after the baseline, before the watch sees anything. */
  onOpen?: (fixture: { directory: string; reftable: string }) => void;
}) {
  const root = await mkdtemp(join(tmpdir(), "native-signature-"));
  const directory = join(root, "refs");
  const file = join(root, "HEAD");
  const unlisted = join(root, "packed-refs");
  const reftable = join(root, "reftable");
  await mkdir(directory);
  await writeFile(join(directory, "main"), "a".repeat(41));
  for (let index = 0; index < (options.extraRefs ?? 0); index += 1) {
    await writeFile(join(directory, `ref-${index}`), "c".repeat(41));
  }
  await writeFile(unlisted, "");
  await writeFile(file, "ref: refs/heads/main\n");
  await options.beforeStart?.({ file, directory });
  let onOpen = options.onOpen;
  const paths = createObserverPaths(process.platform);
  const events: FileChange[] = [];
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  const metrics = observer.getDiagnostics();
  const backend = createNativeRecursiveBackend(
    {
      root,
      metrics,
      signatureBaseline: options.baseline ? [file, directory, reftable] : [],
      signatureBaselineReadAt: options.readAt?.(),
      isActive: () => active,
      isIgnored: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => events.push({ type, path }),
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_root, listener) => {
      onOpen?.({ directory, reftable });
      onOpen = undefined;
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
    options,
  );
  await backend.start();
  const updates = (path: string) =>
    events.filter((event) => event.type === "update" && event.path === path).length;
  return {
    root,
    directory,
    file,
    unlisted,
    metrics,
    backend,
    events,
    updates,
    emitChange: (path: string) => notifications.emit("change", "change", path),
    emitRename: (path: string) => notifications.emit("change", "rename", path),
    close: async () => {
      active = false;
      await backend.close();
      await observer.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a change that leaves a known file's stat signature alone is dropped", async () => {
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true, now: aMinuteLater });
  try {
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(1);

    // Access-time commit: nothing about the file moved.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.file)).toBe(1);

    // A same-size rewrite moves the change time and must still be announced.
    await new Promise((done) => setTimeout(done, 50));
    await writeFile(fixture.file, "ref: refs/heads/mair\n");
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(2);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
  } finally {
    await fixture.close();
  }
});

test("a same-size rewrite that restores the modification time is told apart by its change time", async () => {
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true, now: aMinuteLater });
  // A whole second an hour ago: every filesystem stores it exactly, so only the change time moves.
  const modifiedAt = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 3_600_000);
  try {
    await utimes(fixture.file, modifiedAt, modifiedAt);
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(1);

    await new Promise((done) => setTimeout(done, 50));
    await writeFile(fixture.file, "ref: refs/heads/mair\n");
    await utimes(fixture.file, modifiedAt, modifiedAt);
    const rewritten = await stat(fixture.file);
    expect(rewritten.mtimeMs).toBe(modifiedAt.getTime());
    expect(rewritten.size).toBe("ref: refs/heads/main\n".length);

    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(2);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(0);
  } finally {
    await fixture.close();
  }
});

test.each([
  { platform: "win32", dropped: 1 },
  { platform: "darwin", dropped: 0 },
] as const)(
  "the signature filter is on by default only on Windows ($platform)",
  async ({ platform, dropped }) => {
    const fixture = await createSignatureFixture({ platform, now: aMinuteLater });
    try {
      fixture.emitChange(fixture.file);
      await expect.poll(() => fixture.updates(fixture.file)).toBe(1);
      fixture.emitChange(fixture.file);
      await expect
        .poll(() => fixture.updates(fixture.file) + fixture.metrics.nativeUnchangedChangeEventCount)
        .toBe(2);
      expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(dropped);
    } finally {
      await fixture.close();
    }
  },
);

test("a change that leaves a known directory alone neither updates nor rescans it", async () => {
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true, now: aMinuteLater });
  try {
    fixture.emitChange(fixture.directory);
    await expect.poll(() => fixture.updates(fixture.directory)).toBe(1);
    await expect
      .poll(() => fixture.backend.getDiagnostics().pendingReconciliationWorkCount, {
        timeout: 10_000,
      })
      .toBe(0);
    const scansBefore = fixture.metrics.nativeShallowScanCount;
    const reconciliationsBefore = fixture.metrics.reconciliationCount;

    fixture.emitChange(fixture.directory);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.directory)).toBe(1);
    expect(fixture.backend.getDiagnostics().pendingReconciliationWorkCount).toBe(0);
    expect(fixture.metrics.nativeShallowScanCount).toBe(scansBefore);
    expect(fixture.metrics.reconciliationCount).toBe(reconciliationsBefore);

    // A new entry moves the directory's modification time.
    await new Promise((done) => setTimeout(done, 50));
    await writeFile(join(fixture.directory, "feature"), "b".repeat(41));
    fixture.emitChange(fixture.directory);
    await expect.poll(() => fixture.updates(fixture.directory)).toBe(2);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a change verified only after its file is gone announces no update behind the delete", async () => {
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true, now: aMinuteLater });
  const eventsFor = (path: string) =>
    fixture.events.filter((event) => event.path === path).map((event) => event.type);
  try {
    await rm(fixture.file);
    // The stat of the removal's event settles first...
    fixture.emitRename(fixture.file);
    await expect.poll(() => eventsFor(fixture.file)).toEqual(["delete"]);
    // ...and the change reported just before the removal is verified only now. An update queued
    // after the delete would merge with it into an update of a file that no longer exists.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.backend.getDiagnostics().pendingClassificationCount).toBe(0);
    expect(fixture.updates(fixture.file)).toBe(0);
    await expect
      .poll(() => fixture.backend.getDiagnostics().pendingReconciliationWorkCount, {
        timeout: 10_000,
      })
      .toBe(0);
    expect(fixture.updates(fixture.file)).toBe(0);
    expect(eventsFor(fixture.file).at(-1)).toBe("delete");
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a signature taken right after a write is not trusted to drop the next change", async () => {
  // The real clock: the files were written moments ago, inside the racy window.
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true });
  try {
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(1);
    // Within the racy window another write could share the timestamp tick.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(2);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("without the signature filter every change on a known file is announced", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: false,
    now: aMinuteLater,
  });
  try {
    fixture.emitChange(fixture.file);
    fixture.emitChange(fixture.file);
    expect(fixture.updates(fixture.file)).toBe(2);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("the signature memory is bounded and forgets the least recently reported path", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    maxChangeSignatures: 1,
  });
  try {
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(1);
    fixture.emitChange(fixture.directory);
    await expect.poll(() => fixture.updates(fixture.directory)).toBe(1);

    // HEAD was evicted to make room, so its next report is announced once more.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(2);
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.file)).toBe(2);
  } finally {
    await fixture.close();
  }
});

// A subscriber that already reflects its baseline (Git metadata it is about to read) gets no
// refresh for the first access-time report either: that one used to pass for want of a signature,
// once per file in the first hour after every daemon start.
test("a change that moves nothing about a baseline path is dropped from the first report on", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
  });
  const ref = join(fixture.directory, "main");
  try {
    fixture.emitChange(fixture.file);
    fixture.emitChange(ref);
    fixture.emitChange(fixture.directory);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(3);
    expect(fixture.updates(fixture.file) + fixture.updates(ref)).toBe(0);
    expect(fixture.updates(fixture.directory)).toBe(0);

    // A write after the watch started moves the signature and is announced.
    await new Promise((done) => setTimeout(done, 50));
    await writeFile(ref, "b".repeat(41));
    fixture.emitChange(ref);
    await expect.poll(() => fixture.updates(ref)).toBe(1);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(3);
  } finally {
    await fixture.close();
  }
});

test("a baseline larger than the signature memory keeps the paths it was given longest", async () => {
  // HEAD and refs/ are listed; what is below refs/ fills the rest of a memory of four.
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
    extraRefs: 6,
    maxChangeSignatures: 4,
  });
  try {
    // A path outside the baseline is reported once and needs room of its own...
    fixture.emitChange(fixture.unlisted);
    await expect.poll(() => fixture.updates(fixture.unlisted)).toBe(1);
    // ...which costs a ref below refs/, not HEAD: its first report still moves nothing.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.file)).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("a baseline taken right after a write is not trusted to drop the first report", async () => {
  // The real clock: the fixture wrote its files moments before the baseline.
  const fixture = await createSignatureFixture({ filterUnchangedChanges: true, baseline: true });
  try {
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.updates(fixture.file)).toBe(1);
    expect(fixture.metrics.nativeUnchangedChangeEventCount).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("without the signature filter a baseline drops nothing", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: false,
    now: aMinuteLater,
    baseline: true,
  });
  try {
    fixture.emitChange(fixture.file);
    expect(fixture.updates(fixture.file)).toBe(1);
  } finally {
    await fixture.close();
  }
});

// The baseline is the state when the watch starts. A change made after the subscriber read Git
// and before the watch (a switch while a recovered watch waited out its delay, or while the first
// one waited behind a slow working-tree scan) raises no report, and the baseline drops the
// access-time reports that used to bring it in: it stayed out until the next real change.
test("baseline paths changed since the subscriber read them are reported once the watch is up", async () => {
  let readAt = 0;
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
    readAt: () => readAt,
    beforeStart: async ({ file, directory }) => {
      // The fixture's own writes come before the window too close to the read to tell.
      await new Promise((done) => setTimeout(done, 3_100));
      // Within that window: the read may not have seen it.
      await writeFile(join(directory, "topic"), "d".repeat(41));
      await new Promise((done) => setTimeout(done, 50));
      readAt = Date.now();
      // After the read, before the baseline.
      await writeFile(file, "ref: refs/heads/feature\n");
    },
    onOpen: ({ directory, reftable }) => {
      // After the baseline, before the watch.
      writeFileSync(join(directory, "feature"), "b".repeat(41));
      rmSync(join(directory, "main"));
      mkdirSync(reftable);
      writeFileSync(join(reftable, "tables.list"), "");
    },
  });
  try {
    expect(
      fixture.events
        .map((event) => `${event.type} ${event.path.slice(fixture.root.length + 1)}`)
        .sort(),
    ).toEqual(
      [
        "update HEAD",
        "update refs",
        `update ${join("refs", "topic")}`,
        `create ${join("refs", "feature")}`,
        `delete ${join("refs", "main")}`,
        "create reftable",
        `create ${join("reftable", "tables.list")}`,
      ].sort(),
    );

    // What is reported stays known: an access-time report on HEAD still moves nothing.
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.file)).toBe(1);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a subscriber that read after the last change hears nothing when the watch starts", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
    readAt: aMinuteLater,
  });
  try {
    expect(fixture.events).toEqual([]);
    fixture.emitChange(fixture.file);
    await expect.poll(() => fixture.metrics.nativeUnchangedChangeEventCount).toBe(1);
    expect(fixture.updates(fixture.file)).toBe(0);
  } finally {
    await fixture.close();
  }
});

// Git writes HEAD.lock and moves it over HEAD. A move keeps the modification time of what moved
// (NTFS sets only the change time), so a file written long before the read and moved in after it
// looks old by its modification time alone.
test("a baseline file moved in after the read is reported by its change time", async () => {
  let readAt = 0;
  let movedMtimeMs = 0;
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
    readAt: () => readAt,
    beforeStart: async ({ file }) => {
      const lock = `${file}.lock`;
      await writeFile(lock, "ref: refs/heads/feature\n");
      const anHourAgo = new Date(Date.now() - 3_600_000);
      await utimes(lock, anHourAgo, anHourAgo);
      readAt = Date.now();
      await rename(lock, file);
      movedMtimeMs = (await stat(file)).mtimeMs;
    },
  });
  try {
    expect(movedMtimeMs).toBeLessThan(readAt - SIGNATURE_BASELINE_READ_MARGIN_MS);
    expect(fixture.updates(fixture.file)).toBe(1);
  } finally {
    await fixture.close();
  }
});

test("what was added below a changed baseline directory is walked within the signature bound", async () => {
  const fixture = await createSignatureFixture({
    filterUnchangedChanges: true,
    now: aMinuteLater,
    baseline: true,
    // Read before any of it was written: everything counts as changed.
    readAt: () => 0,
    maxChangeSignatures: 2,
    onOpen: ({ directory }) => {
      for (let index = 0; index < 5; index += 1) {
        writeFileSync(join(directory, `new-${index}`), "e".repeat(41));
      }
    },
  });
  try {
    // HEAD and refs/ filled the baseline; refs/main and the new refs share a bound of two.
    expect(fixture.events.filter((event) => event.path.startsWith(fixture.directory))).toHaveLength(
      3,
    );
    expect(fixture.updates(fixture.directory)).toBe(1);
  } finally {
    await fixture.close();
  }
});

test.each([
  { name: "a subscriber that reads after the watch starts", filterUnchangedChanges: true },
  { name: "no signature filter", filterUnchangedChanges: false, readAt: () => 0 },
])(
  "with $name, nothing is reported when the watch starts",
  async ({ filterUnchangedChanges, readAt }) => {
    // The real clock: the fixture's files are fresh, so any read time before them would report.
    const fixture = await createSignatureFixture({
      filterUnchangedChanges,
      baseline: true,
      readAt,
    });
    try {
      expect(fixture.events).toEqual([]);
    } finally {
      await fixture.close();
    }
  },
);

interface FakeWatch {
  directory: string;
  recursive: boolean;
  closed: boolean;
  /** Delivers a native report the way the platform does: never after close. */
  emit(eventType: string, filename: string | null): void;
  /** Calls the listener even after close, as a report already read before close can. */
  deliverLate(eventType: string, filename: string | null): void;
  emitError(error: Error): void;
}

function createFakeWatches() {
  const watches: FakeWatch[] = [];
  /** Directories whose watch fails to open, the way an exhausted handle table refuses one. */
  const refused = new Set<string>();
  const hooks: { onOpen?: (watch: FakeWatch) => void } = {};
  const observe = (
    directory: string,
    listener: (eventType: string, filename: string | null) => void,
    options?: { recursive: boolean },
  ) => {
    if (refused.has(directory)) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    const errors = new EventEmitter();
    const watch: FakeWatch = {
      directory,
      recursive: options?.recursive ?? true,
      closed: false,
      emit: (eventType, filename) => {
        if (!watch.closed) listener(eventType, filename);
      },
      deliverLate: (eventType, filename) => listener(eventType, filename),
      emitError: (error) => errors.emit("error", error),
    };
    watches.push(watch);
    // Before the backend has the handle back: what happens while a watch is being opened.
    hooks.onOpen?.(watch);
    return {
      close: () => {
        watch.closed = true;
      },
      on: (event: "error", onError: (error: Error) => void) => errors.on(event, onError),
    };
  };
  const live = () =>
    watches
      .filter((watch) => !watch.closed)
      .map((watch) => ({ directory: watch.directory, recursive: watch.recursive }))
      .sort((left, right) => left.directory.localeCompare(right.directory));
  const liveFor = (directory: string) => {
    const watch = watches.find(
      (candidate) => !candidate.closed && candidate.directory === directory,
    );
    if (!watch) throw new Error(`No live watch for ${directory}`);
    return watch;
  };
  return { watches, observe, live, liveFor, refused, hooks };
}

/**
 * A checkout with a kept directory (src), ignored ones (node_modules, .git) and a file, observed
 * through the real host with native reports delivered by hand (or by the platform with `real`).
 * Unless `lockedByAnotherWatch` is false, another observation holds its .git directory, the way
 * the repository metadata watch does, so a split locks nothing new.
 */
async function createSplitFixture(options: {
  splitWatchAfterIgnoredEvents?: number;
  maxSplitWatches?: number;
  platform?: NodeJS.Platform;
  real?: boolean;
  lockedByAnotherWatch?: boolean;
  watchRegistry?: NativeWatchRegistry;
  /** The root's own name, below a fresh temporary directory. */
  rootName?: string;
  /** Observes another fixture's root a second time instead of a fresh one. */
  sharedRoot?: string;
  /** Directories below the root, relative to it, ignored besides node_modules and .git. */
  alsoIgnored?: string[];
  /** With `real`: called as each watch is about to open. */
  onRealOpen?: (directory: string) => void;
}) {
  const parent = options.sharedRoot ?? (await mkdtemp(join(tmpdir(), "native-split-")));
  const root = options.rootName ? join(parent, options.rootName) : parent;
  const src = join(root, "src");
  const nodeModules = join(root, "node_modules");
  const gitDirectory = join(root, ".git");
  const alsoIgnored = (options.alsoIgnored ?? []).map((path) => join(root, path));
  if (!options.sharedRoot) {
    await mkdir(join(src, "deep"), { recursive: true });
    for (const directory of alsoIgnored) await mkdir(directory, { recursive: true });
    await mkdir(join(nodeModules, "pkg"), { recursive: true });
    await mkdir(gitDirectory);
    await writeFile(join(src, "deep", "a.txt"), "a");
    await writeFile(join(nodeModules, "pkg", "index.js"), "x");
    await writeFile(join(root, "top.txt"), "t");
  }
  const paths = createObserverPaths(process.platform);
  const watchRegistry = options.watchRegistry ?? createNativeWatchRegistry(paths);
  const releaseGitDirectory =
    options.lockedByAnotherWatch === false ? null : watchRegistry.hold({}, gitDirectory);
  const observer = createFileObserver();
  const metrics = observer.getDiagnostics();
  const events: FileChange[] = [];
  const errors: Error[] = [];
  const fake = createFakeWatches();
  const realObserve = (
    directory: string,
    listener: (eventType: string, filename: string | null) => void,
    watchOptions?: { recursive: boolean },
  ) => {
    options.onRealOpen?.(directory);
    return nativeWatch(directory, { recursive: watchOptions?.recursive ?? true }, listener);
  };
  const observation = createManagedObservation({
    root,
    callback: (error, batch) => {
      if (error) errors.push(error);
      events.push(...batch);
    },
    options: { ignore: [nodeModules, gitDirectory, ...alsoIgnored] },
    paths,
    metrics,
    createBackend: (host) =>
      createNativeRecursiveBackend(host, paths, options.real ? realObserve : fake.observe, {
        // The signature filter is not under test here: every change is announced.
        filterUnchangedChanges: false,
        platform: options.platform ?? "win32",
        watchRegistry,
        ...(options.splitWatchAfterIgnoredEvents === undefined
          ? {}
          : { splitWatchAfterIgnoredEvents: options.splitWatchAfterIgnoredEvents }),
        ...(options.maxSplitWatches === undefined
          ? {}
          : { maxSplitWatches: options.maxSplitWatches }),
      }),
    onClosed: () => {},
  });
  await observation.start();
  // A split taken at start hands the recursive watch over before it closes.
  await expect.poll(() => observation.getDiagnostics().handingOverWatchCount ?? 0).toBe(0);
  const has = (type: FileChange["type"], path: string) =>
    events.some((event) => event.type === type && event.path === path);
  const settled = () =>
    expect
      .poll(
        () => {
          const diagnostics = observation.getDiagnostics();
          return (
            diagnostics.pendingReconciliationWorkCount === 0 &&
            !diagnostics.reconciliationInFlight &&
            diagnostics.pendingEventCount === 0
          );
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  return {
    root,
    src,
    nodeModules,
    gitDirectory,
    fake,
    metrics,
    events,
    errors,
    observation,
    has,
    settled,
    diagnostics: () => observation.getDiagnostics(),
    /** The other observation holding the .git directory closes its watch. */
    releaseLock: () => releaseGitDirectory?.(),
    close: async () => {
      await observation.close();
      await observer.close();
      releaseGitDirectory?.();
      if (!options.sharedRoot) await rm(parent, { recursive: true, force: true });
    },
  };
}

/** Lets what was scheduled with setImmediate run. */
async function nextTurns(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise((done) => setImmediate(done));
  }
}

/** Lets the loop turn, real I/O included, until `done` holds (for up to ten seconds). */
async function turnUntil(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(done()).toBe(true);
}

/** How the platform names a watched directory that was deleted or moved away. */
function vanishedWatchFilename(directory: string): string {
  return process.platform === "win32" ? `\\\\?\\${directory}` : directory;
}

test("ignored reports are counted per root and per ignored directory", async () => {
  const fixture = await createSplitFixture({});
  try {
    const rootWatch = fixture.fake.liveFor(fixture.root);
    rootWatch.emit("change", join("node_modules", "pkg", "index.js"));
    rootWatch.emit("rename", join("node_modules", "pkg", "other.js"));
    rootWatch.emit("change", join("src", "deep", "a.txt"));

    expect(fixture.metrics.nativeIgnoredEventCount).toBe(2);
    expect(fixture.diagnostics().ignoredEvents).toEqual({
      root: fixture.root,
      ignoredEventCount: 2,
      rootLevelIgnoredEventCount: 2,
      splitWatch: false,
      topIgnoredDirectories: [{ path: fixture.nodeModules, eventCount: 2 }],
    });
    await expect.poll(() => fixture.has("update", join(fixture.src, "deep", "a.txt"))).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("a root whose ignored top-level directory keeps reporting stops being watched recursively", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 3 });
  try {
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);
    const rootWatch = fixture.fake.liveFor(fixture.root);
    for (let index = 0; index < 3; index += 1) {
      rootWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
    }
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
    // The root on its own, its kept directory recursively, nothing at all for node_modules.
    await expect
      .poll(() => fixture.fake.live())
      .toEqual([
        { directory: fixture.root, recursive: false },
        { directory: fixture.src, recursive: true },
      ]);
    expect(fixture.diagnostics().nativeHandleCount).toBe(2);

    // Each watch reports what is below it under its real path.
    const nested = join(fixture.src, "deep", "b.txt");
    await writeFile(nested, "b");
    fixture.fake.liveFor(fixture.src).emit("rename", join("deep", "b.txt"));
    const top = join(fixture.root, "top-2.txt");
    await writeFile(top, "t");
    fixture.fake.liveFor(fixture.root).emit("rename", "top-2.txt");
    await expect.poll(() => fixture.has("create", nested) && fixture.has("create", top)).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("a split never happens on its own outside Windows", async () => {
  const fixture = await createSplitFixture({ platform: "darwin" });
  try {
    const rootWatch = fixture.fake.liveFor(fixture.root);
    for (let index = 0; index < 2_000; index += 1) {
      rootWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
    }
    await new Promise((done) => setImmediate(done));
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);
  } finally {
    await fixture.close();
  }
});

test("on Windows by default the thousandth ignored report directly below the root splits it", async () => {
  // No threshold given: the platform default decides.
  const fixture = await createSplitFixture({});
  try {
    const rootWatch = fixture.fake.liveFor(fixture.root);
    const reportIgnored = (from: number, count: number) => {
      for (let index = from; index < from + count; index += 1) {
        rootWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
      }
    };
    reportIgnored(0, 999);
    await nextTurns();
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);

    reportIgnored(999, 1);
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("ignored reports from deeper down never split the root, however many arrive", async () => {
  // A split would not quiet them: the kept directory above them gets a recursive watch of its own.
  const fixture = await createSplitFixture({ alsoIgnored: [join("src", "node_modules")] });
  try {
    const rootWatch = fixture.fake.liveFor(fixture.root);
    for (let index = 0; index < 5_000; index += 1) {
      rootWatch.emit("change", join("src", "node_modules", "pkg", `file-${index}.js`));
    }
    await nextTurns();
    expect(fixture.metrics.nativeIgnoredEventCount).toBe(5_000);
    expect(fixture.diagnostics().ignoredEvents.rootLevelIgnoredEventCount).toBe(0);
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);
  } finally {
    await fixture.close();
  }
});

test("a kept directory deleted under its watch closes that watch at once and is reported", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const srcWatch = fixture.fake.liveFor(fixture.src);
    const file = join(fixture.src, "deep", "a.txt");
    await rm(fixture.src, { recursive: true, force: true });
    const before = fixture.metrics.nativeEventCount;
    // Windows names the deleted directory itself, again and again until the handle closes.
    for (let index = 0; index < 1_000; index += 1) {
      srcWatch.deliverLate("rename", vanishedWatchFilename(fixture.src));
    }
    expect(srcWatch.closed).toBe(true);
    expect(fixture.metrics.nativeEventCount - before).toBe(1);
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await expect.poll(() => fixture.has("delete", file), { timeout: 10_000 }).toBe(true);
    await fixture.settled();
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: false }]);
    expect(fixture.errors).toEqual([]);

    // Recreated: watched again, and what was written before the watch opened is found.
    const recreated = join(fixture.src, "again.txt");
    await mkdir(fixture.src);
    await writeFile(recreated, "again");
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await expect.poll(() => fixture.has("create", recreated), { timeout: 10_000 }).toBe(true);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: false },
      { directory: fixture.src, recursive: true },
    ]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a renamed kept directory is watched under its new name and its entries move with it", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const lib = join(fixture.root, "lib");
    const oldWatch = fixture.fake.liveFor(fixture.src);
    await rename(fixture.src, lib);
    const rootWatch = fixture.fake.liveFor(fixture.root);
    rootWatch.emit("rename", "src");
    rootWatch.emit("rename", "lib");
    await expect
      .poll(() => fixture.has("create", join(lib, "deep", "a.txt")), { timeout: 10_000 })
      .toBe(true);
    await expect
      .poll(() => fixture.has("delete", join(fixture.src, "deep", "a.txt")), { timeout: 10_000 })
      .toBe(true);
    // The old handle followed the directory; it must not report lib's entries under src.
    expect(oldWatch.closed).toBe(true);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: false },
      { directory: lib, recursive: true },
    ]);

    const later = join(lib, "deep", "later.txt");
    await writeFile(later, "later");
    fixture.fake.liveFor(lib).emit("rename", join("deep", "later.txt"));
    await expect.poll(() => fixture.has("create", later)).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a kept directory replaced under the same name gets a fresh watch and a rescan", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const oldWatch = fixture.fake.liveFor(fixture.src);
    await rm(fixture.src, { recursive: true, force: true });
    await mkdir(fixture.src);
    const replaced = join(fixture.src, "replaced.txt");
    await writeFile(replaced, "replaced");
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await expect.poll(() => fixture.has("create", replaced), { timeout: 10_000 }).toBe(true);
    expect(oldWatch.closed).toBe(true);
    expect(fixture.fake.liveFor(fixture.src)).not.toBe(oldWatch);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a new top-level directory is watched and what was written before its watch opened is found", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const added = join(fixture.root, "added");
    const early = join(added, "nested", "early.txt");
    await mkdir(join(added, "nested"), { recursive: true });
    await writeFile(early, "early");
    fixture.fake.liveFor(fixture.root).emit("rename", "added");
    await expect.poll(() => fixture.has("create", early), { timeout: 10_000 }).toBe(true);

    const late = join(added, "nested", "late.txt");
    await writeFile(late, "late");
    fixture.fake.liveFor(added).emit("rename", join("nested", "late.txt"));
    await expect.poll(() => fixture.has("create", late)).toBe(true);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a kept directory's own watch error leaves the root watched, any other error fails it", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const srcWatch = fixture.fake.liveFor(fixture.src);
    srcWatch.emitError(Object.assign(new Error("gone"), { code: "ENOENT" }));
    expect(srcWatch.closed).toBe(true);
    // Still there: the sync attaches a fresh watch.
    await expect.poll(() => fixture.fake.live().length).toBe(2);
    expect(fixture.errors).toEqual([]);

    fixture.fake.liveFor(fixture.src).emitError(Object.assign(new Error("odd"), { code: "EIO" }));
    expect(fixture.errors.map((error) => error.message)).toEqual(["odd"]);
  } finally {
    await fixture.close();
  }
});

test("a root with more kept directories than the limit stays on one recursive watch", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0, maxSplitWatches: 0 });
  try {
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);
  } finally {
    await fixture.close();
  }
});

test("a split that cannot open a kept directory's watch goes back to one recursive watch", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const added = join(fixture.root, "added");
    await mkdir(added);
    fixture.fake.refused.add(added);
    fixture.fake.liveFor(fixture.root).emit("rename", "added");
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(false);
    await expect
      .poll(() => fixture.fake.live())
      .toEqual([{ directory: fixture.root, recursive: true }]);
    expect(fixture.errors).toEqual([]);

    // The recursive watch covers what the split would have: the new directory included.
    const early = join(added, "early.txt");
    await writeFile(early, "early");
    fixture.fake.liveFor(fixture.root).emit("rename", join("added", "early.txt"));
    await expect.poll(() => fixture.has("create", early)).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("an ignore update closes the watch of a directory it now ignores and reopens it after", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const subscription = fixture.observation.subscription();
    await subscription.updateIgnore([fixture.nodeModules, fixture.gitDirectory, fixture.src]);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: false }]);
    await subscription.updateIgnore([fixture.nodeModules, fixture.gitDirectory]);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: false },
      { directory: fixture.src, recursive: true },
    ]);
  } finally {
    await fixture.close();
  }
});

test("a top-level directory created while the root's own watch overflowed is still watched", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const added = join(fixture.root, "added");
    const early = join(added, "early.txt");
    await mkdir(added);
    await writeFile(early, "early");
    // The root's report naming `added` was lost; all that arrives is that something was.
    fixture.fake.liveFor(fixture.root).emit("rename", null);
    await expect
      .poll(() => fixture.fake.live(), { timeout: 10_000 })
      .toContainEqual({ directory: added, recursive: true });
    await expect.poll(() => fixture.has("create", early), { timeout: 10_000 }).toBe(true);

    // An edit in place inside it is reported by its own watch.
    await writeFile(early, "edited");
    fixture.fake.liveFor(added).emit("change", "early.txt");
    await expect.poll(() => fixture.has("update", early)).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 25_000);

test("a top-level directory a scan of the root finds without a watch gets one", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const added = join(fixture.root, "added");
    await mkdir(added);
    // Reported as a change only, the way a coalesced creation can be: no rename names it.
    fixture.fake.liveFor(fixture.root).emit("change", "added");
    await expect
      .poll(() => fixture.fake.live(), { timeout: 10_000 })
      .toContainEqual({ directory: added, recursive: true });
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a top-level directory only the safety audit finds gets a watch", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    const added = join(fixture.root, "added");
    await mkdir(added);
    const fullAudits = fixture.metrics.fullReconciliationCount;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    // A report below src arms the full safety audit; nothing ever names `added`.
    fixture.fake.liveFor(fixture.src).emit("change", join("deep", "a.txt"));
    // Up to the audit's five-minute bound, a second at a time so the scans' real reads settle.
    for (let second = 0; second < 400; second += 1) {
      if (fixture.metrics.fullReconciliationCount > fullAudits) break;
      await vi.advanceTimersByTimeAsync(1_000);
      await nextTurns(5);
    }
    vi.useRealTimers();
    expect(fixture.metrics.fullReconciliationCount).toBeGreaterThan(fullAudits);
    await expect
      .poll(() => fixture.fake.live(), { timeout: 10_000 })
      .toContainEqual({ directory: added, recursive: true });
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}, 20_000);

test("a kept directory deleted and written again under the same names is reported as it is now", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const top = join(fixture.src, "a.txt");
    const deep = join(fixture.src, "deep", "a.txt");
    await writeFile(top, "a");
    fixture.fake.liveFor(fixture.src).emit("rename", "a.txt");
    await expect.poll(() => fixture.has("create", top)).toBe(true);
    const initial = await listFiles(fixture.root, fixture.nodeModules);
    const oldWatch = fixture.fake.liveFor(fixture.src);
    await rm(fixture.src, { recursive: true, force: true });
    // Its watch names what went, then its own directory; the root names src.
    oldWatch.emit("rename", "a.txt");
    oldWatch.emit("rename", join("deep", "a.txt"));
    oldWatch.emit("rename", "deep");
    oldWatch.emit("rename", vanishedWatchFilename(fixture.src));
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await expect.poll(() => fixture.has("delete", top) && fixture.has("delete", deep)).toBe(true);

    // Written again under the same names before anything watches src: no report names them.
    await mkdir(join(fixture.src, "deep"), { recursive: true });
    await writeFile(top, "again");
    await writeFile(deep, "again");
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await expect
      .poll(() => fixture.fake.live())
      .toContainEqual({ directory: fixture.src, recursive: true });
    await fixture.settled();
    const lastReport = (path: string) => fixture.events.findLast((event) => event.path === path);
    expect(lastReport(top)?.type).toBe("update");
    expect(lastReport(deep)?.type).toBe("update");
    expect(
      filesFromEvents(fixture.events, initial, [fixture.src, join(fixture.src, "deep")]),
    ).toEqual(await listFiles(fixture.root, fixture.nodeModules));
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a kept directory's files changed in place while it had no watch are reported once it has one", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    const edited = join(fixture.src, "deep", "a.txt");
    const removed = join(fixture.src, "deep", "b.txt");
    await writeFile(removed, "b");
    fixture.fake.liveFor(fixture.src).emit("rename", join("deep", "b.txt"));
    await expect.poll(() => fixture.has("create", removed)).toBe(true);
    const updates = fixture.events.filter((event) => event.type === "update").length;
    // Changed while the failing watch reported nothing, before a fresh one opened.
    fixture.fake
      .liveFor(fixture.src)
      .emitError(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await writeFile(edited, "edited in place");
    await rm(removed);
    await expect
      .poll(() => fixture.fake.watches.filter((watch) => watch.directory === fixture.src).length)
      .toBe(2);
    await expect
      .poll(() => fixture.has("update", edited) && fixture.has("delete", removed), {
        timeout: 10_000,
      })
      .toBe(true);
    // The other files there are told about once; nothing else is.
    expect(fixture.events.filter((event) => event.type === "update").length).toBe(updates + 1);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a kept directory watched afresh just before a full audit has its files announced by it", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    const edited = join(fixture.src, "deep", "a.txt");
    fixture.fake
      .liveFor(fixture.src)
      .emitError(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await writeFile(edited, "edited in place");
    await expect
      .poll(() => fixture.fake.watches.filter((watch) => watch.directory === fixture.src).length)
      .toBe(2);
    // An ignore update replaces the scoped audit the fresh watch asked for with a full one.
    const fullAudits = fixture.metrics.fullReconciliationCount;
    await fixture.observation
      .subscription()
      .updateIgnore([fixture.nodeModules, fixture.gitDirectory, join(fixture.root, "build")]);
    expect(fixture.metrics.fullReconciliationCount).toBe(fullAudits + 1);
    await expect.poll(() => fixture.has("update", edited)).toBe(true);
    // Only below the directory that went unwatched.
    expect(fixture.has("update", join(fixture.root, "top.txt"))).toBe(false);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("an ignore update cutting short the audit a fresh watch asked for still has its files announced", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    const edited = join(fixture.src, "deep", "a.txt");
    fixture.fake
      .liveFor(fixture.src)
      .emitError(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await writeFile(edited, "edited in place");
    await expect
      .poll(() => fixture.fake.watches.filter((watch) => watch.directory === fixture.src).length)
      .toBe(2);
    // The audit has taken what it owes and is reading the disk when the ignore list changes.
    await turnUntil(() => fixture.diagnostics().reconciliationInFlight);
    await fixture.observation
      .subscription()
      .updateIgnore([fixture.nodeModules, fixture.gitDirectory, join(fixture.root, "build")]);
    await expect.poll(() => fixture.has("update", edited)).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("a kept directory whose watch errors out while it stays is rescanned once watched again", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    const srcWatch = fixture.fake.liveFor(fixture.src);
    // Written while the failing watch reported nothing, before a fresh one opened.
    const between = join(fixture.src, "deep", "between.txt");
    await writeFile(between, "between");
    srcWatch.emitError(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await expect
      .poll(() => fixture.fake.watches.filter((watch) => watch.directory === fixture.src).length)
      .toBe(2);
    await expect.poll(() => fixture.has("create", between), { timeout: 10_000 }).toBe(true);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("the switch to a split keeps the recursive watch until every kept directory has its own", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 3 });
  try {
    const recursiveWatch = fixture.fake.liveFor(fixture.root);
    const edited = join(fixture.src, "deep", "a.txt");
    let recursiveOpenWhenSrcWatched: boolean | null = null;
    fixture.fake.hooks.onOpen = (watch) => {
      if (watch.directory !== fixture.src) return;
      recursiveOpenWhenSrcWatched = !recursiveWatch.closed;
      // Reported by the recursive watch while the split attaches: still announced.
      recursiveWatch.emit("change", join("src", "deep", "a.txt"));
    };
    for (let index = 0; index < 3; index += 1) {
      recursiveWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
    }
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
    await expect.poll(() => recursiveWatch.closed).toBe(true);
    expect(recursiveOpenWhenSrcWatched).toBe(true);
    await expect.poll(() => fixture.has("update", edited)).toBe(true);

    // What the replaced watch read before it closed is not taken for a report of the new ones.
    const ghost = join(fixture.src, "ghost.txt");
    recursiveWatch.deliverLate("rename", join("src", "ghost.txt"));
    await fixture.settled();
    expect(fixture.events.some((event) => event.path === ghost)).toBe(false);
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
}, 20_000);

test("the recursive watch keeps reporting after a split has taken over, until it hands over", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 3 });
  try {
    await fixture.settled();
    const recursiveWatch = fixture.fake.liveFor(fixture.root);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (let index = 0; index < 3; index += 1) {
      recursiveWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
    }
    await turnUntil(() => fixture.diagnostics().handingOverWatchCount === 1);
    // The split watches are open; what the recursive one read before they were has yet to come in.
    expect(fixture.diagnostics().splitWatch).toBe(true);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: true },
      { directory: fixture.root, recursive: false },
      { directory: fixture.src, recursive: true },
    ]);
    expect(fixture.diagnostics().nativeHandleCount).toBe(3);
    const edited = join(fixture.src, "deep", "a.txt");
    recursiveWatch.emit("change", join("src", "deep", "a.txt"));
    await vi.advanceTimersByTimeAsync(20);
    expect(fixture.has("update", edited)).toBe(true);

    // Then it closes, once the loop has polled for it twice more.
    await vi.advanceTimersByTimeAsync(100);
    await turnUntil(() => recursiveWatch.closed);
    expect(fixture.diagnostics().handingOverWatchCount).toBe(0);
    expect(fixture.diagnostics().nativeHandleCount).toBe(2);
    expect(fixture.errors).toEqual([]);
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
});

test("a split that gives way keeps its watches reporting until the recursive one has taken over", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    expect(fixture.diagnostics().splitWatch).toBe(true);
    const splitRootWatch = fixture.fake.liveFor(fixture.root);
    const srcWatch = fixture.fake.liveFor(fixture.src);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fixture.releaseLock();
    await turnUntil(() => fixture.diagnostics().handingOverWatchCount === 2);
    // The recursive watch is open, and the split ones still report what they read before it was.
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: false },
      { directory: fixture.root, recursive: true },
      { directory: fixture.src, recursive: true },
    ]);
    const edited = join(fixture.src, "deep", "a.txt");
    const top = join(fixture.root, "top.txt");
    srcWatch.emit("change", join("deep", "a.txt"));
    splitRootWatch.emit("change", "top.txt");
    await vi.advanceTimersByTimeAsync(20);
    expect(fixture.has("update", edited)).toBe(true);
    expect(fixture.has("update", top)).toBe(true);

    // Its directory gone, a handed-over watch closes at once instead of repeating its name.
    srcWatch.emit("rename", vanishedWatchFilename(fixture.src));
    expect(srcWatch.closed).toBe(true);
    expect(fixture.diagnostics().nativeHandleCount).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    await turnUntil(() => splitRootWatch.closed);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);
    expect(fixture.diagnostics().handingOverWatchCount).toBe(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
});

test("a kept directory's replaced watch keeps reporting until its fresh one has taken over", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0 });
  try {
    await fixture.settled();
    const oldWatch = fixture.fake.liveFor(fixture.src);
    const srcWatches = () =>
      fixture.fake.watches.filter((watch) => watch.directory === fixture.src && !watch.closed);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The root names src as renamed while it is still there: replaced or not, it gets a fresh watch.
    fixture.fake.liveFor(fixture.root).emit("rename", "src");
    await turnUntil(() => srcWatches().length === 2);
    const changes = fixture.metrics.nativeChangeEventCount;
    oldWatch.emit("change", join("deep", "a.txt"));
    expect(fixture.metrics.nativeChangeEventCount).toBe(changes + 1);
    await vi.advanceTimersByTimeAsync(20);
    expect(fixture.has("update", join(fixture.src, "deep", "a.txt"))).toBe(true);

    // On its way out, an error closes it at once and leaves the observation alone.
    oldWatch.emitError(Object.assign(new Error("odd"), { code: "EIO" }));
    expect(oldWatch.closed).toBe(true);
    expect(srcWatches()).toHaveLength(1);
    expect(fixture.diagnostics().handingOverWatchCount).toBe(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}, 20_000);

test("a split that cannot reopen its recursive watch on the way back fails the observation", async () => {
  const fixture = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0, maxSplitWatches: 1 });
  try {
    expect(fixture.diagnostics().splitWatch).toBe(true);
    // One kept directory more than the split may watch, and no handle left for the whole root.
    await mkdir(join(fixture.root, "added"));
    fixture.fake.refused.add(fixture.root);
    fixture.fake.liveFor(fixture.root).emit("rename", "added");
    await expect.poll(() => fixture.errors.map((error) => error.message)).toEqual(["EMFILE"]);
  } finally {
    await fixture.close();
  }
});

test("a root no other watch holds stays on one recursive watch, and splits while one does", async () => {
  const watchRegistry = createNativeWatchRegistry(createObserverPaths(process.platform));
  const fixture = await createSplitFixture({
    splitWatchAfterIgnoredEvents: 3,
    lockedByAnotherWatch: false,
    watchRegistry,
  });
  const reportIgnored = () => {
    const rootWatch = fixture.fake.liveFor(fixture.root);
    for (let index = 0; index < 3; index += 1) {
      rootWatch.emit("change", join("node_modules", "pkg", `file-${index}.js`));
    }
  };
  try {
    // A linked worktree: nothing else holds anything below it, and a split would lock it.
    reportIgnored();
    await nextTurns();
    expect(fixture.diagnostics().splitWatch).toBe(false);
    expect(fixture.fake.live()).toEqual([{ directory: fixture.root, recursive: true }]);

    // Its .git directory is watched now: the root cannot move anyway.
    const releaseGitDirectory = watchRegistry.hold({}, fixture.gitDirectory);
    reportIgnored();
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);

    // That watch closes: the split must not be what keeps the root locked.
    releaseGitDirectory();
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(false);
    await expect
      .poll(() => fixture.fake.live())
      .toEqual([{ directory: fixture.root, recursive: true }]);

    // Counted afresh: held again, it splits again.
    const heldAgain = watchRegistry.hold({}, fixture.gitDirectory);
    reportIgnored();
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
    heldAgain();
    expect(fixture.errors).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("two splits of one root do not keep it locked once what held it is gone", async () => {
  const watchRegistry = createNativeWatchRegistry(createObserverPaths(process.platform));
  const first = await createSplitFixture({
    splitWatchAfterIgnoredEvents: 0,
    lockedByAnotherWatch: false,
    watchRegistry,
  });
  const releaseGitDirectory = watchRegistry.hold({}, first.gitDirectory);
  const second = await createSplitFixture({
    splitWatchAfterIgnoredEvents: 0,
    lockedByAnotherWatch: false,
    watchRegistry,
    sharedRoot: first.root,
  });
  const splits = () => [first.diagnostics().splitWatch, second.diagnostics().splitWatch];
  try {
    first.fake.liveFor(first.root).emit("change", join("node_modules", "pkg", "index.js"));
    await expect.poll(splits).toEqual([true, true]);
    // Each split watches src below the root, but neither holds the root for the other.
    releaseGitDirectory();
    await expect.poll(splits).toEqual([false, false]);
  } finally {
    await second.close();
    await first.close();
  }
});

test("a split that loses its lock but cannot reopen its recursive watch fails the observation", async () => {
  const watchRegistry = createNativeWatchRegistry(createObserverPaths(process.platform));
  const fixture = await createSplitFixture({
    splitWatchAfterIgnoredEvents: 0,
    lockedByAnotherWatch: false,
    watchRegistry,
  });
  const releaseGitDirectory = watchRegistry.hold({}, fixture.gitDirectory);
  try {
    fixture.fake.liveFor(fixture.root).emit("change", join("node_modules", "pkg", "index.js"));
    await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
    fixture.fake.refused.add(fixture.root);
    releaseGitDirectory();
    await expect.poll(() => fixture.errors.map((error) => error.message)).toEqual(["EMFILE"]);
  } finally {
    await fixture.close();
  }
});

test("a checkout's .git directory is split with nothing else holding it", async () => {
  const fixture = await createSplitFixture({
    splitWatchAfterIgnoredEvents: 0,
    lockedByAnotherWatch: false,
    rootName: ".git",
  });
  try {
    expect(fixture.diagnostics().splitWatch).toBe(true);
    expect(fixture.fake.live()).toEqual([
      { directory: fixture.root, recursive: false },
      { directory: fixture.src, recursive: true },
    ]);
  } finally {
    await fixture.close();
  }
});

// The platform's own watcher, where its behaviour (absolute names for a vanished directory, a
// handle that follows a rename) is what the split has to get right.
const onWindows = process.platform === "win32";

/**
 * Applies create/update/delete reports to a picture of which files exist. Directories are left
 * out: a nested one that goes away is reported through its parent, not on its own.
 */
function filesFromEvents(events: FileChange[], initial: string[], directories: string[]): string[] {
  const files = new Set(initial);
  for (const event of events) {
    if (event.type === "delete") files.delete(event.path);
    else files.add(event.path);
  }
  for (const directory of directories) files.delete(directory);
  return [...files].sort();
}

/** Every file below `root`, skipping `skip` and anything below it. */
async function listFiles(root: string, skip: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) continue;
    for (const child of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, child.name);
      if (path === skip) continue;
      if (child.isDirectory()) pending.push(path);
      else found.push(path);
    }
  }
  return found.sort();
}

/** The directories editSplitFixture creates, renames or removes. */
function splitFixtureDirectories(root: string, src: string): string[] {
  return [
    src,
    join(src, "deep"),
    join(root, "added"),
    join(root, "added", "nested"),
    join(root, "moved"),
    join(root, "moved", "nested"),
  ];
}

/** Edits a root in every way the split has to follow: nested, new, renamed and deleted entries. */
async function editSplitFixture(root: string, src: string): Promise<void> {
  await writeFile(join(src, "deep", "edited.txt"), "edited");
  const added = join(root, "added");
  await mkdir(join(added, "nested"), { recursive: true });
  await writeFile(join(added, "nested", "early.txt"), "early");
  await new Promise((done) => setTimeout(done, 200));
  await writeFile(join(added, "nested", "late.txt"), "late");
  await renameRetrying(added, join(root, "moved"));
  await writeFile(join(root, "moved", "after-move.txt"), "after");
  await rm(src, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await writeFile(join(root, "top-2.txt"), "t");
}

/**
 * Renames the way Windows tools do, retrying a refusal. Any watch below a directory refuses its
 * rename now and then: Node's watcher looks up the long name of each path it reports, which opens
 * the directories above it for a moment (a rename right after a write fails about 1 in 25 times).
 */
async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM" || attempt === 10) throw error;
      await new Promise((done) => setTimeout(done, 50));
    }
  }
}

test.runIf(onWindows)(
  "on Windows a split root and a recursive one report the same files for the same edits",
  async () => {
    const split = await createSplitFixture({ splitWatchAfterIgnoredEvents: 0, real: true });
    const recursive = await createSplitFixture({ real: true });
    try {
      expect(split.diagnostics().splitWatch).toBe(true);
      expect(recursive.diagnostics().splitWatch).toBe(false);
      const splitInitial = await listFiles(split.root, split.nodeModules);
      const recursiveInitial = await listFiles(recursive.root, recursive.nodeModules);

      const splitBefore = split.metrics.nativeEventCount;
      await Promise.all(
        Array.from({ length: 300 }, (_unused, index) =>
          writeFile(join(split.nodeModules, "pkg", `burst-${index}.js`), "x"),
        ),
      );
      await new Promise((done) => setTimeout(done, 300));
      // At most the root's own report of node_modules itself changing.
      expect(split.metrics.nativeEventCount - splitBefore).toBeLessThan(10);

      await Promise.all([
        editSplitFixture(split.root, split.src),
        editSplitFixture(recursive.root, recursive.src),
      ]);
      for (const fixture of [
        { observed: split, initial: splitInitial },
        { observed: recursive, initial: recursiveInitial },
      ]) {
        await expect
          .poll(
            async () =>
              filesFromEvents(
                fixture.observed.events,
                fixture.initial,
                splitFixtureDirectories(fixture.observed.root, fixture.observed.src),
              ).join("\n") ===
              (await listFiles(fixture.observed.root, fixture.observed.nodeModules)).join("\n"),
            { timeout: 15_000, interval: 250 },
          )
          .toBe(true);
        expect(fixture.observed.errors).toEqual([]);
      }
      // The deleted kept directory's watch closed instead of repeating its own name.
      expect(split.diagnostics().nativeHandleCount).toBe(2);
    } finally {
      await split.close();
      await recursive.close();
    }
  },
  40_000,
);

test.runIf(onWindows)(
  "on Windows what only the recursive watch saw as a split took over is still reported",
  async () => {
    let raced = false;
    // Written as the kept directory's own watch is about to open: only the recursive watch sees
    // it, and that watch has not handed it to the loop yet when the split is in place.
    const fixture = await createSplitFixture({
      real: true,
      splitWatchAfterIgnoredEvents: 3,
      onRealOpen: (directory) => {
        if (raced || basename(directory) !== "src") return;
        raced = true;
        appendFileSync(join(directory, "deep", "a.txt"), "+raced");
        writeFileSync(join(directory, "deep", "raced.txt"), "raced");
      },
    });
    try {
      await fixture.settled();
      for (let index = 0; index < 5; index += 1) {
        await writeFile(join(fixture.nodeModules, "pkg", `file-${index}.js`), "x");
      }
      await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);
      expect(raced).toBe(true);
      const edited = join(fixture.src, "deep", "a.txt");
      const created = join(fixture.src, "deep", "raced.txt");
      await expect
        .poll(() => fixture.has("update", edited) && fixture.has("create", created), {
          timeout: 5_000,
        })
        .toBe(true);
      expect(fixture.errors).toEqual([]);
    } finally {
      await fixture.close();
    }
  },
  20_000,
);

test.runIf(onWindows)(
  "on Windows an edit just before a split gives way to one recursive watch is still reported",
  async () => {
    const fixture = await createSplitFixture({ real: true, splitWatchAfterIgnoredEvents: 0 });
    try {
      expect(fixture.diagnostics().splitWatch).toBe(true);
      await fixture.settled();
      const edited = join(fixture.src, "deep", "a.txt");
      // From a callback of the loop's poll phase: the split gives way in the check phase right
      // after, before another poll could bring in what the kept directory's watch read of it.
      await new Promise<void>((done) => {
        statWithCallback(fixture.root, () => {
          appendFileSync(edited, "+edited");
          fixture.releaseLock();
          done();
        });
      });
      await expect.poll(() => fixture.diagnostics().splitWatch).toBe(false);
      await expect.poll(() => fixture.has("update", edited), { timeout: 5_000 }).toBe(true);
      expect(fixture.errors).toEqual([]);
    } finally {
      await fixture.close();
    }
  },
  20_000,
);

/** A real native observation of `directory`, the way the repository metadata watch holds .git. */
async function observeDirectory(directory: string, watchRegistry: NativeWatchRegistry) {
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  const observation = createManagedObservation({
    root: directory,
    callback: () => {},
    options: {},
    paths,
    metrics: observer.getDiagnostics(),
    createBackend: (host) =>
      createNativeRecursiveBackend(host, paths, undefined, { watchRegistry }),
    onClosed: () => {},
  });
  await observation.start();
  return {
    close: async () => {
      await observation.close();
      await observer.close();
    },
  };
}

/**
 * Moves a directory and back: null if it moved, the error code if the platform kept refusing. A
 * scanner opening a file just written holds the directory for a moment; a watch holds it for good.
 */
async function tryMove(directory: string, attempts = 1): Promise<string | null> {
  const moved = `${directory}-moved`;
  const move = async (from: string, to: string) => {
    let code: string | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await new Promise((done) => setTimeout(done, 200));
      try {
        await rename(from, to);
        return null;
      } catch (error) {
        code = (error as NodeJS.ErrnoException).code ?? "unknown";
      }
    }
    return code;
  };
  const refused = await move(directory, moved);
  if (refused !== null) return refused;
  const back = await move(moved, directory);
  if (back !== null) throw new Error(`Could not move ${moved} back: ${back}`);
  return null;
}

test.runIf(onWindows)(
  "on Windows a split never locks a root that its recursive watch leaves movable",
  async () => {
    const watchRegistry = createNativeWatchRegistry(createObserverPaths(process.platform));
    const fixture = await createSplitFixture({
      real: true,
      splitWatchAfterIgnoredEvents: 0,
      lockedByAnotherWatch: false,
      watchRegistry,
      rootName: "checkout",
    });
    let metadata: Awaited<ReturnType<typeof observeDirectory>> | null = null;
    const writeIgnored = async () => {
      const before = fixture.metrics.nativeIgnoredEventCount;
      await writeFile(join(fixture.nodeModules, "pkg", `file-${before}.js`), "x");
      await expect.poll(() => fixture.metrics.nativeIgnoredEventCount).toBeGreaterThan(before);
      await nextTurns();
    };
    try {
      // A linked worktree: nothing below it is watched. Its ignored directory keeps reporting,
      // yet it stays on one recursive watch and can still be moved (git worktree move, Explorer).
      await writeIgnored();
      expect(fixture.diagnostics().splitWatch).toBe(false);
      expect(await tryMove(fixture.root, 10)).toBeNull();

      // A checkout whose .git directory is watched cannot be moved before any split either.
      metadata = await observeDirectory(fixture.gitDirectory, watchRegistry);
      expect(await tryMove(fixture.root)).toBe("EPERM");
      await writeIgnored();
      await expect.poll(() => fixture.diagnostics().splitWatch).toBe(true);

      // Once that watch closes, the split gives way and the checkout can be moved again.
      await metadata.close();
      metadata = null;
      await expect.poll(() => fixture.diagnostics().splitWatch).toBe(false);
      expect(await tryMove(fixture.root, 10)).toBeNull();
      expect(fixture.errors).toEqual([]);
    } finally {
      await metadata?.close();
      await fixture.close();
    }
  },
  30_000,
);
