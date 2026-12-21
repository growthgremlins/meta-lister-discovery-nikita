import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { BrowserContext } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { Logger } from '../src/shared/log.js';
import {
  CloudToDeviceControlSchema,
  CloudToDeviceLiveViewSchema,
  ENROLLMENT_INPUT_RATE,
  LIVE_VIEW_CAPABILITY,
  LIVE_VIEW_VERSION,
  TAKE_CONTROL_CAPABILITY,
  type DeviceLiveViewMessage,
  type LiveViewRequest,
} from '../src/shared/protocol.js';
import { isControlOrigin, LiveViewSession, runLiveView, type LiveViewTransport } from '../src/worker/live-view.js';
import { WorkerRunner } from '../src/worker/runner.js';

/*
 * Take control, worker side (owner decision D44, task liv-3). An admin who holds an account may click and type in its
 * browser from the full live view: only a full view, only while no job runs for the account, input checked and rate
 * limited exactly like the sign-in viewer, pictures only while the tab is on facebook.com. Without a
 * control grant the watch stays watch-only. Fake browser doubles only.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

const FRAME_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('CONTROL-FRAME-SECRET-PIXELS')]);
const FRAME_B64 = FRAME_BYTES.toString('base64');

class FakeCdp extends EventEmitter {
  readonly calls: { method: string; params?: Record<string, unknown> }[] = [];
  casting = false;
  detached = false;
  private seq = 0;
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
    }, 1);
  }
  async detach(): Promise<void> {
    this.detached = true;
    this.casting = false;
  }
  input(): { method: string; params?: Record<string, unknown> }[] {
    return this.calls.filter((c) => c.method.startsWith('Input.'));
  }
}

class FakePage extends EventEmitter {
  closed = false;
  constructor(public href: string) {
    super();
  }
  url(): string {
    return this.href;
  }
  isClosed(): boolean {
    return this.closed;
  }
  viewportSize(): { width: number; height: number } {
    return { width: 1280, height: 900 };
  }
  async bringToFront(): Promise<void> {}
}

class FakeContext extends EventEmitter {
  readonly sessions: FakeCdp[] = [];
  constructor(public pageList: FakePage[]) {
    super();
  }
  pages(): FakePage[] {
    return this.pageList.filter((p) => !p.closed);
  }
  async newCDPSession(_page: FakePage): Promise<FakeCdp> {
    const cdp = new FakeCdp();
    this.sessions.push(cdp);
    return cdp;
  }
  asContext(): BrowserContext {
    return this as unknown as BrowserContext;
  }
}

class FakeTransport implements LiveViewTransport {
  readonly frames: Buffer[] = [];
  readonly controls: DeviceLiveViewMessage[] = [];
  sendFrame(jpeg: Buffer): boolean {
    this.frames.push(jpeg);
    return true;
  }
  sendControl(message: DeviceLiveViewMessage): void {
    this.controls.push(message);
  }
  lastControl(): Extract<DeviceLiveViewMessage, { type: 'control' }> | undefined {
    return this.controls.filter((c): c is Extract<DeviceLiveViewMessage, { type: 'control' }> => c.type === 'control').at(-1);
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

function controlled(page: FakePage, over: Partial<ConstructorParameters<typeof LiveViewSession>[0]> = {}, busy = { value: false }) {
  const ctx = new FakeContext([page]);
  const transport = new FakeTransport();
  const changes: boolean[] = [];
  const { logger, lines } = captureLogger();
  const s = new LiveViewSession({
    accountId: 'acc_ctl1',
    context: ctx.asContext(),
    quality: 'full',
    transport,
    logger,
    isOpen: () => true,
    checkMs: 10,
    control: { isBusy: () => busy.value, onChange: (active) => changes.push(active) },
    ...over,
  });
  return { s, ctx, transport, changes, lines, busy };
}

const click = (action: 'down' | 'up', x = 0.5, y = 0.5) => ({ type: 'mouse', action, x, y, button: 'left', click_count: 1 });

describe('take control: the protocol', () => {
  it('watch messages stay watch-only; control and input travel only in the separate control schema', () => {
    expect(CloudToDeviceLiveViewSchema.safeParse(click('down')).success).toBe(false);
    expect(CloudToDeviceLiveViewSchema.safeParse({ type: 'control', active: true }).success).toBe(false);
    expect(CloudToDeviceControlSchema.safeParse({ type: 'control', active: true }).success).toBe(true);
    expect(CloudToDeviceControlSchema.safeParse(click('down')).success).toBe(true);
    expect(CloudToDeviceControlSchema.safeParse({ type: 'text', text: 'hello' }).success).toBe(true);
    expect(CloudToDeviceControlSchema.safeParse({ type: 'key', key: 'Enter', modifiers: 0 }).success).toBe(true);
    // Validation is the sign-in viewer's: no sign-in commands, no navigation, no control characters, no strange keys.
    for (const bad of [
      { type: 'finish' },
      { type: 'open_activation' },
      { type: 'navigate', url: 'https://example.com' },
      { type: 'text', text: 'a\u0000b' },
      { type: 'key', key: 'F12', modifiers: 0 },
      { type: 'mouse', action: 'down', x: 2, y: 0.5, button: 'left', click_count: 1 },
      { type: 'control', active: true, extra: 1 },
    ]) {
      expect(CloudToDeviceControlSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('the allowed origins are https facebook.com and its subdomains only', () => {
    for (const ok of ['https://www.facebook.com/marketplace/', 'https://facebook.com/', 'https://m.facebook.com/x']) {
      expect(isControlOrigin(ok)).toBe(true);
    }
    for (const bad of [
      'http://www.facebook.com/',
      'https://www.messenger.com/t/1',
      'https://messenger.com/',
      'https://facebook.com.evil.test/',
      'https://evilfacebook.com/',
      'https://testmarket.local/',
      'about:blank',
      'chrome-extension://abc/page.html',
      'not a url',
    ]) {
      expect(isControlOrigin(bad)).toBe(false);
    }
  });
});

describe('take control: LiveViewSession', () => {
  it('with control granted, forwards clicks, keys and text to the tab exactly like the sign-in viewer', async () => {
    const page = new FakePage('https://www.facebook.com/marketplace/');
    const { s, ctx, transport, changes } = controlled(page);
    await s.start();
    await s.handle({ type: 'control', active: true });
    expect(transport.lastControl()).toEqual({ type: 'control', active: true, blank: false });
    expect(changes).toEqual([true]);
    await s.handle(click('down', 0.25, 0.5));
    await s.handle(click('up', 0.25, 0.5));
    await s.handle({ type: 'key', key: 'Enter', modifiers: 0 });
    await s.handle({ type: 'key', key: 'Backspace', modifiers: 0 });
    await s.handle({ type: 'text', text: 'Is it still available?' });
    await s.handle({ type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 300 });
    const input = ctx.sessions[0]!.input();
    expect(input).toEqual([
      { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 320, y: 450, button: 'left', buttons: 1, clickCount: 1 } },
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 320, y: 450, button: 'left', buttons: 0, clickCount: 1 } },
      { method: 'Input.dispatchKeyEvent', params: expect.objectContaining({ type: 'keyDown', key: 'Enter', text: '\r' }) },
      { method: 'Input.dispatchKeyEvent', params: expect.objectContaining({ type: 'keyUp', key: 'Enter' }) },
      { method: 'Input.dispatchKeyEvent', params: expect.objectContaining({ type: 'rawKeyDown', key: 'Backspace' }) },
      { method: 'Input.dispatchKeyEvent', params: expect.objectContaining({ type: 'keyUp', key: 'Backspace' }) },
      { method: 'Input.insertText', params: { text: 'Is it still available?' } },
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 640, y: 450, deltaX: 0, deltaY: 300 } },
    ]);
    // Give back: input stops reaching the tab, the watch goes on.
    await s.handle({ type: 'control', active: false });
    expect(transport.lastControl()).toEqual({ type: 'control', active: false, blank: false });
    expect(changes).toEqual([true, false]);
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toHaveLength(input.length);
    expect(s.stopped).toBe(false);
    await s.stop('TEST_DONE');
  });

  it('without a control grant, input is refused and counted, as in watch-only', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const { s, ctx } = controlled(page);
    await s.start();
    await s.handle(click('down'));
    await s.handle({ type: 'text', text: 'typed by a watcher' });
    expect(ctx.sessions[0]!.input()).toEqual([]);
    expect(s.refusedInput).toBe(2);
    await s.stop('TEST_DONE');
  });

  it('a worker started without the control option refuses the control message itself', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const { s, ctx, transport } = controlled(page, { control: undefined });
    await s.start();
    await s.handle({ type: 'control', active: true });
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toEqual([]);
    expect(transport.controls.filter((c) => c.type === 'control')).toEqual([]);
    expect(s.refusedInput).toBe(2);
    await s.stop('TEST_DONE');
  });

  it('refused while a job runs for the account: waits for the job to finish, then takes control', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const busy = { value: true };
    const { s, ctx, transport, changes } = controlled(page, {}, busy);
    await s.start();
    await s.handle({ type: 'control', active: true });
    expect(transport.lastControl()).toEqual({ type: 'control', active: false, blank: false, reason: 'BUSY' });
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toEqual([]);
    expect(changes).toEqual([]);
    busy.value = false;
    await until(() => transport.lastControl()?.active === true);
    expect(changes).toEqual([true]);
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toHaveLength(1);
    await s.stop('TEST_DONE');
  });

  it('only a full view takes control', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const { s, ctx, transport, changes } = controlled(page, { quality: 'thumbnail' });
    await s.start();
    await s.handle({ type: 'control', active: true });
    expect(transport.lastControl()).toEqual({ type: 'control', active: false, blank: false, reason: 'NOT_FULL_VIEW' });
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toEqual([]);
    expect(changes).toEqual([]);
    await s.stop('TEST_DONE');
  });

  it('input is limited to the sign-in viewer\'s 40 a second with a burst of 80; the rest is dropped, never queued', async () => {
    const page = new FakePage('https://www.facebook.com/');
    let clock = 0;
    const { s, ctx } = controlled(page, { now: () => clock });
    await s.start();
    await s.handle({ type: 'control', active: true });
    for (let i = 0; i < 200; i++) void s.handle({ type: 'mouse', action: 'move', x: 0.5, y: 0.5, button: 'none', click_count: 0 });
    await s.handle({ type: 'mouse', action: 'move', x: 0.5, y: 0.5, button: 'none', click_count: 0 });
    expect(ctx.sessions[0]!.input()).toHaveLength(ENROLLMENT_INPUT_RATE.burst);
    clock += 1000; // one second later: 40 more
    for (let i = 0; i < 100; i++) await s.handle({ type: 'text', text: 'x' });
    expect(ctx.sessions[0]!.input()).toHaveLength(ENROLLMENT_INPUT_RATE.burst + ENROLLMENT_INPUT_RATE.perSecond);
    expect(s.droppedInput).toBe(201 - 80 + 100 - 40);
    await s.stop('TEST_DONE');
  });

  it('while in control, pictures and input pass only on facebook.com; elsewhere the picture is blank', async () => {
    const page = new FakePage('https://www.facebook.com/marketplace/');
    const { s, ctx, transport } = controlled(page);
    await s.start();
    await s.handle({ type: 'control', active: true });
    await until(() => transport.frames.length >= 2);
    // The tab goes somewhere else (a link the admin clicked).
    page.href = 'https://example.test/somewhere';
    await until(() => transport.lastControl()?.type === 'control' && (transport.lastControl() as { blank: boolean }).blank === true);
    expect(transport.lastControl()).toEqual({ type: 'control', active: true, blank: true });
    await sleep(30);
    const count = transport.frames.length;
    await sleep(100);
    expect(transport.frames.length).toBe(count); // blank: no pictures of another site
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toEqual([]); // nothing reaches another site
    // Back on a facebook.com subdomain: pictures and input again.
    page.href = 'https://m.facebook.com/t/123';
    await until(() => transport.frames.length > count);
    expect(transport.lastControl()).toEqual({ type: 'control', active: true, blank: false });
    await s.handle(click('down'));
    expect(ctx.sessions[0]!.input()).toHaveLength(1);
    await s.stop('TEST_DONE');
  });

  it('control taken on another site starts blank; giving back shows that page again (watch-only shows every page)', async () => {
    const page = new FakePage('https://testmarket.local/listing/1');
    const { s, transport } = controlled(page);
    await s.start();
    await until(() => transport.frames.length >= 1);
    await s.handle({ type: 'control', active: true });
    expect(transport.lastControl()).toEqual({ type: 'control', active: true, blank: true });
    await sleep(30);
    const count = transport.frames.length;
    await sleep(100);
    expect(transport.frames.length).toBe(count);
    await s.handle({ type: 'control', active: false });
    await until(() => transport.frames.length > count);
    await s.stop('TEST_DONE');
  });

  it('nothing typed is ever logged', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const { s, lines } = controlled(page);
    await s.start();
    await s.handle({ type: 'control', active: true });
    await s.handle({ type: 'text', text: 'SECRET-TYPED-PASSWORD' });
    await s.handle({ type: 'control', active: false });
    await s.handle({ type: 'text', text: 'SECRET-TYPED-PASSWORD' });
    await s.stop('TEST_DONE');
    expect(lines.join('\n')).not.toContain('SECRET-TYPED-PASSWORD');
  });

  it('ending the watch ends control', async () => {
    const page = new FakePage('https://www.facebook.com/');
    const { s, changes } = controlled(page);
    await s.start();
    await s.handle({ type: 'control', active: true });
    await s.stop('VIEWER_LEFT');
    expect(changes).toEqual([true, false]);
  });
});

// -------------------------------------------------------------------------------------------------------------------
// runLiveView passes the control option through; the runner advertises take control and claims no job for an account
// that is under control.
// -------------------------------------------------------------------------------------------------------------------

async function fakeCloud() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cloud = {
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    controls: [] as DeviceLiveViewMessage[],
    sockets: [] as ServerSocket[],
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of cloud.sockets) s.terminate();
        wss.close(() => resolve());
      }),
  };
  wss.on('connection', (socket) => {
    cloud.sockets.push(socket);
    socket.on('message', (data, isBinary) => {
      if (!isBinary) cloud.controls.push(JSON.parse(String(data)) as DeviceLiveViewMessage);
    });
  });
  return cloud;
}

const request = (over: Partial<LiveViewRequest> = {}): LiveViewRequest => ({
  view_id: 'lv_ctl123',
  account_id: 'acc_ctl1',
  quality: 'full',
  live_view_version: LIVE_VIEW_VERSION,
  ...over,
});

describe('take control: runLiveView', () => {
  let cloud: Awaited<ReturnType<typeof fakeCloud>> | undefined;
  afterEach(async () => {
    await cloud?.close();
    cloud = undefined;
  });

  it('forwards the cloud\'s control grant and input to the session, and reports control to the runner', async () => {
    cloud = await fakeCloud();
    const ctx = new FakeContext([new FakePage('https://www.facebook.com/')]);
    const changes: boolean[] = [];
    const deps = {
      identity: { cloud_url: cloud.url },
      client: { bearerToken: async () => 'device-token-for-test' },
      logger: captureLogger().logger,
      browsers: { state: () => 'RUNNING', openContext: () => ctx.asContext() },
    } as never;
    const run = runLiveView(deps, request(), new AbortController().signal, {
      env: {},
      assigned: true,
      control: { isBusy: () => false, onChange: (active) => changes.push(active) },
    });
    await until(() => cloud!.controls.some((c) => c.type === 'ready'));
    cloud.sockets[0]!.send(JSON.stringify({ type: 'control', active: true }));
    await until(() => cloud!.controls.some((c) => c.type === 'control' && c.active));
    cloud.sockets[0]!.send(JSON.stringify(click('down')));
    await until(() => ctx.sessions[0]!.input().length === 1);
    cloud.sockets[0]!.send(JSON.stringify({ type: 'viewer', connected: false }));
    expect(await run).toBe('VIEWER_LEFT');
    expect(changes).toEqual([true, false]);
  });
});

// -------------------------------------------------------------------------------------------------------------------
// Issue #438: the Store's side panel is laid out for the 1280 px launch viewport and cut off on the right. Only while
// an admin is in control (no job runs for the account then) the panel gets its own size; when control ends the launch
// viewport is put back before the runner hears of it, so unattended jobs see the panel exactly as before.
// -------------------------------------------------------------------------------------------------------------------

const PANEL = 'chrome-extension://hjioofifbjbeieneiaebbfglmjfahlio/src/panel/index.html';

class PanelPage extends FakePage {
  /** What the page is laid out for after a reload: 1280 means the launch viewport is back. */
  widthAfterReload = 1280;
  failReload = false;
  private readonly main = {};
  constructor(private readonly order: string[]) {
    super(PANEL);
  }
  mainFrame(): unknown {
    return this.main;
  }
  async reload(): Promise<void> {
    this.order.push('panel:reload');
    if (this.failReload) throw new Error('Target closed');
  }
  async evaluate(): Promise<number> {
    return this.widthAfterReload;
  }
  async close(): Promise<void> {
    this.order.push('panel:close');
    this.closed = true;
  }
}

describe('take control: the Store side panel keeps its own size only while in control (issue #438)', () => {
  let cloud: Awaited<ReturnType<typeof fakeCloud>> | undefined;
  afterEach(async () => {
    await cloud?.close();
    cloud = undefined;
  });

  /** A full watch of an account whose browser has a Facebook tab and the panel open. */
  async function watch(opts: { extension?: boolean } = {}) {
    cloud = await fakeCloud();
    const order: string[] = [];
    const panel = new PanelPage(order);
    const ctx = new FakeContext([new FakePage('https://www.facebook.com/'), panel]);
    const { logger, lines } = captureLogger();
    const deps = {
      identity: { cloud_url: cloud.url },
      client: { bearerToken: async () => 'device-token-for-test' },
      logger,
      browsers: { state: () => 'RUNNING', openContext: () => ctx.asContext(), ...(opts.extension === false ? {} : { panelUrl: () => PANEL }) },
    } as never;
    const run = runLiveView(deps, request(), new AbortController().signal, {
      env: {},
      assigned: true,
      control: { isBusy: () => false, onChange: (active) => void order.push(`runner:${active}`) },
    });
    await until(() => cloud!.controls.some((c) => c.type === 'ready'));
    const socket = cloud.sockets[0]!;
    /** CDP sessions that took the launch viewport off a page. */
    const released = (): number => ctx.sessions.filter((s) => s.calls.some((c) => c.method === 'Emulation.setDeviceMetricsOverride')).length;
    const takeControl = async (): Promise<void> => {
      socket.send(JSON.stringify({ type: 'control', active: true }));
      await until(() => order.includes('runner:true') && released() === 1);
    };
    const leave = async (): Promise<string> => {
      socket.send(JSON.stringify({ type: 'viewer', connected: false }));
      return run;
    };
    return { ctx, panel, order, lines, run, socket, released, takeControl, leave };
  }

  it('a watch without take control touches no page', async () => {
    const w = await watch();
    w.ctx.emit('page', new PanelPage(w.order));
    expect(await w.leave()).toBe('VIEWER_LEFT');
    expect(w.released()).toBe(0);
    expect(w.order).toEqual([]);
  });

  it('taking control releases the panel; giving it back puts the launch viewport back before the runner hears it', async () => {
    const w = await watch();
    await w.takeControl();
    const zero = w.ctx.sessions.flatMap((s) => s.calls).find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(zero!.params).toEqual({ width: 0, height: 0, deviceScaleFactor: 0, mobile: false });
    w.socket.send(JSON.stringify({ type: 'control', active: false }));
    await until(() => w.order.includes('runner:false'));
    expect(w.order).toEqual(['runner:true', 'panel:reload', 'runner:false']);
    expect(w.panel.closed).toBe(false);
    // Control is over: a panel that opens now, or navigates, is left alone again.
    w.ctx.emit('page', new PanelPage(w.order));
    w.panel.emit('framenavigated', w.panel.mainFrame());
    await sleep(20);
    expect(w.released()).toBe(1);
    expect(await w.leave()).toBe('VIEWER_LEFT');
    expect(w.order).toEqual(['runner:true', 'panel:reload', 'runner:false']);
  });

  it('a panel that is not back at the launch viewport is closed for the next job to open a fresh one, and it is logged', async () => {
    const w = await watch();
    w.panel.widthAfterReload = 360;
    await w.takeControl();
    expect(await w.leave()).toBe('VIEWER_LEFT');
    expect(w.order).toEqual(['runner:true', 'panel:reload', 'panel:close', 'runner:false']);
    const line = w.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['level'] === 'warn' && /panel/.test(String(l['msg'])));
    expect(line).toMatchObject({ account_id: 'acc_ctl1', width: 360 });
  });

  it('a panel that cannot be reloaded is closed too', async () => {
    const w = await watch();
    w.panel.failReload = true;
    await w.takeControl();
    expect(await w.leave()).toBe('VIEWER_LEFT');
    expect(w.order).toEqual(['runner:true', 'panel:reload', 'panel:close', 'runner:false']);
  });

  it('the viewer drops while in control: the put-back still runs before the watch is over', async () => {
    const w = await watch();
    await w.takeControl();
    w.socket.terminate();
    expect(await w.run).toBe('STREAM_CLOSED');
    expect(w.order).toEqual(['runner:true', 'panel:reload', 'runner:false']);
  });

  it('without the Store extension control leaves every page alone', async () => {
    const w = await watch({ extension: false });
    w.socket.send(JSON.stringify({ type: 'control', active: true }));
    await until(() => w.order.includes('runner:true'));
    expect(await w.leave()).toBe('VIEWER_LEFT');
    expect(w.released()).toBe(0);
    expect(w.order).toEqual(['runner:true', 'runner:false']);
  });
});

function runnerHarness(opts: { liveViews: () => unknown[]; runLiveView: (req: LiveViewRequest, o: Record<string, unknown>) => Promise<string>; liveView?: boolean }) {
  const heartbeats: Record<string, unknown>[] = [];
  const claims: string[][] = [];
  const deps = {
    client: {
      heartbeat: async (body: Record<string, unknown>) => {
        heartbeats.push(body);
        return {
          accounts: [
            { account_id: 'acc_ctl1', platform: 'testmarket', status: 'READY' },
            { account_id: 'acc_free', platform: 'testmarket', status: 'READY' },
          ],
          enrollments: [],
          live_views: opts.liveViews(),
        };
      },
      claim: async (ids: string[]) => {
        claims.push(ids);
        return { job: null };
      },
      complete: async () => ({ state: 'DONE' }),
    },
    journal: { recover: () => [], unreported: () => [], markReported: () => undefined, close: () => undefined },
    browsers: { state: () => 'RUNNING', openContext: () => null, close: async () => undefined, closeAll: async () => undefined },
    logger: captureLogger().logger,
    runJob: async () => ({ outcome: 'VERIFIED', result: {}, session_state: 'LOGGED_IN' }),
    runLiveView: async (_d: unknown, req: LiveViewRequest, _signal: AbortSignal, o: Record<string, unknown>) => opts.runLiveView(req, o),
  };
  const runner = new WorkerRunner(deps as never, { pollMs: 5, heartbeatMs: 20, maxConcurrent: 1, agentVersion: 't', ...(opts.liveView === false ? { liveView: false } : {}) });
  return { runner, heartbeats, claims };
}

describe('take control: the runner', () => {
  it('advertises take control beside live view, and claims no job for an account under control', async () => {
    let control: { isBusy: () => boolean; onChange: (active: boolean) => void } | undefined;
    let release!: () => void;
    const finished = new Promise<string>((resolve) => (release = () => resolve('VIEWER_LEFT')));
    let listed = true;
    const h = runnerHarness({
      liveViews: () => (listed ? [request()] : []),
      runLiveView: async (_req, o) => {
        control = o['control'] as typeof control;
        return finished;
      },
    });
    await h.runner.start();
    await until(() => control !== undefined);
    expect(h.heartbeats[0]!['capabilities']).toEqual([LIVE_VIEW_CAPABILITY, TAKE_CONTROL_CAPABILITY, "live_view_screen_v1"]);
    expect(control!.isBusy()).toBe(false);
    await until(() => h.claims.some((c) => c.includes('acc_ctl1')));
    control!.onChange(true);
    const from = h.claims.length;
    await until(() => h.claims.length >= from + 5);
    for (const ids of h.claims.slice(from + 1)) {
      expect(ids).toEqual(['acc_free']); // the controlled account is never offered for a job
    }
    control!.onChange(false);
    const back = h.claims.length;
    await until(() => h.claims.slice(back + 1).some((c) => c.includes('acc_ctl1')));
    listed = false;
    release();
    await h.runner.stop(500);
  });

  it('with live view off, take control is not advertised either', async () => {
    const h = runnerHarness({ liveViews: () => [], runLiveView: async () => 'TEST', liveView: false });
    await h.runner.start();
    await until(() => h.heartbeats.length >= 1);
    await h.runner.stop(500);
    expect(h.heartbeats[0]!['capabilities']).toBeUndefined();
  });
});
