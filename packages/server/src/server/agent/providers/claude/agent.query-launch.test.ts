import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type {
  Options,
  Query,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import * as spawnUtils from "../../../../utils/spawn.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

// The phases are timed on performance.now(); each test moves this clock inside the step it
// makes slow, so a phase's milliseconds are exactly what the test spent in it.
let clock = 0;

interface CapturedLine {
  msg: string;
  [field: string]: unknown;
}

function createCapturingLogger(): { logger: pino.Logger; lines: CapturedLine[] } {
  const lines: CapturedLine[] = [];
  const logger = pino(
    { level: "info" },
    {
      write(line: string) {
        lines.push(JSON.parse(line));
      },
    },
  );
  return { logger, lines };
}

function launchLines(lines: CapturedLine[]): CapturedLine[] {
  return lines.filter((line) => line.msg === "Claude query launch");
}

function firstOutputLines(lines: CapturedLine[]): CapturedLine[] {
  return lines.filter((line) => line.msg === "Claude first output");
}

interface QueryMockOptions {
  onReturn?: () => void;
  /** Runs before Claude's first message is read, as Claude starting up holds it back. */
  onFirstMessage?: () => void;
  /** Runs inside applyFlagSettings; whatever it throws is what the process answers. */
  onFlagSettings?: () => void;
}

// Stays open after its turn, as a real query does, until the session retires it.
function createQueryMock(options: QueryMockOptions = {}): Query {
  const events: unknown[] = [
    {
      type: "system",
      subtype: "init",
      session_id: "claude-query-launch-session",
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
      if (index === 0) options.onFirstMessage?.();
      if (index < events.length) return { done: false, value: events[index++] };
      return new Promise<never>(() => undefined);
    }),
    return: vi.fn(async () => {
      options.onReturn?.();
      return { done: true, value: undefined };
    }),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    applyFlagSettings: vi.fn(async () => {
      options.onFlagSettings?.();
    }),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query;
}

function createChildProcessStub(onKill: () => void): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.kill = ((signal?: NodeJS.Signals | number) => {
    onKill();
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

const PROMPT = "rewrite the payroll export";

// A launch asks Claude for fast mode separately only when a settings file passed through extraArgs
// may replace its inline settings. The tests below time that request.
const SETTINGS_FILE_OPTIONS = { extraArgs: { settings: "/etc/claude/team-settings.json" } };

describe("Claude query launch timing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clock = 0;
  });

  test("logs the phases of a relaunch after a settings change that took over 500ms", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock({ onReturn: () => (clock += 700) });
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(
      createChildProcessStub(() => (clock += 900)),
    );
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession(
      { provider: "claude", cwd: process.cwd() },
      { agentId: "agent-claude-1" },
    );

    try {
      await session.run(PROMPT);
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      // The first launch spent no time on the clock, so it stays out of the log.
      expect(launchLines(lines)).toEqual([]);

      await session.setThinkingOption?.(null);
      await session.listCommands?.();

      const launches = launchLines(lines);
      expect(launches).toEqual([
        expect.objectContaining({
          level: 30,
          module: "agent",
          provider: "claude",
          agentId: "agent-claude-1",
          restart: true,
          ok: true,
          endInputMs: 0,
          returnMs: 700,
          treeKillMs: 900,
          buildOptionsMs: 0,
          startQueryMs: 0,
          totalMs: 1_600,
        }),
      ]);
      expect(launches[0]).not.toHaveProperty("flagSettingsMs");
      const written = JSON.stringify(launches);
      expect(written).not.toContain(PROMPT);
      expect(written).not.toContain(process.cwd());
    } finally {
      await session.close();
    }
  });

  // A relaunch follows a settings change, a rewind or an exit, and is rare. Its line, fast or slow,
  // tells whether a slow first send after a settings change was spent retiring the old process.
  test("logs every relaunch, a fast one included", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock({ onReturn: () => (clock += 120) });
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(
      createChildProcessStub(() => (clock += 80)),
    );
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession(
      { provider: "claude", cwd: process.cwd() },
      { agentId: "agent-claude-2" },
    );

    try {
      await session.run(PROMPT);
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      expect(launchLines(lines)).toEqual([]);

      await session.setThinkingOption?.(null);
      await session.listCommands?.();

      expect(launchLines(lines)).toEqual([
        expect.objectContaining({
          agentId: "agent-claude-2",
          restart: true,
          ok: true,
          endInputMs: 0,
          returnMs: 120,
          treeKillMs: 80,
          totalMs: 200,
        }),
      ]);
    } finally {
      await session.close();
    }
  });

  test("logs a first launch that waited over 500ms for the process to take its flag settings", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    const queryFactory = vi.fn(() =>
      createQueryMock({
        onFlagSettings: () => {
          clock += 1_840;
        },
      }),
    );
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-5-5",
      providerOptions: SETTINGS_FILE_OPTIONS,
    });

    try {
      await session.run(PROMPT);

      expect(launchLines(lines)).toEqual([
        expect.objectContaining({
          restart: false,
          ok: true,
          buildOptionsMs: 0,
          startQueryMs: 0,
          flagSettingsMs: 1_840,
          totalMs: 1_840,
        }),
      ]);
      expect(launchLines(lines)[0]).not.toHaveProperty("returnMs");
    } finally {
      await session.close();
    }
  });

  // A launch nobody waited on is told apart from one a send waited on.
  test("marks a slow launch started ahead of a send as a prewarm", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    const queryFactory = vi.fn(() =>
      createQueryMock({
        onFlagSettings: () => {
          clock += 900;
        },
      }),
    );
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-5-5",
      providerOptions: SETTINGS_FILE_OPTIONS,
    });

    try {
      await session.prewarmRuntime?.();
      await session.run(PROMPT);

      expect(launchLines(lines)).toEqual([
        expect.objectContaining({
          restart: false,
          prewarm: true,
          ok: true,
          flagSettingsMs: 900,
          totalMs: 900,
        }),
      ]);
    } finally {
      await session.close();
    }
  });

  test("logs how long the first send to a process waited for its first message, when slow or prewarmed", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    const queryFactory = vi.fn(() => createQueryMock({ onFirstMessage: () => (clock += 1_800) }));
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const cold = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const prewarmed = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      // The start-up a send sits through no longer shows in the launch line.
      await cold.run(PROMPT);
      expect(launchLines(lines)).toEqual([]);
      expect(firstOutputLines(lines)).toEqual([
        expect.objectContaining({ waitedMs: 1_800, prewarmed: false }),
      ]);

      // A prewarmed process has started by the time the send comes.
      queryFactory.mockImplementationOnce(() => createQueryMock());
      await prewarmed.prewarmRuntime?.();
      clock += 5_000;
      await prewarmed.run(PROMPT);
      expect(firstOutputLines(lines)).toEqual([
        expect.objectContaining({ waitedMs: 1_800, prewarmed: false }),
        expect.objectContaining({ waitedMs: 0, prewarmed: true }),
      ]);
    } finally {
      await cold.close();
      await prewarmed.close();
    }
  });

  test("logs a launch that failed after 500ms as not ok, without the phase it failed in", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { logger, lines } = createCapturingLogger();
    const queryFactory = vi.fn(() =>
      createQueryMock({
        onFlagSettings: () => {
          clock += 800;
          throw new Error(`Claude exited while taking flag settings for ${process.cwd()}`);
        },
      }),
    );
    const client = new ClaudeAgentClient({
      logger,
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-5-5",
      providerOptions: SETTINGS_FILE_OPTIONS,
    });

    try {
      await expect(session.listCommands?.()).rejects.toThrow("flag settings");

      const launches = launchLines(lines);
      expect(launches).toEqual([
        expect.objectContaining({
          level: 30,
          restart: false,
          ok: false,
          buildOptionsMs: 0,
          startQueryMs: 0,
          totalMs: 800,
        }),
      ]);
      expect(launches[0]).not.toHaveProperty("flagSettingsMs");
      // The error, which names the directory, stays out of the line.
      const written = JSON.stringify(launches);
      expect(written).not.toContain("flag settings");
      expect(written).not.toContain(JSON.stringify(process.cwd()).slice(1, -1));
    } finally {
      await session.close();
    }
  });
});
