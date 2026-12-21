// SIMULATED, testmarket only (task dsh-reply-review, D53). The dashboard Replies page: the assistant's draft of each
// buyer reply shown on a card, sent, changed or skipped by a signed-in admin with one click. Every Facebook account is
// a row in the test database, every "send" is a SEND_REPLY job this test reads (no box claims it), and the model is an
// in-process fake adapter: no real model API, no Facebook, no GHL, no G10, no cloudhost.
import { chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime, type ModelAdapter, type ModelCall, type ModelResult } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { READ_MARKING_NOTE, setReplyMode } from '../src/cloud/services/reply-drafts.js';
import { overviewPath } from '../src/cloud/dashboard/overview-page.js';
import { markVehicleSold } from '../src/cloud/services/vehicle-sales.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
let counter = 0;
/** TEST FIXTURE password, labelled as such; never a real credential. */
const PASSWORD = 'fixture-pass-REPLIES-1';
const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };
const DRAFT = 'Hi Pat, yes the car is still here. What is the best phone number to reach you?';
const HOSTILE = '<script>alert("buyer")</script> Is it still available?';

const content = (instructions: string): ConfigContent => ({
  instructions,
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

const calls: ModelCall[] = [];
type Script = (call: ModelCall) => Promise<ModelResult> | ModelResult;
const answer = (reply: string): Script => () => ({ ok: true, text: JSON.stringify({ intent: 'vehicle_availability', confidence: 0.9, reply }) });
let script: Script = answer(DRAFT);
const adapter: ModelAdapter = {
  api: 'anthropic',
  complete: async (call) => {
    calls.push(call);
    return script(call);
  },
};

const BASE = new Date('2026-11-18T16:00:00Z');
const id = (row: Row) => row['account_id'] as string;
const admins = new Map<string, StaffPrincipal>();

async function adminOf(tenantId: string): Promise<StaffPrincipal> {
  const known = admins.get(tenantId);
  if (known) return known;
  const staff = principalForUser(await createStaffUser(t.cloud, { tenantId, email: `rp-owner-${++counter}@replies.test`, role: 'tenant_admin', password: PASSWORD }));
  admins.set(tenantId, staff);
  return staff;
}

/** A READY Facebook account in REVIEW with one live (SIMULATED) listing, supervised. */
async function reviewListing(tenantId: string = t.tenantId) {
  const owner = await adminOf(tenantId);
  const d = (await createDealership(t.cloud, tenantId, `Replies Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Dana Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `replies.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, owner, id(account), {
    allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
    active_hours: '00:00-24:00',
    replies_per_hour: 10,
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'dsh-reply-review SIMULATED run 2026-12-01' }, BASE);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
  const externalId = `fb_sim_rp_${++counter}`;
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, envelope!.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'supervised (test)' }, BASE);
  t.cloud.config.pilotUnattended = false;
  await setReplyMode(t.cloud, owner, id(account), 'REVIEW');
  return { device, account, externalId, title: String(vehicle['title'] ?? '') };
}

/** One buyer writes (n messages, the dealer answered the even ones); the review draft is written after the ingest. */
async function buyerWrites(device: DevicePrincipal, account: Row, externalId: string, bodies: string[] = [HOSTILE]): Promise<Row> {
  const n = ++counter;
  const thread: InboxThread = {
    external_thread_id: `fbt_${externalId}_${n}`,
    external_listing_id: externalId,
    buyer_handle: `Pat Buyer${n}`,
    messages: bodies.map((body, i) => ({
      external_message_id: `fbm_${externalId}_${n}_${i}`,
      direction: i % 2 === 1 && i < bodies.length - 1 ? ('OUT' as const) : ('IN' as const),
      body,
      sent_at: new Date(Date.parse('2026-11-18T15:00:00.000Z') + i * 60_000).toISOString(),
    })),
  };
  await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread] }, { now: () => new Date(BASE.getTime() + 3_600_000), env: RUNTIME_ONLY });
  const rows = await t.cloud.db.query('SELECT * FROM reply_drafts WHERE external_thread_id = $1', [thread.external_thread_id]);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function signedIn(tenantId: string | null, role: StaffPrincipal['role']): Promise<CookieClient & { email: string }> {
  const email = `replies-page${++counter}@dashboard.test`;
  await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
  const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf, next: '' });
  expect(res.status).toBe(303);
  return Object.assign(client, { email });
}

async function page(client: CookieClient, urlPath: string) {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '', location: res.headers.get('location') };
}

const csrfOf = (body: string) => /name="csrf" value="([^"]+)"/.exec(body)![1]!;
async function post(client: CookieClient, urlPath: string, fields: Record<string, string> = {}) {
  const csrf = csrfOf((await page(client, '/admin/replies')).body);
  const res = await client.postForm(urlPath, { csrf, ...fields });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
}

const draftRow = async (draftId: string) => (await t.cloud.db.one('SELECT * FROM reply_drafts WHERE draft_id = $1', [draftId]))!;
const replyJobs = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at, job_id", [accountId]);
/** The HTML of one card (by draft id). */
function cardOf(body: string, draftId: string): string {
  const start = body.indexOf(`data-draft="${draftId}"`);
  expect(start, `card ${draftId}`).toBeGreaterThan(-1);
  return body.slice(start, body.indexOf('</article>', start));
}

beforeAll(async () => {
  t = await openTestCloud();
  attachConversationRuntime(t.cloud, { adapter });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content('Be friendly and short. REPLIES-PAGE-INSTRUCTIONS.') });
  await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: 'dsh-reply-review dashboard test configuration.' });
});
beforeEach(() => {
  calls.length = 0;
  script = answer(DRAFT);
});
afterAll(async () => {
  attachConversationRuntime(t.cloud, null);
  await server?.close();
  await t.close();
});

describe('Replies page (dsh-reply-review, D53)', () => {
  it('shows each waiting reply as a card with the draft in an editable box, escapes buyer text, and badges the menu', async () => {
    const { device, account, externalId } = await reviewListing();
    const draft = await buyerWrites(device, account, externalId);
    expect(draft['state']).toBe('PENDING');
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const { status, body, csp } = await page(admin, '/admin/replies');
    expect(status).toBe(200);
    expect(csp).toContain("script-src 'self'");
    expect(body).toContain('<script src="/admin/assets/replies.js" defer></script>');
    // The menu: Replies is one of the five everyday pages, current, with the number waiting.
    expect(body).toMatch(/<a href="\/admin\/replies" aria-current="page"><svg[^]*?<\/svg>Replies <span class="navcount" data-testid="replies-count"[^>]*>\d+<\/span><\/a>/);
    const card = cardOf(body, String(draft['draft_id']));
    expect(card).toContain(`Pat about`);
    expect(card).toContain('Salesperson Dana Seller');
    expect(card).toContain(`<textarea id="reply-${String(draft['draft_id'])}" name="text" rows="5" maxlength="2000" required>${DRAFT}</textarea>`);
    expect(card).toContain('class="rp-send">Send</button>');
    expect(card).toContain(`formaction="/admin/replies/${String(draft['draft_id'])}/skip" formnovalidate>Skip</button>`);
    // Buyer text is escaped; no ids or state names are shown to the person.
    expect(body).not.toContain('<script>alert');
    expect(card).toContain('&lt;script&gt;alert(&quot;buyer&quot;)&lt;/script&gt; Is it still available?');
    expect(body).not.toMatch(/>[^<]*(PENDING|DRAFTING|FAILED)[^<]*</);
    expect(body).not.toContain(`>${id(account)}<`);
    expect(body).not.toContain(id(account));

    // Every signed-in page carries the badge, and the script is served with its own type.
    expect((await page(admin, '/admin/overview')).body).toContain('data-testid="replies-count"');
    const js = await admin.request('/admin/assets/replies.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await js.text()).toContain('setInterval(refresh, 30000)');
  });

  it('Send sends exactly the edited box text as one SEND_REPLY job; a second Send makes no second job', async () => {
    const { device, account, externalId } = await reviewListing();
    const draft = await buyerWrites(device, account, externalId, ['Is it still available?']);
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const edited = 'Hi Pat, yes it is still here.\r\nWhen could you come by?';
    const sent = await post(admin, `/admin/replies/${String(draft['draft_id'])}/send`, { text: edited });
    expect(sent.status).toBe(303);
    expect(sent.location).toBe('/admin/replies?done=sent');
    const jobs = await replyJobs(id(account));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!['payload']['text']).toBe('Hi Pat, yes it is still here.\nWhen could you come by?');
    expect((await draftRow(String(draft['draft_id'])))['state']).toBe('SENT');

    // A second press (double click, a second tab with other text) makes no second job and says so.
    const again = await post(admin, `/admin/replies/${String(draft['draft_id'])}/send`, { text: 'Something else entirely.' });
    expect(again.status).toBe(303);
    expect(again.location).toBe('/admin/replies?done=already');
    expect((await page(admin, '/admin/replies?done=already')).body).toContain('This reply was already approved. Nothing more was sent.');
    expect((await replyJobs(id(account))).map((j) => j['payload']['text'])).toEqual(['Hi Pat, yes it is still here.\nWhen could you come by?']);

    const after = (await page(admin, '/admin/replies?done=sent')).body;
    // #458: Send approves; the box sends. Nothing says sent before the box confirmed it.
    expect(after).toContain('Reply approved. The box sends it next.');
    expect(after).not.toContain('Reply sent');
    expect(after).not.toContain(`data-draft="${String(draft['draft_id'])}"`);
    expect(after).toMatch(/<summary>Approved today \(\d+\)<\/summary>/);
    expect(after).toContain('When could you come by?');
    expect(after).toContain(`Approved by ${admin.email}`);
    expect(after).toContain('Approved: waiting for the box');
    expect(after).not.toContain('Sent: confirmed by the box');
  });

  it("a thread about the salesperson's own listing gets no card and no count; an old draft of it is refused in plain words; no card has the listed-by note (#458, was ai-8)", async () => {
    const { device, account, externalId } = await reviewListing();
    const dealershipId = String(account['dealership_id']);
    const own = 'Thanks for asking about the 2023 Cadillac Escalade ESV Sport Platinum, listed at $70,312. I will check on it for you. When would you like to come in?';
    script = answer(own);
    const n = ++counter;
    const thread: InboxThread = {
      external_thread_id: `fbt_own_${n}`,
      external_listing_id: `fb_own_${n}`,
      buyer_handle: `Pat Buyer${n}`,
      messages: [{ external_message_id: `fbm_own_${n}_0`, direction: 'IN', body: 'Is this still available?', sent_at: '2026-11-18T15:00:00.000Z' }],
      listing_title: '2023 Cadillac Escalade ESV Sport Platinum',
      listing_price_cents: 7_031_200,
    };
    await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread] }, { now: () => new Date(BASE.getTime() + 3_600_000), env: RUNTIME_ONLY });
    expect(await t.cloud.db.query('SELECT * FROM reply_drafts WHERE external_thread_id = $1', [thread.external_thread_id])).toEqual([]);
    expect(calls).toEqual([]);
    // A draft such a thread got before #458 (the ai-8 code wrote these) is not shown, counted or sendable.
    const lead = (await t.cloud.db.one('SELECT * FROM leads WHERE external_thread_id = $1', [thread.external_thread_id]))!;
    expect(lead).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null });
    const draftId = newId('rdr');
    await t.cloud.db.query(
      `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8)`,
      [draftId, lead['tenant_id'], dealershipId, id(account), lead['lead_id'], thread.external_thread_id, `fbm_own_${n}_0`, own],
    );
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const replies = (await page(admin, '/admin/replies')).body;
    expect(replies).not.toContain(`data-draft="${draftId}"`);
    expect(replies).not.toContain('Cadillac Escalade');
    expect(replies).not.toContain('Listed by the salesperson');
    const sent = await post(admin, `/admin/replies/${draftId}/send`, { text: own });
    expect(sent.status).toBe(409);
    expect(sent.body).toContain('This conversation is not about one of our listings, so no reply is sent from here. Nothing was sent.');
    expect(await replyJobs(id(account))).toHaveLength(0);
    expect((await draftRow(draftId))['state']).toBe('PENDING');
    expect((await page(admin, overviewPath(dealershipId))).body).not.toContain('waiting for your approval');

    // A card about one of our listings is shown and counted, with no such note.
    script = answer(DRAFT);
    const plain = await buyerWrites(device, account, externalId);
    const card = cardOf((await page(admin, '/admin/replies')).body, String(plain['draft_id']));
    expect(card).toContain('class="rp-send">Send</button>');
    expect(card).not.toContain('rp-note');
    const overview = (await page(admin, overviewPath(dealershipId))).body;
    expect(overview).toContain('1 reply is waiting for your approval');
    expect(overview).toContain('You approve each one · 1 waiting');
  });

  it('Skip makes no job; a reply with a placeholder or an empty box is refused in plain words', async () => {
    const { device, account, externalId } = await reviewListing();
    const draft = await buyerWrites(device, account, externalId, ['Still for sale?']);
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const draftId = String(draft['draft_id']);

    const placeholder = await post(admin, `/admin/replies/${draftId}/send`, { text: 'Hi {{name}}, yes.' });
    expect(placeholder.status).toBe(400);
    expect(placeholder.body).toContain('The reply still has a {{placeholder}} in it.');
    const empty = await post(admin, `/admin/replies/${draftId}/send`, { text: '   ' });
    expect(empty.status).toBe(400);
    expect(empty.body).toContain('Write a reply of 1 to 2,000 characters');
    // The refusal page still shows the card, so the person can fix it there.
    expect(empty.body).toContain(`data-draft="${draftId}"`);

    const skipped = await post(admin, `/admin/replies/${draftId}/skip`);
    expect(skipped.status).toBe(303);
    expect(skipped.location).toBe('/admin/replies?done=skipped');
    expect((await draftRow(draftId))['state']).toBe('SKIPPED');
    // Send after Skip (an old tab) is refused and sends nothing.
    const late = await post(admin, `/admin/replies/${draftId}/send`, { text: 'Yes it is.' });
    expect(late.status).toBe(409);
    expect(late.body).toContain('This conversation is no longer waiting');
    expect(await replyJobs(id(account))).toHaveLength(0);
  });

  it('a failed draft shows "No draft:" with an empty box to write by hand; Draft again with the assistant off calls nothing', async () => {
    script = () => ({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' });
    const { device, account, externalId } = await reviewListing();
    const draft = await buyerWrites(device, account, externalId, ['Do you take trades?']);
    expect(draft['state']).toBe('FAILED');
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const draftId = String(draft['draft_id']);
    const card = cardOf((await page(admin, '/admin/replies')).body, draftId);
    expect(card).toContain('<p class="rp-why">No draft: ');
    expect(card).toMatch(new RegExp(`<textarea id="reply-${draftId}" name="text" rows="5" maxlength="2000" required></textarea>`));
    expect(card).toContain('>Draft again</button>');

    calls.length = 0;
    const prev = process.env['META_LISTER_REPLY_PROVIDER'];
    delete process.env['META_LISTER_REPLY_PROVIDER'];
    try {
      const again = await post(admin, `/admin/replies/${draftId}/draft-again`);
      expect(again.status).toBe(303);
      expect(again.location).toBe('/admin/replies?done=drafted');
    } finally {
      if (prev !== undefined) process.env['META_LISTER_REPLY_PROVIDER'] = prev;
    }
    expect(calls).toHaveLength(0);
    expect((await draftRow(draftId))['state']).toBe('FAILED');

    // Writing it by hand sends that text.
    const sent = await post(admin, `/admin/replies/${draftId}/send`, { text: 'Yes, we take trades. Bring it by.' });
    expect(sent.status).toBe(303);
    expect((await replyJobs(id(account))).map((j) => j['payload']['text'])).toEqual(['Yes, we take trades. Bring it by.']);
  });

  it('refuses a Send without the form check, from an operator, and from another dealership group', async () => {
    const { device, account, externalId } = await reviewListing();
    const draft = await buyerWrites(device, account, externalId, ['Price firm?']);
    const draftId = String(draft['draft_id']);
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const noCsrf = await admin.postForm(`/admin/replies/${draftId}/send`, { text: 'Hi' });
    expect(noCsrf.status).toBe(403);

    const operator = await signedIn(t.tenantId, 'operator');
    const opCard = cardOf((await page(operator, '/admin/replies')).body, draftId);
    expect(opCard).toContain('readonly');
    expect(opCard).toContain('Only an admin can send or skip replies.');
    expect(opCard).not.toContain('>Send</button>');
    const opSend = await post(operator, `/admin/replies/${draftId}/send`, { text: 'Hi' });
    expect(opSend.status).toBe(403);
    expect(opSend.body).toContain('Only an admin can send or skip replies.');
    expect((await post(operator, `/admin/replies/${draftId}/skip`)).status).toBe(403);

    const other = await createTenant(t.cloud, `Replies Other ${newId('x')}`);
    const otherAdmin = await signedIn(other['tenant_id'] as string, 'tenant_admin');
    const otherPage = await page(otherAdmin, '/admin/replies');
    expect(otherPage.body).not.toContain(draftId);
    expect(otherPage.body).toContain('No replies waiting.');
    expect(otherPage.body).not.toContain('data-testid="replies-count"');
    expect((await post(otherAdmin, `/admin/replies/${draftId}/send`, { text: 'Hi' })).status).toBe(404);
    expect((await post(otherAdmin, `/admin/replies/${draftId}/skip`)).status).toBe(404);
    expect((await post(otherAdmin, `/admin/replies/${draftId}/draft-again`)).status).toBe(404);

    expect(await replyJobs(id(account))).toHaveLength(0);
    expect((await draftRow(draftId))['state']).toBe('PENDING');
  });

  it('groups the sold follow-ups per sold vehicle with Send all (one job per draft); none for the buyer, never the buyer name (sold-1)', async () => {
    const BUYER_NAME = 'Jordan Quillfeather';
    const { device, account, externalId } = await reviewListing();
    const buyer = await buyerWrites(device, account, externalId, ['I will take it.']);
    const other = await buyerWrites(device, account, externalId, ['Is it still for sale?']);
    const vehicleId = String((await t.cloud.db.one('SELECT vehicle_id FROM listings WHERE external_listing_id = $1', [externalId]))!['vehicle_id']);
    const owner = await adminOf(t.tenantId);
    const sale = (await markVehicleSold(t.cloud, owner, { vehicleId, buyerName: BUYER_NAME, buyerLeadId: String(buyer['lead_id']) })).sale;
    const followUp = (await t.cloud.db.one("SELECT * FROM reply_drafts WHERE sale_id = $1 AND kind = 'SOLD_FOLLOW_UP'", [sale.sale_id]))!;
    expect(followUp['lead_id']).toBe(other['lead_id']);

    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const { body } = await page(admin, '/admin/replies');
    expect(body).not.toContain(BUYER_NAME);
    const group = body.slice(body.indexOf(`data-sale="${sale.sale_id}"`), body.indexOf('</section>', body.indexOf(`data-sale="${sale.sale_id}"`)));
    expect(group).toMatch(/<h2[^>]*>Sold: [^<]+<\/h2>/);
    expect(group).toContain(`action="/admin/replies/sold/${sale.sale_id}/send-all"`);
    expect(group).toContain('>Send all (1)</button>');
    const card = cardOf(body, String(followUp['draft_id']));
    expect(card).toContain('it has just been sold');
    expect(card).toContain('class="rp-send">Send</button>');
    expect(card).toContain(`formaction="/admin/replies/${String(followUp['draft_id'])}/skip" formnovalidate>Skip</button>`);
    // The buyer's own conversation gets no follow-up: its ordinary review draft stays for staff to decide. The other
    // buyer's ordinary draft is set aside, since the follow-up answers that conversation instead.
    const buyerCard = cardOf(body, String(buyer['draft_id']));
    expect(buyerCard).not.toContain('sold');
    expect(body.indexOf(`data-draft="${String(buyer['draft_id'])}"`)).toBeGreaterThan(body.indexOf('</section>'));
    expect(body).not.toContain(`data-draft="${String(other['draft_id'])}"`);
    expect((await draftRow(String(other['draft_id'])))['state']).toBe('STALE');

    const operator = await signedIn(t.tenantId, 'operator');
    const opBody = (await page(operator, '/admin/replies')).body;
    expect(opBody).toContain(`data-sale="${sale.sale_id}"`);
    expect(opBody).not.toContain('Send all');
    expect((await post(operator, `/admin/replies/sold/${sale.sale_id}/send-all`)).status).toBe(403);
    expect(await replyJobs(id(account))).toHaveLength(0);

    const sent = await post(admin, `/admin/replies/sold/${sale.sale_id}/send-all`);
    expect(sent.status).toBe(303);
    expect(sent.location).toBe('/admin/replies?done=sold&sent=1&later=0&again=0');
    const jobs = await replyJobs(id(account));
    expect(jobs).toHaveLength(1);
    const operation = (await t.cloud.db.one('SELECT operation_key FROM business_operations WHERE operation_id = $1', [jobs[0]!['operation_id']]))!;
    expect(operation['operation_key']).toBe(`sold_follow_up:${sale.sale_id}:${String(other['lead_id'])}`);
    const after = (await page(admin, sent.location!)).body;
    expect(after).toContain('1 follow-up approved for the box.');
    expect(after).not.toContain(`data-sale="${sale.sale_id}"`);
    expect(after).not.toContain(BUYER_NAME);
    // A second Send all finds nothing waiting and makes no second job.
    expect((await post(admin, `/admin/replies/sold/${sale.sale_id}/send-all`)).location).toBe('/admin/replies?done=sold&sent=0&later=0&again=0');
    expect(await replyJobs(id(account))).toHaveLength(1);

    const stranger = await signedIn((await createTenant(t.cloud, `Sold Other ${newId('x')}`))['tenant_id'] as string, 'tenant_admin');
    expect((await page(stranger, '/admin/replies')).body).not.toContain(sale.sale_id);
    expect((await post(stranger, `/admin/replies/sold/${sale.sale_id}/send-all`)).status).toBe(404);
  });

  it('shows only the last 6 messages, older ones under "Show earlier messages"', async () => {
    const { device, account, externalId } = await reviewListing();
    const bodies = Array.from({ length: 9 }, (_, i) => `Message number ${i + 1} here`);
    const draft = await buyerWrites(device, account, externalId, bodies);
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const card = cardOf((await page(admin, '/admin/replies')).body, String(draft['draft_id']));
    const earlier = card.slice(card.indexOf('<details>'), card.indexOf('</details>'));
    expect(earlier).toContain('Show earlier messages (3)');
    expect(earlier).toContain('Message number 1 here');
    expect(earlier).toContain('Message number 3 here');
    expect(earlier).not.toContain('Message number 4 here');
    const shown = card.slice(card.indexOf('</details>'));
    expect(shown.match(/<li/g)).toHaveLength(6);
    expect(shown).toContain('Message number 9 here');
  });

  it('the Accounts page sets the reply mode for admins (audited) with the read-marking note; others only see it', async () => {
    const { account } = await reviewListing();
    const admin = await signedIn(t.tenantId, 'tenant_admin');
    const accounts = (await page(admin, '/admin/accounts')).body;
    expect(accounts).toContain(`action="/admin/accounts/${id(account)}/reply-mode"`);
    expect(accounts).toContain('<option value="REVIEW" selected>Review each reply</option>');
    expect(accounts).toContain(READ_MARKING_NOTE.replace("'", '&#39;'));
    const csrf = csrfOf(accounts);
    const off = await admin.postForm(`/admin/accounts/${id(account)}/reply-mode`, { csrf, mode: 'OFF' });
    expect(off.status).toBe(303);
    expect((await t.cloud.db.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [id(account)]))!['reply_mode']).toBe('OFF');
    const audits = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'ACCOUNT_REPLY_MODE_SET' AND target = $1 ORDER BY at", [id(account)]);
    expect(audits.at(-1)!['data']).toMatchObject({ from: 'REVIEW', to: 'OFF' });
    expect((await admin.postForm(`/admin/accounts/${id(account)}/reply-mode`, { csrf, mode: 'SOMETIMES' })).status).toBe(400);

    const operator = await signedIn(t.tenantId, 'operator');
    const opAccounts = (await page(operator, '/admin/accounts')).body;
    expect(opAccounts).not.toContain(`/admin/accounts/${id(account)}/reply-mode`);
    const opCsrf = csrfOf(opAccounts);
    expect((await operator.postForm(`/admin/accounts/${id(account)}/reply-mode`, { csrf: opCsrf, mode: 'REVIEW' })).status).toBe(403);
    expect((await t.cloud.db.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [id(account)]))!['reply_mode']).toBe('OFF');
  });

  it('an empty dealership group sees "No replies waiting." and no badge', async () => {
    const other = await createTenant(t.cloud, `Replies Empty ${newId('x')}`);
    const admin = await signedIn(other['tenant_id'] as string, 'tenant_admin');
    const { status, body } = await page(admin, '/admin/replies');
    expect(status).toBe(200);
    expect(body).toContain('<p class="rp-empty" data-testid="replies-empty">No replies waiting.</p>');
    expect(body).not.toContain('data-testid="replies-count"');
    expect(body).toContain('<summary>Approved today (0)</summary>');
  });

  it('fits a phone screen: one column, big buttons, no sideways scroll at 390 px', async () => {
    const { device, account, externalId } = await reviewListing();
    const long = `${'Averyveryverylongwordwithoutanyspaces'.repeat(6)} is it still available?`;
    await buyerWrites(device, account, externalId, [long]);
    const email = `replies-phone${++counter}@dashboard.test`;
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'tenant_admin', password: PASSWORD });
    const browser = await chromium.launch({ headless: true });
    try {
      const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors: string[] = [];
      phone.on('pageerror', (err) => errors.push(err.message));
      await phone.goto(`${server.url}/admin/login`);
      await phone.fill('input[name="email"]', email);
      await phone.fill('input[name="password"]', PASSWORD);
      await Promise.all([phone.waitForURL(/\/admin\/overview/), phone.click('button[type="submit"]')]);
      await phone.goto(`${server.url}/admin/replies`);
      await phone.waitForSelector('article.rp-card');
      const fits = await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(fits).toBe(true);
      const send = await phone.locator('article.rp-card button.rp-send').first().boundingBox();
      expect(send!.height).toBeGreaterThanOrEqual(44);
      expect(send!.width).toBeGreaterThan(300);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
