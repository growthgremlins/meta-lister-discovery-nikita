import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ghlKeyFromBase64 } from '../src/cloud/ghl/crypto.js';
import { createGhl } from '../src/cloud/ghl/runtime.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pairDevice } from '../src/cloud/services/devices.js';
import { generateEd25519 } from '../src/shared/crypto.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, type TestCloud } from './helpers/cloud.js';
import { startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const execFileAsync = promisify(execFile);
const CLI = path.resolve('ops/tools/meta-lister-admin.mjs');
const ADMIN = { email: 'ops@dreidas.test', password: 'admin-pass-1' }; // created by openTestCloud (test data)

let t: TestCloud;
let server: CloudServer;
let fake: FakeGhl;
let tmpDir: string;

beforeAll(async () => {
  t = await openTestCloud();
  // SIMULATED: the cloud's GHL client talks to the local fake GHL, never to a real GHL location.
  fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100_000 });
  t.cloud.ghl = createGhl(t.cloud.db, {
    key: ghlKeyFromBase64(randomBytes(32).toString('base64')),
    simulatorBaseUrl: fake.url,
    client: { readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 } },
  });
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'admin-cli-'));
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await fake?.close();
  await t?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** Runs the CLI as its own process. Async on purpose: this process must keep serving the cloud meanwhile. */
async function cli(args: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const fullEnv: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url };
  delete fullEnv['META_LISTER_ADMIN_TOKEN'];
  delete fullEnv['META_LISTER_ADMIN_PASSWORD'];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete fullEnv[key];
    else fullEnv[key] = value;
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env: fullEnv, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

async function login(): Promise<string> {
  const r = await cli(['login', '--email', ADMIN.email], { META_LISTER_ADMIN_PASSWORD: ADMIN.password });
  expect(r.code, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe('ops/tools/meta-lister-admin.mjs', () => {
  it('login prints only a working token and never echoes the password', async () => {
    const r = await cli(['login', '--email', ADMIN.email], { META_LISTER_ADMIN_PASSWORD: ADMIN.password });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
    expect(r.stderr).toContain(`signed in as ${ADMIN.email} (platform_admin)`);
    expect(r.stdout + r.stderr).not.toContain(ADMIN.password);
    const devices = await cli(['devices'], { META_LISTER_ADMIN_TOKEN: r.stdout.trim() });
    expect(devices.code, devices.stderr).toBe(0);
    expect(JSON.parse(devices.stdout)).toEqual([]);
  });

  it('login reports the cloud refusal and says how to give the password without a terminal', async () => {
    const wrong = await cli(['login', '--email', ADMIN.email], { META_LISTER_ADMIN_PASSWORD: 'not-the-password' });
    expect(wrong.code).toBe(1);
    expect(wrong.stdout).toBe('');
    expect(wrong.stderr).toContain('401 WRONG_EMAIL_OR_PASSWORD');
    const noTerminal = await cli(['login', '--email', ADMIN.email]);
    expect(noTerminal.code).toBe(2);
    expect(noTerminal.stderr).toContain('set META_LISTER_ADMIN_PASSWORD');
  });

  it('other commands need a token, and unknown commands show the usage', async () => {
    const noToken = await cli(['devices']);
    expect(noToken.code).toBe(2);
    expect(noToken.stderr).toContain('set META_LISTER_ADMIN_TOKEN');
    const unknown = await cli(['launch-rockets'], { META_LISTER_ADMIN_TOKEN: 'x' });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('unknown command "launch-rockets"');
    expect(unknown.stderr).toContain('Usage: node ops/tools/meta-lister-admin.mjs');
  });

  it('add-account refuses real platform addresses and anything that is not an http(s) address, before calling the cloud', async () => {
    const base = ['add-account', '--device', 'dev_x', '--name', 'x', '--handle', 'x'];
    for (const url of ['https://www.facebook.com/marketplace', 'https://m.facebook.com.', 'https://www.messenger.com']) {
      const r = await cli([...base, '--base-url', url], { META_LISTER_ADMIN_TOKEN: 'x' });
      expect(r.code, url).toBe(2);
      expect(r.stderr, url).toContain('is a real platform');
    }
    const notWeb = await cli([...base, '--base-url', 'file:///etc/passwd'], { META_LISTER_ADMIN_TOKEN: 'x' });
    expect(notWeb.code).toBe(2);
    expect(notWeb.stderr).toContain('must start with http:// or https://');
    const notUrl = await cli([...base, '--base-url', 'testmarket'], { META_LISTER_ADMIN_TOKEN: 'x' });
    expect(notUrl.code).toBe(2);
    expect(notUrl.stderr).toContain('is not a web address');
  });

  it('walks the day-1 cloud steps: dealership, pairing code, device, account, ready, inbox job', async () => {
    const token = await login();
    const run = (args: string[]) => cli(args, { META_LISTER_ADMIN_TOKEN: token });
    const json = async (args: string[]) => {
      const r = await run(args);
      expect(r.code, `${args[0]}: ${r.stderr}`).toBe(0);
      return JSON.parse(r.stdout);
    };

    const setup = await json(['setup-dealership', '--tenant', 'Pilot Dealer', '--dealership', 'Pilot Lot', '--timezone', 'America/Chicago']);
    expect(setup).toMatchObject({ name: 'Pilot Lot', timezone: 'America/Chicago' });
    expect(setup.tenant_id).toMatch(/^ten_[a-z0-9]+$/);
    expect(setup.dealership_id).toMatch(/^dlr_[a-z0-9]+$/);

    const pairing = await json(['pairing-code', '--dealership', setup.dealership_id, '--device-name', 'g10-pilot-1']);
    expect(pairing.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    // The worker's half of pairing (on the VM this is `worker pair`); the service call stands in for it here.
    const paired = await pairDevice(t.cloud, { code: pairing.code, publicKeyPem: generateEd25519().publicKeyPem, agentVersion: '0.1.0' });
    expect(await json(['devices'])).toContainEqual(expect.objectContaining({ device_id: paired.device_id, name: 'g10-pilot-1', status: 'ACTIVE' }));

    const account = await json(['add-account', '--device', paired.device_id, '--name', 'Sam Seller (test)', '--base-url', 'http://192.168.1.50:4100', '--handle', 'sam.seller']);
    expect(account).toMatchObject({ platform: 'testmarket', status: 'PENDING_ENROLLMENT', external_handle: 'sam.seller', device_id: paired.device_id });
    expect(account.account_id).toMatch(/^acc_[a-z0-9]+$/);

    expect(await json(['ready', '--account', account.account_id])).toMatchObject({ account_id: account.account_id, status: 'READY' });
    expect(await json(['accounts'])).toContainEqual(expect.objectContaining({ account_id: account.account_id, status: 'READY' }));

    // D53: the reply mode, the same core as the dashboard's Replies column.
    expect(await json(['reply-mode', '--account', account.account_id, '--mode', 'review'])).toEqual({
      account_id: account.account_id,
      reply_mode: 'REVIEW',
      previous: 'OFF',
      cancelled_reply_jobs: [], // #458: leaving OFF cancels nothing; leaving AUTO lists the automatic replies it stopped
    });
    const badMode = await run(['reply-mode', '--account', account.account_id, '--mode', 'LATER']);
    expect(badMode.code).toBe(2);
    expect(badMode.stderr).toContain('--mode must be OFF, REVIEW or AUTO');
    const modeAudit = await t.cloud.db.query<{ data: unknown }>("SELECT data FROM audit_events WHERE action = 'ACCOUNT_REPLY_MODE_SET' AND target = $1", [account.account_id]);
    expect(modeAudit.map((r) => r.data)).toEqual([expect.objectContaining({ from: 'OFF', to: 'REVIEW' })]);

    const job = await json(['sync-inbox', '--account', account.account_id]);
    expect(job).toMatchObject({ kind: 'SYNC_INBOX', state: 'QUEUED', created: true });
    expect(await json(['job', '--id', job.job_id])).toMatchObject({ job_id: job.job_id, kind: 'SYNC_INBOX', state: 'QUEUED', attempt_no: 0 });

    const waited = await run(['job', '--id', job.job_id, '--wait', '--timeout-s', '1']);
    expect(waited.code).toBe(3);
    expect(waited.stderr).toContain(`job ${job.job_id} is still QUEUED after 1 s`);

    const notUnknown = await run(['reconcile', '--id', job.job_id]);
    expect(notUnknown.code).toBe(1);
    expect(notUnknown.stderr).toContain('409 JOB_NOT_UNKNOWN');

    expect(await json(['revoke-device', '--device', paired.device_id])).toEqual({ device_id: paired.device_id, revoked: true });
    expect(await json(['devices'])).toContainEqual(expect.objectContaining({ device_id: paired.device_id, status: 'REVOKED' }));
  });

  it('mark-sold, sales, send-follow-ups and undo-sold (sold-1): the buyer name is read from a file and never printed by mark-sold', async () => {
    const token = await login();
    const run = (args: string[]) => cli(args, { META_LISTER_ADMIN_TOKEN: token });
    const buyer = 'Marisol Testbuyer'; // test data, personal data in real use
    const nameFile = path.join(tmpDir, 'buyer-name.txt');
    writeFileSync(nameFile, `${buyer}\n`);
    const vehicle = await addTestVehicle(t);
    const vehicleId = vehicle['vehicle_id'] as string;

    const noName = await run(['mark-sold', '--vehicle', vehicleId]);
    expect(noName.code).toBe(2);
    expect(noName.stderr).toContain('missing --buyer-name-file or --buyer-name');

    const sold = await run(['mark-sold', '--vehicle', vehicleId, '--buyer-name-file', nameFile]);
    expect(sold.code, sold.stderr).toBe(0);
    expect(sold.stdout + sold.stderr).not.toContain(buyer);
    const first = JSON.parse(sold.stdout);
    expect(first).toMatchObject({ vehicle_id: vehicleId, created: true, follow_ups: 0, buyer_lead_id: null });
    expect(first.sale_id).toMatch(/^sal_[a-z0-9]+$/);
    expect((await t.cloud.db.one('SELECT status FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!['status']).toBe('SOLD');

    const again = await run(['mark-sold', '--vehicle', vehicleId, '--buyer-name', 'Someone Else']);
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ sale_id: first.sale_id, created: false });

    const sales = await run(['sales', '--dealership', t.dealershipId]);
    expect(sales.code, sales.stderr).toBe(0);
    // Staff see the name they typed in the sales list; it is the first sale's name, not the repeat's.
    expect(JSON.parse(sales.stdout)).toContainEqual(expect.objectContaining({ sale_id: first.sale_id, vehicle_id: vehicleId, buyer_name: buyer, undone_at: null }));

    const sendAll = await run(['send-follow-ups', '--sale', first.sale_id]);
    expect(sendAll.code, sendAll.stderr).toBe(0);
    expect(JSON.parse(sendAll.stdout)).toEqual({ sale_id: first.sale_id, sent: [], waiting_for_limit: 0, redrafted: 0, refused: [] });

    const undone = await run(['undo-sold', '--sale', first.sale_id]);
    expect(undone.code, undone.stderr).toBe(0);
    expect(JSON.parse(undone.stdout)).toMatchObject({ sale_id: first.sale_id, vehicle_id: vehicleId, follow_ups_skipped: 0 });
    expect((await t.cloud.db.one('SELECT status FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!['status']).toBe('IN_STOCK');

    const unknown = await run(['undo-sold', '--sale', 'sale_nosuch']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('404');
  });

  it('lists tenants', async () => {
    const token = await login();
    const r = await cli(['tenants'], { META_LISTER_ADMIN_TOKEN: token });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toContainEqual(expect.objectContaining({ tenant_id: t.tenantId, dealership_count: expect.any(Number) }));
  });
});

describe('GHL link commands (SIMULATED: fake GHL)', () => {
  const ALPHA = 'locFakeAlpha01';
  const ALPHA_TOKEN = 'pit-fake-alpha-0000000001'; // the fake GHL's test token, not a real credential

  it('creates, maps, sets the token from a file, verifies, shows, pauses and resumes a link; the token is never printed', async () => {
    const token = await login();
    const outputs: string[] = [];
    const run = async (args: string[]) => {
      const r = await cli(args, { META_LISTER_ADMIN_TOKEN: token });
      outputs.push(r.stdout, r.stderr);
      return r;
    };
    const json = async (args: string[]) => {
      const r = await run(args);
      expect(r.code, `${args[0]}: ${r.stderr}`).toBe(0);
      return JSON.parse(r.stdout);
    };

    const setup = await json(['setup-dealership', '--tenant', 'GHL Dealer', '--dealership', 'GHL Lot', '--timezone', 'America/Chicago']);
    const link = await json(['ghl-link-create', '--dealership', setup.dealership_id, '--location', ALPHA, '--environment', 'sandbox']);
    expect(link).toMatchObject({ dealership_id: setup.dealership_id, ghl_location_id: ALPHA, environment: 'sandbox' });
    expect(link.link_id).toMatch(/^[a-z]+_[a-z0-9]+$/);

    // The token is read from a file; there is no --token option, so it can never sit in argv or shell history.
    const onArgv = await run(['ghl-link-token', '--link', link.link_id, '--token', ALPHA_TOKEN]);
    expect(onArgv.code).toBe(2);
    const missingFile = await run(['ghl-link-token', '--link', link.link_id, '--token-file', path.join(tmpDir, 'nope.txt')]);
    expect(missingFile.code).toBe(2);
    expect(missingFile.stderr).toContain('cannot read the token file');
    const tokenFile = path.join(tmpDir, 'alpha.token');
    writeFileSync(tokenFile, `${ALPHA_TOKEN}\n`);
    const set = await json(['ghl-link-token', '--link', link.link_id, '--token-file', tokenFile]);
    expect(set).toMatchObject({ link_id: link.link_id, credential: 'set', state: 'ACTIVE' });

    const mapped = await json([
      'ghl-link-map', '--link', link.link_id,
      '--pipeline', 'pipeAlphaSales',
      '--stage-new', 'stgAlphaNew', '--stage-engaged', 'stgAlphaEngaged', '--stage-booked', 'stgAlphaBooked', '--stage-done', 'stgAlphaDone',
      '--calendar', 'calAlphaSales', '--lead-ref-field', 'cfAlphaLeadRef',
    ]);
    expect(mapped).toMatchObject({ pipeline_id: 'pipeAlphaSales', stage_new_lead_id: 'stgAlphaNew', calendar_id: 'calAlphaSales', lead_ref_custom_field_id: 'cfAlphaLeadRef' });
    const badMap = await run(['ghl-link-map', '--link', link.link_id]);
    expect(badMap.code).toBe(2);
    expect(badMap.stderr).toContain('give at least one mapping option');

    const verified = await json(['ghl-link-verify', '--link', link.link_id]);
    expect(verified).toMatchObject({ target: 'SIMULATED', connection: 'OK' });

    const status = await json(['ghl-link-status', '--link', link.link_id]);
    expect(status).toMatchObject({ link_id: link.link_id, target: 'SIMULATED', ghl_enabled: true });
    expect(status.credentials[0]).toMatchObject({ state: 'ACTIVE' });
    const byDealer = await json(['ghl-link-status', '--dealership', setup.dealership_id]);
    expect(byDealer.connection).toMatchObject({ locationId: ALPHA });

    expect(await json(['ghl-link-pause', '--link', link.link_id, '--reason', 'checking the mapping'])).toMatchObject({ state: 'PAUSED', paused_reason: 'checking the mapping' });
    const resumed = await json(['ghl-link-resume', '--link', link.link_id]);
    expect(resumed.state).not.toBe('PAUSED');

    const all = outputs.join('\n');
    expect(all).not.toContain(ALPHA_TOKEN);
    expect(all).not.toContain(ALPHA_TOKEN.slice(4));
  });
});
