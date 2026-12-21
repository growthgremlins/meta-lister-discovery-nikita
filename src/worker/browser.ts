import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Frame, type Page } from 'playwright';
import type { Logger } from '../shared/log.js';
import { isSafeId } from '../shared/ids.js';
import type { AnchorProvisioner } from './profile_anchor.js';
import { DisplayError, type DisplayLease, type DisplayProvider } from '../infrastructure/runtime/display.js';
import type { AccountScreen } from './adapters/types.js';
import { BrowserIdentityError, collectBrowserIdentity, type BrowserIdentityReport } from '../infrastructure/runtime/browser_identity.js';
import { BrowserModeConfigError, type BrowserMode } from './browser_mode.js';
import { extensionLaunchArgs, validateLoadedExtension, verifyExtensionTree, type ExtensionSpec } from './extension/spec.js';
import { ProfileGuardConfigError, ProfileOwnershipError, type ProfileGuard, type ProfileLease } from './profile_guard.js';

export interface BrowserSupervisorOptions {
  headless: boolean;
  /** Who may own a profile. Production: KernelProfileGuard (src/worker/profile_guard.ts). There is no default. */
  guard: ProfileGuard;
  /** Step 1: is this account assigned to this device right now? (The runner answers from the cloud's heartbeat.) */
  authorize?: (accountId: string) => boolean;
  /**
   * With the kernel guard: gets a NEW profile's root-owned lock anchor provisioned before enrollment creates the profile
   * (src/worker/profile_anchor.ts). Without one, enrollment refuses to create a profile under the kernel guard.
   */
  anchors?: AnchorProvisioner;
  logger?: Logger;
  /** How often a running browser's ownership is re-confirmed. */
  monitorMs?: number;
  /** How long close() waits for the browser's processes to be gone before keeping ownership and giving up. */
  closeTimeoutMs?: number;
  /** After this long, browser processes that still use the profile are ended (SIGKILL, PID and start time checked). */
  killAfterMs?: number;
  /** Cycle 2 (spec ADR-02). Default: headless ? 'headless' : 'legacy-headed' (today's behaviour). */
  mode?: BrowserMode;
  /** Required when mode === 'headed'; refused otherwise. */
  display?: DisplayProvider;
  /** Allowed only when mode === 'headed'. */
  extension?: ExtensionSpec;
  /** Receives the identity report after a headed launch. Local only. */
  onIdentity?: (r: BrowserIdentityReport) => void;
  /**
   * Issue #340 (M1): accounts whose inbox work gets its own tab (META_LISTER_INBOX_TAB). Absent or false: one shared
   * tab for every job, exactly as before.
   */
  separateInboxTab?: (accountId: string) => boolean;
}

/** Issue #340 (M1): what a tab is for. Listing work and inbox work never share a tab when the switch is on. */
export type PageRole = 'listing' | 'inbox';

/** The role tabs of one open browser, as far as they are still open. Never creates or brings a tab forward. */
export interface RolePages {
  listing?: Page;
  inbox?: Page;
}

/** Per open browser: its role tabs and the tab a job last brought to the front. Dies with the context. */
interface RoleTabs {
  listing?: Page;
  inbox?: Page;
  front?: Page;
}

const ROLE_TABS = new WeakMap<BrowserContext, RoleTabs>();

/**
 * The account's role tabs, read from its open context (issue #340). Null when separate tabs are not on for it. For the
 * inbox watch and live view, which get only the context: nothing here creates, navigates or focuses a tab.
 */
export function rolePagesOf(context: BrowserContext): RolePages | null {
  const tabs = ROLE_TABS.get(context);
  if (!tabs) return null;
  const out: RolePages = {};
  if (tabs.listing && !tabs.listing.isClosed()) out.listing = tabs.listing;
  if (tabs.inbox && !tabs.inbox.isClosed()) out.inbox = tabs.inbox;
  return out;
}

/** The tab a job last brought to the front, while it is open; null without separate tabs (issue #340). */
export function frontPageOf(context: BrowserContext): Page | null {
  const front = ROLE_TABS.get(context)?.front;
  return front && !front.isClosed() ? front : null;
}

/** Turns separate role tabs on for a newly opened context (BrowserSupervisor at launch; tests with stand-in contexts). */
export function startRoleTabs(context: BrowserContext): void {
  ROLE_TABS.set(context, {});
}

/**
 * Records the tab just brought to the front (BrowserSupervisor.page). The page-view live view follows it, and take
 * control input goes only to it (review, PR #341). Does nothing for a context without separate tabs.
 */
export function markFrontPage(context: BrowserContext, page: Page): void {
  const tabs = ROLE_TABS.get(context);
  if (tabs) tabs.front = page;
}

/** Which tab a job works in (issue #340): reading or answering the inbox, including checking a sent reply. */
export function roleForJob(kind: string, payload?: unknown): PageRole {
  if (kind === 'SYNC_INBOX' || kind === 'SEND_REPLY') return 'inbox';
  if (kind === 'VERIFY_OPERATION' && (payload as { target_kind?: unknown } | undefined)?.target_kind === 'SEND_REPLY') return 'inbox';
  return 'listing';
}

/**
 * META_LISTER_INBOX_TAB: `off` (default) | `all` | comma-separated account ids. Throws on anything else, so a typo
 * refuses to start instead of silently running the shared tab.
 */
export function parseInboxTabSetting(raw: string | undefined): (accountId: string) => boolean {
  const v = (raw ?? '').trim();
  if (v === '' || ['off', '0', 'false', 'disabled'].includes(v.toLowerCase())) return () => false;
  if (v.toLowerCase() === 'all') return () => true;
  const ids = v.split(',').map((s) => s.trim()).filter((s) => s !== '');
  const bad = ids.filter((id) => !isSafeId(id));
  if (ids.length === 0 || bad.length > 0) throw new Error(`META_LISTER_INBOX_TAB must be off, all or account ids separated by commas (bad: ${bad.length} entries)`);
  const set = new Set(ids);
  return (accountId) => set.has(accountId);
}

/** The Store extension's side panel document: the address `store_ui_facebook.ts` opens and looks for. */
export const storePanelUrl = (extensionId: string): string => `chrome-extension://${extensionId}/src/panel/index.html`;

/**
 * Issue #438: Playwright applies the launch viewport (1280x900) to every page target, and the Store's side panel is
 * one. A panel about 360 px wide was then laid out for 1280 px and cut off on the right, out of reach in live view and
 * take control. This clears that override on every page whose own address is the panel: pages open now, pages that
 * open later (a job, a person, a restored window) and every main-frame navigation of a page (Playwright's session
 * puts its override back on each navigation). Tabs are never touched, so Facebook keeps the launch viewport. Failures
 * are swallowed: a page that closed meanwhile needs nothing.
 *
 * Measured on Playwright's Chromium (test/worker.browser-panel-viewport.test.ts): `Emulation.clearDeviceMetricsOverride`
 * alone does nothing from a session that set no override. An override of all zeros (0 means "not overridden") is what
 * takes Playwright's away; the clear after it leaves this session holding none. Not covered: a Playwright screenshot
 * of the panel page puts the override back until that page next navigates.
 *
 * Runs only while an admin is in control of the account (src/worker/live-view.ts): no job runs then, so the Store
 * adapter never meets a panel laid out differently from today. The returned function stops it: nothing more is
 * touched, and it resolves once what was under way is finished. `restoreStorePanelViewport` then puts the override back.
 */
export function keepStorePanelSize(context: BrowserContext, panelUrl: string): () => Promise<void> {
  let stopped = false;
  const underWay = new Set<Promise<void>>();
  const watched = new Map<Page, (frame: Frame) => void>();
  const release = async (page: Page): Promise<void> => {
    if (page.isClosed() || !page.url().startsWith(panelUrl)) return;
    const cdp = await context.newCDPSession(page).catch(() => undefined);
    if (!cdp) return;
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: false });
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    } catch {
      // the page closed or navigated away meanwhile
    }
    await cdp.detach().catch(() => undefined);
  };
  const clear = (page: Page): void => {
    if (stopped) return;
    const work = release(page).catch(() => undefined);
    underWay.add(work);
    void work.then(() => underWay.delete(work));
  };
  const watch = (page: Page): void => {
    if (stopped || watched.has(page)) return;
    const onNavigated = (frame: Frame): void => {
      if (frame === page.mainFrame()) clear(page);
    };
    watched.set(page, onNavigated);
    page.on('framenavigated', onNavigated);
    clear(page);
  };
  for (const page of context.pages()) watch(page);
  context.on('page', watch);
  return async () => {
    stopped = true;
    context.off('page', watch);
    for (const [page, onNavigated] of watched) page.off('framenavigated', onNavigated);
    watched.clear();
    await Promise.all(underWay);
  };
}

/** The viewport every browser is launched with. Posting and the inbox are built and tested against this size. */
export const LAUNCH_VIEWPORT = { width: 1280, height: 900 } as const;

export interface RestorePanelOptions {
  logger?: Logger;
  accountId?: string;
  /** How long the reload and the reading of the width may each take. */
  timeoutMs?: number;
}

/**
 * Issue #438, when take control ends: puts the launch viewport back on every open Store panel page, so the next job
 * meets the panel exactly as it does today. Playwright has no call for that; a navigation of the page brings its
 * override back (measured, see keepStorePanelSize), so the panel is reloaded and its width read. A panel that is not
 * back at the launch width, or cannot be reloaded, is closed and logged: the Store adapter opens the panel itself
 * when none is open (`openPanel`, store_ui_facebook.ts), and a new page starts with the launch viewport.
 */
export async function restoreStorePanelViewport(context: BrowserContext, panelUrl: string, opts: RestorePanelOptions = {}): Promise<void> {
  const timeout = opts.timeoutMs ?? 5_000;
  for (const page of context.pages()) {
    if (page.isClosed() || !page.url().startsWith(panelUrl)) continue;
    let width: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout });
      width = await Promise.race([
        page.evaluate(() => (globalThis as unknown as { innerWidth: number }).innerWidth),
        new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeout))),
      ]);
    } catch {
      width = null; // closed, crashed or too slow: treated as not restored
    } finally {
      clearTimeout(timer);
    }
    if (width === LAUNCH_VIEWPORT.width) continue;
    opts.logger?.log('warn', 'store panel not back at the launch viewport after take control; closed so the next job opens a fresh one', {
      account_id: opts.accountId,
      width,
    });
    await page.close().catch(() => undefined);
  }
}

export interface LaunchOptions {
  /** Enrollment only: create the profile if it is missing (after its anchor is provisioned). */
  provision?: boolean;
  /** The cloud's profile grant for this account (EnrollmentRequest.profile_grant). */
  grant?: string;
}

interface OpenBrowser {
  context: BrowserContext;
  lease: ProfileLease;
  monitor: ReturnType<typeof setInterval>;
  /** Headed mode only: the owned display, released after the profile lease on every teardown path. */
  display?: DisplayLease;
}

const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Playwright's own signal handlers stay off: the worker alone shuts its browsers down (src/worker/main.ts → runner.stop()
 * → closeAll(), after running jobs finish). With Playwright's defaults a SIGTERM (systemd's stop) started a second,
 * concurrent close of every browser at once; the worker's own context.close() then arrived while it was in progress,
 * and Playwright turns a second close into a SIGKILL of the browser's process group. Chromium writes its cookie store
 * to disk lazily, so a sign-in that ended a second or two before the stop was lost (ACCOUNT_NOT_READY after the
 * restart) and Chromium's Singleton files were left behind; its SIGINT handler also exited the worker with 130 before
 * its stop finished. Playwright's exit-time kill of a browser still running when the process exits stays on.
 */
export const WORKER_OWNS_SHUTDOWN = { handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false } as const;

/**
 * One persistent browser per account (blueprint B01/B02). Each account gets its own on-disk profile directory, so its
 * session survives browser and VM restarts, and one context per profile means one writer per profile. Plain Playwright
 * Chromium with default settings: no stealth flags, no fingerprint changes.
 *
 * Profile ownership (Cycle 1). A browser is launched only through this sequence:
 *   1. the account is authorized for this device and its profile was provisioned earlier (only enrollment creates one);
 *   2-7. the guard validates the lock root, takes both kernel locks, confirms them, and reconciles the profile against
 *      every running process until it is CLEAR (LOCKED and UNCERTAIN block the launch); only then Chromium starts;
 *   8. the lease is held for the browser's whole life;
 *   9-10. its loss (the lock helper died, or the profile, anchor or lock root changed identity) fences the account at
 *      once: no new operation may start, assertOwnership() throws, and the browser is closed;
 *   11. on close or crash the lease is released only after no process uses the profile any more; if that cannot be
 *      confirmed, ownership is kept (and reused once the processes are gone).
 * Chromium's own Singleton files are never touched, and a free lock is never taken as proof the old browser exited.
 */
export class BrowserSupervisor {
  private readonly contexts = new Map<string, OpenBrowser>();
  private readonly launching = new Map<string, Promise<BrowserContext>>();
  /** Leases kept because the browser's processes were not confirmed gone after it closed. */
  private readonly retained = new Map<string, ProfileLease>();
  /** Accounts whose ownership was lost; refused until their browser is closed and its processes are gone. */
  private readonly fenced = new Map<string, { reason: string; done: Promise<void> }>();
  /** Shutdowns in progress (close() or after a crash). */
  private readonly closing = new Map<string, Promise<void>>();
  /** Set by closeAll(): no new browser may start. */
  private stopping = false;

  constructor(
    private readonly profilesDir: string,
    private readonly opts: BrowserSupervisorOptions,
  ) {
    BrowserSupervisor.checkMode(opts);
    mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
    if (opts.guard.kind === 'kernel') {
      // Anchors are keyed by the canonical profile path, so the profiles directory must not be reached via a symlink.
      const real = realpathSync(profilesDir);
      if (real !== path.resolve(profilesDir)) {
        throw new ProfileGuardConfigError(`profiles directory ${profilesDir} must be canonical (it resolves to ${real})`);
      }
    }
  }

  private static checkMode(opts: BrowserSupervisorOptions): void {
    const mode = opts.mode ?? (opts.headless ? 'headless' : 'legacy-headed');
    const conflict = (why: string) => new BrowserModeConfigError('BROWSER_MODE_CONFLICT', why);
    if (mode === 'headed' && opts.headless !== false) throw conflict('headed mode needs headless=false');
    if (mode === 'headed' && !opts.display) throw conflict('headed mode needs a display provider');
    if (mode === 'headless' && opts.headless !== true) throw conflict('headless mode needs headless=true');
    if (mode === 'legacy-headed' && opts.headless !== false) throw conflict('legacy-headed mode needs headless=false');
    if (mode !== 'headed' && (opts.display || opts.extension)) throw conflict('display and extension need headed mode');
  }

  private get mode(): BrowserMode {
    return this.opts.mode ?? (this.opts.headless ? 'headless' : 'legacy-headed');
  }

  /** True while an ownership loss for this account is being torn down. */
  isFenced(accountId: string): boolean {
    return this.fenced.has(accountId);
  }

  profileDir(accountId: string): string {
    if (!isSafeId(accountId)) throw new Error(`refusing unsafe account id for a profile path: ${accountId}`);
    return path.join(path.resolve(this.profilesDir), accountId);
  }

  /**
   * Opens (or returns) the account's browser. `provision` is for enrollment only: it may create a missing profile, after
   * root has provisioned its lock anchor against `grant` (the cloud's profile grant from the sign-in request).
   */
  async context(accountId: string, opts: LaunchOptions = {}): Promise<BrowserContext> {
    const open = this.contexts.get(accountId);
    if (open) {
      this.assertOwnership(accountId);
      if (open.display) {
        // ADR-04: the live handshake runs again on every reuse. assertOwnership itself stays synchronous.
        const reason = await this.verifyDisplay(open.display);
        if (this.contexts.get(accountId) !== open) {
          const fence = this.fenced.get(accountId);
          throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${fence?.reason ?? 'the browser was closed'}`);
        }
        if (reason) {
          this.fence(accountId, reason);
          throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${reason}`);
        }
        this.assertOwnership(accountId);
      }
      return open.context;
    }
    const inFlight = this.launching.get(accountId);
    if (inFlight) return inFlight;
    const launch = this.launch(accountId, opts);
    this.launching.set(accountId, launch);
    try {
      return await launch;
    } finally {
      this.launching.delete(accountId);
    }
  }

  /** Runs the live display handshake. Resolves to a failure code, or null when the display is ready. Never rejects. */
  private async verifyDisplay(display: DisplayLease): Promise<string | null> {
    try {
      const r = await display.verify();
      return r.ok ? null : ((r as { code?: string }).code ?? 'DISPLAY_LOST');
    } catch (err) {
      if (err instanceof DisplayError) {
        // Secret-free: the sanitised server reason, display, socket path and Xvfb pid. Never the cookie.
        const detail = display.lastVerify();
        this.opts.logger?.log('error', 'display verify failed', {
          code: err.code,
          display: display.display,
          xvfb_pid: display.serverPid,
          ...err.detail,
          ...(detail && !detail.ok ? detail.detail : {}),
        });
        return err.code;
      }
      return 'DISPLAY_LOST';
    }
  }

  private async launch(accountId: string, opts: LaunchOptions): Promise<BrowserContext> {
    if (this.stopping) throw new ProfileOwnershipError('WORKER_STOPPING', 'the worker is shutting down');
    const fence = this.fenced.get(accountId);
    if (fence) throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${fence.reason}`);
    await this.closing.get(accountId); // a shutdown in progress finishes first

    // Step 1.
    if (this.opts.authorize && !this.opts.authorize(accountId)) {
      throw new ProfileOwnershipError('NOT_AUTHORIZED', `${accountId} is not assigned to this device`);
    }
    const dir = this.profileDir(accountId);
    if (opts.provision) {
      // The anchor first: a profile without one could never be locked. Nothing is created when this fails.
      if (this.opts.guard.kind === 'kernel') await this.provisionAnchor(accountId, dir, opts.grant);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    this.checkProvisioned(dir);

    // Steps 2-7 (or the lease kept from the last run, once its processes are gone). A kept lease is never dropped
    // while its browser may still run: it stays until free, then it is reused or, if its ownership check fails,
    // released before a fresh claim.
    let lease = this.retained.get(accountId);
    if (lease) {
      if (!(await lease.waitUntilProfileFree({ timeoutMs: 0, killAfterMs: 0 }))) {
        throw new ProfileOwnershipError('BROWSER_NOT_EXITED', `the previous browser for ${accountId} is still running`);
      }
      this.retained.delete(accountId);
      if (!lease.verify().ok) {
        await this.releaseQuietly(accountId, lease);
        lease = undefined; // a fresh claim reconciles from scratch
      }
    }
    lease ??= await this.opts.guard.claim(dir);
    if (this.stopping) {
      await this.releaseQuietly(accountId, lease); // nothing was launched in this lease
      throw new ProfileOwnershipError('WORKER_STOPPING', 'the worker is shutting down');
    }

    const headed = this.mode === 'headed';
    // Headed (ADR-05 steps 4-6): the display is acquired only after the claim, so a refused claim never spawns Xvfb.
    let display: DisplayLease | undefined;
    if (headed) {
      try {
        display = await this.opts.display!.acquire(accountId);
      } catch (err) {
        await this.releaseQuietly(accountId, lease); // nothing was launched in this lease
        throw err;
      }
      try {
        await display.verify();
        if (this.opts.extension) await verifyExtensionTree(this.opts.extension);
      } catch (err) {
        await this.releaseQuietly(accountId, lease);
        await this.releaseDisplay(accountId, display);
        throw err;
      }
    }

    // Step 6: Chromium starts only now, inside the lease, and only if ownership is still confirmed at this moment (the
    // lock helper may have died since the claim). Nothing ran in this lease yet, so it is given back at once.
    const beforeLaunch = lease.verify();
    if (!beforeLaunch.ok) {
      await this.releaseQuietly(accountId, lease);
      await this.releaseDisplay(accountId, display);
      throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${beforeLaunch.reason}`);
    }
    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(
        dir,
        headed
          ? {
              ...WORKER_OWNS_SHUTDOWN,
              headless: false,
              viewport: { ...LAUNCH_VIEWPORT },
              deviceScaleFactor: 1,
              acceptDownloads: false,
              args: ['--window-position=0,0', ...(this.opts.extension ? extensionLaunchArgs(this.opts.extension) : [])],
              env: this.headedEnv(display!),
            }
          : {
              ...WORKER_OWNS_SHUTDOWN,
              headless: this.opts.headless,
              viewport: { ...LAUNCH_VIEWPORT },
              acceptDownloads: false,
            },
      );
    } catch (err) {
      await this.finishWithLease(accountId, lease);
      await this.releaseDisplay(accountId, display);
      throw err;
    }
    let verifying = false;
    const entry: OpenBrowser = {
      context,
      lease,
      display,
      monitor: setInterval(() => {
        const check = lease.verify();
        if (!check.ok) this.fence(accountId, check.reason);
        else if (display && !display.isAlive()) this.fence(accountId, 'DISPLAY_LOST');
        else if (display && !verifying) {
          verifying = true; // one handshake in flight per entry
          void this.verifyDisplay(display).then((reason) => {
            verifying = false;
            // A late result must not touch a newer session.
            if (reason && this.contexts.get(accountId) === entry) this.fence(accountId, reason);
          });
        }
      }, this.opts.monitorMs ?? 1_000),
    };
    entry.monitor.unref?.();
    this.contexts.set(accountId, entry);
    if (this.opts.separateInboxTab?.(accountId) === true) startRoleTabs(context);
    // Both listeners go on before the post-launch process scan, so a loss or a browser exit during it is not missed.
    lease.onLost((reason) => this.fence(accountId, reason));
    if (display) {
      void display.lost.then(() => {
        if (this.contexts.get(accountId) === entry) this.fence(accountId, 'DISPLAY_LOST');
      });
    }
    context.on('close', () => {
      // Our own close() and fence() remove the entry first; anything else is an unexpected browser exit.
      if (this.contexts.get(accountId) !== entry) return;
      this.contexts.delete(accountId);
      clearInterval(entry.monitor);
      this.opts.logger?.log('warn', 'browser exited unexpectedly; keeping profile ownership until its processes are gone', { account_id: accountId });
      this.track(accountId, this.finishAll(accountId, lease, display));
    });
    await lease.noteBrowserStarted();
    const fenced = this.fenced.get(accountId);
    if (fenced) throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${fenced.reason}`);
    if (this.contexts.get(accountId) !== entry) throw new Error(`${accountId}: the browser exited while it was starting`);
    const check = lease.verify();
    if (!check.ok) {
      this.fence(accountId, check.reason);
      throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${check.reason}`);
    }
    if (display) {
      try {
        const report = await collectBrowserIdentity({
          accountId,
          mode: 'headed',
          headless: false,
          profileDir: dir,
          executablePath: chromium.executablePath(),
          context,
          display,
        });
        this.opts.logger?.log('info', 'headed browser identity', { ...report, xauthority_path: undefined });
        this.opts.onIdentity?.(report);
        if (this.opts.extension) await validateLoadedExtension(context, this.opts.extension);
      } catch (err) {
        // Fail closed: close the browser, then the profile lease, then the display, then report.
        if (err instanceof BrowserIdentityError) this.opts.logger?.log('error', 'headed browser identity unproven', { ...err.diagnostic });
        await this.abortLaunched(accountId, entry);
        throw err;
      }
    }
    return context;
  }

  private headedEnv(display: DisplayLease): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || k === 'DISPLAY' || k === 'XAUTHORITY' || k === 'WAYLAND_DISPLAY') continue;
      env[k] = v;
    }
    return { ...env, ...display.env() };
  }

  /** A launched browser failed a post-launch check: tear it down in the fixed order, then the caller rethrows. */
  private async abortLaunched(accountId: string, entry: OpenBrowser): Promise<void> {
    if (this.contexts.get(accountId) === entry) this.contexts.delete(accountId);
    clearInterval(entry.monitor);
    await this.track(
      accountId,
      (async () => {
        await withTimeout(entry.context.close().catch(() => undefined), this.opts.closeTimeoutMs ?? 15_000);
        await this.finishAll(accountId, entry.lease, entry.display);
      })(),
    );
  }

  private async releaseDisplay(accountId: string, display: DisplayLease | undefined): Promise<void> {
    if (!display) return;
    try {
      await display.release();
    } catch (err) {
      this.opts.logger?.log('error', 'display release could not be confirmed', { account_id: accountId, error: String(err) });
    }
  }

  /** Profile first (reconcile, release), then the display. Awaited inside the same promise on every teardown path. */
  private async finishAll(accountId: string, lease: ProfileLease, display: DisplayLease | undefined): Promise<void> {
    try {
      await this.finishWithLease(accountId, lease);
    } finally {
      await this.releaseDisplay(accountId, display);
    }
  }

  private async provisionAnchor(accountId: string, dir: string, grant: string | undefined): Promise<void> {
    if (!this.opts.anchors) {
      throw new ProfileOwnershipError('LOCK_PROVISIONING', `${accountId}: no lock-anchor provisioning is configured for the kernel guard`);
    }
    try {
      const outcome = await this.opts.anchors.ensure(accountId, dir, grant);
      if (outcome === 'CREATED') this.opts.logger?.log('info', 'lock anchor provisioned by root for a new profile', { account_id: accountId });
    } catch (err) {
      if (err instanceof ProfileOwnershipError) throw err;
      throw new ProfileOwnershipError('LOCK_PROVISIONING', `${accountId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private checkProvisioned(dir: string): void {
    let st;
    try {
      st = lstatSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ProfileOwnershipError('PROFILE_NOT_PROVISIONED', `no profile at ${dir}; it is created only by enrollment`);
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new ProfileOwnershipError('UNSAFE_PROFILE', `${dir} is not a plain directory`);
    if (process.platform !== 'win32' && process.getuid && st.uid !== process.getuid()) {
      throw new ProfileOwnershipError('UNSAFE_PROFILE', `${dir} is owned by uid ${st.uid}, not this worker`);
    }
  }

  /** Steps 10-11 for one lease: wait until no process uses the profile (ending stragglers), then release; else keep it. */
  private async finishWithLease(accountId: string, lease: ProfileLease): Promise<void> {
    const free = await lease.waitUntilProfileFree({ timeoutMs: this.opts.closeTimeoutMs ?? 15_000, killAfterMs: this.opts.killAfterMs ?? 5_000 });
    if (!free) {
      this.retained.set(accountId, lease);
      this.opts.logger?.log('error', 'browser processes still use the profile after close; keeping profile ownership', { account_id: accountId });
      return;
    }
    await this.releaseQuietly(accountId, lease);
  }

  private async releaseQuietly(accountId: string, lease: ProfileLease): Promise<void> {
    try {
      await lease.release();
    } catch (err) {
      this.opts.logger?.log('error', 'profile lock release could not be confirmed', { account_id: accountId, error: String(err) });
    }
  }

  private track(accountId: string, work: Promise<void>): Promise<void> {
    const done = work.finally(() => {
      if (this.closing.get(accountId) === done) this.closing.delete(accountId);
    });
    this.closing.set(accountId, done);
    return done;
  }

  /** Step 10: ownership is gone or in doubt. Stop new work now; close the browser; release once its processes are gone. */
  private fence(accountId: string, reason: string): void {
    if (this.fenced.has(accountId)) return;
    this.opts.logger?.log('error', 'profile ownership lost; stopping this account', { account_id: accountId, reason });
    const entry = this.contexts.get(accountId);
    this.contexts.delete(accountId);
    const done = (async () => {
      if (!entry) return;
      clearInterval(entry.monitor);
      await withTimeout(entry.context.close().catch(() => undefined), this.opts.closeTimeoutMs ?? 15_000);
      await this.finishAll(accountId, entry.lease, entry.display);
    })().finally(() => this.fenced.delete(accountId));
    this.fenced.set(accountId, { reason, done });
  }

  /**
   * Throws unless this account has an open browser whose ownership is confirmed right now. The executor calls it
   * immediately before recording MAYBE_SENT, so no external action starts on a profile we may no longer own.
   */
  assertOwnership(accountId: string): void {
    // ADR-08: a revoked account may not start an external action. Not fenced: the heartbeat path closes a busy browser.
    if (this.opts.authorize && !this.opts.authorize(accountId)) {
      throw new ProfileOwnershipError('NOT_AUTHORIZED', `${accountId} is not assigned to this device`);
    }
    const fence = this.fenced.get(accountId);
    if (fence) throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${fence.reason}`);
    const entry = this.contexts.get(accountId);
    if (!entry) throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId} has no open browser`);
    const check = entry.lease.verify();
    if (!check.ok) {
      this.fence(accountId, check.reason);
      throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${check.reason}`);
    }
    const display = entry.display;
    if (display) {
      const last = display.lastVerify();
      if (!display.isAlive() || (last !== null && !last.ok)) {
        const reason = last && !last.ok ? last.code : 'DISPLAY_LOST';
        this.fence(accountId, reason);
        throw new ProfileOwnershipError('OWNERSHIP_LOST', `${accountId}: ${reason}`);
      }
    }
  }

  /**
   * THIS account's own headed display, for native-UI input (D35). Ownership is asserted first, so a fenced, revoked or
   * lost account gets nothing; a headless browser has no display and throws instead of handing out a guessed one.
   */
  screenFor(accountId: string): AccountScreen {
    this.assertOwnership(accountId);
    const display = this.contexts.get(accountId)?.display;
    if (!display) throw new DisplayError('DISPLAY_LOST', `${accountId} has no headed display`);
    return { display: display.display, xauthorityPath: display.xauthorityPath, width: display.geometry.width, height: display.geometry.height };
  }

  /**
   * The tab a job works in. Without separate tabs (the default) every role gets the one shared tab, as before. With
   * them (issue #340), each role keeps its own tab for the browser's life, found by what it was handed out for and
   * never by tab order: a listing job cannot get the inbox tab or the other way round. A closed role tab is replaced
   * by exactly one new tab on the next ask. The tab is brought to the front, because the Store UI extension and X11
   * input act on the front tab and live view shows it.
   */
  async page(accountId: string, role: PageRole = 'listing'): Promise<Page> {
    const context = await this.context(accountId);
    const tabs = ROLE_TABS.get(context);
    if (!tabs) {
      // Never hand out an extension's own page (the Store's side panel or a helper tab): a job would navigate it away.
      return context.pages().find((p) => !p.url().startsWith('chrome-extension://')) ?? (await context.newPage());
    }
    const page = await this.rolePage(context, tabs, role);
    await page.bringToFront();
    markFrontPage(context, page);
    return page;
  }

  private async rolePage(context: BrowserContext, tabs: RoleTabs, role: PageRole): Promise<Page> {
    const known = tabs[role];
    if (known && !known.isClosed()) return known;
    const other = role === 'listing' ? tabs.inbox : tabs.listing;
    const free = context.pages().filter((p) => !p.isClosed() && p !== other && !p.url().startsWith('chrome-extension://'));
    // Listing takes the tab jobs always used (the first one). Inbox takes only an empty tab (a fresh browser's first
    // page), never a tab some other work or a person opened and navigated.
    const adopted = role === 'listing' ? free[0] : free.find((p) => p.url() === 'about:blank');
    const page = adopted ?? (await context.newPage());
    tabs[role] = page;
    page.once('close', () => {
      if (tabs[role] === page) delete tabs[role];
      if (tabs.front === page) delete tabs.front;
    });
    this.opts.logger?.log('info', 'role tab assigned', { role, adopted: adopted !== undefined, tabs: context.pages().length });
    return page;
  }

  /** Whether this account works with separate listing and inbox tabs (issue #340). */
  separateTabs(accountId: string): boolean {
    return this.opts.separateInboxTab?.(accountId) === true;
  }

  /** The account's role tabs if its browser is open right now; never launches, creates or focuses anything. */
  rolePages(accountId: string): RolePages | null {
    const context = this.openContext(accountId);
    return context ? rolePagesOf(context) : null;
  }

  /** The Store side panel's address in this worker's browsers, or null when they load no extension (issue #438). */
  panelUrl(): string | null {
    return this.mode === 'headed' && this.opts.extension ? storePanelUrl(this.opts.extension.expectedId) : null;
  }

  /**
   * Live view (D44, src/worker/live-view.ts): the account's browser if it is open right now, else null (closed, still
   * launching, or fenced). Never launches one, never runs the display handshake, never touches the profile lease and
   * never creates a page: watching an account may not change its browser. Ownership checks stay with the job path.
   */
  openContext(accountId: string): BrowserContext | null {
    if (this.fenced.has(accountId)) return null;
    return this.contexts.get(accountId)?.context ?? null;
  }

  state(accountId: string): 'RUNNING' | 'STOPPED' {
    return this.contexts.has(accountId) ? 'RUNNING' : 'STOPPED';
  }

  async close(accountId: string): Promise<void> {
    const entry = this.contexts.get(accountId);
    if (!entry) {
      await this.closing.get(accountId);
      return;
    }
    this.contexts.delete(accountId);
    clearInterval(entry.monitor);
    await this.track(
      accountId,
      (async () => {
        await withTimeout(entry.context.close().catch(() => undefined), this.opts.closeTimeoutMs ?? 15_000);
        await this.finishAll(accountId, entry.lease, entry.display);
      })(),
    );
  }

  /** Shutdown: no new launches, launches in flight finish (and are refused), every browser closed, kept leases freed. */
  async closeAll(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.launching.values()]);
    await Promise.all([...this.contexts.keys()].map((id) => this.close(id)));
    await Promise.all([...this.closing.values(), ...[...this.fenced.values()].map((f) => f.done)]);
    for (const [accountId, lease] of [...this.retained]) {
      const free = await lease.waitUntilProfileFree({ timeoutMs: this.opts.closeTimeoutMs ?? 15_000, killAfterMs: this.opts.killAfterMs ?? 5_000 });
      if (!free) {
        this.opts.logger?.log('error', 'browser processes still use the profile at shutdown; ownership ends with this process', { account_id: accountId });
        continue;
      }
      this.retained.delete(accountId);
      await this.releaseQuietly(accountId, lease);
    }
  }
}
