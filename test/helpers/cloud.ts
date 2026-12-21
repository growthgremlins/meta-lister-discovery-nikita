import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { openDb, type Db } from '../../src/cloud/db/db.js';
import { runMigrations } from '../../src/cloud/db/migrate.js';
import { defaultConfig, type Cloud, type CloudConfig, type DevicePrincipal, type StaffPrincipal } from '../../src/cloud/context.js';
import { createAccount, setAccountReady } from '../../src/cloud/services/accounts.js';
import { createPairingCode, pairDevice } from '../../src/cloud/services/devices.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../../src/cloud/services/tenancy.js';
import { createVehicle } from '../../src/cloud/services/vehicles.js';
import { generateEd25519, type KeyPairPem } from '../../src/shared/crypto.js';
import { solidPng } from './png.js';

export interface TestCloud {
  cloud: Cloud;
  admin: StaffPrincipal;
  tenantId: string;
  dealershipId: string;
  close(): Promise<void>;
}

/** One throwaway database for a test file. */
export interface TestDb {
  db: Db;
  /** The Postgres database created for this call; null on PGlite. */
  databaseName: string | null;
  close(): Promise<void>;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Admin URL of a throwaway Postgres server on this machine. Unset means: use in-memory PGlite. */
export function testDatabaseUrl(): string | undefined {
  const value = process.env['TEST_DATABASE_URL']?.trim();
  return value ? value : undefined;
}

/** The tests create and drop whole databases, so only a server on this machine is accepted. Never prints the URL. */
export function assertLocalTestServer(adminUrl: string): void {
  let host: string;
  try {
    host = new URL(adminUrl).hostname.toLowerCase();
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL. Expected the form postgres://user:password@localhost:5432/postgres');
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `TEST_DATABASE_URL may only name a Postgres server on this machine (localhost, 127.0.0.1 or ::1), because the tests create and drop databases on it. Refusing host "${host}".`,
    );
  }
}

/** The same server, user and options as adminUrl, pointed at another database. */
export function testDatabaseUrlFor(adminUrl: string, databaseName: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

/**
 * A fresh, empty database. Default: in-memory PGlite. With TEST_DATABASE_URL: a new database on that server, opened
 * through the production path openDb({ kind: 'pg' }) and dropped again by close().
 */
export async function openTestDb(): Promise<TestDb> {
  const adminUrl = testDatabaseUrl();
  if (!adminUrl) {
    const db = await openDb({ kind: 'pglite' });
    return { db, databaseName: null, close: () => db.close() };
  }
  assertLocalTestServer(adminUrl);
  // Letters, digits and underscores only, so it is safe inside CREATE/DROP DATABASE (names cannot be query parameters).
  const databaseName = `meta_lister_test_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  await adminCommand(adminUrl, `CREATE DATABASE ${databaseName}`);
  const db = await openDb({ kind: 'pg', connectionString: testDatabaseUrlFor(adminUrl, databaseName) });
  let closed = false;
  return {
    db,
    databaseName,
    close: async () => {
      if (closed) return;
      closed = true;
      await db.close();
      await adminCommand(adminUrl, `DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    },
  };
}

async function adminCommand(adminUrl: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function openTestCloud(overrides: Partial<CloudConfig> = {}): Promise<TestCloud> {
  const testDb = await openTestDb();
  const db = testDb.db;
  await runMigrations(db);
  const cloud: Cloud = { db, config: defaultConfig(generateEd25519(), overrides) };
  const tenant = await createTenant(cloud, 'Test Tenant A');
  const dealership = await createDealership(cloud, tenant.tenant_id, 'Test Motors A');
  const user = await createStaffUser(cloud, { tenantId: null, email: 'ops@dreidas.test', role: 'platform_admin', password: 'admin-pass-1' });
  return {
    cloud,
    admin: principalForUser(user),
    tenantId: tenant.tenant_id,
    dealershipId: dealership.dealership_id,
    close: () => testDb.close(),
  };
}

let deviceCounter = 0;

export async function pairTestDevice(
  t: TestCloud,
  dealershipId = t.dealershipId,
): Promise<{ device: DevicePrincipal; keys: KeyPairPem }> {
  const keys = generateEd25519();
  const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId, deviceName: `box-${++deviceCounter}` });
  const paired = await pairDevice(t.cloud, { code, publicKeyPem: keys.publicKeyPem, agentVersion: 'test' });
  return {
    keys,
    device: { kind: 'device', deviceId: paired.device_id, tenantId: paired.tenant_id, dealershipId: paired.dealership_id },
  };
}

export async function addTestAccount(t: TestCloud, device: DevicePrincipal, handle = `seller${++deviceCounter}`) {
  const account = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Sam Seller',
    platform: 'testmarket',
    platformBaseUrl: 'http://127.0.0.1:1',
    externalHandle: handle,
  });
  return setAccountReady(t.cloud, t.admin, account.account_id);
}

let vinCounter = 100000;

export async function addTestVehicle(t: TestCloud, dealershipId = t.dealershipId) {
  return createVehicle(t.cloud, t.admin, {
    dealershipId,
    vin: `1M8GDM9AXKP${String(++vinCounter).padStart(6, '0')}`,
    stockNumber: `T${vinCounter}`,
    year: 2021,
    make: 'Toyota',
    model: 'Camry',
    trim: 'SE',
    mileage: 42115,
    priceCents: 2_399_500,
    description: 'One owner. Dealer-supplied description.',
    photos: [{ contentType: 'image/png', bytes: solidPng(8, 6, [200, 30, 30]) }],
  });
}
