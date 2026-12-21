import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import { solidPng } from './helpers/png.js';
import { Stack } from './helpers/stack.js';

/**
 * The lean vertical slice, end to end, on the owned test app:
 * cloud job -> separate worker process -> persistent account browser -> testmarket create / update
 * -> simulated buyer inquiry -> inbox sync -> lead -> automatic reply -> retire.
 */

const VIN = '1M8GDM9AXKP042788';
const photos = [solidPng(32, 24, [180, 20, 20]), solidPng(32, 24, [20, 20, 180])];
let s: Stack;

beforeAll(async () => {
  s = await Stack.start('slice');
  await s.startWorker();
});

afterAll(async () => {
  if (!s) return;
  s.evidence.writeSummary(['Flow: create -> update -> inquiry -> sync -> lead -> reply -> sync again -> retire (one vehicle, one account).']);
  await s.close();
});

describe('lean vertical slice on testmarket', () => {
  it('takes one vehicle from the cloud to a live, updated, answered and retired listing with a recorded lead', async () => {
    const ev = s.evidence;

    // 1. One vehicle enters the system (dealer-supplied facts and photos).
    const vehicle = await s.admin('POST', '/v1/admin/vehicles', {
      dealership_id: s.t.dealershipId,
      vin: VIN,
      stock_number: 'T1001',
      year: 2021,
      make: 'Toyota',
      model: 'Camry',
      trim: 'SE',
      mileage: 42115,
      price_cents: 2_399_500,
      description: 'One owner. Dealer-supplied description.',
      photos: photos.map((p) => ({ content_type: 'image/png', data_base64: p.toString('base64') })),
    });
    ev.record('vehicle.created', { vehicle_id: vehicle.vehicle_id, version: vehicle.version });

    // 2. Cloud job -> worker -> browser -> testmarket create, verified independently.
    const created = await s.admin('POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: vehicle.vehicle_id });
    const createJob = await s.waitForJob(created.job.job_id, ['VERIFIED']);
    let listing = (await s.admin('GET', '/v1/admin/listings')).find((l: { listing_id: string }) => l.listing_id === created.listing.listing_id);
    let truth = s.truth().listings.filter((l) => l.vin === VIN);
    expect(listing).toMatchObject({ status: 'LIVE', verified_vehicle_version: 1 });
    expect(truth).toHaveLength(1);
    expect(truth[0]).toMatchObject({ listingId: listing.external_listing_id, price: 23995, mileage: 42115, status: 'ACTIVE', title: '2021 Toyota Camry SE' });
    const tmPhotos = s.truth().photos.filter((p) => truth[0]!.photoIds.includes(p.photoId)).map((p) => p.sha256);
    expect(tmPhotos).toEqual(photos.map((p) => sha256Hex(p)));
    expect(createJob.attempt_no).toBe(1);
    ev.gate('C-create', 'CREATE_LISTING verified on testmarket with matching facts and photos', true, {
      job_id: createJob.job_id,
      external_listing_id: listing.external_listing_id,
      evidence: createJob.result.evidence,
    });

    // 3. Price change -> new vehicle version -> UPDATE_LISTING against the same external id.
    await s.admin('PATCH', `/v1/admin/vehicles/${vehicle.vehicle_id}`, { price_cents: 2_249_500 });
    const updated = await s.admin('POST', `/v1/admin/listings/${listing.listing_id}/update`);
    await s.waitForJob(updated.job.job_id, ['VERIFIED']);
    truth = s.truth().listings.filter((l) => l.vin === VIN);
    expect(truth).toHaveLength(1);
    expect(truth[0]).toMatchObject({ listingId: listing.external_listing_id, price: 22495, version: 2 });
    ev.gate('C-update', 'UPDATE_LISTING verified on the same testmarket listing', true, { job_id: updated.job.job_id, price: 22495 });

    // 4. A simulated buyer writes in (the outside world, via testmarket's control API).
    const inquiry = await s.controlTm('/__control/buyer-message', {
      listingId: listing.external_listing_id,
      buyerName: 'Jordan Buyer',
      body: 'Hi! Is the Camry still available?',
    });
    ev.record('buyer.inquiry_sent', inquiry);

    // 5. Inbox sync -> lead with provenance -> automatic grounded reply.
    const sync = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    await s.waitForJob(sync.job.job_id, ['VERIFIED']);
    const lead = (await s.admin('GET', '/v1/admin/leads')).find((l: { external_thread_id: string }) => l.external_thread_id === inquiry.threadId);
    expect(lead).toMatchObject({
      tenant_id: s.t.tenantId,
      dealership_id: s.t.dealershipId,
      account_id: s.accountId,
      listing_id: listing.listing_id,
      vehicle_id: vehicle.vehicle_id,
      external_listing_id: listing.external_listing_id,
      buyer_handle: 'Jordan Buyer',
      first_external_message_id: inquiry.messageId,
      first_message_body: 'Hi! Is the Camry still available?',
    });
    const replyJob = (await s.admin('GET', `/v1/admin/jobs?account_id=${s.accountId}`)).find((j: { kind: string }) => j.kind === 'SEND_REPLY');
    await s.waitForJob(replyJob.job_id, ['VERIFIED']);
    const expectedReply =
      "Hi Jordan, thanks for your message about the 2021 Toyota Camry SE. It's available at $22,495. When would you like to come see it or take a test drive?";
    const thread = s.truth().messages.filter((m) => m.threadId === inquiry.threadId);
    expect(thread.map((m) => [m.direction, m.body])).toEqual([
      ['BUYER', 'Hi! Is the Camry still available?'],
      ['SELLER', expectedReply],
    ]);
    const repliedLead = (await s.admin('GET', '/v1/admin/leads')).find((l: { lead_id: string }) => l.lead_id === lead.lead_id);
    expect(repliedLead.status).toBe('REPLIED');
    ev.gate('D-lead', 'Simulated inquiry -> reply -> lead with dealership/account/listing/vehicle/thread attribution', true, {
      lead_id: lead.lead_id,
      reply_job_id: replyJob.job_id,
      reply_text: expectedReply,
    });

    // 6. Syncing again changes nothing: no second lead, no second reply.
    const resync = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    await s.waitForJob(resync.job.job_id, ['VERIFIED']);
    const jobsAfter = await s.admin('GET', `/v1/admin/jobs?account_id=${s.accountId}`);
    expect(jobsAfter.filter((j: { kind: string }) => j.kind === 'SEND_REPLY')).toHaveLength(1);
    expect((await s.admin('GET', '/v1/admin/leads')).filter((l: { external_thread_id: string }) => l.external_thread_id === inquiry.threadId)).toHaveLength(1);
    expect(s.truth().messages.filter((m) => m.threadId === inquiry.threadId && m.direction === 'SELLER')).toHaveLength(1);
    ev.gate('E-dedupe-inbox', 'Re-reading the inbox creates no duplicate lead or reply', true, { resync_job_id: resync.job.job_id });

    // 7. Retire.
    const retired = await s.admin('POST', `/v1/admin/listings/${listing.listing_id}/retire`);
    await s.waitForJob(retired.job.job_id, ['VERIFIED']);
    listing = (await s.admin('GET', '/v1/admin/listings')).find((l: { listing_id: string }) => l.listing_id === listing.listing_id);
    expect(listing.status).toBe('RETIRED');
    truth = s.truth().listings.filter((l) => l.vin === VIN);
    expect(truth).toHaveLength(1);
    expect(truth[0]!.status).toBe('SOLD');
    ev.gate('C-retire', 'RETIRE_LISTING verified (testmarket shows SOLD)', true, { job_id: retired.job.job_id });

    // Every job in the run: one attempt each, nothing retried, nothing unknown.
    const all = await s.admin('GET', `/v1/admin/jobs?account_id=${s.accountId}`);
    ev.record('jobs.final', all);
    expect(all.every((j: { state: string; attempt_no: number }) => j.state === 'VERIFIED' && j.attempt_no === 1)).toBe(true);
  });
});
