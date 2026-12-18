import { afterEach, describe, expect, it, vi } from "vitest";
import { startDesktopDaemon } from "./desktop-daemon";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/desktop/electron/invoke", () => ({ invokeDesktopCommand: invoke }));
vi.mock("@/desktop/host", () => ({}));
vi.mock("@/utils/confirm-dialog", () => ({}));
vi.mock("@/i18n/i18next", () => ({}));

describe("Suite desktop daemon startup", () => {
  afterEach(() => {
    invoke.mockReset();
    vi.unstubAllGlobals();
  });
  it.each(["running", "starting", "errored"])(
    "does not send start to a %s daemon",
    async (status) => {
      const current = { status, desktopManaged: true, version: "0.21.6", pid: 55 };
      invoke.mockResolvedValue(current);
      expect(await startDesktopDaemon()).toMatchObject(current);
      expect(invoke.mock.calls).toEqual([["desktop_daemon_status"]]);
    },
  );
  it.each(["unknown", "stopping", undefined])(
    "does not start on ambiguous status %s",
    async (status) => {
      invoke.mockResolvedValue({ status });
      await expect(startDesktopDaemon()).rejects.toThrow("confirm");
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );
  it("never starts after an IPC failure", async () => {
    invoke.mockRejectedValue(new Error("offline"));
    await expect(startDesktopDaemon()).rejects.toThrow("offline");
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("checks again under the lock so five restored windows launch just once", async () => {
    let queue: Promise<unknown> = Promise.resolve();
    const request = vi.fn((name: string, run: () => Promise<unknown>) => {
      expect(name).toBe("paseo-local-daemon-start");
      queue = queue.then(run);
      return queue;
    });
    vi.stubGlobal("navigator", { locks: { request } });
    let status = "stopped";
    invoke.mockImplementation(async (command: string) => {
      if (command === "start_desktop_daemon") status = "running";
      return { status };
    });
    const result = await Promise.all(Array.from({ length: 5 }, () => startDesktopDaemon()));
    expect(result.every((item) => item.status === "running")).toBe(true);
    expect(request).toHaveBeenCalledTimes(5);
    expect(
      invoke.mock.calls.filter(([command]) => command === "start_desktop_daemon"),
    ).toHaveLength(1);
  });
});
