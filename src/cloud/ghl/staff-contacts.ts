// Dreidas staff contacts (issue #363): the GHL contact a salesperson's text goes to. Kept apart from lead contacts in its
// own table (ghl_staff_contacts, migration 0049), recorded only by the SALESPERSON_NOTIFY handler (after-booking.ts), and
// read by the gateway, which lets E-26 (send a message) reach only a contact recorded here that is no lead's contact.
// The phone is never stored: only its sha256, to notice a changed number.
import { sha256Hex } from '../../shared/crypto.js';
import { newId } from '../../shared/ids.js';
import type { Db } from '../db/db.js';
import { GhlRefusedError, SMS_TYPE, type EndpointId, type RequestInput } from './endpoints.js';
import type { LinkRow } from './links.js';

/** The id verify.ts reads with E-27 to see whether the token may read messages; no message has it. */
export const SCOPE_PROBE_MESSAGE_ID = 'mlScopeProbe0000';

/** The tag a staff contact is created with. A contact tagged as a marketplace lead is never texted. */
export const STAFF_TAG = 'Dreidas Staff';
export const LEAD_TAG = 'Dreidas Marketplace';

export interface StaffContactRow {
  staff_contact_id: string;
  tenant_id: string;
  dealership_id: string;
  link_id: string;
  ghl_location_id: string;
  route_link_id: string;
  account_id: string;
  ghl_contact_id: string;
  phone_sha256: string;
  match_basis: 'CREATED' | 'DUPLICATE_PHONE';
}

/** The staff contact of one salesperson (the booking link and account) on the sending link. */
export async function staffContactFor(db: Db, sendLinkId: string, routeLinkId: string, accountId: string): Promise<StaffContactRow | null> {
  return (await db.one<StaffContactRow>('SELECT * FROM ghl_staff_contacts WHERE link_id = $1 AND route_link_id = $2 AND account_id = $3', [sendLinkId, routeLinkId, accountId])) ?? null;
}

/** Records (or moves, after a phone change) the salesperson's staff contact on the sending link. */
export async function recordStaffContact(
  db: Db,
  sendLink: LinkRow,
  routeLinkId: string,
  accountId: string,
  contactId: string,
  phoneE164: string,
  basis: StaffContactRow['match_basis'],
): Promise<void> {
  await db.query(
    `INSERT INTO ghl_staff_contacts (staff_contact_id, tenant_id, dealership_id, link_id, ghl_location_id, route_link_id, account_id,
                                     ghl_contact_id, phone_sha256, match_basis)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (link_id, route_link_id, account_id)
     DO UPDATE SET ghl_contact_id = EXCLUDED.ghl_contact_id, phone_sha256 = EXCLUDED.phone_sha256, match_basis = EXCLUDED.match_basis, updated_at = now()`,
    [newId('gsc'), sendLink.tenant_id, sendLink.dealership_id, sendLink.link_id, sendLink.ghl_location_id, routeLinkId, accountId, contactId, sha256Hex(phoneE164), basis],
  );
}

/** Whether this GHL contact on this link belongs to any lead (ours, or matched by a lead sync). */
export async function isLeadContact(db: Db, linkId: string, contactId: string): Promise<boolean> {
  const row = await db.one(
    `SELECT 1 AS x FROM ghl_contacts WHERE link_id = $1 AND ghl_contact_id = $2 AND subject_kind = 'LEAD'
     UNION ALL SELECT 1 FROM ghl_lead_sync WHERE link_id = $1 AND ghl_contact_id = $2 LIMIT 1`,
    [linkId, contactId],
  );
  return Boolean(row);
}

/**
 * The gateway's checks before a staff write or a message read (no GHL I/O happens before them):
 * - E-26 sends only type SMS, only to a contact recorded in ghl_staff_contacts on this link, never to a lead's contact;
 * - E-09 with the staff subject creates only a contact tagged exactly Dreidas Staff;
 * - E-27 reads only a message our own SALESPERSON_NOTIFY operation on this link sent (or verify.ts's scope probe id,
 *   which no message has).
 */
export async function assertStaffCallAllowed(db: Db, link: LinkRow, endpoint: EndpointId, input: RequestInput, staffWrite: boolean): Promise<void> {
  if (endpoint === 'E-26') {
    const body = input.body ?? {};
    if (body['type'] !== SMS_TYPE) throw new GhlRefusedError('NOT_SMS', 'E-26 sends only type SMS');
    const contactId = typeof body['contactId'] === 'string' ? body['contactId'] : '';
    if (!contactId) throw new GhlRefusedError('NOT_STAFF_CONTACT', 'E-26 needs a staff contact');
    if (await isLeadContact(db, link.link_id, contactId)) throw new GhlRefusedError('LEAD_CONTACT', 'a lead contact is never sent a message');
    const staff = await db.one('SELECT 1 AS x FROM ghl_staff_contacts WHERE link_id = $1 AND ghl_contact_id = $2', [link.link_id, contactId]);
    if (!staff) throw new GhlRefusedError('NOT_STAFF_CONTACT', 'E-26 sends only to a recorded Dreidas staff contact');
    return;
  }
  if (endpoint === 'E-27') {
    const messageId = input.path?.['messageId'] ?? '';
    if (messageId === SCOPE_PROBE_MESSAGE_ID) return;
    const ours = await db.one(`SELECT 1 AS x FROM ghl_operations WHERE link_id = $1 AND kind = 'SALESPERSON_NOTIFY' AND external_id = $2`, [link.link_id, messageId]);
    if (!ours) throw new GhlRefusedError('NOT_OUR_MESSAGE', 'E-27 reads only a message our own salesperson text sent');
    return;
  }
  if (endpoint === 'E-09' && staffWrite) {
    const tags = input.body?.['tags'];
    if (!Array.isArray(tags) || tags.length !== 1 || tags[0] !== STAFF_TAG) throw new GhlRefusedError('WRITE_NOT_ALLOWED', `a staff contact is created tagged ${STAFF_TAG} only`);
  }
}
