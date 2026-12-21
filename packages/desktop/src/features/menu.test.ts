import { describe, expect, it, vi } from "vitest";
import { reloadActiveBrowserOrWindow, setupApplicationMenu } from "./menu.js";

const electron = vi.hoisted(() => ({
  clipboard: { has: vi.fn() },
  app: { getLocale: () => "en", name: "Paseo", on: vi.fn() },
  Menu: {
    buildFromTemplate: vi.fn((template: Electron.MenuItemConstructorOptions[]) => ({
      template,
      popup: vi.fn(),
    })),
    setApplicationMenu: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), {
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  }),
  ipcMain: { handle: vi.fn() },
}));

vi.mock("electron", () => electron);

function windowMenuForPlatform(platform: NodeJS.Platform): Electron.MenuItemConstructorOptions[] {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  if (!original) throw new Error("Process platform descriptor is unavailable");
  try {
    Object.defineProperty(process, "platform", { value: platform });
    setupApplicationMenu({ onNewWindow: vi.fn() });
  } finally {
    Object.defineProperty(process, "platform", original);
  }
  const template = electron.Menu.buildFromTemplate.mock.calls.at(-1)?.[0];
  const submenu = template?.find((item) => item.label === "Window")?.submenu;
  if (!Array.isArray(submenu)) throw new Error("Window menu is unavailable");
  return submenu;
}

describe("application window menu", () => {
  it.each(["win32", "linux"] as const)("reserves Alt+F4 for window close on %s", (platform) => {
    expect(windowMenuForPlatform(platform)).toEqual([
      { role: "minimize" },
      { role: "zoom" },
      { role: "close", accelerator: "Alt+F4" },
    ]);
  });

  it("preserves the macOS window menu", () => {
    expect(windowMenuForPlatform("darwin")).toEqual([
      { role: "minimize" },
      { role: "zoom" },
      { type: "separator" },
      { role: "front" },
    ]);
  });
});

class FakeWebContents {
  public readonly reloads: string[] = [];

  public constructor(public readonly id: number) {}

  public isLoadingMainFrame(): boolean {
    return false;
  }

  public stop(): void {
    this.reloads.push("stop");
  }

  public reload(): void {
    this.reloads.push("reload");
  }

  public reloadIgnoringCache(): void {
    this.reloads.push("force-reload");
  }
}

class BrowserReloads {
  public readonly firstWindow = { webContents: new FakeWebContents(101) };
  public readonly secondWindow = { webContents: new FakeWebContents(202) };
  public readonly firstBrowser = new FakeWebContents(11);
  public readonly secondBrowser = new FakeWebContents(22);
  public readonly resolvedHostWindowIds: number[] = [];

  public activeBrowserForHostWindow(hostWebContentsId: number): FakeWebContents | null {
    this.resolvedHostWindowIds.push(hostWebContentsId);
    return hostWebContentsId === 101 ? this.firstBrowser : this.secondBrowser;
  }
}

describe("reloadActiveBrowserOrWindow", () => {
  it("reloads only the active browser belonging to the supplied window", () => {
    const browserReloads = new BrowserReloads();

    reloadActiveBrowserOrWindow({
      win: browserReloads.firstWindow,
      getActiveBrowserContentsForHostWindow:
        browserReloads.activeBrowserForHostWindow.bind(browserReloads),
    });

    expect(browserReloads.resolvedHostWindowIds).toEqual([101]);
    expect(browserReloads.firstBrowser.reloads).toEqual(["reload"]);
    expect(browserReloads.secondBrowser.reloads).toEqual([]);
    expect(browserReloads.firstWindow.webContents.reloads).toEqual([]);
  });

  it("force reloads only the active browser belonging to the supplied window", () => {
    const browserReloads = new BrowserReloads();

    reloadActiveBrowserOrWindow({
      win: browserReloads.secondWindow,
      getActiveBrowserContentsForHostWindow:
        browserReloads.activeBrowserForHostWindow.bind(browserReloads),
      ignoreCache: true,
    });

    expect(browserReloads.resolvedHostWindowIds).toEqual([202]);
    expect(browserReloads.firstBrowser.reloads).toEqual([]);
    expect(browserReloads.secondBrowser.reloads).toEqual(["force-reload"]);
    expect(browserReloads.secondWindow.webContents.reloads).toEqual([]);
  });
});

it("only offers available terminal clipboard actions", async () => {
  setupApplicationMenu({ onNewWindow: vi.fn() });
  const show = electron.ipcMain.handle.mock.calls.find(
    ([name]) => name === "paseo:menu:showContextMenu",
  )?.[1];
  const roles = () =>
    electron.Menu.buildFromTemplate.mock.calls.at(-1)?.[0].map((item) => item.role);
  electron.clipboard.has.mockResolvedValue(false);
  await show({ sender: {} }, { kind: "terminal", hasSelection: false });
  expect(roles()).toEqual(["selectAll"]);
  electron.clipboard.has.mockResolvedValue(true);
  await show({ sender: {} }, { kind: "terminal", hasSelection: true });
  expect(roles()).toEqual(["copy", "paste", "selectAll"]);
});

it("updates the application and terminal menus without replacing native roles or shortcuts", async () => {
  setupApplicationMenu({ onNewWindow: vi.fn() });
  const handler = (name: string) =>
    electron.ipcMain.handle.mock.calls.find(([key]) => key === name)?.[1];
  const setLanguage = handler("paseo:menu:set-language");
  const template = () => electron.Menu.buildFromTemplate.mock.calls.at(-1)?.[0] ?? [];
  const sender = { getURL: () => "paseo://app/" };
  try {
    await setLanguage({ sender }, "ko");
    const file = template().find((item) => item.label === "파일");
    expect(file?.submenu).toContainEqual(
      expect.objectContaining({ label: "새 창", accelerator: "CmdOrCtrl+Shift+N" }),
    );
    electron.clipboard.has.mockResolvedValue(true);
    await handler("paseo:menu:showContextMenu")(
      { sender },
      { kind: "terminal", hasSelection: true },
    );
    expect(template()).toEqual([
      { role: "copy", label: "복사" },
      { role: "paste", label: "붙여넣기" },
      { role: "selectAll", label: "모두 선택" },
    ]);
  } finally {
    await setLanguage({ sender }, "en");
  }
  expect(template().some((item) => item.label === "File")).toBe(true);
});
