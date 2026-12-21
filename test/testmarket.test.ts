import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { CookieClient } from './helpers/http-client.js';
import { solidPng } from './helpers/png.js';

const CONTROL = 'control-secret-for-tests';
let tm: TestmarketServer;

async function control(path: string, body?: unknown, token = CONTROL): Promise<Response> {
  return fetch(tm.url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-control-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function loggedIn(username: string, password: string): Promise<CookieClient> {
  const c = new CookieClient(tm.url);
  const res = await c.postForm('/login', { username, password });
  expect(res.status).toBe(303);
  return c;
}

function listingForm(fields: Record<string, string>, photos: Buffer[]): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  photos.forEach((p, i) => form.append('photos', new Blob([new Uint8Array(p)], { type: 'image/png' }), `p${i}.png`));
  return form;
}

const VEHICLE = {
  title: '2021 Toyota Camry SE',
  year: '2021',
  make: 'Toyota',
  model: 'Camry',
  trim: 'SE',
  mileage: '42115',
  price: '23995',
  vin: '1M8GDM9AXKP042788',
  stock: 'T1001',
  description: 'One owner. Dealer-supplied description.',
};

beforeAll(async () => {
  tm = await createTestmarketServer({ controlToken: CONTROL });
  expect((await control('/__control/users', { username: 'sam.seller', password: 'pw-sam-1', displayName: 'Sam' })).status).toBe(201);
  expect((await control('/__control/users', { username: 'riley.other', password: 'pw-riley-1', displayName: 'Riley' })).status).toBe(201);
});

afterAll(async () => {
  await tm.close();
});

describe('testmarket login', () => {
  it('rejects a wrong password and sets a long-lived HttpOnly session cookie for the right one', async () => {
    const bad = new CookieClient(tm.url);
    expect((await bad.postForm('/login', { username: 'sam.seller', password: 'nope' })).status).toBe(401);

    const res = await fetch(tm.url + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'sam.seller', password: 'pw-sam-1' }).toString(),
      redirect: 'manual',
    });
    expect(res.status).toBe(303);
    const cookie = res.headers.getSetCookie().join(';');
    expect(cookie).toMatch(/tm_sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Max-Age=\d{6,}/i);
  });

  it('sends anonymous visitors to the login page', async () => {
    const page = await new CookieClient(tm.url).text('/listings/mine');
    expect(page.status).toBe(303);
    expect(page.location).toMatch(/^\/login/);
  });
});

describe('testmarket listings', () => {
  it('creates, updates and retires a listing with photos, all visible on its page', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    const photo = solidPng(8, 6, [200, 30, 30]);

    const created = await sam.request('/listings', { method: 'POST', body: listingForm(VEHICLE, [photo]) });
    expect(created.status).toBe(303);
    const location = created.headers.get('location')!;
    expect(location).toMatch(/^\/listings\/tml_[a-z0-9]+$/);
    const listingId = location.split('/').pop()!;

    const page = await sam.text(location);
    expect(page.body).toContain(`data-listing-id="${listingId}"`);
    expect(page.body).toContain('data-vin="1M8GDM9AXKP042788"');
    expect(page.body).toContain('data-price="23995"');
    expect(page.body).toContain('data-status="ACTIVE"');
    expect(page.body).toContain(`data-sha256="${sha256Hex(photo)}"`);
    expect(page.body).toContain('data-testid="current-user">sam.seller<');

    const updated = await sam.request(`/listings/${listingId}`, {
      method: 'POST',
      body: listingForm({ ...VEHICLE, price: '22995' }, []),
    });
    expect(updated.status).toBe(303);
    const after = await sam.text(`/listings/${listingId}`);
    expect(after.body).toContain('data-price="22995"');
    expect(after.body).toContain('data-version="2"');
    expect(after.body).toContain(`data-sha256="${sha256Hex(photo)}"`); // photos kept when none uploaded

    expect((await sam.postForm(`/listings/${listingId}/retire`, {})).status).toBe(303);
    const mine = await sam.text('/listings/mine');
    expect(mine.body).toMatch(new RegExp(`data-listing-id="${listingId}"[^>]*data-status="SOLD"`));
  });

  it('refuses to let another user edit or retire a listing they do not own', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    const created = await sam.request('/listings', { method: 'POST', body: listingForm({ ...VEHICLE, stock: 'T1002' }, []) });
    const listingId = created.headers.get('location')!.split('/').pop()!;
    const riley = await loggedIn('riley.other', 'pw-riley-1');
    expect((await riley.postForm(`/listings/${listingId}/retire`, {})).status).toBe(403);
  });

  it('rejects a listing with a missing required field', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    const res = await sam.request('/listings', { method: 'POST', body: listingForm({ ...VEHICLE, vin: '' }, []) });
    expect(res.status).toBe(400);
  });
});

describe('testmarket inbox', () => {
  it('shows a buyer message to the seller and records the seller reply', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    const created = await sam.request('/listings', { method: 'POST', body: listingForm({ ...VEHICLE, stock: 'T1003' }, []) });
    const listingId = created.headers.get('location')!.split('/').pop()!;

    const sent = await control('/__control/buyer-message', { listingId, buyerName: 'Jordan Buyer', body: 'Is this still available?' });
    expect(sent.status).toBe(201);
    const { threadId } = (await sent.json()) as { threadId: string };

    const inbox = await sam.text('/inbox');
    expect(inbox.body).toContain(`data-thread-id="${threadId}"`);
    expect(inbox.body).toContain(`data-listing-id="${listingId}"`);

    const reply = await sam.postForm(`/inbox/${threadId}/reply`, { body: 'Yes, it is available.' });
    expect(reply.status).toBe(303);
    const thread = await sam.text(`/inbox/${threadId}`);
    expect(thread.body).toMatch(/data-direction="BUYER"[\s\S]*Is this still available\?/);
    expect(thread.body).toMatch(/data-direction="SELLER"[\s\S]*Yes, it is available\./);

    const state = (await (await control('/__control/state')).json()) as { messages: { threadId: string; direction: string }[] };
    expect(state.messages.filter((m) => m.threadId === threadId).map((m) => m.direction)).toEqual(['BUYER', 'SELLER']);
  });
});

describe('testmarket account health', () => {
  it('shows a security check instead of content while a user is challenged', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    expect((await control('/__control/users/sam.seller/challenge', { on: true })).status).toBe(200);
    const blocked = await sam.text('/listings/mine');
    expect(blocked.body).toContain('data-testid="security-check"');
    expect(blocked.body).not.toContain('data-testid="listing-row"');
    expect((await control('/__control/users/sam.seller/challenge', { on: false })).status).toBe(200);
    expect((await sam.text('/listings/mine')).body).not.toContain('data-testid="security-check"');
  });

  it('logs every session out when sessions are revoked', async () => {
    const sam = await loggedIn('sam.seller', 'pw-sam-1');
    expect((await control('/__control/users/sam.seller/revoke-sessions', {})).status).toBe(200);
    const page = await sam.text('/listings/mine');
    expect(page.status).toBe(303);
    expect(page.location).toMatch(/^\/login/);
  });

  it('refuses control calls without the control token', async () => {
    expect((await control('/__control/state', undefined, 'wrong')).status).toBe(403);
  });
});
