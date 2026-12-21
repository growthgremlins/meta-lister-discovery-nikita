import { sql as init } from '../migrations/0001_init.js';
import { sql as enrollment } from '../migrations/0002_enrollment.js';
import { sql as inventory } from '../migrations/0010_inventory.js';
import { sql as inventorySync } from '../migrations/0011_inventory_sync.js';
import { sql as listingPlans } from '../migrations/0012_listing_plans.js';
import { sql as pairingCodeId } from '../migrations/0013_pairing_code_id.js';
import { sql as listingApproval } from '../migrations/0014_listing_approval.js';
import { sql as workControls } from '../migrations/0015_work_controls.js';
import { sql as alertState } from '../migrations/0016_alert_state.js';
import { sql as signInLinks } from '../migrations/0017_sign_in_links.js';
import { sql as ghl } from '../migrations/0020_ghl.js';
import { sql as pilotApprovals } from '../migrations/0021_pilot_approvals.js';
import { sql as vehicleSource } from '../migrations/0022_vehicle_source.js';
import { sql as pilotPolicy } from '../migrations/0023_pilot_policy.js';
import { sql as assistantConfig } from '../migrations/0024_assistant_config.js';
import { sql as vehicleBackground } from '../migrations/0025_vehicle_background.js';
import { sql as staffSecurity } from '../migrations/0026_staff_security.js';
import { sql as staffTwoFactor } from '../migrations/0027_staff_two_factor.js';
import { sql as accountCities } from '../migrations/0028_account_cities.js';
import { sql as accountControlHolds } from '../migrations/0029_account_control_holds.js';
import { sql as facebookPosting } from '../migrations/0030_facebook_posting.js';
import { sql as pilotWarmupSheet } from '../migrations/0031_pilot_warmup_sheet.js';
import { sql as facebookGroups } from '../migrations/0032_facebook_groups.js';
import { sql as deviceStats } from '../migrations/0033_device_stats.js';
import { sql as signInInvites } from '../migrations/0034_sign_in_invites.js';
import { sql as dealershipAssistantFields } from '../migrations/0035_dealership_assistant_fields.js';
import { sql as replyReview } from '../migrations/0036_reply_review.js';
import { sql as leadListedFacts } from '../migrations/0037_lead_listed_facts.js';
import { sql as inventoryBoxCollection } from '../migrations/0038_inventory_box_collection.js';
import { sql as vehicleMileageNullable } from '../migrations/0039_vehicle_mileage_nullable.js';
import { sql as dealershipHidden } from '../migrations/0040_dealership_hidden.js';
import { sql as accountRemoved } from '../migrations/0041_account_removed.js';
import { sql as vehicleInTransit } from '../migrations/0042_vehicle_in_transit.js';
import { sql as vehicleSales } from '../migrations/0043_vehicle_sales.js';
import { sql as repSoldAccess } from '../migrations/0044_rep_sold_access.js';
import { sql as listingDescriptionSha } from '../migrations/0045_listing_description_sha.js';
import { sql as vehicleOmitPhotos } from '../migrations/0046_vehicle_omit_photos.js';
import { sql as leadBookingHold } from '../migrations/0047_lead_booking_hold.js';
import { sql as ghlSalespersonRoutes } from '../migrations/0048_ghl_salesperson_routes.js';
import { sql as ghlAfterBooking } from '../migrations/0049_ghl_after_booking.js';
import { sql as unknownWatchCards } from '../migrations/0050_unknown_watch_cards.js';
import { sql as listingPolicyVehicles } from '../migrations/0051_listing_policy_vehicles.js';
import { sql as storeReadyConfirmations } from '../migrations/0052_store_ready_confirmations.js';
import { sql as reviewBooking } from '../migrations/0055_review_booking.js';
import { sql as aiModelSpend } from '../migrations/0056_ai_model_spend.js';
import type { Db } from './db.js';

export const MIGRATIONS: { id: string; sql: string }[] = [
  { id: '0001_init', sql: init },
  { id: '0002_enrollment', sql: enrollment },
  // 0003 belongs to the unmerged lead-studio branch and 0004 is reserved by the master spec. An applied id is never renumbered.
  { id: '0010_inventory', sql: inventory },
  { id: '0011_inventory_sync', sql: inventorySync },
  // The listing planner was briefed as 0011, which inventory sync already holds.
  { id: '0012_listing_plans', sql: listingPlans },
  // Pairing codes were briefed as 0012, which the listing planner already holds.
  { id: '0013_pairing_code_id', sql: pairingCodeId },
  { id: '0014_listing_approval', sql: listingApproval },
  { id: '0015_work_controls', sql: workControls },
  { id: '0016_alert_state', sql: alertState },
  { id: '0017_sign_in_links', sql: signInLinks },
  // 0020-0029 is the GoHighLevel (GHL) integration's range.
  { id: '0020_ghl', sql: ghl },
  // The Facebook pilot gate (pil-3) was briefed as 0021, inside the GHL range.
  { id: '0021_pilot_approvals', sql: pilotApprovals },
  { id: '0022_vehicle_source', sql: vehicleSource },
  // The multi-account Facebook pilot and its unattended policy (pil-4a, D40).
  { id: '0023_pilot_policy', sql: pilotPolicy },
  // The versioned assistant configuration (ai-4, D38).
  { id: '0024_assistant_config', sql: assistantConfig },
  { id: '0025_vehicle_background', sql: vehicleBackground },
  // Staff sign-in limits and the Staff page (dsh-1a, D45).
  { id: '0026_staff_security', sql: staffSecurity },
  { id: '0027_staff_two_factor', sql: staffTwoFactor },
  // Cities per account and their rotation (cty-1, D46).
  { id: '0028_account_cities', sql: accountCities },
  // Take control holds on the full live view (liv-3, D44).
  { id: '0029_account_control_holds', sql: accountControlHolds },
  // The Facebook posting switch per account (pil-db-facebook-posting-switch, D47).
  { id: '0030_facebook_posting', sql: facebookPosting },
  // Several posting windows, an hourly cap on creates and a gap per ramp day (pil-warmup-sheet-policy, D48).
  { id: '0031_pilot_warmup_sheet', sql: pilotWarmupSheet },
  // Phase 1 saves and group joins: the dealership group list and the join state per account (pil-phase1, D49).
  { id: '0032_facebook_groups', sql: facebookGroups },
  // Memory and load samples per box, from its heartbeats (dev-box-capacity-history).
  { id: '0033_device_stats', sql: deviceStats },
  // Standing remote sign-in invites: one per account, days long, Start opens a fresh sign-in (sgn-4).
  { id: '0034_sign_in_invites', sql: signInInvites },
  { id: '0035_dealership_assistant_fields', sql: dealershipAssistantFields },
  // The reply mode per account and the drafts a person reviews on the Replies page (dsh-reply-review, D53).
  { id: '0036_reply_review', sql: replyReview },
  { id: '0037_lead_listed_facts', sql: leadListedFacts },
  { id: '0038_inventory_box_collection', sql: inventoryBoxCollection },
  { id: '0039_vehicle_mileage_nullable', sql: vehicleMileageNullable },
  { id: '0040_dealership_hidden', sql: dealershipHidden },
  { id: '0041_account_removed', sql: accountRemoved },
  { id: '0042_vehicle_in_transit', sql: vehicleInTransit },
  { id: '0043_vehicle_sales', sql: vehicleSales },
  // The salesperson's Sold page links and remembered devices (sold-2-rep-sold-page, D56/D57).
  { id: '0044_rep_sold_access', sql: repSoldAccess },
  // The sha256 of the description an unattended create typed (fix-unattended-store-description-sha, D47).
  { id: '0045_listing_description_sha', sql: listingDescriptionSha },
  { id: '0046_vehicle_omit_photos', sql: vehicleOmitPhotos },
  { id: '0047_lead_booking_hold', sql: leadBookingHold },
  { id: '0048_ghl_salesperson_routes', sql: ghlSalespersonRoutes },
  // 0049 (issue #363) comes after #362's 0048_ghl_salesperson_routes, which it reads but does not create.
  { id: '0049_ghl_after_booking', sql: ghlAfterBooking },
  // The unknown watch's admin cards: one per UNKNOWN job the automatic check could not settle (#369, D88).
  { id: '0050_unknown_watch_cards', sql: unknownWatchCards },
  { id: '0051_listing_policy_vehicles', sql: listingPolicyVehicles },
  { id: '0052_store_ready_confirmations', sql: storeReadyConfirmations },
  { id: '0055_review_booking', sql: reviewBooking },
  { id: '0056_ai_model_spend', sql: aiModelSpend },
];

/** Applies pending migrations in order, each in its own transaction. Safe to run on every start. */
export async function runMigrations(db: Db): Promise<string[]> {
  await db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    const done = await db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(7314001)');
      if (await tx.one('SELECT id FROM schema_migrations WHERE id = $1', [migration.id])) return false;
      await tx.exec(migration.sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      return true;
    });
    if (done) applied.push(migration.id);
  }
  return applied;
}
