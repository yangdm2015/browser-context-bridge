export const BROKER_SERVICE = 'browser-context-bridge-broker';
export const BROKER_VERSION = '0.1.7';
export const BROKER_PROTOCOL_VERSION = 1;
export const DEFAULT_BROKER_HOST = '127.0.0.1';
export const DEFAULT_BROKER_PORT = 37181;
export const EXTENSION_WS_PATH = '/extension';
export const STATUS_PATH = '/api/browser-context-bridge/status';
export const COMMAND_PATH = '/api/browser-context-bridge/command';
export const PAIRING_PATH = '/api/browser-context-bridge/pairing';
export const PAIRING_TOKEN_QUERY = 'pairingToken';

export const ALLOWED_COMMANDS = new Set([
  'browserContext.cookies.getAll',
  'browserContext.cookies.getAllByLabel',
  'browserContext.storage.readForUrl',
  'browserContext.requests.configure',
  'browserContext.requests.getRecent',
  'browserContext.requests.prune',
  'browserContext.actions.configure',
  'browserContext.actions.getRecent',
]);

export const BROKER_CAPABILITIES = [...ALLOWED_COMMANDS];

export function isAllowedCommand(method: string) {
  return ALLOWED_COMMANDS.has(String(method || ''));
}
