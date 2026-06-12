import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_BROKER_PORT,
  createBrowserContextBridgeClient,
} from '../src/core';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Browser Context Bridge broker core client', () => {
  test('fetches the paired extension relay URL from the broker', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createBrowserContextBridgeClient({
      token: 'sample-access',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          ok: true,
          relayUrl: 'ws://127.0.0.1:37181/extension?pairingToken=abc',
        });
      },
    });

    await expect(client.getPairingRelayUrl()).resolves.toBe(
      'ws://127.0.0.1:37181/extension?pairingToken=abc',
    );
    expect(calls[0].url).toBe(`http://127.0.0.1:${DEFAULT_BROKER_PORT}/api/browser-context-bridge/pairing`);
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer sample-access');
  });

  test('sends BA cookie borrow commands to the fixed broker endpoint', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createBrowserContextBridgeClient({
      token: 'sample-access',
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          ok: true,
          result: [{ name: 'sid', value: 'sample-session', domain: '.example.com', path: '/' }],
        });
      },
    });

    const cookies = await client.getCookiesForUrl('https://example.com', { timeoutMs: 1234 });

    expect(cookies).toEqual([{ name: 'sid', value: 'sample-session', domain: '.example.com', path: '/' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`http://127.0.0.1:${DEFAULT_BROKER_PORT}/api/browser-context-bridge/command`);
    expect(calls[0].init?.method).toBe('POST');
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe('Bearer sample-access');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      method: 'browserContext.cookies.getAll',
      params: [{ url: 'https://example.com' }],
      timeoutMs: 1234,
    });
  });

  test('classifies broker connection failures without exposing server APIs', async () => {
    const client = createBrowserContextBridgeClient({
      fetch: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:37181');
      },
    });

    const status = await client.probe();

    expect(status).toEqual({
      ok: false,
      available: false,
      reason: 'broker-unreachable',
      error: 'connect ECONNREFUSED 127.0.0.1:37181',
    });
  });

  test('keeps cookie helpers callable when BA destructures the client', async () => {
    const client = createBrowserContextBridgeClient({
      fetch: async () => jsonResponse({ ok: true, result: [] }),
    });
    const { getCookiesForUrl } = client;

    await expect(getCookiesForUrl('https://example.com')).resolves.toEqual([]);
  });

  test('sends storage, user-agent, and header borrow command to the broker endpoint', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createBrowserContextBridgeClient({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({
          ok: true,
          result: {
            found: true,
            localStorage: { state: 'local-value' },
            sessionStorage: { nonce: 'session-value' },
            userAgent: 'User Agent',
            languages: ['zh-CN', 'en-US'],
            headers: { 'x-context-bridge': '1' },
          },
        });
      },
    });

    const storage = await client.getStorageForUrl('https://example.com/app', { timeoutMs: 2345 });

    expect(storage).toEqual({
      found: true,
      localStorage: { state: 'local-value' },
      sessionStorage: { nonce: 'session-value' },
      userAgent: 'User Agent',
      languages: ['zh-CN', 'en-US'],
      headers: { 'x-context-bridge': '1' },
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      method: 'browserContext.storage.readForUrl',
      params: [{ url: 'https://example.com/app' }],
      timeoutMs: 2345,
    });
  });

  test('sends request prune commands to the broker endpoint', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createBrowserContextBridgeClient({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({ ok: true, result: { changed: true } });
      },
    });

    const result = await client.pruneRequests({ applyCurrentPolicy: true }, { timeoutMs: 3456 });

    expect(result).toEqual({ changed: true });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      method: 'browserContext.requests.prune',
      params: [{ applyCurrentPolicy: true }],
      timeoutMs: 3456,
    });
  });

  test('supports method-style command sending for agent runtimes with their own lifecycle manager', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createBrowserContextBridgeClient({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        return jsonResponse({ ok: true, result: { enabled: true } });
      },
    });

    const result = await client.sendCommand(
      'browserContext.requests.configure',
      [{ enabled: true, methods: ['POST'] }],
      4567,
    );

    expect(result).toEqual({ enabled: true });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      method: 'browserContext.requests.configure',
      params: [{ enabled: true, methods: ['POST'] }],
      timeoutMs: 4567,
    });
  });

  test('reports extension connection state from the broker status endpoint', async () => {
    const client = createBrowserContextBridgeClient({
      fetch: async () => jsonResponse({
        ok: true,
        service: 'browser-context-bridge-broker',
        extensionConnected: true,
      }),
    });

    await expect(client.extensionConnected()).resolves.toBe(true);
  });

  test('checks broker capabilities without restarting or supervising the process', async () => {
    const client = createBrowserContextBridgeClient({
      fetch: async () => jsonResponse({
        ok: true,
        service: 'browser-context-bridge-broker',
        capabilities: [
          'browserContext.cookies.getAll',
          'browserContext.requests.getRecent',
        ],
      }),
    });

    const result = await client.checkCapabilities([
      'browserContext.requests.getRecent',
      'browserContext.requests.prune',
    ]);

    expect(result).toEqual({
      ok: false,
      available: true,
      missingCapabilities: ['browserContext.requests.prune'],
      status: {
        ok: true,
        service: 'browser-context-bridge-broker',
        capabilities: [
          'browserContext.cookies.getAll',
          'browserContext.requests.getRecent',
        ],
      },
    });
  });
});
