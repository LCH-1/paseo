import { describe, expect, test } from "vitest";

import type {
  AgentCapabilityFlags,
  AgentHistoryStages,
  AgentPromptInput,
  AgentSession,
  AgentStreamEvent,
  AgentRuntimeInfo,
  AgentUsageSession,
  SteerActiveTurnOptions,
  SteerResult,
  ImportedTimelineEntry,
} from "./agent-sdk-types.js";
import { wrapSessionProvider } from "./provider-registry.js";

type OptionalAgentSessionMethodName = {
  [K in keyof AgentSession]-?: undefined extends AgentSession[K]
    ? NonNullable<AgentSession[K]> extends (...args: never[]) => unknown
      ? K
      : never
    : never;
}[keyof AgentSession];

const OPTIONAL_AGENT_SESSION_METHOD_NAMES = [
  "usageSession",
  "steerActiveTurn",
  "streamHistoryTimelineFirst",
  "listCommands",
  "setModel",
  "setThinkingOption",
  "applyOptions",
  "revertConversation",
  "revertFiles",
  "revertBoth",
  "tryHandleOutOfBand",
  "getRunningBackgroundWorkIds",
  "releaseIdleRuntime",
  "prewarmRuntime",
  "releasePrewarmedRuntime",
] as const satisfies readonly OptionalAgentSessionMethodName[];

type MissingOptionalAgentSessionMethod = Exclude<
  OptionalAgentSessionMethodName,
  (typeof OPTIONAL_AGENT_SESSION_METHOD_NAMES)[number]
>;

const _allOptionalAgentSessionMethodsAreCovered: MissingOptionalAgentSessionMethod extends never
  ? true
  : never = true;

const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: true,
};

const RUNTIME_INFO: AgentRuntimeInfo = {
  provider: "claude",
  sessionId: "session-1",
};

const USAGE_SESSION: AgentUsageSession = {
  provider: "claude",
  env: {},
  sessionKey: "usage-1",
};

// What the provider reads for each stage, still labeled with the provider's own id.
const HISTORY_TIMELINE: AgentStreamEvent[] = [
  {
    type: "timeline",
    provider: "claude",
    item: { type: "user_message", text: "Find the bug", messageId: "user-1" },
    timestamp: "2026-11-01T00:00:00.000Z",
  },
  {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", text: "Looking", messageId: "assistant-1" },
    turnId: "turn-1",
    timestamp: "2026-11-01T00:00:01.000Z",
  },
];

const HISTORY_REST: AgentStreamEvent[] = [
  {
    type: "provider_subagent",
    provider: "claude",
    event: { type: "upsert", id: "sub-1", title: "Explore", status: "completed" },
  },
  {
    type: "provider_subagent",
    provider: "claude",
    event: { type: "timeline", id: "sub-1", item: { type: "assistant_message", text: "Found" } },
  },
];

function underProvider(provider: string, events: AgentStreamEvent[]): AgentStreamEvent[] {
  return events.map((event) => ({ ...event, provider }));
}

class FakeSession implements AgentSession {
  readonly provider = "claude";
  id = "session-1";
  capabilities = CAPABILITIES;
  initialTimeline: ImportedTimelineEntry[] = [
    { item: { type: "assistant_message", messageId: "initial", text: "Provider setup" } },
  ];
  readonly steers: Array<{ prompt: AgentPromptInput; options: SteerActiveTurnOptions }> = [];
  readonly features = [];
  readonly recordedCalls: string[] = [];
  /** The stage each history event was read from, in read order. */
  readonly historyStageReads: string[] = [];
  historyRestFailure: Error | null = null;

  usageSession() {
    this.recordedCalls.push("usageSession");
    return USAGE_SESSION;
  }

  async run() {
    this.recordedCalls.push("run");
    return { sessionId: "session-1", finalText: "", timeline: [] };
  }

  async startTurn() {
    this.recordedCalls.push("startTurn");
    return { turnId: "turn-1" };
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    this.recordedCalls.push("steerActiveTurn");
    this.steers.push({ prompt, options });
    return { status: "accepted" };
  }

  subscribe(_callback: (event: AgentStreamEvent) => void) {
    this.recordedCalls.push("subscribe");
    return () => {};
  }

  async *streamHistory() {
    this.recordedCalls.push("streamHistory");
    yield* emptyHistory();
  }

  streamHistoryTimelineFirst(): AgentHistoryStages {
    this.recordedCalls.push("streamHistoryTimelineFirst");
    return {
      timeline: this.readHistoryStage("timeline", HISTORY_TIMELINE),
      rest: this.readHistoryStage("rest", HISTORY_REST),
    };
  }

  private async *readHistoryStage(
    stage: "timeline" | "rest",
    events: AgentStreamEvent[],
  ): AsyncGenerator<AgentStreamEvent> {
    for (const event of events) {
      this.historyStageReads.push(stage);
      yield event;
    }
    if (stage === "rest" && this.historyRestFailure) throw this.historyRestFailure;
  }

  async getRuntimeInfo() {
    this.recordedCalls.push("getRuntimeInfo");
    return RUNTIME_INFO;
  }

  async getAvailableModes() {
    this.recordedCalls.push("getAvailableModes");
    return [];
  }

  async getCurrentMode() {
    this.recordedCalls.push("getCurrentMode");
    return null;
  }

  async setMode(_modeId: string) {
    this.recordedCalls.push("setMode");
  }

  getPendingPermissions() {
    this.recordedCalls.push("getPendingPermissions");
    return [];
  }

  async respondToPermission() {
    this.recordedCalls.push("respondToPermission");
  }

  describePersistence() {
    this.recordedCalls.push("describePersistence");
    return null;
  }

  getRunningBackgroundWorkIds() {
    this.recordedCalls.push("getRunningBackgroundWorkIds");
    return ["toolu_background"];
  }

  async interrupt() {
    this.recordedCalls.push("interrupt");
  }

  async close() {
    this.recordedCalls.push("close");
  }

  async releaseIdleRuntime(_idleForMs: number) {
    this.recordedCalls.push("releaseIdleRuntime");
    return true;
  }

  async prewarmRuntime() {
    this.recordedCalls.push("prewarmRuntime");
    return true;
  }

  async releasePrewarmedRuntime() {
    this.recordedCalls.push("releasePrewarmedRuntime");
    return false;
  }

  async listCommands() {
    this.recordedCalls.push("listCommands");
    return [];
  }

  async setModel() {
    this.recordedCalls.push("setModel");
  }

  async setThinkingOption() {
    this.recordedCalls.push("setThinkingOption");
  }

  async applyOptions() {
    this.recordedCalls.push("applyOptions");
  }

  async revertConversation() {
    this.recordedCalls.push("revertConversation");
  }

  async revertFiles() {
    this.recordedCalls.push("revertFiles");
  }

  async revertBoth() {
    this.recordedCalls.push("revertBoth");
  }

  tryHandleOutOfBand(_prompt: AgentPromptInput) {
    this.recordedCalls.push("tryHandleOutOfBand");
    return {
      run: async () => {
        this.recordedCalls.push("tryHandleOutOfBand.run");
      },
    };
  }
}

async function* emptyHistory(): AsyncGenerator<AgentStreamEvent> {
  for (const event of [] as AgentStreamEvent[]) {
    yield event;
  }
}

async function drainInto(
  events: AsyncGenerator<AgentStreamEvent>,
  into: AgentStreamEvent[],
): Promise<void> {
  for await (const event of events) into.push(event);
}

async function drain(events: AsyncGenerator<AgentStreamEvent>): Promise<AgentStreamEvent[]> {
  const drained: AgentStreamEvent[] = [];
  await drainInto(events, drained);
  return drained;
}

describe("wrapSessionProvider", () => {
  test("forwards every optional AgentSession method", async () => {
    const session = new FakeSession();
    const wrapped = wrapSessionProvider("custom-claude", session);

    for (const name of OPTIONAL_AGENT_SESSION_METHOD_NAMES) {
      expect(typeof wrapped[name], name).toBe("function");
    }
    expect(wrapped.usageSession?.()).toEqual(USAGE_SESSION);
    await wrapped.steerActiveTurn?.("follow-up", { expectedTurnId: "turn-1" });
    wrapped.streamHistoryTimelineFirst?.();
    await wrapped.listCommands?.();
    await wrapped.setModel?.("sonnet");
    await wrapped.setThinkingOption?.("high");
    await wrapped.applyOptions?.({ "feature-1": true });
    await wrapped.revertConversation?.({ messageId: "message-1" });
    await wrapped.revertFiles?.({ messageId: "message-1" });
    await wrapped.revertBoth?.({ messageId: "message-1" });
    const handler = wrapped.tryHandleOutOfBand?.("/compact");
    await handler?.run({ emit: () => {} });
    expect(wrapped.getRunningBackgroundWorkIds?.()).toEqual(["toolu_background"]);
    expect(await wrapped.releaseIdleRuntime?.(60_000)).toBe(true);
    await wrapped.prewarmRuntime?.();
    await wrapped.releasePrewarmedRuntime?.();

    expect(session.steers).toEqual([
      { prompt: "follow-up", options: { expectedTurnId: "turn-1" } },
    ]);
    expect(session.recordedCalls).toEqual([
      "usageSession",
      "steerActiveTurn",
      "streamHistoryTimelineFirst",
      "listCommands",
      "setModel",
      "setThinkingOption",
      "applyOptions",
      "revertConversation",
      "revertFiles",
      "revertBoth",
      "tryHandleOutOfBand",
      "tryHandleOutOfBand.run",
      "getRunningBackgroundWorkIds",
      "releaseIdleRuntime",
      "prewarmRuntime",
      "releasePrewarmedRuntime",
    ]);
  });

  test("forwards runtime prewarm and its release to the wrapped session", async () => {
    // Every daemon session is wrapped, so a dropped forward would silently disable prewarming
    // or leave a prewarmed process running until the agent closes.
    class PrewarmingSession extends FakeSession {
      readonly prewarmCalls: string[] = [];
      async prewarmRuntime(): Promise<boolean> {
        this.prewarmCalls.push("prewarmRuntime");
        return true;
      }
      async releasePrewarmedRuntime(): Promise<boolean> {
        this.prewarmCalls.push("releasePrewarmedRuntime");
        return false;
      }
    }
    const session = new PrewarmingSession();
    const wrapped = wrapSessionProvider("custom-claude", session);

    expect(await wrapped.prewarmRuntime?.()).toBe(true);
    expect(await wrapped.releasePrewarmedRuntime?.()).toBe(false);
    expect(session.prewarmCalls).toEqual(["prewarmRuntime", "releasePrewarmedRuntime"]);

    const plainSession: AgentSession = new FakeSession();
    plainSession.prewarmRuntime = undefined;
    plainSession.releasePrewarmedRuntime = undefined;
    const plain = wrapSessionProvider("custom-claude", plainSession);
    expect(plain.prewarmRuntime).toBeUndefined();
    expect(plain.releasePrewarmedRuntime).toBeUndefined();
  });

  test("forwards timeline-first history stage by stage under the wrapper's provider", async () => {
    const session = new FakeSession();
    const wrapped = wrapSessionProvider("custom-claude", session);

    const stages = wrapped.streamHistoryTimelineFirst?.();
    expect(stages).toBeDefined();
    const timeline = await drain(stages!.timeline);
    // The manager answers from the timeline before it reads the rest.
    expect(session.historyStageReads).toEqual(["timeline", "timeline"]);
    const rest = await drain(stages!.rest);

    // A derived provider's subagent events must seed under its own id, as streamHistory's do.
    expect(timeline).toEqual(underProvider("custom-claude", HISTORY_TIMELINE));
    expect(rest).toEqual(underProvider("custom-claude", HISTORY_REST));
    expect(session.historyStageReads).toEqual(["timeline", "timeline", "rest", "rest"]);
    expect(session.recordedCalls).toEqual(["streamHistoryTimelineFirst"]);
  });

  test("fails the rest of a timeline-first history when the provider's rest fails", async () => {
    const session = new FakeSession();
    const failure = new Error("Subagent transcript unreadable");
    session.historyRestFailure = failure;
    const stages = wrapSessionProvider("custom-claude", session).streamHistoryTimelineFirst!();

    expect(await drain(stages.timeline)).toEqual(underProvider("custom-claude", HISTORY_TIMELINE));
    const rest: AgentStreamEvent[] = [];
    // The manager drops the timeline it already answered with only when this rejects.
    await expect(drainInto(stages.rest, rest)).rejects.toBe(failure);
    expect(rest).toEqual(underProvider("custom-claude", HISTORY_REST));
  });

  test("leaves timeline-first history unavailable when the provider cannot split it", () => {
    const session: AgentSession = new FakeSession();
    session.streamHistoryTimelineFirst = undefined;
    expect(
      wrapSessionProvider("custom-claude", session).streamHistoryTimelineFirst,
    ).toBeUndefined();
  });

  test("keeps provider-owned session values live", () => {
    const session = new FakeSession();
    const wrapped = wrapSessionProvider("custom-claude", session);
    session.id = "session-2";
    session.capabilities = { ...CAPABILITIES, supportsMcpServers: false };
    expect(wrapped.id).toBe("session-2");
    expect(wrapped.capabilities).toEqual(session.capabilities);
    expect(wrapped.initialTimeline).toEqual(session.initialTimeline);
    session.steerActiveTurn = undefined;
    expect(wrapped.steerActiveTurn).toBeUndefined();
  });

  test("propagates steering failure without interrupting or replacing the turn", async () => {
    const error = new Error("Provider steer transport failed");
    class RejectingSession extends FakeSession {
      override async steerActiveTurn(): Promise<SteerResult> {
        throw error;
      }
    }
    const session = new RejectingSession();
    const wrapped = wrapSessionProvider("custom-claude", session);
    await expect(wrapped.steerActiveTurn!("follow-up", { expectedTurnId: "turn-1" })).rejects.toBe(
      error,
    );
    expect(session.recordedCalls).toEqual([]);
  });

  test("leaves steering unavailable when the provider has no implementation", () => {
    const session: AgentSession = new FakeSession();
    session.steerActiveTurn = undefined;
    expect(wrapSessionProvider("custom-claude", session).steerActiveTurn).toBeUndefined();
  });

  test("leaves background work unreported when the provider does not track it", () => {
    const session: AgentSession = new FakeSession();
    session.getRunningBackgroundWorkIds = undefined;
    expect(
      wrapSessionProvider("custom-claude", session).getRunningBackgroundWorkIds,
    ).toBeUndefined();
  });
});
