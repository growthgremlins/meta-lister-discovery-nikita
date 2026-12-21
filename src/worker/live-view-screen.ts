import jpeg from 'jpeg-js';
import type { Logger } from '../shared/log.js';
import { TokenBucket } from '../shared/rate-limit.js';
import {
  CloudToDeviceControlSchema,
  CloudToDeviceLiveViewSchema,
  ENROLLMENT_INPUT_RATE,
  LIVE_VIEW_MAX_FRAME_BYTES,
  LIVE_VIEW_MAX_SECONDS,
  LIVE_VIEW_PROFILES,
  LIVE_VIEW_SCREEN_PROFILE,
  type EnrollmentKey,
  type LiveViewInput,
  type LiveViewQuality,
} from '../shared/protocol.js';
import type { AccountScreen } from './adapters/types.js';
import type { LiveViewControl, LiveViewTransport } from './live-view.js';
import { X11Input, type Rgba, type X11Window } from './operator/x11_input.js';

/*
 * Live view of the account's whole screen (owner request 2026-12-04: "the browser view only shows the facebook ui not
 * the browser ui or the desktop screen, i want full view"). The page view (live-view.ts) asks Chrome for pictures of
 * one tab's page. This one reads the account's own X display on the box, so the admin sees what a person at that
 * screen would: the browser window with its tabs and address bar, Chrome's own dialogs and the extension's panel.
 *
 * The same promises as the page view: it never launches a closed browser, never changes the account's state, never
 * takes its executor lock, and stores nothing (pictures live in memory until they are sent; nothing typed is logged).
 * It opens its own connection to the display with the cookie file the box already holds; no port is opened and no
 * debugging protocol is used for the picture or for the pointer and keys.
 *
 * Take control: the same grant, hold and "no job running" rules as the page view. The difference, which the owner
 * asked for: input goes to the screen (pointer and keys through the X server's test extension), so the admin can use
 * the address bar and tabs and is not limited to Facebook pages. There is no blank picture in this view.
 */

/** What the session needs from a connection to the account's display (X11Input; tests pass a stand-in). */
export interface ScreenLink {
  readonly screenWidth: number;
  readonly screenHeight: number;
  capture(x?: number, y?: number, width?: number, height?: number): Promise<Rgba>;
  topLevelWindows(): Promise<X11Window[]>;
  move(x: number, y: number): Promise<void>;
  buttonState(button: number, down: boolean): void;
  keyState(keysym: number, down: boolean): void;
  key(keysym: number): Promise<void>;
  /** False: the keyboard has no key for this character and nothing was pressed. */
  typeChar(codepoint: number): Promise<boolean>;
  sync(): Promise<void>;
  close(): void;
}

export interface ScreenViewSessionOptions {
  accountId: string;
  screen: AccountScreen;
  quality: LiveViewQuality;
  transport: LiveViewTransport;
  logger: Logger;
  /** True while the supervisor still has this account's browser open; checked every checkMs. */
  isOpen: () => boolean;
  maxMs?: number;
  checkMs?: number;
  now?: () => number;
  control?: LiveViewControl;
  /** Defaults to X11Input.connect on the account's display. */
  connect?: (screen: AccountScreen) => Promise<ScreenLink>;
  /** Defaults to a JPEG of the picture (jpeg-js). */
  encode?: (image: Rgba, quality: number) => Buffer;
  /**
   * Puts text the keyboard cannot type (an accent, another script, an emoji) into the page, when the page has the
   * focus. Without it, and in the browser's own fields such as the address bar, such characters are left out.
   */
  insertText?: (text: string) => Promise<void>;
  /** How often the window outline is read again, in pictures. */
  outlineEvery?: number;
}

/** X key symbols for the special keys the viewer may press. */
const KEYSYMS: Readonly<Record<EnrollmentKey, number>> = {
  Enter: 0xff0d,
  Tab: 0xff09,
  Backspace: 0xff08,
  Delete: 0xffff,
  Escape: 0xff1b,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
};
/** The viewer's modifier bits (Alt 1, Control 2, Meta 4, Shift 8) as X key symbols. Meta is not passed on. */
const MODIFIERS: readonly (readonly [number, number])[] = [
  [1, 0xffe9],
  [2, 0xffe3],
  [8, 0xffe1],
];
const BUTTONS = { left: 1, middle: 2, right: 3 } as const;
/** One wheel click per this much scroll distance, and the most clicks one message may cause. */
const WHEEL_STEP = 100;
const WHEEL_MAX_CLICKS = 5;
const MAX_MS = LIVE_VIEW_MAX_SECONDS * 1000;

export function encodeJpeg(image: Rgba, quality: number): Buffer {
  const { width, height, rgb } = image;
  const data = Buffer.alloc(width * height * 4, 0xff);
  for (let i = 0, o = 0; i < rgb.length; i += 3, o += 4) {
    data[o] = rgb[i]!;
    data[o + 1] = rgb[i + 1]!;
    data[o + 2] = rgb[i + 2]!;
  }
  return jpeg.encode({ data, width, height }, quality).data;
}

/** Every step-th pixel in both directions: the small picture for a thumbnail. */
export function shrink(image: Rgba, maxWidth: number): Rgba {
  const step = Math.ceil(image.width / maxWidth);
  if (step <= 1) return image;
  const width = Math.floor(image.width / step);
  const height = Math.floor(image.height / step);
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0, o = 0; y < height; y++) {
    for (let x = 0; x < width; x++, o += 3) {
      const p = (y * step * image.width + x * step) * 3;
      rgb[o] = image.rgb[p]!;
      rgb[o + 1] = image.rgb[p + 1]!;
      rgb[o + 2] = image.rgb[p + 2]!;
    }
  }
  return { width, height, rgb };
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The part of the screen worth showing: the box around every visible window (the browser and its dialogs), cut to the
 * screen. With no window of a usable size, the whole screen. Tiny helper windows are left out.
 */
export function outline(windows: readonly X11Window[], screenWidth: number, screenHeight: number): Box {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const w of windows) {
    if (!w.viewable || w.width < 50 || w.height < 50) continue;
    left = Math.min(left, w.x);
    top = Math.min(top, w.y);
    right = Math.max(right, w.x + w.width);
    bottom = Math.max(bottom, w.y + w.height);
  }
  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(screenWidth, right);
  bottom = Math.min(screenHeight, bottom);
  if (!(right - left >= 50 && bottom - top >= 50)) return { x: 0, y: 0, width: screenWidth, height: screenHeight };
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export class ScreenViewSession {
  private link: ScreenLink | null = null;
  private currentQuality: LiveViewQuality;
  private ended = false;
  private stopping: Promise<void> | null = null;
  private box: Box = { x: 0, y: 0, width: 0, height: 0 };
  private sinceOutline = Number.POSITIVE_INFINITY;
  private last: Buffer | null = null;
  private force = true;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private capturing = false;
  private frameTimer: NodeJS.Timeout | undefined;
  private maxTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private refused = 0;
  private refusedLoggedAt = Number.NEGATIVE_INFINITY;
  private wantControl = false;
  private controlActive = false;
  private busyReported = false;
  private pressed: number | null = null;
  private dropped = 0;
  private readonly inputBucket: TokenBucket;
  private readonly now: () => number;
  private resolveDone!: (reason: string) => void;
  readonly done: Promise<string>;

  constructor(private readonly opts: ScreenViewSessionOptions) {
    this.currentQuality = opts.quality;
    this.now = opts.now ?? (() => performance.now());
    this.inputBucket = new TokenBucket(ENROLLMENT_INPUT_RATE.perSecond, ENROLLMENT_INPUT_RATE.burst, this.now);
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  get quality(): LiveViewQuality {
    return this.currentQuality;
  }
  get stopped(): boolean {
    return this.ended;
  }
  get inControl(): boolean {
    return this.controlActive;
  }
  get refusedInput(): number {
    return this.refused;
  }
  get droppedInput(): number {
    return this.dropped;
  }

  /** Connects to the account's display. Throws when it cannot (the caller then shows the page instead). */
  async start(): Promise<void> {
    if (!this.opts.isOpen()) {
      await this.stop('BROWSER_CLOSED');
      return;
    }
    const connect = this.opts.connect ?? ((s: AccountScreen) => X11Input.connect(s.display, s.xauthorityPath));
    const link = await connect(this.opts.screen);
    if (this.ended) {
      link.close();
      return;
    }
    this.link = link;
    this.maxTimer = setTimeout(() => void this.stop('MAX_DURATION'), Math.min(this.opts.maxMs ?? MAX_MS, MAX_MS));
    this.maxTimer.unref?.();
    this.checkTimer = setInterval(() => {
      if (!this.opts.isOpen()) void this.stop('BROWSER_CLOSED');
      else this.tryControl();
    }, this.opts.checkMs ?? 1_000);
    this.checkTimer.unref?.();
    await this.picture(); // the first one, so a display that cannot be read fails the start
    this.frameTimer = setInterval(() => void this.picture().catch(() => this.pictureFailed()), LIVE_VIEW_SCREEN_PROFILE.minIntervalMs);
    this.frameTimer.unref?.();
  }

  private failures = 0;
  private pictureFailed(): void {
    // The display goes with the browser: a few failed reads in a row end the watch (isOpen usually says so first).
    if (++this.failures >= 5) void this.stop('BROWSER_CLOSED');
  }

  private interval(): number {
    return this.currentQuality === 'full' ? LIVE_VIEW_SCREEN_PROFILE.minIntervalMs : LIVE_VIEW_PROFILES.thumbnail.minIntervalMs;
  }

  /** One look at the screen; a picture goes out only when it changed (or a viewer just arrived). Never stored. */
  private async picture(): Promise<void> {
    const link = this.link;
    if (!link || this.ended || this.capturing) return;
    if (!this.force && this.currentQuality !== 'full' && this.now() - this.lastSentAt < this.interval()) return;
    this.capturing = true;
    try {
      if (this.sinceOutline >= (this.opts.outlineEvery ?? 6)) {
        const box = outline(await link.topLevelWindows(), link.screenWidth, link.screenHeight);
        if (box.x !== this.box.x || box.y !== this.box.y || box.width !== this.box.width || box.height !== this.box.height) this.force = true;
        this.box = box;
        this.sinceOutline = 0;
      }
      this.sinceOutline++;
      const shot = await link.capture(this.box.x, this.box.y, this.box.width, this.box.height);
      this.failures = 0;
      if (this.ended) return;
      if (!this.force && this.last && this.last.equals(shot.rgb)) return;
      const image = this.currentQuality === 'full' ? shot : shrink(shot, LIVE_VIEW_SCREEN_PROFILE.thumbnailWidth);
      const quality = this.currentQuality === 'full' ? LIVE_VIEW_SCREEN_PROFILE.jpegQuality : LIVE_VIEW_PROFILES.thumbnail.jpegQuality;
      const bytes = (this.opts.encode ?? encodeJpeg)(image, quality);
      this.last = shot.rgb;
      this.force = false;
      this.lastSentAt = this.now();
      if (bytes.length <= LIVE_VIEW_MAX_FRAME_BYTES) this.opts.transport.sendFrame(bytes);
    } finally {
      this.capturing = false;
    }
  }

  /** One message from the cloud, checked here exactly as the page view checks it. */
  handle(raw: unknown): Promise<void> {
    if (this.ended) return this.queue;
    const parsed = CloudToDeviceLiveViewSchema.safeParse(raw);
    if (!parsed.success) {
      const control = this.opts.control ? CloudToDeviceControlSchema.safeParse(raw) : null;
      if (!control?.success) {
        this.refuse();
        return this.queue;
      }
      const msg = control.data;
      if (msg.type === 'control') {
        this.setWanted(msg.active);
        return this.queue;
      }
      return this.takeInput(msg);
    }
    const msg = parsed.data;
    if (msg.type === 'end') return this.stop('ENDED');
    if (msg.type === 'viewer') {
      if (!msg.connected) return this.stop('VIEWER_LEFT');
      this.force = true; // a viewer who just arrived gets a picture at once
      return this.enqueue('refresh', () => this.picture());
    }
    this.currentQuality = msg.quality;
    this.force = true;
    if (msg.quality !== 'full' && (this.wantControl || this.controlActive)) {
      this.wantControl = false;
      this.endControl();
      this.sendControlState(false, 'NOT_FULL_VIEW');
    }
    return this.enqueue('quality', () => this.picture());
  }

  private sendControlState(active: boolean, reason?: string): void {
    if (this.ended) return;
    this.opts.transport.sendControl({ type: 'control', active, blank: false, ...(reason ? { reason } : {}) });
  }

  private setWanted(active: boolean): void {
    if (!active) {
      this.wantControl = false;
      this.busyReported = false;
      this.endControl();
      this.sendControlState(false);
      return;
    }
    if (this.currentQuality !== 'full') {
      this.sendControlState(false, 'NOT_FULL_VIEW');
      return;
    }
    this.wantControl = true;
    this.tryControl();
  }

  private tryControl(): void {
    const control = this.opts.control;
    if (!control || !this.wantControl || this.controlActive || this.ended) return;
    if (control.isBusy()) {
      if (!this.busyReported) this.sendControlState(false, 'BUSY');
      this.busyReported = true;
      return;
    }
    this.busyReported = false;
    this.controlActive = true;
    control.onChange?.(true);
    this.sendControlState(true);
  }

  private endControl(): void {
    if (!this.controlActive) return;
    this.controlActive = false;
    this.letGo();
    this.opts.control?.onChange?.(false);
  }

  /** A button still held when control ends is released, so the next job does not start inside a drag. */
  private letGo(): void {
    const held = this.pressed;
    this.pressed = null;
    if (held === null || !this.link) return;
    try {
      this.link.buttonState(held, false);
    } catch {
      // the display is gone
    }
  }

  private takeInput(msg: LiveViewInput): Promise<void> {
    if (!this.controlActive) {
      this.refuse();
      return this.queue;
    }
    if (!this.inputBucket.take()) {
      this.dropped++;
      return this.queue;
    }
    return this.enqueue('input', () => this.input(msg));
  }

  private async input(msg: LiveViewInput): Promise<void> {
    const link = this.link;
    if (!link || this.ended || !this.controlActive) return;
    if (msg.type === 'text') {
      // Keyboard characters are key presses. A run of characters with no key goes to the page as text, in order.
      let other = '';
      const flush = async () => {
        if (other && this.opts.insertText) await this.opts.insertText(other).catch(() => undefined);
        other = '';
      };
      for (const ch of msg.text) {
        const cp = ch.codePointAt(0)!;
        if (other === '') {
          if (!(await link.typeChar(cp))) other = ch;
        } else if (cp >= 0x20 && cp <= 0x7e) {
          // back on the keyboard (space to tilde): the held run goes first, so the order stays
          await flush();
          await link.typeChar(cp);
        } else other += ch;
      }
      await flush();
      return;
    }
    if (msg.type === 'key') {
      const held = MODIFIERS.filter(([bit]) => (msg.modifiers & bit) !== 0).map(([, sym]) => sym);
      for (const sym of held) link.keyState(sym, true);
      try {
        await link.key(KEYSYMS[msg.key]);
      } finally {
        for (const sym of held.reverse()) link.keyState(sym, false);
        await link.sync();
      }
      return;
    }
    // The picture is the outlined part of the screen, so a place on the picture is a place inside that box.
    const x = this.box.x + msg.x * this.box.width;
    const y = this.box.y + msg.y * this.box.height;
    await link.move(x, y);
    if (msg.type === 'wheel') {
      const turn = (delta: number, forward: number, back: number) => {
        const clicks = Math.min(WHEEL_MAX_CLICKS, Math.ceil(Math.abs(delta) / WHEEL_STEP));
        for (let i = 0; i < clicks; i++) {
          link.buttonState(delta > 0 ? forward : back, true);
          link.buttonState(delta > 0 ? forward : back, false);
        }
      };
      turn(msg.dy, 5, 4);
      turn(msg.dx, 7, 6);
      await link.sync();
      return;
    }
    if (msg.action === 'move') return;
    const button = BUTTONS[msg.button === 'none' ? 'left' : msg.button];
    const down = msg.action === 'down';
    if (!down && this.pressed !== button) return; // a release with no press of ours
    this.pressed = down ? button : null;
    link.buttonState(button, down);
    await link.sync();
  }

  stop(reason: string): Promise<void> {
    return (this.stopping ??= this.shutdown(reason));
  }

  private async shutdown(reason: string): Promise<void> {
    this.ended = true;
    clearTimeout(this.maxTimer);
    clearInterval(this.checkTimer);
    clearInterval(this.frameTimer);
    this.wantControl = false;
    this.endControl();
    this.last = null;
    const link = this.link;
    this.link = null;
    link?.close();
    this.resolveDone(reason);
  }

  private enqueue(step: string, run: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(run).catch((err) => {
      if (!this.ended) this.opts.logger.log('warn', 'live view step failed', { step, error: err instanceof Error ? err.name : 'unknown' });
    });
    return this.queue;
  }

  private refuse(): void {
    this.refused++;
    const now = this.now();
    if (now - this.refusedLoggedAt >= 10_000) {
      this.refusedLoggedAt = now;
      this.opts.logger.log('warn', 'live view refused a message that is not a watch command', { refused: this.refused });
    }
  }
}
