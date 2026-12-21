import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import {
  addFacebookGroup,
  listFacebookGroups,
  removeFacebookGroup,
  renameFacebookGroup,
} from '../src/cloud/services/facebook-groups.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { parseFacebookGroupUrl } from '../src/shared/protocol.js';
import { sql as facebookGroupsMigration } from '../src/cloud/migrations/0032_facebook_groups.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';

/*
 * The dealership Facebook group list (task pil-phase1-saves-groups-cloud, D49). SIMULATED: the groups are rows in the
 * test database; nothing talks to Facebook, the G10 or cloudhost. Results are testmarket only.
 */

const PASSWORD = 'groups-pass-SECRET-1';
let t: TestCloud;
let server: CloudServer;
let tenantAdmin: StaffPrincipal;
let operator: StaffPrincipal;
let otherAdmin: StaffPrincipal;
let dealershipCounter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@groups.test', role: 'tenant_admin', password: PASSWORD }));
  operator = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op@groups.test', role: 'operator', password: PASSWORD }));
  const other = await createTenant(t.cloud, 'Other Groups Tenant');
  otherAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: other['tenant_id'], email: 'owner@other-groups.test', role: 'tenant_admin', password: PASSWORD }));
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t.close();
});

const freshDealership = async () => String((await createDealership(t.cloud, t.tenantId, `Groups Dealer ${++dealershipCounter}`))['dealership_id']);
const refused = (status: number, code: string) => expect.objectContaining({ status, code });
const auditsOf = async (action: string, target: string) =>
  (await t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2 ORDER BY at, audit_id', [action, target])) as Row[];

describe('the group url rule', () => {
  it('accepts https://www.facebook.com/groups/<id or slug> and returns it canonical', () => {
    expect(parseFacebookGroupUrl('https://www.facebook.com/groups/123456789012345')).toEqual({
      key: '123456789012345',
      url: 'https://www.facebook.com/groups/123456789012345',
    });
    expect(parseFacebookGroupUrl('https://www.facebook.com/groups/austin.cars-for_sale/')).toEqual({
      key: 'austin.cars-for_sale',
      url: 'https://www.facebook.com/groups/austin.cars-for_sale',
    });
    expect(parseFacebookGroupUrl('  https://www.facebook.com/groups/AustinCars  ')).toEqual({ key: 'AustinCars', url: 'https://www.facebook.com/groups/AustinCars' });
  });

  it('refuses every other shape', () => {
    for (const bad of [
      '',
      'http://www.facebook.com/groups/123',
      'https://facebook.com/groups/123',
      'https://m.facebook.com/groups/123',
      'https://www.facebook.com.evil.test/groups/123',
      'https://www.facebook.com/groups/',
      'https://www.facebook.com/groups/123/posts/456',
      'https://www.facebook.com/groups/123?ref=share',
      'https://www.facebook.com/groups/123#about',
      'https://www.facebook.com/marketplace/item/123',
      'https://user:pw@www.facebook.com/groups/123',
      'https://www.facebook.com:8443/groups/123',
      'https://www.facebook.com/groups/<script>',
      'https://www.facebook.com/groups/.hidden',
      `https://www.facebook.com/groups/${'a'.repeat(101)}`,
      'javascript:alert(1)',
    ]) {
      expect(parseFacebookGroupUrl(bad), bad).toBeNull();
    }
  });
});

describe('the group service', () => {
  it('a tenant admin adds, renames and removes a group; each change is audited without a secret', async () => {
    const dealershipId = await freshDealership();
    const added = await addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/austincars/', name: 'Austin Cars' });
    expect(added).toMatchObject({
      dealership_id: dealershipId,
      tenant_id: t.tenantId,
      url: 'https://www.facebook.com/groups/austincars',
      group_key: 'austincars',
      name: 'Austin Cars',
      added_by: tenantAdmin.userId,
      active: true,
    });
    expect(added.group_id).toMatch(/^fbg_/);
    expect(typeof added.added_at).toBe('string');
    expect((await auditsOf('FACEBOOK_GROUP_ADDED', added.group_id))[0]).toMatchObject({
      actor_type: 'staff',
      actor_id: tenantAdmin.userId,
      data: { dealership_id: dealershipId, url: 'https://www.facebook.com/groups/austincars', name: 'Austin Cars' },
    });

    const renamed = await renameFacebookGroup(t.cloud, tenantAdmin, added.group_id, { name: '  Austin Car Deals  ' });
    expect(renamed).toMatchObject({ group_id: added.group_id, name: 'Austin Car Deals', active: true });
    expect((await auditsOf('FACEBOOK_GROUP_RENAMED', added.group_id))[0]).toMatchObject({ data: { before: 'Austin Cars', after: 'Austin Car Deals' } });
    expect(await renameFacebookGroup(t.cloud, tenantAdmin, added.group_id, { name: null })).toMatchObject({ name: null });

    const removed = await removeFacebookGroup(t.cloud, tenantAdmin, added.group_id);
    expect(removed).toMatchObject({ group_id: added.group_id, active: false });
    expect(await auditsOf('FACEBOOK_GROUP_REMOVED', added.group_id)).toHaveLength(1);
    // Removing again changes nothing and writes no second entry.
    await removeFacebookGroup(t.cloud, tenantAdmin, added.group_id);
    expect(await auditsOf('FACEBOOK_GROUP_REMOVED', added.group_id)).toHaveLength(1);

    const list = await listFacebookGroups(t.cloud, operator, dealershipId);
    expect(list.map((g) => [g.group_id, g.active])).toEqual([[added.group_id, false]]);
  });

  it('a platform admin may change groups; an operator may only read', async () => {
    const dealershipId = await freshDealership();
    const added = await addFacebookGroup(t.cloud, t.admin, dealershipId, { url: 'https://www.facebook.com/groups/9988776655' });
    expect(added).toMatchObject({ name: null, added_by: t.admin.userId });
    await expect(addFacebookGroup(t.cloud, operator, dealershipId, { url: 'https://www.facebook.com/groups/other' })).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    await expect(renameFacebookGroup(t.cloud, operator, added.group_id, { name: 'x y' })).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    await expect(removeFacebookGroup(t.cloud, operator, added.group_id)).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    expect((await listFacebookGroups(t.cloud, operator, dealershipId)).map((g) => g.group_id)).toEqual([added.group_id]);
  });

  it('validates the url and the name, refuses an active duplicate and re-activates a removed group', async () => {
    const dealershipId = await freshDealership();
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://m.facebook.com/groups/cars' })).rejects.toEqual(refused(400, 'BAD_GROUP_URL'));
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 42 })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/cars', extra: 1 })).rejects.toEqual(
      refused(400, 'INVALID_INPUT'),
    );
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/cars', name: 'x'.repeat(121) })).rejects.toEqual(
      refused(400, 'INVALID_INPUT'),
    );
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/cars', name: 'bad\u0000name' })).rejects.toEqual(
      refused(400, 'BAD_GROUP_NAME'),
    );

    const first = await addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/Cars' });
    await expect(addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/cars/' })).rejects.toEqual(
      refused(409, 'GROUP_ALREADY_LISTED'),
    );
    // Another dealership may list the same group.
    const elsewhere = await addFacebookGroup(t.cloud, tenantAdmin, await freshDealership(), { url: 'https://www.facebook.com/groups/cars' });
    expect(elsewhere.group_id).not.toBe(first.group_id);

    await removeFacebookGroup(t.cloud, tenantAdmin, first.group_id);
    const again = await addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/cars', name: 'Cars Again' });
    expect(again).toMatchObject({ group_id: first.group_id, active: true, name: 'Cars Again' });
    expect(await auditsOf('FACEBOOK_GROUP_ADDED', first.group_id)).toHaveLength(2);
  });

  it('another tenant gets NOT_FOUND for every call, and an unknown group or dealership is NOT_FOUND', async () => {
    const dealershipId = await freshDealership();
    const group = await addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: 'https://www.facebook.com/groups/private.cars' });
    await expect(listFacebookGroups(t.cloud, otherAdmin, dealershipId)).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(addFacebookGroup(t.cloud, otherAdmin, dealershipId, { url: 'https://www.facebook.com/groups/x1' })).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(renameFacebookGroup(t.cloud, otherAdmin, group.group_id, { name: 'Mine' })).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(removeFacebookGroup(t.cloud, otherAdmin, group.group_id)).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(removeFacebookGroup(t.cloud, tenantAdmin, 'fbg_missing')).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(listFacebookGroups(t.cloud, tenantAdmin, 'dlr_missing')).rejects.toEqual(refused(404, 'NOT_FOUND'));
    expect((await listFacebookGroups(t.cloud, tenantAdmin, dealershipId))[0]).toMatchObject({ active: true, name: null });
  });
});

describe('the admin JSON API', () => {
  const login = async (email: string, password = PASSWORD) => {
    const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    expect(res.status).toBe(200);
    return String(((await res.json()) as { token: string }).token);
  };
  const call = (token: string, method: 'GET' | 'POST' | 'PATCH', pathname: string, body?: unknown) =>
    fetch(`${server.url}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const groupsPath = (dealershipId: string) => `/v1/admin/dealerships/${encodeURIComponent(dealershipId)}/facebook-groups`;

  it('mirrors the service: admins change, an operator reads, another tenant gets 404 NOT_FOUND', async () => {
    const dealershipId = await freshDealership();
    const admin = await login('ops@dreidas.test', 'admin-pass-1');
    const created = await call(admin, 'POST', groupsPath(dealershipId), { url: 'https://www.facebook.com/groups/api.cars', name: 'API Cars' });
    expect(created.status).toBe(201);
    const group = (await created.json()) as { group_id: string };
    expect(group).toMatchObject({ url: 'https://www.facebook.com/groups/api.cars', name: 'API Cars', active: true });

    const bad = await call(admin, 'POST', groupsPath(dealershipId), { url: 'https://www.facebook.com/groups/api.cars?x=1' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'BAD_GROUP_URL' });

    const owner = await login('owner@groups.test');
    const renamed = await call(owner, 'PATCH', `${groupsPath(dealershipId)}/${group.group_id}`, { name: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ name: 'Renamed' });

    const op = await login('op@groups.test');
    const read = await call(op, 'GET', groupsPath(dealershipId));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ groups: [{ group_id: group.group_id, name: 'Renamed', active: true }] });
    const opAdd = await call(op, 'POST', groupsPath(dealershipId), { url: 'https://www.facebook.com/groups/op.cars' });
    expect(opAdd.status).toBe(403);
    expect(await opAdd.json()).toMatchObject({ error: 'ADMIN_ONLY' });

    const other = await login('owner@other-groups.test');
    for (const [method, pathname, body] of [
      ['GET', groupsPath(dealershipId), undefined],
      ['POST', groupsPath(dealershipId), { url: 'https://www.facebook.com/groups/mine' }],
      ['PATCH', `${groupsPath(dealershipId)}/${group.group_id}`, { name: 'Mine' }],
      ['POST', `${groupsPath(dealershipId)}/${group.group_id}/remove`, undefined],
    ] as const) {
      const res = await call(other, method, pathname, body);
      expect(res.status, `${method} ${pathname}`).toBe(404);
      expect(await res.json()).toMatchObject({ error: 'NOT_FOUND' });
    }

    // A group id under another dealership's path is not found either.
    const otherDealership = await freshDealership();
    expect((await call(admin, 'POST', `${groupsPath(otherDealership)}/${group.group_id}/remove`)).status).toBe(404);

    const removed = await call(owner, 'POST', `${groupsPath(dealershipId)}/${group.group_id}/remove`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ group_id: group.group_id, active: false });
  });
});

describe('migration 0032_facebook_groups text', () => {
  it('keeps the full group address CHECK, spelled out in the generated SQL', () => {
    expect(facebookGroupsMigration).toContain("url            text NOT NULL CHECK (url = 'https://www.facebook.com/groups/' || group_key),");
    expect(facebookGroupsMigration).toContain("group_key      text NOT NULL CHECK (group_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),");
  });
});
