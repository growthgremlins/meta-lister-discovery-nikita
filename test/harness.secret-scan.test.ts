import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scanForSecrets } from './helpers/secret-scan.js';

const roots: string[] = [];
const newRoot = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-secret-scan-'));
  roots.push(dir);
  return dir;
};
const put = (root: string, rel: string, content: string | Buffer) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe('secret scan of logs and evidence', () => {
  it('finds planted secrets by pattern and by exact value, and says only where they are', () => {
    const root = newRoot();
    const planted = 'planted-known-secret-value-42';
    put(root, 'clean.log', '{"level":"info","msg":"signed in","password":"[redacted]","authorization":"[redacted]"}\n');
    put(root, 'worker-1.log', 'line one\n-----BEGIN PRIVATE KEY-----\n');
    put(root, 'events.jsonl', '{"step":"x"}\n{"cookie":"tm_sid=AbCdEfGh12345678"}\n');
    put(root, 'summary.md', '# run\nAuthorization: Bearer abcdefghijklmnop0123456789\n');
    put(root, 'nested/result.json', '{"seller_password":"hunter2-not-redacted"}');
    put(root, 'notes.txt', `the value ${planted} leaked\n`);
    put(root, 'screenshots/shot.png', Buffer.from(`PNG ${planted}`));
    put(root, 'worker-data/identity.json', '{"private_key_pem":"-----BEGIN PRIVATE KEY-----"}');
    put(root, 'worker-data/journal.db', 'tm_sid=AbCdEfGh12345678');
    put(root, 'worker-data/profiles/acc_x/Cookies.txt', 'tm_sid=AbCdEfGh12345678');
    // A second box in the same run keeps its own data in worker-data-<name>: also never evidence.
    put(root, 'worker-data-b/identity.json', '{"private_key_pem":"-----BEGIN PRIVATE KEY-----"}');
    put(root, 'worker-data-b/journal.db', 'tm_sid=AbCdEfGh12345678');
    put(root, 'worker-data-b/profiles/acc_y/Cookies.txt', 'tm_sid=AbCdEfGh12345678');
    // A look-alike folder name is not exempt.
    put(root, 'worker-database/identity.json', '{"private_key_pem":"-----BEGIN PRIVATE KEY-----"}');

    const findings = scanForSecrets(root, { knownSecrets: [planted] });

    expect(findings).toEqual([
      { file: 'events.jsonl', line: 2, kind: 'session-cookie' },
      { file: 'nested/result.json', line: 1, kind: 'password-field' },
      { file: 'notes.txt', line: 1, kind: 'known-secret' },
      { file: 'summary.md', line: 2, kind: 'bearer-token' },
      { file: 'worker-1.log', line: 2, kind: 'private-key' },
      { file: 'worker-database/identity.json', line: 1, kind: 'private-key' },
    ]);
    expect(JSON.stringify(findings)).not.toContain(planted);
  });

  it('finds a token known only by its stored hash, even without the word Bearer', () => {
    const root = newRoot();
    const token = randomBytes(32).toString('base64url'); // same shape as a device or staff token: 43 characters
    put(root, 'worker-2.log', `{"msg":"retrying","auth":"${token}"}\n{"msg":"ok","job_id":"job_0mw4vqeyd2100870235d4f602"}\n`);
    const findings = scanForSecrets(root, { knownSecretHashes: [createHash('sha256').update(token).digest('hex')] });
    expect(findings).toEqual([{ file: 'worker-2.log', line: 1, kind: 'bearer-token' }]);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it('reports nothing for a clean run folder', () => {
    const root = newRoot();
    put(root, 'worker-1.log', '{"msg":"job finished","outcome":"VERIFIED","password":"[redacted]"}\n');
    put(root, 'summary.md', '# Evidence run\n| E-lost-ack | lost reply | PASS |\n');
    const unrelatedHash = createHash('sha256').update('a-token-that-was-never-written').digest('hex');
    expect(scanForSecrets(root, { knownSecrets: ['some-secret-value'], knownSecretHashes: [unrelatedHash] })).toEqual([]);
  });
});
