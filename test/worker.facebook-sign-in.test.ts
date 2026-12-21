import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { createPairingCode } from '../src/cloud/services/devices.js';
import { startEnrollment, startSessionCheck } from '../src/cloud/services/enrollment.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import {
  ENROLLMENT_SIGN_IN_PATHS,
  facebookAddressProblem,
  facebookSignInEnabled,
  normalizeFacebookHandle,
  PROTOCOL_VERSION,
  signInPathFor,
  type AccountTarget,
  type DeviceEnrollmentMessage,
  type SessionState,
} from '../src/shared/protocol.js';
import {
  FACEBOOK_SESSION_CHECK_URL,
  FACEBOOK_SIGN_IN_ORIGINS,
  facebookAdapter,
  facebookScreenShown,
  facebookSessionStateFor,
  PlatformNotSupportedError,
  UnrecognisedSessionPageError,
} from '../src/worker/adapters/facebook.js';
import { adapterFor, GateNotPassedError } from '../src/worker/adapters/registry.js';
import type { AdapterContext } from '../src/worker/adapters/types.js';
import type { BrowserSupervisor } from '../src/worker/browser.js';
import { CloudClient } from '../src/worker/cloud-client.js';
import { EnrollmentSession, runEnrollment, signInUrl, type EnrollmentLimits, type EnrollmentTransport } from '../src/worker/enrollment.js';
import type { ExecutorDeps } from '../src/worker/executor.js';
import type { Journal } from '../src/worker/journal.js';
import type { PhotoCache } from '../src/worker/photos.js';
import {
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  FAKE_FEED_COLOUR,
  fakeLaunchArgs,
  isFakeOrLocal,
  mapFakeFacebook,
  OUTSIDE_LANDING,
  startFakeFacebook,
  type FakeFacebook,
  type FakeFacebookMapping,
} from './fixtures/facebook-fake/server.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';

/*
 * Facebook sign-in and session check, worker side (task sgn-1). SIMULATED: every Facebook page here comes from the
 * local fake in test/fixtures/facebook-fake, served as https://www.facebook.com inside the test browser only. Nothing
 * here says anything about the real Facebook. Every browser test also fails if anything that is not this machine or the
 * fake answered, or if a request for any other host was made that the test did not cause on purpose (and see stopped).
 */

const ON = { META_LISTER_FACEBOOK_SIGN_IN: 'enabled' };
const FB = 'https://www.facebook.com';

let fake: FakeFacebook;
let browser: Browser;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(20);
  }
}

class FakeTransport implements EnrollmentTransport {
  readonly frames: Buffer[] = [];
  readonly controls: DeviceEnrollmentMessage[] = [];
  /** Pictures and control messages in the order they were sent (#493). */
  readonly sent: ({ frame: Buffer } | { control: DeviceEnrollmentMessage })[] = [];
  /** For each screen message (#493), what the fake had been asked at that moment. */
  readonly hitsAtScreen: string[][] = [];
  /** Called as each picture is sent, so a test can note where the tab was at that moment. */
  onFrame: (() => void) | null = null;
  sendFrame(jpeg: Buffer): boolean {
    this.frames.push(jpeg);
    this.sent.push({ frame: jpeg });
    this.onFrame?.();
    return true;
  }
  sendControl(message: DeviceEnrollmentMessage): void {
    this.controls.push(message);
    this.sent.push({ control: message });
    if (message.type === 'screen') this.hitsAtScreen.push([...fake.hits]);
  }
  /** The screen messages (#493), in order. */
  screens(): DeviceEnrollmentMessage[] {
    return this.controls.filter((m) => m.type === 'screen');
  }
  /** The pictures sent after the nth screen message (counted from 1; 0 is before the first) and before the next one. */
  framesInScreen(n: number): Buffer[] {
    let seen = 0;
    const out: Buffer[] = [];
    for (const item of this.sent) {
      if ('control' in item && item.control.type === 'screen') seen++;
      else if ('frame' in item && seen === n) out.push(item.frame);
    }
    return out;
  }
  blocked(): number {
    let blocked = 0;
    for (const m of this.controls) if (m.type === 'page') blocked = m.blocked;
    return blocked;
  }
}

const fbAccount = (over: Partial<AccountTarget> = {}): AccountTarget => ({
  account_id: 'acc_fb_test',
  platform: 'facebook_marketplace',
  platform_base_url: FB,
  expected_handle: FAKE_FB_USER.vanity,
  ...over,
});

const limits = (over: Partial<EnrollmentLimits> = {}): EnrollmentLimits => ({
  idleMs: 60_000,
  maxMs: 120_000,
  maxFps: 8,
  inputPerSecond: 40,
  inputBurst: 80,
  ...over,
});

/** A fresh browser context with the fake mapped in. The caller closes it. */
async function fakeContext(): Promise<{ context: BrowserContext; mapping: FakeFacebookMapping }> {
  const context = await browser.newContext({ ...FAKE_CONTEXT_OPTIONS, viewport: { width: 1280, height: 900 } });
  const mapping = await mapFakeFacebook(context);
  return { context, mapping };
}

/**
 * Only this machine and the fake answered. No request for any other host was made except `expected` (ones the test
 * causes on purpose), and each of those failed inside the browser: nothing reached the catch-all route either.
 */
function expectNoLeak(mapping: FakeFacebookMapping, expected: string[] = []): void {
  expect(mapping.leaks).toEqual([]);
  expect(mapping.answered.filter((u) => !isFakeOrLocal(u))).toEqual([]);
  const foreign = mapping.requests.filter((u) => !isFakeOrLocal(u));
  expect(foreign.filter((u) => !expected.includes(u))).toEqual([]);
  for (const url of foreign) expect(mapping.failures.has(url), `${url} failed in the browser`).toBe(true);
}

/**
 * How many of these pictures show the fake news feed (#493): each is decoded in a blank tab of its own browser context
 * (no network) and its lower middle is compared with the feed's colour, which fills the whole feed window.
 */
async function feedPictures(frames: Buffer[]): Promise<number> {
  if (frames.length === 0) return 0;
  const probe = await browser.newPage();
  try {
    return await probe.evaluate(
      async ({ list, colour }) => {
        let feed = 0;
        for (const b64 of list) {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const draw = canvas.getContext('2d')!;
          draw.drawImage(bitmap, 0, 0);
          const [r, g, b] = draw.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height * 0.8), 1, 1).data;
          if (Math.abs(r! - colour.r) < 50 && Math.abs(g! - colour.g) < 50 && Math.abs(b! - colour.b) < 50) feed++;
        }
        return feed;
      },
      { list: frames.map((f) => f.toString('base64')), colour: { r: FAKE_FEED_COLOUR.r, g: FAKE_FEED_COLOUR.g, b: FAKE_FEED_COLOUR.b } },
    );
  } finally {
    await probe.context().close();
  }
}

/**
 * A page off the sign-in site that repaints all the time and has a focused box that says when anything is typed into
 * it. It also says every 100 ms that it is still there: Chrome holds back every command for the page itself while the
 * tab is on its way somewhere, so a test listens to the page instead of looking into it. It fills the window in the
 * fake feed's colour, so feedPictures() finds any picture of it by what the picture shows (#496).
 */
const AWAY_PAGE_URL = `data:text/html,${encodeURIComponent(
  `<style>html,body{margin:0;min-height:100%;background:${FAKE_FEED_COLOUR.css}}</style>` +
    '<input id="away-box" autofocus><div id="spin" style="width:40px;height:40px;background:red"></div>' +
    '<script>const box=document.getElementById("away-box");box.focus();let n=0;' +
    'box.addEventListener("input",()=>console.log("away-typed"));' +
    'setInterval(()=>{document.getElementById("spin").style.marginLeft=(n++%200)+"px"},30);' +
    'setInterval(()=>console.log("away-here"),100)</script>',
)}`;

beforeAll(async () => {
  fake = await startFakeFacebook();
  browser = await chromium.launch({ headless: true, args: fakeLaunchArgs(fake) });
});

afterAll(async () => {
  await browser?.close();
  await fake?.close();
});

beforeEach(() => {
  fake.meMode = 'session';
  fake.signedIn = false;
  fake.hits.length = 0;
  fake.logins = 0;
  fake.releaseHeld();
  fake.outsideHits.length = 0;
});

describe('settings', () => {
  it('turns on only for the exact value "enabled"', () => {
    expect(facebookSignInEnabled(ON)).toBe(true);
    for (const value of [undefined, '', 'yes', 'Enabled', 'ENABLED', '1', 'true', ' enabled', 'enabled ']) {
      expect(facebookSignInEnabled({ META_LISTER_FACEBOOK_SIGN_IN: value })).toBe(false);
    }
    expect(facebookSignInEnabled({})).toBe(false);
  });

  it('has a Facebook sign-in path only when on, and leaves the old table without Facebook for old workers and clouds', () => {
    expect(ENROLLMENT_SIGN_IN_PATHS).toEqual({ testmarket: '/login' });
    expect(signInPathFor('testmarket', { facebookSignIn: false })).toBe('/login');
    expect(signInPathFor('testmarket', { facebookSignIn: true })).toBe('/login');
    expect(signInPathFor('facebook_marketplace', { facebookSignIn: false })).toBeNull();
    expect(signInPathFor('facebook_marketplace', { facebookSignIn: true })).toBe('/login/');
    expect(signInPathFor('craigslist', { facebookSignIn: true })).toBeNull();
    expect(signInPathFor('__proto__', { facebookSignIn: true })).toBeNull();
  });

  it('builds the Facebook sign-in address only from exactly https://www.facebook.com, and only when on', () => {
    expect(() => signInUrl(fbAccount())).toThrow(GateNotPassedError);
    expect(() => signInUrl(fbAccount(), { facebookSignIn: false })).toThrow(GateNotPassedError);
    expect(signInUrl(fbAccount(), { facebookSignIn: true })).toBe('https://www.facebook.com/login/');
    expect(signInUrl(fbAccount({ platform_base_url: 'https://www.facebook.com/' }), { facebookSignIn: true })).toBe('https://www.facebook.com/login/');
    for (const bad of [
      'http://www.facebook.com',
      'https://facebook.com',
      'https://m.facebook.com',
      'https://web.facebook.com',
      'https://www.facebook.com:8443',
      'https://www.facebook.com/pages',
      'https://www.facebook.com/?next=x',
      'https://www.facebook.com/#x',
      'https://user:pw@www.facebook.com',
      'https://www.facebook.com.foreign.example',
      'https://127.0.0.1',
    ]) {
      expect(() => signInUrl(fbAccount({ platform_base_url: bad }), { facebookSignIn: true }), bad).toThrow(GateNotPassedError);
      expect(facebookAddressProblem(bad), bad).not.toBeNull();
    }
    expect(() => signInUrl(fbAccount({ platform_base_url: null }), { facebookSignIn: true })).toThrow(/no platform_base_url/);
    // The setting never widens testmarket: a public address is still refused.
    expect(() => signInUrl({ ...fbAccount(), platform: 'testmarket', platform_base_url: FB }, { facebookSignIn: true })).toThrow(GateNotPassedError);
  });

  it('normalises a handle to the vanity name or the numeric id', () => {
    expect(normalizeFacebookHandle('Jane.Seller.42')).toBe('jane.seller.42');
    expect(normalizeFacebookHandle(' @jane.seller.42 ')).toBe('jane.seller.42');
    expect(normalizeFacebookHandle('https://www.facebook.com/jane.seller.42/')).toBe('jane.seller.42');
    expect(normalizeFacebookHandle('facebook.com/jane.seller.42')).toBe('jane.seller.42');
    expect(normalizeFacebookHandle('https://m.facebook.com/jane.seller.42?ref=bookmarks')).toBe('jane.seller.42');
    expect(normalizeFacebookHandle('100012345678901')).toBe('100012345678901');
    expect(normalizeFacebookHandle('https://www.facebook.com/profile.php?id=100012345678901&sk=about')).toBe('100012345678901');
    for (const bad of [null, undefined, '', 'abc', 'me', 'login', 'checkpoint', 'profile.php', 'home.php', 'jane seller', 'jane..seller', '.jane.seller',
      'https://www.facebook.com/', 'https://www.facebook.com/profile.php?id=abc', 'https://www.facebook.com/groups/123', 'https://foreign.example/jane.seller.42']) {
      expect(normalizeFacebookHandle(bad), String(bad)).toBeNull();
    }
  });
});

describe('adapter registry', () => {
  it('hands out the Facebook adapter only with the worker setting on; jobs (no option) still stop at the gate', () => {
    expect(() => adapterFor('facebook_marketplace')).toThrow(GateNotPassedError);
    expect(() => adapterFor('facebook_marketplace', { facebookSignIn: false })).toThrow(GateNotPassedError);
    expect(adapterFor('facebook_marketplace', { facebookSignIn: true })).toBe(facebookAdapter);
    expect(() => adapterFor('craigslist', { facebookSignIn: true })).toThrow(GateNotPassedError);
  });

  it('allows exactly one https origin for Facebook, no wildcard and no http', () => {
    expect(FACEBOOK_SIGN_IN_ORIGINS).toEqual(['https://www.facebook.com']);
    expect(Object.isFrozen(FACEBOOK_SIGN_IN_ORIGINS)).toBe(true);
  });
});

describe('Facebook session check: reading the final address', () => {
  const H = FAKE_FB_USER.vanity;
  it.each<[string, string | null, SessionState | null]>([
    [`${FB}/login/?next=https%3A%2F%2Fwww.facebook.com%2Fme`, H, 'LOGGED_OUT'],
    [`${FB}/login.php`, H, 'LOGGED_OUT'],
    [`${FB}/login`, H, 'LOGGED_OUT'],
    [`${FB}/checkpoint/1501092823525282/`, H, 'CHALLENGED'],
    [`${FB}/two_step_verification/authentication/?x=1`, H, 'CHALLENGED'],
    [`${FB}/two_factor/`, H, 'CHALLENGED'],
    [`${FB}/auth_platform/codesubmit/`, H, 'CHALLENGED'],
    [`${FB}/${H}`, H, 'LOGGED_IN'],
    [`${FB}/${H}/`, 'Jane.Seller.42', 'LOGGED_IN'],
    [`${FB}/${H}`, `${FB}/${H}`, 'LOGGED_IN'],
    [`${FB}/profile.php?id=${FAKE_FB_USER.id}`, FAKE_FB_USER.id, 'LOGGED_IN'],
    [`${FB}/profile.php?id=${FAKE_FB_USER.id}`, `${FB}/profile.php?id=${FAKE_FB_USER.id}`, 'LOGGED_IN'],
    [`${FB}/someone.else.77`, H, 'WRONG_ACCOUNT'],
    [`${FB}/profile.php?id=999999`, FAKE_FB_USER.id, 'WRONG_ACCOUNT'],
    [`${FB}/${H}`, null, 'WRONG_ACCOUNT'],
    [`${FB}/${H}`, 'not a handle!', 'WRONG_ACCOUNT'],
    [`${FB}/me`, H, null],
    [`${FB}/`, H, null],
    [`${FB}/home.php`, H, null],
    [`${FB}/groups/123/`, H, null],
    [`${FB}/profile.php`, H, null],
    [`http://www.facebook.com/${H}`, H, null],
    [`https://m.facebook.com/${H}`, H, null],
    [`https://foreign.example/${H}`, H, null],
    ['about:blank', H, null],
    ['chrome-error://chromewebdata/', H, null],
    ['not a url', H, null],
  ])('%s with expected %s -> %s', (url, expected, state) => {
    expect(facebookSessionStateFor(url, expected)).toBe(state);
  });
});

describe('Facebook sign-in screen: the show-list (#493)', () => {
  const H = FAKE_FB_USER.vanity;
  it.each<[string, boolean]>([
    // Sign-in pages: the same ones the session check reads as LOGGED_OUT.
    [`${FB}/login/`, true],
    [`${FB}/login`, true],
    [`${FB}/login/?next=https%3A%2F%2Fwww.facebook.com%2F`, true],
    [`${FB}/login.php`, true],
    [`${FB}/login/device-based/regular/login/`, true],
    [`${FB}/login/identify/?ctx=recover`, true],
    [`${FB}/LOGIN/`, true],
    // Security checks: the ones it reads as CHALLENGED.
    [`${FB}/checkpoint/1501092823525282/`, true],
    [`${FB}/checkpoint`, true],
    [`${FB}/two_step_verification/authentication/?encrypted_context=x`, true],
    [`${FB}/two_step_verification/two_factor/`, true],
    [`${FB}/two_factor/`, true],
    [`${FB}/auth_platform/codesubmit/`, true],
    // Facebook's password-recovery pages (owner choice on #493): the forgotten-password flow is part of signing in.
    [`${FB}/recover`, true],
    [`${FB}/recover/initiate`, true],
    [`${FB}/recover/initiate/?ldata=x&privacy_mutation_token=y`, true],
    [`${FB}/recover/code`, true],
    [`${FB}/recover/code/?n=1`, true],
    [`${FB}/recover/password`, true],
    [`${FB}/recover/password/?u=1&n=2`, true],
    [`${FB}/RECOVER/initiate/`, true],
    // Chrome's own "site can't be reached" page, shown today.
    ['chrome-error://chromewebdata/', true],
    // Everything else on the site is hidden: the feed, profiles, Marketplace, messages, help, look-alike paths.
    [FB, false],
    [`${FB}/`, false],
    [`${FB}/?sk=h_chr`, false],
    [`${FB}/home.php`, false],
    [`${FB}/me`, false],
    [`${FB}/${H}`, false],
    [`${FB}/profile.php?id=${FAKE_FB_USER.id}`, false],
    [`${FB}/marketplace/you/selling`, false],
    [`${FB}/messages/t/123/`, false],
    [`${FB}/help/`, false],
    [`${FB}/loginx`, false],
    [`${FB}/logout.php`, false],
    [`${FB}/checkpointer/`, false],
    [`${FB}/groups/123/?next=/login/`, false],
    [`${FB}/recovery-help`, false],
    [`${FB}/recoverx`, false],
    [`${FB}/recovery/`, false],
    [`${FB}/help/recover/`, false],
    [`${FB}/groups/123/?next=/recover/`, false],
    // Other origins and odd addresses: never shown (the navigation guard's business).
    ['http://www.facebook.com/login/', false],
    ['https://m.facebook.com/login/', false],
    ['https://web.facebook.com/checkpoint/1/', false],
    ['https://foreign.example/login/', false],
    ['https://m.facebook.com/recover/initiate/', false],
    ['https://foreign.example/recover/', false],
    ['about:blank', false],
    ['data:text/html,<h1>x</h1>', false],
    ['chrome://settings/', false],
    ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/bridge/activate.html', false],
    ['not a url', false],
  ])('%s -> %s', (url, shown) => {
    expect(facebookScreenShown(url)).toBe(shown);
  });

  it('reuses the session check\'s own reading: shown where it answers LOGGED_OUT or CHALLENGED, and on password recovery', () => {
    for (const path of ['/login/', '/login.php', '/checkpoint/1/', '/two_step_verification/x', '/two_factor/', '/auth_platform/x', '/', '/me', `/${H}`]) {
      const state = facebookSessionStateFor(`${FB}${path}`, H);
      expect(facebookScreenShown(`${FB}${path}`), path).toBe(state === 'LOGGED_OUT' || state === 'CHALLENGED');
    }
    // Password recovery is shown, but the session check still does not read it: a check that lands there is "not signed in".
    expect(facebookScreenShown(`${FB}/recover/initiate/`)).toBe(true);
    expect(facebookSessionStateFor(`${FB}/recover/initiate/`, H)).toBeNull();
  });
});

/** A page that allows only goto and url and records each call. Touching anything else fails the test. */
function strictPage(finalUrl: string | (() => never)): { page: Page; calls: string[] } {
  const calls: string[] = [];
  const page = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'goto') {
          return async (url: string) => {
            calls.push(`goto ${url}`);
            if (typeof finalUrl === 'function') finalUrl();
            return null;
          };
        }
        if (prop === 'url') {
          return () => {
            calls.push('url');
            return finalUrl as string;
          };
        }
        if (prop === 'then') return undefined;
        throw new Error(`the adapter touched page.${String(prop)}`);
      },
    },
  ) as Page;
  return { page, calls };
}

const ctxFor = (page: Page, account = fbAccount()): AdapterContext => ({ page, account, photoBytes: () => Promise.reject(new Error('no photos')) });

describe('Facebook adapter', () => {
  it('opens /me once and reads only the final address', async () => {
    const { page, calls } = strictPage(`${FB}/${FAKE_FB_USER.vanity}`);
    expect(await facebookAdapter.checkSession(ctxFor(page))).toBe('LOGGED_IN');
    expect(calls).toEqual(['goto https://www.facebook.com/me', 'url']);
  });

  it('answers an unrecognised page with an error, never LOGGED_IN, and does not retry a failed load', async () => {
    const unknown = strictPage(`${FB}/me`);
    await expect(facebookAdapter.checkSession(ctxFor(unknown.page))).rejects.toBeInstanceOf(UnrecognisedSessionPageError);
    const failing = strictPage(() => {
      throw new Error('net::ERR_ABORTED');
    });
    await expect(facebookAdapter.checkSession(ctxFor(failing.page))).rejects.toThrow('net::ERR_ABORTED');
    expect(failing.calls).toEqual(['goto https://www.facebook.com/me']);
  });

  it('refuses listing, inbox and reply work with a typed error before touching the page', async () => {
    const { page, calls } = strictPage(`${FB}/`);
    const ctx = ctxFor(page);
    const attempts: Promise<unknown>[] = [
      facebookAdapter.findListing(ctx, { vin: 'x', stock_number: 'y' }),
      facebookAdapter.getListing(ctx, 'x'),
      facebookAdapter.createListing(ctx, {} as never),
      facebookAdapter.updateListing(ctx, 'x', {} as never),
      facebookAdapter.retireListing(ctx, 'x'),
      facebookAdapter.readInbox(ctx),
      facebookAdapter.sendReply(ctx, 't', 'hello'),
      facebookAdapter.findReply(ctx, 't', 'm', 'hello'),
    ];
    for (const attempt of attempts) await expect(attempt).rejects.toBeInstanceOf(PlatformNotSupportedError);
    expect(calls).toEqual([]);
    expect(facebookAdapter.absenceIsDefinitive).toBe(false);
  });

  it.each<[FakeFacebook['meMode'], string | null, SessionState | 'not signed in']>([
    ['logged_out', FAKE_FB_USER.vanity, 'LOGGED_OUT'],
    ['checkpoint', FAKE_FB_USER.vanity, 'CHALLENGED'],
    ['two_step', FAKE_FB_USER.vanity, 'CHALLENGED'],
    ['vanity', FAKE_FB_USER.vanity, 'LOGGED_IN'],
    ['vanity', `https://www.facebook.com/${FAKE_FB_USER.vanity}`, 'LOGGED_IN'],
    ['profile_id', FAKE_FB_USER.id, 'LOGGED_IN'],
    ['profile_id', FAKE_FB_USER.vanity, 'WRONG_ACCOUNT'],
    ['other_vanity', FAKE_FB_USER.vanity, 'WRONG_ACCOUNT'],
    ['stay', FAKE_FB_USER.vanity, 'not signed in'],
    ['home', FAKE_FB_USER.vanity, 'not signed in'],
    ['foreign', FAKE_FB_USER.vanity, 'not signed in'],
  ])('in a browser against the fake: /me in mode %s, expected %s -> %s', async (mode, expected, wanted) => {
    fake.meMode = mode;
    const { context, mapping } = await fakeContext();
    try {
      const page = await context.newPage();
      const result = facebookAdapter.checkSession(ctxFor(page, fbAccount({ expected_handle: expected })));
      if (wanted === 'not signed in') await expect(result).rejects.toThrow();
      else expect(await result).toBe(wanted);
      expect(fake.hits.filter((h) => h.startsWith('GET /me'))).toHaveLength(1); // one load, no retry
      expectNoLeak(mapping, mode === 'foreign' ? ['https://foreign.example/landing'] : []);
    } finally {
      await context.close();
    }
  });
});

describe('sign-in tab behind the Facebook navigation guard', () => {
  let context: BrowserContext;
  let mapping: FakeFacebookMapping;
  let transport: FakeTransport;
  let session: EnrollmentSession;
  let page: Page;
  const lines: string[] = [];

  beforeEach(async () => {
    ({ context, mapping } = await fakeContext());
    transport = new FakeTransport();
    lines.length = 0;
    session = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits(),
      logger: createLogger({ svc: 'fb-test' }, (line) => lines.push(line)),
      facebookSignIn: true,
    });
    await session.start();
    page = session.currentPage!;
  });

  afterEach(async () => {
    await session.stop('TEST_OVER');
    await context.close();
  });

  it('refuses to open without the worker setting', () => {
    expect(
      () => new EnrollmentSession({ context, account: fbAccount(), adapter: facebookAdapter, transport, limits: limits(), logger: silentLogger }),
    ).toThrow(GateNotPassedError);
  });

  it('opens https://www.facebook.com/login/ and lets same-site sub-resources and CDN pictures load', async () => {
    expect(page.url()).toBe('https://www.facebook.com/login/');
    expect(await page.locator('[data-testid=fake-login]').count()).toBe(1);
    await until(() => page.evaluate(() => (document.getElementById('cdn-image') as HTMLImageElement).complete));
    expect(await page.evaluate(() => (document.getElementById('cdn-image') as HTMLImageElement).naturalWidth)).toBe(1);
    expectNoLeak(mapping);
  });

  it('answers every passkey request at once with NotAllowedError, shows no passkey window and creates no passkey (sgn-7)', async () => {
    // Each request allows 20 s. Without the refusal Chromium 156 waited 24 to 90 s here (measured 2026-11-30) behind
    // a window the viewer never sees; with it the answer comes in milliseconds.
    const probe = (kind: string) =>
      page.evaluate(async (k) => {
        const challenge = crypto.getRandomValues(new Uint8Array(32));
        const user = { id: new Uint8Array(8), name: 'u', displayName: 'u' };
        const pubKeyCredParams = [{ type: 'public-key' as const, alg: -7 }];
        const t0 = performance.now();
        try {
          if (k === 'get-allow')
            await navigator.credentials.get({
              publicKey: { challenge, timeout: 20_000, allowCredentials: [{ type: 'public-key', id: crypto.getRandomValues(new Uint8Array(16)) }] },
            });
          else if (k === 'get-discoverable') await navigator.credentials.get({ publicKey: { challenge, timeout: 20_000, userVerification: 'discouraged' } });
          else if (k === 'create')
            await navigator.credentials.create({ publicKey: { challenge, timeout: 20_000, rp: { name: 't' }, user, pubKeyCredParams } });
          else
            await navigator.credentials.create({
              publicKey: { challenge, timeout: 20_000, rp: { name: 't' }, user, pubKeyCredParams, authenticatorSelection: { userVerification: 'discouraged' } },
            });
          return { result: 'resolved', ms: performance.now() - t0 };
        } catch (err) {
          return { result: (err as Error).name, ms: performance.now() - t0 };
        }
      }, kind);
    const kinds = ['get-allow', 'get-discoverable', 'create', 'create-discouraged'];
    for (const kind of kinds) {
      const answer = await probe(kind);
      expect(answer.result, kind).toBe('NotAllowedError');
      expect(answer.ms, kind).toBeLessThan(2_000);
    }
    // Still so after the tab moved to another page of the site.
    await page.goto(`${FB}/login/`, { waitUntil: 'domcontentloaded' });
    for (const kind of kinds) expect((await probe(kind)).result, `${kind} after a navigation`).toBe('NotAllowedError');
    expect(lines.join('\n')).not.toContain('passkey refusal not set');
    expectNoLeak(mapping);
  });

  it.each([
    ['a foreign site', '#foreign', 'https://foreign.example/phish'],
    ['plain http', '#plain-http', 'http://www.facebook.com/login/'],
    ['the mobile site', '#mobile', 'https://m.facebook.com/login/'],
  ])('cancels a top-level move to %s before it leaves the browser', async (_name, selector, target) => {
    const before = transport.blocked();
    await page.click(selector);
    await until(() => transport.blocked() > before);
    await sleep(200);
    expect(page.url()).toBe('https://www.facebook.com/login/');
    // The guard's own abort in the page (the catch-all would say BLOCKED_BY_CLIENT, the DNS wall NAME_NOT_RESOLVED).
    expect(mapping.failures.get(target)).toBe('net::ERR_ABORTED');
    // The page guard and the hold on redirect hops both watch this request; whichever stops it, it is counted once.
    expect(transport.blocked()).toBe(before + 1);
    expectNoLeak(mapping, [target]);
  });

  it('cancels a same-site address that redirects to another site before the redirect leaves the browser', async () => {
    const before = transport.blocked();
    await page.click('#redirect-out');
    await until(() => transport.blocked() > before);
    await sleep(200);
    expect(page.url()).toBe('https://www.facebook.com/login/');
    expect(fake.hits).toContain('GET /out'); // the same-site address was asked for...
    expect(fake.outsideHits).toEqual([]); // ...and the other site never was, though it would answer here
    // Playwright reports a stopped redirect as a failure of the same-site address that redirected. The other site's
    // address is never even a request of this browser.
    expect(mapping.failures.get(`${FB}/out`)).toBe('net::ERR_ABORTED');
    expect(mapping.requests).not.toContain(OUTSIDE_LANDING);
    expect(transport.blocked()).toBe(before + 1); // one stop, counted once
    expectNoLeak(mapping);
  });

  it('still stops such a redirect after the tab has been on another page and back', async () => {
    // The hold is tied to the tab's own frame, which keeps its id when the tab moves to another page and back.
    let before = transport.blocked();
    await page.goto('data:text/html,<h1>elsewhere</h1>').catch(() => undefined);
    await until(() => transport.blocked() > before);
    await until(() => page.url() === 'https://www.facebook.com/login/');
    before = transport.blocked();
    await page.click('#redirect-out');
    await until(() => transport.blocked() > before);
    await sleep(200);
    expect(page.url()).toBe('https://www.facebook.com/login/');
    expect(fake.outsideHits).toEqual([]);
    expect(mapping.failures.get(`${FB}/out`)).toBe('net::ERR_ABORTED');
    expect(transport.blocked()).toBe(before + 1);
    expectNoLeak(mapping);
  });

  it('sends about: and data: pages back to the sign-in page', async () => {
    // A page script's move to about:blank: the backstop sends the tab back.
    let before = transport.blocked();
    await page.evaluate(() => {
      window.location.href = 'about:blank';
    }).catch(() => undefined);
    await until(() => transport.blocked() > before);
    await until(() => page.url() === 'https://www.facebook.com/login/');
    // A page script's move to data: never happens: Chrome itself refuses top-level data: addresses from pages.
    await page.evaluate(() => {
      window.location.href = 'data:text/html,<h1>elsewhere</h1>';
    }).catch(() => undefined);
    await sleep(300);
    expect(page.url()).toBe('https://www.facebook.com/login/');
    // data: opened by the browser itself (as another program driving it could): the backstop sends it back too.
    before = transport.blocked();
    await page.goto('data:text/html,<h1>elsewhere</h1>').catch(() => undefined);
    await until(() => transport.blocked() > before);
    await until(() => page.url() === 'https://www.facebook.com/login/');
    expectNoLeak(mapping);
  });

  it('sends no picture and takes no input while the tab shows anything but the allowed site', async () => {
    const at: string[] = [];
    transport.onFrame = () => at.push(page.url());
    const said: string[] = [];
    page.on('console', (message) => said.push(message.text()));
    const heard = (word: string) => said.filter((text) => text === word).length;
    await session.handle({ type: 'viewer', connected: true });
    await until(() => at.length > 0);
    const before = transport.blocked();
    const away = at.length;
    // The way back to the sign-in page is held, so the tab stays on the other page while the test watches.
    fake.holdLogin = true;
    let shown = 0;
    try {
      await page.goto(AWAY_PAGE_URL, { timeout: 5_000 }).catch(() => undefined);
      await until(() => transport.blocked() > before); // the backstop is on its way back to the sign-in page
      await sleep(500); // a viewer would get pictures of the other page by now if any were sent
      expect(page.url()).toMatch(/^data:/);
      await session.handle({ type: 'text', text: 'typed while away' });
      const ticks = heard('away-here');
      await until(() => heard('away-here') >= ticks + 3); // the other page is still there, and the test can hear it
      expect.soft(heard('away-typed')).toBe(0);
      expect.soft(at.slice(away).filter((url) => !url.startsWith(`${FB}/`))).toEqual([]);
      expect.soft(await feedPictures(transport.frames), 'pictures that show the other page, sent while the tab was on it').toBe(0);
      shown = at.length;
    } finally {
      fake.releaseHeld();
    }
    await until(() => page.url() === 'https://www.facebook.com/login/');
    await until(() => at.length > shown); // pictures again once the sign-in page is back
    expect(at.filter((url) => !url.startsWith(`${FB}/`))).toEqual([]);
    expect(await feedPictures(transport.frames), 'pictures that show the other page, the ones sent after the tab was back included').toBe(0);
    expectNoLeak(mapping);
  });

  it('closes every page it did not open itself: window.open, noopener, middle click and another program', async () => {
    const strays: Page[] = [];
    context.on('page', (p) => strays.push(p));
    await page.click('#popup');
    await page.click('#noopener');
    await page.click('#noopener', { button: 'middle' });
    await context.newPage(); // someone else's tab in the same profile, during the sign-in
    await until(() => strays.length >= 4);
    await until(() => strays.every((p) => p.isClosed()));
    expect(context.pages()).toEqual([page]);
    expect(transport.blocked()).toBeGreaterThanOrEqual(4);
    expectNoLeak(mapping);
  });

  it('turns the salesperson\'s typing into a signed-in profile, checks it as LOGGED_IN and never logs the password', async () => {
    const at = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      return { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
    };
    const click = async (selector: string) => {
      const p = await at(selector);
      await session.handle({ type: 'mouse', action: 'down', ...p, button: 'left', click_count: 1 });
      await session.handle({ type: 'mouse', action: 'up', ...p, button: 'left', click_count: 1 });
    };
    await click('#email');
    await session.handle({ type: 'text', text: FAKE_FB_USER.email });
    await click('#pass');
    await session.handle({ type: 'text', text: FAKE_FB_USER.password });
    await session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
    await until(() => fake.signedIn);
    await session.handle({ type: 'finish' });
    await until(() => transport.controls.some((m) => m.type === 'check'));
    expect(transport.controls.find((m) => m.type === 'check')).toEqual({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });
    expect(session.lastSessionState).toBe('LOGGED_IN');
    const logged = lines.join('\n');
    expect(logged).toContain('LOGGED_IN');
    expect(logged).not.toContain(FAKE_FB_USER.password);
    expect(logged).not.toContain(FAKE_FB_USER.email);
    expect(transport.screens()).toEqual([{ type: 'screen', shown: false }]); // signed in: hidden, and LOGGED_IN keeps it so
    expectNoLeak(mapping);
  });

  describe('hides the screen on every page but sign-in and security checks (#493)', () => {
    /** A made-up extension page: the activation feature on, so the two navigation kinds are live (sgn-3). */
    const ACTIVATION = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/src/bridge/activate.html';
    const said: string[] = [];
    const heard = (word: string) => said.filter((text) => text === word).length;
    const spot = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      return { x: (box.x + box.width / 2) / 1280, y: (box.y + box.height / 2) / 900 };
    };
    const click = async (selector: string) => {
      const p = await spot(selector);
      await session.handle({ type: 'mouse', action: 'down', ...p, button: 'left', click_count: 1 });
      await session.handle({ type: 'mouse', action: 'up', ...p, button: 'left', click_count: 1 });
    };
    /** Signs in through the picture, as the salesperson does; the fake then sends the tab to its news feed. */
    const signIn = async () => {
      await click('#email');
      await session.handle({ type: 'text', text: FAKE_FB_USER.email });
      await click('#pass');
      await session.handle({ type: 'text', text: FAKE_FB_USER.password });
      await session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
      await until(() => fake.signedIn && page.url() === `${FB}/`);
      await page.waitForLoadState('load');
    };

    /** Replaces the outer session with one that has the activation page on (and these limits), watched by a viewer. */
    const reopen = async (over: Partial<EnrollmentLimits> = {}) => {
      await session.stop('REPLACED');
      transport = new FakeTransport();
      session = new EnrollmentSession({
        context,
        account: fbAccount(),
        adapter: facebookAdapter,
        transport,
        limits: limits(over),
        logger: createLogger({ svc: 'fb-test' }, (line) => lines.push(line)),
        facebookSignIn: true,
        extensionActivationUrl: ACTIVATION,
      });
      await session.start();
      page = session.currentPage!;
      said.length = 0;
      page.on('console', (message) => said.push(message.text()));
      await session.handle({ type: 'viewer', connected: true });
      await until(() => transport.frames.length > 0); // pictures of the login page
    };

    beforeEach(() => reopen());

    it('sends pictures of the login page, then none of the feed the login leads to, and hides before the feed is asked for', async () => {
      await signIn();
      await sleep(1_000); // a viewer would have pictures of the feed by now if any were sent
      expect(await feedPictures(transport.frames)).toBe(0);
      expect(await page.locator('[data-testid=fake-home]').count()).toBe(1); // the feed is really there, behind the cover
      expect(transport.screens()).toEqual([{ type: 'screen', shown: false }]);
      expect(transport.framesInScreen(1)).toHaveLength(0); // not one picture while hidden
      // The screen went hidden while the site had been asked only for the login: the feed's own request was held until
      // the pictures had stopped, so not even a picture taken during the move can show it.
      expect(transport.hitsAtScreen[0]).toContain('POST /login/device-based/regular/login/');
      expect(transport.hitsAtScreen[0]).not.toContain('GET /');
      expect(fake.hits).toContain('GET /');
      expectNoLeak(mapping);
    });

    it('ignores clicks, keys, text and both navigation kinds while hidden', async () => {
      await signIn();
      await until(() => transport.screens().length > 0);
      const hitsBefore = fake.hits.length;
      await click('#feed-box');
      await session.handle({ type: 'text', text: 'typed while hidden' });
      await session.handle({ type: 'key', key: 'Backspace', modifiers: 0 });
      await session.handle({ type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 400 });
      await session.handle({ type: 'open_activation' });
      await sleep(300);
      await session.handle({ type: 'back_to_sign_in' });
      await sleep(500);
      expect(heard('feed-typed')).toBe(0);
      expect(await page.inputValue('#feed-box')).toBe('');
      expect(page.url()).toBe(`${FB}/`);
      expect(fake.hits.slice(hitsBefore)).toEqual([]); // the tab was not moved anywhere
      expect(await feedPictures(transport.frames)).toBe(0);
      expectNoLeak(mapping);
    });

    it('shows the page again when the check does not find the account signed in, until the tab moves on', async () => {
      await signIn();
      await until(() => transport.screens().length === 1);
      fake.meMode = 'logged_out'; // the check is sent to the login page: not signed in
      await session.handle({ type: 'finish' });
      await until(() => transport.controls.some((m) => m.type === 'check'));
      expect(transport.controls.find((m) => m.type === 'check')).toEqual({ type: 'check', trigger: 'finish', session_state: 'LOGGED_OUT' });
      await until(() => transport.screens().length === 2);
      expect(transport.screens()[1]).toEqual({ type: 'screen', shown: true });
      expect(transport.framesInScreen(1)).toHaveLength(0); // nothing while hidden
      await until(() => transport.framesInScreen(2).length > 0);
      expect(await feedPictures(transport.framesInScreen(2))).toBeGreaterThan(0); // the page the salesperson is on
      // Input reaches it again.
      await click('#feed-box');
      await session.handle({ type: 'text', text: 'x' });
      await until(() => heard('feed-typed') > 0);
      // The next move of the tab to a hidden page hides it again, before that page is even asked for.
      const hitsBefore = fake.hits.length;
      await page.goto(`${FB}/home.php`, { waitUntil: 'load' });
      await until(() => transport.screens().length === 3);
      expect(transport.screens()[2]).toEqual({ type: 'screen', shown: false });
      expect(transport.hitsAtScreen[2].slice(hitsBefore)).not.toContain('GET /home.php');
      expect(fake.hits.slice(hitsBefore)).toContain('GET /home.php');
      expectNoLeak(mapping);
    });

    it('does not show the screen again on an answer from a check that began before the screen was hidden', async () => {
      // The salesperson presses Enter and then "I'm signed in" at once: the check looks while the sign-in is still on
      // its way, so its "not signed in" is out of date by the time the tab lands on the feed.
      fake.meMode = 'logged_out';
      fake.holdLogin = true; // the check's way to the login page waits until the sign-in has landed
      const pressed = session.handle({ type: 'finish' });
      await until(() => fake.hits.some((hit) => hit.startsWith('GET /login/?next=')));
      await page.fill('#email', FAKE_FB_USER.email);
      await page.fill('#pass', FAKE_FB_USER.password);
      await page.press('#pass', 'Enter');
      await until(() => transport.screens().length === 1);
      expect(transport.screens()[0]).toEqual({ type: 'screen', shown: false });
      fake.releaseHeld();
      await pressed;
      expect(transport.controls.find((m) => m.type === 'check')).toMatchObject({ trigger: 'finish', session_state: 'LOGGED_OUT' });
      await sleep(1_000); // a show would have gone out by now
      expect(transport.screens()).toEqual([{ type: 'screen', shown: false }]);
      expect(transport.framesInScreen(1)).toHaveLength(0);
      expect(await feedPictures(transport.frames)).toBe(0);
      expectNoLeak(mapping);
    });

    it('a timeout check that finds no sign-in keeps the screen hidden: that sign-in is over', async () => {
      await reopen({ idleMs: 3_000 });
      await signIn();
      await until(() => transport.screens().length === 1);
      fake.meMode = 'logged_out';
      await until(() => transport.controls.some((m) => m.type === 'check'), 10_000); // quiet for 3 s: the last look
      expect(transport.controls.find((m) => m.type === 'check')).toMatchObject({ trigger: 'timeout' });
      await sleep(500);
      expect(transport.screens()).toEqual([{ type: 'screen', shown: false }]);
      expectNoLeak(mapping);
    });

    it('shows a security check the site moves the tab to from the feed, with no picture of the feed', async () => {
      await signIn();
      await until(() => transport.screens().length === 1);
      // The feed's own script moves the tab on, as Facebook does when it asks for a security check after login.
      await page.evaluate(() => {
        location.href = '/checkpoint/1501092823525282/';
      });
      await until(() => transport.screens().length === 2);
      expect(page.url()).toBe(`${FB}/checkpoint/1501092823525282/`);
      expect(transport.screens()[1]).toEqual({ type: 'screen', shown: true });
      expect(transport.framesInScreen(1)).toHaveLength(0);
      await until(() => transport.framesInScreen(2).length > 0); // a fresh picture of the security check
      expect(await feedPictures(transport.frames)).toBe(0);
      expectNoLeak(mapping);
    });

    it('shows Facebook\'s password-recovery pages and passes typing to them, then hides the feed a recovery leads to', async () => {
      for (const target of ['/recover/initiate/?ldata=x', '/recover/code/?n=1', '/recover/password/']) {
        await page.goto(`${FB}${target}`, { waitUntil: 'load' });
        said.length = 0;
        const at = transport.frames.length;
        await session.handle({ type: 'text', text: 'r' });
        await until(() => heard('recover-typed') === 1); // the typing reached the recovery page
        await until(() => transport.frames.length > at); // and a picture of it, the typed letter in it, was sent
      }
      expect(await page.locator('[data-testid=fake-recover]').count()).toBe(1);
      expect(transport.screens()).toEqual([]); // never hidden on the way through
      // Recovery done, the site sends the tab on to the feed: hidden as after any sign-in, before the feed is asked for.
      const hitsBefore = fake.hits.length;
      await page.goto(`${FB}/home.php`, { waitUntil: 'load' });
      await until(() => transport.screens().length === 1);
      expect(transport.screens()).toEqual([{ type: 'screen', shown: false }]);
      expect(transport.hitsAtScreen[0].slice(hitsBefore)).not.toContain('GET /home.php');
      await sleep(1_000);
      expect(transport.framesInScreen(1)).toHaveLength(0);
      expect(await feedPictures(transport.frames)).toBe(0);
      expectNoLeak(mapping);
    });

    it('keeps showing the sign-in, security-check and two-step pages, with no screen message', async () => {
      for (const target of ['/checkpoint/1/', '/two_step_verification/authentication/', '/login/?next=%2F', '/login.php']) {
        await page.goto(`${FB}${target}`, { waitUntil: 'load' });
      }
      // The made-up extension is not loaded here, so its page never opens; the way back to sign-in still works.
      await session.handle({ type: 'back_to_sign_in' });
      await until(() => page.url() === `${FB}/login/`);
      const at = transport.frames.length;
      await session.handle({ type: 'viewer', connected: true });
      await until(() => transport.frames.length > at); // pictures throughout
      expect(transport.screens()).toEqual([]);
      expectNoLeak(mapping);
    });
  });
});

/*
 * A browser the test moves by hand (#496, #349). No Chromium: the tab's address, its "loaded" and each picture arrive
 * exactly when the test says, and Chrome's answer to a command can be held. So the orders that only happen now and
 * then with a real browser are made on purpose here.
 */
class HandCdp extends EventEmitter {
  readonly calls: string[] = [];
  private readonly held = new Map<string, (() => void)[]>();
  async send(method: string): Promise<unknown> {
    this.calls.push(method);
    const waiting = this.held.get(method);
    if (waiting) await new Promise<void>((resolve) => waiting.push(resolve));
    return method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'top' } } } : {};
  }
  async detach(): Promise<void> {}
  /** Chrome's answers to this command wait from now on. Returns the function that lets them all go. */
  hold(method: string): () => void {
    const waiting: (() => void)[] = [];
    this.held.set(method, waiting);
    return () => {
      this.held.delete(method);
      for (const answer of waiting) answer();
    };
  }
  answerAll(): void {
    for (const [method, waiting] of [...this.held]) {
      this.held.delete(method);
      for (const answer of waiting) answer();
    }
  }
  /** Chrome hands the worker one picture. */
  picture(): void {
    this.emit('Page.screencastFrame', { data: Buffer.from('a picture').toString('base64'), sessionId: 1, metadata: {} });
  }
  /** The starts and stops of the pictures, in the order the worker asked for them. */
  pictureCommands(): string[] {
    return this.calls.filter((m) => m === 'Page.startScreencast' || m === 'Page.stopScreencast').map((m) => (m === 'Page.startScreencast' ? 'start' : 'stop'));
  }
  typed(): number {
    return this.calls.filter((m) => m === 'Input.insertText').length;
  }
}

class HandPage extends EventEmitter {
  /** After the first one (the sign-in page at start), the worker's own page loads go nowhere: the test moves the tab. */
  readonly gotos: string[] = [];
  private href = 'about:blank';
  private loaded = true;
  private readonly frame = { url: (): string => this.href };
  url(): string {
    return this.href;
  }
  mainFrame(): { url(): string } {
    return this.frame;
  }
  async route(): Promise<void> {}
  async bringToFront(): Promise<void> {}
  async close(): Promise<void> {}
  viewportSize(): { width: number; height: number } {
    return { width: 1280, height: 900 };
  }
  async goto(url: string): Promise<void> {
    this.gotos.push(url);
    if (this.gotos.length > 1) return;
    this.arrive(url);
    this.load();
  }
  /** The tab is on this address now (what Playwright reports as 'framenavigated'). Its page has not loaded yet. */
  arrive(url: string): void {
    this.href = url;
    this.loaded = false;
    this.emit('framenavigated', this.frame);
  }
  /** The page the tab is on has loaded. */
  load(): void {
    this.loaded = true;
    this.emit('load');
  }
  /** As Playwright's: at once on a loaded page, otherwise when the page the tab is on by then has loaded. */
  async waitForLoadState(): Promise<void> {
    if (!this.loaded) await new Promise<void>((resolve) => this.once('load', () => resolve()));
  }
}

class HandContext extends EventEmitter {
  readonly page = new HandPage();
  readonly cdp = new HandCdp();
  async newPage(): Promise<HandPage> {
    return this.page;
  }
  async newCDPSession(): Promise<HandCdp> {
    return this.cdp;
  }
}

describe('pictures after the sign-in tab has been off the site (#496, #349)', () => {
  const ELSEWHERE = 'data:text/html,<h1>elsewhere</h1>';
  const LOGIN = `${FB}/login/`;
  /** Everything the worker started by itself has run: a hand-moved browser answers without any real wait. */
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  let session: EnrollmentSession;
  let transport: FakeTransport;
  let page: HandPage;
  let cdp: HandCdp;

  beforeEach(async () => {
    const context = new HandContext();
    ({ page, cdp } = context);
    transport = new FakeTransport();
    session = new EnrollmentSession({
      context: context as unknown as BrowserContext,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits(),
      logger: silentLogger,
      facebookSignIn: true,
    });
    await session.start();
    await session.handle({ type: 'viewer', connected: true });
    cdp.picture();
    expect(transport.frames).toHaveLength(1); // the sign-in page, shown
    expect(cdp.pictureCommands()).toEqual(['start']);
  });

  afterEach(async () => {
    cdp.answerAll(); // a failed test may have left an answer held
    await session.stop('TEST_OVER');
  });

  it('sends no picture and takes no input from the moment the tab is off the site until it is back, has loaded and the pictures were started afresh', async () => {
    page.arrive(ELSEWHERE);
    await settled();
    expect(cdp.pictureCommands()).toEqual(['start', 'stop']); // Chrome takes no pictures of the other page
    expect(page.gotos.at(-1)).toBe(LOGIN); // the backstop is sending the tab back
    cdp.picture(); // one Chrome took before it stopped
    expect(transport.frames).toHaveLength(1);

    // Back on the sign-in address, not loaded yet. A picture of the other page that was still on its way arrives now:
    // measured 2026-12-13 with real Chromium under load, 1 to 7 ms after the address changed, in 7 runs out of 48.
    page.arrive(LOGIN);
    await settled();
    cdp.picture();
    expect(transport.frames).toHaveLength(1);
    await session.handle({ type: 'text', text: 'typed before any picture of this page was shown' });
    expect(cdp.typed()).toBe(0);
    expect(cdp.pictureCommands()).toEqual(['start', 'stop']); // nothing starts before the page has loaded

    page.load();
    await settled();
    // Stopped once more (every picture Chrome had sent by then has arrived by its answer), then started afresh: Chrome
    // sends a picture of the page as it is now, and forgets the unacknowledged ones that made it hold pictures back.
    expect(cdp.pictureCommands()).toEqual(['start', 'stop', 'stop', 'start']);
    cdp.picture();
    expect(transport.frames).toHaveLength(2);
    await session.handle({ type: 'text', text: 'typed on the shown page' });
    expect(cdp.typed()).toBe(1);
  });

  it('sends no picture that arrives before Chrome has answered the stop that comes before the fresh start', async () => {
    page.arrive(ELSEWHERE);
    page.arrive(LOGIN);
    await settled();
    const answer = cdp.hold('Page.stopScreencast');
    page.load();
    await settled();
    expect(cdp.pictureCommands()).toEqual(['start', 'stop', 'stop']);
    cdp.picture(); // sent by Chrome before it stopped, so before its answer
    expect(transport.frames).toHaveLength(1);
    answer();
    await settled();
    expect(cdp.pictureCommands()).toEqual(['start', 'stop', 'stop', 'start']);
    cdp.picture();
    expect(transport.frames).toHaveLength(2);
  });

  it('starts no pictures when the tab has left again by the time its page has loaded, or while Chrome was stopping', async () => {
    page.arrive(ELSEWHERE);
    page.arrive(LOGIN);
    page.arrive(ELSEWHERE); // off again before the sign-in page loaded
    page.load();
    await settled();
    expect(cdp.pictureCommands().filter((c) => c === 'start')).toHaveLength(1);
    cdp.picture();
    expect(transport.frames).toHaveLength(1);

    page.arrive(LOGIN);
    await settled();
    const answer = cdp.hold('Page.stopScreencast');
    page.load();
    await settled();
    page.arrive(ELSEWHERE); // off again while Chrome was stopping
    answer();
    await settled();
    expect(cdp.pictureCommands().filter((c) => c === 'start')).toHaveLength(1);
    cdp.picture();
    expect(transport.frames).toHaveLength(1);

    page.arrive(LOGIN); // and back for good
    page.load();
    await settled();
    expect(cdp.pictureCommands().filter((c) => c === 'start')).toHaveLength(2);
    expect(cdp.pictureCommands().at(-1)).toBe('start');
    cdp.picture();
    expect(transport.frames).toHaveLength(2);
  });

  it('starts no pictures for a viewer who arrives while the tab is off the site; they start once it is back and loaded', async () => {
    await session.handle({ type: 'viewer', connected: false });
    page.arrive(ELSEWHERE);
    await settled();
    await session.handle({ type: 'viewer', connected: true });
    expect(cdp.pictureCommands().filter((c) => c === 'start')).toHaveLength(1); // only the one from before
    cdp.picture();
    expect(transport.frames).toHaveLength(1);
    page.arrive(LOGIN);
    page.load();
    await settled();
    expect(cdp.pictureCommands().at(-1)).toBe('start');
    cdp.picture();
    expect(transport.frames).toHaveLength(2);
  });
});

describe('pictures after the sign-in tab has been off the site, in real Chromium (#496, #349)', () => {
  it('shows the sign-in page again though Chrome was holding its pictures back, and never a picture of the other page', async () => {
    const { context, mapping } = await fakeContext();
    const transport = new FakeTransport();
    // The worker acknowledges a picture every 1000 s here, so none is acknowledged while this test runs. Chrome sends
    // no picture while three are unacknowledged, and drops for good the ones it would have sent. On the other page,
    // which repaints all the time, it reaches that limit; the sign-in page paints once when the tab is back, and that
    // one picture was dropped. Measured 2026-12-13: this is what the test above did when it failed now and then.
    const session = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits({ maxFps: 0.001 }),
      logger: silentLogger,
      facebookSignIn: true,
    });
    try {
      await session.start();
      const page = session.currentPage!;
      let here = 0;
      page.on('console', (message) => {
        if (message.text() === 'away-here') here++;
      });
      await session.handle({ type: 'viewer', connected: true });
      await until(() => transport.frames.length > 0);
      const before = transport.blocked();
      fake.holdLogin = true; // the way back is held, so the tab stays on the other page
      let shown = 0;
      try {
        await page.goto(AWAY_PAGE_URL, { timeout: 5_000 }).catch(() => undefined);
        await until(() => transport.blocked() > before);
        await until(() => here >= 5); // the other page has been repainting for half a second
        shown = transport.frames.length;
      } finally {
        fake.releaseHeld();
      }
      await until(() => page.url() === `${FB}/login/`);
      await until(() => transport.frames.length > shown); // a picture of the sign-in page, which paints only once
      expect(await feedPictures(transport.frames), 'pictures that show the other page').toBe(0);
      expectNoLeak(mapping);
    } finally {
      await session.stop('TEST_OVER');
      await context.close();
    }
  });
});

describe('session check mode', () => {
  it('looks once in a guarded tab, reports a finish check, sends no pictures and takes no input', async () => {
    fake.meMode = 'vanity'; // /me lands on the expected user's profile
    const { context, mapping } = await fakeContext();
    const transport = new FakeTransport();
    const lines: string[] = [];
    const session = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits(),
      logger: createLogger({ svc: 'fb-test' }, (line) => lines.push(line)),
      facebookSignIn: true,
      mode: 'session_check',
    });
    try {
      await expect(session.start()).rejects.toThrow(/no sign-in tab/);
      await session.runCheck();
      expect(transport.controls).toEqual([{ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' }]);
      await session.handle({ type: 'viewer', connected: true });
      await session.handle({ type: 'text', text: 'should go nowhere' });
      await session.handle({ type: 'finish' });
      await sleep(200);
      expect(transport.frames).toEqual([]);
      expect(transport.controls).toHaveLength(1);
      expect(context.pages()).toEqual([]); // its tab is closed again
      await session.handle({ type: 'end', state: 'COMPLETED', reason: null });
      expect(await session.done).toBe('ENDED_COMPLETED');
      expect(lines.join('\n')).not.toContain(FAKE_FB_USER.vanity); // the answer only, not who
      expectNoLeak(mapping);
    } finally {
      await session.stop('TEST_OVER');
      await context.close();
    }
  });

  it('reports no state (not signed in) when /me lands somewhere unexpected', async () => {
    fake.meMode = 'foreign';
    const { context, mapping } = await fakeContext();
    const transport = new FakeTransport();
    const session = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits(),
      logger: silentLogger,
      facebookSignIn: true,
      mode: 'session_check',
    });
    try {
      await session.runCheck();
      expect(transport.controls).toEqual([{ type: 'check', trigger: 'finish', session_state: null }]);
      // The worker's hold on redirect hops stops the hop inside Chrome, before the name is even looked up (the test
      // launch's DNS wall would otherwise say NAME_NOT_RESOLVED). Playwright reports that as a failure of /me itself, and
      // a check that could not finish its one page load answers "no state" (null).
      expect(mapping.failures.get(FACEBOOK_SESSION_CHECK_URL)).toBe('net::ERR_ABORTED');
      expect(mapping.requests).not.toContain('https://foreign.example/landing');
      expectNoLeak(mapping);
    } finally {
      await session.stop('TEST_OVER');
      await context.close();
    }
  });

  it('stops a /me redirect to another site before it leaves the browser, though that site would answer', async () => {
    fake.meMode = 'outside';
    const { context, mapping } = await fakeContext();
    const transport = new FakeTransport();
    const session = new EnrollmentSession({
      context,
      account: fbAccount(),
      adapter: facebookAdapter,
      transport,
      limits: limits(),
      logger: silentLogger,
      facebookSignIn: true,
      mode: 'session_check',
    });
    try {
      await session.runCheck();
      expect(transport.controls).toEqual([{ type: 'check', trigger: 'finish', session_state: null }]);
      expect(fake.hits).toContain('GET /me');
      expect(fake.outsideHits).toEqual([]); // the other site was never asked, though it would answer here
      expect(mapping.failures.get(FACEBOOK_SESSION_CHECK_URL)).toBe('net::ERR_ABORTED');
      expect(mapping.requests).not.toContain(OUTSIDE_LANDING);
      expectNoLeak(mapping);
    } finally {
      await session.stop('TEST_OVER');
      await context.close();
    }
  });
});

/** The cloud writes the ending a moment after the worker reports it, so poll for it. */
async function endedRow(t: TestCloud, enrollmentId: string): Promise<Row> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const row = (await t.cloud.db.one('SELECT state, end_reason FROM enrollment_sessions WHERE enrollment_id = $1', [enrollmentId]))!;
    if (!['REQUESTED', 'ACTIVE'].includes(row['state'])) return row;
    if (Date.now() > deadline) throw new Error(`session ${enrollmentId} is still ${row['state']}`);
    await sleep(50);
  }
}

describe('runEnrollment against a real cloud (both settings)', () => {
  let t: TestCloud;
  let server: CloudServer;
  let dir: string;
  let boxes = 0;

  beforeAll(async () => {
    t = await openTestCloud({ facebookSignIn: true });
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-fb-worker-'));
  });

  afterAll(async () => {
    await server?.close();
    await t?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A paired box with one Facebook account, as its worker sees it. */
  async function box() {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: `fb-box-${++boxes}` });
    const identity = await CloudClient.pair(server.url, code, { agentVersion: 'test' });
    const client = new CloudClient(identity);
    const account = await createAccount(t.cloud, t.admin, {
      deviceId: identity.device_id,
      displayName: 'Jane',
      platform: 'facebook_marketplace',
      platformBaseUrl: FB,
      externalHandle: `https://www.facebook.com/${FAKE_FB_USER.vanity}`,
    });
    const heartbeat = async () => (await client.heartbeat({ agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] })).enrollments ?? [];
    await heartbeat(); // the box is online
    const opened: { provision: boolean | undefined }[] = [];
    const browsersFor = (context: BrowserContext | null) =>
      ({
        context: async (_id: string, o: { provision?: boolean } = {}) => {
          opened.push({ provision: o.provision });
          if (!context) throw new Error('no browser may open here');
          return context;
        },
        state: () => 'RUNNING',
      }) as unknown as BrowserSupervisor;
    const deps = (context: BrowserContext | null) =>
      ({
        identity,
        client,
        browsers: browsersFor(context),
        logger: silentLogger,
        journal: {} as Journal,
        photos: {} as PhotoCache,
        evidenceDir: dir,
        leaseMarginMs: 0,
      }) satisfies ExecutorDeps;
    return { accountId: account.account_id as string, heartbeat, deps, opened };
  }

  it.each([
    ['absent', {}],
    ['"yes"', { META_LISTER_FACEBOOK_SIGN_IN: 'yes' }],
    ['"Enabled"', { META_LISTER_FACEBOOK_SIGN_IN: 'Enabled' }],
  ])('refuses a Facebook sign-in when the worker setting is %s, before any browser opens', async (_name, env) => {
    const b = await box();
    await startEnrollment(t.cloud, t.admin, b.accountId);
    const [request] = await b.heartbeat();
    expect(request!.mode).toBeUndefined(); // an old-style request: no mode
    expect(await runEnrollment(b.deps(null), request!, new AbortController().signal, { env })).toBeNull();
    expect(b.opened).toEqual([]);
    expect(await endedRow(t, request!.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'EXTERNAL_GATE_NOT_PASSED' });
  });

  it('refuses a Facebook session check too when the worker setting is absent', async () => {
    const b = await box();
    await startSessionCheck(t.cloud, t.admin, b.accountId);
    const [request] = await b.heartbeat();
    expect(request!.mode).toBe('session_check');
    expect(await runEnrollment(b.deps(null), request!, new AbortController().signal, { env: {} })).toBeNull();
    expect(b.opened).toEqual([]);
    expect(await endedRow(t, request!.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'EXTERNAL_GATE_NOT_PASSED' });
  });

  it('runs a session check end to end: never creates a profile, sends no ready, and the account becomes READY', async () => {
    fake.meMode = 'vanity'; // /me lands on the expected user's profile
    const b = await box();
    const { context, mapping } = await fakeContext();
    try {
      await startSessionCheck(t.cloud, t.admin, b.accountId);
      const [request] = await b.heartbeat();
      expect(await runEnrollment(b.deps(context), request!, new AbortController().signal, { env: ON })).toBe('LOGGED_IN');
      expect(b.opened).toEqual([{ provision: false }]);
      expect(await endedRow(t, request!.enrollment_id)).toMatchObject({ state: 'COMPLETED' });
      expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [b.accountId]))!['status']).toBe('READY');
      expectNoLeak(mapping);
    } finally {
      await context.close();
    }
  });

  it('takes the account out of READY when the check finds a security check', async () => {
    fake.meMode = 'vanity'; // /me lands on the expected user's profile
    const b = await box();
    const { context } = await fakeContext();
    try {
      await startSessionCheck(t.cloud, t.admin, b.accountId);
      let [request] = await b.heartbeat();
      await runEnrollment(b.deps(context), request!, new AbortController().signal, { env: ON });
      expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [b.accountId]))!['status']).toBe('READY');
      fake.meMode = 'checkpoint';
      await startSessionCheck(t.cloud, t.admin, b.accountId);
      [request] = await b.heartbeat();
      expect(await runEnrollment(b.deps(context), request!, new AbortController().signal, { env: ON })).toBe('CHALLENGED');
      expect(await endedRow(t, request!.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'CHALLENGED' });
      expect(await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [b.accountId])).toEqual({
        status: 'NEEDS_ATTENTION',
        status_reason: 'CHALLENGED',
      });
    } finally {
      await context.close();
    }
  });
});
