import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

/*
 * A dealer-site stand-in on loopback for the agent's fetch tests. It records every request it receives, so a test
 * can prove that the browser asked for the page and for nothing else.
 */

/** A page that would load a script, a style sheet, an image and a frame, and whose scripts would call /beacon. */
export const PAGE_BODY = Buffer.concat([
  Buffer.from(
    '<!doctype html><html><head><title>Inventory</title>' +
      '<link rel="stylesheet" href="/beacon.css"><script src="/beacon.js"></script>' +
      "<script>fetch('/beacon', { method: 'POST' }); new Image().src = '/beacon-pixel'; navigator.sendBeacon && navigator.sendBeacon('/beacon');</script>" +
      '</head><body><img src="/beacon.png"><iframe src="/beacon-frame"></iframe><p>caf',
    'latin1',
  ),
  // One byte that is not valid UTF-8 (windows-1252 "é"), then a NUL: the body must come back byte for byte.
  Buffer.from([0xe9, 0x00]),
  Buffer.from('</p><script>window.DDC = { inventory: [{ vin: "1FTEW1EP5JFA00001" }] };</script></body></html>\r\n', 'latin1'),
]);

/** A 1x1 PNG. */
export const IMAGE_BODY = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export const DENIED_BODY = Buffer.from('<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>Reference #18.abc</body></html>');

export interface FixtureSite {
  port: number;
  /** http://127.0.0.1:<port> */
  origin: string;
  /** "METHOD path" of every request received, in order. */
  seen: string[];
  /** Resolves when a request for this path has arrived. */
  waitFor(path: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function startFixtureSite(): Promise<FixtureSite> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    seen.push(`${req.method} ${path}`);
    const port = (server.address() as AddressInfo).port;
    switch (path) {
      case '/page':
        res.writeHead(200, {
          'content-type': 'text/html; charset=windows-1252',
          'content-length': PAGE_BODY.length,
          etag: '"page-v1"',
          'last-modified': 'Tue, 01 Dec 2026 08:00:00 GMT',
          'x-robots-tag': 'noarchive',
          server: 'fixture',
          'set-cookie': 'session=secret; Path=/',
          'x-internal': 'not-for-the-cloud',
        });
        return void res.end(PAGE_BODY);
      case '/redirect-same':
        return void res.writeHead(302, { location: '/page' }).end();
      case '/redirect-out':
        // Same server under another name: "localhost" is not among the allowed hosts of the test that uses this.
        return void res.writeHead(302, { location: `http://localhost:${port}/page` }).end();
      case '/redirect-intranet':
        return void res.writeHead(302, { location: 'http://intranet.example/page' }).end();
      case '/image.png':
        return void res.writeHead(200, { 'content-type': 'image/png', 'content-length': IMAGE_BODY.length }).end(IMAGE_BODY);
      case '/big-declared':
        return void res.writeHead(200, { 'content-type': 'text/html', 'content-length': 50_000 }).end(Buffer.alloc(50_000, 0x61));
      case '/big-chunked': {
        // No content-length: the size shows only as the body arrives.
        res.writeHead(200, { 'content-type': 'text/html' });
        for (let i = 0; i < 20; i++) res.write(Buffer.alloc(10_000, 0x62));
        return void res.end();
      }
      case '/never':
        return; // no answer at all
      case '/stalled-body':
        res.writeHead(200, { 'content-type': 'text/html' });
        return void res.write('<html><body>first part'); // and then nothing more
      case '/denied':
        return void res
          .writeHead(403, { 'content-type': 'text/html', server: 'AkamaiGHost', 'retry-after': '120', 'content-length': DENIED_BODY.length })
          .end(DENIED_BODY);
      case '/gzip': {
        const packed = gzipSync(PAGE_BODY);
        return void res.writeHead(200, { 'content-type': 'text/html; charset=windows-1252', 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed);
      }
      case '/cacheable':
        return void res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'public, max-age=3600', etag: '"c1"' }).end(`<p>request ${seen.length}</p>`);
      case '/download':
        return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="feed.bin"' }).end(IMAGE_BODY);
      case '/no-content':
        return void res.writeHead(204).end();
      case '/missing':
        return void res.writeHead(404, { 'content-type': 'text/plain' }).end('not here');
      default:
        return void res.writeHead(200, { 'content-type': 'text/plain' }).end('subresource');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    seen,
    waitFor: async (path, timeoutMs = 15_000) => {
      const until = Date.now() + timeoutMs;
      while (!seen.some((entry) => entry.endsWith(` ${path}`))) {
        if (Date.now() > until) throw new Error(`the site saw no request for ${path}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
