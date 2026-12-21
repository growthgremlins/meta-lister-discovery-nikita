import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * The pil-4a admin commands end to end: the CLI as its own process against a local cloud on PGlite (SIMULATED: the
 * pilot account is a database row; nothing talks to Facebook). The cloud runs with one account's Facebook posting
 * switched on (D47, the database switch that replaced META_LISTER_PILOT_FACEBOOK_ACCOUNTS) and
 * META_LISTER_PILOT_UNATTENDED=enabled.
 */

const execFileAsync = promisify(execFile);
const CLI = path.resolve('ops/tools/meta-lister-admin.mjs');
const ADMIN = { email: 'ops@dreidas.test', password: 'admin-pass-1' }; // created by openTestCloud (test data)

let t: TestCloud;
let server: CloudServer;
let token: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const fullEnv: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url, ...env };
  if (!('META_LISTER_ADMIN_TOKEN' in env)) delete fullEnv['META_LISTER_ADMIN_TOKEN'];
  if (!('META_LISTER_ADMIN_PASSWORD' in env)) delete fullEnv['META_LISTER_ADMIN_PASSWORD'];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env: fullEnv, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const run = (args: string[]) => cli(args, { META_LISTER_ADMIN_TOKEN: token });

describe('meta-lister-admin pilot-assign, pilot-unassign and pilot-policy', () => {
  it('assigns, shows, sets the limits, turns unattended on and off, and ends the assignment', async () => {
    const login = await cli(['login', '--email', ADMIN.email], { META_LISTER_ADMIN_PASSWORD: ADMIN.password });
    expect(login.code, login.stderr).toBe(0);
    token = login.stdout.trim();

    const { device } = await pairTestDevice(t);
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Pilot Seller',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'pilot4.cli.seller',
    });
    const account = await setAccountReady(t.cloud, t.admin, created.account_id);
    const accountId = account['account_id'] as string;
    await setFacebookPostingList(t.cloud, [accountId]);
    t.cloud.config.pilotUnattended = true;
    const vehicle = await addTestVehicle(t);

    const assigned = await run(['pilot-assign', '--account', accountId, '--vehicle', vehicle.vehicle_id, '--note', 'first car']);
    expect(assigned.code, assigned.stderr).toBe(0);
    const assignment = JSON.parse(assigned.stdout).assignment;
    expect(assignment).toMatchObject({ status: 'ACTIVE', account_id: accountId, vehicle_id: vehicle.vehicle_id });

    const shown = await run(['pilot-policy', 'show', '--account', accountId]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ mode: 'SUPERVISED', unattended_effective: false, assignments: [expect.objectContaining({ assignment_id: assignment.assignment_id })] });

    const set = await run([
      'pilot-policy', 'set', '--account', accountId,
      '--kinds', 'CREATE_LISTING,SEND_REPLY',
      '--ramp', '[{"CREATE_LISTING":1},{"CREATE_LISTING":2,"SEND_REPLY":5}]',
      '--replies-per-hour', '3',
      '--active-hours', '08:30-19:00',
    ]);
    expect(set.code, set.stderr).toBe(0);
    expect(JSON.parse(set.stdout)).toMatchObject({
      allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
      daily_ramp: [{ CREATE_LISTING: 1 }, { CREATE_LISTING: 2, SEND_REPLY: 5 }],
      replies_per_hour: 3,
      active_hours: '08:30-19:00',
    });

    const badRamp = await run(['pilot-policy', 'set', '--account', accountId, '--ramp', 'not json']);
    expect(badRamp.code).toBe(2);
    const noRef = await run(['pilot-policy', 'unattended-on', '--account', accountId]);
    expect(noRef.code).toBe(2);
    expect(noRef.stderr).toContain('missing --acceptance-ref');
    const badAction = await run(['pilot-policy', 'enable', '--account', accountId]);
    expect(badAction.code).toBe(2);

    const on = await run(['pilot-policy', 'unattended-on', '--account', accountId, '--acceptance-ref', 'pil-4a acceptance (SIMULATED)']);
    expect(on.code, on.stderr).toBe(0);
    expect(JSON.parse(on.stdout)).toMatchObject({ mode: 'UNATTENDED', unattended_effective: true, acceptance_ref: 'pil-4a acceptance (SIMULATED)' });
    const off = await run(['pilot-policy', 'unattended-off', '--account', accountId, '--reason', 'end of test']);
    expect(off.code, off.stderr).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({ mode: 'SUPERVISED', unattended_effective: false });

    const ended = await run(['pilot-unassign', '--id', assignment.assignment_id, '--note', 'done']);
    expect(ended.code, ended.stderr).toBe(0);
    expect(JSON.parse(ended.stdout)).toMatchObject({ status: 'ENDED' });
    const again = await run(['pilot-unassign', '--id', assignment.assignment_id]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('409 ASSIGNMENT_NOT_ACTIVE');

    for (const r of [assigned, shown, set, on, off, ended]) expect(`${r.stdout}${r.stderr}`).not.toContain(ADMIN.password);
  }, 120_000);
});
