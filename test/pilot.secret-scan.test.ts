import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, type Cloud } from '../src/cloud/context.js';
import { openDb } from '../src/cloud/db/db.js';
import { runMigrations } from '../src/cloud/db/migrate.js';
import { createStaffUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { generateEd25519 } from '../src/shared/crypto.js';
import { cleanEnv } from './helpers/entrypoints.js';

const execFileAsync = promisify(execFile);
const CONTROL_TOKEN = 'scan-test-control-token-not-secret-0123456789'; // TEST data
const SESSION_ID = 'abcdefghijklmnop1234'; // TEST data: a tm_sid cookie value
let backup: string;
let staffToken: string;

beforeAll(async () => {
  // A stand-in for a pilot backup: the cloud's PGlite folder with one staff token issued (only its sha256 is stored).
  backup = mkdtempSync(path.join(tmpdir(), 'meta-lister-scan-backup-'));
  const db = await openDb({ kind: 'pglite', dataDir: path.join(backup, 'pglite') });
  try {
    await runMigrations(db);
    const cloud: Cloud = { db, config: defaultConfig(generateEd25519()) };
    await createStaffUser(cloud, { tenantId: null, email: 'scan@dreidas.test', role: 'platform_admin', password: 'scan-test-password-1' });
    staffToken = (await staffLogin(cloud, 'scan@dreidas.test', 'scan-test-password-1'))!.token;
  } finally {
    await db.close();
  }
}, 60_000);

async function scan(...folders: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/pilot-secret-scan.ts', '--backup', backup, ...folders], {
      env: cleanEnv({ TESTMARKET_CONTROL_TOKEN: CONTROL_TOKEN }),
      timeout: 60_000,
    });
    return { code: 0, out: stdout };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

describe('scripts/pilot-secret-scan.ts', () => {
  it('finds a planted control token, a token the cloud issued and a tm_sid value, and never prints them', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-scan-dirty-'));
    writeFileSync(path.join(dir, 'a.log'), `{"msg":"oops","value":"${CONTROL_TOKEN}"}\n`);
    writeFileSync(path.join(dir, 'b.log'), `line one\nthe header was ${staffToken}\n`);
    writeFileSync(path.join(dir, 'c.txt'), `Cookie: tm_sid=${SESSION_ID}; Path=/\n`);
    const r = await scan(dir);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/a\.log:1\s+known-secret/);
    expect(r.out).toMatch(/b\.log:2\s+bearer-token/);
    expect(r.out).toMatch(/c\.txt:1\s+session-cookie/);
    expect(r.out).toMatch(/^3 findings$/m);
    for (const secret of [CONTROL_TOKEN, staffToken, SESSION_ID]) expect(r.out.includes(secret)).toBe(false);
  }, 60_000);

  it('passes a clean folder', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-scan-clean-'));
    mkdirSync(path.join(dir, 'screenshots'));
    writeFileSync(path.join(dir, 'summary.md'), '# Evidence\nEverything here is testmarket only.\n');
    const r = await scan(dir);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('no secrets found in 1 folders');
  }, 60_000);
});
