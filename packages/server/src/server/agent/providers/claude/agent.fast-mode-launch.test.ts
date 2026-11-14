import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentSession, AgentSessionConfig } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

// Claude reads its flag-settings layer from the inline launch settings, and applyFlagSettings()
// writes to that same layer. These tests pin which fast-mode value each launch leaves there, and
// that a first send no longer waits on a request that repeats the launch.

interface LaunchedQuery {
  query: Query;
  applyFlagSettings: ReturnType<typeof vi.fn>;
  sent: SDKUserMessage[];
}

function createQueryFactory() {
  const launched: LaunchedQuery[] = [];
  const queryFactory = vi.fn((input: ClaudeQueryInput) => {
    const sent: SDKUserMessage[] = [];
    const prompt = input.prompt as AsyncIterable<SDKUserMessage>;
    void (async () => {
      for await (const message of prompt) sent.push(message);
    })();
    const applyFlagSettings = vi.fn(async () => undefined);
    const query = {
      next: vi.fn(() => new Promise<never>(() => undefined)),
      return: vi.fn(async () => ({ done: true, value: undefined })),
      interrupt: vi.fn(async () => undefined),
      close: vi.fn(() => undefined),
      applyFlagSettings,
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
      [Symbol.asyncIterator]() {
        return this;
      },
    } as unknown as Query;
    launched.push({ query, applyFlagSettings, sent });
    return query;
  });
  return { queryFactory, launched };
}

async function createSession(
  queryFactory: (input: ClaudeQueryInput) => Query,
  config: Partial<AgentSessionConfig>,
  resolveBinary: () => Promise<string> = async () => "/test/claude/bin",
): Promise<AgentSession> {
  return new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary,
  }).createSession({ provider: "claude", cwd: process.cwd(), ...config });
}

async function waitForSent(launched: LaunchedQuery): Promise<void> {
  await vi.waitFor(() => expect(launched.sent).toHaveLength(1));
}

describe("Claude fast mode at launch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    { fastMode: true, featureValues: { fast_mode: true } },
    { fastMode: false, featureValues: undefined },
  ])(
    "launches with fast mode $fastMode in its settings and sends without asking again",
    async ({ fastMode, featureValues }) => {
      const { queryFactory, launched } = createQueryFactory();
      const session = await createSession(queryFactory, {
        model: "claude-opus-4-8",
        ...(featureValues ? { featureValues } : {}),
      });

      try {
        await session.startTurn("list the open releases");
        await waitForSent(launched[0]!);

        expect(queryFactory).toHaveBeenCalledTimes(1);
        expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({ fastMode });
        expect(launched[0]!.applyFlagSettings).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    },
  );

  test("a model without fast mode launches and sends exactly as before", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-sonnet-4-6" });

    try {
      await session.startTurn("list the open releases");
      await waitForSent(launched[0]!);

      expect(queryFactory.mock.calls[0]?.[0].options.settings).toBeUndefined();
      expect(launched[0]!.applyFlagSettings).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  test("still asks when a settings file passed through extraArgs may replace the launch settings", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, {
      model: "claude-opus-4-8",
      featureValues: { fast_mode: true },
      providerOptions: { extraArgs: { settings: "/etc/claude/team-settings.json" } },
    });

    try {
      await session.startTurn("list the open releases");
      await waitForSent(launched[0]!);

      expect(launched[0]!.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });
    } finally {
      await session.close();
    }
  });

  test("asks for a fast-mode change made after the launch settings were built", async () => {
    const { queryFactory, launched } = createQueryFactory();
    let releaseBinary!: () => void;
    const binaryHeld = new Promise<void>((resolve) => {
      releaseBinary = resolve;
    });
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" }, async () => {
      await binaryHeld;
      return "/test/claude/bin";
    });

    try {
      const turn = session.startTurn("list the open releases");
      // The launch built its settings with fast mode off and now waits for the binary.
      await Promise.resolve();
      await session.setFeature?.("fast_mode", true);
      releaseBinary();
      await turn;
      await waitForSent(launched[0]!);

      expect(queryFactory.mock.calls[0]?.[0].options.settings).toMatchObject({ fastMode: false });
      expect(launched[0]!.applyFlagSettings).toHaveBeenCalledWith({ fastMode: true });
    } finally {
      await session.close();
    }
  });
});
