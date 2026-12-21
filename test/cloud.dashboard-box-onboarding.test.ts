import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { dealershipPickerLabel } from '../src/cloud/dashboard/dealerships-page.js';
import { READER_READY_SECONDS, readerStatusOf } from '../src/cloud/dashboard/devices-page.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { listDealershipsWithBoxes } from '../src/cloud/dashboard/queries.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { loadSourcePresets } from '../src/cloud/dashboard/source-presets.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { checkSourceConfig } from '../src/cloud/inventory/source-config.js';
import { inventorySyncFor, SYNC_RULE_DEFAULTS, syncRulesOf } from '../src/cloud/inventory/sync/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { listDealershipOrigins } from '../src/cloud/services/dealership-origins.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import { configurationCheck } from '../src/cloud/services/health.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealershipChecked } from '../src/cloud/services/onboarding.js';
import { createDealership, createDealershipByStaff, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { generateEd25519, signB64, type KeyPairPem } from '../src/shared/crypto.js';
import { HttpError } from '../src/shared/http.js';
import {
  agentChallengeText,
  AgentChallengeResponseSchema,
  AgentPollResponseSchema,
  AgentTokenResponseSchema,
  INVENTORY_AGENT_CAPABILITY,
  INVENTORY_ROUTES,
  type FetchRequest,
  type FetchResultBody,
} from '../src/shared/inventory-protocol.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { deviceToken } from './helpers/enrollment.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * Setting up a dealership's website inventory from the dashboard alone, read through the dealership's box (inventory
 * sprint, 2026-12-01): the add form with the dealership carried in the link, the box as the reader, a known website
 * type, the website test on a draft, activation, the read and its health, the box's website addresses, and the
 * configuration check. An in-process cloud; the "box" is a stand-in agent that speaks the real HTTP contract and reads
 * a synthetic fixture site on 127.0.0.1 (as in test/cloud.device-inventory-api.test.ts). The cloud's own fetcher
 * resolves nothing, so every page came through the stand-in box. Nothing talks to a real box, a real dealership
 * website or Facebook.
 */

const RIDGELINE = path.resolve('test/fixtures/dealer-sites/ridgeline-motors');
const HOST = 'www.ridgeline-motors.test';
const NOTE = 'General manager approved reading our own public inventory pages (synthetic test dealership)';
const PASSWORD = 'fixture-staff-password-1';
const START = Date.parse('2026-12-01T09:00:00.000Z');

class FakeClock {
  t = START;
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };
}

let t: TestCloud;
let server: CloudServer;
let clock: FakeClock;
let tenantB: string;
let adminPrincipal: StaffPrincipal;
let admin: Session;
let operator: Session;
let adminB: Session;
let counter = 0;

interface Session {
  client: CookieClient;
  csrf: string;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()!()).catch(() => {});
});

const db = () => t.cloud.db;
const versioned = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function http(method: string, urlPath: string, token: string | null, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(server.url + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: Json = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

/** TEST FIXTURE: a staff member with a labelled fixture password, signed in to the dashboard. */
async function staffSession(tenantId: string, role: 'tenant_admin' | 'operator'): Promise<Session & { principal: StaffPrincipal; email: string }> {
  const email = `box-onb-${++counter}@dashboard.test`;
  const user = await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email, password: PASSWORD, csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]!, next: '' });
  expect(res.status).toBe(303);
  return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!), principal: principalForUser(user), email };
}

async function page(who: Session, urlPath: string) {
  const res = await who.client.request(urlPath);
  return { status: res.status, body: await res.text() };
}

async function post(who: Session, urlPath: string, fields: Record<string, string> = {}) {
  const res = await who.client.postForm(urlPath, { ...fields, csrf: who.csrf });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
}

const newDealership = async (name = `Dealer ${++counter}`, tenantId = t.tenantId): Promise<string> => (await createDealership(t.cloud, tenantId, name))['dealership_id'] as string;
const sourceRow = async (sourceId: string): Promise<Row> => (await db().one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]))!;
const deviceName = async (deviceId: string): Promise<string> => (await db().one('SELECT name FROM devices WHERE device_id = $1', [deviceId]))!['name'] as string;
const sourceIdFrom = (location: string | null): string => decodeURIComponent(/^\/admin\/inventory\/sources\/([^/?#]+)$/.exec(location ?? '')![1]!);

async function serve(): Promise<DealerSite> {
  const site = await serveDealerSite(RIDGELINE, { host: HOST });
  cleanups.push(() => site.close());
  return site;
}

/** The stand-in for the box's inventory agent: registers its key as the worker does, signs in, polls and answers. */
class FakeBox {
  readonly agentKeys = generateEd25519();
  token = '';
  private stopped = false;
  private loop: Promise<void> | null = null;

  constructor(
    readonly device: DevicePrincipal,
    readonly deviceKeys: KeyPairPem,
    private readonly answer: (request: FetchRequest) => Promise<FetchResultBody> | FetchResultBody,
  ) {}

  async signIn(): Promise<void> {
    const workerToken = await deviceToken(t.cloud, this.device.deviceId, this.deviceKeys.privateKeyPem);
    expect((await http('POST', INVENTORY_ROUTES.agentKey, workerToken, { public_key_pem: this.agentKeys.publicKeyPem }, versioned)).status).toBe(200);
    const challenge = await http('POST', INVENTORY_ROUTES.challenge, null, { device_id: this.device.deviceId });
    const { nonce } = AgentChallengeResponseSchema.parse(challenge.body);
    const signature = signB64(this.agentKeys.privateKeyPem, agentChallengeText(this.device.deviceId, nonce));
    const issued = await http('POST', INVENTORY_ROUTES.token, null, { device_id: this.device.deviceId, nonce, signature });
    this.token = AgentTokenResponseSchema.parse(issued.body).token;
  }

  poll() {
    return http('POST', INVENTORY_ROUTES.poll, this.token, { instance_id: 'fake-agent-0001', version: '0.1.0-test', capabilities: [INVENTORY_AGENT_CAPABILITY] });
  }

  start(): void {
    this.loop = (async () => {
      while (!this.stopped) {
        const res = await this.poll();
        if (res.status === 204) continue;
        if (res.status !== 200) throw new Error(`poll answered ${res.status}`);
        const { request } = AgentPollResponseSchema.parse(res.body);
        const answered = await http('POST', INVENTORY_ROUTES.result.replace(':id', encodeURIComponent(request.id)), this.token, await this.answer(request));
        if (answered.status !== 200) throw new Error(`result answered ${answered.status}`);
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }
}

/** The stand-in agent's "browser": reads the fixture site on loopback, whatever host name and scheme the address carries. */
function browse(site: DealerSite): (request: FetchRequest) => Promise<FetchResultBody> {
  return async (request) => {
    const url = new URL(request.url);
    if (!request.allowed_hosts.includes(url.hostname)) return { ok: false, code: 'HOST_NOT_ALLOWED', detail: url.hostname };
    const res = await fetch(`http://127.0.0.1:${site.port}${url.pathname}${url.search}`, { redirect: 'manual' });
    const body = Buffer.from(await res.arrayBuffer());
    const headers: Record<string, string> = {};
    const type = res.headers.get('content-type');
    if (type !== null) headers['content-type'] = type;
    return { ok: true, status: res.status, final_url: request.url, headers, body_base64: body.toString('base64'), elapsed_ms: 3 };
  };
}

/** A paired box of the dealership whose stand-in agent is signed in and polling (so its reader is "ready"). */
async function startBox(dealershipId: string, site: DealerSite): Promise<FakeBox> {
  const { device, keys } = await pairTestDevice(t, dealershipId);
  const box = new FakeBox(device, keys, browse(site));
  await box.signIn();
  expect((await box.poll()).status).toBe(204); // one poll, so the cloud has seen the reader before the first page asks
  box.start();
  cleanups.push(() => box.stop());
  return box;
}

/** The fields of the add form for a website with structured data. */
const formFields = (dealershipId: string, baseUrl: string, extra: Record<string, string> = {}): Record<string, string> => ({
  dealership_id: dealershipId,
  kind: 'website_structured',
  name: `Website ${++counter}`,
  base_url: baseUrl,
  refresh_interval_minutes: '360',
  listing_paths: '/',
  max_pages: '200',
  min_delay_ms: '250',
  extra_config: '',
  authorization_note: NOTE,
  ...extra,
});

beforeAll(async () => {
  t = await openTestCloud();
  clock = new FakeClock();
  server = await startCloudServer({
    cloud: t.cloud,
    reaperIntervalMs: 0,
    logger: silentLogger,
    boxFetch: { pollWaitMs: 150 },
    inventorySync: {
      // As the cloud entry point builds it when no contact page is set: box-collected sources only.
      fetcher: (wiring) =>
        createSafeFetcher({
          boxTransport: wiring.boxTransport,
          clock,
          resolver: async () => {
            throw new Error('the cloud does not resolve anything in this test');
          },
        }),
      clock,
      intervalMs: 0,
      jitterMs: 0,
    },
  });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'] as string;
  const a = await staffSession(t.tenantId, 'tenant_admin');
  admin = a;
  adminPrincipal = a.principal;
  operator = await staffSession(t.tenantId, 'operator');
  adminB = await staffSession(tenantB, 'tenant_admin');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('1. entering the dealership website', () => {
  it("the setup page's link carries the dealership and the add form preselects it, named with its id suffix and its box", async () => {
    const dealershipId = await newDealership('Link Motors');
    const { device } = await pairTestDevice(t, dealershipId);
    const setup = await page(admin, `/admin/dealerships/${dealershipId}/setup`);
    expect(setup.status).toBe(200);
    const href = `/admin/inventory/sources/new?dealership_id=${dealershipId}`;
    expect(setup.body).toContain(`href="${href}"`);

    const form = await page(admin, href);
    expect(form.status).toBe(200);
    expect(form.body).not.toMatch(/<script/i);
    // Fixed in the form: a hidden field, and the dealership named in full.
    expect(form.body).toContain(`<input type="hidden" name="dealership_id" value="${dealershipId}">`);
    const label = `Link Motors (id …${dealershipId.slice(-6)} · box: ${await deviceName(device.deviceId)})`;
    expect(form.body).toContain(`data-testid="chosen-dealership">${esc(label)}<`);
    expect(form.body).toContain('saved as a draft');
    // Another tenant's dealership in the link is "not found".
    expect((await page(adminB, href)).status).toBe(404);
  });

  it('dealership pickers show the name, the end of the id and the box names, so two similar names cannot be confused', async () => {
    const withBox = await newDealership('Twin Motors');
    const without = await newDealership('Twin Motors East');
    const { device } = await pairTestDevice(t, withBox);
    const box = await deviceName(device.deviceId);
    const rows = await listDealershipsWithBoxes(t.cloud, adminPrincipal);
    expect(dealershipPickerLabel(rows.find((d) => d['dealership_id'] === withBox)!)).toBe(`Twin Motors (id …${withBox.slice(-6)} · box: ${box})`);
    expect(dealershipPickerLabel(rows.find((d) => d['dealership_id'] === without)!)).toBe(`Twin Motors East (id …${without.slice(-6)} · no box)`);

    const option = (id: string, text: string) => `<option value="${id}">${esc(text)}</option>`;
    for (const urlPath of ['/admin/inventory/sources/new', '/admin/devices']) {
      const res = await page(admin, urlPath);
      expect(res.status, urlPath).toBe(200);
      expect(res.body, urlPath).toContain(option(withBox, `Twin Motors (id …${withBox.slice(-6)} · box: ${box})`));
      expect(res.body, urlPath).toContain(option(without, `Twin Motors East (id …${without.slice(-6)} · no box)`));
    }
    // A revoked box is no longer named.
    await revokeDevice(t.cloud, adminPrincipal, device.deviceId);
    expect((await page(admin, '/admin/inventory/sources/new')).body).toContain(option(withBox, `Twin Motors (id …${withBox.slice(-6)} · no box)`));
  });
});

describe('2. the box that reads the website', () => {
  it("offers only the dealership's own boxes, defaults to its only box, and shows each box's reader status", async () => {
    const site = await serve();
    const own = await newDealership('Own Box Motors');
    const other = await newDealership('Other Box Motors');
    const ready = await startBox(own, site);
    const { device: foreign } = await pairTestDevice(t, other); // never ran a reader
    const form = await page(admin, `/admin/inventory/sources/new?dealership_id=${own}`);
    expect(form.body).toContain(`<option value="BOX:${ready.device.deviceId}" selected>`);
    expect(form.body).toContain('<option value="CLOUD">');
    expect(form.body).not.toContain(foreign.deviceId);
    expect(form.body).toMatch(new RegExp(`data-reader="${ready.device.deviceId}"[^]*?Ready[^]*?Inventory reader ready\\.`));

    // The other dealership's box never ran a reader: said in plain words. With no box at all only the cloud is offered.
    const otherForm = await page(admin, `/admin/inventory/sources/new?dealership_id=${other}`);
    expect(otherForm.body).toContain('This box has no inventory reader yet — it needs the software update.');
    expect(otherForm.body).not.toContain(ready.device.deviceId);
    const none = await newDealership('No Box Motors');
    const noneForm = await page(admin, `/admin/inventory/sources/new?dealership_id=${none}`);
    expect(noneForm.body).toContain('This dealership has no active box');
    expect(noneForm.body).toContain('<option value="CLOUD" selected>');
    expect(noneForm.body).not.toContain('value="BOX:');

    // A reader that stopped asking for work is offline since its last sign.
    await db().query("UPDATE devices SET inventory_agent_status = $2::jsonb, inventory_agent_seen_at = now() - interval '10 minutes' WHERE device_id = $1", [
      foreign.deviceId,
      JSON.stringify({ instance_id: 'x', version: '0.1.0', capabilities: [INVENTORY_AGENT_CAPABILITY] }),
    ]);
    const offline = await readerStatusOf(t.cloud, t.tenantId, foreign.deviceId);
    expect(offline.state).toBe('offline');
    expect(offline.text).toMatch(/^Inventory reader offline since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/);
    expect((await readerStatusOf(t.cloud, t.tenantId, ready.device.deviceId)).state).toBe('ready');
    expect((await readerStatusOf(t.cloud, tenantB, ready.device.deviceId)).state).toBe('none'); // another tenant learns nothing
    expect(READER_READY_SECONDS).toBe(120);
    // The Devices page shows the same.
    const devices = await page(admin, '/admin/devices');
    expect(devices.body).toContain('Inventory reader');
    expect(devices.body).toContain('Inventory reader offline since');

    // Saving: the form's own choice, the default without a choice, and a box of another dealership refused.
    const viaBox = await post(admin, '/admin/inventory/sources', formFields(own, 'https://www.own-box-a.test/', { collector: `BOX:${ready.device.deviceId}` }));
    expect(viaBox.status).toBe(303);
    expect(await sourceRow(sourceIdFrom(viaBox.location))).toMatchObject({ collector: 'BOX', collector_device_id: ready.device.deviceId, status: 'PAUSED' });
    const byDefault = await post(admin, '/admin/inventory/sources', formFields(own, 'https://www.own-box-b.test/'));
    expect(await sourceRow(sourceIdFrom(byDefault.location))).toMatchObject({ collector: 'BOX', collector_device_id: ready.device.deviceId });
    const viaCloud = await post(admin, '/admin/inventory/sources', formFields(own, 'https://www.own-box-c.test/', { collector: 'CLOUD' }));
    expect(await sourceRow(sourceIdFrom(viaCloud.location))).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
    const wrongBox = await post(admin, '/admin/inventory/sources', formFields(own, 'https://www.own-box-d.test/', { collector: `BOX:${foreign.deviceId}` }));
    expect(wrongBox.status).toBe(409);
    expect(wrongBox.body).toContain('an active box of its own dealership');
    expect(await db().one("SELECT 1 FROM inventory_sources WHERE base_url = 'https://www.own-box-d.test/'")).toBeUndefined();

    // On the source page an admin switches between the box and the cloud; a foreign box is refused, an operator too.
    const id = sourceIdFrom(viaCloud.location);
    const detail = await page(admin, `/admin/inventory/sources/${id}`);
    expect(detail.body).toContain('data-testid="collector">The cloud<');
    expect(detail.body).toContain(`action="/admin/inventory/sources/${id}/collector"`);
    expect(detail.body).not.toContain(foreign.deviceId);
    expect((await post(operator, `/admin/inventory/sources/${id}/collector`, { collector: `BOX:${ready.device.deviceId}` })).status).toBe(403);
    expect((await post(adminB, `/admin/inventory/sources/${id}/collector`, { collector: 'CLOUD' })).status).toBe(404);
    expect((await post(admin, `/admin/inventory/sources/${id}/collector`, { collector: `BOX:${foreign.deviceId}` })).status).toBe(409);
    expect(await sourceRow(id)).toMatchObject({ collector: 'CLOUD' });
    expect((await post(admin, `/admin/inventory/sources/${id}/collector`, { collector: `BOX:${ready.device.deviceId}` })).status).toBe(303);
    expect(await sourceRow(id)).toMatchObject({ collector: 'BOX', collector_device_id: ready.device.deviceId });
    const after = await page(admin, `/admin/inventory/sources/${id}`);
    expect(after.body).toContain(`data-testid="collector">${esc(`The dealership's box "${await deviceName(ready.device.deviceId)}"`)}<`);
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SOURCE_COLLECTOR_CHANGED' AND target = $1", [id])).toBeDefined();
    expect((await post(admin, `/admin/inventory/sources/${id}/collector`, { collector: 'CLOUD' })).status).toBe(303);
    expect(await sourceRow(id)).toMatchObject({ collector: 'CLOUD', collector_device_id: null });
  });
});

describe('3. extraction settings from a known website type', () => {
  it('the Dealer.com type fills the kind and the config from docs/ops/inventory-configs and sets the photo host it needs', async () => {
    const presets = loadSourcePresets();
    const dealerCom = presets.find((p) => p.id === 'dealer-com')!;
    expect(dealerCom).toMatchObject({ kind: 'website_json', label: 'Dealer.com website', _requires: { photoHosts: ['pictures.dealer.com'], rules: { listNewWithoutMileage: true } } });
    // Site-relative paths only: the config names no website, and the adapter accepts it as it is.
    expect(JSON.stringify(dealerCom.config)).not.toMatch(/https?:|\/\//);
    expect(checkSourceConfig('website_json', dealerCom.config).ok).toBe(true);
    expect(loadSourcePresets(path.resolve('test/fixtures/no-such-folder'))).toEqual([]);

    const dealershipId = await newDealership('Preset Motors');
    const plain = await page(admin, `/admin/inventory/sources/new?dealership_id=${dealershipId}`);
    expect(plain.body).toContain('Start from a known website type');
    expect(plain.body).toContain('<option value="dealer-com">Dealer.com website</option>');
    expect(plain.body).not.toContain('data-testid="preset-applied"');

    const form = await page(admin, `/admin/inventory/sources/new?dealership_id=${dealershipId}&preset=dealer-com`);
    expect(form.status).toBe(200);
    expect(form.body).toContain('data-testid="preset-applied"');
    expect(form.body).toContain('<input type="hidden" name="preset" value="dealer-com">');
    expect(form.body).toContain('<option value="website_json" selected>');
    expect(form.body).toContain('name="max_pages" required inputmode="numeric" value="100"');
    expect(form.body).toContain('name="min_delay_ms" required inputmode="numeric" value="2000"');
    expect(form.body).toContain(esc("DDC.WS.state['ws-inv-data']['inventory-data-bus"));
    expect(form.body).toContain('pictures.dealer.com');
    expect(form.body).toContain('new vehicles with no mileage on the website will be listed with 0 miles');

    // Saving what the form shows: the adapter's config as stored, the photo host as a sync rule, and a draft.
    const { maxPages, minDelayMs, ...extra } = dealerCom.config as { maxPages: number; minDelayMs: number };
    const saved = await post(
      admin,
      '/admin/inventory/sources',
      formFields(dealershipId, 'https://www.preset-motors.test/', { kind: 'website_json', preset: 'dealer-com', max_pages: String(maxPages), min_delay_ms: String(minDelayMs), extra_config: JSON.stringify(extra) }),
    );
    expect(saved.status).toBe(303);
    const row = await sourceRow(sourceIdFrom(saved.location));
    expect(row).toMatchObject({ kind: 'website_json', status: 'PAUSED', base_url: 'https://www.preset-motors.test/' });
    expect(row['config']).toMatchObject({ itemsPath: 'WIS.inventory', totalPath: 'WIS.pageInfo.totalCount', endpoint: { url: '/all-inventory/index.htm?start={offset}' } });
    expect(syncRulesOf(row['sync_rules']).photoHosts).toEqual(['pictures.dealer.com']);
    // New vehicles without a mileage are listed (owner decision 2026-12-02): the rule is on for a source created from
    // this type, its checkbox shows checked, and staff can turn it off. The default of the rule stays off.
    expect(SYNC_RULE_DEFAULTS.listNewWithoutMileage).toBe(false);
    expect(syncRulesOf(row['sync_rules']).listNewWithoutMileage).toBe(true);
    const presetSourcePath = `/admin/inventory/sources/${sourceIdFrom(saved.location)}`;
    expect((await page(admin, presetSourcePath)).body).toContain('<input type="checkbox" name="list_new_without_mileage" value="yes" checked>');
    const off = await post(admin, `${presetSourcePath}/rules`, { max_removals_per_run: String(SYNC_RULE_DEFAULTS.maxRemovalsPerRun), max_removal_percent: String(SYNC_RULE_DEFAULTS.maxRemovalPercent), photo_fetches_per_run: String(SYNC_RULE_DEFAULTS.photoFetchesPerRun), photo_hosts: 'pictures.dealer.com' });
    expect(off.status).toBe(303);
    expect(syncRulesOf((await sourceRow(sourceIdFrom(saved.location)))['sync_rules'])).toMatchObject({ listNewWithoutMileage: false, photoHosts: ['pictures.dealer.com'] });
    expect((await page(admin, presetSourcePath)).body).toContain('<input type="checkbox" name="list_new_without_mileage" value="yes">');
    // A source that does not start from the type keeps the default: the rule is off.
    const plainSaved = await post(admin, '/admin/inventory/sources', formFields(dealershipId, 'https://www.preset-plain.test/', { kind: 'website_json', max_pages: String(maxPages), min_delay_ms: String(minDelayMs), extra_config: JSON.stringify(extra) }));
    expect(plainSaved.status).toBe(303);
    expect(syncRulesOf((await sourceRow(sourceIdFrom(plainSaved.location)))['sync_rules']).listNewWithoutMileage).toBe(false);
    // A type that is not offered is refused and nothing is saved.
    const unknown = await post(admin, '/admin/inventory/sources', formFields(dealershipId, 'https://www.preset-other.test/', { preset: 'no-such-type' }));
    expect(unknown.status).toBe(400);
    expect(await db().one("SELECT 1 FROM inventory_sources WHERE base_url = 'https://www.preset-other.test/'")).toBeUndefined();
  });
});

describe('4 to 6. test a draft through the box, activate it, read it', () => {
  it('a draft is tested through its box, activated only after a test that read cars, then read with Run now', async () => {
    const site = await serve();
    const dealershipId = await newDealership('Flow Motors');
    const box = await startBox(dealershipId, site);
    const boxName = await deviceName(box.device.deviceId);
    // The address is https so that it can join the box's website addresses; the stand-in box serves the fixture for it.
    const baseUrl = `https://${HOST}:${site.port}/`;
    const created = await post(admin, '/admin/inventory/sources', formFields(dealershipId, baseUrl));
    expect(created.status).toBe(303);
    const id = sourceIdFrom(created.location);
    const base = `/admin/inventory/sources/${id}`;
    expect(await sourceRow(id)).toMatchObject({ status: 'PAUSED', collector: 'BOX', collector_device_id: box.device.deviceId });

    // A draft: named as one, not scheduled, testable, and not yet activatable.
    const draft = await page(admin, base);
    expect(draft.status).toBe(200);
    expect(draft.body).toContain('Draft: not yet reading on a schedule');
    expect(draft.body).toContain('Not scheduled: this is a draft');
    expect(draft.body).toContain(`action="${base}/probe"`);
    expect(draft.body).not.toContain(`action="${base}/run"`);
    expect(draft.body).not.toContain(`action="${base}/resume"`);
    expect(draft.body).toContain('data-testid="activate-blocked"');
    expect(draft.body).toContain('Test the website first');
    expect(draft.body).not.toContain('data-testid="activate-form"');
    const tooEarly = await post(admin, `${base}/activate`, { add_origin: 'yes' });
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body).toContain('Test the website first');
    expect((await sourceRow(id))['status']).toBe('PAUSED');
    expect(await listDealershipOrigins(db(), t.tenantId, dealershipId)).toEqual([]);
    // The sources list and the setup page call it a draft too.
    expect((await page(admin, '/admin/inventory/sources')).body).toContain('Draft: not yet reading on a schedule');
    expect((await page(admin, `/admin/dealerships/${dealershipId}/setup`)).body).toContain('Draft: test the website, then activate it');

    // Test this website on the paused source: every page came through the box, and nothing was imported.
    const tested = await post(admin, `${base}/probe`);
    expect(tested.status).toBe(303);
    expect(site.requests[0]).toBe('/robots.txt');
    expect(Number((await db().one('SELECT count(*) AS n FROM vehicles WHERE dealership_id = $1', [dealershipId]))!['n'])).toBe(0);
    const view = await page(admin, base);
    expect(view.body).toContain('This website can be read');
    expect(view.body).toContain('RM1001');
    expect(view.body).toContain('4S4BSANC6K3212345');
    expect(view.body).toContain('Subaru');
    expect(view.body).toContain(`data-testid="test-read-through">${esc(`The dealership's box "${boxName}"`)}<`);
    expect(view.body).not.toMatch(/<script/i);

    // Now it can be activated; an operator cannot, another tenant sees nothing.
    expect(view.body).toContain('data-testid="activate-form"');
    expect(view.body).toMatch(/name="add_origin" value="yes" checked/);
    expect(view.body).toContain(esc(`https://${HOST}:${site.port}`));
    expect((await post(operator, `${base}/activate`)).status).toBe(403);
    expect((await post(adminB, `${base}/activate`)).status).toBe(404);
    expect((await sourceRow(id))['status']).toBe('PAUSED');
    const activated = await post(admin, `${base}/activate`, { add_origin: 'yes' });
    expect(activated.status).toBe(303);
    expect((await sourceRow(id))['status']).toBe('ACTIVE');
    // The website's address joined the addresses the box may open.
    expect((await listDealershipOrigins(db(), t.tenantId, dealershipId)).map((o) => o.origin)).toEqual([`https://${HOST}:${site.port}`]);
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SOURCE_RESUMED' AND target = $1", [id])).toBeDefined();

    const active = await page(admin, base);
    expect(active.body).not.toContain('Draft: not yet reading');
    expect(active.body).toContain(`action="${base}/run"`);
    expect(active.body).toContain('data-testid="next-read">At the next scheduler pass');

    // Run now: a manual read through the box; the page then shows the cars of the source and the read.
    const run = await post(admin, `${base}/run`);
    expect(run.status).toBe(303);
    expect(run.location).toMatch(/^\/admin\/inventory\/runs\/isr_/);
    await inventorySyncFor(t.cloud)!.idle();
    const present = Number((await db().one("SELECT count(*) AS n FROM inventory_vehicle_state WHERE source_id = $1 AND state = 'PRESENT'", [id]))!['n']);
    expect(present).toBeGreaterThan(0);
    const done = await page(admin, base);
    expect(done.body).toContain(`data-testid="presence">${present} on the website, 0 missing, 0 gone<`);
    expect(done.body).toContain('Last read started');
    // The read was timed with the test's own clock (a fixed morning), so the next one is either still ahead or due.
    expect(done.body).toMatch(/data-testid="next-read">(About \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC|Due now: it starts at the next scheduler pass\.)</);
    expect(done.body).not.toContain('http-equiv="refresh"');
    const runPage = await page(admin, run.location!);
    expect(runPage.body).toContain(esc(`The dealership's box "${boxName}"`));
  });

  it('a test that read no car does not open the gate, and settings changed after a test need a new test', async () => {
    const site = await serve();
    const dealershipId = await newDealership('Gate Motors');
    await startBox(dealershipId, site);
    const created = await post(admin, '/admin/inventory/sources', formFields(dealershipId, `${site.origin}/`));
    const id = sourceIdFrom(created.location);
    const base = `/admin/inventory/sources/${id}`;

    // The site refuses us: the test is reported as stopped, with its reason, and the draft stays a draft.
    site.challenge('/');
    expect((await post(admin, `${base}/probe`)).status).toBe(303);
    const blocked = await page(admin, base);
    expect(blocked.body).toContain('The website stopped us');
    expect(blocked.body).toContain('data-testid="activate-blocked"');
    expect(blocked.body).toContain('the last test read no car');
    expect((await post(admin, `${base}/activate`)).status).toBe(409);

    // It answers again: the test reads cars and the gate opens. The address is plain http, so it is not offered
    // for the box's website addresses (those are https only).
    site.restore('/');
    clock.t += 25 * 3600_000; // past the fetcher's memory of the challenge
    expect((await post(admin, `${base}/probe`)).status).toBe(303);
    const open = await page(admin, base);
    expect(open.body).toContain('data-testid="activate-form"');
    expect(open.body).not.toContain('name="add_origin"');

    // A rule changed after the test: test again first.
    expect((await post(admin, `${base}/rules`, { max_removals_per_run: '7', max_removal_percent: '20', photo_fetches_per_run: '50', photo_hosts: 'images.example.com' })).status).toBe(303);
    const changed = await page(admin, base);
    expect(changed.body).toContain('the settings of this source changed after the last test');
    expect((await post(admin, `${base}/activate`)).status).toBe(409);
    expect((await sourceRow(id))['status']).toBe('PAUSED');
  });
});

describe('6 and 7. health of a source: rules, a running read, failures', () => {
  let dealershipId = '';
  let id = '';
  let base = '';
  let deviceId = '';

  beforeAll(async () => {
    dealershipId = await newDealership('Health Motors');
    deviceId = (await pairTestDevice(t, dealershipId)).device.deviceId; // a box whose reader never ran
    const source = await createInventorySource(t.cloud, adminPrincipal, { dealershipId, kind: 'website_structured', name: 'Health site', baseUrl: 'https://www.health-motors.test/', authorizationNote: NOTE, collector: 'BOX' });
    id = source['source_id'] as string;
    base = `/admin/inventory/sources/${id}`;
  });

  it('the sync rules that matter are edited on the source page, within their limits, by admins only', async () => {
    const view = await page(admin, base);
    expect(view.body).toContain('id="sync-rules"');
    expect(view.body).toContain(`name="max_removals_per_run" required inputmode="numeric" value="${SYNC_RULE_DEFAULTS.maxRemovalsPerRun}"`);
    expect(view.body).toContain(`name="max_removal_percent" required inputmode="numeric" value="${SYNC_RULE_DEFAULTS.maxRemovalPercent}"`);
    expect(view.body).toContain(`name="photo_fetches_per_run" required inputmode="numeric" value="${SYNC_RULE_DEFAULTS.photoFetchesPerRun}"`);
    expect(view.body).toContain('name="refresh_interval_minutes"');
    // The mileage rule is on the page exactly when this build's rules have it.
    expect(view.body.includes('name="list_new_without_mileage"')).toBe(Object.prototype.hasOwnProperty.call(SYNC_RULE_DEFAULTS, 'listNewWithoutMileage'));

    const fields = { max_removals_per_run: '40', max_removal_percent: '25', photo_fetches_per_run: '0', photo_hosts: 'pictures.dealer.com\n*.cdn.example.com', list_new_without_mileage: 'yes' };
    expect((await post(operator, `${base}/rules`, fields)).status).toBe(403);
    expect((await post(adminB, `${base}/rules`, fields)).status).toBe(404);
    expect((await post(admin, `${base}/rules`, { ...fields, max_removal_percent: '101' })).status).toBe(400);
    expect((await post(admin, `${base}/rules`, { ...fields, photo_hosts: 'not a host' })).status).toBe(400);
    expect(syncRulesOf((await sourceRow(id))['sync_rules'])).toMatchObject({ maxRemovalsPerRun: SYNC_RULE_DEFAULTS.maxRemovalsPerRun });
    const saved = await post(admin, `${base}/rules`, fields);
    expect(saved.status).toBe(303);
    expect(syncRulesOf((await sourceRow(id))['sync_rules'])).toMatchObject({ maxRemovalsPerRun: 40, maxRemovalPercent: 25, photoFetchesPerRun: 0, photoHosts: ['pictures.dealer.com', '*.cdn.example.com'] });
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'INVENTORY_SYNC_RULES_CHANGED' AND target = $1", [id])).toBeDefined();
    // The pause between photo downloads from the listed photo websites: shown next to the photo budget with its
    // default, kept by a form that does not send it (the save above), checked against its limits, and saved.
    expect(view.body).toContain(`name="photo_host_interval_ms" required inputmode="numeric" value="${SYNC_RULE_DEFAULTS.photoHostIntervalMs}"`);
    expect(view.body).toContain('Pause between two photo downloads');
    expect(syncRulesOf((await sourceRow(id))['sync_rules']).photoHostIntervalMs).toBe(500);
    for (const bad of ['249', '10001', 'fast']) {
      const refused = await post(admin, `${base}/rules`, { ...fields, photo_host_interval_ms: bad });
      expect(refused.status, bad).toBe(400);
    }
    expect(syncRulesOf((await sourceRow(id))['sync_rules']).photoHostIntervalMs).toBe(500);
    expect((await post(admin, `${base}/rules`, { ...fields, photo_host_interval_ms: '750' })).status).toBe(303);
    expect(syncRulesOf((await sourceRow(id))['sync_rules'])).toMatchObject({ photoHostIntervalMs: 750, photoFetchesPerRun: 0 });
    expect((await page(admin, base)).body).toContain('name="photo_host_interval_ms" required inputmode="numeric" value="750"');
    // The refresh interval keeps its limits (60 to 10080 minutes).
    const edit = { name: 'Health site', base_url: 'https://www.health-motors.test/', listing_paths: '/', max_pages: '200', min_delay_ms: '1000', extra_config: '', authorization_note: '' };
    expect((await post(admin, base, { ...edit, refresh_interval_minutes: '30' })).status).toBe(400);
    expect((await post(admin, base, { ...edit, refresh_interval_minutes: '120' })).status).toBe(303);
    expect((await sourceRow(id))['refresh_interval_minutes']).toBe(120);
  });

  it('Run now on a source whose box has no working reader says so and starts nothing', async () => {
    const view = await page(admin, base);
    expect(view.body).toContain('data-testid="reader-not-ready"');
    expect(view.body).toContain('data-testid="next-read">Waiting for the box.');
    const before = Number((await db().one('SELECT count(*) AS n FROM audit_events WHERE target = $1', [id]))!['n']);
    const res = await post(admin, `${base}/run`);
    expect(res.status).toBe(409);
    expect(res.body).toContain("read through the dealership's box".replace("'", '&#39;'));
    expect(res.body).toContain('This box has no inventory reader yet — it needs the software update.');
    expect(res.body).toContain('No read was started');
    expect(Number((await db().one('SELECT count(*) AS n FROM inventory_sync_runs WHERE source_id = $1', [id]))!['n'])).toBe(0);
    expect(Number((await db().one('SELECT count(*) AS n FROM audit_events WHERE target = $1', [id]))!['n'])).toBe(before);

    // A website test through that box is reported as the box not answering, in a sentence, never as the site refusing.
    expect((await post(admin, `${base}/probe`)).status).toBe(303);
    const tested = await page(admin, base);
    expect(tested.body).toContain('The test did not finish');
    expect(tested.body).toContain('This dealership&#39;s box is not answering');
    expect(tested.body).toContain('<small>(BOX_UNAVAILABLE)</small>');
    expect(tested.body).toContain(`data-testid="test-read-through">${esc(`The dealership's box "${await deviceName(deviceId)}"`)}<`);
  });

  it('a running read shows its numbers so far and reloads every 15 seconds; a finished one does not', async () => {
    await db().query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, counts)
       VALUES ('isr_test_running', $1, $2, $3, 'MANUAL', 'RUNNING', '{"records": 48, "created": 12, "updated": 3, "photosDeferred": 5}'::jsonb)`,
      [t.tenantId, dealershipId, id],
    );
    for (const urlPath of [base, '/admin/inventory/runs/isr_test_running']) {
      const view = await page(admin, urlPath);
      expect(view.status, urlPath).toBe(200);
      expect(view.body, urlPath).toContain('<meta http-equiv="refresh" content="15">');
      expect(view.body, urlPath).toContain('data-testid="run-in-progress"');
      expect(view.body, urlPath).toMatch(/<th>Cars read so far<\/th><td>48<\/td>[^]*<th>New<\/th><td>12<\/td>[^]*<th>Changed<\/th><td>3<\/td>[^]*<th>Photos left for a later read<\/th><td>5<\/td>/);
    }
    expect((await page(admin, base)).body).toContain('data-testid="next-read">A read is running now.');

    // The read ends held back by the removal cap: the count is named, and the rule to raise when the removals are real.
    await db().query(
      `UPDATE inventory_sync_runs SET state = 'PARTIAL', complete = true, finished_at = now(), error_code = 'MASS_REMOVAL_HOLD',
         error_detail = 'This run would have removed 31 of 600 cars at once. Nothing was removed.', counts = '{"removalsHeld": 31, "previous": 600}'::jsonb
       WHERE run_id = 'isr_test_running'`,
    );
    await db().query("UPDATE inventory_sources SET last_error_code = 'MASS_REMOVAL_HOLD' WHERE source_id = $1", [id]);
    for (const urlPath of [base, '/admin/inventory/runs/isr_test_running']) {
      const view = await page(admin, urlPath);
      expect(view.body, urlPath).not.toContain('http-equiv="refresh"');
      expect(view.body, urlPath).toContain('data-testid="removal-hold"');
      expect(view.body, urlPath).toContain('The last read would have removed 31 cars at once, so it removed none.');
      expect(view.body, urlPath).toContain('(now 40)');
      expect(view.body, urlPath).toContain(`href="${base}#sync-rules"`);
      // The code is still shown as its sentence, with the code in small print.
      expect(view.body, urlPath).toContain('This run would have removed too many cars at once.');
      expect(view.body, urlPath).toContain('<small>(MASS_REMOVAL_HOLD)</small>');
    }
  });

  it('a read that failed on the box is shown as that, with the early retry as the next read', async () => {
    await db().query("UPDATE inventory_sources SET status = 'ACTIVE', last_error_code = 'BOX_UNAVAILABLE' WHERE source_id = $1", [id]);
    await db().query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, error_code, started_at, heartbeat_at, finished_at)
       VALUES ('isr_test_box_failed', $1, $2, $3, 'SCHEDULED', 'FAILED', 'BOX_UNAVAILABLE', now() + interval '1 second', now() + interval '2 seconds', now() + interval '2 seconds')`,
      [t.tenantId, dealershipId, id],
    );
    // With the reader marked as polling, the schedule is the retry (5 minutes after the failed read), not the interval.
    await db().query('UPDATE devices SET inventory_agent_status = $2::jsonb, inventory_agent_seen_at = now() WHERE device_id = $1', [
      deviceId,
      JSON.stringify({ instance_id: 'x', version: '0.1.0', capabilities: [INVENTORY_AGENT_CAPABILITY] }),
    ]);
    const view = await page(admin, base);
    expect(view.body).toContain("This dealership&#39;s box is not answering");
    expect(view.body).toContain('<small>(BOX_UNAVAILABLE)</small>');
    expect(view.body).toMatch(/data-testid="next-read">About \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(an early retry: the box did not answer the last read\)/);
    // A reader that is not there any more: the next read waits for the box.
    await db().query("UPDATE devices SET inventory_agent_seen_at = now() - interval '1 hour' WHERE device_id = $1", [deviceId]);
    expect((await page(admin, base)).body).toContain('data-testid="next-read">Waiting for the box.');
  });
});

describe("8. configuration defects", () => {
  it('a dealership name already used in the group is refused in both create functions and on the dashboard, naming the existing one', async () => {
    const existing = await newDealership('Mirror Motors');
    const count = async () => Number((await db().one('SELECT count(*) AS n FROM dealerships WHERE tenant_id = $1', [t.tenantId]))!['n']);
    const before = await count();
    const refusal = async (work: () => Promise<unknown>): Promise<HttpError> => {
      try {
        await work();
      } catch (err) {
        if (err instanceof HttpError) return err;
        throw err;
      }
      throw new Error('expected a refusal');
    };
    for (const name of ['Mirror Motors', '  mirror MOTORS ']) {
      const checked = await refusal(() => createDealershipChecked(t.cloud, adminPrincipal, { tenantId: t.tenantId, name }));
      expect(checked).toMatchObject({ status: 409, code: 'DEALERSHIP_NAME_TAKEN' });
      expect(checked.message).toContain('"Mirror Motors"');
      expect(checked.message).toContain(existing);
      const byStaff = await refusal(() => createDealershipByStaff(t.cloud, adminPrincipal, { tenantId: t.tenantId, name }));
      expect(byStaff).toMatchObject({ status: 409, code: 'DEALERSHIP_NAME_TAKEN' });
      expect(byStaff.message).toContain(existing);
    }
    const form = await post(admin, '/admin/dealerships/add', { tenant_id: t.tenantId, name: 'MIRROR motors', timezone: 'America/Chicago' });
    expect(form.status).toBe(409);
    expect(form.body).toContain('already has a dealership named &quot;Mirror Motors&quot;');
    expect(form.body).toContain(existing);
    expect(await count()).toBe(before);
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'DEALERSHIP_CREATED' AND data->>'name' ILIKE 'mirror motors'")).toBeUndefined();

    // Another name in the group, and the same name in another group, are fine.
    expect((await createDealershipChecked(t.cloud, adminPrincipal, { tenantId: t.tenantId, name: 'Mirror Motors North' }))['name']).toBe('Mirror Motors North');
    const other = await staffSession(tenantB, 'tenant_admin');
    expect((await createDealershipChecked(t.cloud, other.principal, { tenantId: tenantB, name: 'Mirror Motors' }))['tenant_id']).toBe(tenantB);
  });

  it("an admin edits the website addresses a dealership's box may open; an operator and another tenant cannot", async () => {
    const dealershipId = await newDealership('Origin Motors');
    const base = `/admin/dealerships/${dealershipId}/origins`;
    const empty = await page(admin, base);
    expect(empty.status).toBe(200);
    expect(empty.body).toContain("Website addresses this dealership's box may open");
    expect(empty.body).toContain('It opens pages only on the addresses listed here.');
    expect(empty.body).toContain('No address is listed yet.');
    expect((await page(admin, '/admin/dealerships')).body).toContain(`href="${base}"`);
    expect((await page(admin, `/admin/dealerships/${dealershipId}/setup`)).body).toContain(`href="${base}"`);

    expect((await post(admin, base, { origin: 'https://WWW.Origin-Motors.test', note: 'the main website' })).status).toBe(303);
    const pasted = await post(admin, base, { origin: 'https://www.origin-motors.test/inventory?page=2' });
    expect(pasted.status).toBe(400);
    expect(pasted.body).toContain('with nothing after it');
    expect((await post(operator, base, { origin: 'https://www.operator.test' })).status).toBe(403);
    expect((await post(adminB, base, { origin: 'https://www.tenant-b.test' })).status).toBe(404);
    expect((await page(adminB, base)).status).toBe(404);
    expect((await listDealershipOrigins(db(), t.tenantId, dealershipId)).map((o) => o.origin)).toEqual(['https://www.origin-motors.test']);
    const listed = await page(admin, base);
    expect(listed.body).toContain('data-origin="https://www.origin-motors.test"');
    expect(listed.body).toContain('the main website');
    // An operator reads the list without the forms.
    const seen = await page(operator, base);
    expect(seen.body).toContain('https://www.origin-motors.test');
    expect(seen.body).not.toContain(`action="${base}"`);

    expect((await post(operator, `${base}/remove`, { origin: 'https://www.origin-motors.test' })).status).toBe(403);
    expect((await post(admin, `${base}/remove`, { origin: 'https://www.origin-motors.test' })).status).toBe(303);
    expect(await listDealershipOrigins(db(), t.tenantId, dealershipId)).toEqual([]);
    for (const action of ['DEALERSHIP_ORIGIN_ADDED', 'DEALERSHIP_ORIGIN_REMOVED']) {
      expect(await db().one('SELECT 1 FROM audit_events WHERE action = $1 AND target = $2', [action, dealershipId]), action).toBeDefined();
    }
  });

  it('the Health page lists the setup mistakes, each with the page that fixes it', async () => {
    // Its own tenant, so the rows are exactly the ones made here.
    const tenantId = (await createTenant(t.cloud, 'Config Check Group'))['tenant_id'] as string;
    const staff = await staffSession(tenantId, 'tenant_admin');
    const twinA = await newDealership('Same Name Motors', tenantId);
    const twinB = await newDealership(' same name motors', tenantId);
    // A source set to its box, whose box was then turned off; another dealership of the group has a box and no source.
    const orphan = await newDealership('Orphan Source Motors', tenantId);
    const gone = (await pairTestDevice(t, orphan)).device.deviceId;
    const source = await createInventorySource(t.cloud, staff.principal, { dealershipId: orphan, kind: 'website_structured', name: 'Orphan site', baseUrl: 'https://www.orphan-source.test/', authorizationNote: NOTE, collector: 'BOX' });
    await revokeDevice(t.cloud, staff.principal, gone);
    const boxOnly = await newDealership('Box Only Motors', tenantId);
    const lonely = (await pairTestDevice(t, boxOnly)).device.deviceId;
    // A cloud-read source on a dealership without a box, while the group has a box elsewhere.
    const cloudRead = await createInventorySource(t.cloud, staff.principal, { dealershipId: twinA, kind: 'website_structured', name: 'Twin site', baseUrl: 'https://www.twin-site.test/', authorizationNote: NOTE });
    // A dealership that is set up properly: a box, a source, an address.
    const good = await newDealership('Good Motors', tenantId);
    await pairTestDevice(t, good);
    await createInventorySource(t.cloud, staff.principal, { dealershipId: good, kind: 'website_structured', name: 'Good site', baseUrl: 'https://www.good-motors.test/', authorizationNote: NOTE, collector: 'BOX' });
    await db().query("INSERT INTO dealership_origins (dealership_id, tenant_id, origin) VALUES ($1, $2, 'https://www.good-motors.test')", [good, tenantId]);

    const findings = await configurationCheck(t.cloud, staff.principal);
    const of = (code: string) => findings.filter((f) => f.code === code);
    expect(of('DUPLICATE_DEALERSHIP_NAME').map((f) => f.dealership_id).sort()).toEqual([twinA, twinB].sort());
    expect(of('DUPLICATE_DEALERSHIP_NAME')[0]!.link).toBe('/admin/dealerships');
    expect(of('SOURCE_WITHOUT_BOX').map((f) => f.source_id).sort()).toEqual([source['source_id'], cloudRead['source_id']].sort());
    const viaBox = of('SOURCE_WITHOUT_BOX').find((f) => f.source_id === source['source_id'])!;
    expect(viaBox).toMatchObject({ dealership_id: orphan, link: `/admin/inventory/sources/${source['source_id']}` });
    expect(viaBox.reason).toContain('set to be read through the box');
    expect(viaBox.reason).toContain('Box Only Motors');
    expect(of('BOX_WITHOUT_SOURCE')).toMatchObject([{ dealership_id: boxOnly, device_id: lonely, link: `/admin/inventory/sources/new?dealership_id=${boxOnly}` }]);
    expect(of('NO_WEBSITE_ORIGINS').map((f) => f.dealership_id).sort()).toEqual([twinA, twinB, orphan, boxOnly].sort());
    expect(of('NO_WEBSITE_ORIGINS')[0]!.link).toMatch(/^\/admin\/dealerships\/dlr_[^/]+\/origins$/);
    expect(findings.some((f) => f.dealership_id === good)).toBe(false);
    // Tenant-scoped: another tenant's check has none of these rows.
    expect((await configurationCheck(t.cloud, adminPrincipal)).some((f) => f.tenant_id === tenantId)).toBe(false);

    const health = await page(staff, '/admin/health');
    expect(health.status).toBe(200);
    expect(health.body).toContain('Configuration check');
    for (const code of ['DUPLICATE_DEALERSHIP_NAME', 'SOURCE_WITHOUT_BOX', 'BOX_WITHOUT_SOURCE', 'NO_WEBSITE_ORIGINS']) expect(health.body, code).toContain(`data-config-finding="${code}"`);
    for (const href of [`/admin/inventory/sources/${source['source_id']}`, `/admin/inventory/sources/new?dealership_id=${boxOnly}`, `/admin/dealerships/${orphan}/origins`, '/admin/dealerships']) {
      expect(health.body, href).toContain(`<a href="${href}">Fix it</a>`);
    }
    expect(health.body).not.toMatch(/<script/i);
    // Each link leads to a page that exists for this staff member.
    for (const href of [`/admin/inventory/sources/${source['source_id']}`, `/admin/inventory/sources/new?dealership_id=${boxOnly}`, `/admin/dealerships/${orphan}/origins`]) {
      expect((await page(staff, href)).status, href).toBe(200);
    }
  });
});
