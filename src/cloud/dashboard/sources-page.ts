import { HttpError, redirect, type RouteContext } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { AVAILABLE_SOURCE_KINDS } from '../inventory/model.js';
import {
  DEFAULT_SCHEDULER_JITTER_MS,
  inventorySyncFor,
  isSourceStale,
  jitterFor,
  RETRY_STEPS_MS,
  setSourceSyncRules,
  SYNC_RULE_DEFAULTS,
  syncRulesOf,
  type SyncRules,
} from '../inventory/sync/index.js';
import { lastPreview, previewOptionsOf, previewSource, PREVIEW_MAX_VEHICLE_PAGES, type InventoryPreview } from '../inventory/preview/index.js';
import { addDealershipOrigin, listDealershipOrigins, normalizeDealershipOrigin } from '../services/dealership-origins.js';
import { usd } from '../services/util.js';
import {
  assignSourceToBox,
  createInventorySource,
  defaultCollectorDevice,
  getInventorySource,
  getSyncRun,
  listObservations,
  listSyncRuns,
  pauseInventorySource,
  resumeInventorySource,
  updateInventorySource,
} from '../services/inventory-sources.js';
import { formMultiline, formText, formWholeNumber, type DashboardKit, type DashboardSession } from './kit.js';
import { dealershipOptions, dealershipPickerLabel, originsPath, shortId } from './dealerships-page.js';
import { readerBadge, readerStatusOf, type ReaderStatus } from './devices-page.js';
import { adminPath, badge, codeText, csrfField, esc, externalLink, facts, fmtTime, isAdmin, link, numberText, postButton, showPage, table, type Tone } from './layout.js';
import { dealershipName, latestRunStates, listRunCandidates, listSourcesWithDealership, runProgress, sourcePresenceCounts } from './inventory-queries.js';
import {
  FIELD_WORDS,
  FRESHNESS_EXPLAINED,
  FRESHNESS_WORDS,
  INVENTORY_ERROR_WORDS,
  ISSUE_WORDS,
  OUTCOME_WORDS,
  PAGE_ERROR_WORDS,
  PREVIEW_CODE_WORDS,
  PREVIEW_OUTCOME_WORDS,
  PREVIEW_RESULT_TONES,
  PREVIEW_RESULT_WORDS,
  ROBOTS_STATUS_WORDS,
  RUN_ERROR_WORDS,
  RUN_STATE_WORDS,
  RUN_TRIGGER_WORDS,
  SOURCE_CONFIG_EXAMPLES,
  SOURCE_KIND_WORDS,
  SOURCE_STATUS_WORDS,
  VIN_VERDICT_TONES,
  VIN_VERDICT_WORDS,
} from './inventory-words.js';
import { getDealershipForStaff, listActiveBoxes, listDealershipsWithBoxes, listDevices } from './queries.js';
import { loadSourcePresets, type SourcePreset } from './source-presets.js';
import { wordFor } from './words.js';

/*
 * Inventory sources of the operator dashboard: the sources of each dealership with their freshness, the add and edit
 * forms, pause / resume / run now, the run history of a source and the detail of one run. Every change goes through
 * src/cloud/services/inventory-sources.ts (or the sync scheduler for run now), which checks the tenant and audits.
 */

const invalid = (message: string) => new HttpError(400, 'INVALID_INPUT', message);

// The limits of the source config schemas (src/cloud/inventory/source-config.ts), checked here first so the message
// is plain. Everything else in a config is checked by the service with the schema the kind's adapter runs with.
const MAX_REFRESH_MINUTES = 10_080;
const MAX_PAGES = 1000;
const MAX_DELAY_MS = 60_000;
const COMMON_CONFIG_KEYS = ['listingPaths', 'maxPages', 'minDelayMs'] as const;

export type Freshness = 'fresh' | 'stale' | 'failing';

/** Failing when the last read did not finish cleanly; stale when there is no recent success; fresh otherwise. */
export function freshnessOf(source: Row, now = Date.now()): Freshness {
  if (source['last_error_code'] !== null && source['last_error_code'] !== undefined) return 'failing';
  return isSourceStale(source, now) ? 'stale' : 'fresh';
}

const FRESHNESS_TONES: Readonly<Record<Freshness, Tone>> = { fresh: 'good', stale: 'warn', failing: 'bad' };
const STATUS_TONES: Readonly<Record<string, Tone>> = { ACTIVE: 'good', PAUSED: 'warn', DISABLED: 'bad' };
const RUN_TONES: Readonly<Record<string, Tone>> = { SUCCEEDED: 'good', PARTIAL: 'warn', FAILED: 'bad', ABANDONED: 'bad', RUNNING: 'plain' };

export function freshnessBadge(source: Row): string {
  const f = freshnessOf(source);
  return badge(FRESHNESS_WORDS[f]!, FRESHNESS_TONES[f]);
}

export function sourceStatusBadge(status: unknown): string {
  return badge(wordFor(SOURCE_STATUS_WORDS, status), STATUS_TONES[String(status)] ?? 'plain');
}

export function runStateBadge(state: unknown): string {
  return badge(wordFor(RUN_STATE_WORDS, state), RUN_TONES[String(state)] ?? 'plain');
}

/** One problem of a record: plain words, the code in small print, and the field it is about. */
export function issueText(issue: unknown): string {
  if (!issue || typeof issue !== 'object') return '';
  const i = issue as { code?: unknown; field?: unknown };
  const field = typeof i.field === 'string' && i.field !== '' ? ` — ${esc(wordFor(FIELD_WORDS, i.field))}` : '';
  return `${codeText(ISSUE_WORDS, i.code)}${field}`;
}

export function issuesText(issues: unknown): string {
  return Array.isArray(issues) && issues.length > 0 ? issues.map(issueText).join('<br>') : '—';
}

/** The lines of inventory_sync_runs.error_detail: "CODE https://address: detail". */
type PageError = { code: string; url: string | null; text: string | null };

export function pageErrorsOf(detail: unknown): PageError[] {
  if (typeof detail !== 'string' || detail === '') return [];
  return detail.split('\n').flatMap((line): PageError[] => {
    const m = /^([A-Z_]+)(?: (https?:\/\/\S+))?(?:: (.*))?$/.exec(line.trim());
    if (m) return [{ code: m[1]!, url: m[2] ?? null, text: m[3] ?? null }];
    return line.trim() === '' ? [] : [{ code: '', url: null, text: line.trim() }];
  });
}

/** Refusals of choosing who reads a website, in plain words (the codes of services/inventory-sources.ts). */
const COLLECTOR_ERROR_WORDS: Readonly<Record<string, { title: string; text: string }>> = {
  COLLECTOR_DEVICE_REQUIRED: {
    title: 'Please check the form',
    text: "Reading a website through the box needs one of this dealership's active boxes. This dealership has none, or more than one: choose the box by name, or choose the cloud.",
  },
  COLLECTOR_DEVICE_NOT_ELIGIBLE: {
    title: 'Cannot do that right now',
    text: 'A website is read through an active box of its own dealership. The box you chose is not one (it belongs to another dealership, or it was turned off).',
  },
};

/** Refusals this page makes itself; their sentence is written where they are thrown, for the case at hand. */
const OWN_REFUSALS = new Set(['TEST_FIRST', 'BOX_READER_NOT_READY']);

/** Shows a known refusal of the inventory services in plain words; anything else goes to the kit's error page. */
async function plainErrors(ctx: RouteContext, s: DashboardSession, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    const words = OWN_REFUSALS.has(err.code)
      ? { title: 'Cannot do that right now', text: err.message }
      : (INVENTORY_ERROR_WORDS[err.code] ?? COLLECTOR_ERROR_WORDS[err.code]);
    if (!words) throw err;
    const back = ctx.url.pathname.replace(/\/(pause|resume|run|probe|activate|collector|rules)$/, '');
    showPage(ctx.res, s, words.title, `<p class="problem">${esc(words.text)}</p><p>${link(back, 'Back')}</p>`, err.status);
  }
}

const COUNT_COLUMNS: [string, string][] = [
  ['seen', 'Seen'],
  ['created', 'New'],
  ['updated', 'Changed'],
  ['markedMissing', 'Missing'],
  ['markedGone', 'Gone'],
  // inv-in-transit-status: records the website shows in transit (kept as vehicles, never listed), apart from held ones.
  ['inTransit', 'In transit'],
  ['candidates', 'Data issues'],
  ['errors', 'Errors'],
];

function countOf(run: Row, key: string): string {
  const counts = (run['counts'] ?? {}) as Record<string, unknown>;
  return numberText(counts[key] ?? 0);
}

// ---------------------------------------------------------------------------------------------------------------
// The add / edit form.

interface SourceForm {
  name: string;
  baseUrl: string;
  refreshIntervalMinutes: number;
  config: Record<string, unknown>;
  authorizationNote: string;
}

/** The form as a source change. Listing pages belong to the structured-data kind only; other kinds do not read them. */
function readSourceForm(form: FormData, kind: string): SourceForm {
  const name = formText(form, 'name');
  if (!name) throw invalid('Name: give the source a name, for example "Main website".');
  const baseUrl = formText(form, 'base_url');
  if (!baseUrl) throw invalid('Website address: write the address of the dealership website, starting with https://.');
  const refreshIntervalMinutes = formWholeNumber(form, 'refresh_interval_minutes', 'Read every (minutes)', MAX_REFRESH_MINUTES);
  const listingPaths = formMultiline(form, 'listing_paths')
    .split('\n')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  const maxPages = formWholeNumber(form, 'max_pages', 'Page limit', MAX_PAGES);
  const minDelayMs = formWholeNumber(form, 'min_delay_ms', 'Wait between pages (milliseconds)', MAX_DELAY_MS);
  const extraText = formMultiline(form, 'extra_config');
  let extra: unknown = {};
  if (extraText !== '') {
    try {
      extra = JSON.parse(extraText);
    } catch {
      throw invalid('Extra settings must be JSON, for example {"card": {"selector": ".vehicle-card"}}, or left empty. The examples under the box show the shape for each kind.');
    }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw invalid('Extra settings must be one JSON object in { }, or left empty.');
  }
  const config: Record<string, unknown> = { ...(extra as Record<string, unknown>), maxPages, minDelayMs };
  if (kind === 'website_structured' && listingPaths.length > 0) config['listingPaths'] = listingPaths;
  return { name, baseUrl, refreshIntervalMinutes, config, authorizationNote: formMultiline(form, 'authorization_note') };
}

const NOTE_HELP =
  'Who at the dealership allowed us to read this website, and when. We read only public pages, respect robots.txt and never get around a sign-in or a bot check.';

// ---------------------------------------------------------------------------------------------------------------
// Who reads the website: the dealership's box, or the cloud.

/** An active box of the source's dealership with the state of its inventory reader. */
interface BoxChoice {
  deviceId: string;
  name: string;
  reader: ReaderStatus;
}

const CLOUD_WORDS = 'The cloud (this server reads the website itself)';

/** The active boxes of one dealership, each with its reader's state. Boxes of other dealerships are never in it. */
async function boxChoices(cloud: Cloud, tenantId: string, dealershipId: string): Promise<BoxChoice[]> {
  const boxes = await listActiveBoxes(cloud, tenantId, dealershipId);
  const out: BoxChoice[] = [];
  for (const box of boxes) {
    const deviceId = String(box['device_id']);
    out.push({ deviceId, name: String(box['name'] ?? deviceId), reader: await readerStatusOf(cloud, tenantId, deviceId) });
  }
  return out;
}

/**
 * The "Read this website through" picker. `boxes` is null before a dealership is chosen: then no box is named at all
 * and the first choice lets the server take the dealership's only box. `selected` is 'CLOUD', 'BOX:<device id>' or ''.
 */
function collectorPicker(boxes: BoxChoice[] | null, selected: string): string {
  const option = (value: string, text: string) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(text)}</option>`;
  const auto = boxes === null ? option('', "The dealership's box when it has exactly one active box, otherwise the cloud") : '';
  const named = (boxes ?? []).map((b) => option(`BOX:${b.deviceId}`, `The dealership's box "${b.name}"`)).join('');
  const status =
    boxes === null
      ? '<p><small>Choose the dealership above and press "Show this dealership" to see its box and whether the box can read websites.</small></p>'
      : boxes.length === 0
        ? '<p><small>This dealership has no active box, so only the cloud can read its website. Pair a box first (Devices) to read it through the box.</small></p>'
        : `<ul>${boxes.map((b) => `<li data-reader="${esc(b.deviceId)}"><strong>${esc(b.name)}</strong>: ${readerBadge(b.reader)}</li>`).join('')}</ul>`;
  return `<label>Read this website through <select name="collector">${auto}${named}${option('CLOUD', CLOUD_WORDS)}</select></label>${status}
<p><small>Some dealership websites refuse a server and answer a computer at the dealership; such a website is read through the box. The choice is never switched automatically.</small></p>`;
}

/** The form's choice as the service's fields. '' asks for the dealership's only active box, or the cloud without one. */
async function collectorFromForm(cloud: Cloud, dealershipId: string, choice: string): Promise<{ collector: 'CLOUD' | 'BOX'; collector_device_id?: string }> {
  if (choice === 'CLOUD') return { collector: 'CLOUD' };
  if (choice.startsWith('BOX:') && choice.length > 4) return { collector: 'BOX', collector_device_id: choice.slice(4) };
  if (choice !== '') throw invalid('Read this website through: choose the box or the cloud.');
  // The dealership's tenant is read only to find its box; the service checks that the caller may use the dealership.
  const dealership = await cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  const only = dealership ? await defaultCollectorDevice(cloud.db, String(dealership['tenant_id']), dealershipId) : null;
  return only ? { collector: 'BOX', collector_device_id: only.device_id } : { collector: 'CLOUD' };
}

/** "The dealership's box <name>" or "The cloud", for a stored source. Plain text; the caller escapes it. */
async function collectorWords(cloud: Cloud, source: Row): Promise<string> {
  if (source['collector'] !== 'BOX') return 'The cloud';
  const deviceId = source['collector_device_id'];
  if (typeof deviceId !== 'string' || deviceId === '') return "The dealership's box (no box is assigned)";
  const device = await cloud.db.one('SELECT name FROM devices WHERE device_id = $1 AND tenant_id = $2', [deviceId, source['tenant_id']]);
  return `The dealership's box "${String(device?.['name'] ?? deviceId)}"`;
}

interface SourceFormOptions {
  action: string;
  csrf: string;
  /** Every dealership the caller may see (rows of listDealershipsWithBoxes); used only before one is chosen. */
  dealerships: Row[];
  source?: Row;
  button: string;
  /** The dealership a new source is for, once chosen: it is then fixed in the form and its boxes are offered. */
  chosen?: Row | undefined;
  boxes?: BoxChoice[] | null;
  /** A ready-made config the new form starts from. */
  preset?: SourcePreset | undefined;
}

function sourceFormHtml(opts: SourceFormOptions): string {
  const s = opts.source;
  const preset = s ? undefined : opts.preset;
  const config = (s?.['config'] ?? preset?.config ?? {}) as Record<string, unknown>;
  const extra = Object.fromEntries(Object.entries(config).filter(([k]) => !(COMMON_CONFIG_KEYS as readonly string[]).includes(k)));
  const listingPaths = Array.isArray(config['listingPaths']) ? (config['listingPaths'] as unknown[]).join('\n') : '/';
  const kinds = s ? AVAILABLE_SOURCE_KINDS.filter((k) => k === s['kind']) : AVAILABLE_SOURCE_KINDS;
  const examples = kinds
    .map((k) => {
      const { hint, example } = SOURCE_CONFIG_EXAMPLES[k];
      const shown = Object.keys(example).length > 0 ? `<pre>${esc(JSON.stringify(example, null, 2))}</pre>` : '';
      return `<p><strong>${esc(wordFor(SOURCE_KIND_WORDS, k))}</strong>: ${esc(hint)}</p>${shown}`;
    })
    .join('');
  const listing =
    !s || s['kind'] === 'website_structured'
      ? `<label>Listing pages (website with structured data only; one path per line, starting with /) <textarea name="listing_paths" rows="3">${esc(listingPaths)}</textarea></label>`
      : '';
  // A chosen dealership is fixed in the form (hidden field) and named in full, so the source cannot land on another one.
  const dealership = opts.chosen
    ? `<input type="hidden" name="dealership_id" value="${esc(opts.chosen['dealership_id'])}">
<p>Dealership: <strong data-testid="chosen-dealership">${esc(dealershipPickerLabel(opts.chosen))}</strong></p>`
    : `<label>Dealership <select name="dealership_id">${dealershipOptions(opts.dealerships)}</select></label>`;
  const onlyBox = opts.boxes && opts.boxes.length === 1 ? `BOX:${opts.boxes[0]!.deviceId}` : 'CLOUD';
  const choose = s
    ? ''
    : `${dealership}${collectorPicker(opts.boxes ?? null, opts.boxes ? onlyBox : '')}
${preset ? `<input type="hidden" name="preset" value="${esc(preset.id)}"><p class="callout" data-testid="preset-applied">Started from: <strong>${esc(preset.label)}</strong>. The kind, the page limit, the wait and the extra settings below are filled in from it${preset._requires.photoHosts.length > 0 ? `, and saving also allows photos from ${esc(preset._requires.photoHosts.join(', '))}` : ''}${preset._requires.rules.listNewWithoutMileage === true ? ', and new vehicles with no mileage on the website will be listed with 0 miles (you can turn this off under Sync rules after saving)' : ''}. Check them against this dealership's website with "Test this website" after saving.</p>` : ''}
<label>Kind <select name="kind">${AVAILABLE_SOURCE_KINDS.map((k) => `<option value="${esc(k)}"${k === preset?.kind ? ' selected' : ''}>${esc(wordFor(SOURCE_KIND_WORDS, k))}</option>`).join('')}</select></label>`;
  const note = s
    ? `<label>New authorization note (only when the permission changed, or the website moved to another address)
<textarea name="authorization_note" rows="3" maxlength="1000"></textarea></label>`
    : `<label>Authorization note (required) <textarea name="authorization_note" rows="3" maxlength="1000" required></textarea></label>`;
  return `<form method="post" action="${esc(opts.action)}">${csrfField(opts.csrf)}${choose}
<label>Name <input name="name" required maxlength="120" value="${esc(s?.['name'] ?? '')}"></label>
<label>Website address <input name="base_url" required maxlength="2000" inputmode="url" placeholder="https://www.example-motors.com/" value="${esc(s?.['base_url'] ?? '')}"></label>
<label>Read every (minutes, 60 to 10080) <input name="refresh_interval_minutes" required inputmode="numeric" value="${esc(s?.['refresh_interval_minutes'] ?? 360)}"></label>
${listing}
<label>Page limit per read (1 to 1000) <input name="max_pages" required inputmode="numeric" value="${esc(config['maxPages'] ?? 200)}"></label>
<label>Wait between pages (milliseconds, 250 to 60000) <input name="min_delay_ms" required inputmode="numeric" value="${esc(config['minDelayMs'] ?? 1000)}"></label>
<label>Extra settings (JSON; for a website read with page selectors: search, card and vdp; for a website data feed: endpoint, pagination, itemsPath and fields)
<textarea name="extra_config" rows="8">${esc(Object.keys(extra).length > 0 ? JSON.stringify(extra, null, 2) : '')}</textarea></label>
<details><summary>What goes in the extra settings</summary>${examples}</details>
<p>${esc(NOTE_HELP)}</p>${note}
<button type="submit">${esc(opts.button)}</button></form>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Pages.

/** Where the add-source form for one dealership is (the dealership travels in the link, so the form preselects it). */
export function newSourcePath(dealershipId?: string, presetId?: string): string {
  const query = new URLSearchParams();
  if (dealershipId) query.set('dealership_id', dealershipId);
  if (presetId) query.set('preset', presetId);
  const text = query.toString();
  return `/admin/inventory/sources/new${text ? `?${text}` : ''}`;
}

const DRAFT_WORDS = 'Draft: not yet reading on a schedule';

/**
 * A draft is a source saved from the add form and never switched on: paused, with no read behind it. It is activated
 * after a website test, not resumed. (A source staff paused later has a read behind it and is "Paused".)
 */
export function isDraft(source: Row, runCount = 0): boolean {
  return source['status'] === 'PAUSED' && runCount === 0 && !source['last_success_at'] && !source['last_error_code'];
}

function statusBadgeOf(source: Row, runCount = 0): string {
  return isDraft(source, runCount) ? badge(DRAFT_WORDS, 'warn') : sourceStatusBadge(source['status']);
}

function sourcesListBody(sources: Row[], dealerships: Row[], boxNames: Map<string, string>, canAdd: boolean): string {
  const add = canAdd ? `<p>${link('/admin/inventory/sources/new', 'Add a source')}</p>` : '';
  if (dealerships.length === 0) return `${add}<p>No dealerships yet.</p>`;
  const groups = dealerships.map((d) => {
    const id = String(d['dealership_id']);
    const rows = sources
      .filter((s) => s['dealership_id'] === d['dealership_id'])
      .map((s) => [
        link(adminPath('inventory', 'sources', String(s['source_id'])), s['name']),
        esc(wordFor(SOURCE_KIND_WORDS, s['kind'])),
        esc(s['collector'] === 'BOX' ? `Box: ${boxNames.get(String(s['collector_device_id'])) ?? 'none assigned'}` : 'Cloud'),
        statusBadgeOf(s),
        freshnessBadge(s),
        fmtTime(s['last_success_at']),
        s['last_error_code'] ? codeText(RUN_ERROR_WORDS, s['last_error_code']) : '—',
      ]);
    const addHere = canAdd ? `<p>${link(newSourcePath(id), 'Add a source for this dealership')}</p>` : '';
    return `<h2>${esc(d['name'])} <small>id …${esc(shortId(id))}</small></h2>${table(['Source', 'Kind', 'Read through', 'Status', 'Freshness', 'Last successful read', 'Last problem'], rows, 'No inventory source yet.')}${addHere}`;
  });
  const legend = (['fresh', 'stale', 'failing'] as const).map((f) => esc(`${FRESHNESS_WORDS[f]}: ${FRESHNESS_EXPLAINED[f]}`)).join('<br>');
  return `${add}<p><small>${legend}</small></p>${groups.join('')}`;
}

function runRows(runs: Row[]): string[][] {
  return runs.map((r) => [
    `<a href="${esc(adminPath('inventory', 'runs', String(r['run_id'])))}">${fmtTime(r['started_at'])}</a>`,
    esc(wordFor(RUN_TRIGGER_WORDS, r['trigger'])),
    runStateBadge(r['state']),
    r['complete'] ? 'Yes' : 'No',
    ...COUNT_COLUMNS.map(([key]) => countOf(r, key)),
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// The website test and activation.

/**
 * How the last website test of a source was read, kept beside the test result (which lives in this cloud process's
 * memory, src/cloud/inventory/preview): who read the site, and the source's updated_at at that moment, so a test made
 * before the settings changed is not taken for a test of the settings as they are now.
 */
interface TestPath {
  checkedAt: string;
  words: string;
  sourceUpdatedAt: string;
}
const testPaths = new WeakMap<Cloud, Map<string, TestPath>>();

const stamp = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value ?? ''));

function testPathOf(cloud: Cloud, preview: InventoryPreview | null): TestPath | null {
  if (!preview) return null;
  const path = testPaths.get(cloud)?.get(preview.sourceId);
  return path && path.checkedAt === preview.checkedAt ? path : null;
}

/**
 * Why a draft cannot be activated yet, or null when it can: its last website test in this cloud process must have read
 * at least one vehicle with the settings the source has now. Test results are kept in memory only, so after a restart
 * of the server the website is tested again.
 */
function activationProblem(cloud: Cloud, staff: DashboardSession['staff'], source: Row): string | null {
  const preview = lastPreview(cloud, staff, String(source['source_id']));
  if (!preview) {
    return 'Test the website first. This server has no test result for this source (results are kept only until the server restarts). Press "Test this website", check the cars it read, then activate.';
  }
  if (preview.summary.vehicles < 1) {
    return 'Test the website first: the last test read no car, so there is nothing to show that this website can be read with these settings. Fix what the test reports, then test again.';
  }
  const path = testPathOf(cloud, preview);
  if (path && path.sourceUpdatedAt !== stamp(source['updated_at'])) {
    return 'Test the website first: the settings of this source changed after the last test. Test it again with the settings as they are now.';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The schedule, the running read and the rules of one source.

/** Failures that are about the box, not the website: the scheduler retries them early (sync/scheduler.ts). */
const BOX_FAILURE_CODES = new Set(['BOX_UNAVAILABLE', 'BOX_TIMEOUT']);
const retryStepMs = (n: number): number => RETRY_STEPS_MS[Math.min(Math.max(n, 1), RETRY_STEPS_MS.length) - 1]!;
const timeOf = (value: unknown): number => (value instanceof Date ? value.getTime() : new Date(String(value)).getTime());

/**
 * When the next read is expected, in plain words. It follows the scheduler's own rules (the refresh interval from the
 * start of the last read; 5, 15, then 60 minutes after reads that failed on the box) and is an estimate: the scheduler
 * spreads sources by up to a few minutes and reads one website at a time.
 */
function nextRunHtml(cloud: Cloud, source: Row, latest: Row[], reader: ReaderStatus | null, draft: boolean, now: number): string {
  if (draft) return esc('Not scheduled: this is a draft. Test the website, then activate it.');
  if (source['status'] === 'PAUSED') return esc('Not scheduled while the source is paused.');
  if (source['status'] !== 'ACTIVE') return esc('Not scheduled: the source is turned off.');
  if (!inventorySyncFor(cloud)) return esc('Not scheduled: inventory reading is not running on this server.');
  const last = latest[0];
  if (last?.['state'] === 'RUNNING') return esc('A read is running now.');
  if (source['collector'] === 'BOX' && reader && reader.state !== 'ready') {
    return `${esc('Waiting for the box.')} <small>${esc(`${reader.text} Reads are tried again after 5, 15, then every 60 minutes until the box answers.`)}</small>`;
  }
  if (!last) return esc('At the next scheduler pass, usually within a minute.');
  if (last['state'] === 'ABANDONED') return esc('Soon: the last read was stopped before it finished and is tried again.');
  const scheduled = timeOf(last['started_at']) + Number(source['refresh_interval_minutes']) * 60_000 + jitterFor(String(source['source_id']), DEFAULT_SCHEDULER_JITTER_MS);
  let at = scheduled;
  let why = '';
  if (last['state'] === 'FAILED' && BOX_FAILURE_CODES.has(String(last['error_code']))) {
    let streak = 0;
    for (const run of latest) {
      if (run['state'] !== 'FAILED' || !BOX_FAILURE_CODES.has(String(run['error_code']))) break;
      streak += 1;
    }
    const retry = timeOf(last['finished_at'] ?? last['started_at']) + retryStepMs(streak);
    if (retry < scheduled) {
      at = retry;
      why = ` (an early retry: the box did not answer ${streak === 1 ? 'the last read' : `the last ${streak} reads`})`;
    }
  }
  if (at <= now) return esc(`Due now: it starts at the next scheduler pass${why}.`);
  return `${esc('About')} ${fmtTime(new Date(at))}${esc(why)}`;
}

/** The numbers of a read that is still running: the run row's own counts when it has them, else counted from what it stored so far. */
function liveCounts(run: Row, progress: Record<string, number>): [string, string][] {
  const counts = (run['counts'] ?? {}) as Record<string, unknown>;
  const stored = Object.values(progress).reduce((sum, n) => sum + n, 0) - (progress['PHOTOS_DEFERRED'] ?? 0);
  const pick = (key: string, fallback: number): string => numberText(typeof counts[key] === 'number' ? counts[key] : fallback);
  return [
    ['Cars read so far', pick('records', stored)],
    ['New', pick('created', progress['CREATED'] ?? 0)],
    ['Changed', pick('updated', progress['UPDATED'] ?? 0)],
    ['Photos left for a later read', pick('photosDeferred', progress['PHOTOS_DEFERRED'] ?? 0)],
  ];
}

/** Reloads the page every 15 seconds while a read runs. No script: the dashboard's policy allows none. */
const REFRESH_WHILE_RUNNING = '<meta http-equiv="refresh" content="15">';

function runningSection(run: Row, progress: Record<string, number>): string {
  return `${REFRESH_WHILE_RUNNING}<h2>Read in progress</h2>
<p class="callout" data-testid="run-in-progress">A read is running. This page reloads every 15 seconds. ${link(adminPath('inventory', 'runs', String(run['run_id'])), 'Open the read')}</p>
${facts([['Started', fmtTime(run['started_at'])], ['Last sign of life', fmtTime(run['heartbeat_at'])], ...liveCounts(run, progress)])}`;
}

const RULE_LABELS = {
  maxRemovalsPerRun: 'Most cars one read may remove (a number)',
  maxRemovalPercent: 'or this percent of the cars on the website, whichever is more',
  photoFetchesPerRun: 'Photo downloads per read (0 means no limit)',
  photoHostIntervalMs: 'Pause between two photo downloads from the other photo websites below, in milliseconds (250 to 10000)',
} as const;

/** True when the rules schema of this build has the rule (another change adds listNewWithoutMileage; this page works before and after). */
const hasRule = (name: string): boolean => Object.prototype.hasOwnProperty.call(SYNC_RULE_DEFAULTS, name);

/**
 * What to do about a read that held its removals back (MASS_REMOVAL_HOLD): how many cars, and which rule to raise when
 * the removals are real.
 */
function removalHoldHint(run: Row | undefined, rules: SyncRules, sourceId: string): string {
  if (!run || run['error_code'] !== 'MASS_REMOVAL_HOLD') return '';
  const held = Number(((run['counts'] ?? {}) as Record<string, unknown>)['removalsHeld']);
  const many = Number.isFinite(held) && held > 0 ? `${held.toLocaleString('en-US')} ${held === 1 ? 'car' : 'cars'}` : 'more cars than the rule allows';
  return `<div class="callout" data-testid="removal-hold"><p><strong>${esc(`The last read would have removed ${many} at once, so it removed none.`)}</strong></p>
<p>${esc(
    `If these cars really left the lot, raise "${RULE_LABELS.maxRemovalsPerRun}" (now ${rules.maxRemovalsPerRun}) to at least that number, or the percent (now ${rules.maxRemovalPercent}), under `,
  )}${link(`${adminPath('inventory', 'sources', sourceId)}#sync-rules`, 'Sync rules')}${esc(
    ', then press "Run now". If they did not, the website or its settings changed: test the website and look at what it reads. Until one of the two changes, every read is held the same way.',
  )}</p></div>`;
}

/**
 * The pause between photo downloads from the form. A form without the field (a page loaded before this rule existed)
 * leaves the rule as it is; a value outside the rule's limits is refused in plain words.
 */
function photoHostInterval(form: FormData): number | undefined {
  if (formText(form, 'photo_host_interval_ms') === '') return undefined;
  const ms = formWholeNumber(form, 'photo_host_interval_ms', 'The pause between two photo downloads', 10_000);
  if (ms < 250) throw invalid('The pause between two photo downloads must be 250 milliseconds or more.');
  return ms;
}

function rulesForm(base: string, csrf: string, rules: SyncRules): string {
  const mileage = hasRule('listNewWithoutMileage')
    ? `<label><input type="checkbox" name="list_new_without_mileage" value="yes"${(rules as unknown as Record<string, unknown>)['listNewWithoutMileage'] === true ? ' checked' : ''}> List new vehicles that have no mileage on the website (a new car's page often shows none)</label>`
    : '';
  return `<h2 id="sync-rules">Sync rules</h2>
<p>A read never removes more cars at once than the first two rules allow: when it would, it removes none and says so, because a website that suddenly shows far fewer cars is more often broken than sold out.</p>
<form method="post" action="${esc(`${base}/rules`)}">${csrfField(csrf)}
<label>${esc(RULE_LABELS.maxRemovalsPerRun)} <input name="max_removals_per_run" required inputmode="numeric" value="${esc(rules.maxRemovalsPerRun)}"></label>
<label>${esc(RULE_LABELS.maxRemovalPercent)} (0 to 100) <input name="max_removal_percent" required inputmode="numeric" value="${esc(rules.maxRemovalPercent)}"></label>
<label>${esc(RULE_LABELS.photoFetchesPerRun)} <input name="photo_fetches_per_run" required inputmode="numeric" value="${esc(rules.photoFetchesPerRun)}"></label>
<label>${esc(RULE_LABELS.photoHostIntervalMs)} <input name="photo_host_interval_ms" required inputmode="numeric" value="${esc(rules.photoHostIntervalMs)}"></label>
<p>A read stores every car first and downloads photos afterwards. Photos on the dealership's own website are always downloaded at the slower pace of its pages.</p>
<label>Other websites photos may be downloaded from (one host name per line, for example images.example.com; the dealership's own website is always allowed)
<textarea name="photo_hosts" rows="2">${esc(rules.photoHosts.join('\n'))}</textarea></label>
${mileage}<button type="submit">Save rules</button></form>`;
}

async function sourceDetailBody(cloud: Cloud, s: DashboardSession, source: Row): Promise<string> {
  const id = String(source['source_id']);
  const tenantId = String(source['tenant_id']);
  const dealershipId = String(source['dealership_id']);
  const admin = s.staff.role !== 'operator';
  const now = Date.now();
  const runs = await listSyncRuns(cloud, s.staff, { sourceId: id, limit: 100 });
  const latest = await latestRunStates(cloud, source, RETRY_STEPS_MS.length + 1);
  const last = latest[0];
  const draft = isDraft(source, runs.length);
  const viaBox = source['collector'] === 'BOX';
  const reader = viaBox ? await readerStatusOf(cloud, tenantId, source['collector_device_id'] as string | null, now) : null;
  const presence = await sourcePresenceCounts(cloud, source);
  const rules = syncRulesOf(source['sync_rules']);
  const base = adminPath('inventory', 'sources', id);
  const summary = facts([
    ['Dealership', `${esc(await dealershipName(cloud, source))} <small>id …${esc(shortId(dealershipId))}</small> ${link(adminPath('dealerships', dealershipId, 'setup'), 'Setup checklist')}`],
    ['Kind', esc(wordFor(SOURCE_KIND_WORDS, source['kind']))],
    ['Website address', externalLink(source['base_url'])],
    ['Read through', `<span data-testid="collector">${esc(await collectorWords(cloud, source))}</span>${reader ? `<br>${readerBadge(reader)}` : ''}`],
    ['Status', statusBadgeOf(source, runs.length)],
    ['Freshness', `${freshnessBadge(source)} ${esc(FRESHNESS_EXPLAINED[freshnessOf(source)])}`],
    ['Last read started', last ? `${fmtTime(last['started_at'])} ${runStateBadge(last['state'])} ${link(adminPath('inventory', 'runs', String(last['run_id'])), 'Open')}` : 'Not read yet'],
    ['Last successful read', fmtTime(source['last_success_at'])],
    ['Next read', `<span data-testid="next-read">${nextRunHtml(cloud, source, latest, reader, draft, now)}</span>`],
    ['Last problem', source['last_error_code'] ? codeText(RUN_ERROR_WORDS, source['last_error_code']) : '—'],
    [
      'Cars from this source',
      `<span data-testid="presence">${esc(`${presence.PRESENT.toLocaleString('en-US')} on the website, ${presence.MISSING.toLocaleString('en-US')} missing, ${presence.GONE.toLocaleString('en-US')} gone`)}</span> ${link('/admin/inventory', 'Inventory')}`,
    ],
    ['Read every', numberText(source['refresh_interval_minutes'], ' minutes')],
    ['Authorization note', esc(source['authorization_note'])],
    ['Added', fmtTime(source['created_at'])],
  ]);

  const actions: string[] = [];
  if (source['status'] === 'ACTIVE') actions.push(postButton(`${base}/run`, 'Run now', s.csrf));
  // A paused source (a draft included) can be tested: the test imports nothing. Only a source that is turned off cannot.
  if (source['status'] !== 'DISABLED') actions.push(postButton(`${base}/probe`, 'Test this website', s.csrf));
  if (source['status'] === 'ACTIVE') actions.push(postButton(`${base}/pause`, 'Pause', s.csrf));
  if (viaBox && reader && reader.state !== 'ready' && source['status'] !== 'DISABLED') {
    actions.push(`<p class="callout" data-testid="reader-not-ready">${esc(`${reader.text} "Run now" and "Test this website" need the box's inventory reader, so they will say so until it is back.`)}</p>`);
  }

  let activate = '';
  if (draft) {
    const problem = activationProblem(cloud, s.staff, source);
    const origin = normalizeDealershipOrigin(originOf(source['base_url']));
    const listed = origin !== null && (await listDealershipOrigins(cloud.db, tenantId, dealershipId)).some((o) => o.origin === origin);
    const offer =
      origin !== null && !listed
        ? `<label><input type="checkbox" name="add_origin" value="yes" checked> Also let this dealership's box open vehicle pages on ${esc(origin)} when it posts (${link(originsPath(dealershipId), 'the list of website addresses')})</label>`
        : '';
    activate = !admin
      ? '<p>Only a dealership admin can activate this source.</p>'
      : problem
        ? `<p class="callout" data-testid="activate-blocked">${esc(problem)}</p>`
        : `<form method="post" action="${esc(`${base}/activate`)}" data-testid="activate-form">${csrfField(s.csrf)}
<p>The last test read this website. Activating starts reading it every ${esc(source['refresh_interval_minutes'])} minutes; the first read starts within about a minute.</p>
${offer}<button type="submit">Activate</button></form>`;
    activate = `<h2>Activate</h2><p>${esc(`${DRAFT_WORDS}.`)} Nothing is imported until it is activated.</p>${activate}`;
  } else if (source['status'] !== 'ACTIVE' && admin) {
    actions.push(`<form method="post" action="${esc(`${base}/resume`)}">${csrfField(s.csrf)}
<label>New authorization note${source['status'] === 'DISABLED' ? ' (required to turn it back on)' : ' (optional)'}
<textarea name="authorization_note" rows="2" maxlength="1000"></textarea></label><button type="submit">Resume</button></form>`);
  } else if (source['status'] !== 'ACTIVE') {
    actions.push(esc('Only a dealership admin can resume this source.'));
  }

  const canChange = admin && source['status'] !== 'DISABLED';
  const boxes = canChange ? await boxChoices(cloud, tenantId, dealershipId) : [];
  const current = viaBox && typeof source['collector_device_id'] === 'string' ? `BOX:${source['collector_device_id']}` : 'CLOUD';
  const collector = canChange
    ? `<h2>Who reads this website</h2><form method="post" action="${esc(`${base}/collector`)}">${csrfField(s.csrf)}
${collectorPicker(boxes, boxes.some((b) => `BOX:${b.deviceId}` === current) || current === 'CLOUD' ? current : '')}
${viaBox && !boxes.some((b) => `BOX:${b.deviceId}` === current) ? '<p class="problem">The box this source was read through is no longer an active box of this dealership. Choose another box, or the cloud.</p>' : ''}
<button type="submit">Save</button></form>`
    : '';
  const edit = canChange ? `<h2>Change settings</h2>${sourceFormHtml({ action: base, csrf: s.csrf, dealerships: [], source, button: 'Save changes' })}` : '';
  const history = table(['Started', 'Trigger', 'State', 'Complete', ...COUNT_COLUMNS.map(([, label]) => label)], runRows(runs), 'Not read yet.');
  const running = last?.['state'] === 'RUNNING' ? runningSection(last, await runProgress(cloud, last)) : '';
  const lastFinished = latest.find((r) => r['state'] !== 'RUNNING');
  return `${running}${summary}${removalHoldHint(lastFinished, rules, id)}<div>${actions.join(' ')}</div>
<p>${link('/admin/inventory/issues', 'Data issues')} · ${link('/admin/inventory', 'Inventory')} · ${link('/admin/inventory/sources', 'All sources')}</p>
${activate}${previewSection(lastPreview(cloud, s.staff, id), testPathOf(cloud, lastPreview(cloud, s.staff, id)))}
<h2>Runs</h2>${history}${collector}${canChange ? rulesForm(base, s.csrf, rules) : ''}${edit}`;
}

/** The origin (scheme, host, port) of a stored website address, or '' when it is not an address. */
function originOf(address: unknown): string {
  try {
    return new URL(String(address)).origin;
  } catch {
    return '';
  }
}

/** Codes of a website test that are about the way to the site (the box, or this server's own reader), in plain words. */
const TEST_CODE_WORDS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(['BOX_NOT_ASSIGNED', 'BOX_UNAVAILABLE', 'BOX_TIMEOUT', 'CLOUD_FETCH_NOT_CONFIGURED'].flatMap((code) => (RUN_ERROR_WORDS[code] ? [[code, RUN_ERROR_WORDS[code]]] : []))),
  ...PREVIEW_CODE_WORDS,
};

/** The last "Test this website" of a source: a sample read that imported nothing. Every value is escaped. */
function previewSection(p: InventoryPreview | null, path: TestPath | null): string {
  if (!p) {
    return `<h2>Last website test</h2><p>${esc(`Not tested yet. "Test this website" reads up to ${PREVIEW_MAX_VEHICLE_PAGES} car pages and imports nothing.`)}</p>`;
  }
  const reason = p.code ? codeText(TEST_CODE_WORDS, p.code) : '';
  const summary = facts([
    ['Result', `${badge(wordFor(PREVIEW_RESULT_WORDS, p.result), PREVIEW_RESULT_TONES[p.result] ?? 'plain')}${reason ? ` ${reason}` : ''}`],
    ...(p.reason ? ([['Detail', esc(p.reason)]] as [string, string][]) : []),
    ['Tested', fmtTime(p.checkedAt)],
    // Who made the requests of this test. Known for a test started from this page; a test started another way (the
    // admin API) was read the way the source was set at that moment.
    ['Read through', `<span data-testid="test-read-through">${esc(path ? path.words : 'The way this source was set when it was tested (see "Read through" above)')}</span>`],
    ['Imported', esc('Nothing. This was a test: no car, listing plan or job was written.')],
    ['robots.txt', esc(wordFor(ROBOTS_STATUS_WORDS, p.probe.robots))],
    ['Car pages found', numberText(p.probe.vdpCount)],
    ['Car pages read', `${numberText(p.sample.vehiclePages)}${p.sample.cut ? ` ${esc(`(the site has more; the test reads at most ${PREVIEW_MAX_VEHICLE_PAGES})`)}` : ''}`],
    ['Pages requested', numberText(p.probe.pagesFetched + p.sample.pagesFetched)],
    [
      'Cars',
      esc(
        `${p.summary.vehicles} read: ${p.summary.wouldImport} would be imported, ${p.summary.candidates} would need a fix first, ` +
          `${p.summary.duplicates} duplicates, ${p.summary.sold} sold`,
      ),
    ],
  ]);
  const rows = p.vehicles.map((v) => [
    externalLink(v.url ?? '', 'Page'),
    esc(v.vin ?? '—'),
    badge(wordFor(VIN_VERDICT_WORDS, v.vinVerdict), VIN_VERDICT_TONES[v.vinVerdict] ?? 'plain'),
    esc(v.stockNumber ?? '—'),
    esc(v.year ?? '—'),
    esc(v.make ?? '—'),
    esc(v.model ?? '—'),
    esc(v.trim ?? '—'),
    typeof v.priceCents === 'number' && Number.isFinite(v.priceCents) ? esc(usd(v.priceCents)) : '—',
    numberText(v.mileage, ' mi'),
    numberText(v.photoCount),
    v.photoUrls.length === 0 ? '—' : v.photoUrls.map((u, i) => externalLink(u, `Photo ${i + 1}`)).join(' '),
    esc(wordFor(PREVIEW_OUTCOME_WORDS, v.outcome)),
    issuesText(v.issues),
  ]);
  const cars = table(
    ['Page', 'VIN', 'VIN check', 'Stock number', 'Year', 'Make', 'Model', 'Trim', 'Price', 'Mileage', 'Photos', 'First photos', 'Result', 'Problems'],
    rows,
    'No car was read.',
  );
  const errors = table(
    ['Problem', 'Address', 'Detail'],
    p.errors.map((e) => [codeText(PAGE_ERROR_WORDS, e.code), externalLink(e.url ?? ''), esc(e.detail ?? '')]),
    'No page errors.',
  );
  return `<h2>Last website test</h2>
<p><small>${esc('TESTMARKET. A test imports nothing. Kept on this server until it restarts. A bot check, a sign-in or a robots.txt refusal is reported here and never worked around.')}</small></p>
${summary}<h3>Cars in the sample</h3>${cars}<h3>Pages that could not be read</h3>${errors}`;
}

async function runDetailBody(cloud: Cloud, s: DashboardSession, run: Row): Promise<string> {
  const source = await getInventorySource(cloud, s.staff, String(run['source_id']));
  const [observations, candidates] = await Promise.all([listObservations(cloud, s.staff, String(run['run_id']), { limit: 500 }), listRunCandidates(cloud, run)]);
  const running = run['state'] === 'RUNNING';
  const live = running
    ? `${REFRESH_WHILE_RUNNING}<p class="callout" data-testid="run-in-progress">This read is running. The page reloads every 15 seconds.</p>${facts([['Last sign of life', fmtTime(run['heartbeat_at'])], ...liveCounts(run, await runProgress(cloud, run))])}`
    : '';
  const hold = removalHoldHint(run, syncRulesOf(source['sync_rules']), String(source['source_id']));
  const summary = facts([
    ['Source', link(adminPath('inventory', 'sources', String(source['source_id'])), source['name'])],
    ['Dealership', esc(await dealershipName(cloud, run))],
    ['Trigger', esc(wordFor(RUN_TRIGGER_WORDS, run['trigger']))],
    ['State', runStateBadge(run['state'])],
    ['Every page read', run['complete'] ? 'Yes' : 'No'],
    ['Started', fmtTime(run['started_at'])],
    ['Finished', fmtTime(run['finished_at'])],
    ['Problem', run['error_code'] ? codeText(RUN_ERROR_WORDS, run['error_code']) : '—'],
    ['Read through', esc(await collectorWords(cloud, source))],
  ]);
  const counts = table(
    COUNT_COLUMNS.map(([, label]) => label),
    [COUNT_COLUMNS.map(([key]) => countOf(run, key))],
    '',
  );
  const errors = table(
    ['Problem', 'Address', 'Detail'],
    pageErrorsOf(run['error_detail']).map((e) => [e.code ? codeText(PAGE_ERROR_WORDS, e.code) : '—', externalLink(e.url ?? ''), esc(e.text ?? '')]),
    'No page errors.',
  );
  const candidateRows = candidates.map((c) => [esc(c['vin'] ?? c['source_key']), esc(c['stock_number'] ?? '—'), issuesText(c['issues'])]);
  const observationRows = observations.map((o) => {
    const evidence = (o['raw_evidence'] ?? {}) as { urls?: unknown };
    const url = Array.isArray(evidence.urls) ? evidence.urls[0] : undefined;
    return [esc(o['vin'] ?? o['source_key']), esc(o['stock_number'] ?? '—'), esc(wordFor(OUTCOME_WORDS, o['outcome'])), issuesText(o['issues']), externalLink(url ?? '', 'Page')];
  });
  return `${live}${summary}${hold}<h2>Counts</h2>${counts}<h2>Pages that could not be read</h2>${errors}
<h2>Data issues last seen in this run</h2>${table(['VIN or key', 'Stock number', 'Problems'], candidateRows, 'None.')}
<h2>Cars read</h2>${table(['VIN or key', 'Stock number', 'Result', 'Problems', 'Evidence'], observationRows, 'No car was read.')}`;
}

/** The top of the add page: choose the dealership and, when wanted, a known website type; the page then shows the form for that choice. */
function startForm(dealerships: Row[], presets: SourcePreset[], chosenId: string, presetId: string): string {
  const types =
    presets.length > 0
      ? `<label>Start from a known website type <select name="preset"><option value="">No: I fill in the settings myself</option>${presets
          .map((p) => `<option value="${esc(p.id)}"${p.id === presetId ? ' selected' : ''}>${esc(p.label)}</option>`)
          .join('')}</select></label>`
      : '';
  return `<form method="get" action="/admin/inventory/sources/new" data-testid="start-form">
<label>Dealership <select name="dealership_id">${dealershipOptions(dealerships, chosenId)}</select></label>${types}
<button type="submit">Show this dealership</button></form>
<p><small>Each dealership is shown with the end of its id and the name of its box, so two dealerships with similar names are not mixed up.</small></p>`;
}

export function registerSourcePages(kit: DashboardKit, cloud: Cloud): void {
  // The ready-made configs are read once, here, when the server registers its pages (source-presets.ts).
  const presets = loadSourcePresets();

  kit.page('/admin/inventory/sources', async (ctx, s) => {
    const [sources, dealerships, devices] = await Promise.all([listSourcesWithDealership(cloud, s.staff), listDealershipsWithBoxes(cloud, s.staff), listDevices(cloud, s.staff)]);
    const boxNames = new Map(devices.map((d) => [String(d['device_id']), String(d['name'])]));
    showPage(ctx.res, s, 'Inventory sources', sourcesListBody(sources, dealerships, boxNames, s.staff.role !== 'operator'));
  });

  // Registered before /:sourceId, which would otherwise take "new" for an id.
  kit.page('/admin/inventory/sources/new', async (ctx, s) => {
    if (s.staff.role === 'operator') {
      showPage(ctx.res, s, 'Add an inventory source', `<p class="problem">${esc(INVENTORY_ERROR_WORDS['ADMIN_ONLY']!.text)}</p>`);
      return;
    }
    // The dealership comes in the link (the setup page's and the sources list's links carry it) or from the form at
    // the top; with a single dealership there is nothing to choose. Another tenant's dealership answers "not found".
    const wanted = ctx.url.searchParams.get('dealership_id') ?? '';
    if (wanted !== '') await getDealershipForStaff(cloud, s.staff, wanted);
    const dealerships = await listDealershipsWithBoxes(cloud, s.staff);
    if (dealerships.length === 0) {
      showPage(ctx.res, s, 'Add an inventory source', '<p>No dealerships yet.</p>');
      return;
    }
    const chosen = dealerships.find((d) => d['dealership_id'] === wanted) ?? (dealerships.length === 1 ? dealerships[0] : undefined);
    const preset = presets.find((p) => p.id === (ctx.url.searchParams.get('preset') ?? ''));
    const boxes = chosen ? await boxChoices(cloud, String(chosen['tenant_id']), String(chosen['dealership_id'])) : null;
    const body = `${dealerships.length > 1 || presets.length > 0 ? startForm(dealerships, presets, chosen ? String(chosen['dealership_id']) : '', preset?.id ?? '') : ''}
<h2>${chosen ? `New source for ${esc(String(chosen['name']))}` : 'New source'}</h2>
<p>The source is saved as a draft: it reads nothing on a schedule until you have tested the website and activated it.</p>
${sourceFormHtml({ action: '/admin/inventory/sources', csrf: s.csrf, dealerships, button: 'Save as a draft', chosen, boxes, preset })}`;
    showPage(ctx.res, s, 'Add an inventory source', body);
  });

  kit.action('/admin/inventory/sources', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const kind = formText(form, 'kind');
      const input = readSourceForm(form, kind);
      if (!input.authorizationNote) throw invalid(`Authorization note: ${NOTE_HELP}`);
      const dealershipId = formText(form, 'dealership_id');
      const collector = await collectorFromForm(cloud, dealershipId, formText(form, 'collector'));
      const presetId = formText(form, 'preset');
      const preset = presets.find((p) => p.id === presetId);
      if (presetId !== '' && !preset) throw invalid('The website type this form started from is no longer offered. Open the add page again.');
      // One transaction: the source is created, paused at once (a draft reads nothing until it is tested and
      // activated; the service creates sources active and has no "create paused" yet, so both audit entries are
      // written) and given what its preset needs. Nothing can start a read of it in between.
      const source = await cloud.db.tx(async (tx) => {
        const inTx: Cloud = { ...cloud, db: tx };
        const created = await createInventorySource(inTx, s.staff, { dealershipId, kind: kind as (typeof AVAILABLE_SOURCE_KINDS)[number], ...input, ...collector });
        const sourceId = String(created['source_id']);
        await pauseInventorySource(inTx, s.staff, sourceId);
        if (preset) {
          const presetRules = { ...(preset._requires.photoHosts.length > 0 ? { photoHosts: preset._requires.photoHosts } : {}), ...preset._requires.rules };
          if (Object.keys(presetRules).length > 0) await setSourceSyncRules(inTx, s.staff, sourceId, presetRules);
        }
        return created;
      });
      redirect(ctx.res, adminPath('inventory', 'sources', String(source['source_id'])));
    }),
  );

  kit.page('/admin/inventory/sources/:sourceId', async (ctx, s) => {
    const source = await getInventorySource(cloud, s.staff, ctx.params['sourceId']!);
    showPage(ctx.res, s, `Source: ${String(source['name'])}`, await sourceDetailBody(cloud, s, source));
  });

  kit.action('/admin/inventory/sources/:sourceId', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      // The tenant check comes first (another tenant's source is "not found"); the kind decides which fields apply.
      const source = await getInventorySource(cloud, s.staff, id);
      const { authorizationNote, ...input } = readSourceForm(form, String(source['kind']));
      await updateInventorySource(cloud, s.staff, id, { ...input, ...(authorizationNote ? { authorizationNote } : {}) });
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  kit.action('/admin/inventory/sources/:sourceId/pause', (ctx, s) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      await pauseInventorySource(cloud, s.staff, id);
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  kit.action('/admin/inventory/sources/:sourceId/resume', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      const note = formMultiline(form, 'authorization_note');
      await resumeInventorySource(cloud, s.staff, id, note ? { authorizationNote: note } : {});
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  // Activating a draft: allowed once its last website test read at least one car (activationProblem). With the box
  // ticked, the website's own address joins the addresses the dealership's box may open when it posts.
  kit.action('/admin/inventory/sources/:sourceId/activate', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      const source = await getInventorySource(cloud, s.staff, id);
      if (!isAdmin(s.staff)) throw new HttpError(403, 'ADMIN_ONLY');
      if (source['status'] === 'DISABLED') throw new HttpError(409, 'SOURCE_DISABLED');
      if (source['status'] === 'PAUSED') {
        const problem = activationProblem(cloud, s.staff, source);
        if (problem) throw new HttpError(409, 'TEST_FIRST', problem);
        await resumeInventorySource(cloud, s.staff, id);
        const origin = normalizeDealershipOrigin(originOf(source['base_url']));
        if (formText(form, 'add_origin') === 'yes' && origin !== null) {
          await addDealershipOrigin(
            cloud.db,
            { tenantId: String(source['tenant_id']), userId: s.staff.userId },
            String(source['dealership_id']),
            origin,
            `The website of inventory source "${String(source['name'])}"`,
          );
        }
      }
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  // Who reads the website: one of the dealership's boxes, or the cloud (assignSourceToBox checks the box and audits).
  kit.action('/admin/inventory/sources/:sourceId/collector', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      await getInventorySource(cloud, s.staff, id);
      const choice = formText(form, 'collector');
      if (choice !== 'CLOUD' && !(choice.startsWith('BOX:') && choice.length > 4)) throw invalid('Read this website through: choose the box or the cloud.');
      await assignSourceToBox(cloud.db, s.staff, id, choice === 'CLOUD' ? null : choice.slice(4));
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  kit.action('/admin/inventory/sources/:sourceId/rules', (ctx, s, form) =>
    plainErrors(ctx, s, async () => {
      const id = ctx.params['sourceId']!;
      await getInventorySource(cloud, s.staff, id);
      const photoHosts = formMultiline(form, 'photo_hosts')
        .split(/[\n,]/)
        .map((h) => h.trim())
        .filter((h) => h !== '');
      await setSourceSyncRules(cloud, s.staff, id, {
        maxRemovalsPerRun: formWholeNumber(form, 'max_removals_per_run', RULE_LABELS.maxRemovalsPerRun, 100_000),
        maxRemovalPercent: formWholeNumber(form, 'max_removal_percent', 'The percent of cars one read may remove', 100),
        photoFetchesPerRun: formWholeNumber(form, 'photo_fetches_per_run', RULE_LABELS.photoFetchesPerRun, 1_000_000),
        photoHostIntervalMs: photoHostInterval(form),
        photoHosts,
        // Sent only when this build's rules have it; an unticked box means no.
        ...(hasRule('listNewWithoutMileage') ? { listNewWithoutMileage: formText(form, 'list_new_without_mileage') === 'yes' } : {}),
      });
      redirect(ctx.res, `${adminPath('inventory', 'sources', id)}#sync-rules`);
    }),
  );

  kit.action('/admin/inventory/sources/:sourceId/run', (ctx, s) =>
    plainErrors(ctx, s, async () => {
      // The tenant check comes first: another tenant's source is "not found", whatever state the scheduler is in.
      const source = await getInventorySource(cloud, s.staff, ctx.params['sourceId']!);
      // Kept here although the engine refuses it too: asking the scheduler first would record a run request for a
      // source that cannot run.
      if (source['status'] !== 'ACTIVE') throw new HttpError(409, 'SOURCE_NOT_ACTIVE');
      const scheduler = inventorySyncFor(cloud);
      if (!scheduler) throw new HttpError(503, 'SYNC_NOT_RUNNING');
      // A source read through a box whose reader is away would start a read that fails a minute and a half later
      // with "box not answering". Say it now instead.
      if (source['collector'] === 'BOX') {
        const reader = await readerStatusOf(cloud, String(source['tenant_id']), source['collector_device_id'] as string | null);
        if (reader.state !== 'ready') {
          throw new HttpError(409, 'BOX_READER_NOT_READY', `This website is read through the dealership's box, and the box cannot read it right now. ${reader.text} No read was started and inventory is unchanged. Check the box on the Devices page, or choose who reads this website on the source page.`);
        }
      }
      const { runId } = await scheduler.runNow(s.staff, String(source['source_id']));
      redirect(ctx.res, adminPath('inventory', 'runs', runId));
    }),
  );

  kit.action('/admin/inventory/sources/:sourceId/probe', (ctx, s) =>
    plainErrors(ctx, s, async () => {
      // The tenant check comes first: another tenant's source is "not found", whatever state the scheduler is in.
      const id = ctx.params['sourceId']!;
      const source = await getInventorySource(cloud, s.staff, id);
      const scheduler = inventorySyncFor(cloud);
      if (!scheduler) throw new HttpError(503, 'SYNC_NOT_RUNNING');
      // The test reads a bounded sample and stores only the result in memory; nothing is imported. A paused source (a
      // draft) can be tested; the service refuses only a source that is turned off.
      const preview = await previewSource(cloud, s.staff, id, previewOptionsOf(scheduler));
      // Remembered beside the result: who read the site, and which settings the test was made with.
      let paths = testPaths.get(cloud);
      if (!paths) testPaths.set(cloud, (paths = new Map()));
      paths.set(id, { checkedAt: preview.checkedAt, words: await collectorWords(cloud, source), sourceUpdatedAt: stamp(source['updated_at']) });
      redirect(ctx.res, adminPath('inventory', 'sources', id));
    }),
  );

  kit.page('/admin/inventory/runs/:runId', async (ctx, s) => {
    const run = await getSyncRun(cloud, s.staff, ctx.params['runId']!);
    showPage(ctx.res, s, 'Inventory read', await runDetailBody(cloud, s, run));
  });
}
