import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountTarget, ListingPackage } from '../src/shared/protocol.js';
import { createTestmarketServer, type TestmarketServer } from '../src/testmarket/server.js';
import { adapterFor, GateNotPassedError } from '../src/worker/adapters/registry.js';
import { createExtensionTestmarketAdapter } from '../src/worker/adapters/extension_testmarket.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import { PreconditionError, SessionLostError, type AdapterContext } from '../src/worker/adapters/types.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import {
  ActionDefiniteFailureError,
  ActionOutcomeUnknownError,
  type ActionKind,
  type BridgeEnvelope,
  type ExtensionBridge,
} from '../src/worker/extension/bridge.js';
import { ExtensionError } from '../src/worker/extension/spec.js';
import { consumeAttemptScope, createAttemptScope, scopeKind, type AttemptScope } from '../src/worker/operator/scopes.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { fixtureSignIn } from './helpers/enroll.js';

let tm: TestmarketServer;
let browsers: BrowserSupervisor;
let profiles: string;

const account = (): AccountTarget => ({ account_id: 'acc_exttm1', platform: 'testmarket', platform_base_url: tm.url, expected_handle: 'ext.seller' });
const pkg = (o: Partial<ListingPackage> = {}): ListingPackage => ({
  listing_id: 'lst_ext1', vehicle_id: 'veh_ext1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'E5001',
  year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', mileage: 42115, price_usd: 23995, title: '2021 Toyota Camry SE',
  description: 'One owner.', photos: [], ...o,
});

interface FakeOpts {
  /** What the pretend extension does when the action arrives. */
  onAct?: (kind: ActionKind, body: Record<string, unknown>) => Promise<void>;
  actError?: Error;
  status?: (n: number) => Record<string, unknown>;
  statusError?: Error;
}
function fakeBridge(o: FakeOpts = {}) {
  const acts: Array<{ kind: ActionKind; body: Record<string, unknown> }> = [];
  let statusCalls = 0;
  const bridge = {
    id: 'x',
    version: '0',
    async act(scope: AttemptScope, kind: ActionKind, body: unknown) {
      if (!consumeAttemptScope(scope)) throw new ActionDefiniteFailureError('SCOPE_CONSUMED');
      if (o.actError) throw o.actError;
      acts.push({ kind, body: body as Record<string, unknown> });
      await o.onAct?.(kind, body as Record<string, unknown>);
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: { accepted: true } } as BridgeEnvelope<ActionKind>;
    },
    async request(scope: unknown, kind: string) {
      expect(['inspection', 'test']).toContain(scopeKind(scope));
      expect(kind).toBe('listing.status');
      if (o.statusError) throw o.statusError;
      statusCalls += 1;
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: (o.status ?? (() => ({ state: 'published' })))(statusCalls) };
    },
  } as unknown as ExtensionBridge;
  return {
    bridge,
    acts,
    get statusCalls() {
      return statusCalls;
    },
  };
}

const adapter = createExtensionTestmarketAdapter({ pollIntervalMs: 5, deadlineMs: 150, finishMarginMs: 20 });
async function ctx(fake?: { bridge: ExtensionBridge }, scope: AttemptScope = createAttemptScope('job1', 1)): Promise<AdapterContext> {
  const c: AdapterContext = { page: await browsers.page('acc_exttm1'), account: account(), photoBytes: async () => Buffer.alloc(0) };
  if (fake) c.extension = { bridge: fake.bridge, scope };
  return c;
}

beforeAll(async () => {
  tm = await createTestmarketServer({ controlToken: 'ext-tm-control' });
  tm.store.createUser({ username: 'ext.seller', password: 'pw-ext-seller' });
  profiles = mkdtempSync(path.join(tmpdir(), 'meta-lister-extprofiles-'));
  browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
  mkdirSync(path.join(profiles, 'acc_exttm1'), { mode: 0o700 });
  await fixtureSignIn(await browsers.page('acc_exttm1'), tm.url, 'ext.seller', 'pw-ext-seller');
});
afterAll(async () => {
  await browsers.closeAll();
  await tm.close();
  rmSync(profiles, { recursive: true, force: true });
});

describe('extension_testmarket adapter', () => {
  it('is not registered for any real platform and the facebook gate stays closed', () => {
    expect(() => adapterFor('facebook')).toThrow(GateNotPassedError);
    expect(adapterFor('testmarket')).toBe(testmarketAdapter);
    expect(adapter.platform).toBe('testmarket');
    expect(adapter.absenceIsDefinitive).toBe(true);
  });

  it('create: one listing.run act, then polls to published; the page read verifies it', async () => {
    const real = await ctx();
    const fake = fakeBridge({
      onAct: async () => { await testmarketAdapter.createListing(real, pkg()); }, // the pretend extension does the work
      status: (n) => (n < 3 ? { state: 'running' } : { state: 'published', external_id: 'x' }),
    });
    const c = await ctx(fake, createAttemptScope('job-create', 1));
    await createExtensionTestmarketAdapter({ pollIntervalMs: 5, deadlineMs: 5000, finishMarginMs: 20 }).createListing(c, pkg()); // the real page work inside act() counts toward the deadline
    expect(fake.acts).toHaveLength(1);
    expect(fake.acts[0]!.kind).toBe('listing.run');
    expect(fake.acts[0]!.body).toMatchObject({ op: 'create', attempt_id: 'job-create:1', package: { vin: pkg().vin } });
    expect(fake.statusCalls).toBe(3);
    expect((await adapter.findListing(c, pkg()))?.fields.vin).toBe(pkg().vin);
  });

  it('update and retire send op update/retire with the external id', async () => {
    const found = (await adapter.findListing(await ctx(), pkg()))!;
    const f1 = fakeBridge({ status: () => ({ state: 'updated' }) });
    await adapter.updateListing(await ctx(f1), found.external_listing_id, pkg({ price_usd: 1 }));
    expect(f1.acts[0]!.body).toMatchObject({ op: 'update', external_id: found.external_listing_id });
    const f2 = fakeBridge({ status: () => ({ state: 'retired' }) });
    await adapter.retireListing(await ctx(f2), found.external_listing_id);
    expect(f2.acts[0]!.body).toMatchObject({ op: 'retire', external_id: found.external_listing_id });
    expect(f2.acts[0]!.body['package']).toBeUndefined();
  });

  it('blocked with a reason is a definite failure', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'blocked', reason: 'FORM_REJECTED' }) });
    const err = await adapter.createListing(await ctx(fake), pkg()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionDefiniteFailureError);
    expect((err as ActionDefiniteFailureError).reason).toBe('FORM_REJECTED');
  });

  it('blocked without a reason is UNKNOWN (cannot prove nothing was sent)', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'blocked' }) });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it('publish_unconfirmed is UNKNOWN', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'publish_unconfirmed' }) });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it('a deadline that expires while still running is UNKNOWN, with no second act', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'running' }) });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(fake.acts).toHaveLength(1);
  });

  it('a lost bridge while polling is UNKNOWN', async () => {
    const fake = fakeBridge({ statusError: new Error('Target closed') });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(fake.acts).toHaveLength(1);
  });

  it('act throwing ActionOutcomeUnknownError propagates as UNKNOWN and is never retried', async () => {
    const fake = fakeBridge({ actError: new ActionOutcomeUnknownError('BRIDGE_TIMEOUT while the action was in flight') });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(fake.statusCalls).toBe(0);
  });

  it('act throwing ActionDefiniteFailureError is a definite failure', async () => {
    const fake = fakeBridge({ actError: new ActionDefiniteFailureError('EXTENSION_NOT_LOADED') });
    await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionDefiniteFailureError);
  });

  it('a scope consumed twice sends nothing the second time', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'published' }) });
    const scope = createAttemptScope('job-twice', 1);
    await adapter.createListing(await ctx(fake, scope), pkg());
    await expect(adapter.createListing(await ctx(fake, scope), pkg())).rejects.toBeInstanceOf(ActionDefiniteFailureError);
    expect(fake.acts).toHaveLength(1);
  });

  it('a missing extension context is a definite failure and sends nothing', async () => {
    await expect(adapter.createListing(await ctx(), pkg())).rejects.toBeInstanceOf(ActionDefiniteFailureError);
    await expect(adapter.sendReply(await ctx(), 't', 'hi')).rejects.toBeInstanceOf(ActionDefiniteFailureError);
  });

  it('sendReply: one reply.send act, mapped like listings', async () => {
    const ok = fakeBridge({ status: () => ({ state: 'sent' }) });
    await adapter.sendReply(await ctx(ok, createAttemptScope('job-r', 1)), 'thr_1', 'On its way');
    expect(ok.acts).toHaveLength(1);
    expect(ok.acts[0]).toMatchObject({ kind: 'reply.send', body: { attempt_id: 'job-r:1', thread_id: 'thr_1', text: 'On its way' } });
    const unconfirmed = fakeBridge({ status: () => ({ state: 'publish_unconfirmed' }) });
    await expect(adapter.sendReply(await ctx(unconfirmed), 'thr_1', 'x')).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    const blocked = fakeBridge({ status: () => ({ state: 'blocked', reason: 'X' }) });
    await expect(adapter.sendReply(await ctx(blocked), 'thr_1', 'x')).rejects.toBeInstanceOf(ActionDefiniteFailureError);
  });

  describe('only the op\'s own terminal state counts', () => {
    const st = (state: string) => fakeBridge({ status: () => ({ state }) });

    it('create: retired is UNKNOWN, published resolves', async () => {
      await expect(adapter.createListing(await ctx(st('retired')), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
      await expect(adapter.createListing(await ctx(st('published')), pkg())).resolves.toBeUndefined();
    });

    it('update: published is UNKNOWN, updated resolves', async () => {
      await expect(adapter.updateListing(await ctx(st('published')), 'ext_1', pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
      await expect(adapter.updateListing(await ctx(st('updated')), 'ext_1', pkg())).resolves.toBeUndefined();
    });

    it('retire: updated is UNKNOWN', async () => {
      await expect(adapter.retireListing(await ctx(st('updated')), 'ext_1')).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    });

    it('sendReply: sent resolves with one reply.send act; wrong state, blocked and unconfirmed map correctly', async () => {
      const ok = st('sent');
      await expect(adapter.sendReply(await ctx(ok, createAttemptScope('job-rs', 2)), 'thr_9', 'hello')).resolves.toBeUndefined();
      expect(ok.acts).toHaveLength(1);
      expect(ok.acts[0]!.kind).toBe('reply.send');
      expect(ok.acts[0]!.body).toEqual({ thread_id: 'thr_9', text: 'hello', attempt_id: 'job-rs:2', finish_by: expect.any(Number) });
      const wrong = st('published');
      await expect(adapter.sendReply(await ctx(wrong), 'thr_9', 'hello')).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
      const blocked = fakeBridge({ status: () => ({ state: 'blocked', reason: 'thread_gone' }) });
      const err = await adapter.sendReply(await ctx(blocked), 'thr_9', 'hello').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ActionDefiniteFailureError);
      expect((err as ActionDefiniteFailureError).reason).toBe('thread_gone');
      await expect(adapter.sendReply(await ctx(st('publish_unconfirmed')), 'thr_9', 'hello')).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    });

    const ops: Array<[string, string, (c: AdapterContext) => Promise<void>]> = [
      ['published', 'create', async (c) => { await adapter.createListing(c, pkg()); }],
      ['updated', 'update', (c) => adapter.updateListing(c, 'ext_1', pkg())],
      ['retired', 'retire', (c) => adapter.retireListing(c, 'ext_1')],
      ['sent', 'reply', (c) => adapter.sendReply(c, 'thr_1', 'x')],
    ];
    const grid = ops.flatMap(([own, name, run]) => ops.filter(([o]) => o !== own).map(([other]) => [name, own, other, run] as const));
    it.each(grid)('%s (expects %s): terminal state %s ends UNKNOWN at the first poll, one act', async (_name, own, other, run) => {
      const fake = st(other);
      const err = await run(await ctx(fake)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
      expect((err as ActionOutcomeUnknownError).reason).toBe(`wrong terminal state: observed ${other}, expected ${own}`);
      expect(fake.statusCalls).toBe(1); // not the 150 ms deadline: it fails at once
      expect(fake.acts).toHaveLength(1);
    });

    it('create: act is called exactly once even when the poll ends UNKNOWN', async () => {
      const fake = st('retired');
      await expect(adapter.createListing(await ctx(fake), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
      expect(fake.acts).toHaveLength(1);
    });
  });

  describe('finish_by and the overall deadline', () => {
    const quick = createExtensionTestmarketAdapter({ pollIntervalMs: 5, deadlineMs: 400, finishMarginMs: 50 });

    it.each([
      ['published', 'create', (c: AdapterContext) => quick.createListing(c, pkg())],
      ['updated', 'update', (c: AdapterContext) => quick.updateListing(c, 'ext_1', pkg())],
      ['retired', 'retire', (c: AdapterContext) => quick.retireListing(c, 'ext_1')],
      ['sent', 'reply', (c: AdapterContext) => quick.sendReply(c, 'thr_1', 'x')],
    ])('%s (%s): the act body carries finish_by = start + deadlineMs - finishMarginMs', async (state, _name, go) => {
      const fake = fakeBridge({ status: () => ({ state }) });
      const c = await ctx(fake);
      const t0 = Date.now();
      await go(c);
      const t1 = Date.now();
      const fb = fake.acts[0]!.body['finish_by'];
      expect(typeof fb).toBe('number');
      expect(fb as number).toBeGreaterThanOrEqual(t0 + 400 - 50);
      expect(fb as number).toBeLessThanOrEqual(t1 + 400 - 50);
    });

    it('the default finishMarginMs is 2000 and deadlineMs must exceed it', async () => {
      const d = createExtensionTestmarketAdapter({ deadlineMs: 5000 });
      const fake = fakeBridge({ status: () => ({ state: 'published' }) });
      const c = await ctx(fake);
      const t0 = Date.now();
      await d.createListing(c, pkg());
      const t1 = Date.now();
      const fb = fake.acts[0]!.body['finish_by'] as number;
      expect(fb).toBeGreaterThanOrEqual(t0 + 5000 - 2000);
      expect(fb).toBeLessThanOrEqual(t1 + 5000 - 2000);
      expect(() => createExtensionTestmarketAdapter({ deadlineMs: 2000 })).toThrow(/finishMarginMs/);
      expect(() => createExtensionTestmarketAdapter({ deadlineMs: 1000 })).toThrow(/finishMarginMs/);
      expect(() => createExtensionTestmarketAdapter({ deadlineMs: 100, finishMarginMs: 100 })).toThrow(/finishMarginMs/);
      expect(() => createExtensionTestmarketAdapter({ deadlineMs: 101, finishMarginMs: 100 })).not.toThrow();
    });

    it('the poll deadline counts the act time: UNKNOWN about deadlineMs after the start', async () => {
      // a wide gap so a loaded machine cannot blur it: about 1000 ms if right, at least 1600 ms if the deadline started after act()
      const slow = createExtensionTestmarketAdapter({ pollIntervalMs: 5, deadlineMs: 1000, finishMarginMs: 50 });
      const fake = fakeBridge({ onAct: () => new Promise((r) => setTimeout(r, 600)), status: () => ({ state: 'running' }) });
      const c = await ctx(fake);
      const t0 = Date.now();
      await expect(slow.createListing(c, pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(995);
      expect(elapsed).toBeLessThan(1400);
    });
  });

  it('throws SessionLostError on the login page and never re-authenticates', async () => {
    const c = await ctx(fakeBridge());
    await c.page.context().clearCookies();
    await expect(adapter.findListing(c, pkg())).rejects.toBeInstanceOf(SessionLostError);
    await expect(adapter.checkSession(c)).resolves.toBe('LOGGED_OUT');
  });
});

// Opt-in inbox read through the extension (read-only: an inspection scope, never act(), never a page fallback).
describe('extension_testmarket adapter: inbox via the extension', () => {
  const thread = (o: Record<string, unknown> = {}) => ({
    external_thread_id: 'tmt_1',
    external_listing_id: 'tml_1',
    buyer_handle: 'Jane Buyer',
    messages: [
      { external_message_id: 'm1', direction: 'IN', body: 'Is it available?', sent_at: '2026-01-01T00:00:00.000Z' },
      { external_message_id: 'm2', direction: 'OUT', body: 'Yes it is.', sent_at: null },
    ],
    ...o,
  });
  interface InboxFake {
    bridge: ExtensionBridge;
    calls: Array<{ scope: unknown; kind: string; body: unknown; timeout: unknown }>;
    acts: number;
  }
  function inboxBridge(reply: () => unknown): InboxFake {
    const fake: InboxFake = { bridge: undefined as never, calls: [], acts: 0 };
    fake.bridge = {
      id: 'x',
      version: '0',
      async act() {
        fake.acts += 1;
        throw new Error('act must never be called for an inbox read');
      },
      async request(scope: unknown, kind: string, body: unknown, timeout: unknown) {
        fake.calls.push({ scope, kind, body, timeout });
        const r = reply();
        if (r instanceof Error) throw r;
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: r };
      },
    } as unknown as ExtensionBridge;
    return fake;
  }
  const viaExt = createExtensionTestmarketAdapter({ inboxVia: 'extension' });
  const readCtx = (fake?: InboxFake): AdapterContext => {
    const c: AdapterContext = { page: {} as never, account: account(), photoBytes: async () => Buffer.alloc(0) };
    if (fake) c.extensionRead = { bridge: fake.bridge };
    return c;
  };
  const read = (reply: unknown) => {
    const fake = inboxBridge(() => reply);
    return { fake, result: viaExt.readInbox(readCtx(fake)) };
  };

  it('a: the default adapter has no readsInboxViaExtension key and reads the page, no bridge call', async () => {
    expect('readsInboxViaExtension' in adapter).toBe(false);
    expect('readsInboxViaExtension' in createExtensionTestmarketAdapter({ inboxVia: 'page' })).toBe(false);
    const spy = vi.spyOn(testmarketAdapter, 'readInbox').mockResolvedValue([]);
    try {
      const fake = inboxBridge(() => ({ state: 'ok', threads: [] }));
      await expect(adapter.readInbox(readCtx(fake))).resolves.toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(fake.calls).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('b: exactly one inbox.read request with body {}, 25 s timeout and an inspection scope; never act', async () => {
    const { fake, result } = read({ state: 'ok', threads: [] });
    await result;
    expect(viaExt.readsInboxViaExtension).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ kind: 'inbox.read', body: {}, timeout: 25_000 });
    expect(scopeKind(fake.calls[0]!.scope)).toBe('inspection');
    expect(fake.acts).toBe(0);
  });

  it('c: ok returns the parsed threads; 500 threads pass, 501 are an invalid reply', async () => {
    await expect(read({ state: 'ok', threads: [thread()] }).result).resolves.toEqual([thread()]);
    const many = (n: number) => Array.from({ length: n }, (_, i) => thread({ external_thread_id: `t${i}` }));
    await expect(read({ state: 'ok', threads: many(500) }).result).resolves.toHaveLength(500);
    await expect(read({ state: 'ok', threads: many(501) }).result).rejects.toMatchObject({ message: 'EXTENSION_INBOX_INVALID_REPLY' });
  });

  it.each([
    ['logged_out', 'LOGGED_OUT'],
    ['challenged', 'CHALLENGED'],
    ['wrong_account', 'WRONG_ACCOUNT'],
  ])('d: state %s is a SessionLostError %s', async (state, expected) => {
    const err = await read({ state }).result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionLostError);
    expect((err as SessionLostError).state).toBe(expected);
  });

  it('e: unavailable keeps a well-formed reason and drops anything else', async () => {
    await expect(read({ state: 'unavailable', reason: 'reader_timeout' }).result).rejects.toMatchObject({ message: 'EXTENSION_INBOX_UNAVAILABLE:reader_timeout' });
    const bad = (await read({ state: 'unavailable', reason: 'Jane Buyer said hi' }).result.catch((e: unknown) => e)) as Error;
    expect(bad.message).toBe('EXTENSION_INBOX_UNAVAILABLE');
    await expect(read({ state: 'unavailable' }).result).rejects.toMatchObject({ message: 'EXTENSION_INBOX_UNAVAILABLE' });
  });

  it.each([
    ['direction SIDEWAYS', { state: 'ok', threads: [thread({ messages: [{ external_message_id: 'm', direction: 'SIDEWAYS', body: 'planted message text', sent_at: null }] })] }],
    ['empty thread id', { state: 'ok', threads: [thread({ external_thread_id: '', buyer_handle: 'planted-buyer' })] }],
    ['body 10001 chars', { state: 'ok', threads: [thread({ messages: [{ external_message_id: 'm', direction: 'IN', body: 'x'.repeat(10_001), sent_at: null }] })] }],
    ['ok without threads', { state: 'ok' }],
    ['unknown state', { state: 'SIDEWAYS' }],
    ['null body', null],
  ])('f: %s is an invalid reply and echoes nothing', async (_n, reply) => {
    const err = await read(reply).result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PreconditionError);
    const msg = (err as Error).message;
    expect(msg).toBe('EXTENSION_INBOX_INVALID_REPLY');
    for (const planted of ['SIDEWAYS', 'planted-buyer', 'planted message text', 'Jane Buyer']) expect(msg).not.toContain(planted);
  });

  it('g: error bodies and throws map to codes only, after exactly one request and no act', async () => {
    const once = async (reply: unknown) => {
      const { fake, result } = read(reply);
      const err = await result.catch((e: unknown) => e);
      expect(fake.calls).toHaveLength(1); // the adapter never retries a read itself; the executor decides
      expect(fake.acts).toBe(0);
      return err;
    };
    // BUSY, NOT_READY and unavailable are a read that can simply be tried again: plain errors, never a final precondition.
    for (const [reply, code] of [
      [{ error: 'BUSY' }, 'EXTENSION_INBOX_BUSY'],
      [{ error: 'NOT_READY' }, 'EXTENSION_INBOX_NOT_READY'],
      [{ state: 'unavailable', reason: 'reader_timeout' }, 'EXTENSION_INBOX_UNAVAILABLE:reader_timeout'],
    ] as const) {
      const err = await once(reply);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(PreconditionError);
      expect(err).not.toBeInstanceOf(SessionLostError);
      expect((err as Error).message).toBe(code);
    }
    const invalid = await once({ error: 'INVALID' });
    expect(invalid).toBeInstanceOf(PreconditionError);
    expect((invalid as Error).message).toBe('EXTENSION_INBOX_REQUEST_INVALID');
    // UNSUPPORTED is final whether the bridge throws it or answers it as a body.
    for (const reply of [new ExtensionError('UNSUPPORTED', 'kind not supported'), { error: 'UNSUPPORTED' }]) {
      const unsupported = await once(reply);
      expect(unsupported).toBeInstanceOf(PreconditionError);
      expect((unsupported as Error).message).toBe('EXTENSION_INBOX_UNSUPPORTED');
    }
    const generic = await once(new Error('secret-thread-text'));
    expect(generic).not.toBeInstanceOf(PreconditionError);
    expect((generic as Error).message).toBe('EXTENSION_INBOX_READ_FAILED');
  });

  it('h: without ctx.extensionRead it is EXTENSION_CONTEXT_MISSING and nothing is read', async () => {
    const spy = vi.spyOn(testmarketAdapter, 'readInbox').mockResolvedValue([]);
    try {
      const err = await viaExt.readInbox(readCtx()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PreconditionError);
      expect((err as Error).message).toBe('EXTENSION_CONTEXT_MISSING');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('i: an invalid inboxVia throws at construction', () => {
    expect(() => createExtensionTestmarketAdapter({ inboxVia: 'both' as never })).toThrow(/inboxVia/);
    expect(() => createExtensionTestmarketAdapter({ inboxVia: '' as never })).toThrow(/inboxVia/);
  });
});

describe('extensionAttemptsSettledWithoutEffect', () => {
  const settled = adapter.extensionAttemptsSettledWithoutEffect!;
  const readCtx = async (body: unknown | (() => never)): Promise<{ c: AdapterContext; requests: Array<{ scope: unknown; kind: string; body: unknown }>; acts: number }> => {
    const requests: Array<{ scope: unknown; kind: string; body: unknown }> = [];
    const state = { acts: 0 };
    const bridge = {
      async act() {
        state.acts += 1;
        throw new Error('act must never be called');
      },
      async request(scope: unknown, kind: string, b: unknown) {
        requests.push({ scope, kind, body: b });
        if (typeof body === 'function') return (body as () => never)();
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body };
      },
    } as unknown as ExtensionBridge;
    const c: AdapterContext = { page: undefined as never, account: account(), photoBytes: async () => Buffer.alloc(0), extensionRead: { bridge } };
    return { c, requests, get acts() { return state.acts; } };
  };
  const attempts = [{ job_id: 'job_x', attempt_no: 2 }];

  it('is true only for blocked with a non-empty reason', async () => {
    const r = await readCtx({ state: 'blocked', reason: 'FORM_REJECTED' });
    expect(await settled(r.c, attempts)).toBe(true);
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]!.kind).toBe('listing.status');
    expect(r.requests[0]!.body).toEqual({ attempt_id: 'job_x:2' });
    expect(scopeKind(r.requests[0]!.scope)).toBe('inspection');
    expect(r.acts).toBe(0);
  });

  it.each([
    ['running', { state: 'running' }],
    ['published', { state: 'published' }],
    ['updated', { state: 'updated' }],
    ['retired', { state: 'retired' }],
    ['sent', { state: 'sent' }],
    ['publish_unconfirmed', { state: 'publish_unconfirmed' }],
    ['unknown', { state: 'unknown' }],
    ['unknown with a reason', { state: 'unknown', reason: 'LEDGER_FAILED' }],
    ['blocked without a reason', { state: 'blocked' }],
    ['blocked with an empty reason', { state: 'blocked', reason: '' }],
    ['blocked with a non-string reason', { state: 'blocked', reason: 7 }],
    ['an error body', { error: 'NOT_READY' }],
    ['a non-object body', 'blocked'],
    ['a null body', null],
    ['an array body', ['blocked']],
  ])('is false for %s', async (_n, body) => {
    const r = await readCtx(body);
    expect(await settled(r.c, attempts)).toBe(false);
    expect(r.acts).toBe(0);
  });

  it('is false when the request throws, and without extensionRead', async () => {
    const r = await readCtx(() => {
      throw new Error('bridge down');
    });
    expect(await settled(r.c, attempts)).toBe(false);
    const bare: AdapterContext = { page: undefined as never, account: account(), photoBytes: async () => Buffer.alloc(0) };
    expect(await settled(bare, attempts)).toBe(false);
  });

  it('needs every attempt settled and asks for each', async () => {
    const r = await readCtx({ state: 'blocked', reason: 'X' });
    expect(await settled(r.c, [{ job_id: 'job_x', attempt_no: 1 }, { job_id: 'job_x', attempt_no: 2 }])).toBe(true);
    expect(r.requests.map((q) => (q.body as { attempt_id: string }).attempt_id)).toEqual(['job_x:1', 'job_x:2']);
    let n = 0;
    const mixed = await readCtx(() => ({ v: 1, kind: 'listing.status', correlation_id: 'c', nonce: 'n', body: ++n === 1 ? { state: 'blocked', reason: 'X' } : { state: 'running' } }) as never);
    expect(await settled(mixed.c, [{ job_id: 'job_x', attempt_no: 1 }, { job_id: 'job_x', attempt_no: 2 }])).toBe(false);
  });

  it('asks about the same attempt id that run() sends for the same scope', async () => {
    const fake = fakeBridge({ status: () => ({ state: 'published' }) });
    await adapter.createListing(await ctx(fake, createAttemptScope('job-same', 7)), pkg());
    const sent = (fake.acts[0]!.body as { attempt_id: string }).attempt_id;
    const r = await readCtx({ state: 'blocked', reason: 'X' });
    await settled(r.c, [{ job_id: 'job-same', attempt_no: 7 }]);
    expect((r.requests[0]!.body as { attempt_id: string }).attempt_id).toBe(sent);
  });
});
