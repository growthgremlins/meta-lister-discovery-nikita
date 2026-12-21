import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

/** The two widths every dashboard screenshot is taken at: a laptop and a phone. */
export const VIEWPORTS = [
  { label: '1280', width: 1280, height: 900 },
  { label: '390', width: 390, height: 844 },
] as const;

export interface PageView {
  status: number;
  /** The page's visible text (from the 1280 px view). */
  text: string;
  /** Screenshot files written for this visit, one per viewport (empty without a name). */
  shots: string[];
}

/**
 * A staff member looking at the operator dashboard in a real browser (Playwright Chromium, not the worker's): signs in
 * through the sign-in form once per viewport, then visits pages and takes full-page screenshots at 1280 and 390 px.
 * The browser keeps the session cookie only in memory and is closed at the end. Testmarket only.
 */
export class DashboardViewer {
  private constructor(
    private readonly browser: Browser,
    private readonly views: { label: string; context: BrowserContext; page: Page }[],
    readonly base: string,
    private readonly shotsDir: string,
  ) {}

  static async open(base: string, login: { email: string; password: string }, shotsDir: string): Promise<DashboardViewer> {
    mkdirSync(shotsDir, { recursive: true });
    const browser = await chromium.launch({ headless: true });
    const views: { label: string; context: BrowserContext; page: Page }[] = [];
    try {
      for (const vp of VIEWPORTS) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();
        await page.goto(`${base}/admin/login`, { waitUntil: 'domcontentloaded' });
        await page.fill('input[name=email]', login.email);
        await page.fill('input[name=password]', login.password);
        await Promise.all([page.waitForURL((url) => url.pathname.startsWith('/admin/') && url.pathname !== '/admin/login'), page.click('button[type=submit]')]);
        views.push({ label: vp.label, context, page });
      }
    } catch (err) {
      await browser.close();
      throw err;
    }
    return new DashboardViewer(browser, views, base, shotsDir);
  }

  /** Opens `pathname` in every viewport; with a name, saves <name>-1280.jpg and <name>-390.jpg (JPEG, to keep the evidence small). */
  async visit(pathname: string, shotName?: string): Promise<PageView> {
    let status = 0;
    let text = '';
    const shots: string[] = [];
    for (const view of this.views) {
      const response = await view.page.goto(this.base + pathname, { waitUntil: 'domcontentloaded' });
      if (view.label === VIEWPORTS[0].label) {
        status = response?.status() ?? 0;
        text = await view.page.innerText('body');
      }
      if (shotName) {
        const file = path.join(this.shotsDir, `${shotName}-${view.label}.jpg`);
        await view.page.screenshot({ path: file, fullPage: true, type: 'jpeg', quality: 70 });
        shots.push(file);
      }
    }
    return { status, text, shots };
  }

  /** The HTTP status of one page in the 1280 px view, without a screenshot. */
  async status(pathname: string): Promise<number> {
    const response = await this.views[0]!.page.goto(this.base + pathname, { waitUntil: 'domcontentloaded' });
    return response?.status() ?? 0;
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}
