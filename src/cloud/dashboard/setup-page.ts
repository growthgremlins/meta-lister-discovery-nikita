import { HttpError, redirect } from '../../shared/http.js';
import { FACEBOOK_BASE_URL, FACEBOOK_GROUPS_URL_PREFIX } from '../../shared/protocol.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { addFacebookGroup, listFacebookGroups, removeFacebookGroup, type FacebookGroupView } from '../services/facebook-groups.js';
import { FACEBOOK_PLATFORM } from '../services/facebook-posting.js';
import { localDate } from '../services/jobs.js';
import { getAccountCities, setAccountCities } from '../services/account-locations.js';
import { AUTHORIZED_BY_MAX, addSalespersonAccount, setAccountRemoved } from '../services/onboarding.js';
import { BOX_ONLINE_SECONDS, rampLimit, startWarmUp, warmUpBlockers, warmUpPhase, type PolicyKind, type WarmUpBlocker, type WarmUpPhase } from '../services/pilot-policy.js';
import { isReplyMode, READ_MARKING_NOTE, REPLY_MODE_LABELS, REPLY_MODES } from '../services/reply-drafts.js';
import { AUTHORIZED_BY_LINK_MAX, remoteSignInFor } from '../services/sign-in-links.js';
import { setStoreReady } from '../services/store-ready.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { originsPath } from './dealerships-page.js';
import { connectionBadge } from './devices-page.js';
import { formText, type DashboardKit, type DashboardSession } from './kit.js';
import { adminPath, csrfField, esc, externalLink, fmtTime, HOME_PATH, isAdmin, link, numberText, postButton, showPage, showProblem, table } from './layout.js';
import { listDevices, tenantScope } from './queries.js';
import { RUN_STATE_WORDS, SOURCE_STATUS_WORDS } from './inventory-words.js';
import { isDraft, newSourcePath } from './sources-page.js';
import {
  ACCOUNT_STATUS_WORDS,
  GROUPS_STEP_NOTE,
  GROUP_NEEDS_PERSON_TEXT,
  PHASE_1_BROWSE_LINE,
  PHASE_1_TITLE,
  PLATFORM_WORDS,
  warmUpLabel,
  wordFor,
} from './words.js';

// The dealership setup page (task dsh-dealership-setup-page, owner decision D47): one checklist per dealership, from
// adding it to Start warm-up, so a dealership is set up from the dashboard alone. Every state comes from the stored
// rows through tenant-scoped queries; another tenant's dealership answers 404. Start warm-up is one POST that runs
// pilot-policy.ts startWarmUp (platform admins only), and its readiness list is the same warmUpBlockers the server
// refuses with. No script: plain forms with the CSRF field, readable at 390 px. Nothing here opens O01/O02.

export const SETUP_STEPS = ['dealership', 'box', 'inventory', 'salespeople', 'warm-up'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export interface SetupSummary {
  dealership_id: string;
  tenant_id: string;
  name: string;
  timezone: string | null;
  vehicles: number;
  /** Hidden from the dashboard's lists (its pages still open by their address). */
  hidden: boolean;
  steps: Record<SetupStep, boolean>;
}

const MISSING_WORDS: Readonly<Record<WarmUpBlocker, string>> = {
  NOT_FACEBOOK: 'Warm-up is for Facebook Marketplace accounts only',
  ACCOUNT_PAUSED: 'The account is paused',
  NOT_SIGNED_IN: 'The salesperson has not signed in yet',
  IDENTITY_HOLD: 'Facebook asks the salesperson to confirm who they are',
  BOX_OFFLINE: 'The box is offline',
  NO_CITY: 'No city is set',
  STORE_NOT_CONFIRMED: 'Store not confirmed: tick the box below once the Store licence key is entered and “Choose photos before filling” is off',
  NO_INVENTORY: 'The dealership has no inventory feed with vehicles',
  SERVER_OFF: 'Automatic posting is switched off on the server',
};

const DONE_WORDS: Readonly<Record<string, string>> = {
  'warm-up': 'Warm-up started. The account now posts on its own within its warm-up limits.',
  salesperson: 'Salesperson added. Next: the salesperson signs in on the box.',
  replies: 'Saved. Replies now work that way for this salesperson.',
  city: 'City saved.',
  store: 'Store check saved.',
  removed: 'Account removed. It can be restored from Advanced, Accounts.',
};

const setupPath = (dealershipId: string, ...rest: string[]) => adminPath('dealerships', dealershipId, 'setup', ...rest);

/**
 * The checklist state of every dealership the caller may see (or of one): the dealership has a name and a time zone; an
 * ACTIVE box checked in within BOX_ONLINE_SECONDS; an ACTIVE inventory source and vehicles in stock; at least one
 * salesperson account that is not paused and every such account signed in (READY); every Facebook account that is not
 * paused has started its warm-up (posting on and the policy UNATTENDED). Shared with the Overview.
 */
export async function setupSummaries(cloud: Cloud, staff: StaffPrincipal, dealershipId: string | null = null): Promise<SetupSummary[]> {
  const rows = await cloud.db.query(
    `SELECT d.dealership_id, d.tenant_id, d.name, d.timezone, d.hidden_at,
       EXISTS (SELECT 1 FROM devices v WHERE v.dealership_id = d.dealership_id AND v.status = 'ACTIVE' AND v.last_seen_at IS NOT NULL
                 AND EXTRACT(EPOCH FROM (now() - v.last_seen_at)) <= $3) AS box_online,
       EXISTS (SELECT 1 FROM inventory_sources s WHERE s.dealership_id = d.dealership_id AND s.status = 'ACTIVE') AS has_source,
       (SELECT count(*) FROM vehicles x WHERE x.dealership_id = d.dealership_id AND x.status = 'IN_STOCK')::int AS vehicles,
       (SELECT count(*) FROM accounts a WHERE a.dealership_id = d.dealership_id AND a.status <> 'DISABLED')::int AS accounts_on,
       (SELECT count(*) FROM accounts a WHERE a.dealership_id = d.dealership_id AND a.status = 'READY')::int AS accounts_ready,
       (SELECT count(*) FROM accounts a WHERE a.dealership_id = d.dealership_id AND a.status <> 'DISABLED' AND a.platform = '${FACEBOOK_PLATFORM}')::int AS facebook_on,
       (SELECT count(*) FROM accounts a
          JOIN facebook_posting f ON f.account_id = a.account_id AND f.enabled
          JOIN pilot_policies p ON p.account_id = a.account_id AND p.mode = 'UNATTENDED'
        WHERE a.dealership_id = d.dealership_id AND a.status <> 'DISABLED' AND a.platform = '${FACEBOOK_PLATFORM}')::int AS facebook_started
     FROM dealerships d
     WHERE ($1::text IS NULL OR d.tenant_id = $1) AND ($2::text IS NULL OR d.dealership_id = $2)
     ORDER BY d.created_at, d.dealership_id`,
    [tenantScope(staff), dealershipId, BOX_ONLINE_SECONDS],
  );
  return rows.map((r) => {
    const vehicles = Number(r['vehicles']);
    const accountsOn = Number(r['accounts_on']);
    const facebookOn = Number(r['facebook_on']);
    return {
      dealership_id: String(r['dealership_id']),
      tenant_id: String(r['tenant_id']),
      name: String(r['name']),
      timezone: (r['timezone'] ?? null) as string | null,
      vehicles,
      hidden: Boolean(r['hidden_at']),
      steps: {
        dealership: Boolean(String(r['name'] ?? '').trim() && String(r['timezone'] ?? '').trim()),
        box: Boolean(r['box_online']),
        inventory: Boolean(r['has_source']) && vehicles > 0,
        salespeople: accountsOn > 0 && Number(r['accounts_ready']) === accountsOn,
        'warm-up': facebookOn > 0 && Number(r['facebook_started']) === facebookOn,
      },
    };
  });
}

/** True when at least one step of the checklist is still to do. */
export const setupUnfinished = (summary: SetupSummary): boolean => SETUP_STEPS.some((step) => !summary.steps[step]);

/** The dealership, or 404 when it does not exist or belongs to another tenant. */
async function loadDealership(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await cloud.db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  return dealership;
}

function stepHeading(number: number, step: SetupStep | 'groups' | 'replies', title: string, done: boolean): string {
  return `<h2 id="step-${esc(step)}">${number}. ${esc(title)} <span class="badge ${done ? 'good' : 'warn'}" data-step-status="${esc(step)}">${done ? 'Done' : 'To do'}</span></h2>`;
}

const plural = (n: number, one: string, many: string) => `${numberText(n)} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------------------------------------------
// The steps.

function dealershipStep(dealership: Row, done: boolean): string {
  return `<section data-step="dealership">${stepHeading(1, 'dealership', 'Dealership', done)}
<div class="scroll"><table class="facts"><tbody>
<tr><th>Name</th><td>${esc(dealership['name'])}</td></tr>
<tr><th>Time zone</th><td>${esc(dealership['timezone'] ?? '—')}</td></tr>
</tbody></table></div>
<p><small>Posting hours and the warm-up days follow this time zone.</small></p></section>`;
}

function boxStep(dealership: Row, devices: Row[], done: boolean, s: DashboardSession): string {
  const id = String(dealership['dealership_id']);
  const rows = devices.map((d) => [
    `<span data-box="${esc(d['device_id'])}">${esc(d['name'])}</span><br><small>${esc(d['device_id'])}</small>`,
    connectionBadge(d),
    fmtTime(d['last_seen_at']),
  ]);
  const boxes = devices.length > 0 ? table(['Box', 'Status', 'Last check-in'], rows, '') : '<p>No box is paired with this dealership yet.</p>';
  const pairing =
    devices.length > 0
      ? ''
      : isAdmin(s.staff)
        ? `<form method="post" action="/admin/devices/pairing-code" data-testid="make-pairing-code">${csrfField(s.csrf)}<input type="hidden" name="dealership_id" value="${esc(id)}">
<label>Name for the box <input name="device_name" maxlength="80" required></label>
<button type="submit">Make a pairing code</button></form>
<p><small>The code is entered on the box during box prep. It works once and stops working after a few minutes.</small></p>`
        : '<p>An admin makes the pairing code here; it is entered on the box during box prep.</p>';
  return `<section data-step="box">${stepHeading(2, 'box', 'Box', done)}
<p>A box is online when it checked in during the last ${esc(BOX_ONLINE_SECONDS)} seconds.</p>${boxes}${pairing}</section>`;
}

function inventoryStep(dealershipId: string, sources: Row[], vehicles: number, done: boolean): string {
  const rows = sources.map((src) => {
    const run = src['run_state']
      ? `${esc(wordFor(RUN_STATE_WORDS, src['run_state']))}${src['run_finished_at'] ? `<br><small>Finished ${fmtTime(src['run_finished_at'])}</small>` : ''}`
      : 'Not read yet';
    const through = src['collector'] === 'BOX' ? `The box${src['collector_device_name'] ? ` "${String(src['collector_device_name'])}"` : ' (none assigned)'}` : 'The cloud';
    return [
      `${link(adminPath('inventory', 'sources', String(src['source_id'])), src['name'])}<br><small>${esc(src['base_url'])}</small>`,
      esc(through),
      esc(isDraft(src, Number(src['run_count'])) ? 'Draft: test the website, then activate it' : wordFor(SOURCE_STATUS_WORDS, src['status'])),
      run,
    ];
  });
  return `<section data-step="inventory">${stepHeading(3, 'inventory', 'Inventory', done)}
${table(['Source', 'Read through', 'Status', 'Last read'], rows, 'No inventory source yet.')}
<p>Vehicles in stock: <strong data-testid="vehicle-count">${numberText(vehicles)}</strong></p>
<p>${link(newSourcePath(dealershipId), 'Add an inventory source')} · ${link(originsPath(dealershipId), "Website addresses this dealership's box may open")}</p>
<p><small>Open a source to test its website, activate it, start a read and see what it read.</small></p></section>`;
}

// ---------------------------------------------------------------------------------------------------------------
// The dealership's Facebook groups (task dsh-phase1-groups, D49). An optional step: it never blocks Start warm-up and is
// not part of the checklist the Overview counts. Adding and removing go through facebook-groups.ts (admins only, audited).

const groupLabel = (g: FacebookGroupView): string => g.name ?? g.url;

function groupsStep(dealershipId: string, groups: FacebookGroupView[], salespeople: number, s: DashboardSession): string {
  const active = groups.filter((g) => g.active);
  const admin = isAdmin(s.staff);
  const rows = active.map((g) => {
    const joined = g.joins.filter((j) => j.state === 'JOINED').length;
    const cells = [
      `<span data-group="${esc(g.group_id)}">${externalLink(g.url, groupLabel(g))}</span>${g.name ? `<br><small>${esc(g.url)}</small>` : ''}`,
      `${esc(joined)} of ${esc(salespeople)} ${salespeople === 1 ? 'salesperson' : 'salespeople'} joined`,
    ];
    if (admin) cells.push(postButton(setupPath(dealershipId, 'groups', g.group_id, 'remove'), 'Remove', s.csrf));
    return cells;
  });
  const form = admin
    ? `<h3>Add group</h3><form method="post" action="${esc(setupPath(dealershipId, 'groups'))}">${csrfField(s.csrf)}
<label>Facebook group link <input name="url" type="url" maxlength="400" placeholder="${esc(FACEBOOK_GROUPS_URL_PREFIX)}..." required></label>
<label>Name (optional) <input name="name" maxlength="120"></label>
<button type="submit">Add group</button></form>`
    : '<p><small>Only an admin can add or remove groups.</small></p>';
  return `<section data-step="groups">${stepHeading(4, 'groups', 'Facebook groups', active.length > 0)}
${table(['Group', 'Joined', ...(admin ? [''] : [])], rows, 'No group is listed yet.')}
<p><small>${esc(GROUPS_STEP_NOTE)}</small></p>${form}</section>`;
}

/** What Phase 1 shows about the dealership: its active groups and, per account, the saves done on the local day. */
export interface Phase1Progress {
  groups: FacebookGroupView[];
  saved: Map<string, number>;
}

/** The saves each account of the dealership has finished on the dealership's local day (SAVE_LISTING operations that are DONE). */
async function savesDoneToday(cloud: Cloud, tenantId: string, dealershipId: string, timezone: string, now: Date): Promise<Map<string, number>> {
  const day = localDate(now, timezone);
  const rows = await cloud.db.query(
    "SELECT account_id, operation_key FROM business_operations WHERE tenant_id = $1 AND dealership_id = $2 AND kind = 'SAVE_LISTING' AND state = 'DONE' AND operation_key LIKE $3",
    [tenantId, dealershipId, `save_listing:%:${day}:%`],
  );
  const counts = new Map<string, number>();
  for (const r of rows) {
    const id = String(r['account_id']);
    if (String(r['operation_key']).startsWith(`save_listing:${id}:${day}:`)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** The Phase 1 progress of one dealership: groups through the tenant-checked service, saves from the ledger. */
export async function phaseOneProgress(
  cloud: Cloud,
  staff: StaffPrincipal,
  dealership: { tenantId: string; dealershipId: string; timezone: string },
  now: Date,
): Promise<Phase1Progress> {
  const groups = (await listFacebookGroups(cloud, staff, dealership.dealershipId)).filter((g) => g.active);
  return { groups, saved: await savesDoneToday(cloud, dealership.tenantId, dealership.dealershipId, dealership.timezone, now) };
}

/** The saves-of-today limit of a ramp on a ramp day: 0 when saves are not allowed for the account. */
export function savesLimit(allowedKinds: unknown, ramp: unknown, day: number): number {
  if (!Array.isArray(allowedKinds) || !allowedKinds.includes('SAVE_LISTING') || !Array.isArray(ramp)) return 0;
  return rampLimit(ramp as Partial<Record<PolicyKind, number>>[], day, 'SAVE_LISTING');
}

/**
 * "Saved today: 1 of 2", "Groups: 2 joined, 1 waiting for the group's approval, 1 needs a person" and, for each group
 * that needs a person, its link, what to do and the salesperson's browser page (where an admin takes control).
 */
export function phaseOneProgressBlock(accountId: string, limit: number, progress: Phase1Progress): string {
  const stateOf = (g: FacebookGroupView) => g.joins.find((j) => j.account_id === accountId)?.state;
  const count = (state: string) => progress.groups.filter((g) => stateOf(g) === state).length;
  const needs = progress.groups.filter((g) => stateOf(g) === 'NEEDS_PERSON');
  const parts = [
    count('JOINED') > 0 ? `${count('JOINED')} joined` : '',
    count('REQUESTED') > 0 ? `${count('REQUESTED')} waiting for the group's approval` : '',
    needs.length > 0 ? `${needs.length} ${needs.length === 1 ? 'needs' : 'need'} a person` : '',
    count('NOT_AVAILABLE') > 0 ? `${count('NOT_AVAILABLE')} not available` : '',
  ].filter(Boolean);
  const list =
    needs.length > 0
      ? `<ul>${needs
          .map((g) => `<li>${externalLink(g.url, groupLabel(g))}: ${esc(GROUP_NEEDS_PERSON_TEXT)}. ${link(adminPath('browsers', accountId), "Open the salesperson's browser")}</li>`)
          .join('')}</ul>`
      : '';
  return `<div class="phase-1-progress" data-phase-1-progress="${esc(accountId)}"><small>Saved today: ${esc(progress.saved.get(accountId) ?? 0)} of ${esc(limit)}<br>Groups: ${esc(parts.length > 0 ? parts.join(', ') : 'none joined yet')}</small>${list}</div>`;
}

/** Signed in: READY, not on an identity hold. */
function signedInCell(account: Row): string {
  if (account['status'] === 'READY') return '<span data-signed-in="yes">Signed in</span>';
  const why =
    account['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED'
      ? 'Identity hold: Facebook asks them to confirm who they are'
      : wordFor(ACCOUNT_STATUS_WORDS, account['status']);
  return `<span data-signed-in="no">Not signed in</span><br><small>${esc(why)}</small>`;
}

/** The D48 warm-up phase of a started account (task dsh-warmup-phases); null when it is off or supervised. */
function accountPhase(account: Row, timezone: string, now: Date): WarmUpPhase | null {
  if (!account['posting_on'] || account['policy_mode'] !== 'UNATTENDED' || !account['activated_at']) return null;
  const ramp = Array.isArray(account['daily_ramp']) ? (account['daily_ramp'] as Partial<Record<PolicyKind, number>>[]) : [];
  const gaps = Array.isArray(account['create_gap_minutes']) ? (account['create_gap_minutes'] as unknown[]).map(Number) : [];
  return warmUpPhase({ daily_ramp: ramp, create_gap_minutes: gaps, activated_at: new Date(account['activated_at'] as string).toISOString(), time_zone: timezone }, now);
}

/** Off / Supervised / Warm-up Phase p of 4 (day d) / Warm-up done / Custom limits. */
export function postingMode(account: Row, timezone: string, now: Date): { code: string; text: string } {
  if (!account['posting_on']) return { code: 'OFF', text: 'Off' };
  const phase = accountPhase(account, timezone, now);
  if (!phase) return { code: 'SUPERVISED', text: 'Supervised' };
  return warmUpLabel(phase, Array.isArray(account['daily_ramp']) ? (account['daily_ramp'] as Partial<Record<PolicyKind, number>>[]) : []);
}

/**
 * What the box does in Phase 1 (D49). `accountId` is the account in Phase 1, or '' for the general box next to Start
 * warm-up. No h2, so the page's step headings stay as they are.
 */
export function phaseOneBox(accountId: string): string {
  return `<div class="callout" data-testid="phase-1-box" data-phase-1-account="${esc(accountId)}"><p>${esc(PHASE_1_TITLE)}</p>
<p><small>${esc(PHASE_1_BROWSE_LINE)}</small></p></div>`;
}

const warmUpStarted = (account: Row) => Boolean(account['posting_on']) && account['policy_mode'] === 'UNATTENDED';

function remoteLinkForm(account: Row, s: DashboardSession, remoteOn: boolean): string {
  if (!remoteOn || account['status'] !== 'ENROLLING' || !isAdmin(s.staff)) return '';
  return `<form method="post" action="${esc(adminPath('accounts', String(account['account_id']), 'remote-sign-in-link'))}">${csrfField(s.csrf)}
<label>Authorized by <input name="authorized_by" maxlength="${AUTHORIZED_BY_LINK_MAX}" required></label>
<button type="submit">Copy sign-in link</button></form>`;
}

function salespeopleStep(dealership: Row, accounts: Row[], devices: Row[], done: boolean, s: DashboardSession, remoteOn: boolean, now: Date, progress: Phase1Progress): string {
  const timezone = String(dealership['timezone'] ?? 'UTC');
  const dealershipId = String(dealership['dealership_id']);
  const rows = accounts.map((a) => {
    const id = String(a['account_id']);
    const mode = postingMode(a, timezone, now);
    const facebook = a['platform'] === FACEBOOK_PLATFORM;
    const phase = accountPhase(a, timezone, now);
    const phaseOne = phase?.phase === 1 ? phaseOneProgressBlock(id, savesLimit(a['allowed_kinds'], a['daily_ramp'], phase.ramp_day), progress) : '';
    return [
      `<span data-account="${esc(id)}">${esc(a['display_name'])}</span><br><small>${esc(id)}</small>${phaseOne}`,
      esc(wordFor(PLATFORM_WORDS, a['platform'])),
      esc(a['device_name'] ?? a['device_id']),
      signedInCell(a),
      facebook ? (a['posting_on'] ? 'On' : 'Off') : '—',
      `<span data-posting-mode="${esc(mode.code)}">${esc(mode.text)}</span>`,
      Number(a['city_count']) === 0 ? 'No city' : plural(Number(a['city_count']), 'city', 'cities'),
      // The posting page opens only once posting is on (after Start warm-up); before that the link was a dead end.
      `${facebook && a['posting_on'] ? link(adminPath('accounts', id, 'posting'), 'Posting settings') : ''}${remoteLinkForm(a, s, remoteOn)}${
        a['status'] === 'DISABLED' && isAdmin(s.staff) ? `<form method="post" action="${esc(setupPath(dealershipId, 'accounts', id, 'remove'))}" class="inline" data-remove-account="${esc(id)}">${csrfField(s.csrf)}<button type="submit">Remove</button></form>` : ''
      }`,
    ];
  });
  return `<section data-step="salespeople">${stepHeading(5, 'salespeople', 'Salespeople', done)}
${table(['Salesperson', 'Platform', 'Box', 'Signed in', 'Facebook posting', 'Posting mode', 'Cities', 'Next'], rows, 'No salesperson accounts yet.')}
<p><small>The city is set in the Start warm-up step. "Posting settings" (hours and limits) appears once the warm-up is started. An account that is turned off can be removed; it comes back from Advanced, Accounts. While a sign-in is open, an admin can make a one-time sign-in link for the salesperson.</small></p>
<h3>Add salesperson</h3>${addSalespersonForm(dealership, devices, s)}</section>`;
}

function addSalespersonForm(dealership: Row, devices: Row[], s: DashboardSession): string {
  const working = devices.filter((d) => d['status'] === 'ACTIVE');
  if (working.length === 0) return '<p>Pair a box first (step 2): a salesperson account lives on one box.</p>';
  const boxes = working.map((d) => `<option value="${esc(d['device_id'])}">${esc(d['name'])}</option>`).join('');
  const testmarket = s.staff.role === 'platform_admin' ? '<option value="testmarket">Test marketplace (testing only)</option>' : '';
  return `<form method="post" action="${esc(setupPath(String(dealership['dealership_id']), 'add-salesperson'))}">${csrfField(s.csrf)}
<p>Dealership: <strong>${esc(dealership['name'])}</strong></p>
<label>Box <select name="device_id">${boxes}</select></label>
<label>Salesperson name <input name="display_name" maxlength="120" required></label>
<label>Platform <select name="platform"><option value="facebook_marketplace" selected>${esc(wordFor(PLATFORM_WORDS, FACEBOOK_PLATFORM))}</option>${testmarket}</select></label>
<label>Facebook username (the name in their profile address) <input name="handle" maxlength="120"></label>
${s.staff.role === 'platform_admin' ? '<label>Test marketplace web address (test marketplace only) <input name="base_url" maxlength="500"></label>' : ''}
<label>Authorized by (who said yes, their role and the date) <input name="authorized_by" maxlength="${AUTHORIZED_BY_MAX}" required></label>
<button type="submit">Add salesperson</button></form>`;
}

/** The one place that fixes a missing item, as a link next to it (no dead ends); '' when nothing on the dashboard fixes it. */
function missingFix(code: WarmUpBlocker, dealershipId: string): string {
  const to = (href: string, text: string) => ` <a class="btn" data-fix="${esc(code)}" href="${esc(href)}">${esc(text)}</a>`;
  switch (code) {
    case 'NO_CITY':
      return ''; // the city form is right under the list (cityForm)
    case 'NOT_SIGNED_IN':
    case 'IDENTITY_HOLD':
      return to(`${setupPath(dealershipId)}?open=salespeople#step-salespeople`, 'Go to sign-in');
    case 'BOX_OFFLINE':
      return to(`${setupPath(dealershipId)}?open=box#step-box`, 'See the box');
    case 'NO_INVENTORY':
      return to(`${setupPath(dealershipId)}?open=inventory#step-inventory`, 'Connect the website');
    case 'ACCOUNT_PAUSED':
      return ' Use "Turn the account back on" below.';
    default:
      return '';
  }
}

/** The city this person's cars are listed in, typed right where it is missing (it used to need the posting page, which only opens after the warm-up is started). */
function cityForm(dealershipId: string, accountId: string, s: DashboardSession): string {
  return `<form method="post" action="${esc(setupPath(dealershipId, 'accounts', accountId, 'city'))}" data-city-form="${esc(accountId)}">${csrfField(s.csrf)}
<label>City to list this person's cars in <input name="city" maxlength="80" required placeholder="Fairview, TX"></label>
<button type="submit" class="primary">Save city</button></form>`;
}

/**
 * The Store tick (#424, owner decision D96): staff confirm in the salesperson's browser on the box that the Store licence
 * key is entered and "Choose photos before filling" is off. Ticked or cleared here; Start warm-up waits for it. It
 * counts only for the box the account is on now (store-ready.ts).
 */
function storeForm(dealershipId: string, account: Row, s: DashboardSession): string {
  const id = String(account['account_id']);
  const ticked = Boolean(account['store_ready']);
  const by = ticked ? `<p><small>Ticked by ${esc(account['store_changed_by_email'] ?? 'a staff member')}, ${esc(fmtTime(account['store_changed_at']))}.</small></p>` : '';
  return `<form method="post" action="${esc(setupPath(dealershipId, 'accounts', id, 'store-ready'))}" data-store-form="${esc(id)}">${csrfField(s.csrf)}
<label><input type="checkbox" name="store_ready" value="yes"${ticked ? ' checked' : ''}> The Store licence key is entered and “Choose photos before filling” is off in this salesperson&#39;s browser on the box</label>
${by}<button type="submit">Save Store check</button></form>`;
}

function warmUpStep(dealership: Row, accounts: Row[], blockers: Map<string, WarmUpBlocker[]>, done: boolean, s: DashboardSession, now: Date): string {
  const dealershipId = String(dealership['dealership_id']);
  const timezone = String(dealership['timezone'] ?? 'UTC');
  const platformAdmin = s.staff.role === 'platform_admin';
  const facebook = accounts.filter((a) => a['platform'] === FACEBOOK_PLATFORM);
  const blocks = facebook.map((a) => {
    const id = String(a['account_id']);
    const name = `<strong>${esc(a['display_name'])}</strong>`;
    const pause =
      a['status'] === 'DISABLED'
        ? postButton(adminPath('accounts', id, 'enable'), 'Turn the account back on', s.csrf)
        : postButton(adminPath('accounts', id, 'disable'), 'Pause the account', s.csrf);
    if (warmUpStarted(a)) {
      const back = isAdmin(s.staff)
        ? // Tucked away: right under "warm-up started" it read like the next step and was pressed by accident (owner, 2026-12-03).
          `<p>Nothing more to do here. It posts by itself in the posting windows.</p><details data-stop-posting="${esc(id)}"><summary>Stop automatic posting</summary><p>This turns automatic posting off for this person. Every listing then waits for an approval until a Dreidas admin starts it again.</p><form method="post" action="${esc(adminPath('accounts', id, 'posting', 'unattended-off'))}">${csrfField(s.csrf)}
<label>Reason <input name="reason" maxlength="300" required></label>
<button type="submit">Stop automatic posting</button></form>${pause}</details>`
        : '';
      const inPhaseOne = accountPhase(a, timezone, now)?.phase === 1;
      return `<div class="callout" data-warm-up="${esc(id)}"><p>${name}: warm-up started.</p>${inPhaseOne ? phaseOneBox(id) : ''}${back || pause}</div>`;
    }
    const missing = blockers.get(id) ?? [];
    const list =
      missing.length > 0
        ? `<p>Still missing:</p><ul>${missing.map((code) => `<li data-missing="${esc(id)}:${esc(code)}">${esc(MISSING_WORDS[code])}${missingFix(code, dealershipId)}</li>`).join('')}</ul>`
        : '<p>Ready to start.</p>';
    const city = missing.includes('NO_CITY') && isAdmin(s.staff) ? cityForm(dealershipId, id, s) : '';
    const store = isAdmin(s.staff) ? storeForm(dealershipId, a, s) : '';
    const action = platformAdmin
      ? `<form method="post" action="${esc(setupPath(dealershipId, 'accounts', id, 'start-warm-up'))}">${csrfField(s.csrf)}
<label><input type="checkbox" name="skip_phase_1" value="yes"> Already buys or sells on Marketplace: skip Phase 1 (2 days of saving listings)</label>
<button type="submit" class="primary big" data-start-warm-up="${esc(id)}"${missing.length > 0 ? ' disabled' : ''}>Start warm-up</button></form>`
      : '<p><small>Only a Dreidas admin can start a warm-up.</small></p>';
    return `<div data-warm-up="${esc(id)}"><p>${name}</p>${list}${city}${store}${action}</div>`;
  });
  return `<section data-step="warm-up">${stepHeading(6, 'warm-up', 'Start warm-up', done)}
<p>Start warm-up switches Facebook posting on for the account and lets it post on its own, in four phases (owner decision D48):</p>
<ol>
<li>Phase 1, 2 days: nothing is posted. Each day the box saves 2 car listings. Joining this dealership's groups is skipped for now (see below).</li>
<li>Phase 2, 5 days: first listings, 1 a day.</li>
<li>Phase 3, 7 days: two a day, at least 2 hours apart.</li>
<li>Phase 4, 13 days: building up from 3 to 15 a day. After that, up to 15 a day.</li>
</ol>
<p>New listings only go out in the posting windows 07:00-10:00, 12:00-13:00 and 17:00-19:00 in the dealership's time zone, at most 5 in one hour, and there are no automatic replies. Tick "skip Phase 1" for a salesperson who already buys or sells on Marketplace: the warm-up then starts at Phase 2. Before the start, tick the Store check for each salesperson once the Store licence key is entered and “Choose photos before filling” is off in their browser on the box. Limits already saved on the account's posting page are kept. These numbers are settings, not a proven safe rate. "Back to supervised" stops the automatic posting; pausing the account stops all of its work.</p>
${facebook.some((a) => !warmUpStarted(a)) ? phaseOneBox('') : ''}
${blocks.length > 0 ? blocks.join('') : '<p>No Facebook Marketplace account yet. Add a salesperson first (step 5).</p>'}</section>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Replies (dsh-redesign-shell): how buyer messages are answered, per salesperson, set here instead of on the Accounts
// page. Optional like the groups: it never blocks Start warm-up and is not part of the checklist the Overview counts.

const repliesSet = (accounts: Row[]): boolean => accounts.some((a) => a['status'] !== 'DISABLED' && isReplyMode(a['reply_mode']) && a['reply_mode'] !== 'OFF');

function repliesStep(dealershipId: string, accounts: Row[], s: DashboardSession): string {
  const facebook = accounts.filter((a) => a['platform'] === FACEBOOK_PLATFORM && a['status'] !== 'DISABLED');
  const admin = isAdmin(s.staff);
  const rows = facebook.map((a) => {
    const id = String(a['account_id']);
    const mode = isReplyMode(a['reply_mode']) ? a['reply_mode'] : 'OFF';
    const options = REPLY_MODES.map((m) => `<option value="${m}"${m === mode ? ' selected' : ''}>${esc(REPLY_MODE_LABELS[m])}</option>`).join('');
    const control = admin
      ? `<form method="post" action="${esc(adminPath('accounts', id, 'reply-mode'))}">${csrfField(s.csrf)}<input type="hidden" name="back" value="${esc(setupPath(dealershipId))}">
<select name="mode" aria-label="Replies for ${esc(a['display_name'])}">${options}</select> <button type="submit">Save</button></form>`
      : esc(REPLY_MODE_LABELS[mode]);
    return [`<span data-reply-account="${esc(id)}">${esc(a['display_name'])}</span>`, `<span data-reply-mode="${esc(mode)}">${control}</span>`];
  });
  return `<section data-step="replies">${stepHeading(7, 'replies', 'Replies', repliesSet(accounts))}
<p class="lead">Choose how buyer messages are answered. With "Review each reply" the assistant writes every reply and waits: nothing reaches a buyer until someone presses Send on the ${link('/admin/replies', 'Replies')} page.</p>
${table(['Salesperson', 'Replies'], rows, 'No Facebook Marketplace account yet. Add a salesperson first (step 5).')}
<p><small>Messages are read once the salesperson's warm-up has started. ${esc(READ_MARKING_NOTE)}.</small></p></section>`;
}

// ---------------------------------------------------------------------------------------------------------------
// The page frame (dsh-redesign-shell): the steps in a row at the top, the next thing to do with one button, and each
// step in a box that is open only when it is the next one (or the one the link asked for).

const STEP_LABELS: readonly { step: SetupStep | 'groups' | 'replies'; label: string; optional?: boolean }[] = [
  { step: 'dealership', label: 'Dealership' },
  { step: 'box', label: 'Box' },
  { step: 'inventory', label: 'Website' },
  { step: 'groups', label: 'Groups', optional: true },
  { step: 'salespeople', label: 'Facebook' },
  { step: 'warm-up', label: 'Warm-up' },
  { step: 'replies', label: 'Replies', optional: true },
];

const NEXT_WORDS: Readonly<Record<string, { title: string; text: string }>> = {
  dealership: { title: 'Give the dealership a name and a time zone', text: 'Posting hours follow the time zone.' },
  box: { title: 'Connect the box at the dealership', text: 'The box is the small computer that does the work. It must be switched on and online.' },
  inventory: { title: "Connect the dealership's website", text: 'The cars are read from the website, so nobody types them in.' },
  salespeople: { title: 'Sign each salesperson in to Facebook', text: 'Each salesperson signs in once. You never see or type their password.' },
  'warm-up': { title: 'Start warm-up', text: 'Nothing is posted until you press Start warm-up. The first two days nothing is posted either.' },
  replies: { title: 'Choose how buyer messages are answered', text: 'Review each reply is the safe choice: you approve every message.' },
};

/** A step's section in its box: the heading is the line you click, the content shows when the step is open. */
function stepBox(section: string, open: boolean): string {
  const match = /^<section data-step="([^"]+)">(<h2[^]*?<\/h2>)/.exec(section);
  if (!match) return section;
  return `<details class="step"${open ? ' open' : ''} data-step-box="${match[1]}"><summary>${match[2]}</summary><section data-step="${match[1]}">${section.slice(match[0].length)}</details>`;
}

function stepsRow(dealershipId: string, done: Record<string, boolean>, current: string | null): string {
  const items = STEP_LABELS.map(
    ({ step, label }) =>
      `<li class="${done[step] ? 'done' : step === current ? 'now' : ''}"><a href="${esc(`${setupPath(dealershipId)}?open=${step}#step-${step}`)}" data-go="${step}">${esc(label)}</a></li>`,
  );
  return `<ol class="steps" aria-label="Setup steps">${items.join('')}</ol>`;
}

function nextBox(dealershipId: string, current: string | null): string {
  if (!current) {
    return `<div class="next" data-testid="setup-next" data-next="none"><div class="t"><b>Setup is finished</b><span>Everything from here on shows on the Overview.</span></div><a class="btn primary" href="${esc(
      `${HOME_PATH}?dealership=${encodeURIComponent(dealershipId)}`,
    )}">Open the Overview</a></div>`;
  }
  const words = NEXT_WORDS[current]!;
  return `<div class="next" data-testid="setup-next" data-next="${esc(current)}"><div class="t"><b>Next: ${esc(words.title)}</b><span>${esc(words.text)}</span></div><a class="btn primary" href="#step-${esc(current)}">Go to this step</a></div>`;
}

export function registerSetupPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/dealerships/:dealershipId/setup', async (ctx, s) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const id = String(dealership['dealership_id']);
    const summary = (await setupSummaries(cloud, s.staff, id))[0]!;
    const devices = (await listDevices(cloud, s.staff)).filter((d) => d['dealership_id'] === id);
    const sources = await cloud.db.query(
      `SELECT s.source_id, s.name, s.base_url, s.status, s.collector, s.last_success_at, s.last_error_code, r.state AS run_state, r.finished_at AS run_finished_at,
         (SELECT v.name FROM devices v WHERE v.device_id = s.collector_device_id AND v.tenant_id = s.tenant_id) AS collector_device_name,
         (SELECT count(*) FROM inventory_sync_runs n WHERE n.source_id = s.source_id)::int AS run_count
       FROM inventory_sources s
       LEFT JOIN LATERAL (SELECT state, finished_at FROM inventory_sync_runs WHERE source_id = s.source_id ORDER BY started_at DESC, run_id DESC LIMIT 1) r ON true
       WHERE s.dealership_id = $1 ORDER BY s.created_at, s.source_id`,
      [id],
    );
    const accounts = await cloud.db.query(
      `SELECT a.*, v.name AS device_name, COALESCE(f.enabled, false) AS posting_on, p.mode AS policy_mode, p.activated_at, p.daily_ramp, p.create_gap_minutes, p.allowed_kinds,
         (SELECT count(*) FROM account_cities c WHERE c.account_id = a.account_id AND c.active)::int AS city_count,
         COALESCE(r.ready AND r.device_id = a.device_id, false) AS store_ready, r.changed_at AS store_changed_at,
         (SELECT u.email FROM staff_users u WHERE u.user_id = r.changed_by) AS store_changed_by_email
       FROM accounts a
       JOIN devices v ON v.device_id = a.device_id
       LEFT JOIN facebook_posting f ON f.account_id = a.account_id
       LEFT JOIN pilot_policies p ON p.account_id = a.account_id
       LEFT JOIN store_ready_confirmations r ON r.account_id = a.account_id
       WHERE a.dealership_id = $1 AND a.removed_at IS NULL ORDER BY a.created_at, a.account_id`,
      [id],
    );
    const blockers = new Map<string, WarmUpBlocker[]>();
    for (const a of accounts) {
      if (a['platform'] === FACEBOOK_PLATFORM && !warmUpStarted(a)) blockers.set(String(a['account_id']), await warmUpBlockers(cloud.db, cloud, a));
    }
    const done = DONE_WORDS[ctx.url.searchParams.get('done') ?? ''];
    const now = new Date();
    const progress = await phaseOneProgress(cloud, s.staff, { tenantId: String(dealership['tenant_id']), dealershipId: id, timezone: String(dealership['timezone'] ?? 'UTC') }, now);
    const doneSteps: Record<string, boolean> = { ...summary.steps, groups: progress.groups.length > 0, replies: repliesSet(accounts) };
    // The next thing to do: the first checklist step still open, then the replies choice. The groups stay optional.
    const current = SETUP_STEPS.find((step) => !summary.steps[step]) ?? (doneSteps['replies'] ? null : 'replies');
    const asked = ctx.url.searchParams.get('open');
    const box = (section: string, step: string) => stepBox(section, step === current || step === asked || asked === 'all');
    showPage(
      ctx.res,
      s,
      `Set up ${String(dealership['name'])}`,
      `${done ? `<p class="callout">${esc(done)}</p>` : ''}
<p class="crumb">${link('/admin/dealerships', 'All dealerships')} › A step shows Done when the stored records say so.</p>
${stepsRow(id, doneSteps, current)}${nextBox(id, current)}
${box(dealershipStep(dealership, summary.steps.dealership), 'dealership')}
${box(boxStep(dealership, devices, summary.steps.box, s), 'box')}
${box(inventoryStep(id, sources, summary.vehicles, summary.steps.inventory), 'inventory')}
${box(groupsStep(id, progress.groups, accounts.filter((a) => a['status'] !== 'DISABLED').length, s), 'groups')}
${box(salespeopleStep(dealership, accounts, devices, summary.steps.salespeople, s, remoteSignInFor(cloud) !== undefined, now, progress), 'salespeople')}
${box(warmUpStep(dealership, accounts, blockers, summary.steps['warm-up'], s, now), 'warm-up')}
${box(repliesStep(id, accounts, s), 'replies')}`,
    );
  });

  /** The account of this dealership named in the path, or 404. */
  const accountOf = async (ctx: { params: Record<string, string | undefined> }, s: DashboardSession): Promise<{ dealershipId: string; accountId: string }> => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const account = await cloud.db.one('SELECT dealership_id FROM accounts WHERE account_id = $1', [ctx.params['accountId']!]);
    if (!account || account['dealership_id'] !== dealership['dealership_id']) throw notFound('NO_SUCH_ACCOUNT');
    return { dealershipId: String(dealership['dealership_id']), accountId: ctx.params['accountId']! };
  };

  // The first city of an account, from the Start warm-up step. Cities already on the list are kept.
  kit.action('/admin/dealerships/:dealershipId/setup/accounts/:accountId/city', async (ctx, s, form) => {
    const { dealershipId, accountId } = await accountOf(ctx, s);
    const existing = (await getAccountCities(cloud, s.staff, accountId)).cities.map((c) => ({ label: c.label, active: c.active }));
    try {
      await setAccountCities(cloud, s.staff, accountId, { cities: [...existing, { label: formText(form, 'city'), active: true }] });
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) return showProblem(ctx.res, s, 400, "Type the city's name, for example Fairview, TX: 2 to 80 characters, letters, spaces and . , ' - only.");
      throw err;
    }
    redirect(ctx.res, `${setupPath(dealershipId)}?done=city&open=warm-up#step-warm-up`);
  });

  // The Store tick from the Start warm-up step (#424, D96): ticked sets it, saved without the tick clears it.
  kit.action('/admin/dealerships/:dealershipId/setup/accounts/:accountId/store-ready', async (ctx, s, form) => {
    const { dealershipId, accountId } = await accountOf(ctx, s);
    await setStoreReady(cloud, s.staff, accountId, form.get('store_ready') === 'yes');
    redirect(ctx.res, `${setupPath(dealershipId)}?done=store&open=warm-up#step-warm-up`);
  });

  kit.action('/admin/dealerships/:dealershipId/setup/accounts/:accountId/remove', async (ctx, s) => {
    const { dealershipId, accountId } = await accountOf(ctx, s);
    await setAccountRemoved(cloud, s.staff, accountId, true);
    redirect(ctx.res, `${setupPath(dealershipId)}?done=removed&open=salespeople#step-salespeople`);
  });

  kit.action('/admin/dealerships/:dealershipId/setup/accounts/:accountId/start-warm-up', async (ctx, s, form) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const account = await cloud.db.one('SELECT tenant_id, dealership_id FROM accounts WHERE account_id = $1', [ctx.params['accountId']!]);
    if (!account || account['dealership_id'] !== dealership['dealership_id']) throw notFound('NO_SUCH_ACCOUNT');
    await startWarmUp(cloud, s.staff, ctx.params['accountId']!, { skipPhase1: form.get('skip_phase_1') === 'yes' });
    redirect(ctx.res, `${setupPath(String(dealership['dealership_id']))}?done=warm-up`);
  });

  kit.action('/admin/dealerships/:dealershipId/setup/groups', async (ctx, s, form) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const name = formText(form, 'name');
    if (formText(form, 'url').length > 400) throw new HttpError(400, 'BAD_GROUP_URL'); // plain words, not the form-check text
    await addFacebookGroup(cloud, s.staff, String(dealership['dealership_id']), { url: formText(form, 'url'), name: name || null });
    redirect(ctx.res, setupPath(String(dealership['dealership_id'])));
  });

  kit.action('/admin/dealerships/:dealershipId/setup/groups/:groupId/remove', async (ctx, s) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    await removeFacebookGroup(cloud, s.staff, ctx.params['groupId']!, String(dealership['dealership_id']));
    redirect(ctx.res, setupPath(String(dealership['dealership_id'])));
  });

  kit.action('/admin/dealerships/:dealershipId/setup/add-salesperson', async (ctx, s, form) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const id = String(dealership['dealership_id']);
    const platform = formText(form, 'platform') || FACEBOOK_PLATFORM;
    if (platform !== FACEBOOK_PLATFORM && platform !== 'testmarket') throw new HttpError(400, 'UNKNOWN_PLATFORM');
    if (platform === 'testmarket' && s.staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    const deviceId = formText(form, 'device_id');
    const device = deviceId ? await cloud.db.one('SELECT dealership_id FROM devices WHERE device_id = $1', [deviceId]) : undefined;
    if (!device || device['dealership_id'] !== id) throw new HttpError(400, 'INVALID_INPUT', 'Pick a box of this dealership.');
    const handle = formText(form, 'handle');
    const baseUrl = platform === FACEBOOK_PLATFORM ? FACEBOOK_BASE_URL : formText(form, 'base_url');
    if (!baseUrl) throw new HttpError(400, 'INVALID_INPUT', 'Give the test marketplace web address.');
    await addSalespersonAccount(
      cloud,
      s.staff,
      { deviceId, displayName: formText(form, 'display_name'), platform, platformBaseUrl: baseUrl, externalHandle: handle || null },
      formText(form, 'authorized_by'),
    );
    redirect(ctx.res, setupPath(id));
  });
}
