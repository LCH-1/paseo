import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { prepareClaudeFileRewind, realClaudeRewindSdk } from "./rewind.js";

let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  root = mkdtempSync(path.join(tmpdir(), "paseo-shared-"));
  const sessionId = randomUUID(),
    messageId = randomUUID(),
    replyId = randomUUID();
  const profile = { paseoHome: path.join(root, ".paseo"), userHome: root, accountId: "active" };
  const accountRoot = path.join(profile.paseoHome, "paseo-accounts");
  const file = path.join(accountRoot, "accounts.json");
  const projects = path.join(root, ".claude", "projects");
  const project = path.join(projects, "repo");
  const transcriptPath = path.join(project, sessionId + ".jsonl");
  const active = path.join(root, ".claude", "file-history", sessionId);
  const backup = "0123456789abcdef@v1";
  const accounts = [
    { base: "claude", id: profile.accountId, home: path.join(root, ".claude"), signedIn: true },
  ];
  mkdirSync(project, { recursive: true });
  mkdirSync(accountRoot, { recursive: true });
  const register = (id: string, shared = true, signedIn = true) => {
    const home = path.join(profile.paseoHome, "settings-sync", "provider-profiles", id);
    const original = path.join(home, "file-history", sessionId);
    mkdirSync(original, { recursive: true });
    if (shared)
      symlinkSync(
        projects,
        path.join(home, "projects"),
        process.platform === "win32" ? "junction" : "dir",
      );
    else mkdirSync(path.join(home, "projects", "repo"), { recursive: true });
    accounts.push({ base: "claude", id, home, signedIn });
    writeFileSync(file, JSON.stringify({ accounts }));
    return original;
  };
  const snapshot = {
    type: "file-history-snapshot",
    messageId,
    isSnapshotUpdate: false,
    snapshot: {
      messageId,
      timestamp: new Date().toISOString(),
      trackedFileBackups: {
        [path.join(root, "before")]: {
          backupFileName: backup,
          version: 1,
          backupTime: new Date().toISOString(),
          realParentDir: root,
        },
        [path.join(root, "new")]: {
          backupFileName: null,
          version: 1,
          backupTime: new Date().toISOString(),
          realParentDir: root,
        },
      },
    },
  };
  const write = (update = false) =>
    writeFileSync(
      transcriptPath,
      [
        {
          type: "user",
          uuid: messageId,
          parentUuid: null,
          sessionId,
          cwd: root,
          message: { role: "user", content: "first" },
        },
        snapshot,
        {
          type: "assistant",
          uuid: replyId,
          parentUuid: messageId,
          sessionId,
          cwd: root,
          message: { role: "assistant", content: "reply" },
        },
        ...(update
          ? [
              {
                ...snapshot,
                isSnapshotUpdate: true,
                snapshot: {
                  ...snapshot.snapshot,
                  trackedFileBackups: {
                    ...snapshot.snapshot.trackedFileBackups,
                    absent: {
                      backupFileName: "1111222233334444@v1",
                      version: 1,
                      backupTime: new Date().toISOString(),
                    },
                  },
                },
              },
            ]
          : []),
      ]
        .map((row) => JSON.stringify({ ...row, timestamp: new Date().toISOString() }))
        .join("\n") + "\n",
    );
  write();
  const source = { sdk: realClaudeRewindSdk, sessionId, transcriptPath, profile };
  const apply = async (run: (dry: boolean) => boolean | Promise<boolean>, context = source) => {
    const query = {
      rewindFiles: async (_: string, { dryRun }: { dryRun: boolean }) => ({
        canRewind: await run(dryRun),
      }),
    } as unknown as Query;
    const restore = await prepareClaudeFileRewind(query, messageId, context);
    await restore();
  };
  return {
    active,
    apply,
    source,
    backup,
    register,
    write,
    file,
    snapshot,
    messageId,
    replyId,
    transcriptPath,
  };
}

test.each(["ok", "preview failed", "restore failed"] as const)(
  "borrows only the selected files during a shared Claude rewind (%s)",
  async (outcome) => {
    const t = fixture();
    const other = t.register("secondary");
    const original = path.join(other, t.backup);
    writeFileSync(original, "before");
    writeFileSync(path.join(other, "aaaabbbbccccdddd@v3"), "unrelated");
    const before = readFileSync(t.file);
    const calls: boolean[] = [];
    const attempt = t.apply((dry) => {
      calls.push(dry);
      expect(readdirSync(t.active)).toEqual([t.backup]);
      expect(readFileSync(path.join(t.active, t.backup), "utf8")).toBe("before");
      return outcome === "ok" || (dry && outcome === "restore failed");
    });
    if (outcome === "ok") await attempt;
    else await expect(attempt).rejects.toThrow("No file checkpoint found");
    expect(calls).toEqual(outcome === "preview failed" ? [true] : [true, false]);
    expect(existsSync(t.active)).toBe(false);
    expect(readFileSync(t.file)).toEqual(before);
    expect(readFileSync(original, "utf8")).toBe("before");
  },
);

test.each([
  "ambiguous",
  "foreign",
  "signed out",
  "expired",
  "wrong version",
  "wrong account",
  "not managed",
  "split",
  "newer update",
  "hardlink",
  "redirected directory",
  "replaced active",
] as const)("does not use an unverified profile backup (%s)", async (reason) => {
  const t = fixture();
  const dir = t.register("secondary", reason !== "foreign", reason !== "signed out");
  const external = path.join(dir, t.backup);
  writeFileSync(external, "other");
  if (reason === "ambiguous") writeFileSync(path.join(t.register("third"), t.backup), "other");
  if (reason === "foreign") {
    const copy = path.join(dir, "..", "..", "projects", "repo", path.basename(t.transcriptPath));
    writeFileSync(copy, readFileSync(t.transcriptPath));
  }
  if (reason === "expired") utimesSync(external, 0, 0);
  if (reason === "wrong version") {
    t.snapshot.snapshot.trackedFileBackups[path.join(root, "before")]!.version = 2;
    t.write();
  }
  if (reason === "wrong account") t.source.profile.accountId = "unregistered";
  if (reason === "not managed") writeFileSync(t.file, JSON.stringify({ accounts: [] }));
  if (reason === "split" || reason === "newer update") t.write(true);
  if (reason === "hardlink") linkSync(external, path.join(dir, "alias"));
  if (reason === "redirected directory") {
    mkdirSync(path.dirname(t.active), { recursive: true });
    symlinkSync(dir, t.active, process.platform === "win32" ? "junction" : "dir");
  }
  if (reason === "split" || reason === "replaced active") {
    mkdirSync(t.active, { recursive: true });
    writeFileSync(
      path.join(t.active, reason === "split" ? "1111222233334444@v1" : t.backup),
      "never replace",
    );
  }
  const active = existsSync(t.active) ? readdirSync(t.active) : [];
  const calls: boolean[] = [];
  await expect(
    t.apply((dry) => {
      calls.push(dry);
      return true;
    }),
  ).rejects.toThrow();
  expect(calls).not.toContain(false);
  expect(readFileSync(external, "utf8")).toBe("other");
  expect(existsSync(t.active) ? readdirSync(t.active) : []).toEqual(active);
  if (reason === "replaced active")
    expect(readFileSync(path.join(t.active, t.backup), "utf8")).toBe("never replace");
});

test("waits for Claude resume metadata before capturing the checkpoint and fork", async () => {
  const t = fixture();
  writeFileSync(path.join(t.register("secondary"), t.backup), "saved");
  const events: string[] = [];
  const query = {
    async initializationResult() {
      events.push("initialized");
      const row = { type: "atis-latch", atis: "", sessionId: t.source.sessionId };
      writeFileSync(t.transcriptPath, JSON.stringify(row) + "\n", { flag: "a" });
    },
    async rewindFiles(_: string, { dryRun }: { dryRun: boolean }) {
      events.push(dryRun ? "preview" : "apply");
      return { canRewind: true };
    },
  } as unknown as Query;
  const restore = await prepareClaudeFileRewind(query, t.messageId, t.source);
  expect(events).toEqual(["initialized"]);
  await restore();
  expect(events).toEqual(["initialized", "preview", "apply"]);
  expect(existsSync(t.active)).toBe(false);
});

test("a private profile can use its own backup without a default Claude projects directory", async () => {
  const t = fixture();
  const folder = t.register("private", false);
  const transcriptPath = path.join(
    folder,
    "..",
    "..",
    "projects",
    "repo",
    path.basename(t.transcriptPath),
  );
  writeFileSync(transcriptPath, readFileSync(t.transcriptPath));
  rmSync(path.dirname(path.dirname(t.transcriptPath)), { recursive: true });
  writeFileSync(path.join(folder, t.backup), "private");
  const runs: boolean[] = [];
  await t.apply(
    (dry) => {
      runs.push(dry);
      return true;
    },
    { ...t.source, transcriptPath, profile: { ...t.source.profile, accountId: "private" } },
  );
  expect(runs).toEqual([true, false]);
});

test.each([
  "transcript",
  "staged",
  "original",
  "no matching prompt",
  "new duplicate",
  "unregistered after preview",
])("aborts before applying when a shared checkpoint changes (%s)", async (kind) => {
  const t = fixture();
  const dir = t.register("secondary");
  const external = path.join(dir, t.backup);
  writeFileSync(external, "saved");
  if (kind === "no matching prompt") {
    const text = readFileSync(t.transcriptPath, "utf8");
    writeFileSync(t.transcriptPath, text.replace(t.source.sessionId, randomUUID()));
  }
  const runs: boolean[] = [];
  await expect(
    t.apply((dry) => {
      runs.push(dry);
      if (dry) {
        if (kind === "transcript") writeFileSync(t.transcriptPath, "\n", { flag: "a" });
        if (kind === "staged") writeFileSync(path.join(t.active, t.backup), "replaced");
        if (kind === "original") writeFileSync(external, "changed");
        if (kind === "new duplicate")
          writeFileSync(path.join(t.register("third"), t.backup), "late");
        if (kind === "unregistered after preview")
          writeFileSync(t.file, JSON.stringify({ accounts: [] }));
      }
      return true;
    }),
  ).rejects.toThrow();
  expect(runs).not.toContain(false);
  if (kind === "staged")
    expect(readFileSync(path.join(t.active, t.backup), "utf8")).toBe("replaced");
  else expect(existsSync(t.active)).toBe(false);
});

test("only retained, verifiable checkpoints follow a shared transcript into its new session", async () => {
  const t = fixture();
  const dir = t.register("secondary");
  writeFileSync(path.join(dir, t.backup), "retained");
  const fork = await realClaudeRewindSdk.forkSession(t.source.sessionId, {
    transcriptPath: t.transcriptPath,
    upToMessageId: t.replyId,
    profile: t.source.profile,
  });
  const copied = path.join(path.dirname(t.active), fork.sessionId, t.backup);
  expect(readFileSync(copied, "utf8")).toBe("retained");
  const output = path.join(path.dirname(t.transcriptPath), fork.sessionId + ".jsonl");
  const checkpoint = readFileSync(output, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((row) => row.type === "file-history-snapshot");
  expect(checkpoint.messageId).not.toBe(t.messageId);
  expect(checkpoint.snapshot.messageId).toBe(checkpoint.messageId);
  await realClaudeRewindSdk.verifyFileCheckpoint!({
    sessionId: fork.sessionId,
    transcriptPath: output,
    messageId: checkpoint.messageId,
    profile: t.source.profile,
  });
  await fork.discard!();
  expect(existsSync(copied)).toBe(false);
  expect(existsSync(t.active)).toBe(false);
  expect(readFileSync(path.join(dir, t.backup), "utf8")).toBe("retained");
});
