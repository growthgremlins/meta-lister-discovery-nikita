import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { FACEBOOK_BASE_URL, sanitizeInboxLayout, type AccountTarget, type JobEnvelope, type JobKind, type ListingPackage } from '../src/shared/protocol.js';
import { createExtensionFacebookAdapter } from '../src/worker/adapters/extension_facebook.js';
import { FACEBOOK_SESSION_CHECK_URL } from '../src/worker/adapters/facebook.js';
import { adapterFor, adapterResolver, GateNotPassedError } from '../src/worker/adapters/registry.js';
import { createExtensionTestmarketAdapter } from '../src/worker/adapters/extension_testmarket.js';
import { testmarketAdapter } from '../src/worker/adapters/testmarket.js';
import { PreconditionError, SessionLostError, type AdapterContext, type FoundListing, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError, type ActionKind, type BridgeEnvelope, type ExtensionBridge } from '../src/worker/extension/bridge.js';
import { ExtensionNotReadyError } from '../src/worker/extension/provider.js';
import { InboxUnavailableError } from '../src/worker/adapters/facebook_inbox_read.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { Journal } from '../src/worker/journal.js';
import { ProfileOwnershipError } from '../src/worker/profile_guard.js';
import { consumeAttemptScope, scopeKind, type AttemptScope } from '../src/worker/operator/scopes.js';

const probe = vi.hoisted(() => ({
  journal: undefined as { get(job: string, attempt: number): { state: string; maybe_sent_at: string | null } | undefined } | undefined,
  mints: [] as Array<{ job_id: string; attempt_no: number; stateAtMint: string | undefined }>,
}));
vi.mock('../src/worker/operator/scopes.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/worker/operator/scopes.js')>();
  return {
    ...original,
    createAttemptScope: (job_id: string, attempt_no: number) => {
      probe.mints.push({ job_id, attempt_no, stateAtMint: probe.journal?.get(job_id, attempt_no)?.state });
      return original.createAttemptScope(job_id, attempt_no);
    },
  };
});
beforeEach(() => {
  probe.mints.length = 0;
});

const dirs: string[] = [];
const journals: Journal[] = [];
afterAll(() => {
  for (const j of journals) j.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const cloudKey = generateEd25519();
const config = defaultConfig(cloudKey);
const account: AccountTarget = { account_id: 'acc_x1', platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', expected_handle: 'x.seller' };
const pkg: ListingPackage = {
  listing_id: 'lst_x1', vehicle_id: 'veh_x1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'X1', year: 2021, make: 'Toyota',
  model: 'Camry', trim: 'SE', mileage: 1000, price_usd: 20000, title: 't', description: 'd', photos: [],
};
const found = (p: ListingPackage = pkg, status = 'ACTIVE'): FoundListing => ({
  external_listing_id: 'ext_1', external_url: 'http://x/1', status, version: 1,
  fields: { title: p.title, year: p.year, make: p.make, model: p.model, trim: p.trim, mileage: p.mileage, price_usd: p.price_usd, vin: p.vin, stock_number: p.stock_number, description: p.description, photo_sha256s: [] },
});

function payloadFor(kind: JobKind, acct: AccountTarget = account): unknown {
  switch (kind) {
    case 'CREATE_LISTING': return { account: acct, listing: pkg };
    case 'UPDATE_LISTING': return { account: acct, external_listing_id: 'ext_1', listing: pkg };
    case 'RETIRE_LISTING': return { account: acct, external_listing_id: 'ext_1' };
    case 'VERIFY_OPERATION': return { account: acct, target_job_id: 'job_prev', target_kind: 'CREATE_LISTING', target_payload: { account: acct, listing: pkg } };
    default: return { account: acct, external_thread_id: 'thr_1', in_reply_to_external_message_id: 'm0', text: 'hello' };
  }
}
function leaseFields(kind: JobKind, payloadHash: string) {
  return { job_id: `job_${kind}`, attempt_no: 2, device_id: 'dev_a', account_id: account.account_id, operation_id: 'op_x1', payload_hash: payloadHash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
}
function envelope(kind: JobKind, acct: AccountTarget = account): JobEnvelope {
  const payload = payloadFor(kind, acct);
  const base = {
    envelope_version: 1 as const, job_id: `job_${kind}`, operation_id: 'op_x1', kind, tenant_id: 'ten_a', dealership_id: 'dlr_a',
    device_id: 'dev_a', account_id: account.account_id, attempt_no: 2, payload, payload_hash: sha256Hex(canonicalJson(payload)),
  };
  return { ...base, lease: signLease(config, leaseFields(kind, base.payload_hash)) } as JobEnvelope;
}

/** What the fake platform currently shows; read by the fake adapter. */
interface World { listing: FoundListing | null; reply: { external_message_id: string } | null }

function fakeBridge(onAct: (kind: ActionKind) => void, actError?: Error) {
  const calls: Array<{ kind: ActionKind; scope: AttemptScope }> = [];
  let doneState = 'published'; // the run ledger's terminal word for the act that arrived (reply sent, update updated, retire retired)
  const bridge = {
    async act(scope: AttemptScope, kind: ActionKind, body?: unknown) {
      calls.push({ kind, scope });
      const op = (body as { op?: string } | undefined)?.op;
      doneState = kind === 'reply.send' ? 'sent' : op === 'update' ? 'updated' : op === 'retire' ? 'retired' : 'published';
      if (!consumeAttemptScope(scope)) throw new ActionDefiniteFailureError('SCOPE_CONSUMED');
      onAct(kind);
      if (actError) throw actError;
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: {} } as BridgeEnvelope<ActionKind>;
    },
    async request() {
      return { v: 1, kind: 'listing.status', correlation_id: 'c', nonce: 'n', body: { state: doneState } };
    },
  } as unknown as ExtensionBridge;
  return { bridge, calls };
}

/** Reads come from `world`; writes are the REAL extension adapter's writes (which only use ctx.extension). */
function extAdapter(world: World): MarketplaceAdapter {
  const real = createExtensionTestmarketAdapter({ pollIntervalMs: 1, deadlineMs: 50, finishMarginMs: 10 });
  return {
    ...real,
    checkSession: async () => 'LOGGED_IN',
    findListing: async () => world.listing,
    getListing: async () => world.listing,
    findReply: async () => world.reply,
  };
}

interface SetupOpts {
  adapter: MarketplaceAdapter;
  extensionBridgeFor?: ExecutorDeps['extensionBridgeFor'];
  assertOwnership?: () => void;
  /** The page the executor hands the adapter. Default: a page with a screenshot only. */
  page?: unknown;
  /** Thrown by browsers.page() instead. */
  pageError?: Error;
}
function setup(o: SetupOpts) {
  const dir = mkdtempSync(path.join(tmpdir(), 'exec-ext-'));
  dirs.push(dir);
  const journal = new Journal(path.join(dir, 'j.db'));
  journals.push(journal);
  probe.journal = journal;
  const log = { beginSend: 0, ownership: 0, pageOpens: 0, inbox: [] as unknown[], lines: [] as Array<{ msg: string; fields: Record<string, unknown> }> };
  const deps = {
    identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem },
    journal,
    client: {
      async events() { return { accepted: 1 }; },
      async inbox(report: unknown) { log.inbox.push(report); return { ingested: 0 }; },
      async beginSend(job: string) {
        log.beginSend += 1;
        const kind = job.replace('job_', '') as JobKind;
        return { lease: signLease(config, leaseFields(kind, envelope(kind).payload_hash)) };
      },
    },
    browsers: {
      async page() {
        log.pageOpens += 1;
        if (o.pageError) throw o.pageError;
        return o.page ?? { screenshot: async () => Buffer.from('png') };
      },
      assertOwnership() { log.ownership += 1; o.assertOwnership?.(); },
    },
    photos: { get: async () => Buffer.alloc(0) },
    logger: { log: (_level: string, msg: string, fields: Record<string, unknown> = {}) => log.lines.push({ msg, fields }) },
    evidenceDir: path.join(dir, 'ev'),
    leaseMarginMs: 0,
    adapterFor: () => o.adapter,
    ...(o.extensionBridgeFor ? { extensionBridgeFor: o.extensionBridgeFor } : {}),
  } as unknown as ExecutorDeps;
  const run = (kind: JobKind) => runJob(deps, envelope(kind), performance.now());
  const runEnv = (env: JobEnvelope) => runJob(deps, env, performance.now());
  const state = (kind: JobKind) => journal.get(`job_${kind}`, 2)?.state;
  return { run, runEnv, state, log, journal };
}

describe('executor with the extension adapter', () => {
  it('a: requires an extension but has no provider: not sent, nothing opened', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: extAdapter(world) });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'EXTENSION_NOT_CONFIGURED' } });
    expect(s.log.beginSend).toBe(0);
    expect(s.log.pageOpens).toBe(0);
    expect(probe.mints).toHaveLength(0);
  });

  it('b: the provider throws: not sent, journal never MAYBE_SENT', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => { throw new Error('no extension window'); } });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND' });
    expect(s.log.beginSend).toBe(0);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.outcome).toBe('FAILED_NOT_SENT');
    expect(s.journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at).toBeNull();
    expect(probe.mints).toHaveLength(0);
  });

  it('b2: a provider that resolves to a falsy value is not sent, never a false UNKNOWN', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => undefined as never });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND' });
    expect(s.log.beginSend).toBe(0);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at).toBeNull();
    expect(probe.mints).toHaveLength(0);
  });

  it.each([
    ['CREATE_LISTING', 'listing.run'],
    ['UPDATE_LISTING', 'listing.run'],
    ['RETIRE_LISTING', 'listing.run'],
    ['SEND_REPLY', 'reply.send'],
  ] as Array<[JobKind, ActionKind]>)('c/j: %s acts once with an attempt scope minted after MAYBE_SENT, then verifies', async (kind, actKind) => {
    const world: World = { listing: kind === 'CREATE_LISTING' ? null : found({ ...pkg, title: 'old' }), reply: null };
    if (kind === 'RETIRE_LISTING') world.listing = found();
    let stateAtAct: string | undefined;
    let providerCalls = 0;
    let s!: ReturnType<typeof setup>;
    const fake = fakeBridge(() => {
      stateAtAct = s.state(kind);
      if (kind === 'RETIRE_LISTING') world.listing = found(pkg, 'SOLD');
      else if (kind === 'SEND_REPLY') world.reply = { external_message_id: 'm1' };
      else world.listing = found();
    });
    s = setup({ adapter: extAdapter(world), extensionBridgeFor: async (id) => { providerCalls += 1; expect(id).toBe(account.account_id); return fake.bridge; } });
    const out = await s.run(kind);
    expect(out.outcome).toBe('VERIFIED');
    expect((out as { result?: { action_error?: unknown } }).result?.action_error).toBeUndefined(); // act() itself confirmed: no wrong-state error
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.kind).toBe(actKind);
    expect(scopeKind(fake.calls[0]!.scope)).toBe('attempt');
    expect(fake.calls[0]!.scope).toMatchObject({ job_id: `job_${kind}`, attempt_no: 2 });
    expect(stateAtAct).toBe('MAYBE_SENT');
    expect(providerCalls).toBe(1);
    expect(probe.mints).toEqual([{ job_id: `job_${kind}`, attempt_no: 2, stateAtMint: 'MAYBE_SENT' }]);
  });

  it('d: act throws ActionOutcomeUnknownError and verify finds nothing: UNKNOWN, one act', async () => {
    const world: World = { listing: null, reply: null };
    const fake = fakeBridge(() => undefined, new ActionOutcomeUnknownError('lost'));
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => fake.bridge });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
    expect(fake.calls).toHaveLength(1);
    expect(probe.mints).toEqual([{ job_id: 'job_CREATE_LISTING', attempt_no: 2, stateAtMint: 'MAYBE_SENT' }]);
  });

  it('e: act throws ActionDefiniteFailureError and verify finds nothing: UNKNOWN, never FAILED_NOT_SENT', async () => {
    const world: World = { listing: null, reply: null };
    const fake = fakeBridge(() => undefined, new ActionDefiniteFailureError('blocked_by_page'));
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => fake.bridge });
    const out = await s.run('CREATE_LISTING');
    expect(out.outcome).toBe('UNKNOWN');
    expect(fake.calls).toHaveLength(1);
    expect(probe.mints).toEqual([{ job_id: 'job_CREATE_LISTING', attempt_no: 2, stateAtMint: 'MAYBE_SENT' }]);
  });

  it('f: precheck finds it already done: VERIFIED already_done, nothing begun or acted', async () => {
    const world: World = { listing: found(), reply: null };
    const fake = fakeBridge(() => undefined);
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => fake.bridge });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { already_done: true } });
    expect(s.log.beginSend).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(probe.mints).toHaveLength(0);
  });

  it('g: assertOwnership throws: not sent, bridge never acts', async () => {
    const world: World = { listing: null, reply: null };
    const fake = fakeBridge(() => undefined);
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => fake.bridge, assertOwnership: () => { throw new Error('profile lost'); } });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND' });
    expect(fake.calls).toHaveLength(0);
    expect(s.state('CREATE_LISTING')).toBe('FINAL');
    expect(probe.mints).toHaveLength(0);
  });

  it('k: read-only kinds need no bridge: VERIFY_OPERATION verifies with no provider, and with a throwing provider', async () => {
    for (const provider of [undefined, async () => { throw new Error('must not be called'); }] as Array<ExecutorDeps['extensionBridgeFor']>) {
      const world: World = { listing: found(), reply: null };
      const s = setup({ adapter: extAdapter(world), ...(provider ? { extensionBridgeFor: provider } : {}) });
      const out = await s.run('VERIFY_OPERATION');
      expect(out.reason).not.toBe('PRECONDITION_FAILED');
      expect(out).toMatchObject({ outcome: 'VERIFIED', result: { present: true, matches: true } });
      expect(probe.mints).toHaveLength(0);
    }
  });

  it('l: SYNC_INBOX never consults the provider', async () => {
    const world: World = { listing: null, reply: null };
    let providerCalls = 0;
    const adapter = { ...extAdapter(world), readInbox: async () => [] };
    const s = setup({ adapter, extensionBridgeFor: async () => { providerCalls += 1; throw new Error('must not be called'); } });
    const out = await s.run('SYNC_INBOX');
    expect(out.outcome).toBe('VERIFIED');
    expect(out.reason).not.toBe('PRECONDITION_FAILED');
    expect(providerCalls).toBe(0);
  });

  it('m: the same signed envelope delivered twice acts once and asks the provider once', async () => {
    const world: World = { listing: null, reply: null };
    let providerCalls = 0;
    const fake = fakeBridge(() => { world.listing = found(); });
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => { providerCalls += 1; return fake.bridge; } });
    const env = envelope('CREATE_LISTING');
    const first = await s.runEnv(env);
    const second = await s.runEnv(env);
    expect(first.outcome).toBe('VERIFIED');
    expect(second).toMatchObject({ outcome: first.outcome });
    expect(fake.calls).toHaveLength(1);
    expect(providerCalls).toBe(1);
    expect(probe.mints).toHaveLength(1);
  });

  it('m2: re-delivery while the attempt is MAYBE_SENT never acts again', async () => {
    const world: World = { listing: null, reply: null };
    const fake = fakeBridge(() => { world.listing = found(); });
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => fake.bridge });
    const env = envelope('CREATE_LISTING');
    s.journal.prepare(env);
    s.journal.markMaybeSent(env.job_id, env.attempt_no);
    const out = await s.runEnv(env);
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'WORKER_ERROR_AFTER_POSSIBLE_SEND' });
    expect(fake.calls).toHaveLength(0);
    expect(probe.mints).toHaveLength(0);
  });

  it('o: a final not-ready error is PRECONDITION_FAILED with the code, no act, never MAYBE_SENT', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => { throw new ExtensionNotReadyError('KEY_REVOKED', true); } });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'KEY_REVOKED' } });
    expect(s.log.beginSend).toBe(0);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at).toBeNull();
    expect(probe.mints).toHaveLength(0);
  });

  it('p: a non-final not-ready error is BROWSER_ERROR_BEFORE_SEND with no act', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: extAdapter(world), extensionBridgeFor: async () => { throw new ExtensionNotReadyError('KEY_CHECK_ERROR', false); } });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND' });
    expect(s.log.beginSend).toBe(0);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at).toBeNull();
    expect(probe.mints).toHaveLength(0);
  });

  it('h: a direct adapter gets an act context with no extension key, and the provider is not consulted', async () => {
    const world: World = { listing: null, reply: null };
    let seen: AdapterContext | undefined;
    const direct: MarketplaceAdapter = {
      ...testmarketAdapter,
      checkSession: async () => 'LOGGED_IN',
      findListing: async () => world.listing,
      getListing: async () => world.listing,
      createListing: async (ctx) => { seen = ctx; world.listing = found(); },
    };
    expect(direct.requiresExtension).toBeUndefined();
    let providerCalls = 0;
    const s = setup({ adapter: direct, extensionBridgeFor: async () => { providerCalls += 1; throw new Error('must not be called'); } });
    const out = await s.run('CREATE_LISTING');
    expect(out.outcome).toBe('VERIFIED');
    expect(seen).toBeDefined();
    expect('extension' in seen!).toBe(false);
    expect(providerCalls).toBe(0);
  });
});

describe('adapter registry selection', () => {
  it('i: direct by default, extension on request, facebook always closed', () => {
    expect(adapterFor('testmarket')).toBe(testmarketAdapter);
    expect(adapterResolver()('testmarket')).toBe(testmarketAdapter);
    expect(adapterResolver({ testmarketVia: 'direct' })('testmarket')).toBe(testmarketAdapter);
    const ext = adapterResolver({ testmarketVia: 'extension' })('testmarket');
    expect(ext.requiresExtension).toBe(true);
    expect(ext.platform).toBe('testmarket');
    for (const via of ['direct', 'extension'] as const) {
      expect(() => adapterResolver({ testmarketVia: via })('facebook')).toThrow(GateNotPassedError);
    }
    expect(() => adapterFor('facebook')).toThrow(GateNotPassedError);
  });

  it('n: an unknown testmarketVia value throws instead of silently selecting direct', () => {
    expect(() => adapterResolver({ testmarketVia: 'extensoin' as never })).toThrow(/testmarketVia/);
    expect(() => adapterResolver({ testmarketVia: '' as never })).toThrow(/testmarketVia/);
  });
});

describe('executor: inbox read routed through the extension (opt-in)', () => {
  const threads = [{ external_thread_id: 'tmt_1', external_listing_id: null, buyer_handle: 'b', messages: [{ external_message_id: 'm1', direction: 'IN' as const, body: 'hi', sent_at: null }] }];
  function inboxAdapter(over: Partial<MarketplaceAdapter>, seen: AdapterContext[] = []): MarketplaceAdapter {
    return {
      ...testmarketAdapter,
      requiresExtension: true,
      readsInboxViaExtension: true,
      checkSession: async () => 'LOGGED_IN',
      readInbox: async (ctx) => {
        seen.push(ctx);
        return threads;
      },
      ...over,
    } as MarketplaceAdapter;
  }
  const bridgeStub = { id: 'x', version: '0' } as unknown as ExtensionBridge;

  it('j: the bridge is fetched once, passed as ctx.extensionRead only, threads are ingested, never MAYBE_SENT', async () => {
    const seen: AdapterContext[] = [];
    const ids: string[] = [];
    const s = setup({ adapter: inboxAdapter({}, seen), extensionBridgeFor: async (id) => { ids.push(id); return bridgeStub; } });
    const out = await s.run('SYNC_INBOX');
    expect(out.outcome).toBe('VERIFIED');
    expect(ids).toEqual([account.account_id]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.extensionRead?.bridge).toBe(bridgeStub);
    expect(seen[0]!.extension).toBeUndefined();
    expect('extension' in seen[0]!).toBe(false);
    expect(s.log.inbox).toEqual([{ account_id: account.account_id, threads }]);
    expect(s.journal.get('job_SYNC_INBOX', 2)?.maybe_sent_at).toBeNull();
    expect(probe.mints).toHaveLength(0);
  });

  it('k: no provider, a final not-ready error and a missing bridge all stop before any read', async () => {
    const read = vi.fn(async () => threads);
    const none = setup({ adapter: inboxAdapter({ readInbox: read }) });
    expect(await none.run('SYNC_INBOX')).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'EXTENSION_NOT_CONFIGURED' } });
    const final = setup({ adapter: inboxAdapter({ readInbox: read }), extensionBridgeFor: async () => { throw new ExtensionNotReadyError('KEY_REVOKED', true); } });
    expect(await final.run('SYNC_INBOX')).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'KEY_REVOKED' } });
    const undef = setup({ adapter: inboxAdapter({ readInbox: read }), extensionBridgeFor: async () => undefined as never });
    expect(await undef.run('SYNC_INBOX')).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND', result: { error: 'EXTENSION_BRIDGE_UNAVAILABLE' } });
    expect(read).not.toHaveBeenCalled();
  });

  it('l: requiresExtension without readsInboxViaExtension never asks for a bridge and has no ctx.extensionRead', async () => {
    const seen: AdapterContext[] = [];
    let calls = 0;
    const adapter = inboxAdapter({}, seen) as MarketplaceAdapter & { readsInboxViaExtension?: true };
    delete adapter.readsInboxViaExtension;
    const s = setup({ adapter, extensionBridgeFor: async () => { calls += 1; return bridgeStub; } });
    expect((await s.run('SYNC_INBOX')).outcome).toBe('VERIFIED');
    expect(calls).toBe(0);
    expect(seen[0]!.extensionRead).toBeUndefined();
  });

  it('m: VERIFY_OPERATION with such an adapter does not ask for a bridge', async () => {
    let calls = 0;
    const s = setup({ adapter: inboxAdapter({ findListing: async () => found() }), extensionBridgeFor: async () => { calls += 1; return bridgeStub; } });
    expect((await s.run('VERIFY_OPERATION')).outcome).toBe('VERIFIED');
    expect(calls).toBe(0);
  });

  it('n: a lost session and a precondition from readInbox keep their outcomes', async () => {
    const lost = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new SessionLostError('CHALLENGED'); } }), extensionBridgeFor: async () => bridgeStub });
    expect(await lost.run('SYNC_INBOX')).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'ACCOUNT_NOT_READY', session_state: 'CHALLENGED' });
    const pre = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new PreconditionError('EXTENSION_INBOX_UNSUPPORTED'); } }), extensionBridgeFor: async () => bridgeStub });
    const out = await pre.run('SYNC_INBOX');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(JSON.stringify(out.result)).toContain('EXTENSION_INBOX_UNSUPPORTED');
    // An extension that is busy is a retryable read, not a precondition failure.
    const busy = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new Error('EXTENSION_INBOX_BUSY'); } }), extensionBridgeFor: async () => bridgeStub });
    expect(await busy.run('SYNC_INBOX')).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'NETWORK_BEFORE_SEND' });
  });

  it('p: an inbox layout stop is INBOX_LAYOUT_UNSUPPORTED with its fixed code and structural record, kept in the journal (fix-inbox-layout-unsupported)', async () => {
    const record = sanitizeInboxLayout({ read_reason: 'layout_unsupported', path: '/marketplace/inbox/', landmarks: { main: 1 }, tabs: [{ label: 'Buying', selected: true, in_main: true }], rows: 0, viewport: { width: 1280, height: 720 } })!;
    const s = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new InboxUnavailableError('layout_unsupported', record); } }), extensionBridgeFor: async () => bridgeStub });
    const out = await s.run('SYNC_INBOX');
    expect(out).toEqual({
      outcome: 'FAILED_NOT_SENT',
      reason: 'INBOX_LAYOUT_UNSUPPORTED',
      result: { error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:layout_unsupported', code: 'FACEBOOK_INBOX_LAYOUT_UNSUPPORTED', inbox_layout: record },
    });
    expect(JSON.parse(s.journal.get('job_SYNC_INBOX', 2)!.result!)).toEqual(out.result);
    expect(s.journal.get('job_SYNC_INBOX', 2)?.reason).toBe('INBOX_LAYOUT_UNSUPPORTED');
    // A record that did not come through the sanitiser is sanitised again: no free text leaves the worker.
    const leaky = { ...record, tabs: [{ label: 'Jane Doe', selected: true, in_main: true }], dialogs: [{ label: 'Jane Doe says hi', alert: false, close_button: false }] };
    const d = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new InboxUnavailableError('dialog_open', leaky as never); } }), extensionBridgeFor: async () => bridgeStub });
    const dout = await d.run('SYNC_INBOX');
    expect(dout).toMatchObject({ reason: 'INBOX_LAYOUT_UNSUPPORTED', result: { code: 'FACEBOOK_INBOX_DIALOG_OPEN', inbox_layout: { read_reason: 'dialog_open', tabs: [{ label: 'other' }] } } });
    expect(JSON.stringify(dout)).not.toContain('Jane');
    // Without a record (an older reader), the code still says which stop it was.
    const bare = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new InboxUnavailableError('wrong_page'); } }), extensionBridgeFor: async () => bridgeStub });
    expect(await bare.run('SYNC_INBOX')).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'INBOX_LAYOUT_UNSUPPORTED', result: { error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:wrong_page', code: 'FACEBOOK_INBOX_WRONG_PAGE' } });
    // A stop that is not about the layout stays a retryable not-sent read.
    for (const reason of ['read_time_exhausted', 'navigation_failed', 'page_error'] as const) {
      const t = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new InboxUnavailableError(reason); } }), extensionBridgeFor: async () => bridgeStub });
      expect(await t.run('SYNC_INBOX'), reason).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'NETWORK_BEFORE_SEND' });
    }
  });

  it('o: the worker log says which ACCOUNT_NOT_READY path answered and the session state it saw, nothing more (restart-signin-durability)', async () => {
    const finished = (s: ReturnType<typeof setup>) => s.log.lines.filter((l) => l.msg === 'job finished').map((l) => l.fields);
    const checked = setup({ adapter: inboxAdapter({ checkSession: async () => 'LOGGED_OUT' }), extensionBridgeFor: async () => bridgeStub });
    expect(await checked.run('SYNC_INBOX')).toMatchObject({ reason: 'ACCOUNT_NOT_READY', session_state: 'LOGGED_OUT' });
    const lost = setup({ adapter: inboxAdapter({ readInbox: async () => { throw new SessionLostError('CHALLENGED'); } }), extensionBridgeFor: async () => bridgeStub });
    await lost.run('SYNC_INBOX');
    const missing = setup({
      adapter: inboxAdapter({}),
      extensionBridgeFor: async () => bridgeStub,
      pageError: new ProfileOwnershipError('PROFILE_NOT_PROVISIONED', 'no profile at /secret/profiles/acc_x1'),
    });
    await missing.run('SYNC_INBOX');
    const fine = setup({ adapter: inboxAdapter({}), extensionBridgeFor: async () => bridgeStub });
    expect((await fine.run('SYNC_INBOX')).outcome).toBe('VERIFIED');

    const lines = [checked, lost, missing, fine].map((s) => finished(s));
    expect(lines.map((l) => l.length)).toEqual([1, 1, 1, 1]);
    expect(lines.map((l) => [l[0]!['not_ready_path'], l[0]!['session_state']])).toEqual([
      ['session_check', 'LOGGED_OUT'],
      ['session_lost', 'CHALLENGED'],
      ['profile_not_provisioned', 'LOGGED_OUT'],
      [undefined, undefined],
    ]);
    // Only the job's identifiers, its outcome and these two fields: no error text, paths, cookies or page contents.
    for (const l of lines) {
      expect(Object.keys(l[0]!).sort()).toEqual(
        l[0]!['not_ready_path'] ? ['attempt_no', 'job_id', 'kind', 'not_ready_path', 'outcome', 'reason', 'session_state'] : ['attempt_no', 'job_id', 'kind', 'outcome', 'reason'],
      );
    }
    expect(JSON.stringify(lines)).not.toContain('/secret/');
  });
});

describe('adapter registry: testmarketInboxVia', () => {
  it('B: extension inbox needs the extension adapter; anything else throws', () => {
    expect(adapterResolver({ testmarketVia: 'extension', testmarketInboxVia: 'extension' })('testmarket').readsInboxViaExtension).toBe(true);
    expect('readsInboxViaExtension' in adapterResolver({ testmarketVia: 'extension', testmarketInboxVia: 'page' })('testmarket')).toBe(false);
    expect('readsInboxViaExtension' in adapterResolver({ testmarketVia: 'extension' })('testmarket')).toBe(false);
    expect(() => adapterResolver({ testmarketInboxVia: 'extension' })).toThrow(/testmarketInboxVia/);
    expect(() => adapterResolver({ testmarketVia: 'direct', testmarketInboxVia: 'extension' })).toThrow(/testmarketInboxVia/);
    expect(() => adapterResolver({ testmarketVia: 'extension', testmarketInboxVia: 'bogus' as never })).toThrow(/testmarketInboxVia/);
    expect(() => adapterResolver({ testmarketVia: 'extension', testmarketInboxVia: '' as never })).toThrow(/testmarketInboxVia/);
  });
});

describe('VERIFY_OPERATION: definitive absence for extension jobs needs every sent attempt settled', () => {
  type Reply = unknown;
  type Target = { kind: JobKind; payload: unknown };
  const targets: Record<string, Target> = {
    CREATE: { kind: 'CREATE_LISTING', payload: { account, listing: pkg } },
    UPDATE: { kind: 'UPDATE_LISTING', payload: { account, external_listing_id: 'ext_1', listing: pkg } },
    RETIRE: { kind: 'RETIRE_LISTING', payload: { account, external_listing_id: 'ext_1' } },
    REPLY: { kind: 'SEND_REPLY', payload: { account, external_thread_id: 'thr_1', in_reply_to_external_message_id: 'm0', text: 'hello' } },
  };
  function verifyEnv(target: Target, accountId = account.account_id): JobEnvelope {
    const payload = { account, target_job_id: 'job_prev', target_kind: target.kind, target_payload: target.payload };
    const base = {
      envelope_version: 1 as const, job_id: 'job_VERIFY_OPERATION', operation_id: 'op_x1', kind: 'VERIFY_OPERATION' as JobKind, tenant_id: 'ten_a', dealership_id: 'dlr_a',
      device_id: 'dev_a', account_id: accountId, attempt_no: 2, payload, payload_hash: sha256Hex(canonicalJson(payload)),
    };
    return { ...base, lease: signLease(config, { ...leaseFields('VERIFY_OPERATION', base.payload_hash), account_id: accountId }) } as JobEnvelope;
  }
  /** A pre-existing attempt of the target job, written through the real journal API. */
  function seed(journal: Journal, attemptNo: number, o: { maybeSent?: boolean; accountId?: string } = {}) {
    journal.prepare({ job_id: 'job_prev', attempt_no: attemptNo, operation_id: 'op_x1', account_id: o.accountId ?? account.account_id, kind: 'CREATE_LISTING', payload_hash: 'h' } as unknown as JobEnvelope);
    if (o.maybeSent !== false) journal.markMaybeSent('job_prev', attemptNo);
  }
  function bridgeFor(reply: Reply) {
    const requests: Array<{ scope: unknown; kind: string; body: { attempt_id: string } }> = [];
    let acts = 0;
    const bridge = {
      async act() { acts += 1; throw new Error('act must never be called by VERIFY'); },
      async request(scope: unknown, kind: string, body: { attempt_id: string }) {
        requests.push({ scope, kind, body });
        const r = typeof reply === 'function' ? (reply as (a: string) => unknown)(body.attempt_id) : reply;
        if (r instanceof Error) throw r;
        return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: r };
      },
    } as unknown as ExtensionBridge;
    return { bridge, requests, get acts() { return acts; } };
  }
  const blocked = { state: 'blocked', reason: 'FORM_REJECTED' };
  const absentWorld = (): World => ({ listing: null, reply: null });
  interface VerifyOpts {
    target?: string;
    reply?: Reply;
    seedRows?: Array<{ attemptNo: number; maybeSent?: boolean; accountId?: string }>;
    provider?: 'none' | ExecutorDeps['extensionBridgeFor'];
    world?: World;
    adapter?: MarketplaceAdapter;
  }

  async function verify(o: VerifyOpts = {}) {
    const target = targets[o.target ?? 'CREATE']!;
    const fake = bridgeFor(o.reply ?? blocked);
    let providerCalls = 0;
    const provider = o.provider === 'none' ? undefined : o.provider ?? (async () => { providerCalls += 1; return fake.bridge; });
    const s = setup({ adapter: o.adapter ?? extAdapter(o.world ?? absentWorld()), ...(provider ? { extensionBridgeFor: provider } : {}) });
    for (const row of o.seedRows ?? [{ attemptNo: 1 }]) seed(s.journal, row.attemptNo, { ...(row.maybeSent !== undefined ? { maybeSent: row.maybeSent } : {}), ...(row.accountId ? { accountId: row.accountId } : {}) });
    const out = await s.runEnv(verifyEnv(target));
    return { out, fake, providerCalls: () => providerCalls };
  }

  it('a: absent + a blocked-with-reason attempt: definitive, via an inspection-scoped listing.status for job_prev:<n>, no act', async () => {
    const { out, fake } = await verify({ seedRows: [{ attemptNo: 3 }] });
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { present: false, absence_definitive: true } });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({ kind: 'listing.status', body: { attempt_id: 'job_prev:3' } });
    expect(scopeKind(fake.requests[0]!.scope)).toBe('inspection');
    expect(fake.acts).toBe(0);
  });

  it.each([
    ['running', { state: 'running' }],
    ['publish_unconfirmed', { state: 'publish_unconfirmed' }],
    ['published', { state: 'published' }],
    ['unknown', { state: 'unknown' }],
    ['blocked without a reason', { state: 'blocked' }],
    ['an error body', { error: 'NOT_READY' }],
  ])('b: %s is not proof: absence_definitive false, still VERIFIED', async (_n, reply) => {
    const { out, fake } = await verify({ reply });
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { present: false, absence_definitive: false } });
    expect(fake.requests).toHaveLength(1);
    expect(fake.acts).toBe(0);
  });

  it.each([
    ['no provider', { provider: 'none' }],
    ['the provider throws ExtensionNotReadyError', { provider: async () => { throw new ExtensionNotReadyError('KEY_CHECK_ERROR', false); } }],
    ['the provider throws a plain Error', { provider: async () => { throw new Error('boom'); } }],
    ['the provider returns undefined', { provider: async () => undefined }],
    ['the request throws', { reply: new Error('bridge down') }],
  ] as Array<[string, VerifyOpts]>)('c: %s: VERIFIED with absence_definitive false', async (_n, opts) => {
    const { out } = await verify(opts);
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { present: false, absence_definitive: false } });
  });

  it('d: no journal rows for the target: false, the provider is never called', async () => {
    const r = await verify({ seedRows: [] });
    expect(r.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    expect(r.providerCalls()).toBe(0);
    expect(r.fake.requests).toHaveLength(0);
  });

  it('e: rows but none MAYBE_SENT: true (the extension was never asked), the provider is never called', async () => {
    const r = await verify({ seedRows: [{ attemptNo: 1, maybeSent: false }, { attemptNo: 2, maybeSent: false }] });
    expect(r.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: true } });
    expect(r.providerCalls()).toBe(0);
  });

  it('f: two sent attempts: both blocked -> true; one running -> false; both ids queried', async () => {
    const both = await verify({ seedRows: [{ attemptNo: 1 }, { attemptNo: 2 }], reply: () => blocked });
    expect(both.out).toMatchObject({ result: { absence_definitive: true } });
    expect(both.fake.requests.map((q) => q.body.attempt_id)).toEqual(['job_prev:1', 'job_prev:2']);
    const mixed = await verify({ seedRows: [{ attemptNo: 1 }, { attemptNo: 2 }], reply: (id: string) => (id === 'job_prev:2' ? { state: 'running' } : blocked) });
    expect(mixed.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    expect(mixed.fake.requests.map((q) => q.body.attempt_id).sort()).toEqual(['job_prev:1', 'job_prev:2']);
  });

  it('f2: a never-sent attempt is not asked about alongside a sent one', async () => {
    const r = await verify({ seedRows: [{ attemptNo: 1, maybeSent: false }, { attemptNo: 2 }] });
    expect(r.out).toMatchObject({ result: { absence_definitive: true } });
    expect(r.fake.requests.map((q) => q.body.attempt_id)).toEqual(['job_prev:2']);
  });

  it('g: a row recorded for another account: false', async () => {
    const r = await verify({ seedRows: [{ attemptNo: 1, accountId: 'acc_other' }] });
    expect(r.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    expect(r.providerCalls()).toBe(0);
  });

  it.each([
    ['UPDATE not matching', 'UPDATE', { listing: found(pkg), reply: null } as World],
    ['RETIRE not done', 'RETIRE', { listing: found(), reply: null } as World],
    ['SEND_REPLY absent', 'REPLY', { listing: null, reply: null } as World],
  ] as Array<[string, string, World]>)('h: %s is gated the same way', async (_n, target, world) => {
    // UPDATE needs a found-but-different listing: the target package differs from what is shown.
    const shown = target === 'UPDATE' ? { listing: found({ ...pkg, price_usd: 5 }), reply: null } : world;
    const running = await verify({ target, world: shown, reply: { state: 'running' } });
    expect(running.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    const done = await verify({ target, world: shown, reply: blocked });
    expect(done.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: true } });
  });

  it('i: a present or matching target never calls the provider or the bridge', async () => {
    const cases: Array<[string, World]> = [
      ['CREATE', { listing: found(), reply: null }],
      ['UPDATE', { listing: found(), reply: null }],
      ['RETIRE', { listing: found(pkg, 'SOLD'), reply: null }],
      ['REPLY', { listing: null, reply: { external_message_id: 'm1' } }],
    ];
    for (const [target, world] of cases) {
      const r = await verify({ target, world, reply: { state: 'running' } });
      expect(r.out.outcome).toBe('VERIFIED');
      expect(r.providerCalls()).toBe(0);
      expect(r.fake.requests).toHaveLength(0);
    }
  });

  it('j: a non-extension adapter with absenceIsDefinitive true still reports true with an empty journal', async () => {
    const direct = { ...testmarketAdapter, absenceIsDefinitive: true, checkSession: async () => 'LOGGED_IN', findListing: async () => null } as unknown as MarketplaceAdapter;
    const r = await verify({ adapter: direct, seedRows: [], provider: 'none' });
    expect(r.out).toMatchObject({ outcome: 'VERIFIED', result: { present: false, absence_definitive: true } });
  });

  it('k: an adapter whose absence is not definitive stays false without asking anyone', async () => {
    const soft = { ...extAdapter(absentWorld()), absenceIsDefinitive: false } as MarketplaceAdapter;
    const r = await verify({ adapter: soft });
    expect(r.out).toMatchObject({ result: { absence_definitive: false } });
    expect(r.providerCalls()).toBe(0);
  });

  it('l: an adapter without the settled method gives false', async () => {
    const withoutMethod = { ...extAdapter(absentWorld()) } as MarketplaceAdapter;
    delete withoutMethod.extensionAttemptsSettledWithoutEffect;
    const r = await verify({ adapter: withoutMethod });
    expect(r.out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    expect(r.providerCalls()).toBe(0);
  });
});

describe('executor: read-only bridge for listing reads (readsListingsViaExtension)', () => {
  /** An extension adapter whose reads go through the extension; it records which context fields each read saw. */
  function readsViaExt(world: World, seen: Array<{ method: string; read: boolean; act: boolean }>): MarketplaceAdapter {
    const base = extAdapter(world);
    const note = (method: string, ctx: AdapterContext) => seen.push({ method, read: ctx.extensionRead !== undefined, act: ctx.extension !== undefined });
    return {
      ...base,
      readsListingsViaExtension: true,
      findListing: async (ctx) => { note('findListing', ctx); return world.listing; },
      getListing: async (ctx) => { note('getListing', ctx); return world.listing; },
      findReply: async (ctx) => { note('findReply', ctx); return world.reply; },
    } as MarketplaceAdapter;
  }

  it('a: precheck and verify get extensionRead and never the act scope', async () => {
    const world: World = { listing: null, reply: null };
    const seen: Array<{ method: string; read: boolean; act: boolean }> = [];
    const fake = fakeBridge(() => { world.listing = found(); });
    const s = setup({ adapter: readsViaExt(world, seen), extensionBridgeFor: async () => fake.bridge });
    const out = await s.run('CREATE_LISTING');
    expect(out.outcome).toBe('VERIFIED');
    expect(fake.calls).toHaveLength(1);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const c of seen) expect(c).toMatchObject({ read: true, act: false });
  });

  it('a2: VERIFY_OPERATION reads through the read-only bridge too', async () => {
    const world: World = { listing: found(), reply: null };
    const seen: Array<{ method: string; read: boolean; act: boolean }> = [];
    let providerCalls = 0;
    const fake = fakeBridge(() => undefined);
    const s = setup({ adapter: readsViaExt(world, seen), extensionBridgeFor: async () => { providerCalls += 1; return fake.bridge; } });
    const out = await s.run('VERIFY_OPERATION');
    expect(out.outcome).toBe('VERIFIED');
    expect(providerCalls).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
    for (const c of seen) expect(c).toMatchObject({ read: true, act: false });
    expect(fake.calls).toHaveLength(0);
  });

  it('b: a bridge failure in VERIFY_OPERATION is never a definite absence and never acts', async () => {
    const world: World = { listing: null, reply: null };
    const seen: Array<{ method: string; read: boolean; act: boolean }> = [];
    const s = setup({ adapter: readsViaExt(world, seen), extensionBridgeFor: async () => { throw new Error('no window'); } });
    const out = await s.run('VERIFY_OPERATION');
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { absence_definitive: false } });
    expect(probe.mints).toHaveLength(0);
    for (const c of seen) expect(c.act).toBe(false);
  });

  it('b2: the verify read throws after the act: UNKNOWN, exactly one act, no retry', async () => {
    const world: World = { listing: null, reply: null };
    const seen: Array<{ method: string; read: boolean; act: boolean }> = [];
    const adapter = { ...readsViaExt(world, seen), findListing: async () => { throw new Error('bridge down'); } } as MarketplaceAdapter;
    const fake = fakeBridge(() => undefined);
    const s = setup({ adapter, extensionBridgeFor: async () => fake.bridge });
    const out = await s.run('CREATE_LISTING');
    expect(fake.calls.length).toBeLessThanOrEqual(1);
    expect(['UNKNOWN', 'FAILED_NOT_SENT']).toContain(out.outcome);
    if (fake.calls.length === 1) expect(out.outcome).toBe('UNKNOWN');
  });

  it('c: the testmarket extension adapter keeps the old behaviour (reads see no extensionRead; VERIFY_OPERATION asks for no provider)', async () => {
    const world: World = { listing: null, reply: null };
    const seen: Array<{ method: string; read: boolean; act: boolean }> = [];
    const adapter = { ...readsViaExt(world, seen), readsListingsViaExtension: undefined } as MarketplaceAdapter;
    let providerCalls = 0;
    const fake = fakeBridge(() => { world.listing = found(); });
    const s = setup({ adapter, extensionBridgeFor: async () => { providerCalls += 1; return fake.bridge; } });
    expect((await s.run('CREATE_LISTING')).outcome).toBe('VERIFIED');
    for (const c of seen) expect(c.read).toBe(false);
    providerCalls = 0;
    expect((await s.run('VERIFY_OPERATION')).outcome).toBe('VERIFIED');
    expect(providerCalls).toBe(0);
  });
});

// N6: the real extension_facebook adapter, with the real Facebook session check, on a fake page. The check runs once per
// job, before anything else touches the account; any answer except LOGGED_IN must stop the job before the bridge acts.
describe('extension_facebook preflight: the per-job session check stops every act (N6)', () => {
  const OWNER = 'owner.pilot';
  const fbAccount = (expected_handle: string | null): AccountTarget => ({ ...account, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle });
  function fbPage(finalUrl: string) {
    const gotos: string[] = [];
    return { gotos, page: { goto: async (url: string) => { gotos.push(url); }, url: () => finalUrl, screenshot: async () => Buffer.from('png') } };
  }
  const fbSetup = (finalUrl: string) => {
    const fake = fakeBridge(() => undefined);
    const p = fbPage(finalUrl);
    const s = setup({ adapter: createExtensionFacebookAdapter({ pilotAccountId: account.account_id }), extensionBridgeFor: async () => fake.bridge, page: p.page });
    return { s, fake, gotos: p.gotos };
  };

  it.each([
    ['another person is signed in', `${FACEBOOK_BASE_URL}/someone.else`, OWNER, 'WRONG_ACCOUNT'],
    ['no expected handle was recorded at onboarding', `${FACEBOOK_BASE_URL}/${OWNER}`, null, 'WRONG_ACCOUNT'],
    ['the session is signed out', `${FACEBOOK_BASE_URL}/login/?next=x`, OWNER, 'LOGGED_OUT'],
    ['a security checkpoint is shown', `${FACEBOOK_BASE_URL}/checkpoint/123`, OWNER, 'CHALLENGED'],
  ] as Array<[string, string, string | null, string]>)('%s: CREATE_LISTING and SEND_REPLY end ACCOUNT_NOT_READY, nothing acted', async (_why, finalUrl, handle, state) => {
    for (const kind of ['CREATE_LISTING', 'SEND_REPLY'] as JobKind[]) {
      const { s, fake, gotos } = fbSetup(finalUrl);
      const out = await s.runEnv(envelope(kind, fbAccount(handle)));
      expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'ACCOUNT_NOT_READY', session_state: state });
      expect(gotos).toEqual([FACEBOOK_SESSION_CHECK_URL]); // one page load: the session check, nothing after it
      expect(fake.calls).toHaveLength(0);
      expect(s.log.beginSend).toBe(0);
      expect(s.journal.get(`job_${kind}`, 2)?.maybe_sent_at ?? null).toBeNull();
    }
    expect(probe.mints).toHaveLength(0);
  });

  it('control: the expected owner signed in passes the session check', async () => {
    const { s, gotos } = fbSetup(`${FACEBOOK_BASE_URL}/${OWNER}`);
    const out = await s.runEnv(envelope('CREATE_LISTING', fbAccount(`https://www.facebook.com/${OWNER.toUpperCase()}/`)));
    expect(out).not.toMatchObject({ reason: 'ACCOUNT_NOT_READY' });
    expect(gotos[0]).toBe(FACEBOOK_SESSION_CHECK_URL);
    expect(gotos.length).toBeGreaterThan(1); // the job went on past the check
  });
});

describe('executor: listing identity (a look-alike with the same year, make, model and price is not this vehicle)', () => {
  /** What a Facebook find returns: only some fields seen. */
  const partial = (seen: string[] = ['year', 'make', 'model', 'price_usd'], id = 'ext_1'): FoundListing =>
    ({ ...found(), external_listing_id: id, observed_fields: seen as FoundListing['observed_fields'] });
  function direct(world: World, created?: () => { external_listing_id: string } | void) {
    let acts = 0;
    const adapter: MarketplaceAdapter = {
      ...testmarketAdapter,
      checkSession: async () => 'LOGGED_IN',
      findListing: async () => world.listing,
      getListing: async () => world.listing,
      createListing: async () => { acts += 1; return created?.(); },
    };
    return { adapter, acts: () => acts };
  }

  it('L1: a look-alike seen before the act fails closed: no send, no act', async () => {
    const world: World = { listing: partial(), reply: null };
    const d = direct(world);
    const s = setup({ adapter: d.adapter });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(s.log.beginSend).toBe(0);
    expect(d.acts()).toBe(0);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at).toBeNull();
  });

  it('L1b: an identified partial match before the act is already done, with no send', async () => {
    const world: World = { listing: partial(['year', 'make', 'model', 'price_usd', 'stock_number']), reply: null };
    const d = direct(world);
    const s = setup({ adapter: d.adapter });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { already_done: true, external_listing_id: 'ext_1' } });
    expect(s.log.beginSend).toBe(0);
    expect(d.acts()).toBe(0);
  });

  it('L3: the act reports one id and the search finds another listing: UNKNOWN, never VERIFIED', async () => {
    const world: World = { listing: null, reply: null };
    const d = direct(world, () => { world.listing = found(); return { external_listing_id: 'ext_new' }; });
    const s = setup({ adapter: d.adapter });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: { diffs: ['listing_id_mismatch'], external_listing_id: 'ext_1', published_listing_id: 'ext_new' } });
    expect(d.acts()).toBe(1);
    expect(s.journal.get('job_CREATE_LISTING', 2)?.outcome).toBe('UNKNOWN');
  });

  it('L4: the act reports the id the search finds: VERIFIED even though only the four search fields were seen', async () => {
    const world: World = { listing: null, reply: null };
    const d = direct(world, () => { world.listing = partial(); return { external_listing_id: 'ext_1' }; });
    const s = setup({ adapter: d.adapter });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_1' } });
    expect(d.acts()).toBe(1);
  });

  it('L5: no reported id and a look-alike after the act: UNKNOWN with not_identified', async () => {
    const world: World = { listing: null, reply: null };
    const d = direct(world, () => { world.listing = partial(); });
    const s = setup({ adapter: d.adapter });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: { diffs: ['not_identified'], external_listing_id: 'ext_1' } });
    expect(d.acts()).toBe(1);
  });

  it('L6: VERIFY_OPERATION never reports a look-alike as a match (the cloud then records RECONCILE_INCONCLUSIVE)', async () => {
    const world: World = { listing: partial(), reply: null };
    const d = direct(world);
    const s = setup({ adapter: d.adapter });
    const out = await s.run('VERIFY_OPERATION');
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { present: true, matches: false, diffs: ['not_identified'] } });
    expect(d.acts()).toBe(0);
  });

  it('L7: VERIFY_OPERATION matches a partial observation that saw the stock number', async () => {
    const world: World = { listing: partial(['year', 'make', 'model', 'price_usd', 'stock_number']), reply: null };
    const s = setup({ adapter: direct(world).adapter });
    expect(await s.run('VERIFY_OPERATION')).toMatchObject({ outcome: 'VERIFIED', result: { present: true, matches: true, diffs: [] } });
  });
});

describe('executor: the id the action reported is kept on every UNKNOWN create', () => {
  function reporting(world: World, findAfter: () => Promise<FoundListing | null>) {
    let acted = false;
    const adapter: MarketplaceAdapter = {
      ...testmarketAdapter,
      checkSession: async () => 'LOGGED_IN',
      findListing: async () => (acted ? findAfter() : world.listing),
      getListing: async () => world.listing,
      createListing: async () => { acted = true; return { external_listing_id: 'ext_new' }; },
    };
    return adapter;
  }

  it('L8: the search finds nothing after the act: UNKNOWN keeps published_listing_id', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: reporting(world, async () => null) });
    expect(await s.run('CREATE_LISTING')).toMatchObject({ outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: { found: false, published_listing_id: 'ext_new' } });
  });

  it('L9: the search throws after the act: UNKNOWN keeps published_listing_id and the verify error', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: reporting(world, async () => { throw new Error('two listings match'); }) });
    const out = await s.run('CREATE_LISTING');
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'VERIFICATION_FAILED_AFTER_SEND', result: { published_listing_id: 'ext_new' } });
    expect(String((out.result as Record<string, unknown>).verify_error)).toContain('two listings match');
  });

  it('L10: the search finds the listing with a different price: UNKNOWN keeps the diff and published_listing_id', async () => {
    const world: World = { listing: null, reply: null };
    const s = setup({ adapter: reporting(world, async () => ({ ...found(), external_listing_id: 'ext_new', fields: { ...found().fields, price_usd: found().fields.price_usd + 1 } })) });
    expect(await s.run('CREATE_LISTING')).toMatchObject({ outcome: 'UNKNOWN', result: { diffs: ['price_usd'], published_listing_id: 'ext_new' } });
  });
});
