import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { AgentSession } from "./agent-sdk-types.js";
import {
  AgentRuntimePrewarmer,
  type AgentRuntimePrewarmerOptions,
  type AgentRuntimePrewarmHost,
} from "./agent-runtime-prewarm.js";

const DWELL_MS = 1_000;
const UNUSED_MS = 10 * 60_000;
const GIB = 1024 * 1024 * 1024;

interface FakeSession {
  session: AgentSession;
  prewarms: number;
  releases: number;
  /** Rejects the next prewarm with this error. */
  failNext: Error | null;
  /** Answers prewarmRuntime with this, as a session with nothing to start answers false. */
  startResult: boolean;
  /** While set, a release resolves only once exitProcess() is called, as a process exits slowly. */
  slowExit: boolean;
  exitProcess: () => void;
  /** Processes started and not yet exited. */
  running: number;
}

function createFakeSession(provider = "claude", canPrewarm = true): FakeSession {
  const fake: FakeSession = {
    session: undefined as unknown as AgentSession,
    prewarms: 0,
    releases: 0,
    failNext: null,
    startResult: true,
    slowExit: false,
    exitProcess: () => undefined,
    running: 0,
  };
  fake.session = {
    provider,
    ...(canPrewarm
      ? {
          prewarmRuntime: async () => {
            fake.prewarms += 1;
            const failure = fake.failNext;
            fake.failNext = null;
            if (failure) throw failure;
            if (fake.startResult) fake.running += 1;
            return fake.startResult;
          },
          releasePrewarmedRuntime: async () => {
            fake.releases += 1;
            if (fake.slowExit) {
              await new Promise<void>((resolve) => {
                fake.exitProcess = resolve;
              });
            }
            fake.running -= 1;
            return true;
          },
        }
      : {}),
  } as unknown as AgentSession;
  return fake;
}

interface Fixture {
  prewarmer: AgentRuntimePrewarmer;
  sessions: Map<string, FakeSession>;
  /** Agents stored but not loaded: loadAgent gives them a session. */
  stored: Set<string>;
  loads: string[];
  /** Rejects the next load with this error. */
  loadFailure: { next: Error | null };
  busy: Set<string>;
  exclusive: string[];
  logs: Array<{ msg: string; [key: string]: unknown }>;
  freeMemory: { bytes: number };
  source: object;
}

function createFixture(
  agentIds: string[],
  options: Partial<AgentRuntimePrewarmerOptions> = {},
  storedIds: string[] = [],
): Fixture {
  const sessions = new Map(agentIds.map((id) => [id, createFakeSession()]));
  const stored = new Set(storedIds);
  const loads: string[] = [];
  const loadFailure: Fixture["loadFailure"] = { next: null };
  const busy = new Set<string>();
  const exclusive: string[] = [];
  const logs: Fixture["logs"] = [];
  const freeMemory = { bytes: 8 * GIB };
  const host: AgentRuntimePrewarmHost = {
    currentSession: (agentId) => sessions.get(agentId)?.session ?? null,
    isQuiet: (agentId) => sessions.has(agentId) && !busy.has(agentId),
    runExclusive: async (agentId, action) => {
      exclusive.push(agentId);
      await action();
    },
    loadAgent: async (agentId) => {
      loads.push(agentId);
      const failure = loadFailure.next;
      loadFailure.next = null;
      if (failure) throw failure;
      if (!stored.has(agentId)) return sessions.has(agentId);
      stored.delete(agentId);
      sessions.set(agentId, createFakeSession());
      return true;
    },
  };
  const logger = pino(
    { level: "debug" },
    {
      write(line: string) {
        logs.push(JSON.parse(line));
      },
    },
  );
  const prewarmer = new AgentRuntimePrewarmer({
    host,
    logger,
    unusedReleaseMs: UNUSED_MS,
    focusDwellMs: DWELL_MS,
    freeMemoryBytes: () => freeMemory.bytes,
    ...options,
  });
  return {
    prewarmer,
    sessions,
    stored,
    loads,
    loadFailure,
    busy,
    exclusive,
    logs,
    freeMemory,
    source: {},
  };
}

function prewarms(fixture: Fixture): Record<string, number> {
  return Object.fromEntries([...fixture.sessions].map(([id, fake]) => [id, fake.prewarms]));
}

function releases(fixture: Fixture): Record<string, number> {
  return Object.fromEntries([...fixture.sessions].map(([id, fake]) => [id, fake.releases]));
}

/** Processes started and not yet exited, across all agents. */
function running(fixture: Fixture): number {
  return [...fixture.sessions.values()].reduce((sum, fake) => sum + fake.running, 0);
}

async function focus(fixture: Fixture, agentId: string | null, source = fixture.source) {
  fixture.prewarmer.observeFocus(source, agentId);
  await vi.advanceTimersByTimeAsync(DWELL_MS);
}

describe("AgentRuntimePrewarmer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("starts the process of an agent a client stays on, once the client has stayed a moment", async () => {
    const fixture = createFixture(["a"]);

    fixture.prewarmer.observeFocus(fixture.source, "a");
    await vi.advanceTimersByTimeAsync(DWELL_MS - 1);
    expect(prewarms(fixture)).toEqual({ a: 0 });

    await vi.advanceTimersByTimeAsync(1);
    expect(prewarms(fixture)).toEqual({ a: 1 });
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({ msg: "Prewarmed agent runtime", agentId: "a", provider: "claude" }),
    );
  });

  test("flicking through agents starts only the one the client stays on", async () => {
    const fixture = createFixture(["a", "b", "c"]);

    fixture.prewarmer.observeFocus(fixture.source, "a");
    await vi.advanceTimersByTimeAsync(300);
    fixture.prewarmer.observeFocus(fixture.source, "b");
    await vi.advanceTimersByTimeAsync(300);
    fixture.prewarmer.observeFocus(fixture.source, "c");
    await vi.advanceTimersByTimeAsync(DWELL_MS);

    expect(prewarms(fixture)).toEqual({ a: 0, b: 0, c: 1 });
  });

  test("a hidden app or no agent in view starts nothing", async () => {
    const fixture = createFixture(["a"]);

    fixture.prewarmer.observeFocus(fixture.source, "a");
    fixture.prewarmer.observeFocus(fixture.source, null);
    await vi.advanceTimersByTimeAsync(DWELL_MS * 5);

    expect(prewarms(fixture)).toEqual({ a: 0 });
  });

  test("stops a process nobody sent to after the wait, under the agent's lifecycle lock", async () => {
    const fixture = createFixture(["a"]);
    await focus(fixture, "a");

    await vi.advanceTimersByTimeAsync(UNUSED_MS - 1);
    expect(releases(fixture)).toEqual({ a: 0 });

    await vi.advanceTimersByTimeAsync(1);
    expect(releases(fixture)).toEqual({ a: 1 });
    expect(fixture.exclusive).toEqual(["a"]);
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        msg: "Released unused prewarmed agent runtime",
        agentId: "a",
        reason: "unused",
        unusedForMs: UNUSED_MS,
      }),
    );
  });

  test("heartbeats repeating the same focus do not start a stopped process again; looking away and back does", async () => {
    const fixture = createFixture(["a"]);
    await focus(fixture, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(fixture)).toEqual({ a: 1 });

    await focus(fixture, "a");
    await focus(fixture, "a");
    expect(prewarms(fixture)).toEqual({ a: 1 });

    await focus(fixture, null);
    await focus(fixture, "a");
    expect(prewarms(fixture)).toEqual({ a: 2 });
  });

  test("a client that reconnects while it shows an agent whose process waited unused does not start it again; looking away and back does", async () => {
    const fixture = createFixture(["a"]);
    await focus(fixture, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(fixture)).toEqual({ a: 1 });

    // Its socket drops and a new one reports the same focus, again and again.
    let socket = fixture.source;
    for (let reconnect = 0; reconnect < 3; reconnect += 1) {
      fixture.prewarmer.forgetSource(socket);
      socket = {};
      await focus(fixture, "a", socket);
    }
    expect(prewarms(fixture)).toEqual({ a: 1 });

    await focus(fixture, null, socket);
    await focus(fixture, "a", socket);
    expect(prewarms(fixture)).toEqual({ a: 2 });
  });

  test("a client that reconnects just before the process it shows ends its wait does not start it again either", async () => {
    const fixture = createFixture(["a"]);
    await focus(fixture, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS - DWELL_MS / 2);

    fixture.prewarmer.forgetSource(fixture.source);
    fixture.prewarmer.observeFocus({}, "a");
    // The wait ends while the new connection's dwell runs.
    await vi.advanceTimersByTimeAsync(DWELL_MS);
    expect(releases(fixture)).toEqual({ a: 1 });
    expect(prewarms(fixture)).toEqual({ a: 1 });
  });

  test("a new connection still starts an agent the client hid or left before, one not shown when its process stopped, or one with a new session", async () => {
    const hidden = createFixture(["a"]);
    await focus(hidden, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    // A phone app reports itself hidden before the system drops its socket.
    await focus(hidden, null);
    hidden.prewarmer.forgetSource(hidden.source);
    await focus(hidden, "a", {});
    expect(prewarms(hidden)).toEqual({ a: 2 });

    const away = createFixture(["a", "b"]);
    await focus(away, "a");
    await focus(away, "b");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(away)).toEqual({ a: 1, b: 1 });
    away.prewarmer.forgetSource(away.source);
    await focus(away, "a", {});
    await focus(away, "b", {});
    expect(prewarms(away)).toEqual({ a: 2, b: 1 });

    const reopened = createFixture(["a"]);
    await focus(reopened, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    reopened.sessions.set("a", createFakeSession());
    reopened.prewarmer.forgetSource(reopened.source);
    await focus(reopened, "a", {});
    expect(reopened.sessions.get("a")!.prewarms).toBe(1);
  });

  test("leaves the process of an agent that got work by the time the wait ends", async () => {
    const fixture = createFixture(["a"]);
    await focus(fixture, "a");

    fixture.busy.add("a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);

    expect(releases(fixture)).toEqual({ a: 0 });
  });

  test("keeps at most two unused processes: a third agent stops the oldest", async () => {
    const fixture = createFixture(["a", "b", "c"]);
    const other = {};
    await focus(fixture, "a");
    await vi.advanceTimersByTimeAsync(5_000);
    await focus(fixture, "b", other);
    await focus(fixture, "c");

    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1 });
    expect(releases(fixture)).toEqual({ a: 1, b: 0, c: 0 });
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        msg: "Released unused prewarmed agent runtime",
        agentId: "a",
        reason: "evicted",
      }),
    );
  });

  test("while a process stopped for room still exits, the next agent starts only once it has exited, so at most three run", async () => {
    const fixture = createFixture(["a", "b", "c", "d"]);
    for (const fake of fixture.sessions.values()) fake.slowExit = true;
    await focus(fixture, "a");
    await focus(fixture, "b");
    // Room for c stops a, which exits while c starts.
    await focus(fixture, "c");
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 0 });
    expect(running(fixture)).toBe(3);

    // Room for d would stop b while a still exits.
    await focus(fixture, "d");
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 0 });
    expect(releases(fixture)).toEqual({ a: 1, b: 0, c: 0, d: 0 });
    expect(running(fixture)).toBe(3);

    fixture.sessions.get("a")!.exitProcess();
    await vi.advanceTimersByTimeAsync(0);
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 1 });
    expect(releases(fixture)).toEqual({ a: 1, b: 1, c: 0, d: 0 });
    expect(running(fixture)).toBe(3);
  });

  test("processes stopped after the wait count until they exit, and a start that waited for them is dropped once the client looks away", async () => {
    const fixture = createFixture(["a", "b", "c", "d"]);
    for (const fake of fixture.sessions.values()) fake.slowExit = true;
    await focus(fixture, "a");
    await focus(fixture, "b");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(fixture)).toEqual({ a: 1, b: 1, c: 0, d: 0 });

    await focus(fixture, "c");
    await focus(fixture, "d");
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 0 });
    expect(running(fixture)).toBe(3);

    await focus(fixture, null);
    fixture.sessions.get("a")!.exitProcess();
    fixture.sessions.get("b")!.exitProcess();
    await vi.advanceTimersByTimeAsync(0);
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 0 });
    expect(running(fixture)).toBe(1);
  });

  test("a stored agent shown while a process stopped for room still exits is loaded only once that one has exited", async () => {
    const fixture = createFixture(["a", "b", "c"], {}, ["d"]);
    for (const fake of fixture.sessions.values()) fake.slowExit = true;
    await focus(fixture, "a");
    await focus(fixture, "b");
    await focus(fixture, "c");

    await focus(fixture, "d");
    expect(fixture.loads).toEqual([]);

    fixture.sessions.get("a")!.exitProcess();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.loads).toEqual(["d"]);
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1, d: 1 });
    expect(releases(fixture)).toEqual({ a: 1, b: 1, c: 0, d: 0 });
  });

  test("an agent whose start is still in progress counts toward the limit, and is not stopped for room", async () => {
    const fixture = createFixture(["a", "b", "c"]);
    for (const agentId of ["a", "b"]) {
      (
        fixture.sessions.get(agentId)!.session as { prewarmRuntime: () => Promise<boolean> }
      ).prewarmRuntime = () => new Promise<boolean>(() => undefined);
    }
    await focus(fixture, "a");
    await focus(fixture, "b");

    await focus(fixture, "c");

    expect(prewarms(fixture)).toEqual({ a: 0, b: 0, c: 0 });
    expect(fixture.exclusive).toEqual([]);
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        msg: "Skipped agent runtime prewarm: limit reached",
        agentId: "c",
      }),
    );
  });

  test("an agent whose process got used or replaced no longer counts toward the limit", async () => {
    const fixture = createFixture(["a", "b", "c", "d"]);
    await focus(fixture, "a");
    await focus(fixture, "b");

    fixture.busy.add("a");
    const replaced = fixture.sessions.get("b")!;
    fixture.sessions.set("b", createFakeSession());
    await focus(fixture, "c");
    await focus(fixture, "d");

    expect(prewarms(fixture)).toEqual({ a: 1, b: 0, c: 1, d: 1 });
    expect(releases(fixture)).toEqual({ a: 0, b: 0, c: 0, d: 0 });
    // Replacing a session closes the old one, which stops its process.
    expect(replaced.releases).toBe(0);
  });

  test("starts nothing while free memory is low", async () => {
    const fixture = createFixture(["a"]);
    fixture.freeMemory.bytes = 512 * 1024 * 1024;

    await focus(fixture, "a");

    expect(prewarms(fixture)).toEqual({ a: 0 });
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({
        msg: "Skipped agent runtime prewarm: low memory",
        agentId: "a",
        freeMb: 512,
      }),
    );
  });

  test("a failed start is only logged, and a later look tries again", async () => {
    const fixture = createFixture(["a"]);
    fixture.sessions.get("a")!.failNext = new Error("Claude binary not found");

    await focus(fixture, "a");
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({ msg: "Failed to prewarm agent runtime", agentId: "a" }),
    );
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(fixture)).toEqual({ a: 0 });

    await focus(fixture, null);
    await focus(fixture, "a");
    expect(prewarms(fixture)).toEqual({ a: 2 });
  });

  test("a start cut short by the session closing is not reported as a failure", async () => {
    const fixture = createFixture(["a"]);
    const fake = fixture.sessions.get("a")!;
    const start = fake.session.prewarmRuntime!;
    fake.failNext = new Error("Claude session is closed");
    // A model change reopens the agent's session while its process starts.
    (fake.session as { prewarmRuntime: () => Promise<boolean> }).prewarmRuntime = async () => {
      fixture.sessions.set("a", createFakeSession());
      return start();
    };

    await focus(fixture, "a");

    const messages = fixture.logs.map((line) => line.msg);
    expect(messages).toContain("Abandoned agent runtime prewarm: session closed");
    expect(messages).not.toContain("Failed to prewarm agent runtime");
  });

  test("an agent with its process already running is left alone", async () => {
    const fixture = createFixture(["a"]);
    fixture.sessions.get("a")!.startResult = false;

    await focus(fixture, "a");
    await vi.advanceTimersByTimeAsync(UNUSED_MS);

    expect(prewarms(fixture)).toEqual({ a: 1 });
    expect(releases(fixture)).toEqual({ a: 0 });
    expect(fixture.logs.map((line) => line.msg)).not.toContain("Prewarmed agent runtime");
  });

  test("sessions that cannot prewarm, busy agents and a zero wait start nothing", async () => {
    const codex = createFixture(["a"]);
    codex.sessions.set("a", createFakeSession("codex", false));
    await focus(codex, "a");
    expect(codex.logs.map((line) => line.msg)).not.toContain("Prewarmed agent runtime");

    const busy = createFixture(["a"]);
    busy.busy.add("a");
    await focus(busy, "a");
    expect(prewarms(busy)).toEqual({ a: 0 });

    const off = createFixture(["a"], { unusedReleaseMs: 0 });
    await focus(off, "a");
    expect(prewarms(off)).toEqual({ a: 0 });
  });

  test("loads a stored agent the client stays on, then starts its process", async () => {
    const fixture = createFixture([], {}, ["a"]);

    await focus(fixture, "a");

    expect(fixture.loads).toEqual(["a"]);
    expect(prewarms(fixture)).toEqual({ a: 1 });
    const messages = fixture.logs.map((line) => line.msg);
    expect(messages).toContain("Loaded agent for runtime prewarm");
    expect(messages).toContain("Prewarmed agent runtime");
  });

  test("loads no stored agent while no start could go ahead: low memory, or the limit full of starts", async () => {
    const lowMemory = createFixture([], {}, ["a"]);
    lowMemory.freeMemory.bytes = 512 * 1024 * 1024;
    await focus(lowMemory, "a");
    expect(lowMemory.loads).toEqual([]);

    const full = createFixture(["a"], { maxUnused: 1 }, ["b"]);
    // a's start never finishes, so it cannot be stopped to make room.
    (full.sessions.get("a")!.session as { prewarmRuntime: () => Promise<boolean> }).prewarmRuntime =
      () => new Promise<boolean>(() => undefined);
    await focus(full, "a");
    await focus(full, "b");
    expect(full.loads).toEqual([]);
  });

  test("a failed load is only logged, and a later look tries again", async () => {
    const fixture = createFixture([], {}, ["a"]);
    fixture.loadFailure.next = new Error("Provider 'claude' is not available");

    await focus(fixture, "a");
    expect(fixture.logs).toContainEqual(
      expect.objectContaining({ msg: "Failed to load agent for runtime prewarm", agentId: "a" }),
    );
    expect(prewarms(fixture)).toEqual({});

    await focus(fixture, null);
    await focus(fixture, "a");
    expect(fixture.loads).toEqual(["a", "a"]);
    expect(prewarms(fixture)).toEqual({ a: 1 });
  });

  test("an agent the host does not load, such as an archived one, starts nothing", async () => {
    const fixture = createFixture([]);

    await focus(fixture, "a");

    expect(fixture.loads).toEqual(["a"]);
    expect(fixture.logs.map((line) => line.msg)).not.toContain("Loaded agent for runtime prewarm");
  });

  test("starts at most the start rate within a minute, so looking through many agents starts few", async () => {
    const fixture = createFixture(["a", "b", "c", "d"], { maxStartsPerMinute: 2 }, ["e"]);

    for (const agentId of ["a", "b", "c", "e"]) await focus(fixture, agentId);
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 0, d: 0 });
    // Nor is a stored agent loaded for a start that cannot happen.
    expect(fixture.loads).toEqual([]);

    await vi.advanceTimersByTimeAsync(60_000);
    await focus(fixture, "d");
    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 0, d: 1 });
  });

  test("agents whose processes already run do not use up the start rate", async () => {
    const fixture = createFixture(["a", "b", "c"], { maxStartsPerMinute: 1 });
    fixture.sessions.get("a")!.startResult = false;
    fixture.sessions.get("b")!.startResult = false;

    for (const agentId of ["a", "b", "c"]) await focus(fixture, agentId);

    expect(prewarms(fixture)).toEqual({ a: 1, b: 1, c: 1 });
    expect(fixture.logs.map((line) => line.msg)).toContain("Prewarmed agent runtime");
  });

  test("a failed start still uses up the start rate, since Claude may have started before it failed", async () => {
    const fixture = createFixture(["a", "b"], { maxStartsPerMinute: 1 });
    fixture.sessions.get("a")!.failNext = new Error("Claude refused the flag settings");

    for (const agentId of ["a", "b"]) await focus(fixture, agentId);

    expect(prewarms(fixture)).toEqual({ a: 1, b: 0 });
  });

  test("an agent whose process got used leaves the limit without an attempt to stop it", async () => {
    const fixture = createFixture(["a", "b"], { maxUnused: 1 });
    await focus(fixture, "a");

    fixture.busy.add("a");
    await focus(fixture, "b");

    expect(prewarms(fixture)).toEqual({ a: 1, b: 1 });
    expect(fixture.exclusive).toEqual([]);
  });

  test("after the daemon shut down, a started process is not stopped by the prewarmer and nothing new starts", async () => {
    const fixture = createFixture(["a", "b"]);
    await focus(fixture, "a");

    fixture.prewarmer.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(releases(fixture)).toEqual({ a: 0, b: 0 });

    await fixture.prewarmer.prewarm("b");
    expect(prewarms(fixture)).toEqual({ a: 1, b: 0 });
  });

  test("a disconnected client or a shut-down daemon starts nothing more", async () => {
    const fixture = createFixture(["a", "b"]);
    fixture.prewarmer.observeFocus(fixture.source, "a");
    fixture.prewarmer.forgetSource(fixture.source);
    await vi.advanceTimersByTimeAsync(DWELL_MS);
    expect(prewarms(fixture)).toEqual({ a: 0, b: 0 });

    fixture.prewarmer.observeFocus(fixture.source, "b");
    fixture.prewarmer.dispose();
    await vi.advanceTimersByTimeAsync(UNUSED_MS);
    expect(prewarms(fixture)).toEqual({ a: 0, b: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
