import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "./agent-timeline-store-types.js";

export interface TimelineSummary {
  lastRequestAt: number | null;
  lastResponseAt: number | null;
  previewAt: number | null;
  preview: string;
  completedAt: number | null;
}

export const HISTORY_PAGE_SIZE = 32;
export const TAB_PAGE_SIZE = 10;

// Normalize across chunk boundaries, stopping when the first 240 UTF-16 units
// are known. Trailing whitespace counts only if another word follows.
export function messagePreview(chunks: Iterable<string>): string {
  let result = "";
  let space = false;
  for (const chunk of chunks) {
    for (const word of chunk.matchAll(/\S+|\s+/gu)) {
      const value = word[0];
      if (/\s/u.test(value[0]!)) {
        space = result.length > 0;
      } else {
        if (space) result += " ";
        result += value.slice(0, 240 - result.length);
        if (result.length >= 240) return result;
        space = false;
      }
    }
  }
  return result;
}

// Pages are visited newest first, rows inside each page oldest first. Compare
// instants, not ISO strings or sequence numbers (provider clocks can move).
export class TimelineSummaryBuilder {
  private lastRequestAt: number | null = null;
  private lastResponseAt: number | null = null;
  private previewAt: number | null = null;
  private readPreview: (() => string) | undefined;

  get hasReply() {
    return this.lastResponseAt !== null;
  }
  message(type: "user_message" | "assistant_message", timestamp: string, preview: () => string) {
    const time = Date.parse(timestamp);
    if (!Number.isFinite(time)) return;
    const field = type === "user_message" ? "lastRequestAt" : "lastResponseAt";
    if (this[field] === null || time > this[field]) this[field] = time;
    if (this.previewAt === null || time >= this.previewAt) {
      this.previewAt = time;
      this.readPreview = preview;
    }
  }

  finish(completedAt: number | null): TimelineSummary {
    return {
      lastRequestAt: this.lastRequestAt,
      lastResponseAt: this.lastResponseAt,
      previewAt: this.previewAt,
      preview: this.readPreview?.() ?? "",
      completedAt: completedAt !== null && Number.isFinite(completedAt) ? completedAt : null,
    };
  }
}

// The in-memory backend already owns its rows. Keep the old page boundaries
// here as a reference for the selective SQLite reads.
export function summarizeTimeline(
  fetch: (options: AgentTimelineFetchOptions) => AgentTimelineFetchResult,
): TimelineSummary {
  const summary = new TimelineSummaryBuilder();
  let cursor: AgentTimelineFetchOptions["cursor"];
  for (;;) {
    const page = fetch({ direction: cursor ? "before" : "tail", cursor, limit: HISTORY_PAGE_SIZE });
    for (const row of page.rows) {
      const { item } = row;
      if (item.type === "user_message" || item.type === "assistant_message") {
        summary.message(item.type, row.timestamp, () => messagePreview([item.text]));
      }
    }
    if (summary.hasReply || !page.hasOlder || page.startSeq === null) break;
    if (cursor && page.startSeq >= cursor.seq)
      throw new Error("History timeline cursor did not advance");
    cursor = { epoch: page.epoch, seq: page.startSeq };
  }
  const tab = fetch({ direction: "tail", limit: TAB_PAGE_SIZE }).rows;
  const latest = tab.findLast(
    ({ item }) => item.type === "user_message" || item.type === "assistant_message",
  );
  return summary.finish(
    latest?.item.type === "assistant_message" ? Date.parse(tab.at(-1)!.timestamp) : null,
  );
}

export function projectTimelineSummary(
  view: TimelineSummary | null,
  snapshot: { lastUserMessageAt: string | null; status: string; activeTurn?: unknown },
) {
  const summary = view ?? new TimelineSummaryBuilder().finish(null);
  const time = snapshot.lastUserMessageAt ? Date.parse(snapshot.lastUserMessageAt) : NaN;
  const lastUserAt = Number.isFinite(time) ? time : null;
  const completed =
    !snapshot.activeTurn && (snapshot.status === "idle" || snapshot.status === "closed");
  return {
    ...summary,
    lastUserAt,
    lastRequestAt:
      lastUserAt !== null && (summary.lastRequestAt === null || lastUserAt > summary.lastRequestAt)
        ? lastUserAt
        : summary.lastRequestAt,
    completedAt:
      completed &&
      summary.completedAt !== null &&
      (lastUserAt === null || summary.completedAt >= lastUserAt)
        ? summary.completedAt
        : null,
  };
}
