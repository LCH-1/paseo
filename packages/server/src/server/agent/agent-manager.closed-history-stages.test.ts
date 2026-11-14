import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { asInternals } from "../test-utils/class-mocks.js";
import { AgentManager } from "./agent-manager.js";
import type { AgentClient } from "./agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { claudeProjectDirSync } from "./providers/claude/project-dir.js";
import { CodexAppServerAgentClient } from "./providers/codex-app-server-agent.js";
import {
  ROLLOUT_FIXTURE_THREADS,
  writeCodexRolloutFixture,
} from "./providers/codex/test-utils/rollout-fixture.js";

/**
 * After a restart, the first page of a closed agent is answered as soon as the provider has its
 * timeline, before its subagents' transcripts are read. Through the real Claude and Codex
 * readers, that page and everything read after it must be what reading all of it first gives.
 */

const logger = createTestLogger();

function closedRecord(overrides: Partial<StoredAgentRecord>): StoredAgentRecord {
  return {
    id: "00000000-0000-4000-8000-000000000401",
    provider: "codex",
    cwd: process.cwd(),
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    lastUserMessageAt: "2026-11-01T00:00:00.000Z",
    lastStatus: "closed",
    labels: {},
    ...overrides,
  };
}

function withoutEpoch(result: AgentTimelineFetchResult) {
  const { epoch: _epoch, ...rest } = result;
  return rest;
}

async function readSubagents(manager: AgentManager, record: StoredAgentRecord) {
  const subagents = await manager.readStoredProviderSubagents(record);
  const subagentTimelines = [];
  for (const subagent of subagents) {
    const read = await manager.readStoredProviderSubagentTimeline(record, subagent.id, {
      direction: "tail",
      limit: 0,
    });
    subagentTimelines.push(read && withoutEpoch(read.timeline));
  }
  return { subagents, subagentTimelines };
}

/**
 * Reads a closed agent the way a reopened tab does, optionally without the split. After a
 * restart a restored subagent tab can ask before its parent's page does: `first` reads the
 * subagent list, or one subagent's timeline, before anything else.
 */
async function readClosedAgent(
  client: AgentClient,
  record: StoredAgentRecord,
  options: { split: boolean; first?: "subagent list" | { subagentTimeline: string } },
) {
  let splitReads = 0;
  const resume = client.resumeSession.bind(client);
  vi.spyOn(client, "resumeSession").mockImplementation(async (...args) => {
    const session = await resume(...args);
    const streamHistoryTimelineFirst = session.streamHistoryTimelineFirst?.bind(session);
    session.streamHistoryTimelineFirst =
      options.split && streamHistoryTimelineFirst
        ? () => {
            splitReads += 1;
            return streamHistoryTimelineFirst();
          }
        : undefined;
    return session;
  });
  const manager = new AgentManager({ clients: { [record.provider]: client }, logger });
  const firstTimeline =
    typeof options.first === "object"
      ? await manager.readStoredProviderSubagentTimeline(record, options.first.subagentTimeline, {
          direction: "tail",
          limit: 0,
        })
      : undefined;
  const firstSubagents =
    options.first === "subagent list" ? await readSubagents(manager, record) : undefined;
  const page = await manager.readStoredTimeline(record, { direction: "tail", limit: 3 });
  const older = await manager.readStoredTimeline(record, {
    direction: "before",
    cursor: { epoch: page.epoch, seq: page.startSeq! },
    limit: 3,
  });
  const all = await manager.readStoredTimeline(record, { direction: "tail", limit: 0 });
  const { subagents, subagentTimelines } = firstSubagents ?? (await readSubagents(manager, record));
  await manager.flushForShutdown();
  return {
    splitReads,
    firstSubagentTimeline: firstTimeline && withoutEpoch(firstTimeline.timeline),
    page,
    older,
    all,
    // Descriptors without event times are stamped when read.
    subagents: subagents.map(({ createdAt: _created, updatedAt: _updated, ...rest }) => rest),
    subagentTimelines,
  };
}

function expectSameReads(
  split: Awaited<ReturnType<typeof readClosedAgent>>,
  whole: Awaited<ReturnType<typeof readClosedAgent>>,
): void {
  // One provider read each; only the first was split.
  expect(split.splitReads).toBe(1);
  expect(whole.splitReads).toBe(0);
  expect(split.page.rows.length).toBeGreaterThan(0);
  expect(withoutEpoch(split.page)).toEqual(withoutEpoch(whole.page));
  expect(withoutEpoch(split.older)).toEqual(withoutEpoch(whole.older));
  expect(withoutEpoch(split.all)).toEqual(withoutEpoch(whole.all));
  expect(split.subagents.length).toBeGreaterThan(0);
  expect(split.subagents).toEqual(whole.subagents);
  expect(split.subagentTimelines).toEqual(whole.subagentTimelines);
  // One epoch throughout; the early page is the end of the finished timeline.
  expect(split.older.epoch).toBe(split.page.epoch);
  expect(split.all.epoch).toBe(split.page.epoch);
  expect(split.all.rows.slice(-split.page.rows.length)).toEqual(split.page.rows);
  const seqs = split.all.rows.map((row) => row.seqEnd);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
}

/**
 * A split read whose first request is the subagent list or a subagent's timeline answers it
 * only once the subagents are read, with what the read without the split gives.
 */
async function expectSubagentFirstReadsMatch(
  client: () => AgentClient,
  record: StoredAgentRecord,
  whole: Awaited<ReturnType<typeof readClosedAgent>>,
): Promise<void> {
  expectSameReads(
    await readClosedAgent(client(), record, { split: true, first: "subagent list" }),
    whole,
  );
  for (const [index, subagent] of whole.subagents.entries()) {
    const timelineFirst = await readClosedAgent(client(), record, {
      split: true,
      first: { subagentTimeline: subagent.id },
    });
    expect(whole.subagentTimelines[index]).toBeTruthy();
    expect(timelineFirst.firstSubagentTimeline).toEqual(whole.subagentTimelines[index]);
    expectSameReads(timelineFirst, whole);
  }
}

describe("closed agents read through their providers' history readers", () => {
  let workdir: string;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-stages-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(workdir, { recursive: true, force: true });
  });

  test("a Claude agent's reads match reading its whole history first, whichever comes first", async () => {
    const cwd = join(workdir, "repo");
    const configDir = join(workdir, "claude");
    mkdirSync(cwd, { recursive: true });
    // Keep the Claude adapter off this machine's own Claude settings and transcripts.
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const sessionId = "closed-stages-session";
    const projectDir = claudeProjectDirSync(cwd, { configDir });
    let second = 0;
    const line = (type: string, content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        type,
        uuid: `${type}-${second}`,
        timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, ++second)).toISOString(),
        message: { role: type, content },
        ...extra,
      });
    const notification = (toolUseId: string) =>
      line(
        "user",
        `<task-notification>\n<task-id>${toolUseId}-task</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`,
      );
    const parent: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      parent.push(
        line("user", `prompt ${index}`),
        line("assistant", [{ type: "text", text: `answer ${index}` }]),
      );
    }
    parent.push(
      line("assistant", [
        { type: "tool_use", id: "toolu_task", name: "Task", input: { description: "Helper" } },
        { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm test" } },
      ]),
      line("user", [
        { type: "tool_result", tool_use_id: "toolu_task", content: "agentId: helper-1" },
        { type: "tool_result", tool_use_id: "toolu_bash", content: "running" },
      ]),
      notification("toolu_task"),
      notification("toolu_child_bash"),
      notification("toolu_bash"),
      line("user", "last prompt"),
      line("assistant", [{ type: "text", text: "last answer" }]),
    );
    const transcript = join(projectDir, `${sessionId}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${parent.join("\n")}\n`);
    const subagents = join(projectDir, sessionId, "subagents");
    mkdirSync(subagents, { recursive: true });
    const sidechain = { isSidechain: true, agentId: "helper-1" };
    writeFileSync(
      join(subagents, "agent-helper-1.jsonl"),
      [
        line("user", "Helper", sidechain),
        line(
          "assistant",
          [{ type: "tool_use", id: "toolu_child_bash", name: "Bash", input: { command: "ls" } }],
          sidechain,
        ),
        line("user", [{ type: "tool_result", tool_use_id: "toolu_child_bash", content: "ok" }], {
          ...sidechain,
        }),
        line("assistant", [{ type: "text", text: "helper answer" }], sidechain),
      ].join("\n"),
    );
    writeFileSync(
      join(subagents, "agent-helper-1.meta.json"),
      JSON.stringify({ agentType: "Explore", toolUseId: "toolu_task" }),
    );
    const record = closedRecord({
      provider: "claude",
      cwd,
      persistence: { provider: "claude", sessionId, metadata: { cwd } },
    });
    const client = () =>
      new ClaudeAgentClient({
        logger,
        queryFactory: () => {
          throw new Error("reading history must not start a query");
        },
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.220",
      });

    const split = await readClosedAgent(client(), record, { split: true });
    const whole = await readClosedAgent(client(), record, { split: false });

    expectSameReads(split, whole);
    expect(split.subagentTimelines.some((timeline) => timeline?.rows.length)).toBe(true);
    await expectSubagentFirstReadsMatch(client, record, whole);
  });

  test("a Codex agent's reads match reading its whole history first, whichever comes first", async () => {
    const codexHome = join(workdir, "codex");
    mkdirSync(codexHome, { recursive: true });
    writeCodexRolloutFixture(codexHome);
    vi.stubEnv("CODEX_HOME", codexHome);
    const cwd = "C:\\fixture\\repo";
    const record = closedRecord({
      provider: "codex",
      cwd,
      persistence: {
        provider: "codex",
        sessionId: ROLLOUT_FIXTURE_THREADS.root,
        metadata: { cwd, model: "gpt-5.4" },
      },
    });
    const client = () => {
      const provider = new CodexAppServerAgentClient(logger);
      const internals = asInternals<{
        goalsEnabledPromise: Promise<boolean> | null;
        autoReviewEnabledPromise: Promise<boolean> | null;
        spawnAppServer: () => Promise<never>;
      }>(provider);
      internals.goalsEnabledPromise = Promise.resolve(false);
      internals.autoReviewEnabledPromise = Promise.resolve(false);
      internals.spawnAppServer = async () => {
        throw new Error("the rollouts answer without an app-server");
      };
      return provider;
    };

    const split = await readClosedAgent(client(), record, { split: true });
    const whole = await readClosedAgent(client(), record, { split: false });

    expectSameReads(split, whole);
    await expectSubagentFirstReadsMatch(client, record, whole);
  });
});
