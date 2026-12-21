import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import { MAX_MUTE_MINUTES, listAlerts, muteAlerts, unmuteAlerts } from '../services/alerts.js';
import { formText, formWholeNumber, type DashboardKit } from './kit.js';
import { csrfField, esc, fmtTime, isAdmin, link, showPage, table } from './layout.js';
import { listDealerships } from './queries.js';
import { HEALTH_SIGNAL_WORDS, lookupWord } from './words.js';

/*
 * Alerts page (task dsh-2-dashboard-pilot-controls): the open alerts and the mutes in force, from listAlerts, and the
 * mute and unmute forms, which call muteAlerts and unmuteAlerts as POST /v1/admin/alerts/mute and /unmute do. The
 * services check the tenant, refuse operators (403 ADMIN_ONLY), keep minutes to 1..1440 and a reason to 1..500
 * characters, and audit ALERTS_MUTED and ALERTS_UNMUTED. The forms are shown to admins only.
 */

const DONE_WORDS: Readonly<Record<string, string>> = {
  muted: 'Alerts muted for that dealership.',
  unmuted: 'Alerts for that dealership are on again.',
  'nothing-muted': 'No mute was in force for that dealership.',
};

export function registerAlertPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/alerts', async (ctx, s) => {
    const { alerts, mutes } = await listAlerts(cloud, s.staff);
    const dealerships = await listDealerships(cloud, s.staff);
    const nameOf = new Map(dealerships.map((d) => [String(d['dealership_id']), String(d['name'])]));
    const admin = isAdmin(s.staff);
    const alertRows = alerts.map((a) => [
      esc(a.dealership_name),
      `${esc(lookupWord(HEALTH_SIGNAL_WORDS, a.code) ?? a.code)}<br><small>${esc(a.code)}</small>`,
      esc(a.subject_id ?? ''),
      esc(a.reason),
      fmtTime(a.since ?? a.opened_at),
      a.resolved_at ? `Cleared ${fmtTime(a.resolved_at)}` : 'Open',
      esc(a.notices_sent),
    ]);
    const muteRows = mutes.map((m) => [
      esc(nameOf.get(m.dealership_id) ?? m.dealership_id),
      esc(m.reason),
      fmtTime(m.muted_at),
      fmtTime(m.expires_at),
      admin
        ? `<form method="post" action="/admin/alerts/unmute">${csrfField(s.csrf)}<input type="hidden" name="dealership_id" value="${esc(m.dealership_id)}"><label>Reason <input name="reason" maxlength="500" required></label><button type="submit">Unmute</button></form>`
        : '',
    ]);
    const options = dealerships.map((d) => `<option value="${esc(d['dealership_id'])}">${esc(d['name'])}</option>`).join('');
    const done = lookupWord(DONE_WORDS, ctx.url.searchParams.get('done') ?? '');
    showPage(
      ctx.res,
      s,
      'Alerts',
      `${done ? `<p class="callout">${esc(done)}</p>` : ''}
<p>Alerts the cloud sends to the alert webhook, from the signals on ${link('/admin/health', 'System health')}. A mute stops the notices for one dealership while staff work on it; every mute ends by itself.</p>
<h2>Open alerts</h2>
${table(['Dealership', 'Signal', 'About', 'Why', 'Since', 'State', 'Notices sent'], alertRows, 'No open alerts.')}
<h2>Mutes in force</h2>
${table(['Dealership', 'Reason', 'Muted', 'Ends', admin ? 'Unmute' : ''], muteRows, 'No dealership is muted.')}
${
  admin
    ? `<h2>Mute a dealership</h2>
<form method="post" action="/admin/alerts/mute">${csrfField(s.csrf)}
<label>Dealership <select name="dealership_id" required>${options}</select></label>
<label>Minutes (1 to ${esc(MAX_MUTE_MINUTES)}) <input name="minutes" value="60" inputmode="numeric" required></label>
<label>Reason (kept in the audit log; never put a secret in it) <input name="reason" maxlength="500" required></label>
<button type="submit">Mute alerts</button></form>`
    : '<p>Only an admin can mute or unmute alerts.</p>'
}`,
    );
  });

  kit.action('/admin/alerts/mute', async (ctx, s, form) => {
    const dealershipId = formText(form, 'dealership_id');
    if (!dealershipId) throw new HttpError(400, 'INVALID_INPUT', 'Pick a dealership.');
    // A number above the limit reaches the service, which refuses it with its own message.
    const minutes = formWholeNumber(form, 'minutes', 'Minutes', 1_000_000);
    await muteAlerts(cloud, s.staff, dealershipId, { minutes, reason: formText(form, 'reason') });
    redirect(ctx.res, '/admin/alerts?done=muted');
  });

  kit.action('/admin/alerts/unmute', async (ctx, s, form) => {
    const dealershipId = formText(form, 'dealership_id');
    if (!dealershipId) throw new HttpError(400, 'INVALID_INPUT', 'Pick a dealership.');
    const { ended } = await unmuteAlerts(cloud, s.staff, dealershipId, formText(form, 'reason'));
    redirect(ctx.res, `/admin/alerts?done=${ended > 0 ? 'unmuted' : 'nothing-muted'}`);
  });
}
