// D67: the first two photos of a vehicle that show the same shot (the dealer's promotional picture made from the
// second photo). The model is a stand-in fetch.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attachModelSpend, parseModelSpendSettings } from '../src/cloud/assistant/runtime/spend.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { appliedOmit, parseSameShot, startPhotoDuplicateChecker, type PhotoDuplicateChecker } from '../src/cloud/services/photo-duplicates.js';
import { buildListingPackage } from '../src/cloud/services/vehicles.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

const KEY = 'sk-test-photo-duplicates-key-0123456789';
let t: TestCloud;
let server: CloudServer;
let adminToken: string;
let dir = '';
let checker: PhotoDuplicateChecker;
const calls: { auth: string; images: number }[] = [];
let answer: () => Response = () => new Response('{}', { status: 500 });
const says = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
const fakeModel = (async (_url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { messages: { content: unknown }[] };
  calls.push({ auth: String((init?.headers as Record<string, string>)['authorization']), images: (body.messages[1]!.content as { type: string }[]).filter((c) => c.type === 'image_url').length });
  return answer();
}) as typeof fetch;

async function call(method: string, p: string, body?: unknown) {
  const res = await fetch(server.url + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const photo = (rgb: [number, number, number]) => ({ content_type: 'image/png', data_base64: solidPng(4, 4, rgb).toString('base64') });

/** A vehicle with the given photos and a background on photos 1 and 2. */
async function vehicle(vin: string, photos: ReturnType<typeof photo>[], bg: number[] | null = [1, 2]): Promise<string> {
  const v = await call('POST', '/v1/admin/vehicles', { dealership_id: t.dealershipId, vin: `1M8GDM9AXKP${vin}`, stock_number: `S${vin}`, year: 2026, make: 'Toyota', model: 'Tundra', trim: 'Limited', mileage: 12, price_cents: 6_863_300, description: 'New.', photos });
  expect(v.status).toBe(201);
  if (bg) await t.cloud.db.query("UPDATE vehicles SET bg_scene = 'curb', bg_photo_indexes = $2::jsonb WHERE vehicle_id = $1", [v.body.vehicle_id, JSON.stringify(bg)]);
  return v.body.vehicle_id as string;
}
const pkgOf = async (vehicleId: string) => buildListingPackage(t.cloud.db, (await t.cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!, 'lst_test');
const done = async (vehicleId: string) => (await t.cloud.db.one('SELECT photo_check_key, omit_photo_indexes FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'dreidas-photo-dup-'));
  writeFileSync(path.join(dir, 'operator-assist.key'), `${KEY}\n`, { mode: 0o600 });
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  adminToken = (await call('POST', '/v1/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1' })).body.token;
  checker = startPhotoDuplicateChecker({ cloud: t.cloud, model: { credentialDir: dir, model: 'test-model', fetchImpl: fakeModel }, tickMs: 0 });
});
afterAll(async () => {
  await checker.close();
  await server.close();
  await t.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('answers and what a package leaves out', () => {
  it('parses exactly {"same_shot": boolean}', () => {
    expect(parseSameShot('{"same_shot": true}')).toBe(true);
    expect(parseSameShot(' {"same_shot":false} ')).toBe(false);
    for (const bad of ['yes', '{"same_shot":"true"}', '{"same_shot":true,"note":"x"}', '[true]', '']) expect(parseSameShot(bad)).toBeNull();
  });
  it('a left-out photo never gets the background, and nothing is left out when no photo would be edited', () => {
    expect(appliedOmit([1, 2], [2])).toEqual({ bg: [1], omit: [2] });
    expect(appliedOmit([1, 2], null)).toEqual({ bg: [1, 2], omit: [] });
    expect(appliedOmit([2], [2])).toEqual({ bg: [2], omit: [] });
    expect(appliedOmit([1, 2], ['2'])).toEqual({ bg: [1, 2], omit: [] });
  });
});

describe('the duplicate-photo check', () => {
  it('same shot: the second photo is left out and only the first gets the background; the pair is asked once', async () => {
    const id = await vehicle('720001', [photo([10, 20, 30]), photo([10, 20, 31]), photo([90, 90, 90])]);
    expect(await pkgOf(id)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1, 2] });
    expect(await pkgOf(id)).not.toHaveProperty('omit_photo_indexes');
    calls.length = 0;
    answer = () => says('{"same_shot": true}');
    expect(await checker.runOnce()).toBe('same');
    expect(calls).toEqual([{ auth: `Bearer ${KEY}`, images: 2 }]);
    expect(await pkgOf(id)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1], omit_photo_indexes: [2] });
    expect(await checker.runOnce()).toBe('none');
    expect(calls).toHaveLength(1);
    const audits = await t.cloud.db.query("SELECT data::text AS data FROM audit_events WHERE action = 'VEHICLE_PHOTO_DUPLICATE_CHECKED' AND target = $1", [id]);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(KEY);
  });

  it('different shots: nothing is left out, and the package is as it was', async () => {
    const id = await vehicle('720002', [photo([1, 2, 3]), photo([200, 2, 3])]);
    const before = await pkgOf(id);
    answer = () => says('{"same_shot": false}');
    expect(await checker.runOnce()).toBe('different');
    expect(await pkgOf(id)).toEqual(before);
    expect((await done(id))['photo_check_key']).toMatch(/^[0-9a-f]{64}:[0-9a-f]{64}$/);
  });

  it('a model failure or an unusable answer changes nothing and is not asked again by this process', async () => {
    const id = await vehicle('720003', [photo([5, 5, 5]), photo([6, 6, 6])]);
    calls.length = 0;
    answer = () => says('They look the same to me.');
    expect(await checker.runOnce()).toBe('failed');
    expect(await done(id)).toEqual({ photo_check_key: null, omit_photo_indexes: null });
    expect(await checker.runOnce()).toBe('none');
    expect(calls).toHaveLength(1);
  });

  it('the very same file twice needs no model; a vehicle with no background or one photo is never asked', async () => {
    const same = await vehicle('720004', [photo([7, 7, 7]), photo([7, 7, 7])]);
    await vehicle('720005', [photo([8, 8, 8]), photo([9, 9, 9])], null);
    await vehicle('720006', [photo([8, 8, 1])]);
    calls.length = 0;
    answer = () => says('{"same_shot": false}');
    expect(await checker.runOnce()).toBe('same');
    expect((await done(same))['omit_photo_indexes']).toEqual([2]);
    expect(await checker.runOnce()).toBe('none');
    expect(calls).toHaveLength(0);
  });
});

describe('the daily AI spending cap (#489)', () => {
  const spend = (cap: string, day: Date) => {
    const parsed = parseModelSpendSettings({ META_LISTER_MODEL_DAILY_CAP_USD: cap, META_LISTER_MODEL_PRICES: 'test-model=1.25/10' });
    if (!('settings' in parsed) || !parsed.settings) throw new Error('settings');
    attachModelSpend(t.cloud, parsed.settings, { now: () => day });
  };
  const refused = async (day: string) => Number((await t.cloud.db.one('SELECT refused FROM model_spend_days WHERE day = $1::date', [day]))?.['refused'] ?? 0);

  it('at the cap: no model request and no change; the vehicle waits for the next UTC day and is then asked', async () => {
    try {
      spend('0', new Date('2027-04-01T12:00:00Z'));
      calls.length = 0;
      const id = await vehicle('720101', [photo([33, 77, 121]), photo([121, 77, 33])]);
      expect(await checker.runOnce()).toBe('failed');
      expect(calls).toHaveLength(0);
      expect((await done(id))['photo_check_key']).toBeNull();
      expect(await refused('2027-04-01')).toBe(1);
      // Paused for the rest of the UTC day: no refusal every tick.
      expect(await checker.runOnce()).toBe('none');
      expect(await refused('2027-04-01')).toBe(1);

      spend('10', new Date('2027-04-02T00:05:00Z'));
      answer = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"same_shot": false}' } }], usage: { prompt_tokens: 180, completion_tokens: 12 } }), { status: 200 });
      expect(await checker.runOnce()).toBe('different');
      expect(calls).toHaveLength(1);
      const row = (await t.cloud.db.one("SELECT * FROM model_calls WHERE feature = 'PHOTO_CHECK' AND day = '2027-04-02'"))!;
      expect(row).toMatchObject({ state: 'SETTLED', correlation_id: id, tenant_id: t.tenantId, dealership_id: t.dealershipId, input_tokens: 180, output_tokens: 12 });
      expect(Number(row['cost_micros'])).toBe(Math.ceil((180 * 1_250_000 + 12 * 10_000_000) / 1_000_000));
    } finally {
      attachModelSpend(t.cloud, null);
    }
  });
});
