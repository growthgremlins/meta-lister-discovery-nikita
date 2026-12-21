import type { BrowserContext, CDPSession, Page } from 'playwright';
import { WebSocket, type RawData } from 'ws';
import type { Logger } from '../shared/log.js';
import { TokenBucket } from '../shared/rate-limit.js';
import {
  CloudToDeviceControlSchema,
  CloudToDeviceLiveViewSchema,
  ENROLLMENT_INPUT_RATE,
  FACEBOOK_BASE_URL,
  LIVE_VIEW_ID,
  LIVE_VIEW_MAX_FRAME_BYTES,
  LIVE_VIEW_MAX_SECONDS,
  LIVE_VIEW_PROFILES,
  LIVE_VIEW_VERSION,
  LiveViewRequestSchema,
  liveViewStreamPath,
  ENROLLMENT_PING_MS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type DeviceLiveViewMessage,
  type LiveViewInput,
  type LiveViewQuality,
  type LiveViewRequest,
} from '../shared/protocol.js';
import { frontPageOf, keepStorePanelSize, restoreStorePanelViewport, type BrowserSupervisor } from './browser.js';
import { CloudError, type CloudClient } from './cloud-client.js';
import { BUTTON_BITS, KEYS, protocolLoggingOn } from './enrollment.js';
import type { DeviceIdentity } from './identity.js';
import { ScreenViewSession, type ScreenViewSessionOptions } from './live-view-screen.js';

/*
 * Live view, worker side (owner decision D44, task liv-1; docs/ops/LIVE_VIEW.md). An admin watches an account's browser
 * from the dashboard. This module attaches its own CDP session, inside this process, to the tab the account's browser
 * shows (the job's tab while a job runs, the open tab when idle) and sends JPEG pictures of it out. Watch-only: no
 * input exists in this mode. It never launches a closed browser, never opens or brings forward a tab, never takes the
 * account's executor lock, never changes the account's state, and never stores a picture: frames live in memory until
 * they are sent and are never written to disk, logs or evidence. CDP never leaves this process (P03).
 *
 * Take control (D44 part 2, task liv-3): only when the runner passes the control option, only after the cloud's control
 * grant, only for a full view and only while no job runs for the account, the admin's input reaches the tab. It is
 * checked again here with the sign-in viewer's schemas and rate limit and dispatched as the sign-in viewer does.
 * While in control, pictures and input pass only while the tab is on a Facebook page; elsewhere the
 * picture is blank. Nothing typed is logged.
 */

/** Take control as the runner allows it for this account. */
export interface LiveViewControl {
  /** True while a job (or a sign-in) runs for the account: control waits until it is over. */
  isBusy: () => boolean;
  /** Called when control starts (true) and ends (false); the runner claims no job for the account in between. */
  onChange?: (active: boolean) => void;
}

/** The Facebook domain without its leading www., taken from FACEBOOK_BASE_URL (the one live address in src/). */
const CONTROL_DOMAIN = new URL(FACEBOOK_BASE_URL).hostname.replace(/^www\./, '');

/** Whether take control may show and touch this address: https on the Facebook domain or a subdomain (the sign-in origins). */
export function isControlOrigin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '') return false;
  const host = parsed.hostname.toLowerCase();
  return host === CONTROL_DOMAIN || host.endsWith(`.${CONTROL_DOMAIN}`);
}

export interface LiveViewTransport {
  /** False when the picture was dropped (link backed up or picture too big). */
  sendFrame(jpeg: Buffer): boolean;
  sendControl(message: DeviceLiveViewMessage): void;
}

export interface LiveViewSessionOptions {
  accountId: string;
  /** The account's open browser (BrowserSupervisor.openContext). Never one launched for the watch. */
  context: BrowserContext;
  quality: LiveViewQuality;
  transport: LiveViewTransport;
  logger: Logger;
  /** True while the supervisor still has this account's browser open; checked every checkMs. */
  isOpen: () => boolean;
  /** Longest watch; never more than LIVE_VIEW_MAX_SECONDS. */
  maxMs?: number;
  checkMs?: number;
  /** Monotonic clock for the picture rate and the input limit (tests pass a fake one). */
  now?: () => number;
  /** Set only by a runner that allows take control. Without it every control message and all input are refused. */
  control?: LiveViewControl;
}

/** The most watches one worker runs at once (a dashboard grid of thumbnails). Further requests wait for a free slot. */
export const LIVE_VIEW_MAX_SESSIONS = 16;
/** How long one CDP clean-up call may take before the watch gives up on it (a closing browser may never answer). */
const CDP_CLEANUP_MS = 2_000;

const MAX_MS = LIVE_VIEW_MAX_SECONDS * 1000;

const within = async (work: Promise<unknown>, ms: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The tab a job works in (BrowserSupervisor.page() picks the same one), never an extension's own page. Never creates
 * one. With separate listing and inbox tabs (#340): the tab the last job brought to the front.
 */
function watchablePage(context: BrowserContext): Page | null {
  return frontPageOf(context) ?? context.pages().find((p) => !p.isClosed() && !p.url().startsWith('chrome-extension://')) ?? null;
}

/**
 * For the whole-screen view: characters the box's keyboard cannot type go into the account's current tab as text, the
 * way the page view types. Only while that page has the focus, so text meant for the address bar never lands in a page.
 */
async function insertIntoFocusedPage(context: BrowserContext, text: string): Promise<void> {
  const page = watchablePage(context);
  if (!page || !(await page.evaluate('document.hasFocus()'))) return;
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Input.insertText', { text });
  } finally {
    await within(cdp.detach(), CDP_CLEANUP_MS);
  }
}

interface ScreencastFrame {
  data: string;
  sessionId: number;
}

export class LiveViewSession {
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  /** A move to the tab in front is queued (#340): asked for once, not every check. */
  private retargeting = false;
  private currentQuality: LiveViewQuality;
  private casting = false;
  private ended = false;
  private stopping: Promise<void> | null = null;
  /** When the last picture went out (now() units). */
  private lastSentAt = Number.NEGATIVE_INFINITY;
  /** A picture that arrived before its turn: sent when the gap is up (only the newest is kept). */
  private held: Buffer | null = null;
  private heldTimer: NodeJS.Timeout | undefined;
  /** Whether a watchable tab exists. Reported to the cloud only when it changes (start assumes one). */
  private present = true;
  private refused = 0;
  private refusedLoggedAt = Number.NEGATIVE_INFINITY;
  private queue: Promise<void> = Promise.resolve();
  private maxTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  private readonly now: () => number;
  /** Take control: the cloud granted it (wanted), it runs (active), the tab is off the allowed sites (blank). */
  private wantControl = false;
  private controlActive = false;
  private blank = false;
  private busyReported = false;
  private pressed: 'left' | 'middle' | 'right' | null = null;
  private readonly inputBucket: TokenBucket;
  private dropped = 0;
  private resolveDone!: (reason: string) => void;
  /** Resolves with the reason once the watch is over and its CDP session is gone. */
  readonly done: Promise<string>;

  constructor(private readonly opts: LiveViewSessionOptions) {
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

  /** The tab being watched, for tests and diagnostics. */
  get watchedPage(): Page | null {
    return this.page;
  }

  /** How many messages that are not watch commands (input of any kind among them) were dropped. */
  get refusedInput(): number {
    return this.refused;
  }

  /** How much input during take control went over the rate limit and was dropped (never queued). */
  get droppedInput(): number {
    return this.dropped;
  }

  /** Whether the admin's input reaches the tab now. */
  get inControl(): boolean {
    return this.controlActive;
  }

  get stopped(): boolean {
    return this.ended;
  }

  async start(): Promise<void> {
    const { context } = this.opts;
    context.on('close', this.onBrowserClose);
    context.on('page', this.onNewPage);
    this.maxTimer = setTimeout(() => void this.stop('MAX_DURATION'), Math.min(this.opts.maxMs ?? MAX_MS, MAX_MS));
    this.maxTimer.unref?.();
    this.checkTimer = setInterval(() => {
      if (!this.opts.isOpen()) {
        void this.stop('BROWSER_CLOSED');
        return;
      }
      this.followFront();
      this.tryControl();
      if (this.controlActive) this.setBlank(!this.onControlOrigin());
    }, this.opts.checkMs ?? 1_000);
    this.checkTimer.unref?.();
    if (!this.opts.isOpen()) {
      await this.stop('BROWSER_CLOSED');
      return;
    }
    await this.enqueue('attach', () => this.attach());
  }

  /**
   * One message from the cloud, checked here. Anything but a watch command, or (with the control option) a control
   * grant or input during control, is dropped and counted; never logged.
   */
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
      // A viewer who just arrived: restarting makes Chrome send a fresh picture at once.
      return this.enqueue('refresh', () => this.cast());
    }
    return this.enqueue('quality', async () => {
      this.currentQuality = msg.quality;
      if (msg.quality !== 'full' && (this.wantControl || this.controlActive)) {
        // Control needs the full view: a thumbnail drops it.
        this.wantControl = false;
        this.endControl();
        this.sendControlState(false, 'NOT_FULL_VIEW');
      }
      await this.cast();
    });
  }

  private sendControlState(active: boolean, reason?: string): void {
    if (this.ended) return;
    this.opts.transport.sendControl({ type: 'control', active, blank: active && this.blank, ...(reason ? { reason } : {}) });
  }

  /** The cloud's grant (or its end). Control starts at once, or once no job runs for the account. */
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

  /** Starts control when it is wanted and the account is free; while a job runs, says BUSY once and keeps waiting. */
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
    this.blank = !this.onControlOrigin();
    control.onChange?.(true);
    this.sendControlState(true);
  }

  private endControl(): void {
    if (!this.controlActive) return;
    this.controlActive = false;
    this.blank = false;
    this.pressed = null;
    this.opts.control?.onChange?.(false);
  }

  private onControlOrigin(): boolean {
    const page = this.page ?? watchablePage(this.opts.context);
    return page !== null && !page.isClosed() && isControlOrigin(page.url());
  }

  private setBlank(blank: boolean): void {
    if (this.blank === blank || !this.controlActive) return;
    this.blank = blank;
    this.sendControlState(true);
  }

  /** Input during control: limited like the sign-in viewer (over the limit it is dropped, never queued), then sent. */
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

  /** The sign-in viewer's dispatch (src/worker/enrollment.ts), only to a tab on a Facebook page. */
  private async input(msg: LiveViewInput): Promise<void> {
    const cdp = this.cdp;
    const page = this.page;
    if (!cdp || !page || this.ended || !this.controlActive) return;
    const front = frontPageOf(this.opts.context);
    if (front && front !== page) {
      // A job brought the other role tab to the front (#340): nothing goes to the tab left behind. The view moves first.
      if (msg.type === 'mouse' && msg.action === 'up') this.pressed = null;
      this.followFront();
      return;
    }
    if (!isControlOrigin(page.url())) {
      // Nothing reaches a page of any other site. A dropped release lets go of the button here too.
      if (msg.type === 'mouse' && msg.action === 'up') this.pressed = null;
      this.setBlank(true);
      return;
    }
    if (msg.type === 'text') {
      await cdp.send('Input.insertText', { text: msg.text });
      return;
    }
    if (msg.type === 'key') {
      const key = KEYS[msg.key];
      const base = { key: msg.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, modifiers: msg.modifiers };
      if (key.text) await cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: key.text, unmodifiedText: key.text });
      else await cdp.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
      await cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
      return;
    }
    const size = page.viewportSize();
    if (!size) return;
    const x = msg.x * size.width;
    const y = msg.y * size.height;
    if (msg.type === 'wheel') {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: msg.dx, deltaY: msg.dy });
      return;
    }
    if (msg.action === 'move') {
      const button = this.pressed ?? 'none';
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button, buttons: BUTTON_BITS[button] });
      return;
    }
    const button = msg.button === 'none' ? 'left' : msg.button;
    const down = msg.action === 'down';
    this.pressed = down ? button : null;
    await cdp.send('Input.dispatchMouseEvent', {
      type: down ? 'mousePressed' : 'mouseReleased',
      x,
      y,
      button,
      buttons: down ? BUTTON_BITS[button] : 0,
      clickCount: Math.max(1, msg.click_count),
    });
  }

  /** Ends the watch: stops the pictures and detaches CDP. Every call returns the same promise. The tab stays as it is. */
  stop(reason: string): Promise<void> {
    return (this.stopping ??= this.shutdown(reason));
  }

  private async shutdown(reason: string): Promise<void> {
    this.ended = true; // before the first await, so nothing new starts
    clearTimeout(this.maxTimer);
    clearInterval(this.checkTimer);
    clearTimeout(this.heldTimer);
    this.held = null;
    this.opts.context.off('close', this.onBrowserClose);
    this.opts.context.off('page', this.onNewPage);
    this.wantControl = false;
    this.endControl();
    await this.release();
    this.resolveDone(reason);
  }

  /** Detaches from the current tab (if any). The tab itself is never touched. */
  private async release(): Promise<void> {
    const { cdp, page } = this;
    this.cdp = null;
    this.page = null;
    this.casting = false;
    page?.off('close', this.onPageClose);
    if (cdp) {
      await within(cdp.send('Page.stopScreencast'), CDP_CLEANUP_MS);
      await within(cdp.detach(), CDP_CLEANUP_MS);
    }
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
      // The count only: what the message said is never logged.
      this.opts.logger.log('warn', 'live view refused a message that is not a watch command', { refused: this.refused });
    }
  }

  private sendPresent(present: boolean): void {
    if (this.present === present || this.ended) return;
    this.present = present;
    this.opts.transport.sendControl({ type: 'page', present });
  }

  /** Watches the account's current tab; with none, waits for one (onNewPage). Opens nothing. */
  private async attach(): Promise<void> {
    if (this.ended || this.page) return;
    const page = watchablePage(this.opts.context);
    if (!page) {
      this.sendPresent(false);
      return;
    }
    const cdp = await this.opts.context.newCDPSession(page);
    if (this.ended || page.isClosed()) {
      await within(cdp.detach(), CDP_CLEANUP_MS);
      if (!this.ended) await this.attach();
      return;
    }
    this.page = page;
    this.cdp = cdp;
    page.on('close', this.onPageClose);
    cdp.on('Page.screencastFrame', (frame: ScreencastFrame) => this.onFrame(cdp, frame));
    await cdp.send('Page.enable');
    await this.cast();
    this.sendPresent(true);
  }

  /** (Re)starts the screencast at the current quality. Never brings the tab forward: the job's tab is left as it is. */
  private async cast(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || this.ended) return;
    const profile = LIVE_VIEW_PROFILES[this.currentQuality];
    if (this.casting) await cdp.send('Page.stopScreencast').catch(() => undefined);
    this.casting = true;
    this.lastSentAt = Number.NEGATIVE_INFINITY;
    clearTimeout(this.heldTimer);
    this.held = null;
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: profile.jpegQuality,
      maxWidth: profile.maxWidth,
      maxHeight: profile.maxHeight,
      everyNthFrame: 1,
    });
  }

  private onFrame(cdp: CDPSession, frame: ScreencastFrame): void {
    if (this.ended || cdp !== this.cdp) return;
    const interval = LIVE_VIEW_PROFILES[this.currentQuality].minIntervalMs;
    if (this.casting) {
      const jpeg = Buffer.from(frame.data, 'base64');
      const since = this.now() - this.lastSentAt;
      if (since >= interval) this.emitFrame(jpeg);
      else this.hold(jpeg, interval - since);
    }
    // Chrome sends the next picture only after this acknowledgement, so holding it back sets the picture rate.
    const wait = Math.max(0, interval - (this.now() - this.lastSentAt));
    const timer = setTimeout(() => {
      if (cdp === this.cdp) cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
    }, wait);
    timer.unref?.();
  }

  /**
   * Straight to the transport: in memory only, never written anywhere. Too big a picture is dropped, and so is, during
   * take control, a picture of any site but a Facebook page (the viewer sees a blank).
   */
  private emitFrame(jpeg: Buffer): void {
    this.lastSentAt = this.now();
    if (this.controlActive) {
      const allowed = this.onControlOrigin();
      this.setBlank(!allowed);
      if (!allowed) return;
    }
    if (jpeg.length <= LIVE_VIEW_MAX_FRAME_BYTES) this.opts.transport.sendFrame(jpeg);
  }

  private hold(jpeg: Buffer, waitMs: number): void {
    this.held = jpeg;
    if (this.heldTimer) return;
    this.heldTimer = setTimeout(() => {
      this.heldTimer = undefined;
      const held = this.held;
      this.held = null;
      if (held && !this.ended && this.casting) this.emitFrame(held);
    }, waitMs);
    this.heldTimer.unref?.();
  }

  private readonly onBrowserClose = (): void => {
    void this.stop('BROWSER_CLOSED');
  };

  /** The watched tab closed (the job closed it, or the browser is going): follow whichever tab is current now. */
  private readonly onPageClose = (): void => {
    if (this.ended) return;
    void this.enqueue('retarget', async () => {
      await this.release();
      if (!this.ended && this.opts.isOpen()) await this.attach();
    });
  };

  /**
   * Separate tabs (#340): a job brought the account's other role tab to the front. The view moves there, and take
   * control input with it (review, PR #341). Checked every checkMs and before each input. Never brings a tab forward.
   */
  private followFront(): void {
    if (this.ended || this.retargeting || !this.page) return;
    const front = frontPageOf(this.opts.context);
    if (!front || front === this.page) return;
    this.retargeting = true;
    void this.enqueue('retarget', async () => {
      try {
        await this.release();
        if (!this.ended && this.opts.isOpen()) await this.attach();
      } finally {
        this.retargeting = false;
      }
    });
  }

  private readonly onNewPage = (): void => {
    if (this.ended || this.page) return;
    void this.enqueue('attach', () => this.attach());
  };
}

// -------------------------------------------------------------------------------------------------------------------
// The outbound stream for one watch.
// -------------------------------------------------------------------------------------------------------------------

const STREAM_BUFFER_LIMIT = 1024 * 1024;
const CLOUD_MESSAGE_LIMIT = 64 * 1024;

/** What runLiveView needs: no journal, no executor, nothing that can launch a browser or run a job. */
export interface LiveViewDeps {
  identity: Pick<DeviceIdentity, 'cloud_url'>;
  client: Pick<CloudClient, 'bearerToken'>;
  browsers: Pick<BrowserSupervisor, 'state' | 'openContext'> & Partial<Pick<BrowserSupervisor, 'screenFor' | 'panelUrl'>>;
  logger: Logger;
}

export interface LiveViewRunOptions {
  /** The account is assigned to this device (the runner answers from the last heartbeat). */
  assigned: boolean;
  env?: NodeJS.ProcessEnv;
  pingMs?: number;
  /** Take control as the runner allows it (task liv-3). Without it the watch is watch-only. */
  control?: LiveViewControl;
  /** For tests of the whole-screen view: how its session reaches the display and makes a picture. */
  screen?: Pick<ScreenViewSessionOptions, 'connect' | 'encode'>;
}

function streamUrl(cloudUrl: string, viewId: string): URL {
  const url = new URL(liveViewStreamPath(viewId), cloudUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

function parseJson(data: RawData): unknown {
  try {
    const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Outbound only: the dealership never opens a port for us (blueprint N01). */
async function openStream(deps: LiveViewDeps, viewId: string, refresh: boolean): Promise<WebSocket> {
  const token = await deps.client.bearerToken(refresh);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(streamUrl(deps.identity.cloud_url, viewId), {
      headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
      handshakeTimeout: 15_000,
      maxPayload: CLOUD_MESSAGE_LIMIT,
    });
    socket.on('error', (err) => reject(err)); // also keeps later socket errors from crashing the worker
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new CloudError(res.statusCode ?? 0, 'STREAM_REFUSED'));
      socket.terminate();
    });
    socket.once('open', () => resolve(socket));
  });
}

/** Why this watch may not run, or null. Checked after the stream is open, so the cloud hears the reason. */
function refusal(request: unknown, signal: AbortSignal, opts: LiveViewRunOptions): string | null {
  if (signal.aborted) return 'WORKER_STOPPING';
  const parsed = LiveViewRequestSchema.safeParse(request);
  if (!parsed.success || parsed.data.live_view_version !== LIVE_VIEW_VERSION) return 'UNSUPPORTED';
  if (!opts.assigned) return 'NOT_ASSIGNED';
  // Playwright's protocol log would print every CDP message, and the pictures travel in them.
  if (protocolLoggingOn(opts.env ?? process.env)) return 'DEBUG_LOGGING_ON';
  return null;
}

/**
 * Issue #438: take control with the Store's side panel at its own size for as long as control lasts. The panel is laid
 * out for the 1280 px launch viewport and cut off on the right; a job never runs while an admin is in control, so only
 * then is the override taken off (keepStorePanelSize). When control ends, however it ends, the launch viewport is put
 * back first (restoreStorePanelViewport) and only then does the runner hear of it: it claims no job for the account,
 * and grants no new control, until the panel is as jobs have always met it. A watch without control changes nothing.
 */
function withPanelSize(
  control: LiveViewControl,
  context: BrowserContext,
  panelUrl: string,
  logger: Logger,
  accountId: string,
): { control: LiveViewControl; settled: () => Promise<void> } {
  let stop: (() => Promise<void>) | null = null;
  let puttingBack: Promise<void> | null = null;
  return {
    control: {
      isBusy: () => puttingBack !== null || control.isBusy(),
      onChange: (active) => {
        if (active) {
          stop = keepStorePanelSize(context, panelUrl);
          control.onChange?.(true);
          return;
        }
        const stopNow = stop;
        stop = null;
        if (!stopNow) {
          control.onChange?.(false);
          return;
        }
        puttingBack = (async () => {
          try {
            await stopNow();
            await restoreStorePanelViewport(context, panelUrl, { logger, accountId });
          } catch (err) {
            logger.log('warn', 'store panel: the launch viewport could not be put back', { account_id: accountId, error: err instanceof Error ? err.name : 'unknown' });
          } finally {
            puttingBack = null;
            control.onChange?.(false);
          }
        })();
      },
    },
    settled: () => puttingBack ?? Promise.resolve(),
  };
}

/**
 * Runs one watch to its end and resolves with why it ended: connect the outbound stream, answer STOPPED for a closed
 * browser (never opening it), else cast the account's current tab until the viewer leaves, the cloud ends it, the
 * browser closes, 30 minutes pass or the worker stops. Runs beside jobs and sign-ins, never instead of them.
 */
export async function runLiveView(deps: LiveViewDeps, request: LiveViewRequest, signal: AbortSignal, opts: LiveViewRunOptions): Promise<string> {
  const viewId: unknown = (request as { view_id?: unknown } | null)?.view_id;
  if (typeof viewId !== 'string' || !LIVE_VIEW_ID.test(viewId)) {
    deps.logger.log('warn', 'live view request refused', { reason: 'INVALID_REQUEST' });
    return 'INVALID_REQUEST';
  }
  const accountId = typeof request.account_id === 'string' ? request.account_id.slice(0, 64) : 'unknown';
  const log = deps.logger.child({ view_id: viewId, account_id: accountId });
  let socket: WebSocket;
  try {
    try {
      socket = await openStream(deps, viewId, false);
    } catch (err) {
      if (!(err instanceof CloudError && err.status === 401)) throw err;
      socket = await openStream(deps, viewId, true); // the token ran out: sign in again, once
    }
  } catch (err) {
    log.log('warn', 'live view stream could not open', { error: err instanceof CloudError ? err.code : err instanceof Error ? err.name : 'unknown' });
    return 'STREAM_REFUSED';
  }
  const transport: LiveViewTransport = {
    sendFrame: (jpeg) => {
      if (jpeg.length > LIVE_VIEW_MAX_FRAME_BYTES || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > STREAM_BUFFER_LIMIT) return false;
      socket.send(jpeg, { binary: true });
      return true;
    },
    sendControl: (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
  };
  let session: LiveViewSession | ScreenViewSession | null = null;
  let panelSettled: () => Promise<void> = async () => undefined;
  const closed =new Promise<string>((resolve) => socket.once('close', () => resolve('STREAM_CLOSED')));
  let answered = true;
  socket.on('pong', () => {
    answered = true;
  });
  const pinger = setInterval(() => {
    if (!answered) {
      socket.terminate();
      return;
    }
    answered = false;
    try {
      socket.ping();
    } catch {
      socket.terminate();
    }
  }, opts.pingMs ?? ENROLLMENT_PING_MS);
  pinger.unref();
  socket.on('message', (data: RawData, isBinary: boolean) => {
    if (isBinary) return; // the cloud sends no pictures
    void session?.handle(parseJson(data));
  });
  const onAbort = () => void session?.stop('WORKER_STOPPING');
  signal.addEventListener('abort', onAbort, { once: true });
  let reason = 'DONE';
  try {
    const refused = refusal(request, signal, opts);
    if (refused) {
      transport.sendControl({ type: 'failed', reason: refused });
      log.log('info', 'live view refused', { reason: refused });
      return refused;
    }
    // Never browsers.context() or page(): those launch a closed browser. A closed one is reported closed.
    const context = deps.browsers.state(accountId) === 'RUNNING' ? deps.browsers.openContext(accountId) : null;
    if (!context) {
      transport.sendControl({ type: 'stopped' });
      log.log('info', 'live view: browser stopped, not launched');
      return 'BROWSER_STOPPED';
    }
    // Issue #438: with the Store extension, the side panel has its own size while this viewer is in control.
    const panelUrl = opts.control ? (deps.browsers.panelUrl?.() ?? null) : null;
    const panel = opts.control && panelUrl ? withPanelSize(opts.control, context, panelUrl, log, accountId) : null;
    if (panel) panelSettled = panel.settled;
    const control = panel?.control ?? opts.control;
    const common = {
      accountId,
      quality: request.quality,
      transport,
      logger: log,
      isOpen: () => deps.browsers.state(accountId) === 'RUNNING' && deps.browsers.openContext(accountId) === context,
      maxMs: Math.min((request.max_seconds ?? LIVE_VIEW_MAX_SECONDS) * 1000, LIVE_VIEW_MAX_SECONDS * 1000),
      ...(control ? { control } : {}),
    };
    let surface = 'page';
    if (request.surface === 'screen' && deps.browsers.screenFor) {
      // The whole screen, when this account's browser has a display of its own. A headless browser has none, and a
      // display that cannot be read is no reason to show nothing: both fall back to the page.
      let whole: ScreenViewSession | null = null;
      try {
        whole = new ScreenViewSession({ ...common, screen: deps.browsers.screenFor(accountId), insertText: (text) => insertIntoFocusedPage(context, text), ...opts.screen });
        await whole.start();
        session = whole;
        surface = 'screen';
      } catch (err) {
        await whole?.stop('BROWSER_ERROR');
        log.log('warn', 'live view: the screen cannot be read, showing the page', { error: err instanceof Error ? err.name : 'unknown' });
      }
    }
    try {
      if (!session) {
        session = new LiveViewSession({ ...common, context });
        await session.start();
      }
    } catch (err) {
      transport.sendControl({ type: 'failed', reason: 'BROWSER_ERROR' });
      log.log('warn', 'live view could not start', { error: err instanceof Error ? err.name : 'unknown' });
      return 'BROWSER_ERROR';
    }
    if (!session.stopped) transport.sendControl({ type: 'ready', quality: session.quality });
    log.log('info', 'live view open', { quality: session.quality, surface });
    reason = await Promise.race([session.done, closed]);
    if (signal.aborted && reason !== 'WORKER_STOPPING') reason = 'WORKER_STOPPING';
    await session.stop(reason);
    transport.sendControl({ type: 'ended', reason });
    log.log('info', 'live view over', { reason });
    return reason;
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearInterval(pinger);
    await session?.stop(reason);
    // However the watch ended, the panel's launch viewport is back before the runner may claim a job for the account.
    await panelSettled();
    socket.close(1000);
  }
}
