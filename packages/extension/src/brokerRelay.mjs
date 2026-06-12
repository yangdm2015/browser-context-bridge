const BROKER_RELAY_URL = "ws://127.0.0.1:37181/extension";

function resolveBrokerRelayUrl(relayUrl, options = {}) {
  if (typeof relayUrl !== "string" || !relayUrl) {
    if (options.allowLegacyDefault === true) return BROKER_RELAY_URL;
    throw new Error("relayUrl is required");
  }
  const parsed = new URL(relayUrl);
  if (parsed.protocol !== "ws:" || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")) {
    throw new Error("relayUrl must be local ws://127.0.0.1 or ws://localhost");
  }
  if (parsed.pathname !== "/extension") {
    throw new Error("relayUrl must use /extension");
  }
  if (!parsed.searchParams.get("pairingToken") && options.allowLegacyDefault !== true) {
    throw new Error("pairingToken is required");
  }
  return parsed.toString();
}

export { BROKER_RELAY_URL, resolveBrokerRelayUrl };
