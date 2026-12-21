import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifyPassword } from '../shared/crypto.js';
import {
  HttpError,
  parseCookies,
  readForm,
  readJson,
  redirect,
  Router,
  sendBytes,
  sendHtml,
  sendJson,
  serializeCookie,
  startHttpServer,
  type RouteContext,
  type ServerTls,
} from '../shared/http.js';
import {
  errorPage,
  inboxPage,
  listingFormPage,
  listingPage,
  loginPage,
  myListingsPage,
  securityCheckPage,
  threadPage,
} from './pages.js';
import { SESSION_SECONDS, TestmarketStore, type TmListing, type TmListingFields, type TmPhoto, type TmUser } from './store.js';

export interface TestmarketOptions {
  controlToken: string;
  port?: number;
  host?: string;
  /** Serve HTTPS (optional, tests). A browser that opens it must trust the certificate's CA. */
  tls?: ServerTls;
}

export interface TestmarketServer {
  url: string;
  store: TestmarketStore;
  close(): Promise<void>;
}

type AuthedContext = RouteContext & { user: TmUser };

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

export async function createTestmarketServer(opts: TestmarketOptions): Promise<TestmarketServer> {
  const store = new TestmarketStore();
  const router = new Router();

  const authed =
    (handler: (ctx: AuthedContext) => unknown) =>
    async (ctx: RouteContext): Promise<void> => {
      const sid = parseCookies(ctx.req.headers.cookie)['tm_sid'];
      const user = sid ? store.userForSession(sid) : undefined;
      if (!user) return redirect(ctx.res, `/login?next=${encodeURIComponent(ctx.url.pathname)}`);
      if (user.challenged) return sendHtml(ctx.res, 200, securityCheckPage(user));
      await handler({ ...ctx, user });
    };

  const ownedListing = (ctx: AuthedContext): TmListing => {
    const listing = store.listings.get(ctx.params['id'] ?? '');
    if (!listing) throw new HttpError(404, 'NO_SUCH_LISTING');
    if (listing.ownerUserId !== ctx.user.userId) throw new HttpError(403, 'NOT_YOUR_LISTING');
    return listing;
  };

  router.get('/login', ({ res, url }) => sendHtml(res, 200, loginPage({ next: url.searchParams.get('next') ?? '' })));

  router.post('/login', async ({ req, res }) => {
    const form = await readForm(req, 100_000);
    const user = store.findUserByUsername(String(form.get('username') ?? ''));
    if (!user || !verifyPassword(String(form.get('password') ?? ''), user.passwordHash)) {
      return sendHtml(res, 401, loginPage({ error: 'Wrong username or password.' }));
    }
    const sid = store.createSession(user.userId);
    res.setHeader('set-cookie', serializeCookie('tm_sid', sid, { maxAgeSeconds: SESSION_SECONDS, httpOnly: true }));
    const next = String(form.get('next') ?? '');
    redirect(res, next.startsWith('/') && !next.startsWith('//') ? next : '/listings/mine');
  });

  router.post('/logout', ({ req, res }) => {
    const sid = parseCookies(req.headers.cookie)['tm_sid'];
    if (sid) store.sessions.delete(sid);
    res.setHeader('set-cookie', serializeCookie('tm_sid', '', { maxAgeSeconds: 0, httpOnly: true }));
    redirect(res, '/login');
  });

  router.get('/', authed(({ res }) => redirect(res, '/listings/mine')));
  router.get('/listings/mine', authed(({ res, user }) => sendHtml(res, 200, myListingsPage(user, store.listingsOwnedBy(user.userId)))));
  router.get('/listings/new', authed(({ res, user }) => sendHtml(res, 200, listingFormPage(user))));

  router.post(
    '/listings',
    authed(async ({ req, res, user }) => {
      const form = await readForm(req);
      const fields = listingFields(form);
      const photos = await formPhotos(store, form);
      const listing = store.createListing(user.userId, fields, photos);
      redirect(res, `/listings/${listing.listingId}`);
    }),
  );

  router.get(
    '/listings/:id',
    authed(({ res, user, params }) => {
      const listing = store.listings.get(params['id'] ?? '');
      if (!listing) throw new HttpError(404, 'NO_SUCH_LISTING');
      sendHtml(res, 200, listingPage(user, listing, store.photosFor(listing)));
    }),
  );

  router.get('/listings/:id/edit', authed((ctx) => sendHtml(ctx.res, 200, listingFormPage(ctx.user, ownedListing(ctx)))));

  router.post(
    '/listings/:id',
    authed(async (ctx) => {
      const listing = ownedListing(ctx);
      if (listing.status !== 'ACTIVE') throw new HttpError(409, 'LISTING_NOT_ACTIVE');
      const form = await readForm(ctx.req);
      store.updateListing(listing, listingFields(form), await formPhotos(store, form));
      redirect(ctx.res, `/listings/${listing.listingId}`);
    }),
  );

  router.post(
    '/listings/:id/retire',
    authed((ctx) => {
      const listing = ownedListing(ctx);
      store.retireListing(listing);
      redirect(ctx.res, `/listings/${listing.listingId}`);
    }),
  );

  router.get(
    '/inbox',
    authed(({ res, user }) => {
      const threads = store.threadsForSeller(user.userId).map((thread) => ({ thread, last: store.messagesIn(thread.threadId).at(-1) }));
      sendHtml(res, 200, inboxPage(user, threads));
    }),
  );

  const ownThread = (ctx: AuthedContext) => {
    const thread = store.threads.get(ctx.params['id'] ?? '');
    if (!thread) throw new HttpError(404, 'NO_SUCH_THREAD');
    if (thread.sellerUserId !== ctx.user.userId) throw new HttpError(403, 'NOT_YOUR_THREAD');
    return thread;
  };

  router.get('/inbox/:id', authed((ctx) => {
    const thread = ownThread(ctx);
    sendHtml(ctx.res, 200, threadPage(ctx.user, thread, store.messagesIn(thread.threadId)));
  }));

  router.post(
    '/inbox/:id/reply',
    authed(async (ctx) => {
      const thread = ownThread(ctx);
      const form = await readForm(ctx.req, 100_000);
      const body = String(form.get('body') ?? '').trim();
      if (!body) throw new HttpError(400, 'EMPTY_REPLY');
      store.addMessage(thread.threadId, 'SELLER', body);
      redirect(ctx.res, `/inbox/${thread.threadId}`);
    }),
  );

  router.get(
    '/photos/:id',
    authed(({ res, params }) => {
      const photo = store.photos.get(params['id'] ?? '');
      if (!photo) throw new HttpError(404, 'NO_SUCH_PHOTO');
      sendBytes(res, photo.contentType, photo.bytes);
    }),
  );

  // ---- Control API: the simulated outside world (buyers) and the test oracle. The worker must never call it. ----
  const expected = Buffer.from(opts.controlToken);
  const control =
    (handler: (ctx: RouteContext) => unknown) =>
    async (ctx: RouteContext): Promise<void> => {
      const given = Buffer.from(String(ctx.req.headers['x-control-token'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(403, 'BAD_CONTROL_TOKEN');
      await handler(ctx);
    };

  const userByName = (name: string | undefined) => {
    const user = store.findUserByUsername(name ?? '');
    if (!user) throw new HttpError(404, 'NO_SUCH_USER');
    return user;
  };

  router.post(
    '/__control/users',
    control(async ({ req, res }) => {
      const body = await readJson<{ username?: string; password?: string; displayName?: string }>(req);
      if (!body.username || !body.password) throw new HttpError(400, 'USERNAME_AND_PASSWORD_REQUIRED');
      if (store.findUserByUsername(body.username)) throw new HttpError(409, 'USER_EXISTS');
      const user = store.createUser({ username: body.username, password: body.password, displayName: body.displayName });
      sendJson(res, 201, { userId: user.userId });
    }),
  );

  router.post(
    '/__control/buyer-message',
    control(async ({ req, res }) => {
      const body = await readJson<{ listingId?: string; buyerName?: string; body?: string; threadId?: string }>(req);
      if (!body.listingId || !store.listings.has(body.listingId)) throw new HttpError(404, 'NO_SUCH_LISTING');
      if (!body.body) throw new HttpError(400, 'EMPTY_MESSAGE');
      const message = store.addBuyerMessage({
        listingId: body.listingId,
        buyerName: body.buyerName ?? 'Buyer',
        body: body.body,
        threadId: body.threadId,
      });
      sendJson(res, 201, { threadId: message.threadId, messageId: message.messageId });
    }),
  );

  router.post(
    '/__control/users/:username/challenge',
    control(async ({ req, res, params }) => {
      const body = await readJson<{ on?: boolean }>(req);
      const user = userByName(params['username']);
      user.challenged = body.on !== false;
      sendJson(res, 200, { username: user.username, challenged: user.challenged });
    }),
  );

  router.post(
    '/__control/users/:username/revoke-sessions',
    control(({ res, params }) => sendJson(res, 200, { revoked: store.revokeSessions(userByName(params['username']).userId) })),
  );

  router.get('/__control/state', control(({ res }) => sendJson(res, 200, store.snapshot())));

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!(await router.dispatch(req, res))) throw new HttpError(404, 'NOT_FOUND');
    } catch (err) {
      respondError(req, res, err);
    }
  };

  const started = await startHttpServer(handler, { port: opts.port, host: opts.host, tls: opts.tls });
  return { url: started.url, store, close: started.close };
}

function respondError(req: IncomingMessage, res: ServerResponse, err: unknown): void {
  const httpErr = err instanceof HttpError ? err : new HttpError(500, 'INTERNAL');
  if (!(err instanceof HttpError)) console.error('[testmarket] unexpected error', err);
  if (res.headersSent) return void res.destroy();
  if ((req.url ?? '').startsWith('/__control')) sendJson(res, httpErr.status, { error: httpErr.code, message: httpErr.message });
  else sendHtml(res, httpErr.status, errorPage(httpErr.status, httpErr.message));
}

function listingFields(form: FormData): TmListingFields {
  const text = (name: string) => String(form.get(name) ?? '').trim();
  const int = (name: string, min: number, max: number) => {
    const raw = text(name);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) throw new HttpError(400, 'INVALID_LISTING', `${name} must be a whole number`);
    return value;
  };
  const required = (name: string) => {
    const value = text(name);
    if (!value) throw new HttpError(400, 'INVALID_LISTING', `${name} is required`);
    return value;
  };
  const vin = required('vin').toUpperCase();
  if (!VIN.test(vin)) throw new HttpError(400, 'INVALID_LISTING', 'vin must be 17 characters');
  return {
    title: required('title'),
    year: int('year', 1900, 2100),
    make: required('make'),
    model: required('model'),
    trim: text('trim'),
    mileage: int('mileage', 0, 2_000_000),
    price: int('price', 0, 10_000_000),
    vin,
    stock: required('stock'),
    description: text('description'),
  };
}

async function formPhotos(store: TestmarketStore, form: FormData): Promise<TmPhoto[]> {
  const photos: TmPhoto[] = [];
  for (const entry of form.getAll('photos')) {
    if (typeof entry === 'string' || entry.size === 0) continue;
    if (!entry.type.startsWith('image/')) throw new HttpError(400, 'INVALID_LISTING', 'photos must be images');
    photos.push(store.addPhoto(entry.type, Buffer.from(await entry.arrayBuffer())));
  }
  return photos;
}
