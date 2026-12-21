import { appendFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { fakeLaunchArgsForPort } from './server.js';

/*
 * TEST ONLY (task e2e-3). Loaded into a real worker process with `node --import tsx --import <this file>` so the
 * worker's own, unchanged browser launcher (src/worker/browser.ts) opens its account browsers with the fake's host
 * mapping: www.facebook.com resolves to the local fake Facebook server, every other name resolves to nothing, and the
 * fake's throwaway certificate is accepted. Without the fake's port the worker does not start at all, so a worker meant
 * for the fake can never open a browser that could reach a real host.
 *
 * DREIDAS_TEST_FAKE_FB_PORT   the fake's port on 127.0.0.1 (required)
 * DREIDAS_TEST_PRELOAD_LOG    a file, outside the worker's data folder, that gets one line per browser start:
 *                             "<pid> <account folder name>" (no secret), so a test can tell which process opened it.
 */

const port = Number(process.env['DREIDAS_TEST_FAKE_FB_PORT']);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  process.stderr.write('worker-preload: DREIDAS_TEST_FAKE_FB_PORT is not set; refusing to run a worker that could reach a real host\n');
  process.exit(3);
}
const args = fakeLaunchArgsForPort(port);
const logFile = process.env['DREIDAS_TEST_PRELOAD_LOG'];
if (logFile) appendFileSync(logFile, `${process.pid} loaded\n`);

const launchPersistentContext = chromium.launchPersistentContext.bind(chromium);
chromium.launchPersistentContext = (async (userDataDir: string, options: Parameters<typeof launchPersistentContext>[1] = {}) => {
  if (logFile) appendFileSync(logFile, `${process.pid} launch ${userDataDir.split(/[\\/]/).pop()}\n`);
  return launchPersistentContext(userDataDir, { ...options, args: [...(options.args ?? []), ...args], ignoreHTTPSErrors: true });
}) as typeof chromium.launchPersistentContext;

// Any other way of starting a browser in this process is refused: it would not carry the mapping.
chromium.launch = (() => Promise.reject(new Error('worker-preload: only launchPersistentContext is mapped to the fake'))) as typeof chromium.launch;
chromium.launchServer = (() => Promise.reject(new Error('worker-preload: only launchPersistentContext is mapped to the fake'))) as typeof chromium.launchServer;
chromium.connectOverCDP = (() => Promise.reject(new Error('worker-preload: only launchPersistentContext is mapped to the fake'))) as typeof chromium.connectOverCDP;
