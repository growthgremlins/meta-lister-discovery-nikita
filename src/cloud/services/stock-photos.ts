import type { Db } from '../db/db.js';

/**
 * A vehicle_photos row (alias `p`) that is a stock picture, not a photo of the car (#374). On dealer.com a
 * dealership's own photos are at pictures.dealer.com/<letter>/<account>/; everything else there is shared
 * (pictures.dealer.com/generic-toyota-OEM_VIN_STOCK_PHOTOS/, images.dealer.com/autodata/).
 * Store 1.3.0 takes only the first kind (photos-*.js), so a car with nothing else reaches it without a photo and the
 * create stops. A photo from another site, or one staff added (no source_url), is not judged.
 */
export const STOCK_PHOTO_SQL =
  "(p.source_url ~ '^https://(pictures|pictures[.]web|images)[.]dealer[.]com/' AND p.source_url !~ '^https://pictures[.](web[.])?dealer[.]com/[a-z]/[a-z0-9]+/')";

/** A picture on this many cars of a dealership is not a photo of any of them: it is the dealership's ad. */
const SHARED_PHOTO_VEHICLES = 5;

/**
 * A vehicle_photos row (alias `p`) whose file is on SHARED_PHOTO_VEHICLES cars or more of the dealership in parameter
 * `dealership` ('$1'). Use it in a select list or a FILTER: the list of shared files does not depend on the row, so there
 * Postgres reads it once for the whole query.
 */
export const sharedPhotoSql = (dealership: string): string =>
  `(p.sha256 IN (SELECT o.sha256 FROM vehicle_photos o JOIN vehicles ov ON ov.vehicle_id = o.vehicle_id
                 WHERE o.retired_at IS NULL AND ov.dealership_id = ${dealership}
                 GROUP BY o.sha256 HAVING count(DISTINCT o.vehicle_id) >= ${SHARED_PHOTO_VEHICLES}))`;

export interface PhotoCounts {
  active: number;
  /** The maker's stock pictures. */
  stock: number;
  /** The dealership's ad, when its policy leaves such pictures out (leave_out_shared_photos); otherwise 0. */
  shared: number;
}
export const NO_PHOTOS: PhotoCounts = { active: 0, stock: 0, shared: 0 };

/** The active photos of a dealership's vehicles (or of one of them), by vehicle id. A vehicle without one is not in it. */
export async function photoCounts(db: Db, dealershipId: string, leaveOutShared: boolean, vehicleId?: string): Promise<Map<string, PhotoCounts>> {
  // Shared first: the stock patterns, the slow part, then run a second time only on the few shared pictures.
  const shared = leaveOutShared ? `(count(*) FILTER (WHERE ${sharedPhotoSql('$1')} AND ${STOCK_PHOTO_SQL} IS NOT TRUE))::int` : '0';
  const rows = await db.query<PhotoCounts & { vehicle_id: string }>(
    `SELECT p.vehicle_id, count(*)::int AS active, (count(*) FILTER (WHERE ${STOCK_PHOTO_SQL}))::int AS stock, ${shared} AS shared
     FROM vehicle_photos p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
     WHERE v.dealership_id = $1 AND p.retired_at IS NULL${vehicleId === undefined ? '' : ' AND p.vehicle_id = $2'}
     GROUP BY p.vehicle_id`,
    vehicleId === undefined ? [dealershipId] : [dealershipId, vehicleId],
  );
  return new Map(rows.map((r) => [r.vehicle_id, { active: r.active, stock: r.stock, shared: r.shared }]));
}
