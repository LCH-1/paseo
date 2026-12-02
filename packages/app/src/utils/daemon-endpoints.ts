import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl as buildSharedRelayWebSocketUrl,
  deriveLabelFromEndpoint,
  extractHostPortFromWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  parseHostPort,
  serializeConnectionUri,
  serializeConnectionUriForStorage,
  shouldUseTlsForDefaultHostedRelay,
  type HostPortParts,
} from "@getpaseo/protocol/daemon-endpoints";

export { decodeOfferFragmentPayload } from "@getpaseo/protocol/connection-offer";

export type { HostPortParts };

export {
  buildDaemonWebSocketUrl,
  deriveLabelFromEndpoint,
  extractHostPortFromWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  parseHostPort,
  serializeConnectionUri,
  serializeConnectionUriForStorage,
  shouldUseTlsForDefaultHostedRelay,
};

export function buildRelayWebSocketUrl(params: {
  endpoint: string;
  serverId: string;
  useTls: boolean;
}): string {
  const relayUrl = buildSharedRelayWebSocketUrl({ ...params, role: "client" });
  if (process.env.EXPO_PUBLIC_SAME_ORIGIN_RELAY !== "1") {
    return relayUrl;
  }

  const url = new URL(relayUrl);
  if (url.origin === "wss://relay.paseo.sh") {
    if (globalThis.location?.protocol !== "https:") {
      throw new Error("The same-origin Paseo relay requires an HTTPS page");
    }
    url.host = globalThis.location.host;
  }
  return url.toString();
}
