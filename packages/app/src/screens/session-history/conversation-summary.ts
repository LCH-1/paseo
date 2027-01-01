import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { StreamItem } from "@/types/stream";

export interface ConversationSummary {
  lastRequestAt: number | null;
  lastResponseAt: number | null;
  previewAt: number | null;
  preview: string;
  /** An older daemon cannot supply an authoritative preview. */
  metadataOnly?: true;
}

export const EMPTY_CONVERSATION: ConversationSummary = {
  lastRequestAt: null,
  lastResponseAt: null,
  previewAt: null,
  preview: "",
};

export function mergeConversationSummaries(
  ...summaries: ConversationSummary[]
): ConversationSummary {
  const result = { ...EMPTY_CONVERSATION };
  for (const summary of summaries) {
    if (
      summary.lastRequestAt !== null &&
      (result.lastRequestAt === null || summary.lastRequestAt > result.lastRequestAt)
    )
      result.lastRequestAt = summary.lastRequestAt;
    if (
      summary.lastResponseAt !== null &&
      (result.lastResponseAt === null || summary.lastResponseAt > result.lastResponseAt)
    )
      result.lastResponseAt = summary.lastResponseAt;
    if (
      summary.previewAt !== null &&
      (result.previewAt === null || summary.previewAt >= result.previewAt)
    ) {
      result.previewAt = summary.previewAt;
      result.preview = summary.preview;
    }
  }
  if (!result.preview && summaries.some((item) => item.metadataOnly)) result.metadataOnly = true;
  return result;
}

function messageSummary(kind: string, timestamp: number, text: string): ConversationSummary {
  if (!Number.isFinite(timestamp) || (kind !== "user_message" && kind !== "assistant_message"))
    return EMPTY_CONVERSATION;
  return {
    lastRequestAt: kind === "user_message" ? timestamp : null,
    lastResponseAt: kind === "assistant_message" ? timestamp : null,
    previewAt: timestamp,
    preview: previewText(text),
  };
}

function previewText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

const streamSummaries = new WeakMap<readonly StreamItem[], ConversationSummary>();
export function summarizeStream(items: readonly StreamItem[] | undefined): ConversationSummary {
  if (!items) return EMPTY_CONVERSATION;
  const cached = streamSummaries.get(items);
  if (cached) return cached;
  const summary = { ...EMPTY_CONVERSATION };
  let latestText = "";
  for (const item of items) {
    if (item.kind !== "user_message" && item.kind !== "assistant_message") continue;
    const timestamp = item.timestamp.getTime();
    if (!Number.isFinite(timestamp)) continue;
    const field = item.kind === "user_message" ? "lastRequestAt" : "lastResponseAt";
    if (summary[field] === null || timestamp > summary[field]) summary[field] = timestamp;
    if (summary.previewAt === null || timestamp >= summary.previewAt) {
      summary.previewAt = timestamp;
      latestText = item.text;
    }
  }
  summary.preview = previewText(latestText);
  const result = summary.previewAt === null ? EMPTY_CONVERSATION : summary;
  streamSummaries.set(items, result);
  return result;
}

// Limit each client separately. A slow or retiring connection must not occupy
// another host's slots. A long trace rejoins the queue after each page.
interface HistoryQueue {
  active: number;
  pending: Set<() => void>;
}
const historyQueues = new WeakMap<object, HistoryQueue>();

async function withHistorySlot<T>(
  client: object,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new Error("History conversation lookup cancelled");
  let queue = historyQueues.get(client);
  if (!queue) {
    queue = { active: 0, pending: new Set() };
    historyQueues.set(client, queue);
  }
  const { pending } = queue;
  if (queue.active < 4) {
    queue.active++;
  } else {
    await new Promise<void>((resolve, reject) => {
      function resume() {
        signal?.removeEventListener("abort", cancel);
        resolve();
      }
      function cancel() {
        pending.delete(resume);
        reject(new Error("History conversation lookup cancelled"));
      }
      pending.add(resume);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    if (signal?.aborted) throw new Error("History conversation lookup cancelled");
    return await run();
  } finally {
    const next = pending.values().next().value;
    if (next) {
      pending.delete(next);
      next();
    } else {
      queue.active--;
    }
  }
}

export async function fetchConversationSummary(
  client: Pick<DaemonClient, "fetchAgentTimeline"> &
    Partial<Pick<DaemonClient, "fetchAgentTimelineSummary">>,
  agentId: string,
  signal?: AbortSignal,
): Promise<ConversationSummary> {
  if (client.fetchAgentTimelineSummary) {
    if (signal?.aborted) throw new Error("History conversation lookup cancelled");
    const summary = await withHistorySlot(client, signal, () =>
      client.fetchAgentTimelineSummary!(agentId, { signal }),
    );
    if (signal?.aborted) throw new Error("History conversation lookup cancelled");
    // A limit of one row can still expand to a whole tool span. Use local information
    // until the user opens the conversation or the daemon starts offering summaries.
    if (!summary) return { ...EMPTY_CONVERSATION, metadataOnly: true };
    const { lastRequestAt, lastResponseAt, previewAt, preview } = summary;
    return { lastRequestAt, lastResponseAt, previewAt, preview };
  }
  return fetchLegacySummary(client, agentId, signal);
}

// Only older client adapters lack the method. A current client never fetches pages for a list.
async function fetchLegacySummary(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  signal?: AbortSignal,
): Promise<ConversationSummary> {
  let result = EMPTY_CONVERSATION;
  let cursor: { epoch: string; seq: number } | undefined;
  const visited = new Set<string>();
  for (;;) {
    const page = await withHistorySlot(client, signal, () =>
      client.fetchAgentTimeline(agentId, {
        signal,
        direction: cursor ? "before" : "tail",
        ...(cursor ? { cursor } : {}),
        limit: 32,
        projection: "canonical",
        mergeWindow: true,
      }),
    );
    if (signal?.aborted) throw new Error("History conversation lookup cancelled");
    if (page.agent?.lastUserMessageAt)
      result = mergeConversationSummaries(result, {
        ...EMPTY_CONVERSATION,
        lastRequestAt: Date.parse(page.agent.lastUserMessageAt),
      });
    for (const entry of page.entries) {
      if (entry.item.type === "user_message" || entry.item.type === "assistant_message")
        result = mergeConversationSummaries(
          result,
          messageSummary(entry.item.type, Date.parse(entry.timestamp), entry.item.text),
        );
    }
    if (result.lastResponseAt !== null || !page.hasOlder || !page.startCursor) return result;
    const key = JSON.stringify(page.startCursor);
    if (visited.has(key)) throw new Error("History timeline cursor did not advance");
    visited.add(key);
    cursor = page.startCursor;
  }
}

export function compareLastResponse(
  a: { summary: ConversationSummary; agent: { serverId: string; id: string } },
  b: { summary: ConversationSummary; agent: { serverId: string; id: string } },
): number {
  return (
    (b.summary.lastResponseAt ?? -Infinity) - (a.summary.lastResponseAt ?? -Infinity) ||
    JSON.stringify([a.agent.serverId, a.agent.id]).localeCompare(
      JSON.stringify([b.agent.serverId, b.agent.id]),
    )
  );
}

export function compareHistoryRows(
  a: Parameters<typeof compareLastResponse>[0] & { isWorking: boolean },
  b: Parameters<typeof compareLastResponse>[1] & { isWorking: boolean },
): number {
  if (a.isWorking !== b.isWorking) return a.isWorking ? -1 : 1;
  if (a.isWorking) {
    const requestOrder =
      (b.summary.lastRequestAt ?? -Infinity) - (a.summary.lastRequestAt ?? -Infinity);
    if (requestOrder) return requestOrder;
  }
  return compareLastResponse(a, b);
}
