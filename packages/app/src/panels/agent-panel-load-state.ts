import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useMemo, useState } from "react";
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
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const request = useMemo(
    () => (client && agentId ? { client, serverId, agentId, attempt } : null),
    [client, serverId, agentId, attempt],
  );
  const [outcome, setOutcome] = useState<{
    request: NonNullable<typeof request>;
    state: AgentScreenMissingState;
  } | null>(null);

  useEffect(() => {
    if (!request) {
      setOutcome(null);
      return;
    }
    let current = true;
    request.client
      .fetchAgent({ agentId: request.agentId })
      .then((result) => {
        if (!current) return;
        if (!result) {
          setOutcome({
            request,
            state: { kind: "not_found", message: `Agent not found: ${request.agentId}` },
          });
          return;
        }
        onFound({ serverId: request.serverId, result });
        return setOutcome({ request, state: { kind: "idle" } });
      })
      .catch((error: unknown) => {
        if (current)
          setOutcome({ request, state: { kind: "error", message: toErrorMessage(error) } });
      });
    return () => {
      current = false;
    };
  }, [request, onFound]);

  let state: AgentScreenMissingState = { kind: "idle" };
  if (request) state = outcome?.request === request ? outcome.state : { kind: "resolving" };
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
