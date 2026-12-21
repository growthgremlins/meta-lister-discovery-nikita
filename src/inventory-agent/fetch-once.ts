import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MAX_FETCH_BODY_BYTES } from '../shared/inventory-protocol.js';
import { PageFetcher } from './fetcher.js';
import { startPrivateXvfb } from './xvfb.js';

// Manual check of one address from a box, before a source is assigned to it: the agent's own fetch class, once.
//   node dist/inventory-agent/fetch-once.js <url> [--allowed host,host] [--timeout-ms 30000]
//   (from a checkout: node --import tsx src/inventory-agent/fetch-once.ts <url>)
// Headed, like the service: the DISPLAY of the shell when there is one, else a private Xvfb on Linux. Prints the
// status, the final address, the content type, the body length and its sha256; never the body. It talks to no cloud,
// reads no robots.txt and applies no rate limit: one request, by hand, to a site the dealership asked us to read.
// Exit codes: 0 a response came back (whatever its status), 1 the fetch failed, 2 wrong usage.
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { allowed: { type: 'string' }, 'timeout-ms': { type: 'string' } },
});
const target = positionals[0];
let url: URL | undefined;
try {
  if (target) url = new URL(target);
} catch {
  // reported below
}
const timeoutMs = Number(values['timeout-ms'] ?? 30_000);
if (!url || positionals.length !== 1 || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) {
  console.error('Usage: fetch-once <url> [--allowed host,host] [--timeout-ms 1000..120000]');
  process.exit(2);
}
const allowed = (values.allowed ?? url.hostname)
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

const display = (process.env['META_LISTER_INVENTORY_DISPLAY'] ?? process.env['DISPLAY'] ?? '').trim();
let authDir: string | undefined;
const fetcher = new PageFetcher({
  headless: process.env['META_LISTER_INVENTORY_HEADLESS_FOR_TESTS'] === '1',
  ...(display ? { display } : {}),
  startDisplay: () => startPrivateXvfb({ authDir: (authDir = mkdtempSync(path.join(os.tmpdir(), 'meta-lister-inventory-x11-'))) }),
  // A hand-run check is the operator's call: no memory floor.
  minAvailableMib: 0,
});

let code = 1;
try {
  const result = await fetcher.fetch({ id: `fetch-once-${Date.now()}`, url: url.href, kind: 'document', allowed_hosts: allowed, timeout_ms: timeoutMs, max_bytes: MAX_FETCH_BODY_BYTES });
  if (result.ok) {
    const body = Buffer.from(result.body_base64, 'base64');
    console.log(`status:       ${result.status}`);
    console.log(`final_url:    ${result.final_url}`);
    console.log(`content-type: ${result.headers['content-type'] ?? '(none)'}`);
    console.log(`body length:  ${body.length}`);
    console.log(`sha256:       ${createHash('sha256').update(body).digest('hex')}`);
    console.log(`elapsed_ms:   ${result.elapsed_ms}`);
    code = 0;
  } else {
    console.error(`failed: ${result.code}: ${result.detail}`);
  }
} finally {
  await fetcher.close();
  if (authDir) rmSync(authDir, { recursive: true, force: true });
}
process.exit(code);
