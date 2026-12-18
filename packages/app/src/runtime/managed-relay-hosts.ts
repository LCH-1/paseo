import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { z } from "zod";
import {
  relayConnectionFromOffer,
  upsertHostConnectionInProfiles,
  type HostProfile,
} from "@/types/host-connection";

const managedHost = z.object({
  label: z.string().trim().min(1),
  offer: ConnectionOfferSchema.extend({
    serverId: z.string().trim().min(1),
    daemonPublicKeyB64: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
    relay: z.object({
      endpoint: z.literal("relay.paseo.sh:443"),
      useTls: z.literal(true).optional(),
    }),
  }),
});
const directory = z.object({ hosts: z.array(z.unknown()).max(128) });
type ManagedHost = z.infer<typeof managedHost>;

export async function fetchManagedRelayHosts(): Promise<ManagedHost[]> {
  if (globalThis.location?.protocol !== "https:") return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const response = await fetch("/_paseo/managed-hosts", {
      method: "POST",
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Paseo-Managed": "1" },
      body: "{}",
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const parsed = directory.safeParse(await response.json());
    if (!parsed.success) return [];
    return parsed.data.hosts.flatMap((row) => {
      const result = managedHost.safeParse(row);
      return result.success ? [result.data] : [];
    });
  } catch {
    // A private deployment can omit this service. Manual pairing stays available.
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

export function mergeManagedRelayHosts(
  profiles: HostProfile[],
  managed: ManagedHost[],
): HostProfile[] {
  let merged = profiles;
  for (const { label, offer } of managed) {
    const { serverId, daemonPublicKeyB64 } = offer;
    // Never replace a pinned identity or merge distinct profiles on a reused key.
    if (
      managed.some(
        ({ offer: other }) =>
          (other.serverId === serverId) !== (other.daemonPublicKeyB64 === daemonPublicKeyB64),
      )
    )
      continue;
    if (
      merged.some((host) =>
        host.connections.some(
          (connection) =>
            connection.type === "relay" &&
            (host.serverId === serverId) !== (connection.daemonPublicKeyB64 === daemonPublicKeyB64),
        ),
      )
    )
      continue;
    const saved = merged.find((host) => host.serverId === serverId);
    if (saved?.connections.some((connection) => connection.type === "relay")) continue;
    merged = upsertHostConnectionInProfiles({
      profiles: merged,
      serverId,
      label: saved?.label ?? label,
      connection: relayConnectionFromOffer(offer),
    }).profiles;
  }
  return merged;
}
