import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentSession } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

// A query that answers one turn and then stays open, as a live Claude process does.
function createQueryMock(): Query {
  const events: unknown[] = [
    {
      type: "system",
      subtype: "init",
      session_id: "claude-launch-race-session",
      permissionMode: "default",
      model: "opus",
    },
    { type: "assistant", message: { content: "DONE" } },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
      total_cost_usd: 0,
    },
  ];
  let index = 0;
  return {
    next: vi.fn(async () => {
      if (index < events.length) return { done: false, value: events[index++] };
      return new Promise<never>(() => undefined);
    }),
    return: vi.fn(async () => ({ done: true, value: undefined })),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    applyFlagSettings: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query;
}

/** Holds the Claude binary lookup, the first await of a launch, until the test releases it. */
function createHeldBinary(): { resolveBinary: () => Promise<string>; release: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    resolveBinary: async () => {
      await held;
      return "/test/claude/bin";
    },
    release,
  };
}

async function createSession(input: {
  queryFactory: (input: ClaudeQueryInput) => Query;
  resolveBinary: () => Promise<string>;
  model?: string;
}): Promise<AgentSession> {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: input.queryFactory,
    resolveBinary: input.resolveBinary,
  });
  return client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    ...(input.model ? { model: input.model } : {}),
  });
}

describe("Claude query launch while another launch is in flight", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a send that arrives while Claude is starting shares that process instead of starting a second", async () => {
    const queryFactory = vi.fn((_input: ClaudeQueryInput) => createQueryMock());
    const binary = createHeldBinary();
    const session = await createSession({ queryFactory, resolveBinary: binary.resolveBinary });

    try {
      const commands = session.listCommands?.();
      const turn = session.startTurn("summarize the release notes");
      binary.release();
      await commands;
      await turn;

      expect(queryFactory).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  test("a thinking change made while Claude is starting relaunches it before the next send", async () => {
    const queryFactory = vi.fn((_input: ClaudeQueryInput) => createQueryMock());
    const binary = createHeldBinary();
    const session = await createSession({
      queryFactory,
      resolveBinary: binary.resolveBinary,
      model: "claude-opus-4-8",
    });

    try {
      const commands = session.listCommands?.();
      // The launch already read the thinking settings and now waits for the binary.
      await Promise.resolve();
      await session.setThinkingOption?.("high");
      binary.release();
      await commands;

      await session.startTurn("summarize the release notes");

      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(queryFactory.mock.calls[0]?.[0].options.effort).toBeUndefined();
      expect(queryFactory.mock.calls[1]?.[0].options.effort).toBe("high");
    } finally {
      await session.close();
    }
  });

  test("closing the session while Claude is starting leaves no process behind", async () => {
    const queryFactory = vi.fn((_input: ClaudeQueryInput) => createQueryMock());
    const binary = createHeldBinary();
    const session = await createSession({ queryFactory, resolveBinary: binary.resolveBinary });

    const commands = session.listCommands?.();
    await session.close();
    binary.release();

    await expect(commands).rejects.toThrow("closed");
    expect(queryFactory).not.toHaveBeenCalled();
  });
});
