import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { SOURCE_CONFIG_EXAMPLES } from '../src/cloud/dashboard/inventory-words.js';
import { createHtmlSource } from '../src/cloud/inventory/extract/adapters/html/index.js';
import { createJsonSource } from '../src/cloud/inventory/extract/adapters/json/index.js';
import { createStructuredSource, runInventorySource } from '../src/cloud/inventory/extract/index.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { AVAILABLE_SOURCE_KINDS, type AvailableSourceKind, type InventorySource } from '../src/cloud/inventory/model.js';
import { checkSourceConfig, SOURCE_CONFIG_SCHEMAS } from '../src/cloud/inventory/source-config.js';
import { createInventorySource, updateInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { LAKESIDE_HTML_CONFIG, RIDGELINE_STRUCTURED_CONFIG, SUMMIT_JSON_CONFIG } from './helpers/dealer-site-configs.js';
import { serveDealerSite } from './helpers/dealer-site.js';
import { dnsStub } from './helpers/dns-stub.js';

/*
 * One config definition per website source kind: the source service (admin API and dashboard) accepts exactly the
 * configs the adapter for that kind accepts, and refuses exactly the ones it refuses. Checked both ways over the
 * fixture configs (ridgeline-motors, lakeside-auto, summit-cars), the dashboard examples and a set of invalid configs;
 * then each fixture source is created through the service and its stored config reads the fixture site.
 */

let t: TestCloud;
let admin: StaffPrincipal;
let counter = 0;

const NOTE = 'General manager approved reading our own public inventory pages, 2026-11-13';
const ADAPTERS: Record<AvailableSourceKind, () => InventorySource<unknown>> = {
  website_structured: () => createStructuredSource() as InventorySource<unknown>,
  website_html: () => createHtmlSource() as InventorySource<unknown>,
  website_json: () => createJsonSource() as InventorySource<unknown>,
};

const FIXTURES: Record<AvailableSourceKind, { folder: string; host: string; config: Record<string, unknown> }> = {
  website_structured: { folder: 'ridgeline-motors', host: 'www.ridgeline-motors.test', config: RIDGELINE_STRUCTURED_CONFIG },
  website_html: { folder: 'lakeside-auto', host: 'www.lakeside-auto.test', config: LAKESIDE_HTML_CONFIG },
  website_json: { folder: 'summit-cars', host: 'www.summit-cars.test', config: SUMMIT_JSON_CONFIG },
};

const H = LAKESIDE_HTML_CONFIG;
const J = SUMMIT_JSON_CONFIG;
/** Configs every check must refuse: [kind, name, what the API's message must say (the field path), config]. */
const INVALID: [AvailableSourceKind, string, string, unknown][] = [
  ['website_structured', 'an unknown key', "config: Unrecognized key(s) in object: 'selectors'", { minDelayMs: 250, selectors: { item: '.car' } }],
  ['website_structured', 'a listing path on another origin', 'config.listingPaths.0:', { listingPaths: ['//evil.test/inventory'] }],
  ['website_structured', 'a delay below the polite minimum', 'config.minDelayMs:', { minDelayMs: 10 }],
  ['website_html', 'an unknown key', "config: Unrecognized key(s) in object: 'guess'", { ...H, guess: true }],
  ['website_html', 'the old listingPaths/selectors shape', 'config.search:', { listingPaths: ['/inventory'], selectors: { item: '.car', fields: { vin: '.vin' } } }],
  ['website_html', 'a search URL on another host', 'config.search.url:', { ...H, search: { ...H.search, url: 'https://elsewhere.test/inventory/?page={page}' } }],
  ['website_html', 'a protocol-relative search URL', 'config.search.url:', { ...H, search: { ...H.search, url: '//elsewhere.test/inventory/?page={page}' } }],
  ['website_html', 'a backslash search URL', 'config.search.url:', { ...H, search: { ...H.search, url: '/\\elsewhere.test/inventory/' } }],
  ['website_html', 'no card selector', 'config.card.selector:', { ...H, card: { vdpLink: 'a.vdp-link', fields: {} } }],
  ['website_html', 'no search URL', 'config.search.url:', { ...H, search: { pagination: { type: 'none' } } }],
  ['website_html', 'page pagination without {page}', 'config.search.url:', { ...H, search: { ...H.search, url: '/inventory/' } }],
  ['website_html', 'an unknown pagination type', 'config.search.pagination.type:', { ...H, search: { ...H.search, pagination: { type: 'infinite' } } }],
  ['website_json', 'an unknown key', "config: Unrecognized key(s) in object: 'guess'", { ...J, guess: true }],
  ['website_json', 'the old endpointPath/fieldPaths shape', 'config.endpoint:', { endpointPath: '/api/inventory', itemsPath: 'data.vehicles', fieldPaths: { vin: 'vin' } }],
  ['website_json', 'an endpoint on another host', 'config.endpoint.url:', { ...J, endpoint: { url: 'https://api.elsewhere.test/inventory?offset={offset}&limit={limit}' } }],
  ['website_json', 'a protocol-relative endpoint', 'config.endpoint.url:', { ...J, endpoint: { url: '//api.elsewhere.test/inventory?offset={offset}&limit={limit}' } }],
  ['website_json', 'no endpoint URL', 'config.endpoint.url:', { ...J, endpoint: {} }],
  ['website_json', 'a malformed field path', 'config.fields.vin:', { ...J, fields: { vin: 'specs..vin' } }],
  ['website_json', 'offset pagination without a limit', 'config.pagination.limit:', { ...J, pagination: { type: 'offset' } }],
  ['website_json', 'page pagination without {page}', 'config.endpoint.url:', { ...J, pagination: { type: 'page' } }],
];

async function status(run: () => Promise<unknown>): Promise<{ status: string; message: string }> {
  try {
    await run();
    return { status: 'ok', message: '' };
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    return { status: `${e.status} ${e.code}`, message: String(e.message) };
  }
}

const create = (kind: AvailableSourceKind, config: unknown, baseUrl = `https://www.contract-${++counter}.example/`) =>
  createInventorySource(t.cloud, admin, { dealershipId: t.dealershipId, kind, name: `Contract ${counter}`, baseUrl, authorizationNote: NOTE, config });

beforeAll(async () => {
  t = await openTestCloud();
  admin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin@contract.test', role: 'tenant_admin', password: 'long-password-1' }));
});

afterAll(async () => {
  await t.close();
});

describe('one config schema per website source kind', () => {
  it('maps every available kind to the schema its adapter validates with', () => {
    expect(Object.keys(SOURCE_CONFIG_SCHEMAS).sort()).toEqual([...AVAILABLE_SOURCE_KINDS].sort());
  });

  it.each(AVAILABLE_SOURCE_KINDS)('%s: the fixture config and the dashboard example pass the service and the adapter', async (kind) => {
    for (const config of [FIXTURES[kind].config, SOURCE_CONFIG_EXAMPLES[kind].example]) {
      expect(ADAPTERS[kind]().validateConfig(config)).toMatchObject({ ok: true });
      expect(checkSourceConfig(kind, config)).toMatchObject({ ok: true });
      const created = await create(kind, config);
      // The stored config (defaults filled in) is one the adapter accepts unchanged.
      const check = ADAPTERS[kind]().validateConfig(created['config']);
      expect(check).toEqual({ ok: true, config: created['config'] });
    }
  });

  it.each(INVALID)('%s: %s is refused by the adapter and by the service, saying "%s"', async (kind, _name, says, config) => {
    const adapter = ADAPTERS[kind]().validateConfig(config);
    expect(adapter.ok).toBe(false);
    const service = await status(() => create(kind, config));
    expect(service.status).toBe('400 INVALID_INPUT');
    // The API names the failing field under config, in plain words.
    expect(service.message).toContain(says);
    expect(service.message).not.toMatch(/[{}]\s*"|ZodError|\bat \w+ \(/);
  });

  it('refuses an off-origin endpoint or search URL when a source is edited, too', async () => {
    const json = await create('website_json', SUMMIT_JSON_CONFIG);
    const html = await create('website_html', LAKESIDE_HTML_CONFIG);
    const offJson = await status(() =>
      updateInventorySource(t.cloud, admin, json['source_id'], { config: { ...J, endpoint: { url: 'https://evil.test/api/inventory?offset={offset}&limit={limit}' } } }),
    );
    expect(offJson).toMatchObject({ status: '400 INVALID_INPUT', message: expect.stringContaining('config.endpoint.url') });
    const offHtml = await status(() => updateInventorySource(t.cloud, admin, html['source_id'], { config: { ...H, search: { ...H.search, url: '//evil.test/?page={page}' } } }));
    expect(offHtml).toMatchObject({ status: '400 INVALID_INPUT', message: expect.stringContaining('config.search.url') });
    // Nothing changed.
    expect((await t.cloud.db.one('SELECT config FROM inventory_sources WHERE source_id = $1', [json['source_id']]))!['config']).toEqual(json['config']);
    expect((await t.cloud.db.one('SELECT config FROM inventory_sources WHERE source_id = $1', [html['source_id']]))!['config']).toEqual(html['config']);
  });

  it.each(AVAILABLE_SOURCE_KINDS)('%s: the config stored through the service reads every vehicle of its fixture site', async (kind) => {
    const fixture = FIXTURES[kind];
    const folder = path.resolve('test/fixtures/dealer-sites', fixture.folder);
    const site = await serveDealerSite(folder, { host: fixture.host });
    try {
      const created = await createInventorySource(
        t.cloud,
        admin,
        { dealershipId: t.dealershipId, kind, name: `${fixture.folder} site`, baseUrl: `${site.origin}/`, authorizationNote: NOTE, config: fixture.config },
        { allowTestHosts: true },
      );
      let now = Date.parse('2026-11-13T09:00:00.000Z');
      const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
      const fetcher = createSafeFetcher({
        contactUrl: 'https://dreidas.example/inventory-bot',
        resolver: dnsStub({ [fixture.host]: ['127.0.0.1'] }).resolve,
        clock,
        allowLoopbackForTests: LOOPBACK_FOR_TESTS,
        totalTimeoutMs: 500,
      });
      const result = await runInventorySource(ADAPTERS[kind](), {
        fetcher,
        clock,
        source: { sourceId: created['source_id'], tenantId: t.tenantId, dealershipId: t.dealershipId, kind, baseUrl: created['base_url'] },
        config: created['config'],
        runId: `run-${kind}`,
      });
      const expected = JSON.parse(readFileSync(path.join(folder, 'expected.json'), 'utf8')) as { complete: boolean; vehicles: { sourceKey: string }[] };
      expect(result.unsupportedReason).toBeUndefined();
      expect(result.complete).toBe(expected.complete);
      expect(result.vehicles.map((v) => v.sourceKey).sort()).toEqual(expected.vehicles.map((v) => v.sourceKey).sort());
    } finally {
      await site.close();
    }
  });
});
