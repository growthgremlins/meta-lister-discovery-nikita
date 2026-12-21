// @ts-check
// The AI Training Dashboard: a small local web server on 127.0.0.1 that serves one page and a
// JSON API over the shared training store. It never listens on the network, and every API call
// needs the dashboard key (a cookie set when the launcher opens the page).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { APP_ID, loadConfig, dbPath, trainingHome, homeId } from './lib/home.mjs';
import { TrainingStore, TrainingError } from './lib/store.mjs';
import { createProvider, ProviderError } from './lib/provider.mjs';
import { replyToTurn, lastTurn, findPatterns, applyPatternAsDraft } from './lib/service.mjs';
import { extractDocument, MAX_UPLOAD_BYTES } from './lib/documents.mjs';
import { TEST_VEHICLES } from './lib/vehicles.mjs';
import { CHAT_STARTERS } from './lib/openers.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC = {
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};
const COOKIE = 'dreidas_training_key';
const MAX_BODY = Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 64 * 1024;

/**
 * @param {object} [opts]
 * @param {string} [opts.home]
 * @param {TrainingStore} [opts.store]
 * @param {() => Promise<import('./lib/provider.mjs').Provider>} [opts.providerFactory] tests inject a provider here
 */
export function createDashboard(opts = {}) {
  const home = opts.home ?? trainingHome();
  const config = loadConfig(home);
  /** @type {TrainingStore|null} */
  let store = opts.store ?? null;
  /** @type {TrainingError|null} */
  let storeError = null;
  const getStore = () => {
    if (store) return store;
    try {
      store = new TrainingStore(dbPath(home));
      storeError = null;
      return store;
    } catch (err) {
      storeError = err instanceof TrainingError ? err : new TrainingError(String(err), 500, 'storage_unavailable');
      throw storeError;
    }
  };
  const providerFactory = opts.providerFactory ?? (() => createProvider(loadConfig(home).provider, home));
  const busyTests = new Set();
  /** @type {number} */
  let port = config.port;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => sendError(res, err));
  });

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    securityHeaders(res);

    if (!hostAllowed(req.headers.host, port)) return send(res, 421, { error: 'wrong_host', message: 'Open the dashboard at 127.0.0.1.' });
    if (url.pathname === '/health') return send(res, 200, { app: APP_ID, pid: process.pid, homeId: homeId(home) });

    const key = loadConfig(home).dashboardKey;
    if (method === 'GET' && url.pathname === '/' && url.searchParams.has('key')) {
      if (!safeEqual(url.searchParams.get('key') ?? '', key)) return sendHtml(res, 401, lockedPage());
      res.setHeader('Set-Cookie', `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${60 * 60 * 24 * 365}`);
      res.writeHead(303, { Location: '/' });
      return res.end();
    }
    const authed = safeEqual(readCookie(req.headers.cookie, COOKIE), key);
    if (method === 'GET' && url.pathname === '/') {
      if (!authed) return sendHtml(res, 401, lockedPage());
      return sendHtml(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'));
    }
    if (method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
      const [file, type] = STATIC[/** @type {keyof typeof STATIC} */ (url.pathname)];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(PUBLIC_DIR, file)));
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not_found', message: 'Not found.' });
    if (!authed) return send(res, 401, { error: 'unauthorized', message: 'Open the dashboard with the launcher (or ask the Training Coach to open it).' });
    if (method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return send(res, 403, { error: 'forbidden', message: 'Request refused.' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'bad_content_type', message: 'Send JSON.' });
    }
    const body = method === 'GET' ? {} : await readJson(req);
    const s = getStore();
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // after "api"
    const route = `${method} /${parts.map((p) => (/^\d+$/.test(p) ? ':n' : p)).join('/')}`;
    const num = (/** @type {number} */ i) => Number(parts[i]);

    switch (route) {
      case 'GET /state': {
        const provider = await providerFactory();
        return send(res, 200, {
          chatStarters: CHAT_STARTERS,
          provider: { name: provider.name, model: provider.model, available: provider.available, reason: provider.reason ?? null },
          categories: s.listCategories(),
          vehicles: TEST_VEHICLES.map((v) => ({ id: v.id, title: v.title, price: v.price, mileage: v.mileage })),
          latestChangeId: s.latestChangeId(),
        });
      }
      case 'GET /patterns':
        return send(res, 200, { patterns: s.listPatterns(), status: s.patternsStatus() });
      case 'POST /patterns/find': {
        const provider = await providerFactory();
        return send(res, 200, { patterns: await findPatterns(s, provider), status: s.patternsStatus() });
      }
      case 'GET /changes':
        return send(res, 200, { latestChangeId: s.latestChangeId(), changes: s.listChanges({ since: Number(url.searchParams.get('since') ?? 0), limit: 20 }) });
      case 'POST /categories': {
        const id = s.createCategory({ name: body.name, goal: body.goal }, 'dashboard');
        return send(res, 201, { category: s.getCategory(id) });
      }
    }
    if (parts[0] === 'patterns' && /^\d+$/.test(parts[1] ?? '') && method === 'POST') {
      const id = num(1);
      if (parts[2] === 'draft') return send(res, 200, { category: applyPatternAsDraft(s, id, body.categoryId, 'dashboard'), patterns: s.listPatterns() });
      if (parts[2] === 'dismiss') {
        s.dismissPattern(id, 'dashboard');
        return send(res, 200, { patterns: s.listPatterns(), status: s.patternsStatus() });
      }
    }
    if (parts[0] === 'categories' && parts[1]) {
      const id = s.resolveCategory(decodeURIComponent(parts[1]));
      const sub = parts.slice(2).join('/');
      if (method === 'GET' && sub === '') return send(res, 200, { category: s.getCategory(id) });
      if (method === 'GET' && sub === 'latest-test') {
        const testId = s.latestTestId(id);
        return send(res, 200, { test: testId === null ? null : s.getTest(testId) });
      }
      if (method === 'PUT' && sub === 'instructions') {
        const expectedVersionId = body.baseVersionId === undefined || body.baseVersionId === null ? undefined : Number(body.baseVersionId);
        s.setActiveInstructions(id, { text: body.text, note: body.note || 'Edited in the dashboard', expectedVersionId }, 'dashboard');
        return send(res, 200, { category: s.getCategory(id) });
      }
      if (method === 'POST' && sub === 'draft/keep') {
        s.promoteDraft(id, 'dashboard');
        return send(res, 200, { category: s.getCategory(id) });
      }
      if (method === 'POST' && sub === 'draft/discard') {
        s.discardDraft(id, 'dashboard');
        return send(res, 200, { category: s.getCategory(id) });
      }
      if (method === 'POST' && sub === 'documents') {
        if (typeof body.contentBase64 !== 'string') throw new TrainingError('No file was received.');
        const bytes = Buffer.from(body.contentBase64, 'base64');
        const doc = extractDocument(String(body.fileName ?? ''), bytes);
        const docId = s.addDocument({ categoryId: body.allCategories ? null : id, title: doc.title, fileName: String(body.fileName), kind: doc.kind, text: doc.text }, 'dashboard');
        return send(res, 201, { documentId: docId, chars: doc.text.length, category: s.getCategory(id) });
      }
      return send(res, 404, { error: 'not_found', message: 'Not found.' });
    }

    switch (route) {
      case 'POST /tests': {
        const categoryId = s.resolveCategory(String(body.categoryId ?? ''));
        const vehicleId = TEST_VEHICLES.some((v) => v.id === body.vehicleId) ? String(body.vehicleId) : TEST_VEHICLES[0].id;
        const testId = s.createTest(categoryId, vehicleId);
        return send(res, 201, { test: s.getTest(testId) });
      }
      case 'GET /tests/:n':
        return send(res, 200, { test: s.getTest(num(1)) });
      case 'POST /tests/:n/messages':
      case 'POST /tests/:n/retry': {
        const testId = num(1);
        const test = s.getTest(testId);
        const provider = await providerFactory();
        if (!provider.available) throw new ProviderError(provider.reason ?? 'The AI model is not available.', 'unavailable');
        if (busyTests.has(testId)) throw new TrainingError('The AI is still answering the last message.', 409, 'busy');
        busyTests.add(testId);
        try {
          const turnId = parts[2] === 'messages' ? s.addTurn(testId, body.text) : lastTurn(test).id;
          try {
            await replyToTurn(s, provider, testId, turnId, body.useDraft !== false);
          } catch (err) {
            if (err instanceof ProviderError) return send(res, err.code === 'unavailable' ? 503 : 502, { error: err.code, message: err.message, test: s.getTest(testId) });
            throw err;
          }
          return send(res, 200, { test: s.getTest(testId) });
        } finally {
          busyTests.delete(testId);
        }
      }
      case 'POST /replies/:n/feedback': {
        /** @type {{rating?: 'up'|'down'|null, reason?: unknown, correctedText?: unknown}} */
        const input = {};
        if ('rating' in body) input.rating = body.rating;
        if ('reason' in body) input.reason = body.reason;
        if ('correctedText' in body) input.correctedText = body.correctedText;
        s.saveFeedback(num(1), input, 'dashboard');
        return send(res, 200, { ok: true });
      }
      case 'POST /documents/:n/remove':
        s.removeDocument(num(1), 'dashboard');
        return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not_found', message: 'Not found.' });
  }

  return {
    server,
    get storeError() { return storeError; },
    /** @param {number} [p] @returns {Promise<number>} */
    listen(p = config.port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => {
          const addr = server.address();
          port = typeof addr === 'object' && addr ? addr.port : p;
          resolve(port);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections?.();
        if (!opts.store) store?.close();
      });
    },
  };
}

/** @param {http.ServerResponse} res */
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('Cache-Control', 'no-store');
}

/** Only our own address, so another website cannot reach the API by pointing a name at 127.0.0.1. @param {string|undefined} host @param {number} port */
export function hostAllowed(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** @param {string} a @param {string} b */
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** @param {string|undefined} header @param {string} name */
function readCookie(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

/** @param {http.IncomingMessage} req @returns {Promise<any>} */
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new TrainingError('That upload is too large (10 MB limit).', 413, 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch {
        reject(new TrainingError('The request was not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} body */
function send(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** @param {http.ServerResponse} res @param {number} status @param {string} html */
function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

/** @param {http.ServerResponse} res @param {unknown} err */
function sendError(res, err) {
  if (err instanceof TrainingError) return send(res, err.status, { error: err.code, message: err.message });
  if (err instanceof ProviderError) return send(res, err.code === 'unavailable' ? 503 : 502, { error: err.code, message: err.message });
  console.error(new Date().toISOString(), 'dashboard error:', err instanceof Error ? err.stack : err);
  return send(res, 500, { error: 'internal', message: 'Something went wrong in the training dashboard. Your saved training data is unchanged.' });
}

function lockedPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dreidas AI Training</title><link rel="stylesheet" href="/app.css"></head>
<body class="locked"><main class="locked-card"><h1>Dreidas AI Training</h1><p>Open the dashboard with <strong>Open AI Training Dashboard</strong> in the <code>ai-training</code> folder, or ask the Training Coach in Claude: "open the dashboard".</p></main></body></html>`;
}

// Run directly: node app/server.mjs [--port N]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dash = createDashboard();
  const portArg = process.argv.indexOf('--port');
  const p = portArg > 0 ? Number(process.argv[portArg + 1]) : undefined;
  dash.listen(p).then(
    (bound) => console.log(`${new Date().toISOString()} Dreidas AI Training dashboard on http://127.0.0.1:${bound} (data: ${trainingHome()})`),
    (err) => {
      console.error(`Could not start the dashboard: ${err.message}`);
      process.exit(1);
    },
  );
  const stop = () => dash.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
