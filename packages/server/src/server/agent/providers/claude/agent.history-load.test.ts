import fs from "node:fs";
import { open } from "node:fs/promises";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { collectSessionTurnEvents, streamSession } from "../test-utils/session-stream-adapter.js";
import { measureMainThreadWork } from "../../../../test-utils/main-thread-work.js";
import { createTestPaseoDaemon } from "../../../test-utils/paseo-daemon.js";
import { ClaudeAgentClient } from "./agent.js";
import { ClaudeHistorySlicer } from "./history-reader.js";
import { claudeProjectDirSync } from "./project-dir.js";
import type { ClaudeQueryFactory } from "./query.js";
import type { ClaudeRewindSdk } from "./rewind.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";
import { withClaudeReplayHistory } from "./transcript-history.js";

/**
 * A resumed Claude agent reads its transcript when something first needs it, never while the
 * session opens. A missing transcript leaves its timeline empty. An unreadable transcript
 * fails an explicit history read, with the cause and path in the daemon log.
 */

const SESSION_ID = "history-load-session";

/** Private state the tests below read or drive directly. */
interface ClaudeSessionInternals {
  userMessageIds: string[];
  ensurePersistedHistoryLoaded(reason: "history" | "turn" | "rewind"): Promise<void>;
  rebindConversationSession(sessionId: string): void;
}

function internals(session: AgentSession): ClaudeSessionInternals {
  return session as unknown as ClaudeSessionInternals;
}

function userMessageTexts(events: AgentStreamEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "timeline" && event.item.type === "user_message" ? [event.item.text] : [],
  );
}

interface LogRecord {
  level: number;
  msg: string;
  sessionId?: string;
  historyPath?: string;
  reason?: string;
  durationMs?: number;
  transcriptBytes?: number;
  subagentFiles?: number;
  subagentBytes?: number;
  timelineItems?: number;
  err?: { message?: string };
}

describe("ClaudeAgentSession persisted history load", () => {
  let tempRoot: string;
  let cwd: string;
  let configDir: string;
  let records: LogRecord[];

  function createClient(
    options: {
      queryFactory?: ClaudeQueryFactory;
      rewindSdk?: ClaudeRewindSdk;
    } = {},
  ): ClaudeAgentClient {
    return new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory: (options.queryFactory ??
        vi.fn(() => {
          throw new Error("history load must not start a query");
        })) as never,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.220",
      ...(options.rewindSdk ? { rewindSdk: options.rewindSdk } : {}),
    });
  }

  async function resume(
    supplied?: ClaudeAgentClient | ClaudeQueryFactory,
    rewindSdk?: ClaudeRewindSdk,
  ): Promise<AgentSession> {
    const client =
      supplied instanceof ClaudeAgentClient
        ? supplied
        : createClient({ queryFactory: supplied, rewindSdk });
    return client.resumeSession({ provider: "claude", sessionId: SESSION_ID }, { cwd });
  }

  function replyFactory(text: string): ClaudeQueryFactory {
    return (() => {
      const messages = [
        { type: "assistant", uuid: "live-reply", message: { content: text } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
  }

  async function drainHistory(session: AgentSession): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) events.push(event);
    return events;
  }

  async function resumeAndReplay(): Promise<AgentStreamEvent[]> {
    const session = await resume();
    try {
      return await drainHistory(session);
    } finally {
      await session.close();
    }
  }

  function transcriptPath(sessionId = SESSION_ID): string {
    return path.join(claudeProjectDirSync(cwd, { configDir }), `${sessionId}.jsonl`);
  }

  function writeTranscript(lines: unknown[], sessionId = SESSION_ID): void {
    const file = transcriptPath(sessionId);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  }

  function historyLogs(): LogRecord[] {
    return records.filter((record) => /history|transcript/i.test(record.msg));
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-load-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    records = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("resumes many records within a chunk-sized event-loop turn budget", async () => {
    const count = 3_072;
    const text = "🙂".repeat(128);
    const entries = Array.from({ length: count }, (_, index) =>
      JSON.stringify({ type: "assistant", message: { content: `${index}:${text}` } }),
    );
    entries.splice(count / 2, 0, JSON.stringify({ type: "system", subtype: "compact_boundary" }));
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.join("\n"));

    let turns = 0;
    let ticker: NodeJS.Immediate;
    function tick() {
      turns++;
      const deadline = performance.now() + 2;
      while (performance.now() < deadline) {}
      ticker = setImmediate(tick);
    }
    ticker = setImmediate(tick);

    const session = await resume().finally(() => clearImmediate(ticker));

    try {
      const messages = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "assistant_message") {
          messages.push(event.item.text);
        }
      }
      expect(messages).toEqual(Array.from({ length: count }, (_, index) => `${index}:${text}`));
      expect(turns).toBeLessThan(count);
    } finally {
      await session.close();
    }
  }, 30_000);

  test("yields during replay of a dense window with an expensive consumer", async () => {
    const file = transcriptPath();
    const count = 500;
    const record = JSON.stringify({ type: "assistant", message: { content: "saved reply" } });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, (record + "\n").repeat(count));

    await withClaudeReplayHistory(file, async (history) => {
      let turns = 0;
      let ticker: NodeJS.Immediate | undefined;
      function tick() {
        turns++;
        ticker = setImmediate(tick);
      }

      let entries = 0;
      try {
        for await (const _entry of history.parentEntries) {
          // Start counting after the read so only yields within the window count.
          ticker ??= setImmediate(tick);
          const deadline = performance.now() + 1;
          while (performance.now() < deadline) {}
          entries++;
        }
      } finally {
        if (ticker) clearImmediate(ticker);
      }
      expect(entries).toBe(count);
      expect(turns).toBeGreaterThanOrEqual(20);
    });
  });

  test("serves unrelated health requests while resuming 32 MiB of ordered history", async () => {
    const startedAt = performance.now();
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    const file = await open(transcriptPath(), "w");
    const text = "x".repeat(16 * 1024);
    let bytes = 0;
    let count = 0;
    try {
      while (bytes < 32 * 1024 * 1024) {
        const line =
          JSON.stringify({ type: "assistant", message: { content: `${count}:${text}` } }) + "\n";
        bytes += Buffer.byteLength(line);
        await file.write(line);
        count++;
      }
    } finally {
      await file.close();
    }
    const daemon = await createTestPaseoDaemon();
    let loading = true;
    let answeredDuringLoad = false;
    const health = fetch(`http://127.0.0.1:${daemon.port}/api/health`).then(async (response) => {
      expect(response.status).toBe(200);
      await response.text();
      answeredDuringLoad = loading;
      return undefined;
    });
    let session: AgentSession | undefined;
    try {
      const {
        result: { resumed: loadedSession, historyCount },
        blockingMs,
      } = await measureMainThreadWork("Claude history main-thread work", async () => {
        const resumed = await resume(replyFactory("live after large resume"));
        session = resumed;
        let index = 0;
        for await (const event of resumed.streamHistory()) {
          expect(event).toEqual({
            type: "timeline",
            provider: "claude",
            timestamp: undefined,
            item: { type: "assistant_message", text: `${index}:${text}` },
          });
          index++;
        }
        loading = false;
        await health;
        return { resumed, historyCount: index };
      });
      console.info(
        JSON.stringify({
          bytes,
          count,
          blockingMs,
          answeredDuringLoad,
          elapsedMs: performance.now() - startedAt,
        }),
      );
      expect(historyCount).toBe(count);
      expect(blockingMs).toBeLessThan(50);
      expect(answeredDuringLoad).toBe(true);
      const live = await collectSessionTurnEvents(loadedSession, "follow up");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after large resume" },
      ]);
    } finally {
      await session?.close();
      await daemon.close();
    }
  }, 60_000);

  test("rebinds ordered history before returning from rewind and accepts a live turn", async () => {
    const entries = [
      { type: "user", uuid: "u1", message: { content: "first" } },
      { type: "assistant", uuid: "a1", message: { content: "first reply" } },
      { type: "user", uuid: "u2", message: { content: "second" } },
      { type: "assistant", uuid: "a2", message: { content: "second reply" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));
    const forkId = "rebound-history";
    const forkFile = path.join(path.dirname(transcriptPath()), `${forkId}.jsonl`);
    writeFileSync(
      forkFile,
      entries
        .slice(0, 2)
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const forks: unknown[] = [];
    const late = {
      type: "assistant",
      uuid: "retired-reply",
      message: { content: "retired query" },
    };
    let pendingRead: ((value: unknown) => void) | undefined;
    let releaseRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      releaseRetirement = resolve;
    });
    let retirementStarted!: () => void;
    const retiring = new Promise<void>((resolve) => {
      retirementStarted = resolve;
    });
    let firstQuery = true;
    let retired = false;
    const queryFactory = (() => {
      if (!firstQuery) return replyFactory("live after rebind")({} as never);
      firstQuery = false;
      const messages = [
        { type: "assistant", uuid: "before-rebind", message: { content: "before rebind" } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          if (value) return { done: false, value };
          if (retired) return { done: true, value: undefined };
          return new Promise((resolve) => {
            pendingRead = resolve;
          });
        },
        close() {
          retired = true;
          pendingRead?.({ done: false, value: late });
        },
        async return() {
          retirementStarted();
          await retirementGate;
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession(sessionId, options) {
        forks.push({ sessionId, ...options });
        return { sessionId: forkId };
      },
    });
    try {
      const original = await Array.fromAsync(session.streamHistory());
      expect(original).toHaveLength(4);
      await collectSessionTurnEvents(session, "before rewind");
      const emitted: AgentStreamEvent[] = [];
      const subscription = session.subscribe((event) => emitted.push(event));
      let rewindDone = false;
      const rewind = (async () => {
        await session.revertConversation!({ messageId: "u2" });
        rewindDone = true;
      })();
      await retiring;
      let historyDone = false;
      const reading = (async () => {
        const history = await Array.fromAsync(session.streamHistory());
        historyDone = true;
        return history;
      })();
      const readingAgain = Array.fromAsync(session.streamHistory());
      await Promise.resolve();
      expect(rewindDone).toBe(false);
      expect(historyDone).toBe(false);
      releaseRetirement();
      await rewind;
      subscription();
      expect(retired).toBe(true);
      expect(
        emitted.filter(
          (event) => event.type === "timeline" && event.item.type === "assistant_message",
        ),
      ).toEqual([
        {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            text: `Claude switched to a new session: ${SESSION_ID} -> ${forkId}`,
          },
        },
      ]);
      expect(forks).toEqual([
        { sessionId: SESSION_ID, upToMessageId: "a1", transcriptPath: transcriptPath() },
      ]);
      expect(session.id).toBe(forkId);
      const [history, secondRead] = await Promise.all([reading, readingAgain]);
      expect(history).toEqual(original.slice(0, 2));
      expect(secondRead).toEqual([]);
      const live = await collectSessionTurnEvents(session, "continue the fork");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after rebind" },
      ]);
    } finally {
      releaseRetirement();
      await session.close();
    }
  });

  test("reports a failed rewind without poisoning readiness when query retirement throws", async () => {
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(
      transcriptPath(),
      [
        { type: "user", uuid: "u1", message: { content: "first" } },
        { type: "assistant", uuid: "a1", message: { content: "reply" } },
        { type: "user", uuid: "u2", message: { content: "second" } },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    let firstQuery = true;
    let finishRead: ((value: unknown) => void) | undefined;
    const queryFactory = ((input) => {
      const query = replyFactory(
        firstQuery ? "before retirement" : "still available",
        firstQuery ? "before-retirement" : "live-reply",
      )(input);
      if (!firstQuery) return query;
      firstQuery = false;
      let reads = 0;
      return {
        ...query,
        async next() {
          if (++reads <= 2) return query.next();
          return new Promise((resolve) => {
            finishRead = resolve;
          });
        },
        close() {
          finishRead?.({ done: true, value: undefined });
          throw new Error("retirement failed");
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession() {
        return { sessionId: "failed-rebind" };
      },
    });
    try {
      await Array.fromAsync(session.streamHistory());
      await collectSessionTurnEvents(session, "before rewind");
      await expect(session.revertConversation!({ messageId: "u2" })).rejects.toThrow(
        "retirement failed",
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to rebind Claude session",
          sessionId: "failed-rebind",
          err: expect.objectContaining({ message: "retirement failed" }),
        }),
      );
      expect(session.id).toBe(SESSION_ID);
      const live = await collectSessionTurnEvents(session, "after failed rebind");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([{ type: "assistant_message", messageId: "live-reply", text: "still available" }]);
    } finally {
      await session.close();
    }
  });

  test.each(["file_path", "files"])(
    "replays %s without probing targets and preserves live existence checks",
    async (field) => {
      const existingPath = path.join(cwd, "existing.txt");
      const missingPath = path.join(cwd, "missing.txt");
      writeFileSync(existingPath, "existing");
      const targets = [existingPath, missingPath];
      const inputs = targets.map((target) => ({
        [field]: field === "files" ? [target] : target,
      }));
      const toolBlocks = inputs.map((input, index) => ({
        type: "tool_use",
        id: `change-${index}`,
        name: "FileChange",
        input,
      }));
      const resultBlocks = toolBlocks.map((block) => ({
        type: "tool_result",
        tool_use_id: block.id,
        content: "done",
      }));
      const transcript = [
        { type: "user", message: { content: "Change files" } },
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "assistant", message: { content: "Finished" } },
      ];
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      writeFileSync(transcriptPath(), transcript.map((entry) => JSON.stringify(entry)).join("\n"));

      // Observe the real filesystem calls; neither existing nor missing targets are mocked.
      const exists = vi.spyOn(fs, "existsSync");
      const liveMessages = [
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      const queryFactory = vi.fn();
      queryFactory.mockReturnValue({
        async next() {
          const value = liveMessages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      });
      const session = await resume(queryFactory);
      try {
        const history: AgentStreamEvent[] = [];
        for await (const event of session.streamHistory()) history.push(event);
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual(
          [],
        );
        const running = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "running",
          error: null,
          detail: { type: "unknown", input, output: null },
        }));
        const completed = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input,
            output: {
              output: "done",
              files: [{ path: index === 0 ? "existing.txt" : "missing.txt", kind: "update" }],
            },
          },
        }));
        expect(history).toEqual(
          [
            { type: "user_message", text: "Change files" },
            ...running,
            ...completed,
            { type: "assistant_message", text: "Finished" },
          ].map((item) => ({ type: "timeline", provider: "claude", timestamp: undefined, item })),
        );

        exists.mockClear();
        const live = await collectSessionTurnEvents(session, "Change files again");
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual([
          [existingPath],
          [missingPath],
        ]);
        const liveCompleted = live.flatMap((event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.status === "completed"
            ? [event.item]
            : [],
        );
        const missing = completed[1];
        expect(liveCompleted).toEqual([
          completed[0],
          {
            ...missing,
            detail: {
              ...missing.detail,
              output: { output: "done", files: [{ path: "missing.txt", kind: "add" }] },
            },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test.each(["parent", "subagent"])(
    "replays %s Write and Edit calls without probing their targets",
    async (scope) => {
      const filePath = path.join(cwd, "unavailable", "file.txt");
      const content = ["Write", "Edit"].map((name) => ({
        type: "tool_use",
        id: name,
        name,
        input: { file_path: filePath },
      }));
      const entry = { type: "assistant", message: { content } };
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      if (scope === "subagent") {
        const directory = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, "agent-child.meta.json"),
          JSON.stringify({ toolUseId: "task" }),
        );
        writeFileSync(
          path.join(directory, "agent-child.jsonl"),
          JSON.stringify({
            ...entry,
            isSidechain: true,
            agentId: "child",
          }),
        );
        writeFileSync(
          transcriptPath(),
          JSON.stringify({
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "task",
                  name: "Task",
                  input: { description: "Change files" },
                },
              ],
            },
          }),
        );
      } else {
        writeFileSync(transcriptPath(), JSON.stringify(entry));
      }

      const exists = vi.spyOn(fs, "existsSync");
      const session = await resume();
      try {
        const items = [];
        for await (const event of session.streamHistory()) {
          if (scope === "parent" && event.type === "timeline") items.push(event.item);
          if (event.type === "provider_subagent" && event.event.type === "timeline") {
            items.push(event.event.item);
          }
        }
        expect(exists.mock.calls.filter(([target]) => target === filePath)).toEqual([]);
        expect(items).toEqual([
          {
            type: "tool_call",
            callId: "Write",
            name: "Write",
            status: "running",
            error: null,
            detail: { type: "write", filePath },
          },
          {
            type: "tool_call",
            callId: "Edit",
            name: "Edit",
            status: "running",
            error: null,
            detail: { type: "edit", filePath },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test("logs the resolved transcript path when the transcript does not exist", async () => {
    await resumeAndReplay();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.info,
        msg: "No Claude transcript to load history from",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
      }),
    );
  });

  test("logs a warning with the error when the transcript cannot be read", async () => {
    // A directory at the transcript path exists but cannot be read as a file.
    mkdirSync(transcriptPath(), { recursive: true });

    await expect(resumeAndReplay()).rejects.toMatchObject({ code: "EISDIR" });

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.warn,
        msg: "Failed to load Claude history from transcript",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
        err: expect.objectContaining({ message: expect.stringContaining("EISDIR") }),
      }),
    );
  });

  test("retries a failed transcript read without reopening the session", async () => {
    mkdirSync(transcriptPath(), { recursive: true });
    const session = await resume();
    try {
      // The turn starts one shared read. History and rewind must get the error even
      // when the first caller is allowed to continue without the transcript.
      await Promise.all([
        expect(internals(session).ensurePersistedHistoryLoaded("turn")).resolves.toBeUndefined(),
        expect(drainHistory(session)).rejects.toMatchObject({ code: "EISDIR" }),
        expect(internals(session).ensurePersistedHistoryLoaded("rewind")).rejects.toMatchObject({
          code: "EISDIR",
        }),
      ]);
      expect(
        historyLogs().filter((record) => record.level === pino.levels.values.warn),
      ).toHaveLength(1);
      rmSync(transcriptPath(), { recursive: true });
      writeTranscript([
        { type: "user", uuid: "first-user", message: { role: "user", content: "existing parent" } },
      ]);
      expect(userMessageTexts(await drainHistory(session))).toEqual(["existing parent"]);
      expect(await drainHistory(session)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("keeps the parent timeline when a listed subagent transcript disappears before open", async () => {
    writeTranscript([
      { type: "user", uuid: "first-user", message: { role: "user", content: "existing parent" } },
    ]);
    const side = path.join(
      path.dirname(transcriptPath()),
      SESSION_ID,
      "subagents",
      "agent-child.jsonl",
    );
    mkdirSync(path.dirname(side), { recursive: true });
    writeFileSync(side, "{}\n");
    const original = fs.createReadStream;
    const stream = vi.spyOn(fs, "createReadStream").mockImplementation((file, options) => {
      if (file === side) rmSync(side);
      return original(file, options);
    });
    syncBuiltinESMExports();
    try {
      expect(userMessageTexts(await resumeAndReplay())).toEqual(["existing parent"]);
      expect(stream.mock.calls.some(([file]) => file === side)).toBe(true);
    } finally {
      stream.mockRestore();
      syncBuiltinESMExports();
    }
  });

  test("replays a message steered into a running turn as the user's message", async () => {
    const queued = (commandMode: string, prompt: unknown, sourceUuid?: string) => ({
      type: "attachment",
      uuid: `attachment-${commandMode}`,
      parentUuid: "a1",
      attachment: {
        type: "queued_command",
        commandMode,
        prompt,
        ...(sourceUuid ? { source_uuid: sourceUuid } : {}),
      },
    });
    const entries = [
      { type: "user", uuid: "u1", parentUuid: null, message: { content: "first" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { content: "working" } },
      queued("prompt", [{ type: "text", text: "steered while working" }], "steered-1"),
      queued("task-notification", "<task-notification><task-id>t1</task-id></task-notification>"),
      { type: "assistant", uuid: "a2", parentUuid: "a1", message: { content: "answer" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));

    const session = await resume();
    try {
      const users = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "user_message") users.push(event.item);
      }
      expect(users).toEqual([
        { type: "user_message", text: "first", messageId: "u1" },
        { type: "user_message", text: "steered while working", messageId: "steered-1" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("loads readable history when the temporary directory is unavailable", async () => {
    const file = transcriptPath();
    const entry = { type: "assistant", message: { content: [{ type: "text", text: "saved" }] } };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(entry));
    const unavailable = path.join(tempRoot, "unavailable-tmp");
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, unavailable);
    await withClaudeReplayHistory(file, async (history) => {
      expect(await Array.fromAsync(history.parentEntries)).toEqual([entry]);
    });
  });

  test.each(["parent", "child", "workflow"])(
    "preserves indexed %s history when its transcript disappears between passes",
    async (target) => {
      const parent = transcriptPath();
      const sessionDirectory = parent.slice(0, -".jsonl".length);
      const child = path.join(sessionDirectory, "subagents", "agent-child.jsonl");
      const workflow = path.join(
        sessionDirectory,
        "subagents",
        "workflows",
        "wf_test",
        "agent-child.jsonl",
      );
      const parentEntry = {
        type: "assistant",
        message: { content: [{ type: "text", text: "parent" }] },
      };
      const childEntry = { ...parentEntry, isSidechain: true, agentId: "child" };
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, JSON.stringify(parentEntry));
      writeFileSync(child, JSON.stringify(childEntry));
      writeFileSync(workflow, JSON.stringify(childEntry));
      await withClaudeReplayHistory(parent, async (history) => {
        rmSync({ parent, child, workflow }[target]);
        // Ownership facts and visible payloads are separate passes over the same source.
        for (let pass = 0; pass < 2; pass++) {
          expect(await Array.fromAsync(history.parentEntries)).toEqual([parentEntry]);
          expect(history.subagents).toHaveLength(1);
          expect(await Array.fromAsync(history.subagents[0]!.entries)).toEqual([childEntry]);
          expect(await Array.fromAsync(history.workflowEntriesByRunId.get("wf_test")!)).toEqual([
            childEntry,
          ]);
        }
      });
    },
  );

  test.each(["return", "throw"])(
    "replays oversized records and closes every source after callback %s",
    async (exit) => {
      const parent = transcriptPath();
      const directory = path.join(parent.slice(0, -".jsonl".length), "subagents");
      const child = path.join(directory, "agent-child.jsonl");
      const workflow = path.join(directory, "workflows", "wf_test", "agent-child.jsonl");
      const notification = {
        type: "system",
        subtype: "task_notification",
        task_id: "task-id",
        status: "completed",
      };
      const result = {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tool-id", content: "é".repeat(600 * 1024) },
          ],
        },
      };
      const parentRecords = [notification, result, notification];
      const childRecords = parentRecords.map((entry) => ({
        ...entry,
        isSidechain: true,
        agentId: "child",
      }));
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, parentRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(child, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(workflow, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));

      const sources: AsyncIterable<unknown>[] = [];
      const failure = new Error("consumer failed");
      const replay = withClaudeReplayHistory(parent, async (history) => {
        const parentEntries = await Array.fromAsync(history.parentEntries);
        const firstId = expect.stringMatching(/^task_notification_.*_1$/);
        const secondId = expect.stringMatching(/^task_notification_.*_2$/);
        expect(parentEntries).toEqual([
          { ...notification, notificationId: firstId },
          result,
          { ...notification, notificationId: secondId },
        ]);
        const [first, , last] = parentEntries;
        const childEntries = history.subagents[0]!.entries;
        const workflowEntries = history.workflowEntriesByRunId.get("wf_test")!;
        sources.push(history.parentEntries, childEntries, workflowEntries);
        const expectedChildEntries = [
          { ...childRecords[0], notificationId: first!.notificationId },
          childRecords[1],
          { ...childRecords[2], notificationId: last!.notificationId },
        ];
        expect(await Array.fromAsync(childEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(workflowEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(history.parentEntries)).toEqual(parentEntries);
        if (exit === "throw") throw failure;
      });
      if (exit === "throw") await expect(replay).rejects.toBe(failure);
      else await replay;

      // Reading again probes whether replay released each descriptor when the callback ended.
      for (const source of sources) {
        await expect(source[Symbol.asyncIterator]().next()).rejects.toMatchObject({
          code: "EBADF",
        });
      }
    },
  );

  // chmod does not remove read access on Windows, or for root.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "logs a warning with the error when Claude's project folders cannot be listed",
    async () => {
      // The transcript is not under cwd's folder, so the lookup lists the other project folders.
      mkdirSync(path.join(configDir, "projects"), { recursive: true });
      chmodSync(path.join(configDir, "projects"), 0o000);

      try {
        await expect(resumeAndReplay()).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        chmodSync(path.join(configDir, "projects"), 0o755);
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to load Claude history from transcript",
          sessionId: SESSION_ID,
          err: expect.objectContaining({ message: expect.stringContaining("EACCES") }),
        }),
      );
    },
  );

  test("does not read the transcript while the session only opens", async () => {
    // Any read of this path fails loudly, so a read at open would leave a warning behind.
    mkdirSync(transcriptPath(), { recursive: true });

    const opened = await resume();
    try {
      // A second session reads the same path on demand. By the time its read has failed, a read
      // the first one started when it opened, earlier and identical, has failed and logged too.
      // Closing the first session sooner would abandon such a read before it could log.
      const reader = await resume();
      try {
        await expect(drainHistory(reader)).rejects.toMatchObject({ code: "EISDIR" });
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        await reader.close();
      }
    } finally {
      await opened.close();
    }

    expect(historyLogs()).toEqual([
      expect.objectContaining({
        level: pino.levels.values.warn,
        msg: "Failed to load Claude history from transcript",
      }),
    ]);
  });

  test("a read superseded by a rebind leaves nothing of the old session behind", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "first-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "first prompt" },
      },
    ]);
    writeTranscript(
      [
        {
          type: "user",
          uuid: "other-user",
          timestamp: "2026-11-01T00:00:00.000Z",
          message: { role: "user", content: "other prompt" },
        },
      ],
      "other-session",
    );
    const session = await resume();

    try {
      // A transcript this small is read without a single pause, the only place a read used to
      // notice it was superseded.
      const reading = internals(session).ensurePersistedHistoryLoaded("history");
      internals(session).rebindConversationSession("other-session");
      await reading;

      expect(userMessageTexts(await drainHistory(session))).toEqual(["other prompt"]);
      expect(internals(session).userMessageIds).toEqual(["other-user"]);
    } finally {
      await session.close();
    }
  });

  test("a read in flight when the session closes stops without applying anything", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "closed-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "prompt of a closed session" },
      },
    ]);
    const session = await resume();

    const reading = internals(session).ensurePersistedHistoryLoaded("history");
    await session.close();
    await reading;

    expect(internals(session).userMessageIds).toEqual([]);
    expect(historyLogs()).toEqual([]);
  });

  test("rewinds a reopened session whose timeline the daemon still holds", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "history-user-1",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "first" },
      },
      {
        type: "assistant",
        uuid: "history-assistant-1",
        timestamp: "2026-11-01T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "one" }] },
      },
      {
        type: "user",
        uuid: "history-user-2",
        timestamp: "2026-11-01T00:00:02.000Z",
        message: { role: "user", content: "second" },
      },
      {
        type: "assistant",
        uuid: "history-assistant-2",
        timestamp: "2026-11-01T00:00:03.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "two" }] },
      },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    // Neither a replay nor a turn has read the transcript; the rewind has to.
    const session = await resume(createClient({ rewindSdk }));

    try {
      await session.revertConversation?.({ messageId: "history-user-2" });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "history-assistant-1" }]);
  });

  test("logs how long the read took and how much it read", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "history-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "summarize the docs" },
      },
      {
        type: "assistant",
        uuid: "history-assistant",
        timestamp: "2026-11-01T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "task-call", name: "Task", input: {} }],
        },
      },
    ]);
    const subagentDir = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    const subagentPath = path.join(subagentDir, "agent-child.jsonl");
    writeFileSync(
      subagentPath,
      `${JSON.stringify({
        type: "assistant",
        isSidechain: true,
        agentId: "child",
        message: { role: "assistant", content: [{ type: "text", text: "child output" }] },
      })}\n`,
    );

    await resumeAndReplay();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.info,
        msg: "Loaded Claude history from transcript",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
        reason: "history",
        durationMs: expect.any(Number),
        transcriptBytes: statSync(transcriptPath()).size,
        subagentFiles: 1,
        subagentBytes: statSync(subagentPath).size,
        timelineItems: expect.any(Number),
      }),
    );
  });

  test("keeps the event loop turning while a large history replays", async () => {
    // About 15MB of parent transcript and 14MB across 24 subagents, each large enough that
    // replaying it without pauses alone exceeds the bound below.
    writeLargeSession({
      transcriptPath: transcriptPath(),
      subagents: 24,
      turnsPerSubagent: 160,
      parentTurns: 4000,
    });
    let longestPauseMs = 0;
    let probing = true;
    let lastTick = performance.now();
    const probe = (): void => {
      const now = performance.now();
      longestPauseMs = Math.max(longestPauseMs, now - lastTick);
      lastTick = now;
      if (probing) setImmediate(probe);
    };

    const startedAt = performance.now();
    setImmediate(probe);
    const session = await resume();
    let events: AgentStreamEvent[];
    try {
      events = await drainHistory(session);
    } finally {
      probing = false;
      // A replay that never let the probe run is one pause from the last tick to now.
      longestPauseMs = Math.max(longestPauseMs, performance.now() - lastTick);
      await session.close();
    }
    const replayMs = performance.now() - startedAt;

    expect(events.length).toBeGreaterThan(10_000);
    // Replaying this history synchronously stalls the loop for the whole replay, and longer on a
    // slower machine. Read in slices, no single pause comes close to that.
    expect(longestPauseMs).toBeLessThan(Math.max(80, replayMs / 3));
  });

  test("keeps the event loop turning while a large workflow replays", async () => {
    // About 16MB: eight workflow children of 10,000 rows each, taking turns in time.
    writeWorkflowSession({
      transcriptPath: transcriptPath(),
      children: 8,
      rowsPerChild: 10_000,
      blocksPerRow: 1,
    });
    let longestPauseMs = 0;
    let probing = true;
    let lastTick = performance.now();
    const probe = (): void => {
      const now = performance.now();
      longestPauseMs = Math.max(longestPauseMs, now - lastTick);
      lastTick = now;
      if (probing) setImmediate(probe);
    };

    const startedAt = performance.now();
    setImmediate(probe);
    const session = await resume();
    let events: AgentStreamEvent[];
    try {
      events = await drainHistory(session);
    } finally {
      probing = false;
      longestPauseMs = Math.max(longestPauseMs, performance.now() - lastTick);
      await session.close();
    }
    const replayMs = performance.now() - startedAt;

    expect(events.filter((event) => event.type === "provider_subagent").length).toBeGreaterThan(
      80_000,
    );
    // Sorting the rows in one go held the loop for over a third of this replay, and converting
    // them without a pause for half of it.
    expect(longestPauseMs).toBeLessThan(Math.max(80, replayMs / 8));
  });

  test("may pause between any two subagent events it rebuilds", async () => {
    // One row is converted in one go, but the events made from its blocks need not be.
    writeWorkflowSession({
      transcriptPath: transcriptPath(),
      children: 1,
      rowsPerChild: 1,
      blocksPerRow: 5_000,
    });
    // Every slice runs out at once, so the read pauses wherever it may.
    const due = vi.spyOn(ClaudeHistorySlicer.prototype, "due", "get").mockReturnValue(true);
    const pause = vi.spyOn(ClaudeHistorySlicer.prototype, "pause");
    const session = await resume();
    let pausesWhileReading: number;
    let events: AgentStreamEvent[];
    try {
      await internals(session).ensurePersistedHistoryLoaded("history");
      pausesWhileReading = pause.mock.calls.length;
      events = await drainHistory(session);
    } finally {
      due.mockRestore();
      pause.mockRestore();
      await session.close();
    }

    const subagentEvents = events.filter((event) => event.type === "provider_subagent");
    expect(subagentEvents.length).toBeGreaterThan(5_000);
    expect(pausesWhileReading).toBeGreaterThanOrEqual(subagentEvents.length);
  });

  test("replays a subagent with more rows than one call can take as arguments", async () => {
    writeTranscript([
      {
        type: "assistant",
        uuid: "history-assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "task-call", name: "Task", input: {} }],
        },
      },
    ]);
    const subagentDir = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    const blocks = Array.from({ length: 200_000 }, () => ({ type: "text", text: "x" }));
    writeFileSync(
      path.join(subagentDir, "agent-child.jsonl"),
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        agentId: "child",
        message: { role: "assistant", content: blocks },
      }),
    );
    writeFileSync(
      path.join(subagentDir, "agent-child.meta.json"),
      JSON.stringify({ toolUseId: "task-call" }),
    );

    const events = await resumeAndReplay();

    expect(events.filter((event) => event.type === "provider_subagent").length).toBeGreaterThan(
      200_000,
    );
    expect(historyLogs().filter((record) => record.level >= pino.levels.values.warn)).toEqual([]);
  });

  test("a turn started before the history is read continues its task list and rewind order", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "history-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "plan the work" },
      },
      {
        type: "assistant",
        uuid: "history-assistant",
        timestamp: "2026-11-01T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "history-task-call",
              name: "TaskCreate",
              input: { subject: "history task" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "history-task-result",
        timestamp: "2026-11-01T00:00:02.000Z",
        toolUseResult: { task: { id: "1", subject: "history task" } },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "history-task-call", content: "created" }],
        },
      },
    ]);
    const conversation = createLiveTaskConversation();
    const rewindSdk = new FakeClaudeSdk();
    const session = await resume(
      createClient({ queryFactory: conversation.queryFactory, rewindSdk }),
    );
    const events: AgentStreamEvent[] = [];

    try {
      for await (const event of streamSession(session, "add a task")) events.push(event);
      await session.revertConversation?.({ messageId: conversation.userMessageIds[0]! });
    } finally {
      await session.close();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: {
          type: "todo",
          items: [
            expect.objectContaining({ id: "1", text: "history task" }),
            expect.objectContaining({ id: "2", text: "live task" }),
          ],
        },
      }),
    );
    // The live turn's rewind target is the history's last answered turn.
    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "history-assistant" }]);
  });

  test("keeps a turn's prompt as a rewind candidate when Claude does not echo it", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "history-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "plan the work" },
      },
    ]);
    const conversation = createLiveTaskConversation({ echoPrompt: false });
    const session = await resume(createClient({ queryFactory: conversation.queryFactory }));

    try {
      await drainTurn(session, "add a task");
      expect(internals(session).userMessageIds).toEqual([
        "history-user",
        conversation.userMessageIds[0],
      ]);
    } finally {
      await session.close();
    }
  });

  test("does not replay as history a prompt Claude writes while the transcript is read", async () => {
    writeTranscript([
      {
        type: "user",
        uuid: "history-user",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: "user", content: "plan the work" },
      },
      {
        type: "assistant",
        uuid: "history-assistant",
        timestamp: "2026-11-01T00:00:01.000Z",
        // Long enough that the read is still going when Claude appends to the file.
        message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1_500_000) }] },
      },
    ]);
    const liveRows = (userMessageId: string): string =>
      [
        {
          type: "user",
          uuid: userMessageId,
          timestamp: "2026-11-01T00:01:00.000Z",
          message: { role: "user", content: "add a task" },
        },
        {
          type: "assistant",
          uuid: "live-assistant",
          timestamp: "2026-11-01T00:01:01.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "on it" }] },
        },
      ]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join("");
    // Claude records a prompt in the transcript as soon as it receives it.
    const conversation = createLiveTaskConversation({
      onPrompt: (userMessageId) => appendFileSync(transcriptPath(), liveRows(userMessageId)),
    });
    const session = await resume(createClient({ queryFactory: conversation.queryFactory }));

    try {
      await drainTurn(session, "add a task");
      expect(userMessageTexts(await drainHistory(session))).toEqual(["plan the work"]);
      expect(internals(session).userMessageIds).toEqual([
        "history-user",
        conversation.userMessageIds[0],
      ]);
    } finally {
      await session.close();
    }
  });
});

async function drainTurn(session: AgentSession, prompt: string): Promise<void> {
  for await (const event of streamSession(session, prompt)) {
    if (event.type === "turn_failed") throw new Error(`turn failed: ${JSON.stringify(event)}`);
  }
}

function writeLargeSession(options: {
  transcriptPath: string;
  subagents: number;
  turnsPerSubagent: number;
  parentTurns: number;
}): void {
  const output = "synthetic tool output ".repeat(150);
  const sessionDir = path.join(
    path.dirname(options.transcriptPath),
    path.basename(options.transcriptPath, ".jsonl"),
  );
  const subagentDir = path.join(sessionDir, "subagents");
  mkdirSync(subagentDir, { recursive: true });
  let sequence = 0;
  const turn = (base: Record<string, unknown>): string[] => {
    sequence += 1;
    const callId = `call-${sequence}`;
    return [
      { ...base, type: "user", uuid: `user-${sequence}`, message: { role: "user", content: "go" } },
      {
        ...base,
        type: "assistant",
        uuid: `assistant-${sequence}`,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `step ${sequence}` },
            { type: "tool_use", id: callId, name: "Bash", input: { command: `echo ${sequence}` } },
          ],
        },
      },
      {
        ...base,
        type: "user",
        uuid: `result-${sequence}`,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: callId, content: output }],
        },
      },
    ].map((entry) => JSON.stringify(entry));
  };

  const parentLines: string[] = [];
  for (let index = 0; index < options.subagents; index += 1) {
    const agentId = `child${index}`;
    const taskCallId = `task-call-${index}`;
    parentLines.push(
      JSON.stringify({
        type: "assistant",
        uuid: `task-${index}`,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: taskCallId,
              name: "Task",
              input: { description: `child ${index}` },
            },
          ],
        },
      }),
    );
    const childLines: string[] = [];
    for (let step = 0; step < options.turnsPerSubagent; step += 1) {
      childLines.push(...turn({ isSidechain: true, agentId }));
    }
    writeFileSync(path.join(subagentDir, `agent-${agentId}.jsonl`), childLines.join("\n"));
    writeFileSync(
      path.join(subagentDir, `agent-${agentId}.meta.json`),
      JSON.stringify({ agentType: "general-purpose", toolUseId: taskCallId }),
    );
  }
  for (let step = 0; step < options.parentTurns; step += 1) parentLines.push(...turn({}));
  writeFileSync(options.transcriptPath, parentLines.join("\n"));
}

/** A transcript whose Workflow run wrote child transcripts whose rows take turns in time. */
function writeWorkflowSession(options: {
  transcriptPath: string;
  children: number;
  rowsPerChild: number;
  blocksPerRow: number;
}): void {
  const runId = "wf_history-load-run";
  const toolUseId = "workflow-call";
  const sessionDir = path.join(
    path.dirname(options.transcriptPath),
    path.basename(options.transcriptPath, ".jsonl"),
  );
  mkdirSync(path.join(sessionDir, "workflows"), { recursive: true });
  writeFileSync(
    options.transcriptPath,
    [
      {
        type: "assistant",
        uuid: "workflow-assistant",
        timestamp: "2026-11-01T00:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: toolUseId, name: "Workflow", input: {} }],
        },
      },
      {
        type: "user",
        uuid: "workflow-result",
        timestamp: "2026-11-01T00:00:01.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content: `Workflow launched in background.\nRun ID: ${runId}`,
            },
          ],
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  writeFileSync(
    path.join(sessionDir, "workflows", `${runId}.json`),
    JSON.stringify({ runId, summary: "Large workflow", status: "completed" }),
  );
  const childDir = path.join(sessionDir, "subagents", "workflows", runId);
  mkdirSync(childDir, { recursive: true });
  const startedAt = Date.parse("2026-11-01T00:00:02.000Z");
  for (let child = 0; child < options.children; child += 1) {
    const agentId = `workflow-child-${child}`;
    const lines: string[] = [];
    for (let row = 0; row < options.rowsPerChild; row += 1) {
      const blocks = Array.from({ length: options.blocksPerRow }, (_, block) => ({
        type: "text",
        text: `child ${child} row ${row} block ${block}`,
      }));
      lines.push(
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          agentId,
          timestamp: new Date(startedAt + (row * options.children + child) * 1000).toISOString(),
          message: { role: "assistant", content: blocks },
        }),
      );
    }
    writeFileSync(path.join(childDir, `agent-${agentId}.jsonl`), lines.join("\n"));
  }
}

/** Claude echoes the prompt (unless told not to), creates a task, and answers. */
function createLiveTaskConversation(
  options: { echoPrompt?: boolean; onPrompt?: (userMessageId: string) => void } = {},
): {
  queryFactory: ReturnType<typeof vi.fn>;
  userMessageIds: string[];
} {
  const userMessageIds: string[] = [];
  const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const closedRef = { value: false };
    const wake = () => waiters.shift()?.();
    const enqueue = (message: Record<string, unknown>) => {
      queued.push(message);
      wake();
    };

    void (async () => {
      for await (const sent of prompt) {
        const userMessageId = String((sent as { uuid?: unknown }).uuid);
        userMessageIds.push(userMessageId);
        options.onPrompt?.(userMessageId);
        enqueue({
          type: "system",
          subtype: "init",
          session_id: SESSION_ID,
          permissionMode: "default",
          model: "claude-sonnet-4-6",
        });
        if (options.echoPrompt !== false) {
          enqueue({
            type: "user",
            uuid: userMessageId,
            session_id: SESSION_ID,
            message: { role: "user", content: [{ type: "text", text: "add a task" }] },
          });
        }
        enqueue({
          type: "assistant",
          uuid: "live-assistant",
          session_id: SESSION_ID,
          message: {
            id: "live-assistant",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "live-task-call",
                name: "TaskCreate",
                input: { subject: "live task" },
              },
            ],
          },
        });
        enqueue({
          type: "user",
          uuid: "live-task-result",
          session_id: SESSION_ID,
          toolUseResult: { task: { id: "2", subject: "live task" } },
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "live-task-call", content: "created" }],
          },
        });
        enqueue({
          type: "result",
          subtype: "success",
          uuid: "live-result",
          session_id: SESSION_ID,
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: "",
          total_cost_usd: 0,
          usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          permission_denials: [],
        });
      }
      closedRef.value = true;
      wake();
    })();

    return {
      next: vi.fn(async () => {
        while (queued.length === 0 && !closedRef.value) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        if (queued.length === 0) return { done: true, value: undefined };
        return { done: false, value: queued.shift() };
      }),
      interrupt: vi.fn(async () => undefined),
      return: vi.fn(async () => {
        closedRef.value = true;
        wake();
        return undefined;
      }),
      close: vi.fn(() => {
        closedRef.value = true;
        wake();
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedModels: vi.fn(async () => []),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  return { queryFactory, userMessageIds };
}
