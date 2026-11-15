import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_DESKTOP_SETTINGS } from "../settings/desktop-settings";
import { createDaemonCommandHandlers, startBuiltInDaemonEarly } from "./daemon-manager";

const mocks = vi.hoisted(() => ({
  paseoHome: "",
  settings: {
    releaseChannel: "stable",
    daemon: {
      manageBuiltInDaemon: true,
      keepRunningAfterQuit: true,
    },
  },
  runExternalCliJsonCommand: vi.fn(),
  runExternalCliTextCommand: vi.fn(),
  createNodeEntrypointInvocation: vi.fn(() => ({
    command: "node",
    args: [],
    env: {},
  })),
  spawnProcess: vi.fn(),
  startDaemonInstance: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
  appLogPath: "",
  getElectronLogFile: vi.fn(),
  screenLock: {
    refresh: vi.fn(() => true),
    isLocked: vi.fn(() => false),
  },
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mocks.paseoHome),
    getVersion: vi.fn(() => "1.2.3"),
    isPackaged: true,
  },
  ipcMain: { handle: vi.fn() },
  powerMonitor: { getSystemIdleTime: vi.fn(() => 0) },
}));

vi.mock("electron-log/main", () => ({
  default: {
    info: mocks.logInfo,
    error: mocks.logError,
    transports: {
      file: {
        getFile: mocks.getElectronLogFile,
      },
    },
  },
}));

vi.mock("@getpaseo/server/daemon-control", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePaseoHome: () => mocks.paseoHome,
  spawnProcess: mocks.spawnProcess,
  startDaemonInstance: mocks.startDaemonInstance,
}));

vi.mock("../settings/desktop-settings-electron.js", () => ({
  getDesktopSettingsStore: () => ({
    get: async () => mocks.settings,
    patch: vi.fn(),
    migrateLegacyRendererSettings: vi.fn(),
  }),
}));

vi.mock("./runtime-paths.js", () => ({
  createNodeEntrypointInvocation: mocks.createNodeEntrypointInvocation,
  resolveDaemonRunnerEntrypoint: vi.fn(() => ({
    entryPath: path.join(mocks.paseoHome, "daemon.js"),
    execArgv: [],
  })),
}));

vi.mock("../window/screen-lock/index.js", () => ({
  getScreenLockTracker: () => mocks.screenLock,
}));

vi.mock("./cli/external.js", () => ({
  runExternalCliJsonCommand: mocks.runExternalCliJsonCommand,
  runExternalCliTextCommand: mocks.runExternalCliTextCommand,
}));

describe("daemon-manager commands", () => {
  let fixtureRoot: string;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "paseo daemon manager "));
    mocks.paseoHome = path.join(fixtureRoot, "home");
    mocks.appLogPath = path.join(fixtureRoot, "main.log");
    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    mocks.runExternalCliJsonCommand.mockReset();
    mocks.runExternalCliTextCommand.mockReset();
    mocks.createNodeEntrypointInvocation.mockReset();
    mocks.createNodeEntrypointInvocation.mockReturnValue({ command: "node", args: [], env: {} });
    mocks.spawnProcess.mockReset();
    mocks.startDaemonInstance.mockReset();
    mocks.startDaemonInstance.mockResolvedValue({ instance: {}, spawned: true });
    mocks.logInfo.mockReset();
    mocks.logError.mockReset();
    mocks.getElectronLogFile.mockReset();
    mocks.getElectronLogFile.mockReturnValue({ path: mocks.appLogPath });
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("returns the Electron main-process log tail from electron-log", () => {
    writeFileSync(
      mocks.appLogPath,
      Array.from({ length: 105 }, (_value, index) => `main log line ${index + 1}`).join("\n"),
    );
    const handlers = createDaemonCommandHandlers();

    expect(handlers.desktop_app_logs()).toEqual({
      logPath: mocks.appLogPath,
      contents: Array.from({ length: 100 }, (_value, index) => `main log line ${index + 6}`).join(
        "\n",
      ),
    });
  });

  it("answers a renderer's screen-lock question from the OS, not the last state it heard", () => {
    // The renderer asks when it regains focus after a missed unlock-screen; the tracker's cached
    // state is what missed it.
    mocks.screenLock.refresh.mockClear().mockReturnValueOnce(false);
    mocks.screenLock.isLocked.mockClear().mockReturnValue(true);

    expect(createDaemonCommandHandlers().desktop_get_screen_locked()).toBe(false);
    expect(mocks.screenLock.refresh).toHaveBeenCalledTimes(1);
  });

  it("exposes updater diagnostics through the desktop command boundary", () => {
    const diagnostics = createDaemonCommandHandlers().desktop_update_diagnostics();

    expect(diagnostics).toMatchObject({
      platform: process.platform,
      currentVersion: "1.2.3",
    });
  });

  it("reports a stopped daemon without launching the CLI when no local daemon runs", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "server-id"), "srv_existing\n");
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      home: mocks.paseoHome,
      pid: null,
      startedAt: null,
      listen: null,
      hostname: null,
      localDaemon: "stopped",
      desktopManaged: false,
      connectedDaemon: "not_probed",
    });

    const status = await createDaemonCommandHandlers().desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "stopped", pid: null });
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
  });

  it("reports an errored daemon when the local daemon state cannot be read", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), "garbage");

    const status = await createDaemonCommandHandlers().desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "errored", pid: null });
    expect(status.error).toBeTruthy();
  });

  it("returns a local credential only for its live managed daemon listen", async () => {
    mkdirSync(mocks.paseoHome);
    const token = "a".repeat(43);
    writeFileSync(path.join(mocks.paseoHome, "local-credential"), `${token}\n`, { mode: 0o600 });
    const lock = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "127.0.0.1:6799",
      desktopManaged: true,
    };
    const lockPath = path.join(mocks.paseoHome, "paseo.pid");
    writeFileSync(lockPath, JSON.stringify(lock));
    const handler = createDaemonCommandHandlers().desktop_local_credential;
    expect(await handler({ listen: "localhost:6799" })).toBe(token);
    expect(await handler({ listen: "remote:6799" })).toBeNull();
    writeFileSync(lockPath, JSON.stringify({ ...lock, desktopManaged: false }));
    expect(await handler({ listen: "localhost:6799" })).toBeNull();
  });

  it("starts the built-in daemon at launch only when the desktop manages it", async () => {
    mocks.settings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      daemon: { ...DEFAULT_DESKTOP_SETTINGS.daemon, manageBuiltInDaemon: false },
    };
    await expect(startBuiltInDaemonEarly()).resolves.toBeUndefined();
    expect(mocks.startDaemonInstance).not.toHaveBeenCalled();
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    // Left alone, not tried and refused: nothing failed.
    expect(mocks.logInfo).not.toHaveBeenCalledWith(
      "[desktop daemon]",
      "early start failed",
      expect.anything(),
    );

    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    await startBuiltInDaemonEarly();
    expect(mocks.startDaemonInstance).toHaveBeenCalledTimes(1);
    expect(mocks.startDaemonInstance).toHaveBeenCalledWith(
      expect.objectContaining({ home: mocks.paseoHome, mode: "managed", desktopManaged: true }),
    );
  });

  it("joins a start already under way instead of launching a second daemon", async () => {
    let finishLaunch!: () => void;
    mocks.startDaemonInstance.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLaunch = () => resolve({ instance: {}, spawned: true });
        }),
    );
    const handlers = createDaemonCommandHandlers();
    const early = startBuiltInDaemonEarly();
    await vi.waitFor(() => expect(mocks.startDaemonInstance).toHaveBeenCalledTimes(1));
    // The renderer loads and asks while main's launch is still booting the daemon.
    const fromRenderer = handlers.start_desktop_daemon();
    const retry = handlers.start_desktop_daemon();
    finishLaunch();
    await Promise.all([early, fromRenderer, retry]);
    expect(mocks.startDaemonInstance).toHaveBeenCalledTimes(1);

    // Once settled, a later request starts afresh.
    await handlers.start_desktop_daemon();
    expect(mocks.startDaemonInstance).toHaveBeenCalledTimes(2);
  });

  it("an early start that fails is logged and leaves the error to the renderer's request", async () => {
    mocks.startDaemonInstance.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(startBuiltInDaemonEarly()).resolves.toBeUndefined();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      "[desktop daemon]",
      "early start failed",
      expect.objectContaining({ error: "spawn failed" }),
    );
    mocks.startDaemonInstance.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(createDaemonCommandHandlers().start_desktop_daemon()).rejects.toThrow(
      "spawn failed",
    );
  });
});
