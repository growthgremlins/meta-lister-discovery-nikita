// SIMULATED, fake GHL only (issue #362). verifyLink checks every enabled salesperson route: the calendar exists and is
// active, the route's GHL user exists in the location and is a team member of the calendar, and the calendar's
// timezone (when GHL reports one) is the location's. Each failing route opens one GHL_ROUTE_INVALID item naming the
// salesperson and the account; a later clean verification resolves it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSalespersonRoute, setSalespersonRouteEnabled } from '../src/cloud/ghl/routes.js';
import { verifyLink } from '../src/cloud/ghl/verify.js';
import { ALPHA, openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterAll(async () => {
  await h?.close();
});

let seq = 0;
const openRouteItems = (linkId: string) =>
  h.db.query<{ summary: string; details: Record<string, unknown> }>(
    "SELECT summary, details FROM ghl_attention WHERE link_id = $1 AND kind = 'GHL_ROUTE_INVALID' AND resolved_at IS NULL ORDER BY opened_at",
    [linkId],
  );

async function setup() {
  const d = await h.dealer();
  const link = await h.link(d, { loc: ALPHA });
  const n = String(++seq).padStart(3, '0');
  const ids = { cal: `calRoute${n}`, user: `usrSeller${n}`, other: `usrOther${n}` };
  h.fake.addUser(ALPHA, { id: ids.user, name: 'Founder B' });
  h.fake.addUser(ALPHA, { id: ids.other, name: 'Someone Else' });
  h.fake.addCalendar(ALPHA, { id: ids.cal, name: `Founder B ${n}`, teamMembers: [{ userId: ids.user }] });
  return { d, link, ...ids };
}

const set = (linkId: string, accountId: string, calendar_id: string, ghl_user_id: string | null) =>
  setSalespersonRoute(h.t.cloud, h.t.admin, linkId, accountId, { salesperson_name: 'Founder B', calendar_id, ghl_user_id });

describe('verifyLink checks each enabled salesperson route', () => {
  it('a correct route passes: no problem and no route item; the report lists users by id and name only', async () => {
    const s = await setup();
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, s.user);
    const report = await verifyLink(h.t.cloud, h.t.admin, s.link.link_id);
    expect(report.routes).toEqual([
      expect.objectContaining({ account_id: s.d.facebookAccountId, salesperson_name: 'Founder B', calendar_id: s.cal, ghl_user_id: s.user, problems: [] }),
    ]);
    expect(report.users).toEqual(expect.arrayContaining([{ id: s.user, name: 'Founder B' }]));
    expect(await openRouteItems(s.link.link_id)).toEqual([]);
  });

  it('a user who is not a team member of the calendar fails, with one GHL_ROUTE_INVALID item naming the salesperson and the account', async () => {
    const s = await setup();
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, s.other);
    const report = await verifyLink(h.t.cloud, h.t.admin, s.link.link_id);
    expect(report.routes![0]!.problems).toEqual(['USER_NOT_TEAM_MEMBER']);
    await verifyLink(h.t.cloud, h.t.admin, s.link.link_id);
    const items = await openRouteItems(s.link.link_id);
    expect(items).toHaveLength(1);
    expect(items[0]!.summary).toContain('Founder B');
    expect(items[0]!.details).toMatchObject({ account_id: s.d.facebookAccountId, problems: ['USER_NOT_TEAM_MEMBER'] });

    // Fixed: the next verification resolves the item.
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, s.user);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual([]);
    expect(await openRouteItems(s.link.link_id)).toEqual([]);
  });

  it('names every other failure: unknown user, no user, missing calendar, inactive calendar, another timezone', async () => {
    const s = await setup();
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, 'usrGhost999');
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual(['USER_NOT_IN_LOCATION', 'USER_NOT_TEAM_MEMBER']);
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, null);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual(['NO_GHL_USER']);
    await set(s.link.link_id, s.d.facebookAccountId, 'calNowhere999', s.user);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual(['CALENDAR_NOT_FOUND']);
    h.fake.addCalendar(ALPHA, { id: `${s.cal}Off`, name: 'Off', teamMembers: [{ userId: s.user }], isActive: false });
    await set(s.link.link_id, s.d.facebookAccountId, `${s.cal}Off`, s.user);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual(['CALENDAR_INACTIVE']);
    h.fake.addCalendar(ALPHA, { id: `${s.cal}Ny`, name: 'NY', teamMembers: [{ userId: s.user }], timezone: 'America/New_York' });
    await set(s.link.link_id, s.d.facebookAccountId, `${s.cal}Ny`, s.user);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes![0]!.problems).toEqual(['CALENDAR_TIMEZONE_MISMATCH']);
    expect(await openRouteItems(s.link.link_id)).toHaveLength(1);
  });

  it('a disabled route is not checked, and its open item is resolved', async () => {
    const s = await setup();
    await set(s.link.link_id, s.d.facebookAccountId, s.cal, s.other);
    await verifyLink(h.t.cloud, h.t.admin, s.link.link_id);
    expect(await openRouteItems(s.link.link_id)).toHaveLength(1);
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, false);
    expect((await verifyLink(h.t.cloud, h.t.admin, s.link.link_id)).routes).toEqual([]);
    expect(await openRouteItems(s.link.link_id)).toEqual([]);
  });
});
