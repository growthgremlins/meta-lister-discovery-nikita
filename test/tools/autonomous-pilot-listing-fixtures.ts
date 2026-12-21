import { DEALER_ORIGIN, DEALER_VDP_PATH, FIXTURE_VEHICLE, fixturePhotoUrl } from '../fixtures/facebook-fake/server.js';
import type { FakeAccountListing, FakeAccountMarket } from '../fixtures/facebook-fake/account-market.js';
import { ActionOutcomeUnknownError } from '../../src/worker/extension/bridge.js';
import type { AdapterContext, CreatedListing, MarketplaceAdapter } from '../../src/worker/adapters/types.js';
import type { ListingPackage } from '../../src/shared/protocol.js';

/**
 * LABEL: SIMULATED fixtures for the autonomous pilot listing rehearsal (task e2e-5a). Synthetic vehicles, a synthetic
 * description and a Dealer.com-shaped test page; nothing here is a real dealer, a real vehicle or real Facebook. Every
 * Facebook selector, path and phrase the fake serves is UNVERIFIED against live Facebook.
 */

/**
 * The description the Store writes into Facebook's form (the fake's describe.text) for every rehearsal vehicle,
 * fixture text. It names no VIN and no stock number, as the Store's own text does not (its describe call sends
 * descriptionFacts, never the VIN, stock number or price: BUILD_LOG, describe.ts:78), so a listing read back by year,
 * make, model and price alone is never "identified" (types.ts listingIdentified, facebook_retire.ts itemIdentified).
 */
export const STORE_DESCRIPTION = 'Clean fixture vehicle. Two keys, service records on file. E2E-5A fixture description, not a real listing.';

/**
 * The text the Store writes for this vehicle, and so the approved store_description_sha256: STORE_DESCRIPTION for every
 * vehicle, V1 included. The pinned Store 1.3.0 build (D35: the operator drives that build through its own UI) never
 * saves a description that names the car's VIN or stock number: its setDescription (assets/queue-BR0zyXVZ.js) logs
 * "the text names the car's VIN or stock number, keeping the template" and the Store types its own template instead.
 * V1's text here used to keep a `Stock #:` line, so the headed create typed the template and the pre-Publish form check
 * refused it (STORE_FORM_MISMATCH:Description, CI run 47476370989); the headed rehearsal never passed. The stock line is
 * now put on the published listing by nameStockNumberOnListing, the labelled assumption step 5b needs.
 */
export const storeTextOf = (_v: Pick<RehearsalVehicle, 'key'>): string => STORE_DESCRIPTION;

/**
 * ASSUMPTION VARIANT, UNVERIFIED, INJECTED TEST BEHAVIOUR: the vehicle's listing on the account's own selling list of
 * the fake now also shows a `Stock #: <stock number>` line, as if the published listing named its stock number. The
 * Store 1.3.0 never types that line (see storeTextOf), so nothing shows a real listing can carry it; it exists so the
 * rehearsal can show the lst-3 retire chain (planner, unattended policy, item-page identification, Mark as sold,
 * read-back) end to end. Called after the create was VERIFIED (that read-back compares the description with the approved
 * hash). Replaces the listing in place and returns the new one; the fake finds listings by id, so it serves this one.
 */
export function nameStockNumberOnListing(market: FakeAccountMarket, v: RehearsalVehicle): FakeAccountListing {
  const at = market.listings.flatMap((l, i) => (l.title === titleOf(v) ? [i] : []));
  if (at.length !== 1) throw new Error(`expected one ${titleOf(v)} listing on the selling list, found ${at.length}`);
  const old = market.listings[at[0]!]!;
  const named: FakeAccountListing = { ...old, description: `${old.description} Stock #: ${v.stockNumber}` };
  market.listings[at[0]!] = named;
  return named;
}

export interface RehearsalVehicle {
  /** Label used in the test steps. */
  key: 'V1' | 'V2' | 'V3' | 'V4' | 'V5' | 'V6';
  vin: string;
  stockNumber: string;
  year: number;
  make: 'Honda' | 'Toyota';
  model: string;
  trim: string;
  mileage: number;
  priceUsd: number;
  /** Path on the fixture dealer host; V1 is the fixture page the fake itself serves. */
  path: string;
}

/**
 * Six synthetic vehicles. Years and makes are among the fake create page's options (2019 to 2021, Honda or Toyota). Each
 * year, make, model and price is distinct, so a selling-list read finds exactly one card per vehicle.
 */
export const VEHICLES: Record<RehearsalVehicle['key'], RehearsalVehicle> = {
  V1: { key: 'V1', vin: FIXTURE_VEHICLE.vin, stockNumber: FIXTURE_VEHICLE.stockNumber, year: 2021, make: 'Honda', model: 'Accord', trim: 'EX', mileage: FIXTURE_VEHICLE.odometer, priceUsd: FIXTURE_VEHICLE.askingPrice, path: DEALER_VDP_PATH },
  V2: { key: 'V2', vin: '4T1B11HK5LU500002', stockNumber: 'E5A002', year: 2020, make: 'Toyota', model: 'Camry', trim: '', mileage: 30110, priceUsd: 21500, path: '/used/Toyota/2020-Toyota-Camry-e2e5a.htm' },
  V3: { key: 'V3', vin: '2HGFC2F5XKH500003', stockNumber: 'E5A003', year: 2019, make: 'Honda', model: 'Civic', trim: '', mileage: 41200, priceUsd: 15900, path: '/used/Honda/2019-Honda-Civic-e2e5a.htm' },
  V4: { key: 'V4', vin: '5YFEPMAE3MP500004', stockNumber: 'E5A004', year: 2021, make: 'Toyota', model: 'Corolla', trim: '', mileage: 18750, priceUsd: 19750, path: '/used/Toyota/2021-Toyota-Corolla-e2e5a.htm' },
  V5: { key: 'V5', vin: '5FNYF6H5XLB500005', stockNumber: 'E5A005', year: 2020, make: 'Honda', model: 'Pilot', trim: '', mileage: 27300, priceUsd: 24900, path: '/used/Honda/2020-Honda-Pilot-e2e5a.htm' },
  V6: { key: 'V6', vin: '2T3P1RFV8KW500006', stockNumber: 'E5A006', year: 2019, make: 'Toyota', model: 'RAV4', trim: '', mileage: 36400, priceUsd: 22800, path: '/used/Toyota/2019-Toyota-RAV4-e2e5a.htm' },
};

/**
 * The listing's title as published: year, make, model and trim (when there is one), as the package's title
 * (src/cloud/services/vehicles.ts listingTitle) and as the fake's create page posts it (the Store writes "model trim"
 * into Model, so V1 publishes "2021 Honda Accord EX"). It used to leave the trim out, so in the headed run V1's listing
 * was never found on its account's list (only V1 has a trim; CI run 47478639649).
 */
export const titleOf = (v: { year: number; make: string; model: string; trim?: string }) =>
  [String(v.year), v.make, v.model, v.trim ?? ''].filter((part) => part.trim() !== '').join(' ');
export const sourceUrlOf = (v: RehearsalVehicle) => `${DEALER_ORIGIN}${v.path}`;

/** The rehearsal vehicle with this listing title, if any. */
export const vehicleForTitle = (title: string): RehearsalVehicle | undefined => Object.values(VEHICLES).find((v) => titleOf(v) === title);

/** The vehicle whose fixture dealer page is at this path, if any. */
export const vehicleForPath = (path: string): RehearsalVehicle | undefined => Object.values(VEHICLES).find((v) => v.path === path);

/**
 * A Dealer.com-shaped TEST FIXTURE page for one vehicle, the same two hooks as the fake's own fixture page (the
 * ws-vehicle-title widget and window.DDC). Served by the headed harness with route.fulfill from this local string; never
 * fetched from any network.
 */
export function dealerVdpHtml(v: RehearsalVehicle, photos: number): string {
  const ddc = {
    siteSettings: { siteId: 'fixture-site', pageAlias: 'VEHICLE_DETAILS' },
    dataLayer: {
      vehicles: [
        {
          vin: v.vin,
          uuid: `fixture-uuid-${v.key}`,
          stockNumber: v.stockNumber,
          inventoryType: 'used',
          modelYear: v.year,
          make: v.make,
          model: v.model,
          trim: v.trim,
          odometer: v.mileage,
          askingPrice: v.priceUsd,
          exteriorColor: 'Blue',
          normalFuelType: 'Gasoline',
          transmission: 'Automatic',
          images: Array.from({ length: photos }, (_, i) => ({ uri: fixturePhotoUrl(i + 1), provider: 'ACTUAL_PHOTO' })),
        },
      ],
    },
  };
  const heading = titleOf(v);
  return `<!doctype html><html><head><meta charset=utf-8><title>${heading} (fixture dealer)</title>
<script>window.DDC=${JSON.stringify(ddc)};</script></head><body>
<div data-widget-name="ws-vehicle-title"><h1>${heading}</h1></div>
<p>Fixture dealer vehicle page for the e2e-5a rehearsal. Not a real dealer.</p></body></html>`;
}

let nextItem = 360000000000000;
/** A 15-digit fixture item id, as the fake's item pages use. */
export const nextItemId = () => String(++nextItem);

/** Puts one published listing of this package on the account's own selling list of the fake, with that vehicle's Store text. */
export function creditListing(market: FakeAccountMarket, pkg: Pick<ListingPackage, 'year' | 'make' | 'model' | 'price_usd' | 'mileage'> & Partial<Pick<ListingPackage, 'trim'>>, id = nextItemId()): string {
  const title = titleOf(pkg);
  const v = vehicleForTitle(title);
  market.listings.push({ id, title, make: pkg.make, model: pkg.model, price: pkg.price_usd, mileage: pkg.mileage, description: v ? storeTextOf(v) : STORE_DESCRIPTION, sold: false });
  return id;
}

export interface TwinStandInHooks {
  /** The account's own market on the fake. */
  marketOf(accountId: string): FakeAccountMarket;
  /** Called right after the listing is on the fake (a crash or an outage is injected here). */
  onPublish?: (accountId: string) => Promise<void>;
}

/**
 * HEADLESS TWIN ONLY, SIMULATED: the real Store-UI adapter with its screen-driven create replaced. The real
 * createListing needs the vendored Store extension, its side panel, Chrome's native dialogs and typing on a real X
 * screen, which a headless browser has none of; the headed harness runs the real one. The stand-in publishes onto the
 * account's selling list of the fake (as Publish would), then identifies the listing through the real adapter's own
 * read-back (findListing on /marketplace/you/selling and the item page). Any failure after that publish is
 * ActionOutcomeUnknownError, as the real create's catch-all after Publish. preflightCreateUi (the Store panel checks) is
 * left out for the same reason. findListing, verify, retireListing and everything else are the real adapter's.
 */
export function twinStoreUiStandIn(base: MarketplaceAdapter, hooks: TwinStandInHooks): MarketplaceAdapter {
  return {
    ...base,
    preflightCreateUi: undefined,
    async createListing(ctx: AdapterContext, pkg: ListingPackage): Promise<CreatedListing> {
      const accountId = ctx.account.account_id;
      creditListing(hooks.marketOf(accountId), pkg);
      try {
        await hooks.onPublish?.(accountId);
        const found = await base.findListing(ctx, pkg);
        if (!found) throw new Error('not on the selling list after publish');
        return { external_listing_id: found.external_listing_id };
      } catch (err) {
        if (err instanceof ActionOutcomeUnknownError) throw err;
        throw new ActionOutcomeUnknownError('STORE_UI_ERROR_AFTER_PUBLISH');
      }
    },
  };
}
