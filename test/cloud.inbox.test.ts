import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob, requestListingCreate } from '../src/cloud/services/jobs.js';
import { InboxReportSchema, type InboxThread } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

/** An account with one LIVE listing whose external id is `externalId`. */
async function liveListing(externalId: string) {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t);
  const { job, listing } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, job.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, job.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `http://tm/listings/${externalId}` },
  });
  return { device, account, vehicle, listing };
}

const thread = (externalListingId: string, messages: InboxThread['messages']): InboxThread => ({
  external_thread_id: `tmt_${externalListingId}`,
  external_listing_id: externalListingId,
  buyer_handle: 'Jordan Buyer',
  messages,
});

const inbound = (id: string, body: string) => ({ external_message_id: id, direction: 'IN' as const, body, sent_at: '2026-11-06T10:00:00.000Z' });

async function replyJobs(device: DevicePrincipal) {
  return t.cloud.db.query("SELECT * FROM jobs WHERE device_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at", [device.deviceId]);
}

describe('inbox ingestion', () => {
  it('records one attributed lead and one grounded reply for a new inquiry, and nothing new on re-send', async () => {
    const { device, account, vehicle, listing } = await liveListing('tml_one');
    const report = { account_id: account.account_id, threads: [thread('tml_one', [inbound('tmm_1', 'Is this still available?')])] };

    const first = await ingestInbox(t.cloud, device, report);
    expect(first).toMatchObject({ new_messages: 1, new_leads: 1 });
    expect(first.reply_jobs).toHaveLength(1);

    const lead = await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1', [account.account_id]);
    expect(lead).toMatchObject({
      status: 'NEW',
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      listing_id: listing.listing_id,
      vehicle_id: vehicle.vehicle_id,
      external_thread_id: 'tmt_tml_one',
      buyer_handle: 'Jordan Buyer',
      first_external_message_id: 'tmm_1',
    });

    const [reply] = await replyJobs(device);
    expect(reply!.payload).toMatchObject({ external_thread_id: 'tmt_tml_one', in_reply_to_external_message_id: 'tmm_1', lead_id: lead!.lead_id });
    expect(reply!.payload.text).toBe(
      "Hi Jordan, thanks for your message about the 2021 Toyota Camry SE. It's available at $23,995. When would you like to come see it or take a test drive?",
    );

    const again = await ingestInbox(t.cloud, device, report);
    expect(again).toMatchObject({ new_messages: 0, new_leads: 0 });
    expect(await replyJobs(device)).toHaveLength(1);
  });

  it('answers a second buyer message with a second reply', async () => {
    const { device, account } = await liveListing('tml_two');
    await ingestInbox(t.cloud, device, { account_id: account.account_id, threads: [thread('tml_two', [inbound('tmm_a', 'Hi')])] });
    await ingestInbox(t.cloud, device, {
      account_id: account.account_id,
      threads: [
        thread('tml_two', [
          inbound('tmm_a', 'Hi'),
          { external_message_id: 'tmm_b', direction: 'OUT', body: 'Hello!', sent_at: '2026-11-06T10:01:00.000Z' },
          inbound('tmm_c', 'Can I see it Saturday?'),
        ]),
      ],
    });
    const replies = await replyJobs(device);
    expect(replies.map((r) => r.payload.in_reply_to_external_message_id)).toEqual(['tmm_a', 'tmm_c']);
  });

  // D89: a reply that was not sent is asked for again on the next reports, with its own text, three tickets in all;
  // the reopen is audited as OPERATION_REREQUESTED by the auto-reply actor.
  it('asks again for a reply that was not sent, three tickets in all, with the same text', async () => {
    const { device, account } = await liveListing('tml_retry');
    const report = { account_id: account.account_id, threads: [thread('tml_retry', [inbound('tmm_r', 'Is this still available?')])] };
    expect((await ingestInbox(t.cloud, device, report)).reply_jobs).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      const envelope = await claimJob(t.cloud, device);
      await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: {} });
      expect((await ingestInbox(t.cloud, device, report)).reply_jobs).toHaveLength(i < 2 ? 1 : 0);
    }
    const replies = await replyJobs(device);
    expect(replies.map((r) => r.state)).toEqual(['FAILED', 'FAILED', 'FAILED']);
    expect(new Set(replies.map((r) => r.payload.text)).size).toBe(1);
    const audits = await t.cloud.db.query("SELECT actor_id, data FROM audit_events WHERE action = 'OPERATION_REREQUESTED' AND target = $1", [replies[0]!.operation_id]);
    expect(audits.map((a) => [a.actor_id, a.data.previous_state, a.data.previous_reason])).toEqual([
      ['inbox-auto-reply', 'FAILED', 'PRECONDITION_FAILED'],
      ['inbox-auto-reply', 'FAILED', 'PRECONDITION_FAILED'],
    ]);
  });

  // #374, live 2026-12-08: Facebook's label for the listing card, reported as a buyer bubble by an older box, sat after
  // the buyer's newest message; the card's earlier reply made the chat look answered and the buyer's message waited.
  it('passes over the attachment label of the listing card: never the latest or the first buyer message, never answered', async () => {
    const CARD = 'One rich content attachment attached';
    const { device, account } = await liveListing('tml_card');
    const report = (messages: InboxThread['messages']) => ({ account_id: account.account_id, threads: [thread('tml_card', messages)] });
    // A card first: the lead starts at the buyer's own first message.
    await ingestInbox(t.cloud, device, report([inbound('tmm_card1', CARD), inbound('tmm_hi', 'Hi, is this available?')]));
    const lead = await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1', [account.account_id]);
    expect(lead).toMatchObject({ first_external_message_id: 'tmm_hi' });
    // The buyer's next message with a card after it: the reply answers the message, not the card.
    await ingestInbox(t.cloud, device, report([
      inbound('tmm_card1', CARD),
      inbound('tmm_hi', 'Hi, is this available?'),
      { external_message_id: 'tmm_out', direction: 'OUT', body: 'Hello!', sent_at: '2026-11-06T10:01:00.000Z' },
      inbound('tmm_sat', 'Can I see it Saturday?'),
      inbound('tmm_card2', CARD),
    ]));
    expect((await replyJobs(device)).map((r) => r.payload.in_reply_to_external_message_id)).toEqual(['tmm_hi', 'tmm_sat']);
    // Our reply, then a card again: nothing is owed and nothing is asked.
    const after = await ingestInbox(t.cloud, device, report([
      inbound('tmm_hi', 'Hi, is this available?'),
      inbound('tmm_sat', 'Can I see it Saturday?'),
      { external_message_id: 'tmm_out2', direction: 'OUT', body: 'Saturday works.', sent_at: '2026-11-06T10:03:00.000Z' },
      inbound('tmm_card3', CARD),
    ]));
    expect(after.reply_jobs).toEqual([]);
    // A chat holding only a card is no buyer's chat.
    const { device: d2, account: a2 } = await liveListing('tml_cardonly');
    const only = await ingestInbox(t.cloud, d2, { account_id: a2.account_id, threads: [thread('tml_cardonly', [inbound('tmm_c', CARD)])] });
    expect(only).toMatchObject({ new_leads: 0, reply_jobs: [] });
  });

  it('does not reply when our message is already the latest one', async () => {
    const { device, account } = await liveListing('tml_three');
    const result = await ingestInbox(t.cloud, device, {
      account_id: account.account_id,
      threads: [
        thread('tml_three', [
          inbound('tmm_x', 'Hi'),
          { external_message_id: 'tmm_y', direction: 'OUT', body: 'Hello!', sent_at: '2026-11-06T10:01:00.000Z' },
        ]),
      ],
    });
    expect(result.reply_jobs).toHaveLength(0);
  });

  it('flags an inquiry about a listing we do not know for review, without replying', async () => {
    const { device, account } = await liveListing('tml_four');
    const result = await ingestInbox(t.cloud, device, { account_id: account.account_id, threads: [thread('tml_mystery', [inbound('tmm_q', 'Hello?')])] });
    expect(result.reply_jobs).toHaveLength(0);
    expect(await t.cloud.db.one('SELECT status, listing_id FROM leads WHERE external_thread_id = $1', ['tmt_tml_mystery'])).toMatchObject({
      status: 'NEEDS_REVIEW',
      listing_id: null,
    });
  });

  it('stores the optional listing title and price of a listing that is not ours; an older report without them still ingests (ai-8)', async () => {
    const { device, account } = await liveListing('tml_six');
    const leadOf = (thread: string) => t.cloud.db.one('SELECT status, listing_id, listed_title, listed_price_cents FROM leads WHERE external_thread_id = $1', [thread]);
    // A report from worker 0.1.0-ed7c047: no title, no price. Same protocol version, same result as before.
    const old = InboxReportSchema.parse({ account_id: account.account_id, threads: [thread('tml_own', [inbound('tmm_own_1', 'Hello?')])] });
    expect(old.threads[0]).not.toHaveProperty('listing_title');
    expect(await ingestInbox(t.cloud, device, old)).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
    expect(await leadOf('tmt_tml_own')).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, listed_title: null, listed_price_cents: null });

    // A newer report carries them: stored on the lead, which keeps its status and provenance.
    const newer = InboxReportSchema.parse({
      account_id: account.account_id,
      threads: [{ ...thread('tml_own', [inbound('tmm_own_1', 'Hello?')]), listing_title: ' 2023 Cadillac Escalade ESV Sport Platinum ', listing_price_cents: 7_031_200 }],
    });
    expect(await ingestInbox(t.cloud, device, newer)).toMatchObject({ new_messages: 0, new_leads: 0, reply_jobs: [] });
    expect(await leadOf('tmt_tml_own')).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, listed_title: '2023 Cadillac Escalade ESV Sport Platinum', listed_price_cents: 7_031_200 });
    // A later report without them keeps what is stored.
    await ingestInbox(t.cloud, device, old);
    expect(await leadOf('tmt_tml_own')).toMatchObject({ listed_title: '2023 Cadillac Escalade ESV Sport Platinum', listed_price_cents: 7_031_200 });
    // On a lead about one of our listings they are not stored (our verified vehicle is the fact source).
    await ingestInbox(t.cloud, device, { account_id: account.account_id, threads: [{ ...thread('tml_six', [inbound('tmm_six_1', 'Hi')]), listing_title: 'Something else', listing_price_cents: 100 }] });
    expect(await leadOf('tmt_tml_six')).toMatchObject({ status: 'NEW', listed_title: null, listed_price_cents: null });
    // The fields are validated: a zero or fractional price is refused.
    for (const listing_price_cents of [0, 12.5]) {
      expect(InboxReportSchema.safeParse({ account_id: account.account_id, threads: [{ ...thread('tml_x', []), listing_title: 'x', listing_price_cents }] }).success).toBe(false);
    }
  });

  it('refuses an inbox report for an account that belongs to another device', async () => {
    const { account } = await liveListing('tml_five');
    const { device: stranger } = await pairTestDevice(t);
    await expect(ingestInbox(t.cloud, stranger, { account_id: account.account_id, threads: [] })).rejects.toMatchObject({ status: 404 });
  });
});
