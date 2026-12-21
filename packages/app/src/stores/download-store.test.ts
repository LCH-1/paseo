import { unzipSync, strToU8 } from "fflate";
import { archiveFolder } from "./folder-archive";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import {
  MAX_SESSION_DOWNLOAD_BYTES,
  useDownloadStore,
  type Download,
  type DownloadedBytes,
} from "@/stores/download-store";
import type {
  DirectTcpHostConnection,
  HostProfile,
  RelayHostConnection,
  RemoteSshHostConnection,
} from "@/types/host-connection";

const FILE_BYTES = new TextEncoder().encode("relay download payload");
const FILE_PATH = "reports/données été.bin";
const FILE_NAME = "données été.bin";
const MIME_TYPE = "application/octet-stream";

const relayConnection: RelayHostConnection = {
  id: "relay:relay.paseo.sh:443",
  type: "relay",
  relayEndpoint: "relay.paseo.sh:443",
  daemonPublicKeyB64: "cHVibGljLWtleQ==",
};

// The #3753 shape: the relay hostname stored as a directTcp entry that nothing can reach.
const staleTcpConnection: DirectTcpHostConnection = {
  id: "direct:relay.paseo.sh:443",
  type: "directTcp",
  endpoint: "relay.paseo.sh:443",
};

const localTcpConnection: DirectTcpHostConnection = {
  id: "direct:localhost:6767",
  type: "directTcp",
  endpoint: "localhost:6767",
};

const sshConnection: RemoteSshHostConnection = {
  id: "ssh:build-box",
  type: "remoteSsh",
  host: "build-box",
  sshPort: 2222,
  daemonPort: 6768,
};

function profileWith(connections: HostProfile["connections"]): HostProfile {
  return {
    serverId: "srv_remote",
    label: "Remote",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections,
    preferredConnectionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function createTokenRequest(size: number | null = FILE_BYTES.byteLength) {
  const requested: string[] = [];
  return {
    requested,
    request: async (path: string) => {
      requested.push(path);
      return { token: "tok", fileName: FILE_NAME, mimeType: MIME_TYPE, size, error: null };
    },
  };
}

function createFileReader(read: () => Promise<{ bytes: Uint8Array; size: number }>) {
  const requested: string[] = [];
  return {
    requested,
    read: async (path: string) => {
      requested.push(path);
      return read();
    },
  };
}

function createFileSaver() {
  const savedFiles: DownloadedBytes[] = [];
  return {
    savedFiles,
    save: async (file: DownloadedBytes) => {
      savedFiles.push(file);
      return null;
    },
  };
}

interface StartInput {
  profile: HostProfile;
  activeConnectionId: string | null;
  token?: ReturnType<typeof createTokenRequest>;
  reader?: ReturnType<typeof createFileReader>;
  saver?: ReturnType<typeof createFileSaver>;
  fetchFile?: typeof fetch;
}

async function startDownload(input: StartInput): Promise<Download | undefined> {
  const token = input.token ?? createTokenRequest();
  const reader =
    input.reader ??
    createFileReader(async () => ({ bytes: FILE_BYTES, size: FILE_BYTES.byteLength }));
  const saver = input.saver ?? createFileSaver();
  await useDownloadStore.getState().startDownload({
    serverId: "srv_remote",
    scopeId: "workspace-1",
    fileName: FILE_NAME,
    path: FILE_PATH,
    daemonProfile: input.profile,
    activeConnectionId: input.activeConnectionId,
    requestFileDownloadToken: token.request,
    readFile: reader.read,
    saveFile: saver.save,
    fetchFile: input.fetchFile ?? (async () => new Response(FILE_BYTES)),
  });
  const { activeDownloadId, downloads } = useDownloadStore.getState();
  return activeDownloadId ? downloads.get(activeDownloadId) : undefined;
}

describe("download store transport selection", () => {
  beforeEach(() => {
    useDownloadStore.setState({ downloads: new Map(), activeDownloadId: null });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("hands a large file to the active desktop SSH connection", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { paseoDesktop: { invoke } });
    const reader = createFileReader(async () => {
      throw new Error("Unexpected memory transfer");
    });
    const download = await startDownload({
      profile: profileWith([relayConnection, sshConnection]),
      activeConnectionId: sshConnection.id,
      token: createTokenRequest(80 * 1024 * 1024),
      reader,
    });
    expect(invoke).toHaveBeenCalledWith("download_ssh_file", {
      target: { transportType: "ssh", host: "build-box", sshPort: 2222, daemonPort: 6768 },
      token: "tok",
      fileName: FILE_NAME,
    });
    expect(reader.requested).toEqual([]);
    expect(download?.status).toBe("complete");
  });

  it("falls back to the session for small files on an older desktop host", async () => {
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error("Unknown desktop command: download_ssh_file"));
    vi.stubGlobal("window", { paseoDesktop: { invoke } });
    const saver = createFileSaver();
    const download = await startDownload({
      profile: profileWith([sshConnection]),
      activeConnectionId: sshConnection.id,
      saver,
    });
    expect(saver.savedFiles[0]?.bytes).toEqual(FILE_BYTES);
    expect(download?.status).toBe("complete");
  });

  it("downloads over the session when the active connection is the relay", async () => {
    const token = createTokenRequest();
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      token,
      reader,
      saver,
    });

    expect(download).toMatchObject({ fileName: FILE_NAME, status: "complete" });
    expect(token.requested).toEqual([FILE_PATH]);
    expect(reader.requested).toEqual([FILE_PATH]);
    expect(saver.savedFiles).toEqual([
      { bytes: FILE_BYTES, fileName: FILE_NAME, mimeType: MIME_TYPE },
    ]);
  });

  it("bounds the session read even when the token reports a smaller file", async () => {
    const readRequests: Array<{ path: string; maxBytes: number }> = [];
    const saver = createFileSaver();
    await useDownloadStore.getState().startDownload({
      serverId: "srv_remote",
      scopeId: "workspace-1",
      fileName: FILE_NAME,
      path: FILE_PATH,
      daemonProfile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      requestFileDownloadToken: createTokenRequest(1).request,
      readFile: async (path: string, maxBytes: number) => {
        readRequests.push({ path, maxBytes });
        return { bytes: FILE_BYTES, size: FILE_BYTES.byteLength };
      },
      saveFile: saver.save,
    });
    expect(readRequests).toEqual([{ path: FILE_PATH, maxBytes: MAX_SESSION_DOWNLOAD_BYTES }]);
    expect(saver.savedFiles).toEqual([
      { bytes: FILE_BYTES, fileName: FILE_NAME, mimeType: MIME_TYPE },
    ]);
  });

  it("ignores a directTcp entry that is not the active connection", async () => {
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([staleTcpConnection, relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "complete" });
    expect(reader.requested).toEqual([FILE_PATH]);
    expect(saver.savedFiles).toHaveLength(1);
  });

  it("keeps the HTTP token download when the active connection is directTcp", async () => {
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([localTcpConnection, relayConnection]),
      activeConnectionId: localTcpConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "complete" });
    expect(reader.requested).toEqual([]);
    expect(saver.savedFiles).toEqual([]);
  });

  it("fails with the HTTP status when a proxy in front of the host rejects the download", async () => {
    const requests: Array<RequestInit | undefined> = [];
    const download = await startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
      fetchFile: async (_url, init) => {
        requests.push(init);
        return new Response("<h1>401 Authorization Required</h1>", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Paseo"' },
        });
      },
    });

    expect(download).toMatchObject({
      status: "error",
      message: i18n.t("downloads.httpFailed", { status: 401 }),
    });
    expect(requests).toEqual([{ credentials: "include", redirect: "error" }]);
  });

  it("fails with a readable message when the download request cannot reach the host", async () => {
    const download = await startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
      fetchFile: async () => {
        throw new TypeError("Failed to fetch");
      },
    });

    expect(download).toMatchObject({ status: "error", message: i18n.t("downloads.failed") });
  });

  it("fails with a readable message when the connection drops while the file is downloading", async () => {
    const saver = createFileSaver();
    const download = await startDownload({
      profile: profileWith([localTcpConnection]),
      activeConnectionId: localTcpConnection.id,
      fetchFile: async () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.error(new TypeError("network error")),
          }),
        ),
      saver,
    });

    expect(download).toMatchObject({ status: "error", message: i18n.t("downloads.failed") });
    expect(saver.savedFiles).toEqual([]);
  });

  it("fails the download and saves nothing when the session read fails", async () => {
    const reader = createFileReader(async () => {
      throw new Error("Connection lost");
    });
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({ status: "error", message: "Connection lost" });
    expect(saver.savedFiles).toEqual([]);
  });

  it("refuses a file over the session size limit before reading it", async () => {
    const token = createTokenRequest(MAX_SESSION_DOWNLOAD_BYTES + 1);
    const reader = createFileReader(async () => ({
      bytes: FILE_BYTES,
      size: FILE_BYTES.byteLength,
    }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      token,
      reader,
      saver,
    });

    expect(download).toMatchObject({
      status: "error",
      message: i18n.t("composer.errors.fileTooLarge", { fileName: FILE_NAME, size: "64 MB" }),
    });
    expect(download?.message).toContain("64 MB");
    expect(reader.requested).toEqual([]);
    expect(saver.savedFiles).toEqual([]);
  });

  it("fails instead of saving an empty file when the daemon returns no content", async () => {
    const reader = createFileReader(async () => ({ bytes: new Uint8Array(), size: 6 }));
    const saver = createFileSaver();

    const download = await startDownload({
      profile: profileWith([relayConnection]),
      activeConnectionId: relayConnection.id,
      reader,
      saver,
    });

    expect(download).toMatchObject({
      status: "error",
      message: "File transfer incomplete: expected 6 bytes, received 0.",
    });
    expect(saver.savedFiles).toEqual([]);
  });
});

describe("chat folder ZIP", () => {
  const options = {
    rootName: "한글 폴더",
    report: vi.fn(),
    cancelled: () => false,
    readFile: async () => ({ bytes: strToU8("abc"), size: 3 }),
  };
  it("retains the selected folder, nested files, empty directories and zero byte files", async () => {
    const parts = await archiveFolder({
      ...options,
      listFolder: async (path) => {
        if (path === ".")
          return {
            entries: [
              { name: "비어 있음", kind: "directory", size: 0 },
              { name: "하위", kind: "directory", size: 0 },
            ],
          };
        if (path === "하위")
          return {
            entries: [
              { name: "빈 파일", kind: "file", size: 0 },
              { name: "보고서.xlsx", kind: "file", size: 3 },
            ],
          };
        return { entries: [] };
      },
      readFile: async (path) =>
        path === "하위/빈 파일" ? { bytes: new Uint8Array(0), size: 0 } : options.readFile(),
    });
    const data = unzipSync(new Uint8Array(await new Blob(parts ?? []).arrayBuffer()));
    expect(Object.keys(data)).toEqual([
      "한글 폴더/",
      "한글 폴더/비어 있음/",
      "한글 폴더/하위/",
      "한글 폴더/하위/빈 파일",
      "한글 폴더/하위/보고서.xlsx",
    ]);
    expect(data["한글 폴더/하위/보고서.xlsx"]).toEqual(strToU8("abc"));
  });
  it.each(["..", "a/b", "a\\b", "C:evil"])("rejects unsafe member %s", async (name) => {
    await expect(
      archiveFolder({
        ...options,
        listFolder: async () => ({ entries: [{ name, kind: "file", size: 3 }] }),
      }),
    ).rejects.toThrow("Invalid ZIP");
  });
  it("does not return partial data on changes or oversized files", async () => {
    for (const size of [4, 129 * 1024 * 1024]) {
      await expect(
        archiveFolder({
          ...options,
          listFolder: async () => ({ entries: [{ name: "file", kind: "file", size }] }),
        }),
      ).rejects.toThrow(size === 4 ? "incomplete" : "limit");
    }
  });
  it("bounds directory link cycles and stops on cancellation", async () => {
    const listFolder = vi.fn(async () => ({
      entries: [{ name: "loop", kind: "directory" as const, size: 0 }],
    }));
    expect(await archiveFolder({ ...options, listFolder, cancelled: () => true })).toBeNull();
    expect(listFolder).not.toHaveBeenCalled();
    await expect(archiveFolder({ ...options, listFolder })).rejects.toThrow("depth limit");
  });
});
