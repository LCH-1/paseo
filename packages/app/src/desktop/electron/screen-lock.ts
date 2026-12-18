import { listenToDesktopEvent } from "@/desktop/electron/events";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import { getIsScreenLocked, setScreenLocked } from "@/utils/screen-lock";

export const DESKTOP_SCREEN_LOCK_EVENT = "screen-lock";
export const DESKTOP_SCREEN_LOCK_COMMAND = "desktop_get_screen_locked";

// Only someone at an unlocked session can click, type or scroll in the window.
const USER_INPUT_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

type EventSource = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export interface DesktopScreenLockSyncDeps {
  /** Subscribes to the main process's `{ locked }` changes. */
  listen: (handler: (payload: unknown) => void) => Promise<() => void>;
  /** Asks the main process for the lock state, read from the OS at that moment. */
  query: () => Promise<unknown>;
  window: EventSource;
  document: EventSource & { readonly visibilityState: DocumentVisibilityState };
  isLocked: () => boolean;
  setLocked: (locked: boolean) => void;
}

function readLockedPayload(payload: unknown): boolean | null {
  if (typeof payload !== "object" || payload === null || !("locked" in payload)) return null;
  return typeof payload.locked === "boolean" ? payload.locked : null;
}

/**
 * Mirrors the desktop app's screen-lock state into this window, so a window on a locked session
 * counts as hidden: the running indicators stop, the stream stops recomputing, and replica
 * writes batch as in a minimized window.
 *
 * Getting out of that state must never depend on one message. Besides the main process's unlock
 * event, the window asks the main process again whenever it gains focus or becomes visible, and
 * takes any click, key or wheel as proof of an unlocked session. Focus alone does not unlock: a
 * window shown while the session is still locked can receive it. A query that fails counts as
 * unlocked, and stopping the sync leaves the window unlocked.
 */
export function startDesktopScreenLockSync(
  deps: DesktopScreenLockSyncDeps = createDefaultDeps(),
): () => void {
  let stopped = false;
  // Bumped by every event and every input-driven unlock, so an answer to an older query that
  // arrives after them cannot overwrite what they said.
  let revision = 0;
  let unlisten: (() => void) | null = null;

  const apply = (locked: boolean) => {
    if (!stopped) deps.setLocked(locked);
  };

  const askMainProcess = async () => {
    const askedAt = revision;
    let locked = false;
    try {
      locked = (await deps.query()) === true;
    } catch {
      // An older desktop app or a failed read: unlocked, so the window never stays paused.
    }
    if (askedAt === revision) apply(locked);
  };

  const listenToMainProcess = async () => {
    try {
      const stopListening = await deps.listen((payload) => {
        const locked = readLockedPayload(payload);
        if (locked === null) return;
        revision += 1;
        apply(locked);
      });
      if (stopped) stopListening();
      else unlisten = stopListening;
    } catch {
      // Without the event API the window only learns the lock state by asking.
    }
  };

  const recheckIfLocked = () => {
    if (deps.isLocked()) void askMainProcess();
  };
  const handleVisibilityChange = () => {
    if (deps.document.visibilityState === "visible") recheckIfLocked();
  };
  const handleUserInput = () => {
    if (!deps.isLocked()) return;
    revision += 1;
    apply(false);
  };

  deps.window.addEventListener("focus", recheckIfLocked);
  deps.window.addEventListener("pageshow", recheckIfLocked);
  deps.document.addEventListener("visibilitychange", handleVisibilityChange);
  for (const type of USER_INPUT_EVENTS) {
    deps.window.addEventListener(type, handleUserInput, { capture: true, passive: true });
  }

  void listenToMainProcess();
  void askMainProcess();

  return () => {
    if (stopped) return;
    deps.setLocked(false);
    stopped = true;
    unlisten?.();
    deps.window.removeEventListener("focus", recheckIfLocked);
    deps.window.removeEventListener("pageshow", recheckIfLocked);
    deps.document.removeEventListener("visibilitychange", handleVisibilityChange);
    for (const type of USER_INPUT_EVENTS) {
      deps.window.removeEventListener(type, handleUserInput, { capture: true });
    }
  };
}

function createDefaultDeps(): DesktopScreenLockSyncDeps {
  return {
    listen: (handler) => listenToDesktopEvent<unknown>(DESKTOP_SCREEN_LOCK_EVENT, handler),
    query: () => invokeDesktopCommand<unknown>(DESKTOP_SCREEN_LOCK_COMMAND),
    window,
    document,
    isLocked: getIsScreenLocked,
    setLocked: setScreenLocked,
  };
}
