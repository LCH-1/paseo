import type { ClaudeRewindProfile } from "./rewind-profiles.js";
import { createReadStream } from "node:fs";
import {
  copyForkCheckpoints,
  forkSourceId,
  rewindRecords,
  verifyFileCheckpoint,
} from "./rewind-checkpoints.js";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, open, stat, unlink, type FileHandle } from "node:fs/promises";
import { parseRecord, readRecordWindow, type RecordLocation } from "./transcript-records.js";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  forkSession as claudeForkSession,
  type Query,
  type SessionStore,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";

export interface ClaudeRewindSdk {
  verifyFileCheckpoint?: typeof verifyFileCheckpoint;
  forkSession(
    sessionId: string,
    options: { upToMessageId: string; transcriptPath: string; profile?: ClaudeRewindProfile },
  ): Promise<{
    sessionId: string;
    snapshots?: readonly SessionStoreEntry[];
    discard?: () => Promise<void>;
  }>;
}

// The SDK needs the transcript graph in memory to resolve turns, branches and compactions.
// Leave large message bodies on disk and bring back only the records the SDK actually kept.
const sourceLocation = Symbol("Claude transcript source");
type ForkEntry = SessionStoreEntry & { [sourceLocation]?: RecordLocation };

async function loadForkIndex(
  file: string,
  source: FileHandle,
  snapshots: SessionStoreEntry[],
): Promise<ForkEntry[]> {
  const entries: ForkEntry[] = [];
  let hasPrompt = false;
  for await (const { entry, location } of rewindRecords(file, source)) {
    const content = entry.message?.content;
    if (!isSessionStoreEntry(entry)) continue;
    if (entry.type === "file-history-snapshot") {
      snapshots.push(entry);
      continue;
    }
    // Request traces can duplicate gigabytes of payload. They aren't SDK fork records.
    if (entry.type.startsWith("api-request")) continue;
    const isPrompt =
      !hasPrompt &&
      entry.type === "user" &&
      !entry.isMeta &&
      !entry.isCompactSummary &&
      !(Array.isArray(content) && content.some((block) => block?.type === "tool_result"));
    if (isPrompt) hasPrompt = true;
    if ((entry.type === "user" || entry.type === "assistant") && location.length > 4096) {
      const {
        message,
        toolUseResult: _result,
        tool_use_result: _legacyResult,
        ...metadata
      } = entry;
      // The SDK derives a title from the first human prompt, skipping tool results.
      entries.push({ ...metadata, ...(isPrompt && { message }), [sourceLocation]: location });
    } else {
      entries.push(entry);
    }
  }
  return entries;
}

async function* forkLines(source: FileHandle, entries: readonly ForkEntry[]) {
  let batch = "";
  for (const entry of entries) {
    const location = entry[sourceLocation];
    let record: SessionStoreEntry = entry;
    if (location) {
      const bytes = await readRecordWindow(source, Buffer.allocUnsafe(location.length), location);
      const original = parseRecord(bytes.toString("utf8"));
      if (!isSessionStoreEntry(original) || original.uuid !== forkSourceId(entry)) {
        throw new Error("Claude transcript changed during rewind");
      }
      record = { ...original, ...entry };
    }
    if (record.type === "user" && !record.paseoOriginalMessageId) {
      // Paseo keeps the submitted prompt id when Claude replaces all ids in a fork.
      record = { ...record, paseoOriginalMessageId: forkSourceId(entry) };
    }
    batch += JSON.stringify(record) + "\n";
    if (batch.length >= 128 * 1024) {
      yield batch;
      batch = "";
    }
  }
  if (batch) yield batch;
}

async function writeFork(
  file: string,
  source: FileHandle,
  entries: readonly ForkEntry[],
  initial: Stats,
) {
  const temporary = file + "." + randomUUID() + ".tmp";
  const output = await open(temporary, "wx", 0o600);
  try {
    try {
      for await (const batch of forkLines(source, entries)) {
        await output.writeFile(batch);
      }
      await output.sync();
    } finally {
      await output.close();
    }
    const current = await source.stat();
    if (initial.size !== current.size || initial.mtimeMs !== current.mtimeMs) {
      throw new Error("Claude transcript changed during rewind");
    }
    // Publishing with link cannot replace an existing transcript, even in a race.
    const written = await stat(temporary);
    await link(temporary, file);
    return async () => {
      // A rejected file rewind must not leave a second, unused session in the project.
      const fork = await stat(file);
      if (
        fork.dev === written.dev &&
        fork.ino === written.ino &&
        fork.size === written.size &&
        fork.mtimeMs === written.mtimeMs
      ) {
        await unlink(file);
        return true;
      }
      return false;
    };
  } finally {
    await unlink(temporary);
  }
}

// Respect provider-specific CLAUDE_CONFIG_DIRs and keep the same source descriptor for both passes.
export const realClaudeRewindSdk: ClaudeRewindSdk = {
  verifyFileCheckpoint,
  async forkSession(sessionId, { transcriptPath, upToMessageId, profile }) {
    if (
      !/^[a-f0-9-]+$/i.test(sessionId) ||
      path.basename(transcriptPath) !== sessionId + ".jsonl"
    ) {
      throw new Error("Invalid Claude rewind transcript");
    }
    const source = await open(transcriptPath, "r");
    try {
      const initial = await source.stat();
      const snapshots: SessionStoreEntry[] = [];
      let discard: (() => Promise<void>) | undefined;
      const sessionStore: SessionStore = {
        async load(key) {
          if (key.sessionId !== sessionId) return null;
          return loadForkIndex(transcriptPath, source, snapshots);
        },
        async append(key, entries) {
          if (key.sessionId === sessionId || !/^[a-f0-9-]+$/i.test(key.sessionId)) {
            throw new Error("Invalid Claude fork id");
          }
          const file = path.join(path.dirname(transcriptPath), key.sessionId + ".jsonl");
          const history = await copyForkCheckpoints({
            profile,
            sessionId,
            transcriptPath,
            forkId: key.sessionId,
            snapshots,
            entries,
          });
          try {
            const removeFork = await writeFork(
              file,
              source,
              [...entries, ...history.checkpoints],
              initial,
            );
            discard = async () => {
              if (await removeFork()) await history.discard();
            };
          } catch (error) {
            await history.discard();
            throw error;
          }
        },
      };
      const fork = await claudeForkSession(sessionId, { upToMessageId, sessionStore });
      return { sessionId: fork.sessionId, snapshots, discard };
    } finally {
      await source.close();
    }
  },
};

function isSessionStoreEntry(value: unknown): value is SessionStoreEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/**
 * The entry a message steered into a running turn follows. Claude Code gives such a message no
 * entry of its own: it records a queued_command attachment, under the uuid Paseo minted for the
 * message, hung off the entry it was read after. Forking at that entry drops the message and
 * everything after it. Null when the transcript holds no such attachment.
 */
export async function findSteeredMessageParent(
  transcriptPath: string,
  messageId: string,
): Promise<string | null> {
  const input = createReadStream(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({
    input,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      if (!line.includes(messageId) || !line.includes('"queued_command"')) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const record = entry as {
        type?: unknown;
        parentUuid?: unknown;
        attachment?: { type?: unknown; source_uuid?: unknown };
      };
      if (
        record.type === "attachment" &&
        record.attachment?.type === "queued_command" &&
        record.attachment.source_uuid === messageId &&
        typeof record.parentUuid === "string"
      ) {
        return record.parentUuid;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
  return null;
}

export async function revertClaudeConversation(input: {
  profile?: ClaudeRewindProfile;
  sdk: ClaudeRewindSdk;
  sessionId: string | null;
  transcriptPath: string | null;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
  beforeSwitch?: (snapshots?: readonly SessionStoreEntry[]) => Promise<void>;
  setSessionId: (sessionId: string) => void | Promise<void>;
}): Promise<void> {
  if (!input.sessionId || !input.transcriptPath) {
    throw new Error("Claude session is not ready for rewind");
  }
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const fork = await input.sdk.forkSession(input.sessionId, {
    upToMessageId: messageId,
    transcriptPath: input.transcriptPath,
    ...(input.profile ? { profile: input.profile } : {}),
  });
  try {
    await input.beforeSwitch?.(fork.snapshots);
  } catch (error) {
    try {
      await fork.discard?.();
    } catch (cleanupError) {
      throw new Error(
        "File rewind failed and the unused fork could not be removed: " + String(error),
        { cause: cleanupError },
      );
    }
    throw error;
  }
  await input.setSessionId(fork.sessionId);
}

export async function revertClaudeFiles(input: {
  dryRun?: boolean;
  query: Query;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
}): Promise<void> {
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const result = await input.query.rewindFiles(messageId, { dryRun: input.dryRun ?? false });
  if (!result.canRewind) {
    throw new Error(result.error ?? `No file checkpoint found for message ${messageId}`);
  }
  if (
    "skippedLinks" in result &&
    typeof result.skippedLinks === "number" &&
    result.skippedLinks > 0
  ) {
    throw new Error("Claude skipped one or more tracked files. Check your files before retrying.");
  }
}

export async function prepareClaudeFileRewind(
  query: Query,
  messageId: string,
  source: {
    profile?: ClaudeRewindProfile;
    sdk: ClaudeRewindSdk;
    sessionId: string | null;
    transcriptPath: string | null;
  },
): Promise<(snapshots?: readonly SessionStoreEntry[]) => Promise<void>> {
  const preview = () => revertClaudeFiles({ query, messageId, dryRun: true });
  const verify = source.sdk.verifyFileCheckpoint;
  if (source.profile && verify) {
    // The SDK writes resume metadata during initialization. Normally dryRun
    // waits for it. With a borrowed backup the preview must wait for staging,
    // so finish initialization before the fork takes its transcript snapshot.
    await query.initializationResult?.();
  } else {
    await preview();
  }
  return async (snapshots) => {
    const apply = () => revertClaudeFiles({ query, messageId });
    if (!verify) return apply();
    await verify(
      {
        sessionId: source.sessionId,
        transcriptPath: source.transcriptPath,
        profile: source.profile,
        messageId,
        snapshots,
      },
      apply,
      source.profile ? preview : undefined,
    );
  };
}
