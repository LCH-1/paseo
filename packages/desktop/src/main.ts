import { protectConsoleStreams } from "./diagnostics/console-streams.js";
protectConsoleStreams();

process.emitWarning = (() => {}) as typeof process.emitWarning;

import log from "electron-log/main";
log.transports.console.level = "info";
log.initialize({ spyRendererConsole: true });

import { inheritLoginShellEnv } from "./login-shell-env.js";

import { createBrowserProfileCatalog } from "./features/browser-profile-catalog.js";
import path from "node:path";
import { hostname } from "node:os";
import { randomUUID, randomBytes } from "node:crypto";
import {
  createProjectWindowScope,
  projectWindowArgument,
  projectWindowRoute,
  resolveProjectWindowTitle,
  readNotificationProject,
  selectNotificationWindow,
  type ProjectWindowScope,
} from "./window/project-window.js";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  app,
  autoUpdater as electronAutoUpdater,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  Menu,
  ipcMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  webContents,
} from "electron";
import { registerDaemonManager } from "./daemon/daemon-manager.js";
import { createDesktopAttachmentManager } from "./features/attachments.js";
import { configureDesktopDownloads } from "./features/downloads.js";
import { parsePassthroughCliArgsFromArgv, runPassthroughCli } from "./daemon/cli/passthrough.js";
import { closeAllTransportSessions } from "./daemon/local-transport.js";
import { refreshCliTrampolines } from "./integrations/cli-install/refresh.js";
import { getBundledCliShimPath, getLocalBinDir } from "./integrations/cli-install/paths.js";
import {
  applyDesktopWindowChromeMode,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  restoreWindowBounds,
  registerWindowManager,
  getMainWindowChromeOptions,
  getWindowBackgroundColor,
  resolveSystemWindowTheme,
  resolveWindowBounds,
  setupWindowResizeEvents,
  setupWindowStatePersistence,
  setupDefaultContextMenu,
  buildStandardContextMenuItems,
} from "./window/window-manager.js";
import { setupDarwinCompositorWatchdog } from "./window/compositor-watchdog/index.js";
import { getScreenLockTracker, sendScreenLockChanges } from "./window/screen-lock/index.js";
import { reloadWhenRendererExits } from "./window/renderer-recovery.js";
import { showWindowWhenReady } from "./window/show-when-ready.js";
import { resolveDesktopWindowChromeMode, windowChromeModeArgument } from "./window/chrome.js";
import { registerDialogHandlers, showExternalProtocolPrompt } from "./features/dialogs.js";
import { createExternalProtocolPolicy } from "./features/external-protocol-policy.js";
import {
  registerNotificationHandlers,
  ensureNotificationCenterRegistration,
} from "./features/notifications.js";
import { createExternalUrlOpener } from "./features/opener.js";
import { createBrowserCaptureService } from "./features/browser-capture.js";
import { registerEditorTargetHandlers } from "./features/editor-targets/ipc.js";
import { resolveAppIconPath } from "./features/stamped-icon.js";
import { setupApplicationMenu } from "./features/menu.js";
import {
  BROWSER_NEW_TAB_REQUEST_EVENT,
  buildBrowserPopupWebPreferences,
  decideBrowserWindowOpenRequest,
  getPaseoBrowserIdForWebContents,
  getPaseoBrowserWebContentsForHostWindow,
  getPaseoBrowserWebviewRegistry,
  listRegisteredPaseoBrowserIds,
  isPaseoBrowserWebviewAttach,
  preparePaseoBrowserWebContents,
  PendingBrowserWindowOpenRequests,
  registerBrowserWebviewNavigationGuards,
  unregisterPaseoBrowserFromHost,
  registerAttachedPaseoBrowser,
  setWorkspaceActivePaseoBrowserId,
  unregisterPaseoBrowserHost,
} from "./features/browser-webviews/index.js";
import { isNamedBrowserProfileSlug, parseBrowserPartition } from "./features/browser-partition.js";
import {
  clearPaseoBrowserProfile,
  deleteBrowserProfilePartitionDirectories,
  getLegacyPaseoBrowserProfileSession,
  getPaseoBrowserProfileSessions,
  listBrowserPartitionDirectories,
  listPaseoBrowserProfileGuests,
  pruneOrphanedBrowserProfilePartitions,
  readHostBrowserProxyPartitions,
  readLegacyPaseoBrowserIds,
} from "./features/browser-profile.js";
import {
  extractOrigin,
  installAppSessionPermissions,
  installBrowserWebviewSessionPermissions,
  resolveAppTrustedOrigin,
} from "./features/session-permissions.js";
import {
  applyProxiedWebContentsPolicy,
  createElectronBrowserProxyController,
} from "./features/browser-proxy/index.js";
import { parseOpenProjectPathFromArgv } from "./open-project-routing.js";
import {
  createDesktopWindowOwner,
  type DesktopWindowOwner,
  type OwnedDesktopWindow,
} from "./window/desktop-window-owner.js";
import { getDesktopSettingsStore } from "./settings/desktop-settings-electron.js";
import { createWindowStateStore } from "./settings/window-state.js";
import {
  isDesktopManagedDaemonRunningSync,
  readDesktopManagedLocalCredential,
  stopDesktopDaemonViaCli,
} from "./daemon/daemon-manager.js";
import {
  createQuitLifecycle,
  registerExternalQuitSignals,
  stopDesktopManagedDaemonOnQuitIfNeeded,
} from "./daemon/quit-lifecycle.js";
import { runDesktopStartup } from "./desktop-startup.js";
import { runBundledSetup } from "./bundled-setup.js";
import { readDaemonInstance, resolvePaseoHome } from "@getpaseo/server/daemon-control";
import { registerBrowserAutomationIpc } from "./features/browser-automation/ipc.js";
import { BrowserKeyboard } from "./features/browser-keyboard/index.js";
import { installAppUpdateOnQuit, startAppUpdatePacing } from "./features/auto-updater.js";
import {
  buildInternalLinkRoute,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import {
  AgentProjectLookup,
  InternalNavigationInbox,
  parseInternalLinkFromArgv,
} from "./agent-navigation.js";
import {
  createWindowSessionStore,
  readTabGroupWindow,
  tabGroupWindowArgument,
  type SavedDesktopWindow,
  type TabGroupWindow,
} from "./settings/window-session.js";
import { createWindowSessionManager, type SessionWindow } from "./window/window-session-manager.js";
import { loadWindowsVirtualDesktop } from "./window/windows-virtual-desktop.js";
import {
  placeNewWindowOnSourceMonitor,
  resolveWindowMonitorBounds,
  type WindowMonitor,
  type WindowsWindowPlacement,
} from "./window/windows-window-placement.js";
import type { WindowState } from "./settings/window-state.js";

const DEV_SERVER_URL = process.env.EXPO_DEV_URL ?? "http://localhost:8081";
const APP_SCHEME = "paseo";
const RESTORE_WINDOWS_ARGUMENT = "--restore-window-session";
const startupArgv = process.argv.filter((argument) => argument !== RESTORE_WINDOWS_ARGUMENT);
const PASEO_DEBUG = process.env.PASEO_DEBUG === "1";
const DISABLE_SINGLE_INSTANCE_LOCK = process.env.PASEO_DISABLE_SINGLE_INSTANCE_LOCK === "1";
const APP_NAME = process.env.PASEO_TEST_APP_NAME?.trim() || "Paseo";
const DESKTOP_WINDOW_CHROME_MODE = resolveDesktopWindowChromeMode({
  platform: process.platform,
  override: process.env.PASEO_DESKTOP_WINDOW_CONTROLS,
  isPackaged: app.isPackaged,
});
const UPDATE_QUIT_DEADLINE_MS = 5_000;
const pendingBrowserWindowOpenRequests = new PendingBrowserWindowOpenRequests();
const internalNavigationInbox = new InternalNavigationInbox<PaseoInternalLinkTarget>();
const desktopAttachments = createDesktopAttachmentManager();
const agentProjectLookup = new AgentProjectLookup();

// A second-instance launch can arrive before the packaged protocol handler,
// IPC handlers, and first window exist. Wait for full bootstrap, not just
// app.whenReady(), before delivering navigation to the renderer.
let resolveBootstrapComplete: () => void;
const bootstrapComplete = new Promise<void>((resolve) => {
  resolveBootstrapComplete = resolve;
});
let bootstrapIsComplete = false;

app.setName(APP_NAME);
if (process.platform === "win32") {
  app.setAppUserModelId("sh.paseo.desktop");
}
log.info("[desktop] app startup", {
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  isPackaged: app.isPackaged,
});

interface AttachedBrowserInput {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  webContentsId: number;
}

function readAttachedBrowserInput(input: unknown): AttachedBrowserInput | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const partition = record.partition;
  if (typeof partition !== "string" || parseBrowserPartition(partition) === null) {
    return null;
  }
  if (typeof record.browserId !== "string" || record.browserId.trim().length === 0) {
    return null;
  }
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  if (
    typeof record.webContentsId !== "number" ||
    !Number.isInteger(record.webContentsId) ||
    record.webContentsId <= 0
  ) {
    return null;
  }
  return {
    partition,
    browserId: record.browserId.trim(),
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    webContentsId: record.webContentsId,
  };
}

function readActiveBrowserInput(
  input: unknown,
): { serverId: string; workspaceId: string; browserId: string | null } | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  const browserId = typeof record.browserId === "string" ? record.browserId.trim() : null;
  return {
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    browserId: browserId || null,
  };
}

const browserKeyboard = new BrowserKeyboard(getPaseoBrowserWebviewRegistry());
browserKeyboard.registerIpc();
const browserProxy = createElectronBrowserProxyController({
  readLocalCredential: readDesktopManagedLocalCredential,
});

function showBrowserWebviewContextMenu(
  win: BrowserWindow,
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
): void {
  const menu = Menu.buildFromTemplate([
    ...buildStandardContextMenuItems(contents, params, {
      httpOnlyLinks: true,
      onOpenLink: (url) => {
        void externalUrlOpener.open(url, { parentWindow: win }).catch((error) => {
          log.warn("[browser-webview] failed to open context menu link", error);
        });
      },
    }),
    ...(app.isPackaged
      ? []
      : [
          { type: "separator" as const },
          {
            label: "Inspect Element",
            click: () => {
              log.info("[browser-devtools] inspect-element.request", {
                webContentsId: contents.id,
                browserId: getPaseoBrowserIdForWebContents(contents),
                x: params.x,
                y: params.y,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
              contents.openDevTools({ mode: "detach" });
              contents.inspectElement(params.x, params.y);
              log.info("[browser-devtools] inspect-element.done", {
                webContentsId: contents.id,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
            },
          },
        ]),
  ]);
  menu.popup({ window: win });
}

function getBrowserPopupWindowOptions(
  mainWindow: BrowserWindow,
  openerSession: Electron.Session,
): Electron.BrowserWindowConstructorOptions {
  return {
    parent: mainWindow,
    show: true,
    autoHideMenuBar: true,
    webPreferences: buildBrowserPopupWebPreferences(openerSession),
  };
}
function installBrowserWindowOpenHandler(input: {
  contents: Electron.WebContents;
  sourceContents: Electron.WebContents;
  mainWindow: BrowserWindow;
}): void {
  const { contents, sourceContents, mainWindow } = input;

  contents.setWindowOpenHandler(({ url, disposition, frameName, features, postBody }) => {
    const decision = decideBrowserWindowOpenRequest({
      url,
      disposition,
      frameName,
      features,
      hasPostBody: postBody !== undefined && postBody !== null,
    });

    if (decision.kind === "deny") {
      return { action: "deny" };
    }
    if (decision.kind === "popup") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: getBrowserPopupWindowOptions(mainWindow, contents.session),
      };
    }

    const sourceBrowserId = getPaseoBrowserIdForWebContents(sourceContents);
    if (sourceBrowserId) {
      mainWindow.webContents.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
        sourceBrowserId,
        url: decision.url,
      });
    } else {
      pendingBrowserWindowOpenRequests.add(sourceContents.id, decision.url);
    }
    return { action: "deny" };
  });

  contents.on("did-create-window", (popupWindow) => {
    const popupContents = popupWindow.webContents;
    applyProxiedWebContentsPolicy(popupContents, browserProxy.manager);
    registerBrowserWebviewNavigationGuards(popupContents);
    popupContents.on("context-menu", (_event, params) => {
      showBrowserWebviewContextMenu(popupWindow, popupContents, params);
    });
    installBrowserWindowOpenHandler({
      contents: popupContents,
      sourceContents,
      mainWindow,
    });
  });
}

// In dev mode, detect git worktrees and isolate each instance so multiple
// Electron windows can run side-by-side (separate userData = separate lock).
let devWorktreeName: string | null = null;
const forcedUserDataDir = process.env.PASEO_ELECTRON_USER_DATA_DIR?.trim();
if (forcedUserDataDir) {
  app.setPath("userData", forcedUserDataDir);
  log.info("[dev-user-data] forced userData dir:", forcedUserDataDir);
} else if (!app.isPackaged) {
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf-8",
      timeout: 3000,
      windowsHide: true,
    }).trim();
    devWorktreeName = path.basename(topLevel);
    // Main checkout (e.g. "paseo") gets default userData — only worktrees diverge.
    const commonDir = path.resolve(
      topLevel,
      execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: topLevel,
        encoding: "utf-8",
        timeout: 3000,
        windowsHide: true,
      }).trim(),
    );
    const isWorktree = path.resolve(topLevel, ".git") !== commonDir;
    if (isWorktree) {
      app.setPath("userData", path.join(app.getPath("appData"), `Paseo-${devWorktreeName}`));
      log.info("[worktree] isolated userData for worktree:", devWorktreeName);
    } else {
      devWorktreeName = null;
    }
  } catch {
    devWorktreeName = null;
  }
}

// Allow users to pass Chromium flags via PASEO_ELECTRON_FLAGS for debugging
// rendering issues (e.g. "--disable-gpu --ozone-platform=x11").
// Must run before app.whenReady().
const electronFlags = process.env.PASEO_ELECTRON_FLAGS?.trim();
if (electronFlags) {
  for (const token of electronFlags.split(/\s+/)) {
    const [key, ...rest] = token.replace(/^--/, "").split("=");
    app.commandLine.appendSwitch(key, rest.join("=") || undefined);
  }
  log.info("[electron-flags]", electronFlags);
}

if (process.platform === "linux") {
  // Keep the desktop/dock identity independent of the wrapped Electron filename.
  app.setDesktopName("Paseo.desktop");
  if (!app.commandLine.hasSwitch("class")) app.commandLine.appendSwitch("class", "Paseo");
  log.info("[linux-sandbox]", {
    enabled: !app.commandLine.hasSwitch("no-sandbox"),
    reason: process.env.PASEO_DESKTOP_SANDBOX_REASON ?? "Chromium default",
  });
}

const APP_TRUSTED_ORIGIN = resolveAppTrustedOrigin({
  isPackaged: app.isPackaged,
  appScheme: APP_SCHEME,
  devServerUrl: DEV_SERVER_URL,
});
const externalProtocolPolicy = createExternalProtocolPolicy({
  userDataPath: app.getPath("userData"),
  prompt: showExternalProtocolPrompt,
  onStorageError: (error) => {
    log.warn("[external-protocol] failed to read or persist allowed protocols", error);
  },
});
const externalUrlOpener = createExternalUrlOpener({
  openExternal: shell.openExternal,
  openInternal: (target, options) =>
    desktopWindowOwner.openOrFocusNavigation(target, {
      preferredWindow: options?.parentWindow ? ownedDesktopWindow(options.parentWindow) : null,
    }),
  policy: externalProtocolPolicy,
  trustedOrigin: APP_TRUSTED_ORIGIN,
});

let pendingOpenProjectPath = parseOpenProjectPathFromArgv({
  argv: startupArgv,
  isDefaultApp: process.defaultApp,
});
let pendingInternalNavigation = parseInternalLinkFromArgv(startupArgv);

// Each window pulls its own pending open-project path on mount, keyed by
// webContents id, so deep-linked windows (second-instance launches, the
// in-app "Open in new window" action) land on the right project without
// racing a global.
let desktopWindowOwner: DesktopWindowOwner<PaseoInternalLinkTarget>;

if (PASEO_DEBUG) {
  log.info("[open-project] argv:", process.argv);
  log.info("[open-project] isDefaultApp:", process.defaultApp);
  log.info("[open-project] pendingOpenProjectPath:", pendingOpenProjectPath);
}

// The renderer pulls the pending path on mount via IPC — this avoids
// a race where the push event arrives before React registers its listener.
ipcMain.handle("paseo:get-pending-open-project", (event) => {
  const webContentsId = event.sender.id;
  const result = desktopWindowOwner.takePendingProject(webContentsId);
  log.info("[open-project] renderer requested pending path:", {
    webContentsId,
    pendingPath: result,
  });
  return result;
});

ipcMain.handle("paseo:agent-navigation:ready", (event) => {
  agentProjectLookup.windowReady(event.sender.id);
  return internalNavigationInbox.windowReady(event.sender.id);
});

const profileCatalog = createBrowserProfileCatalog(app.getPath("userData"));
ipcMain.handle("paseo:browser:list-profiles", () => profileCatalog.list());
ipcMain.handle("paseo:browser:create-profile", (_event, input: unknown) =>
  profileCatalog.create(input),
);
ipcMain.handle("paseo:browser:rename-profile", (_event, input: unknown) =>
  profileCatalog.rename(input),
);
ipcMain.handle("paseo:browser:remove-profile", async (_event, input: unknown) => {
  const slug =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as { slug?: unknown }).slug
      : undefined;
  if (typeof slug !== "string") {
    return { ok: false, code: "invalid" } as const;
  }
  if (slug === "default") {
    return { ok: false, code: "reserved" } as const;
  }
  if (!isNamedBrowserProfileSlug(slug)) {
    return { ok: false, code: "invalid" } as const;
  }
  const removed = await profileCatalog.remove({ slug });
  if (!removed.ok) {
    return removed;
  }
  const userData = app.getPath("userData");
  // The profile's sessions on the local route and on every host route.
  const profileSessions = getPaseoBrowserProfileSessions(
    session,
    await listBrowserPartitionDirectories(userData),
    { slug, hostPartitions: browserProxy.manager.listKnownPartitions() },
  );
  browserProxy.manager.releaseProfile(slug);
  const openGuests = listPaseoBrowserProfileGuests({
    profileSessions,
    webContents: webContents.getAllWebContents(),
  });
  for (const guest of openGuests) {
    getPaseoBrowserWebviewRegistry().unregisterWebContents(guest.id);
    try {
      guest.close({ waitForBeforeUnload: false });
    } catch (error) {
      log.warn("[browser-profile] failed to close guest on profile removal", {
        slug,
        webContentsId: guest.id,
        error,
      });
    }
  }
  try {
    await clearPaseoBrowserProfile({
      profileSessions,
      listGuests: () => [],
      logReloadError: () => {},
    });
    for (const profileSession of profileSessions) {
      profileSession.flushStorageData();
    }
  } catch (error) {
    log.warn("[browser-profile] failed to clear session before deleting partition", {
      slug,
      error,
    });
  }
  try {
    await deleteBrowserProfilePartitionDirectories(userData, slug);
  } catch (error) {
    log.warn("[browser-profile] failed to delete profile partition directory", {
      slug,
      error,
    });
  }
  return { ok: true } as const;
});
ipcMain.handle(
  "paseo:agent-navigation:project-match",
  (event, requestId: unknown, workspaceId: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    agentProjectLookup.report(event.sender.id, requestId, workspaceId);
  },
);

ipcMain.handle("paseo:browser:register-attached", (event, rawInput: unknown) => {
  const input = readAttachedBrowserInput(rawInput);
  if (!input) {
    throw new Error("Invalid attached browser registration");
  }
  const registered = registerAttachedPaseoBrowser({
    ...input,
    sender: event.sender,
    sessionFromPartition: (partition) => session.fromPartition(partition),
    isAllowedHostSession: (candidate) => browserProxy.manager.isProxiedSession(candidate),
    findWebContents: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  });
  if (!registered) {
    throw new Error("Attached browser registration was rejected");
  }
  const guest = webContents.fromId(input.webContentsId);
  if (!guest) {
    throw new Error("Attached browser guest disappeared after registration");
  }
  browserKeyboard.attach({ contents: guest, hostContents: event.sender });
  log.info("[browser-webview] registered", {
    browserId: input.browserId,
    webContentsId: input.webContentsId,
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  for (const url of pendingBrowserWindowOpenRequests.take(input.webContentsId)) {
    event.sender.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
      sourceBrowserId: input.browserId,
      url,
    });
  }
});

ipcMain.handle("paseo:browser:unregister-workspace-browser", async (event, browserId: unknown) => {
  if (typeof browserId === "string" && browserId.trim().length > 0) {
    const normalizedBrowserId = browserId.trim();
    const hasOtherHost = getPaseoBrowserWebviewRegistry().hasBrowserInOtherHostWindow(
      event.sender.id,
      normalizedBrowserId,
    );
    unregisterPaseoBrowserFromHost(event.sender.id, normalizedBrowserId);
    // COMPAT(browserProfile): added in v0.1.108; remove after 2027-01-15.
    const legacyProfile = hasOtherHost
      ? null
      : getLegacyPaseoBrowserProfileSession(
          session,
          normalizedBrowserId,
          await listBrowserPartitionDirectories(app.getPath("userData")),
        );
    if (legacyProfile) {
      try {
        await clearPaseoBrowserProfile({
          profileSessions: [legacyProfile],
          listGuests: () => [],
          logReloadError: () => {},
        });
      } catch (error) {
        log.warn("[browser-profile] failed to clear legacy tab profile", {
          browserId: normalizedBrowserId,
          error,
        });
      }
    }
  }
});

ipcMain.handle("paseo:browser:set-workspace-active-browser", (event, rawInput: unknown) => {
  const input = readActiveBrowserInput(rawInput);
  if (input) {
    setWorkspaceActivePaseoBrowserId({ ...input, hostWebContentsId: event.sender.id });
  }
});

ipcMain.handle("paseo:browser:focus", (event, browserId: unknown): boolean => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    return false;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    return false;
  }
  contents.focus();
  return true;
});

ipcMain.handle("paseo:browser:open-devtools", (event, browserId: unknown) => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    const result = {
      ok: false,
      reason: "invalid-browser-id",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.invalid", result);
    return result;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    const result = {
      ok: false,
      reason: "browser-webcontents-not-found",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.not-found", result);
    return result;
  }
  log.info("[browser-devtools] open-devtools.request", {
    browserId,
    webContentsId: contents.id,
    isDestroyed: contents.isDestroyed(),
    isDevToolsOpened: contents.isDevToolsOpened(),
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  contents.openDevTools({ mode: "detach" });
  const result = {
    ok: true,
    reason: "opened",
    browserId,
    webContentsId: contents.id,
    isDevToolsOpened: contents.isDevToolsOpened(),
  };
  log.info("[browser-devtools] open-devtools.done", result);
  return result;
});

ipcMain.handle("paseo:browser:clear-profile", async (_event, rawInput?: unknown) => {
  const options =
    typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
      ? (rawInput as { slug?: unknown; legacyBrowserIds?: unknown; hostServerIds?: unknown })
      : undefined;
  const slug = typeof options?.slug === "string" ? options.slug : undefined;
  const directories = await listBrowserPartitionDirectories(app.getPath("userData"));
  const legacyDirectories = readLegacyPaseoBrowserIds(options?.legacyBrowserIds).map(
    (browserId) => `paseo-browser-${browserId}`,
  );
  const allDirectories = [...new Set([...directories, ...legacyDirectories])];
  // Host partitions on disk arrive through `directories`.
  const hostPartitions = [
    ...browserProxy.manager.listKnownPartitions(),
    ...readHostBrowserProxyPartitions(options?.hostServerIds),
  ];
  const liveSessions = webContents
    .getAllWebContents()
    .filter((contents) => getPaseoBrowserIdForWebContents(contents) !== null)
    .map((contents) => contents.session);
  const profileSessions = getPaseoBrowserProfileSessions(session, allDirectories, {
    hostPartitions,
    liveSessions,
    slug,
  });
  await clearPaseoBrowserProfile({
    profileSessions,
    listGuests: () =>
      listPaseoBrowserProfileGuests({
        profileSessions,
        webContents: webContents.getAllWebContents(),
      }),
    logReloadError: (webContentsId, error) => {
      log.warn("[browser-profile] failed to reload guest", { webContentsId, error });
    },
  });
});

const browserCapture = createBrowserCaptureService<Electron.NativeImage>({
  findGuest: getPaseoBrowserWebContentsForHostWindow,
  decodeImage: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
  clipboard: {
    write: async ({ text, image }) => {
      const items: Record<string, string | Blob> = {};
      if (text) items["text/plain"] = text;
      if (image) {
        const png = image.toPNG();
        const bytes = new Uint8Array(png.byteLength);
        bytes.set(png);
        items["image/png"] = new Blob([bytes], { type: "image/png" });
      }
      await clipboard.write([new ClipboardItem(items)]);
    },
  },
  warn: (event, details) => log.warn(`[browser-capture] ${event}`, details),
});

ipcMain.handle("paseo:browser:capture-element", (event, browserId: unknown, rect: unknown) =>
  browserCapture.capture({ browserId, hostWebContentsId: event.sender.id, rect }),
);

ipcMain.handle("paseo:browser:copy-element", (_event, payload: unknown) =>
  browserCapture.copy(payload),
);

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------

function getPreloadPath(): string {
  return path.join(__dirname, "preload.js");
}

function getBrowserKeyboardPreloadPath(): string {
  return path.join(__dirname, "features", "browser-keyboard", "guest-preload.js");
}

function getAppDistDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "app-dist");
  }

  return path.resolve(__dirname, "../../app/dist");
}

function getWindowIconCandidates(): string[] {
  if (app.isPackaged) {
    if (process.platform === "win32") {
      return [
        path.join(process.resourcesPath, "icon.ico"),
        path.join(process.resourcesPath, "icon.png"),
      ];
    }
    return [path.join(process.resourcesPath, "icon.png")];
  }
  if (process.platform === "win32") {
    return [
      path.resolve(__dirname, "../assets/icon-dev.png"),
      path.resolve(__dirname, "../assets/icon.ico"),
      path.resolve(__dirname, "../assets/icon.png"),
    ];
  }
  return [
    path.resolve(__dirname, "../assets/icon-dev.png"),
    path.resolve(__dirname, "../assets/icon.png"),
  ];
}

function getWindowIconPath(): string | null {
  const candidates = getWindowIconCandidates();
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function getDevBuildLabel(): string | null {
  if (app.isPackaged) {
    return null;
  }
  return process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;
}

let cachedEffectiveIconPath: string | null = null;

async function getEffectiveAppIconPath(): Promise<string | null> {
  if (cachedEffectiveIconPath !== null) {
    return cachedEffectiveIconPath;
  }
  const baseIconPath = getWindowIconPath();
  if (app.isPackaged || !baseIconPath) {
    cachedEffectiveIconPath = baseIconPath;
    return baseIconPath;
  }
  const devLabel = getDevBuildLabel();
  cachedEffectiveIconPath = await resolveAppIconPath({
    isPackaged: false,
    baseIconPath,
    devLabel,
    cacheDir: app.getPath("userData"),
  });
  return cachedEffectiveIconPath;
}

async function applyAppIcon(): Promise<void> {
  // Packaged apps keep the bundle icon and its macOS system appearance.
  if (app.isPackaged || process.platform !== "darwin") {
    return;
  }

  const iconPath = await getEffectiveAppIconPath();
  if (!iconPath) {
    return;
  }

  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    return;
  }

  app.dock?.setIcon(icon);
}

// Work areas with the primary display first, so window-state clamping treats
// it as the fallback. getAllDisplays() order is not guaranteed to lead with it.
function getMonitorsPrimaryFirst(): WindowMonitor[] {
  const primary = screen.getPrimaryDisplay();
  const others = screen.getAllDisplays().filter((display) => display.id !== primary.id);
  return [primary, ...others].map(({ id, workArea }) => ({ id, workArea }));
}

function resolveDesktopOsVersion(): string | undefined {
  if (process.platform === "linux") {
    try {
      const content = readFileSync("/etc/os-release", "utf8");
      const match = content.match(/^PRETTY_NAME=(?:"([^"\n]+)"|'([^'\n]+)'|([^\n]+))$/m);
      const prettyName = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
      if (prettyName) {
        return prettyName.slice(0, 48);
      }
    } catch {
      // Fall through to Electron's process.getSystemVersion() when /etc/os-release is unavailable.
    }
  }
  const systemVersion =
    typeof process.getSystemVersion === "function" ? process.getSystemVersion().trim() : "";
  return systemVersion ? systemVersion.slice(0, 48) : undefined;
}

const browserHostComputerName =
  hostname()
    .replace(/\.local$/i, "")
    .trim()
    .slice(0, 120) || "Desktop";
const desktopOsVersion = resolveDesktopOsVersion();
const browserHostSessionCode = randomBytes(3).toString("hex").toUpperCase();
let browserHostWindowNumber = 0;

const projectWindowIds = new Map<number, ProjectWindowScope>();
let windowSessionManager: ReturnType<typeof createWindowSessionManager> | null = null;
let virtualDesktop: ReturnType<typeof loadWindowsVirtualDesktop> = null;
const pendingWindowDesktops = new WeakMap<SessionWindow, string>();

function readWindowDesktop(win: SessionWindow): string | undefined {
  return (
    pendingWindowDesktops.get(win) ??
    virtualDesktop?.getDesktopId(win.getNativeWindowHandle()) ??
    undefined
  );
}

function showWindowOnSavedDesktop(
  win: BrowserWindow,
  desktopId: string,
  restore: boolean,
  maximized: boolean,
): void {
  const desktop = virtualDesktop;
  if (!desktop) {
    win.show();
    return;
  }
  const handle = win.getNativeWindowHandle();
  desktop.moveToDesktop(handle, desktopId);
  const focused = BrowserWindow.getFocusedWindow();
  if (maximized) win.maximize();
  else if (!restore && focused && readWindowDesktop(focused) === desktopId) win.show();
  else win.showInactive();
  // Explorer may register the HWND only when it is first shown at login.
  // Retry briefly without switching the active desktop or moving a focused window.
  let attempts = 0;
  const retry = () => {
    if (!win.isDestroyed() && !win.isFocused() && desktop.getDesktopId(handle) !== desktopId) {
      desktop.moveToDesktop(handle, desktopId);
      if (++attempts < 5) {
        setTimeout(retry, 250).unref();
        return;
      }
    }
    pendingWindowDesktops.delete(win);
  };
  retry();
}

async function waitForSavedWindowMonitors(windows: SavedDesktopWindow[]): Promise<void> {
  if (process.platform !== "win32" || windows.length === 0) return;
  const displaysReady = () => {
    const monitors = getMonitorsPrimaryFirst();
    return windows.every(({ state, placement }) => {
      if (state.x === undefined || state.y === undefined) return true;
      const saved = placement?.monitor;
      if (saved) {
        return monitors.some(
          ({ id, workArea }) =>
            id === saved.id ||
            (workArea.x === saved.workArea.x &&
              workArea.y === saved.workArea.y &&
              workArea.width === saved.workArea.width &&
              workArea.height === saved.workArea.height),
        );
      }
      return resolveWindowMonitorBounds(state, undefined, monitors).x !== undefined;
    });
  };
  if (displaysReady()) return;

  const deadline = Date.now() + 5000;
  await new Promise<void>((resolve) => {
    const check = () => {
      if (displaysReady() || Date.now() >= deadline) resolve();
      else setTimeout(check, 200);
    };
    setTimeout(check, 200);
  });
}

interface CreateDesktopWindowOptions {
  initialRoute?: string | null;
  projectWindow?: ProjectWindowScope;
  tabGroupWindow?: TabGroupWindow;
  savedWindow?: SavedDesktopWindow;
  restoreWindowState?: boolean;
  sourceWindow?: BrowserWindow;
  onCreated?: (webContentsId: number) => void;
  onClosed?: (webContentsId: number) => void;
}

async function getRestoredWindowGeometry(options: CreateDesktopWindowOptions) {
  // Keep the legacy primary-window preference for a first launch/migration.
  // A restored multi-window session owns each window's geometry independently.
  const restoreWindowState = options.restoreWindowState ?? false;
  const preferences = createWindowStateStore({ userDataPath: app.getPath("userData") });
  const windowStateStore = restoreWindowState ? preferences : null;
  const preferred = await preferences.load();
  let placement = options.savedWindow?.placement;
  const source =
    process.platform === "win32" && !options.savedWindow && !restoreWindowState
      ? (options.sourceWindow ?? BrowserWindow.getFocusedWindow())
      : null;
  if (source && !source.isDestroyed()) {
    const bounds = source.isMaximized() ? source.getBounds() : source.getNormalBounds();
    const { id, workArea } = screen.getDisplayMatching(bounds);
    const monitor = { id, workArea };
    placement = { monitor, desktopId: readWindowDesktop(source) };
    const size = preferred ?? {
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      isMaximized: false,
    };
    return {
      windowStateStore,
      restoredWindowState: placeNewWindowOnSourceMonitor(size, bounds, monitor),
      placement,
    };
  }
  const savedWindowState =
    options.savedWindow?.state ??
    (restoreWindowState || !preferred
      ? preferred
      : { width: preferred.width, height: preferred.height, isMaximized: false });
  const restoredWindowState = savedWindowState
    ? resolveWindowMonitorBounds(savedWindowState, placement?.monitor, getMonitorsPrimaryFirst())
    : null;
  return { windowStateStore, restoredWindowState, placement };
}

function getDesktopWindowTitle(options: CreateDesktopWindowOptions): string {
  let title = devWorktreeName ? `${APP_NAME} (${devWorktreeName})` : APP_NAME;
  if (options.projectWindow) title = `${options.projectWindow.projectName} · ${APP_NAME}`;
  return title;
}

function prepareDesktopWindowPresentation(
  window: BrowserWindow,
  state: WindowState | null,
  desktopId: string | undefined,
  restore: boolean,
): void {
  if (state) restoreWindowBounds(window, state);
  const maximized = state?.isMaximized === true;
  if (desktopId && virtualDesktop) {
    pendingWindowDesktops.set(window, desktopId);
    showWindowWhenReady(window, {
      showOnLoad: false,
      reveal: () => showWindowOnSavedDesktop(window, desktopId, restore, maximized),
    });
    return;
  }
  if (maximized) window.maximize();
  showWindowWhenReady(window, { showOnLoad: process.platform === "linux" });
}

function trackDesktopWindowSession(
  window: BrowserWindow,
  options: CreateDesktopWindowOptions,
  restoredState: WindowState | null,
  placement: WindowsWindowPlacement | undefined,
): void {
  windowSessionManager?.track(window, {
    id:
      options.savedWindow?.id ??
      options.tabGroupWindow?.key ??
      options.projectWindow?.windowId ??
      randomUUID(),
    projectWindow: options.projectWindow ?? null,
    tabGroupWindow: options.tabGroupWindow,
    route: options.initialRoute ?? "/",
    state: restoredState ?? { ...window.getNormalBounds(), isMaximized: false },
    placement,
  });
}

async function createWindow(options: CreateDesktopWindowOptions = {}): Promise<BrowserWindow> {
  const iconPath = await getEffectiveAppIconPath();
  const systemTheme = resolveSystemWindowTheme();
  const { windowStateStore, restoredWindowState, placement } =
    await getRestoredWindowGeometry(options);
  const browserHostLabel = `${browserHostComputerName} · Window ${++browserHostWindowNumber} (${browserHostSessionCode})`;
  const mainWindow = new BrowserWindow({
    title: getDesktopWindowTitle(options),
    ...resolveWindowBounds(restoredWindowState),
    show: false,
    backgroundColor: getWindowBackgroundColor(systemTheme),
    ...(iconPath ? { icon: iconPath } : {}),
    ...getMainWindowChromeOptions({
      mode: DESKTOP_WINDOW_CHROME_MODE,
    }),
    webPreferences: {
      preload: getPreloadPath(),
      additionalArguments: [
        windowChromeModeArgument(DESKTOP_WINDOW_CHROME_MODE),
        `--paseo-device-name=${browserHostComputerName}`,
        ...(desktopOsVersion ? [`--paseo-os-version=${desktopOsVersion}`] : []),
        `--paseo-browser-host-label=${browserHostLabel}`,
        `--paseo-browser-host-instance-id=${randomUUID()}`,
        ...(options.tabGroupWindow
          ? [tabGroupWindowArgument(options.tabGroupWindow, options.savedWindow?.route)]
          : []),
        ...(options.projectWindow ? [projectWindowArgument(options.projectWindow)] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  applyDesktopWindowChromeMode({ win: mainWindow, mode: DESKTOP_WINDOW_CHROME_MODE });

  const webContentsId = mainWindow.webContents.id;
  desktopAttachments.registerWindow(webContentsId);
  const projectScope = options.projectWindow;
  if (projectScope) {
    mainWindow.on("page-title-updated", (event, title) => {
      const resolvedTitle = resolveProjectWindowTitle(projectScope, title, APP_NAME);
      if (resolvedTitle !== title) {
        event.preventDefault();
        mainWindow.setTitle(resolvedTitle);
      }
    });
  }
  if (options.projectWindow) projectWindowIds.set(webContentsId, options.projectWindow);
  options.onCreated?.(webContentsId);
  mainWindow.webContents.on("did-start-navigation", (_event, url, isSameDocument, isMainFrame) => {
    if (
      isMainFrame &&
      !isSameDocument &&
      APP_TRUSTED_ORIGIN !== null &&
      extractOrigin(url) === APP_TRUSTED_ORIGIN
    ) {
      internalNavigationInbox.windowLoading(webContentsId);
      desktopAttachments.windowLoading(webContentsId);
    }
  });
  mainWindow.webContents.once("destroyed", () => {
    desktopAttachments.unregisterWindow(webContentsId);
  });
  mainWindow.on("closed", () => {
    projectWindowIds.delete(webContentsId);
    options.onClosed?.(webContentsId);
    internalNavigationInbox.removeWindow(webContentsId);
    desktopAttachments.unregisterWindow(webContentsId);
    unregisterPaseoBrowserHost(webContentsId);
    browserKeyboard.detachHost(webContentsId);
  });

  if (devWorktreeName) {
    app.dock?.setBadge(devWorktreeName);
  }

  reloadWhenRendererExits(mainWindow);
  prepareDesktopWindowPresentation(
    mainWindow,
    restoredWindowState,
    placement?.desktopId,
    Boolean(options.savedWindow),
  );

  setupDarwinCompositorWatchdog(mainWindow);
  sendScreenLockChanges(mainWindow, getScreenLockTracker());
  setupWindowResizeEvents(mainWindow);
  if (windowStateStore) {
    setupWindowStatePersistence(mainWindow, windowStateStore);
  }
  trackDesktopWindowSession(mainWindow, options, restoredWindowState, placement);
  setupDefaultContextMenu(mainWindow, {
    onOpenLink: (url) => {
      void externalUrlOpener.open(url, { parentWindow: mainWindow }).catch((error) => {
        log.warn("[window] failed to open context menu link", error);
      });
    },
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    externalUrlOpener.handleWillNavigate(
      event,
      url,
      (error) => {
        log.warn("[window] failed to open navigation link", error);
      },
      { parentWindow: mainWindow },
    );
  });
  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) {
      return;
    }
    try {
      const frameProtocol = new URL(event.url).protocol.toLowerCase();
      if (frameProtocol === `${APP_SCHEME}:` || frameProtocol === "file:") {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler((details) =>
    externalUrlOpener.handleWindowOpen(
      details,
      (error) => {
        log.warn("[window] failed to open external link", error);
      },
      { parentWindow: mainWindow },
    ),
  );
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (
      !isPaseoBrowserWebviewAttach({
        src: params.src,
        partition: params.partition,
        isAllowedHostPartition: (partition) =>
          browserProxy.manager.isAllowedHostPartition(partition),
      })
    ) {
      event.preventDefault();
      return;
    }
    if (params.partition) {
      installBrowserWebviewSessionPermissions(session.fromPartition(params.partition));
    }
    webPreferences.nodeIntegration = false;
    // The sandboxed keyboard preload must run in every frame so focused iframes keep
    // the same page-first shortcut boundary. Node integration remains disabled.
    webPreferences.nodeIntegrationInSubFrames = true;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.webviewTag = false;
    webPreferences.allowRunningInsecureContent = false;
    delete webPreferences.preload;
    delete params.preload;
    delete (webPreferences as { preloadURL?: string }).preloadURL;
    delete (params as { preloadURL?: string }).preloadURL;
    webPreferences.preload = getBrowserKeyboardPreloadPath();
  });
  mainWindow.webContents.on("did-attach-webview", (_event, contents) => {
    applyProxiedWebContentsPolicy(contents, browserProxy.manager);
    preparePaseoBrowserWebContents(contents);
    contents.once("destroyed", () => {
      pendingBrowserWindowOpenRequests.delete(contents.id);
    });
    installBrowserWindowOpenHandler({
      contents,
      sourceContents: contents,
      mainWindow,
    });
    contents.on("context-menu", (_contextMenuEvent, params) => {
      showBrowserWebviewContextMenu(mainWindow, contents, params);
    });
    registerBrowserWebviewNavigationGuards(contents);
  });

  if (!app.isPackaged) {
    const { loadReactDevTools } = await import("./features/react-devtools.js");
    await loadReactDevTools();
    const initialUrl = options.initialRoute
      ? new URL(options.initialRoute, `${DEV_SERVER_URL}/`).toString()
      : DEV_SERVER_URL;
    await mainWindow.loadURL(initialUrl);
    return mainWindow;
  }

  await mainWindow.loadURL(`${APP_SCHEME}://app${options.initialRoute ?? "/"}`);
  return mainWindow;
}

function ownedDesktopWindow(win: BrowserWindow): OwnedDesktopWindow<PaseoInternalLinkTarget> {
  return {
    webContentsId: win.webContents.id,
    isDestroyed: () => win.isDestroyed(),
    isVisible: () => win.isVisible(),
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    show: () => win.show(),
    focus: () => win.focus(),
    sendNavigation: (target) => win.webContents.send("paseo:event:open-agent", target),
  };
}

const notificationWindowCreations = new Map<string, Promise<BrowserWindow>>();

async function openNotificationTarget(
  sender: Electron.WebContents,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const target = readNotificationProject(data);
  const candidates = BrowserWindow.getAllWindows()
    .filter((win) => !win.isDestroyed())
    .map((win) => ({
      id: win.webContents.id,
      projectWindow: projectWindowIds.get(win.webContents.id) ?? null,
      win,
    }));
  let win = selectNotificationWindow(candidates, sender.id, target)?.win;
  const serverId = typeof data?.serverId === "string" ? data.serverId.trim() : "";
  const agentId = typeof data?.agentId === "string" ? data.agentId.trim() : "";
  const workspaceId = typeof data?.workspaceId === "string" ? data.workspaceId.trim() : undefined;
  const agentTarget =
    serverId && agentId
      ? { kind: "agent" as const, serverId, agentId, workspaceId, pin: true }
      : null;
  if (!win) {
    const key = "default";
    let pending = notificationWindowCreations.get(key);
    if (!pending) {
      let initialRoute = "/";
      if (agentTarget) initialRoute = buildInternalLinkRoute(agentTarget);
      pending = createWindow({
        initialRoute,
      }).finally(() => notificationWindowCreations.delete(key));
      notificationWindowCreations.set(key, pending);
    }
    win = await pending;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (agentTarget) {
    const deliverable = internalNavigationInbox.deliverOrQueue(win.webContents.id, agentTarget);
    if (deliverable) win.webContents.send("paseo:event:open-agent", deliverable);
  } else if (data) {
    win.webContents.send("paseo:event:notification-click", { data });
  }
}

desktopWindowOwner = createDesktopWindowOwner<PaseoInternalLinkTarget>({
  async create(input) {
    const win = await createWindow({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      sourceWindow:
        input.sourceWindowId === undefined
          ? undefined
          : (BrowserWindow.fromId(input.sourceWindowId) ?? undefined),
      onCreated: input.onCreated,
      onClosed: input.onClosed,
    });
    return ownedDesktopWindow(win);
  },
  windows: () =>
    BrowserWindow.getAllWindows()
      .filter((win) => !projectWindowIds.has(win.webContents.id))
      .map(ownedDesktopWindow),
  focusedWindow: () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win || projectWindowIds.has(win.webContents.id)) return null;
    return ownedDesktopWindow(win);
  },
  async findProjectWindow(target) {
    if (target.kind !== "agent") return null;
    const candidates = BrowserWindow.getAllWindows().filter(
      (win) =>
        !win.isDestroyed() &&
        projectWindowIds.get(win.webContents.id)?.serverId === target.serverId,
    );
    const match = await agentProjectLookup.find(
      candidates.map((win) => ({
        id: win.webContents.id,
        probe: (requestId) =>
          win.webContents.send("paseo:event:find-agent-project", {
            requestId,
            serverId: target.serverId,
            agentId: target.agentId,
          }),
      })),
    );
    const win =
      match &&
      candidates.find(
        (candidate) => !candidate.isDestroyed() && candidate.webContents.id === match.id,
      );
    return win && match
      ? {
          window: ownedDesktopWindow(win),
          target: { ...target, workspaceId: match.workspaceId, pin: true },
        }
      : null;
  },
  navigationRoute: buildInternalLinkRoute,
  deliverNavigation: (webContentsId, target) =>
    internalNavigationInbox.deliverOrQueue(webContentsId, target),
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function receiveInternalDeepLink(input: string): void {
  const target = parseInternalLink(input);
  if (!target) {
    return;
  }

  if (bootstrapIsComplete) {
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route internal link", error));
    return;
  }

  pendingInternalNavigation = target;
  void bootstrapComplete.then(() => {
    if (pendingInternalNavigation !== target) {
      return undefined;
    }
    pendingInternalNavigation = null;
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route queued internal link", error));
    return undefined;
  });
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  receiveInternalDeepLink(url);
});

function setupSingleInstanceLock(): boolean {
  if (DISABLE_SINGLE_INSTANCE_LOCK) {
    log.info("[single-instance] disabled by PASEO_DISABLE_SINGLE_INSTANCE_LOCK");
    return true;
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return false;
  }

  app.on("second-instance", (_event, commandLine) => {
    // Windows may also restore applications during sign-in. A duplicate login
    // launch must not append another ordinary window to the restored session.
    if (commandLine.includes(RESTORE_WINDOWS_ARGUMENT)) return;
    const internalTarget = parseInternalLinkFromArgv(commandLine);
    if (internalTarget) {
      void bootstrapComplete
        .then(() => desktopWindowOwner.openOrFocusNavigation(internalTarget))
        .catch((error) =>
          log.error("[window] failed to route second-instance internal link", error),
        );
      return;
    }

    log.info("[open-project] second-instance commandLine:", commandLine);
    const openProjectPath = parseOpenProjectPathFromArgv({
      argv: commandLine,
      isDefaultApp: false,
    });
    log.info("[open-project] second-instance openProjectPath:", openProjectPath);
    // Relaunching the app (CLI `paseo [path]`, double-click, etc.) opens a new
    // window rather than focusing the existing one. Wait for bootstrap (not just
    // app.whenReady) so the protocol + IPC handlers exist before the window loads.
    void bootstrapComplete
      .then(() => desktopWindowOwner.openAdditional({ pendingProjectPath: openProjectPath }))
      .catch((error) => {
        log.error("[window] failed to create window from second-instance", error);
      });
  });

  return true;
}

async function runCliPassthroughIfRequested(): Promise<boolean> {
  const cliArgs = parsePassthroughCliArgsFromArgv(startupArgv);
  if (!cliArgs) {
    return false;
  }

  try {
    const exitCode = await runPassthroughCli(cliArgs);
    app.exit(exitCode);
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    app.exit(1);
  }

  return true;
}

function hasSuiteUpdatePolicy(): boolean {
  return (
    app.isPackaged &&
    ["bundled-setup.json", "app-update.yml.disabled"].some((file) =>
      existsSync(path.join(process.resourcesPath, file)),
    )
  );
}

async function prepareDesktopSession() {
  if (app.isPackaged) {
    if (
      process.platform === "win32" &&
      !app.getApplicationNameForProtocol("paseo://h") &&
      !app.setAsDefaultProtocolClient("paseo")
    ) {
      log.warn("[window] Windows did not register Paseo agent links");
    }
    virtualDesktop = loadWindowsVirtualDesktop(process.resourcesPath, (error) =>
      log.warn("[window-session] Windows virtual desktop support is unavailable", error),
    );
  }
  const manager = createWindowSessionManager({
    store: createWindowSessionStore(app.getPath("userData")),
    appUrl: app.isPackaged ? `${APP_SCHEME}://app` : DEV_SERVER_URL,
    onError: (error) => log.error("[window-session] Failed to save or restore a window", error),
    getMonitor:
      process.platform === "win32"
        ? (bounds) => {
            const { id, workArea } = screen.getDisplayMatching(bounds);
            return { id, workArea };
          }
        : undefined,
    getVirtualDesktop: virtualDesktop ? readWindowDesktop : undefined,
  });
  const savedSession = await manager.load();
  if (app.isPackaged && process.platform === "win32" && savedSession.restoreAtLogin) {
    app.setLoginItemSettings({
      openAtLogin: true,
      path: process.execPath,
      args: [RESTORE_WINDOWS_ARGUMENT],
    });
  }

  if (app.isPackaged) {
    const home = resolvePaseoHome();
    await runBundledSetup({
      resourcesPath: process.resourcesPath,
      executable: process.execPath,
      home,
      isDaemonRunning: async () => (await readDaemonInstance(home)) !== null,
    });

    if (process.platform === "win32") {
      // Each Suite install has its own versioned folder, so the installed `paseo` command would
      // keep calling the previous install after an update.
      void (async () => {
        try {
          const rewritten = await refreshCliTrampolines({
            binDir: getLocalBinDir(),
            shimPath: getBundledCliShimPath(),
          });
          if (rewritten.length > 0) {
            log.info("[integrations] Pointed the paseo command at this install", { rewritten });
          }
        } catch (error) {
          log.warn("[integrations] Could not update the paseo command", error);
        }
      })();
    }
  }

  return { manager, savedSession };
}

async function bootstrap(): Promise<void> {
  if (!setupSingleInstanceLock()) {
    return;
  }

  await app.whenReady();
  installAppSessionPermissions(session.defaultSession, {
    trustedOrigin: APP_TRUSTED_ORIGIN,
    externalProtocolPolicy,
    resolveParentWindow: (contents) => BrowserWindow.fromWebContents(contents),
  });
  try {
    const profiles = await profileCatalog.list();
    await pruneOrphanedBrowserProfilePartitions(
      app.getPath("userData"),
      new Set(profiles.map((entry) => entry.slug)),
    );
  } catch (error) {
    log.warn("[browser-profile] failed to prune orphaned profile partitions on startup", error);
  }
  if (!hasSuiteUpdatePolicy()) void startAppUpdatePacing();
  const { manager, savedSession } = await prepareDesktopSession();
  windowSessionManager = manager;
  const appDistDir = getAppDistDir();
  protocol.handle(APP_SCHEME, (request) => {
    const { hostname: requestHost, pathname, search, hash } = new URL(request.url);
    if (requestHost.toLowerCase() !== "app") {
      return new Response("Not found", { status: 404 });
    }
    const decodedPath = decodeURIComponent(pathname);

    // Chromium can occasionally request the exported entrypoint directly.
    // Canonicalize it back to the route URL so Expo Router sees `/`, not `/index.html`.
    if (decodedPath.endsWith("/index.html")) {
      const normalizedPath = decodedPath.slice(0, -"/index.html".length) || "/";
      return Response.redirect(`${APP_SCHEME}://app${normalizedPath}${search}${hash}`, 307);
    }

    const filePath = path.join(appDistDir, decodedPath);
    const relativePath = path.relative(appDistDir, filePath);

    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      return new Response("Not found", { status: 404 });
    }

    // SPA fallback: serve index.html for routes without a file extension
    if (!relativePath || !path.extname(relativePath)) {
      return net.fetch(pathToFileURL(path.join(appDistDir, "index.html")).toString());
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });

  await applyAppIcon();
  configureDesktopDownloads(session.defaultSession, app.getPath("desktop"));
  setupApplicationMenu({
    onNewWindow: () => {
      void desktopWindowOwner.openAdditional().catch((error) => {
        log.error("[window] failed to create window from menu", error);
      });
    },
  });
  ensureNotificationCenterRegistration();
  registerDaemonManager({ attachments: desktopAttachments });
  registerWindowManager({ mode: DESKTOP_WINDOW_CHROME_MODE });
  registerDialogHandlers();
  registerNotificationHandlers(openNotificationTarget);
  ipcMain.handle("paseo:opener:openUrl", async (event, value: unknown) => {
    await externalUrlOpener.open(value, {
      parentWindow: BrowserWindow.fromWebContents(event.sender),
    });
  });
  ipcMain.handle("paseo:opener:listAllowedProtocols", () =>
    externalProtocolPolicy.listAllowedProtocols(),
  );
  ipcMain.handle("paseo:opener:resetAllowedProtocols", () =>
    externalProtocolPolicy.resetAllowedProtocols(),
  );
  registerEditorTargetHandlers();
  registerBrowserAutomationIpc();
  browserProxy.registerIpc();

  // In-app "Open in new window": opens a window that lands on the given project
  // via the same open-project flow as a CLI launch (no move, no ownership).
  ipcMain.handle("paseo:window:openNew", async (event, options?: unknown) => {
    const sourceWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    if (options && typeof options === "object" && "tabGroupWindow" in options) {
      const tabGroupWindow = readTabGroupWindow(options.tabGroupWindow);
      if (!tabGroupWindow) throw new Error("Invalid tab group window");
      await createWindow({
        tabGroupWindow,
        projectWindow: projectWindowIds.get(event.sender.id),
        sourceWindow,
      });
      return;
    }
    if (options && typeof options === "object" && "projectWindow" in options) {
      const scope = createProjectWindowScope(options.projectWindow);
      await createWindow({
        initialRoute: projectWindowRoute(scope),
        projectWindow: scope,
        sourceWindow,
      });
      return;
    }
    const pendingPath =
      options && typeof options === "object" && "pendingOpenProjectPath" in options
        ? (options as { pendingOpenProjectPath?: unknown }).pendingOpenProjectPath
        : null;
    await desktopWindowOwner.openAdditional({
      pendingProjectPath: typeof pendingPath === "string" ? pendingPath : null,
      sourceWindowId: sourceWindow?.id,
    });
  });

  await waitForSavedWindowMonitors(savedSession.windows);
  await windowSessionManager.restore(async (entry) => {
    await createWindow({
      initialRoute: entry.route,
      projectWindow: entry.projectWindow ?? undefined,
      tabGroupWindow: entry.tabGroupWindow,
      savedWindow: entry,
    });
  });
  const initialInternalNavigation = pendingInternalNavigation;
  pendingInternalNavigation = null;
  if (
    (!windowSessionManager.hasOpenWindows() && !initialInternalNavigation) ||
    pendingOpenProjectPath
  ) {
    await desktopWindowOwner.openPrimary({
      pendingProjectPath: pendingOpenProjectPath,
    });
  }
  if (initialInternalNavigation)
    await desktopWindowOwner.openOrFocusNavigation(initialInternalNavigation);
  pendingOpenProjectPath = null;

  // Protocol + IPC handlers and the first window now exist: release any
  // second-instance launches that arrived during cold start.
  bootstrapIsComplete = true;
  resolveBootstrapComplete();

  if (pendingInternalNavigation) {
    const target = pendingInternalNavigation;
    pendingInternalNavigation = null;
    await desktopWindowOwner.openOrFocusNavigation(target);
  }

  app.on("activate", () => {
    if (windowSessionManager?.hasOpenWindows()) return;
    void desktopWindowOwner.restoreWhenActivated().catch((error) => {
      console.error("Failed to restore a desktop window after activation", error);
    });
  });
}

void runDesktopStartup({
  hasPendingGuiLaunchRequest: Boolean(
    pendingOpenProjectPath ||
    pendingInternalNavigation ||
    process.argv.includes(RESTORE_WINDOWS_ARGUMENT),
  ),
  runCliPassthroughIfRequested,
  inheritLoginShellEnv,
  bootstrapGui: bootstrap,
}).catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});

function showDaemonShutdownDialog(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("paseo:event:quitting", {});
  }
}

const quitLifecycle = createQuitLifecycle({
  app,
  closeTransportSessions: () => {
    closeAllTransportSessions();
    void browserProxy.dispose().catch((error) => {
      log.warn("[browser-proxy] failed to dispose browser proxies on quit", error);
    });
  },
  stopDesktopManagedDaemonIfNeeded: () =>
    stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: getDesktopSettingsStore(),
      isDesktopManagedDaemonRunning: isDesktopManagedDaemonRunningSync,
      stopDaemon: () => stopDesktopDaemonViaCli("quit"),
      showShutdownFeedback: showDaemonShutdownDialog,
    }),
  installAppUpdateOnQuit: async (signal) => {
    if (hasSuiteUpdatePolicy()) return false;
    let releaseChannel: "stable" | "beta" = "stable";
    try {
      releaseChannel = (await getDesktopSettingsStore().get()).releaseChannel;
    } catch (error) {
      log.warn(
        "[auto-updater] Failed to read desktop settings on quit, defaulting to stable:",
        error,
      );
    }
    return installAppUpdateOnQuit({
      currentVersion: app.getVersion(),
      releaseChannel,
      signal,
    });
  },
  createUpdateDeadlineSignal: () => AbortSignal.timeout(UPDATE_QUIT_DEADLINE_MS),
  onStopError: (error) => {
    log.error("[desktop daemon] failed to stop managed daemon on quit", error);
  },
  onUpdateError: (error) => {
    log.error("[auto-updater] failed to validate downloaded update on quit", error);
  },
});

// electron-updater forwards this event through Electron's built-in autoUpdater.
electronAutoUpdater.on("before-quit-for-update", () => {
  log.info("[auto-updater] before-quit-for-update", { currentVersion: app.getVersion() });
  quitLifecycle.handleBeforeQuitForUpdate();
});
app.on("before-quit", () => windowSessionManager?.beginQuit());
app.on("before-quit", quitLifecycle.handleBeforeQuit);
registerExternalQuitSignals({ signals: process, quit: () => app.quit() });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
