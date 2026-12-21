import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { requestListingRetire, requestListingUpdate } from '../services/jobs.js';
import { notFound } from '../services/util.js';
import { listingTitle } from '../services/vehicles.js';
import type { DashboardKit } from './kit.js';
import { adminPath, badge, codeText, esc, externalLink, facts, fmtTime, link, postButton, showPage, table, type Tone } from './layout.js';
import { listListingJobs, listPlans, pendingListingWork } from './listing-queries.js';
import { PLAN_STATE_WORDS } from './listing-words.js';
import { plansTable } from './plans-page.js';
import { listListings } from './queries.js';
import { inTransitButListed, soldButListed } from './vehicles-page.js';
import { FAILURE_WORDS, IN_TRANSIT_STILL_LISTED, JOB_KIND_WORDS, JOB_STATE_WORDS, LISTING_STATUS_WORDS, SOLD_STILL_LISTED, wordFor } from './words.js';

type PendingWork = { intent: string; state: string; jobId: string | null }[];

/** A plan state or a job state in plain words (pending work mixes both). */
const workStateWords = (state: string): string => PLAN_STATE_WORDS[state] ?? wordFor(JOB_STATE_WORDS, state);

const TONE: Readonly<Record<string, Tone>> = { LIVE: 'good', PENDING_CREATE: 'warn', RETIRING: 'warn', RETIRED: 'plain', UNKNOWN: 'warn' };

/**
 * A live listing shows an older vehicle version than the one we have now. Not for a sold vehicle: an update carries no
 * sold status (ListingPackage has none), so it would leave the car listed while the page looked up to date.
 */
export function needsUpdate(listing: Row): boolean {
  return listing['status'] === 'LIVE' && !soldButListed(listing) && listing['verified_vehicle_version'] !== listing['vehicle_version'];
}

function shownVersion(l: Row): string {
  const shown = l['verified_vehicle_version'];
  if (shown === null || shown === undefined) return '—';
  if (shown === l['vehicle_version']) return esc(`Latest (version ${shown})`);
  return esc(soldButListed(l) ? `Version ${shown} of ${l['vehicle_version']}` : `Version ${shown} of ${l['vehicle_version']}, update needed`);
}

/** Open update and take-down work on a listing, each linked to its job when there is one. */
function pendingText(work: PendingWork | undefined): string {
  if (!work || work.length === 0) return 'None';
  return work
    .map((w) => {
      const what = w.intent === 'UPDATE' ? 'Update waiting' : 'Take-down waiting';
      const state = `<small>${esc(workStateWords(w.state))}</small>`;
      return w.jobId ? `${link(adminPath('jobs', w.jobId), what)} ${state}` : `${esc(what)} ${state}`;
    })
    .join('<br>');
}

/** Whether the listing was taken down, is being taken down, or a take-down is planned. */
function retireText(l: Row, work: PendingWork | undefined): string {
  if (l['status'] === 'RETIRED') return 'Taken down';
  if (l['status'] === 'RETIRING') return 'Being taken down';
  if (work?.some((w) => w.intent === 'RETIRE')) return 'Take-down planned';
  return 'Not taken down';
}

function actions(l: Row, csrf: string): string {
  const id = String(l['listing_id']);
  const parts: string[] = [];
  if (soldButListed(l)) parts.push(`<strong>${esc(SOLD_STILL_LISTED)}</strong>`);
  if (inTransitButListed(l)) parts.push(`<strong>${esc(IN_TRANSIT_STILL_LISTED)}</strong>`);
  if (needsUpdate(l)) parts.push(postButton(adminPath('listings', id, 'update'), 'Push update', csrf));
  if (l['status'] === 'LIVE' || l['status'] === 'RETIRING') parts.push(postButton(adminPath('listings', id, 'retire'), 'Retire', csrf));
  return parts.join(' ');
}

export function registerListingPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/listings', async (ctx, s) => {
    const pending = await pendingListingWork(cloud, s.staff);
    const rows = (await listListings(cloud, s.staff)).map((l) => [
      `${link(adminPath('listings', String(l['listing_id'])), listingTitle(l))}<br><small>${link(adminPath('vehicles', String(l['vehicle_id'])), 'Vehicle')}</small>`,
      esc(l['account_name']),
      badge(wordFor(LISTING_STATUS_WORDS, l['status']), TONE[String(l['status'])] ?? 'plain'),
      externalLink(l['external_url'], l['external_listing_id'] ?? l['external_url']),
      shownVersion(l),
      pendingText(pending.get(String(l['listing_id']))),
      esc(retireText(l, pending.get(String(l['listing_id'])))),
      fmtTime(l['last_verified_at']),
      actions(l, s.csrf),
    ]);
    const headers = ['Listing', 'Account', 'Status', 'On the platform', 'Details shown', 'Pending change', 'Taken down?', 'Last checked', 'Actions'];
    showPage(
      ctx.res,
      s,
      'Listings',
      `<p>To publish a vehicle, open it on the Vehicles page and pick an account. A change saved on a vehicle reaches a live listing only after "Push update". "Push update" changes the details only and never takes a listing down: for a sold vehicle, press "Retire".</p>
<p>A listing lives on the platform of its account (Testmarket for a test account, Facebook Marketplace for a Facebook account); the line at the top says who is posting on Facebook and which settings are on. Open a listing to see every job that acted on it.</p>
${table(headers, rows, 'No listings yet.')}`,
    );
  });

  kit.page('/admin/listings/:listingId', async (ctx, s) => {
    // listListings is tenant scoped: another tenant's listing is simply not found.
    const [listing] = await listListings(cloud, s.staff, { listingId: ctx.params['listingId']! });
    if (!listing) throw notFound('NO_SUCH_LISTING');
    const id = String(listing['listing_id']);
    const work = (await pendingListingWork(cloud, s.staff)).get(id);
    const plans = await listPlans(cloud, s.staff, { listingId: id });
    const jobs = await listListingJobs(cloud, s.staff, listing);
    const jobRows = jobs.map((j) => [
      codeText(JOB_KIND_WORDS, j['kind']),
      `${link(adminPath('jobs', String(j['job_id'])), wordFor(JOB_STATE_WORDS, j['state']))}<br><small>${esc(j['job_id'])}</small>`,
      esc(j['attempt_no'] ?? '—'),
      codeText(FAILURE_WORDS, j['failure_reason']),
      fmtTime(j['created_at']),
      fmtTime(j['finished_at']),
    ]);
    showPage(
      ctx.res,
      s,
      `Listing: ${listingTitle(listing)}`,
      `${facts([
        ['Vehicle', link(adminPath('vehicles', String(listing['vehicle_id'])), listingTitle(listing))],
        ['Account', esc(listing['account_name'])],
        ['Status', badge(wordFor(LISTING_STATUS_WORDS, listing['status']), TONE[String(listing['status'])] ?? 'plain')],
        ['On the platform', externalLink(listing['external_url'], listing['external_listing_id'] ?? listing['external_url'])],
        ['Details shown', shownVersion(listing)],
        ['Pending change', pendingText(work)],
        ['Taken down?', esc(retireText(listing, work))],
        ['Last checked', fmtTime(listing['last_verified_at'])],
        ['Actions', actions(listing, s.csrf) || 'None'],
      ])}
<h2>Plans for this listing</h2>${plansTable(plans, 'No update or take-down plan for this listing.')}
<h2>Job history</h2>${table(['What', 'Job', 'Attempt', 'Reason', 'Started', 'Finished'], jobRows, 'No jobs yet.')}
<p><a href="/admin/listings">Back to listings</a></p>`,
    );
  });

  kit.action('/admin/listings/:listingId/update', async (ctx, s) => {
    const [listing] = await listListings(cloud, s.staff, { listingId: ctx.params['listingId']! });
    if (!listing) throw notFound('NO_SUCH_LISTING');
    if (soldButListed(listing)) throw new HttpError(409, 'SOLD_STILL_LISTED');
    const { job } = await requestListingUpdate(cloud, s.staff, String(listing['listing_id']));
    redirect(ctx.res, adminPath('jobs', String(job['job_id'])));
  });

  kit.action('/admin/listings/:listingId/retire', async (ctx, s) => {
    const { job } = await requestListingRetire(cloud, s.staff, ctx.params['listingId']!);
    redirect(ctx.res, adminPath('jobs', String(job['job_id'])));
  });
}
