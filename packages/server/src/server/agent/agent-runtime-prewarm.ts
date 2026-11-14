import type { Logger } from "pino";

import type { AgentSession } from "./agent-sdk-types.js";

/** How long a client has to stay on an agent before its process starts, so flicking through tabs starts none. */
export const RUNTIME_PREWARM_FOCUS_DWELL_MS = 1_000;
/**
 * Processes started ahead of a send that wait for it at once. A claude.exe measured about 190 MB
 * of working set on average, and up to about 800 MB private in use.
 */
export const RUNTIME_PREWARM_MAX_UNUSED = 2;
/** Below this much free memory no process is started ahead of a send. */
export const RUNTIME_PREWARM_MIN_FREE_MEMORY_BYTES = 1024 * 1024 * 1024;
/**
 * Processes started ahead of a send within a minute. Each start runs Claude's start-up hooks and
 * MCP servers, and stopping it its end hooks, so looking through many agents in turn starts at
 * most this many.
 */
export const RUNTIME_PREWARM_MAX_STARTS_PER_MINUTE = 6;
const START_RATE_WINDOW_MS = 60_000;

export interface AgentRuntimePrewarmHost {
  /** The agent's live session, or null once the agent is gone. */
  currentSession(agentId: string): AgentSession | null;
  /** Whether the agent is idle with nothing in flight that would use or replace its process. */
  isQuiet(agentId: string): boolean;
  /** Runs `action` while the agent's lifecycle changes wait. */
  runExclusive(agentId: string, action: () => Promise<void>): Promise<void>;
  /**
   * Loads a stored agent that is not loaded, when it is one whose process could be prewarmed.
   * Resolves whether the agent is loaded now. Without it only loaded agents are prewarmed.
   */
  loadAgent?(agentId: string): Promise<boolean>;
}

interface PrewarmTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface AgentRuntimePrewarmerOptions {
  host: AgentRuntimePrewarmHost;
  logger: Logger;
  /** How long a started process waits for a send before it is stopped. 0 turns prewarming off. */
  unusedReleaseMs: number;
  focusDwellMs?: number;
  maxUnused?: number;
  maxStartsPerMinute?: number;
  minFreeMemoryBytes?: number;
  freeMemoryBytes: () => number;
  timers?: PrewarmTimers;
  now?: () => number;
}

interface PrewarmEntry {
  session: AgentSession;
  state: "starting" | "unused";
  startedAt: number;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

type ReleaseReason = "unused" | "evicted";

/**
 * Starts the provider process of the agent a client looks at, so the first send to it does not
 * wait for the process to start. Only sessions that implement prewarmRuntime take part: Claude
 * does, Codex does not. A started process nobody sends to within `unusedReleaseMs` is stopped
 * again, and at most `maxUnused` such processes wait at once. Making room for another stops the
 * oldest, which exits while the new one starts; until it has exited no further one starts, so at
 * most `maxUnused` + 1 run at once, counting those still exiting.
 */
export class AgentRuntimePrewarmer {
  private readonly host: AgentRuntimePrewarmHost;
  private readonly logger: Logger;
  private readonly unusedReleaseMs: number;
  private readonly focusDwellMs: number;
  private readonly maxUnused: number;
  private readonly maxStartsPerMinute: number;
  private readonly minFreeMemoryBytes: number;
  private readonly freeMemoryBytes: () => number;
  private readonly timers: PrewarmTimers;
  private readonly now: () => number;
  private readonly focusBySource = new Map<object, string | null>();
  private readonly dwellTimers = new Map<object, ReturnType<typeof setTimeout>>();
  private readonly entries = new Map<string, PrewarmEntry>();
  /** Agents being loaded to prewarm them. */
  private readonly loading = new Set<string>();
  /** When the starts of the last minute happened. */
  private readonly recentStarts: number[] = [];
  /** Started processes being stopped, until they have exited. */
  private stopping = 0;
  /** The agent whose start waits for a process to finish stopping. */
  private deferred: string | null = null;
  /**
   * Agents whose process waited out `unusedReleaseMs` while a client kept showing them, with the
   * session that process ran in. A new connection of that client that shows one does not start
   * it; see observeFocus.
   */
  private readonly waitedUnused = new Map<string, AgentSession>();
  private disposed = false;

  constructor(options: AgentRuntimePrewarmerOptions) {
    this.host = options.host;
    this.logger = options.logger;
    this.unusedReleaseMs = options.unusedReleaseMs;
    this.focusDwellMs = options.focusDwellMs ?? RUNTIME_PREWARM_FOCUS_DWELL_MS;
    this.maxUnused = options.maxUnused ?? RUNTIME_PREWARM_MAX_UNUSED;
    this.maxStartsPerMinute = options.maxStartsPerMinute ?? RUNTIME_PREWARM_MAX_STARTS_PER_MINUTE;
    this.minFreeMemoryBytes = options.minFreeMemoryBytes ?? RUNTIME_PREWARM_MIN_FREE_MEMORY_BYTES;
    this.freeMemoryBytes = options.freeMemoryBytes;
    this.timers = options.timers ?? { setTimeout, clearTimeout };
    this.now = options.now ?? Date.now;
  }

  private get enabled(): boolean {
    return !this.disposed && this.unusedReleaseMs > 0 && this.maxUnused > 0;
  }

  /**
   * Takes the agent a client shows, or null when it shows none or is hidden. Only a change starts
   * anything: heartbeats repeat the focus, and an agent whose process was stopped unused is not
   * started again until the client looks away and back. A client that reconnects is a new source
   * that reports the focus it had, which is no change either: an agent whose process waited
   * unused while it was shown is not started for a new source's first report.
   */
  observeFocus(source: object, agentId: string | null): void {
    const known = this.focusBySource.has(source);
    const previous = this.focusBySource.get(source);
    if (known && previous === agentId) return;
    // Looking away, hidden included, and back is a new look.
    if (previous) this.waitedUnused.delete(previous);
    this.focusBySource.set(source, agentId);
    this.cancelDwell(source);
    if (!agentId || !this.enabled) return;
    // Also when that wait ends during the dwell.
    const firstReport = !known;
    if (firstReport && this.skipsWaitedUnused(agentId)) return;
    const timer = this.timers.setTimeout(() => {
      this.dwellTimers.delete(source);
      if (this.focusBySource.get(source) !== agentId) return;
      if (firstReport && this.skipsWaitedUnused(agentId)) return;
      void this.prewarm(agentId);
    }, this.focusDwellMs);
    timer.unref?.();
    this.dwellTimers.set(source, timer);
  }

  /** The client disconnected. */
  forgetSource(source: object): void {
    this.cancelDwell(source);
    this.focusBySource.delete(source);
  }

  dispose(): void {
    this.disposed = true;
    this.deferred = null;
    this.waitedUnused.clear();
    for (const timer of this.dwellTimers.values()) this.timers.clearTimeout(timer);
    this.dwellTimers.clear();
    this.focusBySource.clear();
    for (const entry of this.entries.values()) {
      if (entry.releaseTimer) this.timers.clearTimeout(entry.releaseTimer);
    }
    // Closing the sessions stops their processes.
    this.entries.clear();
  }

  async prewarm(agentId: string): Promise<void> {
    if (!this.enabled || this.entries.has(agentId) || this.loading.has(agentId)) return;
    let session = this.host.currentSession(agentId);
    if (!session) {
      // A stored agent is loaded only once something needs it, and a send to it would wait for
      // both the load and the start.
      session = await this.loadForPrewarm(agentId);
      if (!session || !this.enabled || this.entries.has(agentId)) return;
    }
    if (!session.prewarmRuntime || !this.host.isQuiet(agentId)) return;
    if (!this.makeRoomToStart(agentId)) return;
    await this.start(agentId, session);
  }

  /** Whether a start may go ahead now, stopping the oldest unused process for room if needed. */
  private makeRoomToStart(agentId: string): boolean {
    if (this.startRateReached()) {
      this.logger.debug({ agentId }, "Skipped agent runtime prewarm: start rate reached");
      return false;
    }
    this.dropUsedEntries();
    if (this.waitsForStopping(agentId)) return false;
    if (this.entries.size >= this.maxUnused && !this.evictOldestUnused()) {
      this.logger.debug({ agentId }, "Skipped agent runtime prewarm: limit reached");
      return false;
    }
    const freeBytes = this.freeMemoryBytes();
    if (freeBytes < this.minFreeMemoryBytes) {
      this.logger.info(
        { agentId, freeMb: Math.round(freeBytes / (1024 * 1024)) },
        "Skipped agent runtime prewarm: low memory",
      );
      return false;
    }
    return true;
  }

  private async start(agentId: string, session: AgentSession): Promise<void> {
    if (!session.prewarmRuntime) return;
    const entry: PrewarmEntry = {
      session,
      state: "starting",
      startedAt: this.now(),
      releaseTimer: null,
    };
    this.entries.set(agentId, entry);
    this.waitedUnused.delete(agentId);
    let started: boolean;
    try {
      started = await session.prewarmRuntime();
    } catch (error) {
      // It may have started Claude before it failed.
      this.recentStarts.push(this.now());
      if (this.entries.get(agentId) === entry) this.entries.delete(agentId);
      if (this.host.currentSession(agentId) !== session) {
        // Closed or replaced while it started, which stops whatever it started.
        this.logger.debug({ agentId }, "Abandoned agent runtime prewarm: session closed");
        return;
      }
      // The first send starts the process itself.
      this.logger.warn({ err: error, agentId }, "Failed to prewarm agent runtime");
      return;
    }
    // An agent whose process already runs started nothing, and does not count.
    if (started) this.recentStarts.push(this.now());
    if (this.entries.get(agentId) !== entry) return;
    if (!started || this.disposed) {
      this.entries.delete(agentId);
      return;
    }
    entry.state = "unused";
    entry.startedAt = this.now();
    entry.releaseTimer = this.timers.setTimeout(() => {
      void this.release(agentId, entry, "unused");
    }, this.unusedReleaseMs);
    entry.releaseTimer.unref?.();
    this.logger.info(
      { agentId, provider: session.provider, waitsForMs: this.unusedReleaseMs },
      "Prewarmed agent runtime",
    );
  }

  /**
   * Loads the agent so it has a session to prewarm, only while a start could go ahead: the agent
   * stays loaded afterwards, as it does after a send.
   */
  private async loadForPrewarm(agentId: string): Promise<AgentSession | null> {
    if (!this.host.loadAgent) return null;
    if (!this.couldStart(agentId)) {
      this.logger.debug({ agentId }, "Skipped loading agent for runtime prewarm");
      return null;
    }
    this.loading.add(agentId);
    try {
      if (!(await this.host.loadAgent(agentId))) return null;
    } catch (error) {
      // A send loads the agent itself.
      this.logger.warn({ err: error, agentId }, "Failed to load agent for runtime prewarm");
      return null;
    } finally {
      this.loading.delete(agentId);
    }
    this.logger.info({ agentId }, "Loaded agent for runtime prewarm");
    return this.host.currentSession(agentId);
  }

  /**
   * Whether a start could go ahead now: the start rate allows it, the limit has room or room to
   * make, and memory suffices.
   */
  private couldStart(agentId: string): boolean {
    if (this.startRateReached()) return false;
    this.dropUsedEntries();
    if (this.waitsForStopping(agentId)) return false;
    const room =
      this.entries.size < this.maxUnused ||
      [...this.entries.values()].some((entry) => entry.state === "unused");
    return room && this.freeMemoryBytes() >= this.minFreeMemoryBytes;
  }

  /**
   * Whether processes still stopping leave no room for another start: stopping the oldest to make
   * room frees its place only once it has exited. The agent then starts once a process has
   * stopped, if a client still shows it.
   */
  private waitsForStopping(agentId: string): boolean {
    if (this.entries.size + this.stopping <= this.maxUnused) return false;
    this.deferred = agentId;
    this.logger.debug(
      { agentId, stopping: this.stopping },
      "Deferred agent runtime prewarm: processes still stopping",
    );
    return true;
  }

  private startDeferred(): void {
    const agentId = this.deferred;
    if (!agentId) return;
    this.deferred = null;
    if (this.isShown(agentId)) void this.prewarm(agentId);
  }

  private isShown(agentId: string): boolean {
    for (const shown of this.focusBySource.values()) {
      if (shown === agentId) return true;
    }
    return false;
  }

  private skipsWaitedUnused(agentId: string): boolean {
    const session = this.waitedUnused.get(agentId);
    if (!session) return false;
    if (this.host.currentSession(agentId) !== session) {
      this.waitedUnused.delete(agentId);
      return false;
    }
    this.logger.debug({ agentId }, "Skipped agent runtime prewarm: it waited unused while shown");
    return true;
  }

  private rememberWaitedUnused(agentId: string, session: AgentSession): void {
    // Agents closed or given a new session since are forgotten here.
    for (const [waitedId, waitedSession] of this.waitedUnused) {
      if (this.host.currentSession(waitedId) !== waitedSession) this.waitedUnused.delete(waitedId);
    }
    this.waitedUnused.set(agentId, session);
  }

  private startRateReached(): boolean {
    const windowStart = this.now() - START_RATE_WINDOW_MS;
    while (this.recentStarts.length > 0 && this.recentStarts[0]! <= windowStart) {
      this.recentStarts.shift();
    }
    return this.recentStarts.length >= this.maxStartsPerMinute;
  }

  private cancelDwell(source: object): void {
    const timer = this.dwellTimers.get(source);
    if (!timer) return;
    this.timers.clearTimeout(timer);
    this.dwellTimers.delete(source);
  }

  /**
   * A started process stops counting once its agent closed, was given a new session, or got work:
   * a turn uses the process, and anything else in flight either leads to a turn or replaces it.
   */
  private dropUsedEntries(): void {
    for (const [agentId, entry] of this.entries) {
      if (entry.state !== "unused") continue;
      if (this.host.currentSession(agentId) === entry.session && this.host.isQuiet(agentId)) {
        continue;
      }
      this.forgetEntry(agentId, entry);
    }
  }

  private evictOldestUnused(): boolean {
    let oldest: [string, PrewarmEntry] | null = null;
    for (const candidate of this.entries) {
      if (candidate[1].state !== "unused") continue;
      if (!oldest || candidate[1].startedAt < oldest[1].startedAt) oldest = candidate;
    }
    if (!oldest) return false;
    void this.release(oldest[0], oldest[1], "evicted");
    return true;
  }

  private forgetEntry(agentId: string, entry: PrewarmEntry): void {
    if (this.entries.get(agentId) !== entry) return;
    if (entry.releaseTimer) this.timers.clearTimeout(entry.releaseTimer);
    this.entries.delete(agentId);
  }

  private async release(
    agentId: string,
    entry: PrewarmEntry,
    reason: ReleaseReason,
  ): Promise<void> {
    this.forgetEntry(agentId, entry);
    if (reason === "unused" && this.isShown(agentId)) {
      this.rememberWaitedUnused(agentId, entry.session);
    }
    this.stopping += 1;
    try {
      await this.host.runExclusive(agentId, async () => {
        if (this.host.currentSession(agentId) !== entry.session) return;
        if (!this.host.isQuiet(agentId) || !entry.session.releasePrewarmedRuntime) return;
        if (await entry.session.releasePrewarmedRuntime()) {
          this.logger.info(
            { agentId, reason, unusedForMs: this.now() - entry.startedAt },
            "Released unused prewarmed agent runtime",
          );
        }
      });
    } catch (error) {
      this.logger.warn(
        { err: error, agentId, reason },
        "Failed to release prewarmed agent runtime",
      );
    } finally {
      this.stopping -= 1;
      this.startDeferred();
    }
  }
}
