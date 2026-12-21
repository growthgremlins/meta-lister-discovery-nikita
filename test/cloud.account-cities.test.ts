import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { accountTarget, createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { getAccountCities, MAX_CITIES_PER_ACCOUNT, setAccountCities } from '../src/cloud/services/account-locations.js';
import { previewListingWork, requestListingCreate } from '../src/cloud/services/jobs.js';
import { approvePilotWork } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle } from '../src/cloud/services/pilot-policy.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { buildListingPackage } from '../src/cloud/services/vehicles.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import { HttpError } from '../src/shared/http.js';
import { silentLogger } from '../src/shared/log.js';
import type { ListingPackage } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * Cities per account (task cty-1-account-cities, D46). Admins keep a list of allowed cities per salesperson account;
 * each new CREATE_LISTING of that account takes the next active city in rotation into the optional ListingPackage
 * field `location`, and the pilot preview shows it inside the approved sha. An account without cities is unchanged.
 * SIMULATED: the accounts are rows in a PGlite test database; nothing talks to Facebook, the G10 or cloudhost. The
 * only server is the cloud on 127.0.0.1 port 0. Results are testmarket only.
 */

const PASSWORD = 'fixture-staff-password-1';

let t: TestCloud;
let server: CloudServer;
let device: DevicePrincipal;
let owner: StaffPrincipal; // tenant_admin
let operator: StaffPrincipal;
let staffCounter = 0;
const ownerLogin = { email: '', password: PASSWORD };
const operatorLogin = { email: '', password: PASSWORD };

async function staffOf(role: 'tenant_admin' | 'operator') {
  const email = `cities${++staffCounter}@cities.test`;
  const user = await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role, password: PASSWORD });
  return { email, principal: principalForUser(user) };
}

async function newAccount(): Promise<string> {
  return String((await addTestAccount(t, (await pairTestDevice(t)).device))['account_id']);
}

async function newVehicle(): Promise<string> {
  return String((await addTestVehicle(t))['vehicle_id']);
}

async function create(accountId: string, vehicleId: string) {
  return requestListingCreate(t.cloud, owner, { accountId, vehicleId });
}

const listingOf = (job: Row): ListingPackage => (job['payload'] as { listing: ListingPackage }).listing;

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (err) {
    if (err instanceof HttpError) return `${err.status} ${err.code}`;
    throw err;
  }
  return 'no error';
}

const cities = (...labels: (string | [string, boolean])[]) => ({
  cities: labels.map((l) => (typeof l === 'string' ? { label: l } : { label: l[0], active: l[1] })),
});

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  device = (await pairTestDevice(t)).device;
  const o = await staffOf('tenant_admin');
  owner = o.principal;
  ownerLogin.email = o.email;
  const op = await staffOf('operator');
  operator = op.principal;
  operatorLogin.email = op.email;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('an account without cities', () => {
  it('creates exactly the payload and hash of today: no location key', async () => {
    const accountId = await newAccount();
    const vehicleId = await newVehicle();
    const r = await create(accountId, vehicleId);
    expect(r.created).toBe(true);
    const pkg = listingOf(r.job);
    expect('location' in pkg).toBe(false);
    const account = (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]))!;
    const vehicle = (await t.cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!;
    const today = { account: accountTarget(account), listing: await buildListingPackage(t.cloud.db, vehicle, String(r.listing['listing_id'])) };
    expect(r.job['payload']).toEqual(today);
    expect(r.job['payload_hash']).toBe(sha256Hex(canonicalJson(today)));
    expect(r.operation['payload_hash']).toBe(sha256Hex(canonicalJson(today)));
    expect((await getAccountCities(t.cloud, owner, accountId)).cities).toEqual([]);
  });

  it('an emptied list goes back to no location', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin'));
    await setAccountCities(t.cloud, owner, accountId, { cities: [] });
    const r = await create(accountId, await newVehicle());
    expect('location' in listingOf(r.job)).toBe(false);
  });
});

describe('rotation', () => {
  it('takes the cities in order across listings and wraps around', async () => {
    const accountId = await newAccount();
    const view = await setAccountCities(t.cloud, owner, accountId, cities('Austin', 'Dallas', 'Houston'));
    expect(view.cities.map((c) => c.label)).toEqual(['Austin', 'Dallas', 'Houston']);
    expect(view.next_city).toBe('Austin');
    const taken: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) taken.push(listingOf((await create(accountId, await newVehicle())).job).location);
    expect(taken).toEqual(['Austin', 'Dallas', 'Houston', 'Austin']);
    expect((await getAccountCities(t.cloud, owner, accountId)).next_city).toBe('Dallas');
  });

  it('asking again for the same car returns the same job and city and does not move the rotation', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin', 'Dallas'));
    const vehicleId = await newVehicle();
    const first = await create(accountId, vehicleId);
    const again = await create(accountId, vehicleId);
    expect(again.created).toBe(false);
    expect(again.job['job_id']).toBe(first.job['job_id']);
    expect(listingOf(again.job).location).toBe('Austin');
    const listings = await t.cloud.db.query('SELECT listing_id FROM listings WHERE account_id = $1 AND vehicle_id = $2', [accountId, vehicleId]);
    expect(listings).toHaveLength(1); // one listing per vehicle per account: rotation never makes a second
    expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe('Dallas');
  });

  it('skips an inactive city', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin', ['Dallas', false], 'Houston'));
    const taken: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) taken.push(listingOf((await create(accountId, await newVehicle())).job).location);
    expect(taken).toEqual(['Austin', 'Houston', 'Austin']);
  });

  it('an account whose cities are all inactive gets no location', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities(['Austin', false]));
    expect('location' in listingOf((await create(accountId, await newVehicle())).job)).toBe(false);
    expect((await getAccountCities(t.cloud, owner, accountId)).next_city).toBeNull();
  });

  it('two racing creates take two different cities', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin', 'Dallas', 'Houston'));
    const [a, b] = await Promise.all([create(accountId, await newVehicle()), create(accountId, await newVehicle())]);
    expect(new Set([listingOf(a.job).location, listingOf(b.job).location])).toEqual(new Set(['Austin', 'Dallas']));
    expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe('Houston');
  });

  it('a reordered list goes on after the city the last listing took, not after its old position', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin', 'Dallas', 'Houston'));
    expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe('Austin');
    const view = await setAccountCities(t.cloud, owner, accountId, cities('Houston', 'Austin', 'Dallas'));
    expect(view.next_city).toBe('Dallas');
    const taken: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) taken.push(listingOf((await create(accountId, await newVehicle())).job).location);
    expect(taken).toEqual(['Dallas', 'Houston', 'Austin']);
  });

  it('a removed last city: rotation goes on with the city that would have followed it; a case-only rename is the same city', async () => {
    const accountId = await newAccount();
    const set = (id: string, input: ReturnType<typeof cities>) => setAccountCities(t.cloud, owner, id, input);
    await set(accountId, cities('Austin', 'Dallas', 'Houston', 'El Paso'));
    for (const expected of ['Austin', 'Dallas']) expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe(expected);
    // Dallas, the last city taken, is removed: Houston followed it
    expect((await set(accountId, cities('El Paso', 'Austin', 'Houston'))).next_city).toBe('Houston');
    expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe('Houston');
    // a case-only rename of the last city is the same city: El Paso follows it in the new order
    expect((await set(accountId, cities('HOUSTON', 'el paso', 'Austin'))).next_city).toBe('el paso');

    // the city that followed the removed one is now inactive: the next active one that followed it
    const other = await newAccount();
    await set(other, cities('Austin', 'Dallas', 'Houston', 'El Paso'));
    for (const expected of ['Austin', 'Dallas']) expect(listingOf((await create(other, await newVehicle())).job).location).toBe(expected);
    expect((await set(other, cities(['Houston', false], 'El Paso', 'Austin'))).next_city).toBe('El Paso');
    expect(listingOf((await create(other, await newVehicle())).job).location).toBe('El Paso');
    // nothing of the old list is left: from the top
    expect((await set(other, cities('Waco', 'Tyler'))).next_city).toBe('Waco');
  });

  it('a refused create does not move the rotation', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin', 'Dallas'));
    const sold = await newVehicle();
    await t.cloud.db.query("UPDATE vehicles SET status = 'SOLD' WHERE vehicle_id = $1", [sold]);
    expect(await codeOf(create(accountId, sold))).toBe('409 VEHICLE_SOLD');
    expect(listingOf((await create(accountId, await newVehicle())).job).location).toBe('Austin');
  });
});

describe('the list', () => {
  it('keeps order and active flags, trims labels and is audited', async () => {
    const accountId = await newAccount();
    const view = await setAccountCities(t.cloud, owner, accountId, cities('  St. Louis ', ["Coeur d'Alene", false], 'Winston-Salem, NC'));
    expect(view.cities).toEqual([
      { position: 0, label: 'St. Louis', active: true },
      { position: 1, label: "Coeur d'Alene", active: false },
      { position: 2, label: 'Winston-Salem, NC', active: true },
    ]);
    expect((await getAccountCities(t.cloud, operator, accountId)).cities).toEqual(view.cities); // operators may read
    const entries = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'ACCOUNT_CITIES_SET' AND target = $1", [accountId]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!['actor_id']).toBe(owner.userId);
    expect(entries[0]!['data']).toMatchObject({ from: [], to: view.cities.map(({ label, active }) => ({ label, active })) });
  });

  it('refuses bad input and stores nothing', async () => {
    const accountId = await newAccount();
    await setAccountCities(t.cloud, owner, accountId, cities('Austin'));
    const bad: unknown[] = [
      cities('A'),
      cities('x'.repeat(81)),
      cities('Route 66'),
      cities('<b>Austin</b>'),
      cities('Austin', 'austin'),
      cities(...Array.from({ length: MAX_CITIES_PER_ACCOUNT + 1 }, (_, i) => `Town ${'abcdefghijklmnopqrstuvwxyz'[i]}`)),
      { cities: [{ label: 42 }] },
      { cities: [{ label: 'Austin', extra: true }] },
      { cities: 'Austin' },
      {},
    ];
    for (const input of bad) expect(await codeOf(setAccountCities(t.cloud, owner, accountId, input)), JSON.stringify(input)).toMatch(/^400 /);
    expect((await getAccountCities(t.cloud, owner, accountId)).cities.map((c) => c.label)).toEqual(['Austin']);
    // exactly the maximum is fine
    const max = Array.from({ length: MAX_CITIES_PER_ACCOUNT }, (_, i) => `Town ${'abcdefghijklmnopqrstuvwxyz'[i]}`);
    expect((await setAccountCities(t.cloud, owner, accountId, cities(...max))).cities).toHaveLength(MAX_CITIES_PER_ACCOUNT);
  });

  it('the database refuses a bad label even past the service', async () => {
    const accountId = await newAccount();
    const account = (await t.cloud.db.one('SELECT tenant_id, dealership_id FROM accounts WHERE account_id = $1', [accountId]))!;
    const insert = (position: number, label: string) =>
      t.cloud.db.query('INSERT INTO account_cities (tenant_id, dealership_id, account_id, position, label) VALUES ($1, $2, $3, $4, $5)', [
        account['tenant_id'], account['dealership_id'], accountId, position, label,
      ]);
    for (const label of ['A', 'x'.repeat(81), ' Austin', 'Route 66', '<b>Austin</b>', 'Austin; DROP', 'Aus\\tin','ab']) {
      await expect(insert(0, label), JSON.stringify(label)).rejects.toThrow();
    }
    await expect(insert(20, 'Austin')).rejects.toThrow();
    await insert(0, "Coeur d'Alene, St. Louis-Ville");
    await expect(insert(1, "COEUR D'ALENE, ST. LOUIS-VILLE")).rejects.toThrow();
  });

  it('an operator cannot edit, another tenant cannot see', async () => {
    const accountId = await newAccount();
    expect(await codeOf(setAccountCities(t.cloud, operator, accountId, cities('Austin')))).toBe('403 ADMIN_ONLY');
    expect((await getAccountCities(t.cloud, owner, accountId)).cities).toEqual([]);
    const other = await t.cloud.db.one("INSERT INTO tenants (tenant_id, name) VALUES ('ten_cities_other', 'Other') RETURNING tenant_id");
    const stranger = principalForUser(await createStaffUser(t.cloud, { tenantId: other!['tenant_id'], email: 'stranger@cities.test', role: 'tenant_admin', password: PASSWORD }));
    expect(await codeOf(setAccountCities(t.cloud, stranger, accountId, cities('Austin')))).toBe('404 NO_SUCH_ACCOUNT');
    expect(await codeOf(getAccountCities(t.cloud, stranger, accountId))).toBe('404 NO_SUCH_ACCOUNT');
  });

  it('the admin route: tenant admins set and read, operators are refused', async () => {
    const accountId = await newAccount();
    const login = async (who: { email: string; password: string }) => {
      const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(who) });
      expect(res.status).toBe(200);
      return String(((await res.json()) as { token: string }).token);
    };
    const call = (token: string, method: string, body?: unknown) =>
      fetch(`${server.url}/v1/admin/accounts/${accountId}/cities`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const ownerToken = await login(ownerLogin);
    const put = await call(ownerToken, 'PUT', cities('Austin', ['Dallas', false]));
    expect(put.status).toBe(200);
    expect(((await put.json()) as { cities: unknown[] }).cities).toHaveLength(2);
    const get = await call(ownerToken, 'GET');
    expect(get.status).toBe(200);
    expect((await get.json()) as unknown).toMatchObject({ account_id: accountId, next_city: 'Austin' });
    const opToken = await login(operatorLogin);
    expect((await call(opToken, 'PUT', cities('Houston'))).status).toBe(403);
    expect((await call(ownerToken, 'PUT', cities('9'))).status).toBe(400);
    expect((await getAccountCities(t.cloud, owner, accountId)).cities.map((c) => c.label)).toEqual(['Austin', 'Dallas']);
  });
});

describe('the pilot preview and the dashboard', () => {
  let pilot = '';
  let vehicleId = '';
  let ownerClient: { client: CookieClient; csrf: string };
  let operatorClient: { client: CookieClient; csrf: string };

  const csrfFrom = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  async function signIn(who: { email: string; password: string }) {
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
    expect(res.status).toBe(303);
    return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };
  }
  async function post(who: { client: CookieClient; csrf: string }, urlPath: string, fields: URLSearchParams) {
    if (!fields.has('csrf')) fields.set('csrf', who.csrf);
    const res = await who.client.request(urlPath, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: fields.toString() });
    return { status: res.status, body: await res.text(), location: res.headers.get('location') };
  }
  const posting = (...rest: string[]) => ['/admin/accounts', encodeURIComponent(pilot), 'posting', ...rest].join('/');

  beforeAll(async () => {
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Pilot Cities Seller',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'pilot.cities.seller',
    });
    await setAccountReady(t.cloud, t.admin, created.account_id);
    pilot = created.account_id;
    await setFacebookPostingList(t.cloud, [pilot]);
    vehicleId = await newVehicle();
    await assignPilotVehicle(t.cloud, owner, { accountId: pilot, vehicleId });
    ownerClient = await signIn(ownerLogin);
    operatorClient = await signIn(operatorLogin);
  });

  it('an admin sets the cities on the posting page; an operator is refused', async () => {
    const page = await ownerClient.client.text(posting());
    expect(page.status).toBe(200);
    expect(page.body).toContain(`action="${posting('cities')}"`);
    const form = new URLSearchParams({ city_0: 'Austin', active_0: 'yes', city_1: 'Dallas', city_2: 'Houston', active_2: 'yes', city_3: '' });
    const saved = await post(ownerClient, posting('cities'), form);
    expect(saved.status).toBe(303);
    expect(saved.location).toBe(`${posting()}?done=cities`);
    const after = await ownerClient.client.text(`${posting()}?done=cities`);
    expect(after.body).toContain('Cities saved.');
    expect(after.body).toMatch(/data-testid="next-city"[^>]*>Austin</);
    expect((await getAccountCities(t.cloud, owner, pilot)).cities).toEqual([
      { position: 0, label: 'Austin', active: true },
      { position: 1, label: 'Dallas', active: false },
      { position: 2, label: 'Houston', active: true },
    ]);

    const refused = await post(operatorClient, posting('cities'), new URLSearchParams({ city_0: 'Elsewhere', active_0: 'yes' }));
    expect(refused.status).toBe(403);
    const invalid = await post(ownerClient, posting('cities'), new URLSearchParams({ city_0: '12345', active_0: 'yes' }));
    expect(invalid.status).toBe(400);
    expect((await getAccountCities(t.cloud, owner, pilot)).cities.map((c) => c.label)).toEqual(['Austin', 'Dallas', 'Houston']);
  });

  it('the preview shows the city, the approval sha covers it and the request carries it', async () => {
    const preview = await previewListingWork(t.cloud, owner, { kind: 'CREATE_LISTING', accountId: pilot, vehicleId });
    expect((preview.payload as { listing: ListingPackage }).listing.location).toBe('Austin');
    expect(preview.canonical_payload).toContain('"location":"Austin"');
    expect(preview.payload_sha256).toBe(sha256Hex(preview.canonical_payload));
    // A preview takes nothing from the rotation.
    expect((await getAccountCities(t.cloud, owner, pilot)).next_city).toBe('Austin');

    const page = await post(ownerClient, posting('preview'), new URLSearchParams({ kind: 'CREATE_LISTING', vehicle_id: vehicleId }));
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/data-testid="preview-city"[^>]*>Austin</);
    expect(page.body).toContain(preview.payload_sha256);

    await approvePilotWork(t.cloud, owner, { accountId: pilot, kind: 'CREATE_LISTING', payloadSha256: preview.payload_sha256 });
    const r = await create(pilot, vehicleId);
    expect(r.created).toBe(true);
    expect(r.job['payload_hash']).toBe(preview.payload_sha256);
    expect(listingOf(r.job).location).toBe('Austin');
    expect((await getAccountCities(t.cloud, owner, pilot)).next_city).toBe('Houston');
  });

  it('a request keeps the city of the payload an admin approved, even when another listing took it meanwhile', async () => {
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Pilot Drift Seller',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'pilot.drift.seller',
    });
    await setAccountReady(t.cloud, t.admin, created.account_id);
    const drift = created.account_id;
    await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), drift]);
    await setAccountCities(t.cloud, owner, drift, cities('Austin', 'Dallas', 'Houston'));
    const [carA, carB, carC, carD] = [await newVehicle(), await newVehicle(), await newVehicle(), await newVehicle()];
    for (const car of [carA, carB, carC, carD]) await assignPilotVehicle(t.cloud, owner, { accountId: drift, vehicleId: car });
    const previewOf = (car: string) => previewListingWork(t.cloud, owner, { kind: 'CREATE_LISTING', accountId: drift, vehicleId: car });
    const approve = (sha: string) => approvePilotWork(t.cloud, owner, { accountId: drift, kind: 'CREATE_LISTING', payloadSha256: sha });

    const a = await previewOf(carA);
    expect((a.payload as { listing: ListingPackage }).listing.location).toBe('Austin');
    await approve(a.payload_sha256);
    const b = await previewOf(carB);
    expect((b.payload as { listing: ListingPackage }).listing.location).toBe('Austin');
    await approve(b.payload_sha256);
    // B is requested first and takes Austin; the pointer moves on to Dallas.
    expect(listingOf((await create(drift, carB)).job).location).toBe('Austin');
    expect((await getAccountCities(t.cloud, owner, drift)).next_city).toBe('Dallas');
    // A previewed again shows the city its approval covers, and the request carries exactly the approved payload.
    expect((await previewOf(carA)).payload_sha256).toBe(a.payload_sha256);
    const ra = await create(drift, carA);
    expect(ra.created).toBe(true);
    expect(ra.job['payload_hash']).toBe(a.payload_sha256);
    expect(listingOf(ra.job).location).toBe('Austin');
    // Keeping an approved city takes nothing from the rotation.
    expect((await getAccountCities(t.cloud, owner, drift)).next_city).toBe('Dallas');

    // Without an approval the gate still refuses, and the refusal takes nothing.
    expect(await codeOf(create(drift, carC))).toBe('409 PILOT_APPROVAL_REQUIRED');
    expect((await getAccountCities(t.cloud, owner, drift)).next_city).toBe('Dallas');
    // An approved city the admin has since made inactive is not kept: the request is refused, nothing is taken.
    const d = await previewOf(carD);
    expect((d.payload as { listing: ListingPackage }).listing.location).toBe('Dallas');
    await approve(d.payload_sha256);
    await setAccountCities(t.cloud, owner, drift, cities('Austin', ['Dallas', false], 'Houston'));
    expect(await codeOf(create(drift, carD))).toBe('409 PILOT_APPROVAL_REQUIRED');
    expect((await getAccountCities(t.cloud, owner, drift)).next_city).toBe('Houston');
  });

  it('a preview of an account without cities says so and carries no location', async () => {
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Pilot No Cities',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'pilot.nocities.seller',
    });
    await setAccountReady(t.cloud, t.admin, created.account_id);
    await setFacebookPostingList(t.cloud, [pilot, created.account_id]);
    const car = await newVehicle();
    await assignPilotVehicle(t.cloud, owner, { accountId: created.account_id, vehicleId: car });
    const preview = await previewListingWork(t.cloud, owner, { kind: 'CREATE_LISTING', accountId: created.account_id, vehicleId: car });
    expect(preview.canonical_payload).not.toContain('location');
    const page = await post(
      ownerClient,
      ['/admin/accounts', encodeURIComponent(created.account_id), 'posting', 'preview'].join('/'),
      new URLSearchParams({ kind: 'CREATE_LISTING', vehicle_id: car }),
    );
    expect(page.body).toMatch(/data-testid="preview-city"[^>]*>None/);
  });
});
