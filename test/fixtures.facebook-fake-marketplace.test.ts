import { request } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_FB_USER,
  LICENSE_FIXTURE_KEY,
  LICENSE_HOST,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';

/** TEST FIXTURE only. No browser: plain node https against the fake, with the Host header and TLS name set by hand. */
let fake: FakeFacebook;

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(host: string, method: string, path: string, opts: { body?: string; origin?: string; cookie?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host };
    if (opts.origin) headers.origin = opts.origin;
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.body !== undefined) headers['content-type'] = opts.body.startsWith('{') ? 'application/json' : 'application/x-www-form-urlencoded';
    const r = request({ host: '127.0.0.1', port: fake.port, method, path, servername: host, rejectUnauthorized: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
}

const validate = (key: string, extra = '', origin?: string) =>
  call(LICENSE_HOST, 'POST', `/rest/v1/rpc/validate_access_key${extra}`, { body: JSON.stringify({ p_key: key }), origin });
const refusal = (key: string) => call(LICENSE_HOST, 'POST', '/rest/v1/rpc/key_refusal', { body: JSON.stringify({ p_key: key }) });

async function signIn(): Promise<string> {
  const form = new URLSearchParams({ email: FAKE_FB_USER.email, pass: FAKE_FB_USER.password }).toString();
  const r = await call('www.facebook.com', 'POST', '/login/device-based/regular/login/', { body: form });
  const set = r.headers['set-cookie'] as string[];
  return set.map((c) => c.split(';')[0]).join('; ');
}

beforeAll(async () => {
  fake = await startFakeFacebook();
});
afterAll(async () => {
  await fake?.close();
});

describe('fake license host', () => {
  it('the fixture key gives one valid row with the shape the extension needs', async () => {
    const r = await validate(LICENSE_FIXTURE_KEY);
    expect(r.status).toBe(200);
    const rows = JSON.parse(r.body) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rep_name: expect.any(String), dealer_name: expect.any(String), dealer_id: expect.any(String), sites: [], lot: false, auto: false });
    expect(fake.license.calls).toBe(1);
    expect(fake.license.keyInBody).toBe(true);
    expect(fake.license.keyInUrl).toBe(false);
  });

  it('a wrong key gives [] and then null from key_refusal', async () => {
    expect(JSON.parse((await validate('some-wrong-key')).body)).toEqual([]);
    expect(JSON.parse((await refusal('some-wrong-key')).body)).toBeNull();
  });

  it('a revoked key gives [] and then "ended"', async () => {
    fake.license.revoked.add(LICENSE_FIXTURE_KEY);
    try {
      expect(JSON.parse((await validate(LICENSE_FIXTURE_KEY)).body)).toEqual([]);
      expect(JSON.parse((await refusal(LICENSE_FIXTURE_KEY)).body)).toBe('ended');
      expect(fake.license.refusalCalls).toBeGreaterThanOrEqual(2);
    } finally {
      fake.license.revoked.clear();
    }
  });

  it('error500 mode answers 500 for validate', async () => {
    fake.license.mode = 'error500';
    try {
      expect((await validate(LICENSE_FIXTURE_KEY)).status).toBe(500);
    } finally {
      fake.license.mode = 'ok';
    }
  });

  it('answers CORS only for a chrome-extension origin and 404 elsewhere', async () => {
    const ext = await call(LICENSE_HOST, 'OPTIONS', '/rest/v1/rpc/validate_access_key', { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
    expect(ext.status).toBe(204);
    expect(ext.headers['access-control-allow-origin']).toBe('chrome-extension://abcdefghijklmnopabcdefghijklmnop');
    expect(String(ext.headers['access-control-allow-headers'])).toContain('apikey');
    const evil = await call(LICENSE_HOST, 'OPTIONS', '/rest/v1/rpc/validate_access_key', { origin: 'https://evil.example' });
    expect(evil.status).toBe(204);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
    expect((await call(LICENSE_HOST, 'GET', '/anything')).status).toBe(404);
  });

  it('keyInUrl turns true when the key travels in the query, and license requests are not in hits', async () => {
    expect(fake.license.keyInUrl).toBe(false);
    await validate('k', `?p_key=${LICENSE_FIXTURE_KEY}`);
    expect(fake.license.keyInUrl).toBe(true);
    expect(fake.hits.some((h) => h.includes('rpc'))).toBe(false);
  });
});

describe('fake marketplace', () => {
  it('without a session the create page redirects to login', async () => {
    const r = await call('www.facebook.com', 'GET', '/marketplace/create/vehicle');
    expect(r.status).toBe(302);
    expect(String(r.headers.location)).toContain('/login/');
  });

  it('with a session the create, selling, item and inbox pages are served; publish and reply record', async () => {
    const cookie = await signIn();
    const create = await call('www.facebook.com', 'GET', '/marketplace/create/vehicle', { cookie });
    expect(create.status).toBe(200);
    expect(create.body).toContain('aria-label="Next"');
    const selling = await call('www.facebook.com', 'GET', '/marketplace/you/selling', { cookie });
    expect(selling.body).toContain('No listings');
    expect((await call('www.facebook.com', 'POST', '/__fake/publish', { cookie, body: JSON.stringify({ title: '2020 Toyota Corolla' }) })).status).toBe(204);
    expect(fake.market.publishes).toEqual(['2020 Toyota Corolla']);
    expect(fake.market.listings).toHaveLength(1);
    const id = fake.market.listings[0]!.id;
    expect(id).toMatch(/^\d{15}$/);
    const after = await call('www.facebook.com', 'GET', '/marketplace/you/selling', { cookie });
    expect(after.body).toContain(`/marketplace/item/${id}/`);
    expect((await call('www.facebook.com', 'GET', `/marketplace/item/${id}/`, { cookie })).body).toContain('2020 Toyota Corolla');
    fake.market.publishMode = 'alert';
    await call('www.facebook.com', 'POST', '/__fake/publish', { cookie, body: JSON.stringify({ title: 'x' }) });
    expect(fake.market.publishes).toHaveLength(2);
    expect(fake.market.listings).toHaveLength(1);
    const inbox = await call('www.facebook.com', 'GET', '/marketplace/inbox/', { cookie });
    expect(inbox.status).toBe(200);
    expect(inbox.body).toContain('/__fake/reply');
    await call('www.facebook.com', 'POST', '/__fake/reply', { cookie, body: JSON.stringify({ text: 'hello' }) });
    expect(fake.market.replies).toEqual(['hello']);
  });

  it('a publish carrying the price and mileage boxes shows them on the selling and item pages; titles are escaped', async () => {
    const cookie = await signIn();
    fake.market.publishMode = 'success';
    fake.market.listings.length = 0;
    fake.market.publishes.length = 0;
    const title = '2021 Honda Accord <b>&"\'';
    await call('www.facebook.com', 'POST', '/__fake/publish', { cookie, body: JSON.stringify({ title, price: '$18,995', mileage: '12,345' }) });
    expect(fake.market.publishes).toEqual([title]);
    expect(fake.market.listings).toHaveLength(1);
    const l = fake.market.listings[0]!;
    expect(l).toEqual({ id: expect.stringMatching(/^\d{15}$/), title, price: 18995, mileage: 12345 });
    const selling = (await call('www.facebook.com', 'GET', '/marketplace/you/selling', { cookie })).body;
    expect(selling).toContain('$18,995');
    expect(selling).toContain('&#60;b&#62;&#38;&#34;&#39;');
    expect(selling).not.toContain('<b>');
    const item = (await call('www.facebook.com', 'GET', `/marketplace/item/${l.id}/`, { cookie })).body;
    expect(item).toContain('$18,995');
    expect(item).toContain('Driven 12,345 miles');
    expect(item).not.toContain("Seller's description");
    // no or junk boxes keep the old defaults
    await call('www.facebook.com', 'POST', '/__fake/publish', { cookie, body: JSON.stringify({ title: '2020 Toyota Corolla', price: 'call', mileage: 7 }) });
    const plain = fake.market.listings[1]!;
    expect(plain).toEqual({ id: expect.stringMatching(/^\d{15}$/), title: '2020 Toyota Corolla' });
    const plainItem = (await call('www.facebook.com', 'GET', `/marketplace/item/${plain.id}/`, { cookie })).body;
    expect(plainItem).toContain('$15,000');
    expect(plainItem).toContain('Driven 1,000 miles');
    fake.market.listings.length = 0;
    fake.market.publishes.length = 0;
  });
});

describe('fake colleague registry (the Store build)', () => {
  const rpc = (fn: string, body: Record<string, unknown>) => call(LICENSE_HOST, 'POST', `/rest/v1/rpc/${fn}`, { body: JSON.stringify(body) });
  const VIN = '1M8GDM9AXKP042788';
  const reset = () => {
    const r = fake.registry;
    r.recordFillMode = 'clear';
    r.markPostedMode = 'ok';
    r.fills.length = 0;
    r.posted.length = 0;
    r.cleared.length = 0;
    r.soldCalls = 0;
  };

  it('record_fill answers per mode and records the VIN and price, never the key', async () => {
    reset();
    const clear = await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN, p_price: 18995 });
    expect(clear.status).toBe(200);
    expect(JSON.parse(clear.body)).toEqual({ ok: true, others: [] });
    fake.registry.recordFillMode = 'collision-posted';
    const posted = JSON.parse((await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN, p_price: null })).body) as {
      ok: boolean;
      others: { rep: string; state: string; at: string }[];
    };
    expect(posted.ok).toBe(true);
    expect(posted.others).toEqual([{ rep: 'Fixture Colleague', state: 'posted', at: expect.any(String) }]);
    expect(Number.isFinite(Date.parse(posted.others[0]!.at))).toBe(true);
    fake.registry.recordFillMode = 'collision-filled';
    expect((JSON.parse((await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN, p_price: 1 })).body) as { others: { state: string }[] }).others[0]!.state).toBe('filled');
    fake.registry.recordFillMode = 'fail';
    expect((await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN, p_price: 1 })).status).toBe(500);
    expect(fake.registry.fills).toEqual([
      { vin: VIN, price: 18995 },
      { vin: VIN, price: null },
      { vin: VIN, price: 1 },
    ]);
    expect(JSON.stringify(fake.registry)).not.toContain(LICENSE_FIXTURE_KEY);
    reset();
  });

  it('mark_posted, clear_post and sold_listings answer the real shapes', async () => {
    reset();
    expect(JSON.parse((await rpc('mark_posted', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN })).body)).toBe(true);
    expect(fake.registry.posted).toEqual([VIN]);
    fake.registry.markPostedMode = 'fail';
    expect(JSON.parse((await rpc('mark_posted', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN })).body)).toBe(false);
    expect(fake.registry.posted).toEqual([VIN]);
    expect(JSON.parse((await rpc('clear_post', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN })).body)).toBe(true);
    expect(fake.registry.cleared).toEqual([VIN]);
    const sold = await rpc('sold_listings', { p_key: LICENSE_FIXTURE_KEY });
    expect(sold.status).toBe(200);
    expect(JSON.parse(sold.body)).toEqual([]);
    expect(fake.registry.soldCalls).toBe(1);
    reset();
  });

  it('a wrong or revoked key is refused the way the real functions refuse it, and nothing is recorded', async () => {
    reset();
    for (const key of ['some-wrong-key', '']) {
      expect(JSON.parse((await rpc('record_fill', { p_key: key, p_vin: VIN, p_price: 1 })).body)).toEqual({ ok: false });
      expect(JSON.parse((await rpc('mark_posted', { p_key: key, p_vin: VIN })).body)).toBe(false);
      expect(JSON.parse((await rpc('clear_post', { p_key: key, p_vin: VIN })).body)).toBe(false);
      expect((await rpc('sold_listings', { p_key: key })).status).toBe(401);
    }
    fake.license.revoked.add(LICENSE_FIXTURE_KEY);
    try {
      expect(JSON.parse((await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN, p_price: 1 })).body)).toEqual({ ok: false });
      expect(JSON.parse((await rpc('mark_posted', { p_key: LICENSE_FIXTURE_KEY, p_vin: VIN })).body)).toBe(false);
    } finally {
      fake.license.revoked.clear();
    }
    // a valid key without a VIN records nothing either
    expect(JSON.parse((await rpc('record_fill', { p_key: LICENSE_FIXTURE_KEY, p_price: 1 })).body)).toEqual({ ok: false });
    expect(fake.registry.fills).toEqual([]);
    expect(fake.registry.posted).toEqual([]);
    expect(fake.registry.cleared).toEqual([]);
    reset();
  });

  it('only POST to a known function is answered', async () => {
    expect((await call(LICENSE_HOST, 'GET', '/rest/v1/rpc/record_fill')).status).toBe(404);
    expect((await rpc('drop_everything', { p_key: LICENSE_FIXTURE_KEY })).status).toBe(404);
  });
});
