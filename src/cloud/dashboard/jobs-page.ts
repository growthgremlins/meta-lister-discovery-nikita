import { redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { listAccounts } from '../services/accounts.js';
import { getJob, listJobs, requestReconcile } from '../services/jobs.js';
import { cancelQueuedReply, markReplyNotSent } from '../services/reply-cancel.js';
import { inboxLayoutFacts, inboxLayoutRecord } from './inbox-layout-view.js';
import { formText, type DashboardKit } from './kit.js';
import { adminPath, badge, codeText, csrfField, esc, externalLink, facts, fmtTime, jsonBlock, link, postButton, showPage, table, type Tone } from './layout.js';
import { listVerifyJobs } from './queries.js';
import {
  ACTOR_WORDS,
  AUDIT_ACTION_WORDS,
  DONT_SEND_HELP,
  DONT_SEND_LABEL,
  NOT_SENT_HELP,
  NOT_SENT_LABEL,
  EVENT_WORDS,
  FAILURE_WORDS,
  JOB_KIND_WORDS,
  JOB_STATE_EXPLAINED,
  JOB_STATE_WORDS,
  JOB_STATES,
  NOT_SENT_CODE_WORDS,
  OBSERVED_STATUS_WORDS,
  UNKNOWN_HELP,
  wordFor,
} from './words.js';

/** The jobs table shows at most this many rows, newest first. */
export const MAX_JOB_ROWS = 200;

const INBOX_LAYOUT_HELP =
  'The inbox page looks different than expected. These are the parts of the page the box found; no message text or names are kept.';

const HEADERS = ['Created', 'What', 'Account', 'State', 'Attempt', 'Reason'];

export function jobStateBadge(state: unknown): string {
  const tone: Tone = state === 'VERIFIED' ? 'good' : state === 'FAILED' ? 'bad' : state === 'UNKNOWN' || state === 'CLAIMED' || state === 'SENDING' ? 'warn' : 'plain';
  return badge(wordFor(JOB_STATE_WORDS, state), tone);
}

/** Plain words for a stored failure reason, the code in small print (FAILURE_WORDS covers every reason stored today). */
function reasonText(reason: unknown): string {
  return codeText(FAILURE_WORDS, reason);
}

function checkButton(jobId: string, csrf: string): string {
  return postButton(adminPath('jobs', jobId, 'reconcile'), 'Check what happened', csrf);
}

/** Issue #380: "Don't send" is offered only for a reply the box has not picked up yet (reply-cancel.ts refuses the rest). */
export function canStopReply(job: Row): boolean {
  return job['kind'] === 'SEND_REPLY' && job['state'] === 'QUEUED';
}

/** Where the "Don't send" form returns to: the lead page it was pressed on, or the job page. */
type DontSendBack = 'lead' | 'job';

/** The "Don't send" form of one waiting reply, with the page's CSRF value. */
export function dontSendButton(jobId: string, csrf: string, back: DontSendBack): string {
  return `<form method="post" action="${esc(adminPath('jobs', jobId, 'cancel'))}" class="inline">${csrfField(csrf)}<input type="hidden" name="back" value="${back}"><button type="submit">${esc(DONT_SEND_LABEL)}</button></form>`;
}

/** #374: "It wasn't sent" is offered only for a reply whose result is unknown (reply-cancel.ts checks the evidence). */
export function canMarkNotSent(job: Row): boolean {
  return job['kind'] === 'SEND_REPLY' && job['state'] === 'UNKNOWN';
}

/** The "It wasn't sent" form of one reply whose result is unknown, with the page's CSRF value. */
export function notSentButton(jobId: string, csrf: string, back: DontSendBack): string {
  return `<form method="post" action="${esc(adminPath('jobs', jobId, 'not-sent'))}" class="inline">${csrfField(csrf)}<input type="hidden" name="back" value="${back}"><button type="submit">${esc(NOT_SENT_LABEL)}</button></form>`;
}

interface CheckColumn {
  csrf: string;
  /** target job id -> id of a VERIFY job that is already waiting for it */
  waiting: Map<string, string>;
}

function jobRows(jobs: Row[], names: Map<string, string>, check: CheckColumn | null): string[][] {
  return jobs.map((j) => {
    const id = String(j['job_id']);
    const cells = [
      fmtTime(j['created_at']),
      link(adminPath('jobs', id), wordFor(JOB_KIND_WORDS, j['kind'])),
      esc(names.get(String(j['account_id'])) ?? j['account_id']),
      jobStateBadge(j['state']),
      esc(j['attempt_no']),
      reasonText(j['failure_reason']),
    ];
    if (check) {
      const waiting = check.waiting.get(id);
      const note = waiting ? `<br><small>A check is already waiting: ${link(adminPath('jobs', waiting), waiting)}</small>` : '';
      cells.push(j['state'] === 'UNKNOWN' ? `${checkButton(id, check.csrf)}${note}` : '');
    }
    return cells;
  });
}

function evidence(result: unknown): string {
  if (!result || typeof result !== 'object') return '<p>No result yet.</p>';
  const r = result as Record<string, unknown>;
  const rows: [string, string][] = [];
  if (r['external_listing_id']) rows.push(['Listing on the platform', esc(r['external_listing_id'])]);
  if (r['external_url']) rows.push(['Web address', externalLink(r['external_url'])]);
  if (r['observed_status']) rows.push(['Status seen on the platform', codeText(OBSERVED_STATUS_WORDS, r['observed_status'])]);
  if (r['external_message_id']) rows.push(['Message on the platform', esc(r['external_message_id'])]);
  if (r['present'] !== undefined) rows.push(['Found on the platform', r['present'] === true ? 'Yes' : 'No']);
  // D94: a difference is a note; whether it happened is a question of its own.
  if (Array.isArray(r['diffs']) && r['diffs'].length > 0) rows.push(['Differs from what was asked', esc(r['diffs'].map(String).join(', '))]);
  const shot = r['evidence'];
  if (shot && typeof shot === 'object') {
    const e = shot as Record<string, unknown>;
    if (e['screenshot']) rows.push(['Screenshot saved on the box', `${esc(e['screenshot'])}<br><small>SHA-256 ${esc(e['sha256'])}</small>`]);
    if (e['screenshot_error']) rows.push(['Screenshot', `Not saved: ${esc(e['screenshot_error'])}`]);
  }
  if (r['reconciled_by']) rows.push(['Confirmed by the check', link(adminPath('jobs', String(r['reconciled_by'])), String(r['reconciled_by']))]);
  return `${rows.length ? facts(rows) : ''}<details><summary>Full result</summary>${jsonBlock(r)}</details>`;
}

const hasData = (data: unknown) => Boolean(data && typeof data === 'object' && Object.keys(data).length > 0);

function jobBody(job: Row, account: Row | undefined, checks: Row[], csrf: string): string {
  const id = String(job['job_id']);
  const rows: [string, string][] = [
    ['State', `${jobStateBadge(job['state'])} ${esc(wordFor(JOB_STATE_EXPLAINED, job['state']))}`],
    ['What', esc(wordFor(JOB_KIND_WORDS, job['kind']))],
    ['Account', esc(account?.['display_name'] ?? job['account_id'])],
    ['Box', esc(job['device_id'])],
    ['Attempt', esc(job['attempt_no'])],
    ['Tries that sent nothing', esc(job['not_sent_retries'])],
    ['Reason', reasonText(job['failure_reason']) || '—'],
    // fix-unattended-store-description-sha: the code a not-sent job stopped with (jobs.result.code), in plain words.
    ...(job['state'] === 'FAILED' && typeof job['result']?.['code'] === 'string'
      ? [['Why the box stopped', codeText(NOT_SENT_CODE_WORDS, job['result']['code'])] as [string, string]]
      : []),
    ['Created', fmtTime(job['created_at'])],
    ['Last change', fmtTime(job['updated_at'])],
    ['Finished', fmtTime(job['finished_at'])],
    ['Job id', esc(id)],
  ];
  const target = job['kind'] === 'VERIFY_OPERATION' ? String(job['payload']?.['target_job_id'] ?? '') : '';
  if (target) rows.push(['Checking job', link(adminPath('jobs', target), target)]);
  // fix-inbox-layout-unsupported: what the box saw on an inbox page it could not read (structure only, no text, no names).
  const layout = inboxLayoutRecord(job['result']);
  const layoutSection = layout
    ? `<h2>What the box saw on the inbox page</h2><p>${esc(INBOX_LAYOUT_HELP)}</p>${facts(inboxLayoutFacts(layout))}`
    : '';
  const callout =
    job['state'] === 'UNKNOWN'
      ? `<div class="callout"><p>${esc(UNKNOWN_HELP)}</p>${checkButton(id, csrf)}${canMarkNotSent(job) ? `<p>${esc(NOT_SENT_HELP)}</p>${notSentButton(id, csrf, 'job')}` : ''}</div>`
      : canStopReply(job)
        ? `<div class="callout"><p>${esc(DONT_SEND_HELP)}</p>${dontSendButton(id, csrf, 'job')}</div>`
        : '';
  const checkRows = checks.map((c) => [fmtTime(c['created_at']), link(adminPath('jobs', String(c['job_id'])), String(c['job_id'])), jobStateBadge(c['state'])]);
  const events = (job['events'] as Row[]).map((e) => [
    esc(e['attempt_no']),
    esc(e['seq']),
    codeText(EVENT_WORDS, e['event_type']),
    fmtTime(e['occurred_at']),
    hasData(e['data']) ? jsonBlock(e['data']) : '',
  ]);
  const history = (job['history'] as Row[]).map((h) => [
    fmtTime(h['at']),
    codeText(AUDIT_ACTION_WORDS, h['action']),
    `${esc(wordFor(ACTOR_WORDS, h['actor_type']))}${h['actor_id'] ? ` <small>${esc(h['actor_id'])}</small>` : ''}`,
    hasData(h['data']) ? jsonBlock(h['data']) : '',
  ]);
  return `${callout}${facts(rows)}
${checks.length ? `<h2>Checks</h2>${table(['Requested', 'Check job', 'State'], checkRows, '')}` : ''}
${layoutSection}
<h2>Result and evidence</h2>${evidence(job['result'])}
<h2>Events from the box</h2>${table(['Attempt', 'Step', 'What happened', 'When', 'Details'], events, 'No events yet.')}
<h2>History</h2>${table(['When', 'What', 'Who', 'Details'], history, 'No history yet.')}
<h2>What the box was asked to do</h2><details><summary>Show the request</summary>${jsonBlock(job['payload'])}</details>`;
}

export function registerJobPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/jobs', async (ctx, s) => {
    const requested = ctx.url.searchParams.get('state') ?? '';
    const state = (JOB_STATES as readonly string[]).includes(requested) ? requested : undefined;
    const names = new Map((await listAccounts(cloud, s.staff)).map((a) => [String(a['account_id']), String(a['display_name'])]));
    const waiting = new Map(
      (await listVerifyJobs(cloud, s.staff))
        .filter((v) => v['state'] === 'QUEUED' || v['state'] === 'CLAIMED')
        .map((v) => [String(v['target_job_id']), String(v['job_id'])]),
    );
    const check: CheckColumn = { csrf: s.csrf, waiting };
    const filters = [link('/admin/jobs', 'All'), ...JOB_STATES.map((st) => link(`/admin/jobs?state=${st}`, wordFor(JOB_STATE_WORDS, st)))].join(' · ');
    let body = `<p>Show: ${filters}</p>`;
    if (!state) {
      const unknown = (await listJobs(cloud, s.staff, { state: 'UNKNOWN' })).reverse();
      body += `<h2>Checking</h2><p>${esc(UNKNOWN_HELP)}</p>${table([...HEADERS, 'Check'], jobRows(unknown, names, check), 'Nothing is being checked.')}`;
    }
    const jobs = (await listJobs(cloud, s.staff, { state })).reverse();
    const more = jobs.length > MAX_JOB_ROWS ? `<p>Showing the newest ${MAX_JOB_ROWS} of ${jobs.length}.</p>` : '';
    const withCheck = state === 'UNKNOWN';
    const heading = state ? wordFor(JOB_STATE_WORDS, state) : 'All jobs';
    body += `<h2>${esc(heading)}</h2>${more}${table(withCheck ? [...HEADERS, 'Check'] : HEADERS, jobRows(jobs.slice(0, MAX_JOB_ROWS), names, withCheck ? check : null), 'No jobs here.')}`;
    showPage(ctx.res, s, 'Jobs', body);
  });

  kit.page('/admin/jobs/:jobId', async (ctx, s) => {
    const job = await getJob(cloud, s.staff, ctx.params['jobId']!);
    const account = (await listAccounts(cloud, s.staff)).find((a) => a['account_id'] === job['account_id']);
    const checks = await listVerifyJobs(cloud, s.staff, { targetJobId: String(job['job_id']) });
    showPage(ctx.res, s, `${wordFor(JOB_KIND_WORDS, job['kind'])} job`, jobBody(job, account, checks, s.csrf));
  });

  /**
   * Issue #380, "Don't send": cancels one reply the box has not picked up (audited, reply-cancel.ts). Any other state is
   * refused with the plain-words 409 page and nothing changes. Returns to the lead page or the job page it came from.
   */
  kit.action('/admin/jobs/:jobId/cancel', async (ctx, s, form) => {
    const { job } = await cancelQueuedReply(cloud, s.staff, ctx.params['jobId']!);
    const leadId = job['payload']?.['lead_id'];
    const back = formText(form, 'back') === 'lead' && typeof leadId === 'string' ? adminPath('leads', leadId) : adminPath('jobs', String(job['job_id']));
    redirect(ctx.res, back);
  });

  /**
   * #374 (owner option A), "It wasn't sent": closes one UNKNOWN reply as not sent when the inbox checks since show no
   * reply from us (audited, reply-cancel.ts). Anything else is the plain-words 409 page and nothing changes.
   */
  kit.action('/admin/jobs/:jobId/not-sent', async (ctx, s, form) => {
    const { job } = await markReplyNotSent(cloud, s.staff, ctx.params['jobId']!);
    const leadId = job['payload']?.['lead_id'];
    const back = formText(form, 'back') === 'lead' && typeof leadId === 'string' ? adminPath('leads', leadId) : adminPath('jobs', String(job['job_id']));
    redirect(ctx.res, back);
  });

  /** Asks the box to look whether the change happened. It never repeats the change itself. */
  kit.action('/admin/jobs/:jobId/reconcile', async (ctx, s) => {
    const { job } = await requestReconcile(cloud, s.staff, ctx.params['jobId']!);
    redirect(ctx.res, adminPath('jobs', String(job['job_id'])));
  });
}
