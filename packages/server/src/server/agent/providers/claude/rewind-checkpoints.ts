import { constants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { locatedRecords } from "./transcript-records.js";

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  return undefined;
}

export function forkSourceId(entry: SessionStoreEntry): string | undefined {
  const id = object(entry.forkedFrom)?.messageUuid;
  return typeof id === "string" ? id : undefined;
}

function backupNames(snapshot: Record<string, unknown>): string[] | undefined {
  const files = object(snapshot.trackedFileBackups);
  if (!files) return;
  const names: string[] = [];
  for (const backup of Object.values(files)) {
    const name = object(backup)?.backupFileName;
    // A null backup denotes a file created by the turn.
    if (name === null) continue;
    if (typeof name !== "string" || !/^[0-9a-f]{16}@v[0-9]+$/i.test(name)) return;
    names.push(name);
  }
  return names;
}

async function inspect(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// The materialized fork and the direct first-turn path must reject the same damage.
// Otherwise an unreadable update makes an earlier, incomplete checkpoint look current.
export async function* rewindRecords(file: string, source: FileHandle) {
  const corrupt = new Error("No file checkpoint found in incomplete Claude history");
  const initial = await source.stat();
  for await (const record of locatedRecords(file, source, corrupt)) {
    const { entry } = record;
    if (entry.type === "file-history-snapshot") {
      const id = entry.messageId;
      if (typeof id !== "string" || !id.trim() || object(entry.snapshot)?.messageId !== id) {
        throw corrupt;
      }
    }
    yield record;
  }
  const current = await source.stat();
  if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs) throw corrupt;
}

async function readCheckpoint(file: string, messageId: string) {
  const source = await open(file, "r");
  try {
    let latest: Record<string, unknown> | undefined;
    for await (const { entry } of rewindRecords(file, source)) {
      const row = object(entry);
      if (row?.type === "file-history-snapshot" && row.messageId === messageId) {
        latest = object(row.snapshot);
      }
    }
    return latest;
  } finally {
    await source.close();
  }
}

// Claude Code can report success even when it restored only one of several files.
// Validate every referenced backup in the active profile before allowing the write.
export async function verifyFileCheckpoint(input: {
  transcriptPath: string | null;
  sessionId: string | null;
  messageId: string;
  snapshots?: readonly SessionStoreEntry[];
}): Promise<void> {
  const { transcriptPath, sessionId, messageId, snapshots } = input;
  const missing = new Error("No file checkpoint found with all required backups");
  if (
    !transcriptPath ||
    !sessionId ||
    !/^[a-f0-9-]+$/i.test(sessionId) ||
    path.basename(transcriptPath) !== sessionId + ".jsonl"
  )
    throw missing;
  const projects = path.dirname(path.dirname(transcriptPath));
  if (path.basename(projects) !== "projects") throw missing;
  const checkpoint = snapshots
    ? object(snapshots.findLast((row) => row.messageId === messageId)?.snapshot)
    : await readCheckpoint(transcriptPath, messageId);
  const names = checkpoint?.messageId === messageId && backupNames(checkpoint);
  if (!names) throw missing;
  // A checkpoint with only newly created files has no backup directory.
  if (!names.length) return;
  const history = path.join(path.dirname(projects), "file-history");
  const from = path.join(history, sessionId);
  if (!(await inspect(history))?.isDirectory() || !(await inspect(from))?.isDirectory()) {
    throw missing;
  }
  for (const name of new Set(names)) {
    const file = path.join(from, name);
    const info = await inspect(file);
    if (!info?.isFile() || info.nlink !== 1) throw missing;
    await access(file, constants.R_OK);
  }
}

// Each update replaces the full snapshot. Validate the last record for a prompt
// before copying anything, so an incomplete update cannot revive an older subset.
function latestForkCheckpoints(
  entries: readonly SessionStoreEntry[],
  snapshots: readonly SessionStoreEntry[],
) {
  const retained = new Map<string, string>();
  for (const entry of entries) {
    const oldId = forkSourceId(entry);
    if (entry.type === "user" && oldId && entry.uuid) retained.set(oldId, entry.uuid);
  }
  const latest = new Map<string, SessionStoreEntry>();
  for (const row of snapshots) {
    const messageId = typeof row.messageId === "string" && retained.get(row.messageId);
    if (messageId) latest.set(messageId, row);
  }
  return latest;
}

// SDK forks mint new message ids and omit file-history-snapshot entries. A later rewind
// needs both the remapped snapshots and their matching, provider-local backup files.
export async function copyForkCheckpoints(input: {
  transcriptPath: string;
  sessionId: string;
  forkId: string;
  snapshots: readonly SessionStoreEntry[];
  entries: readonly SessionStoreEntry[];
}) {
  const latest = latestForkCheckpoints(input.entries, input.snapshots);
  const projects = path.dirname(path.dirname(input.transcriptPath));
  const history = path.join(path.dirname(projects), "file-history");
  const from = path.join(history, input.sessionId);
  const to = path.join(history, input.forkId);
  const copies = new Set<string>();
  const checkpoints: SessionStoreEntry[] = [];
  let created = false;
  async function copyAvailable(names: string[]) {
    const needed = [...new Set(names)].filter((name) => !copies.has(name));
    for (const name of needed) {
      const info = await inspect(path.join(from, name));
      if (!info?.isFile() || info.nlink !== 1) return false;
    }
    if (needed.length && !created) {
      await mkdir(to, { mode: 0o700 });
      created = true;
    }
    for (const name of needed) {
      await copyFile(
        path.join(from, name),
        path.join(to, name),
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
      copies.add(name);
    }
    return true;
  }

  async function discard() {
    if (!created) return;
    for (const name of copies) await unlink(path.join(to, name));
    await rmdir(to);
  }
  if (!latest.size || path.basename(projects) !== "projects") {
    return { checkpoints, discard };
  }

  // Prompts that only created files have null backups and need no history directory.
  const hasBackups =
    (await inspect(history))?.isDirectory() && (await inspect(from))?.isDirectory();
  try {
    for (const [messageId, row] of latest) {
      const snapshot = object(row.snapshot);
      if (!snapshot || snapshot.messageId !== row.messageId) continue;
      const names = backupNames(snapshot);
      if (!names) continue;
      // Old snapshots can have expired or belong to a previous profile. Never borrow
      // another account's backup or publish a partially backed checkpoint.
      if (!names.length || (hasBackups && (await copyAvailable(names)))) {
        checkpoints.push({
          ...row,
          messageId,
          isSnapshotUpdate: false,
          snapshot: { ...snapshot, messageId },
        });
      }
    }
    return { checkpoints, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}
