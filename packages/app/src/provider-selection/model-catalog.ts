import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { managedAccountFamily } from "@/components/provider-icon-name";

export function findModelByReference(
  models: AgentModelDefinition[] | null,
  modelId: string,
): AgentModelDefinition | null {
  if (!models || models.length === 0) return null;
  const normalizedModelId = modelId.trim();
  if (!normalizedModelId) return null;
  return (
    models.find((model) => model.id === normalizedModelId) ??
    models.find((model) => model.aliases?.includes(normalizedModelId)) ??
    null
  );
}

export function filterSelectableModels(
  models: AgentModelDefinition[] | null,
): AgentModelDefinition[] | null {
  return models?.filter((model) => model.isSelectable !== false) ?? null;
}

// This is a picker preference. Existing sessions and saved defaults still resolve
// against the full provider snapshot, including their original model ids.
export function pickerModelOptions(
  models: readonly AgentModelDefinition[] | null,
): AgentModelDefinition[] {
  return (models ?? []).filter((model) => {
    if (model.isSelectable === false) return false;
    if (model.provider !== "claude" && managedAccountFamily(model.provider) !== "claude")
      return true;
    const id = model.id.trim();
    if (!/^(?:claude[-_ ])?(?:opus|sonnet)(?:$|[-_ .[])/i.test(id)) return true;
    // Bare aliases follow the CLI's latest release, even when the UI still says 5.5.
    return /^(?:claude[-_ ])?(?:opus|sonnet)[-_ ]5[-.]5(?:-\d{8})?(?:\[1m\])?$/i.test(id);
  });
}

type PickerEntry = ProviderSnapshotEntry & { pickerAliasOf?: string };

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
