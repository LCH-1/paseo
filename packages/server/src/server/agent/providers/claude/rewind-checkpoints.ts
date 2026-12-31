import { mkdir, open, rmdir, unlink, type FileHandle } from "node:fs/promises";
import {
  checkpointSources,
  copyBackup,
  inspect,
  sameFile,
  withTemporaryBackups,
  type CheckpointFile,
  type ClaudeRewindProfile,
  type VerifiedBackup,
} from "./rewind-profiles.js";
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

function checkpointFiles(snapshot: Record<string, unknown>): CheckpointFile[] | undefined {
  const files = object(snapshot.trackedFileBackups);
  if (!files) return;
  const names: CheckpointFile[] = [];
  for (const backup of Object.values(files)) {
    const name = object(backup)?.backupFileName;
    // A null backup denotes a file created by the turn.
    if (name === null) continue;
    if (typeof name !== "string" || !/^[0-9a-f]{16}@v[0-9]+$/i.test(name)) return;
    names.push({ name, version: object(backup)?.version, backupTime: object(backup)?.backupTime });
  }
  return names;
}

// Evidence stays with the parsed checkpoint only. No account id or local path
// is serialized into the shared transcript, even when the SDK copies records.
const origins = new WeakMap<object, { file: string; stats: import("node:fs").Stats }>();

// The materialized fork and the direct first-turn path must reject the same damage.
// Otherwise an unreadable update makes an earlier, incomplete checkpoint look current.
export async function* rewindRecords(file: string, source: FileHandle) {
  const corrupt = new Error("No file checkpoint found in incomplete Claude history");
  const initial = await source.stat();
  const sessionId = path.basename(file, ".jsonl");
  const prompts = new Set<string>();
  for await (const record of locatedRecords(file, source, corrupt)) {
    const { entry } = record;
    if (entry.type === "user") {
      const row = object(entry);
      if (row?.sessionId === sessionId && typeof row.uuid === "string" && !row.isSidechain)
        prompts.add(row.uuid);
    }
    if (entry.type === "file-history-snapshot") {
      const id = entry.messageId;
      const snapshot = object(entry.snapshot);
      if (typeof id !== "string" || !id.trim() || !snapshot || snapshot.messageId !== id) {
        throw corrupt;
      }
      if (prompts.has(id)) origins.set(snapshot, { file, stats: initial });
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
// Validate every referenced backup before allowing the write.
export async function verifyFileCheckpoint(
  input: {
    profile?: ClaudeRewindProfile;
    transcriptPath: string | null;
    sessionId: string | null;
    messageId: string;
    snapshots?: readonly SessionStoreEntry[];
  },
  apply?: () => Promise<void>,
  preview?: () => Promise<void>,
): Promise<void> {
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
  const names = checkpoint?.messageId === messageId && checkpointFiles(checkpoint);
  if (!names) throw missing;
  // A checkpoint with only newly created files has no backup directory.
  const resolve = names.length
    ? await checkpointSources({ transcriptPath, sessionId, profile: input.profile })
    : undefined;
  const source = resolve ? await resolve(names) : { shared: false, files: [] };
  if (!source) throw missing;
  const origin = origins.get(checkpoint);
  if (source.shared && origin?.file !== transcriptPath) throw missing;
  if (!apply) return;
  const commit = async () => {
    // A sync or an account change during the SDK preview can invalidate the
    // choice of store. Ignore only our own verified temporary copies.
    if (input.profile && names.length) {
      const recheck = await checkpointSources({
        transcriptPath,
        sessionId,
        profile: input.profile,
        excludeTemporaryCopies: source.shared,
      });
      const current = await recheck(names);
      if (!current || source.files.some((file, i) => current.files[i]?.file !== file.file))
        throw missing;
    }
    if (origin && !sameFile(origin.stats, await inspect(transcriptPath))) throw missing;
    for (const backup of source.files) {
      if (!sameFile(backup.stats, await inspect(backup.file))) throw missing;
    }
    await apply();
  };
  if (!source.shared) {
    await preview?.();
    return commit();
  }
  const folder = path.join(path.dirname(projects), "file-history", sessionId);
  await withTemporaryBackups(folder, source.files, preview, commit);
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
  profile?: ClaudeRewindProfile;
  transcriptPath: string;
  sessionId: string;
  forkId: string;
  snapshots: readonly SessionStoreEntry[];
  entries: readonly SessionStoreEntry[];
}) {
  const latest = latestForkCheckpoints(input.entries, input.snapshots);
  const projects = path.dirname(path.dirname(input.transcriptPath));
  const history = path.join(path.dirname(projects), "file-history");
  const to = path.join(history, input.forkId);
  const copies = new Set<string>();
  const checkpoints: SessionStoreEntry[] = [];
  let created = false;
  async function copyAvailable(files: VerifiedBackup[]) {
    if (files.length && !created) {
      const parent = await inspect(history);
      if (!parent) await mkdir(history, { mode: 0o700 });
      else if (!parent.isDirectory()) throw new Error("Invalid Claude file history directory");
      await mkdir(to, { mode: 0o700 });
      created = true;
    }
    for (const file of files) {
      if (copies.has(file.name)) continue;
      await copyBackup(file, path.join(to, file.name));
      copies.add(file.name);
    }
  }

  async function discard() {
    if (!created) return;
    for (const name of copies) await unlink(path.join(to, name));
    await rmdir(to);
  }
  if (!latest.size || path.basename(projects) !== "projects") {
    return { checkpoints, discard };
  }

  const resolve = await checkpointSources(input);
  try {
    for (const [messageId, row] of latest) {
      const snapshot = object(row.snapshot);
      if (!snapshot || snapshot.messageId !== row.messageId) continue;
      const names = checkpointFiles(snapshot);
      if (!names) continue;
      // Empty checkpoints only describe newly created files. Missing or
      // ambiguous older checkpoints must never produce a partial fork.
      const source = names.length ? await resolve(names) : { files: [], shared: false };
      if (source && (!source.shared || origins.get(snapshot)?.file === input.transcriptPath)) {
        await copyAvailable(source.files);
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
