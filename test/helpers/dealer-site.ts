import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';

/*
 * Serves a synthetic dealership website from a fixture folder on 127.0.0.1, port 0, so inventory tests never touch a
 * real site. The fetcher reaches it under the site's own host name (www.ridgeline-motors.test and so on) through the
 * stub resolver in dns-stub.ts. Every "{{origin}}" in a served text file becomes http://<host>:<port>, and every "{{port}}" the port alone (for a
 * second host name, such as a photo host, that the stub resolver also maps to this server).
 *
 * A path maps to <folder>/site/<path>; a path ending in "/" maps to its index.html. A request with a query string is
 * first looked up as a file named after the query inside the path's folder (/used-cars/?page=2 serves
 * site/used-cars/page=2.html, /api/inventory?offset=4&limit=4 serves site/api/inventory/offset=4&limit=4.json), so a
 * fixture can hold paged listings; without such a file the query is ignored. Controls let a test change the site
 * between runs: replace or remove a page, answer an error status (with Retry-After, say), hang until the client gives
 * up, answer with a bot challenge, or change robots.txt. A control is set for a path, or for one path with its query
 * ("/used-cars/?page=2"), which then wins over the control for the bare path. down() takes the whole site off the
 * network (every connection is cut before an answer) until up().
 */

export interface DealerSite {
  /** http://<host>:<port>, without a trailing slash. */
  origin: string;
  host: string;
  port: number;
  /** Every path requested (with query), in order, robots.txt included. */
  requests: string[];
  /** How often one path was requested. */
  hits(pathname: string): number;
  /** Serves `body` at `pathname` instead of the fixture file ({{origin}} is replaced). */
  replacePage(pathname: string, body: string, contentType?: string): void;
  /** Answers 404 for `pathname`. */
  remove(pathname: string): void;
  /** Answers `status` (default 500) for `pathname`, with any extra response headers (Retry-After, for example). */
  fail(pathname: string, status?: number, headers?: Record<string, string>): void;
  /** Never answers `pathname`; the socket is held until the client gives up or the site closes. */
  timeout(pathname: string): void;
  /** Answers `pathname` with a bot-challenge interstitial (403, "Just a moment..."). */
  challenge(pathname: string): void;
  /** Serves `text` as robots.txt ({{origin}} is replaced). */
  setRobots(text: string): void;
  /** Undoes every control for `pathname`. */
  restore(pathname: string): void;
  /** The whole site is down: every connection, new or kept alive, is cut without an answer until up(). */
  down(): void;
  /** The site answers again, with the controls it had before down(). */
  up(): void;
  close(): Promise<void>;
}

type Override =
  | { type: 'page'; body: string; contentType: string }
  | { type: 'remove' }
  | { type: 'fail'; status: number; headers: Record<string, string> }
  | { type: 'timeout' }
  | { type: 'challenge' };

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
};

const CHALLENGE_PAGE =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing the site.</p></body></html>';

export async function serveDealerSite(folder: string, options: { host: string }): Promise<DealerSite> {
  const root = path.resolve(folder, 'site');
  if (!existsSync(root)) throw new Error(`serveDealerSite: ${root} does not exist`);
  const overrides = new Map<string, Override>();
  const requests: string[] = [];
  const held = new Set<Socket>();
  let origin = '';
  let isDown = false;

  let port = 0;
  const fill = (text: string) => text.split('{{origin}}').join(origin).split('{{port}}').join(String(port));

  const fileFor = (pathname: string): string | null => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    let file = path.resolve(root, '.' + decoded);
    if (file !== root && !file.startsWith(root + path.sep)) return null;
    if (decoded.endsWith('/') || (existsSync(file) && statSync(file).isDirectory())) file = path.join(file, 'index.html');
    return existsSync(file) && statSync(file).isFile() ? file : null;
  };

  /** The file named after the query in the path's folder: <path>/<query>.html or .json. */
  const queryFileFor = (pathname: string, search: string): string | null => {
    const query = search.replace(/^\?/, '');
    if (query === '' || /[/\\]|\.\./.test(query)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const folder = path.resolve(root, '.' + decoded);
    if (folder !== root && !folder.startsWith(root + path.sep)) return null;
    for (const ext of ['.html', '.json']) {
      const file = path.join(folder, query + ext);
      if (existsSync(file) && statSync(file).isFile()) return file;
    }
    return null;
  };

  const send = (res: ServerResponse, status: number, contentType: string, body: string | Buffer, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...headers, 'content-type': contentType, 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://fixture.invalid');
    requests.push(url.pathname + url.search);
    if (isDown) {
      req.socket.destroy();
      return;
    }
    const override = overrides.get(url.pathname + url.search) ?? overrides.get(url.pathname);
    switch (override?.type) {
      case 'page':
        return send(res, 200, override.contentType, fill(override.body));
      case 'remove':
        return send(res, 404, 'text/html; charset=utf-8', '<!DOCTYPE html><title>Not found</title><h1>Page not found</h1>');
      case 'fail':
        return send(res, override.status, 'text/html; charset=utf-8', `<!DOCTYPE html><title>Error</title><h1>Error ${override.status}</h1>`, override.headers);
      case 'timeout':
        held.add(req.socket);
        req.socket.once('close', () => held.delete(req.socket));
        return;
      case 'challenge':
        return send(res, 403, 'text/html; charset=utf-8', CHALLENGE_PAGE);
    }
    const file = queryFileFor(url.pathname, url.search) ?? fileFor(url.pathname);
    if (!file) return send(res, 404, 'text/html; charset=utf-8', '<!DOCTYPE html><title>Not found</title><h1>Page not found</h1>');
    const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const bytes = readFileSync(file);
    send(res, 200, type, /^(text|application\/(xml|json))/.test(type) ? fill(bytes.toString('utf8')) : bytes);
  };

  const server = createServer(handle);
  server.on('connection', (socket) => {
    if (isDown) socket.destroy();
  });
  port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  origin = `http://${options.host}:${port}`;

  return {
    origin,
    host: options.host,
    port,
    requests,
    hits: (pathname) => requests.filter((r) => r === pathname || r.startsWith(pathname + '?')).length,
    replacePage: (pathname, body, contentType = 'text/html; charset=utf-8') => overrides.set(pathname, { type: 'page', body, contentType }),
    remove: (pathname) => overrides.set(pathname, { type: 'remove' }),
    fail: (pathname, status = 500, headers = {}) => overrides.set(pathname, { type: 'fail', status, headers }),
    timeout: (pathname) => overrides.set(pathname, { type: 'timeout' }),
    challenge: (pathname) => overrides.set(pathname, { type: 'challenge' }),
    setRobots: (text) => overrides.set('/robots.txt', { type: 'page', body: text, contentType: 'text/plain; charset=utf-8' }),
    restore: (pathname) => overrides.delete(pathname),
    down: () => {
      isDown = true;
      server.closeIdleConnections();
    },
    up: () => {
      isDown = false;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of held) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
