// Task pil-4b (D40): the worker accepts the 2-3 account pilot list the cloud uses (pil-4a). Each listed account keeps
// its own persistent profile and its own provider-leased display; a job for one account never acts in another's
// browser. SIMULATED only: the facebook-fake (test/fixtures/facebook-fake) on this machine, fake displays, stub bridges.
// Nothing here contacts facebook.com, the G10 or cloudhost. Every Facebook page path stays UNVERIFIED against live
// Facebook. Results are testmarket only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium, type BrowserContext } from 'playwright';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FACEBOOK_BASE_URL, type AccountTarget, type ListingPackage } from '../src/shared/protocol.js';
import { newId } from '../src/shared/ids.js';
import type { DisplayLease, DisplayProvider } from '../src/infrastructure/runtime/display.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import type { ProfileGuard, ProfileLease } from '../src/worker/profile_guard.js';
import { createExtensionFacebookAdapter, FACEBOOK_NOT_PILOT_MESSAGE } from '../src/worker/adapters/extension_facebook.js';
import { createStoreUiFacebookAdapter } from '../src/worker/adapters/store_ui_facebook.js';
import { facebookAdapter } from '../src/worker/adapters/facebook.js';
import { GateNotPassedError } from '../src/worker/adapters/registry.js';
import { PreconditionError, type AdapterContext } from '../src/worker/adapters/types.js';
import type { ActionKind, BridgeEnvelope, ExtensionBridge } from '../src/worker/extension/bridge.js';
import { createAttemptScope } from '../src/worker/operator/scopes.js';
import {
  FacebookConfigError,
  facebookPilotAccounts,
  parseFacebookConfig,
  pilotListAdapterResolver,
} from '../src/worker/facebook_config.js';
import { FAKE_CONTEXT_OPTIONS, fakeLaunchArgs, mapFakeFacebook, startFakeFacebook, type FakeFacebook, type FakeFacebookMapping } from './fixtures/facebook-fake/server.js';

// The headed supervisor below runs on fake displays: there is no browser process to inspect, so the identity report is
// stubbed (the real collector has its own tests). The headless contexts in this file never call it.
vi.mock('../src/infrastructure/runtime/browser_identity.js', async (orig) => ({
  ...(await orig<typeof import('../src/infrastructure/runtime/browser_identity.js')>()),
  collectBrowserIdentity: vi.fn(async (i: { accountId: string }) => ({ account_id: i.accountId, mode: 'headed', headless: false, browser_pid: 1 })),
}));

const SECRET = 'bogus-value-SECRET-123';
const A = newId('acc');
const B = newId('acc');
const C = newId('acc');
const D = newId('acc');
const EXT_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
const DEALER = 'https://www.fixture-dealer.test';

const config = (raw: { via?: string; pilotAccount?: string; pilotAccounts?: string }, ext = true) =>
  parseFacebookConfig({ via: raw.via, pilotAccount: raw.pilotAccount, pilotAccounts: raw.pilotAccounts }, ext);
const failure = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a failure');
};

describe('META_LISTER_PILOT_FACEBOOK_ACCOUNTS: parsed like the cloud setting', () => {
  it('absent (or empty): exactly the old result, with no list field', () => {
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: A }, true)).toEqual({ via: 'store-ui', pilotAccountId: A, storeBgScene: 'off' });
    expect(config({ via: 'store-ui', pilotAccount: A, pilotAccounts: '' })).toEqual({ via: 'store-ui', pilotAccountId: A, storeBgScene: 'off' });
    expect(config({ via: 'store-ui', pilotAccount: A, pilotAccounts: '   ' })).toEqual({ via: 'store-ui', pilotAccountId: A, storeBgScene: 'off' });
    expect(config({})).toEqual({ via: 'off', pilotAccountId: undefined, storeBgScene: 'off' });
    expect(facebookPilotAccounts(config({ via: 'store-ui', pilotAccount: A }))).toEqual([A]);
    expect(facebookPilotAccounts(config({}))).toEqual([]);
  });

  it.each([[[A]], [[A, B]], [[A, B, C]]])('accepts %j for both adapters, in the given order', (ids) => {
    for (const via of ['extension', 'store-ui']) {
      const c = config({ via, pilotAccounts: ids.join(',') });
      expect(c).toEqual({ via, pilotAccountId: undefined, pilotAccountIds: ids, storeBgScene: 'off' });
      expect(facebookPilotAccounts(c)).toEqual(ids);
    }
    // Spaces around the commas are allowed, as in the cloud.
    expect(config({ via: 'store-ui', pilotAccounts: ` ${ids.join(' , ')} ` }).pilotAccountIds).toEqual(ids);
  });

  it('a list with via off is accepted and inert', () => {
    expect(config({ via: 'off', pilotAccounts: `${A},${B}` }, false)).toEqual({ via: 'off', pilotAccountId: undefined, pilotAccountIds: [A, B], storeBgScene: 'off' });
  });

  it.each([
    ['four ids', `${A},${B},${C},${D}`],
    ['a repeated id', `${A},${A}`],
    ['an empty item', `${A},,${B}`],
    ['a trailing comma', `${A},`],
    ['a bad id', `${A},${SECRET}`],
    ['a job id', 'job_abc123'],
    ['upper case', 'ACC_ABC'],
    ['a space inside an id', 'acc_a b'],
  ])('refuses %s without echoing the value', (_name, value) => {
    const err = failure(() => config({ via: 'store-ui', pilotAccounts: value }));
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err.message).toContain('META_LISTER_PILOT_FACEBOOK_ACCOUNTS');
    expect(err.message).toContain('1 to 3');
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain(A);
  });

  it('both settings set: the start refuses (the worker must not guess which one is meant)', () => {
    for (const via of ['off', 'extension', 'store-ui']) {
      const err = failure(() => config({ via, pilotAccount: A, pilotAccounts: `${A},${B}` }));
      expect(err).toBeInstanceOf(FacebookConfigError);
      expect(err.message).toBe('META_LISTER_PILOT_FACEBOOK_ACCOUNT and META_LISTER_PILOT_FACEBOOK_ACCOUNTS are both set: set one, not both');
      expect(err.message).not.toContain(A);
    }
  });

  it('a Facebook mode needs one of the two settings and the extension settings', () => {
    expect(() => config({ via: 'store-ui' })).toThrow('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
    expect(() => config({ via: 'store-ui', pilotAccounts: `${A},${B}` }, false)).toThrow('META_LISTER_EXTENSION_');
  });
});

describe('the adapters accept only the listed accounts, and refuse any other before a page action', () => {
  const account = (id: string): AccountTarget => ({ account_id: id, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: 'owner' });
  /** A page that must never be touched. */
  const untouchable = () => new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : (() => { throw new Error(`page.${String(prop)} must not be used`); })()) });
  const ctx = (id: string, page: unknown = untouchable()): AdapterContext => ({ page, account: account(id), photoBytes: async () => Buffer.alloc(0) }) as unknown as AdapterContext;
  const pkg = (over: Partial<ListingPackage> = {}): ListingPackage => ({
    listing_id: 'lst_1', vehicle_id: 'veh_1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry',
    trim: 'SE', mileage: 1000, price_usd: 20000, title: 't', description: 'd', photos: [], ...over,
  });
  const notPilot = async (p: Promise<unknown>) => {
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(PreconditionError);
    expect((err as Error).message).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
  };

  it('store-ui: A and B pass the pilot check (the next check stops them), C and D are refused first', async () => {
    const adapter = createStoreUiFacebookAdapter({ pilotAccountIds: [A, B], extensionId: EXT_ID, dealerOrigins: [DEALER] });
    // The act context carries the account's own screen; the operator never connects to it before these checks.
    const actCtx = (id: string): AdapterContext =>
      ({ ...ctx(id), screen: { screen: { display: ':99', xauthorityPath: '/nonexistent/Xauthority', width: 1280, height: 800 }, scope: createAttemptScope(`job_${id}`, 1) } }) as AdapterContext;
    const ref = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 };
    for (const id of [A, B]) {
      // Past the pilot check: the package's dealer site is the next refusal, still before any page action.
      await expect(adapter.createListing(actCtx(id), pkg({ source_url: 'https://elsewhere.test/x' }))).rejects.toThrow('DEFINITE_FAILURE: STORE_SOURCE_NOT_ALLOWED');
    }
    for (const id of [C, D]) {
      await expect(adapter.createListing(actCtx(id), pkg({ source_url: `${DEALER}/used/x.htm` }))).rejects.toThrow(`DEFINITE_FAILURE: ${FACEBOOK_NOT_PILOT_MESSAGE}`);
      await notPilot(adapter.findListing(ctx(id), ref));
      await notPilot(adapter.getListing(ctx(id), '123'));
      await notPilot(adapter.readInbox(ctx(id)));
    }
  });

  it('extension: only the listed accounts reach the bridge; an unlisted one sends nothing', async () => {
    const acts: string[] = [];
    const bridge = {
      async act(_s: unknown, kind: ActionKind) {
        acts.push(kind);
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: {} } as BridgeEnvelope<ActionKind>;
      },
      async request(_s: unknown, kind: string) {
        acts.push(kind);
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: { state: 'ok', matches: [] } } as BridgeEnvelope;
      },
    } as unknown as ExtensionBridge;
    const gotos: string[] = [];
    const page = { goto: async (url: string) => void gotos.push(url), url: () => FACEBOOK_BASE_URL };
    const adapter = createExtensionFacebookAdapter({ pilotAccountIds: [A, B] });
    const readCtx = (id: string, p: unknown): AdapterContext => ({ ...ctx(id, p), extensionRead: { bridge } }) as AdapterContext;
    const ref = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 };
    await notPilot(adapter.findListing(readCtx(C, untouchable()), ref));
    await notPilot(adapter.createListing({ ...ctx(C), extension: { bridge, scope: createAttemptScope('job_c', 1) } } as AdapterContext, pkg()));
    await notPilot(adapter.sendReply({ ...ctx(C), extension: { bridge, scope: createAttemptScope('job_c', 2) } } as AdapterContext, 'fb:1:t', 'hi'));
    await notPilot(adapter.readInbox(readCtx(C, untouchable())));
    expect(acts).toEqual([]);
    for (const id of [A, B]) expect(await adapter.findListing(readCtx(id, page), ref)).toBeNull();
    expect(acts).toEqual(['listing.find', 'listing.find']);
    expect(gotos).toHaveLength(2);
  });

  it('the constructors refuse a bad list, and both forms at once', () => {
    const store = (o: object) => () => createStoreUiFacebookAdapter({ extensionId: EXT_ID, dealerOrigins: [DEALER], ...o } as never);
    const ext = (o: object) => () => createExtensionFacebookAdapter(o as never);
    for (const make of [store, ext]) {
      expect(make({})).toThrow('pilotAccountId is required');
      expect(make({ pilotAccountId: '' })).toThrow('pilotAccountId is required');
      expect(make({ pilotAccountIds: [] })).toThrow('pilotAccountIds must name 1 to 3 different accounts');
      expect(make({ pilotAccountIds: [A, B, C, D] })).toThrow('pilotAccountIds must name 1 to 3 different accounts');
      expect(make({ pilotAccountIds: [A, A] })).toThrow('pilotAccountIds must name 1 to 3 different accounts');
      expect(make({ pilotAccountIds: [A, ''] })).toThrow('pilotAccountIds must name 1 to 3 different accounts');
      expect(make({ pilotAccountId: A, pilotAccountIds: [A, B] })).toThrow('pilotAccountId or pilotAccountIds, not both');
    }
  });

  it('pilotListAdapterResolver: Facebook goes to the list adapter, testmarket stays as before, other platforms stay gated', () => {
    for (const via of ['extension', 'store-ui'] as const) {
      const resolve = pilotListAdapterResolver({ via, pilotAccountIds: [A, B], storeUiExtensionId: EXT_ID });
      expect(resolve('facebook_marketplace').platform).toBe('facebook_marketplace');
      expect(resolve('testmarket').platform).toBe('testmarket');
      expect(() => resolve('craigslist')).toThrow(GateNotPassedError);
    }
    expect(() => pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: [A, B] })).toThrow('storeUiExtensionId');
  });
});

describe('two listed accounts on the facebook-fake: separate profiles, a job for A never acts in B', () => {
  const USERS = [
    { email: 'seller.a@example.test', password: 'fixture-pw-a-1', vanity: 'seller.a.1', id: '100000000000001' },
    { email: 'seller.b@example.test', password: 'fixture-pw-b-2', vanity: 'seller.b.2', id: '100000000000002' },
  ] as const;
  let fake: FakeFacebook;
  let profiles: string;
  const open: { id: string; context: BrowserContext; mapping: FakeFacebookMapping; vanity: string }[] = [];
  const target = (id: string, vanity: string): AccountTarget => ({ account_id: id, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: vanity });

  beforeAll(async () => {
    fake = await startFakeFacebook({ users: USERS });
    profiles = mkdtempSync(path.join(tmpdir(), 'pil-4b-profiles-'));
    // One persistent profile folder per account, as the BrowserSupervisor lays them out (profiles/<account id>).
    for (const [id, user] of [[A, USERS[0]], [B, USERS[1]]] as const) {
      const context = await chromium.launchPersistentContext(path.join(profiles, id), { headless: true, args: fakeLaunchArgs(fake), ...FAKE_CONTEXT_OPTIONS });
      open.push({ id, context, mapping: await mapFakeFacebook(context), vanity: user.vanity });
    }
  }, 60_000);

  afterAll(async () => {
    for (const o of open) await o.context.close().catch(() => undefined);
    await fake?.close();
    rmSync(profiles, { recursive: true, force: true });
  });

  const pageOf = async (o: (typeof open)[number]) => o.context.pages()[0] ?? (await o.context.newPage());
  const signIn = async (o: (typeof open)[number], user: (typeof USERS)[number]) => {
    const page = await pageOf(o);
    await page.goto(`${FACEBOOK_BASE_URL}/login/`);
    await page.fill('#email', user.email);
    await page.fill('#pass', user.password);
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login')), page.click('#loginbutton')]);
  };

  it('signing A in does not sign B in; then each profile holds only its own person', async () => {
    const [a, b] = open as [(typeof open)[number], (typeof open)[number]];
    await signIn(a, USERS[0]);
    expect(await facebookAdapter.checkSession({ page: await pageOf(a), account: target(A, a.vanity), photoBytes: async () => Buffer.alloc(0) })).toBe('LOGGED_IN');
    expect(await facebookAdapter.checkSession({ page: await pageOf(b), account: target(B, b.vanity), photoBytes: async () => Buffer.alloc(0) })).toBe('LOGGED_OUT');
    await signIn(b, USERS[1]);
    expect(await facebookAdapter.checkSession({ page: await pageOf(b), account: target(B, b.vanity), photoBytes: async () => Buffer.alloc(0) })).toBe('LOGGED_IN');
    // A's profile still answers with A's person, not B's.
    expect(await facebookAdapter.checkSession({ page: await pageOf(a), account: target(A, a.vanity), photoBytes: async () => Buffer.alloc(0) })).toBe('LOGGED_IN');
    const cookiesA = (await a.context.cookies(FACEBOOK_BASE_URL)).map((c) => `${c.name}=${c.value}`);
    const cookiesB = (await b.context.cookies(FACEBOOK_BASE_URL)).map((c) => `${c.name}=${c.value}`);
    expect(cookiesA.length).toBeGreaterThan(0);
    expect(cookiesA.filter((c) => cookiesB.includes(c))).toEqual([]);
    for (const o of open) expect(o.mapping.leaks).toEqual([]);
  });

  it("a job for A runs only in A's browser: B's browser asks for nothing, and an unlisted account is refused first", async () => {
    const [a, b] = open as [(typeof open)[number], (typeof open)[number]];
    const sent: string[] = [];
    const bridgeFor = (id: string) =>
      ({
        async request(_s: unknown, kind: string) {
          sent.push(`${id}:${kind}`);
          return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: { state: 'ok', matches: [] } } as BridgeEnvelope;
        },
      }) as unknown as ExtensionBridge;
    const ref = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 };
    const adapter = pilotListAdapterResolver({ via: 'extension', pilotAccountIds: [A, B] })('facebook_marketplace');
    const before = { a: a.mapping.requests.length, b: b.mapping.requests.length };
    const ctxA: AdapterContext = { page: await pageOf(a), account: target(A, a.vanity), photoBytes: async () => Buffer.alloc(0), extensionRead: { bridge: bridgeFor(A) } };
    expect(await adapter.findListing(ctxA, ref)).toBeNull();
    expect(a.mapping.requests.length).toBeGreaterThan(before.a);
    expect(b.mapping.requests.length).toBe(before.b);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((s) => s.startsWith(`${A}:`))).toBe(true);
    // C is not listed: refused before its (here: B's) page is asked for anything.
    const ctxC: AdapterContext = { page: await pageOf(b), account: target(C, 'nobody'), photoBytes: async () => Buffer.alloc(0), extensionRead: { bridge: bridgeFor(C) } };
    await expect(adapter.findListing(ctxC, ref)).rejects.toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
    expect(b.mapping.requests.length).toBe(before.b);
    expect(sent.some((s) => s.startsWith(`${C}:`))).toBe(false);
  });
});

describe('two listed accounts in the headed worker: each has its own profile folder, display and X11 screen', () => {
  let dir: string;
  let sup: BrowserSupervisor | undefined;
  let launches: { userDataDir: string; display: string | undefined; xauthority: string | undefined }[];
  let launchSpy: ReturnType<typeof vi.spyOn>;
  let n = 0;

  class PerAccountDisplay implements DisplayProvider {
    readonly leased = new Map<string, string>();
    async acquire(accountId: string): Promise<DisplayLease> {
      const display = `:${100 + n++}`;
      this.leased.set(accountId, display);
      const xauthorityPath = `/tmp/x11/${accountId}/Xauthority`;
      return {
        accountId, display, xauthorityPath, geometry: { width: 1280, height: 800, depth: 24 }, serverPid: 4000 + n, startedAt: new Date().toISOString(),
        lost: new Promise<never>(() => undefined),
        env: () => ({ DISPLAY: display, XAUTHORITY: xauthorityPath }),
        verify: async () => ({ ok: true }), isAlive: () => true, lastVerify: () => null,
        release: async () => void this.leased.delete(accountId),
      } as unknown as DisplayLease;
    }
    async reconcileOrphans() {
      return { killed: [], leftAlone: [] };
    }
    active() {
      return [];
    }
  }
  const lease = (dirFor: string): ProfileLease =>
    ({ profileDir: dirFor, ownerPid: undefined, verify: () => ({ ok: true }), onLost: () => undefined, noteBrowserStarted: async () => undefined, waitUntilProfileFree: async () => true, release: async () => undefined }) as unknown as ProfileLease;
  const guard = { kind: 'kernel', claim: async (accountId: string) => lease(path.join(dir, accountId)) } as unknown as ProfileGuard;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'pil-4b-headed-'));
    for (const id of [A, B]) mkdirSync(path.join(dir, id), { mode: 0o700 });
    launches = [];
    launchSpy = vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, o: { env?: Record<string, string> }) => {
      launches.push({ userDataDir, display: o.env?.['DISPLAY'], xauthority: o.env?.['XAUTHORITY'] });
      return { on: () => undefined, close: async () => undefined, browser: () => ({ version: () => '156.0' }), pages: () => [] };
    }) as never);
  });
  afterEach(async () => {
    await sup?.closeAll?.().catch(() => undefined);
    sup = undefined;
    launchSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('A and B never share a profile folder, a display, an Xauthority file or the screen the Store-UI operator types on', async () => {
    const display = new PerAccountDisplay();
    sup = new BrowserSupervisor(dir, { headless: false, mode: 'headed', display, guard, monitorMs: 50, closeTimeoutMs: 200, authorize: () => true } as never);
    await sup.context(A);
    await sup.context(B);
    expect(launches).toHaveLength(2);
    const [la, lb] = launches as [(typeof launches)[number], (typeof launches)[number]];
    expect(path.basename(la.userDataDir)).toBe(A);
    expect(path.basename(lb.userDataDir)).toBe(B);
    expect(la.userDataDir).not.toBe(lb.userDataDir);
    expect(la.display).toBeDefined();
    expect(la.display).not.toBe(lb.display);
    expect(la.xauthority).not.toBe(lb.xauthority);
    // The Store-UI operator's X11 input connects to ctx.screen, which the executor takes from screenFor(job account).
    const sa = sup.screenFor(A);
    const sb = sup.screenFor(B);
    expect(sa.display).toBe(la.display);
    expect(sb.display).toBe(lb.display);
    expect(sa.display).not.toBe(sb.display);
    expect(sa.xauthorityPath).not.toBe(sb.xauthorityPath);
    expect(() => sup!.screenFor(C)).toThrow();
  });
});
