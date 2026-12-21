import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request } from 'node:https';
import path from 'node:path';
import { WebSocket } from 'ws';
import { SocketPeer, wsUrl } from '../helpers/enrollment.js';

/**
 * Helpers for the VM rehearsal (test/vm.rehearsal.test.ts) when the cloud runs as its own process, over HTTPS with the
 * pilot CA (scripts/pilot-ca.sh). Node's fetch cannot take a private CA without undici, so these use node:https with
 * `ca`. REHEARSAL (GitHub runner) only; testmarket only.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface CallOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  ca?: string;
}

/** One HTTPS (or HTTP) request; the body is read whole. */
export function call(url: string, opts: CallOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) headers['content-length'] = String(Buffer.byteLength(opts.body));
    const send = target.protocol === 'https:' ? request : httpRequest;
    const req = send(target, { method: opts.method ?? 'GET', headers, ca: opts.ca, timeout: 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`timed out: ${opts.method ?? 'GET'} ${url}`)));
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** The staff session of one cloud: its admin API token, the dashboard cookie and the CSRF value its pages carry. */
export class CloudApi {
  token = '';
  role = '';
  tenantId: string | null = null;

  constructor(
    public baseUrl: string,
    readonly ca?: string,
  ) {}

  get cookie(): string {
    return `ml_staff=${encodeURIComponent(this.token)}`;
  }

  /** POST /v1/admin/login; returns the status so a refused login (401) can be shown too. */
  async login(email: string, password: string): Promise<number> {
    const r = await call(`${this.baseUrl}/v1/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
      ca: this.ca,
    });
    if (r.status === 200) {
      const j = JSON.parse(r.body) as Json;
      this.token = j.token;
      this.role = j.role;
      this.tenantId = j.tenant_id ?? null;
    }
    return r.status;
  }

  async json(method: string, p: string, body?: unknown): Promise<Json> {
    const r = await call(this.baseUrl + p, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      ca: this.ca,
    });
    const parsed: Json = r.body ? JSON.parse(r.body) : null;
    if (r.status < 200 || r.status > 299) throw new Error(`${method} ${p} -> ${r.status} ${r.body.slice(0, 500)}`);
    return parsed;
  }

  /** A dashboard page as the signed-in staff member sees it. */
  async page(p: string): Promise<Reply> {
    return call(this.baseUrl + p, { headers: { cookie: this.cookie }, ca: this.ca });
  }

  /** A dashboard form post (the CSRF value from the page). */
  async form(p: string, fields: Record<string, string>): Promise<Reply> {
    return call(this.baseUrl + p, {
      method: 'POST',
      headers: { cookie: this.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
      ca: this.ca,
    });
  }

  /** The dashboard viewer of a sign-in session, over wss with the pilot CA. */
  openViewer(enrollmentId: string, ticket: string): Promise<SocketPeer> {
    const url = wsUrl(this.baseUrl, `/admin/enrollments/${enrollmentId}/view?ticket=${encodeURIComponent(ticket)}`);
    return new SocketPeer(new WebSocket(url, { headers: { cookie: this.cookie }, ca: this.ca })).opened();
  }
}

/** The hidden CSRF field of a dashboard page. */
export function csrfOf(html: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(html) ?? /data-csrf="([^"]+)"/.exec(html);
  if (!m) throw new Error('no CSRF value on the page');
  return m[1]!.replace(/&amp;/g, '&');
}

/** The open sign-in session the enroll page shows, if any. */
export function enrollmentIdOf(html: string): string | null {
  return /data-enrollment-id="([^"]+)"/.exec(html)?.[1] ?? null;
}

export interface CloudProcess {
  child: ChildProcess;
  url: string;
  listening: Json;
  log: string[];
  stop(): Promise<void>;
}

/**
 * Starts a release's own compiled cloud (`<releaseDir>/dist/cloud/main.js`, its node_modules installed) as a child
 * process, keeps its log in <logFile> and resolves with its "cloud listening" line.
 */
export function startCloudProcess(releaseDir: string, env: Record<string, string>, logFile: string, timeoutMs = 120_000): Promise<CloudProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--enable-source-maps', path.join(releaseDir, 'dist/cloud/main.js')], {
      cwd: releaseDir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const file = createWriteStream(logFile, { flags: 'a' });
    const log: string[] = [];
    let buffered = '';
    let done = false;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
        await exited;
        clearTimeout(killer);
      }
      await new Promise<void>((r) => file.end(() => r()));
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      void stop().then(() => reject(new Error(`the cloud in ${releaseDir} did not log "cloud listening" in ${timeoutMs} ms:\n${log.slice(-20).join('\n')}`)));
    }, timeoutMs);
    const onData = (d: Buffer) => {
      file.write(d);
      buffered += d.toString('utf8');
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        log.push(line);
        if (!done && line.includes('"msg":"cloud listening"')) {
          done = true;
          clearTimeout(timer);
          const listening = JSON.parse(line) as Json;
          resolve({ child, url: String(listening.url).replace(/\/$/, ''), listening, log, stop });
        }
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`the cloud in ${releaseDir} exited (${code ?? signal}) before listening:\n${log.slice(-20).join('\n')}`));
    });
  });
}
