// GHL endpoint table and host rules (task ghl-1): T-G01 and T-G02, against the localhost fake GHL server (SIMULATED).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GhlClient, resolveBaseUrl, type CallContext } from '../src/cloud/ghl/client.js';
import { AccessToken } from '../src/cloud/ghl/crypto.js';
import { buildRequest, ENDPOINTS, GHL_HOST, GHL_VERSION, GhlRefusedError, neverCalledReason, type EndpointId } from '../src/cloud/ghl/endpoints.js';
import { startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const ALPHA = 'locFakeAlpha01';
const BRAVO = 'locFakeBravo02';
let fake: FakeGhl;
let client: GhlClient;

const ctx = (over: Partial<CallContext> = {}): CallContext => ({
  locationId: ALPHA,
  tokenLocationId: ALPHA,
  token: new AccessToken('pit-fake-alpha-0000000001'),
  tokenKind: 'Location',
  ...over,
});

beforeAll(async () => {
  fake = await startFakeGhl({ locations: twoLocations() });
  client = new GhlClient({ simulatorBaseUrl: fake.url, sleep: async () => undefined });
});
afterAll(async () => {
  await fake.close();
});

describe('endpoint table', () => {
  it('covers E-04 to E-28, every row with method, path builder, Version v3, scope, effect and token kind', () => {
    const ids = Object.keys(ENDPOINTS).sort();
    expect(ids).toEqual(Array.from({ length: 25 }, (_, i) => `E-${String(i + 4).padStart(2, '0')}`));
    for (const spec of Object.values(ENDPOINTS)) {
      expect(spec.version).toBe('v3');
      expect(['GET', 'POST', 'PUT']).toContain(spec.method);
      expect(spec.scope).toMatch(/^[a-z]+(\/[A-Za-z]+)?\.(readonly|write)$/);
      expect(['read', 'write']).toContain(spec.effect);
      expect(spec.token).toBe('Location');
      // A write endpoint needs a write scope, a read endpoint a readonly one.
      expect(spec.scope.endsWith(spec.effect === 'write' ? '.write' : '.readonly')).toBe(true);
      expect(neverCalledReason(spec.method, spec.template)).toBeNull();
    }
    expect(ENDPOINTS['E-07'].effect).toBe('read'); // a POST search is a read
    // E-25 (task ghl-5): the workflow list, read only, for the live tool's precondition check.
    expect(ENDPOINTS['E-25']).toMatchObject({ method: 'GET', template: '/workflows/', scope: 'workflows.readonly', effect: 'read' });
    // E-28 (#362): the location's users, read only, for salesperson route checks.
    expect(ENDPOINTS['E-28']).toMatchObject({ method: 'GET', template: '/users/', scope: 'users.readonly', effect: 'read' });
  });

  it('builds paths only from safe ids and refuses bodies on GET', () => {
    expect(buildRequest('E-04', { path: { locationId: ALPHA } }).pathAndQuery).toBe(`/locations/${ALPHA}`);
    expect(buildRequest('E-14', { query: { locationId: ALPHA } }).pathAndQuery).toBe(`/opportunities/pipelines?locationId=${ALPHA}`);
    for (const bad of ['', '../x', 'a/b', 'a?b=1', 'x'.repeat(101), 'a%2F']) {
      expect(() => buildRequest('E-08', { path: { contactId: bad } })).toThrow(GhlRefusedError);
    }
    expect(() => buildRequest('E-08', { path: {} })).toThrow(/contactId/);
    expect(() => buildRequest('E-04', { path: { locationId: ALPHA, extra: 'x' } })).toThrow(/unexpected/);
    expect(() => buildRequest('E-04', { path: { locationId: ALPHA }, body: {} })).toThrow(/takes no body/);
    expect(() => buildRequest('E-99' as EndpointId)).toThrow(/not in the table/);
  });
});

describe('T-G01: every request carries Version v3 and a Bearer token', () => {
  it('sends Version v3 on each endpoint the fake serves', async () => {
    const before = fake.requests.length;
    await client.call('E-04', { path: { locationId: ALPHA } }, ctx());
    await client.call('E-05', { path: { locationId: ALPHA }, query: { model: 'contact' } }, ctx());
    await client.call('E-14', { query: { locationId: ALPHA } }, ctx());
    await client.call('E-19', { query: { locationId: ALPHA } }, ctx());
    await client.call('E-07', { body: { locationId: ALPHA, pageLimit: 1 } }, ctx());
    await client.call('E-25', { query: { locationId: ALPHA } }, ctx());
    const sent = fake.requests.slice(before);
    expect(sent).toHaveLength(6);
    for (const r of sent) {
      expect(r.version).toBe(GHL_VERSION);
      expect(r.tokenLabel).toBe('alpha-1'); // the Bearer token was recognised
      expect(r.status).toBe(200);
    }
  });
});

describe('T-G02: refused before any I/O', () => {
  it('never calls anything on the never-called list', () => {
    const never: [string, string][] = [
      ['POST', '/contacts/upsert'],
      ['POST', '/opportunities/upsert'],
      ['PUT', '/opportunities/abc/status'],
      ['POST', '/opportunities/pipelines'],
      ['PUT', '/opportunities/pipelines/abc'],
      ['DELETE', '/contacts/abc'],
      ['DELETE', '/opportunities/abc'],
      ['POST', '/calendars/events/block-slots'],
      // Issue #363 opens exactly POST /conversations/messages and GET /conversations/messages/{id}; the rest stays walled.
      ['GET', '/conversations/search'],
      ['POST', '/conversations/'],
      ['GET', '/conversations/abc'],
      ['GET', '/conversations/abc/messages'],
      ['PUT', '/conversations/messages/abc'],
      ['POST', '/conversations/messages/abc'],
      ['POST', '/conversations/messages/inbound'],
      ['POST', '/conversations/messages/upload'],
      ['GET', '/conversations/messages/export'],
      ['GET', '/conversations/messages/abc/status'],
      ['GET', '/conversations/messages'],
      ['POST', '/users/'],
      ['POST', '/oauth/token'],
    ];
    for (const [method, path] of never) expect(neverCalledReason(method, path), `${method} ${path}`).not.toBeNull();
  });

  it('issue #363: lets through exactly the SMS send and the message read, and E-26 only as type SMS', () => {
    expect(neverCalledReason('POST', '/conversations/messages')).toBeNull();
    expect(neverCalledReason('GET', '/conversations/messages/msgAbc123')).toBeNull();
    expect(ENDPOINTS['E-26']).toMatchObject({ method: 'POST', template: '/conversations/messages', scope: 'conversations/message.write', effect: 'write' });
    expect(ENDPOINTS['E-27']).toMatchObject({ method: 'GET', template: '/conversations/messages/{messageId}', scope: 'conversations/message.readonly', effect: 'read' });
    expect(buildRequest('E-26', { body: { type: 'SMS', contactId: 'ctc1', message: 'x' } }).pathAndQuery).toBe('/conversations/messages');
    expect(buildRequest('E-27', { path: { messageId: 'msgAbc123' } }).pathAndQuery).toBe('/conversations/messages/msgAbc123');
    for (const type of ['Email', 'WhatsApp', 'GMB', 'IG', 'FB', 'Live_Chat', 'Custom', 'sms', undefined]) {
      expect(() => buildRequest('E-26', { body: { ...(type ? { type } : {}), contactId: 'ctc1', message: 'x' } }), String(type)).toThrow(/only type SMS/);
    }
    expect(() => buildRequest('E-27', { path: { messageId: 'export' } })).toThrow(/never called/);
  });

  it('refuses every host but the GHL host, and a simulator only on loopback with no path, query or userinfo', () => {
    expect(resolveBaseUrl().toString()).toBe(`https://${GHL_HOST}/`);
    for (const bad of [
      'https://example.com',
      'https://services.leadconnectorhq.com.evil.test',
      'http://10.0.0.5:8080',
      'http://169.254.169.254',
      'ftp://127.0.0.1:21',
      'http://127.0.0.1:1234/prefix',
      'http://127.0.0.1:1234/?x=1',
      'http://user:pw@127.0.0.1:1234',
      'not a url',
    ]) {
      expect(() => new GhlClient({ simulatorBaseUrl: bad }), bad).toThrow(GhlRefusedError);
    }
    expect(new GhlClient({ simulatorBaseUrl: 'http://localhost:1234' }).live).toBe(false);
    expect(new GhlClient().live).toBe(true);
  });

  it('refuses a Company token, a foreign location and a token of another location, with 0 requests to the fake', async () => {
    const before = fake.requests.length;
    const refusals: [Promise<unknown>, string][] = [
      [client.call('E-04', { path: { locationId: ALPHA } }, ctx({ tokenKind: 'Company' })), 'TOKEN_KIND'],
      [client.call('E-04', { path: { locationId: BRAVO } }, ctx()), 'LOCATION_MISMATCH'],
      [client.call('E-14', { query: { locationId: BRAVO } }, ctx()), 'LOCATION_MISMATCH'],
      [client.call('E-07', { body: { locationId: BRAVO, pageLimit: 1 } }, ctx()), 'LOCATION_MISMATCH'],
      [client.call('E-09', { body: { location_id: BRAVO } }, ctx()), 'LOCATION_MISMATCH'],
      // T-G03-style: link A's location with location B's credential.
      [client.call('E-04', { path: { locationId: ALPHA } }, ctx({ tokenLocationId: BRAVO })), 'LOCATION_MISMATCH'],
      [client.call('E-08', { path: { contactId: '../oauth' } }, ctx()), 'BAD_PATH_PARAM'],
      [client.call('E-99' as EndpointId, {}, ctx()), 'UNKNOWN_ENDPOINT'],
    ];
    for (const [p, code] of refusals) await expect(p).rejects.toMatchObject({ name: 'GhlRefusedError', code });
    expect(fake.requests.length).toBe(before);
  });
});
