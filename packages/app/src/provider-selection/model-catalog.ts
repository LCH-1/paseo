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

function pickerRelease(model: AgentModelDefinition) {
  const provider = managedAccountFamily(model.provider) ?? model.provider;
  if (provider === "codex") {
    const match = /^gpt-(\d+)(?:\.(\d+))?-(astra|sol|terra|luna)(?:-\d{4}-\d\d-\d\d)?$/i.exec(
      model.id.trim(),
    );
    if (!match) return null;
    return {
      family: model.provider + ":" + match[3].toLowerCase(),
      major: Number(match[1]),
      minor: Number(match[2] ?? 0),
      retired: /^(terra|luna)$/i.test(match[3]),
    };
  }
  if (provider !== "claude") return null;
  const match =
    /^(?:claude[-_ ])?(opus|sonnet)(?:[-_ ](\d+)(?:[-.](\d{1,4}))?(?:-\d{8})?)?(?:\[1m\])?$/i.exec(
      model.id.trim(),
    );
  if (!match) return null;
  return {
    family: model.provider + ":" + match[1].toLowerCase(),
    major: Number(match[2] ?? -1),
    minor: Number(match[3] ?? 0),
  };
}

// Keep the full catalog for existing sessions and stored preferences. A bare CLI
// alias is useful only if there is no concrete release for this account.
export function pickerModelOptions(
  models: readonly AgentModelDefinition[] | null,
): AgentModelDefinition[] {
  const latest = new Map<string, NonNullable<ReturnType<typeof pickerRelease>>>();
  const entries = (models ?? [])
    .filter((m) => m.isSelectable !== false)
    .map((model) => {
      const release = pickerRelease(model);
      if (release) {
        const best = latest.get(release.family);
        if (
          !best ||
          release.major > best.major ||
          (release.major === best.major && release.minor > best.minor)
        ) {
          latest.set(release.family, release);
        }
      }
      return { model, release };
    });
  return entries.flatMap(({ model, release }) => {
    if (!release) return [model];
    if (release.retired) return [];
    const best = latest.get(release.family);
    return best?.major === release.major && best.minor === release.minor ? [model] : [];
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
