import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentLaunchContext, AgentSession, AgentSessionConfig } from "./agent-sdk-types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager, type AgentManagerEvent } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import type { ClaudeQueryInput } from "./providers/claude/query.js";

const logger = createTestLogger();
const UNUSED_RELEASE_MS = 250;
const GIB = 1024 * 1024 * 1024;

/** The system's free memory as the manager reads it, when a test sets it. */
const systemFreeMemory = vi.hoisted(() => ({ bytes: null as number | null }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, freemem: () => systemFreeMemory.bytes ?? actual.freemem() };
});

interface LaunchedQuery {
  sent: SDKUserMessage[];
  close: ReturnType<typeof vi.fn>;
}

class AvailableClaudeClient extends ClaudeAgentClient {
  override async isAvailable(): Promise<boolean> {
    return true;
  }
}

/** A provider whose sessions start nothing ahead of a send. */
class NonPrewarmingClaudeClient extends AvailableClaudeClient {
  override readonly prewarmsRuntime = false;
}

/** Hides the internal flag from its sessions, so only the manager can hold an internal agent back. */
class InternalBlindClaudeClient extends AvailableClaudeClient {
  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    return super.createSession({ ...config, internal: undefined }, launchContext);
  }
}

// Each query answers one turn after its first message and then stays open, as Claude does.
function createQueryFactory() {
  const launched: LaunchedQuery[] = [];
  const queryFactory = vi.fn((input: ClaudeQueryInput) => {
    const sent: SDKUserMessage[] = [];
    let release!: () => void;
    const firstMessage = new Promise<void>((resolve) => {
      release = resolve;
    });
    void (async () => {
      for await (const message of input.prompt as AsyncIterable<SDKUserMessage>) {
        sent.push(message);
        release();
      }
    })();
    const events: unknown[] = [
      {
        type: "system",
        subtype: "init",
        session_id: `claude-prewarm-${launched.length}`,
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
    const close = vi.fn(() => release());
    const query = {
      next: vi.fn(async () => {
        await firstMessage;
        if (index < events.length) return { done: false, value: events[index++] };
        return new Promise<never>(() => undefined);
      }),
      return: vi.fn(async () => ({ done: true, value: undefined })),
      interrupt: vi.fn(async () => undefined),
      close,
      applyFlagSettings: vi.fn(async () => undefined),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedCommands: vi.fn(async () => []),
      getContextUsage: vi.fn(async () => undefined),
      [Symbol.asyncIterator]() {
        return this;
      },
    } as unknown as Query;
    launched.push({ sent, close });
    return query;
  });
  return { queryFactory, launched };
}

let workdir: string;
let manager: AgentManager;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "agent-manager-prewarm-"));
});

afterEach(async () => {
  systemFreeMemory.bytes = null;
  for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
  manager.prepareForShutdown();
  await manager.flush();
  rmSync(workdir, { recursive: true, force: true });
});

function createManager(
  queryFactory: (input: ClaudeQueryInput) => Query,
  Client: typeof AvailableClaudeClient = AvailableClaudeClient,
  /** null leaves the manager to read the system free memory itself. */
  freeMemoryBytes: (() => number) | null = () => 8 * GIB,
): AgentManager {
  return new AgentManager({
    clients: {
      claude: new Client({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      }),
    },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    runtimePrewarm: {
      unusedReleaseMs: UNUSED_RELEASE_MS,
      focusDwellMs: 0,
      freeMemoryBytes: freeMemoryBytes ?? undefined,
    },
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        if (name === "agent.session_open") {
          const open = request as PluginSessionOpenRequest;
          // Keep the Claude adapter off this machine's own Claude settings.
          open.env = { ...open.env, CLAUDE_CONFIG_DIR: join(workdir, "claude") };
        }
        return request;
      },
      hasBefore: (name) => name === "agent.session_open",
    },
  });
}

async function drain<T>(generator: AsyncGenerator<T>): Promise<void> {
  for await (const _ of generator) {
    // Subscribers observe the events.
  }
}

test("a client looking at an idle Claude agent starts its process, and the first send goes to that process", async () => {
  const { queryFactory, launched } = createQueryFactory();
  manager = createManager(queryFactory);
  const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(queryFactory).not.toHaveBeenCalled();

  manager.observeClientFocus({}, agent.id);
  await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));

  await drain(manager.streamAgent(agent.id, "summarize the release notes"));

  expect(queryFactory).toHaveBeenCalledTimes(1);
  expect(launched[0]!.sent).toHaveLength(1);
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  // The send used the process: the wait for a send no longer stops it.
  await new Promise((resolve) => setTimeout(resolve, UNUSED_RELEASE_MS * 2));
  expect(launched[0]!.close).not.toHaveBeenCalled();
});

test("a process nobody sends to is stopped again, and the agent stays open and idle without any event", async () => {
  const { queryFactory, launched } = createQueryFactory();
  manager = createManager(queryFactory);
  const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });

  manager.observeClientFocus({}, agent.id);
  await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(launched[0]!.close).toHaveBeenCalled(), {
    timeout: UNUSED_RELEASE_MS * 8,
  });
  unsubscribe();

  expect(launched[0]!.sent).toEqual([]);
  expect(events).toEqual([]);
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

  await drain(manager.streamAgent(agent.id, "summarize the release notes"));
  expect(queryFactory).toHaveBeenCalledTimes(2);
  expect(launched[1]!.sent).toHaveLength(1);
});

test("a hidden app or an internal agent starts nothing", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory);
  const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const internal = await manager.createAgent(
    { provider: "claude", cwd: workdir, internal: true },
    undefined,
    { workspaceId: undefined },
  );

  const source = {};
  manager.observeClientFocus(source, agent.id);
  manager.observeClientFocus(source, null);
  manager.observeClientFocus({}, internal.id);
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(queryFactory).not.toHaveBeenCalled();
});

/** An agent with a conversation, stored and not loaded, as every agent is after a daemon restart. */
async function createStoredAgent(
  config: Partial<AgentSessionConfig> = {},
  options: { archive?: boolean } = {},
): Promise<string> {
  const agent = await manager.createAgent(
    { provider: "claude", cwd: workdir, ...config },
    undefined,
    { workspaceId: undefined },
  );
  await drain(manager.streamAgent(agent.id, "list the open issues"));
  if (options.archive) await manager.archiveAgent(agent.id);
  else await manager.closeAgent(agent.id);
  expect(manager.getAgent(agent.id)).toBeNull();
  return agent.id;
}

test("a client looking at a stored Claude agent loads it and starts its process, and the first send goes to that process", async () => {
  const { queryFactory, launched } = createQueryFactory();
  manager = createManager(queryFactory);
  const agentId = await createStoredAgent();
  expect(queryFactory).toHaveBeenCalledTimes(1);

  manager.observeClientFocus({}, agentId);
  await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(2));
  expect(manager.getAgent(agentId)?.lifecycle).toBe("idle");
  expect(launched[1]!.sent).toEqual([]);

  await drain(manager.streamAgent(agentId, "summarize the release notes"));

  expect(queryFactory).toHaveBeenCalledTimes(2);
  expect(launched[1]!.sent).toHaveLength(1);
});

test("a look loads no archived agent, no internal agent and no agent without a conversation", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory);
  const archived = await createStoredAgent({}, { archive: true });
  const internal = await createStoredAgent({ internal: true });
  const fresh = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.closeAgent(fresh.id);
  const launches = queryFactory.mock.calls.length;

  for (const agentId of [archived, internal, fresh.id]) manager.observeClientFocus({}, agentId);
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(queryFactory).toHaveBeenCalledTimes(launches);
  for (const agentId of [archived, internal, fresh.id]) {
    expect(manager.getAgent(agentId)).toBeNull();
  }
});

test("a look loads no agent of a provider whose sessions start nothing ahead of a send", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory, NonPrewarmingClaudeClient);
  const agentId = await createStoredAgent();

  manager.observeClientFocus({}, agentId);
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(manager.getAgent(agentId)).toBeNull();
  expect(queryFactory).toHaveBeenCalledTimes(1);
});

test("the manager holds back an internal agent even when its session would prewarm", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory, InternalBlindClaudeClient);
  const internal = await manager.createAgent(
    { provider: "claude", cwd: workdir, internal: true },
    undefined,
    { workspaceId: undefined },
  );

  manager.observeClientFocus({}, internal.id);
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(queryFactory).not.toHaveBeenCalled();
});

test("by default the manager reads the system's free memory, and below 1 GiB a look starts nothing", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory, AvailableClaudeClient, null);
  const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  systemFreeMemory.bytes = GIB - 1;
  const source = {};
  manager.observeClientFocus(source, agent.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(queryFactory).not.toHaveBeenCalled();

  systemFreeMemory.bytes = GIB;
  manager.observeClientFocus(source, null);
  manager.observeClientFocus(source, agent.id);
  await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
});

test("after the daemon starts shutting down, a look starts nothing", async () => {
  const { queryFactory } = createQueryFactory();
  manager = createManager(queryFactory);
  const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  manager.prepareForShutdown();
  manager.observeClientFocus({}, agent.id);
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(queryFactory).not.toHaveBeenCalled();
});
