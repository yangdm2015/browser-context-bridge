import test from "node:test";
import assert from "node:assert/strict";

import {
  BROKER_RELAY_URL,
  refreshBrokerRelayUrl,
  resolveBrokerRelayUrl,
} from "../src/brokerRelay.mjs";

test("broker relay URL is fixed to the shared localhost port", () => {
  assert.equal(BROKER_RELAY_URL, "ws://127.0.0.1:37181/extension");
});

test("external connect messages must provide a paired broker relay URL", () => {
  assert.equal(
    resolveBrokerRelayUrl("ws://127.0.0.1:37181/extension?pairingToken=abc"),
    "ws://127.0.0.1:37181/extension?pairingToken=abc",
  );
});

test("rejects relay URLs without a pairing token", () => {
  assert.throws(() => resolveBrokerRelayUrl(BROKER_RELAY_URL), /pairingToken is required/);
});

test("allows the legacy fixed broker relay URL when rollout compatibility is enabled", () => {
  assert.equal(resolveBrokerRelayUrl(undefined, { allowLegacyDefault: true }), BROKER_RELAY_URL);
  assert.equal(resolveBrokerRelayUrl(BROKER_RELAY_URL, { allowLegacyDefault: true }), BROKER_RELAY_URL);
});

test("rejects non-local relay URLs", () => {
  assert.throws(
    () => resolveBrokerRelayUrl("ws://example.com:37181/extension?pairingToken=abc"),
    /relayUrl must be local/,
  );
});

test("refreshes a paired relay URL from the local broker pairing endpoint", async () => {
  const calls = [];
  const relayUrl = await refreshBrokerRelayUrl("ws://127.0.0.1:37181/extension?pairingToken=old", {
    fetch: async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({
        ok: true,
        relayUrl: "ws://127.0.0.1:37181/extension?pairingToken=new",
      }));
    },
  });

  assert.equal(relayUrl, "ws://127.0.0.1:37181/extension?pairingToken=new");
  assert.deepEqual(calls, ["http://127.0.0.1:37181/api/browser-context-bridge/pairing"]);
});
