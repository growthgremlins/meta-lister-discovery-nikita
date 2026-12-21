// Synthetic Cycle 2 fixture service worker. It answers only the idempotent read kinds and takes no action on its own.
// Node reaches it through the Playwright Worker handle (worker.evaluate calling globalThis.__dreidasHandle).
const READ_KINDS = ['ping', 'version', 'read_state'];
const bootId = crypto.randomUUID();
let handled = 0;

function reply(env, body) {
  return { v: 1, kind: env.kind, correlation_id: env.correlation_id, nonce: env.nonce, body };
}

async function handle(env) {
  if (!env || typeof env !== 'object' || env.v !== 1 || typeof env.kind !== 'string') {
    return { v: 1, kind: 'error', correlation_id: String((env && env.correlation_id) || ''), nonce: String((env && env.nonce) || ''), body: { error: 'UNSUPPORTED' } };
  }
  if (!READ_KINDS.includes(env.kind)) return reply(env, { error: 'UNSUPPORTED' });
  handled += 1;
  if (env.kind === 'ping') return reply(env, { pong: true });
  if (env.kind === 'version') return reply(env, { version: chrome.runtime.getManifest().version });
  const delay = env.body && typeof env.body.delayMs === 'number' ? Math.min(Math.max(env.body.delayMs, 0), 10000) : 0;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  return reply(env, { boot_id: bootId, handled });
}

globalThis.__dreidasHandle = handle;

// Wake-up channel for extension pages (wake.html); the reply is the boot id only.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.dreidas === 'wake') sendResponse({ boot_id: bootId });
  return false;
});
