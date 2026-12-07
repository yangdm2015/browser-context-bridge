const BRIDGE_SETTINGS_KEYS = {
  localBridgeEnabled: "browser-context-bridge-local-bridge-enabled",
  relayUrl: "browser-context-bridge-relay-url",
};

async function readBridgeSettings(storage) {
  if (!storage?.get) return { localBridgeEnabled: false, relayUrl: "" };
  const stored = await storage.get([
    BRIDGE_SETTINGS_KEYS.localBridgeEnabled,
    BRIDGE_SETTINGS_KEYS.relayUrl,
  ]);
  return {
    localBridgeEnabled: stored[BRIDGE_SETTINGS_KEYS.localBridgeEnabled] === true,
    relayUrl: typeof stored[BRIDGE_SETTINGS_KEYS.relayUrl] === "string"
      ? stored[BRIDGE_SETTINGS_KEYS.relayUrl]
      : "",
  };
}

async function writeBridgeSettings(storage, patch) {
  if (!storage?.set) return;
  const values = {};
  if (typeof patch.localBridgeEnabled === "boolean") {
    values[BRIDGE_SETTINGS_KEYS.localBridgeEnabled] = patch.localBridgeEnabled;
  }
  if (typeof patch.relayUrl === "string") {
    values[BRIDGE_SETTINGS_KEYS.relayUrl] = patch.relayUrl;
  }
  await storage.set(values);
}

async function initializeBridgeSettingsForInstall(storage, details, legacyRelayUrl) {
  if (!storage?.get) return { localBridgeEnabled: false, relayUrl: "" };
  const stored = await storage.get([
    BRIDGE_SETTINGS_KEYS.localBridgeEnabled,
    BRIDGE_SETTINGS_KEYS.relayUrl,
  ]);
  const hasExplicitBridgeSetting = typeof stored[BRIDGE_SETTINGS_KEYS.localBridgeEnabled] === "boolean";
  if (hasExplicitBridgeSetting) return readBridgeSettings(storage);
  const localBridgeEnabled = details?.reason === "install" || details?.reason === "update";
  const relayUrl = typeof stored[BRIDGE_SETTINGS_KEYS.relayUrl] === "string" && stored[BRIDGE_SETTINGS_KEYS.relayUrl]
    ? stored[BRIDGE_SETTINGS_KEYS.relayUrl]
    : localBridgeEnabled ? legacyRelayUrl : "";
  await writeBridgeSettings(storage, { localBridgeEnabled, relayUrl });
  return { localBridgeEnabled, relayUrl };
}

export {
  BRIDGE_SETTINGS_KEYS,
  initializeBridgeSettingsForInstall,
  readBridgeSettings,
  writeBridgeSettings,
};
