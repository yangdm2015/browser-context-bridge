import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test } from 'bun:test';

const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  while (children.length) {
    await stopBroker(children.pop()!);
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempTokenFile() {
  const dir = await mkdtemp(join(tmpdir(), 'browser-context-bridge-token-'));
  tempDirs.push(dir);
  return join(dir, 'pairing-token');
}

describe('browser-context-bridge-broker CLI', () => {
  test('reuses the same pairing token across broker restarts', async () => {
    const tokenFile = await tempTokenFile();
    const port = 42000 + Math.floor(Math.random() * 1000);

    const first = await startBroker(port, tokenFile);
    const firstToken = await readPairingToken(port);
    await stopBroker(first);

    const second = await startBroker(port, tokenFile);
    const secondToken = await readPairingToken(port);
    await stopBroker(second);

    expect(secondToken).toBe(firstToken);
  });

  test('starts in strict pairing mode by default', async () => {
    const tokenFile = await tempTokenFile();
    const port = 43000 + Math.floor(Math.random() * 1000);

    const child = await startBroker(port, tokenFile);
    const status = await readStatus(port);
    await stopBroker(child);

    expect(status.pairingRequired).toBe(true);
    expect(status.legacyExtensionAccepted).toBe(false);
  });

  test('can opt back into legacy pairing explicitly', async () => {
    const tokenFile = await tempTokenFile();
    const port = 44000 + Math.floor(Math.random() * 1000);

    const child = await startBroker(port, tokenFile, ['--allow-legacy-pairing']);
    const status = await readStatus(port);
    await stopBroker(child);

    expect(status.pairingRequired).toBe(false);
    expect(status.legacyExtensionAccepted).toBe(true);
  });
});

async function startBroker(port: number, tokenFile: string, extraArgs: string[] = []) {
  const child = spawn('bun', ['packages/broker/src/cli.ts', '--port', String(port), ...extraArgs], {
    cwd: join(import.meta.dir, '../../..'),
    env: {
      ...process.env,
      BROWSER_CONTEXT_BRIDGE_PAIRING_TOKEN_FILE: tokenFile,
    },
  });
  children.push(child);
  await waitForStdoutLine(child);
  return child;
}

async function readPairingToken(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/browser-context-bridge/pairing`);
  const json = await response.json() as { relayUrl: string };
  const relayUrl = new URL(json.relayUrl);
  const token = relayUrl.searchParams.get('pairingToken');
  if (!token) throw new Error('missing pairing token');
  return token;
}

async function readStatus(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/browser-context-bridge/status`);
  return await response.json() as {
    pairingRequired: boolean;
    legacyExtensionAccepted: boolean;
  };
}

function waitForStdoutLine(child: ChildProcessWithoutNullStreams) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('broker did not start')), 5000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.stderr.once('data', (chunk) => {
      clearTimeout(timer);
      reject(new Error(String(chunk)));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`broker exited before startup: ${code}`));
    });
  });
}

function stopBroker(child: ChildProcessWithoutNullStreams) {
  const index = children.indexOf(child);
  if (index >= 0) children.splice(index, 1);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => resolve(), 1000).unref();
  });
}
