import { chromium } from 'playwright';
import { WebSocket, type RawData } from 'ws';
import { StepFailure, type Json } from './lib.js';

// The drill's remote sign-in, done the way a salesperson does it (and as test/e2e.enrollment.test.ts does it): sign in
// to the operator dashboard, press "Start sign-in" for the account, open the screen viewer, and drive the dealership
// worker's browser with clicks and keys only. The worker keeps the profile; no password or session token leaves it.
// STAGING ONLY: the account is a testmarket user the drill created.

const VIEWPORT = { width: 1280, height: 900 };

/** The cookie pairs ("name=value") a response sets, without their attributes. */
function cookiesOf(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(';')[0]!).filter((c) => !c.endsWith('='));
}

function csrfOf(html: string): string | null {
  return /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? /data-csrf="([^"]+)"/.exec(html)?.[1] ?? null;
}

async function dashboardCookie(cloudUrl: string, email: string, password: string): Promise<string> {
  const page = await fetch(`${cloudUrl}/admin/login`, { redirect: 'manual' });
  const csrf = csrfOf(await page.text());
  if (!csrf) throw new StepFailure('the dashboard sign-in page had no form', 'the cloud is not the staging cloud, or its dashboard failed', 'check the cloud log in the stack logs folder');
  const res = await fetch(`${cloudUrl}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookiesOf(page).join('; '), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, email, password, next: '/admin/jobs' }).toString(),
  });
  await res.text();
  if (res.status !== 303) {
    throw new StepFailure(`the dashboard refused the staff sign-in (HTTP ${res.status})`, 'wrong staff email or password', 'check META_LISTER_ADMIN_PASSWORD, or unset it to use the staging admin');
  }
  return cookiesOf(res).join('; ');
}

async function pageCsrf(cloudUrl: string, cookie: string, path: string): Promise<{ html: string; csrf: string }> {
  const res = await fetch(cloudUrl + path, { headers: { cookie }, redirect: 'manual' });
  const html = await res.text();
  const csrf = csrfOf(html);
  if (res.status !== 200 || !csrf) throw new StepFailure(`the dashboard page ${path} did not open (HTTP ${res.status})`, 'the dashboard session expired or the account is not visible to this staff user', 'run the drill again');
  return { html, csrf };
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

export interface SignIn {
  cloudUrl: string;
  testmarketUrl: string;
  staffEmail: string;
  staffPassword: string;
  accountId: string;
  username: string;
  password: string;
}

/** Signs one account in through the dashboard viewer. Resolves when the sign-in ended COMPLETED. */
export async function remoteSignIn(s: SignIn): Promise<void> {
  const cookie = await dashboardCookie(s.cloudUrl, s.staffEmail, s.staffPassword);
  const enrollPath = `/admin/accounts/${s.accountId}/enroll`;
  let page = await pageCsrf(s.cloudUrl, cookie, enrollPath);
  if (!page.html.includes('data-enrollment-id=')) {
    const start = await fetch(s.cloudUrl + enrollPath, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: page.csrf }).toString(),
    });
    await start.text();
    page = await pageCsrf(s.cloudUrl, cookie, enrollPath);
  }
  const enrollmentId = /data-enrollment-id="([^"]+)"/.exec(page.html)?.[1];
  if (!enrollmentId) {
    const notice = /class="problem">([^<]+)</.exec(page.html)?.[1] ?? /<p class="notice">([^<]+)</.exec(page.html)?.[1] ?? 'no notice shown';
    throw new StepFailure(`"Start sign-in" did not open a sign-in session (${notice.trim()})`, 'the worker is offline or the account is not in a state that can sign in', `check the worker: ${'node --import tsx scripts/staging/staging.ts status --dir <dir>'}`);
  }
  const ticketRes = await fetch(`${s.cloudUrl}/admin/enrollments/${enrollmentId}/ticket`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: page.csrf }).toString(),
  });
  if (!ticketRes.ok) throw new StepFailure(`the viewer ticket was refused (HTTP ${ticketRes.status})`, 'the sign-in session ended before the screen opened', 'run the drill again');
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const spot = await usernameSpot(s.testmarketUrl);
  const url = `${s.cloudUrl.replace(/^http/, 'ws')}/admin/enrollments/${enrollmentId}/view?ticket=${encodeURIComponent(ticket)}`;
  const viewer = await new Viewer(new WebSocket(url, { headers: { cookie } })).opened();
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
  } finally {
    viewer.socket.close();
  }
}
