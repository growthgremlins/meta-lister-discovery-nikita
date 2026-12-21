import { chromium } from 'playwright';
import { WebSocket, type RawData } from 'ws';

// TESTS ONLY (test/e2e.pilot-rehearsal.test.ts). The operator dashboard driven over plain HTTP the way a browser posts
// its forms: a session cookie from the sign-in form, and the page's CSRF token in every form post. Plus the remote
// sign-in a salesperson does through the dashboard's screen viewer (clicks and keys only, the worker keeps the profile;
// no password or session token leaves the box). Modelled on scripts/staging/signin.ts. Testmarket only.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const VIEWPORT = { width: 1280, height: 900 };

function cookiesOf(res: Response): string[] {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0]!)
    .filter((c) => !c.endsWith('='));
}

export function csrfOf(html: string): string | null {
  return /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? /data-csrf="([^"]+)"/.exec(html)?.[1] ?? null;
}

export interface FormResult {
  status: number;
  location: string | null;
  text: string;
}

export class DashboardSession {
  private constructor(
    readonly base: string,
    readonly cookie: string,
  ) {}

  static async signIn(base: string, email: string, password: string): Promise<DashboardSession> {
    const page = await fetch(`${base}/admin/login`, { redirect: 'manual' });
    const csrf = csrfOf(await page.text());
    if (!csrf) throw new Error(`the dashboard sign-in page had no form (HTTP ${page.status})`);
    const res = await fetch(`${base}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: cookiesOf(page).join('; '), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, email, password, next: '/admin/jobs' }).toString(),
    });
    await res.text();
    if (res.status !== 303) throw new Error(`the dashboard refused the staff sign-in (HTTP ${res.status})`);
    return new DashboardSession(base, cookiesOf(res).join('; '));
  }

  async page(pathname: string): Promise<{ status: number; html: string; csrf: string | null }> {
    const res = await fetch(this.base + pathname, { headers: { cookie: this.cookie }, redirect: 'manual' });
    const html = await res.text();
    return { status: res.status, html, csrf: csrfOf(html) };
  }

  /** A signed-in GET that keeps the body as bytes (a photo the dashboard serves, for example). */
  async bytes(pathname: string): Promise<{ status: number; body: Buffer; type: string | null }> {
    const res = await fetch(this.base + pathname, { headers: { cookie: this.cookie }, redirect: 'manual' });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') };
  }

  /** Posts a form from `fromPage` (where the button is) to `action`, with that page's CSRF token. */
  async post(fromPage: string, action: string, fields: Record<string, string> = {}): Promise<FormResult> {
    const page = await this.page(fromPage);
    if (!page.csrf) throw new Error(`the dashboard page ${fromPage} has no CSRF token (HTTP ${page.status})`);
    const res = await fetch(this.base + action, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: this.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: page.csrf, ...fields }).toString(),
    });
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }

  /** The same post without any CSRF token: the dashboard must refuse it. */
  async postWithoutCsrf(action: string, fields: Record<string, string> = {}): Promise<number> {
    const res = await fetch(this.base + action, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: this.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    await res.text();
    return res.status;
  }
}

/** Where a person would click: the username box of testmarket's sign-in page, drawn at the worker browser's size. */
async function usernameSpot(testmarketUrl: string): Promise<{ x: number; y: number }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    await page.goto(`${testmarketUrl}/login`);
    const box = (await page.locator('input[name=username]').boundingBox())!;
    return { x: (box.x + box.width / 2) / VIEWPORT.width, y: (box.y + box.height / 2) / VIEWPORT.height };
  } finally {
    await browser.close();
  }
}

class Viewer {
  readonly messages: Json[] = [];
  frames = 0;
  private waiters: { match: (m: Json) => boolean; resolve: (m: Json) => void }[] = [];

  constructor(readonly socket: WebSocket) {
    socket.on('error', () => undefined);
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.frames++;
        return;
      }
      const message = JSON.parse(String(data)) as Json;
      this.messages.push(message);
      this.waiters = this.waiters.filter((w) => (w.match(message) ? (w.resolve(message), false) : true));
    });
  }

  opened(): Promise<this> {
    return new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve(this));
      this.socket.once('error', reject);
      this.socket.once('unexpected-response', (_req, res) => reject(new Error(`viewer refused with HTTP ${res.statusCode}`)));
    });
  }

  send(message: Json): void {
    this.socket.send(JSON.stringify(message));
  }

  waitFor(what: string, match: (m: Json) => boolean, timeoutMs: number): Promise<Json> {
    const seen = this.messages.find(match);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const ended = this.messages.find((m) => m.type === 'ended');
        reject(new Error(`no ${what} within ${timeoutMs / 1000} s${ended ? ` (the sign-in ended: ${ended.state} ${ended.reason ?? ''})` : ''}`));
      }, timeoutMs);
      this.waiters.push({ match, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
}

export interface RemoteSignInResult {
  enrollmentId: string;
  frames: number;
  endedState: string;
}

/**
 * Signs one testmarket account in through the dashboard's screen viewer. Resolves when the sign-in ended COMPLETED.
 * `secrets` gets the single-use viewer ticket as soon as it is issued, so the run's secret scan looks for it; the
 * ticket is not in the result.
 */
export async function remoteSignIn(
  dash: DashboardSession,
  s: { accountId: string; testmarketUrl: string; username: string; password: string },
  secrets?: string[],
): Promise<RemoteSignInResult> {
  const enrollPath = `/admin/accounts/${s.accountId}/enroll`;
  let page = await dash.page(enrollPath);
  if (!page.html.includes('data-enrollment-id=')) {
    if (!page.csrf) throw new Error(`the enroll page did not open (HTTP ${page.status})`);
    const start = await fetch(dash.base + enrollPath, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: dash.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: page.csrf }).toString(),
    });
    await start.text();
    page = await dash.page(enrollPath);
  }
  const enrollmentId = /data-enrollment-id="([^"]+)"/.exec(page.html)?.[1];
  if (!enrollmentId || !page.csrf) {
    const notice = /class="problem">([^<]+)</.exec(page.html)?.[1] ?? /<p class="notice">([^<]+)</.exec(page.html)?.[1] ?? 'no notice shown';
    throw new Error(`"Start sign-in" did not open a sign-in session (${notice.trim()})`);
  }
  const ticketRes = await fetch(`${dash.base}/admin/enrollments/${enrollmentId}/ticket`, {
    method: 'POST',
    headers: { cookie: dash.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: page.csrf }).toString(),
  });
  if (!ticketRes.ok) throw new Error(`the viewer ticket was refused (HTTP ${ticketRes.status})`);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  secrets?.push(ticket);

  const spot = await usernameSpot(s.testmarketUrl);
  const url = `${dash.base.replace(/^http/, 'ws')}/admin/enrollments/${enrollmentId}/view?ticket=${encodeURIComponent(ticket)}`;
  const viewer = await new Viewer(new WebSocket(url, { headers: { cookie: dash.cookie } })).opened();
  try {
    await viewer.waitFor('browser on the worker', (m) => m.type === 'status' && m.code === 'BROWSER_READY', 90_000);
    const shown = await viewer.waitFor('sign-in page', (m) => m.type === 'page' && m.loads >= 1, 30_000);
    const click = (action: string) => viewer.send({ type: 'mouse', action, x: spot.x, y: spot.y, button: 'left', click_count: 1 });
    click('down');
    click('up');
    viewer.send({ type: 'text', text: s.username });
    viewer.send({ type: 'key', key: 'Tab', modifiers: 0 });
    viewer.send({ type: 'text', text: s.password });
    viewer.send({ type: 'key', key: 'Enter', modifiers: 0 });
    await viewer.waitFor('page after signing in', (m) => m.type === 'page' && m.loads > shown.loads, 30_000);
    viewer.send({ type: 'finish' });
    const ended = await viewer.waitFor('end of the sign-in', (m) => m.type === 'ended', 30_000);
    if (ended.state !== 'COMPLETED') throw new Error(`the sign-in ended ${ended.state} (${ended.reason ?? 'no reason'})`);
    return { enrollmentId, frames: viewer.frames, endedState: ended.state };
  } finally {
    viewer.socket.close();
  }
}
