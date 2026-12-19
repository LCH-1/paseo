import { describe, expect, it, vi } from "vitest";
import type { PersistStorage, StorageValue } from "zustand/middleware";
import {
  createDraftPersistStorage,
  DRAFT_PERSIST_INTERVAL_MS,
  type PersistenceScheduler,
} from "./persistence";

interface DraftState {
  text: string;
}

function createDraftPersistence() {
  let nowMs = 0;
  let saved: StorageValue<DraftState> | null = null;
  let scheduled: { callback: () => void; dueAt: number } | null = null;
  const storage: PersistStorage<DraftState> = {
    getItem: () => saved,
    setItem: (_name, value) => {
      saved = value;
    },
    removeItem: () => {
      saved = null;
    },
  };
  const scheduler: PersistenceScheduler = {
    now: () => nowMs,
    schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
    cancel: () => {
      scheduled = null;
    },
  };
  const drafts = createDraftPersistStorage(storage, scheduler);

  return {
    save(text: string) {
      drafts.setItem("drafts", { state: { text } });
    },
    remove() {
      drafts.removeItem("drafts");
    },
    flush() {
      return drafts.flush();
    },
    advance(ms: number) {
      nowMs += ms;
      if (scheduled && scheduled.dueAt <= nowMs) {
        const { callback } = scheduled;
        scheduled = null;
        callback();
      }
    },
    text() {
      return saved?.state.text ?? null;
    },
  };
}

describe("draft persistence", () => {
  it.each(["replace", "clear"] as const)(
    "does not let a late checkpoint undo a later %s",
    async (action) => {
      let release!: () => void;
      const slow = new Promise<void>((resolve) => {
        release = resolve;
      });
      let saved: string | null = null;
      const storage = createDraftPersistStorage<DraftState>({
        getItem: () => null,
        setItem: async (_, { state }) => {
          if (state.text === "old") await slow;
          saved = state.text;
        },
        removeItem: () => {
          saved = null;
        },
      });
      const first = storage.setItem("drafts", { state: { text: "old" } });
      storage.setItem("drafts", { state: { text: "latest" } });
      const final = action === "clear" ? storage.removeItem("drafts") : storage.flush();
      release();
      await Promise.all([first, final]);
      expect(saved).toBe(action === "clear" ? null : "latest");
    },
  );

  it("retains a failed checkpoint for the next explicit flush without a retry loop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const write = vi.fn().mockRejectedValueOnce(new Error("quota")).mockResolvedValue(undefined);
      const storage = createDraftPersistStorage<DraftState>({
        getItem: () => null,
        setItem: write,
        removeItem: () => {},
      });
      const value = { state: { text: "unsent" } };
      await storage.setItem("drafts", value);
      expect(write).toHaveBeenCalledTimes(1);
      await storage.flush();
      await storage.flush();
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenLastCalledWith("drafts", value);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not requeue a rejected write after a newer edit or clear", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const clear of [false, true]) {
        let fail!: (cause: Error) => void;
        const slow = new Promise<void>((_, reject) => {
          fail = reject;
        });
        const write = vi.fn().mockReturnValueOnce(slow);
        const storage = createDraftPersistStorage<DraftState>({
          getItem: () => null,
          setItem: write,
          removeItem: () => {},
        });
        const first = storage.setItem("drafts", { state: { text: "older" } });
        const latest = { state: { text: "latest" } };
        if (clear) storage.removeItem("drafts");
        else storage.setItem("drafts", latest);
        fail(new Error("storage full"));
        await first;
        await storage.flush();
        expect(write).toHaveBeenCalledTimes(clear ? 1 : 2);
        if (!clear) expect(write).toHaveBeenLastCalledWith("drafts", latest);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("checkpoints the first change and the latest change in each interval", () => {
    const drafts = createDraftPersistence();

    drafts.save("a");
    drafts.save("ab");
    drafts.save("abc");
    expect(drafts.text()).toBe("a");

    drafts.advance(DRAFT_PERSIST_INTERVAL_MS - 1);
    expect(drafts.text()).toBe("a");

    drafts.advance(1);
    expect(drafts.text()).toBe("abc");
  });

  it("does not restore a pending draft after storage is cleared", () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    drafts.remove();
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);

    expect(drafts.text()).toBeNull();
  });

  it("continues checkpointing the latest change across consecutive intervals", () => {
    const drafts = createDraftPersistence();

    drafts.save("first");
    drafts.save("first interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("first interval");

    drafts.save("second");
    drafts.save("second interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("second interval");
  });

  it("flushes the latest pending change before the interval ends", async () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    await drafts.flush();

    expect(drafts.text()).toBe("pending checkpoint");
  });
});
