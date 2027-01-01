import { useEffect, useState } from "react";
import { useSessionStore, type Agent, type SessionState } from "@/stores/session-store";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { StreamItem } from "@/types/stream";
import { hasActiveMessageSubmission } from "@/composer/submission/model";
import { deriveStreamTurnTiming } from "@/timeline/turn-time";
import { describeErrorForLog } from "@/utils/error-messages";

const EMPTY_ITEMS: StreamItem[] = [];
interface HistoryCompletion {
  lastUserAt: number | null;
  completedAt: number | null;
}
type TimelineClient = Pick<DaemonClient, "fetchAgentTimeline"> &
  Partial<Pick<DaemonClient, "fetchAgentTimelineSummary">>;
// Every new request time of every restored tab adds a key, so the per-connection cache
// keeps only the most recently asked ones. A dropped key costs one repeated lookup.
const HISTORY_REQUEST_LIMIT = 256;
const historyRequests = new WeakMap<TimelineClient, Map<string, Promise<HistoryCompletion>>>();
const streamCompletions = new WeakMap<StreamItem[], WeakMap<StreamItem[], number | null>>();

function getStreamCompletedAt(tail: StreamItem[], head: StreamItem[]): number | null {
  let byHead = streamCompletions.get(tail);
  const previous = byHead?.get(head);
  if (previous !== undefined) return previous;
  if (!byHead) {
    byHead = new WeakMap();
    streamCompletions.set(tail, byHead);
  }
  const timings = deriveStreamTurnTiming({
    isTurnActive: false,
    activeTurnStartedAt: null,
    tail,
    head,
  });
  let latest: number | null = null;
  for (const timing of timings.byItemId.values()) {
    const time = timing.completedAt.getTime();
    if (latest === null || time > latest) latest = time;
  }
  byHead.set(head, latest);
  return latest;
}

export function fetchAgentTabCompletedAt(
  client: TimelineClient,
  agentId: string,
  lastUserAt: number | null,
  generation: number,
  supportsSummary?: boolean,
): Promise<HistoryCompletion> {
  let requests = historyRequests.get(client);
  if (!requests) {
    requests = new Map();
    historyRequests.set(client, requests);
  }
  const key = JSON.stringify([agentId, lastUserAt, generation, supportsSummary]);
  const previous = requests.get(key);
  if (previous) {
    requests.delete(key);
    requests.set(key, previous);
    return previous;
  }
  async function readCompletion(): Promise<HistoryCompletion> {
    if (client.fetchAgentTimelineSummary) {
      const summary = await client.fetchAgentTimelineSummary(agentId);
      // Until the daemon is upgraded use only completion times already in the stream.
      return {
        lastUserAt,
        completedAt: summary && summary.lastUserAt === lastUserAt ? summary.completedAt : null,
      };
    }
    const page = await client.fetchAgentTimeline(agentId, {
      direction: "tail",
      limit: 10,
      projection: "canonical",
      mergeWindow: true,
    });
    const snapshot = page.agent;
    const result: HistoryCompletion = { lastUserAt, completedAt: null };
    if (
      !snapshot ||
      (snapshot.status !== "idle" && snapshot.status !== "closed") ||
      snapshot.activeTurn ||
      (snapshot.lastUserMessageAt ? Date.parse(snapshot.lastUserMessageAt) : null) !== lastUserAt
    )
      return result;
    let hasResponse = false;
    for (const entry of page.entries) {
      if (entry.item.type === "user_message") hasResponse = false;
      if (entry.item.type === "assistant_message") hasResponse = true;
      result.completedAt = Date.parse(entry.timestamp);
    }
    if (
      !hasResponse ||
      (result.completedAt !== null && lastUserAt !== null && result.completedAt < lastUserAt)
    )
      result.completedAt = null;
    return result;
  }
  const request = readCompletion().catch((error: unknown) => {
    console.warn(
      "[agent-tab-completion] Recent response lookup failed",
      `agentId=${agentId} ${describeErrorForLog(error)}`,
    );
    return { lastUserAt, completedAt: null };
  });
  requests.set(key, request);
  if (requests.size > HISTORY_REQUEST_LIMIT) {
    const oldest = requests.keys().next();
    if (!oldest.done) requests.delete(oldest.value);
  }
  return request;
}

export function useAgentTabCompletedAt(serverId: string, agentId: string | null): number | null {
  const [history, setHistory] = useState<{ key: string; value: HistoryCompletion } | null>(null);
  const generation = useSessionStore((state) => state.sessions[serverId]?.clientGeneration ?? 0);
  const supportsSummary = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentTimelineSummary === true,
  );
  const historyKey = JSON.stringify([serverId, agentId, generation, supportsSummary]);
  const completedAt = useSessionStore((state) =>
    agentId
      ? selectAgentTabCompletedAt(
          state.sessions[serverId],
          agentId,
          history?.key === historyKey ? history.value : null,
        )
      : null,
  );
  const agent = useSessionStore((state) =>
    agentId
      ? (state.sessions[serverId]?.agents.get(agentId) ??
        state.sessions[serverId]?.agentDetails.get(agentId))
      : undefined,
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client);
  const lastUserAt = agent?.lastUserMessageAt?.getTime() ?? null;
  const pendingSubmission = useSessionStore((state) =>
    agentId
      ? hasActiveMessageSubmission(state.sessions[serverId]?.messageSubmissions.get(agentId))
      : false,
  );
  const eligible = canShowCompletion(agent, pendingSubmission);
  useEffect(() => {
    if (!agentId || !client || completedAt !== null || !eligible) return;
    let cancelled = false;
    void (async () => {
      const value = await fetchAgentTabCompletedAt(
        client,
        agentId,
        lastUserAt,
        generation,
        supportsSummary,
      );
      if (!cancelled) setHistory({ key: historyKey, value });
    })();
    return () => {
      cancelled = true;
    };
  }, [agentId, client, completedAt, eligible, generation, historyKey, lastUserAt, supportsSummary]);
  return completedAt;
}

function canShowCompletion(agent: Agent | undefined, pendingSubmission: boolean): agent is Agent {
  return (
    !!agent &&
    !pendingSubmission &&
    (agent.status === "idle" || agent.status === "closed") &&
    agent.turn.phase === "idle" &&
    agent.pendingPermissions.length === 0 &&
    agent.attentionReason !== "error" &&
    agent.attentionReason !== "permission"
  );
}

export function selectAgentTabCompletedAt(
  session:
    | Pick<
        SessionState,
        "agents" | "agentDetails" | "agentStreamTail" | "agentStreamHead" | "messageSubmissions"
      >
    | undefined,
  agentId: string,
  history: HistoryCompletion | null = null,
): number | null {
  if (!session) return null;
  const agent = session.agents.get(agentId) ?? session.agentDetails.get(agentId);
  if (
    !canShowCompletion(agent, hasActiveMessageSubmission(session.messageSubmissions.get(agentId)))
  )
    return null;
  const streamed = getStreamCompletedAt(
    session.agentStreamTail.get(agentId) ?? EMPTY_ITEMS,
    session.agentStreamHead.get(agentId) ?? EMPTY_ITEMS,
  );
  const lastUserAt = agent.lastUserMessageAt?.getTime() ?? null;
  if (streamed !== null && (lastUserAt === null || streamed >= lastUserAt)) return streamed;
  if (!history || history.lastUserAt !== lastUserAt || history.completedAt === null) return null;
  return lastUserAt === null || history.completedAt >= lastUserAt ? history.completedAt : null;
}
