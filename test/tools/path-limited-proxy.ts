import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/*
 * TEST ONLY (task e2e-3). A local reverse proxy that imitates the planned Tailscale Funnel exposure of the remote
 * sign-in page (docs/ops/REMOTE_SIGN_IN.md; the real Funnel step is NOT RUN): the outside world reaches the cloud only
 * under /remote-sign-in/ (the page, the redeem call and the WebSocket upgrade), and every other path answers 404 here,
 * without the cloud ever seeing it. Nothing in it talks to Tailscale.
 *
 * Like an outside browser behind such a front: Host and Origin are passed on exactly as the browser sent them, and the
 * proxy adds X-Forwarded-For (the client's address, appended last), X-Forwarded-Proto and X-Forwarded-Host. The path is
 * judged after URL normalisation (dot segments, including encoded ones), and an encoded slash or backslash anywhere
 * refuses it, so no spelling of another path gets through.
 *
 * It keeps no request bodies, no queries and no headers: `forwarded` and `refused` hold method and path only.
 */

/** The one path prefix that passes. */
export const FORWARDED_PREFIX = '/remote-sign-in/';

/** Hop-by-hop headers, never passed on (RFC 9110 7.6.1). Upgrade requests keep Connection and Upgrade (below). */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

export interface PathLimitedProxy {
  /** https://127.0.0.1:<port> (or http://) */
  readonly url: string;
  readonly port: number;
  /** "METHOD /path" of every request passed to the cloud (upgrades as "UPGRADE /path"). */
  readonly forwarded: string[];
  /** "METHOD /path" of every request answered 404 here (the path as the client sent it, query dropped). */
  readonly refused: string[];
  close(): Promise<void>;
}

/**
 * The normalised path when it may pass, or null. Only paths under FORWARDED_PREFIX pass; an encoded slash or
 * backslash, a raw backslash, or a path that is not origin-form (absolute-form, "*") never does.
 */
export function forwardablePath(rawTarget: string): string | null {
  if (!rawTarget.startsWith('/') || rawTarget.startsWith('//')) return null;
  const rawPath = rawTarget.split('?')[0]!;
  if (/%2f|%5c|\\/i.test(rawPath)) return null;
  let url: URL;
  try {
    url = new URL(rawTarget, 'http://proxy.invalid');
  } catch {
    return null;
  }
  if (url.host !== 'proxy.invalid') return null;
  return url.pathname.startsWith(FORWARDED_PREFIX) ? url.pathname + url.search : null;
}

function forwardedHeaders(headers: IncomingHttpHeaders, client: string, proto: string, keepUpgrade: boolean): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  const connectionNamed = String(headers['connection'] ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.includes(name) || connectionNamed.includes(name)) continue;
    if (name === 'x-forwarded-for' || name === 'x-forwarded-proto' || name === 'x-forwarded-host' || name === 'forwarded') continue;
    out[name] = value;
  }
  if (keepUpgrade) {
    out['connection'] = 'Upgrade';
    out['upgrade'] = headers['upgrade'];
  }
  // The client's own address only: whatever the client claimed in its own X-Forwarded-For is dropped, as a front that
  // terminates the connection itself would do.
  out['x-forwarded-for'] = client;
  out['x-forwarded-proto'] = proto;
  if (headers.host) out['x-forwarded-host'] = headers.host;
  return out;
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end('Not found\n');
}

const clientAddress = (socket: Socket): string => (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
const pathOnly = (target: string | undefined): string => (target ?? '').split('?')[0]!.slice(0, 200);

export async function startPathLimitedProxy(opts: {
  /** Where the cloud listens, e.g. http://127.0.0.1:12345. */
  upstream: string;
  /** With a certificate the proxy speaks https, as the Funnel front does; without one plain http. */
  tls?: { key: string; cert: string };
}): Promise<PathLimitedProxy> {
  const upstream = new URL(opts.upstream);
  if (upstream.protocol !== 'http:') throw new Error('path-limited proxy: the upstream must be plain http on this machine');
  const proto = opts.tls ? 'https' : 'http';
  const forwarded: string[] = [];
  const refused: string[] = [];
  const sockets = new Set<Duplex>();

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const target = forwardablePath(req.url ?? '');
    if (!target) {
      refused.push(`${req.method} ${pathOnly(req.url)}`);
      req.resume();
      return notFound(res);
    }
    forwarded.push(`${req.method} ${pathOnly(target)}`);
    const out = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: target,
        headers: forwardedHeaders(req.headers, clientAddress(req.socket), proto, false),
      },
      (answer) => {
        const headers: IncomingHttpHeaders = {};
        for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !HOP_BY_HOP.includes(name)) headers[name] = value;
        res.writeHead(answer.statusCode ?? 502, headers);
        answer.pipe(res);
      },
    );
    out.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad gateway\n');
      } else res.destroy();
    });
    req.pipe(out);
  };

  const server = opts.tls ? createHttpsServer({ key: opts.tls.key, cert: opts.tls.cert }, onRequest) : createHttpServer(onRequest);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const target = forwardablePath(req.url ?? '');
    if (!target || String(req.headers['upgrade'] ?? '').toLowerCase() !== 'websocket') {
      refused.push(`UPGRADE ${pathOnly(req.url)}`);
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    forwarded.push(`UPGRADE ${pathOnly(target)}`);
    const headers = forwardedHeaders(req.headers, clientAddress(req.socket), proto, true);
    const upstreamSocket = connect(Number(upstream.port), upstream.hostname, () => {
      const lines = [`${req.method} ${target} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) {
        for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) lines.push(`${name}: ${v}`);
      }
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    sockets.add(upstreamSocket);
    const closeBoth = () => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    upstreamSocket.once('close', () => {
      sockets.delete(upstreamSocket);
      socket.destroy();
    });
    upstreamSocket.on('error', closeBoth);
    socket.on('error', closeBoth);
    socket.once('close', () => upstreamSocket.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `${proto}://127.0.0.1:${port}`,
    port,
    forwarded,
    refused,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
