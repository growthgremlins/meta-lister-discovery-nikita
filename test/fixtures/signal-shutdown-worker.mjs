// TEST FIXTURE: a stand-in worker process that signs one account in to a local page (a persistent cookie), then gets
// the stop signal the way systemd delivers it and shuts down the way src/worker/main.ts does: its own handler, a short
// asynchronous stop, then BrowserSupervisor.closeAll(). It prints one JSON line with what happened, then exits 0.
//   node --import tsx signal-shutdown-worker.mjs <profilesDir> <SIGTERM|SIGINT> <stopDelayMs>
// The signal is delivered with process.emit, so its listeners run exactly as for a real signal on every platform
// (on Windows a real SIGTERM is a hard kill that no listener sees).
import http from 'node:http';
import { readdirSync } from 'node:fs';
import { BrowserSupervisor } from '../../src/worker/browser.ts';
import { UnsafeDevelopmentProfileGuard } from '../../src/worker/profile_guard.ts';

const [profilesDir, signal, delayArg] = process.argv.slice(2);
const stopDelayMs = Number(delayArg ?? 100);
const accountId = 'acc_signalshutdown01';

const server = http
  .createServer((req, res) => {
    if (req.url === '/login') res.setHeader('set-cookie', 'session=signed-in; Max-Age=86400; Path=/; HttpOnly');
    res.setHeader('content-type', 'text/html');
    res.end(`<p id="who">${/(^|;\s*)session=signed-in/.test(req.headers.cookie ?? '') ? 'LOGGED_IN' : 'LOGGED_OUT'}</p>`);
  })
  .listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const logs = [];
const logger = { log: (level, msg) => logs.push({ level, msg }), child: () => logger };
const make = () => new BrowserSupervisor(profilesDir, { headless: true, guard: new UnsafeDevelopmentProfileGuard(), logger, closeTimeoutMs: 15_000 });

const supervisor = make();
const context = await supervisor.context(accountId, { provision: true });
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(`${origin}/login`);
await page.goto(`${origin}/`);
const before = await page.textContent('#who');

const stopped = new Promise((resolve) => {
  process.on(signal, () => {
    // As main.ts: the worker's stop runs asynchronously (the runner finishes its tick and running jobs first).
    setTimeout(() => {
      const started = Date.now();
      void supervisor.closeAll().then(() => resolve(Date.now() - started));
    }, stopDelayMs);
  });
});
process.emit(signal, signal);
const closeMs = await stopped;
const singletonLeft = readdirSync(supervisor.profileDir(accountId)).filter((n) => /^Singleton/.test(n));

// The restart: a new supervisor opens the same profile.
const again = make();
const page2 = await again.page(accountId);
await page2.goto(`${origin}/`);
const after = await page2.textContent('#who');
await again.closeAll();
server.close();

process.stdout.write(
  `${JSON.stringify({
    before,
    after,
    closeMs,
    singletonLeft,
    unexpectedExit: logs.some((l) => l.msg.startsWith('browser exited unexpectedly')),
  })}\n`,
);
process.exit(0);
