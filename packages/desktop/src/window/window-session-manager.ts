import type {
  DesktopWindowSession,
  SavedDesktopWindow,
  WindowSessionStore,
} from "../settings/window-session.js";
import { isWindowSessionRoute } from "../settings/window-session.js";
import type { WindowMonitor } from "./windows-window-placement.js";

interface WindowSessionContents {
  isDestroyed(): boolean;
  getURL(): string;
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface SessionWindow {
  webContents: WindowSessionContents;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  isMaximized(): boolean;
  getNormalBounds(): { x: number; y: number; width: number; height: number };
  getNativeWindowHandle(): Buffer;
  on(event: string, listener: () => void): unknown;
}

export function createWindowSessionManager(input: {
  store: WindowSessionStore;
  appUrl: string;
  onError(error: unknown): void;
  getMonitor?(bounds: ReturnType<SessionWindow["getNormalBounds"]>): WindowMonitor;
  getVirtualDesktop?(window: SessionWindow): string | undefined;
}) {
  const origin = new URL(input.appUrl);
  const active = new Map<string, { window: SessionWindow; entry: SavedDesktopWindow }>();
  const pendingRestores = new Map<string, SavedDesktopWindow>();
  let session: DesktopWindowSession = { version: 1, restoreAtLogin: false, windows: [] };
  let restoring = false;
  let quitting = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let placementTimer: ReturnType<typeof setInterval> | null = null;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function capture() {
    for (const item of active.values()) {
      const win = item.window;
      if (win.isDestroyed()) continue;
      if (!win.isMinimized() && !win.isFullScreen()) {
        const bounds = win.getNormalBounds();
        item.entry.state = { ...bounds, isMaximized: win.isMaximized() };
        if (input.getMonitor) {
          item.entry.placement = { ...item.entry.placement, monitor: input.getMonitor(bounds) };
        }
      }
      const desktopId = input.getVirtualDesktop?.(win);
      if (desktopId) item.entry.placement = { ...item.entry.placement, desktopId };
      if (win.webContents.isDestroyed()) continue;
      const url = win.webContents.getURL();
      if (!url) continue;
      const parsed = new URL(url);
      if (
        parsed.protocol !== origin.protocol ||
        parsed.hostname !== origin.hostname ||
        parsed.port !== origin.port
      )
        continue;
      const route = parsed.pathname + parsed.search + parsed.hash;
      if (isWindowSessionRoute(route)) item.entry.route = route;
    }
  }

  function persist() {
    clearTimer();
    if (restoring || quitting) return;
    capture();
    // Closing the final window is also an application exit on Windows. Preserve
    // its pre-close snapshot, while explicitly closed sibling windows stay gone.
    if (active.size === 0) return;
    session = {
      ...session,
      windows: [...[...active.values()].map((item) => item.entry), ...pendingRestores.values()],
    };
    try {
      input.store.saveSync(session);
    } catch (error) {
      input.onError(error);
    }
  }

  function schedule() {
    if (quitting) return;
    capture();
    clearTimer();
    timer = setTimeout(persist, 400);
  }

  function observeVirtualDesktopChanges() {
    if (placementTimer || !input.getVirtualDesktop) return;
    // Task View can move a window without a resize or move event from Electron.
    placementTimer = setInterval(() => {
      if (restoring || quitting) return;
      for (const { window, entry } of active.values()) {
        if (window.isDestroyed()) continue;
        const id = input.getVirtualDesktop?.(window);
        if (id && id !== entry.placement?.desktopId) {
          persist();
          break;
        }
      }
    }, 3000);
    placementTimer.unref();
  }

  return {
    hasOpenWindows() {
      return [...active.values()].some((item) => !item.window.isDestroyed());
    },
    async load() {
      session = await input.store.load();
      return session;
    },
    async restore(open: (entry: SavedDesktopWindow) => Promise<void>) {
      const windows = [...session.windows];
      for (const entry of windows) pendingRestores.set(entry.id, entry);
      restoring = true;
      try {
        for (const entry of windows) {
          try {
            await open(entry);
          } catch (error) {
            input.onError(error);
          }
        }
      } finally {
        restoring = false;
        persist();
      }
    },
    track(window: SessionWindow, entry: SavedDesktopWindow) {
      // Electron's webContents getter throws after the native window is closed.
      const contents = window.webContents;
      pendingRestores.delete(entry.id);
      active.set(entry.id, { window, entry: structuredClone(entry) });
      observeVirtualDesktopChanges();
      for (const event of ["move", "resize", "maximize", "unmaximize", "restore"])
        window.on(event, schedule);
      for (const event of ["did-navigate", "did-navigate-in-page"]) contents.on(event, schedule);
      window.on("close", persist);
      window.on("closed", () => {
        active.delete(entry.id);
        if (active.size === 0 && placementTimer) {
          clearInterval(placementTimer);
          placementTimer = null;
        }
        for (const event of ["did-navigate", "did-navigate-in-page"])
          contents.removeListener(event, schedule);
        if (!quitting) persist();
      });
      schedule();
    },
    beginQuit() {
      if (quitting) return;
      persist();
      quitting = true;
      if (placementTimer) clearInterval(placementTimer);
    },
  };
}
