import type { SessionOutboundMessage, WSOutboundMessage } from "../messages.js";
import type { ProcessMemoryDiagnostics } from "../process-diagnostics.js";
import type { EventLoopDelaySnapshot, GcPauseSnapshot } from "./event-loop-stalls.js";

/** One metrics window; quiet windows are merged into one line of several. */
export const RUNTIME_METRICS_WINDOW_MS = 30_000;

export interface WebSocketRuntimeCounters {
  connectedAwaitingHello: number;
  helloResumed: number;
  helloNew: number;
  pendingDisconnected: number;
  sessionDisconnectedWaitingReconnect: number;
  sessionSocketDisconnectedAttached: number;
  sessionCleanup: number;
  validationFailed: number;
  binaryBeforeHelloRejected: number;
  pendingMessageRejectedBeforeHello: number;
  missingConnectionForMessage: number;
  unexpectedHelloOnActiveConnection: number;
  relayExternalSocketAttached: number;
  originRejected: number;
  hostRejected: number;
  applicationJsonRejected: number;
  applicationBinaryRejected: number;
}

export interface WebSocketRuntimeMetricsSnapshot {
  windowMs: number;
  counters: WebSocketRuntimeCounters;
  inboundMessageTypesTop: Array<[string, number]>;
  inboundSessionRequestTypesTop: Array<[string, number]>;
  outboundMessageTypesTop: Array<[string, number]>;
  outboundSessionMessageTypesTop: Array<[string, number]>;
  outboundAgentStreamTypesTop: Array<[string, number]>;
  outboundAgentStreamAgentsTop: Array<[string, number]>;
  outboundBinaryFrameTypesTop: Array<[string, number]>;
  bufferedAmount: {
    p95: number;
    max: number;
  };
  latency: Array<{
    type: string;
    count: number;
    minMs: number;
    maxMs: number;
    p50Ms: number;
    totalMs: number;
  }>;
}

export interface WebSocketRuntimeDiagnosticSnapshot<
  TRuntime = unknown,
  TAgents = unknown,
  TGit = unknown,
> extends WebSocketRuntimeMetricsSnapshot {
  collectedAt: string;
  final: boolean;
  sessions: {
    activeConnections: number;
    externalSessionKeys: number;
    reconnectGraceSessions: number;
  };
  sockets: {
    activeSockets: number;
    pendingConnections: number;
  };
  eventLoopDelay: EventLoopDelaySnapshot | null;
  /** The window's garbage collection pauses; absent where they are not observed. */
  gc?: GcPauseSnapshot | null;
  /** Session requests running when the window closed, by type; absent where not tracked. */
  inflightRequestTypesTop?: Array<[string, number]>;
  uptimeSeconds: number;
  memory: ProcessMemoryDiagnostics;
  runtime: TRuntime;
  agents: TAgents;
  git: TGit;
}

type Clock = () => number;

export class WebSocketRuntimeMetricsWindow {
  private windowStartedAt: number;
  private readonly counters: WebSocketRuntimeCounters = createRuntimeCounters();
  private readonly inboundMessageCounts = new Map<string, number>();
  private readonly inboundSessionRequestCounts = new Map<string, number>();
  private readonly outboundMessageCounts = new Map<string, number>();
  private readonly outboundSessionMessageCounts = new Map<string, number>();
  private readonly outboundAgentStreamCounts = new Map<string, number>();
  private readonly outboundAgentStreamByAgentCounts = new Map<string, number>();
  private readonly outboundBinaryFrameCounts = new Map<string, number>();
  private readonly bufferedAmountSamples: number[] = [];
  private readonly requestLatencies = new Map<string, number[]>();

  constructor(private readonly clock: Clock = Date.now) {
    this.windowStartedAt = this.clock();
  }

  incrementCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.counters[counter] += 1;
  }

  recordInboundMessage(type: string): void {
    incrementCount(this.inboundMessageCounts, type);
  }

  recordInboundSessionRequest(type: string): void {
    incrementCount(this.inboundSessionRequestCounts, type);
  }

  recordOutboundMessage(message: WSOutboundMessage, bufferedAmount?: number): void {
    if (message.type !== "session") {
      incrementCount(this.outboundMessageCounts, message.type);
      this.recordBufferedAmount(bufferedAmount);
      return;
    }

    incrementCount(this.outboundMessageCounts, "session_message");
    incrementCount(this.outboundSessionMessageCounts, message.message.type);

    if (message.message.type === "agent_stream") {
      this.recordOutboundAgentStreamMessage(message.message.payload);
    }

    this.recordBufferedAmount(bufferedAmount);
  }

  recordOutboundBinaryFrame(bufferedAmount?: number): void {
    incrementCount(this.outboundBinaryFrameCounts, "binary");
    this.recordBufferedAmount(bufferedAmount);
  }

  recordRequestLatency(type: string, durationMs: number): void {
    let latencies = this.requestLatencies.get(type);
    if (!latencies) {
      latencies = [];
      this.requestLatencies.set(type, latencies);
    }
    latencies.push(durationMs);
  }

  /** True once agent output or a binary frame went out in the current window. */
  hasStreamActivity(): boolean {
    return this.outboundAgentStreamCounts.size > 0 || this.outboundBinaryFrameCounts.size > 0;
  }

  snapshotAndReset(): WebSocketRuntimeMetricsSnapshot {
    const now = this.clock();
    const snapshot: WebSocketRuntimeMetricsSnapshot = {
      windowMs: Math.max(0, now - this.windowStartedAt),
      counters: { ...this.counters },
      inboundMessageTypesTop: getTopCounts(this.inboundMessageCounts, 12),
      inboundSessionRequestTypesTop: getTopCounts(this.inboundSessionRequestCounts, 20),
      outboundMessageTypesTop: getTopCounts(this.outboundMessageCounts, 12),
      outboundSessionMessageTypesTop: getTopCounts(this.outboundSessionMessageCounts, 20),
      outboundAgentStreamTypesTop: getTopCounts(this.outboundAgentStreamCounts, 20),
      outboundAgentStreamAgentsTop: getTopCounts(this.outboundAgentStreamByAgentCounts, 20),
      outboundBinaryFrameTypesTop: getTopCounts(this.outboundBinaryFrameCounts, 12),
      bufferedAmount: this.computeBufferedAmountStats(),
      latency: this.computeLatencyStats(),
    };

    this.reset(now);
    return snapshot;
  }

  private recordOutboundAgentStreamMessage(
    payload: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"],
  ): void {
    const { agentId, event } = payload;
    const eventType = event.type === "timeline" ? `timeline:${event.item.type}` : event.type;
    incrementCount(this.outboundAgentStreamCounts, eventType);
    incrementCount(this.outboundAgentStreamByAgentCounts, agentId);
  }

  private recordBufferedAmount(bufferedAmount: number | undefined): void {
    if (typeof bufferedAmount !== "number") {
      return;
    }
    this.bufferedAmountSamples.push(bufferedAmount);
  }

  private computeLatencyStats(): WebSocketRuntimeMetricsSnapshot["latency"] {
    const stats: WebSocketRuntimeMetricsSnapshot["latency"] = [];
    for (const [type, latencies] of this.requestLatencies) {
      if (latencies.length === 0) continue;
      const sortedLatencies = [...latencies].sort((a, b) => a - b);
      const count = sortedLatencies.length;
      const minMs = Math.round(sortedLatencies[0]);
      const maxMs = Math.round(sortedLatencies[count - 1]);
      const p50Ms = Math.round(sortedLatencies[Math.floor(count / 2)]);
      const totalMs = Math.round(sortedLatencies.reduce((sum, value) => sum + value, 0));
      stats.push({ type, count, minMs, maxMs, p50Ms, totalMs });
    }
    stats.sort((a, b) => b.totalMs - a.totalMs);
    // As many types as the inbound request counts keep: the log line counts requests by these.
    return stats.slice(0, 20);
  }

  private computeBufferedAmountStats(): WebSocketRuntimeMetricsSnapshot["bufferedAmount"] {
    if (this.bufferedAmountSamples.length === 0) {
      return { p95: 0, max: 0 };
    }

    const samples = [...this.bufferedAmountSamples].sort((a, b) => a - b);
    const p95Index = Math.ceil(samples.length * 0.95) - 1;
    return {
      p95: samples[p95Index] ?? 0,
      max: samples[samples.length - 1] ?? 0,
    };
  }

  private reset(windowStartedAt: number): void {
    for (const counter of Object.keys(this.counters) as Array<keyof WebSocketRuntimeCounters>) {
      this.counters[counter] = 0;
    }
    this.inboundMessageCounts.clear();
    this.inboundSessionRequestCounts.clear();
    this.outboundMessageCounts.clear();
    this.outboundSessionMessageCounts.clear();
    this.outboundAgentStreamCounts.clear();
    this.outboundAgentStreamByAgentCounts.clear();
    this.outboundBinaryFrameCounts.clear();
    this.bufferedAmountSamples.length = 0;
    this.requestLatencies.clear();
    this.windowStartedAt = windowStartedAt;
  }
}

/** Counters that move with ordinary reconnects; alone they do not make a window notable. */
const CONNECTION_CHURN_COUNTERS: ReadonlySet<keyof WebSocketRuntimeCounters> = new Set([
  "connectedAwaitingHello",
  "helloResumed",
  "helloNew",
  "pendingDisconnected",
  "sessionDisconnectedWaitingReconnect",
  "sessionSocketDisconnectedAttached",
  "sessionCleanup",
  "relayExternalSocketAttached",
] as const);
// A five-minute idle line reached 100ms in three of four windows (v1.0.14, measured), so a stall
// worth the full state is twice that. What any delay was is on every line: see `gc` and
// `eventLoopDelay.maxAt`.
const NOTABLE_EVENT_LOOP_DELAY_MS = 200;
const NOTABLE_REQUEST_MS = 1_000;
/** Git commands in one 30 second window; a merged window counts several windows' worth. */
const NOTABLE_GIT_COMMANDS = 20;
/** Blocks that describe standing state rather than what happened during the window. */
const GAUGE_KEYS: ReadonlySet<string> = new Set([
  "sessions",
  "sockets",
  "memory",
  "runtime",
  "agents",
]);
/** Fields inside those blocks that start over every window, so a gauge line would drop them. */
const WINDOW_FIELDS_IN_GAUGES: Readonly<Record<string, readonly string[]>> = {
  runtime: ["peakInflightRequests"],
};
/** Blocks whose zero values carry no information and dominate the line. */
const ZERO_ELIDED_KEYS: ReadonlySet<string> = new Set([
  "counters",
  "sessions",
  "sockets",
  "runtime",
  "git",
  "bufferedAmount",
  "gc",
]);
/**
 * Blocks the line leaves out because another block says the same: every request a window finished
 * is counted in its latency entry. The diagnostics snapshot keeps them.
 */
const LOG_OMITTED_KEYS: ReadonlySet<string> = new Set(["inboundSessionRequestTypesTop"]);
/** Git command fields that are settings rather than measurements, logged with standing state. */
const GIT_COMMAND_SETTINGS = ["concurrencyLimit", "maxProcessesPerSecond"] as const;

export interface RuntimeMetricsLogInput {
  windowMs: number;
  final: boolean;
  counters: WebSocketRuntimeCounters;
  eventLoopDelay: { maxMs: number } | null;
  latency: Array<{ maxMs: number; minMs?: number }>;
  git: { commands: { submitted: number }; workspaceService?: unknown };
}

/** A window worth its full state: a stall, a slow request, a Git burst, or a rejected socket. */
export function isNotableRuntimeMetricsWindow(payload: RuntimeMetricsLogInput): boolean {
  if (payload.final) return true;
  if ((payload.eventLoopDelay?.maxMs ?? 0) >= NOTABLE_EVENT_LOOP_DELAY_MS) return true;
  if (payload.latency.some((entry) => entry.maxMs >= NOTABLE_REQUEST_MS)) return true;
  const windows = Math.max(1, Math.round(payload.windowMs / RUNTIME_METRICS_WINDOW_MS));
  if (payload.git.commands.submitted > NOTABLE_GIT_COMMANDS * windows) return true;
  return (Object.keys(payload.counters) as Array<keyof WebSocketRuntimeCounters>).some(
    (counter) => payload.counters[counter] > 0 && !CONNECTION_CHURN_COUNTERS.has(counter),
  );
}

/**
 * The logged form of a metrics window. Zero counts, empty lists, and a false `final` are left
 * out, so a missing number reads as 0 and a missing list as empty; fractional values in those
 * blocks keep one decimal. Without gauges the standing-state blocks (sessions, sockets, memory,
 * runtime, agents, git.workspaceService, the Git command limits) are left out too; the window's
 * own measurements (event loop delay, GC pauses, Git commands, latency, message counts,
 * runtime.peakInflightRequests) are always there. `elided` names what was left out.
 *
 * Fields another one already says are left out of every line: the inbound session request counts
 * (latency counts each finished request), a latency entry's minimum, and the sample count of a Git
 * duration (the started or completed count). Uptime is in whole seconds. The diagnostics snapshot
 * keeps the full payload.
 */
export function compactRuntimeMetricsForLog(
  payload: RuntimeMetricsLogInput,
  options: { includeGauges: boolean },
): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "final" && value === false) continue;
    if (LOG_OMITTED_KEYS.has(key)) continue;
    let next: unknown = value;
    if (!options.includeGauges && GAUGE_KEYS.has(key)) {
      next = pickWindowFields(key, value);
      if (next === undefined) continue;
    }
    if (key === "git") next = compactGitForLog(payload.git, options.includeGauges);
    if (key === "latency") next = payload.latency.map(({ minMs: _min, ...entry }) => entry);
    if (key === "uptimeSeconds" && typeof value === "number") next = Math.round(value);
    if (ZERO_ELIDED_KEYS.has(key)) next = elideZeros(next);
    if (isEmptyContainer(next)) continue;
    compact[key] = next;
  }
  compact.elided = options.includeGauges ? "zeros" : "zeros+gauges";
  return compact;
}

function compactGitForLog(
  git: RuntimeMetricsLogInput["git"],
  includeGauges: boolean,
): Record<string, unknown> {
  const { workspaceService, commands } = git;
  const logged: Record<string, unknown> = { ...commands };
  if (!includeGauges) for (const setting of GIT_COMMAND_SETTINGS) delete logged[setting];
  for (const duration of ["queueWaitMs", "executionMs"]) {
    const stats = logged[duration];
    if (stats !== null && typeof stats === "object") {
      const { count: _count, ...rest } = stats as Record<string, unknown>;
      logged[duration] = rest;
    }
  }
  return includeGauges && workspaceService !== undefined
    ? { commands: logged, workspaceService }
    : { commands: logged };
}

function pickWindowFields(key: string, value: unknown): Record<string, unknown> | undefined {
  const fields = WINDOW_FIELDS_IN_GAUGES[key];
  if (!fields || value === null || typeof value !== "object") return undefined;
  const block = value as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => field in block).map((f) => [f, block[f]]));
}

function elideZeros(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : Math.round(value * 10) / 10;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const kept: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const next = elideZeros(child);
    if (next === 0 || isEmptyContainer(next)) continue;
    kept[key] = next;
  }
  return kept;
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0;
  return value !== null && typeof value === "object" && Object.keys(value).length === 0;
}

function createRuntimeCounters(): WebSocketRuntimeCounters {
  return {
    connectedAwaitingHello: 0,
    helloResumed: 0,
    helloNew: 0,
    pendingDisconnected: 0,
    sessionDisconnectedWaitingReconnect: 0,
    sessionSocketDisconnectedAttached: 0,
    sessionCleanup: 0,
    validationFailed: 0,
    binaryBeforeHelloRejected: 0,
    pendingMessageRejectedBeforeHello: 0,
    missingConnectionForMessage: 0,
    unexpectedHelloOnActiveConnection: 0,
    relayExternalSocketAttached: 0,
    originRejected: 0,
    hostRejected: 0,
    applicationJsonRejected: 0,
    applicationBinaryRejected: 0,
  };
}

function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function getTopCounts(map: Map<string, number>, limit: number): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}
