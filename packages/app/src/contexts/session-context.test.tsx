/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";
import { SessionProvider } from "./session-context";

const host = vi.hoisted(() => ({
  connected: true,
  createViewedTimelineOwner: vi.fn(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ createViewedTimelineOwner: host.createViewedTimelineOwner }),
  useHostRuntimeIsConnected: () => host.connected,
}));
vi.mock("@/hooks/use-client-activity", () => ({ useClientActivity: () => {} }));
vi.mock("@/push-notifications", () => ({ startPushNotifications: () => {} }));
vi.mock("@/contexts/voice-context", () => ({
  useVoiceRuntimeOptional: () => null,
  useVoiceAudioEngineOptional: () => null,
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => null }));
vi.mock("@/stores/workspace-layout-store", () => ({
  observeOpenWorkspaceAgentIds: () => () => {},
}));

function makeOwner() {
  return { setConnected: vi.fn(), setActive: vi.fn(), dispose: vi.fn() };
}

function makeClient() {
  return {
    on: () => () => {},
    observeEvents: () => ({
      subscribe: () => () => {},
      release: async () => {},
    }),
  } as unknown as DaemonClient;
}

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession("host");
  host.connected = true;
  vi.unstubAllGlobals();
});

it("connects the replacement timeline owner when the host stays online", () => {
  vi.stubGlobal("React", React);
  const first = makeOwner();
  const replacement = makeOwner();
  host.createViewedTimelineOwner.mockReturnValueOnce(first).mockReturnValueOnce(replacement);
  const session = (client: DaemonClient) => (
    <SessionProvider serverId="host" client={client}>
      {null}
    </SessionProvider>
  );
  const client = makeClient();
  useSessionStore.getState().initializeSession("host", client);
  const view = render(session(client));
  expect(first.setConnected).toHaveBeenCalledWith(true);
  const nextClient = makeClient();
  view.rerender(session(nextClient));
  expect(first.dispose).toHaveBeenCalledTimes(1);
  expect(replacement.setConnected).toHaveBeenCalledWith(true);
  host.connected = false;
  view.rerender(session(nextClient));
  expect(replacement.setConnected).toHaveBeenLastCalledWith(false);
  expect(host.createViewedTimelineOwner).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(replacement.dispose).toHaveBeenCalledTimes(1);
});
