import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { bearerToken, HttpError } from '../../shared/http.js';
import type { Logger } from '../../shared/log.js';
import {
  DeviceEnrollmentMessageSchema,
  ENROLLMENT_FINISH_RATE,
  ENROLLMENT_INPUT_RATE,
  ENROLLMENT_MAX_FRAME_BYTES,
  ENROLLMENT_PING_MS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ViewerMessageSchema,
  type CloudToDeviceMessage,
  type CloudToViewerMessage,
  type DeviceEnrollmentMessage,
} from '../../shared/protocol.js';
import { TokenBucket } from '../../shared/rate-limit.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { staffSessionFromRequest } from '../dashboard/session.js';
import { authenticateDevice } from '../services/devices.js';
import {
  activateEnrollment,
  cancelEnrollment,
  failEnrollment,
  recordEnrollmentCheck,
  redeemViewerTicket,
  type EnrollmentEnd,
} from '../services/enrollment.js';
import { cancelByLink, liveLinkIds, redeemLinkTicket, type LinkViewerControl } from '../services/sign-in-links.js';
import { authenticateStaff } from '../services/tenancy.js';

/*
 * Relay for remote sign-in (acceptance gate B). Two WebSocket paths on the cloud's own HTTP server:
 *   /v1/device/enrollments/<id>/stream    the dealership worker: device token + protocol header, outbound from the box
 *   /admin/enrollments/<id>/view?ticket=  the dashboard viewer: staff session cookie + single-use ticket
 * and, only when remote sign-in links are on (task sgn-2, src/cloud/services/sign-in-links.ts):
 *   /remote-sign-in/ws?ticket=            the salesperson's link page: Origin must equal the public origin exactly,
 *                                         plus a single-use ticket from POST /remote-sign-in/redeem
 * Pictures go worker -> viewer, checked input goes viewer -> worker. Nothing that passes through is stored or logged.
 * Links live only in this process's memory (one cloud process per database); pings cut off silent sockets.
 * One viewer at a time. While a link viewer is connected no staff viewer can take over (staff do not watch the screen
 * while the salesperson uses the link); staff can still cancel, which ends the session and closes the link viewer.
 */

const DEVICE_PATH = /^\/v1\/device\/enrollments\/([a-z0-9]+_[a-z0-9]+)\/stream$/;
const VIEWER_PATH = /^\/admin\/enrollments\/([a-z0-9]+_[a-z0-9]+)\/view$/;
const LINK_VIEWER_PATH = '/remote-sign-in/ws';
const MAX_VIEWER_MESSAGE_BYTES = 4 * 1024;
const VIEWER_BUFFER_LIMIT = 4 * 1024 * 1024;
/**
 * "Open the Dreidas extension" and "Back to Facebook sign-in" (sgn-4): each is a full page load in the salesperson's
 * own account, so they have their own small budget, like "I'm signed in". The worker applies the same numbers.
 */
const ENROLLMENT_NAVIGATION_RATE = { perSecond: 0.5, burst: 1 } as const;

interface Link {
  enrollmentId: string;
  devicePrincipal: DevicePrincipal | null;
  device: WebSocket | null;
  deviceReady: boolean;
  /** The worker said this sign-in may open its extension activation page (sgn-3). Reset with the device link. */
  extensionActivation: boolean;
  /**
   * #493: the worker hid the sign-in screen (the tab left Facebook's sign-in and security-check pages). No picture is
   * passed on meanwhile, and a viewer who arrives is told. Reset with the device link: a sign-in starts shown.
   */
  screenHidden: boolean;
  viewer: WebSocket | null;
  viewerStaff: StaffPrincipal | null;
  /** The viewer's dashboard session token, in memory only, so a sign-out cuts the viewer off. Never logged. */
  viewerToken: string | null;
  /** Set while the viewer is a remote sign-in link's page (no staff principal then). */
  viewerLinkId: string | null;
  bucket: TokenBucket;
  finishBucket: TokenBucket;
  /** The two extension page navigation kinds only (sgn-4). */
  navBucket: TokenBucket;
  slowNoticeAt: number;
  navDropLoggedAt: number;
  ended: boolean;
}

/** Answers an upgrade request with a plain HTTP error and closes the connection. */
function refuse(socket: Duplex, status: number, code: string): void {
  const body = JSON.stringify({ error: code });
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }
  socket.destroy();
}

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function parseText(data: RawData): unknown {
  try {
    return JSON.parse(asBuffer(data).toString('utf8'));
  } catch {
    return undefined;
  }
}

const isJpeg = (bytes: Buffer) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

function sameHost(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Close codes the viewer pages explain. */
export const VIEWER_CLOSE = {
  /** A newer viewer of the same kind took over (page reload, second tab). */
  REPLACED: 4001,
  SIGNED_OUT: 4003,
  /** The remote sign-in link was revoked, replaced or expired. */
  LINK_ENDED: 4004,
  /** A staff viewer was closed because the salesperson opened the remote sign-in link. */
  LINK_IN_USE: 4005,
} as const;

export class EnrollmentRelay implements LinkViewerControl {
  private readonly deviceServer = new WebSocketServer({ noServer: true, maxPayload: ENROLLMENT_MAX_FRAME_BYTES });
  private readonly viewerServer = new WebSocketServer({ noServer: true, maxPayload: MAX_VIEWER_MESSAGE_BYTES });
  private readonly links = new Map<string, Link>();
  /** Sockets that answered the last ping (or are new). A socket missing here at the next ping is cut off. */
  private readonly alive = new WeakSet<WebSocket>();
  private readonly pinger: NodeJS.Timeout;
  private closing = false;
  /** The exact public origin of the link page, when remote sign-in links are on. */
  private readonly linkOrigin: string | null;

  constructor(
    private readonly cloud: Cloud,
    private readonly logger: Logger,
    opts: { pingMs?: number; remoteSignIn?: { origin: string } } = {},
  ) {
    this.linkOrigin = opts.remoteSignIn?.origin ?? null;
    this.pinger = setInterval(() => this.pingAll(), opts.pingMs ?? ENROLLMENT_PING_MS);
    this.pinger.unref();
  }

  /** For http.Server 'upgrade'. Anything that is not one of the two paths is refused. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    this.upgrade(req, socket, head).catch((err) => {
      if (err instanceof HttpError) return refuse(socket, err.status, err.code);
      // The path only: the query string carries the viewer ticket, which is never logged.
      this.logger.log('error', 'sign-in upgrade failed', { path: req.url?.split('?')[0], error: String(err) });
      refuse(socket, 500, 'INTERNAL');
    });
  }

  /** Tells both sides how the session ended and closes them. Safe to call more than once. */
  end(ended: EnrollmentEnd): void {
    const link = this.links.get(ended.enrollment_id);
    if (!link || link.ended) return;
    link.ended = true;
    this.links.delete(ended.enrollment_id);
    this.toViewer(link, { type: 'ended', state: ended.state, reason: ended.reason });
    this.toDevice(link, { type: 'end', state: ended.state, reason: ended.reason });
    link.viewer?.close(1000, 'ENDED');
    link.device?.close(1000, 'ENDED');
  }

  /**
   * Run by the cloud's timer after the expiry sweep. Closes links whose session ended elsewhere (for example a stale
   * session a new start replaced), and cuts off viewers whose dashboard session is gone (signed out or expired). The
   * sign-in itself stays open for a new viewer.
   */
  async sweep(): Promise<void> {
    const links = [...this.links.values()];
    if (links.length === 0) return;
    const rows = await this.cloud.db.query(
      'SELECT enrollment_id, account_id, state, end_reason FROM enrollment_sessions WHERE enrollment_id = ANY($1::text[])',
      [links.map((link) => link.enrollmentId)],
    );
    const byId = new Map(rows.map((row) => [String(row['enrollment_id']), row]));
    for (const link of links) {
      const row = byId.get(link.enrollmentId);
      if (row && !['REQUESTED', 'ACTIVE'].includes(row['state'])) {
        this.end({ enrollment_id: row['enrollment_id'], account_id: row['account_id'], state: row['state'], reason: row['end_reason'] ?? null });
        continue;
      }
      const viewer = link.viewer;
      const token = link.viewerToken;
      const linkId = link.viewerLinkId;
      if (viewer && linkId) {
        if (!(await liveLinkIds(this.cloud, [linkId])).has(linkId) && link.viewer === viewer) viewer.close(VIEWER_CLOSE.LINK_ENDED, 'LINK_ENDED');
        continue;
      }
      if (viewer && token && !(await authenticateStaff(this.cloud, token)) && link.viewer === viewer) viewer.close(4003, 'SIGNED_OUT');
    }
  }

  /** True while a remote sign-in link's page is the viewer of this session. */
  hasLinkViewer(enrollmentId: string): boolean {
    const link = this.links.get(enrollmentId);
    return Boolean(link?.viewerLinkId && link.viewer?.readyState === WebSocket.OPEN);
  }

  /** The link was revoked or replaced: its page loses the screen at once. The sign-in itself stays open. */
  closeLinkViewer(linkId: string): void {
    for (const link of this.links.values()) {
      if (link.viewerLinkId === linkId && link.viewer) link.viewer.close(VIEWER_CLOSE.LINK_ENDED, 'LINK_ENDED');
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.pinger);
    for (const link of this.links.values()) {
      link.viewer?.close(1001, 'SHUTTING_DOWN');
      link.device?.close(1001, 'SHUTTING_DOWN');
    }
    this.links.clear();
    this.deviceServer.close();
    this.viewerServer.close();
  }

  /** Every ping interval: a socket that did not answer the previous ping is cut off (power cut, dead route, frozen peer). */
  private pingAll(): void {
    for (const link of this.links.values()) {
      for (const ws of [link.device, link.viewer]) {
        if (!ws || ws.readyState !== WebSocket.OPEN) continue;
        if (!this.alive.has(ws)) {
          ws.terminate(); // its 'close' handler does the rest (a worker stream ends the session DEVICE_DISCONNECTED)
          continue;
        }
        this.alive.delete(ws);
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }
    }
  }

  private watch(ws: WebSocket): void {
    this.alive.add(ws);
    ws.on('pong', () => this.alive.add(ws));
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.closing) return refuse(socket, 503, 'SHUTTING_DOWN');
    const url = new URL(req.url ?? '/', 'http://local');
    const device = DEVICE_PATH.exec(url.pathname);
    if (device) return this.upgradeDevice(req, socket, head, device[1]!);
    const viewer = VIEWER_PATH.exec(url.pathname);
    if (viewer) return this.upgradeViewer(req, socket, head, viewer[1]!, url.searchParams.get('ticket') ?? '');
    if (this.linkOrigin && url.pathname === LINK_VIEWER_PATH) return this.upgradeLinkViewer(req, socket, head, url.searchParams.get('ticket') ?? '');
    refuse(socket, 404, 'NOT_FOUND');
  }

  private async upgradeDevice(req: IncomingMessage, socket: Duplex, head: Buffer, enrollmentId: string): Promise<void> {
    if (req.headers[PROTOCOL_HEADER] !== String(PROTOCOL_VERSION)) return refuse(socket, 426, 'UNSUPPORTED_PROTOCOL');
    const token = bearerToken(req);
    const device = token ? await authenticateDevice(this.cloud, token) : null;
    if (!device) return refuse(socket, 401, 'DEVICE_AUTH_REQUIRED');
    await activateEnrollment(this.cloud, device, enrollmentId);
    let attached = false;
    // If the connection dies before the upgrade completes, the session that just went live must not stay ACTIVE.
    socket.once('close', () => {
      if (!attached) void this.deviceGone(enrollmentId, device);
    });
    this.deviceServer.handleUpgrade(req, socket, head, (ws) => {
      attached = true;
      this.attachDevice(enrollmentId, device, ws);
    });
  }

  private async upgradeViewer(req: IncomingMessage, socket: Duplex, head: Buffer, enrollmentId: string, ticket: string): Promise<void> {
    const origin = req.headers.origin;
    if (origin && !sameHost(origin, req.headers.host)) return refuse(socket, 403, 'BAD_ORIGIN');
    const session = await staffSessionFromRequest(this.cloud, req);
    if (!session) return refuse(socket, 401, 'STAFF_AUTH_REQUIRED');
    // No takeover while the salesperson uses a remote sign-in link; checked again when the socket attaches.
    if (this.hasLinkViewer(enrollmentId)) return refuse(socket, 409, 'LINK_VIEWER_CONNECTED');
    await redeemViewerTicket(this.cloud, session.staff, enrollmentId, ticket);
    this.viewerServer.handleUpgrade(req, socket, head, (ws) => this.attachViewer(enrollmentId, session.staff, session.sessionToken, ws));
  }

  /**
   * The salesperson's link page. The Origin must be the configured public origin, exactly (a missing Origin is refused
   * too); the ticket is single-use and lasts 60 seconds. The ticket names its session: nothing in the URL picks one.
   */
  private async upgradeLinkViewer(req: IncomingMessage, socket: Duplex, head: Buffer, ticket: string): Promise<void> {
    if (req.headers.origin !== this.linkOrigin) return refuse(socket, 403, 'BAD_ORIGIN');
    const redeemed = await redeemLinkTicket(this.cloud, ticket);
    if (!redeemed) return refuse(socket, 401, 'INVALID_TICKET');
    this.viewerServer.handleUpgrade(req, socket, head, (ws) => this.attachViewer(redeemed.enrollment_id, null, null, ws, redeemed.link_id));
  }

  private link(enrollmentId: string): Link {
    let link = this.links.get(enrollmentId);
    if (!link) {
      link = {
        enrollmentId,
        devicePrincipal: null,
        device: null,
        deviceReady: false,
        extensionActivation: false,
        screenHidden: false,
        viewer: null,
        viewerStaff: null,
        viewerToken: null,
        viewerLinkId: null,
        bucket: new TokenBucket(ENROLLMENT_INPUT_RATE.perSecond, ENROLLMENT_INPUT_RATE.burst),
        finishBucket: new TokenBucket(ENROLLMENT_FINISH_RATE.perSecond, ENROLLMENT_FINISH_RATE.burst),
        navBucket: new TokenBucket(ENROLLMENT_NAVIGATION_RATE.perSecond, ENROLLMENT_NAVIGATION_RATE.burst),
        slowNoticeAt: 0,
        navDropLoggedAt: 0,
        ended: false,
      };
      this.links.set(enrollmentId, link);
    }
    return link;
  }

  private attachDevice(enrollmentId: string, principal: DevicePrincipal, ws: WebSocket): void {
    const link = this.link(enrollmentId);
    link.device?.terminate();
    link.devicePrincipal = principal;
    link.device = ws;
    link.deviceReady = false;
    link.extensionActivation = false;
    link.screenHidden = false;
    this.watch(ws);
    ws.on('error', () => undefined);
    ws.on('message', (data, isBinary) => this.fromDevice(link, ws, data, isBinary));
    ws.on('close', () => {
      if (link.device !== ws) return;
      link.device = null;
      link.deviceReady = false;
      link.extensionActivation = false;
      if (!link.ended && !this.closing) void this.deviceGone(enrollmentId, principal);
    });
    this.toViewer(link, { type: 'status', code: 'DEVICE_CONNECTED' });
  }

  private attachViewer(enrollmentId: string, staff: StaffPrincipal | null, sessionToken: string | null, ws: WebSocket, linkId: string | null = null): void {
    if (!linkId && this.hasLinkViewer(enrollmentId)) {
      // A staff viewer whose upgrade raced a link viewer's: the link viewer keeps the screen.
      ws.close(VIEWER_CLOSE.LINK_IN_USE, 'LINK_VIEWER_CONNECTED');
      return;
    }
    const link = this.link(enrollmentId);
    const previous = link.viewer;
    const previousWasLink = link.viewerLinkId !== null;
    link.viewer = ws;
    link.viewerStaff = staff;
    link.viewerToken = sessionToken;
    link.viewerLinkId = linkId;
    link.bucket = new TokenBucket(ENROLLMENT_INPUT_RATE.perSecond, ENROLLMENT_INPUT_RATE.burst);
    link.finishBucket = new TokenBucket(ENROLLMENT_FINISH_RATE.perSecond, ENROLLMENT_FINISH_RATE.burst);
    link.navBucket = new TokenBucket(ENROLLMENT_NAVIGATION_RATE.perSecond, ENROLLMENT_NAVIGATION_RATE.burst);
    // The newest viewer wins, for example after a page reload. A link viewer also pushes a staff viewer out.
    if (previous && linkId && !previousWasLink) previous.close(VIEWER_CLOSE.LINK_IN_USE, 'LINK_VIEWER_CONNECTED');
    else previous?.close(VIEWER_CLOSE.REPLACED, 'REPLACED');
    this.watch(ws);
    ws.on('error', () => undefined);
    ws.on('message', (data, isBinary) => this.fromViewer(link, ws, data, isBinary));
    ws.on('close', () => {
      if (link.viewer !== ws) return;
      link.viewer = null;
      link.viewerStaff = null;
      link.viewerToken = null;
      link.viewerLinkId = null;
      if (link.deviceReady) this.toDevice(link, { type: 'viewer', connected: false });
    });
    if (link.device && link.deviceReady) this.toViewer(link, this.readyStatus(link));
    else this.toViewer(link, { type: 'status', code: !link.device ? 'WAITING_FOR_DEVICE' : 'DEVICE_CONNECTED' });
    if (link.screenHidden) this.toViewer(link, { type: 'screen', shown: false });
    if (link.deviceReady) this.toDevice(link, { type: 'viewer', connected: true });
  }

  private fromDevice(link: Link, ws: WebSocket, data: RawData, isBinary: boolean): void {
    if (link.device !== ws || link.ended) return;
    if (isBinary) {
      // A picture of the page: passed straight on, never kept. Dropped when the viewer's connection is backed up, and
      // while the worker has the screen hidden (#493; it sends none then, this is the second lock).
      if (link.screenHidden) return;
      const frame = asBuffer(data);
      const viewer = link.viewer;
      if (isJpeg(frame) && viewer?.readyState === WebSocket.OPEN && viewer.bufferedAmount < VIEWER_BUFFER_LIMIT) viewer.send(frame, { binary: true });
      return;
    }
    const parsed = DeviceEnrollmentMessageSchema.safeParse(parseText(data));
    if (!parsed.success) return;
    this.onDeviceMessage(link, parsed.data).catch((err) =>
      this.logger.log('error', 'sign-in device message failed', { enrollment_id: link.enrollmentId, error: String(err) }),
    );
  }

  private async onDeviceMessage(link: Link, msg: DeviceEnrollmentMessage): Promise<void> {
    const device = link.devicePrincipal!;
    switch (msg.type) {
      case 'ready':
        link.deviceReady = true;
        this.toViewer(link, { type: 'status', code: 'BROWSER_READY' });
        this.toDevice(link, { type: 'viewer', connected: link.viewer?.readyState === WebSocket.OPEN });
        return;
      case 'features':
        // Only after "ready": the viewer then shows "Open the Dreidas extension". Nothing about it is stored.
        if (!link.deviceReady || !msg.extension_activation) return;
        link.extensionActivation = true;
        this.toViewer(link, this.readyStatus(link));
        return;
      case 'page':
        this.toViewer(link, { type: 'page', loads: msg.loads, blocked: msg.blocked });
        return;
      case 'screen':
        // #493: kept for the next viewer and passed on. It changes what the viewer sees, never the sign-in's state:
        // only a check's LOGGED_IN completes it.
        link.screenHidden = !msg.shown;
        this.toViewer(link, { type: 'screen', shown: msg.shown });
        return;
      case 'check': {
        const result = await recordEnrollmentCheck(this.cloud, device, link.enrollmentId, { trigger: msg.trigger, sessionState: msg.session_state });
        if (result.ended) this.end(result);
        else this.toViewer(link, { type: 'status', code: 'NOT_SIGNED_IN_YET', session_state: msg.session_state });
        return;
      }
      case 'failed':
        this.end(await failEnrollment(this.cloud, device, link.enrollmentId, msg.reason));
        return;
    }
  }

  private fromViewer(link: Link, ws: WebSocket, data: RawData, isBinary: boolean): void {
    if (link.viewer !== ws || link.ended) return;
    if (isBinary) {
      ws.close(1003, 'TEXT_ONLY');
      return;
    }
    const parsed = ViewerMessageSchema.safeParse(parseText(data));
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.type === 'cancel') {
      void this.cancelByViewer(link, link.viewerStaff, link.viewerLinkId);
      return;
    }
    const navigation = msg.type === 'open_activation' || msg.type === 'back_to_sign_in';
    // The extension page controls (sgn-3) pass only when this sign-in's worker said the feature is on.
    if (navigation && !link.extensionActivation) return;
    // "I'm signed in" and the two navigation kinds (sgn-4) have their own small budgets: each costs a page load in the
    // salesperson's account. Typing and clicks keep the general one. Over budget is dropped, never queued.
    const bucket = msg.type === 'finish' ? link.finishBucket : navigation ? link.navBucket : link.bucket;
    if (!bucket.take()) {
      if (navigation) this.navigationDropped(link, msg.type);
      this.slowDown(link);
      return;
    }
    // Re-serialised from the checked object, never the raw text.
    if (link.deviceReady) this.toDevice(link, msg);
  }

  /** "Ready", plus the extension page flag when the worker reported it for this sign-in. */
  private readyStatus(link: Link): CloudToViewerMessage {
    return link.extensionActivation ? { type: 'status', code: 'BROWSER_READY', extension_activation: true } : { type: 'status', code: 'BROWSER_READY' };
  }

  /** A short log line for a dropped navigation: the kind only, never an address or anything typed; at most one a second. */
  private navigationDropped(link: Link, kind: 'open_activation' | 'back_to_sign_in'): void {
    const now = Date.now();
    if (now - link.navDropLoggedAt < 1000) return;
    link.navDropLoggedAt = now;
    this.logger.log('info', 'sign-in navigation dropped', { enrollment_id: link.enrollmentId, kind, reason: 'over_budget' });
  }

  private slowDown(link: Link): void {
    const now = Date.now();
    if (now - link.slowNoticeAt < 1000) return;
    link.slowNoticeAt = now;
    this.toViewer(link, { type: 'status', code: 'SLOW_DOWN' });
  }

  private async cancelByViewer(link: Link, staff: StaffPrincipal | null, linkId: string | null): Promise<void> {
    try {
      const ended = linkId ? await cancelByLink(this.cloud, linkId) : staff ? await cancelEnrollment(this.cloud, staff, link.enrollmentId) : null;
      if (ended) this.end(ended);
    } catch (err) {
      this.logger.log('error', 'sign-in cancel failed', { enrollment_id: link.enrollmentId, error: String(err) });
    }
  }

  private async deviceGone(enrollmentId: string, device: DevicePrincipal): Promise<void> {
    try {
      this.end(await failEnrollment(this.cloud, device, enrollmentId, 'DEVICE_DISCONNECTED'));
    } catch (err) {
      this.logger.log('error', 'sign-in disconnect handling failed', { enrollment_id: enrollmentId, error: String(err) });
    }
  }

  private toViewer(link: Link, msg: CloudToViewerMessage): void {
    if (link.viewer?.readyState === WebSocket.OPEN) link.viewer.send(JSON.stringify(msg));
  }

  private toDevice(link: Link, msg: CloudToDeviceMessage): void {
    if (link.device?.readyState === WebSocket.OPEN) link.device.send(JSON.stringify(msg));
  }
}
