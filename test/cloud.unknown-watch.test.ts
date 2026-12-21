// #369 / D88, D94: the unknown watch's automatic look, its cards and its dashboard card, on testmarket accounts in the
// PGlite test cloud: no Facebook, no live box. The yes-or-no rule and the timing of the looks: cloud.unknown-settle.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { pauseAccount } from '../src/cloud/services/accounts.js';
import { beginSend, claimJob, completeJob, requestListingCreate, requestReconcile, systemRequestReconcile, unknownWatchPrincipal } from '../src/cloud/services/jobs.js';
import { createStaffUser, createTenant, createDealership, principalForUser } from '../src/cloud/services/tenancy.js';
import {
  keepGoingUnknownWatchCard,
  listUnknownWatchCards,
  openUnknownWatchCard,
  pauseAccountFromUnknownWatchCard,
  runUnknownWatch,
} from '../src/cloud/services/unknown-watch.js';
import { newId } from '../src/shared/ids.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { overviewPath } from '../src/cloud/dashboard/overview-page.js';
import { silentLogger } from '../src/shared/log.js';

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

async function seller(dealershipId = t.dealershipId): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  return { device, account };
}

/** Queue a create for a new vehicle on the account, hand it to the box and let it end UNKNOWN. */
async function unknownCreate(device: DevicePrincipal, account: Row): Promise<Row> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
  return (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [envelope.job_id]))!;
}

describe('unknown_watch_cards (migration 0050)', () => {
  const insert = (job: Row, reason: string) =>
    t.cloud.db.query(
      `INSERT INTO unknown_watch_cards (card_id, tenant_id, dealership_id, device_id, account_id, job_id, job_kind, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [newId('uwc'), job['tenant_id'], job['dealership_id'], job['device_id'], job['account_id'], job['job_id'], job['kind'], reason],
    );

  it('one card per job, OPEN by default; the reason and state are checked; a closed card names who closed it and when', async () => {
    const { device, account } = await seller();
    const first = await unknownCreate(device, account);
    await insert(first, 'CANNOT_CHECK');
    const card = (await t.cloud.db.one('SELECT * FROM unknown_watch_cards WHERE job_id = $1', [first['job_id']]))!;
    expect(card).toMatchObject({ state: 'OPEN', job_kind: 'CREATE_LISTING', reason: 'CANNOT_CHECK', verify_job_id: null, resolved_at: null, resolved_by: null });
    await expect(insert(first, 'CHECK_NOT_CONFIRMED')).rejects.toThrow(/unknown_watch_cards_one_per_job/);

    const second = await unknownCreate(device, account);
    await expect(insert(second, 'SOMETHING_ELSE')).rejects.toThrow(/unknown_watch_cards_reason/);
    await insert(second, 'CHECK_CANNOT_RUN');
    const close = (state: string, resolvedAt: Date | null) =>
      t.cloud.db.query('UPDATE unknown_watch_cards SET state = $2, resolved_at = $3, resolved_by = $4 WHERE job_id = $1', [second['job_id'], state, resolvedAt, 'usr_x']);
    await expect(close('IGNORED', new Date())).rejects.toThrow(/unknown_watch_cards_state/);
    await expect(close('KEPT_GOING', null)).rejects.toThrow(/unknown_watch_cards_resolved/);
    await close('KEPT_GOING', new Date());
    expect(await t.cloud.db.one('SELECT state, resolved_by FROM unknown_watch_cards WHERE job_id = $1', [second['job_id']])).toEqual({ state: 'KEPT_GOING', resolved_by: 'usr_x' });
  });
});

describe('unknown watch cards (AC6): open once, "Keep going", "Pause this account"', () => {
  const audits = (target: string) => t.cloud.db.query('SELECT action, actor_type FROM audit_events WHERE target = $1 ORDER BY at, action', [target]);

  it('opening is idempotent; "Keep going" closes the card, audited, and nothing else changes', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    const opened = await openUnknownWatchCard(t.cloud.db, job, 'CANNOT_CHECK');
    expect(opened.created).toBe(true);
    const again = await openUnknownWatchCard(t.cloud.db, job, 'CHECK_NOT_CONFIRMED');
    expect(again).toMatchObject({ created: false, card: { card_id: opened.card['card_id'], reason: 'CANNOT_CHECK' } });
    const listed = await listUnknownWatchCards(t.cloud, t.admin, t.dealershipId);
    expect(listed.filter((c) => c['card_id'] === opened.card['card_id'])).toEqual([
      expect.objectContaining({ account_id: account['account_id'], account_name: 'Sam Seller', job_kind: 'CREATE_LISTING', reason: 'CANNOT_CHECK' }),
    ]);

    const kept = await keepGoingUnknownWatchCard(t.cloud, t.admin, opened.card['card_id']);
    expect(kept).toMatchObject({ state: 'KEPT_GOING', resolved_by: t.admin.userId });
    expect(kept['resolved_at']).not.toBeNull();
    await expect(keepGoingUnknownWatchCard(t.cloud, t.admin, opened.card['card_id'])).rejects.toMatchObject({ status: 409, code: 'CARD_NOT_OPEN' });
    expect((await listUnknownWatchCards(t.cloud, t.admin, t.dealershipId)).map((c) => c['card_id'])).not.toContain(opened.card['card_id']);
    // Closed for good: the watch does not reopen a card for the same job.
    expect((await openUnknownWatchCard(t.cloud.db, job, 'CANNOT_CHECK')).created).toBe(false);
    expect(await audits(opened.card['card_id'])).toEqual([
      { action: 'UNKNOWN_WATCH_CARD_OPENED', actor_type: 'system' },
      { action: 'UNKNOWN_WATCH_KEPT_GOING', actor_type: 'staff' },
    ]);
    expect(await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account['account_id']])).toEqual({ status: 'READY' });
    expect(await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [job['job_id']])).toEqual({ state: 'UNKNOWN' });
  });

  it('"Pause this account" uses the existing account pause and closes every open card of that account, audited', async () => {
    const { device, account } = await seller();
    const first = await openUnknownWatchCard(t.cloud.db, await unknownCreate(device, account), 'CHECK_NOT_CONFIRMED');
    const second = await openUnknownWatchCard(t.cloud.db, await unknownCreate(device, account), 'CHECK_CANNOT_RUN');
    const result = await pauseAccountFromUnknownWatchCard(t.cloud, t.admin, first.card['card_id']);
    expect(result.closed.sort()).toEqual([first.card['card_id'], second.card['card_id']].sort());
    expect(await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [account['account_id']])).toEqual({
      status: 'NEEDS_ATTENTION',
      status_reason: 'UNKNOWN_WATCH',
    });
    const cards = await t.cloud.db.query('SELECT state, resolved_by FROM unknown_watch_cards WHERE account_id = $1', [account['account_id']]);
    expect(cards).toEqual([{ state: 'PAUSED', resolved_by: t.admin.userId }, { state: 'PAUSED', resolved_by: t.admin.userId }]);
    expect(await audits(account['account_id'])).toContainEqual({ action: 'UNKNOWN_WATCH_ACCOUNT_PAUSED', actor_type: 'staff' });
  });

  it('another tenant cannot see or press a card', async () => {
    const { device, account } = await seller();
    const { card } = await openUnknownWatchCard(t.cloud.db, await unknownCreate(device, account), 'CANNOT_CHECK');
    const other = await createTenant(t.cloud, `Other ${newId('x')}`);
    await createDealership(t.cloud, other.tenant_id, 'Other Motors');
    const outsider = principalForUser(await createStaffUser(t.cloud, { tenantId: other.tenant_id, email: `${newId('u')}@other.test`, role: 'tenant_admin', password: 'other-pass-1' }));
    await expect(listUnknownWatchCards(t.cloud, outsider, t.dealershipId)).rejects.toMatchObject({ status: 404 });
    await expect(keepGoingUnknownWatchCard(t.cloud, outsider, card['card_id'])).rejects.toMatchObject({ status: 404 });
    await expect(pauseAccountFromUnknownWatchCard(t.cloud, outsider, card['card_id'])).rejects.toMatchObject({ status: 404 });
    expect(await t.cloud.db.one('SELECT state FROM unknown_watch_cards WHERE card_id = $1', [card['card_id']])).toEqual({ state: 'OPEN' });
    expect(await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account['account_id']])).toEqual({ status: 'READY' });
  });
});

describe('the automatic "Check what happened" (systemRequestReconcile)', () => {
  it('queues one read-only look at a time, as the system, each with its own key', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    const system = unknownWatchPrincipal(job['tenant_id'], job['dealership_id']);
    const first = await systemRequestReconcile(t.cloud, system, job['job_id']);
    expect(first.created).toBe(true);
    expect(first.operation).toMatchObject({ kind: 'VERIFY_OPERATION', operation_key: `verify:${job['job_id']}:auto` });
    expect(first.job).toMatchObject({ kind: 'VERIFY_OPERATION', state: 'QUEUED', account_id: account['account_id'] });
    expect(await systemRequestReconcile(t.cloud, system, job['job_id'])).toMatchObject({ created: false, job: { job_id: first.job!['job_id'] } });
    // The look runs and cannot say: the target stays UNKNOWN, and the next one is a look of its own.
    const verify = (await claimJob(t.cloud, device))!;
    expect(verify.job_id).toBe(first.job!['job_id']);
    await completeJob(t.cloud, device, verify.job_id, { attempt_no: verify.attempt_no, outcome: 'VERIFIED', result: { present: true, matches: false } });
    expect(await systemRequestReconcile(t.cloud, system, job['job_id'])).toMatchObject({ created: true, operation: { operation_key: `verify:${job['job_id']}:auto:2` } });
  });

  it("refuses another dealership's job and an account that is not READY", async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    const elsewhere = unknownWatchPrincipal(job['tenant_id'], (await createDealership(t.cloud, job['tenant_id'], 'Elsewhere Motors'))['dealership_id']);
    await expect(systemRequestReconcile(t.cloud, elsewhere, job['job_id'])).rejects.toMatchObject({ status: 404 });
    await pauseAccount(t.cloud.db, account['account_id'], 'TEST');
    await expect(systemRequestReconcile(t.cloud, unknownWatchPrincipal(job['tenant_id'], job['dealership_id']), job['job_id'])).rejects.toMatchObject({ status: 409 });
  });
});

describe('runUnknownWatch (the sweep): a card when the box cannot look', () => {
  const cardsOf = (account: Row) =>
    t.cloud.db.query('SELECT job_id, reason, verify_job_id, state FROM unknown_watch_cards WHERE account_id = $1 ORDER BY created_at', [account['account_id']]);
  const checksOf = (job: Row) =>
    t.cloud.db.query("SELECT job_id, state FROM jobs WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1", [job['job_id']]);
  const opened = (job: Row) =>
    t.cloud.db.one<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE action = 'UNKNOWN_WATCH_CARD_OPENED' AND data->>'job_id' = $1", [job['job_id']]);

  it('a check the system may not start (the account is not READY) opens a CHECK_CANNOT_RUN card, never a silent skip', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    await pauseAccount(t.cloud.db, account['account_id'], 'TEST');
    await runUnknownWatch(t.cloud);
    await runUnknownWatch(t.cloud);
    expect(await checksOf(job)).toEqual([]);
    expect(await cardsOf(account)).toEqual([{ job_id: job['job_id'], reason: 'CHECK_CANNOT_RUN', verify_job_id: null, state: 'OPEN' }]);
    expect(await opened(job)).toEqual({ n: 1 });
  });

  it('a Facebook UPDATE_LISTING cannot be checked: a CANNOT_CHECK card, no check queued', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    // Fixture shortcut: the same UNKNOWN job, seen as a Facebook price/details update (no read-back exists for it).
    await t.cloud.db.query("UPDATE jobs SET kind = 'UPDATE_LISTING' WHERE job_id = $1", [job['job_id']]);
    await t.cloud.db.query("UPDATE accounts SET platform = 'facebook_marketplace' WHERE account_id = $1", [account['account_id']]);
    await runUnknownWatch(t.cloud);
    expect(await checksOf(job)).toEqual([]);
    expect(await cardsOf(account)).toEqual([{ job_id: job['job_id'], reason: 'CANNOT_CHECK', verify_job_id: null, state: 'OPEN' }]);
  });

  it('a check staff already asked for is left to finish: no automatic check, no card', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    await requestReconcile(t.cloud, t.admin, job['job_id']);
    await runUnknownWatch(t.cloud);
    expect(await checksOf(job)).toHaveLength(1);
    expect(await cardsOf(account)).toEqual([]);
  });
});

describe('nothing pauses by itself (AC7)', () => {
  it('3 UNKNOWN in a row, the automatic checks do not confirm, cards open: the account still works until the admin presses Pause', async () => {
    const { device, account } = await seller();
    const jobs = [await unknownCreate(device, account), await unknownCreate(device, account), await unknownCreate(device, account)];
    for (const hours of [0, 1, 4]) {
      await runUnknownWatch(t.cloud, new Date(Date.now() + hours * 3_600_000));
      for (let i = 0; i < jobs.length; i++) {
        const verify = (await claimJob(t.cloud, device))!;
        expect(verify.kind).toBe('VERIFY_OPERATION');
        await completeJob(t.cloud, device, verify.job_id, { attempt_no: verify.attempt_no, outcome: 'VERIFIED', result: { present: true, matches: false } });
      }
    }
    await runUnknownWatch(t.cloud);
    const cards = await t.cloud.db.query("SELECT card_id, reason FROM unknown_watch_cards WHERE account_id = $1 AND state = 'OPEN'", [account['account_id']]);
    expect(cards.map((c) => c['reason'])).toEqual(['CHECK_NOT_CONFIRMED', 'CHECK_NOT_CONFIRMED', 'CHECK_NOT_CONFIRMED']);

    // Still READY, and the box still gets the account's next car.
    expect(await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account['account_id']])).toEqual({ status: 'READY' });
    const vehicle = await addTestVehicle(t, account['dealership_id']);
    await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
    const next = (await claimJob(t.cloud, device))!;
    expect(next.kind).toBe('CREATE_LISTING');
    await beginSend(t.cloud, device, next.job_id, next.attempt_no);
    await completeJob(t.cloud, device, next.job_id, { attempt_no: next.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: 'tm-ac7' } });

    // Only "Pause this account" stops it.
    await pauseAccountFromUnknownWatchCard(t.cloud, t.admin, cards[0]!['card_id']);
    expect(await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account['account_id']])).toMatchObject({ status: 'NEEDS_ATTENTION' });
    const another = await addTestVehicle(t, account['dealership_id']);
    await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: another['vehicle_id'] });
    expect(await claimJob(t.cloud, device)).toBeNull(); // queued, but the paused account's box gets nothing
  });
});

describe('the dashboard card (AC6): on the dealership overview, with "Pause this account" and "Keep going"', () => {
  let server: CloudServer;
  let n = 0;
  beforeAll(async () => {
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  });
  afterAll(async () => {
    await server.close();
  });

  async function signIn(tenantId: string): Promise<{ client: CookieClient; csrf: string }> {
    const who = { email: `uw-staff${++n}-${newId('s')}@dashboard.test`, password: 'watch-pass-1' };
    await createStaffUser(t.cloud, { tenantId, email: who.email, role: 'tenant_admin', password: who.password });
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    expect((await client.postForm('/admin/login', { email: who.email, password: who.password, csrf, next: '' })).status).toBe(303);
    return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };
  }
  const cardState = async (id: string) => (await t.cloud.db.one('SELECT state FROM unknown_watch_cards WHERE card_id = $1', [id]))!['state'];

  it('shows the salesperson, the car, when and why in dealership words; the buttons work, tenant-checked', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    const listing = (job['payload'] as { listing: { year: number; make: string; model: string } }).listing;
    const { card } = await openUnknownWatchCard(t.cloud.db, job, 'CHECK_NOT_CONFIRMED');
    const second = (await openUnknownWatchCard(t.cloud.db, await unknownCreate(device, account), 'CHECK_CANNOT_RUN')).card;
    const staff = await signIn(t.tenantId);

    const res = await staff.client.request(overviewPath(t.dealershipId));
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain(`data-need="UNKNOWN_WATCH"`);
    expect(body).toContain('Sam Seller');
    expect(body).toContain(`${listing.year} ${listing.make} ${listing.model}`);
    expect(body).toContain("Meta Lister looked several times and couldn&#39;t confirm it");
    expect(body).toContain("Meta Lister can&#39;t look right now and tries again by itself");
    expect(body).toContain(`action="/admin/unknown-watch/cards/${card['card_id']}/keep-going"`);
    expect(body).toContain(`action="/admin/unknown-watch/cards/${card['card_id']}/pause-account"`);
    expect(body).toContain('Pause this account');
    expect(body).toContain('Keep going');

    // Another tenant: 404, nothing changes.
    const other = await createTenant(t.cloud, `Other ${newId('x')}`);
    const outsider = await signIn(other.tenant_id);
    expect((await outsider.client.postForm(`/admin/unknown-watch/cards/${card['card_id']}/pause-account`, { csrf: outsider.csrf })).status).toBe(404);
    expect((await outsider.client.postForm(`/admin/unknown-watch/cards/${card['card_id']}/keep-going`, { csrf: outsider.csrf })).status).toBe(404);
    expect(await cardState(card['card_id'])).toBe('OPEN');

    // Keep going: back to the overview; pressing it again is a 409.
    const kept = await staff.client.postForm(`/admin/unknown-watch/cards/${card['card_id']}/keep-going`, { csrf: staff.csrf });
    expect(kept.status).toBe(303);
    expect(kept.headers.get('location')).toBe(overviewPath(t.dealershipId));
    expect(await cardState(card['card_id'])).toBe('KEPT_GOING');
    expect((await staff.client.postForm(`/admin/unknown-watch/cards/${card['card_id']}/keep-going`, { csrf: staff.csrf })).status).toBe(409);

    // Pause this account.
    expect((await staff.client.postForm(`/admin/unknown-watch/cards/${second['card_id']}/pause-account`, { csrf: staff.csrf })).status).toBe(303);
    expect(await cardState(second['card_id'])).toBe('PAUSED');
    expect(await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account['account_id']])).toEqual({ status: 'NEEDS_ATTENTION' });
    expect(await (await staff.client.request(overviewPath(t.dealershipId))).text()).not.toContain(second['card_id']);
  });
});
