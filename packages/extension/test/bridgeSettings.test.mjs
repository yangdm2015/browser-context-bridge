import test from "node:test";
import assert from "node:assert/strict";

import {
  BRIDGE_SETTINGS_KEYS,
  initializeBridgeSettingsForInstall,
  readBridgeSettings,
  writeBridgeSettings,
} from "../src/bridgeSettings.mjs";

function createStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      const out = {};
      for (const key of keys) out[key] = data[key];
      return out;
    },
    async set(values) {
      Object.assign(data, values);
    },
  };
}

test("local bridge is disabled by default", async () => {
  const storage = createStorage();
  const settings = await readBridgeSettings(storage);

  assert.deepEqual(settings, {
    localBridgeEnabled: false,
    relayUrl: "",
  });
});

test("persists local bridge enabled state and paired relay URL", async () => {
  const storage = createStorage();

  await writeBridgeSettings(storage, {
    localBridgeEnabled: true,
    relayUrl: "ws://127.0.0.1:37181/extension?pairingToken=abc",
  });

  assert.equal(storage.data[BRIDGE_SETTINGS_KEYS.localBridgeEnabled], true);
  assert.equal(
    storage.data[BRIDGE_SETTINGS_KEYS.relayUrl],
    "ws://127.0.0.1:37181/extension?pairingToken=abc",
  );
  assert.deepEqual(await readBridgeSettings(storage), {
    localBridgeEnabled: true,
    relayUrl: "ws://127.0.0.1:37181/extension?pairingToken=abc",
  });
});

test("enables local bridge for fresh installs during settings initialization", async () => {
  const storage = createStorage();

  const settings = await initializeBridgeSettingsForInstall(storage, { reason: "install" }, "ws://127.0.0.1:37181/extension");

  assert.deepEqual(settings, {
    localBridgeEnabled: true,
    relayUrl: "ws://127.0.0.1:37181/extension",
  });
  assert.equal(storage.data[BRIDGE_SETTINGS_KEYS.localBridgeEnabled], true);
});

test("keeps updated legacy installs enabled during rollout initialization", async () => {
  const storage = createStorage();

  const settings = await initializeBridgeSettingsForInstall(storage, { reason: "update" }, "ws://127.0.0.1:37181/extension");

  assert.deepEqual(settings, {
    localBridgeEnabled: true,
    relayUrl: "ws://127.0.0.1:37181/extension",
  });
  assert.equal(storage.data[BRIDGE_SETTINGS_KEYS.localBridgeEnabled], true);
});
