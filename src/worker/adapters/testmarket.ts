import type { Page, Request } from 'playwright';
import type { InboxThread, ListingPackage, SessionState } from '../../shared/protocol.js';
import { testmarketAddressProblem } from '../../shared/test-hosts.js';
import {
  ActionNotConfirmedError,
  AddressNotApprovedError,
  AmbiguousListingError,
  SessionLostError,
  type AdapterContext,
  type FoundListing,
  type MarketplaceAdapter,
} from './types.js';

/**
 * Adapter for testmarket, the marketplace-like app we own. It drives the real UI through the account's persistent
 * browser exactly as the account owner would, and reads state back with separate page loads for verification.
 * It never touches testmarket's /_ _control API (that is the test oracle).
 */

const NAV_TIMEOUT_MS = 15_000;
const SUBMIT_TIMEOUT_MS = 20_000;
const ERROR_PAGE_WAIT_MS = 5_000;

/**
 * After a failed navigation Chromium puts up its own error page (chrome-error://chromewebdata/) a moment later. Wait
 * for it to land before anything else navigates this tab: a read started earlier would be interrupted by it, and the
 * interrupted read could even land later and cut off the next one (found by the fault suite's S1).
 */
async function waitForErrorPage(page: Page): Promise<void> {
  const deadline = Date.now() + ERROR_PAGE_WAIT_MS;
  while (!page.url().startsWith('chrome-error:') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
}

function urlFor(ctx: AdapterContext, pathname: string): string {
  if (!ctx.account.platform_base_url) throw new Error('account has no platform_base_url');
  // Second guard after the cloud's: never open a page outside our own test app, even for an old account row.
  const problem = testmarketAddressProblem(ctx.account.platform_base_url);
  if (problem) throw new AddressNotApprovedError(`a testmarket account's web address ${problem}`);
  return new URL(pathname, ctx.account.platform_base_url).toString();
}

async function blockingSessionState(page: Page): Promise<SessionState | null> {
  if ((await page.locator('[data-testid=security-check]').count()) > 0) return 'CHALLENGED';
  if (new URL(page.url()).pathname === '/login') return 'LOGGED_OUT';
  return null;
}

/** Navigate, then refuse to continue if the platform is asking for sign-in or a security check. */
async function open(ctx: AdapterContext, pathname: string): Promise<number> {
  const response = await ctx.page.goto(urlFor(ctx, pathname), { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  const blocked = await blockingSessionState(ctx.page);
  if (blocked) throw new SessionLostError(blocked);
  return response?.status() ?? 0;
}

/**
 * Click a submit button and wait for the next page. A failed navigation (connection dropped) or an unexpected page
 * raises ActionNotConfirmedError: the platform may or may not have applied the change.
 */
async function submitAndConfirm(page: Page, selector: string, successPath: RegExp): Promise<void> {
  let onFailed: ((request: Request) => void) | undefined;
  const failed = new Promise<never>((_, reject) => {
    onFailed = (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        reject(new ActionNotConfirmedError(`navigation failed: ${request.failure()?.errorText ?? 'unknown error'}`));
      }
    };
    page.on('requestfailed', onFailed);
  });
  failed.catch(() => undefined);
  const loaded = page.waitForEvent('domcontentloaded', { timeout: SUBMIT_TIMEOUT_MS });
  loaded.catch(() => undefined);
  try {
    await page.click(selector, { noWaitAfter: true, timeout: NAV_TIMEOUT_MS });
    await Promise.race([loaded, failed]);
  } catch (err) {
    if (err instanceof ActionNotConfirmedError) {
      await waitForErrorPage(page); // the navigation failed: let the browser's error page land first
      throw err;
    }
    throw new ActionNotConfirmedError(`no confirmation page: ${(err as Error).message}`);
  } finally {
    if (onFailed) page.off('requestfailed', onFailed);
  }
  const pathname = new URL(page.url()).pathname;
  if (!successPath.test(pathname)) throw new ActionNotConfirmedError(`unexpected page after submit: ${pathname}`);
}

async function fillListingForm(ctx: AdapterContext, pkg: ListingPackage, withPhotos: boolean): Promise<void> {
  const fields: Record<string, string> = {
    title: pkg.title,
    year: String(pkg.year),
    make: pkg.make,
    model: pkg.model,
    trim: pkg.trim,
    mileage: String(pkg.mileage),
    price: String(pkg.price_usd),
    vin: pkg.vin,
    stock: pkg.stock_number,
  };
  for (const [name, value] of Object.entries(fields)) await ctx.page.fill(`input[name=${name}]`, value);
  await ctx.page.fill('textarea[name=description]', pkg.description);
  if (withPhotos && pkg.photos.length > 0) {
    const files = await Promise.all(
      pkg.photos.map(async (photo, i) => ({
        name: `photo-${i + 1}.${photo.content_type.split('/')[1] ?? 'jpg'}`,
        mimeType: photo.content_type,
        buffer: await ctx.photoBytes(photo),
      })),
    );
    await ctx.page.setInputFiles('input[name=photos]', files);
  }
}

async function readListingPage(ctx: AdapterContext): Promise<FoundListing> {
  const data = await ctx.page.$eval('[data-testid=listing]', (el) => {
    const node = el as HTMLElement;
    return {
      dataset: { ...node.dataset },
      title: node.querySelector('[data-testid=listing-title]')?.textContent ?? '',
      description: node.querySelector('[data-testid=listing-description]')?.textContent ?? '',
      photos: [...node.querySelectorAll('[data-testid=listing-photo]')].map((p) => (p as HTMLElement).dataset['sha256'] ?? ''),
    };
  });
  const d = data.dataset;
  return {
    external_listing_id: d['listingId'] ?? '',
    external_url: ctx.page.url(),
    status: d['status'] ?? 'UNKNOWN',
    version: d['version'] ? Number(d['version']) : null,
    fields: {
      title: data.title.trim(),
      year: Number(d['year']),
      make: d['make'] ?? '',
      model: d['model'] ?? '',
      trim: d['trim'] ?? '',
      mileage: Number(d['mileage']),
      price_usd: Number(d['price']),
      vin: d['vin'] ?? '',
      stock_number: d['stock'] ?? '',
      description: data.description,
      photo_sha256s: data.photos,
    },
  };
}

export const testmarketAdapter: MarketplaceAdapter = {
  platform: 'testmarket',
  absenceIsDefinitive: true,

  async checkSession(ctx) {
    await ctx.page.goto(urlFor(ctx, '/listings/mine'), { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    const blocked = await blockingSessionState(ctx.page);
    if (blocked) return blocked;
    const handle = (await ctx.page.locator('[data-testid=current-user]').first().textContent())?.trim() ?? '';
    if (ctx.account.expected_handle && handle !== ctx.account.expected_handle) return 'WRONG_ACCOUNT';
    return 'LOGGED_IN';
  },

  async findListing(ctx, ref) {
    await open(ctx, '/listings/mine');
    const rows = await ctx.page.$$eval('[data-testid=listing-row]', (els) => els.map((e) => ({ ...(e as HTMLElement).dataset })));
    const active = rows.filter((r) => r['vin'] === ref.vin && r['stock'] === ref.stock_number && r['status'] === 'ACTIVE');
    if (active.length > 1) throw new AmbiguousListingError(`${active.length} active listings for ${ref.vin}/${ref.stock_number}`);
    if (active.length === 0) return null;
    return this.getListing(ctx, active[0]!['listingId'] ?? '');
  },

  async getListing(ctx, externalId) {
    const status = await open(ctx, `/listings/${encodeURIComponent(externalId)}`);
    if (status === 404) return null;
    if (status >= 400) throw new Error(`listing page returned ${status}`);
    return readListingPage(ctx);
  },

  async createListing(ctx, pkg) {
    await open(ctx, '/listings/new');
    await fillListingForm(ctx, pkg, true);
    await submitAndConfirm(ctx.page, '[data-testid=listing-submit]', /^\/listings\/tml_[a-z0-9]+$/);
  },

  async updateListing(ctx, externalId, pkg) {
    const current = await this.getListing(ctx, externalId);
    if (!current) throw new Error(`listing ${externalId} not found`);
    const photosChanged = current.fields.photo_sha256s.join(',') !== pkg.photos.map((p) => p.sha256).join(',');
    const status = await open(ctx, `/listings/${encodeURIComponent(externalId)}/edit`);
    if (status >= 400) throw new Error(`edit page returned ${status}`);
    await fillListingForm(ctx, pkg, photosChanged);
    await submitAndConfirm(ctx.page, '[data-testid=listing-submit]', new RegExp(`^/listings/${externalId}$`));
  },

  async retireListing(ctx, externalId) {
    const status = await open(ctx, `/listings/${encodeURIComponent(externalId)}`);
    if (status >= 400) throw new Error(`listing page returned ${status}`);
    await submitAndConfirm(ctx.page, '[data-testid=retire-submit]', new RegExp(`^/listings/${externalId}$`));
  },

  async readInbox(ctx) {
    await open(ctx, '/inbox');
    const rows = await ctx.page.$$eval('[data-testid=thread-row]', (els) => els.map((e) => ({ ...(e as HTMLElement).dataset })));
    const threads: InboxThread[] = [];
    for (const row of rows) {
      const threadId = row['threadId'] ?? '';
      await open(ctx, `/inbox/${encodeURIComponent(threadId)}`);
      const messages = await ctx.page.$$eval('[data-testid=message]', (els) =>
        els.map((e) => {
          const node = e as HTMLElement;
          return { id: node.dataset['messageId'] ?? '', direction: node.dataset['direction'] ?? '', sentAt: node.dataset['sentAt'] ?? null, body: node.querySelector('.body')?.textContent ?? '' };
        }),
      );
      threads.push({
        external_thread_id: threadId,
        external_listing_id: row['listingId'] ?? null,
        buyer_handle: row['buyer'] ?? '',
        messages: messages.map((m) => ({ external_message_id: m.id, direction: m.direction === 'BUYER' ? 'IN' : 'OUT', body: m.body, sent_at: m.sentAt })),
      });
    }
    return threads;
  },

  async sendReply(ctx, threadId, text) {
    await open(ctx, `/inbox/${encodeURIComponent(threadId)}`);
    await ctx.page.fill('textarea[name=body]', text);
    await submitAndConfirm(ctx.page, '[data-testid=reply-submit]', new RegExp(`^/inbox/${threadId}$`));
  },

  async findReply(ctx, threadId, afterMessageId, text) {
    await open(ctx, `/inbox/${encodeURIComponent(threadId)}`);
    const messages = await ctx.page.$$eval('[data-testid=message]', (els) =>
      els.map((e) => ({ id: (e as HTMLElement).dataset['messageId'] ?? '', direction: (e as HTMLElement).dataset['direction'] ?? '', body: e.querySelector('.body')?.textContent ?? '' })),
    );
    const start = messages.findIndex((m) => m.id === afterMessageId);
    if (start < 0) return null;
    const reply = messages.slice(start + 1).find((m) => m.direction === 'SELLER' && m.body.trim() === text.trim());
    return reply ? { external_message_id: reply.id } : null;
  },
};
