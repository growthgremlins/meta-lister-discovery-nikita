import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import { FACEBOOK_BASE_URL, type AccountTarget, type ListingPackage } from '../src/shared/protocol.js';
import { createExtensionFacebookAdapter, FACEBOOK_NOT_PILOT_MESSAGE, FACEBOOK_UPDATE_RETIRE_MESSAGE } from '../src/worker/adapters/extension_facebook.js';
import { adapterResolver, GateNotPassedError } from '../src/worker/adapters/registry.js';
import { AmbiguousListingError, listingIdentified, listingMatches, PreconditionError, SessionLostError, type AdapterContext, type FoundListing } from '../src/worker/adapters/types.js';
import { ActionDefiniteFailureError, ActionOutcomeUnknownError, type ActionKind, type BridgeEnvelope, type ExtensionBridge } from '../src/worker/extension/bridge.js';
import { consumeAttemptScope, createAttemptScope, type AttemptScope } from '../src/worker/operator/scopes.js';

const PILOT = 'acc_pilot1';
const SECRET = 'SECRET-ENV-VALUE-9f3';
const account = (id = PILOT): AccountTarget => ({ account_id: id, platform: 'facebook_marketplace', platform_base_url: FACEBOOK_BASE_URL, expected_handle: 'pat.seller' });
const bytes = (n: number, fill = 7) => Buffer.alloc(n, fill);
const ref = (b: Buffer) => ({ photo_id: 'pho_1', sha256: sha256Hex(b), content_type: 'image/jpeg' }) as ListingPackage['photos'][number];
const photo = bytes(10);
const pkg = (photos = [ref(photo)]): ListingPackage => ({
  listing_id: 'lst_1', vehicle_id: 'veh_1', vehicle_version: 1, vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry',
  trim: 'SE', mileage: 1000, price_usd: 20000, title: 'ignored title', description: 'desc', photos,
});
const FIND = { year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 };

interface Script {
  status?: Array<Record<string, unknown> | Error>;
  find?: unknown;
  observe?: unknown;
  inbox?: unknown;
  throwOn?: Set<string>;
}
function harness(script: Script = {}, bytesFor: (r: { sha256: string }) => Buffer = () => photo) {
  const gotos: string[] = [];
  const envelopes: Array<{ kind: string; body: Record<string, any> }> = [];
  const acts: Array<{ kind: ActionKind; body: Record<string, any> }> = [];
  let statusIdx = 0;
  const bridge = {
    async act(scope: AttemptScope, kind: ActionKind, body: unknown) {
      if (!consumeAttemptScope(scope)) throw new ActionDefiniteFailureError('SCOPE_CONSUMED');
      acts.push({ kind, body: body as Record<string, any> });
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: {} } as BridgeEnvelope<ActionKind>;
    },
    async request(_s: unknown, kind: string, body: unknown) {
      envelopes.push({ kind, body: body as Record<string, any> });
      if (script.throwOn?.has(kind)) throw new Error(`boom ${SECRET}`);
      let out: unknown = {};
      if (kind === 'listing.status') {
        const list = script.status ?? [{ state: 'running' }];
        const item = list[Math.min(statusIdx++, list.length - 1)]!;
        if (item instanceof Error) throw item;
        out = item;
      } else if (kind === 'listing.find') out = script.find;
      else if (kind === 'listing.observe') out = script.observe;
      else if (kind === 'inbox.read') out = script.inbox;
      return { v: 1, kind, correlation_id: 'c', nonce: 'n', body: out } as BridgeEnvelope;
    },
  } as unknown as ExtensionBridge;
  const page = { goto: async (url: string) => void gotos.push(url), url: () => FACEBOOK_BASE_URL } as unknown;
  const base = { page, account: account(), photoBytes: async (r: { sha256: string }) => bytesFor(r) } as unknown as AdapterContext;
  const actCtx = (acc = PILOT): AdapterContext => ({ ...base, account: account(acc), extension: { bridge, scope: createAttemptScope('job_a', 1) } });
  const readCtx = (acc = PILOT): AdapterContext => ({ ...base, account: account(acc), extensionRead: { bridge } });
  return { gotos, envelopes, acts, actCtx, readCtx, base };
}
const fast = { pilotAccountId: PILOT, pollIntervalMs: 1, deadlineMs: 80, finishMarginMs: 10 };
const adapter = () => createExtensionFacebookAdapter(fast);

describe('extension facebook adapter', () => {
  it('has the pilot flags and refuses every method for another account before any navigation', async () => {
    const a = adapter();
    expect(a).toMatchObject({ platform: 'facebook_marketplace', absenceIsDefinitive: false, requiresExtension: true, readsInboxViaExtension: true });
    const h = harness();
    const other = 'acc_other';
    const calls = [
      () => a.findListing(h.readCtx(other), { vin: 'v', stock_number: 's', ...FIND }),
      () => a.getListing(h.readCtx(other), '1'),
      () => a.createListing(h.actCtx(other), pkg()),
      () => a.updateListing(h.actCtx(other), '1', pkg()),
      () => a.retireListing(h.actCtx(other), '1'),
      () => a.readInbox(h.readCtx(other)),
      () => a.sendReply(h.actCtx(other), 'fb:1:2', 'hi'),
      () => a.findReply(h.readCtx(other), 'fb:1:2', null, 'hi'),
    ];
    for (const c of calls) await expect(c()).rejects.toThrow(FACEBOOK_NOT_PILOT_MESSAGE);
    expect(h.gotos).toEqual([]);
    expect(h.envelopes).toEqual([]);
    expect(h.acts).toEqual([]);
  });

  it('create: navigates, sends the package with photo bytes, polls and resolves on published with a digit id', async () => {
    const h = harness({ status: [{ state: 'running' }, { state: 'published', external_listing_id: '123456' }] });
    expect(await adapter().createListing(h.actCtx(), pkg())).toEqual({ external_listing_id: '123456' });
    expect(h.gotos).toEqual([`${FACEBOOK_BASE_URL}/marketplace/create/vehicle`]);
    expect(h.acts).toHaveLength(1);
    const { kind, body } = h.acts[0]!;
    expect(kind).toBe('listing.run');
    expect(body['op']).toBe('create');
    expect(body['attempt_id']).toBe('job_a:1');
    expect(typeof body['finish_by']).toBe('number');
    expect(body['package']).toMatchObject({ vin: '1M8GDM9AXKP042788', stock_number: 'S1', year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', mileage: 1000, price_usd: 20000, title: 'ignored title', description: 'desc' });
    expect(body['package'].photos).toEqual([{ sha256: sha256Hex(photo), content_type: 'image/jpeg', data_b64: photo.toString('base64') }]);
    expect(h.envelopes.every((e) => e.kind === 'listing.status' && e.body['attempt_id'] === 'job_a:1')).toBe(true);
  });

  it('create: blocked with a reason is a definite failure; blocked without one is unknown', async () => {
    await expect(adapter().createListing(harness({ status: [{ state: 'blocked', reason: 'photo_rejected' }] }).actCtx(), pkg())).rejects.toBeInstanceOf(ActionDefiniteFailureError);
    await expect(adapter().createListing(harness({ status: [{ state: 'blocked' }] }).actCtx(), pkg())).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it('create: a buyer-like blocked reason is never echoed', async () => {
    const h = harness({ status: [{ state: 'blocked', reason: 'Call me at 555-1234 ?token=abc' }] });
    const err = await adapter().createListing(h.actCtx(), pkg()).catch((e) => e);
    expect(err).toBeInstanceOf(ActionDefiniteFailureError);
    expect(String(err.message) + String(err.detail)).not.toContain('555');
  });

  it.each([
    ['publish_unconfirmed', [{ state: 'publish_unconfirmed' }]],
    ['published without a numeric id', [{ state: 'published', external_listing_id: 'abc' }]],
    ['a wrong terminal state', [{ state: 'sent' }]],
    ['a poll failure', [new Error(`net ${SECRET}`)]],
    ['the deadline passing', [{ state: 'running' }]],
  ] as Array<[string, Array<Record<string, unknown> | Error>]>)('create: %s is outcome unknown, one act only, no secret', async (_n, status) => {
    const h = harness({ status });
    const err = await adapter().createListing(h.actCtx(), pkg()).catch((e) => e);
    expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect(String(err.message)).not.toContain(SECRET);
    expect(h.acts).toHaveLength(1);
  });

  it('create: a hash mismatch and the photo caps are refused before navigation and before the act', async () => {
    const cases: Array<[string, ListingPackage, (r: { sha256: string }) => Buffer]> = [
      ['hash', pkg(), () => bytes(10, 9)],
      ['zero photos', pkg([]), () => photo],
      ['eleven photos', pkg(Array.from({ length: 11 }, () => ref(photo))), () => photo],
      ['one over 4 MB', pkg([ref(bytes(4 * 1024 * 1024 + 1))]), () => bytes(4 * 1024 * 1024 + 1)],
      ['over 20 MB in total', pkg(Array.from({ length: 6 }, () => ref(bytes(4 * 1024 * 1024)))), () => bytes(4 * 1024 * 1024)],
    ];
    for (const [name, p, f] of cases) {
      const h = harness({}, f);
      await expect(adapter().createListing(h.actCtx(), p), name).rejects.toBeInstanceOf(PreconditionError);
      expect(h.gotos, name).toEqual([]);
      expect(h.acts, name).toEqual([]);
    }
  });

  it('ten photos of 2 MB (20 MB) are allowed', async () => {
    const big = bytes(2 * 1024 * 1024);
    const h = harness({ status: [{ state: 'published', external_listing_id: '9' }] }, () => big);
    await adapter().createListing(h.actCtx(), pkg(Array.from({ length: 10 }, () => ref(big))));
    expect(h.acts[0]!.body['package'].photos).toHaveLength(10);
  });

  it('update and retire are refused before anything is touched', async () => {
    const a = adapter();
    const h = harness();
    for (const c of [() => a.updateListing(h.actCtx(), '1', pkg()), () => a.retireListing(h.actCtx(), '1'), () => a.getListing(h.readCtx(), '1')]) {
      await expect(c()).rejects.toThrow(FACEBOOK_UPDATE_RETIRE_MESSAGE);
    }
    expect(h.gotos).toEqual([]);
    expect(h.envelopes).toEqual([]);
    expect(h.acts).toEqual([]);
  });

  describe('findListing', () => {
    const ref0 = { vin: 'v', stock_number: 's', ...FIND };
    it('only a clean zero-match read is null', async () => {
      expect(await adapter().findListing(harness({ find: { state: 'ok', matches: [] } }).readCtx(), ref0)).toBeNull();
    });

    // The create precheck takes null as "not published yet, go ahead": an unclear read must never look like that.
    it('fails closed: every failed or unclear find read throws, with a fixed code that never echoes the error', async () => {
      const a = adapter();
      const fails = async (ctx: AdapterContext, r: Parameters<ReturnType<typeof adapter>['findListing']>[1] = ref0) => {
        const err = await a.findListing(ctx, r).then(() => undefined, (e: unknown) => e);
        expect(err, 'must reject, not resolve').toBeInstanceOf(Error);
        expect((err as Error).message).not.toContain(SECRET);
        return err as Error;
      };
      const ctxFor = (s: Script) => harness(s).readCtx();
      expect((await fails(ctxFor({ find: { state: 'unavailable' } }))).message).toBe('EXTENSION_FIND_UNAVAILABLE');
      expect((await fails(ctxFor({ find: { state: 'unavailable', reason: 'not_ready' } }))).message).toBe('EXTENSION_FIND_UNAVAILABLE:not_ready');
      expect(await fails(ctxFor({ find: { state: 'logged_out' } }))).toMatchObject({ state: 'LOGGED_OUT' });
      expect(await fails(ctxFor({ find: { state: 'challenged' } }))).toMatchObject({ state: 'CHALLENGED' });
      expect(await fails(ctxFor({ find: { state: 'wrong_account' } }))).toBeInstanceOf(SessionLostError);
      expect((await fails(ctxFor({ find: { error: 'BUSY' } }))).message).toBe('EXTENSION_FIND_BUSY');
      expect((await fails(ctxFor({ find: { error: 'NOT_READY' } }))).message).toBe('EXTENSION_FIND_NOT_READY');
      expect(await fails(ctxFor({ find: { error: 'UNSUPPORTED' } }))).toBeInstanceOf(PreconditionError);
      expect(await fails(ctxFor({ find: { error: 'INVALID' } }))).toBeInstanceOf(PreconditionError);
      expect(await fails(ctxFor({ find: { state: 'ok', matches: 'x' } }))).toBeInstanceOf(PreconditionError);
      expect(await fails(ctxFor({ find: 'nonsense' }))).toBeInstanceOf(PreconditionError);
      expect(await fails(ctxFor({ find: { state: 'ok', matches: [{ external_listing_id: '../1' }] } }))).toBeInstanceOf(PreconditionError);
      expect((await fails(ctxFor({ throwOn: new Set(['listing.find']) }))).message).toBe('EXTENSION_FIND_READ_FAILED');
      const nav = harness({ find: { state: 'ok', matches: [] } });
      const badPage = { goto: async () => { throw new Error(`net ${SECRET}`); }, url: () => FACEBOOK_BASE_URL } as unknown as AdapterContext['page'];
      expect((await fails({ ...nav.readCtx(), page: badPage })).message).toBe('EXTENSION_FIND_NAVIGATION_FAILED');
      expect(nav.envelopes).toEqual([]);
      const none = harness({ find: { state: 'ok', matches: [] } });
      expect(await fails(none.readCtx(), { vin: 'v', stock_number: 's' })).toBeInstanceOf(PreconditionError);
      expect(none.gotos).toEqual([]);
      const noBridge = harness();
      expect(await fails({ ...noBridge.readCtx(), extensionRead: undefined })).toBeInstanceOf(PreconditionError);
      expect(noBridge.gotos).toEqual([]);
    });

    it('two matches is ambiguous', async () => {
      const h = harness({ find: { state: 'ok', matches: [{ external_listing_id: '1' }, { external_listing_id: '2' }] } });
      await expect(adapter().findListing(h.readCtx(), ref0)).rejects.toBeInstanceOf(AmbiguousListingError);
    });

    it('one match: navigates to the selling page then the item, observes, and returns the observed fields only', async () => {
      const h = harness({
        find: { state: 'ok', matches: [{ external_listing_id: '555', shown_title: 'x', shown_price_usd: 20000 }] },
        observe: { state: 'ok', external_listing_id: '555', observed: { year: 2021, make: 'Toyota', model: 'Camry', price_usd: 20000 } },
      });
      const found = (await adapter().findListing(h.readCtx(), ref0)) as FoundListing;
      expect(h.gotos).toEqual([`${FACEBOOK_BASE_URL}/marketplace/you/selling`, `${FACEBOOK_BASE_URL}/marketplace/item/555/`]);
      expect(h.envelopes.map((e) => e.kind)).toEqual(['listing.find', 'listing.observe']);
      expect(h.envelopes[0]!.body).toEqual(FIND);
      expect(h.envelopes[1]!.body).toEqual({ external_listing_id: '555' });
      expect(found).toMatchObject({ external_listing_id: '555', status: 'ACTIVE', version: null });
      expect([...found.observed_fields!].sort()).toEqual(['make', 'model', 'price_usd', 'year']);
      expect(listingMatches(found, pkg())).toEqual({ matches: true, diffs: [] });
      expect(listingMatches(found, { ...pkg(), price_usd: 19000 })).toEqual({ matches: false, diffs: ['price_usd'] });
    });

    it('too little observed is insufficient_observation; after a match, every failed observe throws (a listed item is never absent)', async () => {
      const find = { state: 'ok', matches: [{ external_listing_id: '555' }] };
      const thin = harness({ find, observe: { state: 'ok', external_listing_id: '555', observed: { year: 2021, make: 'Toyota' } } });
      const found = (await adapter().findListing(thin.readCtx(), ref0)) as FoundListing;
      expect(listingMatches(found, pkg())).toEqual({ matches: false, diffs: ['insufficient_observation'] });
      const cases: Array<[unknown, string | RegExp | (new (...args: never[]) => Error)]> = [
        [{ state: 'not_found' }, 'EXTENSION_OBSERVE_NOT_FOUND'],
        [{ state: 'unavailable' }, 'EXTENSION_OBSERVE_UNAVAILABLE'],
        [{ state: 'logged_out' }, SessionLostError],
        [{ state: 'ok', external_listing_id: '999', observed: {} }, PreconditionError],
        [{ state: 'ok', external_listing_id: '555' }, PreconditionError],
        [{ error: 'BUSY' }, 'EXTENSION_OBSERVE_BUSY'],
      ];
      for (const [observe, want] of cases) {
        const p = adapter().findListing(harness({ find, observe }).readCtx(), ref0);
        if (typeof want === 'function') await expect(p).rejects.toBeInstanceOf(want);
        else await expect(p).rejects.toThrow(want);
      }
      await expect(adapter().findListing(harness({ find, throwOn: new Set(['listing.observe']) }).readCtx(), ref0)).rejects.toThrow(/^EXTENSION_OBSERVE_READ_FAILED$/);
    });
  });

  describe('inbox', () => {
    const thread = {
      external_thread_id: 'fb:77:88', external_listing_id: '77', buyer_handle: 'buyer',
      messages: [
        { external_message_id: 'm1', direction: 'IN', body: 'is it available?' },
        { external_message_id: 'm2', direction: 'OUT', body: 'yes' },
        { external_message_id: 'm3', direction: 'IN', body: 'ok' },
        { external_message_id: 'm4', direction: 'OUT', body: 'yes' },
      ],
    };
    const inbox = { state: 'ok', threads: [thread] };

    it('readInbox navigates and maps the threads; session and unavailable replies map to errors', async () => {
      const h = harness({ inbox });
      expect(await adapter().readInbox(h.readCtx())).toEqual(inbox.threads);
      expect(h.gotos).toEqual([`${FACEBOOK_BASE_URL}/marketplace/inbox/`]);
      expect(h.envelopes).toEqual([{ kind: 'inbox.read', body: {} }]);
      await expect(adapter().readInbox(harness({ inbox: { state: 'logged_out' } }).readCtx())).rejects.toMatchObject({ state: 'LOGGED_OUT' });
      await expect(adapter().readInbox(harness({ inbox: { state: 'unavailable', reason: 'not_ready' } }).readCtx())).rejects.toThrow('EXTENSION_INBOX_UNAVAILABLE:not_ready');
      await expect(adapter().readInbox(harness({ inbox: { state: 'ok', threads: [{ bad: SECRET }] } }).readCtx())).rejects.toThrow('EXTENSION_INBOX_INVALID_REPLY');
      await expect(adapter().readInbox(harness({ throwOn: new Set(['inbox.read']) }).readCtx())).rejects.toThrow('EXTENSION_INBOX_READ_FAILED');
    });

    it('sendReply navigates then acts once; thread id shape is checked first', async () => {
      const h = harness({ status: [{ state: 'sent' }] });
      await adapter().sendReply(h.actCtx(), 'fb:77:88', 'yes');
      expect(h.gotos).toEqual([`${FACEBOOK_BASE_URL}/marketplace/inbox/`]);
      expect(h.acts).toEqual([{ kind: 'reply.send', body: expect.objectContaining({ thread_id: 'fb:77:88', text: 'yes', attempt_id: 'job_a:1' }) }]);
      const bad = harness();
      await expect(adapter().sendReply(bad.actCtx(), 'nonsense', 'yes')).rejects.toBeInstanceOf(PreconditionError);
      expect(bad.acts).toEqual([]);
      await expect(adapter().sendReply(harness({ status: [{ state: 'publish_unconfirmed' }] }).actCtx(), 'fb:77:88', 'yes')).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    });

    it('findReply: exact OUT body strictly after the anchor; null anchor searches the whole thread', async () => {
      const find = (after: string | null, text = 'yes') => adapter().findReply(harness({ inbox }).readCtx(), 'fb:77:88', after, text);
      expect(await find(null)).toEqual({ external_message_id: 'm2' });
      expect(await find('m2')).toEqual({ external_message_id: 'm4' });
      expect(await find('m4')).toBeNull();
      expect(await find('m1', 'Yes')).toBeNull(); // exact match only
      expect(await find('m3', 'ok')).toBeNull(); // IN message, not ours
    });

    // The send precheck takes null as "not sent yet, go ahead": only a clean read that shows the thread and the anchor
    // may say that. Anything else throws, so a failed read can never cause a duplicate reply.
    it('findReply fails closed: a failed read, an unseen thread or an unseen anchor throws, never null', async () => {
      const fails = async (p: Promise<unknown>) => {
        const err = await p.then(() => undefined, (e: unknown) => e);
        expect(err, 'must reject, not resolve').toBeInstanceOf(Error);
        expect((err as Error).message).not.toContain(SECRET);
        return err as Error;
      };
      const fr = (i: Script, thread = 'fb:77:88', after: string | null = 'm1') => adapter().findReply(harness(i).readCtx(), thread, after, 'yes');
      expect(await fails(fr({ inbox: { state: 'logged_out' } }))).toMatchObject({ state: 'LOGGED_OUT' });
      expect((await fails(fr({ inbox: { state: 'unavailable' } }))).message).toBe('EXTENSION_INBOX_UNAVAILABLE');
      expect((await fails(fr({ throwOn: new Set(['inbox.read']) }))).message).toBe('EXTENSION_INBOX_READ_FAILED');
      expect(await fails(fr({ inbox: { state: 'ok', threads: [{ bad: SECRET }] } }))).toBeInstanceOf(PreconditionError);
      expect((await fails(fr({ inbox }, 'fb:1:1', null))).message).toBe('FACEBOOK_THREAD_NOT_VISIBLE');
      expect((await fails(fr({ inbox }, 'fb:77:88', 'missing'))).message).toBe('FACEBOOK_REPLY_ANCHOR_NOT_VISIBLE');
      const h = harness({ inbox });
      const badPage = { goto: async () => { throw new Error(`net ${SECRET}`); }, url: () => FACEBOOK_BASE_URL } as unknown as AdapterContext['page'];
      expect((await fails(adapter().findReply({ ...h.readCtx(), page: badPage }, 'fb:77:88', null, 'yes'))).message).toBe('EXTENSION_INBOX_NAVIGATION_FAILED');
      expect(h.envelopes).toEqual([]);
    });
  });

  it('extensionAttemptsSettledWithoutEffect is true only when every attempt is blocked with a reason', async () => {
    const a = adapter();
    const att = [{ job_id: 'job_a', attempt_no: 1 }];
    expect(await a.extensionAttemptsSettledWithoutEffect!(harness({ status: [{ state: 'blocked', reason: 'x' }] }).readCtx(), att)).toBe(true);
    expect(await a.extensionAttemptsSettledWithoutEffect!(harness({ status: [{ state: 'running' }] }).readCtx(), att)).toBe(false);
    expect(await a.extensionAttemptsSettledWithoutEffect!(harness({ throwOn: new Set(['listing.status']) }).readCtx(), att)).toBe(false);
  });

  it('checkSession is not pilot gated and delegates to the facebook session check', async () => {
    const h = harness();
    const ctx = { ...h.base, account: account('acc_other') } as AdapterContext;
    await expect(adapter().checkSession(ctx)).rejects.toBeTruthy(); // fake page url is the bare origin: unrecognised page, but it did navigate
    expect(h.gotos).toEqual([`${FACEBOOK_BASE_URL}/me`]);
  });

  it('the registry hands it out only when asked, and only for facebook', () => {
    expect(() => adapterResolver()('facebook_marketplace')).toThrow(GateNotPassedError);
    expect(() => adapterResolver({ facebookVia: 'off' })('facebook_marketplace')).toThrow(GateNotPassedError);
    expect(() => adapterResolver({ facebookVia: 'extension' })).toThrow('pilotFacebookAccountId');
    const r = adapterResolver({ facebookVia: 'extension', pilotFacebookAccountId: PILOT });
    expect(r('facebook_marketplace')).toMatchObject({ platform: 'facebook_marketplace', requiresExtension: true });
    expect(r('testmarket').platform).toBe('testmarket');
    expect(() => r('other')).toThrow(GateNotPassedError);
  });
});

describe('listingIdentified: a look-alike with the same year, make, model and price is not this vehicle', () => {
  const p = (description: string, over: Partial<ListingPackage> = {}): ListingPackage => ({ ...pkg(), description, ...over });
  const observedListing = (observed: Record<string, unknown>) =>
    adapter().findListing(
      harness({ find: { state: 'ok', matches: [{ external_listing_id: '555' }] }, observe: { state: 'ok', external_listing_id: '555', observed } }).readCtx(),
      { vin: 'v', stock_number: 's', ...FIND },
    ) as Promise<FoundListing>;

  it('a full observation identifies (listingMatches already compares vin and stock number)', () => {
    const full: FoundListing = {
      external_listing_id: '1', external_url: 'x', status: 'ACTIVE', version: null,
      fields: { title: '', year: 2021, make: 'Toyota', model: 'Camry', trim: '', mileage: 0, price_usd: 20000, vin: 'other', stock_number: 'other', description: '', photo_sha256s: [] },
    };
    expect(listingIdentified(full, pkg())).toBe(true);
  });

  it('the four search fields alone do not identify', async () => {
    const found = await observedListing({ ...FIND, mileage: 1000 });
    expect(listingMatches(found, pkg()).matches).toBe(true);
    expect(listingIdentified(found, pkg())).toBe(false);
  });

  it('an observed description identifies only when it names the VIN or stock number as a whole word', async () => {
    const mine = p('2021 Toyota Camry SE\nVIN: 1M8GDM9AXKP042788\nStock #: S1');
    const found = await observedListing({ ...FIND, description: mine.description });
    expect(listingMatches(found, mine).matches).toBe(true);
    expect(listingIdentified(found, mine)).toBe(true);
    const seeing = async (description: string) => listingIdentified(await observedListing({ ...FIND, description }), mine);
    expect(await seeing('Stock #: s1 only')).toBe(true); // case-insensitive whole word
    expect(await seeing('no identifiers here')).toBe(false);
    expect(await seeing('Stock #: S12')).toBe(false); // S1 inside S12 is not a whole word
    expect(await seeing('VIN: X1M8GDM9AXKP042788')).toBe(false);
    expect(listingIdentified(found, p(mine.description, { vin: ' ', stock_number: '' }))).toBe(false); // a blank id never matches
  });

  it('a look-alike whose description names another VIN is a field mismatch, not an identification', async () => {
    const mine = p('VIN: 1M8GDM9AXKP042788 Stock #: S1');
    const found = await observedListing({ ...FIND, description: 'VIN: 2T1BURHE0JC000001 Stock #: S9' });
    expect(listingMatches(found, mine)).toEqual({ matches: false, diffs: ['description'] });
  });

  it('a seen vin or stock number identifies; its value is compared by listingMatches', () => {
    const base = { external_listing_id: '1', external_url: 'x', status: 'ACTIVE', version: null } as const;
    const fields = { title: '', year: 2021, make: 'Toyota', model: 'Camry', trim: '', mileage: 0, price_usd: 20000, vin: '', stock_number: 'S1', description: '', photo_sha256s: [] };
    const seen: FoundListing = { ...base, fields, observed_fields: ['year', 'make', 'model', 'price_usd', 'stock_number'] };
    expect(listingIdentified(seen, pkg())).toBe(true);
    expect(listingMatches(seen, pkg()).matches).toBe(true);
    expect(listingMatches({ ...seen, fields: { ...fields, stock_number: 'S9' } }, pkg()).diffs).toEqual(['stock_number']);
  });

  it('create resolves with the published listing id', async () => {
    const h = harness({ status: [{ state: 'published', external_listing_id: '987654' }] });
    expect(await adapter().createListing(h.actCtx(), pkg())).toEqual({ external_listing_id: '987654' });
  });
});

describe('listingIdentified: a seen vin or stock number identifies only when the package has that value', () => {
  it('a blank package value never identifies, even when that field was seen', () => {
    const base = { external_listing_id: '1', external_url: 'x', status: 'ACTIVE', version: null } as const;
    const fields = { title: '', year: 2021, make: 'Toyota', model: 'Camry', trim: '', mileage: 0, price_usd: 20000, vin: '', stock_number: '', description: '', photo_sha256s: [] };
    const seen: FoundListing = { ...base, fields, observed_fields: ['year', 'make', 'model', 'price_usd', 'vin', 'stock_number'] };
    expect(listingIdentified(seen, { ...pkg(), vin: '', stock_number: ' ' })).toBe(false);
    expect(listingIdentified(seen, { ...pkg(), vin: '', stock_number: 'S1' })).toBe(true); // listingMatches then compares the values
  });
});
