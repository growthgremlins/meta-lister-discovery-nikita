import { HttpError } from '../../shared/http.js';
import type { Db } from '../db/db.js';
import { audit, iso, notFound } from './util.js';

/*
 * The website origins (https://host[:port]) a dealership's box may open for that dealership's vehicle pages. They
 * replace the one origin that was built into the worker: the box learns its dealership's list from each heartbeat
 * answer (services/devices.ts). Tenant admins edit the list; the callers of add and remove check the role, as they do
 * for every other dashboard action. Every row belongs to one dealership of one tenant, and the database refuses a row
 * whose dealership is not that tenant's.
 */

export interface DealershipOrigin {
  origin: string;
  note: string | null;
  added_at: string;
}

const MAX_ORIGIN_LENGTH = 300;
const MAX_NOTE_LENGTH = 300;

/**
 * The origin as stored, `https://host[:port]`, or null for anything else: another scheme, a user name or password, a
 * path, a query, a fragment, or text that is not an address at all. An address is never "fixed up" into an origin: a
 * pasted page address is refused, so staff see what exactly they are allowing.
 */
export function normalizeDealershipOrigin(input: string): string | null {
  const text = typeof input === 'string' ? input.trim() : '';
  if (text === '' || text.length > MAX_ORIGIN_LENGTH || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '' || text.includes('?') || text.includes('#')) return null;
  if (url.hostname === '' || url.hostname.endsWith('.')) return null;
  const origin = url.origin; // lower-case host, default port dropped
  return origin.startsWith('https://') && origin.length <= MAX_ORIGIN_LENGTH ? origin : null;
}

export async function listDealershipOrigins(db: Db, tenantId: string, dealershipId: string): Promise<DealershipOrigin[]> {
  const rows = await db.query('SELECT origin, note, added_at FROM dealership_origins WHERE tenant_id = $1 AND dealership_id = $2 ORDER BY added_at, origin', [tenantId, dealershipId]);
  return rows.map((row) => ({ origin: row['origin'] as string, note: (row['note'] as string | null) ?? null, added_at: iso(row['added_at']) }));
}

/**
 * Adds an origin to a dealership's list. 400 INVALID_ORIGIN for anything that is not `https://host[:port]`, 404 when
 * the tenant has no such dealership. Adding an origin that is already listed changes nothing and returns the stored row.
 */
export async function addDealershipOrigin(
  db: Db,
  actor: { tenantId: string; userId: string },
  dealershipId: string,
  origin: string,
  note?: string | null,
): Promise<DealershipOrigin> {
  const normalized = normalizeDealershipOrigin(origin);
  if (normalized === null) {
    throw new HttpError(400, 'INVALID_ORIGIN', 'a website origin is https://host or https://host:port, with nothing after it (no path, no question mark)');
  }
  const cleanNote = typeof note === 'string' && note.trim() !== '' ? note.trim() : null;
  if (cleanNote !== null && cleanNote.length > MAX_NOTE_LENGTH) throw new HttpError(400, 'INVALID_INPUT', `note: at most ${MAX_NOTE_LENGTH} characters`);
  return db.tx(async (tx) => {
    const dealership = await tx.one('SELECT dealership_id FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [dealershipId, actor.tenantId]);
    if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
    const added = await tx.one(
      `INSERT INTO dealership_origins (dealership_id, tenant_id, origin, note, added_by_user_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dealership_id, origin) DO NOTHING RETURNING origin, note, added_at`,
      [dealershipId, actor.tenantId, normalized, cleanNote, actor.userId],
    );
    if (added) {
      await audit(tx, { tenantId: actor.tenantId, actorType: 'staff', actorId: actor.userId, action: 'DEALERSHIP_ORIGIN_ADDED', target: dealershipId, data: { origin: normalized, note: cleanNote } });
    }
    const row = added ?? (await tx.one('SELECT origin, note, added_at FROM dealership_origins WHERE dealership_id = $1 AND origin = $2', [dealershipId, normalized]))!;
    return { origin: row['origin'] as string, note: (row['note'] as string | null) ?? null, added_at: iso(row['added_at']) };
  });
}

/**
 * Removes an origin from a dealership's list; true when a row went. The origin is matched as stored, and also in its
 * normal form, so the text staff typed when adding it works here too. The box stops opening it after its next heartbeat.
 */
export async function removeDealershipOrigin(db: Db, tenantId: string, dealershipId: string, origin: string, actor?: { userId: string }): Promise<boolean> {
  const wanted = normalizeDealershipOrigin(origin) ?? origin;
  return db.tx(async (tx) => {
    const gone = await tx.query('DELETE FROM dealership_origins WHERE tenant_id = $1 AND dealership_id = $2 AND origin = $3 RETURNING origin', [tenantId, dealershipId, wanted]);
    if (gone.length === 0) return false;
    // The removal is on record whoever calls; pass `actor` so the entry names the staff member.
    await audit(tx, { tenantId, actorType: 'staff', actorId: actor?.userId ?? null, action: 'DEALERSHIP_ORIGIN_REMOVED', target: dealershipId, data: { origin: wanted } });
    return true;
  });
}
