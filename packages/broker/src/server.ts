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

type ExtensionConnection = {
  socket: ExtensionSocket;
  info?: Record<string, unknown>;
  connectedAt: number;
  unsupportedMethods: Set<string>;
};

export async function startBroker(options: BrokerOptions = {}): Promise<BrokerHandle> {
  const host = options.host || DEFAULT_BROKER_HOST;
  const requestedPort = options.port ?? DEFAULT_BROKER_PORT;
  const token = options.token || '';
  const pairingToken = options.pairingToken || randomBytes(32).toString('base64url');
  const allowLegacyExtensionPairing = options.allowLegacyExtensionPairing === true;
  const commandTimeoutMs = options.commandTimeoutMs ?? 5000;
  let nextId = 0;
  const pending = new Map<number, PendingCommand>();
  const extensions = new Map<ExtensionSocket, ExtensionConnection>();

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
          extensionConnected: extensions.size > 0,
          extension: activeExtensionInfo(extensions) || null,
          extensions: summarizeExtensions(extensions),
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
          extensionConnected: () => extensions.size > 0,
          send: (method, params, timeoutMs) => sendToExtensions({
            extensions,
            pending,
            nextId: () => ++nextId,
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
        extensions.set(ws, { socket: ws, connectedAt: Date.now(), unsupportedMethods: new Set() });
        void sendToExtension({
          extensionSocket: ws,
          pending,
          nextId: ++nextId,
          method: 'extension.initialized',
          params: [],
          timeoutMs: 1000,
        }).then((info) => {
          const normalized = normalizeExtensionInfo(info);
          mergeExtensionInfo(extensions, ws, normalized);
        }).catch(() => {});
      },
      message(ws, raw) {
        handleExtensionMessage(String(raw), pending, (info) => {
          mergeExtensionInfo(extensions, ws, info);
        });
      },
      close(ws) {
        extensions.delete(ws);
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

async function sendToExtensions(input: {
  extensions: Map<ExtensionSocket, ExtensionConnection>;
  pending: Map<number, PendingCommand>;
  nextId: () => number;
  method: string;
  params: unknown[];
  timeoutMs: number;
}) {
  let lastUnsupported: Error | undefined;
  for (const extension of sortedExtensions(input.extensions)) {
    if (extension.unsupportedMethods.has(input.method)) continue;
    try {
      return await sendToExtension({
        extensionSocket: extension.socket,
        pending: input.pending,
        nextId: input.nextId(),
        method: input.method,
        params: input.params,
        timeoutMs: input.timeoutMs,
      });
    } catch (error) {
      if (!isUnsupportedCommandError(error, input.method)) throw error;
      lastUnsupported = error instanceof Error ? error : new Error(String(error));
      extension.unsupportedMethods.add(input.method);
    }
  }
  throw lastUnsupported || new Error(`browser-context-bridge-no-compatible-extension: ${input.method}`);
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
    const normalized = normalizeExtensionInfo(message.info || message.result || message.params?.[0]);
    if (normalized) setInfo(normalized);
  }
  if (message?.id === undefined || message?.id === null) return;
  const callback = pending.get(Number(message.id));
  if (!callback) return;
  pending.delete(Number(message.id));
  clearTimeout(callback.timer);
  if (message.error) callback.reject(new Error(String(message.error)));
  else callback.resolve(message.result);
}

function mergeExtensionInfo(
  extensions: Map<ExtensionSocket, ExtensionConnection>,
  socket: ExtensionSocket,
  info: Record<string, unknown> | undefined,
) {
  if (!info) return;
  const extension = extensions.get(socket);
  if (extension) extension.info = { ...(extension.info || {}), ...info };
}

function activeExtensionInfo(extensions: Map<ExtensionSocket, ExtensionConnection>) {
  return sortedExtensions(extensions)[0]?.info;
}

function summarizeExtensions(extensions: Map<ExtensionSocket, ExtensionConnection>) {
  return sortedExtensions(extensions).map((extension) => ({
    ...extension.info,
    connectedAt: new Date(extension.connectedAt).toISOString(),
  }));
}

function sortedExtensions(extensions: Map<ExtensionSocket, ExtensionConnection>) {
  return [...extensions.values()].sort((a, b) => (
    extensionPriority(b) - extensionPriority(a)
    || compareVersions(b.info?.version, a.info?.version)
    || a.connectedAt - b.connectedAt
  ));
}

function extensionPriority(extension: ExtensionConnection) {
  return extension.info?.product === 'Browser Context Bridge' ? 1 : 0;
}

function compareVersions(left: unknown, right: unknown) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function parseVersion(value: unknown) {
  if (typeof value !== 'string') return [];
  return value.split('.').map((part) => Number.parseInt(part, 10)).filter((part) => Number.isFinite(part));
}

function isUnsupportedCommandError(error: unknown, method: string) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(method) && /unsupported|not supported|unknown command|command-not-supported/i.test(message);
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
