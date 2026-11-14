import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";

/**
 * A closed agent's reader shows the parent's timeline before Claude's subagent transcripts are
 * converted. The split may change only when events are handed over, never which or in what
 * order: these sessions route notifications through every kind of ownership replay decides.
 */

const SESSION_ID = "stages-session";
const TASK_ID = "toolu_task_meta";
const LEGACY_TASK_ID = "toolu_task_legacy";
const NESTED_TASK_ID = "toolu_task_nested";
const PARENT_BASH_ID = "toolu_parent_bash";
const CHILD_BASH_ID = "toolu_child_bash";
const ORPHAN_BASH_ID = "toolu_orphan_bash";
const WORKFLOW_ID = "toolu_workflow";
const WORKFLOW_RUN_ID = "wf_0123abcd-ef0";
const AGENT_ID = "a00000000000000a1";
const LEGACY_AGENT_ID = "a00000000000000a2";
const NESTED_AGENT_ID = "a00000000000000a3";

let clock = Date.UTC(2026, 10, 1, 0, 0, 0);
function timestamp(): string {
  clock += 1000;
  return new Date(clock).toISOString();
}

function entry(type: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type,
    uuid: `${type}-${clock}`,
    sessionId: SESSION_ID,
    timestamp: timestamp(),
    message: { role: type, content },
    ...extra,
  });
}

function toolUse(id: string, name: string, input: Record<string, unknown> = {}) {
  return { type: "tool_use", id, name, input };
}

function toolResult(id: string, content: string) {
  return { type: "tool_result", tool_use_id: id, content, is_error: false };
}

function notification(toolUseId: string): string {
  return entry(
    "user",
    `<task-notification>\n<task-id>${toolUseId}-task</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>Background work finished</summary>\n</task-notification>`,
  );
}

function sidechain(agentId: string, type: string, content: unknown, extra = {}): string {
  return entry(type, content, { isSidechain: true, agentId, ...extra });
}

interface LogRecord {
  msg: string;
  subagentReplay?: string;
  subagentEvents?: number;
}

describe("Claude history handed over timeline first", () => {
  let tempRoot: string;
  let cwd: string;
  let configDir: string;
  let records: LogRecord[];

  function write(file: string, lines: string[]): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${lines.join("\n")}\n`);
  }

  function writeSession(): void {
    const projectDir = claudeProjectDirSync(cwd, { configDir });
    write(path.join(projectDir, `${SESSION_ID}.jsonl`), [
      entry("user", "Investigate the build"),
      entry("assistant", [
        { type: "text", text: "Starting two helpers." },
        toolUse(TASK_ID, "Task", { subagent_type: "Explore", description: "Find the flake" }),
      ]),
      entry("user", [
        toolResult(TASK_ID, `Async agent launched successfully.\nagentId: ${AGENT_ID}`),
      ]),
      entry("assistant", [toolUse(LEGACY_TASK_ID, "Task", { description: "Legacy helper" })]),
      entry("user", [toolResult(LEGACY_TASK_ID, `agentId: ${LEGACY_AGENT_ID}\ndone`)]),
      entry("assistant", [toolUse(PARENT_BASH_ID, "Bash", { command: "npm test" })]),
      entry("user", [toolResult(PARENT_BASH_ID, "Command running in background")]),
      entry("assistant", [toolUse(WORKFLOW_ID, "Workflow", { scriptPath: "/tmp/flow.js" })]),
      entry("user", [
        toolResult(WORKFLOW_ID, `Workflow launched in background.\nRun ID: ${WORKFLOW_RUN_ID}`),
      ]),
      // Restored Task: replay drops it. Subagent's command: routed to the subagent.
      notification(TASK_ID),
      notification(CHILD_BASH_ID),
      // The parent's own command and one nobody declared stay parent rows.
      notification(PARENT_BASH_ID),
      notification(ORPHAN_BASH_ID),
      JSON.stringify({
        type: "system",
        subtype: "task_notification",
        timestamp: timestamp(),
        task_id: WORKFLOW_RUN_ID,
        tool_use_id: WORKFLOW_ID,
        status: "completed",
        summary: "Workflow completed",
      }),
      entry("user", "And now?"),
      entry("assistant", [{ type: "text", text: "All done." }], {
        message: { role: "assistant", content: [{ type: "text", text: "All done." }] },
      }),
    ]);
    const subagents = path.join(projectDir, SESSION_ID, "subagents");
    write(path.join(subagents, `agent-${AGENT_ID}.jsonl`), [
      sidechain(AGENT_ID, "user", "Find the flake"),
      sidechain(AGENT_ID, "assistant", [
        toolUse(CHILD_BASH_ID, "Bash", { command: "npm test -- --watch" }),
        toolUse(NESTED_TASK_ID, "Task", { description: "Nested helper" }),
      ]),
      sidechain(AGENT_ID, "user", [toolResult(CHILD_BASH_ID, "running")]),
      sidechain(AGENT_ID, "user", [toolResult(NESTED_TASK_ID, "nested done")]),
      sidechain(AGENT_ID, "assistant", [{ type: "text", text: "Found it." }], {
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Found it." }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ]);
    writeFileSync(
      path.join(subagents, `agent-${AGENT_ID}.meta.json`),
      JSON.stringify({ agentType: "Explore", description: "Find the flake", toolUseId: TASK_ID }),
    );
    write(path.join(subagents, `agent-${NESTED_AGENT_ID}.jsonl`), [
      sidechain(NESTED_AGENT_ID, "user", "Nested helper"),
      sidechain(NESTED_AGENT_ID, "assistant", [{ type: "text", text: "Nested answer." }]),
    ]);
    writeFileSync(
      path.join(subagents, `agent-${NESTED_AGENT_ID}.meta.json`),
      JSON.stringify({ toolUseId: NESTED_TASK_ID, spawnDepth: 2 }),
    );
    write(path.join(subagents, `agent-${LEGACY_AGENT_ID}.jsonl`), [
      sidechain(LEGACY_AGENT_ID, "assistant", [{ type: "text", text: "Legacy answer." }]),
    ]);
    write(path.join(subagents, "workflows", WORKFLOW_RUN_ID, "agent-wfchild.jsonl"), [
      sidechain("wfchild", "user", "Internal workflow prompt"),
      sidechain("wfchild", "assistant", [{ type: "text", text: "Workflow child output" }]),
    ]);
    write(path.join(projectDir, SESSION_ID, "workflows", `${WORKFLOW_RUN_ID}.json`), [
      JSON.stringify({
        runId: WORKFLOW_RUN_ID,
        summary: "Run the flow",
        status: "completed",
        startTime: clock,
        timestamp: timestamp(),
      }),
    ]);
  }

  async function resume(): Promise<AgentSession> {
    const client = new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory: (() => {
        throw new Error("history must not start a query");
      }) as never,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.220",
    });
    return client.resumeSession({ provider: "claude", sessionId: SESSION_ID }, { cwd });
  }

  async function drain(events: AsyncIterable<AgentStreamEvent>): Promise<AgentStreamEvent[]> {
    const drained: AgentStreamEvent[] = [];
    for await (const event of events) drained.push(event);
    return drained;
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-stages-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    records = [];
    writeSession();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("hands over exactly the events a full read does, the timeline first", async () => {
    const fullSession = await resume();
    const full = await drain(fullSession.streamHistory());
    await fullSession.close();

    const session = await resume();
    const stages = session.streamHistoryTimelineFirst!();
    const timeline = await drain(stages.timeline);
    const rest = await drain(stages.rest);
    await session.close();

    expect([...timeline, ...rest]).toEqual(full);
    expect(timeline).toEqual(full.filter((event) => event.type === "timeline"));
    expect(rest.every((event) => event.type === "provider_subagent")).toBe(true);

    // The session decides ownership: the restored Task's and the workflow's notifications are
    // dropped, the subagent's command is routed to it, and the rest stay parent rows.
    const parentNotifications = timeline.flatMap((event) =>
      event.type === "timeline" &&
      event.item.type === "tool_call" &&
      event.item.name === "task_notification"
        ? [event.item.metadata?.toolUseId]
        : [],
    );
    expect(parentNotifications).toEqual([PARENT_BASH_ID, ORPHAN_BASH_ID]);
    const routed = rest.filter(
      (event) =>
        event.type === "provider_subagent" &&
        event.event.type === "timeline" &&
        event.event.id === TASK_ID &&
        event.event.item.type === "tool_call" &&
        event.event.item.name === "task_notification",
    );
    expect(routed).toHaveLength(1);
    // Replay's own events come before the parent's routed one, as in a full read.
    expect(rest.at(-1)).toBe(routed[0]);
    const declared = rest.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event.id] : [],
    );
    expect(new Set(declared)).toEqual(
      new Set([TASK_ID, LEGACY_TASK_ID, NESTED_TASK_ID, WORKFLOW_ID]),
    );
  });

  test("converts the subagent transcripts only when the rest is read", async () => {
    const session = await resume();
    const stages = session.streamHistoryTimelineFirst!();
    await drain(stages.timeline);

    expect(
      records.filter((record) => record.msg === "Loaded Claude history from transcript"),
    ).toEqual([expect.objectContaining({ subagentReplay: "deferred", subagentEvents: 0 })]);
    expect(
      records.some((record) => record.msg === "Replayed deferred Claude subagent history"),
    ).toBe(false);

    const rest = await drain(stages.rest);
    expect(
      records.filter((record) => record.msg === "Replayed deferred Claude subagent history"),
    ).toEqual([expect.objectContaining({ subagentEvents: rest.length })]);
    await session.close();
  });

  test("a full read after the timeline stage hands over only what is left", async () => {
    const fullSession = await resume();
    const full = await drain(fullSession.streamHistory());
    await fullSession.close();

    const session = await resume();
    const timeline = await drain(session.streamHistoryTimelineFirst!().timeline);
    const remaining = await drain(session.streamHistory());
    await session.close();

    expect([...timeline, ...remaining]).toEqual(full);
  });

  test("closing before the rest is read leaves nothing running", async () => {
    const session = await resume();
    const stages = session.streamHistoryTimelineFirst!();
    expect((await drain(stages.timeline)).length).toBeGreaterThan(0);
    await session.close();

    expect(await drain(stages.rest)).toEqual([]);
    expect(
      records.some((record) => record.msg === "Replayed deferred Claude subagent history"),
    ).toBe(false);
  });

  test("a replay closed midway fails the rest instead of handing over part of it", async () => {
    const session = await resume();
    const stages = session.streamHistoryTimelineFirst!();
    await drain(stages.timeline);

    const rest = drain(stages.rest);
    const closing = session.close();

    await expect(rest).rejects.toThrow("superseded");
    await closing;
  });
});
