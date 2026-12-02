import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
import type { AgentScreenMissingState } from "@/hooks/use-agent-screen-state-machine";

type AgentDetail = NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>;

export function useMissingAgentLookup(input: {
  client: Pick<DaemonClient, "fetchAgent"> | null;
  serverId: string;
  agentId: string | undefined;
  onFound: (input: { serverId: string; result: AgentDetail }) => void;
}) {
  const { client, serverId, agentId, onFound } = input;
  const runtime = client && agentId ? getHostRuntimeStore() : null;
  const subscribe = useCallback(
    (listener: () => void) => runtime?.subscribe(serverId, listener) ?? (() => {}),
    [runtime, serverId],
  );
  const readEpoch = useCallback(() => {
    const snapshot = runtime?.getSnapshot(serverId);
    return snapshot?.connectionStatus === "online" && snapshot.client === client
      ? snapshot.connectionEpoch
      : null;
  }, [runtime, serverId, client]);
  const epoch = useSyncExternalStore(subscribe, readEpoch, readEpoch);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const request = useMemo(
    () =>
      client && agentId && epoch !== null
        ? { client, serverId, agentId, attempt, epoch, key: Symbol() }
        : null,
    [client, serverId, agentId, attempt, epoch],
  );
  const [outcome, setOutcome] = useState<{
    key: symbol;
    state: AgentScreenMissingState;
  } | null>(null);

  useEffect(() => {
    if (!request) return;
    let current = true;
    // A reconnect can precede React's effect cleanup, including on a retained pane.
    const isCurrent = () => current && readEpoch() === request.epoch;
    request.client
      .fetchAgent({ agentId: request.agentId })
      .then((result) => {
        if (!isCurrent()) return;
        if (!result) {
          setOutcome({
            key: request.key,
            state: {
              kind: "not_found",
              message: `Agent not found: ${request.agentId}`,
            },
          });
          return;
        }
        onFound({ serverId: request.serverId, result });
        return setOutcome({ key: request.key, state: { kind: "idle" } });
      })
      .catch((error: unknown) => {
        if (isCurrent())
          setOutcome({
            key: request.key,
            state: { kind: "error", message: toErrorMessage(error) },
          });
      });
    return () => {
      current = false;
    };
  }, [request, onFound, readEpoch]);

  let state: AgentScreenMissingState = { kind: "idle" };
  if (request) state = outcome?.key === request.key ? outcome.state : { kind: "resolving" };
  return { state, retry };
}

export function clearHistorySyncErrorAfterSuccessfulSync(
  state: AgentScreenMissingState,
): AgentScreenMissingState {
  if (state.kind === "error") {
    return { kind: "idle" };
  }
  return state;
}

// The daemon wraps a plugin's refusal this way (server/plugins/runtime.ts). What follows the
// wrapper is the plugin's own sentence for the user, such as a quota notice with its reset time.
const PLUGIN_REFUSAL_WRAPPER = /^Plugin \S+ before \S+ failed: /;

/** Why the sync-error banner is showing, or null when the daemon gave no reason. */
export function resolveTimelineSyncErrorReason(input: {
  missingAgentState: AgentScreenMissingState;
  timelineError: string | null;
}): string | null {
  const reported =
    input.missingAgentState.kind === "error"
      ? input.missingAgentState.message
      : input.timelineError;
  if (!reported) return null;
  const reason = reported.replace(PLUGIN_REFUSAL_WRAPPER, "").trim();
  return reason.length > 0 ? reason : null;
}
