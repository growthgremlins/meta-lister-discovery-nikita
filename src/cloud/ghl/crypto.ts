// Token encryption at rest for GHL private integration tokens (task ghl-1, safety rule 5). AES-256-GCM from node:crypto,
// a 12-byte random IV and a 16-byte tag per ciphertext. The key comes from a key file given to the cloud process
// (META_LISTER_GHL_KEY_FILE: 32 random bytes, base64), never from the database. The additional data binds a ciphertext
// to one link and one location: credentialAad() is the ONE place that builds it, for encrypt and decrypt alike, and
// decryption always rebuilds it from the row's own link_id and ghl_location_id. A ciphertext copied to any other row
// therefore fails the GCM check.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';

export interface GhlKey {
  /** Names the key in ghl_credentials.key_id; derived from the key, so it never reveals it. */
  readonly keyId: string;
  readonly key: Buffer;
}

/** Reads the key file: 32 random bytes, base64 (whitespace around it is ignored). Throws a message without the key. */
export function loadGhlKeyFile(file: string | undefined): GhlKey {
  if (!file) throw new Error('META_LISTER_GHL_KEY_FILE is not set');
  let text: string;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error('the GHL key file cannot be read');
  }
  return ghlKeyFromBase64(text);
}

export function ghlKeyFromBase64(text: string): GhlKey {
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(text)) throw new Error('the GHL key file must hold 32 random bytes in base64');
  const key = Buffer.from(text, 'base64');
  if (key.length !== 32) throw new Error('the GHL key file must hold 32 random bytes in base64');
  return { key, keyId: `gk_${createHash('sha256').update('meta-lister-ghl-key-id|').update(key).digest('hex').slice(0, 16)}` };
}

/** The additional data of a credential ciphertext: exactly ghl-pit|<link_id>|<ghl_location_id>. The only builder. */
export function credentialAad(linkId: string, ghlLocationId: string): string {
  return `ghl-pit|${linkId}|${ghlLocationId}`;
}

/** Short sha256 hex prefix of a token, for display, audit rows and rotation. Never the token itself. */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12);
}

export interface Sealed {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  keyId: string;
  aad: string;
}

export function encryptToken(key: GhlKey, linkId: string, ghlLocationId: string, token: AccessToken): Sealed {
  const aad = credentialAad(linkId, ghlLocationId);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(token.reveal(), 'utf8'), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag(), keyId: key.keyId, aad };
}

export interface StoredCiphertext {
  link_id: string;
  ghl_location_id: string;
  token_ciphertext: Uint8Array | null;
  token_iv: Uint8Array | null;
  token_auth_tag: Uint8Array | null;
  key_id: string;
  aad: string;
}

/** Why a stored ciphertext cannot be used. */
export type UnreadableReason = 'NO_CIPHERTEXT' | 'KEY_MISMATCH' | 'AAD_MISMATCH' | 'GCM_FAILED';

/**
 * Decrypts a stored credential. The AAD is rebuilt from the row's link_id and ghl_location_id, never taken from the
 * row's aad column; a stored aad that differs, a different key id or a failed GCM check all mean "unreadable".
 */
export function decryptToken(key: GhlKey, row: StoredCiphertext): { ok: true; token: AccessToken } | { ok: false; reason: UnreadableReason } {
  if (!row.token_ciphertext || !row.token_iv || !row.token_auth_tag) return { ok: false, reason: 'NO_CIPHERTEXT' };
  if (row.key_id !== key.keyId) return { ok: false, reason: 'KEY_MISMATCH' };
  const aad = credentialAad(row.link_id, row.ghl_location_id);
  if (row.aad !== aad) return { ok: false, reason: 'AAD_MISMATCH' };
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, Buffer.from(row.token_iv));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(row.token_auth_tag));
    const plain = Buffer.concat([decipher.update(Buffer.from(row.token_ciphertext)), decipher.final()]).toString('utf8');
    return { ok: true, token: new AccessToken(plain) };
  } catch {
    return { ok: false, reason: 'GCM_FAILED' };
  }
}

/**
 * A token in memory. It prints as [redacted] through JSON, String() and util.inspect, so it cannot reach a log or a
 * response by accident; reveal() is called only where the Authorization header is built and where it is encrypted.
 */
export class AccessToken {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  get fingerprint(): string {
    return tokenFingerprint(this.#value);
  }
  toJSON(): string {
    return '[redacted]';
  }
  toString(): string {
    return '[redacted]';
  }
  [inspect.custom](): string {
    return '[redacted]';
  }
}

/** Accepts a token typed by a person: 10 to 2000 visible characters, no whitespace or control characters. */
export function isWellFormedToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 10 && value.length <= 2000 && /^[\x21-\x7e]+$/.test(value);
}
