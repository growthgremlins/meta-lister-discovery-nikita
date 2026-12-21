// What this proves (task rel-2-upgrade-migration-compat). TESTMARKET data, PGlite by default and real Postgres under
// npm run test:pg; no real host is touched.
//
// A database as release 6f6b6ea left it (the image cloudhost runs: migrations 0001 and 0002, recorded by that
// release's migrate.ts) upgrades FORWARD with today's runMigrations: every migration that src/cloud/db/migrate.ts lists
// after 0002 applies (the list is read from migrate.ts, so a new migration joins the check by itself), once and in
// order, every row the old release wrote keeps its values, pairing codes get ids, the paired device still signs in and
// claims work, an UNKNOWN job is never handed out, and the HTTP server answers protocol version 1.
//
// It does not prove a downgrade. These migrations have no down steps, and 6f6b6ea's code was never tested on the new
// schema. Rolling back is restoring the backup taken before the upgrade (task rel-1), never running old code on the
// new schema.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, type Cloud, type DevicePrincipal } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { authenticateDevice, issueChallenge, issueDeviceToken } from '../src/cloud/services/devices.js';
import { deviceAuthText } from '../src/shared/signing.js';
import { claimJob, reapExpiredLeases } from '../src/cloud/services/jobs.js';
import { staffLogin } from '../src/cloud/services/tenancy.js';
import { generateEd25519, hashPassword, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { sql as oldInit } from './fixtures/schema-6f6b6ea/0001_init.js';
import { sql as oldEnrollment } from './fixtures/schema-6f6b6ea/0002_enrollment.js';
import { openTestDb, type TestDb } from './helpers/cloud.js';

// sha256 of the SQL text of src/cloud/migrations/0001_init.ts and 0002_enrollment.ts at commit 6f6b6ea, taken from
// git show when the fixture was made. CI clones shallowly, so the test never reads git itself.
const PINNED_6F6B6EA_SQL_SHA256 = {
  '0001_init': '8374015ee0b24a0dc34b3c83c9bd35196d85b0bcc0d839a68bd44358f930dba4',
  '0002_enrollment': '0a9ebd5399376a4e7ca31ba7a6e8491e201f41a4c03257649f65aa4b1f8ac0fb',
};
const OLD_MIGRATIONS = [
  { id: '0001_init', sql: oldInit },
  { id: '0002_enrollment', sql: oldEnrollment },
];
const OLD_IDS = OLD_MIGRATIONS.map((m) => m.id);
/** Today's upgrade from 6f6b6ea: every migration migrate.ts lists after 0002, in its order (never a hard-coded list). */
const UPGRADE = MIGRATIONS.slice(OLD_IDS.length).map((m) => m.id);
/** Migrations that existed when this test was written; each must still be in the upgrade, in this order. */
const AT_LEAST = [
  '0010_inventory', '0011_inventory_sync', '0012_listing_plans', '0013_pairing_code_id', '0014_listing_approval', '0020_ghl',
];

const TENANT = 'ten_6f6b6ea0000000000000001';
const DEVICE = 'dev_6f6b6ea0000000000000001';
const ACCOUNT_SAM = 'acc_6f6b6ea0000000000000001';
const ACCOUNT_RILEY = 'acc_6f6b6ea0000000000000002';
const JOB_UNKNOWN = 'job_6f6b6ea0000000000000003';
const JOB_BEHIND_UNKNOWN = 'job_6f6b6ea0000000000000004';
const JOB_INBOX = 'job_6f6b6ea0000000000000006';
const STAFF_PASSWORD = 'upgrade-test-pass-1';
const OLD_DEVICE_TOKEN = 'synthetic-device-token-6f6b6ea';

/** Every table 6f6b6ea created; each one gets seed rows. */
const OLD_TABLES = [
  'tenants', 'dealerships', 'staff_users', 'staff_tokens', 'devices', 'pairing_codes', 'device_challenges', 'device_tokens',
  'accounts', 'vehicles', 'vehicle_photos', 'listings', 'business_operations', 'jobs', 'job_events', 'messages', 'leads',
  'audit_events', 'enrollment_sessions',
];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** 6f6b6ea's runMigrations (src/cloud/db/migrate.ts at that commit) with that release's two migrations. */
async function migrateLike6f6b6ea(db: Db): Promise<string[]> {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const applied: string[] = [];
  for (const migration of OLD_MIGRATIONS) {
    const done = await db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(7314001)');
      if (await tx.one('SELECT id FROM schema_migrations WHERE id = $1', [migration.id])) return false;
      await tx.exec(migration.sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      return true;
    });
    if (done) applied.push(migration.id);
  }
  return applied;
}

type Snapshot = Record<string, Record<string, unknown>[]>;

/** Every row of every old table as JSON, in a stable order. */
async function snapshot(db: Db): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const table of OLD_TABLES) {
    const rows = await db.query<{ r: Record<string, unknown> }>(`SELECT to_jsonb(t) AS r FROM ${table} t`);
    out[table] = rows.map((row) => row.r).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return out;
}

/** The same rows read after the upgrade, keeping only the columns the old schema had. */
function onlyOldColumns(after: Snapshot, before: Snapshot): Snapshot {
  const out: Snapshot = {};
  for (const table of OLD_TABLES) {
    const columns = Object.keys(before[table]![0] ?? {});
    out[table] = after[table]!
      .map((row) => Object.fromEntries(columns.map((c) => [c, row[c]])))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return out;
}

let testDb: TestDb;
let db: Db;
let cloud: Cloud;
let deviceKeys: KeyPairPem;
let before: Snapshot;
let firstRun: string[];
let secondRun: string[];

beforeAll(async () => {
  testDb = await openTestDb();
  db = testDb.db;
  expect(await migrateLike6f6b6ea(db)).toEqual(['0001_init', '0002_enrollment']);
  deviceKeys = generateEd25519();
  const seed = readFileSync(fileURLToPath(new URL('./fixtures/schema-6f6b6ea/seed.sql', import.meta.url)), 'utf8')
    .replaceAll('{{DEVICE_PUBLIC_KEY_PEM}}', literal(deviceKeys.publicKeyPem))
    .replaceAll('{{STAFF_PASSWORD_HASH}}', literal(hashPassword(STAFF_PASSWORD)));
  await db.exec(seed);
  before = await snapshot(db);
  firstRun = await runMigrations(db);
  secondRun = await runMigrations(db);
  cloud = { db, config: defaultConfig(generateEd25519()) };
});

afterAll(async () => {
  await testDb?.close();
});

describe('the 6f6b6ea fixture', () => {
  it('is the SQL of 0001 and 0002 exactly as at 6f6b6ea', () => {
    expect(sha256(oldInit)).toBe(PINNED_6F6B6EA_SQL_SHA256['0001_init']);
    expect(sha256(oldEnrollment)).toBe(PINNED_6F6B6EA_SQL_SHA256['0002_enrollment']);
  });

  it('seeds rows into every table the old release had', () => {
    for (const table of OLD_TABLES) expect(before[table]!.length, table).toBeGreaterThan(0);
    expect(before['pairing_codes']![0]).not.toHaveProperty('id');
    expect(before['jobs']!.map((j) => j['state']).sort()).toEqual(['FAILED', 'QUEUED', 'QUEUED', 'UNKNOWN', 'VERIFIED', 'VERIFIED', 'VERIFIED']);
  });
});

describe('upgrading a 6f6b6ea database with today\'s migrate', () => {
  it('builds its expected list from migrate.ts: 0001 and 0002 first, then at least 0010-0014 and 0020_ghl', () => {
    expect(MIGRATIONS.slice(0, OLD_IDS.length).map((m) => m.id)).toEqual(OLD_IDS);
    expect(UPGRADE.filter((id) => AT_LEAST.includes(id))).toEqual(AT_LEAST);
    expect(new Set(UPGRADE).size).toBe(UPGRADE.length);
  });

  it('applies every migration migrate.ts lists after 0002, once, in order, and nothing on a second run', async () => {
    expect(firstRun).toEqual(UPGRADE);
    expect(secondRun).toEqual([]);
    const recorded = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(recorded.map((r) => r.id).sort()).toEqual([...OLD_IDS, ...UPGRADE].sort());
  });

  it('keeps every seeded row with its values', async () => {
    const after = await snapshot(db);
    expect(onlyOldColumns(after, before)).toEqual(before);
  });

  it('gives every pairing code its own id', async () => {
    const codes = await db.query<{ id: string }>('SELECT id FROM pairing_codes');
    expect(codes).toHaveLength(4);
    for (const code of codes) expect(code.id).toMatch(/^pc_[0-9a-f]{32}$/);
    expect(new Set(codes.map((c) => c.id)).size).toBe(4);
  });

  it('keeps old photos current: none is retired and each position is still taken once', async () => {
    const photos = await db.query<{ n: number; retired: number }>(
      'SELECT count(*)::int AS n, count(retired_at)::int AS retired FROM vehicle_photos',
    );
    expect(photos[0]).toEqual({ n: 5, retired: 0 });
  });
});

describe('the paired device after the upgrade', () => {
  let device: DevicePrincipal;

  it('still authenticates: a token the old release issued, and a new signed challenge', async () => {
    expect(await authenticateDevice(cloud, OLD_DEVICE_TOKEN)).toEqual({
      kind: 'device', deviceId: DEVICE, tenantId: TENANT, dealershipId: 'dlr_6f6b6ea0000000000000001',
    });
    const { nonce } = await issueChallenge(cloud, DEVICE);
    const { token } = await issueDeviceToken(cloud, {
      deviceId: DEVICE,
      nonce,
      signature: signB64(deviceKeys.privateKeyPem, deviceAuthText(DEVICE, nonce)),
    });
    const principal = await authenticateDevice(cloud, token);
    expect(principal?.deviceId).toBe(DEVICE);
    device = principal!;
  });

  it('claims the queued inbox sync, and never the job behind the UNKNOWN one', async () => {
    const claimed = await claimJob(cloud, device);
    expect(claimed?.job_id).toBe(JOB_INBOX);
    expect(claimed?.account_id).toBe(ACCOUNT_RILEY);
    expect(claimed?.attempt_no).toBe(1);
    // Riley is now busy; Sam's only queued job waits behind the UNKNOWN update of the same listing.
    expect(await claimJob(cloud, device)).toBeNull();
    expect(await claimJob(cloud, device, { availableAccountIds: [ACCOUNT_SAM] })).toBeNull();
    expect(await reapExpiredLeases(cloud)).toEqual({ requeued: 0, failed: 0, unknown: 0 });
  });

  it('leaves the UNKNOWN job UNKNOWN and its operation IN_DOUBT', async () => {
    const job = await db.one('SELECT state, attempt_no, lease_expires_at FROM jobs WHERE job_id = $1', [JOB_UNKNOWN]);
    expect(job).toEqual({ state: 'UNKNOWN', attempt_no: 1, lease_expires_at: null });
    const behind = await db.one('SELECT state, attempt_no FROM jobs WHERE job_id = $1', [JOB_BEHIND_UNKNOWN]);
    expect(behind).toEqual({ state: 'QUEUED', attempt_no: 0 });
    const op = await db.one("SELECT state FROM business_operations WHERE operation_id = 'op_6f6b6ea0000000000000003'");
    expect(op).toEqual({ state: 'IN_DOUBT' });
    const handedOut = await db.query("SELECT 1 FROM audit_events WHERE action = 'JOB_CLAIMED' AND target = $1 AND at > now() - interval '1 hour'", [JOB_UNKNOWN]);
    expect(handedOut).toEqual([]);
  });

  it('staff from the old release still sign in', async () => {
    const login = await staffLogin(cloud, 'manager@upgrade-motors.test', STAFF_PASSWORD);
    expect(login?.principal).toMatchObject({ userId: 'usr_6f6b6ea0000000000000002', tenantId: TENANT, role: 'tenant_admin' });
  });
});

describe('the cloud HTTP server on the migrated database', () => {
  let server: CloudServer;

  beforeAll(async () => {
    server = await startCloudServer({ cloud, port: 0, host: '127.0.0.1', reaperIntervalMs: 0 });
  });

  afterAll(async () => {
    await server?.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), ...headers },
      body: JSON.stringify(body),
    });

  it('answers the device API on protocol version 1 and refuses another version', async () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect((await post('/v1/device/auth/challenge', { device_id: DEVICE }, { [PROTOCOL_HEADER]: '2' })).status).toBe(426);

    const challenge = await post('/v1/device/auth/challenge', { device_id: DEVICE });
    expect(challenge.status).toBe(200);
    const { nonce } = (await challenge.json()) as { nonce: string };
    const tokenRes = await post('/v1/device/auth/token', {
      device_id: DEVICE,
      nonce,
      signature: signB64(deviceKeys.privateKeyPem, deviceAuthText(DEVICE, nonce)),
    });
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };

    // What the G10's 0.1.0-6f6b6ea worker sends: a protocol 1 heartbeat.
    const heartbeat = await post(
      '/v1/device/heartbeat',
      { agent_version: '0.1.0-6f6b6ea', protocol_version: 1, accounts: [] },
      { authorization: `Bearer ${token}` },
    );
    expect(heartbeat.status).toBe(200);
    const body = (await heartbeat.json()) as { accounts: { account_id: string; status: string }[] };
    expect(body.accounts.map((a) => [a.account_id, a.status])).toEqual([
      [ACCOUNT_SAM, 'READY'],
      [ACCOUNT_RILEY, 'READY'],
    ]);

    // Riley's inbox sync is still claimed, and Sam's job stays behind the UNKNOWN one, over HTTP too.
    const claim = await post('/v1/device/jobs/claim', {}, { authorization: `Bearer ${token}` });
    expect(claim.status).toBe(200);
    expect(await claim.json()).toEqual({ job: null });
  });
});
