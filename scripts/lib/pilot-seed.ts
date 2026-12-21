import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { AdminClient, ApiError, TestmarketControl, type Json } from './pilot-api.js';

/** A problem the operator can fix. The command line prints the message without a stack trace. */
export class SeedError extends Error {}

export const SeedEnvSchema = z
  .object({
    PILOT_CLOUD_URL: z.string().url(),
    PILOT_ADMIN_EMAIL: z.string().email(),
    PILOT_ADMIN_PASSWORD: z.string().min(1),
    PILOT_TENANT_NAME: z.string().min(1).max(120).default('Dreidas Pilot'),
    PILOT_DEALERSHIP_NAME: z.string().min(1).max(120).default('Pilot Dealership'),
    PILOT_TIMEZONE: z.string().min(1).max(64).optional(),
    PILOT_TENANT_ADMIN_EMAIL: z.string().email(),
    PILOT_TENANT_ADMIN_PASSWORD: z.string().min(10).max(200),
    PILOT_OPERATOR_EMAIL: z.string().email().optional(),
    PILOT_OPERATOR_PASSWORD: z.string().min(10).max(200).optional(),
    PILOT_DEVICE_NAME: z.string().min(1).max(80).default('g10-lot-box-1'),
    TESTMARKET_URL: z.string().url(),
    TESTMARKET_CONTROL_TOKEN: z.string().min(16),
    PILOT_TESTMARKET_USERS: z.string().min(1),
    PILOT_TESTMARKET_PASSWORD: z.string().min(10).max(200),
    PILOT_STATE_FILE: z.string().min(1),
    PILOT_TENANT_ID: z.string().min(1).optional(),
    PILOT_DEALERSHIP_ID: z.string().min(1).optional(),
  })
  .refine((e) => Boolean(e.PILOT_OPERATOR_EMAIL) === Boolean(e.PILOT_OPERATOR_PASSWORD), {
    message: 'set both PILOT_OPERATOR_EMAIL and PILOT_OPERATOR_PASSWORD, or neither',
    path: ['PILOT_OPERATOR_PASSWORD'],
  });
export type SeedEnv = z.infer<typeof SeedEnvSchema>;

export interface SeedState {
  cloud_url: string;
  tenant_id?: string;
  dealership_id?: string;
}

export interface SeedReport {
  tenant: { tenant_id: string; created: boolean };
  dealership: { dealership_id: string; created: boolean };
  staff: { email: string; role: string; result: 'created' | 'exists' }[];
  testmarketUsers: { username: string; result: 'created' | 'exists' }[];
  device: { device_id: string; name: string; last_seen_at: string | null } | null;
  pairingCode: { code: string; expires_at: string } | null;
  accounts: { account_id: string; external_handle: string; status: string; platform_base_url: string; created: boolean }[];
  warnings: string[];
}

/** "sam.seller:Sam Seller,riley.lot" -> usernames with display names (the username when none is given). */
export function parseTestmarketUsers(spec: string): { username: string; displayName: string }[] {
  const users = spec
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [username = '', displayName = ''] = entry.split(':').map((part) => part.trim());
      if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) throw new SeedError(`PILOT_TESTMARKET_USERS has a bad username: "${username}"`);
      return { username, displayName: displayName || username };
    });
  if (users.length === 0) throw new SeedError('PILOT_TESTMARKET_USERS lists no users');
  return users;
}

function readState(file: string): SeedState | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as SeedState) : null;
}

/** Ids only, never a password or token. Written atomically so a crash cannot leave half a file. */
function writeState(file: string, state: SeedState): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Brings the pilot to a known state and reports what it did. Safe to run again at any time: everything already there is
 * left alone, and a pairing code is only made while no box is paired (or when asked).
 */
export async function runPilotSeed(env: SeedEnv, opts: { newPairingCode?: boolean } = {}): Promise<SeedReport> {
  const cloudUrl = new URL(env.PILOT_CLOUD_URL).origin;
  const testmarketUrl = new URL(env.TESTMARKET_URL).origin;
  const users = parseTestmarketUsers(env.PILOT_TESTMARKET_USERS);
  const warnings: string[] = [];

  const admin = await AdminClient.login(cloudUrl, env.PILOT_ADMIN_EMAIL, env.PILOT_ADMIN_PASSWORD);
  if (!admin) throw new SeedError('The platform admin email or password is wrong (PILOT_ADMIN_EMAIL / PILOT_ADMIN_PASSWORD).');
  if (admin.role !== 'platform_admin') throw new SeedError(`${env.PILOT_ADMIN_EMAIL} is not a platform admin.`);

  const state: SeedState = { ...(readState(env.PILOT_STATE_FILE) ?? {}), cloud_url: cloudUrl };
  if (env.PILOT_TENANT_ID) state.tenant_id = env.PILOT_TENANT_ID;
  if (env.PILOT_DEALERSHIP_ID) state.dealership_id = env.PILOT_DEALERSHIP_ID;

  // 1. Tenant. The API cannot list tenants, so without the state file refuse rather than create a duplicate.
  let tenantId = state.tenant_id;
  let tenantCreated = false;
  if (!tenantId) {
    const existing = await AdminClient.login(cloudUrl, env.PILOT_TENANT_ADMIN_EMAIL, env.PILOT_TENANT_ADMIN_PASSWORD);
    if (existing) {
      throw new SeedError(
        `${env.PILOT_TENANT_ADMIN_EMAIL} already exists (tenant ${existing.tenantId}) but the seed state file ${env.PILOT_STATE_FILE} is missing. ` +
          'Restore that file from a backup, or set PILOT_TENANT_ID and PILOT_DEALERSHIP_ID to the existing ids and run again.',
      );
    }
    const tenant = await admin.call('POST', '/v1/admin/tenants', { name: env.PILOT_TENANT_NAME });
    tenantId = String(tenant.tenant_id);
    tenantCreated = true;
    state.tenant_id = tenantId;
    writeState(env.PILOT_STATE_FILE, state);
  }

  // 2. Dealership.
  let dealershipId = state.dealership_id;
  let dealershipCreated = false;
  if (!dealershipId) {
    const dealership = await admin.call('POST', '/v1/admin/dealerships', {
      tenant_id: tenantId,
      name: env.PILOT_DEALERSHIP_NAME,
      ...(env.PILOT_TIMEZONE ? { timezone: env.PILOT_TIMEZONE } : {}),
    });
    dealershipId = String(dealership.dealership_id);
    dealershipCreated = true;
    state.dealership_id = dealershipId;
    writeState(env.PILOT_STATE_FILE, state);
  }

  // 3. Staff users. Signing in proves a user exists with the password from the environment.
  const staffSpecs: { email: string; password: string; role: 'tenant_admin' | 'operator' }[] = [
    { email: env.PILOT_TENANT_ADMIN_EMAIL, password: env.PILOT_TENANT_ADMIN_PASSWORD, role: 'tenant_admin' },
  ];
  if (env.PILOT_OPERATOR_EMAIL && env.PILOT_OPERATOR_PASSWORD) {
    staffSpecs.push({ email: env.PILOT_OPERATOR_EMAIL, password: env.PILOT_OPERATOR_PASSWORD, role: 'operator' });
  }
  const staff: SeedReport['staff'] = [];
  for (const spec of staffSpecs) {
    const existing = await AdminClient.login(cloudUrl, spec.email, spec.password);
    if (existing) {
      if (existing.tenantId !== tenantId) throw new SeedError(`${spec.email} belongs to tenant ${existing.tenantId}, not the pilot tenant ${tenantId}.`);
      staff.push({ email: spec.email, role: existing.role, result: 'exists' });
      continue;
    }
    try {
      await admin.call('POST', '/v1/admin/staff', { tenant_id: tenantId, email: spec.email, role: spec.role, password: spec.password });
    } catch (err) {
      if (err instanceof ApiError && err.status >= 500) {
        throw new SeedError(`Could not create ${spec.email}. If that user already exists with another password, put the right password in the environment and run again.`);
      }
      throw err;
    }
    staff.push({ email: spec.email, role: spec.role, result: 'created' });
  }

  // 4. testmarket TEST users (owned test app; these are not real salesperson logins).
  const tm = new TestmarketControl(testmarketUrl, env.TESTMARKET_CONTROL_TOKEN);
  const testmarketUsers: SeedReport['testmarketUsers'] = [];
  for (const user of users) {
    testmarketUsers.push({ username: user.username, result: await tm.ensureUser(user.username, env.PILOT_TESTMARKET_PASSWORD, user.displayName) });
  }

  // 5. The box: a pairing code while none is paired; accounts once one is.
  const devices = (await admin.call('GET', '/v1/admin/devices')) as Json[];
  const paired = devices.find((d) => d.dealership_id === dealershipId && d.status === 'ACTIVE');
  const device: SeedReport['device'] = paired ? { device_id: paired.device_id, name: paired.name, last_seen_at: paired.last_seen_at ?? null } : null;
  const pairingCode: SeedReport['pairingCode'] =
    !device || opts.newPairingCode ? await admin.call('POST', '/v1/admin/pairing-codes', { dealership_id: dealershipId, device_name: env.PILOT_DEVICE_NAME }) : null;

  const accounts: SeedReport['accounts'] = [];
  if (device) {
    const existing = (await admin.call('GET', '/v1/admin/accounts')) as Json[];
    for (const user of users) {
      const found = existing.find((a) => a.device_id === device.device_id && a.platform === 'testmarket' && a.external_handle === user.username && a.status !== 'DISABLED');
      if (found) {
        if (found.platform_base_url !== testmarketUrl) {
          warnings.push(
            `Account ${found.account_id} (${user.username}) points at ${found.platform_base_url}, not ${testmarketUrl}. Accounts cannot be moved; see "When the PC's address changes" in docs/ops/PILOT_CLOUD.md.`,
          );
        }
        accounts.push({ account_id: found.account_id, external_handle: user.username, status: found.status, platform_base_url: found.platform_base_url, created: false });
        continue;
      }
      const created = await admin.call('POST', '/v1/admin/accounts', {
        device_id: device.device_id,
        display_name: user.displayName,
        platform: 'testmarket',
        platform_base_url: testmarketUrl,
        external_handle: user.username,
      });
      accounts.push({ account_id: created.account_id, external_handle: user.username, status: created.status, platform_base_url: testmarketUrl, created: true });
    }
  }

  writeState(env.PILOT_STATE_FILE, state);
  return {
    tenant: { tenant_id: tenantId, created: tenantCreated },
    dealership: { dealership_id: dealershipId, created: dealershipCreated },
    staff,
    testmarketUsers,
    device,
    pairingCode,
    accounts,
    warnings,
  };
}
