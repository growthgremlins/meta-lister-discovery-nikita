// Cycle 3 bridge fixture service worker (synthetic; drives only our own TestMarket on 127.0.0.1).
// Same envelope rules as the real handle.ts: {v:1, kind, correlation_id, nonce, body}; replies echo v, kind,
// correlation_id and nonce; errors are body.error in UNSUPPORTED|INVALID|BUSY|NOT_READY. No key material anywhere.
// Action kinds (listing.run, reply.send) accept and run in the background, idempotent on body.attempt_id;
// listing.status reports the state by attempt_id. A test flag body.force may be 'publish_unconfirmed' (submit, then
// never report a confirmation) or 'blocked' (do not submit).
// inbox.read is a READ kind: its body must be empty ({}), it replies BUSY while any run is running or another read is in
// flight, and otherwise opens one background tab on /inbox, then each thread's page in turn, and returns
// {state:'ok', threads} shaped like the page adapter's readInbox. Test knob: chrome.storage.local fixtureInboxState =
// logged_out|challenged|wrong_account|unavailable answers that state without touching a page. Any reader failure is
// {state:'unavailable', reason:'reader_error'}.
const bootId = crypto.randomUUID();
let handled = 0;
const runs = new Map(); // attempt_id -> { state, reason?, external_id? }
let inboxReading = false;

const reply = (env, body) => ({ v: 1, kind: env.kind, correlation_id: env.correlation_id, nonce: env.nonce, body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTab(tabId, pathRe, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'complete' && t.url && pathRe.test(new URL(t.url).pathname)) return new URL(t.url).pathname;
    await sleep(50);
  }
  throw new Error('NO_PAGE');
}

async function origin(body) {
  if (typeof body.base_url === 'string' && /^http:\/\/127\.0\.0\.1(:\d+)?\/?$/.test(body.base_url)) return new URL(body.base_url).origin;
  const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
  if (!tabs[0] || !tabs[0].url) throw new Error('NO_TESTMARKET_TAB');
  return new URL(tabs[0].url).origin;
}

// Injected into the page: fill the fields, then click (unless told not to). Returns nothing the page can read back.
function fillAndClick(fields, textarea, submitSelector, click) {
  for (const [name, value] of Object.entries(fields)) {
    const el = document.querySelector('input[name=' + name + ']');
    if (el) el.value = value;
  }
  for (const [name, value] of Object.entries(textarea)) {
    const el = document.querySelector('textarea[name=' + name + ']');
    if (el) el.value = value;
  }
  const btn = document.querySelector(submitSelector);
  if (!btn) return false;
  if (click) btn.click();
  return true;
}

async function drive(attemptId, kind, body) {
  const st = runs.get(attemptId);
  let tabId;
  try {
    const base = await origin(body);
    let path;
    let fields = {};
    let textarea = {};
    let submit;
    let done;
    let okPath;
    if (kind === 'reply.send') {
      path = '/inbox/' + encodeURIComponent(body.thread_id);
      textarea = { body: String(body.text) };
      submit = '[data-testid=reply-submit]';
      done = 'sent';
      okPath = new RegExp('^/inbox/' + body.thread_id + '$');
    } else if (body.op === 'retire') {
      path = '/listings/' + encodeURIComponent(body.external_id);
      submit = '[data-testid=retire-submit]';
      done = 'retired';
      okPath = new RegExp('^/listings/' + body.external_id + '$');
    } else {
      const p = body.package;
      path = body.op === 'update' ? '/listings/' + encodeURIComponent(body.external_id) + '/edit' : '/listings/new';
      fields = { title: p.title, year: String(p.year), make: p.make, model: p.model, trim: p.trim, mileage: String(p.mileage), price: String(p.price_usd), vin: p.vin, stock: p.stock_number };
      textarea = { description: p.description };
      submit = '[data-testid=listing-submit]';
      done = body.op === 'update' ? 'updated' : 'published';
      okPath = body.op === 'update' ? new RegExp('^/listings/' + body.external_id + '$') : /^\/listings\/tml_[a-z0-9]+$/;
    }
    const tab = await chrome.tabs.create({ url: base + path, active: false });
    tabId = tab.id;
    await waitTab(tabId, /.*/, 15000);
    const force = body.force;
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: fillAndClick, args: [fields, textarea, submit, force !== 'blocked'] });
    if (force === 'blocked' || !res || res.result !== true) {
      st.state = 'blocked';
      st.reason = force === 'blocked' ? 'FORCED_BLOCK' : 'FORM_NOT_FOUND';
      return;
    }
    if (force === 'publish_unconfirmed') {
      st.state = 'publish_unconfirmed'; // clicked, but we deliberately never look for a confirmation
      return;
    }
    try {
      const landed = await waitTab(tabId, okPath, 15000);
      st.external_id = landed.split('/')[2];
      st.state = done;
    } catch {
      st.state = 'publish_unconfirmed';
    }
  } catch (err) {
    // Nothing was submitted if we never reached the click; anywhere later is unconfirmed.
    st.state = tabId === undefined ? 'blocked' : 'publish_unconfirmed';
    if (st.state === 'blocked') st.reason = String((err && err.message) || 'ERROR');
  } finally {
    if (tabId !== undefined && st.state !== 'publish_unconfirmed') chrome.tabs.remove(tabId).catch(() => {});
  }
}

async function readInboxPages() {
  let tabId;
  try {
    const base = await origin({});
    const tab = await chrome.tabs.create({ url: base + '/inbox', active: false });
    tabId = tab.id;
    await waitTab(tabId, /^\/inbox$/, 15000);
    const [rowsRes] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Array.from(document.querySelectorAll('[data-testid=thread-row]')).map((e) => ({ ...e.dataset })),
    });
    const rows = (rowsRes && rowsRes.result) || [];
    const threads = [];
    for (const row of rows) {
      const threadId = row.threadId || '';
      await chrome.tabs.update(tabId, { url: base + '/inbox/' + encodeURIComponent(threadId) });
      await waitTab(tabId, new RegExp('^/inbox/' + encodeURIComponent(threadId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), 15000);
      const [msgRes] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () =>
          Array.from(document.querySelectorAll('[data-testid=message]')).map((e) => ({
            id: e.dataset.messageId || '',
            direction: e.dataset.direction || '',
            sentAt: e.dataset.sentAt || null,
            body: (e.querySelector('.body') || {}).textContent || '',
          })),
      });
      const messages = (msgRes && msgRes.result) || [];
      threads.push({
        external_thread_id: threadId,
        external_listing_id: row.listingId || null,
        buyer_handle: row.buyer || '',
        messages: messages.map((m) => ({ external_message_id: m.id, direction: m.direction === 'BUYER' ? 'IN' : 'OUT', body: m.body, sent_at: m.sentAt })),
      });
    }
    return { state: 'ok', threads };
  } catch {
    return { state: 'unavailable', reason: 'reader_error' };
  } finally {
    if (tabId !== undefined) chrome.tabs.remove(tabId).catch(() => {});
  }
}

async function handle(env) {
  if (!env || typeof env !== 'object' || env.v !== 1 || typeof env.kind !== 'string' || env.kind === '' || typeof env.correlation_id !== 'string' || typeof env.nonce !== 'string' || !env.body || typeof env.body !== 'object' || Array.isArray(env.body)) {
    const raw = env && typeof env === 'object' ? env : {};
    return { v: 1, kind: 'error', correlation_id: typeof raw.correlation_id === 'string' ? raw.correlation_id : '', nonce: typeof raw.nonce === 'string' ? raw.nonce : '', body: { error: 'INVALID' } };
  }
  const known = ['ping', 'version', 'read_state', 'key.status', 'listing.run', 'listing.status', 'reply.send', 'inbox.read'];
  if (!known.includes(env.kind)) return reply(env, { error: 'UNSUPPORTED' });
  handled += 1;
  const body = env.body;
  switch (env.kind) {
    case 'ping':
      return reply(env, { pong: true });
    case 'version':
      return reply(env, { version: chrome.runtime.getManifest().version, build: 'bridge' });
    case 'read_state':
      return reply(env, { boot_id: bootId, handled });
    case 'key.status': {
      // Test-only knob: the fixture holds no key. A test writes one of these state words to chrome.storage.local.
      let state = 'absent';
      try {
        const got = await chrome.storage.local.get('fixtureKeyState');
        if (['absent', 'valid', 'invalid', 'revoked', 'error'].includes(got.fixtureKeyState)) state = got.fixtureKeyState;
      } catch {
        // keep the default
      }
      return reply(env, { state });
    }
    case 'inbox.read': {
      if (Object.keys(body).length !== 0) return reply(env, { error: 'INVALID' });
      if (inboxReading || Array.from(runs.values()).some((r) => r.state === 'running')) return reply(env, { error: 'BUSY' });
      inboxReading = true;
      try {
        try {
          const got = await chrome.storage.local.get('fixtureInboxState');
          if (['logged_out', 'challenged', 'wrong_account', 'unavailable'].includes(got.fixtureInboxState)) {
            return reply(env, got.fixtureInboxState === 'unavailable' ? { state: 'unavailable', reason: 'fixture_forced' } : { state: got.fixtureInboxState });
          }
        } catch {
          // no knob: read the page
        }
        return reply(env, await readInboxPages());
      } finally {
        inboxReading = false;
      }
    }
    case 'listing.status': {
      const st = runs.get(String(body.attempt_id));
      return reply(env, st ? { ...st } : { state: 'unknown_attempt' });
    }
    default: {
      const attemptId = typeof body.attempt_id === 'string' ? body.attempt_id : '';
      if (!attemptId) return reply(env, { error: 'INVALID', performed: false });
      if (runs.has(attemptId)) return reply(env, { accepted: true, duplicate: true }); // never a second submit
      runs.set(attemptId, { state: 'running' });
      drive(attemptId, env.kind, body);
      return reply(env, { accepted: true });
    }
  }
}

globalThis.__dreidasHandle = handle;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.dreidas === 'wake') sendResponse({ boot_id: bootId });
  return false;
});
