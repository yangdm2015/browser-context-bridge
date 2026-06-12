import { afterEach, describe, expect, test } from 'bun:test';
import { DEFAULT_BROKER_PORT, isAllowedCommand, startBroker } from '../src/index';

const brokers: Array<Awaited<ReturnType<typeof startBroker>>> = [];

afterEach(async () => {
  while (brokers.length) {
    await brokers.pop()?.stop();
  }
});

async function startTestBroker(options: Partial<Parameters<typeof startBroker>[0]> = {}) {
  const broker = await startBroker({
    port: 0,
    token: 'test-token',
    pairingToken: 'test-pairing-token',
    ...options,
  });
  brokers.push(broker);
  return broker;
}

function url(port: number, path: string) {
  return `http://127.0.0.1:${port}${path}`;
}

async function waitForStatus(broker: Awaited<ReturnType<typeof startBroker>>, predicate: (json: any) => boolean) {
  const deadline = Date.now() + 1000;
  let last: any;
  while (Date.now() < deadline) {
    const response = await fetch(url(broker.port, '/api/browser-context-bridge/status'));
    last = await response.json();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`status did not match: ${JSON.stringify(last)}`);
}

async function connectMockExtension(
  broker: Awaited<ReturnType<typeof startBroker>>,
  onCommand: (message: any) => unknown,
) {
  const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/extension?pairingToken=test-pairing-token`);
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    socket.send(JSON.stringify({ id: message.id, result: onCommand(message) }));
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('extension socket failed')), { once: true });
  });
  return socket;
}

describe('Browser Context Bridge broker protocol', () => {
  test('uses the fixed default broker port', () => {
    expect(DEFAULT_BROKER_PORT).toBe(37181);
  });

  test('exposes a stable identity status endpoint', async () => {
    const broker = await startTestBroker();
    const response = await fetch(url(broker.port, '/api/browser-context-bridge/status'));
    const json = await response.json() as any;

    expect(response.status).toBe(200);
    expect(json).toMatchObject({
      ok: true,
      service: 'browser-context-bridge-broker',
      protocolVersion: 1,
      brokerVersion: '0.1.4',
      capabilities: [
        'browserContext.cookies.getAll',
        'browserContext.cookies.getAllByLabel',
        'browserContext.storage.readForUrl',
        'browserContext.requests.configure',
        'browserContext.requests.getRecent',
        'browserContext.requests.prune',
      ],
      host: '127.0.0.1',
      port: broker.port,
      pairingRequired: false,
      pairingSupported: true,
      legacyExtensionAccepted: true,
      extensionConnected: false,
    });
  });

  test('returns a paired extension relay URL to authorized local clients', async () => {
    const broker = await startTestBroker();
    const response = await fetch(url(broker.port, '/api/browser-context-bridge/pairing'), {
      headers: { authorization: 'Bearer test-token' },
    });
    const json = await response.json() as any;

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.relayUrl).toBe(`ws://127.0.0.1:${broker.port}/extension?pairingToken=test-pairing-token`);
  });

  test('accepts legacy extension WebSocket requests during the rollout window', async () => {
    const broker = await startTestBroker();
    const socket = new WebSocket(`ws://127.0.0.1:${broker.port}/extension`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('legacy extension socket failed')), { once: true });
    });

    const json = await waitForStatus(broker, (status) => status.extensionConnected === true);
    socket.close();

    expect(json.extensionConnected).toBe(true);
  });

  test('rejects extension WebSocket requests without the pairing token in strict mode', async () => {
    const broker = await startTestBroker({ allowLegacyExtensionPairing: false });
    const response = await fetch(url(broker.port, '/extension'));

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Unauthorized extension pairing');
  });

  test('rejects extension WebSocket requests with an invalid pairing token', async () => {
    const broker = await startTestBroker();
    const response = await fetch(url(broker.port, '/extension?pairingToken=wrong'));

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Unauthorized extension pairing');
  });

  test('requires a bearer token for command forwarding', async () => {
    const broker = await startTestBroker();
    const response = await fetch(url(broker.port, '/api/browser-context-bridge/command'), {
      method: 'POST',
      body: JSON.stringify({
        method: 'browserContext.cookies.getAll',
        params: [{ url: 'https://example.com' }],
      }),
    });
    const json = await response.json() as any;

    expect(response.status).toBe(401);
    expect(json.error).toBe('unauthorized');
  });

  test('only allows Browser Context Bridge cookie and request commands', () => {
    expect(isAllowedCommand('browserContext.cookies.getAll')).toBe(true);
    expect(isAllowedCommand('browserContext.cookies.getAllByLabel')).toBe(true);
    expect(isAllowedCommand('browserContext.storage.readForUrl')).toBe(true);
    expect(isAllowedCommand('browserContext.requests.configure')).toBe(true);
    expect(isAllowedCommand('browserContext.requests.getRecent')).toBe(true);
    expect(isAllowedCommand('browserContext.requests.prune')).toBe(true);
    expect(isAllowedCommand('chrome.cookies.getAll')).toBe(false);
    expect(isAllowedCommand('chrome.storage.readForUrl')).toBe(false);
  });

  test('loads extension metadata after WebSocket handshake', async () => {
    const broker = await startTestBroker();
    const socket = await connectMockExtension(broker, (message) => {
      if (message.method === 'extension.initialized') {
        return { product: 'Browser Context Bridge', extensionVersion: '0.4.2' };
      }
      return null;
    });

    const json = await waitForStatus(broker, (status) => status.extension?.version === '0.4.2');
    socket.close();

    expect(json.extensionConnected).toBe(true);
    expect(json.extension).toEqual({ product: 'Browser Context Bridge', version: '0.4.2' });
  });

  test('forwards allowed commands to the connected extension WebSocket', async () => {
    const broker = await startTestBroker();
    const socket = await connectMockExtension(broker, (message) => {
      if (message.method === 'extension.initialized') {
        return { product: 'Browser Context Bridge', extensionVersion: '0.4.2' };
      }
      if (message.method === 'browserContext.cookies.getAll') {
        return [{ name: 'sid', value: 'sample-session', domain: '.example.com', path: '/', httpOnly: true }];
      }
      return null;
    });

    const response = await fetch(url(broker.port, '/api/browser-context-bridge/command'), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        method: 'browserContext.cookies.getAll',
        params: [{ url: 'https://example.com' }],
        timeoutMs: 1000,
      }),
    });
    const json = await response.json() as any;
    socket.close();

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.result).toEqual([
      { name: 'sid', value: 'sample-session', domain: '.example.com', path: '/', httpOnly: true },
    ]);
  });

  test('rejects command forwarding when no extension is connected', async () => {
    const broker = await startTestBroker();
    const response = await fetch(url(broker.port, '/api/browser-context-bridge/command'), {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        method: 'browserContext.requests.configure',
        params: [{ enabled: true, methods: ['POST'] }],
      }),
    });
    const json = await response.json() as any;

    expect(response.status).toBe(503);
    expect(json.error).toBe('browser-context-bridge-not-connected');
  });
});
