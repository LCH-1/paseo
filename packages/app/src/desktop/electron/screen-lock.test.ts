import { describe, expect, it } from "vitest";
import { startDesktopScreenLockSync, type DesktopScreenLockSyncDeps } from "./screen-lock";

interface PendingQuery {
  resolve: (answer: unknown) => void;
  reject: (error: unknown) => void;
}

class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
}

function createHarness(input: { listenFails?: boolean } = {}) {
  let locked = false;
  const changes: boolean[] = [];
  const queries: PendingQuery[] = [];
  let mainHandler: ((payload: unknown) => void) | null = null;
  let unlistened = false;
  const win = new EventTarget();
  const doc = new FakeDocument();

  const deps: DesktopScreenLockSyncDeps = {
    listen: async (handler) => {
      if (input.listenFails) throw new Error("Desktop event API is unavailable.");
      mainHandler = handler;
      return () => {
        unlistened = true;
      };
    },
    query: () =>
      new Promise((resolve, reject) => {
        queries.push({ resolve, reject });
      }),
    window: win,
    document: doc,
    isLocked: () => locked,
    setLocked: (next) => {
      if (next === locked) return;
      locked = next;
      changes.push(next);
    },
  };

  const stop = startDesktopScreenLockSync(deps);

  return {
    stop,
    win,
    doc,
    changes,
    get locked() {
      return locked;
    },
    get pendingQueries() {
      return queries.length;
    },
    get unlistened() {
      return unlistened;
    },
    // The main process answers the oldest open query.
    async answer(answer: unknown) {
      queries.shift()!.resolve(answer);
      await flush();
    },
    async failQuery() {
      queries.shift()!.reject(new Error("Unknown desktop command: desktop_get_screen_locked"));
      await flush();
    },
    async mainSends(payload: unknown) {
      await flush();
      mainHandler?.(payload);
      await flush();
    },
    async dispatch(target: EventTarget, type: string) {
      target.dispatchEvent(new Event(type));
      await flush();
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("desktop screen lock sync", () => {
  it("takes the lock state of a session that was locked before the window opened", async () => {
    const harness = createHarness();
    expect(harness.pendingQueries).toBe(1);

    await harness.answer(true);

    expect(harness.locked).toBe(true);
  });

  it("follows the main process through a lock and the unlock after it", async () => {
    const harness = createHarness();
    await harness.answer(false);

    await harness.mainSends({ locked: true });
    expect(harness.locked).toBe(true);
    await harness.mainSends({ locked: false });

    expect(harness.locked).toBe(false);
    expect(harness.changes).toEqual([true, false]);
  });

  it("recovers on focus when the unlock never arrived", async () => {
    const harness = createHarness();
    await harness.answer(true);

    await harness.dispatch(harness.win, "focus");
    expect(harness.pendingQueries).toBe(1);
    await harness.answer(false);

    expect(harness.locked).toBe(false);
  });

  it("recovers when the page becomes visible again without an unlock", async () => {
    const harness = createHarness();
    await harness.answer(true);

    harness.doc.visibilityState = "hidden";
    await harness.dispatch(harness.doc, "visibilitychange");
    expect(harness.pendingQueries).toBe(0);
    harness.doc.visibilityState = "visible";
    await harness.dispatch(harness.doc, "visibilitychange");
    await harness.answer(false);

    expect(harness.locked).toBe(false);
  });

  it("stays paused when the window gains focus while the session is still locked", async () => {
    const harness = createHarness();
    await harness.answer(true);

    await harness.dispatch(harness.win, "focus");
    await harness.answer(true);

    expect(harness.locked).toBe(true);
  });

  it("does not ask again on focus while unlocked", async () => {
    const harness = createHarness();
    await harness.answer(false);

    await harness.dispatch(harness.win, "focus");
    await harness.dispatch(harness.win, "pageshow");

    expect(harness.pendingQueries).toBe(0);
  });

  it("takes a click, key or wheel as proof of an unlocked session", async () => {
    for (const type of ["pointerdown", "keydown", "wheel"]) {
      const harness = createHarness();
      await harness.answer(true);

      await harness.dispatch(harness.win, type);

      expect(harness.locked).toBe(false);
      expect(harness.pendingQueries).toBe(0);
      harness.stop();
    }
  });

  it("drops a query answer that an unlock already overtook", async () => {
    const harness = createHarness();
    await harness.answer(true);
    await harness.dispatch(harness.win, "focus");

    await harness.mainSends({ locked: false });
    await harness.answer(true);

    expect(harness.locked).toBe(false);
  });

  it("drops the first answer when a lock event arrived before it", async () => {
    const harness = createHarness();

    await harness.mainSends({ locked: true });
    await harness.answer(false);

    expect(harness.locked).toBe(true);
  });

  it("counts a failed query as unlocked", async () => {
    const harness = createHarness();
    await harness.answer(true);

    await harness.dispatch(harness.win, "focus");
    await harness.failQuery();

    expect(harness.locked).toBe(false);
  });

  it("ignores a malformed event", async () => {
    const harness = createHarness();
    await harness.answer(true);

    await harness.mainSends({ locked: "no" });
    await harness.mainSends(null);

    expect(harness.locked).toBe(true);
  });

  it("still asks for the lock state without the event API", async () => {
    const harness = createHarness({ listenFails: true });

    await harness.answer(true);

    expect(harness.locked).toBe(true);
  });

  it("leaves the window unlocked and stops listening when stopped", async () => {
    const harness = createHarness();
    await harness.answer(true);

    harness.stop();
    await harness.dispatch(harness.win, "focus");
    await harness.mainSends({ locked: true });

    expect(harness.locked).toBe(false);
    expect(harness.unlistened).toBe(true);
    expect(harness.pendingQueries).toBe(0);
  });
});
