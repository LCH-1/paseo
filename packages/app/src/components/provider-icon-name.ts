import {
  BUILTIN_PROVIDER_ICON_NAMES,
  KNOWN_PROVIDER_ICON_NAMES,
} from "@getpaseo/protocol/provider-icon-names";

/** Settings Sync assigns account providers a family and a twelve-digit identity suffix. */
export function managedAccountFamily(provider: string): string | undefined {
  return /^(claude|codex)-[a-f0-9]{12}$/.exec(provider)?.[1];
}

export type ProviderIconName =
  | { kind: "builtin"; id: string }
  | { kind: "catalog"; id: string }
  | { kind: "svg"; svg: string }
  | { kind: "bot" };

const BUILTIN_PROVIDER_IDS = new Set(BUILTIN_PROVIDER_ICON_NAMES);
const KNOWN_PROVIDER_IDS = new Set(KNOWN_PROVIDER_ICON_NAMES);
export function resolveProviderIconName(provider: string, iconSvg?: string): ProviderIconName {
  if (BUILTIN_PROVIDER_IDS.has(provider)) {
    return { kind: "builtin", id: provider };
  }
  if (iconSvg) {
    return { kind: "svg", svg: iconSvg };
  }
  const family = managedAccountFamily(provider);
  if (family) return { kind: "builtin", id: family };
  if (KNOWN_PROVIDER_IDS.has(provider)) {
    return { kind: "catalog", id: provider };
  }
  return { kind: "bot" };
}
