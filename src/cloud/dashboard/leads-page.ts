import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { markCalled } from '../assistant/runtime/call-request.js';
import { checkBookingAgain, leadGhlStatus, listNeedsAction, resumeFromNeedsAction, retrySalespersonText, type NeedsActionItem } from '../ghl/after-booking.js';
import { loadLinkFor } from '../ghl/links.js';
import { resolveUnknownOp } from '../ghl/ledger.js';
import { listAccounts } from '../services/accounts.js';
import { listLeads } from '../services/inbox.js';
import { listingTitle, listVehicles } from '../services/vehicles.js';
import { canMarkNotSent, canStopReply, dontSendButton, jobStateBadge, notSentButton } from './jobs-page.js';
import type { DashboardKit } from './kit.js';
import { adminPath, badge, esc, externalLink, facts, fmtTime, isAdmin, link, postButton, showPage, table } from './layout.js';
import { getLeadForStaff, getVehicleForStaff, listDealerships, listLeadMessages, listListings, listReplyJobs } from './queries.js';
import { LEAD_STATUS_WORDS, LISTING_STATUS_WORDS, wordFor } from './words.js';

const FIRST_MESSAGE_CHARS = 140;

/** Names for the ids a lead carries, all from the staff member's own tenant. */
async function namesFor(cloud: Cloud, staff: StaffPrincipal) {
  const dealerships = new Map((await listDealerships(cloud, staff)).map((d) => [String(d['dealership_id']), String(d['name'])]));
  const accounts = new Map((await listAccounts(cloud, staff)).map((a) => [String(a['account_id']), String(a['display_name'])]));
  const vehicles = new Map((await listVehicles(cloud, staff)).map((v) => [String(v['vehicle_id']), listingTitle(v)]));
  return { dealerships, accounts, vehicles };
}

/** Issue #363: the buttons of one needs-action item (resume and mark as called for any staff member; the rest for admins). */
function needsActionButtons(item: NeedsActionItem, staff: StaffPrincipal, csrf: string): string {
  const out: string[] = [];
  if (item.actions.includes('resume')) out.push(postButton(adminPath('leads', item.leadId, 'resume'), 'Resume conversation', csrf));
  if (item.actions.includes('mark_called')) out.push(postButton(adminPath('leads', item.leadId, 'called'), 'Mark as called', csrf));
  if (isAdmin(staff) && item.actions.includes('retry_text') && item.opId) out.push(postButton(adminPath('ghl-texts', item.opId, 'retry'), 'Send the text again', csrf));
  if (isAdmin(staff) && item.opId && item.linkId) {
    if (item.actions.includes('check_booking')) out.push(postButton(adminPath('ghl-bookings', item.linkId, item.opId, 'check'), 'Check booking again', csrf));
    if (item.actions.includes('resolve_booking')) {
      out.push(postButton(adminPath('ghl-bookings', item.linkId, item.opId, 'not-in-ghl'), 'Not in GHL: book it again', csrf));
      out.push(postButton(adminPath('ghl-bookings', item.linkId, item.opId, 'give-up'), 'Give up this booking', csrf));
    }
  }
  return out.join(' ') || '—';
}

/** Issue #363: leads that need a person after a booking step or asked for a call (#408), with the reason in dealership words and the buttons. */
function needsActionTable(items: NeedsActionItem[], staff: StaffPrincipal, csrf: string, withBuyer = true): string {
  const rows = items.map((i) => [
    fmtTime(i.since),
    ...(withBuyer ? [link(i.leadLink, i.buyer || 'Buyer')] : []),
    esc(i.words),
    esc(i.agreedTime ?? '—'),
    esc(i.account ?? '—'),
    needsActionButtons(i, staff, csrf),
  ]);
  const headers = ['Since', ...(withBuyer ? ['Buyer'] : []), 'What happened', 'Agreed time', 'Account', 'What to do'];
  return table(headers, rows, 'Nothing needs a person right now.');
}

export function registerLeadPages(kit: DashboardKit, cloud: Cloud): void {
  kit.action('/admin/leads/:leadId/resume', async (ctx, s) => {
    await resumeFromNeedsAction(cloud, s.staff, ctx.params['leadId']!);
    redirect(ctx.res, '/admin/leads');
  });
  kit.action('/admin/leads/:leadId/called', async (ctx, s) => {
    await markCalled(cloud, s.staff, ctx.params['leadId']!);
    redirect(ctx.res, '/admin/leads');
  });
  kit.action('/admin/ghl-texts/:opId/retry', async (ctx, s) => {
    if (!isAdmin(s.staff)) throw new HttpError(403, 'ADMIN_ONLY');
    await retrySalespersonText(cloud, s.staff, ctx.params['opId']!);
    redirect(ctx.res, '/admin/leads');
  });
  // Check booking again: a read now (never a send). Not in GHL / give up: the resolve route's two answers (ledger.ts).
  kit.action('/admin/ghl-bookings/:linkId/:opId/check', async (ctx, s) => {
    if (!isAdmin(s.staff)) throw new HttpError(403, 'ADMIN_ONLY');
    await checkBookingAgain(cloud, s.staff, ctx.params['opId']!);
    redirect(ctx.res, '/admin/leads');
  });
  for (const [path, answer] of [['not-in-ghl', 'confirm_absent'], ['give-up', 'abandon']] as const) {
    kit.action(`/admin/ghl-bookings/:linkId/:opId/${path}`, async (ctx, s) => {
      if (!isAdmin(s.staff)) throw new HttpError(403, 'ADMIN_ONLY');
      const link = await loadLinkFor(cloud.db, s.staff, ctx.params['linkId']!);
      await resolveUnknownOp(cloud.db, s.staff, link, ctx.params['opId']!, answer, 'from the needs-action list');
      redirect(ctx.res, '/admin/leads');
    });
  }

  kit.page('/admin/leads', async (ctx, s) => {
    const needs = await listNeedsAction(cloud, s.staff);
    const leads = (await listLeads(cloud, s.staff)).reverse();
    const names = await namesFor(cloud, s.staff);
    const rows = leads.map((l) => [
      fmtTime(l['created_at']),
      link(adminPath('leads', String(l['lead_id'])), l['buyer_handle']),
      esc(String(l['first_message_body']).slice(0, FIRST_MESSAGE_CHARS)),
      badge(wordFor(LEAD_STATUS_WORDS, l['status']), l['status'] === 'NEEDS_REVIEW' ? 'warn' : 'plain'),
      esc(names.dealerships.get(String(l['dealership_id'])) ?? l['dealership_id']),
      esc(names.accounts.get(String(l['account_id'])) ?? l['account_id']),
      esc(l['vehicle_id'] ? (names.vehicles.get(String(l['vehicle_id'])) ?? l['vehicle_id']) : 'Not matched'),
      esc(l['external_listing_id'] ?? '—'),
      `${esc(l['buyer_handle'] ?? 'Buyer')}<br><small>${esc(l['external_thread_id'])}</small>`,
    ]);
    const headers = ['Received', 'Buyer', 'First message', 'Status', 'Dealership', 'Account', 'Vehicle', 'Listing on the platform', 'Conversation'];
    showPage(ctx.res, s, 'Leads', `<h2>Needs action</h2>${needsActionTable(needs, s.staff, s.csrf)}<h2>All leads</h2>${table(headers, rows, 'No leads yet.')}`);
  });

  kit.page('/admin/leads/:leadId', async (ctx, s) => {
    const lead = await getLeadForStaff(cloud, s.staff, ctx.params['leadId']!);
    const names = await namesFor(cloud, s.staff);
    const listing = lead['listing_id'] ? (await listListings(cloud, s.staff, { listingId: String(lead['listing_id']) }))[0] : undefined;
    const vehicle = lead['vehicle_id'] ? await getVehicleForStaff(cloud, s.staff, String(lead['vehicle_id'])) : undefined;
    const messages = await listLeadMessages(cloud, s.staff, lead);
    const replies = await listReplyJobs(cloud, s.staff, lead);
    const ghl = await leadGhlStatus(cloud.db, String(lead['lead_id']));
    const needs = (await listNeedsAction(cloud, s.staff, { dealershipId: String(lead['dealership_id']) })).filter((i) => i.leadId === lead['lead_id']);
    const attribution = facts([
      ['Status', esc(wordFor(LEAD_STATUS_WORDS, lead['status']))],
      ['Buyer', esc(lead['buyer_handle'])],
      ['Dealership', esc(names.dealerships.get(String(lead['dealership_id'])) ?? lead['dealership_id'])],
      ['Account', esc(names.accounts.get(String(lead['account_id'])) ?? lead['account_id'])],
      [
        'Vehicle',
        vehicle
          ? `${link(adminPath('vehicles', String(vehicle['vehicle_id'])), listingTitle(vehicle))}<br><small>VIN ${esc(vehicle['vin'])}</small>`
          : 'Not matched to a vehicle',
      ],
      ['Our listing', listing ? `${esc(listing['listing_id'])} (${esc(wordFor(LISTING_STATUS_WORDS, listing['status']))})` : 'Not matched to one of our listings'],
      [
        'Listing on the platform',
        lead['external_listing_id'] ? `${esc(lead['external_listing_id'])} ${listing ? externalLink(listing['external_url'], 'Open') : ''}` : '—',
      ],
      ['Conversation on the platform', esc(lead['external_thread_id'])],
      ['First message id', esc(lead['first_external_message_id'])],
      ['Received', fmtTime(lead['created_at'])],
      ['GHL', esc(ghl.sync ?? 'Not sent to GHL')],
      ['Booking', esc(ghl.booking ?? 'No booking')],
      ['Salesperson text', esc(ghl.text ?? '—')],
    ]);
    const thread = messages.length
      ? `<ol class="messages">${messages
          .map(
            (m) =>
              `<li class="${m['direction'] === 'IN' ? 'in' : 'out'}"><b>${m['direction'] === 'IN' ? esc(lead['buyer_handle']) : 'Seller'}</b> <small>${esc(m['sent_at'] ?? '')}</small><br>${esc(m['body'])}</li>`,
          )
          .join('')}</ol>`
      : '<p>No messages stored.</p>';
    // Issue #380: a reply still waiting for the box can be stopped here ("Don't send"); listReplyJobs gives SEND_REPLY jobs only.
    const replyRows = replies.map((r) => [
      fmtTime(r['created_at']),
      link(adminPath('jobs', String(r['job_id'])), String(r['job_id'])),
      jobStateBadge(r['state']),
      canStopReply({ ...r, kind: 'SEND_REPLY' })
        ? dontSendButton(String(r['job_id']), s.csrf, 'lead')
        : canMarkNotSent({ ...r, kind: 'SEND_REPLY' })
          ? notSentButton(String(r['job_id']), s.csrf, 'lead')
          : '',
    ]);
    showPage(
      ctx.res,
      s,
      `Lead from ${String(lead['buyer_handle'])}`,
      `${attribution}${needs.length ? `<h2>Needs action</h2>${needsActionTable(needs, s.staff, s.csrf, false)}` : ''}<h2>Messages</h2>${thread}<h2>Replies</h2>${table(['Requested', 'Reply job', 'State', 'What to do'], replyRows, 'No replies requested.')}`,
    );
  });
}
