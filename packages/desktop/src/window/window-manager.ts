import { menuText, menuRole } from "../features/menu-labels.js";
import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
  clipboard,
  ipcMain,
  nativeTheme,
} from "electron";
import { classifyLink } from "@getpaseo/protocol/link-classification";

import type { WindowState, WindowStateStore } from "../settings/window-state.js";
import type { DesktopWindowChromeMode } from "./chrome.js";

const WINDOW_STATE_SAVE_DEBOUNCE_MS = 400;
const MAC_TRAFFIC_LIGHT_POSITION = { x: 16, y: 14 } as const;
const MAX_TRAFFIC_LIGHT_OFFSET_Y = 10;

export function readBadgeCount(input: unknown): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) {
    return 0;
  }

  return input;
}

export type WindowTheme = "light" | "dark";
export interface WindowChromeUpdate {
  backgroundColor?: string;
  trafficLightOffsetY?: number;
}

export function readWindowTheme(input: unknown): WindowTheme | null {
  if (input === "light" || input === "dark") {
    return input;
  }

  return null;
}

export function resolveSystemWindowTheme(): WindowTheme {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

export function getWindowBackgroundColor(theme: WindowTheme): string {
  return theme === "dark" ? "#181B1A" : "#ffffff";
}

export function getMainWindowChromeOptions(input: {
  mode: DesktopWindowChromeMode;
}): Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarStyle" | "trafficLightPosition" | "frame" | "titleBarOverlay" | "autoHideMenuBar"
> {
  if (input.mode === "native-mac") {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: true,
      trafficLightPosition: MAC_TRAFFIC_LIGHT_POSITION,
    };
  }

  return {
    frame: false,
    autoHideMenuBar: true,
  };
}

export function applyDesktopWindowChromeMode(input: {
  win: Pick<BrowserWindow, "setWindowButtonVisibility">;
  mode: DesktopWindowChromeMode;
  platform?: NodeJS.Platform;
}): void {
  if ((input.platform ?? process.platform) !== "darwin") return;
  input.win.setWindowButtonVisibility(input.mode === "native-mac");
}

export const DEFAULT_WINDOW_WIDTH = 1200;
export const DEFAULT_WINDOW_HEIGHT = 800;

/**
 * Window size/position options for the BrowserWindow constructor, derived from
 * a restored state when available. Falls back to the default size, and only
 * sets x/y when a full position was persisted (a partial state lets the OS
 * place the window).
 */
export function resolveWindowBounds(
  state: WindowState | null,
): Pick<Electron.BrowserWindowConstructorOptions, "width" | "height" | "x" | "y"> {
  const width = state?.width ?? DEFAULT_WINDOW_WIDTH;
  const height = state?.height ?? DEFAULT_WINDOW_HEIGHT;
  if (state?.x !== undefined && state?.y !== undefined) {
    return { width, height, x: state.x, y: state.y };
  }
  return { width, height };
}

export function restoreWindowBounds(
  win: Pick<BrowserWindow, "getNormalBounds" | "setBounds">,
  state: WindowState,
): void {
  const position = state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {};
  const target = { width: state.width, height: state.height, ...position };
  const requested = { ...target };
  // Windows can round the constructor's DIP bounds differently from setBounds.
  // Correct against the reported rectangle so that each restore does not grow it.
  for (let attempt = 0; attempt < 3; attempt++) {
    const actual = win.getNormalBounds();
    if (
      actual.width === target.width &&
      actual.height === target.height &&
      (target.x === undefined || actual.x === target.x) &&
      (target.y === undefined || actual.y === target.y)
    )
      return;
    if (attempt > 0) {
      requested.width += target.width - actual.width;
      requested.height += target.height - actual.height;
      if (requested.x !== undefined && target.x !== undefined) requested.x += target.x - actual.x;
      if (requested.y !== undefined && target.y !== undefined) requested.y += target.y - actual.y;
    }
    win.setBounds(requested);
  }
}

function readOverlayColor(input: unknown): string | null {
  if (typeof input !== "string") {
    return null;
  }

  return input;
}

function readTrafficLightOffsetY(input: unknown): number | null {
  if (typeof input !== "number" || !Number.isFinite(input)) {
    return null;
  }

  return Math.abs(input) <= MAX_TRAFFIC_LIGHT_OFFSET_Y ? input : null;
}

export function readWindowChromeUpdate(input: unknown): WindowChromeUpdate | null {
  if (!input || typeof input !== "object") {
    return null;
  }

  const candidate = input as Record<string, unknown>;
  const backgroundColor = readOverlayColor(candidate.backgroundColor);
  const trafficLightOffsetY = readTrafficLightOffsetY(candidate.trafficLightOffsetY);

  if (backgroundColor === null && trafficLightOffsetY === null) {
    return null;
  }

  return {
    ...(backgroundColor !== null ? { backgroundColor } : {}),
    ...(trafficLightOffsetY !== null ? { trafficLightOffsetY } : {}),
  };
}

export function applyMacWindowControlsUpdate(input: {
  win: Pick<BrowserWindow, "setWindowButtonPosition">;
  update: WindowChromeUpdate;
}): void {
  if (input.update.trafficLightOffsetY === undefined) {
    return;
  }

  input.win.setWindowButtonPosition({
    x: MAC_TRAFFIC_LIGHT_POSITION.x,
    y: MAC_TRAFFIC_LIGHT_POSITION.y + input.update.trafficLightOffsetY,
  });
}

export function registerWindowManager(input: { mode: DesktopWindowChromeMode }): void {
  ipcMain.handle("paseo:window:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.handle("paseo:window:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.handle("paseo:window:toggleMaximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  ipcMain.handle("paseo:window:isFullscreen", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win?.isFullScreen() ?? false;
  });

  ipcMain.handle("paseo:window:isMaximized", (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  ipcMain.handle("paseo:window:setFullscreen", (event, fullscreen: unknown) => {
    if (typeof fullscreen !== "boolean") return;
    BrowserWindow.fromWebContents(event.sender)?.setFullScreen(fullscreen);
  });

  ipcMain.handle("paseo:window:setBadgeCount", (_event, count?: unknown) => {
    if (process.platform === "darwin" || process.platform === "linux") {
      const badgeCount = readBadgeCount(count);
      try {
        app.setBadgeCount(badgeCount);
      } catch (error) {
        console.warn("[window-manager] Failed to update badge count", {
          count,
          badgeCount,
          error,
        });
      }
    }
  });

  ipcMain.handle("paseo:window:updateChrome", (event, update?: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      return;
    }

    const nextUpdate = readWindowChromeUpdate(update);
    if (!nextUpdate) {
      return;
    }

    if (nextUpdate.backgroundColor) {
      win.setBackgroundColor(nextUpdate.backgroundColor);
    }

    if (input.mode === "native-mac") {
      applyMacWindowControlsUpdate({ win, update: nextUpdate });
    }
  });
}

export function setupWindowResizeEvents(win: BrowserWindow): void {
  // A resize/fullscreen event can fire while the window is tearing down; sending
  // to a destroyed webContents throws. Guard so multi-window close doesn't surface
  // "Object has been destroyed" exceptions.
  const notifyResized = () => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) {
      return;
    }
    win.webContents.send("paseo:window:resized", {});
  };

  win.on("resize", notifyResized);
  win.on("enter-full-screen", notifyResized);
  win.on("leave-full-screen", notifyResized);
}

/**
 * Persist the window's size/position/maximized state so it can be restored on
 * the next launch. Debounces disk writes on resize/move, writes immediately on
 * maximize/unmaximize, and flushes synchronously on close so the final state
 * survives quit/reboot. The latest geometry is captured into memory on every
 * event so a queued async write can never overwrite the close-time snapshot.
 */
export function setupWindowStatePersistence(win: BrowserWindow, store: WindowStateStore): void {
  let latestState: WindowState | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let flushed = false;

  function clearTimer(): void {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function captureState(): void {
    // Skip transient geometry: maximized/fullscreen bounds aren't the size we
    // want to restore to, and a minimized window reports misleading bounds.
    if (win.isMinimized() || win.isFullScreen()) {
      return;
    }
    const bounds = win.getNormalBounds();
    latestState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized(),
    };
  }

  function persist(): void {
    if (latestState) {
      void store.save(latestState).catch((error) => {
        console.warn("[window-manager] Failed to persist window state", error);
      });
    }
  }

  function scheduleSave(): void {
    captureState();
    clearTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, WINDOW_STATE_SAVE_DEBOUNCE_MS);
  }

  function saveNow(): void {
    captureState();
    clearTimer();
    persist();
  }

  // Final synchronous flush. Runs after the window closes AND on app quit: the app's
  // before-quit handler calls app.exit(0), which bypasses the window close
  // event (see daemon/quit-lifecycle.ts), so close alone would miss Cmd+Q.
  function flushFinal(): void {
    if (flushed) {
      return;
    }
    flushed = true;
    clearTimer();
    if (!win.isDestroyed()) {
      captureState();
    }
    if (latestState) {
      try {
        store.saveSync(latestState);
      } catch (error) {
        console.warn("[window-manager] Failed to persist window state on exit", error);
      }
    }
  }

  win.on("resize", scheduleSave);
  win.on("move", scheduleSave);
  win.on("maximize", saveNow);
  win.on("unmaximize", saveNow);
  // A close request can be cancelled by beforeunload. Keep saving until the
  // window actually closes, while capturing geometry before it is destroyed.
  win.on("close", captureState);
  app.on("before-quit", flushFinal);

  win.on("closed", () => {
    flushFinal();
    app.removeListener("before-quit", flushFinal);
  });
}

export interface StandardContextMenuOptions {
  onOpenLink?: (url: string) => void;
  /** Restrict context-menu link actions to HTTP(S) only (used for untrusted browser webviews). */
  httpOnlyLinks?: boolean;
}

function getContextMenuOpenLinkLabel(kind: "web" | "external-protocol" | "internal"): string {
  if (kind === "internal") {
    return menuText("Open Link in Paseo", "Paseo에서 열기");
  }
  if (kind === "external-protocol") {
    return menuText("Open Link in External App", "외부 앱에서 열기");
  }
  return menuText("Open Link in Browser", "기본 브라우저에서 열기");
}

export function buildStandardContextMenuItems(
  contents: WebContents,
  params: Electron.ContextMenuParams,
  options: StandardContextMenuOptions = {},
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];

  const image = Boolean(params.hasImageContents && params.srcURL);
  if (image) {
    items.push(
      {
        label: menuText("Copy Image", "이미지 복사"),
        click: () => contents.copyImageAt(params.x, params.y),
      },
      {
        label: menuText("Save Image As…", "이미지 다른 이름으로 저장…"),
        click: () => contents.downloadURL(params.srcURL),
      },
    );
  }

  if (params.linkURL && (!image || params.linkURL !== params.srcURL)) {
    const classified = classifyLink(params.linkURL);
    const allowedLink =
      classified.kind === "web" ||
      (!options.httpOnlyLinks &&
        (classified.kind === "external-protocol" || classified.kind === "internal"));
    if (allowedLink) {
      if (image) items.push({ type: "separator" });
      const onOpenLink = options.onOpenLink;
      if (onOpenLink) {
        items.push({
          label: getContextMenuOpenLinkLabel(classified.kind),
          click: () => onOpenLink(classified.url),
        });
      }
      items.push({
        label: menuText("Copy Link Address", "링크 주소 복사"),
        click: () => clipboard.writeText(classified.url),
      });
    }
  }
  if (items.length) return items;

  if (!params.isEditable) {
    if (params.selectionText && params.editFlags.canCopy) items.push(menuRole("copy"));
    return items;
  }

  return editableContextMenuItems(contents, params);
}

function editableContextMenuItems(
  contents: WebContents,
  params: Electron.ContextMenuParams,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  if (params.misspelledWord) {
    for (const suggestion of new Set(params.dictionarySuggestions)) {
      items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    items.push({
      label: menuText("Add to Dictionary", "사전에 추가"),
      click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
  }

  const edits: MenuItemConstructorOptions[] = [];
  if (params.editFlags.canCut) edits.push(menuRole("cut"));
  if (params.editFlags.canCopy) edits.push(menuRole("copy"));
  if (params.editFlags.canPaste) edits.push(menuRole("paste"));
  if (params.editFlags.canSelectAll) edits.push(menuRole("selectAll"));
  if (items.length && edits.length) items.push({ type: "separator" });
  return [...items, ...edits];
}

export function setupDefaultContextMenu(
  win: BrowserWindow,
  options: StandardContextMenuOptions = {},
): void {
  win.webContents.on("context-menu", (_event, params) => {
    const items = buildStandardContextMenuItems(win.webContents, params, options);
    if (!items.length) return;
    const menu = Menu.buildFromTemplate(items);
    menu.popup({ window: win });
  });
}
