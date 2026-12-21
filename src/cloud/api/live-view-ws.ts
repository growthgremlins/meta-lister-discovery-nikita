import { STATUS_CODES, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { bearerToken, HttpError } from '../../shared/http.js';
import type { Logger } from '../../shared/log.js';
import {
  DeviceLiveViewMessageSchema,
  ENROLLMENT_INPUT_RATE,
  ENROLLMENT_PING_MS,
  LIVE_VIEW_MAX_FRAME_BYTES,
  LiveViewInputSchema,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type CloudToDeviceControlMessage,
  type CloudToDeviceLiveViewMessage,
} from '../../shared/protocol.js';
import { TokenBucket } from '../../shared/rate-limit.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { staffSessionFromRequest } from '../dashboard/session.js';
import { authenticateDevice } from '../services/devices.js';
import {
  ByteBucket,
  canWatch,
  LIVE_VIEW_LIMITS,
  TAKE_CONTROL_LIMITS,
  type ControlChange,
  type ControlHold,
  type LiveView,
  type LiveViewHub,
} from '../services/live-view.js';
import { authenticateStaff } from '../services/tenancy.js';

/*
 * Relay for live view (D44, task liv-2; the worker side is liv-1). Two WebSocket paths:
 *   /v1/device/live-views/<view_id>/stream    the dealership worker: device token + protocol header, outbound from the
 *                                             box; only the box of the view's account, only while a viewer is there
 *   /admin/live-views/<view_id>/watch?ticket= the dashboard viewer: same-host Origin, staff session cookie, admin role,
 *                                             single-use 60 s ticket from POST /admin/browsers/<account>/live-view
 * The viewer path lives under /admin, so it works through the private listener and acc-1's public listener alike; the
 * device path is never reachable through the public listener.
 *
 * Watch-only: JPEG pictures go worker -> viewer and nothing goes back but the cloud's own viewer/quality/end messages.
 * Anything the viewer sends is dropped (a binary message closes it). Pictures are passed straight on: never stored,
 * logged or written anywhere, and no database call is made per picture. A picture over the view's or the box's byte
 * budget, or one the viewer cannot take yet, is dropped rather than queued. One viewer per view.
 *
 * Take control (liv-3): while the viewer's admin holds the account (LiveViewHub.takeControl, a durable hold bound to
 * this view), the viewer's input passes to the worker: only LiveViewInputSchema (the sign-in viewer's mouse, wheel, key
 * and text, nothing else), re-serialised after the check, and at most ENROLLMENT_INPUT_RATE (40 a second, burst 80);
 * over that it is dropped, never queued. Input is never logged. Without a hold everything the viewer sends is dropped,
 * as before. The worker says whether it forwards now (control_browser: BUSY while a job runs, blank off a Facebook page). A viewer that leaves does not end the hold; Give back, the idle time or the cap does.
 */

const VIEW_ID = '(lv_[A-Za-z0-9]{1,60})';
const DEVICE_PATH = new RegExp(`^/v1/device/live-views/${VIEW_ID}/stream$`);
const VIEWER_PATH = new RegExp(`^/admin/live-views/${VIEW_ID}/watch$`);
const MAX_VIEWER_MESSAGE_BYTES = 4 * 1024;
const MAX_DEVICE_MESSAGE_BYTES = LIVE_VIEW_MAX_FRAME_BYTES + 1024;
const VIEWER_BUFFER_LIMIT = 4 * 1024 * 1024;

/** Close codes the Browsers page explains. */
export const LIVE_VIEWER_CLOSE = { SIGNED_OUT: 4003 } as const;

/** What the viewer is told. */
export type CloudToLiveViewer =
  | { type: 'status'; code: 'WAITING_FOR_BROWSER' | 'WATCHING' }
  | { type: 'page'; present: boolean }
  | { type: 'ended'; reason: string }
  /** Take control: this viewer holds the account (ON), no longer (OFF, with the reason), or another admin does. */
  | { type: 'control'; state: 'ON'; expires_at: string; idle_seconds: number }
  | { type: 'control'; state: 'OFF'; reason: string }
  | { type: 'control'; state: 'HELD_BY_OTHER' }
  /** What the worker says: whether it forwards input now, a blank picture off Facebook, BUSY while a job runs. */
  | { type: 'control_browser'; active: boolean; blank: boolean; reason?: string };

/** A hold bound to a link: the input budget and the idle clock. */
interface LinkControl {
  hold: ControlHold;
  inputBucket: TokenBucket;
  /** When the hold's last input time was last written (ms, this process's clock). */
  lastTouch: number;
  touching: boolean;
  timer: NodeJS.Timeout | null;
}

interface Link {
  view: LiveView;
  viewer: WebSocket;
  /** The viewer's dashboard session token, in memory only, so a sign-out cuts the viewer off. Never logged. */
  viewerToken: string;
  device: WebSocket | null;
  bucket: ByteBucket;
  timers: NodeJS.Timeout[];
  ended: boolean;
  control: LinkControl | null;
}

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

const isJpeg = (bytes: Buffer) => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

function sameHost(origin: string, host: string | undefined): boolean {
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** True for the two live view socket paths (the server sends those upgrades here, every other one to the sign-in relay). */
export function isLiveViewPath(url: string | undefined): boolean {
  const pathname = new URL(url ?? '/', 'http://local').pathname;
  return DEVICE_PATH.test(pathname) || VIEWER_PATH.test(pathname);
}

export class LiveViewRelay {
  private readonly deviceServer = new WebSocketServer({ noServer: true, maxPayload: MAX_DEVICE_MESSAGE_BYTES });
  private readonly viewerServer = new WebSocketServer({ noServer: true, maxPayload: MAX_VIEWER_MESSAGE_BYTES });
  private readonly links = new Map<string, Link>();
  /** One byte budget per box, shared by all its views; dropped with its last view. */
  private readonly boxBuckets = new Map<string, ByteBucket>();
  private readonly alive = new WeakSet<WebSocket>();
  private readonly pinger: NodeJS.Timeout;
  private closing = false;

  constructor(
    private readonly cloud: Cloud,
    readonly hub: LiveViewHub,
    private readonly logger: Logger,
    opts: { pingMs?: number } = {},
  ) {
    this.pinger = setInterval(() => this.pingAll(), opts.pingMs ?? ENROLLMENT_PING_MS);
    this.pinger.unref();
    hub.onControlChange((change) => this.onControlChange(change));
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    this.upgrade(req, socket, head).catch((err) => {
      if (err instanceof HttpError) return refuse(socket, err.status, err.code);
      // The path only: the query string carries the ticket, which is never logged.
      this.logger.log('error', 'live view upgrade failed', { path: req.url?.split('?')[0], error: String(err) });
      refuse(socket, 500, 'INTERNAL');
    });
  }

  /** Ends a view: tells both sides, closes them, frees its place and writes LIVE_VIEW_ENDED. Safe to call more than once. */
  end(viewId: string, reason: string, viewerCode = 1000): Promise<void> {
    const link = this.links.get(viewId);
    if (link && !link.ended) {
      link.ended = true;
      for (const timer of link.timers) clearTimeout(timer);
      // The hold itself stays (durable): it ends on Give back, the idle time or the cap, not when the view closes.
      this.dropControl(link);
      this.links.delete(viewId);
      if (![...this.links.values()].some((other) => other.view.deviceId === link.view.deviceId)) this.boxBuckets.delete(link.view.deviceId);
      this.toViewer(link, { type: 'ended', reason });
      this.toDevice(link, reason === 'VIEWER_LEFT' ? { type: 'viewer', connected: false } : { type: 'end', reason });
      link.viewer.close(viewerCode, viewerCode === 1000 ? 'ENDED' : reason);
      link.device?.close(1000, 'ENDED');
    }
    return this.hub.end(viewId, reason);
  }

  /** Run by the cloud's timer: viewers whose dashboard session is gone (signed out or expired) are cut off. */
  async sweep(): Promise<void> {
    // Holds that lapsed (idle or cap) are closed and audited here too, also those whose view is gone.
    await this.hub.endLapsedHolds().catch((err) => this.logger.log('error', 'take control lapse check failed', { error: String(err) }));
    for (const link of [...this.links.values()]) {
      if (link.ended) continue;
      if (!(await authenticateStaff(this.cloud, link.viewerToken))) await this.end(link.view.viewId, 'SIGNED_OUT', LIVE_VIEWER_CLOSE.SIGNED_OUT);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.pinger);
    this.hub.onControlChange(null);
    for (const link of [...this.links.values()]) {
      link.ended = true;
      for (const timer of link.timers) clearTimeout(timer);
      this.dropControl(link);
      link.viewer.close(1001, 'SHUTTING_DOWN');
      link.device?.close(1001, 'SHUTTING_DOWN');
    }
    this.links.clear();
    await this.hub.endAll('CLOUD_STOPPING');
    this.deviceServer.close();
    this.viewerServer.close();
  }

  private pingAll(): void {
    for (const link of this.links.values()) {
      for (const ws of [link.device, link.viewer]) {
        if (!ws || ws.readyState !== WebSocket.OPEN) continue;
        if (!this.alive.has(ws)) {
          ws.terminate();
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
    refuse(socket, 404, 'NOT_FOUND');
  }

  private async upgradeViewer(req: IncomingMessage, socket: Duplex, head: Buffer, viewId: string, ticket: string): Promise<void> {
    const origin = req.headers.origin;
    if (origin && !sameHost(origin, req.headers.host)) return refuse(socket, 403, 'BAD_ORIGIN');
    const session = await staffSessionFromRequest(this.cloud, req);
    if (!session) return refuse(socket, 401, 'STAFF_AUTH_REQUIRED');
    // Operators never get pictures, not even with an admin's ticket; the ticket is not burnt by trying.
    if (!canWatch(session.staff)) return refuse(socket, 403, 'LIVE_VIEW_ADMINS_ONLY');
    const view = await this.hub.redeem(session.staff, viewId, ticket);
    let attached = false;
    socket.once('close', () => {
      if (!attached) void this.hub.end(viewId, 'VIEWER_LEFT');
    });
    this.viewerServer.handleUpgrade(req, socket, head, (ws) => {
      attached = true;
      this.attachViewer(view, session.staff, session.sessionToken, ws);
    });
  }

  private attachViewer(view: LiveView, _staff: StaffPrincipal, sessionToken: string, ws: WebSocket): void {
    this.watch(ws);
    const budget = LIVE_VIEW_LIMITS.bandwidth[view.quality];
    const link: Link = {
      view,
      viewer: ws,
      viewerToken: sessionToken,
      device: null,
      bucket: new ByteBucket(budget.bytesPerSecond, budget.burstBytes),
      timers: [],
      ended: false,
      control: null,
    };
    // The view may have ended while the socket was being set up.
    if (this.hub.get(view.viewId) !== view || view.state !== 'OPEN') {
      ws.close(1000, 'ENDED');
      return;
    }
    this.links.set(view.viewId, link);
    if (!this.boxBuckets.has(view.deviceId)) {
      const box = LIVE_VIEW_LIMITS.bandwidth.box;
      this.boxBuckets.set(view.deviceId, new ByteBucket(box.bytesPerSecond, box.burstBytes));
    }
    link.timers.push(
      setTimeout(() => void this.end(view.viewId, 'MAX_DURATION'), this.hub.maxSeconds * 1000),
      setTimeout(() => {
        if (!link.device) void this.end(view.viewId, 'DEVICE_TIMEOUT');
      }, this.hub.deviceWaitSeconds * 1000),
    );
    for (const timer of link.timers) timer.unref();
    ws.on('message', (data: RawData, isBinary: boolean) => {
      // A picture from the viewer is not allowed at all. Without a hold nothing the viewer sends goes anywhere.
      if (isBinary) return ws.close(1003, 'NO_BINARY');
      this.viewerInput(link, data);
    });
    ws.on('close', () => void this.end(view.viewId, 'VIEWER_LEFT'));
    ws.on('error', () => undefined);
    this.toViewer(link, { type: 'status', code: 'WAITING_FOR_BROWSER' });
    void this.restoreControl(link);
  }

  /** A reopened full view of the admin who holds the account takes the hold over; another admin's hold is shown. */
  private async restoreControl(link: Link): Promise<void> {
    try {
      const mine = await this.hub.rebindHold(link.view);
      if (link.ended) return;
      if (mine) return this.setControl(link, mine);
      const other = await this.hub.activeHold(link.view.accountId);
      if (!link.ended && other && other.staffUserId !== link.view.staffUserId) this.toViewer(link, { type: 'control', state: 'HELD_BY_OTHER' });
    } catch (err) {
      this.logger.log('error', 'take control state not restored', { view_id: link.view.viewId, error: String(err) });
    }
  }

  /** The hub says a hold started (bound to a view) or ended. */
  private onControlChange(change: ControlChange): void {
    if (change.hold) {
      const link = change.viewId ? this.links.get(change.viewId) : undefined;
      // A hold moved to another view leaves the old one.
      for (const other of this.links.values()) {
        if (other !== link && other.control?.hold.accountId === change.accountId) this.clearControl(other, 'MOVED');
      }
      if (link && !link.ended) this.setControl(link, change.hold);
      return;
    }
    for (const link of this.links.values()) {
      if (link.control?.hold.accountId === change.accountId) this.clearControl(link, change.reason ?? 'ENDED');
    }
  }

  private setControl(link: Link, hold: ControlHold): void {
    this.dropControl(link);
    const lastInput = Date.parse(hold.lastInputAt);
    link.control = {
      hold,
      inputBucket: new TokenBucket(ENROLLMENT_INPUT_RATE.perSecond, ENROLLMENT_INPUT_RATE.burst),
      lastTouch: Number.isFinite(lastInput) ? Math.min(lastInput, Date.now()) : Date.now(),
      touching: false,
      timer: null,
    };
    this.toViewer(link, { type: 'control', state: 'ON', expires_at: hold.expiresAt, idle_seconds: hold.idleSeconds });
    this.toDevice(link, { type: 'control', active: true });
    this.scheduleLapse(link);
  }

  /** The hold ended: the viewer is told why and the worker stops forwarding. The view goes on, watch-only. */
  private clearControl(link: Link, reason: string): void {
    if (!link.control) return;
    this.dropControl(link);
    this.toViewer(link, { type: 'control', state: 'OFF', reason });
    this.toDevice(link, { type: 'control', active: false });
  }

  private dropControl(link: Link): void {
    if (link.control?.timer) clearTimeout(link.control.timer);
    link.control = null;
  }

  /** Wakes up when the hold would lapse (idle or cap) and has the hub close it; re-arms when input came meanwhile. */
  private scheduleLapse(link: Link): void {
    const control = link.control;
    if (!control) return;
    if (control.timer) clearTimeout(control.timer);
    const due = Math.min(Date.parse(control.hold.expiresAt), control.lastTouch + control.hold.idleSeconds * 1000);
    control.timer = setTimeout(() => {
      control.timer = null;
      void this.hub
        .endLapsedHolds()
        .catch((err) => this.logger.log('error', 'take control lapse check failed', { error: String(err) }))
        .finally(() => {
          if (link.control === control && !link.ended) this.scheduleLapse(link);
        });
    }, Math.max(1000, due - Date.now() + 100));
    control.timer.unref();
  }

  /** Input from the viewer during control: checked, limited, passed on re-serialised. Never logged. */
  private viewerInput(link: Link, data: RawData): void {
    const control = link.control;
    if (!control || link.ended) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(asBuffer(data).toString('utf8'));
    } catch {
      return;
    }
    const input = LiveViewInputSchema.safeParse(parsed);
    if (!input.success) return;
    if (!control.inputBucket.take()) return;
    this.toDevice(link, input.data);
    const now = Date.now();
    if (control.touching || now - control.lastTouch < TAKE_CONTROL_LIMITS.touchSeconds * 1000) return;
    control.touching = true;
    void this.hub
      .touch(control.hold.holdId)
      .then((active) => {
        control.lastTouch = now;
        if (!active) return this.hub.endLapsedHolds().then(() => undefined);
        if (link.control === control) this.scheduleLapse(link);
      })
      .catch((err) => this.logger.log('error', 'take control input time not written', { error: String(err) }))
      .finally(() => {
        control.touching = false;
      });
  }

  private async upgradeDevice(req: IncomingMessage, socket: Duplex, head: Buffer, viewId: string): Promise<void> {
    if (req.headers[PROTOCOL_HEADER] !== String(PROTOCOL_VERSION)) return refuse(socket, 426, 'UNSUPPORTED_PROTOCOL');
    const token = bearerToken(req);
    const device = token ? await authenticateDevice(this.cloud, token) : null;
    if (!device) return refuse(socket, 401, 'DEVICE_AUTH_REQUIRED');
    const link = this.links.get(viewId);
    // Only the box of the view's account, and only while its viewer is there. Anything else looks the same: not found.
    if (!link || link.ended || link.view.deviceId !== device.deviceId) return refuse(socket, 404, 'NO_SUCH_VIEW');
    if (link.device) return refuse(socket, 409, 'STREAM_IN_USE');
    this.deviceServer.handleUpgrade(req, socket, head, (ws) => this.attachDevice(link, device, ws));
  }

  private attachDevice(link: Link, _device: DevicePrincipal, ws: WebSocket): void {
    if (link.ended || link.device) {
      ws.close(1000, 'ENDED');
      return;
    }
    this.watch(ws);
    link.device = ws;
    const viewId = link.view.viewId;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (link.ended) return;
      const bytes = asBuffer(data);
      if (isBinary) return this.relayPicture(link, bytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        return;
      }
      const message = DeviceLiveViewMessageSchema.safeParse(parsed);
      if (!message.success) return;
      const m = message.data;
      if (m.type === 'ready') this.toViewer(link, { type: 'status', code: 'WATCHING' });
      else if (m.type === 'page') this.toViewer(link, { type: 'page', present: m.present });
      else if (m.type === 'stopped') void this.end(viewId, 'BROWSER_CLOSED');
      else if (m.type === 'control') this.toViewer(link, { type: 'control_browser', active: m.active, blank: m.blank, ...(m.reason ? { reason: m.reason } : {}) });
      else void this.end(viewId, m.reason);
    });
    ws.on('close', () => void this.end(viewId, 'STREAM_CLOSED'));
    ws.on('error', () => undefined);
    this.toDevice(link, { type: 'viewer', connected: true });
    if (link.control) this.toDevice(link, { type: 'control', active: true });
  }

  /** Straight through to the viewer, or dropped. Never stored, never logged, no database call. */
  private relayPicture(link: Link, bytes: Buffer): void {
    if (!isJpeg(bytes)) return;
    const viewer = link.viewer;
    if (viewer.readyState !== WebSocket.OPEN || viewer.bufferedAmount > VIEWER_BUFFER_LIMIT) return;
    if (!link.bucket.take(bytes.length)) return;
    const box = this.boxBuckets.get(link.view.deviceId);
    if (box && !box.take(bytes.length)) return;
    viewer.send(bytes, { binary: true });
  }

  private toViewer(link: Link, message: CloudToLiveViewer): void {
    if (link.viewer.readyState === WebSocket.OPEN) link.viewer.send(JSON.stringify(message));
  }

  private toDevice(link: Link, message: CloudToDeviceLiveViewMessage | CloudToDeviceControlMessage): void {
    if (link.device && link.device.readyState === WebSocket.OPEN) link.device.send(JSON.stringify(message));
  }
}
