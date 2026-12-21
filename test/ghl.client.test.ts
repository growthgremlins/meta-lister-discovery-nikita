// GhlClient outcomes (task ghl-1, spec 16.4 and 18.1): T-G09 pins every classification row and every Node error class
// against the localhost fake GHL server (SIMULATED). NOT_SENT is proven per error class: DNS, refused, connect timeout
// and TLS each leave the fake's request log untouched.
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GhlClient, parseRateHeaders, type CallContext, type LimiterHook, type RateScope } from '../src/cloud/ghl/client.js';
import { AccessToken } from '../src/cloud/ghl/crypto.js';
import { READ_SCOPES, startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const ALPHA = 'locFakeAlpha01';
let fake: FakeGhl;
let sleeps: number[];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};
const client = (over: ConstructorParameters<typeof GhlClient>[0] = {}) =>
  new GhlClient({ simulatorBaseUrl: fake.url, sleep, random: () => 1, connectTimeoutMs: 1000, responseTimeoutMs: 500, ...over });
const ctx = (token = 'pit-fake-alpha-0000000001'): CallContext => ({
  locationId: ALPHA,
  tokenLocationId: ALPHA,
  token: new AccessToken(token),
  tokenKind: 'Location',
});
const e04 = { path: { locationId: ALPHA } };
const newContact = { locationId: ALPHA, firstName: 'Synthetic', lastName: 'Lead', email: 'synthetic.lead@example.test' };

beforeAll(async () => {
  fake = await startFakeGhl({ locations: twoLocations() });
  fake.addToken(ALPHA, 'pit-fake-alpha-readonly01', READ_SCOPES, 'alpha-ro');
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.clearFaults();
  sleeps = [];
});

async function closedPort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('T-G09: outcome classification', () => {
  it('OK: a parsed 2xx, with the rate headers', async () => {
    const out = await client().call('E-04', e04, ctx());
    expect(out).toMatchObject({ kind: 'OK', status: 200, attempts: 1, endpoint: 'E-04' });
    if (out.kind !== 'OK') throw new Error('unreachable');
    expect((out.body as { location: { id: string } }).location.id).toBe(ALPHA);
    expect(out.rate).toMatchObject({ burstMax: 100, intervalMs: 10_000, dailyLimit: 200_000 });
  });

  it('NOT_SENT ECONNREFUSED: nothing listens on the port', async () => {
    const port = await closedPort();
    const out = await new GhlClient({ simulatorBaseUrl: `http://127.0.0.1:${port}`, sleep }).call('E-09', { body: newContact }, ctx());
    expect(out).toMatchObject({ kind: 'NOT_SENT', code: 'ECONNREFUSED', attempts: 1 });
  });

  it('NOT_SENT ENOTFOUND: DNS fails (injected lookup), no request reaches the fake', async () => {
    const before = fake.requests.length;
    const lookup = ((_h: string, _o: unknown, cb: (err: NodeJS.ErrnoException) => void) =>
      cb(Object.assign(new Error('stub DNS: no answer'), { code: 'ENOTFOUND' }))) as never;
    const out = await client({ simulatorBaseUrl: `http://localhost:${fake.port}`, lookup }).call('E-09', { body: newContact }, ctx());
    expect(out).toMatchObject({ kind: 'NOT_SENT', code: 'ENOTFOUND' });
    expect(fake.requests.length).toBe(before);
  });

  describe('with a TCP server that never completes TLS', () => {
    let stall: NetServer;
    const held = new Set<Socket>();
    beforeAll(async () => {
      stall = createNetServer((s) => {
        held.add(s);
        s.on('error', () => undefined);
      });
      await new Promise<void>((r) => stall.listen(0, '127.0.0.1', () => r()));
    });
    afterAll(async () => {
      for (const s of held) s.destroy();
      await new Promise<void>((r) => stall.close(() => r()));
    });
    it('NOT_SENT CONNECT_TIMEOUT: no secure connection within the connect timeout', async () => {
      const port = (stall.address() as AddressInfo).port;
      const started = Date.now();
      const out = await new GhlClient({ simulatorBaseUrl: `https://127.0.0.1:${port}`, connectTimeoutMs: 300, sleep }).call(
        'E-09',
        { body: newContact },
        ctx(),
      );
      expect(out).toMatchObject({ kind: 'NOT_SENT', code: 'CONNECT_TIMEOUT' });
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });

  it('NOT_SENT on a TLS failure: https against the plain-http fake, nothing logged by the fake', async () => {
    const before = fake.requests.length;
    const out = await client({ simulatorBaseUrl: `https://127.0.0.1:${fake.port}` }).call('E-09', { body: newContact }, ctx());
    expect(out.kind).toBe('NOT_SENT');
    // Pinned (observed on Node 22, Windows): a plain-http answer to a ClientHello fails the handshake with EPROTO
    // (OpenSSL: wrong version number). Before secureConnect, so nothing was sent. OpenSSL builds that surface the
    // library error instead report ERR_SSL_WRONG_VERSION_NUMBER; both are the same TLS failure.
    expect(['EPROTO', 'ERR_SSL_WRONG_VERSION_NUMBER']).toContain((out as { code: string }).code);
    expect(fake.requests.length).toBe(before);
  });

  it('AMBIGUOUS ECONNRESET: the write was applied, then the connection was reset; never re-sent', async () => {
    fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-09' });
    const before = fake.writes({ endpoint: 'E-09' }).length;
    const out = await client().call('E-09', { body: { ...newContact, email: 'reset.after@example.test' } }, ctx());
    expect(out).toMatchObject({ kind: 'AMBIGUOUS', status: null, code: 'ECONNRESET', attempts: 1 });
    expect(fake.writes({ endpoint: 'E-09' }).length).toBe(before + 1);
    expect(fake.calls('E-09').filter((r) => r.fault === 'reset-after-apply')).toHaveLength(1);
  });

  it('AMBIGUOUS RESPONSE_TIMEOUT: connected, but no answer in time', async () => {
    fake.inject({ kind: 'hang' }, { endpoint: 'E-09' });
    const out = await client({ responseTimeoutMs: 300 }).call('E-09', { body: newContact }, ctx());
    expect(out).toMatchObject({ kind: 'AMBIGUOUS', status: null, code: 'RESPONSE_TIMEOUT' });
  });

  it.each([
    [500, 'SERVER_ERROR'],
    [502, 'SERVER_ERROR'],
    [503, 'SERVER_ERROR'],
    [409, 'HTTP_409'],
    [418, 'HTTP_418'],
    [302, 'HTTP_302'],
  ])('AMBIGUOUS on a write answered %i', async (status, code) => {
    fake.inject({ kind: 'status-after-apply', status }, { endpoint: 'E-09' });
    const out = await client().call('E-09', { body: newContact }, ctx());
    expect(out).toMatchObject({ kind: 'AMBIGUOUS', status, code, attempts: 1 });
  });

  it('AMBIGUOUS on an unparseable 2xx or a 2xx that fails expect(); never retried', async () => {
    fake.inject({ kind: 'unparseable' }, { endpoint: 'E-04' });
    expect(await client().call('E-04', e04, ctx())).toMatchObject({ kind: 'AMBIGUOUS', status: 200, code: 'UNPARSEABLE', attempts: 1 });
    const out = await client().call('E-04', e04, ctx(), { expect: (b) => typeof (b as { nope?: unknown }).nope === 'string' });
    expect(out).toMatchObject({ kind: 'AMBIGUOUS', status: 200, code: 'UNEXPECTED_SHAPE', attempts: 1 });
    expect(sleeps).toEqual([]);
  });

  it('AUTH on 401, not retried', async () => {
    const out = await client().call('E-04', e04, ctx('pit-fake-unknown-000000001'));
    expect(out).toMatchObject({ kind: 'AUTH', status: 401, attempts: 1 });
    expect((out as { messages: string[] }).messages[0]).toMatch(/Invalid token/);
  });

  it('FORBIDDEN on 403 (a read-only token on a write endpoint)', async () => {
    const out = await client().call('E-09', { body: newContact }, ctx('pit-fake-alpha-readonly01'));
    expect(out).toMatchObject({ kind: 'FORBIDDEN', status: 403, attempts: 1 });
  });

  it('NOT_FOUND on 404', async () => {
    expect(await client().call('E-08', { path: { contactId: 'nosuchcontact' } }, ctx())).toMatchObject({ kind: 'NOT_FOUND', status: 404, attempts: 1 });
  });

  it("REJECTED on 422 and 400 with GHL's messages; a Version complaint is flagged", async () => {
    const r422 = await client().call('E-07', { body: { locationId: ALPHA, pageLimit: 0 } }, ctx());
    expect(r422).toMatchObject({ kind: 'REJECTED', status: 422, versionRejected: false, attempts: 1 });
    expect((r422 as { messages: string[] }).messages).toContain('pageLimit must be between 1 and 500');
    fake.inject({ kind: 'status-before-apply', status: 400, body: { statusCode: 400, message: 'Version header was not found' } }, { endpoint: 'E-04' });
    expect(await client().call('E-04', e04, ctx())).toMatchObject({ kind: 'REJECTED', status: 400, versionRejected: true });
  });

  it('REJECTED duplicate opportunity on E-17 carries the existing id', async () => {
    const body = {
      statusCode: 400,
      message: 'Can not create duplicate opportunity for the contact.',
      code: 'OPPORTUNITY_NO_DUPLICATE',
      meta: { existingId: 'oppExisting01' },
    };
    fake.inject({ kind: 'status-before-apply', status: 400, body }, { endpoint: 'E-17' });
    const out = await client().call('E-17', { body: { locationId: ALPHA, pipelineId: 'pipeAlphaSales', contactId: 'c1', name: 'x', status: 'open' } }, ctx());
    expect(out).toMatchObject({ kind: 'REJECTED', code: 'OPPORTUNITY_NO_DUPLICATE', duplicateOf: 'oppExisting01' });
  });

  it('RATE_LIMITED on 429, with the wait taken from the headers; a write is not retried', async () => {
    fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-09' });
    const out = await client().call('E-09', { body: newContact }, ctx());
    expect(out).toMatchObject({ kind: 'RATE_LIMITED', source: 'remote', status: 429, waitMs: 10_000, attempts: 1 });
  });

  it('parses rate headers defensively', () => {
    expect(parseRateHeaders({ 'x-ratelimit-max': '100', 'x-ratelimit-remaining': 'abc', 'x-ratelimit-interval-milliseconds': '-5' })).toEqual({ burstMax: 100 });
    expect(parseRateHeaders({})).toBeNull();
  });
});

describe('read retries (spec 16.4), never for writes', () => {
  it('retries a read on 5xx and resets, then succeeds', async () => {
    fake.inject({ kind: 'status-before-apply', status: 502 }, { endpoint: 'E-04' });
    fake.inject({ kind: 'reset-before-apply' }, { endpoint: 'E-04' });
    const out = await client({ random: () => 0.5 }).call('E-04', e04, ctx());
    expect(out).toMatchObject({ kind: 'OK', attempts: 3 });
    expect(sleeps).toEqual([250, 500]); // full jitter: random * min(cap, 500 * 2^n)
  });

  it('stops after 4 retries', async () => {
    fake.inject({ kind: 'status-before-apply', status: 500 }, { endpoint: 'E-04', times: 10 });
    const out = await client({ random: () => 0 }).call('E-04', e04, ctx());
    expect(out).toMatchObject({ kind: 'AMBIGUOUS', status: 500, attempts: 5 });
  });

  it('respects the 20 s total budget', async () => {
    fake.inject({ kind: 'status-before-apply', status: 500 }, { endpoint: 'E-04', times: 10 });
    let t = 0;
    const out = await client({ now: () => t, sleep: async (ms) => void (t += ms), random: () => 1 }).call('E-04', e04, ctx());
    // Waits of 500, 1000, 2000, 4000 = 7500 fit; a 5th attempt never exists (max 4 retries).
    expect(out.attempts).toBe(5);
    fake.clearFaults();
    fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-04', times: 10 });
    t = 0;
    const limited = await client({ now: () => t, sleep: async (ms) => void (t += ms) }).call('E-04', e04, ctx());
    // 429 waits 10 s (the interval header): two waits make the 20 s budget, a third would pass it.
    expect(limited).toMatchObject({ kind: 'RATE_LIMITED', attempts: 3 });
  });

  it('retries a read on 429 after the header wait', async () => {
    fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-04' });
    const out = await client().call('E-04', e04, ctx());
    expect(out).toMatchObject({ kind: 'OK', attempts: 2 });
    expect(sleeps).toEqual([10_000]);
  });

  it('never retries a write, whatever the answer', async () => {
    fake.inject({ kind: 'status-before-apply', status: 503 }, { endpoint: 'E-09', times: 5 });
    const before = fake.calls('E-09').length;
    expect(await client().call('E-09', { body: newContact }, ctx())).toMatchObject({ kind: 'AMBIGUOUS', attempts: 1 });
    expect(fake.calls('E-09').length).toBe(before + 1);
    expect(sleeps).toEqual([]);
  });

  it('never retries a read on 4xx', async () => {
    const out = await client().call('E-04', e04, ctx('pit-fake-unknown-000000001'));
    expect(out.attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });
});

describe('limiter hook', () => {
  const scope: RateScope = { tenantId: 't', dealershipId: 'd', linkId: 'l', locationId: ALPHA, credentialId: 'c' };
  it('takes a slot before each attempt and reports whether GHL counted it', async () => {
    const seen: { counted: boolean; status: number | null }[] = [];
    const limiter: LimiterHook = {
      acquire: async () => ({ ok: true }),
      observe: async (_s, _h, counted, status) => void seen.push({ counted, status }),
    };
    fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-04' });
    await client({ limiter }).call('E-04', e04, { ...ctx(), rate: scope });
    expect(seen).toEqual([
      { counted: false, status: 429 },
      { counted: true, status: 200 },
    ]);
    const port = await closedPort();
    seen.length = 0;
    await new GhlClient({ simulatorBaseUrl: `http://127.0.0.1:${port}`, limiter, sleep }).call('E-09', { body: newContact }, { ...ctx(), rate: scope });
    expect(seen).toEqual([{ counted: false, status: null }]);
  });

  it('a local refusal is RATE_LIMITED without any I/O', async () => {
    const limiter: LimiterHook = { acquire: async () => ({ ok: false, waitMs: 1234 }), observe: async () => undefined };
    const before = fake.requests.length;
    const out = await client({ limiter }).call('E-09', { body: newContact }, { ...ctx(), rate: scope });
    expect(out).toMatchObject({ kind: 'RATE_LIMITED', source: 'local', waitMs: 1234 });
    expect(fake.requests.length).toBe(before);
  });
});

// ghl-7: the LIVE GHL Stage 1 read of 2026-11-13 found that GET /opportunities/search (E-15) under Version v3 takes
// only camelCase names; snake_case answered 422. The fake now refuses what live GHL refused, in the live message shape.
describe('E-15 query names under Version v3 (faithful to LIVE GHL, 2026-11-13)', () => {
  const lastE15 = () => fake.requests.filter((r) => r.endpoint === 'E-15').at(-1)!;

  it('camelCase {locationId, pipelineId, contactId, limit} answers 200 {opportunities, meta}', async () => {
    const out = await client().call('E-15', { query: { locationId: ALPHA, pipelineId: 'pipeAlphaSales', contactId: 'ctNone', limit: '20' } }, ctx());
    expect(out).toMatchObject({ kind: 'OK', status: 200 });
    if (out.kind !== 'OK') throw new Error('unreachable');
    expect(out.body).toMatchObject({ opportunities: [], meta: { total: 0 } });
    expect(lastE15()).toMatchObject({ version: 'v3', status: 200, query: { locationId: ALPHA, pipelineId: 'pipeAlphaSales', contactId: 'ctNone', limit: '20' } });
    expect((await client().call('E-15', { query: { locationId: ALPHA, limit: '1' } }, ctx())).kind).toBe('OK');
  });

  it('the snake_case query the code sent before ghl-7 is refused with 422 and the live message array', async () => {
    const out = await client().call('E-15', { query: { location_id: ALPHA, pipeline_id: 'pipeAlphaSales', contact_id: 'ctNone', limit: '20' } }, ctx());
    expect(out).toMatchObject({
      kind: 'REJECTED',
      status: 422,
      messages: [
        'property location_id should not exist',
        'property pipeline_id should not exist',
        'property contact_id should not exist',
        'locationId must be a string',
        'locationId should not be empty',
      ],
    });
    expect(lastE15().status).toBe(422);
  });

  it('a mixed query is refused for each snake_case name; any other unknown property is refused too', async () => {
    const mixed = await client().call('E-15', { query: { locationId: ALPHA, pipeline_id: 'pipeAlphaSales', contact_id: 'ctNone' } }, ctx());
    expect(mixed).toMatchObject({ kind: 'REJECTED', status: 422, messages: ['property pipeline_id should not exist', 'property contact_id should not exist'] });
    const other = await client().call('E-15', { query: { locationId: ALPHA, colour: 'red' } }, ctx());
    expect(other).toMatchObject({ kind: 'REJECTED', status: 422, messages: ['property colour should not exist'] });
  });

  it('a query without locationId answers 422 "locationId should not be empty"', async () => {
    const out = await client().call('E-15', { query: { pipelineId: 'pipeAlphaSales', limit: '1' } }, ctx());
    expect(out).toMatchObject({ kind: 'REJECTED', status: 422 });
    if (out.kind !== 'REJECTED') throw new Error('unreachable');
    expect(out.messages).toContain('locationId should not be empty');
  });
});
