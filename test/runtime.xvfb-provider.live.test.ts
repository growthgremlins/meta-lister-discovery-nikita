import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headedDescribe } from './helpers/headed.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { x11Handshake } from '../src/infrastructure/runtime/x11_handshake.js';

// U1/U3: real Xvfb and a real handshake. Prints HEADED TESTS: NOT RUN on W; required (failing if impossible) on Linux CI.
headedDescribe('XvfbDisplayProvider with a real Xvfb', () => {
  it('acquires 1920x1080x24, rejects a wrong cookie, and reports loss when Xvfb dies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreidas-xvfb-'));
    const provider = new XvfbDisplayProvider({ runtimeDir: dir });
    try {
      const lease = await provider.acquire('live-acct');
      const r = await lease.verify();
      expect(r.geometry).toEqual({ width: 1920, height: 1080, depth: 24 });
      const sock = `/tmp/.X11-unix/X${lease.display.slice(1)}`;
      await expect(x11Handshake(sock, Buffer.alloc(16, 1), 2000)).rejects.toMatchObject({ code: 'AUTH_REJECTED' });
      process.kill(lease.serverPid, 'SIGKILL');
      await expect(lease.lost).resolves.toMatchObject({ code: 'DISPLAY_LOST' });
      await lease.release();
      expect(provider.active()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
