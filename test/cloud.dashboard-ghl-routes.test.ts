// SIMULATED, fake GHL only (issue #362, D53). The "Salespeople and calendars" section of the dealership's GHL page:
// each account with its state, posting switch, salesperson, calendar, appointment length, masked notification phone,
// consent, and whether real buyers are admitted (with the reason); a form in dealership words with the calendars and
// users GHL lists (plain id fields when it cannot); and turning a route off. The header shows the two D66 switches.
// Nothing talks to Facebook or the real GHL host.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { silentLogger } from '../src/shared/log.js';
import { CookieClient } from './helpers/http-client.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
let server: CloudServer;
let d: Dealer;
const who = {
  platform: { email: 'ops@dreidas.test', password: 'admin-pass-1' },
  operator: { email: 'routes-operator@synthetic.test', password: 'synthetic-pass-r1' },
};

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}
interface Session {
  csrf: string;
  get(path: string): Promise<{ status: number; body: string; headers: Headers }>;
  post(path: string, fields: Record<string, string>): Promise<{ status: number; body: string; headers: Headers }>;
}
async function signIn(user: { email: string; password: string }): Promise<Session> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: user.email, password: user.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff')!;
  const wrap = async (r: Response) => ({ status: r.status, body: await r.text(), headers: r.headers });
  return { csrf: csrfToken(h.t.cloud, token), get: async (p) => wrap(await client.request(p)), post: async (p, f) => wrap(await client.postForm(p, f)) };
}
let admin: Session;
let operator: Session;

beforeAll(async () => {
  h = await openCrmHarness();
  server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  await createStaffUser(h.t.cloud, { tenantId: h.t.tenantId, email: who.operator.email, role: 'operator', password: who.operator.password });
  d = await h.dealer('Synthetic Route Motors');
  await h.link(d, { loc: ALPHA });
  await h.db.query("UPDATE accounts SET display_name = 'Founder B Marketplace' WHERE account_id = $1", [d.facebookAccountId]);
  h.fake.addUser(ALPHA, { id: 'usrFounderBDash01', name: 'Founder B' });
  h.fake.addCalendar(ALPHA, { id: 'calFounderBDash01', name: 'Founder B Test Drives', teamMembers: [{ userId: 'usrFounderBDash01' }] });
  admin = await signIn(who.platform);
  operator = await signIn(who.operator);
}, 60_000);
afterEach(async () => {
  delete h.t.cloud.ghl!.pilotLeads;
  delete h.t.cloud.ghl!.assistantRealWrites;
  await setFacebookPostingList(h.t.cloud, []);
});
afterAll(async () => {
  await server?.close();
  await h?.close();
});

const page = () => `/admin/ghl/${d.dealershipId}`;
const formPage = () => `/admin/ghl/${d.dealershipId}/salespeople/${d.facebookAccountId}`;
const routeRow = () => h.db.one<{ enabled: boolean; salesperson_name: string; notify_phone_e164: string | null }>('SELECT enabled, salesperson_name, notify_phone_e164 FROM ghl_salesperson_routes WHERE account_id = $1', [d.facebookAccountId]);
/** The table row of one account: from its name to the end of the row. */
const rowOf = (body: string, name: string) => {
  const at = body.indexOf(name, body.indexOf('<h2>Salespeople and calendars</h2>'));
  return at < 0 ? '' : body.slice(at, body.indexOf('</tr>', at));
};

describe('the GHL page shows the D66 switches instead of a fixed testmarket badge', () => {
  it('both off by default; both on when the cloud started with them', async () => {
    let body = (await admin.get(page())).body;
    expect(body).not.toContain('Testmarket only');
    expect(body).toContain('Real buyers into GHL: off');
    expect(body).toContain('Assistant books real buyers: off');
    h.t.cloud.ghl!.pilotLeads = true;
    h.t.cloud.ghl!.assistantRealWrites = true;
    body = (await admin.get(page())).body;
    expect(body).toContain('Real buyers into GHL: on');
    expect(body).toContain('Assistant books real buyers: on');
  });
});

describe('Salespeople and calendars: set, shown and turned off through the page', () => {
  it('an account without a salesperson calendar: not set, not admitted, with the reason', async () => {
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId]);
    const body = (await admin.get(page())).body;
    expect(body).toContain('<h2>Salespeople and calendars</h2>');
    const row = rowOf(body, 'Founder B Marketplace');
    expect(row).toContain('Not set');
    expect(row).toContain('Posting on');
    expect(row).toContain('No: no salesperson calendar is set');
    expect(row).toContain(`href="${formPage()}"`);
  });

  it('the form offers the calendars and users GHL lists, in dealership words', async () => {
    const res = await admin.get(formPage());
    expect(res.status).toBe(200);
    expect(res.body).toContain('Founder B Marketplace');
    expect(res.body).toMatch(/<option value="calFounderBDash01"[^>]*>Founder B Test Drives<\/option>/);
    expect(res.body).toMatch(/<option value="usrFounderBDash01"[^>]*>Founder B<\/option>/);
    for (const words of ["Salesperson's name", 'Calendar in GHL', 'Salesperson in GHL', 'Appointment length (minutes)', 'Mobile number for booking texts']) {
      expect(res.body).toContain(words);
    }
  });

  it('saving shows the salesperson, calendar, length, masked phone and consent; admitted with posting on', async () => {
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId]);
    const res = await admin.post(formPage(), {
      csrf: admin.csrf,
      salesperson_name: 'Founder B',
      calendar_id: 'calFounderBDash01',
      ghl_user_id: 'usrFounderBDash01',
      appointment_minutes: '45',
      notify_phone: '+1 (512) 555-0142',
      notify_consent: 'yes',
    });
    expect(res.status).toBe(303);
    expect(await routeRow()).toMatchObject({ enabled: true, salesperson_name: 'Founder B', notify_phone_e164: '+15125550142' });
    const body = (await admin.get(page())).body;
    const row = rowOf(body, 'Founder B Marketplace');
    for (const text of ['Founder B', 'calFounderBDash01', '45 minutes', '•••0142', 'Consent: yes', 'Yes: real buyers are synced and booked on this calendar']) expect(row).toContain(text);
    expect(body).not.toContain('5125550142');

    // Posting off for the account: no longer admitted, and the page says why.
    await setFacebookPostingList(h.t.cloud, []);
    expect(rowOf((await admin.get(page())).body, 'Founder B Marketplace')).toContain('No: posting is switched off for this account');
  });

  it('a bad entry is refused in plain words, naming the field, with no change', async () => {
    const before = await routeRow();
    const res = await admin.post(formPage(), { csrf: admin.csrf, salesperson_name: 'Founder B', calendar_id: 'calFounderBDash01', appointment_minutes: '2' });
    expect(res.status).toBe(400);
    expect(res.body).toContain('Appointment length');
    expect(await routeRow()).toEqual(before);
  });

  it('turning it off keeps it on record, not used; turning it on again restores it', async () => {
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId]);
    const off = await admin.post(`${formPage()}/disable`, { csrf: admin.csrf });
    expect(off.status).toBe(303);
    expect((await routeRow())!.enabled).toBe(false);
    const row = rowOf((await admin.get(page())).body, 'Founder B Marketplace');
    expect(row).toContain('Turned off');
    expect(row).toContain('No: its salesperson calendar is turned off');
    expect((await admin.post(`${formPage()}/enable`, { csrf: admin.csrf })).status).toBe(303);
    expect((await routeRow())!.enabled).toBe(true);
  });

  it('an operator sees the section but no form or buttons, and is refused with no change', async () => {
    const body = (await operator.get(page())).body;
    expect(body).toContain('<h2>Salespeople and calendars</h2>');
    expect(body).not.toContain(`href="${formPage()}"`);
    expect(body).not.toContain(`${formPage()}/disable`);
    const before = await routeRow();
    expect((await operator.post(`${formPage()}/disable`, { csrf: operator.csrf })).status).toBe(403);
    expect((await operator.post(formPage(), { csrf: operator.csrf, salesperson_name: 'X', calendar_id: 'calFounderBDash01' })).status).toBe(403);
    expect(await routeRow()).toEqual(before);
  });
});
