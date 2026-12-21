// SIMULATED, testmarket only (task sold-2-rep-sold-page, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md).
// The salesperson's Sold page: one short address (/sold/), a personal link opened once per device, a remembered device
// after that, and Mark sold in three taps plus the buyer's name. Every account here is a testmarket row in a throwaway
// database and every "retire" is a planner row: nothing reaches Facebook, the G10 or cloudhost.
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { soldCsrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { createRepSoldLink, SOLD_COOKIE, SOLD_SALES_PER_HOUR, soldPageFor, turnOffRepSold } from '../src/cloud/services/rep-access.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession } from './helpers/enrollment.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: Json;
}

/** A plain HTTP call that can set any header, Origin and Cookie included. */
function call(base: string, method: string, pathname: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(base + pathname, { method, headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json: Json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json, ...{ raw } });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

const UNKNOWN_TEXT = 'Open your personal link once on this device, or ask your manager.';
/** The buyer of record as a rep types it. Personal data: never in a log line or an audit entry. */
const TYPED_BUYER = 'Jordan Quillfeather';

let t: TestCloud;
let server: CloudServer;
let ORIGIN = '';
let counter = 0;
const logLines: string[] = [];
let tenantAdmin: StaffPrincipal;
let adminEmail = '';
const PASSWORD = 'sold-page-pass-1';

beforeAll(async () => {
  t = await openTestCloud();
  const port = await freePort();
  ORIGIN = `http://127.0.0.1:${port}`;
  server = await startCloudServer({
    cloud: t.cloud,
    port,
    host: '127.0.0.1',
    reaperIntervalMs: 0,
    logger: createLogger({ svc: 'cloud' }, (line) => logLines.push(line)),
    soldPage: { origin: ORIGIN, allowLoopbackHttp: true },
  });
  adminEmail = `sold-admin-${++counter}@sold.test`;
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: adminEmail, role: 'tenant_admin', password: PASSWORD }));
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const secretOf = (url: string) => url.slice(url.indexOf('#') + 1);
const cookieOf = (reply: Reply) => {
  const set = reply.headers['set-cookie']?.find((c) => c.startsWith(`${SOLD_COOKIE}=`));
  if (!set) throw new Error(`no Sold cookie (status ${reply.status}: ${reply.text.slice(0, 200)})`);
  return set;
};
const cookieHeader = (setCookie: string) => setCookie.split(';', 1)[0]!;
const deviceSecretOf = (setCookie: string) => decodeURIComponent(cookieHeader(setCookie).slice(SOLD_COOKIE.length + 1));

const claim = (secret: string, headers: Record<string, string> = {}) =>
  call(ORIGIN, 'POST', '/sold/claim', { headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ link: secret }) });

/** Opens the personal link on a new device and returns its Cookie header. */
async function rememberDevice(url: string): Promise<string> {
  const reply = await claim(secretOf(url));
  expect(reply.status).toBe(200);
  return cookieHeader(cookieOf(reply));
}

const get = (pathname: string, cookie?: string, headers: Record<string, string> = {}) => call(ORIGIN, 'GET', pathname, { headers: { ...(cookie ? { cookie } : {}), ...headers } });

function postForm(pathname: string, cookie: string | undefined, fields: Record<string, string>, headers: Record<string, string> = { origin: '' }) {
  const origin = headers['origin'] === '' ? ORIGIN : headers['origin'];
  const h: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', ...headers };
  if (origin) h['origin'] = origin;
  else delete h['origin'];
  if (cookie) h['cookie'] = cookie;
  return call(ORIGIN, 'POST', pathname, { headers: h, body: new URLSearchParams(fields).toString() });
}

const csrfIn = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

interface Shop {
  dealershipId: string;
  device: DevicePrincipal;
  rep: Row;
  other: Row;
}

/** A dealership with two salespeople (READY testmarket accounts) on one box. */
async function shop(dealershipId?: string): Promise<Shop> {
  const d = dealershipId ?? ((await createDealership(t.cloud, t.tenantId, `Sold Page Motors ${++counter}`))['dealership_id'] as string);
  const { device } = await pairTestDevice(t, d);
  const account = async (name: string) => {
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: name,
      platform: 'testmarket',
      platformBaseUrl: 'http://127.0.0.1:1',
      externalHandle: `rep${++counter}`,
    });
    return setAccountReady(t.cloud, t.admin, created.account_id);
  };
  return { dealershipId: d, device, rep: await account(`Riley Rep ${counter}`), other: await account(`Other Rep ${counter}`) };
}

/** A vehicle with a listing in the given state on the account, created at the given time (newest first on the page). */
async function listed(s: { dealershipId: string }, account: Row, status = 'LIVE', createdAt = new Date()) {
  const vehicle = await addTestVehicle(t, s.dealershipId);
  const listingId = newId('lst');
  await t.cloud.db.query(
    `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [listingId, account['tenant_id'], s.dealershipId, account['account_id'], vehicle['vehicle_id'], status, `tm_${listingId}`, createdAt.toISOString()],
  );
  return { vehicleId: vehicle['vehicle_id'] as string, stock: vehicle['stock_number'] as string, listingId };
}

/** A buyer who asked about the listing, with one message, so a follow-up can be drafted for them. */
async function inquirer(account: Row, listing: { vehicleId: string; listingId: string }, handle: string) {
  const leadId = newId('lead');
  const thread = `tm_thread_${leadId}`;
  const messageId = `tm_msg_${leadId}`;
  await t.cloud.db.query(
    `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body)
     VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'Is this still available?')`,
    [newId('msg'), account['tenant_id'], account['dealership_id'], account['account_id'], thread, messageId],
  );
  await t.cloud.db.query(
    `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, listing_id, vehicle_id, buyer_handle,
                        first_external_message_id, first_message_body, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Is this still available?', 'NEW')`,
    [leadId, account['tenant_id'], account['dealership_id'], account['account_id'], thread, listing.listingId, listing.vehicleId, handle, messageId],
  );
  return leadId;
}

const saleOf = (vehicleId: string) => t.cloud.db.one('SELECT * FROM vehicle_sales WHERE vehicle_id = $1 AND undone_at IS NULL', [vehicleId]);
const statusOf = async (vehicleId: string) => (await t.cloud.db.one('SELECT status FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!['status'];
const salePathOf = (reply: Reply) => String(reply.headers.location ?? '');

describe('the Sold page: remembered device', () => {
  it('opens the personal link once, then plain /sold lists the rep\'s own cars and marks one sold in three taps', async () => {
    const s = await shop();
    const older = await listed(s, s.rep, 'LIVE', new Date(Date.now() - 3_600_000));
    const newer = await listed(s, s.rep, 'PENDING_CREATE', new Date());
    const theirs = await listed(s, s.other, 'LIVE');
    const unlisted = (await addTestVehicle(t, s.dealershipId))['vehicle_id'] as string;
    const retired = await listed(s, s.rep, 'RETIRED');
    const buyerLead = await inquirer(s.rep, older, 'Pat Buyer One');
    await inquirer(s.rep, older, 'Casey Asker Two');

    const made = await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
    expect(made.url).toMatch(new RegExp(`^${ORIGIN}/sold/#[A-Za-z0-9_-]{43}$`));
    const stored = (await t.cloud.db.one('SELECT * FROM rep_sold_links WHERE link_id = $1', [made.link_id]))!;
    expect(stored['token_hash']).toBe(sha256Hex(secretOf(made.url)));
    expect(JSON.stringify(stored)).not.toContain(secretOf(made.url));

    const reply = await claim(secretOf(made.url));
    expect(reply.status).toBe(200);
    const setCookie = cookieOf(reply);
    expect(setCookie).toMatch(new RegExp(`^${SOLD_COOKIE}=[A-Za-z0-9_-]{43}; Path=/sold; Max-Age=\\d{8}; HttpOnly; SameSite=Strict$`));
    const deviceSecret = deviceSecretOf(setCookie);
    const deviceRow = (await t.cloud.db.one('SELECT * FROM rep_sold_devices WHERE account_id = $1', [s.rep['account_id']]))!;
    expect(deviceRow['secret_hash']).toBe(sha256Hex(deviceSecret));
    expect(JSON.stringify(deviceRow)).not.toContain(deviceSecret);
    // Behind HTTPS (a proxy that says so) the cookie is Secure as well.
    expect(cookieOf(await claim(secretOf(made.url), { 'x-forwarded-proto': 'https' }))).toContain('; Secure');
    const cookie = cookieHeader(setCookie);

    expect(await get('/sold', cookie)).toMatchObject({ status: 302, headers: { location: '/sold/' } });
    const home = await get('/sold/', cookie);
    expect(home.status).toBe(200);
    expect(home.text).toContain(`<p class="sold-who" data-testid="sold-rep-name">${s.rep['display_name']}</p>`);
    expect(home.text).toContain('<link rel="manifest" href="/sold/manifest.webmanifest">');
    expect(home.text).toContain('href="/sold/all"');
    const at = (id: string) => home.text.indexOf(`href="/sold/car/${id}"`);
    expect(at(newer.vehicleId)).toBeGreaterThan(-1);
    expect(at(older.vehicleId)).toBeGreaterThan(at(newer.vehicleId)); // most recent first
    expect(at(theirs.vehicleId)).toBe(-1);
    expect(at(unlisted)).toBe(-1);
    expect(at(retired.vehicleId)).toBe(-1);
    expect(home.text).toContain('$23,995');
    expect(home.text).toContain(`Stock ${older.stock}`);

    const searched = await get(`/sold/?q=${encodeURIComponent(older.stock)}`, cookie);
    expect(searched.text).toContain(`href="/sold/car/${older.vehicleId}"`);
    expect(searched.text).not.toContain(`href="/sold/car/${newer.vehicleId}"`);

    const all = await get('/sold/all', cookie);
    expect(all.status).toBe(200);
    expect(all.text).toContain(`href="/sold/car/${unlisted}"`);
    expect(all.text).toContain(`href="/sold/car/${theirs.vehicleId}"`);

    // Tap 1: the car. Its page names the buyers who asked about it, and one big Mark sold button.
    const car = await get(`/sold/car/${older.vehicleId}`, cookie);
    expect(car.status).toBe(200);
    expect(car.text).toContain('2021 Toyota Camry SE');
    expect(car.text).toContain('Pat Buyer One');
    expect(car.text).toContain('Casey Asker Two');
    expect(car.text).toContain(`value="${buyerLead}"`);
    expect(car.text).toContain('data-testid="sold-mark"');
    expect(csrfIn(car.text)).toBe(soldCsrfToken(t.cloud, deviceSecret));
    expect(car.text).toMatch(/<img [^>]*src="\/sold\/photo\/[^"]+"/);
    const photo = /src="(\/sold\/photo\/[^"]+)"/.exec(car.text)![1]!;
    const pic = await get(photo, cookie);
    expect(pic.status).toBe(200);
    expect(pic.headers['content-type']).toBe('image/png');
    expect((await get(photo)).status).toBe(404);

    // Taps 2 and 3: the buyer's name, then Mark sold. Nothing typed but the choice.
    const marked = await postForm(`/sold/car/${older.vehicleId}/mark`, cookie, { csrf: csrfIn(car.text), buyer_lead_id: buyerLead, buyer_name: '' });
    expect(marked.status).toBe(303);
    const sale = (await saleOf(older.vehicleId))!;
    expect(salePathOf(marked)).toBe(`/sold/sale/${sale['sale_id']}`);
    expect(sale).toMatchObject({ buyer_name: 'Pat Buyer One', buyer_lead_id: buyerLead, account_id: s.rep['account_id'], recorded_by: `sold-page:${s.rep['account_id']}` });
    expect(await statusOf(older.vehicleId)).toBe('SOLD');

    const done = await get(salePathOf(marked), cookie);
    expect(done.status).toBe(200);
    expect(done.text).toContain('data-testid="sold-done"');
    expect(done.text).toContain('2021 Toyota Camry SE');
    expect(done.text).toContain('The listing is being taken down.');
    expect(done.text).toContain('1 other person who asked about it will get a follow-up after a manager checks it on the Replies page.');
    expect(done.text).toContain(`action="/sold/sale/${sale['sale_id']}/undo"`);

    // A second Mark sold changes nothing and says who marked it and when.
    const again = await postForm(`/sold/car/${older.vehicleId}/mark`, cookie, { csrf: csrfIn(car.text), buyer_lead_id: '', buyer_name: 'Someone Else' });
    expect(again.status).toBe(303);
    expect(salePathOf(again)).toBe(`/sold/sale/${sale['sale_id']}?already=1`);
    const already = await get(salePathOf(again), cookie);
    expect(already.text).toMatch(new RegExp(`Already marked sold on [A-Z][a-z]{2} \\d{1,2}, \\d{4} by ${s.rep['display_name']}\\.`));
    expect((await t.cloud.db.query('SELECT sale_id FROM vehicle_sales WHERE vehicle_id = $1', [older.vehicleId])).length).toBe(1);

    // The car page itself says it too, and the home page lists the rep's recent sale.
    expect((await get(`/sold/car/${older.vehicleId}`, cookie)).text).toContain('Already marked sold on');
    const after = await get('/sold/', cookie);
    expect(after.text).toContain('data-testid="sold-recent"');
    expect(after.text).toContain(`href="/sold/sale/${sale['sale_id']}"`);

    // Audited with the device and the time, ids only.
    const audits = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'SOLD_PAGE_MARKED_SOLD' AND target = $1", [sale['sale_id']]);
    expect(audits).toHaveLength(2);
    expect(audits[0]!['actor_type']).toBe('sold_device');
    expect(audits[0]!['actor_id']).toBe(deviceRow['device_id']);
    expect(audits[0]!['data']).toMatchObject({ vehicle_id: older.vehicleId, account_id: s.rep['account_id'], device_id: deviceRow['device_id'], via: 'device', created: true });
    expect(audits[1]!['data']).toMatchObject({ created: false });

    // Undo, the same day.
    const undo = await postForm(`/sold/sale/${sale['sale_id']}/undo`, cookie, { csrf: csrfIn(done.text) });
    expect(undo.status).toBe(303);
    expect(await statusOf(older.vehicleId)).toBe('IN_STOCK');
    expect((await get(`/sold/sale/${sale['sale_id']}`, cookie)).text).toContain('data-testid="sold-undone"');
  });

  it('types a buyer name instead of picking one, and never writes it to a log line or an audit entry', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    await inquirer(s.rep, car, 'Lee Inquirer');
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const page = await get(`/sold/car/${car.vehicleId}`, cookie);
    const marked = await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf: csrfIn(page.text), buyer_name: `  ${TYPED_BUYER}  ` });
    expect(marked.status).toBe(303);
    expect((await saleOf(car.vehicleId))!).toMatchObject({ buyer_name: TYPED_BUYER, buyer_lead_id: null });
    const audits = await t.cloud.db.query('SELECT actor_id, target, data FROM audit_events WHERE tenant_id = $1', [t.tenantId]);
    expect(JSON.stringify(audits)).not.toContain('Quillfeather');
    expect(logLines.join('\n')).not.toContain('Quillfeather');

    // Too long, or empty with no pick: refused in plain words, nothing recorded, and the refusal never repeats the name.
    const other = await listed(s, s.rep);
    const otherPage = await get(`/sold/car/${other.vehicleId}`, cookie);
    const long = await postForm(`/sold/car/${other.vehicleId}/mark`, cookie, { csrf: csrfIn(otherPage.text), buyer_name: `${TYPED_BUYER} `.repeat(10) });
    expect(long.status).toBe(400);
    expect(long.text).not.toContain('Quillfeather');
    const empty = await postForm(`/sold/car/${other.vehicleId}/mark`, cookie, { csrf: csrfIn(otherPage.text), buyer_name: ' ' });
    expect(empty.status).toBe(400);
    expect(await saleOf(other.vehicleId)).toBeUndefined();
  });

  it('refuses a Mark sold without the page\'s CSRF value or from another origin', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const csrf = csrfIn((await get(`/sold/car/${car.vehicleId}`, cookie)).text);
    expect((await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf: 'nope', buyer_name: 'A Buyer' })).status).toBe(403);
    expect((await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf, buyer_name: 'A Buyer' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf, buyer_name: 'A Buyer' }, {})).status).toBe(403);
    // Another device's CSRF value does not fit this device.
    const second = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const secondCsrf = csrfIn((await get(`/sold/car/${car.vehicleId}`, second)).text);
    expect((await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf: secondCsrf, buyer_name: 'A Buyer' })).status).toBe(403);
    expect(await saleOf(car.vehicleId)).toBeUndefined();
    // A claim from another origin is refused too.
    const link = (await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url;
    expect((await claim(secretOf(link), { origin: 'https://evil.example' })).status).toBe(403);
  });

  it(`stops a rep after ${SOLD_SALES_PER_HOUR} sales in an hour, so a lost phone cannot empty the stock`, async () => {
    const s = await shop();
    const cars = [];
    for (let i = 0; i <= SOLD_SALES_PER_HOUR; i++) cars.push(await listed(s, s.rep));
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const csrf = csrfIn((await get('/sold/', cookie)).text);
    for (const car of cars.slice(0, SOLD_SALES_PER_HOUR)) {
      expect((await postForm(`/sold/car/${car.vehicleId}/mark`, cookie, { csrf, buyer_name: 'A Buyer' })).status).toBe(303);
    }
    const last = cars[SOLD_SALES_PER_HOUR]!;
    const refused = await postForm(`/sold/car/${last.vehicleId}/mark`, cookie, { csrf, buyer_name: 'A Buyer' });
    expect(refused.status).toBe(429);
    expect(refused.text).toContain('ask your manager');
    expect(await saleOf(last.vehicleId)).toBeUndefined();
  });
});

describe('the Sold page: revocation', () => {
  it('a new link keeps remembered devices, Turn off ends every one, and the old link stops', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    const first = await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
    const cookie = await rememberDevice(first.url);
    const second = await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
    expect(await claim(secretOf(first.url))).toMatchObject({ status: 404, json: { error: 'LINK_NOT_VALID' } });
    expect((await get('/sold/', cookie)).text).toContain(`href="/sold/car/${car.vehicleId}"`);
    const secondCookie = await rememberDevice(second.url);

    await turnOffRepSold(t.cloud, tenantAdmin, s.rep['account_id']);
    for (const c of [cookie, secondCookie]) {
      const page = await get('/sold/', c);
      expect(page.text).toContain(UNKNOWN_TEXT);
      expect(page.text).not.toContain(car.vehicleId);
      expect((await get(`/sold/car/${car.vehicleId}`, c)).status).toBe(404);
    }
    expect((await claim(secretOf(second.url))).status).toBe(404);
    const revoked = await t.cloud.db.query('SELECT revoked_at FROM rep_sold_devices WHERE account_id = $1', [s.rep['account_id']]);
    expect(revoked.every((d) => d['revoked_at'] !== null)).toBe(true);
    const audit = await t.cloud.db.query("SELECT action, data FROM audit_events WHERE target = $1 AND action LIKE 'SOLD_PAGE_%' ORDER BY at", [s.rep['account_id']]);
    expect(audit.map((a) => a['action'])).toEqual(['SOLD_PAGE_LINK_MADE', 'SOLD_PAGE_LINK_MADE', 'SOLD_PAGE_TURNED_OFF']);
    expect(JSON.stringify(audit)).not.toContain(secretOf(second.url));
  });

  it('a salesperson whose account is turned off or removed loses the page at once', async () => {
    const s = await shop();
    await listed(s, s.rep);
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    expect((await get('/sold/', cookie)).text).not.toContain(UNKNOWN_TEXT);
    await t.cloud.db.query("UPDATE accounts SET status = 'DISABLED' WHERE account_id = $1", [s.rep['account_id']]);
    expect((await get('/sold/', cookie)).text).toContain(UNKNOWN_TEXT);
    await t.cloud.db.query("UPDATE accounts SET status = 'READY', removed_at = now() WHERE account_id = $1", [s.rep['account_id']]);
    expect((await get('/sold/', cookie)).text).toContain(UNKNOWN_TEXT);
  });

  it('staff can forget one device and keep the others', async () => {
    const s = await shop();
    const link = (await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url;
    const phone = await rememberDevice(link);
    const desk = await rememberDevice(link);
    const staff = await dashboardSession(t.cloud, adminEmail, PASSWORD);
    const devices = await t.cloud.db.query('SELECT device_id, secret_hash FROM rep_sold_devices WHERE account_id = $1', [s.rep['account_id']]);
    const phoneRow = devices.find((d) => d['secret_hash'] === sha256Hex(decodeURIComponent(phone.slice(SOLD_COOKIE.length + 1))))!;
    const forgot = await postForm(`/admin/accounts/${s.rep['account_id']}/sold-devices/${phoneRow['device_id']}/forget`, staff.cookie, { csrf: staff.csrf }, {});
    expect(forgot.status).toBe(303);
    expect((await get('/sold/', phone)).text).toContain(UNKNOWN_TEXT);
    expect((await get('/sold/', desk)).text).not.toContain(UNKNOWN_TEXT);
  });
});

describe('the Sold page: isolation', () => {
  it('never lists or opens another dealership\'s cars, photos or sales', async () => {
    const here = await shop();
    const there = await shop();
    const mine = await listed(here, here.rep);
    const foreign = await listed(there, there.rep);
    const foreignSpare = (await addTestVehicle(t, there.dealershipId))['vehicle_id'] as string;
    const foreignLead = await inquirer(there.rep, foreign, 'Far Away Buyer');
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, here.rep['account_id'])).url);
    const theirCookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, there.rep['account_id'])).url);

    const home = await get('/sold/', cookie);
    const all = await get('/sold/all', cookie);
    for (const page of [home, all]) {
      expect(page.text).toContain(mine.vehicleId);
      expect(page.text).not.toContain(foreign.vehicleId);
      expect(page.text).not.toContain(foreignSpare);
    }
    expect((await get(`/sold/car/${foreign.vehicleId}`, cookie)).status).toBe(404);
    expect((await get(`/sold/car/${foreignSpare}`, cookie)).status).toBe(404);
    const theirCar = await get(`/sold/car/${foreign.vehicleId}`, theirCookie);
    const foreignPhoto = /src="(\/sold\/photo\/[^"]+)"/.exec(theirCar.text)![1]!;
    expect((await get(foreignPhoto, cookie)).status).toBe(404);
    const csrf = csrfIn(home.text);
    expect((await postForm(`/sold/car/${foreign.vehicleId}/mark`, cookie, { csrf, buyer_name: 'A Buyer' })).status).toBe(404);
    // A buyer conversation of another dealership cannot be named on a car of this one.
    expect((await postForm(`/sold/car/${mine.vehicleId}/mark`, cookie, { csrf, buyer_lead_id: foreignLead, buyer_name: '' })).status).toBe(400);
    expect(await saleOf(foreign.vehicleId)).toBeUndefined();
    expect(await saleOf(mine.vehicleId)).toBeUndefined();

    // Their sale is not ours to see or undo.
    const theirCsrf = csrfIn(theirCar.text);
    const sold = await postForm(`/sold/car/${foreign.vehicleId}/mark`, theirCookie, { csrf: theirCsrf, buyer_name: 'A Buyer' });
    const salePath = salePathOf(sold);
    expect((await get(salePath, cookie)).status).toBe(404);
    expect((await postForm(`${salePath}/undo`, cookie, { csrf })).status).toBe(404);
    expect(await statusOf(foreign.vehicleId)).toBe('SOLD');
  });

  it('another salesperson of the same dealership cannot undo this rep\'s sale', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    const mine = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const theirs = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.other['account_id'])).url);
    const csrf = csrfIn((await get('/sold/', mine)).text);
    const sold = await postForm(`/sold/car/${car.vehicleId}/mark`, mine, { csrf, buyer_name: 'A Buyer' });
    expect((await get(salePathOf(sold), theirs)).status).toBe(404);
    expect((await postForm(`${salePathOf(sold)}/undo`, theirs, { csrf: csrfIn((await get('/sold/', theirs)).text) })).status).toBe(404);
    expect(await statusOf(car.vehicleId)).toBe('SOLD');
  });
});

describe('the Sold page: unknown devices', () => {
  it('an unknown device sees one same page that names nothing, and every bad link gets one same refusal', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    const link = await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
    const revokedCookie = await rememberDevice(link.url);
    await turnOffRepSold(t.cloud, tenantAdmin, s.rep['account_id']);

    const pages = [
      await get('/sold/'),
      await get('/sold/', `${SOLD_COOKIE}=${'A'.repeat(43)}`),
      await get('/sold/', `${SOLD_COOKIE}=not-a-secret`),
      await get('/sold/', revokedCookie),
    ];
    const strip = (html: string) => html.replace(/nonce="[^"]+"/g, 'nonce=""').replace(/nonce-[^']+'/g, "nonce-'");
    for (const page of pages) {
      expect(page.status).toBe(200);
      expect(page.text).toContain(UNKNOWN_TEXT);
      expect(strip(page.text)).toBe(strip(pages[0]!.text));
      for (const secret of [s.rep['display_name'], 'Sold Page Motors', 'Test Motors', 'Camry', car.vehicleId, '$23,995']) expect(page.text).not.toContain(secret);
    }
    for (const pathname of [`/sold/car/${car.vehicleId}`, '/sold/all', `/sold/photo/x`]) {
      const reply = await get(pathname, revokedCookie);
      expect(reply.status).toBe(404);
      expect(reply.text).not.toContain('Camry');
    }
    expect((await postForm(`/sold/car/${car.vehicleId}/mark`, undefined, { csrf: 'x', buyer_name: 'A Buyer' })).status).toBe(404);
    expect(await saleOf(car.vehicleId)).toBeUndefined();

    const refusals = [await claim(secretOf(link.url)), await claim('B'.repeat(43)), await claim('short'), await claim('')];
    for (const r of refusals) expect(r).toMatchObject({ status: 404, json: { error: 'LINK_NOT_VALID' } });
    expect((await call(ORIGIN, 'POST', '/sold/claim', { headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415);
  });

  it('the Sold cookie opens nothing under /admin', async () => {
    const s = await shop();
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    for (const pathname of ['/admin/overview', '/admin/accounts', `/admin/accounts/${s.rep['account_id']}/sold`, '/admin/replies']) {
      const reply = await get(pathname, cookie);
      expect(reply.status, pathname).toBe(303);
      expect(String(reply.headers.location)).toMatch(/^\/admin\/login/);
    }
    const api = await get('/v1/admin/tenants', cookie);
    expect(api.status).toBe(401);
  });
});

describe('the Sold page: staff', () => {
  it('the Accounts page shows the Sold page controls; making a link shows it once with a QR code and a Copy button', async () => {
    const s = await shop();
    const staff = await dashboardSession(t.cloud, adminEmail, PASSWORD);
    const accounts = await get('/admin/accounts', staff.cookie);
    expect(accounts.status).toBe(200);
    expect(accounts.text).toContain('Sold page link');
    expect(accounts.text).toContain(`href="/admin/accounts/${s.rep['account_id']}/sold"`);
    expect(accounts.text).toContain(`action="/admin/accounts/${s.rep['account_id']}/sold-link"`);

    const made = await postForm(`/admin/accounts/${s.rep['account_id']}/sold-link`, staff.cookie, { csrf: staff.csrf }, {});
    expect(made.status).toBe(200);
    const url = /data-testid="sold-link-url"[^>]*value="([^"]+)"/.exec(made.text)?.[1] ?? '';
    expect(url).toMatch(new RegExp(`^${ORIGIN}/sold/#[A-Za-z0-9_-]{43}$`));
    expect(made.text).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(made.text).toContain('data-testid="sold-link-copy"');
    const csp = String(made.headers['content-security-policy']);
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
    expect(made.headers['cache-control']).toBe('no-store');
    expect((await claim(secretOf(url))).status).toBe(200);

    // The link is shown once: the Accounts page afterwards shows the status, never the link.
    const later = await get('/admin/accounts', staff.cookie);
    expect(later.text).not.toContain(secretOf(url));
    expect(later.text).toContain('1 device');

    // Turn off is there too.
    const off = await postForm(`/admin/accounts/${s.rep['account_id']}/sold-off`, staff.cookie, { csrf: staff.csrf }, {});
    expect(off.status).toBe(303);
    expect((await claim(secretOf(url))).status).toBe(404);
  });

  it('an operator cannot make a link but can turn one off; another tenant\'s staff cannot touch it', async () => {
    const s = await shop();
    const email = `sold-op-${++counter}@sold.test`;
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'operator', password: PASSWORD });
    const op = await dashboardSession(t.cloud, email, PASSWORD);
    expect((await get('/admin/accounts', op.cookie)).text).not.toContain(`action="/admin/accounts/${s.rep['account_id']}/sold-link"`);
    expect((await postForm(`/admin/accounts/${s.rep['account_id']}/sold-link`, op.cookie, { csrf: op.csrf }, {})).status).toBe(403);
    await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
    expect((await postForm(`/admin/accounts/${s.rep['account_id']}/sold-off`, op.cookie, { csrf: op.csrf }, {})).status).toBe(303);

    const other = await createTenant(t.cloud, `Sold Other Tenant ${++counter}`);
    const outsiderEmail = `sold-out-${counter}@sold.test`;
    await createStaffUser(t.cloud, { tenantId: other.tenant_id, email: outsiderEmail, role: 'tenant_admin', password: PASSWORD });
    const outsider = await dashboardSession(t.cloud, outsiderEmail, PASSWORD);
    expect((await postForm(`/admin/accounts/${s.rep['account_id']}/sold-link`, outsider.cookie, { csrf: outsider.csrf }, {})).status).toBe(404);
    expect((await get(`/admin/accounts/${s.rep['account_id']}/sold`, outsider.cookie)).status).toBe(404);
  });

  it('staff open any salesperson\'s Sold page from the dashboard and mark a car sold there', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    const theirs = await listed(s, s.other);
    const staff = await dashboardSession(t.cloud, adminEmail, PASSWORD);
    const base = `/admin/accounts/${s.rep['account_id']}/sold`;
    const page = await get(base, staff.cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain(s.rep['display_name']);
    expect(page.text).toContain(`href="${base}/car/${car.vehicleId}"`);
    expect(page.text).not.toContain(`href="${base}/car/${theirs.vehicleId}"`);
    const carPage = await get(`${base}/car/${car.vehicleId}`, staff.cookie);
    expect(carPage.text).toMatch(/<img [^>]*src="\/admin\/photos\/[^"]+"/);
    const marked = await postForm(`${base}/car/${car.vehicleId}/mark`, staff.cookie, { csrf: staff.csrf, buyer_name: 'Walk In Buyer' }, {});
    expect(marked.status).toBe(303);
    const sale = (await saleOf(car.vehicleId))!;
    expect(salePathOf(marked)).toBe(`${base}/sale/${sale['sale_id']}`);
    expect(sale['account_id']).toBe(s.rep['account_id']);
    expect(sale['recorded_by']).toBe(tenantAdmin.userId);
    const audit = await t.cloud.db.one("SELECT actor_type, data FROM audit_events WHERE action = 'SOLD_PAGE_MARKED_SOLD' AND target = $1", [sale['sale_id']]);
    expect(audit).toMatchObject({ actor_type: 'staff', data: { via: 'staff', device_id: null } });
    expect((await get(salePathOf(marked), staff.cookie)).text).toContain('data-testid="sold-done"');
  });
});

describe('the Sold page: home screen', () => {
  it('serves a manifest and icons for Add to Home Screen, and a one-time hint', async () => {
    const manifest = await get('/sold/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(manifest.headers['content-type']).toContain('application/manifest+json');
    expect(manifest.json).toMatchObject({ name: 'Sold', short_name: 'Sold', start_url: '/sold/', scope: '/sold/', display: 'standalone' });
    const sizes = (manifest.json.icons as { src: string; sizes: string; type: string }[]).map((i) => [i.src, i.sizes, i.type]);
    expect(sizes).toEqual(expect.arrayContaining([['/sold/icon-192.png', '192x192', 'image/png'], ['/sold/icon-512.png', '512x512', 'image/png']]));
    for (const size of [192, 512]) {
      const icon = (await get(`/sold/icon-${size}.png`)) as Reply & { raw: Buffer };
      expect(icon.status).toBe(200);
      expect(icon.headers['content-type']).toBe('image/png');
      expect(icon.raw.subarray(1, 4).toString('latin1')).toBe('PNG');
      expect(icon.raw.readUInt32BE(16)).toBe(size);
      expect(icon.raw.readUInt32BE(20)).toBe(size);
    }
    expect((await get('/sold/icon.svg')).headers['content-type']).toContain('image/svg+xml');

    const s = await shop();
    const cookie = await rememberDevice((await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id'])).url);
    const phone = await get('/sold/?welcome=1', cookie, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148' });
    expect(phone.text).toContain('data-testid="sold-hint"');
    expect(phone.text).toContain('Add to Home Screen');
    const desk = await get('/sold/?welcome=1', cookie, { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    expect(desk.text).toContain('bookmark');
    expect((await get('/sold/', cookie)).text).not.toContain('data-testid="sold-hint"');
    expect(phone.text).toContain('<link rel="apple-touch-icon" href="/sold/icon-192.png">');
  });

  it('fits a 360 px phone and a 1280 px desktop: link once, then three taps to Mark sold', async () => {
    const s = await shop();
    const car = await listed(s, s.rep);
    await listed(s, s.rep);
    await inquirer(s.rep, car, 'Pat Browser Buyer');
    const browser = await chromium.launch({ headless: true });
    try {
      for (const width of [360, 1280]) {
        const link = await createRepSoldLink(t.cloud, tenantAdmin, s.rep['account_id']);
        const context = await browser.newContext({ viewport: { width, height: width === 360 ? 740 : 800 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(msg.text());
        });
        await page.goto(link.url);
        await page.waitForURL(`${ORIGIN}/sold/?welcome=1`);
        await expect(page.locator('[data-testid="sold-rep-name"]').textContent()).resolves.toBe(s.rep['display_name']);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        // A plain /sold later on the same device opens straight away.
        await page.goto(`${ORIGIN}/sold`);
        await page.waitForSelector('[data-testid="sold-rep-name"]');
        if (width === 1280) {
          // The page already sold this car at 360 px: undo it first, from the recent sales list.
          await page.click('[data-testid="sold-recent"] a');
          await page.click('[data-testid="sold-undo"]');
          await page.goto(`${ORIGIN}/sold/`);
        }
        await page.click(`a[href="/sold/car/${car.vehicleId}"]`); // tap 1
        await page.click('text=Pat Browser Buyer'); // tap 2
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        const button = await page.locator('[data-testid="sold-mark"]').boundingBox();
        expect(button!.height).toBeGreaterThanOrEqual(44);
        await page.click('[data-testid="sold-mark"]'); // tap 3
        await page.waitForSelector('[data-testid="sold-done"]');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect((await saleOf(car.vehicleId))!['buyer_name']).toBe('Pat Browser Buyer');
        expect(errors).toEqual([]);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }, 90_000);
});

describe('the Sold page: off by default', () => {
  it('without the setting nothing answers under /sold and the Accounts page shows no Sold controls', async () => {
    const off = await openTestCloud();
    const plain = await startCloudServer({ cloud: off.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      expect(soldPageFor(off.cloud)).toBeUndefined();
      for (const pathname of ['/sold', '/sold/', '/sold/manifest.webmanifest', '/sold/icon-192.png']) expect((await call(plain.url, 'GET', pathname)).status, pathname).toBe(404);
      const claimed = await call(plain.url, 'POST', '/sold/claim', { headers: { 'content-type': 'application/json' }, body: '{"link":"x"}' });
      expect(claimed.status).toBe(404);
      const { device } = await pairTestDevice(off, off.dealershipId);
      const created = await createAccount(off.cloud, off.admin, { deviceId: device.deviceId, displayName: 'Off Rep', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'offrep' });
      const staff = await dashboardSession(off.cloud, 'ops@dreidas.test', 'admin-pass-1');
      const accounts = await call(plain.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
      expect(accounts.status).toBe(200);
      expect(accounts.text).not.toContain('Sold page');
      expect((await call(plain.url, 'GET', `/admin/accounts/${created.account_id}/sold`, { headers: { cookie: staff.cookie } })).status).toBe(404);
      await expect(createRepSoldLink(off.cloud, off.admin, created.account_id)).rejects.toMatchObject({ status: 404 });
    } finally {
      await plain.close();
      await off.close();
    }
  });

  it('refuses to start with a Sold page origin that is not https', async () => {
    await expect(startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, soldPage: { origin: 'http://sold.example.test' } })).rejects.toThrow(/Sold page origin must start with https/);
  });
});
