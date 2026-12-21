import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { FACEBOOK_PLATFORM } from '../services/facebook-posting.js';
import { healthReport, type DealershipHealth } from '../services/health.js';
import { WAITING_STATES } from '../services/reply-drafts.js';
import { notFound } from '../services/util.js';
import { ghlOverview } from './ghl-queries.js';
import type { DashboardKit } from './kit.js';
import { adminPath, esc, HOME_PATH, isAdmin, numberText, postButton, PROBLEMS_PATH, REPLIES_HREF, SETUP_NAV_PATH, showPage } from './layout.js';
import { listUnknownWatchCards } from '../services/unknown-watch.js';
import { UNKNOWN_WATCH_REASON_WORDS, unknownWatchCardPath, unknownWatchWhat } from './unknown-watch-view.js';
import { listDevices } from './queries.js';
import { postingMode, SETUP_STEPS, setupSummaries, type SetupStep, type SetupSummary } from './setup-page.js';
import { HEALTH_SIGNAL_WORDS, lookupWord } from './words.js';

// Overview (dsh-redesign-shell): the page a person opens first. It answers, in this order: is it working (one status
// at the top), what needs me (each item with its one button), how is each part doing (six rows), what did it do (the
// last 24 hours and the latest activity). With several dealerships it first lists them, one line and one status each.
// Every word comes from the stored rows through tenant-scoped queries: a part that cannot be read says so and never
// shows a healthy-looking value, and nothing here changes anything.

export type Tone = 'good' | 'warn' | 'bad' | 'off';

interface Need {
  code: string;
  tone: 'warn' | 'bad';
  title: string;
  detail: string;
  href: string;
  button: string;
  /** #369: buttons that act right here (a POST each) instead of the link. */
  posts?: { action: string; label: string }[];
}

interface StatusRow {
  name: string;
  label: string;
  tone: Tone;
  value: string;
  href: string;
}

export interface DealershipState {
  summary: SetupSummary;
  needs: Need[];
  rows: StatusRow[];
  headline: { tone: Tone; text: string };
}

const MAX_DEALERSHIPS = 40;
const MAX_ACTIVITY = 8;

const NEXT_STEP_WORDS: Readonly<Record<SetupStep, string>> = {
  dealership: 'Give the dealership a name and a time zone',
  box: 'Connect the box at the dealership',
  inventory: "Connect the dealership's website inventory",
  salespeople: 'Sign each salesperson in to Facebook',
  'warm-up': 'Start warm-up',
};

/** Health problems the page already names in its own words (so they are not listed twice). */
const NAMED_HERE = new Set(['DEVICE_OFFLINE', 'ACCOUNT_SIGNED_OUT']);
/** #502: messaging health, one card per account that names it and says why (the reason is plain text from health.ts). */
const ONE_CARD_PER_ACCOUNT = new Set(['INBOX_READS_FAILING', 'INBOX_NOT_READ']);

const setupPath = (dealershipId: string, step?: string) => `${adminPath("dealerships", dealershipId, "setup")}${step ? `?open=${step}#step-${step}` : ""}`;
export const overviewPath = (dealershipId: string) => `${HOME_PATH}?dealership=${encodeURIComponent(dealershipId)}`;

const things = (n: number) => `${numberText(n)} ${n === 1 ? 'thing needs' : 'things need'} you`;
const plural = (n: number, one: string, many: string) => `${numberText(n)} ${n === 1 ? one : many}`;

/** "5 minutes ago", "3 hours ago", "2 days ago". */
export function agoWords(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'just now';
  if (seconds < 90) return 'a minute ago';
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes ago`;
  if (seconds < 5400) return 'an hour ago';
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} hours ago`;
  if (seconds < 172_800) return 'yesterday';
  return `${Math.round(seconds / 86_400)} days ago`;
}

/** A moment in the dealership's own time zone: "Dec 2, 2:14 PM". An unknown zone falls back to UTC. */
export function localTimeText(value: unknown, timezone: string | null): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  const format = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
  try {
    return format(timezone || 'UTC');
  } catch {
    return `${format('UTC')} UTC`;
  }
}

const secondsSince = (value: unknown, now: Date): number => (now.getTime() - new Date(String(value)).getTime()) / 1000;

interface Shared {
  devices: Row[];
  ghl: Row[];
  health: DealershipHealth[];
  now: Date;
  staff: StaffPrincipal;
}

async function loadShared(cloud: Cloud, staff: StaffPrincipal): Promise<Shared> {
  const [devices, ghl, health] = await Promise.all([
    listDevices(cloud, staff),
    ghlOverview(cloud, staff).catch(() => [] as Row[]),
    healthReport(cloud, staff)
      .then((r) => r.dealerships)
      .catch(() => [] as DealershipHealth[]),
  ]);
  return { devices, ghl, health, now: new Date(), staff };
}

/** The state of one dealership the caller may see (the summary came from the tenant-scoped setup query). */
async function dealershipState(cloud: Cloud, summary: SetupSummary, shared: Shared): Promise<DealershipState> {
  const id = summary.dealership_id;
  const { now } = shared;
  const needs: Need[] = [];
  const rows: StatusRow[] = [];

  const nextStep = SETUP_STEPS.find((step) => !summary.steps[step]);
  if (nextStep) {
    const number = SETUP_STEPS.indexOf(nextStep) + 1;
    needs.push({
      code: 'SETUP',
      tone: 'warn',
      title: `Finish setup: ${NEXT_STEP_WORDS[nextStep].charAt(0).toLowerCase()}${NEXT_STEP_WORDS[nextStep].slice(1)}`,
      detail: `Step ${number} of ${SETUP_STEPS.length}. Nothing is posted until warm-up is started.`,
      href: setupPath(id, nextStep),
      button: 'Continue setup',
    });
  }

  // The box.
  const boxes = shared.devices.filter((d) => d['dealership_id'] === id && d['status'] === 'ACTIVE');
  if (boxes.length === 0) {
    rows.push({ name: 'box', label: 'Box at the dealership', tone: 'off', value: 'No box connected yet', href: setupPath(id, 'box') });
  } else if (summary.steps.box) {
    const newest = Math.min(...boxes.map((d) => Number(d['seen_seconds_ago'] ?? Infinity)));
    rows.push({ name: 'box', label: 'Box at the dealership', tone: 'good', value: `Online · checked in ${agoWords(newest)}`, href: '/admin/devices' });
  } else {
    const seen = boxes.map((d) => d['seen_seconds_ago']).filter((v) => v !== null && v !== undefined).map(Number);
    const value = seen.length > 0 ? `Offline · last seen ${agoWords(Math.min(...seen))}` : 'Never connected';
    rows.push({ name: 'box', label: 'Box at the dealership', tone: 'bad', value, href: '/admin/devices' });
    if (seen.length > 0) {
      needs.push({
        code: 'BOX_OFFLINE',
        tone: 'bad',
        title: 'The box at the dealership is offline',
        detail: 'Nothing is posted and no messages are read until it is back. Check that it has power and internet.',
        href: '/admin/devices',
        button: 'See the box',
      });
    }
  }

  // Website inventory.
  const [source] = await cloud.db.query(
    `SELECT (SELECT count(*) FROM inventory_sources s WHERE s.dealership_id = $1 AND s.status = 'ACTIVE')::int AS sources,
            (SELECT max(finished_at) FROM inventory_sync_runs r WHERE r.dealership_id = $1 AND r.state IN ('SUCCEEDED', 'PARTIAL')) AS last_good,
            (SELECT state FROM inventory_sync_runs r WHERE r.dealership_id = $1 AND r.finished_at IS NOT NULL ORDER BY r.finished_at DESC LIMIT 1) AS last_state`,
    [id],
  );
  const cars = plural(summary.vehicles, 'car', 'cars');
  if (Number(source!['sources']) === 0) {
    rows.push({ name: 'inventory', label: 'Website inventory', tone: 'off', value: summary.vehicles > 0 ? `${cars} · no website connected` : 'No website connected yet', href: setupPath(id, 'inventory') });
  } else {
    const failed = source!['last_state'] === 'FAILED' || source!['last_state'] === 'ABANDONED';
    const updated = source!['last_good'] ? `updated ${agoWords(secondsSince(source!['last_good'], now))}` : 'not read yet';
    rows.push({
      name: 'inventory',
      label: 'Website inventory',
      tone: failed ? 'warn' : source!['last_good'] ? 'good' : 'off',
      value: failed ? `${cars} · the last read did not finish` : `${cars} · ${updated}`,
      href: '/admin/inventory/sources',
    });
  }

  // Salespeople and their Facebook sign-in.
  const accounts = await cloud.db.query(
    `SELECT a.account_id, a.display_name, a.status, a.status_reason, a.platform, a.reply_mode,
            COALESCE(f.enabled, false) AS posting_on, p.mode AS policy_mode, p.activated_at, p.daily_ramp, p.create_gap_minutes
       FROM accounts a
       LEFT JOIN facebook_posting f ON f.account_id = a.account_id
       LEFT JOIN pilot_policies p ON p.account_id = a.account_id
      WHERE a.dealership_id = $1 AND a.status <> 'DISABLED' ORDER BY a.created_at, a.account_id`,
    [id],
  );
  const ready = accounts.filter((a) => a['status'] === 'READY');
  if (accounts.length === 0) {
    rows.push({ name: 'accounts', label: 'Facebook accounts', tone: 'off', value: 'No salespeople yet', href: setupPath(id, 'salespeople') });
  } else {
    rows.push({
      name: 'accounts',
      label: 'Facebook accounts',
      tone: ready.length === accounts.length ? 'good' : 'warn',
      value: `${numberText(ready.length)} of ${numberText(accounts.length)} signed in`,
      href: setupPath(id, 'salespeople'),
    });
    // During setup the sign-in is the setup step itself; afterwards each signed-out account is its own item.
    if (nextStep !== 'salespeople' && nextStep !== 'box' && nextStep !== 'dealership') {
      for (const a of accounts.filter((x) => x['status'] !== 'READY')) {
        const hold = a['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED';
        needs.push({
          code: 'NOT_SIGNED_IN',
          tone: 'warn',
          title: hold ? `Facebook asks ${String(a['display_name'])} to confirm who they are` : `${String(a['display_name'])}'s Facebook is not signed in`,
          detail: hold
            ? 'Only they can do that, on Facebook. Nothing is posted from their account until it is done.'
            : 'Nothing is posted from their account and their messages are not read until they sign in again.',
          href: setupPath(id, 'salespeople'),
          button: 'Open sign-in',
        });
      }
    }
  }

  // Posting.
  const timezone = summary.timezone ?? 'UTC';
  const facebook = accounts.filter((a) => a['platform'] === FACEBOOK_PLATFORM);
  const started = facebook.filter((a) => a['posting_on'] && a['policy_mode'] === 'UNATTENDED');
  if (started.length === 0) {
    rows.push({ name: 'posting', label: 'Posting', tone: 'off', value: 'Not started', href: setupPath(id, 'warm-up') });
  } else {
    const first = postingMode(started[0]!, timezone, now).text;
    const value = facebook.length > 1 ? `${numberText(started.length)} of ${numberText(facebook.length)} accounts · ${first}` : first;
    rows.push({ name: 'posting', label: 'Posting', tone: 'good', value, href: setupPath(id, 'warm-up') });
  }

  // Replies. #458: a reply draft counts only when its conversation is tied to one of our listings (as on the Replies page).
  const [waiting] = await cloud.db.query(
    `SELECT count(*)::int AS n, min(r.created_at) AS oldest FROM reply_drafts r
       JOIN accounts a ON a.account_id = r.account_id AND a.reply_mode = 'REVIEW'
      WHERE a.dealership_id = $1 AND r.state = ANY($2::text[])
        AND (r.kind <> 'REPLY' OR EXISTS (SELECT 1 FROM leads l WHERE l.lead_id = r.lead_id AND l.listing_id IS NOT NULL))`,
    [id, [...WAITING_STATES]],
  );
  const waitingCount = Number(waiting!['n']);
  const modes = new Set(accounts.map((a) => String(a['reply_mode'])));
  const replyValue = modes.has('REVIEW')
    ? waitingCount > 0
      ? `You approve each one · ${numberText(waitingCount)} waiting`
      : 'You approve each one'
    : modes.has('AUTO')
      ? 'Sent automatically'
      : 'Off';
  rows.push({ name: 'replies', label: 'Replies', tone: modes.has('REVIEW') || modes.has('AUTO') ? 'good' : 'off', value: replyValue, href: modes.has('REVIEW') ? REPLIES_HREF : setupPath(id, 'replies') });
  if (waitingCount > 0) {
    needs.push({
      code: 'REPLIES_WAITING',
      tone: 'warn',
      title: `${plural(waitingCount, 'reply is', 'replies are')} waiting for your approval`,
      detail: waiting!['oldest'] ? `The oldest has waited since ${agoWords(secondsSince(waiting!['oldest'], now))}.` : 'Nothing reaches a buyer until someone presses Send.',
      href: REPLIES_HREF,
      button: 'Review replies',
    });
  }

  // Appointments.
  const link = shared.ghl.find((g) => g['dealership_id'] === id && g['link_id']);
  rows.push(
    link
      ? { name: 'appointments', label: 'Appointments', tone: link['state'] === 'ACTIVE' ? 'good' : 'warn', value: link['state'] === 'ACTIVE' ? 'Connected' : 'Paused', href: '/admin/ghl' }
      : { name: 'appointments', label: 'Appointments', tone: 'off', value: 'Not connected yet', href: '/admin/ghl' },
  );

  // Critical health signals the page has not already named.
  const health = shared.health.find((h) => h.dealership_id === id);
  const seen = new Set<string>();
  for (const signal of health?.signals ?? []) {
    const perAccount = ONE_CARD_PER_ACCOUNT.has(signal.code);
    const key = perAccount ? `${signal.code}:${signal.account_id ?? ''}` : signal.code;
    if (signal.severity !== 'critical' || NAMED_HERE.has(signal.code) || seen.has(key)) continue;
    seen.add(key);
    needs.push({
      code: signal.code,
      tone: 'bad',
      title: lookupWord(HEALTH_SIGNAL_WORDS, signal.code) ?? 'Something needs a look',
      detail: perAccount ? signal.reason : 'Open it to see what happened and what to do.',
      href: signal.link || PROBLEMS_PATH,
      button: 'Open',
    });
  }

  // #369 / D88: results Meta Lister could not confirm. Nothing pauses by itself; the admin decides here.
  const cards = await listUnknownWatchCards(cloud, shared.staff, id).catch(() => [] as Row[]);
  for (const card of cards) {
    const when = localTimeText(card['job_updated_at'], summary.timezone);
    needs.push({
      code: 'UNKNOWN_WATCH',
      tone: 'warn',
      title: `${String(card['account_name'])}: ${unknownWatchWhat(card)}`,
      detail: `${when ? `${when}. ` : ''}${lookupWord(UNKNOWN_WATCH_REASON_WORDS, card['reason']) ?? 'Meta Lister could not confirm it'}. Meta Lister keeps working on this account until you pause it.`,
      href: adminPath('jobs', String(card['job_id'])),
      button: 'Open',
      posts: [
        { action: unknownWatchCardPath(String(card['card_id']), 'pause-account'), label: 'Pause this account' },
        { action: unknownWatchCardPath(String(card['card_id']), 'keep-going'), label: 'Keep going' },
      ],
    });
  }

  const worst: Tone = needs.some((n) => n.tone === 'bad') ? 'bad' : 'warn';
  const headline = needs.length === 0 ? { tone: 'good' as Tone, text: 'All working' } : { tone: worst, text: things(needs.length) };
  return { summary, needs, rows, headline };
}

const pill = (h: { tone: Tone; text: string }) => `<span class="pill ${h.tone}" data-testid="headline"><i class="dot ${h.tone}"></i>${esc(h.text)}</span>`;

function needsCard(state: DealershipState, csrf: string): string {
  if (state.needs.length === 0) {
    return `<section class="card clear" data-section="needs"><p><i class="dot good"></i>Nothing needs you right now.</p></section>`;
  }
  const items = state.needs.map(
    (n, index) => `<div class="row" data-need="${esc(n.code)}"><i class="dot ${n.tone}"></i><div class="t"><b>${esc(n.title)}</b><small>${esc(n.detail)}</small></div>
${n.posts ? n.posts.map((b) => postButton(b.action, b.label, csrf)).join('') : `<a class="btn${index === 0 ? ' primary' : ''}" href="${esc(n.href)}">${esc(n.button)}</a>`}</div>`,
  );
  return `<section class="card need" data-section="needs"><h2>Needs you</h2>${items.join('')}</section>`;
}

function statusCard(state: DealershipState): string {
  const items = state.rows.map(
    (r) => `<a class="row" href="${esc(r.href)}" data-status="${esc(r.name)}" data-tone="${r.tone}"><i class="dot ${r.tone}"></i><div class="t"><b>${esc(r.label)}</b></div>
<span class="val">${esc(r.value)}</span><span class="chev" aria-hidden="true">›</span></a>`,
  );
  return `<section class="card" data-section="status"><h2>Status check</h2>${items.join('')}</section>`;
}

async function todayCard(cloud: Cloud, dealershipId: string): Promise<string> {
  const [row] = await cloud.db.query(
    `SELECT (SELECT count(*) FROM jobs j WHERE j.dealership_id = $1 AND j.kind = 'CREATE_LISTING' AND j.state = 'VERIFIED' AND j.finished_at > now() - interval '24 hours')::int AS posted,
            (SELECT count(*) FROM messages m WHERE m.dealership_id = $1 AND m.direction = 'IN' AND m.observed_at > now() - interval '24 hours')::int AS messages,
            (SELECT count(*) FROM ghl_appointments g WHERE g.dealership_id = $1 AND g.state = 'BOOKED' AND g.verified_at > now() - interval '24 hours')::int AS booked`,
    [dealershipId],
  );
  const stat = (name: string, n: unknown, one: string, many: string) =>
    `<div class="stat" data-stat="${name}"><b>${numberText(n)}</b><span>${esc(Number(n) === 1 ? one : many)}</span></div>`;
  return `<section class="card" data-section="today"><h2>Last 24 hours</h2><div class="stats">${stat('posted', row!['posted'], 'car posted', 'cars posted')}${stat(
    'messages',
    row!['messages'],
    'new message',
    'new messages',
  )}${stat('booked', row!['booked'], 'appointment booked', 'appointments booked')}</div></section>`;
}

const JOB_WORDS: Readonly<Record<string, (name: string) => string>> = {
  CREATE_LISTING: (name) => `Posted a car on ${name}'s account`,
  RETIRE_LISTING: (name) => `Took a listing down on ${name}'s account`,
  SEND_REPLY: (name) => `Sent a reply from ${name}'s account`,
};

async function activityCard(cloud: Cloud, summary: SetupSummary): Promise<string> {
  const id = summary.dealership_id;
  const [jobs, messages, runs] = await Promise.all([
    cloud.db.query(
      `SELECT j.finished_at AS at, j.kind, a.display_name FROM jobs j JOIN accounts a ON a.account_id = j.account_id
        WHERE j.dealership_id = $1 AND j.state = 'VERIFIED' AND j.kind = ANY($2::text[]) AND j.finished_at IS NOT NULL
        ORDER BY j.finished_at DESC LIMIT ${MAX_ACTIVITY}`,
      [id, Object.keys(JOB_WORDS)],
    ),
    cloud.db.query(
      `SELECT m.observed_at AS at, a.display_name FROM messages m JOIN accounts a ON a.account_id = m.account_id
        WHERE m.dealership_id = $1 AND m.direction = 'IN' ORDER BY m.observed_at DESC LIMIT ${MAX_ACTIVITY}`,
      [id],
    ),
    cloud.db.query(
      `SELECT finished_at AS at, state, counts FROM inventory_sync_runs WHERE dealership_id = $1 AND finished_at IS NOT NULL
        ORDER BY finished_at DESC LIMIT ${MAX_ACTIVITY}`,
      [id],
    ),
  ]);
  const events: { at: Date; text: string }[] = [];
  for (const j of jobs) events.push({ at: new Date(String(j['at'])), text: JOB_WORDS[String(j['kind'])]!(String(j['display_name'])) });
  for (const m of messages) events.push({ at: new Date(String(m['at'])), text: `New buyer message on ${String(m['display_name'])}'s account` });
  for (const r of runs) {
    const counts = (r['counts'] ?? {}) as Record<string, unknown>;
    const n = (key: string) => (typeof counts[key] === 'number' ? (counts[key] as number) : 0);
    const good = r['state'] === 'SUCCEEDED' || r['state'] === 'PARTIAL';
    events.push({
      at: new Date(String(r['at'])),
      text: !good
        ? 'The website inventory read did not finish'
        : n('created') + n('updated') === 0
          ? 'Inventory checked against the website: no changes'
          : `Inventory updated from the website: ${plural(n('created'), 'new car', 'new cars')}, ${numberText(n('updated'))} changed`,
    });
  }
  events.sort((a, b) => b.at.getTime() - a.at.getTime());
  if (events.length === 0) return `<section class="card act" data-section="activity"><h2>Recent activity</h2><p>Nothing yet. What the system does will show here.</p></section>`;
  const items = events.slice(0, MAX_ACTIVITY).map((e) => `<div class="row"><time>${esc(localTimeText(e.at, summary.timezone))}</time><div class="t">${esc(e.text)}</div></div>`);
  return `<section class="card act" data-section="activity"><h2>Recent activity</h2>${items.join('')}</section>`;
}

let cloudRelease: string | null | undefined;

/** The cloud's own release: RELEASE.json at the install root, else package.json (the worker reads it the same way). */
function readCloudRelease(): string | null {
  if (cloudRelease !== undefined) return cloudRelease;
  cloudRelease = null;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (const file of ['RELEASE.json', 'package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(root, file), 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string') {
        cloudRelease = parsed.version;
        break;
      }
    } catch {
      // Not there or not readable: try the next file, then report nothing.
    }
  }
  return cloudRelease;
}

/** Small print for support: the cloud's release and the release each of these boxes last reported. */
function versionsLine(boxes: Row[]): string {
  const parts = [`Cloud ${readCloudRelease() ?? 'version not reported'}`];
  for (const d of boxes.slice(0, 5)) {
    const version = (d['last_heartbeat'] as { release?: { version?: unknown } } | null)?.release?.version;
    parts.push(`${String(d['name'])} ${typeof version === 'string' ? version : 'version not reported'}`);
  }
  return `<p><small data-testid="versions">Versions: ${esc(parts.join(' · '))}</small></p>`;
}

const UNREADABLE = (name: string) => `<section class="card" data-section="${name}"><p class="problem">Could not read this right now. Reload the page in a moment.</p></section>`;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

function listLine(state: DealershipState): string {
  if (state.needs.length > 0) return state.needs[0]!.title;
  const posting = state.rows.find((r) => r.name === 'posting')?.value ?? '';
  return `${plural(state.summary.vehicles, 'car', 'cars')} · ${posting}`;
}

export function registerOverviewPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page(HOME_PATH, async (ctx, s) => {
    const everyone = await setupSummaries(cloud, s.staff);
    // Hidden dealerships stay out of the list and the count; one asked for by its address still opens.
    const summaries = everyone.filter((d) => !d.hidden);
    const add = isAdmin(s.staff) ? `<a class="btn primary" href="${SETUP_NAV_PATH}">Add a dealership</a>` : '';
    const wanted = ctx.url.searchParams.get('dealership');
    if (summaries.length === 0 && !wanted) {
      return showPage(ctx.res, s, 'Overview', `<section class="card" data-section="empty"><p>No dealership yet. Add the first one to start its setup.</p><p>${add}</p></section>`);
    }
    const one = wanted ? everyone.find((d) => d.dealership_id === wanted) : summaries.length === 1 ? summaries[0] : undefined;
    if (wanted && !one) throw notFound('NO_SUCH_DEALERSHIP');
    const shared = await loadShared(cloud, s.staff);

    if (!one) {
      const shown = summaries.slice(0, MAX_DEALERSHIPS);
      const states = await Promise.all(shown.map((d) => dealershipState(cloud, d, shared).catch(() => null)));
      const items = shown.map((d, i) => {
        const state = states[i];
        const line = state ? listLine(state) : 'Could not read this dealership right now';
        const status = state ? pill(state.headline) : '<span class="pill">Not known</span>';
        return `<a class="row" href="${esc(overviewPath(d.dealership_id))}" data-dealership="${esc(d.dealership_id)}"><span class="logo" aria-hidden="true">${esc(initials(d.name))}</span>
<div class="t"><b>${esc(d.name)}</b><small>${esc(line)}</small></div>${status}<span class="chev" aria-hidden="true">›</span></a>`;
      });
      const more = summaries.length > shown.length ? `<p><small>And ${numberText(summaries.length - shown.length)} more on the Setup page.</small></p>` : '';
      return showPage(ctx.res, s, 'Overview', `<div class="head"><h2>Your dealerships</h2>${add}</div><section class="card" data-section="dealerships">${items.join('')}</section>${more}${versionsLine([])}`);
    }

    const state = await dealershipState(cloud, one, shared);
    const [today, activity] = await Promise.all([
      todayCard(cloud, one.dealership_id).catch(() => UNREADABLE('today')),
      activityCard(cloud, one).catch(() => UNREADABLE('activity')),
    ]);
    const crumb = summaries.length > 1 ? `<p class="crumb"><a href="${HOME_PATH}">All dealerships</a> ›</p>` : '';
    showPage(
      ctx.res,
      s,
      'Overview',
      `${crumb}<div class="head"><h2 data-testid="dealership-name">${esc(one.name)}</h2>${pill(state.headline)}</div>
${needsCard(state, s.csrf)}${statusCard(state)}${today}${activity}${versionsLine(shared.devices.filter((d) => d['dealership_id'] === one.dealership_id))}`,
    );
  });
}
