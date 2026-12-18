import {
  shouldSuppressLocalClaudeAuth,
  discover as discoverNative,
  fetchUsage as fetchNative,
} from "./server/usage.js";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema, type UsageInput } from "./server/suite/shared/input.js";
import {
  accessProfileSchema,
  discover,
  fetchUsage,
  profilesForProviders,
  RecentWindowsReads,
  type ClaudeCredentialLookup,
} from "./server/suite/server/usage.js";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { compatibilityEnabled } from "./server/suite/server/enabled.js";
import { selectWindowsAccounts } from "./server/suite/server/windows-accounts.js";
import { configuredClaudeProviders } from "./server/suite/server/claude-provider-config.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { hashAccountKey, type UsageScope } from "@getpaseo/plugin/server/usage";
import { paceClaudeRequests } from "./server/suite/server/request-pacer.js";

/** Where the sources read logins and reach the vendor. The defaults are this host's own. */
interface ClaudeUsagePorts {
  lookup?: ClaudeCredentialLookup;
  fetchApi?: typeof fetch;
}

export default function contribute(
  server: Pick<PluginServerContext, "handle" | "registerUsageSource">,
  { lookup = {}, fetchApi = fetch }: ClaudeUsagePorts = {},
) {
  const pacedFetch = paceClaudeRequests(fetchApi);
  server.handle(
    defineRpc({
      name: "claude.profiles.read.request",
      input: z.object({ providerIds: z.array(z.string().min(1).max(200)).max(100) }),
      output: z.object({
        version: z.literal(1),
        profiles: z.array(
          z.union([
            z.object({
              providerId: z.string(),
              status: z.literal("ready"),
              profile: accessProfileSchema,
              identity: z.string(),
            }),
            z.object({
              providerId: z.string(),
              status: z.union([z.number(), z.enum(["missing", "unknown"])]),
            }),
          ]),
        ),
      }),
    }),
    async ({ providerIds }) => ({
      version: 1 as const,
      profiles: await profilesForProviders(providerIds, fetchApi, lookup),
    }),
  );
  // A renewal fetches right after its discovery, so the fetch takes the login discovery just read
  // instead of starting another PowerShell. Subscription checks above always read the store.
  const sourceLookup: ClaudeCredentialLookup = {
    ...lookup,
    recentWindowsReads: lookup.recentWindowsReads ?? new RecentWindowsReads(),
  };
  const requiresNativeDiscovery = (scope: UsageScope) => {
    if (scope.kind === "session") {
      return (
        scope.offline ||
        scope.provider !== "claude" ||
        shouldSuppressLocalClaudeAuth(scope.env, scope.launch)
      );
    }
    const env = scope.launch ? { ...lookup.env, ...scope.launch.env } : (lookup.env ?? process.env);
    return shouldSuppressLocalClaudeAuth(env, scope.launch);
  };
  const pending = new Map<string, ReturnType<typeof discover>>();
  const sharedDiscover = (scope: UsageScope) => {
    const key = hashAccountKey(JSON.stringify(scope));
    const existing = pending.get(key);
    if (existing) return existing;
    const request = discover(scope, sourceLookup, fetchApi).finally(() => {
      if (pending.get(key) === request) pending.delete(key);
    });
    pending.set(key, request);
    return request;
  };
  server.registerUsageSource({
    id: "claude",
    cacheTtlMs: 15 * 60_000,
    label: "Claude",
    icon: "icon.svg",
    input: inputSchema,
    provider: "claude",
    providers: ["claude", "pi"],
    discover: async (scope) => {
      if (
        requiresNativeDiscovery(scope) ||
        (scope.kind === "session" && (lookup.platform ?? process.platform) !== "win32")
      )
        return discoverNative(scope, lookup, fetchApi);
      if (
        scope.kind === "global" &&
        (lookup.platform ?? process.platform) !== "win32" &&
        !(await configuredClaudeProviders(lookup)).length
      )
        return discoverNative(scope, lookup, fetchApi);
      return sharedDiscover(scope);
    },
    fetch: (input: UsageInput) => {
      if (input.route.store === "windows-credman" || input.route.store === "omp")
        return fetchUsage(input, pacedFetch, sourceLookup);
      return fetchNative({ ...input, route: input.route }, pacedFetch, lookup);
    },
  });
  // COMPAT(windowsUsageIdentity): preserve existing cards and pinning. The engine,
  // credential reads, profile cache and fetch cache are shared with `claude`.
  server.registerUsageSource({
    id: "claude-windows",
    cacheTtlMs: 15 * 60_000,
    label: "Claude",
    icon: "icon.svg",
    input: inputSchema,
    discover: async (scope) => {
      const onWindows = (lookup.platform ?? process.platform) === "win32";
      if (!onWindows || requiresNativeDiscovery(scope) || !(await compatibilityEnabled(lookup)))
        return [];
      const [accounts, providers] = await Promise.all([
        sharedDiscover(scope),
        configuredClaudeProviders(lookup),
      ]);
      const env = lookup.env ?? process.env;
      return selectWindowsAccounts(
        accounts,
        providers.map((provider) => provider.env.CLAUDE_CONFIG_DIR ?? ""),
        env.CLAUDE_CONFIG_DIR || join(lookup.home ?? homedir(), ".claude"),
      );
    },
    fetch: async (input) => {
      if (!(await compatibilityEnabled(lookup)))
        throw Error("Windows usage compatibility is disabled");
      return fetchUsage(inputSchema.parse(input), pacedFetch, sourceLookup);
    },
  });
  return () => {};
}
