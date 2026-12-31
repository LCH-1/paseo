import { constants as bufferConstants } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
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
  let oversized = false;
  while (remaining > 0) {
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    const { bytesRead: count } = await fd.read(buffer, 0, buffer.length, null);
    if (count === 0) break;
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
      if (!oversized && length <= bufferConstants.MAX_STRING_LENGTH) {
        pieces.push(buffer.subarray(start, end));
        const entry = parseRecordBuffer({ pieces, length });
        if (entry) {
          yield {
            entry,
            location: {
              file,
              offset,
              length,
              timestamp: normalizeProviderReplayTimestamp(entry.timestamp),
            },
          };
        }
      }
      offset += length + 1;
      pieces = [];
      length = 0;
      oversized = false;
      start = end + 1;
    }
    if (start < count) {
      length += count - start;
      // A single JSONL line longer than V8's max string length can never be parsed; drop its
      // buffered slices immediately while tracking byte length so subsequent line offsets stay exact.
      if (oversized || length > bufferConstants.MAX_STRING_LENGTH) {
        oversized = true;
        pieces = [];
      } else {
        pieces.push(buffer.subarray(start, count));
      }
    }
  }
  if (!oversized && length > 0 && length <= bufferConstants.MAX_STRING_LENGTH) {
    const entry = parseRecordBuffer({ pieces, length });
    if (entry) {
      yield {
        entry,
        location: {
          file,
          offset,
          length,
          timestamp: normalizeProviderReplayTimestamp(entry.timestamp),
        },
      };
    }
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

function parseRecordBuffer(input: {
  pieces: readonly Buffer[];
  length: number;
}): TranscriptEntry | null {
  try {
    const line =
      input.pieces.length === 1
        ? input.pieces[0]!.toString("utf8")
        : Buffer.concat(input.pieces, input.length).toString("utf8");
    return parseRecord(line);
  } catch {
    return null;
  }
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
