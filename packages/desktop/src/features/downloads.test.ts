import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Session } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureDesktopDownloads, downloadSshFile } from "./downloads.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function withDownloadServer(
  handler: RequestListener,
  verify: (url: string) => Promise<void>,
) {
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    await verify(`ws://127.0.0.1:${address.port}/ws`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function testProxy(url: string, close: () => void) {
  return async () => ({ url, close, failureDetail: () => null });
}

function* repeatedBlocks(block: Buffer, size: number) {
  for (let sent = 0; sent < size; sent += block.length) yield block;
}

const interruptedDownload: RequestListener = (_request, response) => {
  response.writeHead(200, { "Content-Length": 4096 });
  response.write(Buffer.alloc(16), () => response.destroy());
};

describe("desktop SSH downloads", () => {
  const input = {
    target: { transportType: "ssh", host: "build-box" },
    token: "test-token",
    fileName: "배포 자료.zip",
  };

  it("streams a file larger than 64 MiB to the desktop without replacing an existing file", async () => {
    const { desktop } = setup();
    writeFileSync(path.join(desktop, input.fileName), "existing");
    const size = 80 * 1024 * 1024;
    const block = Buffer.alloc(64 * 1024, 0xab);
    const close = vi.fn();
    await withDownloadServer(
      (request, response) => {
        expect(request.url).toBe("/api/files/download?token=test-token");
        response.writeHead(200, { "Content-Length": size });
        Readable.from(repeatedBlocks(block, size)).pipe(response);
      },
      async (url) => {
        await downloadSshFile(desktop, input, testProxy(url, close));
      },
    );
    expect(statSync(path.join(desktop, "배포 자료 (1).zip")).size).toBe(size);
    expect(statSync(path.join(desktop, input.fileName)).size).toBe(8);
    expect(readdirSync(desktop).sort()).toEqual(["배포 자료 (1).zip", input.fileName]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("removes the partial file when the connection closes mid-transfer", async () => {
    const { desktop } = setup();
    const close = vi.fn();
    await withDownloadServer(interruptedDownload, async (url) => {
      await expect(downloadSshFile(desktop, input, testProxy(url, close))).rejects.toThrow();
    });
    expect(readdirSync(desktop)).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });
});

function setup() {
  const desktop = mkdtempSync(path.join(tmpdir(), "paseo-desktop-download-"));
  directories.push(desktop);
  const session = Object.assign(new EventEmitter(), { setDownloadPath: vi.fn() });
  configureDesktopDownloads(session as unknown as Session, desktop);
  const download = (name: string) => {
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => name,
      setSavePath: vi.fn(),
    });
    session.emit("will-download", {}, item);
    return item;
  };
  return { desktop, session, download };
}

describe("configureDesktopDownloads", () => {
  it("saves to the supplied current-user desktop without a save dialog", () => {
    const { desktop, session, download } = setup();
    expect(session.setDownloadPath).toHaveBeenCalledWith(desktop);
    expect(download("배포 자료.zip").setSavePath).toHaveBeenCalledWith(
      path.join(desktop, "배포 자료.zip"),
    );
  });

  it("preserves existing files and reserves names for simultaneous downloads", () => {
    const { desktop, download } = setup();
    writeFileSync(path.join(desktop, "report.zip"), "existing");
    const first = download("report.zip");
    expect(first.setSavePath).toHaveBeenCalledWith(path.join(desktop, "report (1).zip"));
    expect(download("report.zip").setSavePath).toHaveBeenCalledWith(
      path.join(desktop, "report (2).zip"),
    );
    first.emit("done", {}, "cancelled");
    expect(download("report.zip").setSavePath).toHaveBeenCalledWith(
      path.join(desktop, "report (1).zip"),
    );
  });

  it.each(["../../report.zip", "..\\..\\report.zip"])("keeps %s inside the desktop", (name) => {
    const { desktop, download } = setup();
    expect(download(name).setSavePath).toHaveBeenCalledWith(path.join(desktop, "report.zip"));
  });
});
