import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  EMPTY_CONVERSATION,
  compareLastResponse,
  compareHistoryRows,
  fetchConversationSummary,
  mergeConversationSummaries,
  summarizeStream,
} from "./conversation-summary";

it("does not load a conversation body for a host without the summary feature", async () => {
  const host = {
    fetchAgentTimelineSummary: vi.fn().mockResolvedValue(null),
    fetchAgentTimeline: vi.fn(),
  };
  const unready = await fetchConversationSummary(host, "unsupported");
  expect(unready).toEqual({ ...EMPTY_CONVERSATION, metadataOnly: true });
  expect(host.fetchAgentTimeline).not.toHaveBeenCalled();
});

it("reads only a summary even for a long conversation and never retries by fetching a body", async () => {
  const data = { lastRequestAt: 1, lastResponseAt: 20, previewAt: 20, preview: "short" };
  const signal = new AbortController().signal;
  const fetchAgentTimelineSummary = vi
    .fn()
    .mockResolvedValueOnce({ ...data, completedAt: 29, lastUserAt: 1 })
    .mockRejectedValueOnce(new Error("offline"));
  const host = { fetchAgentTimeline: vi.fn(), fetchAgentTimelineSummary };
  expect(await fetchConversationSummary(host, "long", signal)).toEqual(data);
  expect(fetchAgentTimelineSummary).toHaveBeenCalledWith("long", { signal });
  await expect(fetchConversationSummary(host, "long", signal)).rejects.toThrow("offline");
  expect(host.fetchAgentTimeline).not.toHaveBeenCalled();
});

it("lets a second host read a summary while four legacy pages on the first host wait", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = {
    fetchAgentTimeline: vi.fn(async () => {
      await wait;
      return page([]);
    }),
  };
  const jobs = Array.from({ length: 5 }, (_, n) =>
    fetchConversationSummary(
      first as unknown as Pick<DaemonClient, "fetchAgentTimeline">,
      String(n),
    ),
  );
  const summary = { lastRequestAt: 1, lastResponseAt: 2, previewAt: 2, preview: "ready" };
  const second = {
    fetchAgentTimelineSummary: vi.fn().mockResolvedValue(summary),
    fetchAgentTimeline: vi.fn(),
  };
  const next = fetchConversationSummary(second, "second");
  try {
    expect(first.fetchAgentTimeline).toHaveBeenCalledTimes(4);
    expect(second.fetchAgentTimelineSummary).toHaveBeenCalledTimes(1);
    expect(await next).toEqual(summary);
    expect(second.fetchAgentTimeline).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all([...jobs, next]);
  }
  expect(first.fetchAgentTimeline).toHaveBeenCalledTimes(5);
});

it("drops cancelled waiters and returns all four slots after transport failures", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const host = {
    fetchAgentTimelineSummary: vi.fn(async () => {
      await wait;
      throw new Error("offline");
    }),
    fetchAgentTimeline: vi.fn(),
  };
  const jobs = Array.from({ length: 4 }, (_, n) => fetchConversationSummary(host, String(n)));
  const controller = new AbortController();
  const cancelled = fetchConversationSummary(host, "cancelled", controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toThrow("cancelled");
  const queued = fetchConversationSummary(host, "next");
  expect(host.fetchAgentTimelineSummary).toHaveBeenCalledTimes(4);
  release();
  const outcomes = await Promise.allSettled([...jobs, queued]);
  expect(outcomes.every((result) => result.status === "rejected")).toBe(true);
  expect(host.fetchAgentTimelineSummary).toHaveBeenCalledTimes(5);
  expect(host.fetchAgentTimelineSummary).toHaveBeenLastCalledWith("next", { signal: undefined });
  expect(host.fetchAgentTimeline).not.toHaveBeenCalled();
});

const request = "2026-10-26T00:00:00Z";
const response = "2026-10-26T00:01:00Z";
const nextRequest = "2026-10-26T00:02:00Z";
function page(entries: { type: string; text?: string; at: string }[], hasOlder = false, seq = 10) {
  return {
    agent: { lastUserMessageAt: nextRequest },
    entries: entries.map(({ type, text, at }) => ({ item: { type, text }, timestamp: at })),
    hasOlder,
    startCursor: { epoch: "e", seq },
  };
}
function client(...pages: ReturnType<typeof page>[]) {
  const fetchAgentTimeline = vi.fn();
  for (const value of pages) fetchAgentTimeline.mockResolvedValueOnce(value);
  return { fetchAgentTimeline } as unknown as Pick<DaemonClient, "fetchAgentTimeline">;
}

describe("history conversation metadata", () => {
  it("puts running tasks first by request time, then finished tasks by response time", () => {
    const row = (
      id: string,
      working: boolean,
      requestAt: number | null,
      responseAt: number | null,
    ) => ({
      agent: { id, serverId: "h" },
      isWorking: working,
      summary: { ...EMPTY_CONVERSATION, lastRequestAt: requestAt, lastResponseAt: responseAt },
    });
    const runningOld = row("running-old", true, 10, 99);
    const runningNew = row("running-new", true, 20, 5);
    const completedNew = row("done-new", false, 40, 100);
    const completedOld = row("done-old", false, 80, 50);
    const unknown = row("no-response", false, 200, null);
    expect(
      [completedOld, unknown, runningOld, completedNew, runningNew]
        .sort(compareHistoryRows)
        .map((r) => r.agent.id),
    ).toEqual(["running-new", "running-old", "done-new", "done-old", "no-response"]);
    expect(
      [{ ...runningNew, isWorking: false }, completedNew, runningOld]
        .sort(compareHistoryRows)
        .map((r) => r.agent.id),
    ).toEqual(["running-old", "done-new", "running-new"]);
  });
  it("separates the last request and response while showing the latest conversation excerpt", async () => {
    const c = client(
      page([
        { type: "assistant_message", text: "previous response", at: response },
        { type: "user_message", text: "new\n request", at: nextRequest },
        { type: "tool_call", text: "must never show tools", at: "2026-10-26T00:03:00Z" },
      ]),
    );
    expect(await fetchConversationSummary(c, "a")).toEqual({
      lastRequestAt: Date.parse(nextRequest),
      lastResponseAt: Date.parse(response),
      previewAt: Date.parse(nextRequest),
      preview: "new request",
    });
    expect(c.fetchAgentTimeline).toHaveBeenCalledTimes(1);
  });
  it("pages past long tool sequences until it finds the actual last response", async () => {
    const c = client(
      page([{ type: "tool_call", at: nextRequest }], true, 40),
      page(
        [
          { type: "user_message", text: "first", at: request },
          { type: "assistant_message", text: "answer", at: response },
        ],
        true,
        8,
      ),
    );
    expect((await fetchConversationSummary(c, "a")).lastResponseAt).toBe(Date.parse(response));
    expect(c.fetchAgentTimeline).toHaveBeenNthCalledWith(
      2,
      "a",
      expect.objectContaining({ direction: "before", cursor: { epoch: "e", seq: 40 } }),
    );
  });
  it("does not manufacture a response timestamp for a request-only conversation", async () => {
    expect(
      (
        await fetchConversationSummary(
          client(page([{ type: "user_message", text: "request", at: request }])),
          "a",
        )
      ).lastResponseAt,
    ).toBeNull();
  });
  it("merges newer live messages and bounds previews without replacing valid older response metadata", () => {
    const old = { ...EMPTY_CONVERSATION, lastResponseAt: Date.parse(response) };
    const live = summarizeStream([
      { kind: "user_message", id: "u", timestamp: new Date(nextRequest), text: "가".repeat(500) },
    ]);
    const result = mergeConversationSummaries(old, live);
    expect(result.lastResponseAt).toBe(Date.parse(response));
    expect(result.lastRequestAt).toBe(Date.parse(nextRequest));
    expect(result.preview).toHaveLength(240);
  });
  it("sorts by actual response time and leaves conversations without responses last", () => {
    const rows = [null, Date.parse(response), Date.parse(request)].map((at, index) => ({
      agent: { serverId: "h", id: String(index) },
      summary: { ...EMPTY_CONVERSATION, lastResponseAt: at },
    }));
    expect(rows.sort(compareLastResponse).map((row) => row.agent.id)).toEqual(["1", "2", "0"]);
  });

  it("takes the latest preview across out-of-order rows and keeps the last row at the same time", () => {
    expect(
      summarizeStream([
        { kind: "assistant_message", id: "r", timestamp: new Date(response), text: "response" },
        { kind: "assistant_message", id: "old", timestamp: new Date(request), text: "older" },
        { kind: "user_message", id: "u", timestamp: new Date(response), text: "same\n time" },
      ]),
    ).toEqual({
      lastRequestAt: Date.parse(response),
      lastResponseAt: Date.parse(response),
      previewAt: Date.parse(response),
      preview: "same time",
    });
  });
  it("stops paging if a server repeats its cursor", async () => {
    await expect(
      fetchConversationSummary(client(page([], true), page([], true)), "a"),
    ).rejects.toThrow("cursor did not advance");
  });
  it("does not issue a queued lookup after leaving the screen", async () => {
    const controller = new AbortController();
    controller.abort();
    const c = client();
    await expect(fetchConversationSummary(c, "a", controller.signal)).rejects.toThrow("cancelled");
    expect(c.fetchAgentTimeline).not.toHaveBeenCalled();
  });
  it("ignores a final page received after the history screen closed", async () => {
    const controller = new AbortController();
    const c = client(page([{ type: "assistant_message", text: "answer", at: response }]));
    const pending = fetchConversationSummary(c, "a", controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(c.fetchAgentTimeline).toHaveBeenCalledTimes(1);
  });
});
