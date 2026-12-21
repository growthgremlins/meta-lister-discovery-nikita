import type { IncomingMessage } from 'node:http';
import { WebSocket, type ClientOptions, type RawData } from 'ws';
import type { Cloud } from '../../src/cloud/context.js';
import { csrfToken, DASHBOARD_COOKIE } from '../../src/cloud/dashboard/session.js';
import { deviceAuthText, issueChallenge, issueDeviceToken } from '../../src/cloud/services/devices.js';
import { staffLogin } from '../../src/cloud/services/tenancy.js';
import { signB64 } from '../../src/shared/crypto.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../../src/shared/protocol.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface DashboardSession {
  sessionToken: string;
  cookie: string;
  csrf: string;
}

/** A signed-in dashboard browser. Plan C's ml_staff cookie carries the staff token that staffLogin issues. */
export async function dashboardSession(cloud: Cloud, email: string, password: string): Promise<DashboardSession> {
  const login = await staffLogin(cloud, email, password);
  if (!login) throw new Error(`staff login failed for ${email}`);
  return { sessionToken: login.token, cookie: `${DASHBOARD_COOKIE}=${encodeURIComponent(login.token)}`, csrf: csrfToken(cloud, login.token) };
}

/** A bare request that carries only a cookie, for checking the session contract directly. */
export function requestWithCookie(cookie: string): IncomingMessage {
  return { headers: { cookie } } as unknown as IncomingMessage;
}

/** A device token, exactly as the worker gets one: signed challenge, then token. */
export async function deviceToken(cloud: Cloud, deviceId: string, privateKeyPem: string): Promise<string> {
  const { nonce } = await issueChallenge(cloud, deviceId);
  const signed = await issueDeviceToken(cloud, { deviceId, nonce, signature: signB64(privateKeyPem, deviceAuthText(deviceId, nonce)) });
  return signed.token;
}

/** A viewer ticket through the dashboard's own endpoint (POST with the session cookie and the CSRF value). */
export async function viewerTicket(baseUrl: string, enrollmentId: string, session: DashboardSession): Promise<string> {
  const res = await fetch(`${baseUrl}/admin/enrollments/${enrollmentId}/ticket`, {
    method: 'POST',
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: session.csrf }).toString(),
  });
  if (!res.ok) throw new Error(`ticket refused: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { ticket: string }).ticket;
}

export const wsUrl = (baseUrl: string, path: string): string => baseUrl.replace(/^http/, 'ws') + path;

/** Opens a WebSocket and resolves with the handshake's HTTP status: 101 when accepted. */
export function handshakeStatus(url: string, options: ClientOptions = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    socket.on('error', (err) => reject(err));
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
      socket.terminate();
    });
    socket.once('open', () => {
      resolve(101);
      socket.close();
    });
  });
}

const toBuffer = (data: RawData): Buffer => (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));

/** One end of a sign-in stream in a test: the dashboard viewer (the salesperson) or a stand-in dealership worker. */
export class SocketPeer {
  readonly frames: Buffer[] = [];
  readonly messages: Json[] = [];
  readonly closed: Promise<number>;
  private waiters: { match: (m: Json) => boolean; resolve: (m: Json) => void }[] = [];

  constructor(readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => socket.once('close', (code: number) => resolve(code)));
    socket.on('error', () => undefined);
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const bytes = toBuffer(data);
      if (isBinary) {
        this.frames.push(bytes);
        return;
      }
      const message: Json = JSON.parse(bytes.toString('utf8'));
      this.messages.push(message);
      this.waiters = this.waiters.filter((w) => {
        if (!w.match(message)) return true;
        w.resolve(message);
        return false;
      });
    });
  }

  opened(): Promise<this> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState === WebSocket.OPEN) return resolve(this);
      this.socket.once('open', () => resolve(this));
      this.socket.once('error', reject);
    });
  }

  send(message: Json): void {
    this.socket.send(JSON.stringify(message));
  }

  sendFrame(bytes: Buffer): void {
    this.socket.send(bytes, { binary: true });
  }

  click(x: number, y: number): void {
    this.send({ type: 'mouse', action: 'down', x, y, button: 'left', click_count: 1 });
    this.send({ type: 'mouse', action: 'up', x, y, button: 'left', click_count: 1 });
  }

  type(text: string): void {
    this.send({ type: 'text', text });
  }

  press(key: string): void {
    this.send({ type: 'key', key, modifiers: 0 });
  }

  /** The first message (from index `since` on) that matches, waiting for it if it has not arrived yet. */
  waitFor(match: (m: Json) => boolean, timeoutMs = 30_000, since = 0): Promise<Json> {
    const seen = this.messages.slice(since).find(match);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; messages so far: ${JSON.stringify(this.messages)}`)), timeoutMs);
      this.waiters.push({
        match,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  async waitForFrames(count: number, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.frames.length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} pictures (have ${this.frames.length})`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    this.socket.close();
    await this.closed;
  }
}

/** The dashboard viewer with a ticket in hand. Listeners are attached before the socket opens, so nothing is missed. */
export function openViewer(baseUrl: string, enrollmentId: string, session: DashboardSession, ticket: string): Promise<SocketPeer> {
  const url = wsUrl(baseUrl, `/admin/enrollments/${enrollmentId}/view?ticket=${encodeURIComponent(ticket)}`);
  return new SocketPeer(new WebSocket(url, { headers: { cookie: session.cookie } })).opened();
}

/** A stand-in dealership worker on the device stream. `options` lets a test make it silent ({ autoPong: false }). */
export function openDevice(baseUrl: string, enrollmentId: string, token: string, options: ClientOptions = {}): Promise<SocketPeer> {
  const url = wsUrl(baseUrl, `/v1/device/enrollments/${enrollmentId}/stream`);
  const headers = { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  return new SocketPeer(new WebSocket(url, { ...options, headers })).opened();
}
