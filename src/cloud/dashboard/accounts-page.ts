import { randomToken } from '../../shared/crypto.js';
import { HttpError, redirect, sendHtml } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { listAccounts } from '../services/accounts.js';
import { getControls } from '../services/controls.js';
import { controlHeldSql } from '../services/live-view.js';
import { signInPathRefusal } from '../services/enrollment.js';
import { effectiveDailyCap } from '../services/listing-planner/index.js';
import { requestInboxSync } from '../services/jobs.js';
import { inboxReadCounts, type InboxReadCounts } from '../services/inbox-health.js';
import { AUTHORIZED_BY_MAX, addSalespersonAccount, listRemovedAccounts, moveAccount, renameAccount, setAccountEnabled, setAccountRemoved } from '../services/onboarding.js';
import { AUTHORIZED_BY_LINK_MAX, createSignInLink, liveLinksByAccount, remoteSignInFor, revokeSignInLink } from '../services/sign-in-links.js';
import { createRepSoldLink, forgetRepSoldDevice, soldAccessByAccount, soldPageFor, turnOffRepSold, type SoldAccess } from '../services/rep-access.js';
import { createSignInInvite, INVITE_ACCOUNT_STATES, liveInvitesByAccount, revokeSignInInvite } from '../services/sign-in-invites.js';
import { heartbeatOf } from './devices-page.js';
import { formText, type DashboardKit } from './kit.js';
import { adminPath, badge, csrfField, DASHBOARD_CSP, esc, fmtTime, isAdmin, link, postButton, renderPage, showPage, table, type Tone } from './layout.js';
import { qrSvg } from './qr.js';
import { accountLoads, policiesByDealership } from './listing-queries.js';
import { facebookPostingAccountIds, setFacebookPosting } from '../services/facebook-posting.js';
import { isReplyMode, READ_MARKING_NOTE, REPLY_MODE_LABELS, REPLY_MODES, setReplyMode, setReviewBooking } from '../services/reply-drafts.js';
import { ACCOUNT_REASON_WORDS } from './listing-words.js';
import { getAccountForStaff, listDevices } from './queries.js';
import { ACCOUNT_STATUS_WORDS, BROWSER_WORDS, FACEBOOK_ACCOUNT_RULE_WORDS, ONLY_TESTMARKET, PLATFORM_WORDS, SESSION_WORDS, wordFor } from './words.js';

/** The limits of POST /v1/admin/accounts/:id/rename (RenameAccountSchema). */
const RENAME_NAME_MAX = 80;
const RENAME_HANDLE_MAX = 120;

const STATUS_TONE: Readonly<Record<string, Tone>> = { READY: 'good', PENDING_ENROLLMENT: 'warn', NEEDS_ATTENTION: 'bad', DISABLED: 'plain' };

/**
 * Live Marketplace is an unpassed external gate (O01, O02). The dashboard offers an inbox check or publishing only for
 * testmarket accounts, and refuses the others before any job exists. The worker's GateNotPassedError stays the last
 * line of defence. A sign-in follows the shared start rule instead (signInStartRefusal, sgn-3): with
 * META_LISTER_FACEBOOK_SIGN_IN on, a Facebook account that passes the account rules may be signed in too.
 */
export function isTestmarketAccount(account: Row): boolean {
  return account['platform'] === 'testmarket';
}

export function assertTestmarketAccount(account: Row): void {
  if (!isTestmarketAccount(account)) throw new HttpError(409, 'EXTERNAL_GATE_NOT_PASSED');
}

/**
 * Why Ready accounts get no new job (dsh-4), read from the same facts the services decide on: an open platform or
 * dealership pause (work_controls), a take-control hold (account_control_holds, as controlHeldSql), a Facebook identity
 * check, the Facebook posting switch (D47, facebook_posting), and whether unattended is in effect for a pilot account (pilot_policies plus the
 * unattended setting, as the policy view computes it). Presentation only: nothing here admits or refuses work.
 */
export interface JobBlockers {
  /** "Work is paused ..." for the pauses in force that this staff member may see, or '' when none. */
  pauseSummary: string;
  /** The reasons for each READY account that gets no new job. */
  reasons: Map<string, string[]>;
}

export async function jobBlockers(cloud: Cloud, staff: StaffPrincipal, accounts: readonly Row[]): Promise<JobBlockers> {
  const controls = await getControls(cloud, staff);
  const pausedDealerships = new Set(controls.dealerships.map((c) => String(c.dealership_id)));
  const tenantFilter = staff.role === 'platform_admin' ? null : staff.tenantId;
  const held = new Set(
    (await cloud.db.query(`SELECT a.account_id FROM accounts a WHERE ${controlHeldSql('a')} AND ($1::text IS NULL OR a.tenant_id = $1)`, [tenantFilter])).map((r) =>
      String(r['account_id']),
    ),
  );
  const pilots = new Set(await facebookPostingAccountIds(cloud.db, tenantFilter));
  const policies = new Map(
    (await cloud.db.query('SELECT account_id, mode, acceptance_ref FROM pilot_policies WHERE account_id = ANY($1::text[])', [[...pilots]])).map((r) => [String(r['account_id']), r]),
  );
  const unattended = (id: string): boolean => {
    const policy = policies.get(id);
    return cloud.config.pilotUnattended && policy?.['mode'] === 'UNATTENDED' && Boolean(String(policy['acceptance_ref'] ?? '').trim());
  };
  const reasons = new Map<string, string[]>();
  for (const a of accounts) {
    if (a['status'] !== 'READY') continue;
    const id = String(a['account_id']);
    const why: string[] = [];
    if (controls.platform) why.push('platform paused');
    else if (pausedDealerships.has(String(a['dealership_id']))) why.push('dealership paused');
    if (held.has(id)) why.push('an admin has control of the browser');
    if (a['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED') why.push('identity hold: Facebook asks the salesperson to confirm who they are');
    if (a['platform'] === 'facebook_marketplace') {
      if (!pilots.has(id)) why.push('Facebook posting off: not in the Facebook pilot list');
      else if (!unattended(id)) why.push("unattended off: staff request each job with the owner's approval");
    }
    if (why.length > 0) reasons.set(id, why);
  }
  let pauseSummary = '';
  if (controls.platform) pauseSummary = `Work is paused for the whole platform: ${controls.platform.reason}. No account gets new work until a Dreidas admin resumes it.`;
  else if (controls.dealerships.length > 0) {
    const names = await cloud.db.query('SELECT name FROM dealerships WHERE dealership_id = ANY($1::text[]) ORDER BY name', [[...pausedDealerships]]);
    pauseSummary = `Work is paused for ${names.map((n) => String(n['name'])).join(', ')}. Its accounts get no new work until an admin resumes it.`;
  }
  return { pauseSummary, reasons };
}

/** The pause line and the summary of Ready accounts without new jobs, linking to Issues (at most one line each). */
export function blockerSummary(blockers: JobBlockers): string {
  const pause = blockers.pauseSummary ? `<p class="callout" data-testid="pause-summary">${esc(blockers.pauseSummary)} <a href="/admin/exceptions">See Issues</a></p>` : '';
  const count = blockers.reasons.size;
  const line = !pause && count > 0 ? `<p><small>${count} Ready ${count === 1 ? 'account gets' : 'accounts get'} no new job; the reason is next to each. <a href="/admin/exceptions">See Issues</a></small></p>` : '';
  return pause + line;
}

/** The "No new jobs" badge and its reasons for a Ready account the services will not give work, or ''. */
export function noJobsText(blockers: JobBlockers, accountId: string): string {
  const why = blockers.reasons.get(accountId);
  if (!why) return '';
  return `${badge('No new jobs', 'warn')} <small data-no-jobs="${esc(accountId)}">Why: ${esc(why.join('; '))}</small>`;
}

/**
 * The Facebook posting switch of one Facebook account (D47): for a Dreidas admin (platform_admin) a one-button POST
 * with the CSRF field that flips it (setFacebookPosting refuses everyone else and audits every change); everyone
 * else sees the state only.
 */
function facebookPostingSwitch(id: string, on: boolean, staff: StaffPrincipal, csrf: string): string {
  const label = `Facebook posting: ${on ? 'On' : 'Off'}`;
  if (staff.role !== 'platform_admin') return `<small data-facebook-posting="${esc(id)}">${esc(label)}</small>`;
  return `<form method="post" action="${esc(adminPath('accounts', id, 'facebook-posting'))}" class="inline">${csrfField(csrf)}<input type="hidden" name="enabled" value="${on ? 'off' : 'on'}"><button type="submit" data-facebook-posting="${esc(id)}" title="${on ? 'Switch Facebook posting off for this account' : 'Switch Facebook posting on for this account'}">${esc(label)}</button></form>`;
}

/**
 * The Posting column (dsh-4; D47): on a Facebook account its posting switch, then Manage posting for an admin while
 * the switch is on (the posting page refuses the rest with the same reasons); on any other account why there is none.
 */
function postingCell(account: Row, staff: StaffPrincipal, pilots: ReadonlySet<string>, csrf: string): string {
  const id = String(account['account_id']);
  const why = (text: string) => `<small data-posting-why="${esc(id)}">${esc(text)}</small>`;
  if (account['platform'] !== 'facebook_marketplace') return why('Testmarket account: no Facebook posting controls');
  const on = pilots.has(id);
  const toggle = facebookPostingSwitch(id, on, staff, csrf);
  if (!on) return toggle;
  if (!isAdmin(staff)) return `${toggle}<br>${why('Admins only')}`;
  return `${toggle}<br><a data-testid="manage-posting" href="${esc(adminPath('accounts', id, 'posting'))}">Manage posting</a>`;
}

/** What the box last said about this account's browser and session. */
/** #502: "Inbox reads, last 24 h: 1 of 12 failed" under the browser health; nothing for an account never read. */
function inboxReadsLine(accountId: string, counts: InboxReadCounts | undefined): string {
  if (!counts || counts.finished === 0) return '';
  return `<br><small data-inbox-reads="${esc(accountId)}">Inbox reads, last 24 h: ${counts.failed} of ${counts.finished} failed</small>`;
}

function browserHealth(device: Row | undefined, accountId: string): string {
  const entry = device ? heartbeatOf(device).accounts.find((a) => a?.account_id === accountId) : undefined;
  if (!entry) return 'No report from the box yet';
  const browser = entry.browser ? wordFor(BROWSER_WORDS, entry.browser) : 'Browser state not reported';
  const session = entry.session_state ? wordFor(SESSION_WORDS, entry.session_state) : 'not checked yet';
  return `${browser}, ${session}`;
}

const asNumber = (v: unknown): number => Number(v ?? 0);
const asDate = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v as string | Date));

/** Open listings and today's new listings of an account against its dealership's listing policy. */
function loadTexts(load: Row | undefined, policy: Row | undefined, now: Date): [string, string] {
  if (!policy) return ['—', '—'];
  const open = asNumber(load?.['open_listings']);
  const creates = asNumber(load?.['creates_in_window']);
  const cap = effectiveDailyCap(
    {
      daily_create_cap_per_account: asNumber(policy['daily_create_cap_per_account']),
      ramp_initial_daily_cap: policy['ramp_initial_daily_cap'] === null ? null : asNumber(policy['ramp_initial_daily_cap']),
      ramp_step: asNumber(policy['ramp_step']),
      ramp_step_days: asNumber(policy['ramp_step_days']),
    },
    asDate(load?.['first_create_at']),
    now,
  );
  return [esc(`${open} of ${asNumber(policy['max_open_listings_per_account'])}`), esc(`${creates} of ${cap} today`)];
}

/**
 * The sign-in link when the account has a sign-in path (signInPathRefusal, the path part of the one start rule shared
 * with the enroll page and startEnrollment), else the plain-words reason. The inbox button stays testmarket only: the
 * Facebook inbox (inb-1) is not wired.
 */
function accountActions(account: Row, csrf: string, facebookSignIn: boolean): string {
  const refusal = signInPathRefusal(account, { facebookSignIn });
  if (refusal) return esc(FACEBOOK_ACCOUNT_RULE_WORDS[refusal.code] ?? ONLY_TESTMARKET);
  const id = String(account['account_id']);
  const signIn = link(adminPath('accounts', id, 'enroll'), 'Sign in this account');
  return isTestmarketAccount(account) ? `${signIn}<br>${postButton(adminPath('accounts', id, 'sync-inbox'), 'Check inbox now', csrf)}` : signIn;
}

/** Turn off / turn on, and a move to another working box of the same dealership (any staff role; audited). */
function lifecycleActions(account: Row, devices: Row[], csrf: string): string {
  const id = String(account['account_id']);
  const toggle =
    account['status'] === 'DISABLED'
      ? postButton(adminPath('accounts', id, 'enable'), 'Turn on', csrf) + postButton(adminPath('accounts', id, 'remove'), 'Remove', csrf)
      : postButton(adminPath('accounts', id, 'disable'), 'Turn off', csrf);
  const targets = devices.filter(
    (d) => d['status'] === 'ACTIVE' && d['dealership_id'] === account['dealership_id'] && d['device_id'] !== account['device_id'],
  );
  if (targets.length === 0) return `${toggle}<br><small>No other working box at this dealership to move to.</small>`;
  const options = targets.map((d) => `<option value="${esc(d['device_id'])}">${esc(d['name'])} (${esc(d['device_id'])})</option>`).join('');
  return `${toggle}<form method="post" action="${esc(adminPath('accounts', id, 'move'))}">${csrfField(csrf)}
<label>Move to box <select name="device_id">${options}</select></label>
<button type="submit">Move account</button></form>`;
}

/**
 * Remote sign-in link (sgn-2), only when the feature is on and the account's sign-in is open. Admins make a link (with a
 * note of who authorized it); any staff member can turn a live link off.
 */
function remoteLinkActions(account: Row, live: Row | undefined, staff: StaffPrincipal, csrf: string): string {
  if (account['status'] !== 'ENROLLING') return '';
  const id = String(account['account_id']);
  const current = live
    ? `<br><small data-testid="remote-link-live">Remote sign-in link live until ${esc(new Date(live['expires_at'] as string).toISOString().slice(11, 16))} UTC${live['redeemed_at'] ? ', in use' : ''}.</small>
${postButton(adminPath('remote-sign-in-links', String(live['link_id']), 'revoke'), 'Turn off the link', csrf)}`
    : '';
  if (!isAdmin(staff)) return current;
  return `${current}<form method="post" action="${esc(adminPath('accounts', id, 'remote-sign-in-link'))}">${csrfField(csrf)}
<label>Authorized by <input name="authorized_by" maxlength="${AUTHORIZED_BY_LINK_MAX}" required></label>
<button type="submit">${live ? 'Make a new remote sign-in link' : 'Make a remote sign-in link'}</button></form>`;
}

/**
 * Standing remote sign-in invite (sgn-4), only when the feature is on. Admins make one for an account that can start a
 * sign-in (no sign-in needs to be open); any staff member can turn a live invite off.
 */
function remoteInviteActions(account: Row, live: Row | undefined, staff: StaffPrincipal, csrf: string): string {
  const id = String(account['account_id']);
  const current = live
    ? `<br><small data-testid="remote-invite-live">Remote sign-in invite live until ${esc(new Date(live['expires_at'] as string).toISOString().slice(0, 16).replace('T', ' '))} UTC${live['redeemed_at'] ? ', opened' : ''}.</small>
${postButton(adminPath('remote-sign-in-invites', String(live['invite_id']), 'revoke'), 'Turn off the invite', csrf)}`
    : '';
  if (!isAdmin(staff) || !INVITE_ACCOUNT_STATES.includes(String(account['status']))) return current;
  return `${current}<form method="post" action="${esc(adminPath('accounts', id, 'remote-sign-in-invite'))}">${csrfField(csrf)}
<label>Authorized by <input name="authorized_by" maxlength="${AUTHORIZED_BY_LINK_MAX}" required></label>
<button type="submit">${live ? 'Make a new remote sign-in invite' : 'Make a remote sign-in invite'}</button></form>`;
}

/** The one time an invite is shown. */
function inviteShownOnce(account: Row | undefined, url: string, expiresAt: string, days: number): string {
  return `<p>Send this invite to the salesperson${account ? ` for <strong>${esc(account['display_name'])}</strong>` : ''} only. It is shown once and works for ${esc(days)} days (until ${esc(expiresAt.slice(0, 16).replace('T', ' '))} UTC), in any browser: the latest browser to open it is the one that can start the sign-in, so opening it yourself before you send it does not lock the salesperson out. Anyone who has the invite can use it until it ends.</p>
<p><label>Remote sign-in invite <input data-testid="remote-invite-url" readonly size="80" value="${esc(url)}"></label></p>
<p>The salesperson opens it when they are ready and presses Start: the dealership's device opens a fresh sign-in (it must be online), and they sign in themselves. If the sign-in times out or is cancelled they can start again, up to 6 times a day. The invite ends when the sign-in finishes, when it is turned off or replaced by a newer one, when the account is turned off, or when it runs out. Staff do not watch the screen while it is in use; any staff member can cancel the sign-in or turn the invite off on the Accounts page.</p>
<p><a href="/admin/accounts">Back to accounts</a></p>`;
}

/** The one time a link is shown: in a field the staff member can select and copy. */
function linkShownOnce(account: Row | undefined, url: string, expiresAt: string, minutes: number): string {
  return `<p>Send this link to the salesperson${account ? ` for <strong>${esc(account['display_name'])}</strong>` : ''} only. It is shown once and works for ${esc(minutes)} minutes (until ${esc(expiresAt.slice(11, 16))} UTC), for one browser, and only while this sign-in stays open.</p>
<p><label>Remote sign-in link <input data-testid="remote-link-url" readonly size="80" value="${esc(url)}"></label></p>
<p>The salesperson opens it, sees the sign-in screen of their account on the dealership's device, and signs in themselves. Staff do not watch the screen while the link is in use. Turn the link off on the Accounts page if it went to the wrong person.</p>
<p><a href="/admin/accounts">Back to accounts</a></p>`;
}

/**
 * The salesperson's Sold page (sold-2), only when it is on: whether a personal link is live, the devices that remember
 * it (each can be forgotten), a link to open the page as staff, and for admins a button that makes (or re-makes) the
 * link. Any staff member can turn it off. The link itself is shown once, right after it is made, never here.
 */
function soldPageActions(account: Row, access: SoldAccess | undefined, staff: StaffPrincipal, csrf: string): string {
  if (account['removed_at']) return '';
  const id = String(account['account_id']);
  const devices = access?.devices ?? [];
  const state = access?.link_since
    ? `link made ${fmtTime(access.link_since)}`
    : devices.length
      ? 'no live link'
      : 'no link yet';
  const deviceList = devices
    .map(
      (d) =>
        `<br><small>Device remembered ${fmtTime(d.created_at)}${d.last_used_at ? `, last used ${fmtTime(d.last_used_at)}` : ''}</small> ${postButton(adminPath('accounts', id, 'sold-devices', d.device_id, 'forget'), 'Forget this device', csrf)}`,
    )
    .join('');
  const make = isAdmin(staff)
    ? `<form method="post" action="${esc(adminPath('accounts', id, 'sold-link'))}">${csrfField(csrf)}<button type="submit">${access?.link_since ? 'Make a new link' : 'Make a Sold page link'}</button></form>`
    : '';
  const off = access?.link_since || devices.length ? postButton(adminPath('accounts', id, 'sold-off'), 'Turn off', csrf) : '';
  return `<div data-section="sold-page-link"><br><strong>Sold page link</strong><br><small data-testid="sold-link-state">${state}; ${devices.length} ${devices.length === 1 ? 'device' : 'devices'}</small>${deviceList}
<br>${link(adminPath('accounts', id, 'sold'), 'Open Sold page')}${make}${off}</div>`;
}

/** The copy button's script (the only script on the page that shows a new Sold page link). */
const COPY_SCRIPT = `(function(){var b=document.querySelector('[data-testid="sold-link-copy"]');var f=document.querySelector('[data-testid="sold-link-url"]');var o=document.getElementById('sold-link-copied');
b.addEventListener('click',function(){var done=function(){o.textContent='Copied.';};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(f.value).then(done,function(){f.select();});}else{f.select();}});})();`;

/** The one time a personal Sold page link is shown: the link, its QR code (drawn here, no outside service) and Copy. */
function soldLinkShownOnce(account: Row | undefined, url: string, nonce: string): string {
  const name = account ? String(account['display_name']) : 'the salesperson';
  return `<p>This is the personal Sold page link for <strong>${esc(name)}</strong>. Give it to them only: it is shown once. They open it once on each phone or computer they use (by scanning the code, or from a text or email you send them). After that the plain address <code>/sold</code> opens their Sold page on that device, without a password.</p>
<p><label>Sold page link <input data-testid="sold-link-url" readonly size="80" value="${esc(url)}"></label> <button type="button" data-testid="sold-link-copy">Copy link</button> <span id="sold-link-copied" role="status"></span></p>
<div class="card" style="max-width:280px">${qrSvg(url, { pixels: 240, label: `Sold page link for ${name}` })}<p><small>Scan with the phone's camera.</small></p></div>
<p>The devices that already opened an earlier link keep working. If the link went to the wrong person, press Turn off on the Accounts page: the link and every remembered device stop at once.</p>
<p><a href="/admin/accounts">Back to accounts</a></p>`;
}

/** The add form: a working box, the salesperson's name, the testmarket address and username, and who authorized it. */
function addForm(devices: Row[], csrf: string): string {
  const working = devices.filter((d) => d['status'] === 'ACTIVE');
  if (working.length === 0) return '<p>Pair a box on the <a href="/admin/devices">Devices</a> page first; an account lives on one box.</p>';
  const options = working.map((d) => `<option value="${esc(d['device_id'])}">${esc(d['name'])} at ${esc(d['dealership_name'])}</option>`).join('');
  return `<form method="post" action="/admin/accounts/add">${csrfField(csrf)}
<label>Box <select name="device_id">${options}</select></label>
<label>Salesperson name <input name="display_name" maxlength="120" required></label>
<label>Test marketplace web address <input name="base_url" maxlength="500" required></label>
<label>Username on the test marketplace <input name="handle" maxlength="120"></label>
<label>Authorized by (who said yes, their role and the date) <input name="authorized_by" maxlength="${AUTHORIZED_BY_MAX}" required></label>
<button type="submit">Add account</button></form>`;
}

/**
 * How replies to buyers work for this account (D53, dsh-reply-review): Off, Review each reply (the assistant drafts,
 * a person sends from the Replies page) or Automatic (the pil-5a path, unchanged; it also needs the account's
 * auto reply setting, shown below). Admins change it here; others see it.
 */
function replyModeCell(a: Row, staff: StaffPrincipal, csrf: string): string {
  const mode = isReplyMode(a['reply_mode']) ? a['reply_mode'] : 'OFF';
  const autoLine = `<br><small>Auto reply setting: ${a['auto_reply'] ? 'Yes' : 'No'}</small>`;
  if (!isAdmin(staff)) return `${esc(REPLY_MODE_LABELS[mode])}${autoLine}`;
  const options = REPLY_MODES.map((m) => `<option value="${m}"${m === mode ? ' selected' : ''}>${esc(REPLY_MODE_LABELS[m])}</option>`).join('');
  const id = `reply-mode-${String(a['account_id'])}`;
  return `<form method="post" action="${esc(adminPath('accounts', String(a['account_id']), 'reply-mode'))}">${csrfField(csrf)}<select id="${esc(id)}" name="mode" aria-label="Replies">${options}</select> <button type="submit">Save</button></form><small>${esc(READ_MARKING_NOTE)}.</small>${autoLine}${reviewBookingSwitch(a, csrf)}`;
}

const REVIEW_BOOKING_NOTE =
  "When on, a person's Book and send books the visit on the dealership's GHL calendar, and the reply goes out only after the booking is checked.";

/**
 * The per-account Book and send switch (#482, owner decision D-c): only on an account whose replies are reviewed, only
 * for admins (replyModeCell shows others the mode alone), off by default. It posts the state it switches to.
 */
function reviewBookingSwitch(a: Row, csrf: string): string {
  if (a['reply_mode'] !== 'REVIEW') return '';
  const id = String(a['account_id']);
  const on = a['review_booking'] === true;
  return `<br><form method="post" action="${esc(adminPath('accounts', id, 'review-booking'))}" class="inline">${csrfField(csrf)}<input type="hidden" name="enabled" value="${on ? 'off' : 'on'}"><button type="submit" data-review-booking="${esc(id)}" title="${on ? 'Switch Book and send off for this salesperson' : 'Switch Book and send on for this salesperson'}">Book and send: ${on ? 'On' : 'Off'}</button></form><br><small>${esc(REVIEW_BOOKING_NOTE)}</small>`;
}

export function registerAccountPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/accounts', async (ctx, s) => {
    const remote = remoteSignInFor(cloud);
    const liveLinks = remote ? await liveLinksByAccount(cloud, s.staff) : null;
    const liveInvites = remote ? await liveInvitesByAccount(cloud, s.staff) : null;
    const soldAccess = soldPageFor(cloud) ? await soldAccessByAccount(cloud, s.staff) : null;
    const accounts = await listAccounts(cloud, s.staff);
    const devices = await listDevices(cloud, s.staff);
    const deviceById = new Map(devices.map((d) => [String(d['device_id']), d]));
    const loads = await accountLoads(cloud, s.staff);
    const policies = await policiesByDealership(cloud, s.staff);
    // #502: each account's inbox reads of the last 24 hours, so a failure shows before it becomes an alert.
    const inboxReads = await inboxReadCounts(cloud.db, s.staff.role === 'platform_admin' ? null : s.staff.tenantId, 24 * 3600);
    const now = new Date();
    const pilots = new Set(await facebookPostingAccountIds(cloud.db, s.staff.role === 'platform_admin' ? null : s.staff.tenantId));
    const blockers = await jobBlockers(cloud, s.staff, accounts);
    const rows = accounts.map((a) => {
      const id = String(a['account_id']);
      const device = deviceById.get(String(a['device_id']));
      return [
        `${esc(a['display_name'])}<br><small>${esc(id)}</small>`,
        `${esc(wordFor(PLATFORM_WORDS, a['platform']))}<br><small>${esc(a['platform_base_url'] ?? '')}</small>`,
        esc(a['external_handle'] ?? '—'),
        esc(device?.['name'] ?? a['device_id']),
        `${badge(wordFor(ACCOUNT_STATUS_WORDS, a['status']), STATUS_TONE[String(a['status'])] ?? 'plain')}${blockers.reasons.has(id) ? `<br>${noJobsText(blockers, id)}` : ''}`,
        esc(a['status_reason'] ? wordFor(ACCOUNT_REASON_WORDS, a['status_reason']) : ''),
        ...loadTexts(loads.get(id), policies.get(String(a['dealership_id'])), now),
        `${esc(browserHealth(device, id))}${inboxReadsLine(id, inboxReads.get(id))}`,
        replyModeCell(a, s.staff, s.csrf),
        postingCell(a, s.staff, pilots, s.csrf),
        `${accountActions(a, s.csrf, cloud.config.facebookSignIn)}<br>${lifecycleActions(a, devices, s.csrf)}<br>${link(adminPath('accounts', id, 'rename'), 'Rename')}${liveLinks ? remoteLinkActions(a, liveLinks.get(id), s.staff, s.csrf) : ''}${liveInvites ? remoteInviteActions(a, liveInvites.get(id), s.staff, s.csrf) : ''}${soldAccess ? soldPageActions(a, soldAccess.get(id), s.staff, s.csrf) : ''}`,
      ];
    });
    const headers = ['Salesperson', 'Platform and web address', 'Username', 'Box', 'Status', 'Why', 'Open listings', 'New listings today', 'Browser', 'Replies', 'Posting', 'Actions'];
    const removed = isAdmin(s.staff) ? await listRemovedAccounts(cloud, s.staff) : [];
    const removedSection = removed.length
      ? `<details data-section="removed-accounts"><summary>Removed accounts (${removed.length})</summary><p>Removed accounts are turned off and left out of every list. Restoring one brings it back turned off.</p>${table(
          ['Account', 'Dealership', 'Removed', ''],
          removed.map((a) => [esc(a['display_name']), esc(a['dealership_name']), fmtTime(a['removed_at']), postButton(adminPath('accounts', String(a['account_id']), 'restore'), 'Restore', s.csrf)]),
          '',
        )}</details>`
      : '';
    showPage(
      ctx.res,
      s,
      'Accounts',
      `${blockerSummary(blockers)}${table(headers, rows, 'No accounts yet.')}${removedSection}
<p>Each account lives on one box and opens only the web address shown here. Turning an account off stops new work for it at once; turning it back on leaves it waiting for a check or a new sign-in. An account moves only to another working box of the same dealership.</p>
<h2>Add a salesperson account</h2>
<p>Testmarket only. "Authorized by" records who at the dealership said yes to this account; it is kept in the audit log. It is not the employee consent text: the owner has not decided that wording yet, so it is not on this page <small>(owner decision O06)</small>.</p>
${addForm(devices, s.csrf)}
<p>Removing an account's browser profile from the box (for example after the box is revoked) is not done from here: it waits for the owner's decision on how long account data is kept <small>(owner decision O06)</small>.</p>
<p>Open listings and new listings today count against the <a href="/admin/policies">listing policy</a> of the dealership (testmarket only). "Browser" is what the box last said about the account's browser and sign-in.</p>${
        remote
          ? `
<h2>Remote sign-in links</h2>
<p>While an account's sign-in is open, an admin can make a one-time link so the salesperson signs in from their own phone or computer, outside the dealership. One link opens one account's sign-in screen, for one browser, for ${esc(remote.settings.linkMinutes)} minutes at most. "Authorized by" records who said yes; it is kept in the audit log. It is not the employee consent text: the owner has not decided that wording yet, so it is not on this page <small>(owner decision O06)</small>.</p>
<p>A remote sign-in invite lasts ${esc(remote.settings.inviteDays)} days and needs no open sign-in: the salesperson presses Start when ready and the device opens a fresh sign-in, as when staff start one. One account, one browser, at most 6 starts a day. It ends when a sign-in it started finishes, when staff turn it off or make a newer one, or when the account is turned off.</p>`
          : ''
      }`,
    );
  });

  kit.action('/admin/accounts/:accountId/remote-sign-in-link', async (ctx, s, form) => {
    const remote = remoteSignInFor(cloud);
    if (!remote) throw new HttpError(404, 'NOT_FOUND');
    const created = await createSignInLink(cloud, s.staff, ctx.params['accountId']!, formText(form, 'authorized_by'));
    const account = (await listAccounts(cloud, s.staff)).find((a) => a['account_id'] === created.account_id);
    showPage(ctx.res, s, 'Remote sign-in link', linkShownOnce(account, created.url, created.expires_at, remote.settings.linkMinutes));
  });

  kit.action('/admin/accounts/:accountId/remote-sign-in-invite', async (ctx, s, form) => {
    const remote = remoteSignInFor(cloud);
    if (!remote) throw new HttpError(404, 'NOT_FOUND');
    const created = await createSignInInvite(cloud, s.staff, ctx.params['accountId']!, formText(form, 'authorized_by'));
    const account = (await listAccounts(cloud, s.staff)).find((a) => a['account_id'] === created.account_id);
    showPage(ctx.res, s, 'Remote sign-in invite', inviteShownOnce(account, created.url, created.expires_at, remote.settings.inviteDays));
  });

  // The salesperson's Sold page (sold-2): every route answers 404 while the Sold page is off.
  kit.action('/admin/accounts/:accountId/sold-link', async (ctx, s) => {
    if (!soldPageFor(cloud)) throw new HttpError(404, 'NOT_FOUND');
    const made = await createRepSoldLink(cloud, s.staff, ctx.params['accountId']!);
    const account = (await listAccounts(cloud, s.staff)).find((a) => a['account_id'] === made.account_id);
    const nonce = randomToken(18);
    const html = renderPage({ title: 'Sold page link', staff: s.staff, csrf: s.csrf, path: s.path, platformStatus: s.platformStatus, replyCount: s.replyCount, body: `${soldLinkShownOnce(account, made.url, nonce)}<script nonce="${nonce}">${COPY_SCRIPT}</script>` });
    // Shown once: never cached, and the only script allowed is the Copy button's.
    ctx.res.setHeader('cache-control', 'no-store');
    ctx.res.setHeader('content-security-policy', `${DASHBOARD_CSP}; script-src 'nonce-${nonce}'`);
    ctx.res.setHeader('x-frame-options', 'DENY');
    ctx.res.setHeader('x-content-type-options', 'nosniff');
    ctx.res.setHeader('referrer-policy', 'no-referrer');
    sendHtml(ctx.res, 200, html);
  });

  kit.action('/admin/accounts/:accountId/sold-off', async (ctx, s) => {
    if (!soldPageFor(cloud)) throw new HttpError(404, 'NOT_FOUND');
    await turnOffRepSold(cloud, s.staff, ctx.params['accountId']!);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/sold-devices/:deviceId/forget', async (ctx, s) => {
    if (!soldPageFor(cloud)) throw new HttpError(404, 'NOT_FOUND');
    await forgetRepSoldDevice(cloud, s.staff, ctx.params['accountId']!, ctx.params['deviceId']!);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/remote-sign-in-invites/:inviteId/revoke', async (ctx, s) => {
    if (!remoteSignInFor(cloud)) throw new HttpError(404, 'NOT_FOUND');
    await revokeSignInInvite(cloud, s.staff, ctx.params['inviteId']!);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/remote-sign-in-links/:linkId/revoke', async (ctx, s) => {
    if (!remoteSignInFor(cloud)) throw new HttpError(404, 'NOT_FOUND');
    await revokeSignInLink(cloud, s.staff, ctx.params['linkId']!);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/add', async (ctx, s, form) => {
    const baseUrl = formText(form, 'base_url');
    const deviceId = formText(form, 'device_id');
    if (!deviceId || !baseUrl) throw new HttpError(400, 'INVALID_INPUT', 'Pick a box and give the test marketplace web address.');
    const handle = formText(form, 'handle');
    await addSalespersonAccount(
      cloud,
      s.staff,
      { deviceId, displayName: formText(form, 'display_name'), platformBaseUrl: baseUrl, externalHandle: handle || null },
      formText(form, 'authorized_by'),
    );
    redirect(ctx.res, '/admin/accounts');
  });

  // The Facebook posting switch (D47): setFacebookPosting refuses anyone but a platform_admin (403), a testmarket
  // account, another tenant's account (404) and an account failing the Facebook account rules, and audits each change.
  kit.action('/admin/accounts/:accountId/facebook-posting', async (ctx, s, form) => {
    const enabled = formText(form, 'enabled');
    if (enabled !== 'on' && enabled !== 'off') throw new HttpError(400, 'INVALID_INPUT', 'Say whether to switch Facebook posting on or off.');
    await setFacebookPosting(cloud, s.staff, ctx.params['accountId']!, enabled === 'on');
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/reply-mode', async (ctx, s, form) => {
    const mode = formText(form, 'mode');
    if (!isReplyMode(mode)) throw new HttpError(400, 'INVALID_INPUT', 'Choose Off, Review each reply or Automatic.');
    await setReplyMode(cloud, s.staff, ctx.params['accountId']!, mode);
    // The setup page sends its own address along, so the person lands back on the step they were on.
    const back = formText(form, 'back');
    redirect(ctx.res, /^\/admin\/dealerships\/[A-Za-z0-9_-]+\/setup$/.test(back) ? `${back}?done=replies` : '/admin/accounts');
  });

  // #482: setReviewBooking checks the account's dealership group (404) and the admin role (403), and audits the change.
  kit.action('/admin/accounts/:accountId/review-booking', async (ctx, s, form) => {
    const enabled = formText(form, 'enabled');
    if (enabled !== 'on' && enabled !== 'off') throw new HttpError(400, 'INVALID_INPUT', 'Say whether to switch Book and send on or off.');
    await setReviewBooking(cloud, s.staff, ctx.params['accountId']!, enabled === 'on');
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/remove', async (ctx, s) => {
    await setAccountRemoved(cloud, s.staff, ctx.params['accountId']!, true);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/restore', async (ctx, s) => {
    await setAccountRemoved(cloud, s.staff, ctx.params['accountId']!, false);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/disable', async (ctx, s) => {
    await setAccountEnabled(cloud, s.staff, ctx.params['accountId']!, false);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/enable', async (ctx, s) => {
    await setAccountEnabled(cloud, s.staff, ctx.params['accountId']!, true);
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/move', async (ctx, s, form) => {
    const deviceId = formText(form, 'device_id');
    if (!deviceId) throw new HttpError(400, 'INVALID_INPUT', 'Pick the box to move the account to.');
    await moveAccount(cloud, s.staff, ctx.params['accountId']!, deviceId);
    redirect(ctx.res, '/admin/accounts');
  });

  // Rename (dsh-2): renameAccount, as POST /v1/admin/accounts/:id/rename, with the same limits (name 1 to 80
  // characters, username up to 120, empty for none). The service checks the tenant, refuses while a sign-in is open or
  // the account has work in progress, and audits ACCOUNT_RENAMED. Like the API, any staff role may rename.
  kit.page('/admin/accounts/:accountId/rename', async (ctx, s) => {
    const account = await getAccountForStaff(cloud, s.staff, ctx.params['accountId']!);
    const id = String(account['account_id']);
    showPage(
      ctx.res,
      s,
      `Rename ${String(account['display_name'])}`,
      `<form method="post" action="${esc(adminPath('accounts', id, 'rename'))}">${csrfField(s.csrf)}
<label>Salesperson name <input name="display_name" value="${esc(account['display_name'])}" maxlength="${RENAME_NAME_MAX}" required></label>
<label>Username on the platform (empty for none) <input name="handle" value="${esc(account['external_handle'] ?? '')}" maxlength="${RENAME_HANDLE_MAX}"></label>
<button type="submit">Save</button></form>
<p>The account cannot be renamed while its sign-in is open or while it has work in progress. ${link('/admin/accounts', 'Back to accounts')}</p>`,
    );
  });

  kit.action('/admin/accounts/:accountId/rename', async (ctx, s, form) => {
    const account = await getAccountForStaff(cloud, s.staff, ctx.params['accountId']!);
    const displayName = formText(form, 'display_name');
    const handle = formText(form, 'handle');
    if (displayName.length < 1 || displayName.length > RENAME_NAME_MAX || handle.length > RENAME_HANDLE_MAX) {
      throw new HttpError(400, 'INVALID_INPUT', `Give a name of 1 to ${RENAME_NAME_MAX} characters and a username of up to ${RENAME_HANDLE_MAX}.`);
    }
    await renameAccount(cloud, s.staff, String(account['account_id']), { displayName, externalHandle: handle || null });
    redirect(ctx.res, '/admin/accounts');
  });

  kit.action('/admin/accounts/:accountId/sync-inbox', async (ctx, s) => {
    const account = await getAccountForStaff(cloud, s.staff, ctx.params['accountId']!);
    assertTestmarketAccount(account);
    const { job } = await requestInboxSync(cloud, s.staff, String(account['account_id']));
    redirect(ctx.res, adminPath('jobs', String(job['job_id'])));
  });
}
