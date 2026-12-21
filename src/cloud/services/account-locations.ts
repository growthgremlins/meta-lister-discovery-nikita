import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { audit, notFound, parseOr400 } from './util.js';

/*
 * Cities per account (task cty-1-account-cities, owner decision D46). Admins keep an ordered list of allowed cities for
 * each salesperson account; each new CREATE_LISTING of that account takes the next active city in rotation into the
 * optional ListingPackage field `location` (jobs.ts prepareListingCreate). The rules, in plain words:
 *  - A city label is 2 to 80 characters of letters, spaces and . , ' - (trimmed); at most 20 per account, no two the
 *    same (ignoring case); the order is kept; an inactive city stays on the list and is skipped.
 *  - Admins (tenant or platform) change the list, audited; operators may read it. Another tenant's account is a 404.
 *  - The rotation pointer (account_city_rotation.last_position) is locked FOR UPDATE by every create and moved only
 *    when the create made a job, in that same transaction: two racing creates take two different cities, and a refused
 *    or deduplicated create, or a preview, takes nothing. A change of the list moves the pointer to where the city the
 *    last listing took now stands (remapPointer), so reordering never repeats or skips a city.
 *  - A pilot request keeps the city of the exact payload an admin approved (an unused, unexpired approval) while that
 *    city is still active, even when another new listing took it between the preview and the request; it then moves
 *    nothing. The pil-3 sha check is unchanged: the request still carries only an approved payload.
 *  - An account without an active city gets no location key, so its payload and hash are exactly as before.
 * The city is a label typed into the listing form by the worker (cty-2); this module never talks to any platform.
 */

export const MAX_CITIES_PER_ACCOUNT = 20;
export const CITY_LABEL_MIN = 2;
export const CITY_LABEL_MAX = 80;
/** Letters (any script), spaces and . , ' - only. */
export const CITY_LABEL = /^[\p{L} .,'-]+$/u;

export interface AccountCity {
  position: number;
  label: string;
  active: boolean;
}

export interface AccountCitiesView {
  account_id: string;
  cities: AccountCity[];
  /** The city the account's next new listing takes; null when it has no active city. */
  next_city: string | null;
}

const CityLabel = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => s.length >= CITY_LABEL_MIN && s.length <= CITY_LABEL_MAX, { message: `a city is ${CITY_LABEL_MIN} to ${CITY_LABEL_MAX} characters` })
  .refine((s) => CITY_LABEL.test(s), { message: "a city has only letters, spaces and . , ' -" });

const CitiesInput = z
  .object({
    cities: z.array(z.object({ label: CityLabel, active: z.boolean().optional() }).strict()).max(MAX_CITIES_PER_ACCOUNT, `at most ${MAX_CITIES_PER_ACCOUNT} cities per account`),
  })
  .strict()
  .superRefine((input, ctx) => {
    const seen = new Set<string>();
    input.cities.forEach((c, i) => {
      const key = c.label.toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cities', i, 'label'], message: 'the same city is on the list twice' });
      seen.add(key);
    });
  });

const toCity = (r: Row): AccountCity => ({ position: Number(r['position']), label: String(r['label']), active: r['active'] === true });

/** The account, visible to this staff member, or 404. */
async function accountFor(db: Db, staff: StaffPrincipal, accountId: string, lock: boolean): Promise<Row> {
  const account = await db.one(`SELECT account_id, tenant_id, dealership_id FROM accounts WHERE account_id = $1${lock ? ' FOR KEY SHARE' : ''}`, [accountId]);
  if (!account || (staff.role !== 'platform_admin' && staff.tenantId !== account['tenant_id'])) throw notFound('NO_SUCH_ACCOUNT');
  return account;
}

async function citiesOf(db: Db, accountId: string): Promise<AccountCity[]> {
  return (await db.query('SELECT position, label, active FROM account_cities WHERE account_id = $1 ORDER BY position', [accountId])).map(toCity);
}

/** The next active city after `lastPosition`, wrapping round; null when none is active. */
function nextAfter(cities: AccountCity[], lastPosition: number): AccountCity | null {
  const active = cities.filter((c) => c.active);
  return active.find((c) => c.position > lastPosition) ?? active[0] ?? null;
}

async function viewOf(db: Db, accountId: string): Promise<AccountCitiesView> {
  const cities = await citiesOf(db, accountId);
  const rotation = await db.one('SELECT last_position FROM account_city_rotation WHERE account_id = $1', [accountId]);
  return { account_id: accountId, cities, next_city: nextAfter(cities, rotation ? Number(rotation['last_position']) : -1)?.label ?? null };
}

/** The account's cities and the next one in rotation. Any staff member of the tenant may read them. */
export async function getAccountCities(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<AccountCitiesView> {
  const account = await accountFor(cloud.db, staff, accountId, false);
  return viewOf(cloud.db, String(account['account_id']));
}

/**
 * Where the pointer goes when the list changes from `before` to `after`: the new position of the city the last listing
 * took (labels compared ignoring case); if that city was removed, just before the new position of the first city that
 * followed it in the old order (wrapping) and is active in the new list, so that city comes next; -1 (from the top)
 * when none is left or nothing was taken yet.
 */
export function remapPointer(before: AccountCity[], lastPosition: number, after: { label: string; active: boolean }[]): number {
  const from = before.findIndex((c) => c.position === lastPosition);
  if (from < 0) return -1;
  const at = (label: string) => after.findIndex((c) => c.label.toLowerCase() === label.toLowerCase());
  const same = at(before[from]!.label);
  if (same >= 0) return same;
  for (let k = 1; k < before.length; k++) {
    const next = at(before[(from + k) % before.length]!.label);
    if (next >= 0 && after[next]!.active) return next - 1;
  }
  return -1;
}

/**
 * Replaces the account's list (admins only, audited). The rotation goes on from the city the last listing took, at its
 * place in the new list (remapPointer), so reordering or replacing the list never repeats or skips a city.
 */
export async function setAccountCities(cloud: Cloud, staff: StaffPrincipal, accountId: string, raw: unknown): Promise<AccountCitiesView> {
  return cloud.db.tx(async (tx) => {
    const account = await accountFor(tx, staff, accountId, true);
    if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
    const input = parseOr400(CitiesInput, raw);
    // The rotation row exists from the first change on and is the account's lock for its list: a create holding it
    // finishes with the list it read; the change waits for it.
    await tx.query(
      `INSERT INTO account_city_rotation (account_id, tenant_id, dealership_id) VALUES ($1, $2, $3) ON CONFLICT (account_id) DO NOTHING`,
      [accountId, account['tenant_id'], account['dealership_id']],
    );
    const rotation = (await tx.one('SELECT last_position FROM account_city_rotation WHERE account_id = $1 FOR UPDATE', [accountId]))!;
    const before = await citiesOf(tx, accountId);
    await tx.query('DELETE FROM account_cities WHERE account_id = $1', [accountId]);
    for (const [position, city] of input.cities.entries()) {
      await tx.query(
        'INSERT INTO account_cities (tenant_id, dealership_id, account_id, position, label, active) VALUES ($1, $2, $3, $4, $5, $6)',
        [account['tenant_id'], account['dealership_id'], accountId, position, city.label, city.active ?? true],
      );
    }
    const after = input.cities.map((c) => ({ label: c.label, active: c.active ?? true }));
    await advanceCityRotation(tx, accountId, remapPointer(before, Number(rotation['last_position']), after));
    const view = await viewOf(tx, accountId);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ACCOUNT_CITIES_SET',
      target: accountId,
      data: { from: before.map(({ label, active }) => ({ label, active })), to: view.cities.map(({ label, active }) => ({ label, active })) },
    });
    return view;
  });
}

/** The city a new CREATE_LISTING takes, and the position to move the pointer to once the job exists (null: reused). */
export interface CreateLocation {
  location: string;
  takePosition: number | null;
}

/**
 * The location of a CREATE_LISTING of `account`, inside the create's transaction. Locks the rotation pointer (when the
 * account has one) so a concurrent create waits and then reads the moved pointer. `previous` is the location of the
 * listing's existing create operation, if any: a repeated or reopened create keeps it while it is still an active
 * city, so one listing keeps one city. `approved` (pilot accounts only) says whether the payload with a given city is
 * one an admin approved and has not used yet: when the next city's is not but another active city's is, that city is
 * kept and nothing is taken (another listing moved the pointer after the preview). Otherwise the next active city in
 * rotation. Null: no location key at all.
 */
export async function createLocationFor(
  tx: Db,
  account: Row,
  previous: string | null,
  approved?: (location: string) => boolean,
): Promise<CreateLocation | null> {
  const rotation = await tx.one('SELECT last_position FROM account_city_rotation WHERE account_id = $1 FOR UPDATE', [account['account_id']]);
  if (!rotation) return null;
  const cities = await citiesOf(tx, String(account['account_id']));
  if (previous !== null && cities.some((c) => c.active && c.label === previous)) return { location: previous, takePosition: null };
  const next = nextAfter(cities, Number(rotation['last_position']));
  if (!next) return null;
  if (approved && !approved(next.label)) {
    const kept = cities.find((c) => c.active && approved(c.label));
    if (kept) return { location: kept.label, takePosition: null };
  }
  return { location: next.label, takePosition: next.position };
}

/** Moves the account's pointer to the city its new listing took; called in the transaction that created the job. */
export async function advanceCityRotation(tx: Db, accountId: string, position: number): Promise<void> {
  await tx.query('UPDATE account_city_rotation SET last_position = $2, updated_at = now() WHERE account_id = $1', [accountId, position]);
}
