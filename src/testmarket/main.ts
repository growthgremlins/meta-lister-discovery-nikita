import { loadServerTls, type ServerTls } from '../shared/http.js';
import { createTestmarketServer } from './server.js';

// Starts testmarket on its own, e.g. on the dev machine or next to the mini PC for the hardware demo.
// TESTMARKET_USERS="sam.seller:password1,riley:password2" seeds test accounts (owned test data only).
// TESTMARKET_TLS_CERT_FILE + TESTMARKET_TLS_KEY_FILE serve HTTPS (optional; a browser using it must trust that CA, and
// the pilot CA never goes into the box's browser store: docs/ops/PILOT_CLOUD.md).
const controlToken = process.env['TESTMARKET_CONTROL_TOKEN'] ?? '';
if (controlToken.length < 16) {
  console.error('Set TESTMARKET_CONTROL_TOKEN to a random value of at least 16 characters.');
  process.exit(2);
}

let tls: ServerTls | undefined = undefined;
try {
  tls = loadServerTls(process.env['TESTMARKET_TLS_CERT_FILE'], process.env['TESTMARKET_TLS_KEY_FILE']);
} catch (err) {
  console.error(`${(err as Error).message}. Set both TESTMARKET_TLS_CERT_FILE and TESTMARKET_TLS_KEY_FILE, or neither.`);
  process.exit(2);
}

const tm = await createTestmarketServer({
  controlToken,
  port: Number(process.env['TESTMARKET_PORT'] ?? 4100),
  host: process.env['TESTMARKET_HOST'] ?? '127.0.0.1',
  tls,
});

for (const spec of (process.env['TESTMARKET_USERS'] ?? '').split(',').filter(Boolean)) {
  const [username = '', password = ''] = spec.split(':');
  if (username && password) tm.store.createUser({ username, password });
}

console.log(JSON.stringify({ msg: 'testmarket listening', url: tm.url, tls: Boolean(tls) }));

const stop = async () => {
  await tm.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
