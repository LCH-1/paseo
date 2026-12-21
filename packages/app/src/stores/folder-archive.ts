import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

export type ListFolder = (path: string) => Promise<{
  entries: { name: string; kind: "file" | "directory"; size: number }[];
}>;

// One session read buffers an entire file. Limit both that peak and the accumulated ZIP.
const MAX_FILE = 128 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
const CHUNK = 256 * 1024;

function validateName(name: string) {
  if (
    !name ||
    /[\\/:]/.test(name) ||
    name.includes("\0") ||
    name === "." ||
    name === ".." ||
    /[. ]$/.test(name)
  ) {
    throw new Error("Invalid ZIP entry name");
  }
}

async function listTree(listFolder: ListFolder, cancelled: () => boolean) {
  const folders = [""];
  const files: { path: string; size: number }[] = [];
  let total = 0;
  // Preflight before starting a transfer. Bound cycles from directory links, too.
  for (const folder of folders) {
    if (cancelled()) return null;
    const { entries } = await listFolder(folder || ".");
    const names = new Set<string>();
    for (const entry of entries) {
      validateName(entry.name);
      if (names.has(entry.name)) throw new Error("Duplicate ZIP entry");
      names.add(entry.name);
      const path = folder ? folder + "/" + entry.name : entry.name;
      if (
        folders.length + files.length >= 10000 ||
        path.length > 4096 ||
        path.split("/").length > 32
      ) {
        throw new Error("Folder exceeds ZIP entry or depth limit (10000 entries, 32 levels)");
      }
      if (entry.kind === "directory") {
        folders.push(path);
        continue;
      }
      if (entry.kind !== "file" || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error("Invalid folder entry");
      }
      total += entry.size;
      if (entry.size > MAX_FILE || total > MAX_TOTAL) {
        throw new Error("Folder download limit: 128 MiB per file, 256 MiB total");
      }
      files.push({ path, size: entry.size });
    }
  }

  return { folders, files, total };
}

export async function archiveFolder({
  rootName,
  listFolder,
  readFile,
  report,
  cancelled,
}: {
  rootName: string;
  listFolder: ListFolder;
  readFile: (path: string, maxBytes: number) => Promise<{ bytes: Uint8Array; size: number }>;
  report: (written: number, total: number) => void;
  cancelled: () => boolean;
}) {
  validateName(rootName);
  const listing = await listTree(listFolder, cancelled);
  if (!listing) return null;
  const { folders, files, total } = listing;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let complete = false;
  const zip = new Zip((error, bytes, final) => {
    if (error) throw error;
    parts.push(bytes.slice());
    complete = final;
  });
  for (const folder of folders) {
    const entry = new ZipPassThrough(rootName + "/" + (folder ? folder + "/" : ""));
    zip.add(entry);
    entry.push(new Uint8Array(0), true);
  }
  let written = 0;
  let lastYield = Date.now();
  for (const { path, size } of files) {
    if (cancelled()) return null;
    const result = await readFile(path, Math.max(size, 1));
    if (result.size !== size || result.bytes.length !== size) {
      throw new Error("File changed or transfer incomplete: " + path);
    }
    const entry = new ZipDeflate(rootName + "/" + path, { level: 1 });
    zip.add(entry);
    for (let offset = 0; offset < size || offset === 0; offset += CHUNK) {
      const chunk = result.bytes.subarray(offset, offset + CHUNK);
      entry.push(chunk, offset + CHUNK >= size);
      written += chunk.length;
      if (Date.now() - lastYield >= 24) {
        report(written, total);
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (cancelled()) return null;
        lastYield = Date.now();
      }
    }
  }
  zip.end();
  if (!complete) throw new Error("ZIP creation incomplete");
  report(written, total);
  return cancelled() ? null : parts;
}
