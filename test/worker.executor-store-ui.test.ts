import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { DESCRIPTION_CHECK_UNATTENDED, type AccountTarget, type JobEnvelope, type JobKind, type ListingPackage } from '../src/shared/protocol.js';
import { descriptionSha256, PreconditionError, SessionLostError, type AccountScreen, type AdapterContext, type CreatedListing, type FoundListing, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError } from '../src/worker/extension/bridge.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { Journal } from '../src/worker/journal.js';
import { consumeAttemptScope, scopeKind } from '../src/worker/operator/scopes.js';

// D35: the executor's side of a screen-input adapter (the Store-UI operator). The display is resolved from the
// account's own browser BEFORE beginSend; the single-use attempt scope is minted only at MAYBE_SENT and only for the act.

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
const account: AccountTarget = { account_id: 'acc_s1', platform: 'facebook_marketplace', platform_base_url: 'https://www.facebook.com', expected_handle: 'owner' };
const pkg: ListingPackage = {
  listing_id: 'lst_s1', vehicle_id: 'veh_s1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Honda',
  model: 'Accord', trim: 'EX', mileage: 12345, price_usd: 18995, title: 't', description: 'd', photos: [],
};
const SCREEN: AccountScreen = { display: ':7', xauthorityPath: '/tmp/x/auth', width: 1280, height: 800 };
const found = (id = 'ext_1'): FoundListing => ({
  external_listing_id: id, external_url: `https://www.facebook.com/marketplace/item/${id}/`, status: 'ACTIVE', version: null,
  fields: { title: pkg.title, year: pkg.year, make: pkg.make, model: pkg.model, trim: pkg.trim, mileage: pkg.mileage, price_usd: pkg.price_usd, vin: pkg.vin, stock_number: pkg.stock_number, description: pkg.description, photo_sha256s: [] },
});

function leaseFields(kind: JobKind, payloadHash: string) {
  return { job_id: `job_${kind}`, attempt_no: 2, device_id: 'dev_a', account_id: account.account_id, operation_id: 'op_s1', payload_hash: payloadHash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
}
function envelope(kind: JobKind = 'CREATE_LISTING', listing: ListingPackage = pkg): JobEnvelope {
  const payload = { account, listing };
  const base = {
    envelope_version: 1 as const, job_id: `job_${kind}`, operation_id: 'op_s1', kind, tenant_id: 'ten_a', dealership_id: 'dlr_a',
    device_id: 'dev_a', account_id: account.account_id, attempt_no: 2, payload, payload_hash: sha256Hex(canonicalJson(payload)),
  };
  return { ...base, lease: signLease(config, leaseFields(kind, base.payload_hash)) } as JobEnvelope;
}

interface Seen {
  readCtxs: AdapterContext[];
  /** Each preflightCreateUi call: how many reads ran before it, and the screen it saw (must be none). */
  uiChecks: Array<{ reads: number; screen: AdapterContext['screen'] }>;
  act: Array<{ screen: AccountScreen | undefined; hasExtension: boolean; scopeKind: string | undefined; stateAtAct: string | undefined; scopeFresh: boolean }>;
}
interface AdapterOpts {
  /** What findListing returns before the act (default null: nothing listed yet). */
  before?: FoundListing | null;
  /** What findListing returns after the act (default found('ext_1')). */
  after?: FoundListing | null;
  /** What createListing resolves with (default ext_1 with one attention code). */
  created?: CreatedListing | void;
  actError?: Error;
  preflightCreate?: (p: ListingPackage) => void;
  preflightCreateUi?: (ctx: AdapterContext, p: ListingPackage) => Promise<void>;
  /** Sets definiteFailureBeforeEffectIsNotSent. */
  definiteNotSent?: true;
  requiresExtension?: true;
  /** false: a plain adapter without requiresScreenInput. */
  screenInput?: boolean;
}

function screenAdapter(o: AdapterOpts, journal: () => Journal) {
  const seen: Seen = { readCtxs: [], act: [], uiChecks: [] };
  let acted = false;
  const adapter = {
    platform: 'facebook_marketplace',
    absenceIsDefinitive: false,
    ...(o.screenInput === false ? {} : { requiresScreenInput: true }),
    ...(o.requiresExtension ? { requiresExtension: true } : {}),
    ...(o.preflightCreate ? { preflightCreate: o.preflightCreate } : {}),
    ...(o.definiteNotSent ? { definiteFailureBeforeEffectIsNotSent: true } : {}),
    ...(o.preflightCreateUi
      ? { async preflightCreateUi(ctx: AdapterContext, p: ListingPackage) { seen.uiChecks.push({ reads: seen.readCtxs.length, screen: ctx.screen }); await o.preflightCreateUi!(ctx, p); } }
      : {}),
    checkSession: async () => 'LOGGED_IN',
    async findListing(ctx: AdapterContext) {
      seen.readCtxs.push(ctx);
      return acted ? (o.after === undefined ? found() : o.after) : (o.before ?? null);
    },
    getListing: async () => null,
    async createListing(ctx: AdapterContext) {
      const scope = ctx.screen?.scope;
      seen.act.push({
        screen: ctx.screen?.screen,
        hasExtension: ctx.extension !== undefined,
        scopeKind: scope ? scopeKind(scope) : undefined,
        stateAtAct: journal().get('job_CREATE_LISTING', 2)?.state,
        scopeFresh: scope ? consumeAttemptScope(scope) : false,
      });
      acted = true;
      if (o.actError) throw o.actError;
      return o.created === undefined ? { external_listing_id: 'ext_1', attention: ['STORE_FIELDS_SKIPPED:7'] } : o.created;
    },
  } as unknown as MarketplaceAdapter;
  return { adapter, seen };
}

interface SetupOpts extends AdapterOpts {
  /** The sealed package (default pkg). */
  listing?: ListingPackage;
  screenFor?: () => AccountScreen;
  extensionBridgeFor?: ExecutorDeps['extensionBridgeFor'];
}

function setup(o: SetupOpts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'exec-sui-')); dirs.push(dir);
  const journal = new Journal(path.join(dir, 'j.db')); journals.push(journal); probe.journal = journal;
  const { adapter, seen } = screenAdapter(o, () => journal);
  const log = { beginSend: 0, ownership: 0, screenFor: 0, pageOpens: 0 };
  const deps = {
    identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem }, journal,
    client: {
      async events() { return { accepted: 1 }; },
      async beginSend(job: string) { log.beginSend += 1; const kind = job.replace('job_', '') as JobKind; return { lease: signLease(config, leaseFields(kind, envelope(kind, o.listing).payload_hash)) }; },
    },
    browsers: {
      async page() { log.pageOpens += 1; return { screenshot: async () => Buffer.from('png') }; },
      assertOwnership() { log.ownership += 1; },
      screenFor(accountId: string) {
        log.screenFor += 1;
        if (accountId !== account.account_id) throw new Error(`screen asked for the wrong account ${accountId}`);
        return o.screenFor ? o.screenFor() : SCREEN;
      },
    },
    photos: { get: async () => Buffer.alloc(0) }, logger: { log: () => undefined }, evidenceDir: path.join(dir, 'ev'), leaseMarginMs: 0,
    adapterFor: () => adapter,
    ...(o.extensionBridgeFor ? { extensionBridgeFor: o.extensionBridgeFor } : {}),
  } as unknown as ExecutorDeps;
  const run = () => runJob(deps, envelope('CREATE_LISTING', o.listing), performance.now());
  const maybeSentAt = () => journal.get('job_CREATE_LISTING', 2)?.maybe_sent_at ?? null;
  return { run, log, seen, maybeSentAt };
}

// fix-unattended-store-description-sha (D47): an unattended create has no approved hash; the operator reports the sha256
// of the text it typed, the executor verifies the listing against it and records it for the cloud.
describe('executor: unattended create, the typed description hash (D47)', () => {
  const TYPED = 'This 2021 Honda Accord EX, written by the Store.';
  const unattended: ListingPackage = { ...pkg, description_check: DESCRIPTION_CHECK_UNATTENDED };
  const shown = (description: string): FoundListing => ({ ...found(), fields: { ...found().fields, description } });

  it('verifies the listing against the typed hash and records it in the result', async () => {
    const s = setup({ listing: unattended, created: { external_listing_id: 'ext_1', description_sha256: descriptionSha256(TYPED) }, after: shown(TYPED) });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_1', description_sha256: descriptionSha256(TYPED) } });
  });

  it('a listing whose description is not the typed text is not verified (UNKNOWN, never resent), and the hash is still reported', async () => {
    const s = setup({ listing: unattended, created: { external_listing_id: 'ext_1', description_sha256: descriptionSha256(TYPED) }, after: shown('another text') });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: { diffs: ['description'], description_sha256: descriptionSha256(TYPED) } });
  });

  it('an approved hash wins over a typed one for the check', async () => {
    const approved = { ...pkg, expected_description_sha256: descriptionSha256('the approved text') };
    const s = setup({ listing: approved, created: { external_listing_id: 'ext_1', description_sha256: descriptionSha256(TYPED) }, after: shown(TYPED) });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', result: { diffs: ['description'] } });
  });

  it('a precondition code reaches the result as `code` (the live STORE_DESCRIPTION_SHA_MISSING had only `error`)', async () => {
    const s = setup({ preflightCreate: () => { throw new PreconditionError('STORE_DESCRIPTION_SHA_MISSING'); } });
    const out = await s.run();
    expect(out).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'Error: STORE_DESCRIPTION_SHA_MISSING', code: 'STORE_DESCRIPTION_SHA_MISSING' } });
    expect(s.log.beginSend).toBe(0);
  });

  it('a precondition in words (not a code) gets no `code`', async () => {
    const s = setup({ preflightCreate: () => { throw new PreconditionError('listing no longer exists on the platform'); } });
    const out = await s.run();
    expect(out).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'Error: listing no longer exists on the platform' } });
  });
});

describe('executor: screen-input adapter (Store-UI operator, D35)', () => {
  it('a screen that cannot be resolved stops the job before beginSend, before MAYBE_SENT and before any scope', async () => {
    const s = setup({ screenFor: () => { throw new Error('ACCOUNT_SCREEN_NOT_HEADED'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_ERROR_BEFORE_SEND', result: { error: 'SCREEN_UNAVAILABLE', detail: 'Error: ACCOUNT_SCREEN_NOT_HEADED' } });
    expect(s.log.screenFor).toBe(1);
    expect(s.log.beginSend).toBe(0);
    expect(s.log.ownership).toBe(0);
    expect(s.maybeSentAt()).toBeNull();
    expect(probe.mints).toEqual([]);
    expect(s.seen.act).toEqual([]);
  });

  it("gives only the act this account's screen and one fresh attempt scope minted at MAYBE_SENT; reads get neither", async () => {
    const s = setup();
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_1', attention: ['STORE_FIELDS_SKIPPED:7'] } });
    expect(s.log.screenFor).toBe(1);
    expect(s.log.beginSend).toBe(1);
    expect(probe.mints).toEqual([{ job_id: 'job_CREATE_LISTING', attempt_no: 2, stateAtMint: 'MAYBE_SENT' }]);
    expect(s.seen.act).toEqual([{ screen: SCREEN, hasExtension: false, scopeKind: 'attempt', stateAtAct: 'MAYBE_SENT', scopeFresh: true }]);
    expect(s.maybeSentAt()).not.toBeNull();
    // The precheck and the verify both read; neither ever sees the screen or a scope.
    expect(s.seen.readCtxs).toHaveLength(2);
    for (const ctx of s.seen.readCtxs) {
      expect(ctx.screen).toBeUndefined();
      expect(ctx.extension).toBeUndefined();
      expect(ctx.extensionRead).toBeUndefined();
    }
  });

  it('refuses an adapter that claims both the extension and the screen, before beginSend', async () => {
    const s = setup({ requiresExtension: true, extensionBridgeFor: async () => ({}) as never });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'ADAPTER_MISCONFIGURED' } });
    expect(s.log.screenFor).toBe(0);
    expect(s.log.beginSend).toBe(0);
    expect(s.maybeSentAt()).toBeNull();
    expect(probe.mints).toEqual([]);
  });

  it('a package the adapter can never publish fails in the precheck: nothing sent, no screen asked for', async () => {
    const s = setup({ preflightCreate: () => { throw new PreconditionError('STORE_SOURCE_URL_MISSING'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(JSON.stringify(out)).toContain('STORE_SOURCE_URL_MISSING');
    expect(s.log.screenFor).toBe(0);
    expect(s.log.beginSend).toBe(0);
    expect(s.seen.readCtxs).toEqual([]); // preflightCreate runs before the first read
    expect(s.maybeSentAt()).toBeNull();
    expect(probe.mints).toEqual([]);
  });

  it('an already-published, identified listing is VERIFIED already_done without a screen or a send', async () => {
    const s = setup({ before: found('ext_9') });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_9', already_done: true } });
    expect(s.log.screenFor).toBe(0);
    expect(s.log.beginSend).toBe(0);
    expect(probe.mints).toEqual([]);
  });

  it('a found listing that is not the one the Publish reported is UNKNOWN, never VERIFIED', async () => {
    const s = setup({ created: { external_listing_id: 'ext_2' }, after: found('ext_1') });
    const out = await s.run();
    expect(out).toMatchObject({
      outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND',
      result: { found: true, diffs: ['listing_id_mismatch'], external_listing_id: 'ext_1', published_listing_id: 'ext_2' },
    });
  });

  it('a Publish the read-back cannot find is UNKNOWN and keeps the reported id and attention codes', async () => {
    const s = setup({ after: null });
    const out = await s.run();
    expect(out).toMatchObject({
      outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND',
      result: { found: false, published_listing_id: 'ext_1', attention: ['STORE_FIELDS_SKIPPED:7'] },
    });
  });

  it('an act that cannot tell whether Publish happened ends UNKNOWN (no blind retry), with the action error', async () => {
    const s = setup({ actError: new ActionOutcomeUnknownError('STORE_UI_ERROR_AFTER_PUBLISH'), after: null });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND', result: { found: false } });
    expect(JSON.stringify(out)).toContain('STORE_UI_ERROR_AFTER_PUBLISH');
    expect(s.maybeSentAt()).not.toBeNull();
    expect(probe.mints).toHaveLength(1);
  });

  it("preflightCreateUi runs after the one precheck read and before beginSend; its PreconditionError is a final NOT_SENT", async () => {
    const s = setup({ preflightCreateUi: async () => { throw new PreconditionError('STORE_BG_SCENE_MISMATCH'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(JSON.stringify(out)).toContain('STORE_BG_SCENE_MISMATCH');
    expect(s.seen.uiChecks).toEqual([{ reads: 1, screen: undefined }]);
    expect(s.log.screenFor).toBe(0);
    expect(s.log.beginSend).toBe(0);
    expect(s.maybeSentAt()).toBeNull();
    expect(probe.mints).toEqual([]);
    expect(s.seen.act).toEqual([]);
  });

  it('preflightCreateUi reporting a lost session ends ACCOUNT_NOT_READY before beginSend', async () => {
    const s = setup({ preflightCreateUi: async () => { throw new SessionLostError('LOGGED_OUT'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'ACCOUNT_NOT_READY', session_state: 'LOGGED_OUT' });
    expect(s.log.beginSend).toBe(0);
    expect(s.maybeSentAt()).toBeNull();
  });

  it('preflightCreateUi never runs when the listing is already published', async () => {
    const s = setup({ before: found('ext_9'), preflightCreateUi: async () => { throw new PreconditionError('MUST_NOT_RUN'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_9', already_done: true } });
    expect(s.seen.uiChecks).toEqual([]);
  });

  it('an unmapped preflightCreateUi error is a NOT_SENT the cloud may retry (the adapter must map its own codes)', async () => {
    const s = setup({ preflightCreateUi: async () => { throw new Error('boom'); } });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'FAILED_NOT_SENT', reason: 'NETWORK_BEFORE_SEND' });
    expect(s.log.beginSend).toBe(0);
    expect(s.maybeSentAt()).toBeNull();
  });

  it('with definiteFailureBeforeEffectIsNotSent, a definite act failure after MAYBE_SENT is FAILED_NOT_SENT PRECONDITION_FAILED, no verify read', async () => {
    const s = setup({ definiteNotSent: true, actError: new ActionDefiniteFailureError('STORE_SEND_BUTTON_MISSING') });
    const out = await s.run();
    expect(out).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { code: 'STORE_SEND_BUTTON_MISSING', after_maybe_sent: true } });
    expect(s.maybeSentAt()).not.toBeNull();
    expect(probe.mints).toHaveLength(1);
    expect(s.seen.readCtxs).toHaveLength(1); // the precheck only
  });

  it('with the flag, the definite failure keeps its detail', async () => {
    const s = setup({ definiteNotSent: true, actError: new ActionDefiniteFailureError('STORE_UI_ERROR_BEFORE_PUBLISH', 'TimeoutError') });
    const out = await s.run();
    expect(out).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { code: 'STORE_UI_ERROR_BEFORE_PUBLISH', detail: 'TimeoutError', after_maybe_sent: true } });
  });

  it('without the flag, the same definite act failure after MAYBE_SENT stays UNKNOWN', async () => {
    const s = setup({ actError: new ActionDefiniteFailureError('STORE_SEND_BUTTON_MISSING'), after: null });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
    expect(JSON.stringify(out)).toContain('STORE_SEND_BUTTON_MISSING');
  });

  it('with the flag, an act that cannot tell whether Publish happened still ends UNKNOWN', async () => {
    const s = setup({ definiteNotSent: true, actError: new ActionOutcomeUnknownError('STORE_UI_ERROR_AFTER_PUBLISH'), after: null });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
  });

  it('with the flag, a plain Error from the act still ends UNKNOWN', async () => {
    const s = setup({ definiteNotSent: true, actError: new Error('page crashed'), after: null });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
  });

  it('an adapter without requiresScreenInput never asks for a screen and its act gets none', async () => {
    const s = setup({ screenInput: false, created: undefined });
    const out = await s.run();
    expect(out).toMatchObject({ outcome: 'VERIFIED', result: { external_listing_id: 'ext_1' } });
    expect(s.log.screenFor).toBe(0);
    expect(s.seen.act).toEqual([{ screen: undefined, hasExtension: false, scopeKind: undefined, stateAtAct: 'MAYBE_SENT', scopeFresh: false }]);
    expect(probe.mints).toEqual([]);
  });
});
