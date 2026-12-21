import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildConnectionRequest, x11Handshake } from '../src/infrastructure/runtime/x11_handshake.js';
import { DisplayError } from '../src/infrastructure/runtime/display.js';

/** A fake X server on a named pipe (win32) or a Unix socket in a private temp dir. Never TCP. */
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function successReply(vendor = 'Fake Vendor', width = 1920, height = 1080, depth = 24, formats = 2): Buffer {
  const vpad = Math.ceil(vendor.length / 4) * 4;
  const screenAt = 40 + vpad + formats * 8;
  const total = screenAt + 40;
  const b = Buffer.alloc(total);
  b[0] = 1;
  b.writeUInt16LE(11, 2);
  b.writeUInt16LE((total - 8) / 4, 6);
  b.writeUInt16LE(vendor.length, 24);
  b[28] = 1;
  b[29] = formats;
  b.write(vendor, 40, 'latin1');
  b.writeUInt16LE(width, screenAt + 20);
  b.writeUInt16LE(height, screenAt + 22);
  b[screenAt + 38] = depth;
  return b;
}

function failedReply(reason: string): Buffer {
  const pad = Math.ceil(reason.length / 4) * 4;
  const b = Buffer.alloc(8 + pad);
  b[0] = 0;
  b[1] = reason.length;
  b.writeUInt16LE(pad / 4, 6);
  b.write(reason, 8, 'latin1');
  return b;
}

async function fakeServer(onRequest: (req: Buffer, sock: net.Socket) => void): Promise<{ path: string; requests: Buffer[] }> {
  let path: string;
  if (process.platform === 'win32') {
    path = '\\\\.\\pipe\\dreidas-x11-' + randomBytes(6).toString('hex');
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'dreidas-x11-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    path = join(dir, 'X99');
  }
  const requests: Buffer[] = [];
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let got = Buffer.alloc(0);
    let fired = false;
    sock.on('data', (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= 48 && !fired) {
        fired = true;
        requests.push(got);
        onRequest(got, sock);
      }
    });
  });
  cleanups.push(() => server.close());
  await new Promise<void>((res) => server.listen(path, res));
  return { path, requests };
}

const cookie = Buffer.from('0123456789abcdef', 'latin1');

describe('x11Handshake against a fake server', () => {
  it('sends exactly the 48-byte request', async () => {
    const srv = await fakeServer((_r, s) => s.end(successReply()));
    await x11Handshake(srv.path, cookie, 2000);
    const req = srv.requests[0]!;
    expect(req.length).toBe(48);
    expect(req.equals(buildConnectionRequest(cookie))).toBe(true);
    expect(req[0]).toBe(0x6c);
    expect(req.readUInt16LE(2)).toBe(11);
    expect(req.readUInt16LE(6)).toBe(18);
    expect(req.readUInt16LE(8)).toBe(16);
    expect(req.subarray(12, 30).toString('latin1')).toBe('MIT-MAGIC-COOKIE-1');
    expect(req.subarray(32, 48).equals(cookie)).toBe(true);
  });

  it('parses geometry and vendor from a success reply', async () => {
    const srv = await fakeServer((_r, s) => s.write(successReply('The X.Org Foundation', 1920, 1080, 24)));
    const r = await x11Handshake(srv.path, cookie, 2000);
    expect(r.ok).toBe(true);
    expect(r.vendor).toBe('The X.Org Foundation');
    expect(r.geometry).toEqual({ width: 1920, height: 1080, depth: 24 });
  });

  it('accepts a reply delivered in 1-byte chunks', async () => {
    const srv = await fakeServer((_r, s) => {
      const reply = successReply('Chunky');
      let i = 0;
      const t = setInterval(() => {
        if (i >= reply.length) return clearInterval(t);
        s.write(reply.subarray(i, i + 1));
        i += 1;
      }, 1);
      cleanups.push(() => clearInterval(t));
    });
    const r = await x11Handshake(srv.path, cookie, 5000);
    expect(r.vendor).toBe('Chunky');
    expect(r.geometry.width).toBe(1920);
  });

  it('maps Failed to AUTH_REJECTED with the server reason', async () => {
    const srv = await fakeServer((_r, s) => s.write(failedReply('No protocol specified')));
    const err = await x11Handshake(srv.path, cookie, 2000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DisplayError);
    expect((err as DisplayError).code).toBe('AUTH_REJECTED');
    expect((err as DisplayError).detail['reason']).toBe('No protocol specified');
    expect(JSON.stringify((err as DisplayError).detail)).not.toContain(cookie.toString('latin1'));
  });

  it('maps Authenticate to AUTH_REJECTED', async () => {
    const srv = await fakeServer((_r, s) => {
      const b = Buffer.alloc(8);
      b[0] = 2;
      s.write(b);
    });
    const err = (await x11Handshake(srv.path, cookie, 2000).catch((e: unknown) => e)) as DisplayError;
    expect(err.code).toBe('AUTH_REJECTED');
  });

  it('maps a truncated reply to HANDSHAKE_FAILED', async () => {
    const srv = await fakeServer((_r, s) => s.end(successReply().subarray(0, 30)));
    const err = (await x11Handshake(srv.path, cookie, 2000).catch((e: unknown) => e)) as DisplayError;
    expect(err.code).toBe('HANDSHAKE_FAILED');
  });

  it('maps an early close to HANDSHAKE_FAILED', async () => {
    const srv = await fakeServer((_r, s) => s.destroy());
    const err = (await x11Handshake(srv.path, cookie, 2000).catch((e: unknown) => e)) as DisplayError;
    expect(err.code).toBe('HANDSHAKE_FAILED');
  });

  it('maps silence to HANDSHAKE_FAILED on timeout', async () => {
    const srv = await fakeServer(() => {});
    const t0 = Date.now();
    const err = (await x11Handshake(srv.path, cookie, 200).catch((e: unknown) => e)) as DisplayError;
    expect(err.code).toBe('HANDSHAKE_FAILED');
    expect(err.message).toContain('timeout');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
