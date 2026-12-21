import { randomBytes } from 'node:crypto';
import type { Cloud } from '../../src/cloud/context.js';
import type { Db } from '../../src/cloud/db/db.js';
import { accountTarget } from '../../src/cloud/services/accounts.js';
import { buildListingPackage } from '../../src/cloud/services/vehicles.js';
import { canonicalJson, sha256Hex } from '../../src/shared/crypto.js';

// DISCOVERY ONLY. Adds about 30 days of SYNTHETIC operating history to the disposable discovery database, so every
// dashboard page has realistic content: listings posted over a warm-up ramp, sold cars retired, price changes, failed
// and uncertain (UNKNOWN) posts, inbox reads, buyer conversations, AI reply drafts (sent, awaiting approval, skipped),
// inventory sync history, box health samples and alerts.
//
// Nothing here is copied from a real dealership, buyer or salesperson. A seeded job's payload is built the way the cloud
// builds it (accountTarget, buildListingPackage) for its own account and car, and hashed the way the cloud hashes it; its
// event sequence and flags are cloned from a job the real flows of this same run wrote. The content is generated. Failure codes are ones the worker really reports (src/worker). Every seeded job payload carries
// "synthetic_history": true, and seeded buyers are named "Synthetic Buyer N".
//
// Called once by POST /seed on the staging cloud's control port (scripts/staging/cloud.ts, discovery profile only).

type Row = Record<string, any>;
const DAY = 86_400_000;
const MARK = { synthetic_history: true, note: 'SYNTHETIC history row written by scripts/discovery/seed.ts' };

/** A time-ordered id like src/shared/ids.ts newId, but for a moment in the past, so seeded rows sort with real ones. */
const idAt = (prefix: string, at: number) => `${prefix}_${Math.floor(at).toString(36).padStart(9, '0')}${randomBytes(8).toString('hex')}`;
/** The payload hash the cloud stores and the box checks (src/cloud/services/jobs.ts, src/worker/lease.ts). */
const sha = (v: unknown) => sha256Hex(canonicalJson(v));
const iso = (ms: number) => new Date(ms).toISOString();

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Failure codes the worker really reports (src/worker); the seeded history uses them in realistic proportions. */
const CREATE_FAILURES = [
  'STORE_PICKER_NOT_OPENED',
  'STORE_PANEL_NOT_READY',
  'BROWSER_ERROR_BEFORE_SEND',
  'STORE_FILL_FAILED',
  'STORE_PUBLISH_NOT_AVAILABLE',
  'BROWSER_CLOSED',
  'WORKER_RESTART_BEFORE_SEND',
  'STORE_EXTENSION_NOT_LOADED',
];
const INBOX_FAILURES = ['BROWSER_ERROR', 'CHALLENGED', 'BROWSER_CLOSED'];

const CONVERSATIONS: { buyer: string[]; reply: string | null; status: 'REPLIED' | 'NEW' | 'NEEDS_REVIEW' }[] = [
  { buyer: ['Hi, is this still available?'], reply: 'Hi! Yes, it is still available. Would you like to come see it this week?', status: 'REPLIED' },
  { buyer: ['Is the price negotiable?'], reply: 'Thanks for asking! We price close to market already, but we are happy to talk in person. When could you stop by?', status: 'REPLIED' },
  { buyer: ['Does it have a clean title?', 'Any accidents?'], reply: 'Yes, it has a clean title and the history report shows no accidents. Want to set up a time to see it?', status: 'REPLIED' },
  { buyer: ['Can I come Saturday at 11?'], reply: 'Saturday at 11 works. Can I get your name and a phone number so we have it ready for you?', status: 'REPLIED' },
  { buyer: ['Do you take trade-ins?'], reply: 'We do! Bring your trade with you and we will appraise it while you look at this one. What day works for you?', status: 'REPLIED' },
  { buyer: ['What is the lowest you would go?'], reply: null, status: 'NEEDS_REVIEW' },
  { buyer: ['Is financing available? My credit is not great.'], reply: null, status: 'NEEDS_REVIEW' },
  { buyer: ['Hello'], reply: null, status: 'NEW' },
  { buyer: ['How many miles exactly?'], reply: 'The mileage is in the listing, and it was just serviced. Would you like to take it for a test drive?', status: 'REPLIED' },
  { buyer: ['Not sure yet. I will let you know'], reply: 'No worries. It is still available right now. If you have any questions, let me know.', status: 'REPLIED' },
];

export async function seedHistory(cloud: Cloud, dealershipId: string): Promise<Record<string, number>> {
  const db = cloud.db;
  const r = rng(20261216);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const now = Date.now();
  const counts: Record<string, number> = {};
  const add = (k: string, n = 1) => (counts[k] = (counts[k] ?? 0) + n);
  const problems: string[] = [];

  const dealer = await db.one<Row>('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealer) throw new Error(`no dealership ${dealershipId}`);
  const tenantId = dealer['tenant_id'] as string;
  const device = await db.one<Row>('SELECT device_id FROM devices WHERE dealership_id = $1 ORDER BY paired_at LIMIT 1', [dealershipId]);
  if (!device) throw new Error('the dealership has no paired box');
  const deviceId = device['device_id'] as string;
  const accounts = await db.query<Row>('SELECT * FROM accounts WHERE dealership_id = $1 AND removed_at IS NULL ORDER BY created_at', [dealershipId]);
  if (accounts.length === 0) throw new Error('the dealership has no accounts');
  const accountById = new Map(accounts.map((a) => [String(a['account_id']), a]));
  const staff = await db.one<Row>('SELECT * FROM staff_users LIMIT 1', []);
  const staffId = String(staff?.['user_id'] ?? staff?.['staff_id'] ?? 'staff');

  // Templates: one real row of each kind from this run, so seeded jobs have the product's event sequences and flags.
  type Tpl = { job: Row; op: Row; events: Row[] } | null;
  const template = async (kind: string): Promise<Tpl> => {
    const job = await db.one<Row>("SELECT * FROM jobs WHERE dealership_id = $1 AND kind = $2 AND state = 'VERIFIED' ORDER BY created_at LIMIT 1", [dealershipId, kind]);
    if (!job) return null;
    const op = (await db.one<Row>('SELECT * FROM business_operations WHERE operation_id = $1', [job['operation_id']]))!;
    const events = await db.query<Row>('SELECT * FROM job_events WHERE job_id = $1 ORDER BY attempt_no, seq', [job['job_id']]);
    return { job, op, events };
  };
  const tpl: Record<string, Tpl> = {};
  for (const kind of ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SYNC_INBOX', 'SEND_REPLY']) tpl[kind] = await template(kind);
  counts['templates from real rows'] = Object.values(tpl).filter(Boolean).length;

  /** One job, its business operation and its events, at a moment in the past. */
  const writeJob = async (
    tx: Db,
    o: { kind: string; accountId: string; at: number; state: string; payload: Row; targetKey: string; failure?: string | null; minutes?: number; result?: Row },
  ): Promise<string> => {
    const t = tpl[o.kind] ?? null;
    const at = o.at;
    const done = at + (o.minutes ?? 2 + r() * 4) * 60_000;
    const jobId = idAt('job', at);
    const opId = idAt('op', at);
    // The job's own account (the box checks the signed-in handle against it), then the kind's fields, then the marker.
    const payload = { account: accountTarget(accountById.get(o.accountId)!), ...o.payload, ...MARK };
    const opState = ({ VERIFIED: 'DONE', FAILED: 'FAILED', UNKNOWN: 'IN_DOUBT', CANCELLED: 'CANCELLED' } as Record<string, string>)[o.state] ?? 'PENDING';
    await tx.query(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [opId, tenantId, dealershipId, o.accountId, t?.op['kind'] ?? o.kind, `synthetic:${o.kind}:${jobId}`, o.targetKey, JSON.stringify(payload), sha(payload), opState, iso(at), iso(done)],
    );
    const ran = o.state !== 'CANCELLED' && o.state !== 'QUEUED';
    // A success's result: the one given; for an inbox read the real read's counts; otherwise only the marker.
    const result =
      o.state !== 'VERIFIED' ? null : JSON.stringify(o.result ?? (o.kind === 'SYNC_INBOX' && t?.job['result'] ? { ...t.job['result'], ...MARK } : MARK));
    await tx.query(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, schema_version, payload, payload_hash,
         state, attempt_no, not_sent_retries, priority, result, failure_reason, last_completed_attempt, last_completed_outcome, created_at, updated_at, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [
        jobId, tenantId, dealershipId, deviceId, o.accountId, opId, o.kind, o.targetKey,
        t?.job['has_side_effect'] ?? !['SYNC_INBOX', 'VERIFY_OPERATION'].includes(o.kind), t?.job['schema_version'] ?? 1,
        JSON.stringify(payload), sha(payload), o.state, ran ? 1 : 0, t?.job['priority'] ?? 0, result, o.failure ?? null,
        ran ? 1 : null, ran ? (t?.job['last_completed_outcome'] && o.state === 'VERIFIED' ? t.job['last_completed_outcome'] : o.state) : null,
        iso(at), iso(done), o.state === 'QUEUED' ? null : iso(done),
      ],
    );
    // Events: the real job's sequence for a success; for a failure its first half, then the failure.
    const evs = t?.events ?? [];
    const keep = o.state === 'VERIFIED' ? evs : evs.slice(0, Math.max(1, Math.floor(evs.length / 2)));
    let seq = 0;
    if (ran) {
      for (const ev of keep) {
        const when = at + ((seq + 1) / (keep.length + 2)) * (done - at);
        await tx.query('INSERT INTO job_events (job_id, attempt_no, seq, event_type, data, occurred_at, received_at) VALUES ($1,1,$2,$3,$4,$5,$5)', [
          jobId, ++seq, ev['event_type'], JSON.stringify(ev['data'] ?? {}), iso(when),
        ]);
      }
      if (o.state !== 'VERIFIED') {
        await tx.query('INSERT INTO job_events (job_id, attempt_no, seq, event_type, data, occurred_at, received_at) VALUES ($1,1,$2,$3,$4,$5,$5)', [
          jobId, ++seq, o.state === 'UNKNOWN' ? 'OUTCOME_UNKNOWN' : 'FAILED', JSON.stringify({ reason: o.failure ?? null, ...MARK }), iso(done),
        ]);
      }
    }
    add(`jobs ${o.kind} ${o.state}`);
    return jobId;
  };

  const section = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      problems.push(`${name}: ${(err as Error).message}`);
    }
  };

  /** The listing package the cloud would send for this car (buildListingPackage), and what a verified post observed. */
  const pkgFor = async (tx: Db, v: Row, listingId: string): Promise<Row> => {
    try {
      return (await buildListingPackage(tx, v, listingId)) as unknown as Row;
    } catch {
      // A car the product would not package (no mileage): the same fields, without photos.
      return { listing_id: listingId, vehicle_id: v['vehicle_id'], vehicle_version: v['version'], vin: v['vin'], stock_number: v['stock_number'], year: v['year'],
        make: v['make'], model: v['model'], trim: v['trim'] ?? '', mileage: v['mileage'] ?? 0, price_usd: Math.round(Number(v['price_cents']) / 100),
        title: `${v['year']} ${v['make']} ${v['model']} ${v['trim'] ?? ''}`.trim(), description: v['description'] ?? '', photos: [] };
    }
  };
  const observedFrom = (pkg: Row, extId: string): Row => {
    const { listing_id: _l, vehicle_id: _v, vehicle_version, photos, ...seen } = pkg;
    return { observed: { ...seen, photo_sha256s: (photos as Row[]).map((p) => p['sha256']) }, observed_status: 'ACTIVE', observed_version: vehicle_version,
      external_listing_id: extId, external_url: `${urlBase}${extId}`, ...MARK };
  };

  // ---- 1. Listings over a 30-day warm-up ramp, sold cars retired, price updates, failures, uncertain posts -----------
  const vehicles = await db.query<Row>(
    `SELECT v.* FROM vehicles v WHERE v.dealership_id = $1 AND v.status = 'IN_STOCK'
       AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.vehicle_id = v.vehicle_id) ORDER BY v.created_at`,
    [dealershipId],
  );
  const reserved = vehicles.splice(vehicles.length - 2, 2); // kept for the two uncertain posts below
  const live: { listingId: string; vehicle: Row; accountId: string; at: number; extId: string }[] = [];
  const realListing = await db.one<Row>('SELECT external_url FROM listings WHERE dealership_id = $1 AND external_url IS NOT NULL LIMIT 1', [dealershipId]);
  const urlBase = realListing?.['external_url'] ? String(realListing['external_url']).replace(/[^/]+\/?$/, '') : 'http://127.0.0.1/item/';
  await section('listings', async () => {
    let vi = 0;
    for (let day = 30; day >= 1 && vi < vehicles.length; day--) {
      const perAccount = day > 14 ? 1 : 2; // the warm-up ramp: slow first weeks, then more; about 60% of the stock listed
      for (const account of accounts) {
        for (let k = 0; k < perAccount && vi < vehicles.length; k++) {
          if (r() < 0.12) continue;
          const v = vehicles[vi++]!;
          const at = now - day * DAY + (9 + r() * 9) * 3_600_000;
          const listingId = idAt('lst', at);
          // About one post in nine fails first (a real worker failure code) and is retried later.
          if (r() < 0.11) {
            const code = pick(CREATE_FAILURES);
            await db.tx(async (tx) =>
              writeJob(tx, { kind: 'CREATE_LISTING', accountId: account['account_id'], at: at - DAY / 3, state: 'FAILED', payload: { listing: await pkgFor(tx, v, listingId) }, targetKey: `listing:${listingId}`, failure: code }),
            );
          }
          const extId = `${Math.floor(1e15 + r() * 8.9e15)}`;
          await db.tx(async (tx) => {
            // The car was in stock a few days before it was listed (it was read from the website just now).
            await tx.query('UPDATE vehicles SET created_at = $2 WHERE vehicle_id = $1', [v['vehicle_id'], iso(at - (1 + r() * 3) * DAY)]);
            await tx.query(
              `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, external_url, verified_vehicle_version, last_verified_at, created_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,'LIVE',$6,$7,$8,$9,$9,$9)`,
              [listingId, tenantId, dealershipId, account['account_id'], v['vehicle_id'], extId, `${urlBase}${extId}`, v['version'], iso(at + 5 * 60_000)],
            );
            const pkg = await pkgFor(tx, v, listingId);
            await writeJob(tx, { kind: 'CREATE_LISTING', accountId: account['account_id'], at, state: 'VERIFIED', payload: { listing: pkg }, targetKey: `listing:${listingId}`, result: observedFrom(pkg, extId) });
          });
          add('listings LIVE');
          live.push({ listingId, vehicle: v, accountId: account['account_id'], at, extId });
        }
      }
    }
  });

  await section('price updates', async () => {
    for (const l of live.filter(() => r() < 0.22)) {
      const at = Math.min(now - 3_600_000, l.at + (2 + r() * 10) * DAY);
      const price = Math.round(Number(l.vehicle['price_cents']) / 100 - 500 - Math.floor(r() * 4) * 250);
      const ok = r() < 0.93;
      await db.tx(async (tx) => {
        const pkg = await pkgFor(tx, { ...l.vehicle, price_cents: price * 100 }, l.listingId);
        await writeJob(tx, { kind: 'UPDATE_LISTING', accountId: l.accountId, at, state: ok ? 'VERIFIED' : 'FAILED', payload: { listing: pkg, external_listing_id: l.extId }, targetKey: `listing:${l.listingId}`,
          failure: ok ? null : 'STORE_ROW_NOT_FOUND', result: ok ? observedFrom(pkg, l.extId) : undefined });
      });
    }
  });

  const sold = live.filter((l) => l.at < now - 6 * DAY && r() < 0.2);
  await section('sold and retired', async () => {
    for (const l of sold) {
      const at = Math.min(now - 2 * 3_600_000, l.at + (4 + r() * 12) * DAY);
      await db.tx(async (tx) => {
        await tx.query("UPDATE vehicles SET status = 'SOLD', updated_at = $2 WHERE vehicle_id = $1", [l.vehicle['vehicle_id'], iso(at)]);
        await tx.query("UPDATE listings SET status = 'RETIRED', updated_at = $2, last_verified_at = $2 WHERE listing_id = $1", [l.listingId, iso(at + 10 * 60_000)]);
        await writeJob(tx, { kind: 'RETIRE_LISTING', accountId: l.accountId, at, state: 'VERIFIED', payload: { listing_id: l.listingId, external_listing_id: l.extId, vin: l.vehicle['vin'], stock_number: l.vehicle['stock_number'] }, targetKey: `listing:${l.listingId}` });
      });
      add('listings RETIRED (sold)');
    }
  });

  await section('uncertain posts', async () => {
    // Two posts whose outcome the box could not confirm: UNKNOWN and watched, never blindly re-sent.
    for (const [i, v] of reserved.entries()) {
      const reason = i === 0 ? 'WORKER_RESTART_AFTER_POSSIBLE_SEND' : 'STORE_QUEUE_NOT_MARKED_POSTED';
      const account = accounts[i % accounts.length]!;
      const at = now - (1 + i) * 5 * 3_600_000;
      await db.tx(async (tx) => {
        const listingId = idAt('lst', at);
        await tx.query(
          `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'UNKNOWN',$6,$6)`,
          [listingId, tenantId, dealershipId, account['account_id'], v['vehicle_id'], iso(at)],
        );
        const jobId = await writeJob(tx, { kind: 'CREATE_LISTING', accountId: account['account_id'], at, state: 'UNKNOWN', payload: { listing: await pkgFor(tx, v, listingId) }, targetKey: `listing:${listingId}`, failure: reason });
        await tx.query(
          `INSERT INTO unknown_watch_cards (card_id, tenant_id, dealership_id, device_id, account_id, job_id, job_kind, reason, state, created_at) VALUES ($1,$2,$3,$4,$5,$6,'CREATE_LISTING',$7,'OPEN',$8)`,
          [idAt('uwc', at), tenantId, dealershipId, deviceId, account['account_id'], jobId, i === 0 ? 'CHECK_NOT_CONFIRMED' : 'CANNOT_CHECK', iso(at + 20 * 60_000)],
        );
      });
      add('listings UNKNOWN (watched)');
    }
  });

  // ---- 2. Inbox reads: every three hours in business hours per account, a few failing ----------------------------------
  await section('inbox reads', async () => {
    for (let day = 30; day >= 1; day--) {
      for (const account of accounts) {
        for (let h = 8; h <= 20; h += 3) {
          const at = now - day * DAY + h * 3_600_000 + r() * 1_800_000;
          const fail = r() < 0.04;
          await db.tx((tx) => writeJob(tx, { kind: 'SYNC_INBOX', accountId: account['account_id'], at, state: fail ? 'FAILED' : 'VERIFIED', payload: {}, targetKey: `inbox:${account['account_id']}`, failure: fail ? pick(INBOX_FAILURES) : null, minutes: 0.5 + r() }));
        }
      }
    }
  });

  // ---- 3. Buyer conversations, reply drafts (sent, awaiting approval, skipped), model calls --------------------------
  const seededLeads: { leadId: string; start: number; status: string }[] = []; // for the appointments section
  await section('conversations', async () => {
    const withLeads = live.filter(() => r() < 0.3).slice(0, 60);
    for (const [n, l] of withLeads.entries()) {
      const convo = CONVERSATIONS[n % CONVERSATIONS.length]!;
      const recent = n % 6 === 0;
      const start = recent ? now - (2 + r() * 20) * 3_600_000 : Math.min(now - DAY, l.at + (0.2 + r() * 6) * DAY);
      const threadId = `syn-thread-${l.extId}-${n}`;
      const leadId = idAt('lead', start);
      const awaiting = recent && convo.reply !== null; // a recent reply the AI drafted and staff have not approved yet
      const status = awaiting ? 'NEEDS_REVIEW' : convo.status;
      const counted: string[] = []; // counted only once the transaction commits
      await db.tx(async (tx) => {
        await tx.query(
          `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, listing_id, vehicle_id, buyer_handle, first_external_message_id, first_message_body, status, created_at, updated_at, listed_title, listed_price_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15)`,
          [leadId, tenantId, dealershipId, l.accountId, threadId, l.extId, l.listingId, l.vehicle['vehicle_id'], `Synthetic Buyer ${n + 1}`, `${threadId}-m1`, convo.buyer[0], status, iso(start),
            `${l.vehicle['year']} ${l.vehicle['make']} ${l.vehicle['model']}`, Number(l.vehicle['price_cents']) || null],
        );
        let t = start;
        let m = 0;
        for (const body of convo.buyer) {
          await tx.query(
            `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at, observed_at) VALUES ($1,$2,$3,$4,$5,$6,'IN',$7,$8,$9)`,
            [idAt('msg', t), tenantId, dealershipId, l.accountId, threadId, `${threadId}-m${++m}`, body, iso(t), iso(t + 4 * 60_000)],
          );
          t += (1 + r() * 4) * 60_000;
        }
        const lastIn = `${threadId}-m${m}`;
        if (convo.reply && !awaiting) {
          const sentAt = t + (5 + r() * 15) * 60_000;
          const jobId = await writeJob(tx, { kind: 'SEND_REPLY', accountId: l.accountId, at: sentAt - 60_000, state: 'VERIFIED', payload: { lead_id: leadId, external_thread_id: threadId, in_reply_to_external_message_id: lastIn, text: convo.reply }, targetKey: `thread:${threadId}` });
          await tx.query(
            `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at, observed_at) VALUES ($1,$2,$3,$4,$5,$6,'OUT',$7,$8,$9)`,
            [idAt('msg', sentAt), tenantId, dealershipId, l.accountId, threadId, `${threadId}-m${++m}`, convo.reply, iso(sentAt), iso(sentAt)],
          );
          await tx.query(
            `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text, edited, job_id, decided_by, decided_at, created_at, updated_at, kind)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'SENT',$8,$9,$10,$11,$12,$13,$12,'REPLY')`,
            [idAt('rd', t), tenantId, dealershipId, l.accountId, leadId, threadId, lastIn, convo.reply, r() < 0.2, jobId, staffId, iso(sentAt - 90_000), iso(t + 60_000)],
          );
          counted.push('reply drafts SENT');
        } else if (convo.status !== 'NEW') {
          await tx.query(
            `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text, reason_code, edited, created_at, updated_at, kind)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$11,'REPLY')`,
            [idAt('rd', t), tenantId, dealershipId, l.accountId, leadId, threadId, lastIn, awaiting ? 'PENDING' : 'SKIPPED', convo.reply,
              awaiting ? null : 'NEEDS_PERSON', iso(t + 60_000)],
          );
          counted.push(awaiting ? 'reply drafts PENDING (awaiting approval)' : 'reply drafts SKIPPED');
        }
        if (convo.status !== 'NEW') {
          const inTok = 1800 + Math.floor(r() * 900);
          const outTok = 60 + Math.floor(r() * 90);
          const cost = Math.round(inTok * 1.25 + outTok * 10);
          const day = iso(t).slice(0, 10);
          // The same day row assistant/runtime/spend.ts keeps (model_calls.day references it).
          await tx.query('INSERT INTO model_spend_days (day) VALUES ($1::date) ON CONFLICT (day) DO NOTHING', [day]);
          await tx.query('UPDATE model_spend_days SET spent_micros = spent_micros + $2::bigint, calls = calls + 1, updated_at = now() WHERE day = $1::date', [day, cost]);
          await tx.query(
            `INSERT INTO model_calls (call_id, day, tenant_id, dealership_id, device_id, account_id, correlation_id, feature, api, model, state, reserved_micros, cost_micros, input_tokens, output_tokens, reasoning_tokens, outcome, created_at, settled_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'REPLY_DRAFT','openai','synthetic-model','SETTLED',20000,$8,$9,$10,0,'OK',$11,$11)`,
            [idAt('mc', t), day, tenantId, dealershipId, deviceId, l.accountId, leadId, cost, inTok, outTok, iso(t + 30_000)],
          );
          counted.push('model calls (synthetic)');
        }
      });
      for (const k of counted) add(k);
      add(`leads ${status}`);
      seededLeads.push({ leadId, start, status });
    }
  });

  // ---- 4. Inventory sync history: every 4 hours, a few partial or failed runs ------------------------------------
  await section('inventory runs', async () => {
    const source = await db.one<Row>('SELECT source_id FROM inventory_sources WHERE dealership_id = $1 ORDER BY created_at LIMIT 1', [dealershipId]);
    if (!source) return;
    const real = await db.one<Row>("SELECT counts FROM inventory_sync_runs WHERE source_id = $1 AND state = 'SUCCEEDED' ORDER BY started_at DESC LIMIT 1", [source['source_id']]);
    const base = (real?.['counts'] as Row | undefined) ?? {};
    for (let at = now - 30 * DAY; at < now - 6 * 3_600_000; at += 4 * 3_600_000) {
      const roll = r();
      const state = roll < 0.03 ? 'FAILED' : roll < 0.06 ? 'PARTIAL' : 'SUCCEEDED';
      const seen = Number(base['seen'] ?? 290) - Math.floor(r() * 6);
      const counts = state === 'FAILED' ? {} : { ...base, seen, created: Math.floor(r() * 3), updated: Math.floor(r() * 5), unchanged: Math.max(0, seen - 4), errors: state === 'PARTIAL' ? 3 + Math.floor(r() * 5) : 0 };
      const finished = at + (5 + r() * 4) * 60_000;
      await db.query(
        `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, counts, error_code, error_detail, started_at, heartbeat_at, finished_at)
         VALUES ($1,$2,$3,$4,'SCHEDULED',$5,$6,$7,$8,$9,$10,$11,$11)`,
        [idAt('isr', at), tenantId, dealershipId, source['source_id'], state, state === 'SUCCEEDED', JSON.stringify(counts), state === 'FAILED' ? 'FETCH_FAILED' : null,
          state === 'FAILED' ? 'SYNTHETIC: the website did not answer within the time limit' : null, iso(at), iso(finished)],
      );
      add(`inventory runs ${state}`);
    }
  });

  // ---- 5. Box health samples (every 15 minutes for 7 days) --------------------------------------------------------
  await section('device stats', async () => {
    for (let at = now - 7 * DAY; at < now - 15 * 60_000; at += 15 * 60_000) {
      const hour = new Date(at).getUTCHours();
      const busy = hour >= 14 && hour <= 23 ? 1 + Math.floor(r() * 3) : Math.floor(r() * 2);
      await db.query(
        `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, worker_rss_mb, busy_accounts, browsers_running) VALUES ($1,$2,$3,$4,$5,15872,$6,$7,$8,$9)`,
        [deviceId, tenantId, dealershipId, iso(at), 6100 - busy * 900 + Math.floor(r() * 400), Number((0.4 + busy * 0.7 + r() * 0.5).toFixed(2)), 160 + Math.floor(r() * 60), busy, accounts.length],
      );
      add('device stats');
    }
  });

  // ---- 6. Alerts: resolved incidents in the past, one still open ---------------------------------------------------
  await section('alerts', async () => {
    const alerts: [string, string, number, number | null][] = [
      ['DEVICE_OFFLINE', deviceId, 21 * DAY, 21 * DAY - 40 * 60_000],
      ['SOURCE_FAILED', '', 17 * DAY, 17 * DAY - 4 * 3_600_000],
      ['INBOX_READS_FAILING', String(accounts[1 % accounts.length]!['account_id']), 9 * DAY, 9 * DAY - 2 * 3_600_000],
      ['WORKER_CRASH_LOOP', deviceId, 6 * DAY, 6 * DAY - 25 * 60_000],
    ];
    for (const [code, subject, ago, resolvedAgo] of alerts) {
      const at = now - ago;
      const resolved = resolvedAgo === null ? null : iso(now - resolvedAgo);
      await db.query(
        `INSERT INTO alert_state (alert_id, tenant_id, dealership_id, signal_code, subject_id, since, opened_at, last_notified_at, notices_sent, resolved_at, resolved_notified_at, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$6,1,$7,$7,$7)`,
        [idAt('alr', at), tenantId, dealershipId, code, subject, iso(at), resolved],
      );
      add('alerts resolved');
    }
  });

  // ---- Appointments: a PAUSED synthetic GHL link (no GHL account, no credential), with booking history on seeded leads.
  // Paused links are skipped by every GHL background step (they select l.state = 'ACTIVE'), and this stack has no GHL
  // configuration, so nothing here can reach GHL. The Appointments page (/admin/ghl) reads these rows.
  await section('appointments', async () => {
    const leadsForBooking = seededLeads.filter((x) => x.status === 'REPLIED').slice(0, 12);
    if (leadsForBooking.length === 0) return;
    const tz = String((await db.one<Row>('SELECT timezone FROM dealerships WHERE dealership_id = $1', [dealershipId]))?.['timezone'] ?? 'America/Chicago');
    const linkId = idAt('ghl', now - 30 * DAY);
    const location = 'synthetic-demo-location';
    const calendar = 'synthetic-demo-calendar';
    await db.query(
      `INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, state, paused_reason, write_mode, location_name, location_timezone, calendar_id, created_by, details, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'sandbox','PAUSED',$5,'OFF',$6,$7,$8,$9,$10,$11,$11)`,
      [linkId, tenantId, dealershipId, location, 'SYNTHETIC demo: no GHL account is connected in this environment', 'Synthetic demo location', tz, calendar, staffId, MARK, iso(now - 30 * DAY)],
    );
    add('GHL link (synthetic, paused)');
    // [state, slot offset from now in hours, extra columns]
    const plan: [string, number][] = [
      ['CLOSED', -24 * 12], ['CLOSED', -24 * 9], ['CLOSED', -24 * 6], ['CLOSED', -24 * 3], ['CLOSED', -30],
      ['BOOKED', 20], ['BOOKED', 44], ['BOOKED', 70],
      ['CANCELLED', -24 * 4], ['SLOT_TAKEN', -24 * 2], ['FAILED', -24 * 5], ['UNKNOWN', 26],
    ];
    for (const [n, lead] of leadsForBooking.entries()) {
      const [state, offsetH] = plan[n % plan.length]!;
      const slotStart = Math.round((now + offsetH * 3_600_000) / 1_800_000) * 1_800_000; // on the half hour
      const slotEnd = slotStart + 3_600_000;
      const requested = Math.min(slotStart - 18 * 3_600_000, now - 2 * 3_600_000 - n * 3_600_000);
      const contacted = ['BOOKED', 'CLOSED', 'UNKNOWN', 'CANCELLED'].includes(state);
      const verified = state === 'BOOKED' || state === 'CLOSED' || state === 'CANCELLED';
      const appointmentId = idAt('appt', requested);
      await db.query(
        `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id, ghl_contact_id,
           calendar_id, slot_start, slot_end, location_timezone, request_id, state, ghl_event_id, marker, match_basis, verified_at, verified_status, external_starts_at, external_ends_at,
           last_checked_at, changed_externally, approved_by, approval_ref, failure_code, cancelled_at, closed_at, details, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'sandbox','LEAD',$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$29)`,
        [appointmentId, tenantId, dealershipId, linkId, location, lead.leadId, contacted ? `synthetic-contact-${n + 1}` : null,
          calendar, iso(slotStart), iso(slotEnd), tz, `synthetic:booking:${lead.leadId}`, state,
          verified ? `synthetic-event-${n + 1}` : null, `ML-${(100000 + n * 7919).toString().slice(0, 6)}`, verified ? 'MARKER' : null,
          verified ? iso(requested + 90_000) : null, state === 'CANCELLED' ? 'cancelled' : verified ? (state === 'CLOSED' ? 'showed' : 'confirmed') : null,
          verified ? iso(slotStart) : null, verified ? iso(slotEnd) : null, verified ? iso(Math.min(now, slotEnd + 3_600_000)) : null,
          state === 'CANCELLED', n % 3 === 0 ? 'operator' : 'ai', `synthetic:approval:${n + 1}`,
          state === 'SLOT_TAKEN' ? 'SLOT_TAKEN' : state === 'FAILED' ? 'GHL_OP_REJECTED' : state === 'UNKNOWN' ? 'BOOKING_UNKNOWN' : null,
          state === 'CANCELLED' ? iso(slotStart - 6 * 3_600_000) : null, state === 'CLOSED' ? iso(slotEnd + 3_600_000) : null, MARK, iso(requested)],
      );
      add(`appointments ${state}`);
    }
  });

  if (problems.length) counts['sections_with_problems'] = problems.length;
  for (const p of problems) console.error(`[seed] ${p}`);
  return { ...counts, ...(problems.length ? { problems: problems as unknown as number } : {}) };
}
