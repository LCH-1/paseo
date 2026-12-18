import type { InstalledPlugin } from "./types";

/** Resolve retired plugin IDs only when exactly one installed plugin on that host claims the ID. */
export function findPluginById(
  plugins: readonly InstalledPlugin[],
  serverId: string,
  id: string,
): InstalledPlugin | null {
  const exact = plugins.find((plugin) => plugin.serverId === serverId && plugin.id === id);
  if (exact) return exact;
  const aliases = plugins.filter(
    (plugin) => plugin.serverId === serverId && plugin.legacyIds?.includes(id),
  );
  return aliases.length === 1 ? aliases[0] : null;
}
