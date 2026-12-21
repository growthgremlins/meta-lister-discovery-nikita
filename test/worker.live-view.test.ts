import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { Logger } from '../src/shared/log.js';
import {
  CloudToDeviceLiveViewSchema,
  LIVE_VIEW_CAPABILITY,
  LIVE_VIEW_MAX_SECONDS,
  LIVE_VIEW_SCREEN_CAPABILITY,
  LIVE_VIEW_VERSION,
  TAKE_CONTROL_CAPABILITY,
  type DeviceLiveViewMessage,
  type LiveViewRequest,
} from '../src/shared/protocol.js';
import { BrowserSupervisor, markFrontPage, startRoleTabs } from '../src/worker/browser.js';
import { LiveViewSession, runLiveView, type LiveViewTransport } from '../src/worker/live-view.js';
import { UnsafeDevelopmentProfileGuard } from '../src/worker/profile_guard.js';
import { WorkerRunner } from '../src/worker/runner.js';

/*
 * Live view, worker side (owner decision D44, task liv-1). Watch-only: frames of the account's current tab, never input,
 * never a launch, never a change to the account, never stored. Fake browser doubles here, plus one real Chromium check.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

/** A recognisable JPEG-ish payload, so a test can search logs for it. */
const FRAME_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('LIVE-FRAME-SECRET-PIXELS')]);
const FRAME_B64 = FRAME_BYTES.toString('base64');

/** Stands in for a CDP session on one tab. Emits a new picture after every acknowledgement (a page that keeps changing). */
class FakeCdp extends EventEmitter {
  readonly calls: { method: string; params?: Record<string, unknown> }[] = [];
  casting = false;
  detached = false;
  private seq = 0;
  constructor(private readonly frameGapMs = 1) {
    super();
  }
  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    if (this.detached) throw new Error('detached');
    if (method === 'Page.startScreencast') {
      this.casting = true;
      this.emitSoon();
    } else if (method === 'Page.stopScreencast') {
      this.casting = false;
    } else if (method === 'Page.screencastFrameAck') {
      this.emitSoon();
    }
    return {};
  }
  private emitSoon(): void {
    setTimeout(() => {
      if (this.casting && !this.detached) this.emit('Page.screencastFrame', { data: FRAME_B64, sessionId: ++this.seq, metadata: {} });
    }, this.frameGapMs);
  }
  async detach(): Promise<void> {
    this.detached = true;
    this.casting = false;
  }
  inputCalls(): string[] {
    return this.calls.map((c) => c.method).filter((m) => m.startsWith('Input.'));
  }
}

class FakePage extends EventEmitter {
  closed = false;
  fronted = 0;
  actions: string[] = [];
  constructor(private href: string) {
    super();
  }
  url(): string {
    return this.href;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async bringToFront(): Promise<void> {
    this.fronted++;
  }
  /** What a job does with the page. */
  async step(name: string): Promise<void> {
    this.actions.push(name);
    await sleep(10);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.emit('close', this);
  }
}

class FakeContext extends EventEmitter {
  readonly sessions: FakeCdp[] = [];
  newPages = 0;
  constructor(
    public pageList: FakePage[],
    private readonly frameGapMs = 1,
  ) {
    super();
  }
  pages(): FakePage[] {
    return this.pageList.filter((p) => !p.closed);
  }
  async newCDPSession(_page: FakePage): Promise<FakeCdp> {
    const cdp = new FakeCdp(this.frameGapMs);
    this.sessions.push(cdp);
    return cdp;
  }
  async newPage(): Promise<FakePage> {
    this.newPages++;
    throw new Error('watch must never open a page');
  }
  /** The browser exits. */
  async close(): Promise<void> {
    for (const p of this.pageList) p.closed = true;
    this.emit('close', this);
  }
  asContext(): BrowserContext {
    return this as unknown as BrowserContext;
  }
}

class FakeTransport implements LiveViewTransport {
  readonly frames: Buffer[] = [];
  readonly frameTimes: number[] = [];
  readonly controls: DeviceLiveViewMessage[] = [];
  constructor(private readonly now: () => number = () => Date.now()) {}
  sendFrame(jpeg: Buffer): boolean {
    this.frames.push(jpeg);
    this.frameTimes.push(this.now());
    return true;
  }
  sendControl(message: DeviceLiveViewMessage): void {
    this.controls.push(message);
  }
}

function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const make = (base: Record<string, unknown>): Logger => ({
    log: (level, msg, fields) => void lines.push(JSON.stringify({ level, msg, ...base, ...fields })),
    child: (fields) => make({ ...base, ...fields }),
  });
  return { logger: make({}), lines };
}

function session(context: FakeContext, over: Partial<ConstructorParameters<typeof LiveViewSession>[0]> = {}) {
  const transport = (over.transport as FakeTransport | undefined) ?? new FakeTransport();
  const s = new LiveViewSession({
    accountId: 'acc_watch1',
    context: context.asContext(),
    quality: 'full',
    transport,
    logger: captureLogger().logger,
    isOpen: () => true,
    ...over,
  });
  return { s, transport };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('LiveViewSession: watch-only pictures of the current tab', () => {
  it('full quality: casts the open tab at up to 1280x900 and at most 8 pictures a second, without touching the tab', async () => {
    const job = new FakePage('https://testmarket.local/listings/new');
    const ctx = new FakeContext([job]);
    const { s, transport } = session(ctx);
    await s.start();
    const start = ctx.sessions[0]!.calls.find((c) => c.method === 'Page.startScreencast')!;
    expect(start.params).toMatchObject({ format: 'jpeg', maxWidth: 1280, maxHeight: 900 });
    const t0 = Date.now();
    await sleep(1_000);
    const elapsed = Date.now() - t0;
    await s.stop('TEST_DONE');
    expect(transport.frames.length).toBeGreaterThanOrEqual(3);
    // 8 per second, one picture of slack for the first one.
    expect(transport.frames.length).toBeLessThanOrEqual(Math.ceil((elapsed / 1000) * 8) + 1);
    expect(transport.frames[0]!.equals(FRAME_BYTES)).toBe(true);
    expect(job.fronted).toBe(0); // never brings a tab forward
    expect(ctx.newPages).toBe(0); // never opens a tab
    expect(ctx.sessions[0]!.detached).toBe(true);
    expect(await s.done).toBe('TEST_DONE');
  });

  it('thumbnail quality: small pictures (320 wide), one every 3 seconds', async () => {
    vi.useFakeTimers();
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const transport = new FakeTransport(() => Date.now());
    const { s } = session(ctx, { quality: 'thumbnail', transport, now: () => Date.now() });
    await s.start();
    const start = ctx.sessions[0]!.calls.find((c) => c.method === 'Page.startScreencast')!;
    expect(start.params).toMatchObject({ format: 'jpeg', maxWidth: 320 });
    expect((start.params!['maxHeight'] as number) <= 240).toBe(true);
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(9_500);
    await s.stop('TEST_DONE');
    // Pictures at about 0, 3, 6 and 9 seconds: never closer than 3 seconds apart.
    expect(transport.frames.length).toBe(4);
    const gaps = transport.frameTimes.slice(1).map((t, i) => t - transport.frameTimes[i]!);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(3_000);
    expect(transport.frameTimes[0]! - t0).toBeLessThan(100);
  });

  it('switches quality on the cloud\'s request without a new stream', async () => {
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const { s } = session(ctx, { quality: 'thumbnail' });
    await s.start();
    await s.handle({ type: 'quality', quality: 'full' });
    const starts = ctx.sessions[0]!.calls.filter((c) => c.method === 'Page.startScreencast');
    expect(starts.map((c) => c.params!['maxWidth'])).toEqual([320, 1280]);
    expect(s.quality).toBe('full');
    await s.stop('TEST_DONE');
  });

  it('accepts no input: mouse, wheel, keys, text and sign-in commands never reach the browser', async () => {
    const page = new FakePage('https://www.facebook.com/marketplace/');
    const ctx = new FakeContext([page]);
    const { logger, lines } = captureLogger();
    const { s, transport } = session(ctx, { logger });
    await s.start();
    const attempts: unknown[] = [
      { type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 },
      { type: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', click_count: 1 },
      { type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 300 },
      { type: 'key', key: 'Enter', modifiers: 0 },
      { type: 'text', text: 'typed by a watcher' },
      { type: 'finish' },
      { type: 'open_activation' },
      { type: 'navigate', url: 'https://example.com' },
    ];
    for (const a of attempts) {
      expect(CloudToDeviceLiveViewSchema.safeParse(a).success).toBe(false);
      await s.handle(a);
    }
    await sleep(50);
    expect(ctx.sessions[0]!.inputCalls()).toEqual([]);
    const methods = new Set(ctx.sessions[0]!.calls.map((c) => c.method));
    for (const m of methods) expect(['Page.enable', 'Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck']).toContain(m);
    expect(page.actions).toEqual([]);
    expect(page.fronted).toBe(0);
    expect(s.refusedInput).toBe(attempts.length);
    expect(s.stopped).toBe(false); // still watching
    expect(transport.frames.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('typed by a watcher');
    await s.stop('TEST_DONE');
  });

  it('stops at once when the browser closes, and sends nothing after', async () => {
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const { s, transport } = session(ctx);
    await s.start();
    await until(() => transport.frames.length > 0);
    await ctx.close();
    expect(await s.done).toBe('BROWSER_CLOSED');
    const count = transport.frames.length;
    await sleep(200);
    expect(transport.frames.length).toBe(count);
    expect(ctx.sessions[0]!.detached).toBe(true);
  });

  it('stops when the supervisor no longer has the browser open (fenced or closing), checked every second at most', async () => {
    let open = true;
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const { s } = session(ctx, { isOpen: () => open, checkMs: 50 });
    await s.start();
    open = false;
    const t0 = Date.now();
    expect(await s.done).toBe('BROWSER_CLOSED');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('follows the job when its tab closes, and waits (no tab opened) when there is none', async () => {
    const first = new FakePage('about:blank');
    const second = new FakePage('https://testmarket.local/');
    const ctx = new FakeContext([first, second]);
    const { s, transport } = session(ctx);
    await s.start();
    expect(s.watchedPage).toBe(first);
    await first.close();
    await until(() => (s.watchedPage as unknown) === second);
    expect(ctx.sessions).toHaveLength(2);
    expect(ctx.sessions[0]!.detached).toBe(true);
    await second.close();
    await until(() => transport.controls.some((c) => c.type === 'page' && c.present === false));
    expect(ctx.newPages).toBe(0);
    const third = new FakePage('https://testmarket.local/x');
    ctx.pageList.push(third);
    ctx.emit('page', third);
    await until(() => (s.watchedPage as unknown) === third);
    expect(transport.controls.filter((c) => c.type === 'page').at(-1)).toEqual({ type: 'page', present: true });
    await s.stop('TEST_DONE');
  });

  it('separate tabs (#340): follows the tab a job brings to the front (review, PR #341)', async () => {
    const listing = new FakePage('https://www.facebook.com/');
    const inbox = new FakePage('https://www.facebook.com/marketplace/inbox/');
    const ctx = new FakeContext([listing, inbox]);
    startRoleTabs(ctx.asContext());
    markFrontPage(ctx.asContext(), listing as unknown as Page);
    const { s } = session(ctx, { checkMs: 20 });
    await s.start();
    expect(s.watchedPage).toBe(listing);
    markFrontPage(ctx.asContext(), inbox as unknown as Page); // a SYNC_INBOX job brought the inbox tab forward
    await until(() => (s.watchedPage as unknown) === inbox);
    expect(ctx.sessions).toHaveLength(2);
    expect(ctx.sessions[0]!.detached).toBe(true);
    expect(ctx.newPages).toBe(0);
    await s.stop('TEST_DONE');
  });

  it('separate tabs (#340): take control input goes to the tab in front, never to the one left behind (review, PR #341)', async () => {
    const listing = new FakePage('https://www.facebook.com/');
    const inbox = new FakePage('https://www.facebook.com/marketplace/inbox/');
    const ctx = new FakeContext([listing, inbox]);
    startRoleTabs(ctx.asContext());
    markFrontPage(ctx.asContext(), listing as unknown as Page);
    const { s } = session(ctx, { checkMs: 20, control: { isBusy: () => false } });
    await s.start();
    await s.handle({ type: 'control', active: true });
    expect(s.inControl).toBe(true);
    await s.handle({ type: 'text', text: 'a' });
    markFrontPage(ctx.asContext(), inbox as unknown as Page);
    await s.handle({ type: 'text', text: 'b' }); // before the view has moved: dropped, not sent to the listing tab
    await until(() => (s.watchedPage as unknown) === inbox);
    await s.handle({ type: 'text', text: 'c' });
    const texts = (cdp: FakeCdp) => cdp.calls.filter((c) => c.method === 'Input.insertText').map((c) => c.params?.['text']);
    expect(texts(ctx.sessions[0]!)).toEqual(['a']);
    expect(texts(ctx.sessions[1]!)).toEqual(['c']);
    expect(s.inControl).toBe(true);
    await s.stop('TEST_DONE');
  });

  it('never watches an extension page (the Store side panel)', async () => {
    const panel = new FakePage('chrome-extension://abcdefghijklmnopabcdefghijklmnop/panel.html');
    const tab = new FakePage('https://testmarket.local/');
    const ctx = new FakeContext([panel, tab]);
    const { s } = session(ctx);
    await s.start();
    expect(s.watchedPage).toBe(tab);
    await s.stop('TEST_DONE');
  });

  it('stops when the viewer leaves, on the cloud\'s end, and after 30 minutes', async () => {
    const a = session(new FakeContext([new FakePage('about:blank')]));
    await a.s.start();
    await a.s.handle({ type: 'viewer', connected: false });
    expect(await a.s.done).toBe('VIEWER_LEFT');

    const b = session(new FakeContext([new FakePage('about:blank')]));
    await b.s.start();
    await b.s.handle({ type: 'end', reason: 'ADMIN_CLOSED' });
    expect(await b.s.done).toBe('ENDED');

    vi.useFakeTimers();
    const c = session(new FakeContext([new FakePage('about:blank')]), { now: () => Date.now() });
    await c.s.start();
    await vi.advanceTimersByTimeAsync(LIVE_VIEW_MAX_SECONDS * 1000 - 1_000);
    expect(c.s.stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await c.s.done).toBe('MAX_DURATION');
  });
});

// -------------------------------------------------------------------------------------------------------------------
// runLiveView: the outbound stream, against a local stand-in for the cloud's WebSocket endpoint.
// -------------------------------------------------------------------------------------------------------------------

interface FakeCloud {
  url: string;
  paths: string[];
  headers: Record<string, string | string[] | undefined>[];
  controls: DeviceLiveViewMessage[];
  frames: Buffer[];
  sockets: ServerSocket[];
  close(): Promise<void>;
}

async function fakeCloud(): Promise<FakeCloud> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cloud: FakeCloud = {
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    paths: [],
    headers: [],
    controls: [],
    frames: [],
    sockets: [],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of cloud.sockets) s.terminate();
        wss.close(() => resolve());
      }),
  };
  wss.on('connection', (socket, req) => {
    cloud.paths.push(req.url ?? '');
    cloud.headers.push(req.headers);
    cloud.sockets.push(socket);
    socket.on('message', (data, isBinary) => {
      if (isBinary) cloud.frames.push(Buffer.from(data as Buffer));
      else cloud.controls.push(JSON.parse(String(data)) as DeviceLiveViewMessage);
    });
  });
  return cloud;
}

const request = (over: Partial<LiveViewRequest> = {}): LiveViewRequest => ({
  view_id: 'lv_abc123',
  account_id: 'acc_watch1',
  quality: 'full',
  live_view_version: LIVE_VIEW_VERSION,
  ...over,
});

function fakeDeps(cloud: FakeCloud, browser: { state: 'RUNNING' | 'STOPPED'; context?: FakeContext }, logger: Logger) {
  const launches: string[] = [];
  return {
    launches,
    deps: {
      identity: { cloud_url: cloud.url },
      client: { bearerToken: async () => 'device-token-for-test' },
      logger,
      browsers: {
        state: () => browser.state,
        openContext: () => (browser.state === 'RUNNING' ? (browser.context?.asContext() ?? null) : null),
        // A watch must never call these: they launch a browser.
        context: async (id: string) => {
          launches.push(id);
          throw new Error('launch attempted');
        },
        page: async (id: string) => {
          launches.push(id);
          throw new Error('launch attempted');
        },
      },
    } as never,
  };
}

/** Every file below dir with its size and modification time. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      out.push(`${path.relative(dir, p)}:${st.size}:${st.mtimeMs}`);
    }
  };
  walk(dir);
  return out.sort();
}

describe('runLiveView: the outbound watch stream', () => {
  let cloud: FakeCloud | undefined;
  afterEach(async () => {
    await cloud?.close();
    cloud = undefined;
  });

  it('a STOPPED browser is answered STOPPED and is never launched', async () => {
    cloud = await fakeCloud();
    const { deps, launches } = fakeDeps(cloud, { state: 'STOPPED' }, captureLogger().logger);
    const reason = await runLiveView(deps, request(), new AbortController().signal, { env: {}, assigned: true });
    expect(reason).toBe('BROWSER_STOPPED');
    await until(() => cloud!.controls.length > 0);
    expect(cloud.controls).toEqual([{ type: 'stopped' }]);
    expect(launches).toEqual([]);
    expect(cloud.frames).toEqual([]);
    expect(cloud.paths).toEqual(['/v1/device/live-views/lv_abc123/stream']);
    expect(cloud.headers[0]!['authorization']).toBe('Bearer device-token-for-test');
  });

  it('streams frames that never touch the data folder, the logs or evidence; stops when the viewer leaves', async () => {
    cloud = await fakeCloud();
    const data = mkdtempSync(path.join(tmpdir(), 'meta-lister-liveview-'));
    try {
      mkdirSync(path.join(data, 'evidence'), { recursive: true });
      mkdirSync(path.join(data, 'profiles', 'acc_watch1'), { recursive: true });
      writeFileSync(path.join(data, 'journal.db'), 'journal');
      const before = snapshot(data);
      const ctx = new FakeContext([new FakePage('https://testmarket.local/')]);
      const { logger, lines } = captureLogger();
      const { deps, launches } = fakeDeps(cloud, { state: 'RUNNING', context: ctx }, logger);
      const run = runLiveView(deps, request(), new AbortController().signal, { env: {}, assigned: true });
      await until(() => cloud!.frames.length >= 3);
      expect(cloud.controls[0]).toEqual({ type: 'ready', quality: 'full' });
      cloud.sockets[0]!.send(JSON.stringify({ type: 'mouse', action: 'down', x: 0.1, y: 0.1, button: 'left', click_count: 1 }));
      cloud.sockets[0]!.send(JSON.stringify({ type: 'viewer', connected: false }));
      expect(await run).toBe('VIEWER_LEFT');
      expect(ctx.sessions[0]!.inputCalls()).toEqual([]);
      expect(cloud.frames[0]!.equals(FRAME_BYTES)).toBe(true);
      expect(launches).toEqual([]);
      expect(snapshot(data)).toEqual(before);
      const logText = lines.join('\n');
      expect(logText).not.toContain(FRAME_B64);
      expect(logText).not.toContain('LIVE-FRAME-SECRET-PIXELS');
      expect(logText).not.toContain('device-token-for-test');
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('a whole-screen request shows the screen of the account, read from its display, and no page is attached', async () => {
    cloud = await fakeCloud();
    const ctx = new FakeContext([new FakePage('https://testmarket.local/')]);
    const { logger, lines } = captureLogger();
    const { deps } = fakeDeps(cloud, { state: 'RUNNING', context: ctx }, logger);
    const asked: string[] = [];
    const loose = deps as unknown as { browsers: object };
    const browsers = { ...loose.browsers, screenFor: (id: string) => (asked.push(id), { display: ':7', xauthorityPath: '/x', width: 300, height: 200 }) };
    const link = {
      screenWidth: 300,
      screenHeight: 200,
      capture: async (_x = 0, _y = 0, width = 300, height = 200) => ({ width, height, rgb: Buffer.alloc(width * height * 3, 7) }),
      topLevelWindows: async () => [],
      move: async () => undefined,
      buttonState: () => undefined,
      keyState: () => undefined,
      key: async () => undefined,
      typeChar: async () => true,
      sync: async () => undefined,
      close: () => undefined,
    };
    const run = runLiveView({ ...loose, browsers } as never, { ...request(), surface: 'screen' }, new AbortController().signal, {
      env: {},
      assigned: true,
      screen: { connect: async () => link, encode: () => FRAME_BYTES },
    });
    await until(() => cloud!.frames.length >= 1);
    expect(cloud.controls[0]).toEqual({ type: 'ready', quality: 'full' });
    cloud.sockets[0]!.send(JSON.stringify({ type: 'viewer', connected: false }));
    expect(await run).toBe('VIEWER_LEFT');
    expect(asked).toEqual(['acc_watch1']);
    expect(ctx.sessions).toEqual([]); // no debugging session on any tab
    expect(lines.join('\n')).toContain('"surface":"screen"');
  });

  it('a whole-screen request for a browser with no display of its own (headless) shows the page, as before', async () => {
    cloud = await fakeCloud();
    const ctx = new FakeContext([new FakePage('https://testmarket.local/')]);
    const { logger, lines } = captureLogger();
    const { deps } = fakeDeps(cloud, { state: 'RUNNING', context: ctx }, logger);
    const loose = deps as unknown as { browsers: object };
    const browsers = {
      ...loose.browsers,
      screenFor: (): never => {
        throw new Error('no headed display');
      },
    };
    const run = runLiveView({ ...loose, browsers } as never, { ...request(), surface: 'screen' }, new AbortController().signal, { env: {}, assigned: true });
    await until(() => cloud!.frames.length >= 1);
    cloud.sockets[0]!.send(JSON.stringify({ type: 'viewer', connected: false }));
    expect(await run).toBe('VIEWER_LEFT');
    expect(ctx.sessions).toHaveLength(1);
    expect(lines.join('\n')).toContain('"surface":"page"');
  });

  it('stops when the cloud closes the stream', async () => {
    cloud = await fakeCloud();
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const { deps } = fakeDeps(cloud, { state: 'RUNNING', context: ctx }, captureLogger().logger);
    const run = runLiveView(deps, request(), new AbortController().signal, { env: {}, assigned: true });
    await until(() => cloud!.frames.length >= 1);
    cloud.sockets[0]!.close(1000);
    expect(await run).toBe('STREAM_CLOSED');
    expect(ctx.sessions[0]!.detached).toBe(true);
  });

  it('refuses with a reason: protocol logging on, an unassigned account, an unknown version or quality, the worker stopping', async () => {
    cloud = await fakeCloud();
    const ctx = new FakeContext([new FakePage('about:blank')]);
    const { deps, launches } = fakeDeps(cloud, { state: 'RUNNING', context: ctx }, captureLogger().logger);
    const none = new AbortController().signal;
    expect(await runLiveView(deps, request({ view_id: 'lv_r1' }), none, { env: { DEBUG: 'pw:protocol' }, assigned: true })).toBe('DEBUG_LOGGING_ON');
    expect(await runLiveView(deps, request({ view_id: 'lv_r2' }), none, { env: {}, assigned: false })).toBe('NOT_ASSIGNED');
    expect(await runLiveView(deps, request({ view_id: 'lv_r3', live_view_version: 99 }), none, { env: {}, assigned: true })).toBe('UNSUPPORTED');
    expect(await runLiveView(deps, { ...request({ view_id: 'lv_r4' }), quality: 'ultra' as never }, none, { env: {}, assigned: true })).toBe('UNSUPPORTED');
    const stopped = new AbortController();
    stopped.abort();
    expect(await runLiveView(deps, request({ view_id: 'lv_r5' }), stopped.signal, { env: {}, assigned: true })).toBe('WORKER_STOPPING');
    await until(() => cloud!.controls.length >= 5);
    expect(cloud.controls).toEqual([
      { type: 'failed', reason: 'DEBUG_LOGGING_ON' },
      { type: 'failed', reason: 'NOT_ASSIGNED' },
      { type: 'failed', reason: 'UNSUPPORTED' },
      { type: 'failed', reason: 'UNSUPPORTED' },
      { type: 'failed', reason: 'WORKER_STOPPING' },
    ]);
    expect(ctx.sessions).toEqual([]);
    expect(cloud.frames).toEqual([]);
    expect(launches).toEqual([]);
  });

  it('an unsafe view id is never put in an address', async () => {
    cloud = await fakeCloud();
    const { deps } = fakeDeps(cloud, { state: 'RUNNING', context: new FakeContext([]) }, captureLogger().logger);
    expect(await runLiveView(deps, request({ view_id: '../jobs/x' }), new AbortController().signal, { env: {}, assigned: true })).toBe('INVALID_REQUEST');
    await sleep(50);
    expect(cloud.paths).toEqual([]);
  });
});

// -------------------------------------------------------------------------------------------------------------------
// The runner: a watch runs beside a job and never changes it.
// -------------------------------------------------------------------------------------------------------------------

interface RunnerHarness {
  runner: WorkerRunner;
  heartbeats: Record<string, unknown>[];
  reports: { jobId: string; report: unknown }[];
  views: { request: LiveViewRequest; assigned: boolean }[];
  claims: string[][];
  jobDurations: number[];
}

function runnerHarness(opts: {
  liveViews: () => unknown[];
  page: FakePage;
  ctx: FakeContext;
  liveView?: boolean;
  jobs?: number;
  realLiveView?: boolean;
}): RunnerHarness {
  const heartbeats: Record<string, unknown>[] = [];
  const reports: { jobId: string; report: unknown }[] = [];
  const views: { request: LiveViewRequest; assigned: boolean }[] = [];
  const claims: string[][] = [];
  const jobDurations: number[] = [];
  let jobsLeft = opts.jobs ?? 1;
  const transport = new FakeTransport();
  const deps = {
    client: {
      heartbeat: async (body: Record<string, unknown>) => {
        heartbeats.push(body);
        return { accounts: [{ account_id: 'acc_watch1', platform: 'testmarket', status: 'READY' }], enrollments: [], live_views: opts.liveViews() };
      },
      claim: async (ids: string[]) => {
        claims.push(ids);
        if (jobsLeft <= 0) return { job: null };
        jobsLeft--;
        return { job: { job_id: `job_${jobsLeft}`, attempt_no: 1, account_id: 'acc_watch1' } };
      },
      complete: async (jobId: string, report: unknown) => {
        reports.push({ jobId, report });
        return { state: 'DONE' };
      },
    },
    journal: { recover: () => [], unreported: () => [], markReported: () => undefined, close: () => undefined },
    browsers: {
      state: () => 'RUNNING',
      openContext: () => opts.ctx.asContext(),
      close: async () => undefined,
      closeAll: async () => undefined,
    },
    logger: captureLogger().logger,
    // A fake job: ten steps on the account's tab, like an adapter filling a form.
    runJob: async () => {
      const t0 = performance.now();
      for (let i = 0; i < 10; i++) await opts.page.step(`step-${i}`);
      jobDurations.push(performance.now() - t0);
      return { outcome: 'VERIFIED', result: { external_listing_id: 'ext_1' }, session_state: 'LOGGED_IN' };
    },
    runLiveView: async (_d: unknown, req: LiveViewRequest, signal: AbortSignal, o: { assigned: boolean }) => {
      views.push({ request: req, assigned: o.assigned });
      if (!opts.realLiveView) return 'TEST';
      const s = new LiveViewSession({ accountId: req.account_id, context: opts.ctx.asContext(), quality: req.quality, transport, logger: captureLogger().logger, isOpen: () => true });
      signal.addEventListener('abort', () => void s.stop('WORKER_STOPPING'), { once: true });
      await s.start();
      setTimeout(() => void s.stop('VIEWER_LEFT'), 600);
      return s.done;
    },
  };
  const runner = new WorkerRunner(deps as never, { pollMs: 5, heartbeatMs: 20, maxConcurrent: 1, agentVersion: 't', ...(opts.liveView === false ? { liveView: false } : {}) });
  return { runner, heartbeats, reports, views, claims, jobDurations };
}

describe('the runner and live views', () => {
  // A heartbeat sent after the job's report: it carries the session state the job left (the runner sets it before the
  // report). Without this wait, whether one more heartbeat goes out before stop() is a race, and the two runs compared
  // below could report the account at different moments.
  const nextHeartbeat = async (h: RunnerHarness) => {
    const sent = h.heartbeats.length;
    await until(() => h.heartbeats.length > sent);
  };

  it('advertises the capability, and a full-quality watch during a job leaves its result and timing unchanged', async () => {
    // Without a watch.
    const pageA = new FakePage('https://testmarket.local/');
    const plain = runnerHarness({ liveViews: () => [], page: pageA, ctx: new FakeContext([pageA]) });
    await plain.runner.start();
    await until(() => plain.reports.length === 1);
    await nextHeartbeat(plain);
    await plain.runner.stop(1_000);

    // With a full-quality watch of the same account, started before the job is claimed and running all through it.
    const pageB = new FakePage('https://testmarket.local/');
    const ctxB = new FakeContext([pageB], 0);
    let listed = true;
    const watched = runnerHarness({ liveViews: () => (listed ? [request()] : []), page: pageB, ctx: ctxB, realLiveView: true });
    await watched.runner.start();
    await until(() => watched.reports.length === 1);
    await nextHeartbeat(watched);
    listed = false;
    await watched.runner.stop(2_000);

    expect(watched.heartbeats[0]!['capabilities']).toEqual([LIVE_VIEW_CAPABILITY, TAKE_CONTROL_CAPABILITY, LIVE_VIEW_SCREEN_CAPABILITY]);
    expect(watched.views.map((v) => v.request.view_id)).toEqual(['lv_abc123']); // started once, not once per heartbeat
    expect(watched.views[0]!.assigned).toBe(true);
    expect(ctxB.sessions.length).toBeGreaterThan(0); // the watch really cast the job's tab
    // The job was claimed for the watched account (a watch takes no executor lock) and did exactly the same.
    expect(watched.claims[0]).toEqual(['acc_watch1']);
    expect(watched.reports.map((r) => r.report)).toEqual(plain.reports.map((r) => r.report));
    expect(pageB.actions).toEqual(pageA.actions);
    // Timing: within a small bound of the unwatched run.
    expect(Math.abs(watched.jobDurations[0]! - plain.jobDurations[0]!)).toBeLessThan(150);
    // Heartbeat accounts are reported exactly as without a watch.
    expect(watched.heartbeats.at(-1)!['accounts']).toEqual(plain.heartbeats.at(-1)!['accounts']);
  });

  it('with live view switched off: no capability advertised and no watch started', async () => {
    const page = new FakePage('about:blank');
    const h = runnerHarness({ liveViews: () => [request()], page, ctx: new FakeContext([page]), liveView: false, jobs: 0 });
    await h.runner.start();
    await until(() => h.heartbeats.length >= 2);
    await h.runner.stop(500);
    expect(h.heartbeats[0]!['capabilities']).toBeUndefined();
    expect(h.views).toEqual([]);
  });

  it('a watch of an account not assigned to this device is answered NOT_ASSIGNED; a malformed entry is ignored', async () => {
    const page = new FakePage('about:blank');
    const h = runnerHarness({
      liveViews: () => [request({ view_id: 'lv_other', account_id: 'acc_other' }), { nonsense: true }],
      page,
      ctx: new FakeContext([page]),
      jobs: 0,
    });
    await h.runner.start();
    await until(() => h.views.length >= 1);
    await h.runner.stop(500);
    expect(h.views).toEqual([{ request: request({ view_id: 'lv_other', account_id: 'acc_other' }), assigned: false }]);
  });
});

// -------------------------------------------------------------------------------------------------------------------
// One real Chromium: the screencast works on the account's open tab through a second CDP session, nothing is launched
// or opened for it, and closing the browser ends the watch.
// -------------------------------------------------------------------------------------------------------------------

describe('live view on a real browser', () => {
  it('casts the open tab of a running browser and ends when it closes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-liveview-real-'));
    const profiles = path.join(dir, 'profiles');
    mkdirSync(path.join(profiles, 'acc_real1'), { recursive: true });
    const browsers = new BrowserSupervisor(profiles, { headless: true, guard: new UnsafeDevelopmentProfileGuard() });
    try {
      expect(browsers.openContext('acc_real1')).toBeNull(); // STOPPED: nothing launched by asking
      expect(browsers.state('acc_real1')).toBe('STOPPED');
      const page = await browsers.page('acc_real1');
      await page.setContent('<body style="background:#08c"><h1 id="t">job page</h1></body>');
      const context = browsers.openContext('acc_real1')!;
      const pagesBefore = context.pages().length;
      const transport = new FakeTransport();
      const s = new LiveViewSession({
        accountId: 'acc_real1',
        context,
        quality: 'full',
        transport,
        logger: captureLogger().logger,
        isOpen: () => browsers.state('acc_real1') === 'RUNNING',
      });
      await s.start();
      expect(s.watchedPage).toBe(page);
      await page.evaluate(() => {
        document.getElementById('t')!.textContent = 'changed';
      });
      await until(() => transport.frames.length >= 1, 20_000);
      expect(transport.frames[0]!.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
      // The job's own work on the page is unaffected.
      await page.click('#t');
      expect(await page.textContent('#t')).toBe('changed');
      expect(context.pages().length).toBe(pagesBefore);
      await browsers.close('acc_real1');
      expect(await s.done).toBe('BROWSER_CLOSED');
    } finally {
      await browsers.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
