import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import path from 'node:path';
import { generateEd25519, signB64 } from '../shared/crypto.js';

/*
 * The agent's own Ed25519 key (never the device's). The private half stays in the state directory, readable by the
 * agent's user only. The public half, agent.pub, is world-readable on purpose: the worker (another user) reads it and
 * registers it with the cloud on every start. Key material is never logged; errors name the file, not its content.
 */

export const PRIVATE_KEY_FILE = 'agent.key';
export const PUBLIC_KEY_FILE = 'agent.pub';

export interface AgentKey {
  publicKeyPem: string;
  /** Base64 Ed25519 signature of the UTF-8 text. */
  sign(text: string): string;
  /** True when this start created the key pair. */
  created: boolean;
}

function writeAtomic(file: string, data: string, mode: number): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode, flag: 'w' });
  // The unit may run with UMask=0077, which would strip the public file's read bits: set the mode explicitly.
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

export function loadOrCreateAgentKey(stateDir: string): AgentKey {
  mkdirSync(stateDir, { recursive: true });
  const privateFile = path.join(stateDir, PRIVATE_KEY_FILE);
  const publicFile = path.join(stateDir, PUBLIC_KEY_FILE);

  let privateKeyPem: string;
  let created = false;
  if (existsSync(privateFile)) {
    privateKeyPem = readFileSync(privateFile, 'utf8');
  } else {
    privateKeyPem = generateEd25519().privateKeyPem;
    writeAtomic(privateFile, privateKeyPem, 0o600);
    created = true;
  }

  let publicKeyPem: string;
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not Ed25519');
    publicKeyPem = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    throw new Error(`${privateFile} does not hold an Ed25519 private key; remove it to have a new key created (the worker registers the new one)`);
  }

  // The public file always follows the private key, also after a restore that brought back only one of the two.
  let current: string | null = null;
  try {
    current = readFileSync(publicFile, 'utf8');
  } catch {
    // missing: written below
  }
  if (current !== publicKeyPem) writeAtomic(publicFile, publicKeyPem, 0o644);
  else chmodSync(publicFile, 0o644);

  return { publicKeyPem, sign: (text) => signB64(privateKeyPem, text), created };
}
