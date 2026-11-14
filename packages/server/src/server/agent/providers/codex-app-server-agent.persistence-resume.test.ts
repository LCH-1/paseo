import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import { AgentManager } from "../agent-manager.js";
import type { AgentSession, AgentSessionConfig, AgentStreamEvent } from "../agent-sdk-types.js";
import type { StoredAgentRecord } from "../agent-storage.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import { CodexHistorySlicer } from "./codex/rollout-history.js";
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
 * earlier read when the root thread and every sub-agent thread's rollout are unchanged, and
 * otherwise starts from the thread/resume answer when that holds every turn. Whatever it takes
 * must equal what a full reread builds.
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
    /** Wraps those turns into the answer; a legacy thread's by default. */
    resumeAnswer?: (threadId: string, turns: unknown[]) => unknown;
    /** The turns thread/read answers with. */
    readTurns?: (threadId: string) => unknown[];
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
          if (turns === undefined) return {};
          return options.resumeAnswer ? options.resumeAnswer(id, turns) : { thread: { id, turns } };
        },
        "thread/read": (params) => {
          const id = threadIdOf(params);
          threadReads.push(id);
          const turns = options.readTurns ? options.readTurns(id) : recordedThreadTurns(id);
          return { thread: { id, turns } };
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
async function fullRereadState(readTurns?: (threadId: string) => unknown[]) {
  const server = resumeServer({ resumeTurns: () => undefined, readTurns });
  const session = await resumeChat(fixtureProvider(server));
  try {
    expect(server.threadReads[0]).toBe(ROOT);
    expect(server.threadReads).toEqual(expect.arrayContaining([CHILD, GRANDCHILD]));
    return resumeState(session);
  } finally {
    await session.close();
  }
}

/** Captures the info lines a provider logs. */
function infoLog() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line)) });
  return { logger, lines };
}

function connectLine(lines: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  return lines.findLast((line) => line.msg === "Connected Codex app-server");
}

/** `turns` with one more item in its newest turn; the turn keeps its id and status. */
function withItemInNewestTurn(turns: unknown[], item: Record<string, unknown>): unknown[] {
  const copy = structuredClone(turns) as Array<{ items: unknown[] }>;
  copy.at(-1)!.items.push(item);
  return copy;
}

function spawnAgentItem(id: string, sender: string, receiver: string): Record<string, unknown> {
  return {
    type: "collabAgentToolCall",
    id,
    tool: "spawnAgent",
    status: "completed",
    senderThreadId: sender,
    receiverThreadIds: [receiver],
    prompt: `Help with ${receiver}`,
    model: null,
    reasoningEffort: null,
    agentsStates: {},
    startedAtMs: 1792465613000,
    completedAtMs: 1792465613500,
  };
}

/** How Codex 0.167 answers thread/resume of a paginated thread: every turn, and cursors anyway. */
function paginatedResumeAnswer(threadId: string, turns: unknown[]): unknown {
  const anchor = (scope: string) =>
    JSON.stringify({ requestedThreadId: threadId, rolloutOrdinal: 50, includeAnchor: true, scope });
  return {
    thread: { id: threadId, historyMode: "paginated", turns },
    turnsBackwardsCursor: anchor("turns"),
    itemsBackwardsCursor: anchor("itemsByCreatedAtOrdinal"),
    initialTurnsPage: null,
  };
}

const LATER_CODEX = "codex_cli_rs/0.168.0 (Windows 10.0.26300; x86_64) paseo";

/** Sends to `session`, whose turn's sub-agents speak before the root does; returns what it emitted. */
async function runLiveTurn(session: AgentSession, server: FakeCodexAppServer): Promise<string[]> {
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

  test("reads the threads again when the newest root turn gained an item but kept its id and status", async () => {
    const lateChild = "01a15745-8018-7000-8000-0000000000bb";
    const grown = (id: string) =>
      id === ROOT
        ? withItemInNewestTurn(
            recordedThreadTurns(ROOT),
            spawnAgentItem("call-r6-late", ROOT, lateChild),
          )
        : recordedThreadTurns(id === lateChild ? GRANDCHILD : id);
    const expected = await fullRereadState(grown);
    const { logger, lines } = infoLog();
    const server = resumeServer({ resumeTurns: grown, readTurns: grown });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const state = resumeState(session);
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "shape" });
      expect(state.subAgentRoutes.map(([threadId]) => threadId)).toContain(lateChild);
      expect(state).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("reads the sub-agent threads again when only a root turn's status changed", async () => {
    const settled = (id: string) => {
      const turns = structuredClone(recordedThreadTurns(id)) as Array<Record<string, unknown>>;
      if (id === ROOT) turns.at(-1)!.status = "failed";
      return turns;
    };
    const { logger, lines } = infoLog();
    const server = resumeServer({ resumeTurns: settled, readTurns: settled });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "shape" });
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
    } finally {
      await session.close();
    }
  });

  test("reads the sub-agent threads again when another client continued one of them", async () => {
    const lateGrandchild = "01a15745-8018-7000-8000-0000000000aa";
    const laterChildTurn = {
      id: "turn-c2-elsewhere",
      items: [
        {
          type: "userMessage",
          id: "item-c2-user",
          content: [{ type: "text", text: "one more helper", text_elements: [] }],
        },
        spawnAgentItem("call-c2-spawn", CHILD, lateGrandchild),
      ],
      itemsView: "full",
      status: "completed",
    };
    const continued = (id: string) =>
      id === CHILD
        ? [...recordedThreadTurns(CHILD), laterChildTurn]
        : recordedThreadTurns(id === lateGrandchild ? GRANDCHILD : id);
    const expected = await fullRereadState(continued);
    const { logger, lines } = infoLog();
    const server = resumeServer({ readTurns: continued });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);
    // The other client's turn lands in the sub-agent thread's rollout; the root stays as it was.
    appendFileSync(
      fixtureRolloutPath(codexHome, CHILD),
      `${JSON.stringify({
        timestamp: "2026-10-20T03:10:00.000Z",
        ordinal: 40,
        type: "event_msg",
        payload: { type: "task_started", turn_id: laterChildTurn.id },
      })}\n`,
    );

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const state = resumeState(session);
      expect(connectLine(lines)).toMatchObject({
        history: "read",
        indexMiss: "subAgentRollout",
        rootFromResume: true,
      });
      expect(state.subAgentRoutes.map(([threadId]) => threadId)).toContain(lateGrandchild);
      expect(state).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("reads the sub-agent threads again when opening read one through app-server", async () => {
    // Without its rollout, opening reads the grandchild through app-server, which leaves nothing
    // to tell later whether it grew.
    rmSync(fixtureRolloutPath(codexHome, GRANDCHILD));
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    await openChat(provider);
    const readsWhileOpening = server.threadReads.length;

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "subAgentRollout" });
      expect(server.threadReads.slice(readsWhileOpening)).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(await fullRereadState());
    } finally {
      await session.close();
    }
  });

  test("reads the sub-agent threads for a caller that does not hold the timeline", async () => {
    const server = resumeServer();
    const provider = fixtureProvider(server);
    await openChat(provider);

    const session = await resumeChat(provider);
    try {
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(asInternals<ResumeInternals>(session).persistedHistory.length).toBeGreaterThan(0);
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

/**
 * Opening a closed chat can hand its timeline over before its sub-agent threads are read; those
 * are read with the rest. Until that read has ended with every sub-agent thread read, the chat
 * leaves no index, since the routes of a thread still unread would be missing from it.
 */
describe("resuming a Codex chat opened timeline first", () => {
  /** Opens the closed chat the way AgentManager does when it answers with the timeline first. */
  async function openTimelineFirst(provider: CodexAppServerAgentClient) {
    const reader = await provider.resumeSession(handle, undefined, launch(), {
      purpose: "history",
    });
    const stages = reader.streamHistoryTimelineFirst!();
    const timeline: AgentStreamEvent[] = [];
    for await (const event of stages.timeline) timeline.push(event);
    return {
      reader,
      timeline,
      readRest: async (): Promise<AgentStreamEvent[]> => {
        const rest: AgentStreamEvent[] = [];
        for await (const event of stages.rest) rest.push(event);
        return rest;
      },
    };
  }

  /** What a send emits from a chat whose resume read every thread again. */
  async function rereadLiveTurn(): Promise<string[]> {
    const reread = resumeServer({ resumeTurns: () => undefined });
    const session = await resumeChat(fixtureProvider(reread));
    try {
      return await runLiveTurn(session, reread.servers.at(-1)!);
    } finally {
      await session.close();
    }
  }

  test("a resume before the sub-agent threads are read reads them and sends as after a full reread", async () => {
    const expected = await fullRereadState();
    const expectedTurn = await rereadLiveTurn();
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    const opened = await openTimelineFirst(provider);
    try {
      expect(opened.timeline.length).toBeGreaterThan(0);

      const session = await resumeChat(provider, { timelineHeld: true });
      try {
        expect(connectLine(lines)).toMatchObject({
          history: "read",
          indexMiss: "absent",
          rootFromResume: true,
        });
        expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
        expect(resumeState(session)).toEqual(expected);
        expect(await runLiveTurn(session, server.servers.at(-1)!)).toEqual(expectedTurn);
      } finally {
        await session.close();
      }
    } finally {
      await opened.reader.close();
    }
  });

  test("the rest still hands over every sub-agent event after a resume went ahead of it", async () => {
    const full = await openChat(fixtureProvider(resumeServer()));
    const server = resumeServer();
    const provider = fixtureProvider(server);
    const opened = await openTimelineFirst(provider);
    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      const rest = await opened.readRest();

      expect(opened.timeline).toEqual(full.filter((event) => event.type === "timeline"));
      expect(rest).toEqual(full.filter((event) => event.type !== "timeline"));
    } finally {
      await Promise.all([session.close(), opened.reader.close()]);
    }
  });

  test("a resume once the rest has read the sub-agent threads takes the index and sends as after a full reread", async () => {
    const expected = await fullRereadState();
    const expectedTurn = await rereadLiveTurn();
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    const opened = await openTimelineFirst(provider);
    expect((await opened.readRest()).length).toBeGreaterThan(0);
    await opened.reader.close();

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "index", threadReads: 0 });
      expect(server.threadReads).toEqual([]);
      expect(resumeState(session)).toEqual(expected);
      expect(await runLiveTurn(session, server.servers.at(-1)!)).toEqual(expectedTurn);
      expect(server.threadReads).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("a resume after a resume that went ahead of the rest takes the index the rest left", async () => {
    const expected = await fullRereadState();
    const server = resumeServer();
    const provider = fixtureProvider(server);
    const opened = await openTimelineFirst(provider);
    const early = await resumeChat(provider, { timelineHeld: true });
    await opened.readRest();
    await Promise.all([early.close(), opened.reader.close()]);
    const readsBefore = server.threadReads.length;

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(server.threadReads.slice(readsBefore)).toEqual([]);
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("leaves no index when the reader closes before the rest is read", async () => {
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    const opened = await openTimelineFirst(provider);
    await opened.reader.close();

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "absent" });
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(await fullRereadState());
    } finally {
      await session.close();
    }
  });

  // No slice of the rest comes due here, so no pause notices the close. With its rollout the
  // grandchild is then read too and the rest ends with every thread read, leaving the close alone
  // to keep the index out; without it, no read after the close goes to app-server, so the rest
  // gives up.
  test.each([
    ["the next sub-agent thread has a rollout", true],
    ["the next sub-agent thread needs an app-server too", false],
  ] as const)(
    "leaves no index when the reader closes while the rest reads a sub-agent thread and %s",
    async (_case, grandchildRollout) => {
      // Without its rollout the child is read through an app-server, held until the reader closed.
      rmSync(fixtureRolloutPath(codexHome, CHILD));
      if (!grandchildRollout) rmSync(fixtureRolloutPath(codexHome, GRANDCHILD));
      const { logger, lines } = infoLog();
      const server = resumeServer();
      let asked!: () => void;
      const starting = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let letStart!: () => void;
      const startable = new Promise<void>((resolve) => {
        letStart = resolve;
      });
      let spawns = 0;
      const provider = fixtureProvider(
        {
          ...server,
          spawn: async () => {
            spawns += 1;
            if (spawns === 1) {
              asked();
              await startable;
            }
            return server.spawn();
          },
        },
        logger,
      );
      const opened = await openTimelineFirst(provider);
      const due = vi.spyOn(CodexHistorySlicer.prototype, "due", "get").mockReturnValue(false);
      try {
        const rest = opened.readRest();
        await starting;
        await opened.reader.close();
        letStart();
        if (grandchildRollout) {
          await expect(rest).resolves.toEqual(expect.any(Array));
          // The root and the grandchild from their rollouts, the child through app-server.
          expect(lines.findLast((line) => line.msg === "Loaded Codex history")).toMatchObject({
            rollout: 2,
            appServer: 1,
          });
        } else {
          await expect(rest).rejects.toThrow("Codex app-server session is closed");
        }
      } finally {
        due.mockRestore();
      }

      const session = await resumeChat(provider, { timelineHeld: true });
      try {
        // An index whose child was read through app-server would miss with subAgentRollout.
        expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "absent" });
        expect(resumeState(session)).toEqual(await fullRereadState());
      } finally {
        await session.close();
      }
    },
  );

  test("leaves no index when the rest could not read a sub-agent thread", async () => {
    // The rest reads the child through app-server once its rollout is gone, and that read fails.
    rmSync(fixtureRolloutPath(codexHome, CHILD));
    let childReadable = false;
    const { logger, lines } = infoLog();
    const server = resumeServer({
      handlers: {
        "thread/read": async (params) => {
          const id = threadIdOf(params);
          if (id === CHILD && !childReadable) throw new Error("child unavailable");
          return { thread: { id, turns: recordedThreadTurns(id) } };
        },
      },
    });
    const provider = fixtureProvider(server, logger);
    const opened = await openTimelineFirst(provider);
    await opened.readRest();
    await opened.reader.close();
    childReadable = true;

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "absent" });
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

  test("the index the rest left still tells when another client continued a sub-agent thread", async () => {
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    const opened = await openTimelineFirst(provider);
    await opened.readRest();
    await opened.reader.close();
    // Another client's turn lands in the sub-agent thread's rollout; the root stays as it was.
    appendFileSync(
      fixtureRolloutPath(codexHome, CHILD),
      `${JSON.stringify({
        timestamp: "2026-10-20T03:10:00.000Z",
        ordinal: 40,
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-c2-elsewhere" },
      })}\n`,
    );

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "subAgentRollout" });
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
    } finally {
      await session.close();
    }
  });

  test("hands over the dropped replay timeline first when the caller asks for it after all", async () => {
    const full = await openChat(fixtureProvider(resumeServer()));
    const server = resumeServer();
    const provider = fixtureProvider(server);
    await openChat(provider);
    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(asInternals<ResumeInternals>(session).persistedHistory).toEqual([]);

      const stages = session.streamHistoryTimelineFirst!();
      const timeline: AgentStreamEvent[] = [];
      for await (const event of stages.timeline) timeline.push(event);
      const rest: AgentStreamEvent[] = [];
      for await (const event of stages.rest) rest.push(event);

      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
      expect(timeline).toEqual(full.filter((event) => event.type === "timeline"));
      expect(rest).toEqual(full.filter((event) => event.type !== "timeline"));
    } finally {
      await session.close();
    }
  });
});

/** Most chats start no sub-agent; opening one has no sub-agent thread left to read. */
describe("resuming a Codex chat without sub-agents that was opened", () => {
  // The fork rewound the root thread to before its first sub-agent was spawned.
  const chat = { sessionId: ROLLOUT_FIXTURE_THREADS.fork, metadata: handle.metadata };

  function resumeChatWithoutSubAgents(
    provider: CodexAppServerAgentClient,
    options: { timelineHeld?: boolean } = {},
  ): Promise<AgentSession> {
    return provider.resumeSession(chat, undefined, launch(), {
      purpose: "interactive",
      ...options,
    });
  }

  async function readStream(stream: AsyncIterable<AgentStreamEvent>): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
  }

  /** The state a resume builds when thread/resume answers without turns and the thread is read. */
  async function rereadState() {
    const server = resumeServer({ resumeTurns: () => undefined });
    const session = await resumeChatWithoutSubAgents(fixtureProvider(server));
    try {
      expect(server.threadReads).toEqual([chat.sessionId]);
      return resumeState(session);
    } finally {
      await session.close();
    }
  }

  test.each([
    [
      "timeline first",
      async (reader: AgentSession) => {
        const stages = reader.streamHistoryTimelineFirst!();
        return [...(await readStream(stages.timeline)), ...(await readStream(stages.rest))];
      },
    ],
    ["in one stream", (reader: AgentSession) => readStream(reader.streamHistory())],
  ] as const)("takes the index that opening it %s left", async (_how, open) => {
    const expected = await rereadState();
    const { logger, lines } = infoLog();
    const server = resumeServer();
    const provider = fixtureProvider(server, logger);
    const reader = await provider.resumeSession(chat, undefined, launch(), { purpose: "history" });
    try {
      expect((await open(reader)).length).toBeGreaterThan(0);
    } finally {
      await reader.close();
    }

    const session = await resumeChatWithoutSubAgents(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({
        history: "index",
        threadReads: 0,
        subAgentThreads: 0,
      });
      expect(server.threadReads).toEqual([]);
      expect(expected.rewindCount).toBeGreaterThan(0);
      expect(resumeState(session)).toEqual(expected);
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

describe("resuming a paginated Codex thread", () => {
  // Codex 0.167 answered thread/resume of a 600-turn paginated thread with every turn, exactly as
  // thread/read did, and with backwards cursors anchored at the newest turn. Codex calls full
  // hydration of paginated threads deprecated, so a later release may send only the newest turns.
  const newestTwo = (id: string) => recordedThreadTurns(id).slice(-2);

  test("starts from Codex 0.167's answer, which holds every turn though it sends cursors", async () => {
    const expected = await fullRereadState();
    const server = resumeServer({
      userAgent: CURRENT_CODEX,
      resumeAnswer: paginatedResumeAnswer,
    });

    const session = await resumeChat(fixtureProvider(server));
    try {
      expect(server.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("reads the root thread when a later Codex's answer may leave older turns out", async () => {
    const expected = await fullRereadState();
    for (const resumeTurns of [undefined, newestTwo]) {
      const server = resumeServer({
        userAgent: LATER_CODEX,
        resumeTurns,
        resumeAnswer: paginatedResumeAnswer,
      });

      const session = await resumeChat(fixtureProvider(server), { timelineHeld: true });
      try {
        expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
        expect(resumeState(session)).toEqual(expected);
      } finally {
        await session.close();
      }
    }
  });

  test("an opened chat reads the root thread when a later Codex's answer left older turns out", async () => {
    const expected = await fullRereadState();
    const { logger, lines } = infoLog();
    const server = resumeServer({
      userAgent: LATER_CODEX,
      resumeTurns: newestTwo,
      resumeAnswer: paginatedResumeAnswer,
    });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({
        history: "read",
        indexMiss: "shape",
        rootFromResume: false,
      });
      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("an opened chat takes a later Codex's answer that starts at the first turn read before", async () => {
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
    const unchanged = resumeServer({ userAgent: LATER_CODEX, resumeAnswer: paginatedResumeAnswer });
    const unchangedProvider = fixtureProvider(unchanged);
    await openChat(unchangedProvider);
    const continued = resumeServer({
      userAgent: LATER_CODEX,
      resumeTurns: (id) => [...recordedThreadTurns(id), ...(id === ROOT ? [laterTurn] : [])],
      resumeAnswer: paginatedResumeAnswer,
    });
    const continuedProvider = fixtureProvider(continued);
    await openChat(continuedProvider);

    const sameShape = await resumeChat(unchangedProvider, { timelineHeld: true });
    const wentOn = await resumeChat(continuedProvider, { timelineHeld: true });
    try {
      expect(unchanged.threadReads).toEqual([]);
      expect(continued.threadReads).toEqual([CHILD, GRANDCHILD]);
      expect(resumeState(wentOn).latestTurn).toEqual({
        threadId: ROOT,
        turnId: "turn-from-another-client",
      });
    } finally {
      await Promise.all([sameShape.close(), wentOn.close()]);
    }
  });
});

describe("resuming a Codex chat whose goal starts a turn while it resumes", () => {
  const goalTurn: { id: string; items: unknown[]; itemsView: string; status: string } = {
    id: "goal-turn",
    items: [],
    itemsView: "full",
    status: "inProgress",
  };

  /** Codex answers thread/resume as the thread stood, then the goal's turn starts. */
  function goalServer(options: {
    resumeWithTurns: boolean;
    /** Starts the goal's turn just after the answer is sent instead of before it. */
    afterAnswer?: boolean;
    turn?: typeof goalTurn;
  }): ResumeServer {
    const turn = options.turn ?? goalTurn;
    const threadReads: string[] = [];
    const servers: FakeCodexAppServer[] = [];
    return {
      threadReads,
      servers,
      spawn: async () => {
        const loaded: string[] = [];
        let goalStarted = false;
        const server: FakeCodexAppServer = createFakeCodexAppServer({
          initialize: () => ({ userAgent: CURRENT_CODEX }),
          "thread/loaded/list": () => ({ data: [...loaded] }),
          "thread/resume": (params) => {
            const id = threadIdOf(params);
            loaded.push(id);
            const turns = recordedThreadTurns(id);
            const startGoal = () => {
              goalStarted = true;
              server.startsTurn({ threadId: ROOT, turnId: turn.id });
              for (const item of turn.items) {
                server.child.stdout.write(
                  `${JSON.stringify({
                    method: "item/completed",
                    params: { threadId: ROOT, turnId: turn.id, item },
                  })}\n`,
                );
              }
            };
            if (options.afterAnswer) setImmediate(startGoal);
            else startGoal();
            return options.resumeWithTurns ? { thread: { id, turns } } : {};
          },
          "thread/read": (params) => {
            const id = threadIdOf(params);
            threadReads.push(id);
            const turns = recordedThreadTurns(id);
            return {
              thread: { id, turns: id === ROOT && goalStarted ? [...turns, turn] : turns },
            };
          },
        });
        servers.push(server);
        return server.child;
      },
    };
  }

  async function goalRereadState() {
    const session = await resumeChat(fixtureProvider(goalServer({ resumeWithTurns: false })));
    try {
      return resumeState(session);
    } finally {
      await session.close();
    }
  }

  test("an opened chat reads the thread so the goal's turn stays the newest", async () => {
    const expected = await goalRereadState();
    const { logger, lines } = infoLog();
    const server = goalServer({ resumeWithTurns: true });
    const provider = fixtureProvider(server, logger);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "turnStarted" });
      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
      expect(resumeState(session).latestTurn).toEqual({ threadId: ROOT, turnId: goalTurn.id });
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("a chat that was not opened reads the root thread so the goal's turn stays the newest", async () => {
    const expected = await goalRereadState();
    const server = goalServer({ resumeWithTurns: true });

    const session = await resumeChat(fixtureProvider(server));
    try {
      expect(server.threadReads).toEqual([ROOT, CHILD, GRANDCHILD]);
      expect(resumeState(session).latestTurn).toEqual({ threadId: ROOT, turnId: goalTurn.id });
      expect(resumeState(session)).toEqual(expected);
    } finally {
      await session.close();
    }
  });

  test("an opened chat keeps the goal's turn and message that arrive just after the answer", async () => {
    // Codex sends the goal's turn after the thread/resume answer, so it can land while the resume
    // still checks the sub-agent rollouts, before it takes the index.
    const turn = {
      ...goalTurn,
      items: [
        {
          type: "userMessage",
          id: "item-goal-user",
          content: [{ type: "text", text: "keep going toward the goal", text_elements: [] }],
        },
      ],
    };
    const expected = await fullRereadState((id) =>
      id === ROOT ? [...recordedThreadTurns(ROOT), turn] : recordedThreadTurns(id),
    );
    expect(expected.latestTurn).toEqual({ threadId: ROOT, turnId: turn.id });
    expect(expected.rewindPoints.at(-1)).toEqual([
      "item-goal-user",
      { index: expected.rewindCount - 1, turnId: turn.id },
    ]);
    const server = goalServer({ resumeWithTurns: true, afterAnswer: true, turn });
    const provider = fixtureProvider(server);
    await openChat(provider);

    const session = await resumeChat(provider, { timelineHeld: true });
    try {
      await vi.waitFor(() => expect(resumeState(session)).toEqual(expected));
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
  constructor(server: ResumeServer, home: string, logger = createTestLogger()) {
    super(logger, { env: { CODEX_HOME: home } });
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

test("AgentManager answers an opened Codex chat's timeline first and resumes it only once its sub-agent threads are read", async () => {
  // Without its rollout the rest reads the child through an app-server, held until the resume
  // is asked for; the root's own rollout gives the timeline.
  rmSync(fixtureRolloutPath(codexHome, CHILD));
  const server = resumeServer();
  let asked!: () => void;
  const starting = new Promise<void>((resolve) => {
    asked = resolve;
  });
  let letStart!: () => void;
  const startable = new Promise<void>((resolve) => {
    letStart = resolve;
  });
  let spawns = 0;
  const held: ResumeServer = {
    ...server,
    spawn: async () => {
      spawns += 1;
      if (spawns === 1) {
        asked();
        await startable;
      }
      return server.spawn();
    },
  };
  const { logger, lines } = infoLog();
  const manager = new AgentManager({
    clients: { codex: new FixtureCodexClient(held, codexHome, logger) },
    logger,
  });
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-codex-resume-cwd-"));
  const metadata = { cwd: workdir, model: "gpt-5.4" };
  const record: StoredAgentRecord = {
    id: "00000000-0000-4000-8000-000000000452",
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
    await starting;
    expect(opened.rows.length).toBeGreaterThan(0);
    expect(server.threadReads).toEqual([]);

    const resuming = manager.resumeAgentFromPersistence(
      record.persistence!,
      { cwd: workdir },
      record.id,
    );
    // Given the time, a resume that did not wait for the rest would start its app-server.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spawns).toBe(1);
    letStart();
    const agent = await resuming;
    await manager.hydrateTimelineFromProvider(agent.id);

    // The rest read the child through app-server, which leaves its rollout unvouched for.
    expect(connectLine(lines)).toMatchObject({ history: "read", indexMiss: "subAgentRollout" });
    expect(server.threadReads).toEqual([CHILD, CHILD, GRANDCHILD]);
    expect(manager.fetchTimeline(agent.id, { direction: "tail", limit: 1000 }).rows).toEqual(
      opened.rows,
    );
    expect(manager.listProviderSubagents(agent.id).map((subagent) => subagent.id)).toEqual([
      CHILD,
      GRANDCHILD,
    ]);
    expect(resumeState(agent.session)).toEqual(await fullRereadState());
  } finally {
    letStart();
    await manager.closeAgent(record.id).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});
