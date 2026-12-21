// Task wkr-fb-accounts-from-cloud (owner decision D47): with META_LISTER_FACEBOOK_ACCOUNTS=from-cloud the box keeps no
// Facebook account list. A facebook_marketplace job runs only when its claimed envelope carries facebook_posting true
// (the cloud's per-account switch, pil-db-facebook-posting-switch); a missing or false flag gets the same final refusal
// an account outside the pilot list gets, before any browser page is opened. SIMULATED only: stub pages, stub
// browsers, a local journal. Nothing here contacts facebook.com, the G10 or cloudhost. Results are testmarket only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig } from '../src/cloud/context.js';
import { signLease } from '../src/cloud/services/leases.js';
import { canonicalJson, generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import type { Logger } from '../src/shared/log.js';
import { FACEBOOK_BASE_URL, type AccountTarget, type JobEnvelope, type JobKind, type ListingPackage, type Platform } from '../src/shared/protocol.js';
import { FACEBOOK_NOT_PILOT_MESSAGE } from '../src/worker/adapters/extension_facebook.js';
import { GateNotPassedError } from '../src/worker/adapters/registry.js';
import { PreconditionError, type AdapterContext, type MarketplaceAdapter } from '../src/worker/adapters/types.js';
import { runJob, type ExecutorDeps } from '../src/worker/executor.js';
import { cloudFlagAdapterResolver, pilotListAdapterResolver } from '../src/worker/facebook_config.js';
import { Journal } from '../src/worker/journal.js';
import { createAttemptScope } from '../src/worker/operator/scopes.js';

const A = newId('acc');
const B = newId('acc');
const EXT_ID = 'hjioofifbjbeieneiaebbfglmjfahlio';
const VIAS = ['extension', 'store-ui'] as const;

const account = (id: string, platform: Platform = 'facebook_marketplace'): AccountTarget => ({ account_id: id, platform, platform_base_url: platform === 'facebook_marketplace' ? FACEBOOK_BASE_URL : 'http://127.0.0.1:1', expected_handle: 'owner' });
/** A page that must never be touched. */
const untouchable = () => new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : (() => { throw new Error(`page.${String(prop)} must not be used`); })()) });
const ctx = (id: string): AdapterContext => ({ page: untouchable(), account: account(id), photoBytes: async () => Buffer.alloc(0) }) as unknown as AdapterContext;
const pkg = (): ListingPackage => ({
  listing_id: 'lst_1', vehicle_id: 'veh_1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry',
  trim: 'SE', mileage: 1000, price_usd: 20000, title: 't', description: 'd', photos: [], source_url: 'https://www.pilot-toyota.example/used/x.htm',
});
const ref = { vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 };
const caught = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};
const notPilot = async (p: Promise<unknown>) => {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(PreconditionError);
  expect((err as Error).message).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
};
const resolverFor = (via: (typeof VIAS)[number]) => cloudFlagAdapterResolver({ via, storeUiExtensionId: EXT_ID });

describe('cloudFlagAdapterResolver: the cloud flag picks the Facebook adapter per job', () => {
  it.each(VIAS)('%s: flag true gives the Facebook adapter for exactly that account, kept per account', (via) => {
    const resolve = resolverFor(via);
    const a = resolve('facebook_marketplace', { account_id: A, facebook_posting: true });
    expect(a.platform).toBe('facebook_marketplace');
    expect(Boolean(a.requiresExtension)).toBe(via === 'extension');
    // The same account's adapter is kept (its own per-account state lasts); another account gets its own.
    expect(resolve('facebook_marketplace', { account_id: A, facebook_posting: true })).toBe(a);
    const b = resolve('facebook_marketplace', { account_id: B, facebook_posting: true });
    expect(b).not.toBe(a);
    expect(b.platform).toBe('facebook_marketplace');
  });

  it.each(VIAS)('%s: a missing or false flag is refused at the resolver, before any page exists', (via) => {
    const resolve = resolverFor(via);
    for (const job of [{ account_id: A }, { account_id: A, facebook_posting: false }, { account_id: A, facebook_posting: undefined }]) {
      const err = caught(() => resolve('facebook_marketplace', job));
      expect(err).toBeInstanceOf(PreconditionError);
      expect((err as Error).message).toBe(FACEBOOK_NOT_PILOT_MESSAGE);
    }
    // A flag that is not exactly true is not true.
    expect(caught(() => resolve('facebook_marketplace', { account_id: A, facebook_posting: 'true' as unknown as boolean }))).toBeInstanceOf(PreconditionError);
  });

  it.each(VIAS)('%s: the adapter built for one account still refuses another account before a page action', async (via) => {
    const a = resolverFor(via)('facebook_marketplace', { account_id: A, facebook_posting: true });
    await notPilot(a.findListing(ctx(B), ref));
    await notPilot(a.getListing(ctx(B), '123'));
    await notPilot(a.readInbox(ctx(B)));
    if (via === 'extension') {
      const bridge = { act: async () => { throw new Error('bridge must not be used'); }, request: async () => { throw new Error('bridge must not be used'); } };
      await notPilot(a.createListing({ ...ctx(B), extension: { bridge, scope: createAttemptScope('job_b', 1) } } as unknown as AdapterContext, pkg()));
    } else {
      await expect(a.createListing({ ...ctx(B), screen: { screen: { display: ':99', xauthorityPath: '/nonexistent/Xauthority', width: 1280, height: 800 }, scope: createAttemptScope('job_b', 1) } } as unknown as AdapterContext, pkg())).rejects.toThrow(`DEFINITE_FAILURE: ${FACEBOOK_NOT_PILOT_MESSAGE}`);
    }
  });

  it.each(VIAS)('%s: without a job (remote sign-in) Facebook answers a session-only view', async (via) => {
    const resolve = resolverFor(via);
    const view = resolve('facebook_marketplace');
    const real = resolve('facebook_marketplace', { account_id: A, facebook_posting: true });
    expect(view.platform).toBe('facebook_marketplace');
    expect(view.requiresExtension).toBe(real.requiresExtension);
    expect(view.absenceIsDefinitive).toBe(real.absenceIsDefinitive);
    // Every action refuses before it touches the page.
    await notPilot(view.createListing(ctx(A), pkg()));
    await notPilot(view.updateListing(ctx(A), '123', pkg()));
    await notPilot(view.retireListing(ctx(A), '123'));
    await notPilot(view.findListing(ctx(A), ref));
    await notPilot(view.getListing(ctx(A), '123'));
    await notPilot(view.readInbox(ctx(A)));
    await notPilot(view.sendReply(ctx(A), 'fb:1:t', 'hi'));
    // The session check is the account's own adapter's check (it reads the page, here a page that may not be used).
    await expect(view.checkSession(ctx(A))).rejects.toThrow('must not be used');
  });

  it('testmarket resolves as before, other platforms stay gated, store-ui needs the extension id', () => {
    for (const via of VIAS) {
      const resolve = resolverFor(via);
      expect(resolve('testmarket').platform).toBe('testmarket');
      expect(resolve('testmarket', { account_id: A }).platform).toBe('testmarket');
      expect(() => resolve('craigslist', { account_id: A, facebook_posting: true })).toThrow(GateNotPassedError);
    }
    expect(() => cloudFlagAdapterResolver({ via: 'store-ui' })).toThrow('storeUiExtensionId');
  });

  it('the old list resolver is unchanged: it ignores the flag (rollback)', () => {
    const resolve = pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: [A], storeUiExtensionId: EXT_ID });
    expect(resolve('facebook_marketplace').platform).toBe('facebook_marketplace');
    expect(resolve('facebook_marketplace')).toBe(resolve('facebook_marketplace'));
  });
});

const silentLogger: Logger = { log: () => undefined, child: () => silentLogger };

describe('runJob with from-cloud: the flag decides before any page is opened', () => {
  const cloudKey = generateEd25519();
  const config = defaultConfig(cloudKey);
  const leases = new Map<string, JobEnvelope['lease']>();
  let n = 0;
  let root = '';
  let journal: Journal;
  const envelope = (kind: JobKind, accountId: string, platform: Platform, flag: boolean | undefined): JobEnvelope => {
    const jobId = `job_fromcloud_${++n}`;
    const payload = kind === 'SYNC_INBOX' ? { account: account(accountId, platform) } : { account: account(accountId, platform), listing: pkg() };
    const hash = sha256Hex(canonicalJson(payload));
    const fields = { job_id: jobId, attempt_no: 1, device_id: 'dev_a', account_id: accountId, operation_id: `op_${jobId}`, payload_hash: hash, issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2026-01-01T01:00:00.000Z' };
    const lease = signLease(config, fields);
    leases.set(`${jobId}#1`, lease);
    return {
      envelope_version: 1 as const, job_id: jobId, operation_id: fields.operation_id, kind, tenant_id: 'ten_a', dealership_id: 'dlr_a', device_id: 'dev_a', account_id: accountId,
      attempt_no: 1, payload, payload_hash: hash, lease, ...(flag === undefined ? {} : { facebook_posting: flag }),
    } as JobEnvelope;
  };
  const opened: string[] = [];
  const resolved: Array<{ platform: string; job: unknown }> = [];
  const deps = (resolve: (platform: string, job?: { account_id: string; facebook_posting?: boolean }) => MarketplaceAdapter): ExecutorDeps =>
    ({
      identity: { device_id: 'dev_a', cloud_signing_public_key_pem: cloudKey.publicKeyPem },
      journal,
      client: { events: async () => ({ accepted: 1 }), beginSend: async (job: string, attempt: number) => ({ lease: leases.get(`${job}#${attempt}`)! }) },
      browsers: {
        async page(accountId: string) {
          opened.push(accountId);
          throw new Error('a page must not be opened');
        },
        screenFor() {
          throw new Error('a screen must not be used');
        },
        assertOwnership(): void {},
      },
      photos: { get: async () => Buffer.alloc(0) },
      logger: silentLogger,
      evidenceDir: path.join(root, 'ev'),
      leaseMarginMs: 5000,
      adapterFor: (platform: string, job?: { account_id: string; facebook_posting?: boolean }) => {
        resolved.push({ platform, job });
        return resolve(platform, job);
      },
      extensionBridgeFor: async () => {
        throw new Error('the bridge must not be used');
      },
    }) as unknown as ExecutorDeps;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-fromcloud-'));
    journal = new Journal(path.join(root, 'journal.db'));
  });
  afterAll(() => {
    journal?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each(VIAS)('%s: a Facebook job without the flag, or with it false, ends FAILED_NOT_SENT PRECONDITION_FAILED with no page opened', async (via) => {
    for (const kind of ['CREATE_LISTING', 'SYNC_INBOX'] as const) {
      for (const flag of [undefined, false]) {
        opened.length = 0;
        resolved.length = 0;
        const e = envelope(kind, A, 'facebook_marketplace', flag);
        const final = await runJob(deps(resolverFor(via)), e, performance.now());
        // The same final refusal an account outside the pilot list gets (PreconditionError, FACEBOOK_NOT_PILOT_MESSAGE).
        expect(final).toEqual({ outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: `Error: ${FACEBOOK_NOT_PILOT_MESSAGE}` } });
        expect(opened).toEqual([]);
        // The executor handed the resolver the signed account id and the claimed flag.
        expect(resolved).toEqual([{ platform: 'facebook_marketplace', job: { account_id: A, facebook_posting: flag } }]);
        // Final in the journal: a replay answers the same refusal without resolving again.
        expect(journal.get(e.job_id, 1)?.state).toBe('FINAL');
        expect(await runJob(deps(resolverFor(via)), e, performance.now())).toEqual(final);
        expect(resolved).toHaveLength(1);
      }
    }
  });

  it('a flagged Facebook job reaches its own account\'s adapter (here it then needs that account\'s page)', async () => {
    opened.length = 0;
    const e = envelope('SYNC_INBOX', B, 'facebook_marketplace', true);
    const final = await runJob(deps(resolverFor('store-ui')), e, performance.now());
    // Past the resolver: the job asked for B's own page (the stub refuses to open it, so it ends not sent).
    expect(opened).toEqual([B]);
    expect(final.outcome).toBe('FAILED_NOT_SENT');
    expect(final.reason).not.toBe('PRECONDITION_FAILED');
  });

  it('a testmarket job is unchanged by from-cloud (no flag needed)', async () => {
    opened.length = 0;
    resolved.length = 0;
    const e = envelope('SYNC_INBOX', A, 'testmarket', undefined);
    await runJob(deps(resolverFor('store-ui')), e, performance.now());
    expect(resolved).toEqual([{ platform: 'testmarket', job: { account_id: A, facebook_posting: undefined } }]);
    expect(opened).toEqual([A]);
  });
});
