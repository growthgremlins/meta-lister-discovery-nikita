import { randomToken, sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { remoteSignInOriginProblem } from './sign-in-links.js';
import { assertTenantAccess, audit, notFound, retryOnUniqueRace } from './util.js';
import { buyerNameToStore, markVehicleSold, undoVehicleSale, type MarkSoldResult } from './vehicle-sales.js';
import { listingTitle } from './vehicles.js';

/*
 * The salesperson's Sold page access (task sold-2-rep-sold-page, owner decisions D56/D57,
 * docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md section 5, docs/ops/SOLD_PAGE.md). SIMULATED and testmarket in tests.
 *
 *  - Each salesperson (account) has at most one personal link: <origin>/sold/#<43-character random secret>. Only its
 *    SHA-256 is stored (rep_sold_links, migration 0044); staff see the link once when they make it. Admins make and
 *    re-make it (the old link stops, devices that opened it stay); any staff user of the tenant may turn it off, which
 *    ends the link and every remembered device at once, or forget one device.
 *  - Opening the link once on a device trades it for a device secret (rep_sold_devices, hash only) held in an HttpOnly
 *    cookie scoped to /sold. After that plain /sold works on that device. The cookie grants this salesperson's Sold page
 *    for their dealership only: never anything under /admin or the API (it is not a staff token and the browser never
 *    sends it outside /sold).
 *  - A device acts as a synthetic operator principal "sold-page:<account_id>" of its tenant. Every query here is also
 *    bound to the device's own dealership and account, so the principal never reaches another dealership's rows.
 *  - The page is off unless the cloud runs with META_LISTER_SOLD_PAGE_ORIGIN (attachSoldPage). Off: no route under
 *    /sold answers, staff cannot make links and the Accounts page shows no Sold controls.
 *
 * The buyer's name is personal data: it goes to markVehicleSold (vehicle_sales.buyer_name) and nowhere else. Audit
 * entries here carry ids only.
 */

export const SOLD_COOKIE = 'ml_sold';
export const SOLD_PREFIX = '/sold/';
/** Sales one salesperson may record from their Sold page per hour, so a lost phone cannot empty the stock. */
export const SOLD_SALES_PER_HOUR = 10;
/** Remembered devices one salesperson may have at once (phone, desk, tablet, a spare). */
export const SOLD_DEVICES_MAX = 10;
/** The recent sales the page shows. */
export const SOLD_RECENT_DAYS = 30;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SoldPageSettings {
  /** The public origin of the Sold page, for example https://name.example.ts.net. */
  origin: string;
}

/** Checks the configured origin: https (or http on loopback in tests), an origin only. */
export function soldPageSettings(opts: { origin: string; allowLoopbackHttp?: boolean }): SoldPageSettings {
  const problem = remoteSignInOriginProblem(opts.origin, { allowLoopbackHttp: opts.allowLoopbackHttp === true });
  if (problem) throw new Error(`Sold page origin ${problem}`);
  return { origin: new URL(opts.origin).origin };
}

const runtimes = new WeakMap<Cloud, SoldPageSettings>();

export function attachSoldPage(cloud: Cloud, settings: SoldPageSettings): void {
  runtimes.set(cloud, settings);
}

export function detachSoldPage(cloud: Cloud, settings: SoldPageSettings): void {
  if (runtimes.get(cloud) === settings) runtimes.delete(cloud);
}

/** The Sold page settings while it is on; undefined while it is off (the default). */
export function soldPageFor(cloud: Cloud): SoldPageSettings | undefined {
  return runtimes.get(cloud);
}

function requireOn(cloud: Cloud): SoldPageSettings {
  const settings = soldPageFor(cloud);
  if (!settings) throw notFound('SOLD_PAGE_OFF');
  return settings;
}

const isAdmin = (staff: StaffPrincipal) => staff.role === 'platform_admin' || staff.role === 'tenant_admin';

/** Who uses the Sold page: a remembered device of a salesperson, or a staff user opening it from the dashboard. */
export interface SoldActor {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  displayName: string;
  /** The remembered device; null for staff. */
  deviceId: string | null;
  /** The principal the sale is recorded as: the staff user, or "sold-page:<account_id>" for a device. */
  staff: StaffPrincipal;
  via: 'device' | 'staff';
}

const devicePrincipal = (tenantId: string, accountId: string): StaffPrincipal => ({ kind: 'staff', userId: `sold-page:${accountId}`, tenantId, role: 'operator' });

/** The salesperson a device secret belongs to, or null (unknown, forgotten, turned off, account off or removed). */
export async function soldActorFromDevice(cloud: Cloud, deviceSecret: string | undefined): Promise<SoldActor | null> {
  if (!soldPageFor(cloud) || !deviceSecret || !SECRET_PATTERN.test(deviceSecret)) return null;
  const row = await cloud.db.one(
    `SELECT d.device_id, d.tenant_id, d.dealership_id, d.account_id, a.display_name
     FROM rep_sold_devices d JOIN accounts a ON a.account_id = d.account_id
     WHERE d.secret_hash = $1 AND d.revoked_at IS NULL AND a.status <> 'DISABLED' AND a.removed_at IS NULL
       AND a.tenant_id = d.tenant_id AND a.dealership_id = d.dealership_id`,
    [sha256Hex(deviceSecret)],
  );
  if (!row) return null;
  return {
    tenantId: row['tenant_id'],
    dealershipId: row['dealership_id'],
    accountId: row['account_id'],
    displayName: String(row['display_name']),
    deviceId: row['device_id'],
    staff: devicePrincipal(row['tenant_id'], row['account_id']),
    via: 'device',
  };
}

/** A staff user opening a salesperson's Sold page from the dashboard (any staff user of the tenant). */
export async function soldActorForStaff(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<SoldActor> {
  requireOn(cloud);
  const account = await cloud.db.one('SELECT account_id, tenant_id, dealership_id, display_name, removed_at FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (account['removed_at'] !== null) throw notFound('NO_SUCH_ACCOUNT');
  return {
    tenantId: account['tenant_id'],
    dealershipId: account['dealership_id'],
    accountId: account['account_id'],
    displayName: String(account['display_name']),
    deviceId: null,
    staff,
    via: 'staff',
  };
}

/** One car as the Sold page shows it. */
export interface SoldCar {
  vehicle_id: string;
  title: string;
  stock_number: string | null;
  price_cents: number;
  photo_id: string | null;
}

const PHOTO = `(SELECT p.photo_id FROM vehicle_photos p WHERE p.vehicle_id = v.vehicle_id AND p.retired_at IS NULL ORDER BY p.position LIMIT 1) AS photo_id`;

function car(row: Row): SoldCar {
  return {
    vehicle_id: row['vehicle_id'],
    title: listingTitle(row),
    stock_number: row['stock_number'] ?? null,
    price_cents: Number(row['price_cents']),
    photo_id: row['photo_id'] ?? null,
  };
}

/** A search text as an ILIKE pattern with its wildcards taken literally; null when empty. */
function searchPattern(q: string | undefined): string | null {
  const clean = (q ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean === '' ? null : `%${clean.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const MATCHES = `($4::text IS NULL OR concat_ws(' ', v.year, v.make, v.model, v.trim, v.stock_number, v.vin) ILIKE $4)`;

/**
 * The salesperson's current listings (LIVE or PENDING_CREATE on their account), newest first, cars not yet sold. A
 * RETIRING listing of a car that is not sold counts too: after a same-day undo the retire asked for at the sale may
 * still be on its way, and until it comes down the car is still on this salesperson's account.
 */
export async function repListings(cloud: Cloud, actor: SoldActor, q?: string): Promise<SoldCar[]> {
  const rows = await cloud.db.query(
    `SELECT v.*, ${PHOTO}, x.listed_at FROM (
       SELECT vehicle_id, max(created_at) AS listed_at FROM listings
       WHERE tenant_id = $1 AND dealership_id = $2 AND account_id = $3 AND status IN ('LIVE', 'PENDING_CREATE', 'RETIRING')
       GROUP BY vehicle_id) x
     JOIN vehicles v ON v.vehicle_id = x.vehicle_id
     WHERE v.tenant_id = $1 AND v.dealership_id = $2 AND v.status <> 'SOLD' AND ${MATCHES}
     ORDER BY x.listed_at DESC, v.vehicle_id LIMIT 100`,
    [actor.tenantId, actor.dealershipId, actor.accountId, searchPattern(q)],
  );
  return rows.map(car);
}

/** Every in-stock vehicle of the dealership ("A car that is not on my list"), newest first. */
export async function dealershipStock(cloud: Cloud, actor: SoldActor, q?: string): Promise<SoldCar[]> {
  const rows = await cloud.db.query(
    `SELECT v.*, ${PHOTO} FROM vehicles v
     WHERE v.tenant_id = $1 AND v.dealership_id = $2 AND v.status = 'IN_STOCK' AND $3::text IS NOT NULL AND ${MATCHES}
     ORDER BY v.created_at DESC, v.vehicle_id LIMIT 200`,
    [actor.tenantId, actor.dealershipId, actor.accountId, searchPattern(q)],
  );
  return rows.map(car);
}

export interface SoldInquirer {
  lead_id: string;
  name: string;
}

export interface ActiveSale {
  sale_id: string;
  sold_at: Date;
  /** The salesperson it was recorded for, else "the office". */
  seller: string;
  account_id: string | null;
}

export interface SoldCarPage {
  car: SoldCar;
  timezone: string;
  inquirers: SoldInquirer[];
  sale: ActiveSale | null;
}

/**
 * One car of the salesperson's dealership: in stock, on their own listing, or already sold (to say so). Anything else,
 * and every car of another dealership, does not exist here.
 */
export async function soldVehicle(cloud: Cloud, actor: SoldActor, vehicleId: string): Promise<SoldCarPage> {
  const row = await cloud.db.one(
    `SELECT v.*, ${PHOTO}, d.timezone FROM vehicles v JOIN dealerships d ON d.dealership_id = v.dealership_id
     WHERE v.vehicle_id = $1 AND v.tenant_id = $2 AND v.dealership_id = $3
       AND (v.status = 'IN_STOCK'
            OR EXISTS (SELECT 1 FROM listings l WHERE l.vehicle_id = v.vehicle_id AND l.account_id = $4 AND l.status IN ('LIVE', 'PENDING_CREATE'))
            OR EXISTS (SELECT 1 FROM vehicle_sales s WHERE s.vehicle_id = v.vehicle_id AND s.undone_at IS NULL))`,
    [vehicleId, actor.tenantId, actor.dealershipId, actor.accountId],
  );
  if (!row) throw notFound('NO_SUCH_VEHICLE');
  const leads = await cloud.db.query(
    `SELECT l.lead_id, l.buyer_handle FROM leads l
     WHERE l.tenant_id = $1 AND l.dealership_id = $2
       AND (l.vehicle_id = $3 OR l.listing_id IN (SELECT listing_id FROM listings WHERE vehicle_id = $3))
     ORDER BY l.created_at DESC, l.lead_id LIMIT 20`,
    [actor.tenantId, actor.dealershipId, vehicleId],
  );
  return {
    car: car(row),
    timezone: String(row['timezone'] ?? 'America/Chicago'),
    inquirers: leads.map((l) => ({ lead_id: l['lead_id'], name: String(l['buyer_handle']) })),
    sale: await activeSale(cloud, actor, vehicleId),
  };
}

async function activeSale(cloud: Cloud, actor: SoldActor, vehicleId: string): Promise<ActiveSale | null> {
  const sale = await cloud.db.one(
    `SELECT s.sale_id, s.sold_at, s.account_id, a.display_name FROM vehicle_sales s LEFT JOIN accounts a ON a.account_id = s.account_id
     WHERE s.vehicle_id = $1 AND s.tenant_id = $2 AND s.dealership_id = $3 AND s.undone_at IS NULL`,
    [vehicleId, actor.tenantId, actor.dealershipId],
  );
  if (!sale) return null;
  return { sale_id: sale['sale_id'], sold_at: new Date(sale['sold_at']), seller: sale['display_name'] ? String(sale['display_name']) : 'the office', account_id: sale['account_id'] };
}

async function touchDevice(cloud: Cloud, actor: SoldActor, now: Date): Promise<void> {
  if (actor.deviceId) await cloud.db.query('UPDATE rep_sold_devices SET last_used_at = $2 WHERE device_id = $1', [actor.deviceId, now.toISOString()]);
}

/** Mark sold from the Sold page: the buyer is one of the car's inquirers, or a typed name, or both. */
export async function soldMarkSold(
  cloud: Cloud,
  actor: SoldActor,
  vehicleId: string,
  input: { buyerLeadId?: string | undefined; buyerName?: string | undefined },
  now: Date = new Date(),
): Promise<MarkSoldResult> {
  const page = await soldVehicle(cloud, actor, vehicleId);
  let result: MarkSoldResult;
  if (page.sale) {
    // A second press: nothing changes, and the page says who marked it and when.
    const sale = (await cloud.db.one('SELECT * FROM vehicle_sales WHERE sale_id = $1', [page.sale.sale_id]))!;
    result = { created: false, sale, retire: { queued: [], held: [], later: null }, follow_ups: 0 };
  } else {
    const leadId = input.buyerLeadId?.trim() || null;
    const lead = leadId ? page.inquirers.find((i) => i.lead_id === leadId) : undefined;
    if (leadId && !lead) throw new HttpError(400, 'BAD_BUYER_LEAD', 'pick one of the people who asked about this car, or type the name');
    const typed = (input.buyerName ?? '').trim();
    const buyerName = buyerNameToStore(typed === '' && lead ? lead.name : typed === '' ? '' : typed);
    if (actor.via === 'device') {
      const recent = await cloud.db.one(
        "SELECT count(*)::int AS n FROM vehicle_sales WHERE recorded_by = $1 AND sold_at > $2::timestamptz - interval '1 hour'",
        [actor.staff.userId, now.toISOString()],
      );
      if (Number(recent?.['n'] ?? 0) >= SOLD_SALES_PER_HOUR) {
        throw new HttpError(429, 'TOO_MANY_SALES', `That is ${SOLD_SALES_PER_HOUR} sales in one hour from this page. Wait a while, or ask your manager to mark it sold.`);
      }
    }
    result = await markVehicleSold(cloud, actor.staff, { vehicleId, buyerName, buyerLeadId: lead?.lead_id ?? null, accountId: actor.accountId }, now);
  }
  await audit(cloud.db, {
    tenantId: actor.tenantId,
    actorType: actor.via === 'device' ? 'sold_device' : 'staff',
    actorId: actor.via === 'device' ? actor.deviceId : actor.staff.userId,
    action: 'SOLD_PAGE_MARKED_SOLD',
    target: result.sale['sale_id'],
    data: {
      sale_id: result.sale['sale_id'],
      vehicle_id: vehicleId,
      dealership_id: actor.dealershipId,
      account_id: actor.accountId,
      device_id: actor.deviceId,
      via: actor.via,
      created: result.created,
      at: now.toISOString(),
    },
  });
  await touchDevice(cloud, actor, now);
  return result;
}

export interface SoldSaleView {
  sale_id: string;
  car: SoldCar;
  sold_at: Date;
  undone_at: Date | null;
  seller: string;
  follow_ups: number;
  /** Listings the car has or had: the page says the listing comes down only when there is one. */
  listings: number;
  timezone: string;
  /** Undo is offered: not undone yet, recorded today (the service still checks the day) and by this device or staff. */
  can_undo: boolean;
}

/** One sale of this salesperson (their account), in their dealership. */
export async function soldSale(cloud: Cloud, actor: SoldActor, saleId: string): Promise<SoldSaleView> {
  const row = await cloud.db.one(
    `SELECT s.sale_id, s.sold_at, s.undone_at, s.recorded_by, a.display_name, d.timezone, v.*, ${PHOTO},
            (SELECT count(*)::int FROM reply_drafts r WHERE r.sale_id = s.sale_id AND r.kind = 'SOLD_FOLLOW_UP') AS follow_ups,
            (SELECT count(*)::int FROM listings l WHERE l.vehicle_id = s.vehicle_id) AS listings
     FROM vehicle_sales s JOIN vehicles v ON v.vehicle_id = s.vehicle_id JOIN dealerships d ON d.dealership_id = s.dealership_id
     LEFT JOIN accounts a ON a.account_id = s.account_id
     WHERE s.sale_id = $1 AND s.tenant_id = $2 AND s.dealership_id = $3 AND s.account_id = $4`,
    [saleId, actor.tenantId, actor.dealershipId, actor.accountId],
  );
  if (!row) throw notFound('NO_SUCH_SALE');
  return {
    sale_id: row['sale_id'],
    car: car(row),
    sold_at: new Date(row['sold_at']),
    undone_at: row['undone_at'] ? new Date(row['undone_at']) : null,
    seller: row['display_name'] ? String(row['display_name']) : 'the office',
    follow_ups: Number(row['follow_ups'] ?? 0),
    listings: Number(row['listings'] ?? 0),
    timezone: String(row['timezone'] ?? 'America/Chicago'),
    can_undo: row['undone_at'] === null && (actor.via === 'staff' || row['recorded_by'] === actor.staff.userId),
  };
}

/** Undo from the Sold page: the salesperson's own sale (a device: only one it recorded), the same day. */
export async function soldUndo(cloud: Cloud, actor: SoldActor, saleId: string, now: Date = new Date()): Promise<void> {
  const sale = await soldSale(cloud, actor, saleId);
  if (!sale.can_undo && sale.undone_at === null) throw notFound('NO_SUCH_SALE');
  await undoVehicleSale(cloud, actor.staff, saleId, now);
  await audit(cloud.db, {
    tenantId: actor.tenantId,
    actorType: actor.via === 'device' ? 'sold_device' : 'staff',
    actorId: actor.via === 'device' ? actor.deviceId : actor.staff.userId,
    action: 'SOLD_PAGE_SALE_UNDONE',
    target: saleId,
    data: { sale_id: saleId, account_id: actor.accountId, device_id: actor.deviceId, via: actor.via, at: now.toISOString() },
  });
  await touchDevice(cloud, actor, now);
}

/** "Not you? Forget this device" on the Sold page: the device's own cookie stops working. */
export async function forgetThisSoldDevice(cloud: Cloud, actor: SoldActor, now: Date = new Date()): Promise<void> {
  if (actor.via !== 'device' || !actor.deviceId) return;
  await cloud.db.query('UPDATE rep_sold_devices SET revoked_at = $2, revoked_by = $3 WHERE device_id = $1 AND revoked_at IS NULL', [actor.deviceId, now.toISOString(), `sold-device:${actor.deviceId}`]);
  await audit(cloud.db, {
    tenantId: actor.tenantId,
    actorType: 'sold_device',
    actorId: actor.deviceId,
    action: 'SOLD_PAGE_DEVICE_FORGOTTEN',
    target: actor.deviceId,
    data: { account_id: actor.accountId, device_id: actor.deviceId, by: 'device', at: now.toISOString() },
  });
}

export interface RecentSale {
  sale_id: string;
  title: string;
  stock_number: string | null;
  sold_at: Date;
}

/** The salesperson's own sales of the last 30 days that still stand, newest first. */
export async function recentSales(cloud: Cloud, actor: SoldActor, now: Date = new Date()): Promise<RecentSale[]> {
  const rows = await cloud.db.query(
    `SELECT s.sale_id, s.sold_at, v.year, v.make, v.model, v.trim, v.stock_number FROM vehicle_sales s JOIN vehicles v ON v.vehicle_id = s.vehicle_id
     WHERE s.tenant_id = $1 AND s.dealership_id = $2 AND s.account_id = $3 AND s.undone_at IS NULL
       AND s.sold_at > $4::timestamptz - make_interval(days => ${SOLD_RECENT_DAYS})
     ORDER BY s.sold_at DESC, s.sale_id LIMIT 10`,
    [actor.tenantId, actor.dealershipId, actor.accountId, now.toISOString()],
  );
  return rows.map((r) => ({ sale_id: r['sale_id'], title: listingTitle(r), stock_number: r['stock_number'] ?? null, sold_at: new Date(r['sold_at']) }));
}

/** A current photo of a vehicle of the salesperson's dealership. */
export async function soldPhoto(cloud: Cloud, actor: SoldActor, photoId: string): Promise<{ contentType: string; bytes: Buffer }> {
  const row = await cloud.db.one(
    `SELECT p.content_type, p.bytes FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
     WHERE p.photo_id = $1 AND p.retired_at IS NULL AND v.tenant_id = $2 AND v.dealership_id = $3`,
    [photoId, actor.tenantId, actor.dealershipId],
  );
  if (!row) throw notFound('NO_SUCH_PHOTO');
  return { contentType: String(row['content_type']), bytes: Buffer.from(row['bytes']) };
}

async function accountForStaff(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<Row> {
  const account = await cloud.db.one('SELECT account_id, tenant_id, dealership_id, removed_at FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  return account;
}

export interface MadeSoldLink {
  link_id: string;
  account_id: string;
  /** The personal link, shown to staff once. Its secret is never stored, logged or audited. */
  url: string;
}

/** Makes (or re-makes) a salesperson's personal Sold page link. Admins only. The old link stops; its devices stay. */
export async function createRepSoldLink(cloud: Cloud, staff: StaffPrincipal, accountId: string, now: Date = new Date()): Promise<MadeSoldLink> {
  const settings = requireOn(cloud);
  const account = await accountForStaff(cloud, staff, accountId);
  if (account['removed_at'] !== null) throw notFound('NO_SUCH_ACCOUNT');
  if (!isAdmin(staff)) throw new HttpError(403, 'ADMIN_ONLY', 'only an admin can make a Sold page link');
  const secret = randomToken(32);
  const made = await retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      const replaced = await tx.query(
        "UPDATE rep_sold_links SET revoked_at = $2, revoked_by = $3, revoke_reason = 'REPLACED' WHERE account_id = $1 AND revoked_at IS NULL RETURNING link_id",
        [accountId, now.toISOString(), staff.userId],
      );
      const linkId = newId('rsl');
      await tx.query(
        `INSERT INTO rep_sold_links (link_id, tenant_id, dealership_id, account_id, token_hash, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [linkId, account['tenant_id'], account['dealership_id'], accountId, sha256Hex(secret), staff.userId, now.toISOString()],
      );
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'SOLD_PAGE_LINK_MADE',
        target: accountId,
        data: { account_id: accountId, link_id: linkId, replaced: replaced.map((r) => r['link_id']) },
      });
      return linkId;
    }),
  );
  return { link_id: made, account_id: accountId, url: `${settings.origin}${SOLD_PREFIX}#${secret}` };
}

/** Turns a salesperson's Sold page off: the link and every remembered device stop at once. Any staff user of the tenant. */
export async function turnOffRepSold(cloud: Cloud, staff: StaffPrincipal, accountId: string, now: Date = new Date()): Promise<{ links: number; devices: number }> {
  const account = await accountForStaff(cloud, staff, accountId);
  return cloud.db.tx(async (tx) => {
    const links = await tx.query(
      "UPDATE rep_sold_links SET revoked_at = $2, revoked_by = $3, revoke_reason = 'STAFF' WHERE account_id = $1 AND revoked_at IS NULL RETURNING link_id",
      [accountId, now.toISOString(), staff.userId],
    );
    const devices = await tx.query('UPDATE rep_sold_devices SET revoked_at = $2, revoked_by = $3 WHERE account_id = $1 AND revoked_at IS NULL RETURNING device_id', [
      accountId,
      now.toISOString(),
      staff.userId,
    ]);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'SOLD_PAGE_TURNED_OFF',
      target: accountId,
      data: { account_id: accountId, links: links.map((l) => l['link_id']), devices: devices.map((d) => d['device_id']) },
    });
    return { links: links.length, devices: devices.length };
  });
}

/** Forgets one remembered device of a salesperson (a lost or replaced phone); the others keep working. */
export async function forgetRepSoldDevice(cloud: Cloud, staff: StaffPrincipal, accountId: string, deviceId: string, now: Date = new Date()): Promise<void> {
  const account = await accountForStaff(cloud, staff, accountId);
  const row = await cloud.db.one(
    'UPDATE rep_sold_devices SET revoked_at = $3, revoked_by = $4 WHERE device_id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING device_id',
    [deviceId, accountId, now.toISOString(), staff.userId],
  );
  if (!row) throw notFound('NO_SUCH_DEVICE');
  await audit(cloud.db, {
    tenantId: account['tenant_id'],
    actorType: 'staff',
    actorId: staff.userId,
    action: 'SOLD_PAGE_DEVICE_FORGOTTEN',
    target: deviceId,
    data: { account_id: accountId, device_id: deviceId },
  });
}

/**
 * Trades a personal link secret for a new remembered device. Null for every link that does not work (unknown,
 * re-made, turned off, account off or removed, too many devices): the caller answers them all the same way.
 */
export async function claimRepSoldLink(cloud: Cloud, linkSecret: unknown, now: Date = new Date()): Promise<{ deviceId: string; deviceSecret: string } | null> {
  if (!soldPageFor(cloud) || typeof linkSecret !== 'string' || !SECRET_PATTERN.test(linkSecret)) return null;
  return cloud.db.tx(async (tx) => {
    const link = await tx.one(
      `SELECT k.link_id, k.tenant_id, k.dealership_id, k.account_id FROM rep_sold_links k JOIN accounts a ON a.account_id = k.account_id
       WHERE k.token_hash = $1 AND k.revoked_at IS NULL AND a.status <> 'DISABLED' AND a.removed_at IS NULL FOR UPDATE OF k`,
      [sha256Hex(linkSecret)],
    );
    if (!link) return null;
    const live = await tx.one('SELECT count(*)::int AS n FROM rep_sold_devices WHERE account_id = $1 AND revoked_at IS NULL', [link['account_id']]);
    if (Number(live?.['n'] ?? 0) >= SOLD_DEVICES_MAX) return null;
    const deviceSecret = randomToken(32);
    const deviceId = newId('rsd');
    await tx.query(
      `INSERT INTO rep_sold_devices (device_id, link_id, tenant_id, dealership_id, account_id, secret_hash, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [deviceId, link['link_id'], link['tenant_id'], link['dealership_id'], link['account_id'], sha256Hex(deviceSecret), now.toISOString()],
    );
    await audit(tx, {
      tenantId: link['tenant_id'],
      actorType: 'sold_link',
      actorId: link['link_id'],
      action: 'SOLD_PAGE_DEVICE_REMEMBERED',
      target: deviceId,
      data: { account_id: link['account_id'], link_id: link['link_id'], device_id: deviceId },
    });
    return { deviceId, deviceSecret };
  });
}

export interface SoldAccess {
  link_since: Date | null;
  devices: { device_id: string; created_at: Date; last_used_at: Date | null }[];
}

/** The Sold page state of every account the staff user may see, for the Accounts page. Never a secret. */
export async function soldAccessByAccount(cloud: Cloud, staff: StaffPrincipal): Promise<Map<string, SoldAccess>> {
  const scope = staff.role === 'platform_admin' ? null : staff.tenantId;
  const links = await cloud.db.query('SELECT account_id, created_at FROM rep_sold_links WHERE revoked_at IS NULL AND ($1::text IS NULL OR tenant_id = $1)', [scope]);
  const devices = await cloud.db.query(
    'SELECT account_id, device_id, created_at, last_used_at FROM rep_sold_devices WHERE revoked_at IS NULL AND ($1::text IS NULL OR tenant_id = $1) ORDER BY created_at, device_id',
    [scope],
  );
  const out = new Map<string, SoldAccess>();
  const entry = (accountId: string) => {
    let e = out.get(accountId);
    if (!e) out.set(accountId, (e = { link_since: null, devices: [] }));
    return e;
  };
  for (const l of links) entry(l['account_id']).link_since = new Date(l['created_at']);
  for (const d of devices) {
    entry(d['account_id']).devices.push({ device_id: d['device_id'], created_at: new Date(d['created_at']), last_used_at: d['last_used_at'] ? new Date(d['last_used_at']) : null });
  }
  return out;
}
