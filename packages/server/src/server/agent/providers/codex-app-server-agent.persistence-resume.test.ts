import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import { AgentManager } from "../agent-manager.js";
import type { AgentSession, AgentSessionConfig, AgentStreamEvent } from "../agent-sdk-types.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "./codex/test-utils/fake-app-server.js";
import {
  fixtureRolloutPath,
  recordedThreadTurns,
  ROLLOUT_FIXTURE_THREADS,
  writeCodexRolloutFixture,
} from "./codex/test-utils/rollout-fixture.js";

/**
 * Sending to a closed Codex chat resumes its thread. The chat was opened first, which already read
 * the thread and its sub-agent threads, yet the resume read them all again through app-server only
 * to rebuild the session's rewind points and sub-agent routes. The resume now takes those from the
 * earlier read when the thread is unchanged, and otherwise starts from the thread/resume answer.
 * Whatever it takes must equal what a full reread builds.
 */

const FIXTURE_CWD = "C:\\fixture\\repo";
const ROOT = ROLLOUT_FIXTURE_THREADS.root;
const CHILD = ROLLOUT_FIXTURE_THREADS.child;
const GRANDCHILD = ROLLOUT_FIXTURE_THREADS.grandchild;
const CURRENT_CODEX = "codex_cli_rs/0.167.0 (Windows 10.0.26300; x86_64) paseo";

let codexHome: string;

beforeEach(() => {
  codexHome = mkdtempSync(path.join(tmpdir(), "paseo-codex-resume-"));
  writeCodexRolloutFixture(codexHome);
});

afterEach(() => {
  rmSync(codexHome, { recursive: true, force: true });
});

type Handler = (params: unknown) => unknown;

interface ResumeServer {
  threadReads: string[];
  servers: FakeCodexAppServer[];
  spawn(): Promise<FakeCodexAppServer["child"]>;
}

function threadIdOf(params: unknown): string {
  return String((params as { threadId?: unknown }).threadId);
}

/** App-server stand-ins that resume and read the fixture threads as Codex 0.167 answers them. */
function resumeServer(
  options: {
    userAgent?: string;
    /** The turns thread/resume answers with; undefined answers without a thread. */
    resumeTurns?: (threadId: string) => unknown[] | undefined;
    handlers?: Record<string, Handler>;
  } = {},
): ResumeServer {
  const threadReads: string[] = [];
  const servers: FakeCodexAppServer[] = [];
  return {
    threadReads,
    servers,
    spawn: async () => {
      const loaded: string[] = [];
      const server = createFakeCodexAppServer({
        initialize: () => (options.userAgent ? { userAgent: options.userAgent } : {}),
        "thread/loaded/list": () => ({ data: [...loaded] }),
        "thread/resume": (params) => {
          const id = threadIdOf(params);
          loaded.push(id);
          const turns = options.resumeTurns ? options.resumeTurns(id) : recordedThreadTurns(id);
          return turns === undefined ? {} : { thread: { id, turns } };
        },
        "thread/read": (params) => {
          const id = threadIdOf(params);
          threadReads.push(id);
          return { thread: { id, turns: recordedThreadTurns(id) } };
        },
        ...options.handlers,
      });
      servers.push(server);
      return server.child;
    },
  };
}

function requestedMethods(server: ResumeServer): unknown[] {
  return server.servers.flatMap((appServer) => appServer.requests()).map((r) => r.method);
}

function fixtureProvider(
  server: ResumeServer,
  logger = createTestLogger(),
): CodexAppServerAgentClient {
  const provider = new CodexAppServerAgentClient(logger);
  const internals = asInternals<{
    goalsEnabledPromise: Promise<boolean> | null;
    autoReviewEnabledPromise: Promise<boolean> | null;
    spawnAppServer: ResumeServer["spawn"];
  }>(provider);
  internals.goalsEnabledPromise = Promise.resolve(false);
  internals.autoReviewEnabledPromise = Promise.resolve(false);
  internals.spawnAppServer = server.spawn;
  return provider;
}

const handle = { sessionId: ROOT, metadata: { cwd: FIXTURE_CWD, model: "gpt-5.4" } };

function launch() {
  return { env: { CODEX_HOME: codexHome } };
}

/** Opens the closed chat the way AgentManager reads it, returning the rows it replayed. */
async function openChat(provider: CodexAppServerAgentClient): Promise<AgentStreamEvent[]> {
  const reader = await provider.resumeSession(handle, undefined, launch(), { purpose: "history" });
  try {
    const events: AgentStreamEvent[] = [];
    for await (const event of reader.streamHistory()) events.push(event);
    return events;
  } finally {
    await reader.close();
  }
}

function resumeChat(
  provider: CodexAppServerAgentClient,
  options: { timelineHeld?: boolean } = {},
): Promise<AgentSession> {
  return provider.resumeSession(handle, undefined, launch(), {
    purpose: "interactive",
    ...options,
  });
}

interface SubAgentCallInternals {
  callId: string;
  toolCall: unknown;
  parentCallId: string | null;
  parentSubagentId: string | null;
  childThreadIds: Set<string>;
}

interface ResumeInternals {
  codexUserMessageTurns(): {
    resolve(messageId: string): { index: number; turnId: string | null } | null;
    count(): number;
  };
  userMessageTurnIds: string[];
  latestKnownRootTurn: { threadId: string; turnId: string } | null;
  subAgentCallIdByChildThreadId: Map<string, string>;
  subAgentCallsByCallId: Map<string, SubAgentCallInternals>;
  persistedHistory: unknown[];
}

/** What rewinding and routing sub-agent events depend on after a resume. */
function resumeState(session: AgentSession) {
  const internals = asInternals<ResumeInternals>(session);
  const turns = internals.codexUserMessageTurns();
  return {
    latestTurn: internals.latestKnownRootTurn,
    rewindPoints: internals.userMessageTurnIds.map((id) => [id, turns.resolve(id)]),
    rewindCount: turns.count(),
    subAgentRoutes: Array.from(internals.subAgentCallIdByChildThreadId.entries()),
    subAgentCalls: Array.from(internals.subAgentCallsByCallId.values()).map((call) => ({
      callId: call.callId,
      toolCall: call.toolCall,
      parentCallId: call.parentCallId,
      parentSubagentId: call.parentSubagentId,
      childThreadIds: Array.from(call.childThreadIds),
    })),
  };
}

/** The state a resume built before: thread/resume answered without turns, every thread read. */
async function fullRereadState() {
  const server = resumeServer({ resumeTurns: () => undefined });
  const session = await resumeChat(fixtureProvider(server));
  try {
    expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
    return resumeState(session);
  } finally {
    await session.close();
  }
}

describe("resuming a Codex chat that was opened", () => {
  test("does not read the thread or its sub-agent threads again", async () => {
    const server = resumeServer();
    const provider = fixtureProvider(server);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(requestedMethods(server)).toContain("thread/resume");
      expect(server.threadReads).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("rebuilds the same rewind points, sub-agent routes and newest turn as a full reread", async () => {
    const expected = await fullRereadState();
    const server = resumeServer();
    const provider = fixtureProvider(server);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const state = resumeState(session);
      expect(server.threadReads).toEqual([]);
      expect(state.rewindCount).toBeGreaterThan(0);
      expect(state.subAgentRoutes.map(([threadId]) => threadId)).toEqual([CHILD, GRANDCHILD]);
      expect(state.latestTurn).toEqual({ threadId: ROOT, turnId: "turn-r6" });
      expect(state).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("rewinds to the same turn as after a full reread", async () => {
    const forkParams = async (session: AgentSession, server: ResumeServer) => {
      const internals = asInternals<ResumeInternals>(session);
      const messageId = internals.userMessageTurnIds[1]!;
      await session.revertConversation!({ messageId });
      const fork = server.servers
        .flatMap((s) => s.requests())
        .find((request) => request.method === "thread/fork");
      return fork?.params;
    };
    const reread = resumeServer({ userAgent: CURRENT_CODEX, resumeTurns: () => undefined });
    const rereadSession = await resumeChat(fixtureProvider(reread));
    const server = resumeServer({ userAgent: CURRENT_CODEX });
    const provider = fixtureProvider(server);
    await openChat(provider);
    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const expected = await forkParams(rereadSession, reread);

      const actual = await forkParams(session, server);

      expect(expected).toMatchObject({ threadId: ROOT, beforeTurnId: expect.any(String) });
      expect(actual).toEqual(expected);
    } finally {
      await Promise.all([session.close(), rereadSession.close()]);
    }
  });

  test("reads the threads again when opening the chat could not read a sub-agent thread", async () => {
    // Opening reads the child through app-server once its rollout is gone, and that read fails.
    rmSync(fixtureRolloutPath(codexHome, CHILD));
    let childReadable = false;
    const server = resumeServer({
      handlers: {
        "thread/read": async (params) => {
          const id = threadIdOf(params);
          if (id === CHILD && !childReadable) throw new Error("child unavailable");
          return { thread: { id, turns: recordedThreadTurns(id) } };
        },
      },
    });
    const provider = fixtureProvider(server);
    await openChat(provider);
    childReadable = true;

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const reads = server.servers
        .slice(1)
        .flatMap((appServer) => appServer.requests())
        .filter((request) => request.method === "thread/read")
        .map((request) => threadIdOf(request.params));
      expect(reads).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(await fullRereadState());
    } finally {
      await session.close();
    }
  });

  test("reads the sub-agent threads again when the chat went on after it was opened", async () => {
    const laterTurn = {
      id: "turn-from-another-client",
      items: [
        {
          type: "userMessage",
          id: "item-later",
          content: [{ type: "text", text: "continued elsewhere", text_elements: [] }],
        },
      ],
      itemsView: "full",
      status: "completed",
    };
    const server = resumeServer({
      resumeTurns: (id) => [...recordedThreadTurns(id), ...(id === ROOT ? [laterTurn] : [])],
    });
    const provider = fixtureProvider(server);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const state = resumeState(session);
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(state.latestTurn).toEqual({ threadId: ROOT, turnId: "turn-from-another-client" });
      expect(state.rewindPoints.at(-1)).toEqual([
        "item-later",
        { index: state.rewindCount - 1, turnId: "turn-from-another-client" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("replays the history after all when the caller asks for it", async () => {
    const server = resumeServer();
    const provider = fixtureProvider(server);
    const opened = await openChat(provider);
    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(asInternals<ResumeInternals>(session).persistedHistory).toEqual([]);

      const replay: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) replay.push(event);

      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
      expect(replay).toEqual(opened);
    } finally {
      await session.close();
    }
  });

  test("routes live sub-agent events in the same order as after a full reread", async () => {
    const runLiveTurn = async (session: AgentSession, server: FakeCodexAppServer) => {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      const run = session.run("keep going");
      await server.waitForTurnStart();
      server.startsTurn({ threadId: ROOT, turnId: "turn-live" });
      server.says({ threadId: GRANDCHILD, itemId: "grandchild-live", text: "still working" });
      server.says({ threadId: CHILD, itemId: "child-live", text: "child done" });
      server.says({ threadId: ROOT, itemId: "root-live", text: "all done" });
      server.completeTurn({ threadId: ROOT });
      await run;
      return events.map(describeEvent);
    };
    const reread = resumeServer({ resumeTurns: () => undefined });
    const rereadSession = await resumeChat(fixtureProvider(reread));
    const server = resumeServer();
    const provider = fixtureProvider(server);
    await openChat(provider);
    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const expected = await runLiveTurn(rereadSession, reread.servers.at(-1)!);

      const actual = await runLiveTurn(session, server.servers.at(-1)!);

      expect(server.threadReads).toEqual([]);
      const grandchild = actual.findIndex((line) => line.includes("still working"));
      const root = actual.findIndex((line) => line.includes("all done"));
      expect(actual[grandchild]).toContain(`provider_subagent:timeline:${GRANDCHILD}`);
      expect(grandchild).toBeLessThan(root);
      expect(actual).toEqual(expected);
    } finally {
      await Promise.all([session.close(), rereadSession.close()]);
    }
  });

  test("logs how long each step of the resume took and what it read", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const logger = pino(
      { level: "info" },
      { write: (line: string) => lines.push(JSON.parse(line)) },
    );
    const server = resumeServer({ userAgent: CURRENT_CODEX });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const connected = lines.filter((line) => line.msg === "Connected Codex app-server");
      expect(connected).toEqual([
        expect.objectContaining({
          threadId: ROOT,
          spawnMs: expect.any(Number),
          initializeMs: expect.any(Number),
          metadataMs: expect.any(Number),
          metadata: "parallel",
          metadataRetries: 0,
          resumeMs: expect.any(Number),
          historyMs: expect.any(Number),
          history: "index",
          rootFromResume: true,
          threadReads: 0,
          subAgentThreads: 2,
          totalMs: expect.any(Number),
        }),
      ]);
    } finally {
      await session.close();
    }
  });
});

describe("resuming a Codex chat that was not opened", () => {
  test("starts from the thread/resume answer instead of reading the root thread", async () => {
    const expected = await fullRereadState();
    const server = resumeServer();

    const session = await resumeChat(fixtureProvider(server));
    try {
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("reads the root thread when thread/resume leaves items out", async () => {
    const server = resumeServer({
      resumeTurns: (id) =>
        recordedThreadTurns(id).map((turn) =>
          Object.assign(structuredClone(turn as Record<string, unknown>), {
            items: [],
            itemsView: "summary",
          }),
        ),
    });

    const session = await resumeChat(fixtureProvider(server));
    try {
      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
    } finally {
      await session.close();
    }
  });

  test("keeps the replay for a caller that does not hold the timeline", async () => {
    const server = resumeServer();
    const session = await resumeChat(fixtureProvider(server));
    try {
      expect(asInternals<ResumeInternals>(session).persistedHistory.length).toBeGreaterThan(0);
    } finally {
      await session.close();
    }
  });

  test("lets go of the replay for a caller that holds the timeline", async () => {
    const server = resumeServer();
    const session = await resumeChat(fixtureProvider(server), { timelineHeld: true });
    try {
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(asInternals<ResumeInternals>(session).persistedHistory).toEqual([]);
      expect(resumeState(session)).toEqual(await fullRereadState());
    } finally {
      await session.close();
    }
  });
});

function describeEvent(event: AgentStreamEvent): string {
  if (event.type === "timeline") {
    const item = event.item as { type: string; text?: string; callId?: string; status?: string };
    return `timeline:${item.type}:${item.callId ?? ""}:${item.status ?? ""}:${item.text ?? ""}`;
  }
  if (event.type === "provider_subagent") {
    const inner = event.event as {
      type: string;
      id: string;
      status?: string;
      item?: { type: string; text?: string };
    };
    return `provider_subagent:${inner.type}:${inner.id}:${inner.status ?? ""}:${inner.item?.text ?? ""}`;
  }
  return event.type;
}

describe("Codex session metadata", () => {
  const METADATA = ["model/list", "config/read", "collaborationMode/list", "skills/list"];
  const ANSWERS: Record<string, unknown> = {
    "model/list": { data: [{ id: "gpt-5.4", isDefault: true, defaultReasoningEffort: "medium" }] },
    "config/read": { config: {} },
    "collaborationMode/list": {
      data: [
        { name: "Code", mode: "code" },
        { name: "Plan", mode: "plan" },
      ],
    },
    "skills/list": { data: [] },
  };

  function session(server: FakeCodexAppServer): CodexAppServerAgentSession {
    const config: AgentSessionConfig = {
      provider: "codex",
      cwd: FIXTURE_CWD,
      modeId: "auto",
      model: "gpt-5.4",
    };
    return new CodexAppServerAgentSession(
      config,
      null,
      createTestLogger(),
      async () => server.child,
    );
  }

  test("asks a current Codex for models, config, modes and skills together", async () => {
    const arrived = new Set<string>();
    let releaseAll!: () => void;
    const allArrived = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const together = (method: string) => async () => {
      arrived.add(method);
      if (arrived.size === METADATA.length) releaseAll();
      await Promise.race([
        allArrived,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${method} alone`)), 300)),
      ]);
      return ANSWERS[method];
    };
    const server = createFakeCodexAppServer({
      initialize: () => ({ userAgent: CURRENT_CODEX }),
      ...Object.fromEntries(METADATA.map((method) => [method, together(method)])),
    });
    const codex = session(server);
    try {
      await codex.connect();

      expect(arrived).toEqual(new Set(METADATA));
      expect(codex.features.some((feature) => feature.id === "plan_mode")).toBe(true);
    } finally {
      await codex.close();
    }
  });

  test("asks an older Codex one request at a time", async () => {
    const order: string[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    const oneByOne = (method: string) => async () => {
      order.push(method);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return ANSWERS[method];
    };
    const server = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "codex_cli_rs/0.166.0 (Windows; x86_64) paseo" }),
      ...Object.fromEntries(METADATA.map((method) => [method, oneByOne(method)])),
    });
    const codex = session(server);
    try {
      await codex.connect();

      expect(order).toEqual(METADATA);
      expect(mostInFlight).toBe(1);
    } finally {
      await codex.close();
    }
  });

  test("asks again on its own for a request that failed alongside the others", async () => {
    let modeLists = 0;
    const server = createFakeCodexAppServer({
      initialize: () => ({ userAgent: CURRENT_CODEX }),
      "collaborationMode/list": async () => {
        modeLists += 1;
        if (modeLists === 1) throw new Error("busy");
        return ANSWERS["collaborationMode/list"];
      },
    });
    const codex = session(server);
    try {
      await codex.connect();

      expect(modeLists).toBe(2);
      expect(codex.features.some((feature) => feature.id === "plan_mode")).toBe(true);
    } finally {
      await codex.close();
    }
  });

  test("fails the connection when the model list cannot be read twice", async () => {
    let modelLists = 0;
    const server = createFakeCodexAppServer({
      initialize: () => ({ userAgent: CURRENT_CODEX }),
      "model/list": async () => {
        modelLists += 1;
        throw new Error("model list unavailable");
      },
    });
    const codex = session(server);
    try {
      await expect(codex.connect()).rejects.toThrow("model list unavailable");
      expect(modelLists).toBe(2);
    } finally {
      await codex.close();
    }
  });
});

class FixtureCodexClient extends CodexAppServerAgentClient {
  constructor(server: ResumeServer, home: string) {
    super(createTestLogger(), { env: { CODEX_HOME: home } });
    const internals = asInternals<{
      goalsEnabledPromise: Promise<boolean> | null;
      autoReviewEnabledPromise: Promise<boolean> | null;
      spawnAppServer: ResumeServer["spawn"];
    }>(this);
    internals.goalsEnabledPromise = Promise.resolve(false);
    internals.autoReviewEnabledPromise = Promise.resolve(false);
    internals.spawnAppServer = server.spawn;
  }

  override async isAvailable(): Promise<boolean> {
    return true;
  }
}

test("AgentManager sends to an opened Codex chat without reading its threads again", async () => {
  const server = resumeServer();
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line)) });
  const manager = new AgentManager({
    clients: { codex: new FixtureCodexClient(server, codexHome) },
    logger,
  });
  // An agent that runs needs its working directory; the history read does not.
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-codex-resume-cwd-"));
  const metadata = { cwd: workdir, model: "gpt-5.4" };
  const record: StoredAgentRecord = {
    id: "00000000-0000-4000-8000-000000000451",
    provider: "codex",
    cwd: workdir,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    lastUserMessageAt: "2026-11-01T00:00:00.000Z",
    lastStatus: "closed",
    labels: {},
    persistence: { provider: "codex", sessionId: ROOT, metadata },
  };
  try {
    const opened = await manager.readStoredTimeline(record, { direction: "tail", limit: 1000 });

    const agent = await manager.resumeAgentFromPersistence(
      record.persistence!,
      { cwd: workdir },
      record.id,
    );
    await manager.hydrateTimelineFromProvider(agent.id);

    expect(server.threadReads).toEqual([]);
    expect(manager.fetchTimeline(agent.id, { direction: "tail", limit: 1000 }).rows).toEqual(
      opened.rows,
    );
    expect(lines.filter((line) => line.msg === "Resumed agent session from persistence")).toEqual([
      expect.objectContaining({
        agentId: record.id,
        provider: "codex",
        purpose: "interactive",
        timelineHeld: true,
        queuedMs: expect.any(Number),
        prepareConfigMs: expect.any(Number),
        availabilityMs: expect.any(Number),
        launchContextMs: expect.any(Number),
        resumeSessionMs: expect.any(Number),
        registerMs: expect.any(Number),
        totalMs: expect.any(Number),
      }),
    ]);
  } finally {
    await manager.closeAgent(record.id).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});
