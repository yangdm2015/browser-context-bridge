import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const TOKEN_FILE_NAME = 'pairing-token';

export type PairingTokenOptions = {
  env?: NodeJS.ProcessEnv;
  explicitToken?: string;
  tokenFile?: string;
};

export async function resolvePairingToken(options: PairingTokenOptions = {}) {
  const env = options.env || process.env;
  const explicitToken = cleanToken(
    options.explicitToken
    || env.BROWSER_CONTEXT_BRIDGE_PAIRING_TOKEN
    || '',
  );
  if (explicitToken) return explicitToken;

  return readOrCreatePairingToken(options.tokenFile || env.BROWSER_CONTEXT_BRIDGE_PAIRING_TOKEN_FILE || defaultPairingTokenFile(env));
}

export async function readOrCreatePairingToken(tokenFile: string) {
  const existing = await readExistingPairingToken(tokenFile);
  if (existing) return existing;

  await mkdir(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('base64url');
  try {
    const handle = await open(
      tokenFile,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      await handle.writeFile(`${token}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    return token;
  } catch (error) {
    if (isNodeError(error) && error.code === 'EEXIST') {
      const raced = await readExistingPairingToken(tokenFile);
      if (raced) return raced;
    }
    throw error;
  }
}

export function defaultPairingTokenFile(env: NodeJS.ProcessEnv = process.env) {
  const home = env.HOME || homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library/Application Support/Browser Context Bridge', TOKEN_FILE_NAME);
  }
  if (process.platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData/Roaming'), 'Browser Context Bridge', TOKEN_FILE_NAME);
  }
  return join(env.XDG_STATE_HOME || join(home, '.local/state'), 'browser-context-bridge', TOKEN_FILE_NAME);
}

async function readExistingPairingToken(tokenFile: string) {
  try {
    return cleanToken(await readFile(tokenFile, 'utf8'));
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return '';
    throw error;
  }
}

function cleanToken(value: string) {
  return String(value || '').trim();
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error;
}
