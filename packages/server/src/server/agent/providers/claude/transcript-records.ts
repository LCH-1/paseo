import { constants as bufferConstants, isUtf8 } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import type { ClaudeReplayEntry } from "./subagents/replay-source.js";

export const READ_CHUNK_BYTES = 1024 * 1024;
// Async iteration between reads uses microtasks, including work inside the consumer.
export const REPLAY_SLICE_MS = 10;

export interface TranscriptEntry extends ClaudeReplayEntry {
  isSidechain?: unknown;
}

export interface RecordLocation {
  file: string;
  offset: number;
  length: number;
  timestamp: string | null;
}

/** Chunk in bytes so UTF-8 and multi-chunk records are decoded once, at a line boundary. */
export async function* locatedRecords(
  file: string,
  fd: FileHandle,
  invalidRecordError?: Error,
): AsyncGenerator<{ entry: TranscriptEntry; location: RecordLocation }> {
  const stat = await fd.stat();
  // Opening a directory succeeds on some platforms; it must never look like empty history.
  if (stat.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), {
      code: "EISDIR",
      syscall: "read",
      path: file,
    });
  }
  let remaining = stat.size;
  let offset = 0;
  let pieces: Buffer[] = [];
  let length = 0;
  while (remaining > 0) {
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    const { bytesRead: count } = await fd.read(buffer, 0, buffer.length, null);
    if (count === 0) {
      if (invalidRecordError) throw invalidRecordError;
      break;
    }
    remaining -= count;
    let sliceStartedAt = performance.now();
    let start = 0;
    let end: number;
    while ((end = buffer.indexOf(10, start)) !== -1 && end < count) {
      if (performance.now() - sliceStartedAt >= REPLAY_SLICE_MS) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
      length += end - start;
      if (invalidRecordError && length > bufferConstants.MAX_STRING_LENGTH)
        throw invalidRecordError;
      if (length <= bufferConstants.MAX_STRING_LENGTH) {
        pieces.push(buffer.subarray(start, end));
        const record = parseRecordBuffer({ pieces, length }, file, offset, invalidRecordError);
        if (record) yield record;
      } else if (invalidRecordError) {
        throw invalidRecordError;
      }
      offset += length + 1;
      pieces = [];
      length = 0;
      start = end + 1;
    }
    if (start < count) {
      length += count - start;
      // A single JSONL line longer than V8's max string length can never be parsed; drop its
      // buffered slices immediately while tracking byte length so subsequent line offsets stay exact.
      if (length > bufferConstants.MAX_STRING_LENGTH) {
        if (invalidRecordError) throw invalidRecordError;
        pieces = [];
      } else {
        pieces.push(buffer.subarray(start, count));
      }
    }
  }
  if (length > 0 && length <= bufferConstants.MAX_STRING_LENGTH) {
    const record = parseRecordBuffer({ pieces, length }, file, offset, invalidRecordError);
    if (record) yield record;
  }
}

export async function readRecordWindow(
  fd: FileHandle,
  buffer: Buffer,
  location: RecordLocation,
): Promise<Buffer> {
  let read = 0;
  while (read < location.length) {
    const { bytesRead } = await fd.read(buffer, read, buffer.length - read, location.offset + read);
    if (bytesRead === 0)
      throw new Error(`Claude transcript was truncated during replay: ${location.file}`);
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

function isInterruptedSignature(prefix: string): boolean {
  if (!/,"signature":"[a-zA-Z0-9+/_=-]+$/.test(prefix)) return false;

  // Close the fragment only to verify its shape. Never import the partial record.
  const partial = parseRecord(prefix + '"}]}}');
  const blocks = partial?.message?.content;
  return (
    partial !== null &&
    partial.type === undefined &&
    partial.uuid === undefined &&
    partial.sessionId === undefined &&
    partial.message?.role === "assistant" &&
    Array.isArray(blocks) &&
    blocks.length === 1 &&
    blocks[0]?.type === "thinking"
  );
}

// An interrupted Claude write can leave a partial signature directly before a complete
// assistant record on the same line. Recover only that record, never a checkpoint or
// prompt. The SDK may reread it by byte offset when writing a large fork.
function interruptedAssistant(line: string, file: string) {
  const marker = '{"parentUuid":';
  if (
    !line.startsWith(marker) ||
    line.includes("file-history-snapshot") ||
    line.includes("trackedFileBackups")
  )
    return null;
  const cut = line.indexOf(marker, marker.length);
  if (cut < 0) return null;
  const prefix = line.slice(0, cut);
  if (!isInterruptedSignature(prefix)) return null;

  const entry = parseRecord(line.slice(cut));
  if (
    entry?.type !== "assistant" ||
    entry.message?.role !== "assistant" ||
    !Array.isArray(entry.message.content) ||
    entry.message.content.length === 0 ||
    typeof entry.uuid !== "string" ||
    !entry.uuid ||
    entry.sessionId !== path.basename(file, ".jsonl")
  )
    return null;
  return { entry, skipped: Buffer.byteLength(prefix) };
}

function parseRecordBuffer(
  input: { pieces: readonly Buffer[]; length: number },
  file: string,
  offset: number,
  invalidRecordError?: Error,
): { entry: TranscriptEntry; location: RecordLocation } | null {
  const bytes =
    input.pieces.length === 1 ? input.pieces[0]! : Buffer.concat(input.pieces, input.length);
  if (invalidRecordError && !isUtf8(bytes)) throw invalidRecordError;
  const line = bytes.toString("utf8");
  let entry = parseRecord(line);
  let skipped = 0;
  // Replay tolerates damaged lines. A torn write can hide a newer checkpoint on rewind.
  if (
    invalidRecordError &&
    !entry &&
    (line.trimStart().startsWith("{") || line.includes('"file-history-snapshot"'))
  ) {
    const recovered = interruptedAssistant(line, file);
    if (!recovered) throw invalidRecordError;
    ({ entry, skipped } = recovered);
  }
  if (!entry) return null;
  return {
    entry,
    location: {
      file,
      offset: offset + skipped,
      length: input.length - skipped,
      timestamp: normalizeProviderReplayTimestamp(entry.timestamp),
    },
  };
}

export function parseRecord(line: string): TranscriptEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as TranscriptEntry)
      : null;
  } catch {
    return null;
  }
}
