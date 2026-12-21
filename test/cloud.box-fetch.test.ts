import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createSafeFetcher, FetchError, type FetchSource, type SafeFetcherOptions } from '../src/cloud/inventory/fetch/index.js';
import { fetcherVia } from '../src/cloud/inventory/fetch/fetcher.js';
import { BOX_PRESENCE_MS, BOX_RESULT_GRACE_MS, BoxFetchBroker, BoxFetchError, type BrokerClock } from '../src/cloud/services/box-fetch.js';
import type { FetchRequest, FetchResultBody } from '../src/shared/inventory-protocol.js';

/*
 * Inventory collection through the dealership box, cloud side (docs/ops/INVENTORY_BOX_COLLECTION.md):
 * - BoxFetchBroker, where the safe fetcher's requests meet the agent's polls, with a clock moved by hand;
 * - the safe fetcher on a run with `via`, against a stand-in for the box. No socket is opened and no name is resolved
 *   anywhere in this file: the "box" is a function, and the host names never leave this process.
 */

const DEVICE = 'dev_boxfetch1';
const OTHER_DEVICE = 'dev_boxfetch2';

/** Timers that fire only when the test moves the clock. */
class ManualClock implements BrokerClock {
  t = Date.parse('2026-12-01T09:00:00.000Z');
  private next = 1;
  private readonly timers = new Map<number, { at: number; run: () => void }>();
  now = (): number => this.t;
  setTimeout = (run: () => void, ms: number): unknown => {
    const id = this.next++;
    this.timers.set(id, { at: this.t + ms, run });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  /** Moves time forward, firing every timer that comes due on the way, in order. */
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = due[1].at;
      due[1].run();
    }
    this.t = target;
  }
  pending(): number {
    return this.timers.size;
  }
}

const REQUEST: Omit<FetchRequest, 'id'> = { url: 'https://dealer.test/inventory', kind: 'document', allowed_hosts: ['dealer.test'], timeout_ms: 30_000, max_bytes: 1024 };
const page = (text: string, url = REQUEST.url): FetchResultBody => ({
  ok: true,
  status: 200,
  final_url: url,
  headers: { 'content-type': 'text/html' },
  body_base64: Buffer.from(text).toString('base64'),
  elapsed_ms: 5,
});

/** The settled state of a promise without waiting for it. */
async function stateOf(p: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  const marker = Symbol('pending');
  try {
    return (await Promise.race([p, Promise.resolve(marker)])) === marker ? 'pending' : 'resolved';
  } catch {
    return 'rejected';
  }
}

async function brokerFailure(p: Promise<unknown>): Promise<BoxFetchError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof BoxFetchError) return error;
    throw error;
  }
  throw new Error('expected the request to be refused');
}

describe('BoxFetchBroker', () => {
  it('refuses at once when the device has never polled, and when its last poll is more than 90 s old', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    expect(broker.lastPollAt(DEVICE)).toBeNull();
    expect((await brokerFailure(broker.request(DEVICE, REQUEST))).code).toBe('BOX_UNAVAILABLE');

    expect(await broker.take(DEVICE, 0)).toBeNull();
    expect(broker.lastPollAt(DEVICE)).toBe(clock.t);
    clock.advance(BOX_PRESENCE_MS + 1);
    expect((await brokerFailure(broker.request(DEVICE, REQUEST))).code).toBe('BOX_UNAVAILABLE');
    // Another device polling does not make this one present.
    await broker.take(OTHER_DEVICE, 0);
    expect((await brokerFailure(broker.request(DEVICE, REQUEST))).code).toBe('BOX_UNAVAILABLE');
    expect(clock.pending()).toBe(0);
  });

  it('gives a queued request up as BOX_UNAVAILABLE when no poll picks it up within 90 s', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    await broker.take(DEVICE, 0);
    clock.advance(60_000);
    const asked = broker.request(DEVICE, REQUEST);
    asked.catch(() => {});
    clock.advance(BOX_PRESENCE_MS - 1);
    expect(await stateOf(asked)).toBe('pending');
    clock.advance(1);
    const error = await brokerFailure(asked);
    expect(error.code).toBe('BOX_UNAVAILABLE');
    expect(error.message).toContain('did not pick the request up');
    // The request is gone: a poll arriving later gets nothing.
    expect(await broker.take(DEVICE, 0)).toBeNull();
    expect(clock.pending()).toBe(0);
  });

  it('hands a request to the waiting poll and resolves it with the agent\'s answer', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const poll = broker.take(DEVICE, 25_000);
    expect(await stateOf(poll)).toBe('pending');
    const asked = broker.request(DEVICE, REQUEST);
    const handed = (await poll)!;
    expect(handed).toMatchObject(REQUEST);
    expect(handed.id.length).toBeGreaterThanOrEqual(8);
    expect(await stateOf(asked)).toBe('pending');

    // Only the device that took it can answer it, and only under its id.
    expect(broker.complete(OTHER_DEVICE, handed.id, page('wrong box'))).toBe(false);
    expect(broker.complete(DEVICE, 'fr_unknown-id', page('wrong id'))).toBe(false);
    expect(await stateOf(asked)).toBe('pending');
    expect(broker.complete(DEVICE, handed.id, page('<p>inventory</p>'))).toBe(true);
    expect(await asked).toMatchObject({ ok: true, status: 200 });
    // Answered once: a second answer finds nothing.
    expect(broker.complete(DEVICE, handed.id, page('again'))).toBe(false);
    expect(clock.pending()).toBe(0);
  });

  it('a poll that finds a waiting request gets it at once; a poll with nothing to do ends with null after its wait', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    await broker.take(DEVICE, 0);
    const asked = broker.request(DEVICE, REQUEST);
    const handed = await broker.take(DEVICE, 25_000);
    expect(handed).toMatchObject({ url: REQUEST.url });
    broker.complete(DEVICE, handed!.id, page('x'));
    await asked;

    const idle = broker.take(DEVICE, 25_000);
    clock.advance(24_999);
    expect(await stateOf(idle)).toBe('pending');
    clock.advance(1);
    expect(await idle).toBeNull();
    // The agent was connected until now, so a request in the next 90 s waits for its next poll instead of failing.
    clock.advance(BOX_PRESENCE_MS - 1);
    const next = broker.request(DEVICE, REQUEST);
    expect(await stateOf(next)).toBe('pending');
    const again = await broker.take(DEVICE, 0);
    broker.complete(DEVICE, again!.id, page('y'));
    await next;
  });

  it('gives a picked-up request up as BOX_TIMEOUT after its timeout plus 15 s; a late answer finds nothing', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const poll = broker.take(DEVICE, 25_000);
    const asked = broker.request(DEVICE, REQUEST);
    asked.catch(() => {});
    const handed = (await poll)!;
    // Picked up: the 90 s pick-up limit no longer applies, only the request's own timeout.
    clock.advance(REQUEST.timeout_ms + BOX_RESULT_GRACE_MS - 1);
    expect(await stateOf(asked)).toBe('pending');
    clock.advance(1);
    expect((await brokerFailure(asked)).code).toBe('BOX_TIMEOUT');
    expect(broker.complete(DEVICE, handed.id, page('too late'))).toBe(false);
    expect(clock.pending()).toBe(0);
  });

  it('hands out one request at a time per device, in order, and never the same request to two polls', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const pollA = broker.take(DEVICE, 25_000);
    const pollB = broker.take(DEVICE, 25_000);
    const first = broker.request(DEVICE, { ...REQUEST, url: 'https://dealer.test/1' });
    const second = broker.request(DEVICE, { ...REQUEST, url: 'https://dealer.test/2' });
    const one = (await pollA)!;
    expect(one.url).toBe('https://dealer.test/1');
    // The second poll is waiting too, but the device already has a request in hand: it gets neither request yet.
    expect(await stateOf(pollB)).toBe('pending');
    // A third poll while the first request is unanswered is not handed that request again, nor the next one.
    expect(await broker.take(DEVICE, 0)).toBeNull();

    expect(broker.complete(DEVICE, one.id, page('1'))).toBe(true);
    const two = (await pollB)!;
    expect(two.url).toBe('https://dealer.test/2');
    expect(two.id).not.toBe(one.id);
    expect(broker.complete(DEVICE, two.id, page('2'))).toBe(true);
    expect(Buffer.from(((await first) as { body_base64: string }).body_base64, 'base64').toString()).toBe('1');
    expect(Buffer.from(((await second) as { body_base64: string }).body_base64, 'base64').toString()).toBe('2');
  });

  it('one request and two waiting polls: exactly one poll gets it', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const polls = [broker.take(DEVICE, 25_000), broker.take(DEVICE, 25_000)];
    const asked = broker.request(DEVICE, REQUEST);
    asked.catch(() => {});
    clock.advance(25_000);
    const got = await Promise.all(polls);
    expect(got.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a device that is working on a request still counts as present after 90 s', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const slow = { ...REQUEST, timeout_ms: 120_000 };
    const poll = broker.take(DEVICE, 25_000);
    const first = broker.request(DEVICE, slow);
    const handed = (await poll)!;
    clock.advance(100_000);
    // No poll for 100 s, because the agent is busy with the first request: the second one waits instead of failing.
    const second = broker.request(DEVICE, REQUEST);
    expect(await stateOf(second)).toBe('pending');
    broker.complete(DEVICE, handed.id, page('1'));
    await first;
    const next = (await broker.take(DEVICE, 0))!;
    broker.complete(DEVICE, next.id, page('2'));
    await second;
  });

  it('a poll whose connection closes leaves the queue; a withdrawn request is never handed out; close() ends everything', async () => {
    const clock = new ManualClock();
    const broker = new BoxFetchBroker({ clock });
    const gone = new AbortController();
    const poll = broker.take(DEVICE, 25_000, gone.signal);
    gone.abort();
    expect(await poll).toBeNull();
    const withdrawn = new AbortController();
    const asked = broker.request(DEVICE, REQUEST, withdrawn.signal);
    withdrawn.abort();
    expect((await brokerFailure(asked)).code).toBe('BOX_UNAVAILABLE');
    expect(await broker.take(DEVICE, 0)).toBeNull();

    const waiting = broker.take(DEVICE, 25_000);
    const other = broker.take(OTHER_DEVICE, 0);
    await other;
    const queued = broker.request(OTHER_DEVICE, REQUEST);
    broker.close();
    expect(await waiting).toBeNull();
    expect((await brokerFailure(queued)).code).toBe('BOX_UNAVAILABLE');
    expect((await brokerFailure(broker.request(DEVICE, REQUEST))).code).toBe('BOX_UNAVAILABLE');
    expect(clock.pending()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

const START = Date.parse('2026-12-01T09:00:00.000Z');
const CONTACT = 'https://dreidas.example/inventory-bot';

class FakeClock {
  t = START;
  readonly sleeps: number[] = [];
  now = (): number => this.t;
  sleep = async (ms: number): Promise<void> => {
    this.sleeps.push(ms);
    this.t += ms;
  };
}

type Answer = FetchResultBody | ((request: Omit<FetchRequest, 'id'>) => FetchResultBody | Promise<FetchResultBody>);

interface BoxCall {
  deviceId: string;
  request: Omit<FetchRequest, 'id'>;
  at: number;
}

const ok = (url: string, body: string | Buffer, contentType = 'text/html; charset=utf-8', extra: Partial<Extract<FetchResultBody, { ok: true }>> = {}): FetchResultBody => ({
  ok: true,
  status: 200,
  final_url: url,
  headers: { 'content-type': contentType },
  body_base64: Buffer.from(body).toString('base64'),
  elapsed_ms: 7,
  ...extra,
});
const robotsTxt = (text: string, host = 'dealer.test'): FetchResultBody => ok(`https://${host}/robots.txt`, text, 'text/plain');
const failed = (code: Extract<FetchResultBody, { ok: false }>['code'], detail = 'said the box'): FetchResultBody => ({ ok: false, code, detail });

/** A stand-in for the box: answers by URL, records every request it was handed and when. */
function setup(pages: Record<string, Answer>, o: { options?: Partial<SafeFetcherOptions>; source?: Partial<FetchSource>; contact?: boolean } = {}) {
  const clock = new FakeClock();
  const calls: BoxCall[] = [];
  const resolved: string[] = [];
  const fetcher = createSafeFetcher({
    ...(o.contact === false ? {} : { contactUrl: CONTACT }),
    clock,
    // Nothing may be resolved by the cloud for a box run: a lookup fails the test.
    resolver: async (hostname) => {
      resolved.push(hostname);
      throw new Error(`the cloud resolved ${hostname} for a box run`);
    },
    boxTransport: async (deviceId, request) => {
      calls.push({ deviceId, request, at: clock.now() });
      const answer = pages[request.url];
      if (answer === undefined) return { ok: true, status: 404, final_url: request.url, headers: { 'content-type': 'text/plain' }, body_base64: '', elapsed_ms: 1 };
      return typeof answer === 'function' ? answer(request) : answer;
    },
    ...o.options,
  });
  const run = fetcher.startRun({ siteHost: 'dealer.test', extraHosts: ['cdn.test'], via: { deviceId: DEVICE }, ...o.source });
  const urls = () => calls.map((c) => c.request.url);
  return { clock, calls, resolved, fetcher, run, urls };
}

async function failure(p: Promise<unknown>): Promise<FetchError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof FetchError) return error;
    throw error;
  }
  throw new Error('expected the fetch to fail');
}

const ROBOTS = 'https://dealer.test/robots.txt';
const INVENTORY = 'https://dealer.test/inventory';

describe('safe fetcher on a run collected through the box', () => {
  it('asks the box for robots.txt first and obeys it, without resolving or opening anything in the cloud', async () => {
    const t = setup({
      [ROBOTS]: robotsTxt('User-agent: *\nDisallow: /private/\n'),
      [INVENTORY]: ok(INVENTORY, '<html><body>24 cars</body></html>'),
    });
    const res = await t.run.fetch(INVENTORY, 'html');
    expect(res.body.toString()).toBe('<html><body>24 cars</body></html>');
    expect(res.contentType).toBe('text/html');
    expect(res.evidence).toMatchObject({ requestedUrl: INVENTORY, finalUrl: INVENTORY, status: 200, remoteAddress: `box:${DEVICE}`, byteLength: 33 });

    expect(t.urls()).toEqual([ROBOTS, INVENTORY]);
    for (const call of t.calls) {
      expect(call.deviceId).toBe(DEVICE);
      expect(call.request).toMatchObject({ kind: 'document', allowed_hosts: ['dealer.test', 'cdn.test'], timeout_ms: 30_000 });
    }
    expect(t.calls[1]!.request.max_bytes).toBe(5 * 1024 * 1024);

    // A path robots.txt refuses is never handed to the box.
    const refused = await failure(t.run.fetch('https://dealer.test/private/prices', 'html'));
    expect(refused.code).toBe('ROBOTS_DISALLOWED');
    expect(t.urls()).toEqual([ROBOTS, INVENTORY]);
    // robots.txt is read once for the origin.
    await t.run.fetch(INVENTORY, 'html');
    expect(t.urls().filter((u) => u === ROBOTS)).toHaveLength(1);
    expect(t.resolved).toEqual([]);
  });

  it('robots.txt that the box could not get (5xx) closes the site for the run; a 404 means no rules', async () => {
    const closed = setup({ [ROBOTS]: { ok: true, status: 503, final_url: ROBOTS, headers: {}, body_base64: '', elapsed_ms: 1 }, [INVENTORY]: ok(INVENTORY, 'x') });
    expect((await failure(closed.run.fetch(INVENTORY, 'html'))).code).toBe('ROBOTS_DISALLOWED');
    expect(closed.urls()).not.toContain(INVENTORY);

    const open = setup({ [INVENTORY]: ok(INVENTORY, '<p>x</p>') }); // robots.txt answers 404 in the stand-in
    expect((await open.run.fetch(INVENTORY, 'html')).evidence.status).toBe(200);
  });

  it('keeps the minimum interval between requests to one host, and a Crawl-delay the site asks for', async () => {
    const t = setup({
      [ROBOTS]: robotsTxt('User-agent: *\nAllow: /\n'),
      'https://dealer.test/a': ok('https://dealer.test/a', '<p>a</p>'),
      'https://dealer.test/b': ok('https://dealer.test/b', '<p>b</p>'),
    });
    await t.run.fetch('https://dealer.test/a', 'html');
    await t.run.fetch('https://dealer.test/b', 'html');
    const at = t.calls.map((c) => c.at);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(2000);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(2000);

    const slow = setup({
      [ROBOTS]: robotsTxt('User-agent: *\nCrawl-delay: 7\n'),
      'https://dealer.test/a': ok('https://dealer.test/a', '<p>a</p>'),
      'https://dealer.test/b': ok('https://dealer.test/b', '<p>b</p>'),
    });
    await slow.run.fetch('https://dealer.test/a', 'html');
    await slow.run.fetch('https://dealer.test/b', 'html');
    expect(slow.calls[2]!.at - slow.calls[1]!.at).toBeGreaterThanOrEqual(7000);
  });

  it('a box run reads the photo host at the run\'s extraHostIntervalMs and the site host at its own interval; the photo host\'s Crawl-delay still wins', async () => {
    const photo = (n: number) => `https://cdn.test/p/${n}.jpg`;
    const jpg = (n: number) => ok(photo(n), `photo ${n}`, 'image/jpeg');
    const pages = {
      [ROBOTS]: robotsTxt('User-agent: *\nAllow: /\n'),
      'https://dealer.test/a': ok('https://dealer.test/a', '<p>a</p>'),
      'https://dealer.test/b': ok('https://dealer.test/b', '<p>b</p>'),
      'https://dealer.test/own.jpg': ok('https://dealer.test/own.jpg', 'own', 'image/jpeg'),
      [photo(1)]: jpg(1),
      [photo(2)]: jpg(2),
      [photo(3)]: jpg(3),
    };
    const t = setup({ ...pages, 'https://cdn.test/robots.txt': robotsTxt('User-agent: *\nAllow: /\n', 'cdn.test') }, { source: { extraHostIntervalMs: 500 } });
    await t.run.fetch('https://dealer.test/a', 'html');
    for (const n of [1, 2, 3]) await t.run.fetchImage(photo(n), 'V');
    await t.run.fetchImage('https://dealer.test/own.jpg', 'V');
    await t.run.fetch('https://dealer.test/b', 'html');
    expect(t.calls.map((c) => [c.request.url, c.at - START])).toEqual([
      [ROBOTS, 0],
      ['https://dealer.test/a', 2000],
      ['https://cdn.test/robots.txt', 2000],
      [photo(1), 2500],
      [photo(2), 3000],
      [photo(3), 3500],
      ['https://dealer.test/own.jpg', 4000],
      ['https://dealer.test/b', 6000],
    ]);

    const slow = setup({ ...pages, 'https://cdn.test/robots.txt': robotsTxt('User-agent: *\nCrawl-delay: 4\n', 'cdn.test') }, { source: { extraHostIntervalMs: 500 } });
    for (const n of [1, 2]) await slow.run.fetchImage(photo(n), 'V');
    expect(slow.calls.map((c) => [c.request.url, c.at - START])).toEqual([
      ['https://cdn.test/robots.txt', 0],
      [photo(1), 4000],
      [photo(2), 8000],
    ]);
  });

  it('a 403 from the site is ACCESS_DENIED and a challenge page is BLOCKED_BY_SITE, after which the host is left alone', async () => {
    const denied = setup({
      [ROBOTS]: robotsTxt(''),
      [INVENTORY]: { ok: true, status: 403, final_url: INVENTORY, headers: { 'content-type': 'text/html' }, body_base64: Buffer.from('<h1>Access Denied</h1>').toString('base64'), elapsed_ms: 3 },
    });
    const error = await failure(denied.run.fetch(INVENTORY, 'html'));
    expect(error.code).toBe('ACCESS_DENIED');
    expect(error.status).toBe(403);
    // Not retried: one request for the page.
    expect(denied.urls().filter((u) => u === INVENTORY)).toHaveLength(1);

    const challenge = Buffer.from('<html><head><title>Just a moment...</title></head><body>cf_chl_opt</body></html>').toString('base64');
    const blocked = setup({
      [ROBOTS]: robotsTxt(''),
      [INVENTORY]: { ok: true, status: 403, final_url: INVENTORY, headers: { 'content-type': 'text/html' }, body_base64: challenge, elapsed_ms: 3 },
      'https://dealer.test/other': ok('https://dealer.test/other', '<p>x</p>'),
    });
    expect((await failure(blocked.run.fetch(INVENTORY, 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect((await failure(blocked.run.fetch('https://dealer.test/other', 'html'))).code).toBe('BLOCKED_BY_SITE');
    expect(blocked.urls()).toEqual([ROBOTS, INVENTORY]);

    // The challenge header and a 200 challenge page are caught the same way.
    const header = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: ok(INVENTORY, '<p>x</p>', 'text/html', { headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }) });
    expect((await failure(header.run.fetch(INVENTORY, 'html'))).code).toBe('BLOCKED_BY_SITE');
    const page200 = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: { ...(ok(INVENTORY, '') as object), body_base64: challenge } as FetchResultBody });
    expect((await failure(page200.run.fetch(INVENTORY, 'html'))).code).toBe('BLOCKED_BY_SITE');
  });

  it('a 429 with Retry-After is waited for and retried; without one it fails as HTTP_ERROR', async () => {
    let n = 0;
    const t = setup({
      [ROBOTS]: robotsTxt(''),
      [INVENTORY]: () =>
        n++ === 0 ? { ok: true, status: 429, final_url: INVENTORY, headers: { 'retry-after': '20', 'content-type': 'text/plain' }, body_base64: '', elapsed_ms: 1 } : ok(INVENTORY, '<p>now</p>'),
    });
    expect((await t.run.fetch(INVENTORY, 'html')).body.toString()).toBe('<p>now</p>');
    const pageCalls = t.calls.filter((c) => c.request.url === INVENTORY);
    expect(pageCalls).toHaveLength(2);
    expect(pageCalls[1]!.at - pageCalls[0]!.at).toBeGreaterThanOrEqual(20_000);

    const plain = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: { ok: true, status: 429, final_url: INVENTORY, headers: {}, body_base64: '', elapsed_ms: 1 } });
    const error = await failure(plain.run.fetch(INVENTORY, 'html'));
    expect(error).toMatchObject({ code: 'HTTP_ERROR', status: 429 });
    expect(plain.urls().filter((u) => u === INVENTORY)).toHaveLength(1);
  });

  it('refuses an answer whose final address is off the allowed hosts, and keeps an allowed one as the evidence address', async () => {
    const off = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: ok('https://elsewhere.test/landing', '<p>somewhere else</p>') });
    const error = await failure(off.run.fetch(INVENTORY, 'html'));
    expect(error.code).toBe('HOST_NOT_ALLOWED');
    expect(error.url).toBe('https://elsewhere.test/landing');
    expect(error.detail).toContain("not one of this source's hosts");

    // A private address as the final address is refused as an address, whatever the host list says.
    const internal = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: ok('http://169.254.169.254/latest/meta-data', 'secret') });
    expect((await failure(internal.run.fetch(INVENTORY, 'html'))).code).toBe('SSRF_BLOCKED');

    const moved = 'https://dealer.test/new-inventory/index.htm';
    const on = setup({ [ROBOTS]: robotsTxt('User-agent: *\nDisallow: /hidden/\n'), [INVENTORY]: ok(moved, '<p>moved</p>') });
    const res = await on.run.fetch(INVENTORY, 'html');
    expect(res.evidence).toMatchObject({ requestedUrl: INVENTORY, finalUrl: moved });

    // Redirected by the site onto a path robots.txt refuses: the response is discarded.
    const hidden = setup({ [ROBOTS]: robotsTxt('User-agent: *\nDisallow: /hidden/\n'), [INVENTORY]: ok('https://dealer.test/hidden/stock', '<p>hidden</p>') });
    expect((await failure(hidden.run.fetch(INVENTORY, 'html'))).code).toBe('ROBOTS_DISALLOWED');
  });

  it('a URL off the allowed hosts, or one that is not a public web address, is never handed to the box', async () => {
    const t = setup({ [ROBOTS]: robotsTxt('') });
    expect((await failure(t.run.fetch('https://not-this-dealer.test/inventory', 'html'))).code).toBe('HOST_NOT_ALLOWED');
    expect((await failure(t.run.fetch('http://127.0.0.1/admin', 'html'))).code).toBe('SSRF_BLOCKED');
    expect((await failure(t.run.fetch('file:///etc/passwd', 'html'))).code).toBe('SSRF_BLOCKED');
    expect(t.calls).toEqual([]);
  });

  it('content-type, size, page budget and image cap apply to box answers as to our own', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61);
    const t = setup(
      {
        [ROBOTS]: robotsTxt(''),
        'https://cdn.test/robots.txt': robotsTxt('', 'cdn.test'),
        'https://dealer.test/pdf': ok('https://dealer.test/pdf', '%PDF', 'application/pdf'),
        'https://dealer.test/big': ok('https://dealer.test/big', big),
        'https://dealer.test/api': ok('https://dealer.test/api', '{"a":1}', 'application/json'),
        'https://cdn.test/1.jpg': ok('https://cdn.test/1.jpg', 'jpeg-bytes', 'image/jpeg'),
        'https://cdn.test/2.jpg': ok('https://cdn.test/2.jpg', 'jpeg-bytes', 'image/jpeg'),
        'https://dealer.test/sitemap.xml.gz': ok('https://dealer.test/sitemap.xml.gz', gzipSync('<urlset></urlset>'), 'application/gzip'),
      },
      { source: { pageBudget: 5, imageCapPerVehicle: 1 } },
    );
    expect((await failure(t.run.fetch('https://dealer.test/pdf', 'html'))).code).toBe('BAD_CONTENT_TYPE');
    expect((await failure(t.run.fetch('https://dealer.test/big', 'html'))).code).toBe('TOO_LARGE');
    expect((await t.run.fetch('https://dealer.test/api', 'json')).contentType).toBe('application/json');
    expect((await t.run.fetch('https://dealer.test/sitemap.xml.gz', 'sitemap')).body.toString()).toBe('<urlset></urlset>');

    const image = await t.run.fetchImage('https://cdn.test/1.jpg', 'vin-1');
    expect(image.contentType).toBe('image/jpeg');
    const imageCall = t.calls.find((c) => c.request.url === 'https://cdn.test/1.jpg')!;
    expect(imageCall.request).toMatchObject({ kind: 'image', max_bytes: 10 * 1024 * 1024 });
    expect((await failure(t.run.fetchImage('https://cdn.test/2.jpg', 'vin-1'))).code).toBe('PAGE_BUDGET_EXCEEDED');

    await t.run.fetch('https://dealer.test/api', 'json');
    const before = t.calls.length;
    expect((await failure(t.run.fetch('https://dealer.test/api', 'json'))).code).toBe('PAGE_BUDGET_EXCEEDED');
    expect(t.calls.length).toBe(before);
  });

  it('maps the box\'s own failures: network ones are retried, refusals are not', async () => {
    const network = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: failed('NETWORK', 'net::ERR_CONNECTION_RESET') });
    const error = await failure(network.run.fetch(INVENTORY, 'html'));
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.detail).toContain('NETWORK: net::ERR_CONNECTION_RESET');
    expect(network.urls().filter((u) => u === INVENTORY)).toHaveLength(3); // one attempt and two retries, as for our own

    for (const code of ['TIMEOUT', 'BROWSER'] as const) {
      let n = 0;
      const flaky = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: () => (n++ === 0 ? failed(code) : ok(INVENTORY, '<p>second try</p>')) });
      expect((await flaky.run.fetch(INVENTORY, 'html')).body.toString(), code).toBe('<p>second try</p>');
    }

    const cases = [
      ['HOST_NOT_ALLOWED', 'HOST_NOT_ALLOWED'],
      ['ADDRESS_NOT_ALLOWED', 'SSRF_BLOCKED'],
      ['TOO_LARGE', 'TOO_LARGE'],
    ] as const;
    for (const [said, expected] of cases) {
      const t = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: failed(said) });
      expect((await failure(t.run.fetch(INVENTORY, 'html'))).code, said).toBe(expected);
      expect(t.urls().filter((u) => u === INVENTORY), said).toHaveLength(1);
    }
  });

  it('a box short of memory or not answering is BOX_UNAVAILABLE: not retried, and not asked again this run', async () => {
    const low = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: failed('LOW_MEMORY', 'MemAvailable 310 MiB') });
    const error = await failure(low.run.fetch(INVENTORY, 'html'));
    expect(error.code).toBe('BOX_UNAVAILABLE');
    expect(error.detail).toContain('short of memory');
    expect(low.urls().filter((u) => u === INVENTORY)).toHaveLength(1);
    const again = await failure(low.run.fetch('https://dealer.test/other', 'html'));
    expect(again.code).toBe('BOX_UNAVAILABLE');
    expect(low.urls()).toEqual([ROBOTS, INVENTORY]);

    // The broker's own refusals arrive as rejections carrying their code.
    const offline = setup({}, { options: { boxTransport: async () => Promise.reject(new BoxFetchError('BOX_UNAVAILABLE', 'the agent has not asked for work in the last 90 s')) } });
    const gone = await failure(offline.run.fetch(INVENTORY, 'html'));
    // Reported as the box being away, not as robots.txt refusing the crawler.
    expect(gone.code).toBe('BOX_UNAVAILABLE');
    expect(gone.detail).toContain('has not asked for work');

    let n = 0;
    const silent = setup({}, {
      options: {
        boxTransport: async (_device, request) => {
          n++;
          if (request.url === ROBOTS) return robotsTxt('');
          throw new BoxFetchError('BOX_TIMEOUT', 'the dealership box took the request and returned nothing within 45 s');
        },
      },
    });
    expect((await failure(silent.run.fetch(INVENTORY, 'html'))).code).toBe('BOX_TIMEOUT');
    expect(n).toBe(2); // robots.txt and one attempt at the page: a timeout is not retried inside the run
  });

  it('robots.txt answers are kept apart for the box and for the cloud', async () => {
    const t = setup({ [ROBOTS]: robotsTxt('User-agent: *\nDisallow: /\n'), [INVENTORY]: ok(INVENTORY, '<p>x</p>') });
    expect((await failure(t.run.fetch(INVENTORY, 'html'))).code).toBe('ROBOTS_DISALLOWED');
    // A cloud-collected run of the same fetcher does not reuse the box's robots.txt: it goes to read its own, which
    // here means resolving the host (the stub resolver refuses, proving the attempt and that nothing was reused).
    const cloudRun = t.fetcher.startRun({ siteHost: 'dealer.test' });
    const error = await failure(cloudRun.fetch(INVENTORY, 'html'));
    expect(error.code).toBe('ROBOTS_DISALLOWED');
    expect(error.detail).toContain('could not be read');
    expect(t.resolved).toContain('dealer.test');
  });

  it('without a contact page the cloud reads nothing itself, and box runs still work; without a transport a box run fails', async () => {
    const boxOnly = setup({ [ROBOTS]: robotsTxt(''), [INVENTORY]: ok(INVENTORY, '<p>via box</p>') }, { contact: false });
    expect((await boxOnly.run.fetch(INVENTORY, 'html')).body.toString()).toBe('<p>via box</p>');
    const cloudRun = boxOnly.fetcher.startRun({ siteHost: 'dealer.test' });
    const refused = await failure(cloudRun.fetch(INVENTORY, 'html'));
    expect(refused.code).toBe('CLOUD_FETCH_NOT_CONFIGURED');
    expect(boxOnly.resolved).toEqual([]);

    const unwired = createSafeFetcher({ contactUrl: CONTACT, clock: new FakeClock() });
    const error = await failure(unwired.startRun({ siteHost: 'dealer.test', via: { deviceId: DEVICE } }).fetch(INVENTORY, 'html'));
    expect(error.code).toBe('BOX_UNAVAILABLE');
    expect(() => unwired.startRun({ siteHost: 'dealer.test', via: { deviceId: '' } })).toThrow(/via/);
    // A contact page that is set must still be a real one.
    expect(() => createSafeFetcher({ contactUrl: 'not a web address' })).toThrow(/contactUrl/);
  });

  it('fetcherVia sends every run of a fetcher through one box, and the broker carries the request to a polling agent', async () => {
    const broker = new BoxFetchBroker();
    const fetcher = createSafeFetcher({ clock: new FakeClock(), boxTransport: (deviceId, request) => broker.request(deviceId, request) });
    const seen: FetchRequest[] = [];
    let stop = false;
    // A stand-in agent: polls, answers, polls again.
    const agent = (async () => {
      while (!stop) {
        const request = await broker.take(DEVICE, 50);
        if (!request) continue;
        seen.push(request);
        broker.complete(DEVICE, request.id, request.url === ROBOTS ? robotsTxt('User-agent: *\nDisallow: /private/\n') : ok(request.url, '<p>from the agent</p>'));
      }
    })();
    try {
      // The agent has to be seen once before a request is accepted.
      await broker.take(DEVICE, 0);
      const run = fetcherVia(fetcher, DEVICE).startRun({ siteHost: 'dealer.test' });
      expect((await run.fetch(INVENTORY, 'html')).body.toString()).toBe('<p>from the agent</p>');
      expect((await failure(run.fetch('https://dealer.test/private/x', 'html'))).code).toBe('ROBOTS_DISALLOWED');
      expect(seen.map((r) => r.url)).toEqual([ROBOTS, INVENTORY]);
      // Another dealership's box, which has no agent polling, does not get this run's requests and is reported away.
      const other = fetcherVia(fetcher, OTHER_DEVICE).startRun({ siteHost: 'dealer.test' });
      expect((await failure(other.fetch(INVENTORY, 'html'))).code).toBe('BOX_UNAVAILABLE');
    } finally {
      stop = true;
      await agent;
      broker.close();
    }
  });
});
