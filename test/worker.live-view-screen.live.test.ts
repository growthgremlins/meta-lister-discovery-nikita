import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jpeg from 'jpeg-js';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import type { Logger } from '../src/shared/log.js';
import type { DeviceLiveViewMessage } from '../src/shared/protocol.js';
import { ScreenViewSession } from '../src/worker/live-view-screen.js';
import { headedDescribe } from './helpers/headed.js';

/*
 * The whole-screen live view on a real Xvfb with a real headed Chromium: the picture is the browser window (larger
 * than the page, so it has the browser's own top part), and take control clicks and types on that screen, in the page
 * and in the address bar. Linux only, like the other headed tests.
 */

const logger: Logger = { log: () => undefined, child: () => logger } as unknown as Logger;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(50);
  }
}

headedDescribe('whole-screen live view on a real display', () => {
  it('shows the browser window with its own top part, and control clicks and types in the page and the address bar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreidas-screenview-'));
    const provider = new XvfbDisplayProvider({ runtimeDir: dir });
    const lease = await provider.acquire('screen-view-acct');
    const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
      headless: false,
      viewport: null,
      args: ['--window-position=0,0', '--window-size=1000,700'],
      env: { ...process.env, DISPLAY: lease.display, XAUTHORITY: lease.xauthorityPath },
    });
    const frames: Buffer[] = [];
    const control: DeviceLiveViewMessage[] = [];
    const session = new ScreenViewSession({
      accountId: 'screen-view-acct',
      screen: { display: lease.display, xauthorityPath: lease.xauthorityPath, width: 1920, height: 1080 },
      quality: 'full',
      transport: { sendFrame: (b) => (frames.push(b), true), sendControl: (m) => void control.push(m) },
      logger,
      isOpen: () => true,
      control: { isBusy: () => false },
      insertText: async (text) => {
        const page = context.pages()[0]!;
        if (!(await page.evaluate('document.hasFocus()'))) return;
        const cdp = await context.newCDPSession(page);
        await cdp.send('Input.insertText', { text });
        await cdp.detach();
      },
    });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.setContent('<body style="margin:0"><textarea id="t" style="width:100vw;height:100vh;font-size:30px"></textarea></body>');
      const inner = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight, ow: window.outerWidth, oh: window.outerHeight }));
      await session.start();
      await until(() => frames.length >= 1);
      const first = jpeg.decode(frames[0]!);
      // The picture is the window, not the page: taller than the page by the tab strip and the address bar.
      expect(first.width).toBeGreaterThanOrEqual(inner.w);
      expect(first.height).toBeGreaterThan(inner.h + 40);
      expect(first.width).toBeLessThan(1920);

      await session.handle({ type: 'control', active: true });
      expect(control.at(-1)).toEqual({ type: 'control', active: true, blank: false });
      const at = (x: number, y: number) => ({ x: x / first.width, y: y / first.height });
      const click = async (x: number, y: number) => {
        await session.handle({ type: 'mouse', action: 'down', ...at(x, y), button: 'left', click_count: 1 });
        await session.handle({ type: 'mouse', action: 'up', ...at(x, y), button: 'left', click_count: 1 });
      };
      // Chromium drops pointer input that arrives before it has drawn its first frame. On a display with no GPU that can
      // be a second or more after its window is on the screen: the GPU process gives up ("Exiting GPU process due to
      // errors during initialization") and the browser starts drawing again in software. Until then the window is
      // blank, and a click is lost for good. CI run 47482716267 shows both outcomes: a blank first picture and no event
      // in the page, or a drawn first picture and the click landing. A browser started cold (the first headed one on
      // the machine, as in unit shard 1) lost the click every time. So move the pointer through the session until the
      // page sees it move, and click after that. On cold runners (run 47483780778) the first move landed about 0.1 s after
      // the GPU process gave up, up to 5.5 s into the wait, hence the longer limit; a warm browser needs one or two moves.
      await page.evaluate(() => document.addEventListener('mousemove', (e) => e.isTrusted && (document.body.dataset['moved'] = '1')));
      let wiggle = 0;
      await until(async () => {
        await session.handle({ type: 'mouse', action: 'move', ...at(first.width / 2 + (wiggle++ % 2 === 0 ? 10 : -10), first.height - inner.h / 2), button: 'none', click_count: 0 });
        return (await page.evaluate(() => document.body.dataset['moved'])) === '1';
      }, 30_000);
      // In the page: the text area fills it, so the middle of the lower half of the window is inside it.
      await click(first.width / 2, first.height - inner.h / 2);
      // insertText drops text while the page has no focus, so wait for the click to land on the text area before typing
      // (the address bar step below waits too).
      await until(() => page.evaluate(() => document.hasFocus() && document.activeElement?.id === 't'));
      await session.handle({ type: 'text', text: 'Hi There 5! é€' });
      await session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
      await session.handle({ type: 'text', text: 'x' });
      await until(async () => (await page.inputValue('#t')) === 'Hi There 5! é€\nx');

      // In the browser's own part: the address bar sits in the top part, above the page. Type an address and go.
      await click(first.width / 2, first.height - inner.h - 22);
      await sleep(300);
      await session.handle({ type: 'text', text: 'data:text/html,<title>went-thereé</title>' });
      await session.handle({ type: 'key', key: 'Enter', modifiers: 0 });
      // The é was typed while the address bar had the focus: it is left out, and it did not land in the page either.
      await until(async () => (await page.title()) === 'went-there');

      // A changed screen gave new pictures along the way.
      expect(frames.length).toBeGreaterThan(1);
      await session.handle({ type: 'viewer', connected: false });
      expect(await session.done).toBe('VIEWER_LEFT');
    } finally {
      await session.stop('TEST_OVER');
      await context.close().catch(() => undefined);
      await lease.release().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
