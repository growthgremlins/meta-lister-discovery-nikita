import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { HttpError, Router, sendJson, startHttpServer, type ServerTls, type StartedServer } from '../shared/http.js';
import { createLogger, type Logger } from '../shared/log.js';
import { adminRoutes } from './api/admin-api.js';
import { deviceRoutes } from './api/device-api.js';
import { createOperatorAssist, type OperatorAssistOptions } from './services/operator-assist.js';
import { deviceInventoryRoutes } from './api/device-inventory-api.js';
import { EnrollmentRelay } from './api/enrollment-ws.js';
import { isLiveViewPath, LiveViewRelay } from './api/live-view-ws.js';
import type { Cloud } from './context.js';
import { enrollmentPages } from './dashboard/enroll-page.js';
import { isRemoteSignInPath, remoteSignInPage, type RemoteSignInPage } from './dashboard/remote-sign-in-page.js';
import { isSoldPath, soldPageHandler, type SoldPage } from './dashboard/sold-page.js';
import { dashboardRoutes } from './dashboard/routes.js';
import { createPublicDashboard, publicDashboardProblem, publicListenHostAllowed } from './public-listener.js';
import { createHtmlSource } from './inventory/extract/adapters/html/index.js';
import { createJsonSource } from './inventory/extract/adapters/json/index.js';
import { createStructuredSource } from './inventory/extract/index.js';
import type { BoxTransport } from './inventory/fetch/fetcher.js';
import type { Clock, SafeFetcher } from './inventory/fetch/index.js';
import type { InventorySource, SourceKind } from './inventory/model.js';
import { attachInventorySync, createInventoryScheduler, detachInventorySync, type InventoryScheduler } from './inventory/sync/index.js';
import { alertRoutes, createAlertDelivery, type AlertDelivery } from './services/alerts.js';
import { attachBoxFetch, BoxFetchBroker, detachBoxFetch } from './services/box-fetch.js';
import { expireEnrollments, failInterruptedEnrollments } from './services/enrollment.js';
import { startInboxScheduler, type InboxScheduler } from './services/inbox-schedule.js';
import { startReplyInboxScheduler, type ReplyInboxScheduler } from './services/reply-drafts.js';
import { startPhotoDuplicateChecker } from './services/photo-duplicates.js';
import { reapExpiredLeases } from './services/jobs.js';
import { runUnknownWatch } from './services/unknown-watch.js';
import { attachLiveViews, detachLiveViews, LiveViewHub } from './services/live-view.js';
import { startListingPlanner, type ListingPlannerLoop } from './services/listing-planner/index.js';
import { unwatchLoop, watchLoop, type LoopPassRecorder } from './services/loop-passes.js';
import { attachReadinessSettings, detachReadinessSettings, readinessRoutes } from './services/readiness.js';
import { attachSoldPage, detachSoldPage, soldPageSettings } from './services/rep-access.js';
import { attachRemoteSignIn, detachRemoteSignIn, remoteSignInRoutes, remoteSignInSettings, type RemoteSignInRuntime } from './services/sign-in-links.js';
import { endIneligibleInvites, signInInviteRoutes } from './services/sign-in-invites.js';

export interface CloudServer {
  url: string;
  /** The public dashboard listener's own address (plain HTTP on loopback, behind Funnel); absent when it is off. */
  publicUrl?: string;
  cloud: Cloud;
  /** Where the safe fetcher's requests for box-collected sources meet the boxes' inventory agents. */
  boxFetch: BoxFetchBroker;
  close(): Promise<void>;
}

/** What the server hands a fetcher it is asked to build: the way to a dealership box's inventory agent. */
export interface FetcherWiring {
  boxTransport: BoxTransport;
}

export async function startCloudServer(opts: {
  cloud: Cloud;
  port?: number;
  host?: string;
  /** Serve HTTPS with this pair (pilot Option 1). Without it: plain HTTP (tests, or loopback behind a TLS proxy). */
  tls?: ServerTls;
  /** How often expired leases are reaped. 0 disables the background reaper (tests call it directly). */
  reaperIntervalMs?: number;
  /**
   * #369, D94: how often the unknown watch goes over the UNKNOWN jobs (runUnknownWatch: settles one, asks for the next
   * look, or opens an admin card). Default 60 s; 0 disables it, and it is off whenever reaperIntervalMs is 0 (tests call it directly).
   */
  unknownWatchIntervalMs?: number;
  logger?: Logger;
  /** How often remote sign-in sockets are pinged; a socket that misses one ping is cut off. Default 15 s. */
  enrollmentPingMs?: number;
  /**
   * Inventory sync (cloud only). Without it nothing reads dealer sites and run-now answers 503 SYNC_NOT_RUNNING.
   * intervalMs: how often the scheduler looks for due sources (default 60 s; 0 = run-now only).
   * fetcher: a ready safe fetcher, or a function that builds one from the server's wiring; only a fetcher built with
   * that boxTransport can read sources collected through a dealership box (docs/ops/INVENTORY_BOX_COLLECTION.md).
   * adapters: without it, the three website adapters (structured, html, json).
   */
  inventorySync?: {
    fetcher: SafeFetcher | ((wiring: FetcherWiring) => SafeFetcher);
    intervalMs?: number;
    concurrency?: number;
    jitterMs?: number;
    clock?: Clock;
    heartbeatTimeoutMs?: number;
    /** Source adapters by kind, in place of the built-in ones (tests use a local adapter). */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    adapters?: Partial<Record<SourceKind, InventorySource<any>>>;
  };
  /**
   * The listing planner (testmarket only). Without it nothing plans listings in this process. With it, a dealership is
   * planned after each of its successful inventory sync runs, and every dealership every intervalMs (default 60 s;
   * 0 = after sync runs only).
   */
  listingPlanner?: { intervalMs?: number };
  /** The readiness report (#453, GET /v1/admin/readiness): backupStatusFile is backup.sh's status/backup.json as the cloud sees it. */
  readiness?: { backupStatusFile?: string };
  /**
   * Scheduled inbox sync (ops-4, src/cloud/services/inbox-schedule.ts). Without it no inbox job is created unless staff
   * press "Check inbox now". With it, every ready account on an online box gets one SYNC_INBOX job per intervalMs.
   * tickMs: how often it looks for due accounts (default 60 s, at most intervalMs).
   */
  inboxSchedule?: { intervalMs: number; tickMs?: number; jitterMs?: number; maxPerTick?: number };
  /**
   * The review inbox schedule (D53, reply-drafts.ts; main.ts sets it with META_LISTER_INBOX_SCHEDULE=enabled). Without
   * it no such read is made. With it, each READY account in REVIEW or AUTO gets one SYNC_INBOX per intervalMs
   * (default 10 minutes); tickMs: how often it looks (default 60 s).
   */
  replyInboxSchedule?: { intervalMs?: number; accountIntervalMs?: Readonly<Record<string, number>>; tickMs?: number };
  /**
   * Alert delivery (obs-2, src/cloud/services/alerts.ts). Without it nothing is sent. With it, every intervalMs
   * (default 60 s) critical health signals are sent to webhookUrl: opened, a reminder every reminderMinutes (default 60)
   * and resolved. A webhookUrl that is not https:// (plain http to loopback only with allowLoopbackHttp, for tests) is
   * refused here, before anything starts.
   */
  alerts?: { webhookUrl: string; reminderMinutes?: number; dashboardUrl?: string; intervalMs?: number; timeoutMs?: number; allowLoopbackHttp?: boolean };
  /**
   * Remote sign-in links (sgn-2, src/cloud/services/sign-in-links.ts). Without it nothing answers under /remote-sign-in/
   * (404) and the Accounts page shows no link form. origin: the exact public https origin the salesperson opens (no
   * path); plain http to loopback only with allowLoopbackHttp, for tests. linkMinutes: how long a link lasts (default
   * 30, at most 60). inviteDays: how long a standing invite lasts (sgn-4, default 7, at most 30). A bad value stops
   * the start here, before anything runs.
   */
  remoteSignIn?: { origin: string; linkMinutes?: number; inviteDays?: number; allowLoopbackHttp?: boolean };
  /**
   * The salesperson's Sold page (sold-2, src/cloud/dashboard/sold-page.ts, docs/ops/SOLD_PAGE.md). Off by default:
   * without it nothing answers under /sold (404) and the Accounts page shows no Sold page controls. origin: the exact
   * public https origin the salesperson opens (no path), used in the personal links and checked on every POST; plain
   * http to loopback only with allowLoopbackHttp, for tests. A bad value stops the start here, before anything runs.
   */
  soldPage?: { origin: string; allowLoopbackHttp?: boolean };
  /**
   * The operator's AI fallback (D60, src/cloud/services/operator-assist.ts). Off by default: without it the box's
   * question is answered 404 and a scripted step that cannot find its control stops the job as before. A bad value
   * stops the start here.
   */
  operatorAssist?: OperatorAssistOptions;
  /** D69: the box's inbox hints turn into inbox reads (reply-drafts.ts, requestHintedInboxSync). Without it they are answered OFF. */
  inboxHints?: boolean;
  /** D67: the duplicate-photo check, with the model settings it uses. Absent: off. */
  photoDuplicateCheck?: { model: OperatorAssistOptions; tickMs?: number };
  /**
   * The public dashboard listener (acc-1, src/cloud/public-listener.ts, docs/ops/PUBLIC_DASHBOARD.md). Without it there
   * is one listener, exactly as before. With it, a second plain-HTTP listener on this loopback host and port serves only
   * /admin/* and (with remoteSignIn) /remote-sign-in/*. It refuses to start unless staffTwoFactor is 'required' and the
   * sign-in limits are on. idleMinutes: staff sessions signed in there end after this long unused (default 30). now: a
   * clock for tests. inContainer (pub-2, META_LISTER_PUBLIC_LISTEN_CONTAINER=yes): the host may also be exactly
   * 0.0.0.0, for a cloud in a bridge-network container that publishes the port on host loopback only.
   */
  publicListener?: { host: string; port: number; idleMinutes?: number; now?: () => number; inContainer?: boolean };
  /**
   * Live view (D44, liv-2, docs/ops/LIVE_VIEW.md): always on; these only shorten its limits, for tests. maxSeconds: the
   * longest one view lasts (default and most 1800); deviceWaitSeconds: how long an open view waits for the box's stream.
   * Take control (liv-3): controlIdleSeconds (default and most 600) and controlMaxSeconds (default and most 1800).
   */
  liveView?: { maxSeconds?: number; deviceWaitSeconds?: number; controlIdleSeconds?: number; controlMaxSeconds?: number };
  /**
   * Inventory collection through the box: the agent routes are always served (an agent needs a registered key and its
   * own token to use them). broker: one made by the caller, for tests with their own clock; pollWaitMs: how long an
   * agent's poll waits for work (default POLL_WAIT_MS).
   */
  boxFetch?: { broker?: BoxFetchBroker; pollWaitMs?: number };
}): Promise<CloudServer> {
  const logger = opts.logger ?? createLogger({ svc: 'cloud' });
  // Checked before anything runs: the public listener never starts without the sign-in limits (2FA may be optional: owner decision 2026-11-21, D45).
  if (opts.publicListener) {
    const problem = publicDashboardProblem(opts.cloud.config);
    if (problem) throw new Error(`Not starting the public listener: ${problem}`);
    if (!publicListenHostAllowed(opts.publicListener.host, opts.publicListener.inContainer === true)) throw new Error('Not starting the public listener: it binds a loopback address only');
    if (opts.cloud.config.staffTwoFactor !== 'required') logger.log('warn', 'public dashboard without required 2FA (owner decision 2026-11-21, D45)');
  }
  // Checked first: a refused webhook address stops the start before anything runs. The error never quotes the address.
  const alerts: AlertDelivery | undefined = opts.alerts
    ? createAlertDelivery({ cloud: opts.cloud, ...opts.alerts, logger: logger.child({ part: 'alerts' }) })
    : undefined;
  const linkSettings = opts.remoteSignIn ? remoteSignInSettings(opts.remoteSignIn) : undefined;
  const soldSettings = opts.soldPage ? soldPageSettings(opts.soldPage) : undefined;
  const router = new Router();
  // A live sign-in's links lived in the memory of the cloud process that stopped: end those sessions before serving.
  const interrupted = await failInterruptedEnrollments(opts.cloud);
  if (interrupted.length > 0) logger.log('warn', 'sign-in sessions interrupted by a cloud restart', { count: interrupted.length });
  const relay = new EnrollmentRelay(opts.cloud, logger.child({ part: 'enrollment-relay' }), {
    pingMs: opts.enrollmentPingMs,
    ...(linkSettings ? { remoteSignIn: { origin: linkSettings.origin } } : {}),
  });
  // Live view (D44): views live in this process's memory, like the sign-in links; the heartbeat lists the open ones.
  const liveHub = new LiveViewHub(opts.cloud, logger.child({ part: 'live-view' }), opts.liveView ?? {});
  attachLiveViews(opts.cloud, liveHub);
  const liveRelay = new LiveViewRelay(opts.cloud, liveHub, logger.child({ part: 'live-view-relay' }), { pingMs: opts.enrollmentPingMs });
  const closeLiveViews = async () => {
    await liveRelay.close();
    detachLiveViews(opts.cloud, liveHub);
  };
  // Live view sockets go to their relay, every other upgrade to the sign-in relay (which refuses unknown paths).
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
    isLiveViewPath(req.url) ? liveRelay.handleUpgrade(req, socket, head) : relay.handleUpgrade(req, socket, head);
  let linkRuntime: RemoteSignInRuntime | undefined;
  let linkPage: RemoteSignInPage | undefined;
  if (linkSettings) {
    linkRuntime = { settings: linkSettings, relay };
    attachRemoteSignIn(opts.cloud, linkRuntime);
    linkPage = remoteSignInPage(opts.cloud, linkSettings, logger.child({ part: 'remote-sign-in' }));
  }
  let soldPage: SoldPage | undefined;
  if (soldSettings) {
    attachSoldPage(opts.cloud, soldSettings);
    soldPage = soldPageHandler(opts.cloud, soldSettings, logger.child({ part: 'sold-page' }));
  }
  const detachSold = () => {
    if (soldSettings) detachSoldPage(opts.cloud, soldSettings);
  };
  router.get('/healthz', ({ res }) => sendJson(res, 200, { ok: true }));
  deviceRoutes(router, opts.cloud, {
    ...(opts.operatorAssist ? { operatorAssist: createOperatorAssist({ ...opts.operatorAssist, logger }) } : {}),
    ...(opts.inboxHints ? { inboxHints: true } : {}),
  });
  // The box's inventory agent: its sign-in, its long poll for page requests and its answers. In this process's memory.
  const boxFetch = opts.boxFetch?.broker ?? new BoxFetchBroker();
  attachBoxFetch(opts.cloud.db, boxFetch);
  const closeBoxFetch = () => {
    boxFetch.close();
    detachBoxFetch(opts.cloud.db, boxFetch);
  };
  deviceInventoryRoutes(router, opts.cloud, boxFetch, { pollWaitMs: opts.boxFetch?.pollWaitMs });
  adminRoutes(router, opts.cloud);
  alertRoutes(router, opts.cloud); // alert list and per-dealership mute (obs-2); served with or without the webhook
  readinessRoutes(router, opts.cloud); // the readiness report for the Dreidas admin (#453)
  if (opts.readiness) attachReadinessSettings(opts.cloud, opts.readiness);
  if (linkSettings) remoteSignInRoutes(router, opts.cloud); // staff JSON routes to make and revoke links (sgn-2)
  if (linkSettings) signInInviteRoutes(router, opts.cloud); // and standing invites (sgn-4)
  // Before plan C's dashboardRoutes: routes match in the order they were added, so no broader dashboard route can hide these.
  enrollmentPages(router, opts.cloud, relay, logger.child({ part: 'enrollment-page' }));
  dashboardRoutes(router, opts.cloud);

  // Each loop's passes, for the readiness report (#453); let go again when the server closes.
  const watched: LoopPassRecorder[] = [];
  const watch = (name: 'listing_planner' | 'inventory_scheduler', intervalMs: number) => {
    const recorder = watchLoop(opts.cloud, name, intervalMs);
    watched.push(recorder);
    return recorder;
  };
  const unwatchAll = () => {
    for (const recorder of watched.splice(0)) unwatchLoop(opts.cloud, recorder);
    if (opts.readiness) detachReadinessSettings(opts.cloud);
  };

  let planner: ListingPlannerLoop | undefined;
  if (opts.listingPlanner) {
    const intervalMs = opts.listingPlanner.intervalMs ?? 60_000;
    planner = startListingPlanner({
      cloud: opts.cloud,
      intervalMs,
      logger: logger.child({ part: 'listing-planner' }),
      passes: watch('listing_planner', intervalMs),
    });
  }

  let inventorySync: InventoryScheduler | undefined;
  if (opts.inventorySync) {
    const sync = opts.inventorySync;
    const plannerLoop = planner;
    const fetcher = typeof sync.fetcher === 'function' ? sync.fetcher({ boxTransport: (deviceId, request) => boxFetch.request(deviceId, request) }) : sync.fetcher;
    inventorySync = createInventoryScheduler({
      cloud: opts.cloud,
      fetcher,
      // Watched only when it runs periodic passes; run-now only (0) has no pass to be late.
      passes: (sync.intervalMs ?? 60_000) > 0 ? watch('inventory_scheduler', sync.intervalMs ?? 60_000) : undefined,
      clock: sync.clock,
      concurrency: sync.concurrency,
      jitterMs: sync.jitterMs,
      heartbeatTimeoutMs: sync.heartbeatTimeoutMs,
      // Every website kind a source can be saved as has its adapter here; a caller's own set replaces them all.
      adapters: sync.adapters ?? { website_structured: createStructuredSource(), website_html: createHtmlSource(), website_json: createJsonSource() },
      logger: logger.child({ part: 'inventory-sync' }),
      // A successful run may have changed, sold or removed vehicles: plan their dealership's listings right away. A
      // FAILED or PARTIAL run plans nothing here; the periodic pass holds what it cannot trust (SOURCE_STALE).
      afterRun: plannerLoop
        ? async (result, sourceId) => {
            if (result.state !== 'SUCCEEDED') return;
            const source = await opts.cloud.db.one('SELECT dealership_id FROM inventory_sources WHERE source_id = $1', [sourceId]);
            if (source) await plannerLoop.planDealership(source['dealership_id']);
          }
        : undefined,
    });
    attachInventorySync(opts.cloud, inventorySync);
  }

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // The salesperson's link page answers its own path and nothing else; with the setting absent it is a plain 404.
      if (linkPage && isRemoteSignInPath(new URL(req.url ?? '/', 'http://local').pathname) && (await linkPage.handle(req, res))) return;
      // The Sold page (sold-2) likewise: its own path only, and a plain 404 while the setting is off.
      if (soldPage && isSoldPath(new URL(req.url ?? '/', 'http://local').pathname) && (await soldPage.handle(req, res))) return;
      if (!(await router.dispatch(req, res))) throw new HttpError(404, 'NOT_FOUND');
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.code, message: err.message });
        return;
      }
      logger.log('error', 'unhandled request error', { method: req.method, path: req.url?.split('?')[0], error: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL' });
    }
  };

  const http = await startHttpServer(handler, { port: opts.port, host: opts.host, tls: opts.tls });
  // WebSocket upgrades for remote sign-in and live view (worker streams and dashboard viewers). Every other upgrade is refused.
  http.server.on('upgrade', upgrade);
  let publicHttp: StartedServer | undefined;
  if (opts.publicListener) {
    const pub = createPublicDashboard({
      cloud: opts.cloud,
      handler,
      upgrade, // the public listener lets only /admin/* (and the link page) through: live view's viewer path, never its device path
      remoteSignInOn: Boolean(linkPage),
      soldPageOn: Boolean(soldPage),
      idleMinutes: opts.publicListener.idleMinutes,
      now: opts.publicListener.now,
      logger: logger.child({ part: 'public-dashboard' }),
    });
    try {
      publicHttp = await startHttpServer(pub.handle, { port: opts.publicListener.port, host: opts.publicListener.host });
    } catch (err) {
      // Nothing half-started stays behind: the planner, sync, relay and private listener close again.
      if (planner) await planner.close();
      if (inventorySync) {
        await inventorySync.close();
        detachInventorySync(opts.cloud, inventorySync);
      }
      unwatchAll();
      closeBoxFetch();
      await relay.close();
      await closeLiveViews();
      if (linkRuntime) detachRemoteSignIn(opts.cloud, linkRuntime);
      detachSold();
      await http.close();
      throw err;
    }
    publicHttp.server.on('upgrade', (req, socket, head) => pub.upgrade(req, socket, head));
  }
  let timer: NodeJS.Timeout | undefined;
  const interval = opts.reaperIntervalMs ?? 5000;
  if (interval > 0) {
    timer = setInterval(() => {
      reapExpiredLeases(opts.cloud)
        .then((r) => {
          if (r.requeued || r.failed || r.unknown) logger.log('info', 'lease reaper', r);
        })
        .catch((err) => logger.log('error', 'lease reaper failed', { error: String(err) }));
      // Expired requests and sessions, and sessions of revoked devices; then links that ended elsewhere and signed-out viewers.
      expireEnrollments(opts.cloud)
        .then((ended) => {
          for (const e of ended) relay.end(e);
          if (ended.length > 0) logger.log('info', 'sign-in sessions ended by the sweep', { count: ended.length });
          // Standing invites whose account can no longer start a sign-in end here (sgn-4); relay.sweep closes their screens.
          return linkSettings ? endIneligibleInvites(opts.cloud).then(() => relay.sweep()) : relay.sweep();
        })
        .catch((err) => logger.log('error', 'sign-in sweep failed', { error: String(err) }));
      // Live view viewers whose dashboard session is gone are cut off.
      liveRelay.sweep().catch((err) => logger.log('error', 'live view sweep failed', { error: String(err) }));
    }, interval);
    timer.unref();
  }
  let watchTimer: NodeJS.Timeout | undefined;
  const watchInterval = interval > 0 ? (opts.unknownWatchIntervalMs ?? 60_000) : 0;
  if (watchInterval > 0) {
    let watching = false; // one sweep at a time: a slow sweep is never overlapped by the next tick
    watchTimer = setInterval(() => {
      if (watching) return;
      watching = true;
      runUnknownWatch(opts.cloud)
        .then((r) => {
          if (r.settled.length || r.checks.length || r.cards.length) logger.log('info', 'unknown watch', { settled: r.settled, checks: r.checks.length, cards: r.cards });
          if (r.errors.length) logger.log('error', 'unknown watch could not handle some jobs', { errors: r.errors });
        })
        .catch((err) => logger.log('error', 'unknown watch failed', { error: String(err) }))
        .finally(() => {
          watching = false;
        });
    }, watchInterval);
    watchTimer.unref();
  }
  const syncInterval = opts.inventorySync?.intervalMs ?? 60_000;
  if (inventorySync && syncInterval > 0) inventorySync.start(syncInterval);
  // Started last, after the server listens: its first tick comes one tickMs later, never as a burst at start.
  const inboxScheduler: InboxScheduler | undefined = opts.inboxSchedule
    ? startInboxScheduler({ cloud: opts.cloud, ...opts.inboxSchedule, logger: logger.child({ part: 'inbox-schedule' }) })
    : undefined;
  const photoDuplicateChecker = opts.photoDuplicateCheck ? startPhotoDuplicateChecker({ cloud: opts.cloud, ...opts.photoDuplicateCheck, logger }) : undefined;
  const replyInboxScheduler: ReplyInboxScheduler | undefined = opts.replyInboxSchedule
    ? startReplyInboxScheduler({ cloud: opts.cloud, ...opts.replyInboxSchedule, logger: logger.child({ part: 'reply-inbox-schedule' }) })
    : undefined;
  // Like the inbox scheduler: its first tick comes one interval after the server listens.
  alerts?.start();

  return {
    url: http.url,
    ...(publicHttp ? { publicUrl: publicHttp.url.replace('://::1:', '://[::1]:') } : {}),
    cloud: opts.cloud,
    boxFetch,
    close: async () => {
      if (timer) clearInterval(timer);
      if (watchTimer) clearInterval(watchTimer);
      if (alerts) await alerts.close();
      if (inboxScheduler) await inboxScheduler.close();
      if (replyInboxScheduler) await replyInboxScheduler.close();
      if (photoDuplicateChecker) await photoDuplicateChecker.close();
      // The planner first: a sync run that ends while it closes then plans nothing.
      if (planner) await planner.close();
      // Before the sync closes: a run waiting for a box fails at once instead of holding the close for its timeout.
      closeBoxFetch();
      if (inventorySync) {
        await inventorySync.close();
        detachInventorySync(opts.cloud, inventorySync);
      }
      unwatchAll();
      await relay.close();
      await closeLiveViews();
      if (linkRuntime) detachRemoteSignIn(opts.cloud, linkRuntime);
      detachSold();
      if (publicHttp) await publicHttp.close();
      await http.close();
    },
  };
}
