import type { BrowserContext, CDPSession, Frame, Page, Request, Route } from 'playwright';
import { WebSocket, type RawData } from 'ws';
import type { Logger } from '../shared/log.js';
import {
  CloudToDeviceSchema,
  ENROLLMENT_INPUT_RATE,
  ENROLLMENT_MAX_FRAME_BYTES,
  ENROLLMENT_PING_MS,
  EXTENSION_ACTIVATION_SETTING,
  extensionActivationSetting,
  extensionActivationUrlProblem,
  facebookAddressProblem,
  facebookSignInEnabled,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type AccountTarget,
  type DeviceEnrollmentMessage,
  type EnrollmentKey,
  type EnrollmentRequest,
  type SessionState,
  type ViewerInput,
  signInPathFor,
} from '../shared/protocol.js';
import { TokenBucket } from '../shared/rate-limit.js';
import { testmarketAddressProblem } from '../shared/test-hosts.js';
import { facebookScreenShown } from './adapters/facebook.js';
import { adapterFor as defaultAdapterFor, GateNotPassedError, signInOriginsFor } from './adapters/registry.js';
import type { MarketplaceAdapter } from './adapters/types.js';
import { CloudError } from './cloud-client.js';
import type { ExecutorDeps } from './executor.js';
import { ProfileOwnershipError } from './profile_guard.js';

/*
 * Remote sign-in, worker side (acceptance gate B, owner decision D06). The salesperson signs in to their OWN assigned
 * browser profile from the dashboard. This module opens one extra tab in the account's persistent browser, attaches a
 * CDP session to it inside this process, sends JPEG pictures of it out, and turns a small checked set of viewer events
 * into real mouse and keyboard input. CDP never leaves this process. Product code never types, stores or logs what the
 * salesperson types: it only forwards their own keystrokes to their own browser.
 */

export interface EnrollmentTransport {
  /** False when the picture was dropped (link backed up or picture too big). */
  sendFrame(jpeg: Buffer): boolean;
  sendControl(message: DeviceEnrollmentMessage): void;
}

export interface EnrollmentLimits {
  idleMs: number;
  maxMs: number;
  maxFps: number;
  inputPerSecond: number;
  inputBurst: number;
  /** The extension page's two navigation kinds (sgn-4). Absent: ENROLLMENT_NAVIGATION_RATE. */
  navigationPerSecond?: number;
  navigationBurst?: number;
}

/**
 * "Open the Dreidas extension" and "Back to Facebook sign-in" (sgn-4): each is a full page load in the salesperson's
 * own account, so they have their own small budget, like "I'm signed in", instead of the typing budget. The cloud
 * relay applies the same numbers; over budget is dropped, never queued.
 */
export const ENROLLMENT_NAVIGATION_RATE = { perSecond: 0.5, burst: 1 } as const;

export const DEFAULT_LIMITS: Omit<EnrollmentLimits, 'idleMs' | 'maxMs'> = {
  maxFps: 8,
  inputPerSecond: ENROLLMENT_INPUT_RATE.perSecond,
  inputBurst: ENROLLMENT_INPUT_RATE.burst,
};

/**
 * Where sign-in starts (shared with the cloud, which refuses the same platforms first). Every other platform is an
 * unpassed external gate. Facebook has a sign-in path only when this worker's own setting is on (facebookSignIn, read
 * from META_LISTER_FACEBOOK_SIGN_IN by runEnrollment), and then only at FACEBOOK_BASE_URL.
 */
export function signInUrl(account: AccountTarget, opts: { facebookSignIn?: boolean } = {}): string {
  const path = signInPathFor(account.platform, { facebookSignIn: opts.facebookSignIn === true });
  if (path === null) throw new GateNotPassedError(account.platform);
  if (!account.platform_base_url) throw new Error('account has no platform_base_url');
  if (account.platform === 'facebook_marketplace') {
    if (facebookAddressProblem(account.platform_base_url)) throw new GateNotPassedError(account.platform);
  } else if (testmarketAddressProblem(account.platform_base_url)) {
    // Never open a testmarket sign-in page outside our own test app: the cloud refuses such accounts too, this guards old rows.
    throw new GateNotPassedError(account.platform);
  }
  return new URL(path, account.platform_base_url).toString();
}

/** CDP key data for the allowed special keys. Enter carries "\r" so it submits forms like a real key press. */
export const KEYS: Readonly<Record<EnrollmentKey, { code: string; keyCode: number; text?: string }>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};
export const BUTTON_BITS = { none: 0, left: 1, right: 2, middle: 4 } as const;
type Button = 'left' | 'middle' | 'right';

const noPhotos = () => Promise.reject(new Error('no photos during sign-in'));
/** The sign-in tab's pictures: one setting, used when a viewer arrives and when a hidden screen is shown again. */
const SCREENCAST = { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 } as const;
/** How long a session check waits for the cloud's "end" after reporting before it ends by itself. */
const CHECK_END_WAIT_MS = 15_000;

/**
 * Passkeys in the sign-in tab (task sgn-7). A site that asks for a passkey makes Chrome open its own passkey window
 * (or a QR code for a phone). That window is not part of the page, so the viewer never sees it, and a phone passkey
 * cannot reach the box anyway (it needs Bluetooth next to the browser; the VM has none). Measured on the G10 on
 * 2026-11-30: Facebook's "Use face scan, fingerprint or screen lock" step spun until the salesperson gave up.
 *
 * So the tab gets Chrome's own virtual passkey device, which holds no passkey and never verifies the user. With it,
 * Chrome shows no window and answers every passkey request in this tab at once with NotAllowedError: signing in with
 * a passkey, and creating one (so no dead passkey is left on the person's account). Measured with Chromium 156,
 * headless and headed: about 2 ms for each, against 24 to 90 s without it. The site then offers its other ways
 * (password, code, approval on the phone), which the salesperson completes in the picture as usual. Nothing about the
 * page or the browser's identity is changed: this is the same answer a computer without a passkey gives.
 */
export const PASSKEY_REFUSER = {
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: false,
  automaticPresenceSimulation: true,
} as const;

/** Turns on PASSKEY_REFUSER for one tab. It stays for the tab's life, across its navigations. */
export async function refusePasskeys(cdp: CDPSession): Promise<void> {
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: PASSKEY_REFUSER });
}

function isMainFrame(request: Request): boolean {
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return false; // a service worker's request has no frame: not a navigation of a tab
  }
}

/**
 * May the sign-in tab show this address at the top level? The sign-in site's own origins, Chrome's own error page,
 * and (task sgn-3) the one configured extension activation page, compared as the whole address, character for
 * character: another page of that extension, another extension, a query, a fragment or any chrome:// page is not it.
 */
export function signInPageAllowed(url: string, origins: ReadonlySet<string>, activationUrl: string | null): boolean {
  if (url.startsWith('chrome-error://')) return true; // Chrome's own "site can't be reached" page shows no other site
  if (activationUrl !== null && url === activationUrl) return true;
  try {
    return origins.has(new URL(url).origin);
  } catch {
    return false;
  }
}

export class EnrollmentSession {
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private readonly startUrl: string;
  /** The exact origins the sign-in tab may show at the top level (signInOriginsFor). */
  private readonly origins: ReadonlySet<string>;
  private readonly checkOnly: boolean;
  /** The one extension activation page this sign-in may open (sgn-3), or null when the feature is off. */
  private readonly activationUrl: string | null;
  /** Pages this session opened itself. Any other page opened in the profile meanwhile is closed. */
  private readonly own = new Set<Page>();
  /** Settles once every page this session asked for exists, so a new page is judged only after that. */
  private opening: Promise<unknown> = Promise.resolve();
  private watching = false;
  private readonly bucket: TokenBucket;
  /** The two extension page navigation kinds only (sgn-4); typing and clicks use `bucket`. */
  private readonly navBucket: TokenBucket;
  /** True from the moment a navigation is queued until its page load has settled. Further ones are dropped. */
  private navigationPending = false;
  private navDropLoggedAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  private stopping: Promise<void> | null = null;
  private timedOut = false;
  /** A viewer is watching. While the screen is hidden (#493) Chrome takes no pictures even so. */
  private casting = false;
  /**
   * The show-list (#493): may the viewer see a picture of the sign-in tab on this address? Null shows every allowed
   * page (testmarket, which never hides). Facebook: only its sign-in and security-check pages (facebookScreenShown).
   */
  private readonly showList: ((url: string) => boolean) | null;
  /**
   * True while the sign-in tab is on a page off the show-list: Chrome takes no pictures, none is sent, and input and
   * the two navigation kinds are ignored. Set before the hidden page is even requested (guardHops).
   */
  private hidden = false;
  /**
   * True from the moment the sign-in tab is seen on a page off the site until it is back on a shown page, that page
   * has loaded and Chrome has answered one more stop of the pictures (#496, showAgain). No picture is sent and no
   * input is taken meanwhile, whatever address the tab has: a picture Chrome took of the other page can arrive after
   * the tab's address is the site's again.
   */
  private away = false;
  /** Set when "I'm signed in" found no sign-in: the current page is shown again until the tab moves. */
  private revealed = false;
  /** Counts hides, shows and leaves, so a show still waiting for its page to load is dropped once the tab has moved on. */
  private screenGen = 0;
  /** True from the moment an "I'm signed in" check is queued until it has reported. Further presses are dropped. */
  private checkPending = false;
  private lastState: SessionState | null = null;
  private loads = 0;
  private blocked = 0;
  private pressed: Button | null = null;
  private lastFrameAt = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private maxTimer: NodeJS.Timeout | undefined;
  private endTimer: NodeJS.Timeout | undefined;
  private resolveDone!: (reason: string) => void;
  /** Resolves with the reason once the session is over and its tab is closed. */
  readonly done: Promise<string>;

  constructor(
    private readonly opts: {
      context: BrowserContext;
      account: AccountTarget;
      adapter: MarketplaceAdapter;
      transport: EnrollmentTransport;
      limits: EnrollmentLimits;
      logger: Logger;
      /** This worker's Facebook sign-in setting (META_LISTER_FACEBOOK_SIGN_IN=enabled). Off: Facebook is refused. */
      facebookSignIn?: boolean;
      /**
       * This worker's checked META_LISTER_EXTENSION_ACTIVATION_URL (sgn-3). Used only for a Facebook sign-in, and only
       * when well formed; otherwise the feature is off and the page stays blocked like any other.
       */
      extensionActivationUrl?: string | null;
      /** "session_check": no sign-in tab, no pictures, no input; runCheck() looks once and reports. */
      mode?: 'sign_in' | 'session_check';
    },
  ) {
    this.startUrl = signInUrl(opts.account, { facebookSignIn: opts.facebookSignIn === true });
    this.origins = new Set(signInOriginsFor(opts.account.platform, this.startUrl));
    this.checkOnly = opts.mode === 'session_check';
    const activation = opts.extensionActivationUrl ?? null;
    this.activationUrl =
      activation !== null && !this.checkOnly && opts.account.platform === 'facebook_marketplace' && extensionActivationUrlProblem(activation) === null
        ? activation
        : null;
    this.showList = opts.account.platform === 'facebook_marketplace' && !this.checkOnly ? facebookScreenShown : null;
    this.bucket = new TokenBucket(opts.limits.inputPerSecond, opts.limits.inputBurst);
    this.navBucket = new TokenBucket(
      opts.limits.navigationPerSecond ?? ENROLLMENT_NAVIGATION_RATE.perSecond,
      opts.limits.navigationBurst ?? ENROLLMENT_NAVIGATION_RATE.burst,
    );
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  /** The sign-in tab, for tests and diagnostics. Null before start and after stop. */
  get currentPage(): Page | null {
    return this.page;
  }

  /** True when this sign-in may open the extension activation page (sgn-3). */
  get extensionActivation(): boolean {
    return this.activationUrl !== null;
  }

  /** The last session check's answer (LOGGED_IN when the sign-in completed), or null before any check ran. */
  get lastSessionState(): SessionState | null {
    return this.lastState;
  }

  /** Opens the sign-in tab behind the navigation guard. Pictures start when a viewer is watching. */
  async start(): Promise<void> {
    const { context, limits } = this.opts;
    if (this.checkOnly) throw new Error('a session check has no sign-in tab: use runCheck()');
    this.watchPages();
    const page = await this.openOwnPage();
    if (this.stopped) {
      await page.close().catch(() => undefined);
      return;
    }
    this.page = page;
    page.on('framenavigated', this.guardNavigation);
    page.on('load', this.countLoad);
    await this.guard(page);
    const cdp = await context.newCDPSession(page);
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', this.onFrame);
    await cdp.send('Page.enable');
    // Without it a passkey request waits on a window the viewer cannot see. If Chrome refuses, sign-in still runs.
    await refusePasskeys(cdp).catch((err: unknown) =>
      this.opts.logger.log('warn', 'passkey refusal not set', { error: err instanceof Error ? err.name : 'unknown' }),
    );
    await this.guardHops(cdp, this.beforeTopDocument);
    await page.goto(this.startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    this.armIdle();
    this.maxTimer = setTimeout(() => void this.timeout(), limits.maxMs);
    this.maxTimer.unref();
    if (this.stopped) await page.close().catch(() => undefined);
  }

  /** One message from the cloud, checked again here. Applied strictly in order; never logged. */
  handle(raw: unknown): Promise<void> {
    const parsed = CloudToDeviceSchema.safeParse(raw);
    if (!parsed.success || this.stopped) return this.queue;
    const msg = parsed.data;
    if (msg.type === 'end') return this.stop(`ENDED_${msg.state}`);
    if (this.checkOnly) return this.queue; // a session check takes no input and has no viewer
    if (msg.type === 'viewer') return this.enqueue('viewer', () => this.setViewer(msg.connected));
    if (this.timedOut) return this.queue;
    this.armIdle();
    if (msg.type === 'finish') {
      // One check at a time: each costs a page load in the salesperson's account, so presses are dropped, never queued.
      if (this.checkPending) return this.queue;
      this.checkPending = true;
      return this.enqueue('check', () => this.check('finish'));
    }
    if (msg.type === 'open_activation' || msg.type === 'back_to_sign_in') {
      // Feature off: refused, the tab never moves. On: the only targets are this worker's own two addresses.
      if (this.activationUrl === null) return this.queue;
      // A hidden screen (#493) shows no buttons for them; one that arrives anyway is dropped, budget untouched.
      if (this.hidden) return this.queue;
      // Each is a page load in the salesperson's account: one at a time, on its own small budget, dropped and never
      // queued, so fast repeated clicks cannot pile up loads or wipe a half-typed key.
      if (this.navigationPending) return this.dropNavigation(msg.type, 'pending');
      if (!this.navBucket.take()) return this.dropNavigation(msg.type, 'over_budget');
      this.navigationPending = true;
      const target = msg.type === 'open_activation' ? this.activationUrl : this.startUrl;
      return this.enqueue('navigate', () => this.navigate(target));
    }
    if (!this.bucket.take()) return this.queue;
    return this.enqueue('input', () => this.input(msg));
  }

  /**
   * Ends the session: stops the pictures, detaches CDP and closes the sign-in tab. Every call returns the same promise,
   * so whoever waits for it (runEnrollment's clean-up, a test) knows the tab is really closed.
   */
  stop(reason: string): Promise<void> {
    return (this.stopping ??= this.shutdown(reason));
  }

  private async shutdown(reason: string): Promise<void> {
    this.stopped = true; // runs before the first await, so handle() refuses new work at once
    clearTimeout(this.idleTimer);
    clearTimeout(this.maxTimer);
    clearTimeout(this.endTimer);
    if (this.watching) this.opts.context.off('page', this.closeStray);
    const { cdp, page } = this;
    this.cdp = null;
    this.page = null;
    this.casting = false;
    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
    await page?.close().catch(() => undefined);
    this.resolveDone(reason);
  }

  private enqueue(step: string, run: () => Promise<void>): Promise<void> {
    // The step name only: what the viewer typed or clicked is never logged.
    this.queue = this.queue.then(run).catch(() => this.opts.logger.log('warn', 'sign-in step failed', { step }));
    return this.queue;
  }

  private watchPages(): void {
    if (this.watching) return;
    this.watching = true;
    this.opts.context.on('page', this.closeStray);
  }

  /** A page this session asked for. Registered before closeStray judges it. */
  private async openOwnPage(): Promise<Page> {
    const opened = this.opts.context.newPage();
    this.opening = Promise.all([this.opening, opened.catch(() => undefined)]);
    const page = await opened;
    this.own.add(page);
    return page;
  }

  /**
   * Top-level navigation to any origin outside the list is cancelled in this page before it leaves the browser. This
   * guard sees the first request of a move only: Playwright lets a server redirect's next hop through by itself, so
   * the hops are held by guardHops.
   */
  private async guard(page: Page): Promise<void> {
    await page.route((url) => !this.origins.has(url.origin), this.guardRequest);
  }

  /**
   * Holds every document request of this tab inside Chrome itself, each server-redirect hop included, and fails a
   * top-level one for any origin outside the list before it leaves the browser. So a same-site address that redirects
   * to another site stops at the redirect: the other site is never asked and the tab stays where it was.
   */
  private async guardHops(cdp: CDPSession, beforeTop?: (url: string) => Promise<void>): Promise<void> {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const top = frameTree.frame.id; // the tab's own frame keeps this id when it moves to another page and back (tested)
    cdp.on('Fetch.requestPaused', (event) => {
      const isTop = event.frameId === top;
      const stop = isTop && !this.allowed(event.request.url);
      if (stop) {
        this.blocked++;
        this.sendPage();
      }
      // The sign-in tab's own allowed moves wait for beforeTop (#493), which hides the screen before a page off the
      // show-list is requested: so Chrome has stopped taking pictures before that page can paint.
      const answer = stop
        ? cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' })
        : (isTop && beforeTop ? beforeTop(event.request.url).catch(() => undefined) : Promise.resolve()).then(() =>
            cdp.send('Fetch.continueRequest', { requestId: event.requestId }),
          );
      answer.catch(() => undefined); // the tab may be closing
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
  }

  /**
   * Any page that opens in this profile while the session runs and that the session did not open itself is closed at
   * once: popups, window.open, target=_blank with noopener, a middle click, another program's new tab. The salesperson
   * works in one tab only.
   */
  private readonly closeStray = (page: Page): void => {
    void this.opening
      .then(async () => {
        if (this.own.has(page)) return;
        this.blocked++;
        this.sendPage();
        await page.close();
      })
      .catch(() => undefined);
  };

  /**
   * Top-level navigation to any other origin is cancelled before it leaves the browser; the tab stays where it was.
   * Pictures, scripts and other sub-resources are not this guard's business and pass on to the next handler.
   */
  private readonly guardRequest = async (route: Route, request: Request): Promise<void> => {
    if (request.isNavigationRequest() && isMainFrame(request)) {
      this.blocked++;
      this.sendPage();
      await route.abort('aborted').catch(() => undefined);
      return;
    }
    await route.fallback().catch(() => undefined);
  };

  /**
   * Backstop for navigations that never reach the network (about:blank, data: and the like): back to sign-in. Until
   * the tab is back, the viewer gets no picture of it and nothing they send reaches it (onFrame, input).
   */
  private readonly guardNavigation = (frame: Frame): void => {
    const page = this.page;
    if (this.stopped || !page || frame !== page.mainFrame()) return;
    this.revealed = false; // #493: any move of the tab ends a reveal
    if (this.allowed(frame.url())) {
      // #493: a page off the show-list that no request announced (a move within the page, the back-forward cache) is
      // hidden here; a sign-in or security-check page is shown again once it has loaded.
      if (!this.shows(frame.url())) void this.hide();
      else if (this.hidden || this.away) void this.showAgain();
      return;
    }
    this.blocked++;
    this.sendPage();
    void this.leave();
    void page.goto(this.startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
  };

  private allowed(url: string): boolean {
    return signInPageAllowed(url, this.origins, this.activationUrl);
  }

  /**
   * Moves the sign-in tab to the activation page or back to sign-in (sgn-3). Chrome's request hooks (page.route,
   * Fetch) never see a chrome-extension:// page load, so any other extension page is stopped by guardNavigation,
   * and onFrame and input() ignore it until the tab is back.
   */
  private async navigate(target: string): Promise<void> {
    try {
      const page = this.page;
      if (this.stopped || !page || this.hidden) return; // hidden meanwhile (#493): the tab stays where it is
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } finally {
      this.navigationPending = false;
    }
  }

  /** A dropped navigation (sgn-4). The log line names the kind and the reason only, never an address; at most one a second. */
  private dropNavigation(kind: 'open_activation' | 'back_to_sign_in', reason: 'pending' | 'over_budget'): Promise<void> {
    const now = Date.now();
    if (now - this.navDropLoggedAt >= 1000) {
      this.navDropLoggedAt = now;
      this.opts.logger.log('info', 'sign-in navigation dropped', { kind, reason });
    }
    return this.queue;
  }

  private readonly countLoad = (): void => {
    this.loads++;
    this.sendPage();
  };

  private sendPage(): void {
    if (!this.stopped && !this.checkOnly) this.opts.transport.sendControl({ type: 'page', loads: this.loads, blocked: this.blocked });
  }

  /** True while the sign-in tab shows the allowed site (or Chrome's own error page), and only then. */
  private showsAllowedSite(): boolean {
    const page = this.page;
    return page !== null && this.allowed(page.url());
  }

  /**
   * May the viewer see the sign-in tab on this allowed address (#493)? Every page without a show-list (testmarket);
   * for Facebook the sign-in and security-check pages, the extension activation page (sgn-3: the worker's own page,
   * and the way back from it must stay usable), and the current page after a check that found no sign-in.
   */
  private shows(url: string): boolean {
    return this.showList === null || this.revealed || this.listed(url);
  }

  /** On the show-list itself: a sign-in or security-check page, or the extension activation page. */
  private listed(url: string): boolean {
    return this.showList !== null && (this.showList(url) || url === this.activationUrl);
  }

  /**
   * The sign-in tab is about to request a page (guardHops): one off the show-list hides the screen first, a page shown
   * again after a failed check included (that showing was for the page the check looked at, not the next one).
   */
  private readonly beforeTopDocument = async (url: string): Promise<void> => {
    if (this.showList === null || this.listed(url)) return;
    this.revealed = false;
    await this.hide();
  };

  /**
   * Hides the screen (#493): no picture is sent from now on, Chrome stops taking them, and input is ignored. The
   * viewer is told once. Resolves once Chrome has stopped, so a page requested after it never appears in a picture.
   */
  private async hide(): Promise<void> {
    this.screenGen++; // a show still waiting for its page to load is dropped
    if (this.stopped || this.hidden) return;
    this.hidden = true;
    this.sendScreen(false);
    if (this.casting) await this.cdp?.send('Page.stopScreencast').catch(() => undefined);
  }

  /**
   * The sign-in tab is on a page off the site (#496): no picture is sent and no input is taken from now on, and
   * Chrome stops taking pictures, until showAgain. The viewer gets no screen message: the backstop is already sending
   * the tab back to sign-in.
   */
  private async leave(): Promise<void> {
    this.screenGen++; // a show still waiting for its page to load, or for Chrome to stop, is dropped
    if (this.stopped) return;
    this.away = true;
    if (this.casting) await this.cdp?.send('Page.stopScreencast').catch(() => undefined);
  }

  /**
   * Shows the screen again once the tab's page has loaded: Chrome keeps the previous page's picture on screen for a
   * moment after a move within the site, and that picture may be the hidden page. Dropped if the tab moves meanwhile.
   *
   * It is also the way back after the tab has been off the site (#496). Chrome is stopped once more first: every
   * picture it had sent by then has arrived before its answer and was dropped. Then the pictures start afresh, which
   * makes Chrome send one of the page as it is now and forget the unacknowledged pictures of before. Without that it
   * can hold back the only picture a page that paints once ever gives (#349).
   */
  private async showAgain(): Promise<void> {
    const gen = ++this.screenGen;
    const page = this.page;
    const current = (): boolean =>
      gen === this.screenGen && !this.stopped && (this.hidden || this.away) && this.page === page && this.showsAllowedSite() && this.shows(page!.url());
    if (!page || this.stopped || !(this.hidden || this.away)) return;
    await page.waitForLoadState('load', { timeout: 30_000 }).catch(() => undefined);
    if (!current()) return;
    await this.cdp?.send('Page.stopScreencast').catch(() => undefined);
    if (!current()) return;
    this.away = false;
    if (this.hidden) {
      this.hidden = false;
      this.sendScreen(true);
    }
    if (this.casting) await this.cdp?.send('Page.startScreencast', SCREENCAST).catch(() => undefined);
  }

  private sendScreen(shown: boolean): void {
    if (!this.stopped && !this.checkOnly) this.opts.transport.sendControl({ type: 'screen', shown });
  }

  private readonly onFrame = (frame: { data: string; sessionId: number }): void => {
    const cdp = this.cdp;
    if (!cdp) return;
    // No picture of any other page, even for the moment before the backstop sends the tab back, and none of a hidden
    // page (#493), even one Chrome took before it stopped. The tab's address alone does not say what a picture shows:
    // one taken of another page can arrive a few milliseconds after the tab is back on the site (#496, measured). So
    // none is sent either from the moment the tab was seen off the site until showAgain has started them afresh.
    if (this.casting && !this.hidden && !this.away && this.showsAllowedSite() && this.shows(this.page!.url())) {
      this.opts.transport.sendFrame(Buffer.from(frame.data, 'base64'));
    }
    // Chrome sends the next picture only after this acknowledgement, so waiting before it caps the frame rate.
    const wait = Math.max(0, 1000 / this.opts.limits.maxFps - (performance.now() - this.lastFrameAt));
    this.lastFrameAt = performance.now();
    setTimeout(() => {
      cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
    }, wait).unref();
  };

  private async setViewer(connected: boolean): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || this.stopped) return;
    if (!connected) {
      if (this.casting) {
        this.casting = false;
        await cdp.send('Page.stopScreencast').catch(() => undefined);
      }
      return;
    }
    this.armIdle();
    this.sendPage();
    // Restarting makes Chrome send a fresh picture at once, so a viewer who just arrived sees the page immediately.
    if (this.casting) await cdp.send('Page.stopScreencast').catch(() => undefined);
    this.casting = true;
    // A hidden screen (#493) takes no pictures, nor does a tab that is off the site (#496); showAgain starts them.
    if (this.hidden || this.away) return;
    await this.page?.bringToFront().catch(() => undefined);
    await cdp.send('Page.startScreencast', SCREENCAST);
  }

  private async input(msg: ViewerInput): Promise<void> {
    const cdp = this.cdp;
    const page = this.page;
    if (!cdp || !page || this.stopped) return;
    if (this.hidden || this.away || !this.showsAllowedSite() || !this.shows(page.url())) {
      // Nothing the viewer sends reaches a page of any other site, or a hidden page (#493), or a page the viewer has
      // not been sent a picture of yet after the tab was off the site (#496). A dropped release lets go of the button
      // here too.
      if (msg.type === 'mouse' && msg.action === 'up') this.pressed = null;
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
    const button: Button = msg.button === 'none' ? 'left' : msg.button;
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

  /**
   * Looks, in a separate tab of the same profile, whether the expected user is signed in, and reports the answer. The
   * queue runs steps one after another, so two checks never overlap.
   */
  private async check(trigger: 'finish' | 'timeout'): Promise<void> {
    try {
      if (this.stopped) return;
      // Only an answer about a page that was already hidden may show it again: a check that began on a shown page
      // (Enter, then "I'm signed in" at once) can say "not signed in" about a sign-in that has landed since.
      const hiddenAtStart = this.hidden;
      const state = await this.lookOnce();
      // The trigger and the answer only: nothing the viewer typed or saw.
      this.opts.logger.log('info', 'sign-in check', { trigger, session_state: state });
      if (!this.stopped) this.opts.transport.sendControl({ type: 'check', trigger, session_state: state });
      // #493: "I'm signed in" found no sign-in, so the sign-in goes on: the salesperson sees the page again to put it
      // right. Hiding never completes anything; only this check's LOGGED_IN does, in the cloud. A timeout ends it.
      if (trigger === 'finish' && state !== 'LOGGED_IN' && hiddenAtStart && this.hidden && !this.stopped) {
        this.revealed = true;
        void this.showAgain();
      }
    } finally {
      if (trigger === 'finish') this.checkPending = false;
    }
  }

  /**
   * One session check in a separate, guarded tab of the same profile. Null when it could not tell (an unrecognised
   * page, a blocked navigation, a browser error): never LOGGED_IN unless the adapter saw the expected user.
   */
  private async lookOnce(): Promise<SessionState | null> {
    let state: SessionState | null = null;
    let tab: Page | null = null;
    let cdp: CDPSession | null = null;
    try {
      // A separate tab, so a sign-in still loading in the salesperson's tab is not interrupted.
      tab = await this.openOwnPage();
      await this.guard(tab);
      // The same hold on redirect hops as the sign-in tab: a check that is sent to another site stops before it gets out.
      cdp = await this.opts.context.newCDPSession(tab);
      await this.guardHops(cdp);
      state = await this.opts.adapter.checkSession({ page: tab, account: this.opts.account, photoBytes: noPhotos });
    } catch (err) {
      this.opts.logger.log('warn', 'sign-in check could not run', { error: err instanceof Error ? err.name : 'unknown' });
    } finally {
      await cdp?.detach().catch(() => undefined);
      await tab?.close().catch(() => undefined);
    }
    if (state) this.lastState = state;
    return state;
  }

  /**
   * The session check mode (task sgn-1): no sign-in tab, no pictures, no input. Looks once, reports the answer as a
   * "finish" check and waits for the cloud to end the session; ends by itself if the cloud stays silent. Logs the
   * answer only.
   */
  async runCheck(): Promise<void> {
    if (!this.checkOnly) throw new Error('not a session check');
    if (this.stopped) return;
    this.watchPages();
    const state = await this.lookOnce();
    this.opts.logger.log('info', 'session check', { session_state: state });
    if (this.stopped) return;
    this.opts.transport.sendControl({ type: 'check', trigger: 'finish', session_state: state });
    this.endTimer = setTimeout(() => void this.stop('NO_ANSWER_AFTER_CHECK'), CHECK_END_WAIT_MS);
    this.endTimer.unref();
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.timeout(), this.opts.limits.idleMs);
    this.idleTimer.unref();
  }

  /**
   * Quiet too long, or open too long: look one last time (they may have signed in and not pressed the button), report
   * it, and let the cloud end the session. If the cloud does not answer, end it here.
   */
  private async timeout(): Promise<void> {
    if (this.stopped || this.timedOut) return;
    this.timedOut = true;
    clearTimeout(this.idleTimer);
    await this.enqueue('check', () => this.check('timeout'));
    this.endTimer = setTimeout(() => void this.stop('NO_ANSWER_AFTER_TIMEOUT'), 15_000);
    this.endTimer.unref();
  }
}

const STREAM_BUFFER_LIMIT = 1024 * 1024;
const CLOUD_MESSAGE_LIMIT = 64 * 1024;

function streamUrl(cloudUrl: string, enrollmentId: string): URL {
  const url = new URL(`/v1/device/enrollments/${encodeURIComponent(enrollmentId)}/stream`, cloudUrl);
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

/**
 * True when Playwright could print its browser-control (CDP) messages, which carry what the salesperson types:
 * PWDEBUG set, or a DEBUG entry that is pw:protocol or a * pattern covering it. "-name" exclusions are not honoured;
 * refusing is the safe side.
 */
export function protocolLoggingOn(env: NodeJS.ProcessEnv): boolean {
  if (env['PWDEBUG']) return true;
  return (env['DEBUG'] ?? '')
    .split(/[\s,]+/)
    .filter((name) => name !== '' && !name.startsWith('-'))
    .some((name) => {
      const star = name.indexOf('*');
      return star === -1 ? name === 'pw:protocol' : 'pw:protocol'.startsWith(name.slice(0, star));
    });
}

/** A refusal the cloud hears with its own reason code. */
class SignInRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Outbound only: the dealership never opens a port for us (blueprint N01). */
async function openStream(deps: ExecutorDeps, enrollmentId: string, refresh: boolean): Promise<WebSocket> {
  const token = await deps.client.bearerToken(refresh);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(streamUrl(deps.identity.cloud_url, enrollmentId), {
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

/**
 * Runs one requested sign-in to its end: connect the outbound stream, open the sign-in tab, relay, clean up. The
 * runner calls it and guarantees that no job runs for this account meanwhile. Resolves with the last check's answer.
 */
export async function runEnrollment(
  deps: ExecutorDeps,
  request: EnrollmentRequest,
  signal: AbortSignal,
  opts: { pingMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<SessionState | null> {
  const log = deps.logger.child({ enrollment_id: request.enrollment_id, account_id: request.account.account_id });
  let socket: WebSocket;
  try {
    socket = await openStream(deps, request.enrollment_id, false);
  } catch (err) {
    if (!(err instanceof CloudError && err.status === 401)) throw err;
    socket = await openStream(deps, request.enrollment_id, true); // the token ran out: sign in again, once
  }
  const transport: EnrollmentTransport = {
    sendFrame: (jpeg) => {
      if (jpeg.length > ENROLLMENT_MAX_FRAME_BYTES || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > STREAM_BUFFER_LIMIT) return false;
      socket.send(jpeg, { binary: true });
      return true;
    },
    sendControl: (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    },
  };
  let session: EnrollmentSession | null = null;
  const closed = new Promise<string>((resolve) => socket.once('close', () => resolve('STREAM_CLOSED')));
  // Both ends ping: a cloud that vanished without closing the connection is noticed within two ping intervals.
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
  // The cloud forwards viewer input only after "ready", so nothing is lost before the session exists.
  socket.on('message', (data: RawData, isBinary: boolean) => {
    if (!isBinary && session) void session.handle(parseJson(data));
  });
  const onAbort = () => {
    transport.sendControl({ type: 'failed', reason: 'WORKER_STOPPING' });
    void session?.stop('WORKER_STOPPING');
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) throw new Error('worker is stopping');
    // Playwright's protocol log would print every browser-control message, and those carry what the salesperson types.
    const env = opts.env ?? process.env;
    if (protocolLoggingOn(env)) throw new SignInRefused('DEBUG_LOGGING_ON');
    // Facebook needs this worker's own setting as well as the cloud's (task sgn-1). Checked before the browser opens.
    const facebookSignIn = facebookSignInEnabled(env);
    const checkOnly = request.mode === 'session_check';
    // The extension activation page (sgn-3): a malformed value is refused with its reason (never the value) and the
    // sign-in runs without the feature.
    const activation = extensionActivationSetting(env);
    if (activation.problem) log.log('warn', 'extension activation setting refused', { setting: EXTENSION_ACTIVATION_SETTING, problem: activation.problem });
    signInUrl(request.account, { facebookSignIn });
    const adapter = deps.adapterFor ? deps.adapterFor(request.account.platform) : defaultAdapterFor(request.account.platform, { facebookSignIn });
    // Enrollment is the one place a profile may be created (provisioned); jobs refuse a missing one. Under the kernel
    // guard, root first provisions the new profile's lock anchor against the cloud's profile grant. A session check
    // never creates a profile: there is nothing to check in a new one.
    const context = checkOnly
      ? await deps.browsers.context(request.account.account_id, { provision: false })
      : await deps.browsers.context(request.account.account_id, { provision: true, grant: request.profile_grant });
    session = new EnrollmentSession({
      context,
      account: request.account,
      adapter,
      transport,
      limits: { ...DEFAULT_LIMITS, idleMs: request.idle_seconds * 1000, maxMs: request.max_seconds * 1000 },
      logger: log,
      facebookSignIn,
      extensionActivationUrl: activation.url,
      mode: checkOnly ? 'session_check' : 'sign_in',
    });
    if (checkOnly) {
      log.log('info', 'session check open');
      await session.runCheck();
    } else {
      await session.start();
      transport.sendControl({ type: 'ready' });
      if (session.extensionActivation) transport.sendControl({ type: 'features', extension_activation: true });
      log.log('info', 'sign-in session open', session.extensionActivation ? { extension_activation: true } : undefined);
    }
    const reason = await Promise.race([session.done, closed]);
    log.log('info', checkOnly ? 'session check over' : 'sign-in session over', { reason });
  } catch (err) {
    const reason =
      err instanceof GateNotPassedError
        ? 'EXTERNAL_GATE_NOT_PASSED'
        : err instanceof ProfileOwnershipError && (err.reason === 'LOCK_PROVISIONING' || err.reason === 'LOCK_CONFIG')
          ? 'PROFILE_LOCK_UNAVAILABLE'
          : err instanceof ProfileOwnershipError && err.reason === 'PROFILE_NOT_PROVISIONED'
          ? 'PROFILE_NOT_SIGNED_IN_YET'
          : err instanceof SignInRefused
          ? err.reason
          : signal.aborted
            ? 'WORKER_STOPPING'
            : 'BROWSER_ERROR';
    transport.sendControl({ type: 'failed', reason });
    log.log('warn', 'sign-in session could not run', { reason, error: err instanceof Error ? err.message : String(err) });
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearInterval(pinger);
    // stop() hands every caller the same promise, so this waits until the sign-in tab is really closed.
    await session?.stop('DONE');
    socket.close(1000);
  }
  return session?.lastSessionState ?? null;
}
