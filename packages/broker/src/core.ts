import {
  BROKER_SERVICE,
  COMMAND_PATH,
  DEFAULT_BROKER_HOST,
  DEFAULT_BROKER_PORT,
  PAIRING_PATH,
  STATUS_PATH,
  isAllowedCommand,
} from './protocol.js';

export {
  BROKER_PROTOCOL_VERSION,
  BROKER_SERVICE,
  COMMAND_PATH,
  DEFAULT_BROKER_HOST,
  DEFAULT_BROKER_PORT,
  EXTENSION_WS_PATH,
  PAIRING_PATH,
  STATUS_PATH,
} from './protocol.js';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type BrowserContextBridgeClientOptions = {
  host?: string;
  port?: number;
  token?: string;
  fetch?: FetchLike;
};

export type BrokerCommand = {
  method: string;
  params?: unknown[];
  timeoutMs?: number;
};

export type BrowserContextBridgeStatus = Record<string, unknown> & {
  service?: string;
  capabilities?: unknown;
  extensionConnected?: unknown;
};

export type BrokerProbeResult =
  | { ok: true; available: true; status: unknown }
  | { ok: false; available: false; reason: string; error?: string };

export type BrokerCapabilityCheckResult =
  | {
    ok: true;
    available: true;
    missingCapabilities: [];
    status: BrowserContextBridgeStatus;
  }
  | {
    ok: false;
    available: true;
    missingCapabilities: string[];
    status: BrowserContextBridgeStatus;
  }
  | {
    ok: false;
    available: false;
    missingCapabilities: string[];
    reason: string;
    error?: string;
  };

export class BrowserContextBridgeBrokerError extends Error {
  status?: number;
  code?: string;

  constructor(message: string, options: { status?: number; code?: string } = {}) {
    super(message);
    this.name = 'BrowserContextBridgeBrokerError';
    this.status = options.status;
    this.code = options.code;
  }
}

export function createBrowserContextBridgeClient(options: BrowserContextBridgeClientOptions = {}) {
  const fetchImpl = options.fetch || fetch;
  const host = options.host || DEFAULT_BROKER_HOST;
  const port = options.port ?? DEFAULT_BROKER_PORT;
  const getStatus = () => getBrokerStatus({ host, port, fetch: fetchImpl });

  function sendCommand(command: BrokerCommand): Promise<unknown>;
  function sendCommand(method: string, params?: unknown[], timeoutMs?: number): Promise<unknown>;
  function sendCommand(commandOrMethod: BrokerCommand | string, params: unknown[] = [], timeoutMs?: number) {
    const command = normalizeBrokerCommand(commandOrMethod, params, timeoutMs);
    return sendBrokerCommand(command, { host, port, token: options.token, fetch: fetchImpl });
  }

  return {
    host,
    port,
    statusUrl: buildUrl(host, port, STATUS_PATH),
    commandUrl: buildUrl(host, port, COMMAND_PATH),
    pairingUrl: buildUrl(host, port, PAIRING_PATH),

    getStatus,

    async getPairingRelayUrl() {
      return getPairingRelayUrl({ host, port, token: options.token, fetch: fetchImpl });
    },

    async extensionConnected() {
      try {
        const status = await getStatus();
        return status.service === BROKER_SERVICE && status.extensionConnected === true;
      } catch {
        return false;
      }
    },

    async probe(): Promise<BrokerProbeResult> {
      try {
        const status = await getStatus();
        if (!isRecord(status) || status.service !== BROKER_SERVICE) {
          return { ok: false, available: false, reason: 'unexpected-broker-status' };
        }
        return { ok: true, available: true, status };
      } catch (error) {
        return {
          ok: false,
          available: false,
          reason: 'broker-unreachable',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async checkCapabilities(requiredCapabilities: string[]): Promise<BrokerCapabilityCheckResult> {
      try {
        const status = await getStatus();
        if (!isRecord(status) || status.service !== BROKER_SERVICE) {
          return {
            ok: false,
            available: false,
            missingCapabilities: [...requiredCapabilities],
            reason: 'unexpected-broker-status',
          };
        }
        const missingCapabilities = findMissingCapabilities(status, requiredCapabilities);
        if (missingCapabilities.length > 0) {
          return { ok: false, available: true, missingCapabilities, status };
        }
        return { ok: true, available: true, missingCapabilities: [], status };
      } catch (error) {
        return {
          ok: false,
          available: false,
          missingCapabilities: [...requiredCapabilities],
          reason: 'broker-unreachable',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    sendCommand,

    async getCookiesForUrl(url: string, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.cookies.getAll',
        params: [{ url }],
        timeoutMs: commandOptions.timeoutMs,
      });
    },

    async getCookiesByLabel(label: string, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.cookies.getAllByLabel',
        params: [{ label }],
        timeoutMs: commandOptions.timeoutMs,
      });
    },

    async getStorageForUrl(url: string, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.storage.readForUrl',
        params: [{ url }],
        timeoutMs: commandOptions.timeoutMs,
      });
    },

    async configureRequests(config: unknown, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.requests.configure',
        params: [config],
        timeoutMs: commandOptions.timeoutMs,
      });
    },

    async getRecentRequests(query: unknown = {}, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.requests.getRecent',
        params: [query],
        timeoutMs: commandOptions.timeoutMs,
      });
    },

    async pruneRequests(options: unknown = {}, commandOptions: { timeoutMs?: number } = {}) {
      return await sendCommand({
        method: 'browserContext.requests.prune',
        params: [options],
        timeoutMs: commandOptions.timeoutMs,
      });
    },
  };
}

export async function getPairingRelayUrl(options: BrowserContextBridgeClientOptions = {}) {
  const host = options.host || DEFAULT_BROKER_HOST;
  const port = options.port ?? DEFAULT_BROKER_PORT;
  const fetchImpl = options.fetch || fetch;
  const response = await fetchImpl(buildUrl(host, port, PAIRING_PATH), {
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
  });
  const body = await readJson(response);
  if (!response.ok || !isRecord(body) || typeof body.relayUrl !== 'string') {
    const message = isRecord(body) && typeof body.error === 'string'
      ? body.error
      : `broker pairing failed: ${response.status}`;
    throw new BrowserContextBridgeBrokerError(message, { status: response.status });
  }
  return body.relayUrl;
}

export async function getBrokerStatus(options: BrowserContextBridgeClientOptions = {}) {
  const host = options.host || DEFAULT_BROKER_HOST;
  const port = options.port ?? DEFAULT_BROKER_PORT;
  const fetchImpl = options.fetch || fetch;
  const response = await fetchImpl(buildUrl(host, port, STATUS_PATH));
  const body = await readJson(response);
  if (!response.ok || !isRecord(body)) {
    throw new BrowserContextBridgeBrokerError(`broker status failed: ${response.status}`, {
      status: response.status,
    });
  }
  return body as BrowserContextBridgeStatus;
}

export async function sendBrokerCommand(
  command: BrokerCommand,
  options: BrowserContextBridgeClientOptions = {},
) {
  if (!isAllowedCommand(command.method)) {
    throw new BrowserContextBridgeBrokerError(`command-not-allowed: ${command.method}`, {
      code: 'command-not-allowed',
    });
  }
  const host = options.host || DEFAULT_BROKER_HOST;
  const port = options.port ?? DEFAULT_BROKER_PORT;
  const fetchImpl = options.fetch || fetch;
  const response = await fetchImpl(buildUrl(host, port, COMMAND_PATH), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: JSON.stringify({
      method: command.method,
      params: Array.isArray(command.params) ? command.params : [],
      ...(command.timeoutMs ? { timeoutMs: command.timeoutMs } : {}),
    }),
  });
  const body = await readJson(response);
  if (!isRecord(body) || body.ok === false || !response.ok) {
    const message = isRecord(body) && typeof body.error === 'string'
      ? body.error
      : `broker command failed: ${response.status}`;
    throw new BrowserContextBridgeBrokerError(message, { status: response.status });
  }
  return body.result;
}

function buildUrl(host: string, port: number, path: string) {
  return `http://${host}:${port}${path}`;
}

function normalizeBrokerCommand(
  commandOrMethod: BrokerCommand | string,
  params: unknown[],
  timeoutMs?: number,
): BrokerCommand {
  if (typeof commandOrMethod === 'string') {
    return { method: commandOrMethod, params, timeoutMs };
  }
  return commandOrMethod;
}

export function findMissingCapabilities(status: unknown, requiredCapabilities: string[]) {
  if (!isRecord(status) || !Array.isArray(status.capabilities)) {
    return [...requiredCapabilities];
  }
  const capabilities = status.capabilities.filter((item): item is string => typeof item === 'string');
  return requiredCapabilities.filter((capability) => !capabilities.includes(capability));
}

export function hasCapabilities(status: unknown, requiredCapabilities: string[]) {
  return findMissingCapabilities(status, requiredCapabilities).length === 0;
}

async function readJson(response: Response) {
  try {
    return await response.json();
  } catch {
    throw new BrowserContextBridgeBrokerError(`invalid broker JSON response: ${response.status}`, {
      status: response.status,
      code: 'invalid-json',
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
