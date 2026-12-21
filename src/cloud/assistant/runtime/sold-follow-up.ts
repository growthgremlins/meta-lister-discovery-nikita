// The sold follow-up (task sold-1-mark-sold-cloud, owner decisions D56/D57, docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md §2.3-2.4).
// When staff mark a vehicle sold, every other buyer who asked about it gets one draft: the vehicle sold, an apology,
// and one or two similar vehicles that are IN_STOCK right now (year, make, model, trim and price), or, with nothing
// similar, only that it sold and an offer to help. The text is a fixed template (no model call, so no buyer text leaves
// the cloud for it) in the assistant's voice: the buyer's first name, the dealership's sender role and name from its
// assistant fields. It is checked like a model draft (checkSoldFollowUp): every price is an offered vehicle's price,
// every number is on file, no credit or booking claim, no stock claim without stock, never the buyer of record's name.
import type { Db, Row } from '../../db/db.js';
import { loadDealershipFields, orderedFields } from '../dealership-fields.js';
import { checkSoldFollowUp, firstFailure, namesPerson, type CheckResult } from './checks.js';

/** How far from the sold vehicle's price a same-make vehicle may be to count as similar. */
export const SIMILAR_PRICE_SHARE = 0.15;
/** At most this many vehicles are offered. */
export const MAX_SIMILAR = 2;

const titleOf = (v: Row) => [v['year'], v['make'], v['model'], v['trim']].filter((p) => p !== '' && p !== null && p !== undefined).join(' ');

function dollars(cents: number): string {
  return `$${String(Math.round(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/**
 * Up to two IN_STOCK vehicles of the dealership like the sold one, by one deterministic query: the same make and model
 * first, else the same make within 15% of its price; nearest price first, then the newest year, then the id. Never the
 * sold vehicle itself, never one IN_TRANSIT or SOLD, never one without a price. (No body type is stored on a vehicle, so
 * the "same body type" alternative of the spec is not available; see the task's follow-ups.)
 */
export async function similarInStock(db: Db, sold: Row): Promise<Row[]> {
  const price = Number(sold['price_cents']) > 0 ? Number(sold['price_cents']) : 0;
  return db.query(
    `SELECT vehicle_id, year, make, model, trim, price_cents,
            CASE WHEN lower(make) = lower($4) AND lower(model) = lower($5) THEN 0 ELSE 1 END AS similarity
     FROM vehicles
     WHERE tenant_id = $1 AND dealership_id = $2 AND vehicle_id <> $3 AND status = 'IN_STOCK' AND price_cents > 0
       AND lower(make) = lower($4)
       AND (lower(model) = lower($5) OR ($6::bigint > 0 AND abs(price_cents - $6::bigint) <= $6::bigint * $7::numeric))
     ORDER BY similarity, abs(price_cents - $6::bigint), year DESC, vehicle_id
     LIMIT $8`,
    [sold['tenant_id'], sold['dealership_id'], sold['vehicle_id'], sold['make'], sold['model'], price, SIMILAR_PRICE_SHARE, MAX_SIMILAR],
  );
}

export interface SoldFollowUpDraft {
  text: string;
  /** The vehicles the text offers (ids), in order. */
  offeredVehicleIds: string[];
  /** The first failed check, or null when the text passed every check. */
  failure: CheckResult | null;
}

/** The greeting name: the buyer's first name from the Facebook handle, unless it would name the buyer of record. */
function greetingName(handle: unknown, buyerName: string): string {
  const first = String(handle ?? '').trim().split(/\s+/)[0] ?? '';
  if (!first || namesPerson(first, buyerName) || /\d|[{}]/.test(first)) return 'there';
  return first;
}

/** The follow-up text for one other buyer (lead) of a sold vehicle, from the stock as it is now. */
export async function buildSoldFollowUp(db: Db, input: { sold: Row; lead: Row; buyerName: string }): Promise<SoldFollowUpDraft> {
  const { sold, lead, buyerName } = input;
  const offered = await similarInStock(db, sold);
  const fields = await loadDealershipFields(db, { tenantId: sold['tenant_id'], dealershipId: sold['dealership_id'] });
  const soldTitle = titleOf(sold);
  const lines = [`Hi ${greetingName(lead['buyer_handle'], buyerName)}, thanks for your interest in the ${soldTitle}. I'm sorry, it has just been sold.`];
  if (offered.length > 0) {
    const named = offered.map((v) => `a ${titleOf(v)} at ${dollars(Number(v['price_cents']))}`);
    lines.push(`We do have ${named.join(' and ')}. Would you like details on ${offered.length === 1 ? 'it' : 'either one'}?`);
  } else {
    lines.push('If you tell us what you are looking for, we are happy to help you find something.');
  }
  const role = fields['sender_role'];
  const dealership = fields['dealership_name'];
  let text = lines.join(' ');
  if (role) text += `\n\n${dealership ? `${role}, ${dealership}` : role}`;
  const results = checkSoldFollowUp(text, {
    soldTitle,
    offered: offered.map((v) => ({ title: titleOf(v), priceCents: Number(v['price_cents']) })),
    fieldValues: orderedFields(fields).map(([, value]) => value),
    buyerName,
  });
  return { text, offeredVehicleIds: offered.map((v) => v['vehicle_id'] as string), failure: firstFailure(results) };
}
