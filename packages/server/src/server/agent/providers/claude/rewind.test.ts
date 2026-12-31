import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Query } from "@anthropic-ai/claude-agent-sdk";

import {
  findSteeredMessageParent,
  revertClaudeConversation,
  prepareClaudeFileRewind,
  revertClaudeFiles,
  realClaudeRewindSdk,
} from "./rewind.js";
import { rewindRecords } from "./rewind-checkpoints.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";

describe("Claude rewind", () => {
  test("forks the conversation up to the user message", async () => {
    const claude = new FakeClaudeSdk();
    let sessionId = "original-session";

    await revertClaudeConversation({
      sdk: claude,
      sessionId,
      transcriptPath: "/claude/projects/repo/original-session.jsonl",
      messageId: "user-message-1",
      setSessionId: (nextSessionId) => {
        sessionId = nextSessionId;
      },
    });

    expect(claude.recordedForks).toEqual([{ upToMessageId: "user-message-1" }]);
    expect(sessionId).toBe("forked-session-1");
  });

  test("translates Paseo timeline message ids before forking", async () => {
    const claude = new FakeClaudeSdk();
    let sessionId = "original-session";

    await revertClaudeConversation({
      sdk: claude,
      sessionId,
      transcriptPath: "/claude/projects/repo/original-session.jsonl",
      messageId: "timeline-message-1",
      resolveMessageId: () => "claude-jsonl-message-1",
      setSessionId: (nextSessionId) => {
        sessionId = nextSessionId;
      },
    });

    expect(claude.recordedForks).toEqual([{ upToMessageId: "claude-jsonl-message-1" }]);
    expect(sessionId).toBe("forked-session-1");
  });

  test("rewinds tracked files to the user message", async () => {
    const claude = new FakeClaudeSdk();

    await revertClaudeFiles({
      query: claude.createQuery() as Query,
      messageId: "user-message-1",
    });

    expect(claude.recordedFileRewinds).toEqual([{ userMessageId: "user-message-1" }]);
  });

  test("translates Paseo timeline message ids before rewinding files", async () => {
    const claude = new FakeClaudeSdk();

    await revertClaudeFiles({
      query: claude.createQuery() as Query,
      messageId: "timeline-message-1",
      resolveMessageId: () => "claude-jsonl-message-1",
    });

    expect(claude.recordedFileRewinds).toEqual([{ userMessageId: "claude-jsonl-message-1" }]);
  });

  test("rebinds the Claude session before composed rewind returns for rehydrate", async () => {
    const claude = new FakeClaudeSdk();
    claude.setNextSessionId("forked-before-rehydrate");
    let sessionId = "original-session";

    await revertClaudeConversation({
      sdk: claude,
      beforeSwitch: await prepareClaudeFileRewind(claude.createQuery() as Query, "user-message-1", {
        sdk: claude,
        sessionId,
        transcriptPath: "/claude/projects/repo/original-session.jsonl",
      }),
      sessionId,
      transcriptPath: "/claude/projects/repo/original-session.jsonl",
      messageId: "user-message-1",
      setSessionId: (nextSessionId) => {
        sessionId = nextSessionId;
      },
    });

    expect(claude.recordedFileRewinds).toEqual([
      { userMessageId: "user-message-1" },
      { userMessageId: "user-message-1" },
    ]);
    expect(claude.recordedForks).toEqual([{ upToMessageId: "user-message-1" }]);
    expect(sessionId).toBe("forked-before-rehydrate");
  });
});

interface TranscriptLine {
  type: "user" | "assistant";
  uuid: string;
  parentUuid: string | null;
  text: string;
}

function writeTranscript(
  transcriptPath: string,
  sessionId: string,
  lines: Array<TranscriptLine | string>,
): void {
  const entries = lines.map((line) => {
    if (typeof line === "string") return line;
    const { type, uuid, parentUuid, text } = line;
    return JSON.stringify({
      type,
      uuid,
      parentUuid,
      sessionId,
      cwd: "/repo",
      timestamp: new Date().toISOString(),
      message: { role: type, content: text },
    });
  });
  writeFileSync(transcriptPath, `${entries.join("\n")}\n`, "utf8");
}

function readMessageTexts(transcriptPath: string): string[] {
  const entries = readFileSync(transcriptPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { message?: { content: string } });
  return entries.flatMap((entry) => (entry.message ? [entry.message.content] : []));
}

describe("Claude rewind against the Claude SDK", () => {
  let tempRoot: string | null = null;
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;

  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
    if (previousConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  });

  test("preserves deferred tool data and split Unicode lines and drops the unused suffix", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-lines-"));
    const sessionId = randomUUID();
    const transcriptPath = path.join(tempRoot, sessionId + ".jsonl");
    const user = randomUUID(),
      result = randomUUID(),
      assistant = randomUUID();
    const text = "한글😃".repeat(155000);
    const lines = [
      {
        type: "user",
        uuid: user,
        parentUuid: null,
        sessionId,
        message: { role: "user", content: "first" },
      },
      { type: "api-request-blob", sessionId, trace: text },
      {
        type: "user",
        uuid: result,
        parentUuid: user,
        sessionId,
        message: { role: "user", content: [{ type: "tool_result", content: text }] },
        toolUseResult: { stdout: text },
        tool_use_result: { legacy: true },
      },
      {
        type: "assistant",
        uuid: assistant,
        parentUuid: result,
        sessionId,
        message: { role: "assistant", content: text },
      },
      {
        type: "user",
        uuid: randomUUID(),
        parentUuid: assistant,
        sessionId,
        message: { role: "user", content: "dropped" },
      },
    ];
    const content = ["bad record", ...lines.map((row) => JSON.stringify(row))].join("\r\n");
    writeFileSync(transcriptPath, content);
    const fork = await realClaudeRewindSdk.forkSession(sessionId, {
      transcriptPath,
      upToMessageId: assistant,
    });
    const records = readFileSync(path.join(tempRoot, fork.sessionId + ".jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records.map((r) => r.type)).toEqual(["user", "user", "assistant", "custom-title"]);
    expect(records[1].message.content[0].content === text).toBe(true);
    expect(records[1].toolUseResult.stdout === text).toBe(true);
    expect(records[1].tool_use_result).toEqual({ legacy: true });
    expect(records[2].message.content === text).toBe(true);
    expect(records[2].parentUuid).toBe(records[1].uuid);
    expect(records[2].forkedFrom.messageUuid).toBe(assistant);
    expect(records[1].sessionId).toBe(fork.sessionId);
    expect(readFileSync(transcriptPath, "utf8") === content).toBe(true);
  });

  test("retains only complete private checkpoints for the prompts the fork kept", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-checkpoints-"));
    const project = path.join(tempRoot, "projects", "repo");
    const sessionId = randomUUID();
    const original = path.join(tempRoot, "file-history", sessionId);
    mkdirSync(project, { recursive: true });
    mkdirSync(original, { recursive: true });
    const keep = "0011223344556677@v1",
      drop = "0011223344556677@v2";
    writeFileSync(path.join(original, keep), "before");
    writeFileSync(path.join(original, drop), "after");
    const user = randomUUID(),
      other = randomUUID(),
      reply = randomUUID(),
      removed = randomUUID();
    const file = path.join(project, sessionId + ".jsonl");
    const snapshot = (id: string, name: string) =>
      JSON.stringify({
        type: "file-history-snapshot",
        messageId: id,
        isSnapshotUpdate: false,
        snapshot: {
          messageId: id,
          trackedFileBackups: {
            "file.txt": { backupFileName: name },
            "new.txt": { backupFileName: null },
          },
        },
      });
    writeTranscript(file, sessionId, [
      { type: "user", uuid: user, parentUuid: null, text: "kept" },
      snapshot(user, keep),
      { type: "user", uuid: other, parentUuid: user, text: "no backup" },
      snapshot(other, "../" + sessionId + "/" + drop),
      { type: "assistant", uuid: reply, parentUuid: other, text: "end" },
      { type: "user", uuid: removed, parentUuid: reply, text: "removed" },
      snapshot(removed, drop),
    ]);
    const fork = await realClaudeRewindSdk.forkSession(sessionId, {
      upToMessageId: reply,
      transcriptPath: file,
    });
    const output = path.join(project, fork.sessionId + ".jsonl");
    const records = readFileSync(output, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records[0].paseoOriginalMessageId).toBe(user);
    expect(records[0].uuid).not.toBe(user);
    const kept = records.filter((r) => r.type === "file-history-snapshot");
    expect(kept).toHaveLength(1);
    expect(kept[0].messageId).toBe(records[0].uuid);
    expect(kept[0].snapshot.messageId).toBe(records[0].uuid);
    const copied = path.join(tempRoot, "file-history", fork.sessionId);
    expect(readdirSync(copied)).toEqual([keep]);
    expect(readFileSync(path.join(copied, keep), "utf8")).toBe("before");
    await fork.discard!();
    expect(readdirSync(project)).toEqual([sessionId + ".jsonl"]);
    expect(readdirSync(path.join(tempRoot, "file-history"))).toEqual([sessionId]);
    expect(readdirSync(original).sort()).toEqual([keep, drop]);
  });

  test.each(["complete", "missing", "malformed", "only-new"])(
    "a repeated rewind only sees the final checkpoint for a retained prompt (%s)",
    async (state) => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-update-"));
      const project = path.join(tempRoot, "projects", "repo");
      const sessionId = randomUUID();
      const original = path.join(tempRoot, "file-history", sessionId);
      const user = randomUUID();
      const reply = randomUUID();
      const file = path.join(project, sessionId + ".jsonl");
      const first = "0011223344556677@v1";
      const last = "8899aabbccddeeff@v1";
      const updated = state === "malformed" ? "../bad" : last;
      mkdirSync(project, { recursive: true });
      if (state !== "only-new") {
        mkdirSync(original, { recursive: true });
        writeFileSync(path.join(original, first), "old");
        if (state === "complete") writeFileSync(path.join(original, last), "latest");
      }
      const snapshot = (update: boolean) =>
        JSON.stringify({
          type: "file-history-snapshot",
          messageId: user,
          isSnapshotUpdate: update,
          snapshot: {
            messageId: user,
            trackedFileBackups: {
              "a.txt": { backupFileName: state === "only-new" ? null : first },
              ...(update && {
                "b.txt": {
                  backupFileName: state === "only-new" ? null : updated,
                },
              }),
            },
          },
        });
      writeTranscript(file, sessionId, [
        { type: "user", uuid: user, parentUuid: null, text: "kept" },
        snapshot(false),
        snapshot(true),
        { type: "assistant", uuid: reply, parentUuid: user, text: "end" },
      ]);

      const fork = await realClaudeRewindSdk.forkSession(sessionId, {
        upToMessageId: reply,
        transcriptPath: file,
      });
      const output = path.join(project, fork.sessionId + ".jsonl");
      const records = readFileSync(output, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const kept = records.filter((r) => r.type === "file-history-snapshot");
      const available = state === "complete" || state === "only-new";
      expect(kept).toHaveLength(available ? 1 : 0);
      const check = realClaudeRewindSdk.verifyFileCheckpoint!({
        transcriptPath: output,
        sessionId: fork.sessionId,
        messageId: records[0].uuid,
      });
      if (available) {
        await expect(check).resolves.toBeUndefined();
        expect(kept[0].isSnapshotUpdate).toBe(false);
        expect(Object.keys(kept[0].snapshot.trackedFileBackups)).toEqual(["a.txt", "b.txt"]);
      } else {
        await expect(check).rejects.toThrow("No file checkpoint found");
        expect(readdirSync(path.dirname(original))).toEqual([sessionId]);
      }
      await fork.discard!();
      expect(readdirSync(project)).toEqual([sessionId + ".jsonl"]);
    },
  );

  test("refuses a checkpoint if Claude appends an update during verification", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-race-"));
    const file = path.join(tempRoot, randomUUID() + ".jsonl");
    const messageId = randomUUID();
    const row = {
      type: "file-history-snapshot",
      messageId,
      snapshot: { messageId, trackedFileBackups: {} },
    };
    writeFileSync(file, JSON.stringify(row) + "\n");
    const source = await open(file, "r");
    try {
      const records = rewindRecords(file, source);
      expect((await records.next()).done).toBe(false);
      writeFileSync(file, JSON.stringify({ ...row, isSnapshotUpdate: true }) + "\n", { flag: "a" });
      await expect(records.next()).rejects.toThrow("No file checkpoint found");
    } finally {
      await source.close();
    }
  });

  test.each(["normal", "foreign", "checkpoint", "user", "truncated", "unrelated"])(
    "handles a Claude write interrupted inside a signature (%s)",
    async (kind) => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-joined-"));
      const sessionId = randomUUID();
      const transcriptPath = path.join(tempRoot, sessionId + ".jsonl");
      const user = randomUUID();
      const assistant = randomUUID();
      const request = {
        type: "user",
        uuid: user,
        parentUuid: null,
        sessionId,
        message: { role: "user", content: "before" },
      };
      const message = {
        role: "assistant",
        content: [{ type: "thinking", thinking: "한글", signature: "a".repeat(5000) }],
      };
      const broken = JSON.stringify({
        parentUuid: randomUUID(),
        isSidechain: false,
        message,
      }).slice(0, -5);
      const reply = {
        parentUuid: user,
        isSidechain: false,
        message,
        type: "assistant",
        uuid: assistant,
        sessionId: kind === "foreign" ? randomUUID() : sessionId,
      };
      let prefix = broken;
      if (kind === "checkpoint") prefix = '{"type":"file-history-snapshot","snapshot":';
      if (kind === "unrelated") prefix = '{"unknown":';
      let suffix = JSON.stringify(reply);
      if (kind === "user")
        suffix = JSON.stringify({
          parentUuid: user,
          type: "user",
          message: request.message,
          sessionId,
          uuid: assistant,
        });
      if (kind === "truncated") suffix = suffix.slice(0, -1);
      const content = JSON.stringify(request) + "\n" + prefix + suffix;
      writeFileSync(transcriptPath, content);

      const fork = realClaudeRewindSdk.forkSession(sessionId, {
        transcriptPath,
        upToMessageId: assistant,
      });
      if (kind === "normal") {
        const result = await fork;
        const rows = readFileSync(path.join(tempRoot, result.sessionId + ".jsonl"), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(rows.map((row) => row.type)).toEqual(["user", "assistant", "custom-title"]);
        expect(rows[1].message).toEqual(message);
        expect(rows[1].forkedFrom.messageUuid).toBe(assistant);
        await result.discard?.();
      } else {
        await expect(fork).rejects.toThrow("No file checkpoint found");
      }
      expect(readFileSync(transcriptPath, "utf8")).toBe(content);
      expect(readdirSync(tempRoot)).toEqual([sessionId + ".jsonl"]);
    },
  );

  test.each(["partial-tail", "partial-line", "invalid-utf8", "missing-id", "conflicting-id"])(
    "refuses a damaged checkpoint before a first or repeated rewind (%s)",
    async (damage) => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-damaged-"));
      const project = path.join(tempRoot, "projects", "repo");
      const sessionId = randomUUID();
      const messageId = randomUUID();
      const reply = randomUUID();
      const transcriptPath = path.join(project, sessionId + ".jsonl");
      mkdirSync(project, { recursive: true });
      const created = { backupFileName: null };
      const original = {
        type: "file-history-snapshot",
        messageId,
        snapshot: { messageId, trackedFileBackups: { "a.txt": created } },
      };
      let updatedId: string | undefined = messageId;
      if (damage === "missing-id") updatedId = undefined;
      if (damage === "conflicting-id") updatedId = reply;
      let update = JSON.stringify({
        ...original,
        messageId: updatedId,
        isSnapshotUpdate: true,
        snapshot: { messageId, trackedFileBackups: { "a.txt": created, "b.txt": created } },
      });
      writeTranscript(transcriptPath, sessionId, [
        { type: "user", uuid: messageId, parentUuid: null, text: "kept" },
        JSON.stringify(original),
        { type: "assistant", uuid: reply, parentUuid: messageId, text: "reply" },
      ]);
      if (damage === "partial-line") update = update.slice(0, -3) + "\r\n{}\n";
      if (damage === "partial-tail") update = update.slice(0, -3);
      const broken = Buffer.from(update);
      if (damage === "invalid-utf8") broken[broken.indexOf("b.txt")] = 0xff;
      const data = Buffer.concat([readFileSync(transcriptPath), Buffer.from("\n"), broken]);
      writeFileSync(transcriptPath, data);

      await expect(
        realClaudeRewindSdk.verifyFileCheckpoint!({ transcriptPath, sessionId, messageId }),
      ).rejects.toThrow("No file checkpoint found");
      await expect(
        realClaudeRewindSdk.forkSession(sessionId, { transcriptPath, upToMessageId: reply }),
      ).rejects.toThrow("No file checkpoint found");
      expect(readdirSync(project)).toEqual([sessionId + ".jsonl"]);
      expect(readFileSync(transcriptPath).equals(data)).toBe(true);
    },
  );

  test("rejects a partial checkpoint before applying any files, including on the first turn", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-partial-rewind-"));
    const project = path.join(tempRoot, "projects", "repo");
    const sessionId = randomUUID();
    const messageId = randomUUID();
    const backups = path.join(tempRoot, "file-history", sessionId);
    const transcriptPath = path.join(project, sessionId + ".jsonl");
    mkdirSync(backups, { recursive: true });
    mkdirSync(project, { recursive: true });
    const backup = "0123456789abcdef@v1";
    const expired = "0123456789abcdef@v2";
    writeFileSync(path.join(backups, backup), "first");
    const snapshot = {
      type: "file-history-snapshot",
      messageId,
      snapshot: {
        messageId,
        trackedFileBackups: {
          "a.txt": { backupFileName: backup },
          "b.txt": { backupFileName: expired },
          "new.txt": { backupFileName: null },
        },
      },
    };
    writeFileSync(transcriptPath, JSON.stringify(snapshot) + "\n");
    const calls: boolean[] = [];
    const query = {
      rewindFiles: async (_id: string, { dryRun }: { dryRun: boolean }) => {
        calls.push(dryRun);
        return { canRewind: true };
      },
    } as unknown as Query;
    const apply = await prepareClaudeFileRewind(query, messageId, {
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
    });
    await expect(apply()).rejects.toThrow("No file checkpoint found");
    await expect(apply([snapshot])).rejects.toThrow("No file checkpoint found");
    expect(calls).toEqual([true]);
    writeFileSync(path.join(backups, expired), "second");
    await apply([snapshot]);
    expect(calls).toEqual([true, false]);
  });

  test("a partial link refusal cannot be reported as a successful combined rewind", async () => {
    const query = {
      rewindFiles: async () => ({ canRewind: true, skippedLinks: 1 }),
    } as unknown as Query;
    await expect(revertClaudeFiles({ query, messageId: "prompt" })).rejects.toThrow(
      "skipped one or more tracked files",
    );
  });

  test("discards the prepared fork when a file restore is refused", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-refused-"));
    const sessionId = randomUUID(),
      messageId = randomUUID();
    const transcriptPath = path.join(tempRoot, sessionId + ".jsonl");
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: messageId, parentUuid: null, text: "first" },
    ]);
    const before = readFileSync(transcriptPath, "utf8");
    let switched = false;
    await expect(
      revertClaudeConversation({
        sdk: realClaudeRewindSdk,
        sessionId,
        transcriptPath,
        messageId,
        beforeSwitch: async () => {
          throw new Error("backup unavailable");
        },
        setSessionId: () => {
          switched = true;
        },
      }),
    ).rejects.toThrow("backup unavailable");
    expect(switched).toBe(false);
    expect(readdirSync(tempRoot)).toEqual([sessionId + ".jsonl"]);
    expect(readFileSync(transcriptPath, "utf8")).toBe(before);
  });

  test("forks a session that lives in a provider's own CLAUDE_CONFIG_DIR", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-config-dir-"));
    // The provider sets CLAUDE_CONFIG_DIR for Claude Code; the daemon's own environment does not.
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "custom-claude-dir", "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const firstReply = randomUUID();
    const secondUser = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      { type: "assistant", uuid: firstReply, parentUuid: firstUser, text: "first reply" },
      { type: "user", uuid: secondUser, parentUuid: firstReply, text: "second" },
      { type: "assistant", uuid: randomUUID(), parentUuid: secondUser, text: "second reply" },
    ]);
    let currentSessionId = sessionId;

    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: firstReply,
      setSessionId: (nextSessionId) => {
        currentSessionId = nextSessionId;
      },
    });

    expect(currentSessionId).not.toBe(sessionId);
    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "first reply",
    ]);
  });

  test("skips transcript lines that are not entries when forking", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-config-dir-"));
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "custom-claude-dir", "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const firstReply = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      "null",
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      "[1, 2]",
      '"text"',
      "{}",
      { type: "assistant", uuid: firstReply, parentUuid: firstUser, text: "first reply" },
      { type: "user", uuid: randomUUID(), parentUuid: firstReply, text: "second" },
    ]);
    let currentSessionId = sessionId;

    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: firstReply,
      setSessionId: (nextSessionId) => {
        currentSessionId = nextSessionId;
      },
    });

    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "first reply",
    ]);
  });

  test("forks just before a message steered into a running turn", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-steer-"));
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const toolUse = randomUUID();
    const toolResult = randomUUID();
    const steeredMessage = randomUUID();
    const queuedCommand = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      { type: "assistant", uuid: toolUse, parentUuid: firstUser, text: "running a tool" },
      { type: "user", uuid: toolResult, parentUuid: toolUse, text: "tool output" },
      // What Claude Code writes when it reads a steered message between two tool calls.
      JSON.stringify({
        type: "attachment",
        uuid: queuedCommand,
        parentUuid: toolResult,
        sessionId,
        attachment: {
          type: "queued_command",
          prompt: [{ type: "text", text: "steered" }],
          source_uuid: steeredMessage,
        },
      }),
      { type: "assistant", uuid: randomUUID(), parentUuid: queuedCommand, text: "reply to steer" },
    ]);

    const parent = await findSteeredMessageParent(transcriptPath, steeredMessage);
    expect(parent).toBe(toolResult);
    expect(await findSteeredMessageParent(transcriptPath, randomUUID())).toBeNull();

    let currentSessionId = sessionId;
    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: parent!,
      setSessionId: (nextSessionId) => {
        currentSessionId = nextSessionId;
      },
    });
    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "running a tool",
      "tool output",
    ]);
  });
});

test.runIf(process.platform === "linux")(
  "releases the transcript descriptor after an early steer match",
  async () => {
    const artifacts = path.resolve(".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const root = mkdtempSync(path.join(artifacts, "claude-rewind-descriptor-"));
    const transcriptPath = path.join(root, "session.jsonl");
    const matchingEntry = {
      type: "attachment",
      parentUuid: "before-steer",
      attachment: { type: "queued_command", source_uuid: "steered-message" },
    };
    const unreadEntry = JSON.stringify({ type: "assistant", message: "x".repeat(1024) });
    writeFileSync(
      transcriptPath,
      JSON.stringify(matchingEntry) + "\n" + (unreadEntry + "\n").repeat(1200),
    );
    const openDescriptors = () =>
      readdirSync("/proc/self/fd").filter((descriptor) => {
        try {
          return readlinkSync(path.join("/proc/self/fd", descriptor)) === transcriptPath;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      }).length;
    try {
      expect(openDescriptors()).toBe(0);
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(findSteeredMessageParent(transcriptPath, "steered-message")).resolves.toBe(
          "before-steer",
        );
      }
      await expect.poll(openDescriptors, { timeout: 1000 }).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
