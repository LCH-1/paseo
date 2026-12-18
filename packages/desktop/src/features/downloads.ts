import path from "node:path";
import { constants, createWriteStream, existsSync } from "node:fs";
import { copyFile, link, mkdtemp, rm, stat } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Session } from "electron";
import { parseTransportTarget } from "../daemon/local-transport.js";
import { createSshProxy } from "../daemon/ssh-proxy.js";

const pending = new Set<string>();
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

function reservationKey(destination: string): string {
  return process.platform === "win32" ? destination.toLowerCase() : destination;
}

function downloadFileName(name: string): string {
  const base = path.posix.basename(name.replace(/\\/g, "/"));
  return base && base !== "." && base !== ".." ? base : "download";
}

function reserveDestination(desktop: string, fileName: string): string {
  const extension = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - extension.length);
  let destination = path.join(desktop, fileName);
  for (
    let suffix = 1;
    existsSync(destination) || pending.has(reservationKey(destination));
    suffix++
  ) {
    destination = path.join(desktop, `${stem} (${suffix})${extension}`);
  }
  pending.add(reservationKey(destination));
  return destination;
}

export function configureDesktopDownloads(session: Session, desktop: string): void {
  session.setDownloadPath(desktop);
  session.on("will-download", (_event, item) => {
    const destination = reserveDestination(desktop, downloadFileName(item.getFilename()));
    item.once("done", () => pending.delete(reservationKey(destination)));
    item.setSavePath(destination);
  });
}

function getDownloadResponse(url: URL): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, timeout: DOWNLOAD_IDLE_TIMEOUT_MS }, resolve);
    request.once("error", reject);
    request.once("timeout", () => request.destroy(new Error("SSH download timed out.")));
  });
}

function safeSshDownloadName(name: string): string {
  const fileName = downloadFileName(name)
    // oxlint-disable-next-line no-control-regex -- filename control characters are invalid on Windows
    .replace(/[<>:"|?*\u0000-\u001f]/gu, "_")
    .replace(/[. ]+$/u, "");
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(fileName)
    ? `_${fileName}`
    : fileName || "download";
}

async function publishDownload(staged: string, desktop: string, fileName: string): Promise<void> {
  while (true) {
    const destination = reserveDestination(desktop, fileName);
    try {
      try {
        await link(staged, destination);
      } catch (error) {
        if (
          !["ENOSYS", "ENOTSUP", "EXDEV", "EPERM"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        ) {
          throw error;
        }
        await copyFile(staged, destination, constants.COPYFILE_EXCL);
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      pending.delete(reservationKey(destination));
    }
  }
}

export async function downloadSshFile(
  desktop: string,
  input: Record<string, unknown> | undefined,
  openProxy = createSshProxy,
): Promise<void> {
  const target = parseTransportTarget(input?.target);
  const token = input?.token;
  const name = input?.fileName;
  if (
    target.transportType !== "ssh" ||
    typeof token !== "string" ||
    !token ||
    token.length > 128 ||
    typeof name !== "string"
  ) {
    throw new Error("Invalid SSH download request.");
  }

  const proxy = await openProxy(target);
  let stagingDirectory: string | undefined;
  let response: IncomingMessage | undefined;
  try {
    const url = new URL("/api/files/download", proxy.url);
    url.protocol = "http:";
    url.searchParams.set("token", token);
    response = await getDownloadResponse(url);
    if (response.statusCode !== 200) {
      throw new Error(`SSH download failed (HTTP ${response.statusCode}).`);
    }
    const length = response.headers["content-length"];
    const size = length === undefined ? null : Number(length);
    if (size === null || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("SSH download did not report a valid file size.");
    }
    stagingDirectory = await mkdtemp(path.join(desktop, ".paseo-download-"));
    const staged = path.join(stagingDirectory, "file.part");
    await pipeline(response, createWriteStream(staged, { flags: "wx" }));
    if ((await stat(staged)).size !== size) throw new Error("SSH download was incomplete.");
    await publishDownload(staged, desktop, safeSshDownloadName(name));
  } catch (error) {
    const sshFailure = proxy.failureDetail();
    if (sshFailure) throw new Error(sshFailure, { cause: error });
    throw error;
  } finally {
    response?.destroy();
    proxy.close();
    if (stagingDirectory) {
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  }
}
