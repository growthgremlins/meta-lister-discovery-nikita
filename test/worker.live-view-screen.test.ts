import jpeg from 'jpeg-js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/shared/log.js';
import { LIVE_VIEW_CAPABILITY, LIVE_VIEW_SCREEN_CAPABILITY, LiveViewRequestSchema, type DeviceLiveViewMessage } from '../src/shared/protocol.js';
import { ScreenViewSession, encodeJpeg, outline, shrink, type ScreenLink } from '../src/worker/live-view-screen.js';
import type { Rgba, X11Window } from '../src/worker/operator/x11_input.js';

/*
 * Live view of the account's whole screen (owner request 2026-12-04). A stand-in display here: the session's rules
 * (what is shown, when a picture goes out, where input lands, what control needs) without an X server.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(5);
  }
}

const logger: Logger = { log: () => undefined, child: () => logger } as unknown as Logger;

class FakeScreen implements ScreenLink {
  readonly screenWidth = 400;
  readonly screenHeight = 300;
  windows: X11Window[] = [{ id: 1, x: 0, y: 0, width: 200, height: 100, viewable: true }];
  /** The colour the whole screen shows; change it to make the next picture differ. */
  shade = 10;
  readonly events: string[] = [];
  readonly captures: { x: number; y: number; width: number; height: number }[] = [];
  closed = false;
  failCapture = false;
  async capture(x = 0, y = 0, width = this.screenWidth, height = this.screenHeight): Promise<Rgba> {
    if (this.failCapture) throw new Error('gone');
    this.captures.push({ x, y, width, height });
    return { width, height, rgb: Buffer.alloc(width * height * 3, this.shade) };
  }
  async topLevelWindows(): Promise<X11Window[]> {
    return this.windows;
  }
  async move(x: number, y: number): Promise<void> {
    this.events.push(`move ${Math.round(x)},${Math.round(y)}`);
  }
  buttonState(button: number, down: boolean): void {
    this.events.push(`button ${button} ${down ? 'down' : 'up'}`);
  }
  keyState(keysym: number, down: boolean): void {
    this.events.push(`mod 0x${keysym.toString(16)} ${down ? 'down' : 'up'}`);
  }
  async key(keysym: number): Promise<void> {
    this.events.push(`key 0x${keysym.toString(16)}`);
  }
  async typeChar(codepoint: number): Promise<boolean> {
    if (codepoint > 0x7e) return false; // a plain US keyboard
    this.events.push(`char ${String.fromCodePoint(codepoint)}`);
    return true;
  }
  async sync(): Promise<void> {}
  close(): void {
    this.closed = true;
  }
}

interface Rig {
  screen: FakeScreen;
  session: ScreenViewSession;
  frames: Buffer[];
  control: DeviceLiveViewMessage[];
  busy: { value: boolean };
  changes: boolean[];
  open: { value: boolean };
}

const sessions: ScreenViewSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.stop('TEST_OVER');
});

function rig(opts: { quality?: 'full' | 'thumbnail'; control?: boolean; screen?: FakeScreen } = {}): Rig {
  const screen = opts.screen ?? new FakeScreen();
  const frames: Buffer[] = [];
  const control: DeviceLiveViewMessage[] = [];
  const busy = { value: false };
  const open = { value: true };
  const changes: boolean[] = [];
  const session = new ScreenViewSession({
    accountId: 'acc_1',
    screen: { display: ':99', xauthorityPath: '/nowhere', width: 400, height: 300 },
    quality: opts.quality ?? 'full',
    transport: { sendFrame: (b) => (frames.push(b), true), sendControl: (m) => void control.push(m) },
    logger,
    isOpen: () => open.value,
    checkMs: 10,
    outlineEvery: 1,
    connect: async () => screen,
    // The picture's size and shade, readable by the test; the real encoder is tested on its own below.
    encode: (image) => Buffer.from(`${image.width}x${image.height}:${image.rgb[0]}`),
    insertText: async (text) => void screen.events.push(`insert ${text}`),
    ...(opts.control === false ? {} : { control: { isBusy: () => busy.value, onChange: (a: boolean) => void changes.push(a) } }),
  });
  sessions.push(session);
  return { screen, session, frames, control, busy, changes, open };
}

describe('the whole-screen picture', () => {
  it('shows the box around the visible windows, not the empty rest of the screen', async () => {
    const r = rig();
    await r.session.start();
    expect(r.frames.map(String)).toEqual(['200x100:10']);
    expect(r.screen.captures[0]).toEqual({ x: 0, y: 0, width: 200, height: 100 });
  });

  it('a dialog beside the browser window widens the picture; tiny and hidden windows do not', async () => {
    expect(
      outline(
        [
          { id: 1, x: 0, y: 0, width: 200, height: 100, viewable: true },
          { id: 2, x: 150, y: 80, width: 120, height: 90, viewable: true },
          { id: 3, x: 390, y: 290, width: 1, height: 1, viewable: true },
          { id: 4, x: 0, y: 0, width: 400, height: 300, viewable: false },
        ],
        400,
        300,
      ),
    ).toEqual({ x: 0, y: 0, width: 270, height: 170 });
    expect(outline([], 400, 300)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
    expect(outline([{ id: 1, x: -20, y: -10, width: 500, height: 400, viewable: true }], 400, 300)).toEqual({ x: 0, y: 0, width: 400, height: 300 });
  });

  it('sends a picture only when the screen changed, and at once for a viewer who just arrived', async () => {
    const r = rig();
    await r.session.start();
    await sleep(750); // two more looks at an unchanged screen
    expect(r.frames).toHaveLength(1);
    r.screen.shade = 99;
    await until(() => r.frames.length === 2);
    expect(String(r.frames[1])).toBe('200x100:99');
    await r.session.handle({ type: 'viewer', connected: true });
    expect(r.frames).toHaveLength(3);
  });

  it('a thumbnail is the same screen, shrunk', async () => {
    const r = rig({ quality: 'thumbnail' });
    r.screen.windows = [{ id: 1, x: 0, y: 0, width: 400, height: 300, viewable: true }];
    await r.session.start();
    expect(String(r.frames[0])).toBe('200x150:10');
    expect(shrink({ width: 4, height: 2, rgb: Buffer.from([1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 8, 8, 8]) }, 2)).toEqual({
      width: 2,
      height: 1,
      rgb: Buffer.from([1, 1, 1, 3, 3, 3]),
    });
  });

  it('the real encoder makes a JPEG of the right size and colour', () => {
    const bytes = encodeJpeg({ width: 16, height: 8, rgb: Buffer.alloc(16 * 8 * 3, 200) }, 60);
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]); // what the cloud checks before it passes a picture on
    const back = jpeg.decode(bytes);
    expect([back.width, back.height]).toEqual([16, 8]);
    expect(Math.abs(back.data[0]! - 200)).toBeLessThan(6);
  });

  it('ends when the browser closes, the viewer leaves or the cloud ends it, and closes its display connection', async () => {
    const a = rig();
    await a.session.start();
    a.open.value = false;
    expect(await a.session.done).toBe('BROWSER_CLOSED');
    expect(a.screen.closed).toBe(true);
    const b = rig();
    await b.session.start();
    await b.session.handle({ type: 'viewer', connected: false });
    expect(await b.session.done).toBe('VIEWER_LEFT');
    const c = rig();
    await c.session.start();
    await c.session.handle({ type: 'end', reason: null });
    expect(await c.session.done).toBe('ENDED');
    const before = c.frames.length;
    c.screen.shade = 50;
    await sleep(400);
    expect(c.frames).toHaveLength(before);
  });

  it('a display that cannot be read fails the start, so the caller can show the page instead', async () => {
    const screen = new FakeScreen();
    screen.failCapture = true;
    const r = rig({ screen });
    await expect(r.session.start()).rejects.toThrow();
  });
});

describe('take control on the whole screen', () => {
  it('watch-only by default: input before the grant, and without the control option, reaches nothing', async () => {
    const r = rig();
    await r.session.start();
    await r.session.handle({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await r.session.handle({ type: 'text', text: 'hello' });
    expect(r.screen.events).toEqual([]);
    expect(r.session.refusedInput).toBe(2);
    const plain = rig({ control: false });
    await plain.session.start();
    await plain.session.handle({ type: 'control', active: true });
    await plain.session.handle({ type: 'text', text: 'hello' });
    expect(plain.screen.events).toEqual([]);
    expect(plain.session.inControl).toBe(false);
  });

  it('waits while a job runs for the account, then starts; the runner hears both ends', async () => {
    const r = rig();
    await r.session.start();
    r.busy.value = true;
    await r.session.handle({ type: 'control', active: true });
    expect(r.control).toEqual([{ type: 'control', active: false, blank: false, reason: 'BUSY' }]);
    r.busy.value = false;
    await until(() => r.session.inControl);
    expect(r.control.at(-1)).toEqual({ type: 'control', active: true, blank: false });
    await r.session.handle({ type: 'control', active: false });
    expect(r.changes).toEqual([true, false]);
  });

  it('a click lands on the screen where the picture shows it, also when the picture is only part of the screen', async () => {
    const r = rig();
    r.screen.windows = [{ id: 1, x: 100, y: 50, width: 200, height: 100, viewable: true }];
    await r.session.start();
    await r.session.handle({ type: 'control', active: true });
    await r.session.handle({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await r.session.handle({ type: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    await r.session.handle({ type: 'mouse', action: 'down', x: 0, y: 1, button: 'right', click_count: 1 });
    expect(r.screen.events).toEqual(['move 200,100', 'button 1 down', 'move 200,100', 'button 1 up', 'move 100,150', 'button 3 down']);
  });

  it('typed text, special keys with modifiers and the wheel go to the screen', async () => {
    const r = rig();
    await r.session.start();
    await r.session.handle({ type: 'control', active: true });
    await r.session.handle({ type: 'text', text: 'fb.com/é' });
    await r.session.handle({ type: 'text', text: 'añ😀o' });
    await r.session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
    await r.session.handle({ type: 'key', key: 'Tab', modifiers: 2 | 8 });
    await r.session.handle({ type: 'wheel', x: 0, y: 0, dx: 0, dy: 250 });
    await r.session.handle({ type: 'wheel', x: 0, y: 0, dx: 0, dy: -2000 });
    expect(r.screen.events).toEqual([
      ...[...'fb.com/'].map((c) => `char ${c}`),
      'insert é', // no key for it on the box's keyboard: into the focused page as text
      'char a',
      'insert ñ😀',
      'char o',
      'key 0xff0d',
      'mod 0xffe3 down',
      'mod 0xffe1 down',
      'key 0xff09',
      'mod 0xffe1 up',
      'mod 0xffe3 up',
      'move 0,0',
      ...Array.from({ length: 3 }, () => ['button 5 down', 'button 5 up']).flat(),
      'move 0,0',
      ...Array.from({ length: 5 }, () => ['button 4 down', 'button 4 up']).flat(),
    ]);
  });

  it('a button still held when control ends is let go; a thumbnail cannot be controlled', async () => {
    const r = rig();
    await r.session.start();
    await r.session.handle({ type: 'control', active: true });
    await r.session.handle({ type: 'mouse', action: 'down', x: 0.1, y: 0.1, button: 'left', click_count: 1 });
    await r.session.handle({ type: 'control', active: false });
    expect(r.screen.events.at(-1)).toBe('button 1 up');
    await r.session.handle({ type: 'control', active: true });
    await r.session.handle({ type: 'quality', quality: 'thumbnail' });
    expect(r.session.inControl).toBe(false);
    expect(r.control.at(-1)).toEqual({ type: 'control', active: false, blank: false, reason: 'NOT_FULL_VIEW' });
  });

  it('input over the rate limit is dropped, never queued', async () => {
    const r = rig();
    await r.session.start();
    await r.session.handle({ type: 'control', active: true });
    for (let i = 0; i < 200; i++) void r.session.handle({ type: 'mouse', action: 'move', x: 0.5, y: 0.5, button: 'none', click_count: 0 });
    await r.session.handle({ type: 'viewer', connected: true });
    expect(r.session.droppedInput).toBeGreaterThan(100);
  });
});

describe('the request', () => {
  it('carries the surface; a request without one is the page, as before', () => {
    const base = { view_id: 'lv_a1', account_id: 'acc_1', quality: 'full', live_view_version: 1 };
    expect(LiveViewRequestSchema.parse(base).surface).toBeUndefined();
    expect(LiveViewRequestSchema.parse({ ...base, surface: 'screen' }).surface).toBe('screen');
    expect(LiveViewRequestSchema.safeParse({ ...base, surface: 'desktop' }).success).toBe(false);
    expect(LIVE_VIEW_SCREEN_CAPABILITY).not.toBe(LIVE_VIEW_CAPABILITY);
  });
});
