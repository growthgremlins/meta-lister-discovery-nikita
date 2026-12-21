import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { VEHICLE_FIELDS } from '../inventory/model.js';
import { usd } from '../services/util.js';
import type { DashboardKit } from './kit.js';
import { adminPath, badge, codeText, esc, externalLink, facts, fmtTime, link, numberText, showPage, table, type Tone } from './layout.js';
import {
  getInventoryVehicle,
  INVENTORY_FILTERS,
  inventoryFilterOf,
  latestObservation,
  listInventoryVehicles,
  listOpenIssues,
  listVehicleChanges,
  type InventoryFilter,
} from './inventory-queries.js';
import {
  CHANGE_ACTOR_WORDS,
  CHANGE_KIND_WORDS,
  FIELD_WORDS,
  INVENTORY_FILTER_WORDS,
  PRESENCE_WORDS,
  PROVENANCE_WORDS,
} from './inventory-words.js';
import { issuesText } from './sources-page.js';
import { wordFor } from './words.js';

/*
 * Extracted inventory of the operator dashboard: the vehicles read from the dealership sources with their presence
 * on the source, one vehicle's per-field provenance and change history, and the open data issues (records that
 * could not become vehicles). Read-only: nothing here changes data.
 */

const PRESENCE_TONES: Readonly<Record<string, Tone>> = { PRESENT: 'good', MISSING: 'warn', GONE: 'bad' };
const PROVENANCE_TONES: Readonly<Record<string, Tone>> = { observed: 'good', inferred: 'warn', missing: 'plain' };

function vehicleTitle(v: Row): string {
  return [v['year'], v['make'], v['model'], v['trim']].filter((x) => x !== null && x !== undefined && x !== '').join(' ');
}

/** Present, missing since <time>, or gone (since <time>). */
function presenceText(state: Row | undefined): string {
  if (!state) return esc('Not read from a source');
  const s = String(state['state']);
  const words = badge(wordFor(PRESENCE_WORDS, s), PRESENCE_TONES[s] ?? 'plain');
  if (s === 'MISSING') return `${words} ${esc('Missing since')} ${fmtTime(state['missing_since'])}`;
  if (s === 'GONE') return `${words} ${esc('missing since')} ${fmtTime(state['missing_since'])}`;
  return words;
}

function moneyText(cents: unknown): string {
  return typeof cents === 'number' && Number.isFinite(cents) ? esc(usd(cents)) : '—';
}

/** A value of the normalized record (a field's value) for people. */
function fieldValueText(field: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (field === 'priceCents' || field === 'price_cents') return moneyText(value);
  if (field === 'mileage') return numberText(value, ' mi');
  if (field === 'sourceUrl') return externalLink(value);
  if (field === 'photos' && Array.isArray(value)) return esc(`${value.length} photo${value.length === 1 ? '' : 's'}`);
  if (Array.isArray(value)) return esc(value.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(', '));
  if (typeof value === 'object') return esc(JSON.stringify(value));
  return esc(value);
}

function evidenceText(field: Record<string, unknown>): string {
  const ev = (field['evidence'] && typeof field['evidence'] === 'object' ? field['evidence'] : field) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof ev['locator'] === 'string') parts.push(`<code>${esc(ev['locator'])}</code>`);
  if (typeof ev['rule'] === 'string') parts.push(`${esc('rule')} <code>${esc(ev['rule'])}</code>`);
  if (typeof ev['url'] === 'string') parts.push(externalLink(ev['url'], 'page'));
  if (typeof ev['snippet'] === 'string') parts.push(`<small>${esc(ev['snippet'])}</small>`);
  return parts.length > 0 ? parts.join(' ') : '—';
}

function provenanceRows(normalized: unknown): string[][] {
  if (!normalized || typeof normalized !== 'object') return [];
  const record = normalized as Record<string, unknown>;
  return VEHICLE_FIELDS.flatMap((name) => {
    const field = record[name];
    if (!field || typeof field !== 'object') return [];
    const f = field as Record<string, unknown>;
    const provenance = String(f['provenance'] ?? '');
    return [
      [
        esc(wordFor(FIELD_WORDS, name)),
        fieldValueText(name, f['value']),
        `${badge(wordFor(PROVENANCE_WORDS, provenance), PROVENANCE_TONES[provenance] ?? 'plain')}`,
        evidenceText(f),
      ],
    ];
  });
}

/** {column: [old, new]} of a vehicle_changes row, one line per column. */
function changesText(changes: unknown): string {
  if (!changes || typeof changes !== 'object') return '—';
  const lines = Object.entries(changes as Record<string, unknown>).map(([column, pair]) => {
    const [from, to] = Array.isArray(pair) ? pair : [undefined, pair];
    return `${esc(wordFor(FIELD_WORDS, column))}: ${fieldValueText(column, from)} → ${fieldValueText(column, to)}`;
  });
  return lines.length > 0 ? lines.join('<br>') : '—';
}

function filterLinks(current: InventoryFilter | null): string {
  const all = current === null ? '<strong>All</strong>' : link('/admin/inventory', 'All');
  const each = INVENTORY_FILTERS.map((f) =>
    f === current ? `<strong>${esc(INVENTORY_FILTER_WORDS[f])}</strong>` : link(`/admin/inventory?filter=${f}`, INVENTORY_FILTER_WORDS[f]),
  );
  return `<p>${[all, ...each].join(' · ')}</p>`;
}

function inventoryListBody(rows: Row[], current: InventoryFilter | null): string {
  const cells = rows.map((r) => [
    link(adminPath('inventory', 'vehicles', String(r['vehicle_id'])), vehicleTitle(r)),
    esc(r['vin']),
    esc(r['stock_number']),
    `${esc(r['dealership_name'])}<br>${link(adminPath('inventory', 'sources', String(r['source_id'])), r['source_name'])}`,
    presenceText(r),
    fmtTime(r['last_seen_at']),
    moneyText(r['price_cents']),
    issuesText(r['issues']),
  ]);
  return `${filterLinks(current)}<p>${link('/admin/inventory/sources', 'Sources')} · ${link('/admin/inventory/issues', 'Data issues')}</p>
${table(['Vehicle', 'VIN', 'Stock number', 'Source', 'Availability', 'Last seen', 'Price', 'Problems'], cells, current ? 'No vehicle matches this filter.' : 'No vehicle has been read from a source yet.')}`;
}

async function vehicleDetailBody(cloud: Cloud, vehicle: Row, state: Row | undefined): Promise<string> {
  const [observation, changes] = await Promise.all([state ? latestObservation(cloud, state) : Promise.resolve(undefined), listVehicleChanges(cloud, vehicle)]);
  const summary = facts([
    ['Vehicle', esc(vehicleTitle(vehicle))],
    ['VIN', esc(vehicle['vin'])],
    ['Stock number', esc(vehicle['stock_number'])],
    ['Source', state ? link(adminPath('inventory', 'sources', String(state['source_id'])), state['source_name']) : '—'],
    ['Availability', presenceText(state)],
    ['Last seen', fmtTime(state?.['last_seen_at'])],
    ['Last read', state ? link(adminPath('inventory', 'runs', String(state['last_seen_run_id'])), 'Run') : '—'],
    ['On the dashboard', link(adminPath('vehicles', String(vehicle['vehicle_id'])), 'Vehicle page')],
  ]);
  const fields = observation
    ? `<p>${esc('Read')} ${fmtTime(observation['observed_at'])}.</p>${table(['Field', 'Value', 'Where it came from', 'Evidence'], provenanceRows(observation['normalized']), 'No fields.')}
<h3>Problems of this reading</h3><p>${issuesText(observation['issues'])}</p>`
    : '<p>No reading from a source.</p>';
  const history = table(
    ['When', 'What', 'Change', 'Why', 'By'],
    changes.map((c) => [
      fmtTime(c['at']),
      codeText(CHANGE_KIND_WORDS, c['kind']),
      changesText(c['changes']),
      esc(c['reason'] ?? '—'),
      `${esc(wordFor(CHANGE_ACTOR_WORDS, c['actor_type']))}${c['run_id'] ? ` · ${link(adminPath('inventory', 'runs', String(c['run_id'])), 'run')}` : ''}`,
    ]),
    'No change recorded.',
  );
  return `${summary}<h2>Latest reading, field by field</h2>${fields}<h2>Change history</h2>${history}`;
}

function evidenceUrlOf(issue: Row): unknown {
  const normalized = (issue['normalized'] ?? {}) as Record<string, { value?: unknown } | undefined>;
  const own = normalized['sourceUrl']?.value;
  if (typeof own === 'string' && own !== '') return own;
  const raw = (issue['raw_evidence'] ?? {}) as { urls?: unknown };
  return Array.isArray(raw.urls) ? raw.urls[0] : undefined;
}

function issuesBody(issues: Row[]): string {
  const rows = issues.map((c) => [
    `${esc(c['dealership_name'])}<br>${link(adminPath('inventory', 'sources', String(c['source_id'])), c['source_name'])}`,
    esc(c['vin'] ?? c['source_key']),
    esc(c['stock_number'] ?? '—'),
    issuesText(c['issues']),
    externalLink(evidenceUrlOf(c) ?? '', 'Page on the website'),
    fmtTime(c['first_seen_at']),
    c['last_run_id'] ? `<a href="${esc(adminPath('inventory', 'runs', String(c['last_run_id'])))}">${fmtTime(c['last_seen_at'])}</a>` : fmtTime(c['last_seen_at']),
  ]);
  return `<p>${esc('Cars on a dealership website that could not become vehicles here. Fix them on the website; the next read picks them up.')}</p>
${table(['Source', 'VIN or key', 'Stock number', 'Problems', 'Evidence', 'First seen', 'Last seen'], rows, 'No open data issue.')}`;
}

export function registerInventoryPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/inventory', async (ctx, s) => {
    // An unknown filter is ignored, never echoed.
    const current = inventoryFilterOf(ctx.url.searchParams.get('filter'));
    const rows = await listInventoryVehicles(cloud, s.staff, current);
    const title = current ? `Inventory: ${INVENTORY_FILTER_WORDS[current]}` : 'Inventory';
    showPage(ctx.res, s, title, inventoryListBody(rows, current));
  });

  kit.page('/admin/inventory/vehicles/:vehicleId', async (ctx, s) => {
    const { vehicle, state } = await getInventoryVehicle(cloud, s.staff, ctx.params['vehicleId']!);
    showPage(ctx.res, s, vehicleTitle(vehicle) || 'Vehicle', await vehicleDetailBody(cloud, vehicle, state));
  });

  kit.page('/admin/inventory/issues', async (ctx, s) => {
    showPage(ctx.res, s, 'Data issues', issuesBody(await listOpenIssues(cloud, s.staff)));
  });
}
