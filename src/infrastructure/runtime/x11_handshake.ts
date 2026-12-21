import net from 'node:net';
import { DisplayError, type DisplayReadiness } from './display.js';

/**
 * Minimal X11 connection-setup handshake (spec ADR-04). Sends the 48-byte little-endian request with MIT-MAGIC-COOKIE-1
 * and reads only the fixed reply header, the vendor string, the pixmap formats and the first SCREEN. The cookie is never
 * logged and never put in an error detail.
 */
const AUTH_NAME = Buffer.from('MIT-MAGIC-COOKIE-1', 'latin1'); // 18 bytes

export function buildConnectionRequest(cookie: Buffer): Buffer {
  if (cookie.length !== 16) throw new DisplayError('HANDSHAKE_FAILED', 'cookie must be 16 bytes');
  const req = Buffer.alloc(48);
  req[0] = 0x6c; // little-endian
  req.writeUInt16LE(11, 2);
  req.writeUInt16LE(0, 4);
  req.writeUInt16LE(AUTH_NAME.length, 6);
  req.writeUInt16LE(16, 8);
  AUTH_NAME.copy(req, 12);
  cookie.copy(req, 32);
  return req;
}

export function parseSuccessReply(reply: Buffer): Omit<DisplayReadiness, 'display' | 'handshakeMs'> {
  const fail = (why: string): never => {
    throw new DisplayError('HANDSHAKE_FAILED', why);
  };
  if (reply.length < 40) fail('reply too short');
  const vendorLen = reply.readUInt16LE(24);
  const formats = reply[29]!;
  const screens = reply[28]!;
  if (screens < 1) fail('no screens');
  const vendor = reply.subarray(40, 40 + vendorLen).toString('latin1');
  const screenAt = 40 + Math.ceil(vendorLen / 4) * 4 + formats * 8;
  if (reply.length < screenAt + 40) fail('reply too short for the first screen');
  return {
    ok: true,
    vendor,
    geometry: { width: reply.readUInt16LE(screenAt + 20), height: reply.readUInt16LE(screenAt + 22), depth: reply[screenAt + 38] as 24 },
  };
}

export function x11Handshake(socketPath: string, cookie: Buffer, timeoutMs: number): Promise<DisplayReadiness & { rawStatus: 1 }> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let have = 0;
    let settled = false;
    const socket = net.createConnection({ path: socketPath });
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new DisplayError('HANDSHAKE_FAILED', 'timeout', { timeoutMs }))), timeoutMs);
    timer.unref?.();
    socket.on('connect', () => socket.write(buildConnectionRequest(cookie)));
    socket.on('error', (err) => done(() => reject(new DisplayError('HANDSHAKE_FAILED', 'socket error', { errno: (err as NodeJS.ErrnoException).code ?? 'unknown' }))));
    socket.on('close', () => done(() => reject(new DisplayError('HANDSHAKE_FAILED', 'server closed early'))));
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      have += chunk.length;
      if (have < 8) return;
      const buf = Buffer.concat(chunks);
      const status = buf[0];
      const total = 8 + buf.readUInt16LE(6) * 4;
      if (have < total) return;
      if (status === 0) {
        const reason = buf.subarray(8, 8 + buf[1]!).toString('latin1').replace(/[^\x20-\x7e]/g, '?');
        return done(() => reject(new DisplayError('AUTH_REJECTED', 'server refused the connection', { reason })));
      }
      if (status === 2) return done(() => reject(new DisplayError('AUTH_REJECTED', 'server asked for further authentication')));
      if (status !== 1) return done(() => reject(new DisplayError('HANDSHAKE_FAILED', `unknown status ${String(status)}`)));
      try {
        const parsed = parseSuccessReply(buf.subarray(0, total));
        const display = socketPath.match(/X(\d+)$/)?.[1];
        done(() => resolve({ ...parsed, display: display ? `:${display}` : socketPath, handshakeMs: Math.round(performance.now() - started), rawStatus: 1 }));
      } catch (err) {
        done(() => reject(err));
      }
    });
  });
}
