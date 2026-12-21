import type { Cloud } from '../context.js';
import { aiSpendHealth, configurationCheck, healthReport, type AiSpendItem, type ConfigFindingCode, type DealershipHealth, type HealthSeverity, type HealthSignal } from '../services/health.js';
import { readinessReport, type CheckStatus, type ReadinessReport } from '../services/readiness.js';
import { LATENCY_STAGE_WORDS, LATENCY_STAGES, replyLatencies, waitWords, type LatencyFigure, type ReplyLatencyReport } from '../services/reply-latency.js';
import { exportReplyTraining, trainingDownloadHeaders, trainingJsonl, trainingRetentionDays } from '../services/reply-training.js';
import type { DashboardKit } from './kit.js';
import { adminPath, badge, esc, fmtTime, link, showPage, table, type Tone } from './layout.js';
import { HEALTH_SEVERITY_WORDS, HEALTH_SIGNAL_WORDS, JOB_KIND_WORDS, JOB_STATE_WORDS, wordFor } from './words.js';

/*
 * System health (task obs-1-health-rollup): one row per dealership, worst first, with what needs a person and links to
 * the page that shows it. Read only: no buttons, nothing is retried or restarted from here. Tenant staff see their own
 * dealerships; the Dreidas admin sees all. Every value is escaped; reasons are plain text from services/health.ts.
 */

const CONFIG_FINDING_WORDS: Readonly<Record<ConfigFindingCode, string>> = {
  DUPLICATE_DEALERSHIP_NAME: 'Two dealerships with the same name',
  SOURCE_WITHOUT_BOX: 'Website source on a dealership without a box',
  BOX_WITHOUT_SOURCE: 'Box on a dealership without a website source',
  NO_WEBSITE_ORIGINS: 'No website address for the box',
};

const TONE: Record<HealthSeverity, Tone> = { critical: 'bad', warning: 'warn', ok: 'good' };

function severityBadge(severity: HealthSeverity): string {
  return badge(wordFor(HEALTH_SEVERITY_WORDS, severity), TONE[severity]);
}

function signalItem(sig: HealthSignal): string {
  const when = sig.since ? `<br><small>Since ${fmtTime(sig.since)}${sig.last_ok_at ? ` · last good ${fmtTime(sig.last_ok_at)}` : ''}</small>` : '';
  return `<li>${severityBadge(sig.severity)} <strong>${esc(wordFor(HEALTH_SIGNAL_WORDS, sig.code))}</strong> ${link(sig.link, 'Open')}<br>${esc(sig.reason)}${when}</li>`;
}

function signalsCell(d: DealershipHealth): string {
  if (d.signals.length === 0) return 'Nothing needs attention.';
  return `<ul class="signals">${d.signals.map(signalItem).join('')}</ul>`;
}

function lastCell(d: DealershipHealth): string {
  return [
    `Inbox sync: ${fmtTime(d.last.inbox_sync_at)}`,
    `Inventory run: ${fmtTime(d.last.inventory_run_at)}`,
    `Listing job: ${fmtTime(d.last.listing_job_at)}`,
    `GHL check: ${fmtTime(d.last.ghl_verification_at)}`,
  ].join('<br>');
}

function pagesCell(d: DealershipHealth): string {
  return [
    link('/admin/devices', 'Devices'),
    link('/admin/accounts', 'Accounts'),
    link('/admin/inventory/sources', 'Sources'),
    link('/admin/jobs', 'Jobs'),
    link('/admin/exceptions', 'Exceptions'),
    link(adminPath('ghl', d.dealership_id), 'GHL'),
  ].join('<br>');
}

/*
 * Cloud readiness (#453): the Dreidas admin's view of services/readiness.ts, the cloud itself rather than one dealership.
 * Read only, like the rest of the page. Dealership-group staff never see it (the report is the platform admin's only).
 */
const READINESS_WORDS: Readonly<Record<CheckStatus, string>> = { ok: 'Working', degraded: 'Needs a look', off: 'Not used on this cloud' };
const READINESS_TONE: Readonly<Record<CheckStatus, Tone>> = { ok: 'good', degraded: 'warn', off: 'plain' };
type ReadinessPart = keyof ReadinessReport['checks'];
const READINESS_PARTS: ReadonlyArray<{ part: ReadinessPart; title: string; href: string | null }> = [
  { part: 'database', title: 'Database', href: null },
  { part: 'boxes', title: 'Boxes calling in', href: '/admin/devices' },
  { part: 'job_queue', title: 'Jobs waiting', href: '/admin/jobs' },
  { part: 'listing_planner', title: 'Listing planner', href: '/admin/plans' },
  { part: 'inventory_scheduler', title: 'Inventory updates', href: '/admin/inventory/sources' },
  { part: 'backup', title: 'Backups', href: null },
];
/** The most boxes or job kinds listed in one cell; the rest are counted. */
const READINESS_LIST_MAX = 10;

function readinessBadge(status: CheckStatus): string {
  return badge(READINESS_WORDS[status], READINESS_TONE[status]);
}

const sentence = (text: string) => esc(text.charAt(0).toUpperCase() + text.slice(1));

function shortList(items: string[]): string {
  const shown = items.slice(0, READINESS_LIST_MAX).map((item) => `<li>${item}</li>`).join('');
  const more = items.length > READINESS_LIST_MAX ? `<li>and ${esc(items.length - READINESS_LIST_MAX)} more</li>` : '';
  return `<ul class="signals">${shown}${more}</ul>`;
}

/** What the check found, in words: the report's own line, with job kinds and states in the dashboard's words. */
function readinessDetail(report: ReadinessReport, part: ReadinessPart): string {
  const c = report.checks;
  switch (part) {
    case 'boxes': {
      const silent = c.boxes.boxes.filter((b) => b.status === 'degraded');
      if (silent.length === 0) return sentence(c.boxes.summary);
      const items = silent.map(
        (b) => `${esc(b.name ?? 'Box')} <small>${esc(b.device_id)}</small> · last call ${b.last_poll_at ? fmtTime(b.last_poll_at) : 'never'}`,
      );
      return `${sentence(c.boxes.summary)}${shortList(items)}`;
    }
    case 'job_queue': {
      const q = c.job_queue;
      if (q.queues.length === 0) return q.status === 'ok' ? 'Nothing is waiting.' : sentence(q.summary);
      const stuck = q.queues.filter((x) => x.status === 'degraded').length;
      const waiting = q.queues.reduce((n, x) => n + x.count, 0);
      const items = q.queues.map(
        (x) =>
          `${x.status === 'degraded' ? `${readinessBadge('degraded')} ` : ''}${esc(wordFor(JOB_KIND_WORDS, x.kind))} · ${esc(wordFor(JOB_STATE_WORDS, x.state))}: ${esc(x.count)} · the oldest since ${fmtTime(x.oldest_at)}`,
      );
      const head = stuck > 0 ? 'Some jobs are not moving.' : `${esc(waiting)} jobs waiting, none for too long.`;
      return `${head}${shortList(items)}`;
    }
    case 'listing_planner':
    case 'inventory_scheduler': {
      const loop = c[part];
      if (loop.status === 'off') return 'This cloud does not run it.';
      return `${sentence(loop.summary)}${loop.last_pass_finished_at ? `<br><small>Last pass ${fmtTime(loop.last_pass_finished_at)}</small>` : ''}`;
    }
    case 'backup': {
      const b = c.backup;
      if (b.status === 'off') return 'This cloud does not read the backup report yet. The next cloud update sets it up.';
      return `${sentence(b.summary)}${b.finished_at ? `<br><small>Last backup finished ${fmtTime(b.finished_at)}</small>` : ''}`;
    }
    default:
      return sentence(c[part].summary);
  }
}

function readinessSection(report: ReadinessReport): string {
  const rows = READINESS_PARTS.map(({ part, title, href }) => [
    `<strong data-readiness-check="${esc(part)}">${esc(title)}</strong>`,
    readinessBadge(report.checks[part].status),
    readinessDetail(report, part),
    href ? link(href, 'Open') : '—',
  ]);
  return `<h2 id="cloud-readiness">Cloud readiness</h2>
<p>The Meta Lister cloud itself: its database, the boxes calling in, the jobs waiting for a box, the listing planner, the inventory updates and the backups. Shown to Dreidas only.</p>
<p>${readinessBadge(report.status)} <small>Checked ${fmtTime(report.generated_at)}</small></p>
${table(['Part', 'Status', 'What we found', 'Page'], rows, 'No checks.')}`;
}

/*
 * Replies (#471): the reply wait times in full and the training data download. The Dreidas admin only, like the
 * readiness section. The download is a plain link per dealership group: the file is built in memory, sent, and
 * recorded (services/reply-training.ts); nothing is written to the cloud's disk.
 */
export const TRAINING_DATA_PATH = '/admin/health/training-data';

function figureCell(f: LatencyFigure): string {
  if (f.count === 0) return '—';
  return `${esc(waitWords(f.median_seconds))}<br><small>9 in 10 within ${esc(waitWords(f.p90_seconds))} · ${esc(f.count)}</small>`;
}

function replyWaitSection(report: ReplyLatencyReport): string {
  const rows = report.rows.map((r) => [
    `<strong>${esc(r.account_name)}</strong><br><small>${esc(r.account_id)} · ${esc(r.tenant_id)}</small>`,
    esc(r.day),
    ...LATENCY_STAGES.map((stage) => figureCell(r[stage])),
  ]);
  return `<h2 id="reply-wait-times">Reply wait times</h2>
<p>For each salesperson and day (the dealership's own day), over the last ${esc(report.days)} days: the typical wait (the median) and the time 9 in 10 replies stayed within. Message seen to draft counts from when the cloud first saw the buyer's message; box pick-up is when the dealership's box took the reply to send it; confirmed sent is when the box saw it on Facebook. Shown to Dreidas only.</p>
${table(['Salesperson', 'Day', ...LATENCY_STAGES.map((stage) => LATENCY_STAGE_WORDS[stage])], rows, 'No reply was drafted in these days.')}`;
}

async function trainingSection(cloud: Cloud): Promise<string> {
  const tenants = await cloud.db.query('SELECT tenant_id, name FROM tenants ORDER BY name, tenant_id');
  const dealerships = await cloud.db.query('SELECT dealership_id, tenant_id, name FROM dealerships ORDER BY name, dealership_id');
  const days = trainingRetentionDays(cloud);
  const retention =
    days === null
      ? 'Kept until the owner picks a period: no reply loses its text yet.'
      : `Replies decided more than ${days} days ago lose their text and are never exported.`;
  const download = (tenantId: string, dealershipId?: string) =>
    `${TRAINING_DATA_PATH}?tenant=${encodeURIComponent(tenantId)}${dealershipId ? `&dealership=${encodeURIComponent(dealershipId)}` : ''}`;
  const rows = tenants.map((t) => {
    const own = dealerships.filter((d) => d['tenant_id'] === t['tenant_id']);
    return [
      `<strong>${esc(t['name'])}</strong><br><small>${esc(t['tenant_id'])}</small>`,
      link(download(t['tenant_id']), 'Download training data'),
      own.length ? own.map((d) => link(download(t['tenant_id'], d['dealership_id']), `Only ${d['name']}`)).join('<br>') : '—',
    ];
  });
  return `<h2 id="training-data">Training data</h2>
<p>Every reply a person sent or skipped, with the assistant's suggestion next to what was approved, for one dealership group at a time and only for conversations about our listings. Names, phone numbers, emails, links, street addresses and Facebook ids are removed before the file is made; the car's year, make, model and price stay. Each download is recorded with who made it. Shown to Dreidas only.</p>
<p><small>${esc(retention)}</small></p>
${table(['Dealership group', 'Whole group', 'One dealership'], rows, 'No dealership groups yet.')}`;
}

/** #489: today's AI model spending against the daily cap, one line, the Dreidas admin only ('' for anyone else). */
export function aiSpendSection(item: AiSpendItem | null): string {
  if (!item) return '';
  return '<h2 id="ai-spending">AI model spending today</h2>\n<p data-ai-spend="' + esc(item.severity) + '">' + severityBadge(item.severity) + ' ' + esc(item.reason) + '</p>';
}

export function registerHealthPages(kit: DashboardKit, cloud: Cloud): void {
  // #471: the training data download (JSONL). exportReplyTraining refuses anyone but the Dreidas admin and a missing tenant.
  kit.page(TRAINING_DATA_PATH, async (ctx, s) => {
    const q = ctx.url.searchParams;
    const exp = await exportReplyTraining(cloud, s.staff, { tenantId: q.get('tenant'), dealershipId: q.get('dealership') });
    const body = trainingJsonl(exp);
    ctx.res.writeHead(200, trainingDownloadHeaders(exp, body));
    ctx.res.end(body);
  });


  kit.page('/admin/health', async (ctx, s) => {
    const report = await healthReport(cloud, s.staff);
    const count = (severity: HealthSeverity) => report.dealerships.filter((d) => d.severity === severity).length;
    const showTenant = s.staff.role === 'platform_admin';
    const rows = report.dealerships.map((d) => [
      `<strong>${esc(d.name)}</strong><br><small>${esc(d.dealership_id)}${showTenant ? ` · ${esc(d.tenant_id)}` : ''}</small>`,
      severityBadge(d.severity),
      signalsCell(d),
      lastCell(d),
      pagesCell(d),
    ]);
    // Setup mistakes that no failing job points at (services/health.ts configurationCheck), each with the page that fixes it.
    const findings = await configurationCheck(cloud, s.staff);
    // The cloud's own readiness (#453): the Dreidas admin only; the report never throws for them.
    const readiness = s.staff.role === 'platform_admin' ? readinessSection(await readinessReport(cloud, s.staff)) : '';
    // #471: reply wait times and the training data download, the Dreidas admin only.
    const replies = s.staff.role === 'platform_admin' ? `${replyWaitSection(await replyLatencies(cloud, s.staff))}\n${await trainingSection(cloud)}` : '';
    const aiSpend = aiSpendSection(await aiSpendHealth(cloud, s.staff));
    const findingRows = findings.map((f) => [
      `<strong>${esc(f.dealership_name)}</strong><br><small>${esc(f.dealership_id)}${showTenant ? ` · ${esc(f.tenant_id)}` : ''}</small>`,
      `<span data-config-finding="${esc(f.code)}">${esc(CONFIG_FINDING_WORDS[f.code])}</span>`,
      esc(f.reason),
      link(f.link, 'Fix it'),
    ]);
    const configuration = `<h2 id="configuration-check">Configuration check</h2>
<p>How the dealerships are set up: names that can be mixed up, website sources and boxes that are not on the same dealership, and dealerships whose box may open no website. Each row links to the page where it is fixed.</p>
${table(['Dealership', 'What', 'Detail', 'Where'], findingRows, 'Nothing to fix: no setup mistake was found.')}`;
    showPage(
      ctx.res,
      s,
      'System health',
      `<p>Every dealership, worst first. Each problem says what is wrong and links to the page that shows it. Nothing on this page changes anything. Testmarket only.</p>
<p>${severityBadge('critical')} ${esc(count('critical'))} · ${severityBadge('warning')} ${esc(count('warning'))} · ${severityBadge('ok')} ${esc(count('ok'))} <small>Checked ${fmtTime(report.generated_at)}</small></p>
${table(['Dealership', 'Health', 'What needs attention', 'Last good work', 'Pages'], rows, 'No dealerships yet.')}
${readiness}
${replies}
${aiSpend}
${configuration}
<p><small>A box is offline after ${esc(report.thresholds.deviceOfflineSeconds)} s without a heartbeat. ${esc(report.thresholds.crashLoopRestarts)} worker restarts in ${esc(Math.round(report.thresholds.restartWindowSeconds / 60))} min count as a crash loop.</small></p>`,
    );
  });
}
