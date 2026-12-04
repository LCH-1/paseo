import { discoverOmp, piAuthPath, readHarness, type StoreLookup } from "./stores.js";
import { claudeProviders, configuredClaudeProviders } from "./claude-provider-config.js";
import {
  readWindowsCredentials,
  readWindowsCredentialsMany,
  type ReadSnapshots,
} from "./windows-credentials.js";
import type { UsageInput } from "../shared/input.js";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  type UsageAccount,
  type UsageScope,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
  type UsageDetail,
} from "@getpaseo/plugin/server/usage";

const ApiNumberSchema = z.coerce.number().finite();

const execFileAsync = promisify(execFile);
const CLAUDE_KEYCHAIN_TIMEOUT_MS = 2_000;
const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";

const ClaudeCredentialsSchema = z.object({
  claudeAiOauth: z
    .object({
      accessToken: z.string().optional(),
      expiresAt: z.number().optional(),
      refreshToken: z.string().optional(),
      subscriptionType: z.string().optional(),
      rateLimitTier: z.string().optional(),
    })
    .optional(),
});

const ClaudeUsageWindowSchema = z.object({
  utilization: ApiNumberSchema,
  resets_at: z.string().nullish(),
});

// Model- and surface-scoped weekly limits live in a `limits[]` array rather than a
// top-level `seven_day_<model>` key. Entries are validated one at a time (see
// scopedLimitsFromResponse) so a single malformed or newly-shaped entry cannot take down
// the windows that already parsed from the top-level keys.
const ClaudeScopeLabelSchema = z
  .object({ id: z.string().nullish(), display_name: z.string().nullish() })
  .nullish();

const ClaudeLimitSchema = z.object({
  kind: z.string(),
  percent: ApiNumberSchema.nullish(),
  resets_at: z.string().nullish(),
  scope: z.object({ model: ClaudeScopeLabelSchema, surface: ClaudeScopeLabelSchema }).nullish(),
});

const ClaudeUsageResponseSchema = z.object({
  five_hour: ClaudeUsageWindowSchema.nullish(),
  seven_day: ClaudeUsageWindowSchema.nullish(),
  seven_day_opus: ClaudeUsageWindowSchema.nullish(),
  seven_day_omelette: ClaudeUsageWindowSchema.nullish(),
  // Deliberately permissive: an additive section must never regress the top-level
  // windows, so shape validation happens per entry rather than here.
  limits: z.array(z.unknown()).nullish(),
  extra_usage: z
    .object({
      is_enabled: z.boolean().optional(),
    })
    .nullish(),
});

type ClaudeCredentials = z.infer<typeof ClaudeCredentialsSchema>;
type ClaudeUsageResponse = z.infer<typeof ClaudeUsageResponseSchema>;
type ClaudeLimit = z.infer<typeof ClaudeLimitSchema>;

const SCOPED_WEEKLY_KIND = "weekly_scoped";

interface ClaudeCredentialRecord {
  expires?: number;
  oauth: { accessToken: string } & NonNullable<ClaudeCredentials["claudeAiOauth"]>;
}

function buildClaudePlan(
  subscriptionType: string | undefined,
  rateLimitTier: string | undefined,
): string | null {
  if (!subscriptionType) return null;
  const label = subscriptionType.charAt(0).toUpperCase() + subscriptionType.slice(1);
  const tier = rateLimitTier?.split("_").pop();
  return tier ? `${label} ${tier}` : label;
}

/**
 * A weekly limit scoped to one model or one surface, normalized away from whichever
 * shape of the response described it.
 *
 * The API describes the same limit two ways during the migration: a legacy top-level
 * `seven_day_<model>` key, and an entry in `limits[]`. Everything downstream works on
 * this one representation so the two shapes are reconciled exactly once, in
 * `reconcileScopedLimits`, rather than at each place a window is built.
 */
interface ScopedLimit {
  dimension: "model" | "surface";
  /** The API's own identifier. Null on every response observed so far. */
  id: string | null;
  /** Display name, or the id when the API sends no display name. */
  name: string;
  usedPct: number | null;
  resetsAt: string | null;
}

// Windows that describe no particular model or surface.
const UNSCOPED_WINDOWS: ReadonlyArray<{
  field: "five_hour" | "seven_day";
  id: string;
  label: string;
  shortLabel: string;
  summary: boolean;
}> = [
  { field: "five_hour", id: "five_hour", label: "Session", shortLabel: "5h", summary: true },
  { field: "seven_day", id: "weekly", label: "Weekly", shortLabel: "wk", summary: true },
];

// Scoped windows from before `limits[]` existed. Declaring the dimension here is what
// stops a *surface* named "Omelette" from being mistaken for the legacy Omelette *model*
// window: these keys are model-scoped by definition.
const LEGACY_SCOPED_WINDOWS: ReadonlyArray<{
  field: "seven_day_opus" | "seven_day_omelette";
  name: string;
}> = [
  { field: "seven_day_opus", name: "Opus" },
  { field: "seven_day_omelette", name: "Omelette" },
];

/** Fold a name down to the characters an id is allowed to carry. */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Whether two descriptions denote the same limit. This is the single definition of
 * identity for scoped limits; nothing else may compare them, and in particular nothing
 * may compare display labels, which are presentation rather than identity.
 *
 * - Different dimensions are never the same limit, so a surface and a model sharing a
 *   name stay apart.
 * - When both sides carry the API's own id, that id decides, so `fable-pro` and
 *   `fable_pro` stay apart.
 * - Otherwise fall back to the normalized name, which is the only link available between
 *   a legacy key (never has an id) and its `limits[]` counterpart.
 */
function isSameLimit(a: ScopedLimit, b: ScopedLimit): boolean {
  if (a.dimension !== b.dimension) return false;
  if (a.id && b.id) return a.id === b.id;
  return normalizeName(a.name) === normalizeName(b.name);
}

/**
 * Merge the legacy and `limits[]` descriptions into one limit per identity.
 *
 * A `limits[]` entry wins on identity because that is the representation the API is
 * migrating towards, so a limit keeps the same window id whichever shape carried it.
 * Its values are nullable though, so each field falls back to the legacy twin instead of
 * discarding a number the response did contain.
 */
function reconcileScopedLimits(
  legacy: ScopedLimit[],
  fromLimitsArray: ScopedLimit[],
): ScopedLimit[] {
  const reconciled = [...legacy];
  for (const limit of fromLimitsArray) {
    const index = reconciled.findIndex((candidate) => isSameLimit(candidate, limit));
    if (index === -1) {
      reconciled.push(limit);
      continue;
    }
    const twin = reconciled[index];
    reconciled[index] = {
      ...limit,
      usedPct: limit.usedPct ?? twin?.usedPct ?? null,
      resetsAt: limit.resetsAt ?? twin?.resetsAt ?? null,
    };
  }
  return reconciled;
}

function scopedLimitFromLegacy(
  spec: (typeof LEGACY_SCOPED_WINDOWS)[number],
  window: z.infer<typeof ClaudeUsageWindowSchema>,
): ScopedLimit {
  return {
    dimension: "model",
    id: null,
    name: spec.name,
    usedPct: window.utilization,
    resetsAt: window.resets_at ?? null,
  };
}

/** The scope of a `limits[]` entry, or null when it names nothing renderable. */
function scopedLimitFromEntry(limit: ClaudeLimit): ScopedLimit | null {
  for (const dimension of ["model", "surface"] as const) {
    const entry = limit.scope?.[dimension];
    const id = entry?.id?.trim() || null;
    const name = entry?.display_name?.trim() || id;
    if (name) {
      return {
        dimension,
        id,
        name,
        usedPct: limit.percent ?? null,
        resetsAt: limit.resets_at ?? null,
      };
    }
  }
  return null;
}

// The client uses window ids as React keys, so they must be stable across refreshes and
// unique within a response. An API-supplied id is already an identifier and is used
// verbatim (ids elsewhere carry punctuation too, e.g. MiniMax's `interval_MiniMax-M2.7`);
// only a name fallback is normalized. Normalizing an id would collapse `fable-pro` and
// `fable_pro` into one window.
function scopedWindowId(limit: ScopedLimit): string {
  return `weekly_${limit.dimension}_${limit.id ?? normalizeName(limit.name)}`;
}

// Backstop for the one residual case identity cannot rule out: an entry whose verbatim id
// equals another entry's normalized name. Suffix rather than drop, because a missing bar
// is the bug this change exists to fix.
function uniqueWindowId(candidate: string, taken: Set<string>): string {
  if (!taken.has(candidate)) return candidate;
  for (let suffix = 2; ; suffix += 1) {
    const next = `${candidate}_${suffix}`;
    if (!taken.has(next)) return next;
  }
}

function legacyScopedLimits(resp: ClaudeUsageResponse): ScopedLimit[] {
  const limits: ScopedLimit[] = [];
  for (const spec of LEGACY_SCOPED_WINDOWS) {
    const window = resp[spec.field];
    if (window) limits.push(scopedLimitFromLegacy(spec, window));
  }
  return limits;
}

function unscopedWindows(resp: ClaudeUsageResponse): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const spec of UNSCOPED_WINDOWS) {
    const window = resp[spec.field];
    if (!window) continue;
    windows.push(
      windowFromUsedPct({
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        summary: spec.summary,
        utilizationPct: window.utilization,
        durationSeconds: spec.field === "five_hour" ? 5 * 3600 : 7 * 86400,
        resetsAt: window.resets_at ?? null,
        tone: toneFromUsedPct(window.utilization),
      }),
    );
  }
  return windows;
}

function scopedWindows(limits: ScopedLimit[]): UsageWindow[] {
  const taken = new Set<string>();
  return limits.map((limit) => {
    const id = uniqueWindowId(scopedWindowId(limit), taken);
    taken.add(id);
    // Emitted even at 0% and inactive: a zero bar answers "how much of this model have I
    // used", and the bar must not come and go between refreshes.
    return windowFromUsedPct({
      id,
      label: `Weekly \u00b7 ${limit.name}`,
      shortLabel: `wk ${limit.name}`,
      utilizationPct: limit.usedPct,
      durationSeconds: 7 * 86400,
      resetsAt: limit.resetsAt,
      tone: toneFromUsedPct(limit.usedPct),
    });
  });
}

type ClaudeKeychainCommandRunner = (args: string[]) => Promise<string | null>;

// Keep this in sync with Claude Code's Keychain account derivation.
const CLAUDE_KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT = "claude-code-user";

export function claudeKeychainAccount(
  user: string = process.env["USER"] || userInfo().username,
): string {
  return CLAUDE_KEYCHAIN_ACCOUNT_PATTERN.test(user) ? user : CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT;
}

async function runSecurityCommand(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("security", args, {
      timeout: CLAUDE_KEYCHAIN_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Read Claude Code's account-specific Keychain item, then try the legacy lookup. */
export async function readClaudeKeychainCredentials(
  run: ClaudeKeychainCommandRunner = runSecurityCommand,
  account: string = claudeKeychainAccount(),
  service: string = CLAUDE_KEYCHAIN_SERVICE,
): Promise<unknown | null> {
  const lookups = [
    ["find-generic-password", "-a", account, "-w", "-s", service],
    ["find-generic-password", "-w", "-s", service],
  ];

  for (const args of lookups) {
    const raw = await run(args);
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const creds = ClaudeCredentialsSchema.safeParse(parsed);
    if (creds.success && creds.data.claudeAiOauth?.accessToken) return parsed;
  }
  return null;
}

export interface ClaudeCredentialLookup extends StoreLookup {
  readWindowsCredentials?: (service: string) => Promise<unknown | null>;
  /** The Windows helper process; used when `readWindowsCredentials` is not given. */
  readWindowsSnapshots?: ReadSnapshots;
  /** Windows logins a host discovery read, for the usage fetches that follow it straight away. */
  recentWindowsReads?: RecentWindowsReads;
  readKeychainCredentials?: (service: string, account: string) => Promise<unknown | null>;
  claudeHome?: string;
}

/**
 * The Windows logins one host discovery read, kept for the usage fetches its renewal starts right
 * after it. Each is taken once and only within a few seconds, so a fetch in a later renewal, or a
 * targeted refresh, reads the store again.
 */
export class RecentWindowsReads {
  private readonly reads = new Map<string, { at: number; value: unknown }>();

  constructor(
    readonly windowMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  remember(service: string, value: unknown): void {
    for (const [key, read] of this.reads)
      if (this.now() - read.at > this.windowMs) this.reads.delete(key);
    this.reads.set(service, { at: this.now(), value });
  }

  take(service: string): { value: unknown } | undefined {
    const read = this.reads.get(service);
    this.reads.delete(service);
    return read && this.now() - read.at <= this.windowMs ? { value: read.value } : undefined;
  }
}

function windowsReader(lookup: ClaudeCredentialLookup): (service: string) => Promise<unknown> {
  return (
    lookup.readWindowsCredentials ??
    ((service) => readWindowsCredentials(service, lookup.readWindowsSnapshots))
  );
}

function claudeCredentialPath(lookup: ClaudeCredentialLookup): string {
  const home = lookup.home ?? homedir();
  const env = lookup.env ?? process.env;
  const claudeHome = lookup.claudeHome ?? env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  return join(claudeHome, ".credentials.json");
}

async function keychainCredentialRecord(
  lookup: ClaudeCredentialLookup,
  route = claudeKeychainRoute(lookup),
): Promise<ClaudeCredentialRecord | null> {
  if ((lookup.platform ?? process.platform) !== "darwin") return null;
  const parsed = ClaudeCredentialsSchema.safeParse(
    await (lookup.readKeychainCredentials
      ? lookup.readKeychainCredentials(route.service, route.account)
      : readClaudeKeychainCredentials(undefined, route.account, route.service)),
  );
  return parsed.success ? toCredentialRecord(parsed.data) : null;
}

interface SharedWindowsReads {
  lookup: ClaudeCredentialLookup;
  /** Starts the reads of every service not read yet, in one helper process. */
  prefetch(services: string[]): void;
  /** What each service read so far held, for the reads that succeeded. */
  held: Map<string, unknown>;
}

/**
 * Choosing a login's route and then resolving it read the same Windows credential, and each
 * helper process costs PowerShell and a compile. One query reads a service once, and the services
 * it knows it needs are read together; a failed read is not kept, so the query asks again.
 */
function sharingWindowsReads(lookup: ClaudeCredentialLookup): SharedWindowsReads {
  const reads = new Map<string, Promise<unknown | null>>();
  const held = new Map<string, unknown>();
  const prefetch = (services: string[]) => {
    const missing = [...new Set(services)].filter((service) => !reads.has(service));
    if (missing.length === 0) return;
    const injected = lookup.readWindowsCredentials;
    const requests = injected
      ? missing.map((service) => injected(service))
      : readWindowsCredentialsMany(missing, lookup.readWindowsSnapshots);
    missing.forEach((service, index) => {
      const request = requests[index]!;
      reads.set(service, request);
      request.then(
        (value) => held.set(service, value),
        () => {
          if (reads.get(service) === request) reads.delete(service);
        },
      );
    });
  };
  return {
    held,
    prefetch,
    lookup: {
      ...lookup,
      readWindowsCredentials: (service) => {
        prefetch([service]);
        return reads.get(service)!;
      },
    },
  };
}

/** The Windows credential service Claude Code keeps a login under for this environment. */
function windowsService(env: NodeJS.ProcessEnv): string {
  const directory = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
  return `${CLAUDE_KEYCHAIN_SERVICE}${directory ? `-${hashAccountKey(directory.normalize("NFC")).slice(0, 8)}` : ""}`;
}

function loginProvider(store: UsageInput["route"]["store"]): "claude" | "pi" | "omp" {
  return store === "keychain" || store === "windows-credman" ? "claude" : store;
}

export async function discover(
  scope: UsageScope,
  lookup: ClaudeCredentialLookup = {},
  fetchApi: typeof fetch = fetch,
): Promise<UsageAccount[]> {
  const shared = sharingWindowsReads(lookup);
  lookup = shared.lookup;
  if (scope.kind === "session")
    lookup = {
      ...lookup,
      env: scope.env,
      home: scope.env.HOME || scope.env.USERPROFILE || homedir(),
    };
  const routes =
    scope.kind === "global"
      ? await globalRoutes(lookup, shared.prefetch)
      : { inputs: await sessionRoutes(scope, lookup), unclaimed: null };
  // Each login is identified on its own, so one slow vendor answer does not hold up the others.
  const accounts = await Promise.all(
    routes.inputs.map(async (input): Promise<UsageAccount[]> => {
      const provider = loginProvider(input.route.store);
      const harness = { pi: "Pi", omp: "OMP", claude: "Claude" }[provider];
      // The fallback keeps a login that needs attention listed under its route. A login no
      // provider signs in through gets none: it is an account only once the vendor says whose it is.
      const fallback: UsageAccount[] =
        routeKey(input) === routes.unclaimed
          ? []
          : [{ key: hashAccountKey(routeKey(input)), provider, harness, input }];
      let credentials;
      try {
        credentials = await resolveClaudeCredentials(input, lookup);
      } catch {
        return fallback;
      }
      if (!credentials) return input.route.store === "windows-credman" ? fallback : [];
      if (credentials.expires !== undefined && credentials.expires <= (lookup.now ?? Date.now)())
        return fallback;
      try {
        const profile = await readProfile(
          credentials.oauth.accessToken,
          fetchApi,
          lookup.now ?? Date.now,
          IDENTITY_TTL_MS,
        );
        if ("status" in profile) return fallback;
        return [
          {
            key: profile.key,
            ...(profile.label ? { label: profile.label } : {}),
            provider,
            harness,
            input: { ...input, accountKey: profile.key },
          },
        ];
      } catch {
        // Keep the login visible; fetching usage reports the vendor failure.
        return fallback;
      }
    }),
  );
  // Only the host's discovery is followed by its fetches. An agent's may have read the store
  // before the host's did and answer after it, so keeping its reads could hand a host fetch an
  // older login than the one its account was named by.
  if (scope.kind === "global")
    for (const [service, value] of shared.held) lookup.recentWindowsReads?.remember(service, value);
  return accounts.flat();
}

function claudeKeychainRoute(lookup: ClaudeCredentialLookup) {
  const env = lookup.env ?? process.env;
  const configDir = env.CLAUDE_CONFIG_DIR;
  // macOS still uses Keychain with CLAUDE_CONFIG_DIR, with an entry keyed to that directory:
  // https://code.claude.com/docs/en/authentication#credential-management
  // Verified in @anthropic-ai/claude-code 2.1.59, package/cli.js: _c() appends the first
  // 8 SHA-256 hex characters of HA() (the NFC-normalized config directory).
  const suffix = configDir ? `-${hashAccountKey(configDir.normalize("NFC")).slice(0, 8)}` : "";
  return {
    store: "keychain" as const,
    service: `${CLAUDE_KEYCHAIN_SERVICE}${suffix}`,
    account: claudeKeychainAccount(env.USER),
  };
}

async function claudeRoute(lookup: ClaudeCredentialLookup): Promise<UsageInput> {
  if ((lookup.platform ?? process.platform) === "win32") {
    const env = lookup.env ?? process.env;
    const service = windowsService(env);
    const input = { route: { store: "windows-credman" as const, service } };
    try {
      if ((await windowsReader(lookup)(service)) !== null) return input;
    } catch {
      return input;
    }
    if (
      env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN === "1" &&
      !(await readCredentialFile(claudeCredentialPath(lookup)))
    )
      return input;
  }
  const route = claudeKeychainRoute(lookup);
  return (await keychainCredentialRecord(lookup, route))
    ? { route }
    : { route: { store: "claude", path: claudeCredentialPath(lookup) } };
}

interface GlobalRoutes {
  inputs: UsageInput[];
  /** Key of the daemon's own login when no provider signs in through it. */
  unclaimed: string | null;
}

function routeKey(input: UsageInput): string {
  return JSON.stringify(input.route);
}

async function globalRoutes(
  lookup: ClaudeCredentialLookup,
  prefetch: SharedWindowsReads["prefetch"],
): Promise<GlobalRoutes> {
  const { configured, builtinUnconfigured } = await claudeProviders(lookup);
  const env = lookup.env ?? process.env;
  if ((lookup.platform ?? process.platform) === "win32")
    prefetch([
      windowsService(env),
      ...configured.map((provider) => windowsService({ ...env, ...provider.env })),
    ]);
  const daemonLogin = await claudeRoute(lookup);
  const providerLogins = await Promise.all(
    configured.map(async (provider) => {
      const providerEnv = { ...env, ...provider.env };
      const login = await claudeRoute({
        ...lookup,
        env: providerEnv,
        claudeHome: provider.env.CLAUDE_CONFIG_DIR ?? lookup.claudeHome,
      });
      return { login, signsIn: usesClaudeLogin(providerEnv) };
    }),
  );
  const daemonKey = routeKey(daemonLogin);
  const claimed =
    (builtinUnconfigured && usesClaudeLogin(env)) ||
    providerLogins.some(({ login, signsIn }) => signsIn && routeKey(login) === daemonKey);
  const routes: UsageInput[] = [
    daemonLogin,
    ...providerLogins.map(({ login }) => login),
    { route: { store: "pi", path: piAuthPath(lookup) } },
    ...discoverOmp(lookup).map((route) => ({ route })),
  ];
  return {
    inputs: [...new Map(routes.map((input) => [routeKey(input), input])).values()],
    unclaimed: claimed ? null : daemonKey,
  };
}

async function sessionRoutes(
  scope: Extract<UsageScope, { kind: "session" }>,
  lookup: ClaudeCredentialLookup,
): Promise<UsageInput[]> {
  if (
    scope.provider === "claude" ||
    (await configuredClaudeProviders(lookup)).some((provider) => provider.id === scope.provider)
  ) {
    return usesClaudeLogin(scope.env) ? [await claudeRoute(lookup)] : [];
  }
  if (!scope.model?.startsWith("anthropic/")) return [];
  if (scope.provider === "pi") return [{ route: { store: "pi", path: piAuthPath(lookup) } }];
  if (scope.provider === "omp") return discoverOmp(lookup).map((route) => ({ route }));
  return [];
}

/** Bedrock, Vertex and third-party endpoints authenticate without a Claude login. */
function usesClaudeLogin(env: NodeJS.ProcessEnv): boolean {
  const foreign =
    env.ANTHROPIC_BASE_URL &&
    env.ANTHROPIC_BASE_URL.replace(/\/+$/, "") !== "https://api.anthropic.com";
  return !(enabled(env.CLAUDE_CODE_USE_BEDROCK) || enabled(env.CLAUDE_CODE_USE_VERTEX) || foreign);
}

function enabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

/** Re-read the selected login; the harness owns token refresh. */
export async function resolveClaudeCredentials(
  input: UsageInput,
  lookup: ClaudeCredentialLookup = {},
): Promise<ClaudeCredentialRecord | null> {
  const route = input.route;
  if (route.store === "windows-credman") return windowsCredentialRecord(route.service, lookup);
  if (route.store === "claude") return readCredentialFile(route.path);
  if (route.store === "keychain")
    return keychainCredentialRecord(lookup, {
      store: "keychain",
      service: route.service ?? CLAUDE_KEYCHAIN_SERVICE,
      account: route.account ?? claudeKeychainAccount(),
    });
  const oauth = await readHarness(route, lookup);
  return oauth ? { oauth: { accessToken: oauth.access }, expires: oauth.expires } : null;
}

async function windowsCredentialRecord(service: string, lookup: ClaudeCredentialLookup) {
  return windowsLogin(await windowsReader(lookup)(service));
}

function windowsLogin(stored: unknown): ClaudeCredentialRecord | null {
  const parsed = ClaudeCredentialsSchema.safeParse(stored);
  return parsed.success ? toCredentialRecord(parsed.data) : null;
}

/**
 * The login the discovery just before this fetch read, when it is one the fetch can use as is.
 * An empty, unreadable or expiring login is read again instead.
 */
function recentLogin(
  input: UsageInput,
  lookup: ClaudeCredentialLookup,
): ClaudeCredentialRecord | null {
  if (input.route.store !== "windows-credman" || !lookup.recentWindowsReads) return null;
  const recent = lookup.recentWindowsReads.take(input.route.service);
  const login = recent ? windowsLogin(recent.value) : null;
  const now = (lookup.now ?? Date.now)();
  if (!login || (login.expires !== undefined && login.expires <= now + 60_000)) return null;
  return login;
}

async function readCredentialFile(path: string): Promise<ClaudeCredentialRecord | null> {
  if (!existsSync(path)) return null;
  try {
    return toCredentialRecord(
      ClaudeCredentialsSchema.parse(JSON.parse(await fs.readFile(path, "utf8"))),
    );
  } catch {
    return null;
  }
}

function toCredentialRecord(credentials: ClaudeCredentials): ClaudeCredentialRecord | null {
  const oauth = credentials.claudeAiOauth;
  return oauth?.accessToken
    ? { oauth: { ...oauth, accessToken: oauth.accessToken }, expires: oauth.expiresAt }
    : null;
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  credentialLookup: ClaudeCredentialLookup = {},
): Promise<UsageReport> {
  const recent = recentLogin(input, credentialLookup);
  if (!recent)
    return usageFor(
      input,
      await resolveClaudeCredentials(input, credentialLookup),
      fetchApi,
      credentialLookup,
    );
  const report = await usageFor(input, recent, fetchApi, credentialLookup);
  if (report.status !== "unavailable" || report.problem.kind !== "rejected") return report;
  // A login replaced since discovery read it (a restore, or a refresh) is not reported rejected.
  const current = await resolveClaudeCredentials(input, credentialLookup);
  if (current?.oauth.accessToken === recent.oauth.accessToken) return report;
  return usageFor(input, current, fetchApi, credentialLookup);
}

async function usageFor(
  input: UsageInput,
  credentials: ClaudeCredentialRecord | null,
  fetchApi: typeof fetch,
  credentialLookup: ClaudeCredentialLookup,
): Promise<UsageReport> {
  /**
   * Scoped limits carried by `limits[]`.
   *
   * Entries are validated one at a time so a single malformed or newly-shaped entry
   * cannot fail the whole response and take the windows that already parsed with it.
   */
  function scopedLimitsFromResponse(limits: ClaudeUsageResponse["limits"]): ScopedLimit[] {
    if (!limits) return [];

    const parsed: ScopedLimit[] = [];
    for (const entry of limits) {
      const result = ClaudeLimitSchema.safeParse(entry);
      if (!result.success) {
        console.warn({ err: result.error }, "Skipping unparseable Claude usage limit entry");
        continue;
      }
      if (result.data.kind !== SCOPED_WEEKLY_KIND) continue;

      const limit = scopedLimitFromEntry(result.data);
      if (!limit) {
        console.warn("Skipping scoped Claude usage limit with no resolvable scope name");
        continue;
      }
      parsed.push(limit);
    }
    return parsed;
  }

  if (!credentials) return missingLogin(input);
  missingLogins.delete(JSON.stringify(input.route));
  const refreshedBy = loginProvider(input.route.store);
  if (
    credentials.expires !== undefined &&
    credentials.expires <= (credentialLookup.now ?? Date.now)()
  )
    return unavailable({
      kind: "expired",
      expiresAt: new Date(credentials.expires).toISOString(),
      refreshedBy,
    });
  const { oauth } = credentials;
  const now = credentialLookup.now ?? Date.now;
  const rejected = await verifyLoginAccount(oauth.accessToken, input.accountKey, fetchApi, now);
  if (rejected !== undefined)
    return unavailable({ kind: "rejected", status: rejected, refreshedBy });

  const plan = buildClaudePlan(oauth.subscriptionType, oauth.rateLimitTier);
  const resp = await callClaudeApi(oauth.accessToken, fetchApi, now);

  if (typeof resp === "number") return unavailable({ kind: "rejected", status: resp, refreshedBy });
  if ("status" in resp) return resp;

  const scoped = reconcileScopedLimits(
    legacyScopedLimits(resp),
    scopedLimitsFromResponse(resp.limits),
  );
  const windows = [...unscopedWindows(resp), ...scopedWindows(scoped)];

  if (windows.length === 0) {
    // The response parsed but described nothing. That silence is how the previous
    // shape change went unnoticed, so make it greppable. `warn` and not `debug`
    // because file logging defaults to `info`.
    console.warn("Claude usage response parsed but produced no windows");
  }

  const details: UsageDetail[] = [];
  const extraUsageEnabled = resp.extra_usage?.is_enabled;
  if (extraUsageEnabled !== undefined) {
    details.push({
      id: "extra_usage",
      label: "Extra usage",
      value: extraUsageEnabled ? "Enabled" : "Disabled",
    });
  }

  return {
    status: "available",
    planLabel: plan ?? undefined,
    windows,
    balances: [],
    details,
  };
}

type ClaudeUsageResult = ClaudeUsageResponse | number | Extract<UsageReport, { status: "error" }>;
interface ClaudeUsageRequests {
  pending: Map<string, Promise<ClaudeUsageResult>>;
  limited: Map<string, { failures: number; retryAt: number }>;
}
const usageRequests = new WeakMap<typeof fetch, ClaudeUsageRequests>();
const rateLimitDelays = [10 * 60_000, 20 * 60_000, 30 * 60_000];

function callClaudeApi(token: string, fetchApi: typeof fetch, now: () => number) {
  let requests = usageRequests.get(fetchApi);
  if (!requests) {
    requests = { pending: new Map(), limited: new Map() };
    usageRequests.set(fetchApi, requests);
  }
  const { pending, limited } = requests;
  const key = hashAccountKey(token);
  const running = pending.get(key);
  if (running) return running;
  const previous = limited.get(key);
  if (previous && previous.retryAt > now())
    return Promise.resolve(rateLimitedReport(previous.retryAt, now()));

  const request = (async (): Promise<ClaudeUsageResult> => {
    const res = await fetchApi("https://api.anthropic.com/api/oauth/usage", {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "anthropic-beta": CLAUDE_OAUTH_BETA,
      },
    });
    if (res.status === 401 || res.status === 403) {
      limited.delete(key);
      return res.status;
    }
    if (res.status === 429) {
      const at = now();
      const failures = Math.min((previous?.failures ?? 0) + 1, rateLimitDelays.length);
      const delay = Math.max(
        rateLimitDelays[failures - 1]!,
        retryAfterMs(res.headers.get("retry-after"), at) ?? 0,
      );
      const retryAt = at + delay;
      limited.delete(key);
      limited.set(key, { failures, retryAt });
      if (limited.size > 128) {
        const oldest = limited.keys().next().value;
        if (oldest !== undefined) limited.delete(oldest);
      }
      return rateLimitedReport(retryAt, at);
    }
    if (!res.ok) throw new Error(`Claude usage API returned ${res.status}`);
    const usage = ClaudeUsageResponseSchema.parse(await res.json());
    limited.delete(key);
    return usage;
  })().finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

// A login cleared from its store stays cleared until the user signs in again, so it is reported
// as the account's state and logged once, not thrown for the daemon to log on every poll.
const missingLogins = new Set<string>();

function missingLogin(input: UsageInput): UsageReport {
  const store = JSON.stringify(input.route);
  if (!missingLogins.has(store)) {
    missingLogins.add(store);
    console.warn({ route: input.route }, "Claude login store is empty; usage needs a new login");
  }
  return { status: "error", error: "Claude login store no longer exists" };
}

function retryAfterMs(header: string | null, now: number): number | null {
  if (!header?.trim()) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    const ms = Math.max(0, seconds * 1000);
    return Number.isFinite(new Date(now + ms).getTime()) ? ms : null;
  }
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

function rateLimitedReport(
  retryAt: number,
  now: number,
): Extract<UsageReport, { status: "error" }> {
  return {
    status: "error",
    error: `Rate limited by Claude. Try again in ${formatWait(retryAt - now)}.`,
    retryAt: new Date(retryAt).toISOString(),
  };
}

function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

// The OAuth usage endpoint meters the active organization selected by the token.
export const accessProfileSchema = z.object({
  account: z.object({
    uuid: z.string().min(1),
    email: z.string().optional(),
    has_claude_pro: z.boolean().optional(),
    has_claude_max: z.boolean().optional(),
  }),
  organization: z.object({
    uuid: z.string().min(1),
    organization_type: z.string().optional(),
    subscription_status: z.string().nullish(),
    claude_code_trial_ends_at: z.string().nullish(),
  }),
});
type ClaudeIdentity =
  | { key: string; label?: string; profile: z.output<typeof accessProfileSchema> }
  | { status: number };
/** Subscription and billing fields are asked again after a minute. */
const PROFILE_TTL_MS = 60_000;
/**
 * Whose account a token belongs to does not change while the token does, and a new token is a
 * new cache entry, so discovery keeps a token's identity for an hour.
 */
const IDENTITY_TTL_MS = 3_600_000;
const REJECTED_PROFILE_TTL_MS = 5_000;
const PROFILE_CACHE_LIMIT = 128;
const profileCache = new Map<
  string,
  { at: number; ttl: number; result: Promise<ClaudeIdentity> }
>();

async function verifyLoginAccount(
  token: string,
  accountKey: string | undefined,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<number | undefined> {
  pruneProfileCache(now());
  const profile = accountKey
    ? await readProfile(token, fetchApi, now, IDENTITY_TTL_MS)
    : await profileCache.get(hashAccountKey(token))?.result;
  if (profile && "status" in profile) return profile.status;
  if (accountKey && profile?.key !== accountKey)
    throw new Error(
      "This Claude login now belongs to a different account. Refresh the usage list.",
    );
}

function pruneProfileCache(now: number): void {
  for (const [key, entry] of profileCache) {
    if (now - entry.at >= entry.ttl) profileCache.delete(key);
  }
}

/** The token's profile, asked again once it is `maxAgeMs` old; a rejection is kept 5 seconds. */
async function readProfile(
  token: string,
  fetchApi: typeof fetch,
  now: () => number,
  maxAgeMs: number,
): Promise<ClaudeIdentity> {
  const tokenHash = hashAccountKey(token);
  pruneProfileCache(now());
  const cached = profileCache.get(tokenHash);
  if (cached && now() - cached.at < maxAgeMs) return cached.result;
  profileCache.delete(tokenHash);
  while (profileCache.size >= PROFILE_CACHE_LIMIT) {
    const oldest = profileCache.keys().next().value;
    if (oldest === undefined) break;
    profileCache.delete(oldest);
  }
  const request = (async () => {
    const response = await fetchApi("https://api.anthropic.com/api/oauth/profile", {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "anthropic-beta": CLAUDE_OAUTH_BETA,
      },
    });
    if ([401, 402, 403].includes(response.status)) return { status: response.status };
    if (!response.ok) throw new Error(`Claude profile API returned ${response.status}`);
    const raw: unknown = await response.json();
    const basic = z
      .object({
        account: z.object({ uuid: z.string().min(1), email: z.string().optional() }),
        organization: z.object({ uuid: z.string().min(1) }),
      })
      .parse(raw);
    // Additional billing fields must never change an existing usage card's
    // identity when the vendor changes one of those optional fields.
    const access = accessProfileSchema.safeParse(raw);
    const profile = access.success ? access.data : basic;
    const account = profile.account;
    return {
      key: `${account.uuid}.${profile.organization.uuid}`,
      profile,
      ...(account.email ? { label: account.email } : {}),
    };
  })();
  profileCache.set(tokenHash, { at: now(), ttl: IDENTITY_TTL_MS, result: request });
  try {
    const result = await request;
    const entry = profileCache.get(tokenHash);
    if ("status" in result && entry?.result === request) entry.ttl = REJECTED_PROFILE_TTL_MS;
    return result;
  } catch (error) {
    if (profileCache.get(tokenHash)?.result === request) profileCache.delete(tokenHash);
    throw error;
  }
}

/** Returns only account metadata; credential paths and tokens never cross this RPC. */
export async function profilesForProviders(
  ids: string[],
  fetchApi: typeof fetch = fetch,
  lookup: ClaudeCredentialLookup = {},
) {
  const configured = await configuredClaudeProviders(lookup);
  const shared = sharingWindowsReads(lookup);
  const requested = configured.filter((provider) => ids.includes(provider.id));
  if ((lookup.platform ?? process.platform) === "win32")
    shared.prefetch(
      requested.map((provider) =>
        windowsService({ ...(lookup.env ?? process.env), ...provider.env }),
      ),
    );
  return Promise.all(
    [...new Set(ids)].map(async (providerId) => {
      try {
        const provider = requested.find((entry) => entry.id === providerId);
        if (!provider) return { providerId, status: "missing" as const };
        const scoped = {
          ...shared.lookup,
          env: { ...(lookup.env ?? process.env), ...provider.env },
          claudeHome: provider.env.CLAUDE_CONFIG_DIR ?? lookup.claudeHome,
        };
        const credentials = await resolveClaudeCredentials(await claudeRoute(scoped), scoped);
        if (
          !credentials ||
          (credentials.expires !== undefined && credentials.expires <= (lookup.now ?? Date.now)())
        )
          return { providerId, status: "missing" as const };
        // Subscription checks read billing fields, so they never use discovery's hour-old identity.
        const result = await readProfile(
          credentials.oauth.accessToken,
          fetchApi,
          lookup.now ?? Date.now,
          PROFILE_TTL_MS,
        );
        return "status" in result
          ? { providerId, status: result.status }
          : {
              providerId,
              status: "ready" as const,
              profile: result.profile,
              identity: hashAccountKey(
                JSON.stringify([
                  "claude",
                  result.profile.account.uuid,
                  result.profile.organization.uuid,
                ]),
              ),
            };
      } catch {
        return { providerId, status: "unknown" as const };
      }
    }),
  );
}
