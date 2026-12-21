import { HttpError, redirect, sendBytes } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import { isUniqueViolation, type Row } from '../db/db.js';
import { listAccounts } from '../services/accounts.js';
import { requestListingCreate } from '../services/jobs.js';
import { usd } from '../services/util.js';
import { createVehicle, listingTitle, listVehicles, updateVehicle, type VehicleInput } from '../services/vehicles.js';
import { assertTestmarketAccount, isTestmarketAccount } from './accounts-page.js';
import { formMultiline, formText, formWholeNumber, type DashboardKit } from './kit.js';
import { adminPath, badge, csrfField, esc, externalLink, facts, fmtTime, link, numberText, showPage, table } from './layout.js';
import { getAccountForStaff, getPhotoForStaff, getVehicleForStaff, listDealerships, listListings, listVehiclePhotos } from './queries.js';
import { IN_TRANSIT_STILL_LISTED, LISTING_STATUS_WORDS, SOLD_STILL_LISTED, VEHICLE_STATUS_WORDS, wordFor } from './words.js';

/** Upload limit of the add-vehicle form: up to 20 photos of at most 10 MB each, 60 MB in total (bounds cloud memory). */
export const MAX_VEHICLE_FORM_BYTES = 60_000_000;
/** Keeps price_cents inside the integer column. */
export const MAX_PRICE_DOLLARS = 10_000_000;
// The same limits as VehicleInputSchema in src/cloud/services/vehicles.ts, checked here first so every message is plain.
const MAX_MILEAGE = 2_000_000;
const MIN_YEAR = 1900;
const MAX_YEAR = 2100;
const MAX_PHOTOS = 20;
const MAX_DESCRIPTION = 5000;
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;
/** SVG and other formats that can carry code are refused. */
const PHOTO_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);

const invalid = (message: string) => new HttpError(400, 'INVALID_INPUT', message);

/** The vehicle is marked sold but this listing is still live. "Push update" never takes a listing down; "Retire" does. */
export function soldButListed(listing: Row): boolean {
  return listing['status'] === 'LIVE' && listing['vehicle_status'] === 'SOLD';
}

/**
 * inv-in-transit-status: the website shows the vehicle in transit again but this listing is still live. The planner
 * leaves such a listing alone (never retires or updates it); the dashboard flags it so staff decide.
 */
export function inTransitButListed(listing: Row): boolean {
  return listing['status'] === 'LIVE' && listing['vehicle_status'] === 'IN_TRANSIT';
}

/** The statuses the vehicles list can be filtered by (?status=); any other value is ignored, never echoed. */
const STATUS_FILTERS = ['IN_STOCK', 'IN_TRANSIT', 'SOLD'] as const;

function statusFilterOf(value: string | null): string | null {
  return (STATUS_FILTERS as readonly string[]).includes(value ?? '') ? value : null;
}

function statusFilterLinks(current: string | null): string {
  const all = current === null ? '<strong>All</strong>' : link('/admin/vehicles', 'All');
  const each = STATUS_FILTERS.map((f) =>
    f === current ? `<strong>${esc(wordFor(VEHICLE_STATUS_WORDS, f))}</strong>` : link(`/admin/vehicles?status=${f}`, wordFor(VEHICLE_STATUS_WORDS, f)),
  );
  return `<p>${[all, ...each].join(' · ')}</p>`;
}

const STATUS_TONES: Readonly<Record<string, 'good' | 'warn' | 'plain'>> = { IN_STOCK: 'good', SOLD: 'warn', IN_TRANSIT: 'plain' };

/** A stock number, or a dash for an in-transit vehicle the website lists without one yet. */
const stockText = (v: Row): string => esc(v['stock_number'] ?? '—');

/** A required one-line field. */
function requiredText(form: FormData, name: string, label: string, max: number): string {
  const value = formText(form, name);
  if (!value || value.length > max) throw invalid(`Enter the ${label} (up to ${max} characters).`);
  return value;
}

function formYear(form: FormData): number {
  const raw = formText(form, 'year');
  const year = /^\d{4}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(year >= MIN_YEAR && year <= MAX_YEAR)) throw invalid(`Year must be between ${MIN_YEAR} and ${MAX_YEAR}.`);
  return year;
}

function formDescription(form: FormData): string {
  const description = formMultiline(form, 'description');
  if (description.length > MAX_DESCRIPTION) throw invalid('The description can be up to 5,000 characters.');
  return description;
}

/** Every field of the add form except the photos, checked in form order. */
function vehicleFields(form: FormData): Omit<VehicleInput, 'photos'> {
  const dealershipId = formText(form, 'dealership_id');
  if (!dealershipId) throw invalid('Pick a dealership.');
  const vin = formText(form, 'vin').toUpperCase();
  if (!VIN_PATTERN.test(vin)) throw invalid('VIN must be 17 characters: letters and digits, without I, O or Q.');
  const stockNumber = requiredText(form, 'stock_number', 'stock number', 40);
  const year = formYear(form);
  const make = requiredText(form, 'make', 'make', 60);
  const model = requiredText(form, 'model', 'model', 60);
  const trim = formText(form, 'trim');
  if (trim.length > 60) throw invalid('The trim can be up to 60 characters.');
  return {
    dealershipId,
    vin,
    stockNumber,
    year,
    make,
    model,
    trim,
    mileage: formWholeNumber(form, 'mileage', 'Mileage', MAX_MILEAGE),
    priceCents: formWholeNumber(form, 'price_dollars', 'Price', MAX_PRICE_DOLLARS) * 100,
    description: formDescription(form),
  };
}

async function formPhotos(form: FormData): Promise<{ contentType: string; bytes: Uint8Array }[]> {
  const files = form.getAll('photos').filter((entry): entry is File => typeof entry !== 'string' && entry.size > 0);
  if (files.length > MAX_PHOTOS) throw invalid(`Add at most ${MAX_PHOTOS} photos.`);
  const photos: { contentType: string; bytes: Uint8Array }[] = [];
  for (const file of files) {
    if (!PHOTO_TYPES.has(file.type)) throw invalid('Photos must be JPEG, PNG or WebP pictures.');
    photos.push({ contentType: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
  }
  return photos;
}

/** The mileage for people. A vehicle stored without one says so; nothing is shown that the dealership did not give. */
export function mileageText(v: Row): string {
  if (v['mileage'] !== null && v['mileage'] !== undefined) return numberText(v['mileage'], ' mi');
  return esc(v['condition'] === 'NEW' ? 'not listed (new vehicle)' : 'not listed');
}

function field(name: string, label: string, attrs: string): string {
  return `<label>${esc(label)} <input name="${esc(name)}" ${attrs}></label>`;
}

function newVehicleForm(dealerships: Row[], csrf: string): string {
  if (dealerships.length === 0) return '<p>No dealerships yet. A Dreidas admin adds them first.</p>';
  const options = dealerships.map((d) => `<option value="${esc(d['dealership_id'])}">${esc(d['name'])}</option>`).join('');
  return `<form method="post" action="/admin/vehicles" enctype="multipart/form-data">${csrfField(csrf)}
<label>Dealership <select name="dealership_id">${options}</select></label>
${field('vin', 'VIN (17 characters)', 'required maxlength="17" autocapitalize="characters"')}
${field('stock_number', 'Stock number', 'required maxlength="40"')}
${field('year', 'Year', 'required inputmode="numeric"')}
${field('make', 'Make', 'required maxlength="60"')}
${field('model', 'Model', 'required maxlength="60"')}
${field('trim', 'Trim (optional)', 'maxlength="60"')}
${field('mileage', 'Mileage', 'required inputmode="numeric"')}
${field('price_dollars', 'Price in dollars', 'required inputmode="numeric"')}
<label>Description <textarea name="description" rows="6" maxlength="5000"></textarea></label>
<label>Photos: JPEG, PNG or WebP, up to 20 photos, 10 MB each, 60 MB in total
<input name="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple></label>
<button type="submit">Save vehicle</button></form>`;
}

function vehicleBody(v: Row, photos: Row[], listings: Row[], accounts: Row[], csrf: string): string {
  const id = String(v['vehicle_id']);
  const summary = facts([
    ['VIN', esc(v['vin'])],
    ['Stock #', stockText(v)],
    ['Price', esc(usd(v['price_cents']))],
    ['Mileage', mileageText(v)],
    ['Status', esc(wordFor(VEHICLE_STATUS_WORDS, v['status']))],
    ['Version', esc(v['version'])],
    ['Last change', fmtTime(v['updated_at'])],
  ]);
  const gallery = photos.length
    ? `<div class="photos">${photos
        .map((p) => `<img src="${esc(adminPath('photos', String(p['photo_id'])))}" alt="Photo ${esc(Number(p['position']) + 1)}" width="160">`)
        .join('')}</div>`
    : '<p>No photos.</p>';
  const statusOption = (value: string) =>
    `<option value="${value}"${v['status'] === value ? ' selected' : ''}>${esc(wordFor(VEHICLE_STATUS_WORDS, value))}</option>`;
  // A vehicle the website lists without a mileage: the box stays empty and may stay empty, so changing the price does
  // not force staff to make a mileage up. A vehicle that has one still needs one.
  const noMileage = v['mileage'] === null || v['mileage'] === undefined;
  const edit = `<form method="post" action="${esc(adminPath('vehicles', id))}">${csrfField(csrf)}
<label>Price in dollars <input name="price_dollars" required inputmode="numeric" value="${esc(Math.round(Number(v['price_cents']) / 100))}"></label>
<label>Mileage${noMileage ? ' (not listed on the website; leave empty or enter it)' : ''} <input name="mileage"${noMileage ? '' : ' required'} inputmode="numeric" value="${esc(v['mileage'])}"></label>
<label>Description <textarea name="description" rows="6" maxlength="5000">${esc(v['description'])}</textarea></label>
<label>Status <select name="status">${v['status'] === 'IN_TRANSIT' ? statusOption('IN_TRANSIT') : ''}${statusOption('IN_STOCK')}${statusOption('SOLD')}</select></label>
<button type="submit">Save changes</button></form>
<p>Saving makes a new version. Live listings keep the old details until you press "Push update" on the Listings page. Marking a vehicle sold does not take its listings down: press "Retire" there.${v['status'] === 'IN_TRANSIT' ? ' "In transit" comes from the dealership website; the next read of the website makes it "In stock" once the car has arrived.' : ''}</p>`;
  const listingRows = listings.map((l) => [
    esc(l['account_name']),
    `${esc(wordFor(LISTING_STATUS_WORDS, l['status']))}${soldButListed(l) ? `<br><strong>${esc(SOLD_STILL_LISTED)}</strong> ${link('/admin/listings', 'Open Listings')}` : ''}${inTransitButListed(l) ? `<br><strong>${esc(IN_TRANSIT_STILL_LISTED)}</strong> ${link('/admin/listings', 'Open Listings')}` : ''}`,
    externalLink(l['external_url'], l['external_listing_id'] ?? l['external_url']),
  ]);
  const accountOptions = accounts
    .map((a) => `<option value="${esc(a['account_id'])}">${esc(a['display_name'])} (${esc(a['external_handle'] ?? a['platform'])})</option>`)
    .join('');
  const publish =
    v['status'] === 'SOLD'
      ? '<p>Sold vehicles cannot be published.</p>'
      : v['status'] === 'IN_TRANSIT'
        ? '<p>In-transit vehicles cannot be published until the website shows them in stock.</p>'
        : accounts.length === 0
        ? '<p>No testmarket accounts at this dealership yet. The Dreidas team adds them when a box is set up.</p>'
        : `<form method="post" action="${esc(adminPath('vehicles', id, 'publish'))}">${csrfField(csrf)}
<label>Account <select name="account_id">${accountOptions}</select></label>
<button type="submit">Publish to this account</button></form>`;
  return `${summary}<h2>Photos</h2>${gallery}<h2>Change details</h2>${edit}
<h2>Listings</h2>${table(['Account', 'Status', 'On the platform'], listingRows, 'Not published yet.')}
<h2>Publish</h2>${publish}`;
}

export function registerVehiclePages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/vehicles', async (ctx, s) => {
    const current = statusFilterOf(ctx.url.searchParams.get('status'));
    const rows = (await listVehicles(cloud, s.staff))
      .filter((v) => current === null || v['status'] === current)
      .reverse()
      .map((v) => [
      link(adminPath('vehicles', String(v['vehicle_id'])), listingTitle(v)),
      esc(v['vin']),
      stockText(v),
      esc(usd(v['price_cents'])),
      mileageText(v),
      badge(wordFor(VEHICLE_STATUS_WORDS, v['status']), STATUS_TONES[String(v['status'])] ?? 'plain'),
      esc(v['version']),
    ]);
    showPage(
      ctx.res,
      s,
      'Vehicles',
      `<p><a href="/admin/vehicles/new">Add a vehicle</a></p>${statusFilterLinks(current)}${table(['Vehicle', 'VIN', 'Stock #', 'Price', 'Mileage', 'Status', 'Version'], rows, current ? 'No vehicle has this status.' : 'No vehicles yet.')}`,
    );
  });

  // Registered before /admin/vehicles/:vehicleId: the router matches in order, and "new" is not a vehicle id.
  kit.page('/admin/vehicles/new', async (ctx, s) => {
    showPage(ctx.res, s, 'Add a vehicle', newVehicleForm(await listDealerships(cloud, s.staff), s.csrf));
  });

  kit.action(
    '/admin/vehicles',
    async (ctx, s, form) => {
      const fields = vehicleFields(form);
      const photos = await formPhotos(form);
      let vehicle: Row;
      try {
        vehicle = await createVehicle(cloud, s.staff, { ...fields, photos });
      } catch (err) {
        if (isUniqueViolation(err)) throw new HttpError(409, 'VEHICLE_EXISTS');
        throw err;
      }
      redirect(ctx.res, adminPath('vehicles', String(vehicle['vehicle_id'])));
    },
    { limitBytes: MAX_VEHICLE_FORM_BYTES },
  );

  kit.page('/admin/vehicles/:vehicleId', async (ctx, s) => {
    const vehicle = await getVehicleForStaff(cloud, s.staff, ctx.params['vehicleId']!);
    const photos = await listVehiclePhotos(cloud, s.staff, vehicle);
    const listings = await listListings(cloud, s.staff, { vehicleId: String(vehicle['vehicle_id']) });
    // Only testmarket accounts of the vehicle's own dealership; the service checks the dealership again on publish.
    const accounts = (await listAccounts(cloud, s.staff)).filter(
      (a) => a['dealership_id'] === vehicle['dealership_id'] && a['status'] !== 'DISABLED' && isTestmarketAccount(a),
    );
    showPage(ctx.res, s, listingTitle(vehicle), vehicleBody(vehicle, photos, listings, accounts, s.csrf));
  });

  kit.action('/admin/vehicles/:vehicleId', async (ctx, s, form) => {
    const status = formText(form, 'status');
    const vehicleId = ctx.params['vehicleId']!;
    const stored = await getVehicleForStaff(cloud, s.staff, vehicleId);
    // "In transit" comes from the website only: staff may keep it (the status is then left as it is), not choose it.
    const keepInTransit = status === 'IN_TRANSIT' && stored['status'] === 'IN_TRANSIT';
    if (status !== 'IN_STOCK' && status !== 'SOLD' && !keepInTransit) throw invalid('Pick In stock or Sold.');
    // An empty mileage is accepted only for a vehicle stored without one (it stays "not listed").
    const keepNoMileage = formText(form, 'mileage') === '' && stored['mileage'] === null;
    await updateVehicle(cloud, s.staff, vehicleId, {
      priceCents: formWholeNumber(form, 'price_dollars', 'Price', MAX_PRICE_DOLLARS) * 100,
      ...(keepNoMileage ? {} : { mileage: formWholeNumber(form, 'mileage', 'Mileage', MAX_MILEAGE) }),
      description: formDescription(form),
      ...(keepInTransit ? {} : { status: status as 'IN_STOCK' | 'SOLD' }),
    });
    redirect(ctx.res, adminPath('vehicles', vehicleId));
  });

  kit.action('/admin/vehicles/:vehicleId/publish', async (ctx, s, form) => {
    const account = await getAccountForStaff(cloud, s.staff, formText(form, 'account_id'));
    assertTestmarketAccount(account);
    const { job } = await requestListingCreate(cloud, s.staff, { accountId: String(account['account_id']), vehicleId: ctx.params['vehicleId']! });
    redirect(ctx.res, adminPath('jobs', String(job['job_id'])));
  });

  kit.page('/admin/photos/:photoId', async (ctx, s) => {
    const photo = await getPhotoForStaff(cloud, s.staff, ctx.params['photoId']!);
    // Even if a stored file is not really a picture, it cannot run anything when opened directly.
    ctx.res.setHeader('content-security-policy', "default-src 'none'; sandbox");
    ctx.res.setHeader('x-content-type-options', 'nosniff');
    sendBytes(ctx.res, photo.contentType, photo.bytes);
  });
}
