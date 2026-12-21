#!/usr/bin/env node
// TEST FIXTURE ONLY - for testmarket, the marketplace-like app we own. Never for a real platform.
// Stands in for the salesperson signing in themselves until the remote enrollment screen (Plan B) exists.
// Product code never types a salesperson's password: this file is not compiled into dist/, ships only in a release
// built with --with-test-fixtures, takes a TEST password on stdin (ops/testing/enroll-test-account.sh pipes it in),
// never prints it, and refuses any site that is not testmarket.
// Usage: printf '%s' "$TEST_PASSWORD" | node enroll-testmarket-fixture.mjs --profile <dir> --base-url <url> --username <user>
// Exit codes: 0 signed in, 1 sign-in failed, 2 usage, 3 not testmarket, 4 the profile could not be opened.
// Exit 1 also covers a login page that could not be loaded or read ("could not load ...; typed nothing") and any other
// unexpected error ("the fixture stopped: ..."); each prints one plain line on stderr.
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const USAGE = 'usage: printf %s "$TEST_PASSWORD" | node enroll-testmarket-fixture.mjs --profile <dir> --base-url <testmarket URL> --username <test user>';
const TESTMARKET_NOTE = 'testmarket is an owned test application, not Facebook Marketplace.';
const REAL_PLATFORMS = /(^|\.)(facebook\.com|fb\.com|messenger\.com|meta\.com|instagram\.com)$/i;

let context = null;
let password = '';
let finishing = null;

/** The first line of an error's message, with the TEST password blanked out should a message ever echo it. */
function firstLine(err) {
  const line = String(err?.message ?? err).split('\n')[0];
  return password ? line.split(password).join('[TEST password]') : line;
}

function finish(code, message, stream = process.stderr) {
  // The first ending wins: an error raised while closing the browser cannot change the exit code already chosen.
  finishing ??= (async () => {
    if (context) await context.close().catch(() => undefined);
    await new Promise((resolve) => stream.write(`${message}\n`, resolve));
    process.exit(code);
  })();
  return finishing;
}

// Anything not handled below ends as a sign-in failure (exit 1) that says what went wrong, not as a stack trace.
process.on('uncaughtException', (err) => void finish(1, `the fixture stopped: ${firstLine(err)}`));
process.on('unhandledRejection', (err) => void finish(1, `the fixture stopped: ${firstLine(err)}`));

let values;
try {
  ({ values } = parseArgs({ options: { profile: { type: 'string' }, 'base-url': { type: 'string' }, username: { type: 'string' } } }));
} catch (err) {
  await finish(2, `${err.message}\n${USAGE}`);
}
const profile = values.profile;
const username = values.username;
const baseUrl = values['base-url'];
if (!profile || !username || !baseUrl) await finish(2, USAGE);

let origin;
try {
  origin = new URL(baseUrl);
} catch {
  await finish(2, `not a URL: ${baseUrl}`);
}
if (origin.protocol !== 'http:' && origin.protocol !== 'https:') await finish(2, `not an http(s) URL: ${baseUrl}`);
if (REAL_PLATFORMS.test(origin.hostname)) {
  await finish(3, 'this fixture is only for testmarket; on a real platform the salesperson signs in through the enrollment screen');
}
if (process.stdin.isTTY) await finish(2, `pipe the TEST password in on stdin\n${USAGE}`);

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
if (!password) await finish(2, 'no TEST password on stdin');

try {
  // Same launch settings as the worker (src/worker/browser.ts), so the profile is used exactly the same way.
  context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 900 }, acceptDownloads: false });
} catch (err) {
  await finish(4, `could not open the browser profile (stop the worker first): ${firstLine(err)}`);
}

const loginUrl = new URL('/login', origin).toString();
let page;
let note;
try {
  page = context.pages()[0] ?? (await context.newPage());
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const noteCount = await page.locator('p.note').count();
  note = noteCount > 0 ? (await page.locator('p.note').first().textContent())?.trim() : null;
} catch (err) {
  await finish(1, `could not load ${loginUrl}: ${firstLine(err)}; typed nothing`);
}
if (note !== TESTMARKET_NOTE) await finish(3, `${origin.origin} is not testmarket (its "owned test application" note is missing); typed nothing`);

await page.fill('input[name=username]', username);
await page.fill('input[name=password]', password);
await Promise.all([
  page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame(), timeout: 30_000 }),
  page.click('[data-testid=login-submit]'),
]);
await page.waitForLoadState('domcontentloaded');
if ((await page.locator('[data-testid=login-error]').count()) > 0) await finish(1, 'testmarket refused the sign-in (wrong username or password)');
const shown = (await page.locator('[data-testid=current-user]').first().textContent({ timeout: 5_000 }).catch(() => null))?.trim();
const landed = new URL(page.url()).pathname;
if (landed !== '/listings/mine' || shown !== username) await finish(1, `sign-in did not reach "My listings" as ${username} (page: ${landed})`);
await finish(0, JSON.stringify({ enrolled: true, username, profile }), process.stdout);
