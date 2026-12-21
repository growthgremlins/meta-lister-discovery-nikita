import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { isSafeId } from '../../src/shared/ids.js';
import { fixtureSignIn } from '../helpers/enroll.js';

/**
 * TEST FIXTURE ONLY, for loopback dry runs with testmarket TEST users. Signs a test user in inside one account's worker
 * profile, reading the test password from PILOT_TESTMARKET_PASSWORD. Never use it for a real person's account: real
 * salespeople sign in themselves through the remote sign-in screen. Stop the worker first (one browser per profile).
 *   node --import tsx test/tools/fixture-enroll.ts --data-dir WORKER_DATA_DIR --account ACCOUNT_ID --url TESTMARKET_URL --username NAME
 */
const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, account: { type: 'string' }, url: { type: 'string' }, username: { type: 'string' } } });
const dataDir = values['data-dir'];
const account = values.account;
const url = values.url;
const username = values.username;
const password = process.env['PILOT_TESTMARKET_PASSWORD'];
if (!dataDir || !account || !url || !username || !password) {
  console.error('Usage: (PILOT_TESTMARKET_PASSWORD set) node --import tsx test/tools/fixture-enroll.ts --data-dir DIR --account ACCOUNT_ID --url TESTMARKET_URL --username NAME');
  process.exit(2);
}
if (!isSafeId(account)) {
  console.error(`"${account}" is not a valid account id`);
  process.exit(2);
}

const profile = path.join(path.resolve(dataDir), 'profiles', account);
const context = await chromium.launchPersistentContext(profile, { headless: true });
try {
  await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), new URL(url).origin, username, password);
  console.log(`TEST FIXTURE signed ${username} in to ${profile}`);
} finally {
  await context.close();
}
