import { X509Certificate, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type LaunchOptions, type Page, type Worker } from 'playwright';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { DisplayLease } from '../src/infrastructure/runtime/display.js';
import type { BrowserIdentityReport } from '../src/infrastructure/runtime/browser_identity.js';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import type { Logger } from '../src/shared/log.js';
import { comboMatches, readStoreForm } from '../src/worker/adapters/store_ui_facebook.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import type { ExtensionSpec } from '../src/worker/extension/spec.js';
import { MARKET_LISTER_STORE_TEST_ID, keyedStoreCopy } from './fixtures/extensions/market-lister-store-1.3.0-constants.js';
import {
  DEALER_HOST,
  DEALER_ORIGIN,
  DEALER_VDP_PATH,
  FAKE_CONTEXT_OPTIONS,
  FAKE_FB_USER,
  FIXTURE_VEHICLE,
  LICENSE_FIXTURE_KEY,
  fakeLaunchArgsWithStore,
  startFakeFacebook,
  type FakeFacebook,
} from './fixtures/facebook-fake/server.js';
import { headedDescribe, launchProof } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import { X11Input, diffBox, dialogButtons, toPng, twoButtonRow, type Rgba, type X11Window } from './helpers/x11-input.js';

/**
 * LABEL: fake-facebook fixture only; live Facebook unverified. PROBE (owner decision D35, task store-ui-operator).
 *
 * Proves, on headed Linux, that the worker's own BrowserSupervisor runtime can drive the ORIGINAL Store build of the
 * Market Lister extension (1.3.0, vendored, keyed for a stable test id) through its real graphical interface:
 *   1. open its Chrome side panel (the extension's action; fallbacks recorded as deviations),
 *   2. save the access key in the panel (fake license),
 *   3. grant the dealer site through Chrome's own permission dialog (an X11 click on the dialog's accept button),
 *   4. "Send to Market Lister" on a fixture dealer vehicle page,
 *   5. "Fill on Facebook" from the panel queue into the fake create page,
 *   6. click Publish on the FAKE create page (D35: development tests on the fake may publish) and see the extension
 *      record the post.
 *
 * TEST LAUNCH ONLY: chromium.launchPersistentContext is wrapped to append the fake host mapping (--no-proxy-server, the
 * host resolver rules that send www.facebook.com, the license host and the fixture dealer host to the fake and every
 * other name to NOTFOUND), the fake's certificate pin and --enable-unsafe-extension-debugging (so the extension action
 * can be triggered over the pipe). Every other launch method is refused. PW_CHROMIUM_ATTACH_TO_OTHER=1 is set for this
 * file only, so Playwright attaches the side panel ("other" target) as a Page.
 *
 * Every step writes what it saw to $STORE_PROBE_OUT/steps.json (scrubbed of the fixture key, the fixture password and
 * any JWT) plus full-screen PNGs of the Xvfb display. No request header, cookie or X11 cookie is printed.
 * NOT RUN here (owner gate): the G10, live Facebook.
 */
headedDescribe('headed Store 1.3.0 UI probe (worker BrowserSupervisor, real Xvfb, kernel guard; fake-facebook fixture only; live Facebook unverified)', () => {
  class RecordingDisplay extends XvfbDisplayProvider {
    seen: DisplayLease[] = [];
    override async acquire(accountId: string): Promise<DisplayLease> {
      const lease = await super.acquire(accountId);
      this.seen.push(lease);
      return lease;
    }
  }

  const ACC = 'acc_store';
  const EXT = MARKET_LISTER_STORE_TEST_ID;
  const PANEL_URL = `chrome-extension://${EXT}/src/panel/index.html`;
  const OUT = process.env['STORE_PROBE_OUT'] ?? '';
  const SITE_PATTERN = `${DEALER_ORIGIN}/*`;
  const DEALER_SCRIPT_ID = `dealer:${DEALER_ORIGIN}`;

  let spec: ExtensionSpec;
  let root = '';
  let runtimeDir = '';
  let profiles = '';
  let fake: FakeFacebook;
  let spki = '';
  let locks: ProvisionedLockRoot;
  let sup: BrowserSupervisor;
  let display: RecordingDisplay;
  let context: BrowserContext;
  let lease: DisplayLease;
  let panel: Page | undefined;
  let fbPage: Page | undefined;
  let x11: X11Input | undefined;
  let failed = '';
  let shotNo = 0;
  let savedAttachEnv: string | undefined;
  const supervisors: BrowserSupervisor[] = [];
  const displays: RecordingDisplay[] = [];
  const identities: BrowserIdentityReport[] = [];
  const foreign: string[] = [];
  const misrouted: string[] = [];
  const failedRequests: string[] = [];
  const consoleErrors: string[] = [];
  const logLines: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  const steps: { step: string; ok: boolean; ms: number; detail: unknown }[] = [];

  const logger: Logger = {
    log: (level, msg, fields) => void logLines.push(JSON.stringify([level, msg, fields ?? null])),
    child: () => logger,
  };

  function scrub(s: string): string {
    return s.split(LICENSE_FIXTURE_KEY).join('[KEY]').split(FAKE_FB_USER.password).join('[PW]').replace(/eyJ[A-Za-z0-9_.-]*/g, '[JWT]');
  }
  const originPath = (raw: string): string => {
    try {
      const u = new URL(raw);
      return u.protocol === 'chrome-extension:' || u.protocol === 'http:' || u.protocol === 'https:' ? `${u.origin}${u.pathname}` : `${u.protocol}`;
    } catch {
      return '(unparsable)';
    }
  };
  function flush(): void {
    if (!OUT) return;
    const body = {
      failed,
      steps,
      failedRequests: [...new Set(failedRequests)],
      consoleErrors: consoleErrors.slice(-50),
      dealerHits: fake ? [...fake.dealerHits] : [],
      license: fake ? { calls: fake.license.calls, keyInBody: fake.license.keyInBody, keyInUrl: fake.license.keyInUrl } : null,
      publishes: fake ? [...fake.market.publishes] : [],
      foreign,
      misrouted,
    };
    writeFileSync(path.join(OUT, 'steps.json'), scrub(JSON.stringify(body, null, 2)));
  }
  function note(step: string, ok: boolean, ms: number, detail: unknown): void {
    steps.push({ step, ok, ms, detail });
    flush();
  }
  async function shot(name: string): Promise<void> {
    if (!OUT || !x11) return;
    try {
      const img = await x11.capture();
      writeFileSync(path.join(OUT, `${String(++shotNo).padStart(2, '0')}-${name}.png`), toPng(img));
    } catch (e) {
      note(`shot:${name}`, false, 0, String((e as Error).message));
    }
  }
  function savePng(name: string, img: Rgba): void {
    if (OUT) writeFileSync(path.join(OUT, `${String(++shotNo).padStart(2, '0')}-${name}.png`), toPng(img));
  }

  /** Runs one probe step: skips (as a failure) after an earlier failure, records the outcome either way. */
  async function step(name: string, body: (detail: Record<string, unknown>) => Promise<void>): Promise<void> {
    if (failed) {
      note(name, false, 0, `skipped: earlier step failed (${failed})`);
      throw new Error(`skipped: earlier step ${failed} failed`);
    }
    const detail: Record<string, unknown> = {};
    const t0 = performance.now();
    try {
      await body(detail);
      note(name, true, Math.round(performance.now() - t0), detail);
    } catch (e) {
      failed = name;
      detail['error'] = scrub(String((e as Error).stack ?? e)).slice(0, 4000);
      note(name, false, Math.round(performance.now() - t0), detail);
      await shot(`fail-${name}`);
      throw e;
    }
  }

  function extensionWorker(): Worker {
    const w = context.serviceWorkers().find((s) => s.url().startsWith(`chrome-extension://${EXT}/`));
    if (!w) throw new Error('the Store service worker is not running');
    return w;
  }
  /** A string evaluate in the extension's service worker (chrome.* typed loosely on purpose). */
  async function inWorker<T>(expr: string): Promise<T> {
    return (await extensionWorker().evaluate(expr)) as T;
  }
  async function targets(bs: CDPSession): Promise<{ type: string; url: string; attached: boolean }[]> {
    const r = (await bs.send('Target.getTargets')) as { targetInfos: { type: string; url: string; attached: boolean }[] };
    return r.targetInfos.map((t) => ({ type: t.type, url: originPath(t.url), attached: t.attached }));
  }
  async function waitForPage(pred: (p: Page) => boolean, timeoutMs: number, exclude: Page[] = []): Promise<Page | undefined> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const p = context.pages().find((q) => !exclude.includes(q) && !q.isClosed() && pred(q));
      if (p) return p;
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  }

  function guardContext(c: BrowserContext): void {
    // A request to another host name gets no answer (host resolver rules); only an ANSWER from a host other than the fake counts as a leak.
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (
        !['chrome-extension:', 'data:', 'about:', 'blob:'].includes(u.protocol) &&
        u.origin !== 'https://www.facebook.com' &&
        u.hostname !== '127.0.0.1' &&
        u.hostname !== 'example-project-ref.supabase.co' &&
        u.hostname !== DEALER_HOST
      )
        foreign.push(u.origin);
    });
    c.on('response', (r) => {
      const u = new URL(r.url());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      void r.serverAddr().then((addr) => {
        if (addr && addr.port !== fake.port) misrouted.push(`${u.origin} via ${addr.ipAddress}:${addr.port}`);
      }).catch(() => undefined);
    });
    c.on('requestfailed', (r) => void failedRequests.push(`${r.method()} ${originPath(r.url())} ${r.failure()?.errorText ?? ''}`));
    c.on('page', (p) => {
      p.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(scrub(`${originPath(p.url())} ${m.type()}: ${m.text()}`).slice(0, 500));
      });
    });
  }

  async function signIn(page: Page): Promise<void> {
    const before = fake.logins;
    await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded' });
    await page.locator('#email').fill(FAKE_FB_USER.email);
    await page.locator('#pass').fill(FAKE_FB_USER.password);
    await page.locator('#loginbutton').click();
    // vi.waitFor, not expect.poll: this runs from beforeAll, where expect.poll throws ("must be called inside a test").
    await vi.waitFor(
      () => {
        if (!(fake.logins > before && fake.signedIn)) throw new Error('fake Facebook sign-in not observed');
      },
      { timeout: 30_000, interval: 100 },
    );
    await page.waitForLoadState('domcontentloaded');
  }

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed extension tests need passwordless sudo for the lock root (failing, not skipping)');
    if (OUT) mkdirSync(OUT, { recursive: true });
    savedAttachEnv = process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-store-'));
    spec = keyedStoreCopy(root);
    runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    fake = await startFakeFacebook({ licenseSites: [{ origin: DEALER_ORIGIN, platform: 'dealercom' }] });
    spki = createHash('sha256').update(new X509Certificate(fake.certPem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

    // TEST LAUNCH ONLY: the supervisor's options plus the fake host mapping; never a launch without --no-proxy-server.
    const original = chromium.launchPersistentContext.bind(chromium);
    spies.push(
      vi.spyOn(chromium, 'launchPersistentContext').mockImplementation((async (userDataDir: string, options: Parameters<typeof original>[1] = {}) => {
        const c = await original(userDataDir, {
          ...options,
          args: [...(options.args ?? []), ...fakeLaunchArgsWithStore(fake), `--ignore-certificate-errors-spki-list=${spki}`, '--enable-unsafe-extension-debugging'],
          ...FAKE_CONTEXT_OPTIONS,
        });
        guardContext(c);
        return c;
      }) as never),
      vi.spyOn(chromium, 'launch').mockImplementation((async (_o?: LaunchOptions) => { throw new Error('test: only launchPersistentContext is allowed'); }) as never),
      vi.spyOn(chromium, 'launchServer').mockImplementation((async () => { throw new Error('test: launchServer is refused'); }) as never),
      vi.spyOn(chromium, 'connectOverCDP').mockImplementation((async () => { throw new Error('test: connectOverCDP is refused'); }) as never),
    );

    display = new RecordingDisplay({ runtimeDir });
    displays.push(display);
    sup = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display,
      extension: spec,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
      logger,
      monitorMs: 200,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
      onIdentity: (r) => void identities.push(r),
    });
    supervisors.push(sup);
    await display.reconcileOrphans();

    const t0 = performance.now();
    context = await sup.context(ACC);
    const report = identities.at(-1)!;
    lease = display.seen.at(-1)!;
    expect(report.mode).toBe('headed');
    expect(report.headless).toBe(false);
    expect(report.display).toBe(lease.display);
    await launchProof({ pid: report.browser_pid, lease, verify: () => lease.verify() as Promise<{ ok: true }> });
    const prefix = `chrome-extension://${EXT}/`;
    if (!context.serviceWorkers().some((w) => w.url().startsWith(prefix))) await context.waitForEvent('serviceworker', { predicate: (w) => w.url().startsWith(prefix), timeout: 20_000 });
    x11 = await X11Input.connect(lease.display, lease.xauthorityPath);
    await signIn(await sup.page(ACC));
    note('launch', true, Math.round(performance.now() - t0), {
      browserVersion: context.browser()?.version() ?? null,
      display: lease.display,
      screen: { width: x11.screenWidth, height: x11.screenHeight },
      manifestVersion: await inWorker<string>('chrome.runtime.getManifest().version'),
    });
    await shot('launched');
  }, 150_000);

  afterAll(async () => {
    flush();
    x11?.close();
    for (const s of supervisors) await s.closeAll().catch(() => undefined);
    for (const d of displays) await d.reconcileOrphans().catch(() => undefined);
    for (const s of spies) s.mockRestore();
    if (savedAttachEnv === undefined) delete process.env['PW_CHROMIUM_ATTACH_TO_OTHER'];
    else process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = savedAttachEnv;
    await fake?.close().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('1. opens the extension side panel (the extension action; fallbacks recorded)', async () => {
    await step('side-panel', async (d) => {
      const page = await sup.page(ACC);
      await page.bringToFront();
      const bs = await context.browser()!.newBrowserCDPSession();
      d['targetsBefore'] = await targets(bs);
      const { targetInfo } = (await (await context.newCDPSession(page)).send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
      const isPanel = (p: Page) => p.url().startsWith(PANEL_URL);
      // A. The extension's own toolbar action (openPanelOnActionClick), triggered over the pipe.
      try {
        await bs.send('Extensions.triggerAction' as never, { id: EXT, targetId: targetInfo.targetId } as never);
        d['triggerAction'] = 'sent';
        panel = await waitForPage(isPanel, 10_000);
      } catch (e) {
        d['triggerAction'] = `error: ${String((e as Error).message).slice(0, 300)}`;
      }
      d['targetsAfterAction'] = await targets(bs);
      await shot('after-action');
      if (panel) d['method'] = 'A: Extensions.triggerAction';
      // B. chrome.sidePanel.open from an extension page (Playwright evaluate carries a user gesture).
      if (!panel) {
        const helper = await context.newPage();
        try {
          await helper.goto(PANEL_URL);
          const r = await helper.evaluate(async () => {
            const c = (globalThis as unknown as { chrome: { windows: { getCurrent(): Promise<{ id: number }> }; sidePanel: { open(o: { windowId: number }): Promise<void> } } }).chrome;
            try {
              const w = await c.windows.getCurrent();
              await c.sidePanel.open({ windowId: w.id });
              return 'opened';
            } catch (e) {
              return `error: ${String((e as Error).message)}`;
            }
          });
          d['sidePanelOpen'] = r;
          panel = await waitForPage(isPanel, 10_000, [helper]);
          if (panel) {
            d['method'] = 'B: chrome.sidePanel.open from an extension page';
            await helper.close();
          }
        } finally {
          if (panel) d['targetsAfterB'] = await targets(bs);
        }
        // C. The panel document in an ordinary tab: a DEVIATION (not the side panel), kept so later steps still run.
        if (!panel) {
          panel = helper;
          d['method'] = 'C: DEVIATION panel document in a tab';
        }
      }
      await shot('panel-open');
      await panel.waitForLoadState('domcontentloaded');
      d['panelViewportBefore'] = await panel.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      if (String(d['method']).startsWith('A') || String(d['method']).startsWith('B')) {
        // The supervisor's 1280x900 viewport emulation would also apply to the side panel; undo it for the panel only.
        await (await context.newCDPSession(panel)).send('Emulation.clearDeviceMetricsOverride').catch((e: Error) => void (d['clearMetrics'] = e.message));
        d['panelViewportAfter'] = await panel.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      }
      await bs.detach().catch(() => undefined);
      expect(String(d['method'])).toMatch(/^[AB]:/);
    });
  }, 90_000);

  it('2. saves the access key in the panel (fake license; key in the request body only)', async () => {
    await step('save-key', async (d) => {
      const p = panel!;
      await p.locator('input[data-field="accessKey"]').fill(LICENSE_FIXTURE_KEY);
      await p.locator('[data-action="save-key"]').click();
      const btn = p.locator(`[data-action="enable-site"][data-origin="${DEALER_ORIGIN}"]`);
      await btn.waitFor({ state: 'visible', timeout: 20_000 });
      d['licenseCalls'] = fake.license.calls;
      d['siteRows'] = await p.locator('.sites-bar .site-row').allInnerTexts();
      await shot('key-saved');
      expect(fake.license.keyInBody).toBe(true);
      expect(fake.license.keyInUrl).toBe(false);
    });
  }, 60_000);

  it("3. grants the dealer site through Chrome's own permission dialog (X11 click on Allow, the trailing button)", async () => {
    await step('site-permission', async (d) => {
      const p = panel!;
      const x = x11!;
      d['containsBefore'] = await inWorker<boolean>(`chrome.permissions.contains({ origins: [${JSON.stringify(SITE_PATTERN)}] })`);
      const winsBefore = await x.topLevelWindows();
      const screenBefore = await x.capture();
      await p.locator(`[data-action="enable-site"][data-origin="${DEALER_ORIGIN}"]`).click();
      const known = new Set(winsBefore.map((w) => `${w.id}`));
      const plausible = (w: X11Window) => w.viewable && w.width >= 200 && w.width <= 900 && w.height >= 100 && w.height <= 700;
      let dialog: X11Window | undefined;
      const end = Date.now() + 8_000;
      let newWins: X11Window[] = [];
      while (Date.now() < end && !dialog) {
        newWins = (await x.topLevelWindows()).filter((w) => !known.has(`${w.id}`));
        dialog = newWins.find(plausible);
        if (!dialog) await new Promise((r) => setTimeout(r, 100));
      }
      d['newWindows'] = newWins.map((w) => ({ x: w.x, y: w.y, width: w.width, height: w.height, viewable: w.viewable }));
      // Chrome ignores input on a fresh dialog for ~500 ms; capture after it settles.
      await new Promise((r) => setTimeout(r, 1_100));
      let target: { x: number; y: number } | undefined;
      if (dialog) {
        const cx = Math.max(0, dialog.x);
        const cy = Math.max(0, dialog.y);
        const cw = Math.min(dialog.width, x.screenWidth - cx);
        const ch = Math.min(dialog.height, x.screenHeight - cy);
        const img = await x.capture(cx, cy, cw, ch);
        savePng('dialog', img);
        const blobs = dialogButtons(img, { x: 0, y: Math.floor(ch / 2), width: cw, height: ch - Math.floor(ch / 2) });
        d['dialogButtons'] = blobs;
        const row = twoButtonRow(blobs);
        if (row) target = { x: cx + row[1].x + Math.floor(row[1].width / 2), y: cy + row[1].y + Math.floor(row[1].height / 2) };
        d['strategy'] = 'B: new top-level window';
      }
      if (!target) {
        const screenAfter = await x.capture();
        savePng('dialog-screen', screenAfter);
        const box = diffBox(screenBefore, screenAfter);
        d['diffBox'] = box;
        if (box) {
          const blobs = dialogButtons(screenAfter, box);
          d['diffButtons'] = blobs;
          const row = twoButtonRow(blobs);
          if (row) target = { x: row[1].x + Math.floor(row[1].width / 2), y: row[1].y + Math.floor(row[1].height / 2) };
          d['strategy'] = 'A: screen diff (in-frame dialog over a scrim)';
        }
      }
      // Chrome's extension permission prompt makes Deny the filled DEFAULT button; Allow is the tonal one. On Linux the
      // accepting button is the trailing one of the pair (observed headed, Chrome 156), so click by position, never by
      // style, never with Return (Return activates the default, Deny), and verify the grant through the permissions API.
      if (!target) throw new Error('no single two-button row found on the permission dialog');
      d['click'] = target;
      await x.click(target.x, target.y);
      await expect
        .poll(() => inWorker<boolean>(`chrome.permissions.contains({ origins: [${JSON.stringify(SITE_PATTERN)}] })`), { timeout: 10_000, interval: 200 })
        .toBe(true);
      await expect
        .poll(async () => (await inWorker<{ id: string }[]>('chrome.scripting.getRegisteredContentScripts()')).map((s) => s.id), { timeout: 10_000, interval: 200 })
        .toContain(DEALER_SCRIPT_ID);
      d['registeredScripts'] = (await inWorker<{ id: string; matches?: string[] }[]>('chrome.scripting.getRegisteredContentScripts()')).map((s) => ({ id: s.id, matches: s.matches }));
      d['siteRowsAfter'] = await p.locator('.sites-bar .site-row').allInnerTexts();
      await shot('site-granted');
    });
  }, 60_000);

  it('4. "Send to Market Lister" on the fixture dealer vehicle page queues the vehicle', async () => {
    await step('send-to-market-lister', async (d) => {
      const vdp = await context.newPage();
      await vdp.goto(`${DEALER_ORIGIN}${DEALER_VDP_PATH}`, { waitUntil: 'domcontentloaded' });
      const btn = vdp.locator('button.dreidas-vdp-btn');
      await btn.waitFor({ state: 'visible', timeout: 20_000 });
      d['buttonText'] = await btn.innerText();
      await btn.click();
      await expect.poll(async () => (await btn.getAttribute('class')) ?? '', { timeout: 30_000, interval: 200 }).toMatch(/dreidas-(ok|err)/);
      d['buttonClass'] = await btn.getAttribute('class');
      d['buttonTextAfter'] = await btn.innerText();
      await shot('vdp-sent');
      expect(String(d['buttonClass'])).toContain('dreidas-ok');
      const row = panel!.locator(`li.row[data-vin="${FIXTURE_VEHICLE.vin}"]`);
      await row.waitFor({ state: 'visible', timeout: 20_000 });
      d['row'] = await row.innerText();
      await shot('queued');
    });
  }, 90_000);

  it('5. "Fill on Facebook" from the panel queue fills the fake create page', async () => {
    await step('fill', async (d) => {
      const before = context.pages();
      await panel!.locator(`li.row[data-vin="${FIXTURE_VEHICLE.vin}"] [data-action="fill"]`).click();
      fbPage = await waitForPage((p) => p.url().includes('/marketplace/create/'), 20_000, before);
      if (!fbPage) throw new Error('no create page opened');
      d['createUrl'] = originPath(fbPage.url());
      const status = fbPage.locator('#dreidas-fb-status');
      await status.waitFor({ state: 'visible', timeout: 30_000 });
      await expect.poll(async () => (await status.innerText().catch(() => '')).trim(), { timeout: 90_000, interval: 250 }).not.toMatch(/^$|Filling/);
      d['status'] = await status.innerText();
      // task str-7: read the form the way the Store finds its fields (the operator's own reader), not by a fixture class.
      const form = await readStoreForm(fbPage);
      d['form'] = { Year: form.Year, Make: form.Make, Model: form.Model.map((h) => h.value?.slice(0, 200) ?? null) };
      await shot('filled');
      expect(form.Year).toHaveLength(1);
      expect(form.Make).toHaveLength(1);
      expect(form.Model).toHaveLength(1);
      expect(comboMatches(form.Year[0]!.combo ?? '', 'Year', String(FIXTURE_VEHICLE.year), false)).toBe(true);
      expect(comboMatches(form.Make[0]!.combo ?? '', 'Make', FIXTURE_VEHICLE.make, true)).toBe(true);
      expect(form.Model[0]!.value).toContain(FIXTURE_VEHICLE.model);
    });
  }, 150_000);

  it('6. Publish on the FAKE create page (D35 development test): one publish, the extension records the post', async () => {
    await step('publish', async (d) => {
      const p = fbPage!;
      fake.market.publishMode = 'success';
      const before = fake.market.publishes.length;
      await p.locator('[aria-label="Next"]').click();
      await p.locator('[aria-label="Publish"]').click();
      await expect.poll(() => fake.market.publishes.length, { timeout: 15_000, interval: 100 }).toBe(before + 1);
      d['publishedTitle'] = fake.market.publishes.at(-1);
      const status = p.locator('#dreidas-fb-status');
      await expect.poll(async () => (await status.innerText().catch(() => '')).trim(), { timeout: 30_000, interval: 250 }).toMatch(/^Posted/);
      d['status'] = await status.innerText();
      const row = panel!.locator(`li.row[data-vin="${FIXTURE_VEHICLE.vin}"]`);
      await expect.poll(async () => (await row.getAttribute('class')) ?? '', { timeout: 15_000, interval: 250 }).toContain('row--posted');
      d['rowClass'] = await row.getAttribute('class');
      await shot('posted');
      await new Promise((r) => setTimeout(r, 2_000));
      expect(fake.market.publishes.length).toBe(before + 1);
    });
  }, 90_000);

  it('7. nothing left the fake and no log line carries the license key or the password', () => {
    flush();
    expect(fake.outsideHits).toEqual([]);
    expect(foreign).toEqual([]);
    expect(misrouted).toEqual([]);
    expect(fake.license.keyInUrl).toBe(false);
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      expect(line.includes(LICENSE_FIXTURE_KEY), 'a log line carries the license key').toBe(false);
      expect(line.includes(FAKE_FB_USER.password), 'a log line carries the password').toBe(false);
    }
  });
});
