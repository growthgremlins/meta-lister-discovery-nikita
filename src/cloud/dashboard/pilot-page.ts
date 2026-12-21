import { HttpError, redirect, type RouteContext } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { DEFAULT_APPROVAL_MINUTES, MAX_APPROVAL_MINUTES, approvePilotWork, type PilotPreview } from '../services/pilot-gate.js';
import {
  MAX_DAILY_LIMIT,
  MAX_GAP_MINUTES,
  MAX_RAMP_DAYS,
  MAX_WINDOWS,
  POLICY_KINDS,
  assignPilotVehicle,
  createGapMinutes,
  allowStoppedCreatesAgain,
  endPilotAssignment,
  getPilotPolicy,
  insideWindows,
  lastBrakeClear,
  lastBrakeClearSql,
  localTime,
  rampLimit,
  setPilotPolicy,
  setPilotUnattended,
  stoppedCreatesToday,
  warmUpPhase,
  type PolicyKind,
  type PolicyView,
  type PostingWindow,
  usageCountedSql,
} from '../services/pilot-policy.js';
import { previewListingWork, requestListingCreate, requestListingRetire, requestListingUpdate } from '../services/jobs.js';
import { MAX_CITIES_PER_ACCOUNT, getAccountCities, setAccountCities, type AccountCitiesView } from '../services/account-locations.js';
import { activePause } from '../services/controls.js';
import { controlHeldSql } from '../services/live-view.js';
import type { ListingPackage } from '../../shared/protocol.js';
import { formText, formWholeNumber, type DashboardKit, type DashboardSession } from './kit.js';
import { adminPath, badge, csrfField, describeError, esc, facts, fmtTime, isAdmin, link, SETUP_NAV_PATH, showPage, table } from './layout.js';
import { getAccountForStaff, listListings } from './queries.js';
import { phaseOneBox, phaseOneProgress, phaseOneProgressBlock, savesLimit, type Phase1Progress } from './setup-page.js';
import { ACCOUNT_STATUS_WORDS, ERROR_TITLES, JOB_KIND_WORDS, lookupWord, spacingWords, warmUpLabel, wordFor } from './words.js';

/*
 * Per-person posting controls of a Facebook pilot account (task dsh-2-dashboard-pilot-controls). Every form calls the
 * same service as the pilot JSON routes (/v1/admin/pilot/...) and the pilot CLI: setPilotPolicy, setPilotUnattended,
 * assignPilotVehicle, endPilotAssignment, previewListingWork, approvePilotWork and requestListing*. The page adds no
 * rule of its own: approvals, the daily ramp (D43), one active job per account, UNKNOWN handling, the identity-hold
 * pause, stops and pauses and dedupe all stay in those services. Writes are for admins (the services refuse operators
 * too); the dashboard checks it first so an operator gets one plain message. Results are testmarket only until O01/O02.
 * Auto replies and GHL booking are not on this page.
 * Cities (cty-1, D46): the person's allowed-city list, through getAccountCities / setAccountCities (admins, audited);
 * each new listing takes the next active city, which the preview shows inside the approved payload.
 */

const NOT_POSTING_YET = 'Posting is not turned on for this account yet. Finish Setup for its dealership and press Start warm-up there; the hours and limits open here afterwards.';

/** Plain words for the refusals of the pilot services (ERROR_WORDS has none for these codes). */
const PILOT_WORDS: Readonly<Record<string, string>> = {
  NOT_A_PILOT_ACCOUNT: NOT_POSTING_YET,
  NOT_THE_PILOT_ACCOUNT: NOT_POSTING_YET,
  NOT_BRAKED: 'The box has not stopped new listings on this account today, so there is nothing to let through.',
  ACCEPTANCE_REF_REQUIRED: 'Type the acceptance reference of the accepted run to turn unattended on.',
  ACCEPTANCE_REF_NOT_NEW: 'That acceptance reference is already recorded for this account. Wider limits need a new accepted run and its new reference.',
  PILOT_NOT_UNATTENDED: 'Turn unattended on first. An acceptance reference with the limits is only for an account that is already unattended.',
  BAD_ACTIVE_HOURS: 'The end of each posting window must be after the start, for example 07:00-10:00, and the windows may not overlap.',
  REASON_REQUIRED: 'Give a reason. It is kept in the audit log.',
  VEHICLE_ALREADY_ASSIGNED: 'This car is already assigned to another person. Only a Dreidas admin can assign it to a second person, with a note.',
  NOTE_REQUIRED: 'Assigning a car to a second person needs a note that says why.',
  BAD_NOTE: 'Keep the note to 300 characters.',
  ASSIGNMENT_NOT_ACTIVE: 'This assignment is no longer active. Reload the page to see the current cars.',
  VEHICLE_NOT_ASSIGNED: 'This car is not assigned to this person. Assign it first.',
  PILOT_APPROVAL_REQUIRED: 'This work needs an approval of its exact payload first: preview it, check it, approve it, then request it.',
  BAD_APPROVAL_MINUTES: `An approval lasts from 1 to ${MAX_APPROVAL_MINUTES} minutes.`,
  BAD_APPROVAL_KIND: 'Only a create, update or retire of a listing can be approved here.',
  BAD_PAYLOAD_SHA256: 'The payload fingerprint is not valid. Preview the listing again.',
  WORK_PAUSED: 'Work is paused for this dealership or for everyone. Resume it first.',
  PLATFORM_NOT_OPEN: 'Live Facebook work is not open for this account.',
  NO_SUCH_ASSIGNMENT: 'That assignment was not found. Reload the page.',
  NO_SUCH_VEHICLE: 'That car was not found in this dealership.',
};

/** Notices after a change; the page shows only these fixed texts, never words taken from the address. */
const DONE_WORDS: Readonly<Record<string, string>> = {
  saved: 'Policy saved.',
  supervised: 'Policy saved. The limits are wider than the accepted run, so unattended is now off: the account is supervised again until a Dreidas admin types a new acceptance reference.',
  kept: 'Saved. Posting stays on with the new limits. The warm-up count started again at day 1 today.',
  restarted: 'Policy saved with the new acceptance reference. Unattended stays on and the ramp restarted at day 1 today.',
  'unattended-on': 'Unattended is on. The ramp starts at day 1 today.',
  'unattended-off': 'Unattended is off. The account is supervised: every listing needs an approval again.',
  assigned: 'Car assigned.',
  'already-assigned': 'That car was already assigned to this person.',
  ended: 'Assignment ended.',
  cities: 'Cities saved.',
  'tries-again': 'Done. The box may try new listings on this account again today. If it stops three more times today, it waits until tomorrow.',
};

const KIND_WORDS = (kind: string) => wordFor(JOB_KIND_WORDS, kind);

const postingPath = (accountId: string, ...rest: string[]) => adminPath('accounts', accountId, 'posting', ...rest);

/** A refusal of a service, in plain words, with a way back to the posting controls. Other errors go to the kit. */
function refusal(ctx: RouteContext, s: DashboardSession, accountId: string, err: unknown): void {
  if (!(err instanceof HttpError)) throw err;
  const text = lookupWord(PILOT_WORDS, err.code) ?? describeError(err).text;
  showPage(
    ctx.res,
    s,
    ERROR_TITLES[err.status] ?? 'That did not work',
    // A refusal of the page itself must not link back to the page (it would refuse again): it leads to Setup.
    `<p class="problem">${esc(text)}</p><p>${
      err.code === 'NOT_A_PILOT_ACCOUNT' || err.code === 'NOT_THE_PILOT_ACCOUNT' || err.status === 403 || err.status === 404
        ? `<a class="btn primary" data-back="setup" href="${SETUP_NAV_PATH}">Go to Setup</a>`
        : link(postingPath(accountId), 'Back to posting controls')
    }</p>`,
    err.status,
  );
}

/** Admins only: the pilot services refuse operators as well; this gives them one plain message. */
function assertAdmin(s: DashboardSession): void {
  if (!isAdmin(s.staff)) throw new HttpError(403, 'ADMIN_ONLY');
}

interface Today {
  rampDay: number | null;
  used: Record<PolicyKind, number>;
  /** The times of the new listings of the last hour, oldest first (the hourly cap, D48). */
  createsLastHour: Date[];
  /** The time of the last new listing, for the spacing (D48); null when there is none. */
  lastCreateAt: Date | null;
}

/** Today's ramp day and unattended use per kind, counted in the dealership's time zone as admitUnattendedWork does. */
async function todayOf(cloud: Cloud, policy: PolicyView, now: Date): Promise<Today> {
  const local = localTime(now, policy.time_zone);
  const rampDay = policy.activated_at ? Math.max(1, local.day - localTime(new Date(policy.activated_at), policy.time_zone).day + 1) : null;
  // #374: what admitUnattendedWork counts, so a Dreidas admin's clear shows here at once.
  const clear = lastBrakeClearSql(await lastBrakeClear(cloud.db, policy.account_id, now));
  const recent = await cloud.db.query(`SELECT pu.kind, pu.used_at FROM pilot_usage pu WHERE pu.account_id = $1 AND pu.used_at > $2::timestamptz AND pu.used_at <= $3::timestamptz AND ${usageCountedSql('$4')}`, [
    policy.account_id,
    new Date(now.getTime() - 49 * 3_600_000).toISOString(),
    now.toISOString(),
    clear,
  ]);
  const used = Object.fromEntries(POLICY_KINDS.map((k) => [k, 0])) as Record<PolicyKind, number>;
  const createsLastHour: Date[] = [];
  for (const r of recent) {
    const kind = String(r['kind']) as PolicyKind;
    const at = new Date(r['used_at']);
    if (kind in used && localTime(at, policy.time_zone).day === local.day) used[kind] += 1;
    if (kind === 'CREATE_LISTING' && at.getTime() > now.getTime() - 3_600_000) createsLastHour.push(at);
  }
  createsLastHour.sort((a, b) => a.getTime() - b.getTime());
  // The same "last new listing" admitUnattendedWork measures the spacing from: no time limit, nothing after now.
  const last = await cloud.db.one(
    `SELECT max(pu.used_at) AS at FROM pilot_usage pu WHERE pu.account_id = $1 AND pu.kind = 'CREATE_LISTING' AND pu.used_at <= $2::timestamptz AND ${usageCountedSql('$3')}`,
    [policy.account_id, now.toISOString(), clear],
  );
  return { rampDay, used, createsLastHour, lastCreateAt: last?.['at'] ? new Date(last['at']) : null };
}

/** The D48 warm-up phase of an unattended account in words, and its Phase 1 box while it is in Phase 1. */
function phaseSection(policy: PolicyView, now: Date, progress: Phase1Progress | null): string {
  if (policy.mode !== 'UNATTENDED' || !policy.activated_at) return '';
  const phase = warmUpPhase(policy, now);
  const label = warmUpLabel(phase, policy.daily_ramp);
  return `<p>Warm-up: <strong data-testid="warm-up-phase">${esc(label.text)}</strong></p>${phase.phase === 1 ? `${phaseOneBox(policy.account_id)}${progress ? phaseOneProgressBlock(policy.account_id, savesLimit(policy.allowed_kinds, policy.daily_ramp, phase.ramp_day), progress) : ''}` : ''}`;
}

function todaySection(policy: PolicyView, today: Today, now: Date, progress: Phase1Progress | null): string {
  const day = today.rampDay ?? 1;
  const rows = POLICY_KINDS.map((kind) => {
    const text = policy.allowed_kinds.includes(kind) ? `${today.used[kind]} of ${rampLimit(policy.daily_ramp, day, kind)}` : 'Not allowed';
    return [esc(KIND_WORDS(kind)), `<span data-testid="today-${kind}">${esc(text)}</span>`];
  });
  return `<h2>Today&#39;s counts</h2>
<p>Ramp day: <strong data-testid="ramp-day">${today.rampDay === null ? 'Not started' : esc(today.rampDay)}</strong>${
    today.rampDay === null ? ' <small>(day 1 is the day unattended is turned on)</small>' : ''
  }. Counted in the dealership's time zone (${esc(policy.time_zone)}). Only unattended work counts against the day's limit; supervised work is approved one listing at a time.</p>
${phaseSection(policy, now, progress)}
${table(['Kind', 'Unattended today, of the day\'s limit'], rows, '')}`;
}

function rampTable(policy: PolicyView): string {
  if (policy.daily_ramp.length === 0) return '<p>No daily ramp yet: unattended work is held at 0 per day.</p>';
  const kinds = POLICY_KINDS.filter((k) => policy.daily_ramp.some((d) => d[k] !== undefined));
  // One row per ramp day or spacing entry, whichever list is longer; the last entry of each holds afterwards.
  const days = Math.max(policy.daily_ramp.length, policy.create_gap_minutes.length);
  const rows = Array.from({ length: days }, (_, i) => [
    esc(`Day ${i + 1}${i === days - 1 ? ' and later' : ''}`),
    ...kinds.map((k) => esc(rampLimit(policy.daily_ramp, i + 1, k))),
    `<span data-testid="ramp-spacing-${i + 1}">${esc(spacingWords(createGapMinutes(policy.create_gap_minutes, i + 1)))}</span>`,
  ]);
  return table(['Day', ...kinds.map(KIND_WORDS), 'Spacing between new listings'], rows, '');
}

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The minutes of the "HH:MM-HH:MM" posting windows, as the policy view writes them; one that does not parse is left out. */
function windowsOf(policy: PolicyView): PostingWindow[] {
  return policy.active_windows.flatMap((text) => {
    const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(text);
    return m ? [{ from: Number(m[1]) * 60 + Number(m[2]), to: Number(m[3]) * 60 + Number(m[4]) }] : [];
  });
}

/**
 * The posting status in one plain sentence (dsh-4), from the reasons the services already use: an open pause
 * (activePause, WORK_PAUSED), the account not Ready, a Facebook identity hold, a take-control hold, unattended not in
 * effect (PILOT_NOT_UNATTENDED), outside the active hours (PILOT_OUTSIDE_ACTIVE_HOURS) and today's limits reached
 * (PILOT_DAILY_LIMIT). It only describes; the services decide.
 */
async function postingStatus(cloud: Cloud, account: Row, policy: PolicyView, today: Today, now: Date, braked = false): Promise<string> {
  const held: string[] = [];
  const pause = await activePause(cloud.db, String(account['tenant_id']), String(account['dealership_id']));
  if (pause === 'PLATFORM') held.push('the whole platform is paused');
  if (pause === 'DEALERSHIP') held.push('the dealership is paused');
  if (account['status'] !== 'READY') held.push(`the account is not Ready (${wordFor(ACCOUNT_STATUS_WORDS, account['status'])})`);
  if (account['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED') held.push('identity hold: Facebook asks the salesperson to confirm who they are');
  const control = await cloud.db.one(`SELECT 1 AS held FROM accounts a WHERE a.account_id = $1 AND ${controlHeldSql('a')}`, [account['account_id']]);
  if (control) held.push('an admin has control of the browser (take-control hold)');
  if (held.length > 0) return `Off or held: ${held.join('; ')}. No new job starts for this person until that changes.`;
  if (!policy.unattended_effective) {
    const why = policy.mode === 'UNATTENDED' && !policy.global_unattended_setting ? ' (this account is set to unattended, but the cloud runs with unattended switched off)' : '';
    return `Supervised: staff preview each listing and it runs only after the owner approves it${why}. Unattended is off.`;
  }
  const windows = windowsOf(policy);
  const local = localTime(now, policy.time_zone);
  if (windows.length > 0 && !insideWindows(windows, local.minute)) {
    const starts = windows.map((w) => w.from).sort((a, b) => a - b);
    const later = starts.find((from) => from > local.minute);
    const when = later !== undefined ? hhmm(later) : `${hhmm(starts[0]!)} tomorrow`;
    return `Unattended, waiting: next posting window starts at ${when} (${policy.time_zone}).`;
  }
  const day = today.rampDay ?? 1;
  const open = policy.allowed_kinds.filter((k) => today.used[k] < rampLimit(policy.daily_ramp, day, k));
  if (open.length === 0) return 'Unattended, waiting: today\'s daily limits are reached (or no kind is allowed); more work runs tomorrow.';
  if (braked && open.includes('CREATE_LISTING')) {
    const rest = open.filter((k) => k !== 'CREATE_LISTING');
    return `Unattended, but new listings wait: the box stopped several new listings today before anything was sent (see below).${rest.length > 0 ? ` Still running: ${rest.map(KIND_WORDS).join(', ')}.` : ''}`;
  }
  // The hourly cap and the spacing hold new listings only; they explain the wait when new listings are all that is open.
  if (open.length === 1 && open[0] === 'CREATE_LISTING') {
    const cap = policy.creates_per_hour;
    const n = today.createsLastHour.length;
    if (cap !== null && n >= cap) {
      const free = new Date(today.createsLastHour[n - cap]!.getTime() + 3_600_000);
      return `Unattended, waiting: ${n} listings in the last hour (at most ${cap} an hour); the next can start after ${hhmm(localTime(free, policy.time_zone).minute)}.`;
    }
    const gap = createGapMinutes(policy.create_gap_minutes, day);
    if (gap > 0 && today.lastCreateAt && now.getTime() - today.lastCreateAt.getTime() < gap * 60_000) {
      const next = localTime(new Date(today.lastCreateAt.getTime() + gap * 60_000), policy.time_zone);
      return `Unattended, waiting: spacing, next listing after ${hhmm(next.minute)}${next.day !== local.day ? ' tomorrow' : ''}.`;
    }
  }
  return `Unattended: posting on its own within today's limits and the allowed hours (${open.map(KIND_WORDS).join(', ')}).`;
}

/**
 * The new listings the box stopped today before sending, once the brake holds (NOT_SENT_CREATES_PER_DAY), and (#374)
 * those it stopped before Publish, which count toward the day: where to see why, and for a Dreidas admin the button
 * that lets the account try again today (owner 2026-12-09).
 */
function stoppedSection(accountId: string, brake: { today: number; braked: boolean; beforePublish: number }, s: DashboardSession): string {
  const admin = s.staff.role === 'platform_admin';
  const said: string[] = [];
  if (brake.braked) said.push(`The box stopped ${brake.today} new listings on this account today before anything was sent.`);
  if (brake.beforePublish > 0) {
    const one = brake.beforePublish === 1;
    said.push(
      `The box stopped ${brake.beforePublish} new listing${one ? '' : 's'} on this account today after opening Facebook's form, before pressing Publish. Nothing was published, but ${one ? 'it counts' : 'they count'} toward today's number.`,
    );
  }
  return `<p class="problem" data-testid="creates-stopped">${esc(said.join(' '))} Fix the reason first: it is on the ${link('/admin/exceptions', 'Issues')} page. New listings try again tomorrow${admin ? ', or now:' : '.'}</p>${
    admin
      ? `<form method="post" action="${esc(postingPath(accountId, 'stopped-again'))}">${csrfField(s.csrf)}<button type="submit" data-testid="creates-try-again">Let it try new listings again today</button></form>`
      : ''
  }`;
}

/** What needs approval, from the policy as it is (dsh-4). The approval rules themselves live in the pilot gate. */
function approvalSection(policy: PolicyView): string {
  const unattended = policy.unattended_effective
    ? `<p>Unattended is in effect (acceptance reference ${esc(policy.acceptance_ref ?? '')}): the allowed kinds (${esc(policy.allowed_kinds.map(KIND_WORDS).join(', ') || 'none')}) run without a new approval, within today's limits and the allowed hours. Everything else still needs an approval.</p>`
    : '<p>Unattended is not in effect, so every listing, update and take-down needs an approval.</p>';
  return `<h2>Approval requirements</h2>${unattended}
<p>An approval is given here: preview the exact listing (its fields and sha256) from Assigned vehicles or Live listings, approve that payload, then request it. An approval lasts ${esc(DEFAULT_APPROVAL_MINUTES)} minutes unless you set another time (at most ${esc(MAX_APPROVAL_MINUTES)}). Every live Facebook action still needs the owner's approval for that operation.</p>`;
}

/** Per kind, the ramp as plain per-day numbers ("1, 2, 3"), the way the form takes it. */
const rampText = (policy: PolicyView, kind: PolicyKind): string =>
  policy.daily_ramp.some((d) => d[kind] !== undefined) ? policy.daily_ramp.map((d) => d[kind] ?? 0).join(', ') : '';

function policyForm(accountId: string, policy: PolicyView, s: DashboardSession): string {
  const platform = s.staff.role === 'platform_admin';
  const kinds = POLICY_KINDS.map(
    (k) => `<label><input type="checkbox" name="kinds" value="${esc(k)}"${policy.allowed_kinds.includes(k) ? ' checked' : ''}> ${esc(KIND_WORDS(k))}</label>`,
  ).join('');
  const ramps = POLICY_KINDS.map(
    (k) => `<label>${esc(KIND_WORDS(k))} per day <input name="ramp_${esc(k)}" value="${esc(rampText(policy, k))}" placeholder="for example 1, 2, 3, 5"></label>`,
  ).join('');
  const windows = Array.from(
    { length: MAX_WINDOWS },
    (_, i) => `<label>Window ${i + 1} <input name="window_${i}" value="${esc(policy.active_windows[i] ?? '')}" maxlength="11" placeholder="07:00-10:00"></label>`,
  ).join('');
  return `<form method="post" action="${esc(postingPath(accountId, 'policy'))}">${csrfField(s.csrf)}
<fieldset><legend>Allowed kinds</legend>${kinds}</fieldset>
<fieldset><legend>Daily ramp</legend><p>One number per day, separated by commas: the first number is day 1. The last number holds for every later day. A kind left empty is held at 0. At most ${esc(MAX_RAMP_DAYS)} days and ${esc(MAX_DAILY_LIMIT)} per day.</p>${ramps}</fieldset>
<label>Replies per hour <input name="replies_per_hour" value="${esc(policy.replies_per_hour)}" inputmode="numeric"></label>
<fieldset><legend>Posting windows</legend><p>Up to ${esc(MAX_WINDOWS)} windows in the dealership's time zone, for example 07:00-10:00. New listings start only inside a window. Leave a box empty for no window; 24:00 may end a window.</p>${windows}</fieldset>
<label>New listings per hour, at most (empty: no limit) <input name="creates_per_hour" value="${esc(policy.creates_per_hour ?? '')}" inputmode="numeric"></label>
<label>Spacing between two new listings, minutes per day (for example 1440, 120, 0: the first number is day 1 and the last holds afterwards; empty: no spacing) <input name="gap_minutes" value="${esc(policy.create_gap_minutes.join(', '))}"></label>
${
  platform
    ? `<label>New acceptance reference (only for an account that is already unattended and only after a new accepted run; it restarts the ramp at day 1 today) <input name="acceptance_ref" maxlength="300"></label>`
    : ''
}
${platform ? '<p>Raising a limit keeps posting on and starts the warm-up count again at day 1 today.</p>' : '<p class="problem"><strong>Raising any limit here turns automatic posting off</strong> until a Dreidas admin starts it again. Lowering a limit keeps it on.</p>'}
<button type="submit">Save policy</button></form>`;
}

function unattendedForms(accountId: string, policy: PolicyView, s: DashboardSession): string {
  const on = `<p>Only a Dreidas admin can turn unattended on, with the acceptance reference of an accepted run. The ramp starts at day 1 that day.</p>
<form method="post" action="${esc(postingPath(accountId, 'unattended-on'))}">${csrfField(s.csrf)}
<label>Acceptance reference of the accepted run <input name="acceptance_ref" maxlength="300" required></label>
<button type="submit">Turn unattended on</button></form>`;
  const off = `<details data-stop-posting="${esc(accountId)}"><summary>Stop automatic posting</summary><p>This turns automatic posting off for this account. Every listing then waits for an approval until a Dreidas admin starts it again.</p><form method="post" action="${esc(postingPath(accountId, 'unattended-off'))}">${csrfField(s.csrf)}
<label>Reason <input name="reason" maxlength="300" required></label>
<button type="submit">Turn unattended off</button></form></details>`;
  const global = policy.global_unattended_setting
    ? ''
    : '<p class="callout">The cloud runs with unattended switched off (META_LISTER_PILOT_UNATTENDED), so nothing runs unattended even when this account says so.</p>';
  return `${global}${on}${off}`;
}

function vehicleText(v: Row): string {
  return [v['year'], v['make'], v['model'], v['trim']].filter((x) => x !== null && x !== undefined && x !== '').join(' ') + (v['stock_number'] ? ` (stock ${v['stock_number']})` : '');
}

function assignmentsSection(accountId: string, policy: PolicyView, vehicles: Row[], s: DashboardSession): string {
  const byId = new Map(vehicles.map((v) => [String(v['vehicle_id']), v]));
  const rows = policy.assignments.map((a) => {
    const v = byId.get(a.vehicle_id);
    return [
      `${v ? esc(vehicleText(v)) : ''}<br><small>${esc(a.vehicle_id)}</small>`,
      `${fmtTime(a.assigned_at)}${a.allow_duplicate ? ` ${badge('Also assigned elsewhere', 'warn')}` : ''}`,
      esc(a.note ?? ''),
      `<form method="post" action="${esc(postingPath(accountId, 'preview'))}" class="inline">${csrfField(s.csrf)}<input type="hidden" name="kind" value="CREATE_LISTING"><input type="hidden" name="vehicle_id" value="${esc(a.vehicle_id)}"><button type="submit">Preview new listing</button></form>
<form method="post" action="${esc(postingPath(accountId, 'assignments', a.assignment_id, 'end'))}">${csrfField(s.csrf)}<label>Note (optional) <input name="note" maxlength="300"></label><button type="submit">End assignment</button></form>`,
    ];
  });
  const options = vehicles.map((v) => `<option value="${esc(v['vehicle_id'])}">${esc(vehicleText(v))}</option>`).join('');
  const duplicate =
    s.staff.role === 'platform_admin'
      ? '<label><input type="checkbox" name="allow_duplicate" value="yes"> Also assign it when another person has it (needs a note)</label>'
      : '';
  return `<h2>Assigned vehicles</h2>
${table(['Car', 'Assigned', 'Note', 'Actions'], rows, 'No cars assigned yet. This person lists only assigned cars.')}
<h3>Assign a car</h3>
<form method="post" action="${esc(postingPath(accountId, 'assign'))}">${csrfField(s.csrf)}
<label>Car <select name="vehicle_id" required>${options}</select></label>
<label>Note (optional) <input name="note" maxlength="300"></label>${duplicate}
<button type="submit">Assign</button></form>`;
}

function listingsSection(accountId: string, listings: Row[], s: DashboardSession): string {
  const button = (kind: string, listingId: string, label: string) =>
    `<form method="post" action="${esc(postingPath(accountId, 'preview'))}" class="inline">${csrfField(s.csrf)}<input type="hidden" name="kind" value="${esc(kind)}"><input type="hidden" name="listing_id" value="${esc(listingId)}"><button type="submit">${esc(label)}</button></form>`;
  const rows = listings.map((l) => {
    const id = String(l['listing_id']);
    return [`${link(adminPath('listings', id), vehicleText(l))}<br><small>${esc(id)}</small>`, `${button('UPDATE_LISTING', id, 'Preview update')} ${button('RETIRE_LISTING', id, 'Preview retire')}`];
  });
  return `<h3>Live listings</h3>${table(['Listing', 'Actions'], rows, 'No live listings for this person.')}`;
}

/** How many empty rows the cities form offers for new cities (never past the limit). */
const NEW_CITY_ROWS = 3;

function citiesSection(accountId: string, view: AccountCitiesView, s: DashboardSession): string {
  const rows = Math.min(MAX_CITIES_PER_ACCOUNT, view.cities.length + NEW_CITY_ROWS);
  const fields = Array.from({ length: rows }, (_, i) => {
    const city = view.cities[i];
    const active = city ? city.active : true;
    return `<li><label>City <input name="city_${i}" value="${esc(city?.label ?? '')}" maxlength="80"></label> <label><input type="checkbox" name="active_${i}" value="yes"${active ? ' checked' : ''}> Active</label></li>`;
  }).join('');
  return `<h2>City rotation</h2>
<p>Each new listing of this person takes the next active city of this list, in order, and starts again at the top after the last one. The city is part of the payload you approve. A car is still listed only once per person: the rotation never makes a second listing of a car. With no active city, listings carry no city.</p>
<p>Next city: <strong data-testid="next-city">${esc(view.next_city ?? 'None')}</strong></p>
<form method="post" action="${esc(postingPath(accountId, 'cities'))}">${csrfField(s.csrf)}
<p>Up to ${esc(MAX_CITIES_PER_ACCOUNT)} cities, 2 to 80 characters each: letters, spaces and . , ' - only. Clear a city's box to remove it; untick Active to skip it for now.</p>
<ol>${fields}</ol>
<button type="submit">Save cities</button></form>`;
}

/** The cities form as setAccountCities' input: rows in order, empty rows left out. */
function citiesInput(form: FormData): { cities: { label: string; active: boolean }[] } {
  const cities: { label: string; active: boolean }[] = [];
  for (let i = 0; i < MAX_CITIES_PER_ACCOUNT; i++) {
    const label = formText(form, `city_${i}`);
    if (label !== '') cities.push({ label, active: form.get(`active_${i}`) === 'yes' });
  }
  return { cities };
}

/** The kind and target named by a preview, approve or request form. */
interface WorkTarget {
  kind: 'CREATE_LISTING' | 'UPDATE_LISTING' | 'RETIRE_LISTING';
  vehicleId?: string;
  listingId?: string;
}

async function workTarget(cloud: Cloud, s: DashboardSession, accountId: string, form: FormData): Promise<WorkTarget> {
  const kind = formText(form, 'kind');
  if (kind === 'CREATE_LISTING') {
    const vehicleId = formText(form, 'vehicle_id');
    if (!vehicleId) throw new HttpError(400, 'INVALID_INPUT', 'Pick a car.');
    return { kind, vehicleId };
  }
  if (kind === 'UPDATE_LISTING' || kind === 'RETIRE_LISTING') {
    const listingId = formText(form, 'listing_id');
    // The listing must be this person's: the approval below is recorded for this account.
    const listing = listingId ? (await listListings(cloud, s.staff, { listingId }))[0] : undefined;
    if (!listing || listing['account_id'] !== accountId) throw new HttpError(404, 'NO_SUCH_LISTING');
    return { kind, listingId };
  }
  throw new HttpError(400, 'BAD_APPROVAL_KIND');
}

const targetFields = (target: WorkTarget) =>
  `<input type="hidden" name="kind" value="${esc(target.kind)}">${
    target.vehicleId !== undefined ? `<input type="hidden" name="vehicle_id" value="${esc(target.vehicleId)}">` : `<input type="hidden" name="listing_id" value="${esc(target.listingId)}">`
  }`;

const requestForm = (accountId: string, target: WorkTarget, s: DashboardSession) =>
  `<form method="post" action="${esc(postingPath(accountId, 'request'))}">${csrfField(s.csrf)}${targetFields(target)}<button type="submit">Request this ${esc(KIND_WORDS(target.kind).toLowerCase())}</button></form>`;

/** The exact payload: each field as the job will carry it, the canonical JSON that is hashed, and its sha256. */
function previewBody(accountId: string, preview: PilotPreview, target: WorkTarget, s: DashboardSession): string {
  const fieldRows: [string, string][] = [];
  const walk = (prefix: string, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(prefix ? `${prefix}.${k}` : k, v);
    } else {
      fieldRows.push([prefix, `<code>${esc(JSON.stringify(value ?? null))}</code>`]);
    }
  };
  walk('', preview.payload);
  const city = preview.kind === 'CREATE_LISTING' ? (preview.payload as { listing?: ListingPackage }).listing?.location : undefined;
  const cityRow: [string, string][] =
    preview.kind === 'CREATE_LISTING' ? [['City', `<span data-testid="preview-city">${esc(city ?? 'None (this person has no active city)')}</span>`]] : [];
  return `<p>${esc(KIND_WORDS(preview.kind))} for this person. This is the exact payload the job will carry; an approval covers this payload only. Any change to the car or the listing changes the fingerprint, and the request is then refused until the new payload is approved.</p>
${facts([
  ['Kind', esc(KIND_WORDS(preview.kind))],
  ['Operation key', `<code>${esc(preview.operation_key)}</code>`],
  ['Payload sha256', `<code data-testid="payload-sha256">${esc(preview.payload_sha256)}</code>`],
  ...cityRow,
])}
<h2>Payload fields</h2>${facts(fieldRows)}
<h2>Canonical payload (what the sha256 is taken over)</h2><pre data-testid="canonical-payload">${esc(preview.canonical_payload)}</pre>
<h2>Approve</h2>
<form method="post" action="${esc(postingPath(accountId, 'approve'))}">${csrfField(s.csrf)}${targetFields(target)}
<input type="hidden" name="payload_sha256" value="${esc(preview.payload_sha256)}">
<label>Approval lasts (minutes, 1 to ${esc(MAX_APPROVAL_MINUTES)}) <input name="minutes" value="${esc(DEFAULT_APPROVAL_MINUTES)}" inputmode="numeric"></label>
<button type="submit">Approve this exact payload</button></form>
<h2>Request</h2><p>The request is refused until this payload is approved.</p>${requestForm(accountId, target, s)}
<p>${link(postingPath(accountId), 'Back to posting controls')}</p>`;
}

/** Splits "1, 2, 3" into whole numbers; an empty field is an empty list. */
function perDayNumbers(raw: string, label: string): number[] {
  if (raw === '') return [];
  return raw.split(/[,\s]+/).filter((x) => x !== '').map((x) => {
    if (!/^\d+$/.test(x)) throw new HttpError(400, 'INVALID_INPUT', `${label}: type whole numbers separated by commas, for example 1, 2, 3.`);
    return Number(x);
  });
}

/** The posting windows of the form, empty boxes left out; setPilotPolicy checks the order and the overlaps. */
function windowsInput(form: FormData): string[] {
  const windows: string[] = [];
  for (let i = 0; i < MAX_WINDOWS; i++) {
    const text = formText(form, `window_${i}`);
    if (text === '') continue;
    if (!/^([01]\d|2[0-3]):[0-5]\d-(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(text)) {
      throw new HttpError(400, 'INVALID_INPUT', `Posting window ${i + 1}: type it like 07:00-10:00.`);
    }
    windows.push(text);
  }
  if (windows.length === 0) throw new HttpError(400, 'INVALID_INPUT', 'Give at least one posting window, for example 07:00-10:00.');
  return windows;
}

/** The spacing per day as whole minutes; an empty field is no spacing. */
function gapsInput(raw: string): number[] {
  if (raw === '') return [];
  const gaps = raw.split(/[,\s]+/).filter((x) => x !== '').map((x) => {
    if (!/^\d+$/.test(x)) throw new HttpError(400, 'INVALID_INPUT', 'Spacing: type whole numbers of minutes separated by commas, for example 1440, 120, 0.');
    return Number(x);
  });
  if (gaps.some((g) => g > MAX_GAP_MINUTES)) throw new HttpError(400, 'INVALID_INPUT', `Spacing: at most ${MAX_GAP_MINUTES} minutes (7 days) between two new listings.`);
  if (gaps.length > MAX_RAMP_DAYS) throw new HttpError(400, 'INVALID_INPUT', `Spacing: at most ${MAX_RAMP_DAYS} days.`);
  return gaps;
}

/** The policy form as setPilotPolicy's input: shorter per-kind lists keep their last number for the later days. */
function policyInput(form: FormData): Record<string, unknown> {
  const lists = new Map<PolicyKind, number[]>();
  for (const kind of POLICY_KINDS) {
    const numbers = perDayNumbers(formText(form, `ramp_${kind}`), `${KIND_WORDS(kind)} per day`);
    if (numbers.length > 0) lists.set(kind, numbers);
  }
  const days = Math.max(0, ...[...lists.values()].map((l) => l.length));
  const ramp = Array.from({ length: days }, (_, i) => Object.fromEntries([...lists].map(([kind, l]) => [kind, l[Math.min(i, l.length - 1)]!])));
  const input: Record<string, unknown> = {
    allowed_kinds: form.getAll('kinds').filter((k): k is string => typeof k === 'string'),
    daily_ramp: ramp,
    replies_per_hour: formWholeNumber(form, 'replies_per_hour', 'Replies per hour', MAX_DAILY_LIMIT),
    active_windows: windowsInput(form),
    creates_per_hour: formText(form, 'creates_per_hour') === '' ? null : formWholeNumber(form, 'creates_per_hour', 'New listings per hour', MAX_DAILY_LIMIT),
    create_gap_minutes: gapsInput(formText(form, 'gap_minutes')),
  };
  const ref = formText(form, 'acceptance_ref');
  if (ref !== '') input['acceptance_ref'] = ref;
  return input;
}

export function registerPilotPages(kit: DashboardKit, cloud: Cloud): void {
  /** Runs one form: the account must be visible, the staff member an admin unless `anyStaff`, refusals as messages. */
  const act = (path: string, handler: (ctx: RouteContext, s: DashboardSession, form: FormData, accountId: string) => unknown, opts: { anyStaff?: boolean } = {}) =>
    kit.action(`/admin/accounts/:accountId/posting${path}`, async (ctx, s, form) => {
      const accountId = ctx.params['accountId']!;
      try {
        await getAccountForStaff(cloud, s.staff, accountId);
        if (!opts.anyStaff) assertAdmin(s);
        await handler(ctx, s, form, accountId);
      } catch (err) {
        refusal(ctx, s, accountId, err);
      }
    });

  kit.page('/admin/accounts/:accountId/posting', async (ctx, s) => {
    const accountId = ctx.params['accountId']!;
    try {
      const account = await getAccountForStaff(cloud, s.staff, accountId);
      assertAdmin(s);
      const policy = await getPilotPolicy(cloud, s.staff, accountId);
      const now = new Date();
      const today = await todayOf(cloud, policy, now);
      const vehicles = await cloud.db.query(
        'SELECT vehicle_id, year, make, model, trim, stock_number FROM vehicles WHERE dealership_id = $1 AND tenant_id = $2 ORDER BY year DESC, make, model, vehicle_id',
        [policy.dealership_id, policy.tenant_id],
      );
      const listings = (await listListings(cloud, s.staff)).filter((l) => l['account_id'] === accountId && l['status'] === 'LIVE');
      const cityView = await getAccountCities(cloud, s.staff, accountId);
      const done = lookupWord(DONE_WORDS, ctx.url.searchParams.get('done') ?? '');
      const mode = policy.mode === 'UNATTENDED' ? 'Unattended' : 'Supervised';
      const brake = await stoppedCreatesToday(cloud.db, accountId, policy.time_zone, now);
      const status = await postingStatus(cloud, account, policy, today, now, brake.braked);
      const inPhaseOne = policy.mode === 'UNATTENDED' && Boolean(policy.activated_at) && warmUpPhase(policy, now).phase === 1;
      const progress = inPhaseOne
        ? await phaseOneProgress(cloud, s.staff, { tenantId: policy.tenant_id, dealershipId: policy.dealership_id, timezone: policy.time_zone }, now)
        : null;
      showPage(
        ctx.res,
        s,
        `Posting controls: ${String(account['display_name'])}`,
        `${done ? `<p class="callout">${esc(done)}</p>` : ''}
<p>Facebook pilot account. Results are testmarket only until the external gates O01 and O02 open; every live Facebook action still needs the owner's approval for that operation. ${link('/admin/accounts', 'Back to accounts')}</p>
<h2>Posting status</h2>
<p class="callout" data-testid="posting-status">${esc(status)}</p>
${brake.braked || brake.beforePublish > 0 ? stoppedSection(accountId, brake, s) : ''}
<h2>Supervised or unattended</h2>
${facts([
  ['Mode', `<span data-testid="policy-mode">${esc(mode)}</span>${policy.unattended_effective ? ` ${badge('Running unattended', 'warn')}` : ''}`],
  ['Acceptance reference', esc(policy.acceptance_ref ?? '—')],
  ['Unattended since', fmtTime(policy.activated_at)],
  ['Last changed', fmtTime(policy.updated_at)],
])}
${unattendedForms(accountId, policy, s)}
${todaySection(policy, today, now, progress)}
<h2>Daily limits and warm-up</h2>
${facts([
  ['Allowed kinds', esc(policy.allowed_kinds.length ? policy.allowed_kinds.map(KIND_WORDS).join(', ') : 'None')],
  ['Replies per hour', esc(policy.replies_per_hour)],
  ['New listings per hour', `<span data-testid="creates-per-hour">${esc(policy.creates_per_hour === null ? 'No limit' : `At most ${policy.creates_per_hour}`)}</span>`],
])}
<p>The warm-up is the daily ramp: day 1 is the day unattended is turned on, and the last day's numbers hold afterwards. The spacing is the least time between two new listings on that day. These numbers are settings, not a proven safe rate.</p>
${rampTable(policy)}
<h3>Change the policy</h3><p><small>One form for the allowed kinds, the daily ramp, replies per hour, the posting windows, new listings per hour and the spacing.</small></p>${policyForm(accountId, policy, s)}
<h2>Allowed hours</h2>
${facts([['Posting windows', `<span data-testid="posting-windows">${esc(`${policy.active_windows.join(', ')} (${policy.time_zone})`)}</span>`]])}
<p><small>Unattended work starts only inside these windows, in the dealership's time zone. Change them in the policy form above.</small></p>
${assignmentsSection(accountId, policy, vehicles, s)}
${listingsSection(accountId, listings, s)}
${citiesSection(accountId, cityView, s)}
${approvalSection(policy)}`,
      );
    } catch (err) {
      refusal(ctx, s, accountId, err);
    }
  });

  act('/policy', async (ctx, s, form, accountId) => {
    const input = policyInput(form);
    const before = await getPilotPolicy(cloud, s.staff, accountId);
    const after = await setPilotPolicy(cloud, s.staff, accountId, input);
    let done = input['acceptance_ref'] !== undefined ? 'restarted' : before.mode === 'UNATTENDED' && after.mode === 'SUPERVISED' ? 'supervised' : 'saved';
    // A Dreidas admin who raises a limit means it (owner, 2026-12-03: one changed number silently stopped posting).
    // Posting stays on under a reference written for them, as Start warm-up writes one; the ramp restarts at day 1.
    // A dealership admin still falls back to supervised: only a Dreidas admin may turn unattended on.
    if (done === 'supervised' && s.staff.role === 'platform_admin') {
      const who = await cloud.db.one('SELECT email FROM staff_users WHERE user_id = $1', [s.staff.userId]);
      await setPilotUnattended(cloud, s.staff, accountId, { on: true, acceptanceRef: `Limits raised by ${String(who?.['email'] ?? s.staff.userId)} at ${new Date().toISOString()}` });
      done = 'kept';
    }
    redirect(ctx.res, `${postingPath(accountId)}?done=${done}`);
  });

  act('/unattended-on', async (ctx, s, form, accountId) => {
    await setPilotUnattended(cloud, s.staff, accountId, { on: true, acceptanceRef: formText(form, 'acceptance_ref') });
    redirect(ctx.res, `${postingPath(accountId)}?done=unattended-on`);
  });

  act('/unattended-off', async (ctx, s, form, accountId) => {
    await setPilotUnattended(cloud, s.staff, accountId, { on: false, reason: formText(form, 'reason') });
    redirect(ctx.res, `${postingPath(accountId)}?done=unattended-off`);
  });

  act('/stopped-again', async (ctx, s, _form, accountId) => {
    await allowStoppedCreatesAgain(cloud, s.staff, accountId);
    redirect(ctx.res, `${postingPath(accountId)}?done=tries-again`);
  });

  act('/cities', async (ctx, s, form, accountId) => {
    await setAccountCities(cloud, s.staff, accountId, citiesInput(form));
    redirect(ctx.res, `${postingPath(accountId)}?done=cities`);
  });

  act('/assign', async (ctx, s, form, accountId) => {
    const vehicleId = formText(form, 'vehicle_id');
    if (!vehicleId) throw new HttpError(400, 'INVALID_INPUT', 'Pick a car.');
    const note = formText(form, 'note');
    const { created } = await assignPilotVehicle(cloud, s.staff, {
      accountId,
      vehicleId,
      ...(note ? { note } : {}),
      ...(form.get('allow_duplicate') === 'yes' ? { allowDuplicate: true } : {}),
    });
    redirect(ctx.res, `${postingPath(accountId)}?done=${created ? 'assigned' : 'already-assigned'}`);
  });

  act('/assignments/:assignmentId/end', async (ctx, s, form, accountId) => {
    const assignmentId = ctx.params['assignmentId']!;
    const assignment = await cloud.db.one('SELECT account_id FROM pilot_assignments WHERE assignment_id = $1', [assignmentId]);
    if (!assignment || assignment['account_id'] !== accountId) throw new HttpError(404, 'NO_SUCH_ASSIGNMENT');
    const note = formText(form, 'note');
    await endPilotAssignment(cloud, s.staff, { assignmentId, ...(note ? { note } : {}) });
    redirect(ctx.res, `${postingPath(accountId)}?done=ended`);
  });

  act('/preview', async (ctx, s, form, accountId) => {
    const target = await workTarget(cloud, s, accountId, form);
    const preview =
      target.kind === 'CREATE_LISTING'
        ? await previewListingWork(cloud, s.staff, { kind: 'CREATE_LISTING', accountId, vehicleId: target.vehicleId! })
        : await previewListingWork(cloud, s.staff, { kind: target.kind, listingId: target.listingId! });
    showPage(ctx.res, s, `Preview: ${KIND_WORDS(preview.kind)}`, previewBody(accountId, preview, target, s));
  });

  act('/approve', async (ctx, s, form, accountId) => {
    const target = await workTarget(cloud, s, accountId, form);
    const minutes = formWholeNumber(form, 'minutes', 'Approval minutes', 10_000);
    const approval = await approvePilotWork(cloud, s.staff, { accountId, kind: target.kind, payloadSha256: formText(form, 'payload_sha256'), minutes });
    showPage(
      ctx.res,
      s,
      'Approved',
      `<p>Approved: ${esc(KIND_WORDS(approval.kind))} with payload sha256 <code>${esc(approval.payload_sha256)}</code>, until ${fmtTime(approval.expires_at)}. The approval is used once, by the request of exactly this payload.</p>
${requestForm(accountId, target, s)}
<p>${link(postingPath(accountId), 'Back to posting controls')}</p>`,
    );
  });

  // The request services allow any staff role; for a pilot account they refuse work without an approval.
  act(
    '/request',
    async (ctx, s, form, accountId) => {
      const target = await workTarget(cloud, s, accountId, form);
      const result =
        target.kind === 'CREATE_LISTING'
          ? await requestListingCreate(cloud, s.staff, { accountId, vehicleId: target.vehicleId! })
          : target.kind === 'UPDATE_LISTING'
            ? await requestListingUpdate(cloud, s.staff, target.listingId!)
            : await requestListingRetire(cloud, s.staff, target.listingId!);
      redirect(ctx.res, adminPath('jobs', String(result.job['job_id'])));
    },
    { anyStaff: true },
  );
}
