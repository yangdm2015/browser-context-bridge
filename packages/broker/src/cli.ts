#!/usr/bin/env bun
import { DEFAULT_BROKER_PORT, startBroker } from './index.js';
import { resolvePairingToken } from './pairing-token-store.js';

const port = readNumberArg('--port') ?? DEFAULT_BROKER_PORT;
const token = readStringArg('--token') || process.env.BROWSER_CONTEXT_BRIDGE_BROKER_TOKEN || '';
const pairingToken = await resolvePairingToken({
  explicitToken: readStringArg('--pairing-token'),
  tokenFile: readStringArg('--pairing-token-file'),
});
const strictPairing = hasArg('--strict-pairing')
  || process.env.BROWSER_CONTEXT_BRIDGE_STRICT_PAIRING === '1'
  || !(
    hasArg('--allow-legacy-pairing')
    || process.env.BROWSER_CONTEXT_BRIDGE_ALLOW_LEGACY_PAIRING === '1'
  );

const broker = await startBroker({
  port,
  token,
  pairingToken,
  allowLegacyExtensionPairing: !strictPairing,
});
process.stdout.write(JSON.stringify({
  ok: true,
  service: 'browser-context-bridge-broker',
  url: broker.url,
  port: broker.port,
  tokenRequired: Boolean(token),
  strictPairing,
}) + '\n');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await broker.stop();
    process.exit(0);
  });
}

await new Promise(() => {});

function readStringArg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function readNumberArg(name: string) {
  const value = readStringArg(name);
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function hasArg(name: string) {
  return process.argv.includes(name);
}
