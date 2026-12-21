import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { INVENTORY_AGENT_CAPABILITY } from '../../shared/inventory-protocol.js';
import { inventoryAgentStatus } from '../services/device-agents.js';
import { createPairingCode, revokeDevice } from '../services/devices.js';
import { renameDevice } from '../services/onboarding.js';
import { dealershipDiagnostics, type DiagnosticsBundle } from '../services/diagnostics.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { dealershipOptions, workControlsSection } from './dealerships-page.js';
import { formText, type DashboardKit } from './kit.js';
import { adminPath, badge, codeText, csrfField, esc, fmtTime, isAdmin, link, numberText, showPage, showProblem, table, type Tone } from './layout.js';
import { ADMIN_ONLY, ALREADY_REVOKED, CONFIRM_REVOKE, WAIT_REASON_WORDS } from './listing-words.js';
import { summarizeDeviceStats, type DeviceStatsSummary } from '../services/device-stats.js';
import { listDealershipsWithBoxes, listDevices } from './queries.js';
import { JOB_KIND_WORDS, wordFor } from './words.js';

/** A box counts as online when its last heartbeat is at most this old (the worker beats every 10 s by default). */
export const ONLINE_WITHIN_SECONDS = 60;

export interface HeartbeatView {
  accounts: { account_id?: string; browser?: string; session_state?: string | null }[];
  stats: Record<string, unknown>;
}

/** The last heartbeat a box sent (devices.last_heartbeat), read defensively because it is data from the box. */
export function heartbeatOf(device: Row): HeartbeatView {
  const beat = (device['last_heartbeat'] ?? {}) as Partial<HeartbeatView>;
  return {
    accounts: Array.isArray(beat.accounts) ? beat.accounts : [],
    stats: beat.stats && typeof beat.stats === 'object' ? beat.stats : {},
  };
}

function ago(seconds: number): string {
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}

/** Online, offline (with how long ago), never connected, or turned off. */
export function connectionBadge(device: Row): string {
  if (device['status'] !== 'ACTIVE') return badge('Turned off (revoked)', 'bad');
  const seconds = device['seen_seconds_ago'];
  if (seconds === null || seconds === undefined) return badge('Never connected', 'warn');
  if (seconds <= ONLINE_WITHIN_SECONDS) return badge('Online', 'good');
  return badge(`Offline, last seen ${ago(seconds)} ago`, 'bad');
}

/** A box's inventory reader counts as ready when it asked the cloud for work at most this long ago. */
export const READER_READY_SECONDS = 120;

export interface ReaderStatus {
  /** ready: polling and able to fetch pages; offline: it was there and stopped; none: this box has no reader (yet); off: the box is revoked. */
  state: 'ready' | 'offline' | 'none' | 'off';
  /** One plain sentence for staff. */
  text: string;
  tone: Tone;
  /** When the reader last asked for work (ISO), or null when it never has. */
  lastSeenAt: string | null;
}

/**
 * The inventory reader of one box (the agent that opens dealership website pages for the cloud,
 * docs/ops/INVENTORY_BOX_COLLECTION.md), in plain words: ready when it asked for work in the last READER_READY_SECONDS
 * and says it can fetch pages; a box that never ran one needs the software update; otherwise offline since its last
 * sign. Null device id, another tenant's device or an unknown one read as "no reader".
 */
export async function readerStatusOf(cloud: Cloud, tenantId: string, deviceId: string | null | undefined, now: number = Date.now()): Promise<ReaderStatus> {
  const none: ReaderStatus = { state: 'none', text: 'This box has no inventory reader yet — it needs the software update.', tone: 'warn', lastSeenAt: null };
  if (typeof deviceId !== 'string' || deviceId === '') return none;
  const device = await cloud.db.one('SELECT status FROM devices WHERE device_id = $1 AND tenant_id = $2', [deviceId, tenantId]);
  if (!device) return none;
  if (device['status'] !== 'ACTIVE') return { state: 'off', text: 'This box is turned off (revoked), so it reads no website.', tone: 'bad', lastSeenAt: null };
  const agent = await inventoryAgentStatus(cloud.db, tenantId, deviceId);
  // The later of what this process saw itself and what the database recorded (another cloud process, or before a restart).
  const seen = [agent?.lastPollAt, agent?.seenAt].map((at) => (at ? Date.parse(at) : NaN)).filter((ms) => Number.isFinite(ms));
  if (!agent || seen.length === 0) return none;
  const last = Math.max(...seen);
  const lastSeenAt = new Date(last).toISOString();
  if (!agent.capabilities.includes(INVENTORY_AGENT_CAPABILITY)) {
    return { state: 'none', text: 'The inventory reader on this box is too old to read websites — it needs the software update.', tone: 'warn', lastSeenAt };
  }
  if (now - last <= READER_READY_SECONDS * 1000) return { state: 'ready', text: 'Inventory reader ready.', tone: 'good', lastSeenAt };
  return { state: 'offline', text: `Inventory reader offline since ${lastSeenAt.slice(0, 16).replace('T', ' ')} UTC.`, tone: 'bad', lastSeenAt };
}

const READER_WORDS: Readonly<Record<ReaderStatus['state'], string>> = { ready: 'Ready', offline: 'Offline', none: 'No reader yet', off: 'Box turned off' };

/** The reader's state as a badge with its sentence in small print. */
export function readerBadge(reader: ReaderStatus): string {
  return `${badge(READER_WORDS[reader.state], reader.tone)}<br><small>${esc(reader.text)}</small>`;
}

/** The build the box reported in its last heartbeat (ops-1 release name and version), read defensively. */
function releaseText(device: Row): string {
  const release = (device['last_heartbeat'] as { release?: { name?: unknown; version?: unknown } } | null)?.release;
  const name = typeof release?.name === 'string' ? release.name : null;
  const version = typeof release?.version === 'string' ? release.version : null;
  return name && version ? `${esc(version)}<br><small>${esc(name)}</small>` : '—';
}

/** The revoke form: an admin must tick the confirmation; an operator is told to ask an admin. */
function revokeForm(device: Row, s: { staff: Parameters<typeof isAdmin>[0]; csrf: string }): string {
  if (device['status'] !== 'ACTIVE') return '';
  if (!isAdmin(s.staff)) return '<small>An admin can turn this box off.</small>';
  return `<form method="post" action="${esc(adminPath('devices', String(device['device_id']), 'revoke'))}">${csrfField(s.csrf)}
<label><input type="checkbox" name="confirm" value="yes" required> Yes, turn this box off</label>
<button type="submit">Revoke box</button></form>`;
}

/** Megabytes as gigabytes with one decimal (the box reports decimal megabytes), or null when it is not a number. */
function gb(mb: unknown): string | null {
  const n = typeof mb === 'number' ? mb : typeof mb === 'string' && mb.trim() !== '' ? Number(mb) : NaN;
  return Number.isFinite(n) && n >= 0 ? `${(n / 1000).toFixed(1)} GB` : null;
}

/** Plain words about one box's memory and load: now, the lowest in the last 24 h and 7 days, and its busiest moment. */
export function capacityLines(device: Row, summary: DeviceStatsSummary | undefined): string[] {
  const { stats } = heartbeatOf(device);
  const free = gb(stats['host_free_mb']);
  const total = gb(stats['host_total_mb']);
  const lines = [free && total ? `Memory free now: ${free} of ${total}` : 'Memory free now: not reported yet'];
  const low24 = gb(summary?.lowFree24hMb);
  const low7 = gb(summary?.lowFree7dMb);
  lines.push(low24 || low7 ? `Lowest free memory: last 24 h ${low24 ?? 'no data'}, last 7 days ${low7 ?? 'no data'}` : 'Lowest free memory: not enough data yet');
  const browsers = summary?.busiestBrowsers7d;
  const load = summary?.busiestLoad7d;
  if (typeof browsers === 'number' && typeof load === 'number') {
    lines.push(`Busiest: ${browsers} ${browsers === 1 ? 'browser' : 'browsers'} running at once, load ${Number(load.toFixed(2))} (last 7 days)`);
  } else {
    lines.push('Busiest: not enough data yet');
  }
  return lines;
}

/** One short block per box, readable on a phone: the box's name, then the three memory and load lines. */
function capacitySection(devices: Row[], summaries: Map<string, DeviceStatsSummary>): string {
  if (devices.length === 0) return '';
  const blocks = devices
    .map((d) => `<h3>${esc(d['name'])} <small>${esc(d['dealership_name'])}</small></h3>
<ul>${capacityLines(d, summaries.get(String(d['device_id']))).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`)
    .join('\n');
  return `<h2>Memory and load</h2>
<p>Each box reports its memory and load about every 10 seconds; the cloud keeps one sample every 5 minutes (the lowest free memory and highest load in that span). Read them in <code>docs/ops/BOX_CAPACITY.md</code>.</p>
${blocks}`;
}

/** The oldest waiting job of each account of each dealership, with why it waits (from the diagnostics bundle). */
function waitingTable(bundles: DiagnosticsBundle[]): string {
  const rows = bundles.flatMap((b) => {
    const accountName = new Map(b.accounts.map((a) => [a.account_id, a.display_name]));
    const deviceName = new Map(b.devices.map((d) => [d.device_id, d.name]));
    return b.waiting.map((w) => [
      `${link(adminPath('jobs', w.job_id), wordFor(JOB_KIND_WORDS, w.kind))}<br><small>${esc(w.job_id)}</small>`,
      esc(accountName.get(w.account_id) ?? w.account_id),
      esc(deviceName.get(w.device_id) ?? w.device_id),
      fmtTime(w.queued_since),
      w.reasons.map((r) => codeText(WAIT_REASON_WORDS, r)).join('<br>'),
    ]);
  });
  return table(['Job', 'Account', 'Box', 'Waiting since', 'Why it waits'], rows, 'No job is waiting.');
}

function versionNotes(bundles: DiagnosticsBundle[]): string {
  return bundles
    .filter((b) => b.versions.mismatch)
    .map((b) => `<p class="callout">The boxes of ${esc(b.dealership.name)} run different builds: ${esc(Object.values(b.versions.by_device).join(', '))}.</p>`)
    .join('');
}

function pairingForm(dealerships: Row[], csrf: string): string {
  if (dealerships.length === 0) return '<p>No dealerships yet. A Dreidas admin adds them first.</p>';
  // Name, the end of the id and the boxes it already has: a box paired to the wrong one of two similar names is hard to undo.
  return `<form method="post" action="/admin/devices/pairing-code">${csrfField(csrf)}
<label>Dealership <select name="dealership_id">${dealershipOptions(dealerships)}</select></label>
<label>Name for the box <input name="device_name" maxlength="80" required></label>
<button type="submit">Make a pairing code</button></form>`;
}

export function registerDevicePages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/devices', async (ctx, s) => {
    const devices = await listDevices(cloud, s.staff);
    const dealerships = await listDealershipsWithBoxes(cloud, s.staff);
    const readers = new Map<string, ReaderStatus>();
    for (const d of devices) readers.set(String(d['device_id']), await readerStatusOf(cloud, String(d['tenant_id']), String(d['device_id'])));
    const rows = devices.map((d) => {
      const { accounts, stats } = heartbeatOf(d);
      const running = accounts.filter((a) => a?.browser === 'RUNNING').length;
      return [
        `${esc(d['name'])}<br><small>${esc(d['device_id'])}</small>`,
        esc(d['dealership_name']),
        connectionBadge(d),
        fmtTime(d['last_seen_at']),
        `${esc(d['agent_version'] ?? '—')}<br><small>protocol ${esc(d['protocol_version'] ?? '—')}</small>`,
        releaseText(d),
        readerBadge(readers.get(String(d['device_id']))!),
        numberText(stats['rss_mb'], ' MB'),
        `${numberText(stats['host_free_mb'], ' MB')} of ${numberText(stats['host_total_mb'], ' MB')}`,
        esc(`${running} of ${accounts.length}`),
        `${revokeForm(d, s)}<br>${link(adminPath('devices', String(d['device_id']), 'rename'), 'Rename')}`,
      ];
    });
    const summaries = await summarizeDeviceStats(cloud, { tenantId: s.staff.role === 'platform_admin' ? null : s.staff.tenantId });
    const bundles = await Promise.all(dealerships.map((dl) => dealershipDiagnostics(cloud, s.staff, String(dl['dealership_id']))));
    const minutes = Math.round(cloud.config.pairingCodeTtlSeconds / 60);
    const headers = ['Box', 'Dealership', 'Connection', 'Last heartbeat', 'Agent version', 'Release', 'Inventory reader', 'Worker memory', 'Free memory (VM)', 'Browsers running', 'Turn off'];
    showPage(
      ctx.res,
      s,
      'Devices',
      `<p>A box is online when it sent a heartbeat in the last ${esc(ONLINE_WITHIN_SECONDS)} seconds. Boxes run listings and messages on testmarket only. The inventory reader is the part of a box that opens its dealership's website for the cloud; it is ready when it asked for work in the last ${esc(READER_READY_SECONDS)} seconds.</p>
${versionNotes(bundles)}${table(headers, rows, 'No boxes paired yet.')}
${capacitySection(devices, summaries)}
${await workControlsSection(cloud, s, '/admin/devices')}
<h2>Waiting jobs</h2><p>The oldest waiting job of each account, and why the box has not picked it up.</p>${waitingTable(bundles)}
<h2>Pair a new box</h2><p>Make a one-time code, then type it on the box during setup. The code works once and stops working after ${esc(minutes)} minutes.</p>
${pairingForm(dealerships, s.csrf)}`,
    );
  });

  kit.action('/admin/devices/pairing-code', async (ctx, s, form) => {
    const dealershipId = formText(form, 'dealership_id');
    const deviceName = formText(form, 'device_name');
    if (!dealershipId || !deviceName || deviceName.length > 80) {
      throw new HttpError(400, 'INVALID_INPUT', 'Pick a dealership and give the box a name of up to 80 characters.');
    }
    const { code, expires_at } = await createPairingCode(cloud, s.staff, { dealershipId, deviceName });
    showPage(
      ctx.res,
      s,
      'Pairing code',
      `<p>Type this code on the box when setup asks for it. It works once and stops working at ${fmtTime(expires_at)}.</p>
<p class="code" data-testid="pairing-code">${esc(code)}</p><p><a href="/admin/devices">Back to devices</a></p>`,
    );
  });

  // Rename (dsh-2): renameDevice, as POST /v1/admin/devices/:id/rename, with its limit (1 to 80 characters). The
  // service checks the tenant and audits DEVICE_RENAMED. Like the API, any staff role may rename.
  kit.page('/admin/devices/:deviceId/rename', async (ctx, s) => {
    const device = (await listDevices(cloud, s.staff)).find((d) => d['device_id'] === ctx.params['deviceId']);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    const id = String(device['device_id']);
    showPage(
      ctx.res,
      s,
      `Rename ${String(device['name'])}`,
      `<form method="post" action="${esc(adminPath('devices', id, 'rename'))}">${csrfField(s.csrf)}
<label>Box name <input name="name" value="${esc(device['name'])}" maxlength="80" required></label>
<button type="submit">Save</button></form><p>${link('/admin/devices', 'Back to devices')}</p>`,
    );
  });

  kit.action('/admin/devices/:deviceId/rename', async (ctx, s, form) => {
    const name = formText(form, 'name');
    if (name.length < 1 || name.length > 80) throw new HttpError(400, 'INVALID_INPUT', 'Give the box a name of 1 to 80 characters.');
    await renameDevice(cloud, s.staff, ctx.params['deviceId']!, name);
    redirect(ctx.res, '/admin/devices');
  });

  kit.action('/admin/devices/:deviceId/revoke', async (ctx, s, form) => {
    const device = await cloud.db.one('SELECT device_id, tenant_id, status FROM devices WHERE device_id = $1', [ctx.params['deviceId']!]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(s.staff, device['tenant_id']);
    if (!isAdmin(s.staff)) return showProblem(ctx.res, s, 403, ADMIN_ONLY);
    if (device['status'] !== 'ACTIVE') return showProblem(ctx.res, s, 409, ALREADY_REVOKED);
    if (formText(form, 'confirm') !== 'yes') return showProblem(ctx.res, s, 400, CONFIRM_REVOKE);
    // revokeDevice re-checks the tenant, cancels the box's waiting jobs, flags its accounts and audits DEVICE_REVOKED.
    await revokeDevice(cloud, s.staff, String(device['device_id']));
    redirect(ctx.res, '/admin/devices');
  });
}
