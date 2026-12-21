import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createLogger } from '../src/shared/log.js';
import { LIVE_VIEW_CAPABILITY, PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, type DashboardSession } from './helpers/enrollment.js';

/*
 * #488: the Browsers page opened through an address that only forwards the dashboard (the Netlify front forwards
 * /admin to the cloud's Funnel address). The cloud then sees another host than the browser shows, so the viewer
 * socket can never open there (the same-host Origin rule in live-view-ws.ts stays as it is). The page must say so in
 * plain words and link to the same page on the address the cloud sees, instead of an empty gray-blue box.
 *
 * Where the results come from: a local cloud on PGlite with a stand-in box (heartbeats only), and the page's own
 * script run against stand-in page parts. No live account, no box, nothing deployed.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------------------------------------------------------------------------------------------------------------
// The cloud side: the pages tell the script which host the cloud saw.

function harness() {
  const h = { t: null as unknown as TestCloud, server: null as unknown as CloudServer, admin: null as unknown as DashboardSession };
  beforeAll(async () => {
    h.t = await openTestCloud();
    h.server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: createLogger({ svc: 'cloud' }, () => undefined) });
    h.admin = await dashboardSession(h.t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });
  afterAll(async () => {
    await h.server?.close();
    await h.t?.close();
  });
  return h;
}

type H = ReturnType<typeof harness>;

async function runningBox(h: H): Promise<string> {
  const { device, keys } = await pairTestDevice(h.t);
  const account = await addTestAccount(h.t, device);
  const accountId = String(account.account_id);
  const token = await deviceToken(h.t.cloud, device.deviceId, keys.privateKeyPem);
  const res = await fetch(`${h.server.url}/v1/device/heartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_version: 'test',
      protocol_version: PROTOCOL_VERSION,
      accounts: [{ account_id: accountId, session_state: 'LOGGED_IN', browser: 'RUNNING' }],
      capabilities: [LIVE_VIEW_CAPABILITY],
    }),
  });
  expect(res.status).toBe(200);
  return accountId;
}

/** GET a dashboard page with the Host header a forwarding front would send (fetch cannot set Host). */
function getPage(h: H, path: string, host: string): Promise<{ status: number; body: string }> {
  const url = new URL(h.server.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, method: 'GET', headers: { host, cookie: h.admin.cookie } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('the Browsers pages name the host the cloud saw (#488)', () => {
  const h = harness();
  const FUNNEL = 'cloudhost.example-tailnet.ts.net:10000';

  it('puts the cloud-seen host and a hidden note with a link on the Browsers page and the full view', async () => {
    const accountId = await runningBox(h);
    for (const path of ['/admin/browsers', `/admin/browsers/${accountId}`]) {
      const page = await getPage(h, path, FUNNEL);
      expect(page.status).toBe(200);
      expect(page.body).toContain(`data-cloud-host="${FUNNEL}"`);
      expect(page.body).toMatch(/<p class="elsewhere" data-live-elsewhere hidden>/);
      expect(page.body).toContain('Live pictures and Take control do not work on this address.');
      expect(page.body).toContain('data-live-direct');
    }
  });

  it('leaves the host out when the Host header is not a plain host and port', async () => {
    await runningBox(h);
    const page = await getPage(h, '/admin/browsers', 'evil"><b>x</b>');
    expect(page.status).toBe(200);
    expect(page.body).toContain('id="live-config"');
    expect(page.body).not.toContain('data-cloud-host');
    expect(page.body).not.toContain('<b>x</b>');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The page's script, run against stand-in page parts.

interface El {
  tag: string;
  attrs: Record<string, string>;
  children: El[];
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  href: string;
  width: number;
  height: number;
  tabIndex?: number;
  painted: string[];
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): El[];
  addEventListener(): void;
  getContext(): Json;
  getBoundingClientRect(): Json;
  focus(): void;
}

function el(tag: string, attrs: Record<string, string> = {}, children: El[] = []): El {
  const node: El = {
    tag,
    attrs,
    children,
    textContent: '',
    hidden: 'hidden' in attrs,
    disabled: 'disabled' in attrs,
    href: attrs['href'] ?? '',
    width: 1280,
    height: 900,
    painted: [],
    getAttribute: (name) => attrs[name] ?? null,
    removeAttribute: (name) => void delete attrs[name],
    querySelector: (selector) => all(node, selector)[0] ?? null,
    querySelectorAll: (selector) => all(node, selector),
    addEventListener: () => undefined,
    getContext: () => ({
      set fillStyle(_v: string) {},
      set font(_v: string) {},
      fillRect: () => undefined,
      drawImage: () => undefined,
      fillText: (text: string) => void node.painted.push(text),
    }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 900 }),
    focus: () => undefined,
  };
  return node;
}

/** The selectors the script uses: tag[attr], [attr] and [attr="value"]. */
function matches(node: El, selector: string): boolean {
  const m = /^(\w+)?\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (!m) throw new Error(`stand-in page cannot match ${selector}`);
  const [, tag, name, value] = m;
  if (tag && node.tag !== tag) return false;
  if (!(name! in node.attrs)) return false;
  return value === undefined || node.attrs[name!] === value;
}

function all(root: El, selector: string): El[] {
  const found: El[] = [];
  const walk = (n: El) => {
    for (const c of n.children) {
      if (matches(c, selector)) found.push(c);
      walk(c);
    }
  };
  walk(root);
  return found;
}

interface StandInSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** The full view of one account as the server renders it, in stand-in parts. */
function fullViewPage(account: string, cloudHost: string | null) {
  const config = el('div', { id: 'live-config', 'data-csrf': 'csrf-1', hidden: '', ...(cloudHost === null ? {} : { 'data-cloud-host': cloudHost }) });
  const link = el('a', { 'data-live-direct': '', href: '/admin/browsers' });
  const note = el('p', { class: 'elsewhere', 'data-live-elsewhere': '', hidden: '' }, [link]);
  const take = el('button', { 'data-take-control': '' });
  const give = el('button', { 'data-give-back': '', hidden: '' });
  const controlLine = el('small', { 'data-control-status': '' });
  const panel = el('div', { 'data-control-account': account }, [take, give, controlLine]);
  const canvas = el('canvas', { 'data-live-account': account, 'data-quality': 'full' });
  const status = el('small', { 'data-live-status': account });
  const body = el('body', {}, [note, panel, canvas, el('p', {}, [status]), config]);
  return { body, config, note, link, take, controlLine, canvas, status };
}

function runLiveViewScript(script: string, page: ReturnType<typeof fullViewPage>, location: { protocol: string; host: string; pathname: string }) {
  const fetches: { url: string; body: string }[] = [];
  const sockets: StandInSocket[] = [];
  class Socket implements StandInSocket {
    readyState = 0;
    binaryType = '';
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly url: string) {
      sockets.push(this);
    }
    send(): void {}
    close(): void {}
  }
  const fetchStandIn = async (url: string, init: Json) => {
    fetches.push({ url, body: String(init?.body ?? '') });
    return { status: 200, json: async () => ({ state: 'ready', view_id: 'lv_abc123', ticket: 'ticket-1' }) };
  };
  const document = {
    getElementById: (id: string) => (id === 'live-config' ? page.config : null),
    querySelector: (selector: string) => page.body.querySelector(selector),
    querySelectorAll: (selector: string) => page.body.querySelectorAll(selector),
    addEventListener: () => undefined,
    activeElement: null,
  };
  const names = ['document', 'window', 'location', 'fetch', 'WebSocket', 'URLSearchParams', 'createImageBitmap'];
  new Function(...names, script)(
    document,
    { addEventListener: () => undefined },
    location,
    fetchStandIn,
    Socket,
    URLSearchParams,
    async () => ({ width: 1, height: 1, close: () => undefined }),
  );
  return { fetches, sockets };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('the live view script on an address that forwards the dashboard (#488)', () => {
  const h = harness();
  let script = '';
  beforeAll(async () => {
    script = await (await fetch(`${h.server.url}/admin/assets/live-view.js`)).text();
  });

  const FUNNEL = 'cloudhost.example-tailnet.ts.net:10000';
  const NETLIFY = { protocol: 'https:', host: 'example-netlify-site.netlify.app', pathname: '/admin/browsers/acc_1' };

  it('asks for no picture, shows the note with a link to the same page on the cloud-seen host, and turns Take control off', async () => {
    const page = fullViewPage('acc_1', FUNNEL);
    const run = runLiveViewScript(script, page, NETLIFY);
    await settle();
    expect(run.fetches).toEqual([]);
    expect(run.sockets).toEqual([]);
    expect(page.note.hidden).toBe(false);
    expect(page.link.href).toBe(`https://${FUNNEL}/admin/browsers/acc_1`);
    expect(page.link.textContent).toBe(`${FUNNEL}/admin/browsers/acc_1`);
    expect(page.canvas.hidden).toBe(true);
    expect(page.status.textContent).toBe('No live picture on this address: see the note at the top of the page.');
    expect(page.take.disabled).toBe(true);
    expect(page.controlLine.textContent).toBe('Take control works only on the direct address (see the note at the top of the page).');
  });

  it('compares hosts without regard to case', async () => {
    const page = fullViewPage('acc_1', 'Cloud.Example:8443');
    const run = runLiveViewScript(script, page, { protocol: 'https:', host: 'cloud.example:8443', pathname: '/admin/browsers/acc_1' });
    await settle();
    expect(page.note.hidden).toBe(true);
    expect(run.fetches).toHaveLength(1);
  });

  it('works as before where the browser shows the host the cloud saw, or the page names none', async () => {
    for (const cloudHost of [FUNNEL, null]) {
      const page = fullViewPage('acc_1', cloudHost);
      const run = runLiveViewScript(script, page, { protocol: 'https:', host: FUNNEL, pathname: '/admin/browsers/acc_1' });
      await settle();
      expect(page.note.hidden).toBe(true);
      expect(page.canvas.hidden).toBe(false);
      expect(page.take.disabled).toBe(false);
      expect(run.fetches).toHaveLength(1);
      expect(run.fetches[0]!.url).toBe('/admin/browsers/acc_1/live-view');
      expect(run.sockets).toHaveLength(1);
      expect(run.sockets[0]!.url).toBe(`wss://${FUNNEL}/admin/live-views/lv_abc123/watch?ticket=ticket-1`);
    }
  });

  it('says in the picture itself when the socket closes without ever opening, not only below it', async () => {
    const page = fullViewPage('acc_1', FUNNEL);
    const run = runLiveViewScript(script, page, { protocol: 'https:', host: FUNNEL, pathname: '/admin/browsers/acc_1' });
    await settle();
    run.sockets[0]!.onclose!({ code: 1006 });
    expect(page.status.textContent).toBe('Could not connect to the picture from this address. Reload to try again.');
    expect(page.canvas.painted).toEqual(['Could not connect to the picture.']);
  });

  it('keeps the old words when a picture that was live stops', async () => {
    const page = fullViewPage('acc_1', FUNNEL);
    const run = runLiveViewScript(script, page, { protocol: 'https:', host: FUNNEL, pathname: '/admin/browsers/acc_1' });
    await settle();
    run.sockets[0]!.onopen?.();
    run.sockets[0]!.onclose!({ code: 1006 });
    expect(page.status.textContent).toBe('The picture stopped. Reload to try again.');
    expect(page.canvas.painted).toEqual([]);
  });
});
