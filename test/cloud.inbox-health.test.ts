// Account-level messaging health (#502): an alert within minutes when an account's inbox reads fail several times in a
// row (INBOX_READS_FAILING) or no read has worked for too long (INBOX_NOT_READ), computed from the jobs ledger on each
// health read. The 2026-12-13 incident: every SYNC_INBOX of one account failed with INBOX_LAYOUT_UNSUPPORTED and
// result.code FACEBOOK_INBOX_DIALOG_OPEN from 06:04Z, and only SESSION_CHECK_OVERDUE (12 hours) said so.
//
// SIMULATED: synthetic dealerships, testmarket accounts (and one Facebook account row, for the posting switch), inbox
// read jobs asked for through requestInboxSync and then given their outcome directly in the ledger, a webhook receiver
// on 127.0.0.1 and the cloud on 127.0.0.1 port 0. Nothing talks to Facebook, GHL or cloudhost.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { HEALTH_SIGNAL_WORDS, inboxReadProblemWords } from '../src/cloud/dashboard/words.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { createAlertDelivery } from '../src/cloud/services/alerts.js';
import { pauseDealership, resumeDealership } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { DEFAULT_HEALTH_THRESHOLDS, healthReport, type HealthSignal, type HealthThresholds } from '../src/cloud/services/health.js';
import { inboxReadCounts } from '../src/cloud/services/inbox-health.js';
import { requestInboxSync } from '../src/cloud/services/jobs.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingFor } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

const PASSWORD = 'fixture-staff-password-1';
const HOSTILE = '<script>alert(1)</script>';
const HOSTILE_ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';
const DIALOG = 'FACEBOOK_INBOX_DIALOG_OPEN';

let t: TestCloud;
let server: CloudServer;
let otherStaff: StaffPrincipal;
let seq = 0;

type Session = 'LOGGED_IN' | 'LOGGED_OUT' | 'CHALLENGED';

interface Watched {
  dealershipId: string;
  device: DevicePrincipal;
  accountId: string;
  name: string;
}

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const other = await createTenant(t.cloud, 'Inbox Health Other Tenant');
  const user = await createStaffUser(t.cloud, { tenantId: other.tenant_id, email: 'inbox-health-other@synthetic.test', role: 'tenant_admin', password: PASSWORD });
  otherStaff = principalForUser(user);
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function beat(device: DevicePrincipal, accountId: string, session: Session = 'LOGGED_IN'): Promise<void> {
  await recordHeartbeat(t.cloud, device, {
    agent_version: '0.9.0',
    protocol_version: PROTOCOL_VERSION,
    accounts: [{ account_id: accountId, session_state: session, browser: 'RUNNING' }],
    stats: { rss_mb: 120, uptime_s: 1000 },
  });
}

/** A READY account whose replies are reviewed (so its inbox is read), on a box that just reported in. */
async function watched(opts: { timezone?: string; mode?: 'REVIEW' | 'AUTO' | 'OFF'; name?: string } = {}): Promise<Watched> {
  const n = ++seq;
  const dealershipId = (await createDealership(t.cloud, t.tenantId, `Inbox Health Motors ${n}`, opts.timezone ?? 'America/Chicago')).dealership_id;
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  const name = opts.name ?? `Kevin Seller ${n}`;
  // Made a day ago, so a read back-dated by the test is after it, as on a real cloud.
  await sql("UPDATE accounts SET reply_mode = $2, display_name = $3, created_at = now() - interval '1 day' WHERE account_id = $1", [account.account_id, opts.mode ?? 'REVIEW', name]);
  await beat(device, account.account_id);
  return { dealershipId, device, accountId: account.account_id, name };
}

/** One inbox read, asked for as staff do, then finished `minutesAgo` minutes ago with this outcome. */
async function read(accountId: string, state: 'VERIFIED' | 'FAILED' | 'UNKNOWN', minutesAgo: number, opts: { code?: string; reason?: string | null } = {}): Promise<string> {
  const { job } = await requestInboxSync(t.cloud, t.admin, accountId);
  const jobId = job['job_id'] as string;
  const reason = opts.reason !== undefined ? opts.reason : state === 'FAILED' ? 'INBOX_LAYOUT_UNSUPPORTED' : state === 'UNKNOWN' ? 'OUTCOME_UNKNOWN' : null;
  const seconds = Math.round(minutesAgo * 60);
  await sql(
    `UPDATE jobs SET state = $2, failure_reason = $3, result = $4::jsonb,
            created_at = now() - make_interval(secs => $6::int), updated_at = now() - make_interval(secs => $5::int),
            finished_at = CASE WHEN $2 = 'UNKNOWN' THEN NULL ELSE now() - make_interval(secs => $5::int) END
     WHERE job_id = $1`,
    [jobId, state, reason, opts.code ? JSON.stringify({ code: opts.code }) : null, seconds, seconds + 60],
  );
  return jobId;
}

/** A read the cloud asked for `minutesAgo` minutes ago that the box has not finished. */
async function pending(accountId: string, minutesAgo: number): Promise<string> {
  const { job } = await requestInboxSync(t.cloud, t.admin, accountId);
  await sql('UPDATE jobs SET created_at = now() - make_interval(secs => $2::int), updated_at = now() - make_interval(secs => $2::int) WHERE job_id = $1', [
    job['job_id'],
    Math.round(minutesAgo * 60),
  ]);
  return job['job_id'] as string;
}

async function signals(dealershipId: string, code: string, thresholds?: Partial<HealthThresholds>, staff: StaffPrincipal = t.admin): Promise<HealthSignal[]> {
  const report = await healthReport(t.cloud, staff, thresholds ? { thresholds } : {});
  return (report.dealerships.find((d) => d.dealership_id === dealershipId)?.signals ?? []).filter((s) => s.code === code);
}

const both = async (dealershipId: string) => [...(await signals(dealershipId, 'INBOX_READS_FAILING')), ...(await signals(dealershipId, 'INBOX_NOT_READ'))];

async function finishedAt(jobId: string): Promise<string> {
  const row = await t.cloud.db.one('SELECT coalesce(finished_at, updated_at) AS at FROM jobs WHERE job_id = $1', [jobId]);
  return new Date(row!['at']).toISOString();
}

/** What the reason should say for a moment, in the dealership's zone (the same format the code uses). */
function localText(at: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(at));
}

describe('INBOX_READS_FAILING: the last reads all failed', () => {
  it('two failures after a good read raise nothing; the third raises a critical alert that names the account, the time, the reason and the browser', async () => {
    const w = await watched();
    const ok = await read(w.accountId, 'VERIFIED', 40);
    const first = await read(w.accountId, 'FAILED', 30, { code: DIALOG });
    await read(w.accountId, 'FAILED', 20, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toEqual([]);
    const third = await read(w.accountId, 'FAILED', 10, { code: DIALOG });

    const [s, more] = await signals(w.dealershipId, 'INBOX_READS_FAILING');
    expect(more).toBeUndefined();
    expect(s).toMatchObject({ severity: 'critical', account_id: w.accountId, device_id: w.device.deviceId, job_id: third, link: `/admin/browsers/${w.accountId}` });
    expect(s!.since).toBe(await finishedAt(first));
    expect(s!.last_ok_at).toBe(await finishedAt(ok));
    expect(s!.reason).toContain(`${w.name}'s inbox could not be read 3 times in a row`);
    expect(s!.reason).toContain(`since ${localText(await finishedAt(first), 'America/Chicago')} (Chicago time)`);
    expect(s!.reason).toContain(`Last good read: ${localText(await finishedAt(ok), 'America/Chicago')} (Chicago time)`);
    expect(s!.reason).toContain(inboxReadProblemWords(DIALOG, 'INBOX_LAYOUT_UNSUPPORTED'));
    expect(s!.reason).toContain('In the last 24 h, 3 of 4 inbox reads failed.');
    // Not a second alert for the same thing: the last good read is only 40 minutes old.
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toEqual([]);
  });

  it('an UNKNOWN read counts as a failure; with no good read at all the reason says so', async () => {
    const w = await watched();
    await read(w.accountId, 'FAILED', 30, { code: 'FACEBOOK_INBOX_LIST_NOT_RENDERED' });
    await read(w.accountId, 'UNKNOWN', 20);
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toEqual([]);
    await read(w.accountId, 'FAILED', 10, { code: 'FACEBOOK_INBOX_LAYOUT_UNSUPPORTED' });
    const [s] = await signals(w.dealershipId, 'INBOX_READS_FAILING');
    expect(s).toMatchObject({ severity: 'critical', last_ok_at: null });
    expect(s!.reason).toContain('No inbox read has worked yet.');
    expect(s!.reason).toContain(inboxReadProblemWords('FACEBOOK_INBOX_LAYOUT_UNSUPPORTED', 'INBOX_LAYOUT_UNSUPPORTED'));
  });

  it('clears on the next verified read, and the next failures count again from zero', async () => {
    const w = await watched();
    for (const minutes of [30, 20, 10]) await read(w.accountId, 'FAILED', minutes, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
    await read(w.accountId, 'VERIFIED', 5);
    expect(await both(w.dealershipId)).toEqual([]);
    await read(w.accountId, 'FAILED', 3, { code: DIALOG });
    await read(w.accountId, 'FAILED', 2, { code: DIALOG });
    expect(await both(w.dealershipId)).toEqual([]);
  });

  it('how many failures in a row is a threshold (default 3)', async () => {
    expect(DEFAULT_HEALTH_THRESHOLDS.inboxFailedReadsInARow).toBe(3);
    const w = await watched();
    await read(w.accountId, 'VERIFIED', 40);
    await read(w.accountId, 'FAILED', 20, { code: DIALOG });
    await read(w.accountId, 'FAILED', 10, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toEqual([]);
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING', { inboxFailedReadsInARow: 2 })).toHaveLength(1);
    await read(w.accountId, 'FAILED', 5, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING', { inboxFailedReadsInARow: 4 })).toEqual([]);
  });

  it('an old failure code of a new kind is shown as its code; free text is never copied into the reason', async () => {
    const w = await watched();
    await read(w.accountId, 'FAILED', 30, { reason: 'NETWORK_BEFORE_SEND' });
    await read(w.accountId, 'FAILED', 20, { code: 'FACEBOOK_INBOX_SOMETHING_NEW' });
    await read(w.accountId, 'FAILED', 10, { code: 'free text <b>with a token abc</b>', reason: 'free text reason' });
    const [s] = await signals(w.dealershipId, 'INBOX_READS_FAILING');
    expect(s!.reason).not.toContain('free text');
    expect(s!.reason).not.toContain('<b>');
    expect(s!.reason).toContain(inboxReadProblemWords(null, null));
  });
});

describe('INBOX_NOT_READ: no read worked for too long', () => {
  it('fires after the limit (default 45 min) with the last good read in the dealership’s time, and clears on the next good read', async () => {
    expect(DEFAULT_HEALTH_THRESHOLDS.inboxReadMaxAgeSeconds).toBe(45 * 60);
    const w = await watched();
    const ok = await read(w.accountId, 'VERIFIED', 50);
    const [s, more] = await signals(w.dealershipId, 'INBOX_NOT_READ');
    expect(more).toBeUndefined();
    expect(s).toMatchObject({ severity: 'critical', account_id: w.accountId, device_id: w.device.deviceId, link: `/admin/browsers/${w.accountId}` });
    expect(s!.since).toBe(await finishedAt(ok));
    expect(s!.last_ok_at).toBe(await finishedAt(ok));
    expect(s!.reason).toContain(`${w.name}'s inbox has not been read since ${localText(await finishedAt(ok), 'America/Chicago')} (Chicago time), 50 min ago (limit 45 min).`);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ', { inboxReadMaxAgeSeconds: 3600 })).toEqual([]);
    await read(w.accountId, 'VERIFIED', 1);
    expect(await both(w.dealershipId)).toEqual([]);
  });

  it('says the time in the dealership’s own zone', async () => {
    const w = await watched({ timezone: 'America/Los_Angeles' });
    const ok = await read(w.accountId, 'VERIFIED', 90);
    const [s] = await signals(w.dealershipId, 'INBOX_NOT_READ');
    expect(s!.reason).toContain(`since ${localText(await finishedAt(ok), 'America/Los_Angeles')} (Los Angeles time)`);
  });

  it('a new account is not overdue at once; one never read for longer than the limit is', async () => {
    const w = await watched();
    await sql('UPDATE accounts SET created_at = now() WHERE account_id = $1', [w.accountId]);
    expect(await both(w.dealershipId)).toEqual([]);
    await sql("UPDATE accounts SET created_at = now() - interval '2 hours' WHERE account_id = $1", [w.accountId]);
    const [s] = await signals(w.dealershipId, 'INBOX_NOT_READ');
    expect(s).toMatchObject({ severity: 'critical', last_ok_at: null, account_id: w.accountId });
    expect(s!.reason).toContain(`${w.name}'s inbox has not been read at all in 2 h (limit 45 min).`);
  });

  it('a read asked for in the last 15 minutes gives the box time; one waiting longer does not', async () => {
    const w = await watched();
    await read(w.accountId, 'VERIFIED', 60);
    const job = await pending(w.accountId, 5);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toEqual([]);
    await sql("UPDATE jobs SET created_at = now() - interval '20 minutes' WHERE job_id = $1", [job]);
    const [s] = await signals(w.dealershipId, 'INBOX_NOT_READ');
    expect(s!.reason).toContain('A read has waited for the box since');
  });

  it('names the last failure after the last good read, and is not raised twice with INBOX_READS_FAILING', async () => {
    const w = await watched();
    await read(w.accountId, 'VERIFIED', 80);
    await read(w.accountId, 'FAILED', 30, { code: DIALOG });
    const [s] = await signals(w.dealershipId, 'INBOX_NOT_READ');
    expect(s!.reason).toContain(`Last failure: ${inboxReadProblemWords(DIALOG, 'INBOX_LAYOUT_UNSUPPORTED')}`);
    await read(w.accountId, 'FAILED', 20, { code: DIALOG });
    await read(w.accountId, 'FAILED', 10, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toEqual([]);
  });

  it('only while the box is online and the account signed in: those have their own alerts', async () => {
    const w = await watched();
    await read(w.accountId, 'VERIFIED', 60);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toHaveLength(1);
    await sql("UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE device_id = $1", [w.device.deviceId]);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toEqual([]);
    expect(await signals(w.dealershipId, 'DEVICE_OFFLINE')).toHaveLength(1);
    await beat(w.device, w.accountId, 'LOGGED_OUT');
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toEqual([]);
    expect(await signals(w.dealershipId, 'ACCOUNT_SIGNED_OUT')).toHaveLength(1);
    await beat(w.device, w.accountId);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ')).toHaveLength(1);
  });

  it('a Facebook account counts only with its posting switch on, and from when it was switched on', async () => {
    const n = ++seq;
    const dealershipId = (await createDealership(t.cloud, t.tenantId, `Inbox Health Facebook Motors ${n}`)).dealership_id;
    const { device } = await pairTestDevice(t, dealershipId);
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Facebook Seller',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: `inbox.health.${n}`,
    });
    const accountId = (await setAccountReady(t.cloud, t.admin, created.account_id)).account_id as string;
    await sql("UPDATE accounts SET reply_mode = 'REVIEW', created_at = now() - interval '3 hours' WHERE account_id = $1", [accountId]);
    await beat(device, accountId);
    await setFacebookPostingFor(t.cloud, accountId, false);
    expect(await both(dealershipId)).toEqual([]);
    await setFacebookPostingFor(t.cloud, accountId, true);
    expect(await both(dealershipId)).toEqual([]); // just switched on: the box has had no time yet
    await sql("UPDATE facebook_posting SET changed_at = now() - interval '1 hour' WHERE account_id = $1", [accountId]);
    const [s] = await signals(dealershipId, 'INBOX_NOT_READ');
    expect(s).toMatchObject({ severity: 'critical', account_id: accountId, link: `/admin/browsers/${accountId}` });
    expect(s!.reason).toContain('has not been read at all in 60 min');
  });
});

describe('accounts whose inbox is not read never alert', () => {
  /** An account with both alerts up: its last good read 2 hours ago, three failures since. */
  async function failing(): Promise<Watched> {
    const w = await watched();
    await read(w.accountId, 'VERIFIED', 120);
    for (const minutes of [30, 20, 10]) await read(w.accountId, 'FAILED', minutes, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
    // With the failing alert gone (a higher limit), the freshness alert is what shows.
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ', { inboxFailedReadsInARow: 10 })).toHaveLength(1);
    return w;
  }
  const neither = async (w: Watched) => {
    expect(await both(w.dealershipId)).toEqual([]);
    expect(await signals(w.dealershipId, 'INBOX_NOT_READ', { inboxFailedReadsInARow: 10 })).toEqual([]);
  };

  it('replies off: the inbox is not read', async () => {
    const w = await failing();
    await sql("UPDATE accounts SET reply_mode = 'OFF' WHERE account_id = $1", [w.accountId]);
    await neither(w);
  });

  it('a paused account (needs its salesperson)', async () => {
    const w = await failing();
    await sql("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'LOGGED_OUT' WHERE account_id = $1", [w.accountId]);
    await neither(w);
  });

  it('a turned-off account', async () => {
    const w = await failing();
    await sql("UPDATE accounts SET status = 'DISABLED', status_reason = 'DISABLED_BY_STAFF' WHERE account_id = $1", [w.accountId]);
    await neither(w);
  });

  it('an account that is not signed in yet', async () => {
    const w = await failing();
    await sql("UPDATE accounts SET status = 'PENDING_ENROLLMENT' WHERE account_id = $1", [w.accountId]);
    await neither(w);
  });

  it('a paused dealership; back after resume', async () => {
    const w = await failing();
    await pauseDealership(t.cloud, t.admin, w.dealershipId, 'Inbox health test pause');
    await neither(w);
    await resumeDealership(t.cloud, t.admin, w.dealershipId, 'Inbox health test resume');
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
  });
});

describe('isolated failures and the recent count', () => {
  it('a failure between good reads raises nothing, and the 24 hour count shows it', async () => {
    const w = await watched();
    await read(w.accountId, 'FAILED', 25 * 60, { code: DIALOG }); // older than the window: not counted
    await read(w.accountId, 'VERIFIED', 40);
    await read(w.accountId, 'FAILED', 30, { code: DIALOG });
    await read(w.accountId, 'VERIFIED', 20);
    await read(w.accountId, 'UNKNOWN', 10);
    await read(w.accountId, 'VERIFIED', 5);
    expect(await both(w.dealershipId)).toEqual([]);
    const counts = (await inboxReadCounts(t.cloud.db, t.tenantId, 24 * 3600)).get(w.accountId);
    expect(counts).toMatchObject({ finished: 5, failed: 2, failed_in_a_row: 0 });
    expect(counts!.last_verified_at).toBe(await finishedAt((await t.cloud.db.one("SELECT job_id FROM jobs WHERE account_id = $1 AND state = 'VERIFIED' ORDER BY finished_at DESC LIMIT 1", [w.accountId]))!['job_id']));
  });

  it('another tenant sees neither the signal nor the count', async () => {
    const w = await watched();
    for (const minutes of [30, 20, 10]) await read(w.accountId, 'FAILED', minutes, { code: DIALOG });
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING')).toHaveLength(1);
    expect(await signals(w.dealershipId, 'INBOX_READS_FAILING', undefined, otherStaff)).toEqual([]);
    expect((await inboxReadCounts(t.cloud.db, otherStaff.tenantId, 24 * 3600)).has(w.accountId)).toBe(false);
  });
});

describe('the words for a failed read', () => {
  it('say what happened and what to do, from result.code first, then the failure reason', () => {
    expect(inboxReadProblemWords(DIALOG, 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/Facebook window is open over the inbox/);
    expect(inboxReadProblemWords(DIALOG, 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/Browsers page/);
    expect(inboxReadProblemWords('FACEBOOK_INBOX_LIST_NOT_RENDERED', 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/conversation list did not appear/);
    expect(inboxReadProblemWords('FACEBOOK_INBOX_LAYOUT_UNSUPPORTED', 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/Selling conversation list/);
    expect(inboxReadProblemWords('FACEBOOK_INBOX_WRONG_PAGE', 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/different page/);
    expect(inboxReadProblemWords('FACEBOOK_ACCOUNT_RESTRICTED', 'NOT_SENT')).toMatch(/restriction/);
    // No code: the failure reason's words.
    expect(inboxReadProblemWords(null, 'INBOX_LAYOUT_UNSUPPORTED')).toMatch(/inbox page looked different/);
    expect(inboxReadProblemWords(null, 'NETWORK_BEFORE_SEND')).toMatch(/network problem/i);
    expect(inboxReadProblemWords(undefined, 'OUTCOME_UNKNOWN')).toMatch(/could not tell/);
    // A code no word exists for yet (#450 may add some): the code itself, never anything else from the row.
    expect(inboxReadProblemWords('FACEBOOK_INBOX_SOMETHING_NEW', null)).toContain('FACEBOOK_INBOX_SOMETHING_NEW');
    expect(inboxReadProblemWords('constructor', 'toString')).toBe(inboxReadProblemWords(null, null));
    expect(inboxReadProblemWords('<b>x</b>', 'free text')).toBe(inboxReadProblemWords(null, null));
    for (const words of [inboxReadProblemWords(null, null), inboxReadProblemWords(DIALOG, null)]) expect(words).toMatch(/\.$/);
  });

  it('give each signal a short title', () => {
    expect(HEALTH_SIGNAL_WORDS['INBOX_READS_FAILING']).toBe('Inbox reads failing');
    expect(HEALTH_SIGNAL_WORDS['INBOX_NOT_READ']).toBe('Inbox not read');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The dashboard: System health, Overview, Problems, the accounts page, and the Alerts webhook.

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** TEST FIXTURE: a tenant admin with a labelled fixture password, signed in through the real login form. */
async function signedIn(): Promise<CookieClient> {
  const email = `inbox-health-page${++seq}@dashboard.test`;
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'tenant_admin', password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  return client;
}

/** A local webhook receiver for the alert notices. */
class Receiver {
  received: Record<string, unknown>[] = [];
  private server!: Server;
  url = '';
  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hooks/inbox-health`;
  }
  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

describe('the dashboard shows it', () => {
  let w: Watched;
  let calm: Watched;
  let client: CookieClient;

  beforeAll(async () => {
    w = await watched({ name: `Kevin ${HOSTILE}` });
    await read(w.accountId, 'VERIFIED', 120);
    for (const minutes of [30, 20, 10]) await read(w.accountId, 'FAILED', minutes, { code: DIALOG });
    calm = await watched();
    await read(calm.accountId, 'FAILED', 30, { code: DIALOG });
    await read(calm.accountId, 'VERIFIED', 5);
    client = await signedIn();
  });

  const page = async (path: string) => {
    const res = await client.request(path);
    expect(res.status).toBe(200);
    return res.text();
  };

  it('System health: the signal, its reason with the account escaped, and the browser link', async () => {
    const body = await page('/admin/health');
    expect(body).toContain(HEALTH_SIGNAL_WORDS['INBOX_READS_FAILING']!);
    expect(body).toContain(`href="/admin/browsers/${w.accountId}"`);
    expect(body).toContain(`Kevin ${HOSTILE_ESCAPED}&#39;s inbox could not be read 3 times in a row`);
    expect(body).not.toContain(HOSTILE);
    expect(body).not.toContain(`href="/admin/browsers/${calm.accountId}"`);
  });

  it('Overview: a card that names the account and opens its browser', async () => {
    const body = await page(`/admin/overview?dealership=${encodeURIComponent(w.dealershipId)}`);
    expect(body).toContain(HEALTH_SIGNAL_WORDS['INBOX_READS_FAILING']!);
    expect(body).toContain(`Kevin ${HOSTILE_ESCAPED}`);
    expect(body).toContain(`href="/admin/browsers/${w.accountId}"`);
    expect(body).not.toContain(HOSTILE);
  });

  it('Problems: a row for the account with what to do next', async () => {
    const body = await page('/admin/exceptions');
    expect(body).toContain('Inboxes not being read');
    expect(body).toContain(`href="/admin/browsers/${w.accountId}"`);
    expect(body).toContain(`Kevin ${HOSTILE_ESCAPED}`);
    expect(body).not.toContain(`href="/admin/browsers/${calm.accountId}"`);
    expect(body).not.toContain(HOSTILE);
  });

  it('Accounts: each account’s inbox reads of the last 24 hours, failures included', async () => {
    const body = await page('/admin/accounts');
    expect(body).toContain(`data-inbox-reads="${w.accountId}">Inbox reads, last 24 h: 3 of 4 failed`);
    expect(body).toContain(`data-inbox-reads="${calm.accountId}">Inbox reads, last 24 h: 1 of 2 failed`);
  });

  it('Alerts: one alert per account, sent with a fixed sentence and the browser link, resolved by a good read', async () => {
    const rx = new Receiver();
    await rx.start();
    try {
      const delivery = createAlertDelivery({ cloud: t.cloud, webhookUrl: rx.url, allowLoopbackHttp: true, intervalMs: 0, logger: silentLogger });
      await delivery.tick();
      const mine = rx.received.filter((b) => (b['dealership'] as { id?: string })?.id === w.dealershipId && b['code'] === 'INBOX_READS_FAILING');
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ event: 'opened', severity: 'critical', link: `/admin/browsers/${w.accountId}` });
      expect(String(mine[0]!['reason'])).toMatch(/inbox/i);
      expect(JSON.stringify(mine[0])).not.toContain('Kevin');
      const row = await t.cloud.db.one("SELECT subject_id FROM alert_state WHERE dealership_id = $1 AND signal_code = 'INBOX_READS_FAILING'", [w.dealershipId]);
      expect(row!['subject_id']).toBe(w.accountId);

      await read(w.accountId, 'VERIFIED', 1);
      await delivery.tick();
      const resolved = rx.received.filter((b) => (b['dealership'] as { id?: string })?.id === w.dealershipId && b['event'] === 'resolved');
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ code: 'INBOX_READS_FAILING', link: `/admin/browsers/${w.accountId}` });
      await delivery.close();
    } finally {
      await rx.close();
    }
  });
});
