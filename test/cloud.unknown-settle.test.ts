// D94 (#374): every UNKNOWN gets a yes or a no. The rule (decideUnknown) is a pure function; the sweep runs on testmarket
// and simulated Facebook accounts in the PGlite test cloud: no Facebook, no live box.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { beginSend, claimJob, completeJob, requestListingCreate, requestListingRetire, requestReconcile } from '../src/cloud/services/jobs.js';
import { decideUnknown, type UnknownFacts } from '../src/cloud/services/unknown-settle.js';
import { openUnknownWatchCard, runUnknownWatch } from '../src/cloud/services/unknown-watch.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

const ENDED = new Date('2026-12-09T18:00:00Z');
const after = (minutes: number) => new Date(ENDED.getTime() + minutes * 60_000);
const absent = (minutes: number) => ({ jobId: `look_${minutes}`, present: false, externalListingId: null, finishedAt: after(minutes) });
const seen = (minutes: number, id: string | null) => ({ jobId: `look_${minutes}`, present: true, externalListingId: id, finishedAt: after(minutes) });
const create = (over: Partial<UnknownFacts> = {}): UnknownFacts => ({ kind: 'CREATE_LISTING', endedAt: ENDED, result: {}, looks: [], twinOpen: false, publishedIdTaken: false, accountRemoved: false, ...over });
const reply = (over: Partial<UnknownFacts> = {}): UnknownFacts => create({ kind: 'SEND_REPLY', ...over });

describe('decideUnknown: a post', () => {
  it('yes: the id Publish gave is the listing the box then saw, whatever differs in its text (the four live posts)', () => {
    const own = { found: true, diffs: ['description'], published_listing_id: '2287517742118226', external_listing_id: '2287517742118226' };
    expect(decideUnknown(create({ result: own }))).toEqual({ happened: true, because: 'PUBLISHED_ID_SEEN', externalListingId: '2287517742118226', lookJobId: null });
  });

  it('yes: a later look sees the id Publish gave', () => {
    const facts = create({ result: { published_listing_id: '111222333' }, looks: [seen(20, '111222333')] });
    expect(decideUnknown(facts)).toEqual({ happened: true, because: 'PUBLISHED_ID_SEEN', externalListingId: '111222333', lookJobId: 'look_20' });
  });

  it('yes, and never no: the box read the id on the account after Publish, even when no later look finds it', () => {
    const published = { found: false, published_listing_id: '111222333' };
    const yes = { happened: true, because: 'PUBLISHED_ID_SEEN', externalListingId: '111222333', lookJobId: null };
    expect(decideUnknown(create({ result: published }))).toEqual(yes);
    expect(decideUnknown(create({ result: published, looks: [absent(1), absent(15), absent(180)] }))).toEqual(yes);
    expect(decideUnknown(create({ result: published, accountRemoved: true, looks: [absent(1)] }))).toEqual(yes);
  });

  it('neither yes nor no: another listing was seen in its place, or the id already belongs to another post', () => {
    const other = { found: true, diffs: ['listing_id_mismatch'], published_listing_id: '111222333', external_listing_id: '999888777' };
    expect(decideUnknown(create({ result: other }))).toBeNull();
    expect(decideUnknown(create({ result: other, looks: [absent(1), absent(15), absent(180)] }))).toBeNull();
    expect(decideUnknown(create({ result: { published_listing_id: '111222333' }, looks: [seen(20, '999888777')] }))).toBeNull();
    expect(decideUnknown(create({ result: { published_listing_id: '111222333' }, publishedIdTaken: true, looks: [absent(1), absent(15), absent(180)] }))).toBeNull();
    // Seen later after all.
    expect(decideUnknown(create({ result: other, looks: [seen(20, '111222333')] }))).toMatchObject({ happened: true, lookJobId: 'look_20' });
  });

  it('yes: Publish gave no id, none was there before, and one is there now that belongs to no other post', () => {
    const facts = create({ looks: [seen(20, '444555666')] });
    expect(decideUnknown(facts)).toEqual({ happened: true, because: 'NEW_LISTING_AFTER_PUBLISH', externalListingId: '444555666', lookJobId: 'look_20' });
    expect(decideUnknown({ ...facts, twinOpen: true })).toBeNull();
    expect(decideUnknown(create({ looks: [seen(20, null)] }))).toBeNull();
  });

  it('no: three looks in a row without it, the last at least three hours later', () => {
    expect(decideUnknown(create({ looks: [absent(1), absent(15)] }))).toBeNull();
    expect(decideUnknown(create({ looks: [absent(1), absent(15), absent(179)] }))).toBeNull();
    expect(decideUnknown(create({ looks: [absent(1), absent(15), absent(180)] }))).toEqual({ happened: false, because: 'LOOKED_AND_NOT_THERE', looks: 3 });
  });

  it('a look that could not read the page is no answer: it neither counts nor breaks the row', () => {
    const unread = { jobId: 'look_x', present: null, externalListingId: null, finishedAt: after(30) };
    expect(decideUnknown(create({ looks: [absent(1), unread, absent(180)] }))).toBeNull();
    expect(decideUnknown(create({ looks: [absent(1), unread, absent(15), absent(180)] }))).toEqual({ happened: false, because: 'LOOKED_AND_NOT_THERE', looks: 3 });
  });

  it('a look that saw something starts the count again', () => {
    expect(decideUnknown(create({ twinOpen: true, looks: [absent(1), absent(15), seen(60, '444555666'), absent(200)] }))).toBeNull();
  });

  it('a removed account can not be looked at again: its last looks decide (the November post); never looked at stays open', () => {
    expect(decideUnknown(create({ accountRemoved: true, looks: [absent(44), absent(264)] }))).toEqual({ happened: false, because: 'ACCOUNT_REMOVED', looks: 2 });
    expect(decideUnknown(create({ accountRemoved: true }))).toBeNull();
    expect(decideUnknown(create({ accountRemoved: true, twinOpen: true, looks: [absent(1), seen(30, '444555666')] }))).toBeNull();
  });
});

describe('decideUnknown: a reply', () => {
  it('no: three looks in a row without it, the last at least an hour later (a buyer is waiting)', () => {
    expect(decideUnknown(reply({ looks: [absent(1), absent(15), absent(59)] }))).toBeNull();
    expect(decideUnknown(reply({ looks: [absent(1), absent(15), absent(60)] }))).toEqual({ happened: false, because: 'LOOKED_AND_NOT_THERE', looks: 3 });
  });
});

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

async function seller(): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t);
  return { device, account: await addTestAccount(t, device) };
}

async function unknownCreate(device: DevicePrincipal, account: Row, result: Record<string, unknown> = {}): Promise<Row> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result });
  return jobOf(envelope.job_id);
}

const jobOf = async (jobId: string) => (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]))!;
const listingOf = async (job: Row) => (await t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [job['payload'].listing.listing_id]))!;
const operationOf = async (job: Row) => (await t.cloud.db.one('SELECT state FROM business_operations WHERE operation_id = $1', [job['operation_id']]))!['state'];
const looksOf = (job: Row) =>
  t.cloud.db.query("SELECT job_id, state, failure_reason FROM jobs WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1 ORDER BY created_at, job_id", [job['job_id']]);
const auditsOf = (job: Row, action: string) => t.cloud.db.query('SELECT actor_type, data FROM audit_events WHERE target = $1 AND action = $2', [job['job_id'], action]);
const later = (job: Row, minutes: number) => new Date(new Date(job['updated_at']).getTime() + minutes * 60_000);

/** The box runs the waiting look and reports `result`; the look is dated `at` (the sweep's clock is injected). */
async function look(device: DevicePrincipal, result: Record<string, unknown>, at: Date): Promise<string> {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope.kind).toBe('VERIFY_OPERATION');
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result });
  await t.cloud.db.query('UPDATE jobs SET finished_at = $2 WHERE job_id = $1', [envelope.job_id, at]);
  return envelope.job_id;
}

const POSTED = { found: true, diffs: ['description'], published_listing_id: '1000000000000277', external_listing_id: '1000000000000277', description_sha256: 'ab'.repeat(32) };
const NOT_THERE = { present: false, absence_definitive: false };

describe('the sweep settles what is already known', () => {
  it('a post whose id was seen becomes posted without another look: listing LIVE with its id and link, the difference kept as a note, its card and waiting look closed', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account, POSTED);
    await t.cloud.db.query("UPDATE accounts SET platform = 'facebook_marketplace' WHERE account_id = $1", [account['account_id']]);
    const yesterday = new Date(Date.now() - 30 * 3_600_000);
    await t.cloud.db.query('UPDATE jobs SET updated_at = $2, finished_at = NULL WHERE job_id = $1', [job['job_id'], yesterday]);
    const { card } = await openUnknownWatchCard(t.cloud.db, job, 'CHECK_NOT_CONFIRMED');

    const sweep = await runUnknownWatch(t.cloud);
    expect(sweep.settled).toContainEqual({ jobId: job['job_id'], happened: true, because: 'PUBLISHED_ID_SEEN' });
    const settled = await jobOf(job['job_id']);
    expect(settled).toMatchObject({ state: 'VERIFIED', failure_reason: null });
    // It was posted when the box posted it, not when it was settled: the overview's "posted in 24 hours" stays true.
    expect(new Date(settled['finished_at'])).toEqual(yesterday);
    expect(settled['result']).toMatchObject({ external_listing_id: '1000000000000277', diffs: ['description'] });
    expect(await operationOf(job)).toBe('DONE');
    expect(await listingOf(job)).toMatchObject({
      status: 'LIVE',
      external_listing_id: '1000000000000277',
      external_url: 'https://www.facebook.com/marketplace/item/1000000000000277/',
      verified_vehicle_version: job['payload'].listing.vehicle_version,
      description_sha256: 'ab'.repeat(32),
    });
    expect(await looksOf(job)).toEqual([]);
    expect(await t.cloud.db.one('SELECT state, resolved_by FROM unknown_watch_cards WHERE card_id = $1', [card['card_id']])).toEqual({ state: 'KEPT_GOING', resolved_by: 'unknown-watch' });
    expect(await auditsOf(job, 'RECONCILED_PRESENT')).toEqual([{ actor_type: 'system', data: { because: 'PUBLISHED_ID_SEEN', external_listing_id: '1000000000000277', look_job_id: null, diffs: ['description'] } }]);
    // Settled once: the next sweep finds nothing.
    expect((await runUnknownWatch(t.cloud)).settled.map((s) => s.jobId)).not.toContain(job['job_id']);
  });

  it('a waiting look is cancelled with the job it was for', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account, POSTED);
    await requestReconcile(t.cloud, t.admin, job['job_id']);
    await runUnknownWatch(t.cloud);
    expect(await looksOf(job)).toMatchObject([{ state: 'CANCELLED', failure_reason: 'TARGET_SETTLED' }]);
    expect((await jobOf(job['job_id']))['state']).toBe('VERIFIED');
  });

  it('a listing another post of the account already has is not taken for this one', async () => {
    const { device, account } = await seller();
    const first = await unknownCreate(device, account, { ...POSTED, published_listing_id: '5550001', external_listing_id: '5550001' });
    await runUnknownWatch(t.cloud);
    expect((await listingOf(first))['external_listing_id']).toBe('5550001');
    const second = await unknownCreate(device, account);
    await runUnknownWatch(t.cloud);
    await look(device, { present: true, matches: false, diffs: ['not_identified'], target_result: { external_listing_id: '5550001' } }, later(second, 1));
    await runUnknownWatch(t.cloud, later(second, 2));
    expect((await jobOf(second['job_id']))['state']).toBe('UNKNOWN');
  });

  it('two unknown posts of the same car at the same price: one listing is not enough to say which', async () => {
    const { device, account } = await seller();
    const a = await unknownCreate(device, account);
    const b = await unknownCreate(device, account);
    await runUnknownWatch(t.cloud);
    const card = { present: true, matches: false, diffs: ['not_identified'], target_result: { external_listing_id: '5550002' } };
    await look(device, card, later(b, 1));
    await look(device, card, later(b, 1));
    await runUnknownWatch(t.cloud, later(b, 2));
    expect([(await jobOf(a['job_id']))['state'], (await jobOf(b['job_id']))['state']]).toEqual(['UNKNOWN', 'UNKNOWN']);
  });
});

describe('the sweep keeps looking until it knows', () => {
  it('one UNKNOWN is enough to look; three spaced looks without it are a no, and the post goes back to be planned, not straight out', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    await runUnknownWatch(t.cloud, later(job, 0));
    await runUnknownWatch(t.cloud, later(job, 1));
    expect(await looksOf(job)).toHaveLength(1); // one at a time
    await look(device, NOT_THERE, later(job, 1));

    await runUnknownWatch(t.cloud, later(job, 10));
    expect(await looksOf(job)).toHaveLength(1);
    await runUnknownWatch(t.cloud, later(job, 15));
    expect(await looksOf(job)).toHaveLength(2);
    await look(device, NOT_THERE, later(job, 16));

    await runUnknownWatch(t.cloud, later(job, 170));
    expect(await looksOf(job)).toHaveLength(2);
    await runUnknownWatch(t.cloud, later(job, 180));
    expect(await looksOf(job)).toHaveLength(3);
    expect((await jobOf(job['job_id']))['state']).toBe('UNKNOWN');
    await look(device, NOT_THERE, later(job, 181));

    const sweep = await runUnknownWatch(t.cloud, later(job, 182));
    expect(sweep.settled).toContainEqual({ jobId: job['job_id'], happened: false, because: 'LOOKED_AND_NOT_THERE' });
    expect(await jobOf(job['job_id'])).toMatchObject({ state: 'FAILED', failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });
    expect(await operationOf(job)).toBe('FAILED');
    expect((await listingOf(job))['status']).toBe('PENDING_CREATE');
    expect(await t.cloud.db.one("SELECT count(*)::int AS n FROM jobs WHERE operation_id = $1", [job['operation_id']])).toEqual({ n: 1 });
    expect(await auditsOf(job, 'RECONCILED_ABSENT')).toEqual([{ actor_type: 'system', data: { because: 'LOOKED_AND_NOT_THERE', looks: 3 } }]);
    expect(await t.cloud.db.query('SELECT 1 FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']])).toEqual([]);
  });

  it('after three looks without an answer staff get a card, and it goes on looking every six hours', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    for (const [i, minutes] of [0, 15, 180].entries()) {
      await runUnknownWatch(t.cloud, later(job, minutes));
      expect(await t.cloud.db.query('SELECT 1 FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']]), `before look ${i + 1}`).toEqual([]);
      await look(device, { present: true, matches: false }, later(job, minutes + 1));
    }
    await runUnknownWatch(t.cloud, later(job, 190));
    expect(await t.cloud.db.query('SELECT reason, state FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']])).toEqual([{ reason: 'CHECK_NOT_CONFIRMED', state: 'OPEN' }]);
    expect(await looksOf(job)).toHaveLength(3);
    await runUnknownWatch(t.cloud, later(job, 181 + 6 * 60));
    expect(await looksOf(job)).toHaveLength(4);
  });

  it('a card closes by itself once its job is settled some other way', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    const { card } = await openUnknownWatchCard(t.cloud.db, job, 'CHECK_CANNOT_RUN');
    await runUnknownWatch(t.cloud);
    await look(device, { present: true, matches: true, target_result: { external_listing_id: 'tm-1' } }, later(job, 1));
    expect((await jobOf(job['job_id']))['state']).toBe('VERIFIED');
    await runUnknownWatch(t.cloud);
    expect(await t.cloud.db.one('SELECT state, resolved_by FROM unknown_watch_cards WHERE card_id = $1', [card['card_id']])).toEqual({ state: 'KEPT_GOING', resolved_by: 'unknown-watch' });
  });

  it('the post of a removed account closes from its last looks, and nothing new is asked of that account', async () => {
    const { device, account } = await seller();
    const job = await unknownCreate(device, account);
    for (const minutes of [0, 15]) {
      await runUnknownWatch(t.cloud, later(job, minutes));
      await look(device, NOT_THERE, later(job, minutes + 1));
    }
    await t.cloud.db.query("UPDATE accounts SET status = 'DISABLED', removed_at = now() WHERE account_id = $1", [account['account_id']]);
    await runUnknownWatch(t.cloud, later(job, 20));
    expect(await jobOf(job['job_id'])).toMatchObject({ state: 'FAILED', failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });
    expect(await auditsOf(job, 'RECONCILED_ABSENT')).toEqual([{ actor_type: 'system', data: { because: 'ACCOUNT_REMOVED', looks: 2 } }]);
    expect(await t.cloud.db.query('SELECT 1 FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']])).toEqual([]);
  });

  it('a take-down that did not happen leaves the listing live and queues nothing by itself: the planner asks again, through its gate', async () => {
    const { device, account } = await seller();
    const posted = await unknownCreate(device, account, { ...POSTED, published_listing_id: '5550003', external_listing_id: '5550003' });
    await runUnknownWatch(t.cloud);
    await requestListingRetire(t.cloud, t.admin, (await listingOf(posted))['listing_id']);
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', result: { observed_status: 'ACTIVE' } });
    const job = await jobOf(envelope.job_id);
    for (const minutes of [0, 15, 180]) {
      await runUnknownWatch(t.cloud, later(job, minutes));
      await look(device, { present: false, matches: false, absence_definitive: false }, later(job, minutes));
    }
    await runUnknownWatch(t.cloud, later(job, 181));
    expect(await jobOf(job['job_id'])).toMatchObject({ state: 'FAILED', failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });
    expect(await operationOf(job)).toBe('FAILED');
    expect((await listingOf(posted))['status']).toBe('LIVE');
    expect(await claimJob(t.cloud, device)).toBeNull();
  });

  it("an id that is another post's is left for staff: no error on every sweep", async () => {
    const { device, account } = await seller();
    await unknownCreate(device, account, { ...POSTED, published_listing_id: '5550004', external_listing_id: '5550004' });
    await runUnknownWatch(t.cloud);
    const second = await unknownCreate(device, account, { ...POSTED, published_listing_id: '5550004', external_listing_id: '5550004' });
    const sweep = await runUnknownWatch(t.cloud);
    expect(sweep.errors).toEqual([]);
    expect((await jobOf(second['job_id']))['state']).toBe('UNKNOWN');
    expect(await looksOf(second)).toHaveLength(1);
  });
});
