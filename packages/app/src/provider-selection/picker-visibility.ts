import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";

type PickerEntry = ProviderSnapshotEntry & { pickerAliasOf?: string };

/** Settings Sync assigns account providers a family and a twelve-digit identity suffix. */
export function managedAccountFamily(provider: string): string | undefined {
  return /^(claude|codex)-[a-f0-9]{12}$/.exec(provider)?.[1];
}

function aliasFamily(
  entry: ProviderSnapshotEntry,
  config: MutableDaemonConfig["providers"] | undefined,
) {
  if (entry.source !== "custom") return;
  const override = config?.[entry.provider];
  const family = override?.extends;
  if (override?.selectable === true) return;
  if (family !== undefined && family !== "claude" && family !== "codex") return;
  if (override?.selectable === false && family) return family;
  // Aster reapplies selectable after startup. The cached catalog can arrive first.
  const managed = managedAccountFamily(entry.provider);
  if (managed && (!family || family === managed) && entry.label?.toLowerCase() === managed)
    return managed;
}

/** Attach display policy only. The shared snapshot, provider ids and launch config stay intact. */
export function withPickerAliases(
  entries: ProviderSnapshotEntry[] | undefined,
  config: MutableDaemonConfig["providers"] | undefined,
): PickerEntry[] | undefined {
  if (!entries?.some((entry) => entry.source === "custom")) return entries;
  return entries.map((entry) => {
    const family = aliasFamily(entry, config);
    return family ? { ...entry, pickerAliasOf: family } : entry;
  });
}

/**
 * Group only account aliases. When a conversation or profile uses an alias, its exact
 * catalog and id occupy the family's slot so changing model never changes accounts.
 */
export function groupPickerEntries(entries: readonly PickerEntry[], selected: string | null) {
  const groups = new Map<string, PickerEntry[]>();
  for (const entry of entries) {
    const family = entry.pickerAliasOf ?? entry.provider;
    const group = groups.get(family);
    if (group) group.push(entry);
    else groups.set(family, [entry]);
  }
  return Array.from(groups, ([family, members]) => {
    const entry =
      members.find((item) => item.provider === selected) ??
      members.find((item) => item.provider === family) ??
      members[0];
    return { entry, members };
  });
}
