import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type {
  Options,
  Query,
  SDKUserMessage,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as spawnUtils from "../../../../utils/spawn.js";
import type { AgentSession, AgentSessionConfig, AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

interface LaunchedQuery {
  query: Query;
  options: Options;
  sent: SDKUserMessage[];
  close: ReturnType<typeof vi.fn>;
  return: ReturnType<typeof vi.fn>;
}

interface QueryFactoryOptions {
  /** Answers the launch's flag-settings request; whatever it throws is what Claude answers. */
  onFlagSettings?: (launchIndex: number) => void;
  /** Holds the launch's return() until this settles, as an exiting Claude process holds it. */
  holdReturn?: (launchIndex: number) => Promise<void> | undefined;
  /** Sees each launch as Claude starts, before the session gets its query. */
  onLaunch?: (launchIndex: number, launch: LaunchedQuery) => void;
}

// Each query answers one turn and then stays open, as a live Claude process does.
function createQueryFactory(factoryOptions: QueryFactoryOptions = {}) {
  const launched: LaunchedQuery[] = [];
  /** Launches and finished returns, in the order they happened. */
  const order: string[] = [];
  const queryFactory = vi.fn((input: ClaudeQueryInput) => {
    const launchIndex = launched.length;
    order.push(`launch#${launchIndex}`);
    const sent: SDKUserMessage[] = [];
    let release!: () => void;
    const firstMessage = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompt = input.prompt as AsyncIterable<SDKUserMessage>;
    void (async () => {
      for await (const message of prompt) {
        sent.push(message);
        release();
      }
    })();
    const events: unknown[] = [
      {
        type: "system",
        subtype: "init",
        session_id: "claude-prewarm-session",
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
    const close = vi.fn(() => undefined);
    const queryReturn = vi.fn(async () => {
      await factoryOptions.holdReturn?.(launchIndex);
      order.push(`returned#${launchIndex}`);
      return { done: true, value: undefined };
    });
    const query = {
      next: vi.fn(async () => {
        // Claude says nothing until it is sent a message.
        await firstMessage;
        if (index < events.length) return { done: false, value: events[index++] };
        return new Promise<never>(() => undefined);
      }),
      return: queryReturn,
      interrupt: vi.fn(async () => undefined),
      close,
      applyFlagSettings: vi.fn(async () => {
        factoryOptions.onFlagSettings?.(launchIndex);
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      [Symbol.asyncIterator]() {
        return this;
      },
    } as unknown as Query;
    launched.push({ query, options: input.options, sent, close, return: queryReturn });
    factoryOptions.onLaunch?.(launchIndex, launched[launchIndex]!);
    return query;
  });
  return { queryFactory, launched, order };
}

function createChildProcessStub(): ChildProcess & { killSignals: (NodeJS.Signals | number)[] } {
  const child = new EventEmitter() as ChildProcess & {
    killSignals: (NodeJS.Signals | number)[];
  };
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.killSignals = [];
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killSignals.push(signal ?? "SIGTERM");
    child.emit("exit", null, typeof signal === "string" ? signal : "SIGTERM");
    return true;
  }) as ChildProcess["kill"];
  return child;
}

const SPAWN_OPTIONS: ClaudeSpawnOptions = {
  command: "node",
  args: ["claude.js"],
  cwd: process.cwd(),
  env: {},
  signal: new AbortController().signal,
};

/** Has the SDK spawn the launch's process, as a real query does once it starts. */
function spawnProcessFor(launch: LaunchedQuery, child: ChildProcess): void {
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValueOnce(child);
  launch.options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
}

type ControlRequest =
  | "setModel"
  | "setPermissionMode"
  | "applyFlagSettings"
  | "supportedCommands"
  | "rewindFiles";

const CONTROL_ANSWERS: Partial<Record<ControlRequest, unknown>> = {
  supportedCommands: [],
  rewindFiles: { canRewind: true },
};

/**
 * Holds the launch's next `request` until answered. Closing the query fails it meanwhile, as the
 * SDK fails every control request still waiting for Claude's answer.
 */
function holdControlRequest(
  launch: LaunchedQuery,
  request: ControlRequest,
): { asked: Promise<void>; answer: () => void } {
  let answer!: () => void;
  let markAsked!: () => void;
  const asked = new Promise<void>((resolve) => {
    markAsked = resolve;
  });
  const mock = launch.query[request] as unknown as ReturnType<typeof vi.fn>;
  mock.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        answer = () => resolve(CONTROL_ANSWERS[request]);
        launch.close.mockImplementation(() => {
          reject(new Error("Query closed before response received"));
        });
        markAsked();
      }),
  );
  return { asked, answer: () => answer() };
}

/** Records `label` in `order` once `promise` settles. */
async function settledOrder(order: string[], promise: Promise<unknown>, label: string) {
  await promise;
  order.push(label);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function createSession(
  queryFactory: (input: ClaudeQueryInput) => Query,
  config: Partial<AgentSessionConfig> = {},
  resolveBinary: () => Promise<string> = async () => "/test/claude/bin",
): Promise<AgentSession> {
  return new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary,
  }).createSession({ provider: "claude", cwd: process.cwd(), ...config });
}

async function runTurn(session: AgentSession, prompt: string): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const unsubscribe = session.subscribe((event) => {
    events.push(event);
    if (event.type === "turn_completed" || event.type === "turn_failed") finish();
  });
  try {
    await session.startTurn(prompt);
    await finished;
    return events;
  } finally {
    unsubscribe();
  }
}

describe("Claude runtime prewarm", () => {
  afterEach(() => {
    // A test that timed out under fake timers must not leave them to the next one.
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("starts Claude ahead of the first send, which then goes to that same process", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await expect(session.prewarmRuntime?.()).resolves.toBe(true);
      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.sent).toEqual([]);

      const events = await runTurn(session, "summarize the release notes");

      expect(events.map((event) => event.type)).toContain("turn_completed");
      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a send that arrives while the prewarm is starting Claude shares that process", async () => {
    const { queryFactory, launched } = createQueryFactory();
    let releaseBinary!: () => void;
    const binaryHeld = new Promise<void>((resolve) => {
      releaseBinary = resolve;
    });
    const session = await createSession(queryFactory, {}, async () => {
      await binaryHeld;
      return "/test/claude/bin";
    });

    try {
      const prewarm = session.prewarmRuntime?.();
      const turn = runTurn(session, "summarize the release notes");
      releaseBinary();
      await prewarm;
      await turn;

      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.sent).toHaveLength(1);
      // The turn used the process, so it is no longer the prewarm's to stop.
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);
      expect(launched[0]!.close).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  test("a thinking change after the prewarm starts Claude again with it before the send", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await session.prewarmRuntime?.();
      await session.setThinkingOption?.("high");
      await runTurn(session, "summarize the release notes");

      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[0]!.options.effort).toBeUndefined();
      expect(launched[0]!.sent).toEqual([]);
      expect(launched[0]!.return).toHaveBeenCalled();
      expect(launched[1]!.options.effort).toBe("high");
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a thinking change while the prewarmed process is unused replaces it at once, so the send after it waits for neither process", async () => {
    const { queryFactory, launched, order } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await session.prewarmRuntime?.();
      await session.setThinkingOption?.("high");

      // Before any send, the old process is stopped and Claude starts again with the setting.
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(2));
      expect(order).toEqual(["launch#0", "returned#0", "launch#1"]);
      expect(launched[0]!.sent).toEqual([]);
      expect(launched[1]!.options.effort).toBe("high");

      await runTurn(session, "summarize the release notes");
      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a model change that resets the thinking setting replaces the unused prewarmed process at once", async () => {
    const { queryFactory, launched } = createQueryFactory();
    // Opus 5.5 cannot run with thinking off, so moving to it changes a launch setting.
    const session = await createSession(queryFactory, {
      model: "claude-opus-4-8",
      thinkingOptionId: "off",
    });

    try {
      await session.prewarmRuntime?.();
      await session.setModel?.("claude-opus-5-5");

      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(2));
      expect(launched[0]!.return).toHaveBeenCalled();
      expect(launched[1]!.options.model).toBe("claude-opus-5-5");
      expect(launched[0]!.sent).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("the process that replaced an unused prewarmed one is still stopped when nobody sends, even while it starts", async () => {
    const child = createChildProcessStub();
    const { queryFactory, launched } = createQueryFactory({
      onLaunch: (launchIndex, launch) => {
        if (launchIndex === 1) spawnProcessFor(launch, child);
      },
    });
    let releaseBinary: (() => void) | null = null;
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" }, async () => {
      // Only the replacement's launch waits for the binary.
      if (launched.length === 1) {
        await new Promise<void>((resolve) => {
          releaseBinary = resolve;
        });
      }
      return "/test/claude/bin";
    });

    try {
      await session.prewarmRuntime?.();
      await session.setThinkingOption?.("high");
      await vi.waitFor(() => expect(releaseBinary).not.toBeNull());

      // The wait for a send ran out while the replacement starts: it is stopped once started.
      const release = session.releasePrewarmedRuntime?.();
      releaseBinary!();
      await expect(release).resolves.toBe(true);

      expect(queryFactory).toHaveBeenCalledTimes(2);

      expect(launched[1]!.sent).toEqual([]);
      expect(launched[1]!.close).toHaveBeenCalled();
      expect(child.killSignals).not.toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("a send that arrives while an unused prewarmed process is being stopped starts Claude only once that process is gone", async () => {
    let finishReturn!: () => void;
    const returnHeld = new Promise<void>((resolve) => {
      finishReturn = resolve;
    });
    const { queryFactory, launched, order } = createQueryFactory({
      holdReturn: (launchIndex) => (launchIndex === 0 ? returnHeld : undefined),
    });
    const session = await createSession(queryFactory);

    try {
      await session.prewarmRuntime?.();
      const release = session.releasePrewarmedRuntime?.();
      const turn = runTurn(session, "summarize the release notes");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(queryFactory).toHaveBeenCalledTimes(1);

      finishReturn();
      await expect(release).resolves.toBe(true);
      await turn;

      expect(order).toEqual(["launch#0", "returned#0", "launch#1"]);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a thinking change while the replacement of an unused prewarmed process starts replaces that one too", async () => {
    const { queryFactory, launched } = createQueryFactory();
    let releaseBinary: (() => void) | null = null;
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" }, async () => {
      // Only the first replacement's launch waits for the binary.
      if (launched.length === 1 && !releaseBinary) {
        await new Promise<void>((resolve) => {
          releaseBinary = resolve;
        });
      }
      return "/test/claude/bin";
    });

    try {
      await session.prewarmRuntime?.();
      await session.setThinkingOption?.("high");
      await vi.waitFor(() => expect(releaseBinary).not.toBeNull());
      await session.setThinkingOption?.("low");
      releaseBinary!();

      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(3));
      expect(launched[1]!.options.effort).toBe("high");
      expect(launched[2]!.options.effort).toBe("low");
      expect(launched[1]!.sent).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("a prewarm that arrives while an unused prewarmed process is being stopped starts no second process", async () => {
    let finishReturn!: () => void;
    const returnHeld = new Promise<void>((resolve) => {
      finishReturn = resolve;
    });
    const { queryFactory, order } = createQueryFactory({
      holdReturn: (launchIndex) => (launchIndex === 0 ? returnHeld : undefined),
    });
    const session = await createSession(queryFactory);

    try {
      await session.prewarmRuntime?.();
      const release = session.releasePrewarmedRuntime?.();

      // Started now, it would resume the conversation the stopping process still holds.
      await expect(session.prewarmRuntime?.()).resolves.toBe(false);

      finishReturn();
      await expect(release).resolves.toBe(true);
      expect(order).toEqual(["launch#0", "returned#0"]);
    } finally {
      await session.close();
    }
  });

  test("closing the session while an unused prewarmed process is being stopped returns only once that process is gone", async () => {
    let finishReturn!: () => void;
    const returnHeld = new Promise<void>((resolve) => {
      finishReturn = resolve;
    });
    const { queryFactory, launched, order } = createQueryFactory({
      holdReturn: (launchIndex) => (launchIndex === 0 ? returnHeld : undefined),
    });
    const session = await createSession(queryFactory);
    const child = createChildProcessStub();

    await session.prewarmRuntime?.();
    spawnProcessFor(launched[0]!, child);
    const release = session.releasePrewarmedRuntime?.();
    const closed = settledOrder(order, session.close(), "closed");
    await tick();
    expect(order).toEqual(["launch#0"]);

    finishReturn();
    await closed;
    await expect(release).resolves.toBe(true);

    expect(order).toEqual(["launch#0", "returned#0", "closed"]);
    expect(child.killSignals).not.toEqual([]);
  });

  test("closing the session while a changed setting replaces the unused prewarmed process stops the old process before close returns", async () => {
    let finishReturn!: () => void;
    const returnHeld = new Promise<void>((resolve) => {
      finishReturn = resolve;
    });
    const { queryFactory, launched, order } = createQueryFactory({
      holdReturn: (launchIndex) => (launchIndex === 0 ? returnHeld : undefined),
    });
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });
    const child = createChildProcessStub();

    await session.prewarmRuntime?.();
    spawnProcessFor(launched[0]!, child);
    // The replacement stops the old process first, which is still exiting when close comes.
    await session.setThinkingOption?.("high");
    const closed = settledOrder(order, session.close(), "closed");
    await tick();
    expect(order).toEqual(["launch#0"]);
    expect(child.killSignals).toEqual([]);

    finishReturn();
    await closed;

    expect(order).toEqual(["launch#0", "returned#0", "closed"]);
    expect(child.killSignals).not.toEqual([]);
    // Nothing starts once the session is closed.
    await tick();
    expect(queryFactory).toHaveBeenCalledTimes(1);
  });

  test("closing the session kills a process being stopped that does not exit within the close's wait", async () => {
    const { queryFactory, launched } = createQueryFactory({
      // Its exit never finishes by itself, as a Claude stuck in its end hooks.
      holdReturn: (launchIndex) => (launchIndex === 0 ? new Promise(() => undefined) : undefined),
    });
    const session = await createSession(queryFactory);
    const child = createChildProcessStub();

    await session.prewarmRuntime?.();
    spawnProcessFor(launched[0]!, child);
    void session.releasePrewarmedRuntime?.();
    await tick();
    expect(child.killSignals).toEqual([]);

    vi.useFakeTimers();
    try {
      const closed = session.close();
      await vi.advanceTimersByTimeAsync(3_000);
      await closed;
    } finally {
      vi.useRealTimers();
    }

    expect(child.killSignals).not.toEqual([]);
  });

  test.each<[string, ControlRequest, (session: AgentSession) => Promise<unknown> | undefined]>([
    ["a model change", "setModel", (session) => session.setModel?.("claude-opus-4-8")],
    ["a mode change", "setPermissionMode", (session) => session.setMode?.("acceptEdits")],
    [
      "a fast mode change",
      "applyFlagSettings",
      (session) => session.setFeature?.("fast_mode", true),
    ],
    ["the command list", "supportedCommands", (session) => session.listCommands?.()],
    [
      "a file revert",
      "rewindFiles",
      (session) => session.revertFiles?.({ messageId: "00000000-0000-4000-8000-000000000001" }),
    ],
  ])(
    "a release while %s waits for Claude's answer lets the request finish, then stops the unused process",
    async (_name, request, ask) => {
      const { queryFactory, launched } = createQueryFactory();
      const session = await createSession(queryFactory, { model: "claude-opus-4-8" });
      const child = createChildProcessStub();

      try {
        await session.prewarmRuntime?.();
        spawnProcessFor(launched[0]!, child);
        const control = holdControlRequest(launched[0]!, request);
        const asking = ask(session);
        await control.asked;

        await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);
        expect(launched[0]!.close).not.toHaveBeenCalled();

        control.answer();
        // Answered, not failed by a stopped process.
        await asking;
        // Not left running until the agent closes.
        await vi.waitFor(() => expect(child.killSignals).not.toEqual([]));
        expect(launched[0]!.close).toHaveBeenCalled();
        await runTurn(session, "summarize the release notes");
        expect(queryFactory).toHaveBeenCalledTimes(2);
        expect(launched[0]!.sent).toEqual([]);
        expect(launched[1]!.sent).toHaveLength(1);
      } finally {
        await session.close();
      }
    },
  );

  test("a process whose release waited for control requests stops only once the last of them is answered", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await session.prewarmRuntime?.();
      const commands = holdControlRequest(launched[0]!, "supportedCommands");
      const listing = session.listCommands?.();
      await commands.asked;
      const model = holdControlRequest(launched[0]!, "setModel");
      const changing = session.setModel?.("claude-opus-4-8");
      await model.asked;
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);

      commands.answer();
      await listing;
      await tick();
      expect(launched[0]!.close).not.toHaveBeenCalled();

      model.answer();
      await changing;
      await vi.waitFor(() => expect(launched[0]!.close).toHaveBeenCalled());
    } finally {
      await session.close();
    }
  });

  test("a process whose release waited for a control request is kept when a send uses it meanwhile", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await session.prewarmRuntime?.();
      const commands = holdControlRequest(launched[0]!, "supportedCommands");
      const listing = session.listCommands?.();
      await commands.asked;
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);

      await runTurn(session, "summarize the release notes");
      commands.answer();
      await listing;
      await tick();

      expect(launched[0]!.close).not.toHaveBeenCalled();
      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a thinking change while a control request is in flight replaces the unused prewarmed process once it is answered", async () => {
    const { queryFactory, launched, order } = createQueryFactory();
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" });

    try {
      await session.prewarmRuntime?.();
      const commands = holdControlRequest(launched[0]!, "supportedCommands");
      const listing = session.listCommands?.();
      await commands.asked;

      await session.setThinkingOption?.("high");
      await tick();
      expect(launched[0]!.close).not.toHaveBeenCalled();

      commands.answer();
      await expect(listing).resolves.toEqual(expect.any(Array));
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(2));
      expect(order).toEqual(["launch#0", "returned#0", "launch#1"]);
      expect(launched[1]!.options.effort).toBe("high");
    } finally {
      await session.close();
    }
  });

  test("a thinking change while the prewarm is starting Claude replaces that process once it started", async () => {
    const { queryFactory, launched, order } = createQueryFactory();
    let releaseBinary: (() => void) | null = null;
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" }, async () => {
      // Only the prewarm's launch waits for the binary.
      if (launched.length === 0 && !releaseBinary) {
        await new Promise<void>((resolve) => {
          releaseBinary = resolve;
        });
      }
      return "/test/claude/bin";
    });

    try {
      const prewarm = session.prewarmRuntime?.();
      await vi.waitFor(() => expect(releaseBinary).not.toBeNull());
      // The launch already read the thinking setting.
      await session.setThinkingOption?.("high");
      releaseBinary!();
      // Still the prewarm's process to stop when nobody sends, as its replacement is.
      await expect(prewarm).resolves.toBe(true);

      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(2));
      expect(order).toEqual(["launch#0", "returned#0", "launch#1"]);
      expect(launched[0]!.options.effort).toBeUndefined();
      expect(launched[1]!.options.effort).toBe("high");

      await runTurn(session, "summarize the release notes");
      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a mode change Claude refuses while the prewarm starts Claude keeps the prewarmed process, which runs in the current mode", async () => {
    const { queryFactory, launched } = createQueryFactory({
      onLaunch: (launchIndex, launch) => {
        if (launchIndex !== 0) return;
        (
          launch.query.setPermissionMode as unknown as ReturnType<typeof vi.fn>
        ).mockRejectedValueOnce(new Error("refused"));
      },
    });
    let releaseBinary: (() => void) | null = null;
    const session = await createSession(queryFactory, { model: "claude-opus-4-8" }, async () => {
      // Only the prewarm's launch waits for the binary.
      if (launched.length === 0 && !releaseBinary) {
        await new Promise<void>((resolve) => {
          releaseBinary = resolve;
        });
      }
      return "/test/claude/bin";
    });

    try {
      const prewarm = session.prewarmRuntime?.();
      await vi.waitFor(() => expect(releaseBinary).not.toBeNull());
      const mode = session.setMode?.("acceptEdits");
      releaseBinary!();
      await expect(prewarm).resolves.toBe(true);
      await expect(mode).rejects.toThrow("refused");
      await tick();

      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.options.permissionMode).toBe("default");
      expect(launched[0]!.close).not.toHaveBeenCalled();
      await runTurn(session, "summarize the release notes");
      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(launched[0]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("stops an unused prewarmed process on request without reporting it, and the next send starts Claude again", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory);
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    const child = createChildProcessStub();

    try {
      await session.prewarmRuntime?.();
      spawnProcessFor(launched[0]!, child);

      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(true);

      expect(child.killSignals).not.toEqual([]);
      expect(launched[0]!.close).toHaveBeenCalled();
      expect(events).toEqual([]);
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);

      await runTurn(session, "summarize the release notes");
      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("a prewarmed process that exits by itself is only logged, and the next send starts Claude again", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory);
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    const child = createChildProcessStub();

    try {
      await session.prewarmRuntime?.();
      spawnProcessFor(launched[0]!, child);
      child.emit("exit", 1, null);

      expect(events).toEqual([]);

      const turnEvents = await runTurn(session, "summarize the release notes");
      expect(turnEvents.map((event) => event.type)).toContain("turn_completed");
      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("a prewarmed process that a turn used is reported when it dies while idle afterwards", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory);
    const child = createChildProcessStub();

    try {
      await session.prewarmRuntime?.();
      spawnProcessFor(launched[0]!, child);
      await runTurn(session, "summarize the release notes");
      const events: AgentStreamEvent[] = [];
      const unsubscribe = session.subscribe((event) => events.push(event));

      child.emit("exit", 1, null);
      unsubscribe();

      // No longer one started ahead of a send: its background work died with it.
      expect(events.map((event) => event.type)).toContain("turn_failed");
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);
    } finally {
      await session.close();
    }
  });

  test("a prewarm whose launch fails leaves nothing behind, and the first send starts Claude itself", async () => {
    const child = createChildProcessStub();
    const { queryFactory, launched } = createQueryFactory({
      onFlagSettings: (launchIndex) => {
        if (launchIndex !== 0) return;
        // Claude started before it refused.
        spawnProcessFor(launched[0]!, child);
        throw new Error("Claude refused the flag settings");
      },
    });
    const session = await createSession(queryFactory, {
      model: "claude-opus-4-8",
      featureValues: { fast_mode: true },
      // Only a settings file passed through extraArgs makes the launch ask for fast mode.
      providerOptions: { extraArgs: { settings: "/etc/claude/team-settings.json" } },
    });

    try {
      await expect(session.prewarmRuntime?.()).rejects.toThrow("flag settings");

      // Its process is stopped right away, not left running until a send or close.
      expect(launched[0]!.close).toHaveBeenCalled();
      expect(child.killSignals).not.toEqual([]);
      await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);

      await runTurn(session, "summarize the release notes");

      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[0]!.sent).toEqual([]);
      expect(launched[0]!.return).toHaveBeenCalled();
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a prewarmed Claude that dies while its launch still waits for the flag-settings answer is only logged", async () => {
    const child = createChildProcessStub();
    const { queryFactory, launched } = createQueryFactory({
      onFlagSettings: (launchIndex) => {
        if (launchIndex !== 0) return;
        spawnProcessFor(launched[0]!, child);
        // Claude dies during its start-up, before it answered.
        child.emit("exit", 1, null);
        throw new Error("Query closed before response received");
      },
    });
    const session = await createSession(queryFactory, {
      model: "claude-opus-4-8",
      featureValues: { fast_mode: true },
      providerOptions: { extraArgs: { settings: "/etc/claude/team-settings.json" } },
    });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));

    try {
      await expect(session.prewarmRuntime?.()).rejects.toThrow("Query closed");
      await tick();
      // Nobody sent to the agent the client only looked at.
      expect(events).toEqual([]);

      const turnEvents = await runTurn(session, "summarize the release notes");
      expect(turnEvents.map((event) => event.type)).toContain("turn_completed");
      expect(queryFactory).toHaveBeenCalledTimes(2);
      expect(launched[1]!.sent).toHaveLength(1);
    } finally {
      unsubscribe();
      await session.close();
    }
  });

  test("does nothing while Claude is already running or after the session closed", async () => {
    const { queryFactory } = createQueryFactory();
    const session = await createSession(queryFactory);

    await runTurn(session, "summarize the release notes");
    await expect(session.prewarmRuntime?.()).resolves.toBe(false);
    expect(queryFactory).toHaveBeenCalledTimes(1);

    await session.close();
    await expect(session.prewarmRuntime?.()).resolves.toBe(false);
    expect(queryFactory).toHaveBeenCalledTimes(1);
  });

  test("a prewarm while another call is starting Claude starts no second process", async () => {
    const { queryFactory } = createQueryFactory();
    let releaseBinary!: () => void;
    const binaryHeld = new Promise<void>((resolve) => {
      releaseBinary = resolve;
    });
    const session = await createSession(queryFactory, {}, async () => {
      await binaryHeld;
      return "/test/claude/bin";
    });

    try {
      const commands = session.listCommands?.();
      await expect(session.prewarmRuntime?.()).resolves.toBe(false);
      releaseBinary();
      await commands;

      expect(queryFactory).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  test("an internal session is not prewarmed", async () => {
    const { queryFactory } = createQueryFactory();
    const session = await createSession(queryFactory, { internal: true });

    try {
      await expect(session.prewarmRuntime?.()).resolves.toBe(false);
      expect(queryFactory).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  test("closing the session stops a prewarmed process", async () => {
    const { queryFactory, launched } = createQueryFactory();
    const session = await createSession(queryFactory);
    const child = createChildProcessStub();

    await session.prewarmRuntime?.();
    spawnProcessFor(launched[0]!, child);
    await session.close();

    expect(launched[0]!.close).toHaveBeenCalled();
    expect(child.killSignals).not.toEqual([]);
    await expect(session.releasePrewarmedRuntime?.()).resolves.toBe(false);
  });
});
