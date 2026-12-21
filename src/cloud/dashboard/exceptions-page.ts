import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { listAccounts } from '../services/accounts.js';
import { healthThresholds } from '../services/health.js';
import { inboxReadSignals } from '../services/inbox-health.js';
import { listDealerships } from '../services/onboarding.js';
import { connectionBadge, ONLINE_WITHIN_SECONDS } from './devices-page.js';
import { inboxLayoutLine, inboxLayoutRecord } from './inbox-layout-view.js';
import { listSourcesWithDealership } from './inventory-queries.js';
import { RUN_ERROR_WORDS } from './inventory-words.js';
import type { DashboardKit } from './kit.js';
import { adminPath, badge, codeText, esc, fmtTime, link, postButton, showPage, table } from './layout.js';
import { listJobsInState, listOpenCandidates, listPlans, MAX_EXCEPTION_ROWS } from './listing-queries.js';
import { ACCOUNT_REASON_WORDS, NEXT_STEP, PLAN_INTENT_WORDS } from './listing-words.js';
import { holdReasonsText, planVehicleText } from './plans-page.js';
import { listDevices } from './queries.js';
import { freshnessBadge, freshnessOf, issuesText } from './sources-page.js';
import { ACCOUNT_STATUS_WORDS, FAILURE_WORDS, HEALTH_SIGNAL_WORDS, JOB_KIND_WORDS, NOT_SENT_CODE_WORDS, wordFor } from './words.js';

/*
 * The exceptions queue of the operator dashboard (task dsh-2-listing-exception-pages): everything that needs a person,
 * in one place, each row with what to do next. Jobs whose result is being checked keep the "Check what happened"
 * button (POST /admin/jobs/:jobId/reconcile in jobs-page.ts). Read only otherwise. Testmarket only.
 */

const next = (text: string) => `<strong>${esc(text)}</strong>`;
/** #502: what to do about an inbox that is not being read. */
const INBOX_NEXT_STEP = "Look at the salesperson's browser: a window over the inbox, a sign-in or a Facebook notice stops the reads.";

/** fix-inbox-layout-unsupported: the inbox page record of a failed inbox read, on its own line; '' without one. */
const layoutLine = (raw: unknown): string => {
  const record = inboxLayoutRecord({ inbox_layout: raw });
  return record === null ? '' : `<br>${inboxLayoutLine(record)}`;
};

function section(title: string, headers: string[], rows: string[][], empty: string): string {
  return `<h2>${esc(title)} (${rows.length})</h2>${table(headers, rows, empty)}`;
}

function jobLink(job: Row): string {
  return `${link(adminPath('jobs', String(job['job_id'])), wordFor(JOB_KIND_WORDS, job['kind']))}<br><small>${esc(job['job_id'])}</small>`;
}

function accountNextStep(account: Row): string {
  if (account['status_reason'] === 'DEVICE_REVOKED') return NEXT_STEP.DEVICE_REVOKED;
  return account['status'] === 'DISABLED' ? NEXT_STEP.ACCOUNT_DISABLED : NEXT_STEP.ACCOUNT_NEEDS_ATTENTION;
}

function deviceNextStep(device: Row): string | null {
  if (device['status'] !== 'ACTIVE') return NEXT_STEP.DEVICE_REVOKED;
  const seconds = device['seen_seconds_ago'];
  if (seconds === null || seconds === undefined) return NEXT_STEP.DEVICE_NEVER;
  return Number(seconds) > ONLINE_WITHIN_SECONDS ? NEXT_STEP.DEVICE_OFFLINE : null;
}

export function registerExceptionPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/exceptions', async (ctx, s) => {
    const NEXT = 'What to do next';
    const [allUnknownJobs, allFailedJobs, heldPlans, accounts, devices, sources, candidates, dealerships] = [
      await listJobsInState(cloud, s.staff, 'UNKNOWN'),
      await listJobsInState(cloud, s.staff, 'FAILED'),
      await listPlans(cloud, s.staff, { state: 'HELD' }, MAX_EXCEPTION_ROWS),
      await listAccounts(cloud, s.staff),
      await listDevices(cloud, s.staff),
      await listSourcesWithDealership(cloud, s.staff),
      await listOpenCandidates(cloud, s.staff),
      await listDealerships(cloud, s.staff),
    ];
    // Old jobs of a removed account are not anyone's to act on: the account is off and out of every list (listAccounts).
    const present = new Set(accounts.map((a) => String(a['account_id'])));
    const unknownJobs = allUnknownJobs.filter((j) => present.has(String(j['account_id'])));
    const failedJobs = allFailedJobs.filter((j) => present.has(String(j['account_id'])));
    // #502: accounts whose inbox reads keep failing or stopped (services/inbox-health.ts), tenant-scoped like the rest.
    const inboxSignals = [...(await inboxReadSignals(cloud.db, s.staff.role === 'platform_admin' ? null : s.staff.tenantId, healthThresholds())).values()].flat();
    const deviceName = new Map(devices.map((d) => [String(d['device_id']), String(d['name'])]));
    // obs-1: the dealership of each job and account row, through the account (both lists are tenant-scoped).
    const dealershipName = new Map(dealerships.map((d) => [String(d['dealership_id']), String(d['name'])]));
    const accountDealership = new Map(accounts.map((a) => [String(a['account_id']), String(a['dealership_id'])]));
    const dealershipOf = (accountId: unknown) => esc(dealershipName.get(accountDealership.get(String(accountId)) ?? '') ?? '—');

    const unknownRows = unknownJobs.map((j) => [
      jobLink(j),
      dealershipOf(j['account_id']),
      esc(j['account_name']),
      codeText(FAILURE_WORDS, j['failure_reason']),
      fmtTime(j['updated_at']),
      `${next(NEXT_STEP.UNKNOWN_JOB)}<br>${postButton(adminPath('jobs', String(j['job_id']), 'reconcile'), 'Check what happened', s.csrf)}`,
    ]);
    const failedRows = failedJobs.map((j) => [
      jobLink(j),
      dealershipOf(j['account_id']),
      esc(j['account_name']),
      // fix-unattended-store-description-sha: why the box stopped, when it said (jobs.result.code).
      codeText(FAILURE_WORDS, j['failure_reason']) +
        (j['result_code'] ? `<br>${codeText(NOT_SENT_CODE_WORDS, j['result_code'])}` : '') +
        // fix-inbox-layout-unsupported: what the box saw on an inbox page it could not read (no text, no names).
        layoutLine(j['inbox_layout']),
      fmtTime(j['finished_at'] ?? j['updated_at']),
      next(NEXT_STEP.FAILED_JOB),
    ]);
    const accountName = new Map(accounts.map((a) => [String(a['account_id']), String(a['display_name'])]));
    const inboxRows = inboxSignals.slice(0, MAX_EXCEPTION_ROWS).map((sig) => [
      `${esc(accountName.get(String(sig.account_id)) ?? '')}<br><small>${esc(sig.account_id)}</small>`,
      dealershipOf(sig.account_id),
      `<strong>${esc(wordFor(HEALTH_SIGNAL_WORDS, sig.code))}</strong><br>${esc(sig.reason)}`,
      fmtTime(sig.since),
      `${next(INBOX_NEXT_STEP)}<br>${link(sig.link, 'Open the browser')}`,
    ]);
    const heldRows = heldPlans.map((p) => [
      planVehicleText(p),
      esc(wordFor(PLAN_INTENT_WORDS, p['intent'])),
      holdReasonsText(p['hold_reasons'], p),
      fmtTime(p['updated_at']),
      next(NEXT_STEP.HELD_PLAN),
    ]);
    const accountRows = accounts
      .filter((a) => a['status'] === 'NEEDS_ATTENTION' || a['status'] === 'DISABLED')
      .slice(0, MAX_EXCEPTION_ROWS)
      .map((a) => [
        `${esc(a['display_name'])}<br><small>${esc(a['account_id'])}</small>`,
        dealershipOf(a['account_id']),
        esc(deviceName.get(String(a['device_id'])) ?? a['device_id']),
        badge(wordFor(ACCOUNT_STATUS_WORDS, a['status']), a['status'] === 'DISABLED' ? 'plain' : 'bad'),
        codeText(ACCOUNT_REASON_WORDS, a['status_reason']),
        next(accountNextStep(a)),
      ]);
    const deviceRows = devices
      .map((d) => ({ d, step: deviceNextStep(d) }))
      .filter((x) => x.step !== null)
      .slice(0, MAX_EXCEPTION_ROWS)
      .map(({ d, step }) => [
        `${esc(d['name'])}<br><small>${esc(d['device_id'])}</small>`,
        esc(d['dealership_name']),
        connectionBadge(d),
        fmtTime(d['last_seen_at']),
        next(step!),
      ]);
    const now = Date.now();
    const sourceRows = sources
      .filter((src) => src['status'] !== 'DISABLED' && freshnessOf(src, now) !== 'fresh')
      .slice(0, MAX_EXCEPTION_ROWS)
      .map((src) => [
        link(adminPath('inventory', 'sources', String(src['source_id'])), src['name']),
        esc(src['dealership_name']),
        freshnessBadge(src),
        `${codeText(RUN_ERROR_WORDS, src['last_error_code']) || 'No error'}<br><small>Last good read: ${fmtTime(src['last_success_at'])}</small>`,
        next(freshnessOf(src, now) === 'failing' ? NEXT_STEP.SOURCE_FAILING : NEXT_STEP.SOURCE_STALE),
      ]);
    const candidateRows = candidates.map((c) => [
      `${esc(c['vin'] ?? '—')}<br><small>${esc(c['stock_number'] ?? '')}</small>`,
      esc(c['source_name']),
      issuesText(c['issues']),
      fmtTime(c['last_seen_at']),
      `${next(NEXT_STEP.CANDIDATE_OPEN)}<br>${link('/admin/inventory/issues', 'Data issues')}`,
    ]);

    showPage(
      ctx.res,
      s,
      'Problems',
      `<p>Everything that needs a person, in one place. Each row says what to do next. A list shows at most ${MAX_EXCEPTION_ROWS} rows, newest first.</p>
${section('Checking what happened', ['Job', 'Dealership', 'Account', 'Reason', 'Last change', NEXT], unknownRows, 'Nothing is being checked.')}
${section('Inboxes not being read', ['Salesperson', 'Dealership', 'What', 'Since', NEXT], inboxRows, 'Every inbox that should be read is being read.')}
${section('Stopped jobs', ['Job', 'Dealership', 'Account', 'Reason', 'Stopped', NEXT], failedRows, 'No stopped jobs.')}
${section('Held listing plans', ['Vehicle', 'What', 'Why it waits', 'Since', NEXT], heldRows, 'No plan is held.')}
${section('Accounts that need attention or are turned off', ['Salesperson', 'Dealership', 'Box', 'Status', 'Why', NEXT], accountRows, accounts.length === 0 ? 'No accounts yet.' : 'No account needs attention.')}
${section('Boxes that are offline or turned off', ['Box', 'Dealership', 'Connection', 'Last heartbeat', NEXT], deviceRows, devices.length === 0 ? 'No boxes yet.' : 'No box needs attention.')}
${section('Inventory sources that are failing or stale', ['Source', 'Dealership', 'Freshness', 'Last problem', NEXT], sourceRows, 'Every source is fresh.')}
${section('Open data issues', ['VIN and stock number', 'Source', 'Problems', 'Last seen', NEXT], candidateRows, 'No open data issues.')}`,
    );
  });
}
