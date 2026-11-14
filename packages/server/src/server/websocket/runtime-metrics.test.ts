import { describe, expect, it } from "vitest";
import type { SessionOutboundMessage, WSOutboundMessage } from "../messages.js";
import { wrapSessionMessage } from "../messages.js";
import {
  compactRuntimeMetricsForLog,
  isNotableRuntimeMetricsWindow,
  WebSocketRuntimeMetricsWindow,
} from "./runtime-metrics.js";

function createMetricsWindow(): {
  metrics: WebSocketRuntimeMetricsWindow;
  advanceClock(ms: number): void;
} {
  let now = 1_000;
  return {
    metrics: new WebSocketRuntimeMetricsWindow(() => now),
    advanceClock(ms: number) {
      now += ms;
    },
  };
}

function agentStreamMessage(params: {
  agentId: string;
  event: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"];
}): WSOutboundMessage {
  return wrapSessionMessage({
    type: "agent_stream",
    payload: {
      agentId: params.agentId,
      event: params.event,
      timestamp: "2026-04-17T00:00:00.000Z",
    },
  });
}

describe("WebSocketRuntimeMetricsWindow", () => {
  it("records outbound message type counts in the runtime metrics window", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "ok",
          message: "ready",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage({ type: "pong" }, 0);

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.outboundMessageTypesTop).toEqual([
      ["session_message", 2],
      ["pong", 1],
    ]);
    expect(snapshot.outboundSessionMessageTypesTop).toEqual([
      ["agent_stream", 1],
      ["status", 1],
    ]);
  });

  it("records agent_stream subtypes and top agents", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "hello" },
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "reasoning", text: "thinking" },
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-2",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "there" },
        },
      }),
      0,
    );

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.outboundAgentStreamTypesTop).toEqual([
      ["timeline:assistant_message", 2],
      ["timeline:reasoning", 1],
      ["turn_completed", 1],
    ]);
    expect(snapshot.outboundAgentStreamAgentsTop).toEqual([
      ["agent-1", 3],
      ["agent-2", 1],
    ]);
  });

  it("records bufferedAmount p95 and max from samples taken after send", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      wrapSessionMessage({
        type: "status",
        payload: { status: "ok" },
      }),
      10,
    );
    metrics.recordOutboundMessage({ type: "pong" }, 50);
    metrics.recordOutboundBinaryFrame(100);

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.bufferedAmount).toEqual({
      p95: 100,
      max: 100,
    });
  });

  it("counts binary frames without decoding", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundBinaryFrame(24);

    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.outboundBinaryFrameTypesTop).toEqual([["binary", 1]]);
  });

  it("reports stream activity only while agent output or binary frames went out", () => {
    const { metrics } = createMetricsWindow();
    metrics.recordInboundSessionRequest("usage.list_reports.request");
    metrics.recordOutboundMessage({ type: "pong" }, 0);
    expect(metrics.hasStreamActivity()).toBe(false);

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: { type: "turn_completed", provider: "codex" },
      }),
      0,
    );
    expect(metrics.hasStreamActivity()).toBe(true);

    metrics.snapshotAndReset();
    expect(metrics.hasStreamActivity()).toBe(false);

    metrics.recordOutboundBinaryFrame(24);
    expect(metrics.hasStreamActivity()).toBe(true);
  });

  // The log line counts requests by their latency entries, so they cover the inbound top 20.
  it("keeps latency for as many request types as the inbound counts", () => {
    const { metrics } = createMetricsWindow();
    for (let index = 0; index < 22; index += 1) {
      metrics.recordInboundSessionRequest(`request_${index}`);
      metrics.recordRequestLatency(`request_${index}`, index + 1);
    }

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.inboundSessionRequestTypesTop).toHaveLength(20);
    expect(snapshot.latency).toHaveLength(20);
  });

  it("resets the runtime window after producing a snapshot", () => {
    const { metrics, advanceClock } = createMetricsWindow();
    metrics.incrementCounter("helloNew");
    metrics.recordInboundMessage("session");
    metrics.recordInboundSessionRequest("send");
    metrics.recordRequestLatency("send", 12.4);
    advanceClock(250);

    const firstSnapshot = metrics.snapshotAndReset();
    const secondSnapshot = metrics.snapshotAndReset();

    expect(firstSnapshot.windowMs).toBe(250);
    expect(firstSnapshot.counters.helloNew).toBe(1);
    expect(firstSnapshot.inboundMessageTypesTop).toEqual([["session", 1]]);
    expect(firstSnapshot.inboundSessionRequestTypesTop).toEqual([["send", 1]]);
    expect(firstSnapshot.latency).toEqual([
      {
        type: "send",
        count: 1,
        minMs: 12,
        maxMs: 12,
        p50Ms: 12,
        totalMs: 12,
      },
    ]);
    expect(secondSnapshot.windowMs).toBe(0);
    expect(secondSnapshot.counters.helloNew).toBe(0);
    expect(secondSnapshot.inboundMessageTypesTop).toEqual([]);
    expect(secondSnapshot.inboundSessionRequestTypesTop).toEqual([]);
    expect(secondSnapshot.latency).toEqual([]);
  });
});

function logPayload() {
  const { metrics, advanceClock } = createMetricsWindow();
  metrics.recordInboundMessage("session");
  metrics.recordInboundSessionRequest("fetch_agent_timeline_request");
  metrics.recordRequestLatency("fetch_agent_timeline_request", 120);
  advanceClock(30_000);
  const window = metrics.snapshotAndReset();
  return {
    ...window,
    final: false,
    sessions: { activeConnections: 2, externalSessionKeys: 1, reconnectGraceSessions: 0 },
    sockets: { activeSockets: 2, pendingConnections: 0 },
    eventLoopDelay: { p50Ms: 20.1, p99Ms: 31.4, maxMs: 40.2, maxAt: 1_794_650_160_000 },
    gc: { major: 0, majorMaxMs: 0, maxMs: 2.34, maxAt: 1_794_650_150_000 },
    uptimeSeconds: 120.4,
    memory: { rss: 1, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 },
    runtime: { inflightRequests: 0, peakInflightRequests: 1 },
    agents: { total: 3 },
    git: {
      commands: {
        concurrencyLimit: 8,
        maxProcessesPerSecond: 64,
        submitted: 4,
        started: 4,
        completed: 4,
        failed: 0,
        queueWaitMs: { count: 4, p50Ms: 0, p95Ms: 2, maxMs: 2 },
        executionMs: { count: 4, p50Ms: 31, p95Ms: 40, maxMs: 40 },
        operationsTop: [["status", 4]],
        pendingProvenanceTop: [],
      },
      workspaceService: {
        workspaceTargetCount: 6,
        fetchInFlightCount: 0,
        fileObserver: { nativeEventCount: 12, lastReconciliationDurationMs: 0.21970400214195251 },
      },
    },
  };
}

describe("runtime metrics log lines", () => {
  it("leaves out zero counts, empty lists, and a false final flag", () => {
    const logged = compactRuntimeMetricsForLog(logPayload(), { includeGauges: true });

    expect(logged).not.toHaveProperty("final");
    expect(logged).not.toHaveProperty("counters");
    expect(logged).not.toHaveProperty("outboundAgentStreamTypesTop");
    expect(logged).toMatchObject({
      windowMs: 30_000,
      inboundMessageTypesTop: [["session", 1]],
      latency: [expect.objectContaining({ type: "fetch_agent_timeline_request", maxMs: 120 })],
      sessions: { activeConnections: 2, externalSessionKeys: 1 },
      runtime: { peakInflightRequests: 1 },
      git: {
        commands: {
          concurrencyLimit: 8,
          maxProcessesPerSecond: 64,
          operationsTop: [["status", 4]],
        },
        workspaceService: {
          workspaceTargetCount: 6,
          fileObserver: { nativeEventCount: 12, lastReconciliationDurationMs: 0.2 },
        },
      },
      elided: "zeros",
    });
    expect((logged.git as { commands: object }).commands).not.toHaveProperty("failed");
    expect(logged.sessions).not.toHaveProperty("reconnectGraceSessions");
    expect(JSON.stringify(logged).length).toBeLessThan(JSON.stringify(logPayload()).length);
  });

  it("keeps the window's own measurements and leaves standing state out between gauge lines", () => {
    const logged = compactRuntimeMetricsForLog(logPayload(), { includeGauges: false });

    for (const gauge of ["sessions", "sockets", "memory", "agents"]) {
      expect(logged).not.toHaveProperty(gauge);
    }
    // The in-flight peak starts over every window; only the standing count is a gauge.
    expect(logged.runtime).toEqual({ peakInflightRequests: 1 });
    // The Git limits are settings, not measurements: they are standing state.
    expect(logged.git).toEqual({
      commands: {
        submitted: 4,
        started: 4,
        completed: 4,
        queueWaitMs: { p95Ms: 2, maxMs: 2 },
        executionMs: { p50Ms: 31, p95Ms: 40, maxMs: 40 },
        operationsTop: [["status", 4]],
      },
    });
    expect(logged).toMatchObject({
      eventLoopDelay: { maxMs: 40.2, maxAt: 1_794_650_160_000 },
      gc: { maxMs: 2.3, maxAt: 1_794_650_150_000 },
      uptimeSeconds: 120,
      elided: "zeros+gauges",
    });

    const idle = { ...logPayload(), runtime: { inflightRequests: 0, peakInflightRequests: 0 } };
    expect(compactRuntimeMetricsForLog(idle, { includeGauges: false })).not.toHaveProperty(
      "runtime",
    );
  });

  it("keeps a window's GC pauses and the time of its longest delay on every line", () => {
    const stalled = {
      ...logPayload(),
      eventLoopDelay: { p50Ms: 11, p99Ms: 12, maxMs: 104.2, maxAt: 1_794_650_160_000 },
      gc: { major: 1, majorMaxMs: 98.74, maxMs: 98.74, maxAt: 1_794_650_159_902 },
    };
    for (const includeGauges of [true, false]) {
      expect(compactRuntimeMetricsForLog(stalled, { includeGauges })).toMatchObject({
        eventLoopDelay: { maxMs: 104.2, maxAt: 1_794_650_160_000 },
        gc: { major: 1, majorMaxMs: 98.7, maxMs: 98.7, maxAt: 1_794_650_159_902 },
      });
    }
  });

  it("leaves out what another field of the line already says", () => {
    for (const includeGauges of [true, false]) {
      const logged = compactRuntimeMetricsForLog(logPayload(), { includeGauges });

      // Every request a window finished is counted in its latency entry.
      expect(logged).not.toHaveProperty("inboundSessionRequestTypesTop");
      expect(logged.latency).toEqual([
        { type: "fetch_agent_timeline_request", count: 1, maxMs: 120, p50Ms: 120, totalMs: 120 },
      ]);
      // A duration's sample count is the started or completed count beside it.
      const commands = (logged.git as { commands: Record<string, Record<string, number>> })
        .commands;
      expect(commands.queueWaitMs).not.toHaveProperty("count");
      expect(commands.executionMs).not.toHaveProperty("count");
    }
  });

  it("leaves out a GC block for a window without a collection", () => {
    const logged = compactRuntimeMetricsForLog(
      { ...logPayload(), gc: { major: 0, majorMaxMs: 0, maxMs: 0 } },
      { includeGauges: false },
    );
    expect(logged).not.toHaveProperty("gc");
  });

  it("calls a window notable for a stall, a slow request, a Git burst, or a rejected socket", () => {
    const calm = logPayload();
    expect(isNotableRuntimeMetricsWindow(calm)).toBe(false);
    expect(
      isNotableRuntimeMetricsWindow({ ...calm, counters: { ...calm.counters, helloNew: 3 } }),
    ).toBe(false);

    expect(isNotableRuntimeMetricsWindow({ ...calm, final: true })).toBe(true);
    expect(
      isNotableRuntimeMetricsWindow({
        ...calm,
        eventLoopDelay: { ...calm.eventLoopDelay, maxMs: 214 },
      }),
    ).toBe(true);
    expect(
      isNotableRuntimeMetricsWindow({ ...calm, latency: [{ ...calm.latency[0]!, maxMs: 4_500 }] }),
    ).toBe(true);
    expect(
      isNotableRuntimeMetricsWindow({
        ...calm,
        git: { ...calm.git, commands: { ...calm.git.commands, submitted: 21 } },
      }),
    ).toBe(true);
    // A merged quiet window spans ten windows: its Git count is a burst only at a burst's pace.
    const merged = (submitted: number) =>
      isNotableRuntimeMetricsWindow({
        ...calm,
        windowMs: 300_000,
        git: { ...calm.git, commands: { ...calm.git.commands, submitted } },
      });
    expect(merged(150)).toBe(false);
    expect(merged(201)).toBe(true);
    // Five-minute windows reach 100ms most of the time while idle; a stall is twice that.
    expect(
      isNotableRuntimeMetricsWindow({
        ...calm,
        eventLoopDelay: { ...calm.eventLoopDelay, maxMs: 150 },
      }),
    ).toBe(false);
    expect(
      isNotableRuntimeMetricsWindow({ ...calm, counters: { ...calm.counters, originRejected: 1 } }),
    ).toBe(true);
  });
});
