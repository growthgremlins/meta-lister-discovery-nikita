import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { keepStorePanelSize, restoreStorePanelViewport, storePanelUrl } from '../src/worker/browser.js';

// Issue #438: the launch viewport (1280x900) is applied to every page target, the Store's side panel included, so a
// panel about 360 px wide was laid out for 1280 px and cut off on the right in live view. keepStorePanelSize runs only
// while an admin is in control (test/worker.take-control.test.ts); here it is tested on its own.

const EXT = 'hjioofifbjbeieneiaebbfglmjfahlio';
const PANEL = `chrome-extension://${EXT}/src/panel/index.html`;
const FACEBOOK = 'https://www.facebook.com/marketplace/you/selling';
const CLEAR = 'Emulation.clearDeviceMetricsOverride';
const SET = 'Emulation.setDeviceMetricsOverride';
// A clear alone does nothing from a session that set no override (the real-browser test below): the all-zero override
// ("not overridden") comes first.
const RELEASE = [`${SET} {"width":0,"height":0,"deviceScaleFactor":0,"mobile":false}`, `${CLEAR} undefined`];

class FakeCdp {
  readonly sent: string[] = [];
  detached = false;
  constructor(
    readonly page: FakePage,
    private readonly failSend: boolean,
  ) {}
  async send(method: string, params?: unknown): Promise<unknown> {
    this.sent.push(`${method} ${JSON.stringify(params)}`);
    if (this.failSend) throw new Error('Target closed');
    return {};
  }
  async detach(): Promise<void> {
    this.detached = true;
  }
}

class FakePage extends EventEmitter {
  closed = false;
  private readonly main = { name: 'main' };
  constructor(private address: string) {
    super();
  }
  url(): string {
    return this.address;
  }
  isClosed(): boolean {
    return this.closed;
  }
  mainFrame(): unknown {
    return this.main;
  }
  /** The page itself lands on another document (or reloads the same one). */
  navigate(address: string): void {
    this.address = address;
    this.emit('framenavigated', this.main);
  }
  /** A frame inside the page navigates; the page's own address stays. */
  navigateChild(): void {
    this.emit('framenavigated', { name: 'child' });
  }
}

class FakeContext extends EventEmitter {
  readonly sessions: FakeCdp[] = [];
  failAttach = false;
  failSend = false;
  constructor(private readonly pageList: FakePage[] = []) {
    super();
  }
  pages(): FakePage[] {
    return this.pageList.filter((p) => !p.closed);
  }
  async newCDPSession(page: FakePage): Promise<FakeCdp> {
    if (this.failAttach) throw new Error('Target closed');
    const cdp = new FakeCdp(page, this.failSend);
    this.sessions.push(cdp);
    return cdp;
  }
  /** A page opens after launch: a job, a person through take control, or the browser restoring it. */
  open(address: string): FakePage {
    const page = new FakePage(address);
    this.pageList.push(page);
    this.emit('page', page);
    return page;
  }
  /** How often this page had the viewport override cleared. */
  cleared(page: FakePage): number {
    return this.sessions.filter((s) => s.page === page && JSON.stringify(s.sent) === JSON.stringify(RELEASE)).length;
  }
  asContext(): BrowserContext {
    return this as unknown as BrowserContext;
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the Store side panel keeps its own size (issue #438)', () => {
  it('uses the panel address the Store adapter opens', () => {
    expect(storePanelUrl(EXT)).toBe(PANEL);
  });

  it('a panel that opens after launch has the override cleared, and the session is let go', async () => {
    const context = new FakeContext([new FakePage(FACEBOOK)]);
    keepStorePanelSize(context.asContext(), PANEL);
    const panel = context.open(PANEL);
    await settle();
    expect(context.cleared(panel)).toBe(1);
    expect(context.sessions).toHaveLength(1);
    expect(context.sessions[0]!.sent).toEqual(RELEASE);
    expect(context.sessions[0]!.detached).toBe(true);
  });

  it('a panel that is already open at launch is cleared', async () => {
    const panel = new FakePage(PANEL);
    const context = new FakeContext([new FakePage(FACEBOOK), panel]);
    keepStorePanelSize(context.asContext(), PANEL);
    await settle();
    expect(context.cleared(panel)).toBe(1);
    expect(context.sessions).toHaveLength(1);
  });

  it('ordinary tabs keep the launch viewport: nothing is sent to them', async () => {
    const context = new FakeContext([new FakePage(FACEBOOK), new FakePage('about:blank')]);
    keepStorePanelSize(context.asContext(), PANEL);
    context.open(FACEBOOK);
    context.open('https://dealer.example/inventory/1');
    // Another page of the same extension, and the same path in another extension, are tabs too.
    context.open(`chrome-extension://${EXT}/src/options/index.html`);
    context.open('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/panel/index.html');
    const tab = context.open('about:blank');
    tab.navigate(FACEBOOK);
    tab.navigate(`${FACEBOOK}?tab=active`);
    await settle();
    expect(context.sessions).toHaveLength(0);
  });

  it('a tab whose own address becomes the panel is cleared then; a frame inside a tab is no reason', async () => {
    const context = new FakeContext();
    keepStorePanelSize(context.asContext(), PANEL);
    const page = context.open('about:blank');
    page.navigateChild();
    await settle();
    expect(context.sessions).toHaveLength(0);
    page.navigate(PANEL);
    await settle();
    expect(context.cleared(page)).toBe(1);
  });

  it('a panel that reloads is cleared again; once it shows something else it is left alone', async () => {
    const context = new FakeContext();
    keepStorePanelSize(context.asContext(), PANEL);
    const panel = context.open(PANEL);
    await settle();
    panel.navigate(`${PANEL}#/settings`);
    await settle();
    expect(context.cleared(panel)).toBe(2);
    panel.navigateChild();
    panel.navigate(FACEBOOK);
    await settle();
    expect(context.cleared(panel)).toBe(2);
    expect(context.sessions.every((s) => s.detached)).toBe(true);
  });

  it('once stopped, nothing is touched any more: not a new panel, not a navigation of an open one', async () => {
    const context = new FakeContext();
    const stop = keepStorePanelSize(context.asContext(), PANEL);
    const panel = context.open(PANEL);
    await stop();
    expect(context.cleared(panel)).toBe(1); // what was under way is finished by the time stop resolves
    panel.navigate(PANEL);
    const later = context.open(PANEL);
    await settle();
    expect(context.cleared(panel)).toBe(1);
    expect(context.cleared(later)).toBe(0);
    expect(context.listenerCount('page')).toBe(0);
    expect(panel.listenerCount('framenavigated')).toBe(0);
  });

  it('a closed panel is skipped', async () => {
    const panel = new FakePage(PANEL);
    const context = new FakeContext([panel]);
    keepStorePanelSize(context.asContext(), PANEL);
    await settle();
    panel.closed = true;
    panel.navigate(PANEL);
    await settle();
    expect(context.cleared(panel)).toBe(1);
  });

  it('a panel that cannot be reached is skipped without an error, and the next one is still cleared', async () => {
    const context = new FakeContext();
    keepStorePanelSize(context.asContext(), PANEL);
    context.failAttach = true;
    const gone = context.open(PANEL);
    await settle();
    expect(context.cleared(gone)).toBe(0);

    context.failAttach = false;
    context.failSend = true;
    const closing = context.open(PANEL);
    await settle();
    // The first command failed: nothing more is sent, and the session is still let go.
    expect(context.sessions.at(-1)!.page).toBe(closing);
    expect(context.sessions.at(-1)!.sent).toEqual([RELEASE[0]]);
    expect(context.sessions.at(-1)!.detached).toBe(true);

    context.failSend = false;
    const panel = context.open(PANEL);
    await settle();
    expect(context.cleared(panel)).toBe(1);
  });
});

// The same function on a real (headless) Chromium, with a stand-in address for the panel: no extension is loaded here.
// It shows what the stand-ins cannot: the override is already on the page when the context reports it, which CDP
// commands take it away, and that Playwright puts it back on every navigation. Playwright sizes each window to the
// launch viewport, so the test resizes a page's window: a page with the override ignores that and stays 1280x900, a
// page without it follows its window.
describe('with a real browser: the watched address loses the launch viewport, tabs keep it', () => {
  const LAUNCH = { w: 1280, h: 900 };
  const WATCHED = 'https://panel.test/src/panel/index.html';
  const size = (p: Page): Promise<{ w: number; h: number }> => p.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const POLL = { timeout: 10_000 };

  it('opened by a page (not by the worker), navigated to, reloaded and left', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'panel-viewport-'));
    const context = await chromium.launchPersistentContext(dir, { headless: true, viewport: { width: LAUNCH.w, height: LAUNCH.h } });
    const resizeWindow = async (p: Page, width: number, height: number): Promise<void> => {
      const cdp = await context.newCDPSession(p);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width, height } });
      await cdp.detach();
    };
    /** No override: the page is laid out for its window, whatever size that gets. */
    const followsItsWindow = async (p: Page, width: number, height: number): Promise<void> => {
      // Retried: right after a navigation the release may not have been sent yet, and the resize must come after it.
      await expect
        .poll(async () => {
          await resizeWindow(p, width + 1, height + 1);
          await resizeWindow(p, width, height);
          return size(p);
        }, POLL)
        .toEqual({ w: width, h: height });
    };
    /** The override is on: the page ignores its window and stays at the launch viewport. */
    const keepsLaunchViewport = async (p: Page, width: number, height: number): Promise<void> => {
      await resizeWindow(p, width, height);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await size(p)).toEqual(LAUNCH);
    };
    try {
      await context.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>stand-in</title>' }));
      const stop = keepStorePanelSize(context, WATCHED);
      const tab = context.pages()[0] ?? (await context.newPage());
      await tab.goto('https://tab.test/');
      await keepsLaunchViewport(tab, 700, 500);

      // Why the all-zero override is sent first: the clear alone, from a session that set nothing, changes nothing.
      const cdp = await context.newCDPSession(tab);
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
      await keepsLaunchViewport(tab, 690, 490);

      const [opened] = await Promise.all([context.waitForEvent('page'), tab.evaluate((u) => void window.open(u), WATCHED)]);
      await opened.waitForLoadState();
      await followsItsWindow(opened, 700, 500);

      const other = await context.newPage();
      await other.goto('https://tab.test/other');
      await keepsLaunchViewport(other, 700, 500);
      await other.goto(WATCHED);
      await followsItsWindow(other, 680, 480);
      await other.reload();
      await followsItsWindow(other, 660, 460);
      // Leaving the watched address: Playwright's own override is back, and nothing takes it away again.
      await other.goto('https://tab.test/other');
      await keepsLaunchViewport(other, 640, 440);

      // The put-back when take control ends: the watcher stops, the page is reloaded and has the launch viewport again.
      await followsItsWindow(opened, 720, 520);
      await stop();
      await restoreStorePanelViewport(context, WATCHED);
      expect(opened.isClosed()).toBe(false);
      await keepsLaunchViewport(opened, 700, 500);

      await keepsLaunchViewport(tab, 680, 480);
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
