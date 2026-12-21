import type { ServerResponse } from 'node:http';
import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import {
  AccessToken,
  credentialsOf,
  dealershipLink,
  getGhlStatus,
  ghlRouteChoices,
  isWellFormedToken,
  setCredential,
  verifyLink,
  type CredentialView,
  type GhlStatus,
  type LinkRow,
} from '../ghl/index.js';
import { appointmentsOf, ghlDealership, ghlOverview, leadSyncProblems, opsNeedingAttention, salespersonRow, salespersonRows, type SalespersonRow } from './ghl-queries.js';
import { platformWallAdmits } from '../ghl/pilot-leads.js';
import { maskPhone, setSalespersonRoute, setSalespersonRouteEnabled } from '../ghl/routes.js';
import {
  ATTENTION_WORDS,
  BOOKING_WORDS,
  CHECK_FINDING_WORDS,
  CHECKED_NOW,
  CONNECTION_TONE,
  CONNECTION_WORDS,
  CREDENTIAL_STATE_WORDS,
  ENVIRONMENT_WORDS,
  GHL_ACTION_WORDS,
  LEAD_SYNC_WORDS,
  LINK_STATE_WORDS,
  NOT_CHECKED,
  OP_CHECK_WORDS,
  OP_KIND_WORDS,
  OP_STATE_WORDS,
  OUTCOME_WORDS,
  REQUIRED_CONFIG_WORDS,
  REQUIRED_LINK,
  REQUIRED_TOKEN,
  ROUTE_NOTICES,
  ROUTE_PROBLEM_WORDS,
  SAVED_TOKEN,
  WRITE_MODE_WORDS,
} from './ghl-words.js';
import { formText, type DashboardKit } from './kit.js';
import { adminPath, badge, csrfField, esc, facts, fmtTime, isAdmin, link, postButton, showPage, table } from './layout.js';
import { ACCOUNT_STATUS_WORDS, lookupWord, wordFor } from './words.js';

/*
 * The GHL status of each dealership (task ghl-4-dashboard): only what an operator needs to see whether GHL works.
 * Three sections from getGhlStatus and the ghl-1..ghl-3 services (connection, configuration, operations) and two
 * actions: check the connection (read-only GHL calls through verifyLink) and save or replace the API token (admins
 * only, through setCredential). The submitted token is never put in a page, a redirect, an error text or a log line:
 * every refusal has fixed words. Results are labelled SIMULATED or LIVE GHL, with the two D66 switches (real buyers
 * into GHL, and the assistant booking them) as the cloud started with them.
 *
 * Salespeople and calendars (#362): each account of the dealership with its salesperson route (the salesperson's GHL
 * calendar, GHL user, appointment length and booking-text number, masked), and whether real buyers are admitted and
 * why not. Admins set, change, turn off and turn on a route; the form offers the calendars and users GHL lists.
 */

const ghlPath = (dealershipId: string, ...rest: string[]) => adminPath('ghl', dealershipId, ...rest);

type Who = { staff: StaffPrincipal; csrf: string };

function targetLabel(cloud: Cloud): string {
  if (!cloud.ghl) return `${badge('GHL off', 'warn')} The GHL integration is not turned on for this cloud.`;
  const sw = (label: string, on: boolean) => badge(`${label}: ${on ? 'on' : 'off'}`, on ? 'good' : 'plain');
  return `${badge(cloud.ghl.target === 'LIVE_GHL' ? 'LIVE GHL' : 'SIMULATED', cloud.ghl.target === 'LIVE_GHL' ? 'warn' : 'plain')} ${sw('Real buyers into GHL', cloud.ghl.pilotLeads === true)} ${sw('Assistant books real buyers', cloud.ghl.assistantRealWrites === true)}`;
}

function connectionText(lastVerification: Record<string, unknown> | null | undefined): string {
  const state = lastVerification?.['connection'];
  if (state === undefined || state === null) return badge(NOT_CHECKED, 'warn');
  return badge(wordFor(CONNECTION_WORDS, state), CONNECTION_TONE[String(state)] ?? 'bad');
}

/** A GHL id as stored, or "Not set". */
const idText = (value: unknown): string => (value ? `<code>${esc(value)}</code>` : 'Not set');

/** GHL's outcome for a past appointment: plain words with the GHL value, or the GHL value verbatim when it is new to us. */
function outcomeText(status: unknown): string {
  if (status === null || status === undefined || status === '') return 'Not read yet';
  const words = lookupWord(OUTCOME_WORDS, status);
  return words === undefined ? esc(status) : esc(`${words} (${String(status)})`);
}

/** A refusal in plain words, with a way back to the dealership's GHL page. The text is always one of the fixed words. */
function showGhlProblem(res: ServerResponse, who: Who, dealershipId: string, status: number, code: string): void {
  const text = GHL_ACTION_WORDS[code] ?? GHL_ACTION_WORDS['FAILED']!;
  const title = status === 403 ? 'Not allowed' : status === 409 ? 'Cannot do that right now' : status >= 500 ? 'GHL is not available' : 'Please check the form';
  showPage(res, who, title, `<p class="problem">${esc(text)}</p><p>${link(ghlPath(dealershipId), 'Back to the GHL status')}</p>`, status);
}

function listPage(cloud: Cloud, rows: Row[]): string {
  const body = rows.map((r) => {
    const linked = r['link_id'] !== null && r['link_id'] !== undefined;
    const open = Number(r['open_attention'] ?? 0);
    return [
      link(ghlPath(String(r['dealership_id'])), r['name']),
      linked ? `<code>${esc(r['ghl_location_id'])}</code>` : badge('No GHL location linked', 'warn'),
      linked ? connectionText(r['last_verification'] as Record<string, unknown> | null) : '—',
      linked ? esc(wordFor(WRITE_MODE_WORDS, r['write_mode'])) : '—',
      linked ? (open > 0 ? badge(`${open} need attention`, 'bad') : badge('Nothing open', 'good')) : '—',
    ];
  });
  return `<p>${targetLabel(cloud)}</p>
<p>Whether each dealership's GHL location works: open one to see its connection, configuration and operations.</p>
${table(['Dealership', 'GHL location', 'Connection', 'Write mode', 'Needs attention'], body, 'No dealerships yet.')}`;
}

function connectionSection(status: GhlStatus, link: LinkRow, credential: CredentialView | undefined): string {
  const c = status.connection!;
  const lastCheck = c.lastVerification;
  const rows: [string, string][] = [
    ['GHL location', `<code>${esc(c.locationId)}</code>`],
    ['Location name', c.name ? esc(c.name) : 'Not known yet: check the connection'],
    ['Location timezone', c.timezone ? esc(c.timezone) : '—'],
    ['Link', esc(wordFor(LINK_STATE_WORDS, c.state))],
    ['API connection', connectionText(lastCheck)],
    ['Last check', lastCheck ? `${fmtTime(lastCheck['checked_at'])} (${esc(lastCheck['target'] === 'LIVE_GHL' ? 'LIVE GHL' : 'SIMULATED')})` : '—'],
    ['Last successful check', link.verified_at ? fmtTime(link.verified_at) : 'Never'],
    [
      'API token',
      credential
        ? `Fingerprint <code>${esc(credential.fingerprint)}</code> · ${esc(wordFor(CREDENTIAL_STATE_WORDS, credential.state))}`
        : badge('No token saved', 'bad'),
    ],
    ['Token last checked with GHL', credential?.last_validated_at ? fmtTime(credential.last_validated_at) : '—'],
    ['Replace the token by', credential?.rotation_due_at ? fmtTime(credential.rotation_due_at) : '—'],
    [
      'Authentication errors',
      c.authErrors > 0
        ? `${badge(`${c.authErrors} open`, 'bad')}${credential?.last_auth_error ? ` Last: ${esc(credential.last_auth_error)}` : ''}`
        : badge('None', 'good'),
    ],
  ];
  return `<h2>Connection</h2>${facts(rows)}`;
}

function checklist(items: [boolean, string][]): string {
  return `<ul>${items.map(([done, label]) => `<li>${done ? 'Done' : 'Missing'}: ${esc(label)}</li>`).join('')}</ul>`;
}

function configurationSection(status: GhlStatus, link: LinkRow, credential: CredentialView | undefined): string {
  const cfg = status.configuration!;
  const missing = new Set(cfg.missing);
  const items: [boolean, string][] = [
    [true, REQUIRED_LINK],
    [credential?.state === 'ACTIVE', REQUIRED_TOKEN],
    ...Object.entries(REQUIRED_CONFIG_WORDS).map(([code, label]): [boolean, string] => [!missing.has(code), label]),
  ];
  // What the last check found in GHL itself (a mapped id that GHL does not have, a timezone that differs).
  const found = Array.isArray(status.connection?.lastVerification?.['missing'])
    ? (status.connection!.lastVerification!['missing'] as { code?: unknown; detail?: unknown }[]).filter((m) => lookupWord(CHECK_FINDING_WORDS, m?.code) !== undefined)
    : [];
  const findings = found.length
    ? `<p>The last check found:</p><ul>${found
        .map((m) => `<li>Problem: ${esc(wordFor(CHECK_FINDING_WORDS, m.code))}${m.detail ? ` <small>(${esc(m.detail)})</small>` : ''}</li>`)
        .join('')}</ul>`
    : '';
  const rows: [string, string][] = [
    ['Environment', esc(wordFor(ENVIRONMENT_WORDS, link.environment))],
    ['Write mode', esc(wordFor(WRITE_MODE_WORDS, link.write_mode))],
    ['Pipeline', idText(cfg.pipelineId)],
    ['New lead stage', idText(cfg.stages['newLead'])],
    ['Engaged stage', idText(cfg.stages['engaged'])],
    ['Appointment booked stage', idText(cfg.stages['appointmentBooked'])],
    ['Appointment completed stage', idText(cfg.stages['appointmentCompleted'])],
    ['Calendar', idText(cfg.calendarId)],
    ['Lead reference field', idText(cfg.leadRefFieldId)],
  ];
  return `<h2>Configuration</h2>${facts(rows)}<p>What this location needs before leads and bookings can go to GHL:</p>${checklist(items)}${findings}`;
}

function countsTable(map: Readonly<Record<string, string>>, counts: Record<string, number>, empty: string): string {
  const rows = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, n]) => [esc(wordFor(map, code)), esc(n)]);
  return table(['State', 'Count'], rows, empty);
}

const opCheck = (kind: unknown): string => OP_CHECK_WORDS[String(kind ?? '').split('_')[0] ?? ''] ?? 'The record in GHL that this operation names.';

const leadLink = (leadId: unknown): string => (leadId ? link(adminPath('leads', String(leadId)), 'Open lead') : 'Made-up test record');

function operationsSection(status: GhlStatus, appointments: Row[], ops: Row[], syncProblems: Row[]): string {
  const o = status.operations;
  const succeeded = o.leadSync['synced'] ?? 0;
  const failed = o.leadSync['failed'] ?? 0;
  const syncRows = syncProblems.map((r) => [
    leadLink(r['lead_id']),
    esc(wordFor(LEAD_SYNC_WORDS, String(r['status'] ?? '').toLowerCase())),
    r['last_error_code'] ? `<code>${esc(r['last_error_code'])}</code>` : '—',
    fmtTime(r['updated_at']),
  ]);
  const appointmentRows = appointments.map((a) => [
    fmtTime(a['slot_start']),
    esc(wordFor(BOOKING_WORDS, a['state'])),
    a['state'] === 'CLOSED' || a['verified_status'] ? outcomeText(a['verified_status']) : '—',
    a['changed_externally'] ? badge('Changed in GHL', 'warn') : '—',
    a['subject_kind'] === 'LEAD' ? leadLink(a['lead_id']) : 'Made-up test booking',
  ]);
  const opRows = ops.map((r) => [
    esc(wordFor(OP_KIND_WORDS, r['kind'])),
    `${esc(wordFor(OP_STATE_WORDS, r['state']))}${r['failure_reason'] ? ` <small>(${esc(r['failure_reason'])})</small>` : ''}`,
    esc(opCheck(r['kind'])),
    leadLink(r['lead_id']),
    fmtTime(r['updated_at']),
  ]);
  const attentionRows = status.attention.map((a) => {
    const words = ATTENTION_WORDS[a.reason];
    return [
      words ? esc(words.what) : `<code>${esc(a.reason)}</code>`,
      esc(a.summary),
      esc(words?.check ?? 'The GHL location this link uses.'),
      fmtTime(a.openedAt),
    ];
  });
  return `<h2>Operations</h2>
<p><strong>Lead syncs: ${esc(succeeded)} succeeded, ${esc(failed)} failed</strong> · ${esc(o.unknown)} unknown, ${esc(o.diverged)} diverged, ${esc(o.failed)} refused by GHL</p>
${countsTable(LEAD_SYNC_WORDS, o.leadSync, 'No leads were sent to GHL yet.')}
${syncRows.length ? `<p>Lead syncs that did not go through:</p>${table(['Lead', 'State', 'Error', 'Since'], syncRows, '')}` : ''}
<h3>Bookings</h3>
${countsTable(BOOKING_WORDS, o.bookings, 'No appointments were booked in GHL yet.')}
${table(['When', 'State', 'GHL outcome', 'Changed in GHL', 'For'], appointmentRows, 'No appointments yet.')}
<h3>Needs attention</h3>
${table(['What', 'Details', 'What to check in GHL', 'Since'], attentionRows, 'Nothing needs attention.')}
${table(['Operation', 'Why', 'What to check in GHL', 'Lead', 'Since'], opRows, 'No operation has an unknown or refused outcome.')}`;
}

function actionsSection(cloud: Cloud, who: Who, dealershipId: string, credential: CredentialView | undefined): string {
  if (!cloud.ghl) return '';
  const verify = `<h2>Check the connection</h2><p>Reads from GHL only; nothing is written there.</p>${postButton(ghlPath(dealershipId, 'verify'), 'Check the connection now', who.csrf)}`;
  if (!isAdmin(who.staff)) return `${verify}<h2>API token</h2><p>Only an admin can save or replace the API token.</p>`;
  const label = credential ? 'Replace the API token' : 'Save the API token';
  return `${verify}<h2>API token</h2>
<p>The token is checked with GHL before it is saved, then stored encrypted. Only its fingerprint is shown afterwards.</p>
<form method="post" action="${esc(ghlPath(dealershipId, 'token'))}">${csrfField(who.csrf)}
<label>Private integration token<input type="password" name="token" autocomplete="off" required minlength="10" maxlength="2000"></label>
<button type="submit">${esc(label)}</button></form>`;
}

async function detailPage(cloud: Cloud, who: Who, dealership: Row, notice: string): Promise<string> {
  const dealershipId = String(dealership['dealership_id']);
  const status = await getGhlStatus(cloud, who.staff, dealershipId);
  const link = await dealershipLink(cloud.db, { tenant_id: String(dealership['tenant_id']), dealership_id: dealershipId });
  const head = `${notice ? `<p class="callout">${esc(notice)}</p>` : ''}<p>${targetLabel(cloud)} · ${linkBack()}</p>`;
  if (!link || !status.connection || !status.configuration) {
    return `${head}<h2>Connection</h2><p>No GHL location is linked to this dealership yet.</p>
<h2>Configuration</h2>${checklist([[false, REQUIRED_LINK]])}<h2>Operations</h2><p>Nothing is sent to GHL without a linked location.</p>`;
  }
  const credential = (await credentialsOf(cloud.db, link)).find((c) => c.state !== 'REVOKED');
  const [appointments, ops, syncProblems] = [await appointmentsOf(cloud.db, link), await opsNeedingAttention(cloud.db, link), await leadSyncProblems(cloud.db, link)];
  const salespeople = salespeopleSection(cloud, who, dealershipId, link, await salespersonRows(cloud.db, link));
  return `${head}${connectionSection(status, link, credential)}${configurationSection(status, link, credential)}${salespeople}${operationsSection(status, appointments, ops, syncProblems)}${actionsSection(cloud, who, dealershipId, credential)}`;
}

const linkBack = () => link('/admin/ghl', 'All dealerships');

// ---- Salespeople and calendars (#362) ----

const salespersonPath = (dealershipId: string, accountId: string, ...rest: string[]) => ghlPath(dealershipId, 'salespeople', accountId, ...rest);

/** Whether real buyers of this account go into GHL and are booked, and why not: the platform wall, then the route. */
function admittedText(cloud: Cloud, r: SalespersonRow): string {
  if (r.platform === 'testmarket') return 'No: a testmarket account (made-up buyers only)';
  if (!cloud.ghl) return 'No: GHL is off for this cloud';
  if (cloud.ghl.pilotLeads !== true) return 'No: real buyers into GHL is off for this cloud';
  const door = platformWallAdmits(cloud, { platform: r.platform, account_id: r.account_id, account_status: r.status, facebook_posting: r.facebook_posting === true });
  if (door !== 'pilot') {
    if (r.status !== 'READY') return `No: the account is not ready (${wordFor(ACCOUNT_STATUS_WORDS, r.status)})`;
    if (r.facebook_posting !== true) return 'No: posting is switched off for this account';
    return 'No: not a Facebook Marketplace account';
  }
  if (!r.calendar_id) return 'No: no salesperson calendar is set';
  if (r.route_enabled !== true) return 'No: its salesperson calendar is turned off';
  if (!r.ghl_user_id) return 'No: no salesperson in GHL is chosen';
  return 'Yes: real buyers are synced and booked on this calendar';
}

/** What the last connection check said about this account's calendar. */
function lastCheckText(ghlLink: LinkRow, r: SalespersonRow): string {
  if (!r.calendar_id || r.route_enabled !== true) return '—';
  const routes = ghlLink.last_verification?.['routes'];
  const found = Array.isArray(routes) ? (routes as { account_id?: unknown; problems?: unknown }[]).find((x) => x?.account_id === r.account_id) : undefined;
  if (!found) return badge(NOT_CHECKED, 'warn');
  const problems = Array.isArray(found.problems) ? found.problems.map(String) : [];
  if (problems.length === 0) return badge('Passed', 'good');
  return problems.map((p) => badge(wordFor(ROUTE_PROBLEM_WORDS, p), p === 'NOT_CHECKED' ? 'warn' : 'bad')).join(' ');
}

function salespeopleSection(cloud: Cloud, who: Who, dealershipId: string, ghlLink: LinkRow, rows: SalespersonRow[]): string {
  const admin = isAdmin(who.staff);
  const body = rows.map((r) => {
    const set = Boolean(r.calendar_id);
    const salesperson = set
      ? `${esc(r.salesperson_name)}${r.ghl_user_id ? `<br><small>GHL user <code>${esc(r.ghl_user_id)}</code></small>` : '<br><small>No GHL user chosen</small>'}${r.route_enabled === true ? '' : ` ${badge('Turned off', 'warn')}`}`
      : 'Not set';
    const texts = r.notify_phone_e164 ? `${esc(maskPhone(r.notify_phone_e164))} · Consent: ${r.notify_consent_at ? 'yes' : 'no'}` : set ? 'No number' : '—';
    const actions = admin
      ? [
          link(salespersonPath(dealershipId, r.account_id), set ? 'Change' : 'Set'),
          set ? postButton(salespersonPath(dealershipId, r.account_id, r.route_enabled === true ? 'disable' : 'enable'), r.route_enabled === true ? 'Turn off' : 'Turn on', who.csrf) : '',
        ].join(' ')
      : '';
    return [
      `${esc(r.display_name)}<br><small><code>${esc(r.account_id)}</code></small>`,
      `${esc(wordFor(ACCOUNT_STATUS_WORDS, r.status))} · ${r.facebook_posting === true ? 'Posting on' : 'Posting off'}`,
      salesperson,
      set ? idText(r.calendar_id) : '—',
      set ? esc(`${r.appointment_minutes} minutes`) : '—',
      texts,
      lastCheckText(ghlLink, r),
      esc(admittedText(cloud, r)),
      actions,
    ];
  });
  const note = admin ? '' : "<p>Only an admin can change a salesperson's calendar.</p>";
  return `<h2>Salespeople and calendars</h2>
<p>Each Facebook account books its buyers on its own salesperson's calendar in GHL. A real buyer is booked only when the account has a calendar here that is on and names the salesperson in GHL.</p>
${table(['Facebook account', 'Account', 'Salesperson', 'Calendar in GHL', 'Appointment length', 'Booking texts', 'Last check', 'Real buyers', ''], body, 'This dealership has no accounts yet.')}${note}`;
}

/** A select of what GHL lists, the current value kept when GHL no longer lists it; a plain id field when GHL could not be asked. */
function choiceField(label: string, name: string, current: string | null, options: { id: string; name: string; note?: string }[] | null, opts: { required: boolean; none?: string; help: string }): string {
  if (options === null) {
    return `<label>${esc(label)}<input name="${esc(name)}" value="${esc(current ?? '')}" maxlength="100" pattern="[A-Za-z0-9_-]{1,100}"${opts.required ? ' required' : ''}></label><p><small>${esc(opts.help)}</small></p>`;
  }
  const list = current && !options.some((o) => o.id === current) ? [...options, { id: current, name: current, note: 'not listed by GHL' }] : options;
  const items = [
    ...(opts.none !== undefined ? [`<option value=""${current ? '' : ' selected'}>${esc(opts.none)}</option>`] : []),
    ...list.map((o) => `<option value="${esc(o.id)}"${o.id === current ? ' selected' : ''}>${esc(o.name)}${o.note ? esc(` (${o.note})`) : ''}</option>`),
  ];
  return `<label>${esc(label)}<select name="${esc(name)}"${opts.required ? ' required' : ''}>${items.join('')}</select></label>`;
}

async function salespersonForm(cloud: Cloud, who: Who, dealershipId: string, ghlLink: LinkRow, r: SalespersonRow): Promise<string> {
  const choices = await ghlRouteChoices(cloud, ghlLink);
  const calendars = choices.calendars?.map((c) => ({ id: c.id, name: c.name, ...(c.is_active ? {} : { note: 'turned off in GHL' }) })) ?? null;
  const asked = choices.calendars !== null || choices.users !== null;
  return `<p>${link(ghlPath(dealershipId), 'Back to the GHL status')}</p>
<p>Facebook account <strong>${esc(r.display_name)}</strong> (<code>${esc(r.account_id)}</code>). Its buyers are booked on this calendar, for this salesperson, for this long.${asked ? '' : ' GHL could not be asked for its calendars and users, so paste their ids from GHL.'}</p>
<form method="post" action="${esc(salespersonPath(dealershipId, r.account_id))}">${csrfField(who.csrf)}
<label>Salesperson's name<input name="salesperson_name" value="${esc(r.salesperson_name ?? '')}" required maxlength="120"></label>
${choiceField('Calendar in GHL', 'calendar_id', r.calendar_id, calendars, { required: true, help: 'The calendar id from GHL: Calendars, the calendar, its link or settings.' })}
${choiceField('Salesperson in GHL', 'ghl_user_id', r.ghl_user_id, choices.users, { required: false, none: 'Not chosen yet (real buyers are not booked)', help: 'The user id from GHL: Settings, My Staff. Leave empty if not known yet; real buyers are not booked without it.' })}
<label>Appointment length (minutes)<input type="number" name="appointment_minutes" min="5" max="480" step="1" value="${esc(r.appointment_minutes ?? 30)}" required></label>
<label>Mobile number for booking texts<input type="tel" name="notify_phone" autocomplete="off" maxlength="40" placeholder="${esc(r.notify_phone_e164 ? `Leave empty to keep ${maskPhone(r.notify_phone_e164)}` : '+1 512 555 0100')}"></label>
${r.notify_phone_e164 ? '<label><input type="checkbox" name="remove_phone" value="yes"> Remove the mobile number</label>' : ''}
<label><input type="checkbox" name="notify_consent" value="yes"${r.notify_consent_at ? ' checked' : ''}> The salesperson agreed to get booking texts on this number</label>
<button type="submit">Save</button></form>`;
}

/** The words for a refused route entry: the field the service named, never the value. */
function routeProblemCode(err: HttpError): string {
  const m = err.message;
  if (m.startsWith('salesperson_name')) return 'ROUTE_NAME';
  if (m.startsWith('calendar_id')) return 'ROUTE_CALENDAR';
  if (m.startsWith('ghl_user_id')) return 'ROUTE_USER';
  if (m.startsWith('appointment_minutes')) return 'ROUTE_MINUTES';
  if (m.startsWith('notify_phone')) return 'ROUTE_PHONE';
  if (m.startsWith('consent')) return 'ROUTE_CONSENT';
  return 'FAILED';
}

function registerSalespersonPages(kit: DashboardKit, cloud: Cloud): void {
  const context = async (ctx: { params: Record<string, string | undefined> }, s: Who, res: ServerResponse) => {
    const dealershipId = ctx.params['dealershipId'] ?? '';
    const current = await actionLink(cloud, s, res, dealershipId);
    if (!current) return null;
    const row = await salespersonRow(cloud.db, current, ctx.params['accountId'] ?? '');
    return { dealershipId, link: current, row };
  };

  kit.page('/admin/ghl/:dealershipId/salespeople/:accountId', async (ctx, s) => {
    const c = await context(ctx, s, ctx.res);
    if (!c) return;
    if (!isAdmin(s.staff)) return showGhlProblem(ctx.res, s, c.dealershipId, 403, 'ADMIN_ONLY_ROUTE');
    showPage(ctx.res, s, `Salesperson calendar: ${c.row.display_name}`, await salespersonForm(cloud, s, c.dealershipId, c.link, c.row));
  });

  kit.action('/admin/ghl/:dealershipId/salespeople/:accountId', async (ctx, s, form) => {
    const c = await context(ctx, s, ctx.res);
    if (!c) return;
    if (!isAdmin(s.staff)) return showGhlProblem(ctx.res, s, c.dealershipId, 403, 'ADMIN_ONLY_ROUTE');
    const typed = formText(form, 'notify_phone');
    const phone = formText(form, 'remove_phone') === 'yes' ? null : typed !== '' ? typed : c.row.notify_phone_e164;
    const minutesText = formText(form, 'appointment_minutes');
    try {
      await setSalespersonRoute(cloud, s.staff, c.link.link_id, c.row.account_id, {
        salesperson_name: formText(form, 'salesperson_name'),
        calendar_id: formText(form, 'calendar_id'),
        ghl_user_id: formText(form, 'ghl_user_id') || null,
        appointment_minutes: minutesText === '' ? undefined : /^[0-9]{1,4}$/.test(minutesText) ? Number(minutesText) : Number.NaN,
        notify_phone_e164: phone,
        notify_consent: formText(form, 'notify_consent') === 'yes',
        // Saving keeps a turned-off calendar off: turning it on is its own button.
        enabled: c.row.route_enabled ?? true,
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) throw err;
      if (err instanceof HttpError && err.status === 400) return showGhlProblem(ctx.res, s, c.dealershipId, 400, routeProblemCode(err));
      const r = refusal(err);
      return showGhlProblem(ctx.res, s, c.dealershipId, r.status, r.code);
    }
    redirect(ctx.res, `${ghlPath(c.dealershipId)}?route=saved`);
  });

  for (const [verb, enabled] of [['disable', false], ['enable', true]] as const) {
    kit.action(`/admin/ghl/:dealershipId/salespeople/:accountId/${verb}`, async (ctx, s) => {
      const c = await context(ctx, s, ctx.res);
      if (!c) return;
      if (!isAdmin(s.staff)) return showGhlProblem(ctx.res, s, c.dealershipId, 403, 'ADMIN_ONLY_ROUTE');
      try {
        await setSalespersonRouteEnabled(cloud, s.staff, c.link.link_id, c.row.account_id, enabled);
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw err;
        const r = refusal(err);
        return showGhlProblem(ctx.res, s, c.dealershipId, r.status, r.code);
      }
      redirect(ctx.res, `${ghlPath(c.dealershipId)}?route=${enabled ? 'on' : 'off'}`);
    });
  }
}

/** The dealership's current link for an action, or a plain refusal. */
async function actionLink(cloud: Cloud, who: Who, res: ServerResponse, dealershipId: string): Promise<LinkRow | null> {
  const dealership = await ghlDealership(cloud, who.staff, dealershipId);
  const current = await dealershipLink(cloud.db, { tenant_id: String(dealership['tenant_id']), dealership_id: dealershipId });
  if (!current) showGhlProblem(res, who, dealershipId, 409, 'NO_LINK');
  return current;
}

/** The status and fixed-words code of a refusal; anything that is not an HttpError is a failure with no detail. */
function refusal(err: unknown): { status: number; code: string } {
  if (err instanceof HttpError) return { status: err.status, code: Object.hasOwn(GHL_ACTION_WORDS, err.code) ? err.code : 'FAILED' };
  return { status: 500, code: 'FAILED' };
}

export function registerGhlPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/ghl', async (ctx, s) => {
    showPage(ctx.res, s, 'GHL', listPage(cloud, await ghlOverview(cloud, s.staff)));
  });

  kit.page('/admin/ghl/:dealershipId', async (ctx, s) => {
    const dealership = await ghlDealership(cloud, s.staff, ctx.params['dealershipId'] ?? '');
    const routeNotice = ROUTE_NOTICES[ctx.url.searchParams.get('route') ?? ''] ?? '';
    const notice = ctx.url.searchParams.get('saved') === '1' ? SAVED_TOKEN : ctx.url.searchParams.get('checked') === '1' ? CHECKED_NOW : routeNotice;
    showPage(ctx.res, s, `GHL: ${String(dealership['name'])}`, await detailPage(cloud, s, dealership, notice));
  });

  registerSalespersonPages(kit, cloud);

  // Read-only towards GHL: verifyLink sends GET requests only, then stores its verdict and audits it.
  kit.action('/admin/ghl/:dealershipId/verify', async (ctx, s) => {
    const dealershipId = ctx.params['dealershipId'] ?? '';
    const current = await actionLink(cloud, s, ctx.res, dealershipId);
    if (!current) return;
    try {
      await verifyLink(cloud, s.staff, current.link_id);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) throw err;
      const r = refusal(err);
      return showGhlProblem(ctx.res, s, dealershipId, r.status, r.code);
    }
    redirect(ctx.res, `${ghlPath(dealershipId)}?checked=1`);
  });

  // The token is read once from the form and handed to setCredential; it is never echoed, whatever happens.
  kit.action('/admin/ghl/:dealershipId/token', async (ctx, s, form) => {
    const dealershipId = ctx.params['dealershipId'] ?? '';
    const current = await actionLink(cloud, s, ctx.res, dealershipId);
    if (!current) return;
    if (!isAdmin(s.staff)) return showGhlProblem(ctx.res, s, dealershipId, 403, 'ADMIN_ONLY');
    const raw = form.get('token');
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!isWellFormedToken(value)) return showGhlProblem(ctx.res, s, dealershipId, 400, 'MALFORMED');
    try {
      await setCredential(cloud, s.staff, current.link_id, new AccessToken(value));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) throw err;
      const r = refusal(err);
      return showGhlProblem(ctx.res, s, dealershipId, r.status, r.code);
    }
    redirect(ctx.res, `${ghlPath(dealershipId)}?saved=1`);
  });
}
