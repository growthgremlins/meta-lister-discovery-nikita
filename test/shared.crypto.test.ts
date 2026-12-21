import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  generateEd25519,
  hashPassword,
  isEd25519PublicKeyPem,
  randomToken,
  sha256Hex,
  signB64,
  verifyB64,
  verifyPassword,
} from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';

describe('canonicalJson', () => {
  it('gives the same text for the same data in a different key order', () => {
    const a = { b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } };
    const b = { a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(sha256Hex(canonicalJson(a))).toBe(sha256Hex(canonicalJson(b)));
  });

  it('drops undefined fields the way JSON.stringify does', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe('ed25519 signatures', () => {
  it('verifies a signature made with the matching private key', () => {
    const k = generateEd25519();
    const sig = signB64(k.privateKeyPem, 'lease:job_1:1');
    expect(verifyB64(k.publicKeyPem, 'lease:job_1:1', sig)).toBe(true);
  });

  it('rejects tampered text and a different key', () => {
    const k = generateEd25519();
    const other = generateEd25519();
    const sig = signB64(k.privateKeyPem, 'lease:job_1:1');
    expect(verifyB64(k.publicKeyPem, 'lease:job_1:2', sig)).toBe(false);
    expect(verifyB64(other.publicKeyPem, 'lease:job_1:1', sig)).toBe(false);
    expect(verifyB64(k.publicKeyPem, 'lease:job_1:1', 'not-base64-signature')).toBe(false);
  });

  it('recognises an Ed25519 public key and refuses anything else', () => {
    expect(isEd25519PublicKeyPem(generateEd25519().publicKeyPem)).toBe(true);
    expect(isEd25519PublicKeyPem('-----BEGIN PUBLIC KEY-----\nnope\n-----END PUBLIC KEY-----')).toBe(false);
  });
});

describe('passwords', () => {
  it('accepts only the original password and never stores it in plain text', () => {
    const stored = hashPassword('correct horse');
    expect(stored).not.toContain('correct horse');
    expect(verifyPassword('correct horse', stored)).toBe(true);
    expect(verifyPassword('wrong horse', stored)).toBe(false);
    expect(verifyPassword('correct horse', 'garbage')).toBe(false);
  });
});

describe('ids and tokens', () => {
  it('makes unique, path-safe ids with the given prefix', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newId('job')));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(/^job_[a-z0-9]+$/);
  });

  it('makes long random tokens', () => {
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
    expect(randomToken()).not.toBe(randomToken());
  });
});
