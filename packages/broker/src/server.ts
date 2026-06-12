import {
  BROKER_PROTOCOL_VERSION,
  BROKER_SERVICE,
  BROKER_CAPABILITIES,
  BROKER_VERSION,
  COMMAND_PATH,
  DEFAULT_BROKER_HOST,
  DEFAULT_BROKER_PORT,
  EXTENSION_WS_PATH,
  PAIRING_PATH,
  PAIRING_TOKEN_QUERY,
  STATUS_PATH,
  isAllowedCommand,
} from './protocol.js';
import { randomBytes } from 'node:crypto';

type ExtensionSocket = Bun.ServerWebSocket<{ role: 'extension' }>;

export type BrokerOptions = {
  host?: string;
  port?: number;
  token?: string;
  pairingToken?: string;
  allowLegacyExtensionPairing?: boolean;
  commandTimeoutMs?: number;
};

export type BrokerHandle = {
  host: string;
  port: number;
  url: string;
  stop: () => Promise<void>;
};

type PendingCommand = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export async function startBroker(options: BrokerOptions = {}): Promise<BrokerHandle> {
  const host = options.host || DEFAULT_BROKER_HOST;
  const requestedPort = options.port ?? DEFAULT_BROKER_PORT;
  const token = options.token || '';
  const pairingToken = options.pairingToken || randomBytes(32).toString('base64url');
  const allowLegacyExtensionPairing = options.allowLegacyExtensionPairing !== false;
  const commandTimeoutMs = options.commandTimeoutMs ?? 5000;
  let extensionSocket: ExtensionSocket | undefined;
  let nextId = 0;
  let extensionInfo: Record<string, unknown> | undefined;
  const pending = new Map<number, PendingCommand>();

  const server = Bun.serve<{ role: 'extension' }>({
    hostname: host,
    port: requestedPort,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === EXTENSION_WS_PATH) {
        const requestPairingToken = url.searchParams.get(PAIRING_TOKEN_QUERY);
        const isLegacyExtension = requestPairingToken === null && allowLegacyExtensionPairing;
        if (!isLegacyExtension && requestPairingToken !== pairingToken) {
          return textResponse('Unauthorized extension pairing', 401);
        }
        if (extensionSocket) {
          return textResponse('Extension already connected', 409);
        }
        if (server.upgrade(request, { data: { role: 'extension' } })) return undefined;
        return textResponse('WebSocket upgrade failed', 400);
      }
      if (request.method === 'GET' && url.pathname === STATUS_PATH) {
        return jsonResponse({
          ok: true,
          service: BROKER_SERVICE,
          protocolVersion: BROKER_PROTOCOL_VERSION,
          brokerVersion: BROKER_VERSION,
          capabilities: BROKER_CAPABILITIES,
          host,
          port: server.port,
          pairingRequired: !allowLegacyExtensionPairing,
          pairingSupported: true,
          legacyExtensionAccepted: allowLegacyExtensionPairing,
          extensionConnected: Boolean(extensionSocket),
          extension: extensionInfo || null,
        });
      }
      if (request.method === 'GET' && url.pathname === PAIRING_PATH) {
        if (!isAuthorized(request, token)) {
          return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
        }
        if (typeof server.port !== 'number') {
          return jsonResponse({ ok: false, error: 'broker-port-unavailable' }, 500);
        }
        return jsonResponse({
          ok: true,
          relayUrl: extensionRelayUrl(host, server.port, pairingToken),
        });
      }
      if (request.method === 'POST' && url.pathname === COMMAND_PATH) {
        return handleCommandRequest(request, {
          token,
          extensionConnected: () => Boolean(extensionSocket),
          send: (method, params, timeoutMs) => sendToExtension({
            extensionSocket,
            pending,
            nextId: ++nextId,
            method,
            params,
            timeoutMs: timeoutMs ?? commandTimeoutMs,
          }),
        });
      }
      return textResponse('Not Found', 404);
    },
    websocket: {
      open(ws) {
        extensionSocket = ws;
        void sendToExtension({
          extensionSocket: ws,
          pending,
          nextId: ++nextId,
          method: 'extension.initialized',
          params: [],
          timeoutMs: 1000,
        }).then((info) => {
          const normalized = normalizeExtensionInfo(info);
          if (extensionSocket === ws && normalized) {
            extensionInfo = { ...(extensionInfo || {}), ...normalized };
          }
        }).catch(() => {});
      },
      message(_ws, raw) {
        handleExtensionMessage(String(raw), pending, (info) => {
          extensionInfo = { ...(extensionInfo || {}), ...info };
        });
      },
      close(ws) {
        if (extensionSocket === ws) extensionSocket = undefined;
      },
    },
  });

  const actualPort = server.port;
  if (actualPort === undefined) throw new Error('broker server did not expose a port');

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    stop: async () => {
      for (const [, item] of pending) {
        clearTimeout(item.timer);
        item.reject(new Error('broker stopped'));
      }
      pending.clear();
      server.stop(true);
    },
  };
}

function extensionRelayUrl(host: string, port: number, pairingToken: string) {
  return `ws://${host}:${port}${EXTENSION_WS_PATH}?${PAIRING_TOKEN_QUERY}=${encodeURIComponent(pairingToken)}`;
}

async function handleCommandRequest(
  request: Request,
  deps: {
    token: string;
    extensionConnected: () => boolean;
    send: (method: string, params: unknown[], timeoutMs?: number) => Promise<unknown>;
  },
) {
  if (!isAuthorized(request, deps.token)) {
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }
  let body: { method?: unknown; params?: unknown; timeoutMs?: unknown };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'invalid-json' }, 400);
  }
  const method = String(body.method || '');
  if (!isAllowedCommand(method)) {
    return jsonResponse({ ok: false, error: `command-not-allowed: ${method}` }, 403);
  }
  if (!deps.extensionConnected()) {
    return jsonResponse({ ok: false, error: 'browser-context-bridge-not-connected' }, 503);
  }
  try {
    const result = await deps.send(method, Array.isArray(body.params) ? body.params : [], positiveNumber(body.timeoutMs));
    return jsonResponse({ ok: true, result });
  } catch (error) {
    return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

function isAuthorized(request: Request, token: string) {
  return !token || request.headers.get('authorization') === `Bearer ${token}`;
}

function sendToExtension(input: {
  extensionSocket: ExtensionSocket | undefined;
  pending: Map<number, PendingCommand>;
  nextId: number;
  method: string;
  params: unknown[];
  timeoutMs: number;
}) {
  if (!input.extensionSocket) return Promise.reject(new Error('browser-context-bridge-not-connected'));
  const id = input.nextId;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      input.pending.delete(id);
      reject(new Error(`extension command timed out: ${input.method}`));
    }, input.timeoutMs);
    input.pending.set(id, { resolve, reject, timer });
    input.extensionSocket?.send(JSON.stringify({ id, method: input.method, params: input.params }));
  });
}

function handleExtensionMessage(raw: string, pending: Map<number, PendingCommand>, setInfo: (info: Record<string, unknown>) => void) {
  let message: any;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (message?.method === 'ping' || message?.method === 'extension.initialized') {
    setInfo({ product: 'Browser Context Bridge' });
  }
  if (message?.id === undefined || message?.id === null) return;
  const callback = pending.get(Number(message.id));
  if (!callback) return;
  pending.delete(Number(message.id));
  clearTimeout(callback.timer);
  if (message.error) callback.reject(new Error(String(message.error)));
  else callback.resolve(message.result);
}

function normalizeExtensionInfo(info: unknown) {
  if (!isRecord(info)) return undefined;
  const normalized: Record<string, unknown> = {};
  if (typeof info.product === 'string') normalized.product = info.product;
  if (typeof info.version === 'string') normalized.version = info.version;
  if (typeof info.extensionVersion === 'string') normalized.version = info.extensionVersion;
  return Object.keys(normalized).length ? normalized : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(value: string, status = 200) {
  return new Response(value, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
