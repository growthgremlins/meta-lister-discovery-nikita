// STUB, testmarket only: the reply-draft provider contract (task ai-2-reply-provider-contract). Strict versioned
// schemas, the none provider (default), the fake provider (tests only) and the http provider against a local stub
// server on 127.0.0.1. No real reply AI exists; nothing here is a production result. No external host is contacted.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AssistantPrincipal } from '../src/cloud/assistant/contracts.js';
import {
  REPLY_LIMITS,
  REPLY_PROVIDER_CONTRACT_VERSION,
  REPLY_INTENTS,
  ReplyDraftInputSchema,
  ReplyDraftRequestSchema,
  ReplyDraftResponseSchema,
  buildReplyDraftRequest,
  createFakeReplyProvider,
  createHttpReplyProvider,
  createNoneReplyProvider,
  replyProviderFromEnv,
  type ReplyDraftInput,
  type ReplyDraftResult,
} from '../src/cloud/assistant/reply-provider.js';
import { modelReplyProviderFactory } from '../src/cloud/assistant/runtime/registry.js';
import { createLogger, type Logger } from '../src/shared/log.js';

const V = REPLY_PROVIDER_CONTRACT_VERSION;
const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'rp-test-token-7f3a9c1e5b2d4f60a8e1';

const principal: AssistantPrincipal = { tenantId: 'ten_a', dealershipId: 'dlr_a', actor: 'ai', ref: 'conv-1' };

const input = (over: Partial<Record<keyof ReplyDraftInput, unknown>> = {}): Record<string, unknown> => ({
  contractVersion: V,
  leadId: 'lead_1',
  vehicle: {
    vehicleId: 'veh_1',
    title: '2021 Toyota Tundra SR5 CrewMax 4x4',
    year: 2021,
    make: 'Toyota',
    model: 'Tundra',
    priceCents: 4_199_000,
    mileage: 38_412,
    status: 'IN_STOCK',
    facts: ['Exterior: Magnetic Gray', 'Tow package'],
  },
  conversation: [
    { from: 'buyer', text: 'Is this still available?', at: '2026-11-15T10:00:00Z' },
    { from: 'dealer', text: 'Yes, it is. When would you like to see it?', at: '2026-11-15T10:01:00Z' },
    { from: 'buyer', text: "What's your lowest price?", at: '2026-11-15T10:02:00Z' },
  ],
  allowedActions: ['answer_questions', 'suggest_booking'],
  correlationId: 'corr-1',
  ...over,
});

const goodResponse = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  contractVersion: V,
  correlationId: 'corr-1',
  draftText: 'The listed price is $41,990. Would you like to come see it this week?',
  intent: 'price_objection',
  confidence: 0.8,
  provider: 'trainer-d-stub',
  model: 'stub-model-1',
  needsHuman: false,
  ...over,
});

const codeOf = (r: ReplyDraftResult) => (r.ok ? 'OK' : r.error.code);

function captureLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger({}, (l) => lines.push(l)), lines };
}

// ---- the local stub server (127.0.0.1 only) ----

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let server: Server;
let base = '';
let handler: Handler = (_req, _body, res) => res.end();
const seen: { auth: string | undefined; body: string; method: string | undefined }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (body += c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body, method: req.method });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  seen.length = 0;
  handler = (_req, _body, res) => res.end();
});

let tokenFile = '';
beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-reply-provider-'));
  tokenFile = path.join(dir, 'token');
  writeFileSync(tokenFile, `${TOKEN}\n`);
});

const json = (status: number, value: unknown): Handler => (_req, _body, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

function http(opts: { timeoutMs?: number; maxResponseBytes?: number; logger?: Logger } = {}) {
  return createHttpReplyProvider({ url: `${base}/draft`, tokenFile, allowLoopbackHttp: true, ...opts });
}

// ---- schemas ----

describe('the request schema is strict and versioned', () => {
  it('accepts a good input and builds the request with the scope from the principal', () => {
    const r = buildReplyDraftRequest(principal, input());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.request.tenantId).toBe('ten_a');
    expect(r.request.dealershipId).toBe('dlr_a');
    expect(r.request.contractVersion).toBe(1);
    expect(ReplyDraftRequestSchema.safeParse(r.request).success).toBe(true);
  });

  it('refuses tenant or dealership ids in the body', () => {
    for (const extra of [{ tenantId: 'ten_b' }, { dealershipId: 'dlr_b' }]) {
      expect(ReplyDraftInputSchema.safeParse({ ...input(), ...extra }).success).toBe(false);
      const r = buildReplyDraftRequest(principal, { ...input(), ...extra });
      expect(r.ok ? 'OK' : r.error.code).toBe('INVALID_REQUEST');
    }
  });

  it('refuses extra fields at every level', () => {
    const bad = [
      { ...input(), extra: 1 },
      input({ vehicle: { ...(input().vehicle as object), color: 'red' } }),
      input({ conversation: [{ from: 'buyer', text: 'hi', at: '2026-11-15T10:00:00Z', role: 'buyer' }] }),
    ];
    for (const b of bad) expect(ReplyDraftInputSchema.safeParse(b).success).toBe(false);
  });

  it('refuses a missing or wrong contract version as UNSUPPORTED_VERSION', () => {
    for (const contractVersion of [undefined, 2, '1']) {
      const r = buildReplyDraftRequest(principal, input({ contractVersion }));
      expect(r.ok ? 'OK' : r.error.code).toBe('UNSUPPORTED_VERSION');
    }
  });

  it('refuses a bad principal', () => {
    const r = buildReplyDraftRequest({ ...principal, tenantId: '' }, input());
    expect(r.ok ? 'OK' : r.error.code).toBe('INVALID_REQUEST');
  });

  it('caps the conversation in count and length', () => {
    const msg = (i: number) => ({ from: i % 2 ? 'dealer' : 'buyer', text: `m${i}`, at: new Date(Date.UTC(2026, 10, 15, 0, i)).toISOString() });
    const max = Array.from({ length: REPLY_LIMITS.maxMessages }, (_, i) => msg(i + 1));
    max[max.length - 1]!.from = 'buyer';
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: max })).success).toBe(true);
    const over = [...max, { ...msg(REPLY_LIMITS.maxMessages + 1), from: 'buyer' }];
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: over })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [] })).success).toBe(false);
    const long = { from: 'buyer', text: 'x'.repeat(REPLY_LIMITS.maxMessageChars + 1), at: '2026-11-15T10:00:00Z' };
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [long] })).success).toBe(false);
    const atCap = { ...long, text: 'x'.repeat(REPLY_LIMITS.maxMessageChars) };
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [atCap] })).success).toBe(true);
  });

  it('needs the last message from the buyer, in time order, with a zoned timestamp', () => {
    const c = input().conversation as { from: string; text: string; at: string }[];
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: c.slice(0, 2) })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [...c].reverse() })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [{ from: 'buyer', text: 'hi', at: '2026-11-15 10:00' }] })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ conversation: [{ from: 'salesperson', text: 'hi', at: '2026-11-15T10:00:00Z' }] })).success).toBe(false);
  });

  it('caps vehicle facts and allowed actions to the closed list', () => {
    const v = input().vehicle as Record<string, unknown>;
    expect(ReplyDraftInputSchema.safeParse(input({ vehicle: { ...v, facts: Array(REPLY_LIMITS.maxVehicleFacts + 1).fill('f') } })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ vehicle: { ...v, facts: ['x'.repeat(REPLY_LIMITS.maxFactChars + 1)] } })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ vehicle: null })).success).toBe(true);
    expect(ReplyDraftInputSchema.safeParse(input({ allowedActions: ['send_reply'] })).success).toBe(false);
    expect(ReplyDraftInputSchema.safeParse(input({ allowedActions: ['answer_questions', 'answer_questions'] })).success).toBe(false);
  });

  it('the response is strict: caps, closed intents, confidence 0 to 1, booking names the ai-1 call', () => {
    expect(ReplyDraftResponseSchema.safeParse(goodResponse()).success).toBe(true);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ extra: true })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ draftText: 'x'.repeat(REPLY_LIMITS.maxDraftChars + 1) })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ intent: 'discount_offer' })).success).toBe(false);
    for (const confidence of [-0.1, 1.1, '0.5']) expect(ReplyDraftResponseSchema.safeParse(goodResponse({ confidence })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ contractVersion: 2 })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ bookingSuggestion: { call: 'book', slotStart: '2026-11-16T15:00:00-06:00' } })).success).toBe(true);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ bookingSuggestion: { call: 'createAppointment', slotStart: '2026-11-16T15:00:00-06:00' } })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ bookingSuggestion: { call: 'book', slotStart: '2026-11-16 15:00' } })).success).toBe(false);
    // An empty draft is allowed only when it asks for a person.
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ draftText: '' })).success).toBe(false);
    expect(ReplyDraftResponseSchema.safeParse(goodResponse({ draftText: '', needsHuman: true })).success).toBe(true);
    expect(REPLY_INTENTS).toContain('appointment_request');
  });
});

// ---- none ----

describe('the none provider (the default)', () => {
  it('always answers NOT_CONFIGURED and asks for a person', async () => {
    const p = createNoneReplyProvider();
    expect(p.name).toBe('none');
    for (const i of [input(), {}, null]) {
      const r = await p.draft(principal, i);
      expect(r).toEqual({ ok: false, error: { code: 'NOT_CONFIGURED', message: expect.any(String) }, needsHuman: true });
    }
  });

  it('is what the settings give when the provider setting is absent or none', () => {
    expect(replyProviderFromEnv({}).name).toBe('none');
    expect(replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'none' }).name).toBe('none');
    expect(replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: '' }).name).toBe('none');
    // A URL and token file alone do not switch it on.
    expect(replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER_URL: 'https://reply.example.test/draft', META_LISTER_REPLY_PROVIDER_TOKEN_FILE: tokenFile }).name).toBe('none');
  });

  it('refuses fake, unknown values and an incomplete http setting', () => {
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'fake' })).toThrow(/tests only/);
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'openai' })).toThrow(/META_LISTER_REPLY_PROVIDER/);
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'http' })).toThrow(/META_LISTER_REPLY_PROVIDER_URL/);
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'http', META_LISTER_REPLY_PROVIDER_URL: 'https://reply.example.test/draft' })).toThrow(/META_LISTER_REPLY_PROVIDER_TOKEN_FILE/);
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'http', META_LISTER_REPLY_PROVIDER_URL: 'http://reply.example.test/draft', META_LISTER_REPLY_PROVIDER_TOKEN_FILE: tokenFile })).toThrow(/https/);
  });

  it('model: built only through the runtime factory, which checks the settings and calls nothing', () => {
    const model = { META_LISTER_REPLY_PROVIDER: 'model', META_LISTER_MODEL_API: 'anthropic', META_LISTER_MODEL_CREDENTIAL_DIR: path.dirname(tokenFile) };
    expect(() => replyProviderFromEnv(model)).toThrow(/runtime\/registry/);
    expect(replyProviderFromEnv(model, { model: modelReplyProviderFactory }).name).toBe('model');
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'model' }, { model: modelReplyProviderFactory })).toThrow(/META_LISTER_MODEL_API/);
    expect(() => replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'model', META_LISTER_MODEL_API: 'openai' }, { model: modelReplyProviderFactory })).toThrow(/META_LISTER_MODEL_CREDENTIAL_DIR/);
    // The model settings alone do not switch it on.
    expect(replyProviderFromEnv({ META_LISTER_MODEL_API: 'anthropic', META_LISTER_MODEL_CREDENTIAL_DIR: path.dirname(tokenFile) }, { model: modelReplyProviderFactory }).name).toBe('none');
    expect(seen).toEqual([]);
  });

  it('builds the http provider only when all three settings are present, without calling it', () => {
    const p = replyProviderFromEnv({ META_LISTER_REPLY_PROVIDER: 'http', META_LISTER_REPLY_PROVIDER_URL: 'https://reply.example.test/draft', META_LISTER_REPLY_PROVIDER_TOKEN_FILE: tokenFile });
    expect(p.name).toBe('http');
    expect(seen).toEqual([]);
  });
});

// ---- fake ----

describe('the fake provider (tests only)', () => {
  it('is deterministic, labelled fake and validated by the response schema', async () => {
    const p = createFakeReplyProvider();
    expect(p.name).toBe('fake');
    const a = await p.draft(principal, input());
    const b = await p.draft(principal, input());
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.draft.provider).toBe('fake');
    expect(a.draft.model).toMatch(/fake/);
    expect(a.draft.draftText).toMatch(/FAKE DRAFT/);
    expect(a.draft.intent).toBe('price_objection');
    expect(a.draft.correlationId).toBe('corr-1');
    expect(ReplyDraftResponseSchema.safeParse(a.draft).success).toBe(true);
  });

  it('classifies the last buyer message into the closed intents', async () => {
    const p = createFakeReplyProvider();
    const ask = async (text: string) => {
      const r = await p.draft(principal, input({ conversation: [{ from: 'buyer', text, at: '2026-11-15T10:00:00Z' }] }));
      return r.ok ? r.draft.intent : r.error.code;
    };
    expect(await ask('Is this still available?')).toBe('vehicle_availability');
    expect(await ask('Can I get financing with bad credit?')).toBe('financing');
    expect(await ask('I want to trade in my Civic')).toBe('trade_in');
    expect(await ask('Can I come for a test drive Saturday?')).toBe('appointment_request');
    expect(await ask('How many miles does it have?')).toBe('vehicle_details');
    expect(await ask('Thanks!')).toBe('general');
  });

  it('refuses a bad request with the same codes as every provider', async () => {
    const p = createFakeReplyProvider();
    expect(codeOf(await p.draft(principal, { ...input(), tenantId: 'ten_b' }))).toBe('INVALID_REQUEST');
    expect(codeOf(await p.draft(principal, input({ contractVersion: 2 })))).toBe('UNSUPPORTED_VERSION');
  });

  it('a scripted answer goes through the same response checks', async () => {
    const p = createFakeReplyProvider({ answer: () => goodResponse({ extra: 1 }) });
    expect(codeOf(await p.draft(principal, input()))).toBe('INVALID_RESPONSE');
    const q = createFakeReplyProvider({ answer: () => goodResponse({ correlationId: 'other' }) });
    expect(codeOf(await q.draft(principal, input()))).toBe('INVALID_RESPONSE');
    const booking = { bookingSuggestion: { call: 'book', slotStart: '2026-11-16T15:00:00-06:00' } };
    const r = createFakeReplyProvider({ answer: () => goodResponse(booking) });
    expect(codeOf(await r.draft(principal, input()))).toBe('OK');
    expect(codeOf(await r.draft(principal, input({ allowedActions: ['answer_questions'] })))).toBe('INVALID_RESPONSE');
  });

  it('cannot be built outside a test run', () => {
    const saved = { VITEST: process.env['VITEST'], NODE_ENV: process.env['NODE_ENV'] };
    try {
      delete process.env['VITEST'];
      process.env['NODE_ENV'] = 'production';
      expect(() => createFakeReplyProvider()).toThrow(/tests only/);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// ---- http ----

describe('the http provider against a local stub', () => {
  it('posts the request with the bearer token and returns the validated draft', async () => {
    handler = json(200, goodResponse());
    const { logger, lines } = captureLogger();
    const r = await http({ logger }).draft(principal, input());
    expect(r).toEqual({ ok: true, draft: goodResponse() });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    const sent = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    expect(sent['tenantId']).toBe('ten_a');
    expect(sent['dealershipId']).toBe('dlr_a');
    expect(ReplyDraftRequestSchema.safeParse(sent).success).toBe(true);
    expect(lines.join('')).not.toContain(TOKEN);
    expect(lines.join('')).not.toContain('lowest price');
  });

  it('does not call the service for a bad request', async () => {
    const r = await http().draft(principal, { ...input(), dealershipId: 'dlr_b' });
    expect(codeOf(r)).toBe('INVALID_REQUEST');
    expect(seen).toEqual([]);
  });

  const cases: [string, Handler, string, Parameters<typeof http>[0]?][] = [
    ['a slow answer is TIMEOUT', (_q, _b, res) => setTimeout(() => json(200, goodResponse())(_q, _b, res), 1_500), 'TIMEOUT', { timeoutMs: 150 }],
    ['an oversize answer is RESPONSE_TOO_LARGE', json(200, goodResponse({ draftText: 'x'.repeat(5_000) })), 'RESPONSE_TOO_LARGE', { maxResponseBytes: 1_024 }],
    [
      'an oversize streamed answer without a length is RESPONSE_TOO_LARGE',
      (_q, _b, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"draftText":"');
        res.write('y'.repeat(4_000));
        res.end('"}');
      },
      'RESPONSE_TOO_LARGE',
      { maxResponseBytes: 1_024 },
    ],
    ['bad JSON is BAD_RESPONSE', (_q, _b, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{not json'), 'BAD_RESPONSE'],
    ['a schema-invalid answer is INVALID_RESPONSE', json(200, goodResponse({ intent: 'discount_offer' })), 'INVALID_RESPONSE'],
    ['a wrong correlation id is INVALID_RESPONSE', json(200, goodResponse({ correlationId: 'corr-2' })), 'INVALID_RESPONSE'],
    ['401 is UNAUTHORIZED', (q, _b, res) => res.writeHead(401).end(`bad token ${q.headers.authorization}`), 'UNAUTHORIZED'],
    ['403 is UNAUTHORIZED', (q, _b, res) => res.writeHead(403).end(`no ${q.headers.authorization}`), 'UNAUTHORIZED'],
    ['500 is PROVIDER_ERROR', (q, _b, res) => res.writeHead(500).end(`boom ${q.headers.authorization}`), 'PROVIDER_ERROR'],
    ['a redirect is not followed', (_q, _b, res) => res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }).end(), 'PROVIDER_ERROR'],
  ];

  for (const [name, h, code, opts] of cases) {
    it(`${name}, sent once, with no token in the result or the log`, async () => {
      handler = h;
      const { logger, lines } = captureLogger();
      const r = await http({ ...opts, logger }).draft(principal, input());
      expect(codeOf(r)).toBe(code);
      if (!r.ok) expect(r.needsHuman).toBe(true);
      // Wait past the stub's delay: no second request arrives (no retry after a send-like error).
      await new Promise((resolve) => setTimeout(resolve, code === 'TIMEOUT' ? 1_700 : 100));
      expect(seen).toHaveLength(1);
      expect(JSON.stringify(r)).not.toContain(TOKEN);
      expect(lines.join('')).not.toContain(TOKEN);
      expect(lines.some((l) => l.includes(code))).toBe(true);
    });
  }

  it('a service that cannot be reached is UNAVAILABLE', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { logger, lines } = captureLogger();
    const p = createHttpReplyProvider({ url: `http://127.0.0.1:${port}/draft`, tokenFile, allowLoopbackHttp: true, logger });
    const r = await p.draft(principal, input());
    expect(codeOf(r)).toBe('UNAVAILABLE');
    expect(JSON.stringify(r) + lines.join('')).not.toContain(TOKEN);
  });

  it('a missing, empty or malformed token file is NOT_CONFIGURED, never sent and never echoed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-reply-provider-'));
    const empty = path.join(dir, 'empty');
    writeFileSync(empty, '\n');
    const spaced = path.join(dir, 'spaced');
    writeFileSync(spaced, 'two words-secret-value\n');
    for (const f of [path.join(dir, 'missing'), empty, spaced]) {
      const { logger, lines } = captureLogger();
      const r = await createHttpReplyProvider({ url: `${base}/draft`, tokenFile: f, allowLoopbackHttp: true, logger }).draft(principal, input());
      expect(codeOf(r)).toBe('NOT_CONFIGURED');
      expect(JSON.stringify(r) + lines.join('')).not.toContain('secret-value');
    }
    expect(seen).toEqual([]);
  });

  it('refuses plain http to a non-loopback host, a URL with credentials, and bad limits', () => {
    expect(() => createHttpReplyProvider({ url: 'http://reply.example.test/draft', tokenFile })).toThrow(/https/);
    expect(() => createHttpReplyProvider({ url: `${base}/draft`, tokenFile })).toThrow(/https/);
    expect(() => createHttpReplyProvider({ url: 'https://user:pw@reply.example.test/draft', tokenFile })).toThrow(/user name/);
    expect(() => createHttpReplyProvider({ url: 'not a url', tokenFile })).toThrow();
    expect(() => createHttpReplyProvider({ url: 'https://reply.example.test/draft', tokenFile, timeoutMs: 0 })).toThrow();
    expect(() => createHttpReplyProvider({ url: 'https://reply.example.test/draft', tokenFile, maxResponseBytes: 10_000_000 })).toThrow();
  });
});

// ---- isolation ----

// Only tests may import the module. The scan covers every code file in the checkout except test/
// and the folders git ignores (dependencies, build output, runtime data, local worktrees and handoffs).
const SKIPPED = new Set(['.git', 'test', 'dist', 'data', '.tmp', 'evidence/runs', '.worktrees', '.claude/handoffs', '.claude/worktrees', 'ai-training/documents']);
const CODE_FILE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
// A string literal whose last path segment is reply-provider: an import, a require or a built path.
// Mentions such as the task id "ai-2-reply-provider-contract" or a comment do not match.
const NAMES_MODULE = /[`'"](?:[^`'"\n]*\/)?reply-provider(?:\.[cm]?[jt]sx?)?[`'"]/;

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join('/');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !SKIPPED.has(rel(p))) walk(p, out);
    } else if (entry.isFile() && CODE_FILE.test(entry.name)) out.push(p);
  }
  return out;
}

// Since ai-5 the conversation runtime (D38) is the one production user of the module. A new importer must be added
// here on purpose.
const IMPORTERS = [
  'src/cloud/assistant/runtime/adapters.ts',
  'src/cloud/assistant/runtime/checks.ts',
  'src/cloud/assistant/runtime/conversation.ts',
  'src/cloud/assistant/runtime/provider.ts',
  'src/cloud/assistant/runtime/registry.ts',
  'src/cloud/assistant/runtime/replay.ts',
];

describe('only the conversation runtime uses the reply provider, and it can only return a draft', () => {
  it('the import check finds every way to load the module and ignores plain mentions', () => {
    for (const line of [
      "import { createNoneReplyProvider } from './reply-provider.js';",
      'const m = await import("../src/cloud/assistant/reply-provider.ts");',
      'const m = await import(`./assistant/reply-provider`);',
      "const m = require('../assistant/reply-provider.cjs');",
      "const file = path.join(dir, 'reply-provider.js');",
    ]) expect(line).toMatch(NAMES_MODULE);
    for (const line of [
      "const task = 'ai-2-reply-provider-contract';",
      '// the reply-provider contract is described in docs/specs',
      "const doc = 'docs/specs/reply-provider-notes.md';",
    ]) expect(line).not.toMatch(NAMES_MODULE);
  });

  it('no file outside the tests and the conversation runtime imports the module (src, scripts, ops, tooling and config)', () => {
    const self = path.join(ROOT, 'src', 'cloud', 'assistant', 'reply-provider.ts');
    const files = walk(ROOT);
    expect(files).toContain(path.join(ROOT, 'src', 'cloud', 'services', 'jobs.ts'));
    expect(files.some((f) => rel(f).startsWith('ops/'))).toBe(true);
    const users = files.filter((f) => f !== self).filter((f) => NAMES_MODULE.test(readFileSync(f, 'utf8')));
    expect(users.map(rel).sort()).toEqual(IMPORTERS);
  });

  // The same rule as CI's training isolation test: production code never names the training folder.
  it('no file under src/ names the training folder', () => {
    const all = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === 'node_modules' ? [] : all(p);
        return e.isFile() ? [p] : [];
      });
    const files = all(path.join(ROOT, 'src'));
    expect(files).toContain(path.join(ROOT, 'src', 'cloud', 'assistant', 'reply-provider.ts'));
    const naming = files.filter((f) => /ai-training|dreidas-ai-training/.test(readFileSync(f, 'utf8')));
    expect(naming.map(rel)).toEqual([]);
  });

  it('the module imports no database, job, worker, GHL or send path', () => {
    const src = readFileSync(path.join(ROOT, 'src', 'cloud', 'assistant', 'reply-provider.ts'), 'utf8');
    const imports = [...src.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['../../shared/http.js', '../../shared/log.js', './contracts.js', 'node:fs', 'zod'].sort());
    expect(src).not.toMatch(/SEND_REPLY|enqueue|INSERT INTO|\.query\(/);
  });
});
