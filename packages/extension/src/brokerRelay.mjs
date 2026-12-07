const BROKER_RELAY_URL = "ws://127.0.0.1:37181/extension";
const BROKER_PAIRING_PATH = "/api/browser-context-bridge/pairing";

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

async function refreshBrokerRelayUrl(relayUrl, options = {}) {
  const fetchImpl = options.fetch || fetch;
  const response = await fetchImpl(resolveBrokerPairingUrl(relayUrl), { cache: "no-store" });
  if (!response.ok) throw new Error(`broker pairing failed: ${response.status}`);
  const body = await response.json();
  if (typeof body?.relayUrl !== "string") throw new Error("broker pairing response missing relayUrl");
  return resolveBrokerRelayUrl(body.relayUrl);
}

function relayUrlHasPairingToken(relayUrl) {
  try {
    const parsed = new URL(resolveBrokerRelayUrl(relayUrl, { allowLegacyDefault: true }));
    return Boolean(parsed.searchParams.get("pairingToken"));
  } catch {
    return false;
  }
}

function resolveBrokerPairingUrl(relayUrl) {
  const parsed = new URL(resolveBrokerRelayUrl(relayUrl, { allowLegacyDefault: true }));
  return `http://${parsed.hostname}:${parsed.port || "37181"}${BROKER_PAIRING_PATH}`;
}

export {
  BROKER_RELAY_URL,
  refreshBrokerRelayUrl,
  relayUrlHasPairingToken,
  resolveBrokerPairingUrl,
  resolveBrokerRelayUrl,
};
