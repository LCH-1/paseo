import { constants, type Stats } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rmdir,
  unlink,
  utimes,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { resolvePaseoHome } from "../../../paseo-home.js";

export interface ClaudeRewindProfile {
  accountId: string;
  paseoHome: string;
  userHome: string;
}

// Read only the account id from the provider launch. Registry and home locations
// come from the daemon, never from a client-supplied environment or transcript.
export function claudeRewindProfile(env: NodeJS.ProcessEnv): ClaudeRewindProfile | undefined {
  return env.ASTER_ACCOUNT_ID
    ? {
        accountId: env.ASTER_ACCOUNT_ID,
        paseoHome: resolvePaseoHome(),
        userHome: homedir(),
      }
    : undefined;
}

export async function inspect(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function owned(info: Stats) {
  return process.getuid === undefined || info.uid === process.getuid();
}

function same(a: string, b: string) {
  return path.relative(a, b) === "";
}

const registrySchema = z.object({
  accounts: z.array(
    z.object({
      id: z.string(),
      base: z.string(),
      signedIn: z.boolean(),
      home: z.string().nullish(),
    }),
  ),
});

async function registeredAccounts(paseoHome: string) {
  const registry = path.join(paseoHome, "paseo-accounts", "accounts.json");
  const info = await inspect(registry);
  if (!info?.isFile() || !owned(info) || info.nlink !== 1) return [];
  const { accounts } = registrySchema.parse(JSON.parse(await readFile(registry, "utf8")));
  return accounts.filter((account) => account.base === "claude" && account.signedIn);
}

async function ownsTranscript(home: string, expected: string) {
  const dir = await inspect(home);
  if (!dir?.isDirectory() || !owned(dir) || !same(await realpath(home), home)) return false;
  const candidate = path.join(
    home,
    "projects",
    path.basename(path.dirname(expected)),
    path.basename(expected),
  );
  return (await inspect(candidate))?.isFile() && same(await realpath(candidate), expected);
}

async function managedHomes(profile: ClaudeRewindProfile, active: string, transcriptPath: string) {
  const { accountId, paseoHome, userHome } = profile;
  const main = path.join(userHome, ".claude");
  const roots = [
    path.join(paseoHome, "settings-sync", "provider-profiles"),
    path.join(paseoHome, "paseo-accounts", "homes"),
  ];
  const project = path.basename(path.dirname(transcriptPath));
  const file = path.basename(transcriptPath);
  const projects = path.join(main, "projects");
  if (!(await inspect(projects))) return [];
  const shared = await realpath(projects);
  const expected = path.join(shared, project, file);
  const transcript = await inspect(transcriptPath);
  if (
    !transcript?.isFile() ||
    !owned(transcript) ||
    !same(await realpath(transcriptPath), expected)
  )
    return [];
  const others = new Set<string>();
  let matched = false;
  for (const entry of await registeredAccounts(paseoHome)) {
    const home = entry.home ?? main;
    if (!path.isAbsolute(home)) continue;
    if (!same(home, main) && !roots.some((root) => same(path.dirname(home), root))) continue;
    if (!(await ownsTranscript(home, expected))) continue;
    if (entry.id === accountId) {
      if (matched || !same(home, active)) return [];
      matched = true;
    } else if (!same(home, active)) others.add(home);
  }
  return matched ? [...others] : [];
}

export interface CheckpointFile {
  name: string;
  version: unknown;
  backupTime: unknown;
}

export interface VerifiedBackup {
  name: string;
  file: string;
  stats: Stats;
}

// Select one complete source. A name found in two stores, even when one copy
// looks stale, is ambiguous. Never fill gaps by mixing accounts.
export async function checkpointSources(input: {
  profile?: ClaudeRewindProfile;
  transcriptPath: string;
  sessionId: string;
  excludeTemporaryCopies?: boolean;
}) {
  const { profile, transcriptPath, sessionId } = input;
  const active = path.dirname(path.dirname(path.dirname(transcriptPath)));
  const homes = input.excludeTemporaryCopies ? [] : [active];
  if (profile && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(sessionId)) {
    homes.push(...(await managedHomes(profile, active, transcriptPath)));
  }
  const locations: string[] = [];
  for (const home of homes) {
    const history = path.join(home, "file-history");
    const parent = await inspect(history);
    if (!parent) continue;
    if (!parent.isDirectory() || !owned(parent)) return async () => undefined;
    const folder = path.join(history, sessionId);
    const dir = await inspect(folder);
    if (!dir) continue;
    if (!dir.isDirectory() || !owned(dir)) return async () => undefined;
    locations.push(folder);
  }

  const cache = new Map<string, VerifiedBackup | null>();
  async function resolve(ref: CheckpointFile) {
    const { name } = ref;
    let match = cache.get(name);
    if (match === undefined) {
      match = null;
      for (const location of locations) {
        const file = path.join(location, name);
        const stats = await inspect(file);
        if (!stats) continue;
        if (match || !stats.isFile() || !owned(stats) || stats.nlink !== 1) {
          cache.set(name, null);
          return null;
        }
        await access(file, constants.R_OK);
        match = { name, file, stats };
      }
      cache.set(name, match);
    }
    if (match && !same(path.dirname(match.file), path.join(active, "file-history", sessionId))) {
      const time = typeof ref.backupTime === "string" ? Date.parse(ref.backupTime) : NaN;
      if (
        !Number.isSafeInteger(ref.version) ||
        !name.endsWith("@v" + ref.version) ||
        !Number.isFinite(time) ||
        // A backup and its snapshot are separate writes, and file time precision varies.
        Math.abs(match.stats.mtimeMs - time) > 3000
      )
        return null;
    }
    return match;
  }
  return async (refs: CheckpointFile[]) => {
    const files = new Map<string, VerifiedBackup>();
    let from: string | undefined;
    for (const ref of refs) {
      const backup = await resolve(ref);
      if (!backup) return;
      const folder = path.dirname(backup.file);
      if (from && !same(from, folder)) return;
      files.set(ref.name, backup);
      from = folder;
    }
    return {
      files: [...files.values()],
      shared: !!from && !same(from, path.join(active, "file-history", sessionId)),
    };
  };
}

export function sameFile(a: Stats, b: Stats | undefined): b is Stats {
  return (
    !!b &&
    b.isFile() &&
    b.nlink === 1 &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

export async function copyBackup(source: VerifiedBackup, destination: string) {
  const { file, stats } = source;
  if (!sameFile(stats, await inspect(file))) throw new Error("Claude file backup changed");
  await copyFile(file, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  try {
    if (!sameFile(stats, await inspect(file))) throw new Error("Claude file backup changed");
    // Preserve the checkpoint time for another rewind after a subsequent profile change.
    await utimes(destination, stats.atime, stats.mtime);
    const copied = await lstat(destination);
    if (!copied.isFile() || copied.nlink !== 1 || copied.size !== stats.size)
      throw new Error("Claude file backup copy incomplete");
    return copied;
  } catch (error) {
    await unlink(destination);
    throw error;
  }
}

// Claude reads file-history from the *running* query's profile, including during
// dryRun. Lend only these files for that call and never switch the user's login.
export async function withTemporaryBackups(
  folder: string,
  files: VerifiedBackup[],
  preview: (() => Promise<void>) | undefined,
  apply: () => Promise<void>,
) {
  const created: string[] = [];
  const copies = new Map<string, Stats>();
  try {
    for (const dir of [path.dirname(folder), folder]) {
      const info = await inspect(dir);
      if (!info) {
        await mkdir(dir, { mode: 0o700 });
        created.unshift(dir);
      } else if (!info.isDirectory() || !owned(info)) {
        throw new Error("Invalid Claude file history directory");
      }
    }
    for (const source of files) {
      const destination = path.join(folder, source.name);
      copies.set(destination, await copyBackup(source, destination));
    }
    await preview?.();
    for (const [file, copy] of copies) {
      if (!sameFile(copy, await inspect(file)))
        throw new Error("Temporary Claude file backup changed");
    }
    await apply();
  } finally {
    // Never discard a successful conversation fork just because a temporary
    // copy was modified or the provider retained the new history directory.
    for (const [file, copy] of copies) {
      try {
        if (sameFile(copy, await inspect(file))) await unlink(file);
      } catch {
        process.emitWarning("Could not remove a temporary Claude checkpoint copy");
      }
    }
    for (const dir of created) {
      try {
        await rmdir(dir);
      } catch (error) {
        if (
          !["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          process.emitWarning("Could not remove a temporary Claude checkpoint folder");
      }
    }
  }
}
