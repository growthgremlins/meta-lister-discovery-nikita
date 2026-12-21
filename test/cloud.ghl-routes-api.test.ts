// SIMULATED, fake GHL only (issue #362). The admin API for salesperson routes: list, create or update, turn off and on.
// Tenant-checked like the rest of ghl-api.ts: another tenant's admin gets 404, an operator may list but not change,
// and no response carries the full notification phone (masked to its last 4 digits).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
let server: CloudServer;
let d: Dealer;
let linkId: string;
const tok = { admin: '', operator: '', foreign: '' };
const responses: string[] = [];

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(server.url + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  responses.push(text);
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return ((await res.json()) as { token: string }).token;
}

beforeAll(async () => {
  h = await openCrmHarness();
  server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const other = await h.tenant('Synthetic Routes Tenant B');
  await createStaffUser(h.t.cloud, { tenantId: h.t.tenantId, email: 'routes-api-op@synthetic.test', role: 'operator', password: 'synthetic-pass-ro1' });
  await createStaffUser(h.t.cloud, { tenantId: other.tenantId, email: 'routes-api-b@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-rb1' });
  d = await h.dealer('Synthetic Routes API Motors');
  linkId = (await h.link(d, { loc: ALPHA })).link_id;
  tok.admin = await login('ops@dreidas.test', 'admin-pass-1');
  tok.operator = await login('routes-api-op@synthetic.test', 'synthetic-pass-ro1');
  tok.foreign = await login('routes-api-b@synthetic.test', 'synthetic-pass-rb1');
}, 60_000);
afterAll(async () => {
  await server?.close();
  await h?.close();
});

const routes = () => `/v1/admin/ghl/links/${linkId}/salesperson-routes`;
const one = () => `${routes()}/${d.facebookAccountId}`;
const PHONE = '+15125550177';

describe('the salesperson route API', () => {
  it('creates, updates, lists, turns off and on; the phone is masked everywhere', async () => {
    const created = await call('PUT', one(), tok.admin, {
      salesperson_name: 'Founder B',
      calendar_id: 'calApiRoute01',
      ghl_user_id: 'usrApiRoute01',
      appointment_minutes: 45,
      notify_phone_e164: PHONE,
      notify_consent: true,
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ account_id: d.facebookAccountId, salesperson_name: 'Founder B', calendar_id: 'calApiRoute01', appointment_minutes: 45, notify_phone: '•••0177', notify_consent: true, enabled: true });
    expect(created.body).not.toHaveProperty('notify_phone_e164');

    const updated = await call('PUT', one(), tok.admin, { salesperson_name: 'Founder B J.', calendar_id: 'calApiRoute02', ghl_user_id: 'usrApiRoute01', notify_phone_e164: PHONE, notify_consent: true });
    expect(updated.body).toMatchObject({ salesperson_name: 'Founder B J.', calendar_id: 'calApiRoute02', appointment_minutes: 30, notify_consent: true });

    const listed = await call('GET', routes(), tok.operator);
    expect(listed.status).toBe(200);
    expect(listed.body.routes).toEqual([expect.objectContaining({ account_id: d.facebookAccountId, calendar_id: 'calApiRoute02', notify_phone: '•••0177' })]);

    const off = await call('POST', `${one()}/disable`, tok.admin, {});
    expect(off).toMatchObject({ status: 200, body: { enabled: false } });
    const on = await call('POST', `${one()}/enable`, tok.admin, {});
    expect(on).toMatchObject({ status: 200, body: { enabled: true } });
    expect(responses.join('\n')).not.toContain('5125550177');
  });

  it('refuses a bad body (400, naming the field), an operator (403) and another tenant (404), with no change', async () => {
    const before = await h.db.query('SELECT * FROM ghl_salesperson_routes WHERE link_id = $1', [linkId]);
    const bad = await call('PUT', one(), tok.admin, { salesperson_name: 'X', calendar_id: 'calApiRoute01', appointment_minutes: 1000 });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('appointment_minutes');
    expect((await call('PUT', one(), tok.admin, { salesperson_name: 'X', calendar_id: 'calApiRoute01', extra: 1 })).status).toBe(400);
    expect((await call('PUT', one(), tok.operator, { salesperson_name: 'X', calendar_id: 'calApiRoute01' })).status).toBe(403);
    expect((await call('POST', `${one()}/disable`, tok.operator, {})).status).toBe(403);
    expect((await call('GET', routes(), tok.foreign)).status).toBe(404);
    expect((await call('PUT', one(), tok.foreign, { salesperson_name: 'X', calendar_id: 'calApiRoute01' })).status).toBe(404);
    expect((await call('POST', `${one()}/disable`, tok.foreign, {})).status).toBe(404);
    expect(await h.db.query('SELECT * FROM ghl_salesperson_routes WHERE link_id = $1', [linkId])).toEqual(before);
  });

  it('a PUT without enabled keeps a turned-off route off; only enabled true (or the enable button) turns it on', async () => {
    const body = { salesperson_name: 'Founder B', calendar_id: 'calApiRoute03', ghl_user_id: 'usrApiRoute01' };
    expect((await call('PUT', one(), tok.admin, body)).body).toMatchObject({ enabled: true });
    expect((await call('POST', `${one()}/disable`, tok.admin, {})).body).toMatchObject({ enabled: false });
    const edited = await call('PUT', one(), tok.admin, { ...body, appointment_minutes: 45 });
    expect(edited).toMatchObject({ status: 200, body: { appointment_minutes: 45, enabled: false } });
    const turnedOn = await call('PUT', one(), tok.admin, { ...body, enabled: true });
    expect(turnedOn.body).toMatchObject({ enabled: true });
    const turnedOff = await call('PUT', one(), tok.admin, { ...body, enabled: false });
    expect(turnedOff.body).toMatchObject({ enabled: false });
  });
});
